# Stitch — how much of an AMD card's own memory does one PyTorch program get on this PC? (see core.py for the why)
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Run by Stitch in its ComfyUI's Python while no ComfyUI is running, and by hand:
#
#   python -I room_check.py ceiling --limit <GiB> [--device 0] [--block 1] [--keep-ram 5]
#       Fills the card a block at a time, up to --limit, and stops at the first block the driver takes from the PC's
#       memory instead: what the program held then is its ceiling.
#   python -I room_check.py blocks --first <GiB> [--second <GiB>] [--device 0]
#       Asks for two blocks while the program holds nothing — the first just under the ceiling, the second after it —
#       checks both came from the card, hands them to PyTorch's cache and checks that what PyTorch is asked for after
#       that is cut from them (nothing new from the driver, nothing borrowed) and that they can be given back.
#
# Every step prints a line `@@room {json}` first, so a run the driver ends still says how far it got; the last line
# with "done" is the result. --verbose adds what Windows counts after each step.
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import core  # noqa: E402

GiB = core.GiB

p = argparse.ArgumentParser()
p.add_argument("phase", choices=["ceiling", "blocks"])
p.add_argument("--device", type=int, default=0)
p.add_argument("--limit", type=float, default=0, help="ceiling: GiB to hold at most (what is free on the card, less a little)")
p.add_argument("--block", type=float, default=1, help="ceiling: GiB a block")
p.add_argument("--first", type=float, default=0, help="blocks: GiB of the first block")
p.add_argument("--second", type=float, default=0, help="blocks: GiB of the second block (0 = none)")
p.add_argument("--keep-ram", type=float, default=5, help="stop when the PC has less than this many GiB free")
p.add_argument("--verbose", action="store_true")
a = p.parse_args()


def say(**kv):
    print("@@room " + json.dumps({"phase": a.phase, **kv}), flush=True)


def gib(n):
    return round(n / GiB, 2)


say(step="start")
import torch  # noqa: E402

if not torch.cuda.is_available():
    say(done=True, ok=False, note="PyTorch sees no GPU")
    sys.exit(0)
dev = torch.device(f"cuda:{a.device}")
free0, counted = torch.cuda.mem_get_info(dev)
u0 = core.usage()
keep_ram = int(a.keep_ram * GiB)
facts = {"counted": int(counted), "free": int(free0), "torch": torch.__version__, "hip": getattr(torch.version, "hip", None), "counters": u0 is not None}
if u0:
    facts.update(own_used=u0["all_own"], borrowed_used=u0["all_borrowed"])
if a.verbose:
    print(f"{torch.cuda.get_device_name(dev)} · PyTorch {torch.__version__} counts {gib(counted)} GiB ({gib(free0)} free) · the PC has {gib(core.ram()[0])} of {gib(core.ram()[1])} GiB free", flush=True)


def look(tag):
    if not a.verbose:
        return
    u = core.usage()
    print(f"  {tag}: PyTorch free {gib(torch.cuda.mem_get_info(dev)[0])} · this program {gib(u['own']) if u else '?'} GiB of the card + {gib(u['borrowed']) if u else '?'} borrowed · the PC has {gib(core.ram()[0])} GiB free", flush=True)


def took(n, fn):
    """Run `fn` (which takes `n` bytes); was it borrowed from the PC? (borrowed, PyTorch's free figure fell by)"""
    ub, fb, rb = core.usage(), torch.cuda.mem_get_info(dev)[0], core.ram()[0]
    out = fn()
    torch.cuda.synchronize(dev)
    ua, fa, ra = core.usage(), torch.cuda.mem_get_info(dev)[0], core.ram()[0]
    return out, core.borrowed_since(ub, ua, n, fb, fa, rb, ra), fb - fa


def ceiling():
    block = int(a.block * GiB)
    limit = int(a.limit * GiB)
    blocks = []
    held = 0
    found = None
    factor = None
    note = None
    try:
        while held + block <= limit:
            if core.ram()[0] < keep_ram:
                note = "the PC ran low on memory"
                break
            say(step="fill", held=held)
            t, borrowed, fell = took(block, lambda: torch.empty((block,), dtype=torch.uint8, device=dev).zero_())
            if borrowed:
                found = held
                factor = round(fell / block, 2)
                del t
                break
            blocks.append(t)
            held += block
            if held % (8 * block) == 0:
                look(f"held {gib(held)} GiB")
    except Exception as e:  # the driver said no
        note = (str(e).splitlines() or [type(e).__name__])[0][:200]
    look("end")
    say(done=True, ok=note is None, ceiling=found, factor=factor, held=held, note=note, **facts)


def blocks():
    sizes = core.plan_sizes([int(a.first * GiB)] + ([int(a.second * GiB)] if a.second > 0 else []))
    if not sizes:
        say(done=True, ok=False, note="nothing to hold")
        return
    held = []
    got = []
    try:
        for i, n in enumerate(sizes):
            if core.ram()[0] < keep_ram:
                raise RuntimeError("the PC ran low on memory")
            say(step="hold", index=i, size=n)
            b, borrowed, _ = took(n, lambda n=n: core.hold(torch, dev, [n])[0])
            if borrowed:
                del b
                core.let_go(torch, [])
                say(done=True, ok=False, sizes=got, stopped=i, note="the driver took the first block from the PC's memory" if not got else "the second block came from the PC's memory", **facts)
                return
            held.append(b)
            del b  # the list holds it alone: `pin` frees each block by dropping it from there
            got.append(n)
            look(f"block {i + 1} ({gib(n)} GiB)")
        say(step="pin")
        pins = core.pin(torch, dev, held)
        torch.cuda.empty_cache()
        total = sum(got)
        kept = torch.cuda.memory_reserved(dev) >= total * 0.98
        # What ComfyUI does next: many pieces, big and small. None may reach the driver.
        say(step="reuse")
        reserved = torch.cuda.memory_reserved(dev)
        u = core.usage()
        pieces = [torch.empty((max(got) // 2,), dtype=torch.uint8, device=dev)]
        room = int(total * 0.85) - max(got) // 2
        piece = int(1.5 * GiB)
        while room > piece:
            pieces.append(torch.empty((piece,), dtype=torch.uint8, device=dev))
            room -= piece
        pieces[0].zero_()
        pieces[-1].zero_()
        torch.cuda.synchronize(dev)
        ua = core.usage()
        reused = torch.cuda.memory_reserved(dev) - reserved < 256 * core.MiB and not (u and ua and ua["borrowed"] - u["borrowed"] > 256 * core.MiB)
        look(f"{len(pieces)} pieces cut from the blocks")
        pieces.clear()
        torch.cuda.empty_cache()
        kept = kept and torch.cuda.memory_reserved(dev) >= total * 0.98
        say(step="release")
        core.let_go(torch, pins)
        returned = torch.cuda.memory_reserved(dev) < total * 0.05
        look("given back")
        say(done=True, ok=kept and reused, sizes=got, kept=kept, reused=reused, returned=returned, **facts)
    except Exception as e:
        say(done=True, ok=False, sizes=got, note=(str(e).splitlines() or [type(e).__name__])[0][:200], **facts)


ceiling() if a.phase == "ceiling" else blocks()
