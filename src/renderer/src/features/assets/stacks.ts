// Assets grid tiles: media stacks by where it was made, one stack per kind of media, so automatic output
// never floods the library or lands in a character's stack. A story's stills, clips and voices are three
// stacks of that story; a character keeps their own pictures, clips and voice; song artwork and song
// videos, a song's stems, a timeline's exports, a DAW project's audio and what a chat made each get theirs. Work made by
// hand on the Generate page stays loose. `extended` grouping (the Studio's assets panel) also stacks
// repeated renders of one prompt.
import type { Asset, AssetKind, Character, CharacterFlow, ID } from '@shared/types'

export type StackKind = 'character' | 'flow' | 'story' | 'music' | 'stems' | 'timeline' | 'daw' | 'chat' | 'production' | 'scene' | 'batch'

export interface StackStory {
  type: 'adventure' | 'scenario'
  id: ID
  coverAssetId?: ID
}

export interface Stack {
  key: string
  /** What holds it together. */
  kind: StackKind
  /** The one kind of media in it (unset = whatever was made there: a DAW project, renders of one prompt). */
  media?: AssetKind
  /** The character the media belongs to. */
  character?: Character
  /** A Character Studio workflow whose renders haven't become a character yet. */
  flow?: CharacterFlow
  /** The adventure or scenario the media was made in. */
  story?: StackStory
  /** The timeline, DAW project or chat it was made in (stems: the song they were split from; a production: its timeline). */
  sourceId?: ID
  /** A production's part: `ref:<id>` (one reference sheet), keyframes, clips or voice. */
  bucket?: string
  /** Its story / timeline / project / chat is gone: there is nothing to open. */
  gone?: boolean
  /** Whose it is, without the kind of media ("Moonlit Keep"). */
  title: string
  /** Title plus what's in it ("Moonlit Keep · clips"). */
  name: string
  /** Newest first. */
  items: Asset[]
}

export type Tile = { key: string; asset: Asset; stack?: undefined } | { key: string; stack: Stack; asset?: undefined }

export const tileIds = (t: Tile): ID[] => (t.stack ? t.stack.items.map((a) => a.id) : [t.asset.id])

/** Stills and clips make a stack's face; audio only counts. */
export const visual = (a: Asset): boolean => a.kind !== 'audio'

export function aspectOf(a: Asset): string {
  if (a.kind === 'audio') return '16 / 8'
  return a.width && a.height ? `${a.width} / ${a.height}` : '1 / 1'
}

/** Names for the stacks, and the Studio panel's extra grouping. */
export interface StackOptions {
  /**
   * The Studio's assets panel: also stack repeated renders of one prompt, and keep what a timeline
   * generated out of that timeline's stack (only its exports go there — the editor works with clips one by one).
   */
  extended?: boolean
  /** Story titles and covers, by `adventure:<id>` / `scenario:<id>`. */
  stories?: Map<string, { title: string; coverAssetId?: ID }>
  /** Timeline names. */
  timelines?: Map<ID, string>
  /** Chat titles. */
  chats?: Map<ID, string>
  /** DAW project names. */
  daw?: Map<ID, string>
  /** Long scenes' titles (`@shared/long-scene`). */
  scenes?: Map<ID, string>
  /** The Director's productions: title, timeline and reference sheet names. */
  productions?: Map<ID, { title: string; timelineId?: ID; refs: Map<ID, { name: string; kind: string }> }>
}

/** Character Studio workflow → the character its Character node made. */
function flowCharacters(flows: CharacterFlow[], chars: Map<ID, Character>): Map<ID, ID> {
  const out = new Map<ID, ID>()
  for (const f of flows) {
    for (const n of f.nodes) {
      const id = n.kind === 'character' ? n.data.characterId : undefined
      if (typeof id === 'string' && chars.has(id)) {
        out.set(f.id, id)
        break
      }
    }
  }
  return out
}

/** Where an asset stacks. */
interface Place {
  key: string
  kind: StackKind
  id: ID
  media?: AssetKind
  story?: StackStory['type']
  bucket?: string
}

const isStory = (o: Asset['origin']): o is NonNullable<Asset['origin']> & { type: 'adventure' | 'scenario' } => o?.type === 'adventure' || o?.type === 'scenario'

/**
 * Which stack an asset goes in — the first that fits:
 * 1. made in a story (stills, covers, clips, narration): that story's stack for its kind of media, never a
 *    character's, whoever is in it. A story character's own portrait and sheet carry the character's origin;
 *    made for a Director production: one stack per reference sheet, its keyframes, its shots (clips), its lip-sync lines;
 * 2. a character's own renders, or a Character Studio workflow's (its character's once it made one);
 * 3. pictures made for songs (artwork) and song videos — one stack each for the whole library; a song's stems —
 *    one stack per song they were split from. Songs themselves stay loose;
 * 4. made in a Studio timeline (exports, generated and extended clips);
 * 5. made in a DAW project (recordings, generated audio, exports);
 * 6. made in a chat by the agent's tools;
 * 7. anything else generated or spoken with a character in it: that character's stack;
 * 8. (`extended`) repeated renders of one prompt.
 * Everything else — work made by hand on the Generate page, imports — stays loose.
 */
function placeOf(a: Asset, chars: Map<ID, Character>, flowChar: Map<ID, ID>, extended: boolean): Place | null {
  const o = a.origin
  const media = a.kind
  const character = (id: ID): Place => ({ key: `c:${id}:${media}`, kind: 'character', id, media })
  if (isStory(o)) return { key: `s:${o.type}:${o.id}:${media}`, kind: 'story', id: o.id, media, story: o.type }
  // a long scene: its clips, the frames each started on and the joined video — one stack per scene
  if (o?.type === 'scene') return { key: `sc:${o.id}`, kind: 'scene', id: o.id }
  if (o?.type === 'production') {
    const [part, refId] = (o.sub ?? '').split(':')
    const bucket = part === 'ref' && refId ? `ref:${refId}` : part === 'key' ? 'keyframes' : part === 'clip' ? 'clips' : part === 'voice' ? 'voice' : media === 'video' ? 'clips' : media === 'audio' ? 'voice' : 'keyframes'
    return { key: `p:${o.id}:${bucket}`, kind: 'production', id: o.id, media, bucket }
  }
  if (o?.type === 'character' && chars.has(o.id)) return character(o.id)
  if (o?.type === 'flow') {
    const cid = flowChar.get(o.id)
    return cid ? character(cid) : { key: `f:${o.id}:${media}`, kind: 'flow', id: o.id, media }
  }
  if (o?.type === 'music' && media !== 'audio') return { key: `m:${media}`, kind: 'music', id: media, media }
  const stemOf = typeof a.params?.stemOf === 'string' ? a.params.stemOf : undefined
  if (stemOf && media === 'audio') return { key: `st:${stemOf}`, kind: 'stems', id: stemOf, media }
  if (o?.type === 'timeline' && (!extended || a.source === 'edited')) return { key: `t:${o.id}:${media}`, kind: 'timeline', id: o.id, media }
  if (o?.type === 'daw') return { key: `d:${o.id}`, kind: 'daw', id: o.id }
  if (o?.type === 'chat') return { key: `h:${o.id}:${media}`, kind: 'chat', id: o.id, media }
  if (a.source === 'generated' || a.source === 'voice') {
    const cid = a.characterIds?.find((id) => chars.has(id))
    if (cid) return character(cid)
  }
  const prompt = a.prompt?.trim()
  if (extended && a.source === 'generated' && prompt) return { key: `b:${a.recipeId ?? ''}\u0000${prompt}`, kind: 'batch', id: prompt }
  return null
}

/**
 * A story still or clip with its speech bubbles burned in (the copy made for the Studio) carries no origin
 * of its own: it stays with the story's media.
 */
function original(a: Asset, byId: Map<ID, Asset>): Asset {
  const from = !a.origin && typeof a.params?.burnedFrom === 'string' ? byId.get(a.params.burnedFrom) : undefined
  return from && from.kind === a.kind && isStory(from.origin) ? from : a
}

function shortPrompt(p: string): string {
  const t = p.replace(/<(Picture|Audio|Video) \d+>/g, '').replace(/\[Shot \d+\]/g, '').replace(/\s+/g, ' ').trim()
  return t.length > 48 ? `${t.slice(0, 46).trimEnd()}…` : t || 'Same prompt'
}

/** What a stack's kind of media is called there: a story's stills and voices, a character's voice… */
function mediaWord(kind: StackKind, media: AssetKind): string {
  if (media === 'video') return 'clips'
  if (media === '3d') return '3D models'
  if (media === 'image') return kind === 'story' ? 'stills' : 'pictures'
  return kind === 'story' ? 'voices' : kind === 'character' || kind === 'chat' ? 'voice' : 'audio'
}

/** A timeline is about its clips; everywhere else pictures come first and need no word. */
const mainMedia = (kind: StackKind): AssetKind => (kind === 'timeline' ? 'video' : 'image')

/** What each kind of stack is, in a word or two (the line under its name). */
export const STACK_KIND_NAME: Record<StackKind, string> = {
  character: 'Character',
  flow: 'Character Studio',
  story: 'Story',
  music: 'Music',
  stems: 'Stems',
  timeline: 'Studio timeline',
  daw: 'Music project',
  chat: 'Chat',
  production: 'Production',
  scene: 'Long scene',
  batch: 'Same prompt'
}

/** Spoken audio: a character's voice, a story's narration and dialogue, lines an agent spoke in a chat. */
export const isVoiceStack = (s: Pick<Stack, 'kind' | 'media'>): boolean => s.media === 'audio' && (s.kind === 'character' || s.kind === 'story' || s.kind === 'chat')

function describe(p: Place, members: Asset[], chars: Map<ID, Character>, flows: CharacterFlow[], opts: StackOptions): Stack {
  const base = { key: p.key, kind: p.kind, media: p.media, items: members }
  const named = (title: string): { title: string; name: string } => ({ title, name: !p.media || p.media === mainMedia(p.kind) ? title : `${title} · ${mediaWord(p.kind, p.media)}` })
  switch (p.kind) {
    case 'character': {
      const character = chars.get(p.id)
      return { ...base, character, ...named(character?.name ?? 'Character') }
    }
    case 'flow': {
      const flow = flows.find((f) => f.id === p.id)
      return { ...base, flow, gone: !flow, ...named(flow?.name ?? 'Character Studio') }
    }
    case 'story': {
      const type = p.story ?? 'adventure'
      const meta = opts.stories?.get(`${type}:${p.id}`)
      return { ...base, story: { type, id: p.id, coverAssetId: meta?.coverAssetId }, gone: !meta, ...named(meta?.title || (type === 'adventure' ? 'Adventure' : 'Scenario')) }
    }
    case 'music': {
      const title = p.media === 'video' ? 'Song videos' : 'Song artwork'
      return { ...base, title, name: title }
    }
    case 'stems': {
      // "Black clover lies (Vocals)" → "Black clover lies"; the song they came from opens from the stack.
      const first = members[0]
      const label = typeof first.params?.stem === 'string' ? first.params.stem : ''
      const title = (label ? first.name.replace(` (${label})`, '') : first.name.replace(/\s*\([^()]+\)\s*$/, '')).trim() || 'Stems'
      const songId = members.map((m) => m.params?.songId).find((x): x is string => typeof x === 'string')
      return { ...base, sourceId: songId, title, name: `${title} · stems` }
    }
    case 'timeline': {
      const title = opts.timelines?.get(p.id)
      return { ...base, sourceId: p.id, gone: title === undefined, ...named(title || (opts.extended ? 'Timeline exports' : 'Timeline')) }
    }
    case 'daw': {
      const title = opts.daw?.get(p.id)
      return { ...base, sourceId: p.id, gone: title === undefined, ...named(title || 'Music project') }
    }
    case 'chat': {
      const title = opts.chats?.get(p.id)
      return { ...base, sourceId: p.id, gone: title === undefined, ...named(title || 'Chat') }
    }
    case 'production': {
      const prod = opts.productions?.get(p.id)
      const title = prod?.title || 'Production'
      const ref = p.bucket?.startsWith('ref:') ? prod?.refs.get(p.bucket.slice(4)) : undefined
      const name = ref ? `${ref.name} · ${ref.kind} sheet` : p.bucket === 'clips' ? `${title} · shots` : p.bucket === 'voice' ? `${title} · lip-sync lines` : `${title} · keyframes`
      return { ...base, bucket: p.bucket, sourceId: prod?.timelineId, gone: !prod, title, name }
    }
    case 'scene': {
      const title = opts.scenes?.get(p.id)
      return { ...base, gone: title === undefined, title: title || 'Long scene', name: `${title || 'Long scene'} · long scene` }
    }
    case 'batch': {
      const title = shortPrompt(members[0].prompt ?? '')
      return { ...base, title, name: title }
    }
  }
}

/** How assets group (every group, even one of a kind), and each asset's group. */
export function stackGroups(
  list: Asset[],
  characters: Character[],
  flows: CharacterFlow[],
  opts: StackOptions = {}
): { keyOf: Map<ID, string>; groups: Map<string, Stack> } {
  const chars = new Map(characters.map((c) => [c.id, c]))
  const flowChar = flowCharacters(flows, chars)
  const byId = new Map(list.map((a) => [a.id, a]))
  const keyOf = new Map<ID, string>()
  const places = new Map<string, Place>()
  const items = new Map<string, Asset[]>()
  for (const a of list) {
    const p = placeOf(original(a, byId), chars, flowChar, !!opts.extended)
    if (!p) continue
    keyOf.set(a.id, p.key)
    const g = items.get(p.key)
    if (g) g.push(a)
    else {
      items.set(p.key, [a])
      places.set(p.key, p)
    }
  }
  const groups = new Map<string, Stack>()
  for (const [k, members] of items) groups.set(k, describe(places.get(k)!, members, chars, flows, opts))
  return { keyOf, groups }
}

/**
 * Turn the filtered list (newest first) into grid tiles. A stack sits where its newest item would;
 * a "stack" of one stays a plain tile.
 */
export function buildTiles(
  list: Asset[],
  characters: Character[],
  flows: CharacterFlow[],
  stackUp: boolean,
  opts: StackOptions = {}
): { tiles: Tile[]; stacks: Map<string, Stack> } {
  const stacks = new Map<string, Stack>()
  if (!stackUp) return { tiles: list.map((a) => ({ key: a.id, asset: a })), stacks }
  const { keyOf, groups } = stackGroups(list, characters, flows, opts)
  for (const [k, s] of groups) if (s.items.length >= 2) stacks.set(k, s)
  const tiles: Tile[] = []
  const placed = new Set<string>()
  for (const a of list) {
    const k = keyOf.get(a.id)
    const s = k ? stacks.get(k) : undefined
    if (!s) tiles.push({ key: a.id, asset: a })
    else if (!placed.has(s.key)) {
      placed.add(s.key)
      tiles.push({ key: `stack:${s.key}`, stack: s })
    }
  }
  return { tiles, stacks }
}

/**
 * The list a search shows: items that match, plus everything in a stack whose name matches
 * (so "moonlit" finds the story's stacks whatever their renders are called).
 */
export function searchStacked(list: Asset[], query: string, characters: Character[], flows: CharacterFlow[], stackUp: boolean, opts: StackOptions = {}): Asset[] {
  const q = query.trim().toLowerCase()
  if (!q) return list
  const hit = (a: Asset): boolean => a.name.toLowerCase().includes(q) || !!a.prompt?.toLowerCase().includes(q)
  if (!stackUp) return list.filter(hit)
  const { keyOf, groups } = stackGroups(list, characters, flows, opts)
  return list.filter((a) => {
    if (hit(a)) return true
    const k = keyOf.get(a.id)
    const g = k ? groups.get(k) : undefined
    return !!g && g.items.length > 1 && g.name.toLowerCase().includes(q)
  })
}
