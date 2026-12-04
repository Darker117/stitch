// Launch and supervise ComfyUI processes that Stitch owns (e.g. one per GPU).
import { app } from 'electron'
import { spawn, type ChildProcess, execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ComfyConnector } from '@shared/types'
import { getSettings } from '../../settings'
import { detectStabilityMatrix } from '../system'
import { basesForComfy, comfyYamlFor, MODEL_EXT, modelBases, modelRoots } from '../models/home'
import { bundledArgs, bundledComfy, engineOnCpu, externalComfyDir } from './engine'

/** 'stopping' = asked to stop, the process hasn't exited yet (it still holds its port and GPU memory). */
export type ProcState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed'

interface Proc {
  child: ChildProcess
  state: ProcState
  logs: string[]
  onState: () => void
  /** A launch asked for while it was still stopping: runs once it has exited. */
  relaunch?: () => void
}

const procs = new Map<string, Proc>()
const MAX_LOG = 600

export function processState(id: string): ProcState {
  return procs.get(id)?.state ?? 'stopped'
}

export function processLogs(id: string): string[] {
  return procs.get(id)?.logs ?? []
}

type StateHook = (id: string, state: ProcState, was: ProcState, logs: string[]) => void
const stateHooks: StateHook[] = []
/**
 * Hear a Stitch-run ComfyUI come up ('running') or exit ('crashed' / 'stopped'); `was` = 'starting' on a crash means
 * it died while it started (the studio apps roll back a node pack update that does that).
 */
export function onProcState(fn: StateHook): void {
  stateHooks.push(fn)
}
function told(id: string, state: ProcState, was: ProcState, logs: string[]): void {
  for (const h of stateHooks) {
    try {
      h(id, state, was, logs)
    } catch (err) {
      console.warn('[comfy] process state hook', err instanceof Error ? err.message : err)
    }
  }
}

/** The ComfyUI Stitch runs: its own (`engine.ts`) once installed, else the one in Settings / Stability Matrix's. */
export function comfyDir(): string | undefined {
  return bundledComfy()?.dir ?? externalComfyDir()
}

/**
 * Where that ComfyUI keeps custom_nodes/, models/, input/, output/ and user/: its own folder, or for Stitch's ComfyUI
 * the engine's data folder (`--base-directory`, so they outlive updates).
 */
export function comfyHome(): string | undefined {
  return bundledComfy()?.data ?? externalComfyDir()
}

function pythonFor(dir: string): string {
  const b = bundledComfy()
  if (b && b.dir === dir) return b.python
  for (const p of [join(dir, 'venv', 'Scripts', 'python.exe'), join(dir, 'venv', 'bin', 'python'), join(dir, '..', 'python_embeded', 'python.exe')]) {
    if (existsSync(p)) return p
  }
  return 'python'
}

/**
 * Write an extra_model_paths.yaml pointing ComfyUI at every models folder
 * Stitch knows beyond the ones ComfyUI already reads from its own yaml: the
 * chosen folder, Stitch's default download folder (<userData>/models) and any
 * folder the user installed into, and the folders of Stability Matrix's that
 * its own yaml leaves out. Folders that don't exist yet are listed too —
 * ComfyUI notices them once a download creates them, no restart needed.
 */
export function extraModelPathsFile(): string | undefined {
  const bases = basesForComfy(
    modelBases()
      .filter((b) => b.kind !== 'comfyui' && (b.kind === 'app' || existsSync(b.dir)))
      .map((b) => b.dir)
  )
  const nodes = comfyNodesDir()
  const more = extraNodeDirs().filter((d) => existsSync(d))
  if (!bases.length && !nodes && !more.length) return undefined
  const file = join(app.getPath('userData'), 'comfy_extra_model_paths.yaml')
  // Stitch's own ComfyUI nodes (resources/comfy-nodes: the split across GPUs) load from where Stitch keeps them —
  // nothing is written into the user's ComfyUI folder. So do the studio apps' node packs (~/.stitch/studio-apps/nodes).
  let extra = nodes ? `stitch_nodes:\n  custom_nodes: ${JSON.stringify(nodes.replace(/\\/g, '/'))}\n` : ''
  more.forEach((d, i) => (extra += `stitch_app_nodes_${i + 1}:\n  custom_nodes: ${JSON.stringify(d.replace(/\\/g, '/'))}\n`))
  writeFileSync(file, (bases.length ? comfyYamlFor(bases) : '') + extra)
  return file
}

let extraNodeDirs: () => string[] = () => []
/** More custom_nodes folders the ComfyUIs Stitch runs load (the studio apps' node packs). */
export function setExtraNodeDirs(fn: () => string[]): void {
  extraNodeDirs = fn
}

/** Stitch's own ComfyUI nodes, shipped with it. */
export function comfyNodesDir(): string | undefined {
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'comfy-nodes')] : [join(app.getAppPath(), 'resources', 'comfy-nodes'), join(__dirname, '../../resources/comfy-nodes')]
  return dirs.find((d) => existsSync(join(d, 'stitch_split', '__init__.py')))
}

/** Scan every models folder on disk (used when ComfyUI is offline). */
export function scanModelsDir(folder: string): string[] {
  const out = new Set<string>()
  const walk = (d: string, prefix: string, depth: number): void => {
    if (!existsSync(d) || depth > 3) return
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(d, e.name), `${prefix}${e.name}/`, depth + 1)
      else if (MODEL_EXT.test(e.name)) out.add(prefix + e.name)
    }
  }
  for (const r of modelRoots()) if (r.folder === folder) walk(r.dir, '', 0)
  return [...out].sort()
}

export function launchComfy(c: ComfyConnector, onState: () => void): void {
  const existing = procs.get(c.id)
  if (existing && (existing.state === 'running' || existing.state === 'starting')) return
  // Still shutting down: start again once it's gone, so two never hold the same port / GPU.
  if (existing?.state === 'stopping') {
    existing.relaunch = () => launchComfy(c, onState)
    return
  }
  const dir = comfyDir()
  if (!dir) throw new Error("Stitch's ComfyUI isn't set up yet — Settings → GPUs → ComfyUI sets it up.")
  const port = c.managed?.port ?? Number(new URL(c.url).port || 8188)
  const args = ['main.py', '--listen', '127.0.0.1', '--port', String(port), '--disable-auto-launch']
  if (bundledComfy()?.dir === dir) args.push(...bundledArgs())
  else {
    const sm = detectStabilityMatrix()
    // ComfyUI Manager (custom nodes from ComfyUI's own menu, on Stitch's ComfyUI page): as Stability Matrix launches it, unless set.
    const manager = getSettings().comfyManager
    const smArgs = (sm?.launchArgs ?? ['--preview-method', 'auto', '--use-pytorch-cross-attention']).filter((a) => manager !== false || a !== '--enable-manager')
    args.push(...smArgs)
    if (manager === true && !args.includes('--enable-manager')) args.push('--enable-manager')
  }
  if (!args.includes('--preview-method')) args.push('--preview-method', 'auto')
  // Stitch's own ComfyUI on a PyTorch no GPU here can run — the processor's build (a PC without a card for it), one
  // that didn't see the card when it was checked, one for another vendor's cards: told so. Without `--cpu` ComfyUI asks
  // PyTorch for a GPU and stops when there is none (it never started on a PC without an NVIDIA card).
  const onCpu = bundledComfy()?.dir === dir && engineOnCpu()
  if (onCpu) {
    if (!args.includes('--cpu')) args.push('--cpu')
  }
  // Its own GPU first (ComfyUI's default device), then the ones it may borrow for a clip (`managed.alsoGpus`).
  else if (c.managed?.cudaDevice !== undefined) args.push('--cuda-device', [c.managed.cudaDevice, ...(c.managed.alsoGpus ?? [])].join(','))
  // A card that shares the PC's memory: PyTorch counts what it could borrow as the card's too — ComfyUI leaves that
  // unused beyond what Settings → GPUs lets models borrow (`managed.reserveGb`, Stitch's own PyTorch only).
  // STITCH_COMFY_ARGS (dev: measuring on a real card): more options for the ComfyUIs Stitch runs — they win over Stitch's own.
  const more = (process.env.STITCH_COMFY_ARGS ?? '').split(/\s+/).filter(Boolean)
  args.push(...more)
  if (!onCpu && c.managed?.reserveGb && bundledComfy()?.dir === dir && !args.includes('--reserve-vram')) args.push('--reserve-vram', String(c.managed.reserveGb))
  // Such a card with a lot set aside: its ComfyUI takes the card's own memory in blocks before a render
  // (`resources/comfy-nodes/stitch_card`, asked by `comfy/card.ts`) and PyTorch serves everything from them — which
  // only ComfyUI's plain model loading uses; its dynamic VRAM asks the driver itself, and with the whole card to plan
  // with nothing needs streaming anyway.
  const holdsCard = !onCpu && !!c.managed?.card && bundledComfy()?.dir === dir
  // Such a card with next to nothing set aside (`managed.plain`): everything it holds is borrowed from the PC, and
  // dynamic VRAM fails there once AMD's runtime calls nothing free — at half of what PyTorch counts (`engineCard`).
  const plain = holdsCard || (!onCpu && !!c.managed?.plain && bundledComfy()?.dir === dir)
  if (plain && !more.some((a) => /^--(disable-dynamic-vram|highvram|gpu-only|novram|lowvram)$/.test(a))) args.push('--disable-dynamic-vram')
  // Renders land in the temp folder until Stitch has them (`comfy/outputs.ts`), and ComfyUI empties its temp folder
  // whenever it starts or stops: each instance gets its own, so one starting never deletes another's render.
  if (!args.includes('--temp-directory')) args.push('--temp-directory', join(app.getPath('userData'), 'comfy-temp', c.id.replace(/[^\w.-]+/g, '_')))
  // Runs made on the ComfyUI page save to ComfyUI's output folder: Stitch's own, so they never land in Stability
  // Matrix's Images — their files move into the library when they finish (`canvas.ts`).
  if (!args.includes('--output-directory')) args.push('--output-directory', join(app.getPath('userData'), 'comfy-output', c.id.replace(/[^\w.-]+/g, '_')))
  // ComfyUI already reads its own extra_model_paths.yaml (Stability Matrix's
  // shared Models folder); add Stitch's folders on top.
  const extra = extraModelPathsFile()
  if (extra) args.push('--extra-model-paths-config', extra)

  // ComfyUI Manager restarts ComfyUI by itself (an extension's dependencies installed at start, its Restart button)
  // with os.execv — on Windows a new process while the one Stitch holds exits 0, so Stitch counted it stopped and the
  // new one ran on its port unwatched (and outlived Stitch). As under comfy-cli, `__COMFY_CLI_SESSION__` makes it
  // leave `<session>.reboot` and exit instead, and Stitch starts it again.
  const session = join(app.getPath('userData'), 'comfy-temp', `${c.id.replace(/[^\w.-]+/g, '_')}.session`)
  mkdirSync(join(session, '..'), { recursive: true })
  rmSync(`${session}.reboot`, { force: true })

  const child = spawn(pythonFor(dir), args, {
    cwd: dir,
    // STITCH_SPLIT_DATA: what the split across GPUs measured on this PC, in Stitch's folder (not the ComfyUI install's)
    env: { ...process.env, PYTHONUNBUFFERED: '1', CUDA_DEVICE_ORDER: 'PCI_BUS_ID', STITCH_SPLIT_DATA: join(app.getPath('userData'), 'data', 'comfy-split.json'), __COMFY_CLI_SESSION__: session, GIT_PYTHON_REFRESH: 'quiet', ...(holdsCard ? { STITCH_CARD: '1' } : {}) },
    windowsHide: true
  })
  const proc: Proc = { child, state: 'starting', logs: [], onState }
  procs.set(c.id, proc)
  const log = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      proc.logs.push(line)
      if (/To see the GUI go to|Starting server/i.test(line) && proc.state === 'starting') {
        proc.state = 'running'
        onState()
        told(c.id, 'running', 'starting', proc.logs)
      }
    }
    if (proc.logs.length > MAX_LOG) proc.logs.splice(0, proc.logs.length - MAX_LOG)
  }
  child.stdout?.on('data', log)
  child.stderr?.on('data', log)
  // Python missing or not startable: no 'exit' follows.
  child.on('error', (err) => {
    proc.logs.push(`[stitch] Couldn't start ComfyUI: ${err.message}`)
    if (child.exitCode === null && child.pid === undefined) {
      proc.state = 'crashed'
      onState()
    }
  })
  child.on('exit', (code) => {
    if (code === 0 && proc.state !== 'stopping' && procs.get(c.id) === proc && existsSync(`${session}.reboot`)) {
      proc.state = 'stopped'
      proc.logs.push('[stitch] ComfyUI Manager asked for a restart — starting ComfyUI again')
      try {
        launchComfy(c, onState)
        procs.get(c.id)?.logs.unshift(...proc.logs.slice(-200))
      } catch (err) {
        proc.logs.push(`[stitch] ${err instanceof Error ? err.message : String(err)}`)
        onState()
      }
      return
    }
    const was = proc.state
    proc.state = code === 0 || proc.state === 'stopped' || proc.state === 'stopping' ? 'stopped' : 'crashed'
    proc.logs.push(`[stitch] ComfyUI exited with code ${code}`)
    onState()
    if (procs.get(c.id) === proc) told(c.id, proc.state, was, proc.logs)
    const again = proc.relaunch
    proc.relaunch = undefined
    if (again && procs.get(c.id) === proc) {
      try {
        again()
      } catch (err) {
        proc.logs.push(`[stitch] ${err instanceof Error ? err.message : String(err)}`)
        onState()
      }
    }
  })
  onState()
}

export function stopComfy(id: string): void {
  const p = procs.get(id)
  if (!p) return
  p.relaunch = undefined
  if (p.child.exitCode !== null || p.state === 'stopping') return
  p.state = 'stopping'
  p.onState()
  if (process.platform === 'win32' && p.child.pid) execFile('taskkill', ['/pid', String(p.child.pid), '/T', '/F'], () => {})
  else p.child.kill('SIGTERM')
}

export function stopAllComfy(): void {
  for (const id of procs.keys()) stopComfy(id)
}
