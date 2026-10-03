import Foundation
import UIKit
#if canImport(StitchNativeKit)
import StitchNativeKit
#endif

struct ImageRequest {
    let jobId: String
    let backend: String
    let dir: String
    let prompt: String
    let negativePrompt: String?
    let steps: Int
    let guidance: Double
    let seed: Int64
    let width: Int
    let height: Int
    let scheduler: String
    let config: [String: Any]
}

/// stable-diffusion.cpp (format 'sd-cpp') on Metal or the CPU — Android's SdCppEngine.kt: one checkpoint
/// (.safetensors / .ckpt / .gguf; SD 1.x, 2.x, SDXL, Turbo, LCM merges …) with an optional VAE / TAESD and per-image
/// LoRAs named in the catalog `config` (vae, taesd, loras [{path, scale}], sampler, schedule, clipSkip, flashAttn,
/// previews). The weights stay loaded between images of the same model and backend. Runs on the image worker.
final class SdCppEngine {
    static let checkpointExtensions: Set<String> = ["safetensors", "ckpt", "gguf", "sft", "pt", "pth"]

    private struct Key: Equatable {
        let model: String
        let vae: String?
        let taesd: String?
        let gpu: Bool
        let flashAttn: Bool
    }

    private var handle: OpaquePointer?
    private var key: Key?
    private(set) var loadedDir: String?
    private var runningJob: String?
    private var canceled = false
    private var earlyCancels = Set<String>()
    private let lock = NSLock()

    func cancel(_ jobId: String) {
        lock.lock()
        defer { lock.unlock() }
        if runningJob == jobId {
            canceled = true
            #if canImport(StitchNativeKit)
            if let h = handle { stitch_sd_cancel(h) }
            #endif
        } else {
            earlyCancels.insert(jobId)
        }
    }

    func unload() {
        lock.lock()
        defer { lock.unlock() }
        #if canImport(StitchNativeKit)
        if let h = handle { stitch_sd_free(h) }
        #endif
        handle = nil
        key = nil
        loadedDir = nil
    }

    static func roundTo64(_ v: Int) -> Int { min(max((min(max(v, 256), 1536) + 32) / 64 * 64, 256), 1536) }

    /// The app's scheduler names → stable-diffusion.cpp sample methods ("" = the model's default).
    static func sampler(for scheduler: String) -> String {
        switch scheduler.lowercased() {
        case "euler": return "euler"
        case "euler-a", "euler_a": return "euler_a"
        case "lcm": return "lcm"
        case "turbo", "", "default": return ""
        default: return scheduler
        }
    }

    /// Blocking; call from the image worker. `onProgress(step, steps, phase, preview data URL)`.
    func generate(_ req: ImageRequest, file: String?, onProgress: @escaping (Int, Int, String, String?) -> Void) throws -> [String: Any] {
        #if canImport(StitchNativeKit)
        lock.lock()
        if earlyCancels.remove(req.jobId) != nil {
            lock.unlock()
            throw DeviceError.canceled("Image canceled")
        }
        runningJob = req.jobId
        canceled = false
        lock.unlock()
        defer {
            lock.lock()
            runningJob = nil
            lock.unlock()
        }
        let started = Date()
        let dir = Paths.local(req.dir)
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else {
            throw DeviceError("Model folder not found: \(req.dir). Download the model first.", "MODEL_MISSING")
        }
        let cfg = req.config
        let model = try resolveCheckpoint(dir, file ?? cfg["checkpoint"] as? String)
        func inside(_ k: String) throws -> URL? {
            guard let p = cfg[k] as? String, !p.isEmpty else { return nil }
            let f = try ModelStore.resolveInside(dir, p)
            guard FileManager.default.fileExists(atPath: f.path) else { throw DeviceError("Model file missing: \(p)", "MODEL_MISSING") }
            return f
        }
        let vae = try inside("vae")
        let taesd = try inside("taesd")
        var loraPaths: [String] = []
        var loraScales: [Float] = []
        for l in (cfg["loras"] as? [[String: Any]]) ?? [] {
            guard let p = l["path"] as? String else { continue }
            let f = try ModelStore.resolveInside(dir, p)
            guard FileManager.default.fileExists(atPath: f.path) else { throw DeviceError("LoRA file missing: \(p)", "MODEL_MISSING") }
            loraPaths.append(f.path)
            loraScales.append((l["scale"] as? NSNumber)?.floatValue ?? 1)
        }

        let gpu = req.backend != "cpu"
        let steps = min(max(req.steps, 1), 100)
        onProgress(0, steps, "loading", nil)
        let h = try ensureContext(Key(model: model.path, vae: vae?.path, taesd: taesd?.path, gpu: gpu, flashAttn: cfg["flashAttn"] as? Bool != false), dir: dir)
        if isCanceled { throw DeviceError.canceled("Image canceled") }

        let width = Self.roundTo64(req.width)
        let height = Self.roundTo64(req.height)
        let sampler = cfg["sampler"] as? String ?? Self.sampler(for: req.scheduler)
        let schedule = cfg["schedule"] as? String ?? ""
        onProgress(0, steps, "encoding", nil)

        final class Box {
            let steps: Int
            let onProgress: (Int, Int, String, String?) -> Void
            var lastPreview = Date.distantPast
            init(steps: Int, onProgress: @escaping (Int, Int, String, String?) -> Void) {
                self.steps = steps
                self.onProgress = onProgress
            }
        }
        let box = Box(steps: steps, onProgress: onProgress)
        let user = Unmanaged.passRetained(box).toOpaque()
        defer { Unmanaged<Box>.fromOpaque(user).release() }
        let progress: stitch_sd_progress = { step, total, ctx in
            guard let ctx = ctx else { return }
            let b = Unmanaged<Box>.fromOpaque(ctx).takeUnretainedValue()
            // Tensor loading reports progress too; only sampling steps count.
            guard Int(total) == b.steps else { return }
            b.onProgress(Int(step), b.steps, Int(step) >= b.steps ? "decoding" : "denoising", nil)
        }
        let preview: stitch_sd_preview = { step, pixels, w, h, channels, ctx in
            guard let ctx = ctx, let pixels = pixels else { return }
            let b = Unmanaged<Box>.fromOpaque(ctx).takeUnretainedValue()
            guard Int(step) < b.steps, Date().timeIntervalSince(b.lastPreview) > 0.25 else { return }
            b.lastPreview = Date()
            if let url = SdCppEngine.previewDataUrl(pixels, Int(w), Int(h), Int(channels)) {
                b.onProgress(Int(step), b.steps, "denoising", url)
            }
        }
        var err = [CChar](repeating: 0, count: 1024)
        let errLen = err.count
        var outW: Int32 = 0
        var outH: Int32 = 0
        let cPaths = loraPaths.map { strdup($0) }
        defer { cPaths.forEach { free($0) } }
        let rgb: UnsafeMutablePointer<UInt8>? = cPaths.withUnsafeBufferPointer { pathBuf in
            pathBuf.withMemoryRebound(to: UnsafePointer<CChar>?.self) { paths in
                loraScales.withUnsafeBufferPointer { scales in
                    stitch_sd_generate(h, req.prompt, req.negativePrompt ?? "", Int32(width), Int32(height), Int32(steps), Float(req.guidance), req.seed,
                                       sampler, schedule, Int32((cfg["clipSkip"] as? NSNumber)?.intValue ?? -1),
                                       paths.isEmpty ? nil : paths.baseAddress, scales.isEmpty ? nil : scales.baseAddress, Int32(paths.count),
                                       cfg["previews"] as? Bool != false, progress, preview, user, &outW, &outH, &err, errLen)
                }
            }
        }
        if isCanceled {
            if let p = rgb { stitch_free(p) }
            throw DeviceError.canceled("Image canceled")
        }
        guard let pixels = rgb else {
            let msg = String(cString: err)
            if msg.localizedCaseInsensitiveContains("memory") || msg.localizedCaseInsensitiveContains("alloc") { throw DeviceError.outOfMemory(gpu ? "gpu" : "cpu") }
            throw DeviceError(msg.isEmpty ? "Image generation failed" : msg)
        }
        defer { stitch_free(pixels) }
        let file = try Self.savePng(pixels, Int(outW), Int(outH), jobId: req.jobId)
        return ["path": file.path, "width": Int(outW), "height": Int(outH), "seed": req.seed, "backend": gpu ? "gpu" : "cpu",
                "seconds": Date().timeIntervalSince(started).rounded(to: 2)]
        #else
        throw DeviceError.unsupported("Making pictures on the iPhone itself isn't in this build yet — Create uses your PC.")
        #endif
    }

    private var isCanceled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return canceled
    }

    #if canImport(StitchNativeKit)
    private func ensureContext(_ want: Key, dir: URL) throws -> OpaquePointer {
        lock.lock()
        defer { lock.unlock() }
        if let h = handle, key == want { return h }
        if let h = handle { stitch_sd_free(h) }
        handle = nil
        key = nil
        loadedDir = nil
        var err = [CChar](repeating: 0, count: 1024)
        let errLen = err.count
        let threads = max(2, min(ProcessInfo.processInfo.activeProcessorCount - 1, 5))
        guard let h = stitch_sd_load(want.model, want.vae, want.taesd, want.gpu, Int32(threads), want.flashAttn, &err, errLen) else {
            let msg = String(cString: err)
            if msg.localizedCaseInsensitiveContains("memory") || msg.localizedCaseInsensitiveContains("alloc") { throw DeviceError.outOfMemory(want.gpu ? "gpu" : "cpu") }
            throw DeviceError(msg.isEmpty ? "stable-diffusion.cpp couldn't load the model" : msg, want.gpu ? "BACKEND_INIT" : "ERROR")
        }
        handle = h
        key = want
        loadedDir = dir.standardizedFileURL.path
        return h
    }
    #endif

    private func resolveCheckpoint(_ dir: URL, _ file: String?) throws -> URL {
        if let f = file, !f.isEmpty {
            let u = try ModelStore.resolveInside(dir, f)
            guard FileManager.default.fileExists(atPath: u.path) else { throw DeviceError("Checkpoint not found: \(f). Download the model first.", "MODEL_MISSING") }
            return u
        }
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.fileSizeKey])) ?? []
        let best = files.filter { Self.checkpointExtensions.contains($0.pathExtension.lowercased()) }
            .max { (ModelStore.size($0) ?? 0) < (ModelStore.size($1) ?? 0) }
        guard let b = best else { throw DeviceError("No checkpoint (.safetensors / .ckpt / .gguf) in \(dir.lastPathComponent)", "MODEL_MISSING") }
        return b
    }

    static func cgImage(_ pixels: UnsafePointer<UInt8>, _ w: Int, _ h: Int, channels: Int) -> CGImage? {
        var rgba = [UInt8](repeating: 255, count: w * h * 4)
        for i in 0..<(w * h) {
            let o = i * channels
            rgba[i * 4] = pixels[o]
            rgba[i * 4 + 1] = channels > 1 ? pixels[o + 1] : pixels[o]
            rgba[i * 4 + 2] = channels > 2 ? pixels[o + 2] : pixels[o]
        }
        guard let provider = CGDataProvider(data: Data(rgba) as CFData) else { return nil }
        return CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue), provider: provider, decode: nil,
                       shouldInterpolate: false, intent: .defaultIntent)
    }

    static func previewDataUrl(_ pixels: UnsafePointer<UInt8>, _ w: Int, _ h: Int, _ channels: Int) -> String? {
        guard w > 0, h > 0, let cg = cgImage(pixels, w, h, channels: channels), let jpeg = UIImage(cgImage: cg).jpegData(compressionQuality: 0.7) else { return nil }
        return "data:image/jpeg;base64," + jpeg.base64EncodedString()
    }

    static func savePng(_ pixels: UnsafePointer<UInt8>, _ w: Int, _ h: Int, jobId: String) throws -> URL {
        guard let cg = cgImage(pixels, w, h, channels: 3), let png = UIImage(cgImage: cg).pngData() else { throw DeviceError("Couldn't write the picture") }
        let dir = Paths.caches.appendingPathComponent("stitch-out", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let safe = String(jobId.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression).prefix(80))
        let file = dir.appendingPathComponent("img-\(safe)-\(Int(Date().timeIntervalSince1970 * 1000)).png")
        try png.write(to: file)
        return file
    }
}
