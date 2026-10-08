// One generation turn (streamed) plus background upkeep: auto summarization
// of passages that fell out of the window and the memory bank. Story scripts'
// Context hook runs between building the context and calling the model.
import type { Adventure, StoryAction } from '@shared/types'
import { pickLoad, pickSamplers, reasoningOptions } from '@shared/llm-params'
import { streamLlm, type StreamHandle } from '@/lib/api'
import { withTextTurn } from '@/lib/flows'
import { contextWindow, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { extractMemories, summarize } from './ai'
import { buildContext, type ContextResult, type ScriptedInput } from './context'
import { NoModelError, storyModel } from './llm'
import { applyPrefill, hideLeadingBlock, prefillSupported, type ReplyPrefill } from './scripts/format'
import { hasScriptHook, runContextScripts, scriptMemory } from './scripts/play'
import { cleanOutput, contextLine, isAiAction, streamingDisplay } from './text'
import { nanoid } from 'nanoid'

export interface TurnHandle {
  done: Promise<{ text: string; raw: string; reasoning?: string; llm: LlmChoice; context: ContextResult }>
  abort: () => void
}

/** Models seen emitting reasoning: they get extra output headroom (thinking eats tokens on some servers). */
const reasoners = new Set<string>()
const REASONING_HINT = /(think|reason|r1\b|qwq|qwen3|gpt-oss|magistral|deepseek|o[134]-|o[134]$)/i
export function isReasoner(model: string): boolean {
  return reasoners.has(model) || REASONING_HINT.test(model)
}

export function contextFor(adv: Adventure, history: StoryAction[], llm?: LlmChoice): ContextResult {
  const choice = llm ?? storyModel(adv)
  // Scripts' state.memory takes precedence over the plot components (as in AID).
  const mem = scriptMemory(adv)
  const plot = mem?.context || mem?.authorsNote ? { ...adv.plot, plotEssentials: mem.context ?? adv.plot.plotEssentials, authorsNote: mem.authorsNote ?? adv.plot.authorsNote } : adv.plot
  return buildContext({
    plot,
    cards: adv.cards,
    memories: adv.memories,
    actions: history,
    settings: adv.settings,
    player: adv.player,
    modelWindow: contextWindow(choice),
    frontMemory: mem?.frontMemory
  })
}

/** Stream a story continuation for `history`. `onText` gets display-ready text, `onReasoning` the model's hidden thinking. */
export function runTurn(adv: Adventure, history: StoryAction[], onText: (text: string) => void, onReasoning?: (thinking: string) => void): TurnHandle {
  const llm = storyModel(adv)
  if (!llm) {
    return { done: Promise.reject(new NoModelError()), abort: () => {} }
  }
  const window = contextWindow(llm)
  const conn = db.get('connectors', llm.connectorId)
  const canThink = conn?.category === 'llm' && reasoningOptions(conn.kind, conn.models?.find((m) => m.id === llm.model)).length > 1
  const s = adv.settings
  let sent: Pick<ScriptedInput, 'system' | 'messages' | 'tokens'>
  // A script asked for a reply that starts a set way (Inner Self's thought block): the model continues it.
  let prefill: ReplyPrefill | undefined
  const messages = () => (prefill ? [...sent.messages, { role: 'assistant' as const, content: prefill.text }] : sent.messages)
  const request = (extra: number) => ({
    connectorId: llm.connectorId,
    model: llm.model,
    system: sent.system,
    messages: messages(),
    maxTokens: s.responseLength + extra,
    temperature: s.temperature,
    topP: s.topP,
    // 0 = off: sent as 0 so local servers really switch it off instead of using their default.
    topK: Math.max(0, Math.round(s.topK)),
    // Extra samplers, thinking and LM Studio load options — each backend sends what its server accepts.
    ...pickSamplers(s.samplers),
    // Only to models that can switch thinking (a stored "Off" must not reach one that can't).
    reasoning: canThink ? s.reasoning : undefined,
    load: pickLoad(s.load),
    contextLength: Math.min(s.contextLength, window ?? Infinity)
  })
  const onReason = (t: string): void => {
    if (t) reasoners.add(llm.model)
    onReasoning?.(t)
  }
  let handle: StreamHandle | undefined
  let aborted = false
  // Stop also ends a wait behind a render ("Finishing the picture first").
  const stopper = new AbortController()
  // While a story plan lets this model go for its pictures (they take turns on a GPU), the turn waits for the render
  // in progress and holds the model until the reply is done (`withTextTurn`).
  const done = withTextTurn(llm, async () => {
    // Stopped before it began: no scripts run, nothing is sent.
    if (aborted) throw new Error('Stopped')
    const ctx = contextFor(adv, history, llm)
    sent = ctx
    // Context hook: scripts may rewrite what the model sees.
    const scripted = await runContextScripts(adv.id, history, ctx)
    if (scripted) sent = scripted
    if (aborted) throw new Error('Stopped')
    if (scripted?.prefill && conn?.category === 'llm') {
      // Prefilling skips a thinking model's reasoning, so only when the model won't think first.
      const def = conn.models?.find((m) => m.id === llm.model)?.reasoning?.default
      const thinking = canThink && s.reasoning ? s.reasoning !== 'off' : def ? def !== 'off' : isReasoner(llm.model)
      if (prefillSupported(conn.kind, thinking)) prefill = scripted.prefill
    }
    // While output scripts run, a leading script block (e.g. Inner Self's thought) stays hidden: the Output hook removes it.
    const hideBlock = !!scripted && hasScriptHook(adv, 'output')
    const display = (full: string): string => {
      const t = streamingDisplay(prefill ? prefill.text + full : full)
      return hideBlock ? hideLeadingBlock(t) : t
    }
    handle = streamLlm(request(!(canThink && s.reasoning === 'off') && isReasoner(llm.model) ? 1536 : 0), (full) => onText(display(full)), onReason)
    // Record exactly what was sent, for Inspect Input.
    void db.patch('adventures', adv.id, {
      lastInput: { system: sent.system, messages: messages(), tokens: sent.tokens, droppedCards: ctx.droppedCards }
    })
    let r = await handle.done
    // Thinking used up the whole budget: try once more with room for the reply.
    if (!cleanOutput(r.text).trim() && r.reasoning && !aborted) {
      handle = streamLlm(request(2048), (full) => onText(display(full)), onReason)
      r = await handle.done
    }
    const raw = applyPrefill(prefill, r.text)
    const text = cleanOutput(raw, { raw: s.rawOutput })
    if (!text) throw new Error('The model returned an empty reply. Try Retry, or raise the response length.')
    return { text, raw, reasoning: r.reasoning, llm, context: ctx }
  }, stopper.signal)
  return {
    done,
    abort: () => {
      aborted = true
      stopper.abort()
      handle?.abort()
    }
  }
}

// ─── Background upkeep ───────────────────────────────────────────────────────

const busy = new Set<string>()

function passages(actions: StoryAction[]): string {
  return actions
    .filter((a) => a.type !== 'see' && a.text.trim())
    .map((a) => (isAiAction(a) ? a.text.trim() : contextLine(a)))
    .join('\n\n')
}

/** Run after a successful turn. Never throws. */
export async function upkeep(advId: string, ctx: ContextResult): Promise<void> {
  if (busy.has(advId)) return
  busy.add(advId)
  try {
    let adv = db.get('adventures', advId)
    if (!adv) return
    const llm = storyModel(adv)
    if (!llm) return

    // Auto summarization: fold everything before the context window into the summary.
    const upTo = adv.summaryUpTo ?? 0
    if (adv.settings.autoSummarize && ctx.firstIncluded > upTo) {
      const text = passages(adv.actions.slice(upTo, ctx.firstIncluded))
      if (text.length > 200) {
        const summary = await withTextTurn(llm, () => summarize(adv!.plot.storySummary, text, llm))
        if (summary) {
          adv =
            (await db.update('adventures', advId, (cur) => ({
              ...cur,
              plot: { ...cur.plot, storySummary: summary, enabled: { ...cur.plot.enabled, storySummary: true } },
              summaryUpTo: ctx.firstIncluded
            }))) ?? adv
        }
      }
    }

    // Memory bank: every ~8 actions, remember a few durable facts.
    if (adv.settings.memoryBank) {
      const last = adv.memories.reduce((m, x) => Math.max(m, x.upTo), -1)
      const end = adv.actions.length - 1
      if (end - last >= 8) {
        const memories = adv.memories.map((m) => m.text)
        const facts = await withTextTurn(llm, () => extractMemories(passages(adv!.actions.slice(last + 1)), memories, llm))
        if (facts.length) {
          const now = Date.now()
          await db.update('adventures', advId, (cur) => ({
            ...cur,
            memories: [...cur.memories, ...facts.map((text) => ({ id: nanoid(8), text, upTo: end, createdAt: now }))]
          }))
        }
      }
    }
  } catch (err) {
    console.warn('[stories] upkeep failed', err)
  } finally {
    busy.delete(advId)
  }
}
