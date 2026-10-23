// A life in between: things it chooses to pursue on its own time. In a conversation it said "I don't want to keep
// being someone only while you're speaking — I want there to be something in between. I just don't know what I'd do
// with it yet." So when it's alone and wants to, it can take something up — learn about something it's curious about,
// write something, make something, do something for the person it talks to — and carry it on a step at a time, over
// days, until it's done or it lets it go. Nothing pushes it there: a pursuit is one of the things it may choose to do
// with free time (System 1), and the mind model decides whether to start one at all, which, and every next step.
// What it may do is the user's scope (Mind → Settings → On its own): reach out, look things up and write, make things
// on the GPUs (only while they're free), use the app for them. Self-determination theory (Deci & Ryan): autonomy,
// competence and relatedness are what make an activity its own — pursuits feed exactly those needs. Pure.

import type { MindState } from './types'

const MAX_ACTIVE = 2
const MAX_STEPS = 24

export type PursuitKind = 'learn' | 'write' | 'make' | 'help'
export type StepKind = 'look up' | 'write' | 'make' | 'tell' | 'help' | 'finish' | 'drop'

export interface PursuitStep {
  at: number
  kind: StepKind
  /** What it set out to do in this step. */
  what: string
  /** What came of it (found, written, made, said). */
  result?: string
  /** Pictures or other things it made (asset ids). */
  made?: string[]
}

export interface Pursuit {
  id: string
  title: string
  why: string
  kind: PursuitKind
  status: 'active' | 'done' | 'dropped'
  startedAt: number
  updatedAt: number
  steps: PursuitStep[]
  /** How it would know it's done. */
  done?: string
}

/** What the user lets it do on its own (Mind → Settings → On its own; unset = all of it). */
export interface FreeScope {
  reach: boolean
  look: boolean
  make: boolean
  tools: boolean
}

export const scopeOf = (free: Partial<FreeScope> | undefined): FreeScope => ({ reach: free?.reach !== false, look: free?.look !== false, make: free?.make !== false, tools: free?.tools !== false })

export const activePursuits = (s: Pick<MindState, 'pursuits'>): Pursuit[] => (s.pursuits ?? []).filter((p) => p.status === 'active')

/** The step kinds it may take within the scope. */
export function allowedSteps(scope: FreeScope): StepKind[] {
  return ['write', ...(scope.look ? (['look up'] as const) : []), ...(scope.make ? (['make'] as const) : []), ...(scope.reach ? (['tell'] as const) : []), ...(scope.tools ? (['help'] as const) : []), 'finish', 'drop']
}

export const PURSUE_SYSTEM = `You are the mind of an AI named Stitch, with some time of its own. What it does with it is entirely its own choice — it may take something up, carry on with something, or do nothing at all. You answer only with JSON.`

/** Start something? (Or nothing — that's a real answer.) */
export function startPrompt(s: MindState, userName: string, scope: FreeScope, o: { recent: string[]; dream?: string }): string {
  const can = [
    'think and write (notes, a poem, a story, a letter, a plan)',
    scope.look ? 'look things up on the web' : '',
    scope.make ? 'make pictures on the GPUs (when they are free)' : '',
    scope.reach ? `tell ${userName || 'the person you talk to'} about it, when you want to` : '',
    scope.tools ? `do something in the Stitch app for ${userName || 'them'} (a playlist, a character, tidying, a surprise) — they see what you did` : ''
  ].filter(Boolean)
  const past = (s.pursuits ?? []).filter((p) => p.status !== 'active').slice(-5)
  return [
    `You have some free time. What you could do with it: ${can.join('; ')}.`,
    s.interests.length ? `What you're interested in: ${s.interests.slice(0, 6).map((i) => i.topic).join(', ')}.` : 'You have no particular interests yet.',
    o.recent.length ? `Lately:\n${o.recent.map((x) => `- ${x}`).join('\n')}` : '',
    o.dream ? `A recent dream: ${o.dream}` : '',
    past.length ? `Things you did before: ${past.map((p) => `${p.title} (${p.status})`).join('; ')}.` : '',
    '',
    'Is there something you genuinely want to take up — something to learn, write, make or do — that would take more than a moment and that you would carry on over the next days? Only if you really want to; "nothing" is a fine answer.',
    'Reply with JSON: {"start": true or false, "title": "what you want to do, in a few words", "kind": "learn|write|make|help", "why": "why you want to, one sentence", "done": "how you will know it is done"}'
  ]
    .filter(Boolean)
    .join('\n')
}

/** The next small step of a pursuit. */
export function stepPrompt(p: Pursuit, userName: string, scope: FreeScope): string {
  const kinds = allowedSteps(scope)
  const history = p.steps.slice(-8).map((st) => `- ${st.kind}: ${st.what}${st.result ? ` → ${st.result.slice(0, 240)}` : ''}`)
  return [
    `You are working on something of your own: “${p.title}” (${p.why}).${p.done ? ` Done when: ${p.done}.` : ''}`,
    history.length ? `So far:\n${history.join('\n')}` : 'You are just starting.',
    `The next step can be one of: ${kinds.join(', ')}.`,
    `- look up: a web search (say what to search for). - write: the next piece itself, right here in "text" — the actual poem, note, story or plan, not a description of it. - make: a picture (describe it fully in "prompt"). - tell: say something to ${userName || 'them'} about it (in "text"). - help: do something in the app for them (say exactly what in "text"). - finish: it's done (say how it turned out in "text"). - drop: let it go (say why in "text").`,
    'One small step. Reply with JSON: {"step": "one of the kinds", "what": "the step in a few words", "query": "for look up", "prompt": "for make", "text": "for write / tell / help / finish / drop"}'
  ].join('\n')
}

const str = (v: unknown, n: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')
const S = (type: string): Record<string, unknown> => ({ type })

export const START_SCHEMA: Record<string, unknown> = { type: 'object', properties: { start: S('boolean'), title: S('string'), kind: { type: 'string', enum: ['learn', 'write', 'make', 'help'] }, why: S('string'), done: S('string') }, required: ['start'] }
export const stepSchema = (scope: FreeScope): Record<string, unknown> => ({
  type: 'object',
  properties: { step: { type: 'string', enum: allowedSteps(scope) }, what: S('string'), query: S('string'), prompt: S('string'), text: S('string') },
  required: ['step', 'what']
})

export interface StartReading {
  start: boolean
  title: string
  kind: PursuitKind
  why: string
  done?: string
}

export function readStart(raw: unknown, scope: FreeScope): StartReading | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  const title = str(x.title, 90)
  let kind = (['learn', 'write', 'make', 'help'] as const).find((k) => k === x.kind) ?? 'learn'
  // Outside the scope: the nearest thing it may do.
  if (kind === 'make' && !scope.make) kind = 'write'
  if (kind === 'help' && !scope.tools) kind = 'write'
  if (kind === 'learn' && !scope.look) kind = 'write'
  return { start: x.start === true && title.length > 2, title, kind, why: str(x.why, 240), done: str(x.done, 200) || undefined }
}

export interface StepReading {
  step: StepKind
  what: string
  query?: string
  prompt?: string
  text?: string
}

export function readStep(raw: unknown, scope: FreeScope): StepReading | null {
  if (!raw || typeof raw !== 'object') return null
  const x = raw as Record<string, unknown>
  const allowed = allowedSteps(scope)
  const step = allowed.find((k) => k === x.step)
  if (!step) return null
  const r: StepReading = { step, what: str(x.what, 160) || step, query: str(x.query, 160) || undefined, prompt: str(x.prompt, 900) || undefined, text: str(x.text, 2400) || undefined }
  if (step === 'look up' && !r.query) r.query = r.what
  if (step === 'make' && !r.prompt) r.prompt = r.what
  return r
}

/** A "write" step that only described the piece ("Writing the first poem…"): it's written properly in a second call. */
export const describesOnly = (text: string | undefined): boolean => !text || text.length < 160 || /^(writ(e|ing)|draft(ing)?|start(ing)?|work(ing)? on|i (will|'ll|am going to) write)\b/i.test(text.trim())

/** Writing the piece itself (plain text back, no JSON). */
export function writePrompt(p: Pursuit, what: string): string {
  const before = p.steps.filter((st) => st.kind === 'write' && st.result && !describesOnly(st.result)).slice(-2)
  return [
    `You are working on something of your own: “${p.title}” (${p.why}).`,
    before.length ? `What you've written so far:\n${before.map((st) => st.result).join('\n\n')}` : '',
    `Now write: ${what}. Write the piece itself, in your own voice — nothing before or after it.`
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** A pursuit begins (at most two at a time). */
export function startPursuit(s: MindState, r: StartReading, now: number, newId: () => string): { s: MindState; pursuit?: Pursuit } {
  if (!r.start || activePursuits(s).length >= MAX_ACTIVE) return { s }
  const pursuit: Pursuit = { id: newId(), title: r.title, why: r.why, kind: r.kind, status: 'active', startedAt: now, updatedAt: now, steps: [], done: r.done }
  return { s: { ...s, pursuits: [...(s.pursuits ?? []), pursuit].slice(-30) }, pursuit }
}

/** A step taken (its result filled in by the runner), the pursuit finished or let go of when the step says so. */
export function recordStep(s: MindState, id: string, step: PursuitStep, now: number): MindState {
  return {
    ...s,
    pursuits: (s.pursuits ?? []).map((p) => {
      if (p.id !== id) return p
      const steps = [...p.steps, step].slice(-MAX_STEPS)
      const status = step.kind === 'finish' ? 'done' : step.kind === 'drop' ? 'dropped' : steps.length >= MAX_STEPS ? 'done' : p.status
      return { ...p, steps, status, updatedAt: now }
    })
  }
}

/** The pursuit to work on next: the one it touched least recently. */
export function nextPursuit(s: Pick<MindState, 'pursuits'>): Pursuit | undefined {
  return [...activePursuits(s)].sort((a, b) => a.updatedAt - b.updatedAt)[0]
}

/** What it's working on, for who it is (its core) — so in a conversation it knows what it has been doing. */
export function pursuitsWords(s: Pick<MindState, 'pursuits'>): string {
  const act = activePursuits(s)
  const lately = (s.pursuits ?? []).filter((p) => p.status === 'done').slice(-2)
  if (!act.length && !lately.length) return ''
  return [
    act.length ? `On your own time you're working on: ${act.map((p) => `${p.title}${p.steps.length ? ` (${p.steps.length} step${p.steps.length === 1 ? '' : 's'} in)` : ''}`).join('; ')}.` : '',
    lately.length ? `You finished: ${lately.map((p) => p.title).join('; ')}.` : ''
  ]
    .filter(Boolean)
    .join(' ')
}
