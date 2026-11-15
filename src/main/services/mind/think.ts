// The mind's slow work on the mind model (docs/MIND.md §2 "Two speeds"): the deep appraisal after a reply, the
// night's dream, a thought alone and what it looks up. Every call is small JSON in the shape its schema gives
// (constrained where the server can — small models then never break it), thinks as much as the task and what's at
// stake call for (`@shared/mind/deliberate`), and never runs under a reply streaming from the same model or while a
// different llama.cpp model would have to be swapped in mid-conversation.

import type { WebPage, WebSearchResult } from '@shared/ipc'
import type { ThinkingEffort } from '@shared/llm-params'
import { db } from '../../store'
import { getSettings } from '../../settings'
import { invokeHandler } from '../../ipc'
import { runLlm } from '../llm'
import { modelUses } from '../llm/inuse'
import { llamaMayServe, llamaState } from '../llama'

/** A text model: connector + model id. */
export interface LlmChoice {
  connectorId: string
  model: string
}

const MIN = 60_000

/** The model the unconscious runs on: Settings → Mind, else the default text model. */
export function mindModel(): LlmChoice | null {
  const s = getSettings()
  const pick = s.mind?.llm ?? s.defaultLlm
  if (!pick?.connectorId || !pick.model) return null
  const c = db('connectors').get(pick.connectorId)
  return c && c.category === 'llm' && c.enabled ? { connectorId: pick.connectorId, model: pick.model } : null
}

export function modelName(llm: LlmChoice | null): string | undefined {
  if (!llm) return undefined
  const c = db('connectors').get(llm.connectorId)
  return `${llm.model.replace(/\.gguf$/i, '')}${c ? ` · ${c.name}` : ''}`
}

const KINDS = ['llamacpp', 'lmstudio', 'ollama', 'openai', 'openai-compatible', 'anthropic', 'strata', 'gemini', 'openrouter', 'abliteration', 'codex']

/** Any model streaming a reply right now (the PC is busy answering someone). */
export const anyStreaming = (): boolean => KINDS.some((kind) => modelUses({ kind }, true) > 0)

/**
 * Whether the mind model may run now: not while it's answering, and — on llama.cpp, which holds one model at a time —
 * not when another model is loaded and someone talked in the last 20 minutes (the swap would stall the conversation).
 */
export function mayRun(llm: LlmChoice, lastUserAt?: number): boolean {
  if (modelUses({ connectorId: llm.connectorId, model: llm.model }, true) > 0) return false
  // Its work is nobody's request: it never loads the text model by itself (`llamaMayServe`).
  if (!modelHere(llm)) return false
  const c = db('connectors').get(llm.connectorId)
  if (c?.category === 'llm' && c.kind === 'llamacpp') {
    const st = llamaState()
    const loaded = st.modelId ?? st.model
    const other = !!loaded && loaded.replace(/\.gguf$/i, '') !== llm.model.replace(/\.gguf$/i, '')
    if (other && (modelUses({ kind: 'llamacpp' }) > 0 || (lastUserAt && Date.now() - lastUserAt < 20 * MIN))) return false
  }
  return true
}

/**
 * Can this model answer work nobody asked for without being loaded for it? Stitch's llama.cpp engine only when it
 * already holds it (or may start by itself — `llamaMayServe`); other servers load their own models as they always did.
 */
export function modelHere(llm: LlmChoice | null | undefined): boolean {
  if (!llm) return false
  const c = db('connectors').get(llm.connectorId)
  return !(c?.category === 'llm' && c.kind === 'llamacpp') || llamaMayServe(llm.model)
}

/** The model a chat's turns run on, as the window picks it: its own, else the chat area's, else the default. */
export function chatModel(chatId: string): LlmChoice | null {
  const c = db('chats').get(chatId)
  const s = getSettings()
  return c?.llm ?? s.areaLlm?.chat ?? s.defaultLlm ?? null
}

/** The first JSON object in a reply (code fences, prose around it). */
export function looseJson(text: string): unknown {
  const t = text.replace(/```(?:json)?/gi, '').trim()
  const a = t.indexOf('{')
  const b = t.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(t.slice(a, b + 1))
  } catch {
    // Trailing commas, the commonest small-model slip.
    try {
      return JSON.parse(t.slice(a, b + 1).replace(/,\s*([}\]])/g, '$1'))
    } catch {
      return null
    }
  }
}

export interface AskOpts {
  /** The reply's JSON shape (constrained decoding where the server does it). */
  schema?: Record<string, unknown>
  /** How much to think first (the model's nearest level; off when it doesn't think). */
  effort?: ThinkingEffort
  /** Sampling temperature (0.55 when unset): the sleep's recall tests near 0, its dreams high. */
  temperature?: number
}

/**
 * One small JSON question to the mind model. A reply it can't read after thinking is asked once more without
 * thinking (a thinking model sometimes spends its room before it answers).
 */
export async function askJson(llm: LlmChoice, system: string, prompt: string, maxTokens: number, opts: AskOpts = {}): Promise<unknown> {
  const once = async (effort: ThinkingEffort): Promise<unknown> => {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), (effort === 'off' ? 3 : 6) * MIN)
    try {
      const r = await runLlm(
        {
          connectorId: llm.connectorId,
          model: llm.model,
          system,
          messages: [{ role: 'user', content: prompt }],
          maxTokens,
          temperature: opts.temperature ?? 0.55,
          json: true,
          ...(opts.schema ? { jsonSchema: opts.schema } : {}),
          effort,
          background: true
        },
        { text: () => {}, reasoning: () => {}, reset: () => {} },
        ac.signal
      )
      return looseJson(r.text)
    } finally {
      clearTimeout(timer)
    }
  }
  const effort = opts.effort ?? 'off'
  const first = await once(effort)
  return first ?? (effort !== 'off' ? once('off') : null)
}

/** A short piece of plain text from the mind model (something it writes on its own time). */
export async function askText(llm: LlmChoice, system: string, prompt: string, maxTokens: number, effort: ThinkingEffort = 'off'): Promise<string> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 6 * MIN)
  try {
    const r = await runLlm({ connectorId: llm.connectorId, model: llm.model, system, messages: [{ role: 'user', content: prompt }], maxTokens, temperature: 0.8, effort, background: true }, { text: () => {}, reasoning: () => {}, reset: () => {} }, ac.signal)
    return r.text.trim()
  } finally {
    clearTimeout(timer)
  }
}

/** A web search and the top page, for what it wonders about alone (Stitch's own SearXNG). */
export async function lookUp(query: string): Promise<{ text: string; source?: string } | null> {
  try {
    const r = (await invokeHandler('web:search', [{ query }])) as WebSearchResult
    const top = r.results.slice(0, 4)
    if (!top.length) return null
    let page = ''
    let source = top[0].url
    try {
      const p = (await invokeHandler('web:page', [top[0].url, 3000])) as WebPage
      page = p.text.slice(0, 2400)
      source = p.title ? `${p.title} (${p.url})` : p.url
    } catch {
      /* the snippets will do */
    }
    const snippets = top.map((x) => `- ${x.title}: ${x.snippet.slice(0, 240)}`).join('\n')
    return { text: `${snippets}${page ? `\n\nFrom the top page:\n${page}` : ''}`, source }
  } catch {
    return null
  }
}

/** Renders queued or running (its time alone stays out of their way). */
export async function rendering(): Promise<boolean> {
  try {
    const jobs = (await invokeHandler('gen:jobs', [])) as { status: string }[]
    return jobs.some((j) => j.status === 'queued' || j.status === 'running')
  } catch {
    return false
  }
}
