// + Inspo: a playlist of the user's own songs that guides the next one's style — the style words they share are
// blended into the prompt. Create a playlist right here from songs in the library.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, Check, ListMusic, Music2, Plus } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { MusicCreateInput, Playlist, Song } from '@shared/music'
import type { ID } from '@shared/types'
import { thumbUrl } from '@/lib/api'
import { cn, formatDuration, pluralize } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { Input, SearchField } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'

type Inspo = NonNullable<MusicCreateInput['inspo']>

export function SongCover({ song, className }: { song: Pick<Song, 'coverAssetId' | 'id'> | undefined; className?: string }): React.JSX.Element {
  const img = useDoc('assets', song?.coverAssetId)
  return (
    <span className={cn('block overflow-hidden rounded-lg bg-grad-soft', className)}>
      {img ? <img src={thumbUrl(img.path, 160)} alt="" className="size-full object-cover" draggable={false} /> : <Music2 className="m-auto mt-[28%] size-1/2 text-fg-3" />}
    </span>
  )
}

function PlaylistArt({ playlist, songs }: { playlist: Playlist; songs: Map<ID, Song> }): React.JSX.Element {
  const first = playlist.songIds.map((id) => songs.get(id)).filter(Boolean) as Song[]
  const cover = useDoc('assets', playlist.coverAssetId)
  if (cover) return <img src={thumbUrl(cover.path, 120)} alt="" className="size-10 shrink-0 rounded-lg object-cover" />
  if (first.length >= 4)
    return (
      <span className="grid size-10 shrink-0 grid-cols-2 overflow-hidden rounded-lg">
        {first.slice(0, 4).map((s) => (
          <SongCover key={s.id} song={s} className="size-5 rounded-none" />
        ))}
      </span>
    )
  return <SongCover song={first[0]} className="size-10 shrink-0" />
}

export function InspoPicker({ open, onClose, value, onPick }: { open: boolean; onClose: () => void; value?: Inspo; onPick: (v: Inspo | undefined) => void }): React.JSX.Element {
  const playlists = useCollection('playlists')
  const allSongs = useCollection('songs')
  const songs = useMemo(() => new Map(allSongs.map((s) => [s.id, s])), [allSongs])
  const [q, setQ] = useState('')
  const [making, setMaking] = useState(false)
  const t = q.trim().toLowerCase()
  const list = playlists.filter((p) => !t || p.name.toLowerCase().includes(t))
  const pick = (v: Inspo | undefined): void => {
    onPick(v)
    onClose()
  }
  return (
    <Dialog open={open} onOpenChange={(o) => !o && (setMaking(false), onClose())} title={making ? 'New playlist' : 'Inspo'} width={520}>
      <AnimatePresence mode="wait" initial={false}>
        {making ? (
          <motion.div key="new" initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16 }} transition={{ duration: 0.25, ease }}>
            <NewPlaylist
              songs={allSongs}
              onBack={() => setMaking(false)}
              onCreated={(p) => {
                setMaking(false)
                pick({ playlistId: p.id })
              }}
            />
          </motion.div>
        ) : (
          <motion.div key="list" initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -16 }} transition={{ duration: 0.25, ease }} className="flex flex-col gap-3 p-4 max-md:p-3">
            <SearchField value={q} onChange={setQ} placeholder="Search playlists" />
            <p className="px-2 text-center text-[12.5px] leading-relaxed text-fg-2">
              Pick a playlist of your own songs to inspire your next creation.
              <br className="max-md:hidden" /> The styles they share guide the new song’s sound.
            </p>
            <div className="max-h-[50vh] overflow-y-auto">
              <Row icon={<span className="grid size-10 place-items-center rounded-lg border border-line-strong text-fg"><Plus className="size-4" /></span>} title="Create New Playlist" onClick={() => setMaking(true)} />
              {!!value?.songIds?.length && (
                <Row
                  icon={<span className="grid size-10 place-items-center rounded-lg bg-grad text-white"><ListMusic className="size-4" /></span>}
                  title="Songs you picked"
                  detail={pluralize(value.songIds.length, 'song')}
                  active={!value.playlistId}
                  onClick={() => pick({ songIds: value.songIds })}
                />
              )}
              {list.map((p) => (
                <Row
                  key={p.id}
                  icon={<PlaylistArt playlist={p} songs={songs} />}
                  title={p.name || 'Untitled'}
                  detail={pluralize(p.songIds.length, 'song')}
                  active={value?.playlistId === p.id}
                  disabled={!p.songIds.some((id) => songs.get(id)?.assetId)}
                  onClick={() => pick({ playlistId: p.id, songIds: value?.songIds })}
                />
              ))}
              {!list.length && t && <EmptyState className="py-8" icon={<ListMusic />} title="No playlists match" />}
            </div>
            {value && (
              <Button variant="ghost" size="sm" className="self-start" onClick={() => pick(undefined)}>
                Remove inspiration
              </Button>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </Dialog>
  )
}

function Row({ icon, title, detail, onClick, active, disabled }: { icon: React.ReactNode; title: string; detail?: string; onClick: () => void; active?: boolean; disabled?: boolean }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.99 }}
      transition={spring}
      onClick={onClick}
      disabled={disabled}
      className={cn('flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-white/[0.06] disabled:opacity-40', active && 'bg-white/[0.06]')}
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-fg">{title}</span>
        {detail && <span className="block text-[11.5px] text-fg-3">{detail}</span>}
      </span>
      {active && <Check className="size-4 text-accent" />}
    </motion.button>
  )
}

function NewPlaylist({ songs, onBack, onCreated }: { songs: Song[]; onBack: () => void; onCreated: (p: Playlist) => void }): React.JSX.Element {
  const [name, setName] = useState('')
  const [sel, setSel] = useState<ID[]>([])
  const [q, setQ] = useState('')
  const t = q.trim().toLowerCase()
  const usable = songs.filter((s) => s.assetId && s.status === 'done' && !s.trashedAt && (!t || s.title.toLowerCase().includes(t) || s.style.toLowerCase().includes(t)))
  const create = async (): Promise<void> => {
    const now = Date.now()
    const p: Playlist = { id: nanoid(10), name: name.trim() || 'Inspo', songIds: sel, createdAt: now, updatedAt: now }
    await db.put('playlists', p)
    onCreated(p)
  }
  return (
    <div className="flex flex-col gap-3 p-4 max-md:p-3">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" icon={<ArrowLeft className="size-3.5" />} onClick={onBack}>
          Back
        </Button>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Playlist name" className="flex-1" autoFocus />
      </div>
      <SearchField value={q} onChange={setQ} placeholder="Search your songs" />
      <div className="max-h-[46vh] min-h-[180px] overflow-y-auto">
        {usable.length ? (
          usable.map((s) => {
            const on = sel.includes(s.id)
            return (
              <button key={s.id} onClick={() => setSel((x) => (on ? x.filter((i) => i !== s.id) : [...x, s.id]))} className={cn('flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-white/[0.06]', on && 'bg-white/[0.05]')}>
                <SongCover song={s} className="size-10 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-semibold text-fg">{s.title}</span>
                  <span className="block truncate text-[11px] text-fg-3">{[formatDuration(s.duration), s.style].filter(Boolean).join(' · ')}</span>
                </span>
                <span className={cn('grid size-5 shrink-0 place-items-center rounded-md border transition', on ? 'border-transparent bg-grad text-white' : 'border-line-strong')}>{on && <Check className="size-3" strokeWidth={3} />}</span>
              </button>
            )
          })
        ) : (
          <EmptyState className="py-8" icon={<Music2 />} title="No finished songs yet" body="Make a few songs first — then gather the ones you like here." />
        )}
      </div>
      <Button variant="primary" disabled={!sel.length} onClick={() => void create()}>
        Create playlist{sel.length ? ` · ${pluralize(sel.length, 'song')}` : ''}
      </Button>
    </div>
  )
}
