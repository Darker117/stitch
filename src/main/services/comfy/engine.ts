// ComfyUI built into Stitch (`@shared/comfy-engine`). Its code ships in the installer (`npm run comfyui` →
// resources/comfyui/ComfyUI); the first setup gives it a Python of its own in the engine folder and from then Stitch
// runs it, so nobody needs Stability Matrix or another app to make pictures, clips, songs or 3D models.
//
//   <engine>/                 settings.comfyEngine.dir, else ~/.stitch/comfyui (shared by every profile on this PC)
//     app/<version>/          ComfyUI's code — the bundled release, or one an update brought (kept: this one + the one before)
//     venv/                   its Python (uv, CPython 3.12 managed by uv, `--seed` so ComfyUI Manager's pip works)
//     python/                 the CPython uv installed for it
//     data/                   --base-directory: custom_nodes/, user/ (workflows, Manager), input/, models/ — survives updates
//     current.json            the version in use (+ the one before it)
//     install.log
// PyTorch: CUDA 12.8 with an NVIDIA GPU (Blackwell too), else the CPU build. Updates (by hand, or by themselves with
// `autoUpdate`): GitHub's latest ComfyUI release → its own app/<version> → its requirements into the venv (PyTorch held)
// → ComfyUI's own start-up test → a test run on the CPU whose node list every built-in recipe Stitch can run here is
// checked against (`validateWorkflow`) → only then the switch, once the renders in progress are done.
import { app, shell } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse as parsePath, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  compareVersions,
  type ComfyEngineActivity,
  type ComfyEngineInstalled,
  type ComfyEnginePlace,
  type ComfyEngineStatus,
  type ComfyExposeStatus,
  type ComfyUpdateInfo
} from '@shared/comfy-engine'
import { validateWorkflow } from '@shared/comfy-workflows'
import { emit } from '../../ipc'
import { getSettings, updateSettings } from '../../settings'
import { detectGpus, detectStabilityMatrix } from '../system'
import { fetchUv, TORCH_INDEX } from '../voice/engine'

const TORCH_CPU_INDEX = 'https://download.pytorch.org/whl/cpu'
const REPO = 'comfyanonymous/ComfyUI'
const FORMAT = 1
const MAX_LOG = 500
/** What a running ComfyUI never needs (the same list the bundle build drops). */
const DROP = ['tests', 'tests-unit', '.github', '.ci', 'notebooks', 'script_examples', '.gitattributes', '.gitignore', 'pytest.ini', '.pylintrc', 'CODEOWNERS', 'CONTRIBUTING.md', 'QUANTIZATION.md']
const GB = 1024 ** 3

// ─── Paths ───────────────────────────────────────────────────────────────────

const defaultRoot = (): string => join(homedir(), '.stitch', 'comfyui')
/** The engine folder: Settings', else STITCH_COMFY_ENGINE (dev tests), else ~/.stitch/comfyui. */
export const engineRoot = (): string => getSettings().comfyEngine?.dir || process.env.STITCH_COMFY_ENGINE || defaultRoot()
const appsDir = (): string => join(engineRoot(), 'app')
const dataDir = (): string => join(engineRoot(), 'data')
const venvDir = (): string => join(engineRoot(), 'venv')
const venvPython = (): string => join(venvDir(), process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python')
const pythonDir = (): string => join(engineRoot(), 'python')
const currentFile = (): string => join(engineRoot(), 'current.json')
const updateFile = (): string => join(engineRoot(), 'update.json')
const constraintsFile = (): string => join(engineRoot(), 'constraints.txt')
const logFile = (): string => join(engineRoot(), 'install.log')

/** The ComfyUI that ships with this Stitch. */
function bundle(): { dir: string; version: string; commit?: string } | undefined {
  // dev: the checkout (electron-vite dev's app path; a test snapshot run from the checkout's folder)
  const roots = app.isPackaged ? [join(process.resourcesPath, 'comfyui')] : [join(app.getAppPath(), 'resources', 'comfyui'), join(__dirname, '../../resources/comfyui'), join(process.cwd(), 'resources', 'comfyui')]
  for (const r of roots) {
    const v = readJson<{ comfyui?: string; commit?: string }>(join(r, 'VERSION.json'))
    if (v?.comfyui && existsSync(join(r, 'ComfyUI', 'main.py'))) return { dir: join(r, 'ComfyUI'), version: v.comfyui, commit: v.commit }
  }
  return undefined
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

function writeJson(file: string, value: unknown): void {
  memo.installed = memo.external = undefined
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2))
  renameSync(file + '.tmp', file)
}

/**
 * These two are asked many times a second (every ComfyUI path goes through them) and each looked at the disk — a drive
 * busy with a model download or Strata's load held the whole app up on them. They're kept 5 s; the engine's own writes
 * (install, update, switching) and a changed ComfyUI folder forget them at once.
 */
const memo: { installed?: { at: number; v: ComfyEngineInstalled | undefined; key: string }; external?: { at: number; v: string | undefined; key: string } } = {}

/** The installed engine, when its code and its Python are both there. */
export function installedEngine(): ComfyEngineInstalled | undefined {
  const key = engineRoot()
  if (memo.installed && memo.installed.key === key && Date.now() - memo.installed.at < 5000) return memo.installed.v
  const cur = readJson<ComfyEngineInstalled & { format?: number }>(currentFile())
  const v = !cur?.dir || !existsSync(join(engineRoot(), cur.dir, 'main.py')) || !existsSync(venvPython()) ? undefined : cur
  memo.installed = { at: Date.now(), v, key }
  return v
}

/** Settings' ComfyUI folder or Stability Matrix's — a ComfyUI the user has besides Stitch's. */
export function externalComfyDir(): string | undefined {
  const s = getSettings()
  const key = s.comfyDir ?? ''
  if (memo.external && memo.external.key === key && Date.now() - memo.external.at < 5000) return memo.external.v
  const v = s.comfyDir && existsSync(join(s.comfyDir, 'main.py')) ? s.comfyDir : detectStabilityMatrix()?.comfyDir
  memo.external = { at: Date.now(), v, key }
  return v
}

/** Stitch's own ComfyUI when it's the one in use: code, data (--base-directory) and Python. */
export function bundledComfy(): { dir: string; data: string; python: string } | undefined {
  const cur = installedEngine()
  if (!cur) return undefined
  if (getSettings().comfyEngine?.use === 'external' && externalComfyDir()) return undefined
  return { dir: join(engineRoot(), cur.dir), data: dataDir(), python: venvPython() }
}

/** Its data folders: ComfyUI lists custom_nodes before anything else and stops when it isn't there. */
function ensureDataDirs(): void {
  for (const d of ['custom_nodes', 'models', 'input', 'output', 'user']) mkdirSync(join(dataDir(), d), { recursive: true })
}

/** Launch arguments of Stitch's own ComfyUI (process.ts adds port, GPU and folders). */
export function bundledArgs(): string[] {
  ensureDataDirs()
  const args = ['--base-directory', dataDir(), '--preview-method', 'auto']
  if (getSettings().comfyManager !== false) args.push('--enable-manager')
  return args
}

/** Start ComfyUI with Stitch: the built-in one unless switched off, another one as Settings say. */
export function wantsAutoStart(): boolean {
  const s = getSettings()
  return s.comfyEngine?.autoStart ?? (bundledComfy() ? true : s.comfyAutoLaunch)
}

// ─── Hooks (comfy/index.ts) ──────────────────────────────────────────────────

interface EngineHooks {
  /** The engine is ready for the first time (or again): run it the way Stitch runs ComfyUI. */
  installed: () => Promise<void>
  /** Restart Stitch's running ComfyUIs once their renders are done (an update / a rollback switched the code). */
  restartWhenIdle: () => void
  /** Stop every ComfyUI this PC runs and wait until they're gone (removing the engine). */
  stopAll: () => Promise<void>
  /** Models the queue knows (folder → files), for the recipe check. */
  models: () => Record<string, string[]>
  /** Built-in recipes (id + builder + requirements) for the recipe check. */
  recipes: () => { id: string; build: (p: Record<string, unknown>, models: Record<string, string[]>) => { nodes: Record<string, unknown> }; params: { key: string; type: string; required?: boolean }[]; available: boolean }[]
  /** The model-paths yaml Stitch hands its ComfyUIs (the recipe check's test run sees the same files). */
  extraModelPaths: () => string | undefined
  /** /object_info of a ComfyUI this PC runs now (the version in use), when one is online. */
  currentInfo: () => Promise<Record<string, unknown> | undefined>
  expose: () => ComfyExposeStatus
}

let hooks: EngineHooks | undefined
export function setEngineHooks(h: EngineHooks): void {
  hooks = h
}

// ─── State ───────────────────────────────────────────────────────────────────

let busy: ComfyEngineStatus['busy']
let activity: ComfyEngineActivity | undefined
let lastError: string | undefined
const log: string[] = []
let child: ChildProcess | null = null
let canceled = false
let hasGpu = false
let emitTimer: NodeJS.Timeout | undefined

function readUpdate(): ComfyUpdateInfo {
  return readJson<ComfyUpdateInfo>(updateFile()) ?? {}
}

export function engineStatus(): ComfyEngineStatus {
  const cur = installedEngine()
  const b = bundle()
  const update = readUpdate()
  return {
    bundled: b?.version,
    root: engineRoot(),
    installed: cur,
    inUse: !!bundledComfy(),
    external: externalComfyDir(),
    busy,
    activity,
    error: lastError,
    log: log.slice(-200),
    update: cur && update.latest ? { ...update, available: compareVersions(update.latest, cur.version) > 0 } : update,
    expose: hooks?.expose() ?? { on: false, urls: [] },
    gpu: hasGpu
  }
}

export function engineChanged(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = undefined
    emit('comfyEngine:status', engineStatus())
  }, 150)
}

function logLine(line: string): void {
  log.push(line)
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG)
  try {
    mkdirSync(engineRoot(), { recursive: true })
    appendFileSync(logFile(), `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* a log line isn't worth failing for */
  }
  engineChanged()
}

function stepper(names: string[]): (label: string) => void {
  let n = 0
  return (label) => {
    n++
    activity = { label, step: n, steps: names.length, stepNames: names }
    logLine(`▸ ${label}`)
  }
}

let opChain: Promise<void> = Promise.resolve()
/** One install / update / removal at a time. */
function queued(kind: NonNullable<ComfyEngineStatus['busy']>, fn: () => Promise<void>): Promise<void> {
  const p = opChain.then(async () => {
    busy = kind
    canceled = false
    lastError = undefined
    engineChanged()
    try {
      await fn()
    } catch (err) {
      lastError = canceled ? 'Canceled' : err instanceof Error ? err.message : String(err)
      logLine(`✗ ${lastError}`)
      throw new Error(lastError)
    } finally {
      busy = undefined
      activity = undefined
      child = null
      engineChanged()
    }
  })
  opChain = p.catch(() => {})
  return p
}

// ─── Running things ──────────────────────────────────────────────────────────

/** Same drive as uv's own cache → share it (hard links, nothing stored twice); another drive → a cache next to the engine. */
function uvCacheDir(): string | undefined {
  const local = process.env.LOCALAPPDATA
  if (!local) return undefined
  return parsePath(resolve(engineRoot())).root.toLowerCase() === parsePath(resolve(local)).root.toLowerCase() ? undefined : join(engineRoot(), 'uv-cache')
}

function pyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
    UV_PYTHON_INSTALL_DIR: pythonDir(),
    UV_NO_PROGRESS: '1',
    NO_COLOR: '1'
  }
  const cache = uvCacheDir()
  if (cache) env.UV_CACHE_DIR = cache
  for (const k of ['PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'CUDA_VISIBLE_DEVICES']) delete env[k]
  return env
}

function killChild(): void {
  const c = child
  if (!c || c.exitCode !== null || !c.pid) return
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true })
  else c.kill('SIGTERM')
}

/** A command, its output in the engine log; resolves with stdout. */
function runLogged(cmd: string, args: string[], opts: { cwd?: string; quiet?: boolean; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    if (canceled) return reject(new Error('Canceled'))
    if (!opts.quiet) logLine(`$ ${parsePath(cmd).base} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`)
    const proc = spawn(cmd, args, { cwd: opts.cwd ?? engineRoot(), env: pyEnv(), windowsHide: true })
    child = proc
    let out = ''
    const tail: string[] = []
    const lines = (c: Buffer, keep: boolean): void => {
      for (const l of c.toString('utf8').split(/\r?\n/)) {
        const t = l.trim()
        if (!t) continue
        if (keep) {
          tail.push(t)
          if (tail.length > 12) tail.shift()
        }
        // uv prints one line per package once it's done: worth seeing, not worth keeping 300 of.
        if (!opts.quiet && !/^\s*[+-~] /.test(l)) logLine(t)
      }
    }
    proc.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8')
      lines(c, false)
    })
    proc.stderr?.on('data', (c: Buffer) => lines(c, true))
    const timer = opts.timeoutMs ? setTimeout(() => killChild(), opts.timeoutMs) : undefined
    proc.on('error', (err) => {
      if (timer) clearTimeout(timer)
      reject(err)
    })
    proc.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (child === proc) child = null
      if (canceled) return reject(new Error('Canceled'))
      if (code === 0) return resolvePromise(out)
      const hint = tail.filter((l) => /error|failed|not found|denied|No solution|unsatisf|because|Traceback|Exception/i.test(l)).slice(-2).join(' · ')
      reject(new Error(`${parsePath(cmd).base} exited with code ${code}${hint ? ` — ${hint}` : ''}`))
    })
  })
}

const VERIFY_TORCH = [
  'import json, sys, torch',
  'info = {"python": sys.version.split()[0], "torch": torch.__version__, "cuda": torch.version.cuda, "cuda_available": torch.cuda.is_available()}',
  'info["devices"] = [torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())] if torch.cuda.is_available() else []',
  'import torchvision, torchaudio',
  'info["torchvision"] = torchvision.__version__; info["torchaudio"] = torchaudio.__version__',
  'print("@@verify " + json.dumps(info))'
].join('\n')

interface TorchInfo {
  python: string
  torch: string
  cuda: string | null
  cuda_available: boolean
  devices: string[]
  torchvision: string
  torchaudio: string
}

function parseVerify<T>(out: string): T {
  const line = out.split(/\r?\n/).find((l) => l.startsWith('@@verify '))
  if (!line) throw new Error("The environment check printed nothing — see the log")
  return JSON.parse(line.slice(9)) as T
}

async function wantedTorch(): Promise<'cu128' | 'cpu'> {
  const forced = process.env.STITCH_COMFY_TORCH?.trim().toLowerCase()
  if (forced === 'cpu' || forced === 'cu128') return forced
  return (await detectGpus().catch(() => [])).length ? 'cu128' : 'cpu'
}

/** PyTorch stays the build that was installed: a requirement asking for a newer one fails instead of swapping CUDA for PyPI's CPU build. */
function writeConstraints(t: TorchInfo): void {
  writeFileSync(constraintsFile(), [`torch==${t.torch}`, `torchvision==${t.torchvision}`, `torchaudio==${t.torchaudio}`].join('\n') + '\n')
}

async function torchInfo(): Promise<TorchInfo> {
  return parseVerify<TorchInfo>(await runLogged(venvPython(), ['-c', VERIFY_TORCH], { quiet: true }))
}

/** ComfyUI's requirements (+ ComfyUI Manager's) for the code in `dir`. */
async function installRequirements(uv: string, dir: string): Promise<void> {
  const reqs = ['-r', join(dir, 'requirements.txt')]
  if (existsSync(join(dir, 'manager_requirements.txt'))) reqs.push('-r', join(dir, 'manager_requirements.txt'))
  await runLogged(uv, ['pip', 'install', '--python', venvPython(), '--constraint', constraintsFile(), ...reqs])
}

/** ComfyUI's own start-up test: every node loads, then it exits (on the CPU — a busy GPU is left alone). */
async function quickTest(dir: string): Promise<void> {
  ensureDataDirs()
  await runLogged(
    venvPython(),
    ['main.py', '--quick-test-for-ci', '--cpu', '--disable-auto-launch', '--base-directory', dataDir(), '--temp-directory', join(tmpdir(), `stitch-comfy-check-${process.pid}`), '--enable-manager'],
    { cwd: dir, timeoutMs: 6 * 60_000 }
  )
}

// ─── Install ─────────────────────────────────────────────────────────────────

/** Set up Stitch's own ComfyUI (in `dir` when given — before it's installed anywhere). */
export function installEngine(opts: { dir?: string } = {}): Promise<void> {
  return queued('installing', async () => {
    if (opts.dir && !installedEngine()) updateSettings({ comfyEngine: { dir: resolve(opts.dir) } })
    const b = bundle()
    if (!b) throw new Error("This copy of Stitch doesn't include ComfyUI (a dev checkout: run `npm run comfyui` first).")
    const root = engineRoot()
    const names = ['Find uv', 'Copy ComfyUI', 'Python 3.12', 'PyTorch', 'ComfyUI and ComfyUI Manager', 'Check']
    const step = stepper(names)
    log.length = 0
    logLine(`Setting up ComfyUI ${b.version} in ${root}`)
    mkdirSync(root, { recursive: true })

    step('Finding uv')
    const uv = await fetchUv({
      log: logLine,
      progress: (p) => {
        if (activity) activity = { ...activity, progress: p }
        engineChanged()
      },
      canceled: () => canceled
    })

    step(`Copying ComfyUI ${b.version}`)
    const rel = `app/${b.version}`
    const code = join(root, rel)
    if (!existsSync(join(code, 'main.py')) || readJson<{ commit?: string }>(join(code, '.stitch.json'))?.commit !== b.commit) {
      // ~3 000 files: copied without holding up the window
      await rm(code, { recursive: true, force: true })
      mkdirSync(appsDir(), { recursive: true })
      await cp(b.dir, code, { recursive: true })
      writeJson(join(code, '.stitch.json'), { version: b.version, commit: b.commit, from: 'bundle' })
    }

    step('Creating its Python 3.12 environment')
    let venvOk = false
    if (existsSync(venvPython())) {
      venvOk = await runLogged(venvPython(), ['-c', 'import sys, pip; print(sys.version_info[:2] == (3, 12))'], { quiet: true })
        .then((o) => o.trim() === 'True')
        .catch(() => false)
    }
    if (venvOk) logLine('Reusing the existing environment')
    else {
      await rm(venvDir(), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
      // --seed: pip inside the env — ComfyUI Manager and many custom nodes install their requirements with it.
      await runLogged(uv, ['venv', '--python', '3.12', '--python-preference', 'only-managed', '--seed', '--no-project', venvDir()])
    }

    const variant = await wantedTorch()
    step(variant === 'cu128' ? 'Installing PyTorch for CUDA 12.8 (≈3 GB, first time only)' : 'Installing PyTorch for the CPU (no NVIDIA GPU found)')
    const have = await torchInfo().catch(() => undefined)
    if (!have || (variant === 'cu128' && !/\+cu\d+/.test(have.torch))) {
      const index = variant === 'cu128' ? TORCH_INDEX : TORCH_CPU_INDEX
      await runLogged(uv, ['pip', 'install', '--python', venvPython(), ...(have ? ['--reinstall-package', 'torch', '--reinstall-package', 'torchvision', '--reinstall-package', 'torchaudio'] : []), 'torch', 'torchvision', 'torchaudio', '--index-url', index])
    } else logLine(`PyTorch ${have.torch} is already there`)
    const t = await torchInfo()
    writeConstraints(t)
    logLine(`Python ${t.python} · torch ${t.torch} · CUDA ${t.cuda ?? 'n/a'}${t.devices.length ? ` · ${t.devices.join(', ')}` : ''}`)
    if (variant === 'cu128' && !t.cuda_available) logLine('Warning: PyTorch sees no CUDA GPU — ComfyUI will run on the CPU (slow). Updating the NVIDIA driver usually fixes this.')

    step('Installing ComfyUI and ComfyUI Manager')
    await installRequirements(uv, code)

    step('Checking that ComfyUI starts')
    await quickTest(code)

    const prev = readJson<ComfyEngineInstalled>(currentFile())
    writeJson(currentFile(), {
      format: FORMAT,
      version: b.version,
      commit: b.commit,
      dir: rel,
      python: t.python,
      torch: t.torch,
      cuda: t.cuda,
      variant,
      installedAt: prev?.installedAt ?? Date.now(),
      ...(prev?.previous ? { previous: prev.previous } : {})
    } satisfies ComfyEngineInstalled & { format: number })
    logLine(`✓ ComfyUI ${b.version} is ready`)
    // Stitch's own ComfyUI is the one in use from now on (the user can switch back to theirs in Settings → GPUs).
    if (getSettings().comfyEngine?.use === 'external') updateSettings({ comfyEngine: { use: 'bundled' } })
    if (getSettings().comfyEngine?.install) updateSettings({ comfyEngine: { install: false } })
    await hooks?.installed()
  })
}

export function cancelEngineWork(): void {
  if (!busy) return
  canceled = true
  killChild()
  engineChanged()
}

/** Remove Stitch's ComfyUI (its code, Python and downloads — at once, like model files); `data` = its custom nodes and workflows too (to the Recycle Bin). */
export function removeEngine(opts: { data?: boolean } = {}): Promise<void> {
  return queued('removing', async () => {
    await hooks?.stopAll()
    const root = engineRoot()
    for (const p of [appsDir(), venvDir(), pythonDir(), join(root, 'downloads'), join(root, 'uv-cache'), currentFile(), constraintsFile()]) {
      if (existsSync(p)) await rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
    }
    if (opts.data && existsSync(dataDir())) await shell.trashItem(dataDir())
    logLine('✓ Removed Stitch’s ComfyUI')
  })
}

// ─── Places ──────────────────────────────────────────────────────────────────

/** Drives the engine can go on, most free space first; the default (~/.stitch/comfyui) suggested when its drive has room. */
export function enginePlaces(): ComfyEnginePlace[] {
  const def = defaultRoot()
  const defDrive = parsePath(def).root.toUpperCase()
  const out: ComfyEnginePlace[] = []
  const roots = process.platform === 'win32' ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`) : [parsePath(def).root]
  for (const root of roots) {
    try {
      if (!existsSync(root)) continue
      const s = statfsSync(root)
      const freeGb = Math.round((s.bavail * s.bsize) / GB)
      if (freeGb < 1) continue
      const dir = root.toUpperCase() === defDrive ? def : join(root, 'Stitch', 'ComfyUI')
      out.push({ dir, drive: root.replace(/\\$/, ''), freeGb, ...(existsSync(join(dir, 'current.json')) ? { exists: true } : {}) })
    } catch {
      /* not ready (a card reader) */
    }
  }
  out.sort((a, b) => b.freeGb - a.freeGb)
  const home = out.find((p) => p.dir === def)
  const pick = out.find((p) => p.exists) ?? (home && home.freeGb >= 30 ? home : out[0])
  if (pick) pick.suggested = true
  return out
}

// ─── Updates ─────────────────────────────────────────────────────────────────

/** GitHub's latest ComfyUI release (not a pre-release). */
export async function checkEngineUpdate(): Promise<ComfyUpdateInfo> {
  const prev = readUpdate()
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { 'user-agent': 'Stitch', accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20_000) })
    if (!r.ok) throw new Error(`GitHub answered ${r.status}`)
    const j = (await r.json()) as { tag_name?: string; html_url?: string; body?: string; published_at?: string }
    const latest = j.tag_name?.replace(/^v/, '')
    if (!latest || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error(`Unexpected release tag ${j.tag_name ?? '(none)'}`)
    const next: ComfyUpdateInfo = { latest, checkedAt: Date.now(), url: j.html_url, notes: (j.body ?? '').slice(0, 4000), publishedAt: j.published_at, ...(prev.failed ? { failed: prev.failed } : {}) }
    writeJson(updateFile(), next)
    engineChanged()
    return engineStatus().update
  } catch (err) {
    const next = { ...prev, checkedAt: Date.now(), error: err instanceof Error ? err.message : String(err) }
    try {
      writeJson(updateFile(), next)
    } catch {
      /* no engine folder yet */
    }
    engineChanged()
    return next
  }
}

async function download(url: string, dest: string): Promise<void> {
  const r = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'Stitch' } })
  if (!r.ok || !r.body) throw new Error(`Couldn't download ${url} (${r.status})`)
  const host = new URL(r.url).hostname
  if (host !== 'codeload.github.com' && host !== 'github.com') throw new Error(`The download was sent to ${host} — not ComfyUI's GitHub`)
  mkdirSync(dirname(dest), { recursive: true })
  await pipeline(Readable.fromWeb(r.body as never), createWriteStream(dest + '.part'))
  renameSync(dest + '.part', dest)
}

const tarExe = (): string => {
  const t = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  return existsSync(t) ? t : 'tar'
}

/** A free loopback port. */
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.unref()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => (a && typeof a === 'object' ? res(a.port) : rej(new Error('no port'))))
    })
  })
}

/**
 * The new version run once on the CPU (nothing queued) and every built-in recipe that runs here built against its node
 * list: a node gone, an input renamed or a link that no longer fits stops the update before anyone's renders break.
 */
async function recipeCheck(dir: string): Promise<void> {
  if (!hooks) return
  ensureDataDirs()
  const port = await freePort()
  const temp = join(tmpdir(), `stitch-comfy-check-${process.pid}-${port}`)
  const args = ['main.py', '--cpu', '--listen', '127.0.0.1', '--port', String(port), '--disable-auto-launch', '--base-directory', dataDir(), '--temp-directory', temp, '--output-directory', temp]
  const extra = hooks.extraModelPaths()
  if (extra) args.push('--extra-model-paths-config', extra)
  logLine(`$ python ${args.join(' ')}`)
  const proc = spawn(venvPython(), args, { cwd: dir, env: pyEnv(), windowsHide: true })
  child = proc
  const tail: string[] = []
  const keep = (c: Buffer): void => {
    for (const l of c.toString('utf8').split(/\r?\n/)) if (l.trim()) tail.push(l.trim())
    if (tail.length > 20) tail.splice(0, tail.length - 20)
  }
  proc.stdout?.on('data', keep)
  proc.stderr?.on('data', keep)
  try {
    const base = `http://127.0.0.1:${port}`
    const until = Date.now() + 5 * 60_000
    let info: Record<string, unknown> | undefined
    while (!info) {
      if (canceled) throw new Error('Canceled')
      if (proc.exitCode !== null) throw new Error(`The new ComfyUI stopped while starting — ${tail.slice(-3).join(' · ')}`)
      if (Date.now() > until) throw new Error('The new ComfyUI took more than 5 minutes to start')
      info = await fetch(`${base}/object_info`, { signal: AbortSignal.timeout(20_000) })
        .then((r) => (r.ok ? (r.json() as Promise<Record<string, unknown>>) : undefined))
        .catch(() => undefined)
      if (!info) await new Promise((r) => setTimeout(r, 1500))
    }
    // What the version in use says about the same graphs: only problems the update brings count.
    const before = await hooks.currentInfo().catch(() => undefined)
    const models = { ...hooks.models(), __nodes: Object.keys(info) }
    const INPUT: Record<string, unknown> = { image: 'stitch/test.png', images: ['stitch/test.png'], audio: 'stitch/test.flac', audios: ['stitch/test.flac'], video: 'stitch/test.mp4', file3d: 'stitch/test.glb', mask: 'stitch/mask.png' }
    // File names and uploads aren't the update's business (the same files either way); nodes, inputs, links and options are.
    const FILE = /^stitch\/|\.(safetensors|sft|ckpt|pt|pth|bin|gguf|onnx|png|jpe?g|webp|flac|wav|mp3|mp4|webm|glb|gltf|obj|fbx)$/i
    const problems = (g: Record<string, { inputs?: Record<string, unknown> }>, against: Record<string, unknown>): string[] =>
      validateWorkflow(g as never, against as never)
        .issues.filter((i) => i.level === 'error' && !(i.node && i.input && FILE.test(String(g[i.node]?.inputs?.[i.input] ?? ''))))
        .map((i) => i.message)
    const broken: string[] = []
    let checked = 0
    for (const r of hooks.recipes()) {
      if (!r.available) continue
      const p: Record<string, unknown> = {}
      for (const s of r.params) {
        if (s.type === 'prompt') p[s.key] = 'a lighthouse on a cliff at dusk'
        else if (INPUT[s.type] !== undefined && (s.required || /^(image|images|firstFrame|video|mesh|model3d)$/.test(s.key))) p[s.key] = INPUT[s.type]
      }
      let g: Record<string, { inputs?: Record<string, unknown> }>
      try {
        g = r.build(p, models).nodes as typeof g
      } catch {
        continue // a builder that needs more than test inputs: the queue would refuse it the same way before and after
      }
      checked++
      const was = new Set(before ? problems(g, before) : [])
      const now = problems(g, info).filter((m) => !was.has(m))
      if (now.length) broken.push(`${r.id}: ${now[0]}`)
    }
    logLine(`Checked ${checked} recipe${checked === 1 ? '' : 's'} against the new node list${before ? '' : " (no ComfyUI running to compare with — every problem counts)"}`)
    if (broken.length) throw new Error(`The new ComfyUI would break ${broken.length} of Stitch's recipes — ${broken.slice(0, 2).join(' · ')}`)
  } finally {
    if (proc.exitCode === null && proc.pid) spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
    if (child === proc) child = null
    setTimeout(() => rmSync(temp, { recursive: true, force: true }), 5000).unref()
  }
}

/** Install a newer ComfyUI release (`version`, else the latest) and switch to it once it passed every check. */
export function updateEngine(version?: string): Promise<void> {
  return queued('updating', async () => {
    const cur = installedEngine()
    if (!cur) throw new Error("Stitch's ComfyUI isn't installed")
    const want = version ?? (await checkEngineUpdate()).latest
    if (!want) throw new Error("Couldn't find ComfyUI's latest release")
    if (compareVersions(want, cur.version) === 0) {
      logLine(`ComfyUI ${cur.version} is the latest`)
      return
    }
    const step = stepper(['Download', 'Unpack', 'Requirements', 'Start-up test', 'Recipe check', 'Switch'])
    log.length = 0
    logLine(`Updating ComfyUI ${cur.version} → ${want}`)
    const root = engineRoot()
    const rel = `app/${want}`
    const code = join(root, rel)
    const uv = await fetchUv({ log: logLine, canceled: () => canceled })
    let reqsChanged = false
    try {
      step(`Downloading ComfyUI ${want}`)
      const tgz = join(root, 'downloads', `comfyui-${want}.tar.gz`)
      if (!existsSync(tgz)) await download(`https://codeload.github.com/${REPO}/tar.gz/refs/tags/v${want}`, tgz)

      step('Unpacking it')
      const stage = join(appsDir(), `.staging-${want}`)
      await rm(stage, { recursive: true, force: true })
      mkdirSync(stage, { recursive: true })
      await runLogged(tarExe(), ['-xzf', tgz, '-C', stage], { quiet: true })
      const top = readdirSync(stage).find((n) => existsSync(join(stage, n, 'main.py')))
      if (!top) throw new Error("The download isn't a ComfyUI release")
      await rm(code, { recursive: true, force: true })
      renameSync(join(stage, top), code)
      await rm(stage, { recursive: true, force: true })
      for (const d of DROP) rmSync(join(code, d), { recursive: true, force: true })
      const reported = /__version__\s*=\s*"([^"]+)"/.exec(readFileSync(join(code, 'comfyui_version.py'), 'utf8'))?.[1]
      if (reported && reported !== want) throw new Error(`The release says it is ComfyUI ${reported}, not ${want}`)
      writeJson(join(code, '.stitch.json'), { version: want, from: 'update' })

      step('Installing its requirements')
      reqsChanged = true
      await installRequirements(uv, code)

      step('Checking that it starts')
      await quickTest(code)

      step("Checking Stitch's recipes against it")
      await recipeCheck(code)

      step('Switching to it')
      writeJson(currentFile(), { ...cur, format: FORMAT, version: want, commit: undefined, dir: rel, previous: { version: cur.version, dir: cur.dir } })
      const failed = readUpdate().failed
      if (failed?.version === want) writeJson(updateFile(), { ...readUpdate(), failed: undefined })
      // Keep the one in use and the one before; older ones and the download go.
      for (const d of readdirSync(appsDir())) if (d !== want && d !== cur.dir.replace(/^app\//, '')) await rm(join(appsDir(), d), { recursive: true, force: true })
      rmSync(tgz, { force: true })
      logLine(`✓ ComfyUI ${want} is ready — Stitch's ComfyUIs restart into it once their renders are done`)
      hooks?.restartWhenIdle()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!canceled) writeJson(updateFile(), { ...readUpdate(), failed: { version: want, error: msg } })
      await rm(code, { recursive: true, force: true }).catch(() => {})
      // The venv got the new release's requirements: put the ones of the version in use back.
      if (reqsChanged) {
        canceled = false
        logLine(`Putting ComfyUI ${cur.version}'s requirements back`)
        await installRequirements(uv, join(root, cur.dir)).catch((e: unknown) => logLine(`✗ ${e instanceof Error ? e.message : String(e)}`))
      }
      throw err
    }
  })
}

/** Back to the version before the last update (its requirements reinstalled), e.g. when a custom node broke. */
export function rollbackEngine(): Promise<void> {
  return queued('updating', async () => {
    const cur = installedEngine()
    if (!cur?.previous || !existsSync(join(engineRoot(), cur.previous.dir, 'main.py'))) throw new Error('There is no earlier ComfyUI version to go back to')
    log.length = 0
    logLine(`Going back to ComfyUI ${cur.previous.version}`)
    const uv = await fetchUv({ log: logLine, canceled: () => canceled })
    await installRequirements(uv, join(engineRoot(), cur.previous.dir))
    writeJson(currentFile(), { ...cur, format: FORMAT, version: cur.previous.version, dir: cur.previous.dir, commit: undefined, previous: { version: cur.version, dir: cur.dir } })
    // Not offered again by itself.
    writeJson(updateFile(), { ...readUpdate(), failed: { version: cur.version, error: 'You went back to the version before it' } })
    logLine(`✓ Back on ComfyUI ${cur.previous.version}`)
    hooks?.restartWhenIdle()
  })
}

/** Auto-update: a check 3 min after start and every 6 h; a newer release (not one that failed before) installs by itself. */
function autoUpdateTick(): void {
  const s = getSettings().comfyEngine
  if (!s?.autoUpdate || busy || !installedEngine() || !bundledComfy()) return
  void checkEngineUpdate().then((u) => {
    if (u.available && u.latest && u.failed?.version !== u.latest) void updateEngine(u.latest).catch(() => {})
  })
}

export function initEngine(): void {
  // The setup intro asked for it and it isn't there yet (Stitch closed mid-way, or no internet then): carry on.
  setTimeout(() => {
    if (getSettings().comfyEngine?.install && !installedEngine() && bundle() && !busy) void installEngine().catch(() => {})
  }, 8000).unref()
  void detectGpus()
    .then((g) => {
      hasGpu = g.length > 0
      engineChanged()
    })
    .catch(() => {})
  setTimeout(autoUpdateTick, 3 * 60_000).unref()
  setInterval(autoUpdateTick, 6 * 60 * 60_000).unref()
}

/** Quit: no half-done step keeps running. */
export function shutdownEngine(): void {
  canceled = true
  killChild()
}

export function openEngineFolder(): void {
  const root = engineRoot()
  mkdirSync(root, { recursive: true })
  void shell.openPath(root)
}
