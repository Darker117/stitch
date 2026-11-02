// A ChatGPT plan as a text model: the user's own Codex answers through its documented app-server (`codex app-server`,
// JSON-RPC lines over stdio — what Codex's own VS Code extension runs on), so replies count against the plan's limits.
// Codex signs in and keeps the tokens; Stitch only ever sees the plan's name and limits, and `~/.codex/auth.json` is never
// opened.
//
// Stitch's requests hold the whole conversation, so each one is an ephemeral thread (nothing lands in the user's Codex
// history): the instructions as `baseInstructions`, what came before the last message injected as raw Responses items
// (`thread/inject_items`), that message as the turn's input. Tools are the thread's `dynamicTools`: Codex asks for a call
// with an `item/tool/call` request, the turn is stopped there and the call goes back to Stitch's own loop, whose next
// request carries the result as history. (GPT-6 models reach them through Codex's code-mode host, so that stays on.)
//
// This is a chat model, not a coding agent: Codex's shell, plugins and the rest are off for this process, and the user's
// own MCP servers (their `config.toml` — one can run code) are switched off for every thread. Anything Codex still asks
// for besides a tool of ours is refused.
import { app, shell } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { CODEX_CONTEXT, codexEffort, codexToolName, codexToolNames, codexToolSchema, limitsOf, planName, renameToolMentions, type CodexLimits, type CodexStatus } from '@shared/codex'
import type { LlmMessage, LlmRequest, LlmResult, LlmToolCall, LlmUsage } from '@shared/ipc'
import type { LlmModelInfo } from '@shared/types'
import { emit } from '../../ipc'
import { chooseCodex, codexCliStatus, codexCommand, onCodexCli } from '../agents/codex-cli'
import { findCodex } from '../agents/engines'
import { imageData } from './common'
import { inputOf, stopAt } from './responses'

/**
 * Codex's own abilities that a chat model must not have. As config rather than `--disable` flags: a flag naming a feature
 * a later Codex has dropped would stop it starting.
 */
const OFF_FEATURES = ['shell_tool', 'unified_exec', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'multi_agent', 'memories', 'plugins', 'skill_search', 'tool_suggest', 'goals', 'sleep_tool', 'hooks', 'view_image', 'in_app_browser', 'remote_plugin']
/** No spaces and no quotes: these also go through cmd.exe for an npm-installed `codex.cmd` (a TOML value that doesn't parse is taken as a plain string). */
const OFF_CONFIG = ['project_doc_max_bytes=0', 'web_search=disabled', 'include_permissions_instructions=false', 'include_environment_context=false', 'include_apps_instructions=false', 'include_collaboration_mode_instructions=false']
const IDLE_MS = 15 * 60_000
const CALL_MS = 60_000
/** A tool call or two arriving together stay one step of the loop. */
const CALLS_SETTLE_MS = 40
/** Without instructions Codex would use its own coding-agent prompt. */
const PLAIN_INSTRUCTIONS = 'You are a helpful assistant.'

type Msg = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } }
/** `claims`: a request from Codex this listener takes on (the rest are refused). */
type Listener = ((m: Msg) => void) & { claims?: (m: Msg) => boolean }

interface Server {
  child: ChildProcess
  /** The Codex it runs: a newer one takes over at the next request nothing is answering. */
  exe: string
  /** The model in the user's Codex config, listed even if Codex doesn't list it. */
  configModel?: string
  call: (method: string, params?: unknown) => Promise<unknown>
  answer: (id: number | string, result: unknown) => void
  refuse: (id: number | string, message: string) => void
  listeners: Set<Listener>
  /** The user's MCP servers, off for every thread of ours. */
  mcpOff: Record<string, { enabled: false }>
}

let server: Promise<Server> | undefined
let current: Server | undefined
let live: Server | undefined
let active = 0
let idleTimer: NodeJS.Timeout | undefined
let limits: CodexLimits | undefined
let account: { signedIn: boolean; email?: string; plan?: string } | undefined
let signingIn = false
let lastError: string | undefined
/** What each model lists (`codexEffort`) and the window Codex reported for it. */
const efforts = new Map<string, string[]>()
const windows = new Map<string, number>()

export function codexStatus(): CodexStatus {
  const cli = codexCliStatus()
  return {
    installed: !!findCodex(),
    ...(cli?.version ? { version: cli.version } : {}),
    ...(cli ? { cli } : {}),
    running: !!live,
    signedIn: !!account?.signedIn,
    ...(account?.email ? { email: account.email } : {}),
    ...(account?.plan ? { plan: account.plan } : {}),
    ...(limits ? { limits } : {}),
    ...(signingIn ? { signingIn: true } : {}),
    ...(lastError ? { error: lastError } : {})
  }
}

const changed = (): void => emit('codex:status', codexStatus())
onCodexCli(changed)

/** The folder its threads say they run in: empty, so no project's instructions or files come along. */
function emptyFolder(): string {
  const dir = join(app.getPath('userData'), 'codex-plan')
  mkdirSync(dir, { recursive: true })
  return dir
}

function start(): Promise<Server> {
  const exe = findCodex()
  if (!exe) return Promise.reject(new Error('Codex isn’t installed. Install the Codex app (or its CLI) and sign in with your ChatGPT account there.'))
  const args = ['app-server', ...OFF_FEATURES.flatMap((f) => ['-c', `features.${f}=false`]), ...OFF_CONFIG.flatMap((c) => ['-c', c])]
  const run = codexCommand(exe, args)
  const child = spawn(run.file, run.args, { cwd: emptyFolder(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: run.windowsVerbatimArguments })
  let nextId = 1
  const waiting = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>()
  const listeners = new Set<Listener>()
  let tail = ''
  child.stderr?.on('data', (c: Buffer) => {
    tail = (tail + c.toString('utf8')).slice(-2000)
  })
  const send = (o: unknown): void => {
    if (child.stdin?.writable) child.stdin.write(JSON.stringify(o) + '\n')
  }
  const srv: Server = {
    child,
    exe,
    listeners,
    mcpOff: {},
    call: (method, params) =>
      new Promise((res, rej) => {
        const id = nextId++
        const timer = setTimeout(() => {
          waiting.delete(id)
          rej(new Error(`Codex didn’t answer ${method}`))
        }, CALL_MS)
        waiting.set(id, { res, rej, timer })
        send({ id, method, params })
      }),
    answer: (id, result) => send({ id, result }),
    refuse: (id, message) => send({ id, error: { code: -32601, message } })
  }
  const gone = (why: string): void => {
    for (const w of waiting.values()) {
      clearTimeout(w.timer)
      w.rej(new Error(why))
    }
    waiting.clear()
    for (const l of [...listeners]) l({ method: 'stitch/gone', params: { why } })
    listeners.clear()
    // (One replaced by a newer Codex ends after its successor has started: that one stays.)
    if (current === srv) {
      current = undefined
      live = undefined
      server = undefined
    }
    changed()
  }
  child.on('error', (err) => gone(`Couldn’t run Codex: ${err.message}`))
  child.on('exit', (code) => {
    // The log line that says why, without anything that could name the account.
    const last = tail.split(/\r?\n/).filter(Boolean).at(-1)?.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\w.+-]+@[\w.-]+/g, '<email>').slice(0, 200)
    gone(`Codex stopped${code ? ` (code ${code})` : ''}${last && code ? ` — ${last}` : ''}`)
  })
  createInterface({ input: child.stdout! }).on('line', (line) => {
    let m: Msg
    try {
      m = JSON.parse(line) as Msg
    } catch {
      return
    }
    if (m.id !== undefined && !m.method) {
      const w = waiting.get(m.id as number)
      if (!w) return
      waiting.delete(m.id as number)
      clearTimeout(w.timer)
      if (m.error) w.rej(new Error(m.error.message ?? 'Codex refused the request'))
      else w.res(m.result)
      return
    }
    if (m.method === 'account/rateLimits/updated') takeLimits((m.params as { rateLimits?: unknown }).rateLimits)
    else if (m.method === 'account/updated') void readAccount(srv).catch(() => {})
    else if (m.method === 'account/login/completed') {
      signingIn = false
      const p = m.params as { success?: boolean; error?: string | null }
      lastError = p.success ? undefined : (p.error ?? 'The sign-in didn’t finish')
      void readAccount(srv)
        .then(() => readLimits(srv))
        .catch(() => {})
        .finally(changed)
    }
    // A request from Codex: a thread's listener takes its tools; nothing else is Stitch's to grant.
    if (m.id !== undefined && ![...listeners].some((l) => l.claims?.(m))) srv.refuse(m.id, `Stitch doesn't allow ${m.method}`)
    for (const l of [...listeners]) l(m)
  })
  current = srv
  const up = (async (): Promise<Server> => {
    await srv.call('initialize', { clientInfo: { name: 'stitch', title: 'Stitch', version: app.getVersion?.() ?? '0' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized', params: {} })
    // Only the names: the rest of the config (their env values) is dropped right here.
    const cfg = (await srv.call('config/read', { includeLayers: false }).catch(() => undefined)) as { config?: { model?: string | null; mcp_servers?: Record<string, unknown> } } | undefined
    for (const name of Object.keys(cfg?.config?.mcp_servers ?? {})) srv.mcpOff[name] = { enabled: false }
    if (cfg?.config?.model) srv.configModel = cfg.config.model
    await readAccount(srv).catch(() => {})
    await readLimits(srv).catch(() => {})
    live = srv
    lastError = undefined
    changed()
    return srv
  })()
  up.catch((err: unknown) => {
    lastError = err instanceof Error ? err.message : String(err)
    child.kill()
  })
  return up
}

async function ready(): Promise<Server> {
  await chooseCodex().catch(() => undefined)
  // A newer Codex is here (an update, the Codex app updating itself): the next request runs on it.
  if (current && active === 0 && findCodex() && current.exe !== findCodex()) shutdownCodex()
  if (!server) {
    const p = start()
    server = p
    // Not installed yet, or it failed to start: the next request tries again.
    p.catch(() => {
      if (server === p) server = undefined
    })
  }
  return server
}

function takeLimits(raw: unknown): void {
  const next = limitsOf(raw)
  if (!next || !next.windows.length) return
  limits = { ...next, plan: next.plan ?? account?.plan }
  changed()
}

async function readLimits(s: Server): Promise<void> {
  const r = (await s.call('account/rateLimits/read')) as { rateLimits?: unknown }
  takeLimits(r.rateLimits)
}

async function readAccount(s: Server): Promise<void> {
  const r = (await s.call('account/read', { refreshToken: false })) as { account?: { type?: string; email?: string; planType?: string } | null; requiresOpenaiAuth?: boolean }
  const a = r.account
  account = { signedIn: !!a, ...(a?.email ? { email: a.email } : {}), ...(planName(a?.planType) ? { plan: planName(a?.planType) } : {}) }
  changed()
}

/** Nothing has used it for a while: it stops (the next request starts it again in a moment). */
function touch(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (active === 0) shutdownCodex()
    else touch()
  }, IDLE_MS)
  idleTimer.unref()
}

export function shutdownCodex(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = undefined
  const pid = current?.child.pid
  // Behind an npm shim Codex is cmd.exe's child: the whole tree goes.
  if (pid && process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
  else current?.child.kill()
  current = undefined
  live = undefined
  server = undefined
}

/** Status as Codex says it now (Connectors asks when it shows; it starts Codex for the answer). */
export async function refreshCodex(): Promise<CodexStatus> {
  await chooseCodex().catch(() => undefined)
  if (!findCodex()) return codexStatus()
  try {
    const s = await ready()
    touch()
    await readAccount(s)
    if (account?.signedIn) await readLimits(s)
    lastError = undefined
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
  }
  changed()
  return codexStatus()
}

/** The user's sign-in, in their browser: Codex hosts the callback and keeps what comes back. */
export async function signInCodex(): Promise<CodexStatus> {
  const s = await ready()
  touch()
  const r = (await s.call('account/login/start', { type: 'chatgpt' })) as { authUrl?: string }
  if (!r.authUrl || !/^https:\/\//.test(r.authUrl)) throw new Error('Codex didn’t give a sign-in address')
  signingIn = true
  lastError = undefined
  changed()
  await shell.openExternal(r.authUrl)
  return codexStatus()
}

/** Every model this plan has, also the ones Codex's own picker hides (last), and the one the user's Codex config names. */
export async function listCodexModels(): Promise<LlmModelInfo[]> {
  const s = await ready()
  touch()
  if (!account?.signedIn) await readAccount(s).catch(() => {})
  if (!account?.signedIn) throw new Error('Sign in to Codex with your ChatGPT account first.')
  type Listed = { id: string; displayName?: string; description?: string; hidden?: boolean; supportedReasoningEfforts?: { reasoningEffort: string }[]; defaultReasoningEffort?: string; inputModalities?: string[] }
  const data: Listed[] = []
  let cursor: string | null | undefined
  do {
    const r = (await s.call('model/list', { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) })) as { data?: Listed[]; nextCursor?: string | null }
    data.push(...(r.data ?? []))
    cursor = r.nextCursor
  } while (cursor)
  if (s.configModel && !data.some((m) => m.id === s.configModel)) data.push({ id: s.configModel, description: 'The model in your Codex config.' })
  const listed = [...data.filter((m) => !m.hidden), ...data.filter((m) => m.hidden)]
  return listed.map((m) => {
    const list = (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort)
    efforts.set(m.id, list)
    const stops = (['low', 'medium', 'high'] as const).filter((e) => list.includes(e))
    return {
      id: m.id,
      name: m.displayName ?? m.id,
      ...(m.description ? { description: m.description } : {}),
      contextLength: windows.get(m.id) ?? CODEX_CONTEXT,
      vision: !!m.inputModalities?.includes('image'),
      toolUse: true,
      thinks: true,
      reasoning: { options: stops.length ? [...stops] : ['low', 'medium', 'high'], default: 'medium', xhigh: list.includes('max') || list.includes('xhigh') }
    }
  })
}

/** The conversation as a thread takes it: everything before the last message as raw items, that message as the turn's input. */
export function codexTurn(messages: LlmMessage[]): { history: unknown[]; input: unknown[] } {
  const last = messages[messages.length - 1]
  if (last?.role !== 'user') return { history: inputOf(messages), input: [] }
  const input: unknown[] = [{ type: 'text', text: last.content, text_elements: [] }]
  for (const p of last.images ?? []) {
    const { mime, base64 } = imageData(p)
    input.push({ type: 'image', url: `data:${mime};base64,${base64}` })
  }
  return { history: inputOf(messages.slice(0, -1)), input }
}

/** What a failed turn says, in the user's terms. */
function failure(turn: { error?: { message?: string; codexErrorInfo?: unknown } | null }, seen: string | undefined): string {
  const msg = turn.error?.message ?? seen ?? 'Codex couldn’t finish the reply'
  const info = JSON.stringify(turn.error?.codexErrorInfo ?? '')
  if (/usageLimit|usage.?limit|rate.?limit/i.test(`${info} ${msg}`)) {
    const w = limits?.windows.find((x) => x.usedPercent >= 100) ?? limits?.windows.at(-1)
    return `Your ChatGPT plan’s ${w?.label.toLowerCase() ?? ''} limit is used up${w?.resetsAt ? ` until ${new Date(w.resetsAt * 1000).toLocaleString()}` : ''}. ${msg}`.replace(/\s+/g, ' ').trim()
  }
  if (/unauthorized|sign.?in|log.?in|401/i.test(`${info} ${msg}`)) return `Codex needs you to sign in again (Connectors → OpenAI). ${msg}`
  return msg
}

export async function streamCodex(req: LlmRequest, onDelta: (t: string) => void, signal: AbortSignal, onReasoning?: (t: string) => void): Promise<LlmResult> {
  const s = await ready()
  active++
  touch()
  try {
    return await oneTurn(s, req, onDelta, signal, onReasoning, !!req.jsonSchema)
  } finally {
    active--
    touch()
  }
}

async function oneTurn(s: Server, req: LlmRequest, onDelta: (t: string) => void, signal: AbortSignal, onReasoning: ((t: string) => void) | undefined, shaped: boolean): Promise<LlmResult> {
  if (account && !account.signedIn) await readAccount(s).catch(() => {})
  if (account && !account.signedIn) throw new Error('Sign in to Codex with your ChatGPT account first (Connectors → OpenAI).')
  if (signal.aborted) throw new Error('Stopped')
  // Names Codex refuses (a harness's `mcp__stitch__x`) go by another name there, and come back as they were.
  const names = codexToolNames((req.tools ?? []).map((t) => t.name))
  const rename = (t: string): string => renameToolMentions(t, names.to)
  const { history, input } = codexTurn(req.messages.map((m) => ({ ...m, content: rename(m.content), ...(m.toolCalls ? { toolCalls: m.toolCalls.map((c) => ({ ...c, name: names.to.get(c.name) ?? codexToolName(c.name) })) } : {}) })))
  const seen = new Set<string>()
  const dynamicTools = req.tools
    ?.filter((t) => !seen.has(t.name) && !!seen.add(t.name))
    .map((t) => ({ type: 'function', name: names.to.get(t.name) as string, description: rename(t.description ?? ''), inputSchema: codexToolSchema(t.parameters) }))
  const started = (await s.call('thread/start', {
    ephemeral: true,
    baseInstructions: rename(req.system || PLAIN_INSTRUCTIONS),
    model: req.model,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    cwd: emptyFolder(),
    serviceName: 'stitch',
    multiAgentMode: 'none',
    ...(dynamicTools?.length ? { dynamicTools } : {}),
    ...(Object.keys(s.mcpOff).length ? { config: { mcp_servers: s.mcpOff } } : {})
  })) as { thread: { id: string } }
  const threadId = started.thread.id

  let text = ''
  let stopped = false
  let cut = false
  let reasoningSeen = false
  let usage: LlmUsage | undefined
  let turnId: string | undefined
  let lastWarning: string | undefined
  const calls: LlmToolCall[] = []
  const held: (number | string)[] = []
  let interrupting = false
  // Replies can't be capped at the source through Codex: its text is stopped where the cap would have.
  const capChars = req.maxTokens ? req.maxTokens * 5 : undefined

  const interrupt = (): void => {
    if (interrupting || !turnId) return
    interrupting = true
    void s
      .call('turn/interrupt', { threadId, turnId })
      .catch(() => {})
      .finally(() => {
        // Codex holds the turn open for a tool's answer: let go of what's still waiting.
        for (const id of held.splice(0)) s.answer(id, { contentItems: [{ type: 'inputText', text: 'Handled by the app.' }], success: false })
      })
  }

  const take = (t: string): void => {
    if (stopped || !t) return
    const next = text + t
    const at = req.stop?.length ? stopAt(next, req.stop) : -1
    if (at >= 0) {
      const keep = next.slice(text.length, at)
      text = next.slice(0, at)
      if (keep) onDelta(keep)
      stopped = true
      interrupt()
      return
    }
    text = next
    onDelta(t)
    if (capChars && text.length >= capChars) {
      stopped = true
      cut = true
      interrupt()
    }
  }

  let listener: Listener | undefined
  const finished = new Promise<{ status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null }>((resolve, reject) => {
    const heard: Listener = (m) => {
      const p = (m.params ?? {}) as Record<string, unknown>
      if (m.method === 'stitch/gone') return reject(new Error(String(p.why)))
      if (p.threadId !== threadId) return
      switch (m.method) {
        case 'turn/started':
          turnId = (p.turn as { id?: string } | undefined)?.id ?? turnId
          break
        case 'item/agentMessage/delta':
          take(String(p.delta ?? ''))
          break
        case 'item/reasoning/summaryTextDelta':
          if (p.delta) {
            onReasoning?.(String(p.delta))
            reasoningSeen = true
          }
          break
        case 'item/reasoning/summaryPartAdded':
          if (reasoningSeen) onReasoning?.('\n\n')
          break
        case 'thread/tokenUsage/updated': {
          const u = p.tokenUsage as { last?: { inputTokens?: number; outputTokens?: number; reasoningOutputTokens?: number; cachedInputTokens?: number }; modelContextWindow?: number | null } | undefined
          if (u?.last) usage = { input: u.last.inputTokens ?? 0, output: u.last.outputTokens ?? 0, ...(u.last.reasoningOutputTokens ? { reasoning: u.last.reasoningOutputTokens } : {}), ...(u.last.cachedInputTokens ? { cached: u.last.cachedInputTokens } : {}), reported: true }
          if (u?.modelContextWindow) windows.set(req.model, u.modelContextWindow)
          break
        }
        case 'error': {
          const e = p as { error?: { message?: string }; willRetry?: boolean }
          if (!e.willRetry && e.error?.message) lastWarning = e.error.message
          break
        }
        case 'turn/completed':
          resolve((p.turn ?? {}) as { status?: string })
          break
      }
    }
    // A tool of ours: taken back to Stitch's loop. Any other request of this thread is refused by the server's line reader.
    heard.claims = (m) => {
      const p = (m.params ?? {}) as { threadId?: string; turnId?: string; callId?: string; tool?: string; arguments?: unknown }
      if (m.method !== 'item/tool/call' || p.threadId !== threadId) return false
      turnId = p.turnId ?? turnId
      const original = names.back.get(String(p.tool))
      if (!original) return false
      calls.push({ id: p.callId ?? `call_${calls.length}`, name: original, args: (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Record<string, unknown> })
      held.push(m.id as number | string)
      setTimeout(interrupt, CALLS_SETTLE_MS)
      return true
    }
    listener = heard
    s.listeners.add(heard)
  })
  // (A step that throws before the turn ends leaves this one unheard.)
  finished.catch(() => {})
  const onAbort = (): void => interrupt()
  signal.addEventListener('abort', onAbort)
  try {
    if (history.length) await s.call('thread/inject_items', { threadId, items: history })
    const effort = codexEffort(req.effort, efforts.get(req.model))
    const begun = (await s.call('turn/start', { threadId, input, ...(effort ? { effort } : {}), summary: 'auto', ...(shaped && req.jsonSchema ? { outputSchema: req.jsonSchema } : {}) })) as { turn?: { id?: string } }
    turnId = begun.turn?.id ?? turnId
    if (signal.aborted || stopped) interrupt()
    const turn = await finished
    if (signal.aborted) throw new Error('Stopped')
    if (turn.status === 'failed') {
      const why = failure(turn, lastWarning)
      // A shape the API won't take (it's strict about schemas): once more without, the reply is read leniently anyway.
      if (shaped && /schema|response_format|text\.format/i.test(why)) return await oneTurn(s, req, onDelta, signal, onReasoning, false)
      lastError = why
      changed()
      throw new Error(why)
    }
    if (lastError) {
      lastError = undefined
      changed()
    }
    return {
      text,
      toolCalls: calls.length ? calls : undefined,
      stopReason: calls.length ? 'tool_calls' : cut ? 'length' : 'stop',
      usage,
      ...(limits ? { rateLimits: { plan: limits } } : {}),
      ...(cut ? { cutOff: 'length' as const } : {})
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (listener) s.listeners.delete(listener)
    void s.call('thread/unsubscribe', { threadId }).catch(() => {})
  }
}
