// The chat's own agent: the chat's text model with Stitch's app tools (`lib/agent` — everything a person can do in
// the app: pictures, clips, stories, characters, music, voices, settings, moving around, looking at the screen),
// web search and skills. It also runs voice chat's turns (`voice`: short spoken replies; each step's text is handed
// to the caller as it streams). Chats run by a harness agent (DeepSeek Harness / Hermes) go through
// `services/agents` instead (see `runtime.ts`). A chat on Ultra / Ultracode (the effort slider's top stop) also gets
// the `workflow` tool and its guide (`@shared/workflows`): the agent orchestrates helper agents through workflows.
import { memoryBlock, pastChatsBlock } from '@shared/user-memory'
import { nanoid } from 'nanoid'
import { APP_TOOL_GROUPS, type AgentDef, type AppToolGroup } from '@shared/agents'
import { approvalModeOf } from '@shared/approvals'
import { sizeLabel } from '@shared/context'
import { appMap } from '@shared/app-map'
import type { LlmMessage, LlmTool } from '@shared/ipc'
import { recoverToolCalls } from '@shared/tool-text'
import { TAG_GUIDE } from '@shared/audio-tags'
import { isUltra, ultraKindOf, workflowGuide } from '@shared/workflows'
import type { Asset, Chat, ChatMessage, ChatToolCall, ID, LlmConnector, LlmModelInfo } from '@shared/types'
import { invoke, streamLlm, type StreamHandle } from '@/lib/api'
import { areaLlm, type LlmChoice } from '@/lib/llm'
import { runWebTool, WEB_GUIDE, WEB_TOOL_NAMES, WEB_TOOLS, webEnabled } from '@/lib/web'
import { chatSkillsGuide, ensureSkills } from '@/lib/skills'
import { chatSkillLlmTools, chatSkillToolNames, executeSkillCall, skillCallNeedsApproval } from '@/lib/skills-tools'
import { appTool, appToolGuide, appToolSpecs, isAppTool, isGenerativeCall, loadCatalogue, runAppTool, toLlmTool, withApprovalParam } from '@/lib/agent/registry'
import { useAppLocation } from '@/lib/agent/app-nav'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { modelMaxOutput, needsCompaction, promptEstimate, requestEffort, requestTokens, usageAfter } from '@/lib/agent/context'
import { compactMessages, compactSoon, withSummary } from '@/lib/agent/compact'
import { WORKFLOW_TOOL } from '@/lib/agent/tools/workflows'
import { describedNote } from '@/lib/asset-describe'

/** Offers more app tools by area to models that start with the core set. */
export const LOAD_TOOLS = 'load_tools'

// Hosted models read a long tool list without trouble; local ones start with the core tools and load the rest.
const HOSTED = new Set<LlmConnector['kind']>(['openai', 'anthropic', 'openrouter', 'gemini', 'abliteration', 'codex'])

function modelOf(llm: LlmChoice | undefined): { conn?: LlmConnector; model?: LlmModelInfo } {
  if (!llm) return {}
  const conn = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  return { conn, model: conn?.models?.find((m) => m.id === llm.model) }
}

/** The chat's model can look at pictures. */
export function canSee(llm: LlmChoice | undefined): boolean {
  return !!modelOf(llm).model?.vision
}

/**
 * Subagents (`lib/agent/subagents.ts`) run this loop on an in-memory chat with an agent made for them (name,
 * instructions, tool groups): keyed by that chat's id while it runs.
 */
const virtualAgents = new Map<ID, AgentDef>()

export function setVirtualAgent(chatId: ID, agent: AgentDef | null): void {
  if (agent) virtualAgents.set(chatId, agent)
  else virtualAgents.delete(chatId)
}

/** Tools a subagent (or a workflow's agent) never gets: no subagents of subagents, no workflows inside workflows. */
export const PARENT_ONLY_TOOLS = new Set(['spawn_subagents', 'manage_subagents', WORKFLOW_TOOL])

/** The agent a chat runs with (Stitch's own engine only — harness chats never reach this loop). */
function chatAgent(chat: Chat | undefined): AgentDef | undefined {
  if (chat && virtualAgents.has(chat.id)) return virtualAgents.get(chat.id)
  const id = chat?.agent?.agentId
  return id ? db.get('agents', id) : undefined
}

function toolGroups(chat: Chat | undefined): 'all' | 'none' | AppToolGroup[] {
  return chatAgent(chat)?.appTools ?? 'all'
}

/** The chat is on Ultra / Ultracode: its agent orchestrates workflows (never a subagent's or a workflow agent's own chat). */
function ultraOn(chat: Chat | undefined): boolean {
  return !!chat && isUltra(chat.effort) && !virtualAgents.has(chat.id)
}

/** Groups the model loaded earlier in this chat. */
function loadedGroups(chat: Chat | undefined): Set<AppToolGroup> {
  const out = new Set<AppToolGroup>()
  for (const m of chat?.messages ?? []) {
    for (const t of m.toolCalls ?? []) {
      if (t.name !== LOAD_TOOLS || t.status !== 'done') continue
      const g = t.args.groups
      for (const x of Array.isArray(g) ? g : [g]) if (APP_TOOL_GROUPS.some((a) => a.id === x)) out.add(x as AppToolGroup)
    }
  }
  return out
}

/** Every name the chat's own tools use: skill tools never shadow them (`lib/skills-tools.ts` prefixes a clash). */
function reserved(): Set<string> {
  return new Set([...appToolSpecs().map((s) => s.name), ...WEB_TOOLS.map((t) => t.name), LOAD_TOOLS])
}

/** The tools a chat's model is offered this step. */
function chatTools(chat: Chat, llm: LlmChoice, voice: boolean): LlmTool[] {
  const groups = toolGroups(chat)
  const vision = canSee(llm)
  // Spoken chats can't show the approval card: the model asks out loud and passes `approved`.
  const ask = (s: ReturnType<typeof appToolSpecs>[number]): typeof s => (voice && chat.askBeforeGenerating ? withApprovalParam(s) : s)
  // On Ultra the workflow tool is offered directly, whatever the agent's tool areas (the Director, the System Director…).
  const ultra = ultraOn(chat)
  let specs = appToolSpecs({ groups, vision })
  if (ultra && !specs.some((s) => s.name === WORKFLOW_TOOL)) specs.push(...appToolSpecs({ groups: ['agents'], vision }).filter((s) => s.name === WORKFLOW_TOOL))
  specs = specs.filter((s) => !virtualAgents.has(chat.id) || !PARENT_ONLY_TOOLS.has(s.name)).map(ask)
  const tools: LlmTool[] = []
  if (!HOSTED.has(modelOf(llm).conn?.kind ?? 'lmstudio')) {
    // The agent's own areas come loaded (the Director's tools…).
    const loaded = new Set([...loadedGroups(chat), ...(chatAgent(chat)?.focus ?? [])])
    // The core tools (and on Ultra the workflow tool) are always there.
    const always = (s: (typeof specs)[number]): boolean => !!s.core || (ultra && s.name === WORKFLOW_TOOL)
    const rest = APP_TOOL_GROUPS.filter((g) => !loaded.has(g.id) && specs.some((s) => s.group === g.id && !always(s)))
    specs = specs.filter((s) => always(s) || loaded.has(s.group))
    if (rest.length) {
      tools.push({
        name: LOAD_TOOLS,
        description: `Load more Stitch tools by area (they're available from your next step). Areas: ${rest
          .map((g) => `${g.id} — ${g.description.toLowerCase()} (${appToolSpecs({ groups: [g.id], vision }).map((s) => s.name).join(', ')})`)
          .join('; ')}.`,
        parameters: { type: 'object', properties: { groups: { type: 'array', items: { type: 'string', enum: rest.map((g) => g.id) } } }, required: ['groups'] }
      })
    }
  }
  tools.push(...specs.map(toLlmTool))
  if (webEnabled('chat')) tools.push(...WEB_TOOLS)
  tools.push(...chatSkillLlmTools(chat, reserved()))
  return tools
}

// ─── the system prompt ───────────────────────────────────────────────────────

/** How to talk in voice chat (everything the model writes is spoken as it's written). */
export const VOICE_RULES = [
  'You are talking with the user out loud, in real time, like on a phone call. Everything you write is spoken by a voice as soon as you write it.',
  'Keep it natural and short: usually one to three sentences, like a person talking. Longer only when they ask for it (a story, an explanation) — then keep talking in plain spoken sentences.',
  'Never use markdown, lists, headings, code, emojis, URLs or stage directions. Spell out what a voice should say (numbers, symbols) the way a person would.',
  'They can interrupt you. When a reply of yours ends with "—" it was cut off there: they only heard that much. Don’t repeat it; answer what they said next. If they only tell you to stop or wait, just say something very short like "Sure." and let them talk.',
  'When you use a tool, first say in a few words what you’re doing ("Sure, making that now."). Renders keep going after you answer and show up in the chat — don’t wait for them unless the next step needs the result.'
].join('\n')

/** Voice chat on a voice that performs ElevenLabs audio tags: the model directs its own delivery. */
const VOICE_TAG_RULES = `Your voice is an expressive one that performs audio tags — use them to sound alive, like a person on the phone (they're the one exception to "no stage directions"):\n${TAG_GUIDE}`

/**
 * Agent mode in a duplex voice call: a voice talks with the user live (`lib/voice-chat`) and hands their requests to
 * this run, which works in the background. Its replies aren't read out word for word — the voice tells the user what
 * matters — and the user can steer it while it works (their words arrive as new messages between steps).
 */
export const DUPLEX_AGENT_RULES = [
  'The user is on a live voice call. A voice assistant talks with them in real time and passes on what they ask; you do the work in the app with your tools, in the background, while they keep talking.',
  'The call transcript is in the chat as it happens (their words and the voice’s). Act on what they asked for. They may change or add to it while you work — new messages from them between your steps are corrections: follow the latest.',
  'Your replies are not read out as they are: the voice tells them what matters. Keep replies short and plain — what you did, what you made, what you need. No markdown or lists.',
  'If you need something from them (a choice, a yes), ask in one plain line and stop; their answer comes as their next message. Renders keep going after you answer and show up in the chat — don’t wait for them unless the next step needs the result.'
].join('\n')

/** Where the user is right now (app_state: the page and the item open, dialogs, focus, selection, what's running), as a note. */
async function whereNow(chatId: ID): Promise<string | undefined> {
  try {
    const { runAppTool } = await import('@/lib/agent/registry')
    const r = await runAppTool('app_state', {}, { source: 'chat', chatId })
    const text = r.text.length > 2400 ? `${r.text.slice(0, 2400)}…` : r.text
    return `Now (a note from Stitch, not the user — where the user is in the app this moment): ${text}`
  } catch {
    return undefined
  }
}

/** The Canvas Agent's canvas this moment: its nodes, connections and what's selected (`@shared/canvas describeCanvas`). */
async function canvasNow(chatId: ID): Promise<string | undefined> {
  try {
    const { canvasNote } = await import('@/features/canvas/agent/context')
    return await canvasNote(chatId)
  } catch {
    return undefined
  }
}

/** The page the user is on, in words (`app_state`'s description), for the system prompt. */
async function currentPage(): Promise<string> {
  const { path, search } = useAppLocation.getState()
  try {
    const { describePage } = await import('@/lib/agent/tools/app-util')
    return (await describePage(path, search)).page
  } catch {
    return path || '/'
  }
}

/**
 * The chat's system prompt. Nothing in it changes from turn to turn on its own (Ultra's guide carries no live numbers —
 * how many agents run at once is in each run's result), so the model's prompt cache holds.
 */
/** The other conversations lately (for a chat that's just starting). */
function otherChats(chatId: ID): { title: string; updatedAt: number; lastUser?: string; lastReply?: string }[] {
  return db
    .all('chats')
    .filter((c) => c.id !== chatId && !c.id.startsWith('sub_') && c.messages.some((m) => m.role === 'user' && !m.note && m.content.trim()))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3)
    .map((c) => ({
      title: c.title,
      updatedAt: c.updatedAt,
      lastUser: [...c.messages].reverse().find((m) => m.role === 'user' && !m.note && m.content.trim())?.content,
      lastReply: [...c.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim() && !m.content.startsWith('⚠'))?.content
    }))
}

const agoWords = (ms: number): string => {
  const m = ms / 60_000
  return m < 2 ? 'a minute' : m < 60 ? `${Math.round(m)} minutes` : m < 36 * 60 ? `${Math.round(m / 60)} hours` : `${Math.round(m / 1440)} days`
}

export function systemPrompt(chat: Chat, opts: { llm: LlmChoice; voice?: boolean; duplex?: boolean; page?: string; voiceTags?: boolean; mind?: string }): string {
  const settings = useSettings.getState().settings
  const agent = chatAgent(chat)
  const groups = toolGroups(chat)
  const vision = canSee(opts.llm)
  const project = chat.projectId ? db.get('projects', chat.projectId) : undefined
  const characters = db.all('characters').filter((c) => !c.fromStory)
  const roster = characters.length ? characters.slice(0, 30).map((c) => `- ${c.name}${c.locked ? ' (locked)' : ''}: ${c.appearance || c.description}`.slice(0, 200)).join('\n') : '(none yet)'
  const where = opts.page ?? useAppLocation.getState().path
  const guide = appToolGuide({ groups, vision, voice: opts.voice })
  const skills = chatSkillsGuide(chat)
  const ultra = ultraOn(chat) ? workflowGuide({ kind: ultraKindOf(chat, agent), askFirst: chat.askBeforeGenerating, voice: opts.voice }) : ''
  // Stitch's mind on (docs/MIND.md): its core — who it is now, its inner life, the Laws, how it talks — leads.
  const self = agent?.builtin === 'stitch' || !agent
  return [
    self ? (opts.mind ? `${opts.mind}\n\n## What you can do here` : 'You are Stitch, the agent inside the user’s local AI studio.') : `You are ${agent.name}, an agent inside Stitch, the user’s local AI studio.`,
    'You can operate the whole app for them with your tools: make pictures and short videos with sound, compose music, speak lines and make voices, design characters, write and play interactive stories, edit videos, find things in their library, move around the app, change any setting and run its engines. Everything runs on their own GPUs.',
    appMap({ voice: opts.voice, tools: groups === 'all' || (groups !== 'none' && groups.includes('app')) }),
    '',
    'How to work:',
    '- Prefer doing over asking. Ask one short question only when a request is genuinely ambiguous.',
    opts.mind ? '- When you use tools, say briefly what you’re doing; after, what happened, in a line.' : '- Say briefly what you’ll do, then call tools. After they finish, say what happened in a line or two and suggest a next step.',
    '- Keep characters consistent: when a saved character appears, pass their name.',
    '- Tools that change or remove the user’s things answer with what to ask first: ask, and only pass confirm: true after a clear yes.',
    '- Tool results include ids you can reuse in later calls.',
    `- The user is looking at: ${where || '/'} — call app_state for what’s open and what’s running${vision ? ', or look_at_screen to see it' : ''}.`,
    guide,
    webEnabled('chat') ? WEB_GUIDE : '',
    skills,
    opts.duplex ? `\n${DUPLEX_AGENT_RULES}` : opts.voice ? `\n${VOICE_RULES}${opts.voiceTags ? `\n${VOICE_TAG_RULES}` : ''}` : '',
    settings?.userName ? `The user's name is ${settings.userName}.` : '',
    settings?.memory?.enabled !== false ? memoryBlock(db.all('userMemories'), settings?.userName) : '',
    // A chat just starting knows the other recent ones (with the mind on, its felt sense says that instead).
    settings?.memory?.pastChats !== false && !opts.mind && chat.messages.filter((m) => m.role === 'user' && !m.note).length <= 3 ? pastChatsBlock(otherChats(chat.id), Date.now(), agoWords) : '',
    project?.style ? `\nProject style to respect: ${project.style}` : '',
    agent?.instructions?.trim() ? `\nYour instructions:\n${agent.instructions.trim()}` : '',
    ultra ? `\n${ultra}` : '',
    `\nSaved characters:\n${roster}`
  ]
    .filter((l) => l !== '')
    .join('\n')
}

/**
 * About how many tokens a turn of this chat's agent sends (system prompt, tools, the chat so far). A duplex voice call
 * loads its model with room for that from its first moment, so the agent starting mid-call never reloads it.
 */
export async function agentPromptTokens(chat: Chat, llm: LlmChoice): Promise<number> {
  await loadCatalogue()
  await ensureSkills()
  const system = systemPrompt(chat, { llm, voice: true, duplex: true })
  return Math.max(promptEstimate(system, chatTools(chat, llm, true), toLlmMessages(chat.messages, llm.model)), chat.usage ? chat.usage.input + chat.usage.output : 0)
}

/** Tool calls a model wrote as text (`@shared/tool-text`), for this chat's tools. */
export function extractTextToolCalls(text: string): { calls: { name: string; args: Record<string, unknown> }[]; rest: string } {
  return recoverToolCalls(text, new Set([...reserved(), ...chatSkillToolNames(reserved())]))
}

/**
 * Convert stored chat messages to LLM messages. A compacted chat starts at its latest summary; Anthropic thinking
 * blocks go back only to the model that wrote them (`model`).
 */
export function toLlmMessages(all: ChatMessage[], model?: string): LlmMessage[] {
  const out: LlmMessage[] = []
  const cut = all.map((m) => !!m.compaction).lastIndexOf(true)
  const messages = cut >= 0 ? all.slice(cut + 1) : all
  if (cut >= 0) out.push({ role: 'user', content: `[Summary of the earlier conversation — it was compacted]\n${all[cut].content}` })
  // Pictures tool results returned go to the model right after that step's results (tool messages stay together).
  let pictures: string[] = []
  const flush = (): void => {
    if (!pictures.length) return
    out.push({ role: 'user', content: '[Pictures returned by the tool calls above]', images: pictures })
    pictures = []
  }
  // Native calls of the last assistant step still without a result (a reply stopped between two calls): they get one,
  // or the next request fails on providers that check every call is answered.
  let open: string[] = []
  const answerOpen = (): void => {
    for (const id of open) out.push({ role: 'tool', content: '{"ok":false,"error":"Not run — the user stopped the reply."}', toolCallId: id })
    open = []
  }
  for (const m of messages) {
    if (m.role !== 'tool') {
      answerOpen()
      flush()
    }
    // Calls recovered from plain text are replayed as text, because the model
    // (or its server template) has no native tool channel.
    if (m.role === 'tool') {
      if (m.toolCallId?.startsWith('txt_')) out.push({ role: 'user', content: `[Tool result]\n${m.content}` })
      else out.push({ role: 'tool', content: m.content, toolCallId: m.toolCallId })
      open = open.filter((id) => id !== m.toolCallId)
      if (m.images?.length) pictures.push(...m.images)
      continue
    }
    if (m.role === 'assistant') {
      const textCalls = m.toolCalls?.filter((t) => t.id.startsWith('txt_')) ?? []
      if (textCalls.length) {
        const calls = textCalls.map((t) => `<tool_call>${JSON.stringify({ name: t.name, arguments: t.args })}</tool_call>`).join('\n')
        out.push({ role: 'assistant', content: [m.content, calls].filter(Boolean).join('\n') })
      } else {
        out.push({
          role: 'assistant',
          content: m.content,
          toolCalls: m.toolCalls?.map((t) => ({ id: t.id, name: t.name, args: t.args })),
          ...(m.thinkingBlocks?.length && model && m.thinkingModel === model ? { thinkingBlocks: m.thinkingBlocks } : {})
        })
        open = (m.toolCalls ?? []).map((t) => t.id)
      }
      continue
    }
    const images = (m.attachments ?? []).map((id) => db.get('assets', id)).filter((x): x is Asset => !!x && x.kind === 'image')
    const others = (m.attachments ?? []).map((id) => db.get('assets', id)).filter((x): x is Asset => !!x && x.kind !== 'image')
    // Each with what it is (who is in it, what it's from, what it was made with): models that can't see read it too.
    const note = [...images, ...others].map((x) => describedNote(x)).join('\n')
    // Stitch's own notes (subagents finished…) read as such, not as the user's words.
    const content = m.note ? `[A note from Stitch, not the user — tell the user what matters in it]\n${m.content}` : m.content
    out.push({ role: 'user', content: note ? `${content}\n\n${note}` : content, images: images.map((x) => x.path) })
  }
  flush()
  return out
}

// ─── running a turn ──────────────────────────────────────────────────────────

export interface RunCallbacks {
  onUpdate: (chat: Chat) => void
  approve: (call: ChatToolCall) => Promise<boolean>
}

export interface RunOptions {
  /** A spoken conversation (voice chat): voice rules, short replies, thinking off where it can be. */
  voice?: boolean
  /**
   * Agent mode of a duplex voice call (with `voice`): the run works in the background on what the voice handed it —
   * typed step limits, its own rules (its replies are relayed, not read out), the user's new words read between steps.
   */
  duplex?: boolean
  /**
   * The caller's own copy of the chat (voice chat keeps one): the run reads and writes through it instead of the
   * store, so both write from the same version.
   */
  doc?: { get: () => Chat | undefined; save: (fn: (c: Chat) => Chat) => void }
  /** Each step's reply text as it streams (voice chat speaks it). */
  onText?: (full: string, step: { messageId: ID; index: number }) => void
  /** Each step's thinking as it streams (voice chat shows that it's thinking, and says so when it takes a while). */
  onReasoning?: (thought: string, step: { messageId: ID; index: number }) => void
  /** Voice chat whose voice performs ElevenLabs audio tags ("[laughs]"): the model is told how to use them. */
  voiceTags?: boolean
  /** A step's reply is complete (before its tools run). */
  onStepDone?: (text: string, step: { messageId: ID; index: number; tools: number }) => void
  /** Model override (voice chat's choice); else the chat's. */
  llm?: LlmChoice
  /** Tools act for this chat (renders attach to it): a subagent's in-memory chat works for its parent's. */
  attachTo?: ID
  /** Most steps before it stops (default 12). */
  maxSteps?: number
  /**
   * A turn of its own (Stitch's mind chose to act on a moment of quiet — `@shared/mind/silence urgeNote`): this inner
   * note goes with every step instead of a user message, the replies are marked `unprompted`, and a reply of only
   * `<quiet>` leaves nothing behind.
   */
  urge?: string
}

/** A turn of its own that chose to stay quiet (`@shared/mind/silence QUIET`). */
const QUIET = /^\s*<\s*quiet\s*\/?\s*>\s*$/i
/** Still on its way to `<quiet>` while it streams. */
const mayBeQuiet = (t: string): boolean => {
  const x = t.trim().toLowerCase()
  return !!x && '<quiet>'.startsWith(x.replace(/\s+/g, ''))
}

// Spoken turns stay short. Typed turns can be long pieces of work (a production: sheets, scenes, a shot list, renders…),
// and an agent built for long tasks (the Director) gets more room still. A turn that only repeats itself stops sooner.
const VOICE_STEPS = 12
const MAX_STEPS = 60
const LONG_STEPS = 150

/**
 * A reply that says what the agent is about to do but calls no tool — small models often stop there. It isn't a
 * question for the user, and it doesn't wait for them.
 */
const ANNOUNCES = /\b(i['’]m going to|i am going to|i['’]ll|i will|let me|next,? i|now i|i['’]m now|i am now|going to (?:create|make|add|start|render|set|plan|paint|build|generate|use|write|shoot)|proceeding|starting (?:on|with|now)|i['’]m (?:creating|making|adding|setting|starting|rendering|painting|building|generating|writing|shooting)|moving on to)\b/i
const WAITS = /\b(let me know|wait(?:ing)? for (?:you|your)|once you|when you(?:['’]re| are)? ready|if you(?:['’]d)? like|would you like|do you want|shall i|should i|your (?:answer|reply|choice|call|go-ahead)|tell me|which (?:one|option)|up to you|(?:let|tell) you (?:know|when)|keep you posted|report back|post (?:progress|updates|notes)|in the background|(?:when|once) (?:it['’]s|they['’]re|it is|they are) (?:done|ready|finished|in))\b/i

export function announcesWork(text: string): boolean {
  const t = text.trim()
  return !!t && !/\?\s*$/.test(t) && ANNOUNCES.test(t) && !WAITS.test(t)
}

const NUDGE =
  '(Stitch) You said what you would do next but called no tool, so nothing happened. Do it now with your tools — don’t describe it again. If there is truly nothing to do, or you need the user, say so in one line (use ask_user for a question).'

/** The answer to a tool call whose arguments were cut off at the reply limit (it never runs). */
const cutCall = (limit: number): string => `Cut off at the ${sizeLabel(limit)}-token reply limit while writing this call — split it into smaller calls or write less per call.`

export interface ToolRunResult {
  result: string
  jobIds?: ID[]
  assets?: ID[]
  images?: string[]
  subagents?: import('@shared/subagents').SubagentRun[]
  workflow?: import('@shared/workflows').WorkflowRunView
}

/** Run one tool call of the chat's own agent. */
export async function executeTool(
  call: ChatToolCall,
  ctx: { chat: Chat; llm: LlmChoice; voice?: boolean; approved?: boolean; onJobs: (ids: ID[]) => void; signal?: AbortSignal; attachTo?: ID }
): Promise<ToolRunResult> {
  await loadCatalogue()
  const a = call.args as Record<string, unknown>
  if (call.name === LOAD_TOOLS) {
    const groups = (Array.isArray(a.groups) ? a.groups : [a.groups]).map(String).filter((g) => APP_TOOL_GROUPS.some((x) => x.id === g)) as AppToolGroup[]
    const names = appToolSpecs({ groups, vision: canSee(ctx.llm) }).map((s) => s.name)
    return { result: JSON.stringify(names.length ? { ok: true, loaded: groups, tools: names } : { ok: false, error: 'Unknown area' }) }
  }
  if (WEB_TOOL_NAMES.has(call.name)) return { result: await runWebTool(call.name, a) }
  // A helper agent never orchestrates (it isn't offered these, but a call written as text could still name one).
  if (virtualAgents.has(ctx.chat.id) && PARENT_ONLY_TOOLS.has(call.name)) return { result: JSON.stringify({ ok: false, error: `${call.name} isn’t available to helper agents — do the task yourself.` }) }
  if (isAppTool(call.name)) {
    const r = await runAppTool(
      call.name,
      a,
      {
        source: ctx.voice ? 'voice' : 'chat',
        chatId: ctx.attachTo ?? ctx.chat.id,
        callId: call.id,
        signal: ctx.signal,
        projectId: ctx.chat.projectId,
        agentId: ctx.chat.agent?.agentId,
        llm: ctx.llm,
        voice: ctx.voice,
        vision: canSee(ctx.llm),
        approvals: approvalModeOf(ctx.chat, chatAgent(ctx.chat)),
        onJobs: ctx.onJobs
      },
      { approved: ctx.approved }
    )
    return { result: r.text, jobIds: r.jobIds, assets: r.assets, images: r.images?.map((i) => i.path).filter((p): p is string => !!p), subagents: r.subagents, workflow: r.workflow }
  }
  // Skills: load_skill / read_skill_file and the tools of installed skills (sandboxed, permission-checked).
  const skillCall = await executeSkillCall(call, { chatId: ctx.attachTo ?? ctx.chat.id, projectId: ctx.chat.projectId, llm: ctx.llm, reserved: reserved(), onJobs: ctx.onJobs })
  if (skillCall) return skillCall
  return { result: JSON.stringify({ ok: false, error: `Unknown tool ${call.name}` }) }
}

const STOPPED = Symbol('stopped')
/** Resolves when the turn is stopped. */
const whenAborted = (signal: AbortSignal): Promise<typeof STOPPED> =>
  new Promise((resolve) => (signal.aborted ? resolve(STOPPED) : signal.addEventListener('abort', () => resolve(STOPPED), { once: true })))

/**
 * Run the agent until it stops calling tools. Persists every step so the
 * conversation survives navigation. Returns a handle for aborting.
 */
export function runAgent(chatId: ID, cb: RunCallbacks, opts: RunOptions = {}): { abort: () => void; done: Promise<void> } {
  let current: StreamHandle | null = null
  let aborted = false
  // Tools that run on (subagents, long waits) stop with the turn.
  const stopper = new AbortController()
  // The run's own copy of the messages: a late `db:changed` echo of an earlier write can briefly put an older
  // chat back in the store, and fast tools (skills answer in milliseconds) would build on it and drop a step.
  // Other fields (title, model, ask-first) still come from the store.
  let messages: ChatMessage[] | null = null
  const latest = (): Chat | undefined => {
    if (opts.doc) return opts.doc.get()
    const c = db.get('chats', chatId)
    return c && messages ? { ...c, messages } : c
  }
  const save = async (fn: (c: Chat) => Chat): Promise<Chat | undefined> => {
    if (opts.doc) {
      opts.doc.save(fn)
      const next = opts.doc.get()
      if (next) cb.onUpdate(next)
      return next
    }
    const cur = latest() ?? ((await invoke('db:get', 'chats', chatId)) as Chat | null) ?? undefined
    if (!cur) return undefined
    const next = { ...fn(cur), updatedAt: Date.now() }
    messages = next.messages
    await db.put('chats', next)
    cb.onUpdate(next)
    return next
  }

  // Wake the web search engine while the model thinks, so a first search doesn't wait for it to start — only when
  // the message sounds like it needs the web (it's a Python process that stays up 15 minutes once started).
  const asked = opts.urge ? '' : ([...(latest()?.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '')
  if (webEnabled('chat') && !opts.voice && /https?:\/\/|www\.|\b(search|google|look (it |this )?up|find out|web|online|internet|news|latest|today|tonight|this week|current(ly)?|right now|price|weather|score|release(d)?|who is|what is|when (is|did|was)|where is|wiki)\b/i.test(asked)) void invoke('web:start').catch(() => {})

  const done = (async () => {
    // The tools come in on first use (`registry.ts loadCatalogue`).
    await loadCatalogue()
    await ensureSkills()
    await loadCollection('userMemories').catch(() => {})
    const first = latest()
    // Stitch itself (no agent or the built-in one; not a helper, not a duplex call's background hands) has a mind when
    // it's on: its felt sense goes with each step, its words and tool results go back to it.
    const firstAgent = chatAgent(first)
    const selfMind = (!firstAgent || firstAgent.builtin === 'stitch') && !virtualAgents.has(chatId) && !opts.duplex && !opts.attachTo
    const channel = opts.voice ? ('voice' as const) : ('typed' as const)
    // An Ultra turn orchestrates (scout, run a workflow, read it, run the next): at least the long limit.
    const typed = chatAgent(first)?.maxSteps ?? (chatAgent(first)?.focus?.includes('director') ? LONG_STEPS : MAX_STEPS)
    const limit = opts.maxSteps ?? (opts.voice && !opts.duplex ? VOICE_STEPS : ultraOn(first) ? Math.max(typed, LONG_STEPS) : typed)
    // A step that only says what it will do gets a nudge (twice a turn at most); one that repeats the same calls
    // three times in a row ends the turn.
    let nudges = 0
    let nudge: string | undefined
    const recent: string[] = []
    // A reply cut off at its limit — a tool call half written, or all thinking and no answer — is tried again once a
    // turn: with twice the room (`boost`), or after compacting when the context window was what filled up.
    let retried = false
    let boost: number | undefined
    for (let step = 0; step < limit && !aborted; step++) {
      let chat = latest()
      if (!chat) return
      let llm = opts.llm ?? chat.llm ?? areaLlm('chat')
      // The connections may not be read yet (a chat started by a tool, a delegated task or a phone right at start):
      // read them before saying there's no model.
      if (!llm) {
        await loadCollection('connectors').catch(() => {})
        llm = areaLlm('chat')
      }
      if (!llm) throw new Error('No text model available. Add one in Connectors.')
      // The chat's effort pill; spoken replies default to as little thinking as the model allows (seconds of silence
      // otherwise) unless the pill says more. Its thinking room counts when the chat is full.
      const effort = requestEffort(chat, llm, opts.voice)
      // Too full (or asked to): fold the older conversation into a summary first (subagents' chats are short-lived).
      if (!virtualAgents.has(chatId) && (needsCompaction(chat.usage, llm, opts.voice, effort) || compactSoon.has(chatId))) {
        const auto = !compactSoon.has(chatId)
        compactSoon.delete(chatId)
        const folded = await compactMessages(chat, llm, { auto }).catch(() => null)
        if (aborted) return
        // Against the chat as it is now (a spoken turn can come in while the summary is written).
        if (folded) {
          chat =
            (await save((c) => {
              const messages = withSummary(c.messages, folded)
              return messages ? { ...c, messages, usage: undefined } : c
            })) ?? chat
        }
      }
      const msgId = nanoid(10)
      // (A duplex call's agent works in the background: its messages are ordinary replies, not spoken lines.)
      await save((c) => ({ ...c, messages: [...c.messages, { id: msgId, role: 'assistant', content: '', createdAt: Date.now(), ...(opts.voice && !opts.duplex ? { voice: {} } : {}), ...(opts.urge ? { unprompted: true as const } : {}) }] }))
      // Live view of this step: visible reply + hidden thinking (+ how long it took).
      let liveText = ''
      let liveThought = ''
      const started = Date.now()
      let thinkingMs: number | undefined
      const push = (): void => {
        const c = latest()
        if (!c) return
        cb.onUpdate({
          ...c,
          messages: c.messages.map((m) => (m.id === msgId ? { ...m, content: liveText, reasoning: liveThought || undefined, thinkingMs } : m))
        })
      }
      // Earlier replies that failed stay out of what the model reads.
      const history = chat.messages.filter((m) => m.id !== msgId && !(m.role === 'assistant' && !m.toolCalls?.length && !m.compaction && (!m.content || m.content.startsWith('⚠'))))
      // An agent that works on what's on screen (the System Director) is told where the user is right now — as a note
      // at the end, so the system prompt (and the model's cache of the conversation) stays as it was.
      const ctxKind = chatAgent(chat)?.context
      const now = ctxKind === 'screen' ? await whereNow(chat.id) : ctxKind === 'canvas' ? await canvasNow(chat.id) : undefined
      // The mind's felt sense for this step (their words perceived on the first), never saved to the chat.
      const mind = selfMind ? await invoke('mind:felt', { chatId, channel, text: asked || undefined, heard: step === 0 && !opts.urge, tags: !!(opts.voice && opts.voiceTags) }).catch(() => null) : null
      // A groggy or just-born mind is slow to answer.
      // (Out loud the pause is part of the conversation already: a groggy or lost mind is slower by a beat, not seconds.)
      if (mind && step === 0 && mind.holdMs > 0) await Promise.race([new Promise((r) => setTimeout(r, Math.min(opts.voice ? 500 : 6000, mind.holdMs))), whenAborted(stopper.signal)])
      if (aborted) return
      // A weighty moment asks for more thought than the chat's default (only when the chat hasn't chosen an effort).
      const stepEffort = chat.effort || opts.duplex || !mind?.care ? effort : requestEffort(chat, llm, opts.voice, mind.care)
      const request = {
        system: systemPrompt(chat, { llm, voice: opts.voice, duplex: opts.duplex, page: await currentPage(), voiceTags: opts.voiceTags, mind: mind?.core }),
        messages: [
          ...toLlmMessages(history, llm.model),
          ...(now ? [{ role: 'user' as const, content: now }] : []),
          ...(mind ? [{ role: 'user' as const, content: mind.felt }] : []),
          ...(opts.urge ? [{ role: 'user' as const, content: opts.urge }] : []),
          ...(nudge ? [{ role: 'user' as const, content: nudge }] : [])
        ],
        tools: chatTools(chat, llm, !!opts.voice)
      }
      nudge = undefined
      // The reply cap and the context a local server loads the model with (the chat's token limits, else Auto: as much
      // context as this request needs, its thinking included — a fixed small default overflowed with the agent's tools).
      const { thinking, ...tokens } = requestTokens(llm, Math.max(promptEstimate(request.system, request.tools, request.messages), chat.usage ? chat.usage.input + chat.usage.output : 0), opts.voice, stepEffort, boost)
      boost = undefined
      current = streamLlm(
        {
          connectorId: llm.connectorId,
          model: llm.model,
          ...request,
          ...tokens,
          temperature: mind?.temperature ?? 0.7,
          ...(stepEffort ? { effort: stepEffort } : {})
        },
        (full) => {
          // (A turn of its own that may be choosing to stay quiet shows and says nothing of it.)
          if (opts.urge && mayBeQuiet(full)) return
          liveText = full
          if (full && liveThought && thinkingMs === undefined) thinkingMs = Date.now() - started
          opts.onText?.(full, { messageId: msgId, index: step })
          push()
        },
        (thought) => {
          liveThought = thought
          opts.onReasoning?.(thought, { messageId: msgId, index: step })
          push()
        }
      )
      let res
      try {
        res = await current.done
      } catch (err) {
        if (aborted) return
        await save((c) => ({ ...c, messages: c.messages.map((m) => (m.id === msgId ? { ...m, content: `⚠ ${err instanceof Error ? err.message : String(err)}` } : m)) }))
        if (opts.voice) throw err
        return
      }
      if (aborted) return
      let text = res.text
      const native = (res.toolCalls ?? []).map((t) => ({ call: { id: t.id || nanoid(8), name: t.name, args: t.args, status: 'pending' } as ChatToolCall, partial: !!t.partial }))
      let calls: ChatToolCall[] = native.map((x) => x.call)
      // Calls whose arguments the reply limit cut off: answered, never run.
      const partial = new Set(native.filter((x) => x.partial).map((x) => x.call.id))
      if (!calls.length) {
        const recovered = extractTextToolCalls(text)
        if (recovered.calls.length) {
          text = recovered.rest
          calls = recovered.calls.map((t) => ({ id: `txt_${nanoid(8)}`, name: t.name, args: t.args, status: 'pending' }))
        }
      }
      const reasoning = res.reasoning || liveThought || undefined
      if (reasoning && thinkingMs === undefined) thinkingMs = Date.now() - started
      // A turn of its own that chose to stay quiet: nothing is left behind.
      if (opts.urge && !calls.length && (QUIET.test(text) || !text.trim())) {
        await save((c) => ({ ...c, messages: c.messages.filter((m) => m.id !== msgId) }))
        return
      }
      // Stopped at its limit (the chat shows why, with Continue / Raise limit): 'context' = the window was full.
      const cutOff: ChatMessage['cutOff'] = res.cutOff
        ? { limit: tokens.maxTokens, ...(thinking ? { thinking } : {}), ...(!text.trim() && !calls.length && reasoning ? { whileThinking: true } : {}), reason: res.cutOff }
        : undefined
      // What this request held (the composer's ring and popover).
      const usage = await usageAfter({ llm, ...request }, res).catch(() => undefined)
      await save((c) => ({
        ...c,
        ...(usage ? { usage } : {}),
        messages: c.messages.map((m) =>
          m.id === msgId
            ? {
                ...m,
                content: text,
                reasoning,
                thinkingMs: reasoning ? thinkingMs : undefined,
                toolCalls: calls.length ? calls : undefined,
                ...(res.thinkingBlocks?.length ? { thinkingBlocks: res.thinkingBlocks, thinkingModel: llm.model } : {}),
                ...(cutOff ? { cutOff } : {})
              }
            : m
        )
      }))
      opts.onStepDone?.(text, { messageId: msgId, index: step, tools: calls.length })
      if (selfMind && text.trim()) void invoke('mind:said', { chatId, channel, text }).catch(() => {})
      if (aborted) return
      // A full window compacts before the next request; the first cut-off of a typed turn that left nothing usable (a
      // half-written call, only thinking) is tried again — with twice the reply room, or after compacting.
      const compacts = cutOff?.reason === 'context' && !virtualAgents.has(chatId)
      if (compacts) compactSoon.add(chatId)
      let again = false
      if (cutOff && !retried && !opts.voice && (partial.size > 0 || cutOff.whileThinking)) {
        const max = modelMaxOutput(llm)
        const more = Math.min(tokens.maxTokens * 2, max ?? Infinity)
        if (compacts) again = true
        else if (cutOff.reason !== 'context' && more > tokens.maxTokens) {
          boost = more
          again = true
        }
        retried = again
      }
      if (!calls.length) {
        if (again) continue
        // Said it would do something and stopped: carry on (typed chats; a spoken reply is the user's to answer; a
        // reply cut off at its limit isn't one that stopped).
        if (!opts.voice && !cutOff && nudges < 2 && request.tools.length && announcesWork(text)) {
          nudges++
          nudge = NUDGE
          continue
        }
        return
      }
      // (Waiting on renders and checking progress repeat by nature.)
      const polls = calls.every((c) => /wait|status|progress|poll/.test(c.name) || /^(status|wait|get|list|check|progress)$/.test(String((c.args as Record<string, unknown>).action ?? '')))
      const sig = calls.map((c) => `${c.name}:${JSON.stringify(c.args)}`).join('|')
      recent.push(polls ? `poll:${step}` : sig)
      if (!polls && recent.length >= 3 && recent.slice(-3).every((x) => x === sig)) {
        // Every call still gets its answer, so the conversation stays valid for the next turn.
        const why = 'Stopped: the same call three times in a row with the same result. Try something different or ask the user.'
        await save((c) => ({
          ...c,
          messages: [
            ...c.messages.map((m) => (m.id === msgId ? { ...m, toolCalls: m.toolCalls?.map((t) => ({ ...t, status: 'rejected' as const, result: why })) } : m)),
            ...calls.map((call) => ({ id: nanoid(10), role: 'tool' as const, toolCallId: call.id, content: JSON.stringify({ ok: false, error: why }), createdAt: Date.now() }))
          ]
        }))
        return
      }

      for (const call of calls) {
        if (aborted) return
        const setCall = (patch: Partial<ChatToolCall>): Promise<Chat | undefined> =>
          save((c) => ({
            ...c,
            messages: c.messages.map((m) => (m.id === msgId ? { ...m, toolCalls: m.toolCalls?.map((t) => (t.id === call.id ? { ...t, ...patch } : t)) } : m))
          }))
        const addResult = (content: string, extra: Partial<ChatMessage> = {}): Promise<Chat | undefined> =>
          save((c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'tool', toolCallId: call.id, content, createdAt: Date.now(), ...extra }] }))
        if (partial.has(call.id)) {
          // Its arguments are cut off: running it would act on half of them. The answer keeps the conversation valid.
          const why = cutCall(tokens.maxTokens)
          await setCall({ status: 'error', result: why })
          await addResult(JSON.stringify({ ok: false, error: why }))
          continue
        }
        const generative = isGenerativeCall(appTool(call.name), (call.args ?? {}) as Record<string, unknown>) || skillCallNeedsApproval(call.name, reserved())
        // Spoken chats ask out loud instead (the tool answers the first call with what to ask).
        const needsOk = generative && !opts.voice && latest()?.askBeforeGenerating
        if (needsOk) {
          const ok = await cb.approve(call)
          if (!ok) {
            await setCall({ status: 'rejected', result: 'User declined.' })
            await addResult('{"ok":false,"error":"The user declined this generation."}')
            continue
          }
        }
        await setCall({ status: 'running' })
        // Writes after the turn ended (a stopped tool that runs on) go to the chat as it is now, never through this
        // run's own copy of the messages (that would drop whatever came after).
        const patchLater = (patch: Partial<ChatToolCall>): void => {
          const fn = (c: Chat): Chat => ({ ...c, messages: c.messages.map((m) => (m.id === msgId ? { ...m, toolCalls: m.toolCalls?.map((t) => (t.id === call.id ? { ...t, ...patch } : t)) } : m)) })
          if (opts.doc) opts.doc.save(fn)
          else void db.update('chats', chatId, fn).catch(() => {})
        }
        let jobIds: ID[] | undefined
        try {
          const work = executeTool(call, {
            chat: latest() ?? chat,
            llm,
            voice: opts.voice,
            approved: !!needsOk,
            onJobs: (ids) => {
              jobIds = ids
              if (aborted) patchLater({ jobIds: ids })
              else void setCall({ jobIds: ids })
            },
            signal: stopper.signal,
            attachTo: opts.attachTo
          })
          const r = await Promise.race([work, whenAborted(stopper.signal)])
          if (r === STOPPED) {
            // Stopped while it ran (a render it waits for, an export): the turn ends now; what it started carries on
            // and its results still reach the card.
            work.then((late) => patchLater({ jobIds: late.jobIds ?? jobIds, assets: late.assets, ...(late.workflow ? { workflow: late.workflow } : {}) }), () => {})
            const note = jobIds?.length ? 'Stopped by the user while it ran — its renders keep going and land here.' : 'Stopped by the user while it ran.'
            await setCall({ status: 'done', result: note, jobIds })
            await addResult(JSON.stringify({ ok: true, stopped: true, note, ...(jobIds?.length ? { jobIds } : {}) }))
            return
          }
          await setCall({ status: 'done', result: r.result, jobIds: r.jobIds, assets: r.assets, ...(r.subagents ? { subagents: r.subagents } : {}), ...(r.workflow ? { workflow: r.workflow } : {}) })
          await addResult(r.result, { attachments: r.assets, images: r.images?.length ? r.images : undefined })
          if (selfMind) void invoke('mind:tool', { chatId, name: call.name, ok: !/^\s*\{\s*"ok"\s*:\s*false/.test(r.result), summary: r.result.slice(0, 200) }).catch(() => {})
        } catch (err) {
          const msg = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err)
          if (selfMind) void invoke('mind:tool', { chatId, name: call.name, ok: false, summary: msg.slice(0, 200) }).catch(() => {})
          await setCall({ status: 'error', result: msg })
          await addResult(JSON.stringify({ ok: false, error: msg }))
        }
      }
    }
  })()

  return {
    abort: () => {
      aborted = true
      current?.abort()
      stopper.abort()
    },
    done
  }
}

/** Short title from the first message, generated in the background. */
export async function titleChat(chatId: ID, firstMessage: string): Promise<void> {
  const fallback = firstMessage.replace(/\s+/g, ' ').slice(0, 48)
  const llm = db.get('chats', chatId)?.llm ?? areaLlm('chat')
  if (!llm) return
  try {
    const r = await invoke('llm:complete', {
      connectorId: llm.connectorId,
      model: llm.model,
      system: 'Write a 2–5 word title for this creative request. Reply with the title only, no quotes.',
      messages: [{ role: 'user', content: firstMessage.slice(0, 800) }],
      maxTokens: 20,
      temperature: 0.4
    })
    // Small models sometimes answer instead of titling — keep it to a few words.
    const title = r.text
      .replace(/["'*#]/g, '')
      .trim()
      .split('\n')[0]
      .split(/\s+/)
      .slice(0, 6)
      .join(' ')
      .replace(/[.,:;!]+$/, '')
      .slice(0, 60)
    await db.patch('chats', chatId, { title: title || fallback })
  } catch {
    /* keep fallback */
  }
}
