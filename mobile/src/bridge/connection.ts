// The live link to the PC: one WebSocket carrying every IPC call and event. It tries every known
// address (Wi-Fi, Tailscale, the public "anywhere" address), follows the PC's encrypted relay when the
// public address changes, and hops back to Wi-Fi when you get home. Without the internet (`net.ts`) it keeps
// the app on a Wi-Fi that has none, finds the PC on the local networks by broadcast, and joins the PC's own
// Wi-Fi when that's the only way (by itself after a blip on it, else when the user taps Connect directly).
import { create } from 'zustand'
import { findPc, followWifi, joinDirect, leaveDirect, netState, onNetChanged } from './net'
import { APP_VERSION, DEFAULT_PORT, markDirect, probe, relayLookup, routeOf, savePairing, type Pairing, type Route } from './pairing'

export type LinkState = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'unpaired'

interface LinkStore {
  state: LinkState
  pairing: Pairing | null
  /** Base URL in use (e.g. http://192.168.1.2:47847 or https://…trycloudflare.com). */
  endpoint: string | null
  /** Short host for display. */
  host: string | null
  route: Route
  pcName: string
  pcVersion?: string
  error?: string
  /** Consecutive failed attempts (drives the offline UI). */
  failures: number
  /** When the link last dropped (ms), null while connected. */
  downSince: number | null
  /** Joining the PC's own Wi-Fi right now. */
  joining?: boolean
  /** The app is in the background with nothing that needs the PC: the link is closed until it comes back (`rest`). */
  resting?: boolean
}

/**
 * How long the app sits in the background before the link rests. Every event the PC sends (a render's progress up
 * to 5× a second, every document change) kept the phone's CPU and radio working in a pocket — the heat and the
 * battery — while nobody could see any of it. Coming back opens the link again and catches up (`db:since`).
 */
const REST_AFTER_MS = 45_000

export const useLink = create<LinkStore>(() => ({ state: 'idle', pairing: null, endpoint: null, host: null, route: 'LAN', pcName: '', failures: 0, downSince: null }))

const hostOf = (endpoint: string): string => {
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

// ─── Wire codec (binary as base64, like the PC side) ─────────────────────────

const BYTES = '$b64'

function toB64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

/**
 * JSON drops `undefined` object values (and makes array ones null): a patch like `{ ultraBudget: undefined }` reached
 * the PC as `{}` and cleared nothing. With `keepUndefined` (a PC that says it restores them — `caps` in its `ready`)
 * each one goes as `{ "$undef": 1 }` and the PC hands its handler a key holding undefined, as Electron's IPC does
 * from its own window (`src/main/remote/codec.ts`). Older PCs get the old encoding.
 */
const UNDEF = '$undef'

function encode(v: unknown, keepUndefined = false): string {
  return JSON.stringify(v, (k, x) => {
    if (x === undefined) return keepUndefined && k !== '' ? { [UNDEF]: 1 } : x
    if (x instanceof Uint8Array) return { [BYTES]: toB64(x) }
    if (x instanceof ArrayBuffer) return { [BYTES]: toB64(new Uint8Array(x)) }
    return x
  })
}

/**
 * JSON turns an `undefined` argument into null, and the PC handler's default then doesn't apply (`importFiles(paths)`
 * sent `assets:import(paths, null)` → "Cannot read properties of null (reading 'name')"). Arguments left out at the
 * end are simply not sent; the PC also reads top-level nulls from phones as "not given".
 */
function wireArgs(args: unknown[]): unknown[] {
  let n = args.length
  while (n > 0 && args[n - 1] === undefined) n--
  return n === args.length ? args : args.slice(0, n)
}

/** Messages carrying binary are rare; the rest parse without a reviver (several times faster on big lists). */
function decode(text: string): unknown {
  if (!text.includes(`"${BYTES}"`)) return JSON.parse(text)
  return JSON.parse(text, (_k, x) => {
    if (x && typeof x === 'object' && !Array.isArray(x) && typeof x[BYTES] === 'string' && Object.keys(x).length === 1) {
      const bin = atob(x[BYTES])
      const out = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
      return out
    }
    return x
  })
}

// ─── Connection ──────────────────────────────────────────────────────────────

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

type Listener = (payload: unknown) => void

/** Calls that may legitimately run for a long time on the PC. */
const SLOW = /^(gen:wait|llm:complete|voice:|models:install|civitai:download|skills:analyze|assets:import|editor:|models:identify|sys:detect|update:check|connectors:test)/

class Link {
  private ws: WebSocket | null = null
  private seq = 0
  private pending = new Map<number, Pending>()
  private waiting: { run: () => void; fail: (e: Error) => void; timer: ReturnType<typeof setTimeout> }[] = []
  private listeners = new Map<string, Set<Listener>>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private localTimer: ReturnType<typeof setInterval> | null = null
  private pongAt = 0
  private attempt = 0
  private stopped = true
  private relayAt = 0
  /** Closing on purpose to hop to a better route. */
  private switching = false
  private readyListeners = new Set<() => void>()
  private localAt = 0
  /** Joined the PC's Wi-Fi by itself during this outage already (it asks at most once per outage). */
  private triedDirect = false
  private offNet: (() => void) | null = null
  /** The PC restores undefined values in call arguments (said in its `ready`; each connection may be another PC build). */
  private keepUndefined = false

  get ready(): boolean {
    return useLink.getState().state === 'ready'
  }

  start(pairing: Pairing): void {
    this.stopped = false
    this.attempt = 0
    // A network came or went (Wi-Fi joined, internet lost): follow it and try again at once.
    this.offNet ??= onNetChanged((s) => {
      void followWifi(s).finally(() => this.kick())
    })
    useLink.setState({ pairing, pcName: pairing.pcName, state: 'connecting', error: undefined, failures: 0, downSince: null })
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.offNet?.()
    this.offNet = null
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.closeSocket()
    useLink.setState({ state: 'idle', endpoint: null, host: null })
  }

  /** Try again right now (app resumed, network changed, user tapped Retry). */
  kick(): void {
    if (this.stopped) return
    // Resting in the background: a network change doesn't wake it; coming back on screen does.
    if (this.resting) {
      if (typeof document !== 'undefined' && document.hidden) return
      return this.wake()
    }
    if (useLink.getState().state === 'ready') {
      // Still alive after the phone slept? A socket that died meanwhile doesn't say so: no answer soon = reconnect.
      const asked = Date.now()
      const ws = this.ws
      this.ping()
      setTimeout(() => {
        if (this.ws === ws && ws?.readyState === WebSocket.OPEN && this.pongAt < asked) ws.close()
      }, 5000)
      void this.preferLocal()
      return
    }
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.attempt = 0
    // An attempt at another address can take seconds to give up: start again from the one that worked last.
    const p = useLink.getState().pairing
    if (this.ws && p && useLink.getState().endpoint !== this.endpointsInOrder(p)[0]) this.closeSocket()
    if (!this.ws) this.connect()
  }

  onReady(fn: () => void): () => void {
    this.readyListeners.add(fn)
    return () => this.readyListeners.delete(fn)
  }

  private endpointsInOrder(p: Pairing): string[] {
    // Last good first, then local before public.
    const rank = (e: string): number => (routeOf(e) === 'LAN' ? 0 : routeOf(e) === 'Tailscale' ? 1 : 2)
    const rest = [...p.endpoints].sort((a, b) => rank(a) - rank(b))
    return [...new Set(p.lastEndpoint ? [p.lastEndpoint, ...rest] : rest)]
  }

  private update(p: Pairing): void {
    useLink.setState({ pairing: p })
    if (p.pcId !== 'dev') void savePairing(p)
  }

  private connect(): void {
    const p = useLink.getState().pairing
    if (!p || this.stopped) return
    const list = this.endpointsInOrder(p)
    const endpoint = list[this.attempt % list.length]
    const s = useLink.getState()
    useLink.setState({ state: s.state === 'connecting' || s.state === 'idle' ? 'connecting' : 'reconnecting', endpoint, host: hostOf(endpoint), route: routeOf(endpoint) })

    let ws: WebSocket
    try {
      ws = new WebSocket(`${endpoint.replace(/^http/i, 'ws')}/api/ws`)
    } catch {
      this.scheduleRetry()
      return
    }
    this.ws = ws
    let authed = false
    // Public tunnels take longer to open than the LAN.
    const openTimer = setTimeout(() => {
      if (!authed) ws.close()
    }, routeOf(endpoint) === 'Internet' ? 9000 : 4000)

    ws.onopen = () => ws.send(encode({ t: 'auth', token: p.token, device: { appVersion: APP_VERSION } }))
    ws.onmessage = (ev) => {
      let msg: {
        t: string
        id?: number
        ok?: boolean
        v?: unknown
        e?: string
        ev?: string
        p?: unknown
        reason?: string
        mediaKey?: string
        pc?: { name: string; version: string }
        endpoints?: string[]
        rendezvous?: Pairing['rendezvous']
        direct?: Pairing['direct']
        /** What the PC's wire understands (`undefined`: it restores marked undefined values). */
        caps?: string[]
      }
      try {
        msg = decode(String(ev.data)) as typeof msg
      } catch {
        return
      }
      switch (msg.t) {
        case 'ready': {
          authed = true
          clearTimeout(openTimer)
          this.attempt = 0
          this.triedDirect = false
          this.keepUndefined = Array.isArray(msg.caps) && msg.caps.includes('undefined')
          const cur = useLink.getState().pairing ?? p
          const next: Pairing = {
            ...cur,
            lastEndpoint: endpoint,
            mediaKey: msg.mediaKey ?? cur.mediaKey,
            pcName: msg.pc?.name ?? cur.pcName,
            rendezvous: msg.rendezvous ?? cur.rendezvous,
            direct: msg.direct ?? cur.direct,
            viaDirect: routeOf(endpoint) === 'Direct' || undefined,
            // Fresh list from the PC, plus whatever worked before (kept for fallback).
            endpoints: [...new Set([...(msg.endpoints ?? []), endpoint, ...cur.endpoints])].slice(0, 10)
          }
          this.update(next)
          useLink.setState({ state: 'ready', endpoint, host: hostOf(endpoint), route: routeOf(endpoint), pcName: next.pcName, pcVersion: msg.pc?.version, failures: 0, downSince: null, error: undefined })
          this.startPing()
          for (const w of this.waiting.splice(0)) {
            clearTimeout(w.timer)
            w.run()
          }
          for (const fn of this.readyListeners) fn()
          break
        }
        case 'endpoints': {
          const cur = useLink.getState().pairing
          if (cur && msg.endpoints) this.update({ ...cur, endpoints: [...new Set([...msg.endpoints, ...cur.endpoints])].slice(0, 10), rendezvous: msg.rendezvous ?? cur.rendezvous, direct: msg.direct ?? cur.direct })
          break
        }
        case 'denied':
          authed = true
          clearTimeout(openTimer)
          this.stopped = true
          useLink.setState({ state: 'unpaired', error: msg.reason })
          this.failAll(new Error(msg.reason ?? 'Not paired'))
          break
        case 'res': {
          const pend = this.pending.get(msg.id!)
          if (!pend) return
          this.pending.delete(msg.id!)
          clearTimeout(pend.timer)
          if (msg.ok) pend.resolve(msg.v ?? undefined)
          else pend.reject(new Error(msg.e ?? 'Failed on the PC'))
          break
        }
        case 'ev':
          this.dispatch(msg.ev!, msg.p)
          break
        case 'pong':
          this.pongAt = Date.now()
          break
      }
    }
    ws.onclose = (ev) => {
      clearTimeout(openTimer)
      if (this.ws !== ws) return
      this.ws = null
      this.stopTimers()
      // Calls in flight can't complete on a dead socket.
      for (const [id, pend] of this.pending) {
        clearTimeout(pend.timer)
        pend.reject(new Error('Lost connection to your PC'))
        this.pending.delete(id)
      }
      if (this.switching) {
        this.switching = false
        this.attempt = 0
        this.connect()
        return
      }
      if (ev.code === 4003) {
        this.stopped = true
        useLink.setState({ state: 'unpaired', error: ev.reason || 'This phone was unpaired on the PC.' })
        return
      }
      if (this.stopped) return
      // In the background with nothing needing the PC, a dropped link isn't chased: Android cuts a backgrounded app's
      // network a few seconds after it leaves the screen, and the retries (every address, the relay, Wi-Fi broadcasts)
      // kept the phone busy in a pocket for nothing. Coming back on screen connects again.
      if (this.hidden() && !this.held()) return this.restNow()
      if (useLink.getState().state === 'ready') useLink.setState({ downSince: Date.now() })
      this.scheduleRetry()
    }
    ws.onerror = () => {
      /* onclose follows */
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return
    this.attempt++
    const s = useLink.getState()
    const n = s.pairing?.endpoints.length ?? 1
    // Cycle every address quickly, then back off; after each full round ask the relay where the PC is.
    const fullRound = this.attempt % n === 0
    const round = Math.floor((this.attempt - 1) / Math.max(1, n))
    const delay = fullRound ? Math.min(8000, 600 * 2 ** Math.min(round, 4)) : 120
    useLink.setState({ state: 'reconnecting', failures: s.failures + 1, downSince: s.downSince ?? Date.now() })
    if (fullRound) {
      void this.followRelay()
      void this.recoverLocal()
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.hidden() && !this.held()) return this.restNow()
      this.connect()
    }, delay)
  }

  /** The PC's public address may have changed while we were away: read it from the relay. */
  private async followRelay(): Promise<void> {
    const p = useLink.getState().pairing
    if (!p?.rendezvous || Date.now() - this.relayAt < 30_000) return
    this.relayAt = Date.now()
    const url = await relayLookup(p.rendezvous)
    const cur = useLink.getState().pairing
    if (!url || !cur || cur.endpoints[0] === url) return
    // Put it first and try it next.
    this.update({ ...cur, endpoints: [url, ...cur.endpoints.filter((e) => e !== url)].slice(0, 10), lastEndpoint: url })
    this.attempt = 0
  }

  /**
   * No address answered: look nearby. Keep the app on a Wi-Fi without internet, broadcast for the PC on the local
   * networks (its address may have changed), and — when the last connection was over the PC's own Wi-Fi — join it again.
   */
  private async recoverLocal(): Promise<void> {
    const p = useLink.getState().pairing
    if (!p || p.pcId === 'dev' || Date.now() - this.localAt < 12_000) return
    this.localAt = Date.now()
    const net = await netState()
    if (!net) return
    await followWifi(net)
    const found = await findPc(p.pcId)
    const cur = useLink.getState().pairing
    if (found.length && cur) {
      const eps = found.map((f) => `http://${f.address}:${f.port}`)
      for (const f of found) if (f.direct) markDirect(f.address)
      this.update({ ...cur, endpoints: [...new Set([...eps, ...cur.endpoints])].slice(0, 10), lastEndpoint: eps[0] })
      this.attempt = 0
      return
    }
    if (cur?.viaDirect && cur.direct && !net.direct.joined && !this.triedDirect) {
      this.triedDirect = true
      await this.connectDirect().catch((err) => console.warn('[link] direct Wi-Fi:', err))
    }
  }

  /** Join the PC's own Wi-Fi network (Android asks the user the first time) and connect over it. Throws with a reason. */
  async connectDirect(): Promise<void> {
    const p = useLink.getState().pairing
    if (!p?.direct) throw new Error('Your PC hasn’t shared a direct Wi-Fi network yet — connect once over Wi-Fi or the internet, and check Settings → Phone on the PC.')
    useLink.setState({ joining: true })
    try {
      const st = await joinDirect(p.direct.ssid, p.direct.pass)
      // The PC is the network's gateway; its port is the one it answers the broadcast with.
      const found = await findPc(p.pcId, 2500)
      const at = found.find((f) => f.direct) ?? found[0]
      const host = at?.address ?? st.direct.gateway
      if (!host) throw new Error('Joined the PC’s Wi-Fi, but the PC didn’t answer on it.')
      markDirect(host)
      const port = at?.port ?? Number(new URL(p.lastEndpoint ?? p.endpoints[0] ?? `http://x:${DEFAULT_PORT}`).port || DEFAULT_PORT)
      const endpoint = `http://${host}:${port}`
      const cur = useLink.getState().pairing ?? p
      this.update({ ...cur, endpoints: [...new Set([endpoint, ...cur.endpoints])].slice(0, 10), lastEndpoint: endpoint, viaDirect: true })
      this.attempt = 0
      if (useLink.getState().state === 'ready') {
        if (this.ws) {
          this.switching = true
          this.ws.close()
        }
      } else {
        if (this.retryTimer) clearTimeout(this.retryTimer)
        this.retryTimer = null
        if (!this.ws) this.connect()
      }
    } finally {
      useLink.setState({ joining: false })
    }
  }

  /** Stop using the PC's own Wi-Fi and go back to the phone's usual networks. */
  async leaveDirect(): Promise<void> {
    await leaveDirect()
    const cur = useLink.getState().pairing
    if (cur) this.update({ ...cur, viaDirect: undefined, lastEndpoint: cur.endpoints.find((e) => routeOf(e) !== 'Direct') ?? cur.lastEndpoint })
    this.attempt = 0
    if (this.ws) {
      this.switching = true
      this.ws.close()
    } else this.kick()
  }

  /** Connected over the internet but home again? Hop to the direct Wi-Fi route. */
  private async preferLocal(): Promise<void> {
    const s = useLink.getState()
    // On the PC's own Wi-Fi the app is bound to it: other routes can't be probed from here.
    if (s.state !== 'ready' || s.route === 'LAN' || s.route === 'Direct' || !s.pairing) return
    const local = s.pairing.endpoints.filter((e) => routeOf(e) !== 'Internet' && e !== s.endpoint)
    if (!local.length) return
    const hit = await probe(local, s.pairing.pcId, 2000)
    if (!hit || useLink.getState().endpoint !== s.endpoint) return
    if (routeOf(hit.endpoint) === 'Tailscale' && s.route === 'Tailscale') return
    this.update({ ...s.pairing, lastEndpoint: hit.endpoint })
    this.attempt = 0
    // Only swap when idle, so nothing in flight is cut off.
    if (this.pending.size === 0 && this.ws) {
      this.switching = true
      this.ws.close()
    }
  }

  private closeSocket(): void {
    const ws = this.ws
    this.ws = null
    this.stopTimers()
    if (ws) {
      ws.onclose = null
      ws.close()
    }
  }

  /**
   * Keep-alive pings and the look for a better route — only while the app is on screen: in the background they woke
   * the phone's radio every 10 s for nothing (the PC's own heartbeat keeps the socket; coming back pings at once).
   */
  private startPing(): void {
    this.stopTimers()
    this.pongAt = Date.now()
    if (typeof document !== 'undefined' && document.hidden) return
    this.pingTimer = setInterval(() => this.ping(), 10_000)
    this.localTimer = setInterval(() => void this.preferLocal(), 45_000)
  }

  /** The app went to the background or came back (the visibilitychange listener below). */
  shown(visible: boolean): void {
    if (!visible) this.planRest()
    else {
      this.cancelRest()
      if (this.resting) return this.wake()
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || useLink.getState().state !== 'ready') return visible ? this.kick() : undefined
    if (!visible) return this.stopTimers()
    this.startPing()
    this.kick()
  }

  // ─── Resting in the background ─────────────────────────────────────────────

  private restTimer: ReturnType<typeof setTimeout> | null = null
  private resting = false
  private holds: (() => boolean)[] = []

  /** Keep the link open in the background while `need()` says so (a call, music, an upload, a render on the phone…). */
  holdWhile(need: () => boolean): void {
    this.holds.push(need)
  }

  private held(): boolean {
    return this.pending.size > 0 || this.waiting.length > 0 || this.holds.some((h) => {
      try {
        return h()
      } catch {
        return false
      }
    })
  }

  private planRest(): void {
    this.cancelRest()
    // Dev builds: localStorage stitch.dev.restMs shortens it for tests.
    const dev = import.meta.env.DEV || import.meta.env.MODE === 'development' ? Number(globalThis.localStorage?.getItem('stitch.dev.restMs')) : 0
    this.restTimer = setTimeout(() => this.rest(), dev > 0 ? dev : REST_AFTER_MS)
  }

  private cancelRest(): void {
    if (this.restTimer) clearTimeout(this.restTimer)
    this.restTimer = null
  }

  private hidden(): boolean {
    return typeof document !== 'undefined' && document.hidden
  }

  private rest(): void {
    this.restTimer = null
    if (!this.hidden() || this.stopped || this.resting) return
    // Something still needs the PC: look again a little later.
    if (this.held()) return this.planRest()
    this.restNow()
  }

  /** Close the link (or stop trying to reach the PC) until the app is on screen again. */
  private restNow(): void {
    this.cancelRest()
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.resting = true
    this.closeSocket()
    // Not an outage: no banner, no offline copy when it comes back.
    useLink.setState({ state: 'idle', resting: true, failures: 0, downSince: null })
  }

  /** Back from a rest: connect again (and rest again later when it was only a background call that needed it). */
  private wake(): void {
    if (!this.resting) return
    this.resting = false
    useLink.setState({ resting: false })
    this.attempt = 0
    if (!this.ws) this.connect()
    if (typeof document !== 'undefined' && document.hidden) this.planRest()
  }

  private stopTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    if (this.localTimer) clearInterval(this.localTimer)
    this.pingTimer = null
    this.localTimer = null
  }

  private ping(): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    // No pong for two rounds → the socket is dead (Wi-Fi switched, PC slept).
    if (Date.now() - this.pongAt > 25_000) {
      ws.close()
      return
    }
    ws.send('{"t":"ping"}')
  }

  /** Reject the calls waiting for the link to come back (the offline copy takes them over). */
  failWaiting(err: Error): void {
    for (const w of this.waiting.splice(0)) {
      clearTimeout(w.timer)
      w.fail(err)
    }
  }

  private failAll(err: Error): void {
    for (const [, pend] of this.pending) {
      clearTimeout(pend.timer)
      pend.reject(err)
    }
    this.pending.clear()
    for (const w of this.waiting.splice(0)) {
      clearTimeout(w.timer)
      w.fail(err)
    }
  }

  call(ch: string, args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const send = (): void => {
        const ws = this.ws
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          reject(new Error('Lost connection to your PC'))
          return
        }
        const id = ++this.seq
        const timer = setTimeout(
          () => {
            this.pending.delete(id)
            reject(new Error(`Your PC didn't answer (${ch})`))
          },
          SLOW.test(ch) ? 30 * 60_000 : 90_000
        )
        this.pending.set(id, { resolve, reject, timer })
        ws.send(encode({ t: 'call', id, ch, a: wireArgs(args) }, this.keepUndefined))
      }
      if (this.ready && this.ws) return send()
      if (useLink.getState().state === 'unpaired') return reject(new Error('This phone is not paired with a PC'))
      // Something in the background needs the PC while the link rests: open it for this.
      if (this.resting) this.wake()
      // Hold the call until the link is back (briefly).
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w.timer !== timer)
        reject(new Error("Can't reach your PC right now"))
      }, 20_000)
      this.waiting.push({ run: send, fail: reject, timer })
    })
  }

  on(event: string, fn: Listener): () => void {
    let set = this.listeners.get(event)
    if (!set) this.listeners.set(event, (set = new Set()))
    set.add(fn)
    return () => set!.delete(fn)
  }

  /** Deliver an event to listeners (from the PC, or produced on the phone). */
  dispatch(event: string, payload: unknown): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(payload)
      } catch (err) {
        console.error(`[link] listener for ${event} failed`, err)
      }
    }
  }

  /** Base URL of the PC's HTTP server for the current route. */
  baseUrl(): string {
    const s = useLink.getState()
    return s.endpoint ?? s.pairing?.lastEndpoint ?? s.pairing?.endpoints[0] ?? ''
  }
}

export const link = new Link()
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as { __link: unknown }).__link = { link, useLink }

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => link.shown(!document.hidden))
