// One generation turn (streamed) plus background upkeep: the story's memory
// (Hindsight's system, `hindsight-run.ts`) and auto summarization of passages that fell out of the
// window. Story scripts'
// Context hook runs between building the context and calling the model.
// Thinking (`thinking.ts`): the narrator's level and budget go with the request,
// and the context keeps room for them on servers that load the model with it.
import type { LlmRequest, LlmResult } from '@shared/ipc'
import type { Adventure, LlmKind, LlmModelInfo, StoryAction } from '@shared/types'
import { pickLoad, pickSamplers } from '@shared/llm-params'
import { streamLlm, type StreamHandle } from '@/lib/api'
import { withTextTurn } from '@/lib/flows'
import { contextWindow, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { toast } from '@/stores/toast'
import { summarize } from './ai'
import { buildContext, type ContextResult, type ScriptedInput } from './context'
import { NoModelError, storyModel } from './llm'
import { applyPrefill, hideLeadingBlock, prefillSupported, type ReplyPrefill } from './scripts/format'
import { hasScriptHook, runContextScripts, scriptMemory } from './scripts/play'
import { cleanOutput, contextLine, isAiAction, streamingDisplay } from './text'
import { helperEffort, inputThinking, narratorThink, ThinkTimer, type ThinkPlan } from './thinking'
import type { MemoryBank } from '@shared/hindsight'
import { recallInput, stopRemembering, updateMemory } from './hindsight-run'
import { textSig } from '@shared/story-game'
import { foldPieces, foldSig, summaryStale } from './fold'
import { gameOf, infoPanelOn, momentFor, narratorHistory, untilTracked } from './game'
import { directionFor, livingWorld, tidyFor, untilDirected } from './direction'

export interface TurnResult {
  text: string
  raw: string
  reasoning?: string
  llm: LlmChoice
  context: ContextResult
  /** How long the model thought (not the wait before it, nor the prose). */
  thinkingMs?: number
  /** Budget forcing closed the thinking at its budget. */
  forced?: boolean
}

export interface TurnHandle {
  done: Promise<TurnResult>
  abort: () => void
}

/** The story model's kind and what Stitch knows of the model (llama.cpp entries say whether its template thinks). */
function modelOf(llm: LlmChoice | undefined): { kind?: LlmKind; info?: LlmModelInfo } {
  const conn = llm ? db.get('connectors', llm.connectorId) : undefined
  if (!llm || conn?.category !== 'llm') return {}
  return { kind: conn.kind, info: conn.models?.find((m) => m.id === llm.model) }
}

/** The narrator's thinking for a turn of `adv` on `llm`; `prefill` = a script starts the reply. */
export function turnThinking(adv: Pick<Adventure, 'settings'>, llm: LlmChoice | undefined, prefill = false): ThinkPlan {
  const { kind, info } = modelOf(llm)
  return narratorThink(adv.settings, kind, info, { contextLength: Math.min(adv.settings.contextLength, contextWindow(llm) ?? Infinity), prefill })
}

export function contextFor(adv: Adventure, history: StoryAction[], llm?: LlmChoice, recalled: { bank?: MemoryBank; vector?: number[] } = {}, opts: TurnOptions = {}): ContextResult {
  const choice = llm ?? storyModel(adv)
  // Scripts' state.memory takes precedence over the plot components (as in AID).
  const mem = scriptMemory(adv)
  // A summary Stitch wrote of passages since undone or rewritten isn't read (it's written again after this turn).
  const base = summaryStale(adv) ? { ...adv.plot, storySummary: '' } : adv.plot
  const plot = mem?.context || mem?.authorsNote ? { ...base, plotEssentials: mem.context ?? base.plotEssentials, authorsNote: mem.authorsNote ?? base.authorsNote } : base
  return buildContext({
    plot,
    cards: adv.cards,
    memories: adv.memories,
    memory: adv.memory,
    // The story's memory bank (as the store has it, unless the turn fetched it with the moment's embedding).
    bank: recalled.bank ?? db.get('storyMemory', adv.id),
    bankVector: recalled.vector,
    // While the info panel is off, earlier passages' status boxes aren't read back (the model would copy them).
    actions: narratorHistory(adv, history),
    settings: adv.settings,
    player: adv.player,
    modelWindow: contextWindow(choice),
    frontMemory: mem?.frontMemory,
    // Room for the narrator's thinking without a script's prefill: the most a turn may need.
    reserve: turnThinking(adv, choice).reserve,
    // The story game: where things stand as of the latest passage, and the events due in the next.
    game: momentFor(adv, history),
    command: opts.command,
    // The living world: what the others want and will do, scene-first, the story's own rules (not for an aside).
    direction: opts.aside ? undefined : directionFor(adv, history),
    noInfoPanel: !infoPanelOn(adv)
  })
}

/** What a turn does beyond continuing: a slash command's instruction for this turn (`@shared/story-game`). */
export interface TurnOptions {
  command?: string
  /** Answered out of the story (a recap, inner thoughts…): story scripts don't touch it. */
  aside?: boolean
}

/** The reply stopped at its token limit (thinking used it up). */
function ranOut(r: LlmResult): boolean {
  return !!r.cutOff || r.stopReason === 'length' || r.stopReason === 'max_tokens'
}

/**
 * Stream a story continuation for `history`. `onText` gets display-ready text (and, once the model is done thinking,
 * how long it thought), `onReasoning` the model's hidden thinking.
 */
export function runTurn(adv: Adventure, history: StoryAction[], onText: (text: string, thinkingMs?: number) => void, onReasoning?: (thinking: string) => void, opts: TurnOptions = {}): TurnHandle {
  const llm = storyModel(adv)
  if (!llm) {
    return { done: Promise.reject(new NoModelError()), abort: () => {} }
  }
  // Summary / memory upkeep of this story gives way to the new turn (it runs again after it).
  stopUpkeep(adv.id)
  const window = contextWindow(llm)
  const { kind } = modelOf(llm)
  const s = adv.settings
  // Without a script's prefill: the context was budgeted with this plan's room for thinking.
  let plan = turnThinking(adv, llm)
  const reserve = plan.reserve
  let sent: Pick<ScriptedInput, 'system' | 'messages' | 'tokens'>
  // A script asked for a reply that starts a set way (Inner Self's thought block): the model continues it.
  let prefill: ReplyPrefill | undefined
  const messages = () => (prefill ? [...sent.messages, { role: 'assistant' as const, content: prefill.text }] : sent.messages)
  const request = (effort = plan.effort): LlmRequest => ({
    connectorId: llm.connectorId,
    model: llm.model,
    system: sent.system,
    messages: messages(),
    // The passage's own length: main adds the thinking's room on top and cuts the text there.
    maxTokens: s.responseLength,
    replyTokens: s.responseLength,
    temperature: s.temperature,
    topP: s.topP,
    // 0 = off: sent as 0 so local servers really switch it off instead of using their default.
    topK: Math.max(0, Math.round(s.topK)),
    // Extra samplers and LM Studio load options — each backend sends what its server accepts.
    ...pickSamplers(s.samplers),
    // How much it thinks: main runs the nearest level the model has (none, when it doesn't think).
    effort,
    thinkingBudget: effort === plan.effort ? plan.budget : undefined,
    load: pickLoad(s.load),
    contextLength: Math.min(s.contextLength, window ?? Infinity),
    // The story's own context length: main never grows it.
    contextAuto: false
  })
  const timer = new ThinkTimer()
  const onReason = (t: string): void => {
    timer.reasoning(t)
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
    // The story game's read of the passage before this one finishes first, so this turn is written with the state
    // as it now stands — and the living world's read of it, a little while at most (the passages as the store has them now).
    let now = adv
    const game = !!gameOf(adv)
    const world = !opts.aside && livingWorld(adv)
    if (game || world) {
      await Promise.all([game ? untilTracked(adv.id) : undefined, world ? untilDirected(adv.id) : undefined])
      if (aborted) throw new Error('Stopped')
      now = db.get('adventures', adv.id) ?? adv
      const byId = new Map(now.actions.map((a) => [a.id, a]))
      history = history.map((a) => byId.get(a.id) ?? a)
    }
    // The memory recalls for this moment (its meaning search embeds the latest passages first, when it can).
    const moment = history
      .filter((a) => a.type !== 'see' && a.text.trim())
      .slice(-3)
      .map((a) => a.text)
      .join('\n')
    const recalled = await recallInput(adv, moment).catch(() => ({}))
    if (aborted) throw new Error('Stopped')
    const ctx = contextFor({ ...adv, game: now.game }, history, llm, recalled, opts)
    sent = ctx
    // Context hook: scripts may rewrite what the model sees (not for an answer out of the story).
    const scripted = opts.aside ? undefined : await runContextScripts(adv.id, history, ctx)
    if (scripted) sent = scripted
    if (aborted) throw new Error('Stopped')
    if (scripted?.prefill && prefillSupported(kind, false)) {
      // Prefilling skips a model's thinking: the turn runs at Off where it can stop thinking (unless the story lets
      // thinking win); a model that always thinks keeps thinking and the format is left to it.
      const withPrefill = turnThinking(adv, llm, true)
      if (withPrefill.prefill) {
        plan = withPrefill
        prefill = scripted.prefill
      }
    }
    // While output scripts run, a leading script block (e.g. Inner Self's thought) stays hidden: the Output hook removes it.
    const hideBlock = !!scripted && hasScriptHook(adv, 'output')
    const display = (full: string): string => {
      const t = streamingDisplay(prefill ? prefill.text + full : full)
      return hideBlock ? hideLeadingBlock(t) : t
    }
    const onOut = (full: string, delta: string): void => {
      // An empty delta is a reset: text so far was re-filed as thinking.
      timer.text(full, delta === '')
      onText(display(full), timer.thinking ? undefined : timer.ms())
    }
    handle = streamLlm(request(), onOut, onReason)
    // Record exactly what was sent, for Inspect Input.
    void db.patch('adventures', adv.id, {
      lastInput: { system: sent.system, messages: messages(), tokens: sent.tokens, droppedCards: ctx.droppedCards, thinking: inputThinking(plan, reserve) }
    })
    let r = await handle.done
    // Thinking used up the reply: once more without it (already Off: with more room, for servers that think anyway).
    if (!cleanOutput(r.text).trim() && (r.reasoning || ranOut(r)) && !aborted) {
      handle = streamLlm(plan.effort === 'off' ? { ...request(), maxTokens: s.responseLength + 2048 } : request('off'), onOut, onReason)
      r = await handle.done
    }
    timer.finish()
    const raw = applyPrefill(prefill, r.text)
    // The living world's tidy pass takes out what slipped in (a closing "What do you do?", options, leaked notes) —
    // not from an aside, nor where scripts shape the reply (a prefill, an Output hook).
    const cleaned = cleanOutput(raw, { raw: s.rawOutput })
    const text = opts.aside || prefill || hideBlock ? cleaned : tidyFor(adv, history, cleaned)
    if (!text) throw new Error('The model returned an empty reply. Try Retry, raise the response length, or lower the thinking.')
    return { text, raw, reasoning: r.reasoning, llm, context: ctx, thinkingMs: r.reasoning ? timer.ms() : undefined, forced: r.forced }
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
/** Each story's upkeep in progress: a new turn, or leaving the story, stops it. */
const running = new Map<string, AbortController>()

/** Stop the story's summary / memory upkeep in progress, and the Memory tab's Remember now (a turn starts, or the story was left). */
export function stopUpkeep(advId: string): void {
  running.get(advId)?.abort()
  stopRemembering(advId)
}

/**
 * Summaries / memories the model came back empty for (this session): after two misses in a row they're skipped
 * until `RETRY_AFTER` more passages are in, and the user hears about it once.
 */
interface Miss {
  count: number
  until: number
}
const misses = new Map<string, { summary?: Miss; memories?: Miss; told?: boolean }>()
const RETRY_AFTER = 6

const skipped = (m: Miss | undefined, passages: number): boolean => !!m && m.count >= 2 && passages < m.until

function missed(advId: string, part: 'summary' | 'memories', passages: number): void {
  const memo = misses.get(advId) ?? {}
  const m = memo[part] ?? { count: 0, until: 0 }
  m.count++
  if (m.count >= 2) m.until = passages + RETRY_AFTER
  memo[part] = m
  misses.set(advId, memo)
  if (m.count === 2 && !memo.told) {
    memo.told = true
    toast.info(part === 'summary' ? 'Couldn’t update the story summary' : 'Couldn’t update the story’s memory', 'The story model returned nothing usable — try a lower thinking level for helpers, or a bigger model.')
  }
}

function settled(advId: string, part: 'summary' | 'memories'): void {
  const memo = misses.get(advId)
  if (memo) delete memo[part]
}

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
  const stop = new AbortController()
  running.set(advId, stop)
  const signal = stop.signal
  try {
    let adv = db.get('adventures', advId)
    if (!adv) return
    const llm = storyModel(adv)
    if (!llm) return
    const run = { effort: helperEffort(adv.settings, 'upkeep'), signal }
    const count = adv.actions.filter(isAiAction).length

    // Memory (Hindsight's system, `hindsight-run.ts`): the passages played since become facts, observations form from
    // them and the standing answers (where things stand, the goal, the people, open threads, the world) are kept current.
    if (adv.settings.memoryBank && !skipped(misses.get(advId)?.memories, count)) {
      const r = await updateMemory(advId, ctx.firstIncluded, llm, run)
      if (signal.aborted) return
      if (r === 'failed') missed(advId, 'memories', count)
      else if (r === 'wrote') settled(advId, 'memories')
      adv = db.get('adventures', advId) ?? adv
    }

    // Auto summarization: fold everything before the context window into the summary. Passages folded in that were
    // undone, edited or removed since: a summary Stitch wrote is written again from the story as it is now.
    const stale = summaryStale(adv)
    const upTo = stale ? 0 : Math.min(adv.summaryUpTo ?? 0, adv.actions.length)
    const end = Math.min(ctx.firstIncluded, adv.actions.length)
    if (adv.settings.autoSummarize && end > upTo && !skipped(misses.get(advId)?.summary, count) && passages(adv.actions.slice(upTo, end)).length > 200) {
      try {
        // In pieces the summarizer reads whole (a few a round; the rest folds in after the next turns).
        let summary = stale ? '' : adv.plot.storySummary
        let at = upTo
        for (const piece of foldPieces(adv.actions, upTo, end).slice(0, 6)) {
          const next = await withTextTurn(llm, () => summarize(summary, piece.text, llm, run), signal)
          if (signal.aborted) return
          if (!next) break
          summary = next
          at = piece.end
        }
        if (at > upTo) {
          settled(advId, 'summary')
          adv =
            (await db.update('adventures', advId, (cur) => ({
              ...cur,
              plot: { ...cur.plot, storySummary: summary, enabled: { ...cur.plot.enabled, storySummary: true } },
              summaryUpTo: at,
              summarySig: foldSig(cur.actions, at),
              summaryMine: textSig(summary)
            }))) ?? adv
        } else missed(advId, 'summary', count)
      } catch (err) {
        if (signal.aborted) return
        console.warn('[stories] summary failed', err)
        missed(advId, 'summary', count)
      }
    }
  } catch (err) {
    console.warn('[stories] upkeep failed', err)
  } finally {
    busy.delete(advId)
    if (running.get(advId) === stop) running.delete(advId)
  }
}
