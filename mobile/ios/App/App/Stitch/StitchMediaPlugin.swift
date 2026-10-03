import Foundation
import Photos
import UIKit
import Capacitor

/// `StitchMedia`: files saved onto the phone itself. Contract: src/bridge/files.ts (Android: StitchMediaPlugin.kt).
///  - `saveToDevice`: streams a URL (the PC's authenticated media URL, `/api/f/<mediaKey>/…`) or a file of this app
///    onto the iPhone — pictures and videos into Photos (add-only access, asked the first time), everything else (and
///    anything Photos won't take) into the app's Documents folder, which the Files app shows as On My iPhone › Stitch.
///    Progress arrives as `saveProgress` events ({ id, loaded, total }).
///  - `toJpeg`: a picture the PC can't import (HEIC/HEIF) re-encoded as a JPEG in the app's caches.
@objc(StitchMediaPlugin)
public class StitchMediaPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "StitchMediaPlugin"
    public let jsName = "StitchMedia"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "saveToDevice", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "toJpeg", returnType: CAPPluginReturnPromise)
    ]

    private let io = DispatchQueue(label: "stitch.media", qos: .userInitiated, attributes: .concurrent)

    @objc func saveToDevice(_ call: CAPPluginCall) {
        let url = call.string("url") ?? ""
        let path = call.string("path") ?? ""
        if url.isEmpty && path.isEmpty { return call.reject("Nothing to save") }
        let id = call.string("id") ?? ""
        let name = Self.cleanName(call.string("name") ?? "Stitch")
        let mime = (call.string("mime").flatMap { $0.contains("/") ? $0 : nil }) ?? Self.mimeFor(name)
        let finish: (Result<URL, Error>) -> Void = { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .failure(let e): call.fail(e)
            case .success(let file): self.store(file, name: name, mime: mime, call: call)
            }
        }
        if !url.isEmpty {
            guard let u = URL(string: url) else { return call.reject("That link doesn't work") }
            Fetcher(url: u, name: name) { [weak self] loaded, total in
                guard !id.isEmpty else { return }
                self?.notifyListeners("saveProgress", data: ["id": id, "loaded": loaded, "total": total])
            } done: { result in
                if case .success = result, !id.isEmpty {
                    // A final 100 % (the last progress event may be up to 150 ms old).
                    if case .success(let f) = result, let size = (try? f.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
                        self.notifyListeners("saveProgress", data: ["id": id, "loaded": size, "total": size])
                    }
                }
                finish(result)
            }.start()
        } else {
            io.async {
                do {
                    let src = Paths.local(path)
                    let tmp = try Self.tempFile(named: name)
                    try FileManager.default.copyItem(at: src, to: tmp)
                    finish(.success(tmp))
                } catch {
                    finish(.failure(DeviceError("Couldn't read that file on this iPhone.", "SAVE")))
                }
            }
        }
    }

    /// Photos for pictures and videos (when allowed and it takes the format), else Files › Stitch.
    private func store(_ file: URL, name: String, mime: String, call: CAPPluginCall) {
        let photo = mime.hasPrefix("image/") && !mime.contains("svg")
        let video = mime.hasPrefix("video/")
        guard photo || video else { return toFiles(file, name: name, call: call) }
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
            guard status == .authorized || status == .limited else { return self.toFiles(file, name: name, call: call) }
            var placeholder: String?
            PHPhotoLibrary.shared().performChanges({
                let req = PHAssetCreationRequest.forAsset()
                let opts = PHAssetResourceCreationOptions()
                opts.originalFilename = name
                opts.shouldMoveFile = false
                req.addResource(with: video ? .video : .photo, fileURL: file, options: opts)
                placeholder = req.placeholderForCreatedAsset?.localIdentifier
            }) { ok, _ in
                if ok {
                    try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
                    call.resolve(["uri": placeholder.map { "ph://\($0)" } ?? "", "name": name, "folder": "Photos"])
                } else {
                    // A format Photos doesn't take (some audio-less WebM, odd images): keep it in Files.
                    self.toFiles(file, name: name, call: call)
                }
            }
        }
    }

    private func toFiles(_ file: URL, name: String, call: CAPPluginCall) {
        do {
            let dir = Paths.documents
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let target = Self.freeFile(in: dir, name: name)
            if FileManager.default.fileExists(atPath: file.path) {
                try FileManager.default.moveItem(at: file, to: target)
            }
            call.resolve(["uri": target.absoluteString, "name": target.lastPathComponent, "folder": "Files/Stitch"])
        } catch {
            call.fail(DeviceError("Couldn't save \(name) on this iPhone: \(error.localizedDescription)", "SAVE"))
        }
    }

    @objc func toJpeg(_ call: CAPPluginCall) {
        guard let b64 = call.string("data"), let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else {
            return call.reject("No picture")
        }
        let quality = CGFloat(min(max(call.int("quality") ?? 92, 50), 100)) / 100
        io.async {
            guard let image = UIImage(data: data) else { return call.reject("This iPhone can't read that picture.", "CONVERT") }
            // Bake the EXIF orientation into the pixels.
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let size = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
            let upright = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
            guard let jpeg = upright.jpegData(compressionQuality: quality) else { return call.reject("Couldn't write the JPEG.", "CONVERT") }
            let dir = Paths.caches.appendingPathComponent("stitch-convert", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            // Earlier conversions (already uploaded).
            if let old = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) {
                for f in old {
                    let date = (try? f.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? Date()
                    if Date().timeIntervalSince(date) > 3600 { try? FileManager.default.removeItem(at: f) }
                }
            }
            let file = dir.appendingPathComponent("\(Int(Date().timeIntervalSince1970 * 1000)).jpg")
            do {
                try jpeg.write(to: file)
                call.resolve(["path": file.path, "width": Int(size.width), "height": Int(size.height)])
            } catch {
                call.reject("Couldn't write the JPEG.", "CONVERT")
            }
        }
    }

    // MARK: helpers

    static func tempFile(named name: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stitch-save-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(name)
    }

    /// "name.ext", or "name (2).ext" … when taken.
    static func freeFile(in dir: URL, name: String) -> URL {
        let ext = (name as NSString).pathExtension
        let stem = (name as NSString).deletingPathExtension
        var url = dir.appendingPathComponent(name)
        var i = 2
        while FileManager.default.fileExists(atPath: url.path) {
            url = dir.appendingPathComponent(ext.isEmpty ? "\(stem) (\(i))" : "\(stem) (\(i)).\(ext)")
            i += 1
        }
        return url
    }

    static func cleanName(_ raw: String) -> String {
        var n = raw.replacingOccurrences(of: "[\\\\/:*?\"<>|\\x00-\\x1f]+", with: " ", options: .regularExpression)
        n = n.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
        while n.hasSuffix(".") || n.hasSuffix(" ") { n.removeLast() }
        n = String(n.prefix(150))
        return n.isEmpty ? "Stitch" : n
    }

    static func mimeFor(_ name: String) -> String {
        let types: [String: String] = [
            "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "gif": "image/gif", "heic": "image/heic",
            "mp4": "video/mp4", "mov": "video/quicktime", "webm": "video/webm", "m4v": "video/mp4",
            "mp3": "audio/mpeg", "wav": "audio/wav", "flac": "audio/flac", "m4a": "audio/mp4", "ogg": "audio/ogg",
            "json": "application/json", "txt": "text/plain", "zip": "application/zip", "pdf": "application/pdf"
        ]
        return types[(name as NSString).pathExtension.lowercased()] ?? "application/octet-stream"
    }
}

/// One download into a temp file with progress (every 150 ms) and the Android plugin's error wording.
final class Fetcher: NSObject, URLSessionDownloadDelegate {
    private let url: URL
    private let name: String
    private let progress: (Int64, Int64) -> Void
    private let done: (Result<URL, Error>) -> Void
    private var session: URLSession?
    private var last = Date.distantPast
    private var finished = false
    private var keepAlive: Fetcher?

    init(url: URL, name: String, progress: @escaping (Int64, Int64) -> Void, done: @escaping (Result<URL, Error>) -> Void) {
        self.url = url
        self.name = name
        self.progress = progress
        self.done = done
    }

    func start() {
        keepAlive = self
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60
        let s = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        session = s
        s.downloadTask(with: url).resume()
    }

    private func complete(_ r: Result<URL, Error>) {
        guard !finished else { return }
        finished = true
        done(r)
        session?.finishTasksAndInvalidate()
        keepAlive = nil
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        let now = Date()
        guard now.timeIntervalSince(last) > 0.15 else { return }
        last = now
        progress(totalBytesWritten, max(totalBytesExpectedToWrite, 0))
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        let code = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 200
        guard (200...299).contains(code) else {
            let msg: String
            switch code {
            case 404: msg = "Your PC doesn't have that file any more."
            case 401, 403: msg = "Your PC refused the download (\(code))."
            default: msg = "The download failed (\(code))."
            }
            return complete(.failure(DeviceError(msg, "SAVE")))
        }
        do {
            let target = try StitchMediaPlugin.tempFile(named: name)
            try FileManager.default.moveItem(at: location, to: target)
            complete(.success(target))
        } catch {
            complete(.failure(DeviceError("Couldn't keep the download: \(error.localizedDescription)", "SAVE")))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let e = error {
            complete(.failure(DeviceError("The download stopped — is your PC still reachable? (\(e.localizedDescription))", "SAVE")))
        } else if !finished {
            complete(.failure(DeviceError("The download failed.", "SAVE")))
        }
    }
}
