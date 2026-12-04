// Haru — voice chat on Haru-4B, a full-duplex speech-to-speech model (`@shared/haru`). It gets its own Python
// environment under `~/.stitch/haru` (shared by profiles; `STITCH_HARU_DIR` in tests): the `haru-speech` package needs
// transformers 5.x, the voice engine's Qwen3-TTS an older one. Installed only when the user asks (the voice chat window),
// weights through the downloads manager at a pinned revision. `resources/voice-server/haru_worker.py` holds the model
// on one GPU (the voice GPU when it's big enough) while calls want it: started for a call, stopped 10 minutes after the
// last one ended, by Free GPU memory, or when Stitch quits (it watches Stitch's process: `--parent`).
//
// A call: `voice:haruStart` → the voice clip (made once per voice, before anything frees GPU memory: a local voice
// makes it on the GPU), the worker loading and the realtime server starting side by side (no TTS voice: Haru speaks
// itself), each step on `HaruStatus.step` → the renderer connects to realtime.py and sends `start` with `mode: 'haru'`
// and this module's `HaruCall` (the worker's port and token, the card, the voice clip) — realtime.py passes the
// microphone through, the frames back, and holds Haru back from talking until the user's turn is over.
import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Character, CharacterVoice, Chat, ChatMessage, UserMemory, VoiceChatPick } from '@shared/types'
import type { VoiceChatSession } from '@shared/voice-chat'
import { HARU_DOWNLOAD, HARU_FILES, HARU_MIN_GPU, HARU_NEED_FREE, HARU_PACKAGE, HARU_REPO, HARU_REVISION, HARU_TEMPERATURE, haruCard, haruLanguage, type HaruCall, type HaruMemory, type HaruStatus, type HaruStep } from '@shared/haru'
import { emit, handle } from '../../ipc'
import { log } from '../../log'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { gpuStats } from '../../cluster/hardware'
import { voiceGpu } from '../gpu'
import { listDownloads, startHubFile } from '../models/downloads'
import { ffmpeg, needFfmpeg } from '../music/ffmpeg'
import { makeRoomForRender } from '../gpu-memory'
import { engineAudio, fetchUv, LOCAL_ENGINES, type LocalEngineId } from './engine'
import { speakAudio } from './index'

const MIN = 60_000
/** The worker lets go of the GPU this long after the last call ended. */
const KEEP_AFTER_CALL = 10 * MIN

const root = (): string => process.env.STITCH_HARU_DIR || join(homedir(), '.stitch', 'haru')
const venv = (): string => join(root(), 'venv')
const python = (): string => join(venv(), process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python')
const modelDir = (): string => join(root(), 'model')
const voicesDir = (): string => join(root(), 'voices')
const marker = (): string => join(root(), 'installed.json')
const constraints = (): string => join(root(), 'constraints.txt')
/** Everything the worker printed on its last run (stderr), for when it stops without saying why. */
const workerLog = (): string => join(root(), 'worker.log')

interface Marker {
  at: number
  torch: string
  haru: string
  transformers: string
  cuda: boolean
}

function readMarker(): Marker | undefined {
  try {
    return JSON.parse(readFileSync(marker(), 'utf8')) as Marker
  } catch {
    return undefined
  }
}

function workerScript(): string {
  const candidates = [join(process.resourcesPath ?? '', 'voice-server', 'haru_worker.py'), join(app.getAppPath(), 'resources', 'voice-server', 'haru_worker.py'), join(__dirname, '../../resources/voice-server/haru_worker.py'), join(process.cwd(), 'resources', 'voice-server', 'haru_worker.py')]
  const hit = candidates.find((p) => existsSync(p))
  if (!hit) throw new Error('Haru’s worker script is missing from this build (resources/voice-server/haru_worker.py)')
  return hit
}

/** The weights on disk: every file there at its size. */
const modelThere = (): boolean => HARU_FILES.every((f) => fileSize(join(modelDir(), f.path)) === f.size)

function fileSize(p: string): number {
  try {
    return statSync(p).size
  } catch {
    return -1
  }
}

// ─── State ───────────────────────────────────────────────────────────────────

let installing: HaruStatus['installing']
let lastError: string | undefined
let proc: ChildProcess | null = null
let port = 0
let token = ''
let gpuIndex: number | undefined
let state: HaruStatus['state'] = 'off'
let starting: Promise<void> | null = null
let idleTimer: NodeJS.Timeout | null = null
let stepMs: number | undefined
let gpuInfo: HaruStatus['gpu']
let fit: { fits: boolean; why?: string } = { fits: true }
/** A call getting ready: the step it's on (`HaruStatus.step`). */
let step: HaruStatus['step']

function setStep(s: HaruStep | undefined): void {
  const now = Date.now()
  step = s ? { step: s, at: now, startedAt: step?.startedAt ?? now } : undefined
  changed()
}

function changed(): void {
  emit('voice:haru', haruStatus())
}

export function haruStatus(): HaruStatus {
  const installed = !!readMarker() && existsSync(python())
  const model = modelThere()
  const left = HARU_FILES.reduce((n, f) => n + Math.max(0, f.size - Math.max(0, fileSize(join(modelDir(), f.path)))), 0) + (installed ? 0 : HARU_DOWNLOAD - HARU_FILES.reduce((n, f) => n + f.size, 0))
  return { installed, model, ready: installed && model && fit.fits, state, gpu: gpuInfo, fits: fit.fits, why: fit.why, installing, error: lastError, downloadBytes: left, stepMs, step }
}

/** The GPU Haru runs on: the voice GPU when it's big enough, else the biggest that is. */
async function pickGpu(): Promise<{ index: number; name: string; total: number; used: number } | undefined> {
  // Haru's kernels are CUDA's (Triton): NVIDIA cards only.
  const list = (await gpuStats().catch(() => [])).filter((g) => (g.vendor ?? 'nvidia') === 'nvidia')
  const big = list.filter((g) => g.memTotal >= HARU_MIN_GPU)
  if (!big.length) {
    fit = { fits: false, why: list.length ? `Haru needs a GPU with about 12 GB of memory; the biggest here has ${Math.round(Math.max(...list.map((g) => g.memTotal)) / 1024 ** 3)} GB.` : 'Haru needs an NVIDIA GPU with about 12 GB of memory.' }
    gpuInfo = undefined
    return undefined
  }
  fit = { fits: true }
  const voice = voiceGpu(list.map((g) => g.index))
  const g = big.find((x) => x.index === voice) ?? [...big].sort((a, b) => b.memTotal - a.memTotal)[0]
  gpuInfo = { index: g.index, name: g.name.replace(/NVIDIA GeForce /i, ''), total: g.memTotal }
  return { index: g.index, name: gpuInfo.name, total: g.memTotal, used: g.memUsed }
}

// ─── Install ─────────────────────────────────────────────────────────────────

function run(cmd: string, args: string[], onLine?: (line: string) => void): Promise<string> {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { cwd: root(), windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', UV_PYTHON_DOWNLOADS: 'automatic' } })
    let tail = ''
    let out = ''
    const take = (d: Buffer): void => {
      const s = d.toString()
      out += s
      tail = (tail + s).slice(-3000)
      const line = s.trim().split(/\r?\n/).pop()
      if (line) onLine?.(line.slice(0, 160))
    }
    p.stdout.on('data', take)
    p.stderr.on('data', take)
    p.on('error', rej)
    p.on('close', (code) => (code === 0 ? res(out) : rej(new Error(tail.trim().split(/\r?\n/).slice(-3).join(' · ') || `exit ${code}`))))
  })
}

/**
 * PyTorch held at the build the kernels below were measured with: Triton for Windows (its codec as Triton kernels, ~1 ms
 * a frame instead of 6–18) and flash-linear-attention (Qwen3.5's Gated DeltaNet without transformers' slow reference
 * code). Measured on the RTX 4080: 158 ms a 133 ms frame without them (it fell behind), 88 ms with them.
 */
const HARU_TORCH = 'torch==2.11.0'
const HARU_KERNELS = [process.platform === 'win32' ? 'triton-windows==3.7.1.post27' : 'triton==3.7.1', 'flash-linear-attention==0.6.0']

const VERIFY = 'import json, torch, transformers, haru, soxr, triton, fla; from transformers import Qwen3_5TextModel; print(json.dumps({"torch": torch.__version__, "cuda": torch.cuda.is_available(), "transformers": transformers.__version__, "haru": haru.__version__}))'

/** Its environment (uv, CPython 3.12, PyTorch for CUDA, haru-speech, soxr), then the weights. The user's click only. */
async function install(): Promise<HaruStatus> {
  if (installing) return haruStatus()
  lastError = undefined
  const steps = 5
  const at = (step: number, label: string, detail?: string, bytes?: { received: number; total: number }): void => {
    installing = { label, step, steps, detail, ...(bytes ?? {}) }
    changed()
  }
  try {
    if (!(await pickGpu())) throw new Error(fit.why)
    mkdirSync(root(), { recursive: true })
    if (!readMarker() || !existsSync(python())) {
      at(1, 'Getting uv')
      const uv = await fetchUv({ log: () => undefined })
      at(2, 'Python 3.12 for Haru')
      if (!existsSync(python())) await run(uv, ['venv', '--python', '3.12', '--managed-python', venv()], (l) => at(2, 'Python 3.12 for Haru', l))
      at(3, 'PyTorch (CUDA)', '≈ 3 GB')
      await run(uv, ['pip', 'install', '--python', python(), HARU_TORCH, '--index-url', 'https://download.pytorch.org/whl/cu128'], (l) => at(3, 'PyTorch (CUDA)', l))
      // PyTorch stays the CUDA build: a package asking for torch never swaps it for PyPI's CPU one.
      const torch = /^torch==\S+/m.exec(await run(uv, ['pip', 'freeze', '--python', python()]))?.[0]
      if (!torch) throw new Error('PyTorch didn’t install')
      writeFileSync(constraints(), `${torch}\n`)
      at(4, 'Haru', HARU_PACKAGE)
      await run(uv, ['pip', 'install', '--python', python(), '--constraint', constraints(), HARU_PACKAGE, ...HARU_KERNELS, 'soxr'], (l) => at(4, 'Haru', l))
      const v = JSON.parse((await run(python(), ['-I', '-c', VERIFY])).trim().split(/\r?\n/).pop() ?? '{}') as { torch: string; cuda: boolean; transformers: string; haru: string }
      if (!v.cuda) throw new Error('PyTorch can’t reach the GPU (CUDA isn’t available in Haru’s environment).')
      writeFileSync(marker(), JSON.stringify({ at: Date.now(), torch: v.torch, haru: v.haru, transformers: v.transformers, cuda: v.cuda } satisfies Marker, null, 2))
    }
    await downloadWeights((received, total) => at(5, 'Downloading Haru-4B', `${(received / 1024 ** 3).toFixed(1)} of ${(total / 1024 ** 3).toFixed(1)} GB`, { received, total }))
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    throw err
  } finally {
    installing = undefined
    changed()
  }
  return haruStatus()
}

/** The files that aren't there at their size, through the downloads manager (resumable, SHA-256 checked). */
async function downloadWeights(progress: (received: number, total: number) => void): Promise<void> {
  mkdirSync(modelDir(), { recursive: true })
  const missing = HARU_FILES.filter((f) => fileSize(join(modelDir(), f.path)) !== f.size)
  if (!missing.length) return
  const total = missing.reduce((n, f) => n + f.size, 0)
  for (const f of missing) {
    const dest = join(modelDir(), f.path)
    // a file of another size is a broken one (a finished file is never overwritten by the manager)
    if (existsSync(dest)) rmSync(dest, { force: true })
  }
  const started = missing.map((f) =>
    startHubFile({ repo: HARU_REPO, path: f.path, revision: HARU_REVISION, size: f.size, sha256: f.sha256, dest: join(modelDir(), f.path), folder: 'haru', label: `Haru-4B · ${f.path}`, group: 'haru' }, () => undefined)
  )
  const ids = new Set(started.map((s) => s.id))
  for (;;) {
    const mine = listDownloads().filter((d) => ids.has(d.id))
    const failed = mine.find((d) => d.status === 'error' || d.status === 'canceled')
    if (failed) throw new Error(failed.status === 'canceled' ? 'The download was canceled.' : `Downloading ${failed.name} failed: ${failed.error ?? 'unknown error'}`)
    const received = missing.reduce((n, f) => {
      const d = mine.find((x) => x.path && x.path.endsWith(f.path))
      return n + (d ? (d.status === 'done' ? f.size : d.received) : fileSize(join(modelDir(), f.path)) === f.size ? f.size : 0)
    }, 0)
    progress(received, total)
    if (modelThere() && mine.every((d) => d.status === 'done')) return
    await new Promise((r) => setTimeout(r, 1000))
  }
}

/** Remove its environment and weights (an engine: gone at once, like model files). Its voice clips go with it. */
async function remove(): Promise<HaruStatus> {
  if (state === 'call') throw new Error('Haru is in a call — end it first.')
  stopHaru()
  await new Promise((r) => setTimeout(r, 800))
  for (const d of [venv(), modelDir(), voicesDir()]) rmSync(d, { recursive: true, force: true, maxRetries: 3 })
  rmSync(marker(), { force: true })
  rmSync(constraints(), { force: true })
  lastError = undefined
  changed()
  return haruStatus()
}

// ─── The worker ──────────────────────────────────────────────────────────────

/** The worker running with the model loaded (started when it isn't). */
function ensureWorker(): Promise<void> {
  if (proc && (state === 'ready' || state === 'call')) return Promise.resolve()
  if (starting) return starting
  // (not an error of Haru's: nothing to show on its card)
  const st = haruStatus()
  if (!st.installed || !st.model) return Promise.reject(new Error('Haru isn’t installed yet.'))
  starting = (async () => {
    const g = await pickGpu()
    if (!g) throw new Error(fit.why)
    state = 'loading'
    lastError = undefined
    setStep('room')
    // Stitch's own idle models on that card let go (the text engine, the voice engine's, ComfyUI caches).
    await makeRoomForRender([g.index], '').catch(() => [])
    const now = (await gpuStats().catch(() => [])).find((x) => x.index === g.index)
    if (now && now.memTotal - now.memUsed < HARU_NEED_FREE) {
      state = 'off'
      throw new Error(`Haru needs about 12 GB free on the ${g.name}; ${((now.memTotal - now.memUsed) / 1024 ** 3).toFixed(1)} GB is free. Free some in Settings → GPUs → Free GPU memory and try again.`)
    }
    token = randomBytes(18).toString('hex')
    gpuIndex = g.index
    const env = { ...process.env, CUDA_DEVICE_ORDER: 'PCI_BUS_ID', CUDA_VISIBLE_DEVICES: String(g.index), HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', STITCH_HARU_TOKEN: token }
    setStep('load')
    const began = Date.now()
    const child = spawn(python(), ['-I', workerScript(), '--model', modelDir(), '--parent', String(process.pid)], { cwd: root(), windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
    proc = child
    let err = ''
    let file: WriteStream | null = null
    try {
      file = createWriteStream(workerLog())
      file.on('error', () => (file = null))
    } catch {
      file = null
    }
    child.stderr?.on('data', (d: Buffer) => {
      err = (err + d.toString()).slice(-8000)
      file?.write(d)
    })
    child.on('close', () => file?.end())
    await new Promise<void>((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('Haru took too long to load (over 5 minutes).')), 5 * MIN)
      child.stdout?.on('data', (d: Buffer) => {
        buf += d.toString()
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim()
          buf = buf.slice(i + 1)
          const m = /^@@(\w+)\s+(.*)$/.exec(line)
          if (!m) continue
          let body: Record<string, unknown> = {}
          try {
            body = JSON.parse(m[2]) as Record<string, unknown>
          } catch {
            /* a line we don't read */
          }
          if (m[1] === 'step') {
            if (body.step === 'load' || body.step === 'warm') setStep(body.step)
          } else if (m[1] === 'ready') {
            clearTimeout(timer)
            port = Number(body.port)
            state = 'ready'
            log('info', 'haru', `loaded on ${String(body.device ?? 'the GPU')} in ${((Date.now() - began) / 1000).toFixed(1)} s`, JSON.stringify(body.times ?? {}))
            // Let go of the GPU even if no call ever comes (the call that wanted it failed to start).
            armIdle()
            changed()
            resolve()
          } else if (m[1] === 'error') {
            clearTimeout(timer)
            reject(new Error(String(body.message ?? 'Haru didn’t load')))
          } else if (m[1] === 'call') {
            onCall(!!body.active, typeof body.step_ms === 'number' ? body.step_ms : undefined, typeof body.prompt_ms === 'number' ? body.prompt_ms : undefined, body)
          }
        }
      })
      child.on('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (proc === child) {
          proc = null
          port = 0
          if (state !== 'off') {
            if (state === 'loading' || state === 'call') {
              lastError = stopReason(err, code)
              const tail = err.trim().split(/\r?\n/).slice(-12).join('\n')
              console.warn(`[haru] worker stopped (exit ${code}) while ${state === 'loading' ? 'loading' : 'in a call'}: ${lastError}\n${tail}`)
            }
            state = 'off'
            changed()
          }
        }
        reject(new Error(lastError ?? `Haru stopped (exit ${code})`))
      })
    })
  })().finally(() => {
    starting = null
  })
  return starting.catch((e: unknown) => {
    if (proc) stopHaru()
    state = 'off'
    lastError = e instanceof Error ? e.message : String(e)
    changed()
    throw e
  })
}

/** Lines every run prints that never explain anything (PyTorch's and transformers' warnings). */
const NOISE = /Redirects are currently not supported|causal_conv1d|^\s*warnings\.warn|FutureWarning|UserWarning/

/** Why the worker stopped, in a line: the error it printed, else what its exit code means. */
function stopReason(err: string, code: number | null): string {
  const lines = err
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith('[haru]') && !NOISE.test(l))
  const said = lines.slice(-2).join(' · ')
  if (said) return said.slice(0, 400)
  // Windows' NTSTATUS codes of a native crash (an access violation in a CUDA / Triton library, a stack overflow…).
  if (code !== null && code >= 0xc0000000) return `Haru crashed (code 0x${code.toString(16)}). Its log: ${workerLog()}`
  if (code === null) return 'Haru was stopped from outside (its process was ended).'
  return `Haru stopped without saying why (exit ${code}). Its log: ${workerLog()}`
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => stopHaru(), KEEP_AFTER_CALL)
}

function onCall(active: boolean, ms?: number, promptMs?: number, more: Record<string, unknown> = {}): void {
  if (ms !== undefined) stepMs = ms
  if (active) {
    if (step) log('info', 'haru', `call ready ${((Date.now() - step.startedAt) / 1000).toFixed(1)} s after it was asked for (its prompt: ${promptMs ?? '?'} ms)`)
    step = undefined
  } else if (ms !== undefined) {
    // What went wrong in it, if anything: frames slower than a frame (133 ms), frames let go, how full its GPU got.
    const n = (k: string): number => (typeof more[k] === 'number' ? (more[k] as number) : 0)
    const trouble = n('slow') || n('lost') ? ` — ${n('slow')} of ${n('frames')} frames slower than a frame (the slowest ${n('worst')} ms), ${n('lost')} let go` : ''
    log(n('lost') ? 'warn' : 'info', 'haru', `call ended: ${ms} ms a frame${trouble}${typeof more.free === 'number' ? `; least GPU memory free ${more.free} MB` : ''}`)
  }
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  if (proc) state = active ? 'call' : 'ready'
  if (!active) armIdle()
  changed()
}

/** Let go of the GPU (the worker ends; the next call loads it again). */
export function stopHaru(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = null
  const p = proc
  proc = null
  port = 0
  state = 'off'
  step = undefined
  if (p) {
    try {
      p.stdin?.end()
      // The venv's python.exe is a launcher with the real interpreter as its child: the whole tree goes.
      if (p.pid && process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else p.kill()
    } catch {
      /* gone */
    }
    changed()
  }
}

/** For Free GPU memory: the worker while it holds the model. */
export function haruHolding(): { gpu?: number; busy: boolean } | null {
  return proc && (state === 'ready' || state === 'call') ? { gpu: gpuIndex, busy: state === 'call' } : null
}

// ─── The voice it speaks with ────────────────────────────────────────────────

/** Read for a voice clip (~20 s of easy conversational speech) when the voice has no sample of its own. */
const SAMPLE_TEXT =
  "Oh, hey! It's really good to hear from you. I was just thinking about you the other day, actually. So, how have things been? Honestly, my week has been kind of a lot, but in a good way, you know? I finally finished that thing I kept putting off, and now I feel like I can breathe again. Anyway, tell me everything."

async function toWav(input: string, out: string): Promise<void> {
  const ff = await needFfmpeg()
  await ffmpeg(ff, ['-y', '-i', input, '-ac', '1', '-ar', '24000', '-t', '90', out])
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 16)

/** A voice as voice chat speaks with it (`realtime.ts`): its engine, name and the voice server's request. */
export interface ClipVoice {
  engine: string
  name: string
  tts: Record<string, unknown>
}

/** Where a call's clip is (or will be): a character's own sample, else the voice reading the passage, cached per voice. */
interface ClipPlan {
  /** The WAV Haru gets. */
  out?: string
  /** A character's own sample (converted, not spoken). */
  sample?: string
  character?: Character
  name?: string
}

function clipPlan(pick: VoiceChatPick | undefined): ClipPlan {
  const character = pick?.key.startsWith('char:') ? (db('characters').get(pick.key.slice(5)) as Character | undefined) : undefined
  const sample = character?.voice?.sampleAssetId ? db('assets').get(character.voice.sampleAssetId) : undefined
  if (sample?.path && existsSync(sample.path)) return { out: join(voicesDir(), `${sha(`${sample.path}|${statSync(sample.path).mtimeMs}`)}.wav`), sample: sample.path, character, name: character?.name }
  // The same key as before (clips made by earlier versions are found again).
  let voice: CharacterVoice | undefined
  if (pick) {
    const engine = pick.engine === 'elevenlabs' || pick.engine === 'phone' ? undefined : LOCAL_ENGINES[pick.engine]
    voice = { ...pick.voice, ...(engine && !pick.voice.connectorId ? { connectorId: engine.connectorId } : {}) }
  } else voice = (getSettings().defaultVoice as CharacterVoice | undefined) ?? undefined
  return { out: voice ? join(voicesDir(), `${sha(JSON.stringify(voice))}.wav`) : undefined, character, name: character?.name ?? pick?.name }
}

/** That voice reading the passage, as a 24 kHz WAV at `out`: ElevenLabs through its connector, a local voice through the voice server. */
async function speakClip(v: ClipVoice, out: string): Promise<void> {
  let bytes: Uint8Array
  let mp3 = false
  if (v.engine === 'elevenlabs') {
    const r = await speakAudio(SAMPLE_TEXT, { connectorId: String(v.tts.key ?? ''), voiceId: String(v.tts.voice ?? '') })
    bytes = r.bytes
    mp3 = r.mime === 'audio/mpeg'
  } else {
    // Exactly the request voice chat speaks with (a preset goes to its own engine — never to whatever voice connector
    // happens to be the default: a Qwen3-TTS speaker reached ElevenLabs that way).
    const { text: _drop, realtime: _rt, ...body } = v.tts
    bytes = (await engineAudio('/tts', { ...body, text: SAMPLE_TEXT }, undefined, v.engine as LocalEngineId)).bytes
  }
  const tmp = `${out}.src.${mp3 ? 'mp3' : 'wav'}`
  writeFileSync(tmp, bytes)
  try {
    await toWav(tmp, out)
  } finally {
    rmSync(tmp, { force: true })
  }
}

const short = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 160)

/**
 * The call's voice clip: a character's own sample, else the picked voice (or the default voice) reading a short passage
 * once. When that voice can't make one (an ElevenLabs account that's refusing, an engine on another PC that's off,
 * a voice that's gone), a voice this PC can make stands in — Kokoro, Pocket TTS, then Qwen3-TTS — and the call says
 * so; with none, Haru speaks in a voice of its own. Never fails the call.
 */
async function referenceFor(pick: VoiceChatPick | undefined, plan: ClipPlan, voices: HaruVoices): Promise<{ path?: string; name?: string; character?: Character; note?: string }> {
  mkdirSync(voicesDir(), { recursive: true })
  const { out, character, name } = plan
  if (out && existsSync(out)) return { path: out, name, character }
  let why = 'no voice picked'
  let failed: string | undefined
  if (out) {
    try {
      if (plan.sample) await toWav(plan.sample, out)
      else {
        const v = await voices.pick(pick)
        failed = v.engine
        await speakClip(v, out)
      }
      return { path: out, name, character }
    } catch (e) {
      why = short(e)
      console.warn(`[haru] the voice clip for ${name ?? 'the default voice'} failed: ${why}`)
    }
  }
  for (const v of await voices.local().catch(() => [])) {
    if (v.engine === failed) continue
    const alt = join(voicesDir(), `local-${sha(JSON.stringify(v.tts))}.wav`)
    try {
      if (!existsSync(alt)) await speakClip(v, alt)
      return { path: alt, name: v.name, character, note: `${name ?? 'The voice'} couldn’t be used (${why}) — Haru speaks as ${v.name} for now.` }
    } catch (e) {
      console.warn(`[haru] the stand-in voice ${v.name} failed too: ${short(e)}`)
    }
  }
  return { character, note: `No voice clip (${why}) — Haru speaks in a voice of its own.` }
}

// ─── A call ──────────────────────────────────────────────────────────────────

/**
 * What a Haru call needs: the worker loaded, the realtime server running (for the microphone and the listening half
 * that writes the user's words into the chat), the card and the voice clip. The realtime server starts at once, beside
 * the rest; the worker loads beside the clip when the clip is already there, else after it (a local voice makes it on
 * the GPU, and loading Haru frees that GPU's idle models — the voice engine's among them — first).
 */
/**
 * What Haru knows going into this call (`@shared/haru HaruMemory` — it goes into its card; Haru keeps nothing between
 * calls by itself): what Stitch remembers about them (Settings → Memory, while that's on), this chat so far — typed
 * messages, other calls and what an agent answered alike — and, while past chats may be used, what their other
 * conversations lately were about.
 */
function memoryFor(chatId: string | undefined): HaruMemory {
  const settings = getSettings()
  if (settings.memory?.enabled === false) return {}
  const said = (m: ChatMessage): string => (m.role === 'tool' || m.note || m.compaction ? '' : m.content.replace(/\s+/g, ' ').trim())
  try {
    const facts = (db('userMemories').list() as UserMemory[]).sort((a, b) => (b.usedAt ?? b.updatedAt) - (a.usedAt ?? a.updatedAt)).map((m) => m.text)
    const chats = db('chats').list() as Chat[]
    const chat = chatId ? chats.find((c) => c.id === chatId) : undefined
    const recent = (chat?.messages ?? [])
      .filter((m) => said(m))
      .slice(-14)
      .map((m) => ({ who: m.role === 'user' ? ('them' as const) : ('me' as const), text: said(m) }))
    const past =
      settings.memory?.pastChats === false
        ? []
        : chats
            .filter((c) => c.id !== chatId && c.messages.some((m) => m.role === 'user' && said(m)))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 4)
            .map((c) => c.title?.trim() || said(c.messages.find((m) => m.role === 'user' && said(m))!))
    return { facts, recent, past }
  } catch (e) {
    console.warn(`[haru] its memories couldn't be read: ${short(e)}`)
    return {}
  }
}

async function startCall(rt: HaruRealtime, opts: { chatId?: string } = {}): Promise<VoiceChatSession> {
  // Before 11 GB go onto the GPU: the call needs voice chat's listening too.
  const missing = rt.missing()
  if (missing) throw new Error(missing)
  step = undefined
  const settings = getSettings()
  const pick = settings.voiceChat?.voice ?? undefined
  const server = rt.start()
  server.catch(() => {})
  try {
    const plan = clipPlan(pick)
    const cached = !!plan.out && existsSync(plan.out)
    if (!cached) setStep('voice')
    const clip = referenceFor(pick, plan, rt.voices)
    const worker = cached ? ensureWorker() : clip.then(() => ensureWorker())
    const [ref] = await Promise.all([clip, worker])
    const c = ref.character
    const memory = memoryFor(opts.chatId)
    const card = haruCard({ name: c?.name ?? 'Stitch', persona: c?.description || undefined, userName: settings.userName, backchannel: 'mid', memory })
    log('info', 'haru', `its card: ${JSON.stringify(card).length} characters, with ${memory.facts?.length ?? 0} memories, ${memory.recent?.length ?? 0} lines of this chat, ${memory.past?.length ?? 0} other chats`)
    const haru: HaruCall = { port, token, card, language: haruLanguage(c?.voice?.language ?? pick?.voice.language), reference: ref.path, name: card.name, temperature: HARU_TEMPERATURE }
    const { url } = await server
    setStep('conversation')
    return { url, tts: {}, voice: { engine: 'haru', name: card.name, note: ref.note }, haru }
  } catch (e) {
    step = undefined
    changed()
    throw e
  }
}

/** Voices as voice chat speaks with them (`realtime.ts`): the picked one (else the default voice), and this PC's local ones. */
interface HaruVoices {
  pick: (pick: VoiceChatPick | undefined) => Promise<ClipVoice>
  local: () => Promise<ClipVoice[]>
}

/** realtime.ts hands over what voice chat lacks for a Haru call (or null), how it starts its server (the listening half only) and its voices. */
interface HaruRealtime {
  missing: () => string | null
  start: () => Promise<Pick<VoiceChatSession, 'url'>>
  voices: HaruVoices
}
let realtime: HaruRealtime | null = null
export function setHaruRealtime(rt: HaruRealtime): void {
  realtime = rt
}

export function registerHaru(): void {
  void pickGpu()
  handle('voice:haruStatus', async () => {
    await pickGpu()
    return haruStatus()
  })
  handle('voice:haruInstall', () => install())
  handle('voice:haruRemove', () => remove())
  handle('voice:haruStart', async (opts) => {
    if (!realtime) throw new Error('Voice chat isn’t ready yet.')
    return startCall(realtime, { chatId: typeof opts?.chatId === 'string' ? opts.chatId : undefined })
  })
}
