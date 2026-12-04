// This PC as a node: the ComfyUI instances it runs on shared GPUs for linked mains (`comfy.start` /
// `comfy.stop` / `comfy.logs`). One per GPU on 127.0.0.1:8290+gpu — another free port when something else
// holds that one (a ComfyUI this node started before Stitch crashed is ended first: it still holds GPU
// memory). When the node user's own Stitch-managed ComfyUI already runs on that GPU it is shared instead of
// starting a second one; a main can't stop that one. Stop waits for the process to exit (state 'stopping'),
// a start while it's stopping runs once it has, and a start that fails (no ComfyUI install, crash on start)
// is reported with its reason and log lines so the main's GPU page shows why.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { NodeService } from '@shared/ipc'
import type { ComfyConnector } from '@shared/types'
import { db } from '../store'
import { launchComfy, processLogs, processState, stopComfy } from '../services/comfy/process'
import { engineCard } from '../services/comfy/engine'
import { gpuStats } from '../gpus'

const COMFY_PORT_BASE = 8290

interface Hooks {
  shares: (gpu: number) => boolean
  nodeName: () => string
  pushServices: () => void
}

let hooks: Hooks = { shares: () => true, nodeName: () => 'this PC', pushServices: () => {} }

export function initNodeComfy(h: Hooks): void {
  hooks = h
}

/** ComfyUI instances this node launched for mains (gpu → connector-like record). */
const comfys = new Map<number, ComfyConnector>()
/** Why the last start on a GPU failed before ComfyUI ran (no install, no free port…). */
const errors = new Map<number, string>()

/** The node user's own Stitch-managed ComfyUI on that GPU, when it's up (shared rather than started twice). */
function ownComfy(gpu: number, orStarting = false): { id: string; port: number; starting: boolean } | null {
  const own = db('connectors').get(`comfy-gpu${gpu}`)
  const st = own?.category === 'comfy' && own.managed ? processState(own.id) : 'stopped'
  return own?.category === 'comfy' && own.managed && (st === 'running' || (orStarting && st === 'starting')) ? { id: own.id, port: own.managed.port, starting: st === 'starting' } : null
}

/** The ComfyUI that serves `gpu` for mains (the node user's own, else the one this node started). */
export function comfyFor(gpu: number): { id: string; port: number } | null {
  const own = ownComfy(gpu)
  if (own) return own
  const ours = comfys.get(gpu)
  return ours ? { id: ours.id, port: ours.managed!.port } : null
}

/** Its port, only while it runs: a crashed or stopped one's port may belong to another program by now. */
export function runningComfyPort(gpu: number): number | undefined {
  const c = comfyFor(gpu)
  return c && processState(c.id) === 'running' ? c.port : undefined
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

function anyPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

/** End a ComfyUI this Stitch profile started on `port` in an earlier run (Stitch crashed and left it behind). */
function endOrphan(port: number): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const yaml = join(app.getPath('userData'), 'comfy_extra_model_paths.yaml').toLowerCase()
  const ps = `Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)"; "$($p.ProcessId)|$($p.CommandLine)" }`
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false)
      for (const line of String(stdout).split(/\r?\n/)) {
        const at = line.indexOf('|')
        if (at < 1) continue
        const pid = Number(line.slice(0, at))
        const cmd = line.slice(at + 1).toLowerCase()
        if (!Number.isInteger(pid) || !/\bmain\.py\b/.test(cmd) || !cmd.includes(`--port ${port}`) || !cmd.includes(yaml)) continue
        console.warn(`[cluster] ending a ComfyUI left over on port ${port} (pid ${pid})`)
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve(true))
        return
      }
      resolve(false)
    })
  })
}

/** Its usual port (8290 + GPU) unless something else holds it. */
async function comfyPort(gpu: number): Promise<number> {
  const preferred = COMFY_PORT_BASE + gpu
  if (await portFree(preferred)) return preferred
  if (await endOrphan(preferred)) {
    for (let i = 0; i < 24; i++) {
      if (await portFree(preferred)) return preferred
      await sleep(250)
    }
  }
  return anyPort()
}

/** Starts in flight per GPU: a second ask (auto-start + a waiting job) joins the first instead of racing it for the port. */
const starting = new Map<number, Promise<void>>()

export function startComfyFor(gpu: number): Promise<void> {
  const inFlight = starting.get(gpu)
  if (inFlight) return inFlight
  const p = startNow(gpu).finally(() => starting.delete(gpu))
  starting.set(gpu, p)
  return p
}

async function startNow(gpu: number): Promise<void> {
  if (!hooks.shares(gpu)) throw new Error(`GPU ${gpu} isn't shared on ${hooks.nodeName()}`)
  if (ownComfy(gpu, true)) return
  const ours = comfys.get(gpu)
  const st = ours ? processState(ours.id) : 'stopped'
  if (st === 'running' || st === 'starting') return
  errors.delete(gpu)
  try {
    // A stopping one keeps its port: launchComfy starts again once it has exited.
    const port = st === 'stopping' && ours ? ours.managed!.port : await comfyPort(gpu)
    const card = (await gpuStats().catch(() => [])).find((g) => g.index === gpu)
    const engine = card ? engineCard(card) : undefined
    const reserveGb = engine?.reserveGb
    const c: ComfyConnector = {
      id: `node-comfy-gpu${gpu}`,
      name: `ComfyUI for linked PC · GPU ${gpu}`,
      category: 'comfy',
      url: `http://127.0.0.1:${port}`,
      roles: [],
      enabled: true,
      createdAt: Date.now(),
      // A Radeon that shares this PC's memory: its ComfyUI keeps to what one program really gets of the card.
      // (with next to nothing set aside: plain loading — dynamic VRAM fails halfway there)
      managed: { cudaDevice: gpu, port, ...(reserveGb ? { reserveGb } : {}), ...(engine?.plain && !engine.hold ? { plain: true } : {}) }
    }
    comfys.set(gpu, c)
    launchComfy(c, () => hooks.pushServices())
  } catch (err) {
    errors.set(gpu, err instanceof Error ? err.message : String(err))
    throw err
  } finally {
    hooks.pushServices()
  }
}

export function stopComfyFor(gpu: number): void {
  errors.delete(gpu)
  const ours = comfys.get(gpu)
  const st = ours ? processState(ours.id) : 'stopped'
  if (ours && (st === 'running' || st === 'starting')) stopComfy(ours.id)
  else if (ownComfy(gpu, true)) throw new Error(`ComfyUI on GPU ${gpu} was started on ${hooks.nodeName()} itself — stop it there.`)
  hooks.pushServices()
}

/** Every ComfyUI this node started for mains (the last main left, role switched, quitting). */
export function stopAllNodeComfy(): void {
  for (const c of comfys.values()) stopComfy(c.id)
  errors.clear()
}

/** The log of the ComfyUI serving `gpu`, plus why its last start failed. */
export function comfyLogs(gpu: number): string[] {
  const c = comfyFor(gpu)
  const logs = c ? processLogs(c.id) : []
  const err = errors.get(gpu)
  return err ? [...logs, `[stitch] ${err}`] : logs
}

/** The line that says why a ComfyUI died (a Python error), else how it exited. */
function crashReason(logs: string[]): string | undefined {
  const lines = logs.filter((l) => !l.startsWith('[stitch] ComfyUI exited'))
  return [...lines].reverse().find((l) => /error|exception|not found|no module|cannot|failed|out of memory|denied|address already in use/i.test(l)) ?? logs[logs.length - 1]
}

/** What each GPU's ComfyUI is doing, for mains (`NodeService`). */
export function comfyServices(): NodeService[] {
  const gpus = new Set<number>([...comfys.keys(), ...errors.keys()])
  // The node user's own ComfyUI that a main is sharing.
  for (const c of db('connectors').list()) {
    if (c.category === 'comfy' && c.managed?.cudaDevice !== undefined && ['running', 'starting'].includes(processState(c.id))) gpus.add(c.managed.cudaDevice)
  }
  const out: NodeService[] = []
  for (const gpu of gpus) {
    if (!hooks.shares(gpu)) continue
    const own = ownComfy(gpu, true)
    if (own && !(comfys.get(gpu) && ['running', 'starting'].includes(processState(comfys.get(gpu)!.id)))) {
      out.push({ kind: 'comfy', gpu, state: own.starting ? 'starting' : 'running', own: true })
      continue
    }
    const c = comfys.get(gpu)
    const st = c ? processState(c.id) : 'stopped'
    const err = errors.get(gpu)
    if (err && st !== 'running' && st !== 'starting') {
      out.push({ kind: 'comfy', gpu, state: 'error', error: err, log: comfyLogs(gpu).slice(-8) })
      continue
    }
    if (!c) continue
    if (st === 'crashed') {
      const logs = processLogs(c.id)
      out.push({ kind: 'comfy', gpu, state: 'crashed', error: crashReason(logs), log: logs.slice(-8) })
    } else out.push({ kind: 'comfy', gpu, state: st })
  }
  return out
}
