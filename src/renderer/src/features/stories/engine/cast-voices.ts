// Who sounds like what in a story. Narration and clip dialogue read a character's lines in their own voice;
// the narrator keeps everything else. An assigned voice always wins: the player's character's, a linked
// character's, or — for a card or a name that isn't linked — the user's own character of that name. It goes to an
// engine that really makes it (`voiceRoute`: a sample is cloned, a design needs Qwen3-TTS, a preset needs its
// engine); when none can, the narrator reads their lines and the user is told why (`voiceNotes`), never a stand-in.
// Someone who has no voice at all — a character card that was never made into a character, or a character without a
// voice — gets a stand-in: one of the narrator's engine's ready-made voices that fits them (their gender when the
// text says, the narrator's language), different from the narrator's and from everyone else's, remembered on the
// adventure (`voiceCast`) so they sound the same all story long; it yields (and is forgotten) once they have a voice
// of their own. Off with `settings.castVoices: false` (then only real voices are used).
import type { VoiceInfo } from '@shared/ipc'
import type { Adventure, Character, CharacterVoice, ID, StoryCard } from '@shared/types'
import { invoke } from '@/lib/api'
import { hasVoice, voiceRoute } from '@/lib/voice-refs'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { castTriggers, isCastCard } from './cast'
import { characterById, playerCharacter } from './player'

export interface VoiceChoice {
  connectorId?: ID
  voice: CharacterVoice
  /** The character whose own voice this is. */
  characterId?: ID
  /** One of the engine's ready-made voices standing in for them. */
  standIn?: boolean
  /** Their own voice can't be spoken here (why): `voice` is the narrator's. */
  unusable?: string
}

/** Someone whose lines are read: a character, an unlinked character card (`character` = a stand-in built from the card), or the player. */
export interface Speaking {
  name: string
  characterId?: ID
  player?: boolean
  character?: Character
}

export function narratorOf(adv: Pick<Adventure, 'settings'>): { connectorId?: ID; voice: CharacterVoice } {
  const settings = useSettings.getState().settings
  const voice = adv.settings.narrator ?? { connectorId: settings?.defaultVoice?.connectorId }
  const base = voice.connectorId ?? settings?.defaultVoice?.connectorId ?? anyVoiceConnector()
  // A narrator voice made from a sample or a design goes to an engine that makes it (its own when that's on).
  const route = hasVoice(voice) ? voiceRoute(voice, base) : undefined
  return { connectorId: route?.connectorId ?? base, voice }
}

/** No narrator chosen anywhere: the engine Stitch speaks with then (as `services/voice resolveVoiceConnector` picks it). */
function anyVoiceConnector(): ID | undefined {
  const voices = db.all('connectors').filter((c) => c.category === 'voice' && c.enabled)
  return (voices.find((c) => (c as { kind?: string }).kind === 'local-qwen') ?? voices[0])?.id
}

/** What their profile says they are: 'she', 'he', or unknown. */
export function pronounOf(c: Pick<Character, 'appearance' | 'description' | 'appearanceTags'>): 'she' | 'he' | undefined {
  const t = `${c.appearance} ${c.description}`.toLowerCase()
  const tags = c.appearanceTags ?? []
  const f = /\b(?:woman|women|girl|female|lady|she|her|hers|herself|mother|daughter|sister|queen|princess|wife)\b/.test(t) || tags.some((x) => /^\d\+?girls?$/.test(x))
  const m = /\b(?:man|men|boy|male|gentleman|he|him|his|himself|father|son|brother|king|prince|husband)\b/.test(t) || tags.some((x) => /^\d\+?boys?$/.test(x))
  return f === m ? undefined : f ? 'she' : 'he'
}

/**
 * 'she' / 'he' from how the story itself talks about someone: the pronouns in the sentences that name them and the
 * ones right after (speech left out). Only when one clearly outweighs the other.
 */
export function pronounInStory(texts: string[], name: string): 'she' | 'he' | undefined {
  const key = name.trim().toLowerCase().replace(/^the\s+/, '')
  if (key.length < 2) return undefined
  let he = 0
  let she = 0
  for (const text of texts) {
    const sentences = text.replace(/["“][^"“”\n]*["”]/g, ' ').split(/(?<=[.!?])\s+/)
    sentences.forEach((s, i) => {
      if (!s.toLowerCase().includes(key)) return
      const near = `${s} ${sentences[i + 1] ?? ''}`.toLowerCase()
      he += (near.match(/\b(?:he|him|his|himself)\b/g) ?? []).length
      she += (near.match(/\b(?:she|her|hers|herself)\b/g) ?? []).length
    })
  }
  return he > she * 2 ? 'he' : she > he * 2 ? 'she' : undefined
}

// ─── Stand-ins ───────────────────────────────────────────────────────────────

const lists = new Map<ID, { at: number; voices: Promise<VoiceInfo[]> }>()

function voicesOf(connectorId: ID): Promise<VoiceInfo[]> {
  const hit = lists.get(connectorId)
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.voices
  const voices = invoke('voice:voices', connectorId).catch((err) => {
    lists.delete(connectorId)
    console.warn('[stories] could not list voices for stand-ins', err)
    return [] as VoiceInfo[]
  })
  lists.set(connectorId, { at: Date.now(), voices })
  return voices
}

/** What's been handed out this session, per adventure (the saved copy can lag behind a write). */
const given = new Map<ID, Record<string, CharacterVoice>>()

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

const langOf = (v: VoiceInfo | undefined): string | undefined => v?.labels?.lang ?? v?.labels?.language
const genderOf = (v: VoiceInfo): string => (v.labels?.gender ?? '').toLowerCase()

/**
 * Pick a ready-made voice for someone: not the narrator's, not one already given in this story, their gender
 * when it's known, the narrator's language (else English), a well-rated one first. Pure — `castVoice` remembers it.
 */
export function pickStandIn(key: string, gender: 'she' | 'he' | undefined, list: VoiceInfo[], narratorVoiceId: string | undefined, taken: string[]): VoiceInfo | undefined {
  let pool = list.filter((v) => !v.cloned && !v.labels?.source && v.id !== narratorVoiceId)
  const narrator = list.find((v) => v.id === narratorVoiceId)
  const lang = langOf(narrator)
  const sameLang = pool.filter((v) => (lang ? langOf(v) === lang : /^(a|b|en|english)/i.test(langOf(v) ?? 'en')))
  if (sameLang.length) pool = sameLang
  if (gender) {
    const fits = pool.filter((v) => genderOf(v).startsWith(gender === 'she' ? 'f' : 'm'))
    if (fits.length) pool = fits
  }
  if (!pool.length) return undefined
  const free = pool.filter((v) => !taken.includes(v.id))
  const from = free.length ? free : pool
  // The best-rated ones (Kokoro grades its voices A–D), then a spread by name so stories don't all share one voice.
  const grade = (v: VoiceInfo): string => v.labels?.grade ?? 'B'
  const best = [...from].sort((a, b) => grade(a).localeCompare(grade(b)))[0]
  const tier = from.filter((v) => grade(v)[0] === grade(best)[0])
  return [...tier].sort((a, b) => hash(`${key}:${a.id}`) - hash(`${key}:${b.id}`))[0]
}

async function standIn(adv: Pick<Adventure, 'id' | 'settings' | 'voiceCast'>, who: Speaking): Promise<VoiceChoice | undefined> {
  const key = who.name.trim().toLowerCase()
  if (!key) return undefined
  const narrator = narratorOf(adv)
  const cast = { ...(db.get('adventures', adv.id)?.voiceCast ?? adv.voiceCast ?? {}), ...(given.get(adv.id) ?? {}) }
  const have = cast[key]
  // A stand-in from another engine than today's narrator still speaks (its own connector), as long as that's there.
  if (have && (!have.connectorId || db.get('connectors', have.connectorId))) return { connectorId: have.connectorId ?? narrator.connectorId, voice: have, standIn: true }
  if (!narrator.connectorId) return undefined
  const list = await voicesOf(narrator.connectorId)
  const taken = Object.values(cast).map((v) => v.voiceId ?? '').filter(Boolean)
  // Voices the story's real characters already use on this engine.
  for (const card of db.get('adventures', adv.id)?.cards ?? []) {
    const v = card.characterId ? db.get('characters', card.characterId)?.voice : undefined
    if (v?.voiceId) taken.push(v.voiceId)
  }
  // What they are: their profile, else how the story's last passages speak of them.
  const told = (): string[] => (db.get('adventures', adv.id)?.actions ?? []).slice(-40).map((a) => a.text)
  const pick = pickStandIn(key, (who.character ? pronounOf(who.character) : undefined) ?? pronounInStory(told(), who.name), list, narrator.voice.voiceId, taken)
  if (!pick) return undefined
  const voice: CharacterVoice = { connectorId: narrator.connectorId, voiceId: pick.id, ...(narrator.voice.language ? { language: narrator.voice.language } : {}) }
  given.set(adv.id, { ...(given.get(adv.id) ?? {}), [key]: voice })
  // Remembered on the adventure (only this field: turns and media land on it meanwhile).
  void (async () => {
    const cur = ((await invoke('db:get', 'adventures', adv.id).catch(() => null)) as Adventure | null) ?? db.get('adventures', adv.id)
    if (cur) await db.patch('adventures', adv.id, { voiceCast: { ...(cur.voiceCast ?? {}), ...(given.get(adv.id) ?? {}) } })
  })().catch((err) => console.warn('[stories] could not keep a stand-in voice', err))
  return { connectorId: voice.connectorId, voice, standIn: true }
}

const normName = (s: string): string =>
  s
    .toLowerCase()
    .replace(/["“”'‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * One of the user's own characters a name means — a story card that names them but was never linked, or a speaker
 * the story names: exactly one character with that name (or the name they go by), one with a voice first. Characters
 * another story made from its own cards don't count (that story's "the guard" isn't this one's).
 */
export function namedCharacter(adv: Pick<Adventure, 'id'> & { scenarioId?: ID }, name: string | undefined): Character | undefined {
  const n = normName(name ?? '')
  if (n.length < 3 || /^(?:you|the player|player|narrator|someone|unknown)$/.test(n)) return undefined
  const mine = db.all('characters').filter((c) => !c.fromStory || c.fromStory.adventureId === adv.id || (!!adv.scenarioId && c.fromStory.scenarioId === adv.scenarioId))
  const exact = mine.filter((c) => normName(c.name) === n)
  const pick = exact.length
    ? exact
    : mine.filter((c) =>
        castTriggers(c)
          .split(',')
          .map(normName)
          .includes(n)
      )
  const voiced = pick.filter((c) => hasVoice(c.voice))
  const pool = voiced.length ? voiced : pick
  return pool.length === 1 ? pool[0] : undefined
}

/**
 * The character someone in a story is — for their pictures and their voice alike: the player's character (or the
 * persona standing in), the character their card is linked to, a cast member of that name, else the user's own
 * character of that name (an unlinked "Mira" card is the user's Mira).
 */
export function resolveCharacter(adv: Pick<Adventure, 'id' | 'player'> & { scenarioId?: ID; cards?: StoryCard[] }, who: Speaking): Character | undefined {
  if (who.player) return playerCharacter(adv)
  // A card linked to a character is that character (even one still waiting for its voice).
  const linked = who.characterId && !who.characterId.startsWith('card:') ? characterById(who.characterId) : undefined
  if (linked) return linked
  const n = normName(who.name)
  const cast = n ? (adv.cards ?? db.get('adventures', adv.id)?.cards ?? []).find((c) => isCastCard(c) && normName(c.name) === n) : undefined
  return (cast ? characterById(cast.characterId) : undefined) ?? namedCharacter(adv, who.name)
}

/** The character whose voice someone's lines are read in (`resolveCharacter`). */
export const voiceCharacter = resolveCharacter

/**
 * The voice someone's lines are read in: their own (the player's = the character they play) on an engine that makes
 * it, else a stand-in. A voice of their own that can't be spoken here comes back `unusable` with the narrator's voice
 * (they never get a stand-in). undefined = the narrator reads them.
 */
export async function castVoice(adv: Pick<Adventure, 'id' | 'settings' | 'voiceCast' | 'player'> & { scenarioId?: ID }, who: Speaking): Promise<VoiceChoice | undefined> {
  const narrator = narratorOf(adv)
  const c = voiceCharacter(adv, who)
  if (c && hasVoice(c.voice)) {
    forgetStandIn(adv, who.name)
    const route = voiceRoute(c.voice, narrator.connectorId)
    if (!route.problem) return { connectorId: route.connectorId ?? narrator.connectorId, voice: c.voice, characterId: c.id }
    return { connectorId: narrator.connectorId, voice: narrator.voice, characterId: c.id, unusable: `${c.name}’s voice couldn’t be used (${route.problem}) — the narrator read their lines.` }
  }
  // The player without a voice of their own is read by the narrator ("you say" is the narrator talking to you).
  if (who.player || adv.settings.castVoices === false) return undefined
  return standIn(adv, { ...who, character: c ?? who.character })
}

/** A stand-in kept for someone who now has a voice of their own: let it go (it frees that voice for others). */
function forgetStandIn(adv: Pick<Adventure, 'id' | 'voiceCast'>, name: string): void {
  const key = name.trim().toLowerCase()
  const saved = db.get('adventures', adv.id)?.voiceCast ?? adv.voiceCast
  if (!key || !(saved?.[key] || given.get(adv.id)?.[key])) return
  const mine = given.get(adv.id)
  if (mine?.[key]) {
    const { [key]: _drop, ...rest } = mine
    given.set(adv.id, rest)
  }
  void (async () => {
    const cur = ((await invoke('db:get', 'adventures', adv.id).catch(() => null)) as Adventure | null) ?? db.get('adventures', adv.id)
    if (!cur?.voiceCast?.[key]) return
    const { [key]: _gone, ...voiceCast } = cur.voiceCast
    await db.patch('adventures', adv.id, { voiceCast })
  })().catch((err) => console.warn('[stories] could not let a stand-in voice go', err))
}

const noted = new Map<string, number>()

/**
 * Tell the user, once in a while, when someone's own voice couldn't be used and why (an engine off, no engine that
 * clones, the engine failing). Repeats of the same note in the same story stay quiet for 20 minutes.
 */
export function voiceNotes(adv: Pick<Adventure, 'id'>, notes: (string | undefined)[] | undefined): void {
  const now = Date.now()
  const fresh = [...new Set((notes ?? []).filter((n): n is string => !!n))].filter((n) => {
    const k = `${adv.id}\u0000${n}`
    const at = noted.get(k)
    if (at && now - at < 20 * 60_000) return false
    noted.set(k, now)
    return true
  })
  if (fresh.length) toast.info(fresh.length === 1 ? 'A character’s own voice wasn’t used' : 'Some characters’ own voices weren’t used', fresh.join(' '))
}
