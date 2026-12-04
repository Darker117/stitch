"""Stitch music tools: stem separation, audio -> MIDI and singing voice conversion, one job per process.

Runs inside the Stitch voice engine's Python env (src/main/services/music/tools.ts installs the packages on
demand: audio-separator for stems, basic-pitch with ONNX Runtime for MIDI, Seed-VC's dependencies for voices).
Progress goes to stdout as `@@music {json}` lines; everything else (library logs) to stderr.

  python music_tools.py stems --input song.wav --out DIR --split 2|4|6|full --models DIR
  python music_tools.py midi  --input stem.wav --out song.mid [--bpm 120]
  python music_tools.py voice --source vocals.wav --target voice.wav --out sung.wav --work DIR --repo SEEDVC --home DIR [--semitones auto|N]
  python music_tools.py voice-fetch --home DIR
  python music_tools.py check [stems|midi|voice]

Singing voice conversion runs Seed-VC (https://github.com/Plachtaa/seed-vc, GPL-3.0), which Stitch downloads
on demand into the env (never bundled) and runs unmodified: its own inference.py, started from here with a few
compatibility shims (no descript-audio-codec, torchaudio.save through soundfile).
"""

import argparse
import json
import os
import sys
import time
import traceback

# Separation models (audio-separator file names) and how much of a run each stage takes.
VOCALS_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"  # BS-Roformer (viperx 1297): vocals / instrumental
DEMUCS_4 = "htdemucs_ft.yaml"  # Demucs v4 fine-tuned bag (4 models): drums / bass / other / vocals
DEMUCS_6 = "htdemucs_6s.yaml"  # Demucs v4 6 sources: + guitar / piano
KARAOKE_MODEL = "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt"  # lead vocal / backing vocals

# Seed-VC's 44.1 kHz f0-conditioned singing model (what its inference.py loads for --f0-condition) and Whisper's files.
SEEDVC_DIT = "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth"
SEEDVC_CONFIG = "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml"
WHISPER_FILES = ["config.json", "model.safetensors", "preprocessor_config.json", "generation_config.json", "tokenizer.json",
                 "tokenizer_config.json", "vocab.json", "merges.txt", "normalizer.json", "added_tokens.json", "special_tokens_map.json"]
# Seconds of the target voice used as the prompt. Seed-VC's 30 s context holds prompt + source, so a shorter prompt
# converts the song in longer (fewer) windows.
REF_SECONDS = 18

OUT = sys.stdout


def emit(**kw):
    OUT.write("@@music " + json.dumps(kw) + "\n")
    OUT.flush()


def log(msg):
    sys.stderr.write(str(msg) + "\n")
    sys.stderr.flush()


# ─── Progress ────────────────────────────────────────────────────────────────


class Progress:
    """Overall 0..1 across weighted stages; each stage expects some number of tqdm bars."""

    def __init__(self, stages):
        self.stages = stages  # [(key, label, weight, bars)]
        self.total = sum(s[2] for s in stages) or 1.0
        self.index = -1
        self.done_weight = 0.0
        self.bars_done = 0
        self.last = 0.0
        self.last_emit = 0.0

    def start(self, key):
        for i, s in enumerate(self.stages):
            if s[0] == key:
                if self.index >= 0:
                    self.done_weight += self.stages[self.index][2]
                self.index = i
                self.bars_done = 0
                emit(progress=round(self.done_weight / self.total, 4), activity=s[1])
                return

    def stage_fraction(self, frac):
        if self.index < 0:
            return
        s = self.stages[self.index]
        within = min(0.999, (self.bars_done + max(0.0, min(1.0, frac))) / max(1, s[3]))
        p = min(0.995, (self.done_weight + s[2] * within) / self.total)
        now = time.time()
        if p > self.last and (now - self.last_emit > 0.25 or p - self.last > 0.02):
            self.last = p
            self.last_emit = now
            emit(progress=round(p, 4))

    def bar_finished(self):
        self.bars_done += 1


PROGRESS = None
DOWNLOAD_LABEL = [""]
# voice-fetch: the download bars are the work, so they move the progress too.
COUNT_DOWNLOADS = [False]


def install_tqdm_hook():
    """Route every tqdm bar (separation chunks, model downloads) into our progress lines."""
    import tqdm as tqdm_mod

    base = tqdm_mod.tqdm
    devnull = open(os.devnull, "w")

    class Hook(base):
        def __init__(self, *args, **kwargs):
            kwargs["file"] = devnull
            kwargs.pop("disable", None)
            super().__init__(*args, **kwargs)
            self._download = str(kwargs.get("unit", "")).lower() in ("ib", "b") or bool(kwargs.get("unit_scale"))
            self._last_dl = 0.0

        def _report(self, n):
            total = self.total or 0
            if self._download:
                now = time.time()
                if total and now - self._last_dl > 0.5:
                    self._last_dl = now
                    emit(activity="Downloading %s (%d / %d MB)" % (DOWNLOAD_LABEL[0] or "model", n // 1048576, total // 1048576))
                    if COUNT_DOWNLOADS[0] and PROGRESS is not None:
                        PROGRESS.stage_fraction(n / total)
                return
            if PROGRESS is not None and total:
                PROGRESS.stage_fraction(n / total)

        def __iter__(self):
            it = self.iterable
            total = self.total
            if total is None:
                try:
                    total = len(it)
                except Exception:
                    total = None
            i = 0
            for x in it:
                if total:
                    self._report_frac(i, total)
                yield x
                i += 1
            self.n = i
            self.close()

        def _report_frac(self, i, total):
            if not self._download and PROGRESS is not None:
                PROGRESS.stage_fraction(i / total)

        def update(self, n=1):
            r = super().update(n)
            self._report(self.n)
            return r

        def close(self):
            if not getattr(self, "_closed_once", False):
                self._closed_once = True
                if not self._download and PROGRESS is not None:
                    PROGRESS.bar_finished()
            try:
                super().close()
            except Exception:
                pass

    tqdm_mod.tqdm = Hook
    try:
        import tqdm.auto as tqdm_auto

        tqdm_auto.tqdm = Hook
    except Exception:
        pass


def amd_card(torch):
    """On an AMD card (PyTorch on ROCm): PyTorch's own convolutions instead of MIOpen's, which searches for a kernel on
    every new shape and is the part of ROCm with the most gaps (the voice server does the same)."""
    if getattr(torch.version, "hip", None) and torch.cuda.is_available():
        torch.backends.cudnn.enabled = False


# ─── Stems ───────────────────────────────────────────────────────────────────


def run_stems(args):
    global PROGRESS
    install_tqdm_hook()
    import logging

    import numpy as np
    import soundfile as sf
    import torch

    cuda = torch.cuda.is_available()
    amd_card(torch)
    shifts = 2 if cuda else 1
    split = args.split
    stages = [("vocals", "Separating vocals", 1.0, 1)]
    if split in ("4", "6", "full"):
        if split == "4":
            stages.append(("demucs", "Separating drums, bass and other", 1.6, 4 * shifts))
        else:
            stages.append(("demucs", "Separating drums, bass, guitar and piano", 0.8, shifts))
    if split == "full":
        stages.append(("karaoke", "Splitting lead and backing vocals", 0.6, 1))
    stages.append(("write", "Saving stems", 0.15, 1))
    PROGRESS = Progress(stages)

    from audio_separator.separator import Separator

    # It shells out to `ffmpeg -version` on every start (transient 0xC0000142 spawn failures on busy machines);
    # nothing here needs ffmpeg: input is WAV and stems are written with soundfile.
    Separator.check_ffmpeg_installed = lambda self: None

    work = args.out
    os.makedirs(work, exist_ok=True)
    device = torch.cuda.get_device_name(0) if cuda else "CPU"
    emit(activity="Loading the separation model", device=device)

    def separator():
        return Separator(
            log_level=logging.WARNING,
            model_file_dir=args.models,
            output_dir=work,
            output_format="WAV",
            normalization_threshold=1.0,
            use_soundfile=True,
            use_autocast=cuda,
            demucs_params={"segment_size": "Default", "shifts": shifts, "overlap": 0.25, "segments_enabled": True},
        )

    def separate(model, source, names, label):
        DOWNLOAD_LABEL[0] = label
        sep = separator()
        sep.load_model(model_filename=model)
        files = sep.separate(source, custom_output_names=names)
        out = {}
        for f in files:
            p = f if os.path.isabs(f) else os.path.join(work, f)
            base = os.path.splitext(os.path.basename(p))[0]
            out[base] = p
        del sep
        if cuda:
            torch.cuda.empty_cache()
        return out

    PROGRESS.start("vocals")
    first = separate(VOCALS_MODEL, args.input, {"Vocals": "vocals", "Instrumental": "instrumental"}, "vocal model")
    vocals, inst = first.get("vocals"), first.get("instrumental")
    if not vocals or not inst:
        raise RuntimeError("The vocal model wrote no stems")

    parts = {}
    if split == "2":
        parts = {"Vocals": vocals, "Instrumental": inst}
    else:
        PROGRESS.start("demucs")
        names = {"Vocals": "d_vocals", "Drums": "drums", "Bass": "bass", "Other": "other", "Guitar": "guitar", "Piano": "piano"}
        dem = separate(DEMUCS_4 if split == "4" else DEMUCS_6, inst, names, "Demucs")
        parts = {"Vocals": vocals, "Drums": dem.get("drums"), "Bass": dem.get("bass")}
        if split != "4":
            parts["Guitar"] = dem.get("guitar")
            parts["Piano"] = dem.get("piano")
        parts["Other"] = [dem.get("other"), dem.get("d_vocals")]  # what Demucs still heard as voice belongs to the rest
        if split == "full":
            PROGRESS.start("karaoke")
            kar = separate(KARAOKE_MODEL, vocals, {"Vocals": "lead", "Instrumental": "backing"}, "karaoke model")
            if kar.get("lead") and kar.get("backing"):
                parts["Vocals"] = kar["lead"]
                parts["Backing vocals"] = kar["backing"]

    PROGRESS.start("write")
    stems = []
    order = ["Vocals", "Backing vocals", "Drums", "Bass", "Guitar", "Piano", "Other", "Instrumental"]
    for label in order:
        src = parts.get(label)
        if not src:
            continue
        srcs = [s for s in (src if isinstance(src, list) else [src]) if s and os.path.exists(s)]
        if not srcs:
            continue
        data, sr = sf.read(srcs[0], dtype="float32", always_2d=True)
        for extra in srcs[1:]:
            more, _ = sf.read(extra, dtype="float32", always_2d=True)
            n = min(len(data), len(more))
            data = data[:n] + more[:n]
        peak = float(np.max(np.abs(data))) if len(data) else 0.0
        if peak > 1.0:
            data = data / peak
        dest = os.path.join(work, "stem-%s.flac" % label.lower().replace(" ", "-"))
        sf.write(dest, data, sr, subtype="PCM_16", format="FLAC")
        stems.append({"label": label, "path": dest, "peak": round(peak, 4)})
    emit(progress=1.0, done=True, stems=stems, device=device)


# ─── MIDI ────────────────────────────────────────────────────────────────────


def run_midi(args):
    import logging

    logging.getLogger().setLevel(logging.ERROR)
    emit(progress=0.0, activity="Loading the transcription model")
    import librosa
    import numpy as np
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch import constants as C
    from basic_pitch.inference import Model, predict

    duration = float(librosa.get_duration(path=args.input))
    bpm = args.bpm
    if not bpm:
        emit(progress=0.02, activity="Finding the tempo")
        try:
            y, sr = librosa.load(args.input, sr=22050, mono=True, duration=min(duration, 240))
            tempo, _ = librosa.beat.beat_track(y=y, sr=sr)
            bpm = float(np.atleast_1d(tempo)[0])
        except Exception as e:  # noqa: BLE001
            log("tempo estimate failed: %s" % e)
            bpm = 0
        if not bpm or not (40 <= bpm <= 240):
            bpm = 120.0
    bpm = round(float(bpm), 2)

    model = Model(ICASSP_2022_MODEL_PATH)
    overlap = 30 * C.FFT_HOP
    hop = C.AUDIO_N_SAMPLES - overlap
    windows = max(1, int(np.ceil((duration * C.AUDIO_SAMPLE_RATE + overlap / 2) / hop)))
    calls = [0]
    inner = model.predict

    def counted(x):
        calls[0] += 1
        if calls[0] % 2 == 0 or calls[0] == windows:
            emit(progress=round(0.05 + 0.85 * min(1.0, calls[0] / windows), 4))
        return inner(x)

    model.predict = counted
    emit(activity="Transcribing notes")
    _, midi, notes = predict(args.input, model, midi_tempo=bpm)
    emit(progress=0.95, activity="Writing MIDI")
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    midi.write(args.out)
    emit(progress=1.0, done=True, midiPath=os.path.abspath(args.out), notes=len(notes), bpm=bpm, duration=round(duration, 3))


# ─── Singing voice conversion (Seed-VC) ──────────────────────────────────────


def median_f0(y, sr):
    """Median pitch (Hz) of the voiced, reasonably loud frames, or None."""
    import librosa
    import numpy as np

    y16 = librosa.resample(y, orig_sr=sr, target_sr=16000)
    f0 = librosa.yin(y16, fmin=60, fmax=1100, sr=16000, frame_length=1024, hop_length=160)
    rms = librosa.feature.rms(y=y16, frame_length=1024, hop_length=160)[0]
    n = min(len(f0), len(rms))
    f0, rms = f0[:n], rms[:n]
    loud = rms > max(1e-4, 0.12 * float(np.percentile(rms, 95)))
    voiced = f0[loud & (f0 > 62) & (f0 < 1050)]
    return float(np.median(voiced)) if len(voiced) >= 20 else None


def seedvc_shims():
    """Let Seed-VC's unmodified inference.py run in this env."""
    import importlib.util
    import types

    import soundfile as sf
    import torch
    import torchaudio

    # length_regulator.py imports descript-audio-codec's VectorQuantize, which this model never builds; dac itself
    # would pull audiotools and a pile of pinned packages, so a placeholder stands in when it isn't installed.
    if importlib.util.find_spec("dac") is None:
        dac = types.ModuleType("dac")
        dac.__path__ = []
        dac_nn = types.ModuleType("dac.nn")
        dac_nn.__path__ = []
        quantize = types.ModuleType("dac.nn.quantize")

        class VectorQuantize(torch.nn.Module):
            def __init__(self, *a, **k):
                raise RuntimeError("vector quantization (descript-audio-codec) is not available")

        quantize.VectorQuantize = VectorQuantize
        dac.nn = dac_nn
        dac_nn.quantize = quantize
        sys.modules.update({"dac": dac, "dac.nn": dac_nn, "dac.nn.quantize": quantize})

    # torchaudio >= 2.9 saves through TorchCodec (+ FFmpeg DLLs); soundfile writes the WAV instead.
    def save(path, wav, sample_rate, *a, **k):
        data = wav.detach().cpu().float().numpy()
        sf.write(path, data.T if data.ndim == 2 else data, int(sample_rate), subtype="FLOAT")

    torchaudio.save = save

    # torch >= 2.6 loads weights_only by default; the pinned Hugging Face checkpoints may carry plain objects.
    base_load = torch.load

    def load(*a, **k):
        try:
            return base_load(*a, **k)
        except Exception as e:  # noqa: BLE001
            if "weights_only" in str(e) and "weights_only" not in k:
                return base_load(*a, weights_only=False, **k)
            raise

    torch.load = load


def run_voice(args):
    global PROGRESS
    install_tqdm_hook()
    os.environ.setdefault("MPLBACKEND", "Agg")
    import glob
    import runpy
    import shutil

    import librosa
    import numpy as np
    import soundfile as sf
    import torch

    cuda = torch.cuda.is_available()
    amd_card(torch)
    emit(progress=0.0, activity="Listening to both voices", device=torch.cuda.get_device_name(0) if cuda else "CPU")
    sr = 44100
    src, _ = librosa.load(args.source, sr=sr, mono=True)
    ref, _ = librosa.load(args.target, sr=sr, mono=True)
    # The prompt: the target's voiced parts (silence dropped), up to REF_SECONDS.
    parts = librosa.effects.split(ref, top_db=35)
    voiced = np.concatenate([ref[a:b] for a, b in parts]) if len(parts) else ref
    ref = voiced[: int(REF_SECONDS * sr)]
    if len(ref) < sr:
        raise RuntimeError("The voice sample has less than a second of voice in it")
    if float(np.max(np.abs(src))) < 1e-3:
        raise RuntimeError("The song's vocal track is silent, so there is nothing to sing in the new voice")

    src_f0 = median_f0(src, sr)
    ref_f0 = median_f0(ref, sr)
    if args.semitones in (None, "", "auto"):
        # Whole octaves only: the melody moves into the voice's range and stays in the song's key.
        shift = 0
        if src_f0 and ref_f0:
            shift = int(12 * round(np.log2(ref_f0 / src_f0)))
            shift = max(-24, min(24, shift))
    else:
        shift = int(round(float(args.semitones)))
    emit(progress=0.03, shift=shift, sourceF0=src_f0, targetF0=ref_f0)

    work = args.work
    os.makedirs(work, exist_ok=True)
    ref_path = os.path.join(work, "voice-prompt.wav")
    sf.write(ref_path, ref, sr, subtype="FLOAT")
    out_dir = os.path.join(work, "vc")
    shutil.rmtree(out_dir, ignore_errors=True)
    os.makedirs(out_dir, exist_ok=True)

    # Progress: Seed-VC converts the source in windows of (30 s - prompt), each a bar of diffusion steps.
    hop = 512
    window = sr // hop * 30 - (len(ref) // hop + 1) - 16
    chunks = max(1, int(np.ceil((len(src) // hop + 1) / max(1, window))))
    PROGRESS = Progress([("vc", "Singing it in the new voice", 1.0, chunks)])
    PROGRESS.start("vc")

    seedvc_shims()
    repo = os.path.abspath(args.repo)
    os.chdir(os.path.abspath(args.home))  # its checkpoints live in ./checkpoints
    sys.path.insert(0, repo)
    sys.argv = [
        os.path.join(repo, "inference.py"),
        "--source", os.path.abspath(args.source),
        "--target", ref_path,
        "--output", out_dir,
        "--diffusion-steps", str(args.steps),
        "--length-adjust", "1.0",
        "--inference-cfg-rate", str(args.cfg),
        "--f0-condition", "True",
        "--auto-f0-adjust", "False",
        "--semi-tone-shift", str(shift),
        "--fp16", "True" if cuda else "False",
    ]
    started = time.time()
    runpy.run_path(os.path.join(repo, "inference.py"), run_name="__main__")
    made = sorted(glob.glob(os.path.join(out_dir, "vc_*.wav")), key=os.path.getmtime)
    if not made:
        raise RuntimeError("Seed-VC wrote no audio")
    shutil.move(made[-1], args.out)
    emit(progress=1.0, done=True, path=os.path.abspath(args.out), shift=shift, sourceF0=src_f0, targetF0=ref_f0,
         seconds=round(time.time() - started, 1), chunks=chunks)


def run_voice_fetch(args):
    """Download everything Seed-VC's singing model loads, into <home>/checkpoints (its own cache layout)."""
    global PROGRESS
    install_tqdm_hook()
    COUNT_DOWNLOADS[0] = True
    from huggingface_hub import hf_hub_download

    home = os.path.abspath(args.home)
    ck = os.path.join(home, "checkpoints")
    hub = os.path.join(ck, "hf_cache")  # where its inference.py points HF_HUB_CACHE (transformers, BigVGAN)
    os.makedirs(hub, exist_ok=True)

    # One file at a time: snapshot_download's parallel workers race huggingface_hub's symlink probe on Windows
    # without symlink rights (WinError 1314); sequential downloads fall back to copies cleanly.
    def files(repo, names, cache):
        return lambda: [hf_hub_download(repo, n, cache_dir=cache) for n in names][0]

    items = [
        ("Seed-VC singing model", 783, lambda: hf_hub_download("Plachta/Seed-VC", SEEDVC_DIT, cache_dir=ck)),
        ("Seed-VC config", 1, lambda: hf_hub_download("Plachta/Seed-VC", SEEDVC_CONFIG, cache_dir=ck)),
        ("RMVPE pitch model", 173, lambda: hf_hub_download("lj1995/VoiceConversionWebUI", "rmvpe.pt", cache_dir=ck)),
        ("CAM++ speaker model", 27, lambda: hf_hub_download("funasr/campplus", "campplus_cn_common.bin", cache_dir=ck)),
        ("BigVGAN vocoder", 467, files("nvidia/bigvgan_v2_44khz_128band_512x", ["config.json", "bigvgan_generator.pt"], hub)),
        ("Whisper small", 927, files("openai/whisper-small", WHISPER_FILES, hub)),
    ]
    PROGRESS = Progress([(name, "Downloading " + name, float(mb), 1) for name, mb, _ in items])
    got = {}
    for name, _, fetch in items:
        PROGRESS.start(name)
        DOWNLOAD_LABEL[0] = name
        got[name] = fetch()
    with open(os.path.join(home, "weights.json"), "w", encoding="utf-8") as f:
        json.dump({"dit": SEEDVC_DIT, "files": got, "at": time.time()}, f, indent=1)
    emit(progress=1.0, done=True, files=got)


# ─── Check ───────────────────────────────────────────────────────────────────


def run_check(args):
    import importlib
    import importlib.metadata as md

    out = {}
    tools = [args.tool] if args.tool else ["stems", "midi", "voice"]
    mods = {"stems": ("audio_separator.separator", "audio-separator"), "midi": ("basic_pitch.inference", "basic-pitch"), "voice": ("transformers", "transformers")}
    for t in tools:
        mod, dist = mods[t]
        try:
            importlib.import_module(mod)
            out[t] = {"ok": True, "version": md.version(dist)}
        except Exception as e:  # noqa: BLE001
            out[t] = {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}
    try:
        import torch

        out["torch"] = torch.__version__
        out["cuda"] = torch.cuda.is_available()
        if torch.cuda.is_available():
            out["device"] = torch.cuda.get_device_name(0)
    except Exception as e:  # noqa: BLE001
        out["torch"] = "missing (%s)" % e
    emit(done=True, check=out)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("stems")
    s.add_argument("--input", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--split", default="4", choices=["2", "4", "6", "full"])
    s.add_argument("--models", required=True)
    m = sub.add_parser("midi")
    m.add_argument("--input", required=True)
    m.add_argument("--out", required=True)
    m.add_argument("--bpm", type=float, default=0)
    v = sub.add_parser("voice")
    v.add_argument("--source", required=True)
    v.add_argument("--target", required=True)
    v.add_argument("--out", required=True)
    v.add_argument("--work", required=True)
    v.add_argument("--repo", required=True)
    v.add_argument("--home", required=True)
    v.add_argument("--semitones", default="auto")
    v.add_argument("--steps", type=int, default=40)
    v.add_argument("--cfg", type=float, default=0.7)
    vf = sub.add_parser("voice-fetch")
    vf.add_argument("--home", required=True)
    c = sub.add_parser("check")
    c.add_argument("tool", nargs="?", choices=["stems", "midi", "voice"])
    args = p.parse_args()
    try:
        {"stems": run_stems, "midi": run_midi, "voice": run_voice, "voice-fetch": run_voice_fetch, "check": run_check}[args.cmd](args)
    except KeyboardInterrupt:
        emit(error="canceled")
        sys.exit(130)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        emit(error="%s: %s" % (type(e).__name__, e))
        sys.exit(1)


if __name__ == "__main__":
    main()
