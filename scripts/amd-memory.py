# Where does PyTorch's memory land on a Radeon that shares the PC's memory (Ryzen AI graphics)? Fills the card a block
# at a time and reads, after each, what PyTorch counts free, what Windows says is in use of the card's own memory and
# of memory borrowed from the PC, and how much memory the PC has left. Stops while the PC still has room.
#
# (Stitch's own check of this — the ceiling, and whether taking the card's memory up front works — is
# resources/comfy-nodes/stitch_card/room_check.py; its core.py says why the ceiling exists.)
#
# First measured on a ROG Flow Z13 (Radeon 8060S, 96 GB set aside of 128, Windows left with 31.6 GB; PyTorch
# 2.15.0+rocm10.2.0): the blocks a program asks for go to the card's own memory until it holds about 31.4 GiB, and every
# block after that is borrowed from the PC — whatever the block size, per program (two programs each get theirs), with
# no setting of the ROCm runtime that moves it. One block bigger than that goes to the card's own memory whole.
#
#   <Stitch's ComfyUI Python> -I scripts/amd-memory.py [--fill 44] [--block 1] [--keep-ram 8]
#   (that Python: <engine folder>\venv\Scripts\python.exe — ~\.stitch\comfyui by default)
import argparse, ctypes, subprocess, time

p = argparse.ArgumentParser()
p.add_argument('--fill', type=float, default=44, help='GiB to hold at most')
p.add_argument('--block', type=float, default=1, help='GiB a block')
p.add_argument('--keep-ram', type=float, default=8, help='stop when the PC has less than this many GiB free')
a = p.parse_args()

import torch

GiB = 2 ** 30


class MemoryStatus(ctypes.Structure):
    _fields_ = [('dwLength', ctypes.c_ulong), ('dwMemoryLoad', ctypes.c_ulong), ('ullTotalPhys', ctypes.c_ulonglong), ('ullAvailPhys', ctypes.c_ulonglong),
                ('ullTotalPageFile', ctypes.c_ulonglong), ('ullAvailPageFile', ctypes.c_ulonglong), ('ullTotalVirtual', ctypes.c_ulonglong),
                ('ullAvailVirtual', ctypes.c_ulonglong), ('sullAvailExtendedVirtual', ctypes.c_ulonglong)]


def ram():
    m = MemoryStatus()
    m.dwLength = ctypes.sizeof(MemoryStatus)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
    return m.ullAvailPhys / GiB, m.ullTotalPhys / GiB


def card():
    """Windows' own counters: (GiB of the cards' own memory in use, GiB borrowed from the PC in use)."""
    out = subprocess.run(['typeperf', r'\GPU Adapter Memory(*)\Dedicated Usage', r'\GPU Adapter Memory(*)\Shared Usage', '-sc', '1'], capture_output=True, text=True).stdout
    rows = [r for r in out.splitlines() if r.startswith('"')]
    if len(rows) < 2:
        return float('nan'), float('nan')
    names = rows[0].split('","')[1:]
    values = rows[1].split('","')[1:]
    own = borrowed = 0.0
    for n, v in zip(names, values):
        try:
            x = float(v.strip('"'))
        except ValueError:
            continue
        if 'Dedicated Usage' in n:
            own += x
        elif 'Shared Usage' in n:
            borrowed += x
    return own / GiB, borrowed / GiB


free, total = torch.cuda.mem_get_info(0)
own0, borrowed0 = card()
free_ram, all_ram = ram()
print(f'{torch.cuda.get_device_name(0)} · PyTorch {torch.__version__} counts {total / GiB:.2f} GiB ({free / GiB:.2f} free) · in use now: {own0:.1f} GiB of its own, {borrowed0:.1f} borrowed · the PC: {all_ram:.1f} GiB, {free_ram:.1f} free')

blocks = []
wall = None
why = f'held {a.fill:g} GiB'
try:
    while len(blocks) * a.block < a.fill:
        if ram()[0] < a.keep_ram:
            why = f'stopped: the PC has {ram()[0]:.1f} GiB free'
            break
        blocks.append(torch.full((int(a.block * 2 ** 28),), 1.0, dtype=torch.float32, device='cuda:0'))
        torch.cuda.synchronize()
        held = len(blocks) * a.block
        own, borrowed = card()
        free, _ = torch.cuda.mem_get_info(0)
        print(f'  held {held:6.2f} GiB · PyTorch free {free / GiB:6.1f} · its own {own:5.1f} + borrowed {borrowed:4.1f} GiB in use · the PC has {ram()[0]:4.1f} GiB free', flush=True)
        if wall is None and borrowed - borrowed0 > max(0.3, a.block * 0.6):
            wall = held - a.block
except Exception as e:  # the driver said no (a block bigger than what can still be borrowed)
    why = f'stopped at {len(blocks) * a.block:g} GiB: {type(e).__name__}: {str(e).splitlines()[0][:160]}'
print(why)
print(f'blocks went to the card\'s own memory until this program held about {wall:g} GiB; after that they were borrowed from the PC' if wall is not None else 'every block went to the card\'s own memory')
