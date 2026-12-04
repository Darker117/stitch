// Local voice engines. Stitch keeps one managed Python 3.12 env under
// <userData>/voice-engine — a shared runtime (PyTorch: CUDA 12.8 with an NVIDIA GPU,
// AMD's ROCm build with a Radeon ROCm runs, else the processor's) plus each engine's
// own packages, installed on demand:
//   qwen3   Qwen3-TTS  — cloning, preset speakers, voice design (GPU)
//   kokoro  Kokoro-82M — 54 preset voices in 9 languages (GPU, CPU fallback)
//   pocket  Pocket TTS — Kyutai's 100M CPU model with voice cloning (CPU)
// All of them run inside resources/voice-server/server.py; weights live in voice-engine/hf.
import { app } from 'electron'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { basename, dirname, extname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as fsp from 'node:fs/promises'
import { promisify } from 'node:util'
import type { DetectResult, VoiceEngineId, VoiceEngineStatus } from '@shared/ipc'
import type { Asset, VoiceConnector, VoiceKind } from '@shared/types'
import type { VoiceLentState, VoiceRemoteState } from '@shared/voice-node'
import { ROCM_INDEX } from '@shared/comfy-engine'
import { gfxOf, rocmExtras, shortGpuName } from '@shared/gpus'
import { voiceCards, voiceTorchLabel, voiceTorchMoves, voiceTorchOf, wantedVoiceTorch, type VoiceTorch } from '@shared/voice-torch'
import { emit } from '../../ipc'
import { isOnline } from '../../online'
import { getSecret } from '../../settings'
import { db } from '../../store'
import { voiceGpu } from '../gpu'
import { recordPeaks } from './needs'
import { detectFfmpeg, detectGpus, detectStabilityMatrix } from '../system'

const run = promisify(execFile)

export const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128'
const TORCH_CPU_INDEX = 'https://download.pytorch.org/whl/cpu'
const DEFAULT_PORT = 7862
const MAX_LOG = 1200
const EN_CORE_WEB_SM = 'en_core_web_sm @ https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl'

// ─── Engines ─────────────────────────────────────────────────────────────────

export type LocalEngineId = 'qwen3' | 'kokoro' | 'pocket'

export interface LocalEngineDef {
  id: LocalEngineId
  name: string
  kind: VoiceKind
  /** Connector created for the engine when none exists. */
  connectorId: string
  license: string
  supportsCloning: boolean
  device: 'gpu' | 'cpu'
  description: string
  homepage: string
  /** `uv pip install` specs, on top of the shared runtime. */
  packages: string[]
  /** Module imported to verify the install, and its distribution name (for the version). */
  module: string
  dist: string
  /** Hugging Face repos whose cached weights belong to this engine. */
  repos: string[]
  /** Rough size of a fresh install: packages + default weights. */
  downloadBytes: number
}

const MB = 1024 * 1024

export const LOCAL_ENGINES: Record<LocalEngineId, LocalEngineDef> = {
  qwen3: {
    id: 'qwen3',
    name: 'Qwen3-TTS',
    kind: 'local-qwen',
    connectorId: 'voice-local',
    license: 'Apache-2.0',
    supportsCloning: true,
    device: 'gpu',
    description: 'Clone any voice from a few seconds, preset speakers and voice design — on your GPU.',
    homepage: 'https://github.com/QwenLM/Qwen3-TTS',
    packages: ['qwen-tts'],
    module: 'qwen_tts',
    dist: 'qwen-tts',
    repos: [
      'Qwen/Qwen3-TTS-12Hz-1.7B-Base',
      'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
      'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
      'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice',
      'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign'
    ],
    downloadBytes: 700 * MB
  },
  kokoro: {
    id: 'kokoro',
    name: 'Kokoro',
    kind: 'local-kokoro',
    connectorId: 'voice-kokoro',
    license: 'Apache-2.0',
    supportsCloning: false,
    device: 'gpu',
    description: '82M-parameter TTS with 54 preset voices in 9 languages — fast and light.',
    homepage: 'https://huggingface.co/hexgrad/Kokoro-82M',
    // misaki[en] = English G2P (+ espeak-ng via espeakng-loader for es/fr/hi/it/pt); [zh] = Mandarin.
    // spaCy's English model is installed up front: misaki would otherwise try `pip install` at runtime.
    packages: ['kokoro>=0.9.4', 'misaki[en,zh]>=0.9.4', EN_CORE_WEB_SM, 'soundfile'],
    module: 'kokoro',
    dist: 'kokoro',
    repos: ['hexgrad/Kokoro-82M'],
    downloadBytes: 740 * MB
  },
  pocket: {
    id: 'pocket',
    name: 'Pocket TTS',
    kind: 'local-pocket',
    connectorId: 'voice-pocket',
    license: 'MIT (code) · CC-BY-4.0 (weights)',
    supportsCloning: true,
    device: 'cpu',
    description: "Kyutai's 100M-parameter TTS that runs faster than real time on the CPU, with voice cloning.",
    homepage: 'https://github.com/kyutai-labs/pocket-tts',
    packages: ['pocket-tts'],
    module: 'pocket_tts',
    dist: 'pocket-tts',
    repos: ['kyutai/pocket-tts', 'kyutai/pocket-tts-without-voice-cloning', 'kyutai/tts-voices'],
    downloadBytes: 350 * MB
  }
}

export const LOCAL_ENGINE_IDS = Object.keys(LOCAL_ENGINES) as LocalEngineId[]

export function engineOfKind(kind: VoiceKind): LocalEngineId | undefined {
  return LOCAL_ENGINE_IDS.find((id) => LOCAL_ENGINES[id].kind === kind)
}

export interface EngineModel {
  id: string
  repo: string
  label: string
  engine: LocalEngineId
  /** Pocket TTS language (config name). */
  language?: string
}

export const POCKET_LANGUAGES = ['english', 'french', 'german', 'portuguese', 'italian', 'spanish', 'dutch']

/** Qwen3-TTS models surfaced in the UI (the server also knows custom-0.6b). */
export const ENGINE_MODELS: EngineModel[] = [
  { id: 'base-1.7b', repo: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base', label: 'Voice cloning · 1.7B', engine: 'qwen3' },
  { id: 'custom-1.7b', repo: 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice', label: 'Preset speakers · 1.7B', engine: 'qwen3' },
  { id: 'design-1.7b', repo: 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign', label: 'Voice design · 1.7B', engine: 'qwen3' },
  { id: 'base-0.6b', repo: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base', label: 'Voice cloning · 0.6B (lighter)', engine: 'qwen3' }
]
const KOKORO_MODEL: EngineModel = { id: 'kokoro-82m', repo: 'hexgrad/Kokoro-82M', label: 'Kokoro 82M · all voices', engine: 'kokoro' }
const POCKET_MODELS: EngineModel[] = POCKET_LANGUAGES.map((l) => ({
  id: `pocket-${l}`,
  repo: 'kyutai/pocket-tts-without-voice-cloning',
  label: `Pocket TTS · ${l[0].toUpperCase()}${l.slice(1)}`,
  engine: 'pocket',
  language: l
}))
const ALL_MODELS: EngineModel[] = [
  ...ENGINE_MODELS,
  { id: 'custom-0.6b', repo: 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice', label: 'Preset speakers · 0.6B', engine: 'qwen3' },
  KOKORO_MODEL,
  ...POCKET_MODELS
]

/** Every model id server.py knows. */
export const VOICE_MODEL_IDS = ALL_MODELS.map((m) => m.id)

// ─── Paths ───────────────────────────────────────────────────────────────────

export const engineDir = (): string => join(app.getPath('userData'), 'voice-engine')
const venvDir = (): string => join(engineDir(), 'venv')
const venvPython = (): string => join(venvDir(), process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python')
const pythonDir = (): string => join(engineDir(), 'python')
const hfHome = (): string => join(engineDir(), 'hf')
const hubDir = (repo: string): string => join(hfHome(), 'hub', `models--${repo.replace('/', '--')}`)
/** Hugging Face cache folder of a voice repo (weights live under its snapshots/). */
export const voiceHubDir = hubDir
const serverDest = (): string => join(engineDir(), 'server.py')
const markerFile = (): string => join(engineDir(), 'install.json')
const constraintsFile = (): string => join(engineDir(), 'constraints.txt')

/** Where the build keeps server.py (found once a run: it doesn't move). */
let sourceAt: string | undefined
function serverSource(): string | undefined {
  if (sourceAt) return sourceAt
  const candidates = [
    join(process.resourcesPath ?? '', 'voice-server', 'server.py'),
    join(app.getAppPath(), 'resources', 'voice-server', 'server.py'),
    join(__dirname, '../../resources/voice-server/server.py')
  ]
  sourceAt = candidates.find((p) => existsSync(p))
  return sourceAt
}

/** The server script next to the venv, refreshed from the build (voice servers a node runs for its mains use it too). */
export function serverScript(): string {
  syncServer()
  return serverDest()
}

/** A voice model (server.py id): its engine, Hugging Face repo and label. */
export function voiceModel(id: string): EngineModel | undefined {
  return ALL_MODELS.find((m) => m.id === id)
}

/** Copy the bundled server next to the venv (python can't read inside app.asar). */
function syncServer(): void {
  const src = serverSource()
  if (!src) {
    if (existsSync(serverDest())) return
    throw new Error('Voice server script is missing from this build (resources/voice-server/server.py)')
  }
  // server.py and the modules it imports (realtime.py = voice chat).
  for (const [from, to] of [
    [src, serverDest()],
    [join(dirname(src), 'realtime.py'), join(engineDir(), 'realtime.py')]
  ]) {
    if (!existsSync(from)) continue
    const code = readFileSync(from)
    if (existsSync(to) && readFileSync(to).equals(code)) continue
    mkdirSync(engineDir(), { recursive: true })
    writeFileSync(to, code)
  }
}

/**
 * The same, without blocking the main thread: starting the engine ran it synchronously, and with the drive busy (a
 * 10 GB model loading from it) its reads held the whole app for 17 s.
 */
async function syncServerAsync(): Promise<void> {
  const src = serverSource()
  if (!src) {
    if (await fsp.stat(serverDest()).then(() => true, () => false)) return
    throw new Error('Voice server script is missing from this build (resources/voice-server/server.py)')
  }
  for (const [from, to] of [
    [src, serverDest()],
    [join(dirname(src), 'realtime.py'), join(engineDir(), 'realtime.py')]
  ]) {
    const code = await fsp.readFile(from).catch(() => null)
    if (!code) continue
    const there = await fsp.readFile(to).catch(() => null)
    if (there?.equals(code)) continue
    await fsp.mkdir(engineDir(), { recursive: true })
    await fsp.writeFile(to, code)
  }
}

// ─── Install marker ──────────────────────────────────────────────────────────

interface EngineRecord {
  version: string
  installedAt: number
  /** Distributions this engine's install added to the env (removed with it). */
  packages: string[]
  /** Bytes of those distributions. */
  pkgBytes?: number
}

interface Marker {
  installedAt: number
  python?: string
  torch?: string
  cuda?: string | null
  cuda_available?: boolean
  arch?: string[]
  devices?: string[]
  torchVariant?: VoiceTorch
  /** AMD's build: its ROCm runtime (HIP) and the chips whose kernels are in (`device-gfx1151`). */
  hip?: string | null
  extras?: string
  /** AMD's build: the card ran what voice models need when it was last checked (false = the engine stays on the processor). */
  gpuOk?: boolean
  gpuNote?: string
  gpuCheckedAt?: number
  /** A move to the build this PC's cards take that didn't work: not tried again by itself for a while. */
  moveFailed?: { to: VoiceTorch; at: number; note: string }
  /** Whole env (venv + managed Python) at the last install/remove. */
  envBytes?: number
  /** Distributions of the bare runtime (PyTorch & co.) — never claimed by an engine. */
  basePackages?: string[]
  engines?: Partial<Record<LocalEngineId, EngineRecord>>
  /** Pre-1.1 installs: Qwen3-TTS was part of the runtime. */
  qwen_tts?: string
}

let markerCache: { at: number; value: Marker | null } | null = null

function readMarker(): Marker | null {
  if (markerCache && Date.now() - markerCache.at < 2000) return markerCache.value
  let value: Marker | null = null
  try {
    value = JSON.parse(readFileSync(markerFile(), 'utf8')) as Marker
    if (!value.engines) {
      // Migrate: older installs put qwen-tts in the base env.
      value.engines = value.qwen_tts ? { qwen3: { version: value.qwen_tts, installedAt: value.installedAt, packages: ['qwen-tts'] } } : {}
    }
  } catch {
    value = null
  }
  markerCache = { at: Date.now(), value }
  return value
}

function writeMarker(m: Marker): void {
  mkdirSync(engineDir(), { recursive: true })
  writeFileSync(markerFile(), JSON.stringify(m, null, 2))
  markerCache = { at: Date.now(), value: m }
}

/** PyTorch build in the shared runtime: CUDA's, AMD's for ROCm, or the processor's (no card it runs on was found, or it was forced). */
export function torchVariant(): VoiceTorch | undefined {
  const m = readMarker()
  if (!m?.torch) return undefined
  return m.torchVariant ?? voiceTorchOf(m.torch)
}

/** The shared runtime (Python + PyTorch) is in place. */
export function runtimeInstalled(): boolean {
  return existsSync(venvPython()) && !!readMarker()?.torch
}

export function engineInstalled(id: LocalEngineId): boolean {
  return runtimeInstalled() && !!readMarker()?.engines?.[id]
}

/** At least one local engine is installed (the server has something to run). */
export function isInstalled(): boolean {
  return LOCAL_ENGINE_IDS.some(engineInstalled)
}

// ─── Status ──────────────────────────────────────────────────────────────────

const st: VoiceEngineStatus = { installed: false, running: false, busy: 'idle', port: DEFAULT_PORT, log: [], models: [] }
let child: ChildProcess | null = null
let installChild: ChildProcess | null = null
let installCanceled = false
let stopping = false
let spawnedGpu: number | undefined
let startPromise: Promise<void> | null = null
let inflight = 0
let remoteModels: Record<string, boolean> | null = null
let remoteEngines: Record<string, boolean> | null = null
let pollTimer: NodeJS.Timeout | null = null
let emitTimer: NodeJS.Timeout | null = null
let downloadChain: Promise<void> = Promise.resolve()
/** The weights download running now (server.py --download): installs and removals stop it before touching folders. */
let downloadProc: ChildProcess | null = null
/** Filled by index.ts: builds the `engines` list for status events (needs connectors + voices). */
let enginesProvider: (() => VoiceEngineStatus['engines']) | null = null

export function setEnginesProvider(fn: () => VoiceEngineStatus['engines']): void {
  enginesProvider = fn
}

// ─── Voice on a linked PC (cluster/voice-remote.ts) and for linked mains (cluster/node-voice.ts) ──

export interface VoiceRouter {
  /**
   * Where a request for `engine` (needing the weights `model`) runs: a linked PC (`audio` posts to its
   * voice server), or this PC — null, or `{ note }` when it fell back here.
   */
  route: (engine: LocalEngineId, model?: string) => Promise<{ audio: (path: string, body: Record<string, unknown>) => Promise<{ bytes: Uint8Array; info: Record<string, string> }> } | { note?: string } | null>
  /** Voice is pinned to a GPU of a linked PC: its state (overlaid on status events). */
  state: () => VoiceRemoteState | undefined
  summary: (engine: LocalEngineId) => Promise<{ ok: boolean; message: string } | null>
  /** Start / weights for the linked PC; false = voice runs on this PC. */
  start: () => Promise<boolean>
  stop: () => Promise<boolean>
  download: (model: string) => Promise<boolean>
  /** The engine on the linked PC voice is pinned to (undefined = not pinned). */
  engineOnNode: (engine: LocalEngineId) => { name: string; installed: boolean } | undefined
}

let router: VoiceRouter | null = null
let lentProvider: (() => VoiceLentState[] | undefined) | null = null
const listeners = new Set<() => void>()
const maintenance = new Set<() => Promise<void>>()

export function setVoiceRouter(r: VoiceRouter): void {
  router = r
}

/** Node side: the voice servers this PC runs for linked mains (shown on its own voice card). */
export function setLentProvider(fn: () => VoiceLentState[] | undefined): void {
  lentProvider = fn
}

/** Called after every status change (the node side pushes install progress to its mains). */
export function onEngineChange(fn: () => void): void {
  listeners.add(fn)
}

/** Runs before an install or removal changes the env (other servers using it stop first). */
export function onMaintenance(fn: () => Promise<void>): void {
  maintenance.add(fn)
}

const envUsers = new Set<() => boolean>()

/** Others that run programs in the env (the music tools) say when one is running: nothing swaps PyTorch under it by itself. */
export function addEnvUser(busy: () => boolean): void {
  envUsers.add(busy)
}

export function remoteEngine(engine: LocalEngineId): { name: string; installed: boolean } | undefined {
  try {
    return router?.engineOnNode(engine)
  } catch {
    return undefined
  }
}

function withRemote(base: VoiceEngineStatus, r: VoiceRemoteState): VoiceEngineStatus {
  // The linked PC is offline: requests run on this PC meanwhile, so its engine is what the status shows.
  if (!r.online) return { ...base, remote: r }
  const s = r.status
  const srv = s?.servers.find((x) => x.gpu === r.gpu)
  const where = `${r.nodeName} · GPU ${r.gpu}${r.gpuName ? ` · ${shortGpu(r.gpuName)}` : ''}`
  const out: VoiceEngineStatus = {
    ...base,
    remote: r,
    device: where,
    running: r.online && srv?.state === 'running',
    installed: base.installed || (!!s && Object.values(s.engines).some((e) => e.installed)),
    models: s ? base.models.map((m) => ({ ...m, downloaded: !!s.models[m.id] })) : base.models
  }
  // This PC's own install / start stays visible; otherwise the linked PC's work shows.
  if (base.busy === 'installing' || base.busy === 'starting') return out
  const label = (id?: string): string => (id ? modelLabel(id) : 'voice weights')
  if (r.copy) {
    out.busy = 'loading-model'
    out.activity = { label: `Copying ${label(r.copy.model)} to ${r.nodeName}`, model: r.copy.model, engine: modelEngine(r.copy.model), progress: r.copy.total ? r.copy.done / r.copy.total : undefined }
  } else if (s?.job?.kind === 'download' || s?.job?.kind === 'receive') {
    out.busy = 'loading-model'
    out.activity = { label: s.job.kind === 'download' ? `Downloading ${label(s.job.model)} on ${r.nodeName}` : s.job.label, model: s.job.model, engine: s.job.model ? modelEngine(s.job.model) : undefined, progress: s.job.progress }
  } else if (srv?.state === 'starting') {
    out.busy = 'starting'
    out.activity = { label: `Starting on ${where}` }
  } else if (srv?.busy === 'downloading' || srv?.busy === 'loading-model') {
    out.busy = 'loading-model'
    out.activity = { label: `${srv.busy === 'downloading' ? 'Downloading' : 'Loading'} ${label(srv.detail)} on ${r.nodeName}`, model: srv.detail, engine: srv.detail ? modelEngine(srv.detail) : undefined }
  } else if (srv?.busy === 'generating' || (r.inflight ?? 0) > 0) {
    out.busy = 'generating'
    out.activity = { label: `Generating on ${r.nodeName}` }
  } else if (base.busy === 'idle') out.activity = undefined
  return out
}

function snapshot(): VoiceEngineStatus {
  let engines: VoiceEngineStatus['engines']
  try {
    engines = enginesProvider?.()
  } catch {
    engines = undefined
  }
  const base: VoiceEngineStatus = { ...st, installed: isInstalled(), models: modelStates(), log: st.log.slice(-400), engines }
  // Which PyTorch it runs on, and whether that's the one this PC's cards take.
  const marker = readMarker()
  const have = torchVariant()
  if (have) base.torch = have
  if (have && wantedSeen && voiceTorchMoves(have, wantedSeen)) base.gpuMove = { to: wantedSeen, ...(marker?.moveFailed?.to === wantedSeen ? { failed: marker.moveFailed.note } : {}) }
  if (have === 'rocm' && marker?.gpuOk === false) base.gpuNote = marker.gpuNote ?? 'PyTorch doesn’t see the card'
  try {
    const lent = lentProvider?.()
    if (lent?.length) base.lent = lent
    const remote = router?.state()
    return remote ? withRemote(base, remote) : base
  } catch {
    return base
  }
}

function changed(): void {
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    emit('voice:engine', snapshot())
    for (const fn of listeners) {
      try {
        fn()
      } catch {
        /* a listener's own problem */
      }
    }
  }, 120)
}

/** Send the status again (the linked PC's side changed). */
export function engineChanged(): void {
  changed()
}

/** The engine on this PC is up (status events may show a linked PC's instead). */
export function localEngineRunning(): boolean {
  return st.running
}

export function engineStatus(): VoiceEngineStatus {
  return snapshot()
}

/** Local engine currently being installed or removed. */
export function installingEngine(): LocalEngineId | undefined {
  return st.installing as LocalEngineId | undefined
}

const PROGRESS_RE = /(\d{1,3})%\|/

/** Append a log line. tqdm/uv progress lines replace the previous line of the same file. */
function logLine(raw: string): void {
  const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trimEnd()
  if (!line.trim()) return
  const pct = PROGRESS_RE.exec(line)
  if (pct) {
    const prefix = line.split(':')[0]
    const last = st.log[st.log.length - 1]
    if (last && PROGRESS_RE.test(last) && last.split(':')[0] === prefix) st.log[st.log.length - 1] = line
    else st.log.push(line)
    if (st.activity?.model) st.activity = { ...st.activity, progress: Math.min(1, Number(pct[1]) / 100) }
  } else {
    st.log.push(line)
  }
  if (st.log.length > MAX_LOG) st.log.splice(0, st.log.length - MAX_LOG)
  changed()
}

function modelLabel(id: string): string {
  return ALL_MODELS.find((m) => m.id === id)?.label ?? id
}

function modelEngine(id: string): LocalEngineId | undefined {
  return ALL_MODELS.find((m) => m.id === id)?.engine
}

/** Machine-readable "@@state <name> [detail]" lines from server.py. */
function onServerState(name: string, detail: string): void {
  switch (name) {
    case 'downloading':
      st.busy = 'loading-model'
      st.activity = { label: `Downloading ${modelLabel(detail)}`, model: detail, engine: modelEngine(detail) }
      break
    case 'loading-model':
      st.busy = 'loading-model'
      st.activity = { label: `Loading ${modelLabel(detail)}`, model: detail, engine: modelEngine(detail) }
      break
    case 'generating':
      st.busy = 'generating'
      st.activity = { label: detail ? `Generating · ${detail}` : 'Generating' }
      break
    default:
      if (st.busy !== 'installing' && st.busy !== 'starting') st.busy = inflight > 0 ? 'generating' : 'idle'
      if (!st.activity?.step) st.activity = undefined
      sizesDirty = true
  }
  changed()
}

function makeLineReader(): (chunk: Buffer) => void {
  let rest = ''
  return (chunk) => {
    const text = rest + chunk.toString('utf8')
    const parts = text.split(/\r\n|\n|\r/)
    rest = parts.pop() ?? ''
    // A lone trailing progress fragment is still worth showing.
    if (rest && PROGRESS_RE.test(rest) && rest.length > 20) {
      parts.push(rest)
      rest = ''
    }
    for (const line of parts) {
      const m = /^@@state\s+(\S+)\s*(.*)$/.exec(line.trim())
      if (m) onServerState(m[1], m[2].trim())
      else logLine(line)
    }
  }
}

// ─── Hugging Face cache (models on disk) ─────────────────────────────────────

function snapshots(repo: string): string[] {
  const base = join(hubDir(repo), 'snapshots')
  try {
    return readdirSync(base).map((s) => join(base, s))
  } catch {
    return []
  }
}

function qwenReady(repo: string): boolean {
  for (const snap of snapshots(repo)) {
    try {
      const files = readdirSync(snap)
      if (files.includes('config.json') && files.includes('speech_tokenizer') && files.some((f) => f.endsWith('.safetensors'))) return true
    } catch {
      /* partial */
    }
  }
  return false
}

/** Pocket TTS weights for a language: the gated cloning ones or the open ones. */
function pocketReady(language: string, cloningOnly = false): boolean {
  const repos = cloningOnly ? ['kyutai/pocket-tts'] : ['kyutai/pocket-tts', 'kyutai/pocket-tts-without-voice-cloning']
  return repos.some((r) => snapshots(r).some((s) => existsSync(join(s, 'languages', language, 'model.safetensors'))))
}

export function pocketCloningDownloaded(language = 'english'): boolean {
  return pocketReady(language, true)
}

export function modelDownloaded(id: string): boolean {
  if (remoteModels && id in remoteModels) return remoteModels[id]
  return modelOnDisk(id)
}

/** A model's weights are in this PC's voice-engine folder. */
export function modelOnDisk(id: string): boolean {
  const m = ALL_MODELS.find((x) => x.id === id)
  if (!m) return false
  if (m.engine === 'kokoro') return snapshots(m.repo).some((s) => existsSync(join(s, 'kokoro-v1_0.pth')) && existsSync(join(s, 'config.json')))
  if (m.engine === 'pocket') return pocketReady(m.language!)
  return qwenReady(m.repo)
}

function modelStates(): VoiceEngineStatus['models'] {
  const shown = [...ENGINE_MODELS, KOKORO_MODEL, ...POCKET_MODELS.filter((m) => m.language === 'english' || modelDownloaded(m.id))]
  return shown.map((m) => ({ id: m.id, label: m.label, downloaded: modelDownloaded(m.id), engine: m.engine }))
}

export function engineWeights(id: LocalEngineId): { id: string; label: string; downloaded: boolean }[] {
  return modelStates()
    .filter((m) => m.engine === id)
    .map(({ id: mid, label, downloaded }) => ({ id: mid, label, downloaded }))
}

// ─── Sizes ───────────────────────────────────────────────────────────────────

function dirSize(p: string): number {
  let total = 0
  const stack = [p]
  while (stack.length) {
    const cur = stack.pop()!
    let st_
    try {
      st_ = lstatSync(cur)
    } catch {
      continue
    }
    if (st_.isSymbolicLink()) continue
    if (st_.isFile()) total += st_.size
    else if (st_.isDirectory()) {
      try {
        for (const f of readdirSync(cur)) stack.push(join(cur, f))
      } catch {
        /* unreadable */
      }
    }
  }
  return total
}

let sizesDirty = true
const weightBytes = new Map<LocalEngineId, number>()

function refreshSizes(): void {
  if (!sizesDirty) return
  sizesDirty = false
  for (const id of LOCAL_ENGINE_IDS) weightBytes.set(id, LOCAL_ENGINES[id].repos.reduce((n, r) => n + dirSize(hubDir(r)), 0))
}

export function markSizesDirty(): void {
  sizesDirty = true
}

/** Disk usage of a local engine: its packages + downloaded weights (the shared runtime is separate). */
export function engineDisk(id: LocalEngineId): { sizeBytes: number; path: string } {
  refreshSizes()
  const rec = readMarker()?.engines?.[id]
  const def = LOCAL_ENGINES[id]
  const main = def.repos.map(hubDir).find((p) => existsSync(p))
  return { sizeBytes: (rec?.pkgBytes ?? 0) + (weightBytes.get(id) ?? 0), path: main ?? engineDir() }
}

/** Shared runtime size: the env minus every engine's own packages. */
export function runtimeBytes(): number | undefined {
  const m = readMarker()
  if (!m?.envBytes) return undefined
  const pkgs = Object.values(m.engines ?? {}).reduce((n, e) => n + (e?.pkgBytes ?? 0), 0) + envExtras().reduce((n, x) => n + (x.bytes ?? 0), 0)
  return Math.max(0, m.envBytes - pkgs)
}

// ─── Connector / URL ─────────────────────────────────────────────────────────

export function localConnector(): VoiceConnector | undefined {
  const all = db('connectors').list().filter((c): c is VoiceConnector => c.category === 'voice' && c.kind === 'local-qwen')
  return all.find((c) => c.id === 'voice-local') ?? all[0]
}

export function engineUrl(c: VoiceConnector | undefined = localConnector()): string {
  return (c?.baseUrl || `http://127.0.0.1:${DEFAULT_PORT}`).replace(/\/+$/, '')
}

function portOf(url: string): number {
  try {
    const u = new URL(url)
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80))
  } catch {
    return DEFAULT_PORT
  }
}

export function isLocalUrl(url: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(url).hostname)
  } catch {
    return true
  }
}

/** Hugging Face token saved on the Pocket TTS connector (unlocks Kyutai's gated cloning weights). */
export function pocketToken(): string | undefined {
  const c = db('connectors')
    .list()
    .find((x): x is VoiceConnector => x.category === 'voice' && x.kind === 'local-pocket')
  return c ? getSecret(c.id)?.trim() || undefined : undefined
}

// ─── HTTP (node:http — no fetch timeouts; long generations are fine) ─────────

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

function rawRequest(url: string, method: 'GET' | 'POST', body?: unknown, timeoutMs = 0): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      u,
      { method, headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {} },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
        res.on('error', reject)
      }
    )
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

interface Health {
  ok: boolean
  device: string
  device_name?: string
  cuda_visible_devices?: string | null
  torch?: string
  loaded?: string[]
  state?: string
  detail?: string
  models?: Record<string, { downloaded: boolean }>
  engines?: Record<string, { available: boolean }>
  /** Most GPU memory each model reserved while it spoke alone (services/voice/needs.ts). */
  peaks?: Record<string, number>
}

async function health(url = engineUrl(), timeoutMs = 1500): Promise<Health | null> {
  try {
    const res = await rawRequest(`${url}/health`, 'GET', undefined, timeoutMs)
    if (res.status !== 200) return null
    const h = JSON.parse(res.body.toString('utf8')) as Health
    return h.ok ? h : null
  } catch {
    return null
  }
}

const shortGpu = shortGpuName

function applyHealth(h: Health, url: string): void {
  recordPeaks(h.peaks)
  if (h.device?.startsWith('cuda')) {
    const idx = h.cuda_visible_devices && /^\d+$/.test(h.cuda_visible_devices) ? `GPU ${h.cuda_visible_devices} · ` : ''
    st.device = `${idx}${shortGpu(h.device_name ?? 'CUDA')}`
  } else if (h.device) st.device = 'CPU'
  const remote = !isLocalUrl(url)
  remoteModels = remote && h.models ? Object.fromEntries(Object.entries(h.models).map(([k, v]) => [k, v.downloaded])) : null
  remoteEngines = remote && h.engines ? Object.fromEntries(Object.entries(h.engines).map(([k, v]) => [k, v.available])) : null
}

/** A remote voice server (another PC) reports which engines it has; local installs use the marker. */
export function engineUsable(id: LocalEngineId): boolean {
  if (!isLocalUrl(engineUrl())) return remoteEngines ? !!remoteEngines[id] : true
  return engineInstalled(id)
}

// ─── GPU choice ──────────────────────────────────────────────────────────────

let gpuCache: { at: number; list: DetectResult['gpus'] } | null = null

/** The cards models run on here (NVIDIA's, else the AMD ones ROCm runs). */
async function cards(): Promise<DetectResult['gpus']> {
  if (!gpuCache || Date.now() - gpuCache.at > 60_000) gpuCache = { at: Date.now(), list: await detectGpus() }
  return gpuCache.list
}

/** Which PyTorch build this PC's cards take: CUDA 12.8 with an NVIDIA GPU, AMD's ROCm build with a Radeon, else the processor's (override: STITCH_VOICE_TORCH=cpu|cu128|rocm). */
async function wantedTorch(): Promise<VoiceTorch> {
  wantedSeen = wantedVoiceTorch(await cards(), process.env.STITCH_VOICE_TORCH)
  return wantedSeen
}

let wantedSeen: VoiceTorch | undefined

/** The build the env has — or, before it's set up, would get by the last look at this PC's cards (CUDA's before any look). */
export function expectedTorch(): VoiceTorch {
  return torchVariant() ?? wantedSeen ?? 'cu128'
}

/**
 * The cards the voice engine can run on: the ones its PyTorch is for — NVIDIA's with the CUDA build, AMD's with the
 * ROCm build. With the processor's build on a PC with AMD cards (set up before Stitch ran voices on them) there are
 * none until the engine has moved over (`moveTorch`).
 */
async function gpuList(): Promise<DetectResult['gpus']> {
  const have = torchVariant()
  // AMD's build that couldn't run voice models on the card when it was checked: the processor, until a check passes.
  if (have === 'rocm' && readMarker()?.gpuOk === false) return []
  return voiceCards(await cards(), have ?? (await wantedTorch()))
}

/** An automated flow (services/flows) runs the engine on this GPU, or the CPU, while it lasts. */
let override: { owner: string; device: number | 'cpu' } | null = null

export function setVoiceDevice(owner: string, device: number | 'cpu'): void {
  override = { owner, device }
}

export function clearVoiceDevice(owner: string): void {
  if (override?.owner === owner) override = null
}

/** Where the engine runs now (or would start), for the flow planner. */
export async function voiceDeviceState(): Promise<{ running: boolean; gpu?: number; cpu: boolean; busy: boolean; planned?: number }> {
  const planned = (await plannedGpu())?.index
  const busy = inflight > 0 || st.busy === 'starting' || st.busy === 'loading-model' || st.busy === 'installing'
  return { running: st.running && !!child, gpu: child ? spawnedGpu : undefined, cpu: !!child && spawnedGpu === undefined, busy, planned }
}

async function plannedGpu(): Promise<{ index: number; name: string } | undefined> {
  const list = await gpuList()
  if (override?.device === 'cpu') return undefined
  const pinned = override ? list.find((x) => x.index === override!.device) : undefined
  if (pinned) return { index: pinned.index, name: pinned.name }
  const idx = voiceGpu(list.map((g) => g.index))
  const g = list.find((x) => x.index === idx)
  return g ? { index: g.index, name: g.name } : undefined
}

function gpuLabel(g: { index: number; name: string } | undefined): string {
  return g ? `GPU ${g.index} · ${shortGpu(g.name)}` : 'CPU'
}

function engineEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HF_HOME: hfHome(),
    HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    TOKENIZERS_PARALLELISM: 'false',
    CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
    NO_COLOR: '1'
  }
  for (const k of ['PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'HF_TOKEN']) delete env[k]
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  // AMD's PyTorch picks its card by ROCm's own variable — the same list (on an AMD PC the numbers are ROCm's).
  if (env.CUDA_VISIBLE_DEVICES !== undefined && extra.HIP_VISIBLE_DEVICES === undefined) env.HIP_VISIBLE_DEVICES = env.CUDA_VISIBLE_DEVICES
  return env
}

// ─── Install ─────────────────────────────────────────────────────────────────

export async function findUv(): Promise<string | undefined> {
  const exe = process.platform === 'win32' ? 'uv.exe' : 'uv'
  try {
    const { stdout } = await run(process.platform === 'win32' ? 'where' : 'which', ['uv'])
    const first = stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && existsSync(l))
    if (first) return first
  } catch {
    /* not on PATH */
  }
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const candidates = [
    ownUv(),
    join(home, '.local', 'bin', exe),
    join(home, '.cargo', 'bin', exe),
    join(local, 'uv', exe),
    join(local, 'Microsoft', 'WinGet', 'Links', exe),
    join(local, 'hermes', 'bin', exe)
  ]
  const sm = detectStabilityMatrix()
  if (sm) candidates.push(join(sm.dataDir, 'Assets', 'uv', exe))
  candidates.push('C:\\pinokio\\bin\\uv.exe', 'C:\\pinokio\\bin\\miniconda\\Scripts\\uv.exe', 'C:\\pinokio\\bin\\miniforge\\Scripts\\uv.exe')
  return candidates.find((p) => existsSync(p))
}

// A PC with no uv anywhere (a linked PC without Stability Matrix) gets Stitch's own copy: astral-sh/uv's
// release zip, pinned and checked against the SHA-256 GitHub publishes for it, in <userData>/bin/uv/<version>/.
const UV_VERSION = '0.12.21'
const UV_ZIPS: Partial<Record<string, { name: string; size: number; sha256: string }>> = {
  x64: { name: 'uv-x86_64-pc-windows-msvc.zip', size: 17_992_232, sha256: '5d223efa0bf00208c3853246af09420419dfbd352536aa6bb8163d6170e23890' },
  arm64: { name: 'uv-aarch64-pc-windows-msvc.zip', size: 19_274_675, sha256: '93ed53b94e9cec000cacdfd18ca67bc4cb2b6a5f5ec041edd7f2a3dae365ce79' }
}
const uvZip = (): { name: string; size: number; sha256: string } | undefined => (process.platform === 'win32' ? UV_ZIPS[process.arch] : undefined)

function ownUv(): string {
  return join(app.getPath('userData'), 'bin', 'uv', UV_VERSION, process.platform === 'win32' ? 'uv.exe' : 'uv')
}

/** This PC can install engines: it has uv, or Stitch can fetch its own. */
export async function uvAvailable(): Promise<boolean> {
  return !!(await findUv().catch(() => undefined)) || !!uvZip()
}

/** uv on this PC, downloaded first when there is none. */
function ensureUv(): Promise<string> {
  return fetchUv({
    log: logLine,
    progress: (p) => {
      if (st.activity) st.activity = { ...st.activity, ...(p === 0 ? { label: 'Downloading uv' } : {}), progress: p }
      changed()
    },
    canceled: () => installCanceled
  })
}

/** uv on this PC — Stitch's own pinned copy downloaded first when there is none (also for the built-in ComfyUI). */
export async function fetchUv(hooks: { log: (line: string) => void; progress?: (p: number | undefined) => void; canceled?: () => boolean }): Promise<string> {
  const found = await findUv()
  if (found) return found
  const zip = uvZip()
  if (!zip) throw new Error("Couldn't find uv. Install it (https://docs.astral.sh/uv/), then try again.")
  const exe = ownUv()
  const dir = dirname(exe)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, zip.name)
  const logLine = hooks.log
  logLine(`uv isn't installed on this PC — downloading uv ${UV_VERSION} (${Math.round(zip.size / 1e6)} MB) from github.com/astral-sh/uv`)
  hooks.progress?.(0)
  try {
    const res = await fetch(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${zip.name}`, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`Couldn't download uv (${res.status}) — check this PC's internet connection, or install uv yourself (https://docs.astral.sh/uv/)`)
    const hash = createHash('sha256')
    let got = 0
    let last = 0
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk)
        got += chunk.length
        if (Date.now() - last > 300) {
          last = Date.now()
          hooks.progress?.(Math.min(1, got / zip.size))
        }
        cb(hooks.canceled?.() ? new Error('Install canceled') : null, chunk)
      }
    })
    await pipeline(Readable.fromWeb(res.body as never), meter, createWriteStream(file))
    if (hash.digest('hex') !== zip.sha256) throw new Error('The uv download failed its checksum and was removed — try again')
    // Windows 10+ ships bsdtar, which reads zip files.
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    await run(existsSync(tar) ? tar : 'tar', ['-xf', file, '-C', dir], { windowsHide: true, timeout: 120_000 })
    if (!existsSync(exe)) throw new Error("The uv download didn't contain uv.exe")
  } catch (err) {
    rmSync(exe, { force: true })
    throw err
  } finally {
    rmSync(file, { force: true })
    hooks.progress?.(undefined)
  }
  logLine(`✓ uv ${UV_VERSION} is ready`)
  return exe
}

/** Run a command, streaming its output into the engine log. Resolves with stdout. */
function runLogged(cmd: string, args: string[], env: NodeJS.ProcessEnv, quiet = false): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!quiet) logLine(`$ ${basename(cmd)} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`)
    const proc = spawn(cmd, args, { cwd: engineDir(), env, windowsHide: true })
    installChild = proc
    let out = ''
    const tail: string[] = []
    const reader = makeLineReader()
    proc.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8')
      if (!quiet) reader(c)
    })
    proc.stderr?.on('data', (c: Buffer) => {
      for (const l of c.toString('utf8').split(/\r?\n/)) if (l.trim()) tail.push(l.trim())
      if (tail.length > 8) tail.splice(0, tail.length - 8)
      reader(c)
    })
    proc.on('error', (err) => reject(err))
    // 'close' (not 'exit'): stdout is fully drained, so captured output (pip list JSON) is complete.
    proc.on('close', (code) => {
      if (installChild === proc) installChild = null
      if (installCanceled) reject(new Error('Install canceled'))
      else if (code === 0) resolve(out)
      else {
        const hint = tail.filter((l) => /error|failed|not found|denied|No solution|unsatisf|because/i.test(l)).slice(-2).join(' · ')
        reject(new Error(`${basename(cmd)} exited with code ${code}${hint ? ` — ${hint}` : ''}`))
      }
    })
  })
}

const VERIFY_RUNTIME = [
  'import json, sys, torch',
  // AMD's build answers through torch.cuda too (ROCm's HIP); torch.version.hip names its runtime.
  'info = {"python": sys.version.split()[0], "torch": torch.__version__, "cuda": torch.version.cuda, "hip": getattr(torch.version, "hip", None), "cuda_available": torch.cuda.is_available()}',
  'n = torch.cuda.device_count() if info["cuda_available"] else 0',
  'info["arch"] = []',
  'try:',
  '    info["arch"] = list(torch.cuda.get_arch_list()) if n else []',
  'except Exception:',
  '    pass',
  'info["devices"] = [torch.cuda.get_device_name(i) for i in range(n)]',
  // AMD: ROCm's name for each chip — known from the driver before any tensor runs, so the right kernels can be added.
  'info["gcn"] = []',
  'try:',
  '    info["gcn"] = [str(getattr(torch.cuda.get_device_properties(i), "gcnArchName", "") or "") for i in range(n)]',
  'except Exception as e:',
  '    info["note"] = (type(e).__name__ + ": " + str(e))[:300]',
  'print("@@verify " + json.dumps(info))'
].join('\n')

/**
 * What voice models and the music tools run, on the card: convolutions, an LSTM, attention, an FFT and half precision.
 * A build can list a card it can't run these on (kernels missing for the chip, an old driver) — the engine then stays on
 * the processor. AMD's convolution library (MIOpen) is left out, as the voice server leaves it out.
 */
const VERIFY_GPU = [
  'import json, torch',
  'out = {"ok": False}',
  'try:',
  '    if getattr(torch.version, "hip", None):',
  '        torch.backends.cudnn.enabled = False',
  '    d = "cuda:0"',
  '    with torch.no_grad():',
  '        x = torch.randn(2, 16, 400, device=d)',
  '        y = torch.nn.Conv1d(16, 16, 5, padding=2).to(d)(x)',
  '        y = torch.nn.ConvTranspose1d(16, 16, 4, stride=2, padding=1).to(d)(y)',
  '        h, _ = torch.nn.LSTM(16, 16, batch_first=True, bidirectional=True).to(d)(y.transpose(1, 2))',
  '        a = torch.nn.functional.scaled_dot_product_attention(h[:, None], h[:, None], h[:, None])',
  '        s = torch.stft(torch.randn(4000, device=d), 512, window=torch.hann_window(512, device=d), return_complex=True).abs()',
  '        z = torch.nn.Linear(32, 32).to(d).half()(a[:, 0].half()).float()',
  '        out["ok"] = bool(torch.isfinite(a).all().item() and torch.isfinite(s).all().item() and torch.isfinite(z).all().item())',
  '    if not out["ok"]:',
  '        out["note"] = "the card returned numbers that are not finite"',
  'except Exception as e:',
  '    out["note"] = (type(e).__name__ + ": " + str(e))[:300]',
  'print("@@verify " + json.dumps(out))'
].join('\n')

/** Imports the engine, reports its version and the size of the distributions it added. argv: module dist extra-json added-json */
const VERIFY_ENGINE = [
  'import json, sys, importlib, importlib.metadata as md',
  'mod, dist, extra, added = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4])',
  'importlib.import_module(mod)',
  'for m in extra: importlib.import_module(m)',
  'def size(name):',
  '    try:',
  '        return sum((f.size or 0) for f in (md.distribution(name).files or []))',
  '    except Exception:',
  '        return 0',
  'print("@@verify " + json.dumps({"version": md.version(dist), "bytes": sum(size(n) for n in added)}))'
].join('\n')

/** Extra imports proving an engine is usable (e.g. Kokoro's spaCy model and espeak-ng). */
const VERIFY_EXTRA: Partial<Record<LocalEngineId, string[]>> = {
  kokoro: ['en_core_web_sm', 'espeakng_loader', 'misaki.en', 'misaki.zh'],
  pocket: ['pocket_tts.models.tts_model']
}

interface RuntimeInfo {
  python: string
  torch: string
  cuda: string | null
  hip?: string | null
  cuda_available: boolean
  arch: string[]
  devices: string[]
  /** AMD: ROCm's name for each card's chip ("gfx1151"). */
  gcn?: string[]
  note?: string
}

/** What a check says, as the marker keeps it. */
function runtimeFacts(info: RuntimeInfo): Pick<Marker, 'python' | 'torch' | 'cuda' | 'hip' | 'cuda_available' | 'arch' | 'devices'> {
  return { python: info.python, torch: info.torch, cuda: info.cuda, hip: info.hip ?? null, cuda_available: info.cuda_available, arch: info.gcn?.some(Boolean) ? info.gcn.filter(Boolean) : info.arch, devices: info.devices }
}

function parseVerify<T>(out: string): T {
  const line = out.split(/\r?\n/).find((l) => l.startsWith('@@verify '))
  if (!line) throw new Error('Could not verify the Python environment')
  return JSON.parse(line.slice(9)) as T
}

const normPkg = (n: string): string => n.toLowerCase().replace(/[-_.]+/g, '-')

/** Bytes on disk of some installed distributions. */
async function packagesBytes(names: string[]): Promise<number> {
  try {
    const code = [
      'import json, sys, importlib.metadata as md',
      't = 0',
      'for n in json.loads(sys.argv[1]):',
      '    try: t += sum((f.size or 0) for f in (md.distribution(n).files or []))',
      '    except Exception: pass',
      'print(t)'
    ].join('\n')
    const { stdout } = await run(venvPython(), ['-c', code, JSON.stringify(names)], { env: engineEnv(), windowsHide: true })
    return Number(stdout.trim()) || 0
  } catch {
    return 0
  }
}

/** Installed distributions (normalised names), or null when the listing can't be read. */
async function installedPackages(uv: string, env: NodeJS.ProcessEnv): Promise<Set<string> | null> {
  const out = await runLogged(uv, ['pip', 'list', '--python', venvPython(), '--format', 'json'], env, true)
  try {
    const list = JSON.parse(out.slice(out.indexOf('['))) as { name: string }[]
    return list.length ? new Set(list.map((p) => normPkg(p.name))) : null
  } catch {
    return null
  }
}

/** Runtime packages no engine may claim or remove (only removing the last engine deletes them, with the env). */
const PROTECTED = new Set(['torch', 'torchaudio', 'numpy', 'soundfile', 'huggingface-hub', 'pip', 'setuptools', 'wheel'])

function claimable(names: Iterable<string>, marker: Marker | null): string[] {
  const base = new Set(marker?.basePackages ?? [])
  return [...names].map(normPkg).filter((p) => !PROTECTED.has(p) && !base.has(p))
}

/** Bare distribution name of a requirement spec ("misaki[en,zh]>=0.9.4" → "misaki"). */
const specName = (spec: string): string => normPkg(spec.split(/[\s@<>=[;]/)[0])

const TORCH_STEP: Record<VoiceTorch, string> = {
  cu128: 'Installing PyTorch for CUDA 12.8 (≈3 GB, first time only)',
  rocm: 'Installing AMD’s PyTorch for ROCm (≈4 GB, first time only)',
  cpu: 'Installing PyTorch for the CPU (no GPU it runs on was found)'
}

/** The kernels AMD's PyTorch needs for this PC's cards, as a pip extra (`device-gfx1151`; every chip's when a card isn't known). */
async function amdExtras(): Promise<string> {
  const forced = process.env.STITCH_VOICE_ROCM_EXTRAS?.trim()
  if (forced) return forced
  return rocmExtras((await cards()).filter((g) => g.vendor === 'amd').flatMap((g) => (g.gfx ?? '').split('+')))
}

/** `uv pip install` arguments for a build: its packages and its index (AMD's torch carries the chips' kernels as an extra). */
function torchInstall(variant: VoiceTorch, extras?: string, pin?: string): string[] {
  const index = variant === 'cu128' ? TORCH_INDEX : variant === 'rocm' ? ROCM_INDEX : TORCH_CPU_INDEX
  const ex = variant === 'rocm' && extras ? `[${extras}]` : ''
  return [`torch${ex}${pin ? `==${pin}` : ''}`, 'torchaudio', '--index-url', index]
}

/**
 * AMD: the kernels in the env must be the ones for the chips PyTorch found — a card the name table read wrong, or one
 * it doesn't know, gets its own added (the driver names the chip before any tensor runs).
 */
async function fitKernels(uv: string, env: NodeJS.ProcessEnv, info: RuntimeInfo, extras: string | undefined): Promise<{ info: RuntimeInfo; extras?: string }> {
  const found = (info.gcn ?? []).map(gfxOf).filter((g): g is string => !!g)
  if (!found.length) return { info, extras }
  const need = rocmExtras(found)
  const have = new Set((extras ?? '').split(',').filter(Boolean))
  if (have.has('device-all') || need.split(',').every((e) => have.has(e))) return { info, extras }
  logLine(`This PC's GPU is ${[...new Set(found)].join(', ')} — adding its kernels`)
  await runLogged(uv, ['pip', 'install', '--python', venvPython(), ...torchInstall('rocm', need, info.torch)], env)
  return { info: parseVerify<RuntimeInfo>(await runLogged(venvPython(), ['-c', VERIFY_RUNTIME], env)), extras: need }
}

/** Runs what voice models need on the card the engine would use (`VERIFY_GPU`). */
async function gpuCheck(env: NodeJS.ProcessEnv): Promise<{ ok: boolean; note?: string }> {
  try {
    const list = voiceCards(await cards(), 'rocm').map((g) => g.index)
    const gpu = voiceGpu(list)
    return parseVerify<{ ok: boolean; note?: string }>(await runLogged(venvPython(), ['-c', VERIFY_GPU], gpu === undefined ? env : { ...env, CUDA_VISIBLE_DEVICES: String(gpu), HIP_VISIBLE_DEVICES: String(gpu) }))
  } catch (err) {
    return { ok: false, note: err instanceof Error ? err.message : String(err) }
  }
}

const gpuUnseen = (variant: VoiceTorch, note?: string): string =>
  variant === 'rocm'
    ? `Warning: PyTorch doesn’t run on your AMD GPU — voices run on the CPU (slow) until it does. Updating the AMD graphics driver (AMD Software: Adrenalin Edition) usually fixes this.${note ? ` (${note})` : ''}`
    : 'Warning: PyTorch sees no CUDA GPU — GPU engines will run on the CPU (slow).'

/** Pin torch so engine installs never swap the CUDA build for PyPI's CPU one. */
function writeConstraints(torch: string | undefined): void {
  const lines = torch ? [`torch==${torch}`] : []
  writeFileSync(constraintsFile(), lines.join('\n') + '\n')
}

let opChain: Promise<void> = Promise.resolve()
const opPending = new Map<string, Promise<void>>()

/** Serialise installs/removals; repeated calls for the same operation share one run. */
function queued(key: string, fn: () => Promise<void>): Promise<void> {
  const existing = opPending.get(key)
  if (existing) return existing
  const p = opChain.then(fn).finally(() => opPending.delete(key))
  opPending.set(key, p)
  opChain = p.catch(() => {})
  return p
}

/** Install (or repair) a local engine; the shared runtime is set up first when missing. */
export function installEngine(id: LocalEngineId = 'qwen3'): Promise<void> {
  if (!LOCAL_ENGINES[id]) return Promise.reject(new Error(`Unknown voice engine '${id}'`))
  return queued(`install:${id}`, () => doInstall(id))
}

async function stopForMaintenance(): Promise<void> {
  if (inflight > 0) throw new Error('Wait for the current voice generation to finish, then try again.')
  // A weights download would write into the folders about to change (or recreate a removed one): stop it first.
  const dl = downloadProc
  if (dl && dl.exitCode === null) {
    logLine('▸ Stopping a model download first')
    const gone = new Promise<void>((r) => dl.once('exit', () => r()))
    killTree(dl)
    await Promise.race([gone, sleep(8000)])
  }
  for (const fn of maintenance) await fn()
  if (child || st.running) await stopEngine()
  await waitForChildExit()
}

async function doInstall(id: LocalEngineId): Promise<void> {
  const def = LOCAL_ENGINES[id]
  await stopForMaintenance()
  installCanceled = false
  const hadRuntime = runtimeInstalled()
  // An env on another PyTorch than this PC's cards take (the processor's, on a PC with an AMD card) moves over first.
  const want = await wantedTorch()
  const moving = hadRuntime && moveDue(want, readMarker(), true)
  const stepNames = [...(hadRuntime ? ['Prepare', ...(moving ? ['PyTorch', 'Check'] : [])] : ['Find uv', 'Python 3.12', 'PyTorch']), def.name, 'Verify']
  st.busy = 'installing'
  st.installing = id
  st.error = undefined
  st.log = []
  let n = 0
  const step = (label: string): void => {
    n++
    st.activity = { label, step: n, steps: stepNames.length, stepNames, engine: id }
    logLine(`▸ ${label}`)
  }
  try {
    const dir = engineDir()
    mkdirSync(dir, { recursive: true })
    step(hadRuntime ? `Preparing to install ${def.name}` : 'Finding uv')
    const uv = await ensureUv()
    logLine(`Using ${uv}`)
    const env = engineEnv({ UV_PYTHON_INSTALL_DIR: pythonDir(), UV_NO_PROGRESS: '1' })
    const py = venvPython()
    let marker: Marker = readMarker() ?? { installedAt: Date.now(), engines: {} }

    if (!hadRuntime) marker = await installRuntime(uv, env, marker, step)
    else if (moving) marker = await switchTorch(uv, env, marker, want, step)
    writeConstraints(marker.torch)

    step(`Installing ${def.name}`)
    const before = await installedPackages(uv, env)
    await runLogged(uv, ['pip', 'install', '--python', py, '--constraint', constraintsFile(), ...def.packages], env)
    const after = await installedPackages(uv, env)
    // What this install added (removed with the engine later). If a listing can't be read, claim only the engine's own packages.
    const added = before && after ? [...after].filter((p) => !before.has(p)) : def.packages.map(specName)
    const prev = marker.engines?.[id]?.packages ?? []
    const packages = claimable(new Set([...prev, ...added]), marker)

    step(`Checking ${def.name}`)
    const v = parseVerify<{ version: string; bytes: number }>(
      await runLogged(py, ['-c', VERIFY_ENGINE, def.module, def.dist, JSON.stringify(VERIFY_EXTRA[id] ?? []), JSON.stringify(packages)], env)
    )
    logLine(`${def.name} ${v.version} · ${packages.length} package${packages.length === 1 ? '' : 's'} (${(v.bytes / MB).toFixed(0)} MB)`)
    syncServer()
    marker = readMarker() ?? marker
    marker.engines = { ...(marker.engines ?? {}), [id]: { version: v.version, installedAt: Date.now(), packages, pkgBytes: v.bytes } }
    marker.envBytes = dirSize(venvDir()) + dirSize(pythonDir())
    writeMarker(marker)
    sizesDirty = true
    logLine(`✓ ${def.name} is installed. ${id === 'pocket' ? 'Weights (≈230 MB per language) download' : 'Weights download'} on first use — or fetch them now.`)
  } catch (err) {
    st.error = err instanceof Error ? err.message : String(err)
    logLine(`✗ ${st.error}`)
    throw err
  } finally {
    installChild = null
    st.busy = 'idle'
    st.installing = undefined
    st.activity = undefined
    changed()
  }
}

/** Create the managed Python 3.12 env with PyTorch (the shared runtime) and record it in the marker. */
async function installRuntime(uv: string, env: NodeJS.ProcessEnv, marker: Marker, step: (label: string) => void): Promise<Marker> {
  const py = venvPython()
  step('Creating a Python 3.12 environment')
  let venvOk = false
  if (existsSync(py)) {
    try {
      const { stdout } = await run(py, ['-c', 'import sys; print(sys.version_info[:2] == (3, 12))'], { env, windowsHide: true })
      venvOk = stdout.trim() === 'True'
    } catch {
      venvOk = false
    }
  }
  if (venvOk) logLine('Reusing the existing environment')
  else {
    rmSync(venvDir(), { recursive: true, force: true })
    await runLogged(uv, ['venv', '--python', '3.12', '--python-preference', 'only-managed', '--no-project', venvDir()], env)
  }

  const variant = await wantedTorch()
  const extras = variant === 'rocm' ? await amdExtras() : undefined
  step(TORCH_STEP[variant])
  await runLogged(uv, ['pip', 'install', '--python', py, ...torchInstall(variant, extras)], env)
  // No global -U: upgrading everything would swap the CUDA torch for PyPI's CPU build.
  await runLogged(uv, ['pip', 'install', '--python', py, 'soundfile', 'numpy', 'huggingface_hub'], env)
  let info = parseVerify<RuntimeInfo>(await runLogged(py, ['-c', VERIFY_RUNTIME], env))
  if (variant !== 'cpu' && voiceTorchOf(info.torch) !== variant) {
    logLine(`PyTorch ${info.torch} isn’t the build this PC’s GPU takes — reinstalling ${voiceTorchLabel(variant)}`)
    await runLogged(uv, ['pip', 'install', '--python', py, '--reinstall-package', 'torch', '--reinstall-package', 'torchaudio', ...torchInstall(variant, extras)], env)
    info = parseVerify<RuntimeInfo>(await runLogged(py, ['-c', VERIFY_RUNTIME], env))
  }
  let kernels = extras
  if (variant === 'rocm') ({ info, extras: kernels } = await fitKernels(uv, env, info, extras))
  // AMD's build: the card has to run what voice models need, or the engine stays on the processor.
  const gpu = variant === 'rocm' ? (info.cuda_available ? await gpuCheck(env) : { ok: false, note: info.note }) : undefined
  marker = withRuntime(marker, info, variant, kernels, gpu)
  const base = await installedPackages(uv, env)
  marker = { ...marker, installedAt: marker.installedAt || Date.now(), engines: marker.engines ?? {}, basePackages: base ? [...base] : undefined }
  writeMarker(marker)
  gpuCache = null
  return marker
}

/** A check of the runtime into the marker, with what it says in the log. */
function withRuntime(marker: Marker, info: RuntimeInfo, variant: VoiceTorch, extras: string | undefined, gpu: { ok: boolean; note?: string } | undefined): Marker {
  const facts = runtimeFacts(info)
  logLine(`Python ${info.python} · torch ${info.torch} · ${variant === 'rocm' ? `ROCm (HIP ${info.hip ?? '?'})` : `CUDA ${info.cuda ?? 'n/a'}`}`)
  if (info.devices.length) logLine(`GPUs: ${info.devices.join(', ')} · kernels ${(facts.arch ?? []).join(' ')}`)
  if (variant !== 'cpu' && (!info.devices.length || gpu?.ok === false)) logLine(gpuUnseen(variant, gpu?.note ?? info.note))
  const { extras: _was, gpuOk: _ok, gpuNote: _note, gpuCheckedAt: _at, moveFailed: _failed, ...rest } = marker
  return {
    ...rest,
    ...facts,
    torchVariant: variant,
    ...(variant === 'rocm' && extras ? { extras } : {}),
    ...(gpu ? { gpuOk: gpu.ok, gpuCheckedAt: Date.now(), ...(gpu.ok || !gpu.note ? {} : { gpuNote: gpu.note }) } : {})
  }
}

/** A failed move is tried again by itself after this long (AMD's index and its drivers move fast). */
const MOVE_RETRY_MS = 14 * 24 * 3600_000

/** The env's PyTorch isn't the build this PC's cards take, and moving it hasn't just failed. */
function moveDue(want: VoiceTorch, m: Marker | null, again = false): boolean {
  if (!m?.torch || !voiceTorchMoves(m.torchVariant ?? voiceTorchOf(m.torch), want)) return false
  return again || !(m.moveFailed?.to === want && Date.now() - m.moveFailed.at < MOVE_RETRY_MS)
}

/**
 * The env's PyTorch swapped for the build this PC's cards take — AMD's, on a PC that set its voices up when Stitch ran
 * them on the processor there. It goes in over the old one, must run what voice models need on the card (`VERIFY_GPU`)
 * and every installed engine must still import; when any of that fails the build before comes back and the try is
 * remembered (`moveFailed`).
 */
async function switchTorch(uv: string, env: NodeJS.ProcessEnv, marker: Marker, want: VoiceTorch, step: (label: string) => void): Promise<Marker> {
  const py = venvPython()
  const was = { torch: marker.torch!, variant: marker.torchVariant ?? voiceTorchOf(marker.torch) ?? 'cpu' }
  const before = await installedPackages(uv, env)
  const extras = want === 'rocm' ? await amdExtras() : undefined
  step(`Moving voices to your GPU — ${TORCH_STEP[want].replace(/^Installing /, '')}`)
  try {
    await runLogged(uv, ['pip', 'install', '--python', py, '--reinstall-package', 'torch', '--reinstall-package', 'torchaudio', ...torchInstall(want, extras)], env)
    let info = parseVerify<RuntimeInfo>(await runLogged(py, ['-c', VERIFY_RUNTIME], env))
    if (voiceTorchOf(info.torch) !== want) throw new Error(`PyTorch stayed ${info.torch}`)
    let kernels = extras
    if (want === 'rocm') ({ info, extras: kernels } = await fitKernels(uv, env, info, extras))
    const gpu = info.cuda_available ? await gpuCheck(env) : { ok: false, note: info.note }
    if (!gpu.ok) throw new Error(`PyTorch doesn’t run on the GPU${gpu.note ? ` (${gpu.note})` : ''}`)
    step('Checking the installed voice engines on it')
    for (const id of LOCAL_ENGINE_IDS) {
      if (!marker.engines?.[id]) continue
      const def = LOCAL_ENGINES[id]
      await runLogged(py, ['-c', VERIFY_ENGINE, def.module, def.dist, JSON.stringify(VERIFY_EXTRA[id] ?? []), '[]'], env)
    }
    const after = await installedPackages(uv, env)
    const added = before && after ? [...after].filter((p) => !before.has(p)) : []
    const next: Marker = { ...withRuntime(marker, info, want, kernels, gpu), basePackages: [...new Set([...(marker.basePackages ?? []), ...added])], envBytes: dirSize(venvDir()) + dirSize(pythonDir()) }
    writeMarker(next)
    writeConstraints(next.torch)
    gpuCache = null
    sizesDirty = true
    logLine(`✓ Voices now run on ${info.devices[0] ?? 'the GPU'}`)
    return next
  } catch (err) {
    const note = installCanceled ? 'canceled' : err instanceof Error ? err.message : String(err)
    logLine(`✗ ${note} — putting PyTorch ${was.torch} back`)
    try {
      await runLogged(uv, ['pip', 'install', '--python', py, '--reinstall-package', 'torch', '--reinstall-package', 'torchaudio', ...torchInstall(was.variant, undefined, was.torch)], env)
      const after = await installedPackages(uv, env)
      const stray = before && after ? [...after].filter((p) => !before.has(p)) : []
      if (stray.length) await runLogged(uv, ['pip', 'uninstall', '--python', py, ...stray], env)
    } catch (back) {
      logLine(`✗ Couldn’t put it back (${back instanceof Error ? back.message : back}) — reinstall the voice engine if it doesn’t start.`)
    }
    const failed: Marker = installCanceled ? marker : { ...marker, moveFailed: { to: want, at: Date.now(), note: note.slice(0, 300) } }
    writeMarker(failed)
    writeConstraints(failed.torch)
    return failed
  }
}

/**
 * Voices on the card this PC has: an env on another PyTorch than its cards take moves over (`switchTorch`). By itself
 * a while after Stitch starts when the engine isn't running; `again` = also soon after a failed try.
 */
export function moveTorch(again = false): Promise<void> {
  return queued('torch-move', () => doMoveTorch(again))
}

async function doMoveTorch(again: boolean): Promise<void> {
  const marker = readMarker()
  if (!marker || !runtimeInstalled() || !isLocalUrl(engineUrl())) return
  const want = await wantedTorch()
  if (!moveDue(want, marker, again)) return
  await stopForMaintenance()
  installCanceled = false
  const stepNames = ['Prepare', 'PyTorch', 'Verify']
  st.busy = 'installing'
  st.error = undefined
  st.log = []
  let n = 0
  const step = (label: string): void => {
    n = Math.min(stepNames.length, n + 1)
    st.activity = { label, step: n, steps: stepNames.length, stepNames }
    logLine(`▸ ${label}`)
    changed()
  }
  try {
    step('Preparing to move voices to your GPU')
    const uv = await ensureUv()
    await switchTorch(uv, engineEnv({ UV_PYTHON_INSTALL_DIR: pythonDir(), UV_NO_PROGRESS: '1' }), marker, want, step)
  } catch (err) {
    logLine(`✗ ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    installChild = null
    st.busy = 'idle'
    st.activity = undefined
    changed()
  }
}

/** AMD's build that failed its check on the card (an old driver): looked at again now and then, so a fixed driver counts. */
async function recheckGpu(): Promise<void> {
  const m = readMarker()
  if (!m || torchVariant() !== 'rocm' || m.gpuOk !== false || Date.now() - (m.gpuCheckedAt ?? 0) < 3600_000 || st.busy !== 'idle') return
  const env = engineEnv()
  let info: RuntimeInfo
  try {
    info = parseVerify<RuntimeInfo>(await runLogged(venvPython(), ['-c', VERIFY_RUNTIME], env))
  } catch {
    return
  }
  const gpu = info.cuda_available ? await gpuCheck(env) : { ok: false, note: info.note }
  const now = readMarker()
  if (!now || now.torch !== m.torch) return
  const { gpuNote: _note, ...rest } = now
  writeMarker({ ...rest, gpuOk: gpu.ok, gpuCheckedAt: Date.now(), ...(gpu.ok || !gpu.note ? {} : { gpuNote: gpu.note }) })
  if (gpu.ok) {
    gpuCache = null
    logLine(`PyTorch runs on ${info.devices[0] ?? 'the GPU'} now — voices use it from the next start`)
    changed()
  }
}

// ─── Extra tools in the shared env (services/music: stem separation, audio → MIDI) ──

/** Another user of the env: its packages survive engine removals (and keep the env when the last engine goes). */
export interface EnvExtra {
  /** Distributions it added (normalised names). */
  packages: string[]
  /** Dependency specs reinstalled when removing an engine took a shared package away. */
  specs: string[]
  bytes?: number
}

const extraSources: (() => EnvExtra[])[] = []
const envExtras = (): EnvExtra[] => extraSources.flatMap((fn) => fn())

/** Add a user of the env (music tools, voice chat): its packages are kept through engine removals. */
export function setEnvExtras(fn: () => EnvExtra[]): void {
  extraSources.push(fn)
}

export interface ExtraInstall {
  /** "Stem separation" — shown in the engine log and activity. */
  label: string
  /** `uv pip install` specs with their dependencies (torch stays pinned). */
  specs: string[]
  /** Installed without dependencies (what they import is listed in `specs`). */
  noDeps?: string[]
  /** Modules imported to verify the install. */
  modules: string[]
  /** Distributions whose versions are reported back. */
  dists?: string[]
  onStep?: (label: string) => void
  signal?: AbortSignal
}

export interface ExtraInstallResult {
  /** Distributions this install added (claimable: never the runtime's own). */
  packages: string[]
  bytes: number
  versions: Record<string, string>
}

const VERIFY_EXTRA_PY = [
  'import json, sys, importlib, importlib.metadata as md',
  'mods, added, dists = json.loads(sys.argv[1]), json.loads(sys.argv[2]), json.loads(sys.argv[3])',
  'for m in mods: importlib.import_module(m)',
  'def size(name):',
  '    try:',
  '        return sum((f.size or 0) for f in (md.distribution(name).files or []))',
  '    except Exception:',
  '        return 0',
  'vers = {}',
  'for d in dists:',
  '    try: vers[d] = md.version(d)',
  '    except Exception: pass',
  'print("@@verify " + json.dumps({"bytes": sum(size(n) for n in added), "versions": vers}))'
].join('\n')

/** Install extra packages into the shared env — the runtime first when it's missing — serialised with engine installs. */
export async function installEnvExtra(key: string, o: ExtraInstall): Promise<ExtraInstallResult> {
  let out: ExtraInstallResult | undefined
  await queued(`extra:${key}`, async () => {
    out = await doInstallExtra(o)
  })
  if (!out) throw new Error(`${o.label} is already being installed`)
  return out
}

async function doInstallExtra(o: ExtraInstall): Promise<ExtraInstallResult> {
  if (o.signal?.aborted) throw new Error('Install canceled')
  await stopForMaintenance()
  installCanceled = false
  const abort = (): void => {
    installCanceled = true
    if (installChild) killTree(installChild)
  }
  o.signal?.addEventListener('abort', abort)
  const hadRuntime = runtimeInstalled()
  const want = await wantedTorch()
  const moving = hadRuntime && moveDue(want, readMarker())
  const stepNames = [...(hadRuntime ? ['Prepare', ...(moving ? ['PyTorch', 'Check'] : [])] : ['Find uv', 'Python 3.12', 'PyTorch']), o.label, 'Verify']
  st.busy = 'installing'
  st.error = undefined
  let n = 0
  const step = (label: string): void => {
    n++
    st.activity = { label, step: n, steps: stepNames.length, stepNames }
    logLine(`▸ ${label}`)
    o.onStep?.(label)
    changed()
  }
  try {
    mkdirSync(engineDir(), { recursive: true })
    step(hadRuntime ? `Preparing to install ${o.label}` : 'Finding uv')
    const uv = await ensureUv()
    const env = engineEnv({ UV_PYTHON_INSTALL_DIR: pythonDir(), UV_NO_PROGRESS: '1' })
    const py = venvPython()
    let marker: Marker = readMarker() ?? { installedAt: Date.now(), engines: {} }
    if (!hadRuntime) marker = await installRuntime(uv, env, marker, step)
    else if (moving) marker = await switchTorch(uv, env, marker, want, step)
    writeConstraints(marker.torch)

    step(`Installing ${o.label}`)
    const before = await installedPackages(uv, env)
    if (o.specs.length) await runLogged(uv, ['pip', 'install', '--python', py, '--constraint', constraintsFile(), ...o.specs], env)
    if (o.noDeps?.length) await runLogged(uv, ['pip', 'install', '--python', py, '--constraint', constraintsFile(), '--no-deps', ...o.noDeps], env)
    const after = await installedPackages(uv, env)
    const own = [...o.specs, ...(o.noDeps ?? [])].map(specName)
    const added = before && after ? [...after].filter((p) => !before.has(p)) : own
    // Its own direct packages count too when an earlier, failed attempt already put them in.
    const packages = claimable(new Set([...added, ...own.filter((p) => after?.has(p))]), marker)

    step(`Checking ${o.label}`)
    const v = parseVerify<{ bytes: number; versions: Record<string, string> }>(
      await runLogged(py, ['-c', VERIFY_EXTRA_PY, JSON.stringify(o.modules), JSON.stringify(packages), JSON.stringify(o.dists ?? [])], env)
    )
    marker = readMarker() ?? marker
    writeMarker({ ...marker, envBytes: dirSize(venvDir()) + dirSize(pythonDir()) })
    logLine(`✓ ${o.label} is installed (${packages.length} package${packages.length === 1 ? '' : 's'}, ${(v.bytes / MB).toFixed(0)} MB)`)
    return { packages, bytes: v.bytes, versions: v.versions }
  } catch (err) {
    const msg = installCanceled ? 'Install canceled' : err instanceof Error ? err.message : String(err)
    st.error = msg
    logLine(`✗ ${msg}`)
    throw new Error(msg)
  } finally {
    o.signal?.removeEventListener('abort', abort)
    installChild = null
    st.busy = 'idle'
    st.activity = undefined
    changed()
  }
}

/** The shared env's Python and the environment its processes run with (music tools spawn their own jobs). */
export function envPython(): string {
  return venvPython()
}

export function envProcessEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return engineEnv(extra)
}

/** Delete a local engine's Stitch-managed files: its packages (unless another engine needs them) and its weights. */
export function removeEngine(id: LocalEngineId): Promise<void> {
  if (!LOCAL_ENGINES[id]) return Promise.reject(new Error(`Unknown voice engine '${id}'`))
  return queued(`remove:${id}`, () => doRemove(id))
}

async function doRemove(id: LocalEngineId): Promise<void> {
  const def = LOCAL_ENGINES[id]
  await stopForMaintenance()
  installCanceled = false
  st.busy = 'installing'
  st.installing = id
  st.error = undefined
  st.activity = { label: `Removing ${def.name}`, engine: id }
  logLine(`▸ Removing ${def.name}`)
  changed()
  try {
    const marker = readMarker()
    const others = LOCAL_ENGINE_IDS.filter((e) => e !== id && marker?.engines?.[e])
    const extras = envExtras()
    if (!others.length && !extras.length) {
      // Last local engine: nothing else uses the runtime, so remove the whole managed env.
      logLine('No other local voice engine is installed — removing the shared Python runtime too')
      await rmWithRetry(engineDir())
      markerCache = null
    } else {
      const rec = marker?.engines?.[id]
      const keep = new Set([...others.flatMap((e) => marker?.engines?.[e]?.packages ?? []), ...extras.flatMap((x) => x.packages)].map(normPkg))
      const drop = claimable(rec?.packages ?? def.packages.map(specName), marker).filter((p) => !keep.has(p))
      const uv = await findUv()
      const env = engineEnv({ UV_PYTHON_INSTALL_DIR: pythonDir(), UV_NO_PROGRESS: '1' })
      let restored: string[] = []
      if (uv && drop.length && existsSync(venvPython())) {
        await runLogged(uv, ['pip', 'uninstall', '--python', venvPython(), ...drop], env)
        // Put back anything the remaining engines still need (a no-op when nothing was shared).
        writeConstraints(marker?.torch)
        const before = await installedPackages(uv, env)
        const specs = [...others.flatMap((e) => LOCAL_ENGINES[e].packages), ...extras.flatMap((x) => x.specs)]
        if (specs.length) await runLogged(uv, ['pip', 'install', '--python', venvPython(), '--constraint', constraintsFile(), ...specs], env)
        const after = await installedPackages(uv, env)
        restored = before && after ? claimable([...after].filter((p) => !before.has(p)), marker) : []
      }
      for (const repo of def.repos) await rmWithRetry(hubDir(repo))
      const next = readMarker() ?? marker!
      const engines = { ...(next.engines ?? {}) }
      delete engines[id]
      // Shared packages that came back now belong to a remaining engine (removed with it later).
      const heir = engines[others[0]]
      if (heir && restored.length) engines[others[0]] = { ...heir, packages: [...new Set([...heir.packages, ...restored])], pkgBytes: (heir.pkgBytes ?? 0) + (await packagesBytes(restored)) }
      writeMarker({ ...next, engines, envBytes: dirSize(venvDir()) + dirSize(pythonDir()) })
    }
    sizesDirty = true
    logLine(`✓ ${def.name} removed`)
  } catch (err) {
    st.error = err instanceof Error ? err.message : String(err)
    logLine(`✗ ${st.error}`)
    throw err
  } finally {
    installChild = null
    st.busy = 'idle'
    st.installing = undefined
    st.activity = undefined
    changed()
  }
}

async function rmWithRetry(p: string): Promise<void> {
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
      return
    } catch (err) {
      if (i === 4) throw new Error(`Couldn't delete ${p} — a file is still in use (${err instanceof Error ? err.message : err})`)
      await sleep(800)
    }
  }
}

// ─── Process ─────────────────────────────────────────────────────────────────

function killTree(proc: ChildProcess, sync = false): void {
  if (proc.exitCode !== null || !proc.pid) return
  if (process.platform === 'win32') {
    const args = ['/pid', String(proc.pid), '/T', '/F']
    if (sync) {
      try {
        execFileSync('taskkill', args, { windowsHide: true, timeout: 4000, stdio: 'ignore' })
      } catch {
        /* already gone */
      }
    } else execFile('taskkill', args, { windowsHide: true }, () => {})
  } else proc.kill('SIGTERM')
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

let lastChild: ChildProcess | null = null

/** After a stop, wait until the server process has really exited (file locks on Windows). */
async function waitForChildExit(ms = 8000): Promise<void> {
  const proc = lastChild
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  await Promise.race([new Promise<void>((r) => proc.once('exit', () => r())), sleep(ms)])
  await sleep(300)
}

function startPolling(): void {
  if (pollTimer) return
  pollTimer = setInterval(async () => {
    if (!st.running) return
    const url = engineUrl()
    const h = await health(url, 4000)
    if (h) {
      applyHealth(h, url)
      changed()
    } else if (!child && inflight === 0) {
      // An attached/remote server went away.
      st.running = false
      st.busy = 'idle'
      logLine('Voice engine is no longer reachable')
      changed()
    }
  }, 5000)
}

export function startEngine(): Promise<void> {
  if (startPromise) return startPromise
  startPromise = doStart().finally(() => {
    startPromise = null
  })
  return startPromise
}

async function doStart(): Promise<void> {
  const url = engineUrl()
  st.port = portOf(url)
  if (child && st.running) return
  const existing = await health(url)
  if (existing) {
    // Already up — a previous session's server or a remote machine.
    st.running = true
    st.error = undefined
    applyHealth(existing, url)
    if (!child) logLine(`Connected to the voice engine at ${url}`)
    startPolling()
    changed()
    return
  }
  if (!isLocalUrl(url)) throw new Error(`The voice server at ${url} is not reachable`)
  if (st.busy === 'installing') throw new Error('A voice engine is still installing')
  if (!isInstalled()) throw new Error('No local voice engine is installed yet — install one in Generate → Voice (or Connectors → Stitch Voice).')
  await syncServerAsync()

  const gpu = await plannedGpu()
  st.busy = 'starting'
  st.error = undefined
  st.device = gpuLabel(gpu)
  st.activity = { label: `Starting on ${gpuLabel(gpu)}` }
  logLine(`▸ Starting Stitch Voice on ${gpuLabel(gpu)} (port ${st.port})`)
  changed()

  const env = engineEnv({ CUDA_VISIBLE_DEVICES: gpu ? String(gpu.index) : override?.device === 'cpu' ? '-1' : undefined })
  let proc: ChildProcess
  try {
    proc = spawn(venvPython(), [serverDest(), '--host', '127.0.0.1', '--port', String(st.port), '--idle-unload', '600'], {
      cwd: engineDir(),
      env,
      windowsHide: true
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    st.busy = 'idle'
    st.activity = undefined
    st.error = `Could not launch the voice engine (${msg}). The Python environment looks broken — try Reinstall.`
    logLine(`✗ ${st.error}`)
    changed()
    throw new Error(st.error)
  }
  child = proc
  lastChild = proc
  spawnedGpu = gpu?.index
  stopping = false
  // AMD's PyTorch that couldn't run on the card when it was checked (an old driver): looked at again, for the next start.
  if (!gpu && torchVariant() === 'rocm') setTimeout(() => void recheckGpu().catch(() => {}), 25_000).unref()
  const reader = makeLineReader()
  proc.stdout?.on('data', reader)
  proc.stderr?.on('data', reader)
  proc.on('error', (err) => {
    logLine(`✗ Could not launch the engine's Python: ${err.message}`)
    if (child !== proc) return
    // Spawn failures emit 'error' without 'exit' — release the start loop now.
    child = null
    st.running = false
    st.busy = 'idle'
    st.activity = undefined
    st.error = `Could not launch the voice engine (${err.message}). Try Reinstall.`
    changed()
  })
  proc.on('exit', (code) => {
    if (child !== proc) return
    child = null
    st.running = false
    if (st.busy !== 'installing') st.busy = 'idle'
    if (!st.installing) st.activity = undefined
    if (!stopping) {
      st.error = `The voice engine stopped unexpectedly (exit code ${code}). See the log for details.`
      logLine(`✗ Voice engine exited with code ${code}`)
    } else logLine('Voice engine stopped')
    changed()
  })

  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (child !== proc) {
      const last = st.log.slice(-3).join(' · ')
      throw new Error(`The voice engine failed to start. ${last}`)
    }
    const h = await health(`http://127.0.0.1:${st.port}`, 1200)
    if (h) {
      st.running = true
      st.busy = 'idle'
      st.activity = undefined
      applyHealth(h, url)
      startPolling()
      changed()
      return
    }
    await sleep(700)
  }
  killTree(proc)
  throw new Error('The voice engine did not start within 3 minutes')
}

export async function stopEngine(): Promise<void> {
  if (installChild) {
    installCanceled = true
    killTree(installChild)
  }
  const url = engineUrl()
  if (child) {
    stopping = true
    killTree(child)
  } else if (st.running && isLocalUrl(url)) {
    try {
      await rawRequest(`${url}/shutdown`, 'POST', {}, 3000)
    } catch {
      /* gone */
    }
  }
  st.running = false
  if (st.busy !== 'installing') {
    st.busy = 'idle'
    st.activity = undefined
  }
  changed()
}

/** Kill everything synchronously on app quit. */
export function shutdownEngine(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = null
  if (installChild) {
    installCanceled = true
    killTree(installChild, true)
  }
  if (child) {
    stopping = true
    killTree(child, true)
    child = null
  }
}

/** Start lazily; restart if the voice GPU assignment changed since launch. */
export async function ensureEngine(): Promise<void> {
  if (child && st.running && inflight === 0) {
    const gpu = await plannedGpu()
    if (gpu?.index !== spawnedGpu) {
      logLine(`Voice GPU changed to ${gpuLabel(gpu)} — restarting the engine`)
      await stopEngine()
      await sleep(600)
    }
  }
  if (!st.running) await startEngine()
}

// ─── Model downloads ─────────────────────────────────────────────────────────

/** Fetch a model's weights from Hugging Face into this PC's voice-engine folder (`hfToken`: a linked main's, for Pocket TTS). */
export function downloadModel(id: string, hfToken?: string): Promise<void> {
  const next = downloadChain.then(() => doDownload(id, hfToken))
  downloadChain = next.catch(() => {})
  return next
}

async function doDownload(id: string, hfToken?: string): Promise<void> {
  const model = ALL_MODELS.find((m) => m.id === id)
  if (!model) throw new Error(`Unknown voice model '${id}'`)
  if (modelDownloaded(id)) return
  const token = model.engine === 'pocket' ? (hfToken ?? pocketToken()) : undefined
  const url = engineUrl()
  if (!isLocalUrl(url)) {
    await engineJson('/download', { model: id, hf_token: token })
    return
  }
  if (!engineInstalled(model.engine)) throw new Error(`Install ${LOCAL_ENGINES[model.engine].name} first`)
  // An install or removal is changing the engine's folders: no download until it's done.
  if ([...opPending.keys()].some((k) => k.startsWith('install:') || k.startsWith('remove:'))) throw new Error('The voice engine is being installed or removed — download the model once that is done.')
  await syncServerAsync()
  const prevBusy = st.busy
  if (prevBusy === 'idle') st.busy = 'loading-model'
  st.activity = { label: `Downloading ${model.label}`, model: id, progress: 0, engine: model.engine }
  logLine(`▸ Downloading ${model.label} (${model.repo})`)
  changed()
  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(venvPython(), [serverDest(), '--download', id], { cwd: engineDir(), env: engineEnv({ HF_TOKEN: token }), windowsHide: true })
      downloadProc = proc
      const reader = makeLineReader()
      proc.stdout?.on('data', reader)
      proc.stderr?.on('data', reader)
      proc.on('error', reject)
      proc.on('exit', (code) => {
        if (downloadProc === proc) downloadProc = null
        if (code === 0) resolve()
        else reject(new Error(`Download of ${model.label} failed (exit code ${code}) — see the log`))
      })
    })
    logLine(`✓ ${model.label} is ready`)
    if (st.error?.startsWith(`Download of ${model.label}`)) st.error = undefined
  } catch (err) {
    st.error = err instanceof Error ? err.message : String(err)
    throw err
  } finally {
    if (st.busy === 'loading-model' && prevBusy === 'idle') st.busy = inflight > 0 ? 'generating' : 'idle'
    if (st.activity?.model === id) st.activity = undefined
    sizesDirty = true
    changed()
  }
}

// ─── Requests ────────────────────────────────────────────────────────────────

function errorFrom(res: RawResponse): string {
  try {
    const j = JSON.parse(res.body.toString('utf8')) as { error?: string }
    if (j.error) return j.error
  } catch {
    /* not json */
  }
  return `Voice engine error (HTTP ${res.status})`
}

async function engineJson(path: string, body: unknown): Promise<unknown> {
  await ensureEngine()
  const res = await rawRequest(`${engineUrl()}${path}`, 'POST', body)
  if (res.status !== 200) throw new Error(errorFrom(res))
  return JSON.parse(res.body.toString('utf8'))
}

/** Throw a friendly error when a local engine isn't installed yet. */
export function requireEngine(id: LocalEngineId): void {
  if (engineUsable(id)) return
  const name = LOCAL_ENGINES[id].name
  if (st.installing === id) throw new Error(`${name} is still installing — try again in a moment.`)
  throw new Error(`${name} is not installed yet — install it in Generate → Voice.`)
}

/** POST to the engine and return audio bytes plus X-Stitch-* info headers. */
export async function engineAudio(
  path: string,
  body: Record<string, unknown>,
  needs?: string,
  engine: LocalEngineId = 'qwen3'
): Promise<{ bytes: Uint8Array; info: Record<string, string> }> {
  // Voice pinned to a GPU of a linked PC (Settings → GPUs): the request goes there.
  const routed = router ? await router.route(engine, needs) : null
  let note = routed && 'note' in routed ? routed.note : undefined
  if (routed && 'audio' in routed) {
    try {
      return await routed.audio(path, { engine, ...body })
    } catch (err) {
      // The linked PC dropped mid-request: this PC takes it when it has the engine (`local` = the note).
      const local = (err as { local?: string }).local
      if (!local) throw err
      note = local
    }
  }
  const out = await localAudio(path, body, needs, engine)
  if (note) out.info.note = [out.info.note, note].filter(Boolean).join(' ')
  return out
}

async function localAudio(path: string, body: Record<string, unknown>, needs: string | undefined, engine: LocalEngineId): Promise<{ bytes: Uint8Array; info: Record<string, string> }> {
  requireEngine(engine)
  await ensureEngine()
  if (needs && !modelDownloaded(needs)) await downloadModel(needs)
  inflight++
  if (st.busy === 'idle') st.busy = 'generating'
  changed()
  try {
    const res = await rawRequest(`${engineUrl()}${path}`, 'POST', { engine, ...body })
    if (res.status !== 200) throw new Error(errorFrom(res))
    const info: Record<string, string> = {}
    for (const [k, v] of Object.entries(res.headers)) {
      if (k.startsWith('x-stitch-') && typeof v === 'string') info[k.slice(9)] = v
    }
    return { bytes: new Uint8Array(res.body), info }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/ECONNREFUSED|ECONNRESET|socket hang up/i.test(msg)) throw new Error('Lost connection to the voice engine — it may have crashed. Check the engine log.')
    throw err
  } finally {
    inflight--
    if (inflight <= 0 && st.busy === 'generating') st.busy = 'idle'
    sizesDirty = true
    changed()
  }
}

/** Reference clip for cloning: WAV path on disk (converted with ffmpeg when needed), or base64 for remote engines. */
export async function refAudio(asset: Asset): Promise<Record<string, string>> {
  let path = asset.path
  if (!existsSync(path)) throw new Error(`Voice sample file is missing: ${path}`)
  const ext = extname(path).toLowerCase()
  if (ext !== '.wav' && ext !== '.flac') {
    const ff = await detectFfmpeg()
    if (ff) {
      const out = join(engineDir(), 'cache', `ref-${asset.id}.wav`)
      if (!existsSync(out) || statSync(out).mtimeMs < statSync(path).mtimeMs) {
        mkdirSync(join(engineDir(), 'cache'), { recursive: true })
        await run(ff, ['-y', '-v', 'error', '-i', path, '-ac', '1', '-ar', '24000', out], { windowsHide: true })
      }
      path = out
    }
  }
  if (isLocalUrl(engineUrl())) return { ref_audio: path }
  return { ref_audio_b64: readFileSync(path).toString('base64'), ref_audio_ext: extname(path) }
}

export async function engineSummary(id: LocalEngineId = 'qwen3'): Promise<{ ok: boolean; message: string }> {
  const remote = router ? await router.summary(id).catch(() => null) : null
  if (remote) return remote
  const url = engineUrl()
  const name = LOCAL_ENGINES[id].name
  const h = await health(url)
  if (h) {
    applyHealth(h, url)
    if (h.engines && h.engines[id] && !h.engines[id].available) return { ok: false, message: `${name} is not installed on the voice server at ${url}` }
    return { ok: true, message: `Running on ${id === 'pocket' ? 'CPU' : (st.device ?? h.device)}${h.loaded?.length ? ` · ${h.loaded.length} model(s) loaded` : ''}` }
  }
  if (!isLocalUrl(url)) return { ok: false, message: `No voice server answering at ${url}` }
  if (!engineInstalled(id)) return { ok: false, message: `${name} is not installed yet — install it in Generate → Voice` }
  const gpu = await plannedGpu()
  return { ok: true, message: `Installed · starts on first use on ${id === 'pocket' ? 'the CPU' : gpuLabel(gpu)}` }
}

/** Start / stop / fetch weights for the voice engine in use: a linked PC's when voice is pinned there. */
export async function startVoice(): Promise<void> {
  if (router && (await router.start())) return
  await startEngine()
}

export async function stopVoice(): Promise<void> {
  if (router) await router.stop().catch(() => false)
  await stopEngine()
}

export async function downloadVoiceModel(id: string): Promise<void> {
  if (router && (await router.download(id))) return
  await downloadModel(id)
}

/** Seed the status (port, planned GPU) so the card has something to show before the first start. */
export function initEngine(): void {
  st.port = portOf(engineUrl())
  // The device label asks nvidia-smi: not while the window is coming up.
  setTimeout(() => {
    void plannedGpu()
      .then((g) => {
        if (!st.running && !st.device) st.device = gpuLabel(g)
        changed()
      })
      .catch(() => {})
  }, 8000).unref()
  if (process.env.STITCH_VOICE_NO_MOVE !== '1') setTimeout(() => void autoMove(), 150_000).unref()
}

/**
 * A voice env on the processor's PyTorch on a PC whose AMD card runs voices (every such PC set up before Stitch ran
 * them there): moved over by itself while nothing uses the env — the engine isn't up, nothing installs, no music tool
 * runs, no linked PC is being served. Otherwise it looks again later; the next engine install moves it too.
 */
async function autoMove(tries = 0): Promise<void> {
  try {
    if (!runtimeInstalled() || !isLocalUrl(engineUrl()) || !moveDue(await wantedTorch(), readMarker())) return
    const busy = !!child || st.running || st.busy !== 'idle' || inflight > 0 || (downloadProc && downloadProc.exitCode === null) || !!lentProvider?.()?.length || [...envUsers].some((fn) => fn())
    if (busy || !(await isOnline())) {
      if (tries < 48) setTimeout(() => void autoMove(tries + 1), 15 * 60_000).unref()
      return
    }
    await moveTorch()
  } catch (err) {
    console.warn('[voice] moving the engine to the GPU:', err instanceof Error ? err.message : err)
  }
}
