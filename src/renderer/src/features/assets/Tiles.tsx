// Assets grid tiles: a single asset, a character's stack of renders, and the stack's focused-view header.
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, Check, ChevronLeft, Layers, Minus, UserRound, Workflow } from 'lucide-react'
import type { Asset } from '@shared/types'
import { thumbUrl } from '@/lib/api'
import { characterRefs } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { AssetThumb } from '@/components/media'
import { Button, IconButton } from '@/components/ui/button'
import { useDoc } from '@/stores/db'
import { aspectOf, visual, type Stack } from './stacks'

export type SelectState = 'none' | 'some' | 'all'

/** Top-left checkbox: appears on hover (or while selecting), shows a dash for a partly picked stack. */
export function SelectBox({ state, selecting, onClick }: { state: SelectState; selecting: boolean; onClick: (e: React.MouseEvent) => void }): React.JSX.Element {
  return (
    <button
      aria-label={state === 'all' ? 'Deselect' : 'Select'}
      onClick={(e) => {
        e.stopPropagation()
        onClick(e)
      }}
      className={cn(
        'absolute top-2 left-2 z-10 grid size-5 place-items-center rounded-md border backdrop-blur transition-[opacity,background-color,border-color] duration-200 max-md:size-6',
        state === 'none' ? 'border-white/50 bg-black/35 text-white hover:bg-black/55' : 'border-transparent bg-accent text-accent-fg',
        state === 'all' ? 'pointer-events-none opacity-0' : state === 'some' || selecting ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
      )}
    >
      {state === 'some' && <Minus className="size-3" strokeWidth={3} />}
      {state === 'all' && <Check className="size-3" strokeWidth={3} />}
    </button>
  )
}

export function AssetTile({ asset, selected, selecting, onClick, onToggle }: { asset: Asset; selected: boolean; selecting: boolean; onClick: (e: React.MouseEvent) => void; onToggle: (e: React.MouseEvent) => void }): React.JSX.Element {
  return (
    <div style={{ aspectRatio: aspectOf(asset) }}>
      <AssetThumb asset={asset} className="size-full" selected={selected} onClick={onClick}>
        <SelectBox state={selected ? 'all' : 'none'} selecting={selecting} onClick={onToggle} />
      </AssetThumb>
    </div>
  )
}

/** The character's face for a stack: their sheet front / reference, else a glyph. */
export function StackAvatar({ stack, className }: { stack: Stack; className?: string }): React.JSX.Element {
  const ref = useDoc('assets', stack.character ? characterRefs(stack.character, 1)[0] : undefined)
  return (
    <span className={cn('relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-grad ring-1 ring-white/25', className)}>
      {ref ? (
        <img src={thumbUrl(ref.path, 120)} alt="" draggable={false} className="absolute inset-0 size-full object-cover" />
      ) : stack.character ? (
        <UserRound className="size-[55%] text-white" />
      ) : (
        <Workflow className="size-[50%] text-white" />
      )}
    </span>
  )
}

function stillOf(a: Asset): string {
  return a.kind === 'video' ? thumbUrl(a.thumbPath) : thumbUrl(a.path)
}

// Cards behind the cover: fanned a little at rest, further on hover. Nearest first.
const BACK = [
  { inset: 'inset-x-[5%]', rest: { rotate: 3, x: 4, y: -7 }, fan: { rotate: 7, x: 14, y: -12 } },
  { inset: 'inset-x-[10%]', rest: { rotate: -4, x: -4, y: -14 }, fan: { rotate: -8, x: -14, y: -19 } }
]

/** A character's renders as one tile: a small deck of cards with their name and count. */
export function StackTile({
  stack,
  state,
  picked,
  selecting,
  onClick,
  onToggle
}: {
  stack: Stack
  state: SelectState
  /** How many of the stack are selected. */
  picked: number
  selecting: boolean
  onClick: (e: React.MouseEvent) => void
  onToggle: (e: React.MouseEvent) => void
}): React.JSX.Element {
  const faces = stack.items.filter(visual)
  const cover = faces[0] ?? stack.items[0]
  const back = faces.slice(1, 3)
  const n = stack.items.length
  return (
    <motion.div initial={false} animate="rest" whileHover="fan" className="relative pt-4">
      <div className="relative" style={{ aspectRatio: aspectOf(cover) }}>
        {back
          .map((a, i) => (
            <motion.div
              key={a.id}
              variants={{ rest: BACK[i].rest, fan: BACK[i].fan }}
              transition={spring}
              style={{ transformOrigin: '50% 100%' }}
              className={cn('pointer-events-none absolute inset-y-0 overflow-hidden rounded-xl bg-[var(--panel-solid)] shadow-[0_8px_24px_-10px_rgb(0_0_0/0.9)] ring-1 ring-white/[0.16]', BACK[i].inset)}
            >
              {stillOf(a) && <img src={stillOf(a)} alt="" loading="lazy" draggable={false} className="size-full object-cover opacity-75" />}
            </motion.div>
          ))
          .reverse()}
        <AssetThumb
          asset={cover}
          className={cn('absolute inset-0 size-full shadow-[0_14px_34px_-14px_rgb(0_0_0/0.9)]', state === 'some' && 'ring-2 ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]')}
          selected={state === 'all'}
          onClick={onClick}
          hoverPlay={false}
        >
          <SelectBox state={state} selecting={selecting} onClick={onToggle} />
          <AnimatePresence>
            {state === 'some' && (
              <motion.span
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.6, opacity: 0 }}
                transition={spring}
                className="absolute top-2 right-2 rounded-full bg-accent px-1.5 py-0.5 text-[10.5px] font-semibold text-accent-fg tabular-nums"
              >
                {picked}/{n}
              </motion.span>
            )}
          </AnimatePresence>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end gap-2 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-2.5 pt-12 max-md:gap-1.5 max-md:p-2 max-md:pt-10">
            <StackAvatar stack={stack} className="size-7 max-md:size-6" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] leading-tight font-semibold text-white max-md:text-[12px]">{stack.name}</div>
              <div className="truncate text-[10.5px] text-white/65 max-md:hidden">{stack.character ? 'Character' : 'Character Studio'}</div>
            </div>
            <span className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-black/45 px-2 text-[11px] font-semibold text-white tabular-nums ring-1 ring-white/15 backdrop-blur max-md:h-5.5 max-md:px-1.5">
              <Layers className="size-3" />
              {n}
            </span>
          </div>
        </AssetThumb>
      </div>
    </motion.div>
  )
}

function countLine(items: Asset[]): string {
  const by = { image: 0, video: 0, audio: 0 }
  for (const a of items) by[a.kind]++
  const parts = [
    by.image && `${by.image} ${by.image === 1 ? 'image' : 'images'}`,
    by.video && `${by.video} ${by.video === 1 ? 'video' : 'videos'}`,
    by.audio && `${by.audio} audio`
  ].filter(Boolean)
  return parts.join(' · ')
}

/** Header of a stack opened in place of the grid. */
export function StackHeader({ stack, onBack }: { stack: Stack; onBack: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <div className="mb-5 flex items-center gap-3 max-md:mb-4 max-md:gap-2.5">
      <IconButton label="All assets" variant="secondary" className="max-md:size-10" onClick={onBack}>
        <ChevronLeft className="size-4" />
      </IconButton>
      <StackAvatar stack={stack} className="size-10" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[16px] font-semibold tracking-tight">{stack.name}</div>
        <div className="truncate text-[12px] text-fg-3">
          {countLine(stack.items)}
          <span className="max-md:hidden"> · {stack.character ? 'sheet panels, portraits and scenes' : 'Character Studio renders'}</span>
        </div>
      </div>
      <Button
        size="sm"
        variant="ghost"
        iconRight={<ArrowRight className="size-3.5" />}
        className="max-md:h-10 max-md:px-2"
        onClick={() => navigate(stack.character ? `/characters/${stack.character.id}` : '/characters/studio')}
      >
        {stack.character ? 'Open character' : 'Open Studio'}
      </Button>
    </div>
  )
}
