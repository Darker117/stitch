// Assets grid tiles: a single asset, a stack (a story's stills, a character's voice, song artwork…) and the
// stack's focused-view header.
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, AudioLines, AudioWaveform, BookOpen, Check, ChevronLeft, Clapperboard, Film, ImageIcon, Layers, ListVideo, MessageSquare, Mic, Minus, Music, UserRound, Workflow, type LucideIcon } from 'lucide-react'
import type { Asset } from '@shared/types'
import { thumbUrl } from '@/lib/api'
import { characterRefs } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { AssetThumb, posterPath } from '@/components/media'
import { NsfwBlur, useCharacterNsfw, useStoryNsfw, type NsfwState } from '@/components/nsfw'
import { Button, IconButton } from '@/components/ui/button'
import { useDoc } from '@/stores/db'
import { aspectOf, isVoiceStack, STACK_KIND_NAME, visual, type Stack, type StackKind } from './stacks'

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

/** Where a stack comes from, as a glyph (a character or a story with a picture shows that instead). */
const KIND_ICON: Record<StackKind, LucideIcon> = {
  character: UserRound,
  flow: Workflow,
  story: BookOpen,
  music: Music,
  stems: Layers,
  timeline: Clapperboard,
  daw: AudioWaveform,
  chat: MessageSquare,
  production: Film,
  scene: ListVideo,
  batch: Layers
}

/** What a stack holds: pictures, clips, voices, other audio — or a mix. */
function mediaIcon(stack: Stack): LucideIcon {
  const first = stack.items[0]?.kind
  const media = stack.media ?? (stack.items.every((a) => a.kind === first) ? first : undefined)
  if (media === 'image') return ImageIcon
  if (media === 'video') return Clapperboard
  if (media === 'audio') return isVoiceStack(stack) ? Mic : AudioLines
  return Layers
}

/** What showing a blurred NSFW stack reveals: its cover, the cards behind it and its avatar together. */
export const stackNsfwKey = (stack: Pick<Stack, 'key'>): string => `stack:${stack.key}`

/** A stack's NSFW state: its story's tag, or its character's label (everything in the stack was made there / of them). */
export function useStackNsfw(stack: Stack): NsfwState {
  const story = useStoryNsfw(stack.story?.type, stack.story?.id, stackNsfwKey(stack))
  const person = useCharacterNsfw(stack.character?.id, stackNsfwKey(stack))
  return story.nsfw ? story : person
}

/** A stack's face: the character's sheet front / reference, the story's cover, else a glyph for where it's from. */
export function StackAvatar({ stack, className }: { stack: Stack; className?: string }): React.JSX.Element {
  const face = useDoc('assets', stack.character ? characterRefs(stack.character, 1)[0] : stack.story?.coverAssetId)
  const poster = face ? posterPath(face) : undefined
  const src = poster ? thumbUrl(poster, 120) : ''
  const nsfw = useStackNsfw(stack)
  const Icon = KIND_ICON[stack.kind]
  // People are round; places things were made in (a story, a chat, a timeline…) are tiles.
  const round = stack.kind === 'character' || stack.kind === 'flow'
  return (
    <span className={cn('relative grid shrink-0 place-items-center overflow-hidden bg-grad ring-1 ring-white/25', round ? 'rounded-full' : 'rounded-[30%]', className)}>
      {src ? (
        <NsfwBlur state={nsfw} className="absolute inset-0">
          <img src={src} alt="" draggable={false} className="absolute inset-0 size-full object-cover" />
        </NsfwBlur>
      ) : (
        <Icon className={cn('text-white', round ? 'size-[55%]' : 'size-[52%]')} />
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

/** The face of a stack of sound: a little taller than a single audio tile, so the wave clears the label. */
const SOUND_ASPECT = '16 / 10'
const WAVE = Array.from({ length: 22 }, (_, i) => 0.25 + Math.abs(Math.sin(i * 1.7)) * 0.75)

/** The cover of a stack with nothing to picture (voices, recordings): a waveform where a still would be. */
function SoundCover({ selected, className, onClick, children }: { selected: boolean; className?: string; onClick: (e: React.MouseEvent) => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <motion.div layout="position" onClick={onClick} className={cn('group relative cursor-pointer overflow-hidden rounded-xl bg-[var(--panel-solid)] ring-1 ring-line', selected && 'ring-2 ring-accent', className)}>
      <div className="absolute inset-0 bg-grad-soft" />
      <div className="absolute inset-x-0 top-0 bottom-[36%] flex items-center justify-center gap-[3px] px-4 transition-transform duration-700 ease-out group-hover:scale-[1.04]">
        {WAVE.map((h, i) => (
          <span key={i} className="w-[3px] rounded-full bg-grad" style={{ height: `${h * 56}%` }} />
        ))}
      </div>
      {selected && (
        <motion.div initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring} className="absolute top-2 right-2 grid size-5 place-items-center rounded-full bg-accent text-accent-fg">
          <Check className="size-3" strokeWidth={3} />
        </motion.div>
      )}
      {children}
    </motion.div>
  )
}

/** A stack as one tile: a small deck of cards with its name, where it's from and how many of what it holds. */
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
  const sound = cover.kind === 'audio'
  const back = (sound ? stack.items : faces).slice(1, 3)
  const n = stack.items.length
  const Media = mediaIcon(stack)
  const nsfw = useStackNsfw(stack)
  const frame =cn('absolute inset-0 size-full shadow-[0_14px_34px_-14px_rgb(0_0_0/0.9)]', state === 'some' && 'ring-2 ring-[color-mix(in_oklab,var(--accent)_55%,transparent)]')
  const inside = (
    <>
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
      <div
        className={cn(
          'pointer-events-none absolute inset-x-0 bottom-0 flex items-end gap-2 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-2.5 max-md:gap-1.5 max-md:p-2',
          sound ? 'pt-7 max-md:pt-6' : 'pt-12 max-md:pt-10'
        )}
      >
        <StackAvatar stack={stack} className="size-7 max-md:size-6" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] leading-tight font-semibold text-white max-md:text-[12px]">{stack.name}</div>
          <div className="truncate text-[10.5px] text-white/65 max-md:hidden">{STACK_KIND_NAME[stack.kind]}</div>
        </div>
        <span className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-black/45 px-2 text-[11px] font-semibold text-white tabular-nums ring-1 ring-white/15 backdrop-blur max-md:h-5.5 max-md:px-1.5">
          <Media className="size-3" />
          {n}
        </span>
      </div>
    </>
  )
  return (
    <motion.div initial={false} animate="rest" whileHover="fan" className="relative pt-4">
      <div className="relative" style={{ aspectRatio: sound ? SOUND_ASPECT : aspectOf(cover) }}>
        {back
          .map((a, i) => (
            <motion.div
              key={a.id}
              variants={{ rest: BACK[i].rest, fan: BACK[i].fan }}
              transition={spring}
              style={{ transformOrigin: '50% 100%' }}
              className={cn('pointer-events-none absolute inset-y-0 overflow-hidden rounded-xl bg-[var(--panel-solid)] shadow-[0_8px_24px_-10px_rgb(0_0_0/0.9)] ring-1 ring-white/[0.16]', BACK[i].inset)}
            >
              {a.kind === 'audio' ? (
                <div className="size-full bg-grad-soft opacity-75" />
              ) : (
                stillOf(a) && (
                  <NsfwBlur state={nsfw}>
                    <img src={stillOf(a)} alt="" loading="lazy" draggable={false} className="size-full object-cover opacity-75" />
                  </NsfwBlur>
                )
              )}
            </motion.div>
          ))
          .reverse()}
        {sound ? (
          <SoundCover className={frame} selected={state === 'all'} onClick={onClick}>
            {inside}
          </SoundCover>
        ) : (
          <AssetThumb asset={cover} className={frame} selected={state === 'all'} onClick={onClick} hoverPlay={false} nsfwKey={stackNsfwKey(stack)}>
            {inside}
          </AssetThumb>
        )}
      </div>
    </motion.div>
  )
}

function countLine(items: Asset[]): string {
  const by = { image: 0, video: 0, audio: 0, '3d': 0 }
  for (const a of items) by[a.kind]++
  const parts = [
    by.image && `${by.image} ${by.image === 1 ? 'image' : 'images'}`,
    by.video && `${by.video} ${by.video === 1 ? 'video' : 'videos'}`,
    by.audio && `${by.audio} audio`,
    by['3d'] && `${by['3d']} 3D ${by['3d'] === 1 ? 'model' : 'models'}`
  ].filter(Boolean)
  return parts.join(' · ')
}

/** What's in an opened stack, after its counts. */
function aboutOf(stack: Stack): string {
  const m = stack.media
  switch (stack.kind) {
    case 'character':
      return m === 'video' ? 'clips made with them' : m === 'audio' ? 'their voice: samples and spoken lines' : 'sheet panels, portraits and scenes'
    case 'flow':
      return 'Character Studio renders'
    case 'story':
      return m === 'video' ? 'clips made in this story' : m === 'audio' ? 'narration and dialogue from this story' : 'stills and covers made in this story'
    case 'music':
      return m === 'video' ? 'videos made from your songs' : 'artwork made for your songs'
    case 'stems':
      return 'the parts of a song split into stems'
    case 'timeline':
      return 'made in this Studio timeline'
    case 'daw':
      return 'recordings, generated audio and exports of this project'
    case 'chat':
      return 'made in this chat'
    case 'production':
      return stack.bucket?.startsWith('ref:') ? 'the views of a reference sheet' : stack.bucket === 'clips' ? 'the shots of a production' : stack.bucket === 'voice' ? 'the lines its shots lip-sync to' : 'keyframes of a production’s shots'
    case 'scene':
      return m === 'image' ? 'the frames its clips started on' : 'the clips of a long scene and the joined video'
    case 'batch':
      return 'renders of one prompt'
  }
}

/** Where an opened stack leads: its character, story, timeline, project or chat — when that still exists. */
function openOf(stack: Stack): { to: string; label: string } | null {
  switch (stack.kind) {
    case 'character':
      return stack.character ? { to: `/characters/${stack.character.id}`, label: 'Open character' } : null
    case 'flow':
      return null
    case 'story':
      if (!stack.story || stack.gone) return null
      return stack.story.type === 'adventure' ? { to: `/play/${stack.story.id}`, label: 'Open story' } : { to: `/stories/scenario/${stack.story.id}`, label: 'Open scenario' }
    case 'music':
      return { to: stack.media === 'video' ? '/studio/music' : '/studio/music/library/artwork', label: 'Open music' }
    case 'stems':
      return stack.sourceId ? { to: `/studio/music/song/${stack.sourceId}`, label: 'Open song' } : null
    case 'timeline':
      return stack.gone ? null : { to: `/studio/${stack.sourceId}`, label: 'Open timeline' }
    case 'daw':
      return stack.gone ? null : { to: `/studio/music/project/${stack.sourceId}`, label: 'Open project' }
    case 'chat':
      return stack.gone ? null : { to: `/chat/${stack.sourceId}`, label: 'Open chat' }
    case 'production':
      return stack.sourceId && !stack.gone ? { to: `/studio/${stack.sourceId}`, label: 'Open the cut' } : null
    case 'scene':
    case 'batch':
      return null
  }
}

/** Header of a stack opened in place of the grid. */
export function StackHeader({ stack, onBack }: { stack: Stack; onBack: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const open = openOf(stack)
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
          <span className="max-md:hidden"> · {aboutOf(stack)}</span>
        </div>
      </div>
      {open && (
        <Button size="sm" variant="ghost" iconRight={<ArrowRight className="size-3.5" />} className="shrink-0 max-md:h-10 max-md:px-2" onClick={() => navigate(open.to)}>
          {open.label}
        </Button>
      )}
    </div>
  )
}
