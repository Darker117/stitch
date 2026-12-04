// Laya — the mind's System 1 (docs/MIND.md §15): Convai Innovations' decision model (Apache-2.0, ModernBERT-large,
// 421M) in its own Python environment under `~/.stitch/laya` (shared by profiles), installed only when the user asks
// on the Mind page. CPU by default (~0.2–0.5 s a question), the GPU when chosen (~33 ms). Its weights come from
// Hugging Face on its first start (~2.4 GB: all three of its checkpoints). Runs `resources/mind/laya_server.py` on a loopback port with a token,
// started when a choice is needed and stopped after 30 idle minutes. An engine: removed at once, like model files.

import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { MindState } from '@shared/mind/types'
import type { LayaState } from '@shared/mind/view'
import { choiceState, idleQuestion, type ChoiceQuestion } from '@shared/mind'
import { nvidiaGpus } from '../../gpus'
import { getSettings } from '../../settings'
import { fetchUv } from '../voice/engine'

const MIN = 60_000

const st: { state: LayaState; error?: string; progress?: string } = { state: 'missing' }
let proc: ChildProcess | null = null
let port = 0
let token = ''
let idleTimer: NodeJS.Timeout | null = null
let starting: Promise<boolean> | null = null
let onChange: () => void = () => {}

export const setLayaListener = (fn: () => void): void => {
  onChange = fn
}

const root = (): string => join(homedir(), '.stitch', 'laya')
const venv = (): string => join(root(), 'venv')
const python = (): string => join(venv(), process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
const marker = (): string => join(root(), 'installed.json')
const device = (): 'cpu' | 'gpu' => getSettings().mind?.laya?.device ?? 'cpu'
/** On the GPU only where its PyTorch (CUDA's) has one: an NVIDIA card. */
const onGpu = async (): Promise<boolean> => device() === 'gpu' && (await nvidiaGpus().catch(() => [])).length > 0
const wanted = (): boolean => getSettings().mind?.laya?.enabled !== false

function script(): string {
  for (const p of [join(process.resourcesPath ?? '', 'mind', 'laya_server.py'), join(app.getAppPath(), 'resources', 'mind', 'laya_server.py'), join(__dirname, '../../resources/mind/laya_server.py')]) if (existsSync(p)) return p
  throw new Error('Laya’s server script is missing from this build (resources/mind/laya_server.py)')
}

function setState(s: LayaState, extra: { error?: string; progress?: string } = {}): void {
  st.state = s
  st.error = extra.error
  st.progress = extra.progress
  onChange()
}

export function layaState(): { state: LayaState; error?: string; progress?: string } {
  if (st.state === 'installing' || st.state === 'starting' || st.state === 'ready' || st.state === 'error') return { ...st }
  return { state: existsSync(marker()) ? 'off' : 'missing' }
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { cwd: root(), windowsHide: true, env: { ...process.env, ...env } })
    let tail = ''
    const keep = (d: Buffer): void => {
      tail = (tail + d.toString()).slice(-2000)
      const line = d.toString().trim().split(/\r?\n/).pop()
      if (line) setState('installing', { progress: line.slice(0, 160) })
    }
    p.stdout.on('data', keep)
    p.stderr.on('data', keep)
    p.on('error', rej)
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(tail.trim().split(/\r?\n/).slice(-3).join(' ') || `exit ${code}`))))
  })
}

/** Its own Python + PyTorch (CPU or CUDA) + the `laya` package. Weights download on its first start. */
async function install(): Promise<void> {
  if (st.state === 'installing') return
  setState('installing', { progress: 'Getting uv' })
  try {
    mkdirSync(root(), { recursive: true })
    const uv = await fetchUv({ log: () => {}, progress: () => {} })
    setState('installing', { progress: 'Making its Python environment' })
    await run(uv, ['venv', '--python', '3.12', venv()])
    const gpu = await onGpu()
    setState('installing', { progress: gpu ? 'Installing PyTorch (CUDA)' : 'Installing PyTorch (CPU)' })
    await run(uv, ['pip', 'install', '--python', python(), 'torch', '--index-url', `https://download.pytorch.org/whl/${gpu ? 'cu128' : 'cpu'}`])
    setState('installing', { progress: 'Installing Laya' })
    await run(uv, ['pip', 'install', '--python', python(), 'laya'])
    const { writeFileSync } = await import('node:fs')
    writeFileSync(marker(), JSON.stringify({ at: Date.now(), device: device() }))
    setState('off')
  } catch (err) {
    setState('error', { error: err instanceof Error ? err.message : String(err) })
  }
}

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

async function health(): Promise<{ ready: boolean; loading: boolean; error?: string } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) })
    return r.ok ? ((await r.json()) as { ready: boolean; loading: boolean; error?: string }) : null
  } catch {
    return null
  }
}

/** Start it (and wait until its model is loaded — the first time that includes the weights download). */
function start(): Promise<boolean> {
  if (proc && st.state === 'ready') return Promise.resolve(true)
  if (starting) return starting
  starting = (async () => {
    if (!existsSync(marker())) return false
    // One Laya at a time: one that never got ready goes before another starts (they piled up, one every ~20 minutes).
    if (proc) stopProc()
    setState('starting', { progress: 'Loading Laya' })
    port = await freePort()
    const gpu = await onGpu()
    token = randomBytes(18).toString('hex')
    const env = { ...process.env, HF_HOME: join(root(), 'hf'), HF_HUB_DISABLE_TELEMETRY: '1', PYTHONIOENCODING: 'utf-8' }
    // `--parent`: it ends itself when Stitch is gone (it used to wait for stdin to close, which froze its loading on Windows).
    proc = spawn(python(), [script(), '--port', String(port), '--token', token, '--parent', String(process.pid), '--device', gpu ? 'cuda' : 'cpu'], { cwd: root(), windowsHide: true, env, stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    proc.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-1500)))
    proc.on('close', () => {
      proc = null
      if (st.state !== 'error') setState(existsSync(marker()) ? 'off' : 'missing')
    })
    const until = Date.now() + 20 * MIN
    while (Date.now() < until && proc) {
      const h = await health()
      if (h?.ready) {
        setState('ready')
        return true
      }
      if (h && !h.loading && h.error) {
        setState('error', { error: h.error })
        stopProc()
        return false
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
    if (!proc) setState('error', { error: err.trim().split(/\r?\n/).slice(-2).join(' ') || 'Laya stopped while starting' })
    else {
      // Never got ready: it goes (the next question starts a fresh one).
      stopProc()
      setState('error', { error: 'Laya didn’t finish loading in 20 minutes.' })
    }
    return false
  })().finally(() => {
    starting = null
  })
  return starting
}

function stopProc(): void {
  if (!proc) return
  try {
    proc.stdin?.end()
    if (proc.pid && process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    else proc.kill()
  } catch {
    /* gone */
  }
  proc = null
}

function idle(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    stopProc()
    if (st.state === 'ready') setState('off')
  }, 30 * MIN)
}

/** Laya's answer to one question about how it is now: a probability per option (yes / no for a noul) — or null. */
export async function layaAsk(s: MindState, userName: string, now: number, q: ChoiceQuestion): Promise<Record<string, number> | null> {
  if (!wanted() || !existsSync(marker())) return null
  if (!(await start())) return null
  idle()
  try {
    const r = await fetch(`http://127.0.0.1:${port}/decide`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: choiceState(s, userName, now), questions: { [q.name]: { type: q.type, instructions: q.instructions, ...(q.criteria ? { criteria: q.criteria } : {}) } } }),
      signal: AbortSignal.timeout(60_000)
    })
    if (!r.ok) return null
    const out = (await r.json()) as { probs?: Record<string, Record<string, number>> }
    const probs = out.probs?.[q.name]
    return probs && Object.keys(probs).length ? probs : null
  } catch {
    return null
  }
}

/** What it wants to do with free time, as probabilities per option — or null (not installed / switched off / failed). */
export const layaChoose = (s: MindState, userName: string, now: number): Promise<Record<string, number> | null> => layaAsk(s, userName, now, idleQuestion)

export async function layaControl(action: 'install' | 'start' | 'stop' | 'remove'): Promise<void> {
  if (action === 'install') void install()
  else if (action === 'start') void start()
  else if (action === 'stop') {
    stopProc()
    setState(existsSync(marker()) ? 'off' : 'missing')
  } else if (action === 'remove') {
    stopProc()
    rmSync(root(), { recursive: true, force: true })
    setState('missing')
  }
}

export function shutdownLaya(): void {
  if (idleTimer) clearTimeout(idleTimer)
  stopProc()
}
