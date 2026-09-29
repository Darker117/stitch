// Signing in to Chub. What Chub offers apps:
//   1. OAuth 2.0 — the authorization server (metadata at gateway.chub.ai/.well-known/oauth-authorization-server,
//      issuer https://api.chub.ai/oauth) has dynamic client registration (RFC 7591), PKCE S256, authorization
//      code + refresh tokens. Chub ignores `token_endpoint_auth_method: "none"` and always issues a client secret
//      that its token endpoint then requires (without it: invalid_client) — so the secret is kept (encrypted,
//      secret `chub-client:<id>`) and sent as client_secret_post with every token call. Stitch registers itself
//      once per loopback redirect URI, opens chub.ai/oauth/authorize (the user's browser by default, or a Stitch
//      window), receives the code on http://127.0.0.1:<port>/callback and exchanges it. Tokens are sent as
//      `Authorization: Bearer` to api.chub.ai only.
//   2. The chub.ai session token (what SillyTavern extensions call the Chub API key — localStorage URQL_TOKEN on
//      chub.ai), pasted by the user. Sent as `CH-API-KEY` / `samwise` (as chub.ai itself does) to Chub's API hosts.
// There is no password sign-in for apps (only chub.ai's private login form), so Stitch never asks for a password.
// Either token lives only in the encrypted secret 'chub'.
import { BrowserWindow, shell } from 'electron'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { getSecret, setSecret } from '../../settings'
import { ChubError, chubFetch, errorDetail, getJson, hosts, setAuthProvider } from './http'
import { chubState, saveChubState, statusChanged } from './state'

type Token = { kind: 'oauth'; access: string; refresh?: string; expiresAt?: number; clientId: string; tokenUrl: string; scope?: string } | { kind: 'key'; key: string }

const SECRET = 'chub'
/** What Stitch asks for: read the account, its items, favourites and chats; create / update characters and lorebooks; favourite. */
export const SCOPES = 'read write profile projects_read projects_write social_read social_write'
/** Fixed loopback ports first, so the client Stitch registered keeps matching its redirect URI. */
const PORTS = [47849, 47859, 47869]
const SIGN_IN_TIMEOUT = 10 * 60_000

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function readToken(): Token | null {
  const raw = getSecret(SECRET)
  if (!raw) return null
  try {
    const t = JSON.parse(raw) as Token
    if (t.kind === 'oauth' && t.access) return t
    if (t.kind === 'key' && t.key) return t
  } catch {
    /* a bare key from an older build */
    return { kind: 'key', key: raw }
  }
  return null
}

function writeToken(t: Token | null): void {
  setSecret(SECRET, t ? JSON.stringify(t) : null)
}

export function signedIn(): boolean {
  return !!readToken()
}

export function authKind(): Token['kind'] | null {
  return readToken()?.kind ?? null
}

// ─── OAuth metadata ──────────────────────────────────────────────────────────

interface AuthMeta {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  registration_endpoint?: string
  revocation_endpoint?: string
}

let meta: { value: AuthMeta; at: number } | null = null

export async function authMeta(): Promise<AuthMeta> {
  if (meta && Date.now() - meta.at < 6 * 3600_000) return meta.value
  const h = hosts()
  for (const base of [h.gateway, h.api]) {
    try {
      const m = await getJson<AuthMeta>(`${base}/.well-known/oauth-authorization-server`, { quiet: true, timeoutMs: 10_000 })
      if (m?.authorization_endpoint && m.token_endpoint) {
        meta = { value: m, at: Date.now() }
        return m
      }
    } catch (err) {
      if (err instanceof ChubError && err.reason === 'blocked') throw err
    }
  }
  // Known values (September 2026) when discovery is unreachable.
  const value: AuthMeta = { issuer: `${h.api}/oauth`, authorization_endpoint: `${h.web}/oauth/authorize`, token_endpoint: `${h.api}/oauth/token`, registration_endpoint: `${h.api}/oauth/register` }
  meta = { value, at: Date.now() }
  return value
}

const clientSecretKey = (id: string): string => `chub-client:${id}`
/** The secret Chub issued with a client id (empty for clients registered before Stitch kept it). */
const clientSecret = (id: string): string | undefined => getSecret(clientSecretKey(id)) || undefined

function forgetClient(): void {
  const id = chubState().client?.id
  if (id) setSecret(clientSecretKey(id), null)
  saveChubState({ client: undefined })
}

async function registerClient(m: AuthMeta, redirectUri: string): Promise<{ id: string; secret?: string }> {
  const st = chubState()
  // Reuse the registration only when its secret was kept too (older builds dropped it → invalid_client).
  if (st.client && st.client.redirectUri === redirectUri && st.client.issuer === m.issuer && clientSecret(st.client.id)) return { id: st.client.id, secret: clientSecret(st.client.id) }
  if (st.client) forgetClient()
  if (!m.registration_endpoint) throw new ChubError('Chub doesn’t let Stitch register for sign-in right now. Paste an API key instead.')
  const r = await chubFetch(m.registration_endpoint, {
    method: 'POST',
    quiet: true,
    json: {
      client_name: 'Stitch',
      client_uri: 'https://github.com/Darker117/stitch-releases',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
      scope: SCOPES
    }
  })
  if (r.status < 200 || r.status >= 300) throw new ChubError(`Chub didn’t register Stitch for sign-in: ${errorDetail(r)}`, r.status)
  const reg = r.json<{ client_id?: string; client_secret?: string }>()
  const id = reg.client_id
  if (!id) throw new ChubError('Chub’s sign-in registration answered without a client id.')
  if (reg.client_secret) setSecret(clientSecretKey(id), reg.client_secret)
  saveChubState({ client: { id, redirectUri, registeredAt: Date.now(), issuer: m.issuer } })
  return { id, secret: reg.client_secret }
}

/** client_id (+ client_secret when Chub issued one) for token-endpoint forms. */
const clientAuth = (id: string, secret = clientSecret(id)): Record<string, string> => (secret ? { client_id: id, client_secret: secret } : { client_id: id })

// ─── Loopback receiver ───────────────────────────────────────────────────────

const PAGE = (title: string, body: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{margin:0;height:100vh;display:grid;place-items:center;background:#0b0a12;color:#e9e4f5;font:14px system-ui,sans-serif}div{text-align:center;max-width:360px}h1{font-size:18px;margin:0 0 8px}p{color:#a79fbc;margin:0}</style></head><body><div><h1>${title}</h1><p>${body}</p></div></body></html>`

interface Pending {
  server: Server
  redirectUri: string
  result: Promise<{ code?: string; error?: string; state?: string }>
  cancel: (why: string) => void
  window?: BrowserWindow
}

let pending: Pending | null = null

async function listen(): Promise<{ server: Server; port: number; wait: Pending['result']; resolve: (v: { code?: string; error?: string; state?: string }) => void }> {
  let resolve!: (v: { code?: string; error?: string; state?: string }) => void
  const wait = new Promise<{ code?: string; error?: string; state?: string }>((r) => (resolve = r))
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' || u.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const code = u.searchParams.get('code') ?? undefined
    const error = u.searchParams.get('error') ?? undefined
    const state = u.searchParams.get('state') ?? undefined
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(error ? PAGE('Sign-in didn’t finish', 'You can close this tab and try again in Stitch.') : PAGE('Signed in to Chub', 'You can close this tab and go back to Stitch.'))
    resolve({ code, error: error ? u.searchParams.get('error_description') || error : undefined, state })
  })
  for (const port of [...PORTS, 0]) {
    const ok = await new Promise<boolean>((r) => {
      server.once('error', () => r(false))
      server.listen(port, '127.0.0.1', () => r(true))
    })
    if (ok) return { server, port: (server.address() as AddressInfo).port, wait, resolve }
  }
  throw new Error('Stitch couldn’t open a local port for the Chub sign-in.')
}

function openWindow(url: string, onClosed: () => void): BrowserWindow {
  const partition = 'chub-login'
  const win = new BrowserWindow({
    width: 520,
    height: 760,
    title: 'Sign in to Chub',
    autoHideMenuBar: true,
    backgroundColor: '#0b0a12',
    webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  // Sign-in providers (Google, Apple, GitHub) may open pop-ups: same sandboxed, in-memory session.
  win.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { parent: win, autoHideMenuBar: true, webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false } } }))
  win.on('closed', onClosed)
  void win.loadURL(url)
  return win
}

/** Stop a sign-in that waits for the browser. */
export function cancelSignIn(): void {
  pending?.cancel('Sign-in canceled')
}

/** "Sign in with Chub": OAuth 2 authorization code + PKCE through a loopback redirect. */
export async function signInOAuth(method: 'browser' | 'window' = 'browser'): Promise<void> {
  cancelSignIn()
  const m = await authMeta()
  const { server, port, wait, resolve } = await listen()
  const redirectUri = `http://127.0.0.1:${port}/callback`
  let timer: NodeJS.Timeout | undefined
  const cleanup = (): void => {
    if (timer) clearTimeout(timer)
    server.close()
    const w = pending?.window
    pending = null
    if (w && !w.isDestroyed()) w.close()
  }
  try {
    const client = await registerClient(m, redirectUri)
    const clientId = client.id
    const verifier = b64url(randomBytes(48))
    const challenge = b64url(createHash('sha256').update(verifier).digest())
    const state = b64url(randomBytes(16))
    const url = new URL(m.authorization_endpoint)
    url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256' }).toString()
    let canceled: string | null = null
    const cancelled = new Promise<{ error: string }>((r) => {
      pending = {
        server,
        redirectUri,
        result: wait,
        cancel: (why) => {
          canceled = why
          r({ error: why })
          resolve({ error: why })
        }
      }
      timer = setTimeout(() => pending?.cancel('Sign-in timed out — try again.'), SIGN_IN_TIMEOUT)
    })
    if (method === 'window') pending!.window = openWindow(url.toString(), () => pending?.cancel('Sign-in canceled'))
    else await shell.openExternal(url.toString())
    const got = await Promise.race([wait, cancelled])
    if (canceled) throw new ChubError(canceled, 0, 'auth')
    if ('error' in got && got.error) throw new ChubError(/access_denied/i.test(got.error) ? 'Sign-in canceled on Chub.' : `Chub: ${got.error}`, 0, 'auth')
    const cb = got as { code?: string; state?: string }
    if (cb.state !== state || !cb.code) throw new ChubError('The sign-in answer didn’t match — try again.', 0, 'auth')
    const r = await chubFetch(m.token_endpoint, { method: 'POST', quiet: true, form: { grant_type: 'authorization_code', code: cb.code, redirect_uri: redirectUri, code_verifier: verifier, ...clientAuth(clientId, client.secret) } })
    if (r.status < 200 || r.status >= 300) {
      // A client Chub forgot: register again next time.
      if (/invalid_client/i.test(r.text())) forgetClient()
      throw new ChubError(`Chub didn’t finish the sign-in: ${errorDetail(r)}`, r.status, 'auth')
    }
    const t = r.json<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>()
    if (!t.access_token) throw new ChubError('Chub’s sign-in answered without a token.', 0, 'auth')
    writeToken({ kind: 'oauth', access: t.access_token, refresh: t.refresh_token, expiresAt: t.expires_in ? Date.now() + t.expires_in * 1000 : undefined, clientId, tokenUrl: m.token_endpoint, scope: t.scope })
  } finally {
    cleanup()
  }
  await loadAccount(true)
}

/** Sign in with a pasted token (the chub.ai session token / API key). Checked against the account before it's kept. */
export async function signInKey(key: string): Promise<void> {
  const k = key.trim().replace(/^bearer\s+/i, '').replace(/^["']|["']$/g, '')
  if (k.length < 8) throw new ChubError('That doesn’t look like a Chub API key.', 0, 'auth')
  const prev = readToken()
  writeToken({ kind: 'key', key: k })
  try {
    const acc = await fetchAccount()
    if (!acc) throw new ChubError('Chub didn’t accept that key.', 401, 'auth')
  } catch (err) {
    writeToken(prev)
    if (err instanceof ChubError && err.reason === 'auth') throw new ChubError('Chub didn’t accept that key. Copy it again from chub.ai (see the help next to the field).', 401, 'auth')
    throw err
  }
  await loadAccount(true)
}

export async function signOut(): Promise<void> {
  const t = readToken()
  writeToken(null)
  saveChubState({ user: undefined, accountNsfw: undefined })
  // Revoke an OAuth refresh token (best effort; RFC 7009).
  if (t?.kind === 'oauth' && t.refresh) {
    try {
      const m = await authMeta()
      if (m.revocation_endpoint && m.revocation_endpoint !== m.token_endpoint) await chubFetch(m.revocation_endpoint, { method: 'POST', quiet: true, form: { token: t.refresh, token_type_hint: 'refresh_token', ...clientAuth(t.clientId) }, timeoutMs: 8000 })
    } catch {
      /* offline: the token just stays unused */
    }
  }
  statusChanged()
}

let refreshing: Promise<boolean> | null = null

async function refresh(t: Extract<Token, { kind: 'oauth' }>): Promise<boolean> {
  if (!t.refresh) return false
  refreshing ??= (async () => {
    try {
      const r = await chubFetch(t.tokenUrl, { method: 'POST', quiet: true, form: { grant_type: 'refresh_token', refresh_token: t.refresh!, ...clientAuth(t.clientId) } })
      if (r.status < 200 || r.status >= 300) return false
      const j = r.json<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>()
      if (!j.access_token) return false
      writeToken({ ...t, access: j.access_token, refresh: j.refresh_token ?? t.refresh, expiresAt: j.expires_in ? Date.now() + j.expires_in * 1000 : undefined, scope: j.scope ?? t.scope })
      return true
    } catch {
      return false
    } finally {
      refreshing = null
    }
  })()
  return refreshing
}

setAuthProvider({
  base: () => (readToken()?.kind === 'key' ? 'gateway' : 'api'),
  headers: async (): Promise<Record<string, string>> => {
    let t = readToken()
    if (!t) return {}
    if (t.kind === 'oauth' && t.expiresAt && t.expiresAt - 60_000 < Date.now() && t.refresh) {
      await refresh(t)
      t = readToken()
      if (!t) return {}
    }
    return t.kind === 'oauth' ? { Authorization: `Bearer ${t.access}` } : { 'CH-API-KEY': t.key, samwise: t.key }
  },
  unauthorized: async () => {
    const t = readToken()
    if (t?.kind === 'oauth' && (await refresh(t))) return true
    // The token is gone for good: forget it so the UI offers sign-in again.
    if (t) {
      writeToken(null)
      saveChubState({ user: undefined, accountNsfw: undefined })
      statusChanged()
    }
    return false
  }
})

// ─── The account ─────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>

/** The account's own NSFW preference, from whatever the account JSON calls it (unknown → undefined). */
export function accountAllowsNsfw(acc: Obj): boolean | undefined {
  const seen: [string, boolean][] = []
  const walk = (o: unknown, depth: number): void => {
    if (!o || typeof o !== 'object' || depth > 3) return
    for (const [k, v] of Object.entries(o as Obj)) {
      if (typeof v === 'boolean' && /nsfw/i.test(k)) seen.push([k.toLowerCase(), v])
      else if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, depth + 1)
    }
  }
  walk(acc, 0)
  for (const [k, v] of seen) if (/(show|enable|allow|see|view|include)/.test(k) && !/blur/.test(k)) return v
  for (const [k, v] of seen) if (/(hide|block|filter|exclude|disable)/.test(k) && !/blur/.test(k)) return !v
  return undefined
}

async function fetchAccount(): Promise<{ name: string; avatarUrl?: string; id?: string; nsfw?: boolean } | null> {
  const h = hosts()
  const kind = readToken()?.kind
  if (!kind) return null
  let name = ''
  let id: string | undefined
  if (kind === 'oauth') {
    try {
      const u = await getJson<{ username?: string; identity?: string }>(`${h.api}/oauth/userinfo`, { auth: 'require' })
      name = u.username ?? ''
      id = u.identity
    } catch (err) {
      if (err instanceof ChubError && err.reason === 'auth') throw err
    }
  }
  let acc: Obj | null = null
  try {
    acc = await getJson<Obj>(`${kind === 'key' ? h.gateway : h.api}/api/account?tokens=false&blocks=false&nocache=${Date.now()}`, { auth: 'require' })
  } catch (err) {
    if (err instanceof ChubError && err.reason === 'auth') throw err
    if (!name) throw err
  }
  if (acc) {
    const s = (k: string): string => (typeof acc![k] === 'string' ? (acc![k] as string) : '')
    if (acc.id === -1 || acc.id === '-1') throw new ChubError('Chub didn’t accept that sign-in.', 401, 'auth')
    name ||= s('user_name') || s('username') || s('name')
    id ??= acc.id !== undefined ? String(acc.id) : undefined
    const avatar = s('avatar_url') || s('avatar')
    return { name: name || 'Chub user', id, avatarUrl: avatar || undefined, nsfw: accountAllowsNsfw(acc) }
  }
  return name ? { name, id } : null
}

let lastAccount = 0

/** Refresh the cached account (name, avatar, NSFW preference). */
export async function loadAccount(force = false): Promise<void> {
  if (!readToken()) return
  if (!force && Date.now() - lastAccount < 10 * 60_000) return
  lastAccount = Date.now()
  try {
    const acc = await fetchAccount()
    if (acc) saveChubState({ user: { name: acc.name, avatarUrl: acc.avatarUrl, id: acc.id }, accountNsfw: acc.nsfw })
  } catch (err) {
    if (force) throw err
  }
  statusChanged()
}
