// Ollama native chat API (gives us num_ctx and top_k, which /v1 doesn't).
import type { LlmRequest, LlmResult, LlmToolCall, LlmUsage } from '@shared/ipc'
import { SAMPLER_KEYS, supportsParam, type LlmParamKey, type ThinkingEffort } from '@shared/llm-params'
import type { LlmConnector, LlmModelInfo } from '@shared/types'
import { baseUrl, ensureOk, HttpError, imageData, isParamError, ndjson } from './common'
import { fetchRetry } from '../../net'

/** Ollama option name for each sampler it takes (`llm-params.ts` PARAM_SUPPORT.ollama). */
const OPTION: Partial<Record<LlmParamKey, string>> = {
  temperature: 'temperature',
  topP: 'top_p',
  topK: 'top_k',
  minP: 'min_p',
  typicalP: 'typical_p',
  repeatPenalty: 'repeat_penalty',
  repeatLastN: 'repeat_last_n',
  presencePenalty: 'presence_penalty',
  frequencyPenalty: 'frequency_penalty',
  seed: 'seed',
  mirostat: 'mirostat',
  mirostatTau: 'mirostat_tau',
  mirostatEta: 'mirostat_eta'
}

/** The context each model was last loaded with, per connector + model (Ollama reloads a model whenever num_ctx changes). */
const loadedCtx = new Map<string, number>()
const ctxKey = (c: LlmConnector, model: string): string => `${c.id}::${model}`

/**
 * num_ctx for a request: a length the user chose, as is; an automatic one (`contextAuto`) never smaller than what the
 * model is already loaded with — up to `window` — so it isn't reloaded to shrink; none (side requests: titles, helpers)
 * = what it's loaded with, when Stitch loaded it.
 */
export function ollamaNumCtx(c: LlmConnector, req: Pick<LlmRequest, 'model' | 'contextLength' | 'contextAuto'>, window?: number): number | undefined {
  const k = ctxKey(c, req.model)
  const was = loadedCtx.get(k)
  if (!req.contextLength) return was
  let n = req.contextLength
  if (req.contextAuto && was && was > n && (!window || was <= window)) n = was
  loadedCtx.set(k, n)
  return n
}

/** Ollama's `think`: gpt-oss takes low / medium / high, other thinking models true / false (their levels are budget-forced). */
export function ollamaThink(model: string, e: ThinkingEffort): boolean | string {
  if (/gpt-oss/i.test(model)) return e === 'max' ? 'high' : e === 'off' ? 'low' : e
  return e !== 'off'
}

export async function streamOllama(
  c: LlmConnector,
  req: LlmRequest,
  onDelta: (t: string) => void,
  signal: AbortSignal,
  onReasoning?: (t: string) => void
): Promise<LlmResult> {
  const messages: unknown[] = []
  if (req.system) messages.push({ role: 'system', content: req.system })
  for (const m of req.messages) {
    if (m.role === 'tool') messages.push({ role: 'tool', content: m.content })
    else if (m.role === 'assistant' && m.toolCalls?.length)
      messages.push({ role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((t) => ({ function: { name: t.name, arguments: t.args } })) })
    else
      messages.push({
        role: m.role,
        content: m.content,
        ...(m.images?.length ? { images: m.images.map((p) => imageData(p).base64) } : {})
      })
  }
  // level 0 = everything, 1 = without `think` (the model can't switch thinking), 2 = minimal.
  const build = (level: 0 | 1 | 2): Record<string, unknown> => {
    const minimal = level === 2
    const options: Record<string, unknown> = {}
    if (!minimal) {
      for (const k of ['temperature', 'topP', 'topK', ...SAMPLER_KEYS] as LlmParamKey[]) {
        const v = req[k]
        const name = OPTION[k]
        if (name && typeof v === 'number' && Number.isFinite(v) && supportsParam('ollama', k)) options[name] = k === 'topK' || k === 'seed' || k === 'repeatLastN' ? Math.round(v) : v
      }
      if (req.stop?.length) options.stop = req.stop
      if (req.load?.evalBatchSize) options.num_batch = req.load.evalBatchSize
    }
    if (req.maxTokens) options.num_predict = req.maxTokens
    if (req.contextLength) options.num_ctx = req.contextLength
    const body: Record<string, unknown> = { model: req.model, messages, stream: true, options }
    // Thinking models take `think` (gpt-oss: low / medium / high); others refuse it.
    if (req.effort && level === 0) body.think = ollamaThink(req.model, req.effort)
    else if (req.reasoning && level === 0) body.think = req.reasoning === 'off' ? false : req.reasoning === 'on' ? true : req.reasoning
    if (req.jsonSchema) body.format = req.jsonSchema
    else if (req.json) body.format = 'json'
    if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: 'function', function: t }))
    return body
  }
  const send = async (level: 0 | 1 | 2): Promise<Response> => {
    const res = await fetchRetry(`${baseUrl(c)}/api/chat`, { method: 'POST', body: JSON.stringify(build(level)), signal }, { name: c.name })
    await ensureOk(res, 'Ollama request')
    return res
  }
  let res: Response
  try {
    res = await send(0)
  } catch (err) {
    const think = !!(req.reasoning || req.effort) && err instanceof HttpError && err.status === 400 && /think/i.test(err.message)
    if (!think && !isParamError(err)) throw err
    res = await send(think ? 1 : 2)
  }

  let text = ''
  let stopReason: string | undefined
  let usage: LlmUsage | undefined
  const toolCalls: LlmToolCall[] = []
  for await (const raw of ndjson(res.body!)) {
    const j = raw as {
      message?: { content?: string; thinking?: string; tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[] }
      done?: boolean
      done_reason?: string
      error?: string
      prompt_eval_count?: number
      eval_count?: number
    }
    if (j.error) throw new Error(j.error)
    if (j.message?.thinking) onReasoning?.(j.message.thinking)
    if (j.message?.content) {
      text += j.message.content
      onDelta(j.message.content)
    }
    for (const tc of j.message?.tool_calls ?? []) {
      toolCalls.push({ id: `call_${toolCalls.length}`, name: tc.function.name, args: tc.function.arguments ?? {} })
    }
    if (j.done) {
      stopReason = j.done_reason
      if (typeof j.prompt_eval_count === 'number' || typeof j.eval_count === 'number') usage = { input: j.prompt_eval_count ?? 0, output: j.eval_count ?? 0, reported: true }
    }
  }
  return { text, toolCalls: toolCalls.length ? toolCalls : undefined, stopReason, usage, ...(stopReason === 'length' ? { cutOff: 'length' as const } : {}) }
}

export async function listOllamaModels(c: LlmConnector): Promise<LlmModelInfo[]> {
  const res = await fetchRetry(`${baseUrl(c)}/api/tags`, { signal: AbortSignal.timeout(10_000) }, { name: c.name, busyRetries: 0, refusedRetries: 0 })
  await ensureOk(res, 'Ollama model list')
  const j = (await res.json()) as { models: { name: string; size?: number; details?: { parameter_size?: string; family?: string; quantization_level?: string } }[] }
  return Promise.all(
    j.models.map(async (m) => ({
      id: m.name,
      description: [m.details?.family, m.details?.parameter_size, m.details?.quantization_level].filter(Boolean).join(' · ') || undefined,
      sizeBytes: m.size,
      quant: m.details?.quantization_level,
      paramsString: m.details?.parameter_size,
      ...(await ollamaShow(c, m.name))
    }))
  )
}

/** Maximum context and capabilities (thinking, vision, tools) from /api/show. */
async function ollamaShow(c: LlmConnector, model: string): Promise<Partial<LlmModelInfo>> {
  try {
    const res = await fetch(`${baseUrl(c)}/api/show`, { method: 'POST', body: JSON.stringify({ model }), signal: AbortSignal.timeout(4000) })
    if (!res.ok) return {}
    const j = (await res.json()) as { capabilities?: string[]; model_info?: Record<string, unknown> }
    const ctxKey = Object.keys(j.model_info ?? {}).find((k) => k.endsWith('.context_length'))
    const ctx = ctxKey ? Number(j.model_info![ctxKey]) : undefined
    const caps = j.capabilities ?? []
    return {
      contextLength: ctx && Number.isFinite(ctx) ? ctx : undefined,
      vision: caps.includes('vision') || undefined,
      toolUse: caps.includes('tools') || undefined,
      reasoning: caps.includes('thinking') ? { options: ['off', 'on'] } : undefined
    }
  } catch {
    return {}
  }
}

/** Models Ollama holds in memory right now (`/api/ps`), for Free GPU memory. */
export async function ollamaLoaded(c: LlmConnector): Promise<{ name: string; vram: number }[]> {
  const res = await fetch(`${baseUrl(c)}/api/ps`, { signal: AbortSignal.timeout(4000) })
  await ensureOk(res, 'Ollama running models')
  const j = (await res.json()) as { models?: { name: string; size_vram?: number }[] }
  return (j.models ?? []).map((m) => ({ name: m.name, vram: m.size_vram ?? 0 }))
}

/** Unload one model (keep_alive 0) — only when it's in memory. Returns 1 if it was. */
export async function ollamaUnloadModel(c: LlmConnector, model: string): Promise<number> {
  const loaded = await ollamaLoaded(c).catch(() => [] as { name: string }[])
  const hit = loaded.find((m) => m.name === model || m.name === `${model}:latest`)
  loadedCtx.delete(ctxKey(c, model))
  if (!hit) return 0
  loadedCtx.delete(ctxKey(c, hit.name))
  const res = await fetch(`${baseUrl(c)}/api/generate`, { method: 'POST', body: JSON.stringify({ model: hit.name, keep_alive: 0 }), signal: AbortSignal.timeout(30_000) })
  await ensureOk(res, `Ollama unload ${hit.name}`)
  await res.text()
  return 1
}

/** Unload every model Ollama holds (keep_alive 0). Returns how many it dropped. */
export async function ollamaUnloadAll(c: LlmConnector): Promise<number> {
  const loaded = await ollamaLoaded(c)
  for (const k of [...loadedCtx.keys()]) if (k.startsWith(`${c.id}::`)) loadedCtx.delete(k)
  for (const m of loaded) {
    const res = await fetch(`${baseUrl(c)}/api/generate`, { method: 'POST', body: JSON.stringify({ model: m.name, keep_alive: 0 }), signal: AbortSignal.timeout(30_000) })
    await ensureOk(res, `Ollama unload ${m.name}`)
    await res.text()
  }
  return loaded.length
}
