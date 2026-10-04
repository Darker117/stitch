// The player bar at the bottom of every music page: cover + title, shuffle / prev / play / next / repeat,
// the seek bar with times, and queue, like, dislike, share, more, volume and info. Phones get a mini bar
// that opens a full now-playing sheet.
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Info, ListMusic, MoreHorizontal, MoreVertical, Pause, Play, Radio, Repeat, Repeat1, Share2, Shuffle, SkipBack, SkipForward, ThumbsDown, ThumbsUp, Volume, Volume1, Volume2, VolumeX } from 'lucide-react'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { ease, spring, springSnappy } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { Slider } from '@/components/ui/controls'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { isEditableTarget } from '@/features/studio/model'
import { Waveform } from '../components/Waveform'
import { SongArt } from '../library/Cover'
import { toggleDislike, toggleLike } from '../library/ops'
import { ShareMenu, SongMenu } from '../library/SongMenu'
import { clock } from '../library/song-utils'
import { useMusicUi } from '../library/store'
import { currentTime, useCurrentSongId, usePlayer, usePlayerTime, usePlayheadFrame, useSong } from './store'
import { Spinner } from '@/components/ui/misc'
import { usePopouts } from '@/components/shell/popouts'
import { useRadioStatus } from '../engine/radio'

function useCurrentSong(): Song | undefined {
  return useSong(useCurrentSongId())
}

/**
 * Seek bar: gradient fill, a thumb on hover, the time under the pointer, drag to scrub, arrows ±5 s. The fill
 * follows the playhead every frame by writing to the DOM (no re-render per frame).
 */
export function SeekBar({ className, big }: { className?: string; big?: boolean }): React.JSX.Element {
  const song = useCurrentSong()
  const dur = usePlayer((s) => s.duration) || song?.duration || 0
  const seek = usePlayer((s) => s.seek)
  const box = useRef<HTMLDivElement>(null)
  const fill = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLDivElement>(null)
  const dragging = useRef<number | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const paint = (t: number, d: number): void => {
    const f = d ? Math.max(0, Math.min(1, t / d)) : 0
    if (fill.current) fill.current.style.transform = `scaleX(${f})`
    if (thumb.current) thumb.current.style.transform = `translateX(${f * 100}%)`
    box.current?.setAttribute('aria-valuenow', String(Math.round(t)))
  }
  usePlayheadFrame((t, d) => {
    if (dragging.current === null) paint(t, d || dur)
  })
  const at = (clientX: number): number => {
    const r = box.current?.getBoundingClientRect()
    if (!r || !dur) return 0
    return Math.max(0, Math.min(dur, ((clientX - r.left) / r.width) * dur))
  }
  const scrub = (t: number | null): void => {
    dragging.current = t
    setDrag(t)
    if (t !== null) paint(t, dur)
  }
  return (
    <div
      ref={box}
      role="slider"
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(dur)}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') seek(currentTime() + 5)
        else if (e.key === 'ArrowLeft') seek(currentTime() - 5)
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
      onPointerDown={(e) => {
        if (!dur) return
        e.currentTarget.setPointerCapture(e.pointerId)
        scrub(at(e.clientX))
      }}
      onPointerMove={(e) => {
        const t = at(e.clientX)
        if (dragging.current !== null) scrub(t)
        setHover(t)
      }}
      onPointerUp={(e) => {
        if (dragging.current !== null) seek(at(e.clientX))
        scrub(null)
      }}
      onPointerLeave={() => setHover(null)}
      className={cn('group relative flex cursor-pointer touch-none items-center rounded-full outline-none', big ? 'h-6' : 'h-4', className)}
    >
      <div className={cn('milled relative w-full overflow-hidden rounded-full transition-transform duration-200 group-hover:scale-y-[1.5]', big ? 'h-2' : 'h-1.5', drag !== null && 'scale-y-[1.5]')}>
        {hover !== null && dur > 0 && <div className="absolute inset-0 origin-left bg-white/15" style={{ transform: `scaleX(${hover / dur})` }} />}
        <div ref={fill} className="absolute inset-0 origin-left rounded-full bg-grad shadow-[0_0_10px_var(--glow)]" style={{ transform: 'scaleX(0)' }} />
      </div>
      <div ref={thumb} className="pointer-events-none absolute inset-0">
        <span
          className={cn(
            'absolute top-1/2 left-0 block -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_2px_8px_rgb(0_0_0/0.45)] transition-[opacity,scale] duration-200',
            big ? 'size-3.5' : 'size-3',
            drag !== null || big ? 'scale-100 opacity-100' : 'scale-50 opacity-0 group-hover:scale-100 group-hover:opacity-100 group-focus-visible:opacity-100'
          )}
        />
      </div>
      <AnimatePresence>
        {hover !== null && dur > 0 && (
          <motion.span
            initial={{ opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.12 }}
            className="glass-strong pointer-events-none absolute -top-7 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] text-fg tabular-nums shadow-[var(--shadow-pop)]"
            style={{ left: `${(hover / dur) * 100}%`, translateX: '-50%' }}
          >
            {clock(hover)}
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  )
}

/** m:ss of the playhead (updated in place every frame) or of the song's length. */
function TimeLabel({ which, className }: { which: 'time' | 'duration'; className?: string }): React.JSX.Element {
  const song = useCurrentSong()
  const dur = usePlayer((s) => s.duration) || song?.duration || 0
  const el = useRef<HTMLSpanElement>(null)
  usePlayheadFrame((t) => {
    if (which === 'time' && el.current) {
      const text = clock(t)
      if (el.current.textContent !== text) el.current.textContent = text
    }
  })
  return (
    <span ref={el} className={cn('w-10 shrink-0 font-mono text-[11px] text-fg-3 tabular-nums', which === 'time' ? 'text-right' : 'text-left', className)}>
      {which === 'time' ? clock(currentTime()) : dur ? clock(dur) : '—'}
    </span>
  )
}

function TransportButton({ label, onClick, active, children, className, disabled }: { label: string; onClick: () => void; active?: boolean; children: React.ReactNode; className?: string; disabled?: boolean }): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <motion.button
        whileTap={{ scale: 0.86 }}
        transition={springSnappy}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        data-on={active ? 'true' : undefined}
        className={cn('clay-ghost relative grid size-8 place-items-center rounded-full disabled:opacity-35 [&>svg]:size-4', active ? 'glow-accent' : 'text-fg-2 hover:text-fg', className)}
      >
        {children}
      </motion.button>
    </Tooltip>
  )
}

export function PlayButton({ big, className }: { big?: boolean; className?: string }): React.JSX.Element {
  const playing = usePlayer((s) => s.playing)
  const loading = usePlayer((s) => s.loading)
  const toggle = usePlayer((s) => s.toggle)
  return (
    <motion.button
      whileTap={{ scale: 0.9 }}
      whileHover={{ scale: 1.05 }}
      transition={springSnappy}
      onClick={toggle}
      aria-label={playing ? 'Pause' : 'Play'}
      className={cn('clay-accent relative grid shrink-0 place-items-center rounded-full bg-grad text-white', big ? 'size-16' : 'size-10', className)}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span key={loading && playing ? 'loading' : playing ? 'pause' : 'play'} initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.5, opacity: 0 }} transition={springSnappy} className="grid place-items-center">
          {loading && playing ? (
            <Spinner className={big ? 'size-8' : 'size-5'} />
          ) : playing ? (
            <Pause className={cn('fill-current', big ? 'size-6' : 'size-4')} />
          ) : (
            <Play className={cn('ml-0.5 fill-current', big ? 'size-6' : 'size-4')} />
          )}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  )
}

export function Transport({ big }: { big?: boolean }): React.JSX.Element {
  const shuffle = usePlayer((s) => s.shuffle)
  const repeat = usePlayer((s) => s.repeat)
  const { toggleShuffle, cycleRepeat, prev, next } = usePlayer.getState()
  const size = big ? 'size-11 [&>svg]:size-5' : ''
  return (
    <div className={cn('flex items-center justify-center', big ? 'gap-5' : 'gap-2')}>
      <TransportButton label={shuffle ? 'Shuffle on' : 'Shuffle'} active={shuffle} onClick={toggleShuffle} className={size}>
        <Shuffle />
      </TransportButton>
      <TransportButton label="Previous" onClick={prev} className={size}>
        <SkipBack className="fill-current" />
      </TransportButton>
      <PlayButton big={big} />
      <TransportButton label="Next" onClick={next} className={size}>
        <SkipForward className="fill-current" />
      </TransportButton>
      <TransportButton label={repeat === 'off' ? 'Repeat' : repeat === 'all' ? 'Repeat all' : 'Repeat one'} active={repeat !== 'off'} onClick={cycleRepeat} className={size}>
        {repeat === 'one' ? <Repeat1 /> : <Repeat />}
      </TransportButton>
    </div>
  )
}

function VolumeControl(): React.JSX.Element {
  const volume = usePlayer((s) => s.volume)
  const muted = usePlayer((s) => s.muted)
  const { setVolume, toggleMute } = usePlayer.getState()
  const v = muted ? 0 : volume
  const Icon = v === 0 ? VolumeX : v < 0.34 ? Volume : v < 0.67 ? Volume1 : Volume2
  return (
    <div className="group/vol flex items-center gap-1.5">
      <BarIcon label={muted ? 'Unmute' : 'Mute'} onClick={toggleMute}>
        <Icon />
      </BarIcon>
      <Slider value={Math.round(v * 100)} onChange={(x) => setVolume(x / 100)} className="w-20 max-lg:w-14" />
    </div>
  )
}

function BarIcon({ label, onClick, active, children }: { label: string; onClick?: () => void; active?: boolean; children: React.ReactNode }): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <motion.button
        whileTap={{ scale: 0.86 }}
        transition={springSnappy}
        aria-label={label}
        onClick={onClick}
        data-on={active ? 'true' : undefined}
        className={cn('clay-ghost grid size-8 shrink-0 place-items-center rounded-full data-[state=open]:text-fg [&>svg]:size-4', active ? 'glow-accent' : 'text-fg-2 hover:text-fg')}
      >
        {children}
      </motion.button>
    </Tooltip>
  )
}

/** Space plays / pauses, ←/→ seek while no field has focus. */
function usePlayerKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target)) return
      if (document.querySelector('[role=dialog],[role=menu]')) return
      const p = usePlayer.getState()
      if (!p.queue.length) return
      if (e.code === 'Space') {
        e.preventDefault()
        p.toggle()
      } else if (e.key === 'ArrowRight' && e.shiftKey) p.seek(p.time + 5)
      else if (e.key === 'ArrowLeft' && e.shiftKey) p.seek(p.time - 5)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

export function PlayerBar(): React.JSX.Element {
  const compact = useCompact()
  const song = useCurrentSong()
  usePlayerKeys()
  return <AnimatePresence initial={false}>{song && (compact ? <MiniPlayer key="mini" song={song} /> : <DesktopBar key="bar" song={song} />)}</AnimatePresence>
}

function DesktopBar({ song }: { song: Song }): React.JSX.Element {
  const navigate = useNavigate()
  // The generation queue in the corner moves up over the bar while it's here.
  useEffect(() => {
    usePopouts.setState({ bar: 82 })
    return () => usePopouts.setState({ bar: 0 })
  }, [])
  const radio = usePlayer((s) => s.radio)
  const { queueOpen, setQueueOpen, details, openDetails } = useMusicUi()
  const open = (): void => {
    void navigate(`/studio/music/song/${song.id}`)
  }
  return (
    <motion.div
      initial={{ y: 80, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      exit={{ y: 80, opacity: 0 }}
      transition={spring}
      className="glass-strong relative z-10 mx-3 mb-3 grid h-[70px] shrink-0 grid-cols-[minmax(0,1fr)_minmax(320px,560px)_minmax(0,1fr)] items-center gap-4 rounded-[20px] px-3 shadow-[0_18px_40px_-18px_rgb(0_0_0/0.9),inset_0_1px_0_rgb(255_255_255/0.06)]"
    >
      <div className="flex min-w-0 items-center gap-3">
        <button onClick={open} className="shrink-0" aria-label="Open song">
          <SongArt song={song} className="size-11 rounded-xl shadow-[0_8px_20px_-10px_rgb(0_0_0/0.9)] ring-1 ring-white/10" />
        </button>
        <div className="min-w-0">
          <button onClick={open} className="block max-w-full truncate text-left text-[13px] font-semibold tracking-tight hover:underline">
            {song.title || 'Untitled'}
          </button>
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-fg-3">
            {radio && (
              <span className="inline-flex shrink-0 items-center gap-1 text-accent">
                <Radio className="size-3" /> {radio.ai ? 'AI Radio' : radio.free ? radio.title : 'Radio'} ·
              </span>
            )}
            {radio?.ai ? <RadioLine fallback={song.style} /> : <span className="truncate">{song.web ? song.web.artist : song.live ? 'Live' : song.style || (song.kind === 'upload' ? 'Upload' : '—')}</span>}
          </div>
        </div>
      </div>

      <div className="flex min-w-0 flex-col items-stretch gap-0.5">
        <Transport />
        <div className="flex items-center gap-2">
          <TimeLabel which="time" />
          <SeekBar className="flex-1" />
          <TimeLabel which="duration" />
        </div>
      </div>

      <div className="flex min-w-0 items-center justify-end gap-0.5">
        <BarIcon label="Queue" active={queueOpen} onClick={() => setQueueOpen(!queueOpen)}>
          <ListMusic />
        </BarIcon>
        <BarIcon label={song.liked ? 'Unlike' : 'Like'} active={song.liked} onClick={() => void toggleLike(song)}>
          <ThumbsUp className={cn(song.liked && 'fill-current text-accent')} />
        </BarIcon>
        <BarIcon label={song.disliked ? 'Remove dislike' : 'Dislike'} active={song.disliked} onClick={() => void toggleDislike(song)}>
          <ThumbsDown className={cn(song.disliked && 'fill-current')} />
        </BarIcon>
        {!song.web && !song.live && (
          <ShareMenu
            song={song}
            side="top"
            align="end"
            trigger={
              <button aria-label="Share" title="Share" className="clay-ghost grid size-8 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg data-[state=open]:text-fg max-xl:hidden">
                <Share2 className="size-4" />
              </button>
            }
          />
        )}
        <SongMenu
          song={song}
          side="top"
          trigger={
            <button aria-label="More" title="More" className="clay-ghost grid size-8 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg data-[state=open]:text-fg">
              <MoreVertical className="size-4" />
            </button>
          }
        />
        <VolumeControl />
        <BarIcon label="Song details" active={details === song.id} onClick={() => openDetails(details === song.id ? undefined : song.id)}>
          <Info />
        </BarIcon>
      </div>
    </motion.div>
  )
}

/** AI radio: how the next song is coming along (the song's style once it's queued). */
function RadioLine({ fallback }: { fallback: string }): React.JSX.Element {
  const { label, next } = useRadioStatus()
  return (
    <span className="flex min-w-0 items-center gap-1.5 truncate" title={label}>
      {next && <Spinner className="size-3 shrink-0" />}
      <span className="truncate">{label ?? fallback}</span>
    </span>
  )
}

function MiniProgress(): React.JSX.Element {
  const song = useCurrentSong()
  const bar = useRef<HTMLDivElement>(null)
  usePlayheadFrame((t, d) => {
    const dd = d || song?.duration || 0
    if (bar.current) bar.current.style.transform = `scaleX(${dd ? Math.min(1, t / dd) : 0})`
  })
  return (
    <div className="absolute inset-x-3 top-0 h-[2px] overflow-hidden rounded-full bg-white/10 [&>div]:shadow-[0_0_8px_var(--glow)]">
      <div ref={bar} className="absolute inset-0 origin-left bg-grad" style={{ transform: 'scaleX(0)' }} />
    </div>
  )
}

function MiniPlayer({ song }: { song: Song }): React.JSX.Element {
  const setNowPlaying = useMusicUi((s) => s.setNowPlaying)
  const next = usePlayer((s) => s.next)
  return (
    <>
      <motion.div
        initial={{ y: 80, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: 80, opacity: 0 }}
        transition={spring}
        onClick={() => setNowPlaying(true)}
        className="glass-strong relative z-10 mx-2.5 mb-2.5 flex h-[60px] shrink-0 items-center gap-3 overflow-hidden rounded-[18px] pr-2 pl-2 shadow-[0_18px_40px_-18px_rgb(0_0_0/0.9)]"
      >
        <MiniProgress />
        <SongArt song={song} className="size-11 shrink-0 rounded-xl" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight">{song.title || 'Untitled'}</div>
          <div className="truncate text-[11.5px] text-fg-3">{song.style || '—'}</div>
        </div>
        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
          <button onClick={() => void toggleLike(song)} aria-label="Like" data-on={song.liked ? 'true' : undefined} className={cn('clay-ghost grid size-10 place-items-center rounded-full', song.liked ? 'glow-accent' : 'text-fg-2')}>
            <ThumbsUp className={cn('size-4.5', song.liked && 'fill-current')} />
          </button>
          <PlayButton className="size-10" />
          <button onClick={next} aria-label="Next" className="clay-ghost grid size-10 place-items-center rounded-full text-fg-2">
            <SkipForward className="size-4.5 fill-current" />
          </button>
        </div>
      </motion.div>
      <NowPlayingSheet song={song} />
    </>
  )
}

/** Phone: the full player as a bottom sheet. */
function NowPlayingSheet({ song }: { song: Song }): React.JSX.Element {
  const navigate = useNavigate()
  const { nowPlaying, setNowPlaying, setQueueOpen, openDetails } = useMusicUi()
  const time = usePlayerTime(nowPlaying)
  const dur = usePlayer((s) => s.duration) || song.duration || 0
  const close = (): void => setNowPlaying(false)
  return (
    <Dialog open={nowPlaying} onOpenChange={(o) => !o && close()} hideClose className="max-h-[96vh]">
      <div className="flex flex-col gap-5 px-5 pt-2 pb-6">
        <div className="flex items-center justify-between">
          <button onClick={close} aria-label="Close" className="clay-ghost grid size-10 place-items-center rounded-full text-fg-2">
            <ChevronDown className="size-5" />
          </button>
          <span className="label-caps">Now playing</span>
          <SongMenu
            song={song}
            trigger={
              <button aria-label="More" className="clay-ghost grid size-10 place-items-center rounded-full text-fg-2">
                <MoreHorizontal className="size-5" />
              </button>
            }
          />
        </div>
        <motion.div initial={{ scale: 0.94, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ duration: 0.45, ease }} className="mx-auto w-full max-w-[340px]">
          <SongArt song={song} title className="@container aspect-square w-full rounded-3xl shadow-[0_30px_60px_-20px_rgb(0_0_0/0.8)] ring-1 ring-white/10" />
        </motion.div>
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <button
              onClick={() => {
                close()
                navigate(`/studio/music/song/${song.id}`)
              }}
              className="block max-w-full truncate text-left text-[19px] font-semibold tracking-tight"
            >
              {song.title || 'Untitled'}
            </button>
            <div className="truncate text-[12.5px] text-fg-3">{song.style || '—'}</div>
          </div>
          <button onClick={() => void toggleLike(song)} aria-label="Like" data-on={song.liked ? 'true' : undefined} className={cn('clay-btn grid size-10 place-items-center rounded-full', song.liked ? 'glow-accent' : 'text-fg-2')}>
            <ThumbsUp className={cn('size-4.5', song.liked && 'fill-current')} />
          </button>
          <button onClick={() => void toggleDislike(song)} aria-label="Dislike" data-on={song.disliked ? 'true' : undefined} className={cn('clay-btn grid size-10 place-items-center rounded-full', song.disliked ? 'glow-accent' : 'text-fg-2')}>
            <ThumbsDown className={cn('size-4.5', song.disliked && 'fill-current')} />
          </button>
        </div>
        <div className="flex flex-col gap-1">
          {song.assetId ? (
            <Waveform assetId={song.assetId} duration={dur} time={time} onSeek={(t) => usePlayer.getState().seek(t)} height={44} points={120} hoverTime={false} />
          ) : (
            <SeekBar big />
          )}
          <div className="flex justify-between">
            <TimeLabel which="time" className="text-left" />
            <TimeLabel which="duration" className="text-right" />
          </div>
        </div>
        <Transport big />
        <div className="flex items-center justify-around">
          <button
            onClick={() => {
              close()
              setQueueOpen(true)
            }}
            className="flex flex-col items-center gap-1 text-[11px] text-fg-3"
          >
            <ListMusic className="size-5 text-fg-2" /> Queue
          </button>
          {!song.web && !song.live && (
            <ShareMenu
              song={song}
              side="top"
              align="center"
              trigger={
                <button className="flex flex-col items-center gap-1 text-[11px] text-fg-3">
                  <Share2 className="size-5 text-fg-2" /> Share
                </button>
              }
            />
          )}
          <button
            onClick={() => {
              close()
              openDetails(song.id)
            }}
            className="flex flex-col items-center gap-1 text-[11px] text-fg-3"
          >
            <Info className="size-5 text-fg-2" /> Details
          </button>
        </div>
      </div>
    </Dialog>
  )
}
