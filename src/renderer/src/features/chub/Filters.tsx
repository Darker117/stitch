// The Chub filter bar: search text, kind, sort, scope (everyone / mine / favourites when signed in) and a
// Filters popover (tags to include / exclude with suggestions, tokens, lorebook, greetings, gallery, how
// recent) with an active count, the active filters as chips and one-click Clear.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowDownWideNarrow, ArrowUpNarrowWide, CalendarClock, Coins, Plus, SlidersHorizontal, Tags, X } from 'lucide-react'
import type { ChubItem, ChubKind } from '@shared/chub'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, SwitchRow } from '@/components/ui/controls'
import { Input, SearchField } from '@/components/ui/input'
import { Popover, Select } from '@/components/ui/overlay'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { chubCall, fmtCount, KIND_LABEL, useChub } from './api'
import { KindIcon } from './parts'
import { activeFilterCount, clearFilters, COMMON_TAGS, DAYS, SORTS, tagsFrom, useDebounced, withoutTag, withTag, type ChubFilters } from './search'
import { isNsfwTag, TagChip } from './tags'
import { AllTagsDialog } from './AllTags'

const MIN_TOKENS = [0, 500, 1000, 2000, 4000]
const MAX_TOKENS = [0, 2000, 4000, 8000, 16000]

function TagPicker({ f, set, items, onAllTags }: { f: ChubFilters; set: (f: ChubFilters) => void; items: ChubItem[]; onAllTags?: () => void }): React.JSX.Element {
  const nsfw = useChub((s) => !!s.status?.nsfw)
  const [text, setText] = useState('')
  const seen = useMemo(() => tagsFrom(items, nsfw), [items, nsfw])
  const q = text.trim().toLowerCase()
  // Chub's own popular tags (narrowed by what's typed); the built-in list only if Chub can't say.
  const dq = useDebounced(q, 250)
  const [popular, setPopular] = useState<{ tag: string; n?: number; nsfw?: boolean }[] | null>(null)
  useEffect(() => {
    let live = true
    chubCall('chub:tags', { kind: f.kind, query: dq || undefined, limit: 40 })
      .then((list) => live && setPopular(list.map((t) => ({ tag: t.name, n: t.count, nsfw: t.nsfw }))))
      .catch(() => live && setPopular(null))
    return () => {
      live = false
    }
  }, [f.kind, dq])
  const suggestions = useMemo(() => {
    const active = new Set([...f.tags, ...f.excludeTags].map((t) => t.toLowerCase()))
    const pool: { tag: string; n?: number; nsfw?: boolean }[] = [...seen]
    const have = new Set(seen.map((s) => s.tag.toLowerCase()))
    for (const t of popular ?? COMMON_TAGS.map((tag) => ({ tag }))) {
      const k = t.tag.toLowerCase()
      if (have.has(k)) continue
      have.add(k)
      pool.push(t)
    }
    return pool.filter((t) => !active.has(t.tag.toLowerCase()) && (nsfw || (!t.nsfw && !isNsfwTag(t.tag))) && (!q || t.tag.toLowerCase().includes(q))).slice(0, q ? 16 : 22)
  }, [seen, popular, f.tags, f.excludeTags, q, nsfw])
  const add = (mode: 'include' | 'exclude'): void => {
    const t = text.trim().replace(/^[#-]/, '')
    if (!t) return
    set(withTag(f, t, text.trim().startsWith('-') ? 'exclude' : mode))
    setText('')
  }
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1.5">
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add(e.altKey || e.shiftKey ? 'exclude' : 'include')
            }
          }}
          placeholder="Type a tag… (-tag to leave it out)"
          className="h-8 min-w-0 flex-1 text-[12.5px]"
        />
        <Button size="sm" variant="secondary" disabled={!text.trim()} onClick={() => add('include')}>
          Include
        </Button>
        <Button size="sm" variant="ghost" disabled={!text.trim()} onClick={() => add('exclude')}>
          Exclude
        </Button>
      </div>
      {(f.tags.length > 0 || f.excludeTags.length > 0) && (
        <div className="flex flex-wrap gap-1">
          {f.tags.map((t) => (
            <TagChip key={`i-${t}`} tag={t} state="include" onRemove={(x) => set(withoutTag(f, x))} />
          ))}
          {f.excludeTags.map((t) => (
            <TagChip key={`e-${t}`} tag={t} state="exclude" onRemove={(x) => set(withoutTag(f, x))} />
          ))}
        </div>
      )}
      <div>
        <div className="mb-1.5 flex items-start justify-between gap-2">
          <div className="text-[10.5px] font-medium text-fg-3">{q ? 'Matching tags on Chub' : seen.length ? 'In these results, then popular on Chub' : 'Popular on Chub'} · click to include, Alt-click or right-click to leave out</div>
          {onAllTags && (
            <Button size="xs" variant="ghost" icon={<Tags className="size-3" />} onClick={onAllTags} className="shrink-0">
              All tags
            </Button>
          )}
        </div>
        <div className="flex max-h-[132px] flex-wrap gap-1 overflow-y-auto">
          {suggestions.map((s) => (
            <TagChip key={s.tag} tag={s.tag} size="xs" count={s.n} onInclude={(t) => set(withTag(f, t, 'include'))} onExclude={(t) => set(withTag(f, t, 'exclude'))} />
          ))}
          {!suggestions.length && <span className="text-[11.5px] text-fg-3">No matching tags — press Enter to add “{text.trim()}”.</span>}
        </div>
      </div>
    </div>
  )
}

function FilterPanel({ f, set, items, onAllTags }: { f: ChubFilters; set: (f: ChubFilters) => void; items: ChubItem[]; onAllTags?: () => void }): React.JSX.Element {
  const nsfw = useChub((s) => !!s.status?.nsfw)
  const n = activeFilterCount(f)
  const char = f.kind === 'character'
  return (
    <div className="flex max-h-[min(620px,calc(var(--radix-popover-content-available-height,72vh)-8px))] w-[380px] max-w-full flex-col gap-4 overflow-y-auto p-3">
      <div className="flex items-center justify-between">
        <div className="text-[13px] font-semibold">Filters</div>
        <Button size="xs" variant="ghost" disabled={!n} onClick={() => set(clearFilters(f))}>
          Clear all
        </Button>
      </div>
      <div className="flex flex-col gap-2">
        <div className="label-caps">Tags</div>
        <TagPicker f={f} set={set} items={items} onAllTags={onAllTags} />
        {f.tags.length > 1 && (
          <Segmented
            size="sm"
            value={f.anyTags ? 'any' : 'all'}
            onChange={(v) => set({ ...f, anyTags: v === 'any' || undefined })}
            items={[
              { value: 'all', label: 'Match all tags' },
              { value: 'any', label: 'Match any tag' }
            ]}
            className="flex [&>button]:flex-1 [&>button]:justify-center"
          />
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1.5">
          <div className="label-caps flex items-center gap-1.5">
            <Coins className="size-3" /> At least
          </div>
          <Select size="sm" value={String(f.minTokens ?? 0)} onChange={(v) => set({ ...f, minTokens: Number(v) || undefined })} options={MIN_TOKENS.map((t) => ({ value: String(t), label: t ? `${fmtCount(t)} tokens` : 'Any size' }))} />
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="label-caps">At most</div>
          <Select size="sm" value={String(f.maxTokens ?? 0)} onChange={(v) => set({ ...f, maxTokens: Number(v) || undefined })} options={MAX_TOKENS.map((t) => ({ value: String(t), label: t ? `${fmtCount(t)} tokens` : 'No limit' }))} />
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="label-caps flex items-center gap-1.5">
          <CalendarClock className="size-3" /> Updated
        </div>
        <Segmented
          size="sm"
          value={String(f.maxDaysAgo ?? 0)}
          onChange={(v) => set({ ...f, maxDaysAgo: Number(v) || undefined })}
          items={[{ value: '0', label: 'Any time' }, ...DAYS.map((d) => ({ value: String(d.value), label: d.short }))]}
          className="flex [&>button]:flex-1 [&>button]:justify-center [&>button]:px-1.5"
        />
      </div>
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-white/[0.02] p-3">
        {char && <SwitchRow label="Has a lorebook" help="Its own character book or linked lorebooks" checked={!!f.hasLorebook} onChange={(v) => set({ ...f, hasLorebook: v || undefined })} />}
        {char && <SwitchRow label="Several greetings" help="Alternate first messages to start from" checked={!!f.hasGreetings} onChange={(v) => set({ ...f, hasGreetings: v || undefined })} />}
        {char && <SwitchRow label="Example dialogue" help="Shows the model how they talk" checked={!!f.hasExamples} onChange={(v) => set({ ...f, hasExamples: v || undefined })} />}
        {char && <SwitchRow label="Own system prompt" checked={!!f.hasSystemPrompt} onChange={(v) => set({ ...f, hasSystemPrompt: v || undefined })} />}
        <SwitchRow label="Has a gallery" checked={!!f.hasGallery} onChange={(v) => set({ ...f, hasGallery: v || undefined })} />
        {nsfw && <SwitchRow label="Include NSFL" help="Gore and extreme content — on with NSFW shown so nothing on Chub is left out. Blocked NSFW always blocks it." checked={f.nsfl !== false} onChange={(v) => set({ ...f, nsfl: v ? undefined : false })} />}
      </div>
    </div>
  )
}

/** The filters that are on, as removable chips. */
function ActiveChips({ f, set }: { f: ChubFilters; set: (f: ChubFilters) => void }): React.JSX.Element | null {
  const chips: { key: string; label: string; clear: () => void }[] = []
  if (f.scope === 'mine') chips.push({ key: 'scope', label: 'My items', clear: () => set({ ...f, scope: 'all' }) })
  if (f.scope === 'favorites') chips.push({ key: 'scope', label: 'My favourites', clear: () => set({ ...f, scope: 'all' }) })
  if (f.minTokens) chips.push({ key: 'min', label: `≥ ${fmtCount(f.minTokens)} tokens`, clear: () => set({ ...f, minTokens: undefined }) })
  if (f.maxTokens) chips.push({ key: 'max', label: `≤ ${fmtCount(f.maxTokens)} tokens`, clear: () => set({ ...f, maxTokens: undefined }) })
  if (f.hasLorebook) chips.push({ key: 'lore', label: 'Has a lorebook', clear: () => set({ ...f, hasLorebook: undefined }) })
  if (f.hasGreetings) chips.push({ key: 'greet', label: 'Several greetings', clear: () => set({ ...f, hasGreetings: undefined }) })
  if (f.hasGallery) chips.push({ key: 'gal', label: 'Has a gallery', clear: () => set({ ...f, hasGallery: undefined }) })
  if (f.hasExamples) chips.push({ key: 'ex', label: 'Example dialogue', clear: () => set({ ...f, hasExamples: undefined }) })
  if (f.hasSystemPrompt) chips.push({ key: 'sys', label: 'Own system prompt', clear: () => set({ ...f, hasSystemPrompt: undefined }) })
  if (f.author) chips.push({ key: 'author', label: `By ${f.author}`, clear: () => set({ ...f, author: undefined }) })
  if (f.nsfl === false) chips.push({ key: 'nsfl', label: 'NSFL hidden', clear: () => set({ ...f, nsfl: undefined }) })
  if (f.maxDaysAgo) chips.push({ key: 'days', label: `Updated ${DAYS.find((d) => d.value === f.maxDaysAgo)?.label.toLowerCase() ?? `in ${f.maxDaysAgo} days`}`, clear: () => set({ ...f, maxDaysAgo: undefined }) })
  const n = activeFilterCount(f)
  return (
    <AnimatePresence initial={false}>
      {n > 0 && (
        <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <AnimatePresence initial={false} mode="popLayout">
              {f.tags.map((t) => (
                <motion.span key={`i-${t}`} layout initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={spring}>
                  <TagChip tag={t} state="include" onRemove={(x) => set(withoutTag(f, x))} />
                </motion.span>
              ))}
              {f.excludeTags.map((t) => (
                <motion.span key={`e-${t}`} layout initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={spring}>
                  <TagChip tag={t} state="exclude" onRemove={(x) => set(withoutTag(f, x))} />
                </motion.span>
              ))}
              {chips.map((c) => (
                <motion.span
                  key={c.key}
                  layout
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  transition={spring}
                  className="inline-flex h-6 items-center gap-1 rounded-full border border-line-strong bg-white/[0.05] pr-1 pl-2 text-[11.5px] font-medium text-fg-2 max-md:h-7"
                >
                  {c.label}
                  <button aria-label={`Remove ${c.label}`} onClick={c.clear} className="grid size-4 place-items-center rounded-full text-fg-3 hover:bg-white/10 hover:text-fg max-md:size-5">
                    <X className="size-2.5" />
                  </button>
                </motion.span>
              ))}
            </AnimatePresence>
            <button onClick={() => set(clearFilters(f))} className="ml-1 h-6 rounded-full px-2 text-[11.5px] font-semibold text-accent hover:brightness-125 max-md:h-7">
              Clear all
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function FilterBar({
  f,
  set,
  items,
  kinds,
  className,
  searchPlaceholder
}: {
  f: ChubFilters
  set: (f: ChubFilters) => void
  /** Loaded results (tag suggestions). */
  items: ChubItem[]
  /** Kinds offered (default: characters, lorebooks, presets, stages, + chats when signed in). */
  kinds?: ChubKind[]
  className?: string
  searchPlaceholder?: string
}): React.JSX.Element {
  const signedIn = useChub((s) => !!s.status?.signedIn)
  const compact = useCompact()
  const [open, setOpen] = useState(false)
  const [allTags, setAllTags] = useState(false)
  const offered = (kinds ?? (['character', 'lorebook', 'preset', 'stage', 'chat'] as ChubKind[])).filter((k) => k !== 'chat' || signedIn)
  const n = activeFilterCount(f)
  const setKind = (kind: ChubKind): void => {
    const char = kind === 'character'
    set({ ...f, kind, hasLorebook: char ? f.hasLorebook : undefined, hasGreetings: char ? f.hasGreetings : undefined, hasExamples: char ? f.hasExamples : undefined, hasSystemPrompt: char ? f.hasSystemPrompt : undefined, scope: kind === 'chat' ? 'all' : f.scope })
  }
  return (
    <div className={cn('flex flex-col gap-2.5', className)}>
      <div className="flex items-center gap-2 max-md:flex-wrap">
        <SearchField value={f.query} onChange={(query) => set({ ...f, query })} placeholder={searchPlaceholder ?? `Search ${KIND_LABEL[f.kind].many.toLowerCase()} on Chub`} className="min-w-0 flex-1 max-md:basis-full" />
        <div className="flex w-[200px] items-center gap-1 max-md:min-w-0 max-md:flex-1">
          <Select size="md" value={f.sort} onChange={(v) => set({ ...f, sort: v as ChubFilters['sort'] })} options={SORTS} className="min-w-0 flex-1" />
          <IconButton label={f.asc ? 'Lowest / oldest first' : 'Highest / newest first'} variant="secondary" active={!!f.asc} onClick={() => set({ ...f, asc: !f.asc || undefined })} className="max-md:size-9">
            {f.asc ? <ArrowUpNarrowWide className="size-3.5" /> : <ArrowDownWideNarrow className="size-3.5" />}
          </IconButton>
        </div>
        <Popover
          open={open}
          onOpenChange={setOpen}
          align="end"
          className="p-0"
          trigger={
            <Button variant={n ? 'outline' : 'secondary'} icon={<SlidersHorizontal className="size-3.5" />} className={cn('max-md:h-9', n > 0 && 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)]')}>
              Filters
              {n > 0 && (
                <motion.span key={n} initial={{ scale: 0.6 }} animate={{ scale: 1 }} transition={spring} className="grid h-4.5 min-w-4.5 place-items-center rounded-full bg-accent px-1 text-[10.5px] font-bold text-accent-fg tabular-nums">
                  {n}
                </motion.span>
              )}
            </Button>
          }
        >
          <FilterPanel
            f={f}
            set={set}
            items={items}
            onAllTags={() => {
              setOpen(false)
              setAllTags(true)
            }}
          />
        </Popover>
        <AllTagsDialog open={allTags} onClose={() => setAllTags(false)} f={f} set={set} />
      </div>
      {(offered.length > 1 || signedIn) && (
        <div className="flex items-center gap-2 max-md:-mx-4 max-md:overflow-x-auto max-md:px-4 max-md:[scrollbar-width:none]">
          {offered.length > 1 && (
            <Segmented
              size="sm"
              value={f.kind}
              onChange={setKind}
              items={offered.map((k) => ({ value: k, label: KIND_LABEL[k].many, icon: <KindIcon kind={k} /> }))}
              className="shrink-0"
            />
          )}
          {signedIn && f.kind !== 'chat' && (
            <Segmented
              size="sm"
              value={f.scope}
              onChange={(scope) => set({ ...f, scope })}
              items={[
                { value: 'all', label: 'Everyone' },
                { value: 'mine', label: 'Mine' },
                { value: 'favorites', label: 'Favourites' }
              ]}
              className="shrink-0"
            />
          )}
          <div className="flex-1" />
          {!compact && n === 0 && (
            <button onClick={() => setOpen(true)} className="flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-fg-3 hover:text-fg-2">
              <Plus className="size-3" /> Tags, size, lorebook…
            </button>
          )}
        </div>
      )}
      <ActiveChips f={f} set={set} />
    </div>
  )
}

