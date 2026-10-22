// VoiceStudio's install, done the way its own desktop app does it — but driven by Stitch:
//  1. the official Windows release (pinned version, SHA-256 from its SHA256SUMS.txt), resumable;
//  2. its payload: the NSIS installer stores `app-64.7z` uncompressed, so the 7z is cut out of the .exe (found by its
//     signature, checked by its start-header CRC) and unpacked with Windows' own tar (libarchive reads 7z) — nothing
//     of the installer runs;
//  3. its Python runtime: the sources staged into a project folder and `uv sync --frozen` with the uv it bundles
//     (Python 3.11 managed by uv, ≈ 9 GiB), plus the cuDNN 8 libraries its transcription needs on NVIDIA GPUs;
//  4. a check that the runtime imports, then `current.json`.
// Nothing here modifies VoiceStudio's files; its UI is copied out of its app.asar as it is.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { open, rename, rm, statfs } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import { VOICESTUDIO_RELEASE, VOICESTUDIO_REPO, type VoiceStudioPhase } from '@shared/voicestudio'
import { appDir, currentFile, downloadsDir, engineDir, projectDir, runtimeRoot, venvPython, type Current } from './paths'

export interface InstallHooks {
  phase(p: VoiceStudioPhase, label?: string): void
  progress(done: number, total?: number, label?: string): void
  log(line: string): void
  signal: AbortSignal
}

/** The runtime files VoiceStudio's own installer copies into its project (runtime-project.ts SOURCES). */
const SOURCES = ['backend', 'omnivoice', 'pyproject.toml', 'uv.lock', 'README.md', 'LICENSE']
/** Everything of the release Stitch keeps (the rest — Electron, its main process — isn't needed). */
const KEEP = [...SOURCES, 'tools']
/** VoiceStudio's runtime stamp scheme, so a runtime made by either one is recognised by both. */
const RUNTIME_SCHEMA = 'electron-runtime-v2-cudnn8'
const CUDNN8_COMPAT_PIN = 'nvidia-cudnn-cu12==8.9.7.29'
const CUDNN8_PROBE = 'VOICESTUDIO_CUDNN8_PROBE='
const IMPORT_CHECK = 'import fastapi, uvicorn, omnivoice, faster_whisper, sentencepiece'

const releaseUrl = (file: string): string => `https://github.com/${VOICESTUDIO_REPO}/releases/download/${VOICESTUDIO_RELEASE.tag}/${file}`

export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of ['PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'UV_PROJECT_ENVIRONMENT', 'CUDA_VISIBLE_DEVICES']) delete env[k]
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v
  return env
}

export async function dependencyStamp(dir: string): Promise<string> {
  const h = createHash('sha256')
  h.update(RUNTIME_SCHEMA)
  for (const f of ['pyproject.toml', 'uv.lock']) h.update(readFileSync(join(dir, f)))
  return h.digest('hex')
}

export async function freeBytes(dir: string): Promise<number | undefined> {
  // statfs needs a folder that exists: walk up to one.
  let d = dir
  for (let i = 0; i < 8 && !existsSync(d); i++) d = dirname(d)
  try {
    const s = await statfs(d)
    return s.bavail * s.bsize
  } catch {
    return undefined
  }
}

/** Run a program, its output lines to `onLine`; rejects on a non-zero exit or when the install is cancelled. */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal: AbortSignal; onLine?: (line: string) => void; timeoutMs?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? cleanEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    const tail: string[] = []
    let out = ''
    let buf = ''
    const feed = (chunk: Buffer, keep: boolean): void => {
      const s = chunk.toString('utf8')
      if (keep) out += s
      buf += s
      const lines = buf.split(/\r?\n|\r/)
      buf = lines.pop() ?? ''
      for (const l of lines) {
        const line = l.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd()
        if (!line.trim()) continue
        tail.push(line)
        if (tail.length > 30) tail.shift()
        opts.onLine?.(line)
      }
    }
    child.stdout?.on('data', (c: Buffer) => feed(c, true))
    child.stderr?.on('data', (c: Buffer) => feed(c, false))
    const kill = (): void => {
      if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    }
    opts.signal.addEventListener('abort', kill, { once: true })
    const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : undefined
    child.on('error', (err) => {
      if (timer) clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      opts.signal.removeEventListener('abort', kill)
      if (opts.signal.aborted) reject(new Error('Cancelled'))
      else if (code === 0) resolve(out)
      else reject(new Error(`${tail.slice(-6).join('\n') || `exited with code ${code}`}`))
    })
  })
}

// ─── 1. Download ─────────────────────────────────────────────────────────────

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256')
  await pipeline(createReadStream(file), h)
  return h.digest('hex')
}

async function download(h: InstallHooks): Promise<string> {
  const dir = downloadsDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, VOICESTUDIO_RELEASE.file)
  const total = VOICESTUDIO_RELEASE.size
  if (existsSync(file) && statSync(file).size === total && (await sha256File(file)) === VOICESTUDIO_RELEASE.sha256) return file
  const part = `${file}.part`
  let have = existsSync(part) ? statSync(part).size : 0
  if (have > total) {
    await rm(part, { force: true })
    have = 0
  }
  h.phase('download', `VoiceStudio ${VOICESTUDIO_RELEASE.version} from GitHub`)
  if (have < total) {
    const res = await fetch(releaseUrl(VOICESTUDIO_RELEASE.file), { redirect: 'follow', headers: have ? { range: `bytes=${have}-` } : {}, signal: h.signal })
    if (!res.ok || !res.body) throw new Error(`The download failed (HTTP ${res.status})`)
    // A server that ignores the range sends the whole file again.
    if (have && res.status !== 206) have = 0
    let got = have
    let last = 0
    const body = Readable.fromWeb(res.body as never)
    body.on('data', (c: Buffer) => {
      got += c.length
      const now = Date.now()
      if (now - last > 250) {
        last = now
        h.progress(got, total)
      }
    })
    await pipeline(body, createWriteStream(part, { flags: have ? 'a' : 'w' }), { signal: h.signal })
    h.progress(got, total)
  }
  const sum = await sha256File(part)
  if (sum !== VOICESTUDIO_RELEASE.sha256) {
    await rm(part, { force: true })
    throw new Error('The download doesn’t match the release’s checksum — try again.')
  }
  await rename(part, file)
  h.log(`✓ ${VOICESTUDIO_RELEASE.file} (SHA-256 checked)`)
  return file
}

// ─── 2. Unpack ───────────────────────────────────────────────────────────────

const SIG = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])

/** The embedded 7z archive: every signature whose start header checks out; the biggest one is the app. */
async function find7z(exe: string): Promise<{ start: number; length: number }> {
  const size = statSync(exe).size
  const fh = await open(exe, 'r')
  try {
    const found: { start: number; length: number }[] = []
    const CHUNK = 8 * 1024 * 1024
    const buf = Buffer.alloc(CHUNK + SIG.length)
    for (let pos = 0; pos < size; pos += CHUNK) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos)
      let i = buf.indexOf(SIG, 0)
      while (i >= 0 && i < bytesRead) {
        const at = pos + i
        const head = Buffer.alloc(32)
        await fh.read(head, 0, 32, at)
        const crc = head.readUInt32LE(8)
        if (crc32(head.subarray(12, 32)) === crc) {
          const length = 32 + Number(head.readBigUInt64LE(12)) + Number(head.readBigUInt64LE(20))
          if (length > 32 && at + length <= size) found.push({ start: at, length })
        }
        i = buf.indexOf(SIG, i + 1)
      }
    }
    const best = found.sort((a, b) => b.length - a.length)[0]
    if (!best || best.length < 50 * 1024 * 1024) throw new Error('The installer doesn’t hold the app archive Stitch expects — this release may have changed its layout.')
    return best
  } finally {
    await fh.close()
  }
}

/** Electron's fs reads into .asar files as if they were folders, so deleting one needs the plain fs. */
async function removeTree(dir: string): Promise<void> {
  const ofs = createRequire(__filename)('original-fs') as typeof import('node:fs')
  await ofs.promises.rm(dir, { recursive: true, force: true })
}

const TAR = (): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

/**
 * Copy a folder out of an asar archive, read with the plain fs: Electron's own fs can read into .asar files but then
 * keeps the archive open for the rest of the run, so the unpack folder couldn't be deleted. The format (Chromium
 * pickles): u32 4, u32 header size, then the header pickle (u32 payload, u32 JSON length, the JSON); file data starts
 * at 8 + header size, each file at its `offset`; `unpacked` files live beside it in <name>.asar.unpacked.
 */
function copyFromAsar(asar: string, inner: string, to: string): number {
  const ofs = createRequire(__filename)('original-fs') as typeof import('node:fs')
  const fd = ofs.openSync(asar, 'r')
  try {
    const head = Buffer.alloc(16)
    ofs.readSync(fd, head, 0, 16, 0)
    const headerSize = head.readUInt32LE(4)
    const jsonLen = head.readUInt32LE(12)
    const json = Buffer.alloc(jsonLen)
    ofs.readSync(fd, json, 0, jsonLen, 16)
    const base = 8 + headerSize
    type Node = { files?: Record<string, Node>; size?: number; offset?: string; unpacked?: boolean }
    let node = JSON.parse(json.toString('utf8')) as Node
    for (const part of inner.split('/').filter(Boolean)) {
      node = node.files?.[part] as Node
      if (!node) throw new Error(`The app archive has no ${inner}`)
    }
    let n = 0
    const walk = (dir: Node, rel: string): void => {
      const out = join(to, rel)
      mkdirSync(out, { recursive: true })
      for (const [name, f] of Object.entries(dir.files ?? {})) {
        if (f.files) {
          walk(f, join(rel, name))
          continue
        }
        const dst = join(out, name)
        if (f.unpacked) writeFileSync(dst, ofs.readFileSync(join(`${asar}.unpacked`, inner, rel, name)))
        else {
          const buf = Buffer.alloc(f.size ?? 0)
          if (buf.length) ofs.readSync(fd, buf, 0, buf.length, base + Number(f.offset ?? 0))
          writeFileSync(dst, buf)
        }
        n++
      }
    }
    walk(node, '')
    return n
  } finally {
    ofs.closeSync(fd)
  }
}

async function unpack(exe: string, h: InstallHooks): Promise<string> {
  h.phase('unpack', 'Taking the app out of its installer')
  const dest = appDir(VOICESTUDIO_RELEASE.version)
  const staging = join(engineDir(), 'unpack')
  await removeTree(staging)
  mkdirSync(staging, { recursive: true })
  const { start, length } = await find7z(exe)
  const archive = join(staging, 'app-64.7z')
  await pipeline(createReadStream(exe, { start, end: start + length - 1 }), createWriteStream(archive), { signal: h.signal })
  let files = 0
  await run(TAR(), ['-xvf', archive, '-C', staging], {
    signal: h.signal,
    onLine: (l) => {
      if (/^x /.test(l)) h.progress(++files, 520, `${files} files`)
    }
  })
  await rm(archive, { force: true })
  const res = join(staging, 'resources')
  for (const name of [...SOURCES, 'tools']) if (!existsSync(join(res, name))) throw new Error(`The release has no ${name} — this version isn’t one Stitch knows how to run.`)
  await rm(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  for (const name of KEEP) await rename(join(res, name), join(dest, name))
  // Its web UI, exactly as the release ships it (the Electron renderer, which also runs in a plain browser tab).
  const n = copyFromAsar(join(res, 'app.asar'), 'out/renderer', join(dest, 'renderer'))
  h.log(`✓ Unpacked VoiceStudio ${VOICESTUDIO_RELEASE.version} (${files} files, UI ${n} files)`)
  await removeTree(staging)
  return dest
}

// ─── 3. Runtime ──────────────────────────────────────────────────────────────

async function stageSources(app: string, project: string): Promise<void> {
  mkdirSync(project, { recursive: true })
  for (const name of SOURCES) {
    const target = join(project, name)
    await rm(target, { recursive: true, force: true })
    const src = join(app, name)
    if (statSync(src).isDirectory()) copyTree(src, target)
    else writeFileSync(target, readFileSync(src))
  }
}

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.name === '__pycache__') continue
    const s = join(from, e.name)
    const d = join(to, e.name)
    if (e.isDirectory()) copyTree(s, d)
    else writeFileSync(d, readFileSync(s))
  }
}

export async function runtimeReady(app: string, project: string): Promise<boolean> {
  if (existsSync(join(project, '.runtime-installing')) || !existsSync(venvPython(project)) || !existsSync(join(project, '.venv', 'pyvenv.cfg'))) return false
  try {
    return readFileSync(join(project, '.runtime-ready'), 'utf8') === (await dependencyStamp(app))
  } catch {
    return false
  }
}

function uvEnv(project: string): NodeJS.ProcessEnv {
  return cleanEnv({
    UV_PROJECT_ENVIRONMENT: join(project, '.venv'),
    UV_CACHE_DIR: join(runtimeRoot(), '.uv-cache'),
    UV_PYTHON_INSTALL_DIR: join(runtimeRoot(), '.python'),
    UV_HTTP_TIMEOUT: process.env.UV_HTTP_TIMEOUT || '120',
    UV_HTTP_CONNECT_TIMEOUT: process.env.UV_HTTP_CONNECT_TIMEOUT || '30',
    UV_HTTP_RETRIES: process.env.UV_HTTP_RETRIES || '5',
    UV_NO_PROGRESS: '1',
    NO_COLOR: '1'
  })
}

async function installRuntime(app: string, h: InstallHooks): Promise<string> {
  const project = projectDir()
  if (await runtimeReady(app, project)) {
    h.log('✓ Its runtime is already installed')
    return project
  }
  h.phase('runtime', 'Python 3.11 and its packages (the biggest step)')
  await stageSources(app, project)
  writeFileSync(join(project, '.runtime-installing'), '')
  await rm(join(project, '.runtime-ready'), { force: true })
  const uv = join(app, 'tools', 'uv.exe')
  const env = uvEnv(project)
  const py = venvPython(project)
  let usePy = false
  if (existsSync(py)) {
    try {
      await run(py, ['-c', 'import sys; assert sys.version_info[:2] == (3, 11)'], { cwd: project, signal: h.signal })
      usePy = true
    } catch {
      if (h.signal.aborted) throw new Error('Cancelled')
    }
  }
  const python = usePy ? ['--python', py] : ['--managed-python', '--python', '3.11']
  let fetched = 0
  let wanted = 0
  // What's still coming, biggest first ("Downloading torch (3.2 GiB) and 2 more").
  const inflight = new Map<string, { size: string; bytes: number }>()
  const bytesOf = (size: string): number => {
    const m = /([\d.]+)\s*([KMG])/i.exec(size)
    return m ? Number(m[1]) * 1024 ** ' KMG'.indexOf(m[2].toUpperCase()) : 0
  }
  const coming = (): string => {
    const list = [...inflight.entries()].sort((a, b) => b[1].bytes - a[1].bytes)
    if (!list.length) return ''
    const [name, { bytes }] = list[0]
    const size = bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
    return `Downloading ${name} (${size})${list.length > 1 ? ` and ${list.length - 1} more` : ''}`
  }
  await run(uv, ['sync', '--frozen', '--no-dev', ...python], {
    cwd: project,
    env,
    signal: h.signal,
    onLine: (l) => {
      h.log(l)
      const t = l.trim()
      const m = /^Downloading (\S+) \(([\d.]+\s*[KMG]i?B)\)/.exec(t)
      if (m) {
        wanted++
        inflight.set(m[1], { size: m[2], bytes: bytesOf(m[2]) })
        h.progress(fetched, wanted, coming())
        return
      }
      const d = /^Downloaded (\S+)/.exec(t)
      if (d) {
        inflight.delete(d[1])
        h.progress(++fetched, Math.max(wanted, fetched), coming() || t)
      } else if (/^(Resolved|Prepared|Installed|Uninstalled|Audited|Using CPython|Creating virtual environment)/.test(t)) h.progress(fetched, wanted || undefined, coming() || t)
    }
  })
  // CTranslate2's CUDA build (its transcription) still wants cuDNN 8 next to PyTorch's cuDNN 9.
  h.phase('cuda', 'Checking the GPU build')
  const probe = await run(
    py,
    [
      '-c',
      [
        'import json, sysconfig',
        "device = 'unknown'",
        'try:',
        '    import torch',
        "    device = 'hip' if getattr(torch.version, 'hip', None) else ('cuda' if torch.cuda.is_available() else 'none')",
        'except Exception:',
        '    pass',
        `print('${CUDNN8_PROBE}' + json.dumps({'device': device, 'sitePackages': sysconfig.get_paths()['purelib']}))`
      ].join('\n')
    ],
    { cwd: project, signal: h.signal, env: cleanEnv() }
  ).catch(() => '')
  const line = probe.split(/\r?\n/).find((l) => l.startsWith(CUDNN8_PROBE))
  const info = line ? (JSON.parse(line.slice(CUDNN8_PROBE.length)) as { device: string; sitePackages: string }) : null
  if (info?.device === 'cuda') {
    const compat = join(info.sitePackages, 'cudnn8_compat')
    const bin = join(compat, 'nvidia', 'cudnn', 'bin')
    const have = existsSync(bin) ? readdirSync(bin).filter((n) => n.startsWith('cudnn') && n.endsWith('64_8.dll')).length : 0
    if (have < 5) {
      h.progress(0, undefined, `Installing ${CUDNN8_COMPAT_PIN}`)
      await run(uv, ['pip', 'install', '--no-deps', '--target', compat, '--python', py, CUDNN8_COMPAT_PIN], { cwd: project, env, signal: h.signal, onLine: (l) => h.log(l) })
    }
    h.log('✓ NVIDIA GPU build')
  } else h.log(`· PyTorch device: ${info?.device ?? 'unknown'}`)
  h.phase('verify', 'Checking it imports')
  await run(py, ['-c', IMPORT_CHECK], { cwd: project, signal: h.signal, env: cleanEnv({ HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONNOUSERSITE: '1' }), timeoutMs: 180_000 })
  writeFileSync(join(project, '.runtime-ready'), await dependencyStamp(app))
  await rm(join(project, '.runtime-installing'), { force: true })
  h.log('✓ Runtime ready')
  return project
}

// ─── The whole install ───────────────────────────────────────────────────────

export async function installVoiceStudio(h: InstallHooks): Promise<Current> {
  mkdirSync(engineDir(), { recursive: true })
  const version = VOICESTUDIO_RELEASE.version
  let app = appDir(version)
  // What an interrupted run left: its unpack folder (and a download it no longer needs).
  await removeTree(join(engineDir(), 'unpack')).catch(() => {})
  if (!existsSync(join(app, 'renderer', 'index.html')) || !existsSync(join(app, 'tools', 'uv.exe'))) {
    const exe = await download(h)
    app = await unpack(exe, h)
  }
  await rm(downloadsDir(), { recursive: true, force: true }).catch(() => {})
  const project = await installRuntime(app, h)
  const cur: Current = { version, app, project, at: Date.now() }
  writeFileSync(currentFile(), JSON.stringify(cur, null, 2))
  // Older unpacked releases go (the runtime is updated in place by `uv sync`).
  for (const name of existsSync(dirname(app)) ? readdirSync(dirname(app)) : []) if (name !== version) await rm(join(dirname(app), name), { recursive: true, force: true }).catch(() => {})
  return cur
}
