// The phone's link to the PC (`mobile/src/bridge/connection.ts`), the real class on a scripted network: a stand-in
// WebSocket per address (answers, hangs, fails, goes dead), the phone's networks (`net.ts` stubbed: Wi-Fi, the PC's own
// Wi-Fi joined / lost) and a clock the test moves. What it holds the link to:
//  - every kind of route is tried each round, the public address included;
//  - a round ended while an address was signing in doesn't leave the link dead (it used to, until the app restarted);
//  - a burst of network changes doesn't restart a round over and over;
//  - the PC's own Wi-Fi is the last resort: after it drops the usual routes go first, it's joined again by itself
//    only after they had their time, a link that works is never cut for it, and the app lets go of it when the PC
//    doesn't answer there;
//  - coming back from the background keeps a healthy socket and replaces a dead one within seconds;
//  - calls in flight survive a drop.
// Run: node scripts/test-phone-link.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules', '.cache', 'phone-link-'))
const out = join(dir, 'link.mjs')

// ─── Stand-ins for the phone's native side ───────────────────────────────────

const netStub = join(dir, 'net-stub.mjs')
writeFileSync(
  netStub,
  `const w = () => globalThis.__world
const copy = (v) => JSON.parse(JSON.stringify(v))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const netAvailable = () => true
export async function netState() { return w().net ? copy(w().net) : null }
export async function followWifi() { return false }
export async function findPc() { return w().found ?? [] }
export async function joinDirect(ssid) {
  w().joins.push(Date.now())
  await sleep(w().joinMs ?? 3000)
  if (w().joinFails) throw new Error("Couldn't join " + ssid)
  w().net.direct = { joined: true, ssid, gateway: '192.168.137.1' }
  w().net.bound = 'direct'
  return copy(w().net)
}
export async function leaveDirect() {
  w().leaves.push(Date.now())
  w().net.direct = { joined: false }
  w().net.bound = 'none'
}
export function onNetChanged(fn) { w().listeners.add(fn); return () => w().listeners.delete(fn) }
`
)
const prefsStub = join(dir, 'prefs-stub.mjs')
writeFileSync(prefsStub, `export const Preferences = { get: async () => ({ value: null }), set: async () => {}, remove: async () => {} }\n`)

await build({
  entryPoints: [join(root, 'mobile/src/bridge/connection.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  define: { __STITCH_VERSION__: '"test"', 'import.meta.env.DEV': 'false', 'import.meta.env.MODE': '"test"', 'import.meta.env': '{}' },
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^\.\/net$/ }, () => ({ path: netStub }))
        b.onResolve({ filter: /^@capacitor\/preferences$/ }, () => ({ path: prefsStub }))
      }
    }
  ]
})

// ─── A clock the test moves ──────────────────────────────────────────────────

const real = { setImmediate, now: Date.now.bind(Date) }
let now = 1_800_000_000_000
let timerSeq = 0
const timers = new Map()
globalThis.setTimeout = (fn, ms = 0, ...a) => {
  const id = ++timerSeq
  timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn: () => fn(...a), every: 0 })
  return id
}
globalThis.setInterval = (fn, ms = 0, ...a) => {
  const id = ++timerSeq
  timers.set(id, { at: now + Math.max(1, Number(ms) || 1), fn: () => fn(...a), every: Math.max(1, Number(ms) || 1) })
  return id
}
globalThis.clearTimeout = globalThis.clearInterval = (id) => void timers.delete(id)
Date.now = () => now
/** Let promise chains settle. */
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => real.setImmediate(r))
}
/** Move the clock on by `ms`, running what comes due in order. */
async function advance(ms) {
  const end = now + ms
  // What was just started (an async call's first steps) sets its timers before the clock moves.
  await flush()
  for (;;) {
    let next = null
    for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next.t.at || (t.at === next.t.at && id < next.id))) next = { id, t }
    if (!next) break
    now = Math.max(now, next.t.at)
    if (next.t.every) next.t.at = now + next.t.every
    else timers.delete(next.id)
    next.t.fn()
    await flush()
  }
  now = end
  await flush()
}

// ─── The network ─────────────────────────────────────────────────────────────

const LAN = 'http://192.168.1.124:47847'
const OLD_LAN = 'http://192.168.1.50:47847'
const TS = 'http://100.114.125.43:47847'
const NET = 'https://pc.example.ts.net'
const DIRECT = 'http://192.168.137.1:47847'
const ALL = [LAN, DIRECT, TS, NET]

let world
function reset() {
  timers.clear()
  world = globalThis.__world = {
    token: 'tok',
    /** Per address: { up, openMs, readyMs, silent (opens, never signs in), code (closes with it once open), pongs, answers }. */
    ep: Object.fromEntries(ALL.map((e) => [e, { up: false }])),
    /** Unreachable addresses fail at once (true) or hang until the phone gives up (false). */
    failFast: false,
    /** null = the web build; else what the plugin reports. */
    net: { defaultTransport: 'wifi', validated: true, wifi: { connected: true, validated: true, internet: true, gateway: '192.168.1.1' }, bound: 'none', direct: { joined: false } },
    joins: [],
    leaves: [],
    joinMs: 3000,
    joinFails: false,
    listeners: new Set(),
    found: [],
    sockets: [],
    auths: [],
    calls: [],
    sessions: new Map(),
    epoch: 'run1'
  }
}
/** An address answers when it's up — and, like on a real phone, only its own network's addresses while the app is bound to the PC's Wi-Fi. */
const can = (base) => {
  const ep = world.ep[base]
  if (!ep?.up) return false
  const joined = !!world.net?.direct.joined
  return base === DIRECT ? joined : !joined
}
const emitNet = () => {
  for (const fn of [...world.listeners]) fn(JSON.parse(JSON.stringify(world.net)))
}

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  constructor(url) {
    this.url = url
    this.base = url.replace(/^ws/, 'http').replace(/\/api\/ws$/, '')
    this.readyState = 0
    this.dead = false
    this.at = now
    world.sockets.push(this)
    const ep = world.ep[this.base] ?? {}
    if (can(this.base)) {
      setTimeout(() => {
        if (this.readyState !== 0 || this.dead || !can(this.base)) return
        this.readyState = 1
        this.onopen?.({})
        if (ep.code) setTimeout(() => this.kill(ep.code, ep.reason ?? ''), 5)
      }, ep.openMs ?? 40)
    } else if (world.failFast) setTimeout(() => this.kill(1006), 30)
  }
  deliver(obj, ms = 5) {
    setTimeout(() => {
      if (this.readyState === 1 && !this.dead) this.onmessage?.({ data: JSON.stringify(obj) })
    }, ms)
  }
  send(text) {
    if (this.readyState !== 1 || this.dead) return
    const ep = world.ep[this.base] ?? {}
    const m = JSON.parse(text)
    if (m.t === 'auth') {
      world.auths.push({ base: this.base, at: now })
      if (ep.silent) return
      if (m.token !== world.token) {
        this.deliver({ t: 'denied', reason: 'This phone is not paired with the PC (or was unpaired).' })
        setTimeout(() => this.kill(4003, 'Not paired'), 10)
        return
      }
      const known = world.sessions.get(m.session.id)
      const resumed = !!known && m.session.lastSeq <= known.seq
      world.sessions.set(m.session.id, known ?? { seq: 0 })
      this.deliver({ t: 'ready', deviceId: 'd1', mediaKey: 'mk', pc: { id: 'pc1', name: 'Test PC', version: '9.9.9' }, endpoints: world.advertise ?? ALL, caps: ['undefined', 'resume'], epoch: world.epoch, session: m.session.id, resumed, seq: 0 }, ep.readyMs ?? 15)
    } else if (m.t === 'ping') {
      if (ep.pongs !== false) this.deliver({ t: 'pong' })
    } else if (m.t === 'call') {
      world.calls.push({ rid: m.rid, ch: m.ch, base: this.base })
      if (ep.answers !== false) this.deliver({ t: 'res', id: m.id, ok: true, v: `ok:${m.ch}` }, 10)
    }
  }
  /** The phone closes it: its close event comes a moment later, as in a browser. */
  close() {
    if (this.readyState >= 2) return
    this.readyState = 3
    setTimeout(() => this.onclose?.({ code: 1005, reason: '' }), 0)
  }
  /** The other end (or the network) ends it. */
  kill(code = 1006, reason = '') {
    if (this.readyState >= 2) return
    this.readyState = 3
    this.onclose?.({ code, reason })
  }
}
globalThis.WebSocket = FakeSocket
globalThis.document = { hidden: false, addEventListener() {} }
// "Hop back to Wi-Fi" asks the addresses over HTTP: none answers unless a test says so.
globalThis.fetch = async (url) => {
  const base = String(url).replace(/\/api\/hello$/, '')
  if (world.hello?.includes(base) && can(base)) return { ok: true, json: async () => ({ app: 'stitch', version: '9.9.9', pcId: 'pc1', pcName: 'Test PC', pairing: false }) }
  throw new Error('unreachable')
}

const pairing = (over = {}) => ({ pcId: 'pc1', pcName: 'Test PC', endpoints: [...ALL], token: 'tok', deviceId: 'd1', mediaKey: 'mk', lastEndpoint: LAN, direct: { ssid: 'Stitch-Test-0000', pass: 'not-a-real-pass' }, pairedAt: now, ...over })

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${detail}`}`)
  if (!cond) failed++
}
let run = 0
/** A fresh app (module) on a fresh network. */
async function scenario(title, fn) {
  console.log(`\n${title}`)
  reset()
  globalThis.document.hidden = false
  const mod = await import(`${pathToFileURL(out).href}?run=${++run}`)
  const st = () => mod.useLink.getState()
  const log = () => st().log.map((l) => l.text)
  try {
    await fn({ link: mod.link, st, log })
  } catch (err) {
    check('ran to the end', false, err?.stack ?? String(err))
  }
  mod.link.stop()
  await flush()
}
const socketsTo = (base) => world.sockets.filter((s) => s.base === base)
const live = () => world.sockets.filter((s) => s.readyState === 1 && !s.dead)

// ─── Rounds ──────────────────────────────────────────────────────────────────

await scenario('Connecting', async ({ link, st, log }) => {
  world.ep[LAN] = { up: true }
  link.start(pairing())
  await advance(400)
  check('connects over Wi-Fi', st().state === 'ready' && st().route === 'LAN', `${st().state} ${st().route}`)
  check('says so in its log', log().some((l) => /Connected over Wi-Fi/.test(l)), log().join(' | '))
})

await scenario('Every kind of route in one round', async ({ link, st }) => {
  // At home's Wi-Fi address nothing answers (away from home); only the public address does.
  world.ep[NET] = { up: true, openMs: 150 }
  link.start(pairing())
  await advance(2600)
  check('the public address is tried in the first round and wins', st().state === 'ready' && st().route === 'Internet', `${st().state} ${st().route} after 2.6 s`)
  check('one try per kind of route, no more', socketsTo(LAN).length === 1 && socketsTo(TS).length === 1 && socketsTo(NET).length === 1, world.sockets.map((s) => s.base).join(', '))
})

await scenario('The order of a round', async ({ link }) => {
  link.start(pairing({ lastEndpoint: DIRECT, viaDirect: true, endpoints: [LAN, DIRECT, TS, NET, OLD_LAN] }))
  await advance(3000)
  const order = world.sockets.map((s) => s.base)
  check('not on the PC’s own Wi-Fi: Wi-Fi, Tailscale, the public address, then a spare — its own Wi-Fi’s address waits', order.join() === [LAN, TS, NET, OLD_LAN].join(), order.join(', '))
  reset()
})

await scenario('On the PC’s own Wi-Fi its address goes first', async ({ link, st }) => {
  world.net.direct = { joined: true, ssid: 'Stitch-Test-0000', gateway: '192.168.137.1' }
  world.net.bound = 'direct'
  world.ep[DIRECT] = { up: true }
  link.start(pairing({ lastEndpoint: LAN }))
  await advance(1200)
  check('connects over it', st().state === 'ready' && st().route === 'Direct', `${st().state} ${st().route}`)
  check('tried first', world.sockets[0]?.base === DIRECT, world.sockets.map((s) => s.base).join(', '))
})

await scenario('A round ended while an address was signing in', async ({ link, st }) => {
  // The PC answers the socket but is busy for seconds before it signs the phone in.
  world.ep[LAN] = { up: true, readyMs: 8000 }
  const p = pairing()
  link.start(p)
  await advance(300)
  check('an address answered and the phone sent its sign-in', world.auths.length === 1, `${world.auths.length} sign-ins`)
  // The app starts the link over (pairing again, coming back from a rest, Connect directly — all end the round).
  link.stop()
  world.ep[LAN] = { up: true }
  link.start(p)
  await advance(3000)
  check('the next round still connects (it never did again before: every socket was closed as it opened)', st().state === 'ready', `${st().state}; sign-ins ${world.auths.length}`)
})

await scenario('A burst of network changes', async ({ link, st }) => {
  // The router's address is slow to answer: Wi-Fi has only just come back.
  world.ep[LAN] = { up: true, openMs: 2000 }
  link.start(pairing())
  for (const at of [300, 600, 900]) {
    await advance(300)
    emitNet()
    void at
  }
  await advance(700)
  emitNet()
  await advance(800)
  check('connects', st().state === 'ready' && st().route === 'LAN', `${st().state} ${st().route}`)
  check('without starting over each time (one try at that address)', socketsTo(LAN).length === 1, `${socketsTo(LAN).length} tries`)
})

await scenario('Try again while an address is signing in', async ({ link, st }) => {
  // Only the public address answers, and the PC takes its time to sign the phone in.
  world.ep[NET] = { up: true, openMs: 100, readyMs: 5000 }
  link.start(pairing())
  await advance(5000)
  check('an address answered and is signing in', world.auths.length === 1 && st().state !== 'ready', `${world.auths.length} sign-ins, ${st().state}`)
  link.kick()
  await advance(2500)
  check('the sign-in in progress is left to finish', st().state === 'ready' && socketsTo(NET).length === 1, `${st().state}, ${socketsTo(NET).length} tries at the public address`)
})

// ─── The PC's own Wi-Fi ──────────────────────────────────────────────────────

/** A phone at home that is connected over the PC's own Wi-Fi (it used it once and kept coming back to it). */
async function onPcWifi(link, st) {
  world.net.direct = { joined: true, ssid: 'Stitch-Test-0000', gateway: '192.168.137.1' }
  world.net.bound = 'direct'
  world.net.wifi = null
  world.ep[DIRECT] = { up: true }
  link.start(pairing({ lastEndpoint: DIRECT, viaDirect: true }))
  await advance(500)
  if (st().route !== 'Direct' || st().state !== 'ready') throw new Error(`setup: ${st().state} over ${st().route}`)
}
/** That network drops (the PC's log showed it doing so every minute or two). */
function pcWifiDrops({ wifiBackIn = 0 } = {}) {
  world.net.direct = { joined: false }
  world.net.bound = 'none'
  for (const s of live()) s.dead = true
  if (wifiBackIn) {
    world.net.defaultTransport = 'none'
    setTimeout(() => {
      world.net.wifi = { connected: true, validated: true, internet: true, gateway: '192.168.1.1' }
      world.net.defaultTransport = 'wifi'
      world.ep[LAN] = { up: true }
      emitNet()
    }, wifiBackIn)
  }
  emitNet()
}

for (const failFast of [true, false]) {
  await scenario(`At home, the PC’s own Wi-Fi drops (${failFast ? 'addresses fail at once' : 'addresses hang'})`, async ({ link, st, log }) => {
    await onPcWifi(link, st)
    world.failFast = failFast
    // The phone's own Wi-Fi needs a while to come back (the old link had joined the PC's Wi-Fi again long before).
    pcWifiDrops({ wifiBackIn: 9000 })
    await advance(100)
    check('the dead socket is given up at once', st().state !== 'ready', st().state)
    await advance(17_000)
    check('back over the router', st().state === 'ready' && st().route === 'LAN', `${st().state} over ${st().route}: ${log().slice(-4).join(' | ')}`)
    check('without joining the PC’s own Wi-Fi again', world.joins.length === 0, `${world.joins.length} joins`)
    check('and it won’t by itself later either', !st().pairing.viaDirect, String(st().pairing.viaDirect))
    await advance(120_000)
    check('still there two minutes on', st().state === 'ready' && st().route === 'LAN' && world.joins.length === 0, `${st().state} ${st().route}, ${world.joins.length} joins`)
  })
}

await scenario('Away, with only the PC’s own Wi-Fi to reach it (the phone has a network of its own)', async ({ link, st }) => {
  await onPcWifi(link, st)
  world.net.wifi = { connected: true, validated: true, internet: true, gateway: '10.0.0.1' }
  const t0 = now
  pcWifiDrops()
  world.net.wifi = { connected: true, validated: true, internet: true, gateway: '10.0.0.1' }
  await advance(19_000)
  check('the usual routes get their time first', world.joins.length === 0, `${world.joins.length} joins in 19 s`)
  await advance(4000)
  check('then it joins the PC’s Wi-Fi again by itself, on time', world.joins.length === 1 && world.joins[0] - t0 >= 20_000 && world.joins[0] - t0 < 23_000, `joins at ${world.joins.map((j) => j - t0)}`)
  await advance(8000)
  check('and connects over it', st().state === 'ready' && st().route === 'Direct', `${st().state} ${st().route}`)
})

await scenario('The same with no network at all', async ({ link, st }) => {
  await onPcWifi(link, st)
  world.failFast = true
  const t0 = now
  pcWifiDrops()
  world.net.defaultTransport = 'none'
  await advance(14_000)
  check('not within the first seconds (its Wi-Fi may be coming back)', world.joins.length === 0, `${world.joins.length} joins`)
  await advance(4000)
  check('but sooner than with a network', world.joins.length === 1 && world.joins[0] - t0 < 18_000, `joins at ${world.joins.map((j) => j - t0)}`)
  await advance(6000)
  check('connects over it', st().state === 'ready' && st().route === 'Direct', `${st().state} ${st().route}`)
})

await scenario('The PC comes back another way while the phone joins its Wi-Fi', async ({ link, st }) => {
  await onPcWifi(link, st)
  world.net.wifi = { connected: true, validated: true, internet: true, gateway: '10.0.0.1' }
  world.joinMs = 9000
  pcWifiDrops()
  world.net.wifi = { connected: true, validated: true, internet: true, gateway: '10.0.0.1' }
  // The public address answers again a little after the phone started to join.
  let joinedAt = 0
  for (let i = 0; i < 60 && !world.joins.length; i++) await advance(1000)
  joinedAt = world.joins[0]
  check('it started to join', !!joinedAt, 'never joined')
  world.ep[NET] = { up: true }
  await advance(6000)
  check('connected over the internet meanwhile', st().state === 'ready' && st().route === 'Internet', `${st().state} ${st().route}`)
  const sockets = world.sockets.length
  await advance(8000)
  check('the working link is kept', st().state === 'ready' && st().route === 'Internet' && world.sockets.length === sockets, `${st().state} ${st().route}, ${world.sockets.length - sockets} new sockets`)
  check('and the PC’s Wi-Fi is let go', world.leaves.length === 1 && !world.net.direct.joined, `${world.leaves.length} leaves`)
})

await scenario('On the PC’s own Wi-Fi, but the PC doesn’t answer there', async ({ link, st, log }) => {
  world.net.direct = { joined: true, ssid: 'Stitch-Test-0000', gateway: '192.168.137.1' }
  world.net.bound = 'direct'
  // The router's address would answer — if the app weren't bound to the PC's Wi-Fi.
  world.ep[LAN] = { up: true }
  world.failFast = true
  link.start(pairing({ lastEndpoint: DIRECT, viaDirect: true }))
  await advance(20_000)
  check('it holds on for a while', world.leaves.length === 0 && st().state !== 'ready', `${world.leaves.length} leaves, ${st().state}`)
  await advance(12_000)
  check('then lets go of it', world.leaves.length === 1, `${world.leaves.length} leaves: ${log().slice(-3).join(' | ')}`)
  check('and connects the usual way', st().state === 'ready' && st().route === 'LAN', `${st().state} ${st().route}`)
})

await scenario('A PC that is simply off', async ({ link, st }) => {
  await onPcWifi(link, st)
  world.net.wifi = { connected: true, validated: true, internet: true, gateway: '192.168.1.1' }
  world.joinFails = true
  world.joinMs = 45_000
  pcWifiDrops()
  world.ep[DIRECT] = { up: false }
  world.net.wifi = { connected: true, validated: true, internet: true, gateway: '192.168.1.1' }
  await advance(15 * 60_000)
  const gaps = world.joins.slice(1).map((j, i) => j - world.joins[i])
  check('it looks for the PC’s Wi-Fi a few times, not forever', world.joins.length >= 1 && world.joins.length <= 3, `${world.joins.length} joins`)
  check('a minute or more apart', gaps.every((g) => g >= 60_000), gaps.join(', '))
  check('and keeps trying the usual routes', st().state === 'reconnecting' && socketsTo(LAN).length > 10, `${st().state}, ${socketsTo(LAN).length} tries`)
})

await scenario('Connect directly, by hand', async ({ link, st }) => {
  world.ep[LAN] = { up: true }
  world.ep[DIRECT] = { up: true }
  link.start(pairing())
  await advance(400)
  const join = link.connectDirect()
  await advance(5000)
  await join
  check('moves a working link onto the PC’s Wi-Fi', st().state === 'ready' && st().route === 'Direct' && st().pairing.viaDirect === true, `${st().state} ${st().route}`)
  check('the sheet can offer to leave it', st().onPcWifi === true, String(st().onPcWifi))
  const leave = link.leaveDirect()
  await advance(2000)
  await leave
  check('leaving goes back over the router', st().state === 'ready' && st().route === 'LAN' && !st().pairing.viaDirect && st().onPcWifi === false, `${st().state} ${st().route}`)
})

// ─── A socket that is, or isn't, still alive ─────────────────────────────────

await scenario('Back from the background', async ({ link, st, log }) => {
  world.ep[LAN] = { up: true }
  link.start(pairing())
  await advance(400)
  globalThis.document.hidden = true
  link.shown(false)
  await advance(30_000)
  globalThis.document.hidden = false
  // Android says the app is active before the page hears it's visible.
  link.kick()
  link.shown(true)
  await advance(6000)
  check('a healthy socket is kept (it was closed and reconnected on every return)', st().state === 'ready' && socketsTo(LAN).length === 1, `${socketsTo(LAN).length} sockets: ${log().slice(-3).join(' | ')}`)
})

await scenario('Back from the background to a dead socket', async ({ link, st }) => {
  world.ep[LAN] = { up: true }
  link.start(pairing())
  await advance(400)
  globalThis.document.hidden = true
  link.shown(false)
  await advance(30_000)
  for (const s of live()) s.dead = true
  globalThis.document.hidden = false
  link.kick()
  link.shown(true)
  await advance(2500)
  check('given a moment to answer', socketsTo(LAN).length === 1, `${socketsTo(LAN).length} sockets`)
  await advance(1500)
  check('then replaced', st().state === 'ready' && socketsTo(LAN).length === 2, `${st().state}, ${socketsTo(LAN).length} sockets`)
})

await scenario('A socket that goes quiet while the app is open', async ({ link, st }) => {
  world.ep[LAN] = { up: true }
  link.start(pairing())
  await advance(400)
  for (const s of live()) s.dead = true
  await advance(31_000)
  check('is replaced after two unanswered pings', st().state === 'ready' && socketsTo(LAN).length === 2, `${st().state}, ${socketsTo(LAN).length} sockets`)
})

await scenario('Calls in flight when the link drops', async ({ link, st }) => {
  world.ep[LAN] = { up: true, answers: false }
  link.start(pairing())
  await advance(400)
  let answer
  link.call('db:list', ['chats']).then(
    (v) => (answer = v),
    (e) => (answer = e)
  )
  await advance(200)
  world.ep[LAN] = { up: true }
  for (const s of live()) s.kill(1006)
  await advance(1500)
  check('are sent again on the next connection and answered', answer === 'ok:db:list', String(answer))
  check('under the same request id (the PC answers it once)', world.calls.length === 2 && world.calls[0].rid === world.calls[1].rid, JSON.stringify(world.calls))
  check('the session was picked up', st().resumed === true, String(st().resumed))
})

// ─── Being turned away ───────────────────────────────────────────────────────

await scenario('An older PC that locks the phone’s address out', async ({ link, st, log }) => {
  world.ep[LAN] = { up: true, code: 4029, reason: 'Too many attempts' }
  world.failFast = true
  link.start(pairing({ endpoints: [LAN], direct: undefined }))
  await advance(3000)
  check('the phone says why it can’t connect', /turning this phone/.test(st().error ?? '') && log().some((l) => /refused for a few minutes/.test(l)), `${st().error} | ${log().join(' | ')}`)
})

await scenario('A PC that no longer knows the phone', async ({ link, st }) => {
  world.ep[LAN] = { up: true }
  link.start(pairing({ token: 'old-token' }))
  await advance(1000)
  check('is told so and stops trying', st().state === 'unpaired' && live().length === 0, st().state)
  const sockets = world.sockets.length
  await advance(60_000)
  check('for good', world.sockets.length === sockets, `${world.sockets.length - sockets} more tries`)
})

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
