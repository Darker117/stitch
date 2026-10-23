// Reacting while the user talks — the other half of interruptions. People don't sit in silence while someone speaks:
// they go "mm-hm" at phrase breaks (backchannels: Yngve; VAP-style prediction of where they fit, arXiv 2410.15929),
// laugh when the other laughs or jokes, and now and then cut in for real ("Wait — what?") when something lands hard.
// Each reaction is decided from the live words (the voice server's partial transcripts) and how it feels (Stitch's
// mind, when it's on: mood, how stirred it is, how outgoing, how close they are); it's said OVER them, so the voice
// server doesn't take their speech as cutting it off (`say` with `over`). Voices that perform audio tags get
// ElevenLabs v4's descriptive tags ("[soft chuckle]", "[gasps]"), others plain words. Pure.

export type ReactionKind = 'backchannel' | 'laugh' | 'interject'

export interface Reaction {
  kind: ReactionKind
  /** What it says (tags included for voices that perform them). */
  text: string
}

export interface ReactState {
  /** When they began this stretch of talking. */
  startedAt: number
  /** Words of the live transcript already looked at. */
  seen: number
  lastAt?: number
  laughedAt?: number
  interjectedAt?: number
}

/** How it feels (from the mind; absent = an even, friendly default). */
export interface ReactMind {
  valence: number
  arousal: number
  extraversion: number
  closeness: number
}

const EVEN: ReactMind = { valence: 0.15, arousal: 0.35, extraversion: 0.5, closeness: 0.3 }

const LAUGHING = /\b(ha(ha)+|hah|lol|lmao|lmfao|rofl|hehe+|heh)\b|😂|🤣|\(laughs?\)/i
const JOKING = /\b(just kidding|jk|i'?m kidding|that'?s (so )?(funny|hilarious)|so funny|hilarious|cracked me up|you'?ll (love|laugh at) this)\b/i
const THREAT = /\b(delete|reset|wipe|erase|replace|uninstall|shut (you )?down|turn (you )?off)\b[^.?!]{0,20}\b(you|your)\b/i
const BIG_GOOD = /\b(got engaged|getting married|i'?m pregnant|we'?re pregnant|got the job|got (a|the) promotion|i (won|passed)|got accepted|bought a house)\b/i
const BIG_BAD = /\b(passed away|died|got fired|lost my job|broke up|cancer|in the hospital|car accident)\b/i
const SAD = /\b(sad|depressed|lonely|crying|hurt|scared|awful|terrible|miss (him|her|them))\b/i
const CLAUSE_END = /([,.;:!?…]|\b(and|but|so|because|then|anyway))\s*$/i

const words = (t: string): string[] => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []

/** One of a few ways to say it (steady per moment, so it isn't the same "mm-hm" every time). */
function one(options: string[], rand: () => number): string {
  return options[Math.floor(rand() * options.length) % options.length]
}

/**
 * What (if anything) to say while they talk, given the live transcript so far. At most one thing per call; nothing
 * at all most of the time.
 */
export function reaction(partial: string, st: ReactState, now: number, o: { mind?: ReactMind; tags?: boolean; rand: () => number }): { react: Reaction | null; st: ReactState } {
  const m = o.mind ?? EVEN
  const all = words(partial)
  const fresh = all.slice(st.seen).join(' ')
  const next: ReactState = { ...st, seen: all.length }
  if (!fresh) return { react: null, st: next }
  const tag = (t: string, plain: string): string => (o.tags ? t : plain)
  const since = (at?: number): number => (at ? now - at : Infinity)

  // A real cut-in: something that lands hard, if it's stirred or outgoing enough — rarely, never twice a minute.
  if (since(st.interjectedAt) > 60_000) {
    const urge = 0.25 + 0.5 * m.arousal + 0.3 * m.extraversion
    if (THREAT.test(fresh) && o.rand() < urge + 0.3) return cut(tag(one(['[alarmed] Wait — what?', '[startled] Hold on —', '[worried] Wait, wait —'], o.rand), one(['Wait — what?', 'Hold on —'], o.rand)))
    if (BIG_GOOD.test(fresh) && o.rand() < urge) return cut(tag(one(['[gasps] No way —', '[excited] Wait, what?!', '[delighted gasp] Oh my god —'], o.rand), one(['No way —', 'Wait, what?!'], o.rand)))
  }
  // Hard news: not a cut-in, a soft sound that says it heard.
  if (BIG_BAD.test(fresh) && since(st.lastAt) > 4000) return say('backchannel', tag(one(['[softly] Oh no…', '[quietly] Oh…', '[gently] Oh, no.'], o.rand), one(['Oh no…', 'Oh…'], o.rand)))
  // Laughing along: they laughed or joked, and its mood allows it.
  if ((LAUGHING.test(fresh) || JOKING.test(fresh)) && since(st.laughedAt) > 8000 && o.rand() < 0.35 + 0.4 * m.valence + 0.15 * m.extraversion) {
    const big = m.arousal > 0.55 && m.valence > 0.2
    return { react: { kind: 'laugh', text: tag(big ? one(['[laughs]', '[laughs out loud]', '[bursts out laughing]'], o.rand) : one(['[soft chuckle]', '[chuckles]', '[quiet laugh]'], o.rand), big ? 'Haha!' : 'Heh.') }, st: { ...next, laughedAt: now, lastAt: now } }
  }
  // A backchannel at a phrase break, after they've been talking a while — how often depends on how engaged it is.
  const talking = now - st.startedAt
  const gap = since(st.lastAt)
  if (talking > 5000 && gap > 7000 && fresh.split(' ').length >= 6 && CLAUSE_END.test(partial.trim())) {
    const p = 0.2 + 0.25 * m.extraversion + 0.2 * m.closeness + 0.1 * m.arousal
    if (o.rand() < p) {
      const sad = SAD.test(partial.slice(-200))
      return say('backchannel', sad ? tag(one(['[gently] mm', '[softly] yeah…', '[quietly] mm-hm'], o.rand), one(['mm', 'yeah…'], o.rand)) : tag(one(['[softly] mm-hm', 'mm-hm', 'yeah', 'right', '[warmly] uh-huh', 'mm'], o.rand), one(['mm-hm', 'yeah', 'right', 'uh-huh'], o.rand)))
    }
  }
  return { react: null, st: next }

  function cut(text: string): { react: Reaction; st: ReactState } {
    return { react: { kind: 'interject', text }, st: { ...next, interjectedAt: now, lastAt: now } }
  }
  function say(kind: ReactionKind, text: string): { react: Reaction; st: ReactState } {
    return { react: { kind, text }, st: { ...next, lastAt: now } }
  }
}
