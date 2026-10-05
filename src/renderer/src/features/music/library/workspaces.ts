// Workspaces as the Create view sees them. The workspace Create files new songs into is the Create draft's
// `workspaceId` (engine/create resolves a missing one the same way: the most recently used workspace, or a
// new "My Workspace"). Songs whose workspace is missing or was deleted show in the default (oldest) one.
import { useMemo } from 'react'
import { nanoid } from 'nanoid'
import type { ID } from '@shared/types'
import type { MusicWorkspace, Song } from '@shared/music'
import { db, loadCollection, useCollection } from '@/stores/db'
import { useCreateDraft } from '../create/draft'

export interface WorkspaceView {
  spaces: MusicWorkspace[]
  /** The workspace Create shows and files into (undefined until one exists). */
  current?: MusicWorkspace
  /** Where songs without a (living) workspace are listed. */
  defaultId?: ID
  select(id: ID): void
  /** The songs listed in a workspace. */
  songsIn(all: Song[], id: ID | undefined): Song[]
}

/** Your own workspaces first: the radio's only when there's nothing else. */
const own = (list: MusicWorkspace[]): MusicWorkspace[] => (list.some((w) => !w.radio) ? list.filter((w) => !w.radio) : list)
const newest = (list: MusicWorkspace[]): MusicWorkspace | undefined => [...own(list)].sort((a, b) => b.updatedAt - a.updatedAt)[0]
const oldest = (list: MusicWorkspace[]): MusicWorkspace | undefined => [...own(list)].sort((a, b) => a.createdAt - b.createdAt)[0]

export function selectWorkspace(id: ID): void {
  useCreateDraft.getState().set({ workspaceId: id })
  // Most recently used first, the way Create's fallback picks one.
  void db.patch('musicSpaces', id, { updatedAt: Date.now() }).catch(() => {})
}

export function useWorkspaces(): WorkspaceView {
  const spaces = useCollection('musicSpaces')
  const want = useCreateDraft((s) => s.draft.workspaceId)
  return useMemo(() => {
    const ids = new Set(spaces.map((w) => w.id))
    const current = spaces.find((w) => w.id === want) ?? newest(spaces)
    const defaultId = oldest(spaces)?.id
    const home = (s: Song): ID | undefined => (s.workspaceId && ids.has(s.workspaceId) ? s.workspaceId : defaultId)
    return {
      spaces,
      current,
      defaultId,
      select: selectWorkspace,
      songsIn: (all, id) => all.filter((s) => home(s) === id)
    }
  }, [spaces, want])
}

/** The workspace new songs (uploads) go into: the preferred one if it still exists, else the latest, else a new "My Workspace". */
export async function ensureWorkspaceId(preferred?: ID): Promise<ID> {
  await loadCollection('musicSpaces')
  if (preferred && db.get('musicSpaces', preferred)) return preferred
  const latest = newest(db.all('musicSpaces'))
  if (latest) return latest.id
  const now = Date.now()
  const ws = await db.put('musicSpaces', { id: nanoid(10), name: 'My Workspace', createdAt: now, updatedAt: now })
  return ws.id
}

/** Where a deleted workspace's songs go: the oldest other workspace (made on demand). */
export async function fallbackWorkspaceId(except: ID): Promise<ID> {
  const others = db.all('musicSpaces').filter((w) => w.id !== except)
  const o = oldest(others)
  if (o) return o.id
  const now = Date.now()
  return (await db.put('musicSpaces', { id: nanoid(10), name: 'My Workspace', createdAt: now, updatedAt: now })).id
}
