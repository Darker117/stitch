# Stitch — split one clip's sampling across every GPU in this ComfyUI process.
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# Sequence parallel without NCCL: each DiT block runs on every GPU for that GPU's share of the packed sequence rows
# (text, references, audio, video). Everything in a block is per row except attention, so before attention each GPU
# hands its keys and values to the others (a plain device-to-device copy on side streams — no torch.distributed,
# which Windows builds of PyTorch don't ship with NCCL). Results match a single GPU up to rounding.
#
# Shares are balanced as it runs: a quick probe of each GPU and the links between them gives the first split, and each
# step's measured block times (compute, not waiting) set the next one — including giving a GPU nothing when it would
# only slow the others down (a much slower card, or a narrow PCIe slot). Model copies on the other GPUs come from
# ComfyUI's own multi-GPU clones, so LoRAs, dynamic VRAM and offloading work there the same way.
#
# Supports the MiniMax H3 DiT (FastH3, H3 ref2va / fl2va); other models pass through unchanged.

import contextlib
import json
import logging
import math
import os
import queue
import threading
import time

import torch

import comfy.cli_args
import comfy.model_management as mm
import comfy.model_prefetch
import comfy.multigpu
import comfy.patcher_extension

try:
    from comfy.ldm.modules.attention import AttentionTensorContainer
except ImportError:  # older ComfyUI: attention takes plain tensors
    AttentionTensorContainer = None



log = logging.getLogger("stitch_split")

MIN_ROWS = 4096  # below this the copies cost more than a second GPU saves
WAIT_S = 600.0  # longest a GPU waits for another's keys and values before giving up
LAST = {}  # the last run's numbers, for GET /stitch/split


# ─── one thread per extra GPU ────────────────────────────────────────────────

class _Worker:
    def __init__(self, device):
        self.device = device
        self.jobs = queue.Queue()
        threading.Thread(target=self._loop, daemon=True, name=f"stitch-split-{device}").start()

    def _loop(self):
        mm.set_torch_device(self.device)
        while True:
            fn, box, done, inference, grad = self.jobs.get()
            try:
                # inference mode is per thread: run as the caller does (ComfyUI samples in it; H3's fused in-place
                # RoPE refuses to run outside it)
                with torch.inference_mode(inference), torch.set_grad_enabled(grad):
                    box["result"] = fn()
            except BaseException as e:  # handed to the waiting thread
                box["error"] = e
            finally:
                done.set()

    def submit(self, fn):
        box, done = {}, threading.Event()
        self.jobs.put((fn, box, done, torch.is_inference_mode_enabled(), torch.is_grad_enabled()))
        return box, done


_WORKERS = {}
_WORKERS_LOCK = threading.Lock()


def _worker(device):
    with _WORKERS_LOCK:
        w = _WORKERS.get(device)
        if w is None:
            w = _WORKERS[device] = _Worker(device)
        return w


def _join(box, done, abort):
    while not done.wait(0.5):
        if abort.is_set():
            break
    done.wait()
    if "error" in box:
        raise box["error"]
    return box.get("result")


# ─── copies between GPUs ─────────────────────────────────────────────────────
# GeForce cards can't reach each other (no peer access), and ComfyUI's dynamic VRAM lives in virtual memory the driver
# won't copy GPU to GPU anyway ("unable to access operand"): every copy goes GPU → pinned RAM → GPU, in pieces so the
# two halves overlap. And ComfyUI's model compiler records each step's allocations on the thread that runs the model —
# anything else allocating there (memory on another GPU, on a side stream) aborts the process. So the model's own GPU
# only allocates what a block normally would, on its compute stream; every other GPU allocates from its own thread, and
# RAM is pinned once, from a worker thread.

CHUNK = 32 * 2**20  # bytes per piece of a copy

_STREAMS = {}


def _comm_stream(device):
    s = _STREAMS.get(device)
    if s is None:
        s = _STREAMS[device] = torch.cuda.Stream(device=device)
    return s


def _send(t, host, ready):
    """`t` (contiguous) → pinned `host`, in pieces on its GPU's side stream once `ready` (an event on its compute
    stream) has passed. Returns [(start, stop, event)] per piece."""
    s = _comm_stream(t.device)
    flat = t.reshape(-1)
    n = flat.numel()
    step = max(1, CHUNK // flat.element_size())
    pieces = []
    with torch.cuda.stream(s):
        s.wait_event(ready)
        for i in range(0, n, step):
            j = min(n, i + step)
            host[i:j].copy_(flat[i:j], non_blocking=True)
            ev = torch.cuda.Event()
            ev.record(s)
            pieces.append((i, j, ev))
    return pieces


def _receive(pieces, host, dst):
    """Pinned `host` → `dst` (contiguous, on a GPU), on that GPU's compute stream (from the thread that owns it), each
    piece once it has reached RAM."""
    flat = dst.reshape(-1)
    cur = torch.cuda.current_stream(dst.device)
    for i, j, ev in pieces:
        cur.wait_event(ev)
        flat[i:j].copy_(host[i:j], non_blocking=True)


class _FallBack(Exception):
    """A GPU ran out of memory for the shared keys and values: this step goes on on the model's own GPU."""


def _is_oom(e):
    text = str(e).lower()
    # dynamic VRAM says it this way when it can't stream a layer's weights in
    return isinstance(e, torch.OutOfMemoryError) or "out of memory" in text or "read_file_slice failed" in text


def _paused():
    """Keep work on the model's own GPU out of ComfyUI's model compiler while it records a step's allocations (it
    replays them next step; anything it didn't expect — other GPUs' memory, side streams, sizes that change with the
    split — aborts the process). ComfyUI's own kernels step out the same way."""
    pause = getattr(comfy.model_prefetch, "pause_malloc_graph", None)
    return pause() if pause is not None else contextlib.nullcontext()


class _Staging:
    """Pinned RAM per pair of GPUs, kept between blocks and steps."""

    def __init__(self):
        self.bufs = {}

    def need(self, key, numel, dtype):
        have = self.bufs.get(key)
        return have is None or have.numel() < numel or have.dtype != dtype

    def get(self, key):
        return self.bufs[key]

    def make(self, wants):
        for key, numel, dtype in wants:
            if self.need(key, numel, dtype):
                self.bufs[key] = torch.empty(int(numel * 1.1) + 1, dtype=dtype, pin_memory=True)


# ─── the K/V exchange inside attention ───────────────────────────────────────

class _Exchange:
    """One block's keys and values, passed between the GPUs that share it. Each GPU holds every row's keys and values in
    one buffer ([K/V, rows, heads, dim]): it writes its own rows, sends them from there through RAM, and the others'
    rows arrive straight into the rest — nothing else is allocated for the swap."""

    def __init__(self, run):
        self.run = run
        n = len(run.split.devices)
        self.posts = {}
        self.flags = [threading.Event() for _ in range(n)]
        self.keep = [None] * n  # each GPU's buffer, alive until the block ends — the copies read it
        self.posted = [None] * n  # per GPU: timing events on its compute stream — own keys out / the others' in
        self.arrived = [None] * n

    def share(self, r, k, v):
        # k, v: [1, heads, rows, head_dim] views of this GPU's rows → the same for every row, in sequence order
        run = self.run
        dev = run.split.devices[r]
        cur = torch.cuda.current_stream(dev)
        with _paused():
            return self._share(r, k, v, run, dev, cur)

    def _share(self, r, k, v, run, dev, cur):
        a, b = run.bounds[r]
        try:
            full = run.kvbuf.get(r)
            if full is None or full.dtype != k.dtype or tuple(full.shape) != (2, run.seq, k.shape[1], k.shape[3]):
                full = torch.empty((2, run.seq, k.shape[1], k.shape[3]), dtype=k.dtype, device=dev)
        except Exception as e:
            if not _is_oom(e):
                raise
            # before this block changed any row: the step can go on on one GPU (`_Run.block`)
            run.fallback = f"{dev} ran out of memory for {run.seq} rows' keys and values"
            run.abort.set()
            raise _FallBack(run.fallback) from e
        self.keep[r] = full
        full[0, a:b].copy_(k[0].transpose(0, 1))
        full[1, a:b].copy_(v[0].transpose(0, 1))
        ready = torch.cuda.Event()
        ready.record(cur)
        n = (b - a) * k.shape[1] * k.shape[3]
        for j in run.ranks:
            if j != r:
                host = run.split.staging.get((r, j))
                self.posts[(r, j)] = (_send(full[0, a:b], host[:n], ready), _send(full[1, a:b], host[n:2 * n], ready))
        self.flags[r].set()
        self.posted[r] = torch.cuda.Event(enable_timing=True)
        self.posted[r].record(cur)
        for j in run.ranks:
            if j == r:
                continue
            deadline = time.perf_counter() + WAIT_S
            while not self.flags[j].wait(0.25):
                if run.abort.is_set():
                    raise RuntimeError("Another GPU stopped while splitting this render")
                if time.perf_counter() > deadline:
                    raise RuntimeError("Gave up waiting for another GPU's share of this render")
            ja, jb = run.bounds[j]
            m = (jb - ja) * k.shape[1] * k.shape[3]
            host = run.split.staging.get((j, r))
            pk, pv = self.posts[(j, r)]
            _receive(pk, host[:m], full[0, ja:jb])
            _receive(pv, host[m:2 * m], full[1, ja:jb])
        self.arrived[r] = torch.cuda.Event(enable_timing=True)
        self.arrived[r].record(cur)
        # [rows, heads, dim] → [1, heads, rows, dim], the layout (and strides) the model hands attention itself
        return full[0].transpose(0, 1).unsqueeze(0), full[1].transpose(0, 1).unsqueeze(0)


def _attention_override(prev, exchange, r):
    """An optimized_attention_override that swaps keys / values first, then runs the attention it replaces (the
    model's chosen backend — e.g. Comfy Kitchen INT8 — or ComfyUI's default)."""

    def call(func, q, k, v, *args, **kwargs):
        k, v = exchange.share(r, k, v)
        if prev is not None:
            return prev(func, q, k, v, *args, **kwargs)
        return func(q, k, v, *args, **kwargs)

    container = getattr(prev, "container_function", None) if prev is not None else None
    if container is not None and AttentionTensorContainer is not None:
        def container_function(qc, kc, vc, *args, **kwargs):
            k, v = exchange.share(r, kc.take(), vc.take())
            return container(qc, AttentionTensorContainer(k), AttentionTensorContainer(v), *args, **kwargs)

        call.container_function = container_function
    return call


# ─── how to split ────────────────────────────────────────────────────────────

_PROBE = {}


def _probe(devices):
    """Rough speed of each GPU (matmul and attention, bf16) and of copies between them: the first guess. Runs on the
    GPUs' own threads."""
    key = tuple(str(d) for d in devices)
    if key in _PROBE:
        return _PROBE[key]

    def speed(dev):
        a = torch.randn(2048, 5376, device=dev, dtype=torch.bfloat16)
        w = torch.randn(14336, 5376, device=dev, dtype=torch.bfloat16)
        q = torch.randn(1, 56, 2048, 128, device=dev, dtype=torch.bfloat16)
        k = torch.randn(1, 56, 8192, 128, device=dev, dtype=torch.bfloat16)
        out = {}

        def timed(fn, warm=0.5, least=0.3):
            # an idle GPU runs at low clocks for a while: warm it up, then time enough runs to matter
            t0 = time.perf_counter()
            while time.perf_counter() - t0 < warm:
                fn()
                torch.cuda.synchronize(dev)
            n, t = 0, time.perf_counter()
            while n < 3 or time.perf_counter() - t < least:
                fn()
                n += 1
                torch.cuda.synchronize(dev)
            return (time.perf_counter() - t) / n

        for name, fn, flops in (("lin", lambda: a @ w.T, 2 * 2048 * 5376 * 14336),
                                ("attn", lambda: torch.nn.functional.scaled_dot_product_attention(q, k, k), 4 * 2048 * 8192 * 56 * 128)):
            out[name] = flops / max(timed(fn), 1e-9)
        host = torch.empty(16 * 2**20, dtype=torch.bfloat16, pin_memory=True)
        t = torch.empty(16 * 2**20, dtype=torch.bfloat16, device=dev)
        for name, fn in (("up", lambda: host.copy_(t, non_blocking=True)), ("down", lambda: t.copy_(host, non_blocking=True))):
            out[name] = t.numel() * 2 / max(timed(fn, warm=0.1, least=0.15), 1e-9)
        return out

    speeds = []
    for d in devices:
        box, done = _worker(d).submit(lambda d=d: speed(d))
        speeds.append(_join(box, done, threading.Event()))
    # a copy from i to j: i → RAM, then RAM → j, the pieces overlapping — the slower half sets the pace
    bw = {(i, j): min(speeds[i]["up"], speeds[j]["down"]) for i in range(len(devices)) for j in range(len(devices)) if i != j}
    _PROBE[key] = (speeds, bw)
    log.info("Stitch split: probe %s; links %s", ", ".join(f"{d}: {s['lin'] / 1e12:.0f}/{s['attn'] / 1e12:.0f} TFLOPS" for d, s in zip(devices, speeds)),
             ", ".join(f"{i}→{j} {v / 1e9:.1f} GB/s" for (i, j), v in bw.items()))
    return _PROBE[key]


class _Dims:
    """A block's widths, read off the model: hidden, attention heads and their size, MLP."""

    def __init__(self, block):
        self.hid = block.norm1.weight.shape[0]
        self.heads = block.attn.heads
        self.head_dim = block.attn.head_dim
        self.inner = self.heads * self.head_dim
        self.ffn = block.mlp.fc2.weight.shape[1]

    def row_cost(self, seq, speed):
        """Seconds per row on a GPU of `speed` (the probe's FLOPS) — qkv, out, the gated MLP, and attention over all rows."""
        lin = 2 * (self.hid * 3 * self.inner + self.inner * self.hid + self.hid * 2 * self.ffn + self.ffn * self.hid)
        return lin / speed["lin"] + 4 * seq * self.inner / speed["attn"]


def _plan(seq, cost, bw, kv_bytes, h_bytes, n_blocks, members):
    """Rows per GPU (index 0 = the model's own) for `members`, and the block time that predicts. `cost[r]` = seconds per
    row on GPU r, `bw[(i, j)]` = bytes/s from i to j; with several GPUs each one waits for every other's keys and
    values each block (`kv_bytes` a row), and the others' rows of the hidden state go out and back once a step."""
    n = len(cost)
    inv = sum(1.0 / cost[r] for r in members)
    rows = {r: seq * (1.0 / cost[r]) / inv for r in members}
    t = max(rows[r] * cost[r] for r in members)
    if len(members) > 1:
        t += max(sum(rows[j] * kv_bytes / bw.get((j, r), 1e9) for j in members if j != r) for r in members)
    t += sum(rows[r] * h_bytes * 2 / bw.get((0, r), 1e9) for r in members if r != 0) / max(1, n_blocks)
    counts = [0] * n
    for r, v in rows.items():
        counts[r] = int(v)
    counts[max(rows, key=lambda r: rows[r])] += seq - sum(counts)
    return counts, t


def _bounds(counts):
    out, a = [], 0
    for c in counts:
        out.append((a, a + c))
        a += c
    return out


def _slice_segments(segments, a, b, to_host):
    """The block's modulation segments [(start, stop, row)] for rows a..b, renumbered from 0; per-row index tensors
    are cut (and copied to RAM for another GPU — see `_on`)."""
    out = []
    for s, e, row in segments:
        lo, hi = max(s, a), min(e, b)
        if lo >= hi:
            continue
        if torch.is_tensor(row) and row.dim() > 0:
            row = row[lo - s:hi - s]
            if to_host:
                row = row.cpu()
        out.append((lo - a, hi - a, row))
    return out


def _on(x, device):
    """Tensors (and the tensors inside segment lists) from RAM onto `device` — from that GPU's own thread."""
    if torch.is_tensor(x):
        return x.to(device)
    if isinstance(x, list):
        return [(a, b, row.to(device) if torch.is_tensor(row) else row) for a, b, row in x]
    return x


def _first_step(to):
    """Is this the sampling run's first step? (Its time includes loading weights — not a fair measurement.)"""
    sig, sched = to.get("sigmas"), to.get("sample_sigmas")
    try:
        return sig is not None and sched is not None and float(sig.flatten()[0]) >= float(sched.flatten()[0]) - 1e-6
    except Exception:
        return False


# ─── the split itself ────────────────────────────────────────────────────────

class _Run:
    """One model call (one sampling step): which GPU takes which rows, their inputs and the K/V buffers."""

    def __init__(self, split, args, n_blocks):
        self.split = split
        self.n_blocks = n_blocks
        self.abort = threading.Event()
        h = args["img"]
        to = args["transformer_options"]
        self.seq = h.shape[0]
        self.signature = (self.seq, h.shape[1])
        self.first = _first_step(to)
        pending = split.pending
        self.kvbuf = {}
        if pending is not None and pending[0] == self.seq:
            self.counts, self.config = pending[1], pending[2]
            self.kvbuf = pending[3] or {}
        else:
            self.counts, self.config = split.choose(self.seq, n_blocks, self.first)
        self.bounds = _bounds(self.counts)
        self.ranks = [r for r, c in enumerate(self.counts) if c > 0]
        self.time = [0.0] * len(split.devices)
        self.fallback = None
        self.failed_way = None
        self.started = time.perf_counter()
        with _paused():
            self._scatter(args)

    def _scatter(self, args):
        """Each GPU's rows and the step's inputs. Another GPU's go to RAM here and onto that GPU from its own thread at
        the first block (`_on`)."""
        h = args["img"]
        to = args["transformer_options"]
        d = self.split.dims
        self.inputs = {}
        for r in self.ranks:
            a, b = self.bounds[r]
            mine = r == 0
            rope = args["rope_freqs"]
            self.inputs[r] = {
                "h": h[a:b] if mine else h[a:b].cpu(),
                "t_emb": args["t_emb"] if mine else args["t_emb"].cpu(),
                "mods": _slice_segments(args["mod_segments"], a, b, not mine),
                "rope": None if rope is None else (rope[:, a:b] if mine else rope[:, a:b].cpu()),
                "on_gpu": mine,
            }
            if not mine:
                opts = dict(to)
                model = self.split.models[r]
                opts["prefetch_dynamic_vbars"] = model.current_patcher is not None and model.current_patcher.is_dynamic()
                self.inputs[r]["to"] = opts
        if len(self.ranks) > 1:
            wants = [((j, r), self.counts[j] * 2 * d.inner, h.dtype) for j in self.ranks for r in self.ranks if j != r]
            if any(self.split.staging.need(*w) for w in wants):
                # pinned from a worker thread: never from the thread whose allocations ComfyUI is recording
                other = self.split.devices[next(r for r in self.ranks if r != 0)]
                box, done = _worker(other).submit(lambda: self.split.staging.make(wants))
                _join(box, done, self.abort)
        self.queues = {r: None for r in self.ranks if r != 0}

    def block(self, i, args, original):
        devs = self.split.devices
        to = args["transformer_options"]
        exchange = _Exchange(self) if len(self.ranks) > 1 else None
        prev = to.get("optimized_attention_override")

        def opts_for(r, base):
            o = dict(base)
            o["block_index"] = i
            if exchange is not None:
                o["optimized_attention_override"] = _attention_override(prev, exchange, r)
            return o

        def run(r):
            try:
                compute(r)
            except BaseException:
                self.abort.set()
                raise

        def compute(r):
            inp = self.inputs[r]
            dev = devs[r]
            start = torch.cuda.Event(enable_timing=True)
            end = torch.cuda.Event(enable_timing=True)
            start.record(torch.cuda.current_stream(dev))
            if r == 0:
                original({"img": inp["h"], "t_emb": inp["t_emb"], "mod_segments": inp["mods"], "rope_freqs": inp["rope"],
                          "transformer_options": opts_for(r, to), "layout": args.get("layout")})
            else:
                if not inp["on_gpu"]:
                    for key in ("h", "t_emb", "mods", "rope"):
                        inp[key] = _on(inp[key], dev)
                    inp["on_gpu"] = True
                blocks = self.split.models[r].diffusion_model.blocks
                if i == 0:
                    self.queues[r] = comfy.model_prefetch.make_prefetch_queue(list(blocks), dev, inp["to"])
                if self.queues[r] is not None:
                    comfy.model_prefetch.prefetch_queue_pop(self.queues[r], dev, blocks[i], malloc_scope="block")
                blocks[i](inp["h"], inp["t_emb"], inp["mods"], inp["rope"], transformer_options=opts_for(r, inp["to"]))
                if i == self.n_blocks - 1 and self.queues[r] is not None:
                    comfy.model_prefetch.prefetch_queue_pop(self.queues[r], dev, None, malloc_scope="block")
                if i == self.n_blocks - 1:
                    inp["out"] = inp["h"].cpu()
            end.record(torch.cuda.current_stream(dev))
            end.synchronize()
            if exchange is not None and exchange.posted[r] is not None and exchange.arrived[r] is not None:
                ms = start.elapsed_time(exchange.posted[r]) + exchange.arrived[r].elapsed_time(end)
            else:
                ms = start.elapsed_time(end)
            self.time[r] += ms / 1000.0

        jobs = []
        try:
            for r in self.ranks:
                if r != 0:
                    jobs.append(_worker(devs[r]).submit(lambda r=r: run(r)))
            if 0 in self.ranks:
                run(0)
            for box, done in jobs:
                _join(box, done, self.abort)
        except BaseException as e:
            self.abort.set()
            for box, done in jobs:
                done.wait(WAIT_S)
            if self.fallback:
                # out of memory for the keys and values, before any row changed in this block: every row back on
                # the model's GPU, this block and the rest of the step there
                self._fall_back(args["img"])
                original(args)
                return
            # the GPU that failed first says why; the others only saw it stop
            for box, _ in jobs:
                err = box.get("error")
                if err is not None and not str(err).startswith("Another GPU stopped") and not isinstance(err, _FallBack):
                    raise err from e
            raise

    def _fall_back(self, h):
        log.warning("Stitch split: %s — the rest of this step runs on %s alone", self.fallback, self.split.devices[0])
        for r in self.ranks:
            if r == 0:
                continue
            inp = self.inputs[r]
            if inp.get("on_gpu") and torch.is_tensor(inp.get("h")):
                box, done = _worker(self.split.devices[r]).submit(lambda inp=inp: inp["h"].cpu())
                host = _join(box, done, threading.Event())
            else:
                host = inp["h"]
            a, b = self.bounds[r]
            with _paused():
                h[a:b].copy_(host)
        self.ranks = [0]
        self.counts = [self.seq] + [0] * (len(self.counts) - 1)

    def gather(self, h):
        with _paused():
            for r in self.ranks:
                if r != 0:
                    a, b = self.bounds[r]
                    h[a:b].copy_(self.inputs[r]["out"])
            torch.cuda.current_stream(h.device).synchronize()
        self.split.learn(self, time.perf_counter() - self.started)


# What this PC has measured, per set of GPUs and size of job: each way of running it (one GPU, or all of them together)
# → its best step time. The fastest measured wins, so splitting never stays on where it's slower than the fastest GPU
# alone. Kept across restarts (Stitch's data folder, else ComfyUI's user folder: stitch_split.json), by GPU name and PCI
# slot — this process's device numbers change with the order it was given them.
FAILED = 1e9  # seconds recorded for a way that didn't finish a step
VERSION = 1  # of this node: a newer one tries again what an older one couldn't finish


def _bucket(seq):
    """Jobs within ~25% of each other's size count as the same size."""
    return str(int(round(math.log(max(seq, 1), 1.25))))
_HISTORY = None


def _names(devices):
    out = []
    for d in devices:
        props = torch.cuda.get_device_properties(d)
        bus = getattr(props, "pci_bus_id", None)
        out.append(f"{props.name}@{bus}" if bus is not None else props.name)
    return out


def _history_file():
    # Stitch names a file in its own data folder for the ComfyUIs it runs; elsewhere ComfyUI's user folder
    if os.environ.get("STITCH_SPLIT_DATA"):
        return os.environ["STITCH_SPLIT_DATA"]
    try:
        import folder_paths
        return os.path.join(folder_paths.get_user_directory(), "stitch_split.json")
    except Exception:
        return None


def _history_all():
    global _HISTORY
    if _HISTORY is None:
        _HISTORY = {}
        path = _history_file()
        if path and os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as f:
                    _HISTORY = json.load(f)
            except Exception:
                _HISTORY = {}
        if _HISTORY.get("_version") != VERSION:
            # what failed under another version may work now
            for gpus, sizes in list(_HISTORY.items()):
                if isinstance(sizes, dict):
                    for ways in sizes.values():
                        for way in [w for w, t in ways.items() if t >= FAILED]:
                            del ways[way]
            _HISTORY["_version"] = VERSION
    return _HISTORY


def _history_for(devices):
    names = _names(devices)
    key = " | ".join(names)
    raw = _history_all().setdefault(key, {})
    out = {}
    for bucket, ways in raw.items():
        out[bucket] = {}
        for way, t in ways.items():
            idx = tuple(names.index(x) for x in way.split(" + ") if x in names)
            if idx:
                out[bucket][idx] = t
    return _Bound(out, raw, names)


class _Bound(dict):
    """`_history_for`'s view: index tuples here, written back by name."""

    def __init__(self, view, raw, names):
        super().__init__(view)
        self.raw, self.names = raw, names

    def setdefault(self, bucket, default):
        if bucket not in self:
            self[bucket] = _Writes(self.raw.setdefault(bucket, {}), self.names)
        elif not isinstance(self[bucket], _Writes):
            self[bucket] = _Writes(self.raw.setdefault(bucket, {}), self.names, self[bucket])
        return self[bucket]


class _Writes(dict):
    def __init__(self, raw, names, items=()):
        super().__init__(items)
        self.raw, self.names = raw, names

    def __setitem__(self, way, t):
        super().__setitem__(way, t)
        self.raw[" + ".join(self.names[r] for r in way)] = round(float(t), 3)


def _save_history():
    path = _history_file()
    if not path:
        return
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(_history_all(), f, indent=1)
        os.replace(tmp, path)
    except Exception as e:
        log.warning("Stitch split: couldn't save what it measured: %s", e)


class _Split:
    def __init__(self, devices, models, dims, share):
        self.devices = devices  # [the model's own GPU, others…]
        self.models = models  # per GPU its BaseModel (index 0 runs through ComfyUI's own loop)
        self.dims = dims
        self.share = share  # fixed share of the model's own GPU (0..1), or None = choose
        self.factor = [None] * len(devices)  # measured seconds per row ÷ the probe's estimate, per GPU
        self.lock = threading.Lock()
        self.run = None
        self.staging = _Staging()
        self.n_blocks = 0
        self.pending = None  # (rows, counts, way) chosen for the call about to run (`_apply_wrapper`)

    def costs(self, seq):
        speeds, _ = _probe(self.devices)
        known = [f for f in self.factor if f is not None]
        # the probe runs bf16; the model runs its own kernels (INT8, LoRAs, offloading): a GPU not measured yet is
        # assumed to differ from its probe the way the measured ones did
        fallback = sum(known) / len(known) if known else 1.0
        return [self.dims.row_cost(seq, s) * (f if f is not None else fallback) for s, f in zip(speeds, self.factor)]

    def choose(self, seq, n_blocks, first):
        """(rows per GPU, the way it runs) for this step. The fastest way measured on this PC for a job this size; until
        each is measured: the fastest single GPU first (so it's never slower than one GPU alone), then all of them
        together, then another single GPU if its estimate comes close. A step that loads weights isn't a fair
        measurement, so it runs the best known (or safest) way."""
        n = len(self.devices)
        if seq < MIN_ROWS:
            return [seq] + [0] * (n - 1), (0,)
        if self.share is not None:
            first_rows = int(seq * self.share)
            rest = seq - first_rows
            counts = [first_rows] + [rest // (n - 1) + (1 if r < rest % (n - 1) else 0) for r in range(n - 1)]
            return counts, tuple(r for r in range(n) if counts[r])
        _, bw = _probe(self.devices)
        cost = self.costs(seq)
        together = tuple(range(n))
        ways = [(r,) for r in range(n)] + [together]
        plans = {w: _plan(seq, cost, bw, kv_bytes=2 * self.dims.inner * 2, h_bytes=self.dims.hid * 2, n_blocks=n_blocks, members=w) for w in ways}
        singles = sorted(ways[:-1], key=lambda w: plans[w][1])
        seen = _history_for(self.devices).get(_bucket(seq), {})
        best = min(seen, key=seen.get) if seen else None
        if first:
            return plans[best or singles[0]][0], best or singles[0]
        measured_single = any(w in seen and seen[w] < FAILED for w in singles)
        for w in [singles[0], together, *singles[1:]]:
            if w in seen:
                continue
            if w == together and measured_single and plans[w][1] > min(plans[x][1] for x in singles) * 0.9:
                # estimated from what the GPUs really did alone: splitting wouldn't save a tenth — not worth trying
                # (a much slower card, a narrow PCIe slot), nor the memory it takes
                continue
            if w == singles[0] or (w == together and not measured_single) or plans[w][1] * n_blocks < min(seen.values(), default=float("inf")) * 1.2:
                # counted as failed until the step comes back (`learn`): one that dies — out of memory where it can't
                # fall back — isn't tried again for this size
                _history_for(self.devices).setdefault(_bucket(seq), {})[w] = FAILED
                _save_history()
                return plans[w][0], w
        return plans[best][0], best

    def buffers(self, seq, way, dtype):
        """Each GPU of `way`'s buffer for every row's keys and values ([K/V, rows, heads, dim]), each made on that GPU's
        own thread; None when one doesn't fit."""
        shape = (2, seq, self.dims.heads, self.dims.head_dim)
        out = {}
        try:
            for r in way:
                dev = self.devices[r]
                if r == 0:
                    out[r] = torch.empty(shape, dtype=dtype, device=dev)
                else:
                    box, done = _worker(dev).submit(lambda dev=dev: torch.empty(shape, dtype=dtype, device=dev))
                    out[r] = _join(box, done, threading.Event())
        except Exception as e:
            if not _is_oom(e):
                raise
            log.warning("Stitch split: no room for %d rows' keys and values on %s; this job size runs on one GPU", seq, ", ".join(str(self.devices[r]) for r in way))
            self.release(out)
            return None
        return out

    def release(self, bufs):
        """Back to the GPUs: dynamic VRAM fills them with weights again for the next step."""
        devs = [buf.device for buf in bufs.values()]
        bufs.clear()
        for d in devs:
            if d == self.devices[0]:
                torch.cuda.empty_cache()
            else:
                box, done = _worker(d).submit(torch.cuda.empty_cache)
                _join(box, done, threading.Event())

    def fail(self, seq, way):
        seen = _history_for(self.devices).setdefault(_bucket(seq), {})
        seen[way] = FAILED
        _save_history()

    def give_up(self, run):
        """A way that ran out of memory for a job this size isn't tried again for it (until ComfyUI's user folder forgets)."""
        seen = _history_for(self.devices).setdefault(_bucket(run.seq), {})
        seen[run.config] = FAILED
        _save_history()
        with self.lock:
            self.run = None

    def learn(self, run, wall):
        speeds, _ = _probe(self.devices)
        if not run.first:
            # seconds per row each GPU spent computing (waiting excluded) → better estimates; the step's time → the
            # record of what's fastest here
            for r in run.ranks:
                if run.counts[r] > 0 and run.time[r] > 0:
                    self.factor[r] = run.time[r] / run.counts[r] / self.dims.row_cost(run.seq, speeds[r])
            seen = _history_for(self.devices).setdefault(_bucket(run.seq), {})
            had = seen.get(run.config, float("inf"))
            seen[run.config] = wall if had >= FAILED else min(had, wall)
            _save_history()
        LAST.update({
            "devices": [str(d) for d in self.devices],
            "rows": list(run.counts),
            "step_s": round(wall, 3),
            "first_step": run.first,
            "busy_s": [round(t, 3) for t in run.time],
            "measured": {f"~{int(1.25 ** int(k))} rows": {" + ".join(_names(self.devices)[r] for r in w): round(t, 2) for w, t in v.items()} for k, v in _history_for(self.devices).items()},
            "at": time.time(),
        })
        log.info("Stitch split: rows %s on %s, step %.2f s (busy %s)%s", run.counts, "+".join(str(d) for d in self.devices),
                 wall, "/".join(f"{t:.2f}" for t in run.time), " — first step, not counted" if run.first else "")

    def __call__(self, i, n_blocks, args, extra):
        original = extra["original_block"]
        h = args["img"]
        primary = self.devices[0]
        if h.device != primary or h.dim() != 2:
            return original(args)  # a CFG half running on another GPU, or a shape this doesn't know
        with self.lock:
            if i == 0 or self.run is None or self.run.signature != (h.shape[0], h.shape[1]):
                self.run = _Run(self, args, n_blocks)
            run = self.run
        if run.ranks == [0]:
            out = original(args)
            if i == n_blocks - 1:
                torch.cuda.current_stream(primary).synchronize()
                if run.fallback:
                    self.give_up(run)
                else:
                    run.time[0] = time.perf_counter() - run.started
                    self.learn(run, run.time[0])
            return out
        run.block(i, args, original)
        if run.fallback:
            if i == n_blocks - 1:
                self.give_up(run)
            return {"img": h}
        if i == n_blocks - 1:
            run.gather(h)
            with self.lock:
                self.run = None
        return {"img": h}


def _apply_wrapper(split):
    """Around each model call: choose this step's way before the model runs; when it uses another GPU, run the call with
    ComfyUI's model compiler off and the GPUs' key/value buffers already set aside.

    The compiler records a step's allocations on the model's GPU to replay them the next step; a split step's copies to
    and from other GPUs, side streams and sizes that change with the share aren't what it can replay — left on, it
    aborted that step or the next render in the same ComfyUI. And dynamic VRAM fills every GPU with model weights:
    memory taken in the middle of a step (the swapped keys and values, ~29 KB a row) left it none to stream the next
    layer into. Taken before the step, it plans around it — and when it doesn't fit, the step runs on one GPU."""

    def wrapper(executor, x, t, c_concat=None, c_crossattn=None, control=None, transformer_options={}, **kwargs):
        split.pending = None
        layout = (kwargs.get("minimax_payload") or {}).get("layout")
        if layout is None or getattr(x, "device", None) != split.devices[0] or not split.n_blocks:
            return executor(x, t, c_concat, c_crossattn, control, transformer_options, **kwargs)
        seq = int(layout.seq_len)
        first = _first_step(transformer_options)
        counts, way = split.choose(seq, split.n_blocks, first)
        bufs = None
        if len(way) > 1:
            dtype = c_crossattn.dtype if torch.is_tensor(c_crossattn) else torch.bfloat16
            bufs = split.buffers(seq, way, dtype)
            if bufs is None:
                # no room for them: this way doesn't fit a job this size — the best single GPU instead
                split.fail(seq, way)
                counts, way = split.choose(seq, split.n_blocks, True)
        split.pending = (seq, counts, way, bufs)
        if way == (0,):
            try:
                return executor(x, t, c_concat, c_crossattn, control, transformer_options, **kwargs)
            finally:
                split.pending = None
        args = comfy.cli_args.args
        before = args.disable_comfy_compiler
        args.disable_comfy_compiler = True
        try:
            return executor(x, t, c_concat, c_crossattn, control, transformer_options, **kwargs)
        except Exception as e:
            if not _is_oom(e):
                raise
            # out of memory anywhere in a step that used another GPU: the step again, on the best single GPU (a
            # model call is a pure function of its inputs), and this way isn't tried again for a job this size
            log.warning("Stitch split: %s ran out of memory on %d rows (%s) — the step again on one GPU", "+".join(str(split.devices[r]) for r in way), seq, e)
            split.fail(seq, way)
            with split.lock:
                split.run = None
            if bufs is not None:
                split.release(bufs)
                bufs = None
            comfy.model_prefetch.cleanup_prefetch_queues()
            for d in split.devices:
                box, done = _worker(d).submit(torch.cuda.empty_cache)
                _join(box, done, threading.Event())
            counts, way = split.choose(seq, split.n_blocks, True)
            split.pending = (seq, counts, way, None)
            if way == (0,):
                args.disable_comfy_compiler = before
            return executor(x, t, c_concat, c_crossattn, control, transformer_options, **kwargs)
        finally:
            args.disable_comfy_compiler = before
            split.pending = None
            if bufs is not None:
                split.release(bufs)

    return wrapper


def _sample_wrapper(split):
    """After sampling — finished or not — the borrowed GPUs are given back: the model's copies there are unloaded and
    every GPU's cached memory returned. Their own ComfyUI renders on them next, and the next render here starts from
    what ComfyUI expects (one left on its GPU had no room to stream weights into)."""

    def wrapper(executor, *args, **kwargs):
        try:
            return executor(*args, **kwargs)
        finally:
            with split.lock:
                split.run = None
            split.pending = None
            for d in split.devices[1:]:
                try:
                    mm.free_memory(1e30, d)
                except Exception as e:
                    log.warning("Stitch split: couldn't unload the copy on %s: %s", d, e)
            for d in split.devices:
                try:
                    box, done = _worker(d).submit(torch.cuda.empty_cache)
                    _join(box, done, threading.Event())
                except Exception:
                    pass

    return wrapper


def _forward_wrapper(split):
    """Inside the model call: when its own GPU sits this step out (another GPU does every row), it doesn't stream its
    layers' weights in only to leave them unused."""

    def wrapper(executor, x, timestep, context, transformer_options, *args, **kwargs):
        pending = split.pending
        if pending is not None and 0 not in pending[2]:
            transformer_options = dict(transformer_options)
            transformer_options["prefetch_dynamic_vbars"] = False
        return executor(x, timestep, context, transformer_options, *args, **kwargs)

    return wrapper


def _devices(spec, primary):
    all_devs = mm.get_all_torch_devices()
    if spec.strip().lower() in ("", "all"):
        picked = all_devs
    else:
        picked = []
        for part in spec.split(","):
            part = part.strip()
            if part.isdigit() and int(part) < len(all_devs):
                picked.append(all_devs[int(part)])
    others = [d for d in picked if d != primary]
    return [primary] + others


class StitchSplitGPUs:
    """Split a video model's work across every GPU ComfyUI can see (sequence parallel, no NCCL)."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "gpus": ("STRING", {"default": "all", "tooltip": "GPUs to use: all, or their indices in this ComfyUI (e.g. 0,1). The model's own GPU always takes part."}),
                "share": ("FLOAT", {"default": -1.0, "min": -1.0, "max": 1.0, "step": 0.05, "tooltip": "The model's own GPU's share of the work; -1 = balance it by measured speed."}),
            }
        }

    RETURN_TYPES = ("MODEL",)
    FUNCTION = "split"
    CATEGORY = "advanced/multigpu"
    DESCRIPTION = "Runs every block of the model on all chosen GPUs at once, each on its share of the sequence (MiniMax H3)."

    def split(self, model, gpus="all", share=-1.0):
        dm = getattr(model.model, "diffusion_model", None)
        blocks = getattr(dm, "blocks", None)
        if type(dm).__name__ != "MiniMaxH3Model" or blocks is None:
            log.warning("Stitch split: %s isn't a model it can split; running on one GPU.", type(dm).__name__)
            return (model,)
        devices = _devices(gpus, model.load_device)
        if len(devices) < 2 or any(d.type != "cuda" for d in devices):
            log.info("Stitch split: only one GPU available; running on one GPU.")
            return (model,)
        try:
            m = comfy.multigpu.create_multigpu_deepclones(model, max_gpus=len(devices), reuse_loaded=True)
        except AttributeError:
            # ComfyUI 0.41's reuse trips over a model it already let go of (`loaded_models()` hands back None): a
            # fresh copy instead
            m = comfy.multigpu.create_multigpu_deepclones(model, max_gpus=len(devices), reuse_loaded=False)
        clones = {c.load_device: c for c in m.get_additional_models_with_key("multigpu")}
        devices = [devices[0]] + [d for d in devices[1:] if d in clones]
        if len(devices) < 2:
            return (model,)
        models = [m.model] + [clones[d].model for d in devices[1:]]
        split = _Split(devices, models, _Dims(blocks[0]), None if share < 0 else float(share))
        if split.share is None:
            # measured now, before sampling: during it, ComfyUI's model compiler records every allocation on the
            # model's GPU — a probe's would end up in that recording
            _probe(devices)
        n = len(blocks)
        split.n_blocks = n
        m.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.APPLY_MODEL, "stitch_split", _apply_wrapper(split))
        m.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.DIFFUSION_MODEL, "stitch_split", _forward_wrapper(split))
        m.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.OUTER_SAMPLE, "stitch_split", _sample_wrapper(split))
        for i in range(n):
            m.set_model_patch_replace(lambda args, extra, i=i: split(i, n, args, extra), "dit", "double_block", i)
        log.info("Stitch split: %s across %s", type(dm).__name__, ", ".join(str(d) for d in devices))
        return (m,)


NODE_CLASS_MAPPINGS = {"StitchSplitGPUs": StitchSplitGPUs}
NODE_DISPLAY_NAME_MAPPINGS = {"StitchSplitGPUs": "Split Across GPUs (Stitch)"}

try:  # the last run's split, for Stitch's time estimates and settings page
    from aiohttp import web
    from server import PromptServer

    @PromptServer.instance.routes.get("/stitch/split")
    async def _split_status(_request):
        # this ComfyUI's GPUs (its own first) and, per job size, what each way of running a clip took a step
        devs = [d for d in mm.get_all_torch_devices() if d.type == "cuda"]
        names = _names(devs) if devs else []
        measured = {}
        for bucket, ways in _history_all().get(" | ".join(names), {}).items():
            measured[f"~{int(1.25 ** int(bucket))} rows"] = ways
        return web.json_response({"gpus": names, "measured": measured, "last": LAST})
except Exception:  # no server (tests)
    pass
