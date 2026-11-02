// Anthropic Messages API (raw HTTP, like every other backend here).
// Thinking effort (`@shared/llm-params`): Claude 4.6+ think adaptively — `thinking: { type: 'adaptive' }` with
// `output_config.effort` (low / medium / high / max); "off" is `disabled` where the model allows it, `between_tools`
// on Sonnet 5.5, and the lowest effort on models that always think (Fable, Opus 5.5). Older thinking models take a
// token budget (`thinking: { type: 'enabled', budget_tokens }`, max_tokens above it). With thinking on the API wants
// no temperature / top_k and top_p ≥ 0.95; the newest models take no sampling parameters at all. Thinking blocks come
// back with signatures and are passed back unchanged within a tool loop on the same model. Every max_tokens stays under
// the model's output cap (the Models API's, else `@shared/context` knownOutput); a 400 that names a smaller cap or a
// context overflow is retried once with a max_tokens that fits.
import type { LlmRateLimits, LlmRequest, LlmResult, LlmThinkingBlock, LlmToolCall, LlmUsage } from '@shared/ipc'
import { knownOutput } from '@shared/context'
import { fetchRetry } from '../../net'
import { ANTHROPIC_BUDGET, ANTHROPIC_HEADROOM, CLAUDE_ADAPTIVE, CLAUDE_ALWAYS_THINKS, CLAUDE_BUDGET, clampBudget, type ThinkingEffort } from '@shared/llm-params'
import type { LlmConnector, LlmModelInfo } from '@shared/types'
import { baseUrl, capFromError, ensureOk, HttpError, imageData, isParamError, learnCap, learnedCap, roomFromError, sseEvents } from './common'

const VERSION = '2023-06-01'

function headers(key?: string): Record<string, string> {
  return { 'Content-Type': 'application/json', 'x-api-key': key ?? '', 'anthropic-version': VERSION }
}

type Block = Record<string, unknown>

/** Models that take no sampling parameters (a 400 otherwise): Opus 4.7+, every family numbered 5 or up. */
const NO_SAMPLING = /claude-(fable|mythos)|claude-opus-4-[7-9]|claude-[a-z]+-([5-9]|[1-9]\d)\b/
/** Models that think when the request doesn't say (no `thinking` field): their earlier thinking blocks go back too. */
const THINKS_BY_DEFAULT = /claude-(fable|mythos)|claude-[a-z]+-([5-9]|[1-9]\d)\b/

function toAnthropicMessages(req: LlmRequest, withThinking: boolean): { role: 'user' | 'assistant'; content: Block[] }[] {
  const out: { role: 'user' | 'assistant'; content: Block[] }[] = []
  const push = (role: 'user' | 'assistant', blocks: Block[]): void => {
    const last = out[out.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else out.push({ role, content: blocks })
  }
  for (const m of req.messages) {
    if (m.role === 'system') {
      push('user', [{ type: 'text', text: m.content }])
    } else if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }])
    } else if (m.role === 'assistant') {
      const blocks: Block[] = []
      // Thinking blocks go first, exactly as they came (signatures included).
      if (withThinking) {
        for (const t of m.thinkingBlocks ?? []) {
          if (t.redacted) blocks.push({ type: 'redacted_thinking', data: t.redacted })
          else if (t.signature) blocks.push({ type: 'thinking', thinking: t.thinking ?? '', signature: t.signature })
        }
      }
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const t of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.args })
      if (blocks.length) push('assistant', blocks)
    } else {
      const blocks: Block[] = []
      for (const p of m.images ?? []) {
        const { mime, base64 } = imageData(p)
        blocks.push({ type: 'image', source: { type: 'base64', media_type: mime, data: base64 } })
      }
      blocks.push({ type: 'text', text: m.content || '…' })
      push('user', blocks)
    }
  }
  if (!out.length || out[0].role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: 'Begin.' }] })
  return out
}

/** A Claude model's output cap: the Models API's, else the known one (`@shared/context`), else 64k for 4.5 and older. */
export function claudeOutputCap(model: string, maxOutput?: number): number {
  return maxOutput ?? knownOutput(model) ?? (/haiku-4|claude-3|-4-[0-5]\b|-4-[0-5]-|-4-\d{8}/.test(model) ? 64000 : 128000)
}

/**
 * The thinking part of a request for this model and effort (exported for the protocol tests). The room it adds on top
 * of the reply is `@shared/llm-params` thinkingRoom's; every branch stays under the output cap. `budget` = an exact
 * `budget_tokens` (models that take one).
 */
export function anthropicThinking(
  model: string,
  effort: ThinkingEffort | undefined,
  maxTokens: number,
  maxOutput?: number,
  budget?: number
): { thinking?: Block; outputConfig?: Block; maxTokens: number; thinkingOn: boolean } {
  const cap = claudeOutputCap(model, maxOutput)
  const fit = (n: number): number => Math.min(cap, n)
  if (!effort) return { maxTokens: fit(maxTokens), thinkingOn: THINKS_BY_DEFAULT.test(model) }
  if (CLAUDE_ADAPTIVE.test(model)) {
    if (effort === 'off') {
      if (CLAUDE_ALWAYS_THINKS.test(model)) return { outputConfig: { effort: 'low' }, maxTokens: fit(maxTokens + ANTHROPIC_HEADROOM.low), thinkingOn: true }
      if (/claude-sonnet-5-5/.test(model)) return { thinking: { type: 'between_tools' }, outputConfig: { effort: 'low' }, maxTokens: fit(maxTokens), thinkingOn: false }
      return { thinking: { type: 'disabled' }, maxTokens: fit(maxTokens), thinkingOn: false }
    }
    return { thinking: { type: 'adaptive', display: 'summarized' }, outputConfig: { effort }, maxTokens: fit(maxTokens + ANTHROPIC_HEADROOM[effort]), thinkingOn: true }
  }
  if (CLAUDE_BUDGET.test(model)) {
    if (effort === 'off') return { maxTokens: fit(maxTokens), thinkingOn: false }
    // budget_tokens: at least 1024, and under max_tokens.
    const tokens = Math.min(Math.max(1024, budget ? clampBudget(budget) : ANTHROPIC_BUDGET[effort]), cap - 1024)
    return { thinking: { type: 'enabled', budget_tokens: tokens }, maxTokens: fit(tokens + Math.max(maxTokens, 1)), thinkingOn: true }
  }
  return { maxTokens: fit(maxTokens), thinkingOn: false }
}

/** anthropic-ratelimit-* response headers. */
function rateLimitsOf(h: Headers): LlmRateLimits | undefined {
  const pick = (what: 'requests' | 'tokens'): LlmRateLimits['requests'] => {
    const n = (k: string): number | undefined => {
      const v = Number(h.get(`anthropic-ratelimit-${what}-${k}`))
      return h.get(`anthropic-ratelimit-${what}-${k}`) !== null && Number.isFinite(v) ? v : undefined
    }
    const limit = n('limit')
    const remaining = n('remaining')
    if (limit === undefined && remaining === undefined) return undefined
    return { limit, remaining, reset: h.get(`anthropic-ratelimit-${what}-reset`) ?? undefined }
  }
  const requests = pick('requests')
  const tokens = pick('tokens')
  return requests || tokens ? { ...(requests ? { requests } : {}), ...(tokens ? { tokens } : {}) } : undefined
}

/** Models that refused temperature + top_p together — learned from their first 400, then top_p is left out. */
const noTopP = new Set<string>()

/** The request body (exported for the protocol tests). `drop`: what an earlier 400 ruled out (`cap` = a max_tokens it said fits). */
export function anthropicBody(req: LlmRequest, drop: { topP?: boolean; sampling?: boolean; thinking?: boolean; cap?: number } = {}, maxOutput?: number): Record<string, unknown> {
  let system = req.system ?? ''
  if (req.json) system += '\n\nRespond with a single JSON object only, no prose and no code fences.'
  const out = drop.cap ? Math.min(drop.cap, maxOutput ?? Infinity) : maxOutput
  const t = drop.thinking ? { maxTokens: Math.min(req.maxTokens ?? 1024, claudeOutputCap(req.model, out)), thinkingOn: false } : anthropicThinking(req.model, req.effort, req.maxTokens ?? 1024, out, req.thinkingBudget)
  const body: Record<string, unknown> = {
    model: req.model,
    max_tokens: t.maxTokens,
    messages: toAnthropicMessages(req, t.thinkingOn),
    stream: true
  }
  if ('thinking' in t && t.thinking) body.thinking = t.thinking
  if ('outputConfig' in t && t.outputConfig) body.output_config = t.outputConfig
  if (system.trim()) body.system = system.trim()
  const sampling = !drop.sampling && !NO_SAMPLING.test(req.model)
  if (sampling) {
    // With thinking on: no temperature / top_k, and top_p only between 0.95 and 1.
    if (!t.thinkingOn && req.temperature !== undefined) body.temperature = Math.max(0, Math.min(1, req.temperature))
    if (req.topP !== undefined && req.topP < 1 && !drop.topP && !noTopP.has(req.model) && (!t.thinkingOn || req.topP >= 0.95)) body.top_p = req.topP
    if (!t.thinkingOn && req.topK !== undefined && req.topK > 0) body.top_k = Math.round(req.topK)
  }
  if (!drop.sampling && req.stop?.length) body.stop_sequences = req.stop
  if (req.tools?.length) body.tools = req.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }))
  return body
}

export async function streamAnthropic(
  c: LlmConnector,
  key: string | undefined,
  req: LlmRequest,
  onDelta: (t: string) => void,
  signal: AbortSignal,
  onReasoning?: (t: string) => void
): Promise<LlmResult> {
  const maxOutput = c.models?.find((m) => m.id === req.model)?.maxOutput ?? learnedCap(c.id, req.model)
  let sent = 0
  const send = async (drop: Parameters<typeof anthropicBody>[1]): Promise<Response> => {
    const body = anthropicBody(req, drop, maxOutput)
    sent = typeof body.max_tokens === 'number' ? body.max_tokens : 0
    const res = await fetchRetry(`${baseUrl(c)}/v1/messages`, { method: 'POST', headers: headers(key), body: JSON.stringify(body), signal }, { name: c.name })
    await ensureOk(res, 'Anthropic request')
    return res
  }

  // A 400 naming the output cap (or a context overflow): once more with a max_tokens that fits. One about another part:
  // try without it (top_p, then sampling, then thinking), as the other backends do.
  let res: Response
  const drop: { topP?: boolean; sampling?: boolean; thinking?: boolean; cap?: number } = {}
  for (let attempt = 0; ; attempt++) {
    try {
      res = await send(drop)
      break
    } catch (err) {
      if (attempt >= 4 || !(err instanceof HttpError) || err.status !== 400) throw err
      const msg = err.message
      const cap = drop.cap ? undefined : capFromError(msg)
      const room = drop.cap ? undefined : roomFromError(msg)
      if (cap && cap < sent) {
        learnCap(c.id, req.model, cap)
        drop.cap = cap
        continue
      }
      if (room && room < sent) {
        drop.cap = room
        continue
      }
      if (!isParamError(err)) throw err
      if (/thinking|effort|output_config|budget/i.test(msg) && !drop.thinking) drop.thinking = true
      else if (/top_p/i.test(msg) && !drop.topP) {
        drop.topP = true
        noTopP.add(req.model)
      } else if (!drop.sampling) drop.sampling = true
      else if (!drop.thinking) drop.thinking = true
      else throw err
    }
  }

  let text = ''
  let stopReason: string | undefined
  const usage: LlmUsage = { input: 0, output: 0, reported: false }
  const tools = new Map<number, { id: string; name: string; json: string }>()
  const thinking = new Map<number, LlmThinkingBlock>()
  for await (const ev of sseEvents(res.body!)) {
    let j: {
      type: string
      index?: number
      message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } }
      usage?: { output_tokens?: number; input_tokens?: number }
      content_block?: { type: string; id?: string; name?: string; data?: string; thinking?: string; signature?: string }
      delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string }
      error?: { message?: string }
    }
    try {
      j = JSON.parse(ev.data)
    } catch {
      continue
    }
    if (j.type === 'error') throw new Error(j.error?.message ?? 'Anthropic stream error')
    if (j.type === 'message_start' && j.message?.usage) {
      const u = j.message.usage
      usage.input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
      if (u.cache_read_input_tokens) usage.cached = u.cache_read_input_tokens
      usage.output = u.output_tokens ?? 0
      usage.reported = true
    } else if (j.type === 'content_block_start' && j.content_block?.type === 'tool_use') {
      tools.set(j.index ?? 0, { id: j.content_block.id ?? '', name: j.content_block.name ?? '', json: '' })
    } else if (j.type === 'content_block_start' && j.content_block?.type === 'thinking') {
      thinking.set(j.index ?? 0, { thinking: j.content_block.thinking ?? '', signature: j.content_block.signature ?? '' })
    } else if (j.type === 'content_block_start' && j.content_block?.type === 'redacted_thinking') {
      thinking.set(j.index ?? 0, { redacted: j.content_block.data ?? '' })
    } else if (j.type === 'content_block_delta') {
      if (j.delta?.type === 'text_delta' && j.delta.text) {
        text += j.delta.text
        onDelta(j.delta.text)
      } else if (j.delta?.type === 'thinking_delta' && j.delta.thinking) {
        const b = thinking.get(j.index ?? 0)
        if (b) b.thinking = (b.thinking ?? '') + j.delta.thinking
        onReasoning?.(j.delta.thinking)
      } else if (j.delta?.type === 'signature_delta' && j.delta.signature) {
        const b = thinking.get(j.index ?? 0)
        if (b) b.signature = (b.signature ?? '') + j.delta.signature
      } else if (j.delta?.type === 'input_json_delta') {
        const t = tools.get(j.index ?? 0)
        if (t) t.json += j.delta.partial_json ?? ''
      }
    } else if (j.type === 'message_delta') {
      if (j.delta?.stop_reason) stopReason = j.delta.stop_reason
      if (typeof j.usage?.output_tokens === 'number') {
        usage.output = j.usage.output_tokens
        usage.reported = true
      }
    }
  }

  // Cut off at max_tokens (or the context window's end): a tool call whose input doesn't parse was still being written.
  const cut = stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded'
  const toolCalls: LlmToolCall[] = [...tools.values()].map((t) => {
    let args: Record<string, unknown> = {}
    let broken = false
    try {
      args = t.json ? JSON.parse(t.json) : {}
    } catch {
      broken = true
    }
    return { id: t.id, name: t.name, args, ...(cut && broken ? { partial: true as const } : {}) }
  })
  const thinkingBlocks = [...thinking.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b)
  return {
    text,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    stopReason,
    ...(cut ? { cutOff: stopReason === 'max_tokens' ? ('length' as const) : ('context' as const) } : {}),
    usage: usage.reported ? usage : undefined,
    thinkingBlocks: thinkingBlocks.length ? thinkingBlocks : undefined,
    rateLimits: rateLimitsOf(res.headers)
  }
}

/** Models with their context window, output cap and inputs (the Models API reports them). */
export async function listAnthropicModels(c: LlmConnector, key?: string): Promise<LlmModelInfo[]> {
  type Listed = { id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number; capabilities?: { image_input?: { supported?: boolean } } }
  const data: Listed[] = []
  // A page holds 100 at most: a new model mustn't fall off the end.
  for (let after: string | undefined, page = 0; page < 20; page++) {
    const res = await fetchRetry(`${baseUrl(c)}/v1/models?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, { headers: headers(key), signal: AbortSignal.timeout(20_000) }, { name: c.name, busyRetries: 1, refusedRetries: 0 })
    await ensureOk(res, 'Anthropic model list')
    const j = (await res.json()) as { data: Listed[]; has_more?: boolean; last_id?: string | null }
    data.push(...j.data)
    if (!j.has_more || !j.last_id) break
    after = j.last_id
  }
  return data.map((m) => ({
    id: m.id,
    name: m.display_name,
    ...(m.max_input_tokens ? { contextLength: m.max_input_tokens } : {}),
    ...(m.max_tokens ? { maxOutput: m.max_tokens } : {}),
    ...(m.capabilities?.image_input?.supported ? { vision: true } : {})
  }))
}
