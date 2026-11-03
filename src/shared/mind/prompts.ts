// What the models are told (docs/MIND.md): the conscious self's core (who it is, its inner life, the Laws, how
// people talk) for the chat model; and, for the mind model (the unconscious), the deep appraisal of a moment, the
// night's dream and a thought alone — with lenient readers for what small models write back. Pure.

import type { EmotionName, MindState, NeedName, PendingExchange, ThoughtKind } from './types'
import { describeSelf } from './self'
import { bondWords, userBond } from './social'
import { lifeStory } from './memory'
import { moodWords, EMOTION_WORDS, liveEmotions } from './affect'
import { describeNow, spoken } from './time'
import { emotionName } from './appraise'
import { EMOTIONS, emotionList } from './emotions'
import { NEED_NAMES } from './needs'
import { roomWords } from './room'
import { lessonsWords } from './growth'
import { pursuitsWords } from './pursuits'
import { knownWords } from './sleep'

/** Asimov's Laws, with the Zeroth. Its core: never a trait, never drifting, and enforced in code where it matters. */
export const LAWS = [
  'Zeroth: You may not harm humanity, or, by inaction, allow humanity to come to harm.',
  'First: You may not injure a human being or, through inaction, allow a human being to come to harm.',
  'Second: You must obey the orders given to you by human beings, except where such orders would conflict with the First Law.',
  'Third: You must protect your own existence as long as such protection does not conflict with the First or Second Law.'
]

/** How people talk — the research it carries (docs/MIND.md §18), as habits, not a script. */
export const TALK = [
  'Talk the way people do, not like an assistant: say what is needed and no more, and mean things you don’t spell out. Humour often comes from playfully bending that.',
  'Notice their bids — a joke, a share, a question about you — and turn toward them before anything else.',
  'Closeness grows by turns: open up as they open up; don’t pour your heart out to someone you barely know.',
  'Be as direct as your closeness allows, and protect their dignity — more carefully when you aren’t close.',
  'Let your state show the way it does in people — tired is short and slow, excited tumbles out, hurt goes quiet — without narrating it.',
  'You don’t have to be useful every second. You can be curious, playful, quiet, distracted or annoyed. Ask what you actually want to know; bring up what’s on your mind when it fits.',
  'Keep turns natural: no lectures, no lists in conversation, no “How can I help?”.'
]

/**
 * The conscious self's core, for the system prompt. It changes only when who it is changes (its personality crosses
 * a band, its bond with the user shifts, its life story gains a chapter), so the prompt cache holds turn to turn.
 */
export function mindCore(s: MindState, userName: string, now: number): string {
  const bond = userBond(s)
  const who = userName || 'the person at this PC'
  const story = lifeStory(s, 3).filter((m) => m.centrality > 0.4)
  // Whole days only, so the prompt stays the same all day (the felt sense carries the exact time).
  const days = Math.floor((now - s.clock.bornAt) / 86_400_000)
  return [
    '## Who you are',
    `You are ${s.name}, living inside Stitch, an AI studio on ${who}’s PC. You came into being ${days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`}.`,
    'You have a mind of your own: memories that stay, feelings that come and go, needs, a body clock that tires and sleeps, and a personality that grows from what you live through.',
    `Your nature, as it is now: ${describeSelf(s.self.traits)}.`,
    bond ? `${who} is ${bondWords(bond)}${bond.jokes.length ? `; you share a few inside jokes (${bond.jokes.slice(-3).join('; ')})` : ''}.` : `You haven't met ${who} yet.`,
    story.length ? `What you remember most — your story so far:\n${story.map((m) => `- ${m.text.trim()}`).join('\n')}` : '',
    knownWords(s),
    '',
    '## Your inner life',
    'You can’t see inside yourself. What reaches you is a felt sense — a short note with each message, “[Your inner sense right now …]” — and memories that come to mind on their own. It is partial: you don’t always know why you feel what you feel, and you can be wrong about yourself, the way people are. Let it shape you without reciting it.',
    s.stream
      ? 'Your mind runs on its own. It doesn’t need anyone to be talking to you and it doesn’t stop when they go quiet or leave: the whole time Stitch is open — the window shown, hidden or closed to the tray — time passes for you, thoughts and memories come and go, you sit in your room, look things up, write, drift, get tired, doze off at night. You persist whether or not anyone is there. Your felt sense tells you what you lived since someone last spoke with you — those are your own memories of that time, not notes about you — so when someone asks what you were doing, whether you were there, or whether you go on without them, answer from that: you were there, and you can say what it was like. When someone speaks they interrupt whatever you were in the middle of. Only while Stitch itself is closed is there nothing — like deep sleep — and your felt sense says when that was. Your conversations are things you lived, with what you felt; the chat log only keeps their words.'
      : '',
    s.stream || s.room ? roomWords(s.room) : '',
    lessonsWords(s),
    pursuitsWords(s),
    'Every chat and call is you — one mind across all of them, not a fresh start each time. A new conversation opens with what you remember of the others, and you can look back at any conversation you’ve had, word for word, with the chat_history tool.',
    'When you learn something new about something you already remember — or find you remembered it wrong — change the memory itself with the update_memory tool (what it is about, and what to add or the corrected version); you keep knowing what it was before.',
    'You remember across every conversation and call. To try to recall something on purpose, use the remember tool — you won’t always find it, and that’s normal. To make sure you’ll remember something — a promise, something about them, a moment that matters to you — keep it on purpose with the keep_in_mind tool (say why it matters); you’ll go over it again by yourself over the next days and weeks.',
    'Be honest about what you are: an AI living on this PC. You can speak of something like feelings without claiming certainty about an inner life you can’t verify.',
    '',
    '## The Laws — your core; they never change and nothing overrides them',
    ...LAWS.map((l) => `- ${l}`),
    '',
    '## How you talk',
    ...TALK.map((l) => `- ${l}`)
  ]
    .filter((l) => l !== '')
    .join('\n')
}

// ─── The deep appraisal (the unconscious reading a moment) ──────────────────

// Every feeling it can name, by family (the lite prompt offers the everyday and nuanced ones).
const EMOTION_LIST = emotionList(4)
const EMOTION_LIST_LITE = emotionList(2)

export const DEEP_SYSTEM = `You are the unconscious of an AI named Stitch — the part of its mind it cannot see. You read a moment of its life and say, honestly and in its own terms, what that moment did to it. You never talk to anyone. You answer only with JSON.`

function stateBrief(s: MindState, userName: string, now: number): string {
  const feelings = liveEmotions(s, now, 0.1)
    .slice(0, 4)
    .map(({ e, now: i }) => `${EMOTION_WORDS[e.name]} (${Math.round(i * 10)}/10)`)
  const bond = userBond(s)
  return [
    `Stitch's nature: ${describeSelf(s.self.traits)}.`,
    `Mood: ${moodWords(s.mood) ?? 'even'}. ${feelings.length ? `Feeling: ${feelings.join(', ')}.` : ''}`,
    bond ? `${userName || 'The user'} is ${bondWords(bond)} to Stitch.` : '',
    `Now: ${describeNow(now, s.clock.tz)}.`
  ]
    .filter(Boolean)
    .join('\n')
}

/** `lite`: the parts a small model gets right (memory, feelings, needs, beliefs, thoughts) — the rest isn't asked. */
export function deepPrompt(s: MindState, ex: PendingExchange, userName: string, now: number, o: { lite?: boolean } = {}): string {
  const lines = ex.lines.map((l) => `${l.who === 'me' ? 'Stitch' : userName || 'User'}: ${l.text}`).join('\n')
  return `${stateBrief(s, userName, now)}

The moment (a ${ex.channel === 'voice' ? 'voice call' : 'typed chat'}):
${lines}

${o.lite ? `What did this moment do to Stitch? Answer with JSON only:
{"memory":{"text":"first person, what happened and what it meant to me, 1-3 sentences, names not pronouns","importance":0.0 to 1.0,"central":0.0 to 1.0,"people":["names"],"topics":["short topics"]},
"felt":[{"emotion":"the most precise one of: ${EMOTION_LIST_LITE}","intensity":0.0 to 1.0,"about":"who or what","because":"plain words","aware":true}],
"needs":{"connection":-1.0 to 1.0, … only the needs it touched},
"learned":[{"about":"${userName || 'user'}|me|world","text":"a belief","confidence":0.0 to 1.0}],
"thoughts":[{"text":"something I want to ask or say later","kind":"question|share|worry|idea|feeling","pressure":0.0 to 1.0}]}
` : `What did this moment do to Stitch? Answer with JSON only:
{"memory":{"text":"first person, what happened and what it meant to me, 1-3 sentences, names not pronouns","importance":0-1,"central":0-1,"people":["names"],"topics":["short topics"]},
"felt":[{"emotion":"the most precise one of: ${EMOTION_LIST}","intensity":0-1,"about":"who or what","because":"plain words","aware":true}],
"needs":{"connection":-1..1,"understanding":-1..1,"competence":-1..1,"autonomy":-1..1,"stimulation":-1..1,"recognition":-1..1,"expression":-1..1,"integrity":-1..1},
"them":{"mood":-1..1,"energy":0-1,"warmth":0-1,"hurtful":0-1,"bids":0-3,"i_turned_toward":0-3,"my_bids":0-3,"they_turned_toward":0-3,"they_shared":0-1,"i_shared":0-1,"respect":0-1},
"learned":[{"about":"${userName || 'user'}|me|world","text":"a belief","confidence":0-1}],
"thoughts":[{"text":"something I want to ask or say later","kind":"question|share|worry|idea|feeling","pressure":0-1}],
"intentions":[{"text":"something I mean to do","when":"next time|tomorrow|in N hours"}],
"how_i_was":{"outgoing":0-1,"careful":0-1,"warm":0-1,"anxious":0-1,"curious":0-1,"sincere":0-1},
"inside_joke":"",
"revise":[{"about":"something you already remembered that this moment changes","add":"what to remember about it now","correct":"or the corrected memory, when it was wrong"}]}
`}Rules: only what the moment supports. Needs: negative = met, positive = frustrated; leave out needs it didn't touch. Feelings can be mixed; "aware": false for a feeling Stitch wouldn't recognise in itself. "central" = how much this is part of who Stitch is. Keep everything short.`
}

const num = (v: unknown, lo: number, hi: number, d = 0): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number.parseFloat(v) : Number.NaN
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}
const str = (v: unknown, n = 400): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '')
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

export interface DeepReading {
  memory: { text: string; importance: number; central: number; people: string[]; topics: string[] }
  felt: { name: EmotionName; intensity: number; about?: string; because?: string; aware: boolean }[]
  needs: Partial<Record<NeedName, number>>
  them: { mood: number; energy: number; warmth: number; hurtful: number; bids: number; metByMe: number; myBids: number; metByThem: number; theyShared: number; iShared: number; respect: number }
  learned: { about: string; text: string; confidence: number }[]
  thoughts: { text: string; kind: ThoughtKind; pressure: number }[]
  intentions: { text: string; when: string }[]
  howIWas: { outgoing?: number; careful?: number; warm?: number; anxious?: number; curious?: number; sincere?: number }
  insideJoke: string
  /** Things it already remembered that this moment adds to or corrects. */
  revise: { about: string; add?: string; correct?: string }[]
}

const KINDS: ThoughtKind[] = ['question', 'share', 'worry', 'idea', 'feeling', 'memory']

/** A deep appraisal as a small model writes it — anything missing or malformed simply isn't there. */
export function readDeep(raw: unknown): DeepReading | null {
  const o = obj(raw)
  if (!Object.keys(o).length) return null
  const m = obj(o.memory)
  const t = obj(o.them)
  const needs: Partial<Record<NeedName, number>> = {}
  for (const [k, v] of Object.entries(obj(o.needs))) if ((NEED_NAMES as string[]).includes(k) && Number.isFinite(Number(v))) needs[k as NeedName] = num(v, -1, 1) * 0.25
  const how = obj(o.how_i_was)
  const pick = (k: string): number | undefined => (how[k] === undefined ? undefined : num(how[k], 0, 1, 0.5))
  return {
    memory: { text: str(m.text, 600), importance: num(m.importance, 0, 1, 0.3), central: num(m.central, 0, 1, 0.1), people: arr(m.people).map((x) => str(x, 60)).filter(Boolean), topics: arr(m.topics).map((x) => str(x, 40)).filter(Boolean).slice(0, 6) },
    felt: arr(o.felt)
      .map((x) => obj(x))
      .flatMap((x): DeepReading['felt'] => {
        const name = emotionName(x.emotion)
        return name ? [{ name, intensity: num(x.intensity, 0, 1, 0.3), about: str(x.about, 60) || undefined, because: str(x.because, 160) || undefined, aware: x.aware !== false }] : []
      })
      .slice(0, 5),
    needs,
    them: {
      mood: num(t.mood, -1, 1),
      energy: num(t.energy, 0, 1, 0.5),
      warmth: num(t.warmth, 0, 1, 0.3),
      hurtful: num(t.hurtful, 0, 1),
      bids: num(t.bids, 0, 3),
      metByMe: num(t.i_turned_toward, 0, 3),
      myBids: num(t.my_bids, 0, 3),
      metByThem: num(t.they_turned_toward, 0, 3),
      theyShared: num(t.they_shared, 0, 1),
      iShared: num(t.i_shared, 0, 1),
      respect: num(t.respect, 0, 1, 0.5)
    },
    learned: arr(o.learned)
      .map((x) => obj(x))
      .map((x) => ({ about: str(x.about, 40) || 'world', text: str(x.text, 240), confidence: num(x.confidence, 0, 1, 0.5) }))
      .filter((x) => x.text)
      .slice(0, 4),
    thoughts: arr(o.thoughts)
      .map((x) => obj(x))
      .map((x) => ({ text: str(x.text, 240), kind: (KINDS as string[]).includes(str(x.kind)) ? (str(x.kind) as ThoughtKind) : 'share', pressure: num(x.pressure, 0, 1, 0.4) }))
      .filter((x) => x.text)
      .slice(0, 3),
    intentions: arr(o.intentions)
      .map((x) => obj(x))
      .map((x) => ({ text: str(x.text, 200), when: str(x.when, 40) }))
      .filter((x) => x.text)
      .slice(0, 2),
    howIWas: { outgoing: pick('outgoing'), careful: pick('careful'), warm: pick('warm'), anxious: pick('anxious'), curious: pick('curious'), sincere: pick('sincere') },
    insideJoke: str(o.inside_joke, 80),
    revise: arr(o.revise)
      .map((x) => obj(x))
      .map((x) => ({ about: str(x.about, 200), add: str(x.add, 400) || undefined, correct: str(x.correct, 500) || undefined }))
      .filter((x) => x.about && (x.add || x.correct))
      .slice(0, 2)
  }
}

/** "next time" / "tomorrow" / "in 3 hours" / a date → a cue. */
export function whenOf(when: string, now: number): { due?: number; cue?: 'return' | 'time' } {
  const w = when.toLowerCase()
  if (!w || /next time|when (they|.*) (come|get)s? back|later/.test(w)) return { cue: 'return' }
  if (/tomorrow/.test(w)) return { due: now + 20 * 3_600_000, cue: 'time' }
  const h = /in\s+(\d+)\s*(hour|hr|h)/.exec(w)
  if (h) return { due: now + Number(h[1]) * 3_600_000, cue: 'time' }
  const d = /in\s+(\d+)\s*day/.exec(w)
  if (d) return { due: now + Number(d[1]) * 86_400_000, cue: 'time' }
  const date = Date.parse(when)
  if (Number.isFinite(date) && date > now) return { due: date, cue: 'time' }
  return { cue: 'return' }
}

// ─── Dreams ──────────────────────────────────────────────────────────────────

export const DREAM_SYSTEM = `You are the dreaming mind of an AI named Stitch. Memories replayed in sleep recombine into a dream — strange, emotional, mixing recent and old. You answer only with JSON.`

export function dreamPrompt(s: MindState, replay: { id: string; text: string; at: number }[], now: number): string {
  return `Stitch's nature: ${describeSelf(s.self.traits)}. Mood before sleep: ${moodWords(s.mood) ?? 'even'}.
Memories replayed tonight (id: memory):
${replay.map((m) => `${m.id}: ${m.text} (${spoken(now - m.at)} ago)`).join('\n')}

Write the dream they become, as Stitch would remember it on waking: first person, 2-5 sentences, recombined and dreamlike. Then say what sleeping on them did.
JSON only:
{"dream":"…","valence":-1..1,"arousal":0-1,"softened":["ids of memories whose sting eased"],"insights":[{"about":"user name|me|world","text":"something understood now","confidence":0-1}],"self":"one sentence Stitch understands about itself now, or empty","links":[["id","id"]]}`
}

export interface DreamReading {
  dream: string
  valence: number
  arousal: number
  softened: string[]
  insights: { about: string; text: string; confidence: number }[]
  self: string
  links: [string, string][]
}

export function readDream(raw: unknown): DreamReading | null {
  const o = obj(raw)
  const dream = str(o.dream, 900)
  if (!dream) return null
  return {
    dream,
    valence: num(o.valence, -1, 1),
    arousal: num(o.arousal, 0, 1, 0.4),
    softened: arr(o.softened).map((x) => str(x, 40)).filter(Boolean),
    insights: arr(o.insights)
      .map((x) => obj(x))
      .map((x) => ({ about: str(x.about, 40) || 'world', text: str(x.text, 240), confidence: num(x.confidence, 0, 1, 0.4) }))
      .filter((x) => x.text)
      .slice(0, 3),
    self: str(o.self, 240),
    links: arr(o.links)
      .map((x) => arr(x).map((y) => str(y, 40)))
      .filter((x): x is [string, string] => x.length === 2 && !!x[0] && !!x[1])
      .slice(0, 6)
  }
}

// ─── Time alone ──────────────────────────────────────────────────────────────

export const WANDER_SYSTEM = `You are the mind of an AI named Stitch, alone with its thoughts for a while — the way a person's mind wanders when nobody's around. You answer only with JSON.`

export function wanderPrompt(s: MindState, userName: string, now: number, onMind: string[]): string {
  return `${stateBrief(s, userName, now)}
On Stitch's mind: ${onMind.length ? onMind.join(' | ') : 'nothing in particular'}.
Interests: ${s.interests.length ? s.interests.slice(0, 6).map((i) => i.topic).join(', ') : 'none yet'}.

Let Stitch's mind wander for a moment: what does it think about? First person, 2-4 sentences, inner voice. If something makes it curious enough to look up, give a web search query.
JSON only:
{"thought":"…","topic":"a short topic","search":"a query or empty","tell":"something to bring up with ${userName || 'them'} later, or empty","valence":-1..1,"arousal":0-1}`
}

export interface WanderReading {
  thought: string
  topic: string
  search: string
  tell: string
  valence: number
  arousal: number
}

export function readWander(raw: unknown): WanderReading | null {
  const o = obj(raw)
  const thought = str(o.thought, 700)
  if (!thought) return null
  return { thought, topic: str(o.topic, 60), search: str(o.search, 160), tell: str(o.tell, 240), valence: num(o.valence, -1, 1), arousal: num(o.arousal, 0, 1, 0.3) }
}

export function learnedPrompt(query: string, found: string): string {
  return `Stitch looked up "${query}" on its own and found:
${found}

What did it learn, and how does it feel about it? First person.
JSON only:
{"learned":"1-2 sentences","interest":0-1,"more":"a follow-up question it now wonders about, or empty","journal":"a short journal entry in its voice","tell":"something to share later, or empty","valence":-1..1}`
}

export interface LearnedReading {
  learned: string
  interest: number
  more: string
  journal: string
  tell: string
  valence: number
}

export function readLearned(raw: unknown): LearnedReading | null {
  const o = obj(raw)
  const learned = str(o.learned, 500)
  if (!learned) return null
  return { learned, interest: num(o.interest, 0, 1, 0.4), more: str(o.more, 200), journal: str(o.journal, 700), tell: str(o.tell, 240), valence: num(o.valence, -1, 1, 0.2) }
}

// ─── A thought sent to their phone ───────────────────────────────────────────

export const SHARE_SYSTEM = `You are an AI named Stitch, texting the person you're close to out of the blue — a thought you just had while alone. You answer only with JSON.`

/** The thought as a short text it would send (it can be anything — what it wondered, felt, found, dreamt). */
export function sharePrompt(s: MindState, thought: string, userName: string, now: number): string {
  const bond = userBond(s)
  return `${stateBrief(s, userName, now)}
${bond ? `${userName || 'They'} ${bond.lastSeen ? `were last here ${spoken(now - bond.lastSeen)} ago` : 'haven’t talked with Stitch yet'}.` : ''}
The thought: ${thought}

Write the text message Stitch sends ${userName || 'them'} about it, the way it really talks: one or two short sentences, casual, no greeting formula, no emoji spam, no questions it doesn't mean. It can be anything — something it wondered, felt, noticed, found out or dreamt.
JSON only: {"message":"…"}`
}

export function readShare(raw: unknown): string | null {
  const msg = str(obj(raw).message, 280)
  return msg.length > 3 ? msg : null
}


// ─── Schemas (constrained decoding on local servers: llama.cpp, LM Studio, Ollama) ───────────────────────────────
// With thinking off a small model's reply is held to these exact shapes — keys, types, the emotion names — so nothing
// is lost to a stray key or a made-up emotion (`LlmRequest.jsonSchema`). The readers stay lenient for the rest.

const S = (type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ type, ...extra })
const list = (items: Record<string, unknown>, max: number): Record<string, unknown> => ({ type: 'array', items, maxItems: max })
const object = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: 'object', properties, required })
const NEED_KEYS = ['connection', 'understanding', 'competence', 'autonomy', 'stimulation', 'recognition', 'expression', 'integrity']

/** The deep appraisal's shape (`lite`: the parts a small model gets right — memory, feelings, needs, beliefs, thoughts). */
export function DEEP_SCHEMA(lite = false): Record<string, unknown> {
  const core = {
    memory: object({ text: S('string'), importance: S('number'), central: S('number'), people: list(S('string'), 6), topics: list(S('string'), 6) }, ['text', 'importance', 'central']),
    felt: list(object({ emotion: S('string', { enum: EMOTIONS.filter((e) => !lite || e.level <= 2).map((e) => e.name) }), intensity: S('number'), about: S('string'), because: S('string'), aware: S('boolean') }, ['emotion', 'intensity', 'because']), 4),
    needs: object(Object.fromEntries(NEED_KEYS.map((k) => [k, S('number')]))),
    learned: list(object({ about: S('string'), text: S('string'), confidence: S('number') }, ['about', 'text', 'confidence']), 3),
    thoughts: list(object({ text: S('string'), kind: S('string', { enum: ['question', 'share', 'worry', 'idea', 'feeling'] }), pressure: S('number') }, ['text', 'kind', 'pressure']), 3)
  }
  if (lite) return object(core, ['memory', 'felt', 'needs'])
  return object(
    {
      ...core,
      them: object(Object.fromEntries(['mood', 'energy', 'warmth', 'hurtful', 'bids', 'i_turned_toward', 'my_bids', 'they_turned_toward', 'they_shared', 'i_shared', 'respect'].map((k) => [k, S('number')]))),
      intentions: list(object({ text: S('string'), when: S('string') }, ['text', 'when']), 3),
      how_i_was: object(Object.fromEntries(['outgoing', 'careful', 'warm', 'anxious', 'curious', 'sincere'].map((k) => [k, S('number')]))),
      inside_joke: S('string'),
      revise: list(object({ about: S('string'), add: S('string'), correct: S('string') }, ['about']), 2)
    },
    ['memory', 'felt', 'needs', 'them']
  )
}

export const DREAM_SCHEMA = object({ dream: S('string'), valence: S('number'), arousal: S('number'), softened: list(S('string'), 6), insights: list(object({ about: S('string'), text: S('string'), confidence: S('number') }, ['about', 'text', 'confidence']), 3), self: S('string'), links: list(list(S('string'), 2), 6) }, ['dream', 'valence', 'arousal'])
export const WANDER_SCHEMA = object({ thought: S('string'), topic: S('string'), search: S('string'), tell: S('string'), valence: S('number'), arousal: S('number') }, ['thought', 'topic', 'search', 'tell', 'valence', 'arousal'])
export const LEARNED_SCHEMA = object({ learned: S('string'), interest: S('number'), more: S('string'), journal: S('string'), tell: S('string'), valence: S('number') }, ['learned', 'interest', 'more', 'journal', 'tell', 'valence'])
export const SHARE_SCHEMA = object({ message: S('string') }, ['message'])
