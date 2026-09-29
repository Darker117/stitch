// HTTP to Chub: an honest user agent, timeouts, redirects re-checked by hand, the account's token only ever sent to
// Chub's API hosts, and Chub's regional block ("This service is not available in your country.", 403 text/plain)
// recognised so the UI can say so. Dev builds can point every host at a local mock (STITCH_CHUB_API / _GATEWAY /
// _WEB / _AVATARS) — packaged builds never read those.
import { app } from 'electron'
import { BLOCKED_MESSAGE, OFFLINE_MESSAGE, noteReachable } from './state'

export interface ChubHosts {
  /** Public reads, OAuth (issuer https://api.chub.ai/oauth) and OAuth-authorized calls. */
  api: string
  /** What chub.ai's own site calls with its session token (CH-API-KEY / samwise). */
  gateway: string
  /** chub.ai pages (the OAuth authorize page, item pages). */
  web: string
  /** Card PNGs and avatars. */
  avatars: string
}

const LIVE: ChubHosts = { api: 'https://api.chub.ai', gateway: 'https://gateway.chub.ai', web: 'https://chub.ai', avatars: 'https://avatars.charhub.io' }

export function hosts(): ChubHosts {
  if (app.isPackaged) return LIVE
  const env = process.env
  const trim = (s: string | undefined, d: string): string => (s ? s.replace(/\/+$/, '') : d)
  return { api: trim(env.STITCH_CHUB_API, LIVE.api), gateway: trim(env.STITCH_CHUB_GATEWAY, LIVE.gateway), web: trim(env.STITCH_CHUB_WEB, LIVE.web), avatars: trim(env.STITCH_CHUB_AVATARS, LIVE.avatars) }
}

/** Hosts that may receive the account's token. */
function authHosts(): Set<string> {
  const h = hosts()
  return new Set([h.api, h.gateway].map((u) => new URL(u).host))
}

/** Hosts Stitch fetches from at all (Chub's own + its CDN). */
function allowedHost(url: URL): boolean {
  const h = hosts()
  const own = new Set([h.api, h.gateway, h.web, h.avatars].map((u) => new URL(u).host))
  if (own.has(url.host)) return true
  // Chub's CDNs and mirrors (read-only).
  return url.protocol === 'https:' && /(^|\.)(chub\.ai|charhub\.io|characterhub\.org)$/i.test(url.hostname)
}

export function userAgent(): string {
  let v = '0'
  try {
    v = app.getVersion()
  } catch {
    /* tests */
  }
  return `Stitch/${v} (+https://github.com/Darker117/stitch-releases)`
}

export class ChubError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly reason: 'blocked' | 'offline' | 'auth' | 'http' | 'notfound' = 'http'
  ) {
    super(message)
  }
}

export interface AuthProvider {
  /** Headers for a request to an API host (nothing when signed out). */
  headers: (host: 'api' | 'gateway') => Promise<Record<string, string>>
  /** The token was refused: refresh it (true = try again) or sign out. */
  unauthorized: () => Promise<boolean>
  /** Which host signed-in calls go to (OAuth → api, session token → gateway). */
  base: () => 'api' | 'gateway'
}

let auth: AuthProvider | null = null
export function setAuthProvider(p: AuthProvider): void {
  auth = p
}

export interface ChubRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
  /** JSON body. */
  json?: unknown
  /** application/x-www-form-urlencoded body (OAuth). */
  form?: Record<string, string>
  /** Send the account's token (API hosts only). 'require' = fail with a sign-in message when signed out. */
  auth?: boolean | 'require'
  timeoutMs?: number
  maxBytes?: number
  accept?: string
  /** Don't record reachability from this request (OAuth token calls, mock tests). */
  quiet?: boolean
}

export interface ChubResponse {
  status: number
  url: string
  contentType: string
  buf: Buffer
  json: <T = unknown>() => T
  text: () => string
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function isBlockedAnswer(status: number, contentType: string, body: string): boolean {
  return status === 403 && /not available in your country/i.test(body) && !/json/i.test(contentType)
}

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > max) throw new ChubError(`Chub’s answer is too large (${Math.round(len / 1e6)} MB)`)
  if (!res.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.length
    if (size > max) throw new ChubError('Chub’s answer is too large')
    chunks.push(Buffer.from(c))
  }
  return Buffer.concat(chunks)
}

function hostKind(u: URL): 'api' | 'gateway' | null {
  const h = hosts()
  if (u.host === new URL(h.api).host) return 'api'
  if (u.host === new URL(h.gateway).host) return 'gateway'
  return null
}

/** One request to Chub (redirects followed by hand, each hop re-checked; the token never leaves the API hosts). */
export async function chubFetch(url: string, req: ChubRequest = {}): Promise<ChubResponse> {
  const method = req.method ?? 'GET'
  const max = req.maxBytes ?? 20 * 1024 * 1024
  let target = new URL(url)
  if (!allowedHost(target)) throw new ChubError(`Stitch only talks to Chub (${target.host} isn’t Chub)`)
  let retried401 = false
  for (let attempt = 0; ; attempt++) {
    let hops = 0
    let current = target
    let res: Response
    for (;;) {
      const headers: Record<string, string> = { 'User-Agent': userAgent(), Accept: req.accept ?? 'application/json' }
      const kind = hostKind(current)
      const sendAuth = !!req.auth && !!kind && authHosts().has(current.host)
      if (sendAuth && auth) Object.assign(headers, await auth.headers(kind))
      if (hops === 0 && req.auth === 'require' && !headers.Authorization && !headers['CH-API-KEY']) throw new ChubError('Sign in to Chub first.', 401, 'auth')
      let body: string | undefined
      if (req.json !== undefined && hops === 0) {
        headers['Content-Type'] = 'application/json'
        body = JSON.stringify(req.json)
      } else if (req.form && hops === 0) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
        body = new URLSearchParams(req.form).toString()
      }
      try {
        res = await fetch(current, { method: hops === 0 ? method : 'GET', headers, body, redirect: 'manual', signal: AbortSignal.timeout(req.timeoutMs ?? 20_000) })
      } catch (err) {
        if (!req.quiet) noteReachable('offline', OFFLINE_MESSAGE)
        const timeout = err instanceof Error && /timeout|abort/i.test(err.name + err.message)
        throw new ChubError(timeout ? 'Chub didn’t answer in time.' : OFFLINE_MESSAGE, 0, 'offline')
      }
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        const next = new URL(res.headers.get('location')!, current)
        if (++hops > 5) throw new ChubError('Chub redirected too many times')
        if (!allowedHost(next)) throw new ChubError(`Chub redirected outside Chub (${next.host})`)
        current = next
        continue
      }
      break
    }
    const contentType = res.headers.get('content-type') ?? ''
    if (res.status === 429 && attempt < 2) {
      await sleep(1000 * (attempt + 1) * 2)
      continue
    }
    const buf = await readCapped(res, max)
    const text = (): string => buf.toString('utf8')
    if (isBlockedAnswer(res.status, contentType, text().slice(0, 400))) {
      if (!req.quiet) noteReachable('blocked', BLOCKED_MESSAGE)
      throw new ChubError(BLOCKED_MESSAGE, 403, 'blocked')
    }
    if (!req.quiet) noteReachable('yes')
    if (res.status === 401 && req.auth && auth && !retried401) {
      retried401 = true
      if (await auth.unauthorized()) continue
      throw new ChubError('Chub refused the sign-in — sign in to Chub again.', 401, 'auth')
    }
    const out: ChubResponse = {
      status: res.status,
      url: current.toString(),
      contentType,
      buf,
      text,
      json: <T>() => {
        try {
          return JSON.parse(text()) as T
        } catch {
          throw new ChubError(`Chub answered with something that isn’t JSON (${res.status})`, res.status)
        }
      }
    }
    return out
  }
}

/** The message Chub put in an error answer (FastAPI `detail`, `error`, `errors`…). */
export function errorDetail(r: ChubResponse): string {
  try {
    const j = r.json<Record<string, unknown>>()
    const d = j.detail ?? j.error ?? j.errors ?? j.message
    if (typeof d === 'string') return d
    if (Array.isArray(d)) return d.map((x) => (typeof x === 'string' ? x : typeof x === 'object' && x && 'msg' in x ? String((x as { msg: unknown }).msg) : JSON.stringify(x))).join('; ')
    if (d) return JSON.stringify(d)
  } catch {
    /* not JSON */
  }
  return r.text().slice(0, 200) || `HTTP ${r.status}`
}

/** GET JSON, throwing a readable error on anything but 2xx. */
export async function getJson<T = unknown>(url: string, req: ChubRequest = {}): Promise<T> {
  const r = await chubFetch(url, req)
  if (r.status === 404) throw new ChubError('Not found on Chub (it may be private or deleted).', 404, 'notfound')
  if (r.status < 200 || r.status >= 300) throw new ChubError(`Chub: ${errorDetail(r)}`, r.status)
  return r.json<T>()
}

/** Signed-in calls go to the host that accepts the kind of token we hold. */
export function authedBase(): string {
  const h = hosts()
  return auth?.base() === 'gateway' ? h.gateway : h.api
}
