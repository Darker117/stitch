// Computers: this PC as the main (links nodes and uses their GPUs) or as a node (offers its GPUs).
// See node.ts for what a node exposes and link.ts for the main's side of a link.
import { app } from 'electron'
import type { ClusterStatus, FoundPc, LinkedNode, PcHardware } from '@shared/ipc'
import type { NodeGpu } from '@shared/types'
import { emit, handle } from '../ipc'
import { getSettings, updateSettings } from '../settings'
import { pcId } from '../remote/devices'
import { applyRemote, directForLinked, onDirectShare, remotePort, remoteRunning, remoteError, setDirectAudience, setNodeEndpoints } from '../remote'
import { addMirrorAudience, addMirrorRefresher, forgetNode as forgetNodeBuild, knowsNeed, mirrorTags, nodeReadiness, noteNodeNeed, scheduleMirror } from '../services/llama/mirror'
import type { LlamaNeed } from '../services/llama/install'
import { applyGpuLayout, refreshRemoteComfy } from '../services/comfy'
import { Finder, rankAddress, Responder, type Announce } from './discovery'
import { localHardware } from './hardware'
import { NodeLink } from './link'
import { modelsForget, modelsOnline, modelsPush, registerClusterModels } from './models'
import { registerVoiceRemote, voiceForget, voiceOnline, voicePush } from './voice-remote'
import { closeLinkWindow, dropMains, initNode, linkWindow, nodeHttp, nodeLinkStatus, nodeName, nodeServices, nodeUpgrade, openLinkWindow, revokeMain, shutdownNode, stopAllServices } from './node'
import { forgetNode, getNode, listNodes, saveNode } from './store'
import { linkedModelsChanged, registerLinkedModels } from './linked-models'
import { flushSync, initSyncEngine, startSync, stopSync, syncForget, syncNow, syncOnline, syncPreview, syncPush, syncViews } from './sync/engine'
import { nodeSyncViews, setNodeSync } from './sync/node-sync'

const links = new Map<string, NodeLink>()
/** PCs added by address (other subnet / Tailscale), shown like discovered ones for a while. */
const probed = new Map<string, FoundPc & { at: number }>()
let hardware: PcHardware | undefined
let interestUntil = 0
let hwTimer: NodeJS.Timeout | null = null

const role = (): 'main' | 'node' => getSettings().cluster?.role ?? 'main'

// ─── Status & change events ──────────────────────────────────────────────────

let emitTimer: NodeJS.Timeout | null = null
let lastEmit = 0
function changed(): void {
  if (emitTimer) return
  const wait = Math.max(0, 600 - (Date.now() - lastEmit))
  emitTimer = setTimeout(() => {
    emitTimer = null
    lastEmit = Date.now()
    emit('cluster:changed', status())
    onNodesChanged()
  }, wait)
}

let nodesListener: () => void = () => {}
/** Comfy/llama learn about nodes coming and going. */
export function onClusterChange(fn: () => void): void {
  const prev = nodesListener
  nodesListener = () => {
    prev()
    fn()
  }
}
let lastOnline = ''
function onNodesChanged(): void {
  const sig = [...links.values()].map((l) => `${l.id}:${l.state}`).join()
  if (sig === lastOnline) return
  lastOnline = sig
  void refreshRemoteComfy().catch((err: Error) => console.warn('[cluster] remote ComfyUI refresh failed:', err.message))
  nodesListener()
}

const finder = new Finder(
  () => pcId(),
  () => {
    // A linked PC found at a new address / port: its link reconnects there instead of staying offline.
    for (const s of finder.list()) links.get(s.id)?.seenAt(s.addresses, s.port)
    changed()
  },
  // Often while Settings → Computers is open or a linked PC is missing; otherwise now and then.
  () => Date.now() < interestUntil || [...links.values()].some((l) => !l.online)
)
const responder = new Responder((): Announce | null => {
  if (role() !== 'node' || !remoteRunning()) return null
  const gpus = (hardware?.gpus ?? []).filter((g) => g.shared !== false).map((g) => ({ name: g.name, memTotal: g.memTotal }))
  return { app: 'stitch', t: 'here', v: 1, id: pcId(), name: nodeName(), port: remotePort(), version: hardware?.version, gpus }
})

function found(): FoundPc[] {
  const out = new Map<string, FoundPc>()
  for (const s of finder.list()) {
    out.set(s.id, { id: s.id, name: s.name, address: s.addresses[0], port: s.port, version: s.version, gpus: s.gpus, linked: links.has(s.id) })
  }
  for (const [id, p] of probed) {
    if (Date.now() - p.at > 15 * 60_000) probed.delete(id)
    else if (!out.has(id)) out.set(id, { ...p, linked: links.has(id) })
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function status(): ClusterStatus {
  const { mains, online } = nodeLinkStatus()
  return {
    role: role(),
    pcId: pcId(),
    name: nodeName(),
    hardware,
    node: {
      listening: role() === 'node' && remoteRunning(),
      port: remotePort(),
      error: role() === 'node' ? (remoteError() ?? responder.error) : undefined,
      linkWindow: linkWindow(),
      mains: mains.map((m) => ({ id: m.id, name: m.name, online: online.has(m.id), createdAt: m.createdAt, lastSeenAt: m.lastSeenAt, lastAddress: m.lastAddress })),
      services: nodeServices()
    },
    found: found(),
    nodes: [...links.values()].map((l) => ({ ...l.view(), offline: nodeReadiness(l.id), wifi: wifiNotes.get(l.id), firewall: firewallNotes.get(l.id) })),
    sync: role() === 'main' ? syncViews() : nodeSyncViews()
  }
}

async function sampleHardware(): Promise<void> {
  const share = getSettings().cluster?.share
  const hw = await localHardware(role() === 'node' ? (g) => !share || share.includes(g) : undefined)
  const sig = (h?: PcHardware): string => JSON.stringify(h ? { ...h, at: 0, ram: { total: h.ram.total, free: Math.round(h.ram.free / 2 ** 28) } } : null)
  const moved = sig(hw) !== sig(hardware)
  hardware = hw
  if (moved) changed()
}

function ensureHwLoop(): void {
  if (hwTimer) return
  hwTimer = setInterval(() => {
    const busy = Date.now() < interestUntil || (role() === 'node' && nodeLinkStatus().online.size > 0)
    if (busy) void sampleHardware()
  }, 3000)
}

// ─── Links (main side) ───────────────────────────────────────────────────────

export function nodeLink(id: string): NodeLink | undefined {
  return links.get(id)
}

export function linkedNodes(): NodeLink[] {
  return [...links.values()]
}

export function isLinked(id: string): boolean {
  return links.has(id)
}

/** Remote ComfyUI instances the GPU layout wants, started when their node is online. */
let wantedComfy: NodeGpu[] = []
let autoStart = false

export function setWantedRemoteComfy(list: NodeGpu[], startNow: boolean): void {
  wantedComfy = list
  if (startNow) autoStart = true
  if (!autoStart) return
  for (const w of list) {
    const l = links.get(w.node)
    if (l?.online) void l.call('comfy.start', { gpu: w.gpu }).catch((err) => console.warn('[cluster] comfy.start failed:', err.message))
  }
}

function onLinkOnline(l: NodeLink): void {
  modelsOnline(l)
  voiceOnline(l)
  syncOnline(l)
  void offlineReady(l)
  if (getSettings().comfyAutoLaunch) autoStart = true
  if (!autoStart) return
  for (const w of wantedComfy) if (w.node === l.id) void l.call('comfy.start', { gpu: w.gpu }).catch(() => {})
}

function addLink(rec: ReturnType<typeof getNode> & object): NodeLink {
  links.get(rec.id)?.close()
  const l = new NodeLink(rec, {
    changed,
    online: onLinkOnline,
    push: (link, msg) => {
      if (msg.t === 'voice') return voicePush(link, msg)
      if (msg.t === 'sync') return syncPush(link, msg)
      // Its model files changed: this PC's pickers read its library again (linked-models.ts).
      if (msg.t === 'models') linkedModelsChanged(link.id)
      modelsPush(link, msg)
    }
  })
  links.set(rec.id, l)
  l.connect()
  // This PC's own Wi-Fi is hosted for linked PCs too (when there's no internet).
  void applyRemote()
  return l
}

function applyRole(): void {
  if (role() === 'node') {
    finder.stop()
    for (const l of links.values()) l.close()
    links.clear()
    responder.start()
    void sampleHardware()
  } else {
    responder.stop()
    closeLinkWindow()
    dropMains()
    stopAllServices()
    finder.start()
    for (const rec of listNodes()) if (!links.has(rec.id)) addLink(rec)
  }
  changed()
}

async function post(addresses: string[], port: number, path: string, body: unknown): Promise<{ addr: string; data: Record<string, unknown> }> {
  let lastErr: Error | null = null
  for (const addr of [...addresses].sort((a, b) => rankAddress(a) - rankAddress(b))) {
    try {
      const res = await fetch(`http://${addr.includes(':') ? `[${addr}]` : addr}:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
      })
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : `The PC answered ${res.status}`)
      return { addr, data }
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      // A real answer (wrong code, closed window) is final; only unreachable addresses fall through.
      if (!/fetch failed|timeout|aborted|ECONN|EHOST|ENET/i.test(lastErr.message + String((err as { cause?: unknown }).cause ?? ''))) throw lastErr
    }
  }
  throw lastErr ?? new Error('That PC is not reachable')
}

function target(pcIdToFind: string): { addresses: string[]; port: number; name: string } {
  const s = finder.list().find((x) => x.id === pcIdToFind)
  if (s) return { addresses: s.addresses, port: s.port, name: s.name }
  const p = probed.get(pcIdToFind)
  if (p) return { addresses: [p.address], port: p.port, name: p.name }
  const rec = getNode(pcIdToFind)
  if (rec) return { addresses: rec.addresses, port: rec.port, name: rec.name }
  throw new Error('That PC is no longer on the network')
}

async function link(id: string, code: string): Promise<LinkedNode> {
  if (role() !== 'main') throw new Error('Switch this PC to Main to link other PCs')
  const t = target(id)
  const { addr, data } = await post(t.addresses, t.port, '/api/node/pair', { code: code.replace(/\D/g, ''), mainId: pcId(), mainName: nodeName() })
  if (data.nodeId !== id || typeof data.token !== 'string') throw new Error('That PC answered with a different identity — try again')
  const rec = { id, name: String(data.name ?? t.name), addresses: [...new Set([addr, ...t.addresses])], port: t.port, version: typeof data.version === 'string' ? data.version : undefined, createdAt: Date.now(), lastSeenAt: Date.now() }
  saveNode(rec, data.token)
  probed.delete(id)
  const l = addLink(rec)
  changed()
  return l.view()
}

async function probe(address: string): Promise<FoundPc> {
  const m = /^\s*\[?([^\]\s]+?)\]?(?::(\d+))?\s*$/.exec(address.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
  if (!m) throw new Error('Enter an address like 192.168.1.20 or mypc:47847')
  const host = m[1]
  const port = Number(m[2] ?? 47847)
  const res = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/api/hello`, { signal: AbortSignal.timeout(6000) }).catch(() => null)
  if (!res?.ok) throw new Error(`No Stitch answered at ${host}:${port}`)
  const j = (await res.json()) as { app?: string; pcId?: string; pcName?: string; nodeName?: string; version?: string; node?: boolean }
  if (j.app !== 'stitch' || !j.pcId) throw new Error(`No Stitch answered at ${host}:${port}`)
  if (j.pcId === pcId()) throw new Error("That's this PC")
  if (!j.node) throw new Error(`${j.nodeName ?? j.pcName ?? 'That PC'} isn't offering itself as a node — switch it to Node in Settings → Computers`)
  const pc: FoundPc & { at: number } = { id: j.pcId, name: j.nodeName ?? j.pcName ?? host, address: host, port, version: j.version, gpus: [], linked: links.has(j.pcId), at: Date.now() }
  probed.set(pc.id, pc)
  links.get(pc.id)?.seenAt([host], port)
  changed()
  return pc
}

/**
 * What lets a linked PC keep working with this one without internet: this PC learns which llama.cpp files it would
 * need (fetched now, while there's internet — services/llama/mirror.ts), and it learns this PC's own Wi-Fi network
 * (remote/direct.ts) so it joins it by itself when there's no router.
 */
async function offlineReady(l: NodeLink): Promise<void> {
  for (const tag of mirrorTags()) {
    const need = (await l.call<LlamaNeed>('llama.need', { tag }, 30_000).catch(() => null)) as LlamaNeed | null
    noteNodeNeed(l.id, tag, need)
  }
  scheduleMirror()
  await shareWifi(l)
  await checkFirewall(l)
}

/** Whether Windows Firewall on that PC would keep this one out on a network without internet (read again every 15 min). */
async function checkFirewall(l: NodeLink): Promise<void> {
  if (!l.online) return
  const r = (await l.call<{ closed?: string[]; note?: string | null }>('net.firewall', {}, 45_000).catch((err: Error) => {
    // An older Stitch there doesn't know it.
    if (!/Unknown request/.test(err.message)) console.warn(`[cluster] ${l.rec.name}: firewall: ${err.message}`)
    return null
  })) as { closed?: string[]; note?: string | null } | null
  const note = r?.note ?? undefined
  if (note !== firewallNotes.get(l.id)) {
    if (note) firewallNotes.set(l.id, note)
    else firewallNotes.delete(l.id)
    changed()
  }
}
const firewallNotes = new Map<string, string>()

async function shareWifi(l: NodeLink): Promise<void> {
  if (!l.online) return
  const w = directForLinked()
  const done = w ? l.call('wifi.remember', { ssid: w.ssid, pass: w.pass }, 60_000) : l.call('wifi.forget', { ssid: lastShared.get(l.id) ?? '' }, 30_000)
  await done.then(
    (r) => {
      if (w) lastShared.set(l.id, w.ssid)
      else lastShared.delete(l.id)
      const note = (r as { note?: string } | null)?.note
      if (w && note) wifiNotes.set(l.id, note)
      else wifiNotes.delete(l.id)
      changed()
    },
    // An older Stitch there doesn't know these: it simply doesn't join by itself.
    (err: Error) => {
      if (!/Unknown request/.test(err.message)) console.warn(`[cluster] ${l.rec.name}: own Wi-Fi: ${err.message}`)
    }
  )
}
const lastShared = new Map<string, string>()
const wifiNotes = new Map<string, string>()

async function unlink(id: string): Promise<void> {
  const l = links.get(id)
  if (l?.online) await l.call('unlink', {}, 5000).catch(() => {})
  forgetNodeBuild(id)
  modelsForget(id)
  linkedModelsChanged(id, true)
  voiceForget(id)
  syncForget(id)
  l?.close()
  links.delete(id)
  forgetNode(id)
  void applyRemote()
  // Drop the node from the GPU layout and the text engine.
  const s = getSettings()
  const assign = Object.fromEntries(Object.entries(s.gpu.assign).map(([k, v]) => [k, typeof v === 'object' && v && v.node === id ? 'auto' : v]))
  updateSettings({
    gpu: { remote: (s.gpu.remote ?? []).filter((r) => r.node !== id), assign: assign as typeof s.gpu.assign },
    llama: { devices: s.llama.devices.filter((d) => !d.startsWith(`${id}:`)) }
  })
  changed()
  await applyGpuLayout().catch(() => {})
}

// ─── Registration ────────────────────────────────────────────────────────────

export function registerCluster(): void {
  initNode(changed)
  setInterval(() => {
    for (const l of links.values()) if (l.online) void checkFirewall(l)
  }, 15 * 60_000).unref()
  setNodeEndpoints({
    http: nodeHttp,
    upgrade: nodeUpgrade,
    hello: () => ({ node: role() === 'node', nodeName: nodeName() })
  })
  ensureHwLoop()

  handle('cluster:status', () => {
    interestUntil = Date.now() + 60_000
    if (!hardware) void sampleHardware()
    finder.find()
    return status()
  })
  handle('cluster:setRole', async (r) => {
    if (r !== 'main' && r !== 'node') throw new Error('Unknown role')
    updateSettings({ cluster: { role: r } })
    // The role first: leaving 'node' closes the mains' sockets, which the server's stop would otherwise wait on.
    applyRole()
    await applyRemote()
    return status()
  })
  handle('cluster:linkWindow', (open) => {
    if (role() !== 'node') throw new Error('Switch this PC to Node first')
    if (open) openLinkWindow()
    else closeLinkWindow()
    return status()
  })
  handle('cluster:requestLink', async (id) => {
    const t = target(id)
    await post(t.addresses, t.port, '/api/node/pair-request', { mainId: pcId(), mainName: nodeName() })
  })
  handle('cluster:link', (id, code) => link(id, code))
  handle('cluster:probe', (address) => probe(address))
  handle('cluster:unlink', (id) => unlink(id))
  handle('cluster:revokeMain', (id) => revokeMain(id))
  registerClusterModels((id) => links.get(id))
  // Linked PCs' model files in this PC's pickers (a job that picks one runs on that PC).
  registerLinkedModels((id) => links.get(id), () => [...links.values()])
  // Content sync: every linked PC's library, stories, characters, chats, music… kept in step (sync/*).
  initSyncEngine((id) => links.get(id), () => [...links.values()])
  handle('cluster:sync', () => (role() === 'main' ? syncViews() : nodeSyncViews()))
  handle('cluster:syncPreview', (id) => syncPreview(id))
  handle('cluster:syncStart', (id, choice) => startSync(id, choice))
  handle('cluster:syncStop', async (id) => {
    // A main stops syncing with a node; a node turns sync with a main off here (its requests are refused).
    if (role() === 'main') await stopSync(id)
    else setNodeSync(id, false)
    changed()
  })
  handle('cluster:syncAllow', (id) => {
    if (role() !== 'node') throw new Error('Only a node allows a main to sync with it')
    setNodeSync(id, true)
    changed()
  })
  handle('cluster:syncNow', (id) => syncNow(id))
  // Linked PCs: their builds kept here, this PC's own Wi-Fi hosted for them too when there's no internet.
  addMirrorAudience(() => links.size > 0)
  // A new build here: linked PCs say what they'd need for it before the mirror looks.
  addMirrorRefresher(async (tags) => {
    for (const l of links.values()) {
      if (!l.online) continue
      for (const tag of tags) {
        if (knowsNeed(l.id, tag)) continue
        noteNodeNeed(l.id, tag, (await l.call<LlamaNeed>('llama.need', { tag }, 30_000).catch(() => null)) as LlamaNeed | null)
      }
    }
  })
  setDirectAudience(() => role() === 'main' && links.size > 0)
  onDirectShare(() => {
    for (const l of links.values()) void shareWifi(l)
  })
  registerVoiceRemote((id) => links.get(id), () => [...links.values()])
  handle('cluster:nodeLogs', async (id, kind, gpu) => {
    const l = links.get(id)
    if (!l?.online) return [`${l?.rec.name ?? 'That PC'} is offline.`]
    return l.call<string[]>(kind === 'comfy' ? 'comfy.logs' : 'rpc.logs', { gpu })
  })

  // Dev: open the link window at launch and log its code (for scripted main + node runs).
  if (!app.isPackaged && process.env.STITCH_NODE_DEV_LINK === '1' && role() === 'node') setTimeout(() => openLinkWindow('dev'), 3000)

  applyRole()
}

export function shutdownCluster(): void {
  flushSync()
  finder.stop()
  responder.stop()
  for (const l of links.values()) l.close()
  shutdownNode()
}
