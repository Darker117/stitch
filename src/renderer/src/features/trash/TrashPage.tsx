// The Trash (`@shared/trash`, main `services/trash.ts`): everything deleted waits here — chats, stories, characters,
// library media, songs, projects, agents… — by tab, until it's restored, deleted for good or its time runs out
// (Keep for, `settings.trash.keepDays`). Model files never come here: they're deleted at once.
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, BookOpen, Box, Check, Clock, Film, Image as ImageIcon, Layers, MessagesSquare, Music, RotateCcw, ScanFace, Shapes, ShieldCheck, Trash2, X } from 'lucide-react'
import type { AssetUse } from '@shared/ipc'
import { TRASH_KEEP_CHOICES, TRASH_KEEP_DAYS, TRASH_TABS, expiresIn, sizeText, trashExpiry, type TrashEntry, type TrashTab } from '@shared/trash'
import type { ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { useOffline } from '@/lib/offline'
import { usePaged } from '@/lib/paged'
import { useCompact } from '@/lib/platform'
import { cn, timeAgo } from '@/lib/utils'
import { rise, spring } from '@/lib/motion'
import { MeshArt } from '@/components/art'
import { AssetLightbox, AssetThumb } from '@/components/media'
import { NeedsPc } from '@/components/offline'
import { Page, PageHeader } from '@/components/shell/page'
import { Button, IconButton } from '@/components/ui/button'
import { Checkbox, Tabs } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { EmptyState } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { useCollection, useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

type TabValue = TrashTab | 'all'
type Sort = 'new' | 'old' | 'name' | 'size'

const MEDIA: TabValue[] = ['pictures', 'videos', 'audio']

const TAB_ICON: Record<TrashTab, React.JSX.Element> = {
  chats: <MessagesSquare />,
  stories: <BookOpen />,
  characters: <ScanFace />,
  pictures: <ImageIcon />,
  videos: <Film />,
  audio: <AudioLines />,
  models3d: <Box />,
  music: <Music />,
  projects: <Layers />,
  other: <Shapes />
}

const SORTS: { value: Sort; label: string }[] = [
  { value: 'new', label: 'Deleted last first' },
  { value: 'old', label: 'Going soonest first' },
  { value: 'name', label: 'Name' },
  { value: 'size', label: 'Biggest first' }
]

function sorted(list: TrashEntry[], sort: Sort): TrashEntry[] {
  const out = [...list]
  if (sort === 'new') out.sort((a, b) => b.deletedAt - a.deletedAt)
  else if (sort === 'old') out.sort((a, b) => a.deletedAt - b.deletedAt)
  else if (sort === 'name') out.sort((a, b) => a.title.localeCompare(b.title))
  else out.sort((a, b) => b.bytes - a.bytes)
  return out
}

/** What still uses library media in the Trash (so "delete forever" can say it stays until nothing does). */
function useUses(entries: TrashEntry[]): Record<ID, AssetUse[]> {
  const ids = useMemo(() => entries.filter((e) => e.soft && e.items[0]?.col === 'assets').map((e) => e.items[0].id), [entries])
  const keyOf = ids.join(',')
  const [uses, setUses] = useState<Record<ID, AssetUse[]>>({})
  useEffect(() => {
    if (!ids.length) return setUses({})
    let live = true
    const t = setTimeout(() => {
      invoke('assets:usage', ids)
        .then((u) => live && setUses(u))
        .catch(() => {})
    }, 250)
    return () => {
      live = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyOf])
  return uses
}

function whenText(e: TrashEntry, keepDays: number): string {
  const goes = expiresIn(trashExpiry(e, keepDays))
  return `Deleted ${timeAgo(e.deletedAt)}${goes ? ` · goes ${goes}` : ''}`
}

/** A picture for an entry: the asset it holds / points at, else soft light with its kind's glyph. */
function EntryArt({ e, className }: { e: TrashEntry; className?: string }): React.JSX.Element {
  const asset = useDoc('assets', e.thumb)
  if (asset) return <AssetThumb asset={asset} className={className} hoverPlay={false} rounded="rounded-[10px]" />
  return <MeshArt seed={e.title || e.id} icon={TAB_ICON[e.tab]} className={cn('overflow-hidden rounded-[10px]', className)} glyphClassName="[&>svg]:size-5" />
}

export function TrashPage(): React.JSX.Element {
  const compact = useCompact()
  const offline = useOffline((s) => s.offline)
  const all = useCollection('trash')
  const [params, setParams] = useSearchParams()
  const tab = (TRASH_TABS.some((t) => t.value === params.get('tab')) ? params.get('tab') : 'all') as TabValue
  const setTab = (t: TabValue): void => {
    setParams(t === 'all' ? {} : { tab: t }, { replace: true })
    setSel(new Set())
  }
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<Sort>('new')
  const [sel, setSel] = useState<Set<ID>>(new Set())
  const [ask, setAsk] = useState<{ ids: ID[]; empty?: TabValue } | null>(null)
  const [busy, setBusy] = useState<'restore' | 'delete' | null>(null)
  const [lightbox, setLightbox] = useState<ID | null>(null)
  const keepDays = useSettings((s) => s.settings?.trash?.keepDays ?? TRASH_KEEP_DAYS)
  const setKeep = (d: number): void => void useSettings.getState().update({ trash: { keepDays: d } })

  const counts = useMemo(() => {
    const c: Partial<Record<TabValue, number>> = { all: all.length }
    for (const e of all) c[e.tab] = (c[e.tab] ?? 0) + 1
    return c
  }, [all])
  const tabs = TRASH_TABS.filter((t) => t.value === 'all' || counts[t.value]).map((t) => ({ value: t.value, label: t.label, count: counts[t.value] ?? 0 }))
  // A tab that emptied out falls back to All.
  useEffect(() => {
    if (tab !== 'all' && !counts[tab]) setParams({}, { replace: true })
  }, [tab, counts, setParams])

  const list = useMemo(() => {
    const words = q.trim().toLowerCase()
    const inTab = all.filter((e) => tab === 'all' || e.tab === tab)
    const found = words ? inTab.filter((e) => `${e.title} ${e.what} ${e.detail ?? ''} ${e.reason ?? ''}`.toLowerCase().includes(words)) : inTab
    return sorted(found, sort)
  }, [all, tab, q, sort])
  const media = MEDIA.includes(tab)
  const { shown, more } = usePaged(list.length, { first: media ? 120 : 60, page: media ? 120 : 60, reset: `${tab}|${q}|${sort}` })
  const view = list.slice(0, shown)
  const uses = useUses(view)
  const bytes = useMemo(() => list.reduce((n, e) => n + (e.bytes || 0), 0), [list])
  // Selection only keeps what's still listed.
  useEffect(() => {
    setSel((cur) => {
      const ids = new Set(list.map((e) => e.id))
      const next = new Set([...cur].filter((id) => ids.has(id)))
      return next.size === cur.size ? cur : next
    })
  }, [list])

  const toggle = (id: ID, on: boolean): void =>
    setSel((cur) => {
      const next = new Set(cur)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const restore = async (ids: ID[]): Promise<void> => {
    if (!ids.length) return
    setBusy('restore')
    try {
      const r = await invoke('trash:restore', ids)
      const n = ids.length
      toast.success(n === 1 ? `Restored “${all.find((e) => e.id === ids[0])?.title ?? 'it'}”` : `Restored ${n} items`, r.notes.length ? r.notes.slice(0, 3).join(' ') : r.skipped ? `${r.skipped} were already back.` : undefined)
      setSel(new Set())
    } catch (err) {
      toast.error('Couldn’t restore it', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const purge = async (): Promise<void> => {
    if (!ask) return
    setBusy('delete')
    try {
      const r = ask.empty ? await invoke('trash:empty', ask.empty === 'all' ? undefined : ask.empty) : await invoke('trash:delete', ask.ids)
      toast.success(r.deleted === 1 ? 'Deleted for good' : `Deleted ${r.deleted} items for good`, r.stillUsed ? `${r.stillUsed} still in use ${r.stillUsed === 1 ? 'stays' : 'stay'} where ${r.stillUsed === 1 ? 'it’s' : 'they’re'} used and go${r.stillUsed === 1 ? 'es' : ''} once nothing uses ${r.stillUsed === 1 ? 'it' : 'them'}.` : undefined)
      setSel(new Set())
      setAsk(null)
    } catch (err) {
      toast.error('Couldn’t delete it', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const asked = ask ? (ask.empty ? all.filter((e) => ask.empty === 'all' || e.tab === ask.empty) : all.filter((e) => ask.ids.includes(e.id))) : []
  const askedBytes = asked.reduce((n, e) => n + (e.bytes || 0), 0)
  const askedUsed = asked.filter((e) => e.soft && uses[e.items[0]?.id]).length
  const tabLabel = TRASH_TABS.find((t) => t.value === tab)?.label ?? 'All'

  return (
    <Page>
      <PageHeader
        icon={<Trash2 />}
        title="Trash"
        subtitle={`What you delete waits here${keepDays > 0 ? ` for ${keepDays} days` : ' until you empty it'} — restore it, or delete it for good. Model files skip the Trash: they’re deleted at once.`}
        actions={
          <>
            <Select
              size="sm"
              value={String(keepDays)}
              onChange={(v) => setKeep(Number(v))}
              triggerIcon={<Clock className="size-3.5" />}
              options={TRASH_KEEP_CHOICES.map((d) => ({ value: String(d), label: d > 0 ? `Keep ${d} days` : 'Keep until emptied' }))}
            />
            {list.length > 0 && (
              <>
                <Button size="sm" variant="secondary" icon={<RotateCcw className="size-3.5" />} loading={busy === 'restore' && !sel.size} onClick={() => void restore(list.map((e) => e.id))}>
                  {tab === 'all' && !q ? 'Restore all' : `Restore ${list.length}`}
                </Button>
                <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => setAsk(q ? { ids: list.map((e) => e.id) } : { ids: [], empty: tab })}>
                  {q ? `Delete ${list.length} for good` : tab === 'all' ? 'Empty Trash' : `Empty ${tabLabel}`}
                </Button>
              </>
            )}
          </>
        }
      />
      {offline ? (
        <div className="px-8 pt-10 max-md:px-4">
          <NeedsPc body="The Trash lives on your PC — restore or empty it once this phone is back with it." />
        </div>
      ) : all.length === 0 ? (
        <div className="px-8 pt-10 max-md:px-4">
          <EmptyState icon={<Trash2 />} title="The Trash is empty" body="Chats, stories, characters, pictures, songs and projects you delete wait here, so nothing is lost by a slip. Model files are deleted at once instead." />
        </div>
      ) : (
        <>
          <div className="sticky top-0 z-10 flex flex-wrap items-center gap-3 px-8 pb-3 max-md:px-4 [&]:backdrop-blur-[2px]">
            <Tabs value={tab} onChange={setTab} items={tabs} className="min-w-0 flex-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" />
            <div className="flex items-center gap-2 max-md:w-full">
              <SearchField value={q} onChange={setQ} placeholder="Search" className="w-52 max-md:min-w-0 max-md:flex-1" />
              <Select size="sm" value={sort} onChange={(v) => setSort(v as Sort)} options={SORTS} className="w-44 shrink-0 max-md:w-36" />
            </div>
          </div>
          <div className="flex items-center justify-between px-8 pb-3 text-[12px] text-fg-3 max-md:px-4">
            <span>
              {list.length} {list.length === 1 ? 'item' : 'items'}
              {bytes > 0 ? ` · about ${sizeText(bytes)}` : ''}
            </span>
            {list.length > 1 && (
              <button type="button" className="text-fg-3 hover:text-fg" onClick={() => setSel(sel.size === list.length ? new Set() : new Set(list.map((e) => e.id)))}>
                {sel.size === list.length ? 'Select none' : 'Select all'}
              </button>
            )}
          </div>

          {list.length === 0 ? (
            <div className="px-8 pt-6 max-md:px-4">
              <EmptyState icon={<Trash2 />} title="Nothing here matches" body="Try other words, or another tab." />
            </div>
          ) : media ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3 px-8 pb-28 max-md:grid-cols-3 max-md:gap-2 max-md:px-4">
              {view.map((e) => (
                <MediaTile key={e.id} e={e} keepDays={keepDays} used={uses[e.items[0]?.id]} selected={sel.has(e.id)} onSelect={(on) => toggle(e.id, on)} onOpen={() => setLightbox(e.items[0]?.id ?? null)} onRestore={() => void restore([e.id])} onDelete={() => setAsk({ ids: [e.id] })} compact={compact} />
              ))}
            </div>
          ) : (
            <div className="space-y-1.5 px-8 pb-28 max-md:px-4">
              {view.map((e) => (
                <Row key={e.id} e={e} keepDays={keepDays} used={uses[e.items[0]?.id]} selected={sel.has(e.id)} onSelect={(on) => toggle(e.id, on)} onOpen={e.soft && e.items[0]?.col === 'assets' ? () => setLightbox(e.items[0].id) : undefined} onRestore={() => void restore([e.id])} onDelete={() => setAsk({ ids: [e.id] })} />
              ))}
            </div>
          )}
          {shown < list.length && <div ref={more} className="h-8" />}
        </>
      )}

      {/* Selection bar */}
      <AnimatePresence>
        {sel.size > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            transition={spring}
            className="glass-strong fixed bottom-6 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-line py-1.5 pr-1.5 pl-4 shadow-[0_20px_50px_-20px_rgb(0_0_0/0.9)] max-md:bottom-24"
          >
            <span className="text-[12.5px] font-medium text-fg">{sel.size} selected</span>
            <Button size="sm" variant="secondary" className="rounded-full" icon={<RotateCcw className="size-3.5" />} loading={busy === 'restore'} onClick={() => void restore([...sel])}>
              Restore
            </Button>
            <Button size="sm" variant="danger" className="rounded-full" icon={<Trash2 className="size-3.5" />} onClick={() => setAsk({ ids: [...sel] })}>
              Delete for good
            </Button>
            <IconButton label="Clear selection" size="sm" variant="ghost" onClick={() => setSel(new Set())}>
              <X className="size-4" />
            </IconButton>
          </motion.div>
        )}
      </AnimatePresence>

      <Dialog
        open={!!ask}
        onOpenChange={(o) => !o && !busy && setAsk(null)}
        width={440}
        title={asked.length === 1 ? `Delete “${asked[0].title}” for good?` : ask?.empty ? (ask.empty === 'all' ? 'Empty the Trash?' : `Empty ${tabLabel}?`) : `Delete ${asked.length} items for good?`}
        footer={
          <>
            <Button variant="ghost" disabled={!!busy} onClick={() => setAsk(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy === 'delete'} icon={<Trash2 className="size-3.5" />} onClick={() => void purge()}>
              Delete for good
            </Button>
          </>
        }
      >
        <div className="space-y-3 px-5 py-4 text-[13px] leading-relaxed text-fg-2">
          <p>
            {asked.length === 1 ? 'It' : `${asked.length} items`} {asked.length === 1 ? 'is' : 'are'} deleted for good{askedBytes > 0 ? `, freeing about ${sizeText(askedBytes)}` : ''}. This can’t be undone.
          </p>
          {askedUsed > 0 && (
            <div className="flex items-start gap-2.5 rounded-xl border border-[color-mix(in_oklab,var(--accent)_30%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] p-3 text-[12px]">
              <ShieldCheck className="mt-px size-4 shrink-0 text-accent" />
              <span>
                {askedUsed === 1 ? '1 is' : `${askedUsed} are`} still used somewhere (an avatar, a sheet, a cover…): {askedUsed === 1 ? 'it keeps' : 'they keep'} working there and {askedUsed === 1 ? 'goes' : 'go'} once nothing uses {askedUsed === 1 ? 'it' : 'them'}.
              </span>
            </div>
          )}
        </div>
      </Dialog>

      <AssetLightbox
        assetId={lightbox}
        onClose={() => setLightbox(null)}
        actions={(a) => {
          const e = all.find((x) => x.soft && x.items[0]?.id === a.id)
          return e ? (
            <Button size="sm" variant="secondary" icon={<RotateCcw className="size-3.5" />} onClick={() => void restore([e.id]).then(() => setLightbox(null))}>
              Restore
            </Button>
          ) : null
        }}
      />
    </Page>
  )
}

interface ItemProps {
  e: TrashEntry
  keepDays: number
  used?: AssetUse[]
  selected: boolean
  onSelect: (on: boolean) => void
  onOpen?: () => void
  onRestore: () => void
  onDelete: () => void
}

function Row({ e, keepDays, used, selected, onSelect, onOpen, onRestore, onDelete }: ItemProps): React.JSX.Element {
  return (
    <motion.div
      variants={rise}
      initial="initial"
      animate="animate"
      className={cn(
        'group flex items-center gap-3 rounded-2xl border px-3 py-2.5 transition-colors',
        selected ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)]' : 'border-line bg-[var(--panel)] hover:bg-[var(--panel-strong)]'
      )}
    >
      <Checkbox checked={selected} onChange={onSelect} aria-label={`Select ${e.title}`} />
      <button type="button" onClick={onOpen} disabled={!onOpen} className="size-11 shrink-0 cursor-default enabled:cursor-pointer">
        <EntryArt e={e} className="size-11" />
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-fg">{e.title}</span>
          <span className="shrink-0 rounded-full border border-line px-2 py-px text-[10.5px] text-fg-3">{e.what}</span>
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-[11.5px] text-fg-3">
          {e.detail && <span className="truncate">{e.detail}</span>}
          {e.bytes > 0 && <span>{sizeText(e.bytes)}</span>}
          <span>{whenText(e, keepDays)}</span>
          {e.reason && <span className="text-fg-2">· {e.reason}</span>}
          {used?.length ? <span className="text-accent">· Still used: {used[0].label}</span> : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="secondary" icon={<RotateCcw className="size-3.5" />} onClick={onRestore} className="max-md:px-2.5">
          <span className="max-md:hidden">Restore</span>
        </Button>
        <IconButton label="Delete for good" size="sm" variant="ghost" className="hover:text-danger" onClick={onDelete}>
          <Trash2 className="size-4" />
        </IconButton>
      </div>
    </motion.div>
  )
}

function MediaTile({ e, keepDays, used, selected, onSelect, onOpen, onRestore, onDelete, compact }: ItemProps & { compact: boolean }): React.JSX.Element {
  const asset = useDoc('assets', e.items[0]?.id)
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="group relative">
      <div className={cn('relative aspect-square overflow-hidden rounded-xl ring-2 transition-shadow', selected ? 'ring-[var(--accent)]' : 'ring-transparent')}>
        {asset ? (
          <AssetThumb asset={asset} className="size-full" onClick={onOpen} hoverPlay />
        ) : (
          <MeshArt seed={e.id} icon={TAB_ICON[e.tab]} className="size-full" />
        )}
        <button
          type="button"
          aria-label={selected ? `Deselect ${e.title}` : `Select ${e.title}`}
          aria-pressed={selected}
          onClick={() => onSelect(!selected)}
          className={cn(
            'absolute top-1.5 left-1.5 grid size-6 place-items-center rounded-full border border-white/30 bg-black/45 text-white backdrop-blur-sm transition-opacity',
            selected ? 'border-transparent bg-[var(--accent)] opacity-100' : compact ? 'opacity-90' : 'opacity-0 group-hover:opacity-100'
          )}
        >
          {selected && <Check className="size-3.5" />}
        </button>
        <div className={cn('absolute right-1.5 bottom-1.5 flex gap-1 transition-opacity', compact ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}>
          <IconButton label="Restore" size="sm" variant="glass" className="bg-black/45" onClick={onRestore}>
            <RotateCcw className="size-3.5" />
          </IconButton>
          <IconButton label="Delete for good" size="sm" variant="glass" className="bg-black/45 hover:text-danger" onClick={onDelete}>
            <Trash2 className="size-3.5" />
          </IconButton>
        </div>
      </div>
      <div className="mt-1.5 min-w-0 px-0.5">
        <div className="truncate text-[12px] font-medium text-fg-2">{e.title}</div>
        <div className="truncate text-[11px] text-fg-3" title={[whenText(e, keepDays), ...(used?.length ? [`Still used: ${used.map((u) => u.label).join(', ')}`] : [])].join(' · ')}>
          {used?.length ? 'Still used · ' : ''}
          {(() => {
            const goes = expiresIn(trashExpiry(e, keepDays))
            return goes ? `Goes ${goes}` : `Deleted ${timeAgo(e.deletedAt)}`
          })()}
        </div>
      </div>
    </motion.div>
  )
}
