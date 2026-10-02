// The song list every music view shares (Create's workspace, Library → Songs, History, Trash, playlists):
// search, Filters (n), sort, List / Grid, Liked / Public / Uploads, pages of 20 with day headers,
// multi-select with a bulk bar, and audio files dropped on it become uploads.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowDownWideNarrow,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FolderInput,
  LayoutGrid,
  List,
  ListChecks,
  ListEnd,
  ListPlus,
  ListX,
  Play,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X
} from 'lucide-react'
import type { ID } from '@shared/types'
import type { Song } from '@shared/music'
import { MUSIC_MODELS } from '@shared/music'
import { cn } from '@/lib/utils'
import { ease, spring, springSnappy } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { DropZone } from '@/components/media'
import { useCollection } from '@/stores/db'
import { Button, Chip, IconButton } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { EmptyState } from '@/components/ui/misc'
import { Menu, MenuItem, Popover, Tooltip } from '@/components/ui/overlay'
import { usePlayer } from '../player/store'
import { playFrom } from './Cover'
import { openLibraryDialog } from './dialogs'
import { isSongDrag } from './drag'
import { applyFilters, groupBy, sortSongs } from './filters'
import { restoreSongs, songsFromAssets, trashSongs } from './ops'
import { PlaylistItems, WorkspaceItems } from './SongMenu'
import { SongCard, SongRow } from './SongRow'
import { StemStackCard, StemStackHeader, StemStackRow, type StackSelect } from './StemStack'
import { songStacks, songTiles, tileLead, tileSongs, type SongStack, type SongTile } from './stacks'
import { NO_FILTERS, SORTS, filterCount, useListPrefs, type SongFilters, type SortKey } from './store'
import { playable, SONG_TYPES } from './song-utils'

export const PAGE_SIZE = 20

/** Toolbar pill: a round clay button; `active` latches it (pressed in, label lit). */
export function Pill({
  active,
  icon,
  children,
  className,
  ...rest
}: {
  active?: boolean
  icon?: ReactNode
  children?: ReactNode
} & React.ButtonHTMLAttributes<HTMLButtonElement>): React.JSX.Element {
  return (
    <button
      {...rest}
      data-on={active ? 'true' : undefined}
      aria-pressed={active}
      className={cn(
        'clay-btn inline-flex h-8.5 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-medium whitespace-nowrap [&_svg]:size-3.5',
        active ? 'glow-accent' : 'text-fg-2 hover:text-fg data-[state=open]:text-fg',
        className
      )}
    >
      {icon}
      {children}
    </button>
  )
}

export interface SongListProps {
  /** The songs in scope (a workspace, the library, a playlist…); trashed ones are left out unless `trashed`. */
  songs: Song[]
  /** Where this list keeps its sort / view / filters. */
  listKey: string
  /** Left of the toolbar's first row (breadcrumb, title). */
  title?: ReactNode
  /** Right of the title row. */
  titleRight?: ReactNode
  empty?: ReactNode
  defaultSort?: SortKey
  /** A fixed order (History = by when played); hides the sort picker. */
  lockedSort?: SortKey
  trashed?: boolean
  /** Workspace the songs are in (bulk "Move" greys it out). */
  workspaceId?: ID
  /** Audio dropped on the list becomes uploads here (undefined = no drop target). */
  dropInto?: { workspaceId?: ID }
  meta?: (s: Song) => ReactNode
  className?: string
  /** Padding for the scroller and toolbar (the Create view is tighter than the library). */
  inset?: string
}

export function SongList({
  songs,
  listKey,
  title,
  titleRight,
  empty,
  defaultSort = 'newest',
  lockedSort,
  trashed,
  workspaceId,
  dropInto,
  meta,
  className,
  inset = 'px-5 max-md:px-3'
}: SongListProps): React.JSX.Element {
  const [prefs, setPrefs] = useListPrefs(listKey, { sort: defaultSort })
  const compact = useCompact()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<Set<ID>>(new Set())
  const [selectMode, setSelectMode] = useState(false)
  const [params, setParams] = useSearchParams()
  const openKey = params.get('stack')
  const allSongs = useCollection('songs')
  const byId = useMemo(() => new Map(allSongs.map((s) => [s.id, s])), [allSongs])
  const songById = useCallback((id: ID) => byId.get(id), [byId])
  const anchor = useRef<ID | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const sort = lockedSort ?? prefs.sort
  const filters = prefs.filters
  const view = compact && prefs.view === 'grid' ? 'grid' : prefs.view

  const base = useMemo(() => (trashed ? songs.filter((s) => s.trashedAt) : songs.filter((s) => !s.trashedAt)), [songs, trashed])
  const filtered = useMemo(() => sortSongs(applyFilters(base, filters, query.trim()), sort), [base, filters, query, sort])

  // A split's stems stack up (the Assets page's stacks); `?stack=` opens one in place of the list.
  const openStack: SongStack | undefined = useMemo(() => (openKey ? songStacks(base, songById).get(openKey) : undefined), [openKey, base, songById])
  const visible = useMemo(() => (openStack ? filtered.filter((s) => openStack.items.some((x) => x.id === s.id)) : filtered), [filtered, openStack])
  const tiles: SongTile[] = useMemo(() => (openStack ? visible.map((s) => ({ key: s.id, song: s })) : songTiles(visible, songById).tiles), [visible, openStack, songById])
  const setOpen = (key: string | null): void => {
    const next = new URLSearchParams(params)
    if (key) next.set('stack', key)
    else next.delete('stack')
    setParams(next)
  }
  // The stack's parts all left (trashed, restored, moved): back to the list.
  useEffect(() => {
    if (openKey && !openStack) setOpen(null)
  }, [openKey, openStack])

  const pages = openStack ? 1 : Math.max(1, Math.ceil(tiles.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const pageTiles = useMemo(() => (openStack ? tiles : tiles.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE)), [tiles, current, openStack])
  const pageSongs = useMemo(() => pageTiles.flatMap(tileSongs), [pageTiles])
  const groups = useMemo(() => (openStack ? [{ key: 'stack', label: undefined, items: pageTiles }] : groupBy(pageTiles, tileLead, sort)), [pageTiles, sort, openStack])
  const ids = useMemo(() => tiles.flatMap(tileSongs).filter(playable).map((s) => s.id), [tiles])

  // Back to page 1 when what's shown changes; drop selections that left the list.
  useEffect(() => setPage(0), [query, filters, sort, listKey, openKey])
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }, [current])
  useEffect(() => {
    setSelected((sel) => {
      if (!sel.size) return sel
      const keep = new Set(visible.map((s) => s.id))
      const next = new Set([...sel].filter((id) => keep.has(id)))
      return next.size === sel.size ? sel : next
    })
  }, [visible])

  const selecting = selectMode || selected.size > 0
  const endSelect = (): void => {
    setSelected(new Set())
    setSelectMode(false)
  }
  useEffect(() => {
    if (!selecting) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') endSelect()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selecting])

  const toggle = (id: ID, e: React.MouseEvent): void => {
    setSelected((sel) => {
      const next = new Set(sel)
      if (e.shiftKey && anchor.current) {
        const order = pageSongs.map((s) => s.id)
        const a = order.indexOf(anchor.current)
        const b = order.indexOf(id)
        if (a >= 0 && b >= 0) {
          for (const x of order.slice(Math.min(a, b), Math.max(a, b) + 1)) next.add(x)
          return next
        }
      }
      if (next.has(id)) next.delete(id)
      else next.add(id)
      anchor.current = id
      return next
    })
  }

  /** A stack's checkbox picks or drops all of its parts. */
  const toggleStack = (stack: SongStack): void => {
    setSelected((sel) => {
      const next = new Set(sel)
      const all = stack.items.every((s) => sel.has(s.id))
      for (const s of stack.items) {
        if (all) next.delete(s.id)
        else next.add(s.id)
      }
      return next
    })
  }
  const stackState = (stack: SongStack): StackSelect => {
    const n = stack.items.filter((s) => selected.has(s.id)).length
    return n === 0 ? 'none' : n === stack.items.length ? 'all' : 'some'
  }

  const setFilters = (patch: Partial<SongFilters>): void => setPrefs({ filters: { ...filters, ...patch } })
  const nFilters = filterCount(filters)
  const hasAny = songs.some((s) => (trashed ? s.trashedAt : !s.trashedAt))

  const list = (
    <div ref={scroller} className={cn('relative min-h-0 flex-1 overflow-y-auto pb-6', inset)}>
      {!hasAny ? (
        (empty ?? <EmptyState icon={<List />} title="No songs yet" body="Songs you make or upload show up here." />)
      ) : !visible.length ? (
        <EmptyState
          icon={<SlidersHorizontal />}
          title="Nothing matches"
          body={query ? `No songs match “${query}”.` : 'No songs match these filters.'}
          action={
            <Button
              size="sm"
              onClick={() => {
                setQuery('')
                setPrefs({ filters: NO_FILTERS })
              }}
            >
              Clear search & filters
            </Button>
          }
        />
      ) : (
        <motion.div key={`${current}-${view}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.26, ease }}>
          {openStack && <StemStackHeader stack={openStack} trashed={trashed} onBack={() => setOpen(null)} />}
          {groups.map((g) => (
            <section key={g.key} className="mb-2">
              {g.label && (
                <h3 className="label-caps sticky top-0 z-[1] -mx-1 bg-gradient-to-b from-[var(--panel-solid)] from-60% to-transparent px-1 pt-3.5 pb-2 [html[data-bg=media]_&]:from-[color-mix(in_oklab,var(--panel-solid)_80%,transparent)]">
                  {g.label}
                </h3>
              )}
              {view === 'grid' ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-2 max-md:grid-cols-2">
                  {g.items.map((t) =>
                    t.stack ? (
                      <StemStackCard key={t.key} stack={t.stack} state={stackState(t.stack)} selecting={selecting} onSelect={() => toggleStack(t.stack)} onOpen={() => setOpen(t.stack.key)} trashed={trashed} workspaceId={workspaceId} />
                    ) : (
                      <SongCard key={t.key} song={t.song} onPlay={() => playFrom(ids, t.song.id)} selecting={selecting} selected={selected.has(t.song.id)} onSelect={(e) => toggle(t.song.id, e)} trashed={trashed} />
                    )
                  )}
                </div>
              ) : (
                <div className="flex flex-col">
                  <AnimatePresence initial={false}>
                    {g.items.map((t) => (
                      <motion.div
                        key={t.key}
                        layout="position"
                        initial={{ opacity: 0, y: -8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{
                          opacity: 0,
                          x: -16,
                          transition: { duration: 0.18 }
                        }}
                        transition={spring}
                      >
                        {t.stack ? (
                          <StemStackRow stack={t.stack} state={stackState(t.stack)} selecting={selecting} onSelect={() => toggleStack(t.stack)} onOpen={() => setOpen(t.stack.key)} trashed={trashed} workspaceId={workspaceId} />
                        ) : (
                          <SongRow song={t.song} onPlay={() => playFrom(ids, t.song.id)} selecting={selecting} selected={selected.has(t.song.id)} onSelect={(e) => toggle(t.song.id, e)} trashed={trashed} meta={meta?.(t.song)} />
                        )}
                      </motion.div>
                    ))}
                  </AnimatePresence>
                </div>
              )}
            </section>
          ))}
          {pages > 1 && !openStack && (
            <div className="flex justify-center pt-3">
              <Pager page={current} pages={pages} onPage={setPage} />
            </div>
          )}
        </motion.div>
      )}
    </div>
  )

  return (
    <div
      className={cn('@container relative flex h-full min-h-0 flex-col', className)}
      // A song dragged out of this list (to the DAW) must not land back in it as a new upload.
      onDragEnterCapture={(e) => isSongDrag(e) && e.stopPropagation()}
      onDragOverCapture={(e) => isSongDrag(e) && e.stopPropagation()}
      onDragLeaveCapture={(e) => isSongDrag(e) && e.stopPropagation()}
      onDropCapture={(e) => isSongDrag(e) && e.stopPropagation()}
    >
      <div className={cn('flex shrink-0 flex-col gap-3 pt-4 pb-2', inset)}>
        {(title || titleRight) && (
          <div className="flex min-h-8 items-center justify-between gap-3">
            <div className="min-w-0 flex-1">{title}</div>
            {titleRight}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 max-md:flex-nowrap max-md:overflow-x-auto max-md:pb-1 max-md:[scrollbar-width:none]">
          <SearchField value={query} onChange={setQuery} placeholder="Search" className="min-w-[160px] flex-1 max-md:min-w-[150px] [&_input]:h-8.5 [&_input]:rounded-full" />
          <FiltersButton filters={filters} count={nFilters} onChange={setFilters} onReset={() => setPrefs({ filters: NO_FILTERS })} />
          {!lockedSort && (
            <Menu
              align="end"
              trigger={
                <Pill icon={<ArrowDownWideNarrow />}>
                  {SORTS.find((s) => s.value === sort)?.label ?? 'Newest'}
                  <ChevronDown className="-mr-1 text-fg-3" />
                </Pill>
              }
            >
              {SORTS.map((s) => (
                <MenuItem key={s.value} onSelect={() => setPrefs({ sort: s.value })} right={sort === s.value ? <Check className="size-3.5 text-accent" /> : undefined}>
                  {s.label}
                </MenuItem>
              ))}
            </Menu>
          )}
          <Menu
            align="end"
            trigger={
              <Pill icon={view === 'grid' ? <LayoutGrid /> : <List />}>
                <span className="hidden @min-[640px]:inline">{view === 'grid' ? 'Grid' : 'List'}</span>
                <ChevronDown className="-mr-1 text-fg-3" />
              </Pill>
            }
          >
            <MenuItem icon={<List />} onSelect={() => setPrefs({ view: 'list' })} right={view === 'list' ? <Check className="size-3.5 text-accent" /> : undefined}>
              List
            </MenuItem>
            <MenuItem icon={<LayoutGrid />} onSelect={() => setPrefs({ view: 'grid' })} right={view === 'grid' ? <Check className="size-3.5 text-accent" /> : undefined}>
              Grid
            </MenuItem>
          </Menu>
          {!trashed && (
            <>
              <Pill active={filters.liked} className="hidden @min-[940px]:inline-flex" onClick={() => setFilters({ liked: !filters.liked })}>
                Liked
              </Pill>
              <Pill active={filters.public} className="hidden @min-[940px]:inline-flex" onClick={() => setFilters({ public: !filters.public })}>
                Public
              </Pill>
              <Pill active={filters.uploads} className="hidden @min-[940px]:inline-flex" onClick={() => setFilters({ uploads: !filters.uploads })}>
                Uploads
              </Pill>
            </>
          )}
          <Tooltip content={selecting ? 'Done selecting (Esc)' : 'Select songs'}>
            <Pill aria-label="Select" active={selecting} onClick={() => (selecting ? endSelect() : setSelectMode(true))} className="px-2.5">
              {selecting ? <X /> : <ListChecks />}
            </Pill>
          </Tooltip>
          {pages > 1 && !openStack && <Pager page={current} pages={pages} onPage={setPage} />}
        </div>
      </div>

      {dropInto ? (
        <DropZone kinds={['audio']} className="flex min-h-0 flex-1 flex-col rounded-2xl" onAssets={(assets) => void songsFromAssets(assets, dropInto.workspaceId)}>
          {list}
        </DropZone>
      ) : (
        list
      )}

      <BulkBar
        open={selecting}
        compact={compact}
        count={selected.size}
        pageCount={pageSongs.length}
        total={visible.length}
        trashed={trashed}
        workspaceId={workspaceId}
        ids={[...selected]}
        onSelectPage={() => setSelected(new Set(pageSongs.map((s) => s.id)))}
        onSelectAll={() => setSelected(new Set(visible.map((s) => s.id)))}
        onNone={() => setSelected(new Set())}
        onClose={endSelect}
      />
    </div>
  )
}

export function Pager({ page, pages, onPage }: { page: number; pages: number; onPage: (p: number) => void }): React.JSX.Element {
  const [text, setText] = useState(String(page + 1))
  useEffect(() => setText(String(page + 1)), [page])
  const go = (p: number): void => onPage(Math.max(0, Math.min(pages - 1, p)))
  return (
    <div className="flex shrink-0 items-center gap-1">
      <IconButton label="Previous page" variant="secondary" className="rounded-full" disabled={page === 0} onClick={() => go(page - 1)}>
        <ChevronLeft className="size-4" />
      </IconButton>
      <Tooltip content={`Page ${page + 1} of ${pages}`}>
        <input
          value={text}
          inputMode="numeric"
          onChange={(e) => setText(e.target.value.replace(/\D/g, ''))}
          onBlur={() => (text ? go(Number(text) - 1) : setText(String(page + 1)))}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          className="milled-field h-8.5 w-11 rounded-full text-center text-[12.5px] font-medium tabular-nums outline-none"
        />
      </Tooltip>
      <IconButton label="Next page" variant="secondary" className="rounded-full" disabled={page >= pages - 1} onClick={() => go(page + 1)}>
        <ChevronRight className="size-4" />
      </IconButton>
    </div>
  )
}

function FiltersButton({ filters, count, onChange, onReset }: { filters: SongFilters; count: number; onChange: (p: Partial<SongFilters>) => void; onReset: () => void }): React.JSX.Element {
  const chip = 'h-7.5 rounded-full px-3'
  const toggleType = (t: SongFilters['types'][number]): void =>
    onChange({
      types: filters.types.includes(t) ? filters.types.filter((x) => x !== t) : [...filters.types, t]
    })
  return (
    <Popover
      align="end"
      className="w-[320px] p-0"
      trigger={
        <Pill active={count > 0} icon={<SlidersHorizontal />}>
          Filters
          <AnimatePresence initial={false}>
            {count > 0 && (
              <motion.span
                key={count}
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.6, opacity: 0 }}
                transition={springSnappy}
                className="grid h-4.5 min-w-4.5 place-items-center rounded-full bg-accent px-1 text-[10.5px] font-bold text-accent-fg tabular-nums"
              >
                {count}
              </motion.span>
            )}
          </AnimatePresence>
          <ChevronDown className="-mr-1 text-fg-3" />
        </Pill>
      }
    >
      <div className="flex max-h-[70vh] flex-col overflow-y-auto">
        <div className="flex flex-col gap-2.5 p-4 pb-3">
          <div className="label-caps">Type</div>
          <div className="flex flex-wrap gap-1.5">
            {SONG_TYPES.map((t) => (
              <Chip key={t.value} active={filters.types.includes(t.value)} className={chip} onClick={() => toggleType(t.value)}>
                {t.label}
              </Chip>
            ))}
          </div>
        </div>
        <div className="mx-4 h-px bg-line" />
        <div className="flex flex-col gap-1 px-4 py-3">
          {(
            [
              ['liked', 'Liked'],
              ['public', 'Public'],
              ['uploads', 'Uploads only'],
              ['hideDisliked', 'Hide disliked'],
              ['instrumental', 'Instrumental']
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="flex h-8.5 cursor-default items-center justify-between gap-3 text-[12.5px] text-fg">
              {label}
              <Switch size="sm" checked={filters[k]} onChange={(v) => onChange({ [k]: v })} />
            </label>
          ))}
        </div>
        <div className="mx-4 h-px bg-line" />
        <div className="flex flex-col gap-2.5 p-4 pt-3">
          <div className="label-caps">Model</div>
          <div className="flex flex-wrap gap-1.5">
            <Chip active={filters.model === 'any'} className={chip} onClick={() => onChange({ model: 'any' })}>
              Any
            </Chip>
            {MUSIC_MODELS.map((m) => (
              <Chip key={m.id} active={filters.model === m.id} className={chip} onClick={() => onChange({ model: m.id })}>
                {m.label}
              </Chip>
            ))}
          </div>
        </div>
        <div className="flex items-center justify-between border-t border-line px-4 py-2.5">
          <span className="text-[11.5px] text-fg-3">{count ? `${count} active` : 'Showing everything'}</span>
          <Button size="sm" variant="ghost" disabled={!count} onClick={onReset}>
            Reset
          </Button>
        </div>
      </div>
    </Popover>
  )
}

function BulkBar({
  open,
  compact,
  count,
  pageCount,
  total,
  trashed,
  workspaceId,
  ids,
  onSelectPage,
  onSelectAll,
  onNone,
  onClose
}: {
  open: boolean
  compact: boolean
  count: number
  pageCount: number
  total: number
  trashed?: boolean
  workspaceId?: ID
  ids: ID[]
  onSelectPage: () => void
  onSelectAll: () => void
  onNone: () => void
  onClose: () => void
}): React.JSX.Element {
  const none = count === 0
  const all = count >= total
  const done = (fn: () => void) => () => {
    fn()
    onClose()
  }
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ y: 30, opacity: 0, x: '-50%' }}
          animate={{ y: 0, opacity: 1, x: '-50%' }}
          exit={{ y: 30, opacity: 0, x: '-50%' }}
          transition={spring}
          className={cn(
            'glass-strong absolute bottom-4 left-1/2 z-20 flex max-w-[calc(100%-24px)] items-center gap-1.5 rounded-2xl p-1.5 pl-3.5 shadow-[var(--shadow-pop)]',
            compact && 'bottom-3 flex-wrap justify-center'
          )}
        >
          <span className="text-[12.5px] font-medium whitespace-nowrap tabular-nums">{none ? <span className="text-fg-2">Select songs</span> : `${count} selected`}</span>
          <button
            onClick={all ? onNone : count >= pageCount && total > pageCount ? onSelectAll : onSelectPage}
            className="clay-ghost h-7.5 shrink-0 rounded-lg px-2 text-[12px] font-semibold whitespace-nowrap text-accent"
          >
            {all ? 'Select none' : count >= pageCount && total > pageCount ? `Select all ${total}` : `Select ${pageCount}`}
          </button>
          <span className="mx-0.5 h-5 w-px bg-line" />
          {trashed ? (
            <>
              <Button size="sm" disabled={none} icon={<Undo2 className="size-3.5" />} onClick={done(() => void restoreSongs(ids))}>
                Restore
              </Button>
              <Button size="sm" variant="danger" disabled={none} icon={<Trash2 className="size-3.5" />} onClick={done(() => openLibraryDialog({ kind: 'delete-forever', songIds: ids }))}>
                Delete forever
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" disabled={none} icon={<Play className="size-3.5" />} onClick={done(() => usePlayer.getState().play(ids, 0))}>
                Play
              </Button>
              <Button size="sm" disabled={none} icon={<ListEnd className="size-3.5" />} onClick={done(() => usePlayer.getState().enqueue(ids, 'end'))} className="max-lg:hidden">
                Queue
              </Button>
              <Menu
                side="top"
                trigger={
                  <Button size="sm" disabled={none} icon={<FolderInput className="size-3.5" />}>
                    Move
                  </Button>
                }
              >
                <WorkspaceItems songIds={ids} current={workspaceId} />
              </Menu>
              <Menu
                side="top"
                trigger={
                  <Button size="sm" disabled={none} icon={<ListPlus className="size-3.5" />}>
                    <span className="max-md:hidden">Add to playlist</span>
                    <span className="md:hidden">Playlist</span>
                  </Button>
                }
              >
                <PlaylistItems songIds={ids} />
              </Menu>
              <Button size="sm" variant="danger" disabled={none} icon={<Trash2 className="size-3.5" />} onClick={done(() => void trashSongs(ids))}>
                Trash
              </Button>
            </>
          )}
          <IconButton label="Done selecting (Esc)" size="sm" onClick={onClose}>
            <ListX className="size-4" />
          </IconButton>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
