// A Chub item as a card: picture, name, author, tagline, coloured tags and the numbers (stars, downloads,
// tokens). Used by the browser grid, recommendations and pickers.
import type { ReactNode } from 'react'
import { motion } from 'motion/react'
import { BookOpenText, Check, Download, Heart, Images, MessageSquareQuote, Star } from 'lucide-react'
import type { ChubItem } from '@shared/chub'
import { Skeleton } from '@/components/ui/misc'
import { cn } from '@/lib/utils'
import { rise, spring } from '@/lib/motion'
import { fmtCount, KIND_LABEL, useNsfw } from './api'
import { ChubImage, KindIcon, NsfwBadge } from './parts'
import { TagList, visibleTags, type TagState } from './tags'
import { plainBlurb } from './text'

export interface TagHandlers {
  onInclude?: (tag: string) => void
  onExclude?: (tag: string) => void
  stateOf?: (tag: string) => TagState
  /** Filter by this creator. */
  onAuthor?: (author: string) => void
}

export function Stats({ item, className }: { item: ChubItem; className?: string }): React.JSX.Element {
  return (
    <div className={cn('flex min-w-0 items-center gap-2.5 overflow-hidden text-[11px] whitespace-nowrap text-fg-3 tabular-nums [&_svg]:size-3 [&_svg]:shrink-0', className)}>
      {item.rating !== undefined ? (
        <span className="flex items-center gap-1" title="Rating">
          <Star className="fill-current text-[oklch(0.84_0.12_85)]" />
          {item.rating.toFixed(1)}
        </span>
      ) : item.stars !== undefined ? (
        <span className="flex items-center gap-1" title="Stars">
          <Star className="fill-current text-[oklch(0.84_0.12_85)]" />
          {fmtCount(item.stars)}
        </span>
      ) : null}
      {item.downloads !== undefined && (
        <span className="flex items-center gap-1" title="Downloads">
          <Download />
          {fmtCount(item.downloads)}
        </span>
      )}
      {item.favorites !== undefined && (
        <span className="flex items-center gap-1 max-[420px]:hidden" title="Favourites">
          <Heart />
          {fmtCount(item.favorites)}
        </span>
      )}
      {item.tokens !== undefined && item.tokens > 0 && (
        <span className="ml-auto shrink-0 pl-1" title="Tokens in the card">
          {fmtCount(item.tokens)} tk
        </span>
      )}
    </div>
  )
}

/** Little icons for what a character carries (lorebook, greetings, gallery). */
export function Extras({ item, className }: { item: ChubItem; className?: string }): React.JSX.Element | null {
  const bits: { icon: ReactNode; label: string }[] = []
  if (item.hasLorebook) bits.push({ icon: <BookOpenText />, label: 'Has a lorebook' })
  if ((item.greetings ?? 0) > 1) bits.push({ icon: <MessageSquareQuote />, label: `${item.greetings} greetings` })
  if (item.hasGallery) bits.push({ icon: <Images />, label: 'Gallery' })
  if (!bits.length) return null
  return (
    <div className={cn('flex items-center gap-1', className)}>
      {bits.map((b) => (
        <span key={b.label} title={b.label} className="grid size-5 place-items-center rounded-md bg-black/45 text-white/85 backdrop-blur-md [&>svg]:size-3">
          {b.icon}
        </span>
      ))}
    </div>
  )
}

export function ChubCard({
  item,
  onOpen,
  tags,
  actions,
  selected,
  className,
  size = 'md',
  imageClassName
}: {
  item: ChubItem
  onOpen: () => void
  tags?: TagHandlers
  /** Buttons under the card (recommendations: Play / Add to a story). */
  actions?: ReactNode
  /** Picker mode: a check in the corner. */
  selected?: boolean
  className?: string
  size?: 'sm' | 'md'
  /** Overrides the picture's aspect (e.g. squarer tiles in a row). */
  imageClassName?: string
}): React.JSX.Element {
  const nsfw = useNsfw()
  const shownTags = visibleTags(item.tags, nsfw)
  const blurb = plainBlurb(item.tagline) || plainBlurb(item.description)
  return (
    <motion.div
      variants={rise}
      layout="position"
      className={cn(
        'group relative flex min-w-0 flex-col overflow-hidden rounded-[18px] border bg-white/[0.03] transition-[border-color,box-shadow,transform] duration-300 hover:-translate-y-1 hover:shadow-[0_24px_50px_-24px_rgb(0_0_0/0.9)]',
        selected ? 'border-transparent' : 'border-line hover:border-line-strong',
        className
      )}
    >
      <button onClick={onOpen} className="block w-full text-left" aria-label={`Open ${item.name}`}>
        <ChubImage item={item} rounded="rounded-none" className={cn('w-full', size === 'sm' ? 'aspect-[4/4]' : 'aspect-[4/5] max-md:aspect-[4/4.4]', imageClassName)} imgClassName="group-hover:scale-[1.04]" />
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start gap-1.5 p-2.5">
          {item.kind !== 'character' && (
            <span className="flex h-5 items-center gap-1 rounded-md bg-black/45 px-1.5 text-[10.5px] font-semibold text-white/90 backdrop-blur-md">
              <KindIcon kind={item.kind} className="size-3" />
              {KIND_LABEL[item.kind].one}
            </span>
          )}
          {item.nsfw && <NsfwBadge />}
          <div className="flex-1" />
          <Extras item={item} />
        </div>
      </button>
      <div className={cn('flex flex-1 flex-col gap-1.5 p-3', size === 'sm' && 'p-2.5')}>
        <button onClick={onOpen} className="min-w-0 text-left">
          <div className={cn('truncate font-serif font-semibold', size === 'sm' ? 'text-[14px]' : 'text-[15.5px] max-md:text-[14.5px]')}>{item.name || 'Untitled'}</div>
          <div className="truncate text-[11px] text-fg-3">by {item.author || 'unknown'}</div>
        </button>
        {item.reason && (
          <span className="w-fit max-w-full truncate rounded-full bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-semibold text-accent">{item.reason}</span>
        )}
        {blurb && size === 'md' && <p className="line-clamp-2 min-h-[2.6em] text-[12px] leading-snug text-fg-2 max-md:text-[11.5px]">{blurb}</p>}
        {shownTags.length > 0 && <TagList tags={shownTags} max={size === 'sm' ? 2 : 3} size="xs" wrap={false} onInclude={tags?.onInclude} onExclude={tags?.onExclude} stateOf={tags?.stateOf} className="mt-0.5" />}
        <Stats item={item} className="mt-auto pt-1" />
        {actions && <div className="mt-1.5 flex items-center gap-1.5">{actions}</div>}
      </div>
      {selected !== undefined && (
        <>
          <motion.span
            initial={false}
            animate={{ scale: selected ? 1 : 0.4, opacity: selected ? 1 : 0 }}
            transition={spring}
            className="absolute top-2.5 right-2.5 grid size-6 place-items-center rounded-full bg-accent text-accent-fg"
          >
            <Check className="size-3.5" strokeWidth={3} />
          </motion.span>
          <motion.span
            initial={false}
            animate={{ opacity: selected ? 1 : 0 }}
            transition={spring}
            className="pointer-events-none absolute inset-0 rounded-[18px] ring-2 ring-[color-mix(in_oklab,var(--accent)_70%,transparent)]"
          />
        </>
      )}
    </motion.div>
  )
}

export function ChubCardSkeleton({ size = 'md', className }: { size?: 'sm' | 'md'; className?: string }): React.JSX.Element {
  return (
    <div className={cn('overflow-hidden rounded-[18px] border border-line bg-white/[0.02]', className)}>
      <Skeleton className={cn('w-full rounded-none', size === 'sm' ? 'aspect-square' : 'aspect-[4/5] max-md:aspect-[4/4.4]')} />
      <div className="flex flex-col gap-2 p-3">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-3 w-1/3" />
        {size === 'md' && <Skeleton className="h-8 w-full" />}
        <div className="flex gap-1">
          <Skeleton className="h-5 w-12 rounded-full" />
          <Skeleton className="h-5 w-16 rounded-full" />
        </div>
      </div>
    </div>
  )
}
