// Stem separation, audio → MIDI and singing voice conversion (`music:stems`, `music:midi`, `music:applyVoice`,
// `music:tool*`). They run in the Stitch voice engine's managed Python env (services/voice/engine.ts), installed
// as optional packages next to the TTS engines (`installEnvExtra`: torch stays pinned; audio-separator /
// basic-pitch go in without their declared deps, which would pull torchvision, onnx nightlies or TensorFlow).
// Stems and MIDI install on first use; the voice tool (Seed-VC, `voice.ts`) only when asked. Each job is its own
// `music_tools.py` process with `@@music {json}` progress lines, one at a time, on the voice engine's GPU (or the
// CPU); separation weights are cached in `<voice-engine>/music-models`.
import { app } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { MusicToolRun, MusicToolsStatus, Song, SongStem, StemOptions } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { VOICE_RUNTIME_BYTES } from '@shared/voice-torch'
import { emit } from '../../ipc'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { newAssetPath, registerAsset } from '../assets'
import { addEnvUser, engineDir, envProcessEnv, envPython, expectedTorch, installEnvExtra, runtimeInstalled, setEnvExtras, torchVariant, voiceDeviceState } from '../voice/engine'
import { ffmpeg, needFfmpeg } from './ffmpeg'

export type ToolId = 'stems' | 'midi' | 'voice'

const MB = 1024 * 1024

interface ToolDef {
  label: string
  /** With dependencies (torch stays pinned by the env's constraints). */
  specs: string[]
  /** Without dependencies: their real imports are covered by `specs`. */
  noDeps: string[]
  modules: string[]
  dists: string[]
  /** Package download on a machine that already has the voice engine's usual packages (librosa, onnxruntime…). */
  pkgBytes: number
  /** …and on a bare runtime (librosa + numba/llvmlite, scipy, scikit-learn, onnxruntime come too). */
  pkgBytesBare: number
}

export const TOOLS: Record<ToolId, ToolDef> = {
  stems: {
    label: 'Stem separation',
    specs: [
      'numpy',
      'librosa>=0.10',
      'soundfile>=0.12',
      'scipy>=1.13,<2',
      'onnxruntime>=1.17',
      'einops>=0.7',
      'julius>=0.2',
      'ml_collections',
      'pyyaml',
      'requests>=2',
      'tqdm',
      'six>=1.16',
      'packaging',
      'pydub>=0.25',
      // librosa 1.0 dropped it; audio-separator's spec_utils still imports it.
      'audioread',
      'beartype>=0.18.5,<0.19',
      'rotary-embedding-torch>=0.6.1,<0.7',
      'diffq-fixed>=0.2; sys_platform == "win32"',
      'diffq>=0.2; sys_platform != "win32"'
    ],
    noDeps: ['audio-separator==0.47.0'],
    modules: ['audio_separator.separator', 'audio_separator.separator.architectures.mdxc_separator', 'audio_separator.separator.architectures.demucs_separator'],
    dists: ['audio-separator', 'librosa', 'onnxruntime'],
    pkgBytes: 6 * MB,
    pkgBytesBare: 120 * MB
  },
  midi: {
    label: 'Audio to MIDI',
    specs: ['numpy', 'librosa>=0.8', 'onnxruntime>=1.17', 'pretty_midi>=0.2.9', 'mir_eval>=0.6', 'resampy>=0.2.2,<0.4.3', 'scipy>=1.4.1', 'scikit-learn', 'typing_extensions'],
    noDeps: ['basic-pitch==0.4.0'],
    modules: ['basic_pitch.inference'],
    dists: ['basic-pitch', 'pretty-midi'],
    pkgBytes: 10 * MB,
    pkgBytesBare: 120 * MB
  },
  voice: {
    label: 'Singing voice conversion',
    // What Seed-VC's inference imports (its own code and weights come in voice.ts). transformers stays on 4.x:
    // Seed-VC calls Whisper internals, and Qwen3-TTS pins 4.57.
    specs: ['numpy', 'librosa>=0.10', 'soundfile>=0.12', 'scipy', 'huggingface_hub', 'transformers>=4.46.3,<5', 'safetensors', 'munch', 'matplotlib', 'pyyaml', 'einops', 'tqdm'],
    noDeps: [],
    modules: ['transformers', 'munch', 'matplotlib', 'librosa', 'yaml'],
    dists: ['transformers', 'munch'],
    pkgBytes: 40 * MB,
    pkgBytesBare: 170 * MB
  }
}

/** Separation weights per split (audio-separator file names + sizes), downloaded on first use of that split. */
const WEIGHTS: { file: string; bytes: number; splits: StemOptions['split'][] }[] = [
  { file: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt', bytes: 610 * MB, splits: [2, 4, 6, 'full'] },
  { file: 'f7e0c4bc-ba3fe64a.th', bytes: 80 * MB, splits: [4] },
  { file: 'd12395a8-e57c48e6.th', bytes: 80 * MB, splits: [4] },
  { file: '92cfc3b6-ef3bcb9c.th', bytes: 80 * MB, splits: [4] },
  { file: '04573f0d-f3cf25b2.th', bytes: 80 * MB, splits: [4] },
  { file: '5c90dfd2-34c22ccb.th', bytes: 52 * MB, splits: [6, 'full'] },
  { file: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt', bytes: 871 * MB, splits: ['full'] }
]


// ─── Paths & records ─────────────────────────────────────────────────────────

export const modelsDir = (): string => join(engineDir(), 'music-models')
export const workRoot = (): string => join(engineDir(), 'music-work')
const recordFile = (): string => join(engineDir(), 'music-tools.json')
const scriptDest = (): string => join(engineDir(), 'music_tools.py')

interface ToolRecord {
  version?: string
  installedAt: number
  /** Distributions this install added (kept when a voice engine is removed). */
  packages: string[]
  pkgBytes?: number
}

function readRecords(): Partial<Record<ToolId, ToolRecord>> {
  try {
    return JSON.parse(readFileSync(recordFile(), 'utf8')) as Partial<Record<ToolId, ToolRecord>>
  } catch {
    return {}
  }
}

function writeRecord(tool: ToolId, rec: ToolRecord): void {
  mkdirSync(engineDir(), { recursive: true })
  writeFileSync(recordFile(), JSON.stringify({ ...readRecords(), [tool]: rec }, null, 2))
}

export function toolInstalled(tool: ToolId): boolean {
  const h = hooks[tool]
  return runtimeInstalled() && !!readRecords()[tool] && (h?.ready?.() ?? true) && (h?.requires ?? []).every(toolInstalled)
}

/** Something a job or install step runs (a cancel kills it). */
export interface ProcHolder {
  proc?: ChildProcess
  canceled?: boolean
}

/** A tool's extras beyond its packages (voice.ts registers Seed-VC's). */
export interface ToolHooks {
  /** Tools installed first. */
  requires?: ToolId[]
  /** After the packages: source code, weights… */
  afterInstall?: (onStep: (label: string) => void, holder: ProcHolder) => Promise<void>
  /** Its files beyond the packages are in place. */
  ready?: () => boolean
  /** Download still to come beyond the packages (weights). */
  missingBytes?: () => number
  /** Runs its jobs (never installs: the voice tool is a big download the user asks for). */
  run?: (job: Job) => Promise<void>
}

const hooks: Partial<Record<ToolId, ToolHooks>> = {}

export function registerToolHooks(tool: ToolId, h: ToolHooks): void {
  hooks[tool] = h
}

function scriptSource(): string | undefined {
  const candidates = [
    join(process.resourcesPath ?? '', 'voice-server', 'music_tools.py'),
    join(app.getAppPath(), 'resources', 'voice-server', 'music_tools.py'),
    join(__dirname, '../../resources/voice-server/music_tools.py')
  ]
  return candidates.find((p) => existsSync(p))
}

/** Copy the bundled script next to the env (python can't read inside app.asar). */
function syncScript(): string {
  const src = scriptSource()
  const dest = scriptDest()
  if (!src) {
    if (existsSync(dest)) return dest
    throw new Error('The music tools script is missing from this build (resources/voice-server/music_tools.py)')
  }
  const code = readFileSync(src)
  if (!existsSync(dest) || !readFileSync(dest).equals(code)) {
    mkdirSync(engineDir(), { recursive: true })
    writeFileSync(dest, code)
  }
  return dest
}

// ─── Install ─────────────────────────────────────────────────────────────────

const installing = new Map<ToolId, { promise: Promise<void>; abort: AbortController; step?: string }>()

function extrasForEngine(): { packages: string[]; specs: string[]; bytes?: number }[] {
  const recs = readRecords()
  return (Object.keys(TOOLS) as ToolId[])
    .filter((t) => recs[t])
    .map((t) => ({ packages: recs[t]!.packages, specs: TOOLS[t].specs, bytes: recs[t]!.pkgBytes }))
}

export function installTool(tool: ToolId, onStep?: (label: string) => void): Promise<void> {
  const cur = installing.get(tool)
  if (cur) return cur.promise
  const abort = new AbortController()
  const entry: { promise: Promise<void>; abort: AbortController; step?: string } = { abort, promise: Promise.resolve() }
  const def = TOOLS[tool]
  const h = hooks[tool]
  const step = (label: string): void => {
    entry.step = label
    onStep?.(label)
  }
  const holder: ProcHolder = {}
  abort.signal.addEventListener('abort', () => {
    holder.canceled = true
    if (holder.proc) killTree(holder.proc)
  })
  entry.promise = (async () => {
    for (const dep of h?.requires ?? []) if (!toolInstalled(dep)) await installTool(dep, step)
    if (abort.signal.aborted) throw new Error('Install canceled')
    const r = await installEnvExtra(`music-${tool}`, { label: def.label, specs: def.specs, noDeps: def.noDeps, modules: def.modules, dists: def.dists, signal: abort.signal, onStep: step })
    syncScript()
    if (h?.afterInstall) await h.afterInstall(step, holder)
    if (abort.signal.aborted) throw new Error('Install canceled')
    writeRecord(tool, { version: r.versions[def.dists[0]], installedAt: Date.now(), packages: r.packages, pkgBytes: r.bytes })
  })().finally(() => installing.delete(tool))
  installing.set(tool, entry)
  return entry.promise
}

export async function installTools(tools: ToolId[]): Promise<void> {
  for (const t of tools) if (!toolInstalled(t)) await installTool(t)
}

// ─── Status ──────────────────────────────────────────────────────────────────

function weightsMissing(splits: StemOptions['split'][]): number {
  const dir = modelsDir()
  return WEIGHTS.filter((w) => w.splits.some((s) => splits.includes(s)) && !existsSync(join(dir, w.file))).reduce((n, w) => n + w.bytes, 0)
}

export function toolsStatus(): MusicToolsStatus {
  const runtime = runtimeInstalled()
  const recs = readRecords()
  const state = (t: ToolId): 'missing' | 'installing' | 'ready' => (installing.has(t) ? 'installing' : toolInstalled(t) ? 'ready' : 'missing')
  const runtimeCost = runtime ? 0 : VOICE_RUNTIME_BYTES[expectedTorch()]
  const pkg = (t: ToolId): number => (runtime && recs[t] ? 0 : runtime ? TOOLS[t].pkgBytes : TOOLS[t].pkgBytesBare)
  return {
    runtime: runtime ? 'ready' : 'missing',
    stems: state('stems'),
    midi: state('midi'),
    voice: state('voice'),
    // Everything a first "Get stems" of every split could fetch: runtime, packages and separation weights.
    stemsBytes: runtimeCost + pkg('stems') + weightsMissing([2, 4, 6, 'full']),
    midiBytes: runtimeCost + pkg('midi'),
    // The voice tool splits vocals first: the stems packages + vocal model, then Seed-VC's packages and weights.
    voiceBytes: runtimeCost + pkg('stems') + weightsMissing([2]) + pkg('voice') + (hooks.voice?.missingBytes?.() ?? 0)
  }
}

// ─── Runs ────────────────────────────────────────────────────────────────────

export interface Job extends ProcHolder {
  run: MusicToolRun
  opts: { split?: StemOptions['split']; voiceId?: ID; semitones?: number }
}

const runs = new Map<string, Job>()
const queue: Job[] = []
let active: Job | null = null
const emitTimers = new Map<string, NodeJS.Timeout>()

function publish(job: Job, now = false): void {
  const send = (): void => {
    emitTimers.delete(job.run.id)
    emit('music:tool', { ...job.run, stems: job.run.stems?.map((s) => ({ ...s })) })
  }
  const pending = emitTimers.get(job.run.id)
  if (now || job.run.state !== 'running') {
    if (pending) clearTimeout(pending)
    send()
  } else if (!pending) emitTimers.set(job.run.id, setTimeout(send, 200))
}

export function update(job: Job, patch: Partial<MusicToolRun>, now = false): void {
  Object.assign(job.run, patch)
  publish(job, now)
}

export function toolRuns(): MusicToolRun[] {
  return [...runs.values()].map((j) => j.run).sort((a, b) => b.startedAt - a.startedAt)
}

function trimRuns(): void {
  const done = [...runs.values()].filter((j) => j.run.finishedAt).sort((a, b) => (a.run.finishedAt ?? 0) - (b.run.finishedAt ?? 0))
  while (runs.size > 40 && done.length) runs.delete(done.shift()!.run.id)
}

export function startJob(tool: ToolId, assetId: ID, songId: ID | undefined, opts: Job['opts']): MusicToolRun {
  const asset = db('assets').get(assetId)
  if (!asset || !existsSync(asset.path)) throw new Error('That audio file is gone')
  if (asset.kind !== 'audio' && asset.kind !== 'video') throw new Error(`${asset.name} is not audio`)
  if (songId && !db('songs').get(songId)) throw new Error('That song is gone')
  const job: Job = {
    run: { id: nanoid(10), tool, assetId, ...(songId ? { songId } : {}), state: 'queued', progress: 0, startedAt: Date.now() },
    opts
  }
  runs.set(job.run.id, job)
  trimRuns()
  queue.push(job)
  update(job, { activity: active ? 'Waiting for the tool before it' : 'Starting' }, true)
  void pump()
  return { ...job.run }
}

export function startStems(assetId: ID, opts: StemOptions & { songId?: ID }): MusicToolRun {
  const split = ([2, 4, 6, 'full'] as const).find((s) => s === opts?.split) ?? 4
  return startJob('stems', assetId, opts?.songId, { split })
}

export function startMidi(assetId: ID, opts?: { songId?: ID }): MusicToolRun {
  return startJob('midi', assetId, opts?.songId, {})
}

export function cancelTool(id: string): void {
  const job = runs.get(id)
  if (!job || job.run.finishedAt) return
  job.canceled = true
  const qi = queue.indexOf(job)
  if (qi >= 0) {
    queue.splice(qi, 1)
    update(job, { state: 'canceled', activity: undefined, finishedAt: Date.now() }, true)
    return
  }
  if (job.run.state === 'installing') installing.get(job.run.tool)?.abort.abort()
  if (job.proc) killTree(job.proc)
}

export function killTree(proc: ChildProcess): void {
  if (proc.exitCode !== null || !proc.pid) return
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {})
  else proc.kill('SIGTERM')
}

/** Kill running tool processes on quit. */
export function shutdownTools(): void {
  for (const j of runs.values()) {
    j.canceled = true
    if (j.proc) killTree(j.proc)
  }
  for (const i of installing.values()) i.abort.abort()
}

async function pump(): Promise<void> {
  if (active) return
  const job = queue.shift()
  if (!job) return
  active = job
  try {
    await runJob(job)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const canceled = job.canceled || /cancel/i.test(msg)
    if (!canceled) console.error(`[music] ${job.run.tool} failed:`, msg)
    update(job, { state: canceled ? 'canceled' : 'error', error: canceled ? undefined : msg, activity: undefined, finishedAt: Date.now() }, true)
  } finally {
    if (job.proc) job.proc = undefined
    active = null
    void pump()
  }
}

// ─── Running a job ───────────────────────────────────────────────────────────

export interface ToolLine {
  progress?: number
  activity?: string
  done?: boolean
  error?: string
  device?: string
  stems?: { label: string; path: string }[]
  midiPath?: string
  bpm?: number
  notes?: number
  /** voice: the converted vocals and the pitch shift used. */
  path?: string
  shift?: number
  sourceF0?: number | null
  targetF0?: number | null
  seconds?: number
}

/** GPU the voice engine runs on (the tools follow it), or undefined for the CPU. */
async function toolGpu(): Promise<number | undefined> {
  if (torchVariant() === 'cpu') return undefined
  try {
    const s = await voiceDeviceState()
    if (s.running) return s.gpu
    return s.planned
  } catch {
    return undefined
  }
}

/** Windows native crashes (access violation, fail-fast, DLL init, stack overflow): seen once under heavy GPU/disk load. */
const CRASH_CODES = new Set([0xc0000005, 0xc0000409, 0xc0000142, 0xc00000fd])

/** Run a `music_tools.py` command; a native crash (not a Python error) is retried once. */
export async function runScript(job: ProcHolder, args: string[], env: NodeJS.ProcessEnv, onLine: (l: ToolLine) => void): Promise<ToolLine> {
  try {
    return await runScriptOnce(job, args, env, onLine)
  } catch (err) {
    if (!(err instanceof CrashError) || job.canceled) throw err
    console.warn(`[music] ${args[0]} crashed (${err.message}) — retrying once`)
    return runScriptOnce(job, args, env, onLine)
  }
}

class CrashError extends Error {}

function runScriptOnce(job: ProcHolder, args: string[], env: NodeJS.ProcessEnv, onLine: (l: ToolLine) => void): Promise<ToolLine> {
  return new Promise((resolve, reject) => {
    if (job.canceled) return reject(new Error('canceled'))
    const proc = spawn(envPython(), [syncScript(), ...args], { cwd: engineDir(), env, windowsHide: true })
    job.proc = proc
    let final: ToolLine | null = null
    let rest = ''
    const tail: string[] = []
    proc.stdout!.on('data', (c: Buffer) => {
      const parts = (rest + c.toString('utf8')).split(/\r?\n/)
      rest = parts.pop() ?? ''
      for (const line of parts) {
        if (!line.startsWith('@@music ')) continue
        try {
          const msg = JSON.parse(line.slice(8)) as ToolLine
          if (msg.done || msg.error) final = msg
          onLine(msg)
        } catch {
          /* partial */
        }
      }
    })
    proc.stderr!.on('data', (c: Buffer) => {
      for (const l of c.toString('utf8').split(/\r?\n/)) if (l.trim()) tail.push(l.trim())
      if (tail.length > 30) tail.splice(0, tail.length - 30)
    })
    proc.on('error', reject)
    proc.on('close', (code) => {
      job.proc = undefined
      if (job.canceled) return reject(new Error('canceled'))
      if (final?.error) {
        console.error('[music] tool log:\n' + tail.slice(-12).join('\n'))
        return reject(new Error(friendlyError(final.error)))
      }
      if (code === 0 && final?.done) return resolve(final)
      console.error('[music] tool log:\n' + tail.slice(-12).join('\n'))
      if (code !== null && CRASH_CODES.has(code >>> 0)) return reject(new CrashError(`The tool crashed (exit code 0x${(code >>> 0).toString(16)})`))
      reject(new Error(friendlyError(tail.filter((l) => /error|exception/i.test(l)).slice(-1)[0] ?? `The tool stopped (exit code ${code})`)))
    })
  })
}

function friendlyError(msg: string): string {
  if (/out of memory|CUDA error: out of memory|OutOfMemoryError/i.test(msg)) return 'The GPU ran out of memory — free some (Settings → GPUs) and try again.'
  if (/ConnectionError|Max retries|Failed to download|getaddrinfo|Temporary failure/i.test(msg)) return `Couldn't download a model — check the internet connection. (${msg.slice(0, 160)})`
  return msg.length > 400 ? `${msg.slice(0, 400)}…` : msg
}

/** Environment for a tool process: the voice engine's GPU (or none), Stitch's ffmpeg first on PATH. */
export async function toolEnv(ff: string): Promise<NodeJS.ProcessEnv> {
  const gpu = await toolGpu()
  const env = envProcessEnv({
    CUDA_VISIBLE_DEVICES: gpu === undefined ? '-1' : String(gpu),
    PATH: `${dirname(ff)}${delimiter}${process.env.PATH ?? process.env.Path ?? ''}`,
    AUDIO_SEPARATOR_MODEL_DIR: undefined,
    PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:True'
  })
  delete env.Path
  return env
}

/** A tool's progress lines mapped into [from, to] of the run's progress. */
export function progressInto(job: Job, from = 0, to = 1): (l: ToolLine) => void {
  return (l) => {
    const patch: Partial<MusicToolRun> = {}
    if (typeof l.progress === 'number') patch.progress = Math.max(job.run.progress ?? 0, from + (to - from) * Math.min(1, Math.max(0, l.progress)))
    if (l.activity) patch.activity = l.activity
    if (Object.keys(patch).length) update(job, patch)
  }
}

async function runJob(job: Job): Promise<void> {
  const tool = job.run.tool
  const custom = hooks[tool]?.run
  if (custom) return custom(job)
  if (!toolInstalled(tool)) {
    update(job, { state: 'installing', activity: `Installing ${TOOLS[tool].label.toLowerCase()}`, progress: undefined }, true)
    await installTool(tool, (label) => update(job, { activity: label }))
    if (job.canceled) throw new Error('canceled')
  }
  const asset = db('assets').get(job.run.assetId)
  if (!asset || !existsSync(asset.path)) throw new Error('That audio file is gone')
  const ff = await needFfmpeg()
  update(job, { state: 'running', progress: 0, activity: 'Preparing the audio' }, true)
  const work = join(workRoot(), job.run.id)
  mkdirSync(work, { recursive: true })
  try {
    // A clean 44.1 kHz stereo WAV in: every model reads it the same way, whatever the source was.
    const input = join(work, 'input.wav')
    await ffmpeg(ff, ['-i', asset.path, '-map', '0:a:0', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_f32le', input])
    if (job.canceled) throw new Error('canceled')
    const env = await toolEnv(ff)
    const onLine = progressInto(job)
    if (tool === 'stems') {
      mkdirSync(modelsDir(), { recursive: true })
      const split = String(job.opts.split ?? 4)
      const res = await runScript(job, ['stems', '--input', input, '--out', work, '--split', split, '--models', modelsDir()], env, onLine)
      await finishStems(job, asset, res.stems ?? [])
    } else {
      const song = job.run.songId ? db('songs').get(job.run.songId) : null
      const bpm = song?.bpm ?? (typeof song?.params?.bpm === 'number' ? (song.params.bpm as number) : undefined)
      const out = join(work, 'out.mid')
      const res = await runScript(job, ['midi', '--input', input, '--out', out, ...(bpm ? ['--bpm', String(bpm)] : [])], env, onLine)
      finishMidi(job, asset, res.midiPath ?? out)
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
  }
}

/** Move a finished file into the library (rename on the same drive, else copy). */
export function moveInto(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true })
  try {
    renameSync(src, dest)
  } catch {
    copyFileSync(src, dest)
    try {
      unlinkSync(src)
    } catch {
      /* work dir is removed anyway */
    }
  }
}

async function finishStems(job: Job, source: Asset, files: { label: string; path: string }[]): Promise<void> {
  if (!files.length) throw new Error('The separation wrote no stems')
  update(job, { activity: 'Adding the stems to your library', progress: 0.99 })
  const song = job.run.songId ? db('songs').get(job.run.songId) : null
  const baseName = song?.title || source.name
  const now = Date.now()
  const stems: SongStem[] = []
  for (const f of files) {
    if (!existsSync(f.path)) continue
    const stemSongId = song ? nanoid(12) : undefined
    const { id, path } = newAssetPath('audio', '.flac', `${baseName} ${f.label}`)
    moveInto(f.path, path)
    const asset = await registerAsset(id, path, 'audio', {
      name: `${baseName} (${f.label})`,
      source: 'edited',
      prompt: source.prompt,
      projectId: source.projectId,
      ...(stemSongId ? { origin: { type: 'music' as const, id: stemSongId } } : {}),
      params: { stemOf: source.id, stem: f.label, split: job.opts.split, ...(song ? { songId: song.id } : {}) }
    })
    if (song && stemSongId) {
      const doc: Song = {
        id: stemSongId,
        kind: 'stem',
        title: `${song.title} (${f.label})`,
        style: song.style,
        status: 'done',
        assetId: asset.id,
        coverAssetId: song.coverAssetId,
        duration: asset.duration ?? song.duration,
        model: song.model,
        op: 'stems',
        parentIds: [song.id],
        ...(song.workspaceId ? { workspaceId: song.workspaceId } : {}),
        ...(song.bpm ? { bpm: song.bpm } : {}),
        ...(song.key ? { key: song.key } : {}),
        instrumental: !/vocal/i.test(f.label),
        createdAt: now,
        updatedAt: now
      }
      db('songs').put(doc)
    }
    stems.push({ label: f.label, assetId: asset.id, ...(stemSongId ? { songId: stemSongId } : {}) })
  }
  if (song) {
    const fresh = db('songs').get(song.id)
    if (fresh) {
      // A new split replaces the song's stems; the old stem songs go to the trash (restorable from Library → Trash).
      for (const old of fresh.stems ?? []) {
        if (old.songId && !stems.some((s) => s.songId === old.songId)) {
          const doc = db('songs').get(old.songId)
          if (doc && !doc.trashedAt) db('songs').patch(old.songId, { trashedAt: now, updatedAt: now })
        }
      }
      db('songs').patch(song.id, { stems, updatedAt: Date.now() })
    }
  }
  update(job, { state: 'done', progress: 1, activity: undefined, stems, finishedAt: Date.now() }, true)
}

function finishMidi(job: Job, source: Asset, file: string): void {
  if (!existsSync(file)) throw new Error('The transcription wrote no MIDI file')
  const song = job.run.songId ? db('songs').get(job.run.songId) : null
  // MIDI isn't a library asset kind: it lives as a plain file under the library's midi/ folder.
  const dir = join(getSettings().libraryDir, 'midi')
  const name = (song?.title || source.name).replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').trim().slice(0, 60) || 'transcription'
  let dest = join(dir, `${name}.mid`)
  for (let i = 2; existsSync(dest); i++) dest = join(dir, `${name} (${i}).mid`)
  moveInto(file, dest)
  if (song) db('songs').patch(song.id, { midiPath: dest, updatedAt: Date.now() })
  update(job, { state: 'done', progress: 1, activity: undefined, midiPath: dest, finishedAt: Date.now() }, true)
}

// ─── Setup ───────────────────────────────────────────────────────────────────

/** Leftover work folders from runs cut short by a quit. */
function sweepWork(): void {
  try {
    for (const d of readdirSync(workRoot())) {
      const p = join(workRoot(), d)
      if (Date.now() - statSync(p).mtimeMs > 60_000) rmSync(p, { recursive: true, force: true })
    }
  } catch {
    /* none */
  }
}

export function initTools(): void {
  setEnvExtras(extrasForEngine)
  // A tool run holds the env's PyTorch open: nothing swaps it by itself meanwhile.
  addEnvUser(() => installing.size > 0 || [...runs.values()].some((j) => j.run.state === 'running' || j.run.state === 'queued' || j.run.state === 'installing'))
  setTimeout(sweepWork, 15_000)
}
