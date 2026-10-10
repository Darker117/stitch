// The generation queue in the corner: a pop-out card stack (components/shell/card-stack — hover, or a new job, opens
// it; the wheel / a swipe scrolls it), the whole list behind "View all", or a small pill once the user minimizes it
// (remembered). Live previews on every card. Finished cards can be let go of (× / swipe right / Clear): they leave the
// tray only — the jobs and their renders stay (`useDismissed`, per PC).
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowDownToLine, Check, ChevronDown, ChevronUp, Copy, Layers, Minus, Monitor, X } from 'lucide-react'
import type { IncomingTransfer } from '@shared/cluster-models'
import type { GenJob } from '@shared/types'
import { errorText, invoke, thumbUrl } from '@/lib/api'
import { cn, formatBytes, formatEta, timeAgo } from '@/lib/utils'
import { useIncoming } from '@/stores/cluster'
import { spring } from '@/lib/motion'
import { useCollection, useDoc } from '@/stores/db'
import { isActive, jobStatusText, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { AssetLightbox, AssetThumb } from '../media'
import { NsfwJobImg } from '../nsfw'
import { Button, IconButton } from '../ui/button'
import { ProgressBar, ProgressRing, Spinner } from '../ui/misc'
import { CardStack, marqueeWords, stackHeight, StackCardBody, StackLink, WordMarquee, type StackCard } from './card-stack'
import { POPOUT_GAP, usePopouts } from './popouts'

/**
 * A job waiting for a linked PC that lacks the recipe's files: put them there (copied from this PC,
 * else downloaded there), or run it on this PC's ComfyUI.
 */
export function JobModelsFix({ job, className }: { job: GenJob; className?: string }): React.JSX.Element | null {
  const comfy = useGen((s) => s.comfy)
  const [busy, setBusy] = useState<'install' | 'here' | null>(null)
  const [sent, setSent] = useState(false)
  if (job.status !== 'queued' || job.waiting !== 'models') return null
  const pc = comfy.find((c) => c.connectorId === job.missing?.connectorId)?.node?.name ?? 'that PC'
  const here = comfy.some((c) => !c.node && c.online)
  const fix = async (how: 'install' | 'here'): Promise<void> => {
    setBusy(how)
    try {
      await invoke('cluster:fixJob', job.id, how)
      if (how === 'install') {
        setSent(true)
        toast.success(`Putting the files on ${pc}`, 'The job starts there as soon as they’re in — follow it in Settings → Computers → Models.')
      }
    } catch (err) {
      toast.error(how === 'install' ? `Couldn’t put them on ${pc}` : 'Couldn’t run it here', errorText(err))
    } finally {
      setBusy(null)
    }
  }
  return (
    <div className={cn('mt-1.5 flex flex-wrap gap-1.5', className)}>
      <Button size="xs" variant="secondary" loading={busy === 'install'} disabled={sent || !!busy} icon={<Copy className="size-3" />} onClick={() => void fix('install')}>
        {sent ? 'On their way' : `Put them on ${pc}`}
      </Button>
      {here && (
        <Button size="xs" variant="ghost" loading={busy === 'here'} disabled={!!busy} icon={<Monitor className="size-3" />} onClick={() => void fix('here')}>
          Run on this PC
        </Button>
      )}
    </div>
  )
}

export function JobRow({ job, onOpen, onDismiss }: { job: GenJob; onOpen: (id: string) => void; onDismiss?: () => void }): React.JSX.Element {
  const recipes = useGen((s) => s.recipes)
  const cancel = useGen((s) => s.cancel)
  const assets = useCollection('assets')
  const recipe = recipes.find((r) => r.id === job.recipeId)
  const output = assets.find((a) => a.id === job.outputs[0])
  const pct = job.progress && job.progress.max ? job.progress.value / job.progress.max : undefined
  const elapsed = job.startedAt ? (Date.now() - job.startedAt) / 1000 : 0
  const eta = recipe?.estSeconds && job.status === 'running' ? Math.max(1, recipe.estSeconds - elapsed) : undefined
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 20 }} transition={spring} className="flex items-center gap-3 rounded-xl p-2 transition hover:bg-white/[0.04]">
      <div className="relative size-12 shrink-0 overflow-hidden rounded-lg bg-white/[0.05] ring-1 ring-line">
        {output ? (
          <AssetThumb asset={output} className="size-full" rounded="rounded-lg" onClick={() => onOpen(output.id)} />
        ) : job.preview ? (
          <NsfwJobImg job={job} src={job.preview} className="size-full object-cover" pill={false} />
        ) : (
          <div className="shimmer grid size-full place-items-center">{job.status !== 'error' && job.status !== 'canceled' && <Spinner className="size-6" />}</div>
        )}
        {job.status === 'error' && (
          <div className="absolute inset-0 grid place-items-center bg-danger/20 text-danger">
            <AlertTriangle className="size-4" />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-[12.5px] font-medium">{job.label ?? recipe?.name ?? 'Generation'}</span>
          {job.status === 'done' && <Check className="size-3.5 text-success" />}
        </div>
        <div className="truncate text-[11px] text-fg-3" title={job.error}>
          {job.status === 'done' ? `${recipe?.name ?? 'Done'}` : jobStatusText(job) + (job.status === 'running' && eta ? ` · ${formatEta(eta)} left` : '')}
        </div>
        {/* Waiting for a ComfyUI isn't progress: the bar starts once ComfyUI has the job. */}
        {isActive(job) && (job.status === 'running' || job.promptId ? <ProgressBar value={pct} className="mt-1.5" /> : job.waiting === 'models' ? <JobModelsFix job={job} /> : <div className="mt-1.5 h-[3px] rounded-full bg-white/10" />)}
      </div>
      {isActive(job) ? (
        <button onClick={() => void cancel(job.id)} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg" title="Cancel" aria-label="Cancel">
          <X className="size-3.5" />
        </button>
      ) : onDismiss ? (
        <button onClick={onDismiss} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg" title="Dismiss" aria-label="Dismiss">
          <X className="size-3.5" />
        </button>
      ) : null}
    </motion.div>
  )
}

const incomingActive = (t: IncomingTransfer): boolean => t.state === 'queued' || t.state === 'running' || t.state === 'paused'

/** Node: a model a linked main is copying here or asked this PC to download. */
function IncomingRow({ t }: { t: IncomingTransfer }): React.JSX.Element {
  const live = incomingActive(t)
  const sub =
    t.state === 'running'
      ? [`From ${t.from}`, `${formatBytes(t.done)} of ${formatBytes(t.total)}`, t.speed ? `${formatBytes(t.speed)}/s` : '', t.eta ? `${formatEta(t.eta)} left` : ''].filter(Boolean).join(' · ')
      : t.state === 'queued'
        ? `From ${t.from} · queued`
        : t.state === 'paused'
          ? `Interrupted — ${t.from} resumes it where it stopped`
          : t.state === 'done'
            ? `${t.kind === 'copy' ? 'Copied' : 'Downloaded'} from ${t.from} · ${formatBytes(t.total)}`
            : t.state === 'canceled'
              ? `Canceled by ${t.from}`
              : (t.error ?? 'Failed')
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 20 }} transition={spring} className="flex items-center gap-3 rounded-xl p-2">
      <div className={cn('grid size-12 shrink-0 place-items-center rounded-lg ring-1 ring-line [&>svg]:size-4', t.state === 'done' ? 'bg-success/10 text-success' : t.state === 'error' ? 'bg-danger/10 text-danger' : 'bg-white/[0.05] text-fg-2')}>
        {t.state === 'done' ? <Check /> : t.state === 'error' ? <AlertTriangle /> : t.kind === 'copy' ? <Copy /> : <ArrowDownToLine />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium" title={t.name}>
          {t.name}
        </div>
        <div className={cn('truncate text-[11px] tabular-nums', t.state === 'error' ? 'text-danger' : 'text-fg-3')} title={sub}>
          {sub}
        </div>
        {live && <ProgressBar value={t.total ? t.done / t.total : undefined} className="mt-1.5" />}
      </div>
    </motion.div>
  )
}

const DISMISSED_KEY = 'stitch.jobs.dismissed'

/** Finished cards let go of in the tray (job / transfer key → when), kept two days. */
function readDismissed(): Record<string, number> {
  try {
    const all = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '{}') as Record<string, number>
    const cut = Date.now() - 2 * 86_400_000
    return Object.fromEntries(Object.entries(all).filter(([, at]) => typeof at === 'number' && at > cut))
  } catch {
    return {}
  }
}

function useDismissed(): { dismissed: Record<string, number>; dismiss: (keys: string[]) => void } {
  const [dismissed, set] = useState(readDismissed)
  const dismiss = (keys: string[]): void => {
    if (!keys.length) return
    set((cur) => {
      const next = { ...cur, ...Object.fromEntries(keys.map((k) => [k, Date.now()])) }
      try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify(next))
      } catch {
        /* this session only */
      }
      return next
    })
  }
  return { dismissed, dismiss }
}

const TRAY_KEY = 'stitch.jobs.tray'
/** cards = the pop-out card stack; min = the small pill (the user folded it away); all = the whole list. */
type TrayMode = 'cards' | 'min' | 'all'

function savedMode(): TrayMode {
  try {
    return localStorage.getItem(TRAY_KEY) === 'min' ? 'min' : 'cards'
  } catch {
    return 'cards'
  }
}

/** The picture a card shows: the render, its live preview, else the recipe's name scrolling by. */
function JobThumb({ job, name }: { job: GenJob; name: string }): React.JSX.Element {
  const output = useDoc('assets', job.outputs[0])
  const src = output && output.kind !== 'audio' ? thumbUrl(output.kind === 'video' ? output.thumbPath : output.path, 120) : job.preview
  return (
    <>
      {src ? <NsfwJobImg job={job} src={src} className="size-full object-cover" pill={false} /> : <WordMarquee words={marqueeWords(name)} />}
      {job.status === 'error' && (
        <span className="absolute inset-0 grid place-items-center bg-danger/30 text-white">
          <AlertTriangle className="size-4" />
        </span>
      )}
    </>
  )
}

/** Whether the stack is open: on touch, Cancel works (and shows) only then — a tap on the folded stack opens it. */
const TrayOpen = createContext(false)

/** One job as a pop-out card: what it is, what it's doing, its progress. */
function JobCard({ job, onDismiss }: { job: GenJob; onDismiss?: () => void }): React.JSX.Element {
  const recipe = useGen((s) => s.recipes.find((r) => r.id === job.recipeId))
  const cancel = useGen((s) => s.cancel)
  const name = job.label ?? recipe?.name ?? 'Generation'
  const active = isActive(job)
  const trayOpen = useContext(TrayOpen)
  const pct = job.progress && job.progress.max ? job.progress.value / job.progress.max : undefined
  const caption = active
    ? `${jobStatusText(job)}${job.status === 'running' && pct !== undefined ? ` · ${Math.round(pct * 100)}%` : ''}`
    : job.status === 'done'
      ? `${recipe?.name ?? 'Done'} · ${timeAgo(job.finishedAt ?? job.createdAt)}`
      : job.status === 'error'
        ? (job.error ?? 'Failed')
        : 'Canceled'
  return (
    <StackCardBody
      thumb={<JobThumb job={job} name={name} />}
      caption={<span className={cn(job.status === 'error' && 'text-danger')}>{caption}</span>}
      title={name}
      right={
        active ? (
          <span className="group/x relative grid size-7 shrink-0 place-items-center">
            <ProgressRing value={job.status === 'running' ? pct : undefined} size={22} className={cn('transition-opacity group-hover/x:opacity-0', trayOpen && '[@media(hover:none)]:opacity-0')} />
            <button
              aria-label="Cancel"
              title="Cancel"
              onClick={(e) => {
                e.stopPropagation()
                void cancel(job.id)
              }}
              className={cn('clay-ghost absolute inset-0 grid place-items-center rounded-full text-fg-3 opacity-0 transition-opacity group-hover/x:opacity-100 hover:text-fg', trayOpen ? '[@media(hover:none)]:opacity-100' : '[@media(hover:none)]:pointer-events-none')}
            >
              <X className="size-3.5" />
            </button>
          </span>
        ) : onDismiss ? (
          <span className="group/x relative grid size-7 shrink-0 place-items-center">
            {job.status === 'done' && <Check className="size-4 text-success transition-opacity group-hover/card:opacity-0 [@media(hover:none)]:opacity-0" />}
            <button
              aria-label="Dismiss"
              title="Dismiss"
              onClick={(e) => {
                e.stopPropagation()
                onDismiss()
              }}
              className={cn('clay-ghost absolute inset-0 grid place-items-center rounded-full text-fg-3 transition-opacity hover:text-fg', job.status === 'done' ? 'opacity-0 group-hover/card:opacity-100 [@media(hover:none)]:opacity-100' : 'opacity-60 group-hover/card:opacity-100 [@media(hover:none)]:opacity-100')}
            >
              <X className="size-3.5" />
            </button>
          </span>
        ) : job.status === 'done' ? (
          <Check className="size-4 shrink-0 text-success" />
        ) : undefined
      }
      bottom={
        active && job.status === 'running' && pct !== undefined ? (
          <span className="absolute inset-x-3 bottom-1 h-[2px] overflow-hidden rounded-full bg-white/10">
            <span className="absolute inset-0 origin-left rounded-full bg-grad shadow-[0_0_8px_var(--glow)] transition-transform duration-500" style={{ transform: `scaleX(${pct})` }} />
          </span>
        ) : undefined
      }
    />
  )
}

/** A model a linked main is putting on this PC, as a card. */
function IncomingCard({ t }: { t: IncomingTransfer }): React.JSX.Element {
  const live = incomingActive(t)
  const pct = t.total ? t.done / t.total : undefined
  return (
    <StackCardBody
      thumb={
        <span className={cn('grid size-full place-items-center [&>svg]:size-4', t.state === 'error' ? 'bg-danger/20 text-danger' : 'milled text-fg-2')}>
          {t.state === 'done' ? <Check /> : t.state === 'error' ? <AlertTriangle /> : t.kind === 'copy' ? <Copy /> : <ArrowDownToLine />}
        </span>
      }
      caption={live ? `From ${t.from}${pct !== undefined ? ` · ${Math.round(pct * 100)}%` : ''}` : t.state === 'done' ? `From ${t.from} · done` : (t.error ?? t.state)}
      title={t.name}
      right={live ? <ProgressRing value={pct} size={22} /> : undefined}
    />
  )
}

export function JobTray(): React.JSX.Element | null {
  const jobs = useGen((s) => s.jobs)
  // This PC as a node: models linked mains are putting here.
  const incoming = useIncoming()
  const inActive = incoming.filter(incomingActive)
  const { dismissed, dismiss } = useDismissed()
  const inRecent = incoming.filter((t) => !incomingActive(t) && Date.now() - (t.finishedAt ?? t.startedAt) < 10 * 60_000 && !dismissed[`in:${t.id}:${t.finishedAt ?? t.startedAt}`])
  const announced = useRef(new Set<string>())
  useEffect(() => {
    for (const t of inActive) {
      if (announced.current.has(t.id + t.startedAt)) continue
      announced.current.add(t.id + t.startedAt)
      if (Date.now() - t.startedAt < 15_000) toast.info(`${t.kind === 'copy' ? 'Receiving' : 'Downloading'} ${t.name}`, `${t.kind === 'copy' ? 'Copied from' : 'Asked by'} ${t.from} · ${formatBytes(t.total)} — follow it here in the tray.`)
    }
  }, [inActive.map((t) => t.id + t.startedAt).join()])
  const clear = useGen((s) => s.clearFinished)
  const [mode, setModeState] = useState<TrayMode>(savedMode)
  const setMode = (m: TrayMode): void => {
    setModeState(m)
    if (m !== 'all') {
      try {
        localStorage.setItem(TRAY_KEY, m)
      } catch {
        /* per-session then */
      }
    }
  }
  const [hover, setHover] = useState(false)
  const [peek, setPeek] = useState(false)
  const [lightbox, setLightbox] = useState<string | null>(null)
  // Every job still going counts (the queue runs oldest first, so the one rendering is the oldest); only what
  // finished is capped.
  const { active, done } = useMemo(() => {
    const all = Object.values(jobs).sort((a, b) => b.createdAt - a.createdAt)
    return { active: all.filter(isActive), done: all.filter((j) => !isActive(j)).slice(0, 30) }
  }, [jobs])
  const recent = done.filter((j) => Date.now() - (j.finishedAt ?? j.createdAt) < 10 * 60_000 && !dismissed[j.id])
  const inKey = (t: IncomingTransfer): string => `in:${t.id}:${t.finishedAt ?? t.startedAt}`
  const clearAll = (): void => dismiss([...recent.map((j) => j.id), ...inRecent.map(inKey)])
  const running = active.find((j) => j.status === 'running')
  const inTotal = inActive.reduce((n, t) => n + t.total, 0)
  const pct = running?.progress?.max ? running.progress.value / running.progress.max : !active.length && inTotal ? inActive.reduce((n, t) => n + t.done, 0) / inTotal : undefined

  // Something new starts: the stack opens for a moment, like a hover.
  const busyCount = active.length + inActive.length
  const lastCount = useRef(busyCount)
  useEffect(() => {
    if (busyCount > lastCount.current && mode === 'cards') {
      setPeek(true)
      const t = setTimeout(() => setPeek(false), 2600)
      lastCount.current = busyCount
      return () => clearTimeout(t)
    }
    lastCount.current = busyCount
    return undefined
  }, [busyCount, mode])

  // Running first, then what waits, then what came in, then what finished.
  const cards: StackCard[] = useMemo(() => {
    const byState = [...active].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
    return [
      ...byState.map((j) => ({ key: j.id, content: <JobCard job={j} /> })),
      ...inActive.map((t) => ({ key: `in:${t.id}`, content: <IncomingCard t={t} /> })),
      ...recent.map((j) => ({ key: j.id, content: <JobCard job={j} onDismiss={() => dismiss([j.id])} />, onClick: j.outputs[0] ? () => setLightbox(j.outputs[0]) : undefined, onDismiss: () => dismiss([j.id]) })),
      ...inRecent.map((t) => ({ key: `in:${t.id}`, content: <IncomingCard t={t} />, onDismiss: () => dismiss([inKey(t)]) }))
    ]
  }, [active, inActive, recent, inRecent])

  const total = cards.length
  const open = (hover || peek) && total > 0
  const MAX = 4
  const shown = Math.min(total, MAX)

  // The pop-out above (Now Playing) sits on top of whatever this is.
  const bar = usePopouts((s) => s.bar)
  const right = usePopouts((s) => s.right)
  const lift = usePopouts((s) => s.lift)
  const panel = useRef<HTMLElement | null>(null)
  const setPanel = (el: HTMLElement | null): void => {
    panel.current = el
  }
  useLayoutEffect(() => {
    if (!total) {
      usePopouts.setState({ tray: 0 })
      return
    }
    if (mode === 'cards') {
      usePopouts.setState({ tray: stackHeight(shown, open, true) })
      return
    }
    const el = panel.current
    if (!el) return
    const ro = new ResizeObserver(() => usePopouts.setState({ tray: el.offsetHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [mode, total, shown, open])
  useEffect(() => () => usePopouts.setState({ tray: 0 }), [])

  if (!total) return null

  const status = !active.length && inActive.length
    ? `Receiving ${inActive.length === 1 ? 'a model' : `${inActive.length} models`}${pct !== undefined ? ` · ${Math.round(pct * 100)}%` : ''}`
    : !active.length
      ? `${recent.length + inRecent.length} finished`
      : active.every((j) => j.status === 'queued' && j.waiting === 'comfy')
        ? `${active.length} waiting for ComfyUI`
        : active.every((j) => j.status === 'queued' && j.waiting === 'models')
          ? `${active.length} waiting for models`
          : `${active.length} generating`

  return (
    <>
      {/* Clear of a tablet's gesture bar and cutouts too (the safe areas are unset on the PC). */}
      <motion.div className="fixed right-[calc(var(--sar,0px)+16px)] bottom-[calc(var(--sab,0px)+16px)] z-40" initial={false} animate={{ y: (bar ? -(bar + POPOUT_GAP - 4) : 0) - lift, x: -right }} transition={spring}>
        <AnimatePresence mode="popLayout" initial={false}>
          {mode === 'cards' ? (
            <motion.div key="cards" initial={{ opacity: 0, y: 12, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10, scale: 0.96 }} transition={spring}>
              <TrayOpen.Provider value={open}>
              <CardStack
                label="Generations"
                cards={cards}
                max={MAX}
                open={open}
                onOpenChange={setHover}
                badge={busyCount || total}
                className="w-[300px]"
                footer={
                  <>
                    {recent.length + inRecent.length > 0 && (
                      <>
                        <StackLink onClick={clearAll}>Clear{recent.length + inRecent.length > 1 ? ` ${recent.length + inRecent.length}` : ''}</StackLink>
                        <span className="size-0.5 rounded-full bg-fg-3/60" />
                      </>
                    )}
                    <StackLink onClick={() => setMode('all')}>View all{total > MAX ? ` ${total}` : ''}</StackLink>
                    <span className="size-0.5 rounded-full bg-fg-3/60" />
                    <StackLink onClick={() => setMode('min')}>Minimize</StackLink>
                  </>
                }
              />
              </TrayOpen.Provider>
            </motion.div>
          ) : mode === 'min' ? (
            <motion.button
              key="min"
              ref={setPanel}
              initial={{ opacity: 0, y: 12, scale: 0.9 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.9 }}
              transition={spring}
              onClick={() => setMode('cards')}
              title="Show the queue"
              className="glass-strong flex h-11 items-center gap-2.5 rounded-2xl px-3 text-left shadow-[var(--shadow-pop)]"
            >
              {active.length || inActive.length ? <ProgressRing value={pct} size={22} /> : <Layers className="size-4 text-fg-2" />}
              <span className="text-[12.5px] font-medium whitespace-nowrap">{status}</span>
              {running?.preview && (
                <span className="relative size-7 overflow-hidden rounded-md ring-1 ring-white/10">
                  <NsfwJobImg job={running} src={running.preview} className="size-full object-cover" pill={false} />
                </span>
              )}
              <ChevronUp className="size-3.5 text-fg-3" />
            </motion.button>
          ) : (
            <motion.div
              key="all"
              ref={setPanel}
              initial={{ opacity: 0, y: 16, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.96 }}
              transition={spring}
              style={{ transformOrigin: '100% 100%' }}
              className="glass-strong w-[360px] overflow-hidden rounded-2xl shadow-[var(--shadow-pop)]"
            >
              <div className="flex h-11 items-center gap-2.5 border-b border-line pr-1.5 pl-3">
                {active.length || inActive.length ? <ProgressRing value={pct} size={22} /> : <Layers className="size-4 text-fg-2" />}
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{status}</span>
                <IconButton label="Back to the cards" size="sm" onClick={() => setMode('cards')}>
                  <ChevronDown className="size-4" />
                </IconButton>
                <IconButton label="Minimize" size="sm" onClick={() => setMode('min')}>
                  <Minus className="size-4" />
                </IconButton>
              </div>
              <div className="max-h-[50vh] overflow-y-auto p-1.5">
                <AnimatePresence initial={false}>
                  {inActive.map((t) => (
                    <IncomingRow key={t.id} t={t} />
                  ))}
                  {[...active, ...recent].map((j) => (
                    <JobRow key={j.id} job={j} onOpen={setLightbox} onDismiss={isActive(j) ? undefined : () => dismiss([j.id])} />
                  ))}
                  {inRecent.map((t) => (
                    <IncomingRow key={t.id} t={t} />
                  ))}
                </AnimatePresence>
              </div>
              {recent.length > 0 && (
                <div className="flex justify-end border-t border-line px-3 py-2">
                  <button
                    onClick={() => {
                      clearAll()
                      void clear()
                    }}
                    className="text-[11.5px] font-medium text-fg-3 hover:text-fg"
                  >
                    Clear finished
                  </button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
      <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
    </>
  )
}
