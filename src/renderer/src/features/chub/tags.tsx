// Coloured tag chips for Chub content: a stable colour per tag (hashed hue in OKLCH at a fixed lightness and
// chroma, so every tag reads on the dark glass), NSFW-type tags in their own warm red family. Click = include
// the tag in the search, Alt-click / right-click = exclude it. The same chip is used on cards, details and filters.
import type { CSSProperties, ReactNode } from 'react'
import { motion } from 'motion/react'
import { Flame, Minus, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'

const NSFW_TAG = /^(nsfw|nsfl|explicit|smut|lewd|hentai|porn|porno|erotic|erotica|sex|sexual|fetish|kink|kinky|bdsm|gore|guro|r-?18|18\+|adult|ntr|futa|futanari|vore|incest|noncon|non-con|dubcon|dub-con|rape|torture|snuff|breeding|femdom|maledom|footjob|lactation)$/i

export function isNsfwTag(tag: string): boolean {
  // Emoji and punctuation around the word ("🔥smut", "[NSFW]") don't hide it.
  return NSFW_TAG.test(tag.trim().replace(/^[^\p{L}\p{N}+]+|[^\p{L}\p{N}+]+$/gu, ''))
}

function hash(s: string): number {
  // FNV-1a
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** Hue for a tag: ordinary tags stay out of the reds (70–330°) so the NSFW family is unmistakable. */
export function tagHue(tag: string): number {
  const t = tag.trim().toLowerCase()
  if (isNsfwTag(t)) return 18 + (hash(t) % 20)
  return 70 + (hash(t) % 260)
}

export function tagStyle(tag: string): CSSProperties {
  const h = tagHue(tag)
  if (isNsfwTag(tag)) {
    return {
      color: `oklch(0.8 0.13 ${h})`,
      background: `oklch(0.62 0.18 ${h} / 0.16)`,
      borderColor: `oklch(0.7 0.17 ${h} / 0.42)`
    }
  }
  return {
    color: `oklch(0.84 0.085 ${h})`,
    background: `oklch(0.74 0.09 ${h} / 0.11)`,
    borderColor: `oklch(0.8 0.09 ${h} / 0.24)`
  }
}

export type TagState = 'include' | 'exclude' | undefined

/**
 * One tag. `onInclude` (click) and `onExclude` (Alt-click / right-click) make it a filter; `onRemove` shows an ×.
 * `state` marks it as an active include / exclude filter.
 */
export function TagChip({
  tag,
  state,
  onInclude,
  onExclude,
  onRemove,
  size = 'sm',
  className,
  count
}: {
  tag: string
  state?: TagState
  onInclude?: (tag: string) => void
  onExclude?: (tag: string) => void
  onRemove?: (tag: string) => void
  size?: 'xs' | 'sm'
  className?: string
  count?: number
}): React.JSX.Element {
  const nsfw = isNsfwTag(tag)
  const interactive = !!(onInclude || onExclude)
  const style = tagStyle(tag)
  const body: ReactNode = (
    <>
      {state === 'exclude' ? <Minus className="size-2.5 shrink-0" strokeWidth={3} /> : nsfw ? <Flame className="size-2.5 shrink-0" /> : null}
      <span className={cn('truncate', state === 'exclude' && 'line-through decoration-[1.5px]')}>{tag}</span>
      {count !== undefined && <span className="tabular-nums opacity-60">{count}</span>}
      {onRemove && (
        <span
          role="button"
          aria-label={`Remove ${tag}`}
          onClick={(e) => {
            e.stopPropagation()
            onRemove(tag)
          }}
          className="-mr-1 grid size-4 shrink-0 place-items-center rounded-full opacity-70 transition hover:bg-white/15 hover:opacity-100 max-md:size-5"
        >
          <X className="size-2.5" />
        </span>
      )}
    </>
  )
  const cls = cn(
    'inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border font-medium whitespace-nowrap transition-[filter,box-shadow,opacity] duration-200',
    size === 'xs' ? 'h-5 px-1.5 text-[10.5px]' : 'h-6 px-2 text-[11.5px] max-md:h-7',
    state === 'include' && 'shadow-[0_0_0_1.5px_currentColor]',
    state === 'exclude' && 'opacity-80',
    interactive && 'cursor-pointer hover:brightness-125',
    className
  )
  if (!interactive) {
    return (
      <span className={cls} style={style}>
        {body}
      </span>
    )
  }
  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.94 }}
      transition={spring}
      title={onExclude ? `${tag} — click to filter by it, Alt-click or right-click to leave it out` : `Filter by ${tag}`}
      className={cls}
      style={style}
      onClick={(e) => {
        e.stopPropagation()
        if (e.altKey && onExclude) onExclude(tag)
        else onInclude?.(tag)
      }}
      onContextMenu={(e) => {
        if (!onExclude) return
        e.preventDefault()
        e.stopPropagation()
        onExclude(tag)
      }}
    >
      {body}
    </motion.button>
  )
}

/** A row of tags, capped at `max` with a "+n". */
export function TagList({
  tags,
  max,
  size = 'sm',
  onInclude,
  onExclude,
  stateOf,
  className,
  wrap = true
}: {
  tags: string[]
  max?: number
  size?: 'xs' | 'sm'
  onInclude?: (tag: string) => void
  onExclude?: (tag: string) => void
  stateOf?: (tag: string) => TagState
  className?: string
  wrap?: boolean
}): React.JSX.Element | null {
  if (!tags.length) return null
  const shown = max ? tags.slice(0, max) : tags
  const more = tags.length - shown.length
  return (
    <div className={cn('flex min-w-0 gap-1', wrap ? 'flex-wrap' : 'overflow-hidden [mask-image:linear-gradient(to_right,black_82%,transparent)]', className)}>
      {shown.map((t) => (
        <TagChip key={t} tag={t} size={size} state={stateOf?.(t)} onInclude={onInclude} onExclude={onExclude} className={wrap ? undefined : 'shrink-0'} />
      ))}
      {more > 0 && <span className={cn('inline-flex shrink-0 items-center rounded-full px-1 text-fg-3', size === 'xs' ? 'h-5 text-[10.5px]' : 'h-6 text-[11px]')}>+{more}</span>}
    </div>
  )
}

/** Tags with NSFW ones first dropped when NSFW is hidden (they'd only tease what isn't shown). */
export function visibleTags(tags: string[], nsfw: boolean): string[] {
  return nsfw ? tags : tags.filter((t) => !isNsfwTag(t))
}
