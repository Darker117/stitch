// The right-hand panels of the music studio: the play queue (reorder, remove, clear, radio) and a song's
// details (cover, lyrics, facts, versions, stems). Phones get them as bottom sheets.
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion, Reorder, useDragControls } from 'motion/react'
import { ExternalLink, GripVertical, ListMusic, MoreHorizontal, Radio, Trash2, X } from 'lucide-react'
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { ease, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useCollection, useDoc } from '@/stores/db'
import { Button, IconButton } from '@/components/ui/button'
import { EmptyState, ProgressBar, Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { Waveform } from '../components/Waveform'
import { SongArt } from '../library/Cover'
import { MiniSong, SongFacts, SongHeading, SongLyrics, SongStems, SongVersions } from '../library/SongInfo'
import { LikeButtons } from '../library/SongRow'
import { SongMenu } from '../library/SongMenu'
import { clock } from '../library/song-utils'
import { useMusicUi } from '../library/store'
import { PresenceIsland } from '../presence'
import { usePlayer, usePlayerTime, useSong, useWebSongs } from './store'
import { useRadioStatus } from '../engine/radio'

/** Hosts the queue / details panel over the right side of the music studio body. */
export function SidePanels(): React.JSX.Element {
  const compact = useCompact()
  const { queueOpen, setQueueOpen, details, openDetails } = useMusicUi()
  if (compact)
    return (
      <>
        <Dialog open={queueOpen} onOpenChange={(o) => !o && setQueueOpen(false)} title="Queue">
          <QueueBody />
        </Dialog>
        <Dialog open={!!details} onOpenChange={(o) => !o && openDetails(undefined)} title="Song details">
          {details && <DetailsBody id={details} />}
        </Dialog>
      </>
    )
  const panel = queueOpen ? 'queue' : details ? `details` : null
  return (
    <AnimatePresence>
      {panel && (
        <motion.aside
          key="side"
          initial={{ opacity: 0, x: 28 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: 28 }}
          transition={springSoft}
          className="glass-strong absolute top-3 right-3 bottom-3 z-30 flex w-[360px] flex-col overflow-hidden rounded-2xl shadow-[var(--shadow-pop)]"
        >
          <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line pr-2 pl-4">
            <span className="text-[13.5px] font-semibold tracking-tight">{panel === 'queue' ? 'Queue' : 'Song details'}</span>
            <IconButton label="Close" size="sm" onClick={() => (panel === 'queue' ? setQueueOpen(false) : openDetails(undefined))}>
              <X className="size-4" />
            </IconButton>
          </div>
          <PresenceIsland>
            <motion.div key={panel === 'queue' ? 'queue' : details} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.2, ease }} className="min-h-0 flex-1 overflow-y-auto">
              {panel === 'queue' ? <QueueBody /> : details && <DetailsBody id={details} />}
            </motion.div>
          </PresenceIsland>
        </motion.aside>
      )}
    </AnimatePresence>
  )
}

// ─── Queue ───────────────────────────────────────────────────────────────────

function QueueItem({ song, index, current, played }: { song: Song; index: number; current: boolean; played: boolean }): React.JSX.Element {
  const controls = useDragControls()
  return (
    <Reorder.Item as="div" value={song.id} dragListener={false} dragControls={controls} transition={springSoft} whileDrag={{ scale: 1.02, boxShadow: '0 18px 40px -18px rgb(0 0 0 / 0.8)' }} className={cn('relative rounded-xl', current && 'bg-[color-mix(in_oklab,var(--accent)_8%,transparent)]', played && 'opacity-50')}>
      <MiniSong
        song={song}
        drag={false}
        onPlay={() => {
          const p = usePlayer.getState()
          if (current) p.toggle()
          else p.playSong(song.id)
        }}
        sub={<>{song.duration ? clock(song.duration) : '—'} · {song.style || '—'}</>}
        right={
          <div className="flex items-center" onClick={(e) => e.stopPropagation()}>
            <button aria-label="Remove from queue" onClick={() => usePlayer.getState().removeAt(index)} className="clay-ghost grid size-7 place-items-center rounded-lg text-fg-3 opacity-0 transition-opacity hover:text-fg group-hover:opacity-100 max-md:opacity-100">
              <X className="size-3.5" />
            </button>
            <span onPointerDown={(e) => controls.start(e)} className="grid h-8 w-6 cursor-grab touch-none place-items-center text-fg-3 hover:text-fg active:cursor-grabbing" title="Drag to reorder">
              <GripVertical className="size-4" />
            </span>
          </div>
        }
      />
    </Reorder.Item>
  )
}

function QueueBody(): React.JSX.Element {
  const queue = usePlayer((s) => s.queue)
  const index = usePlayer((s) => s.index)
  const radio = usePlayer((s) => s.radio)
  const all = useCollection('songs')
  const web = useWebSongs((s) => s.items)
  const byId = useMemo(() => new Map([...Object.values(web), ...all].map((s) => [s.id, s])), [all, web])
  const items = queue.map((id) => byId.get(id)).filter((s): s is Song => !!s)
  if (!items.length) return <EmptyState icon={<ListMusic />} title="The queue is empty" body="Play a song or use “Add to Queue” from a song’s menu." className="py-12" />
  const upcoming = queue.length - index - 1
  return (
    <div className="flex flex-col gap-2 p-2.5">
      <div className="flex items-center gap-2 px-1.5 pt-0.5">
        {radio ? (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-accent">
            <Radio className="size-3.5 shrink-0" />
            <span className="truncate">{radio.ai ? radio.title : `${radio.title} radio`}</span>
          </span>
        ) : (
          <span className="text-[12px] text-fg-3">{upcoming > 0 ? `${upcoming} up next` : 'Nothing up next'}</span>
        )}
        <div className="flex-1" />
        <Button size="xs" variant="ghost" icon={<Trash2 className="size-3" />} disabled={queue.length <= 1 && !radio} onClick={() => usePlayer.getState().clearUpcoming()}>
          Clear
        </Button>
      </div>
      <Reorder.Group as="div" axis="y" values={queue} onReorder={(ids: ID[]) => usePlayer.getState().reorder(ids)} className="flex flex-col gap-0.5">
        {items.map((s) => {
          const i = queue.indexOf(s.id)
          return <QueueItem key={s.id} song={s} index={i} current={i === index} played={i < index} />
        })}
      </Reorder.Group>
      {radio?.ai && <ComingUp />}
      {radio && !radio.ai && <p className="px-2 pt-1 text-[11px] text-fg-3">Radio keeps adding songs like these from your library.</p>}
    </div>
  )
}

/** AI radio: the song being made right now, under the queue. */
function ComingUp(): React.JSX.Element {
  const { next, label, progress } = useRadioStatus()
  return (
    <div className="flex flex-col gap-1.5 px-2 pt-1">
      {next && (
        <div className="milled flex items-center gap-2.5 rounded-xl px-2.5 py-2">
          <Spinner className="size-3.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12px] font-medium">{next.status === 'writing' || next.title === 'Untitled' ? 'The next song' : next.title}</div>
            <div className="truncate text-[11px] text-fg-3">{label}</div>
            {next.status === 'rendering' && <ProgressBar value={progress} className="mt-1.5" />}
          </div>
        </div>
      )}
      <p className="text-[11px] text-fg-3">{next ? 'It joins the queue when it’s ready.' : (label ?? 'Stitch makes the next song while this one plays.')}</p>
    </div>
  )
}

// ─── Details ─────────────────────────────────────────────────────────────────

function DetailsBody({ id }: { id: ID }): React.JSX.Element {
  const song = useSong(id)
  const navigate = useNavigate()
  const openDetails = useMusicUi((s) => s.openDetails)
  const current = usePlayer((s) => s.queue[s.index] === id)
  const playhead = usePlayerTime(current)
  const playerDur = usePlayer((s) => (current ? s.duration : 0))
  const time = current ? playhead : undefined
  if (!song) return <EmptyState title="Song not found" body="It may have been deleted." className="py-12" />
  return (
    <div className="flex flex-col gap-5 p-4">
      <SongArt song={song} title className="@container aspect-square w-full rounded-2xl shadow-[0_20px_44px_-22px_rgb(0_0_0/0.9)] ring-1 ring-white/10" />
      <SongHeading song={song} />
      <div className="flex items-center gap-1.5">
        <Button
          size="sm"
          variant="primary"
          onClick={() => usePlayer.getState().playSong(song.id)}
          disabled={song.status !== 'done' || !song.assetId}
        >
          Play
        </Button>
        <LikeButtons song={song} />
        <div className="flex-1" />
        <IconButton
          label="Open song page"
          size="sm"
          onClick={() => {
            openDetails(undefined)
            navigate(`/studio/music/song/${song.id}`)
          }}
        >
          <ExternalLink className="size-3.5" />
        </IconButton>
        <SongMenu
          song={song}
          trigger={
            <button aria-label="More" className="clay-ghost grid size-7 place-items-center rounded-lg text-fg-2 hover:text-fg data-[state=open]:text-fg">
              <MoreHorizontal className="size-4" />
            </button>
          }
        />
      </div>
      {song.assetId && song.status === 'done' && (
        <Waveform assetId={song.assetId} duration={song.duration || playerDur} time={time} onSeek={(t) => (time === undefined ? usePlayer.getState().playSong(song.id) : usePlayer.getState().seek(t))} height={40} points={120} />
      )}
      <SongLyrics song={song} className="milled rounded-xl p-3.5" />
      <SongStems song={song} />
      <SongVersions song={song} />
      <SongFacts song={song} />
    </div>
  )
}
