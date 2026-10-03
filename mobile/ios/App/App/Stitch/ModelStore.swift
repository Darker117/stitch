import Foundation
import UIKit

/// A model file: downloaded from `url`, or (url empty) imported by the user and only checked by path and size.
struct ModelFile {
    let url: String
    let path: String
    let size: Int64?
}

/// Model folders under Application Support/models/<id>/ and their resumable downloads (and imports of files the user
/// picks) — Android's ModelStore.kt, same rules: each file is fetched into "<path>.part" with HTTP Range resumes and
/// renamed when complete, a ".complete" manifest is written once every file is there, the caller's headers (a Hugging
/// Face token) only ever reach the file's own host, never storage a link redirects to, and up to 4 files at a time.
final class ModelStore {
    static let marker = ".complete"
    private static let part = ".part"
    private static let parallel = 4
    private static let maxAttempts = 5
    private static let safetyMargin: Int64 = 200 * 1024 * 1024
    private static let emitInterval: TimeInterval = 0.25

    let root: URL
    private var jobs: [String: Job] = [:]
    private let lock = NSLock()

    final class Job {
        let id: String
        var canceled = false
        var failed = false
        var stopped: Bool { canceled || failed }
        var sessions: [URLSession] = []
        let lock = NSLock()
        init(id: String) { self.id = id }

        func stopAll() {
            lock.lock()
            let s = sessions
            lock.unlock()
            for x in s { x.invalidateAndCancel() }
        }
    }

    init() {
        root = Paths.support.appendingPathComponent("models", isDirectory: true)
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        Paths.excludeFromBackup(root)
    }

    func dirFor(_ id: String) throws -> URL {
        guard id.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil else {
            throw DeviceError.bad("Invalid model id \"\(id)\"")
        }
        return root.appendingPathComponent(id, isDirectory: true)
    }

    func isDownloading(_ id: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return jobs[id] != nil
    }

    private func claim(_ id: String) throws -> Job {
        lock.lock()
        defer { lock.unlock() }
        if jobs[id] != nil { throw DeviceError.bad("\(id) is already downloading") }
        let j = Job(id: id)
        jobs[id] = j
        return j
    }

    private func release(_ id: String) {
        lock.lock()
        jobs[id] = nil
        lock.unlock()
    }

    /// Resolve a catalog-relative path inside `dir`, refusing anything that escapes it.
    static func resolveInside(_ dir: URL, _ path: String) throws -> URL {
        if path.isEmpty || path.hasPrefix("/") || path.hasPrefix("\\") || path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains("..") {
            throw DeviceError.bad("Invalid file path \"\(path)\"")
        }
        let file = dir.appendingPathComponent(path).standardizedFileURL
        let base = dir.standardizedFileURL.path
        guard file.path.hasPrefix(base.hasSuffix("/") ? base : base + "/") else { throw DeviceError.bad("Invalid file path \"\(path)\"") }
        return file
    }

    static func size(_ url: URL) -> Int64? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: url.path), (a[.type] as? FileAttributeType) == .typeRegular else { return nil }
        return (a[.size] as? NSNumber)?.int64Value
    }

    static func dirSize(_ dir: URL) -> Int64 {
        guard let e = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]) else { return 0 }
        var total: Int64 = 0
        for case let f as URL in e {
            let v = try? f.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            if v?.isRegularFile == true { total += Int64(v?.fileSize ?? 0) }
        }
        return total
    }

    static func gb(_ bytes: Int64) -> String { String(format: "%.1f GB", Double(bytes) / 1e9) }

    private static func freeSpace(_ dir: URL) -> Int64 {
        (try? dir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage ?? Int64.max
    }

    /// A picked file's name made safe for the model folder.
    static func safeName(_ name: String) -> String {
        let base = (name as NSString).lastPathComponent.trimmingCharacters(in: .whitespaces)
        var clean = base.replacingOccurrences(of: "[^A-Za-z0-9._ +()-]", with: "_", options: .regularExpression)
        while clean.hasPrefix(".") { clean.removeFirst() }
        clean = String(clean.prefix(120))
        return clean.isEmpty ? "model.bin" : clean
    }

    // MARK: status

    func status(_ id: String, _ files: [ModelFile]?) throws -> [String: Any] {
        let dir = try dirFor(id)
        let downloading = isDownloading(id)
        guard FileManager.default.fileExists(atPath: dir.path) else {
            return ["id": id, "ready": files?.isEmpty == true, "sizeBytes": 0, "dir": dir.path, "downloading": downloading]
        }
        var ready: Bool
        if let files = files {
            ready = try files.allSatisfy { f in
                let t = try Self.resolveInside(dir, f.path)
                guard let s = Self.size(t) else { return false }
                return f.size == nil || s == f.size
            }
        } else {
            ready = FileManager.default.fileExists(atPath: dir.appendingPathComponent(Self.marker).path)
        }
        ready = ready && !downloading
        return ["id": id, "ready": ready, "sizeBytes": Self.dirSize(dir), "dir": dir.path, "downloading": downloading]
    }

    func delete(_ id: String) throws {
        cancel(id)
        for _ in 0..<50 where isDownloading(id) { Thread.sleep(forTimeInterval: 0.1) }
        let dir = try dirFor(id)
        if FileManager.default.fileExists(atPath: dir.path) {
            do { try FileManager.default.removeItem(at: dir) } catch { throw DeviceError("Couldn't delete \(dir.path)", "STORAGE") }
        }
    }

    func cancel(_ id: String) {
        lock.lock()
        let job = jobs[id]
        lock.unlock()
        guard let j = job else { return }
        j.canceled = true
        j.stopAll()
    }

    // MARK: download

    /// Starts (or resumes) a download in the background. `onEvent` gets throttled progress; `onFinish` is called once
    /// with nil on success or the error (code CANCELED when canceled).
    func download(_ id: String, files: [ModelFile], headers: [String: String], onEvent: @escaping ([String: Any]) -> Void, onFinish: @escaping (Error?) -> Void) throws {
        let dir = try dirFor(id)
        if files.isEmpty { throw DeviceError.bad("No files to download for \(id)") }
        for f in files {
            let t = try Self.resolveInside(dir, f.path)
            if f.url.isEmpty {
                let s = Self.size(t)
                if s == nil || (f.size != nil && s != f.size) { throw DeviceError.bad("\(f.path) has no download link; import it from the phone instead.") }
            }
        }
        let job = try claim(id)
        let background = BackgroundTime("Stitch model download")
        DispatchQueue.global(qos: .userInitiated).async {
            var failure: Error?
            do {
                try self.run(job, dir: dir, files: files, headers: headers, onEvent: onEvent)
            } catch let e {
                failure = job.canceled ? DeviceError.canceled("Download canceled") : e
            }
            self.release(id)
            background.end()
            let (received, total) = self.progressOf(dir, files)
            if failure == nil {
                onEvent(["id": id, "state": "done", "receivedBytes": received, "totalBytes": total])
            } else if (failure as? DeviceError)?.code == DeviceError.canceledCode {
                onEvent(["id": id, "state": "canceled", "receivedBytes": received, "totalBytes": total])
            } else {
                onEvent(["id": id, "state": "error", "receivedBytes": received, "totalBytes": total, "error": failure?.localizedDescription ?? "Download failed"])
            }
            onFinish(failure)
        }
    }

    private func progressOf(_ dir: URL, _ files: [ModelFile]) -> (Int64, Int64) {
        var received: Int64 = 0
        var total: Int64 = 0
        for f in files {
            guard let t = try? Self.resolveInside(dir, f.path) else { continue }
            let have = Self.size(t) ?? Self.size(URL(fileURLWithPath: t.path + Self.part)) ?? 0
            received += have
            total += f.size ?? have
        }
        return (received, total)
    }

    private func run(_ job: Job, dir: URL, files: [ModelFile], headers: [String: String], onEvent: @escaping ([String: Any]) -> Void) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        try? fm.removeItem(at: dir.appendingPathComponent(Self.marker))
        let known = files.reduce(Int64(0)) { $0 + ($1.size ?? 0) }
        var have: Int64 = 0
        for f in files {
            let t = try Self.resolveInside(dir, f.path)
            have += Self.size(t) ?? Self.size(URL(fileURLWithPath: t.path + Self.part)) ?? 0
        }
        let free = Self.freeSpace(dir)
        let need = known - have
        if need > 0 && free < need + Self.safetyMargin {
            throw DeviceError("Not enough storage: this model needs \(Self.gb(need)) more but only \(Self.gb(free)) is free.", "STORAGE")
        }

        let stateLock = NSLock()
        var total = known
        var done: Int64 = 0
        var inflight: [String: Int64] = [:]
        var lastEmit = Date.distantPast
        func emit(_ file: String?, force: Bool = false) {
            stateLock.lock()
            let now = Date()
            if !force && now.timeIntervalSince(lastEmit) < Self.emitInterval {
                stateLock.unlock()
                return
            }
            lastEmit = now
            let received = done + inflight.values.reduce(0, +)
            let t = max(total, received)
            stateLock.unlock()
            var e: [String: Any] = ["id": job.id, "state": "downloading", "receivedBytes": received, "totalBytes": t]
            if let f = file { e["file"] = f }
            onEvent(e)
        }

        var todo: [ModelFile] = []
        for f in files {
            let t = try Self.resolveInside(dir, f.path)
            try fm.createDirectory(at: t.deletingLastPathComponent(), withIntermediateDirectories: true)
            if let s = Self.size(t), f.size == nil || s == f.size {
                done += s
                if f.size == nil { total += s }
            } else {
                try? fm.removeItem(at: t)
                if let p = Self.size(URL(fileURLWithPath: t.path + Self.part)) { inflight[f.path] = p }
                todo.append(f)
            }
        }
        emit(nil, force: true)

        if !todo.isEmpty {
            let group = DispatchGroup()
            let slots = DispatchSemaphore(value: min(Self.parallel, todo.count))
            var firstError: Error?
            for f in todo {
                slots.wait()
                if job.stopped {
                    slots.signal()
                    break
                }
                group.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    defer {
                        slots.signal()
                        group.leave()
                    }
                    do {
                        try self.downloadOne(job, dir: dir, file: f, headers: headers, onSize: { size in
                            if f.size == nil {
                                stateLock.lock()
                                total += size
                                stateLock.unlock()
                            }
                        }, onProgress: { current in
                            stateLock.lock()
                            inflight[f.path] = current
                            stateLock.unlock()
                            emit(f.path)
                        })
                        let t = try Self.resolveInside(dir, f.path)
                        stateLock.lock()
                        inflight[f.path] = nil
                        done += Self.size(t) ?? 0
                        stateLock.unlock()
                        emit(f.path, force: (f.size ?? Int64.max) > 8 * 1024 * 1024)
                    } catch {
                        stateLock.lock()
                        if firstError == nil {
                            firstError = error
                            job.failed = true
                        }
                        stateLock.unlock()
                        job.stopAll()
                    }
                }
            }
            group.wait()
            if job.canceled { throw DeviceError.canceled() }
            if let e = firstError { throw e }
        }

        // Every file present with the expected size → mark complete.
        var manifest: [[String: Any]] = []
        for f in files {
            let t = try Self.resolveInside(dir, f.path)
            guard let s = Self.size(t), f.size == nil || s == f.size else { throw DeviceError("\(f.path) is incomplete after download", "NETWORK") }
            manifest.append(["path": f.path, "size": s])
        }
        try Self.writeMarker(dir, manifest)
    }

    private static func writeMarker(_ dir: URL, _ manifest: [[String: Any]]) throws {
        let data = try JSONSerialization.data(withJSONObject: ["files": manifest, "completedAt": Int64(Date().timeIntervalSince1970 * 1000)])
        try data.write(to: dir.appendingPathComponent(marker))
    }

    private func downloadOne(_ job: Job, dir: URL, file f: ModelFile, headers: [String: String], onSize: @escaping (Int64) -> Void, onProgress: @escaping (Int64) -> Void) throws {
        let target = try Self.resolveInside(dir, f.path)
        let part = URL(fileURLWithPath: target.path + Self.part)
        var attempt = 0
        var discovered = false
        while true {
            if job.stopped { throw DeviceError.canceled() }
            do {
                try FileFetch(job: job, file: f, part: part, headers: headers, onSize: { s in
                    if !discovered {
                        discovered = true
                        onSize(s)
                    }
                }, onProgress: onProgress).run()
                break
            } catch let e as DeviceError {
                throw e
            } catch {
                if job.stopped { throw DeviceError.canceled() }
                attempt += 1
                if attempt >= Self.maxAttempts {
                    throw DeviceError("Download failed for \(f.path): \(error.localizedDescription)", "NETWORK")
                }
                Thread.sleep(forTimeInterval: 1.5 * Double(attempt))
            }
        }
        try? FileManager.default.removeItem(at: target)
        do { try FileManager.default.moveItem(at: part, to: target) } catch { throw DeviceError("Couldn't write \(target.path)", "STORAGE") }
    }

    // MARK: import

    /// Copies files the user picked into model `id`'s folder in the background, streaming, with `download` events.
    func importFiles(_ id: String, urls: [URL], onEvent: @escaping ([String: Any]) -> Void, onFinish: @escaping ([[String: Any]]?, Error?) -> Void) throws {
        let dir = try dirFor(id)
        if urls.isEmpty { throw DeviceError.canceled("No files picked") }
        let job = try claim(id)
        let background = BackgroundTime("Stitch model import")
        DispatchQueue.global(qos: .userInitiated).async {
            var failure: Error?
            var done: [[String: Any]]?
            var received: Int64 = 0
            var total: Int64 = 0
            let scoped = urls.map { $0.startAccessingSecurityScopedResource() }
            defer { for (u, s) in zip(urls, scoped) where s { u.stopAccessingSecurityScopedResource() } }
            do {
                let fm = FileManager.default
                let sizes = urls.map { (try? $0.resourceValues(forKeys: [.fileSizeKey]))?.fileSize.map(Int64.init) ?? -1 }
                total = sizes.reduce(0) { $0 + max($1, 0) }
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                let free = Self.freeSpace(dir)
                if total > 0 && free < total + Self.safetyMargin {
                    throw DeviceError("Not enough storage: these files need \(Self.gb(total)) but only \(Self.gb(free)) is free.", "STORAGE")
                }
                var names = Set<String>()
                var out: [[String: Any]] = []
                var lastEmit = Date.distantPast
                for (i, src) in urls.enumerated() {
                    let display = src.lastPathComponent
                    var name = Self.safeName(display)
                    if !names.insert(name.lowercased()).inserted {
                        name = "\(i + 1)-\(name)"
                        names.insert(name.lowercased())
                    }
                    let target = try Self.resolveInside(dir, name)
                    let part = URL(fileURLWithPath: target.path + Self.part)
                    try? fm.removeItem(at: part)
                    fm.createFile(atPath: part.path, contents: nil)
                    guard let input = try? FileHandle(forReadingFrom: src), let output = try? FileHandle(forWritingTo: part) else {
                        throw DeviceError("Couldn't open \(display)", "STORAGE")
                    }
                    var written: Int64 = 0
                    defer {
                        try? input.close()
                        try? output.close()
                    }
                    while true {
                        if job.stopped { throw DeviceError.canceled("Import canceled") }
                        let chunk = try autoreleasepool { () throws -> Data in try input.read(upToCount: 1 << 20) ?? Data() }
                        if chunk.isEmpty { break }
                        try output.write(contentsOf: chunk)
                        written += Int64(chunk.count)
                        if Date().timeIntervalSince(lastEmit) >= Self.emitInterval {
                            lastEmit = Date()
                            onEvent(["id": id, "state": "downloading", "receivedBytes": received + written, "totalBytes": max(total, received + written), "file": name])
                        }
                    }
                    try output.synchronize()
                    try? fm.removeItem(at: target)
                    try fm.moveItem(at: part, to: target)
                    received += written
                    out.append(["path": name, "name": display, "size": written])
                }
                // Imports have no catalog list: the manifest names every file in the folder.
                var manifest: [[String: Any]] = []
                if let e = fm.enumerator(at: dir, includingPropertiesForKeys: [.isRegularFileKey]) {
                    for case let f as URL in e where !f.lastPathComponent.hasPrefix(".") && !f.lastPathComponent.hasSuffix(Self.part) {
                        if let s = Self.size(f) {
                            let rel = String(f.standardizedFileURL.path.dropFirst(dir.standardizedFileURL.path.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                            manifest.append(["path": rel, "size": s])
                        }
                    }
                }
                try Self.writeMarker(dir, manifest)
                done = out
            } catch let e {
                failure = job.canceled ? DeviceError.canceled("Import canceled") : e
                if let items = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
                    for f in items where f.lastPathComponent.hasSuffix(Self.part) { try? FileManager.default.removeItem(at: f) }
                }
            }
            self.release(id)
            background.end()
            if failure == nil {
                onEvent(["id": id, "state": "done", "receivedBytes": received, "totalBytes": max(total, received)])
            } else if (failure as? DeviceError)?.code == DeviceError.canceledCode {
                onEvent(["id": id, "state": "canceled", "receivedBytes": received, "totalBytes": total])
            } else {
                onEvent(["id": id, "state": "error", "receivedBytes": received, "totalBytes": total, "error": failure?.localizedDescription ?? "Import failed"])
            }
            onFinish(done, failure)
        }
    }
}

/// One file's fetch into its .part file, resuming with Range; blocks until done. Throws DeviceError for answers that
/// won't change on a retry (gated, not found), anything else for the retry loop.
private final class FileFetch: NSObject, URLSessionDataDelegate {
    private let job: ModelStore.Job
    private let file: ModelFile
    private let part: URL
    private let headers: [String: String]
    private let onSize: (Int64) -> Void
    private let onProgress: (Int64) -> Void
    private let origin: String
    private let finished = DispatchSemaphore(value: 0)
    private var handle: FileHandle?
    private var offset: Int64 = 0
    private var written: Int64 = 0
    private var expected: Int64?
    private var failure: Error?
    private var alreadyComplete = false

    init(job: ModelStore.Job, file: ModelFile, part: URL, headers: [String: String], onSize: @escaping (Int64) -> Void, onProgress: @escaping (Int64) -> Void) {
        self.job = job
        self.file = file
        self.part = part
        self.headers = headers
        self.onSize = onSize
        self.onProgress = onProgress
        self.origin = URL(string: file.url)?.host?.lowercased() ?? ""
    }

    func run() throws {
        offset = ModelStore.size(part) ?? 0
        if let s = file.size, offset > s {
            try? FileManager.default.removeItem(at: part)
            offset = 0
        }
        if let s = file.size, offset == s { return }
        guard let url = URL(string: file.url), url.scheme == "https" || url.scheme == "http" else {
            throw DeviceError.bad("Unsupported link for \(file.path): \(file.url)")
        }
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
        job.lock.lock()
        job.sessions.append(session)
        job.lock.unlock()
        defer {
            session.finishTasksAndInvalidate()
            job.lock.lock()
            job.sessions.removeAll { $0 === session }
            job.lock.unlock()
        }
        session.dataTask(with: request(url)).resume()
        finished.wait()
        if alreadyComplete { return }
        if let e = failure { throw e }
        if job.stopped { throw DeviceError.canceled() }
        if let exp = expected, offset + written != exp {
            throw URLError(.networkConnectionLost, userInfo: [NSLocalizedDescriptionKey: "Connection closed early for \(file.path) (\(offset + written) of \(exp) bytes)"])
        }
    }

    private func request(_ url: URL) -> URLRequest {
        var r = URLRequest(url: url)
        r.setValue("StitchMobile/1.0 (iOS)", forHTTPHeaderField: "User-Agent")
        r.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if url.host?.lowercased() == origin { for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) } }
        if offset > 0 { r.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
        return r
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let next = newRequest.url else { return completionHandler(nil) }
        if task.currentRequest?.url?.scheme == "https" && next.scheme == "http" {
            failure = DeviceError("Refusing an https to http redirect for \(file.path)", "NETWORK")
            return completionHandler(nil)
        }
        // A fresh request: the caller's headers only go to the file's own host.
        completionHandler(request(next))
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else { return completionHandler(.cancel) }
        let code = http.statusCode
        switch code {
        case 206:
            break
        case 200:
            offset = 0
        case 416:
            // Range not satisfiable: the part file already holds everything (or is broken).
            let range = http.value(forHTTPHeaderField: "Content-Range") ?? ""
            if let remote = Int64(range.split(separator: "/").last ?? ""), remote == ModelStore.size(part) {
                onSize(remote)
                alreadyComplete = true
            } else {
                try? FileManager.default.removeItem(at: part)
                failure = URLError(.cannotParseResponse, userInfo: [NSLocalizedDescriptionKey: "Server rejected resume of \(file.path); restarting"])
            }
            return completionHandler(.cancel)
        case 401, 403:
            failure = DeviceError(accessDenied(code), "GATED")
            return completionHandler(.cancel)
        case 404, 410:
            failure = DeviceError("File not found (HTTP \(code)): \(file.url)", "NETWORK")
            return completionHandler(.cancel)
        default:
            failure = URLError(.badServerResponse, userInfo: [NSLocalizedDescriptionKey: "HTTP \(code) for \(file.path)"])
            return completionHandler(.cancel)
        }
        let length = response.expectedContentLength
        if length >= 0 { onSize(offset + length) }
        expected = file.size ?? (length >= 0 ? offset + length : nil)
        do {
            if !FileManager.default.fileExists(atPath: part.path) || offset == 0 {
                FileManager.default.createFile(atPath: part.path, contents: nil)
            }
            let h = try FileHandle(forWritingTo: part)
            try h.truncate(atOffset: UInt64(offset))
            try h.seekToEnd()
            handle = h
            completionHandler(.allow)
        } catch {
            failure = DeviceError("Couldn't write \(part.path)", "STORAGE")
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if job.stopped {
            dataTask.cancel()
            return
        }
        do {
            try handle?.write(contentsOf: data)
            written += Int64(data.count)
            onProgress(offset + written)
        } catch {
            failure = DeviceError("Couldn't write \(file.path): \(error.localizedDescription)", "STORAGE")
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        try? handle?.synchronize()
        try? handle?.close()
        handle = nil
        if let e = error, failure == nil, !alreadyComplete {
            failure = job.stopped ? DeviceError.canceled() : e
        }
        finished.signal()
    }

    private func accessDenied(_ code: Int) -> String {
        let host = origin
        if host.hasSuffix("huggingface.co") || host.hasSuffix("hf.co") {
            return "Access denied (HTTP \(code)) for \(file.path). If this is a gated Hugging Face model, accept its license on huggingface.co and add your access token."
        }
        if host.hasSuffix("civitai.com") {
            return "Civitai refused the download (HTTP \(code)) for \(file.path). Some Civitai models need you to be signed in: add your Civitai API key to the link (?token=...)."
        }
        return "Access denied (HTTP \(code)) for \(file.path) at \(host)."
    }
}

/// Extra time to finish a download or import after the app goes to the background (iOS gives about 30 s).
final class BackgroundTime {
    private var id: UIBackgroundTaskIdentifier = .invalid
    private let lock = NSLock()

    init(_ name: String) {
        DispatchQueue.main.async {
            self.lock.lock()
            self.id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in self?.end() }
            self.lock.unlock()
        }
    }

    func end() {
        DispatchQueue.main.async {
            self.lock.lock()
            let id = self.id
            self.id = .invalid
            self.lock.unlock()
            if id != .invalid { UIApplication.shared.endBackgroundTask(id) }
        }
    }
}
