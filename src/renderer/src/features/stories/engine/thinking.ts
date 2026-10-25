// Thinking in stories, on the chat's effort scale (`@shared/llm-params`). The narrator thinks at its own level (Low
// unless the story says otherwise — stories favour quick turns) and, on models Stitch budget-forces or that take a
// budget, for about as many tokens as the story sets; the helpers that call the story model (the scene director, who
// says what, summary and memory, story characters, covers and prompts) think at theirs (Off unless set). Main adds
// the thinking's room on top of the reply's cap; on servers that load the model with the story's context, that many
// tokens of the context are kept free (`reserve`) so a long story never leaves the model no room to think. A script
// that starts the reply for the model (Inner Self's thought block) wins over thinking where the model can stop
// thinking: that turn runs at Off. Thinking never reaches the story or the context; `keep` says which passages keep it.
// Pure apart from Settings' default for stories — `scripts/test-story-thinking.mjs` tests it.
import type { AdventureSettings, LlmKind, LlmModelInfo, StoryAction, StoryHelper, StoryThinking } from '@shared/types'
import {
  ANTHROPIC_BUDGET,
  CONTEXT_LOADS,
  EFFORT_BUDGET,
  OFF_BUDGET,
  STORY_EFFORT,
  clampBudget,
  effectiveEffort,
  effortFromReasoning,
  effortLabel,
  effortSupport,
  takesBudget,
  thinkReserve,
  thinkingRoom,
  type EffortSupport,
  type ThinkingEffort
} from '@shared/llm-params'
import { useSettings } from '@/stores/settings'
import { isAiAction } from './text'

export const HELPERS: { id: StoryHelper; label: string; help: string }[] = [
  { id: 'director', label: 'Scene director', help: 'Plans each still and clip: the place, the camera, who stands where.' },
  { id: 'speakers', label: 'Who says what', help: 'Works out who speaks each line when a passage is narrated.' },
  { id: 'upkeep', label: 'Summary & memory', help: 'Writes the story’s memory (scenes, status, relationships, goal) and folds older passages into the summary.' },
  { id: 'world', label: 'Living world', help: 'After each passage, notes what the other characters want and will do next, so they act on their own.' },
  { id: 'characters', label: 'Story characters', help: 'Reads cards and passages for looks, personality and voice.' },
  { id: 'writing', label: 'Covers & prompts', help: 'Writes cover prompts.' }
]

/** AI passages that keep their thinking with `keep: 'last'` (older ones let it go when the story is saved). */
export const KEEP_LAST = 3

/** A story's thinking with every default filled in. */
export interface ThinkingChoice {
  effort: ThinkingEffort
  budget?: number
  helpers: ThinkingEffort | 'story'
  helper: Partial<Record<StoryHelper, ThinkingEffort | 'story'>>
  show: 'collapsed' | 'open' | 'hidden'
  keep: 'last' | 'all' | 'none'
  scripts: 'format' | 'think'
}

/** Settings' default for stories that have no thinking settings of their own. */
function appThinking(): StoryThinking | undefined {
  return useSettings.getState().settings?.stories?.thinking
}

/** The story's own thinking, else the older `reasoning` switch for the narrator, else Settings' default, else the app's. */
export function storyThinking(s?: Pick<AdventureSettings, 'thinking' | 'reasoning'>, app: StoryThinking | undefined = appThinking()): ThinkingChoice {
  const own = s?.thinking
  const legacy = effortFromReasoning(s?.reasoning)
  const ownLevel = own?.effort ?? legacy
  return {
    effort: ownLevel ?? app?.effort ?? STORY_EFFORT,
    // A budget belongs to the level it was set with.
    budget: own?.budget ?? (ownLevel === undefined ? app?.budget : undefined),
    helpers: own?.helpers ?? app?.helpers ?? 'off',
    helper: { ...app?.helper, ...own?.helper },
    show: own?.show ?? app?.show ?? 'collapsed',
    keep: own?.keep ?? app?.keep ?? 'last',
    scripts: own?.scripts ?? app?.scripts ?? 'format'
  }
}

/**
 * A settings change to some of the story's thinking (undefined = back to the default). A new narrator level lets go
 * of the budget set for the old one, and of the older thinking switch.
 */
export function thinkingPatch(s: Pick<AdventureSettings, 'thinking' | 'reasoning'>, patch: Partial<StoryThinking>): Pick<AdventureSettings, 'thinking' | 'reasoning'> {
  const next: StoryThinking = { ...s.thinking, ...patch }
  if ('effort' in patch && !('budget' in patch)) delete next.budget
  if (next.helper) {
    const helper = Object.fromEntries(Object.entries(next.helper).filter(([, v]) => v !== undefined))
    next.helper = Object.keys(helper).length ? helper : undefined
  }
  for (const k of Object.keys(next) as (keyof StoryThinking)[]) if (next[k] === undefined) delete next[k]
  return { thinking: Object.keys(next).length ? next : undefined, reasoning: 'effort' in patch ? undefined : s.reasoning }
}

/** How much one of the story's helpers thinks (main runs the nearest level the model has). */
export function helperEffort(s: Pick<AdventureSettings, 'thinking' | 'reasoning'> | undefined, h: StoryHelper): ThinkingEffort {
  const t = storyThinking(s)
  const v = t.helper[h] ?? t.helpers
  return v === 'story' ? t.effort : v
}

const NONE: EffortSupport = { levels: [], recommended: 'off', how: 'none' }

/** What the model does with the scale, with the story's own recommended level (the narrator's slider marks it). */
export function storyEffortSupport(kind: LlmKind | undefined, info: Pick<LlmModelInfo, 'id' | 'reasoning' | 'thinks'> | undefined): EffortSupport {
  const sup = kind ? effortSupport(kind, info ?? { id: '' }) : NONE
  return sup.levels.length ? { ...sup, recommended: effectiveEffort(sup, STORY_EFFORT) ?? sup.recommended } : sup
}

/** The narrator's thinking for one turn. */
export interface ThinkPlan {
  /** The level sent (main runs the nearest the model has — it may know the model better than this window does). */
  effort: ThinkingEffort
  /** The level it runs at on this model, as far as Stitch knows here (undefined = the model doesn't think). */
  runs?: ThinkingEffort
  /** `LlmRequest.thinkingBudget`: the story's own budget, or the level's lowered to fit the context (unset = the level's). */
  budget?: number
  /** The budget a slider starts from: the level's own (undefined = no limit, or the provider decides). */
  levelBudget?: number
  /** The budget the story wanted was lowered to this so the thinking fits the loaded context. */
  capped?: number
  /** Tokens of the loaded context kept free for the thinking (servers that load the model with the story's context). */
  reserve: number
  /** Tokens main adds on top of the reply's cap for the thinking. */
  room: number
  /** A script's reply prefill may be sent: the model won't think first (Off, or it doesn't think). */
  prefill: boolean
  /** The model takes an exact budget (budget-forced, Claude's budget models, OpenRouter). */
  takesBudget: boolean
  support: EffortSupport
}

/** The budget a level has on its own (what the slider resets to); undefined = no limit / the provider decides. */
function levelBudget(kind: LlmKind, e: ThinkingEffort | undefined): number | undefined {
  if (!e || e === 'off') return undefined
  if (kind === 'anthropic') return ANTHROPIC_BUDGET[e]
  return EFFORT_BUDGET[e]
}

/**
 * Plan the narrator's thinking. `contextLength` = the context the model reads the story in (the story's, within the
 * model's window); `prefill` = a script wants to start the reply (it gets its way where the model can stop thinking,
 * unless the story lets thinking win). Without a prefill the plan is the most room a turn may need, so the context is
 * budgeted with it before scripts run.
 */
export function narratorThink(
  s: Pick<AdventureSettings, 'thinking' | 'reasoning' | 'responseLength'>,
  kind: LlmKind | undefined,
  info: Pick<LlmModelInfo, 'id' | 'reasoning' | 'thinks'> | undefined,
  opts: { contextLength: number; prefill?: boolean }
): ThinkPlan {
  const t = storyThinking(s)
  const support = storyEffortSupport(kind, info)
  const thinks = support.levels.length > 0
  let effort = t.effort
  let prefill = false
  if (opts.prefill && (!thinks || (t.scripts === 'format' && support.levels.includes('off')))) {
    // Sent as an explicit Off even where Stitch thinks the model doesn't think: the server may know better.
    effort = 'off'
    prefill = true
  }
  const runs = effectiveEffort(support, effort)
  const takes = !!kind && takesBudget(kind, info?.id, support)
  const loads = !!kind && CONTEXT_LOADS.includes(kind)
  // On a loaded context the story keeps at least half of what's left after the reply.
  const half = Math.max(0, Math.floor((opts.contextLength - s.responseLength) / 2))
  const own = kind ? levelBudget(kind, runs) : undefined
  let budget: number | undefined
  let capped: number | undefined
  if (takes && runs && runs !== 'off') {
    const want = t.budget !== undefined ? clampBudget(t.budget) : own
    budget = t.budget !== undefined ? want : undefined
    if (loads && (want ?? Infinity) > half) budget = capped = half
  }
  let reserve = 0
  if (kind && loads && runs) {
    // Models with levels think about as much as a budget model at the same level (their headroom is only a cap).
    const expected = budget ?? (support.how === 'native' && runs !== 'off' ? EFFORT_BUDGET[runs] : undefined)
    reserve = Math.min(half, runs === 'off' ? (support.how === 'budget' ? OFF_BUDGET : 0) : thinkReserve(kind, runs, support.how, expected))
  }
  return {
    effort,
    runs,
    budget,
    levelBudget: own,
    capped,
    reserve,
    room: kind ? thinkingRoom(kind, support, runs, budget) : 0,
    prefill,
    takesBudget: takes,
    support
  }
}

/** What Inspect input records of a turn's thinking: the level it runs at, its budget and the context kept free. */
export function inputThinking(plan: ThinkPlan, reserve = plan.reserve): { effort?: ThinkingEffort; budget?: number; reserve: number } {
  return { effort: plan.runs, budget: plan.budget ?? (plan.takesBudget && plan.runs !== 'off' ? plan.levelBudget : undefined), reserve }
}

/** Inspect input's line: "Thinking: Low · budget 1,024 · 1,024 tokens kept free". */
export function describeThinking(x: { effort?: ThinkingEffort; budget?: number; reserve: number } | undefined): string | undefined {
  if (!x?.effort) return undefined
  const parts = [`Thinking: ${effortLabel(x.effort)}`]
  if (x.budget) parts.push(`budget ${x.budget.toLocaleString('en-US')}`)
  if (x.reserve) parts.push(`${x.reserve.toLocaleString('en-US')} tokens kept free`)
  return parts.join(' · ')
}

/** What a new passage saves of its thinking (nothing with `keep: 'none'` — the play screen keeps it for the session). */
export function passageThinking(keep: ThinkingChoice['keep'], thought: { text: string; ms?: number; forced?: boolean } | undefined): Pick<StoryAction, 'reasoning' | 'thinkingMs' | 'thinkingForced'> {
  if (!thought?.text || keep === 'none') return { reasoning: undefined, thinkingMs: undefined, thinkingForced: undefined }
  return { reasoning: thought.text, thinkingMs: thought.ms, thinkingForced: thought.forced || undefined }
}

/** AI passages past the ones `keep` holds on to let their thinking go (the same array when nothing changes). */
export function keepThinking(actions: StoryAction[], keep: ThinkingChoice['keep']): StoryAction[] {
  if (keep === 'all') return actions
  let out: StoryAction[] | undefined
  let seen = 0
  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i]
    if (!isAiAction(a)) continue
    seen++
    if (keep === 'last' && seen <= KEEP_LAST) continue
    if (a.reasoning === undefined && a.thinkingMs === undefined && a.thinkingForced === undefined) continue
    const { reasoning: _r, thinkingMs: _ms, thinkingForced: _f, ...rest } = a
    out ??= actions.slice()
    out[i] = rest
  }
  return out ?? actions
}

/**
 * How long the model thought: from its first thinking (or a template's opening text re-filed as thinking — a reset)
 * until the reply's text starts while there is thinking; a reset that empties the text again reopens it. Waiting
 * behind a render or the prose itself never counts.
 */
export class ThinkTimer {
  private first?: number
  private start?: number
  private end?: number
  private resetAt?: number
  private thought = false
  private shown = false

  /** The reply's text so far; `reset` = earlier text was re-filed as thinking. */
  text(full: string, reset = false, now = Date.now()): void {
    this.first ??= now
    if (reset) this.resetAt = this.first
    this.shown = !!full.trim()
    if (!this.shown) this.end = undefined
    else if (this.thought) this.end ??= now
  }

  /** The thinking so far. */
  reasoning(full: string, now = Date.now()): void {
    if (!full) return
    this.first ??= now
    this.start ??= this.resetAt ?? now
    this.thought = true
    if (this.shown) this.end ??= now
  }

  /** The reply is over (thinking with no text after it ends here). */
  finish(now = Date.now()): void {
    if (this.start !== undefined) this.end ??= now
  }

  /** Thinking time so far (still counting while it thinks); undefined = it hasn't thought. */
  ms(now = Date.now()): number | undefined {
    return this.start === undefined ? undefined : Math.max(0, (this.end ?? now) - this.start)
  }

  /** Still thinking (no text after it yet). */
  get thinking(): boolean {
    return this.start !== undefined && this.end === undefined
  }
}
