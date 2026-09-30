// Who says a quoted line, read from the text alone: dialogue tags ("…," Mira said), pronoun tags matched to who
// was just named, and who a paragraph was about. `dialogue.ts` builds on it (the player's lines, thoughts, what is
// certain and what is a guess); narration itself lives in `narration.ts`, voices in `cast-voices.ts`.
import type { Adventure, Character } from '@shared/types'
import { hasVoice } from '@/lib/voice-refs'
import { db } from '@/stores/db'
import { pronounOf } from './cast-voices'
import { cardKeys } from './context'

export { hasVoice }

export interface VoiceSegment {
  text: string
  /** Cast member speaking this piece; undefined = the narrator. */
  speaker?: Character
}

interface Speaker {
  character: Character
  keys: string[]
}

/** Characters in the story (linked cards, the player's character) who have a voice. */
export function voicedSpeakers(adv: Adventure): Speaker[] {
  const out: Speaker[] = []
  for (const card of adv.cards) {
    if (!card.characterId) continue
    const c = db.get('characters', card.characterId)
    if (!c || !hasVoice(c.voice)) continue
    const have = out.find((s) => s.character.id === c.id)
    const keys = [...new Set([...cardKeys(card), c.name.trim().toLowerCase()].filter(Boolean))]
    if (have) have.keys = [...new Set([...have.keys, ...keys])]
    else out.push({ character: c, keys })
  }
  return out
}

const SPEECH = /\b(?:said|says|say|asked|asks|ask|replied|replies|whispered|whispers|shouted|shouts|called|calls|muttered|mutters|answered|answers|added|adds|snapped|snaps|laughed|laughs|sighed|sighs|murmured|murmurs|growled|growls|hissed|hisses|told|tells|continued|continues|breathed|breathes|cried|cries|yelled|yells|offered|offers|admitted|admits|insisted|insists|warned|warns|explained|explains)\b/i

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Does the pronoun fit them? Unknown fits anything. */
function pronounFits(pron: string, c: Character): boolean {
  const p = pronounOf(c)
  return pron === 'they' || !p || p === pron
}

/** Position of the first / last speaker mentioned in `text`. */
function mentions(text: string, speakers: Speaker[]): { speaker: Speaker; at: number }[] {
  const hits: { speaker: Speaker; at: number }[] = []
  for (const s of speakers) {
    for (const k of s.keys) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(k)}(?![\\p{L}\\p{N}_])`, 'giu')
      for (const m of text.matchAll(re)) hits.push({ speaker: s, at: m.index ?? 0 })
    }
  }
  return hits.sort((a, b) => a.at - b.at)
}

/**
 * Split a passage into narrator and dialogue pieces. A quote is given to a
 * speaker named in its dialogue tag (`"…," Mira said`); a pronoun tag
 * (`"…," she says`) to the latest character named before it whom the pronoun
 * fits; an untagged quote to the character named closest before it in the
 * paragraph, else to whoever spoke the previous quote. Anything unclear stays
 * with the narrator.
 */
export function dialogueSegments(text: string, speakers: Speaker[]): VoiceSegment[] {
  const out: VoiceSegment[] = []
  const push = (t: string, speaker?: Character): void => {
    const clean = t.replace(/\s+/g, ' ').trim()
    if (!/[\p{L}\p{N}]/u.test(clean)) return
    const last = out[out.length - 1]
    if (last && last.speaker?.id === speaker?.id) last.text = `${last.text} ${clean}`
    else out.push({ text: clean, speaker })
  }
  const re = /["“]([^"“”\n]{1,1200})["”]/g
  let cursor = 0
  let paraStart = -1
  let prevSpeaker: Speaker | undefined
  let prevEnd = 0
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    const para = text.lastIndexOf('\n', start) + 1
    if (para !== paraStart) {
      paraStart = para
      prevSpeaker = undefined
      prevEnd = para
    }
    // Dialogue tag after the quote: up to the next sentence end, quote or line break.
    const tail = text.slice(end, end + 90)
    const cut = tail.search(/[.!?](?=\s|$)|["“\n]/)
    const tag = cut >= 0 ? tail.slice(0, cut + 1) : tail
    // `she says` / `he grumbles` / `quietly, they add`
    const pron = tag.match(/^[^\p{L}]*(?:\p{L}+\s+)?(she|he|they)\s+\p{L}+/iu)?.[1]?.toLowerCase()
    const tagged = SPEECH.test(tag) || !!pron
    const tagHit = mentions(tag, speakers)[0]
    // Lead-in: what happened since the previous quote (and its tag) in this paragraph.
    const lead = text.slice(Math.max(prevEnd, start - 220), start)
    const leadHits = mentions(lead, speakers)
    let speaker: Speaker | undefined
    let usedTag = false
    if (tagHit && (tagged || tagHit.at < 24)) {
      speaker = tagHit.speaker
      usedTag = true
    } else if (tagged) {
      // "…," she says: the latest character named since the last line whom the pronoun fits, else
      // whoever is still speaking, else someone named earlier in the paragraph who is known to be
      // a "she" / "he". "…," the guard said — someone we can't place.
      if (pron) {
        speaker = [...leadHits].reverse().find((h) => pronounFits(pron, h.speaker.character))?.speaker
        if (!speaker && prevSpeaker && !/[\p{L}]{4,}/u.test(lead) && pronounFits(pron, prevSpeaker.character)) speaker = prevSpeaker
        if (!speaker && pron !== 'they') speaker = mentions(text.slice(para, start), speakers).reverse().find((h) => pronounOf(h.speaker.character) === pron)?.speaker
        // A reply in a paragraph of its own ("It always is," she says): the one "she" the passage has named so far.
        if (!speaker && pron !== 'they') {
          const fits = [...new Set(mentions(text.slice(0, start), speakers).map((h) => h.speaker))].filter((s) => pronounOf(s.character) === pron)
          if (fits.length === 1) speaker = fits[0]
        }
      }
      usedTag = true
    } else if (leadHits.length) speaker = leadHits[leadHits.length - 1].speaker
    else if (prevSpeaker && !/[\p{L}]{4,}/u.test(lead)) speaker = prevSpeaker
    push(text.slice(cursor, start))
    push(m[1], speaker?.character)
    cursor = end
    prevSpeaker = speaker
    prevEnd = usedTag ? end + tag.length : end
  }
  push(text.slice(cursor))
  return out
}
