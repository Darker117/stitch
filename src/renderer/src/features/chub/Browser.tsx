// The Chub browser: filter bar + a grid of results that loads more as you scroll, with the details view.
// Used by the Chub page, the Characters page's Chub tab and the pickers (cast, story cards).
import { useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { RefreshCw, SearchX, WifiOff } from 'lucide-react'
import type { ChubItem, ChubKind } from '@shared/chub'
import { NeedsPc } from '@/components/offline'
import { Button } from '@/components/ui/button'
import { EmptyState, Spinner } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { stagger } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { isReachable, itemKey, KIND_LABEL } from './api'
import { ChubDetailsDialog, type DetailsContext } from './Details'
import { FilterBar } from './Filters'
import { ChubCard, ChubCardSkeleton, type TagHandlers } from './ItemCard'
import { useChubStatus } from './parts'
import { activeFilterCount, clearFilters, tagStateIn, useChubFilters, useChubSearch, withTag, type ChubFilters } from './search'

/** Infinite scroll: calls `onMore` when the sentinel comes near the viewport. */
function Sentinel({ onMore, active }: { onMore: () => void; active: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const cb = useRef(onMore)
  cb.current = onMore
  useEffect(() => {
    const el = ref.current
    if (!el || !active) return
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && cb.current(), { rootMargin: '600px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [active])
  return <div ref={ref} className="h-px" />
}

export function ChubBrowser({
  id,
  kind = 'character',
  kinds,
  ctx,
  className,
  grid = 'grid-cols-[repeat(auto-fill,minmax(196px,1fr))] max-md:grid-cols-2',
  seed,
  cardSize = 'md'
}: {
  /** Filter state key (kept for the session). */
  id: string
  kind?: ChubKind
  kinds?: ChubKind[]
  /** Opened for a story: details offer "Add to …" (see DetailsContext). */
  ctx?: DetailsContext
  className?: string
  grid?: string
  /** Applied once when it changes (e.g. `?tag=` from a link). */
  seed?: Partial<ChubFilters> & { tag?: string }
  cardSize?: 'sm' | 'md'
}): React.JSX.Element {
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const signedIn = !!status?.signedIn
  const [f, setF] = useChubFilters(id, { kind })
  const [open, setOpen] = useState<ChubItem | null>(null)

  // A link can seed a tag / kind / author.
  const seedKey = seed ? JSON.stringify(seed) : ''
  useEffect(() => {
    if (!seed) return
    const { tag, ...rest } = seed
    setF((cur) => {
      let next = { ...clearFilters(cur), ...rest }
      if (tag) next = withTag(next, tag, 'include')
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey])

  // Scopes that need an account fall back while signed out; kinds outside `kinds` fall back to the first.
  const eff: ChubFilters = useMemo(() => {
    let e = f
    if (kinds && !kinds.includes(e.kind)) e = { ...e, kind: kinds[0] }
    if (!signedIn && (e.scope !== 'all' || e.kind === 'chat')) e = { ...e, scope: 'all', kind: e.kind === 'chat' ? 'character' : e.kind }
    return e
  }, [f, kinds, signedIn])

  const enabled = !offline && !!status && isReachable(status)
  const res = useChubSearch(eff, enabled)
  const tags: TagHandlers = useMemo(
    () => ({
      onInclude: (t) => setF((cur) => withTag(cur, t, 'include')),
      onExclude: (t) => setF((cur) => withTag(cur, t, 'exclude')),
      stateOf: (t) => tagStateIn(eff, t),
      onAuthor: (a) => setF((cur) => ({ ...cur, author: a }))
    }),
    [eff, setF]
  )

  if (offline) return <NeedsPc className={className} title="Chub needs your PC" body="Browsing Chub goes through your PC — reconnect to search." />

  const n = activeFilterCount(eff)
  return (
    <div className={cn('flex flex-col gap-4', className)}>
      <FilterBar f={eff} set={(next) => setF(next)} items={res.items} kinds={kinds} />
      {!status ? (
        <div className={cn('grid gap-3.5', grid)}>
          {Array.from({ length: 8 }, (_, i) => (
            <ChubCardSkeleton key={i} size={cardSize} />
          ))}
        </div>
      ) : !enabled ? (
        <EmptyState icon={<WifiOff />} title="Browsing is off for now" body="Chub can’t be reached from here. Card files still import — use Import card file." className="py-12" />
      ) : res.initial ? (
        <div className={cn('grid gap-3.5', grid)}>
          {Array.from({ length: 8 }, (_, i) => (
            <ChubCardSkeleton key={i} size={cardSize} />
          ))}
        </div>
      ) : res.error && !res.items.length ? (
        <EmptyState icon={<WifiOff />} title="Chub didn’t answer" body={res.error} action={<Button size="sm" icon={<RefreshCw className="size-3.5" />} onClick={res.reload}>Try again</Button>} className="py-12" />
      ) : !res.items.length ? (
        <EmptyState
          icon={<SearchX />}
          title={`No ${KIND_LABEL[eff.kind].many.toLowerCase()} found`}
          body={n ? 'Nothing matches all of these filters.' : eff.scope === 'mine' ? 'You haven’t published any yet.' : eff.scope === 'favorites' ? 'Nothing in your favourites yet.' : 'Try other words or another sort.'}
          action={
            n ? (
              <Button size="sm" onClick={() => setF((cur) => clearFilters(cur))}>
                Clear filters
              </Button>
            ) : undefined
          }
          className="py-12"
        />
      ) : (
        <>
          <motion.div key={JSON.stringify([eff.kind, eff.query, eff.sort, eff.tags, eff.excludeTags, eff.scope])} variants={stagger(0.025, 0.02)} initial="initial" animate="animate" className={cn('grid gap-3.5 max-md:gap-2.5', grid)}>
            {res.items.map((it) => (
              <ChubCard key={itemKey(it)} item={it} size={cardSize} onOpen={() => setOpen(it)} tags={tags} />
            ))}
          </motion.div>
          {res.hasMore && (
            <div className="flex justify-center py-2">
              {res.loading ? (
                <Spinner className="text-fg-3" />
              ) : (
                <Button size="sm" variant="ghost" onClick={res.loadMore}>
                  Load more
                </Button>
              )}
            </div>
          )}
          <Sentinel onMore={res.loadMore} active={res.hasMore && !res.loading} />
          {res.error && <div className="text-center text-[12px] text-danger">{res.error}</div>}
        </>
      )}
      <ChubDetailsDialog item={open} onClose={() => setOpen(null)} tags={tags} ctx={ctx} />
    </div>
  )
}
