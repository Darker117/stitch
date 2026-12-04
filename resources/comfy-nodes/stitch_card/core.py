# Stitch — keep a program's memory in an AMD card's own memory (helpers shared by the node and the check).
# SPDX-License-Identifier: GPL-3.0-or-later (a ComfyUI extension; ComfyUI is GPL-3.0)
#
# The rule this works around is in AMD's ROCm runtime for Windows (ROCclr's PAL backend, open source:
# palmemory.cpp `Memory::create`, paldevice.cpp `maxFrameBufferAllocation_`). On a card that is part of the processor
# the memory set aside for graphics comes in two regions; once a program holds more than 98 % of one of them — the
# smaller, when both exist — every block it asks for after that is taken from the PC's memory instead (as a ROG Flow
# Z13 with 96 GB set aside has them: 64 + 32 GB, so 31.4 GB a program, however much of the card is free). The test is
# made BEFORE each block, on what the program holds then. So a program that asks for its memory in two big blocks
# while it still holds next to nothing gets both from the card, and PyTorch can then serve everything it is asked for
# out of those two: it keeps freed blocks and splits them, and a small tensor left at the start of each stops it
# giving them back.
#
# Nothing here imports ComfyUI; `torch` is passed in.
import ctypes
import gc
import os

GiB = 2 ** 30
MiB = 2 ** 20

PIN = 2 * MiB  # in PyTorch's pool for big blocks (> 1 MiB), so it is cut from one
APART = 8 * MiB  # blocks differ by at least this, so each pin has one best fit


# ─── What Windows says ───────────────────────────────────────────────────────

class _MemoryStatus(ctypes.Structure):
    _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong), ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong), ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong), ("sullAvailExtendedVirtual", ctypes.c_ulonglong)]


def ram():
    """(bytes of the PC's memory free, bytes it has)."""
    try:
        m = _MemoryStatus()
        m.dwLength = ctypes.sizeof(_MemoryStatus)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return int(m.ullAvailPhys), int(m.ullTotalPhys)
    except Exception:
        return 0, 0


class _Value(ctypes.Structure):
    _fields_ = [("CStatus", ctypes.c_ulong), ("largeValue", ctypes.c_longlong)]


class _Item(ctypes.Structure):
    _fields_ = [("szName", ctypes.c_wchar_p), ("FmtValue", _Value)]


_PDH_FMT_LARGE = 0x400
_pdh = None


def _lib():
    global _pdh
    if _pdh is None:
        p = ctypes.WinDLL("pdh")
        p.PdhOpenQueryW.argtypes = [ctypes.c_wchar_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_void_p)]
        p.PdhAddEnglishCounterW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_void_p)]
        p.PdhCollectQueryData.argtypes = [ctypes.c_void_p]
        p.PdhGetFormattedCounterArrayW.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.c_void_p]
        p.PdhCloseQuery.argtypes = [ctypes.c_void_p]
        for f in (p.PdhOpenQueryW, p.PdhAddEnglishCounterW, p.PdhCollectQueryData, p.PdhGetFormattedCounterArrayW, p.PdhCloseQuery):
            f.restype = ctypes.c_ulong
        _pdh = p
    return _pdh


def counters(paths):
    """Windows' performance counters, by their English names: one {instance: value} per wildcard path, read together."""
    out = [{} for _ in paths]
    try:
        pdh = _lib()
        query = ctypes.c_void_p()
        if pdh.PdhOpenQueryW(None, 0, ctypes.byref(query)) != 0:
            return out
        try:
            handles = []
            for path in paths:
                h = ctypes.c_void_p()
                handles.append(h if pdh.PdhAddEnglishCounterW(query, path, 0, ctypes.byref(h)) == 0 else None)
            if pdh.PdhCollectQueryData(query) != 0:
                return out
            for i, h in enumerate(handles):
                if h is None:
                    continue
                size = ctypes.c_ulong(0)
                count = ctypes.c_ulong(0)
                pdh.PdhGetFormattedCounterArrayW(h, _PDH_FMT_LARGE, ctypes.byref(size), ctypes.byref(count), None)
                if not size.value:
                    continue
                buf = ctypes.create_string_buffer(size.value)
                if pdh.PdhGetFormattedCounterArrayW(h, _PDH_FMT_LARGE, ctypes.byref(size), ctypes.byref(count), buf) != 0:
                    continue
                items = ctypes.cast(buf, ctypes.POINTER(_Item))
                for k in range(count.value):
                    name = items[k].szName or ""
                    out[i][name] = out[i].get(name, 0) + int(items[k].FmtValue.largeValue)
        finally:
            pdh.PdhCloseQuery(query)
    except Exception:
        pass
    return out


def usage(pid=None):
    """
    What Windows counts in use of graphics memory: {"own", "borrowed"} for this program (bytes of the cards' own
    memory, bytes borrowed from the PC) and {"all_own", "all_borrowed"} for every program together. None when the
    counters can't be read.
    """
    pid = os.getpid() if pid is None else pid
    own, borrowed, all_own, all_borrowed = counters([
        r"\GPU Process Memory(*)\Dedicated Usage",
        r"\GPU Process Memory(*)\Shared Usage",
        r"\GPU Adapter Memory(*)\Dedicated Usage",
        r"\GPU Adapter Memory(*)\Shared Usage",
    ])
    if not all_own and not own:
        return None
    mine = f"pid_{pid}_"
    return {
        "own": sum(v for k, v in own.items() if k.startswith(mine)),
        "borrowed": sum(v for k, v in borrowed.items() if k.startswith(mine)),
        "all_own": sum(all_own.values()),
        "all_borrowed": sum(all_borrowed.values()),
    }


def borrowed_since(before, after, asked, free_before=None, free_after=None, ram_before=None, ram_after=None):
    """
    Did `asked` bytes just taken come out of the PC's memory? Windows' count of what this program borrowed says so
    directly; without it, PyTorch's free figure falling well past what was asked together with the PC's own memory
    falling (AMD's runtime counts borrowed memory about twice).
    """
    if before is not None and after is not None:
        return after["borrowed"] - before["borrowed"] > max(256 * MiB, asked * 0.4)
    if None in (free_before, free_after, ram_before, ram_after):
        return False
    return (free_before - free_after) > asked * 1.6 and (ram_before - ram_after) > asked * 0.5


# ─── Blocks ──────────────────────────────────────────────────────────────────

def plan_sizes(sizes):
    """Whole MiB, at least `APART` between any two (bytes in, bytes out; same order)."""
    out = []
    for n in sizes:
        n = int(n) // (2 * MiB) * (2 * MiB)
        while any(abs(n - o) < APART for o in out):
            n -= APART
        if n >= 64 * MiB:
            out.append(n)
    return out


def hold(torch, device, sizes):
    """One block per size, asked for in this order (the first while the program holds next to nothing), written once."""
    blocks = []
    for n in sizes:
        t = torch.empty((int(n),), dtype=torch.uint8, device=device)
        t.zero_()
        blocks.append(t)
    torch.cuda.synchronize(device)
    return blocks


def pin(torch, device, blocks):
    """
    Hand held blocks to PyTorch's cache without letting it give them back to the driver: each is freed and a small
    tensor is put at its start, so `empty_cache` (which only returns whole blocks) leaves it. PyTorch cuts a request
    from the smallest free block that holds it; a pin that landed somewhere else (a free piece left from before) is
    kept until every block has its own, then let go. Returns the pins — the blocks stay for as long as they live.
    """
    spans = [(int(b.data_ptr()), int(b.numel())) for b in blocks]
    order = sorted(range(len(blocks)), key=lambda i: -spans[i][1])
    pins = []
    strays = []
    for i in order:
        start, size = spans[i]
        blocks[i] = None  # → PyTorch's cache
        for _ in range(256):
            p = torch.empty((PIN,), dtype=torch.uint8, device=device)
            if start <= int(p.data_ptr()) < start + size:
                pins.append(p)
                break
            strays.append(p)
        else:
            strays.clear()
            raise RuntimeError("couldn't keep a block (PyTorch gave its memory to something else)")
    strays.clear()
    return pins


def let_go(torch, pins):
    """The blocks go back to the driver (what still lives in them stays until it is freed)."""
    pins.clear()
    gc.collect()
    torch.cuda.empty_cache()
