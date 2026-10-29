package com.stitch.mobile.device

import android.os.SystemClock
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.stitch.mobile.device.text.ChatTurn
import com.stitch.mobile.device.text.GgufEngine
import com.stitch.mobile.device.text.TextRequest
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * LFM3-Omni on the phone (libmtmd): chat with the cache kept across turns, a picture, hearing a recording, and its own
 * voice — the phone's base for using Stitch without a PC. Uses the catalog model as the app downloaded it
 * (files/models/lfm3-omni-2b-gguf, read-only) and test media pushed into files/models/test-media/
 * {picture.png, hello.wav}. Run with `am instrument -e class com.stitch.mobile.device.LfmOmniTest`.
 */
@RunWith(AndroidJUnit4::class)
class LfmOmniTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val models = File(context.filesDir, "models")
    private val dir = File(models, "lfm3-omni-2b-gguf")
    private val gguf = File(dir, "LFM3-Omni-2B-Q4_0.gguf")
    private val media = File(models, "test-media")
    private val config = mapOf<String, Any?>("enableThinking" to false, "projector" to "mmproj-LFM3-Omni-2B-Q8_0.gguf", "sampling" to mapOf("temperature" to 0.3, "topK" to 50, "topP" to 0.95, "minP" to 0.1, "repeatPenalty" to 1.05))

    @Before
    fun setUp() {
        NativeRuntime.init(context)
        assumeTrue("LFM3-Omni isn't on the phone", gguf.isFile)
    }

    private fun log(msg: String) = Log.i("StitchTest", msg)

    private fun ask(engine: GgufEngine, id: String, system: String?, turns: List<ChatTurn>, max: Int = 80, extra: Map<String, Any?> = emptyMap()): String {
        val t0 = SystemClock.elapsedRealtime()
        val out = StringBuilder()
        val r = engine.generate(TextRequest(id, gguf.absolutePath, "cpu", system, turns, max, 0.0, 1.0, 1, emptyList(), 8192, config + extra)) { out.append(it) }
        val text = out.toString().replace(Regex("<think>[\\s\\S]*?</think>"), "").trim()
        log("$id in ${SystemClock.elapsedRealtime() - t0} ms, ${r.tokensPerSecond} tok/s, ${r.stopReason} :: ${text.replace('\n', ' ').take(300)}")
        return text
    }

    @Test
    fun chatsSeesHearsAndSpeaks() {
        val engine = GgufEngine { false }
        try {
            // Chat, and a follow-up that reuses the cache (logcat StitchGguf "cached": the checkpoint before its last token).
            val first = ask(engine, "omni-1", "You are a helpful assistant.", listOf(ChatTurn("user", "In one sentence, what is a unicorn?")))
            assertTrue(first.isNotBlank())
            val second = ask(engine, "omni-2", "You are a helpful assistant.", listOf(ChatTurn("user", "In one sentence, what is a unicorn?"), ChatTurn("assistant", first), ChatTurn("user", "And a dragon?")))
            assertTrue(second.isNotBlank())

            // A picture.
            val picture = File(media, "picture.png")
            if (picture.isFile) {
                val seen = ask(engine, "omni-see", null, listOf(ChatTurn("user", "Describe this picture in one sentence.", listOf(picture.absolutePath))))
                assertTrue(seen.isNotBlank())
            }

            // Hearing a recording, on the side lane (the chat's cache stays: the next chat turn reuses it).
            val wav = File(media, "hello.wav")
            if (wav.isFile) {
                val heard = ask(engine, "omni-hear", "Perform ASR in English.", listOf(ChatTurn("user", "", listOf(wav.absolutePath))), 120, mapOf("lane" to "side"))
                assertTrue(heard.contains("Stitch", ignoreCase = true))
                val third = ask(engine, "omni-3", "You are a helpful assistant.", listOf(ChatTurn("user", "In one sentence, what is a unicorn?"), ChatTurn("assistant", first), ChatTurn("user", "And a dragon?"), ChatTurn("assistant", second), ChatTurn("user", "Which is older as a myth?")))
                assertTrue(third.isNotBlank())
            }

            // Its own voice, streamed, against the clock.
            val out = File(context.cacheDir, "omni-test.wav")
            var chunks = 0
            var firstChunkMs = -1L
            val t0 = SystemClock.elapsedRealtime()
            val r = engine.speak(
                TextRequest("omni-speak", gguf.absolutePath, "cpu", null, emptyList(), null, null, null, null, emptyList(), null, config),
                "Hello! I'm Stitch, and I'm talking to you from your phone.", "en", "female", out,
            ) { _, _ ->
                if (firstChunkMs < 0) firstChunkMs = SystemClock.elapsedRealtime() - t0
                chunks++
            }
            val ms = SystemClock.elapsedRealtime() - t0
            log("omni-speak: ${"%.2f".format(r.duration)} s of speech in $ms ms (${"%.2f".format(r.duration * 1000 / ms)}x real time), first sound after $firstChunkMs ms, $chunks chunks, ${r.stop}")
            assertTrue(out.isFile && r.duration > 1.0)

            // Speaking left the chat's cache alone too.
            val fourth = ask(engine, "omni-4", "You are a helpful assistant.", listOf(ChatTurn("user", "In one sentence, what is a unicorn?"), ChatTurn("assistant", first), ChatTurn("user", "And a dragon?"), ChatTurn("assistant", second), ChatTurn("user", "Name one more mythical creature.")))
            assertTrue(fourth.isNotBlank())
        } finally {
            engine.unload()
        }
    }
}
