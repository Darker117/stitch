// Who sounds like what in a story. Narration and clip dialogue read a character's lines in their own voice;
// the narrator keeps everything else. Someone who has no voice of their own — a character card that was never
// made into a character, or a character without a voice — gets a stand-in: one of the narrator's engine's
// ready-made voices that fits them (their gender when the text says, the narrator's language), different from
// the narrator's and from everyone else's, remembered on the adventure (`voiceCast`) so they sound the same
// all story long. Off with `settings.castVoices: false` (then only real voices are used).
import type { VoiceInfo } from '@shared/ipc'
import type { Adventure, Character, CharacterVoice, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { hasVoice } from '@/lib/voice-refs'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { playerCharacter } from './player'

export interface VoiceChoice {
  connectorId?: ID
  voice: CharacterVoice
  /** The character whose own voice this is. */
  characterId?: ID
  /** One of the engine's ready-made voices standing in for them. */
  standIn?: boolean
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
  return { connectorId: voice.connectorId ?? settings?.defaultVoice?.connectorId ?? anyVoiceConnector(), voice }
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

/**
 * The voice someone's lines are read in: their own (the player's = the character they play), else a stand-in.
 * undefined = the narrator reads them.
 */
export async function castVoice(adv: Pick<Adventure, 'id' | 'settings' | 'voiceCast' | 'player'>, who: Speaking): Promise<VoiceChoice | undefined> {
  const narrator = narratorOf(adv)
  const c = who.player ? playerCharacter(adv) : who.characterId ? db.get('characters', who.characterId) : undefined
  if (c && hasVoice(c.voice)) return { connectorId: c.voice.connectorId ?? narrator.connectorId, voice: c.voice, characterId: c.id }
  // The player without a voice of their own is read by the narrator ("you say" is the narrator talking to you).
  if (who.player || adv.settings.castVoices === false) return undefined
  return standIn(adv, { ...who, character: c ?? who.character })
}
