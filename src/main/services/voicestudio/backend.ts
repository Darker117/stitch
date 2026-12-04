// VoiceStudio's backend (FastAPI + uvicorn) as Stitch runs it: its runtime's Python, loopback only, on the voice
// GPU, its data in this profile, analytics off. Launched like its own desktop app does (`-m uvicorn main:app
// --app-dir backend`, `OMNIVOICE_DESKTOP_CONTAINED=1` with stdin as the parent-liveness pipe, so it exits when
// Stitch does) and stopped the same way (shutdown intent → stdin closed → the process tree after 6 s).
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { detectGpus } from '../system'
import { voiceGpu } from '../gpu'
import { hfToken } from '../models/hf'
import { cleanEnv } from './install'
import { dataDir, modelsDir, venvPython, type Current } from './paths'
import { voiceStudioKeyEnv } from './shared'

const EXIT_PORT_IN_USE = 78
const START_BUDGET_MS = 300_000

export interface BackendHooks {
  log(line: string): void
  /** Startup progress ("Loading engines…"). */
  starting(label: string): void
  /** It exited on its own (crash, or killed from outside). */
  exited(code: number | null, wanted: boolean): void
}

let child: ChildProcess | null = null
let port = 0
let device = ''
let stopping = false

export const backendPort = (): number => (child ? port : 0)
export const backendDevice = (): string => device
export const backendUrl = (): string => (child && port ? `http://127.0.0.1:${port}` : '')

function freePort(from: number): Promise<number> {
  return new Promise((resolve) => {
    const tryPort = (p: number): void => {
      const s = createServer()
      s.once('error', () => tryPort(p + 1))
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(p)))
    }
    tryPort(from)
  })
}

async function health(url: string): Promise<{ status: string; label?: string; version?: string; device?: string } | null> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) })
    return (await res.json()) as { status: string; label?: string; version?: string; device?: string }
  } catch {
    return null
  }
}

export async function startBackend(cur: Current, h: BackendHooks): Promise<void> {
  if (child) return
  // Its PyTorch is CUDA's: NVIDIA cards, else the processor.
  const gpus = (await detectGpus().catch(() => [])).filter((g) => (g.vendor ?? 'nvidia') === 'nvidia')
  const gpu = voiceGpu(gpus.map((g) => g.index))
  const g = gpus.find((x) => x.index === gpu)
  device = g ? `GPU ${g.index} · ${g.name.replace(/^NVIDIA (GeForce )?/i, '')}` : 'CPU'
  mkdirSync(dataDir(), { recursive: true })
  mkdirSync(modelsDir(), { recursive: true })
  for (let attempt = 0; attempt < 3; attempt++) {
    port = await freePort(3911 + attempt * 7)
    const env = cleanEnv({
      PYTHONUNBUFFERED: '1',
      PYTHONUTF8: '1',
      PYTHONNOUSERSITE: '1',
      OMNIVOICE_DESKTOP_CONTAINED: '1',
      OMNIVOICE_PORT: String(port),
      OMNIVOICE_BUNDLED_UV: join(cur.app, 'tools', 'uv.exe'),
      OMNIVOICE_DATA_DIR: dataDir(),
      OMNIVOICE_CACHE_DIR: modelsDir(),
      OMNIVOICE_ANALYTICS_DISABLED: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      // The user's Hugging Face token (Settings → Models & storage) for gated downloads (pyannote…), as its own app reads it.
      HF_TOKEN: hfToken(),
      HUGGING_FACE_HUB_TOKEN: hfToken(),
      HF_HUB_DISABLE_SYMLINKS: '1',
      HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
      TORCHDYNAMO_DISABLE: '1',
      FOR_DISABLE_CONSOLE_CTRL_HANDLER: '1',
      CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
      CUDA_VISIBLE_DEVICES: g ? String(g.index) : '-1',
      // Stitch's other keys (translators, AI providers) — VoiceStudio never asks for its own (shared.ts).
      ...voiceStudioKeyEnv()
    })
    h.log(`▸ Starting VoiceStudio ${cur.version} on ${device} (port ${port})`)
    const proc = spawn(venvPython(cur.project), ['-m', 'uvicorn', 'main:app', '--app-dir', 'backend', '--host', '127.0.0.1', '--port', String(port)], {
      cwd: cur.project,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child = proc
    stopping = false
    let buf = ''
    const feed = (c: Buffer): void => {
      buf += c.toString('utf8')
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const l of lines) if (l.trim()) h.log(l.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd())
    }
    proc.stdout?.on('data', feed)
    proc.stderr?.on('data', feed)
    let exitCode: number | null | undefined
    proc.on('error', (err) => h.log(`✗ ${err.message}`))
    proc.on('exit', (code) => {
      exitCode = code
      if (child === proc) {
        child = null
        h.exited(code, stopping)
      }
    })
    const url = `http://127.0.0.1:${port}`
    const until = Date.now() + START_BUDGET_MS
    while (Date.now() < until) {
      if (exitCode !== undefined) break
      const r = await health(url)
      if (r?.status === 'ok') {
        h.log(`✓ VoiceStudio ${r.version ?? ''} is up${r.device ? ` (${r.device})` : ''}`)
        return
      }
      if (r?.status === 'starting') h.starting(r.label || 'Starting')
      await new Promise((res) => setTimeout(res, 700))
    }
    if (exitCode === EXIT_PORT_IN_USE) {
      h.log(`· Port ${port} was taken — trying another`)
      continue
    }
    if (exitCode !== undefined) throw new Error(`VoiceStudio stopped while starting (code ${exitCode}) — see its log.`)
    await stopBackend()
    throw new Error(`VoiceStudio didn’t answer within ${Math.round(START_BUDGET_MS / 60000)} minutes — see its log.`)
  }
  throw new Error('No free port for VoiceStudio')
}

export async function stopBackend(): Promise<void> {
  const proc = child
  if (!proc) return
  stopping = true
  const url = `http://127.0.0.1:${port}`
  await fetch(`${url}/system/shutdown-intent`, { method: 'POST', signal: AbortSignal.timeout(1500) }).catch(() => {})
  try {
    proc.stdin?.end()
  } catch {
    /* already closed */
  }
  const gone = await new Promise<boolean>((resolve) => {
    if (proc.exitCode !== null) return resolve(true)
    const t = setTimeout(() => resolve(false), 6000)
    proc.once('exit', () => {
      clearTimeout(t)
      resolve(true)
    })
  })
  if (!gone && proc.pid) await new Promise((r) => spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('close', r))
  if (child === proc) child = null
}

/** On quit: no waiting — the tree goes now (its stdin closing would end it too). */
export function killBackendNow(): void {
  const proc = child
  child = null
  if (!proc?.pid) return
  stopping = true
  try {
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', detached: true }).unref()
  } catch {
    proc.kill()
  }
}
