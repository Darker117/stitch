// Phone remote: lets the Stitch Android app drive this PC (see server.ts for the wire protocol).
import { app } from 'electron'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, parse, resolve } from 'node:path'
import QRCode from 'qrcode'
import type { RemoteDirListing, RemoteStatus } from '@shared/ipc'
import { emit, handle } from '../ipc'
import { getSettings, updateSettings } from '../settings'
import { Anywhere } from './anywhere'
import { Beacon } from './beacon'
import { directCredentials, listDevices, pcId, publicDevice } from './devices'
import { DirectWifi } from './direct'
import { cleanUploads, exportsDir } from './files'
import { localHosts, pcName, RemoteServer, type NodeEndpoints } from './server'
import { R1_THEME, type R1Creation } from '@shared/r1'
import { registerR1 } from './r1'

let lastPublic: string | undefined
const anywhere = new Anywhere(() => {
  // A new public address: phones that are connected learn it right away; others find it via the relay.
  if (anywhere.url !== lastPublic) {
    lastPublic = anywhere.url
    server.announceEndpoints()
  }
  emit('remote:changed', status())
})

let nodeEndpoints: NodeEndpoints | null = null
let workerEndpoints: NodeEndpoints | null = null
let workersWanted: () => boolean = () => false
let phoneRevoked: ((deviceId: string) => void) | undefined

// This PC's own Wi-Fi network for phones in the same place without a router or internet.
const direct = new DirectWifi(
  () => directCredentials(pcName()),
  () => {
    // Its address joins the list phones try.
    server.announceEndpoints()
    emit('remote:changed', status())
  }
)

// Phones and lending devices on a network without internet find this PC by broadcast.
const beacon = new Beacon(() => (server.running && (getSettings().remote.enabled || workersWanted()) ? { id: pcId(), name: pcName(), port: server.port } : null))

/** Linked PCs (this PC as their main): its own Wi-Fi is hosted for them too (cluster/index.ts). */
let directAudience: () => boolean = () => false
export function setDirectAudience(fn: () => boolean): void {
  directAudience = fn
}

/**
 * The direct network for linked PCs and lending devices to remember (they join it by themselves when nothing else is
 * there), unless the user keeps it to phones — Settings → Phone → Direct Wi-Fi.
 */
export function directForLinked(): { ssid: string; pass: string } | undefined {
  return getSettings().remote.shareDirect === false ? undefined : direct.credentials()
}

const shareListeners: (() => void)[] = []
let lastShare = ''
/** Linked PCs hear when the network to remember changes (turned off: they forget it). */
export function onDirectShare(fn: () => void): void {
  shareListeners.push(fn)
}

/** This PC's addresses for lending devices: the local network, Tailscale and its own Wi-Fi network (never the public one). */
export function localUrls(): string[] {
  const port = server.running ? server.port : getSettings().remote.port
  return localHosts().map((h) => `http://${h.address}:${port}`)
}

const server = new RemoteServer({
  changed: () => emit('remote:changed', status()),
  paired: (d) => emit('remote:paired', publicDevice(d, false)),
  publicUrl: () => anywhere.url,
  phonesAllowed: () => getSettings().remote.enabled,
  node: () => nodeEndpoints,
  worker: () => workerEndpoints,
  revoked: (id) => phoneRevoked?.(id),
  direct: () => direct.credentials()
})

/** Settings → Computers: a node answers linked mains on this server (see src/main/cluster/node.ts). */
export function setNodeEndpoints(e: NodeEndpoints): void {
  nodeEndpoints = e
}

/** Settings → Computers → Devices: devices lending their hardware link on this server (services/pool); `wanted` = it must run for them. */
export function setWorkerEndpoints(e: NodeEndpoints, wanted: () => boolean, revoked?: (deviceId: string) => void): void {
  workerEndpoints = e
  workersWanted = wanted
  phoneRevoked = revoked
}

const nodeRole = (): boolean => getSettings().cluster?.role === 'node'

export function remoteRunning(): boolean {
  return server.running
}

export function remotePort(): number {
  return server.running ? server.port : getSettings().remote.port
}

export function remoteError(): string | undefined {
  return server.error
}

function status(): RemoteStatus {
  const s = getSettings().remote
  const online = server.onlineDeviceIds()
  return {
    enabled: s.enabled,
    running: server.running,
    port: server.running ? server.port : s.port,
    hosts: localHosts(),
    pcId: pcId(),
    pcName: pcName(),
    error: server.error,
    anywhere: anywhere.status,
    direct: direct.status,
    shareDirect: s.shareDirect !== false,
    endpoints: server.running ? server.endpoints() : [],
    devices: listDevices()
      .map((d) => publicDevice(d, online.has(d.id)))
      .sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
  }
}

let anywhereKey = ''
let lastDirect = ''

/** Start or stop the server (phones allowed, or this PC is a node) and the public address. */
export function applyRemote(): Promise<void> {
  return apply()
}

async function apply(): Promise<void> {
  const s = getSettings().remote
  if (s.enabled || nodeRole() || workersWanted()) {
    try {
      if (!server.running || server.port !== s.port) await server.start(s.port)
    } catch (err) {
      console.error('[remote] could not start:', err instanceof Error ? err.message : err)
    }
    // Up only because this PC is a node or devices lend to it: phones already connected are switched off with the rest.
    if (!s.enabled && server.running) server.closePhones(4003, 'Phones are switched off on this PC')
  } else if (server.running) await server.stop()
  // The beacon and direct Wi-Fi follow it too: for phones, lending devices, and linked PCs (direct Wi-Fi only — the
  // main reaches them; they don't look for it).
  const phones = s.enabled && server.running
  const workers = server.running && workersWanted()
  if (phones || workers) beacon.start()
  else beacon.stop()
  const hosting = phones || workers || directAudience()
  const directKey = `${hosting}|${s.direct ?? 'auto'}`
  if (directKey !== lastDirect) {
    lastDirect = directKey
    direct.apply(s.direct ?? 'auto', hosting)
  }
  const share = `${getSettings().remote.shareDirect !== false}|${direct.credentials()?.ssid ?? ''}`
  if (share !== lastShare) {
    const first = !lastShare
    lastShare = share
    if (!first) for (const fn of shareListeners) fn()
  }
  // The public address follows the server: only while phones are allowed.
  const mode = s.enabled && server.running ? (s.anywhere?.mode ?? 'off') : 'off'
  const key = `${mode}|${server.port}|${mode === 'custom' ? (s.anywhere?.customUrl ?? '') : ''}`
  if (key !== anywhereKey) {
    anywhereKey = key
    void anywhere.apply(mode, server.port, s.anywhere?.customUrl)
  }
  emit('remote:changed', status())
}

const qrSvg = (text: string): Promise<string> =>
  QRCode.toString(text, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#ffffffff', light: '#00000000' } })

function listDir(path?: string): RemoteDirListing {
  if (!path) {
    const entries: RemoteDirListing['entries'] = []
    if (process.platform === 'win32') {
      for (let c = 67; c <= 90; c++) {
        const drive = `${String.fromCharCode(c)}:\\`
        if (existsSync(drive)) entries.push({ name: drive, path: drive, dir: true })
      }
    }
    const home = homedir()
    entries.unshift(
      { name: 'Home', path: home, dir: true },
      { name: 'Documents', path: app.getPath('documents'), dir: true },
      { name: 'Stitch library', path: getSettings().libraryDir, dir: true }
    )
    return { path: null, parent: null, entries }
  }
  const full = resolve(path)
  const root = parse(full).root
  const entries: RemoteDirListing['entries'] = []
  for (const name of readdirSync(full)) {
    if (name.startsWith('.') || name.startsWith('$')) continue
    const p = join(full, name)
    try {
      const dir = statSync(p).isDirectory()
      entries.push({ name, path: p, dir })
    } catch {
      /* unreadable */
    }
  }
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }))
  return { path: full, parent: full === root ? null : dirname(full), entries: entries.slice(0, 2000) }
}

function savePath(name: string): string {
  const dir = exportsDir()
  mkdirSync(dir, { recursive: true })
  const clean = basename(name || 'export').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'export'
  const ext = extname(clean)
  const stem = clean.slice(0, clean.length - ext.length)
  let p = join(dir, clean)
  for (let i = 2; existsSync(p); i++) p = join(dir, `${stem} (${i})${ext}`)
  return p
}

export function registerRemote(): void {
  registerR1()
  handle('remote:status', () => status())
  handle('remote:setEnabled', async (enabled, port) => {
    const cur = getSettings().remote
    updateSettings({ remote: { enabled, port: port && port > 1023 && port < 65536 ? port : cur.port } })
    await apply()
    return status()
  })
  handle('remote:pairStart', async () => {
    if (!getSettings().remote.enabled || !server.running) {
      updateSettings({ remote: { enabled: true } })
      await apply()
      if (!server.running) throw new Error(server.error ?? 'The phone remote could not start')
    }
    return server.startPairing(qrSvg)
  })
  handle('remote:pairCancel', () => server.cancelPairing())
  // A Rabbit R1: the QR is rabbitOS's creation JSON, its URL the page here with the pairing secret.
  handle('remote:r1Pair', async (via = 'lan') => {
    if (!getSettings().remote.enabled || !server.running) {
      updateSettings({ remote: { enabled: true } })
      await apply()
      if (!server.running) throw new Error(server.error ?? 'The phone remote could not start')
    }
    let base: string
    if (via === 'anywhere') {
      const mode = getSettings().remote.anywhere?.mode
      if (mode === 'cloudflare') throw new Error('The Cloudflare address changes every time Stitch starts, and the R1 keeps the address it was set up with — use Tailscale Funnel, your own address, or your Wi-Fi.')
      if (!anywhere.url) throw new Error('Access from anywhere isn’t on (Settings → Phone).')
      base = anywhere.url
    } else {
      const lan = localHosts().find((h) => h.label === 'LAN')
      if (!lan) throw new Error('This PC isn’t on a local network the R1 can reach.')
      base = `http://${lan.address}:${server.port}`
    }
    const { url, expiresAt } = await server.startR1Pairing(base)
    const creation: R1Creation = { title: 'Stitch', url, description: 'Talk with Stitch, play your stories, make pictures and hear your songs.', iconUrl: `${base.replace(/\/+$/, '')}/r1/icon.png`, themeColor: R1_THEME }
    const qrSvg = await QRCode.toString(JSON.stringify(creation), { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#000000ff', light: '#ffffffff' } })
    return { qrSvg, creation, expiresAt, via }
  })
  handle('remote:revoke', (id) => {
    server.revoke(id)
    emit('remote:changed', status())
  })
  handle('remote:setAnywhere', async (mode, customUrl) => {
    const cur = getSettings().remote
    updateSettings({ remote: { enabled: mode !== 'off' ? true : cur.enabled, anywhere: { mode, customUrl: customUrl ?? cur.anywhere?.customUrl } } })
    if (mode === 'tailscale') await anywhere.probeTailscale()
    await apply()
    return status()
  })
  handle('remote:setDirect', async (mode) => {
    updateSettings({ remote: { direct: mode === 'off' || mode === 'on' ? mode : 'auto' } })
    await apply()
    return status()
  })
  handle('remote:setShareDirect', async (on) => {
    updateSettings({ remote: { shareDirect: !!on } })
    await apply()
    return status()
  })
  handle('remote:wifiOn', async () => {
    await direct.radioOn()
    return status()
  })
  handle('remote:listDir', (path) => listDir(path))
  handle('remote:savePath', (name) => savePath(name))

  setTimeout(cleanUploads, 30_000).unref()

  // Dev: open a pairing window at launch and log its link (e.g. `adb shell am start -d "<link>"`).
  if (!app.isPackaged && process.env.STITCH_REMOTE_DEV_PAIR === '1') {
    setTimeout(() => {
      if (!server.running) return
      void server.startPairing(qrSvg).then((p) => console.log(`[remote] dev pairing code ${p.code}
[remote] dev pairing link ${p.url}`))
    }, 3000)
  }

  // Dev: a fixed pre-paired token so the mobile web build can connect without pairing.
  if (!app.isPackaged && process.env.STITCH_REMOTE === '1') {
    const port = Number(process.env.STITCH_REMOTE_PORT) || getSettings().remote.port
    updateSettings({ remote: { enabled: true, port } })
    void import('./dev').then((m) => m.ensureDevDevice(process.env.STITCH_REMOTE_DEV_TOKEN))
  }
  // Phones allowed (or a node): at once. Otherwise there's nothing to start — the status settles a little later,
  // out of the way of the window coming up.
  const r = getSettings().remote
  if (r.enabled || nodeRole() || workersWanted()) void apply()
  else setTimeout(() => void apply(), 4000).unref()
}

export async function shutdownRemote(): Promise<void> {
  direct.stop()
  beacon.stop()
  anywhere.stopSync()
  await server.stop()
}
