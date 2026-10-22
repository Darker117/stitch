// HTTP for the services in main (text models above all).
//
// Node's fetch gave up on a response whose headers took more than 5 minutes — a long prompt on a local llama.cpp /
// LM Studio (big context, a GPU on a linked PC) does — and reused keep-alive sockets the server had just closed, so a
// POST failed with a bare "fetch failed" now and then. One shared agent fixes the limits; `fetchRetry` sends a request
// again when the connection dropped before any answer came (or the provider said it's busy), and `netError` says what
// went wrong in words.
import { Agent, setGlobalDispatcher } from 'undici'

let installed = false

export function installHttpAgent(): void {
  if (installed) return
  installed = true
  setGlobalDispatcher(
    new Agent({
      connect: { timeout: 20_000 },
      // A local model may think over its prompt for many minutes before the first byte; Stop still ends it at once.
      headersTimeout: 30 * 60_000,
      bodyTimeout: 15 * 60_000,
      // Local servers close idle sockets after ~5 s: don't keep them long enough to race that.
      keepAliveTimeout: 2_000,
      keepAliveMaxTimeout: 4_000
    })
  )
}

/** The error under fetch's "fetch failed". */
function causeOf(err: unknown): { code?: string; message: string } {
  let e: unknown = err
  for (let i = 0; i < 4 && e && typeof e === 'object' && 'cause' in e && (e as { cause?: unknown }).cause; i++) e = (e as { cause: unknown }).cause
  const o = (e ?? {}) as { code?: string; message?: string }
  const top = err instanceof Error ? err.message : String(err)
  return { code: o.code ?? (err as { code?: string })?.code, message: o.message ?? top }
}

const RESET = /ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed|socket hang up|terminated|ECONNABORTED/i
const REFUSED = /ECONNREFUSED/
const DNS = /ENOTFOUND|EAI_AGAIN/
const TIMEOUT = /UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/

/** A dropped / refused / unreachable connection (not an HTTP error, not the user's Stop). */
export function isNetError(err: unknown): boolean {
  if (!(err instanceof Error) || err.name === 'AbortError' || /^Stopped$/.test(err.message)) return false
  const { code, message } = causeOf(err)
  const s = `${code ?? ''} ${message} ${err.message}`
  return /fetch failed/i.test(err.message) || RESET.test(s) || REFUSED.test(s) || DNS.test(s) || TIMEOUT.test(s)
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
const isLocal = (url: string): boolean => /^(127\.|localhost|\[::1\]|0\.0\.0\.0)/.test(hostOf(url))

/** "Couldn't reach LM Studio at 127.0.0.1:1234 — is it running?" instead of "fetch failed". Other errors pass. */
export function netError(err: unknown, name: string, url: string): Error {
  if (!isNetError(err)) return err instanceof Error ? err : new Error(String(err))
  const { code, message } = causeOf(err)
  const s = `${code ?? ''} ${message}`
  const host = hostOf(url)
  let text: string
  if (REFUSED.test(s)) text = isLocal(url) ? `${name} isn’t answering at ${host} — is it running?` : `${name} refused the connection (${host}).`
  else if (DNS.test(s)) text = `Couldn’t find ${host} — check the address and this PC’s internet connection.`
  else if (/HEADERS_TIMEOUT/.test(s)) text = `${name} took more than 30 minutes to start answering.`
  else if (TIMEOUT.test(s)) text = `${name} didn’t answer in time (${host}).`
  else if (RESET.test(s)) text = `${name} closed the connection before it finished answering (${host}).`
  else if (/certificate|CERT_|SSL|TLS/i.test(s)) text = `${name}: a secure connection to ${host} couldn’t be made (${message}).`
  else text = `Couldn’t reach ${name} at ${host}: ${message}`
  const e = new Error(text)
  ;(e as Error & { network: true }).network = true
  return e
}

const BUSY = new Set([408, 429, 500, 502, 503, 504, 520, 522, 524, 529])

function retryAfter(res: Response): number | undefined {
  const v = res.headers.get('retry-after-ms') ?? undefined
  if (v && Number.isFinite(Number(v))) return Number(v)
  const s = res.headers.get('retry-after')
  if (!s) return undefined
  const n = Number(s)
  if (Number.isFinite(n)) return n * 1000
  const t = Date.parse(s)
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Stopped'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = (): void => {
      clearTimeout(t)
      reject(new Error('Stopped'))
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

export interface RetryOptions {
  /** For error messages ("LM Studio", "OpenAI"). */
  name: string
  /** Connection failures before an answer: tries after the first (default 2). */
  netRetries?: number
  /** "Busy" answers (429, 503, 529…): tries after the first (default 2; 0 = return them as they are). */
  busyRetries?: number
  /** Longest wait between tries (ms, default 20 s). */
  maxWait?: number
  /** A server that refused the connection (not running): tries after the first (default 1; lists use 0). */
  refusedRetries?: number
}

/**
 * fetch, again when the connection failed before any answer (a socket the server just closed, a server restarting) or
 * when the answer was "busy" (rate limits, overloaded, a gateway in between) — waiting what Retry-After says, at most
 * `maxWait`. The body must be resendable (a string). Stop (`init.signal`) ends the waiting at once.
 */
export async function fetchRetry(url: string, init: RequestInit, opts: RetryOptions): Promise<Response> {
  const netMax = opts.netRetries ?? 2
  const busyMax = opts.busyRetries ?? 2
  const maxWait = opts.maxWait ?? 20_000
  let nets = 0
  let busies = 0
  for (;;) {
    let res: Response
    try {
      res = await fetch(url, init)
    } catch (err) {
      if (init.signal?.aborted) throw err
      const { code, message } = causeOf(err)
      const refused = REFUSED.test(`${code} ${message}`)
      // A server that isn't running doesn't start by being asked again quickly: one more try for those.
      if (isNetError(err) && nets < (refused ? Math.min(opts.refusedRetries ?? 1, netMax) : netMax)) {
        nets++
        await sleep(refused ? 900 : 250 * nets, init.signal)
        continue
      }
      throw netError(err, opts.name, url)
    }
    // Out of credit / quota is a 429 too, but asking again won't help: hand it over at once.
    if (res.status === 429) {
      const text = await res.text().catch(() => '')
      if (/insufficient_quota|exceeded your current quota|billing|credit balance|out of credits/i.test(text)) return new Response(text, { status: 429, statusText: res.statusText, headers: res.headers })
      if (busies >= busyMax) return new Response(text, { status: 429, statusText: res.statusText, headers: res.headers })
      busies++
      await sleep(Math.min(maxWait, retryAfter(res) ?? 1000 * 2 ** busies), init.signal)
      continue
    }
    // A local server's 500 is its own error ("failed to load model"): not "busy".
    if (BUSY.has(res.status) && busies < busyMax && !(res.status === 500 && isLocal(url))) {
      busies++
      const wait = Math.min(maxWait, retryAfter(res) ?? 1000 * 2 ** busies)
      await res.body?.cancel().catch(() => {})
      await sleep(wait, init.signal)
      continue
    }
    return res
  }
}
