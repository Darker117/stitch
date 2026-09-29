// Library → Workspaces: every workspace with its song count; open one in Create, rename, delete.
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { FolderOpen, Pencil, Play, Trash2 } from 'lucide-react'
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'
import { timeAgo } from '@/lib/utils'
import { useCollection } from '@/stores/db'
import { MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { Badge } from '@/components/ui/misc'
import { usePlayer } from '../../player/store'
import { openLibraryDialog } from '../dialogs'
import { deleteWorkspace } from '../ops'
import { playable } from '../song-utils'
import { useWorkspaces } from '../workspaces'
import { Card, CardGrid, Mosaic, NewCard } from './common'

export function WorkspacesTab(): React.JSX.Element {
  const navigate = useNavigate()
  const all = useCollection('songs')
  const { spaces, current, select, songsIn } = useWorkspaces()
  const listed = useMemo(() => all.filter((s) => !s.trashedAt).sort((a, b) => b.createdAt - a.createdAt), [all])
  const open = (id: ID): void => {
    select(id)
    navigate('/studio/music')
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-8 max-md:px-3">
      <CardGrid min={200}>
        <NewCard label="New workspace" hint="Keep a project’s songs together" onClick={() => openLibraryDialog({ kind: 'new-workspace' }, (id) => open(id))} />
        {[...spaces]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((w) => {
            const songs: Song[] = songsIn(listed, w.id)
            return (
              <Card
                key={w.id}
                onOpen={() => open(w.id)}
                menu={
                  <>
                    <MenuItem icon={<FolderOpen />} onSelect={() => open(w.id)}>
                      Open in Create
                    </MenuItem>
                    <MenuItem icon={<Play />} disabled={!songs.some(playable)} onSelect={() => usePlayer.getState().play(songs.filter(playable).map((s) => s.id), 0)}>
                      Play all
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem icon={<Pencil />} onSelect={() => openLibraryDialog({ kind: 'rename-workspace', workspaceId: w.id })}>
                      Rename
                    </MenuItem>
                    <MenuItem
                      icon={<Trash2 />}
                      danger
                      disabled={spaces.length <= 1}
                      description={spaces.length <= 1 ? 'Your only workspace' : undefined}
                      onSelect={() =>
                        openLibraryDialog({
                          kind: 'confirm',
                          title: `Delete “${w.name}”?`,
                          body: songs.length ? `Its ${songs.length} ${songs.length === 1 ? 'song moves' : 'songs move'} to your first workspace — nothing is lost.` : 'It’s empty.',
                          run: () => void deleteWorkspace(w.id)
                        })
                      }
                    >
                      Delete
                    </MenuItem>
                  </>
                }
              >
                <Mosaic songs={songs} seed={w.id} className="aspect-[16/10]" />
                <div className="flex flex-col gap-0.5 px-3 pt-2.5 pb-3">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 truncate text-[13px] font-semibold tracking-tight">{w.name}</span>
                    {current?.id === w.id && <Badge tone="accent">In Create</Badge>}
                  </div>
                  <span className="text-[11.5px] text-fg-3">
                    {songs.length} {songs.length === 1 ? 'song' : 'songs'} · {timeAgo(w.updatedAt)}
                  </span>
                </div>
              </Card>
            )
          })}
      </CardGrid>
    </div>
  )
}
