// The library's small dialogs (rename, edit details, new playlist / workspace, delete forever), opened from
// any menu through `openLibraryDialog` and hosted once by the music studio.
import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { Trash2 } from 'lucide-react'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { db, useDoc } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Field } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { Switch } from '@/components/ui/controls'
import { createPlaylist, createWorkspace, deleteSongsForever, moveSongs, patchSong } from './ops'

export type LibraryDialog =
  | { kind: 'rename'; songId: ID }
  | { kind: 'details'; songId: ID }
  | { kind: 'new-playlist'; songIds: ID[] }
  | { kind: 'rename-playlist'; playlistId: ID }
  | { kind: 'new-workspace'; songIds?: ID[]; open?: boolean }
  | { kind: 'rename-workspace'; workspaceId: ID }
  | { kind: 'delete-forever'; songIds: ID[] }
  | { kind: 'confirm'; title: string; body?: string; confirm?: string; run: () => void }

interface DialogState {
  dialog: LibraryDialog | null
  /** Called with the new workspace when a new-workspace dialog made one. */
  onWorkspace?: (id: ID) => void
  open(d: LibraryDialog, onWorkspace?: (id: ID) => void): void
  close(): void
}

export const useLibraryDialogs = create<DialogState>((set) => ({
  dialog: null,
  open: (dialog, onWorkspace) => set({ dialog, onWorkspace }),
  close: () => set({ dialog: null, onWorkspace: undefined })
}))

export const openLibraryDialog = (d: LibraryDialog, onWorkspace?: (id: ID) => void): void => {
  // Let a closing menu hand focus back first, so the dialog keeps it.
  setTimeout(() => useLibraryDialogs.getState().open(d, onWorkspace), 0)
}

export function LibraryDialogHost(): React.JSX.Element {
  const { dialog, close, onWorkspace } = useLibraryDialogs()
  const d = dialog
  return (
    <>
      <NameDialog
        open={d?.kind === 'rename'}
        title="Rename song"
        initial={d?.kind === 'rename' ? (db.get('songs', d.songId)?.title ?? '') : ''}
        onClose={close}
        onSave={(title) => d?.kind === 'rename' && void patchSong(d.songId, { title })}
      />
      <DetailsDialog songId={d?.kind === 'details' ? d.songId : undefined} onClose={close} />
      <NameDialog
        open={d?.kind === 'new-playlist'}
        title="New playlist"
        placeholder="Playlist name"
        initial=""
        action="Create"
        onClose={close}
        onSave={(name) => d?.kind === 'new-playlist' && void createPlaylist(name, d.songIds)}
      />
      <NameDialog
        open={d?.kind === 'rename-playlist'}
        title="Rename playlist"
        initial={d?.kind === 'rename-playlist' ? (db.get('playlists', d.playlistId)?.name ?? '') : ''}
        onClose={close}
        onSave={(name) => d?.kind === 'rename-playlist' && void db.update('playlists', d.playlistId, (p) => ({ ...p, name, updatedAt: Date.now() }))}
      />
      <NameDialog
        open={d?.kind === 'new-workspace'}
        title="New workspace"
        placeholder="Workspace name"
        initial=""
        action="Create"
        onClose={close}
        onSave={(name) => {
          if (d?.kind !== 'new-workspace') return
          const cb = onWorkspace
          void createWorkspace(name).then(async (ws) => {
            if (d.songIds?.length) await moveSongs(d.songIds, ws.id)
            cb?.(ws.id)
          })
        }}
      />
      <NameDialog
        open={d?.kind === 'rename-workspace'}
        title="Rename workspace"
        initial={d?.kind === 'rename-workspace' ? (db.get('musicSpaces', d.workspaceId)?.name ?? '') : ''}
        onClose={close}
        onSave={(name) => d?.kind === 'rename-workspace' && void db.update('musicSpaces', d.workspaceId, (w) => ({ ...w, name, updatedAt: Date.now() }))}
      />
      <DeleteForeverDialog songIds={d?.kind === 'delete-forever' ? d.songIds : undefined} onClose={close} />
      <Dialog
        open={d?.kind === 'confirm'}
        onOpenChange={(o) => !o && close()}
        title={d?.kind === 'confirm' ? d.title : ''}
        width={420}
        footer={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (d?.kind === 'confirm') d.run()
                close()
              }}
            >
              {d?.kind === 'confirm' ? (d.confirm ?? 'Delete') : 'Delete'}
            </Button>
          </>
        }
      >
        {d?.kind === 'confirm' && d.body ? <p className="p-5 text-[12.5px] text-fg-2">{d.body}</p> : <div className="h-2" />}
      </Dialog>
    </>
  )
}

export function NameDialog({
  open,
  title,
  initial,
  placeholder,
  action = 'Save',
  onClose,
  onSave
}: {
  open: boolean
  title: string
  initial: string
  placeholder?: string
  action?: string
  onClose: () => void
  onSave: (name: string) => void
}): React.JSX.Element {
  const [name, setName] = useState(initial)
  useEffect(() => {
    if (open) setName(initial)
  }, [open, initial])
  const save = (): void => {
    if (!name.trim()) return
    onSave(name.trim())
    onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={title}
      width={420}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!name.trim()} onClick={save}>
            {action}
          </Button>
        </>
      }
    >
      <div className="p-5">
        <Input autoFocus value={name} placeholder={placeholder} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} onFocus={(e) => e.target.select()} />
      </div>
    </Dialog>
  )
}

/** Manage → Edit details: title, style and lyrics. */
function DetailsDialog({ songId, onClose }: { songId?: ID; onClose: () => void }): React.JSX.Element {
  const song = useDoc('songs', songId)
  const [title, setTitle] = useState('')
  const [style, setStyle] = useState('')
  const [lyrics, setLyrics] = useState('')
  useEffect(() => {
    if (!song) return
    setTitle(song.title)
    setStyle(song.style)
    setLyrics(song.lyrics ?? '')
    // Only when a different song opens — not on every background update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song?.id])
  const save = (): void => {
    if (!songId) return
    void patchSong(songId, { title: title.trim() || 'Untitled', style: style.trim(), lyrics: lyrics.trim() ? lyrics : undefined })
    onClose()
  }
  return (
    <Dialog
      open={!!songId}
      onOpenChange={(o) => !o && onClose()}
      title="Edit details"
      description="What the library shows and searches. The audio stays as it is."
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <Field label="Title">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Style">
          <Textarea value={style} minRows={2} maxRows={6} onChange={(e) => setStyle(e.target.value)} placeholder="Genre, mood, instruments, vocals" />
        </Field>
        <Field label="Lyrics">
          <Textarea value={lyrics} minRows={6} maxRows={16} onChange={(e) => setLyrics(e.target.value)} placeholder="[Verse]…" className="font-mono text-[12px]" />
        </Field>
      </div>
    </Dialog>
  )
}

function DeleteForeverDialog({ songIds, onClose }: { songIds?: ID[]; onClose: () => void }): React.JSX.Element {
  const [files, setFiles] = useState(false)
  useEffect(() => {
    if (songIds) setFiles(false)
  }, [songIds])
  const n = songIds?.length ?? 0
  const one = n === 1 ? db.get('songs', songIds![0]) : undefined
  return (
    <Dialog
      open={!!songIds}
      onOpenChange={(o) => !o && onClose()}
      title={one ? `Delete “${one.title}” forever?` : `Delete ${n} songs forever?`}
      width={440}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            icon={<Trash2 className="size-3.5" />}
            onClick={() => {
              if (songIds) void deleteSongsForever(songIds, files)
              onClose()
            }}
          >
            Delete forever
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5">
        <p className="text-[12.5px] text-fg-2">{n === 1 ? 'The song leaves your library and its playlists. This can’t be undone.' : 'They leave your library and playlists. This can’t be undone.'}</p>
        <label className={cn('flex cursor-default items-start justify-between gap-4 rounded-xl border border-line bg-white/[0.03] p-3')}>
          <div>
            <div className="text-[12.5px] font-medium">Also delete the audio and artwork files</div>
            <div className="mt-0.5 text-[11.5px] text-fg-3">Otherwise they stay in Assets. Files something else still uses are kept.</div>
          </div>
          <Switch checked={files} onChange={setFiles} />
        </label>
      </div>
    </Dialog>
  )
}
