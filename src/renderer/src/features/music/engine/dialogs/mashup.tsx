// Mashup: pick a second song; both go to Create (+ Audio mashup) with their styles merged — Create mixes them into
// one bed and re-renders it as a new song.
import { useMemo, useState } from 'react'
import { Blend, Check, Play } from 'lucide-react'
import type { Song } from '@shared/music'
import { fileUrl } from '@/lib/api'
import { cn, formatDuration } from '@/lib/utils'
import { db, useCollection } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { EqBars, playPreview, stopPreview, usePreviewKey } from '@/components/audio'
import { useCreateDraft } from '../../create/draft'
import { SongCover } from '../../create/inspo'
import { DEFAULT_STRENGTH } from '../create'
import { mergeStyles } from '../styles'
import { songSeconds } from '../songs'
import { SongHeader, type ActionDialogProps } from './common'

export function MashupDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const songs = useCollection('songs')
  const [q, setQ] = useState('')
  const [other, setOther] = useState<Song | undefined>()
  const playing = usePreviewKey()
  const t = q.trim().toLowerCase()
  const list = useMemo(
    () => songs.filter((s) => s.id !== song.id && s.assetId && s.status === 'done' && !s.trashedAt && s.kind !== 'sound' && (!t || s.title.toLowerCase().includes(t) || s.style.toLowerCase().includes(t))),
    [songs, song.id, t]
  )
  const go = (): void => {
    if (!other?.assetId || !song.assetId) return
    stopPreview()
    useCreateDraft.getState().prefill({
      mode: 'advanced',
      model: 'auto',
      title: `${song.title} × ${other.title}`,
      style: mergeStyles(song.style, other.style),
      lyrics: song.instrumental ? (other.instrumental ? '' : other.lyrics) : song.lyrics,
      instrumental: !!song.instrumental && !!other.instrumental,
      workspaceId: song.workspaceId,
      audio: { assetId: song.assetId, songId: song.id, use: 'mashup', withAssetId: other.assetId, withSongId: other.id, strength: DEFAULT_STRENGTH.mashup }
    })
    onClose()
  }
  const preview = (s: Song): void => {
    const a = s.assetId ? db.get('assets', s.assetId) : undefined
    if (!a) return
    if (playing === `mash:${s.id}`) stopPreview()
    else void playPreview(fileUrl(a.path), `mash:${s.id}`)
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          stopPreview()
          onClose()
        }
      }}
      title="Mashup"
      description="Blend this song with another one — their music and styles become one new song."
      width={580}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Blend className="size-3.5" />} disabled={!other} onClick={go}>
            Continue in Create
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 p-5 max-md:p-4">
        <SongHeader song={song} />
        <div className="flex items-center gap-2 px-1 text-[11px] text-fg-3">
          <Blend className="size-3.5 text-accent" /> with
        </div>
        <SearchField value={q} onChange={setQ} placeholder="Search your songs" />
        <div className="max-h-[40vh] min-h-[200px] overflow-y-auto">
          {list.length ? (
            list.map((s) => {
              const on = other?.id === s.id
              return (
                <div key={s.id} className={cn('group flex items-center gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-white/[0.06]', on && 'bg-white/[0.06]')}>
                  <button onClick={() => preview(s)} aria-label="Preview" className="relative size-10 shrink-0 overflow-hidden rounded-lg">
                    <SongCover song={s} className="size-full" />
                    <span className="absolute inset-0 grid place-items-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">
                      {playing === `mash:${s.id}` ? <EqBars className="h-3" /> : <Play className="size-3.5 fill-current" />}
                    </span>
                  </button>
                  <button onClick={() => setOther(s)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] font-semibold text-fg">{s.title}</span>
                      <span className="block truncate text-[11px] text-fg-3">{[formatDuration(songSeconds(s)), s.style].filter(Boolean).join(' · ')}</span>
                    </span>
                    {on && <Check className="size-4 text-accent" />}
                  </button>
                </div>
              )
            })
          ) : (
            <EmptyState className="py-8" icon={<Blend />} title={t ? 'Nothing matches' : 'No other songs yet'} body={t ? undefined : 'Make or upload another song to mash this one with.'} />
          )}
        </div>
        {other && (
          <div className="rounded-xl border border-line bg-black/15 px-3 py-2 text-[11.5px] text-fg-2">
            <span className="label-caps mr-2">Style</span>
            {mergeStyles(song.style, other.style)}
          </div>
        )}
      </div>
    </Dialog>
  )
}
