// The agents' loopback server: Stitch's app tools as an MCP server, and Stitch's text models as an OpenAI-compatible
// endpoint (`model-bridge.ts`, under /v1). MCP (Streamable HTTP, JSON responses) for agent harnesses: each harness session
// gets its own URL (`/mcp/<key>`) that names its chat / agent and which tool groups it may use, plus a bearer token
// that changes every time Stitch starts. Loopback only. Calls run in the desktop window (`relay.ts`).
//
// Supported: initialize, notifications/*, ping, tools/list, tools/call. GET (server-sent events) → 405, which the
// spec allows for servers that never push.
import { app } from 'electron'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { MCP_EXTERNAL_PORT, type AppToolCallRequest, type AppToolGroup, type HarnessId, type McpExternalStatus } from '@shared/agents'
import { appMap } from '@shared/app-map'
import type { WebPage, WebSearchResult } from '@shared/ipc'
import { isUltra } from '@shared/workflows'
import { invokeHandler } from '../../ipc'
import { getSecret, getSettings, setSecret } from '../../settings'
import { db } from '../../store'
import { appToolSpecs, callAppTool } from './relay'
import { onBridgeRequest } from './model-bridge'

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/** Dev: `STITCH_AGENTS_DEBUG=1` traces MCP calls, harness stderr and turns on stdout. */
export const agentsDebug = !app.isPackaged && !!process.env.STITCH_AGENTS_DEBUG
const debug = (...a: unknown[]): void => {
  if (agentsDebug) console.log('[agents:mcp]', ...a)
}
// Model requests carry whole conversations with pictures.
const MAX_BODY = 64 * 1024 * 1024

export interface McpSessionContext {
  ctx: AppToolCallRequest['ctx']
  /** Tool groups this session may use. */
  groups: 'all' | 'none' | AppToolGroup[]
  /** The engine the session runs on (DeepSeek Harness has a `workflow` tool of its own, so it never gets Stitch's). */
  harness?: HarnessId
}

let server: Server | null = null
let starting: Promise<number> | null = null
let port = 0
const token = randomBytes(32).toString('base64url')
const sessions = new Map<string, McpSessionContext>()

const INSTRUCTIONS = [
  'Stitch is the local AI studio on the user’s PC. These tools operate it for the user — anything a person can do in the app: make pictures, clips, music and voices, write and play stories, design characters, edit videos, find things in the library, move around the app, change settings and run its engines. Call app_state first when you need to know what the user is looking at. app_guide is the manual (how each part works, where settings live). Prefer dedicated tools; when one you need isn’t listed (stories, music…), stitch_tools looks it up and stitch_call runs it; for anything else ui_snapshot lists the controls on screen and ui_act operates them. Renders can take minutes: tools that return job ids keep working in Stitch — call wait_for_jobs when you need the result. Tools that change or remove the user’s things ask for confirm: true; only pass it after the user said yes.',
  appMap()
].join('\n\n')

function ensureServer(): Promise<number> {
  if (server && port) return Promise.resolve(port)
  starting ??= new Promise<number>((resolve, reject) => {
    const s = createServer((req, res) => void onRequest(req, res))
    s.on('error', (err) => {
      starting = null
      reject(err)
    })
    s.listen(0, '127.0.0.1', () => {
      server = s
      port = (s.address() as AddressInfo).port
      resolve(port)
    })
  })
  return starting
}

/** A URL + headers for one harness session (for ACP `session/new` `mcpServers`). */
export async function mcpSession(key: string, context: McpSessionContext): Promise<{ url: string; headers: { name: string; value: string }[] }> {
  const p = await ensureServer()
  sessions.set(key, context)
  return { url: `http://127.0.0.1:${p}/mcp/${encodeURIComponent(key)}`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }
}

export function updateMcpSession(key: string, patch: Partial<McpSessionContext['ctx']>): void {
  const s = sessions.get(key)
  if (s) s.ctx = { ...s.ctx, ...patch }
}

export function dropMcpSession(key: string): void {
  sessions.delete(key)
  listedWorkflow.delete(key)
}

/** How a call that starts background work in Stitch meets the harness turn it belongs to (`runs.ts`). */
export interface TurnHooks {
  /** The chat's card for the call (the harness's own id for it, reported over ACP). */
  cardFor(chatId: string, name: string, args: Record<string, unknown>): Promise<string | undefined>
  /** The chat's turn was stopped: what it asks to start now isn't started. */
  stopped(chatId: string): boolean
  /** Work that started while its turn was being stopped (the stop went out before it existed) stops too. */
  restop(chatId: string): void
}
let turnHooks: TurnHooks | undefined

export function setTurnHooks(hooks: TurnHooks): void {
  turnHooks = hooks
}

/** The loopback server's base URL and token (harness launch: the model bridge's provider). */
export async function agentsServer(): Promise<{ base: string; token: string }> {
  const p = await ensureServer()
  return { base: `http://127.0.0.1:${p}`, token }
}

export function mcpInfo(): { url: string; tools: number } | undefined {
  return port ? { url: `http://127.0.0.1:${port}/mcp`, tools: appToolSpecs().length } : undefined
}

export function stopMcp(): void {
  server?.close()
  ext?.closeAllConnections()
  ext?.close()
  ext = null
  extPort = 0
  server = null
  starting = null
  port = 0
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

function authorized(req: IncomingMessage): boolean {
  const h = req.headers.authorization ?? ''
  const got = Buffer.from(h.replace(/^Bearer\s+/i, ''))
  const want = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end()
    return
  }
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }).end(text)
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Stitch's text models for harnesses (OpenAI-compatible).
  if ((req.url ?? '').startsWith('/v1/')) {
    if (!authorized(req)) return send(res, 401, { error: { message: 'unauthorized' } })
    let body = ''
    try {
      body = req.method === 'POST' ? await readBody(req) : ''
    } catch {
      return send(res, 413, { error: { message: 'too large' } })
    }
    return onBridgeRequest(req, res, body)
  }
  const m = /^\/mcp\/([^/?#]+)/.exec(req.url ?? '')
  const key = m ? decodeURIComponent(m[1]) : ''
  const session = m ? sessions.get(key) : undefined
  if (!m || !authorized(req)) return send(res, 401, { error: 'unauthorized' })
  if (!session) return send(res, 404, { error: 'unknown session' })
  return rpc(req, res, session, key)
}

/** One MCP request (Streamable HTTP, JSON answers) for a session that's allowed in. */
async function rpc(req: IncomingMessage, res: ServerResponse, session: McpSessionContext, key: string): Promise<void> {
  if (req.method !== 'POST') debug(req.method, key)
  if (req.method === 'DELETE') return send(res, 200)
  if (req.method !== 'POST') return send(res, 405)
  let msg: unknown
  try {
    msg = JSON.parse(await readBody(req))
  } catch {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  const batch = Array.isArray(msg) ? msg : [msg]
  debug(req.method, key, batch.map((b) => (b as RpcMessage).method ?? 'response').join(','))
  const replies = (await Promise.all(batch.map((one) => answer(one as RpcMessage, session, key)))).filter((r): r is RpcReply => !!r)
  if (!replies.length) return send(res, 202)
  send(res, 200, Array.isArray(msg) ? replies : replies[0])
}

// ─── other apps on this PC ───────────────────────────────────────────────────
//
// Settings → Agents → "Let other apps use Stitch": the same tools for an MCP client that isn't one of Stitch's own
// harnesses (Claude Code, Cursor, a script). Those need an address and a token that stay the same, so this is a second
// listener: a fixed loopback port (`MCP_EXTERNAL_PORT`), `/mcp`, and a token of its own kept with Stitch's encrypted
// secrets — never the per-launch one harnesses get, and never the model bridge. Off by default; only the user turns it
// on (it isn't in the settings agents can change). Browsers are kept out: a request that carries an Origin, or whose
// Host isn't this loopback address (DNS rebinding), is refused before the token is looked at. Calls belong to no chat,
// so what needs the user's yes always asks (`confirm: true` from the client, after its user agreed).

const EXTERNAL_SECRET = 'mcp-external'
const EXTERNAL_KEY = 'external'
const EXTERNAL: McpSessionContext = { ctx: { source: 'harness' }, groups: 'all' }

let ext: Server | null = null
let extPort = 0
let extError: string | undefined
let extWork: Promise<void> = Promise.resolve()

function externalWanted(): { on: boolean; port: number } {
  const e = getSettings().agents?.external
  const p = Number(e?.port)
  return { on: e?.on === true, port: Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : MCP_EXTERNAL_PORT }
}

export function externalStatus(): McpExternalStatus {
  const { on, port: p } = externalWanted()
  return { on, port: p, url: `http://127.0.0.1:${p}/mcp`, running: !!ext && extPort === p, error: on ? extError : undefined }
}

/** The token other apps send (made the first time it's asked for; `renew` = a new one, the old stops working). */
export function externalToken(renew = false): { token: string; url: string } {
  let t = renew ? undefined : getSecret(EXTERNAL_SECRET)
  if (!t) {
    t = randomBytes(32).toString('base64url')
    setSecret(EXTERNAL_SECRET, t)
  }
  return { token: t, url: externalStatus().url }
}

/** Start, stop or move the listener to match Settings. */
export function applyExternal(): Promise<void> {
  extWork = extWork.then(async () => {
    const { on, port: p } = externalWanted()
    if (ext && (!on || extPort !== p)) {
      const old = ext
      ext = null
      extPort = 0
      old.closeAllConnections()
      await new Promise<void>((done) => old.close(() => done()))
    }
    if (!on) {
      extError = undefined
      return
    }
    if (ext) return
    await new Promise<void>((done) => {
      const s = createServer((req, res) => void onExternal(req, res, p))
      s.once('error', (err: NodeJS.ErrnoException) => {
        extError = err.code === 'EADDRINUSE' ? `Port ${p} is in use by another program.` : err.message
        console.warn('[agents:mcp] other apps:', extError)
        done()
      })
      s.listen(p, '127.0.0.1', () => {
        ext = s
        extPort = p
        extError = undefined
        done()
      })
    })
  })
  return extWork
}

async function onExternal(req: IncomingMessage, res: ServerResponse, p: number): Promise<void> {
  const host = String(req.headers.host ?? '').toLowerCase()
  if (req.headers.origin || (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`)) return send(res, 403, { error: 'forbidden' })
  if (!/^\/mcp\/?(\?|$)/.test(req.url ?? '')) return send(res, 404, { error: 'not found' })
  const want = Buffer.from(getSecret(EXTERNAL_SECRET) ?? '')
  const got = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''))
  if (!want.length || got.length !== want.length || !timingSafeEqual(got, want)) return send(res, 401, { error: 'unauthorized' })
  return rpc(req, res, EXTERNAL, EXTERNAL_KEY)
}

// ─── JSON-RPC ────────────────────────────────────────────────────────────────

interface RpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}
type RpcReply = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

async function answer(msg: RpcMessage, session: McpSessionContext, key: string): Promise<RpcReply | null> {
  // Notifications and responses (no method / no id) need no answer.
  if (!msg || typeof msg.method !== 'string' || msg.id === undefined) return null
  const id = msg.id
  const ok = (result: unknown): RpcReply => ({ jsonrpc: '2.0', id, result })
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '')
      return ok({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'stitch', title: 'Stitch', version: app.getVersion() },
        instructions: INSTRUCTIONS
      })
    }
    case 'ping':
      return ok({})
    case 'tools/list': {
      const { direct, rest } = listed(session)
      const tools = [...direct, ...(rest.length ? dispatchTools(rest) : [])]
      listedWorkflow.set(key, direct.some((s) => s.name === WORKFLOW))
      debug('tools/list →', tools.length, 'tools', rest.length ? `(${rest.length} through stitch_call)` : '', [...new Set(tools.map((t) => t.name).filter((n, i, all) => all.indexOf(n) !== i))].join(',') || '(no duplicates)')
      return ok({ tools: tools.map((s) => ({ name: s.name, description: s.description, inputSchema: s.parameters })) })
    }
    case 'tools/call': {
      let name = String(msg.params?.name ?? '')
      const call = helperCall((msg.params?.arguments ?? {}) as Record<string, unknown>)
      const helper = call.helper
      let args = call.args
      // The long tail, reached through the two dispatch tools.
      if (name === LOOKUP) return ok({ content: [{ type: 'text', text: lookup(session, args) }], isError: false })
      if (name === CALL) {
        name = String(args.tool ?? '').replace(/^mcp__stitch__/, '')
        const inner = args.args && typeof args.args === 'object' ? (args.args as Record<string, unknown>) : {}
        args = helper ? helperCall({ ...inner, [HELPER_MARK]: {} }).args : inner
      }
      if (!toolsFor(session, !!helper).some((s) => s.name === name)) {
        // Listed while the chat was on Ultra, called after the user turned it off.
        if (name === WORKFLOW && !helper && session.harness && session.harness !== 'dsh') return fail(id, 'Stitch’s workflow tool is for chats on Ultra / Ultracode (the effort slider’s top stop), and this chat isn’t on it any more — do the work yourself, or ask the user to turn Ultra on.')
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}${msg.params?.name === CALL ? ` — ${LOOKUP} lists them` : ''}` } }
      }
      if (helper) debug('helper', helper.id, `(depth ${helper.depth}, parent ${helper.parent})`, '→', name)
      if (WEB_TOOLS.some((t) => t.name === name)) {
        try {
          return ok({ content: [{ type: 'text', text: await runWebTool(name, args) }], isError: false })
        } catch (err) {
          return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }], isError: true })
        }
      }
      // Work a harness call starts in the background (a workflow run, a subagent batch) belongs to its turn: a turn
      // that was stopped starts none — a call already on its way when Stop went out is refused, or, when it got in
      // first, what it started is stopped right after (`restop`). A workflow run takes its card's id (the harness's
      // own for the call), so the card follows the run.
      const chatId = session.ctx.chatId
      const starts = !!chatId && ((name === WORKFLOW && !helper && startsRun(args)) || name === 'spawn_subagents')
      const stoppedNow = (): boolean => !!chatId && !!turnHooks?.stopped(chatId)
      let callId: string | undefined
      if (starts && stoppedNow()) return fail(id, STOPPED)
      if (starts && name === WORKFLOW && chatId) {
        callId = await turnHooks?.cardFor(chatId, name, args)
        debug('workflow run', callId ? `→ card ${callId}` : '(no card matched)')
        if (stoppedNow()) return fail(id, STOPPED)
      }
      const r = await callAppTool(name, args, helper ? { ...session.ctx, helper: helper.id } : { ...session.ctx, ...(callId ? { callId } : {}) })
      if (starts && chatId && stoppedNow()) turnHooks?.restop(chatId)
      return ok({
        content: [{ type: 'text', text: helper ? forHelper(r.text) : r.text }, ...(r.images ?? []).map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType }))],
        isError: !!r.isError
      })
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
  }
}

// ─── harness helper agents ───────────────────────────────────────────────────

/** DeepSeek Harness helper agents' calls carry this (`dsh.ts HELPER_TOOLS_PLUGIN`): who made it. */
const HELPER_MARK = '__stitchHelper'

/**
 * A call's arguments without the helper mark, and the helper that made it. A helper can't ask the user, so its own
 * `confirm` / `approved` are dropped: what needs the user's yes goes through only when the chat's approval mode
 * allows it (auto: routine actions, full: everything); otherwise it reports back and its parent asks.
 */
function helperCall(raw: Record<string, unknown>): { args: Record<string, unknown>; helper?: { id: string; parent?: string; depth?: number } } {
  if (!(HELPER_MARK in raw)) return { args: raw }
  const { [HELPER_MARK]: mark, confirm: _confirm, approved: _approved, ...args } = raw
  const m = (mark && typeof mark === 'object' ? mark : {}) as { id?: unknown; parent?: unknown; depth?: unknown }
  return { args, helper: { id: String(m.id ?? 'helper'), parent: typeof m.parent === 'string' ? m.parent : undefined, depth: typeof m.depth === 'number' ? m.depth : undefined } }
}

/** A "ask the user first" answer, worded for a helper agent. */
function forHelper(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>
    if (j?.needsConfirmation !== true) return text
    return JSON.stringify({
      ...j,
      error: 'This needs the user’s yes first, and this chat’s approval mode doesn’t give it for you. You are a helper agent: you can’t ask the user, and confirm / approved don’t count when you pass them. Don’t retry — report back what you would do with which arguments and why, so the agent that started you asks the user and does it.'
    })
  } catch {
    return text
  }
}

type Spec = ReturnType<typeof appToolSpecs>[number]

/** Every tool this session may call (`helper` = for a harness's helper agent). */
function toolsFor(session: McpSessionContext, helper = false): Spec[] {
  const g = session.groups
  const web = getSettings().web?.enabled === false ? [] : WEB_TOOLS
  const all = appToolSpecs()
  const apps = g === 'none' ? [] : all.filter((s) => s.name !== WORKFLOW && (g === 'all' || g.includes(s.group)))
  return [...apps, ...(offersWorkflow(session, helper) ? all.filter((s) => s.name === WORKFLOW) : []), ...web]
}

// ─── workflows (Ultra / Ultracode) ───────────────────────────────────────────
//
// Stitch's `workflow` tool (`@shared/workflows`: a script that hands the work to many helper agents in phases) for the
// harnesses without one of their own — Codex, Gemini CLI, Hermes — when the agent may use the agents tools (its groups
// include them, or are all) or the chat is on Ultra / Ultracode (the user's own opt-in; an Ultra turn's note sends the
// agent to it). Listed directly, and checked again on every call (a chat that left Ultra starts no more runs); its
// helpers get no more tools than the agent has. A harness reads the list once per session, so a session that listed
// it without `workflow` before the chat went Ultra is reopened (`mcpMissesWorkflow`, `runs.ts openSession`). Its run
// gets the card's id (`TurnHooks.cardFor`), so the chat's card follows the run. DeepSeek Harness has its own
// `workflow` (the same contract, and its helpers can edit files): two tools of that name would confuse it, so its
// sessions never get Stitch's — and no harness helper agent may start a run.

const WORKFLOW = 'workflow'
const STOPPED = 'The user stopped this turn, so nothing new was started.'

/** Whether each session's last tool listing had `workflow`. */
const listedWorkflow = new Map<string, boolean>()

function offersWorkflow(session: McpSessionContext, helper: boolean): boolean {
  if (helper || session.ctx.source !== 'harness' || !session.harness || session.harness === 'dsh') return false
  const g = session.groups
  if (g === 'all' || (g !== 'none' && g.includes('agents'))) return true
  return !!session.ctx.chatId && isUltra(db('chats').get(session.ctx.chatId)?.effort)
}

/** The session listed Stitch's tools without `workflow`, which it would get now (its chat went Ultra since). */
export function mcpMissesWorkflow(key: string): boolean {
  const s = sessions.get(key)
  return !!s && listedWorkflow.get(key) === false && offersWorkflow(s, false)
}

/** The session is reopened to list the tools again: what it listed before no longer counts. */
export function mcpRelisting(key: string): void {
  listedWorkflow.delete(key)
}

/** A tool's own failure (the model reads it, unlike a JSON-RPC error). */
function fail(id: RpcReply['id'], error: string): RpcReply {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error }) }], isError: true } }
}

/** A `workflow` call that starts a run (action "run", the default when a script or meta is given). */
function startsRun(args: Record<string, unknown>): boolean {
  const action = typeof args.action === 'string' ? args.action.trim() : ''
  return action ? action === 'run' : args.script !== undefined || args.meta !== undefined
}

// ─── the tool budget ─────────────────────────────────────────────────────────
//
// A harness sends its own tools with Stitch's on every request (DeepSeek Harness: ~23), and the OpenAI and DeepSeek APIs
// take at most 128 tools a request — all of Stitch's (~124) would get every request to those providers refused. So a
// session lists at most `DIRECT_MAX` directly — the core tools (and `workflow` where offered), then whole groups in
// `GROUP_ORDER` — and reaches the rest through `stitch_tools` (look them up: names, what they do, parameters) and
// `stitch_call` (run one by name).

const DIRECT_MAX = 96
const GROUP_ORDER: AppToolGroup[] = ['app', 'jobs', 'images', 'video', 'director', 'library', 'settings', 'voices', 'characters', 'agents', 'system', 'workflows', 'studio', 'music', 'stories']
const LOOKUP = 'stitch_tools'
const CALL = 'stitch_call'

/** What a session lists directly, and the tools left to the dispatcher. */
function listed(session: McpSessionContext): { direct: Spec[]; rest: Spec[] } {
  const all = toolsFor(session)
  if (all.length <= DIRECT_MAX) return { direct: all, rest: [] }
  const take = new Set<Spec>(all.filter((s) => s.core || s.name === WORKFLOW || WEB_TOOLS.includes(s)))
  const order = [...GROUP_ORDER, ...new Set(all.map((s) => s.group).filter((g) => !GROUP_ORDER.includes(g)))]
  for (const g of order) {
    const more = all.filter((s) => s.group === g && !take.has(s))
    if (!more.length) continue
    // Whole groups only (a model finds a group's tools in one place); the dispatcher's two tools count too.
    if (take.size + more.length + 2 > DIRECT_MAX) break
    for (const s of more) take.add(s)
  }
  return { direct: all.filter((s) => take.has(s)), rest: all.filter((s) => !take.has(s)) }
}

function dispatchTools(rest: Spec[]): Spec[] {
  const groups = [...new Set(rest.map((s) => s.group))]
  const areas = groups.map((g) => `${g} (${rest.filter((s) => s.group === g).map((s) => s.name).join(', ')})`).join('; ')
  return [
    {
      name: LOOKUP,
      group: 'app',
      description: `More Stitch tools, not listed directly so the tool list stays within model limits — ${areas}. Call this with an area or a search to get their descriptions and parameters, then run one with ${CALL}.`,
      parameters: { type: 'object', properties: { area: { type: 'string', enum: groups }, search: { type: 'string', description: 'Words to look for in tool names and descriptions.' } } }
    },
    {
      name: CALL,
      group: 'app',
      description: `Run one of the Stitch tools ${LOOKUP} describes, by name, with its arguments (the same rules apply: confirm only after the user said yes).`,
      parameters: { type: 'object', properties: { tool: { type: 'string', description: 'Tool name, e.g. start_story' }, args: { type: 'object', description: 'Its arguments.' } }, required: ['tool'] }
    }
  ]
}

/** `stitch_tools`: the dispatcher's tools for an area / search, with their parameters. */
function lookup(session: McpSessionContext, args: Record<string, unknown>): string {
  const { rest } = listed(session)
  const area = typeof args.area === 'string' ? args.area : ''
  const words = String(args.search ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  let hits = rest.filter((s) => (!area || s.group === area) && words.every((w) => `${s.name} ${s.description}`.toLowerCase().includes(w)))
  // Nothing narrowed it: the areas and their tools' names (the whole set with parameters is long).
  if (!area && !words.length) return JSON.stringify({ ok: true, areas: Object.fromEntries([...new Set(rest.map((s) => s.group))].map((g) => [g, rest.filter((s) => s.group === g).map((s) => s.name)])), next: `Call ${LOOKUP} with an area or a search for the parameters.` })
  if (!hits.length) hits = rest.filter((s) => words.some((w) => `${s.name} ${s.description}`.toLowerCase().includes(w)))
  return JSON.stringify({ ok: true, tools: hits.slice(0, 24).map((s) => ({ name: s.name, area: s.group, description: s.description, parameters: s.parameters })), call: `${CALL} { tool, args }` })
}

// ─── web search (answered here: Stitch's SearXNG, `services/web`) ─────────────

const WEB_TOOLS: ReturnType<typeof appToolSpecs> = [
  {
    name: 'web_search',
    group: 'app',
    description: 'Search the web (private metasearch through SearXNG on the user’s PC). For facts you aren’t sure of, anything recent, real people, places, products, references. Returns titles, URLs and snippets; open_page reads one in full.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        time_range: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
        category: { type: 'string', enum: ['general', 'news', 'science', 'it', 'images', 'videos'] }
      },
      required: ['query']
    }
  },
  {
    name: 'open_page',
    group: 'app',
    description: 'Read a web page as plain text (use URLs from web_search).',
    parameters: { type: 'object', properties: { url: { type: 'string', description: 'http(s) URL' } }, required: ['url'] }
  }
]

async function runWebTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === 'web_search') {
    const query = String(args.query ?? '').trim()
    if (!query) return JSON.stringify({ ok: false, error: 'Empty query' })
    const category = ['general', 'news', 'science', 'it', 'images', 'videos'].includes(String(args.category)) ? args.category : undefined
    const timeRange = ['day', 'week', 'month', 'year'].includes(String(args.time_range)) ? args.time_range : undefined
    const r = (await invokeHandler('web:search', [{ query, category, timeRange }])) as WebSearchResult
    return JSON.stringify({
      ok: true,
      query: r.query,
      answers: r.answers.length ? r.answers.slice(0, 3) : undefined,
      infobox: r.infobox ? { title: r.infobox.title, text: r.infobox.text.slice(0, 700), url: r.infobox.url } : undefined,
      results: r.results.map((x, i) => ({ n: i + 1, title: x.title, url: x.url, snippet: x.snippet.slice(0, 320), published: x.published })),
      note: r.results.length ? undefined : 'No results — try different words.'
    })
  }
  const url = String(args.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) return JSON.stringify({ ok: false, error: 'open_page needs a full http(s) URL' })
  const p = (await invokeHandler('web:page', [url, 7000])) as WebPage
  return JSON.stringify({ ok: true, url: p.url, title: p.title, text: p.text, truncated: p.truncated || undefined })
}
