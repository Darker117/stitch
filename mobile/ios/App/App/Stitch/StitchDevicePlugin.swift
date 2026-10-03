import AVFoundation
import UIKit
import UniformTypeIdentifiers
import Capacitor

/// `StitchDevice`: on-device text (llama.cpp on Metal, for GGUF models), pictures (stable-diffusion.cpp on Metal, for
/// .safetensors / .ckpt / .gguf checkpoints), voice (the iPhone's own voices, and downloaded Kokoro / Piper … voices
/// through sherpa-onnx) and model
/// downloads / imports, plus the safe-area and keyboard insets and the back swipe. Contract: mobile/src/device/plugin.ts
/// (Android: StitchDevicePlugin.kt). Formats the iPhone doesn't run (LiteRT-LM, ONNX, Snapdragon NPU builds) are
/// reported unavailable in `info().runtimes`, so the web side only offers what works here.
@objc(StitchDevicePlugin)
public class StitchDevicePlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "StitchDevicePlugin"
    public let jsName = "StitchDevice"
    public let pluginMethods: [CAPPluginMethod] = [
        "info", "insets", "setBackGesture",
        "download", "cancelDownload", "importFiles", "status", "deleteModel",
        "textGenerate", "textAbort", "imageGenerate", "imageCancel",
        "speak", "systemVoices",
        "webStatus", "webStart", "webStop", "webSearch", "webPage",
        "unload", "deleteFile"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private let store = ModelStore()
    private let gguf = GgufEngine()
    private let sdcpp = SdCppEngine()
    private lazy var systemVoice = SystemVoice()
    private let neuralVoice = NeuralVoice()
    private let io = DispatchQueue(label: "stitch.device.io", qos: .userInitiated, attributes: .concurrent)
    private let textWorker = SerialWorker("stitch.device.text")
    private let voiceWorker = SerialWorker("stitch.device.voice")
    private let imageWorker = SerialWorker("stitch.device.image")
    private var keyboard: CGFloat = 0
    private var lastInsets: [String: Double] = [:]
    private var importCall: CAPPluginCall?

    override public func load() {
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(keyboardChanged(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        nc.addObserver(self, selector: #selector(keyboardChanged(_:)), name: UIResponder.keyboardWillHideNotification, object: nil)
        nc.addObserver(self, selector: #selector(memoryWarning), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
    }

    // MARK: device

    @objc func info(_ call: CAPPluginCall) {
        io.async { call.resolve(DeviceProbe.info()) }
    }

    /// Safe areas and the keyboard in CSS px (1 pt). `bottom` is 0 while the keyboard is up (it covers the home
    /// indicator), like Android's.
    private func currentInsets() -> [String: Double] {
        let view = bridge?.viewController?.view
        let safe = view?.window?.safeAreaInsets ?? view?.safeAreaInsets ?? .zero
        let kb = Double(keyboard)
        return [
            "top": Double(safe.top),
            "bottom": kb > 0 ? 0 : Double(safe.bottom),
            "left": Double(safe.left),
            "right": Double(safe.right),
            "ime": kb
        ]
    }

    @objc func insets(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(self.currentInsets()) }
    }

    /// Called by the view controller when the safe area or layout changes (main thread).
    func insetsChanged() {
        let now = currentInsets()
        if now != lastInsets {
            lastInsets = now
            notifyListeners("insets", data: now)
        }
    }

    @objc private func keyboardChanged(_ n: Notification) {
        var height: CGFloat = 0
        if n.name != UIResponder.keyboardWillHideNotification, let frame = (n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue,
           let window = bridge?.viewController?.view.window {
            let local = window.convert(frame, from: nil)
            height = max(0, window.bounds.maxY - local.minY)
        }
        DispatchQueue.main.async {
            self.keyboard = height
            self.insetsChanged()
        }
    }

    @objc func setBackGesture(_ call: CAPPluginCall) {
        (bridge?.viewController as? StitchBridgeViewController)?.setBackGesture(call.bool("on") ?? true)
        call.resolve()
    }

    /// The left-edge swipe was released past the line: the web side goes back (src/shell/back.ts).
    func backGesture() {
        notifyListeners("back", data: [:])
    }

    @objc private func memoryWarning() {
        // iOS ends apps that keep growing: let the loaded model go when it warns.
        textWorker.async { [weak self] in self?.gguf.unload() }
        imageWorker.async { [weak self] in self?.sdcpp.unload() }
    }

    // MARK: models

    private func parseFiles(_ raw: [Any]) -> [ModelFile] {
        raw.compactMap { $0 as? [String: Any] }.compactMap { o in
            guard let path = o["path"] as? String else { return nil }
            return ModelFile(url: o["url"] as? String ?? "", path: path, size: (o["size"] as? NSNumber)?.int64Value)
        }
    }

    @objc func download(_ call: CAPPluginCall) {
        guard let id = call.string("id") else { return call.fail(DeviceError.bad("id is required")) }
        guard let raw = call.array("files") else { return call.fail(DeviceError.bad("files is required")) }
        var headers: [String: String] = [:]
        for (k, v) in call.object("headers") ?? [:] { if let s = v as? String { headers[k] = s } }
        do {
            try store.download(id, files: parseFiles(raw), headers: headers, onEvent: { [weak self] e in
                self?.notifyListeners("download", data: e)
            }, onFinish: { err in
                if let e = err { call.fail(e) } else { call.resolve() }
            })
        } catch {
            call.fail(error)
        }
    }

    @objc func cancelDownload(_ call: CAPPluginCall) {
        guard let id = call.string("id") else { return call.fail(DeviceError.bad("id is required")) }
        store.cancel(id)
        call.resolve()
    }

    /// The Files picker (iCloud Drive, On My iPhone, a USB drive…); the files are copied natively into the model's
    /// folder with `download` events. Rejects with CANCELED when the picker is closed.
    @objc func importFiles(_ call: CAPPluginCall) {
        guard let id = call.string("id") else { return call.fail(DeviceError.bad("id is required")) }
        do {
            _ = try store.dirFor(id)
            if store.isDownloading(id) { throw DeviceError.bad("\(id) is busy downloading") }
        } catch {
            return call.fail(error)
        }
        let multiple = call.bool("multiple") ?? false
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController else { return call.reject("No screen to show the picker on") }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: false)
            picker.allowsMultipleSelection = multiple
            picker.delegate = self
            picker.overrideUserInterfaceStyle = .dark
            self.importCall = call
            host.present(picker, animated: true)
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = importCall, let id = call.string("id") else { return }
        importCall = nil
        do {
            try store.importFiles(id, urls: urls, onEvent: { [weak self] e in
                self?.notifyListeners("download", data: e)
            }, onFinish: { files, err in
                if let e = err { call.fail(e) } else { call.resolve(["files": files ?? []]) }
            })
        } catch {
            call.fail(error)
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        importCall?.reject("No file picked", DeviceError.canceledCode)
        importCall = nil
    }

    @objc func status(_ call: CAPPluginCall) {
        let ids = call.stringArray("ids")
        let files = call.object("files") ?? [:]
        io.async {
            do {
                let models = try ids.map { id -> [String: Any] in
                    let list = (files[id] as? [Any]).map { self.parseFiles($0) }
                    return try self.store.status(id, list)
                }
                call.resolve(["models": models])
            } catch {
                call.fail(error)
            }
        }
    }

    @objc func deleteModel(_ call: CAPPluginCall) {
        guard let id = call.string("id") else { return call.fail(DeviceError.bad("id is required")) }
        io.async {
            do {
                let dir = try self.store.dirFor(id).standardizedFileURL.path
                if let p = self.gguf.loadedModelPath, p.hasPrefix(dir + "/") { self.textWorker.sync { self.gguf.unload() } }
                if let p = self.sdcpp.loadedDir, p == dir || p.hasPrefix(dir + "/") { self.imageWorker.sync { self.sdcpp.unload() } }
                if let p = self.neuralVoice.loadedDir, p == dir || p.hasPrefix(dir + "/") { self.voiceWorker.sync { self.neuralVoice.unload() } }
                try self.store.delete(id)
                call.resolve()
            } catch {
                call.fail(error)
            }
        }
    }

    // MARK: text

    @objc func textGenerate(_ call: CAPPluginCall) {
        let format = call.string("format") ?? "litertlm"
        guard format == "gguf" else {
            return call.fail(DeviceError.unsupported("This model is in a format that runs in Stitch for Android only — pick a GGUF model on the iPhone."))
        }
        guard let requestId = call.string("requestId"), let dir = call.string("dir"), let file = call.string("file") else {
            return call.fail(DeviceError.bad("requestId, dir and file are required"))
        }
        let messages = (call.array("messages") ?? []).compactMap { $0 as? [String: Any] }.map {
            ChatTurn(role: $0["role"] as? String ?? "user", content: $0["content"] as? String ?? "")
        }
        let path: String
        do { path = try ModelStore.resolveInside(Paths.local(dir), file).path } catch { return call.fail(error) }
        let req = TextRequest(
            requestId: requestId, modelPath: path, backend: call.string("backend") ?? "gpu", system: call.string("system"),
            messages: messages, maxTokens: call.int("maxTokens"), temperature: call.number("temperature"), topP: call.number("topP"),
            topK: call.int("topK"), stop: call.stringArray("stop"), contextLength: call.int("contextLength"), config: call.object("config") ?? [:]
        )
        textWorker.run(call) {
            let r = try self.gguf.generate(req) { [weak self] delta in
                self?.notifyListeners("text", data: ["requestId": requestId, "delta": delta])
            }
            var out: [String: Any] = ["text": r.text, "stopReason": r.stopReason, "backend": r.backend]
            if let t = r.tokensPerSecond { out["tokensPerSecond"] = t.rounded(to: 1) }
            call.resolve(out)
        }
    }

    @objc func textAbort(_ call: CAPPluginCall) {
        if let id = call.string("requestId") { gguf.abort(id) }
        call.resolve()
    }

    // MARK: image

    @objc func imageGenerate(_ call: CAPPluginCall) {
        let format = call.string("format") ?? "sd-onnx"
        guard format == "sd-cpp" else {
            return call.fail(DeviceError.unsupported("This model is in a format that runs in Stitch for Android only — pick a .safetensors / .gguf checkpoint on the iPhone."))
        }
        guard let jobId = call.string("jobId"), let dir = call.string("dir"), let prompt = call.string("prompt") else {
            return call.fail(DeviceError.bad("jobId, dir and prompt are required"))
        }
        let req = ImageRequest(
            jobId: jobId, backend: call.string("backend") ?? "gpu", dir: dir, prompt: prompt, negativePrompt: call.string("negativePrompt"),
            steps: call.int("steps") ?? 4, guidance: call.number("guidance") ?? 1, seed: Int64(call.number("seed") ?? Date().timeIntervalSince1970 * 1000),
            width: call.int("width") ?? 512, height: call.int("height") ?? 512, scheduler: call.string("scheduler") ?? "euler", config: call.object("config") ?? [:]
        )
        let file = call.string("file")
        imageWorker.run(call) {
            // One model in memory at a time on a phone this size: pictures let the text model go.
            self.textWorker.sync { self.gguf.unload() }
            let r = try self.sdcpp.generate(req, file: file) { [weak self] step, steps, phase, preview in
                var e: [String: Any] = ["jobId": jobId, "step": step, "steps": steps, "phase": phase]
                if let p = preview { e["preview"] = p }
                self?.notifyListeners("image", data: e)
            }
            call.resolve(r)
        }
    }

    @objc func imageCancel(_ call: CAPPluginCall) {
        if let id = call.string("jobId") { sdcpp.cancel(id) }
        call.resolve()
    }

    // MARK: voice

    @objc func speak(_ call: CAPPluginCall) {
        let format = call.string("format") ?? "tts-onnx"
        guard format == "tts-system" || format == "tts-onnx" else {
            return call.fail(DeviceError.unsupported("This voice runs in Stitch for Android only — the iPhone's own voices work, or use your PC's."))
        }
        guard let text = call.string("text") else { return call.fail(DeviceError.bad("text is required")) }
        let voice = call.string("voice")
        let speed = call.number("speed") ?? 1
        let dir = call.string("dir") ?? ""
        let config = call.object("config") ?? [:]
        voiceWorker.run(call) {
            let out = Paths.caches.appendingPathComponent("stitch-voice", isDirectory: true)
                .appendingPathComponent("voice-\(Int(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString.prefix(8)).wav")
            let (rate, seconds) = try format == "tts-system"
                ? self.systemVoice.speak(text, voice: voice, speed: speed, to: out)
                : self.neuralVoice.speak(dir: dir, config: config, text: text, voice: voice, speed: speed, to: out)
            call.resolve(["path": out.path, "sampleRate": rate, "duration": seconds.rounded(to: 3), "backend": "cpu"])
        }
    }

    @objc func systemVoices(_ call: CAPPluginCall) {
        voiceWorker.run(call) { call.resolve(["voices": self.systemVoice.voices()]) }
    }

    // MARK: web search — the iPhone app searches through the PC (no Python on iOS)

    private func webState() -> [String: Any] {
        ["where": "phone", "state": "error", "version": "", "error": "Web search on the iPhone goes through Stitch on your PC."]
    }

    @objc func webStatus(_ call: CAPPluginCall) { call.resolve(webState()) }
    @objc func webStart(_ call: CAPPluginCall) { call.resolve(webState()) }
    @objc func webStop(_ call: CAPPluginCall) { call.resolve(webState()) }

    @objc func webSearch(_ call: CAPPluginCall) {
        call.fail(DeviceError.unsupported("Web search on the iPhone goes through Stitch on your PC — it'll work again once the PC is back."))
    }

    @objc func webPage(_ call: CAPPluginCall) {
        call.fail(DeviceError.unsupported("Opening pages on the iPhone goes through Stitch on your PC — it'll work again once the PC is back."))
    }

    // MARK: housekeeping

    @objc func unload(_ call: CAPPluginCall) {
        let task = call.string("task")
        io.async {
            if task == nil || task == "text" { self.textWorker.sync { self.gguf.unload() } }
            if task == nil || task == "image" { self.imageWorker.sync { self.sdcpp.unload() } }
            if task == nil || task == "voice" { self.voiceWorker.sync { self.neuralVoice.unload() } }
            call.resolve()
        }
    }

    @objc func deleteFile(_ call: CAPPluginCall) {
        guard let path = call.string("path") else { return call.fail(DeviceError.bad("path is required")) }
        let url = Paths.local(path)
        guard Paths.isInsideContainer(url) else { return call.fail(DeviceError.bad("Refusing to delete a file outside the app's folders")) }
        do {
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            call.resolve()
        } catch {
            call.fail(DeviceError("Couldn't delete \(path)", "STORAGE"))
        }
    }
}
