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
import type { AppToolCallRequest, AppToolGroup } from '@shared/agents'
import { appMap } from '@shared/manual'
import type { WebPage, WebSearchResult } from '@shared/ipc'
import { invokeHandler } from '../../ipc'
import { getSettings } from '../../settings'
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
}

let server: Server | null = null
let starting: Promise<number> | null = null
let port = 0
const token = randomBytes(32).toString('base64url')
const sessions = new Map<string, McpSessionContext>()

const INSTRUCTIONS = [
  'Stitch is the local AI studio this agent runs inside. These tools operate it for the user — anything a person can do in the app: make pictures, clips, music and voices, write and play stories, design characters, edit videos, find things in the library, move around the app, change settings and run its engines. Call app_state first when you need to know what the user is looking at. app_guide is the manual (how each part works, where settings live). Prefer dedicated tools; for anything else ui_snapshot lists the controls on screen and ui_act operates them. Renders can take minutes: tools that return job ids keep working in Stitch — call wait_for_jobs when you need the result. Tools that change or remove the user’s things ask for confirm: true; only pass it after the user said yes.',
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
  const session = m ? sessions.get(decodeURIComponent(m[1])) : undefined
  if (!m || !authorized(req)) return send(res, 401, { error: 'unauthorized' })
  if (!session) return send(res, 404, { error: 'unknown session' })
  if (req.method !== 'POST') debug(req.method, m[1])
  if (req.method === 'DELETE') return send(res, 200)
  if (req.method !== 'POST') return send(res, 405)
  let msg: unknown
  try {
    msg = JSON.parse(await readBody(req))
  } catch {
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  const batch = Array.isArray(msg) ? msg : [msg]
  debug(req.method, m[1], batch.map((b) => (b as RpcMessage).method ?? 'response').join(','))
  const replies = (await Promise.all(batch.map((one) => answer(one as RpcMessage, session)))).filter((r): r is RpcReply => !!r)
  if (!replies.length) return send(res, 202)
  send(res, 200, Array.isArray(msg) ? replies : replies[0])
}

// ─── JSON-RPC ────────────────────────────────────────────────────────────────

interface RpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}
type RpcReply = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } }

async function answer(msg: RpcMessage, session: McpSessionContext): Promise<RpcReply | null> {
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
      const tools = toolsFor(session)
      debug('tools/list →', tools.length, 'tools', [...new Set(tools.map((t) => t.name).filter((n, i, all) => all.indexOf(n) !== i))].join(',') || '(no duplicates)')
      return ok({ tools: tools.map((s) => ({ name: s.name, description: s.description, inputSchema: s.parameters })) })
    }
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      if (!toolsFor(session).some((s) => s.name === name)) return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } }
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>
      if (WEB_TOOLS.some((t) => t.name === name)) {
        try {
          return ok({ content: [{ type: 'text', text: await runWebTool(name, args) }], isError: false })
        } catch (err) {
          return ok({ content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }], isError: true })
        }
      }
      const r = await callAppTool(name, args, session.ctx)
      return ok({
        content: [{ type: 'text', text: r.text }, ...(r.images ?? []).map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType }))],
        isError: !!r.isError
      })
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
  }
}

function toolsFor(session: McpSessionContext): ReturnType<typeof appToolSpecs> {
  const g = session.groups
  const web = getSettings().web?.enabled === false ? [] : WEB_TOOLS
  if (g === 'none') return web
  return [...appToolSpecs().filter((s) => g === 'all' || g.includes(s.group)), ...web]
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
