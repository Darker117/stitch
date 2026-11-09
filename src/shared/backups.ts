// Restore points: snapshots of Stitch's own data — every collection of the document store and the settings (never API
// keys or tokens) — made before an agent changes anything in a turn, once a day, before a restore and whenever the
// user asks. Restoring puts back what changed, area by area; an agent's turn can be undone on its own (only what that
// turn changed, and only where nothing changed it again since). Main: `services/backups.ts`; UI: Settings → Backups;
// app tool `restore_points`.
import type { CollectionName, ID } from './types'

export type BackupKind = 'auto' | 'after' | 'manual' | 'daily' | 'before-restore'

/** What a restore can put back, chosen per area. */
export type BackupArea = 'settings' | 'chats' | 'stories' | 'characters' | 'studio' | 'music' | 'agents' | 'library' | 'skills' | 'connections'

export const BACKUP_AREAS: { area: BackupArea; label: string }[] = [
  { area: 'settings', label: 'Settings (image styles, saved prompts)' },
  { area: 'stories', label: 'Stories' },
  { area: 'characters', label: 'Characters' },
  { area: 'studio', label: 'Studio projects and the Director' },
  { area: 'music', label: 'Music' },
  { area: 'chats', label: 'Chats' },
  { area: 'agents', label: 'Agents and workspaces' },
  { area: 'library', label: 'Library items (their files are never deleted)' },
  { area: 'skills', label: 'Skills and saved ComfyUI workflows' },
  { area: 'connections', label: 'Connections (keys stay as they are)' }
]

/** The area each collection belongs to (null = never kept: renders in the queue). Typed so a new collection must pick one. */
export const COLLECTION_AREA: Record<CollectionName, BackupArea | null> = {
  connectors: 'connections',
  assets: 'library',
  characters: 'characters',
  scenarios: 'stories',
  adventures: 'stories',
  projects: 'studio',
  chats: 'chats',
  skills: 'skills',
  timelines: 'studio',
  jobs: null,
  scripts: 'stories',
  flows: 'characters',
  songs: 'music',
  musicSpaces: 'music',
  playlists: 'music',
  musicVoices: 'music',
  musicSaved: 'music',
  dawProjects: 'music',
  dawVersions: 'music',
  dawPlugins: 'music',
  storyPresets: 'stories',
  agents: 'agents',
  workspaces: 'agents',
  productions: 'studio',
  longScenes: 'studio',
  canvases: 'studio',
  canvasSubjects: 'studio',
  radioStations: 'music',
  imageStyles: 'settings',
  comfyWorkflows: 'skills',
  storyMemory: 'stories',
  savedPrompts: 'settings',
  userMemories: 'chats',
  // The Trash keeps its own copies; a restore point never brings an emptied entry back.
  trash: null
}

/**
 * Collections whose deletes have side effects elsewhere (a chat's harness turn, a production's renders, a timeline's
 * extensions, a project's versions): a restore never deletes what was made since in them — it only puts things back.
 */
export const NO_REMOVE: CollectionName[] = ['chats', 'characters', 'flows', 'productions', 'timelines', 'canvases', 'dawProjects', 'assets', 'connectors', 'skills']

/**
 * Settings a restore never changes: they move folders, open network access or link PCs (and an older point may name a
 * folder or a linked PC that's gone). Dotted paths.
 */
export const PROTECTED_SETTINGS = ['remote', 'cluster', 'updates', 'libraryDir', 'comfyDir', 'ffmpegPath', 'modelsDir', 'extraModelDirs', 'gpu.remote', 'radio.downloadDir', 'agents.workspace', 'onboardingDone']

export interface RestorePoint {
  id: string
  at: number
  kind: BackupKind
  who: 'user' | 'agent' | 'app'
  /** Why it was made ("Before update_settings in “My chat”"). */
  reason: string
  label?: string
  /** An agent's turn it was made for (before / after it). */
  chatId?: ID
  turn?: string
  tool?: string
  appVersion: string
  /** Bytes of the blobs only this point has (what deleting it frees, roughly). */
  bytes: number
  pinned?: boolean
  /** Documents per collection. */
  counts: Partial<Record<CollectionName, number>>
  /** Areas that differ from the point before. */
  changed?: BackupArea[]
}

export interface RestoreOptions {
  /** Only these areas (default: everything but chats). */
  areas?: BackupArea[]
  /** Also delete what was made since (never in `NO_REMOVE` collections). */
  removeNew?: boolean
  /** Chats left as they are (the one asking). */
  skipChats?: ID[]
}

export interface AreaDiff {
  area: BackupArea
  /** Documents that differ now / were deleted since / were made since. */
  changed: number
  deleted: number
  added: number
  /** A few names, for the list. */
  names: string[]
}

export interface RestoreDiff {
  point: RestorePoint
  /** Settings that differ (top-level sections). */
  settings: string[]
  areas: AreaDiff[]
  warnings: string[]
}

export interface RestoreResult {
  /** The point made just before restoring (restore it to undo the restore). */
  before: string
  restored: number
  removed: number
  settings: boolean
  skipped: number
  warnings: string[]
}

/** What an agent's turn changed: documents (conflict = changed again since) and settings sections. */
export interface TurnChanges {
  chatId: ID
  turn: string
  docs: { collection: CollectionName; id: ID; name: string; conflict: boolean; was: 'changed' | 'added' | 'deleted' }[]
  settings: string[]
  settingsConflict: boolean
}

/** A document's name for lists. */
export function docName(doc: unknown): string {
  const d = doc as Record<string, unknown> | undefined
  const n = d && (d.title ?? d.name ?? d.label ?? d.id)
  return typeof n === 'string' && n.trim() ? n.trim().slice(0, 60) : 'Untitled'
}
