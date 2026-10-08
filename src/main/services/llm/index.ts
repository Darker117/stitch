import type { LlmRequest, LlmResult } from '@shared/ipc'
import { EFFORT_BUDGET, EFFORT_HEADROOM, effectiveEffort, effortSupport } from '@shared/llm-params'
import type { LlmConnector, LlmModelInfo } from '@shared/types'
import { emit, handle } from '../../ipc'
import { getSecret } from '../../settings'
import { db } from '../../store'
import { listAnthropicModels, streamAnthropic } from './anthropic'
import { listOllamaModels, ollamaUnloadModel, streamOllama } from './ollama'
import { listOpenAiModels, streamOpenAi } from './openai'
import { lmStudioLoad, lmStudioLoadState, lmStudioUnloadModel, prepareLmStudio } from './lmstudio'
import { ThinkSplitter, type ThinkSink } from './think'
import { continuationRequest, llamaContinue, ThinkCounter } from './budget'
import { llamaModelInfo, llamaModels, llamaReady, llamaState } from '../llama'

const active = new Map<string, AbortController>()

function connector(id: string): LlmConnector {
  const c = db('connectors').get(id)
  if (!c || c.category !== 'llm') throw new Error('Text model connector not found. Add one under Connectors.')
  if (!c.enabled) throw new Error(`${c.name} is disabled`)
  return c
}

/**
 * Stream a completion. Thinking (native reasoning fields or <think> blocks)
 * goes to `sink.reasoning` and never into the returned text.
 */
/** `p`, or a 'Stopped' error as soon as `signal` aborts (p goes on for whoever else waits on it). */
function untilStopped<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(new Error('Stopped'))
  }
  return new Promise<T>((resolve, reject) => {
    const off = (): void => {
      p.catch(() => {})
      reject(new Error('Stopped'))
    }
    signal.addEventListener('abort', off, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', off)
        resolve(v)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', off)
        reject(err)
      }
    )
  })
}

export async function runLlm(req: LlmRequest, sink: ThinkSink, signal: AbortSignal): Promise<LlmResult> {
  let c = connector(req.connectorId)
  // Thinking effort: the level this model has (or none — it doesn't think), and a budget for on / off models.
  let budget: number | undefined
  if (req.effort) {
    const info = (c.kind === 'llamacpp' ? llamaModelInfo(req.model) : c.models?.find((m) => m.id === req.model)) ?? { id: req.model }
    const sup = effortSupport(c.kind, info)
    const effort = effectiveEffort(sup, req.effort)
    req = { ...req, effort }
    if (!effort) delete req.effort
    if (effort && effort !== 'off' && sup.how === 'budget') budget = EFFORT_BUDGET[effort]
    // Thinking spends the reply's token cap on most servers: room for the level's thinking on top of the reply's own
    // (Anthropic adds its own headroom in anthropicThinking).
    if (effort && effort !== 'off' && req.maxTokens && c.kind !== 'anthropic') req = { ...req, maxTokens: req.maxTokens + (budget ?? EFFORT_HEADROOM[effort]) }
  }
  // Stitch's llama.cpp engine starts on demand (its port may change between runs)
  // with the requested model and at least the requested context.
  if (c.kind === 'llamacpp') {
    // Stop while it loads ends this request's wait only: the load itself is shared with other requests.
    await untilStopped(llamaReady({ model: req.model, contextLength: req.contextLength }), signal)
    c = connector(req.connectorId)
  }
  const key = getSecret(c.id)
  // LM Studio: load the model with the requested context / load options first, then talk to that instance.
  if (c.kind === 'lmstudio') req = { ...req, model: await prepareLmStudio(c, key, req, signal) }
  if (signal.aborted) throw new Error('Stopped')
  const conn = c
  const stream = (r: LlmRequest, onDelta: (t: string) => void, sig: AbortSignal, onReasoning: (t: string) => void): Promise<LlmResult> =>
    conn.kind === 'anthropic' ? streamAnthropic(conn, key, r, onDelta, sig, onReasoning) : conn.kind === 'ollama' ? streamOllama(conn, r, onDelta, sig, onReasoning) : streamOpenAi(conn, key, r, onDelta, sig, onReasoning)

  // Thinking is counted as it streams; past the budget the request stops (`inner`) and the turn carries on below.
  const counter = new ThinkCounter()
  const inner = new AbortController()
  const stopInner = (): void => inner.abort()
  if (signal.aborted) inner.abort()
  else signal.addEventListener('abort', stopInner)
  let cut = false
  const counted: ThinkSink = {
    text: (t) => sink.text(t),
    reasoning: (t) => {
      sink.reasoning(t)
      counter.add(t)
      if (budget !== undefined && !cut && counter.tokens >= budget) {
        cut = true
        inner.abort()
      }
    },
    reset: (content, reasoning) => {
      counter.reset(reasoning)
      sink.reset(content, reasoning)
    }
  }
  const splitter = new ThinkSplitter(counted)
  let native = ''
  const onDelta = (t: string): void => splitter.push(t)
  const onReasoning = (t: string): void => {
    native += t
    counted.reasoning(t)
  }
  let res: LlmResult
  try {
    res = await stream(req, onDelta, inner.signal, onReasoning)
  } catch (err) {
    if (!cut || signal.aborted) throw err
    res = { text: '' }
  } finally {
    signal.removeEventListener('abort', stopInner)
  }
  splitter.end()
  let reasoning = (native + splitter.reasoning).trim()
  if (!cut) {
    const usage = res.usage && reasoning && res.usage.reasoning === undefined ? { ...res.usage, reasoning: counter.tokens } : res.usage
    return { ...res, usage, text: splitter.content.trim(), reasoning: reasoning || undefined }
  }

  // Budget reached: carry on with the thinking closed — exactly on llama.cpp (`</think>` in the template's prompt),
  // else the same request with thinking off and the thinking so far as notes.
  const thought = counter.tokens
  let more: LlmResult | null = null
  const before = splitter.content
  if (c.kind === 'llamacpp') more =await llamaContinue(c, key, req, reasoning, (t) => counted.text(t), signal).catch(() => null)
  let extra = ''
  if (!more) {
    const second = new ThinkSplitter({ text: (t) => sink.text(t), reasoning: (t) => sink.reasoning(t), reset: (cont, r) => sink.reset(before + cont, reasoning + r) })
    let native2 = ''
    const r2 = await stream(continuationRequest(req, reasoning), (t) => second.push(t), signal, (t) => {
      native2 += t
      sink.reasoning(t)
    })
    second.end()
    more = { ...r2, text: second.content }
    extra = (native2 + second.reasoning).trim()
  }
  if (extra) reasoning = `${reasoning}\n\n${extra}`
  const usage = more.usage ? { ...more.usage, output: more.usage.output + thought, reasoning: thought, reported: more.usage.reported } : { input: 0, output: thought, reasoning: thought, reported: false }
  return { ...more, text: (before + more.text).trim(), reasoning: reasoning || undefined, usage, forced: true }
}

/**
 * Exact token counts with the loaded model's tokenizer (Stitch's llama.cpp engine, when it has that model loaded),
 * for the context breakdown. Null when there's no tokenizer at hand (the caller estimates).
 */
export async function countTokens(connectorId: string, model: string, texts: string[]): Promise<number[] | null> {
  const c = db('connectors').get(connectorId)
  if (!c || c.category !== 'llm' || c.kind !== 'llamacpp') return null
  const st = llamaState()
  if (st.state !== 'running' || st.modelId !== model || !st.port) return null
  const key = getSecret(c.id)
  const out: number[] = []
  for (const content of texts) {
    if (!content) {
      out.push(0)
      continue
    }
    const res = await fetch(`http://127.0.0.1:${st.port}/tokenize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(10_000)
    }).catch(() => null)
    if (!res?.ok) return null
    const j = (await res.json().catch(() => null)) as { tokens?: unknown[] } | null
    if (!Array.isArray(j?.tokens)) return null
    out.push(j.tokens.length)
  }
  return out
}

const noop: ThinkSink = { text: () => {}, reasoning: () => {}, reset: () => {} }

/** Non-streaming helper for main-process callers. */
export async function completeLlm(req: LlmRequest): Promise<LlmResult> {
  const ctrl = new AbortController()
  return runLlm(req, noop, ctrl.signal)
}

export async function listModels(id: string, refresh = false): Promise<LlmModelInfo[]> {
  const c = connector(id)
  if (c.kind === 'llamacpp') return llamaModels()
  if (!refresh && c.models?.length) return c.models
  const key = getSecret(c.id)
  let models: LlmModelInfo[]
  if (c.kind === 'anthropic') models = await listAnthropicModels(c, key)
  else if (c.kind === 'ollama') models = await listOllamaModels(c)
  else models = await listOpenAiModels(c, key)
  db('connectors').put({ ...c, models })
  return models
}

export function registerLlm(): void {
  handle('llm:models', (id, refresh) => listModels(id, refresh))

  handle('llm:stream', (req, requestId) => {
    const ctrl = new AbortController()
    active.set(requestId, ctrl)
    // Deltas are batched per ~30ms tick to keep IPC traffic sane.
    let text = ''
    let thought = ''
    let timer: NodeJS.Timeout | null = null
    const flush = (): void => {
      timer = null
      if (thought) emit('llm:event', { requestId, type: 'reasoning', text: thought })
      if (text) emit('llm:event', { requestId, type: 'delta', text })
      text = ''
      thought = ''
    }
    const schedule = (): void => {
      if (!timer) timer = setTimeout(flush, 30)
    }
    const sink: ThinkSink = {
      text: (t) => {
        text += t
        schedule()
      },
      reasoning: (t) => {
        thought += t
        schedule()
      },
      reset: (content, reasoning) => {
        if (timer) clearTimeout(timer)
        timer = null
        text = ''
        thought = ''
        emit('llm:event', { requestId, type: 'reset', text: content, reasoning })
      }
    }
    runLlm(req, sink, ctrl.signal)
      .then((res) => {
        if (timer) clearTimeout(timer)
        flush()
        emit('llm:event', { requestId, type: 'done', ...res })
      })
      .catch((err: Error) => {
        if (timer) clearTimeout(timer)
        flush()
        const aborted = ctrl.signal.aborted
        emit('llm:event', aborted ? { requestId, type: 'done', text: '', stopReason: 'aborted' } : { requestId, type: 'error', message: err.message })
      })
      .finally(() => active.delete(requestId))
  })

  handle('llm:complete', (req) => completeLlm(req))

  handle('llm:countTokens', (id, model, texts) => countTokens(id, model, texts))

  handle('llm:loadState', async (id, model) => {
    const c = connector(id)
    if (c.kind !== 'lmstudio') return { connectorId: id, model, state: 'unsupported' as const }
    return lmStudioLoadState(c, getSecret(c.id), model)
  })

  handle('llm:load', async (id, model, target) => {
    const c = connector(id)
    if (c.kind !== 'lmstudio') return { connectorId: id, model, state: 'unsupported' as const }
    return lmStudioLoad(c, getSecret(c.id), model, target)
  })

  handle('llm:release', async (id, model) => {
    const c = connector(id)
    if (c.kind === 'lmstudio') return { unloaded: await lmStudioUnloadModel(c, getSecret(c.id), model) }
    if (c.kind === 'ollama') return { unloaded: await ollamaUnloadModel(c, model) }
    return { unloaded: 0 }
  })

  handle('llm:abort', (requestId) => {
    active.get(requestId)?.abort()
    active.delete(requestId)
  })
}
