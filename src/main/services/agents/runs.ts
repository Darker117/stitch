// Harness turns: a chat run by a harness agent sends each user message to its ACP session and main writes the
// reply into the chat doc as it comes — text and thinking (live on `agents:live`, committed about once a second),
// tool calls (the harness's own shell/file/web tools with their output and diffs; Stitch's app tools through MCP as
// ordinary app tool cards with their renders), the plan, permission prompts (asked in the chat or allowed on their
// own, per agent). A chat's first turn in a session carries the agent's instructions and, when the chat already had
// messages (another agent, voice turns run elsewhere, a restarted session), the conversation so far; later turns
// carry Stitch's notes posted since (a background workflow run or subagent batch finished).
// DeepSeek Harness sends each message whole once its model step ends; when the step runs on a Stitch model the
// model bridge's own stream is shown (and spoken) as it comes, and the harness's message replaces it at the end.
// On Ultra / Ultracode (the effort slider's top stop) every prompt also carries the user's opt-in to multi-agent
// workflows (`@shared/workflows ultraTurnNote`): dsh runs them with its own `workflow` tool, the others with Stitch's.
import { nanoid } from 'nanoid'
import { approvalModeOf, autoApproves, harnessRequestRisk } from '@shared/approvals'
import type { AgentDef, AgentLiveEvent, AgentPermissionRequest, AgentSendRequest, AgentToolKind, ChatAgent, HarnessId, HarnessToolInfo } from '@shared/agents'
import type { Chat, ChatMessage, ChatToolCall, ID } from '@shared/types'
import { QUIET } from '@shared/mind/silence'
import { memoryBlock } from '@shared/user-memory'
import { nearestHarnessValue, type ThinkingEffort } from '@shared/llm-params'
import { isUltra, ultraKindOf, ultraTurnNote } from '@shared/workflows'
import { emit } from '../../ipc'
import { db } from '../../store'
import { getSettings } from '../../settings'
import { llamaMayServe } from '../llama'
import { AcpError, type AcpContent, type AcpPermissionOutcome, type AcpPermissionRequest, type AcpToolCall, type AcpUpdate } from './acp'
import { dshCompactRatio, presetFor, withPreset } from './dsh'
import { Harness, scratchDir, type SessionInfo } from './harness'
import { agentsDebug, dropMcpSession, mcpMissesWorkflow, mcpRelisting, mcpSession, setTurnHooks, updateMcpSession } from './mcp'
import { bridgeModelId, bridgeReplyCap, onBridgeStream } from './model-bridge'
import { onRelayResult } from './relay'
import { workspacePath } from './workspaces'
import { isSelf, mindSaid, mindTurn } from '../mind'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const SAVE_EVERY = 1000
const LIVE_EVERY = 60
const OUTPUT_MAX = 6000
const CONTEXT_MAX = 14_000
const NOTES_MAX = 8000
const STITCH_TOOL = /^mcp__stitch__([a-z0-9_]+)$/i

/**
 * A Stitch app tool in a harness's own words: dsh / Codex name MCP tools `mcp__stitch__x`; others report
 * `stitch.x`, `stitch/x`, `stitch__x`, "x (stitch MCP Server)", or the server and tool in the call's input.
 */
function stitchToolOf(title: string, input: unknown): { name: string; args?: Record<string, unknown> } | undefined {
  const t = title.trim()
  const m = STITCH_TOOL.exec(t) ?? /^(?:tool:\s*)?stitch(?:\.|\/|__|:)([a-z0-9_]+)\b/i.exec(t) ?? /^([a-z0-9_]+)\s*\((?:from\s+)?stitch\b[^)]*\)$/i.exec(t)
  if (m) return { name: m[1] }
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined
  const inner = o && typeof o.tool === 'string' ? STITCH_TOOL.exec(o.tool) : null
  if (inner) return { name: inner[1] }
  if (o && String(o.server ?? o.server_name ?? o.mcp_server ?? '').toLowerCase() === 'stitch' && typeof o.tool === 'string') {
    const a = o.arguments ?? o.args ?? o.input
    return { name: o.tool, args: a && typeof a === 'object' ? (a as Record<string, unknown>) : undefined }
  }
  return undefined
}
/** Tools that run other model steps (subagents, workflows) meanwhile. */
const SUBAGENT_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow', 'send_message', 'ralph'])

// ─── harnesses ───────────────────────────────────────────────────────────────

const harnesses: Record<HarnessId, Harness> = { dsh: new Harness('dsh'), hermes: new Harness('hermes'), codex: new Harness('codex'), gemini: new Harness('gemini') }

export function harness(id: HarnessId): Harness {
  return harnesses[id]
}

export function allHarnesses(): Harness[] {
  return Object.values(harnesses)
}

// ─── turns ───────────────────────────────────────────────────────────────────

interface Turn {
  id: string
  chatId: ID
  agent: AgentDef
  harness: Harness
  sessionId: string
  mcpKey: string
  /** The session's folder (relative paths in tool calls are under it). */
  cwd: string
  voice: boolean
  /** The assistant message being written, and whether a tool call came after its text (the next text starts a new one). */
  msgId?: ID
  afterTool: boolean
  /** The message's text as the harness sent it, and (Stitch models) the bridge's stream of the step being written. */
  text: string
  stream: string
  thought: string
  /** Stitch model the turn runs on (the bridge's id), the bridge request streaming into it, and whether two overlap. */
  bridgeModel?: string
  bridgeReq?: string
  bridgeBusy: boolean
  /** Harness tool calls not yet finished (id → tool name). */
  open: Map<string, string>
  /** What `agents:live` last carried for the message being written. */
  liveText: string
  liveThought: string
  /** Tool call → the message holding it. */
  calls: Map<string, ID>
  /** Stitch tool cards an MCP call was matched to (`cardFor`). */
  matched?: Set<string>
  permissions: Map<string, (outcome: AcpPermissionOutcome) => void>
  canceled: boolean
  /** Ended by a Stop (anywhere) — not a voice cut-in or a spoken turn replacing it: what it started stops too. */
  stopped?: boolean
  done: Promise<void>
  finished: boolean
  stopReason?: string
  error?: string
  saveTimer: NodeJS.Timeout | null
  liveTimer: NodeJS.Timeout | null
  /** When it started and how many tool calls it finished (the chat shows "12 steps · 14 min"). */
  startedAt: number
  steps: number
  /**
   * Work dsh does on its own after a prompt returned — goal rounds, background jobs and helper agents waking it —
   * written into the chat like a turn; it ends after a quiet spell (`QUIET_END`).
   */
  background?: boolean
  quietTimer?: NodeJS.Timeout | null
  resolveDone?: () => void
  /** A turn of its own (its mind acting on a moment of quiet): replies marked `unprompted`, a lone `<quiet>` removed. */
  urge?: boolean
}

const turns = new Map<ID, Turn>()
/**
 * Sessions that started helper agents (subagents, workflows): those can keep calling the same Stitch model in the
 * background after their tool call returned, so these sessions' turns never show the bridge's stream (it could be a
 * helper's) — their whole messages arrive as dsh sends them.
 */
const helperSessions = new Set<string>()
const bySession = new Map<string, Turn>()
/** Chats' sessions we have an MCP key for (so relayed renders attach to the right chat). */
const mcpKeys = new Map<string, string>()
/** Harness session → its chat, for work the harness does on its own between prompts. */
const sessionChats = new Map<string, ID>()
/** A background round ends after this long without updates (and with no tool call or prompt open). */
const QUIET_END = 90_000

function live(ev: AgentLiveEvent): void {
  emit('agents:live', ev)
}

function mutate(chatId: ID, fn: (c: Chat) => Chat): Chat | null {
  const c = db('chats').get(chatId)
  if (!c) return null
  return db('chats').put({ ...fn(c), updatedAt: Date.now() })
}

function mutateMessage(chatId: ID, id: ID, fn: (m: ChatMessage) => ChatMessage): void {
  mutate(chatId, (c) => ({ ...c, messages: c.messages.map((m) => (m.id === id ? fn(m) : m)) }))
}

// ─── prompt ──────────────────────────────────────────────────────────────────

const VOICE_NOTE =
  'This is a live voice call: everything you write is spoken as you write it. Keep replies short and natural (one to three sentences unless asked for more); no markdown, lists, code, emojis or URLs. When you use a tool, first say in a few words what you are doing. Renders keep going after you answer — don’t wait for them unless the next step needs the result. If your last reply ends with "—", the user cut you off there.'

function agentPreamble(agent: AgentDef, cwd: string, workspace: boolean, harnessId: HarnessId = 'dsh'): string {
  // Gemini CLI lists MCP tools by their own names; dsh and Codex as mcp__<server>__<tool>.
  const t = (name: string): string => (harnessId === 'gemini' ? name : `mcp__stitch__${name}`)
  const lines = [
    `You are ${agent.builtin === 'stitch' ? 'Stitch, the agent inside the user’s local AI studio (Stitch)' : `${agent.name}, an agent inside Stitch, the user’s local AI studio`}.`,
    `Besides your own tools, the tools of the “stitch” MCP server (${harnessId === 'gemini' ? 'app_state, app_guide, generate_image…' : 'named mcp__stitch__*'}) operate Stitch for the user — anything a person can do in it: make pictures, clips, music and voices; write and play stories; design characters; edit videos; find things in their library; move around the app; change settings. Call ${t('app_state')} when you need to know what they are looking at, ${t('app_guide')} for how any part works, and ${t('ui_snapshot')} / ${t('ui_act')} for anything on screen no other tool covers.`,
    workspace ? `You work in the workspace folder ${cwd}.` : 'You have no project folder for this chat; if a task needs one, ask, or make one with mcp__stitch__create_workspace.',
    'Tools that change or remove the user’s things ask for confirm: true — only pass it after the user clearly said yes.'
  ]
  if (agent.instructions.trim()) lines.push('', 'Your instructions:', agent.instructions.trim())
  return lines.join('\n')
}

/**
 * The harness's value for a Stitch effort level (its own names: none / minimal / low / medium / high / xhigh / max):
 * the same step, else the nearest it has — Medium on an engine with only off / low / high / max runs at High — never
 * the level it had before.
 */
export function effortValue(e: ThinkingEffort, values: string[]): string | undefined {
  return nearestHarnessValue(e, values)
}

/** Earlier messages of the chat as plain text (context for a fresh session); a compacted chat starts at its summary. */
function transcript(all: ChatMessage[]): string {
  const parts: string[] = []
  const cut = all.map((m) => !!m.compaction).lastIndexOf(true)
  const messages = cut >= 0 ? all.slice(cut + 1) : all
  if (cut >= 0) parts.push(`Summary of the earlier conversation (compacted):\n${all[cut].content.trim()}`)
  for (const m of messages) {
    if (m.role === 'tool') continue
    const calls = m.toolCalls?.map((t) => `[used ${t.harness?.title ?? t.name}]`).join(' ') ?? ''
    const text = [m.content.trim(), calls].filter(Boolean).join(' ')
    // Stitch's notes (a background workflow or subagents finished) are user-role messages, but not the user's words.
    if (text) parts.push(`${m.note ? 'Stitch (a note, not the user)' : m.role === 'user' ? 'User' : 'Assistant'}: ${text}`)
  }
  let out = parts.join('\n')
  if (out.length > CONTEXT_MAX) out = `…${out.slice(-CONTEXT_MAX)}`
  return out
}

/**
 * Stitch's notes posted since the harness last heard from the chat — the notes right before this message (a
 * background workflow run or subagent batch it started finished meanwhile). A resumed session has only its own log,
 * so they come with the next message.
 */
export function unseenNotes(earlier: Pick<ChatMessage, 'content' | 'note'>[]): string {
  const notes: string[] = []
  for (let i = earlier.length - 1; i >= 0 && earlier[i].note; i--) notes.unshift(earlier[i].content.trim())
  const out = notes.filter(Boolean).join('\n\n')
  return out.length > NOTES_MAX ? `${out.slice(0, NOTES_MAX)}\n…` : out
}

/**
 * The prompt's text: Stitch's `<stitch>` block (context), then — on Ultra / Ultracode — the mode note right before
 * the user's words (dsh's own `workflow` tool wants an explicit ask from the user), then their words. Neither block
 * goes into the chat: the user's message there stays as they wrote it.
 */
export function promptText(head: string[], mode: string | undefined, text: string, noted: string): string {
  return [head.length ? `<stitch>\n${head.join('\n').trim()}\n</stitch>\n\n` : '', mode ? `${mode}\n\n` : '', text, noted ? `\n\n${noted}` : ''].join('')
}

/**
 * The note an Ultra / Ultracode turn's prompt carries (undefined below Ultra). Never on DeepSeek Harness's spoken
 * turns: its own `workflow` runs in the foreground (the call returns once the whole script has finished), which a
 * voice reply can't wait for. Stitch's `workflow` (the other harnesses) runs in the background from voice chat.
 */
export function ultraNoteFor(chat: Pick<Chat, 'effort' | 'agent'>, agent: Pick<AgentDef, 'id' | 'workspaceId'>, harnessId: HarnessId, voice = false): string | undefined {
  if (!isUltra(chat.effort) || (voice && harnessId === 'dsh')) return undefined
  // A session in a workspace folder is a code chat, also when the folder is the agent's own default.
  const kind = ultraKindOf({ agent: { agentId: agent.id, workspaceId: chat.agent?.workspaceId } }, agent)
  return ultraTurnNote(kind, harnessId === 'dsh')
}

function promptBlocks(turn: Turn, opts: { fresh: boolean; cwd: string; workspace: boolean; earlier: ChatMessage[]; user: ChatMessage; context?: string; mode?: string; mind?: { core: string; felt: string } | null }): AcpContent[] {
  const head: string[] = []
  // Stitch's mind (docs/MIND.md): who it is leads a fresh session (it changes only when who it is changes); the felt
  // sense comes with every prompt.
  if (opts.mind && opts.fresh) head.push(opts.mind.core, '')
  if (opts.fresh) {
    head.push(agentPreamble(turn.agent, opts.cwd, opts.workspace, turn.harness.id))
    // What it remembers about the user (Settings → Memory), like every other chat.
    const remembered = getSettings().memory?.enabled !== false ? memoryBlock(db('userMemories').list(), getSettings().userName) : ''
    if (remembered) head.push('', remembered)
    const before = transcript(opts.earlier)
    if (before) head.push('', 'The conversation so far (for context):', before)
  } else {
    const notes = unseenNotes(opts.earlier)
    if (notes) head.push('Notes from Stitch since your last reply (not the user’s words):', notes)
  }
  if (opts.context) head.push('', opts.context)
  if (turn.voice) head.push('', VOICE_NOTE)
  if (opts.mind) head.push('', opts.mind.felt)
  const blocks: AcpContent[] = []
  const text = opts.user.content.trim()
  const assets = (opts.user.attachments ?? []).map((id) => db('assets').get(id)).filter((a) => !!a)
  const images = turn.harness.init?.agentCapabilities?.promptCapabilities?.image ? assets.filter((a) => a.kind === 'image') : []
  const noted = assets.map((a) => `[Attached ${a.kind} (Stitch asset id ${a.id})]`).join('\n')
  blocks.push({ type: 'text', text: promptText(head, opts.mode, text, noted) })
  for (const a of images) {
    try {
      const data = readFileSync(a.path).toString('base64')
      const mimeType = /\.png$/i.test(a.path) ? 'image/png' : /\.webp$/i.test(a.path) ? 'image/webp' : 'image/jpeg'
      blocks.push({ type: 'image', data, mimeType })
    } catch {
      /* mentioned by id */
    }
  }
  return blocks
}

// ─── sessions ────────────────────────────────────────────────────────────────

function agentOf(chat: Chat): AgentDef {
  const id = chat.agent?.agentId ?? 'stitch'
  const a = db('agents').get(id) ?? db('agents').get('stitch')
  if (!a) throw new Error('The agent for this chat no longer exists')
  return a
}

/** The option value for a model: the agent's harness model, or a Stitch model through the bridge. */
/** dsh's model values are `["<provider>","<model>"]`. */
function routeOf(value: string): [string, string] | null {
  try {
    const v = JSON.parse(value) as unknown
    return Array.isArray(v) && v.length === 2 ? [String(v[0]), String(v[1])] : null
  } catch {
    return null
  }
}

function wantedModel(h: Harness, agent: AgentDef, chat: Chat, info: SessionInfo): { value: string; bridge?: string } | undefined {
  const opt = info.configOptions.find((o) => o.id === 'model' || o.category === 'model')
  if (!opt) return undefined
  const values = (opt.options ?? []).flatMap((x) => ('group' in x ? x.options.map((y) => y.value) : [x.value]))
  if (agent.model?.kind === 'harness') return values.includes(agent.model.value) ? { value: agent.model.value } : undefined
  // Stitch models reach dsh through the bridge (provider "stitch"); Hermes keeps its own default.
  if (h.id !== 'dsh') return undefined
  const pick = agent.model?.kind === 'stitch' ? agent.model : chat.llm
  if (!pick) return undefined
  const id = bridgeModelId(pick.connectorId, pick.model)
  const value = values.find((v) => {
    const r = routeOf(v)
    return r ? r[0] === 'stitch' && r[1] === id : v === id
  })
  return value ? { value, bridge: id } : undefined
}

async function openSession(h: Harness, chat: Chat, agent: AgentDef, voice: boolean): Promise<{ info: SessionInfo; fresh: boolean; cwd: string; workspace: boolean; mcpKey: string }> {
  const wsId = chat.agent?.workspaceId ?? agent.workspaceId
  const wsPath = workspacePath(wsId)
  const cwd = wsPath ?? scratchDir()
  const prev = chat.agent?.sessionId && chat.agent.harness === h.id ? chat.agent.sessionId : undefined
  const key = mcpKeys.get(chat.id) ?? `${chat.id}.${nanoid(6)}`
  mcpKeys.set(chat.id, key)
  const mcp = await mcpSession(key, { ctx: { source: 'harness', chatId: chat.id, agentId: agent.id, projectId: chat.projectId, voice }, groups: agent.appTools, harness: h.id })
  const servers = [{ type: 'http', name: 'stitch', url: mcp.url, headers: mcp.headers }]
  if (prev) sessionChats.set(prev, chat.id)
  // A harness reads Stitch's tools once per session: one that listed them before this chat went Ultra has no
  // `workflow`. Closed and reopened it lists them again — resumed where the engine can, else a fresh session that
  // starts from the chat so far. (Once: if it doesn't list them again, it isn't reopened every turn.)
  if (prev && h.sessions.has(prev) && mcpMissesWorkflow(key)) {
    if (agentsDebug) console.log('[agents] reopening', prev, 'so it lists Stitch’s workflow tool')
    mcpRelisting(key)
    await h.closeSession(prev)
  }
  if (prev && h.sessions.has(prev)) return { info: h.sessions.get(prev)!, fresh: false, cwd, workspace: !!wsPath, mcpKey: key }
  if (prev) {
    const resumed = await h.resumeSession(prev, cwd, servers)
    if (resumed) return { info: resumed, fresh: false, cwd, workspace: !!wsPath, mcpKey: key }
  }
  // dsh keeps a session's sandbox for good: Full access starts it unsandboxed, the other modes in the workspace.
  const create = (): Promise<SessionInfo> => h.newSession(cwd, servers)
  const info = h.id === 'dsh' ? await withPreset(presetFor(approvalModeOf(chat, agent)), create) : await create()
  sessionChats.set(info.sessionId, chat.id)
  const link: ChatAgent = { agentId: agent.id, workspaceId: chat.agent?.workspaceId, sessionId: info.sessionId, harness: h.id }
  mutate(chat.id, (c) => ({ ...c, agent: link }))
  return { info, fresh: true, cwd, workspace: !!wsPath, mcpKey: key }
}

// ─── sending ─────────────────────────────────────────────────────────────────

/**
 * Turns still starting (the harness launching, the session opening, its options being set) — not in `turns` yet, so
 * Stop or deleting the chat marks them here and they end before their prompt is sent.
 */
const starting = new Map<ID, { canceled: boolean }>()

/** What a send that was stopped (or whose chat went away) before it started throws. */
export const STOPPED_BEFORE_START = 'Stopped before it started.'

export async function sendTurn(req: AgentSendRequest): Promise<{ turn: string }> {
  const running = turns.get(req.chatId)
  // A turn of its own never steps on anything going on in the chat.
  if (req.urge && ((running && !running.finished) || starting.has(req.chatId))) throw new Error('The agent is busy in this chat')
  if (running && !running.finished) {
    // A spoken turn replaces the reply in progress; typed chats wait for the stop button.
    if (!req.voice) throw new Error(running.background ? 'The agent is still working on its own (a goal, a job or a helper) — stop it first, or wait' : 'The agent is still working on the last message')
    cancelTurn(req.chatId, undefined, true)
    await running.done.catch(() => {})
  }
  const before = starting.get(req.chatId)
  if (before) {
    if (!req.voice) throw new Error('The agent is still getting ready for the last message')
    before.canceled = true
  }
  const start = { canceled: false }
  starting.set(req.chatId, start)
  try {
    return await startTurn(req, start)
  } finally {
    if (starting.get(req.chatId) === start) starting.delete(req.chatId)
  }
}

async function startTurn(req: AgentSendRequest, start: { canceled: boolean }): Promise<{ turn: string }> {
  // Stopped (or the chat deleted) while it got ready: it ends here, before anything is sent.
  const check = (): void => {
    if (start.canceled || !db('chats').get(req.chatId)) throw new Error(STOPPED_BEFORE_START)
  }
  let chat = db('chats').get(req.chatId)
  if (!chat) throw new Error('This chat no longer exists')

  // The user's message: added here for voice chat (main owns the chat during harness turns), else already there.
  let userId = req.messageId
  if (req.text !== undefined) {
    const text = req.text.trim()
    const id = req.replaces ?? req.messageId ?? nanoid(10)
    userId = id
    chat = mutate(req.chatId, (c) => {
      if (req.replaces && c.messages.some((m) => m.id === req.replaces)) {
        const at = c.messages.findIndex((m) => m.id === req.replaces)
        // The reply to the first part goes (tool calls stay: what they started is running).
        const after = c.messages.slice(at + 1).filter((m) => !(m.role === 'assistant' && m.voice && !m.toolCalls?.length))
        return { ...c, messages: [...c.messages.slice(0, at), { ...c.messages[at], content: text }, ...after], title: at === 0 ? text.slice(0, 60) : c.title }
      }
      const msg: ChatMessage = { id, role: 'user', content: text, createdAt: Date.now(), ...(req.voice ? { voice: {} } : {}), ...(req.attachments?.length ? { attachments: req.attachments } : {}) }
      return { ...c, messages: [...c.messages, msg], title: c.messages.length ? c.title : text.slice(0, 60) }
    })
    if (!chat) throw new Error('This chat no longer exists')
  }
  // A turn of its own answers no message: its inner note stands in for one.
  const user: ChatMessage | undefined = req.urge ? { id: `urge_${nanoid(6)}`, role: 'user', content: req.urge, createdAt: Date.now() } : [...chat.messages].reverse().find((m) => m.role === 'user' && (!userId || m.id === userId))
  if (!user) throw new Error('There is no message to answer')

  const agent = agentOf(chat)
  if (agent.engine === 'stitch') throw new Error(`${agent.name} runs on Stitch’s own engine`)
  const h = harness(agent.engine)
  // New Stitch models since launch: restart DeepSeek Harness first (when nothing else runs) so it has them.
  if (h.stale() && ![...turns.values()].some((t) => !t.finished && t.harness === h)) h.stop()
  await h.ensure()
  check()
  const session = await openSession(h, chat, agent, !!req.voice)
  check()
  const turnId = nanoid(10)
  const turn: Turn = {
    id: turnId,
    chatId: chat.id,
    agent,
    harness: h,
    sessionId: session.info.sessionId,
    mcpKey: session.mcpKey,
    cwd: session.cwd,
    voice: !!req.voice,
    afterTool: false,
    text: '',
    stream: '',
    thought: '',
    bridgeBusy: false,
    open: new Map(),
    liveText: '',
    liveThought: '',
    calls: new Map(),
    permissions: new Map(),
    canceled: false,
    finished: false,
    done: Promise.resolve(),
    saveTimer: null,
    liveTimer: null,
    startedAt: Date.now(),
    steps: 0
  }
  updateMcpSession(session.mcpKey, { sessionId: turn.sessionId, voice: turn.voice })

  // Model / effort for this turn.
  try {
    const model = wantedModel(h, agent, chat, session.info)
    const cur = session.info.configOptions.find((o) => o.id === 'model' || o.category === 'model')
    if (model && cur && cur.currentValue !== model.value) await h.setOption(turn.sessionId, cur.id, model.value)
    // The step runs on the model now current (a harness model the agent chose, or the Stitch one we set).
    const now = h.sessions.get(turn.sessionId)?.configOptions.find((o) => o.id === 'model' || o.category === 'model')?.currentValue
    const route = now ? routeOf(now) : null
    turn.bridgeModel = route?.[0] === 'stitch' ? route[1] : model?.bridge
    // Hermes and Gemini CLI list their models on the session, not as an option: they pick them with their own call.
    if (!cur && agent.model?.kind === 'harness') await h.setModel(turn.sessionId, agent.model.value).catch(() => {})
    // The chat's approval mode as the engine's own mode (Codex: read-only / auto / full access; Gemini: default / yolo).
    await applyMode(h, turn.sessionId, approvalModeOf(chat, agent)).catch((err) => console.warn('[agents] mode', err))
    const effort = session.info.configOptions.find((o) => o.id === 'reasoning_effort' || o.category === 'thought_level')
    const values = (effort?.options ?? []).map((x) => ('value' in x ? x.value : '')).filter(Boolean)
    // The chat's effort pill (its nearest value; Ultra thinks at Max — `modelLevel`), else spoken replies: the least
    // thinking the model allows; else the agent's.
    const wantEffort = chat.effort ? effortValue(chat.effort, values) : turn.voice ? values.find((v) => /^(none|off|minimal|low)$/i.test(v)) : agent.reasoning
    if (effort && wantEffort && effort.currentValue !== wantEffort) await h.setOption(turn.sessionId, effort.id, wantEffort)
  } catch (err) {
    console.warn('[agents] model option', err)
  }

  check()
  if (req.urge) turn.urge = true
  const earlier = req.urge ? chat.messages : chat.messages.slice(0, chat.messages.findIndex((m) => m.id === user.id))
  const mode = ultraNoteFor(chat, agent, h.id, turn.voice)
  // (Micro-turn voice chat: the request their words add up to, spoken over several messages already in the chat.)
  const asked = req.prompt?.trim() ? { ...user, content: req.prompt.trim() } : user
  // Stitch itself hears their words and answers with its felt sense (other agents and helpers have no mind).
  const mind = isSelf(agent.id) ? (req.urge ? mindTurn(undefined, turn.voice ? 'voice' : 'typed', chat.id) : mindTurn(asked.content, turn.voice ? 'voice' : 'typed', chat.id)) : null
  const prompt = promptBlocks(turn, { fresh: session.fresh, cwd: session.cwd, workspace: session.workspace, earlier, user: asked, context: req.context, mode, mind })
  turns.set(chat.id, turn)
  bySession.set(turn.sessionId, turn)
  progress(turn)
  const conn = await h.ensure()
  turn.done = conn
    .request<{ stopReason?: string }>('session/prompt', { sessionId: turn.sessionId, prompt })
    .then((r) => finish(turn, r?.stopReason ?? 'end_turn'))
    .catch((err: unknown) => finish(turn, turn.canceled ? 'cancelled' : 'error', err instanceof Error ? err.message : String(err)))
  return { turn: turnId }
}

/**
 * The mode a chat's approval setting means for engines with modes of their own: full → the one that asks for nothing
 * (full access / yolo / bypass); ask and auto → the one that asks before risky steps (Stitch answers those by the
 * chat's mode). dsh's sandbox preset is set per session instead (`withPreset`); Hermes keeps its own.
 */
async function applyMode(h: Harness, sessionId: string, mode: ReturnType<typeof approvalModeOf>): Promise<void> {
  if (h.id !== 'codex' && h.id !== 'gemini') return
  const s = h.sessions.get(sessionId)
  const opt = s?.configOptions.find((o) => o.category === 'mode' || o.id === 'mode')
  const choices = opt
    ? (opt.options ?? []).flatMap((x) => ('group' in x ? x.options : [x])).map((x) => ({ id: x.value, name: x.name ?? x.value }))
    : (s?.modes?.available ?? []).map((x) => ({ id: x.id, name: x.name ?? x.id }))
  if (!choices.length) return
  const text = (c: { id: string; name: string }): string => `${c.id} ${c.name}`.toLowerCase()
  const want =
    mode === 'full'
      ? choices.find((c) => /full|yolo|bypass|danger|never ask|no approval/.test(text(c)))
      : (choices.find((c) => /^(auto|agent)\b|on.?request|ask|default/.test(text(c)) && !/read.?only|plan|full|yolo/.test(text(c))) ?? choices.find((c) => !/read.?only|plan|full|yolo|bypass/.test(text(c))))
  if (!want) return
  const current = opt ? opt.currentValue : s?.modes?.current
  if (current === want.id) return
  if (opt) await h.setOption(sessionId, opt.id, want.id)
  else await h.setMode(sessionId, want.id)
}

function finish(turn: Turn, stopReason: string, error?: string): void {
  if (turn.finished) return
  flushLive(turn)
  turn.finished = true
  turn.stopReason = stopReason
  if (turn.saveTimer) clearTimeout(turn.saveTimer)
  if (turn.liveTimer) clearTimeout(turn.liveTimer)
  if (turn.quietTimer) clearTimeout(turn.quietTimer)
  turn.resolveDone?.()
  // The turn is over: its progress leaves the chat (a turn still marked there after a restart was cut off) — unless
  // Stitch is closing, when it stays so the next start carries on with it.
  if (!shuttingDown) mutate(turn.chatId, (c) => (c.agent?.run?.turn === turn.id ? { ...c, agent: { ...c.agent, run: undefined } } : c))
  for (const resolve of turn.permissions.values()) resolve({ outcome: { outcome: 'cancelled' } })
  turn.permissions.clear()
  if (!turn.canceled) commitText(turn)
  // A turn of its own that chose to stay quiet leaves nothing behind.
  if (turn.urge) {
    mutate(turn.chatId, (c) => ({ ...c, messages: c.messages.filter((m) => !(m.role === 'assistant' && m.createdAt >= turn.startedAt && QUIET.test(m.content) && !m.toolCalls?.length)) }))
  }
  // What it said this turn goes back to its mind (a turn of its own in the background is its own business).
  if (isSelf(turn.agent.id) && !turn.background) {
    const said = (db('chats').get(turn.chatId)?.messages ?? [])
      .filter((m) => m.role === 'assistant' && m.createdAt >= turn.startedAt && m.content.trim())
      .map((m) => m.content.trim())
      .join('\n')
    if (said) mindSaid(said, turn.voice ? 'voice' : 'typed', turn.chatId)
  }
  // Calls the harness never closed (cancelled mid-way) stop spinning.
  mutate(turn.chatId, (c) => ({
    ...c,
    messages: c.messages
      .map((m) => {
        const open = (t: ChatToolCall): boolean => turn.calls.has(t.id) && (t.status === 'running' || t.status === 'pending')
        if (!m.toolCalls?.some(open)) return m
        const status: ChatToolCall['status'] = turn.canceled ? 'rejected' : 'error'
        return { ...m, toolCalls: m.toolCalls.map((t) => (open(t) ? { ...t, status } : t)) }
      })
      .filter((m) => !(m.id === turn.msgId && m.role === 'assistant' && !m.content && !m.toolCalls?.length && !m.reasoning))
  }))
  // Stopped at its token limit: the turn's last reply says so (and keeps saying so after a reload). The limit is known
  // for Stitch's own models (the bridge's reply cap); 0 = the engine's own model, limit unknown.
  if (stopReason === 'max_tokens' && !turn.canceled) {
    const limit = turn.bridgeModel ? bridgeReplyCap(turn.bridgeModel) : 0
    const ours = new Set([...turn.calls.values(), ...(turn.msgId ? [turn.msgId] : [])])
    mutate(turn.chatId, (c) => {
      const i = c.messages.findLastIndex((m) => m.role === 'assistant' && ours.has(m.id))
      if (i < 0) return c
      const m = c.messages[i]
      const messages = [...c.messages]
      messages[i] = { ...m, cutOff: { limit, reason: 'length', ...(!m.content.trim() && !m.toolCalls?.length ? { whileThinking: true } : {}) } }
      return { ...c, messages }
    })
  }
  if (error && !turn.canceled) {
    turn.error = error
    const text = `⚠ ${error.replace(/^The agent stopped: /, '')}`
    mutate(turn.chatId, (c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'assistant', content: text, createdAt: Date.now() }] }))
    live({ chatId: turn.chatId, turn: turn.id, type: 'error', message: error })
  } else live({ chatId: turn.chatId, turn: turn.id, type: 'done', stopReason })
  bySession.delete(turn.sessionId)
}

// ─── updates ─────────────────────────────────────────────────────────────────

function ensureMessage(turn: Turn): ID {
  if (turn.msgId && !turn.afterTool) return turn.msgId
  flushLive(turn)
  commitText(turn)
  const id = nanoid(10)
  turn.msgId = id
  turn.afterTool = false
  turn.text = ''
  turn.stream = ''
  turn.thought = ''
  turn.liveText = ''
  turn.liveThought = ''
  mutate(turn.chatId, (c) => ({ ...c, messages: [...c.messages, { id, role: 'assistant', content: '', createdAt: Date.now(), ...(turn.voice ? { voice: {} } : {}), ...(turn.urge ? { unprompted: true as const } : {}) }] }))
  live({ chatId: turn.chatId, turn: turn.id, type: 'start', messageId: id })
  return id
}

/** Write the message being streamed into the chat doc now. */
function commitText(turn: Turn): void {
  if (turn.saveTimer) clearTimeout(turn.saveTimer)
  turn.saveTimer = null
  if (!turn.msgId) return
  const text = shown(turn)
  const { thought } = turn
  mutateMessage(turn.chatId, turn.msgId, (m) => ({ ...m, content: text, ...(thought ? { reasoning: thought } : {}) }))
}

/** The message's text so far: what the harness sent, else the bridge's stream of it. */
function shown(turn: Turn): string {
  return turn.text || turn.stream
}

function scheduleSave(turn: Turn): void {
  turn.saveTimer ??= setTimeout(() => commitText(turn), SAVE_EVERY)
  turn.liveTimer ??= setTimeout(() => flushLive(turn), LIVE_EVERY)
}

/** Send what changed of the message being written (before it's left behind, and at the end: voice speaks it). */
function flushLive(turn: Turn): void {
  if (turn.liveTimer) clearTimeout(turn.liveTimer)
  turn.liveTimer = null
  if (!turn.msgId || turn.canceled) return
  if (turn.thought && turn.thought !== turn.liveThought) {
    turn.liveThought = turn.thought
    live({ chatId: turn.chatId, turn: turn.id, type: 'thought', messageId: turn.msgId, text: turn.thought })
  }
  const text = shown(turn)
  if (text !== turn.liveText) {
    turn.liveText = text
    live({ chatId: turn.chatId, turn: turn.id, type: 'text', messageId: turn.msgId, text })
  }
}

const KINDS = new Set<AgentToolKind>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])

/** dsh reports every tool as kind "other" with its raw name as the title: the kind comes from the name. */
const TOOL_KINDS: Record<string, AgentToolKind> = {
  read: 'read',
  read_image: 'read',
  skill: 'read',
  write: 'edit',
  edit: 'edit',
  str_replace_editor: 'edit',
  glob: 'search',
  grep: 'search',
  web_search: 'search',
  pwsh: 'execute',
  bash: 'execute',
  job_output: 'execute',
  job_kill: 'execute',
  job_list: 'execute',
  workflow: 'execute',
  web_fetch: 'fetch',
  todo_write: 'think',
  create_goal: 'think',
  get_goal: 'think',
  update_goal: 'think',
  exit_plan_mode: 'switch_mode'
}

const pickStr = (o: Record<string, unknown>, keys: string[]): string | undefined => {
  for (const k of keys) if (typeof o[k] === 'string') return o[k] as string
  return undefined
}

/** File changes read off a write / edit call's arguments (dsh sends no diff content). */
function diffsOf(name: string, input: unknown): HarnessToolInfo['diffs'] {
  if (!input || typeof input !== 'object') return undefined
  const a = input as Record<string, unknown>
  const path = pickStr(a, ['path', 'file_path', 'filePath', 'file'])
  if (!path) return undefined
  if (name === 'write') {
    const text = pickStr(a, ['content', 'text', 'contents'])
    return text !== undefined ? [{ path, newText: text.slice(0, OUTPUT_MAX) }] : undefined
  }
  if (name === 'edit' || name === 'str_replace_editor') {
    const edits = Array.isArray(a.edits) ? (a.edits as Record<string, unknown>[]) : [a]
    const out = edits
      .map((e) => ({ oldText: pickStr(e, ['old_string', 'oldText', 'old_str', 'old']), newText: pickStr(e, ['new_string', 'newText', 'new_str', 'new']) }))
      .filter((e) => e.newText !== undefined)
      .map((e) => ({ path, oldText: e.oldText?.slice(0, OUTPUT_MAX), newText: e.newText!.slice(0, OUTPUT_MAX) }))
    return out.length ? out : undefined
  }
  return undefined
}

function pathOf(input: unknown): string | undefined {
  return input && typeof input === 'object' ? pickStr(input as Record<string, unknown>, ['path', 'file_path', 'filePath', 'file', 'cwd']) : undefined
}

const clip = (t: string, n = 90): string => {
  const one = t.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

/** A readable title for a harness tool call (dsh reports the bare tool name). */
function titleOf(name: string, input: unknown): string {
  const a = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const path = pathOf(a)
  const str = (keys: string[]): string => pickStr(a, keys) ?? ''
  switch (name) {
    case 'read':
    case 'read_image':
      return path ? `Read ${path}` : 'Read a file'
    case 'write':
      return path ? `Write ${path}` : 'Write a file'
    case 'edit':
    case 'str_replace_editor':
      return path ? `Edit ${path}` : 'Edit a file'
    case 'glob':
      return `Find files ${clip(str(['pattern', 'glob']), 60)}`.trim()
    case 'grep':
      return `Search for “${clip(str(['pattern', 'query', 'regex']), 50)}”${path ? ` in ${path}` : ''}`
    case 'pwsh':
    case 'bash':
      return clip(str(['command', 'cmd', 'script'])) || 'Run a command'
    case 'job_output':
    case 'job_list':
    case 'job_kill':
      return name === 'job_kill' ? 'Stop a background job' : 'Check a background job'
    case 'web_fetch':
      return `Fetch ${clip(str(['url']), 70)}`
    case 'todo_write':
      return 'Update the plan'
    case 'create_goal':
    case 'update_goal':
    case 'get_goal':
      return name === 'get_goal' ? 'Check the goal' : 'Set the goal'
    case 'skill':
      return `Use the ${str(['name', 'skill']) || ''} skill`.replace('  ', ' ')
    case 'subagent':
    case 'subagent_fork':
      return `Hand off: ${clip(str(['description', 'task', 'prompt', 'message']), 70)}`
    case 'send_message':
      return 'Message a helper agent'
    case 'list_agents':
      return 'Check helper agents'
    case 'interrupt_agent':
      return 'Stop a helper agent'
    case 'workflow':
      return 'Run a workflow'
    case 'exit_plan_mode':
      return 'Finish planning'
    default:
      return name.replace(/^mcp__([^_]+)__/, '$1: ').replace(/_/g, ' ')
  }
}

/** dsh's todo list (`todo_write`) is the agent's plan. */
function planOf(name: string, input: unknown): NonNullable<ChatMessage['plan']> | undefined {
  if (name !== 'todo_write' || !input || typeof input !== 'object') return undefined
  const list = (input as { todos?: unknown; items?: unknown }).todos ?? (input as { items?: unknown }).items
  if (!Array.isArray(list)) return undefined
  const status = (v: unknown): 'pending' | 'in_progress' | 'completed' => (v === 'completed' || v === 'done' ? 'completed' : v === 'in_progress' || v === 'active' ? 'in_progress' : 'pending')
  return list
    .map((t) => (typeof t === 'string' ? { content: t, status: 'pending' as const } : { content: String((t as Record<string, unknown>).content ?? (t as Record<string, unknown>).text ?? (t as Record<string, unknown>).title ?? ''), status: status((t as Record<string, unknown>).status), ...(['high', 'medium', 'low'].includes(String((t as Record<string, unknown>).priority)) ? { priority: (t as Record<string, unknown>).priority as 'high' } : {}) }))
    .filter((t) => t.content)
}

function contentText(c: AcpToolCall['content']): string {
  const parts: string[] = []
  for (const x of c ?? []) {
    if (x.type === 'content' && x.content && 'text' in x.content && typeof x.content.text === 'string') parts.push(x.content.text)
  }
  const out = parts.join('\n').trim()
  return out.length > OUTPUT_MAX ? `${out.slice(0, OUTPUT_MAX)}\n…` : out
}

function rawText(v: unknown): string {
  if (v === undefined || v === null) return ''
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1)
  return s.length > OUTPUT_MAX ? `${s.slice(0, OUTPUT_MAX)}\n…` : s
}

function statusOf(s: AcpToolCall['status']): ChatToolCall['status'] | undefined {
  return s === 'completed' ? 'done' : s === 'failed' ? 'error' : s === 'in_progress' ? 'running' : s === 'pending' ? 'pending' : undefined
}

/** A harness tool call → the chat's tool call (Stitch's own tools show as app tool cards). */
function toolCallOf(u: AcpToolCall, prev?: ChatToolCall): ChatToolCall {
  const title = u.title ?? prev?.harness?.tool ?? prev?.name ?? 'Tool'
  const stitch = stitchToolOf(title, u.rawInput)
  let args = (stitch?.args ?? (u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : prev?.args ?? {})) as Record<string, unknown>
  const output = contentText(u.content) || rawText(u.rawOutput) || prev?.harness?.output || prev?.result
  const status = statusOf(u.status) ?? prev?.status ?? 'running'
  if (stitch || prev?.name && !prev.harness) {
    let name = stitch?.name ?? prev!.name
    // A tool reached through the dispatcher (`mcp.ts` stitch_call) shows as the tool it ran.
    if (name === 'stitch_call' && typeof args.tool === 'string') {
      name = args.tool.replace(/^mcp__stitch__/, '')
      args = args.args && typeof args.args === 'object' ? (args.args as Record<string, unknown>) : {}
    }
    return { ...(prev ?? {}), id: u.toolCallId, name, args, status, ...(output ? { result: output } : {}) }
  }
  const raw = title.trim()
  const reported = (u.content ?? []).filter((x) => x.type === 'diff' && x.path).map((x) => ({ path: x.path!, oldText: x.oldText ?? undefined, newText: x.newText ?? '' }))
  const diffs = reported.length ? reported : (diffsOf(raw, u.rawInput) ?? [])
  const where = pathOf(u.rawInput)
  const kind = TOOL_KINDS[raw] ?? (u.kind && u.kind !== 'other' && KINDS.has(u.kind as AgentToolKind) ? (u.kind as AgentToolKind) : (prev?.harness?.kind ?? 'other'))
  const input = u.rawInput ?? prev?.args
  const info: HarnessToolInfo = {
    title: u.title || !prev?.harness ? titleOf(raw, input) : prev.harness.title,
    tool: raw,
    kind,
    ...(output ? { output } : {}),
    ...(diffs.length ? { diffs } : prev?.harness?.diffs ? { diffs: prev.harness.diffs } : {}),
    ...(u.locations?.length ? { locations: u.locations.map((l) => ({ path: l.path, line: l.line ?? undefined })) } : prev?.harness?.locations ? { locations: prev.harness.locations } : where ? { locations: [{ path: where }] } : {})
  }
  return { id: u.toolCallId, name: 'harness', args, status, harness: info, ...(output ? { result: output } : {}), ...(prev?.jobIds ? { jobIds: prev.jobIds } : {}) }
}

function onToolCall(turn: Turn, u: AcpToolCall, first: boolean): void {
  let msgId = turn.calls.get(u.toolCallId)
  if (!msgId) {
    // A call belongs to the message it follows (text then tools = one step).
    msgId = turn.msgId && !turn.afterTool ? turn.msgId : ensureMessage(turn)
    commitText(turn)
    turn.calls.set(u.toolCallId, msgId)
    turn.afterTool = true
  }
  const owner = msgId
  let result: ChatToolCall | undefined
  mutate(turn.chatId, (c) => ({
    ...c,
    messages: c.messages.map((m) => {
      if (m.id !== owner) return m
      const prev = m.toolCalls?.find((t) => t.id === u.toolCallId)
      result = toolCallOf(u, first ? undefined : prev)
      const locs = result.harness?.locations
      if (locs?.some((l) => !isAbsolute(l.path))) result = { ...result, harness: { ...result.harness!, locations: locs.map((l) => ({ ...l, path: isAbsolute(l.path) ? l.path : join(turn.cwd, l.path) })) } }
      return { ...m, toolCalls: prev ? m.toolCalls!.map((t) => (t.id === u.toolCallId ? result! : t)) : [...(m.toolCalls ?? []), result] }
    })
  }))
  // dsh's todo list is the agent's plan.
  const plan = first && result?.harness?.tool ? planOf(result.harness.tool, u.rawInput) : undefined
  if (plan?.length) {
    mutateMessage(turn.chatId, owner, (m) => ({ ...m, plan }))
    live({ chatId: turn.chatId, turn: turn.id, type: 'plan', entries: plan })
  }
  // A finished call also goes in as a tool result, so the chat stays a valid conversation for any engine.
  if (result && (result.status === 'done' || result.status === 'error')) {
    turn.steps++
    progress(turn)
    const content = result.result ?? (result.status === 'error' ? 'failed' : 'done')
    mutate(turn.chatId, (c) =>
      c.messages.some((m) => m.role === 'tool' && m.toolCallId === u.toolCallId)
        ? c
        : { ...c, messages: [...c.messages, { id: nanoid(10), role: 'tool', toolCallId: u.toolCallId, content: content.slice(0, OUTPUT_MAX), createdAt: Date.now(), ...(result?.assets?.length ? { attachments: result.assets } : {}) }] }
    )
  }
}

/** The turn's progress on the chat doc (`ChatAgent.run`): shown in the chat, and how Stitch knows a turn was cut off. */
function progress(turn: Turn): void {
  if (turn.finished) return
  mutate(turn.chatId, (c) => (c.agent ? { ...c, agent: { ...c.agent, run: { turn: turn.id, startedAt: turn.startedAt, steps: turn.steps, ...(c.agent.run?.resumed ? { resumed: c.agent.run.resumed } : {}) } } } : c))
}

function onUpdate(turn: Turn, u: AcpUpdate): void {
  if (turn.canceled || turn.finished) return
  if (turn.background) quiet(turn)
  switch (u.sessionUpdate) {
    case 'agent_message_chunk': {
      const c = (u as { content: AcpContent }).content
      if (c.type !== 'text' || typeof c.text !== 'string') return
      ensureMessage(turn)
      // dsh sends each block whole (it replaces the bridge's stream of it); others may stream deltas.
      turn.text += c.text
      turn.stream = ''
      turn.bridgeReq = undefined
      turn.bridgeBusy = false
      scheduleSave(turn)
      return
    }
    case 'agent_thought_chunk': {
      const c = (u as { content: AcpContent }).content
      if (c.type !== 'text' || typeof c.text !== 'string') return
      ensureMessage(turn)
      turn.thought += c.text
      scheduleSave(turn)
      return
    }
    case 'tool_call':
      flushLive(turn)
      turn.open.set((u as AcpToolCall).toolCallId, String((u as AcpToolCall).title ?? ''))
      if (SUBAGENT_TOOLS.has(String((u as AcpToolCall).title ?? ''))) helperSessions.add(turn.sessionId)
      turn.bridgeReq = undefined
      turn.bridgeBusy = false
      onToolCall(turn, u as AcpToolCall, true)
      return
    case 'tool_call_update': {
      const x = u as AcpToolCall
      if (x.status === 'completed' || x.status === 'failed') turn.open.delete(x.toolCallId)
      onToolCall(turn, x, false)
      return
    }
    case 'plan': {
      const entries = (u as { entries: NonNullable<ChatMessage['plan']> }).entries ?? []
      const id = turn.msgId ?? ensureMessage(turn)
      mutateMessage(turn.chatId, id, (m) => ({ ...m, plan: entries }))
      live({ chatId: turn.chatId, turn: turn.id, type: 'plan', entries })
      return
    }
    case 'usage_update': {
      const x = u as { used?: number; size?: number }
      live({ chatId: turn.chatId, turn: turn.id, type: 'usage', used: x.used, size: x.size })
      // Kept on the chat (the composer's ring after a reload): dsh compacts by itself at the threshold its patch got
      // (`dshCompactRatio`, Settings → Agents).
      if (typeof x.used === 'number') {
        const used = x.used
        mutate(turn.chatId, (c) => ({ ...c, usage: { input: used, output: 0, ...(x.size ? { limit: x.size, ...(dshCompactRatio() ? { autoCompactAt: Math.round(x.size * dshCompactRatio()!) } : {}) } : {}), reported: true, model: turn.bridgeModel, at: Date.now() } }))
      }
      return
    }
    case 'config_option_update': {
      const s = turn.harness.sessions.get(turn.sessionId)
      const opts = (u as { configOptions?: SessionInfo['configOptions'] }).configOptions
      if (s && opts) s.configOptions = opts
      return
    }
  }
}

// ─── permissions ─────────────────────────────────────────────────────────────

async function onPermission(p: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
  const turn = bySession.get(p.sessionId)
  const options = p.options ?? []
  const allow = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always')
  if (!turn || turn.canceled || turn.finished) return { outcome: { outcome: 'cancelled' } }
  // dsh sends only the call's id: its name and arguments came with the tool call.
  const stored = storedCall(turn, p.toolCall?.toolCallId)
  const call: AcpToolCall = { ...(stored ? { title: stored.harness?.title ?? stored.name, rawInput: stored.args, kind: stored.harness?.kind } : {}), ...p.toolCall, toolCallId: p.toolCall?.toolCallId ?? '' }
  const detail = contentText(call.content) || rawText(call.rawInput)
  // The chat's approval mode, read now (switching it mid-turn applies to the next prompt): "Full access" allows
  // everything, "Approve for me" what `harnessRequestRisk` finds routine; the rest is the user's call.
  const mode = approvalModeOf(db('chats').get(turn.chatId) ?? undefined, turn.agent)
  const judged = harnessRequestRisk({ kind: call.kind, title: call.title, detail, rawInput: call.rawInput, locations: call.locations ?? undefined, tool: stored?.harness?.tool ?? stored?.name }, turn.cwd)
  if (allow && autoApproves(mode, judged.risk)) {
    if (agentsDebug) console.log('[agents] permission allowed by', mode, '·', judged.why, '·', call.title)
    return { outcome: { outcome: 'selected', optionId: allow.optionId } }
  }
  const requestId = nanoid(10)
  const request: AgentPermissionRequest = {
    requestId,
    chatId: turn.chatId,
    toolCallId: call.toolCallId || undefined,
    title: call.title ?? 'The agent wants to run a tool',
    kind: KINDS.has(call.kind as AgentToolKind) ? (call.kind as AgentToolKind) : undefined,
    detail: detail || undefined,
    ...(mode === 'auto' ? { reason: `Asked because it ${judged.why}.` } : {}),
    options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }))
  }
  return new Promise<AcpPermissionOutcome>((resolve) => {
    turn.permissions.set(requestId, (outcome) => {
      turn.permissions.delete(requestId)
      live({ chatId: turn.chatId, turn: turn.id, type: 'permission-done', requestId })
      resolve(outcome)
    })
    live({ chatId: turn.chatId, turn: turn.id, type: 'permission', request })
  })
}

function storedCall(turn: Turn, id: string | undefined): ChatToolCall | undefined {
  if (!id) return undefined
  const msgId = turn.calls.get(id)
  return db('chats').get(turn.chatId)?.messages.find((m) => m.id === msgId)?.toolCalls?.find((t) => t.id === id)
}

export function answerPermission(requestId: string, optionId: string | null): void {
  for (const t of turns.values()) {
    const resolve = t.permissions.get(requestId)
    if (resolve) return resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } })
  }
}

// ─── cancel / wait / reset ───────────────────────────────────────────────────

/**
 * End a chat's turn. A Stop (no `heard`, not `quiet`) also ends what the turn set going in Stitch: the workflow runs
 * and subagent batches it started over MCP live in the PC window, which hears `agents:turnCancelled` — wherever Stop
 * was pressed (the phone, another window) or the chat was deleted. A voice cut-in (`heard`), a spoken turn replacing
 * the reply (`quiet`), a reset, quitting or switching the harness off leave them running, as Stitch's own loop does.
 */
export function cancelTurn(chatId: ID, heard?: { messages: { id: ID; text: string }[] }, quiet = false): void {
  // Still starting: it ends before its prompt goes out.
  const pending = starting.get(chatId)
  if (pending) pending.canceled = true
  const turn = turns.get(chatId)
  if (!turn || turn.finished) return
  turn.canceled = true
  if (!heard && !quiet && !turn.stopped) {
    turn.stopped = true
    emit('agents:turnCancelled', { chatId, since: turn.startedAt })
  }
  turn.harness.conn?.notify('session/cancel', { sessionId: turn.sessionId })
  for (const resolve of turn.permissions.values()) resolve({ outcome: { outcome: 'cancelled' } })
  // Work it did on its own has no prompt to end it: it's over now (session/cancel also pauses a goal).
  if (turn.background) {
    finish(turn, 'cancelled')
    return
  }
  if (turn.saveTimer) clearTimeout(turn.saveTimer)
  turn.saveTimer = null
  if (!heard) {
    commitText(turn)
    return
  }
  // Voice: the spoken messages are cut to what was heard; this turn's other unheard text goes.
  const cut = new Map(heard.messages.map((m) => [m.id, m.text]))
  const ours = new Set([...turn.calls.values(), ...(turn.msgId ? [turn.msgId] : [])])
  mutate(chatId, (c) => ({
    ...c,
    messages: c.messages
      .map((m) => {
        if (cut.has(m.id)) {
          const text = cut.get(m.id)!.trim()
          return { ...m, content: text ? `${text} —` : '', voice: { interrupted: true } }
        }
        return ours.has(m.id) && m.id === turn.msgId && !cut.size ? { ...m, content: '' } : m
      })
      .filter((m) => !(m.role === 'assistant' && (ours.has(m.id) || cut.has(m.id)) && !m.content && !m.toolCalls?.length))
  }))
}

export async function waitTurn(chatId: ID, timeoutMs = 50_000): Promise<{ done: boolean; stopReason?: string; text?: string; error?: string }> {
  const turn = turns.get(chatId)
  if (turn && !turn.finished) await Promise.race([turn.done, new Promise((r) => setTimeout(r, Math.min(timeoutMs, 55_000)))])
  const t = turns.get(chatId)
  const chat = db('chats').get(chatId)
  const last = [...(chat?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && m.content.trim())
  if (t && !t.finished) return { done: false, text: last?.content }
  return { done: true, stopReason: t?.stopReason, text: last?.content, error: t?.error }
}

export async function resetChat(chatId: ID): Promise<void> {
  cancelTurn(chatId, undefined, true)
  const chat = db('chats').get(chatId)
  const s = chat?.agent
  if (s?.sessionId && s.harness) await harness(s.harness).closeSession(s.sessionId)
  const key = mcpKeys.get(chatId)
  if (key) dropMcpSession(key)
  mcpKeys.delete(chatId)
  if (chat?.agent) mutate(chatId, (c) => ({ ...c, agent: c.agent ? { agentId: c.agent.agentId, workspaceId: c.agent.workspaceId } : undefined }))
}

let shuttingDown = false

/** Stitch is quitting: turns cut off now keep their progress on the chat and resume after the next start. */
export function markShutdown(): void {
  shuttingDown = true
}

export function stopAllTurns(h?: Harness): void {
  for (const [chatId, t] of turns) if (!h || t.harness === h) cancelTurn(chatId, undefined, true)
}

// ─── work between prompts ────────────────────────────────────────────────────

/**
 * dsh keeps working after a prompt returned — goal rounds (`create_goal`), background jobs and helper agents that wake
 * it — and sends their updates for a session no prompt is open on. They become a background turn of the session's
 * chat, written like any other (running, Stop, permissions by the chat's approval mode, progress), until it's quiet.
 */
function adopt(h: Harness, sessionId: string): Turn | undefined {
  const chatId = sessionChats.get(sessionId)
  const chat = chatId ? db('chats').get(chatId) : null
  if (!chat || chat.agent?.sessionId !== sessionId) return undefined
  const running = turns.get(chat.id)
  if (running && !running.finished) return running.sessionId === sessionId ? running : undefined
  let agent: AgentDef
  try {
    agent = agentOf(chat)
  } catch {
    return undefined
  }
  let resolveDone: () => void = () => {}
  const done = new Promise<void>((r) => (resolveDone = r))
  const turn: Turn = {
    id: `bg-${nanoid(8)}`,
    chatId: chat.id,
    agent,
    harness: h,
    sessionId,
    mcpKey: mcpKeys.get(chat.id) ?? '',
    cwd: h.sessions.get(sessionId)?.cwd ?? workspacePath(chat.agent?.workspaceId) ?? scratchDir(),
    voice: false,
    afterTool: false,
    text: '',
    stream: '',
    thought: '',
    bridgeBusy: false,
    open: new Map(),
    liveText: '',
    liveThought: '',
    calls: new Map(),
    permissions: new Map(),
    canceled: false,
    finished: false,
    done,
    saveTimer: null,
    liveTimer: null,
    startedAt: Date.now(),
    steps: 0,
    background: true,
    quietTimer: null,
    resolveDone
  }
  turns.set(chat.id, turn)
  bySession.set(sessionId, turn)
  progress(turn)
  quiet(turn)
  if (agentsDebug) console.log('[agents] background work in', chat.id)
  return turn
}

/** (Re)arm a background turn's end: quiet for QUIET_END with nothing open. */
function quiet(turn: Turn): void {
  if (turn.quietTimer) clearTimeout(turn.quietTimer)
  turn.quietTimer = setTimeout(() => {
    turn.quietTimer = null
    if (turn.finished) return
    if (turn.open.size || turn.permissions.size) return quiet(turn)
    finish(turn, 'end_turn')
  }, QUIET_END)
}

/**
 * Harness turns Stitch closing (or a crash) cut off — their chat still carries `agent.run` — carry on: the session is
 * resumed (dsh restores its log, plan and goal) and asked to continue. At most twice in a row per chat (a task that
 * keeps crashing Stitch stops), and only when Settings allow it (`agents.resume`, default on).
 */
export async function resumeInterrupted(allowed: boolean): Promise<number> {
  let n = 0
  for (const chat of db('chats').list()) {
    const run = chat.agent?.run
    if (!run || turns.get(chat.id)) continue
    const resumed = (run.resumed ?? 0) + 1
    mutate(chat.id, (c) => (c.agent ? { ...c, agent: { ...c.agent, run: undefined } } : c))
    // Its model would have to load for it: carrying on is the user's call then (`llamaMayServe`).
    const llm = chat.llm ?? getSettings().areaLlm?.chat ?? getSettings().defaultLlm
    const conn = llm ? db('connectors').get(llm.connectorId) : undefined
    const wouldLoad = !!llm && conn?.category === 'llm' && conn.kind === 'llamacpp' && !llamaMayServe(llm.model)
    if (!allowed || resumed > 2 || !chat.agent?.sessionId || wouldLoad) {
      mutate(chat.id, (c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'assistant', content: '⏸ Stitch closed while I was working on this. Say “continue” and I’ll pick up where I left off.', createdAt: Date.now() }] }))
      continue
    }
    try {
      await sendTurn({ chatId: chat.id, text: '↻ Stitch restarted while you were working on this. Pick up where you left off: check what is already done, resume your goal if you had one, then carry on.' })
      mutate(chat.id, (c) => (c.agent?.run ? { ...c, agent: { ...c.agent, run: { ...c.agent.run, resumed } } } : c))
      n++
    } catch (err) {
      console.warn('[agents] couldn’t resume', chat.id, err instanceof Error ? err.message : err)
      mutate(chat.id, (c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'assistant', content: '⏸ Stitch closed while I was working on this, and I couldn’t pick it up again by myself. Say “continue” to carry on.', createdAt: Date.now() }] }))
    }
  }
  return n
}

// ─── wiring ──────────────────────────────────────────────────────────────────

for (const h of Object.values(harnesses)) {
  h.onNotification = (method, params) => {
    if (method !== 'session/update') return
    const sessionId = String(params.sessionId)
    // A loaded session replays its conversation: the chat has it already.
    if (h.loading.has(sessionId)) return
    const turn = bySession.get(sessionId) ?? adopt(h, sessionId)
    if (turn) onUpdate(turn, params.update as AcpUpdate)
  }
  h.onRequest = async (method, params) => {
    if (method === 'session/request_permission') return onPermission(params as unknown as AcpPermissionRequest)
    throw new AcpError(`Method not found: ${method}`, -32601)
  }
  h.onExit = (reason) => {
    for (const t of turns.values()) if (t.harness === h && !t.finished) finish(t, 'error', `${h.status().name} stopped (${reason})`)
  }
}

// Renders an app tool started through MCP: attach them to that chat's latest matching tool card.
onRelayResult((ctx, name, r) => {
  const chatId = ctx.chatId
  // A dsh helper agent's calls have no card in the chat (its renders are in the library / job tray, its steps in the
  // helper's conversation) — never the main agent's card of the same name.
  if (!chatId || ctx.helper || (!r.jobIds?.length && !r.assets?.length)) return
  const turn = turns.get(chatId)
  mutate(chatId, (c) => {
    const msgs = [...c.messages]
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]
      const call = [...(m.toolCalls ?? [])].reverse().find((t) => t.name === name && !t.harness && (!turn || turn.calls.has(t.id)))
      if (!call) continue
      msgs[i] = { ...m, toolCalls: m.toolCalls!.map((t) => (t.id === call.id ? { ...t, jobIds: r.jobIds ?? t.jobIds, assets: r.assets ?? t.assets } : t)) }
      return { ...c, messages: msgs }
    }
    return c
  })
})

/**
 * The chat's card for a Stitch tool call that just reached the MCP server: the harness reports a call over ACP and
 * makes it over MCP — two channels, so either may come first. The turn's newest card of that tool still open and not
 * matched yet (with the same script when both carry one), waited for briefly. Its id becomes the call's own, so the
 * card follows what the call started (a workflow run: `workflowRunId(chatId, callId)`).
 */
async function cardFor(chatId: ID, name: string, args: Record<string, unknown>): Promise<string | undefined> {
  const until = Date.now() + 1500
  for (;;) {
    const turn = turns.get(chatId)
    if (!turn || turn.finished || turn.canceled) return undefined
    const msgs = db('chats').get(chatId)?.messages ?? []
    for (const [callId, msgId] of [...turn.calls].reverse()) {
      if (turn.matched?.has(callId)) continue
      const t = msgs.find((m) => m.id === msgId)?.toolCalls?.find((x) => x.id === callId)
      if (!t || t.harness || t.name !== name || (t.status !== 'running' && t.status !== 'pending')) continue
      if (typeof args.script === 'string' && typeof t.args.script === 'string' && t.args.script !== args.script) continue
      turn.matched ??= new Set()
      turn.matched.add(callId)
      return callId
    }
    if (Date.now() > until) return undefined
    await new Promise((r) => setTimeout(r, 60))
  }
}
setTurnHooks({
  cardFor,
  stopped: (chatId) => !!turns.get(chatId)?.stopped,
  // A run that started while Stop went out (its call was already on its way): the window stops it too.
  restop: (chatId) => {
    const t = turns.get(chatId)
    if (t?.stopped) emit('agents:turnCancelled', { chatId, since: t.startedAt })
  }
})

// A Stitch model's stream through the bridge: shown (and spoken) while dsh is still waiting for the whole step. Only
// when exactly one running turn uses that model and nothing else of it is generating (a background subagent on the
// same route would otherwise mix in) — else the harness's whole message arrives at the end as usual.
onBridgeStream((ev) => {
  if (ev.type === 'start') {
    const cands = [...turns.values()].filter((t) => !t.finished && !t.canceled && t.bridgeModel === ev.model)
    if (cands.length !== 1) return
    const t = cands[0]
    if (t.bridgeReq) {
      t.bridgeReq = undefined
      t.bridgeBusy = true
      return
    }
    // A subagent working on the same model would stream into the parent's reply.
    if (!t.bridgeBusy && !helperSessions.has(t.sessionId) && ![...t.open.values()].some((name) => SUBAGENT_TOOLS.has(name))) t.bridgeReq = ev.requestId
    return
  }
  const t = [...turns.values()].find((x) => x.bridgeReq === ev.requestId)
  if (!t || t.finished || t.canceled) return
  if (ev.type === 'end') {
    t.bridgeReq = undefined
    return
  }
  if (!ev.text) return
  ensureMessage(t)
  t.stream = ev.text
  scheduleSave(t)
})
