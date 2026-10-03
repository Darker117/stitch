import Foundation
#if canImport(StitchNativeKit)
import StitchNativeKit
#endif

/// Downloaded voices (format 'tts-onnx': Kokoro, Kitten, Matcha, VITS / Piper) through sherpa-onnx on the CPU — Android's
/// VoiceEngine.kt. The catalog `config` names the engine and the files inside the model folder (comma-separated lists
/// resolve each entry); one voice stays loaded until another is asked for.
final class NeuralVoice {
    private var handle: OpaquePointer?
    private var key: String?
    private(set) var loadedDir: String?

    func unload() {
        #if canImport(StitchNativeKit)
        if let h = handle { stitch_tts_free(h) }
        #endif
        handle = nil
        key = nil
        loadedDir = nil
    }

    /// Blocking: call from the voice worker. Returns (sample rate, seconds).
    func speak(dir rawDir: String, config cfg: [String: Any], text: String, voice: String?, speed: Double, to out: URL) throws -> (Int, Double) {
        #if canImport(StitchNativeKit)
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty { throw DeviceError.bad("Nothing to say") }
        let h = try ensure(Paths.local(rawDir), cfg)
        let sid = Int32(voice?.trimmingCharacters(in: .whitespaces) ?? "") ?? 0
        let lang = (cfg["langBySid"] as? [String: Any])?[String(sid)] as? String
        var count: Int32 = 0
        var rate: Int32 = 0
        var err = [CChar](repeating: 0, count: 512)
        let errLen = err.count
        guard let samples = stitch_tts_generate(h, clean, sid, Float(min(max(speed, 0.5), 2.0)), lang, &count, &rate, &err, errLen) else {
            let msg = String(cString: err)
            throw DeviceError(msg.isEmpty ? "The voice model produced no audio for this text." : msg)
        }
        defer { stitch_free(samples) }
        let n = Int(count)
        var pcm = [Int16](repeating: 0, count: n)
        for i in 0..<n { pcm[i] = Int16(max(-1, min(1, samples[i])) * 32767) }
        try Wav.write(pcm, sampleRate: Int(rate), to: out)
        return (Int(rate), Double(n) / Double(max(rate, 1)))
        #else
        throw DeviceError.unsupported("This voice isn't in the iPhone build yet — the iPhone's own voices work, or use your PC's.")
        #endif
    }

    #if canImport(StitchNativeKit)
    private func ensure(_ dir: URL, _ cfg: [String: Any]) throws -> OpaquePointer {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: dir.path, isDirectory: &isDir), isDir.boolValue else {
            throw DeviceError("Voice model folder not found: \(dir.path). Download it first.", "MODEL_MISSING")
        }
        let engine = cfg["engine"] as? String ?? "vits"
        let wantKey = "\(dir.path)|\(engine)|\(cfg["lang"] as? String ?? "")"
        if let h = handle, key == wantKey { return h }
        unload()

        func path(_ k: String, _ def: String? = nil) throws -> String {
            let rel = (cfg[k] as? String) ?? def ?? ""
            if rel.isEmpty { return "" }
            return try rel.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }.map { part in
                let f = try ModelStore.resolveInside(dir, part)
                guard FileManager.default.fileExists(atPath: f.path) else { throw DeviceError("Voice model file missing: \(part)", "MODEL_MISSING") }
                return f.path
            }.joined(separator: ",")
        }
        func num(_ k: String, _ def: Double) -> Double { (cfg[k] as? NSNumber)?.doubleValue ?? def }

        var c: [String: Any] = [
            "engine": engine,
            "numThreads": (cfg["numThreads"] as? NSNumber)?.intValue ?? (ProcessInfo.processInfo.activeProcessorCount >= 6 ? 4 : 2),
            "lengthScale": num("lengthScale", 1),
            "silenceScale": num("silenceScale", 0.2),
            "ruleFsts": try path("ruleFsts"),
            "tokens": try path("tokens", "tokens.txt"),
            "lexicon": try path("lexicon"),
            "model": try path("model", "model.onnx")
        ]
        switch engine {
        case "kokoro":
            c["voices"] = try path("voices", "voices.bin")
            c["dataDir"] = try path("dataDir", "espeak-ng-data")
            c["lang"] = cfg["lang"] as? String ?? ""
        case "kitten":
            c["voices"] = try path("voices", "voices.bin")
            c["dataDir"] = try path("dataDir", "espeak-ng-data")
        case "matcha":
            c["vocoder"] = try path("vocoder")
            c["dataDir"] = try path("dataDir")
            c["noiseScale"] = num("noiseScale", 1)
        default:
            c["dataDir"] = try path("dataDir")
            c["noiseScale"] = num("noiseScale", 0.667)
            c["noiseScaleW"] = num("noiseScaleW", 0.8)
        }
        let json = String(decoding: try JSONSerialization.data(withJSONObject: c), as: UTF8.self)
        var err = [CChar](repeating: 0, count: 512)
        let errLen = err.count
        guard let h = stitch_tts_create(json, &err, errLen) else {
            let msg = String(cString: err)
            throw DeviceError("Couldn't start the CPU voice: \(msg.isEmpty ? "the voice model failed to load" : msg)", "BACKEND_INIT")
        }
        handle = h
        key = wantKey
        loadedDir = dir.standardizedFileURL.path
        return h
    }
    #endif
}
