// Floating queue of generations with live latent previews.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowDownToLine, Check, ChevronDown, Copy, Layers, Monitor, X } from 'lucide-react'
import type { IncomingTransfer } from '@shared/cluster-models'
import type { GenJob } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes, formatEta } from '@/lib/utils'
import { useIncoming } from '@/stores/cluster'
import { ease, spring } from '@/lib/motion'
import { useCollection } from '@/stores/db'
import { isActive, jobStatusText, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { AssetLightbox, AssetThumb } from '../media'
import { Button } from '../ui/button'
import { ProgressBar, ProgressRing, Spinner } from '../ui/misc'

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

export function JobRow({ job, onOpen }: { job: GenJob; onOpen: (id: string) => void }): React.JSX.Element {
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
          <img src={job.preview} className="size-full object-cover" />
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
      {isActive(job) && (
        <button onClick={() => void cancel(job.id)} className="grid size-6 place-items-center rounded-md text-fg-3 transition hover:bg-white/10 hover:text-fg" title="Cancel">
          <X className="size-3.5" />
        </button>
      )}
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

export function JobTray(): React.JSX.Element | null {
  const jobs = useGen((s) => s.jobs)
  // This PC as a node: models linked mains are putting here.
  const incoming = useIncoming()
  const inActive = incoming.filter(incomingActive)
  const inRecent = incoming.filter((t) => !incomingActive(t) && Date.now() - (t.finishedAt ?? t.startedAt) < 10 * 60_000)
  const announced = useRef(new Set<string>())
  useEffect(() => {
    for (const t of inActive) {
      if (announced.current.has(t.id + t.startedAt)) continue
      announced.current.add(t.id + t.startedAt)
      if (Date.now() - t.startedAt < 15_000) toast.info(`${t.kind === 'copy' ? 'Receiving' : 'Downloading'} ${t.name}`, `${t.kind === 'copy' ? 'Copied from' : 'Asked by'} ${t.from} · ${formatBytes(t.total)} — follow it here in the tray.`)
    }
  }, [inActive.map((t) => t.id + t.startedAt).join()])
  const clear = useGen((s) => s.clearFinished)
  const [open, setOpen] = useState(false)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const list = useMemo(() => Object.values(jobs).sort((a, b) => b.createdAt - a.createdAt).slice(0, 30), [jobs])
  const active = list.filter(isActive)
  const recent = list.filter((j) => !isActive(j) && Date.now() - (j.finishedAt ?? j.createdAt) < 10 * 60_000)
  const running = active.find((j) => j.status === 'running')
  const inTotal = inActive.reduce((n, t) => n + t.total, 0)
  const pct = running?.progress?.max ? running.progress.value / running.progress.max : !active.length && inTotal ? inActive.reduce((n, t) => n + t.done, 0) / inTotal : undefined

  // Pop open briefly when something new starts.
  const busyCount = active.length + inActive.length
  const lastCount = useRef(busyCount)
  useEffect(() => {
    if (busyCount > lastCount.current && !open) {
      setOpen(true)
      const t = setTimeout(() => setOpen(false), 2600)
      lastCount.current = busyCount
      return () => clearTimeout(t)
    }
    lastCount.current = busyCount
    return undefined
  }, [busyCount, open])

  if (!active.length && !recent.length && !inActive.length && !inRecent.length) return null

  return (
    <>
      <motion.div layout transition={spring} className="glass-strong fixed right-4 bottom-4 z-40 overflow-hidden rounded-2xl shadow-[var(--shadow-pop)]" style={{ width: open ? 360 : 'auto' }}>
        <button onClick={() => setOpen((o) => !o)} className="flex h-11 w-full items-center gap-2.5 px-3 text-left">
          {active.length || inActive.length ? <ProgressRing value={pct} size={22} /> : <Layers className="size-4 text-fg-2" />}
          <span className="text-[12.5px] font-medium whitespace-nowrap">
            {!active.length && inActive.length
              ? `Receiving ${inActive.length === 1 ? 'a model' : `${inActive.length} models`}${pct !== undefined ? ` · ${Math.round(pct * 100)}%` : ''}`
              : !active.length
              ? `${recent.length + inRecent.length} finished`
              : active.every((j) => j.status === 'queued' && j.waiting === 'comfy')
                ? `${active.length} waiting for ComfyUI`
                : active.every((j) => j.status === 'queued' && j.waiting === 'models')
                  ? `${active.length} waiting for models`
                  : `${active.length} generating`}
          </span>
          {running?.preview && !open && <img src={running.preview} className="size-7 rounded-md object-cover ring-1 ring-line" />}
          <ChevronDown className={cn('ml-auto size-3.5 text-fg-3 transition-transform duration-300', !open && 'rotate-180')} />
        </button>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }}>
              <div className="max-h-[50vh] overflow-y-auto border-t border-line p-1.5">
                <AnimatePresence initial={false}>
                  {inActive.map((t) => (
                    <IncomingRow key={t.id} t={t} />
                  ))}
                  {[...active, ...recent].map((j) => (
                    <JobRow key={j.id} job={j} onOpen={setLightbox} />
                  ))}
                  {inRecent.map((t) => (
                    <IncomingRow key={t.id} t={t} />
                  ))}
                </AnimatePresence>
              </div>
              {recent.length > 0 && (
                <div className="flex justify-end border-t border-line px-3 py-2">
                  <button onClick={() => void clear()} className="text-[11.5px] font-medium text-fg-3 hover:text-fg">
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
