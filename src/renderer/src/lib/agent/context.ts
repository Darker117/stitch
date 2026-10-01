// A chat's context and thinking: the chat's context window and token limits (per model, `settings.chatModels` — local
// servers load the context a request needs, up to the chosen length), what the last request held (the provider's usage,
// split into parts — exact with llama.cpp's tokenizer, else estimated and calibrated to the reported total), when it
// compacts, and the effort a request runs at. Read by Stitch's loop (`features/create/agent.ts`), subagents, voice chat
// and the composer's ring.
import { AUTO_COMPACT, CHAT_REPLY, chatModelKey, chatWindow, compactDue, estimateTokens, IMAGE_TOKENS, knownWindow, loadContext, replyRoom, VOICE_REPLY, type ChatModelTokens, type ContextPart } from '@shared/context'
import type { LlmMessage, LlmResult, LlmTool } from '@shared/ipc'
import { effectiveEffort, effortSupport, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'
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
export function requestEffort(chat: Pick<Chat, 'effort'> | undefined, llm: LlmChoice | undefined, voice?: boolean): ThinkingEffort | undefined {
  const sup = effortOf(llm)
  if (!sup.levels.length) return undefined
  return effectiveEffort(sup, chat?.effort ?? (voice ? 'off' : undefined))
}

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
  return model?.contextLength ?? (conn?.kind === 'ollama' ? 32768 : knownWindow(llm.model))
}

/**
 * The chat's context window: the length chosen for this model (local servers load it), else automatic — the model's
 * maximum up to 128k on local servers (they load as much as the conversation needs), the provider's window elsewhere.
 */
export function contextLimit(llm: LlmChoice | undefined): number | undefined {
  if (!llm) return undefined
  return chatWindow(contextLoads(llm), modelMaxContext(llm), chatTokens(llm))
}

/** The longest reply in chat / voice chat (the user's limit, else Auto). */
export function replyTokens(llm: LlmChoice | undefined, voice?: boolean): number {
  return chatTokens(llm)?.maxTokens || (voice ? VOICE_REPLY : CHAT_REPLY)
}

/** Token fields for a chat request that reads about `prompt` tokens: the reply cap and (local servers) the context to load. */
export function requestTokens(llm: LlmChoice, prompt: number, voice?: boolean): { maxTokens: number; contextLength?: number } {
  const maxTokens = replyTokens(llm, voice)
  if (!contextLoads(llm)) return { maxTokens }
  const contextLength = loadContext(contextLimit(llm), prompt + maxTokens, chatTokens(llm))
  return { maxTokens, ...(contextLength ? { contextLength } : {}) }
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

/** Is the chat full enough to compact before its next request (by default: the next reply wouldn't fit any more)? */
export function needsCompaction(usage: ChatUsage | undefined, llm?: LlmChoice, voice?: boolean): boolean {
  if (!usage) return false
  // The window as it is now (the user may have changed the context length since the last request).
  const limit = (llm && contextLimit(llm)) || usage.limit
  return compactDue({ ...usage, limit }, autoCompactAt(), limit ? replyRoom(limit, replyTokens(llm, voice)) : undefined)
}

/** Tokens for a request's text before it's sent (the prompt the chat is about to read). */
export function promptEstimate(system: string, tools: LlmTool[] | undefined, messages: LlmMessage[]): number {
  return estimateTokens(system) + (tools?.length ? estimateTokens(JSON.stringify(tools)) : 0) + messages.reduce((n, m) => n + estimateTokens(m.content) + (m.toolCalls ? estimateTokens(JSON.stringify(m.toolCalls)) : 0) + (m.images?.length ?? 0) * IMAGE_TOKENS, 0)
}
