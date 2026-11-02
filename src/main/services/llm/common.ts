import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { LlmConnector } from '@shared/types'

export const DEFAULT_BASE: Record<LlmConnector['kind'], string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  'openai-compatible': 'http://127.0.0.1:5000/v1',
  device: '',
  llamacpp: 'http://127.0.0.1:8480/v1',
  strata: 'http://127.0.0.1:8080/v1',
  abliteration: 'https://api.abliteration.ai/v1',
  // Reached through the user's own Codex, not over HTTP (`codex.ts`).
  codex: ''
}

export function baseUrl(c: LlmConnector): string {
  return (c.baseUrl || DEFAULT_BASE[c.kind]).replace(/\/+$/, '')
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/** Throw a readable error for a non-2xx response. */
export async function ensureOk(res: Response, what: string): Promise<void> {
  if (res.ok) return
  let detail = ''
  try {
    const text = await res.text()
    try {
      const j = JSON.parse(text)
      detail = j.error?.message ?? j.error ?? j.message ?? j.detail ?? text
      if (typeof detail !== 'string') detail = JSON.stringify(detail)
    } catch {
      detail = text
    }
  } catch {
    /* ignore */
  }
  throw new HttpError(res.status, `${what} failed (${res.status})${detail ? `: ${detail.slice(0, 400)}` : ''}`)
}

/** Iterate "data: …" payloads of a server-sent-events body. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let event: string | undefined
  let data: string[] = []
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '')
      buf = buf.slice(idx + 1)
      if (line === '') {
        if (data.length) yield { event, data: data.join('\n') }
        event = undefined
        data = []
      } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
      else if (line.startsWith('event:')) event = line.slice(6).trim()
    }
  }
  if (data.length) yield { event, data: data.join('\n') }
}

/** Iterate newline-delimited JSON (Ollama). */
export async function* ndjson(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) yield JSON.parse(line)
    }
  }
  if (buf.trim()) yield JSON.parse(buf.trim())
}

const IMG_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }

/** A picture for a vision model: a file path, or a `data:image/…;base64,` URL (crops the renderer made, e.g. picture checks). */
export function imageData(path: string): { mime: string; base64: string } {
  const data = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(path)
  if (data) return { mime: data[1].toLowerCase(), base64: data[2] }
  return { mime: IMG_MIME[extname(path).toLowerCase()] ?? 'image/png', base64: readFileSync(path).toString('base64') }
}

const num = (s: string): number => Number(s.replace(/[,_]/g, ''))

/**
 * The model's output cap a 400 names ("supports at most 16384 completion tokens", "65536 > 64000, which is the maximum
 * allowed number of output tokens"). Only output caps — a context overflow is `roomFromError`.
 */
export function capFromError(msg: string): number | undefined {
  if (roomFromError(msg) !== undefined || !/max_tokens|max_completion_tokens|max_output_tokens|output tokens|completion tokens|maxOutputTokens/i.test(msg)) return undefined
  const m =
    /at most ([\d,]+)/i.exec(msg) ??
    /([\d,]+),? which is the maximum allowed (?:number of )?(?:output )?tokens/i.exec(msg) ??
    /maximum (?:allowed )?(?:number of )?(?:output |completion )?tokens(?: is| of| allowed)?:? ([\d,]+)/i.exec(msg) ??
    /(?:less than or equal to|<=|up to) ([\d,]+)/i.exec(msg)
  const n = m ? num(m[1]) : NaN
  return Number.isFinite(n) && n >= 256 ? n : undefined
}

/**
 * The reply cap that fits when a 400 says prompt + cap overflow the window ("188000 + 40000 > 200000", "maximum
 * context length is 131072 … 100000 of text input"): what the window has left after the prompt, less a margin.
 * 0 = nothing is left (the chat must compact); undefined = not an overflow message.
 */
export function roomFromError(msg: string): number | undefined {
  const left = (window: number, prompt: number): number => {
    const n = window - prompt - Math.max(64, Math.round(window * 0.01))
    return n >= 256 ? n : 0
  }
  let m = /([\d,]+)\s*\+\s*([\d,]+)\s*>\s*([\d,]+)/.exec(msg)
  if (m && /context|window|length|limit/i.test(msg)) return left(num(m[3]), num(m[1]))
  m = /maximum context length is ([\d,]+)[\s\S]*?([\d,]+) (?:tokens )?(?:of text input|in the messages|of input)/i.exec(msg)
  if (m) return left(num(m[1]), num(m[2]))
  return undefined
}

/** Output caps learned from a provider's 400, per connector + model: later requests start under them. */
const learned = new Map<string, number>()

export function learnedCap(connectorId: string, model: string): number | undefined {
  return learned.get(`${connectorId}::${model}`)
}

export function learnCap(connectorId: string, model: string, n: number): void {
  learned.set(`${connectorId}::${model}`, n)
}

/** Is this 4xx about a sampling parameter the model doesn't accept? */
/** A local server saying a request doesn't fit its context, however it words it. */
export function isOverflow(message: string): boolean {
  return /(exceed|greater than|larger than|too (long|large|many)).{0,60}(context|n_ctx)|(context|n_ctx).{0,40}(exceed|overflow|is full)/i.test(message)
}

export function isParamError(err: unknown): boolean {
  return (
    err instanceof HttpError &&
    (err.status === 400 || err.status === 422) &&
    /temperature|top_p|top_k|top_a|min_p|typical_p|top_n_sigma|penalty|repeat_last_n|seed|mirostat|dry_|xtc_|reasoning|chat_template_kwargs|max_tokens|unsupported|not supported|unrecognized|unknown (field|param)|extra inputs|additional properties|invalid_value|stop|response_format|json_schema|json_object|stream_options|include_usage|output_config|effort|thinking/i.test(err.message)
  )
}
