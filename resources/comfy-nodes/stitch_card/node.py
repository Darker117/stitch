# Stitch — the card's memory held for ComfyUI (see __init__.py and core.py).
# SPDX-License-Identifier: GPL-3.0-or-later
#
#   GET  /stitch/card                      what is held now
#   POST /stitch/card {"action": "hold", "sizes": [bytes, bytes], "borrow": bytes, "factor": 2}
#   POST /stitch/card {"action": "release"}
#
# "hold" works on a ComfyUI that holds next to nothing: it unloads its models first, and refuses while a prompt runs.
# While blocks are held ComfyUI's reserve is set so it plans with them (plus what Stitch lets it borrow from the PC)
# and nothing else; "release" puts the reserve back.
import asyncio
import gc
import logging
import threading
import time

import torch

import comfy.memory_management
import comfy.model_management as mm

from . import core

log = logging.getLogger("stitch_card")

LOCK = threading.Lock()
STATE = {"pins": [], "sizes": [], "bytes": 0, "note": None, "reserve": None, "at": None}
WINDOWS_ROOM = 600 * core.MiB  # ComfyUI's own reserve on Windows


def _device():
    return mm.get_torch_device()


def _running():
    try:
        from server import PromptServer

        return len(PromptServer.instance.prompt_queue.currently_running) > 0
    except Exception:
        return False


def status():
    dev = _device()
    out = {
        "active": bool(STATE["pins"]),
        "bytes": STATE["bytes"],
        "sizes": STATE["sizes"],
        "note": STATE["note"],
        "at": STATE["at"],
        "dynamic": bool(getattr(comfy.memory_management, "aimdo_enabled", False)),
        "reserve": int(mm.EXTRA_RESERVED_VRAM),
    }
    if dev.type == "cuda":
        free, total = torch.cuda.mem_get_info(dev)
        out.update(free=int(free), total=int(total), reserved=int(torch.cuda.memory_reserved(dev)), allocated=int(torch.cuda.memory_allocated(dev)))
    return out


def _fail(note):
    STATE["note"] = note
    log.warning("Stitch card memory: %s", note)
    return status()


def hold(sizes, borrow=0, factor=1.0):
    with LOCK:
        if STATE["pins"]:
            return status()
        dev = _device()
        if dev.type != "cuda":
            return _fail("ComfyUI isn't running on a GPU")
        if _running():
            return _fail("a render is running")
        sizes = core.plan_sizes(sizes)
        if not sizes:
            return _fail("nothing to hold")
        # The driver decides where a block goes by what the program holds when it asks: start from nothing.
        mm.unload_all_models()
        mm.soft_empty_cache(True)
        gc.collect()
        torch.cuda.empty_cache()
        before = core.usage()
        ram_before = core.ram()[0]
        free_before = torch.cuda.mem_get_info(dev)[0]
        blocks = []
        try:
            blocks = core.hold(torch, dev, sizes)
            after = core.usage()
            if core.borrowed_since(before, after, sum(sizes), free_before, torch.cuda.mem_get_info(dev)[0], ram_before, core.ram()[0]):
                raise RuntimeError("the driver took it from the PC's memory, not the card's")
            pins = core.pin(torch, dev, blocks)
        except Exception as e:
            blocks.clear()
            gc.collect()
            torch.cuda.empty_cache()
            return _fail(str(e).splitlines()[0][:200] if str(e) else type(e).__name__)
        torch.cuda.empty_cache()
        kept = int(torch.cuda.memory_reserved(dev))
        if kept < sum(sizes) * 0.98:
            core.let_go(torch, pins)
            return _fail("PyTorch gave the blocks back")
        STATE.update(pins=pins, sizes=sizes, bytes=sum(sizes), note=None, at=time.time())
        # ComfyUI counts what PyTorch holds free plus what the driver says is free outside it: leave the second out,
        # but for what Stitch lets it borrow (the driver's free figure falls `factor` bytes per byte borrowed).
        free = torch.cuda.mem_get_info(dev)[0]
        if STATE["reserve"] is None:
            STATE["reserve"] = mm.EXTRA_RESERVED_VRAM
        mm.EXTRA_RESERVED_VRAM = int(max(0, free - max(1.0, float(factor)) * max(0, int(borrow))) + WINDOWS_ROOM)
        log.info("Stitch card memory: holding %.1f GB of the card for models (%s)", sum(sizes) / core.GiB, " + ".join(f"{s / core.GiB:.1f}" for s in sizes))
        return status()


def release():
    with LOCK:
        if STATE["pins"]:
            core.let_go(torch, STATE["pins"])
            log.info("Stitch card memory: gave %.1f GB back", STATE["bytes"] / core.GiB)
        if STATE["reserve"] is not None:
            mm.EXTRA_RESERVED_VRAM = STATE["reserve"]
        STATE.update(pins=[], sizes=[], bytes=0, reserve=None, at=None)
        return status()


def install():
    from aiohttp import web
    from server import PromptServer

    routes = PromptServer.instance.routes

    @routes.get("/stitch/card")
    async def _get(_request):
        return web.json_response(status())

    @routes.post("/stitch/card")
    async def _post(request):
        try:
            body = await request.json()
        except Exception:
            body = {}
        loop = asyncio.get_running_loop()
        action = body.get("action")
        if action == "hold":
            sizes = [int(s) for s in body.get("sizes") or [] if isinstance(s, (int, float)) and s > 0][:4]
            res = await loop.run_in_executor(None, hold, sizes, int(body.get("borrow") or 0), float(body.get("factor") or 1))
        elif action == "release":
            res = await loop.run_in_executor(None, release)
        else:
            return web.json_response({"error": "action: hold | release"}, status=400)
        return web.json_response(res)

    log.info("Stitch card memory: ready%s", "" if not getattr(comfy.memory_management, "aimdo_enabled", False) else " (dynamic VRAM is on — blocks would go unused)")
