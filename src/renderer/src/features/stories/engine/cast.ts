// The story's cast: the user's Stitch characters brought into a scenario or
// adventure. Each cast member is a character story card linked to the
// character (`characterId`) and flagged `cast`, built from their name,
// personality & backstory and appearance. The link gives scenes their face
// (`charactersIn` → `sceneImageRequest`) and narration / clips their voice;
// the flag puts them on the context's cast roster. While `cast.syncedAt` is
// set the card follows the character: edits in Characters rebuild it.
import { nanoid } from 'nanoid'
import type { Character, ID, StoryAction, StoryCard } from '@shared/types'
import { db } from '@/stores/db'
import { LIMITS, newCard } from './defaults'

/** Leading words that are titles rather than names ("Captain Oren Vale" → "Oren"). */
export const TITLES = new Set(
  'the a an sir dame lady lord mr mrs ms miss mx dr doctor prof professor captain capt cap commander general major sergeant sgt lieutenant lt officer agent detective king queen prince princess duke duchess count countess baron baroness father mother brother sister saint st master mistress madam madame uncle aunt old young little big'.split(' ')
)

/** What someone is rather than who ("Guard Captain Rhys" — "the guard" is anyone on duty), and family words. */
export const ROLES = new Set(
  'guard soldier knight squire warrior mercenary bandit thief pirate sailor merchant trader vendor shopkeeper innkeeper barkeep bartender barmaid waiter waitress servant maid butler cook chef smith blacksmith farmer hunter ranger scout sentry watchman priest priestess monk nun healer nurse mage wizard witch sorcerer assassin stranger traveler traveller villager peasant noble chief leader elder boss clerk driver pilot cop police teacher student friend man woman boy girl child kid guy lad lass figure son daughter wife husband cousin grandmother grandfather grandma grandpa'.split(' ')
)

/** A single word that is a title or a role, not a name ("captain", "guards", "the barkeep"). */
export function isRoleWord(word: string): boolean {
  const w = word.trim().toLowerCase().replace(/^(?:the|a|an)\s+/, '').replace(/\.$/, '')
  if (!w || /\s/.test(w)) return false
  return TITLES.has(w) || ROLES.has(w) || (w.endsWith('s') && ROLES.has(w.slice(0, -1)))
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return end > max * 0.6 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, '')}…`
}

/** Trigger keys for a character: full name, the name they're usually called by, and a quoted nickname. */
export function castTriggers(c: Pick<Character, 'name'>): string {
  const name = c.name.trim()
  const keys: string[] = []
  const nick = name.match(/["“'‘]([^"”'’]{2,24})["”'’]/)?.[1]?.trim()
  const plain = name.replace(/["“'‘][^"”'’]*["”'’]/g, ' ').replace(/\s+/g, ' ').trim()
  if (plain) keys.push(plain)
  if (nick) keys.push(nick)
  const words = plain.split(' ').filter(Boolean)
  if (words.length > 1) {
    const called = words.find((w) => !isRoleWord(w))
    if (called && called.length >= 3 && called !== plain) keys.push(called.replace(/[,.]$/, ''))
  }
  return [...new Set(keys)].join(', ')
}

/** The card entry the AI reads: who they are and what they look like. */
export function castEntry(c: Pick<Character, 'name' | 'description' | 'appearance'>): string {
  const name = c.name.trim() || 'This character'
  const about = c.description.trim()
  const looks = c.appearance.trim()
  const room = LIMITS.entry - name.length - 24
  const looksText = looks ? clip(looks, Math.min(looks.length, Math.max(160, Math.floor(room * 0.4)))) : ''
  const aboutText = about ? clip(about, Math.max(120, room - looksText.length)) : ''
  const parts = [aboutText ? `${name}: ${aboutText}` : `${name} is a character in this story.`]
  if (looksText) parts.push(`Appearance: ${looksText}`)
  return parts.join('\n').slice(0, LIMITS.entry)
}

/** A fresh cast card for a character. */
export function castCard(c: Character): StoryCard {
  return newCard({ type: 'character', name: c.name.trim() || 'Unnamed character', entry: castEntry(c), triggers: castTriggers(c), characterId: c.id, cast: { syncedAt: c.updatedAt } })
}

export function isCastCard(card: StoryCard): boolean {
  return !!card.cast && !!card.characterId
}

/** Character ids that are in the story: cast members and character cards linked to a character. */
export function castIds(cards: StoryCard[]): ID[] {
  const out: ID[] = []
  for (const c of cards) if (c.characterId && !out.includes(c.characterId)) out.push(c.characterId)
  return out
}

/**
 * One entry per character in the story, cast members first. Characters a story made from its own cards
 * (story characters) show with those cards instead — unless they were added to the cast.
 */
export function castMembers(cards: StoryCard[]): { characterId: ID; card: StoryCard }[] {
  const seen = new Set<ID>()
  const out: { characterId: ID; card: StoryCard }[] = []
  for (const card of [...cards.filter(isCastCard), ...cards.filter((c) => c.characterId && !isCastCard(c))]) {
    if (!card.characterId || seen.has(card.characterId)) continue
    if (!isCastCard(card) && db.get('characters', card.characterId)?.fromStory) continue
    seen.add(card.characterId)
    out.push({ characterId: card.characterId, card })
  }
  return out
}

/**
 * Add characters to a card list. A character that already has a linked card
 * (or an unlinked character card with their name) joins the cast through that
 * card and keeps its text; everyone else gets a card built from their profile.
 */
export function addToCast(cards: StoryCard[], characters: Character[]): StoryCard[] {
  let next = [...cards]
  const now = Date.now()
  for (const c of characters) {
    const linked = next.find((x) => x.characterId === c.id)
    if (linked) {
      if (!linked.cast) next = next.map((x) => (x.id === linked.id ? { ...x, cast: {}, updatedAt: now } : x))
      continue
    }
    const named = next.find((x) => x.type === 'character' && !x.characterId && x.name.trim().toLowerCase() === c.name.trim().toLowerCase())
    if (named) {
      next = next.map((x) => (x.id === named.id ? { ...x, characterId: c.id, cast: {}, entry: x.entry.trim() ? x.entry : castEntry(c), updatedAt: now } : x))
      continue
    }
    next.push(castCard(c))
  }
  return next
}

/** Take a character out of the story: every card linked to them goes. */
export function removeFromCast(cards: StoryCard[], characterId: ID): StoryCard[] {
  return cards.filter((c) => c.characterId !== characterId)
}

/** Rebuild a cast card from its character (it follows them again). */
export function refreshCastCard(card: StoryCard, c: Character): StoryCard {
  return { ...card, name: c.name.trim() || card.name, entry: castEntry(c), triggers: castTriggers(c), cast: { syncedAt: c.updatedAt }, updatedAt: Date.now() }
}

/** Is a following cast card behind its character? */
export function castOutdated(card: StoryCard, c: Character | undefined): boolean {
  return !!c && card.cast?.syncedAt !== undefined && c.updatedAt > card.cast.syncedAt
}

/**
 * Bring following cast cards up to date with their characters. Returns the
 * new list, or null when nothing changed.
 */
export function syncCast(cards: StoryCard[], get: (id: ID) => Character | undefined = (id) => db.get('characters', id)): StoryCard[] | null {
  let changed = false
  const next = cards.map((card) => {
    if (!card.characterId || card.cast?.syncedAt === undefined) return card
    const c = get(card.characterId)
    if (!castOutdated(card, c) || !c) return card
    changed = true
    return refreshCastCard(card, c)
  })
  return changed ? next : null
}

/** Sync an adventure's cast cards in the store (before a turn). */
export async function syncAdventureCast(advId: ID): Promise<void> {
  const cur = db.get('adventures', advId)
  if (!cur || !syncCast(cur.cards)) return
  await db.update('adventures', advId, (a) => ({ ...a, cards: syncCast(a.cards) ?? a.cards }))
}

/**
 * Editing a following card's text by hand stops it following the character
 * (so a later profile edit never overwrites the story's version).
 */
export function detachIfEdited(next: StoryCard, prev: StoryCard | undefined): StoryCard {
  if (!prev || next.cast?.syncedAt === undefined) return next
  const edited = next.entry !== prev.entry || next.triggers !== prev.triggers || next.name !== prev.name
  return edited ? { ...next, cast: {} } : next
}

/** Opt-in "X joins the story" moment, written as a player Story action. */
export function joinAction(names: string[]): StoryAction {
  const list = names.length <= 1 ? (names[0] ?? 'Someone new') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  return { id: nanoid(10), type: 'story', text: `${list} ${names.length > 1 ? 'join' : 'joins'} the story.`, createdAt: Date.now() }
}

// ─── Context roster ──────────────────────────────────────────────────────────

/** One line per cast member for the system prompt: name and who they are, at a glance. */
export function castRoster(cards: StoryCard[]): string {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const card of cards) {
    if (!isCastCard(card)) continue
    const name = card.name.trim()
    if (!name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    const body = card.entry
      .replace(new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:.,—–-]?\\s*`, 'i'), '')
      .split('\n')[0]
      .trim()
    const first = (body.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? body).trim()
    const tag = first && !/is a character in this story\.?$/i.test(first) ? clip(first, 140) : ''
    lines.push(`- ${name}${tag ? ` — ${tag}` : ''}`)
  }
  return lines.join('\n')
}

export const CAST_NOTE = 'Characters the player brought into this story. They belong in it: involve them when it fits, true to who they are. Details appear under Story cards when they come up.'
