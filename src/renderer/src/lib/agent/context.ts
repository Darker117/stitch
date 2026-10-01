// A chat's context and thinking: the model's real context window, what the last request held (the provider's usage,
// split into parts — exact with llama.cpp's tokenizer, else estimated and calibrated to the reported total), and the
// effort a request runs at. Read by Stitch's loop (`features/create/agent.ts`), subagents and the composer's ring.
import { AUTO_COMPACT, estimateTokens, IMAGE_TOKENS, knownWindow, type ContextPart } from '@shared/context'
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

/** The model's context window: the loaded context on local servers, else what the server lists, else known windows. */
export async function contextLimit(llm: LlmChoice | undefined): Promise<number | undefined> {
  if (!llm) return undefined
  const { conn, model } = modelOf(llm)
  if (!conn) return undefined
  switch (conn.kind) {
    case 'llamacpp': {
      const st = await invoke('llama:status').catch(() => null)
      return (st?.state === 'running' && st.modelId === llm.model && st.ctx) || model?.contextLength || useSettings.getState().settings?.llama?.ctx
    }
    case 'lmstudio': {
      const st = await invoke('llm:loadState', conn.id, llm.model).catch(() => null)
      return (st?.state === 'loaded' && st.contextLength) || model?.contextLength
    }
    // Ollama runs at its default context (4096) unless a request asks for more — chats don't.
    case 'ollama':
      return Math.min(model?.contextLength ?? 4096, 4096)
    default:
      return model?.contextLength ?? knownWindow(llm.model)
  }
}

/** The compaction threshold (setting `agents.autoCompact`; 0 = never). */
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
    limit: await contextLimit(req.llm),
    reported,
    ...(exact ? { exact: true } : {}),
    parts,
    model: req.llm.model,
    at: Date.now(),
    ...(res.rateLimits ? { rateLimits: res.rateLimits } : {})
  }
}

/** Is the chat full enough to compact before its next request? */
export function needsCompaction(usage: ChatUsage | undefined): boolean {
  const at = autoCompactAt()
  if (!usage?.limit || !at) return false
  return (usage.input + usage.output) / usage.limit >= at
}
