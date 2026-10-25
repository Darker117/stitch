// Story memory — Hindsight's system, ported to Stitch's stories. Hindsight (github.com/vectorize-io/hindsight, MIT
// © 2025 Vectorize AI, Inc.) is agent memory that learns; its design and prompts are adapted here to interactive
// stories, written fresh for Stitch:
//
// - Retain: each stretch of passages becomes typed facts — narrative, self-contained ("Kael gave Mira the silver key
//   because she saved his brother"), with when / where / who / why, an event or a lasting state, the world's or the
//   player's own experience, the people / places / things they name (entities, resolved to one per person however
//   they're called) and what caused them.
// - Recall: four searches at once — meaning (embeddings, when a model for them is set up), keywords (BM25), the
//   graph (the entities the moment names, and theirs), story time ("last night", "when we met") — fused by rank
//   (reciprocal rank fusion, k 60), re-ranked, and cut to a token budget, not a count.
// - Observations: in the background, related facts are consolidated into beliefs that keep their evidence (which
//   facts, how many — the proof count) and their history: new facts refine them instead of piling up or replacing
//   them.
// - Mental models: standing answers to the questions a story needs every turn (where things stand, the people, the
//   goal, open threads, the world), rewritten only where new knowledge changed them, each with its versions.
// - Reflect: an answer to a question about the story from all of it, citing what it used.
// - A bank per story with a mission and a disposition (skepticism, literalism, empathy) that shape reflect.
//
// Pure — no store, no model calls (`features/stories/engine/hindsight-run.ts` runs it; `node
// scripts/test-story-hindsight.mjs`).

export const HINDSIGHT_CREDIT = 'Hindsight (github.com/vectorize-io/hindsight), MIT © 2025 Vectorize AI, Inc.'

// ─── The bank ────────────────────────────────────────────────────────────────

export type EntityKind = 'person' | 'place' | 'thing' | 'group' | 'idea'
export type FactType = 'world' | 'experience'
export type FactKind = 'event' | 'state'

export interface MemFact {
  id: string
  /** What happened or what's true, self-contained (names, not pronouns). */
  text: string
  when?: string
  where?: string
  who?: string
  why?: string
  kind: FactKind
  /** experience = the player's own (what they did, felt, learned, decided); world = everything else. */
  type: FactType
  /** Entity ids. */
  entities: string[]
  /**
   * Who knows it (entity ids; the player = `PLAYER_ID`): who saw it, heard it or was told it in the story — a thought
   * the player kept to themselves is known only to the player, a scene the player wasn't in only to those there. Unset
   * on facts read before this was asked (and `common` facts: history, how the world works, what anyone could see).
   */
  knownBy?: string[]
  common?: boolean
  /** Fact ids this one was caused by. */
  causes?: string[]
  /** The passage it came from (index into the adventure's actions — story order) and its id / signature then. */
  turn: number
  actionId: string
  sig: string
  /** The words in the passage it stands on (evidence quotes). */
  quote?: string
  at: number
  /** Its embedding (`packVec`), for the meaning search. */
  vec?: string
  /** Written or edited by the user: never dropped as stale, never rewritten. */
  byUser?: boolean
}

export interface MemEntity {
  id: string
  name: string
  kind: EntityKind
  aliases: string[]
  /** The story card it is (matched by name / keys). */
  cardId?: string
  at: number
}

export interface MemObservation {
  id: string
  text: string
  entities: string[]
  /** The facts it stands on (its evidence); `proof` = how many facts it has merged in all. */
  facts: string[]
  proof: number
  /** Every earlier version, oldest first. */
  history: { text: string; at: number; facts: string[]; reason?: string }[]
  /** The span of the story it covers (turns). */
  from: number
  to: number
  at: number
  updatedAt: number
  vec?: string
  byUser?: boolean
}

export type BuiltinModel = 'now' | 'people' | 'goal' | 'threads' | 'world'

export interface MemModel {
  id: string
  question: string
  answer: string
  builtin?: BuiltinModel
  /** Fact / observation ids its current answer stands on. */
  sources: string[]
  history: { answer: string; at: number }[]
  refreshedAt: number
  /** The newest fact it has read (its `at`): newer facts in its scope make it due. */
  seen: number
  byUser?: boolean
  /** Its answer stood on facts of a passage that was undone, retried or edited: left out of the context until it's rewritten. */
  stale?: boolean
}

export interface Disposition {
  /** 1 = takes things at face value … 5 = doubts what isn't well supported. */
  skepticism: number
  /** 1 = reads between the lines … 5 = only what's said. */
  literalism: number
  /** 1 = sticks to facts … 5 = weighs how people feel. */
  empathy: number
}

export interface MemoryBank {
  /** The adventure's id. */
  id: string
  version: 1
  /** What this bank cares about (shapes what's kept, observations and reflect). */
  mission?: string
  disposition: Disposition
  facts: MemFact[]
  entities: MemEntity[]
  observations: MemObservation[]
  models: MemModel[]
  /** Passages retained (action id → the signature they were read with). */
  retained: Record<string, string>
  /** Facts not consolidated into observations yet. */
  pending: string[]
  /** The model the meaning search embeds with (vectors are only compared within one). */
  embed?: { connectorId: string; model: string; dims: number }
  /** Turned on from the story's old memory (scenes, status, people, goal). */
  migrated?: number
  updatedAt: number
}

export const DEFAULT_DISPOSITION: Disposition = { skepticism: 3, literalism: 3, empathy: 3 }

export const BUILTIN_MODELS: { builtin: BuiltinModel; question: string; title: string }[] = [
  { builtin: 'now', title: 'Where things stand', question: 'Where do things stand right now: where is the player, with whom, what just happened and what is unresolved?' },
  { builtin: 'goal', title: 'The goal', question: 'What is the player working towards right now, and what stands in the way?' },
  { builtin: 'people', title: 'The people', question: 'Who matters to the player, what is each of them to the player, how do things stand with each one now, and what does each of them know (or not know) about the player and what has happened?' },
  { builtin: 'threads', title: 'Open threads', question: 'Which promises, plans, secrets, mysteries and dangers are still open?' },
  { builtin: 'world', title: 'The world', question: 'What has the story established about its world: places, rules, factions, history and how things work?' }
]

export function emptyBank(id: string, now: number): MemoryBank {
  return { id, version: 1, disposition: { ...DEFAULT_DISPOSITION }, facts: [], entities: [], observations: [], models: [], retained: {}, pending: [], updatedAt: now }
}

/** The builtin mental models are there (added once; the user may rewrite their questions). */
export function ensureModels(bank: MemoryBank, now: number): MemoryBank {
  const have = new Set(bank.models.map((m) => m.builtin).filter(Boolean))
  const missing = BUILTIN_MODELS.filter((b) => !have.has(b.builtin))
  if (!missing.length) return bank
  return { ...bank, models: [...bank.models, ...missing.map((b) => ({ id: `model-${b.builtin}`, question: b.question, answer: '', builtin: b.builtin, sources: [], history: [], refreshedAt: 0, seen: 0 }))], updatedAt: now }
}

export const modelTitle = (m: MemModel): string => BUILTIN_MODELS.find((b) => b.builtin === m.builtin)?.title ?? m.question

// ─── Text helpers ────────────────────────────────────────────────────────────

/** Rough token estimate (~4 characters a token for English prose). */
export const tokensOf = (s: string): number => Math.ceil(s.length / 4)

const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : typeof v === 'number' ? String(v) : '')
const NA = /^(n\/?a|none|unknown|not (?:stated|mentioned|given|specified)|-|—|null|undefined|\?)\.?$/i
const opt = (v: unknown): string | undefined => {
  const t = clean(v)
  return t && !NA.test(t) ? t : undefined
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const STOP = new Set(
  'a an the and or but if then than that this these those with from into onto over under about after before again just very some more most such only also like will would could should can may might must shall said says say tell told ask asked of to in on at by for as is are was were be been being have has had do does did not no nor so too up down out off it its they them their there here he him his she her hers we us our you your yours i me my mine what when where which while who whom whose why how all any each every both few other own same per via'.split(
    ' '
  )
)

/** Words for keyword search: lower case, stop words out, a light stem (plurals, -ed, -ing). */
export function terms(text: string): string[] {
  const out: string[] = []
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []) {
    const w = raw.replace(/'s$|'$/, '')
    if (w.length < 2 || STOP.has(w)) continue
    out.push(stem(w))
  }
  return out
}

function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3)
  if (w.length > 4 && w.endsWith('ied')) return `${w.slice(0, -3)}y`
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2)
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`
  if (w.length > 3 && w.endsWith('es') && /(s|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2)
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1)
  return w
}

// ─── Entities ────────────────────────────────────────────────────────────────

export const PLAYER_ID = 'player'

/** A name as it's compared: lower case, no titles or punctuation. */
export function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[“”"'’`.,!?;:()[\]{}]/g, ' ')
    .replace(/^\s*(the|a|an|mr|mrs|ms|miss|dr|sir|lady|lord|king|queen|prince|princess|captain|capt|master|mistress|professor|prof)\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

const PLAYER_WORDS = /^(you|yourself|the player|player|me|myself|i|user|protagonist|main character|the protagonist)$/i

/**
 * Who a name means: the player ("you"), an entity it already is (its name or an alias, the same name in other words —
 * "Windu" for Mace Windu, "Lady Ana" for Ana — or a near spelling), or nobody yet (null). Hindsight resolves by name
 * similarity reinforced by what the name turns up with; here the story's own names and cards are the anchors.
 */
export function findEntity(bank: Pick<MemoryBank, 'entities'>, name: string, playerName?: string): MemEntity | null {
  const n = normName(name)
  if (!n) return null
  if (PLAYER_WORDS.test(name.trim()) || PLAYER_WORDS.test(n) || (playerName && normName(playerName) === n)) return bank.entities.find((e) => e.id === PLAYER_ID) ?? null
  const all = bank.entities
  const exact = all.find((e) => normName(e.name) === n || e.aliases.some((a) => normName(a) === n))
  if (exact) return exact
  const tokens = n.split(' ')
  // One word of a longer name ("Windu", "Mace") — only when exactly one entity has it.
  if (tokens.length === 1) {
    const hits = all.filter((e) => e.kind === 'person' && [e.name, ...e.aliases].some((x) => normName(x).split(' ').includes(n)))
    if (hits.length === 1) return hits[0]
  }
  // A longer name for someone known by one word ("Ana Reyes" for "Ana") — a name, not a phrase about them ("Ana's
  // brother", "the guard Ana hired").
  const proper = tokens.length <= 3 && !/['’]s\b/i.test(name) && name.trim().split(/\s+/).every((w) => /^[\p{Lu}]/u.test(w) || /^(of|the|de|van|von|al)$/i.test(w))
  if (tokens.length > 1 && proper) {
    const hits = all.filter((e) => [e.name, ...e.aliases].some((x) => !normName(x).includes(' ') && tokens.includes(normName(x))))
    if (hits.length === 1 && hits[0].kind === 'person') return hits[0]
  }
  // A near spelling of a longer name ("Kale" / "Kael" stay apart: only one letter off on names of 6+).
  if (n.length >= 6) {
    const near = all.filter((e) => [e.name, ...e.aliases].some((x) => editDistance(normName(x), n) <= 1))
    if (near.length === 1) return near[0]
  }
  return null
}

export interface CardRef {
  id: string
  title: string
  keys: string[]
  /** What kind of card ("character", "location"…). */
  type?: string
}

const kindOfCard = (t?: string): EntityKind => (/char|person|npc|people/i.test(t ?? '') ? 'person' : /loc|place|area|city|town|room|region|world/i.test(t ?? '') ? 'place' : /faction|group|guild|clan|order|org/i.test(t ?? '') ? 'group' : /item|object|weapon|artifact|thing/i.test(t ?? '') ? 'thing' : 'idea')

/** The entity a name means, made when it's new (named the way the story's card names it, when one matches). */
export function resolveEntity(bank: MemoryBank, name: string, kind: EntityKind | undefined, opts: { playerName?: string; cards?: CardRef[]; now: number; newId: () => string }): { bank: MemoryBank; id: string } {
  // "Wat (the younger Kettle brother)" is Wat: the role in brackets is the fact's to say, not the name.
  const raw = name.trim().replace(/\s*\([^)]*\)\s*$/, '').trim()
  if (!raw) return { bank, id: '' }
  if (PLAYER_WORDS.test(raw) || (opts.playerName && normName(opts.playerName) === normName(raw))) {
    if (bank.entities.some((e) => e.id === PLAYER_ID)) return { bank, id: PLAYER_ID }
    const player: MemEntity = { id: PLAYER_ID, name: opts.playerName && !PLAYER_WORDS.test(opts.playerName) ? opts.playerName : 'The player', kind: 'person', aliases: ['you'], at: opts.now }
    return { bank: { ...bank, entities: [player, ...bank.entities] }, id: PLAYER_ID }
  }
  const known = findEntity(bank, raw, opts.playerName)
  if (known) {
    const n = normName(raw)
    const alias = normName(known.name) !== n && !known.aliases.some((a) => normName(a) === n)
    // The player keeps their name; a phrase about someone never becomes their name.
    if (!alias || known.id === PLAYER_ID || /['’]s\b/.test(raw)) return { bank, id: known.id }
    // The fuller name becomes the name; the other way of saying it an alias.
    const longer = raw.length > known.name.length && n.includes(normName(known.name))
    const next: MemEntity = longer ? { ...known, name: raw, aliases: [...known.aliases, known.name].slice(0, 12) } : { ...known, aliases: [...known.aliases, raw].slice(0, 12) }
    return { bank: { ...bank, entities: bank.entities.map((e) => (e.id === known.id ? next : e)) }, id: known.id }
  }
  const n = normName(raw)
  const card = opts.cards?.find((c) => normName(c.title) === n || c.keys.some((k) => normName(k) === n) || normName(c.title).split(' ').includes(n))
  const e: MemEntity = { id: opts.newId(), name: card && card.title.length >= raw.length ? card.title : raw, kind: kind ?? (card ? kindOfCard(card.type) : 'idea'), aliases: card && normName(card.title) !== n ? [raw] : [], ...(card ? { cardId: card.id } : {}), at: opts.now }
  return { bank: { ...bank, entities: [...bank.entities, e] }, id: e.id }
}

/** The player's entity carries the story's name for them (it never takes another name). */
export function syncPlayer(bank: MemoryBank, playerName?: string): MemoryBank {
  const p = bank.entities.find((e) => e.id === PLAYER_ID)
  const name = playerName && !PLAYER_WORDS.test(playerName.trim()) ? playerName.trim() : 'The player'
  if (!p || p.name === name) return bank
  return { ...bank, entities: bank.entities.map((e) => (e.id === PLAYER_ID ? { ...e, name, aliases: ['you', ...e.aliases.filter((a) => a !== 'you' && a !== name && !/['’]s/.test(a))].slice(0, 12) } : e)) }
}

/** Entities a text names (their names / aliases as words in it). */
export function entitiesIn(bank: Pick<MemoryBank, 'entities'>, text: string, playerName?: string): string[] {
  const t = ` ${normName(text)} `
  const out: string[] = []
  for (const e of bank.entities) {
    if (e.id === PLAYER_ID) {
      if (/\b(you|your|yourself)\b/i.test(text) || (playerName && t.includes(` ${normName(playerName)} `))) out.push(e.id)
      continue
    }
    const names = [e.name, ...e.aliases].map(normName).filter((x) => x.length >= 3)
    if (names.some((x) => t.includes(` ${x} `) || (x.includes(' ') && x.split(' ').some((p) => p.length >= 4 && t.includes(` ${p} `) && bank.entities.filter((o) => normName(o.name).split(' ').includes(p)).length === 1)))) out.push(e.id)
  }
  return out
}

// ─── Passages and staleness ──────────────────────────────────────────────────

export interface MemPassage {
  /** Index into the adventure's actions. */
  index: number
  actionId: string
  sig: string
  text: string
  /** The player's own input ("> You open the door"). */
  player?: boolean
}

function fnv(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

/** A passage as it is now (a retry or edit changes it). */
export const passageSig = (a: { id: string; text: string }): string => fnv(`${a.id}|${a.text.length}|${a.text.slice(0, 64)}|${a.text.slice(-64)}`)

/**
 * The bank with what changed in the story taken out: facts from passages that are gone or were retried / edited (not
 * the user's own), the evidence they gave observations (an observation left with none goes, unless the user wrote
 * it), and those passages marked as not retained — so they're read again.
 */
export function dropStale(bank: MemoryBank, actions: { id: string; text: string }[]): MemoryBank {
  const now = new Map(actions.map((a) => [a.id, passageSig(a)]))
  const changed = new Set(Object.keys(bank.retained).filter((id) => now.get(id) !== bank.retained[id]))
  if (!changed.size) return bank
  const gone = new Set(bank.facts.filter((f) => !f.byUser && changed.has(f.actionId)).map((f) => f.id))
  const retained = { ...bank.retained }
  for (const id of changed) delete retained[id]
  const facts = bank.facts.filter((f) => !gone.has(f.id)).map((f) => (f.causes?.some((c) => gone.has(c)) ? { ...f, causes: f.causes.filter((c) => !gone.has(c)) } : f))
  // Standing answers that stood on those facts no longer hold: out of the context, due for a rewrite.
  const models = bank.models.map((m) => (!m.byUser && m.sources.some((id) => gone.has(id)) ? { ...m, sources: m.sources.filter((id) => !gone.has(id)), seen: 0, stale: true } : m))
  const observations = bank.observations
    .map((o) => {
      const left = o.facts.filter((id) => !gone.has(id))
      return left.length === o.facts.length ? o : { ...o, facts: left, proof: Math.max(left.length, o.proof - (o.facts.length - left.length)) }
    })
    .filter((o) => o.byUser || o.facts.length > 0)
  return { ...bank, facts, observations, models, retained, pending: bank.pending.filter((id) => !gone.has(id)), updatedAt: Date.now() }
}

/** Passages of the story that count (text, not pictures). */
export const counts = (a: { type: string; text: string }): boolean => a.type !== 'see' && !!a.text.trim()

/** The newest passages wait (they're in the context word for word, and retries happen there). */
export const LAG = 3
const MIN_CHARS = 1800
const MAX_CHARS = 8000
const MAX_PASSAGES = 12

/**
 * The next stretch of passages to retain (`from`..`upTo`), or null while there's nothing to do: passages not retained
 * (or changed since), oldest first. While they're still in the context they wait until there's enough; `firstInContext`
 * = the oldest passage the last turn's context had (`Infinity` = everything now — Remember now).
 */
export function nextRetain(bank: MemoryBank, actions: { id: string; type: string; text: string }[], firstInContext: number): { from: number; upTo: number } | null {
  const end = actions.length - 1 - LAG
  const done = (i: number): boolean => bank.retained[actions[i].id] === passageSig(actions[i])
  let from = -1
  for (let i = 0; i <= end; i++) {
    if (counts(actions[i]) && !done(i)) {
      from = i
      break
    }
  }
  if (from < 0) return null
  let upTo = from
  let chars = 0
  let n = 0
  for (let i = from; i <= end; i++) {
    const a = actions[i]
    if (counts(a) && done(i)) break
    if (!counts(a)) continue
    if (n > 0 && (chars + a.text.length > MAX_CHARS || n >= MAX_PASSAGES)) break
    chars += a.text.length
    n++
    upTo = i
  }
  const enough = chars >= MIN_CHARS || n >= MAX_PASSAGES
  const gap = upTo < end && counts(actions[upTo + 1] ?? { type: 'see', text: '' }) && done(upTo + 1)
  if (!(enough || gap || from < firstInContext)) return null
  return { from, upTo }
}

// ─── Retain: the prompt and the answer ───────────────────────────────────────

export interface RetainBrief {
  title: string
  /** The player character's name ('' / "You" = unnamed). */
  player: string
  premise: string
  mission?: string
  /** Names the memory already knows (so they're written the same way). */
  known: string[]
  /** When the story last was ("Day 2, evening"). */
  lastWhen?: string
}

export const playerLabel = (name: string): string => (name.trim() && !PLAYER_WORDS.test(name.trim()) ? name.trim() : 'the player')

export const RETAIN_SYSTEM = `You keep the long-term memory of an interactive story. Extract SIGNIFICANT facts from the passages — what the narrator must remember chapters later. Be SELECTIVE: only facts worth remembering; skip filler, atmosphere with no consequence and anything already known. Never invent, never continue the story.

FACT FORMAT
- "what": the core fact, self-contained and narrative — 1–2 sentences that say who did what and why, with names instead of pronouns ("Kael gave Mira the silver key because she saved his brother", not "He gave her the key"). Keep specifics: names, places, objects, numbers, exact promises and words that matter.
- "when": when it happens in the story's own terms if the passages make it clear ("Day 2, evening", "the night Tobin left", "three weeks before you arrived"), else "N/A". Never refer to passage numbers.
- "where": the place, else "N/A".
- "who": the people involved, with what they are to each other ("Mira (the player's sister)"), else "N/A".
- "why": the reason or meaning if it matters (feelings, motives, stakes), else "N/A".

COREFERENCE: when the passages use both a role and a name for someone ("the guard", "Bren"), write "Bren (the guard)".

CLASSIFICATION
- "kind": "event" = something that happened at a point in the story; "state" = something lasting (a trait, a relationship, who owns what, how something works, a belief).
- "type": "experience" = the player character's own: what they did, said, felt, learned, decided or promised; "world" = everything else (other people, places, things, history, how the world works).

ENTITIES: "entities" = every person, place, group, important object and idea the fact names, as plain strings (the player character as "you"). "kinds" = what each entity is: person / place / thing / group / idea.

WHO KNOWS IT: "knows" = the people who know this fact from the story itself — who did it, saw or heard it happen, or were told it (the player character as "you"). People somewhere else when it happened don't know it. A thought, feeling, suspicion or plan the player character keeps to themselves (narrated, or written in their own lines but not said aloud) is ["you"] only; a conversation is known to those in it; something done in secret only to whoever did it and whoever saw. ["everyone"] = common knowledge: history, how the world works, what anyone around could plainly see.

CAUSES: "causes" = indexes (0-based) of EARLIER facts in your list that caused this one (at most 2), else [].

"passage" = the number of the passage the fact comes from.

QUALITY OVER QUANTITY: ask "would the narrator need this ten chapters from now?" — feelings, looks and small details that characterise someone or a moment DO count.`

export function retainPrompt(brief: RetainBrief, passages: MemPassage[]): string {
  const who = playerLabel(brief.player)
  const lines = [
    brief.title && `Story: ${brief.title}`,
    who === 'the player' ? 'The player character is "you" in the passages. Lines starting with ">" are what the player did or said.' : `The player character is ${who} ("you" in the passages). Lines starting with ">" are what ${who} did or said.`,
    brief.premise.trim() && `Premise: ${clip(brief.premise, 700)}`,
    brief.mission?.trim() && `What this memory cares about most: ${clip(brief.mission, 400)}`,
    brief.known.length ? `Names already in memory (write them the same way): ${brief.known.slice(0, 60).join(', ')}` : '',
    brief.lastWhen && `Last known time in the story: ${brief.lastWhen}`
  ].filter(Boolean)
  const numbered = passages.map((p, i) => `[${i + 1}] ${p.text}`).join('\n\n')
  const shape = '{"facts": [{"what": "...", "when": "...", "where": "...", "who": "...", "why": "...", "kind": "event", "type": "world", "entities": ["..."], "kinds": {"Name": "person"}, "knows": ["you", "..."], "causes": [], "passage": 1}]}'
  return `${lines.join('\n')}\n\nPassages (numbered):\n${numbered}\n\nReturn JSON only:\n${shape}`
}

export interface RetainedFact {
  what: string
  when?: string
  where?: string
  who?: string
  why?: string
  kind: FactKind
  type: FactType
  entities: string[]
  kinds: Record<string, EntityKind>
  /** Who knows it (names; "you" = the player character); `common` = everyone. */
  knows?: string[]
  common?: boolean
  causes: number[]
  passage?: number
}

const KINDS: EntityKind[] = ['person', 'place', 'thing', 'group', 'idea']
const asKind = (v: unknown): EntityKind | undefined => {
  const t = clean(v).toLowerCase()
  if (KINDS.includes(t as EntityKind)) return t as EntityKind
  if (/char|people|npc|man|woman|creature|animal/.test(t)) return 'person'
  if (/loc|city|town|room|building|region/.test(t)) return 'place'
  if (/org|faction|guild|clan|family|team/.test(t)) return 'group'
  if (/object|item|weapon|artifact|tool/.test(t)) return 'thing'
  return t ? 'idea' : undefined
}

/** Read the extractor's answer leniently (small models rename keys, nest things, send strings). Null = nothing usable. */
export function readRetain(raw: unknown): RetainedFact[] | null {
  const root = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  const list = Array.isArray(raw) ? raw : (root?.facts ?? root?.memories ?? root?.items ?? root?.fact)
  const items = Array.isArray(list) ? list : list && typeof list === 'object' ? [list] : []
  const out: RetainedFact[] = []
  for (const it of items) {
    if (typeof it === 'string') {
      if (it.trim().length > 12) out.push({ what: clean(it), kind: 'event', type: 'world', entities: [], kinds: {}, causes: [] })
      continue
    }
    if (!it || typeof it !== 'object') continue
    const o = it as Record<string, unknown>
    const what = clean(o.what ?? o.fact ?? o.text ?? o.content ?? o.summary)
    if (what.length < 8) continue
    const ents = (Array.isArray(o.entities) ? o.entities : typeof o.entities === 'string' ? o.entities.split(/,\s*/) : [])
      .map((e) => (typeof e === 'string' ? e : e && typeof e === 'object' ? clean((e as Record<string, unknown>).name ?? (e as Record<string, unknown>).text) : ''))
      .map((e) => e.trim())
      .filter((e) => e && e.length < 60)
    const kinds: Record<string, EntityKind> = {}
    if (o.kinds && typeof o.kinds === 'object' && !Array.isArray(o.kinds)) for (const [k, v] of Object.entries(o.kinds as Record<string, unknown>)) if (asKind(v)) kinds[k.trim()] = asKind(v)!
    if (Array.isArray(o.entities))
      for (const e of o.entities)
        if (e && typeof e === 'object') {
          const r = e as Record<string, unknown>
          const k = asKind(r.kind ?? r.type)
          const n = clean(r.name ?? r.text)
          if (n && k) kinds[n] = k
        }
    const causes = (Array.isArray(o.causes) ? o.causes : Array.isArray(o.causal_relations) ? o.causal_relations : [])
      .map((c) => (typeof c === 'number' ? c : c && typeof c === 'object' ? Number((c as Record<string, unknown>).target_index ?? (c as Record<string, unknown>).index) : Number(c)))
      .filter((c) => Number.isInteger(c) && c >= 0 && c < out.length)
    const typ = clean(o.type ?? o.fact_type).toLowerCase()
    const knd = clean(o.kind ?? o.fact_kind).toLowerCase()
    const passage = Number(o.passage ?? o.from ?? o.source)
    const knowsRaw = o.knows ?? o.known_by ?? o.knownBy ?? o.witnesses
    const knows = (Array.isArray(knowsRaw) ? knowsRaw : typeof knowsRaw === 'string' ? knowsRaw.split(/,\s*|\s+and\s+/) : [])
      .map((k) => clean(typeof k === 'string' ? k : k && typeof k === 'object' ? (k as Record<string, unknown>).name : ''))
      .filter((k) => k && k.length < 60)
    const common = knows.some((k) => /^(everyone|everybody|all|anyone|common knowledge|public)$/i.test(k))
    out.push({
      what,
      when: opt(o.when),
      where: opt(o.where),
      who: opt(o.who),
      why: opt(o.why),
      kind: /state|conversation|trait|ongoing|lasting/.test(knd) ? 'state' : 'event',
      type: /exper|player|assistant|self|own/.test(typ) ? 'experience' : 'world',
      entities: [...new Set(ents)].slice(0, 12),
      kinds,
      causes: [...new Set(causes)].slice(0, 2),
      ...(common ? { common: true } : knows.length ? { knows: [...new Set(knows)].slice(0, 12) } : {}),
      ...(Number.isInteger(passage) && passage > 0 ? { passage } : {})
    })
  }
  return out.length ? out.slice(0, 60) : null
}

/** A few words of the passage that carry the fact (its evidence), by overlap. */
function quoteFor(fact: string, passage: string): string | undefined {
  const want = new Set(terms(fact))
  if (!want.size) return undefined
  let best = ''
  let score = 0
  for (const s of passage.split(/(?<=[.!?…])\s+|\n+/)) {
    const t = s.trim()
    if (t.length < 12) continue
    const n = terms(t).filter((w) => want.has(w)).length
    if (n > score) {
      score = n
      best = t
    }
  }
  return score >= 2 ? clip(best, 220) : undefined
}

/**
 * The bank with an extracted stretch put in: its facts (entities resolved, causes linked, each tied to its passage),
 * the passages marked retained, the new facts waiting for consolidation. `passages` = what was sent; facts naming no
 * passage go with the last one.
 */
export function applyRetain(
  bank: MemoryBank,
  passages: MemPassage[],
  extracted: RetainedFact[],
  opts: { playerName?: string; cards?: CardRef[]; now: number; newId: () => string }
): { bank: MemoryBank; added: string[] } {
  let b = syncPlayer(bank, opts.playerName)
  const ids: string[] = []
  const facts: MemFact[] = []
  extracted.forEach((x, i) => {
    const p = passages[(x.passage ?? passages.length) - 1] ?? passages[passages.length - 1]
    if (!p) return
    const entities: string[] = []
    for (const name of x.entities) {
      const kind = x.kinds[name] ?? Object.entries(x.kinds).find(([k]) => normName(k) === normName(name))?.[1]
      const r = resolveEntity(b, name, kind, opts)
      b = r.bank
      if (r.id && !entities.includes(r.id)) entities.push(r.id)
    }
    // Who knows it: the same people as entities (the player = "you"), never a place or a thing.
    const knownBy: string[] = []
    for (const name of x.knows ?? []) {
      const r = resolveEntity(b, name, 'person', opts)
      b = r.bank
      if (r.id && !knownBy.includes(r.id)) knownBy.push(r.id)
    }
    const id = opts.newId()
    ids[i] = id
    const quote = quoteFor(x.what, p.text)
    facts.push({
      id,
      text: x.what,
      ...(x.when ? { when: x.when } : {}),
      ...(x.where ? { where: x.where } : {}),
      ...(x.who ? { who: x.who } : {}),
      ...(x.why ? { why: x.why } : {}),
      kind: x.kind,
      type: x.type,
      entities,
      ...(x.common ? { common: true } : knownBy.length ? { knownBy } : {}),
      ...(x.causes.length ? { causes: x.causes.map((c) => ids[c]).filter(Boolean) } : {}),
      turn: p.index,
      actionId: p.actionId,
      sig: p.sig,
      ...(quote ? { quote } : {}),
      at: opts.now + i
    })
  })
  // A fact the extractor wrote twice (or that's already in memory word for word) goes in once.
  const have = new Set(b.facts.map((f) => normName(f.text)))
  const fresh = facts.filter((f) => {
    const k = normName(f.text)
    if (have.has(k)) return false
    have.add(k)
    return true
  })
  const retained = { ...b.retained }
  for (const p of passages) retained[p.actionId] = p.sig
  return {
    bank: { ...b, facts: [...b.facts, ...fresh].sort((x, y) => x.turn - y.turn || x.at - y.at), retained, pending: [...b.pending, ...fresh.map((f) => f.id)], updatedAt: opts.now },
    added: fresh.map((f) => f.id)
  }
}

// ─── Vectors (the meaning search) ────────────────────────────────────────────

/** An embedding as int8 in base64 (~1 KB for 768 dimensions), with its scale. */
export function packVec(v: ArrayLike<number>): string {
  let max = 0
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]))
  const scale = max || 1
  const bytes = new Uint8Array(v.length + 4)
  new DataView(bytes.buffer).setFloat32(0, scale, true)
  for (let i = 0; i < v.length; i++) bytes[i + 4] = (Math.round((v[i] / scale) * 127) + 256) & 255
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

export function unpackVec(s: string): Float32Array {
  const bin = atob(s)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  const scale = new DataView(bytes.buffer).getFloat32(0, true)
  const out = new Float32Array(bytes.length - 4)
  for (let i = 4; i < bytes.length; i++) out[i - 4] = (((bytes[i] << 24) >> 24) / 127) * scale
  return out
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || !a.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}

/** What an item is embedded from (the fact with its time and place, the observation's text). */
export const vecText = (x: MemFact | MemObservation): string => ('kind' in x ? [x.text, x.when, x.where, x.why].filter(Boolean).join(' — ') : x.text)

// ─── Recall ──────────────────────────────────────────────────────────────────

export type Arm = 'semantic' | 'keyword' | 'graph' | 'temporal'

export interface RecallItem {
  kind: 'fact' | 'observation'
  id: string
  text: string
  when?: string
  turn: number
  type?: FactType
  score: number
  /** Its rank in each search that found it (1 = first). */
  ranks: Partial<Record<Arm, number>>
}

export interface RecallQuery {
  text: string
  /** The query's embedding (same model as the bank's vectors). */
  vector?: ArrayLike<number>
  /** The story's current passage (recency). */
  now: number
  /** Tokens to fill. */
  budget: number
  /** Passages already in the context word for word (their facts aren't recalled again). */
  exclude?: Set<string>
  playerName?: string
  /** Only these kinds. */
  only?: ('fact' | 'observation')[]
  /** Facts / observations' ids to leave out (already shown elsewhere). */
  skip?: Set<string>
}

interface Doc {
  kind: 'fact' | 'observation'
  id: string
  text: string
  when?: string
  turn: number
  type?: FactType
  entities: string[]
  terms: string[]
  vec?: string
}

function docsOf(bank: MemoryBank, q: RecallQuery): Doc[] {
  const out: Doc[] = []
  const only = q.only ? new Set(q.only) : null
  if (!only || only.has('fact'))
    for (const f of bank.facts) {
      if (q.exclude?.has(f.actionId) || q.skip?.has(f.id)) continue
      out.push({ kind: 'fact', id: f.id, text: f.text, when: f.when, turn: f.turn, type: f.type, entities: f.entities, terms: terms([f.text, f.when, f.where, f.who, f.why].filter(Boolean).join(' ')), vec: f.vec })
    }
  if (!only || only.has('observation'))
    for (const o of bank.observations) {
      if (q.skip?.has(o.id)) continue
      out.push({ kind: 'observation', id: o.id, text: o.text, turn: o.to, entities: o.entities, terms: terms(o.text), vec: o.vec })
    }
  return out
}

/** BM25 over the docs (k1 1.2, b 0.75). */
function bm25(docs: Doc[], query: string[]): { id: string; score: number }[] {
  if (!query.length || !docs.length) return []
  const N = docs.length
  const avg = docs.reduce((n, d) => n + d.terms.length, 0) / N || 1
  const df = new Map<string, number>()
  for (const d of docs) for (const t of new Set(d.terms)) df.set(t, (df.get(t) ?? 0) + 1)
  const qs = [...new Set(query)]
  const out: { id: string; score: number }[] = []
  for (const d of docs) {
    let s = 0
    const tf = new Map<string, number>()
    for (const t of d.terms) tf.set(t, (tf.get(t) ?? 0) + 1)
    for (const t of qs) {
      const f = tf.get(t)
      if (!f) continue
      const n = df.get(t) ?? 0
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      s += (idf * f * 2.2) / (f + 1.2 * (1 - 0.75 + (0.75 * d.terms.length) / avg))
    }
    if (s > 0) out.push({ id: d.id, score: s })
  }
  return out.sort((a, b) => b.score - a.score)
}

/** Story-time words in a query → which passages they point at (Hindsight parses dates; stories have turns and times of day). */
function temporal(docs: Doc[], text: string, now: number): { id: string; score: number }[] {
  const t = text.toLowerCase()
  const out: { id: string; score: number }[] = []
  const first = /\b(first (?:time|met|day|saw)|at the (?:start|beginning)|when we met|long ago|back then|originally|in the beginning)\b/.test(t)
  const lately = /\b(earlier|just now|a moment ago|minutes? ago|before|last time|again|still|remember)\b/.test(t)
  const times = [...t.matchAll(/\b(dawn|morning|noon|afternoon|evening|dusk|night|midnight|yesterday|tonight|today|day \d+|monday|tuesday|wednesday|thursday|friday|saturday|sunday|spring|summer|autumn|fall|winter)\b/g)].map((m) => m[1])
  if (!first && !lately && !times.length) return out
  const sorted = [...docs].sort((a, b) => a.turn - b.turn)
  for (const d of docs) {
    let s = 0
    if (first) s += 1 - sorted.indexOf(d) / Math.max(1, sorted.length)
    if (lately) s += Math.max(0, 1 - (now - d.turn) / 40) * 0.6
    if (times.length && d.when && times.some((w) => d.when!.toLowerCase().includes(w))) s += 1
    if (s > 0) out.push({ id: d.id, score: s })
  }
  return out.sort((a, b) => b.score - a.score)
}

/** The graph: docs naming the query's entities (more of them = higher), then their neighbours' (entities that turn up with them). */
function graph(docs: Doc[], entities: string[]): { id: string; score: number }[] {
  if (!entities.length) return []
  const want = new Set(entities)
  const neighbours = new Map<string, number>()
  for (const d of docs) {
    if (!d.entities.some((e) => want.has(e))) continue
    for (const e of d.entities) if (!want.has(e)) neighbours.set(e, (neighbours.get(e) ?? 0) + 1)
  }
  const out: { id: string; score: number }[] = []
  for (const d of docs) {
    let s = 0
    for (const e of d.entities) {
      if (want.has(e)) s += 1
      else if (neighbours.has(e)) s += Math.min(0.4, 0.1 * neighbours.get(e)!)
    }
    if (s > 0) out.push({ id: d.id, score: s + (d.kind === 'observation' ? 0.2 : 0) })
  }
  return out.sort((a, b) => b.score - a.score)
}

/**
 * Recall: the four searches fused by rank (RRF k 60 — a memory several searches agree on wins, no search's scale
 * dominates), then a light re-rank (observations — settled beliefs — a little ahead of raw facts; nearer passages a
 * little ahead), cut to the token budget.
 */
export function recall(bank: MemoryBank, q: RecallQuery): RecallItem[] {
  const docs = docsOf(bank, q)
  if (!docs.length || q.budget <= 0) return []
  const byId = new Map(docs.map((d) => [d.id, d]))
  const lists: Record<Arm, { id: string; score: number }[]> = {
    semantic: [],
    keyword: bm25(docs, terms(q.text)),
    graph: graph(docs, entitiesIn(bank, q.text, q.playerName)),
    temporal: temporal(docs, q.text, q.now)
  }
  if (q.vector && q.vector.length && bank.embed && q.vector.length === bank.embed.dims)
    lists.semantic = docs
      .filter((d) => d.vec)
      .map((d) => ({ id: d.id, score: cosine(q.vector!, unpackVec(d.vec!)) }))
      .filter((x) => x.score > 0.25)
      .sort((a, b) => b.score - a.score)
  const fused = new Map<string, { rrf: number; ranks: Partial<Record<Arm, number>> }>()
  for (const arm of Object.keys(lists) as Arm[]) {
    lists[arm].slice(0, 120).forEach((x, i) => {
      const f = fused.get(x.id) ?? { rrf: 0, ranks: {} }
      f.rrf += 1 / (60 + i + 1)
      f.ranks[arm] = i + 1
      fused.set(x.id, f)
    })
  }
  const items: RecallItem[] = []
  for (const [id, f] of fused) {
    const d = byId.get(id)!
    const recency = Math.max(0, 1 - (q.now - d.turn) / 200)
    const score = f.rrf * (1 + 0.15 * recency + (d.kind === 'observation' ? 0.12 : 0) + 0.05 * (Object.keys(f.ranks).length - 1))
    items.push({ kind: d.kind, id, text: d.text, when: d.when, turn: d.turn, type: d.type, score, ranks: f.ranks })
  }
  items.sort((a, b) => b.score - a.score)
  const out: RecallItem[] = []
  let left = q.budget
  for (const it of items) {
    const t = tokensOf(recallLine(it)) + 2
    if (t > left) continue
    left -= t
    out.push(it)
    if (left < 20) break
  }
  return out
}

export const recallLine = (it: Pick<RecallItem, 'text' | 'when'>): string => `- ${it.when ? `(${it.when}) ` : ''}${it.text.trim()}`

/**
 * Who knows a fact, for the narrator ("[known only to the player]", "[known to: the player, Kael]"): characters act
 * only on what they could know. Nothing for common knowledge, observations and facts read before this was asked.
 */
export function knowledgeNote(bank: Pick<MemoryBank, 'entities'>, f: Pick<MemFact, 'knownBy' | 'common'> | undefined, playerName?: string): string {
  if (!f || f.common || !f.knownBy?.length) return ''
  const you = playerName?.trim() ? `the player (${playerName.trim()})` : 'the player'
  const names = f.knownBy.map((id) => (id === PLAYER_ID ? you : bank.entities.find((e) => e.id === id)?.name)).filter((n): n is string => !!n)
  if (!names.length) return ''
  if (names.length === 1 && f.knownBy[0] === PLAYER_ID) return ' [known only to the player — nobody else knows this]'
  return ` [known to: ${names.join(', ')}${f.knownBy.includes(PLAYER_ID) ? '' : ' — not the player'}]`
}

/**
 * Who knows a belief: those who know every fact it stands on (common facts restrict nothing). Undefined when one of
 * them doesn't say (read before this was asked) — then nothing is claimed.
 */
export function observationKnowers(bank: Pick<MemoryBank, 'facts'>, o: Pick<MemObservation, 'facts'>): Pick<MemFact, 'knownBy' | 'common'> | undefined {
  const facts = o.facts.map((id) => bank.facts.find((f) => f.id === id)).filter((f): f is MemFact => !!f)
  if (!facts.length) return undefined
  let who: string[] | null = null
  for (const f of facts) {
    if (f.common) continue
    if (!f.knownBy?.length) return undefined
    who = who ? who.filter((id) => f.knownBy!.includes(id)) : [...f.knownBy]
  }
  if (!who) return { common: true }
  return who.length ? { knownBy: who } : undefined
}

// ─── Observations (consolidation) ────────────────────────────────────────────

export const DEFAULT_MISSION = 'Track everything the narrator needs to keep the story consistent: who people are and what they are to the player, what happened and why, promises, secrets and plans, who has what, where things are, how the world works, and how relationships change.'

export const CONSOLIDATION_SYSTEM = `You are the memory consolidation system of an interactive story. Synthesize new facts into observations — durable beliefs about the story — merging with existing observations when appropriate.

If anything in the MISSION conflicts with the rules below, the MISSION takes priority.

PROCESSING RULES
1. PREFER UPDATE OVER CREATE when there is something to merge with: new facts about the same person, place, thing, relationship, event or pattern as an existing observation UPDATE it and attach the new facts as evidence. One observation with many source facts beats many near-duplicates. When nothing existing covers a new fact's facet, CREATE a new observation.
2. ONE OBSERVATION PER FACET: each observation tracks one thing — a person's trait, a relationship, who owns something, an event, a place, a rule of the world. Never merge different facets.
3. MATCH BY ENTITY AND FACET, not topic: "Mira lost the key" updates the key observation, not every observation about Mira.
4. STATE CHANGES — update concisely to the current state, keeping what changed: "Kael owned the silver key; he gave it to Mira at the inn."
5. CASCADE: a change can touch several observations (someone leaving a group changes that person's and the group's).
6. RESOLVE REFERENCES: when a new fact gives a concrete value for something vague ("a stranger" → "Bren"), update to the concrete value.
7. PRESERVE HISTORY: observations that record significant events (died, betrayed, married, left, revealed) are history — never delete them. Delete only what is restated identically or plainly superseded.
8. NO COMPUTATION: never calculate or derive numbers or conclusions that weren't stated.
9. KEEP DISTINCT THINGS DISTINCT: different people, places and threads stay apart.

INPUT: new facts as "[id] text (when, where)"; existing observations as JSON with id, text, proof_count (how many facts it already merged) and its evidence.

OUTPUT: a JSON object with three arrays, "creates", "updates", "deletes"; every entry has a one-sentence "reason".
- creates: {"text": "...", "source_fact_ids": ["<fact id>", ...], "reason": "..."}
- updates: {"observation_id": "<existing id>", "text": "the whole observation as it should read now", "source_fact_ids": ["<new fact ids that support it>"], "reason": "..."}
- deletes: {"observation_id": "<existing id>", "reason": "..."}
Rules: copy ids exactly; at most one update per observation; observation text is clean prose in the story's own words (no ids, labels or metadata); purely passing facts with no lasting meaning can be left out. Return {"creates": [], "updates": [], "deletes": []} if nothing durable is new.`

export function consolidationPrompt(mission: string | undefined, facts: MemFact[], existing: MemObservation[], bank: MemoryBank): string {
  const name = (id: string): string => bank.entities.find((e) => e.id === id)?.name ?? id
  const factLines = facts.map((f) => `[${f.id}] ${f.text}${f.when || f.where ? ` (${[f.when, f.where].filter(Boolean).join(', ')})` : ''}${f.entities.length ? ` — about: ${f.entities.map(name).join(', ')}` : ''}`)
  const obs = existing.map((o) => ({ id: o.id, text: o.text, proof_count: o.proof, evidence: o.facts.slice(-4).map((id) => bank.facts.find((f) => f.id === id)?.text).filter(Boolean) }))
  return `MISSION\n${mission?.trim() || DEFAULT_MISSION}\n\nNEW FACTS\n${factLines.join('\n')}\n\nEXISTING OBSERVATIONS\n${JSON.stringify(obs, null, 1)}\n\nReturn JSON only.`
}

export interface Consolidation {
  creates: { text: string; facts: string[]; reason?: string }[]
  updates: { id: string; text: string; facts: string[]; reason?: string }[]
  deletes: { id: string; reason?: string }[]
}

export function readConsolidation(raw: unknown, factIds: Set<string>, obsIds: Set<string>): Consolidation | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [])
  const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => clean(x)).filter((x) => factIds.has(x)) : typeof v === 'string' ? v.split(/[\s,]+/).filter((x) => factIds.has(x)) : [])
  const creates = arr(o.creates ?? o.create ?? o.new)
    .map((c) => ({ text: clean(c.text ?? c.observation), facts: ids(c.source_fact_ids ?? c.facts ?? c.sources), reason: opt(c.reason) }))
    .filter((c) => c.text.length > 8)
  const seen = new Set<string>()
  const updates = arr(o.updates ?? o.update)
    .map((u) => ({ id: clean(u.observation_id ?? u.id), text: clean(u.text ?? u.observation), facts: ids(u.source_fact_ids ?? u.facts ?? u.sources), reason: opt(u.reason) }))
    .filter((u) => obsIds.has(u.id) && u.text.length > 8 && !seen.has(u.id) && seen.add(u.id))
  const deletes = arr(o.deletes ?? o.delete)
    .map((d) => ({ id: clean(d.observation_id ?? d.id), reason: opt(d.reason) }))
    .filter((d) => obsIds.has(d.id) && !seen.has(d.id))
  if (!creates.length && !updates.length && !deletes.length && !('creates' in o || 'updates' in o)) return null
  return { creates, updates, deletes }
}

/** The observations a batch of new facts may touch: those sharing their entities, then those their words find. */
export function consolidationCandidates(bank: MemoryBank, facts: MemFact[], max = 24): MemObservation[] {
  const ents = new Set(facts.flatMap((f) => f.entities))
  const scored = new Map<string, number>()
  for (const o of bank.observations) {
    const shared = o.entities.filter((e) => ents.has(e) && e !== PLAYER_ID).length + (o.entities.includes(PLAYER_ID) && ents.has(PLAYER_ID) ? 0.3 : 0)
    if (shared) scored.set(o.id, shared * 2)
  }
  const docs: Doc[] = bank.observations.map((o) => ({ kind: 'observation', id: o.id, text: o.text, turn: o.to, entities: o.entities, terms: terms(o.text) }))
  bm25(docs, terms(facts.map((f) => f.text).join(' ')))
    .slice(0, max)
    .forEach((x, i) => scored.set(x.id, (scored.get(x.id) ?? 0) + 1 / (1 + i * 0.3)))
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([id]) => bank.observations.find((o) => o.id === id)!)
}

/**
 * Apply a consolidation: new observations, updated ones (their text before goes into their history; their evidence
 * and proof count grow), superseded ones removed (never one the user wrote). The batch's facts stop being pending.
 */
export function applyConsolidation(bank: MemoryBank, c: Consolidation, batch: string[], now: number, newId: () => string): MemoryBank {
  const facts = new Map(bank.facts.map((f) => [f.id, f]))
  const span = (ids: string[], o?: MemObservation): { from: number; to: number; entities: string[] } => {
    const fs = ids.map((id) => facts.get(id)).filter((f): f is MemFact => !!f)
    const turns = fs.map((f) => f.turn)
    return { from: Math.min(o?.from ?? Infinity, ...turns), to: Math.max(o?.to ?? -1, ...turns), entities: [...new Set([...(o?.entities ?? []), ...fs.flatMap((f) => f.entities)])] }
  }
  const dropped = new Set(c.deletes.map((d) => d.id).filter((id) => !bank.observations.find((o) => o.id === id)?.byUser))
  const observations = bank.observations
    .filter((o) => !dropped.has(o.id))
    .map((o) => {
      const u = c.updates.find((x) => x.id === o.id)
      if (!u || o.byUser) return o
      const added = u.facts.filter((id) => !o.facts.includes(id))
      const s = span(added, o)
      const changed = normName(u.text) !== normName(o.text)
      return { ...o, text: u.text, facts: [...o.facts, ...added], proof: o.proof + added.length, history: changed ? [...o.history, { text: o.text, at: o.updatedAt, facts: o.facts, ...(u.reason ? { reason: u.reason } : {}) }].slice(-20) : o.history, ...s, updatedAt: now, ...(changed ? { vec: undefined } : {}) }
    })
  for (const cr of c.creates) {
    if (!cr.facts.length) continue
    if (observations.some((o) => normName(o.text) === normName(cr.text))) continue
    const s = span(cr.facts)
    if (!Number.isFinite(s.from)) continue
    observations.push({ id: newId(), text: cr.text, facts: cr.facts, proof: cr.facts.length, history: [], ...s, at: now, updatedAt: now })
  }
  const done = new Set(batch)
  return { ...bank, observations, pending: bank.pending.filter((id) => !done.has(id)), updatedAt: now }
}

// ─── Mental models ───────────────────────────────────────────────────────────

/** Models due for a rewrite: facts newer than what they last read — "where things stand" after every round, the others once enough is new. */
export function modelsDue(bank: MemoryBank): MemModel[] {
  const newest = bank.facts.reduce((n, f) => Math.max(n, f.at), 0)
  return bank.models.filter((m) => {
    if (m.byUser || newest <= m.seen) return false
    if (m.builtin === 'now' || !m.answer) return true
    const fresh = bank.facts.filter((f) => f.at > m.seen).length
    return fresh >= (m.builtin === 'world' ? 10 : 5)
  })
}

export const MODEL_SYSTEM =
  'You keep a standing answer to one question about an interactive story, from its memory. Answer only from the memory given — never invent, never continue the story. Plain, specific prose (names, places, objects); the present state, not a retelling. When a current answer exists, change only what the new knowledge changes and keep everything else word for word.'

export function modelPrompt(m: MemModel, bank: MemoryBank, brief: { player: string; title: string }, recalled: RecallItem[]): string {
  const who = playerLabel(brief.player)
  const fresh = bank.facts.filter((f) => f.at > m.seen).slice(-30)
  const lines = [
    brief.title && `Story: ${brief.title}`,
    `The player character: ${who}.`,
    `QUESTION: ${m.question}`,
    m.answer.trim() ? `CURRENT ANSWER (keep what still holds, word for word):\n${m.answer.trim()}` : 'There is no answer yet: write it.',
    recalled.length ? `WHAT THE MEMORY HOLDS ABOUT IT:\n${recalled.map(recallLine).join('\n')}` : '',
    fresh.length ? `NEW SINCE THE LAST ANSWER (oldest first):\n${fresh.map((f) => recallLine(f)).join('\n')}` : ''
  ].filter(Boolean)
  const size = m.builtin === 'now' ? '2–5 sentences' : m.builtin === 'goal' ? '1–3 sentences' : 'as long as it needs, a short paragraph or a line per person / thread'
  return `${lines.join('\n\n')}\n\nReturn JSON only: {"answer": "...", "changed": true}\nanswer: ${size}. changed: false when nothing new changes the current answer.`
}

export function readModel(raw: unknown): { answer: string; changed: boolean } | null {
  if (!raw || typeof raw !== 'object') return typeof raw === 'string' && raw.trim().length > 10 ? { answer: raw.trim(), changed: true } : null
  const o = raw as Record<string, unknown>
  const answer = typeof o.answer === 'string' ? o.answer.trim() : clean(o.text ?? o.content)
  const changed = o.changed === false || /^(false|no)$/i.test(clean(o.changed)) ? false : true
  if (!changed) return { answer, changed }
  return answer.length > 6 ? { answer, changed } : null
}

export function applyModel(bank: MemoryBank, id: string, answer: string | null, sources: string[], now: number): MemoryBank {
  const newest = bank.facts.reduce((n, f) => Math.max(n, f.at), 0)
  return {
    ...bank,
    models: bank.models.map((m) => {
      if (m.id !== id) return m
      if (answer === null || normName(answer) === normName(m.answer)) return { ...m, seen: newest, refreshedAt: now, stale: undefined }
      return { ...m, answer, sources, history: m.answer ? [...m.history, { answer: m.answer, at: m.refreshedAt }].slice(-20) : m.history, refreshedAt: now, seen: newest, stale: undefined }
    }),
    updatedAt: now
  }
}

// ─── Reflect ─────────────────────────────────────────────────────────────────

const DISPOSITION_WORDS: Record<keyof Disposition, [string, string, string]> = {
  skepticism: ['Take what the memory says at face value.', 'Weigh how well supported each thing is.', 'Doubt what only one passage supports and say so.'],
  literalism: ['Read between the lines: infer motives and what is meant.', 'Infer only what the memory clearly implies.', 'Say only what the memory states outright.'],
  empathy: ['Stick to what happened.', 'Mind how people feel about what happened.', 'Put how people feel and what they mean to each other first.']
}

export function dispositionLines(d: Disposition): string {
  const pick = (k: keyof Disposition): string => DISPOSITION_WORDS[k][d[k] <= 2 ? 0 : d[k] >= 4 ? 2 : 1]
  return [pick('skepticism'), pick('literalism'), pick('empathy')].join(' ')
}

export const REFLECT_SYSTEM =
  'You answer questions about an interactive story from its memory: its standing answers (mental models), its observations and its facts, most settled first. Give the best answer the memory supports — connect facts that bear on the question (who said what, what someone did, what it implies) and say how sure it is. Never invent; say the memory doesn\'t know only when nothing in it bears on the question. Plain prose, a few sentences. Cite the ids you used in brackets, like [f12] or [o3].'

export function reflectPrompt(question: string, bank: MemoryBank, recalled: RecallItem[], brief: { player: string; title: string }): string {
  const models = bank.models.filter((m) => m.answer.trim()).map((m) => `[${m.id}] ${modelTitle(m)}: ${m.answer.trim()}`)
  const lines = [
    brief.title && `Story: ${brief.title}`,
    `The player character: ${playerLabel(brief.player)}.`,
    `How to reason: ${dispositionLines(bank.disposition)}`,
    bank.mission?.trim() && `This memory's mission: ${bank.mission.trim()}`,
    models.length ? `MENTAL MODELS\n${models.join('\n')}` : '',
    recalled.length ? `MEMORIES (most relevant first)\n${recalled.map((r) => `[${r.id}] ${r.kind === 'observation' ? '(observation) ' : ''}${r.when ? `(${r.when}) ` : ''}${r.text}`).join('\n')}` : 'MEMORIES: (none found)',
    `QUESTION: ${question}`
  ].filter(Boolean)
  return `${lines.join('\n\n')}\n\nReturn JSON only: {"answer": "...", "cites": ["id", ...]}`
}

export function readReflect(raw: unknown, valid: Set<string>): { answer: string; cites: string[] } | null {
  if (typeof raw === 'string') return raw.trim() ? { answer: raw.trim(), cites: [...raw.matchAll(/\[([^\]\s]+)\]/g)].map((m) => m[1]).filter((id) => valid.has(id)) } : null
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const answer = typeof o.answer === 'string' ? o.answer.trim() : clean(o.text)
  if (!answer) return null
  const listed = Array.isArray(o.cites) ? o.cites.map((x) => clean(x).replace(/^\[|\]$/g, '')) : []
  const inline = [...answer.matchAll(/\[([^\]\s]+)\]/g)].map((m) => m[1])
  return { answer, cites: [...new Set([...listed, ...inline])].filter((id) => valid.has(id)) }
}

// ─── What a turn's context gets ──────────────────────────────────────────────

export interface MemoryContext {
  /** The narrator's sections (markdown headings), in order. */
  sections: { title: string; body: string }[]
  recalled: RecallItem[]
  tokens: number
}

/**
 * The memory for a turn, within `budget` tokens: the standing answers first (where things stand, the goal, the
 * people, open threads — the world only when there's room), then what recall finds for this moment, most relevant
 * first.
 */
export function memoryContext(bank: MemoryBank, q: Omit<RecallQuery, 'budget'>, budget: number): MemoryContext {
  const out: MemoryContext = { sections: [], recalled: [], tokens: 0 }
  if (budget <= 0) return out
  let left = budget
  const order: BuiltinModel[] = ['now', 'goal', 'people', 'threads', 'world']
  const models = [...bank.models].sort((a, b) => order.indexOf(a.builtin ?? 'world') - order.indexOf(b.builtin ?? 'world'))
  for (const m of models) {
    const body = m.answer.trim()
    // An answer that stood on passages since undone or rewritten waits for its rewrite.
    if (!body || (m.stale && !m.byUser)) continue
    const t = tokensOf(body) + 8
    // The standing answers get at most half; the world only when it fits easily.
    if (t > left * (m.builtin === 'world' ? 0.25 : 0.5)) continue
    out.sections.push({ title: modelTitle(m), body })
    left -= t
  }
  const recalled = recall(bank, { ...q, budget: left - 12 })
  if (recalled.length) {
    const factOf = new Map(bank.facts.map((f) => [f.id, f]))
    const obsOf = new Map(bank.observations.map((o) => [o.id, o]))
    const knowers = (it: RecallItem): Pick<MemFact, 'knownBy' | 'common'> | undefined => (it.kind === 'fact' ? factOf.get(it.id) : obsOf.get(it.id) ? observationKnowers(bank, obsOf.get(it.id)!) : undefined)
    const body = [...recalled].map((it) => recallLine(it) + knowledgeNote(bank, knowers(it), q.playerName)).join('\n')
    out.sections.push({ title: 'Remembered (most relevant first)', body })
    left -= tokensOf(body) + 8
  }
  out.recalled = recalled
  out.tokens = budget - left
  return out
}

// ─── From the old memory ─────────────────────────────────────────────────────

/** The story's memory before Hindsight (scenes, status, people, goal) as a bank: scenes → facts, the rest → models. */
export function fromOldMemory(
  old: { scenes: { title: string; when?: string; text: string; from: number; upTo: number; byUser?: boolean }[]; status?: { text: string }; relationships: { name: string; role: string; text: string }[]; goal?: { text: string } },
  actions: { id: string; text: string }[],
  id: string,
  opts: { playerName?: string; now: number; newId: () => string }
): MemoryBank {
  let bank = ensureModels(emptyBank(id, opts.now), opts.now)
  const facts: MemFact[] = []
  old.scenes.forEach((s, i) => {
    const a = actions[Math.min(Math.max(0, s.upTo), actions.length - 1)]
    const fid = opts.newId()
    facts.push({ id: fid, text: `${s.title ? `${s.title}: ` : ''}${s.text.trim()}`, ...(s.when ? { when: s.when } : {}), kind: 'event', type: 'world', entities: [], turn: s.upTo, actionId: a?.id ?? '', sig: a ? passageSig(a) : '', at: opts.now + i, ...(s.byUser ? { byUser: true } : {}) })
  })
  for (const r of old.relationships) {
    const res = resolveEntity(bank, r.name, 'person', opts)
    bank = res.bank
  }
  bank = { ...bank, facts: facts.map((f) => ({ ...f, entities: entitiesIn(bank, f.text, opts.playerName) })), pending: facts.map((f) => f.id), migrated: opts.now }
  // Every passage the old scenes covered counts as read (they are in those facts).
  const retained: Record<string, string> = {}
  for (const s of old.scenes) for (let i = Math.max(0, s.from); i <= Math.min(s.upTo, actions.length - 1); i++) retained[actions[i].id] = passageSig(actions[i])
  const people = old.relationships.map((r) => `${r.name}${r.role ? ` (${r.role})` : ''}: ${r.text.trim()}`).join('\n')
  const set = (b: BuiltinModel, answer: string | undefined): void => {
    if (!answer?.trim()) return
    bank = { ...bank, models: bank.models.map((m) => (m.builtin === b ? { ...m, answer: answer.trim(), refreshedAt: opts.now, seen: opts.now + facts.length } : m)) }
  }
  set('now', old.status?.text)
  set('goal', old.goal?.text)
  set('people', people)
  return { ...bank, retained }
}

// ─── Memory for pictures ─────────────────────────────────────────────────────
// What the bank knows that a picture or clip of a moment needs: how each person there looks and how they are NOW
// (clothes, what they carry, wounds, condition — states change, so the newest first), what the place looks like, the
// things in it, and what recall finds for the moment. The scene director is told it (`director.ts planShot`) and people
// without pictures get their looks from it (`looks.ts storyLook`).

/** Words that make a fact something a camera can see. */
const SEEN =
  /\b(?:hair(?:ed)?|eyes?|eyed|skin(?:ned)?|face|freckle[sd]?|beard(?:ed)?|mustache|moustache|stubble|scar(?:red|s)?|tattoo(?:ed|s)?|piercings?|braid(?:s|ed)?|bald|tall|short|slender|slim|stocky|muscular|petite|plump|wiry|lanky|wear(?:s|ing)?|wore|worn|dressed|clad|coat|cloak|dress|gown|armou?r|jacket|hood(?:ed)?|robes?|uniform|boots|glasses|apron|vest|suit|kimono|hat|cap|scarf|gloves?|necklace|ring|amulet|pendant|mask(?:ed)?|veil|crown|horns?|tail|ears|wings|fangs|claws?|years? old|aged|elderly|young|pale|tanned|wound(?:ed|s)?|injur(?:ed|y|ies)|bleed(?:s|ing)?|blood(?:y|ied)?|bandage[sd]?|limp(?:s|ing)?|bruise[sd]?|burn(?:ed|t|s)?|broken|missing|blind(?:ed)?|cast|sling|soaked|wet|muddy|torn|ripped|filthy|dirty|exhausted|pregnant|carr(?:y|ies|ying|ied)|hold(?:s|ing)?|held|wield(?:s|ing)?|armed|sword|blade|dagger|knife|bow|staff|wand|gun|pistol|rifle|shield|lantern|torch|bag|satchel|pack|key|book|letter|map|bottle|cup)\b/i

/** Words that describe how a place looks (light, state, build, weather). */
const PLACE_SEEN =
  /\b(?:dark|dim|bright|lit|candle(?:s|lit)?|lantern|torch(?:es|lit)?|fire(?:place)?|hearth|smok(?:e|y)|dust(?:y)?|cold|damp|wet|flooded|ruin(?:ed|s)?|burn(?:ed|t|ing)|collapsed|broken|crowded|empty|deserted|abandoned|stone|wood(?:en)?|marble|brick|iron|glass|tower|hall|room|cellar|attic|courtyard|garden|forest|river|lake|sea|shore|beach|mountain|cave|street|alley|market|tavern|inn|castle|temple|ship|deck|walls?|floor|ceiling|roof|window|door|gate|stairs?|bridge|banner|tapestr(?:y|ies)|rain(?:ing)?|snow(?:ing|y)?|fog(?:gy)?|mist|storm|night|dawn|dusk|sunset|moon(?:lit)?|neon|ornate|shabby|grand|cramped|vast|narrow|overgrown)\b/i

export interface PictureMemory {
  /** Per person in or around the moment: visible facts, the newest first. */
  people: { name: string; lines: string[] }[]
  /** How the place looks, from what the story has said about it. */
  place: string[]
  /** Things the moment names: what the story says about them. */
  things: { name: string; lines: string[] }[]
  /** What recall finds for the moment itself (context: who did what just before). */
  moment: string[]
}

const shorten = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, '')}…` : s)

/** Facts and observations about one entity, the newest first; `seen` keeps only what a picture can show. */
function aboutEntity(bank: MemoryBank, id: string, now: number, seen: RegExp, max: number): string[] {
  const facts = bank.facts
    .filter((f) => f.entities.includes(id) && f.turn <= now && seen.test(f.text))
    // Lasting states first (looks, clothes, wounds), then events that leave a mark; the newest of each first.
    .sort((a, b) => (a.kind === b.kind ? b.turn - a.turn : a.kind === 'state' ? -1 : 1))
    .map((f) => f.text)
  const obs = bank.observations.filter((o) => o.entities.includes(id) && seen.test(o.text)).sort((a, b) => b.to - a.to).map((o) => o.text)
  const out: string[] = []
  for (const t of [...obs.slice(0, 2), ...facts]) {
    const k = normName(t)
    if (out.some((x) => normName(x) === k || normName(x).includes(k) || k.includes(normName(x)))) continue
    out.push(shorten(t.replace(/\s+/g, ' ').trim(), 170))
    if (out.length >= max) break
  }
  return out
}

export function pictureMemory(
  bank: MemoryBank | undefined,
  q: { names: string[]; place?: string; text: string; now: number; vector?: ArrayLike<number>; playerName?: string }
): PictureMemory {
  const empty: PictureMemory = { people: [], place: [], things: [], moment: [] }
  if (!bank || !bank.facts.length) return empty
  const people: PictureMemory['people'] = []
  const seenIds = new Set<string>()
  for (const name of q.names) {
    const e = findEntity(bank, name, q.playerName)
    if (!e || seenIds.has(e.id)) continue
    seenIds.add(e.id)
    const lines = aboutEntity(bank, e.id, q.now, SEEN, 4)
    if (lines.length) people.push({ name: e.id === PLAYER_ID ? name : e.name, lines })
    if (people.length >= 6) break
  }
  const placeEntity = q.place ? findEntity(bank, q.place, q.playerName) : null
  const place = placeEntity ? aboutEntity(bank, placeEntity.id, q.now, PLACE_SEEN, 3) : []
  const things: PictureMemory['things'] = []
  for (const id of entitiesIn(bank, q.text, q.playerName)) {
    const e = bank.entities.find((x) => x.id === id)
    if (!e || e.kind !== 'thing' || seenIds.has(e.id)) continue
    seenIds.add(e.id)
    const lines = aboutEntity(bank, e.id, q.now, /./, 2)
    if (lines.length) things.push({ name: e.name, lines })
    if (things.length >= 3) break
  }
  const shown = new Set([...people.flatMap((p) => p.lines), ...place, ...things.flatMap((t) => t.lines)].map(normName))
  const moment = recall(bank, { text: q.text, vector: q.vector, now: q.now, budget: 260, playerName: q.playerName })
    .map((r) => shorten(r.text.replace(/\s+/g, ' ').trim(), 170))
    .filter((t) => !shown.has(normName(t)))
    .slice(0, 4)
  return { people, place, things, moment }
}

/** The director's section for it (empty when the bank knows nothing about this moment). */
export function pictureMemoryText(m: PictureMemory): string {
  const parts: string[] = []
  for (const p of m.people) parts.push(`${p.name}:\n${p.lines.map((l) => `  - ${l}`).join('\n')}`)
  if (m.place.length) parts.push(`The place:\n${m.place.map((l) => `  - ${l}`).join('\n')}`)
  for (const t of m.things) parts.push(`${t.name}:\n${t.lines.map((l) => `  - ${l}`).join('\n')}`)
  if (m.moment.length) parts.push(`Just before / around this moment:\n${m.moment.map((l) => `  - ${l}`).join('\n')}`)
  return parts.join('\n')
}

/** How much the bank holds (for the panel's header). */
export function bankStats(bank: MemoryBank): { facts: number; world: number; experience: number; entities: number; observations: number; models: number; pending: number } {
  return {
    facts: bank.facts.length,
    world: bank.facts.filter((f) => f.type === 'world').length,
    experience: bank.facts.filter((f) => f.type === 'experience').length,
    entities: bank.entities.length,
    observations: bank.observations.length,
    models: bank.models.filter((m) => m.answer.trim()).length,
    pending: bank.pending.length
  }
}
