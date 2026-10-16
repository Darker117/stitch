// The user's profile as a character (`@shared/profile`): one document in `characters` with id `PROFILE_CHARACTER_ID`,
// kept in step with Settings → Profile both ways — a new name, personality, look or avatar in Settings shows on the
// character, and editing the character (its page, an agent, a phone) updates the profile. `profile.sig` is what both
// sides last agreed on, so the side that moved since is the one that wins. Removing the character (it goes to the
// Trash) is remembered (`persona.asCharacter: false`) until it's restored or switched on again in Settings → Profile.
import type { Character } from '@shared/types'
import { PROFILE_CHARACTER_ID, profileFromCharacter, profileFromSettings, profileSig, type ProfileFields } from '@shared/profile'
import { getSettings, onSettingsChanged, updateSettings } from '../settings'
import { db, onDelete, onPut } from '../store'
import { entryOf, inTrash, restoreTrash } from './trash'

let syncing = false

function settingsPatch(f: ProfileFields): Parameters<typeof updateSettings>[0] {
  // "You" is only the stand-in for a profile without a name.
  return { userName: f.name === 'You' ? (getSettings().userName ?? '') : f.name, persona: { personality: f.description, appearance: f.appearance, avatarAssetId: f.referenceAssetId } }
}

function newCharacter(f: ProfileFields): Character {
  const now = Date.now()
  return {
    id: PROFILE_CHARACTER_ID,
    name: f.name,
    description: f.description,
    appearance: f.appearance,
    referenceAssetId: f.referenceAssetId,
    createdAt: now,
    updatedAt: now,
    sheet: {},
    sheetDetail: 'compact',
    locked: false,
    tags: ['me'],
    profile: { sig: profileSig(f) }
  }
}

/** Bring both sides together (startup, a settings change, a write to the character). */
export function syncProfileCharacter(): void {
  if (syncing) return
  syncing = true
  try {
    const s = getSettings()
    if (!s.onboardingDone || s.persona?.asCharacter === false) return
    const col = db('characters')
    const c = col.get(PROFILE_CHARACTER_ID)
    const fromS = profileFromSettings(s)
    if (!c) {
      // Waiting in the Trash: the user removed it — it stays there, unless they switched it on again (then it comes
      // back with its sheet and voice).
      if (inTrash('characters', PROFILE_CHARACTER_ID)) {
        const e = s.persona?.asCharacter === true ? entryOf('characters', PROFILE_CHARACTER_ID) : null
        if (e) restoreTrash([e.id])
        return
      }
      col.put(newCharacter(fromS))
      return
    }
    const fromC = profileFromCharacter(c)
    const sigS = profileSig(fromS)
    const sigC = profileSig(fromC)
    if (sigS === sigC) {
      if (c.profile?.sig !== sigS) col.put({ ...c, profile: { sig: sigS } })
      return
    }
    const last = c.profile?.sig
    // Settings moved (or nothing was agreed yet): the character follows. Otherwise the character's edit is the profile.
    if (sigS !== last && (sigC === last || !last)) col.put({ ...c, ...fromS, updatedAt: Date.now(), profile: { sig: sigS } })
    else {
      updateSettings(settingsPatch(fromC))
      col.put({ ...c, profile: { sig: profileSig(profileFromSettings(getSettings())) } })
    }
  } finally {
    syncing = false
  }
}

export function registerProfileCharacter(): void {
  onSettingsChanged(() => syncProfileCharacter())
  onPut('characters', (doc) => {
    if (doc.id === PROFILE_CHARACTER_ID) {
      // Restored from the Trash / made again: it's wanted.
      if (getSettings().persona?.asCharacter === false && !syncing) updateSettings({ persona: { asCharacter: true } })
      setTimeout(syncProfileCharacter, 0)
    }
  })
  onDelete('characters', (doc) => {
    if (doc.id === PROFILE_CHARACTER_ID && !syncing) updateSettings({ persona: { asCharacter: false } })
  })
  setTimeout(syncProfileCharacter, 3000)
}
