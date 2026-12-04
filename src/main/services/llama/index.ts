// The llama.cpp text engine: llama-server on 127.0.0.1 with one GGUF model loaded at a time, its
// layers placed on this PC's GPUs and, when they aren't enough, GPUs on linked nodes (plan.ts).
// Each node GPU runs llama.cpp's rpc-server on the node's loopback; llama-server reaches it through
// a local tunnel over the authenticated link (rpc-server itself has no authentication, so it is
// never exposed to the network).
//
// The server is the `llamacpp` text connector (OpenAI-compatible). Every local GGUF is one of its
// models: a request for another model (or a longer context) loads it just in time — replies in
// flight finish first, concurrent requests share one load, and an idle model can unload itself.
import { app } from 'electron'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { freemem, homedir, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { DeepPartial, GgufFile, GpuLive, LlamaDevice, LlamaStatus } from '@shared/ipc'
import type { LlamaPlacement, LlamaPlan } from '@shared/llama'
import { cleanModelLoad, llamaLoadSig, llamaStrategy, withModelLoad } from '@shared/llama'
import type { AppSettings, LlamaModelLoad, LlmConnector, LlmModelInfo } from '@shared/types'
import { emit, handle } from '../../ipc'
import { getSecret, getSettings, setSecret, updateSettings } from '../../settings'
import { db } from '../../store'
import { linkedNodes, nodeLink, onClusterChange } from '../../cluster'
import { onPoolChange, poolHost, poolHosts } from '../pool'
import { matchGpu, shortGpuName } from '@shared/gpus'
import { gpuStats } from '../../cluster/hardware'
import { HF_ORIGIN, hfToken } from '../models/hf'
import { startHubFile } from '../models/downloads'
import { modelsHome } from '../models/home'
import { ggufMeta, ggufMetaAsync, peekGgufMeta, type GgufMeta } from './gguf'
import { llamaHardware, setLlamaCpuFeatures } from './hardware'
import {
  checkLlamaUpdates,
  ensureLlama,
  ensureLlamaBuild,
  ensureRocmRuntime,
  exe,
  failNext,
  installedLlama,
  lastLlamaCheck,
  llamaEnv,
  llamaForFlavor,
  llamaRoot,
  nextLlama,
  promoteNext,
  removeLlamaBuild,
  runtimeInfo,
  pruneLlamaBuilds,
  setLlamaRunningDir,
  startLlamaAutoUpdate,
  updateLlama,
  useLlamaBuild,
  wantedFlavor,
  type LlamaInstall
} from './install'
import { planLoad, type PlanModel } from './plan'
import { prepareNode } from './mirror'
import { modelUses } from '../llm/inuse'

const run = promisify(execFile)
export const LLAMA_CONNECTOR = 'llamacpp'
const MAX_LOG = 3000
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// Filled in by registerLlama(): userData isn't final (dev profiles) until the app has started.
let status: LlamaStatus = { state: 'stopped', connectorId: 'llamacpp' }
let proc: ChildProcess | null = null
const logs: string[] = []

/** The model llama-server has loaded (or is loading). */
interface Loaded {
  entry: ModelEntry
  ctx: number
  port: number
  inst: LlamaInstall
  /** llamaLoadSig() of the settings it loaded with. */
  sig: string
}
let loaded: Loaded | null = null

// ─── Flow pins (services/flows) ──────────────────────────────────────────────
// An automated flow can ask for its text model on particular devices (a GPU with room, a linked PC's
// GPU, or the CPU) — the way around a GPU that's full with an image model. While the pin lasts, loads of
// that file place it there with automatic placement; everything else follows Settings → Text engine.

interface Pin {
  owner: string
  path: string
  /** Device keys ('local:<gpu>', '<nodeId>:<gpu>'), or ['cpu'] for RAM only. */
  devices: string[]
}
let pin: Pin | null = null

export function pinLlama(owner: string, path: string, devices: string[]): void {
  pin = { owner, path, devices: devices.length ? devices : ['cpu'] }
}

export function unpinLlama(owner: string): void {
  if (pin?.owner === owner) pin = null
}

function pinFor(path: string | undefined): Pin | null {
  return pin && path && samePath(pin.path, path) ? pin : null
}

/** Load options for one load only (Model server → Load model without "Remember"): kept while that model stays the one loaded. */
let once: { path: string; load: LlamaModelLoad } | null = null

/** A model's own load options: a one-off load's, else the ones remembered for it. */
function modelLoad(path: string | undefined): LlamaModelLoad | undefined {
  if (!path) return undefined
  if (once && samePath(once.path, path)) return once.load
  const id = resolveModel(path)?.id
  return (id && getSettings().llama.models?.[id]) || undefined
}

/** The engine's settings for `path` with its own load options over them (no flow pin). */
function modelCfg(path: string | undefined): AppSettings['llama'] {
  return withModelLoad(getSettings().llama, modelLoad(path))
}

/** llamaLoadSig() of what a load of `path` would use. */
const sigFor = (path: string | undefined): string => llamaLoadSig(modelCfg(path), modelLoad(path))

/** The settings a load of `path` uses: its own load options, and a flow's pin turns every other device off and places automatically. */
function cfgFor(path: string | undefined, devices: LlamaDevice[]): AppSettings['llama'] {
  const cfg = modelCfg(path)
  const p = pinFor(path)
  if (!p) return cfg
  const keep = new Set(p.devices)
  return { ...cfg, strategy: 'auto', off: devices.map((d) => d.key).filter((k) => !keep.has(k)), gpuLayers: 'auto' }
}

/** Is the loaded model where the pin wants it? (A pin to devices it already fills needs no reload.) */
function matchesPin(p: Pin): boolean {
  const on = (status.plan?.devices ?? []).filter((d) => d.bytes > 32 * 2 ** 20).map((d) => d.key)
  const want = p.devices.filter((k) => k !== 'cpu')
  return on.length === want.length && want.every((k) => on.includes(k))
}

/** Every GGUF the engine can load, as its connector lists them (for the flow planner). */
export function llamaModelFiles(): { id: string; name: string; path: string; size: number; where: string }[] {
  return modelEntries()
}
/** The last model that ran, for requests that don't name one after an idle unload. */
let recent: { path: string; ctx: number } | null = null
/**
 * The model the user loaded on purpose (Model server, Text engine): it stays until they eject it or something else takes
 * its place — no idle unload unless it has its own (a model that came with a request lets go on the engine's timer).
 */
let held: string | null = null
export const llamaHeld = (): boolean => !!held && !!loaded && samePath(held, loaded.entry.path)
/** Contexts that ran out of memory for a model, for a while: the next request doesn't try them again. */
const ctxCaps = new Map<string, { ctx: number; at: number }>()
const CTX_CAP_MS = 10 * 60_000
function ctxCap(path: string): number | undefined {
  const c = ctxCaps.get(path.toLowerCase())
  return c && Date.now() - c.at < CTX_CAP_MS ? c.ctx : undefined
}
/** Who wants to hear the engine change state, and what it writes while it works (`services/serve`'s log). */
const statusHooks = new Set<(s: LlamaStatus) => void>()
export function onLlamaStatus(fn: (s: LlamaStatus) => void): void {
  statusHooks.add(fn)
}
let lineHook: ((line: string) => void) | undefined
export function setLlamaLineHook(fn: typeof lineHook): void {
  lineHook = fn
}
/** The load or switch in progress; concurrent requests wait on it instead of starting their own. */
let op: Promise<void> | null = null
let lastFail: { path: string; ctx: number; at: number; error: Error } | null = null
/** A request was just handed the loaded model (it's about to send): don't evict it. */
let lastGrant = 0
let lastActivity = 0
/** Bumped by Stop: a switch still waiting for replies in flight is called off. */
let generation = 0
let usedNodes: { node: string; gpu: number; tag: string }[] = []

/** A linked PC or a device lending its memory (services/pool, ids `pool:<id>`): what loading a model needs of either. */
interface Host {
  online: boolean
  rec: { name: string }
  /** The only llama.cpp build it lends with (the phone app's): loads that use it run on that build. */
  fixedBuild?: string
  call(op: 'rpc.start' | 'rpc.stop', args: { gpu?: number; tag?: string }, timeout?: number): Promise<unknown>
  service(kind: 'rpc', gpu: number): { state: string; progress?: number } | undefined
  tunnel(kind: 'rpc', gpu: number): Promise<number>
  closeTunnel(kind: 'rpc', gpu: number): void
}
const hostLink = (id: string): Host | undefined => (id.startsWith('pool:') ? poolHost(id) : nodeLink(id))

function initialStatus(): LlamaStatus {
  const inst = installedLlama()
  return { state: inst ? 'stopped' : 'missing', installed: inst ? { tag: inst.tag, flavor: inst.flavor } : undefined, connectorId: LLAMA_CONNECTOR }
}

function set(patch: Partial<LlamaStatus>): void {
  status = { ...status, ...patch }
  emit('llama:status', status)
  for (const fn of statusHooks) fn(status)
}

function log(line: string): void {
  logs.push(line)
  if (logs.length > MAX_LOG) logs.splice(0, logs.length - MAX_LOG)
}

export function llamaRunning(): boolean {
  return status.state === 'running' && !!proc
}

/**
 * May work nobody asked for (Stitch's mind, a task resuming by itself — `LlmRequest.background`) use the text engine
 * for `model` now? Only when it already holds that model, or when the user lets it start by itself (Settings → Text
 * engine → Start the text engine when Stitch opens). The model loads when someone asks for it, not on its own: with the
 * option off the mind had loaded a 26B model onto the GPUs after every start, and with no idle unload it stayed there.
 */
export function llamaMayServe(model?: string): boolean {
  if (getSettings().llama.autoStart) return true
  if (!loaded || !llamaRunning() || op) return false
  const entry = model ? resolveModel(model) : undefined
  return !entry || samePath(loaded.entry.path, entry.path)
}

/** Why a background request didn't run (its callers skip quietly). */
export const NOT_LOADED = 'The text model isn’t loaded, and Stitch doesn’t load it for work nobody asked for (Settings → Text engine → Start the text engine when Stitch opens).'

// ─── Devices ─────────────────────────────────────────────────────────────────

const short = shortGpuName

/**
 * Memory CUDA (and so llama.cpp) can't use on each GPU of this PC beyond what nvidia-smi calls used —
 * Windows' display driver model keeps some back. Measured from llama.cpp's own device list.
 */
const reserve = new Map<number, number>()
/**
 * What llama.cpp itself counts as each card's memory with a Vulkan / ROCm build (bytes) — it has the last word on what
 * fits, and on an APU its figure isn't Windows' "dedicated" one (the driver may add memory the card borrows).
 */
const seenTotal = new Map<number, number>()
/** The same for linked PCs' GPUs (device key), read from their rpc-servers. */
const nodeReserve = new Map<string, number>()
/** What the previous load held on linked PCs' GPUs when it was switched out. */
let freed: { at: number; bytes: Map<string, number> } = { at: 0, bytes: new Map() }
let calibrated = false

/** A device llama.cpp lists that is a GPU of this PC (not RAM, not a linked PC's): "CUDA0", "Vulkan0", "ROCm0". */
const isLocalGpu = (name: string): boolean => !/^(RPC|CPU|Host)/i.test(name)

/** "AMD Radeon(TM) 8060S Graphics (65536 MiB, 64000 MiB free)" → the card's name. */
const listedName = (desc: string): string => desc.replace(/\s*\(\d+ MiB, \d+ MiB free\)\s*$/, '').trim()

/** The listed device that is this card: CUDA by its number, others by name (the only one there is when one was planned). */
function listedFor(g: GpuLive, listed: { name: string; desc: string }[], visible: number[], cuda: boolean, taken = new Set<string>()): { name: string; desc: string } | undefined {
  if (cuda) return listed.find((x) => x.name === `CUDA${visible.indexOf(g.index)}`)
  const local = listed.filter((x) => isLocalGpu(x.name) && !taken.has(x.name))
  const hit = matchGpu(
    local.map((x) => listedName(x.desc)),
    g.name
  )
  return hit >= 0 ? local[hit] : local.length === 1 && visible.length === 1 ? local[0] : undefined
}

function calibrate(listed: { name: string; desc: string }[], visible: number[], gpus: GpuLive[], cuda = true): void {
  const taken = new Set<string>()
  for (const g of gpus) {
    const d = listedFor(g, listed, visible, cuda, taken)
    const f = d ? /\((\d+) MiB, (\d+) MiB free\)\s*$/.exec(d.desc) : null
    if (!d || !f) continue
    taken.add(d.name)
    const total = cuda ? g.memTotal : Number(f[1]) * 2 ** 20
    if (!cuda && total > 0) seenTotal.set(g.index, total)
    reserve.set(g.index, Math.max(0, total - g.memUsed - Number(f[2]) * 2 ** 20))
    calibrated = true
  }
}

/** Once per session, before the first plan that counts: what llama.cpp sees free on each GPU. */
async function ensureCalibrated(inst: LlamaInstall | undefined): Promise<void> {
  if (calibrated || !inst || inst.flavor === 'cpu' || proc) return
  calibrated = true
  const gpus = await gpuStats()
  if (!gpus.length) return
  const visible = gpus.map((g) => g.index)
  const cuda = inst.flavor.startsWith('cuda')
  try {
    calibrate(await listDevices(inst, cuda ? { ...process.env, CUDA_DEVICE_ORDER: 'PCI_BUS_ID', CUDA_VISIBLE_DEVICES: visible.join(',') } : llamaEnv(inst), ''), visible, gpus, cuda)
  } catch {
    /* keep the list's own figures */
  }
}

/** GPUs that can hold layers: every GPU on this PC plus the shared GPUs of linked nodes. */
export async function llamaDevices(): Promise<LlamaDevice[]> {
  const out: LlamaDevice[] = (await gpuStats()).map((g) => {
    const seen = seenTotal.get(g.index)
    // A card that shares the PC's memory: llama.cpp counts what it could borrow too (measured on a Radeon 8060S with
    // 96 GB of its own: ROCm 107.9 GiB, Vulkan 111.8) — models keep to what Settings → GPUs lets them use, and the
    // rest llama.cpp sees is held back (`hold` → its `--fit-target`).
    const memTotal = g.memLimit ? Math.min(seen ?? g.memTotal, g.memTotal) : (seen ?? g.memTotal)
    const hold = g.memLimit && seen ? Math.max(0, seen - g.memTotal) : 0
    return { key: `local:${g.index}`, label: short(g.name), pc: 'This PC', memTotal, memFree: Math.max(0, memTotal - g.memUsed - (reserve.get(g.index) ?? 0)), online: true, index: g.index, ...(hold ? { hold } : {}) }
  })
  for (const l of linkedNodes()) {
    for (const g of l.hw?.gpus ?? []) {
      if (g.shared === false) continue
      const key = `${l.id}:${g.index}`
      const back = l.hw && l.hw.at < freed.at ? (freed.bytes.get(key) ?? 0) : 0
      out.push({ key, label: short(g.name), pc: l.rec.name, memTotal: g.memTotal, memFree: Math.min(g.memTotal, Math.max(0, g.memTotal - g.memUsed - (nodeReserve.get(key) ?? 0)) + back), online: l.online, index: g.index, node: l.id })
    }
  }
  // Devices lending their memory (a Pi, a Mac, a phone…): what they can spare, after their own limits.
  for (const h of poolHosts()) {
    for (const g of h.hw?.gpus ?? []) {
      const key = `${h.id}:${g.index}`
      out.push({ key, label: short(g.name), pc: h.rec.name, memTotal: g.memTotal, memFree: Math.max(0, g.memTotal - g.memUsed - (nodeReserve.get(key) ?? 0)), online: h.online, index: g.index, node: h.id, slow: h.slow, ...(h.why ? { why: h.why } : {}) })
    }
  }
  return out
}

/** `llama-server --list-devices` → device names in llama.cpp's order (CUDA0…, Vulkan0…, RPC…). */
async function listDevices(inst: LlamaInstall, env: NodeJS.ProcessEnv, rpc: string): Promise<{ name: string; desc: string }[]> {
  // --list-devices acts as soon as it's parsed, so the RPC servers must come first.
  const args = rpc ? ['--rpc', rpc, '--list-devices'] : ['--list-devices']
  const { stdout, stderr } = await run(join(inst.dir, exe('llama-server')), args, { cwd: inst.dir, env, windowsHide: true, timeout: 90_000 })
  const out: { name: string; desc: string }[] = []
  let inList = false
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    if (/available devices/i.test(line)) {
      inList = true
      continue
    }
    const m = /^\s+([A-Za-z]+[\w[\]:.-]*?):\s+(.*)$/.exec(line)
    if (inList && m) out.push({ name: m[1], desc: m[2] })
  }
  return out
}

function freePort(prefer: number): Promise<number> {
  const tryPort = (port: number): Promise<number> =>
    new Promise((resolvePort, reject) => {
      const s = createServer()
      s.once('error', reject)
      s.listen(port, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port
        s.close(() => resolvePort(p))
      })
    })
  return tryPort(prefer).catch(() => tryPort(0))
}

// ─── What this build understands (flags come and go between llama.cpp versions) ─

interface Caps {
  fit: boolean
  loadMode: boolean
  faValue: boolean
  nglWords: boolean
  splitTensor: boolean
  verbosity: boolean
  noWebui: boolean
  /** Flags the per-model load options use (read from builds since 0.41.2; older cached files are read again). */
  kvUnified?: boolean
  ctxCheckpoints?: boolean
  lazyMode?: boolean
  noMmap?: boolean
  /** `--spec-type` with draft-mtp, and the `--spec-draft-n-*` names (else the older `--draft-*`). */
  specMtp?: boolean
  specNames?: boolean
}

const capsCache = new Map<string, Promise<Caps>>()

function buildCaps(inst: LlamaInstall): Promise<Caps> {
  let p = capsCache.get(inst.dir)
  if (!p) {
    p = (async () => {
      const file = join(inst.dir, 'stitch-caps.json')
      try {
        const cached = JSON.parse(readFileSync(file, 'utf8')) as Caps
        if (cached.kvUnified !== undefined) return cached
      } catch {
        /* first run of this build */
      }
      let help = ''
      try {
        const r = await run(join(inst.dir, exe('llama-server')), ['--help'], { cwd: inst.dir, windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
        help = `${r.stdout}\n${r.stderr}`
      } catch (err) {
        help = String((err as { stdout?: string }).stdout ?? '')
      }
      const caps: Caps = {
        fit: /--fit \[on\|off\]/.test(help),
        loadMode: /--load-mode/.test(help) && /mmap\+mlock/.test(help),
        faValue: /--flash-attn \[on\|off\|auto\]/.test(help),
        nglWords: /'auto', or 'all'/.test(help),
        splitTensor: /--split-mode \{[^}]*tensor/.test(help),
        verbosity: /--log-verbosity/.test(help),
        noWebui: /--no-webui/.test(help),
        kvUnified: /--kv-unified/.test(help),
        ctxCheckpoints: /--ctx-checkpoints/.test(help),
        lazyMode: /--lazy-mode/.test(help),
        noMmap: /--no-mmap/.test(help),
        specMtp: /--spec-type [^\n]*draft-mtp/.test(help),
        specNames: /--spec-draft-n-max/.test(help)
      }
      if (help) writeFileSync(file, JSON.stringify(caps, null, 2))
      return caps
    })()
    capsCache.set(inst.dir, p)
  }
  return p
}

// ─── Models ──────────────────────────────────────────────────────────────────

interface ModelEntry {
  /** Connector model id: the file name (plus its folder when two share a name). */
  id: string
  name: string
  path: string
  size: number
  where: string
}

const aliasOf = (p: string): string => basename(p).replace(/(-\d{5}-of-\d{5})?\.gguf$/i, '')

/** A vision model's projector: an mmproj GGUF next to the model (LM Studio and HF repos keep them there). F16/BF16 first. */
/** Vision projectors per folder (lower-cased), as the last GGUF look found them: name + size. */
let projectors = new Map<string, { name: string; size: number }[]>()

function bestProjector(names: string[]): string | undefined {
  const rank = (n: string): number => (/bf16|f16/i.test(n) ? 0 : /q8/i.test(n) ? 1 : /f32/i.test(n) ? 2 : 3)
  return [...names].sort((a, b) => rank(a) - rank(b))[0]
}

function mmprojFor(model: string): string | undefined {
  const known = projectors.get(dirname(model).toLowerCase())
  let names: string[]
  if (known) names = known.map((p) => p.name)
  else {
    // A folder the look didn't cover (a file picked by path): read it now.
    try {
      names = readdirSync(dirname(model)).filter((n) => /mmproj.*\.gguf$/i.test(n))
    } catch {
      return undefined
    }
  }
  const best = bestProjector(names)
  return best ? join(dirname(model), best) : undefined
}

/** The size of the vision projector llama.cpp would load next to a model (0 = none), from the last look. */
export function projectorBytes(model: string): number {
  const known = projectors.get(dirname(model).toLowerCase()) ?? []
  const best = bestProjector(known.map((p) => p.name))
  return known.find((p) => p.name === best)?.size ?? 0
}
const samePath = (a: string, b: string): boolean => resolve(a).toLowerCase() === resolve(b).toLowerCase()

/** Size of a model including every shard of a split GGUF (0 = not readable). Async: model folders are often on a drive that's busy. */
async function modelSizeAsync(path: string): Promise<number> {
  const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(basename(path))
  try {
    if (!m) return (await stat(path)).size
    let n = 0
    for (let i = 1; i <= Number(m[3]); i++) {
      const part = join(dirname(path), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`)
      n += await stat(part).then((s) => s.size, () => 0)
    }
    return n
  } catch {
    return 0
  }
}

/** Size of a model including every shard of a split GGUF. */
function modelSize(path: string): number {
  const m = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(basename(path))
  try {
    if (!m) return statSync(path).size
    let n = 0
    for (let i = 1; i <= Number(m[3]); i++) {
      const part = join(dirname(path), `${m[1]}-${String(i).padStart(5, '0')}-of-${m[3]}.gguf`)
      if (existsSync(part)) n += statSync(part).size
    }
    return n
  } catch {
    return 0
  }
}

function modelEntries(): ModelEntry[] {
  const files = listGguf()
  const counts = new Map<string, number>()
  for (const f of files) counts.set(aliasOf(f.path).toLowerCase(), (counts.get(aliasOf(f.path).toLowerCase()) ?? 0) + 1)
  const used = new Set<string>()
  const out = files.map((f) => {
    let id = aliasOf(f.path)
    if ((counts.get(id.toLowerCase()) ?? 0) > 1) id = `${id} (${basename(dirname(f.path))})`
    const base = id
    for (let n = 2; used.has(id.toLowerCase()); n++) id = `${base} ${n}`
    used.add(id.toLowerCase())
    return { id, name: id, path: f.path, size: f.size, where: f.where }
  })
  const chosen = getSettings().llama.model
  // The list first: this runs on every model list and request, and the chosen file's drive may be streaming a model
  // (a sync look at it there held the app up).
  if (chosen && !out.some((e) => samePath(e.path, chosen)) && existsSync(chosen)) out.unshift({ id: aliasOf(chosen), name: aliasOf(chosen), path: chosen, size: modelSize(chosen), where: 'Chosen file' })
  return out
}

/** A connector model id, a GGUF path, or an older alias → the file. */
function resolveModel(ref: string | undefined): ModelEntry | undefined {
  if (!ref?.trim()) return undefined
  const r = ref.trim()
  const list = modelEntries()
  const hit =
    list.find((e) => e.id === r) ??
    list.find((e) => /[\\/]/.test(r) && samePath(e.path, r)) ??
    list.find((e) => e.id.toLowerCase() === r.toLowerCase()) ??
    list.find((e) => aliasOf(e.path).toLowerCase() === r.toLowerCase())
  if (hit) return hit
  if (/\.gguf$/i.test(r) && existsSync(r)) return { id: aliasOf(r), name: aliasOf(r), path: r, size: modelSize(r), where: 'File' }
  return undefined
}

function planModel(e: ModelEntry): PlanModel {
  return { path: e.path, id: e.id, name: e.name, size: e.size, meta: ggufMeta(e.path) }
}

const fmtGb = (n: number): string => `${(n / 2 ** 30).toFixed(1)} GB`

function modelInfos(): LlmModelInfo[] {
  const cfg = getSettings().llama
  const list = modelEntries()
  const def = cfg.model ? list.find((e) => samePath(e.path, cfg.model!)) : undefined
  const ordered = def ? [def, ...list.filter((e) => e !== def)] : list
  warmMeta(ordered)
  return ordered.map((e) => {
    const meta = peekGgufMeta(e.path)
    const vision = !!mmprojFor(e.path)
    // The model's own maximum — unknown until its header is read (the engine's default load isn't the model's limit).
    return { id: e.id, name: e.name, contextLength: meta?.trainedCtx, description: `${fmtGb(e.size)} · ${e.where}${meta?.sizeLabel ? ` · ${meta.sizeLabel}` : ''}${vision ? ' · vision' : ''}`, ...(vision ? { vision } : {}), ...thinkingOf(meta) }
  })
}

/** Whether a GGUF thinks, from its chat template (unknown until its header has been read). */
function thinkingOf(meta: GgufMeta | null | undefined): Pick<LlmModelInfo, 'thinks' | 'reasoning'> {
  if (!meta) return {}
  if (!meta.thinking) return { thinks: false }
  return { thinks: true, reasoning: { options: meta.thinking === 'always' ? ['on'] : ['off', 'on'] } }
}

/** One model's entry with its header read now (a request needs to know whether it thinks). */
export function llamaModelInfo(id: string): LlmModelInfo | undefined {
  const e = resolveModel(id)
  if (!e) return undefined
  ggufMeta(e.path)
  return modelInfos().find((m) => m.id === e.id)
}

// Read GGUF headers in the background (a few ms each), then refresh the connector's model list.
let warming = false
function warmMeta(list: ModelEntry[]): void {
  const todo = list.filter((e) => peekGgufMeta(e.path) === undefined)
  if (warming || !todo.length) return
  warming = true
  void (async () => {
    for (const e of todo) await ggufMetaAsync(e.path)
  })().finally(() => {
    warming = false
    syncConnector()
  })
}

/** For a request: the list read at least once and the model's header read — without blocking on a busy drive. */
export async function ggufLoaded(model?: string): Promise<void> {
  if (!ggufCache) await ggufFiles()
  const e = model ? resolveModel(model) : undefined
  if (e && peekGgufMeta(e.path) === undefined) await ggufMetaAsync(e.path)
}

/** The connector document: every local GGUF as a model; the base URL follows the running server. */
function syncConnector(port?: number, infos?: LlmModelInfo[]): void {
  const col = db('connectors')
  const prev = col.get(LLAMA_CONNECTOR) as LlmConnector | undefined
  const models = infos ?? modelInfos()
  if (!prev && !models.length && !port) return
  // Not set up yet: no llama.cpp in the pickers (a chat would start a runtime download out of the blue).
  if (!prev && !port && !installedLlama() && !getSettings().llama.model) return
  const next: LlmConnector = {
    id: LLAMA_CONNECTOR,
    name: 'llama.cpp',
    category: 'llm',
    kind: 'llamacpp',
    baseUrl: port ? `http://127.0.0.1:${port}/v1` : (prev?.baseUrl ?? `http://127.0.0.1:${getSettings().llama.port}/v1`),
    hasKey: true,
    enabled: prev?.enabled ?? true,
    createdAt: prev?.createdAt ?? Date.now(),
    models
  }
  if (JSON.stringify(prev) !== JSON.stringify(next)) col.put(next)
}

/** Model list for the connector: every GGUF on this PC (the default one first). */
export function llamaModels(): LlmModelInfo[] {
  const infos = modelInfos()
  syncConnector(undefined, infos)
  return infos
}

// ─── Just-in-time loading ────────────────────────────────────────────────────

interface Want {
  entry: ModelEntry
  ctx: number
  /** Exactly this context (a load from Settings), not "at least". */
  exact?: boolean
}

const roundCtx = (n: number): number => Math.ceil(n / 1024) * 1024

function wantFor(opts: { model?: string; contextLength?: number; need?: number } | undefined, exact = false): Want {
  const base = getSettings().llama
  let entry = resolveModel(opts?.model)
  if (!entry && opts?.model) log(`[stitch] "${opts.model}" isn't a GGUF on this PC — using ${loaded?.entry.id ?? 'the default model'}`)
  entry ??= (loaded ? resolveModel(loaded.entry.path) : undefined) ?? resolveModel(recent?.path) ?? resolveModel(base.model)
  if (!entry) throw new Error('The llama.cpp text engine has no model yet — pick one in Settings → Text engine.')
  // The model's own context length counts as the default.
  const cfg = modelCfg(entry.path)
  if (exact) return { entry, ctx: Math.max(512, roundCtx(opts?.contextLength ?? cfg.ctx)), exact }
  // A request's context counts up to what the model was trained for; the default applies at least.
  const trained = peekGgufMeta(entry.path)?.trainedCtx ?? ggufMeta(entry.path)?.trainedCtx
  const asked = opts?.contextLength ? roundCtx(opts.contextLength) : 0
  let ctx = Math.max(cfg.ctx, trained ? Math.min(asked, trained) : asked)
  // Too much for this PC a moment ago: not again (unless the request can't do with less).
  const cap = ctxCap(entry.path)
  if (cap) ctx = Math.min(ctx, Math.max(cap, opts?.need ?? 0))
  // Same model already loaded and it holds what this request can't do without: keep it — a reload costs far more than
  // a roomier context buys (it loses the prompt cache too).
  if (loaded && samePath(loaded.entry.path, entry.path) && loaded.ctx >= Math.min(ctx, opts?.need ?? ctx)) ctx = loaded.ctx
  return { entry, ctx }
}

function satisfied(w: Want): boolean {
  if (!loaded || !llamaRunning() || !samePath(loaded.entry.path, w.entry.path)) return false
  // A flow pinned this model to other devices: load it there.
  const p = pinFor(w.entry.path)
  if (p && !matchesPin(p)) return false
  // A load from Settings also re-applies changed placement settings.
  return w.exact ? loaded.ctx === w.ctx && loaded.sig === sigFor(w.entry.path) : loaded.ctx >= w.ctx
}

function touch(): void {
  lastGrant = lastActivity = Date.now()
  scheduleIdle()
}

/**
 * Text requests to the llama.cpp connector call this first: it starts the engine, or switches to
 * `model` (a connector model id or GGUF path) and/or reloads with at least `contextLength`.
 */
export async function llamaReady(opts?: { model?: string; contextLength?: number; need?: number }): Promise<void> {
  await ggufLoaded(opts?.model)
  for (let tries = 0; tries < 8; tries++) {
    const cfg = getSettings().llama
    // A load or switch is under way: wait for it (while a switch waits for replies in flight, new
    // requests for the old model queue too — otherwise a busy chat could hold the switch off forever).
    if (op) {
      await op.catch(() => {})
      // The load everyone waited on failed for this very model: don't try it again per request.
      const w = wantFor(opts)
      if (lastFail && samePath(lastFail.path, w.entry.path) && lastFail.ctx >= w.ctx && Date.now() - lastFail.at < 10_000) throw lastFail.error
      continue
    }
    const want = wantFor(opts)
    // Auto-load off: whatever is loaded answers; a stopped engine starts with the request's model.
    if (!cfg.autoLoad && loaded && llamaRunning()) {
      if (!samePath(loaded.entry.path, want.entry.path) && opts?.model && resolveModel(opts.model)) {
        throw new Error(`${want.entry.name} isn't loaded and automatic model loading is off — load it in Settings → Text engine (${loaded.entry.name} is loaded).`)
      }
      touch()
      return
    }
    if (satisfied(want)) {
      touch()
      return
    }
    const mine = switchTo(want).finally(() => (op = null))
    op = mine
    try {
      await mine
    } catch (err) {
      // Out of memory at this context: a smaller one that still holds the request.
      if (!tryLessContext(want, err, opts?.need)) throw err
      continue
    }
    // Our own load: this request goes first (other waiters resume a tick later).
    if (satisfied(want)) {
      touch()
      return
    }
  }
  throw new Error('The text engine is busy switching models — try again in a moment.')
}

/**
 * Load (or switch to) a model now, from Settings / the Model server. `load` = its load options: kept for it (`remember`,
 * Settings → `llama.models[id]`) or used for this load only (cleared when another model loads).
 */
export async function loadLlama(opts?: { model?: string; ctx?: number; load?: LlamaModelLoad; remember?: boolean }): Promise<LlamaStatus> {
  await ggufLoaded(opts?.model ?? getSettings().llama.model)
  const base = getSettings().llama
  const path = opts?.model ?? (loaded ? loaded.entry.path : base.model)
  supersede(path)
  if (opts?.load) {
    const entry = resolveModel(path)
    const load = cleanModelLoad(opts.load)
    if (entry && opts.remember) {
      // Settings merge deeply: clear the old options first so ones left out go.
      updateSettings({ llama: { models: { [entry.id]: null } } } as unknown as DeepPartial<AppSettings>)
      if (load) updateSettings({ llama: { models: { [entry.id]: load } } } as DeepPartial<AppSettings>)
      once = null
    } else if (entry) once = load ? { path: entry.path, load } : null
  }
  const cfg = modelCfg(path)
  const entry = resolveModel(path)
  // A context the user named is what they get; otherwise the model comes in at the most this PC can hold of its default.
  const named = opts?.ctx ?? opts?.load?.ctx ?? (entry ? base.models?.[entry.id]?.ctx : undefined)
  let tried: number | undefined
  for (let tries = 0; tries < 8; tries++) {
    const same = !!loaded && !!entry && samePath(loaded.entry.path, entry.path)
    // Asked to load what's already there, with nothing changed: it's loaded.
    const ownCtx = named ?? tried ?? (same ? loaded!.ctx : Math.min(cfg.ctx, ctxCap(entry?.path ?? '') ?? cfg.ctx))
    const want = wantFor({ model: path, contextLength: ownCtx }, true)
    if (satisfied(want)) {
      held = want.entry.path
      scheduleIdle()
      return status
    }
    if (op) {
      await op.catch(() => {})
      continue
    }
    const mine = switchTo(want).finally(() => (op = null))
    op = mine
    try {
      await mine
    } catch (err) {
      const less = named ? undefined : lessContext(want, err)
      if (!less) throw err
      tried = less
      continue
    }
    held = want.entry.path
    scheduleIdle()
    return status
  }
  return status
}

/** A load that ran out of memory: half the context, down to `need` (or 8k). Undefined when it failed for another reason, or that's the floor already. */
function lessContext(want: Want, err: unknown, need = 8192): number | undefined {
  if (!(err instanceof LoadError) || !err.memory) return undefined
  const floor = Math.max(need, 2048)
  const next = roundCtx(Math.max(floor, want.ctx / 2))
  if (next >= want.ctx) return undefined
  log(`[stitch] ${want.ctx} tokens of context don't fit — trying ${next}`)
  console.warn(`[llama] ${want.entry.id}: ${want.ctx} tokens of context don't fit this PC right now, trying ${next}`)
  ctxCaps.set(want.entry.path.toLowerCase(), { ctx: next, at: Date.now() })
  lastFail = null
  return next
}

const tryLessContext = (want: Want, err: unknown, need: number | undefined): boolean => !want.exact && !!lessContext(want, err, need)

/**
 * The user asked for this model now: a load of another one still in progress, or a switch still waiting for replies,
 * makes way at once instead of finishing first. A model that's serving stays until its replies are done.
 */
function supersede(path: string | undefined): void {
  const going = status.pending?.model ?? (status.state === 'starting' ? status.modelId : undefined)
  const target = resolveModel(path)
  if (!op || !going || !target || going === target.id) return
  generation++
  log(`[stitch] ${going} makes way for ${target.id}`)
  if (status.state === 'starting') {
    killProc()
    stopNodes()
  }
  if (status.pending) set({ pending: undefined })
}

export function startLlama(): Promise<LlamaStatus> {
  if (llamaRunning()) return Promise.resolve(status)
  return loadLlama()
}

async function slotsBusy(): Promise<boolean> {
  if (!loaded || !proc) return false
  try {
    const r = await fetch(`http://127.0.0.1:${loaded.port}/slots`, { headers: { Authorization: `Bearer ${getSecret(LLAMA_CONNECTOR) ?? ''}` }, signal: AbortSignal.timeout(2500) })
    if (!r.ok) return false
    const slots = (await r.json()) as { is_processing?: boolean }[]
    return Array.isArray(slots) && slots.some((s) => s.is_processing)
  } catch {
    return false
  }
}

/** Let replies in flight finish before the model goes (up to 10 minutes). */
async function drain(gen: number): Promise<void> {
  const until = Date.now() + 10 * 60_000
  let said = false
  while (proc && gen === generation && Date.now() < until) {
    // Replies streaming from it (counted by runLlm), or slots the server says are working.
    const busy = Date.now() - lastGrant < 3000 || modelUses({ kind: 'llamacpp' }, true) > 0 || (await slotsBusy())
    if (!busy) return
    if (!said) {
      log('[stitch] waiting for replies in flight before switching…')
      said = true
    }
    await sleep(500)
  }
}

function exited(p: ChildProcess | null, ms: number): Promise<void> {
  if (!p || p.exitCode !== null) return Promise.resolve()
  return new Promise((r) => {
    const t = setTimeout(r, ms)
    p.once('exit', () => {
      clearTimeout(t)
      r()
    })
  })
}

async function switchTo(want: Want): Promise<void> {
  const gen = generation
  if (proc && loaded) {
    // A model the guardrail refuses never evicts the one that works (its memory counts as free).
    const pre = await planFor({ model: want.entry.path, ctx: want.ctx }, true)
    if (pre.blocked) throw new LoadError(pre.blocked, true, true)
    set({ pending: { model: want.entry.id, ctx: want.ctx } })
    await drain(gen)
    if (gen !== generation) {
      set({ pending: undefined })
      throw new Error('The text engine was stopped')
    }
    log(`[stitch] ${samePath(loaded.entry.path, want.entry.path) ? `reloading ${want.entry.id} with ${want.ctx} tokens of context` : `switching ${loaded.entry.id} → ${want.entry.id}`}`)
    // Linked PCs report their VRAM every few seconds: until a fresh report, count what this load used there as free.
    freed = { at: Date.now(), bytes: new Map((status.plan?.devices ?? []).filter((d) => d.pc !== 'This PC').map((d) => [d.key, d.bytes])) }
    const old = proc
    killProc()
    await exited(old, 15_000)
    // Let the driver hand the VRAM back before measuring free memory again.
    await sleep(1600)
  }
  if (gen !== generation) throw new LoadError('The text engine was stopped', true)
  try {
    await doLoad(want)
    lastFail = null
  } catch (err) {
    lastFail = { path: want.entry.path, ctx: want.ctx, at: Date.now(), error: err instanceof Error ? err : new Error(String(err)) }
    throw err
  } finally {
    if (status.pending) set({ pending: undefined })
  }
}

// ─── Loading ─────────────────────────────────────────────────────────────────

let keyFile: string | undefined

function writeKeyFile(): string {
  let key = getSecret(LLAMA_CONNECTOR)
  if (!key) {
    key = randomBytes(24).toString('base64url')
    setSecret(LLAMA_CONNECTOR, key)
  }
  const dir = llamaRoot()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `llama-key-${randomBytes(6).toString('hex')}.txt`)
  writeFileSync(file, key + '\n', { mode: 0o600 })
  return file
}

/** Key files no engine needs any more (llama-server reads its key once, at start). */
function sweepKeyFiles(): void {
  try {
    for (const f of readdirSync(llamaRoot())) if (/^llama-key-[0-9a-f]+\.txt$/.test(f) && join(llamaRoot(), f) !== keyFile) rmSync(join(llamaRoot(), f), { force: true })
  } catch {
    /* nothing there yet */
  }
}

function removeKeyFile(): void {
  if (keyFile) rmSync(keyFile, { force: true })
  keyFile = undefined
}

class LoadError extends Error {
  /** Not the build's fault (memory, guardrail, missing file): don't blame an update. */
  readonly notBuild: boolean
  /** It didn't fit: a smaller context might. */
  readonly memory: boolean
  constructor(message: string, notBuild = false, memory = false) {
    super(message)
    this.notBuild = notBuild
    this.memory = memory
  }
}

const progress = (label: string, p?: number): void => set({ state: 'installing', step: { label, progress: p } })

/** A load's progress: once Stop was pressed (`generation` moved on) it no longer touches the status. */
const progressFor =
  (gen: number) =>
  (label: string, p?: number): void => {
    if (gen === generation) progress(label, p)
  }

/** Throws when Stop was pressed since this load began (checked after every wait, before anything starts). */
function aliveCheck(gen: number): () => void {
  return () => {
    if (gen !== generation) throw new LoadError('The text engine was stopped', true)
  }
}

/** The ROCm build of this tag found no GPU here: loads go straight to Vulkan until another build is in use. */
let rocmBlind: string | undefined

/** The build for this load: a pending update first (it's validated by this load), else the one in use. */
async function buildForLoad(gen = generation): Promise<{ inst: LlamaInstall; isNext: boolean }> {
  const next = nextLlama()
  if (next) return { inst: next, isNext: true }
  let inst = installedLlama()
  // The build in use isn't the flavor the settings ask for (Auto included, e.g. back from a Vulkan
  // test): switch to it, downloading it when needed.
  if (inst) {
    const want = await wantedFlavor()
    if (inst.flavor !== want) inst = await llamaForFlavor(want, progressFor(gen))
    if (inst.flavor === 'rocm' && rocmBlind === inst.tag) inst = await ensureLlamaBuild(undefined, 'vulkan', progressFor(gen))
  }
  inst ??= await ensureLlama(progressFor(gen))
  return { inst, isNext: false }
}

/** Before a load: make room on this PC's GPUs (main `index.ts`: idle LM Studio models Stitch loaded go when short). */
let beforeLoad: ((model: { path: string; size: number; need: number }) => Promise<void>) | undefined
export function setLlamaBeforeLoad(fn: typeof beforeLoad): void {
  beforeLoad = fn
}

async function doLoad(want: Want): Promise<void> {
  const { entry } = want
  const gen = generation
  const alive = aliveCheck(gen)
  // Async: the model's drive may be busy (another model streaming off it) — a sync look there held the whole app up.
  if (!(await stat(entry.path).then(() => true, () => false))) throw new LoadError(`${entry.path} is gone — pick another model.`, true)
  set({ state: 'starting', step: { label: 'Making room', progress: 0.005 }, error: undefined, modelId: entry.id, model: entry.path, ctx: want.ctx, pending: undefined })
  const before = await planFor({ model: entry.path, ctx: want.ctx }).catch(() => undefined)
  await beforeLoad?.({ path: entry.path, size: entry.size, need: before?.need.total ?? entry.size }).catch((err) => console.warn('[llama] making room failed:', err instanceof Error ? err.message : err))
  alive()
  log(`[stitch] ── loading ${entry.id} (${want.ctx} tokens of context) ──`)
  set({ state: 'starting', step: { label: 'Preparing llama.cpp' }, error: undefined, tokensPerSecond: undefined, promptPerSecond: undefined, modelId: entry.id, model: entry.path, ctx: want.ctx, plan: undefined, placement: undefined, unloadAt: undefined, pending: undefined })
  try {
    const build = await buildForLoad(gen)
    alive()
    try {
      const used = await loadWith(build.inst, want, gen)
      if (build.isNext && used.dir === build.inst.dir) {
        promoteNext(build.inst)
        log(`[stitch] llama.cpp ${build.inst.tag} works — it's now the build in use`)
      }
    } catch (err) {
      const cur = installedLlama()
      const userStop = gen !== generation || status.state === 'stopped' || status.state === 'missing'
      if (!build.isNext || userStop || (err instanceof LoadError && err.notBuild) || !cur) throw err
      const msg = err instanceof Error ? err.message : String(err)
      failNext(msg)
      log(`[stitch] llama.cpp ${build.inst.tag} couldn't load the model (${msg}) — back to ${cur.tag}`)
      killProc()
      await loadWith(cur, want, gen)
    }
  } catch (err) {
    removeKeyFile()
    const message = err instanceof Error ? err.message : String(err)
    log(`[stitch] ${message}`)
    // What the engine said goes to the log for good: its own lines only live in memory.
    if (gen === generation) console.warn(`[llama] couldn't load ${entry.id} (${want.ctx} tokens of context): ${message}\n${logs.slice(-30).map((l) => `  ${l}`).join('\n')}`)
    killProc()
    stopNodes()
    loaded = null
    // Stop pressed while loading: that's not an error.
    if (gen === generation && status.state !== 'stopped' && status.state !== 'missing') set({ state: 'error', step: undefined, error: message })
    throw err
  }
}

function explain(tail: string[], entry: ModelEntry, ctx: number, tag: string): string {
  const text = tail.join('\n')
  const arch = /unknown model architecture: '([^']+)'/.exec(text)
  if (arch) return `llama.cpp ${tag} doesn't support the ${arch[1]} architecture yet — check for a llama.cpp update under Text engine → Runtime.`
  if (/gguf_init_from_reader|failed to read tensor|invalid magic|tensor .* has invalid|unknown type|failed to load model/i.test(text))
    return `llama.cpp ${tag} can't read ${entry.name} — it may need a newer llama.cpp (Text engine → Runtime) or the file is damaged.`
  if (/out of memory|failed to allocate|cudaMalloc|ErrorOutOfDeviceMemory|unable to allocate/i.test(text))
    return `Not enough memory for ${entry.name} with ${Math.round(ctx / 1024)}k context — use Automatic GPU layers, a smaller context, or turn another GPU on.`
  const line = [...tail].reverse().find((l) => /\berror\b|failed|abort/i.test(l))
  return line ? line.replace(/^[\d.]+\s+[EWI]\s+/, '').replace(/^.*?(error|failed)/i, '$1') : `llama-server quit while loading ${entry.name} — Settings → Text engine has its log`
}

const NO_MEMORY = /^Not enough memory/

/**
 * A device whose llama.cpp build can't reach it right now (no internet, and this PC has no copy to give): it sits this
 * load out — planned like an offline device, with the reason — instead of failing it (services/llama/mirror.ts).
 */
class BuildUnavailable extends Error {}
const isBuildError = (err: unknown): boolean => err instanceof BuildUnavailable || /^Couldn[’']t get llama\.cpp|neither PC can reach the internet/.test(err instanceof Error ? err.message : String(err))

async function loadWith(inst: LlamaInstall, want: Want, gen = generation, switched = false, skip = new Map<string, string>()): Promise<LlamaInstall> {
  const { entry, ctx } = want
  const alive = aliveCheck(gen)
  alive()
  // AMD's ROCm build only finds a card with AMD's math libraries on its PATH: fetched once per ROCm version (./rocm.ts).
  if (inst.flavor === 'rocm') {
    if (!(await ensureRocmRuntime(inst, progressFor(gen)))) log('[stitch] AMD’s ROCm libraries aren’t here (no internet?) — the ROCm build can’t see a card without them')
    alive()
  }
  set({ state: 'starting', installed: { tag: inst.tag, flavor: inst.flavor }, step: { label: 'Planning where the model goes', progress: 0.01 } })
  const caps = await buildCaps(inst)
  await ensureCalibrated(inst)
  const devices = (await llamaDevices()).map((d) => (d.node && skip.has(d.node) ? { ...d, online: false, why: skip.get(d.node) } : d))
  alive()
  const leaveOut = (node: string, err: unknown): Promise<LlamaInstall> => {
    const why = err instanceof Error ? err.message : String(err)
    log(`[stitch] ${hostLink(node)?.rec.name ?? 'A device'} sits this load out: ${why}`)
    return loadWith(inst, want, gen, switched, new Map(skip).set(node, why))
  }
  // A flow's pin (services/flows) places this model on its devices only.
  const cfg = cfgFor(entry.path, devices)
  const pinned = pinFor(entry.path)
  if (pinned) log(`[stitch] an automation placed this model on ${pinned.devices.join(', ')}`)
  const cudaBuild = inst.flavor.startsWith('cuda')
  // A Vulkan / ROCm build on a PC whose cards Stitch doesn't list (built-in Intel graphics, an older Radeon): llama.cpp picks.
  const vulkanBlind = (inst.flavor === 'vulkan' || inst.flavor === 'rocm') && !devices.some((d) => !d.node)
  const { plan, use } = planLoad({ cfg, devices, model: planModel(entry), ctx, ram: { total: totalmem(), free: freemem() }, cpuOnly: inst.flavor === 'cpu' })
  log(`[stitch] plan (${plan.strategy}): ${plan.summary}`)
  for (const w of plan.warnings) log(`[stitch] note: ${w}`)
  set({ plan })
  if (plan.blocked) throw new LoadError(plan.blocked, true, true)

  // A device that lends with one build only (the Stitch phone app's): this load runs on that build, installed next to
  // the one in use when needed (RPC only works between the same builds; linked PCs and workers follow the tag).
  const fixed = !switched ? use.devices.map((d) => (d.node ? hostLink(d.node)?.fixedBuild : undefined)).find((t) => t && t !== inst.tag) : undefined
  if (fixed) {
    const who = use.devices.find((d) => d.node && hostLink(d.node)?.fixedBuild === fixed)?.pc ?? 'A device'
    log(`[stitch] ${who} lends with llama.cpp ${fixed} — loading with that build`)
    set({ step: { label: `Getting llama.cpp ${fixed} (what ${who} lends with)` } })
    let other: LlamaInstall
    try {
      other = await ensureLlamaBuild(fixed, inst.flavor, progressFor(gen))
    } catch (err) {
      // No internet and that build isn't here: the devices that need it sit this load out.
      alive()
      const why = new BuildUnavailable(`it lends with llama.cpp ${fixed}, which isn't on this PC and can't be fetched now (${err instanceof Error ? err.message : String(err)})`)
      const nodes = use.devices.filter((d) => d.node && hostLink(d.node)?.fixedBuild === fixed).map((d) => d.node!)
      let next = new Map(skip)
      for (const n of nodes) next = next.set(n, why.message)
      log(`[stitch] ${who} sits this load out: ${why.message}`)
      return loadWith(inst, want, gen, switched, next)
    }
    alive()
    return loadWith(other, want, gen, true, skip)
  }

  // Nodes: rpc-server on each chosen GPU (installing the same llama.cpp build there first). A GPU
  // still serving an older build from a previous load restarts on this one (RPC must match).
  const rpc: { key: string; port: number; node: string; gpu: number; label: string }[] = []
  const keep: typeof usedNodes = []
  for (const d of use.devices.filter((x) => x.node)) {
    const link = hostLink(d.node!)
    if (!link) throw new LoadError('A computer or device the text engine planned to use is no longer linked.', true)
    if (!link.online) throw new LoadError(d.node!.startsWith('pool:') ? `${link.rec.name} can’t lend its memory right now — see Settings → Computers → Devices.` : `${link.rec.name} is offline — start Stitch there or turn its GPU off for the text engine.`, true)
    set({ step: { label: `Getting ${link.rec.name} ready` } })
    // A linked PC without this build gets it from here (no internet needed there — services/llama/mirror.ts).
    const node = !d.node!.startsWith('pool:') ? nodeLink(d.node!) : undefined
    if (node) {
      try {
        await prepareNode(node, inst.tag, (label, progress) => set({ step: { label, progress } }))
      } catch (err) {
        alive()
        return leaveOut(d.node!, err)
      }
      alive()
    }
    const prev = usedNodes.find((u) => u.node === d.node && u.gpu === d.index)
    if (!prev || prev.tag !== inst.tag) await link.call('rpc.stop', { gpu: d.index }).catch(() => {})
    alive()
    const t = setInterval(() => {
      const svc = link.service('rpc', d.index!)
      if (svc?.state === 'installing') set({ step: { label: `${link.rec.name}: getting llama.cpp ${inst.tag}`, progress: svc.progress } })
    }, 700)
    try {
      await link.call('rpc.start', { gpu: d.index, tag: inst.tag }, 30 * 60_000)
    } catch (err) {
      alive()
      // Its build couldn't reach it (no internet anywhere): the load goes on without it.
      if (isBuildError(err)) return leaveOut(d.node!, err)
      throw err
    } finally {
      clearInterval(t)
    }
    // Known at once, so a Stop from here on (stopNodes) stops this rpc-server too.
    usedNodes = [...usedNodes.filter((u) => !(u.node === d.node && u.gpu === d.index)), { node: d.node!, gpu: d.index!, tag: inst.tag }]
    alive()
    const port = await link.tunnel('rpc', d.index!)
    alive()
    rpc.push({ key: d.key, port, node: d.node!, gpu: d.index!, label: `${link.rec.name} · ${d.label}` })
    keep.push({ node: d.node!, gpu: d.index!, tag: inst.tag })
    log(`[stitch] ${link.rec.name} GPU ${d.index} → rpc via 127.0.0.1:${port}`)
  }
  // Node GPUs the new plan doesn't need go back to their PCs.
  for (const u of usedNodes) {
    if (keep.some((k) => k.node === u.node && k.gpu === u.gpu)) continue
    const l = hostLink(u.node)
    l?.closeTunnel('rpc', u.gpu)
    if (l?.online) void l.call('rpc.stop', { gpu: u.gpu }).catch(() => {})
  }
  usedNodes = keep

  // This PC's GPUs stay visible unless the user turned them off; --device picks the ones in the plan.
  const off = new Set(cfg.off ?? [])
  const gpus = await gpuStats()
  alive()
  const visible = gpus.map((g) => g.index).filter((i) => !off.has(`local:${i}`))
  const env: NodeJS.ProcessEnv = { ...llamaEnv(inst), CUDA_DEVICE_ORDER: 'PCI_BUS_ID' }
  if (cudaBuild) env.CUDA_VISIBLE_DEVICES = visible.length ? visible.join(',') : '-1'
  const rpcArg = rpc.map((r) => `127.0.0.1:${r.port}`).join(',')

  // Name every device the way llama.cpp does, in the plan's order.
  set({ step: { label: 'Checking devices', progress: 0.02 } })
  const listed = use.devices.length || rpc.length ? await listDevices(inst, env, rpcArg) : []
  alive()
  if (listed.length && inst.flavor !== 'cpu') calibrate(listed, visible, gpus, cudaBuild)
  log(`[stitch] llama.cpp devices: ${listed.map((d) => `${d.name} (${d.desc})`).join('; ') || 'CPU only'}`)
  // AMD's ROCm build that finds no card here (an older driver, a chip it has no kernels for): Vulkan runs every card.
  if (inst.flavor === 'rocm' && use.devices.some((d) => !d.node) && !listed.some((d) => isLocalGpu(d.name)) && !switched) {
    log('[stitch] the ROCm build sees no GPU on this PC — loading with the Vulkan build instead')
    set({ step: { label: 'ROCm found no GPU — getting the Vulkan build' } })
    rocmBlind = inst.tag
    const other = await ensureLlamaBuild(undefined, 'vulkan', progressFor(gen))
    alive()
    return loadWith(other, want, gen, true, skip)
  }
  const rpcListed = listed.filter((d) => /^RPC/i.test(d.name))
  const taken = new Set<string>()
  const order: { key: string; name: string; label: string }[] = []
  for (const d of use.devices) {
    if (d.node) {
      const r = rpc.find((x) => x.key === d.key)!
      const hit = rpcListed.find((x) => !taken.has(x.name) && (x.name.includes(`:${r.port}`) || x.desc.includes(`:${r.port}`))) ?? rpcListed.find((x) => !taken.has(x.name))
      if (!hit) throw new Error(`llama.cpp couldn't reach the GPU on ${hostLink(r.node)?.rec.name ?? 'a linked PC'} — see the log`)
      taken.add(hit.name)
      // The rpc-server reports what CUDA sees free there: calibrate that GPU for later plans.
      const f = /\((\d+) MiB, (\d+) MiB free\)\s*\)?\s*$/.exec(hit.desc)
      if (f) nodeReserve.set(d.key, Math.max(0, d.memFree + (nodeReserve.get(d.key) ?? 0) - Number(f[2]) * 2 ** 20))
      order.push({ key: d.key, name: hit.name, label: r.label })
      continue
    }
    const gpu = gpus.find((g) => g.index === d.index)
    const name = gpu ? listedFor(gpu, listed, visible, cudaBuild, taken)?.name : undefined
    if (!name || !listed.some((x) => x.name === name)) throw new Error(`llama.cpp doesn't see GPU ${d.index} on this PC (${inst.flavor} build) — see the log`)
    taken.add(name)
    order.push({ key: d.key, name, label: `This PC · ${d.label}` })
  }

  const port = await freePort(cfg.port)
  alive()
  // RPC servers first: llama.cpp resolves --device names while parsing.
  const args = rpcArg ? ['--rpc', rpcArg] : []
  // Loopback only, and an API key: llama-server allows every browser origin, so without one any web page
  // could use the model. The key lives in the encrypted secrets (the connector sends it); llama-server
  // reads it from a file that is removed once it's up, so it never shows on a command line.
  keyFile = writeKeyFile()
  args.push('-m', entry.path, '--host', '127.0.0.1', '--port', String(port), '-c', String(ctx), '--alias', entry.id, '--jinja', '--api-key-file', keyFile)
  if (caps.noWebui) args.push('--no-webui')
  // Vision models: load the projector so chats can send images (never fetched from the internet).
  const proj = mmprojFor(entry.path)
  if (proj) args.push('--mmproj', proj)
  // The projector goes to the first GPU-type device llama.cpp knows: with no GPU of this PC in the load, that's a device
  // lending its CPU (an RPC device), which then held ~1 GB its plan never gave it. It stays on this PC's CPU then.
  if (proj && use.devices.some((d) => d.slow) && !use.devices.some((d) => !d.node || !d.slow)) args.push('--no-mmproj-offload')
  // Level 4 logs the buffers each device gets, which the placement view reads.
  if (caps.verbosity) args.push('-lv', '4')
  if (order.length) {
    args.push('--device', order.map((o) => o.name).join(','))
    if (use.splitMode === 'tensor' && caps.splitTensor) args.push('-sm', 'tensor')
    if (use.ts && order.length > 1) args.push('--tensor-split', use.ts.join(','))
  } else if (!vulkanBlind) args.push('--device', 'none')
  if (use.ngl !== undefined) args.push('-ngl', use.ngl === 'all' ? (caps.nglWords ? 'all' : '999') : String(use.ngl))
  else if (!order.length && !vulkanBlind) args.push('-ngl', '0')
  else if (!caps.fit) args.push('-ngl', plan.fit === 'gpu' ? '999' : String(Math.max(0, Math.floor((plan.model?.layers ?? 0) * (1 - plan.cpu / Math.max(1, plan.need.total))))))
  if (caps.fit && order.length) {
    // The projector lands on the first GPU after the fit: keep room for it there.
    const projSize = proj ? projectorBytes(entry.path) || (await stat(proj).then((s) => s.size, () => 0)) : 0
    const projMiB = proj ? Math.ceil(projSize / 2 ** 20) + 128 : 0
    // …and what llama.cpp counts on a card beyond what models may use there (memory it would borrow from the PC) —
    // by this build's own count, read just now (the plan's may be another build's: Vulkan and ROCm count differently).
    const held = order.map((o) => {
      const d = use.devices.find((x) => x.key === o.key)
      const g = d && !d.node ? gpus.find((x) => x.index === d.index) : undefined
      const seen = g?.memLimit ? seenTotal.get(g.index) : undefined
      return g && seen ? Math.ceil(Math.max(0, seen - g.memTotal) / 2 ** 20) : 0
    })
    const targets = order.map((_, i) => use.fitTarget + (i === 0 ? projMiB : 0) + held[i])
    const target = targets.some((t) => t !== targets[0]) ? targets.join(',') : String(targets[0])
    if (use.fit) args.push('--fit', 'on', '--fit-target', target)
    else args.push('--fit', 'off')
  }
  if (cfg.kvOffload === false) args.push('-nkvo')
  // The model's own load options (Model server → Load model).
  const own = modelLoad(entry.path) ?? {}
  const kv = cfg.kvType ?? 'f16'
  let fa = cfg.flashAttn ?? 'auto'
  // A quantized cache needs flash attention.
  if ((kv !== 'f16' || (own.kvTypeV ?? 'f16') !== 'f16') && fa === 'auto') fa = 'on'
  if (fa !== 'auto') args.push(...(caps.faValue ? ['-fa', fa] : fa === 'on' ? ['-fa'] : []))
  if (kv !== 'f16') {
    args.push('-ctk', kv)
    if (fa !== 'off') args.push('-ctv', kv)
  }
  if (own.kvTypeV && own.kvTypeV !== kv && fa !== 'off') {
    if (kv === 'f16') args.push('-ctv', own.kvTypeV)
    else args[args.lastIndexOf('-ctv') + 1] = own.kvTypeV
  }
  const mmap = own.mmap !== false
  if (caps.loadMode && (cfg.mlock || !mmap)) args.push('-lm', mmap ? 'mmap+mlock' : cfg.mlock ? 'mlock' : 'none')
  else {
    if (cfg.mlock) args.push('--mlock')
    if (!mmap && caps.noMmap) args.push('--no-mmap')
  }
  if ((cfg.moeCpu ?? 0) === -1) args.push('--cpu-moe')
  else if ((cfg.moeCpu ?? 0) > 0) args.push('--n-cpu-moe', String(cfg.moeCpu))
  if (own.threads) args.push('-t', String(own.threads))
  if (own.batch) args.push('-b', String(own.batch))
  if (own.ubatch) args.push('-ub', String(own.ubatch))
  if (own.parallel) args.push('-np', String(own.parallel))
  if (own.kvUnified !== undefined && caps.kvUnified) args.push(own.kvUnified ? '-kvu' : '-no-kvu')
  if (own.ctxCheckpoints !== undefined && caps.ctxCheckpoints) args.push('-ctxcp', String(own.ctxCheckpoints))
  if (own.lazy && caps.lazyMode) args.push('-lzm', own.lazy)
  if (own.seed !== undefined && own.seed >= 0) args.push('--seed', String(own.seed))
  if (own.ropeBase) args.push('--rope-freq-base', String(own.ropeBase))
  if (own.ropeScale) args.push('--rope-freq-scale', String(own.ropeScale))
  if (own.spec && own.spec !== 'none' && (own.spec !== 'draft-mtp' || caps.specMtp)) {
    args.push('--spec-type', own.spec)
    if (own.draftMax) args.push(caps.specNames ? '--spec-draft-n-max' : '--draft-max', String(own.draftMax))
    if (own.draftMin !== undefined) args.push(caps.specNames ? '--spec-draft-n-min' : '--draft-min', String(own.draftMin))
    if (own.draftPMin !== undefined) args.push(caps.specNames ? '--spec-draft-p-min' : '--draft-p-min', String(own.draftPMin))
  }

  set({ step: { label: `Loading ${entry.name}`, progress: 0.03 }, devices: plan.devices.map((d) => ({ key: d.key, label: order.find((o) => o.key === d.key)?.label ?? d.label, split: d.bytes / Math.max(1, plan.devices.reduce((n, x) => n + x.bytes, 0)) })) })
  log(`[stitch] ${cudaBuild ? `CUDA_VISIBLE_DEVICES=${env.CUDA_VISIBLE_DEVICES} ` : ''}llama-server ${args.map((a) => (a === keyFile ? '<key file>' : /\s/.test(a) ? `"${a}"` : a)).join(' ')}`)
  const child = spawn(join(inst.dir, exe('llama-server')), args, { cwd: inst.dir, env, windowsHide: true })
  proc = child
  const sig = sigFor(entry.path)
  if (once && !samePath(once.path, entry.path)) once = null
  loaded = { entry, ctx, port, inst, sig }
  setLlamaRunningDir(inst.dir)
  const placement = placementParser(order, { fit: use.fit && !!caps.fit, size: entry.size })
  const since = logs.length
  const onData = (b: Buffer): void => {
    for (const line of b.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      log(line)
      placement.feed(line)
      lineHook?.(line)
      // "… | prompt eval time = … 637.21 tokens per second)" and "… |        eval time = … 112.14 tokens per second)"
      const pe = /prompt eval time =.*?([\d.]+) tokens per second/.exec(line)
      if (pe) set({ promptPerSecond: Number(pe[1]) })
      else {
        const ev = /(?:^|\|)\s*eval time =.*?([\d.]+) tokens per second/.exec(line)
        if (ev) {
          lastActivity = Date.now()
          set({ tokensPerSecond: Number(ev[1]) })
          scheduleIdle()
        }
      }
    }
  }
  child.stdout?.on('data', onData)
  child.stderr?.on('data', onData)
  child.on('exit', (code) => {
    if (proc !== child) return
    proc = null
    loaded = null
    log(`[stitch] llama-server exited with code ${code}`)
    set(status.state === 'stopped' ? { step: undefined } : { state: 'error', step: undefined, error: explain(logs.slice(since).slice(-40), entry, ctx, inst.tag), unloadAt: undefined })
  })

  // Wait until the model is loaded (/health turns 200).
  const until = Date.now() + 15 * 60_000
  for (;;) {
    alive()
    if (proc !== child) {
      const why = status.state === 'error' && status.error ? status.error : explain(logs.slice(since).slice(-40), entry, ctx, inst.tag)
      throw new LoadError(why, NO_MEMORY.test(why), NO_MEMORY.test(why))
    }
    if (Date.now() > until) throw new Error('The model took too long to load')
    const ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
      .then((r) => r.ok)
      .catch(() => false)
    if (ok) break
    const pct = placement.progress()
    if (pct !== undefined) set({ step: { label: `Loading ${entry.name}`, progress: pct } })
    await sleep(500)
  }
  removeKeyFile()

  const placed = placement.result()
  if (placed.cpuFeatures) setLlamaCpuFeatures(placed.cpuFeatures)
  recent = { path: entry.path, ctx }
  syncConnector(port)
  lastActivity = Date.now()
  set({ state: 'running', step: undefined, port, model: entry.path, modelId: entry.id, ctx, error: undefined, placement: placed, sig, slots: undefined })
  scheduleIdle()
  // How many replies it serves at once (llama-server's parallel slots) — subagents share the loaded model through them.
  void fetch(`http://127.0.0.1:${port}/slots`, { headers: { Authorization: `Bearer ${getSecret(LLAMA_CONNECTOR) ?? ''}` }, signal: AbortSignal.timeout(3000) })
    .then((r) => (r.ok ? r.json() : null))
    .then((s: unknown) => {
      if (Array.isArray(s) && status.port === port) set({ slots: s.length })
    })
    .catch(() => {})
  return inst
}

/** Reads llama.cpp's load log: buffers per device, layers on GPU, CPU features. */
function placementParser(order: { key: string; name: string; label: string }[], load: { fit: boolean; size: number }): { feed: (line: string) => void; result: () => LlamaPlacement; progress: () => number | undefined } {
  const devs = new Map<string, { model: number; context: number; compute: number }>()
  // How far a load is, from what it writes (measured on a 26B model at 128k: the fit 7 s of 15, the weights 4 s, warming
  // up and the vision projector 1.7 s). The fit runs the same stages without loading anything, so nothing counts until
  // it's over; its own memory reports move the bar in the meantime. The weights write nothing while they read: the bar
  // eases towards their end at about 1.5 GB/s.
  let reached = 0.03
  let fitting = load.fit
  let reports = 0
  let weightsAt = 0
  const STAGES: [RegExp, number][] = [
    [/print_info: /, 0.36],
    [/load_tensors: /, 0.4],
    [/llama_context: /, 0.85],
    [/llama_kv_cache: /, 0.88],
    [/sched_reserve: /, 0.9],
    [/warming up/, 0.92],
    [/clip_model_loader: /, 0.94],
    [/reserve_compute_meta: /, 0.97],
    [/model loaded/, 0.99]
  ]
  const stage = (line: string): void => {
    if (fitting) {
      if (/common_memory_breakdown_print/.test(line)) reports++
      reached = Math.max(reached, 0.32 - 0.29 * Math.exp(-reports / 14))
      if (/common_fit_params: .*(took|failed)|common_fit_a: .*(took|failed)/.test(line)) fitting = false
      return
    }
    for (const [re, p] of STAGES) {
      if (p > reached && re.test(line)) {
        reached = p
        if (p === 0.4) weightsAt = Date.now()
      }
    }
  }
  const eased = (): number => {
    if (!weightsAt || reached > 0.4) return reached
    const seconds = (Date.now() - weightsAt) / 1000
    const tau = Math.max(1, load.size / (1.5 * 2 ** 30) / 2)
    return 0.4 + 0.44 * (1 - Math.exp(-seconds / tau))
  }
  let layers: LlamaPlacement['layers']
  let cpuFeatures: string[] | undefined
  const MiB = 2 ** 20
  const labelOf = (name: string): string => {
    if (/^(CPU|Host|CUDA_Host|CPU_Mapped|CPU_REPACK|Vulkan_Host)/i.test(name)) return 'RAM'
    // Tensor parallelism: one meta device spanning the GPUs.
    if (/^Meta\(/.test(name)) return order.map((o) => o.label.replace(/^This PC · /, '')).join(' + ')
    const o = order.find((x) => name === x.name || name.startsWith(`${x.name}[`) || (x.name.startsWith('RPC') && name.startsWith('RPC') && name.includes(x.name.slice(3))))
    return o?.label ?? name
  }
  const add = (name: string, kind: 'model' | 'context' | 'compute', mib: number): void => {
    const key = labelOf(name)
    const d = devs.get(key) ?? { model: 0, context: 0, compute: 0 }
    d[kind] += mib * MiB
    devs.set(key, d)
  }
  return {
    feed(line) {
      stage(line)
      let m = /(\S+) model buffer size =\s*([\d.]+) MiB/.exec(line)
      if (m) {
        add(m[1], 'model', Number(m[2]))
        return
      }
      m = /(\S+) (?:KV|RS) buffer size =\s*([\d.]+) MiB/.exec(line)
      if (m) {
        add(m[1], 'context', Number(m[2]))
        return
      }
      m = /(\S+) compute buffer size =\s*([\d.]+) MiB/.exec(line)
      if (m) {
        add(m[1], 'compute', Number(m[2]))
        return
      }
      m = /offloaded (\d+)\/(\d+) layers to GPU/.exec(line)
      if (m) {
        layers = { gpu: Number(m[1]), total: Number(m[2]) }
        return
      }
      m = /system_info:.*?\|\s*CPU : (.*)$/.exec(line)
      if (m) {
        cpuFeatures = m[1]
          .split('|')
          .map((s) => /^\s*([A-Z0-9_]+)\s*=\s*1\s*$/.exec(s)?.[1])
          .filter((s): s is string => !!s && !/^(LLAMAFILE|OPENMP|REPACK|ACCELERATE|KLEIDIAI)$/.test(s))
          .map((s) => s.replace('_', '-'))
      }
    },
    result: () => ({ devices: [...devs.entries()].map(([label, d]) => ({ name: label, label, ...d })), layers, cpuFeatures }),
    progress: eased
  }
}

function killProc(): void {
  const p = proc
  proc = null
  loaded = null
  setLlamaRunningDir(undefined)
  if (!p || p.exitCode !== null) return
  if (process.platform === 'win32' && p.pid) execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], () => {})
  else p.kill()
}

function stopNodes(): void {
  for (const u of usedNodes) {
    const l = hostLink(u.node)
    if (!l) continue
    l.closeTunnel('rpc', u.gpu)
    if (l.online) void l.call('rpc.stop', { gpu: u.gpu }).catch(() => {})
  }
  usedNodes = []
}

/** The engine's status right now (Free GPU memory lists what it holds). */
export function llamaState(): LlamaStatus {
  return status
}

export function stopLlama(): LlamaStatus {
  generation++
  held = null
  set({ state: installedLlama() ? 'stopped' : 'missing', step: undefined, unloadAt: undefined, pending: undefined, placement: undefined })
  killProc()
  stopNodes()
  return status
}

// ─── Idle unload ─────────────────────────────────────────────────────────────

/** Idle minutes before the loaded model unloads: its own setting, else the engine's — a model loaded by hand only its own. */
const idleMinutes = (): number => (llamaHeld() ? modelLoad(loaded?.entry.path)?.idleUnload : modelCfg(loaded?.entry.path).idleUnload) ?? 0

function scheduleIdle(): void {
  const mins = idleMinutes()
  const at = mins > 0 && llamaRunning() ? lastActivity + mins * 60_000 : undefined
  if (status.unloadAt !== at) set({ unloadAt: at })
}

async function idleTick(): Promise<void> {
  const mins = idleMinutes()
  if (!mins || !llamaRunning() || op) return scheduleIdle()
  // A request on its way (still loading, or streaming) or a reply being written counts as activity.
  if (modelUses({ kind: 'llamacpp' }) || (await slotsBusy())) {
    lastActivity = Date.now()
    return scheduleIdle()
  }
  if (Date.now() - lastActivity < mins * 60_000) return scheduleIdle()
  log(`[stitch] idle for ${mins} min — unloading ${loaded?.entry.id ?? 'the model'} (the next request loads it again)`)
  stopLlama()
}

// ─── GGUF files ──────────────────────────────────────────────────────────────

const appLlmDir = (): string => join(app.getPath('userData'), 'models', 'llm')

/** Where Stitch downloads text models: the models folder the user chose (its LLM/), else <userData>/models/llm. */
export function llmDir(): string {
  const custom = getSettings().modelsDir
  return custom && existsSync(custom) ? join(resolve(custom), 'LLM') : appLlmDir()
}

let lmsFolder: { at: number; dir?: string } | null = null
/** LM Studio's own models folder (its settings' `downloadsFolder`) when it was moved off ~/.lmstudio — read at most once a minute. */
function lmStudioFolder(): string | undefined {
  if (lmsFolder && Date.now() - lmsFolder.at < 60_000) return lmsFolder.dir
  let dir: string | undefined
  try {
    const s = JSON.parse(readFileSync(join(homedir(), '.lmstudio', 'settings.json'), 'utf8')) as { downloadsFolder?: unknown }
    if (typeof s.downloadsFolder === 'string' && s.downloadsFolder.trim()) dir = s.downloadsFolder.trim()
  } catch {
    /* LM Studio isn't here, or keeps the default folder */
  }
  lmsFolder = { at: Date.now(), dir }
  return dir
}

function ggufDirs(): { dir: string; where: string }[] {
  const home = modelsHome().path
  const out: { dir: string; where: string }[] = [
    { dir: appLlmDir(), where: 'Stitch' },
    { dir: join(home, 'LLM'), where: 'Models folder' },
    { dir: join(home, 'llm'), where: 'Models folder' },
    { dir: join(homedir(), '.lmstudio', 'models'), where: 'LM Studio' },
    { dir: join(homedir(), '.cache', 'lm-studio', 'models'), where: 'LM Studio' }
  ]
  const lms = lmStudioFolder()
  if (lms) out.push({ dir: lms, where: 'LM Studio' })
  const m = getSettings().llama.model
  if (m) out.push({ dir: dirname(m), where: 'Chosen folder' })
  return out
}

let ggufCache: { at: number; files: GgufFile[] } | null = null
let ggufScan: Promise<GgufFile[]> | null = null
let ggufAgain = false

/**
 * GGUF models on this PC (split models once, with every part's size; vision projectors left out): what the last look
 * found, with a new look in the background when it's older than 30 s (or `refresh`). It never touches the disks itself
 * — the folders are often on a USB drive in the middle of a 60 GB read, where a walk on the main thread froze the
 * whole app for 52 s. Callers that need what's on disk right now await `ggufFiles`.
 */
export function listGguf(refresh = false): GgufFile[] {
  if (refresh || !ggufCache || Date.now() - ggufCache.at > 30_000) void scanGguf(refresh)
  return ggufCache?.files ?? []
}

/** The GGUF list, waiting for a look in progress or a fresh one when the last is old (or `refresh`). */
export async function ggufFiles(refresh = false): Promise<GgufFile[]> {
  if (!refresh && ggufCache && Date.now() - ggufCache.at < 30_000) return ggufCache.files
  return scanGguf(refresh)
}

/** One look at a time; a refresh asked for during one runs once it's over (a download that just landed). */
function scanGguf(refresh = false): Promise<GgufFile[]> {
  if (ggufScan) {
    if (refresh) ggufAgain = true
    return ggufScan
  }
  const run = (async (): Promise<GgufFile[]> => {
    const files = new Map<string, GgufFile>()
    const found = new Map<string, { name: string; size: number }[]>()
    const walk = async (dir: string, where: string, depth: number): Promise<void> => {
      if (depth > 4) return
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => null)
      if (!entries) return
      found.set(dir.toLowerCase(), [])
      for (const e of entries) {
        const p = join(dir, e.name)
        if (e.isDirectory()) await walk(p, where, depth + 1)
        else if (/mmproj.*\.gguf$/i.test(e.name)) found.get(dir.toLowerCase())!.push({ name: e.name, size: await stat(p).then((s) => s.size, () => 0) })
        else if (/\.gguf$/i.test(e.name) && !/-000(0[2-9]|[1-9]\d)-of-\d{5}\.gguf$/i.test(e.name)) {
          // The first folder that has it names it (LM Studio before "Chosen folder").
          if (files.has(p.toLowerCase())) continue
          const size = await modelSizeAsync(p)
          if (size) files.set(p.toLowerCase(), { path: p, name: e.name.replace(/(-\d{5}-of-\d{5})?\.gguf$/i, ''), size, where })
        }
      }
    }
    for (const d of ggufDirs()) await walk(d.dir, d.where, 0)
    const list = [...files.values()].sort((a, b) => a.name.localeCompare(b.name))
    const changed = !ggufCache || JSON.stringify(ggufCache.files) !== JSON.stringify(list)
    ggufCache = { at: Date.now(), files: list }
    projectors = found
    // Each model's header (what it is, how it thinks), read in the background so lists never wait on a busy drive.
    let learned = false
    for (const f of list) {
      const before = peekGgufMeta(f.path)
      const meta = await ggufMetaAsync(f.path)
      if (before !== meta) learned = true
    }
    // New or removed GGUFs show up in every model picker.
    if ((changed || learned) && registered) setTimeout(() => syncConnector(), 0)
    return list
  })()
  ggufScan = run
  void run.finally(() => {
    if (ggufScan === run) ggufScan = null
    if (ggufAgain) {
      ggufAgain = false
      void scanGguf()
    }
  }).catch(() => {})
  return run
}

async function hfFiles(repo: string): Promise<{ path: string; size: number; sha256?: string }[]> {
  const clean = repo.trim().replace(/^https?:\/\/(www\.)?huggingface\.co\//, '').replace(/\/(tree|blob)\/.*$/, '').replace(/\/+$/, '')
  if (!/^[\w.-]+\/[\w.-]+$/.test(clean)) throw new Error('Enter a Hugging Face repo like Qwen/Qwen2.5-1.5B-Instruct-GGUF')
  const headers: Record<string, string> = { 'User-Agent': 'Stitch (+desktop)' }
  const token = hfToken()
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${HF_ORIGIN}/api/models/${clean}/tree/main?recursive=1`, { headers, signal: AbortSignal.timeout(20_000) })
  if (res.status === 401 || res.status === 403) throw new Error(`${clean} is private or gated — add a Hugging Face token under Settings → Models & storage.`)
  if (res.status === 404) throw new Error(`Hugging Face has no repo called ${clean}`)
  if (!res.ok) throw new Error(`Hugging Face answered ${res.status}`)
  const list = (await res.json()) as { type: string; path: string; size?: number; lfs?: { oid?: string; size?: number } }[]
  return list
    .filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path) && !/mmproj/i.test(f.path) && !/-000(0[2-9]|[1-9]\d)-of-\d{5}\.gguf$/i.test(f.path))
    .map((f) => ({ path: f.path, size: f.lfs?.size ?? f.size ?? 0, sha256: f.lfs?.oid && /^[0-9a-f]{64}$/i.test(f.lfs.oid) ? f.lfs.oid : undefined }))
    .sort((a, b) => a.size - b.size)
}

// ─── Plans, hardware ─────────────────────────────────────────────────────────

async function planFor(opts?: { model?: string; ctx?: number; load?: LlamaModelLoad }, replacing = false): Promise<LlamaPlan> {
  await ggufLoaded(opts?.model ?? getSettings().llama.model)
  const entry = resolveModel(opts?.model) ?? resolveModel(getSettings().llama.model)
  const flavor = loaded?.inst.flavor ?? installedLlama()?.flavor ?? (await wantedFlavor())
  await ensureCalibrated(installedLlama())
  let devices = await llamaDevices()
  // While a model is loaded its own VRAM counts as free for the preview of that same model (and for
  // whatever replaces it).
  if (loaded && entry && (replacing || samePath(loaded.entry.path, entry.path)) && status.plan) {
    devices = devices.map((d) => {
      const mine = status.plan!.devices.find((p) => p.key === d.key)
      return mine ? { ...d, memFree: Math.min(d.memTotal, d.memFree + mine.bytes) } : d
    })
  }
  const ramBack = replacing && loaded ? (status.plan?.cpu ?? 0) : 0
  // Load options being tried (Model server → Load model) over the engine's settings.
  const cfg = opts?.load ? withModelLoad(getSettings().llama, cleanModelLoad(opts.load)) : cfgFor(entry?.path, devices)
  return planLoad({ cfg, devices, model: entry ? planModel(entry) : undefined, ctx: opts?.ctx ?? opts?.load?.ctx ?? cfg.ctx, ram: { total: totalmem(), free: Math.min(totalmem(), freemem() + ramBack) }, cpuOnly: flavor === 'cpu' }).plan
}

// ─── Registration ────────────────────────────────────────────────────────────

let registered = false

export function registerLlama(): void {
  registered = true
  status = initialStatus()
  handle('llama:status', () => status)
  handle('llama:install', async () => {
    const inst = await ensureLlama(progress)
    set({ state: llamaRunning() ? 'running' : 'stopped', step: undefined, installed: { tag: inst.tag, flavor: inst.flavor } })
    return status
  })
  handle('llama:models', (refresh) => ggufFiles(refresh))
  handle('llama:devices', () => llamaDevices())
  handle('llama:hfFiles', async (repo) => (await hfFiles(repo)).map(({ path, size }) => ({ path, size })))
  handle('llama:download', async (repo, path) => {
    const clean = repo.trim().replace(/^https?:\/\/(www\.)?huggingface\.co\//, '').replace(/\/+$/, '')
    const info = (await hfFiles(clean)).find((f) => f.path === path)
    if (!info) throw new Error(`${path} isn't in ${clean}`)
    const dest = join(llmDir(), clean.replace('/', '__'), basename(path))
    return startHubFile({ repo: clean, path, size: info.size, sha256: info.sha256, dest, folder: 'llm', label: basename(path) }, () => {
      listGguf(true)
      emit('llama:status', status)
    })
  })
  handle('llama:start', () => startLlama())
  handle('llama:stop', () => stopLlama())
  handle('llama:logs', () => [...logs])
  handle('llama:plan', (opts) => planFor(opts))
  // Cancelled, or another model took its place: that's what was asked for, so it isn't a failure.
  handle('llama:load', (opts) =>
    loadLlama(opts).catch((err: unknown) => {
      if (/text engine was stopped/.test(err instanceof Error ? err.message : '')) return status
      throw err
    })
  )
  handle('llama:runtime', async (refresh) => {
    // The first look this session asks GitHub in the background (the answer arrives as an event).
    if (refresh) await checkLlamaUpdates()
    else if (!lastLlamaCheck()) void checkLlamaUpdates()
    return runtimeInfo()
  })
  handle('llama:update', async () => {
    await updateLlama()
    return runtimeInfo()
  })
  handle('llama:useBuild', (id) => {
    useLlamaBuild(id)
    const inst = installedLlama()
    if (inst && !llamaRunning()) set({ installed: { tag: inst.tag, flavor: inst.flavor } })
    return runtimeInfo()
  })
  handle('llama:removeBuild', (id) => {
    removeLlamaBuild(id, loaded?.inst.dir)
    return runtimeInfo()
  })
  handle('llama:hardware', () => llamaHardware(proc?.pid ?? undefined))

  // A node the engine uses went away: llama-server would block on the lost RPC peer, so stop it.
  // Planned placements reload right away without it; manual splits wait for the node to return.
  let resume: { spec: Want; node: string } | null = null
  const hostsChanged = (): void => {
    if (llamaRunning() && usedNodes.length && loaded) {
      const lostUse = usedNodes.find((u) => !hostLink(u.node)?.online)
      if (!lostUse) return
      const spec: Want = { entry: loaded.entry, ctx: loaded.ctx }
      const name = hostLink(lostUse.node)?.rec.name ?? 'A linked PC'
      killProc()
      stopNodes()
      if (llamaStrategy(getSettings().llama) !== 'manual' && !op) {
        log(`[stitch] ${name} went offline — reloading without it`)
        op = doLoad(spec)
          .catch((err) => console.warn('[llama] reload without a lost node failed:', err.message))
          .finally(() => (op = null))
        return
      }
      resume = { spec, node: lostUse.node }
      set({ state: 'error', step: undefined, error: `${name} went offline — the text engine restarts when it's back.` })
      return
    }
    if (!resume || op || llamaRunning() || !hostLink(resume.node)?.online) return
    const { spec } = resume
    resume = null
    op = doLoad(spec)
      .catch((err) => console.warn('[llama] restart after a node came back failed:', err.message))
      .finally(() => (op = null))
  }
  onClusterChange(hostsChanged)
  // A device lending its memory went offline or stepped back (on battery, too warm): the same.
  onPoolChange(hostsChanged)

  setInterval(() => void idleTick(), 30_000).unref()
  startLlamaAutoUpdate()
  // Leftovers of earlier runs: old builds (each ~0.7 GB) and key files a crash didn't get to remove.
  setTimeout(() => {
    pruneLlamaBuilds()
    sweepKeyFiles()
  }, 20_000)
  // Every local GGUF becomes a model in the pickers (after startup settles: it walks the model folders).
  setTimeout(() => syncConnector(), 10_000)
  // The text engine is part of Stitch: a PC without it gets it once things have settled (a few hundred MB, once).
  // STITCH_LLAMA_NO_INSTALL=1 keeps dev test profiles from downloading it.
  setTimeout(() => {
    if (installedLlama() || process.platform !== 'win32' || process.env.STITCH_LLAMA_NO_INSTALL || status.state === 'installing') return
    void ensureLlama(progress)
      .then((inst) => set({ state: llamaRunning() ? 'running' : 'stopped', step: undefined, installed: { tag: inst.tag, flavor: inst.flavor } }))
      .catch((err: Error) => {
        console.warn('[llama] could not install llama.cpp:', err.message)
        set({ state: 'stopped', step: undefined })
      })
  }, 25_000).unref()

  const cfg = getSettings().llama
  if (cfg.autoStart && cfg.model) {
    // Give linked nodes a moment to connect first (a plan may want their GPUs).
    setTimeout(() => {
      let tries = 0
      const tick = (): void => {
        const nodes = linkedNodes()
        const ready = nodes.every((l) => l.online)
        if (ready || ++tries > 30) void startLlama().catch((err) => console.warn('[llama] auto-start failed:', err.message))
        else setTimeout(tick, 1000)
      }
      tick()
    }, 3000)
  }
}

export function shutdownLlama(): void {
  // Tell nodes to free their GPUs (sent before the links close on quit).
  stopNodes()
  const p = proc
  proc = null
  loaded = null
  if (p?.pid && p.exitCode === null) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true })
      else p.kill()
    } catch {
      /* gone */
    }
  }
  removeKeyFile()
}
