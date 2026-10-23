// A chat's context and thinking: the chat's context window and token limits (per model, `settings.chatModels` — local
// servers load the context a request needs, up to the chosen length; typed and spoken replies have their own cap), what
// the last request held (the provider's usage, split into parts — exact with llama.cpp's tokenizer, else estimated and
// calibrated to the reported total), when it compacts, and the effort a request runs at with the thinking room it adds
// on top of the reply (the same room main adds — `@shared/llm-params thinkingRoom`). Read by Stitch's loop
// (`features/create/agent.ts`), subagents, voice chat, the composer's ring and effort pill, and the chat_context tool.
import { AUTO_COMPACT, CHAT_REPLY, chatModelKey, chatWindow, compactDue, estimateTokens, fitReply, IMAGE_TOKENS, loadContext, modelOutput, modelWindow, replyRoom, REPLY_CHOICES, sizeLabel, VOICE_REPLY, type ChatModelTokens, type ContextPart } from '@shared/context'
import type { LlmMessage, LlmResult, LlmTool } from '@shared/ipc'
import { effectiveEffort, effortLabel, effortSupport, thinkingRoom, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'
import type { Chat, ChatUsage, LlmConnector, LlmModelInfo } from '@shared/types'
import { invoke } from '@/lib/api'
import type { LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'

function modelOf(llm: LlmChoice | undefined): { conn?: LlmConnector; model?: LlmModelInfo } {
  if (!llm) return {}
  const conn = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  return { conn, model: conn?.models?.find((m) => m.id === llm.model) }
}

/** What the chat's model does with the effort scale (levels, recommended). */
export function effortOf(llm: LlmChoice | undefined): EffortSupport {
  const { conn, model } = modelOf(llm)
  if (!conn || conn.category !== 'llm') return { levels: [], recommended: 'off', how: 'none' }
  return effortSupport(conn.kind, model ?? { id: llm!.model })
}

/** The effort a request runs at: the chat's choice, else (voice) as little thinking as the model allows, else recommended. */
export function requestEffort(chat: Pick<Chat, 'effort'> | undefined, llm: LlmChoice | undefined, voice?: boolean, care?: ThinkingEffort): ThinkingEffort | undefined {
  const sup = effortOf(llm)
  if (!sup.levels.length) return undefined
  const plain = effectiveEffort(sup, chat?.effort ?? (voice ? 'off' : undefined))
  if (!care || chat?.effort) return plain
  // The mind's care for a weighty moment (`@shared/mind/deliberate replyCare`): the more careful of the two, a spoken
  // reply at most Low (its filler covers the wait).
  const cared = effectiveEffort(sup, voice && care !== 'off' ? 'low' : care)
  const rank = (e: ThinkingEffort | undefined): number => (e ? CARE_ORDER.indexOf(e) : -1)
  return rank(cared) > rank(plain) ? cared : plain
}

const CARE_ORDER: ThinkingEffort[] = ['off', 'low', 'medium', 'high', 'max', 'ultra']

/** Servers that load a model with the context a request asks for (chats size it: `@shared/context loadContext`). */
const LOADS = new Set<string>(['llamacpp', 'lmstudio', 'ollama'])

/** Does this chat model's server load it with a context length the user can choose? */
export function contextLoads(llm: LlmChoice | undefined): boolean {
  return !!llm && LOADS.has(modelOf(llm).conn?.kind ?? '')
}

/** The user's token limits for this model in chat and voice chat (Auto when unset). */
export function chatTokens(llm: LlmChoice | undefined): ChatModelTokens | undefined {
  return llm ? useSettings.getState().settings?.chatModels?.[chatModelKey(llm.connectorId, llm.model)] : undefined
}

/** Change them (null = back to automatic). */
export async function setChatTokens(llm: LlmChoice, patch: ChatModelTokens): Promise<void> {
  await useSettings.getState().update({ chatModels: { [chatModelKey(llm.connectorId, llm.model)]: patch } })
}

/** The largest context the model itself takes (what its server lists, else known windows). */
export function modelMaxContext(llm: LlmChoice | undefined): number | undefined {
  if (!llm) return undefined
  const { conn, model } = modelOf(llm)
  return modelWindow(conn?.kind ?? '', llm.model, model?.contextLength)
}

/** The most one reply can have on this model (what its server lists, else known caps of hosted models; local: none). */
export function modelMaxOutput(llm: LlmChoice | undefined): number | undefined {
  if (!llm) return undefined
  const { conn, model } = modelOf(llm)
  return modelOutput(conn?.kind ?? '', llm.model, model?.maxOutput)
}

/**
 * The chat's context window: the length chosen for this model (local servers load it), else automatic — the model's
 * maximum up to 128k on local servers (they load as much as the conversation needs), the provider's window elsewhere.
 */
export function contextLimit(llm: LlmChoice | undefined): number | undefined {
  if (!llm) return undefined
  return chatWindow(contextLoads(llm), modelMaxContext(llm), chatTokens(llm))
}

/** The user's longest reply in chat / voice chat (its own setting each; unset = Auto). */
function chosenReply(llm: LlmChoice | undefined, voice?: boolean): number | undefined {
  const t = chatTokens(llm)
  return (voice ? t?.voiceMaxTokens : t?.maxTokens) || undefined
}

/** The longest reply in chat / voice chat: the user's limit, else Auto (8k typed, 1.5k spoken) — within the model's cap. */
export function replyTokens(llm: LlmChoice | undefined, voice?: boolean): number {
  const n = chosenReply(llm, voice) ?? (voice ? VOICE_REPLY : CHAT_REPLY)
  const max = modelMaxOutput(llm)
  return max ? Math.min(n, max) : n
}

/** The reply limits a user can pick for this model: the usual sizes up to its cap, and the cap itself ("the model's most"). */
export function replyChoices(llm: LlmChoice | undefined): { value: number; most?: boolean }[] {
  const max = modelMaxOutput(llm)
  const out: { value: number; most?: boolean }[] = REPLY_CHOICES.filter((n) => !max || n <= max).map((value) => ({ value }))
  if (max && !REPLY_CHOICES.includes(max)) out.push({ value: max, most: true })
  return out
}

/** Thinking room a request at `effort` gets on top of its reply (exactly what main adds). */
export function thinkingTokens(llm: LlmChoice | undefined, effort: ThinkingEffort | undefined): number {
  const conn = modelOf(llm).conn
  if (!conn || conn.category !== 'llm' || !effort) return 0
  return thinkingRoom(conn.kind, effortOf(llm), effort)
}

/** "8k reply + up to 4k thinking at Medium" — what one reply may take. */
export function replyLine(llm: LlmChoice | undefined, voice: boolean | undefined, effort: ThinkingEffort | undefined): string {
  const reply = `${sizeLabel(replyTokens(llm, voice))} ${voice ? 'spoken reply' : 'reply'}`
  const thinking = thinkingTokens(llm, effort)
  return thinking && effort && effort !== 'off' ? `${reply} + up to ${sizeLabel(thinking)} thinking at ${effortLabel(effort)}` : reply
}

/** The reply's reserve in an automatic context load: a limit the user set is reserved whole, Auto's at most this. */
const AUTO_RESERVE = 16384

/**
 * Token fields for a chat request that reads about `prompt` tokens at `effort`: the reply cap (`reply` overrides the
 * chat's limit — a retry after a cut-off asks for more), fitted to the model's output cap and to what the window has
 * left after the prompt and the thinking room; on local servers the context to load (prompt + reply + thinking;
 * `contextAuto` = the length is Stitch's choice, so main may grow it) — and `thinking`, the room main adds on top.
 */
export function requestTokens(
  llm: LlmChoice,
  prompt: number,
  voice?: boolean,
  effort?: ThinkingEffort,
  reply?: number
): { maxTokens: number; contextLength?: number; contextAuto?: boolean; thinking: number } {
  const maxOutput = modelMaxOutput(llm)
  const want = reply ?? replyTokens(llm, voice)
  const thinking = thinkingTokens(llm, effort)
  if (!contextLoads(llm)) return { maxTokens: fitReply(want, { window: contextLimit(llm), prompt, thinking, maxOutput }), thinking }
  const t = chatTokens(llm)
  const reserve = reply !== undefined || chosenReply(llm, voice) ? want : Math.min(want, AUTO_RESERVE)
  const contextLength = loadContext(contextLimit(llm), prompt + reserve + thinking, t)
  return {
    maxTokens: fitReply(want, { window: contextLength, prompt, thinking, maxOutput }),
    ...(contextLength ? { contextLength, ...(t?.contextLength ? {} : { contextAuto: true }) } : {}),
    thinking
  }
}

/** The compaction threshold (setting `agents.autoCompact`; 1 = when the context is full, 0 = never). */
export function autoCompactAt(): number {
  const v = useSettings.getState().settings?.agents?.autoCompact
  return typeof v === 'number' ? v : AUTO_COMPACT
}

/** Text of a request split into the parts the popover shows. */
function partTexts(system: string, tools: LlmTool[] | undefined, messages: LlmMessage[]): { texts: Record<ContextPart, string>; images: number } {
  const texts: Record<ContextPart, string> = { system, tools: tools?.length ? JSON.stringify(tools) : '', summary: '', messages: '', results: '', files: '', reasoning: '', reply: '' }
  let images = 0
  for (const m of messages) {
    if (m.role === 'tool' || m.content.startsWith('[Tool result]')) texts.results += m.content
    else if (m.role === 'user' && m.content.startsWith('[Summary of the earlier conversation')) texts.summary += m.content
    else {
      const attached = /\[Attached [^\]]+\]|<file path="[\s\S]*?<\/file>/g
      const files = m.content.match(attached)?.join('') ?? ''
      texts.files += files
      texts.messages += m.content.replace(attached, '') + JSON.stringify(m.toolCalls ?? '')
    }
    images += m.images?.length ?? 0
  }
  return { texts, images }
}

/**
 * The chat's usage after a request: the provider's numbers (else an estimate), the window, and the request split into
 * parts — counted with the model's own tokenizer where Stitch has one loaded (llama.cpp), else estimated and scaled to
 * the reported total.
 */
export async function usageAfter(req: { llm: LlmChoice; system: string; tools?: LlmTool[]; messages: LlmMessage[] }, res: Pick<LlmResult, 'usage' | 'reasoning' | 'text' | 'rateLimits'>): Promise<ChatUsage> {
  const { texts, images } = partTexts(req.system, req.tools, req.messages)
  const inputParts: ContextPart[] = ['system', 'tools', 'summary', 'messages', 'results', 'files']
  const exact = await invoke(
    'llm:countTokens',
    req.llm.connectorId,
    req.llm.model,
    inputParts.map((p) => texts[p])
  ).catch(() => null)
  const parts: Partial<Record<ContextPart, number>> = {}
  inputParts.forEach((p, i) => {
    const n = exact ? exact[i] : estimateTokens(texts[p])
    if (n) parts[p] = n
  })
  if (images) parts.files = (parts.files ?? 0) + images * IMAGE_TOKENS
  const estIn = inputParts.reduce((n, p) => n + (parts[p] ?? 0), 0)
  const reported = !!res.usage?.reported
  const input = reported ? res.usage!.input : estIn
  // Calibrate the split to the provider's total (the template, image tokens and tokenizer differ from the estimate).
  if (reported && !exact && estIn > 0) for (const p of inputParts) if (parts[p]) parts[p] = Math.round((parts[p]! * input) / estIn)
  const reasoning = res.usage?.reasoning ?? (res.reasoning ? estimateTokens(res.reasoning) : 0)
  const output = reported ? Math.max(res.usage!.output, reasoning) : reasoning + estimateTokens(res.text ?? '')
  if (reasoning) parts.reasoning = reasoning
  if (output - reasoning > 0) parts.reply = output - reasoning
  return {
    input,
    output,
    ...(reasoning ? { reasoning } : {}),
    ...(res.usage?.cached ? { cached: res.usage.cached } : {}),
    limit: contextLimit(req.llm),
    reported,
    ...(exact ? { exact: true } : {}),
    parts,
    model: req.llm.model,
    at: Date.now(),
    ...(res.rateLimits ? { rateLimits: res.rateLimits } : {})
  }
}

/**
 * Room the next reply needs in a full context — its cap plus the thinking room at `effort`, at most half the window.
 * The one measure for when a chat compacts: the loop, the context popover's "N until it compacts" and chat_context.
 */
export function chatReplyRoom(llm: LlmChoice | undefined, voice: boolean | undefined, effort: ThinkingEffort | undefined, limit = contextLimit(llm)): number | undefined {
  return limit ? replyRoom(limit, replyTokens(llm, voice), thinkingTokens(llm, effort)) : undefined
}

/** Is the chat full enough to compact before its next request (by default: the next reply and its thinking wouldn't fit any more)? */
export function needsCompaction(usage: ChatUsage | undefined, llm?: LlmChoice, voice?: boolean, effort?: ThinkingEffort): boolean {
  if (!usage) return false
  // The window as it is now (the user may have changed the context length since the last request).
  const limit = (llm && contextLimit(llm)) || usage.limit
  return compactDue({ ...usage, limit }, autoCompactAt(), limit ? (chatReplyRoom(llm, voice, effort, limit) ?? replyRoom(limit)) : undefined)
}

/** Tokens for a request's text before it's sent (the prompt the chat is about to read). */
export function promptEstimate(system: string, tools: LlmTool[] | undefined, messages: LlmMessage[]): number {
  return estimateTokens(system) + (tools?.length ? estimateTokens(JSON.stringify(tools)) : 0) + messages.reduce((n, m) => n + estimateTokens(m.content) + (m.toolCalls ? estimateTokens(JSON.stringify(m.toolCalls)) : 0) + (m.images?.length ?? 0) * IMAGE_TOKENS, 0)
}
