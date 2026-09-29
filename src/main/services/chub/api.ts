// Chub's API as Stitch uses it: search (every filter /search honours), details (full card from the project
// definition — the CDN's card PNG can be older than the definition —, linked lorebooks, gallery), the signed-in
// user's own items / favourites / chats, public chats, presets, stages (listed only: they are JavaScript Stitch
// can't run), favourites and uploads. NSFW is filtered at the request (nsfw / nsfl off, NSFW tags excluded) and
// again on arrival (tags, flags and obvious words), so blocked NSFW never reaches the UI.
import { isNsfwTagName } from '@shared/chub'
import type { CharacterBook, ChubDetails, ChubItem, ChubKind, ChubPage, ChubPreset, ChubSearch, ChubTag, ChubUploadMeta, TavernCard } from '@shared/chub'
import { cardFromChubNode, readBook, readPreset } from './cards'
import { ChubError, authedBase, chubFetch, errorDetail, getJson, hosts } from './http'
import { chubState } from './state'
import { signedIn } from './auth'
import { markdownText, plainText } from './text'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined)
const time = (v: unknown): number | undefined => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : undefined
}

export const NAMESPACE: Record<Exclude<ChubKind, 'chat'>, string> = { character: 'characters', lorebook: 'lorebooks', preset: 'presets', stage: 'extensions' }

export function kindOfSpace(space: string): ChubKind {
  if (space === 'lorebooks') return 'lorebook'
  if (space === 'presets') return 'preset'
  if (space === 'extensions' || space === 'stages') return 'stage'
  return 'character'
}

/** 'lorebooks/author/slug' or 'author/slug' → the pieces (the namespace comes from the kind). */
export function splitPath(fullPath: string): { author: string; slug: string; path: string } {
  const parts = fullPath
    .trim()
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/[?#].*$/, '')
    .split('/')
    .filter(Boolean)
    .map((p) => decodeURIComponent(p))
  while (parts.length > 2 && ['characters', 'character', 'lorebooks', 'lorebook', 'presets', 'preset', 'extensions', 'stages', 'stage', 'chats'].includes(parts[0].toLowerCase())) parts.shift()
  if (parts.length < 2) throw new ChubError(`“${fullPath}” isn’t a Chub address (author/name).`)
  const [author, slug] = parts.slice(-2)
  return { author, slug, path: `${author}/${slug}` }
}

export function pageUrl(kind: ChubKind, fullPath: string): string {
  const web = hosts().web
  if (kind === 'chat') return `${web}/chats/${encodeURIComponent(fullPath)}`
  const seg = kind === 'stage' ? 'extensions' : NAMESPACE[kind]
  return `${web}/${seg}/${splitPath(fullPath).path.split('/').map(encodeURIComponent).join('/')}`
}

// ─── NSFW ────────────────────────────────────────────────────────────────────

/** Tags excluded at the request while NSFW is blocked. */
export const NSFW_TAGS = ['NSFW', 'NSFL', 'Explicit', 'Smut', 'Hentai', 'Porn', 'Erotica', 'Sex', 'Fetish', 'Lewd', 'Gore']
const NSFW_TAG_SET = new Set(NSFW_TAGS.map((t) => t.toLowerCase()).concat(['r18', 'r-18', '18+', 'nsfl', 'sexual', 'kink', 'bdsm', 'vore', 'guro']))
const NSFW_WORDS = /\b(nsfw|nsfl|smut\w*|porn\w*|hentai|erotic\w*|fetish\w*|lewd\w*|r-?18|18\+|sex|sexual|kinks?|kinky|bdsm|nude|naked|vore|guro)\b/i

export function isNsfwTag(t: string): boolean {
  return NSFW_TAG_SET.has(t.trim().toLowerCase())
}

/** NSFW shown: the user switched it on in Stitch and the account (when known) allows it. */
export function nsfwAllowed(): boolean {
  const s = chubState()
  return s.nsfw && (!signedIn() || s.accountNsfw !== false)
}

export function looksNsfw(i: Pick<ChubItem, 'name' | 'tagline' | 'tags' | 'nsfw'> & { description?: string }): boolean {
  if (i.nsfw) return true
  if (i.tags.some(isNsfwTag)) return true
  return NSFW_WORDS.test(`${i.name}\n${i.tagline ?? ''}`)
}

// ─── Items ───────────────────────────────────────────────────────────────────

function tokensOf(node: Obj): number | undefined {
  const n = num(node.nTokens)
  if (n !== undefined) return n
  const label = Array.isArray(node.labels) ? (node.labels as Obj[]).find((l) => isObj(l) && l.title === 'TOKEN_COUNTS') : undefined
  try {
    return label ? num((JSON.parse(str(label.description)) as Obj).total) : undefined
  } catch {
    return undefined
  }
}

/** A search / project node → ChubItem (fullPath without the namespace). */
export function itemFromNode(node: Obj, kindHint?: ChubKind): ChubItem {
  const kind = kindHint ?? kindOfSpace(str(node.projectSpace))
  const raw = str(node.fullPath) || str((node.definition as Obj | undefined)?.full_path)
  let fullPath = raw
  try {
    fullPath = splitPath(raw).path
  } catch {
    /* keep */
  }
  const tags = Array.isArray(node.topics) ? (node.topics as unknown[]).filter((t): t is string => typeof t === 'string') : []
  const def = isObj(node.definition) ? node.definition : null
  const linked = Array.isArray(node.related_lorebooks) ? (node.related_lorebooks as unknown[]).filter((x) => (num(x) ?? 0) > 0 || isObj(x)) : []
  const greetings = def && Array.isArray(def.alternate_greetings) ? 1 + def.alternate_greetings.length : undefined
  const item: ChubItem = {
    kind,
    id: str(node.id),
    fullPath,
    name: str(node.name) || str(def?.name) || fullPath,
    tagline: plainText(str(node.tagline), 200) || undefined,
    description: plainText(str(node.description), 320) || undefined,
    avatarUrl: str(node.avatar_url) || str(def?.avatar) || undefined,
    tags,
    nsfw: tags.some((t) => /^nsf[wl]$/i.test(t)) || node.nsfw_image === true,
    author: fullPath.split('/')[0] ?? '',
    stars: num(node.starCount),
    downloads: num(node.starCount),
    rating: num(node.rating),
    ratingCount: num(node.ratingCount),
    favorites: num(node.n_favorites),
    tokens: tokensOf(node),
    chats: num(node.nChats),
    createdAt: time(node.createdAt),
    updatedAt: time(node.lastActivityAt) ?? time(node.createdAt),
    hasLorebook: linked.length > 0 || (def ? isObj(def.embedded_lorebook) && Array.isArray((def.embedded_lorebook as Obj).entries) && ((def.embedded_lorebook as Obj).entries as unknown[]).length > 0 : undefined) || undefined,
    hasGallery: node.hasGallery === true || undefined,
    greetings,
    favorited: node.is_favorite === true || undefined,
    url: ''
  }
  item.url = fullPath.includes('/') ? pageUrl(kind, fullPath) : undefined
  return item
}

// ─── Search ──────────────────────────────────────────────────────────────────

const SORTS: Record<NonNullable<ChubSearch['sort']>, string> = {
  trending: 'trending_downloads',
  new: 'created_at',
  top: 'default',
  rating: 'rating',
  downloads: 'download_count',
  favorites: 'n_favorites',
  activity: 'last_activity_at',
  tokens: 'n_tokens'
}

function clean(list: string[] | undefined): string[] {
  return [...new Set((list ?? []).map((t) => t.trim()).filter(Boolean))]
}

/** The /search query for a ChubSearch (exported for tests). */
export function searchParams(q: ChubSearch, nsfwOk: boolean, me?: string): URLSearchParams {
  const kind = q.kind === 'chat' ? 'character' : q.kind
  const per = Math.min(100, Math.max(1, Math.round(q.perPage ?? 24)))
  const p = new URLSearchParams()
  p.set('first', String(per))
  p.set('page', String(Math.max(1, Math.round(q.page ?? 1))))
  p.set('namespace', NAMESPACE[kind])
  if (q.query?.trim()) p.set('search', q.query.trim())
  const nsfw = q.nsfw === undefined ? nsfwOk : q.nsfw && nsfwOk
  p.set('nsfw', String(nsfw))
  p.set('nsfl', String(nsfw && !!q.nsfl))
  const exclude = clean([...(q.excludeTags ?? []), ...(nsfw ? [] : NSFW_TAGS)])
  const tags = clean(q.tags).filter((t) => nsfw || !isNsfwTag(t))
  if (tags.length) p.set('tags', tags.join(','))
  if (exclude.length) p.set('exclude_tags', exclude.join(','))
  if (q.anyTags && tags.length > 1) p.set('inclusive_or', 'true')
  p.set('sort', SORTS[q.sort ?? 'top'] ?? 'default')
  p.set('asc', String(!!q.asc))
  p.set('include_forks', 'true')
  if (q.minTokens) p.set('min_tokens', String(Math.round(q.minTokens)))
  if (q.maxTokens) p.set('max_tokens', String(Math.round(q.maxTokens)))
  if (q.hasLorebook) p.set('require_lore', 'true')
  if (q.hasGreetings) p.set('require_alternate_greetings', 'true')
  if (q.hasGallery) p.set('require_images', 'true')
  if (q.hasExamples) p.set('require_example_dialogues', 'true')
  if (q.hasSystemPrompt) p.set('require_custom_prompt', 'true')
  if (q.maxDaysAgo) p.set('max_days_ago', String(Math.round(q.maxDaysAgo)))
  if (q.author?.trim()) p.set('username', q.author.trim())
  if (q.favorites) p.set('my_favorites', 'true')
  if (q.mine && me) {
    p.set('username', me)
    p.set('only_mine', 'all')
    p.set('exclude_mine', 'false')
  }
  p.set('count', 'true')
  return p
}

/** Items that may be shown: blocked NSFW is filtered again on arrival. */
function allowed(items: ChubItem[], nsfwShown: boolean): ChubItem[] {
  return nsfwShown ? items : items.filter((i) => !looksNsfw(i))
}

/**
 * Chub answers at most 100 000 results per search (deeper pages come back empty), and its "trending" sort only
 * covers recent cards. So every search pages normally up to that cap, then — when the search really has more —
 * continues through creation-date windows (min_days_ago / max_days_ago, halved while a window is itself capped),
 * the same sort inside each window, skipping cards this search already delivered. That makes every card that
 * matches reachable, however many there are. The state rides in `ChubPage.cursor`.
 */
const CAP = 100_000
interface Cursor {
  /** Search session (the ids it delivered). */
  s?: string
  /** Page within the current segment. */
  p: number
  /** Creation-date window in days ago: [lo, hi]. Unset = the plain search. */
  w?: { lo: number; hi: number }
}
const sessions = new Map<string, { seen: Set<string>; at: number }>()
let oldest: { days: number; at: number } | null = null

const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url')
function decodeCursor(s: string | undefined): Cursor | null {
  if (!s) return null
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Cursor
    return typeof c.p === 'number' ? c : null
  } catch {
    return null
  }
}

function session(id?: string): { id: string; seen: Set<string> } {
  const now = Date.now()
  for (const [k, v] of sessions) if (now - v.at > 3600_000) sessions.delete(k)
  let key = id && sessions.has(id) ? id : undefined
  if (!key) {
    key = Math.random().toString(36).slice(2, 10)
    sessions.set(key, { seen: new Set(), at: now })
    while (sessions.size > 24) sessions.delete(sessions.keys().next().value!)
  }
  const s = sessions.get(key)!
  s.at = now
  return { id: key, seen: s.seen }
}

/** Age in days of the oldest card on Chub (where the date windows stop). */
async function oldestDays(base: string): Promise<number> {
  if (oldest && Date.now() - oldest.at < 24 * 3600_000) return oldest.days
  let days = 3650
  try {
    const p = new URLSearchParams({ first: '1', page: '1', namespace: 'characters', sort: 'created_at', asc: 'true', nsfw: 'true', nsfl: 'true', include_forks: 'true' })
    const r = await getJson<{ data?: { nodes?: Obj[] } }>(`${base}/search?${p}`)
    const n = r.data?.nodes?.[0]
    const at = n ? Date.parse(str(n.createdAt ?? n.created_at)) : NaN
    if (Number.isFinite(at)) days = Math.ceil((Date.now() - at) / 86_400_000) + 2
  } catch {
    /* keep the generous default */
  }
  oldest = { days, at: Date.now() }
  return days
}

export async function search(q: ChubSearch): Promise<ChubPage> {
  if (q.kind === 'chat') return searchChats(q)
  const page = Math.max(1, Math.round(q.page ?? 1))
  const per = Math.min(100, Math.max(1, Math.round(q.perPage ?? 24)))
  const nsfwOk = nsfwAllowed()
  const shown = q.nsfw === undefined ? nsfwOk : q.nsfw && nsfwOk
  const needAuth = !!(q.mine || q.favorites)
  if (needAuth && !signedIn()) throw new ChubError('Sign in to Chub to see your own items and favourites.', 401, 'auth')
  const me = chubState().user?.name
  if (q.mine && !me) throw new ChubError('Chub didn’t say which account you’re signed in with — sign in again.', 401, 'auth')
  const base = needAuth || signedIn() ? authedBase() : hosts().api
  const toItems = (nodes: Obj[]): ChubItem[] =>
    allowed(
      nodes.map((n) => {
        const it = itemFromNode(n, q.kind)
        if (q.hasLorebook) it.hasLorebook = true
        if (q.hasGreetings && !it.greetings) it.greetings = 2
        return it
      }),
      shown
    )
  const fetchPage = async (p: number, w?: Cursor['w']): Promise<{ nodes: Obj[]; count?: number }> => {
    const params = searchParams({ ...q, page: p, perPage: per }, nsfwOk, me)
    if (w) {
      if (w.lo > 0) params.set('min_days_ago', String(w.lo))
      params.set('max_days_ago', String(w.hi))
    }
    const data = await getJson<{ data?: { nodes?: Obj[]; count?: number } }>(`${base}/search?${params}`, { auth: needAuth ? 'require' : signedIn() })
    return { nodes: (data.data?.nodes ?? []).filter(isObj), count: num(data.data?.count) }
  }

  const cur: Cursor = decodeCursor(q.cursor) ?? { p: page }
  // ── The plain search, up to Chub's cap.
  if (!cur.w) {
    const { nodes, count } = await fetchPage(cur.p)
    const capped = count !== undefined && count >= CAP
    const ses = capped || cur.s ? session(cur.s) : null
    if (ses) for (const n of nodes) ses.seen.add(str(n.id))
    const items = toItems(nodes)
    const last = nodes.length < per || (count !== undefined && cur.p * per >= count)
    let next: Cursor | undefined
    if (!last) next = { s: ses?.id, p: cur.p + 1 }
    // More than Chub pages through: carry on in creation-date windows (newest first). The user's own items and
    // favourites never get that big.
    else if (capped && !q.mine && !q.favorites) next = { s: ses!.id, p: 1, w: { lo: 0, hi: Math.min(30, q.maxDaysAgo ?? 30) } }
    return { items, page, hasMore: !!next, total: count, totalCapped: capped || undefined, cursor: next ? encodeCursor(next) : undefined }
  }

  // ── Date windows past the cap.
  const ses = session(cur.s)
  const stop = Math.min(await oldestDays(base), q.maxDaysAgo ?? Infinity)
  let w = { ...cur.w }
  let p = cur.p
  const out: Obj[] = []
  for (let tries = 0; tries < 8 && w.lo < stop; tries++) {
    const { nodes, count } = await fetchPage(p, w)
    const span = w.hi - w.lo
    // Still more than Chub pages through: narrow the window (from its start) and try again.
    if (count !== undefined && count >= CAP && span > 1 && p === 1) {
      w = { lo: w.lo, hi: w.lo + Math.max(1, Math.floor(span / 2)) }
      continue
    }
    for (const n of nodes) {
      const id = str(n.id)
      if (ses.seen.has(id)) continue
      ses.seen.add(id)
      out.push(n)
    }
    const done = nodes.length < per || (count !== undefined && p * per >= Math.min(count, CAP))
    if (done) {
      // Next window: wider when this one was small.
      const nextSpan = count !== undefined && count < 20_000 ? Math.min(365, span * 2) : span
      w = { lo: w.hi, hi: Math.min(w.hi + nextSpan, stop) }
      p = 1
    } else p++
    if (out.length >= Math.min(per, 12)) break
  }
  const more = w.lo < stop
  const next: Cursor | undefined = more ? { s: ses.id, p, w } : undefined
  return { items: toItems(out), page, hasMore: more, totalCapped: true, cursor: next ? encodeCursor(next) : undefined }
}

// ─── Project details ─────────────────────────────────────────────────────────

/** GET a project with its full definition (the signed-in token goes along so private / own items open). */
export async function fetchNode(kind: Exclude<ChubKind, 'chat'>, fullPath: string): Promise<Obj> {
  const { path } = splitPath(fullPath)
  const base = signedIn() ? authedBase() : hosts().api
  const r = await getJson<{ node?: Obj }>(`${base}/api/${NAMESPACE[kind]}/${path.split('/').map(encodeURIComponent).join('/')}?full=true`, { auth: signedIn() })
  if (!isObj(r.node)) throw new ChubError('Chub answered without the item.', 0, 'notfound')
  return r.node
}

/** A project by numeric id (linked lorebooks, stage links). */
export async function fetchNodeById(kind: Exclude<ChubKind, 'chat'>, id: number | string, full = true): Promise<Obj | null> {
  try {
    const base = signedIn() ? authedBase() : hosts().api
    const r = await getJson<{ node?: Obj }>(`${base}/api/${NAMESPACE[kind]}/${encodeURIComponent(String(id))}${full ? '?full=true' : ''}`, { auth: signedIn() })
    return isObj(r.node) ? r.node : null
  } catch {
    return null
  }
}

function linkedIds(node: Obj, key: 'related_lorebooks' | 'related_characters'): (number | string)[] {
  const out: (number | string)[] = []
  const add = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const x of list) {
      const id = isObj(x) ? (num(x.id) ?? str(x.path) ?? str(x.fullPath)) : num(x)
      if ((typeof id === 'number' && id > 0) || (typeof id === 'string' && id.includes('/'))) if (!out.includes(id)) out.push(id)
    }
  }
  add(node[key])
  const def = isObj(node.definition) ? node.definition : null
  const chub = def && isObj(def.extensions) && isObj(def.extensions.chub) ? def.extensions.chub : null
  if (chub) add(chub[key])
  return out
}

/** Lorebooks a character links to on Chub (up to `max`), with their books. */
export async function linkedLorebooks(node: Obj, max = 6): Promise<{ item: ChubItem; book: CharacterBook }[]> {
  const out: { item: ChubItem; book: CharacterBook }[] = []
  for (const id of linkedIds(node, 'related_lorebooks').slice(0, max)) {
    const n = typeof id === 'number' ? await fetchNodeById('lorebook', id) : await fetchNode('lorebook', id).catch(() => null)
    if (!n) continue
    const b = readBook({ node: n })
    if (b) out.push({ item: itemFromNode(n, 'lorebook'), book: b.book })
  }
  return out
}

async function gallery(node: Obj): Promise<string[] | undefined> {
  if (node.hasGallery !== true) return undefined
  try {
    const r = await getJson<{ nodes?: Obj[] }>(`${hosts().api}/api/gallery/project/${encodeURIComponent(str(node.id))}?nsfw=${nsfwAllowed()}&page=1&limit=24`)
    const urls = (r.nodes ?? []).filter(isObj).map((g) => str(g.primary_image_path) || str(g.image_url) || str(g.url)).filter((u) => /^https:\/\//i.test(u))
    return urls.length ? urls : undefined
  } catch {
    return undefined
  }
}

export interface FullDetails extends ChubDetails {
  node?: Obj
}

export async function details(kind: ChubKind, fullPath: string): Promise<FullDetails> {
  if (kind === 'chat') return chatDetails(fullPath)
  const node = await fetchNode(kind, fullPath)
  const item = itemFromNode(node, kind)
  const long = markdownText(str(node.description) || str((node.definition as Obj | undefined)?.description))
  const out: FullDetails = { item, node, longDescription: long || undefined }
  if (kind === 'character') {
    const card = cardFromChubNode(node)
    if (card) {
      out.card = card
      out.book = card.data.character_book
      item.greetings = 1 + card.data.alternate_greetings.length
    }
    const [linked, pics] = await Promise.all([linkedLorebooks(node), gallery(node)])
    if (linked.length) out.lorebooks = linked.map((l) => l.item)
    out.gallery = pics
    item.hasLorebook = !!(out.book?.entries.length || linked.length) || undefined
  } else if (kind === 'lorebook') {
    out.book = readBook({ node })?.book
  } else if (kind === 'preset') {
    out.preset = readPreset({ node }, item.name)?.preset
  } else if (kind === 'stage') {
    const linked: ChubItem[] = []
    for (const id of linkedIds(node, 'related_characters').slice(0, 8)) {
      const n = typeof id === 'number' ? await fetchNodeById('character', id, false) : await fetchNode('character', id).catch(() => null)
      if (n) linked.push(itemFromNode(n, 'character'))
    }
    for (const id of linkedIds(node, 'related_lorebooks').slice(0, 8)) {
      const n = typeof id === 'number' ? await fetchNodeById('lorebook', id, false) : null
      if (n) linked.push(itemFromNode(n, 'lorebook'))
    }
    out.stage = { description: long || undefined, linked }
  }
  return out
}

/** The item's picture: the full-size card PNG for characters (its text chunks are ignored — the definition is newer), else the avatar. */
export async function downloadPicture(node: Obj, kind: ChubKind): Promise<{ data: Buffer; ext: string } | null> {
  const urls = [kind === 'character' ? str(node.max_res_url) : '', str(node.avatar_url)].filter((u) => /^https:\/\//i.test(u) || /^http:\/\/127\.0\.0\.1/.test(u))
  for (const u of urls) {
    try {
      const r = await chubFetch(u, { accept: 'image/*', maxBytes: 40 * 1024 * 1024, timeoutMs: 60_000 })
      if (r.status !== 200 || !r.buf.length) continue
      const b = r.buf
      const ext = b[0] === 0x89 && b[1] === 0x50 ? 'png' : b[0] === 0xff && b[1] === 0xd8 ? 'jpg' : b.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : b.toString('latin1', 0, 3) === 'GIF' ? 'gif' : ''
      if (ext) return { data: b, ext }
    } catch {
      /* next */
    }
  }
  return null
}

// ─── Chats ───────────────────────────────────────────────────────────────────

function chatItem(c: Obj): ChubItem {
  const ch = isObj(c.characters) ? c.characters : isObj(c.character) ? c.character : null
  const charName = ch ? str(ch.name) || str(ch.project_name) : ''
  const id = str(c.id)
  const nsfw = c.nsfw_image === true
  return {
    kind: 'chat',
    id,
    fullPath: id,
    name: str(c.name) || (charName ? `Chat with ${charName}` : `Chat ${id}`),
    tagline: plainText(str(c.summary) || str(c.description), 200) || undefined,
    avatarUrl: (ch && str(ch.avatar)) || str(c.primary_image_path) || undefined,
    tags: [],
    nsfw,
    author: '',
    character: ch ? str(ch.full_path) || undefined : undefined,
    messages: num(c.chat_count),
    createdAt: time(c.created_at),
    updatedAt: time(c.updated_at),
    url: pageUrl('chat', id)
  }
}

async function searchChats(q: ChubSearch): Promise<ChubPage> {
  const page = Math.max(1, Math.round(q.page ?? 1))
  const per = Math.min(100, Math.max(1, Math.round(q.perPage ?? 24)))
  const nsfwOk = nsfwAllowed()
  let list: Obj[] = []
  let total: number | undefined
  if (q.character) {
    const { path } = splitPath(q.character)
    const r = await getJson<{ chats?: Obj[]; total?: number }>(`${hosts().api}/api/core/chats/${path.split('/').map(encodeURIComponent).join('/')}/public`)
    list = (r.chats ?? []).filter(isObj)
    total = list.length
    list = list.slice((page - 1) * per, page * per)
  } else {
    if (!signedIn()) throw new ChubError('Sign in to Chub to see your chats.', 401, 'auth')
    const p = new URLSearchParams({ limit: String(per), offset: String((page - 1) * per), sort_by: 'updated_at', count: 'true' })
    if (q.query?.trim()) p.set('search', q.query.trim())
    const r = await getJson<Obj>(`${authedBase()}/api/core/chats?${p}`, { auth: 'require' })
    const arr = Array.isArray(r) ? r : Array.isArray(r.chats) ? r.chats : Array.isArray(r.results) ? r.results : Array.isArray(r.data) ? r.data : []
    list = (arr as unknown[]).filter(isObj)
    total = num(r.count) ?? num(r.total)
  }
  const items = list.map(chatItem).filter((i) => nsfwOk || !i.nsfw)
  return { items, page, hasMore: total !== undefined ? page * per < total : list.length >= per, total }
}

interface ChatMessage {
  id: number
  parent_id?: number | null
  is_bot?: boolean
  is_main?: boolean
  message?: string | null
  speaker_id?: number
}

/** The main branch of a chat tree, each message with its siblings (regenerations / swipes). */
export function mainPath(messages: ChatMessage[]): { msg: ChatMessage; siblings: ChatMessage[] }[] {
  const byId = new Map(messages.map((m) => [m.id, m]))
  const kids = new Map<number, ChatMessage[]>()
  const roots: ChatMessage[] = []
  for (const m of messages) {
    const p = m.parent_id ?? null
    if (p === null || !byId.has(p)) roots.push(m)
    else kids.set(p, [...(kids.get(p) ?? []), m])
  }
  const order = (l: ChatMessage[]): ChatMessage[] => [...l].sort((a, b) => a.id - b.id)
  const pick = (l: ChatMessage[]): ChatMessage | undefined => l.find((m) => m.is_main) ?? l[0]
  const out: { msg: ChatMessage; siblings: ChatMessage[] }[] = []
  let level = order(roots)
  let cur = pick(level)
  const seen = new Set<number>()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    out.push({ msg: cur, siblings: level })
    level = order(kids.get(cur.id) ?? [])
    cur = pick(level)
  }
  return out
}

export async function chatDetails(id: string): Promise<FullDetails> {
  if (!/^\d+$/.test(id.trim())) throw new ChubError('That isn’t a Chub chat id.')
  const base = signedIn() ? authedBase() : hosts().api
  const r = await getJson<Obj>(`${base}/api/core/chats/v2/${encodeURIComponent(id.trim())}?include_messages=true&include_config=false&include_meta=true`, { auth: signedIn() })
  const chat = isObj(r.chat) ? r.chat : {}
  const raw = isObj(r.chatMessages) ? Object.values(r.chatMessages) : Array.isArray(r.chatMessages) ? r.chatMessages : Array.isArray(r.messages) ? r.messages : []
  const messages = (raw as unknown[]).filter(isObj).map((m) => ({ ...(m as unknown as ChatMessage), id: num(m.id) ?? 0, parent_id: m.parent_id === null || m.parent_id === undefined ? null : (num(m.parent_id) ?? null) }))
  const path = mainPath(messages)
  // Chub leaves long messages out of the tree: their text comes from /messages/content (a read, sent as POST).
  const missing = path.flatMap((p) => p.siblings).filter((m) => m.message === null || m.message === undefined).map((m) => m.id)
  for (let i = 0; i < missing.length; i += 50) {
    const ids = missing.slice(i, i + 50)
    try {
      const res = await chubFetch(`${base}/api/core/chats/v2/${encodeURIComponent(id.trim())}/messages/content`, { method: 'POST', json: { ids }, auth: signedIn() })
      if (res.status !== 200) break
      const j = res.json<Obj>()
      const got = isObj(j.messages) ? j.messages : Array.isArray(j.messages) ? Object.fromEntries((j.messages as Obj[]).filter(isObj).map((m) => [str(m.id), m.message ?? m.content])) : isObj(j) ? j : {}
      for (const m of messages) {
        const v = got[String(m.id)]
        if (typeof v === 'string') m.message = v
      }
    } catch {
      break
    }
  }
  const ch = isObj(chat.characters) ? chat.characters : null
  const charName = ch ? str(ch.name) || 'Character' : 'Character'
  const lines = path
    .filter((p) => typeof p.msg.message === 'string')
    .map((p) => ({
      role: (p.msg.is_bot ? 'character' : 'user') as 'character' | 'user',
      name: p.msg.is_bot ? charName : undefined,
      text: p.msg.message as string
    }))
  const item = chatItem(chat)
  return { item, messages: lines, node: { chat, path: path.map((p) => ({ id: p.msg.id, bot: !!p.msg.is_bot, text: p.msg.message ?? '', alternates: p.siblings.filter((s) => s !== p.msg && typeof s.message === 'string').map((s) => s.message as string) })) } }
}

// ─── Account actions ─────────────────────────────────────────────────────────

async function projectId(kind: Exclude<ChubKind, 'chat'>, fullPath: string): Promise<number> {
  const n = await fetchNode(kind, fullPath)
  const id = num(n.id)
  if (!id) throw new ChubError('Chub didn’t say which item that is.')
  return id
}

export async function favorite(kind: ChubKind, fullPath: string, on: boolean): Promise<void> {
  if (kind === 'chat') throw new ChubError('Chats can’t be favourited.')
  if (!signedIn()) throw new ChubError('Sign in to Chub to favourite.', 401, 'auth')
  const id = /^\d+$/.test(fullPath) ? Number(fullPath) : await projectId(kind, fullPath)
  const r = await chubFetch(`${authedBase()}/api/favorites/${id}`, { method: on ? 'POST' : 'DELETE', auth: 'require' })
  if (r.status < 200 || r.status >= 300) throw new ChubError(`Chub: ${errorDetail(r)}`, r.status)
}

async function uploadImage(png: Buffer | undefined): Promise<string | null> {
  if (!png) return null
  const r = await chubFetch(`${authedBase()}/api/gallery/upload`, {
    method: 'POST',
    auth: 'require',
    timeoutMs: 120_000,
    json: { primary_character_id: null, lorebook_id: null, image: `data:image/png;base64,${png.toString('base64')}`, secondary_character_ids: [], make_description: false }
  })
  if (r.status < 200 || r.status >= 300) throw new ChubError(`Chub didn’t take the picture: ${errorDetail(r)}`, r.status)
  const path = r.json<Obj>().primary_image_path
  return typeof path === 'string' && path ? path : null
}

function createdPath(r: Obj): string {
  const p = str(r.path_with_namespace) || str(r.fullPath) || str(r.full_path) || (isObj(r.node) ? str(r.node.fullPath) : '')
  return p
}

async function itemAfterUpload(kind: Exclude<ChubKind, 'chat'>, fullPath: string, fallback: Partial<ChubItem>): Promise<ChubItem> {
  try {
    return itemFromNode(await fetchNode(kind, fullPath), kind)
  } catch {
    const path = (() => {
      try {
        return splitPath(fullPath).path
      } catch {
        return fullPath
      }
    })()
    return { kind, id: '', fullPath: path, name: fallback.name ?? path, tags: fallback.tags ?? [], nsfw: !!fallback.nsfw, author: path.split('/')[0] ?? '', url: path.includes('/') ? pageUrl(kind, path) : undefined, tagline: fallback.tagline }
  }
}

/** Create or update a character on the signed-in account (Chub's own editor's request). */
export async function uploadCharacter(card: TavernCard, image: Buffer | undefined, meta: ChubUploadMeta, existing?: { fullPath: string; id?: string }): Promise<ChubItem> {
  if (!signedIn()) throw new ChubError('Sign in to Chub to upload.', 401, 'auth')
  const d = card.data
  const avatar = await uploadImage(image)
  const ext = { ...(d.extensions ?? {}) } as Obj
  // The source item's Chub record belongs to that item, not to a new upload.
  if (!existing) delete ext.chub
  const book = d.character_book && d.character_book.entries.length ? d.character_book : null
  const body: Obj = {
    name: meta.name?.trim() || d.name,
    in_chat_name: d.name,
    tagline: meta.tagline ?? '',
    description: d.creator_notes,
    personality: d.description,
    tavern_personality: d.personality,
    scenario: d.scenario,
    first_message: d.first_mes,
    example_dialogs: d.mes_example,
    system_prompt: d.system_prompt,
    post_history_instructions: d.post_history_instructions,
    alternate_greetings: d.alternate_greetings,
    tags: meta.tags.length ? meta.tags : d.tags,
    is_nsfw: meta.nsfw,
    is_public: meta.public,
    is_unlisted: !meta.public,
    extensions: ext,
    character_book: book
  }
  if (avatar) body.avatar = avatar
  let path: string
  if (existing) {
    const { path: p } = splitPath(existing.fullPath)
    if (existing.id) body.character_id = Number(existing.id)
    const r = await chubFetch(`${authedBase()}/api/core/characters/${p.split('/').map(encodeURIComponent).join('/')}`, { method: 'PUT', json: body, auth: 'require', timeoutMs: 120_000 })
    if (r.status < 200 || r.status >= 300) throw new ChubError(`Chub didn’t update it: ${errorDetail(r)}`, r.status)
    path = p
  } else {
    const r = await chubFetch(`${authedBase()}/api/core/characters`, { method: 'POST', json: body, auth: 'require', timeoutMs: 120_000 })
    const j = r.status >= 200 && r.status < 300 ? r.json<Obj>() : null
    if (!j || (j.errors !== undefined && j.errors !== null)) throw new ChubError(`Chub didn’t create it: ${j ? JSON.stringify(j.errors) : errorDetail(r)}`, r.status)
    path = createdPath(j)
    if (!path) throw new ChubError('Chub created it but didn’t say where.')
  }
  return itemAfterUpload('character', path, { name: str(body.name), tags: body.tags as string[], nsfw: meta.nsfw, tagline: meta.tagline })
}

/** Create or update a lorebook on the signed-in account. */
export async function uploadLorebook(book: CharacterBook, image: Buffer | undefined, meta: ChubUploadMeta, notes: string, existing?: { fullPath: string; id?: string }): Promise<ChubItem> {
  if (!signedIn()) throw new ChubError('Sign in to Chub to upload.', 401, 'auth')
  const avatar = await uploadImage(image)
  const body: Obj = {
    name: meta.name?.trim() || book.name || 'Lorebook',
    tagline: meta.tagline ?? '',
    creators_notes: notes,
    book,
    is_nsfw: meta.nsfw,
    is_public: meta.public,
    is_unlisted: !meta.public,
    is_anonymous: false,
    tags: meta.tags
  }
  if (avatar) body.avatar = avatar
  let path: string
  if (existing) {
    const id = existing.id ? Number(existing.id) : await projectId('lorebook', existing.fullPath)
    const r = await chubFetch(`${authedBase()}/api/core/lorebooks/${id}`, { method: 'PUT', json: body, auth: 'require', timeoutMs: 120_000 })
    if (r.status < 200 || r.status >= 300) throw new ChubError(`Chub didn’t update it: ${errorDetail(r)}`, r.status)
    path = splitPath(existing.fullPath).path
  } else {
    const r = await chubFetch(`${authedBase()}/api/core/lorebooks`, { method: 'POST', json: { ...body, version: '1.0.0', version_notes: 'Uploaded from Stitch.' }, auth: 'require', timeoutMs: 120_000 })
    const j = r.status >= 200 && r.status < 300 ? r.json<Obj>() : null
    if (!j || (j.errors !== undefined && j.errors !== null)) throw new ChubError(`Chub didn’t create it: ${j ? JSON.stringify(j.errors) : errorDetail(r)}`, r.status)
    path = createdPath(j)
    if (!path) throw new ChubError('Chub created it but didn’t say where.')
  }
  return itemAfterUpload('lorebook', path, { name: str(body.name), tags: meta.tags, nsfw: meta.nsfw, tagline: meta.tagline })
}

// ─── Presets ─────────────────────────────────────────────────────────────────

export async function presetFromChub(fullPath: string): Promise<{ preset: ChubPreset & { responseLength?: number; contextLength?: number; authorsNote?: string }; item: ChubItem }> {
  const node = await fetchNode('preset', fullPath)
  const p = readPreset({ node }, str(node.name))
  if (!p) throw new ChubError('That Chub preset has no settings Stitch can read.')
  return { preset: p.preset, item: itemFromNode(node, 'preset') }
}

// ─── Tags ────────────────────────────────────────────────────────────────────

/** Tags that describe the upload, not the content. */
const META_TAGS = new Set(['tavern', 'root', 'oai', 'cai', 'gpt4', 'gpt-4', 'claude', 'chub', 'mobile', 'v2 alternate greetings', 'english', 'venus', 'mars', 'mercury', 'asha', 'mixtral', 'mistral', 'sfw'])
const tagCache = new Map<string, { at: number; tags: ChubTag[] }>()

/**
 * Chub's whole tag directory (`POST /tags`: every tag on the site with how many public items carry it, most used
 * first — over 100 000 of them; `limit` + `offset` page it, `search` matches names across all of them). Pages are
 * cached for an hour. Falls back to the tags seen in popular results when the directory doesn't answer.
 */
const directoryCache = new Map<string, { at: number; tags: ChubTag[] }>()

export async function popularTags(opts: { kind?: ChubKind; query?: string; limit?: number; offset?: number } = {}): Promise<ChubTag[]> {
  const nsfwOk = nsfwAllowed()
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 40))
  const offset = Math.max(0, opts.offset ?? 0)
  const search = opts.query?.trim() || undefined
  const key = `${search ?? ''}|${offset}|${limit}|${nsfwOk}`
  const hit = directoryCache.get(key)
  if (hit && Date.now() - hit.at < 3600_000) return hit.tags
  try {
    // NSFW tags are dropped when blocked, so ask for a little more to fill the page.
    const want = nsfwOk ? limit : Math.ceil(limit * 1.25)
    const raw = await getJson<unknown>(`${hosts().api}/tags`, { method: 'POST', json: { limit: want, offset, ...(search ? { search } : {}) }, timeoutMs: 30_000 })
    const list = (Array.isArray(raw) ? raw : ((raw as { tags?: unknown[] })?.tags ?? [])) as Obj[]
    const tags: ChubTag[] = []
    for (const t of list) {
      const name = str(t.name).trim()
      if (!name) continue
      const nsfw = t.is_nsfw === true || t.is_nsfl === true || isNsfwTag(name) || isNsfwTagName(name)
      if (nsfw && !nsfwOk) continue
      tags.push({ name, count: typeof t.non_private_projects_count === 'number' ? t.non_private_projects_count : undefined, nsfw: nsfw || undefined })
    }
    const page = tags.slice(0, limit)
    directoryCache.set(key, { at: Date.now(), tags: page })
    if (directoryCache.size > 400) directoryCache.delete(directoryCache.keys().next().value!)
    return page
  } catch (err) {
    if (offset > 0) throw err
    return tagsFromResults(opts)
  }
}

async function tagsFromResults(opts: { kind?: ChubKind; query?: string; limit?: number }): Promise<ChubTag[]> {
  const kind = opts.kind && opts.kind !== 'chat' ? opts.kind : 'character'
  const nsfwOk = nsfwAllowed()
  const key = `${kind}:${nsfwOk}`
  let entry = tagCache.get(key)
  if (!entry || Date.now() - entry.at > 24 * 3600_000) {
    const counts = new Map<string, { name: string; count: number }>()
    for (const sort of ['downloads', 'trending'] as const) {
      try {
        const params = searchParams({ kind, sort, perPage: 100, page: 1 }, nsfwOk)
        params.set('first', '200')
        const r = await getJson<{ data?: { nodes?: Obj[] } }>(`${hosts().api}/search?${params}`)
        for (const n of r.data?.nodes ?? []) {
          for (const t of Array.isArray(n.topics) ? (n.topics as unknown[]) : []) {
            if (typeof t !== 'string' || !t.trim() || META_TAGS.has(t.toLowerCase())) continue
            const k = t.toLowerCase()
            const c = counts.get(k) ?? { name: t, count: 0 }
            c.count++
            counts.set(k, c)
          }
        }
      } catch (err) {
        if (err instanceof ChubError && (err.reason === 'blocked' || err.reason === 'offline')) break
      }
    }
    const tags = [...counts.values()].sort((a, b) => b.count - a.count).map((c) => ({ name: c.name, count: c.count, nsfw: isNsfwTag(c.name) || undefined }))
    entry = { at: Date.now(), tags }
    if (tags.length) tagCache.set(key, entry)
  }
  const q = opts.query?.trim().toLowerCase()
  let list = entry.tags.filter((t) => nsfwOk || !t.nsfw)
  // Tags starting with the text first, then the rest (each by how common they are).
  if (q) list = list.filter((t) => t.name.toLowerCase().includes(q)).sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)))
  return list.slice(0, Math.max(1, Math.min(200, opts.limit ?? 40)))
}
