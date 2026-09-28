// Network for skills: downloading skill packages (URL / GitHub import) and `stitch.fetch` for tools that
// were granted `fetch:<host>` — every hop (redirects included) must match a granted host pattern, and a
// bare `*` grant only reaches public addresses.
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { hostAllowed, type SkillFetchRequest, type SkillFetchResponse } from '@shared/skills'

const UA = 'Stitch-Skills/1.0'

export async function httpGet(url: string, opts: { maxBytes?: number; timeoutMs?: number; accept?: string } = {}): Promise<{ url: string; status: number; contentType: string; buf: Buffer }> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error('That is not a valid link')
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Only http(s) links can be imported')
  const res = await fetch(u, { headers: { 'User-Agent': UA, Accept: opts.accept ?? '*/*' }, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000), redirect: 'follow' })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText || 'request failed'} (${u.host})`)
  const max = opts.maxBytes ?? 30 * 1024 * 1024
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new Error('That download is too large for a skill')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > max) throw new Error('That download is too large for a skill')
  return { url: res.url || u.toString(), status: res.status, contentType: res.headers.get('content-type') ?? '', buf }
}

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number)
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  const v = ip.toLowerCase()
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:127.') || v.startsWith('::ffff:10.') || v.startsWith('::ffff:192.168.')
}

/** Is `u` allowed by the granted patterns? A match only through `*` must be a public address. */
async function permitted(u: URL, allow: string[]): Promise<boolean> {
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const explicit = allow.some((p) => p !== '*' && hostAllowed(p, host, u.port))
  if (explicit) return true
  if (!allow.includes('*')) return false
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address)
  return addrs.length > 0 && !addrs.some(privateAddress)
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
const MAX_TEXT = 2 * 1024 * 1024

export async function skillFetch(req: SkillFetchRequest): Promise<SkillFetchResponse> {
  let u: URL
  try {
    u = new URL(req.url)
  } catch {
    throw new Error('stitch.fetch needs a full http(s) URL')
  }
  let method = (req.method ?? 'GET').toUpperCase()
  if (!METHODS.has(method)) throw new Error(`Method ${method} is not allowed`)
  const headers: Record<string, string> = { 'User-Agent': UA }
  for (const [k, v] of Object.entries(req.headers ?? {})) if (!/^(host|cookie|content-length|connection)$/i.test(k)) headers[k] = String(v)
  let body = req.body
  if (body && body.length > 1024 * 1024) throw new Error('Request body too large (1 MB at most)')
  for (let hop = 0; hop < 6; hop++) {
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('stitch.fetch only speaks http(s)')
    if (!(await permitted(u, req.allow))) throw new Error(`Blocked: this skill may not connect to ${u.host}`)
    const res = await fetch(u, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body, redirect: 'manual', signal: AbortSignal.timeout(20_000) })
    const loc = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && loc) {
      u = new URL(loc, u)
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      continue
    }
    const buf = Buffer.from(await res.arrayBuffer())
    const out: Record<string, string> = {}
    res.headers.forEach((v, k) => (out[k] = v))
    return { status: res.status, statusText: res.statusText, url: u.toString(), headers: out, text: buf.subarray(0, MAX_TEXT).toString('utf8'), truncated: buf.length > MAX_TEXT || undefined }
  }
  throw new Error('Too many redirects')
}
