package com.stitch.mobile.device.text

import android.os.SystemClock
import android.util.Log
import com.stitch.mobile.device.CpuInfo
import com.stitch.mobile.device.DeviceException
import com.stitch.mobile.device.Errors
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.random.Random

/**
 * llama.cpp chat for GGUF models (format 'gguf'). One model stays loaded (memory-mapped) until another model, backend
 * or context size is asked for; the KV cache is kept between requests so a growing chat only evaluates its new turns.
 * The chat template is the model's own (GGUF metadata, Jinja). Reasoning comes back inside `<think>…</think>` whatever
 * markers the model uses (the app's thinking splitter handles that), including templates that open the reasoning block
 * in the prompt. Requests are serialized by the caller (the text executor).
 */
class GgufEngine(private val gpuAllowed: () -> Boolean) {
    private data class Key(val path: String, val gpu: Boolean, val nCtx: Int, val projector: String?)

    private var handle = 0L
    private var key: Key? = null
    /** What the loaded projector can do: {vision, audio, speech, audioRate, speechRate, marker}. */
    private var caps: JSONObject? = null
    private val running = ConcurrentHashMap<String, Running>()
    private val earlyAborts = ConcurrentHashMap.newKeySet<String>()

    private class Running {
        @Volatile var aborted = false
        @Volatile var handle = 0L
    }

    @Synchronized
    fun loadedModelPath(): String? = key?.path

    /** Blocking; call from the text executor. */
    fun generate(req: TextRequest, onDelta: (String) -> Unit): TextResult {
        val file = File(req.modelPath)
        if (!file.isFile) throw DeviceException("Model file not found: ${req.modelPath}. Download the model first.", Errors.MODEL_MISSING)
        if (earlyAborts.remove(req.requestId)) return TextResult("", "abort", req.backend, null)
        val run = Running()
        running[req.requestId] = run
        try {
            LlamaNative.ensure()
            // GPU only where ggml's Vulkan backend is offered for this GPU family (see GgmlSupport); else the CPU.
            val gpu = req.backend == "gpu" && gpuAllowed() && LlamaNative.loadGpu().isNotEmpty()
            val h = ensureModel(req, gpu)
            run.handle = h
            if (run.aborted) return TextResult("", "abort", backendOf(gpu), null)
            return chat(h, req, run, gpu, onDelta)
        } finally {
            running.remove(req.requestId)
        }
    }

    fun abort(requestId: String) {
        val run = running[requestId] ?: run { earlyAborts += requestId; return }
        run.aborted = true
        if (run.handle != 0L) LlamaNative.abort(run.handle)
    }

    @Synchronized
    fun unload() {
        if (handle != 0L) {
            try { LlamaNative.free(handle) } catch (t: Throwable) { Log.w(TAG, "free failed", t) }
        }
        handle = 0L
        key = null
        caps = null
    }

    /**
     * Speaks `text` with the model's own voice (a GGUF whose projector has a speech decoder: LFM3-Omni / LFM3-Audio).
     * PCM16 chunks go to [onPcm] as they're made; the whole take is written to [out] (WAV). Blocking (text executor).
     */
    fun speak(req: TextRequest, text: String, lang: String, voice: String, out: File, onPcm: (ByteArray, Int) -> Unit): SpeechResult {
        val file = File(req.modelPath)
        if (!file.isFile) throw DeviceException("Model file not found: ${req.modelPath}. Download the model first.", Errors.MODEL_MISSING)
        if (earlyAborts.remove(req.requestId)) return SpeechResult(out.absolutePath, 0, 0.0, "abort")
        val run = Running()
        running[req.requestId] = run
        try {
            LlamaNative.ensure()
            val h = ensureModel(req, false)
            run.handle = h
            if (caps?.optBoolean("speech") != true) throw DeviceException("This model can't speak: its projector has no speech decoder.", "ERROR")
            val pcm = java.io.ByteArrayOutputStream()
            var rate = caps?.optInt("speechRate")?.takeIf { it > 0 } ?: 24000
            val sink = object : LlamaNative.SpeechSink {
                override fun onBytes(bytes: ByteArray) = !run.aborted
                override fun onAudio(pcm16: ByteArray, sampleRate: Int): Boolean {
                    rate = sampleRate
                    pcm.write(pcm16)
                    onPcm(pcm16, sampleRate)
                    return !run.aborted
                }
            }
            val result = try {
                JSONObject(LlamaNative.speak(h, text.toByteArray(Charsets.UTF_8), lang, voice, Random.nextInt(1, Int.MAX_VALUE), maxFrames(text), sink))
            } catch (e: RuntimeException) {
                if (run.aborted) return SpeechResult(out.absolutePath, rate, 0.0, "abort")
                throw DeviceException(e.message ?: "Speech failed", "ERROR", e)
            }
            val bytes = pcm.toByteArray()
            val shorts = ShortArray(bytes.size / 2)
            java.nio.ByteBuffer.wrap(bytes).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(shorts)
            com.stitch.mobile.device.voice.Wav.write(out, shorts, rate)
            val seconds = bytes.size / 2.0 / rate
            Log.i(TAG, "spoke ${"%.1f".format(seconds)} s in ${result.optLong("promptMs") + result.optLong("genMs")} ms (${result.optInt("frames")} frames)")
            return SpeechResult(out.absolutePath, rate, seconds, if (run.aborted) "abort" else result.optString("stop", "eog"))
        } finally {
            running.remove(req.requestId)
        }
    }

    data class SpeechResult(val path: String, val sampleRate: Int, val duration: Double, val stop: String)

    // ---------------------------------------------------------------------------------------------------------------

    @Synchronized
    private fun ensureModel(req: TextRequest, gpu: Boolean): Long {
        val nCtx = (req.contextLength?.takeIf { it > 0 } ?: DEFAULT_CTX).coerceIn(512, MAX_CTX)
        val projector = (req.config["projector"] as? String)?.takeIf { it.isNotBlank() }?.let { name ->
            File(File(req.modelPath).parentFile, name).takeIf { it.isFile }?.absolutePath
                ?: throw DeviceException("This model's projector ($name) isn't downloaded. Download the model again.", Errors.MODEL_MISSING)
        }
        val want = Key(req.modelPath, gpu, nCtx, projector)
        if (handle != 0L && key == want) return handle
        // Keep a loaded model when a request just doesn't say how much context it wants.
        if (handle != 0L && key?.path == want.path && key?.gpu == gpu && key?.projector == projector && req.contextLength == null) return handle
        unload()
        val started = SystemClock.elapsedRealtime()
        val h = try {
            LlamaNative.load(req.modelPath, gpu, nCtx, CpuInfo.ggmlThreads(), if (gpu) 512 else 256)
        } catch (e: OutOfMemoryError) {
            throw Errors.outOfMemory(backendOf(gpu))
        } catch (e: RuntimeException) {
            val msg = e.message ?: "llama.cpp couldn't load the model"
            if (msg.contains("memory", true)) throw Errors.outOfMemory(backendOf(gpu))
            throw DeviceException(msg, if (gpu) Errors.BACKEND_INIT else "ERROR", e)
        }
        if (projector != null) {
            caps = try {
                // The projector (vision / audio encoders, speech decoder) runs on the CPU.
                JSONObject(LlamaNative.loadProjector(h, projector, false, CpuInfo.ggmlThreads()))
            } catch (e: RuntimeException) {
                try { LlamaNative.free(h) } catch (_: Throwable) {}
                val msg = e.message ?: "llama.cpp couldn't load the projector"
                if (msg.contains("memory", true)) throw Errors.outOfMemory(backendOf(gpu))
                throw DeviceException(msg, "ERROR", e)
            }
        }
        Log.i(TAG, "llama.cpp ready on ${backendOf(gpu)} in ${SystemClock.elapsedRealtime() - started} ms: ${LlamaNative.describe(h)}")
        handle = h
        key = want
        return h
    }

    private fun chat(h: Long, req: TextRequest, run: Running, gpu: Boolean, onDelta: (String) -> Unit): TextResult {
        val thinking = req.config["enableThinking"] == true
        val (messages, media) = withMarkers(req.messages, caps?.optString("marker")?.takeIf { it.isNotEmpty() } ?: MEDIA_MARKER)
        if (media.isNotEmpty() && caps == null) throw DeviceException("This model can't take pictures or sound.", "ERROR")
        val rendered = try {
            JSONObject(LlamaNative.render(h, messagesJson(req.system, messages).toString().toByteArray(Charsets.UTF_8), thinking))
        } catch (e: RuntimeException) {
            throw DeviceException(e.message ?: "Chat template failed", "ERROR", e)
        }
        val prompt = rendered.getString("prompt")

        // Reasoning markers → <think> / </think>; a template may already have opened the block in the prompt.
        val start = rendered.optString("thinkingStart", "")
        val ends = rendered.optJSONArray("thinkingEnds")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()
        val replacements = LinkedHashMap<String, String>()
        if (start.isNotBlank() && start.trim() != THINK_OPEN) replacements[start.trim()] = THINK_OPEN
        for (e in ends) if (e.isNotBlank() && e.trim() != THINK_CLOSE) replacements[e.trim()] = THINK_CLOSE
        val rewriter = TagRewriter(replacements)
        val forcedOpen = start.isNotBlank() && rendered.optString("generationPrompt", "").trimEnd().endsWith(start.trim())

        val stops = req.stop + (rendered.optJSONArray("stops")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList())
        val matcher = StopMatcher(stops)
        fun emit(text: String) {
            if (text.isEmpty() || matcher.stopped) return
            val out = matcher.feed(text)
            if (out.isNotEmpty()) onDelta(out)
        }
        if (forcedOpen) emit(THINK_OPEN)

        val cfg = req.config
        @Suppress("UNCHECKED_CAST") val sampling = cfg["sampling"] as? Map<String, Any?> ?: emptyMap()
        fun num(key: String): Double? = (sampling[key] as? Number)?.toDouble() ?: (cfg[key] as? Number)?.toDouble()
        val temperature = (req.temperature ?: num("temperature") ?: 0.8).coerceIn(0.0, 2.0)
        val topP = (req.topP ?: num("topP") ?: 0.95).coerceIn(0.0, 1.0)
        val topK = req.topK ?: num("topK")?.toInt() ?: 40
        val minP = num("minP") ?: 0.05
        val repeat = num("repeatPenalty") ?: 1.0

        val sink = LlamaNative.ByteSink { bytes ->
            emit(rewriter.feed(String(bytes, Charsets.UTF_8)))
            !matcher.stopped && !run.aborted
        }
        val lane = if (req.config["lane"] == "side") LlamaNative.LANE_SIDE else LlamaNative.LANE_CHAT
        val result = try {
            JSONObject(
                LlamaNative.generate(
                    h, lane, prompt.toByteArray(Charsets.UTF_8), media.takeIf { it.isNotEmpty() }?.toTypedArray(), req.maxTokens?.takeIf { it > 0 } ?: 0,
                    temperature.toFloat(), topP.toFloat(), topK, minP.toFloat(), repeat.toFloat(), Random.nextInt(1, Int.MAX_VALUE), sink,
                ),
            )
        } catch (e: RuntimeException) {
            if (run.aborted) return TextResult(matcher.text, "abort", backendOf(gpu), null)
            val msg = e.message ?: "llama.cpp failed"
            if (msg.contains("memory", true) || msg.contains("alloc", true)) throw Errors.outOfMemory(backendOf(gpu))
            throw DeviceException(msg, "ERROR", e)
        }
        emit(rewriter.flush())
        val tail = matcher.flush()
        if (tail.isNotEmpty()) onDelta(tail)

        val stopReason = when {
            run.aborted || result.optString("stop") == "abort" -> "abort"
            result.optString("stop") == "length" -> "length"
            else -> "stop"
        }
        val genTokens = result.optInt("genTokens")
        val genMs = result.optLong("genMs")
        val tps = if (genTokens > 1 && genMs > 0) genTokens * 1000.0 / genMs else null
        Log.i(
            TAG,
            "reply on ${backendOf(gpu)}: prompt ${result.optInt("promptTokens")} tok (${result.optInt("reusedTokens")} cached) in " +
                "${result.optLong("promptMs")} ms, $genTokens tok in $genMs ms (${tps?.let { "%.1f".format(it) } ?: "-"} tok/s), $stopReason",
        )
        return TextResult(matcher.text, stopReason, backendOf(gpu), tps)
    }

    companion object {
        private const val TAG = "StitchGguf"
        private const val THINK_OPEN = "<think>"
        private const val THINK_CLOSE = "</think>"
        const val DEFAULT_CTX = 4096
        const val MAX_CTX = 32768

        /** libmtmd's default media marker (the projector reports its own). */
        private const val MEDIA_MARKER = "<__media__>"

        fun backendOf(gpu: Boolean) = if (gpu) "gpu" else "cpu"

        /** About 12.5 frames a second of speech at 2.5 words a second, with room: never cut a line short. */
        private fun maxFrames(text: String): Int {
            val words = text.split(Regex("\\s+")).count { it.isNotBlank() }
            return (words * 8 + 60).coerceIn(80, 2400)
        }

        /** Each turn's pictures / sound as media markers in front of its words; the files in the same order. */
        fun withMarkers(messages: List<ChatTurn>, marker: String): Pair<List<ChatTurn>, List<String>> {
            val media = mutableListOf<String>()
            val out = messages.map { t ->
                if (t.media.isEmpty()) t
                else {
                    media += t.media
                    ChatTurn(t.role, t.media.joinToString("") { marker } + (if (t.content.isBlank()) "" else "\n" + t.content))
                }
            }
            return out to media
        }

        /**
         * System + turns as the JSON messages the chat template gets. Same shaping as the LiteRT-LM path: system parts
         * merged, consecutive same-role turns merged, a user turn first and last (templates like Gemma's insist).
         */
        fun messagesJson(system: String?, messages: List<ChatTurn>): JSONArray {
            val (sys, history, prompt) = TextEngine.shape(system, messages)
            val arr = JSONArray()
            if (sys != null) arr.put(JSONObject().put("role", "system").put("content", sys))
            for (t in history) arr.put(JSONObject().put("role", t.role).put("content", t.content))
            arr.put(JSONObject().put("role", "user").put("content", prompt))
            return arr
        }
    }
}
