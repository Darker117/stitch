// Haru — voice chat on Haru-4B, a full-duplex speech-to-speech model (`@shared/haru`). It gets its own Python
// environment under `~/.stitch/haru` (shared by profiles; `STITCH_HARU_DIR` in tests): the `haru-speech` package needs
// transformers 5.x, the voice engine's Qwen3-TTS an older one. Installed only when the user asks (the voice chat window),
// weights through the downloads manager at a pinned revision. `resources/voice-server/haru_worker.py` holds the model
// on one GPU (the voice GPU when it's big enough) while calls want it: started for a call, stopped 10 minutes after the
// last one ended, by Free GPU memory, or when Stitch quits (it watches its stdin).
//
// A call: `voice:haruStart` → the worker running + the realtime server started (no TTS voice: Haru speaks itself) →
// the renderer connects to realtime.py and sends `start` with `mode: 'haru'` and this module's `HaruCall` (the worker's
// port and token, the card, the voice clip) — realtime.py passes the microphone through and the frames back.
import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Character, CharacterVoice, VoiceChatPick } from '@shared/types'
import type { VoiceChatSession } from '@shared/voice-chat'
import { HARU_DOWNLOAD, HARU_FILES, HARU_MIN_GPU, HARU_NEED_FREE, HARU_PACKAGE, HARU_REPO, HARU_REVISION, haruCard, haruLanguage, type HaruCall, type HaruStatus } from '@shared/haru'
import { emit, handle } from '../../ipc'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { gpuStats } from '../../cluster/hardware'
import { voiceGpu } from '../gpu'
import { listDownloads, startHubFile } from '../models/downloads'
import { ffmpeg, needFfmpeg } from '../music/ffmpeg'
import { makeRoomForRender } from '../gpu-memory'
import { fetchUv, LOCAL_ENGINES } from './engine'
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

function changed(): void {
  emit('voice:haru', haruStatus())
}

export function haruStatus(): HaruStatus {
  const installed = !!readMarker() && existsSync(python())
  const model = modelThere()
  const left = HARU_FILES.reduce((n, f) => n + Math.max(0, f.size - Math.max(0, fileSize(join(modelDir(), f.path)))), 0) + (installed ? 0 : HARU_DOWNLOAD - HARU_FILES.reduce((n, f) => n + f.size, 0))
  return { installed, model, ready: installed && model && fit.fits, state, gpu: gpuInfo, fits: fit.fits, why: fit.why, installing, error: lastError, downloadBytes: left, stepMs }
}

/** The GPU Haru runs on: the voice GPU when it's big enough, else the biggest that is. */
async function pickGpu(): Promise<{ index: number; name: string; total: number; used: number } | undefined> {
  const list = await gpuStats().catch(() => [])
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
    changed()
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
    const child = spawn(python(), ['-I', workerScript(), '--model', modelDir(), '--parent', String(process.pid)], { cwd: root(), windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
    proc = child
    let err = ''
    child.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)))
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
          if (m[1] === 'ready') {
            clearTimeout(timer)
            port = Number(body.port)
            state = 'ready'
            // Let go of the GPU even if no call ever comes (the call that wanted it failed to start).
            armIdle()
            changed()
            resolve()
          } else if (m[1] === 'error') {
            clearTimeout(timer)
            reject(new Error(String(body.message ?? 'Haru didn’t load')))
          } else if (m[1] === 'call') {
            onCall(!!body.active, typeof body.step_ms === 'number' ? body.step_ms : undefined)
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
              lastError = (err.trim().split(/\r?\n/).filter((l) => !l.startsWith('[haru]')).slice(-2).join(' · ') || `Haru stopped (exit ${code})`).slice(0, 400)
              console.warn('[haru] worker stopped:', lastError)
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

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => stopHaru(), KEEP_AFTER_CALL)
}

function onCall(active: boolean, ms?: number): void {
  if (ms !== undefined) stepMs = ms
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

/**
 * A 24 kHz WAV of the voice a call speaks with: a character's own sample when it has one, else that voice (or the
 * default voice) reading a short passage once — any voice Stitch can speak becomes Haru's. Cached per voice.
 */
async function referenceFor(pick: VoiceChatPick | undefined): Promise<{ path?: string; name?: string; character?: Character }> {
  mkdirSync(voicesDir(), { recursive: true })
  const character = pick?.key.startsWith('char:') ? (db('characters').get(pick.key.slice(5)) as Character | undefined) : undefined
  const sample = character?.voice?.sampleAssetId ? db('assets').get(character.voice.sampleAssetId) : undefined
  if (sample?.path && existsSync(sample.path)) {
    const key = createHash('sha1').update(`${sample.path}|${statSync(sample.path).mtimeMs}`).digest('hex').slice(0, 16)
    const out = join(voicesDir(), `${key}.wav`)
    if (!existsSync(out)) await toWav(sample.path, out)
    return { path: out, name: character?.name, character }
  }
  // Any other voice: it reads the passage once (a local engine's, or the account's for ElevenLabs).
  let voice: CharacterVoice | undefined
  if (pick) {
    const engine = pick.engine === 'elevenlabs' || pick.engine === 'phone' ? undefined : LOCAL_ENGINES[pick.engine]
    voice = { ...pick.voice, ...(engine && !pick.voice.connectorId ? { connectorId: engine.connectorId } : {}) }
  } else voice = (getSettings().defaultVoice as CharacterVoice | undefined) ?? undefined
  if (!voice) return {}
  const key = createHash('sha1').update(JSON.stringify(voice)).digest('hex').slice(0, 16)
  const out = join(voicesDir(), `${key}.wav`)
  if (!existsSync(out)) {
    const { bytes, mime } = await speakAudio(SAMPLE_TEXT, voice)
    const tmp = join(voicesDir(), `${key}.src.${mime === 'audio/mpeg' ? 'mp3' : 'wav'}`)
    writeFileSync(tmp, bytes)
    try {
      await toWav(tmp, out)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  return { path: out, name: character?.name ?? pick?.name, character }
}

// ─── A call ──────────────────────────────────────────────────────────────────

/**
 * What a Haru call needs: the worker loaded, the realtime server running (for the microphone and the listening half
 * that writes the user's words into the chat), the card and the voice clip.
 */
async function startCall(rt: HaruRealtime): Promise<VoiceChatSession> {
  // Before 11 GB go onto the GPU: the call needs voice chat's listening too.
  const missing = rt.missing()
  if (missing) throw new Error(missing)
  const pick = getSettings().voiceChat?.voice ?? undefined
  const [ref] = await Promise.all([referenceFor(pick).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }) as { error: string }), ensureWorker()])
  if ('error' in ref) throw new Error(`Haru couldn’t get its voice ready: ${ref.error}`)
  const c = 'character' in ref ? ref.character : undefined
  const settings = getSettings()
  const card = haruCard({ name: c?.name ?? 'Stitch', persona: c?.description || undefined, userName: settings.userName })
  const haru: HaruCall = { port, token, card, language: haruLanguage(c?.voice?.language ?? pick?.voice.language), reference: 'path' in ref ? ref.path : undefined, name: card.name }
  const { url } = await rt.start()
  return { url, tts: {}, voice: { engine: 'haru', name: card.name, note: ref.path ? undefined : 'No voice clip — Haru speaks in a voice of its own.' }, haru }
}

/** realtime.ts hands over what voice chat lacks for a Haru call (or null) and how it starts its server (the listening half only). */
interface HaruRealtime {
  missing: () => string | null
  start: () => Promise<Pick<VoiceChatSession, 'url'>>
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
  handle('voice:haruStart', async () => {
    if (!realtime) throw new Error('Voice chat isn’t ready yet.')
    return startCall(realtime)
  })
}
