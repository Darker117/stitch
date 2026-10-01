// OpenAI Chat Completions — also used for OpenRouter, LM Studio, Gemini's
// OpenAI endpoint and any other OpenAI-compatible server.
import type { LlmMessage, LlmRateLimits, LlmRequest, LlmResult, LlmToolCall, LlmUsage } from '@shared/ipc'
import { SAMPLER_KEYS, supportsParam, type LlmParamKey, type LlmReasoning, type ThinkingEffort } from '@shared/llm-params'
import type { LlmConnector, LlmKind, LlmModelInfo } from '@shared/types'
import { baseUrl, ensureOk, imageData, isParamError, sseEvents } from './common'
import { listLmStudioModels } from './lmstudio'

function headers(c: LlmConnector, key?: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) h.Authorization = `Bearer ${key}`
  if (c.kind === 'openrouter') {
    h['HTTP-Referer'] = 'https://github.com/stitch-app'
    h['X-Title'] = 'Stitch'
  }
  return h
}

export function toOpenAiMessages(req: LlmRequest): unknown[] {
  const out: unknown[] = []
  if (req.system) out.push({ role: 'system', content: req.system })
  for (const m of req.messages as LlmMessage[]) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content })
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } }))
      })
    } else if (m.images?.length && m.role === 'user') {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: m.content },
          ...m.images.map((p) => {
            const { mime, base64 } = imageData(p)
            return { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } }
          })
        ]
      })
    } else {
      out.push({ role: m.role, content: m.content })
    }
  }
  return out
}

/** OpenAI-style / llama.cpp field name for each parameter. */
const NAMES: Record<LlmParamKey, string> = {
  temperature: 'temperature',
  topP: 'top_p',
  topK: 'top_k',
  minP: 'min_p',
  typicalP: 'typical_p',
  topA: 'top_a',
  topNSigma: 'top_n_sigma',
  repeatPenalty: 'repeat_penalty',
  repeatLastN: 'repeat_last_n',
  presencePenalty: 'presence_penalty',
  frequencyPenalty: 'frequency_penalty',
  seed: 'seed',
  mirostat: 'mirostat',
  mirostatTau: 'mirostat_tau',
  mirostatEta: 'mirostat_eta',
  dryMultiplier: 'dry_multiplier',
  dryBase: 'dry_base',
  dryAllowedLength: 'dry_allowed_length',
  dryPenaltyLastN: 'dry_penalty_last_n',
  xtcProbability: 'xtc_probability',
  xtcThreshold: 'xtc_threshold'
}

const INTEGER = new Set<LlmParamKey>(['topK', 'seed', 'repeatLastN', 'mirostat', 'dryAllowedLength', 'dryPenaltyLastN'])

/** The request's samplers under this kind's field names — only what the kind accepts (`llm-params.ts`). */
export function samplerFields(kind: LlmKind, req: LlmRequest): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of ['temperature', 'topP', 'topK', ...SAMPLER_KEYS] as LlmParamKey[]) {
    const v = req[k]
    if (typeof v !== 'number' || !Number.isFinite(v) || !supportsParam(kind, k)) continue
    if (k === 'repeatPenalty' && kind === 'openrouter') out.repetition_penalty = v
    else if (k === 'topNSigma') out.top_n_sigma = v > 0 ? v : -1
    else out[NAMES[k]] = INTEGER.has(k) ? Math.round(v) : v
    // Generic servers disagree on the name: vLLM, TabbyAPI and text-generation-webui read repetition_penalty.
    if (k === 'repeatPenalty' && kind === 'openai-compatible') out.repetition_penalty = v
  }
  return out
}

/** Thinking on/off in each server's dialect. */
export function reasoningFields(kind: LlmKind, r: LlmReasoning): Record<string, unknown> {
  switch (kind) {
    // LM Studio 0.4.8+: reasoning_effort (none | minimal | low | medium | high | xhigh).
    case 'lmstudio':
      return { reasoning_effort: r === 'off' ? 'none' : r === 'on' ? 'medium' : r }
    case 'openrouter':
      return { reasoning: r === 'off' ? { effort: 'none' } : r === 'on' ? { enabled: true } : { effort: r } }
    // llama-server hands chat_template_kwargs to the model's Jinja template (Qwen3-style enable_thinking).
    case 'llamacpp':
      return { chat_template_kwargs: { enable_thinking: r !== 'off' }, ...(r === 'low' || r === 'medium' || r === 'high' ? { reasoning_effort: r } : {}) }
    default:
      return {}
  }
}

/**
 * Thinking effort in each server's dialect (`@shared/llm-params` effortSupport decided the level is one the model has).
 * On / off models on local servers get enable_thinking (Qwen3-style templates) — their levels are budget-forced.
 */
export function effortFields(kind: LlmKind, model: string, e: ThinkingEffort): Record<string, unknown> {
  const oss = /gpt-oss/i.test(model)
  switch (kind) {
    // o-series: low / medium / high; GPT-5: minimal for "off".
    case 'openai':
      return { reasoning_effort: e === 'off' ? 'minimal' : e === 'max' ? 'high' : e }
    // Gemini's OpenAI endpoint: none (Flash models) / low / medium / high.
    case 'gemini':
      return { reasoning_effort: e === 'off' ? 'none' : e === 'max' ? 'high' : e }
    // OpenRouter: an effort, or a token budget for Max (it converts it per provider).
    case 'openrouter':
      return { reasoning: e === 'off' ? { effort: 'none' } : e === 'max' ? { max_tokens: 32000 } : { effort: e } }
    // LM Studio 0.4.8+: none | minimal | low | medium | high | xhigh (on / off models: none = off, the rest = on).
    case 'lmstudio':
      return { reasoning_effort: e === 'off' ? 'none' : e === 'max' ? 'xhigh' : e }
    // llama-server hands chat_template_kwargs to the Jinja template: gpt-oss reads reasoning_effort, Qwen3-style
    // templates enable_thinking.
    case 'llamacpp':
    case 'openai-compatible':
      return oss ? { chat_template_kwargs: { reasoning_effort: e === 'max' ? 'high' : e === 'off' ? 'low' : e } } : { chat_template_kwargs: { enable_thinking: e !== 'off' } }
    default:
      return {}
  }
}

/** Servers that report usage in the stream when asked (`stream_options.include_usage`). */
const USAGE_IN_STREAM = new Set<LlmKind>(['openai', 'gemini', 'lmstudio', 'llamacpp', 'openai-compatible'])

/** x-ratelimit-* response headers (OpenAI and servers that copy them). */
export function rateLimitsOf(h: Headers): LlmRateLimits | undefined {
  const num = (k: string): number | undefined => {
    const v = h.get(k)
    const n = v === null ? NaN : Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  const pick = (what: 'requests' | 'tokens'): LlmRateLimits['requests'] => {
    const limit = num(`x-ratelimit-limit-${what}`)
    const remaining = num(`x-ratelimit-remaining-${what}`)
    if (limit === undefined && remaining === undefined) return undefined
    return { limit, remaining, reset: h.get(`x-ratelimit-reset-${what}`) ?? undefined }
  }
  const requests = pick('requests')
  const tokens = pick('tokens')
  return requests || tokens ? { ...(requests ? { requests } : {}), ...(tokens ? { tokens } : {}) } : undefined
}

export async function streamOpenAi(
  c: LlmConnector,
  key: string | undefined,
  req: LlmRequest,
  onDelta: (t: string) => void,
  signal: AbortSignal,
  onReasoning?: (t: string) => void
): Promise<LlmResult> {
  const build = (minimal: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = { model: req.model, messages: toOpenAiMessages(req), stream: true }
    const official = c.kind === 'openai'
    if (req.maxTokens) body[official || minimal ? 'max_completion_tokens' : 'max_tokens'] = req.maxTokens
    if (!minimal) {
      Object.assign(body, samplerFields(c.kind, req))
      if (req.stop?.length) body.stop = req.stop.slice(0, 4)
      if (req.effort) Object.assign(body, effortFields(c.kind, req.model, req.effort))
      else if (req.reasoning) Object.assign(body, reasoningFields(c.kind, req.reasoning))
      if (USAGE_IN_STREAM.has(c.kind)) body.stream_options = { include_usage: true }
    }
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    }
    // JSON mode: LM Studio only takes 'json_schema' (any object satisfies the open schema); a server that
    // rejects it gets the minimal retry without it (callers parse replies loosely anyway).
    if (req.json && !req.tools?.length && !minimal)
      body.response_format = c.kind === 'lmstudio' ? { type: 'json_schema', json_schema: { name: 'reply', schema: { type: 'object' } } } : { type: 'json_object' }
    if (c.kind === 'openrouter') body.usage = { include: true }
    return body
  }

  const send = async (minimal: boolean): Promise<Response> => {
    const res = await fetch(`${baseUrl(c)}/chat/completions`, {
      method: 'POST',
      headers: headers(c, key),
      body: JSON.stringify(build(minimal)),
      signal
    })
    await ensureOk(res, `${c.name} request`)
    return res
  }

  let res: Response
  try {
    res = await send(false)
  } catch (err) {
    if (!isParamError(err)) throw err
    res = await send(true)
  }

  let text = ''
  let stopReason: string | undefined
  let usage: LlmUsage | undefined
  const rateLimits = rateLimitsOf(res.headers)
  const calls = new Map<number, { id: string; name: string; args: string }>()
  for await (const ev of sseEvents(res.body!)) {
    if (ev.data === '[DONE]') break
    let j: {
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number }; prompt_tokens_details?: { cached_tokens?: number } } | null
      choices?: {
        delta?: { content?: string; reasoning?: string; reasoning_content?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }
        finish_reason?: string
      }[]
      error?: { message?: string }
    }
    try {
      j = JSON.parse(ev.data)
    } catch {
      continue
    }
    if (j.error) throw new Error(j.error.message ?? 'Stream error')
    if (j.usage && typeof j.usage.prompt_tokens === 'number') {
      usage = {
        input: j.usage.prompt_tokens,
        output: j.usage.completion_tokens ?? 0,
        ...(j.usage.completion_tokens_details?.reasoning_tokens ? { reasoning: j.usage.completion_tokens_details.reasoning_tokens } : {}),
        ...(j.usage.prompt_tokens_details?.cached_tokens ? { cached: j.usage.prompt_tokens_details.cached_tokens } : {}),
        reported: true
      }
    }
    const choice = j.choices?.[0]
    if (!choice) continue
    const d = choice.delta
    const thought = d?.reasoning_content ?? d?.reasoning
    if (thought) onReasoning?.(thought)
    if (d?.content) {
      text += d.content
      onDelta(d.content)
    }
    for (const tc of d?.tool_calls ?? []) {
      const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' }
      if (tc.id) cur.id = tc.id
      if (tc.function?.name) cur.name += tc.function.name
      if (tc.function?.arguments) cur.args += tc.function.arguments
      calls.set(tc.index, cur)
    }
    if (choice.finish_reason) stopReason = choice.finish_reason
  }

  const toolCalls: LlmToolCall[] = [...calls.values()].map((t, i) => {
    let args: Record<string, unknown> = {}
    try {
      args = t.args ? JSON.parse(t.args) : {}
    } catch {
      args = { _raw: t.args }
    }
    return { id: t.id || `call_${i}`, name: t.name, args }
  })
  return { text, toolCalls: toolCalls.length ? toolCalls : undefined, stopReason, usage, rateLimits }
}

/** OpenRouter lists the parameters and inputs each model takes. */
function openRouterCaps(m: { supported_parameters?: string[]; architecture?: { input_modalities?: string[] } }): Partial<LlmModelInfo> {
  const sp = m.supported_parameters
  if (!sp?.length) return {}
  const names: Record<string, LlmParamKey> = {
    temperature: 'temperature',
    top_p: 'topP',
    top_k: 'topK',
    min_p: 'minP',
    top_a: 'topA',
    repetition_penalty: 'repeatPenalty',
    presence_penalty: 'presencePenalty',
    frequency_penalty: 'frequencyPenalty',
    seed: 'seed'
  }
  return {
    samplers: sp.map((p) => names[p]).filter((k): k is LlmParamKey => !!k),
    reasoning: sp.includes('reasoning') ? { options: ['off', 'on'] } : undefined,
    toolUse: sp.includes('tools'),
    vision: m.architecture?.input_modalities?.includes('image')
  }
}

const NON_CHAT = /embed|whisper|tts|dall-e|davinci|babbage|moderation|image|audio|transcribe|realtime|search|sora|computer-use/i

export async function listOpenAiModels(c: LlmConnector, key?: string): Promise<LlmModelInfo[]> {
  // LM Studio's v1 API: every downloaded model with its maximum context and capabilities.
  if (c.kind === 'lmstudio') {
    const v1 = await listLmStudioModels(c, key)
    if (v1) return v1
    try {
      const root = baseUrl(c).replace(/\/v1$/, '')
      const res = await fetch(`${root}/api/v0/models`, { headers: headers(c, key) })
      if (res.ok) {
        const j = (await res.json()) as { data: { id: string; type?: string; max_context_length?: number }[] }
        return j.data.filter((m) => m.type !== 'embeddings').map((m) => ({ id: m.id, contextLength: m.max_context_length }))
      }
    } catch {
      /* fall through */
    }
  }
  const res = await fetch(`${baseUrl(c)}/models`, { headers: headers(c, key) })
  await ensureOk(res, `${c.name} model list`)
  const j = (await res.json()) as {
    data?: { id: string; name?: string; context_length?: number; description?: string; supported_parameters?: string[]; architecture?: { input_modalities?: string[] } }[]
  }
  let models: LlmModelInfo[] = (j.data ?? []).map((m) => ({
    id: c.kind === 'gemini' ? m.id.replace(/^models\//, '') : m.id,
    name: m.name,
    contextLength: m.context_length,
    description: m.description?.slice(0, 200),
    ...(c.kind === 'openrouter' ? openRouterCaps(m) : {})
  }))
  if (c.kind === 'openai' || c.kind === 'gemini') models = models.filter((m) => !NON_CHAT.test(m.id))
  return models.sort((a, b) => a.id.localeCompare(b.id))
}
