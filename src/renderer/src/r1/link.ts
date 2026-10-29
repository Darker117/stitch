// The R1's link to its PC: the page came from the PC (`main/remote/r1.ts`), so it talks back to the same address —
// pairing once with the secret its creation URL carries (POST /api/pair), then one WebSocket (/api/ws, the phones'
// protocol) for calls and the few events it wants (`@shared/r1 R1_EVENTS`).
import { R1_EVENTS } from '@shared/r1'
import { useR1Status as useLink, type R1Backend } from './backend'
import { readSecret, writeSecret } from './device'

// Binary travels as { $b64: base64 } (`main/remote/codec.ts`).
const BYTES = '$b64'
const encode = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x instanceof Uint8Array ? { [BYTES]: btoa(Array.from(x, (c) => String.fromCharCode(c)).join('')) } : x))
const decode = (text: string): unknown =>
  text.includes(`"${BYTES}"`)
    ? JSON.parse(text, (_k, x) => {
        if (x && typeof x === 'object' && !Array.isArray(x) && typeof x[BYTES] === 'string' && Object.keys(x).length === 1) {
          const bin = atob(x[BYTES])
          const out = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
          return out
        }
        return x
      })
    : JSON.parse(text)

let ws: WebSocket | null = null
let token: string | null = null
let nextId = 1
let retry = 0
let timer: ReturnType<typeof setTimeout> | null = null
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
const handlers = new Map<string, Set<(p: unknown) => void>>()

/** Follow one of the PC's events. */
function onEvent<T = unknown>(event: string, fn: (p: T) => void): () => void {
  let set = handlers.get(event)
  if (!set) handlers.set(event, (set = new Set()))
  set.add(fn as (p: unknown) => void)
  return () => set!.delete(fn as (p: unknown) => void)
}

/** Ask the PC (a channel of `@shared/ipc`); waits for the link while it's coming up. */
async function call<T = unknown>(ch: string, ...args: unknown[]): Promise<T> {
  if (useLink.getState().state !== 'ready') await whenReady(15_000)
  const sock = ws
  if (!sock || sock.readyState !== WebSocket.OPEN) throw new Error('Not connected to your PC')
  const id = nextId++
  // Trailing undefined arguments stay out (JSON would make them null).
  while (args.length && args[args.length - 1] === undefined) args.pop()
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      waiting.delete(id)
      reject(new Error('Your PC didn’t answer'))
    }, 7 * 60_000)
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer: t })
    sock.send(encode({ t: 'call', id, ch, a: args }))
  })
}

function whenReady(ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const off = useLink.subscribe((s) => {
      if (s.state === 'ready') {
        off()
        clearTimeout(t)
        resolve()
      }
    })
    const t = setTimeout(() => {
      off()
      reject(new Error(useLink.getState().state === 'unpaired' ? 'This R1 isn’t paired with your PC' : 'Can’t reach your PC'))
    }, ms)
  })
}

/** A media file on the PC (`/api/f`), or its thumbnail (`/api/t`, `size` px). */
function mediaUrl(path: string | undefined, size?: number): string | undefined {
  const key = useLink.getState().mediaKey
  if (!path || !key) return undefined
  const enc = path
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/')
  return size ? `/api/t/${key}/${size}/${enc}` : `/api/f/${key}/${enc}`
}

async function pair(secret: string): Promise<boolean> {
  useLink.setState({ state: 'pairing', error: undefined })
  try {
    const r = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret, deviceName: 'Rabbit R1', platform: 'r1', appVersion: 'r1' }) })
    const j = (await r.json().catch(() => ({}))) as { token?: string; error?: string }
    if (!r.ok || !j.token) throw new Error(j.error || `Pairing failed (${r.status})`)
    token = j.token
    await writeSecret('token', token)
    return true
  } catch (err) {
    useLink.setState({ state: 'unpaired', error: err instanceof Error ? err.message : String(err) })
    return false
  }
}

function open(): void {
  if (!token) return
  if (timer) clearTimeout(timer)
  timer = null
  if (useLink.getState().state !== 'ready') useLink.setState({ state: retry > 1 ? 'offline' : 'connecting' })
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`)
  ws = sock
  sock.onopen = () => sock.send(JSON.stringify({ t: 'auth', token, device: { name: 'Rabbit R1', appVersion: 'r1' }, wants: [...R1_EVENTS] }))
  sock.onmessage = (e) => {
    let msg: { t?: string; id?: number; ok?: boolean; v?: unknown; e?: string; ev?: string; p?: unknown; mediaKey?: string; pc?: { name?: string }; reason?: string }
    try {
      msg = decode(String(e.data)) as typeof msg
    } catch {
      return
    }
    if (msg.t === 'ready') {
      retry = 0
      useLink.setState({ state: 'ready', mediaKey: msg.mediaKey, pcName: msg.pc?.name, error: undefined })
    } else if (msg.t === 'denied') {
      token = null
      void writeSecret('token', null)
      useLink.setState({ state: 'unpaired', error: msg.reason })
    } else if (msg.t === 'res' && typeof msg.id === 'number') {
      const w = waiting.get(msg.id)
      if (!w) return
      waiting.delete(msg.id)
      clearTimeout(w.timer)
      if (msg.ok) w.resolve(msg.v)
      else w.reject(new Error(msg.e || 'The PC couldn’t do that'))
    } else if (msg.t === 'ev' && msg.ev) {
      for (const fn of handlers.get(msg.ev) ?? []) fn(msg.p)
    }
  }
  sock.onclose = (e) => {
    if (ws !== sock) return
    ws = null
    for (const [id, w] of waiting) {
      clearTimeout(w.timer)
      w.reject(new Error('The link to your PC dropped'))
      waiting.delete(id)
    }
    if (e.code === 4003 || !token) {
      useLink.setState({ state: 'unpaired', error: e.reason || useLink.getState().error })
      return
    }
    retry++
    useLink.setState({ state: retry > 1 ? 'offline' : 'connecting' })
    timer = setTimeout(open, Math.min(15_000, 600 * 2 ** Math.min(retry, 5)))
  }
}

/** Pair (once) and connect. */
export async function startLink(): Promise<void> {
  token = await readSecret('token')
  const secret = new URLSearchParams(location.search).get('pair')
  if (!token && secret && !(await pair(secret))) return
  if (!token) {
    useLink.setState({ state: 'unpaired', error: 'Scan a new code from Settings → Phone → Add a Rabbit R1 on your PC.' })
    return
  }
  open()
  // Coming back to the creation: reconnect at once.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !ws && token) {
      retry = 0
      open()
    }
  })
}

/** Forget the pairing (this R1 only — the PC keeps its record until it's unpaired there). */
async function unpair(): Promise<void> {
  try {
    await call('remote:forgetMe')
  } catch {
    /* gone anyway */
  }
  token = null
  await writeSecret('token', null)
  ws?.close()
  useLink.setState({ state: 'unpaired', error: undefined })
}

/** The creation's backend: everything from the PC that served the page. */
export const linkBackend: R1Backend = { call, onEvent, mediaUrl, unpair }
