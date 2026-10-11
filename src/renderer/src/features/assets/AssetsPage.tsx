import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Clapperboard, ImageIcon, ListChecks, SlidersHorizontal, Sparkles, Upload } from 'lucide-react'
import type { Asset, AssetKind, ID, Project } from '@shared/types'
import { invoke } from '@/lib/api'
import { useCompact } from '@/lib/platform'
import { usePaged } from '@/lib/paged'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { Page, PageHeader } from '@/components/shell/page'
import { AssetLightbox, DropZone, downloadAssets, importFiles, ACCEPT } from '@/components/media'
import { Button, Chip, IconButton } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { EmptyState } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { db, useCollection, useCollectionLoaded } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { DeleteDialog } from './DeleteDialog'
import { SelectionBar } from './SelectionBar'
import { useStackOptions } from './options'
import { buildTiles, searchStacked, tileIds, type Tile } from './stacks'
import { AssetTile, StackHeader, StackTile, type SelectState } from './Tiles'

type KindFilter = 'all' | AssetKind
type SourceFilter = 'all' | Asset['source']

const SOURCES: { value: SourceFilter; label: string }[] = [
  { value: 'all', label: 'Any source' },
  { value: 'generated', label: 'Generated' },
  { value: 'voice', label: 'Voice lines' },
  { value: 'edited', label: 'Studio exports' },
  { value: 'imported', label: 'Imported' }
]

const items = (n: number): string => `${n} ${n === 1 ? 'item' : 'items'}`

/** Phone: source + character filters as a bottom sheet of chips. */
function FilterSheet({
  open,
  onClose,
  source,
  setSource,
  character,
  setCharacter,
  results
}: {
  open: boolean
  onClose: () => void
  source: SourceFilter
  setSource: (v: SourceFilter) => void
  character: string
  setCharacter: (v: string) => void
  results: number
}): React.JSX.Element {
  const characters = useCollection('characters')
  const chip = 'h-9 rounded-full px-3.5 text-[12.5px]'
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Filter assets"
      footer={
        <>
          <Button
            variant="ghost"
            disabled={source === 'all' && character === 'all'}
            onClick={() => {
              setSource('all')
              setCharacter('all')
            }}
          >
            Reset
          </Button>
          <div className="flex-1" />
          <Button variant="primary" className="h-10 px-5" onClick={onClose}>
            Show {items(results)}
          </Button>
        </>
      }
    >
      <div className="space-y-5 px-5 py-4">
        <div>
          <div className="label-caps mb-2.5">Source</div>
          <div className="flex flex-wrap gap-2">
            {SOURCES.map((o) => (
              <Chip key={o.value} active={source === o.value} className={chip} onClick={() => setSource(o.value)}>
                {o.value === 'all' ? 'Any' : o.label}
              </Chip>
            ))}
          </div>
        </div>
        {characters.length > 0 && (
          <div>
            <div className="label-caps mb-2.5">Character</div>
            <div className="flex flex-wrap gap-2">
              <Chip active={character === 'all'} className={chip} onClick={() => setCharacter('all')}>
                Anyone
              </Chip>
              {characters.map((c) => (
                <Chip key={c.id} active={character === c.id} className={chip} onClick={() => setCharacter(c.id)}>
                  {c.name}
                </Chip>
              ))}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  )
}

/** Where the page scrolls (the shell's scrolling page body). */
function scroller(el: HTMLElement | null): HTMLElement | null {
  return (el?.closest('.overflow-y-auto') as HTMLElement | null) ?? null
}

/**
 * Big libraries show their tiles a page at a time while you scroll: every tile is a motion component with a layout
 * animation, and a library of 20 000 put them all on the page at once and froze it (on phones for minutes). Up to
 * `ALL_AT_ONCE` tiles show together as before; past that the grid fills row by row in its own columns, so tiles that
 * come in at the bottom never move the ones above them.
 */
const ALL_AT_ONCE = 360
const PAGE = 120

/** The grid's columns at this width (the CSS grid: 5, phones 2, wider phones 3). */
function useColumns(): number {
  const read = (): number => (typeof window === 'undefined' ? 5 : window.innerWidth >= 768 ? 5 : window.innerWidth >= 440 ? 3 : 2)
  const [n, setN] = useState(read)
  useEffect(() => {
    const on = (): void => setN(read())
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return n
}

export function AssetsPage(): React.JSX.Element {
  const assets = useCollection('assets')
  const projects = useCollection('projects')
  const characters = useCollection('characters')
  const flows = useCollection('flows')
  const assetsLoaded = useCollectionLoaded('assets')
  const charactersLoaded = useCollectionLoaded('characters')
  const flowsLoaded = useCollectionLoaded('flows')
  const loaded = assetsLoaded && charactersLoaded && flowsLoaded
  const navigate = useNavigate()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const compact = useCompact()
  const [kind, setKind] = useState<KindFilter>('all')
  const [source, setSource] = useState<SourceFilter>('all')
  const [character, setCharacter] = useState<string>('all')
  const [q, setQ] = useState('')
  const [filters, setFilters] = useState(false)
  const [lightbox, setLightbox] = useState<string | null>(null)
  // The delete dialog keeps its items while it animates out.
  const [confirm, setConfirm] = useState<{ ids: ID[]; before: Asset[] }>({ ids: [], before: [] })
  const [confirmOpen, setConfirmOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const gridScroll = useRef(0)

  const filteredList = useMemo(
    () => assets.filter((a) => (kind === 'all' || a.kind === kind) && (source === 'all' || a.source === source) && (character === 'all' || a.characterIds?.includes(character))),
    [assets, kind, source, character]
  )

  // Media stacks by where it was made — a story's stills, clips and voices, a character's pictures and voice,
  // song artwork, a chat's renders… — unless the list is already one character's.
  const stacking = character === 'all'
  const stackOpts = useStackOptions()
  // Search looks at each item and at stack names (a story's title finds its stacks).
  const list = useMemo(() => searchStacked(filteredList, q, characters, flows, stacking, stackOpts), [filteredList, q, characters, flows, stacking, stackOpts])
  const { tiles, stacks } = useMemo(() => buildTiles(list, characters, flows, stacking, stackOpts), [list, characters, flows, stacking, stackOpts])

  // An opened stack lives in the URL (?stack=…) so Back — and the phone's back button — close it.
  const focus = params.get('stack')
  const focused = focus ? stacks.get(focus) : undefined
  const openStack = (key: string): void => {
    gridScroll.current = scroller(root.current)?.scrollTop ?? 0
    setParams({ stack: key }, { state: { stack: true } })
  }
  const closeStack = (): void => {
    if ((location.state as { stack?: boolean } | null)?.stack) navigate(-1)
    else setParams({}, { replace: true })
  }
  useEffect(() => {
    // The stack emptied out or a filter split it up: back to the grid.
    if (loaded && focus && !focused) setParams({}, { replace: true })
  }, [loaded, focus, focused, setParams])

  const viewTiles: Tile[] = useMemo(() => (focused ? focused.items.map((a) => ({ key: a.id, asset: a })) : tiles), [focused, tiles])
  const viewIds = useMemo(() => viewTiles.flatMap(tileIds), [viewTiles])

  // Paging (big libraries): how many tiles show; more come as the end of the grid nears.
  const paged = viewTiles.length > ALL_AT_ONCE
  const { shown, more } = usePaged(paged ? viewTiles.length : 0, { first: ALL_AT_ONCE, page: PAGE, reset: [focus, kind, source, character, q].join('|') })
  const columns = useColumns()

  // ─── Selection ──────────────────────────────────────────────────────────────
  // A Set keeps click order (a Studio cut follows it). Only items the filters still show count.
  const [sel, setSel] = useState<ReadonlySet<ID>>(() => new Set())
  // Explicit selection mode: the Select button or a long-press, before anything is picked.
  const [selectMode, setSelectMode] = useState(false)
  const anchor = useRef<number | null>(null)
  const press = useRef<{ timer?: ReturnType<typeof setTimeout>; fired: boolean }>({ fired: false })
  const listIds = useMemo(() => new Set(list.map((a) => a.id)), [list])
  const selected = useMemo(() => [...sel].filter((id) => listIds.has(id)), [sel, listIds])
  const selecting = selectMode || selected.length > 0
  const allInView = viewIds.length > 0 && viewIds.every((id) => sel.has(id))
  useEffect(() => {
    anchor.current = null
  }, [focus])

  const setMany = (ids: ID[], on: boolean): void =>
    setSel((s) => {
      const next = new Set(s)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  const toggleTile = (ids: ID[]): void => setMany(ids, !ids.every((id) => sel.has(id)))
  const stateOf = (ids: ID[]): SelectState => {
    const n = ids.reduce((k, id) => k + (sel.has(id) ? 1 : 0), 0)
    return n === 0 ? 'none' : n === ids.length ? 'all' : 'some'
  }
  const selectAll = (): void => setMany(viewIds, true)
  const clearSelection = (): void => {
    setSel(new Set())
    setSelectMode(false)
    anchor.current = null
  }

  const onTileClick = (i: number, tile: Tile, e: React.MouseEvent): void => {
    const ids = tileIds(tile)
    if (e.shiftKey && !compact) {
      // Range from the last clicked tile (stacks bring all their items).
      const from = anchor.current ?? i
      setMany(viewTiles.slice(Math.min(from, i), Math.max(from, i) + 1).flatMap(tileIds), true)
      anchor.current ??= i
      return
    }
    if (e.ctrlKey || e.metaKey || selecting) {
      toggleTile(ids)
      anchor.current = i
      return
    }
    anchor.current = i
    if (tile.stack) openStack(tile.stack.key)
    else setLightbox(tile.asset.id)
  }
  const onTileToggle = (i: number, tile: Tile, e: React.MouseEvent): void => {
    if (e.shiftKey && !compact && anchor.current !== null) return onTileClick(i, tile, e)
    toggleTile(tileIds(tile))
    anchor.current = i
  }

  // Touch long-press on a tile starts selecting with it.
  const pressStart = (e: React.PointerEvent, ids: ID[]): void => {
    if (!compact || e.pointerType !== 'touch') return
    press.current.fired = false
    clearTimeout(press.current.timer)
    press.current.timer = setTimeout(() => {
      press.current.fired = true
      setSelectMode(true)
      setMany(ids, true)
      navigator.vibrate?.(8)
    }, 450)
  }
  const pressEnd = (): void => clearTimeout(press.current.timer)

  // Keyboard: Ctrl/⌘+A selects everything in view, Esc leaves selection (then an opened stack).
  const keys = useRef({ selectAll, clearSelection, closeStack, selecting, focused: !!focused, lightbox: !!lightbox })
  keys.current = { selectAll, clearSelection, closeStack, selecting, focused: !!focused, lightbox: !!lightbox }
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const k = keys.current
      const t = e.target
      if (e.defaultPrevented || k.lightbox || (t instanceof Element && t.closest('input, textarea, select, [contenteditable="true"]'))) return
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        k.selectAll()
      } else if (e.key === 'Escape' && (k.selecting || k.focused)) {
        e.preventDefault()
        if (k.selecting) k.clearSelection()
        else k.closeStack()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ─── Actions ────────────────────────────────────────────────────────────────
  const toTimeline = async (): Promise<void> => {
    const chosen = selected.map((id) => db.get('assets', id)).filter((a): a is Asset => !!a)
    const now = Date.now()
    const v = { id: `trk-${now}-v`, kind: 'video' as const, name: 'V1', muted: false, locked: false, hidden: false }
    const au = { id: `trk-${now}-a`, kind: 'audio' as const, name: 'A1', muted: false, locked: false, hidden: false }
    let t = 0
    let ta = 0
    const clips = chosen.map((a, i) => {
      const dur = a.kind === 'image' ? 4 : (a.duration ?? 4)
      const onAudio = a.kind === 'audio'
      const start = onAudio ? ta : t
      if (onAudio) ta += dur
      else t += dur
      return { id: `clip-${now}-${i}`, assetId: a.id, trackId: onAudio ? au.id : v.id, start, in: 0, out: dur, volume: 1 }
    })
    const tl = { id: `tl-${now}`, name: 'New cut', width: 1920, height: 1080, fps: 24, tracks: [v, au], clips, createdAt: now, updatedAt: now }
    await db.put('timelines', tl)
    navigate(`/studio/${tl.id}`)
  }
  const addToProject = async (p: Project): Promise<void> => {
    for (const id of selected) await db.patch('assets', id, { projectId: p.id })
    toast.success(`Added ${items(selected.length)} to ${p.name}`)
    clearSelection()
  }
  const downloadSelected = (): void => {
    void downloadAssets(selected.map((id) => db.get('assets', id)).filter((a): a is Asset => !!a))
  }
  const showSelected = (): void => {
    const a = selected[0] ? db.get('assets', selected[0]) : undefined
    if (a) void invoke('sys:showInFolder', a.path)
  }
  const restore = async (docs: Asset[]): Promise<void> => {
    for (const d of docs) await db.put('assets', d)
    toast.success(`${items(docs.length)} back in your library`)
  }
  const removed = (before: Asset[], res: { deleted: number; kept: number }): void => {
    const n = res.deleted + res.kept
    useToasts.getState().push({
      title: `Removed ${items(n)} from your library`,
      body: 'The files stay on disk.',
      action: before.length ? { label: 'Undo', run: () => void restore(before) } : undefined,
      ms: 8000
    })
  }
  const removeSelected = async (): Promise<void> => {
    const ids = selected
    const before = ids.map((id) => db.get('assets', id)).filter((a): a is Asset => !!a)
    const res = await invoke('assets:deleteMany', ids, false)
    clearSelection()
    removed(before, res)
  }
  const askDelete = (): void => {
    const ids = selected
    setConfirm({ ids, before: ids.map((id) => db.get('assets', id)).filter((a): a is Asset => !!a) })
    setConfirmOpen(true)
  }
  const onDeleted = (res: { deleted: number; kept: number }, files: boolean): void => {
    const before = confirm.before
    setConfirmOpen(false)
    clearSelection()
    if (!files) return removed(before, res)
    if (!res.deleted) toast.success(`Removed ${items(res.kept)} from your library`, 'In use — they keep working where they’re used.')
    else toast.info(`Deleted ${items(res.deleted)}`, res.kept ? `${res.kept} in use ${res.kept === 1 ? 'was' : 'were'} only removed from your library and keep${res.kept === 1 ? 's' : ''} working.` : undefined)
  }

  const importAssets = async (): Promise<void> => {
    const paths = await invoke('sys:pickFiles', { multi: true, filters: [{ name: 'Media', extensions: [...ACCEPT.image, ...ACCEPT.video, ...ACCEPT.audio] }] })
    if (paths.length) {
      const done = await importFiles(paths)
      if (done.length) toast.success(`Imported ${done.length} file${done.length === 1 ? '' : 's'}`)
    }
  }

  const kindItems = [
    { value: 'all' as const, label: 'All', count: assets.length },
    { value: 'image' as const, label: 'Images', icon: compact ? undefined : <ImageIcon /> },
    { value: 'video' as const, label: 'Videos', icon: compact ? undefined : <Clapperboard /> },
    { value: 'audio' as const, label: 'Audio', icon: compact ? undefined : <AudioLines /> }
  ]
  const filtered = source !== 'all' || character !== 'all'
  const selectButton = (
    <IconButton
      label={selecting ? 'Done selecting' : 'Select'}
      variant="secondary"
      active={selecting}
      className={compact ? 'size-10 rounded-[10px]' : 'size-9 rounded-[10px]'}
      onClick={() => (selecting ? clearSelection() : setSelectMode(true))}
    >
      <ListChecks className="size-4" />
    </IconButton>
  )

  // One tile of the grid (`i` = its place among the tiles in view, for shift-click ranges).
  const renderTile = (t: Tile, i: number): React.JSX.Element => {
    const ids = tileIds(t)
    const state = stateOf(ids)
    // An opened stack deals its cards out; the grid just rises in.
    const tilt = focused ? (i % 2 ? 2.5 : -2.5) : 0
    return (
      <motion.div
        key={t.key}
        layout={!paged}
        initial={{ opacity: 0, y: focused ? 22 : 12, scale: focused ? 0.94 : 1, rotate: tilt }}
        animate={{ opacity: 1, y: 0, scale: 1, rotate: 0, transition: { ...spring, opacity: { duration: 0.35, ease }, delay: Math.min(i, 15) * (focused ? 0.03 : 0.02) } }}
        exit={{ opacity: 0, scale: 0.94, transition: { duration: 0.2, ease } }}
        className="break-inside-avoid"
      >
        <div
          draggable={!compact && !!t.asset}
          onDragStart={(e) => t.asset && e.dataTransfer.setData('application/x-stitch-asset', t.asset.id)}
          onPointerDown={(e) => pressStart(e, ids)}
          onPointerUp={pressEnd}
          onPointerLeave={pressEnd}
          onPointerCancel={pressEnd}
          onContextMenu={compact ? (e) => e.preventDefault() : undefined}
          onClickCapture={(e) => {
            // The tap that ends a long-press must not also toggle / open the tile.
            if (press.current.fired) {
              press.current.fired = false
              e.stopPropagation()
            }
          }}
        >
          {t.stack ? (
            <StackTile
              stack={t.stack}
              state={state}
              picked={ids.filter((id) => sel.has(id)).length}
              selecting={selecting}
              onClick={(e) => onTileClick(i, t, e)}
              onToggle={(e) => onTileToggle(i, t, e)}
            />
          ) : (
            <AssetTile asset={t.asset} selected={state === 'all'} selecting={selecting} onClick={(e) => onTileClick(i, t, e)} onToggle={(e) => onTileToggle(i, t, e)} />
          )}
        </div>
      </motion.div>
    )
  }

  return (
    <Page>
      <PageHeader
        title="Assets"
        subtitle="Everything you've generated, recorded or imported — images, H3 videos, music and voice lines."
        actions={
          compact ? (
            <>
              <SearchField value={q} onChange={setQ} placeholder="Search assets" className="min-w-0 flex-1 [&_input]:h-10" />
              {selectButton}
              <Button className="h-10" icon={<Upload className="size-3.5" />} onClick={() => void importAssets()}>
                Import
              </Button>
            </>
          ) : (
            <>
              {selectButton}
              <Button icon={<Upload className="size-3.5" />} onClick={() => void importAssets()}>
                Import
              </Button>
            </>
          )
        }
      />
      <div className="sticky top-0 z-10 flex items-center gap-2 border-y border-line bg-[color-mix(in_oklab,var(--panel-solid)_80%,transparent)] px-8 py-3 backdrop-blur-xl max-md:px-4 max-md:py-2.5">
        <Segmented size="sm" value={kind} onChange={setKind} items={kindItems} className="max-md:flex max-md:min-w-0 max-md:flex-1 max-md:[&>button]:h-8 max-md:[&>button]:flex-1 max-md:[&>button]:justify-center" />
        {compact ? (
          <IconButton label="Filter" variant="secondary" active={filtered} className="relative size-10 rounded-[10px]" onClick={() => setFilters(true)}>
            <SlidersHorizontal className="size-4" />
            <AnimatePresence>
              {filtered && <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} transition={spring} className="absolute top-1.5 right-1.5 size-2 rounded-full bg-grad ring-2 ring-[var(--panel-solid)]" />}
            </AnimatePresence>
          </IconButton>
        ) : (
          <>
            <Select size="sm" className="w-[150px]" value={source} onChange={(v) => setSource(v as SourceFilter)} options={SOURCES} />
            {characters.length > 0 && (
              <Select size="sm" className="w-[170px]" value={character} onChange={setCharacter} options={[{ value: 'all', label: 'Any character' }, ...characters.map((c) => ({ value: c.id, label: c.name }))]} />
            )}
            <div className="flex-1" />
            <SearchField value={q} onChange={setQ} placeholder="Search names and prompts" className="w-[260px]" />
          </>
        )}
      </div>

      <DropZone kinds={['image', 'video', 'audio']} onAssets={(a) => a.length && toast.success(`Imported ${a.length}`)} className={cn('min-h-[60vh] px-8 py-6 max-md:px-4 max-md:py-4', selecting && 'pb-24 max-md:pb-44')}>
        <div ref={root}>
          <AnimatePresence
            mode="wait"
            initial={false}
            onExitComplete={() => {
              // Swap views while nothing shows: an opened stack starts at the top, the grid comes back where it was.
              const el = scroller(root.current)
              if (el) el.scrollTop = focus ? 0 : gridScroll.current
            }}
          >
            <motion.div
              key={focused ? focused.key : 'grid'}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0, transition: { duration: 0.35, ease } }}
              exit={{ opacity: 0, y: -6, transition: { duration: 0.16, ease } }}
            >
              {focused && <StackHeader stack={focused} onBack={closeStack} />}
              {viewTiles.length ? (
                paged ? (
                  <>
                    <div className="flex gap-3 select-none max-md:gap-2.5">
                      {Array.from({ length: columns }, (_, c) => (
                        <div key={c} className="min-w-0 flex-1 [&>*]:mb-3 max-md:[&>*]:mb-2.5">
                          <AnimatePresence>{viewTiles.slice(0, shown).map((t, i) => (i % columns === c ? renderTile(t, i) : null))}</AnimatePresence>
                        </div>
                      ))}
                    </div>
                    {shown < viewTiles.length && <div ref={more} className="h-px" />}
                  </>
                ) : (
                  <motion.div layout className="columns-5 gap-3 select-none [&>*]:mb-3 max-md:columns-2 max-md:gap-2.5 max-md:[&>*]:mb-2.5 min-[440px]:max-md:columns-3">
                    <AnimatePresence>{viewTiles.map((t, i) => renderTile(t, i))}</AnimatePresence>
                  </motion.div>
                )
              ) : (
                <EmptyState
                  icon={<Sparkles />}
                  title={assets.length ? 'Nothing matches' : 'Your library is empty'}
                  body={assets.length ? 'Try another filter.' : compact ? 'Generate something, or tap Import to add files.' : 'Generate something, or drop files here to import them.'}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </DropZone>

      <SelectionBar
        open={selecting}
        compact={compact}
        count={selected.length}
        viewCount={viewIds.length}
        allInView={allInView}
        projects={projects}
        onSelectAll={selectAll}
        onSelectNone={() => setMany(viewIds, false)}
        onClose={clearSelection}
        actions={{ onCut: () => void toTimeline(), onProject: (p) => void addToProject(p), onReveal: showSelected, onDownload: downloadSelected, onRemove: () => void removeSelected(), onDelete: askDelete }}
      />
      <DeleteDialog ids={confirm.ids} open={confirmOpen} onClose={() => setConfirmOpen(false)} onDone={onDeleted} />
      <FilterSheet open={filters} onClose={() => setFilters(false)} source={source} setSource={setSource} character={character} setCharacter={setCharacter} results={list.length} />
      <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
    </Page>
  )
}
