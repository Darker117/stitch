// Model resolution and one-shot completions for the story engine's helpers.
import type { LlmMessage, LlmRequest, LlmResult } from '@shared/ipc'
import type { ThinkingEffort } from '@shared/llm-params'
import type { Adventure, LlmConnector } from '@shared/types'
import { parseJsonLoose, streamLlm } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { stripThinking } from './text'

/** The adventure's story model, falling back to the app default. */
export function storyModel(adv?: Pick<Adventure, 'settings'>): LlmChoice | undefined {
  const s = adv?.settings.llm
  if (s) {
    const c = db.get('connectors', s.connectorId)
    if (c?.enabled) return s
  }
  return defaultLlm()
}

export class NoModelError extends Error {
  constructor() {
    super('No text model is set up. Add LM Studio, Ollama or a cloud provider under Connectors.')
  }
}

function supportsJsonMode(connectorId: string): boolean {
  const c = db.get('connectors', connectorId) as LlmConnector | undefined
  return !!c && (c.kind === 'openai' || c.kind === 'ollama' || c.kind === 'anthropic' || c.kind === 'openrouter' || c.kind === 'abliteration')
}

/** Did the reply stop at its token limit (thinking used it up)? */
function ranOut(res: LlmResult): boolean {
  return !!res.cutOff || res.stopReason === 'length' || res.stopReason === 'max_tokens'
}

/**
 * One reply from the model, thinking removed. `effort`: how much it thinks first — Off unless a story's helper
 * setting says otherwise (a model that always thinks runs at its lowest level); `signal` stops it (rejects "Stopped").
 */
export async function complete(opts: {
  system?: string
  prompt?: string
  messages?: LlmMessage[]
  maxTokens?: number
  temperature?: number
  json?: boolean
  /** The reply's JSON schema (constrained decoding where the server has it: llama.cpp, LM Studio, OpenAI, Ollama). */
  jsonSchema?: Record<string, unknown>
  llm?: LlmChoice
  effort?: ThinkingEffort
  thinkingBudget?: number
  signal?: AbortSignal
}): Promise<string> {
  const llm = opts.llm ?? defaultLlm()
  if (!llm) throw new NoModelError()
  const messages: LlmMessage[] = opts.messages ?? [{ role: 'user', content: opts.prompt ?? '' }]
  const req: LlmRequest = {
    connectorId: llm.connectorId,
    model: llm.model,
    system: opts.system,
    messages,
    maxTokens: opts.maxTokens ?? 600,
    temperature: opts.temperature ?? 0.8,
    json: opts.json && supportsJsonMode(llm.connectorId),
    ...(opts.jsonSchema ? { jsonSchema: opts.jsonSchema } : {}),
    effort: opts.effort ?? 'off',
    thinkingBudget: opts.thinkingBudget
  }
  const signal = opts.signal
  // Streamed (with nothing shown) so a stop reaches the request in main.
  const once = async (r: LlmRequest): Promise<LlmResult> => {
    if (signal?.aborted) throw new Error('Stopped')
    const h = streamLlm(r)
    const stop = (): void => h.abort()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      const res = await h.done
      if (signal?.aborted) throw new Error('Stopped')
      return res
    } finally {
      signal?.removeEventListener('abort', stop)
    }
  }
  const run = async (r: LlmRequest): Promise<string> => {
    const res = await once(r)
    const text = stripThinking(res.text).trim()
    if (text || !(res.reasoning || ranOut(res))) return text
    // Thinking used up the reply: once more without it (already Off: with more room, for servers that think anyway).
    const again = r.effort === 'off' ? { ...r, maxTokens: (r.maxTokens ?? 600) + 2048 } : { ...r, effort: 'off' as const, thinkingBudget: undefined }
    return stripThinking((await once(again)).text).trim()
  }
  try {
    return await run(req)
  } catch (err) {
    if (!(req.json || req.jsonSchema) || signal?.aborted) throw err
    // A server that refuses JSON mode / the schema: asked again in plain words.
    return run({ ...req, json: false, jsonSchema: undefined })
  }
}

/** Ask for a JSON object and parse it leniently. */
export async function completeJson<T = Record<string, unknown>>(opts: Parameters<typeof complete>[0]): Promise<T | null> {
  const system = `${opts.system ?? ''}\n\nReply with a single JSON object only — no prose, no code fences.`.trim()
  const text = await complete({ ...opts, system, json: true })
  return parseJsonLoose<T>(text)
}
