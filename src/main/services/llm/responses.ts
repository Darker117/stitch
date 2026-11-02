// OpenAI's Responses API (`POST /v1/responses`) — what the OpenAI connector speaks. Chat Completions refuses OpenAI's
// newer models (the -codex and -pro builds are Responses-only) and reasoning together with tools on some, so requests
// failed there. Accounts whose organization isn't verified can't stream some models, nor get reasoning summaries: both
// are retried without (a non-streamed answer is handed over in one piece). A base URL without /responses (an older
// proxy) falls back to Chat Completions.
import type { LlmMessage, LlmRequest, LlmResult, LlmToolCall, LlmUsage } from '@shared/ipc'
import { isOpenAiReasoning, openAiEffort } from '@shared/llm-params'
import type { LlmConnector } from '@shared/types'
import { baseUrl, capFromError, ensureOk, HttpError, imageData, learnCap, roomFromError, sseEvents } from './common'
import { fetchRetry } from '../../net'
import { rateLimitsOf } from './openai'

/** This connector's base URL has no /responses: Chat Completions from then on. */
const noResponses = new Set<string>()
/** Models this account may not stream (organization not verified) / get reasoning summaries for. */
const noStream = new Set<string>()
const noSummary = new Set<string>()

export function usesResponses(c: LlmConnector, req: LlmRequest): boolean {
  // Token probabilities and logit bias exist only in Chat Completions (voice chat's micro-turns ask for them).
  return c.kind === 'openai' && !noResponses.has(c.id) && !req.firstProbs && !req.banTokens?.length
}

export function inputOf(messages: LlmMessage[]): unknown[] {
  const out: unknown[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ type: 'function_call_output', call_id: m.toolCallId, output: m.content || '(no output)' })
    } else if (m.role === 'assistant') {
      if (m.content) out.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.content }] })
      for (const t of m.toolCalls ?? []) out.push({ type: 'function_call', call_id: t.id, name: t.name, arguments: JSON.stringify(t.args ?? {}) })
    } else {
      const parts: unknown[] = [{ type: 'input_text', text: m.content }]
      if (m.role === 'user') {
        for (const p of m.images ?? []) {
          const { mime, base64 } = imageData(p)
          parts.push({ type: 'input_image', image_url: `data:${mime};base64,${base64}` })
        }
      }
      out.push({ type: 'message', role: m.role === 'system' ? 'developer' : 'user', content: parts })
    }
  }
  return out
}

interface Built {
  body: Record<string, unknown>
  summary: boolean
}

function build(req: LlmRequest, opts: { stream: boolean; cap?: number; lean: boolean; summary: boolean }): Built {
  const reasoning = isOpenAiReasoning(req.model)
  const body: Record<string, unknown> = { model: req.model, input: inputOf(req.messages), stream: opts.stream, store: false }
  if (req.system) body.instructions = req.system
  if (opts.cap) body.max_output_tokens = opts.cap
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }))
  let summary = false
  if (reasoning && !opts.lean) {
    const r: Record<string, unknown> = {}
    if (req.effort) r.effort = openAiEffort(req.model, req.effort)
    else if (req.reasoning) r.effort = req.reasoning === 'off' ? openAiEffort(req.model, 'off') : req.reasoning === 'on' ? 'medium' : req.reasoning
    // Thinking shows as its summary ("Show thinking"); an unverified organization gets none (retried without).
    if (opts.summary && r.effort !== 'none' && r.effort !== 'minimal') {
      r.summary = 'auto'
      summary = true
    }
    if (Object.keys(r).length) body.reasoning = r
  }
  // Reasoning models refuse sampling; the others take temperature / top_p.
  if (!reasoning && !opts.lean) {
    if (typeof req.temperature === 'number') body.temperature = req.temperature
    if (typeof req.topP === 'number') body.top_p = req.topP
  }
  if ((req.json || req.jsonSchema) && !req.tools?.length && !opts.lean) body.text = { format: req.jsonSchema ? { type: 'json_schema', name: 'reply', schema: req.jsonSchema, strict: false } : { type: 'json_object' } }
  return { body, summary }
}

type Ev = {
  type?: string
  delta?: string
  item_id?: string
  output_index?: number
  item?: { type?: string; id?: string; call_id?: string; name?: string; arguments?: string }
  arguments?: string
  response?: Resp
  message?: string
  error?: { message?: string }
}

interface Resp {
  status?: string
  error?: { message?: string } | null
  incomplete_details?: { reason?: string } | null
  output?: {
    type?: string
    id?: string
    call_id?: string
    name?: string
    arguments?: string
    content?: { type?: string; text?: string }[]
    summary?: { type?: string; text?: string }[]
  }[]
  usage?: { input_tokens?: number; output_tokens?: number; output_tokens_details?: { reasoning_tokens?: number }; input_tokens_details?: { cached_tokens?: number } }
}

const usageOf = (u: Resp['usage']): LlmUsage | undefined =>
  u && typeof u.input_tokens === 'number'
    ? {
        input: u.input_tokens,
        output: u.output_tokens ?? 0,
        ...(u.output_tokens_details?.reasoning_tokens ? { reasoning: u.output_tokens_details.reasoning_tokens } : {}),
        ...(u.input_tokens_details?.cached_tokens ? { cached: u.input_tokens_details.cached_tokens } : {}),
        reported: true
      }
    : undefined

function parseArgs(raw: string, cut: boolean): Pick<LlmToolCall, 'args' | 'partial'> {
  try {
    return { args: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} }
  } catch {
    return { args: { _raw: raw }, ...(cut ? { partial: true as const } : {}) }
  }
}

/** A client-side stop (Responses has no `stop`): the text up to the first stop string. */
export function stopAt(text: string, stop: string[] | undefined): number {
  let at = -1
  for (const s of stop ?? []) {
    if (!s) continue
    const i = text.indexOf(s)
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  return at
}

export class ResponsesUnavailable extends Error {}

export async function streamResponses(
  c: LlmConnector,
  key: string | undefined,
  req: LlmRequest,
  onDelta: (t: string) => void,
  signal: AbortSignal,
  onReasoning?: (t: string) => void
): Promise<LlmResult> {
  const url = `${baseUrl(c)}/responses`
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }
  const mk = `${c.id}::${req.model}`
  let cap = req.maxTokens
  let lean = false
  let capped = false
  let res: Response
  let streamed = !noStream.has(mk)
  let summary = !noSummary.has(mk)
  for (;;) {
    const { body } = build(req, { stream: streamed, cap, lean, summary })
    res = await fetchRetry(url, { method: 'POST', headers, body: JSON.stringify(body), signal }, { name: c.name })
    if (res.status === 404 || res.status === 405) {
      const text = await res.text().catch(() => '')
      // An unknown model is the model's answer; a missing route means this server has no Responses API.
      if (/model_not_found|does not exist|do not have access/i.test(text)) {
        let detail = text
        try {
          detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text
        } catch {
          /* plain text */
        }
        throw new HttpError(res.status, `${c.name}: ${detail.slice(0, 400)}`)
      }
      noResponses.add(c.id)
      throw new ResponsesUnavailable(text)
    }
    try {
      await ensureOk(res, `${c.name} request`)
      break
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 400) throw err
      const msg = err.message
      // "Your organization must be verified to stream this model" / "…to generate reasoning summaries".
      if (/verif/i.test(msg) && /stream/i.test(msg) && streamed) {
        noStream.add(mk)
        streamed = false
        continue
      }
      if (/summar/i.test(msg) && summary) {
        noSummary.add(mk)
        summary = false
        continue
      }
      const fits = capped ? undefined : (capFromError(msg) ?? roomFromError(msg))
      if (fits && cap && fits < cap) {
        if (capFromError(msg)) learnCap(c.id, req.model, fits)
        cap = fits
        capped = true
        continue
      }
      if (!lean && /temperature|top_p|reasoning|effort|summary|text\.format|json_object|unsupported|not supported|unknown parameter|invalid_value/i.test(msg)) {
        lean = true
        continue
      }
      throw err
    }
  }

  const rateLimits = rateLimitsOf(res.headers)
  let text = ''
  let reasoningSeen = false
  let stopped = false
  const calls = new Map<string, { callId: string; name: string; args: string; order: number }>()
  let final: Resp | undefined

  const take = (t: string): void => {
    if (stopped || !t) return
    const next = text + t
    const at = req.stop?.length ? stopAt(next, req.stop) : -1
    if (at >= 0) {
      const keep = next.slice(text.length, at)
      text = next.slice(0, at)
      if (keep) onDelta(keep)
      stopped = true
      return
    }
    text = next
    onDelta(t)
  }

  if (!streamed) {
    final = (await res.json()) as Resp
    for (const item of final.output ?? []) {
      if (item.type === 'reasoning') {
        const s = (item.summary ?? []).map((p) => p.text ?? '').join('\n\n')
        if (s) onReasoning?.(s)
      } else if (item.type === 'message') {
        take((item.content ?? []).filter((p) => p.type === 'output_text').map((p) => p.text ?? '').join(''))
      } else if (item.type === 'function_call') {
        calls.set(item.id ?? item.call_id ?? String(calls.size), { callId: item.call_id ?? item.id ?? '', name: item.name ?? '', args: item.arguments ?? '', order: calls.size })
      }
    }
  } else {
    {
      for await (const sse of sseEvents(res.body!)) {
        if (sse.data === '[DONE]') break
        let ev: Ev
        try {
          ev = JSON.parse(sse.data) as Ev
        } catch {
          continue
        }
        const type = ev.type ?? sse.event
        switch (type) {
          case 'response.output_text.delta':
            take(ev.delta ?? '')
            if (stopped) await res.body?.cancel().catch(() => {})
            break
          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta':
            if (ev.delta) {
              onReasoning?.(ev.delta)
              reasoningSeen = true
            }
            break
          case 'response.reasoning_summary_part.done':
            // Parts of the summary are paragraphs.
            if (reasoningSeen) onReasoning?.('\n\n')
            break
          case 'response.output_item.added':
          case 'response.output_item.done':
            if (ev.item?.type === 'function_call') {
              const id = ev.item.id ?? ev.item.call_id ?? String(ev.output_index ?? calls.size)
              const cur = calls.get(id) ?? { callId: '', name: '', args: '', order: ev.output_index ?? calls.size }
              if (ev.item.call_id) cur.callId = ev.item.call_id
              if (ev.item.name) cur.name = ev.item.name
              if (type === 'response.output_item.done' && typeof ev.item.arguments === 'string') cur.args = ev.item.arguments
              calls.set(id, cur)
            }
            break
          case 'response.function_call_arguments.delta': {
            const id = ev.item_id ?? ''
            const cur = calls.get(id) ?? { callId: id, name: '', args: '', order: ev.output_index ?? calls.size }
            cur.args += ev.delta ?? ''
            calls.set(id, cur)
            break
          }
          case 'response.function_call_arguments.done': {
            const cur = calls.get(ev.item_id ?? '')
            if (cur && typeof ev.arguments === 'string') cur.args = ev.arguments
            break
          }
          case 'response.completed':
          case 'response.incomplete':
            final = ev.response
            break
          case 'response.failed':
            throw new Error(ev.response?.error?.message ?? `${c.name}: the response failed`)
          case 'error':
            throw new Error(ev.message ?? ev.error?.message ?? `${c.name}: stream error`)
        }
        if (stopped) break
      }
    }
  }

  const reason = final?.incomplete_details?.reason
  const cut = final?.status === 'incomplete' && reason === 'max_output_tokens'
  const toolCalls: LlmToolCall[] = [...calls.values()]
    .sort((a, b) => a.order - b.order)
    .filter((t) => t.name)
    .map((t, i) => ({ id: t.callId || `call_${i}`, name: t.name, ...parseArgs(t.args, cut) }))
  if (final?.status === 'incomplete' && reason === 'content_filter' && !text) throw new Error(`${c.name} stopped the reply (content filter).`)
  const stopReason = stopped ? 'stop' : cut ? 'length' : toolCalls.length ? 'tool_calls' : 'stop'
  return {
    text,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    stopReason,
    usage: usageOf(final?.usage),
    rateLimits,
    ...(cut ? { cutOff: 'length' as const } : {})
  }
}
