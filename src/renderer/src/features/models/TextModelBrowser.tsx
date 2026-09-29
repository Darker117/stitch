// Models → Text models: an LM Studio-style browser for GGUF text models on Hugging Face. A list
// (live staff picks, or search by name/author with sorting) beside the open repo: stats, facts,
// capability and content tags, every quant with a fit estimate for this PC's (and linked PCs')
// GPUs, the model card, and downloads into LM Studio's models folder or Stitch's own — which the
// llama.cpp text engine picks up. Phones get the list, then the repo as a stacked view.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  ArrowLeft,
  BadgeCheck,
  Brain,
  Check,
  CircleAlert,
  CircleHelp,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Heart,
  Info,
  Lock,
  MemoryStick,
  MessageSquareText,
  Play,
  RefreshCw,
  Rocket,
  Scale,
  Search,
  Sparkles,
  ThumbsUp,
  Wrench,
  X
} from 'lucide-react'
import type { GgufBudget, GgufContentTag, GgufDestinationId, GgufQuant, GgufRepoDetail, GgufRepoSummary, GgufSort } from '@shared/gguf'
import type { DownloadState } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { isPhone, useCompact } from '@/lib/platform'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, Switch } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { Avatar, Badge, EmptyState, ProgressBar, Skeleton, Spinner } from '@/components/ui/misc'
import { Select, Tooltip } from '@/components/ui/overlay'
import { copyText, formatCount } from '@/components/model-tags'
import { useSettings } from '@/stores/settings'
import { toast, useToasts } from '@/stores/toast'
import { Section } from './parts'
import { useCivitai } from './store'
import { useTextModels } from './text-store'

// ─── Formatting ──────────────────────────────────────────────────────────────

const SORTS: { value: GgufSort; label: string }[] = [
  { value: 'best', label: 'Best match' },
  { value: 'downloads', label: 'Most downloads' },
  { value: 'likes', label: 'Most likes' },
  { value: 'updated', label: 'Recently updated' },
  { value: 'trending', label: 'Trending' }
]

function formatParams(n?: number): string | undefined {
  if (!n) return undefined
  if (n < 1e9) return `${Math.round(n / 1e6)}M`
  const b = n / 1e9
  return `${b >= 10 ? Math.round(b) : Math.round(b * 10) / 10}B`
}

function formatCtx(n?: number): string | undefined {
  if (!n) return undefined
  if (n >= 1024 * 1024) return `${Math.round((n / 1024 / 1024) * 10) / 10}M`
  return n >= 1024 ? `${Math.round(n / 1024)}K` : String(n)
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })

/** "43 days ago", "3 months ago". */
function ago(ts?: number): string {
  if (!ts) return ''
  const days = (Date.now() - ts) / 86_400_000
  if (days >= 365) return rtf.format(-Math.round(days / 365), 'year')
  if (days >= 60) return rtf.format(-Math.round(days / 30.4), 'month')
  if (days >= 1) return rtf.format(-Math.round(days), 'day')
  const hours = days * 24
  if (hours >= 1) return rtf.format(-Math.round(hours), 'hour')
  return rtf.format(-Math.max(1, Math.round(hours * 60)), 'minute')
}

// ─── Tags ────────────────────────────────────────────────────────────────────

/** Tinted pill colours from a theme token. */
function tone(token: string): CSSProperties {
  return {
    color: `color-mix(in oklab, ${token} 72%, var(--fg))`,
    background: `color-mix(in oklab, ${token} 14%, transparent)`,
    borderColor: `color-mix(in oklab, ${token} 32%, transparent)`
  }
}

const CAPS: { key: 'vision' | 'tools' | 'reasoning'; label: string; icon: ReactNode; token: string; help: string }[] = [
  { key: 'vision', label: 'Vision', icon: <Eye />, token: 'var(--warning)', help: 'Understands images (with the mmproj vision projector next to the model)' },
  { key: 'tools', label: 'Tool use', icon: <Wrench />, token: 'var(--accent-2)', help: 'Its chat template handles tool calls — web search and Stitch’s other tools in chats' },
  { key: 'reasoning', label: 'Reasoning', icon: <Brain />, token: 'var(--success)', help: 'Thinks before answering (the thinking stays behind “Show thinking”)' }
]

const TAGS: Record<GgufContentTag, { label: string; token: string }> = {
  uncensored: { label: 'Uncensored', token: 'var(--danger)' },
  abliterated: { label: 'Abliterated', token: 'var(--sunset-6)' },
  instruct: { label: 'Instruct', token: 'var(--sunset-2)' },
  base: { label: 'Base', token: 'var(--fg-3)' },
  coder: { label: 'Coder', token: 'var(--sunset-1)' },
  moe: { label: 'MoE', token: 'var(--sunset-4)' },
  distill: { label: 'Distill', token: 'var(--sunset-3)' },
  roleplay: { label: 'Roleplay', token: 'var(--accent)' },
  math: { label: 'Math', token: 'var(--sunset-5)' },
  embedding: { label: 'Embedding', token: 'var(--fg-2)' },
  qat: { label: 'QAT', token: 'var(--sunset-7)' }
}

function TagPill({ tag, className }: { tag: GgufContentTag; className?: string }): React.JSX.Element {
  const t = TAGS[tag]
  return (
    <span className={cn('inline-flex h-5 shrink-0 items-center rounded-full border px-2 text-[10.5px] font-semibold whitespace-nowrap', className)} style={tone(t.token)}>
      {t.label}
    </span>
  )
}

function CapIcons({ caps, className }: { caps: GgufRepoSummary['capabilities']; className?: string }): React.JSX.Element | null {
  const on = CAPS.filter((c) => caps[c.key])
  if (!on.length) return null
  return (
    <span className={cn('flex items-center gap-1', className)}>
      {on.map((c) => (
        <span key={c.key} title={c.label} className="grid size-5 place-items-center rounded-md border [&>svg]:size-3" style={tone(c.token)}>
          {c.icon}
        </span>
      ))}
    </span>
  )
}

// ─── Fit ─────────────────────────────────────────────────────────────────────

const FIT: Record<GgufQuant['fit'], { icon: ReactNode; className: string; label: string }> = {
  full: { icon: <Rocket />, className: 'text-success', label: 'Full GPU offload possible' },
  partial: { icon: <MemoryStick />, className: 'text-warning', label: 'Partial GPU offload' },
  none: { icon: <CircleAlert />, className: 'text-danger', label: 'Likely too large for this PC' },
  unknown: { icon: <CircleHelp />, className: 'text-fg-3', label: 'Fit unknown' }
}

function gpuWhere(b: GgufBudget): string {
  if (!b.gpus.length) return 'no GPU'
  const linked = b.gpus.some((g) => g.pc !== 'This PC')
  const what = b.gpus.length === 1 ? b.gpus[0].label : `${b.gpus.length} GPUs${linked ? ' (incl. linked PCs)' : ''}`
  return `${formatBytes(b.vram)} of free VRAM on ${what}`
}

function fitText(q: GgufQuant, b: GgufBudget): string {
  const need = formatBytes(q.need)
  const ctx = `${formatCtx(b.ctx)} tokens of context`
  switch (q.fit) {
    case 'full':
      return `Full GPU offload possible — about ${need} with ${ctx} fits in the ${gpuWhere(b)}.`
    case 'partial':
      return b.gpus.length
        ? `Partial GPU offload — about ${need} with ${ctx}. What doesn’t fit in the ${gpuWhere(b)} runs from system RAM (${formatBytes(b.ram)} free), which is slower.`
        : `Runs on the CPU from system RAM — about ${need} of the ${formatBytes(b.ram)} free (no GPU found).`
    case 'none':
      return `Likely too large — about ${need} with ${ctx}, more than the free VRAM (${formatBytes(b.vram)}) and RAM (${formatBytes(b.ram)}) together.`
    default:
      return 'Stitch couldn’t read this PC’s GPUs or memory.'
  }
}

function FitIcon({ q, budget, className }: { q: GgufQuant; budget: GgufBudget; className?: string }): React.JSX.Element {
  const f = FIT[q.fit]
  return (
    <Tooltip content={<span className="block max-w-[280px] leading-snug">{fitText(q, budget)}</span>}>
      <span className={cn('grid size-6 shrink-0 place-items-center rounded-md [&>svg]:size-3.5', f.className, className)} aria-label={f.label}>
        {f.icon}
      </span>
    </Tooltip>
  )
}

// ─── Model card ──────────────────────────────────────────────────────────────

const HF = 'https://huggingface.co'

/** Relative card links/images point into the repo; only http(s) survives. */
function resolveCardUrl(url: string, repo: string, image: boolean): string {
  let u = url.trim()
  if (!u || u.startsWith('#')) return ''
  if (u.startsWith('//')) u = `https:${u}`
  else if (u.startsWith('/')) u = `${HF}${u}`
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = `${HF}/${repo}/${image ? 'resolve' : 'blob'}/main/${u.replace(/^\.\//, '')}`
  return /^https?:\/\//i.test(u) ? u : ''
}

const CardMarkdown = memo(function CardMarkdown({ text, repo }: { text: string; repo: string }) {
  const components = useMemo<Components>(
    () => ({
      a: ({ node: _node, href, children, ...rest }) => (
        <a
          {...rest}
          href={href}
          onClick={(e) => {
            e.preventDefault()
            if (href) void invoke('sys:openExternal', href)
          }}
        >
          {children}
        </a>
      ),
      img: ({ node: _node, src, alt }) =>
        typeof src === 'string' && src ? (
          <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" className="my-2 inline-block max-h-[340px] max-w-full rounded-lg" onError={(e) => (e.currentTarget.style.display = 'none')} />
        ) : null,
      table: ({ node: _node, ...props }) => (
        <div className="overflow-x-auto">
          <table {...props} />
        </div>
      )
    }),
    []
  )
  return (
    <div className="prose-stitch selectable text-[13px] [overflow-wrap:anywhere] [&_table]:text-[12px] [&_td]:border [&_td]:border-line [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-line [&_th]:px-2 [&_th]:py-1 [&_th]:text-left">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components} urlTransform={(url, key) => resolveCardUrl(url, repo, key === 'src')}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

function ModelCard({ d }: { d: GgufRepoDetail }): React.JSX.Element {
  const own = { value: 'repo' as const, label: 'This repo', repo: d.id, text: d.card }
  const base = d.baseCard ? { value: 'base' as const, label: 'Original model', repo: d.baseCard.repo, text: d.baseCard.text } : null
  const cards = base ? (d.preferBase ? [base, own] : [own, base]) : [own]
  const [which, setWhich] = useState<'repo' | 'base'>(cards[0].value)
  const card = cards.find((c) => c.value === which) ?? cards[0]
  return (
    <Section
      label={card.value === 'base' ? `Model card · ${card.repo}` : 'Model card'}
      action={cards.length > 1 ? <Segmented size="sm" value={which} onChange={setWhich} items={cards.map((c) => ({ value: c.value, label: c.label }))} /> : undefined}
    >
      <div className="rounded-xl border border-line bg-white/[0.02] px-4 py-3.5 max-md:px-3.5">
        {card.text ? <CardMarkdown key={card.value} text={card.text} repo={card.repo} /> : <div className="py-4 text-center text-[12px] text-fg-3">This repo has no model card.</div>}
      </div>
    </Section>
  )
}

// ─── List ────────────────────────────────────────────────────────────────────

function RepoRow({ s, active, avatar, onOpen }: { s: GgufRepoSummary; active: boolean; avatar?: string | null; onOpen: () => void }): React.JSX.Element {
  const meta = [s.author, s.paramsLabel ?? formatParams(s.params), s.arch].filter(Boolean).join(' · ')
  return (
    <button
      onClick={onOpen}
      className={cn('group relative flex w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors duration-200 max-md:py-3', !active && 'hover:bg-white/[0.04]')}
    >
      {active && (
        <motion.span
          layoutId="text-model-row"
          className="absolute inset-0 rounded-xl border border-[color-mix(in_oklab,var(--accent)_38%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)]"
          transition={spring}
        />
      )}
      <Avatar src={avatar ?? undefined} name={s.author} size={34} className="relative mt-0.5 rounded-[10px]" />
      <div className="relative min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <span className="truncate text-[13px] font-semibold text-fg">{s.name}</span>
          {s.trusted && <BadgeCheck className="size-3.5 shrink-0 text-accent" />}
        </div>
        <div className="mt-0.5 truncate text-[11.5px] text-fg-3">{meta}</div>
        <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <CapIcons caps={s.capabilities} />
            {s.tags.slice(0, 2).map((t) => (
              <TagPill key={t} tag={t} />
            ))}
            {s.tags.length > 2 && <span className="shrink-0 text-[10.5px] text-fg-3">+{s.tags.length - 2}</span>}
          </div>
          <span className="shrink-0 text-[10.5px] text-fg-3 tabular-nums">{ago(s.lastModified)}</span>
        </div>
      </div>
    </button>
  )
}

function RowSkeleton(): React.JSX.Element {
  return (
    <div className="flex items-start gap-3 px-2.5 py-2.5">
      <Skeleton className="size-[34px] shrink-0 rounded-[10px]" />
      <div className="min-w-0 flex-1 space-y-2 pt-0.5">
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  )
}

function RepoList({ compact }: { compact: boolean }): React.JSX.Element {
  const query = useTextModels((s) => s.query)
  const sort = useTextModels((s) => s.sort)
  const setQuery = useTextModels((s) => s.setQuery)
  const setSort = useTextModels((s) => s.setSort)
  const items = useTextModels((s) => s.items)
  const loading = useTextModels((s) => s.loading)
  const error = useTextModels((s) => s.error)
  const next = useTextModels((s) => s.next)
  const sig = useTextModels((s) => s.sig)
  const load = useTextModels((s) => s.load)
  const selected = useTextModels((s) => s.selected)
  const select = useTextModels((s) => s.select)
  const avatars = useTextModels((s) => s.avatars)
  const [text, setText] = useState(query)
  const scroller = useRef<HTMLDivElement>(null)
  const sentinel = useRef<HTMLDivElement>(null)

  // Debounce typing into the query.
  useEffect(() => {
    const t = setTimeout(() => {
      if (text.trim() !== query) setQuery(text.trim())
    }, 380)
    return () => clearTimeout(t)
  }, [text, query, setQuery])

  // New query or sort → first page (kept when coming back to the same list).
  const currentSig = `${sort}|${query}`
  useEffect(() => {
    if (currentSig !== sig || (!items.length && !loading && !error)) void load({ reset: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSig])

  // Desktop: open the first model like LM Studio does.
  useEffect(() => {
    if (!compact && !selected && items[0]) select(items[0].id)
  }, [compact, selected, items, select])

  // Infinite scroll (search results only; the staff picks come in one go).
  useEffect(() => {
    const el = sentinel.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        const s = useTextModels.getState()
        if (entries.some((e) => e.isIntersecting) && s.next && !s.loading && !s.error) void s.load()
      },
      { root: compact ? null : scroller.current, rootMargin: '400px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [compact])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn('space-y-2.5 border-b border-line p-3', compact && 'px-4 pt-3.5')}>
        <SearchField value={text} onChange={setText} placeholder="Search models by name or author" className="max-md:h-10" />
        <div className="flex items-center gap-1.5">
          <span className="label-caps flex min-w-0 items-center gap-1.5 [&>svg]:size-3">
            {query ? <Search /> : <Sparkles className="text-accent" />}
            <span className="truncate">{query ? 'Results' : 'Staff picks'}</span>
          </span>
          {!query && (
            <Tooltip content="Fetch the staff picks again">
              <IconButton label="Refresh staff picks" size="xs" className="max-md:size-8" onClick={() => void load({ reset: true, refresh: true })}>
                {loading ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
              </IconButton>
            </Tooltip>
          )}
          <div className="flex-1" />
          <Select size="sm" align="end" className="w-[150px] max-md:h-9" value={sort} onChange={(v) => setSort(v as GgufSort)} options={SORTS} />
        </div>
      </div>

      <div ref={scroller} className={cn('overflow-x-hidden p-1.5', !compact && 'min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]', compact && 'px-2 pb-6')}>
        {error && !items.length ? (
          <EmptyState
            icon={<CircleAlert />}
            title="Hugging Face didn’t answer"
            body={error}
            className="px-4 py-10"
            action={
              <Button size="sm" onClick={() => void load({ reset: true })}>
                Try again
              </Button>
            }
          />
        ) : !loading && !items.length ? (
          <EmptyState icon={<Search />} title="No text models match" body="Try another name, an author (bartowski, unsloth…) or fewer words." className="px-4 py-10" />
        ) : (
          <div className="space-y-0.5">
            {items.map((s) => (
              <RepoRow key={s.id} s={s} active={!compact && s.id === selected} avatar={avatars[s.author]} onOpen={() => select(s.id)} />
            ))}
            {loading && Array.from({ length: items.length ? 3 : 9 }, (_, i) => <RowSkeleton key={`sk-${i}`} />)}
          </div>
        )}
        {error && items.length > 0 && (
          <div className="flex items-center justify-center gap-2 py-3 text-[11.5px] text-danger">
            {error}
            <Button size="xs" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        )}
        {!loading && !next && items.length > 0 && <div className="py-3 text-center text-[11px] text-fg-3">{query ? 'That’s every match.' : `${items.length} picks · updated live from Hugging Face`}</div>}
        <div ref={sentinel} className="h-px" />
      </div>
    </div>
  )
}

// ─── Detail ──────────────────────────────────────────────────────────────────

const samePath = (a: string, b: string): boolean => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase()
const pending = (d: DownloadState): boolean => d.status === 'downloading' || d.status === 'queued'

function Fact({ label, value }: { label: string; value?: string }): React.JSX.Element {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-white/[0.03] px-3 py-2">
      <div className="label-caps">{label}</div>
      <div className="mt-0.5 truncate font-mono text-[12.5px] text-fg" title={value}>
        {value ?? '—'}
      </div>
    </div>
  )
}

function QuantRow({ q, d, active, onClick }: { q: GgufQuant; d: GgufRepoDetail; active: boolean; onClick: () => void }): React.JSX.Element {
  const twin = d.quants.some((x) => x !== q && x.label === q.label)
  return (
    <button
      onClick={onClick}
      className={cn('relative flex w-full items-center gap-2.5 border-b border-line px-3 py-2 text-left transition-colors duration-200 last:border-b-0 max-md:py-2.5', active ? 'bg-[color-mix(in_oklab,var(--accent)_9%,transparent)]' : 'hover:bg-white/[0.04]')}
    >
      {active && <motion.span layoutId={`quant-${d.id}`} className="absolute inset-y-1.5 left-0 w-[3px] rounded-full bg-grad" transition={spring} />}
      <span className="shrink-0 rounded-md border border-line bg-white/[0.05] px-1.5 py-px font-mono text-[9.5px] font-semibold tracking-wide text-fg-3">GGUF</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[12.5px] font-semibold text-fg">{q.label}</span>
          {q.recommended && (
            <Tooltip content={q.fit === 'full' ? 'Recommended: the best quality that runs fully on your GPUs' : 'Recommended: a good balance of quality and size for this PC'}>
              <span className="grid size-5 shrink-0 place-items-center rounded-md text-accent [&>svg]:size-3.5" aria-label="Recommended">
                <ThumbsUp />
              </span>
            </Tooltip>
          )}
          {q.downloaded && (
            <Badge tone="success" className="shrink-0">
              <Check className="size-2.5" strokeWidth={3} /> Downloaded
            </Badge>
          )}
        </div>
        <div className="truncate text-[10.5px] text-fg-3">{[twin ? q.file : undefined, q.bpw ? `${q.bpw.toFixed(1)} bits/weight` : undefined, q.parts.length > 1 ? `${q.parts.length} parts` : undefined].filter(Boolean).join(' · ') || q.file}</div>
      </div>
      <FitIcon q={q} budget={d.budget} />
      <span className="w-[68px] shrink-0 text-right text-[12px] text-fg-2 tabular-nums">{formatBytes(q.size)}</span>
    </button>
  )
}

function RepoDetail({ id, compact }: { id: string; compact: boolean }): React.JSX.Element {
  const d = useTextModels((s) => s.details[id])
  const detailError = useTextModels((s) => s.detailError[id])
  const loadDetail = useTextModels((s) => s.loadDetail)
  const summary = useTextModels((s) => s.items.find((i) => i.id === id))
  const avatar = useTextModels((s) => s.avatars[(d ?? summary)?.author ?? ''])
  const select = useTextModels((s) => s.select)
  const destPref = useTextModels((s) => s.dest)
  const setDest = useTextModels((s) => s.setDest)
  const downloads = useCivitai((s) => s.downloads)
  const settings = useSettings((s) => s.settings)
  const update = useSettings((s) => s.update)
  const navigate = useNavigate()
  const [quantKey, setQuantKey] = useState<string>()
  const [projector, setProjector] = useState(true)
  const [starting, setStarting] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    void loadDetail(id)
  }, [id, loadDetail])

  const quant = d?.quants.find((q) => q.key === quantKey) ?? d?.quants.find((q) => q.recommended) ?? d?.quants[0]
  const dest: GgufDestinationId = d ? (d.destinations.find((x) => x.id === (destPref ?? 'lmstudio') && x.available)?.id ?? 'stitch') : 'stitch'
  const destInfo = d?.destinations.find((x) => x.id === dest)
  const proj = d?.projectors.find((p) => p.preferred)

  // Downloads that belong to this repo (every destination), and the batch of the selected quant.
  const repoPaths = useMemo(() => (d ? [...d.quants.flatMap((q) => Object.values(q.targets).flat()), ...d.projectors.flatMap((p) => Object.values(p.targets))].filter((p): p is string => !!p) : []), [d])
  const mine = useMemo(() => Object.values(downloads).filter((x) => x.path && repoPaths.some((p) => samePath(p, x.path!))), [downloads, repoPaths])
  const quantPaths = useMemo(() => (quant ? Object.values(quant.targets).flat() : []), [quant])
  const groups = new Set(mine.filter((x) => x.path && quantPaths.some((p) => samePath(p, x.path!))).map((x) => x.group))
  const batch = mine.filter((x) => groups.has(x.group))
  const active = batch.filter(pending)
  const failed = batch.filter((x) => x.status === 'error').sort((a, b) => b.startedAt - a.startedAt)[0]
  const received = active.length ? batch.reduce((n, x) => n + (x.status === 'done' ? x.total : x.received), 0) : 0
  const total = active.length ? batch.reduce((n, x) => n + x.total, 0) : 0

  // A file of this repo finished: re-read what's on disk.
  const doneCount = mine.filter((x) => x.status === 'done').length
  const seenDone = useRef(doneCount)
  useEffect(() => {
    if (doneCount > seenDone.current) void loadDetail(id)
    seenDone.current = doneCount
  }, [doneCount, id, loadDetail])

  const wantsProjector = !!d?.capabilities.vision && !!proj && projector
  const missingProjector = wantsProjector && !proj!.downloaded
  const inUse = !!quant?.downloaded && !!settings?.llama?.model && samePath(settings.llama.model, quant.downloaded.path)

  const download = async (): Promise<void> => {
    if (!d || !quant) return
    setStarting(true)
    try {
      await invoke('gguf:download', { repo: d.id, quant: quant.key, dest, projector: wantsProjector })
    } catch (err) {
      toast.error('Download failed', errorText(err))
    } finally {
      setStarting(false)
    }
  }

  const useInStitch = async (): Promise<void> => {
    if (!d || !quant?.downloaded) return
    try {
      await update({ llama: { model: quant.downloaded.path } })
      useToasts.getState().push({
        title: 'Text engine model set',
        body: `${d.name} · ${quant.label} loads the next time llama.cpp starts (pick “llama.cpp” in any model picker).`,
        tone: 'success',
        action: { label: 'Open text engine', run: () => navigate('/settings?tab=computers') }
      })
    } catch (err) {
      toast.error('Couldn’t set the model', errorText(err))
    }
  }

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    await loadDetail(id, true)
    setRefreshing(false)
  }

  const head = d ?? summary
  if (!head)
    return detailError ? (
      <div className="grid flex-1 place-items-center p-8">
        <EmptyState icon={<CircleAlert />} title="Couldn’t open this repo" body={detailError} action={<Button size="sm" onClick={() => void loadDetail(id)}>Try again</Button>} />
      </div>
    ) : (
      <div className="space-y-4 p-6">
        <div className="flex items-center gap-3">
          <Skeleton className="size-11 rounded-xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
        </div>
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    )

  return (
    <div className={cn('flex flex-col', !compact && 'h-full min-h-0')}>
      <div className={cn(!compact && 'min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]')}>
        <div className="space-y-5 px-6 pt-5 pb-8 max-md:space-y-4 max-md:px-4 max-md:pt-4">
          {/* Header */}
          <div>
            <div className="flex items-start gap-3">
              <Avatar src={avatar ?? undefined} name={head.author} size={44} className="rounded-xl" />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <h2 className="display truncate text-[21px] leading-tight max-md:text-[19px]">{head.name}</h2>
                  {head.trusted && (
                    <Tooltip content="A well-known publisher of GGUF quantizations, or the model’s own author">
                      <span className="grid shrink-0 place-items-center text-accent [&>svg]:size-4">
                        <BadgeCheck />
                      </span>
                    </Tooltip>
                  )}
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-0.5 font-mono text-[11.5px] text-fg-3">
                  <span className="truncate">{head.id}</span>
                  <IconButton label="Copy repo id" size="xs" onClick={() => void copyText(head.id, 'Repo id copied')}>
                    <Copy className="size-3" />
                  </IconButton>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Tooltip content="Check Hugging Face again">
                  <IconButton label="Refresh" size="sm" className="max-md:size-9" onClick={() => void refresh()}>
                    {refreshing ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                  </IconButton>
                </Tooltip>
                <Tooltip content="Open on Hugging Face">
                  <IconButton label="Open on Hugging Face" size="sm" className="max-md:size-9" onClick={() => void invoke('sys:openExternal', `${HF}/${head.id}`)}>
                    <ExternalLink className="size-3.5" />
                  </IconButton>
                </Tooltip>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[12px] text-fg-3 [&>span]:flex [&>span]:items-center [&>span]:gap-1 [&_svg]:size-3.5">
              <span title="Downloads (last 30 days)">
                <Download /> {formatCount(head.downloads)}
              </span>
              <span title="Likes">
                <Heart /> {formatCount(head.likes)}
              </span>
              {head.lastModified && (
                <span>
                  <Clock /> Last updated {ago(head.lastModified)}
                </span>
              )}
              {head.license && (
                <span>
                  <Scale /> {head.license}
                </span>
              )}
              {head.staffPick && (
                <span className="text-accent">
                  <Sparkles /> Staff pick
                </span>
              )}
              {head.gated && (
                <Tooltip content="Accept the licence on huggingface.co and add a Hugging Face token (Settings → Models & storage) to download">
                  <span className="text-warning">
                    <Lock /> Gated
                  </span>
                </Tooltip>
              )}
            </div>
          </div>

          {/* Facts */}
          <div className="grid grid-cols-4 gap-2 max-md:grid-cols-2">
            <Fact label="Params" value={head.paramsLabel ?? formatParams(head.params)} />
            <Fact label="Arch" value={head.arch} />
            <Fact label="Context" value={formatCtx(head.contextLength)} />
            <Fact label="Format" value={head.domain === 'embedding' ? 'GGUF · embed' : 'GGUF'} />
          </div>

          {/* Capabilities & tags */}
          <div className="grid grid-cols-2 gap-5 max-md:grid-cols-1 max-md:gap-4">
            <Section label="Capabilities">
              <div className="flex flex-wrap gap-1.5">
                {CAPS.filter((c) => head.capabilities[c.key]).map((c) => (
                  <Tooltip key={c.key} content={c.help}>
                    <span className="inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-semibold [&>svg]:size-3.5" style={tone(c.token)}>
                      {c.icon}
                      {c.label}
                    </span>
                  </Tooltip>
                ))}
                {!CAPS.some((c) => head.capabilities[c.key]) && <span className="inline-flex h-7 items-center rounded-full border border-line px-2.5 text-[12px] text-fg-3">{head.domain === 'embedding' ? 'Embeddings' : 'Text only'}</span>}
              </div>
            </Section>
            <Section label="Tags">
              <div className="flex flex-wrap gap-1.5">
                {head.tags.map((t) => (
                  <TagPill key={t} tag={t} className="h-7 px-2.5 text-[12px]" />
                ))}
                {(d?.hfTags ?? [])
                  .filter((t) => !head.tags.some((c) => c === t.toLowerCase()))
                  .slice(0, 8)
                  .map((t) => (
                    <span key={t} className="inline-flex h-7 items-center rounded-full border border-line bg-white/[0.03] px-2.5 text-[11.5px] text-fg-2">
                      {t}
                    </span>
                  ))}
                {!head.tags.length && !d?.hfTags.length && <span className="text-[12px] text-fg-3">—</span>}
              </div>
            </Section>
          </div>

          {head.baseModel && (
            <div className="-mt-1 flex items-center gap-1.5 text-[12px] text-fg-3">
              <Info className="size-3.5" /> Quantized from
              <button className="truncate font-mono text-[11.5px] text-fg-2 hover:text-accent" onClick={() => void invoke('sys:openExternal', `${HF}/${head.baseModel}`)}>
                {head.baseModel}
              </button>
            </div>
          )}

          {!!head.alternates?.length && (
            <Section label="Also uploaded by">
              <div className="flex flex-wrap gap-1.5">
                {head.alternates.map((a) => (
                  <motion.button
                    key={a}
                    whileTap={{ scale: 0.96 }}
                    onClick={() => select(a)}
                    className="inline-flex h-7.5 items-center gap-1.5 rounded-lg border border-line bg-white/[0.035] px-2.5 text-[12px] font-medium text-fg-2 transition-colors hover:border-line-strong hover:text-fg max-md:h-9"
                  >
                    {a.split('/')[0]}
                  </motion.button>
                ))}
              </div>
            </Section>
          )}

          {/* Quants */}
          {d ? (
            <Section
              label={`Download options · ${d.quants.length}`}
              action={
                <Tooltip
                  content={
                    <span className="block max-w-[300px] leading-snug">
                      Fit is estimated for {formatCtx(d.budget.ctx)} tokens of context (the text engine’s setting) from {gpuWhere(d.budget)} and {formatBytes(d.budget.ram)} of free RAM.
                      {d.budget.gpus.length > 0 && ` GPUs: ${d.budget.gpus.map((g) => `${g.label}${g.pc !== 'This PC' ? ` (${g.pc})` : ''}`).join(', ')}.`}
                    </span>
                  }
                >
                  <span className="flex items-center gap-1 text-[11px] text-fg-3">
                    <Info className="size-3" />
                    {d.budget.gpus.length ? `${formatBytes(d.budget.vram)} VRAM free` : 'CPU only'}
                  </span>
                </Tooltip>
              }
            >
              {d.quants.length ? (
                <div className="overflow-hidden rounded-xl border border-line bg-white/[0.02]">
                  <div className={cn(!compact && 'max-h-[330px] overflow-y-auto [scrollbar-width:thin]')}>
                    {d.quants.map((q) => (
                      <QuantRow key={q.key} q={q} d={d} active={q.key === quant?.key} onClick={() => setQuantKey(q.key)} />
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-line-strong p-4 text-center text-[12px] text-fg-3">No model GGUF files in this repo.</div>
              )}
              {quant && (
                <div className="flex items-start gap-2 px-0.5 pt-1 text-[11.5px] leading-snug text-fg-3">
                  <span className={cn('mt-px [&>svg]:size-3.5', FIT[quant.fit].className)}>{FIT[quant.fit].icon}</span>
                  <span>{fitText(quant, d.budget)}</span>
                </div>
              )}
              {proj && d.capabilities.vision && (
                <label className="mt-1 flex items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] px-3 py-2 text-[12px] max-md:py-2.5">
                  <Eye className="size-3.5 shrink-0 text-warning" />
                  <span className="min-w-0 flex-1">
                    <span className="font-medium text-fg">Vision projector</span>
                    <span className="text-fg-3">
                      {' '}
                      · mmproj {proj.label} · {formatBytes(proj.size)}
                      {proj.downloaded ? ' · downloaded' : ''}
                    </span>
                  </span>
                  <Switch size="sm" checked={projector} onChange={setProjector} />
                </label>
              )}
            </Section>
          ) : (
            <Skeleton className="h-48 w-full" />
          )}

          {d ? <ModelCard key={d.id} d={d} /> : <Skeleton className="h-64 w-full" />}
        </div>
      </div>

      {/* Download bar */}
      {d && quant && (
        <div
          className={cn(
            'shrink-0 border-t border-line bg-[color-mix(in_oklab,var(--panel-solid)_72%,transparent)] px-5 py-3 backdrop-blur-xl',
            compact && 'sticky bottom-0 z-10 px-4 pb-[calc(12px+var(--sab,0px))]'
          )}
        >
          <AnimatePresence mode="wait" initial={false}>
            {active.length ? (
              <motion.div key="active" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.25, ease }} className="space-y-2">
                <div className="flex items-center gap-3 text-[12px]">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    Downloading {quant.label}
                    {batch.length > 1 ? ` · ${batch.filter((x) => x.status === 'done').length}/${batch.length} files` : ''}
                  </span>
                  <span className="shrink-0 text-fg-3 tabular-nums">
                    {formatBytes(received)} / {formatBytes(total)}
                  </span>
                  <Button size="xs" variant="ghost" icon={<X className="size-3" />} onClick={() => active.forEach((x) => void invoke('civitai:cancelDownload', x.id))}>
                    Cancel
                  </Button>
                </div>
                <ProgressBar value={total ? received / total : undefined} />
              </motion.div>
            ) : quant.downloaded ? (
              <motion.div key="done" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.25, ease }} className="flex items-center gap-2 max-md:flex-wrap">
                <div className="min-w-0 flex-1 text-[11.5px] text-fg-3 max-md:basis-full">
                  <div className="flex items-center gap-1.5 font-medium text-success">
                    <Check className="size-3.5" /> {quant.label} is on this PC
                  </div>
                  <div className="truncate font-mono text-[10.5px]" title={quant.downloaded.path}>
                    {quant.downloaded.where} · {quant.downloaded.path}
                  </div>
                </div>
                {missingProjector && (
                  <Button variant="ghost" size="sm" className="max-md:h-10" loading={starting} icon={<Eye className="size-3.5" />} onClick={() => void download()}>
                    Add projector
                  </Button>
                )}
                <Button variant="secondary" className="max-md:h-10 max-md:flex-1" disabled={isPhone} icon={<FolderOpen className="size-3.5" />} onClick={() => void invoke('sys:showInFolder', quant.downloaded!.path)}>
                  {isPhone ? 'On your PC' : 'Show in folder'}
                </Button>
                <Button variant={inUse ? 'secondary' : 'primary'} className="max-md:h-10 max-md:flex-1" disabled={inUse} icon={inUse ? <Check className="size-3.5 text-success" /> : <Play className="size-3.5" />} onClick={() => void useInStitch()}>
                  {inUse ? 'In use' : 'Use in Stitch'}
                </Button>
              </motion.div>
            ) : (
              <motion.div key="idle" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.25, ease }} className="flex items-center gap-2 max-md:flex-wrap">
                <Select
                  size="sm"
                  className="w-[200px] max-md:h-10 max-md:w-auto max-md:min-w-0 max-md:flex-1"
                  value={dest}
                  onChange={(v) => setDest(v as GgufDestinationId)}
                  options={d.destinations.map((x) => ({
                    value: x.id,
                    label: x.id === 'lmstudio' ? 'LM Studio models folder' : 'Stitch models folder',
                    hint: x.available ? x.dir : x.note,
                    disabled: !x.available
                  }))}
                />
                <div className="min-w-0 flex-1 truncate text-right text-[11px] text-fg-3 max-md:order-last max-md:basis-full max-md:text-left max-md:empty:hidden" title={failed?.error ?? destInfo?.note}>
                  {failed?.error ? (
                    <span className="text-danger">{failed.error}</span>
                  ) : (
                    <>
                      {quant.label} · {formatBytes(quant.size + (wantsProjector && !proj!.downloaded ? proj!.size : 0))}
                      {destInfo?.note ? ` · ${destInfo.note}` : ''}
                    </>
                  )}
                </div>
                <Button variant="primary" className="max-md:h-10" loading={starting} icon={<Download className="size-3.5" />} onClick={() => void download()}>
                  Download
                </Button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </div>
  )
}

// ─── Tab ─────────────────────────────────────────────────────────────────────

/** Height that fills the page's scroll area below where the browser starts (desktop). */
function useFillHeight(enabled: boolean): [React.RefObject<HTMLDivElement | null>, number | undefined] {
  const ref = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number>()
  const scrollerOf = (el: HTMLElement): HTMLElement | null => {
    let s = el.parentElement
    while (s && !/(auto|scroll)/.test(getComputedStyle(s).overflowY)) s = s.parentElement
    return s
  }
  const measure = useCallback(() => {
    const el = ref.current
    if (!el) return
    const scroller = scrollerOf(el)
    const top = el.getBoundingClientRect().top + (scroller?.scrollTop ?? 0)
    const bottom = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight
    setHeight(Math.max(520, Math.round(bottom - top - 20)))
  }, [])
  useLayoutEffect(() => {
    if (!enabled) return
    measure()
    const late = setTimeout(measure, 400) // after the tab's enter animation
    const ro = new ResizeObserver(measure)
    ro.observe(document.documentElement)
    // The page header above (stats, wrapping buttons) can change height.
    const header = ref.current ? scrollerOf(ref.current)?.firstElementChild : null
    if (header) ro.observe(header)
    window.addEventListener('resize', measure)
    return () => {
      clearTimeout(late)
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [enabled, measure])
  return [ref, height]
}

export function TextModelBrowser(): React.JSX.Element {
  const compact = useCompact()
  const selected = useTextModels((s) => s.selected)
  const select = useTextModels((s) => s.select)
  const [box, height] = useFillHeight(!compact)
  const top = useRef<HTMLDivElement>(null)

  // Phones: opening a model starts at its top.
  useEffect(() => {
    if (compact && selected) top.current?.scrollIntoView({ block: 'start' })
  }, [compact, selected])

  return (
    <motion.div key="text" ref={top} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.3, ease }}>
      {compact ? (
        <div className="border-t border-line">
          <AnimatePresence mode="wait" initial={false}>
            {selected ? (
              <motion.div key="detail" initial={{ opacity: 0, x: 28 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 28 }} transition={{ duration: 0.28, ease }}>
                <div className="px-2 pt-2">
                  <Button variant="ghost" className="h-10" icon={<ArrowLeft className="size-4" />} onClick={() => select(null)}>
                    Text models
                  </Button>
                </div>
                <RepoDetail key={selected} id={selected} compact />
              </motion.div>
            ) : (
              <motion.div key="list" initial={{ opacity: 0, x: -28 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -28 }} transition={{ duration: 0.28, ease }}>
                <RepoList compact />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      ) : (
        <div className="border-t border-line px-8 pt-4">
          <div ref={box} style={{ height }} className="grid min-h-[520px] grid-cols-[minmax(300px,380px)_minmax(0,1fr)] gap-3">
            <div className="glass hairline flex min-h-0 flex-col overflow-hidden rounded-2xl">
              <RepoList compact={false} />
            </div>
            <div className="glass hairline relative flex min-h-0 flex-col overflow-hidden rounded-2xl">
              <AnimatePresence mode="wait" initial={false}>
                {selected ? (
                  <motion.div key={selected} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.22, ease }} className="flex min-h-0 flex-1 flex-col">
                    <RepoDetail id={selected} compact={false} />
                  </motion.div>
                ) : (
                  <div className="grid flex-1 place-items-center">
                    <EmptyState icon={<MessageSquareText />} title="Pick a text model" body="Search Hugging Face for GGUF models, or start from the staff picks." />
                  </div>
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>
      )}
    </motion.div>
  )
}
