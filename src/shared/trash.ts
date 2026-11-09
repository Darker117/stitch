// Stitch's Trash: everything a person deletes waits here (chats, stories, characters, library media, songs, projects,
// agents…) until it's restored, deleted for good or its time runs out. Model files never come here — they're deleted at
// once. Main keeps it (`services/trash.ts`); the page is `features/trash/TrashPage.tsx`; agents use the `trash` tool.

import type { AssetKind, CollectionName, ID } from './types'

export type TrashTab = 'chats' | 'stories' | 'characters' | 'pictures' | 'videos' | 'audio' | 'models3d' | 'music' | 'projects' | 'other'

/** The page's tabs, in order (All first). */
export const TRASH_TABS: { value: TrashTab | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'chats', label: 'Chats' },
  { value: 'stories', label: 'Stories' },
  { value: 'characters', label: 'Characters' },
  { value: 'pictures', label: 'Pictures' },
  { value: 'videos', label: 'Videos' },
  { value: 'audio', label: 'Audio' },
  { value: 'models3d', label: '3D models' },
  { value: 'music', label: 'Music' },
  { value: 'projects', label: 'Projects' },
  { value: 'other', label: 'Other' }
]

/** Days a deleted thing waits before it goes for good (`settings.trash.keepDays`; 0 = until the trash is emptied). */
export const TRASH_KEEP_DAYS = 30
export const TRASH_KEEP_CHOICES = [7, 14, 30, 60, 90, 0]

export interface TrashItemRef {
  col: CollectionName
  id: ID
}

export interface TrashEntry {
  id: ID
  tab: TrashTab
  /** What it was ("Chat", "Adventure", "Picture"…). */
  what: string
  title: string
  /** "24 messages", "3 shots", "1:12"… */
  detail?: string
  /** A picture for it (an asset id: a cover, a portrait, the asset itself). */
  thumb?: ID
  /** The documents it holds; the first names it. */
  items: TrashItemRef[]
  /**
   * Still in its collection, only marked: library media (hidden + `trashedAt`, so whatever still points at it keeps
   * working) and songs (`trashedAt`, music's own trash). Everything else is moved out into the trash's own file.
   */
  soft?: boolean
  /** Folders / files moved into the trash with it: where they were and where they wait. */
  files?: { from: string; at: string }[]
  /** About how much disk it holds (its saved copy + its files). */
  bytes: number
  deletedAt: number
  by: 'user' | 'app'
  /** Why the app put it here ("Turned down by picture checks"). */
  reason?: string
  /** Library media "removed from the library": its file stays on disk when it's deleted for good. */
  keepFiles?: boolean
  /** What to put back on restore besides the documents (links its delete cut — `services/trash.ts relink`). */
  meta?: TrashMeta
  /** Library media its documents point at: kept while it waits (`services/assets.ts assetUsage`), so a restore finds them. */
  holds?: ID[]
}

export interface TrashMeta {
  /** A character's story cards (unlinked when it was deleted). */
  cardLinks?: { kind: 'adventures' | 'scenarios'; id: ID; cardId: ID; cast?: boolean }[]
  /** An agent's chats (sent back to Stitch when it was deleted). */
  chatAgents?: { id: ID; agent: unknown }[]
  /** A workspace's agents and whether new chats used it. */
  workspaceAgents?: ID[]
  defaultWorkspace?: boolean
}

/** `db:delete`'s options (`db.remove(name, id, opts)`). */
export interface DbDeleteOpts {
  /**
   * Deletes that belong together (a timeline and its production, a scenario and its choices): one trash entry, named
   * by the document whose `col:id` the key is. The others join it (within half a minute).
   */
  group?: string
  /** Gone for good, not into the trash (music's "Delete forever", internal clean-ups). */
  forever?: boolean
  meta?: TrashMeta
}

/** What a deleted document looks like in the trash, or null = it doesn't go there (plain delete). */
export interface TrashLook {
  tab: TrashTab
  what: string
  title: string
  detail?: string
  thumb?: ID
}

type Doc = Record<string, unknown>

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0)
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
const nameOf = (d: Doc, fallback: string): string => str(d.title) || str(d.name) || fallback

export function assetTab(kind: AssetKind): TrashTab {
  return kind === 'image' ? 'pictures' : kind === 'video' ? 'videos' : kind === '3d' ? 'models3d' : 'audio'
}

export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** How a document of a collection shows in the trash; null = that collection doesn't go to the trash on its own. */
export function trashLook(col: CollectionName, doc: unknown): TrashLook | null {
  const d = (doc ?? {}) as Doc
  switch (col) {
    case 'chats': {
      const n = len(d.messages)
      return { tab: 'chats', what: 'Chat', title: nameOf(d, 'Untitled chat'), detail: plural(n, 'message') }
    }
    case 'scenarios':
      return { tab: 'stories', what: d.parentId ? 'Story choice' : 'Scenario', title: nameOf(d, 'Untitled scenario'), thumb: str(d.coverAssetId) || undefined }
    case 'adventures':
      return { tab: 'stories', what: 'Adventure', title: nameOf(d, 'Untitled adventure'), detail: plural(len(d.actions), 'turn'), thumb: str(d.coverAssetId) || undefined }
    case 'scripts':
      return { tab: 'stories', what: 'Story script', title: nameOf(d, 'Untitled script') }
    case 'storyPresets':
      return { tab: 'stories', what: 'Story preset', title: nameOf(d, 'Untitled preset') }
    case 'characters':
      return { tab: 'characters', what: 'Character', title: nameOf(d, 'Unnamed character'), thumb: str(d.referenceAssetId) || undefined }
    case 'flows':
      return { tab: 'characters', what: 'Character Studio workflow', title: nameOf(d, 'Untitled workflow') }
    case 'assets': {
      const kind = (str(d.kind) || 'image') as AssetKind
      const what = kind === 'image' ? 'Picture' : kind === 'video' ? 'Video' : 'Audio'
      const dur = typeof d.duration === 'number' && d.duration > 0 ? clock(d.duration) : undefined
      const size = typeof d.width === 'number' && typeof d.height === 'number' && kind !== 'audio' ? `${d.width}×${d.height}` : undefined
      return { tab: assetTab(kind), what, title: str(d.name) || what, detail: [dur, size].filter(Boolean).join(' · ') || undefined, thumb: str(d.id) || undefined }
    }
    case 'songs': {
      if (d.kind === 'web') return null
      const dur = typeof d.duration === 'number' && d.duration > 0 ? clock(d.duration) : undefined
      return { tab: 'music', what: d.kind === 'stem' ? 'Stem' : 'Song', title: nameOf(d, 'Untitled song'), detail: dur, thumb: str(d.coverAssetId) || undefined }
    }
    case 'playlists':
      return { tab: 'music', what: 'Playlist', title: nameOf(d, 'Untitled playlist'), detail: plural(len(d.songIds), 'song') }
    case 'musicSpaces':
      return { tab: 'music', what: 'Music workspace', title: nameOf(d, 'Untitled workspace') }
    case 'musicVoices':
      return { tab: 'music', what: 'Singing voice', title: nameOf(d, 'Untitled voice') }
    case 'musicSaved':
      return { tab: 'music', what: d.kind === 'style' ? 'Saved style' : 'Saved lyrics', title: nameOf(d, 'Untitled') }
    case 'radioStations':
      return { tab: 'music', what: 'Radio station', title: nameOf(d, 'Radio station') }
    case 'dawProjects':
      return { tab: 'projects', what: 'DAW project', title: nameOf(d, 'Untitled project'), detail: plural(len(d.tracks), 'track') }
    case 'dawPlugins':
      return { tab: 'music', what: 'DAW plugin', title: nameOf(d, 'Untitled plugin') }
    case 'timelines':
      return { tab: 'projects', what: 'Video timeline', title: nameOf(d, 'Untitled timeline'), detail: plural(len(d.clips), 'clip') }
    case 'productions':
      return { tab: 'projects', what: 'Director production', title: nameOf(d, 'Untitled production'), detail: plural(len(d.shots), 'shot') }
    case 'canvases':
      return { tab: 'projects', what: 'Canvas', title: str(d.title) || 'Untitled canvas', detail: plural(len(d.nodes), 'node'), thumb: str(d.coverAssetId) || undefined }
    case 'canvasSubjects':
      return { tab: 'other', what: 'Subject', title: nameOf(d, 'Untitled subject'), detail: plural(len(d.items), 'item') }
    case 'longScenes':
      return { tab: 'projects', what: 'Long scene', title: str(d.title) || 'Untitled scene', detail: plural(len(d.segments), 'clip') }
    case 'projects':
      return { tab: 'projects', what: 'Project', title: nameOf(d, 'Untitled project'), thumb: str(d.coverAssetId) || undefined }
    case 'agents':
      return d.builtin ? null : { tab: 'other', what: 'Agent', title: nameOf(d, 'Untitled agent') }
    case 'workspaces':
      return { tab: 'other', what: 'Workspace', title: nameOf(d, 'Untitled workspace'), detail: str(d.path) || undefined }
    case 'skills':
      return d.source === 'builtin' ? null : { tab: 'other', what: 'Skill', title: nameOf(d, 'Untitled skill'), thumb: str(d.coverAssetId) || undefined }
    case 'comfyWorkflows':
      return { tab: 'other', what: 'ComfyUI workflow', title: nameOf(d, 'Untitled workflow') }
    case 'userMemories':
      return { tab: 'other', what: 'Memory', title: str(d.text).slice(0, 80) || 'A memory' }
    case 'savedPrompts':
      return { tab: 'other', what: 'Saved prompt', title: nameOf(d, '') || str(d.prompt).slice(0, 60) || 'Untitled prompt' }
    case 'imageStyles':
      return { tab: 'other', what: 'Image style', title: nameOf(d, 'Untitled style') }
    default:
      // Jobs, connectors, leases, versions, memory banks… never on their own (a bank goes with its adventure).
      return null
  }
}

/** Not worth a place in the trash (a chat nobody wrote in). */
export function trashTrivial(col: CollectionName, doc: unknown): boolean {
  const d = (doc ?? {}) as Doc
  if (col === 'chats') return len(d.messages) === 0
  return false
}

/** When an entry goes for good (null = never on its own). */
export function trashExpiry(e: Pick<TrashEntry, 'deletedAt'>, keepDays: number): number | null {
  return keepDays > 0 ? e.deletedAt + keepDays * 86_400_000 : null
}

/** "in 29 days", "today", "tomorrow" — when it goes. */
export function expiresIn(at: number | null, now = Date.now()): string | null {
  if (at == null) return null
  const days = Math.ceil((at - now) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'tomorrow'
  return `in ${days} days`
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}
