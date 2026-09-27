// Narration with the cast's voices: quoted dialogue that clearly belongs to a
// character in the story who has a voice is read in that voice, everything
// else in the narrator's. The pieces are spoken one by one and joined into a
// single clip (WebAudio → WAV) so a passage still has one narration track.
import type { Adventure, Asset, Character, CharacterVoice, StoryAction } from '@shared/types'
import { encodeWav } from '@/components/audio'
import { fileUrl, invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { cardKeys } from './context'

export interface VoiceSegment {
  text: string
  /** Cast member speaking this piece; undefined = the narrator. */
  speaker?: Character
}

interface Speaker {
  character: Character
  keys: string[]
}

export function hasVoice(v: CharacterVoice | undefined): v is CharacterVoice {
  return !!v && !!(v.voiceId || v.sampleAssetId || v.design)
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

/** What the character's profile says: 'she', 'he', or unknown. */
function pronounOf(c: Character): 'she' | 'he' | undefined {
  const t = `${c.appearance} ${c.description}`.toLowerCase()
  const f = /\b(?:woman|women|girl|female|lady|she|her|hers|herself|mother|daughter|sister|queen|princess|wife)\b/.test(t)
  const m = /\b(?:man|men|boy|male|gentleman|he|him|his|himself|father|son|brother|king|prince|husband)\b/.test(t)
  return f === m ? undefined : f ? 'she' : 'he'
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

/** Decode clips and lay them end to end (with a short breath between) as one mono WAV. */
export async function joinClips(assets: Asset[], gap = 0.16): Promise<{ bytes: Uint8Array; duration: number }> {
  const decoder = new OfflineAudioContext(1, 1, 44100)
  const buffers: AudioBuffer[] = []
  for (const a of assets) {
    const res = await fetch(fileUrl(a.path))
    if (!res.ok) throw new Error(`Could not read ${a.name}`)
    buffers.push(await decoder.decodeAudioData(await res.arrayBuffer()))
  }
  const rate = Math.min(44100, Math.max(16000, ...buffers.map((b) => b.sampleRate)))
  const total = buffers.reduce((n, b) => n + b.duration, 0) + gap * Math.max(0, buffers.length - 1)
  const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil(total * rate)), rate)
  let t = 0
  for (const b of buffers) {
    const src = ctx.createBufferSource()
    src.buffer = b
    src.connect(ctx.destination)
    src.start(t)
    t += b.duration + gap
  }
  const rendered = await ctx.startRendering()
  const data = rendered.getChannelData(0)
  return { bytes: encodeWav(data, rate), duration: data.length / rate }
}

const MAX_PIECES = 24

/**
 * Narrate a passage with the cast's voices. Returns null when no quote belongs
 * to a voiced character (the caller then uses the plain narrator clip).
 */
export async function castNarration(
  adv: Adventure,
  target: StoryAction,
  text: string,
  narrator: { connectorId?: string; voice: CharacterVoice },
  characterIds: string[]
): Promise<Asset[] | null> {
  const speakers = voicedSpeakers(adv)
  // The player's own lines ("You say …") in their character's voice.
  const self = adv.player.characterId ? db.get('characters', adv.player.characterId) : undefined
  if (target.type === 'say' && self && hasVoice(self.voice)) speakers.push({ character: self, keys: ['you'] })
  if (!speakers.length || !/["“]/.test(text)) return null
  const segments = dialogueSegments(text, speakers)
  if (!segments.some((s) => s.speaker) || segments.length > MAX_PIECES) return null
  const pieces: Asset[] = []
  try {
    for (const seg of segments) {
      const v = seg.speaker?.voice
      pieces.push(
        await invoke('voice:speak', {
          connectorId: v ? v.connectorId : narrator.connectorId,
          text: seg.text,
          voice: v ?? narrator.voice,
          name: `${adv.title} · ${seg.speaker ? seg.speaker.name : 'narration'}`,
          projectId: adv.projectId,
          characterIds: seg.speaker ? [seg.speaker.id] : undefined
        })
      )
    }
  } catch (err) {
    for (const p of pieces) void invoke('assets:delete', p.id, true).catch(() => {})
    throw err
  }
  const origin = { type: 'adventure' as const, id: adv.id, sub: target.id }
  try {
    const { bytes, duration } = await joinClips(pieces)
    const asset = await invoke('assets:saveBytes', bytes, 'audio', 'wav', {
      source: 'voice',
      name: `${adv.title} · narration`,
      prompt: text,
      origin,
      projectId: adv.projectId,
      characterIds,
      duration,
      params: { voices: segments.map((s) => s.speaker?.name ?? 'Narrator') }
    })
    for (const p of pieces) void invoke('assets:delete', p.id, true).catch(() => {})
    return [asset]
  } catch (err) {
    // Couldn't join them here: keep the pieces, in order, as the passage's narration.
    console.warn('[stories] joining narration failed', err)
    return pieces
  }
}
