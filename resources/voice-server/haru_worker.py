"""
Stitch's Haru worker: Haru-4B (higurashi-ai, Apache-2.0) — a full-duplex spoken dialogue model that listens and speaks
at the same time — for Stitch's voice chat. It runs in Haru's own Python environment (`~/.stitch/haru/venv`: PyTorch +
the `haru-speech` package, which needs a newer transformers than the voice engine's Qwen3-TTS) and keeps the model on
the GPU while Stitch wants it (`services/voice/haru.ts` starts it, stops it after the calls).

Stitch's voice chat server (realtime.py, "mode": "haru") connects here for each call over loopback TCP and passes the
microphone through; this process cuts it into Haru's 133 ms frames (24 kHz, 3200 samples) and answers every frame with
the model's next frame of voice and text. Input-driven like Haru's own demo server: each complete user frame is
answered right away.

  python -I haru_worker.py --model <dir with config.json, model.safetensors, tokenizer.json> --parent <Stitch's pid> [--port 0]
  (the token comes in STITCH_HARU_TOKEN; it exits when Stitch is gone)
  prints `@@step {"step": "load" | "warm"}` while it loads, `@@ready {"port": N, "device": …, "load_s", "times"}` once the
  model is loaded (`@@error {"message"}` if it can't be), and `@@call {"active": bool, "step_ms"?, "prompt_ms"?}` as
  calls begin and end

Messages both ways: [u8 kind][u32 LE length][payload].
  client → worker
    1  JSON  {"type":"hello", "token", "card": {persona, name, gender?, backchannel?, other_name?, relationship?,
              situation?} (rendered with Haru's own template for "language") or a finished system prompt,
              "language"?: "en", "reference": <24 kHz WAV path> | null, "guidance"?: 1.5, "temperature"?: 0.7,
              "speak_first"?: false}
              {"type":"floor", "eop_bias": x} how much to hold it back from starting to talk (see `floor`)
              → {"type":"bye"} ends the call
    2  PCM16 LE mono 16 kHz microphone audio (any length)
  worker → client
    1  JSON  {"type":"ready", "prompt_ms"} · {"type":"stats", "step_ms", "behind"} · {"type":"error", "message"}
    2  frame [u32 LE index][u16 LE n][n bytes: new text, UTF-8][PCM16 LE 3200 samples at 24 kHz]
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import os
import queue
import struct
import sys
import threading
import time
import traceback
from typing import Any, Optional

IN_RATE = 16_000
SR = 24_000
KIND_JSON = 1
KIND_AUDIO = 2
# Frames waiting for the model past this (~1 s): the GPU can't keep up — reported, and the oldest are let go so the
# conversation stays live instead of drifting ever further behind.
MAX_BEHIND = 8
# Haru's audio codec as Triton kernels replayed from CUDA graphs (~1 ms a frame instead of ~6–18): "auto" = when
# triton(-windows) works here, else PyTorch's.
CODEC = os.environ.get("STITCH_HARU_CODEC", "auto")


def say(tag: str, obj: dict) -> None:
    sys.stdout.write(f"@@{tag} {json.dumps(obj)}\n")
    sys.stdout.flush()


def log(msg: str) -> None:
    sys.stderr.write(f"[haru] {msg}\n")
    sys.stderr.flush()


def pack(kind: int, payload: bytes) -> bytes:
    return struct.pack("<BI", kind, len(payload)) + payload


def load_model(model_dir: str, times: dict) -> Any:
    """Haru's own `haru.models.loaders.load_model` (haru-speech 0.1.1), with the weights going onto the GPU while the
    rest of its code imports: PyTorch is in after ~2 s, transformers, flash-linear-attention and Haru take ~7 s more,
    and the 10.5 GB of weights ~7 s — one after the other they were ~16 s, side by side ~10 s. Any surprise (another
    package version) falls back to `HaruModel.from_pretrained`."""
    import torch

    times["torch"] = round(time.time() - STARTED, 1)
    say("step", {"step": "load"})
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    box: dict = {}

    def weights() -> None:
        try:
            from safetensors.torch import load_file

            t = time.time()
            box["state"] = load_file(os.path.join(model_dir, "model.safetensors"), device=str(device))
            times["weights"] = round(time.time() - t, 1)
        except BaseException as err:  # noqa: BLE001 — reported by falling back
            box["error"] = err

    loader = threading.Thread(target=weights, daemon=True, name="weights")
    loader.start()
    try:
        from haru.config import HaruConfig
        from haru.models.haru import HaruModel
        from tokenizers import Tokenizer
        from transformers.initialization import no_init_weights

        times["imports"] = round(time.time() - STARTED, 1)
        config = HaruConfig.from_file(os.path.join(model_dir, "config.json"))
        with no_init_weights():
            model = HaruModel(config)
        loader.join()
        if "error" in box:
            raise box["error"]
        model.load_state_dict(box.pop("state"), strict=True, assign=True)
        model.to(device=device)
        model.tokenizer = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        return model.eval().requires_grad_(False)
    except Exception as err:
        log(f"loading side by side didn't work ({err}) — the package's own loader instead")
        loader.join()
        box.clear()
        if device.type == "cuda":
            torch.cuda.empty_cache()
        from haru import HaruModel as Model

        t = time.time()
        model = Model.from_pretrained(model_dir)
        times["weights"] = round(time.time() - t, 1)
        return model


class Worker:
    def __init__(self, model_dir: str, token: str) -> None:
        self.token = token
        self.times: dict = {}
        self.model = load_model(model_dir, self.times)
        import torch

        self.torch = torch
        self.times["loaded"] = round(time.time() - STARTED, 1)
        self.device = str(self.model.device)
        self.name = torch.cuda.get_device_name(self.model.device) if self.model.device.type == "cuda" else "CPU"
        self.busy = False
        say("step", {"step": "warm"})
        t = time.time()
        self.warm()
        self.times["warm"] = round(time.time() - t, 1)
        self.load_s = time.time() - STARTED

    def warm(self) -> None:
        """A few silent frames before the first call: Triton compiles its kernels (the codec's, flash-linear-attention's)
        the first time — 20–40 s once on a new PC, cached after — and the first call shouldn't wait for that."""
        from haru import DuplexSession
        from haru.session import DuplexConfig

        try:
            t = time.time()
            # A prompt the size of a real one (a card, ~20 s of voice clip): the prefill's kernels compile here too.
            rng = self.np.random.default_rng(0)
            clip = (rng.standard_normal(20 * SR) * 0.01).astype(self.np.float32)
            s = DuplexSession(self.model, system_prompt=" ".join(["warm"] * 160), reference=clip, config=DuplexConfig(codec_backend=CODEC))
            s.start()
            for _ in range(4):
                s.step(self.np.zeros(s.frame_samples, dtype=self.np.float32))
            del s
            if self.model.device.type == "cuda":
                self.torch.cuda.empty_cache()
            log(f"warmed up in {time.time() - t:.1f} s")
        except Exception as err:
            log(f"warm-up failed: {err}")

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        loop = asyncio.get_running_loop()

        async def read() -> Optional[tuple]:
            try:
                head = await reader.readexactly(5)
            except (asyncio.IncompleteReadError, ConnectionError):
                return None
            kind, n = struct.unpack("<BI", head)
            if n > 8 * 1024 * 1024:
                return None
            try:
                return kind, await reader.readexactly(n)
            except (asyncio.IncompleteReadError, ConnectionError):
                return None

        def send_json(obj: dict) -> None:
            if not writer.is_closing():
                writer.write(pack(KIND_JSON, json.dumps(obj).encode()))

        first = await read()
        hello = {}
        if first and first[0] == KIND_JSON:
            try:
                hello = json.loads(first[1].decode("utf-8"))
            except Exception:
                hello = {}
        if not hmac.compare_digest(str(hello.get("token") or ""), self.token):
            writer.close()
            return
        if self.busy:
            send_json({"type": "error", "message": "Haru is already in a call."})
            await writer.drain()
            writer.close()
            return
        self.busy = True
        frames: "queue.Queue[Optional[Any]]" = queue.Queue()
        closed = threading.Event()
        try:
            session, first_frame, prompt_ms = await loop.run_in_executor(None, self.open, hello)
        except Exception as err:
            traceback.print_exc()
            send_json({"type": "error", "message": f"Haru couldn't start the conversation: {err}"})
            await writer.drain()
            writer.close()
            self.busy = False
            return
        send_json({"type": "ready", "prompt_ms": prompt_ms, "device": self.name})
        say("call", {"active": True, "prompt_ms": prompt_ms})
        step_times: list = []

        def out(frame: Any) -> None:
            if writer.is_closing():
                return
            text = (frame.text or "").encode("utf-8")[:65535]
            pcm = (self.np.clip(frame.audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
            writer.write(pack(KIND_AUDIO, struct.pack("<IH", frame.index, len(text)) + text + pcm))

        out(first_frame)

        def stepper() -> None:
            """The GPU's side: every user frame through the model, in order, one at a time."""
            times = []
            last_stats = time.time()
            while not closed.is_set():
                item = frames.get()
                if item is None:
                    return
                dropped = 0
                while frames.qsize() > MAX_BEHIND:
                    if frames.get_nowait() is None:
                        return
                    dropped += 1
                try:
                    frame = session.step(item)
                except Exception as err:
                    traceback.print_exc()
                    loop.call_soon_threadsafe(send_json, {"type": "error", "message": f"Haru stopped: {err}"})
                    return
                times.append(frame.seconds)
                step_times.append(frame.seconds)
                loop.call_soon_threadsafe(out, frame)
                if dropped or time.time() - last_stats > 5:
                    ms = round(1000 * sum(times) / max(1, len(times)))
                    loop.call_soon_threadsafe(send_json, {"type": "stats", "step_ms": ms, "behind": frames.qsize(), "dropped": dropped})
                    times.clear()
                    last_stats = time.time()
                if frame.done:
                    return

        gpu = threading.Thread(target=stepper, daemon=True, name="haru-step")
        gpu.start()
        resample = self.resampler()
        pending = self.np.zeros(0, dtype=self.np.float32)
        try:
            while True:
                msg = await read()
                if msg is None:
                    break
                kind, payload = msg
                if kind == KIND_JSON:
                    try:
                        m = json.loads(payload.decode("utf-8"))
                    except Exception:
                        continue
                    if m.get("type") == "bye":
                        break
                    if m.get("type") == "floor":
                        floor(session, m.get("eop_bias"))
                    continue
                if kind != KIND_AUDIO or not payload:
                    continue
                x = self.np.frombuffer(payload[: len(payload) // 2 * 2], dtype="<i2").astype(self.np.float32) / 32768.0
                y = resample(x)
                if not y.size:
                    continue
                pending = self.np.concatenate([pending, y])
                n = len(pending) // session.frame_samples
                for i in range(n):
                    frames.put(pending[i * session.frame_samples : (i + 1) * session.frame_samples].copy())
                pending = pending[n * session.frame_samples :]
                await writer.drain()
        finally:
            closed.set()
            frames.put(None)
            gpu.join(timeout=5)
            self.busy = False
            try:
                writer.close()
            except Exception:
                pass
            if self.model.device.type == "cuda":
                self.torch.cuda.empty_cache()
            avg = round(1000 * sum(step_times) / len(step_times)) if step_times else None
            say("call", {"active": False, **({"step_ms": avg} if avg is not None else {})})
            log(f"conversation ended ({len(step_times)} frames, {avg} ms a frame)")

    @property
    def np(self) -> Any:
        import numpy

        return numpy

    def resampler(self) -> Any:
        """16 kHz microphone → Haru's 24 kHz, streaming (soxr — Stitch installs it with Haru)."""
        import soxr

        np = self.np
        stream = soxr.ResampleStream(IN_RATE, SR, 1, dtype="float32", quality="HQ")
        return lambda x: stream.resample_chunk(x.astype(np.float32))

    def open(self, hello: dict) -> tuple:
        from haru import DuplexSession
        from haru.audio import load_audio, prepare_reference
        from haru.prompt import card_templates, render_card
        from haru.session import DuplexConfig

        t0 = time.time()
        ref = None
        path = hello.get("reference")
        if isinstance(path, str) and path and os.path.isfile(path):
            ref = prepare_reference(load_audio(path))
        cfg = DuplexConfig(
            guidance_scale=min(2.0, max(1.0, float(hello.get("guidance") or 1.5))),
            temperature=min(1.5, max(0.1, float(hello.get("temperature") or 0.7))),
            speak_first=bool(hello.get("speak_first")),
            codec_backend=CODEC,
        )
        card = hello.get("card")
        if isinstance(card, dict):
            templates = card_templates()["templates"]
            card = render_card(card, templates.get(str(hello.get("language") or "en"), templates["en"]))
        session = DuplexSession(self.model, system_prompt=str(card or ""), reference=ref, config=cfg)
        first = session.start()
        return session, first, round((time.time() - t0) * 1000)


def floor(session: Any, bias: Any) -> None:
    """Hold it back from starting to talk while the other person still has the floor. Haru picks each frame's text token
    between PAD (stay quiet) and EOP (start speaking) — "often closer than the resolution of bfloat16" — and, left to
    itself, starts at the first breath mid-sentence. Stitch's listening half knows better (Smart Turn and the user's
    "Wait for me" setting): it sends a bias for the EOP logit — very negative while their turn isn't over, 0 once it is.
    Read by the next frame (`DuplexSession._emit` reads its config every frame)."""
    try:
        x = float(bias)
    except (TypeError, ValueError):
        return
    if x != x:  # NaN
        return
    session.config.eop_bias = min(5.0, max(-60.0, x))


def prefetch(path: str) -> None:
    """Read the weights once in the background while Python imports PyTorch and friends (~9 s): by the time the model
    loads, they come from the OS file cache instead of the disk (10.5 GB, ~4 s at 2.5 GB/s on this kind of NVMe)."""

    def run() -> None:
        try:
            with open(path, "rb", buffering=0) as f:
                while f.read(64 << 20):
                    pass
        except OSError:
            pass

    threading.Thread(target=run, daemon=True, name="prefetch").start()


async def serve(worker: Worker, port: int) -> None:
    server = await asyncio.start_server(worker.handle, "127.0.0.1", port)
    bound = server.sockets[0].getsockname()[1]
    say("ready", {"port": bound, "device": worker.name, "load_s": round(worker.load_s, 1), "times": worker.times})
    log(f"Haru on 127.0.0.1:{bound} ({worker.name}, loaded in {worker.load_s:.1f} s)")

    # It ends when Stitch is gone (watch_parent, started in main before the model loads; Stitch ends it itself
    # otherwise). Never by a read left pending on stdin: on Windows that blocks other uses of the handle, and a DLL
    # loading meanwhile (Triton compiles kernels mid-call) can freeze the process — it froze Laya's loading.
    async with server:
        await server.serve_forever()


def watch_parent(pid: int) -> None:
    """Exit when Stitch (process `pid`) is gone, even if it crashed. Not by reading stdin until it closes: on Windows a
    read left pending on a pipe blocks every other use of that handle, and a DLL loading later (PyTorch's, through
    transformers) checks the standard handles while it holds the loader lock — the whole process froze, no thread
    could start, and its HTTP server never answered."""

    def alive() -> bool:
        if sys.platform == "win32":
            import ctypes

            k = ctypes.windll.kernel32
            h = k.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
            if not h:
                return False
            try:
                return k.WaitForSingleObject(h, 0) == 0x102  # WAIT_TIMEOUT: still running
            finally:
                k.CloseHandle(h)
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False

    def run() -> None:
        while alive():
            time.sleep(2)
        os._exit(0)

    threading.Thread(target=run, daemon=True, name="parent-watch").start()


PARENT = 0
STARTED = time.time()


def main() -> None:
    global PARENT
    p = argparse.ArgumentParser()
    p.add_argument("--model", required=True)
    p.add_argument("--token", default=os.environ.get("STITCH_HARU_TOKEN", ""))
    p.add_argument("--port", type=int, default=0)
    p.add_argument("--parent", type=int, default=0)
    a = p.parse_args()
    PARENT = a.parent
    if not a.token:
        say("error", {"message": "no token"})
        sys.exit(2)
    prefetch(os.path.join(a.model, "model.safetensors"))
    # Stitch going away while it loads ends it too (not only once it serves).
    if PARENT:
        watch_parent(PARENT)
    try:
        worker = Worker(a.model, a.token)
    except Exception as err:
        traceback.print_exc()
        say("error", {"message": f"Haru didn't load: {err}"})
        sys.exit(1)
    asyncio.run(serve(worker, a.port))


if __name__ == "__main__":
    main()
