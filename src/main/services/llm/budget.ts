// Budget forcing: models that only switch thinking on / off (Qwen3, DeepSeek-R1-style `<think>` models on llama.cpp,
// LM Studio, Ollama or another local server) still get real effort levels. While the reply streams, Stitch counts the
// thinking; when it reaches the level's budget (`@shared/llm-params` EFFORT_BUDGET) the request is stopped and the
// same turn carries on with the thinking closed:
// - Stitch's llama.cpp engine: exactly — the chat template's prompt (`/apply-template`), the thinking so far and
//   `</think>`, continued with `/completion` (the model writes its answer from there; tool calls it writes as text are
//   recovered by the chat like any other).
// - other servers: the same request again with thinking off and the thinking so far handed to the model as its notes.
// The continuation gets the reply's own cap (not the one with thinking room on top) and its thinking is counted too:
// a model that thinks anyway (Off ignored) is cut again at `OFF_BUDGET`.
import type { LlmRequest, LlmResult, LlmUsage } from '@shared/ipc'
import { baseUrl, ensureOk, sseEvents } from './common'
import { fetchRetry } from '../../net'
import { toOpenAiMessages } from './openai'
import type { LlmConnector } from '@shared/types'

/** Thinking tokens so far: streamed deltas are about a token each on local servers; characters / 4 as a floor. */
export class ThinkCounter {
  private deltas = 0
  private chars = 0
  add(t: string): void {
    this.deltas++
    this.chars += t.length
  }
  /** A splitter re-filed earlier text as thinking (the template opened the think block). */
  reset(reasoning: string): void {
    this.chars = reasoning.length
    this.deltas = Math.max(this.deltas, Math.ceil(reasoning.length / 4))
  }
  get tokens(): number {
    return Math.max(this.deltas, Math.ceil(this.chars / 4))
  }
}

/** Models whose thinking is a `<think>…</think>` block (the exact continuation closes it with `</think>`). */
export const THINK_TAG = /qwen|qwq|deepseek|-r1|r1-|think|glm|kimi|magistral|hunyuan|ernie|phi-4-reasoning|exaone|seed|olmo|nemotron|granite|smollm3/i

/**
 * The request again, thinking off, with the thinking so far as the model's own notes — after the last message, never in
 * the system prompt: everything before them stays the same, so the server's prompt cache still holds (a long story or
 * chat isn't read again). `req.maxTokens` should be the reply's own cap.
 */
export function continuationRequest(req: LlmRequest, partial: string): LlmRequest {
  const notes = [
    'You have already thought about this reply — your thinking so far is below, and it has reached your thinking budget.',
    'Do not think any further: write your reply now (or call a tool), using what you worked out.',
    '<thinking>',
    partial.trim(),
    '</thinking>'
  ].join('\n')
  const messages = [...req.messages]
  const last = messages[messages.length - 1]
  // Onto the user's last message (templates that want turns to alternate keep working), else as a message of its own.
  if (last?.role === 'user') messages[messages.length - 1] = { ...last, content: [last.content, notes].filter(Boolean).join('\n\n') }
  else messages.push({ role: 'user', content: notes })
  return { ...req, effort: 'off', reasoning: 'off', messages }
}

/** Thinking cut to about `tokens` for the notes (its end — where the conclusions are — is kept). */
export function fitNotes(partial: string, tokens: number): string {
  const t = partial.trim()
  const chars = Math.max(0, Math.floor(tokens * 3.6))
  return t.length <= chars ? t : `…${t.slice(t.length - chars)}`
}

/** The prompt that continues the turn after the thinking (exported for the tests). */
export function continuedPrompt(templatePrompt: string, partial: string): string {
  // A template that closes an empty think block itself (thinking switched off in it) gets that block replaced.
  const prompt = templatePrompt.replace(/<think>\s*<\/think>\s*$/, '')
  const open = /<think>\s*$/.test(prompt)
  return `${prompt}${open ? '' : '<think>\n'}${partial.trim()}\n</think>\n\n`
}

/** Does the loaded model's chat template think in `<think>` blocks? (llama-server `/props`; GGUF names often don't say.) */
async function templateThinks(root: string, headers: Record<string, string>, signal: AbortSignal): Promise<boolean> {
  const res = await fetch(`${root}/props`, { headers, signal }).catch(() => null)
  if (!res?.ok) return false
  const j = (await res.json().catch(() => ({}))) as { chat_template?: string }
  return typeof j.chat_template === 'string' && j.chat_template.includes('</think>')
}

/**
 * llama-server: continue the very same turn after `</think>`. Null when the server can't (no /apply-template, or the
 * model's thinking isn't a `<think>` block) — the caller then continues the generic way.
 */
export async function llamaContinue(c: LlmConnector, key: string | undefined, req: LlmRequest, partial: string, onDelta: (t: string) => void, signal: AbortSignal): Promise<LlmResult | null> {
  const root = baseUrl(c).replace(/\/v1$/, '')
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }
  if (!THINK_TAG.test(req.model) && !(await templateThinks(root, headers, signal))) return null
  const tools = req.tools?.length ? req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) : undefined
  const tpl = await fetch(`${root}/apply-template`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ messages: toOpenAiMessages(req), ...(tools ? { tools } : {}), chat_template_kwargs: { enable_thinking: true } }),
    signal
  }).catch(() => null)
  if (!tpl?.ok) return null
  const { prompt } = (await tpl.json().catch(() => ({}))) as { prompt?: string }
  if (typeof prompt !== 'string' || !prompt) return null
  const body: Record<string, unknown> = { prompt: continuedPrompt(prompt, partial), stream: true, n_predict: req.maxTokens ?? 2048, cache_prompt: true }
  if (req.temperature !== undefined) body.temperature = req.temperature
  if (req.topP !== undefined) body.top_p = req.topP
  if (req.topK !== undefined) body.top_k = req.topK
  if (req.minP !== undefined) body.min_p = req.minP
  if (req.stop?.length) body.stop = req.stop
  // The reply's shape still holds after the thinking (llama-server's /completion takes a JSON schema as a grammar).
  if (req.jsonSchema) body.json_schema = req.jsonSchema
  else if (req.json) body.json_schema = { type: 'object' }
  const res = await fetchRetry(`${root}/completion`, { method: 'POST', headers, body: JSON.stringify(body), signal }, { name: c.name, busyRetries: 0 })
  await ensureOk(res, 'llama.cpp continuation')
  let text = ''
  let usage: LlmUsage | undefined
  let stopReason: string | undefined
  for await (const ev of sseEvents(res.body!)) {
    let j: { content?: string; stop?: boolean; stop_type?: string; tokens_evaluated?: number; tokens_predicted?: number; timings?: { prompt_n?: number; predicted_n?: number } }
    try {
      j = JSON.parse(ev.data)
    } catch {
      continue
    }
    if (j.content) {
      text += j.content
      onDelta(j.content)
    }
    if (j.stop) {
      stopReason = j.stop_type === 'limit' ? 'length' : 'stop'
      const input = j.tokens_evaluated ?? j.timings?.prompt_n
      const output = j.tokens_predicted ?? j.timings?.predicted_n
      if (typeof input === 'number') usage = { input, output: output ?? 0, reported: true }
    }
  }
  return { text, usage, stopReason, forced: true }
}
