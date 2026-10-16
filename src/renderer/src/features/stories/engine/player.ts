// Who the player is in a story: the user's persona (profile name, avatar, personality and appearance), one of their
// own characters (name, look, personality, sheet, voice), or the scenario's own protagonist (the
// character-creator hero, or the unnamed "you"). Chosen in the start flow and changeable while playing.
//
// The adventure keeps a snapshot on `adv.player` — name, `persona` (who they are in words) and
// `appearance` — which the context builder reads as the "Player character" block; `usePlayerSync` keeps
// it in step with the profile or the character while the story is open. Scenes, clips and narration see
// the player through `playerCharacter`: their character, or the persona as a stand-in character whose
// reference picture is the profile avatar (id `PERSONA_ID`, never stored in `characters`).
import { useEffect } from 'react'
import type { Adventure, AppSettings, Character, ID, StoryCard } from '@shared/types'
import { db, loadCollection, useCollection, useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { PROFILE_CHARACTER_ID } from '@shared/profile'

export type PlayerMode = NonNullable<Adventure['player']['as']>
type Player = Adventure['player']

/** What the start flow hands back: who the user chose to play. */
export interface StartPlayer {
  as: PlayerMode
  characterId?: ID
  /** 'story': the hero's name (character creator / a name question), if any. */
  name?: string
}

/** Names an adventure gets before the profile is known. */
export const PLACEHOLDER_NAMES = new Set(['', 'You', 'Storyteller', 'Player'])

/** The persona as a character: the profile's own character document (`@shared/profile`) — same id. */
export const PERSONA_ID = PROFILE_CHARACTER_ID

const settingsNow = (): AppSettings | null => useSettings.getState().settings

/** The profile's name for stories ('' when unset). */
export function profileName(settings: AppSettings | null = settingsNow()): string {
  return settings?.userName?.trim() ?? ''
}

/** The profile avatar asset id, when it still exists. */
export function personaAvatarId(settings: AppSettings | null = settingsNow()): ID | undefined {
  const id = settings?.persona?.avatarAssetId || undefined
  return id && db.get('assets', id) ? id : undefined
}

/** How an adventure's player is played. Older adventures (no `as`) are read the way they always were. */
export function playerMode(p: Player, settings: AppSettings | null = settingsNow()): PlayerMode {
  if (p.as) return p.as
  if (p.characterId) return 'character'
  if (p.choices?.['character.name']) return 'story'
  const name = (p.name ?? '').trim()
  return PLACEHOLDER_NAMES.has(name) || name === profileName(settings) ? 'persona' : 'story'
}

/**
 * The persona as a character: the profile's character document when there is one (its sheet panels and voice too),
 * else a stand-in from the profile — name and personality, the avatar as its reference picture.
 */
export function personaCharacter(settings: AppSettings | null = settingsNow()): Character {
  const doc = db.get('characters', PROFILE_CHARACTER_ID)
  if (doc) return { ...doc, name: profileName(settings) || doc.name || 'You', referenceAssetId: doc.referenceAssetId ?? personaAvatarId(settings) }
  return {
    id: PERSONA_ID,
    name: profileName(settings) || 'You',
    description: settings?.persona?.personality?.trim() ?? '',
    appearance: settings?.persona?.appearance?.trim() ?? '',
    createdAt: 0,
    updatedAt: 0,
    referenceAssetId: personaAvatarId(settings),
    sheet: {},
    sheetDetail: 'compact',
    locked: false,
    tags: []
  }
}

/**
 * The character the player is, for scenes and voices: their own character, or the persona when it has an
 * avatar (without a picture the player stays the camera, as before). undefined = the story's own hero.
 */
export function playerCharacter(adv: Pick<Adventure, 'player'>): Character | undefined {
  const mode = playerMode(adv.player)
  if (mode === 'character') return adv.player.characterId ? db.get('characters', adv.player.characterId) : undefined
  if (mode === 'persona') {
    const me = personaCharacter()
    return me.referenceAssetId ? me : undefined
  }
  return undefined
}

/** A character by id as shots and lines carry it: one of the user's characters, or the persona. */
export function characterById(id: ID | undefined): Character | undefined {
  if (!id) return undefined
  return id === PERSONA_ID ? personaCharacter() : db.get('characters', id)
}

/** The player's fields for a choice, from the profile or the character as they are now. */
export function playerFields(choice: StartPlayer, settings: AppSettings | null = settingsNow()): Partial<Player> {
  if (choice.as === 'persona') {
    return { as: 'persona', name: profileName(settings) || 'You', characterId: undefined, persona: settings?.persona?.personality?.trim() || undefined, appearance: settings?.persona?.appearance?.trim() || undefined }
  }
  // Their own profile character is playing as themself.
  if (choice.as === 'character' && choice.characterId === PROFILE_CHARACTER_ID) return playerFields({ as: 'persona' }, settings)
  if (choice.as === 'character') {
    const c = choice.characterId ? db.get('characters', choice.characterId) : undefined
    if (c) return { as: 'character', characterId: c.id, name: c.name.trim() || 'You', persona: c.description.trim() || undefined, appearance: c.appearance.trim() || undefined }
  }
  return { as: 'story', characterId: undefined, name: choice.name?.trim() ?? '', persona: undefined, appearance: undefined }
}

/** Do any of these fields differ from the player's? */
function differs(p: Player, want: Partial<Player>): boolean {
  return (Object.keys(want) as (keyof Player)[]).some((k) => (p[k] ?? undefined) !== (want[k] ?? undefined))
}

/**
 * What changed about who the player is since the snapshot: the profile (persona) or the character
 * (name, personality, look). null = up to date. A deleted character keeps the snapshot; older
 * adventures only have their name follow the profile, as they always did.
 */
export function playerDrift(p: Player, settings: AppSettings | null = settingsNow()): Partial<Player> | null {
  if (!p.as) {
    const name = profileName(settings)
    return playerMode(p, settings) === 'persona' && name && p.name !== name ? { name } : null
  }
  if (p.as === 'story') return null
  if (p.as === 'character' && !(p.characterId && db.get('characters', p.characterId))) return null
  const want = playerFields({ as: p.as, characterId: p.characterId }, settings)
  delete want.as
  return differs(p, want) ? want : null
}

/** Keep the adventure's player in step with the profile / their character while the story is open. */
export function usePlayerSync(adv: Adventure | undefined, onPlayer: (p: Partial<Player>) => void): void {
  const settings = useSettings((s) => s.settings)
  const character = useDoc('characters', adv?.player.characterId)
  useCollection('assets')
  useEffect(() => {
    if (!adv || !settings) return
    const drift = playerDrift(adv.player, settings)
    if (drift) onPlayer(drift)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, character, adv?.player])
}

/** The cards without the cast card of the character the player now plays (story-written cards about them stay). */
export function withoutCastMember(cards: StoryCard[], characterId: ID): StoryCard[] {
  return cards.filter((c) => !(c.cast && c.characterId === characterId))
}

/** Should starting a story ask who to play? Yes once the user has characters of their own to pick from. */
export async function wantsPlayerChoice(): Promise<boolean> {
  await loadCollection('characters').catch(() => {})
  return db.all('characters').length > 0
}

/** Is the "who do you play" question still open for this adventure? */
export function playerUnchosen(adv: Pick<Adventure, 'player'>): boolean {
  return !adv.player.as && db.all('characters').length > 0
}

/** How the player reads in the UI: "Playing as yourself" / "Playing as Mara" / "The story's hero". */
export function playerLabel(adv: Pick<Adventure, 'player'>): string {
  const mode = playerMode(adv.player)
  if (mode === 'persona') return 'Playing as yourself'
  if (mode === 'character') {
    const c = adv.player.characterId ? db.get('characters', adv.player.characterId) : undefined
    return `Playing as ${c?.name || adv.player.name || 'your character'}`
  }
  return adv.player.choices?.['character.name'] ? 'The hero you created' : 'The story’s own hero'
}
