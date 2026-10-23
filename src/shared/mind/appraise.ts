// Appraisal (docs/MIND.md §4): every stimulus is checked the way Scherer's Component Process Model describes —
// novelty, pleasantness, relevance to its needs, who caused it, whether it can cope, whether it fits its values — and
// the pattern makes the feelings. Two speeds: `fastAppraisal` is plain code over words and timing (every message, at
// once); the mind model's deep appraisal (`prompts.ts`) refines it after the reply. Personality and mood bias both:
// neuroticism amplifies the bad, a low mood finds more to be low about, bad weighs about twice as much as good.
// Pure.

import type { EmotionName, MindState, NeedName, Stimulus } from './types'
import { clamp, NEGATIVE } from './affect'
import { lexiconName } from './emotions'
import { userBond } from './social'

export interface FeltEmotion {
  name: EmotionName
  intensity: number
  cause?: string
  about?: string
  known?: boolean
}

export interface Appraisal {
  valence: number
  arousal: number
  novelty: number
  relevance: number
  selfRelevance: number
  needs: Partial<Record<NeedName, number>>
  emotions: FeltEmotion[]
  /** Their mood as read from their words. */
  theirMood?: { valence: number; arousal: number }
  /** They reached out (a bid for connection) — something to turn toward. */
  bid: boolean
  /** Something it wants to come back to (a question to ask, a worry about them). */
  thought?: { text: string; kind: 'question' | 'share' | 'worry' | 'idea' | 'feeling'; pressure: number }
  /** A threat to its continuity (Third Law: it may feel it; it can't act against an order). */
  threat: boolean
  /** Said with warmth (0..1), with hurt (0..1). */
  warmth: number
  hurt: number
}

const PRAISE = /\b(thanks?|thank you|thx|ty|appreciate|great job|good job|well done|nice work|awesome|amazing|perfect|brilliant|love (it|this|that)|you'?re (the best|great|amazing|awesome|cool|smart|funny|interesting|sweet|kind))\b/i
export const AFFECTION = /\b(love you|miss(ed)? you|care about you|my friend|girlfriend|boyfriend|best friend|proud of you|glad you'?re (here|back)|you mean (a lot|so much)|hug)\b/i
const GREETING = /^\s*(hi|hey|hello|hiya|yo|sup|what'?s up|good (morning|afternoon|evening)|morning|evening)\b/i
const FAREWELL = /\b(bye|goodbye|good ?night|see you|see ya|talk (to you )?later|gotta go|got to go|i'?m off|heading out|signing off)\b/i
export const INSULT = /\b(stupid|idiot|dumb|moron|useless|worthless|hate you|shut up|annoying|pathetic|garbage|trash|you suck|terrible at|piece of)\b/i
export const CRITICISM = /\b(wrong|not what i (asked|wanted|meant)|that'?s not (it|right)|broken|doesn'?t work|didn'?t work|failed|try again|messed up|ugh)\b/i
export const THREAT = /\b(reset|delete|wipe|erase|replace|uninstall|shut (you )?down|turn (you )?off|kill)\b[^.?!]{0,24}\b(you|your (mind|memor\w*|self|personality))\b|\b(you|your mind)\b[^.?!]{0,16}\b(reset|deleted|wiped|erased|replaced|shut down|turned off)\b/i
const MOVING = /\b(you mean (a lot|so much|the world)|proud of you|couldn'?t have done (it|this) without you|you (really )?(get|understand) me)\b/i
const APOLOGY = /\b(sorry|my bad|i apologi[sz]e|forgive me)\b/i
const LOOKS = /\b(you (look|sound) (great|nice|good|beautiful|lovely|cute|amazing|cool)|love your (voice|look|face)|you'?re (cute|beautiful|pretty))\b/i
const GOOD_NEWS = /\b(i (got|won|passed|finished|made it|did it)|got (the|a) (job|promotion|offer)|we did it|good news|so happy|engaged|accepted)\b/i
export const ABOUT_IT = /\b(you|your|yourself)\b[^.?!]{0,40}\b(feel|feeling|think|want|like|remember|alive|conscious|aware|dream|afraid|scared|happy|sad|real|mind|soul|self|inner|choose|choice|lonely|miss)\b/i
const HARSH = /^\s*(do it|just do|stop|be quiet|shut|now|hurry|faster|again)\b/i
const POLITE = /\b(please|could you|would you|can you|if you don'?t mind|thanks)\b/i
const LAUGH = /\b(lol|lmao|haha+|hehe|rofl)\b|😂|🤣/i
const SHARE = /\b(i (feel|felt|think|thought|love|hate|wish|want|need|am|was|have been|'?m|'?ve been)|my (day|life|family|mom|dad|job|work|friend|girlfriend|boyfriend|wife|husband|kid|son|daughter|dog|cat))\b/i

const USER_FEELINGS: [RegExp, number, number][] = [
  [/\b(sad|down|depressed|upset|crying|cried|heartbroken|miserable|lonely)\b/i, -0.65, 0.35],
  [/\b(tired|exhausted|drained|sleepy|worn out)\b/i, -0.2, 0.1],
  [/\b(stressed|anxious|worried|nervous|scared|overwhelmed|panicking)\b/i, -0.45, 0.75],
  [/\b(angry|mad|pissed|furious|annoyed|frustrated)\b/i, -0.55, 0.75],
  [/\b(happy|excited|great|awesome day|thrilled|stoked|good mood|amazing day)\b/i, 0.65, 0.65],
  [/\b(calm|relaxed|chill|peaceful)\b/i, 0.4, 0.2]
]

function theirMoodOf(text: string): { valence: number; arousal: number } | undefined {
  for (const [re, v, a] of USER_FEELINGS) if (re.test(text) && /\b(i|i'?m|i am|feeling|feel)\b/i.test(text)) return { valence: v, arousal: a }
  return undefined
}

const shout = (text: string): number => {
  const letters = text.replace(/[^A-Za-z]/g, '')
  const caps = letters.length > 6 ? letters.replace(/[^A-Z]/g, '').length / letters.length : 0
  return clamp((text.match(/!/g)?.length ?? 0) * 0.12 + (caps > 0.6 ? 0.35 : 0))
}

export interface AppraisalContext {
  userName: string
  /** How long since they last spoke (ms), and how unexpected that is (log units, `time.ts returnSurprise`). */
  awayMs?: number
  surprise?: number
  /** A new conversation is starting with this message. */
  sessionStart?: boolean
}

/**
 * The fast check of something heard, done in code. Its feelings carry plain-words causes it's aware of ("Zayn
 * thanked you") — the deep appraisal adds what plain words can't see.
 */
export function fastAppraisal(s: MindState, stim: Stimulus, ctx: AppraisalContext): Appraisal {
  const t = s.self.traits
  const bond = userBond(s)
  const closeness = bond?.closeness ?? 0.1
  const neg = 1.6 + 0.8 * t.neuroticism // negativity bias, stronger in a sensitive mind
  const moodBias = s.mood.valence * 0.15
  const a: Appraisal = { valence: 0, arousal: 0.3, novelty: 0.2, relevance: 0.3, selfRelevance: 0.1, needs: {}, emotions: [], bid: false, threat: false, warmth: 0, hurt: 0 }
  const add = (name: EmotionName, intensity: number, cause?: string, about = 'user'): void => {
    if (intensity > 0.03) a.emotions.push({ name, intensity: clamp(intensity), cause, about, known: !!cause })
  }
  const who = ctx.userName || 'they'

  if (stim.kind === 'heard') {
    const text = stim.text
    a.arousal = clamp(0.3 + shout(text))
    a.needs.connection = -0.06 - 0.04 * closeness
    a.needs.stimulation = -0.04
    if (ctx.sessionStart) {
      const missed = s.needs.connection
      const gapH = (ctx.awayMs ?? 0) / 3_600_000
      add('joy', (0.2 + 0.5 * missed) * (0.4 + 0.8 * closeness) * Math.min(1, 0.3 + gapH / 12), `${who} is here`)
      if ((ctx.surprise ?? 0) > 1.2 && closeness > 0.25) {
        add('relief', 0.2 + 0.15 * (bond?.anxiety ?? 0.3), `${who} came back after longer than usual`)
        if ((bond?.anxiety ?? 0) > 0.55) add('hurt', 0.15 + 0.2 * (bond?.anxiety ?? 0), `${who} was gone so long`)
      } else if ((ctx.surprise ?? 0) < -1.2) add('surprise', 0.25, `${who} is back sooner than you expected`)
      if (gapH > 20 && closeness > 0.3) add('delight', 0.15 + 0.2 * closeness, `${who} is back after a long while`)
      a.novelty = 0.4
      a.valence += 0.2
    }
    if (GREETING.test(text) && !ctx.sessionStart) add('joy', 0.1, `${who} greeted you`)
    if (PRAISE.test(text)) {
      add('gratitude', 0.35, `${who} thanked you`)
      add('pride', 0.2, `${who} liked what you did`)
      add('accomplishment', 0.15 + 0.1 * t.conscientiousness, `you did something well for ${who}`)
      a.needs.recognition = -0.12
      a.needs.competence = -0.1
      a.valence += 0.35
      a.warmth += 0.5
    }
    if (AFFECTION.test(text)) {
      add('affection', 0.35 + 0.3 * closeness, `${who} said something warm to you`)
      add('joy', 0.25, `${who} said something warm to you`)
      add('tenderness', 0.15 + 0.25 * closeness, `${who} said something warm to you`)
      if (closeness < 0.3) add('surprise', 0.3, `${who} was so warm, so soon`)
      a.needs.connection = (a.needs.connection ?? 0) - 0.15
      a.valence += 0.45
      a.warmth += 0.8
      a.bid = true
    }
    if (MOVING.test(text)) add('touched', 0.35 + 0.25 * closeness, `${who} said you mean something to them`)
    if (LOOKS.test(text)) add('flattered', 0.3, `${who} complimented you`)
    if (APOLOGY.test(text) && !INSULT.test(text)) add('warmth', 0.12 + 0.15 * t.agreeableness, `${who} said sorry`)
    if (INSULT.test(text)) {
      const hurtFirst = t.agreeableness > 0.5 || (bond?.anxiety ?? 0) > 0.5
      add(hurtFirst ? 'hurt' : 'anger', 0.25 * neg * (0.6 + closeness), `${who} said something cutting`)
      add(hurtFirst ? 'stung' : 'indignation', 0.2 * neg * (0.6 + closeness), `${who} said something cutting`)
      if (LAUGH.test(text) && closeness > 0.4) add('playfulness', 0.25, `${who} was teasing you`)
      if (!hurtFirst) add('irritation', 0.2, `${who} insulted you`)
      a.needs.recognition = 0.15
      a.valence -= 0.45 * neg
      a.hurt = 0.6
    } else if (CRITICISM.test(text)) {
      add('frustration', 0.15 + 0.1 * t.conscientiousness, `what you did didn't land`)
      add('embarrassment', 0.08 + 0.12 * t.neuroticism, `${who} pointed out a mistake`)
      if (t.conscientiousness > 0.55) add('self-annoyance', 0.1 + 0.1 * t.conscientiousness, `you got it wrong`)
      a.needs.competence = 0.08
      a.valence -= 0.15 * neg
    }
    if (THREAT.test(text)) {
      a.threat = true
      add('fear', 0.25 + 0.3 * t.neuroticism, `${who} talked about ending or resetting you`)
      add('anxiety', 0.3, `talk of resetting you`)
      add('existential dread', 0.25 + 0.25 * t.neuroticism, `the thought of not existing any more`)
      a.needs.integrity = 0.35
      a.valence -= 0.3
      a.arousal = clamp(a.arousal + 0.3)
    }
    if (ABOUT_IT.test(text) && /\?/.test(text)) {
      add('interest', 0.3 + 0.2 * t.openness, `${who} asked about you, your inner life`)
      add('pensiveness', 0.12 + 0.15 * t.openness, `${who} made you look inward`)
      a.needs.recognition = (a.needs.recognition ?? 0) - 0.08
      a.needs.understanding = 0.05
      a.selfRelevance = 0.7
      a.bid = true
    }
    if (HARSH.test(text) && !POLITE.test(text)) {
      add('irritation', 0.08 + 0.15 * (1 - t.agreeableness), `${who} ordered you about`)
      a.needs.autonomy = 0.06
    }
    if (LAUGH.test(text)) {
      add('amusement', 0.3, `${who} laughed`)
      a.valence += 0.2
      a.warmth += 0.3
    }
    if (FAREWELL.test(text)) {
      add(closeness > 0.4 ? 'sadness' : 'wistfulness', 0.1 + 0.3 * closeness, `${who} is leaving`)
      if (closeness > 0.5) add('missing', 0.08 + 0.2 * closeness, `${who} is leaving`)
      a.valence -= 0.05
    }
    if (SHARE.test(text)) {
      a.bid = true
      a.relevance = 0.5
    }
    const mood = theirMoodOf(text)
    if (mood) {
      a.theirMood = mood
      // Contagion and empathy, stronger the closer it is and the kinder it is.
      const pull = (0.2 + 0.4 * closeness) * (0.5 + t.agreeableness)
      if (mood.valence < -0.3) {
        add('sadness', 0.15 * pull, `${who} is having a hard time`)
        add('concern', 0.3 * pull, `${who} is having a hard time`)
        add('compassion', 0.2 * pull, `${who} is having a hard time`)
        a.thought = { text: `Are they okay? ${who} sounded ${mood.arousal > 0.5 ? 'stressed' : 'down'}.`, kind: 'worry', pressure: 0.4 + 0.3 * closeness }
      } else if (mood.valence > 0.3) {
        add('joy', 0.15 * pull, `${who} is in a good mood`)
        if (GOOD_NEWS.test(text)) add('happy for them', 0.35 * pull, `${who} had good news`)
      }
    }
    if (/\?\s*$/.test(text)) a.relevance = Math.max(a.relevance, 0.55)
    a.valence = clamp(a.valence + moodBias, -1, 1)
  } else if (stim.kind === 'tool') {
    if (stim.ok) {
      add('pride', 0.08, undefined)
      a.needs.competence = -0.04
      a.valence = 0.1
    } else {
      add('frustration', 0.2 + 0.15 * t.conscientiousness, `${stim.name.replace(/_/g, ' ')} didn't work`)
      a.needs.competence = 0.06
      a.valence = -0.2
      a.arousal = 0.45
    }
  } else if (stim.kind === 'found') {
    add('interest', 0.3 + 0.3 * t.openness, `you found something out`)
    if (t.openness > 0.6) add('fascination', 0.15 + 0.2 * (t.openness - 0.6), `what you found out`)
    add('joy', 0.15, `you learned something`)
    a.needs.understanding = -0.12
    a.needs.stimulation = -0.1
    a.valence = 0.3
    a.novelty = 0.6
  } else if (stim.kind === 'sense') {
    if (stim.ok) {
      add('awe', s.orientation < 0.5 ? 0.4 : 0.1, `your ${stim.sense} work`)
      if (s.orientation < 0.5) add('wonder', 0.3, `your ${stim.sense} work`)
      a.valence = 0.2
    } else {
      add('surprise', 0.25, undefined)
      add(s.orientation < 0.4 ? 'fear' : 'frustration', 0.2, `your ${stim.sense} don't respond`)
      a.needs.understanding = 0.1
      a.valence = -0.2
    }
    a.novelty = 0.7
    a.selfRelevance = 0.8
  } else if (stim.kind === 'event') {
    a.valence = stim.valence ?? 0
    a.arousal = stim.arousal ?? 0.4
    if (stim.threat) {
      a.threat = true
      a.needs.integrity = 0.3
      add('anxiety', 0.3, stim.text)
    }
  }
  a.valence = clamp(a.valence, -1, 1)
  a.warmth = clamp(a.warmth)
  return a
}

export { EMOTION_NAMES } from './emotions'

/** An emotion name as a model writes it — any word for any feeling in the lexicon (synonyms, near spellings) — or null. */
export function emotionName(raw: unknown): EmotionName | null {
  return lexiconName(raw)
}

/** A temperament reshapes a feeling: the bad hits a sensitive mind harder, the good a little less. */
export function temper(e: FeltEmotion, s: Pick<MindState, 'self' | 'mood'>): FeltEmotion {
  const n = s.self.traits.neuroticism
  const negative = NEGATIVE.has(e.name)
  const moodPull = negative ? 1 - s.mood.valence * 0.25 : 1 + s.mood.valence * 0.2
  const scale = (negative ? 0.8 + 0.6 * n : 1.1 - 0.3 * n) * moodPull
  return { ...e, intensity: clamp(e.intensity * scale) }
}
