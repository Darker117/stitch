// A song's own page (/studio/music/song/:id): big cover, title, style, play, likes, Remix / Edit / Share / ⋯,
// the waveform, lyrics, the facts, versions and stems.
import { useNavigate, useParams } from 'react-router'
import { motion } from 'motion/react'
import { ChevronLeft, Library, MoreHorizontal, Music2, Pause, Pin, Play, Radio, Repeat2, Share2, Sparkles } from 'lucide-react'
import { cn, timeAgo } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import type { Song } from '@shared/music'
import { Button } from '@/components/ui/button'
import { Menu, MenuItem } from '@/components/ui/overlay'
import { EmptyState, ProgressBar } from '@/components/ui/misc'
import { Waveform } from '../components/Waveform'
import { useIsCurrent, useIsPlaying, usePlayer, usePlayerTime } from '../player/store'
import { radioFromSong } from '../engine/radio'
import { SongArt, SongCover, useSongProgress } from './Cover'
import { togglePin } from './ops'
import { SongFacts, SongHeading, SongLyrics, SongStems, SongVersions } from './SongInfo'
import { RemixMenu, ShareMenu, SongMenu } from './SongMenu'
import { LikeButtons, RowAction } from './SongRow'
import { clock, playable } from './song-utils'

export function SongPage(): React.JSX.Element {
  const { id } = useParams()
  const song = useDoc('songs', id)
  const navigate = useNavigate()
  if (!song)
    return (
      <EmptyState
        icon={<Music2 />}
        title="Song not found"
        body="It may have been deleted."
        action={
          <Button size="sm" onClick={() => navigate('/studio/music/library/songs')}>
            Library
          </Button>
        }
      />
    )
  return <SongView song={song} />
}

function SongView({ song }: { song: Song }): React.JSX.Element {
  const navigate = useNavigate()
  const playing = useIsPlaying(song.id)
  const current = useIsCurrent(song.id)
  const playhead = usePlayerTime(current)
  const playerDur = usePlayer((s) => (current ? s.duration : 0))
  const time = current ? playhead : undefined
  const progress = useSongProgress(song)
  const can = playable(song)
  const play = (): void => usePlayer.getState().playSong(song.id)
  return (
    <div className="relative h-full overflow-y-auto">
      {/* the cover, blurred, as the page's light */}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[420px] overflow-hidden">
        <SongArt song={song} className="absolute -inset-20 scale-110 opacity-30 blur-[70px] saturate-150" />
        <div className="absolute inset-0 bg-gradient-to-b from-transparent via-transparent to-[var(--panel-solid)] opacity-80" />
      </div>
      <div className="relative mx-auto flex max-w-[1100px] flex-col gap-8 px-8 pt-5 pb-12 max-md:gap-6 max-md:px-4 max-md:pt-3">
        <button onClick={() => navigate(-1)} className="flex w-fit items-center gap-1 text-[12px] font-medium text-fg-3 transition-colors hover:text-fg">
          <ChevronLeft className="size-3.5" /> Back
        </button>
        <div className="flex items-end gap-8 max-md:flex-col max-md:items-stretch max-md:gap-5">
          <motion.div initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.5, ease }} className="shrink-0">
            <SongCover song={song} big onPlay={play} className="size-[260px] rounded-3xl shadow-[0_30px_70px_-25px_rgb(0_0_0/0.85)] ring-1 ring-white/10 max-md:mx-auto max-md:size-[min(72vw,300px)]" />
          </motion.div>
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease, delay: 0.05 }} className="flex min-w-0 flex-1 flex-col gap-4">
            <SongHeading song={song} big />
            {progress ? (
              <div className="flex max-w-md items-center gap-3">
                <ProgressBar value={progress.value} className="flex-1" />
                <span className="text-[12px] text-fg-3">{progress.text}</span>
              </div>
            ) : song.status === 'error' ? (
              <p className="text-[12.5px] text-danger">{song.error ?? 'It didn’t render.'}</p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" size="lg" className="rounded-full px-6" disabled={!can} icon={playing ? <Pause className="size-4 fill-current" /> : <Play className="size-4 fill-current" />} onClick={play}>
                {playing ? 'Pause' : 'Play'}
              </Button>
              <LikeButtons song={song} />
              <RowAction label={song.pinned ? 'Unpin' : 'Pin to the top'} active={song.pinned} onClick={() => void togglePin(song)}>
                <Pin className={cn(song.pinned && 'fill-current')} />
              </RowAction>
              <span className="mx-1 h-6 w-px bg-line" />
              <RemixMenu
                song={song}
                align="start"
                trigger={
                  <Button variant="secondary" className="rounded-full" icon={<Repeat2 className="size-4" />} disabled={song.status !== 'done'}>
                    Remix
                  </Button>
                }
              />
              <ShareMenu
                song={song}
                trigger={
                  <Button variant="secondary" className="rounded-full" icon={<Share2 className="size-4" />}>
                    Share
                  </Button>
                }
              />
              <Menu
                align="start"
                trigger={
                  <Button variant="ghost" className="rounded-full" icon={<Radio className="size-4" />} disabled={!can}>
                    Radio
                  </Button>
                }
              >
                <MenuItem icon={<Sparkles />} onSelect={() => radioFromSong(song.id)} description="Stitch makes new songs like it, the next while one plays">
                  New songs like this
                </MenuItem>
                <MenuItem icon={<Library />} onSelect={() => usePlayer.getState().startRadio(song.id)} description="Songs like it that you already have">
                  From your library
                </MenuItem>
              </Menu>
              <SongMenu
                song={song}
                align="start"
                trigger={
                  <button aria-label="More" className="clay-ghost grid size-9 place-items-center rounded-full text-fg-2 hover:text-fg data-[state=open]:text-fg">
                    <MoreHorizontal className="size-4.5" />
                  </button>
                }
              />
            </div>
            <div className="text-[12px] text-fg-3">
              {[song.duration ? clock(song.duration) : null, `Made ${timeAgo(song.createdAt)}`, song.plays ? `${song.plays} ${song.plays === 1 ? 'play' : 'plays'}` : null].filter(Boolean).join(' · ')}
            </div>
          </motion.div>
        </div>

        {can && song.assetId && (
          <div className="milled rounded-2xl p-4">
            <Waveform assetId={song.assetId} duration={song.duration || playerDur} time={time} onSeek={(t) => (current ? usePlayer.getState().seek(t) : play())} height={72} points={240} />
          </div>
        )}

        <div className="grid grid-cols-[minmax(0,1fr)_340px] gap-8 max-lg:grid-cols-1">
          <div className="flex min-w-0 flex-col gap-3">
            <h3 className="label-caps">Lyrics</h3>
            {song.lyrics?.trim() && !/^\[instrumental\]$/i.test(song.lyrics.trim()) ? (
              <SongLyrics song={song} className="text-[13.5px] leading-7" />
            ) : (
              <p className="text-[12.5px] text-fg-3">{song.kind === 'sound' ? 'A sound — no lyrics.' : song.instrumental || song.lyrics?.trim() ? 'Instrumental.' : 'No lyrics stored with this song.'}</p>
            )}
            {song.description && (
              <div className="mt-4 flex flex-col gap-1.5">
                <h3 className="label-caps">Made from the idea</h3>
                <p className="selectable text-[12.5px] text-fg-2">{song.description}</p>
              </div>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            <div className="flex flex-col gap-2">
              <h3 className="label-caps">Details</h3>
              <SongFacts song={song} />
            </div>
            <SongStems song={song} />
            <SongVersions song={song} />
          </div>
        </div>
      </div>
    </div>
  )
}
