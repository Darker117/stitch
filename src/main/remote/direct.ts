// Direct Wi-Fi: a phone and this PC in the same place, but no router or internet between them (the internet is down,
// the phone isn't on the home Wi-Fi, there's no Wi-Fi at all). The PC then hosts a small Wi-Fi network of its own —
// Wi-Fi Direct in "legacy" mode, an access point any phone joins with a password — and the phone app joins it by
// itself (`mobile/src/bridge/net.ts`). Nothing in Windows' own hotspot settings is touched and the network is gone
// the moment Stitch stops hosting it. Windows' WinRT API does the work, from a tiny host program (`direct-host.cs`)
// that Stitch compiles on first use with the .NET Framework compiler every Windows 10/11 has — WinRT events can't be
// handled from PowerShell, and nothing needs to ship. The name and password are made once (`devices.ts
// directCredentials`) and reach phones when they pair or connect.
//
// Modes: 'auto' (default) hosts while this PC can't reach the internet — exactly when the usual routes fail; 'on'
// hosts whenever phones are allowed; 'off'. A phone on the same router without internet needs no direct network:
// it reaches the PC's LAN address (and finds a changed one by broadcast, `beacon.ts`).
import { app } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { DirectWifiMode, DirectWifiStatus } from '@shared/ipc'

const run = promisify(execFile)

const HOST_SOURCE = Object.values(import.meta.glob('./direct-host.cs', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)[0]

class Unavailable extends Error {}

/** The host program, compiled once per version of its source into `<userData>/bin`. */
async function hostExe(): Promise<string> {
  const dir = join(app.getPath('userData'), 'bin')
  const exe = join(dir, `stitch-direct-${createHash('sha1').update(HOST_SOURCE).digest('hex').slice(0, 10)}.exe`)
  if (existsSync(exe)) return exe
  const win = process.env.SystemRoot ?? 'C:\\Windows'
  const rt = [join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319'), join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319')].find((d) => existsSync(join(d, 'csc.exe')))
  if (!rt) throw new Unavailable('Direct Wi-Fi needs the .NET Framework 4 that comes with Windows')
  const meta = join(win, 'System32', 'WinMetadata')
  mkdirSync(dir, { recursive: true })
  const src = join(dir, 'stitch-direct.cs')
  writeFileSync(src, HOST_SOURCE)
  // Windows' split WinRT metadata + the interop facades (events, WinRT types) — no SDK needed.
  const refs = [join(rt, 'System.Runtime.dll'), join(rt, 'System.Runtime.InteropServices.WindowsRuntime.dll'), ...['Foundation', 'Devices', 'Security'].map((m) => join(meta, `Windows.${m}.winmd`))]
  try {
    await run(join(rt, 'csc.exe'), ['-nologo', '-target:exe', '-optimize', `-out:${exe}`, ...refs.map((r) => `-r:${r}`), src], { windowsHide: true, timeout: 60_000 })
  } catch (err) {
    const out = String((err as { stdout?: string }).stdout ?? '')
    throw new Unavailable(`Couldn't build the direct Wi-Fi host: ${out.split(/\r?\n/).find((l) => /error/i.test(l)) ?? (err instanceof Error ? err.message : String(err))}`)
  } finally {
    rmSync(src, { force: true })
  }
  // Older builds of it.
  for (const f of readdirSync(dir)) if (/^stitch-direct-[0-9a-f]+\.exe$/.test(f) && join(dir, f) !== exe) rmSync(join(dir, f), { force: true })
  return exe
}

/** This PC's address on the direct network: the Wi-Fi Direct virtual adapter Windows brings up for it. */
function directAddress(known: Set<string>): string | undefined {
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue
      // Windows gives the group owner 192.168.137.1 (the same range as its hotspot); other builds use another private range.
      if (a.address.startsWith('192.168.137.') || (/Local Area Connection\*/i.test(name) && !known.has(a.address))) return a.address
    }
  }
  return undefined
}

/** Can this PC reach the internet? A name lookup and a TCP connection to well-known hosts, a few seconds at most. */
export async function hasInternet(): Promise<boolean> {
  // Dev: pretend the internet is gone (tests 'auto' without pulling a cable).
  if (!app.isPackaged && process.env.STITCH_DIRECT_NO_INTERNET === '1') return false
  const tcp = (host: string, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const s = connect({ host, port, timeout: 3000 })
      const done = (ok: boolean): void => {
        s.destroy()
        resolve(ok)
      }
      s.once('connect', () => done(true))
      s.once('timeout', () => done(false))
      s.once('error', () => done(false))
    })
  const lookup = dns
    .resolve4('ntfy.sh')
    .then((a) => a.length > 0)
    .catch(() => false)
  const results = await Promise.all([lookup, tcp('1.1.1.1', 443), tcp('8.8.8.8', 443)])
  return results[0] || results[1] || results[2]
}

const CHECK_EVERY = 30_000
/** Hosting started for a lost internet keeps going this long after it's back (and never while a phone is on it). */
const LINGER = 5 * 60_000

export class DirectWifi {
  status: DirectWifiStatus = { mode: 'auto', state: 'off', ssid: '', clients: 0 }
  private proc: ChildProcess | null = null
  private wanted = false
  private starting = false
  private timer: NodeJS.Timeout | null = null
  private backAt = 0
  private restarts = 0
  private restartTimer: NodeJS.Timeout | null = null
  private baseline = new Set<string>()

  constructor(
    private readonly creds: () => { ssid: string; pass: string },
    private readonly onChange: () => void
  ) {}

  /** Follow the settings: mode, and whether phones are allowed at all. */
  apply(mode: DirectWifiMode, allowed: boolean): void {
    this.status = { ...this.status, mode, ssid: this.creds().ssid }
    if (process.platform !== 'win32') {
      this.status = { ...this.status, state: 'unavailable', error: 'Direct Wi-Fi needs Windows' }
      this.onChange()
      return
    }
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (!allowed || mode === 'off') {
      this.wanted = false
      this.stopHost()
      this.onChange()
      return
    }
    if (mode === 'on') {
      this.wanted = true
      this.startHost()
      return
    }
    void this.checkRadio()
    // auto: host while the internet is gone.
    const check = async (): Promise<void> => {
      const online = await hasInternet()
      this.status = { ...this.status, internet: online }
      if (!online) {
        this.backAt = 0
        this.wanted = true
        this.startHost()
      } else if (this.wanted) {
        this.backAt ||= Date.now()
        if (Date.now() - this.backAt > LINGER && this.status.clients === 0) {
          this.wanted = false
          this.stopHost()
        }
      }
      this.onChange()
    }
    void check()
    this.timer = setInterval(() => void check(), CHECK_EVERY)
  }

  /** Whether this PC's Wi-Fi is switched on (it must be, to host): shown in Settings before it's needed. */
  private async checkRadio(): Promise<void> {
    try {
      const { stdout } = await run(await hostExe(), ['radio'], { windowsHide: true, timeout: 20_000 })
      const radio = /radio (\w+)/.exec(stdout)?.[1]
      if (radio === 'None') this.set({ radio: 'none', state: 'unavailable', error: 'This PC has no Wi-Fi adapter' })
      else if (radio) this.set({ radio: radio === 'On' ? 'on' : 'off' })
    } catch (err) {
      if (err instanceof Unavailable) this.set({ state: 'unavailable', error: err.message })
    }
  }

  /** Ask Windows to switch the Wi-Fi radio on (the Settings → Phone button). */
  async radioOn(): Promise<void> {
    try {
      const { stdout } = await run(await hostExe(), ['radio-on'], { windowsHide: true, timeout: 20_000 })
      console.log('[direct]', stdout.trim())
    } catch (err) {
      console.warn('[direct] radio on:', err instanceof Error ? err.message : err)
    }
    await this.checkRadio()
    if (this.wanted) {
      this.restarts = 0
      if (this.status.state === 'radio-off') this.status = { ...this.status, state: 'off' }
      this.startHost()
    }
  }

  private set(patch: Partial<DirectWifiStatus>): void {
    this.status = { ...this.status, ...patch }
    this.onChange()
  }

  private startHost(): void {
    if (this.proc || this.restartTimer || this.starting) return
    const { ssid, pass } = this.creds()
    this.set({ state: 'starting', ssid, error: undefined, clients: 0, address: undefined })
    this.starting = true
    hostExe().then(
      (exe) => {
        this.starting = false
        if (this.wanted && !this.proc) this.launch(exe, ssid, pass)
        else this.set({ state: 'off' })
      },
      (err) => {
        this.starting = false
        this.set({ state: err instanceof Unavailable ? 'unavailable' : 'error', error: err instanceof Error ? err.message : String(err) })
      }
    )
  }

  private launch(exe: string, ssid: string, pass: string): void {
    // Addresses this PC had before hosting: the new one is the direct network's.
    this.baseline = new Set(
      Object.values(networkInterfaces())
        .flat()
        .map((a) => a?.address ?? '')
    )
    // stdin stays open: the host stops when it closes (Stitch stops hosting, or quits).
    const proc = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, STITCH_DIRECT_SSID: ssid, STITCH_DIRECT_PASS: pass } })
    this.proc = proc
    let buf = ''
    let unavailable: string | undefined
    let addrTimer: NodeJS.Timeout | null = null
    proc.stdout?.on('data', (b: Buffer) => {
      buf += b.toString('utf8')
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        const [word, ...rest] = line.split(' ')
        const arg = rest.join(' ')
        if (word === 'unavailable') unavailable = arg
        else if (word === 'status' && arg === 'Started') {
          this.restarts = 0
          this.set({ state: 'on', radio: 'on', error: undefined })
          // The virtual adapter gets its address a moment after the group starts.
          let tries = 0
          addrTimer = setInterval(() => {
            const address = directAddress(this.baseline)
            if (address || ++tries > 30) {
              if (addrTimer) clearInterval(addrTimer)
              addrTimer = null
              if (address) this.set({ address })
            }
          }, 1000)
        } else if (word === 'client') this.set({ clients: this.status.clients + 1 })
        else if (word === 'left') this.set({ clients: Math.max(0, this.status.clients - 1) })
        else if (word === 'error') {
          console.warn('[direct]', arg)
          this.status = { ...this.status, error: arg }
        }
      }
    })
    proc.stderr?.on('data', (b: Buffer) => console.warn('[direct]', b.toString('utf8').trim().slice(0, 400)))
    proc.on('error', (err) => this.set({ state: 'error', error: err.message }))
    proc.on('exit', (code) => {
      if (addrTimer) clearInterval(addrTimer)
      if (this.proc !== proc) return
      this.proc = null
      if (code === 3) return this.set({ state: 'radio-off', radio: 'off', error: undefined, clients: 0, address: undefined })
      if (code === 2 || unavailable) return this.set({ state: 'unavailable', error: unavailable, clients: 0, address: undefined })
      if (!this.wanted) return this.set({ state: 'off', clients: 0, address: undefined })
      // Stopped by Windows (the adapter went away, the driver reset): try again with a backoff.
      const delay = Math.min(60_000, 3000 * 2 ** this.restarts++)
      this.set({ state: 'error', error: this.status.error ?? `Direct Wi-Fi stopped (${code ?? 'signal'}) — trying again`, clients: 0, address: undefined })
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null
        if (this.wanted) this.startHost()
      }, delay)
    })
  }

  private stopHost(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    const p = this.proc
    this.proc = null
    if (p) {
      // Closing its stdin stops the publisher cleanly; a host that doesn't go is ended.
      p.stdin?.end()
      setTimeout(() => {
        if (p.exitCode === null) p.kill()
      }, 3000)
    }
    if (this.status.state !== 'unavailable') this.status = { ...this.status, state: 'off', clients: 0, address: undefined, error: undefined }
  }

  /** Quit: stop hosting right away. */
  stop(): void {
    this.wanted = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopHost()
  }

  /** For phones: the network to join, while this PC may host it. */
  credentials(): { ssid: string; pass: string } | undefined {
    return this.status.mode === 'off' || this.status.state === 'unavailable' ? undefined : this.creds()
  }
}
