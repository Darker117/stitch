// Sleep (docs/MIND.md §9) — "Language Models Need Sleep: Learning to Self-Modify and Consolidate Memories" (Behrouz,
// Hashemi, Javanmard & Mirrokni, arXiv 2606.03979; Google Research's SLEEP framework) on Stitch's mind.
//
// The paper's model has a continuum memory system: blocks that update at falling frequencies (in-context memory, then
// levels with chunks 1k → 5k → 10k). Awake it takes input; asleep it takes none and does two things:
//   1. Memory consolidation (NREM): Compute → Consolidate → Update. A new low-rank expert is added to the slower level
//      (parameter expansion: new knowledge gets parameters of its own, nothing old is overwritten) and only it is
//      trained, by Knowledge Seeding — the teacher (the model with its fast memory) writes samples D_T; the student
//      (the fast memory reset, the new expert added) completes a random prefix of each (on-policy, Learning to
//      Imitate) for the reward r = γ·r_sem + (1−γ)·r_abs (a frozen judge's "same meaning", and 1 − z/max when the edit
//      distance z ≤ z₀), objective (1−α)·E[r] − α·E[divergence from the teacher]. Then the expert is activated and the
//      sender's temporary parameters are reset (synaptic pruning).
//   2. Dreaming (REM): for a task (C, τ), m synthetic dreams sampled from the model given C with random expert routing,
//      the top-k by importance (the gradient each would make) plus b at random, each tried on an isolated copy — reward
//      1 when τ improves — and the generator trained on the rewarded ones (ReST-EM).
//
// Stitch's models can't be trained (hosted APIs, GGUFs), so its parameters are what it always carries into a
// conversation: its long-term knowledge (`SleepState.blocks`), which reaches its core prompt (the slow levels, stable
// all day like weights) and its felt sense (routed by what's in front of it). Everything else is the paper's method:
//   - Levels: episodic memories (fast, every exchange) → nights (a block each consolidation) → weeks (5 nights' blocks)
//     → core (2 weeks' blocks) — the paper's 1k → 5k → 10k. A fast chunk is `CHUNK` memories; memory that hasn't been
//     slept on builds sleep pressure (Tononi & Cirelli: learning drives the need for sleep — `sleepLoad`).
//   - Expansion: every consolidation writes a new block (≤ `BLOCK_ITEMS` short items: d_low ≪ d) and never edits an
//     older one; it stays out of reach until Update.
//   - Knowledge Seeding: the teacher = the mind model with the sender in its context writes the block and D_T; the
//     student = the mind model with the rest of its knowledge and the new block, the sender out of its context,
//     completes a random cut of each sample; the teacher judges each completion — the same meaning (r_sem) and whether
//     it says what didn't happen (the divergence); r_abs is the edit distance, in code. Short of `TARGET_J`, only the
//     new block is optimised once more on the teacher's corrections, over the same D_T and the same cuts (`ROUNDS`),
//     and the better round is kept.
//   - Update: the block is activated; what held is reset in the sender — episodes step back from coming to mind by
//     themselves (never lost: storage strength never goes down), absorbed blocks are removed, used-up scratch (dropped
//     thoughts, done intentions) is cleared — and what didn't hold stays where it was for dreaming to practise.
//   - Dreaming: τ = the samples it missed, the ones it holds only partly, and two it holds well (a dream that breaks
//     something earns nothing); C = the memories behind them and tonight's block; m dreams (SEAL-style self-edits:
//     implications, restatements, a question with its answer, a link, a use), each routed to a random piece of
//     unrelated knowledge; importance = the change a dream would make (relevance to C × novelty against what it
//     knows) — the gradient's stand-in; top-k + b random, each tried on an isolated copy (the student with that dream
//     added) against the same cuts as the copy without it; reward 1 when τ improves; rewarded dreams join its
//     knowledge (the M-step) and are the generator's examples on the next nights (ReST-EM).
// Pure: the service supplies the model through `SleepRun.ask` and says whether it's still asleep.

import type { Memory, MindState } from './types'
import { terms } from '../hindsight'
import { clamp } from './affect'

const DAY = 86_400_000

export type KnowLevel = 1 | 2 | 3

export const LEVEL_NAMES: Record<KnowLevel, string> = { 1: 'nights', 2: 'weeks', 3: 'core' }
/** A fast chunk: memories laid down awake before they press to be slept on. */
export const CHUNK = 40
/** Blocks of the level below that make one block of this level (the paper's 1k → 5k → 10k: ×5, then ×2). */
export const PROMOTE: Record<2 | 3, number> = { 2: 5, 3: 2 }
/** A block's size (the expert's low rank). */
export const BLOCK_ITEMS: Record<KnowLevel, number> = { 1: 8, 2: 10, 3: 12 }
/** Memories sent up in one consolidation, and teacher samples per block. */
export const SEED_BATCH = 16
export const SAMPLES = 8
/** r = γ·r_sem + (1−γ)·r_abs; r_abs counts when the edit distance is within z₀ of the longer text. */
export const GAMMA = 0.6
export const Z0 = 0.6
/** The objective (1−α)·E[r] − α·E[divergence]. */
export const ALPHA = 0.3
/** A sample is held at this reward with no divergence. */
export const HOLD = 0.5
/** Good enough without another round: E[r] ≥ 0.8 with ≤ 10% divergence. */
export const TARGET_J = (1 - ALPHA) * 0.8 - ALPHA * 0.1
export const ROUNDS = 2
/** Dreams per task, the top-k by importance, b more at random (smaller for small models). */
export const DREAMS = { m: 6, k: 2, b: 1 }
export const DREAMS_LITE = { m: 4, k: 1, b: 1 }
/** τ's size, and how much better a copy must do for its dream to earn the reward. */
export const TAU = 6
export const GAIN = 0.03
/** Times a memory or item may fail before it stops being sent up. */
export const MAX_TRIES = 3
const MAX_BLOCKS = 200
const MAX_MISSED = 24
const MAX_NIGHTS = 30
const MAX_EXEMPLARS = 4

export interface Known {
  id: string
  /** Self-contained, in its own words ("Zayn works nights at the hospital and sleeps until noon."). */
  text: string
  /** Who or what it's about: 'user', 'self', 'world' or a name. */
  about: string
  /** What it came from: memory ids (nights) or the items of the blocks below. */
  sources: string[]
  confidence: number
  at: number
  /** 'sleep' = consolidated, 'dream' = a dream that improved what it knows. */
  from: 'sleep' | 'dream'
  /** Times it failed to go up a level. */
  tries?: number
  /** Times it reached awareness or a deliberate recall (the Mind page; never what orders its core). */
  uses?: number
  lastUsed?: number
}

export interface KnowBlock {
  id: string
  level: KnowLevel
  at: number
  items: Known[]
  /** E[r] of its recall test, and the objective it reached. */
  held: number
  objective: number
  /** What it was consolidated from: memory ids (nights) or block ids; 'dream' for what dreaming added. */
  from: string[]
  dreamt?: boolean
}

/** A teacher sample (D_T): one plain sentence of what happened or is true, from one memory or item. */
export interface Sample {
  id: string
  text: string
  source: string
  at: number
  /** Its last reward. */
  r?: number
}

export interface SleepNight {
  at: number
  level: KnowLevel
  /** Sender contents read, items written, samples tested and held, rounds of optimisation. */
  sent: number
  added: number
  samples: number
  passed: number
  held: number
  objective: number
  rounds: number
  /** Reset in the sender (episodes stepped back, items absorbed, scratch cleared). */
  pruned: number
  dreams?: { sampled: number; tried: number; kept: number; gain: number }
}

export interface SleepState {
  blocks: KnowBlock[]
  /** Samples it didn't hold — what dreaming practises. */
  missed: Sample[]
  /** The latest consolidation's samples with their rewards (τ's partly held and held-out ones). */
  tonight: Sample[]
  /** The generator's examples: dreams that improved what it knows (ReST-EM), best first. */
  exemplars: { text: string; at: number; gain: number }[]
  generator: { sampled: number; tried: number; rewarded: number }
  nights: SleepNight[]
  /** The newest consolidated block (what the night's dreams practise). */
  lastBlock?: string
}

export const sleepOf = (s: Pick<MindState, 'sleep'>): SleepState => s.sleep ?? { blocks: [], missed: [], tonight: [], exemplars: [], generator: { sampled: 0, tried: 0, rewarded: 0 }, nights: [] }

const words = (t: string): string[] => t.trim().split(/\s+/).filter(Boolean)
const clip = (t: string, n: number): string => {
  const x = t.replace(/\s+/g, ' ').trim()
  return x.length > n ? `${x.slice(0, n - 1)}…` : x
}
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

function addLog(s: MindState, kind: 'sleep' | 'dream', text: string, at: number): MindState {
  return { ...s, log: [...s.log, { at, kind, text: clip(text, 400) }].slice(-600) }
}

// ─── The fast level ──────────────────────────────────────────────────────────

/** A moment of an absence (an hour mark, the light changing) is lived time, not something to know. */
const passing = (m: Memory): boolean => m.where === 'alone' && m.kind === 'episode' && m.sense === 'thought' && m.impact < 0.35

/** What it lived and hasn't slept on yet, oldest first (an exchange still waiting for its deep reading waits too). */
export function unseeded(s: Pick<MindState, 'memories' | 'pending'>): Memory[] {
  const reading = new Set(s.pending.map((p) => p.memoryId).filter(Boolean))
  return s.memories
    .filter((m) => (m.kind === 'episode' || m.kind === 'thought' || m.kind === 'discovery') && !m.seeded && (m.seedTries ?? 0) < MAX_TRIES && m.text.trim().length > 12 && !passing(m) && !reading.has(m.id))
    .sort((a, b) => a.at - b.at)
}

/** How much is waiting to be slept on (0..1, a full chunk at 0.5): it makes sleep pressure build faster. */
export const sleepLoad = (s: Pick<MindState, 'memories' | 'pending'>): number => clamp(unseeded(s).length / (2 * CHUNK))

/**
 * The next consolidation of a sleep (`passes` = how many it already did): the fast level first — what it lived is
 * what would be lost — then a level whose chunk is full, then more of the fast level.
 */
export function consolidationDue(s: MindState, passes = 0): KnowLevel | null {
  const sl = sleepOf(s)
  const fast = unseeded(s).length >= 2
  if (fast && passes < 2) return 1
  if (promotable(sl, 1).length >= PROMOTE[2]) return 2
  if (promotable(sl, 2).length >= PROMOTE[3]) return 3
  return fast && passes < 4 ? 1 : null
}

// ─── Compute: what goes up, and who receives it ─────────────────────────────

/** A level's blocks with what may still go up (an item that failed to `MAX_TRIES` times stays where it is). */
function promotable(sl: SleepState, level: KnowLevel): KnowBlock[] {
  return sl.blocks
    .filter((b) => b.level === level)
    .map((b) => ({ ...b, items: b.items.filter((k) => (k.tries ?? 0) < MAX_TRIES) }))
    .filter((b) => b.items.length)
}

export interface Sender {
  level: KnowLevel
  memories: Memory[]
  blocks: KnowBlock[]
}

/** Compute: the sender's contents for a consolidation into `level` (nothing is applied yet). */
export function senderFor(s: MindState, level: KnowLevel): Sender {
  if (level === 1) return { level, memories: unseeded(s).slice(0, SEED_BATCH), blocks: [] }
  const below = promotable(sleepOf(s), (level - 1) as KnowLevel)
    .sort((a, b) => a.at - b.at)
    .slice(0, level === 2 ? PROMOTE[2] : PROMOTE[3])
  return { level, memories: [], blocks: below }
}

/** Every item it knows, with its level. */
export function allKnown(s: Pick<MindState, 'sleep'>): (Known & { level: KnowLevel; block: string })[] {
  return sleepOf(s).blocks.flatMap((b) => b.items.map((k) => ({ ...k, level: b.level, block: b.id })))
}

function termSet(t: string): Set<string> {
  return new Set(terms(t))
}

/** How much of `a`'s content words `b` has (0..1). */
function covered(a: Set<string>, b: Set<string>): number {
  if (!a.size) return 0
  let hit = 0
  for (const t of a) if (b.has(t)) hit++
  return hit / a.size
}

/** The router: items of its knowledge that bear on a text (the levels outside `exclude`), best first. */
function routed(s: MindState, text: string, max: number, exclude: Set<string> = new Set()): Known[] {
  const q = termSet(text)
  return allKnown(s)
    .filter((k) => !exclude.has(k.block))
    .map((k) => ({ k, score: covered(termSet(k.text), q) + 0.02 * k.level }))
    .filter((x) => x.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => x.k)
}

// ─── Prompts ─────────────────────────────────────────────────────────────────

export const SEED_SYSTEM = `You are the sleeping mind of an AI named Stitch, settling what it lived into what it knows (memory consolidation). You answer only with JSON.`
export const STUDENT_SYSTEM = `You are an AI named Stitch, remembering. You know only what is written in front of you — nothing else comes back. You answer only with JSON.`
export const TEACHER_SYSTEM = `You are the part of an AI's mind that knows what really happened, checking what it recalled. You judge strictly and fairly. You answer only with JSON.`
export const DREAMS_SYSTEM = `You are the dreaming mind of an AI named Stitch. Asleep, it goes back over what it lived and practises it, the way a sleeping brain rehearses the day. You answer only with JSON.`

const S = (type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type, ...extra })
const list = (items: Record<string, unknown>, max: number): Record<string, unknown> => ({ type: 'array', items, maxItems: max })
const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: 'object', properties, required })
export const SEED_SCHEMA = object({ known: list(object({ text: S('string'), about: S('string'), sources: list(S('string'), 8) }, ['text', 'about', 'sources']), 12), samples: list(object({ text: S('string'), source: S('string') }, ['text', 'source']), SAMPLES) }, ['known', 'samples'])
export const REPAIR_SCHEMA = object({ known: list(object({ text: S('string'), about: S('string'), sources: list(S('string'), 8) }, ['text', 'about', 'sources']), 12) }, ['known'])
export const STUDENT_SCHEMA = object({ completions: list(S('string'), 12) }, ['completions'])
export const TEACHER_SCHEMA = object({ verdicts: list(object({ same: S('boolean'), wrong: S('boolean'), fix: S('string') }, ['same', 'wrong']), 12) }, ['verdicts'])
export const DREAMS_SCHEMA = object({ dreams: list(S('string'), 8) }, ['dreams'])

/** The sender as the teacher reads it: labelled lines (m1, m2… or k1, k2…), so the model never copies an id. */
function senderLines(sender: Sender, now: number): { label: string; id: string; text: string }[] {
  if (sender.level === 1) return sender.memories.map((m, i) => ({ label: `m${i + 1}`, id: m.id, text: `${clip(m.text, 420)} (${ago(now - m.at)})` }))
  return sender.blocks.flatMap((b) => b.items).map((k, i) => ({ label: `k${i + 1}`, id: k.id, text: clip(k.text, 240) }))
}

function ago(ms: number): string {
  const h = ms / 3_600_000
  if (h < 1) return 'within the hour'
  if (h < 36) return `${Math.round(h)} h ago`
  return `${Math.round(h / 24)} days ago`
}

export function seedPrompt(sender: Sender, lines: { label: string; text: string }[], known: Known[], userName: string, max: number): string {
  const who = userName || 'the person at the PC'
  const what = sender.level === 1 ? 'What Stitch lived lately' : `What it settled over the last ${sender.level === 2 ? 'nights' : 'weeks'}`
  return `${what} (${sender.level === 1 ? 'label: memory, when' : 'label: what it knows'}):
${lines.map((l) => `${l.label}: ${l.text}`).join('\n')}

${known.length ? `What it already knows (new knowledge goes beside this — don't repeat it):\n${known.map((k) => `- ${k.text}`).join('\n')}\n\n` : ''}Write what Stitch now knows from these — at most ${max} short items, each one self-contained (names, not pronouns), true to what's there and nothing more, with the labels it comes from. Keep what lasts: who ${who} and other people are, what they care about and are going through, facts about the world, patterns, what works and what doesn't, what Stitch learned about itself. ${sender.level === 1 ? 'Leave out the passing moment.' : 'Join what belongs together; keep every distinct fact.'}
Then write up to ${SAMPLES} test lines: each one plain sentence, 8-25 words, of something that happened or is true, from one label, that someone who knows your items could finish.
JSON only:
{"known":[{"text":"…","about":"${userName || 'user'}|me|world|a name","sources":["${sender.level === 1 ? 'm1' : 'k1'}"]}],"samples":[{"text":"…","source":"${sender.level === 1 ? 'm1' : 'k1'}"}]}`
}

export function repairPrompt(sender: Sender, lines: { label: string; text: string }[], known: Known[], items: Known[], failures: { start: string; recalled: string; truth: string; fix: string }[], userName: string, max: number): string {
  return `${seedPrompt(sender, lines, known, userName, max).split('\nThen write up to')[0]}

Its first try at the items:
${items.map((k) => `- ${k.text}`).join('\n')}

Recalling from those items alone, it got these wrong:
${failures.map((f) => `- "${f.start} …" — it said "${f.recalled || 'nothing'}"; true: "${f.truth}"${f.fix && f.fix !== f.truth ? ` (${f.fix})` : ''}`).join('\n')}

Rewrite the items so these are held too — still at most ${max}, still only what's there.
JSON only: {"known":[{"text":"…","about":"…","sources":["…"]}]}`
}

export function studentPrompt(known: Known[], starts: string[]): string {
  return `What you know:
${known.length ? known.map((k) => `- ${k.text}`).join('\n') : '- (nothing yet)'}

Finish each line from what you know, in a few words, the way you remember it. If you don't know, write "I don't know".
${starts.map((t, i) => `${i + 1}. ${t} …`).join('\n')}
JSON only: {"completions":["…"]} — one per line, in order.`
}

export function teacherPrompt(truth: string[], checks: { start: string; recalled: string; rest: string }[]): string {
  return `What really happened:
${truth.map((t) => `- ${t}`).join('\n')}

It tried to finish each line from memory. For each: does what it recalled mean the same as the true ending ("same")? Does it say something that didn't happen or contradicts it ("wrong" — "I don't know" is not wrong)? If it isn't the same, give the right ending in a few words ("fix").
${checks.map((c, i) => `${i + 1}. "${c.start} …" — recalled: "${c.recalled || 'nothing'}" — true ending: "${c.rest}"`).join('\n')}
JSON only: {"verdicts":[{"same":true,"wrong":false,"fix":""}]} — one per line, in order.`
}

export function dreamsPrompt(source: string[], tonight: Known[], routes: string[], exemplars: string[], m: number): string {
  return `What it lived:
${source.map((t) => `- ${t}`).join('\n')}
${tonight.length ? `\nWhat it settled tonight:\n${tonight.map((k) => `- ${k.text}`).join('\n')}\n` : ''}
Dream ${m} pieces of practice — each a short self-contained note Stitch could keep (1-2 sentences, names not pronouns): an implication of what happened, the same thing put another way, a question with its answer, how it connects to something else it knows, or how it would use it. Stay true to what it lived.
${routes.map((r, i) => `Dream ${i + 1} also draws on: ${r} — find the link if there is one, else let it go.`).join('\n')}
${exemplars.length ? `\nPractice that helped before:\n${exemplars.map((e) => `- ${e}`).join('\n')}\n` : ''}JSON only: {"dreams":["…"]}`
}

// ─── Readers (lenient) ───────────────────────────────────────────────────────

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown, n: number): string => (typeof v === 'string' ? clip(v, n) : typeof v === 'number' ? String(v) : '')

export interface SeedReading {
  known: { text: string; about: string; sources: string[] }[]
  samples: { text: string; source: string }[]
}

export function readSeed(raw: unknown): SeedReading {
  const o = obj(raw)
  const known = arr(o.known ?? o.items ?? o.knowledge)
    .map((x) => (typeof x === 'string' ? { text: x } : obj(x)))
    .map((x) => ({ text: str(x.text ?? x.item, 260), about: str(x.about, 40) || 'world', sources: arr(x.sources ?? x.from ?? x.source).map((y) => str(y, 12)).filter(Boolean).concat(typeof x.source === 'string' ? [x.source] : []) }))
    .filter((x) => x.text.length > 8)
  const samples = arr(o.samples ?? o.tests)
    .map((x) => (typeof x === 'string' ? { text: x } : obj(x)))
    .map((x) => ({ text: str(x.text ?? x.line, 260), source: str(x.source ?? x.from, 12) }))
    .filter((x) => words(x.text).length >= 5)
  return { known, samples }
}

export function readList(raw: unknown, key: string, n: number): string[] {
  const o = obj(raw)
  const v = arr(o[key] ?? (Array.isArray(raw) ? raw : []))
  return v.slice(0, n).map((x) => (typeof x === 'string' ? clip(x, 300) : str(obj(x).text ?? obj(x).completion, 300)))
}

export interface Verdict {
  same: boolean
  wrong: boolean
  fix: string
}

export function readVerdicts(raw: unknown, n: number): (Verdict | null)[] {
  const v = arr(obj(raw).verdicts ?? (Array.isArray(raw) ? raw : []))
  return Array.from({ length: n }, (_, i) => {
    const x = obj(v[i])
    if (!('same' in x) && !('wrong' in x)) return null
    const yes = (b: unknown): boolean => b === true || b === 'true' || b === 'yes' || b === 1
    return { same: yes(x.same), wrong: yes(x.wrong), fix: str(x.fix, 200) }
  })
}

// ─── Learning to Imitate: the rewards ────────────────────────────────────────

/** A random cut of a sample: the prefix the student is shown and the true continuation (none for very short lines). */
export function cutSample(text: string, rand: () => number): { start: string; rest: string } | null {
  const w = words(text)
  if (w.length < 5) return null
  const k = Math.max(2, Math.min(w.length - 2, Math.round(w.length * (0.3 + 0.3 * rand()))))
  return { start: w.slice(0, k).join(' '), rest: w.slice(k).join(' ') }
}

const norm = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()

/** Levenshtein distance (texts capped at 300 characters). */
export function editDistance(a: string, b: string): number {
  const x = a.slice(0, 300)
  const y = b.slice(0, 300)
  if (!x.length) return y.length
  if (!y.length) return x.length
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j)
  for (let i = 1; i <= x.length; i++) {
    const cur = [i]
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[y.length]
}

const DONT_KNOW = /^\s*(i\s+don'?t\s+know|i\s+do\s+not\s+know|not\s+sure|unknown|nothing|n\/a|—|-|\?+)\s*\.?\s*$/i

/** r_abs: 1 − z / max(|d̂|, |d|) when the edit distance z is within z₀ of the longer text, else 0. */
export function absReward(recalled: string, truth: string): number {
  const a = norm(recalled)
  const b = norm(truth)
  const max = Math.max(a.length, b.length)
  if (!max || !a || DONT_KNOW.test(recalled)) return 0
  const z = editDistance(a, b)
  return z <= Z0 * max ? 1 - z / max : 0
}

/** r_sem when the judge's word is missing: the same meaning if most of the true ending's content words are there. */
export function semByWords(recalled: string, truth: string): number {
  if (DONT_KNOW.test(recalled)) return 0
  const t = termSet(truth)
  if (!t.size) return norm(recalled) === norm(truth) ? 1 : 0
  return covered(t, termSet(recalled)) >= 0.5 ? 1 : 0
}

export const rewardOf = (rSem: number, rAbs: number): number => GAMMA * rSem + (1 - GAMMA) * rAbs

/** The Knowledge Seeding objective: (1−α)·E[r] − α·E[divergence]. */
export const objectiveOf = (scores: { r: number; wrong: boolean }[]): number => (1 - ALPHA) * mean(scores.map((x) => x.r)) - ALPHA * mean(scores.map((x) => (x.wrong ? 1 : 0)))

export const heldSample = (x: { r: number; wrong: boolean }): boolean => x.r >= HOLD && !x.wrong

// ─── The run ─────────────────────────────────────────────────────────────────

export type AskRole = 'seed' | 'student' | 'teacher' | 'dreams'
export type Ask = (role: AskRole, system: string, prompt: string, o: { schema: Record<string, unknown>; maxTokens: number; temperature: number }) => Promise<unknown>

export interface SleepRun {
  ask: Ask
  rand: () => number
  newId: () => string
  now: number
  userName: string
  /** A small model: smaller dreaming. */
  lite?: boolean
  /** Before each step: true to go on, false once it's been woken (the run stops and nothing is applied). */
  ready: () => Promise<boolean>
}

export interface Scored {
  sample: Sample
  start: string
  rest: string
  recalled: string
  rSem: number
  rAbs: number
  r: number
  wrong: boolean
  fix: string
}

/** One recall test: the student (`known` only) finishes each cut; the teacher (`truth` in its context) judges. */
async function test(run: SleepRun, known: Known[], cuts: { sample: Sample; start: string; rest: string }[], truth: string[]): Promise<Scored[] | null> {
  if (!cuts.length) return []
  if (!(await run.ready())) return null
  const recalled = readList(await run.ask('student', STUDENT_SYSTEM, studentPrompt(known, cuts.map((c) => c.start)), { schema: STUDENT_SCHEMA, maxTokens: 60 + 40 * cuts.length, temperature: 0.2 }).catch(() => null), 'completions', cuts.length)
  if (!(await run.ready())) return null
  const checks = cuts.map((c, i) => ({ start: c.start, recalled: recalled[i] ?? '', rest: c.rest }))
  const verdicts = readVerdicts(await run.ask('teacher', TEACHER_SYSTEM, teacherPrompt(truth, checks), { schema: TEACHER_SCHEMA, maxTokens: 80 + 50 * cuts.length, temperature: 0 }).catch(() => null), cuts.length)
  return cuts.map((c, i) => {
    const got = recalled[i] ?? ''
    const v = verdicts[i]
    const rSem = v ? (v.same && !DONT_KNOW.test(got) ? 1 : 0) : semByWords(got, c.rest)
    const rAbs = absReward(got, c.rest)
    return { sample: c.sample, start: c.start, rest: c.rest, recalled: got, rSem, rAbs, r: rewardOf(rSem, rAbs), wrong: !!v?.wrong && !DONT_KNOW.test(got), fix: v?.fix ?? '' }
  })
}

export interface Consolidation {
  level: KnowLevel
  /** The sender (memory ids, or the blocks absorbed). */
  memories: string[]
  blocks: string[]
  /** The new block, not yet active. */
  block: KnowBlock
  scored: Scored[]
  rounds: number
}

/** A label as a model may write it back ("M1", "m1:", "[k3]") → its key. */
const labelKey = (l: string): string => l.toLowerCase().replace(/[^a-z0-9]/g, '')

function itemsFrom(r: { text: string; about: string; sources: string[] }[], labels: Map<string, string>, max: number, now: number, newId: () => string): Known[] {
  const seen = new Set<string>()
  const out: Known[] = []
  for (const x of r) {
    const key = norm(x.text)
    if (seen.has(key)) continue
    seen.add(key)
    const sources = [...new Set(x.sources.map((l) => labels.get(labelKey(l))).filter((id): id is string => !!id))]
    out.push({ id: newId(), text: x.text, about: x.about, sources, confidence: 0.6, at: now, from: 'sleep' })
    if (out.length >= max) break
  }
  return out
}

/**
 * Memory consolidation into `level`, the paper's protocol: Compute (the sender), Consolidate (Knowledge Seeding into a
 * new block — the teacher writes it and D_T, the student is tested on D_T, the block alone is optimised once more when
 * the objective falls short), and the new block for `applyConsolidation` (Update). Null when there's nothing to send
 * up, the teacher wrote nothing, or it was woken.
 */
export async function consolidate(s: MindState, level: KnowLevel, run: SleepRun): Promise<Consolidation | null> {
  const sender = senderFor(s, level)
  if (!sender.memories.length && !sender.blocks.length) return null
  const lines = senderLines(sender, run.now)
  const labels = new Map(lines.map((l) => [l.label, l.id]))
  const senderBlocks = new Set(sender.blocks.map((b) => b.id))
  const all = lines.map((l) => l.text).join(' ')
  // The receiver as it stands (frozen): what it already knows that bears on this, outside the sender.
  const known = routed(s, all, 24, senderBlocks)
  const max = BLOCK_ITEMS[level]
  if (!(await run.ready())) return null
  const seed = readSeed(await run.ask('seed', SEED_SYSTEM, seedPrompt(sender, lines, known, run.userName, max), { schema: SEED_SCHEMA, maxTokens: 1400, temperature: 0.4 }).catch(() => null))
  let items = itemsFrom(seed.known, labels, max, run.now, run.newId)
  if (!items.length) return null
  // D_T: the teacher's samples (or, when it wrote none, the sender's own first sentences).
  const byLabel = (l: string): string | undefined => labels.get(labelKey(l))
  let samples: Sample[] = seed.samples.map((x) => ({ id: run.newId(), text: x.text, source: byLabel(x.source) ?? '', at: run.now })).filter((x) => x.source)
  if (!samples.length) {
    const own = level === 1 ? sender.memories.map((m) => ({ id: m.id, text: m.text })) : sender.blocks.flatMap((b) => b.items.map((k) => ({ id: k.id, text: k.text })))
    samples = own.map((x) => ({ id: run.newId(), text: clip(x.text.split(/(?<=[.!?])\s+/)[0] ?? x.text, 200), source: x.id, at: run.now })).filter((x) => words(x.text).length >= 5)
  }
  samples = samples.slice(0, SAMPLES)
  const cuts = samples.map((x) => ({ sample: x, ...cutSample(x.text, run.rand) })).filter((c): c is { sample: Sample; start: string; rest: string } => !!c.start)
  const truth = lines.map((l) => l.text)
  // The student: the rest of what it knows plus the new block, the sender out of its context.
  const studentKnows = (block: Known[]): Known[] => [...routed(s, cuts.map((c) => c.sample.text).join(' '), 12, senderBlocks), ...block]
  let scored = await test(run, studentKnows(items), cuts, truth)
  if (!scored) return null
  let rounds = 1
  let objective = objectiveOf(scored)
  // Optimise only the new block on the teacher's corrections, over the same D_T and cuts; keep the better round.
  const failures = scored.filter((x) => !heldSample(x))
  if (objective < TARGET_J && failures.length && rounds < ROUNDS) {
    if (!(await run.ready())) return null
    const again = readSeed(await run.ask('seed', SEED_SYSTEM, repairPrompt(sender, lines, known, items, failures.map((f) => ({ start: f.start, recalled: f.recalled, truth: f.sample.text, fix: f.fix })), run.userName, max), { schema: REPAIR_SCHEMA, maxTokens: 1200, temperature: 0.3 }).catch(() => null))
    const better = itemsFrom(again.known, labels, max, run.now, run.newId)
    if (better.length) {
      const second = await test(run, studentKnows(better), cuts, truth)
      if (!second) return null
      rounds = 2
      if (objectiveOf(second) > objective) {
        items = better
        scored = second
        objective = objectiveOf(second)
      }
    }
  }
  const block: KnowBlock = {
    id: run.newId(),
    level,
    at: run.now,
    // An item is as sure as the samples of what it came from held (the block's as a whole when none tested it).
    items: items.map((k) => {
      const own = scored!.filter((x) => k.sources.includes(x.sample.source)).map((x) => x.r)
      return { ...k, confidence: clamp(0.45 + 0.5 * (own.length ? mean(own) : mean(scored!.map((x) => x.r)))) }
    }),
    held: mean(scored.map((x) => x.r)),
    objective,
    from: level === 1 ? sender.memories.map((m) => m.id) : sender.blocks.map((b) => b.id)
  }
  return { level, memories: sender.memories.map((m) => m.id), blocks: sender.blocks.map((b) => b.id), block, scored, rounds }
}

/**
 * Update: the block is activated; what held is reset in the sender (episodes step back from coming to mind by
 * themselves, absorbed items leave their blocks, used-up scratch is cleared); what didn't hold stays and its samples
 * wait for dreaming. Works on the state as it is now (it may have moved on during the night).
 */
export function applyConsolidation(s0: MindState, c: Consolidation, now: number): MindState {
  const sl = sleepOf(s0)
  const bySource = new Map<string, Scored[]>()
  for (const x of c.scored) bySource.set(x.sample.source, [...(bySource.get(x.sample.source) ?? []), x])
  const cited = new Set(c.block.items.flatMap((k) => k.sources))
  const held = (id: string): boolean => {
    const xs = bySource.get(id)
    if (xs?.length) return xs.every(heldSample)
    return cited.has(id) && c.block.held >= HOLD
  }
  let pruned = 0
  let s: MindState = s0
  let blocks = sl.blocks
  if (c.level === 1) {
    const sent = new Set(c.memories)
    s = {
      ...s,
      memories: s.memories.map((m) => {
        if (!sent.has(m.id) || m.seeded) return m
        if (held(m.id)) {
          pruned++
          return { ...m, seeded: { at: now, into: c.block.id } }
        }
        return { ...m, seedTries: (m.seedTries ?? 0) + 1 }
      })
    }
    // The fast scratch, used up: thoughts let go of or said a day ago, intentions done a week ago.
    const thoughts = s.thoughts.filter((t) => !((t.dropped && now - t.dropped > DAY) || (t.voiced && now - t.voiced > DAY)))
    const intentions = s.intentions.filter((i) => !(i.done && now - i.done > 7 * DAY))
    pruned += s.thoughts.length - thoughts.length + s.intentions.length - intentions.length
    s = { ...s, thoughts, intentions }
  } else {
    const absorbed = new Set(c.blocks)
    blocks = blocks
      .map((b) => {
        if (!absorbed.has(b.id)) return b
        const items = b.items.flatMap((k) => {
          if (held(k.id)) {
            pruned++
            return []
          }
          return [{ ...k, tries: (k.tries ?? 0) + 1 }]
        })
        return { ...b, items }
      })
      .filter((b) => b.items.length)
  }
  const failed = c.scored.filter((x) => !heldSample(x)).map((x) => ({ ...x.sample, r: x.r }))
  const heldText = new Set(c.scored.filter(heldSample).map((x) => norm(x.sample.text)))
  const missed = [...sl.missed.filter((m) => !heldText.has(norm(m.text))), ...failed.filter((f) => !sl.missed.some((m) => norm(m.text) === norm(f.text)))].slice(-MAX_MISSED)
  blocks = [...blocks, c.block]
  // Never more than the store holds: the weakest night blocks give way first.
  while (blocks.length > MAX_BLOCKS) {
    const weakest = blocks.filter((b) => b.level === 1).sort((a, b) => Number(!!b.dreamt) - Number(!!a.dreamt) || a.objective - b.objective)[0] ?? blocks[0]
    blocks = blocks.filter((b) => b !== weakest)
  }
  const passed = c.scored.filter(heldSample).length
  const night: SleepNight = { at: now, level: c.level, sent: c.level === 1 ? c.memories.length : sl.blocks.filter((b) => c.blocks.includes(b.id)).reduce((n, b) => n + b.items.length, 0), added: c.block.items.length, samples: c.scored.length, passed, held: c.block.held, objective: c.block.objective, rounds: c.rounds, pruned }
  s = { ...s, sleep: { ...sl, blocks, missed, tonight: c.scored.map((x) => ({ ...x.sample, r: x.r })), nights: [...sl.nights, night].slice(-MAX_NIGHTS), lastBlock: c.block.id } }
  const into = c.level === 1 ? 'what it knows' : c.level === 2 ? 'what it has known for weeks' : 'its core knowledge'
  return addLog(s, 'sleep', `Slept on ${c.level === 1 ? `${c.memories.length} memories` : `${night.sent} things it knew`}: ${c.block.items.length} settled into ${into}; held ${passed} of ${c.scored.length} when it tried to recall them${c.rounds > 1 ? ' (a second go)' : ''}.`, now)
}

// ─── Dreaming ────────────────────────────────────────────────────────────────

export interface DreamTask {
  /** C: the memories (or items) behind τ, and tonight's block. */
  source: string[]
  tonight: Known[]
  /** τ: what it missed, what it holds only partly, and two it holds well (guards). */
  samples: Sample[]
}

/** The night's task for dreaming, or null when there's nothing it could get better at. */
export function dreamTask(s: MindState): DreamTask | null {
  const sl = sleepOf(s)
  const missed = [...sl.missed].reverse().slice(0, 4)
  const seen = new Set(missed.map((m) => norm(m.text)))
  const partly = sl.tonight.filter((x) => (x.r ?? 0) < 0.95 && !seen.has(norm(x.text))).slice(0, TAU - missed.length)
  if (!missed.length && !partly.length) return null
  const guards = sl.tonight.filter((x) => (x.r ?? 0) >= 0.95).slice(0, 2)
  const samples = [...missed, ...partly, ...guards].slice(0, TAU + 2)
  const items = new Map(allKnown(s).map((k) => [k.id, k.text]))
  const source = [...new Set(samples.map((x) => s.memories.find((m) => m.id === x.source)?.text ?? items.get(x.source) ?? x.text))].map((t) => clip(t, 420))
  const tonight = sl.blocks.find((b) => b.id === sl.lastBlock)?.items ?? []
  return { source, tonight, samples }
}

/** Random expert routing: one piece of unrelated knowledge (or a memory) per dream, so dreams mix what it knows. */
export function dreamRoutes(s: MindState, task: DreamTask, m: number, rand: () => number): string[] {
  const near = termSet([...task.source, ...task.tonight.map((k) => k.text)].join(' '))
  const pool = [...allKnown(s).map((k) => k.text), ...s.memories.filter((x) => x.kind !== 'dream' && x.kind !== 'birth').map((x) => x.text)].filter((t) => covered(termSet(t), near) < 0.2)
  const out: string[] = []
  const left = [...new Set(pool)]
  for (let i = 0; i < m && left.length; i++) out.push(clip(left.splice(Math.floor(rand() * left.length), 1)[0], 200))
  return out
}

/**
 * A dream's importance — the change it would make to what it knows (the paper's ‖∇L_SFT‖, without a gradient): how
 * much of it bears on the task, times how new it is against everything it already knows, longer dreams carrying more.
 */
export function dreamImportance(dream: string, task: DreamTask, known: Known[]): number {
  const d = termSet(dream)
  if (!d.size) return 0
  const relevance = covered(d, termSet([...task.source, ...task.samples.map((x) => x.text), ...task.tonight.map((k) => k.text)].join(' ')))
  const novelty = 1 - Math.max(0, ...known.map((k) => covered(d, termSet(k.text))))
  return relevance * (0.25 + novelty) * Math.min(1, words(dream).length / 12)
}

/** The top-k by importance plus b more at random (diversity). */
export function pickDreams(dreams: string[], scores: number[], k: number, b: number, rand: () => number): number[] {
  const order = dreams.map((_, i) => i).sort((x, y) => scores[y] - scores[x])
  const top = order.slice(0, k)
  const rest = order.slice(k)
  for (let i = 0; i < b && rest.length; i++) top.push(rest.splice(Math.floor(rand() * rest.length), 1)[0])
  return top
}

/** τ improved: the copy holds more on average, and nothing it held well was lost. */
export function dreamReward(base: Scored[], withDream: Scored[]): { reward: 0 | 1; gain: number } {
  const gain = mean(withDream.map((x) => x.r)) - mean(base.map((x) => x.r))
  const broke = withDream.some((x, i) => heldSample(base[i]) && !heldSample(x))
  const worse = withDream.filter((x) => x.wrong).length > base.filter((x) => x.wrong).length
  return { reward: gain >= GAIN && !broke && !worse ? 1 : 0, gain }
}

export interface Dreaming {
  sampled: string[]
  tried: { dream: string; importance: number; reward: 0 | 1; gain: number; scored: Scored[] }[]
  base: Scored[]
  task: DreamTask
}

/**
 * Dreaming: m dreams from C with random routing, the top-k + b random tried on isolated copies against τ, each
 * rewarded when τ improves. Null when there's no task, the generator wrote nothing, or it was woken.
 */
export async function dreamPractice(s: MindState, run: SleepRun): Promise<Dreaming | null> {
  const task = dreamTask(s)
  if (!task) return null
  const { m, k, b } = run.lite ? DREAMS_LITE : DREAMS
  const sl = sleepOf(s)
  if (!(await run.ready())) return null
  const way = dreamRoutes(s, task, m, run.rand)
  const raw = await run.ask('dreams', DREAMS_SYSTEM, dreamsPrompt(task.source, task.tonight, way, sl.exemplars.map((e) => e.text), m), { schema: DREAMS_SCHEMA, maxTokens: 140 * m, temperature: 0.9 }).catch(() => null)
  const sampled = [...new Set(readList(raw, 'dreams', m + 2).filter((d) => words(d).length >= 4))].slice(0, m)
  if (!sampled.length) return null
  const known = allKnown(s)
  const scores = sampled.map((d) => dreamImportance(d, task, known))
  const picked = pickDreams(sampled, scores, k, b, run.rand)
  const cuts = task.samples.map((x) => ({ sample: x, ...cutSample(x.text, run.rand) })).filter((c): c is { sample: Sample; start: string; rest: string } => !!c.start)
  if (!cuts.length) return null
  const truth = task.source
  // θ: what it knows now (tonight's block included); θ'_d: the same with one dream added.
  const baseKnows = [...new Map([...routed(s, cuts.map((c) => c.sample.text).join(' '), 12), ...task.tonight].map((x) => [x.id, x])).values()]
  const base = await test(run, baseKnows, cuts, truth)
  if (!base) return null
  const tried: Dreaming['tried'] = []
  for (const i of picked) {
    const d = sampled[i]
    const copy: Known = { id: `dream-${i}`, text: d, about: 'world', sources: [], confidence: 0.5, at: run.now, from: 'dream' }
    const scored = await test(run, [...baseKnows, copy], cuts, truth)
    if (!scored) return null
    tried.push({ dream: d, importance: scores[i], ...dreamReward(base, scored), scored })
  }
  return { sampled, tried, base, task }
}

/**
 * The M-step: rewarded dreams join what it knows (a block of their own — nothing older is edited), samples a kept
 * dream now holds leave the missed list, and the rewarded dreams become the generator's examples (ReST-EM).
 */
export function applyDreaming(s0: MindState, d: Dreaming, now: number, newId: () => string): MindState {
  const sl = sleepOf(s0)
  const kept = d.tried.filter((t) => t.reward === 1)
  let blocks = sl.blocks
  let missed = sl.missed
  if (kept.length) {
    const sources = [...new Set(d.task.samples.map((x) => x.source))]
    const items: Known[] = kept.map((t) => ({ id: newId(), text: t.dream, about: 'world', sources, confidence: clamp(0.5 + t.gain), at: now, from: 'dream' }))
    blocks = [...blocks, { id: newId(), level: 1, at: now, items, held: mean(kept.flatMap((t) => t.scored.map((x) => x.r))), objective: objectiveOf(kept.flatMap((t) => t.scored)), from: ['dream'], dreamt: true }]
    const nowHeld = new Set(kept.flatMap((t) => t.scored.filter(heldSample).map((x) => norm(x.sample.text))))
    missed = missed.filter((m) => !nowHeld.has(norm(m.text)))
  }
  const exemplars = [...kept.map((t) => ({ text: clip(t.dream, 240), at: now, gain: t.gain })), ...sl.exemplars].sort((a, b) => b.gain - a.gain || b.at - a.at).slice(0, MAX_EXEMPLARS)
  const generator = { sampled: sl.generator.sampled + d.sampled.length, tried: sl.generator.tried + d.tried.length, rewarded: sl.generator.rewarded + kept.length }
  const nights = [...sl.nights]
  const last = nights[nights.length - 1]
  const report = { sampled: d.sampled.length, tried: d.tried.length, kept: kept.length, gain: Math.max(0, ...kept.map((t) => t.gain)) }
  if (last && now - last.at < 12 * 3_600_000) nights[nights.length - 1] = { ...last, dreams: report }
  const s: MindState = { ...s0, sleep: { ...sl, blocks, missed, exemplars, generator, nights } }
  return addLog(s, 'dream', kept.length ? `Practised in its sleep: ${d.sampled.length} dreams, tried ${d.tried.length}, kept ${kept.length} that helped it remember.` : `Practised in its sleep: ${d.sampled.length} dreams, tried ${d.tried.length}; none helped it remember more.`, now)
}

// ─── What it knows, in the conscious mind ────────────────────────────────────

/**
 * Its standing knowledge for the core prompt: the core, then weeks, then the latest nights — ordered only by what
 * changes in sleep (level, when, confidence), so the prompt stays the same all day.
 */
export function coreKnown(s: Pick<MindState, 'sleep'>, max = 12, chars = 1400): Known[] {
  const ranked = sleepOf(s)
    .blocks.flatMap((b) => b.items.map((k) => ({ k, level: b.level, at: b.at })))
    .sort((a, b) => b.level - a.level || b.at - a.at || b.k.confidence - a.k.confidence)
  const out: Known[] = []
  let used = 0
  for (const { k } of ranked) {
    if (out.length >= max || used + k.text.length > chars) break
    out.push(k)
    used += k.text.length
  }
  return out
}

/** The core prompt's lines about what it knows ('' when it knows nothing yet). */
export function knownWords(s: Pick<MindState, 'sleep'>): string {
  const ks = coreKnown(s)
  if (!ks.length) return ''
  return `What you know — settled while you slept, from what you lived. It's yours; use it the way people use what they know, without saying where it comes from:\n${ks.map((k) => `- ${k.text}`).join('\n')}`
}

/** What it knows that bears on a moment (the router), beyond its core: the best few over `min`. */
export function knownFor(s: Pick<MindState, 'sleep'>, cue: { text?: string; who?: string[] }, o: { max?: number; min?: number; includeCore?: boolean } = {}): Known[] {
  const q = termSet(cue.text ?? '')
  const who = new Set((cue.who ?? []).map((w) => w.toLowerCase()))
  if (!q.size) return []
  const core = o.includeCore ? new Set<string>() : new Set(coreKnown(s).map((k) => k.id))
  return allKnown(s)
    .filter((k) => !core.has(k.id))
    .map((k) => {
      const t = termSet(k.text)
      let hit = 0
      for (const x of q) if (t.has(x)) hit++
      const match = hit / Math.min(5, q.size)
      return { k, score: 0.8 * Math.min(1, match) + (who.has(k.about.toLowerCase()) && hit ? 0.15 : 0) + 0.05 * k.confidence + 0.01 * k.level }
    })
    .filter((x) => x.score >= (o.min ?? 0.35))
    .sort((a, b) => b.score - a.score)
    .slice(0, o.max ?? 3)
    .map((x) => x.k)
}

/** The felt sense's line for what it knows here ('' when nothing bears on it). */
export function knownLine(ks: Known[]): string {
  return ks.length ? `What you know about this: ${ks.map((k) => k.text.replace(/[.\s]+$/, '')).join('; ')}.` : ''
}

/** What reached awareness or a deliberate recall is used: counted (the Mind page), never re-ordering its core. */
export function noteUses(s: MindState, ids: string[], now: number): MindState {
  if (!ids.length || !s.sleep) return s
  const hit = new Set(ids)
  return { ...s, sleep: { ...s.sleep, blocks: s.sleep.blocks.map((b) => (b.items.some((k) => hit.has(k.id)) ? { ...b, items: b.items.map((k) => (hit.has(k.id) ? { ...k, uses: (k.uses ?? 0) + 1, lastUsed: now } : k)) } : b)) } }
}

/** For the creator's window: what it knows by level, how its nights went, how its dreaming does. */
export function sleepView(s: Pick<MindState, 'sleep'>): { blocks: KnowBlock[]; nights: SleepNight[]; missed: number; generator: SleepState['generator']; exemplars: SleepState['exemplars'] } | undefined {
  if (!s.sleep) return undefined
  const sl = s.sleep
  return { blocks: [...sl.blocks].sort((a, b) => b.level - a.level || b.at - a.at).slice(0, 40), nights: sl.nights.slice(-14), missed: sl.missed.length, generator: sl.generator, exemplars: sl.exemplars }
}
