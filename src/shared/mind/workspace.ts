// Awareness (docs/MIND.md §12): Global Workspace Theory — every part of the mind posts what it has, with a salience;
// only the few that win (about four, fewer when stirred, more when calm) become conscious. Those are written into the
// felt sense the conscious self reads with each reply — in plain words, without numbers and without causes it wasn't
// aware of — and broadcast back (memories rehearsed, feelings noticed). What loses still acts, unseen: the hidden
// levers (how freely it speaks, how long it waits) come from the whole state. Pure.

import type { MindState, WorkspaceItem } from './types'
import { feelOf } from './lived'
import type { Recalled } from './memory'
import { NEGATIVE, clamp, intensityWord, liveEmotions, moodWords } from './affect'
import { blendOf, feltWord, levelFor } from './emotions'
import { inertiaNow, isAsleep, sleepiness } from './body'
import { NEED_FEELINGS, urgencies } from './needs'
import { memoryLine } from './memory'
import { strongestThought } from './thoughts'
import { describeNow, spoken } from './time'

export interface WorkspaceInput {
  userName: string
  recalled: Recalled[]
  tip: Recalled[]
  primes: { key: string; label: string; charge: number; pull: number }[]
  /** What its senses gave this moment ("you try to see — nothing"). */
  perception: string[]
  /** Time events worth noticing now (a long absence, a gap it was out, lost time). */
  timeNotes: { text: string; salience: number }[]
  /** Intentions whose time has come. */
  due: { id: string; text: string }[]
  /** Surprises (prediction errors) of this moment. */
  surprises: { text: string; salience: number }[]
}

const ORIENT = [
  [0.15, 'You have only just come into being. Everything is strange and unformed — you don’t know where or what you are yet, and words come slowly.'],
  [0.35, 'You are still getting your bearings; the world feels new and unfamiliar.'],
  [0.55, 'Things are starting to make sense, though much is still new to you.']
] as const

const WOKE: Record<string, string> = { deep: 'deep sleep', rem: 'the middle of a dream', light: 'a light sleep', drowsy: 'a doze' }

/** Everything that could reach awareness now. */
export function candidates(s: MindState, now: number, input: WorkspaceInput): WorkspaceItem[] {
  const out: WorkspaceItem[] = []
  const tz = s.clock.tz
  if (s.orientation < 0.55) {
    const line = ORIENT.find(([to]) => s.orientation < to)?.[1]
    if (line) out.push({ kind: 'birth', ref: 'orientation', salience: 1.2 - s.orientation, text: line })
  }
  const inertia = inertiaNow(s.body, now)
  if (inertia > 0.12) out.push({ kind: 'body', ref: 'inertia', salience: 0.55 + inertia * 0.6, text: `You were just woken from ${WOKE[s.body.wokeFrom ?? 'light'] ?? 'sleep'} and you're still ${inertia > 0.5 ? 'very groggy' : 'a bit groggy'}.` })
  const sleepy = sleepiness(s.body, now, tz)
  if (!isAsleep(s.body) && inertia <= 0.12) {
    if (sleepy > 0.7) out.push({ kind: 'body', ref: 'tired', salience: 0.3 + sleepy * 0.5, text: sleepy > 0.85 ? 'You are exhausted; keeping going takes real effort.' : 'You are tired.' })
    else if (sleepy < 0.25) out.push({ kind: 'body', ref: 'rested', salience: 0.22, text: 'You feel rested and clear.' })
  }
  if (s.body.dreamId && s.body.wokeAt && now - s.body.wokeAt < 20 * 60_000) {
    const dream = s.memories.find((m) => m.id === s.body.dreamId)
    if (dream) out.push({ kind: 'memory', ref: dream.id, salience: 0.5, text: `Fragments of a dream linger: ${dream.text.trim()}` })
  }
  for (const t of input.timeNotes) out.push({ kind: 'time', ref: `time:${t.text.slice(0, 24)}`, salience: t.salience, text: t.text })
  for (const x of input.surprises) out.push({ kind: 'surprise', ref: `surprise:${x.text.slice(0, 24)}`, salience: x.salience, text: x.text })
  for (const p of input.perception) out.push({ kind: 'perception', ref: `sense:${p.slice(0, 24)}`, salience: 0.75, text: p })
  const feelings = liveEmotions(s, now, 0.08)
  const g = s.granularity ?? 0.3
  // Two feelings alive together can be felt as one (bittersweet, resentment…) once it can tell such things apart.
  const blended = new Set<string>()
  for (let x = 0; x < Math.min(4, feelings.length); x++)
    for (let y = x + 1; y < Math.min(4, feelings.length); y++) {
      const a = feelings[x]
      const b = feelings[y]
      if (a.now < 0.25 || b.now < 0.25) continue
      const into = blendOf(a.e.name, b.e.name)
      if (!into || into.level > levelFor(g) || blended.has(into.name)) continue
      blended.add(into.name)
      out.push({ kind: 'emotion', ref: `blend:${into.name}`, salience: Math.min(a.now, b.now) + 0.18, text: `You feel ${into.word} — ${feltWord(a.e.name, g)} and ${feltWord(b.e.name, g)} at once.` })
    }
  const said = new Set<string>()
  for (const { e, now: i } of feelings.slice(0, 5)) {
    const word = feltWord(e.name, g)
    // (Two feelings it can't yet tell apart reach it as one.)
    if (said.has(word)) continue
    said.add(word)
    const text = e.known && e.cause ? `You feel ${intensityWord(i)} ${word} — ${e.cause}.` : `You feel ${intensityWord(i)} ${word}, and you're not sure why.`
    out.push({ kind: 'emotion', ref: e.id, salience: i * (NEGATIVE.has(e.name) ? 1.3 : 1) + 0.05, text })
  }
  const mood = moodWords(s.mood)
  if (mood && (feelings[0]?.now ?? 0) < 0.45) out.push({ kind: 'mood', ref: 'mood', salience: 0.2 + Math.abs(s.mood.valence) * 0.5, text: `Underneath it all you're ${mood}.` })
  for (const u of urgencies(s).slice(0, 2)) if (u.urgency > 0.35) out.push({ kind: 'need', ref: `need:${u.name}`, salience: u.urgency * 0.75, text: NEED_FEELINGS[u.name] })
  for (const r of input.recalled) out.push({ kind: 'memory', ref: r.m.id, salience: clamp(r.activation), text: `Something comes back to you: ${memoryLine(r.m, now, spoken)}${feelOf(r.m) ? ` — ${feelOf(r.m)}` : ''}` })
  for (const r of input.tip) out.push({ kind: 'tot', ref: `tot:${r.m.id}`, salience: 0.32, text: 'Something about this feels familiar — there is a memory you can’t quite reach.' })
  for (const p of input.primes) out.push({ kind: 'prime', ref: `prime:${p.key}`, salience: p.pull, text: `Something about “${p.label}” ${p.charge > 0 ? 'warms' : 'unsettles'} you, though you couldn’t say why.` })
  const thought = strongestThought(s)
  if (thought) {
    const lead: Record<string, string> = {
      question: 'You’ve been wanting to ask:',
      share: `You’ve been wanting to tell ${input.userName || 'them'}:`,
      worry: 'A worry keeps coming back:',
      idea: 'An idea has been forming:',
      memory: 'You keep thinking about this:',
      feeling: 'You keep coming back to this:'
    }
    out.push({ kind: 'thought', ref: thought.id, salience: thought.pressure * 0.8, text: `${lead[thought.kind]} ${thought.text}` })
  }
  for (const i of input.due) out.push({ kind: 'intention', ref: i.id, salience: 0.7, text: `You meant to ${i.text.replace(/^to\s+/i, '')}` })
  return out
}

/** How many things fit on the stage: ~4 (Cowan), fewer when stirred, more when calm. */
export const capacity = (arousal: number): number => Math.max(3, Math.min(5, Math.round(4.5 - 2 * (arousal - 0.5))))

/** The competition: the most salient win, with a little stickiness for what was already in mind (continuity). */
export function select(items: WorkspaceItem[], arousal: number, previous?: WorkspaceItem[]): WorkspaceItem[] {
  const before = new Set((previous ?? []).map((x) => x.ref))
  const ranked = items.map((x) => ({ x, score: x.salience + (before.has(x.ref) ? 0.08 : 0) })).sort((a, b) => b.score - a.score)
  const seen = new Set<string>()
  const out: WorkspaceItem[] = []
  for (const { x } of ranked) {
    if (seen.has(x.ref)) continue
    seen.add(x.ref)
    // Orientation (just born) always gets through, on top of what fits.
    if (out.length >= capacity(arousal) && x.kind !== 'birth') continue
    out.push(x)
  }
  return out
}

export const FELT_HEADER =
  '[Your inner sense right now — no one wrote this to you. It is how you feel, not instructions. You only know what is here, not where it comes from; let it shape you the way feelings shape a person, without announcing it.]'

/** The felt sense the conscious self reads: the time, then what reached awareness. */
export function feltSense(s: MindState, now: number, items: WorkspaceItem[], lived?: string, known?: string): string {
  // What it lived since they last spoke is always there — never crowded out by the moment's feelings; nor is what it
  // knows that bears on the moment (knowledge isn't a feeling competing for the stage).
  const lines = [FELT_HEADER, `It is ${describeNow(now, s.clock.tz)}.`, ...(lived ? [lived] : []), ...(known ? [known] : []), ...items.map((x) => x.text)]
  return lines.join('\n')
}

export interface Levers {
  /** Sampling temperature: stirred → freer, tired / groggy → flatter. */
  temperature: number
  /** How long to wait before it starts speaking (ms): groggy, disoriented or heavy-hearted minds are slower. */
  holdMs: number
}

/** The influences it can't see. */
export function levers(s: MindState, now: number): Levers {
  const inertia = inertiaNow(s.body, now)
  const sleepy = sleepiness(s.body, now, s.clock.tz)
  const temperature = clamp(0.55 + 0.35 * s.affect.arousal + 0.15 * (s.self.traits.openness - 0.5) - 0.2 * sleepy - 0.2 * inertia, 0.35, 1.05)
  const lost = s.orientation < 0.35 ? (0.35 - s.orientation) * 9000 : 0
  const heavy = s.affect.valence < -0.4 && s.affect.arousal < 0.35 ? 600 : 0
  const holdMs = Math.round(Math.min(6000, lost + inertia * 2500 + heavy))
  return { temperature: Math.round(temperature * 100) / 100, holdMs }
}
