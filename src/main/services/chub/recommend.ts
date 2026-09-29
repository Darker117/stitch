// "Recommended from Chub" for Stories (scenarios and characters to play or add to a story) and Characters: what fits
// the user's own stories — genres from their scenarios' and recent adventures' tags and words, and items similar to
// what they imported from Chub — plus what's trending, deduped, each with its reason. Works signed out; cached.
import type { Adventure, Scenario } from '@shared/types'
import type { ChubItem, ChubKind, ChubPage, ChubSearch } from '@shared/chub'
import { db } from '../../store'
import { itemFromNode, looksNsfw, nsfwAllowed, search } from './api'
import { ChubError, getJson, hosts } from './http'

type Obj = Record<string, unknown>

/** Genre words → Chub's tag for them. */
const GENRES: [RegExp, string][] = [
  [/\b(fantasy|elf|elves|dwarf|dwarves|dragons?|wizards?|sorcer\w*|magic\w*|kingdom|knights?|medieval|orcs?)\b/i, 'Fantasy'],
  [/\b(sci-?fi|science fiction|spaceships?|starships?|galax\w*|aliens?|androids?|robots?|futur\w*)\b/i, 'Sci-Fi'],
  [/\b(cyberpunk|neon|megacorp\w*|netrunner|hacker)\b/i, 'Cyberpunk'],
  [/\b(horror|haunted|ghosts?|monsters?|zombies?|eldritch|lovecraft\w*|creepy|terror)\b/i, 'Horror'],
  [/\b(romance|romantic|dating|love story|courtship)\b/i, 'Romance'],
  [/\b(mystery|detectives?|murder|noir|investigat\w*|whodunit)\b/i, 'Mystery'],
  [/\b(post-?apocalyp\w*|wasteland|fallout|survival|apocalypse)\b/i, 'Post-Apocalyptic'],
  [/\b(isekai|reincarnat\w*|another world|transported)\b/i, 'Isekai'],
  [/\b(rpg|dungeons?|quests?|adventur\w*|d&d|dnd|tabletop)\b/i, 'RPG'],
  [/\b(school|academy|classmates?|students?|college|campus)\b/i, 'School'],
  [/\b(pirates?|sailors?|high seas|buccaneer)\b/i, 'Pirate'],
  [/\b(vampires?|werewol\w*|undead)\b/i, 'Supernatural'],
  [/\b(superheroe?s?|supervillains?|superpowers?)\b/i, 'Superhero'],
  [/\b(western|cowboys?|outlaws?|frontier)\b/i, 'Western'],
  [/\b(historical|victorian|roman empire|samurai|feudal|ancient rome|world war)\b/i, 'Historical'],
  [/\b(anime|manga)\b/i, 'Anime'],
  [/\b(comedy|funny|silly|parody|slapstick)\b/i, 'Comedy'],
  [/\b(slice of life|everyday life|cozy|cafe|coffee shop)\b/i, 'Slice of Life'],
  [/\b(military|soldiers?|mercenar\w*|squad|warfare)\b/i, 'Military'],
  [/\b(mytholog\w*|goddess|olymp\w*|pantheon|deity)\b/i, 'Mythology'],
  [/\b(steampunk|clockwork|airships?)\b/i, 'Steampunk'],
  [/\b(thriller|spy|espionage|heist|assassins?)\b/i, 'Thriller'],
  [/\b(drama|tragedy)\b/i, 'Drama']
]

export interface Taste {
  genres: { tag: string; score: number }[]
  /** Chub projects the user imported recently (numeric id + title) — "similar to" seeds. */
  seeds: { id: string; title: string }[]
  /** Chub items already in Stitch (not recommended again). */
  have: Set<string>
}

function canonical(tag: string): string | null {
  const t = tag.trim()
  if (!t) return null
  for (const [re, name] of GENRES) if (re.test(t)) return name
  return null
}

/** What the user plays: genres from their stories' tags and words (recent adventures count most). */
export function taste(): Taste {
  const scores = new Map<string, number>()
  const add = (tag: string, w: number): void => void scores.set(tag, (scores.get(tag) ?? 0) + w)
  const seeds: { id: string; title: string; at: number }[] = []
  const have = new Set<string>()
  const month = Date.now() - 30 * 86400_000
  const docs: { doc: Scenario | Adventure; w: number; at: number }[] = []
  for (const s of db('scenarios').list()) if (!s.parentId) docs.push({ doc: s, w: s.updatedAt > month ? 1.5 : 1, at: s.updatedAt })
  for (const a of db('adventures').list()) docs.push({ doc: a, w: a.lastPlayedAt > month ? 3 : 1.5, at: a.lastPlayedAt })
  for (const { doc, w, at } of docs) {
    for (const t of doc.tags ?? []) {
      const c = canonical(t)
      if (c) add(c, 2 * w)
    }
    const text = `${doc.title}\n${doc.description}\n${doc.plot?.plotEssentials?.slice(0, 1500) ?? ''}`
    for (const [re, name] of GENRES) if (re.test(text)) add(name, w)
    if (doc.chub?.fullPath) {
      have.add(doc.chub.fullPath.toLowerCase())
      if (doc.chub.id) seeds.push({ id: doc.chub.id, title: doc.title, at })
    }
  }
  for (const c of db('characters').list()) {
    if (c.chub?.fullPath) {
      have.add(c.chub.fullPath.toLowerCase())
      if (c.chub.id) seeds.push({ id: c.chub.id, title: c.name, at: c.updatedAt })
    }
  }
  const genres = [...scores.entries()].map(([tag, score]) => ({ tag, score })).sort((a, b) => b.score - a.score)
  const uniq = new Map<string, { id: string; title: string; at: number }>()
  for (const s of seeds.sort((a, b) => b.at - a.at)) if (!uniq.has(s.id)) uniq.set(s.id, s)
  return { genres, seeds: [...uniq.values()].slice(0, 3).map(({ id, title }) => ({ id, title })), have }
}

async function similar(id: string, per: number): Promise<ChubItem[]> {
  const off = String(!nsfwAllowed())
  const r = await getJson<{ nodes?: Obj[] }>(`${hosts().api}/api/projects/similar/${encodeURIComponent(id)}/true/${off}`)
  return (r.nodes ?? []).slice(0, per).map((n) => itemFromNode(n))
}

interface Source {
  reason: string
  run: () => Promise<ChubItem[]>
}

const cache = new Map<string, { at: number; page: ChubPage }>()
const TTL = 30 * 60_000

export async function recommended(opts: { for: 'stories' | 'characters'; kind?: ChubKind; limit?: number; page?: number }): Promise<ChubPage> {
  const page = Math.max(1, Math.round(opts.page ?? 1))
  const limit = Math.max(4, Math.min(60, Math.round(opts.limit ?? 24)))
  const kind: ChubKind = opts.kind && opts.kind !== 'chat' ? opts.kind : 'character'
  const t = taste()
  const nsfw = nsfwAllowed()
  const top = t.genres.slice(0, 3).map((g) => g.tag)
  const key = JSON.stringify([opts.for, kind, page, limit, nsfw, top, t.seeds.map((s) => s.id)])
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL) return hit.page
  const per = Math.max(4, Math.ceil(limit / 3))
  const q = (extra: Partial<ChubSearch>): (() => Promise<ChubItem[]>) => async () => (await search({ kind, page, perPage: per, minTokens: 200, ...extra })).items
  const sources: Source[] = []
  const stories = opts.for === 'stories' && kind === 'character'
  for (const g of top) {
    if (stories) sources.push({ reason: `A ${g.toLowerCase()} scenario, like your stories`, run: q({ tags: [g, 'Scenario'], sort: 'top' }) })
    sources.push({ reason: `Fits your ${g.toLowerCase()} stories`, run: q({ tags: [g], sort: 'trending' }) })
  }
  if (kind === 'character') for (const s of t.seeds.slice(0, 2)) sources.push({ reason: `Like “${s.title}”`, run: () => similar(s.id, per) })
  if (stories) sources.push({ reason: 'Trending scenario on Chub', run: q({ tags: ['Scenario'], sort: 'trending' }) })
  sources.push({ reason: 'Trending on Chub', run: q({ sort: 'trending' }) })
  // Nothing fits (brand-new user, or trending came back empty): the all-time favourites.
  sources.push({ reason: stories ? 'Popular scenario on Chub' : 'Popular on Chub', run: q(stories ? { tags: ['Scenario'], sort: 'top' } : { sort: 'top' }) })

  const results = await Promise.allSettled(sources.map((s) => s.run()))
  const firstError = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason
  if (results.every((r) => r.status === 'rejected')) throw firstError instanceof Error ? firstError : new ChubError('Chub recommendations aren’t available right now.')
  // Round robin across sources so every reason shows up near the top.
  const lists = results.map((r, i) => (r.status === 'fulfilled' ? r.value.map((item) => ({ ...item, reason: sources[i].reason })) : []))
  const seen = new Set<string>()
  const items: ChubItem[] = []
  for (let round = 0; items.length < limit && lists.some((l) => l.length > round); round++) {
    for (const l of lists) {
      const it = l[round]
      if (!it || items.length >= limit) continue
      const k = `${it.kind}:${it.id || it.fullPath}`
      if (seen.has(k) || t.have.has(it.fullPath.toLowerCase())) continue
      if (!nsfw && looksNsfw(it)) continue
      seen.add(k)
      items.push(it)
    }
  }
  const out: ChubPage = { items, page, hasMore: lists.some((l) => l.length >= per) }
  if (items.length) cache.set(key, { at: Date.now(), page: out })
  return out
}

/** Stories changed a lot / NSFW switched: start over. */
export function clearRecommendations(): void {
  cache.clear()
}
