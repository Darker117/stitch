// A song's artwork: the generated picture, or a theme gradient with the title; duration, play / pause
// overlay, a playing equalizer and the generating state with the job's progress.
import { useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Music2, Pause, Play } from 'lucide-react'
import type { Song } from '@shared/music'
import { thumbUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { jobStatusText, useGen } from '@/stores/gen'
import { ProgressRing } from '@/components/ui/misc'
import { MeshArt } from '@/components/art'
import { EqBars } from '@/components/audio'
import { useIsCurrent, useIsPlaying, usePlayer } from '../player/store'
import { clock, generating } from './song-utils'
import { NsfwVeil, useAssetNsfw } from '@/components/nsfw'

/** What a generating song is doing, with the render job's progress (0–1) when it has one. */
export function useSongProgress(song: Song): { text: string; value?: number } | null {
  const job = useGen((s) => (song.jobId ? s.jobs[song.jobId] : undefined))
  if (!generating(song)) return null
  if (song.status === 'writing') return { text: 'Writing lyrics & style…' }
  if (!job) return { text: song.status === 'queued' ? 'Queued' : 'Rendering…' }
  const value = job.progress?.max ? job.progress.value / job.progress.max : undefined
  return { text: jobStatusText(job), value }
}

/** Bars that dance on the song that's playing. */
export const Equalizer = EqBars

export function SongArt({ song, className, title = false, children }: { song: Song; className?: string; title?: boolean; children?: ReactNode }): React.JSX.Element {
  const cover = useDoc('assets', song.coverAssetId)
  // Artwork picked from an NSFW story's stills (or an NSFW character's pictures) blurs like it does everywhere.
  const nsfw = useAssetNsfw(cover)
  const [broken, setBroken] = useState(false)
  return (
    <div className={cn('relative overflow-hidden bg-white/[0.04]', className)}>
      {cover ? (
        <NsfwVeil state={nsfw} pill={false} className="absolute inset-0">
          <img src={thumbUrl(cover.path, 512)} alt="" loading="lazy" draggable={false} className="size-full object-cover" />
        </NsfwVeil>
      ) : (song.web?.artwork || song.live?.favicon) && !broken ? (
        // Free radio: the track's artwork (or the station's logo) from the internet; a dead link falls back to the mesh.
        <img src={song.web?.artwork ?? song.live?.favicon} alt="" loading="lazy" draggable={false} referrerPolicy="no-referrer" onError={() => setBroken(true)} className={cn('size-full', song.live ? 'bg-white/[0.06] object-contain p-[12%]' : 'object-cover')} />
      ) : (
        <MeshArt seed={`song:${song.id}`} icon={title ? undefined : <Music2 />} className="size-full">
          {title && (
            <div className="absolute inset-x-[9%] top-[9%] line-clamp-3 text-[clamp(10px,9cqw,28px)] leading-[1.05] font-semibold tracking-tight break-words text-white/90 [text-shadow:0_1px_12px_rgb(0_0_0/0.35)]">
              {song.title || 'Untitled'}
            </div>
          )}
        </MeshArt>
      )}
      {children}
    </div>
  )
}

/**
 * A song's cover for lists: click to play / pause. `size` in px (rows) or undefined to fill (grid).
 */
export function SongCover({
  song,
  onPlay,
  className,
  big,
  showDuration = true
}: {
  song: Song
  onPlay?: () => void
  className?: string
  /** Grid cards / song page: title on the gradient, bigger controls. */
  big?: boolean
  showDuration?: boolean
}): React.JSX.Element {
  const playing = useIsPlaying(song.id)
  const current = useIsCurrent(song.id)
  const progress = useSongProgress(song)
  const failed = song.status === 'error'
  const canPlay = !progress && !failed && !!song.assetId
  return (
    <SongArt song={song} title={big} className={cn('group/cover @container shrink-0', className)}>
      {/* play / pause */}
      {canPlay && onPlay && (
        <button
          onClick={(e) => {
            e.stopPropagation()
            onPlay()
          }}
          aria-label={playing ? 'Pause' : 'Play'}
          className={cn(
            'absolute inset-0 grid place-items-center bg-black/35 opacity-0 transition-opacity duration-200 group-hover/cover:opacity-100 focus-visible:opacity-100',
            current && 'bg-black/40 opacity-100',
            'max-md:opacity-0'
          )}
        >
          <motion.span whileHover={{ scale: 1.08 }} whileTap={{ scale: 0.92 }} transition={spring} className={cn('grid place-items-center rounded-full bg-white/90 text-black shadow-lg', big ? 'size-14' : 'size-8')}>
            {playing ? (
              <>
                <Equalizer className={cn('group-hover/cover:hidden', big ? 'h-5' : 'h-3')} />
                <Pause className={cn('hidden fill-current group-hover/cover:block', big ? 'size-5' : 'size-3.5')} />
              </>
            ) : (
              <Play className={cn('ml-0.5 fill-current', big ? 'size-5' : 'size-3.5')} />
            )}
          </motion.span>
        </button>
      )}
      {/* phone: a quiet equalizer on the playing one */}
      {current && playing && <span className="pointer-events-none absolute top-1.5 left-1.5 grid size-5 place-items-center rounded-md bg-black/55 text-white md:hidden"><Equalizer className="h-2.5" /></span>}

      {/* generating */}
      <AnimatePresence>
        {progress && (
          <motion.div
            key="gen"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3, ease }}
            className="absolute inset-0 grid place-items-center bg-black/45 backdrop-blur-[2px]"
          >
            <div className="shimmer absolute inset-0 opacity-40" />
            <div className="relative grid place-items-center">
              <ProgressRing value={progress.value} size={big ? 56 : 30} stroke={big ? 3.5 : 2.5} />
              {progress.value !== undefined && (
                <span className={cn('absolute font-mono font-medium text-white tabular-nums', big ? 'text-[13px]' : 'text-[9.5px]')}>{Math.round(progress.value * 100)}</span>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {failed && (
        <div className="absolute inset-0 grid place-items-center bg-black/50">
          <AlertTriangle className={cn('text-danger', big ? 'size-7' : 'size-4')} />
        </div>
      )}
      {/* artwork being painted */}
      {song.coverJobId && !progress && (
        <span className="pointer-events-none absolute top-1 right-1 grid size-4.5 place-items-center rounded-full bg-black/60" title="Painting artwork…">
          <ProgressRing size={14} stroke={2} />
        </span>
      )}
      {showDuration && !progress && !!song.duration && (
        <span className={cn('pointer-events-none absolute right-1 bottom-1 rounded-md bg-black/60 px-1 font-mono font-medium text-white/90 tabular-nums backdrop-blur-sm', big ? 'right-2 bottom-2 px-1.5 py-0.5 text-[11px]' : 'text-[9.5px] leading-4')}>
          {clock(song.duration)}
        </span>
      )}
    </SongArt>
  )
}

/** Play a song from a list (the list becomes the queue). */
export function playFrom(ids: string[], id: string): void {
  usePlayer.getState().play(ids, Math.max(0, ids.indexOf(id)))
}
