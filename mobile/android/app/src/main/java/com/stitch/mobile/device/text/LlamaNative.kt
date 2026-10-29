package com.stitch.mobile.device.text

import com.stitch.mobile.device.NativeRuntime
import org.json.JSONObject

/** JNI bindings of libstitch_llama.so (src/main/cpp/llama_jni.cpp). Text crosses as UTF-8 byte arrays. */
object LlamaNative {
    fun interface ByteSink {
        /** A chunk of UTF-8 (never split inside a character). Return false to stop generating. */
        fun onBytes(bytes: ByteArray): Boolean
    }

    /** Text and speech of a model that talks (LFM3-Omni / LFM3-Audio). */
    interface SpeechSink : ByteSink {
        /** 16-bit little-endian mono PCM at `rate` Hz. Return false to stop. */
        fun onAudio(pcm: ByteArray, rate: Int): Boolean
    }

    /** The chat's lane of the cache, and the side lane (hearing a recording, speaking a line) that leaves it alone. */
    const val LANE_CHAT = 0
    const val LANE_SIDE = 1

    /** What a spoken reply says: the model picks, text only, speech only, or both interleaved. */
    const val MODE_AUTO = 0
    const val MODE_TEXT = 1
    const val MODE_SPEECH = 2
    const val MODE_MIXED = 3

    @Volatile private var backends: JSONObject? = null

    /** Loads the library and registers the best ggml CPU backend for this phone (once). */
    @Synchronized
    fun ensure(): JSONObject {
        backends?.let { return it }
        System.loadLibrary("stitch_llama")
        return JSONObject(init(NativeRuntime.nativeLibDir)).also { backends = it }
    }

    @JvmStatic external fun init(libDir: String): String
    /** Registers the Vulkan backend; returns the GPU's name, or "" when there is none. */
    @JvmStatic external fun loadGpu(): String
    @JvmStatic external fun systemInfo(): String
    @JvmStatic external fun load(path: String, gpu: Boolean, nCtx: Int, nThreads: Int, nBatch: Int): Long
    /** The model's projector (mmproj): JSON {vision, audio, speech, audioRate, speechRate, marker}. */
    @JvmStatic external fun loadProjector(handle: Long, path: String, gpu: Boolean, nThreads: Int): String
    @JvmStatic external fun free(handle: Long)
    @JvmStatic external fun describe(handle: Long): String
    @JvmStatic external fun render(handle: Long, messages: ByteArray, enableThinking: Boolean): String
    @JvmStatic external fun generate(
        handle: Long,
        lane: Int,
        prompt: ByteArray,
        media: Array<String>?,
        maxTokens: Int,
        temperature: Float,
        topP: Float,
        topK: Int,
        minP: Float,
        repeatPenalty: Float,
        seed: Int,
        sink: ByteSink,
    ): String
    /** Speaks `text` (lang "en"…, voice "female" / "male" / ""): PCM to `sink.onAudio`. */
    @JvmStatic external fun speak(handle: Long, text: ByteArray, lang: String, voice: String, seed: Int, maxFrames: Int, sink: SpeechSink): String
    /** A spoken reply after `context` (the chat templated without its generation prompt), opened with `header`. */
    @JvmStatic external fun converse(
        handle: Long,
        context: ByteArray,
        media: Array<String>?,
        header: ByteArray,
        mode: Int,
        maxTokens: Int,
        temperature: Float,
        topP: Float,
        topK: Int,
        minP: Float,
        repeatPenalty: Float,
        seed: Int,
        sink: SpeechSink,
    ): String
    @JvmStatic external fun abort(handle: Long)
}
