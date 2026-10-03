import AVFoundation
import Foundation

/// The iPhone's own voices (AVSpeechSynthesizer), rendered into 16-bit PCM WAV files — the `tts-system` format, like
/// Android's TextToSpeech.synthesizeToFile. Nothing to download; enhanced / premium voices the user added in
/// Settings → Accessibility → Spoken Content show up too.
final class SystemVoice: NSObject, AVSpeechSynthesizerDelegate {
    private let synth = AVSpeechSynthesizer()
    private var finished: DispatchSemaphore?

    override init() {
        super.init()
        synth.delegate = self
        synth.usesApplicationAudioSession = false
    }

    func voices() -> [[String: Any]] {
        AVSpeechSynthesisVoice.speechVoices().map { v in
            let quality: Int
            switch v.quality {
            case .premium: quality = 500
            case .enhanced: quality = 400
            default: quality = 300
            }
            return ["id": v.identifier, "name": v.name, "language": v.language, "quality": quality, "network": false]
        }
    }

    /// Blocking: call from the voice worker. Returns (sample rate, seconds).
    func speak(_ text: String, voice: String?, speed: Double, to out: URL) throws -> (Int, Double) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty { throw DeviceError.bad("Nothing to say") }
        let u = AVSpeechUtterance(string: clean)
        if let id = voice, let v = AVSpeechSynthesisVoice(identifier: id) ?? AVSpeechSynthesisVoice(language: id) {
            u.voice = v
        } else {
            u.voice = AVSpeechSynthesisVoice(language: AVSpeechSynthesisVoice.currentLanguageCode())
        }
        let rate = AVSpeechUtteranceDefaultSpeechRate * Float(speed)
        u.rate = min(max(rate, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)

        var samples: [Int16] = []
        var sampleRate = 22050
        let lock = NSLock()
        let done = DispatchSemaphore(value: 0)
        finished = done
        var ended = false
        var lastBuffer = Date()
        synth.write(u) { buffer in
            lock.lock()
            defer { lock.unlock() }
            lastBuffer = Date()
            guard let pcm = buffer as? AVAudioPCMBuffer else { return }
            if pcm.frameLength == 0 {
                if !ended {
                    ended = true
                    done.signal()
                }
                return
            }
            sampleRate = Int(pcm.format.sampleRate)
            let n = Int(pcm.frameLength)
            if let f = pcm.floatChannelData?[0] {
                samples.reserveCapacity(samples.count + n)
                for i in 0..<n { samples.append(Int16(max(-1, min(1, f[i])) * 32767)) }
            } else if let s = pcm.int16ChannelData?[0] {
                samples.append(contentsOf: UnsafeBufferPointer(start: s, count: n))
            } else if let s = pcm.int32ChannelData?[0] {
                for i in 0..<n { samples.append(Int16(truncatingIfNeeded: s[i] >> 16)) }
            }
        }
        // Some iOS versions never send the empty last buffer: the delegate's didFinish also ends it, and so does a
        // long quiet spell after audio started.
        let limit = Date().addingTimeInterval(30 + Double(clean.count) / 8)
        while done.wait(timeout: .now() + 0.25) == .timedOut {
            lock.lock()
            let quiet = !samples.isEmpty && Date().timeIntervalSince(lastBuffer) > 4
            lock.unlock()
            if quiet { break }
            if Date() > limit {
                synth.stopSpeaking(at: .immediate)
                throw DeviceError("The iPhone's voice took too long to answer.")
            }
        }
        finished = nil
        lock.lock()
        ended = true
        let pcm = samples
        let outRate = sampleRate
        lock.unlock()
        if pcm.isEmpty { throw DeviceError("This voice produced no audio — try another one in Settings → Accessibility → Spoken Content.") }
        try Wav.write(pcm, sampleRate: outRate, to: out)
        return (outRate, Double(pcm.count) / Double(outRate))
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        finished?.signal()
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        finished?.signal()
    }
}

enum Wav {
    /// Mono 16-bit PCM.
    static func write(_ samples: [Int16], sampleRate: Int, to url: URL) throws {
        var data = Data(capacity: 44 + samples.count * 2)
        func u32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { data.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { data.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        data.append(contentsOf: Array("RIFF".utf8)); u32(36 + bytes)
        data.append(contentsOf: Array("WAVE".utf8))
        data.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(sampleRate)); u32(UInt32(sampleRate * 2)); u16(2); u16(16)
        data.append(contentsOf: Array("data".utf8)); u32(bytes)
        samples.withUnsafeBytes { data.append(contentsOf: $0) }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: url)
    }
}
