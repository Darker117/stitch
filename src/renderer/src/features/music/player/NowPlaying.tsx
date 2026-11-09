// Now Playing, everywhere else in the app: leaving the music studio no longer stops the song. A pop-out card stack
// (components/shell/card-stack, the generation queue's look) sits above the queue in the corner: the song at rest;
// hovered (or tapped on a phone), the controls and what's up next slide out from under it, with "Open in Music"
// and "Close" (stops it until something plays again). Hidden on the music pages, where the player bar is.
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { create } from 'zustand'
import { Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { EqBars } from '@/components/audio'
import { CARD_H, CardStack, marqueeWords, StackCardBody, StackLink, WordMarquee, type StackCard } from '@/components/shell/card-stack'
import { POPOUT_GAP, usePopouts } from '@/components/shell/popouts'
import { SongArt } from '../library/Cover'
import { clock } from '../library/song-utils'
import { currentDuration, currentTime, useCurrentSongId, usePlayer, usePlayheadFrame, useSong } from './store'

/** Shown once something played this session; Close hides it until the next play. */
const useNowPlayingView = create<{ shown: boolean }>(() => ({ shown: false }))
usePlayer.subscribe((s, prev) => {
  if (s.playing && !prev.playing) useNowPlayingView.setState({ shown: true })
})

function Thumb({ song }: { song: Song }): React.JSX.Element {
  return song.coverAssetId ? <SongArt song={song} className="size-full" /> : <WordMarquee words={marqueeWords(song.title)} />
}

function PlayPause({ size = 'sm' }: { size?: 'sm' | 'md' }): React.JSX.Element {
  const playing = usePlayer((s) => s.playing)
  return (
    <motion.button
      whileTap={{ scale: 0.9 }}
      transition={spring}
      aria-label={playing ? 'Pause' : 'Play'}
      onClick={(e) => {
        e.stopPropagation()
        usePlayer.getState().toggle()
      }}
      className={cn('clay-accent grid shrink-0 place-items-center rounded-full bg-grad text-white', size === 'md' ? 'size-9' : 'size-8')}
    >
      {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
    </motion.button>
  )
}

/** The playhead: a milled line that fills in the accent, click to seek; times either side. */
function Seek(): React.JSX.Element {
  const fill = useRef<HTMLSpanElement>(null)
  const now = useRef<HTMLSpanElement>(null)
  const len = useRef<HTMLSpanElement>(null)
  usePlayheadFrame((t, d) => {
    if (fill.current) fill.current.style.transform = `scaleX(${d > 0 ? Math.min(1, t / d) : 0})`
    if (now.current) now.current.textContent = clock(t)
    if (len.current) len.current.textContent = clock(d)
  })
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <span ref={now} className="w-8 shrink-0 text-right font-mono text-[10px] text-fg-3 tabular-nums">
        {clock(currentTime())}
      </span>
      <span
        role="slider"
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.round(currentDuration())}
        aria-valuenow={Math.round(currentTime())}
        tabIndex={0}
        onClick={(e) => {
          e.stopPropagation()
          const r = e.currentTarget.getBoundingClientRect()
          usePlayer.getState().seek(((e.clientX - r.left) / r.width) * currentDuration())
        }}
        className="milled relative h-1.5 min-w-0 flex-1 cursor-pointer overflow-hidden rounded-full"
      >
        <span ref={fill} className="absolute inset-0 origin-left rounded-full bg-grad shadow-[0_0_8px_var(--glow)]" style={{ transform: 'scaleX(0)' }} />
      </span>
      <span ref={len} className="w-8 shrink-0 font-mono text-[10px] text-fg-3 tabular-nums">
        {clock(currentDuration())}
      </span>
    </div>
  )
}

function Skip({ dir }: { dir: 'prev' | 'next' }): React.JSX.Element {
  return (
    <motion.button
      whileTap={{ scale: 0.86 }}
      transition={spring}
      aria-label={dir === 'prev' ? 'Previous' : 'Next'}
      onClick={(e) => {
        e.stopPropagation()
        if (dir === 'prev') usePlayer.getState().prev()
        else usePlayer.getState().next()
      }}
      className="clay-ghost grid size-8 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg"
    >
      {dir === 'prev' ? <SkipBack className="size-3.5 fill-current" /> : <SkipForward className="size-3.5 fill-current" />}
    </motion.button>
  )
}

function Controls(): React.JSX.Element {
  return (
    <div className="glass-strong flex h-full items-center gap-1.5 rounded-[16px] px-2.5 shadow-[0_14px_34px_-14px_rgb(0_0_0/0.85),inset_0_1px_0_rgb(255_255_255/0.07)]">
      <Skip dir="prev" />
      <PlayPause size="md" />
      <Skip dir="next" />
      <Seek />
    </div>
  )
}

function UpNext({ id }: { id: string }): React.JSX.Element | null {
  const song = useSong(id)
  if (!song) return null
  return <StackCardBody thumb={<Thumb song={song} />} caption="Up next" title={song.title || 'Untitled'} right={<SkipForward className="size-3.5 shrink-0 text-fg-3" />} />
}

export function NowPlayingPopout({ phone }: { phone?: boolean }): React.JSX.Element | null {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const shown = useNowPlayingView((s) => s.shown)
  const id = useCurrentSongId()
  const song = useSong(id)
  const playing = usePlayer((s) => s.playing)
  const next = usePlayer((s) => s.queue[s.index + 1])
  const upcoming = usePlayer((s) => Math.max(0, s.queue.length - s.index - 1))
  const tray = usePopouts((s) => s.tray)
  const dock = usePopouts((s) => s.dock)
  const right = usePopouts((s) => s.right)
  const lift = usePopouts((s) => s.lift)
  const strata = usePopouts((s) => s.strata)
  const [open, setOpen] = useState(false)
  // The music studio has its own player bar; the DAW route is its own page (the song keeps going there too).
  const onMusic = /^\/studio\/music(\/|$)/.test(pathname) && !pathname.startsWith('/studio/music/project/')
  useEffect(() => {
    if (onMusic) setOpen(false)
  }, [onMusic])
  if (!shown || !song || onMusic) return null

  const cards: StackCard[] = [
    {
      key: 'song',
      content: (
        <StackCardBody
          thumb={<Thumb song={song} />}
          caption={
            <span className="flex items-center gap-1.5">
              {playing && <EqBars className="h-2.5 text-accent" />}
              {playing ? 'Now playing' : 'Paused'}
            </span>
          }
          title={song.title || 'Untitled'}
          right={<PlayPause />}
        />
      )
    },
    { key: 'controls', content: <Controls /> },
    ...(next ? [{ key: `next:${next}`, content: <UpNext id={next} />, onClick: () => usePlayer.getState().next() }] : [])
  ]

  return (
    <motion.div
      data-popout="now-playing"
      className={cn('fixed z-40', phone ? 'inset-x-3' : 'right-[calc(var(--sar,0px)+16px)] w-[300px]')}
      style={phone ? { bottom: `calc(var(--tabbar, 64px) + var(--sab, 0px) + 10px)` } : { bottom: 'calc(var(--sab, 0px) + 16px)' }}
      initial={{ opacity: 0, y: 24, scale: 0.96 }}
      animate={{ opacity: 1, y: (phone ? -dock : -(tray ? tray + POPOUT_GAP : 0) - lift) - (strata ? strata + POPOUT_GAP : 0), x: phone ? 0 : -right, scale: 1 }}
      transition={spring}
    >
      <CardStack
        label="Now playing"
        cards={cards}
        open={open}
        onOpenChange={setOpen}
        max={3}
        cardH={CARD_H}
        badge={upcoming > 0 ? upcoming : undefined}
        footer={
          <>
            <StackLink onClick={() => navigate(`/studio/music/song/${song.id}`)}>Open in Music</StackLink>
            <span className="size-0.5 rounded-full bg-fg-3/60" />
            <StackLink
              onClick={() => {
                usePlayer.getState().pause()
                useNowPlayingView.setState({ shown: false })
                setOpen(false)
              }}
            >
              Close
            </StackLink>
          </>
        }
      />
    </motion.div>
  )
}
