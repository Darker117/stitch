// A Chub item (or a card file) in full: the card's description, personality, scenario, greetings, example
// dialogue, system prompt, post-history instructions, creator notes, character book entries with their keys,
// linked lorebooks and gallery; presets' parameters; stages' links (Stitch can't run stages); chats' messages.
// With the actions that bring it into Stitch.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowLeft,
  BookOpenText,
  ChevronDown,
  Ellipsis,
  ExternalLink,
  FileText,
  Heart,
  HeartOff,
  Images,
  KeyRound,
  Layers,
  MessageSquareQuote,
  MessagesSquare,
  Play,
  ScrollText,
  SlidersHorizontal,
  Sparkles,
  Theater,
  UserPlus,
  UserRoundPlus,
  X
} from 'lucide-react'
import type { CharacterBook, CharacterBookEntry, ChubDetails, ChubItem } from '@shared/chub'
import { formatParam, PARAM_SPECS } from '@shared/llm-params'
import { Button, IconButton } from '@/components/ui/button'
import { Tabs } from '@/components/ui/controls'
import { EmptyState, Skeleton } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { errorText } from '@/lib/api'
import { cn, pluralize, timeAgo } from '@/lib/utils'
import { ease, rise, spring, stagger } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { chubCall, itemKey, KIND_LABEL, openOnChub, useChub, useNsfw } from './api'
import { AddToStoryDialog, addToStory, applyPreset, chatAsAdventure, defaultWhat, favorite, greetingsOf, NewStoryDialog, saveAsCharacter, srcOf, type ChubSrc, type StoryTarget } from './actions'
import { ChubCard, Extras, Stats, type TagHandlers } from './ItemCard'
import { ChubImage, KindIcon, NsfwBadge } from './parts'
import { TagList, visibleTags } from './tags'
import { Macros, plainBlurb, RichText } from './text'
import { NsfwVeil, useFlagNsfw } from '@/components/nsfw'
import { isNsfwTag } from './tags'

// ─── Loading details (cached for a while) ────────────────────────────────────

const cache = new Map<string, { at: number; d: ChubDetails }>()

export function useChubDetails(item: ChubItem | null, given?: ChubDetails | null): { details: ChubDetails | null; loading: boolean; error: string | null; retry: () => void } {
  const [state, setState] = useState<{ key: string; details: ChubDetails | null; error: string | null }>({ key: '', details: null, error: null })
  const [tick, setTick] = useState(0)
  const key = item ? itemKey(item) : ''
  useEffect(() => {
    if (!item || given) return
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < 10 * 60_000) {
      setState({ key, details: hit.d, error: null })
      return
    }
    let live = true
    setState({ key, details: null, error: null })
    chubCall('chub:details', item.kind, item.fullPath)
      .then((d) => {
        cache.set(key, { at: Date.now(), d })
        if (live) setState({ key, details: d, error: null })
      })
      .catch((err) => live && setState({ key, details: null, error: errorText(err) }))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick, !!given])
  if (given) return { details: given, loading: false, error: null, retry: () => {} }
  const mine = state.key === key
  return { details: mine ? state.details : null, loading: !!item && (!mine || (!state.details && !state.error)), error: mine ? state.error : null, retry: () => setTick((t) => t + 1) }
}

// ─── Pieces ──────────────────────────────────────────────────────────────────

function Block({ title, icon, children, hint, className }: { title: ReactNode; icon?: ReactNode; children: ReactNode; hint?: ReactNode; className?: string }): React.JSX.Element {
  return (
    <motion.section variants={rise} className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-center gap-2">
        {icon && <span className="text-fg-3 [&>svg]:size-3.5">{icon}</span>}
        <div className="label-caps">{title}</div>
        {hint && <div className="ml-auto text-[11px] text-fg-3">{hint}</div>}
      </div>
      {children}
    </motion.section>
  )
}

/** Long card text, collapsed past ~12 lines. */
function CardText({ text, serif, clamp = 12 }: { text: string; serif?: boolean; clamp?: number }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const long = text.length > 900 || text.split('\n').length > clamp
  return (
    <div className="rounded-xl border border-line bg-white/[0.025] px-3.5 py-3">
      <div className={cn('selectable text-[13px] leading-relaxed whitespace-pre-wrap text-fg-2 [overflow-wrap:anywhere]', serif && 'font-serif text-[13.5px]', long && !open && 'line-clamp-[12]')}>
        <Macros text={text.trim()} />
      </div>
      {long && (
        <button onClick={() => setOpen((o) => !o)} className="mt-1.5 flex items-center gap-1 text-[11.5px] font-semibold text-accent hover:brightness-125">
          {open ? 'Show less' : 'Show all'}
          <ChevronDown className={cn('size-3.5 transition-transform duration-300', open && 'rotate-180')} />
        </button>
      )}
    </div>
  )
}

function Keys({ keys, secondary }: { keys: string[]; secondary?: boolean }): React.JSX.Element | null {
  if (!keys.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1">
      {keys.map((k, i) => (
        <span key={`${k}-${i}`} className={cn('inline-flex h-5 items-center rounded-md px-1.5 font-mono text-[10.5px]', secondary ? 'bg-white/[0.04] text-fg-3' : 'bg-white/[0.08] text-fg-2')}>
          {k}
        </span>
      ))}
    </div>
  )
}

function Entry({ e }: { e: CharacterBookEntry }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const title = e.name || e.comment || e.keys[0] || 'Entry'
  return (
    <motion.div variants={rise} className={cn('rounded-xl border border-line bg-white/[0.025] p-3', !e.enabled && 'opacity-60')}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold">{title}</span>
            {e.constant && <span className="rounded-md bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-1.5 text-[10px] leading-5 font-semibold text-accent">Always on</span>}
            {!e.enabled && <span className="rounded-md bg-white/[0.07] px-1.5 text-[10px] leading-5 font-semibold text-fg-3">Off</span>}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <KeyRound className="size-3 text-fg-3" />
            {e.keys.length ? <Keys keys={e.keys} /> : <span className="text-[11px] text-fg-3">{e.constant ? 'No keys — always in the context' : 'No keys'}</span>}
          </div>
          {e.selective && !!e.secondary_keys?.length && (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-[18px]">
              <span className="text-[10.5px] text-fg-3">and</span>
              <Keys keys={e.secondary_keys} secondary />
            </div>
          )}
        </div>
      </div>
      <button onClick={() => setOpen((o) => !o)} className="mt-2 block w-full text-left">
        <div className={cn('text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg-2 [overflow-wrap:anywhere]', !open && 'line-clamp-3')}>
          <Macros text={e.content.trim()} />
        </div>
      </button>
    </motion.div>
  )
}

function BookView({ book, linked, onOpen }: { book?: CharacterBook; linked?: ChubItem[]; onOpen?: (i: ChubItem) => void }): React.JSX.Element {
  const entries = book?.entries ?? []
  return (
    <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="flex flex-col gap-4">
      {book && (
        <Block title={book.name || 'Character book'} icon={<BookOpenText />} hint={`${pluralize(entries.length, 'entry', 'entries')} · become story cards`}>
          {book.description && <p className="text-[12.5px] leading-snug text-fg-2">{book.description}</p>}
          <div className="flex flex-col gap-2">
            {entries.map((e, i) => (
              <Entry key={`${e.id ?? i}`} e={e} />
            ))}
          </div>
        </Block>
      )}
      {!!linked?.length && (
        <Block title="Linked lorebooks" icon={<Layers />}>
          <div className="grid grid-cols-3 gap-2.5 max-md:grid-cols-2">
            {linked.map((l) => (
              <ChubCard key={itemKey(l)} item={l} size="sm" onOpen={() => onOpen?.(l)} />
            ))}
          </div>
        </Block>
      )}
    </motion.div>
  )
}

function Gallery({ urls, item }: { urls: string[]; item: ChubItem }): React.JSX.Element {
  const [big, setBig] = useState<string | null>(null)
  // The full-size view follows the NSFW pictures setting too (same reveal as the item's thumbnails).
  const nsfw = useFlagNsfw(item.nsfw || item.tags.some(isNsfwTag), `chub:${item.fullPath ?? item.id ?? item.avatarUrl ?? item.name}`)
  return (
    <>
      <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="grid grid-cols-3 gap-2 max-md:grid-cols-2">
        {urls.map((u) => (
          <motion.button key={u} variants={rise} onClick={() => setBig(u)} className="group overflow-hidden rounded-xl ring-1 ring-line">
            <ChubImage item={{ ...item, avatarUrl: u }} rounded="rounded-xl" className="aspect-square w-full" imgClassName="group-hover:scale-[1.04]" />
          </motion.button>
        ))}
      </motion.div>
      <AnimatePresence>
        {big && (
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25, ease }}
            onClick={() => setBig(null)}
            className="fixed inset-0 z-[60] grid place-items-center bg-black/80 p-6 backdrop-blur-md"
            aria-label="Close picture"
          >
            <motion.div initial={{ scale: 0.96 }} animate={{ scale: 1 }} transition={spring} className="relative max-h-full max-w-full overflow-hidden rounded-2xl shadow-[var(--shadow-pop)]">
              <NsfwVeil state={nsfw} className="size-auto">
                <img src={big} referrerPolicy="no-referrer" className="block max-h-[calc(100vh-48px)] max-w-full object-contain" />
              </NsfwVeil>
            </motion.div>
          </motion.button>
        )}
      </AnimatePresence>
    </>
  )
}

function PresetView({ d }: { d: ChubDetails }): React.JSX.Element {
  const p = d.preset
  const rows = Object.entries(p?.params ?? {})
  return (
    <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="flex flex-col gap-4">
      <Block title="Parameters" icon={<SlidersHorizontal />} hint="Mapped onto Stitch’s samplers">
        {rows.length ? (
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-xl border border-line bg-white/[0.025] px-3.5 py-2.5 max-md:grid-cols-1">
            {rows.map(([k, v]) => {
              const spec = PARAM_SPECS.find((s) => s.key === k)
              return (
                <div key={k} className="flex items-center justify-between gap-3 border-b border-line/60 py-1.5 text-[12.5px] last:border-0 [&:nth-last-child(2)]:border-0 max-md:[&:nth-last-child(2)]:border-b">
                  <span className={cn('truncate', spec ? 'text-fg-2' : 'text-fg-3')} title={spec ? spec.help : 'Stitch has no setting for this one'}>
                    {spec?.label ?? k}
                  </span>
                  <span className="font-mono text-[12px] text-fg tabular-nums">{spec && typeof v === 'number' ? formatParam(spec, v) : String(v)}</span>
                </div>
              )
            })}
          </div>
        ) : (
          <p className="text-[12px] text-fg-3">No parameters Stitch uses.</p>
        )}
      </Block>
      {p?.system && (
        <Block title="System prompt" icon={<ScrollText />}>
          <CardText text={p.system} />
        </Block>
      )}
      {p?.postHistory && (
        <Block title="Post-history instructions" icon={<ScrollText />}>
          <CardText text={p.postHistory} />
        </Block>
      )}
    </motion.div>
  )
}

function Messages({ d }: { d: ChubDetails }): React.JSX.Element {
  const list = d.messages ?? []
  if (!list.length) return <EmptyState className="py-10" icon={<MessagesSquare />} title="No messages" />
  return (
    <motion.div variants={stagger(0.02)} initial="initial" animate="animate" className="flex flex-col gap-2">
      {list.slice(0, 200).map((m, i) => (
        <motion.div key={i} variants={rise} className={cn('max-w-[88%] rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap', m.role === 'user' ? 'self-end bg-[color-mix(in_oklab,var(--accent)_14%,transparent)]' : m.role === 'system' ? 'self-center bg-white/[0.04] text-[12px] text-fg-3' : 'self-start border border-line bg-white/[0.03] font-serif')}>
          {m.name && <div className="label-caps mb-1 text-[10px]">{m.name}</div>}
          <Macros text={m.text} />
        </motion.div>
      ))}
      {list.length > 200 && <div className="text-center text-[11.5px] text-fg-3">+{list.length - 200} more messages come along</div>}
    </motion.div>
  )
}

// ─── Tabs per kind ───────────────────────────────────────────────────────────

type TabId = 'about' | 'greetings' | 'examples' | 'prompts' | 'notes' | 'lore' | 'gallery' | 'params' | 'messages' | 'stage'

function tabsFor(d: ChubDetails | null, item: ChubItem): { value: TabId; label: string; count?: number }[] {
  const c = d?.card?.data
  const out: { value: TabId; label: string; count?: number }[] = []
  if (item.kind === 'character') {
    if (!d || c?.description || c?.personality || c?.scenario) out.push({ value: 'about', label: 'About' })
    const g = greetingsOf(d).length
    if (g) out.push({ value: 'greetings', label: 'Greetings', count: g })
    if (c?.mes_example?.trim()) out.push({ value: 'examples', label: 'Examples' })
    if (c?.system_prompt?.trim() || c?.post_history_instructions?.trim()) out.push({ value: 'prompts', label: 'Prompts' })
    const book = c?.character_book ?? d?.book
    if (book?.entries.length || d?.lorebooks?.length) out.push({ value: 'lore', label: 'Lorebook', count: (book?.entries.length ?? 0) || undefined })
  }
  if (item.kind === 'lorebook' && (d?.book?.entries.length || !d)) out.push({ value: 'lore', label: 'Entries', count: d?.book?.entries.length })
  if (item.kind === 'preset') out.push({ value: 'params', label: 'Parameters' })
  if (item.kind === 'stage') out.push({ value: 'stage', label: 'Stage' })
  if (item.kind === 'chat') out.push({ value: 'messages', label: 'Messages', count: d?.messages?.length })
  if (c?.creator_notes?.trim() || d?.longDescription?.trim() || (item.kind !== 'character' && item.description)) out.push({ value: 'notes', label: item.kind === 'character' ? 'Creator notes' : 'About' })
  if (d?.gallery?.length) out.push({ value: 'gallery', label: 'Gallery', count: d.gallery.length })
  return out
}

function TabBody({ tab, d, item, onOpen }: { tab: TabId; d: ChubDetails; item: ChubItem; onOpen: (i: ChubItem) => void }): React.JSX.Element {
  const c = d.card?.data
  if (tab === 'about') {
    return (
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="flex flex-col gap-4">
        {c?.description?.trim() && (
          <Block title="Description" icon={<FileText />}>
            <CardText text={c.description} />
          </Block>
        )}
        {c?.personality?.trim() && (
          <Block title="Personality" icon={<Sparkles />}>
            <CardText text={c.personality} />
          </Block>
        )}
        {c?.scenario?.trim() && (
          <Block title="Scenario" icon={<Theater />} hint="Becomes the story’s plot essentials">
            <CardText text={c.scenario} serif />
          </Block>
        )}
      </motion.div>
    )
  }
  if (tab === 'greetings') {
    return (
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="flex flex-col gap-4">
        {greetingsOf(d).map((g, i) => (
          <Block key={i} title={i === 0 ? 'First message' : `Alternate greeting ${i}`} icon={<MessageSquareQuote />}>
            <CardText text={g} serif clamp={10} />
          </Block>
        ))}
      </motion.div>
    )
  }
  if (tab === 'examples') {
    const parts = (c?.mes_example ?? '').split(/<START>/i).map((s) => s.trim()).filter(Boolean)
    return (
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="flex flex-col gap-4">
        {parts.map((p, i) => (
          <Block key={i} title={parts.length > 1 ? `Example ${i + 1}` : 'Example dialogue'} icon={<MessagesSquare />} hint={i === 0 ? 'Shows the model how they talk' : undefined}>
            <CardText text={p} />
          </Block>
        ))}
      </motion.div>
    )
  }
  if (tab === 'prompts') {
    return (
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="flex flex-col gap-4">
        {c?.system_prompt?.trim() && (
          <Block title="System prompt" icon={<ScrollText />} hint="Joins the story’s AI instructions">
            <CardText text={c.system_prompt} />
          </Block>
        )}
        {c?.post_history_instructions?.trim() && (
          <Block title="Post-history instructions" icon={<ScrollText />} hint="Becomes the Author’s Note">
            <CardText text={c.post_history_instructions} />
          </Block>
        )}
      </motion.div>
    )
  }
  if (tab === 'lore') return <BookView book={c?.character_book ?? d.book} linked={d.lorebooks} onOpen={onOpen} />
  if (tab === 'params') return <PresetView d={d} />
  if (tab === 'messages') return <Messages d={d} />
  if (tab === 'gallery') return <Gallery urls={d.gallery ?? []} item={item} />
  if (tab === 'stage') {
    return (
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="flex flex-col gap-4">
        <motion.div variants={rise} className="flex items-start gap-3 rounded-2xl border border-line bg-grad-soft p-4">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-white/10">
            <Theater className="size-4" />
          </span>
          <div className="min-w-0 text-[12.5px] leading-relaxed text-fg-2">
            <div className="text-[13px] font-semibold text-fg">Stages run inside Chub’s own chat</div>
            They’re little JavaScript programs made for Chub, so Stitch can’t run this one. What it links to — characters and lorebooks — works here just fine: open one below to play it or add it to a story.
          </div>
        </motion.div>
        {d.stage?.description && (
          <Block title="What it does" icon={<FileText />}>
            <CardText text={d.stage.description} />
          </Block>
        )}
        {d.stage?.linked.length ? (
          <Block title="Linked" icon={<Layers />}>
            <div className="grid grid-cols-3 gap-2.5 max-md:grid-cols-2">
              {d.stage.linked.map((l) => (
                <ChubCard key={itemKey(l)} item={l} size="sm" onOpen={() => onOpen(l)} />
              ))}
            </div>
          </Block>
        ) : null}
      </motion.div>
    )
  }
  // notes
  const notes = [c?.creator_notes?.trim(), d.longDescription?.trim()].filter((t): t is string => !!t)
  const text = notes.length ? [...new Set(notes)].join('\n\n') : item.description ?? ''
  return (
    <motion.div variants={rise} initial="initial" animate="animate" className="rounded-xl border border-line bg-white/[0.025] px-4 py-3">
      <NotesText text={text} item={item} />
    </motion.div>
  )
}

/** Creator notes: pictures in them blur with the item's own (until it's shown). */
function NotesText({ text, item }: { text: string; item: ChubItem }): React.JSX.Element {
  const nsfw = useFlagNsfw(item.nsfw || item.tags.some(isNsfwTag), `chub:${item.fullPath ?? item.id ?? item.avatarUrl ?? item.name}`)
  return <RichText text={text} className={nsfw.blur ? '[&_img]:blur-xl [&_img]:transition-[filter]' : '[&_img]:transition-[filter]'} />
}

// ─── Actions ─────────────────────────────────────────────────────────────────

export interface DetailsContext {
  /** Opened for a specific story (the cast picker, story cards): the main action adds it there. */
  target?: StoryTarget & { beforeWrite?: () => Promise<void> }
  /** Called after it was added to `target`. */
  onAdded?: () => void
  /** A main action of the caller's own (the cast picker adds the character through its own flow). */
  primary?: { label: string; icon?: ReactNode; kinds: ChubItem['kind'][]; run: (src: ChubSrc, details: ChubDetails | null) => Promise<boolean> }
}

function ActionBar({ src, details, ctx, onClose }: { src: ChubSrc; details: ChubDetails | null; ctx?: DetailsContext; onClose: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const signedIn = useChub((s) => !!s.status?.signedIn)
  const [busy, setBusy] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState<'all' | 'cards' | false>(false)
  const [newOpen, setNewOpen] = useState(false)
  const [fav, setFav] = useState(!!src.item.favorited)
  const item = src.item
  const fromChub = src.type === 'chub'
  const book = details?.card?.data.character_book ?? details?.book
  const hasBook = !!book?.entries.length || !!item.hasLorebook
  const target = ctx?.target
  const hasMore = (item.kind === 'character' && (hasBook || !!target)) || item.kind === 'preset' || fromChub

  const run = async (id: string, fn: () => Promise<boolean | unknown>): Promise<void> => {
    setBusy(id)
    try {
      const ok = await fn()
      if (ok) onClose()
    } finally {
      setBusy(null)
    }
  }

  const more = (
    <Menu
      align="end"
      trigger={
        <IconButton label="More" variant="secondary" size="md" className="max-md:size-10">
          <Ellipsis className="size-4" />
        </IconButton>
      }
    >
      {item.kind === 'character' && hasBook && (
        <MenuItem icon={<Layers />} onSelect={() => setAddOpen('cards')} description="Only its lorebook, as story cards">
          Import story cards…
        </MenuItem>
      )}
      {item.kind === 'character' && target && (
        <MenuItem icon={<UserPlus />} onSelect={() => setAddOpen('all')}>
          Add to another story…
        </MenuItem>
      )}
      {item.kind === 'preset' && (
        <MenuItem icon={<SlidersHorizontal />} onSelect={() => void run('preset', () => applyPreset(src))}>
          Save preset only
        </MenuItem>
      )}
      {fromChub && (
        <>
          {(item.kind === 'character' && (hasBook || !!target)) || item.kind === 'preset' ? <MenuSeparator /> : null}
          <MenuItem icon={fav ? <HeartOff /> : <Heart />} disabled={!signedIn} hint={signedIn ? undefined : 'Sign in'} onSelect={() => void favorite(item, !fav).then((ok) => ok && setFav(!fav))}>
            {fav ? 'Remove from favourites' : 'Add to favourites'}
          </MenuItem>
          <MenuItem icon={<ExternalLink />} onSelect={() => openOnChub(item)}>
            Open on chub.ai
          </MenuItem>
        </>
      )}
    </Menu>
  )

  let buttons: ReactNode
  const primary = ctx?.primary?.kinds.includes(item.kind) ? ctx.primary : undefined
  if (primary) {
    buttons = (
      <Button variant="primary" icon={primary.icon} loading={busy === 'primary'} disabled={!!busy} onClick={() => void run('primary', () => primary.run(src, details))} className="max-md:flex-1">
        {primary.label}
      </Button>
    )
  } else if (item.kind === 'character') {
    buttons = target ? (
      <>
        <Button variant="primary" icon={<UserPlus className="size-3.5" />} loading={busy === 'target'} disabled={!!busy} onClick={() => void run('target', async () => {
          const r = await addToStory(src, target, defaultWhat(item), undefined, target.beforeWrite)
          if (r) ctx?.onAdded?.()
          return !!r
        })} className="max-md:flex-1">
          Add to “{target.title.length > 22 ? target.title.slice(0, 21) + '…' : target.title || 'this story'}”
        </Button>
        <Button variant="secondary" icon={<UserRoundPlus className="size-3.5" />} loading={busy === 'char'} disabled={!!busy} onClick={() => void run('char', () => saveAsCharacter(src, navigate))} className="max-md:hidden">
          Save as character
        </Button>
      </>
    ) : (
      <>
        <Button variant="primary" icon={<Play className="size-3.5 fill-current" />} disabled={!!busy} onClick={() => setNewOpen(true)} className="max-md:flex-1">
          New story
        </Button>
        <Button variant="secondary" icon={<UserPlus className="size-3.5" />} disabled={!!busy} onClick={() => setAddOpen('all')} className="max-md:flex-1">
          <span className="max-md:hidden">Add to a story</span>
          <span className="md:hidden">Add to story</span>
        </Button>
        <Button variant="secondary" icon={<UserRoundPlus className="size-3.5" />} loading={busy === 'char'} disabled={!!busy} onClick={() => void run('char', () => saveAsCharacter(src, navigate))} className="max-md:hidden">
          Save as character
        </Button>
      </>
    )
  } else if (item.kind === 'lorebook') {
    buttons = target ? (
      <Button variant="primary" icon={<Layers className="size-3.5" />} loading={busy === 'target'} disabled={!!busy} onClick={() => void run('target', async () => {
        const r = await addToStory(src, target, 'cards', undefined, target.beforeWrite)
        if (r) ctx?.onAdded?.()
        return !!r
      })} className="max-md:flex-1">
        Add to “{target.title.length > 22 ? target.title.slice(0, 21) + '…' : target.title || 'this story'}”
      </Button>
    ) : (
      <>
        <Button variant="primary" icon={<Layers className="size-3.5" />} disabled={!!busy} onClick={() => setAddOpen('all')} className="max-md:flex-1">
          Add to a story
        </Button>
        <Button variant="secondary" icon={<BookOpenText className="size-3.5" />} disabled={!!busy} onClick={() => setNewOpen(true)} className="max-md:flex-1">
          New story with it
        </Button>
      </>
    )
  } else if (item.kind === 'preset') {
    buttons =
      target?.kind === 'adventure' ? (
        <Button variant="primary" icon={<SlidersHorizontal className="size-3.5" />} loading={busy === 'preset'} disabled={!!busy} onClick={() => void run('preset', () => applyPreset(src, target.id))} className="max-md:flex-1">
          Use in this story
        </Button>
      ) : (
        <Button variant="primary" icon={<SlidersHorizontal className="size-3.5" />} loading={busy === 'preset'} disabled={!!busy} onClick={() => void run('preset', () => applyPreset(src))} className="max-md:flex-1">
          Use preset
        </Button>
      )
  } else if (item.kind === 'chat') {
    buttons = (
      <Button variant="primary" icon={<MessagesSquare className="size-3.5" />} loading={busy === 'chat'} disabled={!!busy} onClick={() => void run('chat', () => chatAsAdventure(src, navigate))} className="max-md:flex-1">
        Continue as an adventure
      </Button>
    )
  } else {
    buttons = fromChub ? (
      <Button variant="secondary" icon={<ExternalLink className="size-3.5" />} onClick={() => openOnChub(item)} className="max-md:flex-1">
        Open on chub.ai
      </Button>
    ) : null
  }

  return (
    <div className="flex flex-wrap items-center gap-2 max-md:flex-nowrap">
      {buttons}
      {hasMore && more}
      <AddToStoryDialog open={!!addOpen} cardsOnly={addOpen === 'cards'} onClose={() => setAddOpen(false)} src={src} onAdded={() => onClose()} />
      <NewStoryDialog open={newOpen} onClose={() => setNewOpen(false)} src={src} details={details} />
    </div>
  )
}

// ─── The view ────────────────────────────────────────────────────────────────

function Header({ item, details, tags, src, ctx, onClose }: { item: ChubItem; details: ChubDetails | null; tags?: TagHandlers; src: ChubSrc; ctx?: DetailsContext; onClose: () => void }): React.JSX.Element {
  const nsfw = useNsfw()
  const compact = useCompact()
  const actions = <ActionBar src={src} details={details} ctx={ctx} onClose={onClose} />
  const c = details?.card?.data
  const tagline = plainBlurb(item.tagline) || (item.kind === 'character' ? undefined : plainBlurb(item.description))
  const shownTags = visibleTags(item.tags.length ? item.tags : (c?.tags ?? []), nsfw)
  return (
    <div className="grid grid-cols-[168px_minmax(0,1fr)] gap-5 max-md:grid-cols-[92px_minmax(0,1fr)] max-md:gap-3.5">
      <ChubImage item={item} className="aspect-[4/5] w-full ring-1 ring-line" />
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex h-5 items-center gap-1 rounded-md bg-white/[0.07] px-1.5 text-[10.5px] font-semibold text-fg-2">
            <KindIcon kind={item.kind} className="size-3" />
            {KIND_LABEL[item.kind].one}
          </span>
          {item.nsfw && <NsfwBadge />}
          {src.type === 'file' && <span className="flex h-5 items-center rounded-md bg-white/[0.07] px-1.5 text-[10.5px] font-semibold text-fg-2">From a file</span>}
          {details?.card && <span className="text-[10.5px] text-fg-3">{details.card.spec === 'chara_card_v3' ? 'Card V3' : 'Card V2'}</span>}
        </div>
        <h2 className="font-serif text-[24px] leading-tight font-semibold tracking-tight max-md:text-[19px]">{item.name || c?.name || 'Untitled'}</h2>
        <div className="text-[12px] text-fg-3">
          by{' '}
          {tags?.onAuthor && item.author && src.type === 'chub' ? (
            <button
              onClick={() => {
                tags.onAuthor?.(item.author)
                onClose()
              }}
              title={`More from ${item.author}`}
              className="font-medium text-fg-2 underline decoration-line-strong underline-offset-2 hover:text-fg"
            >
              {item.author}
            </button>
          ) : (
            <span className="text-fg-2">{item.author || c?.creator || 'unknown'}</span>
          )}
          {item.updatedAt ? <> · updated {timeAgo(item.updatedAt)}</> : null}
          {c?.character_version && c.character_version !== 'main' ? <> · {/^\d/.test(c.character_version) ? 'v' : ''}{c.character_version}</> : null}
        </div>
        {tagline && <p className="text-[13px] leading-snug text-fg-2 max-md:line-clamp-3 max-md:text-[12.5px]">{tagline}</p>}
        {shownTags.length > 0 && <TagList tags={shownTags} max={14} onInclude={tags?.onInclude ? (t) => (tags.onInclude?.(t), onClose()) : undefined} onExclude={tags?.onExclude ? (t) => (tags.onExclude?.(t), onClose()) : undefined} stateOf={tags?.stateOf} />}
        <div className="flex items-center gap-2">
          <Stats item={item} className="text-[11.5px]" />
          <Extras item={item} className="[&>span]:bg-white/[0.07] [&>span]:text-fg-2" />
        </div>
        {!compact && <div className="mt-auto pt-2">{actions}</div>}
      </div>
      {/* Phones: the actions get the full width under the picture. */}
      {compact && <div className="col-span-2">{actions}</div>}
    </div>
  )
}

export function ChubDetailsView({ item, details: given, file, tags, ctx, onClose }: { item: ChubItem; details?: ChubDetails | null; file?: string; tags?: TagHandlers; ctx?: DetailsContext; onClose: () => void }): React.JSX.Element {
  const [stack, setStack] = useState<ChubItem[]>([])
  const current = stack.length ? stack[stack.length - 1] : item
  const { details, loading, error, retry } = useChubDetails(current, stack.length ? null : given)
  const shown = details?.item ?? current
  const tabs = useMemo(() => tabsFor(details, shown), [details, shown])
  const [tab, setTab] = useState<TabId>('about')
  const active = tabs.some((t) => t.value === tab) ? tab : tabs[0]?.value
  useEffect(() => setTab(tabs[0]?.value ?? 'about'), [shown.fullPath, shown.kind, tabs.length === 0]) // eslint-disable-line react-hooks/exhaustive-deps
  const src = srcOf(shown, stack.length ? undefined : file)
  return (
    <div className="flex flex-col gap-5 p-5 max-md:gap-4 max-md:p-4">
      {stack.length > 0 && (
        <button onClick={() => setStack((s) => s.slice(0, -1))} className="-mb-2 flex w-fit items-center gap-1.5 text-[12px] font-semibold text-fg-2 hover:text-fg">
          <ArrowLeft className="size-3.5" /> Back to {(stack.length > 1 ? stack[stack.length - 2] : item).name}
        </button>
      )}
      <Header item={shown} details={details} tags={tags} src={src} ctx={ctx} onClose={onClose} />
      {loading ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-9 w-2/3" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      ) : error ? (
        <EmptyState className="py-8" icon={<X />} title="Couldn’t load the details" body={error} action={<Button size="sm" onClick={retry}>Try again</Button>} />
      ) : details && tabs.length && active ? (
        <div className="flex flex-col gap-4">
          <div className="-mx-1 overflow-x-auto px-1 [scrollbar-width:none]">
            <Tabs value={active} onChange={setTab} items={tabs} className="w-max min-w-full" />
          </div>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={`${itemKey(shown)}-${active}`} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22, ease }}>
              <TabBody tab={active} d={details} item={shown} onOpen={(i) => setStack((s) => [...s, i])} />
            </motion.div>
          </AnimatePresence>
        </div>
      ) : (
        <EmptyState className="py-8" icon={<Images />} title="Nothing more to show" body="This item has no text Stitch can show." />
      )}
    </div>
  )
}

/** The details in a dialog (a bottom sheet on phones). */
export function ChubDetailsDialog({
  item,
  details,
  file,
  onClose,
  tags,
  ctx
}: {
  item: ChubItem | null
  details?: ChubDetails | null
  file?: string
  onClose: () => void
  tags?: TagHandlers
  ctx?: DetailsContext
}): React.JSX.Element {
  const [last, setLast] = useState(item)
  useEffect(() => {
    if (item) setLast(item)
  }, [item])
  const shown = item ?? last
  const title = shown ? (file ? `${KIND_LABEL[shown.kind].one} file` : `${KIND_LABEL[shown.kind].one} on Chub`) : undefined
  return (
    <Dialog open={!!item} onOpenChange={(o) => !o && onClose()} width={880} title={title}>
      {shown && <ChubDetailsView key={itemKey(shown) + (file ?? '')} item={shown} details={details} file={file} tags={tags} ctx={ctx} onClose={onClose} />}
    </Dialog>
  )
}
