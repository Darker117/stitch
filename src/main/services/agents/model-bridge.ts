// Stitch's text models for agent harnesses: an OpenAI-compatible Chat Completions endpoint on the agents' loopback
// server (`/v1/chat/completions`, `/v1/models`, same bearer token as MCP). A request runs through Stitch's own LLM
// service (`services/llm runLlm`), so every connector works the way it does in Stitch — LM Studio loads the model
// with its context, the llama.cpp engine starts on demand, Anthropic / Gemini / Ollama are translated, thinking is
// split off (sent back as `reasoning_content`) — and tool calls a local model writes as text are turned into real
// ones (`@shared/tool-text`). Model ids are `<connectorId>::<model>`.
import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { LlmMessage, LlmRequest, LlmTool } from '@shared/ipc'
import type { LlmConnector } from '@shared/types'
import { effortSupport, type ThinkingEffort } from '@shared/llm-params'
import { recoverToolCalls, toolTextStart } from '@shared/tool-text'
import { db } from '../../store'
import { runLlm } from '../llm'

const SEP = '::'

/** A request's visible text as it streams (harness turns show it before the harness has the whole step). */
export type BridgeStreamEvent = { requestId: string; model: string } & ({ type: 'start' } | { type: 'text'; text: string } | { type: 'end' })
const streamListeners: ((ev: BridgeStreamEvent) => void)[] = []

export function onBridgeStream(fn: (ev: BridgeStreamEvent) => void): void {
  streamListeners.push(fn)
}

function tellStream(ev: BridgeStreamEvent): void {
  for (const fn of streamListeners) {
    try {
      fn(ev)
    } catch (err) {
      console.error('[agents] bridge listener', err)
    }
  }
}

export function bridgeModelId(connectorId: string, model: string): string {
  return `${connectorId}${SEP}${model}`
}

function parseModel(id: string): { connectorId: string; model: string } {
  const i = id.indexOf(SEP)
  if (i < 0) throw new Error(`Unknown model ${id}`)
  return { connectorId: id.slice(0, i), model: id.slice(i + SEP.length) }
}

/** Every enabled Stitch text model (phone-only connectors left out). */
export function bridgeModels(): { id: string; name: string; connector: LlmConnector; contextLength?: number; vision?: boolean; reasoning?: boolean; efforts?: ThinkingEffort[] }[] {
  const out: ReturnType<typeof bridgeModels> = []
  for (const c of db('connectors').list()) {
    if (c.category !== 'llm' || !c.enabled || c.kind === 'device') continue
    for (const m of c.models ?? []) {
      const efforts = effortSupport(c.kind, m).levels
      out.push({ id: bridgeModelId(c.id, m.id), name: `${c.name} · ${m.name ?? m.id}`, connector: c, contextLength: m.contextLength, vision: m.vision, reasoning: efforts.length > 0, efforts })
    }
  }
  return out
}

// ─── OpenAI → Stitch ─────────────────────────────────────────────────────────

type OaContent = string | { type: string; text?: string; image_url?: { url: string } | string }[] | null
interface OaMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content?: OaContent
  tool_calls?: { id: string; type?: string; function: { name: string; arguments?: string } }[]
  tool_call_id?: string
  reasoning_content?: string
}
interface OaRequest {
  model: string
  messages: OaMessage[]
  tools?: { type: string; function: { name: string; description?: string; parameters?: Record<string, unknown> } }[]
  stream?: boolean
  max_tokens?: number
  max_completion_tokens?: number
  temperature?: number
  top_p?: number
  stop?: string | string[]
  reasoning_effort?: string
}

const textOf = (c: OaContent | undefined): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .filter((p) => p.type === 'text')
          .map((p) => p.text ?? '')
          .join('')
      : ''

/** data: URLs → files (Stitch's LLM service sends images by path), cached by content. */
function imagePaths(c: OaContent | undefined): string[] {
  if (!Array.isArray(c)) return []
  const out: string[] = []
  const dir = join(app.getPath('userData'), 'agents', 'bridge-images')
  for (const p of c) {
    if (p.type !== 'image_url') continue
    const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url
    const m = url && /^data:image\/(\w+);base64,(.+)$/s.exec(url)
    if (!m) continue
    const bytes = Buffer.from(m[2], 'base64')
    const file = join(dir, `${createHash('sha1').update(bytes).digest('hex')}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`)
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, bytes)
    }
    out.push(file)
  }
  return out
}

function toLlmRequest(body: OaRequest): LlmRequest {
  const { connectorId, model } = parseModel(body.model)
  const system: string[] = []
  const messages: LlmMessage[] = []
  for (const m of body.messages ?? []) {
    if (m.role === 'system' || m.role === 'developer') system.push(textOf(m.content))
    else if (m.role === 'tool') messages.push({ role: 'tool', content: textOf(m.content), toolCallId: m.tool_call_id })
    else if (m.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content: textOf(m.content),
        toolCalls: m.tool_calls?.map((t) => {
          let args: Record<string, unknown> = {}
          try {
            args = t.function.arguments ? (JSON.parse(t.function.arguments) as Record<string, unknown>) : {}
          } catch {
            /* keep empty */
          }
          return { id: t.id, name: t.function.name, args }
        })
      })
    } else {
      const images = imagePaths(m.content)
      messages.push({ role: 'user', content: textOf(m.content), ...(images.length ? { images } : {}) })
    }
  }
  const tools: LlmTool[] | undefined = body.tools?.length
    ? body.tools.filter((t) => t.type === 'function').map((t) => ({ name: t.function.name, description: t.function.description ?? '', parameters: t.function.parameters ?? { type: 'object', properties: {} } }))
    : undefined
  const effort = body.reasoning_effort
  return {
    connectorId,
    model,
    system: system.filter(Boolean).join('\n\n') || undefined,
    messages,
    tools,
    maxTokens: body.max_completion_tokens ?? body.max_tokens,
    temperature: body.temperature,
    topP: body.top_p,
    stop: typeof body.stop === 'string' ? [body.stop] : body.stop,
    // dsh's effort for a Stitch model (`reasoningEfforts` in its patch) → Stitch's scale, mapped per backend by runLlm.
    ...(effort ? { effort: effort === 'none' || effort === 'minimal' || effort === 'off' ? ('off' as const) : effort === 'xhigh' || effort === 'max' ? ('max' as const) : effort === 'low' || effort === 'high' ? effort : ('medium' as const) } : {})
  }
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }).end(text)
}

/** `/v1/*` requests (already authorized). */
export async function onBridgeRequest(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
  const path = (req.url ?? '').split('?')[0]
  if (req.method === 'GET' && path === '/v1/models') {
    return json(res, 200, { object: 'list', data: bridgeModels().map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'stitch', name: m.name })) })
  }
  if (req.method !== 'POST' || path !== '/v1/chat/completions') return json(res, 404, { error: { message: 'Not found' } })
  let oa: OaRequest
  let llm: LlmRequest
  try {
    oa = JSON.parse(body) as OaRequest
    llm = toLlmRequest(oa)
  } catch (err) {
    return json(res, 400, { error: { message: err instanceof Error ? err.message : 'Bad request' } })
  }
  const ctrl = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) ctrl.abort()
  })
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const names = new Set((llm.tools ?? []).map((t) => t.name))
  tellStream({ requestId: id, model: oa.model, type: 'start' })
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: oa.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  }

  if (oa.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    chunk({ role: 'assistant', content: '' })
  }
  // While tools are offered, text that may be a tool call written as text is held back until the end.
  let full = ''
  let sent = 0
  let held = false
  try {
    const result = await runLlm(
      llm,
      {
        text: (delta) => {
          full += delta
          if (!oa.stream || held) return
          let upto = full.length
          if (names.size) {
            const at = toolTextStart(full)
            if (at >= 0) {
              upto = at
              held = true
            }
          }
          if (upto > sent) {
            chunk({ content: full.slice(sent, upto) })
            sent = upto
            tellStream({ requestId: id, model: oa.model, type: 'text', text: full.slice(0, sent) })
          }
        },
        reasoning: (delta) => {
          if (oa.stream) chunk({ reasoning_content: delta })
        },
        // Earlier "text" was thinking after all: what was sent stays; the rest follows the corrected text.
        reset: (content) => {
          full = content
          sent = Math.min(sent, full.length)
        }
      },
      ctrl.signal
    )
    let text = result.text
    let calls = result.toolCalls ?? []
    if (!calls.length && names.size) {
      const got = recoverToolCalls(text, names)
      if (got.calls.length) {
        calls = got.calls.map((c) => ({ id: `call_${randomUUID().slice(0, 8)}`, name: c.name, args: c.args }))
        text = got.rest
      }
    }
    // The usage the model's server reported (OpenAI's names), so the harness meters its context with real numbers.
    const u = result.usage
    const usage = u ? { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output, ...(u.reasoning ? { completion_tokens_details: { reasoning_tokens: u.reasoning } } : {}) } : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    const finish = calls.length ? 'tool_calls' : result.stopReason === 'length' || result.stopReason === 'max_tokens' ? 'length' : 'stop'
    const toolCalls = calls.map((c, i) => ({ index: i, id: c.id || `call_${randomUUID().slice(0, 8)}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } }))
    tellStream({ requestId: id, model: oa.model, type: 'end' })
    if (oa.stream) {
      if (text.length > sent && !(calls.length && held && text.slice(sent).trim() === '')) chunk({ content: text.slice(sent) })
      if (toolCalls.length) chunk({ tool_calls: toolCalls })
      chunk({}, finish)
      // Clients that asked for usage get a usage chunk, as OpenAI sends one.
      if ((oa as { stream_options?: { include_usage?: boolean } }).stream_options?.include_usage) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: oa.model, choices: [], usage })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model: oa.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text || null, ...(result.reasoning ? { reasoning_content: result.reasoning } : {}), ...(toolCalls.length ? { tool_calls: toolCalls.map(({ index: _i, ...t }) => t) } : {}) },
          finish_reason: finish
        }
      ],
      usage
    })
  } catch (err) {
    tellStream({ requestId: id, model: oa.model, type: 'end' })
    const message = err instanceof Error ? err.message : String(err)
    if (oa.stream) {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`)
        res.end()
      }
    } else json(res, 502, { error: { message } })
  }
}
