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
// PyTorch: the newest build for the PC's GPU and driver (`resolveTorch`: CUDA 13+ where they allow it — ComfyUI's fast
// kernels need that, `hasFastKernels` — else CUDA 12.8, else the CPU build), always kept current by `updateTorch`:
// downloaded next to the one in use, ComfyUI tested on it, swapped into the venv once renders are done.
// Updates (by hand, or by themselves with `autoUpdate`): GitHub's latest ComfyUI release → its own app/<version> → its
// requirements into the venv (PyTorch held) → ComfyUI's own start-up test → a test run on the CPU whose node list every
// built-in recipe Stitch can run here is checked against (`validateWorkflow`) → only then the switch, once the renders in
// progress are done.
import { app, shell } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse as parsePath, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  compareVersions,
  driverCudaOf,
  ROCM_INDEX,
  torchBetter,
  torchKind,
  torchVariantOf,
  torchVariantsFor,
  uvPlanOf,
  type ComfyEngineActivity,
  type ComfyEngineInstalled,
  type ComfyEnginePlace,
  type ComfyEngineStatus,
  type ComfyExposeStatus,
  type ComfyTorchUpdate,
  type ComfyUpdateInfo,
  type TorchBuild,
  type TorchVariant
} from '@shared/comfy-engine'
import { validateWorkflow } from '@shared/comfy-workflows'
import { CARD_MARGIN, cardBudget, gfxOf, holdsCard, OWN_ENOUGH, rocmExtras, roomCheckFits, roomOf, shortGpuName, torchReserveGb, type GpuBackend, type TorchRoomCheck } from '@shared/gpus'
import type { GpuLive } from '@shared/ipc'
import { emit } from '../../ipc'
import { drives, existsSoon } from '../../drives'
import { gpuBackend, gpusChanged, gpuStats, nvidiaGpus, setGpuNotes, setHipOrder } from '../../gpus'
import { getSettings, updateSettings } from '../../settings'
import { detectGpus, detectStabilityMatrix } from '../system'
import { fetchUv } from '../voice/engine'

const TORCH_BASE = 'https://download.pytorch.org/whl'
const TORCH_PACKAGES = ['torch', 'torchvision', 'torchaudio']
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
const torchFile = (): string => join(engineRoot(), 'torch-update.json')
/** A PyTorch being tried: ComfyUI runs on it through PYTHONPATH before it goes into the venv. */
const torchStage = (): string => join(engineRoot(), 'torch-next')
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

/**
 * Its Python, for other parts of Stitch that install into it (the studio apps' node packs): the venv, the constraints
 * that hold PyTorch, the environment uv runs in. None while Stitch's own ComfyUI isn't the one in use.
 */
export function engineVenv(): { python: string; constraints: string; env: NodeJS.ProcessEnv } | undefined {
  if (!bundledComfy() || !existsSync(constraintsFile())) return undefined
  return { python: venvPython(), constraints: constraintsFile(), env: pyEnv() }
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
  /** Stop every ComfyUI this PC runs and wait until they're gone (removing the engine, swapping PyTorch): the ones that were running. */
  stopAll: () => Promise<string[]>
  /** Start these again (`stopAll`'s answer). */
  startAgain: (ids: string[]) => void
  /** A render is queued or running. */
  rendering: () => boolean
  /** Models the queue knows (folder → files), for the recipe check. */
  models: () => Record<string, string[]>
  /** Built-in recipes (id + builder + requirements) for the recipe check. */
  recipes: () => { id: string; build: (p: Record<string, unknown>, models: Record<string, string[]>) => { nodes: Record<string, unknown> }; params: { key: string; type: string; required?: boolean }[]; available: boolean }[]
  /** The model-paths yaml Stitch hands its ComfyUIs (the recipe check's test run sees the same files). */
  extraModelPaths: () => string | undefined
  /** /object_info of a ComfyUI this PC runs now (the version in use), when one is online. */
  currentInfo: () => Promise<Record<string, unknown> | undefined>
  expose: () => ComfyExposeStatus
  /** What a card's ComfyUI is started with changed (its memory check): the stopped ones take it at their next start. */
  relaunchWith: () => Promise<void>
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
/** What this PC's models run on, once asked (CUDA, ROCm, or nothing but the processor). */
let backend: GpuBackend | undefined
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
    torch: torchStatus(),
    expose: hooks?.expose() ?? { on: false, urls: [] },
    gpu: hasGpu,
    backend
  }
}

/**
 * Stitch's ComfyUI has to run on the processor: its PyTorch is the processor's build, didn't see the card when it was
 * last checked (an old driver), or is for another vendor's cards than this PC has now. Without `--cpu` ComfyUI asks
 * PyTorch for a GPU and stops when there is none.
 */
export function engineOnCpu(): boolean {
  const cur = installedEngine()
  if (!cur) return false
  const kind = torchKind(cur.torch)
  if (kind === 'cpu' || cur.gpuSeen === false) return true
  // The other vendor's cards (an NVIDIA box unplugged from an AMD laptop). No card listed at all isn't proof — the
  // list can come back empty for a moment — so ComfyUI is left to find its GPU then.
  return backend !== undefined && backend !== 'none' && kind !== backend
}

/**
 * How Stitch's ComfyUI runs on a Radeon that shares the PC's memory. ROCm counts the card's own memory plus most of
 * what it could borrow (measured on a Radeon 8060S: 96.25 GiB of its own, 107.9 counted) — but one program gets only
 * part of the card's own memory before AMD's runtime takes the PC's instead (`checkOwnRoom` measures it). So its
 * ComfyUI leaves unused what it can't really have (`reserveGb` → `--reserve-vram`: PyTorch's count, less the own
 * memory a program gets, less what Settings → GPUs lets it borrow), and where taking the card's memory up front works
 * (`hold`) it does that before a render and plans with those blocks.
 */
export function engineCard(g: GpuLive): EngineCard | undefined {
  const cur = installedEngine()
  // Stitch's own ComfyUI on AMD's PyTorch only: another ComfyUI (the user's own) runs as it's set up.
  if (!cur || torchKind(cur.torch) !== 'rocm' || !g.integrated || g.memOwn === undefined || !bundledComfy()) return undefined
  const check = roomFor(cur, g)
  // A small share (nothing set aside to speak of): no limit of Stitch's — the driver decides, as before. Every block is
  // borrowed from the PC then, and AMD's runtime counts each borrowed byte twice against what it calls free: by half of
  // what PyTorch counts nothing is "free", and ComfyUI's dynamic VRAM, which asks the driver itself, fails there with a
  // launch failure (measured on a Radeon 8060S with 0.5 GB set aside: 60 GiB counted, a clip's 21 GB model failed to
  // load at 30 GiB — "aimdo memory compile error" — while PyTorch's own allocations went on to 58). So: plain loading.
  if (!g.memLimit) return { hold: false, plain: true, ...(check ? { check } : {}) }
  const borrow = Math.max(0, g.memTotal - g.memOwn)
  const counted = cur.deviceMem?.[g.index]
  const hold = holdsCard(check) && keepOnCard()
  const seen = check && !hold ? { ...check, blocks: undefined } : check
  return { reserveGb: counted ? torchReserveGb(counted, g.memOwn, borrow, roomOf(check)) : undefined, hold, budget: cardBudget(g.memOwn, borrow, seen), check }
}

export interface EngineCard {
  /** `--reserve-vram` for its ComfyUI. */
  reserveGb?: number
  /** Its ComfyUI takes the card's memory in blocks before a render (`stitch_card`). */
  hold: boolean
  /** Its ComfyUI loads models the plain way (`--disable-dynamic-vram`) without holding blocks: everything is borrowed. */
  plain?: boolean
  /** Bytes its ComfyUI can really hold. */
  budget?: number
  check?: TorchRoomCheck
}

/** Settings → GPUs → Keep models on the card (on unless switched off); `STITCH_COMFY_CARD=off|on` in dev. */
function keepOnCard(): boolean {
  const env = process.env.STITCH_COMFY_CARD?.trim().toLowerCase()
  if (env === 'off' || env === '0') return false
  if (env === 'on' || env === '1') return true
  return getSettings().gpu.keepOnCard !== false
}

/** The check of this card, when it's still about the card as it is (same memory set aside, same PyTorch). */
function roomFor(cur: ComfyEngineInstalled, g: { index: number; memOwn?: number; memShared?: number }): TorchRoomCheck | undefined {
  const c = cur.ownRoom?.find((c) => c.index === g.index)
  return g.memOwn !== undefined && roomCheckFits(c, g.memOwn, g.memShared ?? 0, cur.torch) ? c : undefined
}

const gb = (n: number): string => (n / 2 ** 30).toFixed(n >= 10 * 2 ** 30 ? 0 : 1)

/** What the list of cards says about one (`gpus.ts setGpuNotes`): what ComfyUI can hold there, and why. */
function cardNote(g: GpuLive): Partial<GpuLive> {
  const card = engineCard(g)
  const c = card?.check
  if (!card || !c || g.memOwn === undefined) return {}
  const out: Partial<GpuLive> = { ...(card.budget !== undefined && card.budget < g.memTotal - 2 ** 30 ? { memComfy: card.budget } : {}), ...(holdsCard(c) ? { comfyHold: true } : {}) }
  if (c.ceiling === null) return out
  const part = `AMD’s runtime gives one program ${gb(c.ceiling)} GB of this card’s own ${gb(g.memOwn)} GB before it starts taking the PC’s memory instead.`
  if (card.hold) return { ...out, comfyNote: `${part} ComfyUI takes ${gb(c.blocks!.reduce((a, b) => a + b, 0))} GB of the card up front when a render starts, so its models stay on the card; Free GPU memory gives it back.` }
  if (holdsCard(c)) return { ...out, comfyNote: `${part} Keep models on the card is off, so ComfyUI keeps to that.` }
  return { ...out, comfyNote: `${part} ComfyUI keeps to that${c.blocksNote ? ` (taking more up front didn’t work here: ${c.blocksNote})` : ''}.` }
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
    NO_COLOR: '1',
    // A PC without Git: GitPython raises at import ("Bad git executable … GIT_PYTHON_REFRESH: quiet|q|…") and took
    // ComfyUI Manager — and the start-up test — down with it; quiet, ComfyUI Manager moves to pygit2 (installed with it)
    GIT_PYTHON_REFRESH: 'quiet'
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
function runLogged(cmd: string, args: string[], opts: { cwd?: string; quiet?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv; anyExit?: boolean } = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    if (canceled) return reject(new Error('Canceled'))
    if (!opts.quiet) logLine(`$ ${parsePath(cmd).base} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`)
    const proc = spawn(cmd, args, { cwd: opts.cwd ?? engineRoot(), env: opts.env ?? pyEnv(), windowsHide: true })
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
      if (code === 0 || opts.anyExit) return resolvePromise(out)
      const hint = tail.filter((l) => /error|failed|not found|denied|No solution|unsatisf|because|Traceback|Exception/i.test(l)).slice(-2).join(' · ')
      reject(new Error(`${parsePath(cmd).base} exited with code ${code}${hint ? ` — ${hint}` : ''}`))
    })
  })
}

const VERIFY_TORCH = [
  'import json, sys, torch',
  // AMD's build answers through torch.cuda too (ROCm's HIP); torch.version.hip names its runtime.
  'info = {"python": sys.version.split()[0], "torch": torch.__version__, "cuda": torch.version.cuda, "hip": getattr(torch.version, "hip", None), "cuda_available": torch.cuda.is_available()}',
  'n = torch.cuda.device_count() if info["cuda_available"] else 0',
  'info["devices"] = [torch.cuda.get_device_name(i) for i in range(n)]',
  // What PyTorch counts as each card's memory: a card that shares the PC's memory includes what it could borrow.
  'info["mem"] = []',
  'try:',
  '    info["mem"] = [int(torch.cuda.mem_get_info(i)[1]) for i in range(n)]',
  'except Exception:',
  '    pass',
  // AMD: ROCm's name for each chip — known from the driver before any tensor runs, so the right kernels can be added.
  'info["archs"] = []',
  'try:',
  '    info["archs"] = [str(getattr(torch.cuda.get_device_properties(i), "gcnArchName", "") or "") for i in range(n)]',
  'except Exception as e:',
  '    info["note"] = str(e)[:300]',
  // A build can list a GPU it can't really run on.
  'try:',
  '    info["cuda_available"] = bool(info["cuda_available"] and (torch.ones(8, device="cuda") * 2).sum().item() == 16)',
  'except Exception as e:',
  '    info["cuda_available"] = False',
  '    info["note"] = str(e)[:300]',
  'import torchvision, torchaudio',
  'info["torchvision"] = torchvision.__version__; info["torchaudio"] = torchaudio.__version__',
  'print("@@verify " + json.dumps(info))'
].join('\n')

interface TorchInfo {
  python: string
  torch: string
  cuda: string | null
  hip?: string | null
  cuda_available: boolean
  devices: string[]
  /** Bytes PyTorch counts on each device. */
  mem?: number[]
  archs?: string[]
  /** Why the GPU test failed. */
  note?: string
  torchvision: string
  torchaudio: string
}

function parseVerify<T>(out: string): T {
  const line = out.split(/\r?\n/).find((l) => l.startsWith('@@verify '))
  if (!line) throw new Error("The environment check printed nothing — see the log")
  return JSON.parse(line.slice(9)) as T
}

/** This PC's NVIDIA driver and its oldest GPU, from nvidia-smi; undefined without one. */
async function nvidiaFacts(): Promise<{ cuda?: string; compute: number } | undefined> {
  if (!(await nvidiaGpus().catch(() => [])).length) return undefined
  const smi = (args: string[]): Promise<string> => new Promise((res, rej) => execFile('nvidia-smi', args, { windowsHide: true, timeout: 8000 }, (err, out) => (err ? rej(err) : res(out))))
  try {
    const [head, caps] = await Promise.all([smi([]), smi(['--query-gpu=compute_cap', '--format=csv,noheader'])])
    const computes = caps.split(/\r?\n/).map(Number).filter((n) => n > 0)
    return computes.length ? { cuda: driverCudaOf(head), compute: Math.min(...computes) } : undefined
  } catch {
    return undefined
  }
}

/** The PyTorch builds this PC can run, best first (STITCH_COMFY_TORCH = cpu | cuNNN | rocm picks one). */
async function torchVariants(): Promise<TorchVariant[]> {
  const forced = process.env.STITCH_COMFY_TORCH?.trim().toLowerCase()
  if (forced === 'cpu' || forced === 'rocm' || /^cu\d+$/.test(forced ?? '')) return [forced as TorchVariant]
  const gpu = await nvidiaFacts()
  if (gpu) return torchVariantsFor(gpu.cuda, gpu.compute)
  const list = await gpuStats().catch(() => [])
  // AMD cards (no NVIDIA one here): AMD's own PyTorch for ROCm.
  if (list.some((g) => g.vendor === 'amd')) return ['rocm']
  return list.length ? ['cu128'] : ['cpu']
}

/** The kernels AMD's PyTorch needs for this PC's cards, as pip extras (`device-gfx1151`; every chip's when a card isn't known). */
async function amdExtras(): Promise<string> {
  const forced = process.env.STITCH_COMFY_ROCM_EXTRAS?.trim()
  if (forced) return forced
  const list = (await gpuStats().catch(() => [])).filter((g) => g.vendor === 'amd')
  return rocmExtras(list.flatMap((g) => (g.gfx ?? '').split('+')))
}

const indexOf = (v: TorchVariant): string => (v === 'rocm' ? ROCM_INDEX : `${TORCH_BASE}/${v}`)

/** The three packages as uv takes them: AMD's carry the chips' kernels as extras; `pin` = these exact versions. */
function torchSpecs(b: { variant: TorchVariant; extras?: string }, pin?: TorchBuild): string[] {
  const ex = b.variant === 'rocm' && b.extras ? `[${b.extras}]` : ''
  return [`torch${ex}${pin ? `==${pin.torch}` : ''}`, `torchvision${ex}${pin ? `==${pin.torchvision}` : ''}`, `torchaudio${pin ? `==${pin.torchaudio}` : ''}`]
}

/** A command that only answers: its output, nothing in the engine log, and not the operation Cancel stops. */
function askQuietly(cmd: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    const proc = spawn(cmd, args, { cwd: engineRoot(), env: pyEnv(), windowsHide: true })
    const timer = setTimeout(() => proc.kill(), 2 * 60_000)
    let out = ''
    proc.stdout?.on('data', (c: Buffer) => (out += c.toString('utf8')))
    proc.stderr?.on('data', (c: Buffer) => (out += c.toString('utf8')))
    proc.on('error', (err) => {
      clearTimeout(timer)
      rej(err)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) res(out)
      else rej(new Error(out.trim().split(/\r?\n/).slice(-2).join(' · ') || `${parsePath(cmd).base} exited with code ${code}`))
    })
  })
}

/** The set PyTorch is held at (`constraints.txt`). */
function heldTorch(): TorchBuild | undefined {
  let text = ''
  try {
    text = readFileSync(constraintsFile(), 'utf8')
  } catch {
    return undefined
  }
  const of = (name: string): string | undefined => new RegExp(`^${name}==(\\S+)`, 'm').exec(text)?.[1]
  const [torch, torchvision, torchaudio] = TORCH_PACKAGES.map(of)
  return torch && torchvision && torchaudio ? { torch, torchvision, torchaudio, variant: torchVariantOf(torch) } : undefined
}

/**
 * The newest PyTorch set this PC can run: the best index that has a set for the engine's Python, as uv resolves it there
 * (torchvision and torchaudio that go with that torch). A dry run: nothing changes, nothing but the index pages is fetched.
 */
async function resolveTorch(uv: string): Promise<TorchBuild> {
  let why = ''
  for (const variant of await torchVariants()) {
    const index = indexOf(variant)
    // Most candidates (cu133…) don't exist: asking the index is quicker than asking uv.
    const there = await fetch(`${index.replace(/\/$/, '')}/torch/`, { signal: AbortSignal.timeout(20_000) })
      .then((r) => (r.ok ? r.text() : ''))
      .catch(() => '')
    if (!there.includes(`-cp312-cp312-${process.platform === 'win32' ? 'win_amd64' : 'manylinux'}`)) {
      if (variant === 'rocm') why = there ? 'AMD’s index has no PyTorch for this Python' : 'AMD’s package index didn’t answer'
      continue
    }
    try {
      const extras = variant === 'rocm' ? await amdExtras() : undefined
      const out = await askQuietly(uv, ['pip', 'install', '--dry-run', '--python', venvPython(), '--index-url', index, ...TORCH_PACKAGES.flatMap((p) => ['--upgrade-package', p]), ...torchSpecs({ variant, extras })])
      const plan = uvPlanOf(out)
      // What's already at its newest isn't in the plan (a set of another kind — the processor's on a PC with a GPU — doesn't count).
      const held = heldTorch()
      const same = held && torchKind(held.torch) === torchKind(plan.torch ?? (variant === 'rocm' ? '+rocm' : variant === 'cpu' ? '' : `+${variant}`)) ? held : undefined
      const build = { torch: plan.torch ?? same?.torch, torchvision: plan.torchvision ?? same?.torchvision, torchaudio: plan.torchaudio ?? same?.torchaudio, variant, ...(extras ? { extras } : {}) }
      if (build.torch && build.torchvision && build.torchaudio) return build as TorchBuild
      why = 'uv named no set'
    } catch (err) {
      why = err instanceof Error ? err.message : String(err)
    }
  }
  throw new Error(`Couldn't find a PyTorch for this PC${why ? ` — ${why}` : ' (is it online?)'}`)
}

/** A set into the venv (uv takes the old one out). */
async function installTorch(uv: string, b: TorchBuild): Promise<string> {
  const extras = b.variant === 'rocm' ? (b.extras ?? (await amdExtras())) : undefined
  return runLogged(uv, ['pip', 'install', '--python', venvPython(), '--index-url', indexOf(b.variant), ...torchSpecs({ variant: b.variant, extras }, b)])
}

/**
 * AMD: the kernels in the venv must be the ones for the chips PyTorch found — a card the name table read wrong, or one
 * it doesn't know, gets its own added (the driver names the chip before any tensor runs).
 */
async function fitKernels(uv: string, t: TorchInfo, extras: string | undefined): Promise<{ t: TorchInfo; extras?: string }> {
  if (torchVariantOf(t.torch) !== 'rocm') return { t }
  const found = (t.archs ?? []).map(gfxOf).filter((g): g is string => !!g)
  if (!found.length) return { t, extras }
  const need = rocmExtras(found)
  const have = new Set((extras ?? '').split(',').filter(Boolean))
  if (have.has('device-all') || need.split(',').every((e) => have.has(e))) return { t, extras }
  logLine(`This PC's GPU is ${[...new Set(found)].join(', ')} — adding its kernels`)
  await installTorch(uv, { torch: t.torch, torchvision: t.torchvision, torchaudio: t.torchaudio, variant: 'rocm', extras: need })
  return { t: await torchInfo(), extras: need }
}

/** What a check of PyTorch says, for the log; AMD's device order goes to the GPU list (`gpus.ts`). */
function noteTorch(t: TorchInfo): void {
  const variant = torchVariantOf(t.torch)
  logLine(`Python ${t.python} · torch ${t.torch} · ${variant === 'rocm' ? `ROCm (HIP ${t.hip ?? '?'})` : `CUDA ${t.cuda ?? 'n/a'}`}${t.devices.length ? ` · ${t.devices.join(', ')}` : ''}`)
  if (variant === 'rocm' && t.devices.length) setHipOrder(t.devices)
  if (variant !== 'cpu' && !t.cuda_available) logLine(gpuUnseen(variant, t))
}

function gpuUnseen(variant: TorchVariant, t?: TorchInfo): string {
  const fix = variant === 'rocm' ? 'Updating the AMD graphics driver (AMD Software: Adrenalin Edition) usually fixes this.' : 'Updating the NVIDIA driver usually fixes this.'
  return `Warning: PyTorch doesn’t see ${variant === 'rocm' ? 'your AMD GPU' : 'a CUDA GPU'} — ComfyUI runs on the CPU (slow) until it does. ${fix}${t?.note ? ` (${t.note})` : ''}`
}

/** What a check found, as `current.json` keeps it. */
function torchFacts(t: TorchInfo, extras?: string): Pick<ComfyEngineInstalled, 'python' | 'torch' | 'cuda' | 'hip' | 'variant' | 'extras' | 'gpuSeen' | 'devices' | 'deviceMem'> {
  const variant = torchVariantOf(t.torch)
  return { python: t.python, torch: t.torch, cuda: t.cuda, hip: t.hip ?? null, variant, ...(variant === 'rocm' && extras ? { extras } : {}), ...(variant === 'cpu' ? {} : { gpuSeen: t.cuda_available, devices: t.devices, ...(t.mem?.length ? { deviceMem: t.mem } : {}) }) }
}

/** PyTorch stays the build that was installed: a requirement asking for a newer one fails instead of swapping CUDA for PyPI's CPU build. */
function writeConstraints(t: TorchInfo): void {
  writeFileSync(constraintsFile(), [`torch==${t.torch}`, `torchvision==${t.torchvision}`, `torchaudio==${t.torchaudio}`].join('\n') + '\n')
}

async function torchInfo(env?: NodeJS.ProcessEnv): Promise<TorchInfo> {
  return parseVerify<TorchInfo>(await runLogged(venvPython(), ['-c', VERIFY_TORCH], { quiet: true, env }))
}

/**
 * ComfyUI's requirements (+ ComfyUI Manager's) for the code in `dir`. ComfyUI Manager works with the git program
 * (GitPython) or, where there's none, libgit2 (pygit2 — what ComfyUI's own desktop app runs it on), but lists only
 * GitPython: on a PC without Git it failed to load, and the start-up test with it.
 */
async function installRequirements(uv: string, dir: string): Promise<void> {
  const reqs = ['-r', join(dir, 'requirements.txt')]
  if (existsSync(join(dir, 'manager_requirements.txt'))) reqs.push('-r', join(dir, 'manager_requirements.txt'), 'pygit2')
  await runLogged(uv, ['pip', 'install', '--python', venvPython(), '--constraint', constraintsFile(), ...reqs])
}

/** ComfyUI's own start-up test: every node loads, then it exits (on the CPU — a busy GPU is left alone). */
async function quickTest(dir: string, env?: NodeJS.ProcessEnv): Promise<void> {
  ensureDataDirs()
  await runLogged(
    venvPython(),
    ['main.py', '--quick-test-for-ci', '--cpu', '--disable-auto-launch', '--base-directory', dataDir(), '--temp-directory', join(tmpdir(), `stitch-comfy-check-${process.pid}`), '--enable-manager'],
    { cwd: dir, timeoutMs: 6 * 60_000, env }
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

    const have = await torchInfo().catch(() => undefined)
    // Already there and no internet: it carries on with what it has.
    const want = have ? await resolveTorch(uv).catch(() => undefined) : await resolveTorch(uv)
    step(
      want?.variant === 'cpu'
        ? 'Installing PyTorch for the CPU (no GPU it can use was found)'
        : `Installing PyTorch${want ? ` ${want.torch.replace(/\+.*/, '')}` : ''} for your ${want?.variant === 'rocm' ? 'AMD GPU (ROCm, ≈4 GB' : 'GPU (≈3 GB'}, first time only)`
    )
    if (want && torchBetter(want.torch, have?.torch)) await installTorch(uv, want)
    else logLine(`PyTorch ${have?.torch} is already there`)
    const fit = await fitKernels(uv, await torchInfo(), want?.variant === 'rocm' ? want.extras : readJson<ComfyEngineInstalled>(currentFile())?.extras)
    const t = fit.t
    writeConstraints(t)
    noteTorch(t)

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
      ...torchFacts(t, fit.extras),
      installedAt: prev?.installedAt ?? Date.now(),
      ...(prev?.previous ? { previous: prev.previous } : {})
    } satisfies ComfyEngineInstalled & { format: number })
    logLine(`✓ ComfyUI ${b.version} is ready`)
    // Stitch's own ComfyUI is the one in use from now on (the user can switch back to theirs in Settings → GPUs).
    if (getSettings().comfyEngine?.use === 'external') updateSettings({ comfyEngine: { use: 'bundled' } })
    if (getSettings().comfyEngine?.install) updateSettings({ comfyEngine: { install: false } })
    await hooks?.installed()
    // A card that shares the PC's memory: how much of it ComfyUI can hold is measured once it's up.
    scheduleRoomCheck(20_000)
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
    for (const p of [appsDir(), venvDir(), pythonDir(), torchStage(), join(root, 'downloads'), join(root, 'uv-cache'), currentFile(), constraintsFile(), torchFile()]) {
      if (existsSync(p)) await rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
    }
    if (opts.data && existsSync(dataDir())) await shell.trashItem(dataDir())
    logLine('✓ Removed Stitch’s ComfyUI')
  })
}

// ─── Places ──────────────────────────────────────────────────────────────────

/**
 * Drives the engine can go on, most free space first; the default (~/.stitch/comfyui) suggested when its drive has room.
 * Asked asynchronously with a short patience per drive (`drives.ts`): `statfsSync` on a drive streaming a model froze
 * the app for minutes.
 */
export async function enginePlaces(): Promise<ComfyEnginePlace[]> {
  const def = defaultRoot()
  const defDrive = parsePath(def).root.toUpperCase()
  const found = await drives(def)
  const out: ComfyEnginePlace[] = await Promise.all(
    found
      .filter((d) => d.freeGb >= 1)
      .map(async (d) => {
        const dir = d.root.toUpperCase() === defDrive ? def : join(d.root, 'Stitch', 'ComfyUI')
        return { dir, drive: d.drive, freeGb: d.freeGb, ...((await existsSoon(join(dir, 'current.json'))) ? { exists: true } : {}) }
      })
  )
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
async function recipeCheck(dir: string, env?: NodeJS.ProcessEnv): Promise<void> {
  if (!hooks) return
  ensureDataDirs()
  const port = await freePort()
  const temp = join(tmpdir(), `stitch-comfy-check-${process.pid}-${port}`)
  const args = ['main.py', '--cpu', '--listen', '127.0.0.1', '--port', String(port), '--disable-auto-launch', '--base-directory', dataDir(), '--temp-directory', temp, '--output-directory', temp]
  const extra = hooks.extraModelPaths()
  if (extra) args.push('--extra-model-paths-config', extra)
  logLine(`$ python ${args.join(' ')}`)
  const proc = spawn(venvPython(), args, { cwd: dir, env: env ?? pyEnv(), windowsHide: true })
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
      if (proc.exitCode !== null) throw new Error(`ComfyUI stopped while starting on this update — ${tail.slice(-3).join(' · ')}`)
      if (Date.now() > until) throw new Error('ComfyUI took more than 5 minutes to start on this update')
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
    if (broken.length) throw new Error(`This update would break ${broken.length} of Stitch's recipes — ${broken.slice(0, 2).join(' · ')}`)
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

// ─── PyTorch updates ─────────────────────────────────────────────────────────

function torchStatus(): ComfyTorchUpdate {
  const saved = readJson<ComfyTorchUpdate>(torchFile()) ?? {}
  const cur = installedEngine()
  return cur?.torch && saved.latest ? { ...saved, available: torchBetter(saved.latest, cur.torch) } : saved
}

function saveTorchStatus(patch: ComfyTorchUpdate): void {
  try {
    writeJson(torchFile(), { ...(readJson<ComfyTorchUpdate>(torchFile()) ?? {}), ...patch })
  } catch {
    /* no engine folder yet */
  }
  engineChanged()
}

/** The newest PyTorch for this PC's GPU and driver. */
export async function checkTorchUpdate(): Promise<ComfyTorchUpdate> {
  if (!installedEngine()) return {}
  try {
    const uv = await fetchUv({ log: () => {}, canceled: () => false })
    const want = await resolveTorch(uv)
    saveTorchStatus({ latest: want.torch, checkedAt: Date.now(), error: undefined })
  } catch (err) {
    saveTorchStatus({ checkedAt: Date.now(), error: err instanceof Error ? err.message : String(err) })
  }
  return torchStatus()
}

/** Not this set's fault (renders, another program): tried again at the next check, not remembered as failed. */
class TorchNotNow extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Renders in progress finish first. */
async function untilRendersDone(): Promise<void> {
  const until = Date.now() + 2 * 60 * 60_000
  while (hooks?.rendering()) {
    if (canceled) throw new Error('Canceled')
    if (Date.now() > until) throw new TorchNotNow('Renders kept going for two hours — trying again at the next check')
    await sleep(3000)
  }
}

/** Windows keeps a loaded library locked: something still running on this Python (a ComfyUI of another profile, a linked PC's) would leave half a PyTorch behind. */
async function untilPythonFree(): Promise<void> {
  const lib = join(venvDir(), 'Lib', 'site-packages', 'torch', 'lib', 'torch_cpu.dll')
  for (let i = 0; i < 20; i++) {
    try {
      closeSync(openSync(lib, 'r+'))
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      await sleep(1500)
    }
  }
  throw new TorchNotNow('Something else is still running on ComfyUI’s Python — trying again at the next check')
}

/**
 * `fn` with the ComfyUIs this PC runs stopped (renders in progress finish first, ≤ 15 min), started again after —
 * for writing into ComfyUI's Python: Windows keeps a loaded library locked, so a package ComfyUI has imported (an
 * extension's opencv `cv2.pyd`) can't be replaced while it runs ("Access is denied", os error 5).
 */
export async function withComfyStopped<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const until = Date.now() + 15 * 60_000; hooks?.rendering() && Date.now() < until; ) {
    if (signal?.aborted) throw new Error('Canceled')
    await sleep(3000)
  }
  const running = (await hooks?.stopAll()) ?? []
  try {
    return await fn()
  } finally {
    hooks?.startAgain(running)
  }
}

/** A file in use on Windows (a library a running Python has loaded): what uv / pip say then. */
export const FILE_IN_USE = /os error (5|32)\b|Access is denied|being used by another process|WinError (5|32)\b/i

/**
 * ComfyUIs stopped, this set into the venv, them started again; the set before goes back when it doesn't work
 * (`check` = more to pass on it before it counts, while they're stopped).
 */
async function switchTorch(uv: string, want: TorchBuild, cur: ComfyEngineInstalled, check?: () => Promise<void>): Promise<TorchInfo> {
  const running = (await hooks?.stopAll()) ?? []
  try {
    await untilPythonFree()
    const held = heldTorch()
    const before = held ? { ...held, ...(held.variant === 'rocm' && cur.extras ? { extras: cur.extras } : {}) } : undefined
    try {
      await installTorch(uv, want)
      const fit = await fitKernels(uv, await torchInfo(), want.extras)
      const t = fit.t
      if (t.torch !== want.torch) throw new Error(`Asked for PyTorch ${want.torch}, got ${t.torch}`)
      noteTorch(t)
      if (want.variant !== 'cpu' && !t.cuda_available) throw new Error(`PyTorch ${t.torch} doesn't see your GPU${want.variant === 'rocm' ? ' — updating the AMD graphics driver usually fixes this' : ''}${t.note ? ` (${t.note})` : ''}`)
      await check?.()
      writeConstraints(t)
      const { extras: _extras, gpuSeen: _seen, devices: _devices, deviceMem: _mem, hip: _hip, ...rest } = cur
      writeJson(currentFile(), { ...rest, format: FORMAT, ...torchFacts(t, fit.extras), ...(before ? { torchBefore: before } : {}) })
      scheduleRoomCheck(60_000) // another PyTorch: its runtime may give a program more, or less, of the card
      return t
    } catch (err) {
      if (before) {
        const stopped = canceled
        canceled = false
        logLine(`Putting PyTorch ${before.torch} back`)
        await installTorch(uv, before).catch((e: unknown) => logLine(`✗ ${e instanceof Error ? e.message : String(e)}`))
        canceled = stopped
      }
      throw err
    }
  } finally {
    hooks?.startAgain(running)
  }
}

/** The newest PyTorch for this PC: downloaded next to the one in use, ComfyUI tested on it, then swapped in once renders are done. */
export function updateTorch(): Promise<void> {
  return queued('updating', async () => {
    const cur = installedEngine()
    if (!cur) throw new Error("Stitch's ComfyUI isn't installed")
    const code = join(engineRoot(), cur.dir)
    const step = stepper(['Find the newest', 'Download', 'Start-up test', 'Recipe check', 'Wait for renders', 'Switch'])
    log.length = 0
    step('Finding the newest PyTorch for your GPU')
    const uv = await fetchUv({ log: logLine, canceled: () => canceled })
    const want = await resolveTorch(uv)
    saveTorchStatus({ latest: want.torch, checkedAt: Date.now(), error: undefined })
    if (cur.torch && !torchBetter(want.torch, cur.torch)) {
      logLine(`PyTorch ${cur.torch} is the newest for this PC`)
      return
    }
    logLine(`Updating PyTorch ${cur.torch ?? '?'} → ${want.torch}`)
    const stage = torchStage()
    if (want.variant === 'rocm' || cur.variant === 'rocm') {
      // AMD's PyTorch brings its ROCm runtime as packages of their own, so it can't be tried from a folder beside the
      // venv: it goes in once renders are done, has to see the GPU and pass both checks, and the set before goes back
      // when it doesn't.
      try {
        step('Waiting for renders to finish')
        await untilRendersDone()
        step(`Installing PyTorch ${want.torch} (≈4 GB) and checking ComfyUI on it`)
        await switchTorch(uv, want, cur, async () => {
          await quickTest(code)
          await recipeCheck(code)
        })
        saveTorchStatus({ failed: undefined })
        logLine(`✓ ComfyUI runs on PyTorch ${want.torch}`)
      } catch (err) {
        if (!canceled && !(err instanceof TorchNotNow)) saveTorchStatus({ failed: { version: want.torch, error: err instanceof Error ? err.message : String(err) } })
        throw err
      }
      return
    }
    try {
      step(`Downloading PyTorch ${want.torch} (≈3 GB)`)
      await rm(stage, { recursive: true, force: true })
      await runLogged(uv, ['pip', 'install', '--python', venvPython(), '--target', stage, '--no-deps', '--index-url', `${TORCH_BASE}/${want.variant}`, `torch==${want.torch}`, `torchvision==${want.torchvision}`, `torchaudio==${want.torchaudio}`])

      step('Checking that ComfyUI starts on it')
      const env = { ...pyEnv(), PYTHONPATH: stage }
      const t = await torchInfo(env)
      if (t.torch !== want.torch) throw new Error(`The test ran on PyTorch ${t.torch}, not ${want.torch}`)
      if (want.variant !== 'cpu' && !t.cuda_available) throw new Error(`PyTorch ${want.torch} doesn't see your GPU — updating the NVIDIA driver usually fixes this${t.note ? ` (${t.note})` : ''}`)
      await quickTest(code, env)

      step("Checking Stitch's recipes on it")
      await recipeCheck(code, env)

      step('Waiting for renders to finish')
      await untilRendersDone()

      step('Switching to it')
      await switchTorch(uv, want, cur)
      saveTorchStatus({ failed: undefined })
      logLine(`✓ ComfyUI runs on PyTorch ${want.torch}`)
    } catch (err) {
      if (!canceled && !(err instanceof TorchNotNow)) saveTorchStatus({ failed: { version: want.torch, error: err instanceof Error ? err.message : String(err) } })
      throw err
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }).catch(() => {})
    }
  })
}

/** Back to the PyTorch before the last update, e.g. when a custom node doesn't take the new one. */
export function rollbackTorch(): Promise<void> {
  return queued('updating', async () => {
    const cur = installedEngine()
    const back = cur?.torchBefore
    if (!cur || !back) throw new Error('There is no earlier PyTorch to go back to')
    log.length = 0
    logLine(`Going back to PyTorch ${back.torch}`)
    const uv = await fetchUv({ log: logLine, canceled: () => canceled })
    await untilRendersDone()
    await switchTorch(uv, back, cur)
    // Not offered again by itself.
    if (cur.torch) saveTorchStatus({ failed: { version: cur.torch, error: 'You went back to the version before it' } })
    logLine(`✓ Back on PyTorch ${back.torch}`)
  })
}

/** A check 4 min after start and every 6 h; a newer build (not one that failed before) installs by itself. */
function autoTorchTick(): void {
  if (!installedEngine() || !bundledComfy()) return
  if (busy) return void setTimeout(autoTorchTick, 10 * 60_000).unref()
  void checkTorchUpdate().then((u) => {
    if (u.available && u.latest && u.failed?.version !== u.latest) void updateTorch().catch(() => {})
  })
}

export function initEngine(): void {
  // The setup intro asked for it and it isn't there yet (Stitch closed mid-way, or no internet then): carry on.
  setTimeout(() => {
    if (getSettings().comfyEngine?.install && !installedEngine() && bundle() && !busy) void installEngine().catch(() => {})
  }, 8000).unref()
  void refreshBackend()
  // A PyTorch that didn't see the card when it was checked (an old driver): looked at again, so a driver update is enough.
  setTimeout(() => void recheckGpu(), 25_000).unref()
  // A card that shares the PC's memory: what ComfyUI can hold there goes into the list of cards, and is measured
  // once per PyTorch and per split of the memory (a minute with ComfyUI stopped, while nothing renders).
  setGpuNotes(cardNote)
  scheduleRoomCheck(45_000)
  setInterval(() => void autoRoomCheck(), 6 * 60 * 60_000).unref()
  setTimeout(autoUpdateTick, 3 * 60_000).unref()
  setInterval(autoUpdateTick, 6 * 60 * 60_000).unref()
  setTimeout(autoTorchTick, 4 * 60_000).unref()
  setInterval(autoTorchTick, 6 * 60 * 60_000).unref()
}

/** What this PC's models run on now (asked at start and before each PyTorch check). */
async function refreshBackend(): Promise<void> {
  try {
    const list = await detectGpus()
    hasGpu = list.length > 0
    backend = await gpuBackend()
    engineChanged()
  } catch {
    /* as it was */
  }
}

/** `gpuSeen: false` in the engine's record → one more look; ComfyUI moves to the GPU at its next start when it's there now. */
async function recheckGpu(): Promise<void> {
  const cur = installedEngine()
  if (!cur || busy || torchKind(cur.torch) === 'cpu' || cur.gpuSeen !== false || !bundledComfy()) return
  await refreshBackend()
  if (backend !== torchKind(cur.torch)) return
  try {
    const t = await torchInfo()
    if (!t.cuda_available || t.torch !== cur.torch) return
    noteTorch(t)
    writeJson(currentFile(), { ...cur, format: FORMAT, gpuSeen: true, devices: t.devices, ...(t.mem?.length ? { deviceMem: t.mem } : {}) })
    logLine('✓ PyTorch sees the GPU now — ComfyUI uses it from its next start')
    hooks?.restartWhenIdle()
    engineChanged()
  } catch {
    /* next start */
  }
}

// ─── A card that shares the PC's memory: how much of its own one program gets ──
//
// AMD's ROCm runtime for Windows (ROCclr's PAL backend — palmemory.cpp `Memory::create`) takes a program's memory from
// the PC instead of the card once the program holds more than 98 % of one of the card's two memory regions — the
// smaller when both exist. A Radeon 8060S with 96 GB set aside has them as 64 + 32 GB: 31.4 GB a program, measured.
// The test is made before each block on what the program holds then, so two big blocks asked for up front both come
// from the card. `resources/comfy-nodes/stitch_card/room_check.py` measures the ceiling here and proves the blocks;
// ComfyUI's node of the same folder takes them before a render.

function cardScript(): string | undefined {
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'comfy-nodes')] : [join(app.getAppPath(), 'resources', 'comfy-nodes'), join(__dirname, '../../resources/comfy-nodes'), join(process.cwd(), 'resources', 'comfy-nodes')]
  const d = dirs.find((d) => existsSync(join(d, 'stitch_card', 'room_check.py')))
  return d ? join(d, 'stitch_card', 'room_check.py') : undefined
}

interface RoomLine {
  phase: string
  step?: string
  done?: boolean
  ok?: boolean
  ceiling?: number | null
  factor?: number | null
  held?: number
  sizes?: number[]
  stopped?: number
  counted?: number
  note?: string | null
}

/** One run of the check; its last line (a run the driver ended still says how far it got). */
async function runRoom(args: string[]): Promise<RoomLine | undefined> {
  const script = cardScript()
  if (!script) return undefined
  const out = await runLogged(venvPython(), ['-I', script, ...args], { quiet: true, timeoutMs: 5 * 60_000, anyExit: true })
  const lines = out.split(/\r?\n/).filter((l) => l.startsWith('@@room '))
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i].slice(7)) as RoomLine
    } catch {
      /* a cut-off line: the one before */
    }
  }
  return undefined
}

/** The cards whose check is due: never made, or made for another split of the memory or another PyTorch. */
async function roomDue(force: boolean): Promise<GpuLive[]> {
  const cur = installedEngine()
  if (!cur || torchKind(cur.torch) !== 'rocm' || cur.gpuSeen === false || !bundledComfy() || !cardScript()) return []
  if (/^(off|0)$/i.test(process.env.STITCH_COMFY_ROOM_CHECK ?? '')) return []
  const gpus = await gpuStats().catch(() => [] as GpuLive[])
  return gpus.filter((g) => g.vendor === 'amd' && g.integrated && (g.memOwn ?? 0) >= OWN_ENOUGH && (force || !roomFor(cur, g)))
}

/** With this little of the card's own memory free something else is on it (a text model): the check waits. */
const ROOM_FREE = 0.7

/**
 * Measure one card (ComfyUIs stopped by the caller). Undefined = not now (the card is in use).
 * The second block is tried smaller until the driver gives it from the card: each try is its own program.
 */
async function measureRoom(g: GpuLive, torch: string, force: boolean): Promise<TorchRoomCheck | undefined> {
  gpusChanged()
  const now = (await gpuStats().catch(() => [] as GpuLive[])).find((x) => x.index === g.index) ?? g
  const own = now.memOwn ?? 0
  const free = own - (now.memOwnUsed ?? 0)
  if (free < own * ROOM_FREE && !force) return undefined
  const giB = (n: number): string => (n / 2 ** 30).toFixed(2)
  const check: TorchRoomCheck = { index: g.index, own, shared: now.memShared ?? 0, torch, ceiling: null, held: 0, at: Date.now() }
  const c = await runRoom(['ceiling', '--device', String(g.index), '--limit', giB(free - CARD_MARGIN)])
  if (!c?.done) return { ...check, note: `the check stopped${c?.step ? ` (${c.step}${c.held ? ` at ${gb(c.held)} GB` : ''})` : ''}` }
  check.held = c.held ?? 0
  if (c.note) check.note = c.note
  if (typeof c.ceiling !== 'number') {
    logLine(`Models can use all of ${shortGpuName(g.name)}’s own memory (${gb(check.held)} GB held by one program, none of it borrowed)`)
    return check
  }
  check.ceiling = c.ceiling
  if (c.factor && c.factor > 1) check.factor = c.factor
  logLine(`AMD’s runtime gives one program ${gb(c.ceiling)} GB of ${shortGpuName(g.name)}’s own ${gb(own)} GB, then takes the PC’s memory`)
  if (own - c.ceiling < 6 * 2 ** 30) return check
  const first = c.ceiling - 2 ** 30
  const top = free - CARD_MARGIN - first - 2 ** 30
  for (const share of [1, 0.9, 0.8, 0.65, 0.5]) {
    const second = top * share
    if (second < 4 * 2 ** 30) break
    const r = await runRoom(['blocks', '--device', String(g.index), '--first', giB(first), '--second', giB(second)])
    if (r?.done && r.ok && r.sizes?.length === 2) {
      check.blocks = r.sizes
      delete check.blocksNote
      logLine(`✓ Taken up front it gives ${gb(r.sizes[0] + r.sizes[1])} GB (${gb(r.sizes[0])} + ${gb(r.sizes[1])}) — ComfyUI does that before a render, so models stay on the card`)
      break
    }
    check.blocksNote = r?.note ?? `the check stopped${r?.step ? ` at “${r.step}”` : ''}`
    logLine(`  ${gb(first)} + ${gb(second)} GB up front: ${check.blocksNote}`)
    if (r?.done && r.stopped === 0) break
  }
  return check
}

let roomTries = 0
let roomTimer: NodeJS.Timeout | undefined

/**
 * The check, for every card it's due for (`force` = again, whatever is kept): ComfyUIs stop for it — it needs the card
 * to itself for a minute — and start again with what it found.
 */
export function checkOwnRoom(force = false): Promise<void> {
  return queued('updating', async () => {
    const due = await roomDue(force)
    if (!due.length) return
    stepper(['Memory'])('Measuring how much of the card’s memory models can use')
    let waiting = false
    await withComfyStopped(async () => {
      await sleep(2500) // the card's memory is free once the ComfyUIs are gone
      for (const g of due) {
        const cur = installedEngine()
        if (!cur) return
        const found = await measureRoom(g, cur.torch ?? '', force)
        if (!found) {
          waiting = true
          logLine(`${shortGpuName(g.name)} is in use — measuring its memory later`)
          continue
        }
        const now = installedEngine()
        if (!now) return
        writeJson(currentFile(), { ...now, format: FORMAT, ownRoom: [...(now.ownRoom ?? []).filter((c) => c.index !== g.index), found] })
      }
      gpusChanged()
      await hooks?.relaunchWith().catch(() => {})
    })
    if (waiting && !force) scheduleRoomCheck(20 * 60_000)
  })
}

function scheduleRoomCheck(ms: number): void {
  if (roomTimer) clearTimeout(roomTimer)
  roomTimer = setTimeout(() => {
    roomTimer = undefined
    void autoRoomCheck()
  }, ms)
  roomTimer.unref()
}

/** By itself: only while nothing renders and nothing else of the engine runs; a card in use is asked again later. */
async function autoRoomCheck(): Promise<void> {
  if (!(await roomDue(false)).length) return
  if (busy || hooks?.rendering()) {
    if (++roomTries <= 12) scheduleRoomCheck(15 * 60_000)
    return
  }
  if (++roomTries > 12) return
  await checkOwnRoom().catch(() => {})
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
