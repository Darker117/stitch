// Library → Playlists: Liked songs + your playlists (create, rename, delete, play all, shuffle); a playlist
// opens to its songs in order (drag to reorder, remove).
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { motion, Reorder, useDragControls } from 'motion/react'
import { ChevronLeft, GripVertical, Heart, ListEnd, ListMusic, MoreHorizontal, Pencil, Play, Shuffle, ThumbsUp, Trash2, X } from 'lucide-react'
import type { ID } from '@shared/types'
import type { Playlist, Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { spring, springSoft } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { Button, IconButton } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/misc'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { usePlayer, useIsPlaying } from '../../player/store'
import { Equalizer, SongArt } from '../Cover'
import { openLibraryDialog } from '../dialogs'
import { SongList } from '../SongList'
import { SongMenu } from '../SongMenu'
import { clock, playable } from '../song-utils'
import { Card, CardGrid, Mosaic, NewCard } from './common'

function totalTime(songs: Song[]): string {
  const t = songs.reduce((n, s) => n + (s.duration ?? 0), 0)
  if (!t) return ''
  const m = Math.round(t / 60)
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.max(1, m)} min`
}

function playAll(songs: Song[], shuffle = false): void {
  const ids = songs.filter(playable).map((s) => s.id)
  if (!ids.length) return
  const p = usePlayer.getState()
  // Shuffle switches shuffle on (the player shuffles what follows the first song); Play keeps the mode.
  if (shuffle && !p.shuffle) p.toggleShuffle()
  p.play(ids, shuffle || p.shuffle ? Math.floor(Math.random() * ids.length) : 0)
}

function usePlaylistSongs(p: Playlist | undefined, byId: Map<ID, Song>): Song[] {
  return useMemo(() => (p ? p.songIds.map((id) => byId.get(id)).filter((s): s is Song => !!s && !s.trashedAt) : []), [p, byId])
}

export function PlaylistsTab({ openId }: { openId?: string }): React.JSX.Element {
  const playlists = useCollection('playlists')
  const songs = useCollection('songs')
  const navigate = useNavigate()
  const byId = useMemo(() => new Map(songs.map((s) => [s.id, s])), [songs])
  const liked = useMemo(() => songs.filter((s) => s.liked && !s.trashedAt).sort((a, b) => b.updatedAt - a.updatedAt), [songs])
  if (openId === 'liked') return <LikedDetail songs={liked} />
  if (openId) return <PlaylistDetail id={openId} byId={byId} />
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-8 max-md:px-3">
      <CardGrid min={190}>
        <NewCard label="New playlist" hint="Collect songs to play together" onClick={() => openLibraryDialog({ kind: 'new-playlist', songIds: [] })} />
        <Card onOpen={() => navigate('/studio/music/library/playlists/liked')}>
          <div className="relative grid aspect-square w-full place-items-center overflow-hidden bg-grad">
            <div className="absolute inset-0 bg-[radial-gradient(90%_70%_at_30%_20%,rgb(255_255_255/0.28),transparent)]" />
            <ThumbsUp className="relative size-12 fill-white/90 text-white/90 drop-shadow-lg" />
            <PlayFab onClick={() => playAll(liked)} disabled={!liked.length} />
          </div>
          <CardText title="Liked songs" sub={`${liked.length} ${liked.length === 1 ? 'song' : 'songs'}`} />
        </Card>
        {playlists.map((p) => (
          <PlaylistCard key={p.id} p={p} byId={byId} onOpen={() => navigate(`/studio/music/library/playlists/${p.id}`)} />
        ))}
      </CardGrid>
    </div>
  )
}

function CardText({ title, sub }: { title: string; sub?: string }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-0.5 px-3 pt-2.5 pb-3">
      <div className="truncate text-[13px] font-semibold tracking-tight">{title}</div>
      {sub && <div className="truncate text-[11.5px] text-fg-3">{sub}</div>}
    </div>
  )
}

function PlayFab({ onClick, disabled }: { onClick: () => void; disabled?: boolean }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.9 }}
      transition={spring}
      disabled={disabled}
      aria-label="Play"
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className="absolute right-2.5 bottom-2.5 grid size-10 translate-y-1.5 place-items-center rounded-full bg-fg text-bg opacity-0 shadow-[0_8px_24px_-6px_rgb(0_0_0/0.7)] transition-[opacity,translate] duration-300 ease-[var(--ease-out)] group-hover:translate-y-0 group-hover:opacity-100 disabled:hidden max-md:translate-y-0 max-md:opacity-100"
    >
      <Play className="ml-0.5 size-4 fill-current" />
    </motion.button>
  )
}

function PlaylistMenuItems({ p, songs }: { p: Playlist; songs: Song[] }): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <>
      <MenuItem icon={<Play />} disabled={!songs.length} onSelect={() => playAll(songs)}>
        Play
      </MenuItem>
      <MenuItem icon={<Shuffle />} disabled={!songs.length} onSelect={() => playAll(songs, true)}>
        Shuffle
      </MenuItem>
      <MenuItem icon={<ListEnd />} disabled={!songs.length} onSelect={() => usePlayer.getState().enqueue(songs.map((s) => s.id))}>
        Add to Queue
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<Pencil />} onSelect={() => openLibraryDialog({ kind: 'rename-playlist', playlistId: p.id })}>
        Rename
      </MenuItem>
      <MenuItem
        icon={<Trash2 />}
        danger
        onSelect={() =>
          openLibraryDialog({
            kind: 'confirm',
            title: `Delete “${p.name}”?`,
            body: 'The playlist goes; its songs stay in your library.',
            run: () => {
              void db.remove('playlists', p.id)
              navigate('/studio/music/library/playlists')
            }
          })
        }
      >
        Delete playlist
      </MenuItem>
    </>
  )
}

function PlaylistCard({ p, byId, onOpen }: { p: Playlist; byId: Map<ID, Song>; onOpen: () => void }): React.JSX.Element {
  const songs = usePlaylistSongs(p, byId)
  return (
    <Card onOpen={onOpen} menu={<PlaylistMenuItems p={p} songs={songs} />}>
      <Mosaic songs={songs} seed={p.id}>
        <PlayFab onClick={() => playAll(songs)} disabled={!songs.some(playable)} />
      </Mosaic>
      <CardText title={p.name} sub={[`${songs.length} ${songs.length === 1 ? 'song' : 'songs'}`, totalTime(songs)].filter(Boolean).join(' · ')} />
    </Card>
  )
}

function DetailHeader({ art, title, sub, songs, actions }: { art: React.ReactNode; title: string; sub: string; songs: Song[]; actions?: React.ReactNode }): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <div className="flex shrink-0 flex-col gap-4 px-6 pt-4 max-md:px-3">
      <button onClick={() => navigate('/studio/music/library/playlists')} className="flex w-fit items-center gap-1 text-[12px] font-medium text-fg-3 transition-colors hover:text-fg">
        <ChevronLeft className="size-3.5" /> Playlists
      </button>
      <div className="flex items-end gap-5 max-md:gap-3.5">
        <div className="size-[140px] shrink-0 overflow-hidden rounded-2xl shadow-[0_20px_50px_-20px_rgb(0_0_0/0.8)] ring-1 ring-line max-md:size-[96px]">{art}</div>
        <div className="flex min-w-0 flex-col gap-1.5 pb-1">
          <span className="label-caps">Playlist</span>
          <h2 className="display truncate text-[30px] max-md:text-[22px]">{title}</h2>
          <span className="text-[12px] text-fg-3">{sub}</span>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button variant="primary" className="rounded-full" icon={<Play className="size-3.5 fill-current" />} disabled={!songs.some(playable)} onClick={() => playAll(songs)}>
              Play
            </Button>
            <Button className="rounded-full" icon={<Shuffle className="size-3.5" />} disabled={!songs.some(playable)} onClick={() => playAll(songs, true)}>
              Shuffle
            </Button>
            {actions}
          </div>
        </div>
      </div>
    </div>
  )
}

function LikedDetail({ songs }: { songs: Song[] }): React.JSX.Element {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DetailHeader
        art={
          <div className="grid size-full place-items-center bg-grad">
            <Heart className="size-10 fill-white/90 text-white/90" />
          </div>
        }
        title="Liked songs"
        sub={[`${songs.length} ${songs.length === 1 ? 'song' : 'songs'}`, totalTime(songs)].filter(Boolean).join(' · ')}
        songs={songs}
      />
      <SongList songs={songs} listKey="liked" inset="px-6 max-md:px-3" empty={<EmptyState icon={<ThumbsUp />} title="No liked songs yet" body="Give a song a thumbs up and it shows up here." />} />
    </div>
  )
}

function PlaylistDetail({ id, byId }: { id: ID; byId: Map<ID, Song> }): React.JSX.Element {
  const p = useDoc('playlists', id)
  const songs = usePlaylistSongs(p, byId)
  if (!p) return <EmptyState icon={<ListMusic />} title="Playlist not found" body="It may have been deleted." />
  const reorder = (ids: ID[]): void => {
    // Songs the list hides (trashed) keep their place at the end.
    const hidden = p.songIds.filter((x) => !ids.includes(x))
    void db.patch('playlists', p.id, { songIds: [...ids, ...hidden], updatedAt: Date.now() })
  }
  const ids = songs.map((s) => s.id)
  const playIds = songs.filter(playable).map((s) => s.id)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DetailHeader
        art={<Mosaic songs={songs} seed={p.id} className="size-full" />}
        title={p.name}
        sub={[`${songs.length} ${songs.length === 1 ? 'song' : 'songs'}`, totalTime(songs)].filter(Boolean).join(' · ')}
        songs={songs}
        actions={
          <Menu
            trigger={
              <IconButton label="More" variant="secondary" className="size-9 rounded-full">
                <MoreHorizontal className="size-4" />
              </IconButton>
            }
          >
            <PlaylistMenuItems p={p} songs={songs} />
          </Menu>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-8 max-md:px-3">
        {!songs.length ? (
          <EmptyState icon={<ListMusic />} title="An empty playlist" body="Use “Add to Playlist” from any song’s ⋯ menu, or select songs and add them together." />
        ) : (
          <Reorder.Group as="div" axis="y" values={ids} onReorder={reorder} className="flex flex-col gap-0.5">
            {songs.map((s, i) => (
              <PlaylistRow key={s.id} song={s} n={i + 1} onPlay={() => usePlayer.getState().play(playIds, Math.max(0, playIds.indexOf(s.id)))} onRemove={() => void db.patch('playlists', p.id, { songIds: p.songIds.filter((x) => x !== s.id), updatedAt: Date.now() })} />
            ))}
          </Reorder.Group>
        )}
      </div>
    </div>
  )
}

function PlaylistRow({ song, n, onPlay, onRemove }: { song: Song; n: number; onPlay: () => void; onRemove: () => void }): React.JSX.Element {
  const controls = useDragControls()
  const playing = useIsPlaying(song.id)
  return (
    <Reorder.Item as="div" value={song.id} dragListener={false} dragControls={controls} transition={springSoft} whileDrag={{ scale: 1.01, boxShadow: '0 18px 40px -18px rgb(0 0 0 / 0.8)' }} className="relative rounded-xl bg-[color-mix(in_oklab,var(--panel-solid)_0%,transparent)]">
      <div onClick={() => playable(song) && onPlay()} className={cn('group flex items-center gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-white/[0.045]', playing && 'bg-white/[0.045]')}>
        <span onPointerDown={(e) => controls.start(e)} onClick={(e) => e.stopPropagation()} className="grid h-9 w-4 shrink-0 cursor-grab touch-none place-items-center text-fg-3 opacity-0 group-hover:opacity-100 hover:text-fg active:cursor-grabbing max-md:opacity-100" title="Drag to reorder">
          <GripVertical className="size-4" />
        </span>
        <span className="w-5 shrink-0 text-center text-[12px] text-fg-3 tabular-nums">{playing ? <Equalizer className="mx-auto h-3 text-accent" /> : n}</span>
        <SongArt song={song} className="size-10 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1">
          <div className={cn('truncate text-[13px] font-medium', playing && 'text-accent')}>{song.title || 'Untitled'}</div>
          <div className="truncate text-[11.5px] text-fg-3">{song.style || '—'}</div>
        </div>
        <span className="shrink-0 font-mono text-[11px] text-fg-3 tabular-nums max-md:hidden">{song.duration ? clock(song.duration) : ''}</span>
        <div className="flex shrink-0 items-center" onClick={(e) => e.stopPropagation()}>
          <IconButton label="Remove from playlist" size="sm" onClick={onRemove} className="opacity-0 group-hover:opacity-100 max-md:opacity-100">
            <X className="size-3.5" />
          </IconButton>
          <SongMenu
            song={song}
            trigger={
              <button aria-label="More" className="grid size-8 place-items-center rounded-full text-fg-3 transition-colors hover:bg-white/[0.08] hover:text-fg data-[state=open]:bg-white/[0.08]">
                <MoreHorizontal className="size-4" />
              </button>
            }
          />
        </div>
      </div>
    </Reorder.Item>
  )
}
