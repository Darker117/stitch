#!/usr/bin/env python3
"""Stitch Worker — lends this device's memory and cores to Stitch on your PC.

Runs on anything with Python 3.8+: a Raspberry Pi, a Linux box, a Mac, Termux on an Android phone or tablet, a
Windows PC without Stitch. Nothing but the standard library.

    python3 stitch_worker.py pair http://<pc>:47847 <code>   # the code Stitch shows (Settings → Computers → Devices)
    python3 stitch_worker.py run                             # stay linked (what the service runs)
    python3 stitch_worker.py service                         # start with the device (systemd / launchd / Termux:Boot / a logon task)
    python3 stitch_worker.py status | unpair

What it lends, only while Stitch asks and this device's limits allow (charging, not too warm — the PC sets them):
- memory for the PC's text model: llama.cpp's rpc-server at the PC's exact llama.cpp build (from the PC itself, else
  github.com/ggml-org/llama.cpp — SHA-256 checked either way) holds some of the model's layers;
- whole jobs: llama-server over the GGUF models in its models folder (~/.stitch-worker/models), loaded on demand.

Nothing here listens on the network: rpc-server and llama-server bind 127.0.0.1, and the PC reaches them only through
connections this worker opens to it, each with its token (one per device, revocable from either side).

No internet needed once paired: the PC hands over the llama.cpp build it runs, a changed PC address is found again
(every address the PC has, then a broadcast it answers — UDP 47846), and the PC's own Wi-Fi network (the one it hosts
when there's no router) is remembered as a last-resort network where this device lets it (NetworkManager, Windows).

Options (before the command): --dir DIR (STITCH_WORKER_DIR, default ~/.stitch-worker), --llama-dir DIR
(STITCH_WORKER_LLAMA: a llama.cpp build of your own instead of the download — it must be the PC's exact build),
--models DIR (more GGUF models), --name NAME, --threads N. STITCH_WORKER_WIFI_DRYRUN=1: describe the Wi-Fi it would
remember instead of changing anything (tests).
"""

import argparse
import hashlib
import json
import os
import platform
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from urllib.parse import quote, urlparse

VERSION = '1.1.0'
RELEASES = 'https://github.com/ggml-org/llama.cpp/releases/download/'
GB = 1024 ** 3
BEACON_PORT = 47846

ARGS = None


def home():
    return os.path.abspath(os.path.expanduser(ARGS.dir or os.environ.get('STITCH_WORKER_DIR') or '~/.stitch-worker'))


def log(*parts):
    line = time.strftime('%H:%M:%S ') + ' '.join(str(p) for p in parts)
    print(line, flush=True)
    try:
        os.makedirs(os.path.join(home(), 'logs'), exist_ok=True)
        path = os.path.join(home(), 'logs', 'worker.log')
        if os.path.exists(path) and os.path.getsize(path) > 2 * 1024 * 1024:
            os.replace(path, path + '.1')
        with open(path, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except OSError:
        pass


def read_json(path, fallback=None):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return fallback


def write_json(path, data, private=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2)
    if private and os.name != 'nt':
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def config_path():
    return os.path.join(home(), 'config.json')


# ─── This device ─────────────────────────────────────────────────────────────


def is_android():
    return hasattr(sys, 'getandroidapilevel') or 'ANDROID_ROOT' in os.environ or os.path.exists('/system/build.prop')


def run_out(cmd, timeout=6):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def read_text(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            return f.read().replace('\x00', '').strip()
    except OSError:
        return ''


def platform_name():
    if is_android():
        return 'android'
    if sys.platform.startswith('linux'):
        return 'linux'
    if sys.platform == 'darwin':
        return 'darwin'
    if sys.platform == 'win32':
        return 'win32'
    return 'linux'


def memory():
    """(total, free) bytes."""
    if sys.platform == 'win32':
        import ctypes

        class MS(ctypes.Structure):
            _fields_ = [('len', ctypes.c_ulong), ('load', ctypes.c_ulong), ('total', ctypes.c_ulonglong), ('avail', ctypes.c_ulonglong),
                        ('tp', ctypes.c_ulonglong), ('ap', ctypes.c_ulonglong), ('tv', ctypes.c_ulonglong), ('av', ctypes.c_ulonglong), ('ae', ctypes.c_ulonglong)]

        m = MS()
        m.len = ctypes.sizeof(MS)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return m.total, m.avail
    if sys.platform == 'darwin':
        total = int(run_out(['sysctl', '-n', 'hw.memsize']) or 0)
        page = 4096
        free = 0
        for line in run_out(['vm_stat']).splitlines():
            if 'page size of' in line:
                page = int(''.join(c for c in line.split('page size of')[1] if c.isdigit()) or 4096)
            for key in ('Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable'):
                if line.startswith(key):
                    free += int(line.split(':')[1].strip().rstrip('.') or 0) * page
        return total, free
    info = {}
    for line in read_text('/proc/meminfo').splitlines():
        k, _, v = line.partition(':')
        info[k] = int((v.split() or ['0'])[0]) * 1024
    return info.get('MemTotal', 0), info.get('MemAvailable', info.get('MemFree', 0))


def cpu_name():
    if sys.platform == 'darwin':
        return run_out(['sysctl', '-n', 'machdep.cpu.brand_string']) or platform.machine()
    if sys.platform == 'win32':
        # platform.processor() says "Intel64 Family 6 Model 151…"; the registry has the name on the box.
        try:
            import winreg

            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'HARDWARE\DESCRIPTION\System\CentralProcessor\0') as k:
                return ' '.join(str(winreg.QueryValueEx(k, 'ProcessorNameString')[0]).split())
        except OSError:
            return platform.processor() or 'CPU'
    text = read_text('/proc/cpuinfo')
    for key in ('model name', 'Hardware', 'Processor', 'cpu model'):
        for line in text.splitlines():
            if line.lower().startswith(key.lower()) and ':' in line:
                return line.split(':', 1)[1].strip()
    return platform.machine()


def board_model():
    if is_android():
        brand = run_out(['getprop', 'ro.product.manufacturer'])
        model = run_out(['getprop', 'ro.product.model'])
        kind = run_out(['getprop', 'ro.build.characteristics'])
        name = ' '.join(x for x in (brand.capitalize(), model) if x)
        return (name + (' (tablet)' if 'tablet' in kind else '')) or None
    if sys.platform == 'darwin':
        return run_out(['sysctl', '-n', 'hw.model']) or None
    for path in ('/proc/device-tree/model', '/sys/firmware/devicetree/base/model'):
        t = read_text(path)
        if t:
            return t
    t = read_text('/sys/devices/virtual/dmi/id/product_name')
    return t or None


def gpus():
    out = []
    smi = shutil.which('nvidia-smi')
    # nvidia-smi lists every GPU; llama.cpp sees only those CUDA_VISIBLE_DEVICES leaves (-1 / empty = none).
    visible = os.environ.get('CUDA_VISIBLE_DEVICES')
    keep = None if visible is None else {v.strip() for v in visible.split(',') if v.strip() and not v.strip().startswith('-')}
    if smi and keep != set():
        for i, line in enumerate(run_out([smi, '--query-gpu=name,memory.total,memory.free,driver_version', '--format=csv,noheader,nounits'], 10).splitlines()):
            p = [x.strip() for x in line.split(',')]
            if keep is not None and str(i) not in keep:
                continue
            if len(p) >= 4:
                try:
                    out.append({'name': p[0], 'memTotal': int(float(p[1])) * 1024 * 1024, 'memFree': int(float(p[2])) * 1024 * 1024,
                                'backend': 'cuda', 'driver': int(p[3].split('.')[0])})
                except ValueError:
                    pass
    if not out and sys.platform == 'darwin' and platform.machine() == 'arm64':
        # Apple silicon: the GPU shares the RAM; Metal lets it use about two thirds of it.
        total, free = memory()
        out.append({'name': 'Apple GPU (Metal)', 'memTotal': int(total * 0.66), 'memFree': int(min(free, total * 0.66)), 'backend': 'metal'})
    return out


def battery():
    if is_android():
        t = run_out(['termux-battery-status'], 8)
        if t:
            try:
                b = json.loads(t)
                return {'level': b.get('percentage', 0) / 100, 'charging': b.get('plugged', 'UNPLUGGED') != 'UNPLUGGED'}
            except ValueError:
                pass
    if sys.platform.startswith('linux') or is_android():
        base = '/sys/class/power_supply'
        try:
            names = os.listdir(base)
        except OSError:
            return None
        level = None
        status = ''
        ac = None
        for n in names:
            kind = read_text(os.path.join(base, n, 'type')).lower()
            if kind == 'battery':
                try:
                    level = int(read_text(os.path.join(base, n, 'capacity')) or 0) / 100
                except ValueError:
                    pass
                status = read_text(os.path.join(base, n, 'status')).lower()
            elif kind in ('mains', 'usb', 'usb_pd'):
                ac = (ac or False) or read_text(os.path.join(base, n, 'online')) == '1'
        if level is None:
            return None
        return {'level': level, 'charging': status in ('charging', 'full') or bool(ac)}
    if sys.platform == 'darwin':
        t = run_out(['pmset', '-g', 'batt'])
        if 'InternalBattery' not in t:
            return None
        pct = ''.join(c for c in t.split('\t')[-1].split('%')[0] if c.isdigit())
        return {'level': int(pct or 0) / 100, 'charging': 'AC Power' in t}
    if sys.platform == 'win32':
        import ctypes

        class PS(ctypes.Structure):
            _fields_ = [('ac', ctypes.c_byte), ('flag', ctypes.c_byte), ('pct', ctypes.c_byte), ('saver', ctypes.c_byte), ('life', ctypes.c_ulong), ('full', ctypes.c_ulong)]

        s = PS()
        if not ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(s)) or s.flag & 128 or s.pct < 0 or s.pct > 100:
            return None
        return {'level': s.pct / 100, 'charging': s.ac == 1}
    return None


def temperature():
    """The warmest CPU-ish thermal zone, °C (Linux, Android, a Pi)."""
    best = None
    base = '/sys/class/thermal'
    try:
        zones = [z for z in os.listdir(base) if z.startswith('thermal_zone')]
    except OSError:
        return None
    for z in zones:
        kind = read_text(os.path.join(base, z, 'type')).lower()
        if kind and not any(k in kind for k in ('cpu', 'soc', 'x86_pkg', 'tsens', 'mtktscpu', 'cpuss', 'big', 'little', 'pkg')) and len(zones) > 1:
            continue
        try:
            v = int(read_text(os.path.join(base, z, 'temp')) or 0) / 1000
        except ValueError:
            continue
        if 0 < v < 150:
            best = v if best is None else max(best, v)
    return best


def models_dir():
    """The GGUF models it runs whole jobs on (llama-server's router loads them by name)."""
    return os.path.abspath(os.path.expanduser(ARGS.models)) if ARGS.models else os.path.join(home(), 'models')


def gguf_models():
    out = []
    d = models_dir()
    try:
        for n in sorted(os.listdir(d)):
            p = os.path.join(d, n)
            if n.lower().endswith('.gguf') and 'mmproj' not in n.lower() and os.path.isfile(p):
                out.append({'name': n, 'size': os.path.getsize(p)})
            elif os.path.isdir(p):
                # A folder with a model and its projector (mmproj — pictures, sound) is one model for llama-server's
                # router, named after the folder (e.g. models/LFM3-Omni-2B/{LFM3-Omni-2B-Q4_0, mmproj-…}.gguf).
                files = [f for f in os.listdir(p) if f.lower().endswith('.gguf') and os.path.isfile(os.path.join(p, f))]
                if any('mmproj' not in f.lower() for f in files):
                    size = sum(os.path.getsize(os.path.join(p, f)) for f in files)
                    out.append({'name': n, 'size': size, 'folder': True, 'vision': any('mmproj' in f.lower() for f in files)})
    except OSError:
        pass
    return out


def builds():
    try:
        return sorted(n for n in os.listdir(os.path.join(home(), 'llama')) if os.path.exists(os.path.join(home(), 'llama', n, 'stitch-build.json')))
    except OSError:
        return []


def device_info():
    total, free = memory()
    info = {
        'name': ARGS.name or (read_json(config_path(), {}) or {}).get('name') or (board_model() if is_android() else None) or socket.gethostname(),
        'platform': platform_name(),
        'arch': platform.machine() or 'unknown',
        'cpu': {'name': cpu_name(), 'cores': os.cpu_count() or 1},
        'ram': {'total': total, 'free': free},
        'worker': VERSION,
        'models': gguf_models(),
        'builds': builds(),
    }
    m = board_model()
    if m:
        info['model'] = m
    g = gpus()
    if g:
        info['gpus'] = g
    b = battery()
    if b:
        info['battery'] = b
    t = temperature()
    if t is not None:
        info['tempC'] = round(t, 1)
    if ARGS.llama_dir or os.environ.get('STITCH_WORKER_LLAMA'):
        info['ownBuild'] = True
    if WIFI['state']:
        info['wifi'] = WIFI['state']
    return info


# ─── The link to the PC ──────────────────────────────────────────────────────


class Refused(Exception):
    def __init__(self, status, text):
        Exception.__init__(self, f'{status} {text}')
        self.status = status


def upgrade(pc, path, token, proto, timeout=15):
    """An HTTP upgrade to the PC, then the socket as a plain byte stream (+ bytes that came with the answer)."""
    u = urlparse(pc)
    s = socket.create_connection((u.hostname, u.port or 80), timeout=timeout)
    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
    s.sendall((f'GET {path} HTTP/1.1\r\nHost: {u.netloc}\r\nAuthorization: Bearer {token}\r\n'
               f'Connection: Upgrade\r\nUpgrade: {proto}\r\nUser-Agent: Stitch-Worker/{VERSION}\r\n\r\n').encode())
    buf = b''
    while b'\r\n\r\n' not in buf:
        chunk = s.recv(4096)
        if not chunk:
            s.close()
            raise ConnectionError('the PC closed the connection')
        buf += chunk
        if len(buf) > 65536:
            s.close()
            raise ConnectionError('bad answer from the PC')
    head, rest = buf.split(b'\r\n\r\n', 1)
    first = head.split(b'\r\n', 1)[0].decode('latin-1').split(' ', 2)
    status = int(first[1]) if len(first) > 1 and first[1].isdigit() else 0
    if status != 101:
        s.close()
        raise Refused(status, first[2] if len(first) > 2 else '')
    s.settimeout(None)
    return s, rest


def splice(a, b):
    """Copy bytes both ways until either side closes; then close both."""
    lock = threading.Lock()
    done = [0]

    def close_both():
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass

    def pump(src, dst):
        try:
            while True:
                data = src.recv(1 << 18)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        with lock:
            done[0] += 1
        close_both()

    for s in (a, b):
        s.settimeout(None)
        try:
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
    threading.Thread(target=pump, args=(a, b), daemon=True).start()
    threading.Thread(target=pump, args=(b, a), daemon=True).start()


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_port(port, proc, seconds):
    end = time.time() + seconds
    while time.time() < end:
        if proc.poll() is not None:
            return False
        try:
            socket.create_connection(('127.0.0.1', port), timeout=1).close()
            return True
        except OSError:
            time.sleep(0.4)
    return False


# ─── llama.cpp builds ────────────────────────────────────────────────────────


def exe(name):
    return name + '.exe' if os.name == 'nt' else name


def find_bin(root, names):
    for dirpath, _dirs, files in os.walk(root):
        for n in names:
            if exe(n) in files:
                return os.path.join(dirpath, exe(n))
    return None


def safe_members(names, dest):
    root = os.path.realpath(dest)
    for n in names:
        p = os.path.realpath(os.path.join(dest, n))
        if not (p == root or p.startswith(root + os.sep)):
            raise ValueError(f'unsafe path in the archive: {n}')


def extract(archive, dest):
    if archive.endswith('.zip'):
        with zipfile.ZipFile(archive) as z:
            safe_members(z.namelist(), dest)
            z.extractall(dest)
    else:
        with tarfile.open(archive, 'r:*') as t:
            if hasattr(tarfile, 'data_filter'):
                t.extractall(dest, filter='data')
            else:
                safe_members([m.name for m in t.getmembers()], dest)
                for m in t.getmembers():
                    if m.issym() or m.islnk():
                        target = os.path.realpath(os.path.join(dest, os.path.dirname(m.name), m.linkname))
                        if not target.startswith(os.path.realpath(dest) + os.sep):
                            raise ValueError(f'unsafe link in the archive: {m.name}')
                t.extractall(dest)


def download(url, dest, sha256, size, progress, headers=None):
    part = dest + '.part'
    req = urllib.request.Request(url, headers={'User-Agent': f'Stitch-Worker/{VERSION}', **(headers or {})})
    h = hashlib.sha256()
    got = 0
    with urllib.request.urlopen(req, timeout=60) as r, open(part, 'wb') as f:
        total = int(r.headers.get('Content-Length') or size or 0)
        last = 0
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
            h.update(chunk)
            got += len(chunk)
            if total and time.time() - last > 0.7:
                last = time.time()
                progress(got / total)
    if sha256 and h.hexdigest() != sha256.lower():
        os.remove(part)
        raise ValueError(f'{os.path.basename(dest)} didn’t match its SHA-256 — not used')
    os.replace(part, dest)


def fetch_build_file(f, tag, dest, progress, source):
    """One file of the build: from the PC (it keeps a copy for devices — no internet needed), else from GitHub."""
    name = os.path.basename(f['name'])
    tries = []
    if f.get('pc') and source:
        pc, token = source
        tries.append((f'{pc.rstrip("/")}/api/worker/build/{quote(tag)}/{quote(name)}', {'Authorization': f'Bearer {token}'}, 'the PC'))
    url = f.get('url') or ''
    if url.startswith(RELEASES):
        tries.append((url, None, 'github.com'))
    if not tries:
        raise ValueError('builds come from the PC or github.com/ggml-org/llama.cpp only')
    err = None
    for u, h, where in tries:
        try:
            log(f'getting {name} from {where}')
            download(u, dest, f.get('sha256'), f.get('size', 0), progress, h)
            return
        except Exception as e:  # the next source, then give up
            err = e
            log(f'{name} from {where}: {e}')
    raise err


def ensure_build(build, progress, source=None):
    """The directory with rpc-server + llama-server for the PC's exact llama.cpp build."""
    own = ARGS.llama_dir or os.environ.get('STITCH_WORKER_LLAMA')
    if own:
        return os.path.abspath(os.path.expanduser(own))
    tag = build.get('tag') or ''
    if not tag or any(c in tag for c in '/\\.') or len(tag) > 40:
        raise ValueError('bad llama.cpp build tag')
    root = os.path.join(home(), 'llama', tag)
    marker = read_json(os.path.join(root, 'stitch-build.json'))
    if marker and os.path.exists(os.path.join(root, marker.get('bin', ''))):
        return os.path.dirname(os.path.join(root, marker['bin']))
    files = build.get('files') or []
    if not files:
        raise ValueError(f'llama.cpp {tag} isn’t on this device and the PC didn’t say where to get it')
    work = os.path.join(home(), 'llama', f'{tag}.download')
    os.makedirs(work, exist_ok=True)
    tmp = root + '.tmp'
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    total = sum(f.get('size', 0) for f in files) or 1
    done = 0
    for f in files:
        name = os.path.basename(f['name'])
        dest = os.path.join(work, name)
        try:
            fetch_build_file(f, tag, dest, lambda p, base=done, n=f.get('size', 0): progress((base + p * n) / total), source)
        except Exception as e:
            raise RuntimeError(f'Couldn’t get llama.cpp {tag}: {e}')
        done += f.get('size', 0)
        extract(dest, tmp)
    rpc = find_bin(tmp, ['ggml-rpc-server', 'rpc-server'])
    if not rpc:
        raise ValueError(f'llama.cpp {tag} for this device has no rpc-server')
    bindir = os.path.dirname(rpc)
    # CUDA runtime libraries unpack beside the build (or a folder of their own): every library next to the programs.
    for dirpath, _d, names in os.walk(tmp):
        if dirpath == bindir:
            continue
        for n in names:
            if n.endswith(('.dll', '.so')) or '.so.' in n or n.endswith('.dylib'):
                if not os.path.exists(os.path.join(bindir, n)):
                    shutil.copy2(os.path.join(dirpath, n), os.path.join(bindir, n))
    if os.name != 'nt':
        for n in os.listdir(bindir):
            p = os.path.join(bindir, n)
            if os.path.isfile(p):
                os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR | stat.S_IXGRP)
    write_json(os.path.join(tmp, 'stitch-build.json'), {'tag': tag, 'files': [f['name'] for f in files], 'bin': os.path.relpath(rpc, tmp), 'at': int(time.time())})
    shutil.rmtree(root, ignore_errors=True)
    os.replace(tmp, root)
    shutil.rmtree(work, ignore_errors=True)
    # Older builds go (the PC moves on to the newest one).
    for old in builds():
        if old != tag:
            shutil.rmtree(os.path.join(home(), 'llama', old), ignore_errors=True)
    marker = read_json(os.path.join(root, 'stitch-build.json'))
    return os.path.dirname(os.path.join(root, marker['bin']))


def lib_env(bindir):
    env = dict(os.environ)
    for key in ('LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH'):
        env[key] = bindir + (os.pathsep + env[key] if env.get(key) else '')
    if os.name == 'nt':
        env['PATH'] = bindir + os.pathsep + env.get('PATH', '')
    return env


# ─── What it runs for the PC ─────────────────────────────────────────────────


class Service:
    def __init__(self, kind):
        self.kind = kind
        self.proc = None
        self.port = 0
        self.state = 'off'
        self.tag = None
        self.progress = None
        self.error = None
        self.lock = threading.Lock()
        self.used = time.time()

    def view(self):
        out = {'state': self.state}
        for k in ('tag', 'progress', 'error'):
            v = getattr(self, k)
            if v is not None:
                out[k] = v
        return out

    def running(self):
        return self.proc is not None and self.proc.poll() is None

    def stop(self):
        p = self.proc
        self.proc = None
        if p and p.poll() is None:
            p.terminate()
            try:
                p.wait(8)
            except subprocess.TimeoutExpired:
                p.kill()
        self.state = 'off'
        self.progress = None


class Worker:
    def __init__(self, cfg):
        self.cfg = cfg
        self.sock = None
        self.send_lock = threading.Lock()
        self.rpc = Service('rpc')
        self.llm = Service('llm')
        self.build = None
        self.policy = {}
        self.closing = False
        self.updating = False

    # ── wire ──

    def send(self, obj):
        s = self.sock
        if not s:
            return
        data = (json.dumps(obj) + '\n').encode()
        with self.send_lock:
            try:
                s.sendall(data)
            except OSError:
                pass

    def svc(self, s):
        self.send({'t': 'svc', 'kind': s.kind, 'svc': s.view()})

    # ── limits ──

    def refusal(self):
        """Why this device shouldn't take more work right now (the PC's limits for it), else None."""
        p = self.policy or {}
        b = battery()
        if p.get('onlyCharging', True) and b and not b['charging']:
            return f'on battery ({round(b["level"] * 100)}%) — it lends only while charging'
        t = temperature()
        if t is not None and t >= p.get('maxTempC', 75):
            return f'too warm ({round(t)} °C)'
        return None

    def guard(self):
        """Every 10 s: report, and step back from what the limits no longer allow."""
        while not self.closing:
            time.sleep(10)
            if not self.sock:
                continue
            t = temperature()
            hot = t is not None and t >= (self.policy or {}).get('maxTempC', 75) + 8
            if hot and (self.rpc.running() or self.llm.running()):
                log(f'{round(t)} °C — stopping what it runs for the PC to cool down')
                for s in (self.rpc, self.llm):
                    if s.running():
                        s.stop()
                        s.error = f'stopped at {round(t)} °C'
                        self.svc(s)
            if self.llm.running() and time.time() - self.llm.used > 30 * 60:
                self.llm.stop()
                self.svc(self.llm)
            self.send({'t': 'info', 'info': device_info()})

    # ── services ──

    def start_rpc(self, args):
        s = self.rpc
        with s.lock:
            why = self.refusal()
            if why:
                raise RuntimeError(f'This device is {why}')
            if s.running() and s.tag == args.get('tag'):
                return {'port': s.port}
            s.stop()
            s.tag = args.get('tag')
            s.error = None
            s.state = 'installing'
            self.svc(s)
            try:
                bindir = ensure_build(args, lambda p: (setattr(s, 'progress', round(p, 3)), self.svc(s)), (self.cfg['pc'], self.cfg['token']))
            except Exception as e:
                s.state = 'error'
                s.error = str(e)
                self.svc(s)
                raise
            s.progress = None
            s.state = 'starting'
            self.svc(s)
            rpc = find_bin(bindir, ['ggml-rpc-server', 'rpc-server'])
            s.port = free_port()
            cache = os.path.join(home(), 'rpc-cache')
            os.makedirs(cache, exist_ok=True)
            env = lib_env(bindir)
            env['LLAMA_CACHE'] = cache
            cmd = [rpc, '-H', '127.0.0.1', '-p', str(s.port), '-c']
            threads = ARGS.threads or args.get('threads')
            if threads:
                cmd += ['-t', str(threads)]
            log('starting', ' '.join(cmd))
            out = open(os.path.join(home(), 'logs', 'rpc-server.log'), 'ab')
            s.proc = subprocess.Popen(cmd, cwd=bindir, env=env, stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
            if not wait_port(s.port, s.proc, 60):
                s.stop()
                s.state = 'error'
                s.error = 'rpc-server didn’t start — see logs/rpc-server.log on this device'
                self.svc(s)
                raise RuntimeError(s.error)
            s.state = 'running'
            self.svc(s)
            return {'port': s.port}

    def start_llm(self):
        s = self.llm
        with s.lock:
            if s.running():
                return s.port
            if not (self.policy or {}).get('jobs', True):
                raise RuntimeError('Whole jobs are off for this device')
            why = self.refusal()
            if why:
                raise RuntimeError(f'This device is {why}')
            if not self.build and not (ARGS.llama_dir or os.environ.get('STITCH_WORKER_LLAMA')):
                raise RuntimeError('The PC hasn’t said which llama.cpp build to use yet')
            s.error = None
            s.state = 'installing'
            self.svc(s)
            try:
                bindir = ensure_build(self.build or {}, lambda p: (setattr(s, 'progress', round(p, 3)), self.svc(s)), (self.cfg['pc'], self.cfg['token']))
            except Exception as e:
                s.state = 'error'
                s.error = str(e)
                self.svc(s)
                raise
            server = find_bin(bindir, ['llama-server'])
            if not server:
                s.state = 'error'
                s.error = 'this llama.cpp build has no llama-server'
                self.svc(s)
                raise RuntimeError(s.error)
            models = models_dir()
            os.makedirs(models, exist_ok=True)
            s.tag = (self.build or {}).get('tag')
            s.port = free_port()
            s.state = 'starting'
            self.svc(s)
            cmd = [server, '--models-dir', models, '--models-max', '1', '--host', '127.0.0.1', '--port', str(s.port), '--sleep-idle-seconds', '600', '--no-webui']
            threads = ARGS.threads or (self.policy or {}).get('threads')
            if threads:
                cmd += ['-t', str(threads)]
            log('starting', ' '.join(cmd))
            out = open(os.path.join(home(), 'logs', 'llama-server.log'), 'ab')
            s.proc = subprocess.Popen(cmd, cwd=bindir, env=lib_env(bindir), stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
            if not wait_port(s.port, s.proc, 90):
                s.stop()
                s.state = 'error'
                s.error = 'llama-server didn’t start — see logs/llama-server.log on this device'
                self.svc(s)
                raise RuntimeError(s.error)
            s.state = 'running'
            s.used = time.time()
            self.svc(s)
            return s.port

    # ── requests from the PC ──

    def handle(self, msg):
        t = msg.get('t')
        if t == 'ping':
            self.send({'t': 'pong'})
        elif t == 'config':
            self.build = msg.get('build') or self.build
            self.policy = msg.get('policy') or self.policy
            urls = [u for u in (msg.get('urls') or []) if isinstance(u, str) and u.startswith('http://')][:12]
            if urls and urls != self.cfg.get('urls'):
                self.cfg['urls'] = urls
                write_json(config_path(), self.cfg, private=True)
            if 'wifi' in msg:
                threading.Thread(target=remember_wifi, args=(self.cfg, msg.get('wifi')), daemon=True).start()
            w = msg.get('worker')
            if isinstance(w, dict) and newer(str(w.get('version', '')), VERSION) and not self.updating:
                self.updating = True
                threading.Thread(target=self.self_update, args=(w,), daemon=True).start()
            if self.llm.running() and not self.policy.get('jobs', True):
                self.llm.stop()
                self.svc(self.llm)
        elif t == 'open':
            threading.Thread(target=self.open_pipe, args=(msg.get('pipe'), msg.get('to')), daemon=True).start()
        elif t == 'req':
            threading.Thread(target=self.request, args=(msg,), daemon=True).start()

    def request(self, msg):
        rid = msg.get('id')
        op = msg.get('op')
        try:
            if op == 'rpc.start':
                data = self.start_rpc(msg.get('args') or {})
            elif op == 'rpc.stop':
                self.rpc.stop()
                self.svc(self.rpc)
                data = {}
            elif op == 'llm.stop':
                self.llm.stop()
                self.svc(self.llm)
                data = {}
            elif op == 'info':
                data = device_info()
            elif op == 'unpair':
                data = {}
                self.send({'t': 'res', 'id': rid, 'ok': True, 'data': data})
                log('Removed from Stitch on the PC — forgetting it')
                self.forget()
                return
            else:
                raise RuntimeError(f'unknown request {op}')
            self.send({'t': 'res', 'id': rid, 'ok': True, 'data': data})
        except Exception as e:
            log(f'{op} failed: {e}')
            self.send({'t': 'res', 'id': rid, 'error': str(e)})

    def open_pipe(self, pipe, to):
        try:
            if to == 'rpc':
                if not self.rpc.running():
                    raise RuntimeError('rpc-server isn’t running')
                port = self.rpc.port
            elif to == 'llm':
                port = self.start_llm()
                self.llm.used = time.time()
            else:
                raise RuntimeError(f'nothing called {to}')
            local = socket.create_connection(('127.0.0.1', port), timeout=10)
        except Exception as e:
            self.send({'t': 'pipe-failed', 'pipe': pipe, 'error': str(e)})
            return
        try:
            remote, rest = upgrade(self.cfg['pc'], f'/api/worker/pipe?id={quote(str(pipe))}', self.cfg['token'], 'stitch-pipe')
        except Exception as e:
            local.close()
            log(f'pipe {to}: {e}')
            return
        if rest:
            local.sendall(rest)
        splice(local, remote)

    def self_update(self, w):
        """A newer worker ships with Stitch on the PC: take it from there (SHA-256 checked) and start again on it.
        Only an installed copy (the one in this device's Stitch Worker folder) replaces itself."""
        me = os.path.abspath(__file__)
        if os.path.dirname(me) != home() or os.environ.get('STITCH_WORKER_NO_UPDATE') == '1':
            return
        try:
            req = urllib.request.Request(self.cfg['pc'].rstrip('/') + '/api/worker/stitch_worker.py', headers={'User-Agent': f'Stitch-Worker/{VERSION}'})
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read(4 * 1024 * 1024)
            if hashlib.sha256(data).hexdigest() != str(w.get('sha256', '')).lower():
                raise ValueError('it didn’t match its SHA-256')
            tmp = me + '.new'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, me)
        except Exception as e:
            log(f'couldn’t update to {w.get("version")}: {e}')
            return
        log(f'updated to Stitch Worker {w.get("version")} from the PC — starting again')
        for s in (self.rpc, self.llm):
            s.stop()
        try:
            if self.sock:
                self.sock.close()
        except OSError:
            pass
        os.execv(sys.executable, [sys.executable, me] + sys.argv[1:])

    def forget(self):
        self.closing = True
        forget_wifi(self.cfg)
        stops = [threading.Thread(target=s.stop) for s in (self.rpc, self.llm)]
        for t in stops:
            t.start()
        for t in stops:
            t.join(10)
        try:
            os.remove(config_path())
        except OSError:
            pass
        os._exit(0)

    # ── staying linked ──

    def connect(self):
        """The link, at the PC's last address, any other it has, or the one it answers a broadcast from."""
        tried = []
        first_err = None
        for pc in [self.cfg['pc']] + [u for u in (self.cfg.get('urls') or []) if u != self.cfg['pc']]:
            tried.append(pc)
            try:
                return pc, upgrade(pc, '/api/worker/link', self.cfg['token'], 'stitch-worker', timeout=6)
            except Refused:
                raise
            except (OSError, ConnectionError) as e:
                first_err = first_err or e
        found = find_pc(self.cfg.get('pcId'), self.cfg['pc'])
        if found and found not in tried:
            log(f'found the PC at {found}')
            return found, upgrade(found, '/api/worker/link', self.cfg['token'], 'stitch-worker')
        raise first_err or ConnectionError('the PC isn’t reachable')

    def session(self):
        pc, (s, rest) = self.connect()
        if pc != self.cfg['pc']:
            self.cfg['pc'] = pc
            write_json(config_path(), self.cfg, private=True)
        s.settimeout(45)
        self.sock = s
        log(f'linked to {self.cfg.get("pcName") or self.cfg["pc"]}')
        self.send({'t': 'hello', 'info': device_info(), 'services': {'rpc': self.rpc.view(), 'llm': self.llm.view()}})
        buf = rest
        try:
            while True:
                while b'\n' in buf:
                    line, buf = buf.split(b'\n', 1)
                    if line.strip():
                        try:
                            self.handle(json.loads(line))
                        except ValueError:
                            pass
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
                if len(buf) > 4 * 1024 * 1024:
                    break
        finally:
            self.sock = None
            try:
                s.close()
            except OSError:
                pass

    def run(self):
        threading.Thread(target=self.guard, daemon=True).start()
        wait = 2
        while not self.closing:
            try:
                self.session()
                wait = 2
                log('the PC went away — trying again')
            except Refused as e:
                if e.status == 401:
                    log('Stitch on the PC no longer knows this device (it was removed there). Pair it again with a new code.')
                    for sv in (self.rpc, self.llm):
                        sv.stop()
                    sys.exit(2)
                log(f'the PC refused the link ({e}) — trying again')
            except (OSError, ConnectionError) as e:
                log(f'can’t reach the PC ({e}) — trying again in {wait} s')
            # The PC is gone: nothing runs for it until it's back.
            if self.rpc.running():
                self.rpc.stop()
            time.sleep(wait)
            wait = min(60, wait * 2)


# ─── Commands ────────────────────────────────────────────────────────────────


def newer(a, b):
    """Is version a newer than b? ('1.10.0' > '1.9.2')"""
    try:
        return tuple(int(x) for x in a.split('.')) > tuple(int(x) for x in b.split('.'))
    except ValueError:
        return False


def find_pc(pc_id, last):
    """Ask the network where the PC is (its address changed, or it hosts its own Wi-Fi now): it answers its id."""
    if not pc_id:
        return None
    port = int(os.environ.get('STITCH_BEACON_PORT') or BEACON_PORT)
    msg = json.dumps({'app': 'stitch', 't': 'where', 'id': pc_id}).encode()
    targets = {'255.255.255.255'}
    host = urlparse(last).hostname or ''
    parts = host.split('.')
    if len(parts) == 4 and all(x.isdigit() for x in parts):
        targets.add('.'.join(parts[:3] + ['255']))
    if os.environ.get('STITCH_BEACON_PORT'):
        targets.add('127.0.0.1')
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        s.settimeout(1.5)
        for _ in range(2):
            for t in targets:
                try:
                    s.sendto(msg, (t, port))
                except OSError:
                    pass
            end = time.time() + 1.5
            while time.time() < end:
                try:
                    data, (ip, _p) = s.recvfrom(2048)
                except socket.timeout:
                    break
                except OSError:
                    return None
                try:
                    a = json.loads(data)
                except ValueError:
                    continue
                if a.get('app') == 'stitch' and a.get('t') == 'pc' and a.get('id') == pc_id and isinstance(a.get('port'), int):
                    return f'http://{ip}:{a["port"]}'
    finally:
        s.close()
    return None


# ─── The PC's own Wi-Fi ──────────────────────────────────────────────────────

WIFI = {'state': None, 'key': None}


def wifi_dry():
    return os.environ.get('STITCH_WORKER_WIFI_DRYRUN') == '1'


def remember_wifi(cfg, wifi):
    """Remember the network the PC hosts when there's no router, as a last resort: joined only when nothing else is."""
    try:
        if not wifi:
            forget_wifi(cfg)
            return
        ssid, pw = str(wifi.get('ssid', '')), str(wifi.get('pass', ''))
        if not ssid.startswith('Stitch-') or len(ssid) > 48 or not all(c.isalnum() or c == '-' for c in ssid) or not (8 <= len(pw) <= 63 and pw.isalnum()):
            return
        key = hashlib.sha256(f'{ssid}\n{pw}'.encode()).hexdigest()
        if cfg.get('wifi') == key:
            WIFI['state'] = WIFI['state'] or 'known'
            return
        name = f'stitch-{cfg.get("pcId") or "pc"}'[:32]
        if wifi_dry():
            log(f'(dry run) would remember {ssid} as a last-resort network')
            WIFI['state'] = 'known'
        elif is_android():
            WIFI['state'] = 'unsupported'
        elif sys.platform.startswith('linux') and shutil.which('nmcli'):
            exists = subprocess.run(['nmcli', '-t', '-f', 'NAME', 'connection', 'show'], capture_output=True, text=True, timeout=20).stdout.split('\n')
            args = ['ssid', ssid, 'wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', pw, 'connection.autoconnect', 'yes', 'connection.autoconnect-priority', '-50']
            cmd = ['nmcli', 'connection', 'modify', name] + args if name in exists else ['nmcli', 'connection', 'add', 'type', 'wifi', 'con-name', name, 'ifname', '*'] + args
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            WIFI['state'] = 'known' if r.returncode == 0 else f'not allowed: {(r.stderr or r.stdout).strip()[:120]}'
        elif os.name == 'nt':
            WIFI['state'] = windows_wifi(ssid, pw)
        elif sys.platform == 'darwin':
            dev = None
            out = subprocess.run(['networksetup', '-listallhardwareports'], capture_output=True, text=True, timeout=20).stdout.split('\n')
            for i, line in enumerate(out):
                if line.strip() in ('Hardware Port: Wi-Fi', 'Hardware Port: AirPort') and i + 1 < len(out):
                    dev = out[i + 1].split(':', 1)[-1].strip()
            if not dev:
                WIFI['state'] = 'no Wi-Fi'
            else:
                r = subprocess.run(['networksetup', '-addpreferredwirelessnetworkatindex', dev, ssid, '999', 'WPA2', pw], capture_output=True, text=True, timeout=30)
                WIFI['state'] = 'known' if r.returncode == 0 else 'needs an administrator — join it by hand when there’s no router'
        else:
            WIFI['state'] = 'unsupported'
        if WIFI['state'] == 'known':
            cfg['wifi'] = key
            cfg['wifiSsid'] = ssid
            write_json(config_path(), cfg, private=True)
            log(f'remembered {ssid} — joined only when there’s no other network')
    except Exception as e:
        WIFI['state'] = f'failed: {str(e)[:120]}'


def windows_wifi(ssid, pw):
    xml = ('<?xml version="1.0"?>\n<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">'
           f'<name>{ssid}</name><SSIDConfig><SSID><name>{ssid}</name></SSID></SSIDConfig><connectionType>ESS</connectionType>'
           '<connectionMode>auto</connectionMode><autoSwitch>false</autoSwitch><MSM><security><authEncryption>'
           '<authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption>'
           f'<sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>{pw}</keyMaterial></sharedKey>'
           '</security></MSM></WLANProfile>')
    path = os.path.join(home(), f'wifi-{os.getpid()}.xml')
    try:
        with open(path, 'w', encoding='utf-8') as f:
            f.write(xml)
        r = subprocess.run(['netsh', 'wlan', 'add', 'profile', f'filename={path}', 'user=current'], capture_output=True, text=True, timeout=30)
        return 'known' if r.returncode == 0 else 'no Wi-Fi'
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


def forget_wifi(cfg):
    ssid = cfg.get('wifiSsid')
    if not ssid:
        return
    name = f'stitch-{cfg.get("pcId") or "pc"}'[:32]
    if not wifi_dry():
        try:
            if sys.platform.startswith('linux') and shutil.which('nmcli'):
                subprocess.run(['nmcli', 'connection', 'delete', name], capture_output=True, timeout=20)
            elif os.name == 'nt':
                subprocess.run(['netsh', 'wlan', 'delete', 'profile', f'name={ssid}'], capture_output=True, timeout=20)
        except Exception:
            pass
    cfg.pop('wifi', None)
    cfg.pop('wifiSsid', None)
    WIFI['state'] = None
    write_json(config_path(), cfg, private=True)
    log(f'forgot {ssid}')


def cmd_pair(a):
    pc = a.pc.rstrip('/')
    if not pc.startswith('http://') and not pc.startswith('https://'):
        pc = 'http://' + pc
    code = ''.join(c for c in a.code if c.isdigit())
    body = json.dumps({'code': code, 'info': device_info()}).encode()
    req = urllib.request.Request(pc + '/api/worker/pair', data=body, headers={'Content-Type': 'application/json', 'User-Agent': f'Stitch-Worker/{VERSION}'}, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get('error')
        except ValueError:
            msg = None
        print(f'Stitch said no: {msg or e}')
        sys.exit(1)
    except OSError as e:
        print(f'Couldn’t reach Stitch at {pc}: {e}')
        sys.exit(1)
    cfg = {'pc': pc, 'id': data['id'], 'token': data['token'], 'pcName': data.get('pcName'), 'pcId': data.get('pcId'), 'name': a.name or (read_json(config_path(), {}) or {}).get('name')}
    write_json(config_path(), cfg, private=True)
    print(f'Paired with {cfg["pcName"] or pc}. It can use this device now (Settings → Computers → Devices on the PC).')


def load_config():
    cfg = read_json(config_path())
    if not cfg or not cfg.get('token'):
        print(f'Not paired yet — run: python3 {sys.argv[0]} pair http://<pc>:47847 <code>  (the code Stitch shows in Settings → Computers → Devices)')
        sys.exit(1)
    return cfg


def cmd_run(_a):
    cfg = load_config()
    log(f'Stitch Worker {VERSION} on {platform_name()} {platform.machine()} — lending to {cfg.get("pcName") or cfg["pc"]}')
    Worker(cfg).run()


def cmd_status(_a):
    cfg = read_json(config_path())
    print(json.dumps({'paired': bool(cfg and cfg.get('token')), 'pc': cfg and cfg.get('pc'), 'pcName': cfg and cfg.get('pcName'), 'device': device_info()}, indent=2))


def cmd_unpair(_a):
    try:
        os.remove(config_path())
        print('Forgotten. Remove it on the PC too (Settings → Computers → Devices) if it’s still listed.')
    except OSError:
        print('It wasn’t paired.')


def cmd_service(_a):
    load_config()
    me = os.path.abspath(__file__)
    py = sys.executable or 'python3'
    extra = []
    for flag, v in (('--dir', ARGS.dir), ('--llama-dir', ARGS.llama_dir), ('--models', ARGS.models), ('--name', ARGS.name), ('--threads', ARGS.threads)):
        if v:
            extra += [flag, str(v)]
    argv = [py, me] + extra + ['run']
    if is_android():
        boot = os.path.expanduser('~/.termux/boot')
        os.makedirs(boot, exist_ok=True)
        path = os.path.join(boot, 'stitch-worker')
        with open(path, 'w', encoding='utf-8') as f:
            f.write('#!/data/data/com.termux/files/usr/bin/sh\ntermux-wake-lock\n' + ' '.join(f"'{x}'" for x in argv) + ' >/dev/null 2>&1 &\n')
        os.chmod(path, 0o755)
        subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, start_new_session=True)
        print('Running in the background. With the Termux:Boot app it starts again when the phone does; keep Termux allowed to run in the background.')
        return
    if sys.platform.startswith('linux') and shutil.which('systemctl'):
        unit = os.path.expanduser('~/.config/systemd/user/stitch-worker.service')
        os.makedirs(os.path.dirname(unit), exist_ok=True)
        with open(unit, 'w', encoding='utf-8') as f:
            f.write('[Unit]\nDescription=Stitch Worker\nAfter=network-online.target\n\n[Service]\n'
                    f'ExecStart={" ".join(argv)}\nRestart=always\nRestartSec=5\nNice=5\n\n[Install]\nWantedBy=default.target\n')
        subprocess.run(['systemctl', '--user', 'daemon-reload'])
        r = subprocess.run(['systemctl', '--user', 'enable', 'stitch-worker'])
        # restart, not start: run again (an update), it moves on to the new script.
        r = subprocess.run(['systemctl', '--user', 'restart', 'stitch-worker']) if r.returncode == 0 else r
        if r.returncode == 0:
            print('Started, and it starts with this device. To keep it running without anyone signed in: sudo loginctl enable-linger $USER')
            return
    if sys.platform == 'darwin':
        plist = os.path.expanduser('~/Library/LaunchAgents/ai.stitch.worker.plist')
        os.makedirs(os.path.dirname(plist), exist_ok=True)
        args = ''.join(f'<string>{x}</string>' for x in argv)
        with open(plist, 'w', encoding='utf-8') as f:
            f.write('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
                    f'<plist version="1.0"><dict><key>Label</key><string>ai.stitch.worker</string><key>ProgramArguments</key><array>{args}</array>'
                    '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n')
        subprocess.run(['launchctl', 'unload', plist], capture_output=True)
        subprocess.run(['launchctl', 'load', '-w', plist])
        print('Started, and it starts when you sign in.')
        return
    if sys.platform == 'win32':
        pyw = os.path.join(os.path.dirname(py), 'pythonw.exe')
        runner = pyw if os.path.exists(pyw) else py
        tr = ' '.join(f'"{x}"' for x in [runner] + argv[1:])
        subprocess.run(['schtasks', '/Create', '/F', '/SC', 'ONLOGON', '/TN', 'Stitch Worker', '/TR', tr], capture_output=True)
        subprocess.Popen([runner] + argv[1:], creationflags=0x00000008 | 0x00000200, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print('Started, and it starts when you sign in.')
        return
    subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, start_new_session=True)
    print(f'Running in the background. To start it with the device, run this at boot: {" ".join(argv)}')


def main():
    global ARGS
    # A Windows console or pipe in cp1252 can't print "→" / "—": never die on a character.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors='replace', **({} if stream.isatty() else {'encoding': 'utf-8'}))
        except (AttributeError, ValueError):
            pass
    p = argparse.ArgumentParser(prog='stitch_worker.py', description='Lend this device to Stitch on your PC.')
    p.add_argument('--dir')
    p.add_argument('--llama-dir')
    p.add_argument('--models')
    p.add_argument('--name')
    p.add_argument('--threads', type=int)
    sub = p.add_subparsers(dest='cmd')
    pp = sub.add_parser('pair')
    pp.add_argument('pc')
    pp.add_argument('code')
    for n in ('run', 'status', 'unpair', 'service'):
        sub.add_parser(n)
    ARGS = p.parse_args()
    {'pair': cmd_pair, 'run': cmd_run, 'status': cmd_status, 'unpair': cmd_unpair, 'service': cmd_service}.get(ARGS.cmd or 'run', cmd_run)(ARGS)


if __name__ == '__main__':
    main()
