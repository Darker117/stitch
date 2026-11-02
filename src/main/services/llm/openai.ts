// OpenAI Chat Completions — also used for OpenRouter, LM Studio, Gemini's
// OpenAI endpoint and any other OpenAI-compatible server.
import type { LlmMessage, LlmRateLimits, LlmRequest, LlmResult, LlmTokenProb, LlmToolCall, LlmUsage } from '@shared/ipc'
import { clampBudget, EFFORT_BUDGET, EFFORT_HEADROOM, isOpenAiReasoning, openAiEffort, SAMPLER_KEYS, supportsParam, type LlmParamKey, type LlmReasoning, type ThinkingEffort } from '@shared/llm-params'
import type { LlmConnector, LlmKind, LlmModelInfo } from '@shared/types'
import { ABLITERATION_MODELS, abliterationEffort, abliterationModel } from '@shared/abliteration'
import { baseUrl, capFromError, ensureOk, HttpError, imageData, isParamError, learnCap, roomFromError, sseEvents } from './common'
import { activityPrompt } from './activity'
import { listLmStudioModels } from './lmstudio'
import { fetchRetry } from '../../net'
import { ResponsesUnavailable, streamResponses, usesResponses } from './responses'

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
    case 'strata':
      return { reasoning_effort: r === 'off' ? 'none' : r === 'on' ? 'medium' : r }
    // Abliteration: On = the model's own default depth (nothing sent).
    case 'abliteration':
      return r === 'on' ? {} : { reasoning_effort: r === 'off' ? 'none' : r }
    default:
      return {}
  }
}

/**
 * Thinking effort in each server's dialect (`@shared/llm-params` effortSupport decided the level is one the model has).
 * On / off models on local servers get enable_thinking (Qwen3-style templates) — their levels are budget-forced.
 * `budget` = an exact thinking budget (OpenRouter takes it as reasoning.max_tokens).
 */
/** LM Studio: does this model list xhigh (undefined = not known — an older LM Studio's list, a model not read yet)? */
function lmXhigh(c: { models?: { id: string; reasoning?: { xhigh?: boolean; options?: unknown[] } }[] }, model: string): boolean | undefined {
  const r = c.models?.find((m) => m.id === model)?.reasoning
  return r ? !!r.xhigh : undefined
}

export function effortFields(kind: LlmKind, model: string, e: ThinkingEffort, budget?: number, xhigh?: boolean): Record<string, unknown> {
  const oss = /gpt-oss/i.test(model)
  switch (kind) {
    // o-series: low / medium / high; GPT-5: minimal for "off", GPT-5.1+: none; xhigh for Max where the model has it.
    case 'openai':
      return { reasoning_effort: openAiEffort(model, e) }
    // Gemini's OpenAI endpoint: none (Flash models) / low / medium / high.
    case 'gemini':
      return { reasoning_effort: e === 'off' ? 'none' : e === 'max' ? 'high' : e }
    // OpenRouter: an effort, or a token budget (an exact one, or 32k for Max — it converts it per provider).
    case 'openrouter':
      if (e !== 'off' && budget) return { reasoning: { max_tokens: clampBudget(budget) } }
      return { reasoning: e === 'off' ? { effort: 'none' } : e === 'max' ? { max_tokens: 32000 } : { effort: e } }
    // LM Studio 0.4.8+: none | minimal | low | medium | high | xhigh (on / off models: none = off, the rest = on).
    case 'lmstudio':
      // Max = xhigh where the model lists it (LM Studio's allowed_options), else its high — with Max's room to think.
      return { reasoning_effort: e === 'off' ? 'none' : e === 'max' || e === 'ultra' ? (xhigh === false ? 'high' : 'xhigh') : e }
    // Strata: none / low / medium / high (its high is the model's xhigh), and an exact budget it ends the thinking at:
    // High stops at High's budget unless one was asked for, Max thinks as long as it needs.
    case 'strata': {
      const cap = budget ?? (e === 'high' ? EFFORT_BUDGET.high : undefined)
      return { reasoning_effort: e === 'off' ? 'none' : e === 'max' || e === 'ultra' ? 'high' : e, ...(e !== 'off' && cap ? { reasoning_budget_tokens: clampBudget(cap) } : {}) }
    }
    // Abliteration: none / low / medium / high / xhigh / max (each model maps them onto its own levels).
    case 'abliteration':
      return { reasoning_effort: abliterationEffort(model, e) }
    // llama-server hands chat_template_kwargs to the Jinja template: gpt-oss reads reasoning_effort, Qwen3-style
    // templates enable_thinking.
    case 'llamacpp':
    case 'openai-compatible':
      return oss ? { chat_template_kwargs: { reasoning_effort: e === 'max' ? 'high' : e === 'off' ? 'low' : e } } : { chat_template_kwargs: { enable_thinking: e !== 'off' } }
    default:
      return {}
  }
}

/** How far a server got reading a long prompt (llama.cpp's `prompt_progress`: Strata sends it when asked). */
export interface PromptProgress {
  total: number
  cache: number
  processed: number
  time_ms: number
}
let promptProgress: ((connectorId: string, p: PromptProgress | null) => void) | undefined
/** services/strata shows it while a long prompt is read (null = the reply has started, or it ended). */
export function setPromptProgressHook(fn: typeof promptProgress): void {
  promptProgress = fn
}

/** Servers that report usage in the stream when asked (`stream_options.include_usage`). */
const USAGE_IN_STREAM = new Set<LlmKind>(['openai', 'gemini', 'lmstudio', 'llamacpp', 'openai-compatible', 'strata', 'abliteration'])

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
  // OpenAI itself: the Responses API (its newer models need it); Chat Completions only when that's missing.
  if (usesResponses(c, req)) {
    try {
      return await streamResponses(c, key, req, onDelta, signal, onReasoning)
    } catch (err) {
      if (!(err instanceof ResponsesUnavailable)) throw err
    }
  }
  const official = c.kind === 'openai'
  // OpenAI's reasoning models refuse temperature / top_p / penalties: they're never sent there.
  const samplers = official && isOpenAiReasoning(req.model) ? {} : samplerFields(c.kind, req)
  // `full` = everything; `lean` = without the samplers (a 400 about one of them keeps the effort); `minimal` = the
  // messages, tools and cap only. `cap` = a max tokens a 400 said fits; `renamed` = the 400 wanted max_completion_tokens.
  let cap = req.maxTokens
  let renamed = official
  // "Your organization must be verified to stream this model": the same request, answered in one piece.
  let streamed = true
  const build = (level: 'full' | 'lean' | 'minimal'): Record<string, unknown> => {
    const minimal = level === 'minimal'
    const body: Record<string, unknown> = { model: req.model, messages: toOpenAiMessages(req), stream: streamed }
    // Thinking still happens on a model whose effort fields were dropped: give it a little room for that.
    const room = minimal && req.effort && req.effort !== 'off' && cap === req.maxTokens ? EFFORT_HEADROOM.low : 0
    if (cap) body[renamed ? 'max_completion_tokens' : 'max_tokens'] = cap + room
    if (!minimal) {
      if (level === 'full') Object.assign(body, samplers)
      if (req.stop?.length) body.stop = req.stop.slice(0, 4)
      if (req.effort) Object.assign(body, effortFields(c.kind, req.model, req.effort, req.thinkingBudget, c.kind === 'lmstudio' ? lmXhigh(c, req.model) : undefined))
      else if (req.reasoning) Object.assign(body, reasoningFields(c.kind, req.reasoning))
      if (USAGE_IN_STREAM.has(c.kind) && streamed) body.stream_options = { include_usage: true }
      // Strata and llama.cpp: how far it is reading a long prompt (a fresh chat's first turn reads tens of thousands of tokens).
      if ((c.kind === 'strata' || c.kind === 'llamacpp') && streamed) body.return_progress = true
    }
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
    }
    // JSON mode: LM Studio only takes 'json_schema' (any object satisfies the open schema); a server that
    // rejects it gets the minimal retry without it (callers parse replies loosely anyway).
    if ((req.json || req.jsonSchema) && !req.tools?.length && !minimal)
      body.response_format = req.jsonSchema
        ? { type: 'json_schema', json_schema: { name: 'reply', schema: req.jsonSchema } }
        : c.kind === 'lmstudio'
          ? { type: 'json_schema', json_schema: { name: 'reply', schema: { type: 'object' } } }
          : { type: 'json_object' }
    if (c.kind === 'openrouter') body.usage = { include: true }
    // The first token's candidates (voice chat's micro-turns read how sure the model is it should stay quiet).
    if (req.firstProbs && !minimal) Object.assign(body, { logprobs: true, top_logprobs: Math.min(20, req.firstProbs) })
    if (req.banTokens?.length && !minimal) body.logit_bias = Object.fromEntries(req.banTokens.map((t) => [String(t), -100]))
    return body
  }

  const send = async (level: 'full' | 'lean' | 'minimal'): Promise<Response> => {
    const res = await fetchRetry(`${baseUrl(c)}/chat/completions`, { method: 'POST', headers: headers(c, key), body: JSON.stringify(build(level)), signal }, { name: c.name })
    await ensureOk(res, `${c.name} request`)
    return res
  }

  // A 400 naming the output cap (or a context overflow): once more with a cap that fits. One about a sampler: without
  // the samplers; about the effort fields or anything else: the minimal request.
  let res: Response
  let level: 'full' | 'lean' | 'minimal' = 'full'
  let capped = false
  for (;;) {
    try {
      res = await send(level)
      break
    } catch (err) {
      // 422 = a schema that refuses a field (FastAPI-style servers — Abliteration's): handled like a 400 about it.
      if (!(err instanceof HttpError) || (err.status !== 400 && err.status !== 422)) throw err
      const msg = err.message
      if (streamed && /verif/i.test(msg) && /stream/i.test(msg)) {
        streamed = false
        continue
      }
      const fits = capped ? undefined : (capFromError(msg) ?? roomFromError(msg))
      if (fits && cap && fits < cap) {
        if (capFromError(msg)) learnCap(c.id, req.model, fits)
        cap = fits
        capped = true
        continue
      }
      if (!isParamError(err) || level === 'minimal') throw err
      if (/max_tokens[\s\S]*?(not supported|unsupported|max_completion_tokens)/i.test(msg)) renamed = true
      level = level === 'full' && Object.keys(samplers).length && !/reasoning|effort|thinking|chat_template_kwargs/i.test(msg) ? 'lean' : 'minimal'
    }
  }

  let text = ''
  let stopReason: string | undefined
  let usage: LlmUsage | undefined
  let firstTokens: LlmTokenProb[] | undefined
  const rateLimits = rateLimitsOf(res.headers)
  const calls = new Map<number, { id: string; name: string; args: string }>()
  let reading = c.kind === 'strata'
  if (!streamed) {
    const j = (await res.json()) as {
      choices?: { message?: { content?: string | null; reasoning_content?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }
    }
    const ch = j.choices?.[0]
    if (ch?.message?.reasoning_content) onReasoning?.(ch.message.reasoning_content)
    if (ch?.message?.content) {
      text = ch.message.content
      onDelta(text)
    }
    ;(ch?.message?.tool_calls ?? []).forEach((t, i) => calls.set(i, { id: t.id ?? '', name: t.function?.name ?? '', args: t.function?.arguments ?? '' }))
    stopReason = ch?.finish_reason
    if (j.usage && typeof j.usage.prompt_tokens === 'number') usage = { input: j.usage.prompt_tokens, output: j.usage.completion_tokens ?? 0, ...(j.usage.completion_tokens_details?.reasoning_tokens ? { reasoning: j.usage.completion_tokens_details.reasoning_tokens } : {}), reported: true }
  }
  for await (const ev of streamed ? sseEvents(res.body!) : []) {
    if (ev.data === '[DONE]') break
    let j: {
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number }; prompt_tokens_details?: { cached_tokens?: number } } | null
      choices?: {
        delta?: { content?: string; reasoning?: string; reasoning_content?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }
        finish_reason?: string
        logprobs?: { content?: { id?: number; token?: string; logprob?: number; top_logprobs?: { id?: number; token?: string; logprob?: number }[] }[] | null } | null
      }[]
      error?: { message?: string }
    }
    try {
      j = JSON.parse(ev.data)
    } catch {
      continue
    }
    if (j.error) throw new Error(j.error.message ?? 'Stream error')
    const pp = (j as { prompt_progress?: PromptProgress }).prompt_progress
    if (pp && typeof pp.total === 'number') {
      promptProgress?.(c.id, pp)
      activityPrompt(pp)
    }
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
    if (reading && (d?.content || d?.reasoning_content || d?.reasoning || d?.tool_calls?.length)) {
      reading = false
      promptProgress?.(c.id, null)
    }
    const thought = d?.reasoning_content ?? d?.reasoning
    if (thought) onReasoning?.(thought)
    if (req.firstProbs && !firstTokens && d?.content) {
      const tok = choice.logprobs?.content?.[0]
      const top = tok?.top_logprobs?.length ? tok.top_logprobs : tok ? [tok] : []
      const list = top.filter((t) => typeof t.token === 'string' && typeof t.logprob === 'number').map((t) => ({ token: t.token!, logprob: t.logprob!, ...(typeof t.id === 'number' ? { id: t.id } : {}) }))
      if (list.length) firstTokens = list
    }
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

  // Cut off at the token limit: a call whose arguments don't parse was still being written.
  const cut = stopReason === 'length'
  const toolCalls: LlmToolCall[] = [...calls.values()].map((t, i) => {
    let args: Record<string, unknown> = {}
    let broken = false
    try {
      args = t.args ? JSON.parse(t.args) : {}
    } catch {
      args = { _raw: t.args }
      broken = true
    }
    return { id: t.id || `call_${i}`, name: t.name, args, ...(cut && broken ? { partial: true as const } : {}) }
  })
  return { text, toolCalls: toolCalls.length ? toolCalls : undefined, stopReason, usage, rateLimits, ...(cut ? { cutOff: 'length' as const } : {}), ...(firstTokens ? { firstTokens } : {}) }
}

/** Sampler names in providers' model lists (OpenRouter, Abliteration) → Stitch's. */
const LISTED_SAMPLERS: Record<string, LlmParamKey> = {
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
const listedSamplers = (sp: string[]): LlmParamKey[] => sp.map((p) => LISTED_SAMPLERS[p]).filter((k): k is LlmParamKey => !!k)

/** OpenRouter lists the parameters, inputs and output cap of each model. */
function openRouterCaps(m: { supported_parameters?: string[]; architecture?: { input_modalities?: string[] }; top_provider?: { max_completion_tokens?: number | null } }): Partial<LlmModelInfo> {
  const sp = m.supported_parameters
  const out = m.top_provider?.max_completion_tokens
  const maxOutput = typeof out === 'number' && out > 0 ? { maxOutput: out } : {}
  if (!sp?.length) return maxOutput
  return {
    samplers: listedSamplers(sp),
    reasoning: sp.includes('reasoning') ? { options: ['off', 'on'] } : undefined,
    toolUse: sp.includes('tools'),
    vision: m.architecture?.input_modalities?.includes('image'),
    ...maxOutput
  }
}

interface AbliterationListed {
  id: string
  display_name?: string
  context_length?: number
  max_output_length?: number
  input_modalities?: string[]
  supported_sampling_parameters?: string[]
  access?: { available?: boolean; missing_requirements?: string[] }
}

/**
 * Abliteration's list says each model's context, reply cap, inputs and samplers; `@shared/abliteration` fills in what
 * it leaves out. Every model there thinks and calls tools.
 */
function abliterationCaps(m: AbliterationListed): LlmModelInfo {
  const known = abliterationModel(m.id)
  const sp = m.supported_sampling_parameters
  const locked = m.access?.available === false
  const note = locked
    ? `Not open to this key yet${m.access?.missing_requirements?.length ? ` — needs ${m.access.missing_requirements.join(', ')}` : ''}`
    : known?.deprecated
      ? 'Deprecated — kept for older setups'
      : undefined
  return {
    id: m.id,
    name: m.display_name || known?.name,
    contextLength: m.context_length || known?.contextLength,
    maxOutput: m.max_output_length || known?.maxOutput,
    vision: m.input_modalities ? m.input_modalities.includes('image') : known?.vision,
    toolUse: true,
    thinks: true,
    ...(sp?.length ? { samplers: listedSamplers(sp) } : {}),
    ...(note ? { description: note } : {})
  }
}

/** The models Abliteration has, when its list can't be read (offline, a hiccup): the picker still shows them. */
const ABLITERATION_LIST: LlmModelInfo[] = ABLITERATION_MODELS.map((m) => abliterationCaps({ id: m.id })).sort((a, b) => a.id.localeCompare(b.id))

// Only what can't answer in text at all: search and computer-use models are listed like any other.
const NON_CHAT = /embed|whisper|tts|dall-e|davinci|babbage|moderation|image|audio|transcribe|realtime|sora/i

export async function listOpenAiModels(c: LlmConnector, key?: string): Promise<LlmModelInfo[]> {
  // LM Studio's v1 API: every downloaded model with its maximum context and capabilities.
  if (c.kind === 'lmstudio') {
    const v1 = await listLmStudioModels(c, key)
    if (v1) return v1
    try {
      const root = baseUrl(c).replace(/\/v1$/, '')
      const res = await fetch(`${root}/api/v0/models`, { headers: headers(c, key), signal: AbortSignal.timeout(10_000) })
      if (res.ok) {
        const j = (await res.json()) as { data: { id: string; type?: string; max_context_length?: number }[] }
        return j.data.filter((m) => m.type !== 'embeddings').map((m) => ({ id: m.id, contextLength: m.max_context_length }))
      }
    } catch {
      /* fall through */
    }
  }
  if (c.kind === 'abliteration') {
    try {
      const res = await fetchRetry(`${baseUrl(c)}/models`, { headers: headers(c, key), signal: AbortSignal.timeout(20_000) }, { name: c.name, busyRetries: 1, refusedRetries: 0 })
      await ensureOk(res, `${c.name} model list`)
      const j = (await res.json()) as { data?: AbliterationListed[] }
      const listed = (j.data ?? []).filter((m) => typeof m?.id === 'string').map(abliterationCaps)
      if (listed.length) return listed.sort((a, b) => a.id.localeCompare(b.id))
    } catch (err) {
      // A key it refuses (or none) is the user's to fix: say so. An outage or a hiccup: the models it's known to have.
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) throw err
      console.warn(`[llm] ${c.name}: its model list couldn't be read — showing the models it's known to have.`, err instanceof Error ? err.message : err)
    }
    return ABLITERATION_LIST
  }
  const res = await fetchRetry(`${baseUrl(c)}/models`, { headers: headers(c, key), signal: AbortSignal.timeout(20_000) }, { name: c.name, busyRetries: 1, refusedRetries: 0 })
  await ensureOk(res, `${c.name} model list`)
  const j = (await res.json()) as {
    data?: {
      id: string
      name?: string
      context_length?: number
      description?: string
      supported_parameters?: string[]
      architecture?: { input_modalities?: string[] }
      top_provider?: { max_completion_tokens?: number | null }
      /** Strata / llama.cpp router: the loaded context. */
      meta?: { n_ctx?: number }
    }[]
  }
  let models: LlmModelInfo[] = (j.data ?? []).map((m) => ({
    id: c.kind === 'gemini' ? m.id.replace(/^models\//, '') : m.id,
    name: m.name,
    contextLength: m.context_length ?? m.meta?.n_ctx,
    description: m.description?.slice(0, 200),
    ...(c.kind === 'openrouter' ? openRouterCaps(m) : {}),
    // Strata elsewhere (another PC): it thinks, takes tools, and pictures when its encoder is on.
    ...(c.kind === 'strata' ? { thinks: true, toolUse: true, vision: !!m.architecture?.input_modalities?.includes('image') } : {})
  }))
  if (c.kind === 'openai' || c.kind === 'gemini') models = models.filter((m) => !NON_CHAT.test(m.id))
  return models.sort((a, b) => a.id.localeCompare(b.id))
}
