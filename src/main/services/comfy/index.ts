import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { ComfyStatus } from '@shared/ipc'
import type { ComfyConnector, GenKind } from '@shared/types'
import { emit, handle } from '../../ipc'
import { getSettings, onSettingsChanged, updateSettings } from '../../settings'
import { db } from '../../store'
import { registerTester } from '../connectors'
import { comfyPlan, enabledGpus, remotePool, type Device } from '../gpu'
import { isLinked, nodeLink, setWantedRemoteComfy } from '../../cluster'
import { shortGpuName } from '@shared/gpus'
import { detectGpus } from '../system'
import { gpusChanged, gpuStats } from '../../gpus'
import { ComfyClient } from './client'
import { attachInstance, cancel, cancelWhere, clearFinished, dismissJobs, graphFor, initJobs, instanceLost, knownModels, listJobs, listRecipes, pickedOn, pump, refreshModels, submit, waitFor, type Instance } from './jobs'
import { extraModelPathsFile, launchComfy, processLogs, processState, stopAllComfy, stopComfy } from './process'
import { HELPER_FILES, RECIPES } from './recipes'
import { cardGone } from './card'
import { cancelEngineWork, checkEngineUpdate, checkOwnRoom, checkTorchUpdate, engineCard, engineChanged, enginePlaces, engineStatus, initEngine, installEngine, openEngineFolder, removeEngine, rollbackEngine, rollbackTorch, setEngineHooks, shutdownEngine, updateEngine, updateTorch, wantsAutoStart, type EngineCard } from './engine'
import { exposeStatus, initExpose, shutdownExpose } from './expose'
import { copiesOf, deleteComfyCopies, sweepStitchOutputs } from './outputs'
import { setCopyCleaner } from '../assets'

const instances = new Map<string, Instance>()

function comfyConnectors(): ComfyConnector[] {
  return db('connectors').list().filter((c): c is ComfyConnector => c.category === 'comfy')
}

/** Keep the instance map in sync with the connectors collection. */
function sync(): void {
  const current = comfyConnectors()
  for (const c of current) {
    const inst = instances.get(c.id)
    if (!inst) {
      // Fresh clientId per session: ComfyUI drops a reused id when the old socket closes.
      const client = new ComfyClient(c.url)
      const created: Instance = { connector: c, client, online: false, models: {}, modelsAt: 0, queueRemaining: 0 }
      instances.set(c.id, created)
      attachInstance(created)
      if (c.enabled) client.connect()
    } else {
      if (inst.connector.url !== c.url) {
        inst.client.close()
        inst.client.url = c.url
        if (c.enabled) inst.client.connect()
      } else if (c.enabled && !inst.connector.enabled) inst.client.connect()
      else if (!c.enabled && inst.connector.enabled) inst.client.close()
      inst.connector = c
    }
  }
  for (const [id, inst] of instances) {
    if (!current.some((c) => c.id === id)) {
      inst.client.close()
      instanceLost(inst)
      instances.delete(id)
    }
  }
}

/** A node's ComfyUI service as the node reports it over the link. */
function remoteService(c: ComfyConnector): ReturnType<NonNullable<ReturnType<typeof nodeLink>>['service']> {
  const l = c.node ? nodeLink(c.node.node) : undefined
  return l?.online ? l.service('comfy', c.node!.gpu) : undefined
}

/** A node's ComfyUI as the job queue sees it: its state comes from the node over the link. */
function remoteState(c: ComfyConnector): ComfyStatus['processState'] {
  const svc = remoteService(c)
  if (!svc) return 'stopped'
  return svc.state === 'installing' ? 'starting' : svc.state === 'error' ? 'crashed' : svc.state
}

/** The line that says why a ComfyUI on this PC died. */
function crashLine(logs: string[]): string | undefined {
  const lines = logs.filter((l) => !l.startsWith('[stitch] ComfyUI exited'))
  return [...lines].reverse().find((l) => /error|exception|not found|no module|cannot|failed|out of memory|denied|address already in use/i.test(l)) ?? logs[logs.length - 1]
}

function statusOf(inst: Instance): ComfyStatus {
  const remote = inst.connector.node
  const managed = !!inst.connector.managed || !!remote
  const ps = remote ? remoteState(inst.connector) : processState(inst.connector.id)
  const link = remote ? nodeLink(remote.node) : undefined
  // Why it isn't running, with its last lines (a node's come from the node).
  const svc = remote ? remoteService(inst.connector) : undefined
  const logs = !remote && managed && ps === 'crashed' ? processLogs(inst.connector.id) : undefined
  const failure = remote ? (svc?.state === 'crashed' || svc?.state === 'error' ? { error: svc.error, log: svc.log } : undefined) : logs ? { error: crashLine(logs), log: logs.slice(-8) } : undefined
  return {
    ...(failure ?? {}),
    ...(svc?.own ? { nodeOwned: true } : {}),
    node: remote ? { id: remote.node, name: link?.rec.name ?? 'Linked PC', gpu: remote.gpu } : undefined,
    connectorId: inst.connector.id,
    name: inst.connector.name,
    url: inst.connector.url,
    online: inst.online,
    managed,
    processState: managed ? ps : 'external',
    gpu: inst.gpu,
    vramTotal: inst.vramTotal,
    vramFree: inst.vramFree,
    ...(inst.sharedMem ? { sharedMem: true } : {}),
    queueRemaining: inst.queueRemaining,
    version: inst.version
  }
}

export function comfyStatuses(): ComfyStatus[] {
  return [...instances.values()].map(statusOf)
}

let lastSig = ''
/** When each offline ComfyUI was last asked (an idle one that isn't there is asked every 10 s, not every 2.5 s). */
const lastTry = new Map<string, number>()
/** Status polls missed in a row per instance (one slow answer isn't a ComfyUI gone). */
const misses = new Map<string, number>()

async function poll(): Promise<void> {
  sync()
  const wanted = listJobs().some((j) => j.status === 'queued' || j.status === 'running')
  await Promise.all(
    [...instances.values()].map(async (inst) => {
      if (!inst.connector.enabled) {
        inst.online = false
        return
      }
      const was = inst.online
      // Nothing waits for it and it isn't starting: no need to knock every 2.5 s.
      const starting = !inst.connector.node && processState(inst.connector.id) === 'starting'
      if (!was && !wanted && !starting && Date.now() - (lastTry.get(inst.connector.id) ?? 0) < 10_000) return
      lastTry.set(inst.connector.id, Date.now())
      try {
        const stats = await inst.client.systemStats()
        const dev = stats.devices?.[0]
        inst.online = true
        inst.gpu = dev?.name?.replace(/^cuda:\d+\s*/, '').replace(/\s*:\s*cudaMallocAsync$/, '')
        // A Radeon that shares the PC's memory: ComfyUI counts more than it can really hold there (`comfyCap`).
        const cap = dev ? comfyCap(inst.connector) : undefined
        inst.vramTotal = cap && dev ? Math.min(dev.vram_total, cap) : dev?.vram_total
        inst.vramFree = cap && dev ? Math.max(0, Math.min(dev.vram_free, cap - Math.max(0, dev.vram_total - dev.vram_free))) : dev?.vram_free
        inst.sharedMem = sharesMemory(inst.connector)
        inst.version = stats.system?.comfyui_version
        inst.argv = Array.isArray(stats.system?.argv) ? stats.system.argv : undefined
        if (!inst.client.connected) inst.client.connect()
        if (!was) {
          await refreshModels(inst, true)
          pump()
        }
        misses.delete(inst.connector.id)
      } catch {
        // One slow answer (ComfyUI busy loading a big model, a busy tunnel to a linked PC) isn't gone: three in a row,
        // or its socket closed too.
        const n = (misses.get(inst.connector.id) ?? 0) + 1
        misses.set(inst.connector.id, n)
        if (was && n < 3 && inst.client.connected) return
        inst.online = false
        cardGone(inst.connector.id)
        if (was) instanceLost(inst)
      }
    })
  )
  wakeRemote()
  const statuses = comfyStatuses()
  const sig = JSON.stringify(statuses.map((s) => [s.connectorId, s.online, s.processState, s.queueRemaining, s.gpu, Math.round((s.vramFree ?? 0) / 2 ** 28), s.error, s.nodeOwned]))
  if (sig !== lastSig) {
    lastSig = sig
    emit('comfy:status', statuses)
  }
}

/**
 * Restart this PC's running Stitch-managed ComfyUIs (they share one custom_nodes folder), e.g. after an extension was
 * installed. Returns the ones restarted.
 */
export function restartLocalComfy(): string[] {
  const out: string[] = []
  for (const inst of instances.values()) {
    const c = inst.connector
    if (c.node || !c.managed || processState(c.id) !== 'running') continue
    stopComfy(c.id)
    launchComfy(c, () => void poll())
    out.push(c.id)
  }
  void poll()
  return out
}

/**
 * `restartLocalComfy` once the renders running on those ComfyUIs are done (≤ 15 min; a restart would lose them) — e.g.
 * after a model folder was added. False when none of them runs.
 */
export function restartLocalComfyWhenIdle(): boolean {
  const mine = (): Instance[] => [...instances.values()].filter((i) => !i.connector.node && i.connector.managed && processState(i.connector.id) === 'running')
  if (!mine().length) return false
  const until = Date.now() + 15 * 60_000
  const tick = (): void => {
    if (mine().some((i) => i.online && i.queueRemaining > 0) && Date.now() < until) return void setTimeout(tick, 2000)
    restartLocalComfy()
  }
  tick()
  return true
}

/** Start a Stitch-run ComfyUI on this PC that crashed again — once what made it crash was put right. */
export function relaunchCrashedComfy(id: string): boolean {
  const c = instances.get(id)?.connector
  if (!c || c.node || !c.managed || c.enabled === false || processState(id) !== 'crashed') return false
  launchComfy(c, () => void poll())
  void poll()
  return true
}

export function allInstances(): Instance[] {
  return [...instances.values()]
}

/**
 * A ComfyUI on this PC that answers (Stitch's own first) — starting Stitch's own when none does, for the studio apps
 * that run on it. `starting`: one was started, ask again in a moment.
 */
export function ensureLocalComfy(): { inst?: Instance; starting: boolean } {
  const local = [...instances.values()].filter((i) => !i.connector.node)
  const up = local.filter((i) => i.online).sort((a, b) => Number(!!b.connector.managed) - Number(!!a.connector.managed))[0]
  if (up) return { inst: up, starting: false }
  const c = local.map((i) => i.connector).find((x) => x.managed && x.enabled !== false)
  if (!c) return { starting: false }
  const st = processState(c.id)
  if (st === 'stopped' || st === 'crashed') launchComfy(c, () => void poll())
  void poll()
  return { starting: true }
}

/**
 * Jobs are waiting: start a linked node's ComfyUI that is stopped (at most every 30 s per instance) — only for
 * jobs it would take, and after the user stopped it by hand only for jobs queued since.
 */
const woken = new Map<string, number>()
/** Stopped from this PC's UI (connector id → when): no waking it for jobs that were already queued. */
const stoppedByHand = new Map<string, number>()
function wakeRemote(): void {
  const queued = listJobs().filter((j) => j.status === 'queued' && !j.promptId && j.waiting !== 'models' && !j.here)
  if (!queued.length) return
  for (const inst of instances.values()) {
    const n = inst.connector.node
    if (!n || inst.online || !inst.connector.enabled) continue
    const roles = inst.connector.roles
    const since = stoppedByHand.get(inst.connector.id) ?? 0
    // …or a job that picked a model only this PC has (`pickedOn`), whatever its GPU's role
    if (!queued.some((j) => (!roles.length || roles.includes(j.kind) || j.pin === inst.connector.id || pickedOn(j).some((i) => i.connector.id === inst.connector.id)) && j.createdAt > since)) continue
    const l = nodeLink(n.node)
    if (!l?.online || remoteState(inst.connector) !== 'stopped' || Date.now() - (woken.get(inst.connector.id) ?? 0) < 30_000) continue
    woken.set(inst.connector.id, Date.now())
    void l.call('comfy.start', { gpu: n.gpu }).catch((err: Error) => console.warn('[comfy] could not start on', l.rec.name, err.message))
  }
}

function remoteComfy(id: string): { link: NonNullable<ReturnType<typeof nodeLink>>; gpu: number } | null {
  const c = db('connectors').get(id)
  if (c?.category !== 'comfy' || !c.node) return null
  const link = nodeLink(c.node.node)
  if (!link) throw new Error('That PC is no longer linked')
  return { link, gpu: c.node.gpu }
}

export function registerComfy(): void {
  initJobs(allInstances)
  // Deleting an image's file in Stitch deletes ComfyUI's copy of it too (here and on linked PCs).
  setCopyCleaner((assets) => {
    const found = copiesOf(assets)
    return () => deleteComfyCopies(found)
  })
  // Renders earlier versions left in ComfyUI's output folder (Stability Matrix's Images) go to the Recycle Bin once
  // things have settled, and any that couldn't be removed right after download later on.
  const sweep = (): void => void sweepStitchOutputs(() => listJobs().some((j) => j.status === 'queued' || j.status === 'running')).catch(() => {})
  setTimeout(sweep, 5 * 60_000).unref()
  setInterval(sweep, 60 * 60_000).unref()
  sync()
  void poll()
  setInterval(() => void poll(), 2500)

  registerTester('comfy', async (c) => {
    const client = new ComfyClient((c as ComfyConnector).url)
    const stats = await client.systemStats()
    const dev = stats.devices?.[0]?.name ?? 'unknown device'
    return { ok: true, message: `ComfyUI ${stats.system?.comfyui_version ?? ''} on ${dev}` }
  })

  registerEngine()
  handle('comfy:status', () => comfyStatuses())
  handle('comfy:launch', async (id) => {
    const c = db('connectors').get(id)
    if (!c || c.category !== 'comfy') throw new Error('ComfyUI connector not found')
    stoppedByHand.delete(id)
    const r = remoteComfy(id)
    if (r) {
      if (!r.link.online) throw new Error(`${r.link.rec.name} is offline`)
      await r.link.call('comfy.start', { gpu: r.gpu }, 60_000)
    } else launchComfy(c, () => void poll())
    void poll()
  })
  handle('comfy:stop', async (id) => {
    stoppedByHand.set(id, Date.now())
    const r = remoteComfy(id)
    if (r) {
      if (!r.link.online) throw new Error(`${r.link.rec.name} is offline`)
      await r.link.call('comfy.stop', { gpu: r.gpu })
    } else stopComfy(id)
    void poll()
  })
  handle('comfy:logs', async (id) => {
    const r = remoteComfy(id)
    if (!r) return processLogs(id)
    return r.link.online ? r.link.call<string[]>('comfy.logs', { gpu: r.gpu }) : [`${r.link.rec.name} is offline.`]
  })
  handle('comfy:models', async (folder) => {
    const online = allInstances().filter((i) => i.online)
    for (const i of online) await refreshModels(i)
    // A runtime's own files (LatentSync's UNet, Whisper and VAE under checkpoints/LatentSync-1.6/) are no checkpoint to pick.
    return (knownModels()[folder] ?? []).filter((f) => !HELPER_FILES.test(f))
  })
  handle('gpu:list', () => detectGpus())
  handle('gpu:apply', () => applyGpuLayout())
  handle('gpu:splitStatus', async () => {
    const inst = allInstances().find((i) => i.online && !i.connector.node && i.connector.managed?.alsoGpus?.length)
    if (!inst) return null
    try {
      const r = await fetch(`${inst.connector.url.replace(/\/+$/, '')}/stitch/split`, { signal: AbortSignal.timeout(3000) })
      if (!r.ok) return null
      const j = (await r.json()) as { gpus?: string[]; measured?: Record<string, Record<string, number>> }
      return { gpus: j.gpus ?? [], measured: j.measured ?? {} }
    } catch {
      return null
    }
  })

  handle('gen:recipes', () => listRecipes())
  // A phone catching up after a reconnect: whether the list changed since `sig` (it's ~100 KB a read). `null` asks
  // only for the signature; a different one gets the list too.
  handle('gen:recipesIf', (sig) => {
    const recipes = listRecipes()
    const now = createHash('sha1').update(JSON.stringify(recipes)).digest('hex').slice(0, 16)
    return sig === null || sig === undefined || now === sig ? { sig: now } : { sig: now, recipes }
  })
  handle('gen:submit', (req) => submit(req))
  handle('gen:cancel', (id) => cancel(id))
  handle('gen:cancelWhere', (origin, also) => cancelWhere(origin, also ?? []))
  handle('gen:jobs', () => listJobs())
  handle('gen:clearFinished', () => clearFinished())
  handle('gen:dismiss', (ids) => dismissJobs(ids))
  handle('gen:graph', (req, connectorId) => graphFor(req, connectorId))
  handle('gen:wait', (id) => waitFor(id))
}

// STITCH_COMFY_BASE_PORT: dev test profiles keep clear of the ComfyUIs the real Stitch runs on 8190+.
const MANAGED_BASE_PORT = Number(process.env.STITCH_COMFY_BASE_PORT) || 8190

/** Stitch's own ComfyUI (`engine.ts`): its channels, and what it needs from the queue. */
function registerEngine(): void {
  setEngineHooks({
    installed: async () => {
      // Stitch runs it: one ComfyUI per GPU the layout gives work (one on the CPU without an NVIDIA GPU).
      if (!getSettings().gpu.managed) updateSettings({ gpu: { managed: true } })
      await applyGpuLayout({ launch: wantsAutoStart() })
      // Ones still running another ComfyUI's code move over once their renders are done.
      restartLocalComfyWhenIdle()
    },
    restartWhenIdle: () => void restartLocalComfyWhenIdle(),
    stopAll: async () => {
      const mine = comfyConnectors().filter((c) => c.managed && !c.node)
      const running = mine.filter((c) => processState(c.id) === 'running' || processState(c.id) === 'starting').map((c) => c.id)
      for (const c of mine) stopComfy(c.id)
      const until = Date.now() + 30_000
      while (mine.some((c) => processState(c.id) !== 'stopped' && processState(c.id) !== 'crashed') && Date.now() < until) await new Promise((r) => setTimeout(r, 300))
      void poll()
      return running
    },
    startAgain: (ids) => {
      for (const c of comfyConnectors()) if (ids.includes(c.id)) launchComfy(c, () => void poll())
      void poll()
    },
    rendering: () => listJobs().some((j) => j.status === 'queued' || j.status === 'running'),
    models: () => knownModels(),
    recipes: () => {
      const info = new Map(listRecipes().map((r) => [r.id, r]))
      return RECIPES.map((r) => ({ id: r.id, build: (p, m) => r.build(p as never, m as never) as unknown as { nodes: Record<string, unknown> }, params: r.params, available: !!info.get(r.id)?.available }))
    },
    extraModelPaths: () => extraModelPathsFile(),
    currentInfo: async () => {
      const inst = allInstances().find((i) => i.online && !i.connector.node)
      if (!inst) return undefined
      const r = await fetch(`${inst.connector.url.replace(/\/+$/, '')}/object_info`, { signal: AbortSignal.timeout(30_000) })
      return r.ok ? ((await r.json()) as Record<string, unknown>) : undefined
    },
    expose: () => exposeStatus(),
    relaunchWith: () => syncSplitGpus()
  })
  initEngine()
  initExpose(() => allInstances(), () => engineChanged())
  // Switched between Stitch's ComfyUI and the user's own: the running ones move over once their renders are done.
  let use = getSettings().comfyEngine?.use
  onSettingsChanged((s) => {
    if (s.comfyEngine?.use === use) return
    use = s.comfyEngine?.use
    restartLocalComfyWhenIdle()
    engineChanged()
  })
  handle('comfyEngine:status', () => engineStatus())
  handle('comfyEngine:install', (opts) => installEngine(opts ?? {}))
  handle('comfyEngine:cancel', () => cancelEngineWork())
  handle('comfyEngine:checkUpdate', () => checkEngineUpdate())
  handle('comfyEngine:update', (version) => updateEngine(version ?? undefined))
  handle('comfyEngine:rollback', () => rollbackEngine())
  handle('comfyEngine:checkTorch', () => checkTorchUpdate())
  handle('comfyEngine:updateTorch', () => updateTorch())
  handle('comfyEngine:rollbackTorch', () => rollbackTorch())
  handle('comfyEngine:checkCard', () => checkOwnRoom(true))
  handle('comfyEngine:remove', (opts) => removeEngine(opts ?? {}))
  handle('comfyEngine:places', () => enginePlaces())
  handle('comfyEngine:openFolder', () => openEngineFolder())
  handle('setup:folders', (opts) => {
    const patch: Parameters<typeof updateSettings>[0] = {}
    if (opts.modelsDir) {
      mkdirSync(opts.modelsDir, { recursive: true })
      patch.modelsDir = opts.modelsDir
    }
    if (opts.voiceStudioDir) {
      mkdirSync(opts.voiceStudioDir, { recursive: true })
      patch.voiceStudio = { dir: opts.voiceStudioDir }
    }
    updateSettings(patch)
  })
}

const isNvidia = (g: { vendor?: string }): boolean => (g.vendor ?? 'nvidia') === 'nvidia'

/** A ComfyUI that renders video also sees this PC's other enabled GPUs, to borrow them for a clip (jobs.ts splitPartners). */
function splitGpusFor(gpu: number, roles: GenKind[], local: number[]): number[] {
  return getSettings().gpu.videoSplit !== 'off' && (!roles.length || roles.includes('video')) ? local.filter((g) => g !== gpu) : []
}

/**
 * A card that shares the PC's memory: what its ComfyUI must leave unused of what PyTorch counts there, so models keep to
 * the card's own memory plus what Settings → GPUs lets it borrow (`managed.reserveGb` → `--reserve-vram`).
 */
async function cardByGpu(): Promise<Map<number, EngineCard>> {
  const out = new Map<number, EngineCard>()
  localCaps.clear()
  localShared.clear()
  gpusChanged() // what a card's ComfyUI may hold follows the settings and the engine's check: a fresh look
  for (const g of await gpuStats().catch(() => [])) {
    const card = engineCard(g)
    if (card) out.set(g.index, card)
    if (g.memComfy) localCaps.set(g.index, g.memComfy)
    if (g.integrated) localShared.add(g.index)
  }
  return out
}

/** Bytes this PC's ComfyUIs can really hold per card, where that's less than what they count (`GpuLive.memComfy`). */
const localCaps = new Map<number, number>()

/** The same for any ComfyUI: this PC's, or a linked PC's (its own Stitch says). */
function comfyCap(c: ComfyConnector): number | undefined {
  if (c.node) return nodeLink(c.node.node)?.hw?.gpus.find((g) => g.index === c.node!.gpu)?.memComfy
  return c.managed?.cudaDevice === undefined ? undefined : localCaps.get(c.managed.cudaDevice)
}

/** Is its card part of the processor (it shares the PC's memory)? */
function sharesMemory(c: ComfyConnector): boolean {
  if (c.node) return !!nodeLink(c.node.node)?.hw?.gpus.find((g) => g.index === c.node!.gpu)?.integrated
  return c.managed?.cudaDevice !== undefined && localShared.has(c.managed.cudaDevice)
}
const localShared = new Set<number>()

/** What a managed ComfyUI is started with for its card's memory. */
const cardArgs = (card: EngineCard | undefined): { reserveGb?: number; card?: boolean; plain?: boolean } => ({
  ...(card?.reserveGb ? { reserveGb: card.reserveGb } : {}),
  ...(card?.hold ? { card: true } : {}),
  ...(card?.plain && !card.hold ? { plain: true } : {})
})
const sameCard = (m: ComfyConnector['managed'], card: EngineCard | undefined): boolean =>
  (m?.reserveGb ?? 0) === (card?.reserveGb ?? 0) && !!m?.card === !!card?.hold && !!m?.plain === (!!card?.plain && !card.hold)

/**
 * At launch: the managed ComfyUIs' borrowable GPUs (`managed.alsoGpus`) as the settings say now — so the setting's
 * default (or a change made elsewhere) applies without Settings → GPUs → Apply. Only GPUs nvidia-smi sees: a GPU that's
 * gone would stop ComfyUI from starting.
 */
async function syncSplitGpus(): Promise<void> {
  if (!getSettings().gpu.managed) return
  const gpus = await detectGpus().catch(() => [])
  if (!gpus.length) return
  // Borrowing another GPU for a clip is CUDA's (the split node, the encoder on the second card): NVIDIA cards only.
  const local = gpus.every(isNvidia) ? enabledGpus(gpus.map((g) => g.index)) : []
  const col = db('connectors')
  const cards = await cardByGpu()
  for (const c of comfyConnectors()) {
    if (!c.managed || c.node || c.managed.cudaDevice === undefined || processState(c.id) !== 'stopped') continue
    const also = splitGpusFor(c.managed.cudaDevice, c.roles, local)
    const card = cards.get(c.managed.cudaDevice)
    if (JSON.stringify(c.managed.alsoGpus ?? []) === JSON.stringify(also) && sameCard(c.managed, card)) continue
    const { alsoGpus: _was, reserveGb: _kept, card: _held, plain: _plain, ...rest } = c.managed
    col.put({ ...c, managed: { ...rest, ...(also.length ? { alsoGpus: also } : {}), ...cardArgs(card) } })
  }
}

/**
 * Rebuild the Stitch-managed ComfyUI instances from settings.gpu: one per
 * enabled GPU, each accepting only the workloads assigned to it.
 */
export async function applyGpuLayout(opts: { launch?: boolean } = {}): Promise<void> {
  const s = getSettings().gpu
  const col = db('connectors')
  const managed = comfyConnectors().filter((c) => c.managed)
  const gpus = s.managed ? await detectGpus() : []
  const fullPlan = await layoutPlan(gpus.map((g) => g.index))
  await applyRemoteLayout(fullPlan.filter((p) => p.device.node), true)

  if (!s.managed) {
    for (const c of managed) {
      stopComfy(c.id)
      col.delete(c.id)
    }
    if (!comfyConnectors().some((c) => !c.node)) {
      col.put({ id: 'comfy-local', name: 'ComfyUI', category: 'comfy', url: 'http://127.0.0.1:8188', roles: [], enabled: true, createdAt: Date.now() })
    }
    sync()
    return
  }

  const names = new Map(gpus.map((g) => [g.index, shortGpuName(g.name)]))
  const plan: { gpu?: number; roles: GenKind[] }[] = fullPlan.filter((p) => !p.device.node).map((p) => ({ gpu: p.device.gpu, roles: p.roles }))
  // No GPU ComfyUI can run on (Intel graphics, an older Radeon, none): one ComfyUI on the CPU, doing everything.
  if (!gpus.length) plan.push({ roles: [] })
  const idOf = (p: { gpu?: number }): string => (p.gpu === undefined ? 'comfy-cpu' : `comfy-gpu${p.gpu}`)
  const wanted = new Set(plan.map(idOf))
  // Borrowing another GPU for a clip is CUDA's (the split node, the encoder on the second card): NVIDIA cards only.
  const local = gpus.length && gpus.every(isNvidia) ? enabledGpus(gpus.map((g) => g.index)) : []
  const alsoFor = (p: { gpu?: number; roles: GenKind[] }): number[] => (p.gpu === undefined ? [] : splitGpusFor(p.gpu, p.roles, local))
  const cards = gpus.length ? await cardByGpu() : new Map<number, EngineCard>()

  for (const c of managed) {
    if (!wanted.has(c.id)) {
      stopComfy(c.id)
      col.delete(c.id)
    }
  }
  plan.forEach((p, i) => {
    const id = idOf(p)
    const port = MANAGED_BASE_PORT + i
    const prev = col.get(id)
    const also = alsoFor(p)
    const card = p.gpu === undefined ? undefined : cards.get(p.gpu)
    const changed =
      !prev ||
      prev.category !== 'comfy' ||
      prev.managed?.port !== port ||
      JSON.stringify(prev.roles) !== JSON.stringify(p.roles) ||
      JSON.stringify(prev.managed?.alsoGpus ?? []) !== JSON.stringify(also) ||
      !sameCard(prev.managed, card)
    col.put({
      id,
      name: p.gpu === undefined ? 'ComfyUI · CPU' : `ComfyUI · ${names.get(p.gpu) ?? `GPU ${p.gpu}`}`,
      category: 'comfy',
      url: `http://127.0.0.1:${port}`,
      roles: p.roles,
      enabled: true,
      createdAt: prev?.createdAt ?? Date.now(),
      managed: { ...(p.gpu === undefined ? {} : { cudaDevice: p.gpu }), port, ...(also.length ? { alsoGpus: also } : {}), ...cardArgs(card) }
    })
    if (changed && processState(id) !== 'stopped') stopComfy(id)
  })
  // External instances would compete for the same work; switch them off.
  for (const c of comfyConnectors()) if (!c.managed && !c.node && c.enabled) col.put({ ...c, enabled: false })
  sync()
  // Apply layout starts them; a fresh install only when they start with Stitch.
  if (opts.launch === false) return
  setTimeout(() => {
    for (const c of comfyConnectors()) {
      if (c.managed && processState(c.id) === 'stopped') {
        try {
          launchComfy(c, () => void poll())
        } catch (err) {
          console.error('[comfy] launch failed', err)
        }
      }
    }
  }, 1500)
}

/** Every device in the layout: this PC's enabled GPUs (when Stitch runs ComfyUI) plus linked nodes' pooled GPUs. */
async function layoutPlan(localGpus?: number[]): Promise<{ device: Device; roles: GenKind[] }[]> {
  const s = getSettings().gpu
  const available = s.managed ? (localGpus ?? (await detectGpus()).map((g) => g.index)) : []
  const local: Device[] = s.managed ? enabledGpus(available).map((gpu) => ({ gpu })) : []
  return comfyPlan([...local, ...remotePool(isLinked)])
}

/**
 * ComfyUI on linked nodes: one connector per node GPU in the plan (`node-<id>-gpu<n>`), reached
 * through a local tunnel (its port changes per session). The node starts its ComfyUI when asked —
 * right away after "Apply layout", else when it comes online (with auto-launch) or a job waits.
 */
async function applyRemoteLayout(plan: { device: Device; roles: GenKind[] }[], startNow: boolean): Promise<void> {
  const col = db('connectors')
  const wanted = new Set<string>()
  for (const p of plan) {
    const node = p.device.node!
    const gpu = p.device.gpu
    const link = nodeLink(node)
    if (!link) continue
    const id = `node-${node}-gpu${gpu}`
    wanted.add(id)
    const url = `http://127.0.0.1:${await link.tunnel('comfy', gpu)}`
    const prev = col.get(id)
    const named = link.hw?.gpus.find((g) => g.index === gpu)?.name
    const gpuName = named ? shortGpuName(named) : `GPU ${gpu}`
    const next: ComfyConnector = {
      id,
      name: `ComfyUI · ${link.rec.name} · ${gpuName}`,
      category: 'comfy',
      url,
      roles: p.roles,
      enabled: true,
      createdAt: prev?.createdAt ?? Date.now(),
      node: { node, gpu }
    }
    if (JSON.stringify(prev) !== JSON.stringify(next)) col.put(next)
  }
  for (const c of comfyConnectors()) if (c.node && !wanted.has(c.id)) col.delete(c.id)
  setWantedRemoteComfy(
    plan.map((p) => ({ node: p.device.node!, gpu: p.device.gpu })),
    startNow
  )
  sync()
}

/** Nodes came online or went away: refresh their tunnels and connectors. */
export async function refreshRemoteComfy(): Promise<void> {
  const plan = await layoutPlan()
  await applyRemoteLayout(plan.filter((p) => p.device.node), false)
}

/**
 * A PC whose only ComfyUI was the processor's (no card Stitch knew) and that has cards on the list now — an AMD PC after
 * the update that taught Stitch its cards, a card added since: the layout is built again (one ComfyUI per card) without
 * anyone pressing Apply. Never the other way round: an empty list can be a moment's failure of the driver's tool.
 */
async function adoptNewCards(): Promise<void> {
  if (!getSettings().gpu.managed || !comfyConnectors().some((c) => c.managed && !c.node && c.id === 'comfy-cpu')) return
  if ((await detectGpus().catch(() => [])).length) await applyGpuLayout({ launch: false })
}

export function autoLaunchComfy(): void {
  void adoptNewCards()
    .catch((err) => console.warn('[comfy] could not rebuild the layout for this PC’s cards', err))
    .then(() => syncSplitGpus())
    .catch((err) => console.warn('[comfy] could not check the GPUs a clip may borrow', err))
    .finally(() => {
      if (!wantsAutoStart()) return
      for (const c of comfyConnectors()) if (c.managed && c.enabled) {
        try {
          launchComfy(c, () => void poll())
        } catch (err) {
          console.error('[comfy] auto-launch failed', err)
        }
      }
    })
}

export function shutdownComfy(): void {
  shutdownEngine()
  shutdownExpose()
  for (const inst of instances.values()) inst.client.close()
  stopAllComfy()
}
