// The user's profile as a character: one `characters` document (id `PROFILE_CHARACTER_ID`) whose name, personality,
// look and portrait follow Settings → Profile both ways (main `services/profile-character.ts`), so the user is in every
// character picker — Generate's cast, sheets and voices, the Director, a story's cast — like any of their characters.
// Stories already played "as yourself" use it too (`stories/engine/player.ts personaCharacter`): its sheet panels and
// voice once it has them, the avatar until then.
import type { AppSettings, Character } from './types'

export const PROFILE_CHARACTER_ID = 'persona'

/** The fields both sides share. */
export interface ProfileFields {
  name: string
  description: string
  appearance: string
  referenceAssetId?: string
}

export function profileFromSettings(s: Pick<AppSettings, 'userName' | 'persona'>): ProfileFields {
  return {
    name: s.userName?.trim() || 'You',
    description: s.persona?.personality?.trim() ?? '',
    appearance: s.persona?.appearance?.trim() ?? '',
    referenceAssetId: s.persona?.avatarAssetId || undefined
  }
}

export function profileFromCharacter(c: Pick<Character, 'name' | 'description' | 'appearance' | 'referenceAssetId'>): ProfileFields {
  return { name: c.name?.trim() || 'You', description: c.description?.trim() ?? '', appearance: c.appearance?.trim() ?? '', referenceAssetId: c.referenceAssetId || undefined }
}

export const profileSig = (f: ProfileFields): string => JSON.stringify([f.name, f.description, f.appearance, f.referenceAssetId ?? ''])

export const isProfileCharacter = (c: { id: string } | undefined | null): boolean => c?.id === PROFILE_CHARACTER_ID

/** The profile's character first, the rest as they were. */
export function profileFirst<T extends { id: string }>(list: T[]): T[] {
  const i = list.findIndex((c) => c.id === PROFILE_CHARACTER_ID)
  return i <= 0 ? list : [list[i], ...list.slice(0, i), ...list.slice(i + 1)]
}
