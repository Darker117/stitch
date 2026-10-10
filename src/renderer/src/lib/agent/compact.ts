// Compacting a chat: the older part of the conversation is summarised by the chat's own model into one marked message
// (`ChatMessage.compaction`, shown as an expandable card); models then read that summary instead of the messages before
// it, which stay in the chat for the user. The recent turns stay word for word. Stitch's loop compacts by itself
// before a request when the context passes the threshold (`agents.autoCompact`, default: when it's full — the next
// reply wouldn't fit any more); the Compact button,
// app tool and harness chats call `compactChat` (a harness chat then starts a fresh session from the summary).
import { nanoid } from 'nanoid'
import { estimateTokens } from '@shared/context'
import type { Chat, ChatMessage, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { contextLimit, requestTokens } from './context'

/** Turns kept word for word (counted in user messages). */
const KEEP_TURNS = 2
/** Characters per message in what the summariser reads (long tool results are cut). */
const PER_MESSAGE = 4000

/** Where the kept part starts: after the latest summary, at the start of the last KEEP_TURNS user turns. Null = nothing to compact. */
export function compactionCut(messages: ChatMessage[]): { from: number; cut: number } | null {
  const from = messages.map((m) => !!m.compaction).lastIndexOf(true) + 1
  const users: number[] = []
  for (let i = from; i < messages.length; i++) if (messages[i].role === 'user' && !messages[i].note) users.push(i)
  if (users.length <= KEEP_TURNS) return null
  const cut = users[users.length - KEEP_TURNS]
  // At least a few messages to fold away.
  return cut - from >= 3 ? { from, cut } : null
}

function line(m: ChatMessage): string {
  const clip = (s: string): string => (s.length > PER_MESSAGE ? `${s.slice(0, PER_MESSAGE)}…` : s)
  if (m.role === 'tool') return `Tool result: ${clip(m.content)}`
  const calls = m.toolCalls?.map((t) => `[called ${t.name} ${clip(JSON.stringify(t.args)).slice(0, 400)}]`).join(' ') ?? ''
  const who = m.role === 'user' ? (m.note ? 'Stitch note' : 'User') : 'Assistant'
  return `${who}: ${[clip(m.content), calls].filter(Boolean).join(' ')}`
}

const SYSTEM = [
  'You compact a conversation between a user and an AI agent inside Stitch (a local AI studio) so the agent can carry on with less context.',
  'Write a dense, faithful summary for the agent itself: the user’s goals and preferences, decisions made, what was done and created (keep every id exactly: assets, characters, stories, songs, timelines, jobs, files, workspaces), facts learned, problems hit, and what is still open or next.',
  'Plain text, short paragraphs or bullet points. No preamble, no closing remarks. Don’t invent anything.'
].join('\n')

/** The summary of `messages` (and the earlier summary they continue), written by the chat's model. */
export async function summarize(messages: ChatMessage[], llm: LlmChoice, earlier?: string, limit?: number): Promise<string> {
  // What the summariser reads fits in about half its window.
  const budget = Math.max(8000, Math.floor((limit ?? 32768) * 0.5 * 3.6))
  let body = messages.map(line).join('\n\n')
  if (body.length > budget) body = `…${body.slice(-budget)}`
  const content = `${earlier ? `Summary so far:\n${earlier}\n\nWhat happened next:\n` : ''}${body}\n\nWrite the summary now.`
  // Loaded like a chat request (a reply's room on top), so a local model loaded for the chat usually stays as it is.
  const { contextLength, contextAuto } = requestTokens(llm, estimateTokens(SYSTEM + content), false, 'off')
  const r = await invoke('llm:complete', {
    connectorId: llm.connectorId,
    model: llm.model,
    system: SYSTEM,
    messages: [{ role: 'user', content }],
    ...(contextLength ? { contextLength, ...(contextAuto ? { contextAuto } : {}) } : {}),
    maxTokens: 1500,
    temperature: 0.2,
    effort: 'off'
  })
  const text = r.text.trim()
  if (!text) throw new Error('The model wrote no summary')
  return text
}

/** The chat's messages with the older part folded into a summary message (null when there's nothing to fold). */
export async function compactMessages(chat: Chat, llm: LlmChoice, opts: { auto?: boolean } = {}): Promise<ChatMessage[] | null> {
  const plan = compactionCut(chat.messages)
  if (!plan) return null
  const earlier = plan.from > 0 ? chat.messages[plan.from - 1].content : undefined
  const folded = chat.messages.slice(plan.from, plan.cut)
  const limit = contextLimit(llm)
  const summary = await summarize(folded, llm, earlier, limit)
  const before = chat.usage ? chat.usage.input + chat.usage.output : folded.reduce((n, m) => n + estimateTokens(m.content), 0)
  const marker: ChatMessage = {
    id: nanoid(10),
    role: 'assistant',
    content: summary,
    createdAt: Date.now(),
    compaction: { messages: plan.cut - plan.from + (plan.from > 0 ? 1 : 0), tokensBefore: before, at: Date.now(), ...(opts.auto ? { auto: true } : {}) }
  }
  return [...chat.messages.slice(0, plan.cut), marker, ...chat.messages.slice(plan.cut)]
}

/**
 * The chat's messages as they are now with a summary from `compactMessages` put in (`folded` = its result): the
 * summary goes right before the first message it kept, and everything the chat got while it was being written (a
 * spoken turn, a reply step) stays. Null when that message is gone (the chat changed too much: nothing is folded).
 */
export function withSummary(current: ChatMessage[], folded: ChatMessage[]): ChatMessage[] | null {
  const at = folded.findIndex((m) => m.compaction && !current.some((x) => x.id === m.id))
  if (at < 0) return null
  const anchor = folded[at + 1]?.id
  const i = anchor ? current.findIndex((m) => m.id === anchor) : -1
  if (i < 0) return null
  return [...current.slice(0, i), folded[at], ...current.slice(i)]
}

/** Chats Stitch's loop should compact before its next step (the app tool asked during a turn). */
export const compactSoon = new Set<ID>()

/**
 * Compact a chat now (the Compact button, the app tool). A running turn finishes first (it holds its own copy of the
 * messages); a harness chat starts a fresh session from the summary afterwards.
 */
export async function compactChat(chatId: ID): Promise<{ ok: boolean; folded?: number; error?: string }> {
  const { isRunning } = await import('@/features/create/runtime')
  const chat = db.get('chats', chatId) ?? ((await invoke('db:get', 'chats', chatId)) as Chat | null)
  if (!chat) return { ok: false, error: 'No such chat' }
  if (isRunning(chatId)) {
    const { engineFor } = await import('@/stores/agents')
    // A harness turn owns the chat until it ends (and DeepSeek Harness compacts its own session meanwhile).
    if (engineFor(chat) !== 'stitch') return { ok: false, error: 'The agent is working — compact when it’s done.' }
    compactSoon.add(chatId)
    return { ok: true, error: 'It compacts before its next step (a reply is running).' }
  }
  const llm = chat.llm ?? defaultLlm()
  if (!llm) return { ok: false, error: 'No text model to summarise with' }
  const next = await compactMessages(chat, llm)
  if (!next) return { ok: false, error: 'Nothing to compact yet — the conversation is still short.' }
  const marker = next.find((m) => m.compaction && !chat.messages.some((x) => x.id === m.id))!
  const { voicePatch } = await import('@/lib/voice-chat/conversation')
  // Against the chat as it is now: what came in while the summary was written (a voice turn, a message) stays.
  let applied = false
  const apply = (c: Chat): Chat => {
    const messages = withSummary(c.messages, next)
    if (!messages) return c
    applied = true
    return { ...c, messages, usage: undefined }
  }
  if (!voicePatch(chatId, apply)) await db.update('chats', chatId, apply)
  if (!applied) return { ok: false, error: 'The conversation changed while it was being summarised — try again.' }
  // A harness session still holds the whole conversation: the next message starts a fresh one from the summary — not
  // under a turn that started meanwhile (it would be canceled).
  if (chat.agent?.sessionId && !isRunning(chatId)) await invoke('agents:reset', chatId).catch(() => {})
  return { ok: true, folded: marker.compaction?.messages }
}
