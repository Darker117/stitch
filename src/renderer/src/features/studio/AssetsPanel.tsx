// Left column: the asset browser (filters, search, import, drag to timeline,
// live generation tiles) and the list of timelines. The video / image / audio
// tabs stack related media like the Assets page (per character, workflow, story,
// voice lines per character, renders of one prompt); All lists everything flat.
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, AudioWaveform, BookOpen, ChevronDown, ChevronLeft, Clapperboard, Film, ImageIcon, Layers, LayoutGrid, ListPlus, ListVideo, MessageSquare, Music, Plus, Sparkles, Upload, UserRound, Workflow, X, type LucideIcon } from 'lucide-react'
import type { Asset, GenJob } from '@shared/types'
import { fileUrl, invoke, thumbUrl } from '@/lib/api'
import { characterRefs } from '@/lib/characters'
import { cn } from '@/lib/utils'
import { usePaged } from '@/lib/paged'
import { ease, spring } from '@/lib/motion'
import { useCollection, useCollectionLoaded, useDoc } from '@/stores/db'
import { isActive, useGen } from '@/stores/gen'
import { ACCEPT, DropZone, importFiles } from '@/components/media'
import { NsfwBlur, NsfwJobImg, NsfwReveal, useAssetNsfw } from '@/components/nsfw'
import { IconButton } from '@/components/ui/button'
import { SearchField } from '@/components/ui/input'
import { Segmented } from '@/components/ui/controls'
import { ProgressRing } from '@/components/ui/misc'
import { Tooltip } from '@/components/ui/overlay'
import { useStackOptions } from '../assets/options'
import { useStackNsfw } from '../assets/Tiles'
import { buildTiles, searchStacked, visual, type Stack, type StackKind } from '../assets/stacks'
import { NewTimelineDialog, TimelineThumb } from './common'
import { endAssetDrag, startAssetDrag, startAssetsDrag, useAssetMap } from './helpers'
import { frameAt, getFrames, useFrames } from './media-cache'
import { appendAsset, placeAssets } from './actions'
import { editor, useEditor } from './store'
import { clipEnd, onTimeline, shortDuration, timelineDuration } from './model'

type Filter = 'all' | 'video' | 'image' | 'audio'

/** Stack items in the order they were made (they land on the timeline that way). */
const chronological = (s: Stack): Asset[] => [...s.items].reverse()

/** Extend a library clip: the latest use of it on the timeline, else it's appended when queued. */
function extendAsset(asset: Asset): void {
  const tl = editor.get().tl
  const use = tl?.clips.filter((c) => c.assetId === asset.id && !c.text).sort((a, b) => clipEnd(b) - clipEnd(a))[0]
  editor.openExtend({ assetId: asset.id, clipId: use?.id })
}

export function AssetsPanel(): React.JSX.Element {
  // 3D models aren't timeline media: the 3D studio has them
  const all = useCollection('assets')
  const assets = useMemo(() => all.filter(onTimeline), [all])
  const characters = useCollection('characters')
  const flows = useCollection('flows')
  const loaded = [useCollectionLoaded('assets'), useCollectionLoaded('characters'), useCollectionLoaded('flows')].every(Boolean)
  const tlId = useEditor((s) => s.tl?.id)
  const clips = useEditor((s) => s.tl?.clips)
  const used = useMemo(() => new Set((clips ?? []).map((c) => c.assetId)), [clips])
  const sourceId = useEditor((s) => s.sourceId)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const jobs = useGen((s) => s.jobs)
  const stacking = filter !== 'all'

  // The Assets page's stacks, plus repeated renders of one prompt.
  const opts = useStackOptions(true)

  const kindList = useMemo(() => assets.filter((a) => filter === 'all' || a.kind === filter), [assets, filter])

  // Search looks inside stacks too — at each item and at the stack's name — and a stack keeps only its matches.
  const list = useMemo(() => searchStacked(kindList, query, characters, flows, stacking, opts), [kindList, query, stacking, characters, flows, opts])

  const { tiles, stacks } = useMemo(() => buildTiles(list, characters, flows, stacking, opts), [list, characters, flows, stacking, opts])
  // A big library: tiles come in a page at a time as the grid's end scrolls near (all at once froze the editor).
  const grid = usePaged(tiles.length, { first: 240, page: 120, reset: `${filter}|${query}` })

  // An opened stack lives in the URL (?stack=…) so Back — and the phone's back button — close it.
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const focusKey = stacking ? params.get('stack') : null
  const focused = focusKey ? stacks.get(focusKey) : undefined
  const scroller = useRef<HTMLDivElement>(null)
  const gridScroll = useRef(0)
  const openStack = (key: string): void => {
    gridScroll.current = scroller.current?.scrollTop ?? 0
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        n.set('stack', key)
        return n
      },
      { state: { stack: true } }
    )
  }
  const dropParam = (): void =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        n.delete('stack')
        return n
      },
      { replace: true }
    )
  const closeStack = (): void => {
    if ((location.state as { stack?: boolean } | null)?.stack) navigate(-1)
    else dropParam()
  }
  useEffect(() => {
    // The stack emptied out, a search split it up, or All is showing: back to the grid.
    if (loaded && params.get('stack') && !focused) dropParam()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, focused, params])
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = focused ? 0 : gridScroll.current
  }, [focused])

  const live = useMemo(
    () =>
      Object.values(jobs)
        .filter((j) => isActive(j) && (filter === 'all' || j.kind === filter || (filter === 'audio' && j.kind === 'voice')))
        .sort((a, b) => b.createdAt - a.createdAt),
    [jobs, filter]
  )

  const counts = useMemo(() => {
    const c = { all: assets.length, video: 0, image: 0, audio: 0 }
    for (const a of assets) c[a.kind]++
    return c
  }, [assets])

  const importAny = async (): Promise<void> => {
    const paths = await invoke('sys:pickFiles', { multi: true, title: 'Import media', filters: [{ name: 'Media', extensions: Object.values(ACCEPT).flat() }] })
    if (paths.length) await importFiles(paths)
  }

  const empty = list.length === 0 && live.length === 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 px-3">
        <span className="text-[13px] font-semibold tracking-tight">Assets</span>
        <span className="rounded-md bg-white/[0.06] px-1.5 text-[10.5px] font-semibold text-fg-3 tabular-nums">{counts.all}</span>
        <div className="flex-1" />
        <Tooltip content="Import media">
          <IconButton label="Import media" size="sm" className="max-md:size-8.5" onClick={() => void importAny()}>
            <Upload className="size-3.5" />
          </IconButton>
        </Tooltip>
      </div>
      <div className="flex shrink-0 flex-col gap-2 px-3 pb-2.5">
        <Segmented
          size="sm"
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
          value={filter}
          onChange={setFilter}
          items={[
            { value: 'all', label: 'All', icon: <LayoutGrid /> },
            { value: 'video', label: '', icon: <Film /> },
            { value: 'image', label: '', icon: <ImageIcon /> },
            { value: 'audio', label: '', icon: <AudioLines /> }
          ]}
        />
        <SearchField value={query} onChange={setQuery} placeholder="Search assets" className="[&_input]:h-8 [&_input]:text-[12px]" />
      </div>
      <DropZone kinds={['video', 'image', 'audio']} onAssets={() => {}} className="min-h-0 flex-1">
        <div ref={scroller} className="scroll-fade h-full overflow-y-auto px-3 pt-1 pb-4">
          <AnimatePresence mode="wait" initial={false}>
            {focused ? (
              <motion.div key={`stack:${focused.key}`} initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16 }} transition={{ duration: 0.22, ease }}>
                <StackHeader stack={focused} onBack={closeStack} />
                <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2">
                  {focused.items.map((a, i) => (
                    <AssetTile key={a.id} asset={a} index={i} active={a.id === sourceId} used={used.has(a.id)} />
                  ))}
                </div>
              </motion.div>
            ) : empty ? (
              <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex flex-col items-center gap-2 px-3 py-10 text-center">
                <div className="glass hairline grid size-10 place-items-center rounded-xl text-fg-2">
                  <Upload className="size-4" />
                </div>
                <div className="text-[12.5px] font-medium text-fg-2">{query ? 'Nothing matches' : 'No media yet'}</div>
                <div className="text-[11.5px] text-fg-3">Drop files here, import, or generate in Gen Space.</div>
              </motion.div>
            ) : (
              <motion.div key={`grid:${filter}`} initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.22, ease }}>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2">
                  <AnimatePresence initial={false}>
                    {live.map((j) => (
                      <JobTile key={j.id} job={j} highlight={j.origin?.type === 'timeline' && j.origin.id === tlId} />
                    ))}
                  </AnimatePresence>
                  {tiles.slice(0, grid.shown).map((t, i) =>
                    t.stack ? (
                      <StackTile key={t.key} stack={t.stack} index={i} used={t.stack.items.some((a) => used.has(a.id))} onOpen={() => openStack(t.stack.key)} />
                    ) : (
                      <AssetTile key={t.key} asset={t.asset} index={i} active={t.asset.id === sourceId} used={used.has(t.asset.id)} />
                    )
                  )}
                  {grid.shown < tiles.length && <div ref={grid.more} className="col-span-full h-px" />}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </DropZone>
    </div>
  )
}

// ─── Stacks ──────────────────────────────────────────────────────────────────

const KIND_LABEL: Record<StackKind, string> = { character: 'Character', flow: 'Character Studio', story: 'Story', music: 'Music', stems: 'Stems', timeline: 'Exports', daw: 'Music project', chat: 'Chat', production: 'Production', scene: 'Long scene', batch: 'Same prompt' }

function countLine(items: Asset[]): string {
  const by = { image: 0, video: 0, audio: 0 }
  for (const a of items.filter(onTimeline)) by[a.kind]++
  return [by.video && `${by.video} ${by.video === 1 ? 'clip' : 'clips'}`, by.image && `${by.image} ${by.image === 1 ? 'image' : 'images'}`, by.audio && `${by.audio} audio`].filter(Boolean).join(' · ')
}

const KIND_ICON: Record<StackKind, LucideIcon> = { character: UserRound, flow: Workflow, story: BookOpen, music: Music, stems: Layers, timeline: Clapperboard, daw: AudioWaveform, chat: MessageSquare, production: Film, scene: ListVideo, batch: Layers }

/** A stack's face: the character, the story's cover, or a glyph for where it was made. */
function StackFace({ stack, className }: { stack: Stack; className?: string }): React.JSX.Element {
  const faceId = stack.character ? characterRefs(stack.character, 1)[0] : stack.story?.coverAssetId
  const face = useDoc('assets', faceId)
  const src = face && face.kind !== 'audio' ? thumbUrl(face.kind === 'video' ? face.thumbPath : face.path, 96) : ''
  const nsfw = useStackNsfw(stack)
  const Icon = KIND_ICON[stack.kind]
  return (
    <span className={cn('relative grid shrink-0 place-items-center overflow-hidden rounded-full bg-grad ring-1 ring-white/25', stack.kind === 'story' && 'rounded-[6px]', className)}>
      {src ? (
        <NsfwBlur state={nsfw} className="absolute inset-0">
          <img src={src} alt="" draggable={false} className="absolute inset-0 size-full object-cover" />
        </NsfwBlur>
      ) : (
        <Icon className={cn('text-white', stack.kind === 'character' ? 'size-[56%]' : 'size-[52%]')} />
      )}
    </span>
  )
}

const posterOf = (a: Asset): string => (a.kind === 'image' ? fileUrl(a.path) : a.thumbPath ? fileUrl(a.thumbPath) : '')

// Cards behind the cover, peeking out above it inside the tile's own box (so the grid stays even);
// they fan out on hover. Nearest first.
const BACK = [
  { inset: 'inset-x-[5%] top-[4px] bottom-[4px]', rest: { rotate: 0, x: 0, y: 0 }, fan: { rotate: 3, x: 5, y: -2 } },
  { inset: 'inset-x-[10%] top-0 bottom-[8px]', rest: { rotate: 0, x: 0, y: 0 }, fan: { rotate: -4, x: -6, y: -3 } }
]
/** A lone card behind the cover. */
const BACK_ONE = { inset: 'inset-x-[6%] top-0 bottom-[4px]', rest: { rotate: 0, x: 0, y: 0 }, fan: { rotate: 3, x: 5, y: -2 } }

const StackTile = memo(function StackTile({ stack, index, used, onOpen }: { stack: Stack; index: number; used: boolean; onOpen: () => void }): React.JSX.Element {
  const faces = stack.items.filter(visual)
  const cover = faces[0] ?? stack.items[0]
  const back = (faces.length ? faces.slice(1, 3) : stack.items.slice(1, 3)).slice(0, 2)
  const n = stack.items.length
  const poster = posterOf(cover)
  const nsfw = useStackNsfw(stack)
  return (
    <motion.div layout="position" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, ease, delay: Math.min(index, 16) * 0.018 }}>
      <motion.div initial={false} animate="rest" whileHover="fan" className="relative">
        <div className="relative aspect-video">
          {back
            .map((a, i) => ({ a, i, card: back.length === 1 ? BACK_ONE : BACK[i] }))
            .map(({ a, i, card }) => (
              <motion.div
                key={a.id}
                variants={{ rest: card.rest, fan: card.fan }}
                transition={spring}
                style={{ transformOrigin: '50% 100%' }}
                className={cn('pointer-events-none absolute overflow-hidden rounded-[9px] bg-[var(--panel-solid)] shadow-[0_6px_16px_-8px_rgb(0_0_0/0.9)] ring-1 ring-white/[0.16]', card.inset)}
              >
                {a.kind === 'audio' ? (
                  <div className="size-full bg-grad-soft opacity-70" />
                ) : (
                  posterOf(a) && (
                    <NsfwBlur state={nsfw}>
                      <img src={posterOf(a)} alt="" loading="lazy" draggable={false} className={cn('size-full object-cover', i ? 'opacity-45' : 'opacity-65')} />
                    </NsfwBlur>
                  )
                )}
              </motion.div>
            ))
            .reverse()}
          <div
            draggable
            onDragStart={(e) => startAssetsDrag(e, chronological(stack))}
            onDragEnd={endAssetDrag}
            onClick={onOpen}
            className={cn(
              'group absolute inset-x-0 bottom-0 cursor-pointer overflow-hidden rounded-[10px] bg-white/[0.04] shadow-[0_-6px_18px_-10px_rgb(0_0_0/0.9)] ring-1 ring-line transition-[box-shadow] duration-200 hover:ring-line-strong active:cursor-grabbing',
              back.length > 1 ? 'top-[8px]' : back.length ? 'top-[4px]' : 'top-0'
            )}
            title={`${stack.name} · ${countLine(stack.items)} — open, or drag them all onto the timeline`}
          >
            {cover.kind === 'audio' ? (
              <AudioTileArt asset={cover} />
            ) : poster ? (
              <NsfwBlur state={nsfw}>
                <img src={poster} alt="" draggable={false} loading="lazy" className="pointer-events-none size-full object-cover" />
              </NsfwBlur>
            ) : (
              <div className="grid size-full place-items-center text-fg-3">
                <Film className="size-4" />
              </div>
            )}
            {cover.kind !== 'audio' && <NsfwReveal state={nsfw} />}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/80 via-black/40 to-transparent" />
            <div className="pointer-events-none absolute right-1 bottom-1 left-1 flex items-center gap-1">
              <StackFace stack={stack} className="size-4" />
              <span className="min-w-0 flex-1 truncate text-[10px] font-semibold text-white/95">{stack.title}</span>
              <span className="flex h-4 shrink-0 items-center gap-0.5 rounded-full bg-black/55 px-1 font-mono text-[9.5px] font-semibold text-white ring-1 ring-white/15">
                <Layers className="size-2.5" />
                {n}
              </span>
            </div>
            {used && <span className="pointer-events-none absolute top-1.5 left-1.5 size-1.5 rounded-full bg-accent shadow-[0_0_0_2px_rgb(0_0_0/0.45),0_0_8px_var(--accent)]" title="Some are in this timeline" />}
            <button
              onClick={(e) => {
                e.stopPropagation()
                placeAssets(chronological(stack), { append: true })
              }}
              className="absolute top-1 right-1 grid size-5.5 place-items-center rounded-md bg-black/55 text-white opacity-0 backdrop-blur transition hover:bg-black/80 group-hover:opacity-100 max-md:size-7 max-md:rounded-lg max-md:opacity-100 max-md:active:scale-90"
              title="Append all to the timeline"
              aria-label="Append all to the timeline"
            >
              <ListPlus className="size-3 max-md:size-3.5" />
            </button>
          </div>
        </div>
      </motion.div>
    </motion.div>
  )
})

function StackHeader({ stack, onBack }: { stack: Stack; onBack: () => void }): React.JSX.Element {
  return (
    <div className="mb-2.5 flex items-center gap-2">
      <IconButton label="Back to all" size="sm" variant="secondary" className="max-md:size-9" onClick={onBack}>
        <ChevronLeft className="size-3.5" />
      </IconButton>
      <StackFace stack={stack} className="size-7" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] leading-tight font-semibold">{stack.name}</div>
        <div className="truncate text-[10.5px] text-fg-3">
          {KIND_LABEL[stack.kind]} · {countLine(stack.items)}
        </div>
      </div>
      <Tooltip content="Append all to the timeline">
        <IconButton label="Append all to the timeline" size="sm" className="max-md:size-9" onClick={() => placeAssets(chronological(stack), { append: true })}>
          <ListPlus className="size-3.5" />
        </IconButton>
      </Tooltip>
    </div>
  )
}

// ─── Single assets ───────────────────────────────────────────────────────────

const AssetTile = memo(function AssetTile({ asset, index, active, used }: { asset: Asset; index: number; active: boolean; used: boolean }): React.JSX.Element {
  const [hover, setHover] = useState(false)
  const [scrub, setScrub] = useState<number | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const frames = useFrames(asset, hover)
  const poster = posterOf(asset)
  const hoverUrl = frames && scrub !== null && asset.duration ? frameAt(frames, scrub * asset.duration) : undefined
  const nsfw = useAssetNsfw(asset)
  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease, delay: Math.min(index, 16) * 0.018 }}
    >
    <div
      ref={ref}
      draggable
      onDragStart={(e) => startAssetDrag(e, asset)}
      onDragEnd={endAssetDrag}
      onClick={() => editor.setSource(asset.id)}
      onDoubleClick={() => appendAsset(asset)}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return
        setHover(true)
        if (asset.kind === 'video') void getFrames(asset, true)
      }}
      onPointerLeave={() => {
        setHover(false)
        setScrub(null)
      }}
      onPointerMove={(e) => {
        if (asset.kind !== 'video' || e.pointerType !== 'mouse') return
        const r = ref.current!.getBoundingClientRect()
        setScrub(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)))
      }}
      className={cn(
        'group relative aspect-video cursor-grab overflow-hidden rounded-[10px] bg-white/[0.04] ring-1 transition-[box-shadow] duration-200 active:cursor-grabbing',
        active ? 'ring-2 ring-accent shadow-[0_0_20px_-6px_var(--accent)]' : 'ring-line hover:ring-line-strong'
      )}
      title={asset.prompt ?? asset.name}
    >
      {asset.kind === 'audio' ? (
        <AudioTileArt asset={asset} />
      ) : poster || hoverUrl ? (
        <NsfwBlur state={nsfw}>
          <img src={hoverUrl ?? poster} alt="" draggable={false} loading="lazy" className="pointer-events-none size-full object-cover" />
        </NsfwBlur>
      ) : (
        <div className="grid size-full place-items-center text-fg-3">
          <Film className="size-4" />
        </div>
      )}
      <NsfwReveal state={nsfw} />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-black/70 to-transparent" />
      <div className="pointer-events-none absolute right-1 bottom-1 left-1.5 flex items-center gap-1 text-[10px] font-medium text-white/90">
        <span className="[&>svg]:size-2.5">{asset.kind === 'video' ? <Film /> : asset.kind === 'audio' ? <AudioLines /> : <ImageIcon />}</span>
        <span className="min-w-0 flex-1 truncate">{asset.name}</span>
        {asset.duration ? <span className="rounded bg-black/50 px-1 font-mono text-[9.5px]">{shortDuration(asset.duration)}</span> : null}
      </div>
      {used && <span className="pointer-events-none absolute top-1.5 left-1.5 size-1.5 rounded-full bg-accent shadow-[0_0_0_2px_rgb(0_0_0/0.45),0_0_8px_var(--accent)]" title="In this timeline" />}
      {scrub !== null && asset.kind === 'video' && (
        <div className="pointer-events-none absolute inset-y-0 w-px bg-white/80" style={{ left: `${scrub * 100}%` }} />
      )}
      <div className="absolute top-1 right-1 flex items-center gap-1 opacity-0 transition group-hover:opacity-100 max-md:opacity-100">
        {asset.kind === 'video' && (
          <button
            onClick={(e) => {
              e.stopPropagation()
              extendAsset(asset)
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="grid size-5.5 place-items-center rounded-md bg-black/55 text-white backdrop-blur transition hover:bg-[color-mix(in_oklab,var(--accent)_45%,black)] max-md:size-7 max-md:rounded-lg max-md:active:scale-90"
            title="Extend clip"
            aria-label="Extend clip"
          >
            <Sparkles className="size-3 text-accent max-md:size-3.5" />
          </button>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation()
            appendAsset(asset)
          }}
          onDoubleClick={(e) => e.stopPropagation()}
          className="grid size-5.5 place-items-center rounded-md bg-black/55 text-white backdrop-blur transition hover:bg-black/80 max-md:size-7 max-md:rounded-lg max-md:active:scale-90"
          title="Append to timeline"
          aria-label="Append to timeline"
        >
          <Plus className="size-3 max-md:size-3.5" />
        </button>
      </div>
    </div>
    </motion.div>
  )
})

function AudioTileArt({ asset }: { asset: Asset }): React.JSX.Element {
  const bars = useMemo(() => {
    let h = 0
    for (const ch of asset.id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    return Array.from({ length: 22 }, (_, i) => 0.2 + Math.abs(Math.sin(i * 0.9 + (h % 97))) * 0.8)
  }, [asset.id])
  return (
    <div className="relative flex size-full items-center justify-center gap-[2px] bg-[color-mix(in_oklab,var(--accent)_10%,#0c0a12)] px-2 pb-3">
      <div className="absolute inset-0 bg-grad-soft opacity-60" />
      {bars.map((b, i) => (
        <span key={i} className="relative w-[3px] rounded-full bg-grad" style={{ height: `${b * 55}%` }} />
      ))}
    </div>
  )
}

function JobTile({ job, highlight }: { job: GenJob; highlight: boolean }): React.JSX.Element {
  const cancel = useGen((s) => s.cancel)
  const p = job.progress ? job.progress.value / Math.max(1, job.progress.max) : undefined
  return (
    <motion.div
      layout
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={spring}
      className={cn('group relative aspect-video overflow-hidden rounded-[10px] bg-black/40 ring-1', highlight ? 'ring-[color-mix(in_oklab,var(--accent)_50%,transparent)]' : 'ring-line')}
      title={String(job.params.prompt ?? job.label ?? '')}
    >
      {job.preview ? <NsfwJobImg job={job} src={job.preview} className="size-full object-cover opacity-80 blur-[1px]" pill={false} /> : <div className="shimmer size-full" />}
      <div className="absolute inset-0 grid place-items-center">
        <div className="flex flex-col items-center gap-1">
          <ProgressRing value={job.status === 'queued' ? undefined : p} size={24} />
          <span className="text-[9.5px] font-semibold tracking-wide text-white/85 uppercase">{job.status === 'queued' ? 'Queued' : p !== undefined ? `${Math.round(p * 100)}%` : 'Working'}</span>
        </div>
      </div>
      <button
        onClick={() => void cancel(job.id)}
        className="absolute top-1 right-1 grid size-5 place-items-center rounded-md bg-black/55 text-white opacity-0 transition group-hover:opacity-100 max-md:size-7 max-md:rounded-lg max-md:opacity-100"
        title="Cancel"
        aria-label="Cancel"
      >
        <X className="size-3" />
      </button>
    </motion.div>
  )
}

// ─── Timelines list ──────────────────────────────────────────────────────────

export function TimelinesList({ defaultOpen = true }: { defaultOpen?: boolean } = {}): React.JSX.Element {
  const timelines = useCollection('timelines')
  const current = useEditor((s) => s.tl)
  const assets = useAssetMap()
  const navigate = useNavigate()
  const [open, setOpen] = useState(defaultOpen)
  const [creating, setCreating] = useState(false)
  // show the live working copy for the open timeline
  const rows = useMemo(() => timelines.map((t) => (current && t.id === current.id ? current : t)), [timelines, current])
  return (
    <div className="flex shrink-0 flex-col border-t border-line">
      <div className="flex h-9 items-center gap-1 px-3 max-md:h-11">
        <button onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-[12px] font-semibold text-fg-2 transition hover:text-fg max-md:h-full max-md:flex-1">
          <ChevronDown className={cn('size-3.5 transition-transform duration-300', !open && '-rotate-90')} />
          Timelines
          <span className="text-[10.5px] font-medium text-fg-3 tabular-nums">{timelines.length}</span>
        </button>
        <div className="flex-1" />
        <Tooltip content="New timeline">
          <IconButton label="New timeline" size="xs" className="max-md:size-8" onClick={() => setCreating(true)}>
            <Plus className="size-3.5" />
          </IconButton>
        </Tooltip>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
            <div className="flex max-h-[168px] flex-col gap-0.5 overflow-y-auto px-2 pb-2">
              {rows.map((t) => {
                const active = t.id === current?.id
                return (
                  <button
                    key={t.id}
                    onClick={() => !active && navigate(`/studio/${t.id}`)}
                    className={cn('relative flex h-10 shrink-0 items-center gap-2.5 rounded-lg px-1.5 text-left transition-colors', active ? 'text-fg' : 'text-fg-2 hover:bg-white/[0.04] hover:text-fg')}
                  >
                    {active && <motion.span layoutId="tl-active" className="absolute inset-0 rounded-lg border border-line-strong bg-white/[0.07]" transition={spring} />}
                    <span className="relative h-7 w-11 shrink-0 overflow-hidden rounded-md ring-1 ring-line">
                      <TimelineThumb tl={t} assets={assets} small />
                    </span>
                    <span className="relative min-w-0 flex-1">
                      <span className="block truncate text-[12px] font-medium">{t.name}</span>
                      <span className="block text-[10.5px] text-fg-3 tabular-nums">
                        {shortDuration(timelineDuration(t))} · {t.width}×{t.height}
                      </span>
                    </span>
                    {active && <span className="relative mr-1 size-1.5 rounded-full bg-accent shadow-[0_0_8px_var(--accent)]" />}
                  </button>
                )
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <NewTimelineDialog open={creating} onClose={() => setCreating(false)} onCreated={(tl) => navigate(`/studio/${tl.id}`)} projectId={current?.projectId} />
    </div>
  )
}
