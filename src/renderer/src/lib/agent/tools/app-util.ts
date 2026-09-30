// Shared pieces of the app tools: the app's routes (mirrors `App.tsx` shellRoutes + immersiveRoutes), what a route
// shows in words, the things `navigate` can open by kind, and one name search across everything the user made.
import { matchPath } from 'react-router'
import type { CollectionMap, CollectionName, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { db, loadCollection } from '@/stores/db'

// ─── routes ──────────────────────────────────────────────────────────────────

/** Every route pattern of the app (static ones before `:id` ones, as react-router ranks them). */
export const ROUTES = [
  '/',
  '/chat/:id',
  '/stories',
  '/stories/new',
  '/stories/chub',
  '/stories/scenario/:id',
  '/stories/compose',
  '/characters',
  '/characters/studio',
  '/characters/chub',
  '/characters/:id',
  '/generate/:kind',
  '/studio',
  '/studio/music/project/:id',
  '/studio/music/*',
  '/studio/:id',
  '/assets',
  '/projects',
  '/projects/:id',
  '/models',
  '/skills',
  '/skills/edit/:id',
  '/connectors',
  '/settings',
  '/agents',
  '/agents/workspace/:id',
  '/play/:id'
] as const

export function isKnownRoute(path: string): boolean {
  const p = path.split('?')[0] || '/'
  return ROUTES.some((r) => !!matchPath(r, p))
}

/** Settings page tabs (`features/settings/SettingsPage.tsx`). */
export const SETTINGS_TABS: Record<string, string> = {
  general: 'General (profile, default text model, voice provider)',
  appearance: 'Appearance (background, wallpaper, accent colours)',
  sound: 'Sound (microphone and speaker)',
  gpus: 'GPUs (which GPU runs what, free GPU memory)',
  computers: 'Computers (linked PCs)',
  engine: 'Text engine (llama.cpp)',
  agents: 'Agents (DeepSeek Harness on/off, start with Stitch, start / stop)',
  automations: 'Automations (where create-with-AI flows run)',
  storage: 'Models & storage (folders, ffmpeg)',
  chub: 'Chub.ai account',
  phone: 'Phone (remote access)',
  updates: 'Updates',
  about: 'About'
}

export const MODELS_TABS: Record<string, string> = { local: 'Installed models', civitai: 'Civitai', text: 'Text models (GGUF)', manage: 'Manage & storage' }

export const MUSIC_LIBRARY_TABS: Record<string, string> = {
  songs: 'Songs',
  playlists: 'Playlists',
  workspaces: 'Workspaces',
  projects: 'Studio Projects',
  voices: 'Voices',
  lyrics: 'Lyrics',
  styles: 'Styles',
  artwork: 'Artwork',
  history: 'History',
  trash: 'Trash'
}

const GENERATE_TABS: Record<string, string> = { image: 'images', video: 'video', audio: 'audio', voice: 'Voice studio' }

// ─── things that open ────────────────────────────────────────────────────────

interface OpenKind {
  col: CollectionName
  label: string
  path: (id: ID) => string
}

/** What `navigate({ open })` can open, by kind (`story` = a story being played, i.e. an adventure). */
export const OPEN_KINDS: Record<string, OpenKind> = {
  chat: { col: 'chats', label: 'Chat', path: (id) => `/chat/${id}` },
  story: { col: 'adventures', label: 'Story', path: (id) => `/play/${id}` },
  scenario: { col: 'scenarios', label: 'Scenario', path: (id) => `/stories/scenario/${id}` },
  character: { col: 'characters', label: 'Character', path: (id) => `/characters/${id}` },
  song: { col: 'songs', label: 'Song', path: (id) => `/studio/music/song/${id}` },
  playlist: { col: 'playlists', label: 'Playlist', path: (id) => `/studio/music/library/playlists/${id}` },
  music_workspace: { col: 'musicSpaces', label: 'Music workspace', path: (id) => `/studio/music/library/workspaces/${id}` },
  daw_project: { col: 'dawProjects', label: 'Music project (DAW)', path: (id) => `/studio/music/project/${id}` },
  timeline: { col: 'timelines', label: 'Video timeline', path: (id) => `/studio/${id}` },
  project: { col: 'projects', label: 'Project', path: (id) => `/projects/${id}` },
  agent_workspace: { col: 'workspaces', label: 'Agent workspace', path: (id) => `/agents/workspace/${id}` }
}

/** Kind aliases models use. */
export function openKind(kind: string): string | undefined {
  const k = kind.toLowerCase().replace(/[\s-]+/g, '_')
  const alias: Record<string, string> = { adventure: 'story', stories: 'story', daw: 'daw_project', music_project: 'daw_project', video: 'timeline', editor: 'timeline', workspace: 'agent_workspace', code_workspace: 'agent_workspace' }
  const v = alias[k] ?? k
  return OPEN_KINDS[v] ? v : undefined
}

export function nameOf(doc: unknown): string {
  const d = doc as { title?: string; name?: string } | undefined
  return (d?.title ?? d?.name ?? '').trim()
}

/** Make sure a collection is in the renderer cache; returns its docs (read straight from main while a load is in flight). */
export async function docsOf<N extends CollectionName>(col: N): Promise<CollectionMap[N][]> {
  await loadCollection(col).catch(() => {})
  const cached = db.all(col)
  if (cached.length) return cached
  return ((await invoke('db:list', col).catch(() => [])) as CollectionMap[N][]) ?? []
}

export async function docOf<N extends CollectionName>(col: N, id: ID | undefined): Promise<CollectionMap[N] | undefined> {
  if (!id) return undefined
  const hit = db.get(col, id)
  if (hit) return hit
  return ((await invoke('db:get', col, id).catch(() => null)) as CollectionMap[N] | null) ?? undefined
}

// ─── the page in words ───────────────────────────────────────────────────────

export interface PageInfo {
  /** e.g. `Chat: “Castle plans”`, `Settings → Appearance`. */
  page: string
  /** The item the page shows. */
  open?: { kind: string; id: ID; name: string }
}

async function itemPage(kind: string, id: ID | undefined, label?: string): Promise<PageInfo> {
  const k = OPEN_KINDS[kind]
  const doc = await docOf(k.col, id)
  if (!id || !doc) return { page: `${label ?? k.label} (not found)` }
  const name = nameOf(doc) || 'Untitled'
  return { page: `${label ?? k.label}: “${name}”`, open: { kind, id, name } }
}

/** What a route shows, in words, with the item it has open. */
export async function describePage(path: string, search = ''): Promise<PageInfo> {
  const q = new URLSearchParams(search)
  const [a, b, c, d] = path.split('/').filter(Boolean)
  switch (a) {
    case undefined:
      return { page: 'Start page (new chat)' }
    case 'chat':
      return itemPage('chat', b)
    case 'play':
      return itemPage('story', b, 'Playing the story')
    case 'stories':
      if (!b) return { page: 'Stories home' }
      if (b === 'new') return { page: 'New story (templates)' }
      if (b === 'chub') return { page: 'Chub.ai browser (story cards)' }
      if (b === 'compose') return { page: 'Scenario Composer (write a scenario with AI)' }
      if (b === 'scenario') return itemPage('scenario', c, 'Scenario editor')
      break
    case 'characters':
      if (!b) return { page: 'Characters' }
      if (b === 'studio') return { page: 'Character Studio (node workflows)' }
      if (b === 'chub') return { page: 'Chub.ai browser (characters)' }
      return itemPage('character', b)
    case 'generate':
      return { page: `Generate → ${GENERATE_TABS[b ?? 'image'] ?? b}` }
    case 'studio':
      if (!b) return { page: 'Studio (video editor home)' }
      if (b === 'music') {
        if (c === 'project') return itemPage('daw_project', d, 'Music studio DAW')
        if (c === 'song') return itemPage('song', d)
        if (c === 'projects') return { page: 'Music studio → Studio Projects' }
        if (c === 'library') {
          const tab = d ?? 'songs'
          const sub = path.split('/').filter(Boolean)[4]
          if (sub && tab === 'playlists') return itemPage('playlist', sub)
          if (sub && tab === 'workspaces') return itemPage('music_workspace', sub)
          return { page: `Music library → ${MUSIC_LIBRARY_TABS[tab] ?? tab}` }
        }
        return { page: 'Music studio → Create' }
      }
      return itemPage('timeline', b, 'Video editor')
    case 'assets':
      return { page: q.get('stack') ? 'Assets (library) — one stack open' : 'Assets (library)' }
    case 'projects':
      return b ? itemPage('project', b) : { page: 'Projects' }
    case 'models':
      return { page: `Models → ${MODELS_TABS[q.get('tab') ?? 'local'] ?? 'Installed models'}` }
    case 'skills':
      if (b === 'edit') {
        if (!c || c === 'new') return { page: 'Skill editor (new skill)' }
        const copy = c.startsWith('copy:')
        const s = await docOf('skills', copy ? c.slice(5) : c)
        return { page: `Skill editor: ${copy ? 'copy of ' : ''}“${s?.name ?? c}”` }
      }
      return { page: 'Skills' }
    case 'connectors':
      return { page: 'Connectors (text, image and voice services)' }
    case 'agents':
      return b === 'workspace' ? itemPage('agent_workspace', c) : { page: 'Agents (agents, workspaces and engines)' }
    case 'settings': {
      const tab = q.get('tab') ?? 'general'
      return { page: `Settings → ${(SETTINGS_TABS[tab] ?? tab).replace(/ \(.*$/, '')}` }
    }
  }
  return { page: path }
}

// ─── search ──────────────────────────────────────────────────────────────────

export const FIND_KINDS = ['character', 'story', 'scenario', 'song', 'chat', 'project', 'timeline', 'playlist', 'daw_project', 'music_voice', 'workflow', 'skill', 'asset'] as const
export type FindKind = (typeof FIND_KINDS)[number]

export interface FindHit {
  kind: FindKind
  id: ID
  name: string
  detail?: string
  /** Matched on the description / prompt rather than the name. */
  loose?: true
  score: number
}

const day = (t: number | undefined): string | undefined => (t ? new Date(t).toISOString().slice(0, 10) : undefined)
const clip = (s: string | undefined, n = 70): string | undefined => {
  const t = s?.replace(/\s+/g, ' ').trim()
  return t ? (t.length > n ? `${t.slice(0, n - 1)}…` : t) : undefined
}

function scoreName(name: string, q: string, words: string[]): number {
  const n = name.toLowerCase()
  if (!n) return 0
  if (n === q) return 100
  if (n.startsWith(q)) return 80
  if (n.split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(q))) return 65
  if (n.includes(q)) return 50
  if (words.length > 1 && words.every((w) => n.includes(w))) return 35
  return 0
}

function scoreLoose(text: string, words: string[]): number {
  const t = text.toLowerCase()
  return t && words.every((w) => t.includes(w)) ? 15 : 0
}

interface Source {
  kind: FindKind
  col: CollectionName
  /** Left out of results (trashed songs, hidden assets). */
  skip?: (d: never) => boolean
  name: (d: never) => string
  loose?: (d: never) => string
  detail: (d: never) => string | undefined
}

const SOURCES: Source[] = [
  {
    kind: 'character',
    col: 'characters',
    name: (d: CollectionMap['characters']) => d.name,
    loose: (d: CollectionMap['characters']) => `${d.description} ${d.appearance} ${d.tags?.join(' ') ?? ''}`,
    detail: (d: CollectionMap['characters']) => (d.fromStory ? `story character from “${d.fromStory.title}”` : clip(d.description, 60))
  },
  {
    kind: 'story',
    col: 'adventures',
    name: (d: CollectionMap['adventures']) => d.title,
    loose: (d: CollectionMap['adventures']) => `${d.description} ${d.tags?.join(' ') ?? ''}`,
    detail: (d: CollectionMap['adventures']) => `story being played · ${d.actions?.length ?? 0} turns · last played ${day(d.lastPlayedAt || d.updatedAt)}`
  },
  {
    kind: 'scenario',
    col: 'scenarios',
    name: (d: CollectionMap['scenarios']) => d.title,
    loose: (d: CollectionMap['scenarios']) => `${d.description} ${d.tags?.join(' ') ?? ''}`,
    detail: (d: CollectionMap['scenarios']) => `scenario (story template)${d.tags?.length ? ` · ${d.tags.slice(0, 4).join(', ')}` : ''}`
  },
  {
    kind: 'song',
    col: 'songs',
    skip: (d: CollectionMap['songs']) => !!d.trashedAt,
    name: (d: CollectionMap['songs']) => d.title,
    loose: (d: CollectionMap['songs']) => `${d.style} ${d.description ?? ''}`,
    detail: (d: CollectionMap['songs']) => [clip(d.style, 50), d.status === 'done' ? (d.duration ? `${Math.round(d.duration)} s` : undefined) : d.status].filter(Boolean).join(' · ')
  },
  {
    kind: 'chat',
    col: 'chats',
    name: (d: CollectionMap['chats']) => d.title,
    detail: (d: CollectionMap['chats']) => `${d.messages?.length ?? 0} messages · ${day(d.updatedAt)}`
  },
  {
    kind: 'project',
    col: 'projects',
    name: (d: CollectionMap['projects']) => d.name,
    loose: (d: CollectionMap['projects']) => d.description,
    detail: (d: CollectionMap['projects']) => clip(d.description, 60)
  },
  {
    kind: 'timeline',
    col: 'timelines',
    name: (d: CollectionMap['timelines']) => d.name,
    detail: (d: CollectionMap['timelines']) => `video timeline · ${d.clips?.length ?? 0} clips`
  },
  {
    kind: 'playlist',
    col: 'playlists',
    name: (d: CollectionMap['playlists']) => d.name,
    detail: (d: CollectionMap['playlists']) => `playlist · ${d.songIds?.length ?? 0} songs`
  },
  {
    kind: 'daw_project',
    col: 'dawProjects',
    name: (d: CollectionMap['dawProjects']) => d.name,
    detail: (d: CollectionMap['dawProjects']) => `music project (DAW) · ${d.tracks?.length ?? 0} tracks · ${d.bpm} BPM`
  },
  {
    kind: 'music_voice',
    col: 'musicVoices',
    name: (d: CollectionMap['musicVoices']) => d.name,
    detail: (d: CollectionMap['musicVoices']) => clip(d.description, 60) ?? 'singing voice'
  },
  {
    kind: 'workflow',
    col: 'flows',
    name: (d: CollectionMap['flows']) => d.name,
    detail: (d: CollectionMap['flows']) => `Character Studio workflow · ${d.nodes?.length ?? 0} nodes`
  },
  {
    kind: 'skill',
    col: 'skills',
    name: (d: CollectionMap['skills']) => d.name,
    loose: (d: CollectionMap['skills']) => d.description,
    detail: (d: CollectionMap['skills']) => `skill · ${d.enabled ? 'on' : 'off'}`
  },
  {
    kind: 'asset',
    col: 'assets',
    skip: (d: CollectionMap['assets']) => !!d.hidden,
    name: (d: CollectionMap['assets']) => d.name,
    loose: (d: CollectionMap['assets']) => d.prompt ?? '',
    detail: (d: CollectionMap['assets']) =>
      [d.kind, d.width ? `${d.width}×${d.height}` : undefined, d.duration ? `${Math.round(d.duration * 10) / 10} s` : undefined, d.source, day(d.createdAt)].filter(Boolean).join(' · ')
  }
]

/** Search names (then descriptions / prompts) across everything the user made. */
export async function findItems(query: string, kinds: FindKind[] | undefined, limit: number): Promise<FindHit[]> {
  const q = query.toLowerCase().trim()
  const words = q.split(/\s+/).filter(Boolean)
  if (!q) return []
  const sources = SOURCES.filter((s) => !kinds?.length || kinds.includes(s.kind))
  const lists = await Promise.all(sources.map(async (s) => [s, await docsOf(s.col)] as const))
  const hits: FindHit[] = []
  for (const [s, docs] of lists) {
    for (const raw of docs) {
      const d = raw as never
      if (s.skip?.(d)) continue
      const name = s.name(d)?.trim() ?? ''
      let score = scoreName(name, q, words)
      let loose = false
      if (!score && s.loose) {
        score = scoreLoose(s.loose(d) ?? '', words)
        loose = score > 0
      }
      if (!score) continue
      const id = (raw as { id: ID }).id
      hits.push({ kind: s.kind, id, name: name || 'Untitled', detail: s.detail(d) || undefined, ...(loose ? { loose: true as const } : {}), score })
    }
  }
  // Best match first; among equals, the newest.
  const time = (h: FindHit): number => {
    const d = db.get(SOURCES.find((s) => s.kind === h.kind)!.col, h.id) as { updatedAt?: number; createdAt?: number } | undefined
    return d?.updatedAt ?? d?.createdAt ?? 0
  }
  hits.sort((x, y) => y.score - x.score || time(y) - time(x))
  return hits.slice(0, limit)
}

/** One item of a kind by id or (fuzzy) name. */
export async function resolveItem(kind: string, ref: { id?: string; name?: string }): Promise<{ id: ID; name: string } | undefined> {
  const k = OPEN_KINDS[kind]
  if (!k) return undefined
  if (ref.id) {
    const doc = await docOf(k.col, ref.id)
    if (doc) return { id: ref.id, name: nameOf(doc) }
  }
  const name = (ref.name ?? ref.id ?? '').trim()
  if (!name) return undefined
  if ((FIND_KINDS as readonly string[]).includes(kind)) {
    const [hit] = await findItems(name, [kind as FindKind], 1)
    if (hit && !hit.loose) return { id: hit.id, name: hit.name }
  }
  const docs = await docsOf(k.col)
  const n = name.toLowerCase()
  const doc = docs.find((d) => nameOf(d).toLowerCase() === n) ?? docs.find((d) => nameOf(d).toLowerCase().includes(n))
  return doc ? { id: (doc as { id: ID }).id, name: nameOf(doc) } : undefined
}

/** A promise that gives up after `ms` (status calls must never hold up an answer). */
export function within<T>(p: Promise<T>, ms = 2000): Promise<T | undefined> {
  return Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))])
}
