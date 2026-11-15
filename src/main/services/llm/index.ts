import type { LlmRequest, LlmResult } from '@shared/ipc'
import { embedModels, embedTexts } from './embed'
import { chatWindow, estimateTokens, IMAGE_TOKENS, modelOutput } from '@shared/context'
import { clampBudget, CONTEXT_LOADS, EFFORT_BUDGET, effectiveEffort, effortSupport, OFF_BUDGET, thinkingRoom } from '@shared/llm-params'
import type { LlmConnector, LlmKind, LlmModelInfo } from '@shared/types'
import { emit, handle } from '../../ipc'
import { getSecret } from '../../settings'
import { db } from '../../store'
import { listAnthropicModels, streamAnthropic } from './anthropic'
import { listOllamaModels, ollamaNumCtx, ollamaUnloadModel, streamOllama } from './ollama'
import { listOpenAiModels, streamOpenAi } from './openai'
import { lmStudioContext, lmStudioLoad, lmStudioLoadState, lmStudioUnloadModel, prepareLmStudio } from './lmstudio'
import { ThinkSplitter, type ThinkSink } from './think'
import { continuationRequest, fitNotes, llamaContinue, ThinkCounter } from './budget'
import { isOverflow, learnedCap } from './common'
import { activityPhase, activityToken, withActivity } from './activity'
import { holdModel, type ModelHold } from './inuse'
import { ggufLoaded, llamaMayServe, llamaModelInfo, llamaModels, llamaReady, llamaState, NOT_LOADED } from '../llama'
import { STRATA_CONNECTOR } from '@shared/strata'
import { codexStatus, listCodexModels, refreshCodex, signInCodex, streamCodex } from './codex'
import { chooseCodex, initCodexCli, onCodexCli, updateCodexCli } from '../agents/codex-cli'

const active = new Map<string, AbortController>()

/** Strata (services/strata registers it): started on demand, its models, the end of each request (idle unload). */
interface StrataEngine {
  ready: (model: string | undefined, signal: AbortSignal, promptTokens: number) => Promise<{ context?: number }>
  used: () => void
  models: () => Promise<LlmModelInfo[]>
}
let strata: StrataEngine | undefined
export function setStrataEngine(e: StrataEngine): void {
  strata = e
}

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

/** Room for a model that won't stop thinking: its last pass thinks through, on top of the reply's own cap. */
const LET_THINK_ROOM = 3072
/**
 * Models that think through a cut and its continuation alike (connector id + model): from then on they aren't cut —
 * they think through with room; cutting them twice first only cost two requests that wrote nothing. For this run.
 */
const thinksThroughOff = new Set<string>()

/** Kinds whose thinking can be cut and the turn continued (budget forcing): exactly on llama.cpp, with notes elsewhere. */
const CONTINUES = new Set<LlmKind>(['llamacpp', 'lmstudio', 'ollama', 'openai-compatible'])

/** What a request's prompt comes to, estimated: system, messages, tool calls, tool definitions, pictures. */
export function promptTokens(req: LlmRequest): number {
  let text = req.system ?? ''
  let images = 0
  for (const m of req.messages) {
    text += m.content
    if (m.toolCalls?.length) text += JSON.stringify(m.toolCalls)
    images += m.images?.length ?? 0
  }
  if (req.tools?.length) text += JSON.stringify(req.tools)
  return estimateTokens(text) + images * IMAGE_TOKENS + req.messages.length * 4
}

/** One streamed request's outcome: its result, the text and thinking split apart, and what was cut. */
interface Pass {
  res: LlmResult
  text: string
  reasoning: string
  /** Thinking tokens counted as they streamed. */
  thought: number
  /** Stopped at the thinking budget / at the reply text's own cap (`replyTokens`). */
  thinkCut: boolean
  textCut: boolean
}

/**
 * One request to a text model. The model counts as in use until it ends (`inuse.ts`), so nothing unloads or reloads it
 * under the reply; failures other than Stop go to the log.
 */
export async function runLlm(req: LlmRequest, sink: ThinkSink, signal: AbortSignal): Promise<LlmResult> {
  const c = connector(req.connectorId)
  const hold = holdModel(c.id, c.kind, req.model)
  let wrote = false
  const counted: ThinkSink = {
    ...sink,
    text: (t) => {
      wrote = true
      activityToken()
      sink.text(t)
    },
    reasoning: (t) => {
      wrote = true
      activityToken()
      sink.reasoning(t)
    }
  }
  return withActivity(`${c.id}::${req.model}`, async () => {
    try {
      try {
        return await runLlmOnce(req, counted, signal, hold)
      } catch (err) {
        // The estimate was short and the prompt didn't fit what's loaded: once more with room for it, before anyone hears of it.
        const more = !wrote && !signal.aborted && isOverflow(err instanceof Error ? err.message : String(err)) ? roomier(req, c) : undefined
        if (!more) throw err
        console.warn(`[llm] ${c.name} · ${req.model}: the prompt didn't fit — loading it again with ${more.contextLength} tokens of context`)
        return await runLlmOnce(more, counted, signal, hold)
      }
    } catch (err) {
      if (!signal.aborted) console.warn(`[llm] ${c.name} · ${req.model}: ${err instanceof Error ? err.message : String(err)}`)
      throw err
    } finally {
      hold.release()
      if (c.id === STRATA_CONNECTOR) strata?.used()
    }
  })
}

/** The same request with twice the context, when the length is Stitch's choice and the model's window has room. */
function roomier(req: LlmRequest, c: LlmConnector): LlmRequest | undefined {
  if (!req.contextAuto || !req.contextLength || (c.kind !== 'llamacpp' && c.kind !== 'lmstudio')) return undefined
  const window = chatWindow(true, c.kind === 'llamacpp' ? llamaModelInfo(req.model)?.contextLength : c.models?.find((m) => m.id === req.model)?.contextLength, undefined)
  const now = Math.max(req.contextLength, c.kind === 'llamacpp' ? (llamaState().ctx ?? 0) : 0)
  const next = Math.min(now * 2, window ?? now * 2)
  return next > now ? { ...req, contextLength: next, contextAuto: false } : undefined
}

/**
 * The context a request can't do without, when the length is Stitch's choice: its prompt and a short reply (the reply
 * gets what's left of what's loaded). A model already in memory that holds this answers as it is, without a reload.
 */
function contextNeed(req: LlmRequest): number | undefined {
  return req.contextAuto ? Math.ceil(promptTokens(req) * 1.08) + Math.min(req.maxTokens ?? 2048, 2048) + 64 : undefined
}

/**
 * Get the model of a request into memory now, so a server answering other apps can still say why it couldn't before its
 * reply has started (`services/serve`); `runLlm` then finds it ready.
 */
export async function readyForRequest(req: LlmRequest, signal: AbortSignal): Promise<void> {
  const c = connector(req.connectorId)
  if (c.kind === 'llamacpp') {
    if (req.background && !llamaMayServe(req.model)) throw new Error(NOT_LOADED)
    await ggufLoaded(req.model)
    await untilStopped(llamaReady({ model: req.model, contextLength: req.contextLength, need: contextNeed(req) }), signal)
  } else if (c.kind === 'lmstudio') await prepareLmStudio(c, getSecret(c.id), req, signal)
  else if (c.id === STRATA_CONNECTOR && strata) await strata.ready(req.model, signal, promptTokens(req))
}

async function runLlmOnce(req: LlmRequest, sink: ThinkSink, signal: AbortSignal, hold: ModelHold): Promise<LlmResult> {
  let c = connector(req.connectorId)
  if (c.kind === 'llamacpp') await ggufLoaded(req.model)
  const listed = c.kind === 'llamacpp' ? undefined : c.models?.find((m) => m.id === req.model)
  // The reply's own cap, before thinking gets room on top: a continuation gets this one.
  const replyCap = req.maxTokens
  // Thinking effort: the level this model has (or none — it doesn't think), and a budget for on / off models.
  let budget: number | undefined
  if (req.effort) {
    const info = (c.kind === 'llamacpp' ? llamaModelInfo(req.model) : listed) ?? { id: req.model }
    const sup = effortSupport(c.kind, info)
    const effort = effectiveEffort(sup, req.effort)
    req = { ...req, effort }
    if (!effort) delete req.effort
    // Budget forcing: the level's budget, or the exact one asked for. Off keeps a small one: a server or template that
    // ignores the switch is cut there and the reply continued.
    if (effort && sup.how === 'budget') budget = effort === 'off' ? OFF_BUDGET : req.thinkingBudget ? clampBudget(req.thinkingBudget) : EFFORT_BUDGET[effort]
    // One known to think through every cut: no cut, room to think (`LET_THINK_ROOM`) — the answer in one request.
    if (budget !== undefined && thinksThroughOff.has(`${c.id}::${req.model}`)) {
      budget = undefined
      if (req.maxTokens) req = { ...req, maxTokens: req.maxTokens + LET_THINK_ROOM }
    }
    // Thinking spends the reply's token cap on most servers: room for it on top of the reply's own — `thinkingRoom`,
    // which the renderer sizes contexts with too (Anthropic adds it in anthropicThinking).
    const room = thinkingRoom(c.kind, sup, effort, req.thinkingBudget)
    if (room && req.maxTokens && c.kind !== 'anthropic') req = { ...req, maxTokens: req.maxTokens + room }
  }
  // Never more than the model can write in one reply: what its server lists, a known hosted cap, or one a 400 named.
  const outCap = learnedCap(c.id, req.model) ?? modelOutput(c.kind, req.model, listed?.maxOutput)
  if (outCap && req.maxTokens && req.maxTokens > outCap && c.kind !== 'anthropic') req = { ...req, maxTokens: outCap }

  // Servers that load the model with a context: an automatic one grows by the thinking room added here (the renderer
  // sized it for prompt + reply), up to the model's window; Ollama keeps the size it's loaded with.
  const loads = CONTEXT_LOADS.includes(c.kind) && c.kind !== 'device'
  const prompt = loads ? promptTokens(req) : 0
  if (loads) {
    const window = chatWindow(true, c.kind === 'llamacpp' ? llamaModelInfo(req.model)?.contextLength : listed?.contextLength, undefined)
    if (req.contextAuto && req.contextLength && req.maxTokens) {
      let n = req.contextLength
      while (window && n < window && n < (prompt + req.maxTokens) * 1.1) n *= 2
      if (window) n = Math.min(n, Math.max(window, req.contextLength))
      if (n > req.contextLength) req = { ...req, contextLength: n }
    }
    if (c.kind === 'ollama') {
      const n = ollamaNumCtx(c, req, window)
      if (n) req = { ...req, contextLength: n }
    }
  }

  activityPhase('loading')
  // Stitch's llama.cpp engine starts on demand (its port may change between runs)
  // with the requested model and at least the requested context.
  if (c.kind === 'llamacpp') {
    // Work nobody asked for never starts the engine or loads a model (unless the user lets it start by itself).
    if (req.background && !llamaMayServe(req.model)) throw new Error(NOT_LOADED)
    // Stop while it loads ends this request's wait only: the load itself is shared with other requests.
    await untilStopped(llamaReady({ model: req.model, contextLength: req.contextLength, need: contextNeed(req) }), signal)
    c = connector(req.connectorId)
  }
  // Strata (Stitch-run): started when it isn't running, with room made when its model loads with this request.
  let strataCtx: number | undefined
  if (c.id === STRATA_CONNECTOR && strata) {
    strataCtx = (await strata.ready(req.model, signal, promptTokens(req))).context
    c = connector(req.connectorId)
  }
  const key = getSecret(c.id)
  // LM Studio: load the model with the requested context / load options first, then talk to that instance.
  if (c.kind === 'lmstudio') req = { ...req, model: await prepareLmStudio(c, key, req, signal) }
  if (signal.aborted) throw new Error('Stopped')
  const conn = c
  // From here it streams from the loaded model: a reload for another request waits until it's done.
  hold.streaming()
  activityPhase('prompt', loads ? prompt : undefined)

  // The reply has to fit what's really loaded (llama.cpp and LM Studio may hold more than asked) after the prompt — with
  // a margin, the estimate undercounts code and JSON. The thinking budget then leaves room for the answer.
  const st = c.kind === 'llamacpp' ? llamaState() : undefined
  const ctx = c.kind === 'llamacpp' ? (st?.state === 'running' && st.ctx ? st.ctx : req.contextLength) : c.kind === 'lmstudio' ? (lmStudioContext(c.id, req.model) ?? req.contextLength) : req.contextLength
  if (loads && ctx && req.maxTokens) {
    const left = ctx - Math.ceil(prompt * 1.08) - 64
    if (left < req.maxTokens) req = { ...req, maxTokens: Math.max(256, left) }
  }
  // Strata refuses a request whose prompt plus max tokens runs past its context: the cap fits what's left.
  if (strataCtx && req.maxTokens) {
    const left = strataCtx - Math.ceil(promptTokens(req) * 1.08) - 64
    if (left < req.maxTokens) req = { ...req, maxTokens: Math.max(256, left) }
  }
  if (budget !== undefined && req.maxTokens && replyCap) budget = Math.max(64, Math.min(budget, req.maxTokens - Math.min(1024, replyCap)))

  const stream = (r: LlmRequest, onDelta: (t: string) => void, sig: AbortSignal, onReasoning: (t: string) => void): Promise<LlmResult> =>
    conn.kind === 'codex' ? streamCodex(r, onDelta, sig, onReasoning) : conn.kind === 'anthropic' ? streamAnthropic(conn, key, r, onDelta, sig, onReasoning) : conn.kind === 'ollama' ? streamOllama(conn, r, onDelta, sig, onReasoning) : streamOpenAi(conn, key, r, onDelta, sig, onReasoning)

  /**
   * One request, streamed: thinking is counted and past `thinkCap` the request stops (the turn carries on below); the
   * reply text stops at `replyTokens`. `before` = what earlier passes of this turn already showed.
   */
  const pass = async (r: LlmRequest, thinkCap: number | undefined, before: { text: string; reasoning: string }): Promise<Pass> => {
    const counter = new ThinkCounter()
    let words = new ThinkCounter()
    const inner = new AbortController()
    const stopInner = (): void => inner.abort()
    if (signal.aborted) inner.abort()
    else signal.addEventListener('abort', stopInner)
    let thinkCut = false
    // The reply text's length at its cut (what's still buffered in the stream after that is dropped).
    let textCut: number | undefined
    const counted: ThinkSink = {
      text: (t) => {
        if (textCut !== undefined) return
        sink.text(t)
        if (r.replyTokens === undefined) return
        words.add(t)
        if (words.tokens >= r.replyTokens) {
          textCut = splitter.content.length
          inner.abort()
        }
      },
      reasoning: (t) => {
        sink.reasoning(t)
        counter.add(t)
        if (thinkCap !== undefined && !thinkCut && counter.tokens >= thinkCap) {
          thinkCut = true
          inner.abort()
        }
      },
      reset: (content, reasoning) => {
        counter.reset(reasoning)
        words = new ThinkCounter()
        if (content) words.reset(content)
        sink.reset(before.text + content, before.reasoning + reasoning)
      }
    }
    const splitter = new ThinkSplitter(counted)
    let native = ''
    let res: LlmResult
    try {
      res = await stream(
        r,
        (t) => splitter.push(t),
        inner.signal,
        (t) => {
          native += t
          counted.reasoning(t)
        }
      )
    } catch (err) {
      if (!(thinkCut || textCut !== undefined) || signal.aborted) throw err
      res = { text: '' }
    } finally {
      signal.removeEventListener('abort', stopInner)
    }
    splitter.end()
    return { res, text: textCut === undefined ? splitter.content : splitter.content.slice(0, textCut), reasoning: (native + splitter.reasoning).trim(), thought: counter.tokens, thinkCut, textCut: textCut !== undefined }
  }

  /** Why a reply that stopped on its limit stopped: the context window filled up before its cap was spent ('context'). */
  const cutOf = (p: Pass, cap: number | undefined): LlmResult['cutOff'] => {
    if (p.textCut) return 'length'
    if (p.res.cutOff === 'context') return 'context'
    if (p.res.stopReason !== 'length' && p.res.stopReason !== 'max_tokens' && !p.res.cutOff) return undefined
    const wrote = p.res.usage?.output ?? p.thought + Math.ceil(p.text.length / 4)
    return loads && ctx && cap && wrote < cap - 32 && prompt + wrote >= ctx * 0.9 ? 'context' : 'length'
  }

  const first = await pass(req, budget, { text: '', reasoning: '' })
  let reasoning = first.reasoning
  const before = first.text
  // The reply ran out while still thinking (no budget cut, no answer yet): carry on like a budget cut, where it can.
  const rescue = !first.thinkCut && !first.textCut && !before.trim() && !!reasoning && !!cutOf(first, req.maxTokens) && CONTINUES.has(c.kind)
  if (!first.thinkCut && !rescue) {
    const usage = first.res.usage && reasoning && first.res.usage.reasoning === undefined ? { ...first.res.usage, reasoning: first.thought } : first.res.usage
    const cutOff = cutOf(first, req.maxTokens)
    return { ...first.res, usage, text: before.trim(), reasoning: reasoning || undefined, ...(first.textCut ? { stopReason: 'length' } : {}), ...(cutOff ? { cutOff } : {}) }
  }

  // Budget reached (or the cap, thinking): carry on with the thinking closed — exactly on llama.cpp (`</think>` in the
  // template's prompt), else the same request with thinking off and the thinking so far as notes after the last message.
  // Both get the reply's own cap, and notes that fit what's loaded next to the prompt and that reply.
  const thought = first.thought
  const cap = replyCap ?? req.maxTokens
  const room = loads && ctx ? ctx - Math.ceil(prompt * 1.08) - (cap ?? 0) - 160 : Infinity
  if (rescue && room < 256) {
    return { ...first.res, text: '', reasoning: reasoning || undefined, usage: first.res.usage, cutOff: cutOf(first, req.maxTokens) }
  }
  const notes = fitNotes(reasoning, Math.max(0, room))
  const next: LlmRequest = { ...req, maxTokens: cap }
  let more: LlmResult | null = null
  let extra = ''
  if (c.kind === 'llamacpp') {
    const ctrl = new AbortController()
    const stopCtrl = (): void => ctrl.abort()
    signal.addEventListener('abort', stopCtrl)
    let got = ''
    const words = new ThinkCounter()
    let cutText = false
    more = await llamaContinue(
      c,
      key,
      next,
      notes,
      (t) => {
        if (cutText) return
        got += t
        sink.text(t)
        if (next.replyTokens === undefined) return
        words.add(t)
        if (words.tokens >= next.replyTokens) {
          cutText = true
          ctrl.abort()
        }
      },
      ctrl.signal
    ).catch((err: unknown) => {
      if (signal.aborted) throw err
      return cutText ? { text: got, stopReason: 'length', cutOff: 'length' as const, forced: true } : null
    })
    signal.removeEventListener('abort', stopCtrl)
    if (more?.stopReason === 'length') more = { ...more, cutOff: 'length' }
  }
  if (!more) {
    // A model that thinks anyway (Off ignored) is cut again, and whatever it wrote is the reply.
    let p = await pass(continuationRequest(next, notes), OFF_BUDGET, { text: before, reasoning })
    extra = p.reasoning
    // It thought again and wrote nothing (a template that always thinks, a server that drops the switch): this once it
    // thinks through, with room — an empty reply helps no one.
    if (!p.text.trim() && !before.trim() && p.thinkCut && !signal.aborted) {
      thinksThroughOff.add(`${c.id}::${req.model}`)
      p = await pass({ ...next, maxTokens: (cap ?? 1024) + LET_THINK_ROOM }, undefined, { text: before, reasoning: `${reasoning}\n\n${p.reasoning}` })
      extra = `${extra}\n\n${p.reasoning}`.trim()
    }
    more = { ...p.res, text: p.text }
    const cutOff = cutOf(p, cap)
    if (cutOff) more.cutOff = cutOff
    else delete more.cutOff
    if (p.textCut) more.stopReason = 'length'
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
  if (c.id === STRATA_CONNECTOR && strata) return strata.models()
  if (!refresh && c.models?.length) return c.models
  const key = getSecret(c.id)
  let models: LlmModelInfo[]
  if (c.kind === 'codex') models = await listCodexModels()
  else if (c.kind === 'anthropic') models = await listAnthropicModels(c, key)
  else if (c.kind === 'ollama') models = await listOllamaModels(c)
  else models = await listOpenAiModels(c, key)
  db('connectors').put({ ...c, models })
  return models
}

/**
 * A local server's model list read again, the connector's document changed only when the list did (every picker follows
 * it). Throws when the server doesn't answer — what's saved then says nothing about what it has.
 */
export async function refreshModels(id: string): Promise<LlmModelInfo[]> {
  const c = connector(id)
  const key = getSecret(c.id)
  const models = c.kind === 'codex' ? await listCodexModels() : c.kind === 'anthropic' ? await listAnthropicModels(c, key) : c.kind === 'ollama' ? await listOllamaModels(c) : await listOpenAiModels(c, key)
  const now = connector(id)
  if (JSON.stringify(now.models ?? []) !== JSON.stringify(models)) db('connectors').put({ ...now, models })
  return models
}

/** Connectors whose models live with someone else: new ones appear there without Stitch hearing of it. */
function isHosted(c: LlmConnector): boolean {
  if (c.kind === 'openai-compatible') return !/\/\/(127\.|localhost|\[::1\])/.test(c.baseUrl)
  return ['openai', 'anthropic', 'gemini', 'openrouter', 'abliteration', 'codex'].includes(c.kind)
}

/** Every hosted connector's list read again, so a model released today is in the pickers by itself. Only changes are written. */
export async function refreshHostedLists(kind?: LlmConnector['kind']): Promise<void> {
  const list = db('connectors').list().filter((c): c is LlmConnector => c.category === 'llm' && c.enabled && isHosted(c as LlmConnector) && (!kind || (c as LlmConnector).kind === kind))
  for (const c of list) {
    // No key yet, or offline: the list it has stands until the next look.
    await refreshModels(c.id).catch(() => {})
  }
}

export function registerLlm(): void {
  handle('llm:models', (id, refresh) => listModels(id, refresh))
  handle('codex:status', (refresh) => (refresh ? refreshCodex() : codexStatus()))
  handle('codex:signIn', () => signInCodex())
  handle('codex:updateCli', async () => {
    await updateCodexCli()
    return codexStatus()
  })
  setTimeout(() => void refreshHostedLists(), 45_000).unref()
  setInterval(() => void refreshHostedLists(), 6 * 60 * 60_000).unref()
  // Codex is kept current while the plan connector is there; a newer one can list newer models.
  const planOn = (): boolean => db('connectors').list().some((c) => c.category === 'llm' && c.kind === 'codex' && c.enabled)
  initCodexCli(planOn)
  let cliVersion: string | undefined
  onCodexCli(() => {
    void chooseCodex().then((c) => {
      if (c?.version === cliVersion) return
      const first = cliVersion === undefined
      cliVersion = c?.version
      if (!first && planOn()) void refreshHostedLists('codex')
    })
  })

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
  handle('llm:embedModels', () => embedModels())
  handle('llm:embed', (req) => embedTexts(req.connectorId, req.model, req.input))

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
