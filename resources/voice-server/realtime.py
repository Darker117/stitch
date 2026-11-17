"""
Stitch Voice — realtime conversations (full duplex): the microphone streams in, the reply streams out, and the
user can talk over it at any time.

Started by server.py (POST /realtime/start): a WebSocket server on 127.0.0.1 (a free port; the token rides in the
URL query). It shares server.py's Engine, so replies are spoken by the models the voice engine already manages
(Kokoro, Pocket TTS streamed chunk by chunk, Qwen3-TTS clause by clause). One connection = one conversation.

Voices: the engine's own (Kokoro, Pocket TTS, Qwen3-TTS) or ElevenLabs (`{"engine":"elevenlabs", "key": <secret id>,
"voice", "model", "base"}` — streamed as 24 kHz PCM per clause; the API key itself is handed to this process by Stitch
(`/realtime/start` secrets, `/realtime/secret`) and never travels with the tts request). Audio tags ("[laughs]") reach
only voices that perform them (Eleven v3 / v4); every other voice gets the clause without them.

Listening runs on the CPU (the GPUs stay with the text model and the voice): Silero VAD (32 ms frames), Smart Turn
v3 (does the pause end the turn?) and Parakeet TDT 0.6B v3 (25 languages, punctuation). A pause mid-thought locks
in the phrase so far, so when the turn really ends only its last phrase is left to transcribe — and that starts
~100 ms into the pause, before Smart Turn is even asked. Live captions run on a second recognizer so the end of a
turn never waits for one.

Duplex mode (`"mode":"duplex"` in start — what Stitch's voice chat uses): no turns at all. Every TICK seconds the
server sends the words the microphone heard in that moment (a streaming transcript fragment, '' = nothing), and the
text model decides by itself, tick by tick, whether to say a few words or listen — the micro-turn loop of
DuplexCascade (Yang, Fujita & Sudo 2026) as Codacus ran it on a plain text LLM. Parakeet streams: the words since the
last committed one are decoded every tick and a word is committed once two decodes in a row agree on it (or the
speaker pauses), so each word goes out once. Nothing here decides when anyone's turn is over or stops the reply:
the model's own `<listen>` does (the renderer cancels the reply then).

Haru mode (`"mode":"haru"` + `"haru": {port, token, card, language, reference}` from Stitch's `voice:haruStart`): Haru-4B, a
full-duplex speech-to-speech model, talks for itself. The microphone goes through to Stitch's Haru worker
(haru_worker.py, in Haru's own Python environment) as it comes; every 133 ms frame of its voice comes back as an audio
slice of the reply "haru" and its words as `haru_text`. No voice of the engine's is loaded and nothing is said with
`say`. Listening goes on as in natural turns, so the user's words still arrive as `turn` events for the transcript (Haru's
own words count as the reply for the echo check, so it leaking into the microphone isn't taken for theirs).

  client → server
    binary                                   PCM16 LE mono 16 kHz microphone audio (echo-cancelled by the client)
    {"type":"start", "tts":{…}, "turn":{…}, "mode"?: "duplex", "tick"?: 0.6, "frames"?: 2}  voice (a /tts request
                                             without text), optional tuning, the duplex micro-turn loop, and audio
                                             slices with their reply's id (frames 2)
    {"type":"turn", "turn":{…}}              new tuning mid-call — turn: {pauseMs, maxPauseMs, hardPauseMs, threshold,
                                             mergeMs} (how long a pause is before Smart Turn is asked, how long an
                                             unfinished thought may pause, the pause that always ends a turn, Smart
                                             Turn's bar for "done", how soon speaking again carries the turn on;
                                             Haru calls also haruTalk / haruBreath / haruPause / haruNudge: its EOP
                                             bias while they talk / take a breath / pause mid-turn / just after their
                                             turn — `Conversation.haru_floor`)
    {"type":"voice", "tts":{…}, "lazy"?: bool}  speak with another voice from the next clause; the old voice's model is
                                             unloaded when it's another model, and `lazy` loads the new one only when
                                             the user starts talking (or a clause needs it)
    {"type":"playback", "playing": bool}     the reply is (not) being heard — interruption rules apply while it is
    {"type":"hold", "on": bool}              natural turns: they hold the floor (hold-to-talk) — while on, no pause ends
                                             their turn; letting go ends it at their next breath (`timing.released`)
    {"type":"say", "id", "seq", "text"}      one clause of the reply, in order ("over": true = a reaction said over
                                             the user — "mm-hm", a laugh, "Wait—"; the client doesn't report its
                                             playback, so their speech is never taken as cutting it off)
    {"type":"cancel", "id"}                  drop the rest of that reply
  server → client
    {"type":"ready"}
    {"type":"vad", "speaking": bool, "continues"?: bool, "backchannel"?: bool}
    {"type":"partial", "text"}               what the user has said so far in this turn
    {"type":"turn", "text", "continues"?, "timing":{…}}  the user finished a turn; `continues`: they picked up again
                                             right after the previous one (it ended too early) — `text` is both
                                             together, and the reply to the first part should be dropped
    {"type":"interrupt", "text"}             the user is talking over the reply: stop it now (the server stops speaking
                                             every reply it has been given so far at once — it doesn't wait for cancel)
    {"type":"tick", "n", "text", "voice", "final"?, "done"?}  duplex: what was heard in this moment ('' = no words; `voice`: the
                                             microphone heard speech in it; `final`: the speaker paused, every word so
                                             far is in; `done`: Smart Turn's probability they finished, on a final tick
                                             when they stayed quiet) — sent every TICK seconds, and at once when the
                                             speaker pauses
    {"type":"audio_start", "id", "seq", "sampleRate"} · binary [u8 2][u32 LE seq][u8 n][n bytes: the reply's id][PCM16 LE…]
                                             · {"type":"audio_end", "id", "seq", "samples"}
                                             every clause gets its audio_end (samples 0 when it had nothing to say or
                                             failed) unless its reply was canceled. The id in every audio slice lets the
                                             client drop slices of a reply it already stopped (a client that didn't ask
                                             for frames 2 — an older phone app — gets [u8 1][u32 LE seq][PCM16 LE…])
    {"type":"haru_ready", "prompt_ms", "device"}  Haru: its first frame came, the conversation is on
    {"type":"haru_text", "text", "at"}       Haru: its words as it says them (`at` = the frame)
    {"type":"haru_speaking", "speaking"}     Haru: its voice started / went quiet
    {"type":"haru_stats", "step_ms", "behind", "dropped"?}  Haru: a frame's time on the GPU (under 133 ms keeps up)
    {"type":"error", "message"}
"""

from __future__ import annotations

import asyncio
import collections
import json
import os
import re
import secrets
import struct
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Deque, Dict, List, Optional, Tuple

SR = 16000
FRAME = 512  # Silero VAD window at 16 kHz (32 ms)
FRAME_MS = FRAME * 1000.0 / SR
CONTEXT = 64  # Silero v5 prepends the previous 64 samples to every window

# Hugging Face repos and the files each needs (downloaded by `python server.py --download realtime`).
FILES: Dict[str, Tuple[str, List[str]]] = {
    "parakeet": ("istupakov/parakeet-tdt-0.6b-v3-onnx", ["config.json", "vocab.txt", "nemo128.onnx", "decoder_joint-model.int8.onnx", "encoder-model.int8.onnx"]),
    "smart-turn": ("pipecat-ai/smart-turn-v3", ["smart-turn-v3.2-cpu.onnx"]),
    "silero": ("onnx-community/silero-vad", ["onnx/model.onnx"]),
}

# Speech that starts this soon after a turn ended carries that turn on (it ended too early) — the default; `turn.mergeMs` tunes it.
MERGE_S = 1.2
# Smart Turn judges by sound, and now and then hears a plainly finished question as unfinished ("What would you get?"
# scored 0.03 — measured on a synthetic voice): when the words are a whole question that doesn't trail off, the turn
# ends this long after the pause was first judged instead of waiting out the unfinished-thought pause (2.2 s on Normal).
QUESTION_WAIT_MS = 450.0
# … and a pause after words that already read as a whole question is judged this early (when the setting's own pause is
# longer): the answer to "What would you get?" starts a quarter second sooner on Normal, more on Patient. Smart Turn still
# has to hear it as finished — when it doesn't, the wait above applies.
QUESTION_PAUSE_MS = 420.0
# Talking over the reply (or right after cutting it off): the pause that asks whether their turn is over is at least this
# long — people cut in with bursts ("Wait, stop… make it funnier."). It used to be 3.5× the normal pause, which was
# 0.9 s when that pause was a quarter second and became 2.4 s on Normal (3.9 s on Patient): after cutting in, they waited
# over three seconds for an answer (measured: 3.4 s from their last word to its first sound; 1.9 s with this).
CUT_IN_PAUSE_MS = 900.0
# A sound under the reply that wasn't an interruption ("mm-hm", a cough, the reply's own echo): once they've been quiet
# this long it's settled, and the reply goes back to full volume. (It used to wait for the cut-in pause above: a "yeah"
# of 0.4 s kept the reply turned down for 2.6 s — measured.)
OVER_QUIET_MS = 280.0
# Clear voice over the reply for this long with no words recognized yet (mumbled, another language, a first word the
# recognizer missed): still them — the reply stops.
NO_WORDS_MS = 550.0
# Speech this soon after the reply began playing carries the user's turn on too: the reply started into a pause they
# were about to fill, so it goes and their words join the turn before (within this long of that turn's end).
GRACE_S = 2.0
# Holding the floor (hold-to-talk) for longer than this lets go by itself.
HOLD_MAX_S = 120.0
GRACE_TURN_S = 12.0
# A Haru call: they're still talking while their last voiced frame is this recent (else they've paused mid-turn).
HARU_TALKING_MS = 100.0
# … and once their turn is over, it's nudged to answer: steadily for this long, then a little harder every second it
# still hasn't (measured: after being talked over it once sat 6.5 s on a finished turn), until HARU_NUDGE_END_S.
HARU_NUDGE_S = 1.5
HARU_NUDGE_END_S = 7.0
HARU_NUDGE_MAX = 5.0
# The first moment of a pause — a breath between phrases, where people react ("No way.") — is held back less than a
# pause that goes on (they're thinking: it waits).
HARU_BREATH_MS = 350.0
# Haru began talking while they were mid-turn: a reaction is welcome, but once it has talked this long and they're
# still talking, they aren't giving it the floor — it stops (`Conversation.haru_may_cut`).
HARU_TALKOVER_S = 1.2
# A phrase that ends on one of these isn't a finished thought ("…and", "…because um"): the pause waits for more —
# STRONG ones unless it's a question, WEAK ones only when the recognizer put no full stop after them ("I think so.").
TRAILING_STRONG = {"and", "but", "or", "because", "cause", "plus", "um", "uh", "er", "erm", "uhm"}
TRAILING_WEAK = {
    "so", "like", "the", "a", "an", "to", "of", "with", "if", "then", "my", "your", "our", "their", "his", "her", "for", "in", "on", "at", "about", "which",
    # "So what I really want to know is —" (Smart Turn heard that as finished, 0.97, and the reply talked into the pause)
    "is", "are", "was", "were", "am", "be", "that", "whether", "than", "from", "by", "into", "as", "i'm", "it's", "that's", "there's", "we're", "they're", "you're",
}  # fmt: skip


def trails_off(text: str) -> bool:
    """Does this phrase stop mid-thought (on "and", "um", "the"…)?"""
    t = text.strip()
    if not t or t.endswith("?"):
        return False
    w = words(t)
    if not w:
        return False
    last = w[-1]
    if last in TRAILING_STRONG:
        return True
    return last in TRAILING_WEAK and not re.search(r"[.!]$", t)

# Duplex: one micro-turn. The speaker pausing this long sends the tick at once (every word so far committed).
TICK_S = 0.6
PAUSE_FLUSH_MS = 320.0
# Duplex: the utterance kept for decoding never grows past this (older words are committed as they are).
MAX_UTTERANCE_S = 14.0
# Duplex: audio kept before the first uncommitted word (the recognizer needs a little run-up).
RUN_UP_S = 0.35

# Short replies that keep the speaker talking rather than take the turn ("mm-hm" while the assistant speaks).
BACKCHANNEL = {"mm", "mhm", "mmhm", "hmm", "hm", "uh", "huh", "uhhuh", "uh-huh", "yeah", "yep", "yup", "yes", "ok", "okay", "right", "sure", "ah", "oh", "aha", "i", "see", "got", "it", "wow", "nice", "cool"}
# … and the ways a recognizer writes a hum: "M.", "Mm.", "Hmm", "Mhm", "Uh", "Ah" (an "mm-hm" heard as "M." stopped a story).
HUM = re.compile(r"[hm]+|u+h+|a+h+|o+h+|u+m+")


def backchannel(text_or_words: Any) -> bool:
    """Only listening sounds — "mm-hm", "yeah", "I see", "oh wow" — nothing that asks for the floor."""
    w = words(text_or_words) if isinstance(text_or_words, str) else list(text_or_words)
    if not w or len(w) > 3:
        return False
    if not all(x in BACKCHANNEL or HUM.fullmatch(x) for x in w):
        return False
    # "I", "see", "got", "it" only as "I see" / "got it" (alone they're the start of something).
    loose = [x for x in w if x in ("i", "see", "got", "it")]
    return not loose or " ".join(w) in ("i see", "got it", "oh i see", "ah i see", "okay got it", "ok got it")


def log(msg: str) -> None:
    print(f"[realtime] {msg}", flush=True)


DEBUG = os.environ.get("STITCH_REALTIME_DEBUG") == "1"
T0 = time.time()


def dbg(msg: str) -> None:
    """Per-event trace for development (STITCH_REALTIME_DEBUG=1)."""
    if DEBUG:
        print(f"[realtime {time.time() - T0:8.3f}] {msg}", flush=True)


def models_dir() -> str:
    return os.environ.get("STITCH_REALTIME_MODELS") or os.path.join(os.getcwd(), "realtime-models")


def model_path(name: str, file: str) -> str:
    return os.path.join(models_dir(), name, *file.split("/"))


def models_ready() -> bool:
    return all(os.path.isfile(model_path(n, f)) for n, (_, files) in FILES.items() for f in files)


_PACKAGES_LOCK = threading.Lock()


def packages_ready() -> bool:
    import importlib
    import importlib.util
    import sys

    mods = ("websockets", "onnx_asr", "onnxruntime")
    if all(m in sys.modules for m in mods):
        return True
    # One look at a time, and the import caches cleared only when something isn't found (see server.engine_available).
    with _PACKAGES_LOCK:
        try:
            if all(importlib.util.find_spec(m) is not None for m in mods):
                return True
            importlib.invalidate_caches()
            return all(importlib.util.find_spec(m) is not None for m in mods)
        except Exception:
            return False


def download_models(progress: Callable[[str], None] = log) -> None:
    from huggingface_hub import hf_hub_download

    for name, (repo, files) in FILES.items():
        for f in files:
            dest = model_path(name, f)
            if os.path.isfile(dest):
                continue
            progress(f"Downloading {repo}/{f}")
            hf_hub_download(repo_id=repo, filename=f, local_dir=os.path.join(models_dir(), name))
    progress("Voice chat models ready")


def words(text: str) -> List[str]:
    return re.findall(r"[\w']+", text.lower())


def speakable(text: str) -> str:
    """What a voice can say: no markdown, links, emoji or stage directions in asterisks."""
    t = re.sub(r"```.*?```", " ", text, flags=re.S)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"https?://\S+", "a link", t)
    t = re.sub(r"[*_#>~|]+", " ", t)
    t = re.sub(r"[\U0001F000-\U0001FAFF☀-➿️]", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    # Dividers ("---"), ellipses and other punctuation-only pieces have nothing to say.
    return t if any(ch.isalnum() for ch in t) else ""


TAG = re.compile(r"\[[^\]\n]{1,60}\]")


def takes_tags(tts: Dict[str, Any]) -> bool:
    """ElevenLabs' Eleven v3 / v4 perform audio tags ("[whispers]"); every other voice would read them out."""
    return str(tts.get("engine") or "").lower() == "elevenlabs" and bool(re.match(r"^eleven_v(3|4)(_|$)", str(tts.get("model") or "")))


def strip_tags(text: str) -> str:
    t = TAG.sub(lambda m: " " if re.fullmatch(r"\[[\w\s,'’-]+\]", m.group(0)) else m.group(0), text)
    return re.sub(r"\s+([,.!?;:])", r"\1", re.sub(r"\s{2,}", " ", t)).strip()


def voice_model(tts: Optional[Dict[str, Any]], rt: "Realtime") -> Optional[str]:
    """The engine model a voice request speaks with (what has to be loaded for it), mirroring server.py's choices —
    None for voices that load nothing here (ElevenLabs)."""
    if not tts:
        return None
    engine = str(tts.get("engine") or "kokoro").lower()
    if engine == "kokoro":
        return "kokoro"
    if engine == "pocket":
        try:
            return f"pocket-{rt.srv.pocket_language(tts.get('language'))}"
        except Exception:
            return "pocket"
    if engine == "qwen3":
        size = "0.6b" if str(tts.get("size") or getattr(rt.engine.args, "clone_size", "1.7B")).lower().startswith("0.6") else "1.7b"
        if tts.get("ref_audio") or tts.get("ref_audio_b64"):
            return f"base-{size}"
        if str(tts.get("design") or "").strip():
            return "design-1.7b"
        return f"custom-{size}"
    return None


# ─── Listening models (shared by every conversation) ────────────────────────


class Ears:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.stt_lock = threading.Lock()
        self.loaded = False
        self.vad: Any = None
        self.turn: Any = None
        self.fe: Any = None
        self.asr: Any = None
        # Live captions get their own recognizer: the end of a turn never waits behind one.
        self.asr_live: Any = None
        self.live_lock = threading.Lock()

    def load(self) -> None:
        with self.lock:
            if self.loaded:
                return
            if not models_ready():
                raise RuntimeError("The voice chat models aren't downloaded yet")
            import numpy as np  # noqa: F401
            import onnx_asr
            import onnxruntime as ort

            def opts(threads: int) -> Any:
                so = ort.SessionOptions()
                so.intra_op_num_threads = threads
                so.inter_op_num_threads = 1
                so.log_severity_level = 3
                return so

            t0 = time.time()
            # Hybrid CPUs (P + E cores) run these fastest on a few threads, not on every core.
            threads = max(2, min(4, (os.cpu_count() or 8) // 4))
            path = os.path.join(models_dir(), "parakeet")
            # The sessions load side by side (ONNX Runtime builds them outside Python).
            with ThreadPoolExecutor(max_workers=4, thread_name_prefix="rt-load") as ex:
                asr = ex.submit(onnx_asr.load_model, "nemo-parakeet-tdt-0.6b-v3", path, quantization="int8", sess_options=opts(threads))
                live = ex.submit(onnx_asr.load_model, "nemo-parakeet-tdt-0.6b-v3", path, quantization="int8", sess_options=opts(max(2, threads - 1)))
                vad = ex.submit(ort.InferenceSession, model_path("silero", "onnx/model.onnx"), opts(1), providers=["CPUExecutionProvider"])
                turn = ex.submit(ort.InferenceSession, model_path("smart-turn", "smart-turn-v3.2-cpu.onnx"), opts(2), providers=["CPUExecutionProvider"])
                self.fe = WhisperFeatures()
                self.vad, self.turn, self.asr, self.asr_live = vad.result(), turn.result(), asr.result(), live.result()
            # Duplex streams words with their times (the same model, another adapter).
            self.asr_words = self.asr.with_timestamps()
            # Warm up so the first turn isn't slow.
            import numpy as np

            self.asr.recognize(np.zeros(SR // 2, dtype=np.float32), sample_rate=SR)
            self.asr_live.recognize(np.zeros(SR // 4, dtype=np.float32), sample_rate=SR)
            self.turn_prob(np.zeros(SR, dtype=np.float32))
            self.loaded = True
            log(f"Listening models loaded in {time.time() - t0:.1f}s ({threads} STT threads)")

    def transcribe(self, x: Any) -> str:
        import numpy as np

        if x.size < SR // 10:
            return ""
        with self.stt_lock:
            text = self.asr.recognize(np.ascontiguousarray(x, dtype=np.float32), sample_rate=SR)
        return str(text or "").strip()

    def transcribe_words(self, x: Any) -> List[Tuple[str, float]]:
        """Words with the time each starts (seconds into `x`), punctuation kept on the word before it."""
        import numpy as np

        if x.size < SR // 10:
            return []
        with self.stt_lock:
            r = self.asr_words.recognize(np.ascontiguousarray(x, dtype=np.float32), sample_rate=SR)
        out: List[List[Any]] = []
        for tok, t in zip(r.tokens or [], r.timestamps or []):
            # A token that starts with a space starts a word (SentencePiece's ▁); the rest go on the word before.
            if tok.startswith(" ") or not out:
                out.append([tok.strip(), float(t)])
            else:
                out[-1][0] += tok
        return [(w, t) for w, t in out if w]

    def transcribe_live(self, x: Any) -> str:
        import numpy as np

        if x.size < SR // 10:
            return ""
        with self.live_lock:
            text = self.asr_live.recognize(np.ascontiguousarray(x, dtype=np.float32), sample_rate=SR)
        return str(text or "").strip()

    def turn_prob(self, x: Any) -> float:
        import numpy as np

        feats = self.fe(np.asarray(x, dtype=np.float32)[-8 * SR :])
        return float(self.turn.run(None, {"input_features": feats})[0].reshape(-1)[0])


class WhisperFeatures:
    """Whisper's log-mel input features — 80 bins over 8 s, what Smart Turn v3 reads — in numpy. The same numbers as
    transformers' `WhisperFeatureExtractor(chunk_length=8)` with `padding="max_length"` and `do_normalize=True`, without
    importing transformers (seconds of start-up, and its lazy imports race the voice models loading beside it)."""

    def __init__(self) -> None:
        import numpy as np

        self.np = np
        n_fft, n_mels = 400, 80
        self.n_fft, self.hop, self.length = n_fft, 160, 8 * SR
        self.window = np.hanning(n_fft + 1)[:-1]  # periodic Hann

        # Slaney mel scale and area-normalised triangular filters (librosa's defaults, as Whisper uses).
        min_log_hz, min_log_mel, logstep = 1000.0, 15.0, 27.0 / np.log(6.4)

        def to_mel(f: Any) -> Any:
            f = np.asarray(f, dtype=np.float64)
            m = 3.0 * f / 200.0
            return np.where(f >= min_log_hz, min_log_mel + np.log(np.maximum(f, 1e-10) / min_log_hz) * logstep, m)

        def to_hz(m: Any) -> Any:
            m = np.asarray(m, dtype=np.float64)
            return np.where(m >= min_log_mel, min_log_hz * np.exp((m - min_log_mel) / logstep), 200.0 * m / 3.0)

        edges = to_hz(np.linspace(to_mel(0.0), to_mel(SR / 2), n_mels + 2))
        bins = np.linspace(0, SR // 2, n_fft // 2 + 1)
        diff = np.diff(edges)
        slopes = edges[None, :] - bins[:, None]
        fb = np.maximum(0.0, np.minimum(-slopes[:, :-2] / diff[:-1], slopes[:, 2:] / diff[1:]))
        self.filters = fb * (2.0 / (edges[2 : n_mels + 2] - edges[:n_mels]))[None, :]  # (201, 80)

    def __call__(self, x: Any) -> Any:
        np = self.np
        x = np.asarray(x, dtype=np.float32)[: self.length]
        buf = np.zeros(self.length, dtype=np.float32)
        if x.size:
            buf[: x.size] = (x - x.mean()) / np.sqrt(x.var() + 1e-7)
        padded = np.pad(buf.astype(np.float64), (self.n_fft // 2, self.n_fft // 2), mode="reflect")
        frames = np.lib.stride_tricks.sliding_window_view(padded, self.n_fft)[:: self.hop]
        power = np.abs(np.fft.rfft(frames * self.window, n=self.n_fft)) ** 2
        log = np.log10(np.maximum(1e-10, power @ self.filters)).T[:, :-1]
        log = np.maximum(log, log.max() - 8.0)
        return ((log + 4.0) / 4.0)[None].astype(np.float32)


# ─── One conversation ────────────────────────────────────────────────────────


class Conversation:
    def __init__(self, rt: "Realtime", ws: Any) -> None:
        import numpy as np

        self.rt = rt
        self.ws = ws
        self.loop = asyncio.get_running_loop()
        self.np = np
        self.tts: Dict[str, Any] = {"engine": "kokoro", "voice": "af_heart"}
        self.cand_ms = 200.0  # a pause this long asks Smart Turn whether the turn is over
        self.max_ms = 1300.0  # … and this long ends it anyway (after "not done yet")
        self.hard_ms = 2600.0  # silence after which a turn always ends
        self.threshold = 0.5  # Smart Turn's probability at or above which the pause ends the turn
        self.merge_s = MERGE_S
        # Haru calls: how hard Haru is held back from starting to talk while they speak / while they pause mid-turn
        # (its EOP logit's bias — `@shared/haru HARU_HOLD`, by the "Wait for me" setting).
        self.haru_talk = 0.0
        self.haru_breath = -2.0
        self.haru_pause = -40.0
        # They're talking over Haru: it's hushed (the worker makes it stop) until their turn is over.
        self.haru_hush = False
        # Voiced frames of theirs since Haru began to talk.
        self.over_voiced = 0
        # … and once their turn is over, how much it's nudged to answer (left alone it sometimes waited seconds after
        # the hold let go), for HARU_NUDGE_S.
        self.haru_nudge = 2.0
        # When their last turn ended, while Haru hasn't answered it (0 = nothing to answer).
        self.haru_turn_at = 0.0
        # The voice was switched with `lazy`: it loads when the user starts talking (or a clause needs it).
        self.voice_cold = False
        # Hold-to-talk: they hold the floor (no pause ends their turn) / they just let go (it ends at their next breath).
        self.held = False
        self.released = False
        # VAD
        self.pending = np.zeros(0, dtype=np.float32)
        self.vstate = np.zeros((2, 1, 128), dtype=np.float32)
        self.vctx = np.zeros(CONTEXT, dtype=np.float32)
        self.pre: Deque[Any] = collections.deque(maxlen=int(400 / FRAME_MS) + 1)
        # The last 8 s of everything heard: Smart Turn judges the end of a turn with what came before it.
        self.history: Deque[Any] = collections.deque(maxlen=int(8000 / FRAME_MS))
        self.last_turn_at = 0.0
        self.last_turn_text = ""
        self.continues = False
        # The turn being spoken
        self.speaking = False
        self.run = 0
        self.frames: List[Any] = []
        self.voiced = 0
        self.silence = 0
        self.started = 0.0
        self.commit_at = 0  # samples of this turn already transcribed
        self.voiced_to = 0  # samples of this turn up to its last voiced frame
        self.committed = ""
        self.gen = 0  # bumps whenever the turn changes under an evaluation in flight
        self.evaluating = False
        self.spec: Optional[Tuple[int, int, int, Any]] = None  # (gen, commit_at, end, future): transcription started early in a pause
        self.incomplete = False
        # How long an unfinished thought may pause before the turn ends anyway (max_ms; shorter after a whole question).
        self.wait_ms = self.max_ms
        # This pause was already judged early (its words read as a whole question).
        self.asked_early = False
        self.last_partial = 0.0
        self.partial_busy = False
        # Talking over the reply
        self.playing = False
        self.play_started = 0.0
        self.play_ended = 0.0
        self.interrupted_at = 0.0
        # The turn being spoken began while the reply could be heard (only then can it be the reply's own echo).
        self.over_reply = False
        # Replies given since the last interruption (an interruption stops them all at once).
        self.rids: List[str] = []
        # Audio slices: 2 = with the reply's id (the client asks for it in start), 1 = without (older clients).
        self.frame_kind = 1
        self.cut_in = False
        self.barge: Optional[str] = None  # None | 'checking' | 'yes' | 'no' | 'echo'
        self.barge_at = 0.0
        self.spoken: Deque[Tuple[float, str]] = collections.deque(maxlen=40)
        # Speaking
        self.queue: "asyncio.Queue[Tuple[str, int, str]]" = asyncio.Queue()
        self.canceled: set = set()
        self.closed = False
        # Duplex (micro-turns): the utterance being decoded and the words committed from it.
        self.duplex = False
        self.tick_s = TICK_S
        self.tick_n = 0
        self.d_time = 0.0  # seconds of microphone audio received (the call's clock)
        self.d_active = False  # an utterance is open (voice heard, the speaker hasn't paused yet)
        self.d_run = 0
        self.d_silence = 0
        self.d_frames: List[Any] = []  # its audio from a little before the first word not yet committed
        self.d_t0 = 0.0  # call time of d_frames[0]
        self.d_boundary = 0.0  # words starting before this are committed
        self.d_prev: List[Tuple[str, float]] = []  # the last decode's uncommitted words (call times)
        self.d_out: List[str] = []  # committed, not yet sent in a tick
        self.d_said: List[str] = []  # committed words of the open utterance (the caption)
        self.d_voice = False  # speech heard during this tick
        # The open stretch's last 8 s, kept whole (d_frames is trimmed as words are committed): Smart Turn reads it at a
        # pause, and the tick that closes the stretch carries how sure it is they're done (`done`).
        self.d_tail: Deque[Any] = collections.deque(maxlen=int(8000 / FRAME_MS))
        self.d_done: Optional[float] = None
        self.d_busy = False  # a decode is running (its result sends the tick)
        self.d_flush = False  # the speaker paused: send everything now
        self.d_last_tick = 0.0
        self.d_ticker: Optional["asyncio.Task[None]"] = None
        # Haru mode: the link to Stitch's Haru worker.
        self.haru: Optional["HaruLink"] = None

    # ── output ──
    async def send(self, msg: Dict[str, Any]) -> None:
        if self.closed:
            return
        if DEBUG:
            dbg(f"→ {json.dumps(msg)[:200]}")
        try:
            await self.ws.send(json.dumps(msg))
        except Exception:
            self.closed = True

    def send_soon(self, msg: Dict[str, Any]) -> None:
        asyncio.run_coroutine_threadsafe(self.send(msg), self.loop)

    async def send_bytes(self, b: bytes) -> None:
        if self.closed:
            return
        try:
            await self.ws.send(b)
        except Exception:
            self.closed = True

    # ── input ──
    async def on_message(self, msg: Any) -> None:
        if isinstance(msg, (bytes, bytearray)):
            self.on_audio(bytes(msg))
            return
        try:
            m = json.loads(msg)
        except Exception:
            return
        t = m.get("type")
        if DEBUG:
            dbg(f"← {json.dumps(m)[:200]}")
        if t == "start":
            if isinstance(m.get("tts"), dict):
                self.tts = dict(m["tts"])
            # A client that reads audio slices with their reply's id says so (an older phone app reads kind 1 only).
            self.frame_kind = 2 if m.get("frames") == 2 else 1
            self.tune(m.get("turn") or {})
            if m.get("mode") == "haru" and isinstance(m.get("haru"), dict):
                # Haru speaks for itself: no voice of the engine's to load.
                if self.haru is None:
                    self.haru = HaruLink(self, m["haru"])
                    asyncio.create_task(self.haru.open())
                return
            self.warm()
            if m.get("mode") == "duplex":
                self.duplex = True
                self.tick_s = min(2.0, max(0.2, float(m.get("tick") or TICK_S)))
                self.d_last_tick = time.time()
                if self.d_ticker is None:
                    self.d_ticker = asyncio.create_task(self.ticker())
        elif t == "playback":
            playing = bool(m.get("playing"))
            if self.playing and not playing:
                self.play_ended = time.time()
            if playing and not self.playing:
                self.play_started = time.time()
            self.playing = playing
        elif t == "say":
            text = speakable(str(m.get("text") or ""))
            rid = str(m.get("id") or "")
            seq = int(m.get("seq") or 0)
            if rid in self.canceled:
                return
            if rid and rid not in self.rids:
                self.rids.append(rid)
                del self.rids[:-8]
            if not text:
                # Nothing to say in it: still close the clause, or the reply never finishes on the other side.
                await self.send({"type": "audio_end", "id": rid, "seq": seq, "samples": 0})
                return
            self.spoken.append((time.time(), text))
            await self.queue.put((rid, seq, text))
        elif t == "cancel":
            self.canceled.add(str(m.get("id") or ""))
        elif t == "hold":
            self.hold(bool(m.get("on")))
        elif t == "turn" and isinstance(m.get("turn"), dict):
            self.tune(m["turn"])
        elif t == "voice" and isinstance(m.get("tts"), dict):
            self.switch_voice(dict(m["tts"]), bool(m.get("lazy")))

    def tune(self, turn: Dict[str, Any]) -> None:
        """How patient turn-taking is (the renderer's "Wait for me" setting)."""
        try:
            self.cand_ms = max(120.0, float(turn.get("pauseMs", self.cand_ms)))
            self.max_ms = max(self.cand_ms, float(turn.get("maxPauseMs", self.max_ms)))
            self.hard_ms = max(self.max_ms, float(turn.get("hardPauseMs", self.hard_ms)))
            self.threshold = min(0.95, max(0.2, float(turn.get("threshold", self.threshold))))
            self.merge_s = min(4.0, max(0.0, float(turn.get("mergeMs", self.merge_s * 1000)) / 1000))
            self.haru_talk = min(2.0, max(-60.0, float(turn.get("haruTalk", self.haru_talk))))
            self.haru_breath = min(2.0, max(-60.0, float(turn.get("haruBreath", self.haru_breath))))
            self.haru_pause = min(0.0, max(-60.0, float(turn.get("haruPause", self.haru_pause))))
            self.haru_nudge = min(5.0, max(0.0, float(turn.get("haruNudge", self.haru_nudge))))
        except (TypeError, ValueError):
            pass
        self.haru_floor()
        dbg(f"turn tuning: pause {self.cand_ms:.0f} / {self.max_ms:.0f} / {self.hard_ms:.0f} ms, done >= {self.threshold:.2f}, merge {self.merge_s:.1f} s")

    def hold(self, on: bool) -> None:
        """Hold-to-talk (natural turns): while they hold the floor nothing ends their turn — they can stop and think
        for as long as they like — and letting go hands it over: their turn ends at their next breath (at once when
        they'd already stopped). Phrases are still read at each pause, so the captions keep up."""
        if self.duplex or self.haru is not None or on == self.held:
            return
        self.held = on
        dbg(f"floor {'held' if on else 'let go'}")
        if on:
            self.released = False
        elif self.speaking:
            self.released = True
            if not self.evaluating and self.silence >= 4:
                self.evaluate(force=True)

    def switch_voice(self, tts: Dict[str, Any], lazy: bool) -> None:
        """Another voice from the next clause on. The old one's model goes when the new voice runs on another model (a
        Qwen3-TTS model held in VRAM the call no longer speaks with); the new one loads now, or — `lazy` — once the user
        starts talking, so it's ready for the reply without loading voices that are only being tried out."""
        old = self.tts
        self.tts = tts
        before, after = voice_model(old, self.rt), voice_model(tts, self.rt)
        if before and before != after:
            self.rt.tts_pool.submit(self.rt.unload_voice, before)
        if lazy and after:
            self.voice_cold = True
        else:
            self.voice_cold = False
            self.warm()

    def warm(self) -> None:
        """Load the voice now (model, text frontend, voice pack) so the first reply doesn't wait for it."""
        self.voice_cold = False
        if str(self.tts.get("engine") or "").lower() == "elevenlabs":
            return  # nothing to load here (and every request costs the user credits)

        def run() -> None:
            try:
                for _ in self.synthesize("Hi.", lambda: False):
                    pass
            except Exception as err:
                self.send_soon({"type": "error", "message": f"The voice didn't load: {err}"})

        self.rt.tts_pool.submit(run)

    def on_audio(self, b: bytes) -> None:
        if self.haru is not None:
            self.haru.feed(b)
        np = self.np
        x = np.frombuffer(b[: len(b) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
        self.pending = np.concatenate([self.pending, x]) if self.pending.size else x
        while self.pending.size >= FRAME:
            frame, self.pending = self.pending[:FRAME], self.pending[FRAME:]
            self.on_frame(frame, self.vad(frame))
            if self.haru is not None:
                self.haru_floor()

    def haru_floor(self) -> None:
        """A Haru call: it may answer only once their turn is over. Left to itself it takes the floor at their first
        breath; this side knows better (Smart Turn, the "Wait for me" setting), so while their turn goes on its "start
        speaking" token is pushed down — barely while they're talking or taking a breath between phrases (it reacts:
        "mm-hm", "no way", a quick question), all the way once a pause goes on (they're thinking) — and once the turn is
        decided it's nudged up for a moment (it's Haru's turn now); 0 while Haru is already talking. And when they
        talk over it (`interrupt`), it's hushed — made to stop — until their turn is over."""
        h = self.haru
        if h is None or not h.ready:
            return
        if self.haru_hush and not self.speaking:
            self.haru_hush = False
        pause = self.silence * FRAME_MS
        if h.speaking:
            bias = 0.0
        elif not self.speaking:
            # Their turn is over and it hasn't answered yet: the nudge, a step harder every second it sits past the first.
            since = time.time() - self.haru_turn_at
            more = 0 if since < HARU_NUDGE_S else 1 + int(since - HARU_NUDGE_S)
            bias = min(HARU_NUDGE_MAX, self.haru_nudge + more) if self.haru_turn_at and since < HARU_NUDGE_END_S else 0.0
        elif pause < HARU_TALKING_MS:
            bias = self.haru_talk
        elif pause < HARU_BREATH_MS and not self.incomplete:
            bias = self.haru_breath
        else:
            bias = self.haru_pause
        h.floor(bias, self.haru_hush)

    def haru_may_cut(self) -> bool:
        """Is their talking while Haru talks an interruption? Speech that began while Haru could be heard: yes, by the
        usual rules. Haru starting while they were mid-turn (a reaction — "mm-hm", "wait, really?"): only once it has
        gone on longer than a reaction and they're still talking over it."""
        if self.haru is None or self.over_reply:
            return True
        return time.time() - self.play_started >= HARU_TALKOVER_S and self.over_voiced * FRAME_MS >= 400 and self.silence == 0

    def cut_voiced(self) -> float:
        """How long (ms) they've been heard over the reply."""
        return (self.voiced if self.haru is None or self.over_reply else self.over_voiced) * FRAME_MS

    def vad(self, frame: Any) -> float:
        np = self.np
        x = np.concatenate([self.vctx, frame]).reshape(1, -1).astype(np.float32)
        out, self.vstate = self.rt.ears.vad.run(None, {"input": x, "state": self.vstate, "sr": np.array(SR, dtype=np.int64)})
        self.vctx = frame[-CONTEXT:]
        return float(np.asarray(out).reshape(-1)[0])

    # ── turn taking (state only changes on the event loop; worker threads compute and report back) ──
    def on_frame(self, frame: Any, prob: float) -> None:
        if self.duplex:
            self.duplex_frame(frame, prob)
            return
        self.history.append(frame)
        guarded = self.playing or time.time() - self.play_ended < 0.4
        if not self.speaking:
            self.pre.append(frame)
            self.run = self.run + 1 if prob >= (0.72 if guarded else 0.5) else 0
            if self.run >= (5 if guarded else 3):
                self.begin()
            return
        self.frames.append(frame)
        if prob >= 0.5:
            self.voiced += 1
            if self.playing:
                self.over_voiced += 1
            self.voiced_to = self.samples()
            if self.silence:
                self.silence = 0
                self.incomplete = False
                self.wait_ms = self.max_ms
                self.asked_early = False
                self.spec = None
        elif prob < 0.35:
            self.silence += 1
            if self.silence == 3 and not self.evaluating and self.spec is None:
                # ~100 ms into a pause: start transcribing the phrase now, in case the turn is ending.
                x = self.audio()
                self.spec = (self.gen, self.commit_at, x.size, self.rt.stt_pool.submit(self.rt.ears.transcribe, x[self.commit_at :]))
        pause = self.silence * FRAME_MS
        # A sound under the reply that has stopped is settled once (below) — not looked at again and again: with nothing
        # new to hear, those looks only kept the recognizer busy, and one always being in flight put the settling off
        # until the turn's own pause ran out (a "yeah" left the reply turned down for over two seconds).
        settling = self.playing and self.over_reply and self.haru is None and not self.held and pause >= OVER_QUIET_MS
        if self.playing and self.barge is None and not settling and self.voiced * FRAME_MS >= 220 and time.time() - self.barge_at > 0.2 and self.haru_may_cut():
            self.check_barge()
        if self.evaluating:
            return
        if settling and self.barge in (None, "no", "echo"):
            self.settle_over()
            if not self.speaking:
                return
        if self.released:
            # They let go of the floor: their turn ends at the first breath.
            if self.silence >= 4:
                self.evaluate(force=True)
            return
        if self.held and self.samples() > HOLD_MAX_S * SR:
            self.held = False
            self.released = True
            return
        cand = max(self.cand_ms, CUT_IN_PAUSE_MS) if self.cut_in else self.cand_ms
        if not self.asked_early and not self.held and QUESTION_PAUSE_MS <= pause < cand - FRAME_MS and self.asked_already():
            # (Any frame from the early pause on: the phrase's transcription isn't always in by the first one.)
            self.asked_early = True
            self.evaluate(force=False)
        elif self.silence == int(cand / FRAME_MS) and not self.asked_early:
            self.evaluate(force=False)
        elif not self.held and ((self.incomplete and pause >= self.wait_ms) or pause >= self.hard_ms):
            self.evaluate(force=True)
        elif not self.silence and time.time() - self.last_partial > 1.2 and not self.partial_busy and self.samples() - self.commit_at > SR:
            self.partial()

    def asked_already(self) -> bool:
        """The phrase being read in this pause (the transcription that started ~100 ms into it) is in, and it's a whole
        question — "What would you get?" — not one that trails off ("What do you think about…")."""
        spec = self.spec
        if not spec or spec[0] != self.gen or spec[1] != self.commit_at or not spec[3].done():
            return False
        try:
            text = f"{self.committed} {spec[3].result()}".strip()
        except Exception:
            return False
        return text.endswith("?") and not trails_off(text[:-1])

    def begin(self) -> None:
        self.speaking = True
        self.frames = list(self.pre)
        self.pre.clear()
        self.voiced = self.run
        self.silence = 0
        self.started = time.time()
        self.commit_at = 0
        self.voiced_to = 0
        self.committed = ""
        self.incomplete = False
        self.barge = None
        self.barge_at = 0.0
        self.released = False
        self.wait_ms = self.max_ms
        self.asked_early = False
        self.over_voiced = self.run if self.playing else 0
        self.last_partial = time.time()
        self.gen += 1
        now = time.time()
        # Right after their turn ended — or right after the reply began (it started into a pause they were filling):
        # this is the same turn carrying on, and the reply that started goes.
        early_reply = self.playing and now - self.play_started < GRACE_S and now - self.last_turn_at < GRACE_TURN_S
        self.continues = bool(self.last_turn_text) and (now - self.last_turn_at < self.merge_s or early_reply)
        if self.voice_cold and self.haru is None:
            self.warm()
        # Talking over the reply (or right after cutting it off): people cut in with bursts — "Wait, stop… make it
        # funnier." Answering quickly once the reply has finished is an ordinary turn (it waited 3.5× longer before).
        # (Not in a Haru call: Haru talks whenever it likes — a greeting as they start — and their turn is what decides
        # when it may answer, so it's never held to the longer wait.)
        self.cut_in = (self.playing or now - self.interrupted_at < 1.0) and self.haru is None
        self.over_reply = self.playing or now - self.play_ended < 0.35
        self.send_soon({"type": "vad", "speaking": True, "continues": self.continues})

    def samples(self) -> int:
        return sum(f.size for f in self.frames)

    def audio(self) -> Any:
        return self.np.concatenate(self.frames) if self.frames else self.np.zeros(0, dtype=self.np.float32)

    def later(self, fut: Any, fn: Callable[..., None], *args: Any) -> None:
        """Run fn(result, *args) on the event loop when a worker finishes."""

        def done(f: Any) -> None:
            try:
                value = f.result()
            except Exception as err:  # never let one bad turn end the conversation
                traceback.print_exception(err)
                value = err
            self.loop.call_soon_threadsafe(fn, value, *args)

        fut.add_done_callback(done)

    def recent_said(self) -> set:
        """The words of the reply lately (its clauses of the last 25 s)."""
        said = " ".join(t for at, t in self.spoken if time.time() - at < 25)
        if self.haru is not None:
            said = f"{said} {self.haru.phrase}"
        return set(words(said))

    def echo(self, text: str) -> bool:
        """Is this the reply leaking back into the microphone?"""
        heard = words(text)
        if len(heard) < 2:
            return False
        said = self.recent_said()
        return bool(said) and sum(1 for w in heard if w in said) / len(heard) >= 0.7

    # Talking over the reply: after 300 ms of voice, look at the words. The reply's own echo and a quick
    # "mm-hm" leave it playing; anything else stops it straight away.
    def check_barge(self) -> None:
        self.barge = "checking"
        self.barge_at = time.time()
        x = self.audio()
        if self.haru is not None and not self.over_reply:
            # Haru began over them mid-turn: what counts is what they've said since.
            x = x[-int(min(3.0, time.time() - self.play_started + 0.3) * SR) :]
        # On the live recognizer: the main one may be busy with the end of a turn.
        self.later(self.rt.live_pool.submit(self.rt.ears.transcribe_live, x), self.barge_result, self.gen)

    def barge_result(self, text: Any, gen: int) -> None:
        if gen != self.gen or not self.speaking or self.barge == "yes":
            return
        if isinstance(text, Exception):
            self.barge = None
            return
        w = words(text)
        voiced_ms = self.cut_voiced()
        if not w:
            # Clear voice but no words yet (mumbled, another language, far from the mic, a first word missed): still them.
            if voiced_ms >= NO_WORDS_MS:
                self.barge = "yes"
                self.interrupt("")
            else:
                self.barge = None
        elif self.echo(text):
            self.barge = "echo"
        elif backchannel(w):
            self.barge = None if voiced_ms < 900 else "no"
        elif len(w) == 1 and w[0] in self.recent_said() and voiced_ms < 900:
            # One word the reply itself just said: maybe its echo — look again once more has been heard.
            self.barge = None
        else:
            self.barge = "yes"
            self.interrupt(text)

    # A sound under the reply that has stopped: a last look at what it was. Words that aren't its echo or a "mm-hm" stop
    # the reply like any interruption; anything else was never a turn — say so now, so the reply goes back to full volume.
    def settle_over(self) -> None:
        if self.barge in ("no", "echo"):
            self.end_aside(self.barge == "no")
            return
        self.barge = "checking"
        self.barge_at = time.time()
        self.later(self.rt.live_pool.submit(self.rt.ears.transcribe_live, self.audio()), self.over_result, self.gen)

    def over_result(self, text: Any, gen: int) -> None:
        if gen != self.gen or not self.speaking or self.barge == "yes":
            return
        if isinstance(text, Exception):
            self.barge = None
            return
        w = words(text)
        maybe_echo = self.echo(text) or (len(w) == 1 and w[0] in self.recent_said())
        if (w and not backchannel(w) and not maybe_echo) or (not w and self.cut_voiced() >= NO_WORDS_MS):
            self.barge = "yes"
            self.interrupt(text if w else "")
            return
        if not self.silence or not self.playing:
            # They've started again (it's looked at again as they go on), or the reply ended meanwhile (an ordinary turn).
            self.barge = None
            return
        self.end_aside(bool(w))

    def end_aside(self, said: bool) -> None:
        dbg("a sound under the reply, not a turn — the reply carries on")
        self.speaking = False
        self.frames = []
        self.run = 0
        self.gen += 1
        self.spec = None
        self.released = False
        self.send_soon({"type": "vad", "speaking": False, "backchannel": said})

    def interrupt(self, text: str) -> None:
        self.playing = False
        self.play_ended = self.interrupted_at = time.time()
        # Stop speaking now, not once the client's cancel arrives: audio sent in between reached it after the next
        # reply had begun and played as part of it — the reply seemed to talk over itself.
        self.canceled.update(self.rids)
        self.rids.clear()
        self.send_soon({"type": "interrupt", "text": text})
        if self.haru is not None:
            # Haru doesn't stop by itself when talked over: the worker makes it (until their turn is over).
            self.haru_hush = True
            self.haru_floor()

    def partial(self) -> None:
        self.partial_busy = True
        self.last_partial = time.time()
        self.later(self.rt.live_pool.submit(self.rt.ears.transcribe_live, self.audio()[self.commit_at :]), self.partial_result, self.gen)

    def partial_result(self, text: Any, gen: int) -> None:
        self.partial_busy = False
        if gen == self.gen and self.speaking and isinstance(text, str) and text:
            self.send_soon({"type": "partial", "text": f"{self.committed} {text}".strip()})

    def evaluate(self, force: bool) -> None:
        """A pause: transcribe the new phrase while Smart Turn decides whether the turn is over."""
        self.evaluating = True
        x = self.audio()
        end = x.size
        heard = self.np.concatenate(list(self.history))
        ears, stt = self.rt.ears, self.rt.stt_pool
        spec = self.spec
        self.spec = None
        if spec and spec[0] == self.gen and spec[1] == self.commit_at:
            # The transcription started early in this pause (the silence since adds no words).
            end, early = spec[2], spec[3]
        else:
            early = None
        # Nothing was said since the last phrase was locked in (a long pause after "not done yet"): no words to read —
        # Parakeet would make some up out of the silence ("Thank you.").
        piece = x[self.commit_at : end] if self.voiced_to > self.commit_at else x[:0]

        def work() -> Tuple[float, str, int, int]:
            t0 = time.time()
            fut = early or stt.submit(ears.transcribe, piece)
            prob = 1.0 if force else ears.turn_prob(heard)
            t1 = time.time()
            text = fut.result()
            return prob, text, round((t1 - t0) * 1000), round((time.time() - t0) * 1000)

        self.later(self.rt.pool.submit(work), self.decided, self.gen, end, force)

    def decided(self, result: Any, gen: int, end: int, force: bool) -> None:
        self.evaluating = False
        if isinstance(result, Exception):
            self.send_soon({"type": "error", "message": f"Listening failed: {result}"})
            return
        if gen != self.gen or not self.speaking:
            return
        prob, text, t_turn, t_stt = result
        if self.held and not force:
            prob = 0.0  # they hold the floor: this pause isn't the end of their turn, whatever it sounds like
        released, self.released = self.released and force, False if force else self.released
        dbg(f"pause judged: {'done' if prob >= self.threshold else 'not done'} ({prob:.2f}, {'let go' if released else 'forced' if force else f'{self.silence * FRAME_MS:.0f} ms'}) | {text}")
        self.committed = f"{self.committed} {text}".strip()
        self.commit_at = end
        resumed = not force and self.silence * FRAME_MS < self.cand_ms * 0.5
        # Smart Turn hears a finished sentence; the words say it trails off ("…and", "…because um"): wait for more.
        trailing = not force and trails_off(self.committed)
        if trailing:
            dbg(f"phrase trails off — waiting: {self.committed[-40:]!r}")
        if prob < self.threshold or resumed or trailing:
            # Not done yet ("I was thinking about going to the beach, but…"): keep listening.
            self.incomplete = True
            said = self.committed.rstrip()
            # ("What do you think about?" reads as a question and still trails off.)
            asked = not resumed and not trailing and said.endswith("?") and not trails_off(said[:-1])
            # The words themselves stop mid-sentence ("…what I really want to know is"): they get the longest pause
            # there is to find the rest (3.8 s on Normal, not the 2.2 s an unfinished-sounding pause gets).
            self.wait_ms = min(self.max_ms, self.cand_ms + QUESTION_WAIT_MS) if asked else self.hard_ms if trailing else self.max_ms
            if asked:
                dbg("a whole question — not waiting out the long pause")
            if self.committed:
                self.send_soon({"type": "partial", "text": self.committed})
                # Words over the reply ("Wait,"): that's an interruption, whatever follows.
                w = words(self.committed)
                if self.playing and self.barge != "yes" and w and not backchannel(w) and not self.echo(self.committed) and self.haru_may_cut():
                    self.barge = "yes"
                    self.interrupt(self.committed)
            return
        full = self.committed
        pause_ms = self.silence * FRAME_MS  # how long they had been quiet when the turn ended
        barged, playing, voiced_ms = self.barge, self.playing, self.voiced * FRAME_MS
        self.speaking = False
        self.haru_floor()
        self.frames = []
        self.run = 0
        self.gen += 1
        # Noise, a cough, the reply's own echo, or a quick "mm-hm" under the reply: not a turn. (Only speech that began
        # while the reply could be heard can be its echo — an answer that repeats its words, "The blue one.", is a turn.)
        echoed = self.over_reply and (self.echo(full) or barged == "echo")
        if not full or voiced_ms < 160 or echoed or (playing and barged != "yes" and backchannel(full)):
            self.send_soon({"type": "vad", "speaking": False, "backchannel": bool(full)})
            return
        # (Not in a Haru call: Haru talking as their turn ends is a reaction finishing, or its answer already.)
        if playing and barged != "yes" and self.haru is None:
            self.interrupt(full)
        text = f"{self.last_turn_text} {full}".strip() if self.continues else full
        self.last_turn_text = text
        self.last_turn_at = time.time()
        if self.haru is not None:
            self.haru_turn_at = time.time()
            self.haru_floor()
        self.send_soon({"type": "vad", "speaking": False})
        timing = {"turn": t_turn, "stt": t_stt, "spoke": round((time.time() - self.started) * 1000), "prob": round(prob, 3), "pause": round(pause_ms)}
        if released:
            timing["released"] = 1  # they handed the turn over themselves: the reply needn't wait to be sure
        self.send_soon({"type": "turn", "text": text, "continues": self.continues, "timing": timing})

    # ── duplex: micro-turns ──
    # The microphone is cut into ticks; each tick carries the words committed since the one before. An utterance opens
    # when voice starts (with ~400 ms of run-up) and closes when the speaker pauses (its last words go out at once).
    def duplex_frame(self, frame: Any, prob: float) -> None:
        self.d_time += FRAME / SR
        guarded = self.playing or time.time() - self.play_ended < 0.4
        voiced = prob >= (0.6 if guarded else 0.5)
        if voiced:
            self.d_voice = True
        if not self.d_active:
            self.pre.append(frame)
            self.d_run = self.d_run + 1 if voiced else 0
            if self.d_run >= (4 if guarded else 2):
                self.d_active = True
                self.d_frames = list(self.pre)
                self.d_tail.clear()
                self.d_tail.extend(self.d_frames)
                self.pre.clear()
                self.d_t0 = self.d_time - sum(f.size for f in self.d_frames) / SR
                self.d_boundary = self.d_t0
                self.d_prev = []
                self.d_said = []
                self.d_silence = 0
                self.send_soon({"type": "vad", "speaking": True})
                if self.voice_cold:
                    self.warm()
            return
        self.d_frames.append(frame)
        self.d_tail.append(frame)
        if prob >= 0.5:
            self.d_silence = 0
        elif prob < 0.35:
            self.d_silence += 1
            if self.d_silence == int(PAUSE_FLUSH_MS / FRAME_MS):
                # A pause: everything said so far goes out now, not at the next tick.
                self.d_flush = True
                self.duplex_tick()

    async def ticker(self) -> None:
        while not self.closed:
            await asyncio.sleep(0.03)
            if time.time() - self.d_last_tick >= self.tick_s:
                self.duplex_tick()

    def duplex_tick(self) -> None:
        if self.d_busy:
            return  # the decode running sends this tick when it's done
        self.d_last_tick = time.time()
        if self.d_active and self.d_frames:
            x = self.np.concatenate(self.d_frames)
            final = self.d_flush or self.d_silence * FRAME_MS >= PAUSE_FLUSH_MS
            self.d_busy = True
            ears = self.rt.ears
            if final:
                # A pause: the words, and Smart Turn on the stretch's audio — are they done, or just taking a breath?
                tail = self.np.concatenate(list(self.d_tail)) if self.d_tail else x

                def both() -> Tuple[Any, Optional[float]]:
                    words_ = ears.transcribe_words(x)
                    try:
                        return words_, ears.turn_prob(tail)
                    except Exception:  # noqa: BLE001 — the tick still goes out without it
                        return words_, None

                job = self.rt.stt_pool.submit(both)
            else:
                job = self.rt.stt_pool.submit(lambda: (ears.transcribe_words(x), None))
            self.later(job, self.duplex_words, self.d_t0, x.size, final, len(self.d_frames))
        else:
            self.send_tick(False)

    def duplex_words(self, result: Any, t0: float, n: int, final: bool, count: int) -> None:
        self.d_busy = False
        # The audio that came in while this decode ran (a pause can be followed by more words).
        later = self.d_frames[count:]
        if isinstance(result, Exception):
            self.send_soon({"type": "error", "message": f"Listening failed: {result}"})
            self.send_tick(final)
            return
        result, done = result
        if final and done is not None:
            self.d_done = done
        end_t = t0 + n / SR
        norm = lambda w: re.sub(r"[^\w']", "", w.lower())  # noqa: E731
        # Only words after the last committed one (the run-up repeats its tail).
        new = [(w, t0 + t) for w, t in result if t0 + t >= self.d_boundary - 0.05]
        # Word times move a little between decodes of different windows: a committed word decoded again just past the
        # boundary is the same word, not a new one.
        tail = [norm(w) for w in self.d_said[-3:]]
        for k in (3, 2, 1):
            if len(new) >= k and len(tail) >= k and [norm(w) for w, _ in new[:k]] == tail[-k:] and new[k - 1][1] < self.d_boundary + 0.6:
                new = new[k:]
                break
        if final:
            commit, rest = new, []
        else:
            # LocalAgreement: what two decodes in a row agree on is settled — except the last ~quarter second, which
            # the next audio can still change.
            k = 0
            while k < len(new) and k < len(self.d_prev) and norm(new[k][0]) == norm(self.d_prev[k][0]):
                k += 1
            commit = [w for w in new[:k] if w[1] < end_t - 0.25]
            if not commit and new and end_t - self.d_t0 > MAX_UTTERANCE_S:
                # Long speech the decodes keep disagreeing on: settle all but the last few seconds.
                commit = [w for w in new if w[1] < end_t - 3.0]
            rest = new[len(commit) :]
        if commit:
            heard = [w for w, _ in commit]
            if not self.echo_words(heard):
                self.d_out += heard
                self.d_said += heard
            # Next time only what starts after the last committed word counts; the audio before it (minus the run-up)
            # needn't be decoded again.
            self.d_boundary = commit[-1][1] + 0.1
            keep_from = (rest[0][1] if rest else self.d_boundary) - RUN_UP_S
            drop = int((keep_from - self.d_t0) * SR)
            while self.d_frames and drop >= self.d_frames[0].size:
                drop -= self.d_frames[0].size
                self.d_t0 += self.d_frames[0].size / SR
                self.d_frames.pop(0)
        self.d_prev = rest
        caption = " ".join(self.d_said + [w for w, _ in rest]).strip()
        if caption:
            self.send_soon({"type": "partial", "text": caption})
        if final:
            # The speaker picked up again while it was decoded: that audio opens the next stretch.
            resumed = self.d_active and self.d_silence < len(later)
            self.d_prev = []
            if resumed:
                self.d_frames = later
                self.d_t0 = end_t
                self.d_boundary = end_t
            else:
                self.d_active = False
                self.d_frames = []
                self.d_run = 0
                self.d_silence = 0
                self.send_soon({"type": "vad", "speaking": False})
        elif self.d_active and self.d_silence * FRAME_MS >= PAUSE_FLUSH_MS:
            # They paused while this decode ran: one more, final, and this tick goes out with it.
            self.d_flush = True
            self.duplex_tick()
            return
        self.send_tick(final)

    def echo_words(self, heard: List[str]) -> bool:
        """Words that are the reply coming back through the microphone (only while it plays, or just after)."""
        if not (self.playing or time.time() - self.play_ended < 1.0):
            return False
        w = words(" ".join(heard))
        if not w:
            return False
        said = set(words(" ".join(t for at, t in self.spoken if time.time() - at < 20)))
        return bool(said) and sum(1 for x in w if x in said) / len(w) >= (1.0 if len(w) < 3 else 0.7)

    def send_tick(self, final: bool) -> None:
        self.tick_n += 1
        text = " ".join(self.d_out).strip()
        self.d_out = []
        msg: Dict[str, Any] = {"type": "tick", "n": self.tick_n, "text": text, "voice": bool(self.d_voice), "open": self.d_active}
        if final:
            msg["final"] = True
            # Smart Turn's verdict on the pause (only when they really stopped — not when they picked up again).
            if self.d_done is not None and not self.d_active:
                msg["done"] = round(self.d_done, 3)
        self.d_done = None
        self.d_voice = False
        self.d_flush = False
        self.d_last_tick = time.time()
        self.send_soon(msg)

    # ── speaking ──
    async def speaker(self) -> None:
        """Clauses are spoken in order, and the next one is made while this one goes out: a voice that streams (ElevenLabs
        takes a few hundred ms to start each clause) is ready the moment the clause before ends, so no gap opens between
        them. (Local engines take their own GPU / CPU lock, so theirs still run one at a time.)"""
        ahead: Optional[Tuple[str, int, "asyncio.Queue[Optional[Tuple[Any, int]]]"]] = None
        while not self.closed:
            if ahead is None:
                rid, seq, text = await self.queue.get()
                if rid in self.canceled:
                    continue
                ahead = (rid, seq, self.synth(rid, seq, text))
            rid, seq, chunks = ahead
            ahead = None
            task = asyncio.ensure_future(self.deliver(rid, seq, chunks))
            while not task.done():
                if ahead is None and not self.queue.empty():
                    r2, s2, t2 = self.queue.get_nowait()
                    if r2 not in self.canceled:
                        ahead = (r2, s2, self.synth(r2, s2, t2))
                await asyncio.wait({task}, timeout=0.05)
            try:
                task.result()
            except Exception as err:
                traceback.print_exc()
                await self.send({"type": "error", "message": f"Couldn't speak: {err}"})
                await self.send({"type": "audio_end", "id": rid, "seq": seq, "samples": 0})

    def synth(self, rid: str, seq: int, text: str) -> "asyncio.Queue[Optional[Tuple[Any, int]]]":
        """Start making one clause's audio (in the TTS pool); its pieces arrive on the queue returned, then None."""
        chunks: "asyncio.Queue[Optional[Tuple[Any, int]]]" = asyncio.Queue()
        loop = self.loop

        def stop() -> bool:
            return rid in self.canceled or self.closed

        def produce() -> None:
            try:
                # Its reply was dropped or cut while this clause waited its turn: making it anyway held up the next
                # reply's first words (a voice on the processor took seconds per leftover clause — measured).
                if stop():
                    return
                for audio, sr in self.synthesize(text, stop):
                    loop.call_soon_threadsafe(chunks.put_nowait, (audio, sr))
            except Exception as err:
                loop.call_soon_threadsafe(chunks.put_nowait, (err, 0))
            finally:
                loop.call_soon_threadsafe(chunks.put_nowait, None)

        dbg(f"speak {rid}#{seq}: {text[:60]!r}")
        self.rt.tts_pool.submit(produce)
        return chunks

    async def speak(self, rid: str, seq: int, text: str) -> None:
        """Make and send one clause (on its own)."""
        await self.deliver(rid, seq, self.synth(rid, seq, text))

    async def deliver(self, rid: str, seq: int, chunks: "asyncio.Queue[Optional[Tuple[Any, int]]]") -> None:
        """Send one clause's audio as it's made: audio_start, ~100 ms slices, audio_end."""
        np = self.np
        t0 = time.time()
        started = False
        total = 0
        # Every slice says whose it is: the client drops slices of a reply it has stopped.
        tag = rid.encode("utf-8")[:255]
        header = struct.pack("<BIB", 2, seq & 0xFFFFFFFF, len(tag)) + tag if self.frame_kind == 2 else struct.pack("<BI", 1, seq & 0xFFFFFFFF)
        while True:
            item = await chunks.get()
            if item is None:
                break
            audio, sr = item
            if isinstance(audio, Exception):
                raise audio
            if rid in self.canceled:
                continue
            if not started:
                started = True
                await self.send({"type": "audio_start", "id": rid, "seq": seq, "sampleRate": sr})
            pcm = (np.clip(np.asarray(audio, dtype=np.float32).reshape(-1), -1.0, 1.0) * 32767.0).astype("<i2")
            # Slices of ~100 ms so a cancel lands quickly and playback can start on the first one.
            step = max(1, sr // 10)
            for i in range(0, pcm.size, step):
                if rid in self.canceled:
                    break
                await self.send_bytes(header + pcm[i : i + step].tobytes())
            total += pcm.size
        dbg(f"spoke {rid}#{seq}: {total} samples in {time.time() - t0:.2f}s{'' if started else ' (nothing)'}")
        if rid not in self.canceled:
            await self.send({"type": "audio_end", "id": rid, "seq": seq, "samples": total})

    def synthesize(self, text: str, stop: Callable[[], bool]):
        """Yield (float32 audio, sample rate) pieces of one clause."""
        eng = self.rt.engine
        req = dict(self.tts)
        engine = str(req.get("engine") or "kokoro").lower()
        if not takes_tags(req):
            text = strip_tags(text)
            if not any(ch.isalnum() for ch in text):
                return
        req["text"] = text
        req["realtime"] = True
        if engine == "elevenlabs":
            yield from self.stream_eleven(req, stop)
            return
        if engine == "pocket":
            yield from self.stream_pocket(req, stop)
            return
        audio, sr, _ = eng.synthesize(req)
        yield audio, sr

    def stream_eleven(self, req: Dict[str, Any], stop: Callable[[], bool]):
        """ElevenLabs streams each clause as raw 24 kHz PCM while it's generated (Eleven v4 Turbo / Flash answer in ~0.1 s)."""
        import urllib.error
        import urllib.parse
        import urllib.request

        np = self.np
        key = self.rt.secrets.get(str(req.get("key") or ""))
        if not key:
            raise RuntimeError("ElevenLabs isn't signed in for voice chat — check its key in Connectors.")
        voice = str(req.get("voice") or "").strip()
        if not voice:
            raise RuntimeError("No ElevenLabs voice picked.")
        base = str(req.get("base") or "https://api.elevenlabs.io").rstrip("/")
        body: Dict[str, Any] = {"text": req["text"], "model_id": str(req.get("model") or "eleven_flash_v2_5")}
        if isinstance(req.get("voice_settings"), dict):
            body["voice_settings"] = req["voice_settings"]
        url = f"{base}/v1/text-to-speech/{urllib.parse.quote(voice, safe='')}/stream?output_format=pcm_24000"
        http = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), method="POST", headers={"xi-api-key": key, "content-type": "application/json", "accept": "audio/pcm"})
        try:
            resp = urllib.request.urlopen(http, timeout=30)
        except urllib.error.HTTPError as err:
            detail = ""
            try:
                j = json.loads(err.read().decode("utf-8", "replace"))
                d = j.get("detail")
                detail = str(d.get("message") or d) if isinstance(d, dict) else str(d or j)
            except Exception:
                pass
            raise RuntimeError(f"ElevenLabs answered {err.code}{': ' + detail if detail else ''}")
        with resp:
            rest = b""
            while not stop():
                chunk = resp.read(4800)  # 0.1 s
                if not chunk:
                    break
                buf = rest + chunk
                n = len(buf) // 2 * 2
                rest = buf[n:]
                if n:
                    yield np.frombuffer(buf[:n], dtype="<i2").astype(np.float32) / 32768.0, 24000

    def stream_pocket(self, req: Dict[str, Any], stop: Callable[[], bool]):
        """Pocket TTS on the CPU streams its audio as it's generated — the first sound comes long before the clause ends."""
        srv = self.rt.srv
        eng = self.rt.engine
        lang = srv.pocket_language(req.get("language"))
        ref = req.get("ref_audio")
        if not ref and req.get("ref_audio_b64"):
            ref = srv.save_temp_audio(str(req["ref_audio_b64"]), str(req.get("ref_audio_ext") or ".wav"))
        if ref and not os.path.isfile(str(ref)):
            raise srv.BadRequest(f"Reference audio not found: {ref}")
        voice = str(req.get("voice") or "").strip().lower() or srv.POCKET_DEFAULT_VOICE[lang]
        token = (req.get("hf_token") or "").strip() or None
        with eng.cpu_lock:
            m = eng._pocket(lang, token, bool(ref))
            st = eng._pocket_state(lang, m, voice, str(ref) if ref else None)
            sr = int(m.sample_rate)
            for chunk in m.generate_audio_stream(st, req["text"]):
                if stop():
                    break
                yield chunk.detach().cpu().numpy().reshape(-1), sr
            eng.last_used[f"pocket-{lang}"] = time.time()


# ─── Haru ────────────────────────────────────────────────────────────────────


class HaruLink:
    """One Haru-4B call: the microphone through to Stitch's Haru worker, its frames back to the client (see the
    module docstring). Messages with the worker: [u8 kind][u32 LE length][payload] — 1 JSON, 2 audio (PCM16 16 kHz in,
    frames out: [u32 index][u16 n][n bytes of text][PCM16 3200 samples at 24 kHz])."""

    RID = "haru"
    # A frame louder than this (RMS) is its voice; this many quiet frames in a row (~0.7 s) and it has stopped.
    VOICE_RMS = 0.006
    QUIET_FRAMES = 5
    # One Haru frame of 16 kHz PCM16 (133 ms = 2133.3 samples).
    FRAME_BYTES = 2134 * 2
    # More of its voice than this waiting to be played on the other side: it fell behind (the GPU stalled for a moment
    # and its frames then came in a burst) — its quiet frames aren't sent until that's played, so what it says next is
    # heard when it says it instead of that much late for the rest of the call.
    LAG_S = 0.45

    def __init__(self, conv: "Conversation", cfg: Dict[str, Any]) -> None:
        self.conv = conv
        self.cfg = cfg
        self.writer: Optional[asyncio.StreamWriter] = None
        self.ready = False
        self.closed = False
        self.speaking = False
        self.quiet = 0
        self.phrase = ""
        self.pending = b""
        self.bias = 0.0
        # They're talking over it: the worker makes it stop, and nothing of its voice goes out meanwhile.
        self.hush = False
        # When the other side will have played everything sent so far.
        self.play_until = 0.0

    def _write(self, kind: int, payload: bytes) -> None:
        if self.writer is not None and not self.writer.is_closing():
            self.writer.write(struct.pack("<BI", kind, len(payload)) + payload)

    async def open(self) -> None:
        conv = self.conv
        try:
            reader, writer = await asyncio.open_connection("127.0.0.1", int(self.cfg.get("port") or 0))
        except Exception as err:
            await conv.send({"type": "error", "message": f"Couldn't reach Haru: {err}"})
            return
        self.writer = writer
        hello = {
            "type": "hello",
            "token": str(self.cfg.get("token") or ""),
            "card": self.cfg.get("card"),
            "language": str(self.cfg.get("language") or "en"),
            "reference": self.cfg.get("reference"),
            "guidance": self.cfg.get("guidance"),
            "temperature": self.cfg.get("temperature"),
        }
        self._write(1, json.dumps(hello).encode("utf-8"))
        await writer.drain()
        tag = self.RID.encode("utf-8")
        header = struct.pack("<BIB", 2, 0, len(tag)) + tag if conv.frame_kind == 2 else struct.pack("<BI", 1, 0)
        np = conv.np
        try:
            while not self.closed and not conv.closed:
                head = await reader.readexactly(5)
                kind, n = struct.unpack("<BI", head)
                payload = await reader.readexactly(n)
                if kind == 1:
                    msg = json.loads(payload.decode("utf-8"))
                    t = msg.get("type")
                    if t == "ready":
                        self.ready = True
                        await conv.send({"type": "audio_start", "id": self.RID, "seq": 0, "sampleRate": 24000})
                        await conv.send({"type": "haru_ready", "prompt_ms": msg.get("prompt_ms"), "device": msg.get("device")})
                    elif t == "stats":
                        await conv.send({"type": "haru_stats", "step_ms": msg.get("step_ms"), "behind": msg.get("behind", 0), "dropped": msg.get("dropped", 0), "slow": msg.get("slow", 0), "worst_ms": msg.get("worst_ms", 0), "free_mb": msg.get("free_mb")})
                    elif t == "error":
                        await conv.send({"type": "error", "message": str(msg.get("message") or "Haru stopped")})
                    continue
                if kind != 2 or n < 6:
                    continue
                index, tn = struct.unpack_from("<IH", payload, 0)
                text = payload[6 : 6 + tn].decode("utf-8", "replace")
                pcm = payload[6 + tn :]
                if self.hush:
                    # (frames it made before the worker heard of the hush: not said)
                    text, pcm = "", bytes(len(pcm))
                x = np.frombuffer(pcm[: len(pcm) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
                loud = bool(x.size) and float(np.sqrt(np.mean(x * x))) > self.VOICE_RMS
                voiced = loud or bool(text.strip())
                now = time.time()
                if not voiced and self.play_until - now > self.LAG_S and (not self.speaking or self.quiet >= 2):
                    # Behind (see LAG_S): a quiet frame the other side doesn't need.
                    self.voice(False)
                    continue
                self.play_until = max(self.play_until, now) + x.size / 24000.0
                await conv.send_bytes(header + pcm)
                self.voice(voiced)
                if text:
                    self.phrase += text
                    if len(self.phrase) > 80 or re.search(r"[.!?…]\s*$", self.phrase):
                        self.said()
                    await conv.send({"type": "haru_text", "text": text, "at": index})
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        except Exception as err:
            traceback.print_exception(err)
        finally:
            was = self.closed
            self.close()
            if not conv.closed and not was:
                await conv.send({"type": "error", "message": "Haru stopped — the conversation can't go on."})

    def voice(self, on: bool) -> None:
        """Its voice in this frame: the listening half treats it like a reply playing (echo guard, `over_reply`)."""
        conv = self.conv
        if on:
            self.quiet = 0
            if not self.speaking:
                self.speaking = True
                conv.playing = True
                conv.play_started = time.time()
                conv.over_voiced = 0
                if not conv.speaking:
                    conv.haru_turn_at = 0.0
                conv.send_soon({"type": "haru_speaking", "speaking": True})
                conv.haru_floor()
            return
        self.quiet += 1
        if self.speaking and self.quiet >= self.QUIET_FRAMES:
            self.speaking = False
            conv.playing = False
            conv.play_ended = time.time()
            self.said()
            conv.send_soon({"type": "haru_speaking", "speaking": False})
            conv.haru_floor()

    def floor(self, bias: float, hush: bool = False) -> None:
        """How hard the worker holds it back from starting to talk, and whether it's hushed — they're talking over it
        (Conversation.haru_floor) — sent when either changes."""
        if self.closed or not self.ready or (abs(bias - self.bias) < 0.01 and hush == self.hush):
            return
        if hush and not self.hush:
            # It has stopped as far as the call goes: its words so far are what it said.
            self.said()
            if self.speaking:
                self.speaking = False
                self.quiet = 0
                self.conv.playing = False
                self.conv.play_ended = time.time()
                self.conv.send_soon({"type": "haru_speaking", "speaking": False})
        self.bias, self.hush = bias, hush
        dbg(f"haru floor: eop bias {bias:g}{' · hushed' if hush else ''}")
        self._write(1, json.dumps({"type": "floor", "eop_bias": bias, "hush": hush}).encode("utf-8"))

    def said(self) -> None:
        if self.phrase.strip():
            self.conv.spoken.append((time.time(), self.phrase.strip()))
        self.phrase = ""

    def feed(self, b: bytes) -> None:
        """The microphone in Haru's frame-sized pieces: it needs whole 133 ms frames anyway, and a worker woken 50 times a
        second (20 ms chunks) loses its model's step time to Python's GIL (measured: 77 ms a frame alone, ~135 ms woken)."""
        if not self.ready or self.closed:
            return
        self.pending += b
        if len(self.pending) >= self.FRAME_BYTES:
            self._write(2, self.pending)
            self.pending = b""

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self._write(1, b'{"type":"bye"}')
            if self.writer is not None:
                self.writer.close()
        except Exception:
            pass


# ─── Server ──────────────────────────────────────────────────────────────────


class Realtime:
    def __init__(self, engine: Any, srv: Any) -> None:
        """`srv`: the server module (its helpers: pocket_language, save_temp_audio, BadRequest…)."""
        self.engine = engine
        self.srv = srv
        self.ears = Ears()
        self.token = secrets.token_urlsafe(24)
        self.port = 0
        self.pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="rt-turn")
        self.stt_pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="rt-stt")
        self.live_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="rt-live")
        self.tts_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="rt-speak")
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.voice_loading: Optional[Any] = None
        self.ready = threading.Event()
        self.error: Optional[str] = None
        self.conversations = 0
        # API keys of cloud voices (ElevenLabs), by Stitch's connector id — given by Stitch, kept in memory only.
        self.secrets: Dict[str, str] = {}

    def set_secrets(self, secrets: Any) -> None:
        if isinstance(secrets, dict):
            for k, v in secrets.items():
                if isinstance(k, str) and isinstance(v, str) and v:
                    self.secrets[k] = v

    def unload_voice(self, key: str) -> None:
        """Free one voice model (the call switched away from it)."""
        eng = self.engine
        try:
            if key == "kokoro":
                with eng.gpu_lock:
                    eng._unload_kokoro()
            elif key.startswith("pocket"):
                with eng.cpu_lock:
                    eng._unload_pocket(key.split("-", 1)[1] if "-" in key else None)
            else:
                with eng.gpu_lock:
                    if key in eng.resident:
                        eng._unload(key)
        except Exception as err:
            log(f"Unloading {key} failed: {err}")

    def prepare(self, tts: Optional[Dict[str, Any]]) -> None:
        """Start loading what a conversation needs — the listening models and the reply's voice, side by side — while
        the renderer connects (called by /realtime/start). Errors surface when the conversation starts."""

        def ears() -> None:
            try:
                self.ears.load()
            except Exception:
                pass

        def voice() -> None:
            if str((tts or {}).get("engine") or "").lower() == "elevenlabs":
                return
            try:
                req = dict(tts or {})
                req.update(text="Hi.", realtime=True)
                self.engine.synthesize(req)
            except Exception as err:
                log(f"Voice warm-up failed: {err}")

        if not self.ears.loaded:
            self.stt_pool.submit(ears)
        if tts:
            self.voice_loading = self.tts_pool.submit(voice)

    def start(self) -> None:
        threading.Thread(target=self._thread, daemon=True, name="realtime").start()
        if not self.ready.wait(20):
            raise RuntimeError("The voice chat server didn't start")
        if self.error:
            raise RuntimeError(self.error)

    def _thread(self) -> None:
        self.loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self.loop)
        try:
            self.loop.run_until_complete(self._serve())
        except Exception as err:
            self.error = str(err)
            self.ready.set()

    async def _serve(self) -> None:
        from websockets.asyncio.server import serve

        async with serve(self.handle, "127.0.0.1", 0, max_size=4 * 1024 * 1024, compression=None, ping_interval=20, ping_timeout=40) as server:
            self.port = int(list(server.sockets)[0].getsockname()[1])
            log(f"Voice chat server on 127.0.0.1:{self.port}")
            self.ready.set()
            await asyncio.Future()

    async def handle(self, ws: Any) -> None:
        from urllib.parse import parse_qs, urlparse

        q = parse_qs(urlparse(ws.request.path).query)
        if not secrets.compare_digest((q.get("token") or [""])[0], self.token):
            await ws.close(4401, "bad token")
            return
        loop = asyncio.get_running_loop()
        try:
            await loop.run_in_executor(self.stt_pool, self.ears.load)
        except Exception as err:
            await ws.send(json.dumps({"type": "error", "message": str(err)}))
            await ws.close(4500, "models")
            return
        # The voice finishes loading before the conversation starts listening. Loading it beside a live conversation
        # was tried: a cold Kokoro's imports hold the interpreter for seconds at a time, so the listening starved (no
        # pause judged for 25 s, words lost) and the load itself took four times as long (20 s → 84 s, measured on the
        # processor). The window says it's warming up meanwhile.
        warming = self.voice_loading
        if warming is not None and not warming.done():
            try:
                await asyncio.wait_for(asyncio.wrap_future(warming), 120)
            except Exception:
                pass
        conv = Conversation(self, ws)
        self.conversations += 1
        speaker = asyncio.create_task(conv.speaker())
        await conv.send({"type": "ready"})
        log("Conversation started")
        try:
            async for msg in ws:
                await conv.on_message(msg)
        except Exception:
            pass
        finally:
            conv.closed = True
            if conv.haru is not None:
                conv.haru.close()
            speaker.cancel()
            self.conversations -= 1
            log("Conversation ended")

    def status(self) -> Dict[str, Any]:
        return {"running": bool(self.port), "port": self.port or None, "conversations": self.conversations, "loaded": self.ears.loaded}


# ─── Files (OpenAI-compatible transcription) ─────────────────────────────────
# Stitch's Parakeet — the voice chat's ears — also transcribes whole files for anything on this PC that speaks
# OpenAI's `/v1/audio/transcriptions` (VoiceStudio uses it instead of downloading a speech-to-text model of its own).
# CPU, its own session (a file never waits behind a call's live recognizer), loaded on the first file.

_FILE_ASR: Any = None
_FILE_LOCK = threading.Lock()
FILE_CHUNK_S = 20.0


def _file_asr() -> Any:
    global _FILE_ASR
    with _FILE_LOCK:
        if _FILE_ASR is None:
            if not packages_ready() or not models_ready():
                raise RuntimeError("Stitch's speech-to-text (Parakeet) isn't set up yet — start voice chat once in Stitch (the chat's voice button) to install it.")
            import onnx_asr
            import onnxruntime as ort

            so = ort.SessionOptions()
            so.intra_op_num_threads = max(2, min(4, (os.cpu_count() or 8) // 4))
            so.inter_op_num_threads = 1
            so.log_severity_level = 3
            t0 = time.time()
            model = onnx_asr.load_model("nemo-parakeet-tdt-0.6b-v3", os.path.join(models_dir(), "parakeet"), quantization="int8", sess_options=so)
            _FILE_ASR = model.with_timestamps()
            log(f"Speech-to-text for files loaded in {time.time() - t0:.1f}s")
        return _FILE_ASR


def _decode_audio(data: bytes) -> Any:
    """Any audio file → mono float32 at 16 kHz (soundfile reads WAV / FLAC / OGG / MP3; ffmpeg the rest)."""
    import io
    import numpy as np

    try:
        import soundfile as sf

        x, sr = sf.read(io.BytesIO(data), dtype="float32", always_2d=True)
        x = x.mean(axis=1)
    except Exception:
        import shutil
        import subprocess

        ff = os.environ.get("STITCH_FFMPEG") or shutil.which("ffmpeg")
        if not ff:
            raise RuntimeError("Stitch can't read this audio format (no ffmpeg) — send WAV, FLAC, OGG or MP3.")
        p = subprocess.run([ff, "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", str(SR), "-f", "f32le", "pipe:1"], input=data, capture_output=True, timeout=600)
        if p.returncode != 0:
            raise RuntimeError(f"Stitch couldn't read this audio: {p.stderr.decode('utf-8', 'replace')[-300:]}")
        return np.frombuffer(p.stdout, dtype=np.float32).copy()
    if sr != SR:
        import soxr

        x = soxr.resample(x, sr, SR)
    return np.ascontiguousarray(x, dtype=np.float32)


def _cuts(x: Any) -> List[Tuple[int, int]]:
    """~20 s pieces, each cut at the quietest 50 ms between 15 and 25 s in."""
    import numpy as np

    n = x.size
    step = int(FILE_CHUNK_S * SR)
    if n <= step + 5 * SR:
        return [(0, n)]
    out: List[Tuple[int, int]] = []
    start = 0
    hop = SR // 20
    while n - start > step + 5 * SR:
        lo, hi = start + 15 * SR, min(n, start + 25 * SR)
        frames = (hi - lo) // hop
        seg = x[lo : lo + frames * hop].reshape(frames, hop)
        cut = lo + int(np.argmin((seg * seg).mean(axis=1))) * hop + hop // 2
        out.append((start, cut))
        start = cut
    out.append((start, n))
    return out


def transcribe_file(data: bytes) -> Dict[str, Any]:
    """Words (with start / end) and sentence-sized segments for a whole file."""
    x = _decode_audio(data)
    asr = _file_asr()
    words: List[Dict[str, Any]] = []
    for a, b in _cuts(x):
        piece = x[a:b]
        if piece.size < SR // 10:
            continue
        with _FILE_LOCK:
            r = asr.recognize(piece, sample_rate=SR)
        base = a / SR
        mine: List[List[Any]] = []
        for tok, t in zip(r.tokens or [], r.timestamps or []):
            if tok.startswith(" ") or not mine:
                mine.append([tok.strip(), base + float(t)])
            else:
                mine[-1][0] += tok
        for i, (w, t) in enumerate(mine):
            if not w:
                continue
            # A word ends where the next begins — but not across a pause (a word is rarely over a second long).
            end = min(mine[i + 1][1] if i + 1 < len(mine) else b / SR, t + max(0.4, min(1.2, 0.09 * len(w) + 0.2)))
            words.append({"word": w, "start": round(t, 3), "end": round(max(t + 0.05, end), 3)})
    segments: List[Dict[str, Any]] = []
    cur: List[Dict[str, Any]] = []

    def close() -> None:
        if cur:
            segments.append({"id": len(segments), "seek": 0, "start": cur[0]["start"], "end": cur[-1]["end"], "text": " ".join(w["word"] for w in cur), "tokens": [], "temperature": 0.0, "avg_logprob": 0.0, "compression_ratio": 1.0, "no_speech_prob": 0.0})
            cur.clear()

    for i, w in enumerate(words):
        if cur and (w["start"] - cur[-1]["end"] > 0.9 or w["start"] - cur[0]["start"] > 14):
            close()
        cur.append(w)
        if re.search(r"[.!?…。！？]$", w["word"]) and cur[-1]["end"] - cur[0]["start"] > 1.0:
            close()
    close()
    text = " ".join(s["text"] for s in segments).strip()
    return {"task": "transcribe", "duration": round(x.size / SR, 3), "text": text, "segments": segments, "words": words}


def _clock(t: float, sep: str) -> str:
    ms = int(round(t * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{ms:03d}"


def transcription_response(result: Dict[str, Any], fmt: str, language: Optional[str]) -> Tuple[bytes, str]:
    """OpenAI's response formats: json, text, verbose_json, srt, vtt."""
    fmt = (fmt or "json").lower()
    if language:
        result = {**result, "language": language}
    if fmt == "text":
        return result["text"].encode("utf-8"), "text/plain; charset=utf-8"
    if fmt in ("srt", "vtt"):
        lines: List[str] = ["WEBVTT", ""] if fmt == "vtt" else []
        for i, s in enumerate(result["segments"], 1):
            if fmt == "srt":
                lines.append(str(i))
            sep = "," if fmt == "srt" else "."
            lines += [f"{_clock(s['start'], sep)} --> {_clock(s['end'], sep)}", s["text"], ""]
        return "\n".join(lines).encode("utf-8"), "text/plain; charset=utf-8"
    if fmt == "verbose_json":
        return json.dumps(result).encode("utf-8"), "application/json"
    return json.dumps({"text": result["text"]}).encode("utf-8"), "application/json"
