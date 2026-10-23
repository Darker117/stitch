// The live link to the PC: one WebSocket carrying every IPC call and event. It tries every known
// address (Wi-Fi, Tailscale, the public "anywhere" address), follows the PC's encrypted relay when the
// public address changes, and hops back to Wi-Fi when you get home. Without the internet (`net.ts`) it keeps
// the app on a Wi-Fi that has none, finds the PC on the local networks by broadcast, and joins the PC's own
// Wi-Fi when that's the only way (by itself after a blip on it, else when the user taps Connect directly).
//
// A dropped connection loses nothing (PCs whose `ready` lists `caps: ['resume']`, `src/main/remote/sessions.ts`):
// - **Session**: the phone names one per app run and says the last event it saw when it signs in; the PC numbers
//   every event and, within 3 minutes, replays exactly what was missed (`resumed`) — render progress, a reply
//   streaming in, document changes. Events seen twice (a replay overlapping) are dropped by number.
// - **Calls**: each carries a request id (`rid`) that stays the same when it's sent again. Calls in flight when the
//   socket drops wait and go again on the next connection; the PC answers a call it already ran from its record and
//   joins one still running — never twice. A PC that restarted meanwhile (`epoch`) only gets the reads again.
// - **Dead sockets**: a call that hears nothing for 4 s sends a ping; still nothing 3.5 s later = the socket is dead,
//   replaced at once (a half-open socket had held calls until their 90 s timeout).
// - **Addresses in parallel**: up to three are tried, 1.2 s apart; the first to answer is used — leaving home no
//   longer waits out the Wi-Fi address's timeout before trying Tailscale / the internet.
// `useLink` also carries the round-trip time and a short log of what the link did (the PC sheet shows it).
import { create } from 'zustand'
import { findPc, followWifi, joinDirect, leaveDirect, netState, onNetChanged } from './net'
import { APP_VERSION, DEFAULT_PORT, markDirect, probe, relayLookup, routeOf, savePairing, type Pairing, type Route } from './pairing'

export type LinkState = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'unpaired'

export interface LinkLogEntry {
  at: number
  text: string
  /** good (connected / resumed) / bad (lost, failed) / info. */
  tone: 'good' | 'bad' | 'info'
}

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
  /** The last connection picked up the session where it left off (nothing to catch up on). */
  resumed?: boolean
  /** Round-trip time of the last ping (ms). */
  rtt?: number
  /** What the link did lately, newest last. */
  log: LinkLogEntry[]
}

/**
 * How long the app sits in the background before the link rests. Every event the PC sends (a render's progress up
 * to 5× a second, every document change) kept the phone's CPU and radio working in a pocket — the heat and the
 * battery — while nobody could see any of it. Coming back opens the link again and catches up (`db:since`).
 */
const REST_AFTER_MS = 45_000
/** A call made while the link is down waits this long for it before failing. */
const REACH_MS = 20_000
/** Silence after a call before the socket is pinged; then how long the ping may take. */
const SILENT_MS = 4000
const PING_GRACE_MS = 3500
/** Addresses tried at once, and the gap between starting them. */
const PARALLEL = 3
const STAGGER_MS = 1200

export const useLink = create<LinkStore>(() => ({ state: 'idle', pairing: null, endpoint: null, host: null, route: 'LAN', pcName: '', failures: 0, downSince: null, log: [] }))

const hostOf = (endpoint: string): string => {
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

const ROUTE_WORDS: Record<Route, string> = { LAN: 'Wi-Fi', Tailscale: 'Tailscale', Internet: 'the internet', Direct: 'the PC’s own Wi-Fi' }

/** A line in the link's log (kept short: the last 40). */
function note(text: string, tone: LinkLogEntry['tone'] = 'info'): void {
  const log = useLink.getState().log
  const last = log[log.length - 1]
  if (last && last.text === text && Date.now() - last.at < 5000) return
  useLink.setState({ log: [...log, { at: Date.now(), text, tone }].slice(-40) })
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

const randomId = (): string => {
  const a = new Uint8Array(9)
  crypto.getRandomValues(a)
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('')
}

// ─── Connection ──────────────────────────────────────────────────────────────

/** A call to the PC, from the moment it's made until it's answered — across reconnects. */
interface Call {
  rid: string
  ch: string
  args: unknown[]
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  /** The call's own time limit (from when it was made). */
  deadline: ReturnType<typeof setTimeout>
  /** Waiting for the link: how long it may wait. */
  reach: ReturnType<typeof setTimeout> | null
  /** The socket message id it was last sent with (null = not on a socket now). */
  id: number | null
  /** The PC run it was sent to (a different one after a reconnect = it may not have kept the call's record). */
  sentTo?: string
}

type Listener = (payload: unknown) => void

/** Calls that may legitimately run for a long time on the PC. */
const SLOW = /^(gen:wait|llm:complete|voice:|models:install|civitai:download|skills:analyze|assets:import|editor:|models:identify|sys:detect|update:check|connectors:test)/
/** Calls that change nothing: sent again even to a PC that restarted meanwhile. */
const SAFE = /^(db:(get|list|since)|settings:get|gen:(jobs|recipes|recipesIf|graph)|comfy:status|models:local|llm:(models|connectors|loadState)|mind:(status|thoughts|inside|memories|snapshot)|remote:status|voice:(engines|chatStatus|chatVoices)|[\w-]+:(status|list|get|peek|info|usage))$/

/** An attempt at one address during a round. */
interface Attempt {
  endpoint: string
  ws: WebSocket
  started: number
  dead: boolean
}

class Link {
  private ws: WebSocket | null = null
  private seq = 0
  /** Every unanswered call by request id; `onSocket` = the ones sent on the current socket, by message id. */
  private calls = new Map<string, Call>()
  private onSocket = new Map<number, Call>()
  private listeners = new Map<string, Set<Listener>>()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private localTimer: ReturnType<typeof setInterval> | null = null
  private watchTimer: ReturnType<typeof setTimeout> | null = null
  private lastRx = 0
  private pingSentAt = 0
  private rounds = 0
  private stopped = true
  private relayAt = 0
  /** Closing on purpose to hop to a better route. */
  private switching = false
  private readyListeners = new Set<(info: { resumed: boolean }) => void>()
  private localAt = 0
  /** Joined the PC's Wi-Fi by itself during this outage already (it asks at most once per outage). */
  private triedDirect = false
  private offNet: (() => void) | null = null
  /** The PC restores undefined values in call arguments (said in its `ready`; each connection may be another PC build). */
  private keepUndefined = false
  /** The PC keeps sessions: events numbered and replayed, calls answered once by request id. */
  private resumable = false
  /** This app run's session, and the last event of it this phone saw. */
  private readonly session = randomId()
  private lastSeq = 0
  /** The PC run the link is on (from its `ready`). */
  private epoch: string | undefined
  private round: { attempts: Attempt[]; timers: ReturnType<typeof setTimeout>[]; started: number; left: number } | null = null

  get ready(): boolean {
    return useLink.getState().state === 'ready'
  }

  start(pairing: Pairing): void {
    this.stopped = false
    this.rounds = 0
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
    this.endRound()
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
      // Still alive after the phone slept / the network changed? A socket that died meanwhile doesn't say so.
      this.check(3000)
      void this.preferLocal()
      return
    }
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.rounds = 0
    // A round that started a moment ago keeps going; an older one starts again from the address that worked last.
    if (this.round && Date.now() - this.round.started < 1500) return
    this.endRound()
    this.connect()
  }

  onReady(fn: (info: { resumed: boolean }) => void): () => void {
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

  // ─── Rounds: addresses tried in parallel ───────────────────────────────────

  /** A round: the address that worked last at once, up to two more 1.2 s apart (rotating through the rest). */
  private connect(): void {
    const p = useLink.getState().pairing
    if (!p || this.stopped || this.ws) return
    this.endRound()
    const list = this.endpointsInOrder(p)
    const picks = [list[0]]
    const others = list.slice(1)
    for (let j = 0; j < Math.min(PARALLEL - 1, others.length); j++) picks.push(others[(this.rounds * (PARALLEL - 1) + j) % others.length])
    const order = [...new Set(picks)]
    const s = useLink.getState()
    useLink.setState({ state: s.state === 'connecting' || s.state === 'idle' ? 'connecting' : 'reconnecting', endpoint: order[0], host: hostOf(order[0]), route: routeOf(order[0]) })
    const round = { attempts: [] as Attempt[], timers: [] as ReturnType<typeof setTimeout>[], started: Date.now(), left: order.length }
    this.round = round
    const go = (endpoint: string): void => {
      round.left--
      if (this.round === round && !this.ws) this.launch(endpoint, p)
      this.roundFailed(round)
    }
    order.forEach((endpoint, i) => {
      if (i === 0) go(endpoint)
      else round.timers.push(setTimeout(() => go(endpoint), STAGGER_MS * i))
    })
  }

  private endRound(): void {
    const r = this.round
    this.round = null
    if (!r) return
    for (const t of r.timers) clearTimeout(t)
    for (const a of r.attempts) {
      if (a.ws === this.ws) continue
      a.dead = true
      a.ws.onopen = a.ws.onmessage = a.ws.onclose = a.ws.onerror = null
      try {
        a.ws.close()
      } catch {
        /* closing */
      }
    }
  }

  /** The round is over when none of its attempts is alive and none is still to start. */
  private roundFailed(round: NonNullable<Link['round']>): void {
    if (this.round !== round || this.ws) return
    if (round.left > 0 || round.attempts.some((a) => !a.dead)) return
    this.round = null
    for (const t of round.timers) clearTimeout(t)
    this.scheduleRetry()
  }

  private launch(endpoint: string, p: Pairing): void {
    const round = this.round
    if (!round) return
    let ws: WebSocket
    try {
      ws = new WebSocket(`${endpoint.replace(/^http/i, 'ws')}/api/ws`)
    } catch {
      return
    }
    const attempt: Attempt = { endpoint, ws, started: Date.now(), dead: false }
    round.attempts.push(attempt)
    let won = false
    let authed = false
    // Public tunnels take longer to open than the LAN.
    const openTimer = setTimeout(() => {
      if (!authed) ws.close()
    }, routeOf(endpoint) === 'Internet' ? 9000 : 4000)
    // The first address to open signs in; the others are closed unsigned (two sockets claiming the session would
    // have the PC drop the first).
    ws.onopen = () => {
      if (this.ws || this.round !== round || this.pendingWinner) {
        attempt.dead = true
        ws.close()
        return
      }
      this.pendingWinner = ws
      ws.send(encode({ t: 'auth', token: p.token, device: { appVersion: APP_VERSION }, session: { id: this.session, lastSeq: this.lastSeq } }))
    }
    ws.onmessage = (ev) => {
      this.lastRx = Date.now()
      let msg: WireMessage
      try {
        msg = decode(String(ev.data)) as WireMessage
      } catch {
        return
      }
      if (!won) {
        if (msg.t === 'ready') {
          authed = true
          clearTimeout(openTimer)
          won = true
          this.win(ws, endpoint, msg, attempt.started)
        } else if (msg.t === 'denied') {
          authed = true
          clearTimeout(openTimer)
          this.denied(msg.reason)
        }
        return
      }
      this.onMessage(msg)
    }
    ws.onclose = (ev) => {
      clearTimeout(openTimer)
      attempt.dead = true
      if (this.pendingWinner === ws) this.pendingWinner = null
      if (won && this.ws === ws) return this.lost(ws, ev)
      if (ev.code === 4003) return this.denied(ev.reason || 'This phone was unpaired on the PC.')
      this.roundFailed(round)
    }
    ws.onerror = () => {
      /* onclose follows */
    }
  }

  private pendingWinner: WebSocket | null = null

  // ─── Connected ─────────────────────────────────────────────────────────────

  private win(ws: WebSocket, endpoint: string, msg: WireMessage, startedAt: number): void {
    this.ws = ws
    this.pendingWinner = null
    this.endRound()
    this.rounds = 0
    this.triedDirect = false
    this.keepUndefined = Array.isArray(msg.caps) && msg.caps.includes('undefined')
    this.resumable = Array.isArray(msg.caps) && msg.caps.includes('resume') && msg.session === this.session
    const restarted = !!this.epoch && !!msg.epoch && this.epoch !== msg.epoch
    this.epoch = msg.epoch
    const resumed = this.resumable && msg.resumed === true
    // Not resumed: numbering goes on from the PC's; what was missed is caught up in full (the ready listeners).
    if (this.resumable && !resumed) this.lastSeq = msg.seq ?? 0
    const cur = useLink.getState().pairing
    if (!cur) return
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
    const wasDown = useLink.getState().downSince
    useLink.setState({ state: 'ready', endpoint, host: hostOf(endpoint), route: routeOf(endpoint), pcName: next.pcName, pcVersion: msg.pc?.version, failures: 0, downSince: null, error: undefined, resumed })
    note(`Connected over ${ROUTE_WORDS[routeOf(endpoint)]} (${hostOf(endpoint)}) in ${Date.now() - startedAt} ms`, 'good')
    if (restarted) note('Your PC restarted meanwhile — catching up in full')
    else if (resumed && wasDown) note(`Picked up where it left off${wasDown ? ` after ${Math.round((Date.now() - wasDown) / 1000)} s` : ''}`, 'good')
    this.startPing()
    this.resend(restarted)
    for (const fn of this.readyListeners) fn({ resumed })
  }

  /** The calls waiting for the link: sent now (calls a restarted PC can't have kept only when they change nothing). */
  private resend(restarted: boolean): void {
    let again = 0
    for (const call of [...this.calls.values()]) {
      if (call.id !== null) continue
      if (call.sentTo && (restarted || !this.resumable) && !SAFE.test(call.ch)) {
        this.settle(call, new Error(restarted ? 'Your PC restarted while this was running — try again.' : 'Lost connection to your PC'))
        continue
      }
      if (call.sentTo) again++
      this.send(call)
    }
    if (again) note(`Sent ${again} unfinished call${again > 1 ? 's' : ''} again`)
  }

  private onMessage(msg: WireMessage): void {
    switch (msg.t) {
      case 'endpoints': {
        const cur = useLink.getState().pairing
        if (cur && msg.endpoints) this.update({ ...cur, endpoints: [...new Set([...msg.endpoints, ...cur.endpoints])].slice(0, 10), rendezvous: msg.rendezvous ?? cur.rendezvous, direct: msg.direct ?? cur.direct })
        break
      }
      case 'denied':
        this.denied(msg.reason)
        break
      case 'res': {
        const call = this.onSocket.get(msg.id!)
        if (!call) return
        this.onSocket.delete(msg.id!)
        if (msg.ok) this.settle(call, undefined, msg.v ?? undefined)
        else this.settle(call, new Error(msg.e ?? 'Failed on the PC'))
        break
      }
      case 'ev':
        // Numbered events (a session): one seen already (a replay overlapping) isn't delivered twice.
        if (typeof msg.s === 'number') {
          if (msg.s <= this.lastSeq) return
          this.lastSeq = msg.s
        }
        this.dispatch(msg.ev!, msg.p)
        break
      case 'pong':
        if (this.pingSentAt) {
          const rtt = Date.now() - this.pingSentAt
          this.pingSentAt = 0
          const prev = useLink.getState().rtt
          if (prev === undefined || Math.abs(prev - rtt) > Math.max(15, prev * 0.2)) useLink.setState({ rtt })
        }
        break
    }
  }

  private denied(reason?: string): void {
    this.stopped = true
    this.endRound()
    useLink.setState({ state: 'unpaired', error: reason ?? 'This phone is not paired with the PC' })
    note(reason ?? 'The PC no longer knows this phone', 'bad')
    this.failAll(new Error(reason ?? 'Not paired'))
  }

  /** The connected socket closed. */
  private lost(ws: WebSocket, ev: CloseEvent): void {
    if (this.ws !== ws) return
    this.ws = null
    this.stopTimers()
    // Calls in flight wait for the next connection (the PC answers them once — `resend`), or fail on a PC without sessions.
    for (const [, call] of this.onSocket) {
      call.id = null
      if (!this.resumable) this.settle(call, new Error('Lost connection to your PC'))
      else this.waitForLink(call)
    }
    this.onSocket.clear()
    if (this.switching) {
      this.switching = false
      this.rounds = 0
      this.connect()
      return
    }
    if (ev.code === 4003) return this.denied(ev.reason || 'This phone was unpaired on the PC.')
    if (this.stopped) return
    note(`Lost the connection${ev.reason ? ` (${ev.reason})` : ev.code && ![1000, 1005, 1006].includes(ev.code) ? ` (code ${ev.code})` : ''}`, 'bad')
    // In the background with nothing needing the PC, a dropped link isn't chased: Android cuts a backgrounded app's
    // network a few seconds after it leaves the screen, and the retries (every address, the relay, Wi-Fi broadcasts)
    // kept the phone busy in a pocket for nothing. Coming back on screen connects again.
    if (this.hidden() && !this.held()) return this.restNow()
    useLink.setState({ downSince: Date.now() })
    // A connection that just worked: try again at once before backing off.
    this.connect()
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return
    this.rounds++
    const s = useLink.getState()
    // Back off by rounds; after each, ask the relay where the PC is and look nearby.
    const delay = Math.min(8000, 400 * 2 ** Math.min(this.rounds - 1, 5))
    useLink.setState({ state: 'reconnecting', failures: s.failures + 1, downSince: s.downSince ?? Date.now() })
    if (this.rounds === 1 || this.rounds % 3 === 0) note(`Can’t reach your PC — trying again in ${(delay / 1000).toFixed(1)} s`, 'bad')
    void this.followRelay()
    void this.recoverLocal()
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
    note(`The relay says your PC is at ${hostOf(url)} now`)
    this.rounds = 0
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
      note(`Found your PC nearby at ${hostOf(eps[0])}`)
      this.rounds = 0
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
      this.rounds = 0
      if (useLink.getState().state === 'ready') {
        if (this.ws) {
          this.switching = true
          this.ws.close()
        }
      } else {
        if (this.retryTimer) clearTimeout(this.retryTimer)
        this.retryTimer = null
        this.endRound()
        this.connect()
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
    this.rounds = 0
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
    this.rounds = 0
    // With sessions nothing in flight is lost by the swap; without, only when idle.
    if ((this.resumable || this.onSocket.size === 0) && this.ws) {
      note(`Moving to ${ROUTE_WORDS[routeOf(hit.endpoint)]} (${hostOf(hit.endpoint)})`)
      this.switching = true
      this.ws.close()
    }
  }

  private closeSocket(): void {
    const ws = this.ws
    this.ws = null
    this.stopTimers()
    for (const [, call] of this.onSocket) {
      call.id = null
      if (!this.resumable) this.settle(call, new Error('Lost connection to your PC'))
      else this.waitForLink(call)
    }
    this.onSocket.clear()
    if (ws) {
      ws.onclose = null
      ws.onmessage = null
      ws.close()
    }
  }

  /**
   * Keep-alive pings and the look for a better route — only while the app is on screen: in the background they woke
   * the phone's radio every 10 s for nothing (the PC's own heartbeat keeps the socket; coming back pings at once).
   */
  private startPing(): void {
    this.stopTimers()
    this.lastRx = Date.now()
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
    return (
      this.calls.size > 0 ||
      this.holds.some((h) => {
        try {
          return h()
        } catch {
          return false
        }
      })
    )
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
    this.endRound()
    this.closeSocket()
    // Not an outage: no banner, no offline copy when it comes back.
    useLink.setState({ state: 'idle', resting: true, failures: 0, downSince: null })
    note('Resting while the app is in the background')
  }

  /** Back from a rest: connect again (and rest again later when it was only a background call that needed it). */
  private wake(): void {
    if (!this.resting) return
    this.resting = false
    useLink.setState({ resting: false })
    this.rounds = 0
    if (!this.ws) this.connect()
    if (typeof document !== 'undefined' && document.hidden) this.planRest()
  }

  private stopTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
    if (this.localTimer) clearInterval(this.localTimer)
    if (this.watchTimer) clearTimeout(this.watchTimer)
    this.pingTimer = null
    this.localTimer = null
    this.watchTimer = null
  }

  private ping(): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    // Nothing heard for two rounds → the socket is dead (Wi-Fi switched, PC slept).
    if (Date.now() - this.lastRx > 22_000) {
      ws.close()
      return
    }
    this.pingSentAt = Date.now()
    ws.send('{"t":"ping"}')
  }

  /** Is the socket alive? A ping, and no word within `grace` ms = dead: replaced at once. */
  private check(grace: number): void {
    const ws = this.ws
    if (!ws) return
    const asked = Date.now()
    this.ping()
    setTimeout(() => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN && this.lastRx < asked) {
        note('No answer from your PC — reconnecting', 'bad')
        ws.close()
      }
    }, grace)
  }

  /** After a call goes out: silence for SILENT_MS = check the socket (a half-open one held calls 90 s before). */
  private watch(): void {
    if (this.watchTimer || !this.ws) return
    const since = Date.now()
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null
      if (this.lastRx >= since || !this.ws) return
      this.check(PING_GRACE_MS)
    }, SILENT_MS)
  }

  // ─── Calls ─────────────────────────────────────────────────────────────────

  private send(call: Call): void {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.ready) return this.waitForLink(call)
    if (call.reach) clearTimeout(call.reach)
    call.reach = null
    const id = ++this.seq
    call.id = id
    call.sentTo = this.epoch ?? 'pc'
    this.onSocket.set(id, call)
    ws.send(encode(this.resumable ? { t: 'call', id, rid: call.rid, ch: call.ch, a: wireArgs(call.args) } : { t: 'call', id, ch: call.ch, a: wireArgs(call.args) }, this.keepUndefined))
    this.watch()
  }

  /** Off the socket: wait for the link (briefly), opening it when it rests. */
  private waitForLink(call: Call): void {
    call.id = null
    if (useLink.getState().state === 'unpaired') return this.settle(call, new Error('This phone is not paired with a PC'))
    if (this.resting) this.wake()
    if (!call.reach) call.reach = setTimeout(() => this.settle(call, new Error("Can't reach your PC right now")), REACH_MS)
  }

  private settle(call: Call, err?: Error, value?: unknown): void {
    if (!this.calls.has(call.rid)) return
    this.calls.delete(call.rid)
    if (call.id !== null) this.onSocket.delete(call.id)
    clearTimeout(call.deadline)
    if (call.reach) clearTimeout(call.reach)
    if (err) call.reject(err)
    else call.resolve(value)
  }

  /** Reject the calls waiting for the link to come back (the offline copy takes them over). */
  failWaiting(err: Error): void {
    for (const call of [...this.calls.values()]) if (call.id === null) this.settle(call, err)
  }

  private failAll(err: Error): void {
    for (const call of [...this.calls.values()]) this.settle(call, err)
  }

  call(ch: string, args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (useLink.getState().state === 'unpaired') return reject(new Error('This phone is not paired with a PC'))
      const rid = `${this.session}-${++this.seq}`
      const call: Call = { rid, ch, args, resolve, reject, id: null, reach: null, deadline: setTimeout(() => this.settle(call, new Error(`Your PC didn't answer (${ch})`)), SLOW.test(ch) ? 30 * 60_000 : 90_000) }
      this.calls.set(rid, call)
      if (this.ready && this.ws) this.send(call)
      else this.waitForLink(call)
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

interface WireMessage {
  t: string
  id?: number
  ok?: boolean
  v?: unknown
  e?: string
  ev?: string
  p?: unknown
  /** An event's number in this phone's session. */
  s?: number
  reason?: string
  mediaKey?: string
  pc?: { name: string; version: string }
  endpoints?: string[]
  rendezvous?: Pairing['rendezvous']
  direct?: Pairing['direct']
  /** What the PC's wire understands (`undefined`: it restores marked undefined values; `resume`: sessions). */
  caps?: string[]
  /** The PC run, the session it attached, whether it resumed it, and its event count. */
  epoch?: string
  session?: string
  resumed?: boolean
  seq?: number
}

export const link = new Link()
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as { __link: unknown }).__link = { link, useLink }

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => link.shown(!document.hidden))
