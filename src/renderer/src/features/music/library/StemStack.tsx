// A split's stems as one stack in the song lists (the Assets page's stacks, for songs): a little deck of the
// song's artwork with the parts named in their Studio colours; opened in place (`StemStackHeader` over the
// parts), played as a queue, sent to the Studio as tracks or dragged onto the DAW all at once.
import { memo, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { ArrowRight, AudioWaveform, ChevronLeft, ChevronRight, FolderInput, Layers, ListEnd, ListPlus, MoreHorizontal, Pause, Play, Trash2, Undo2 } from 'lucide-react'
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { colorFor, STEMS_DRAG } from '../daw/model'
import { openInStudio } from '../engine/dialogs/nav'
import { useCurrentSongId, usePlayer } from '../player/store'
import { Equalizer, SongArt } from './Cover'
import { openLibraryDialog } from './dialogs'
import { MenuSub } from './menu'
import { restoreSongs, trashSongs } from './ops'
import { PlaylistItems, WorkspaceItems } from './SongMenu'
import { RowCheckbox } from './SongRow'
import { clock, playable } from './song-utils'
import { stemLabel, type SongStack } from './stacks'

export type StackSelect = 'none' | 'some' | 'all'

const ids = (stack: SongStack): ID[] => stack.items.map((s) => s.id)

/** Play every part, one after another (the stack becomes the queue). */
export function playStack(stack: SongStack, from = 0): void {
  const list = stack.items.filter(playable).map((s) => s.id)
  if (list.length) usePlayer.getState().play(list, Math.min(from, list.length - 1))
}

/** Dragging a stack onto the DAW lays every part out on its own track. */
function stackDrag(stack: SongStack): { draggable?: boolean; onDragStart?: (e: React.DragEvent) => void } {
  const parts = stack.items.filter(playable).map((s) => ({ assetId: s.assetId!, label: stemLabel(s, stack.parent), title: stack.title, songId: stack.parentId }))
  if (!parts.length) return {}
  return {
    draggable: true,
    onDragStart: (e) => {
      e.dataTransfer.effectAllowed = 'copy'
      e.dataTransfer.setData(STEMS_DRAG, JSON.stringify(parts))
      e.dataTransfer.setData('text/plain', stack.name)
    }
  }
}

/** The part a stack is playing (when the player is on one of its parts). */
function usePlayingPart(stack: SongStack): { current: boolean; playing: boolean } {
  const id = useCurrentSongId()
  const playing = usePlayer((s) => s.playing)
  const current = !!id && stack.items.some((s) => s.id === id)
  return { current, playing: current && playing }
}

// Cards behind the front: fanned a little at rest, further on hover (the Assets page's deck). Nearest first.
const BACK = [
  { inset: 'inset-x-[6%]', rest: { rotate: 4, x: 3, y: -5 }, fan: { rotate: 8, x: 9, y: -8 } },
  { inset: 'inset-x-[12%]', rest: { rotate: -4, x: -3, y: -9 }, fan: { rotate: -8, x: -9, y: -12 } }
]

/** The song's artwork as a small deck, with a play / pause button over it and how many parts it holds. */
export function StackDeck({ stack, big, fan, className }: { stack: SongStack; big?: boolean; /** Spread the cards (the row is hovered). */ fan?: boolean; className?: string }): React.JSX.Element {
  const face = stack.parent ?? stack.items[0]
  const { current, playing } = usePlayingPart(stack)
  return (
    <div className={cn('relative shrink-0', className)}>
      {BACK.map((b, i) => (
        <motion.div
          key={i}
          initial={false}
          animate={fan ? b.fan : b.rest}
          transition={spring}
          style={{ transformOrigin: '50% 100%' }}
          className={cn('pointer-events-none absolute inset-y-0 overflow-hidden rounded-xl shadow-[0_8px_20px_-10px_rgb(0_0_0/0.9)] ring-1 ring-white/[0.14]', b.inset)}
        >
          <SongArt song={face} className="size-full opacity-60" />
        </motion.div>
      )).reverse()}
      <SongArt song={face} title={big} className="group/cover @container relative size-full rounded-xl shadow-[0_10px_24px_-12px_rgb(0_0_0/0.9)] ring-1 ring-white/15">
        <button
          onClick={(e) => {
            e.stopPropagation()
            if (current) usePlayer.getState().toggle()
            else playStack(stack)
          }}
          aria-label={playing ? 'Pause' : 'Play every part'}
          className={cn('absolute inset-0 grid place-items-center bg-black/35 opacity-0 transition-opacity duration-200 group-hover/cover:opacity-100 focus-visible:opacity-100 max-md:hidden', current && 'opacity-100')}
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
        <span
          className={cn(
            'pointer-events-none absolute flex items-center gap-1 rounded-full bg-black/55 font-semibold text-white tabular-nums ring-1 ring-white/15 backdrop-blur',
            big ? 'right-2 bottom-2 h-6 px-2 text-[11px]' : 'right-1 bottom-1 h-4.5 px-1.5 text-[10px]'
          )}
        >
          <Layers className={big ? 'size-3' : 'size-2.5'} />
          {stack.items.length}
        </span>
      </SongArt>
    </div>
  )
}

/** The parts by name, each with its Studio colour. */
export function StemChips({ stack, max = 8, className }: { stack: SongStack; max?: number; className?: string }): React.JSX.Element {
  const labels = stack.items.map((s) => stemLabel(s, stack.parent))
  const shown = labels.slice(0, max)
  return (
    <span className={cn('flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1', className)}>
      {shown.map((l, i) => (
        <span key={`${l}-${i}`} className="inline-flex items-center gap-1.5 text-[11.5px] whitespace-nowrap text-fg-2">
          <span className="size-1.5 shrink-0 rounded-full" style={{ background: colorFor(l, i), boxShadow: `0 0 6px ${colorFor(l, i)}` }} />
          {l}
        </span>
      ))}
      {labels.length > shown.length && <span className="text-[11.5px] text-fg-3">+{labels.length - shown.length}</span>}
    </span>
  )
}

/** The stack's ⋯ menu: open, play, queue, the Studio, move, playlist, trash. */
export function StackMenu({ stack, trashed, workspaceId, onOpen, trigger }: { stack: SongStack; trashed?: boolean; workspaceId?: ID; onOpen: () => void; trigger: React.ReactNode }): React.JSX.Element {
  const list = ids(stack)
  return (
    <Menu align="end" trigger={trigger}>
      <MenuItem icon={<Layers />} onSelect={onOpen}>
        Open stack
      </MenuItem>
      {trashed ? (
        <>
          <MenuSeparator />
          <MenuItem icon={<Undo2 />} onSelect={() => void restoreSongs(list)}>
            Restore all
          </MenuItem>
          <MenuItem icon={<Trash2 />} danger onSelect={() => openLibraryDialog({ kind: 'delete-forever', songIds: list })}>
            Delete forever…
          </MenuItem>
        </>
      ) : (
        <>
          <MenuItem icon={<Play />} onSelect={() => playStack(stack)}>
            Play every part
          </MenuItem>
          <MenuItem icon={<ListEnd />} onSelect={() => usePlayer.getState().enqueue(stack.items.filter(playable).map((s) => s.id), 'end')}>
            Add to queue
          </MenuItem>
          {stack.parent && (
            <MenuItem icon={<AudioWaveform />} description="The song with each part on its own track" onSelect={() => void openInStudio(stack.parent!.id)}>
              Open in Studio
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuSub icon={<FolderInput />} label="Move to">
            <WorkspaceItems songIds={list} current={workspaceId} />
          </MenuSub>
          <MenuSub icon={<ListPlus />} label="Add to playlist">
            <PlaylistItems songIds={list} />
          </MenuSub>
          <MenuSeparator />
          <MenuItem icon={<Trash2 />} danger onSelect={() => void trashSongs(list)}>
            Move to trash
          </MenuItem>
        </>
      )}
    </Menu>
  )
}

export interface StackRowProps {
  stack: SongStack
  state: StackSelect
  selecting: boolean
  onSelect: (e: React.MouseEvent) => void
  onOpen: () => void
  trashed?: boolean
  workspaceId?: ID
}

/** A stack in the list: the deck, "<song> · stems", its parts and what you can do with them all. */
export const StemStackRow = memo(function StemStackRow({ stack, state, selecting, onSelect, onOpen, trashed, workspaceId }: StackRowProps): React.JSX.Element {
  const { current } = usePlayingPart(stack)
  const [hover, setHover] = useState(false)
  const length = Math.max(0, ...stack.items.map((s) => s.duration ?? 0))
  return (
    <div
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onClick={(e) => (selecting ? onSelect(e) : onOpen())}
      {...stackDrag(stack)}
      className={cn(
        'group relative flex cursor-pointer items-center gap-3 rounded-2xl py-2 pr-2 pl-1 transition-colors duration-200 max-md:pl-0',
        state !== 'none' ? 'bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : current ? 'bg-[color-mix(in_oklab,var(--accent)_6%,transparent)]' : 'hover:bg-white/[0.035]'
      )}
    >
      <div className="flex w-5 shrink-0 justify-center max-md:hidden">
        <RowCheckbox checked={state === 'all'} partial={state === 'some'} visible={selecting} onClick={onSelect} />
      </div>
      <StackDeck stack={stack} fan={hover} className="size-[72px] max-md:size-[60px]" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn('min-w-0 truncate text-[13.5px] font-semibold tracking-tight', current ? 'text-accent' : 'text-fg')}>{stack.title}</span>
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[9.5px] font-medium tracking-[0.08em] text-fg-2 uppercase">
            <Layers className="size-2.5" />
            Stems
          </span>
        </div>
        <StemChips stack={stack} className="mt-1" />
        <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-fg-3">
          <span className="tabular-nums">
            {stack.items.length} parts{length ? ` · ${clock(length)}` : ''}
          </span>
          {!trashed && stack.parent && (
            <button
              onClick={(e) => {
                e.stopPropagation()
                void openInStudio(stack.parent!.id)
              }}
              className="clay-btn ml-1 inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-semibold text-fg opacity-0 transition-opacity group-hover:opacity-100 max-md:hidden"
            >
              <AudioWaveform className="size-3.5" />
              Open in Studio
            </button>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
        <IconButton label="Open stack" className="size-9 rounded-full opacity-0 group-hover:opacity-100 max-md:hidden" onClick={onOpen}>
          <ChevronRight className="size-4" />
        </IconButton>
        <StackMenu
          stack={stack}
          trashed={trashed}
          workspaceId={workspaceId}
          onOpen={onOpen}
          trigger={
            <IconButton label="More" className="size-9 rounded-full">
              <MoreHorizontal className="size-4.5" />
            </IconButton>
          }
        />
      </div>
    </div>
  )
})

/** A stack in the grid: the deck, its name and how many parts. */
export const StemStackCard = memo(function StemStackCard({ stack, state, selecting, onSelect, onOpen, trashed, workspaceId }: StackRowProps): React.JSX.Element {
  const [hover, setHover] = useState(false)
  return (
    <div
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onClick={(e) => (selecting ? onSelect(e) : onOpen())}
      {...stackDrag(stack)}
      className={cn('group relative flex min-w-0 cursor-pointer flex-col gap-2 rounded-2xl p-1.5 pt-4 transition-colors duration-200', state !== 'none' ? 'bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]' : 'hover:bg-white/[0.035]')}
    >
      <div className="relative">
        <StackDeck stack={stack} big fan={hover} className="aspect-square w-full" />
        <div className="absolute top-2 left-2">
          <RowCheckbox checked={state === 'all'} partial={state === 'some'} visible={selecting} onClick={onSelect} />
        </div>
      </div>
      <div className="flex min-w-0 items-start gap-1 px-0.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold tracking-tight">{stack.title}</div>
          <div className="truncate text-[11.5px] text-fg-3">{stack.items.length} stems</div>
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          <StackMenu
            stack={stack}
            trashed={trashed}
            workspaceId={workspaceId}
            onOpen={onOpen}
            trigger={
              <IconButton label="More" size="sm" className="rounded-full">
                <MoreHorizontal className="size-4" />
              </IconButton>
            }
          />
        </div>
      </div>
    </div>
  )
})

/** Header of a stack opened in place of the list. */
export function StemStackHeader({ stack, onBack, trashed }: { stack: SongStack; onBack: () => void; trashed?: boolean }): React.JSX.Element {
  const navigate = useNavigate()
  const length = Math.max(0, ...stack.items.map((s) => s.duration ?? 0))
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="mb-2 flex items-center gap-3 pt-3 max-md:gap-2.5">
      <IconButton label="All songs" variant="secondary" className="rounded-full max-md:size-10" onClick={onBack}>
        <ChevronLeft className="size-4" />
      </IconButton>
      <div className="pt-2">
        <StackDeck stack={stack} className="size-12" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[16px] font-semibold tracking-tight">{stack.name}</div>
        <div className="truncate text-[12px] text-fg-3">
          {stack.items.length} parts{length ? ` · ${clock(length)}` : ''}
          <span className="max-md:hidden"> · split from {stack.parent ? `“${stack.parent.title}”` : 'a song that’s gone'}</span>
        </div>
      </div>
      {!trashed && (
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant="secondary" icon={<Play className="size-3.5 fill-current" />} className="rounded-full max-md:hidden" onClick={() => playStack(stack)}>
            Play all
          </Button>
          {stack.parent && (
            <Button size="sm" variant="secondary" icon={<AudioWaveform className="size-3.5" />} className="rounded-full" onClick={() => void openInStudio(stack.parent!.id)}>
              <span className="max-md:hidden">Open in Studio</span>
              <span className="md:hidden">Studio</span>
            </Button>
          )}
          {stack.parent && (
            <Button size="sm" variant="ghost" iconRight={<ArrowRight className="size-3.5" />} className="rounded-full max-md:hidden" onClick={() => navigate(`/studio/music/song/${stack.parent!.id}`)}>
              Song
            </Button>
          )}
        </div>
      )}
    </motion.div>
  )
}
