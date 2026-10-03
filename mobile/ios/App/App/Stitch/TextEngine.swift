import Foundation
#if canImport(StitchNativeKit)
import StitchNativeKit
#endif

/// Whether this build carries llama.cpp (the StitchNative package, built by mobile/scripts/native-ios.mjs).
enum LlamaRuntime {
    #if canImport(StitchNativeKit)
    static let available = true
    #else
    static let available = false
    #endif
}

struct ChatTurn {
    let role: String
    let content: String
}

struct TextRequest {
    let requestId: String
    let modelPath: String
    let backend: String
    let system: String?
    let messages: [ChatTurn]
    let maxTokens: Int?
    let temperature: Double?
    let topP: Double?
    let topK: Int?
    let stop: [String]
    let contextLength: Int?
    let config: [String: Any]
}

struct TextResult {
    let text: String
    let stopReason: String
    let backend: String
    let tokensPerSecond: Double?
}

/// System + turns the way chat templates want them (Android's TextEngine.shape): system parts merged, consecutive
/// same-role turns merged, a user turn first and last (templates like Gemma's insist).
func shapeChat(_ system: String?, _ messages: [ChatTurn]) -> (String?, [ChatTurn], String) {
    var systemParts: [String] = []
    if let s = system?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { systemParts.append(s) }
    var turns: [ChatTurn] = []
    for m in messages {
        let role: String
        switch m.role {
        case "system":
            let t = m.content.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { systemParts.append(t) }
            continue
        case "assistant", "model": role = "assistant"
        default: role = "user"
        }
        if let last = turns.last, last.role == role {
            turns[turns.count - 1] = ChatTurn(role: role, content: last.content + "\n\n" + m.content)
        } else {
            turns.append(ChatTurn(role: role, content: m.content))
        }
    }
    if turns.first?.role == "assistant" { turns.insert(ChatTurn(role: "user", content: "Begin."), at: 0) }
    let prompt = turns.last?.role == "user" ? turns.removeLast().content : "Continue."
    return (systemParts.isEmpty ? nil : systemParts.joined(separator: "\n\n"), turns, prompt)
}

/// Streams text while watching for stop sequences; text that could still become one is held back (StopMatcher.kt).
final class StopMatcher {
    private let stops: [String]
    private var buffer = ""
    private var emitted = 0 // in Characters
    private(set) var stopped = false

    init(_ stops: [String]) { self.stops = stops.filter { !$0.isEmpty } }

    var text: String { buffer }

    func feed(_ delta: String) -> String {
        if stopped || delta.isEmpty { return "" }
        buffer += delta
        if stops.isEmpty { return drain(buffer.count) }
        let chars = Array(buffer)
        let maxLen = stops.map { $0.count }.max() ?? 0
        let from = max(0, emitted - maxLen)
        let hay = String(chars[from...])
        var cut: Int?
        for s in stops {
            if let r = hay.range(of: s) {
                let i = from + hay.distance(from: hay.startIndex, to: r.lowerBound)
                if cut == nil || i < cut! { cut = i }
            }
        }
        if let c = cut {
            stopped = true
            let end = max(c, emitted)
            let out = end > emitted ? String(chars[emitted..<end]) : ""
            buffer = String(chars[0..<c])
            emitted = buffer.count
            return out
        }
        // Hold back the longest tail that is a proper prefix of some stop sequence.
        var hold = 0
        for s in stops {
            let sc = Array(s)
            let limit = min(sc.count - 1, chars.count - emitted)
            if limit < 1 { continue }
            for k in stride(from: limit, through: 1, by: -1) {
                if k <= hold { break }
                if Array(chars[(chars.count - k)...]) == Array(sc[0..<k]) {
                    hold = k
                    break
                }
            }
        }
        return drain(chars.count - hold)
    }

    func flush() -> String { stopped ? "" : drain(buffer.count) }

    private func drain(_ end: Int) -> String {
        if end <= emitted { return "" }
        let chars = Array(buffer)
        let out = String(chars[emitted..<end])
        emitted = end
        return out
    }
}

/// Streaming find-and-replace for a model's own reasoning markers → `<think>` / `</think>` (TagRewriter.kt).
final class TagRewriter {
    private let tags: [(String, String)]
    private var buffer = ""

    init(_ replacements: [String: String]) {
        tags = replacements.filter { !$0.key.isEmpty }.map { ($0.key, $0.value) }.sorted { $0.0.count > $1.0.count }
    }

    func feed(_ chunk: String) -> String {
        if tags.isEmpty { return chunk }
        buffer += chunk
        var out = ""
        var rest = Substring(buffer)
        outer: while !rest.isEmpty {
            for (k, v) in tags where rest.hasPrefix(k) {
                out += v
                rest = rest.dropFirst(k.count)
                continue outer
            }
            // Could a tag start here but not be complete yet? Keep the rest for the next chunk.
            if tags.contains(where: { $0.0.count > rest.count && $0.0.hasPrefix(String(rest)) }) { break }
            out.append(rest.first!)
            rest = rest.dropFirst()
        }
        buffer = String(rest)
        return out
    }

    func flush() -> String {
        let b = buffer
        buffer = ""
        return b
    }
}

/// llama.cpp chat for GGUF models (format 'gguf'), on Metal or the CPU (GgufEngine.kt). One model stays loaded
/// (memory-mapped) until another model, backend or context size is asked for; the KV cache is kept between requests
/// so a growing chat only evaluates its new turns; the chat template is the model's own. Requests are serialized
/// by the caller (the text worker).
final class GgufEngine {
    static let defaultContext = 4096
    static let maxContext = 32768
    private static let thinkOpen = "<think>"
    private static let thinkClose = "</think>"

    private struct Key: Equatable {
        let path: String
        let gpu: Bool
        let nCtx: Int
    }

    private final class Running {
        var aborted = false
        var handle: OpaquePointer?
    }

    private var key: Key?
    private var handle: OpaquePointer?
    private var running: [String: Running] = [:]
    private var earlyAborts = Set<String>()
    private let lock = NSLock()

    var loadedModelPath: String? {
        lock.lock()
        defer { lock.unlock() }
        return key?.path
    }

    func abort(_ requestId: String) {
        lock.lock()
        defer { lock.unlock() }
        guard let run = running[requestId] else {
            earlyAborts.insert(requestId)
            return
        }
        run.aborted = true
        #if canImport(StitchNativeKit)
        if let h = run.handle { stitch_llama_abort(h) }
        #endif
    }

    func unload() {
        lock.lock()
        defer { lock.unlock() }
        #if canImport(StitchNativeKit)
        if let h = handle { stitch_llama_free(h) }
        #endif
        handle = nil
        key = nil
    }

    /// Blocking; call from the text worker.
    func generate(_ req: TextRequest, onDelta: @escaping (String) -> Void) throws -> TextResult {
        #if canImport(StitchNativeKit)
        guard FileManager.default.fileExists(atPath: req.modelPath) else {
            throw DeviceError("Model file not found: \(req.modelPath). Download the model first.", "MODEL_MISSING")
        }
        lock.lock()
        if earlyAborts.remove(req.requestId) != nil {
            lock.unlock()
            return TextResult(text: "", stopReason: "abort", backend: req.backend, tokensPerSecond: nil)
        }
        let run = Running()
        running[req.requestId] = run
        lock.unlock()
        defer {
            lock.lock()
            running[req.requestId] = nil
            lock.unlock()
        }
        let gpu = req.backend != "cpu"
        let h = try ensureModel(req, gpu: gpu)
        lock.lock()
        run.handle = h
        let aborted = run.aborted
        lock.unlock()
        if aborted { return TextResult(text: "", stopReason: "abort", backend: gpu ? "gpu" : "cpu", tokensPerSecond: nil) }
        return try chat(h, req, run, gpu: gpu, onDelta: onDelta)
        #else
        throw DeviceError.unsupported("On-device text models aren't in this iPhone build yet.")
        #endif
    }

    #if canImport(StitchNativeKit)
    private func ensureModel(_ req: TextRequest, gpu: Bool) throws -> OpaquePointer {
        lock.lock()
        defer { lock.unlock() }
        let nCtx = min(max(req.contextLength ?? Self.defaultContext, 512), Self.maxContext)
        let want = Key(path: req.modelPath, gpu: gpu, nCtx: nCtx)
        if let h = handle, key == want { return h }
        // Keep a loaded model when a request just doesn't say how much context it wants.
        if let h = handle, key?.path == want.path, key?.gpu == gpu, req.contextLength == nil { return h }
        if let h = handle { stitch_llama_free(h) }
        handle = nil
        key = nil
        var err = [CChar](repeating: 0, count: 1024)
        let errLen = err.count
        let threads = max(2, min(ProcessInfo.processInfo.activeProcessorCount - 2, 4))
        guard let h = stitch_llama_load(req.modelPath, gpu, Int32(nCtx), Int32(threads), Int32(gpu ? 512 : 256), &err, errLen) else {
            let msg = String(cString: err)
            if msg.localizedCaseInsensitiveContains("memory") { throw DeviceError.outOfMemory(gpu ? "gpu" : "cpu") }
            throw DeviceError(msg.isEmpty ? "llama.cpp couldn't load the model" : msg, gpu ? "BACKEND_INIT" : "ERROR")
        }
        handle = h
        key = want
        return h
    }

    private func chat(_ h: OpaquePointer, _ req: TextRequest, _ run: Running, gpu: Bool, onDelta: @escaping (String) -> Void) throws -> TextResult {
        let thinking = req.config["enableThinking"] as? Bool == true
        let (sys, history, prompt) = shapeChat(req.system, req.messages)
        var msgs: [[String: String]] = []
        if let s = sys { msgs.append(["role": "system", "content": s]) }
        for t in history { msgs.append(["role": t.role, "content": t.content]) }
        msgs.append(["role": "user", "content": prompt])
        let msgJson = String(decoding: try JSONSerialization.data(withJSONObject: msgs), as: UTF8.self)
        var err = [CChar](repeating: 0, count: 1024)
        let errLen = err.count
        guard let raw = stitch_llama_render(h, msgJson, thinking, &err, errLen) else {
            throw DeviceError(String(cString: err).isEmpty ? "Chat template failed" : String(cString: err))
        }
        let renderedText = String(cString: raw)
        stitch_free(raw)
        let rendered = (try? JSONSerialization.jsonObject(with: Data(renderedText.utf8))) as? [String: Any] ?? [:]
        let fullPrompt = rendered["prompt"] as? String ?? ""

        // Reasoning markers → <think> / </think>; a template may already have opened the block in the prompt.
        let start = (rendered["thinkingStart"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let ends = (rendered["thinkingEnds"] as? [String] ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        var replacements: [String: String] = [:]
        if !start.isEmpty && start != Self.thinkOpen { replacements[start] = Self.thinkOpen }
        for e in ends where !e.isEmpty && e != Self.thinkClose { replacements[e] = Self.thinkClose }
        let rewriter = TagRewriter(replacements)
        let genPrompt = (rendered["generationPrompt"] as? String ?? "")
        let forcedOpen = !start.isEmpty && genPrompt.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix(start)

        let matcher = StopMatcher(req.stop + (rendered["stops"] as? [String] ?? []))
        func emit(_ text: String) {
            if text.isEmpty || matcher.stopped { return }
            let out = matcher.feed(text)
            if !out.isEmpty { onDelta(out) }
        }
        if forcedOpen { emit(Self.thinkOpen) }

        let cfg = req.config
        let sampling = cfg["sampling"] as? [String: Any] ?? [:]
        func num(_ k: String) -> Double? { (sampling[k] as? NSNumber)?.doubleValue ?? (cfg[k] as? NSNumber)?.doubleValue }
        let temperature = min(max(req.temperature ?? num("temperature") ?? 0.8, 0), 2)
        let topP = min(max(req.topP ?? num("topP") ?? 0.95, 0), 1)
        let topK = req.topK ?? num("topK").map { Int($0) } ?? 40
        let minP = num("minP") ?? 0.05
        let repeatPenalty = num("repeatPenalty") ?? 1.0

        final class Sink {
            var pending = Data()
            let onText: (String) -> Bool
            init(_ onText: @escaping (String) -> Bool) { self.onText = onText }
        }
        let sink = Sink { piece in
            emit(rewriter.feed(piece))
            return !matcher.stopped && !run.aborted
        }
        let user = Unmanaged.passRetained(sink).toOpaque()
        defer { Unmanaged<Sink>.fromOpaque(user).release() }
        let callback: stitch_sink = { bytes, len, ctx in
            guard let ctx = ctx, let bytes = bytes else { return false }
            let s = Unmanaged<Sink>.fromOpaque(ctx).takeUnretainedValue()
            let text = String(decoding: UnsafeRawBufferPointer(start: bytes, count: len), as: UTF8.self)
            return s.onText(text)
        }
        guard let resultRaw = stitch_llama_generate(h, fullPrompt, Int32(req.maxTokens ?? 0), Float(temperature), Float(topP), Int32(topK), Float(minP), Float(repeatPenalty), UInt32.random(in: 1..<UInt32.max), callback, user, &err, errLen) else {
            if run.aborted { return TextResult(text: matcher.text, stopReason: "abort", backend: gpu ? "gpu" : "cpu", tokensPerSecond: nil) }
            let msg = String(cString: err)
            if msg.localizedCaseInsensitiveContains("memory") || msg.localizedCaseInsensitiveContains("alloc") { throw DeviceError.outOfMemory(gpu ? "gpu" : "cpu") }
            throw DeviceError(msg.isEmpty ? "llama.cpp failed" : msg)
        }
        let resultText = String(cString: resultRaw)
        stitch_free(resultRaw)
        let result = (try? JSONSerialization.jsonObject(with: Data(resultText.utf8))) as? [String: Any] ?? [:]
        emit(rewriter.flush())
        let tail = matcher.flush()
        if !tail.isEmpty { onDelta(tail) }
        let stop = result["stop"] as? String ?? ""
        let reason = run.aborted || stop == "abort" ? "abort" : stop == "length" ? "length" : "stop"
        let genTokens = (result["genTokens"] as? NSNumber)?.doubleValue ?? 0
        let genMs = (result["genMs"] as? NSNumber)?.doubleValue ?? 0
        let tps = genTokens > 1 && genMs > 0 ? genTokens * 1000 / genMs : nil
        return TextResult(text: matcher.text, stopReason: reason, backend: gpu ? "gpu" : "cpu", tokensPerSecond: tps)
    }
    #endif
}
