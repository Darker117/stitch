// Settings → Computers → a linked PC → Models: the main manages every model on its nodes. What's on
// that PC next to this one (by feature and by file), copies over the network (resumable), downloads
// the node makes itself, removals (deleted at once, like this PC's), and live transfers. The pieces here are reused by
// the GPU page (a workload assigned to a node that lacks its models), the install dialog ("Install on")
// and the job tray (a job waiting for a node's files).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowDownToLine, AudioLines, Boxes, Check, ChevronDown, Clapperboard, Copy, HardDrive, ImageIcon, Info, Monitor, Network, RefreshCw, RotateCcw, Server, Sparkles, Trash2, X } from 'lucide-react'
import type { ModelTransfer, NodeFileStatus, NodeInstallRequest, NodeModelRow, NodeModelsView, NodePlan, NodePlanFile } from '@shared/cluster-models'
import { folderLabel, MODEL_FOLDERS } from '@shared/civitai'
import { errorText, invoke, on } from '@/lib/api'
import { cn, formatBytes, pluralize } from '@/lib/utils'
import { ease, spring, springSoft } from '@/lib/motion'
import { Button, Chip, IconButton } from '@/components/ui/button'
import { Segmented, Tabs } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { Badge, EmptyState, ProgressBar, Skeleton, Spinner } from '@/components/ui/misc'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { useTransfers } from '@/stores/cluster'
import { toast } from '@/stores/toast'
import { Meter } from './hardware'

// ─── Helpers ─────────────────────────────────────────────────────────────────

const baseName = (n: string): string => n.split('/').pop() ?? n
const fileKey = (folder: string, name: string): string => `${folder}|${baseName(name).toLowerCase()}`
export const isActiveTransfer = (t: ModelTransfer): boolean => t.state === 'queued' || t.state === 'running' || t.state === 'paused'

/** "~40s", "~12 min", "~2 h 5 min". */
export function timeLeft(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec)) return ''
  if (sec < 60) return `~${Math.max(1, Math.round(sec))}s`
  if (sec < 90 * 60) return `~${Math.round(sec / 60)} min`
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  return `~${h} h${m ? ` ${m} min` : ''}`
}

export function transferText(t: ModelTransfer): string {
  const verb = t.kind === 'copy' ? 'Copying' : t.kind === 'fetch' ? 'Copying to this PC' : 'Downloading there'
  switch (t.state) {
    case 'running':
      return [t.note ?? verb, `${formatBytes(t.done)} of ${formatBytes(t.total)}`, t.speed ? `${formatBytes(t.speed)}/s` : '', t.eta ? `${timeLeft(t.eta)} left` : ''].filter(Boolean).join(' · ')
    case 'queued':
      return [t.note ?? 'Queued', t.eta ? `${timeLeft(t.eta)}` : ''].filter(Boolean).join(' · ')
    case 'paused':
      return t.note ?? 'Paused'
    case 'done':
      return t.note ?? (t.kind === 'copy' ? 'Copied' : t.kind === 'fetch' ? 'Copied to this PC' : 'Downloaded')
    case 'canceled':
      return 'Canceled'
    default:
      return t.error ?? 'Failed'
  }
}

const KINDS: Record<string, { label: string; icon: ReactNode }> = {
  image: { label: 'Images', icon: <ImageIcon /> },
  video: { label: 'Video', icon: <Clapperboard /> },
  audio: { label: 'Music & sound', icon: <AudioLines /> },
  voice: { label: 'Voice', icon: <AudioLines /> },
  '': { label: 'Other', icon: <Boxes /> }
}
const kindMeta = (k: string): { label: string; icon: ReactNode } => KINDS[k] ?? KINDS['']

/** Queue an install on a node and say what happens. */
export async function installOnNode(nodeId: string, nodeName: string, req: NodeInstallRequest): Promise<boolean> {
  try {
    const started = await invoke('cluster:nodeInstall', nodeId, req)
    if (!started.length) {
      toast.info('Nothing to transfer', `${nodeName} already has these files, or they're on their way.`)
      return false
    }
    const copies = started.filter((t) => t.kind === 'copy')
    const dls = started.filter((t) => t.kind === 'download')
    const size = (l: ModelTransfer[]): string => formatBytes(l.reduce((n, t) => n + t.total, 0))
    const parts = [copies.length ? `copying ${pluralize(copies.length, 'file')} (${size(copies)}) from this PC` : '', dls.length ? `downloading ${pluralize(dls.length, 'file')} (${size(dls)}) there` : ''].filter(Boolean)
    const text = parts.join(', and ')
    toast.success(`Installing on ${nodeName}`, text.charAt(0).toUpperCase() + text.slice(1) + '.')
    return true
  } catch (err) {
    toast.error(`Couldn't install on ${nodeName}`, errorText(err))
    return false
  }
}

/** A node's models view, reloaded when its files change. */
export function useNodeModels(nodeId: string | null | undefined): { view: NodeModelsView | null; error?: string; loading: boolean; reload: (fresh?: boolean) => void } {
  const [view, setView] = useState<NodeModelsView | null>(null)
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  const reload = useCallback(
    (fresh = false) => {
      if (!nodeId) return
      const n = ++seq.current
      setLoading(true)
      invoke('cluster:nodeModels', nodeId, fresh)
        .then((v) => {
          if (n !== seq.current) return
          setView(v)
          setError(undefined)
        })
        .catch((err) => n === seq.current && setError(errorText(err)))
        .finally(() => n === seq.current && setLoading(false))
    },
    [nodeId]
  )
  useEffect(() => {
    setView(null)
    setError(undefined)
    reload(true)
  }, [nodeId, reload])
  useEffect(() => {
    if (!nodeId) return
    let t: ReturnType<typeof setTimeout> | undefined
    const off = on('cluster:nodeModels', (e) => {
      if (e.nodeId !== nodeId) return
      clearTimeout(t)
      t = setTimeout(() => reload(true), 400)
    })
    return () => {
      clearTimeout(t)
      off()
    }
  }, [nodeId, reload])
  return { view, error, loading, reload }
}

/** What a recipe (or catalog entry) needs on a node; follows its files. */
export function useNodePlan(nodeId: string | undefined, recipeId: string | undefined, entryId: string | undefined): { plan: NodePlan | null; error?: string; reload: () => void } {
  const [plan, setPlan] = useState<NodePlan | null>(null)
  const [error, setError] = useState<string>()
  const reload = useCallback(() => {
    if (!nodeId || (!recipeId && !entryId)) return
    invoke('cluster:nodePlan', nodeId, recipeId ?? '', entryId)
      .then((p) => {
        setPlan(p)
        setError(undefined)
      })
      .catch((err) => setError(errorText(err)))
  }, [nodeId, recipeId, entryId])
  useEffect(() => {
    setPlan(null)
    setError(undefined)
    reload()
  }, [reload])
  useEffect(() => {
    if (!nodeId) return
    return on('cluster:nodeModels', (e) => {
      if (e.nodeId === nodeId) reload()
    })
  }, [nodeId, reload])
  return { plan: nodeId ? plan : null, error, reload }
}

// ─── Small pieces ────────────────────────────────────────────────────────────

export function TransferRow({ t, className }: { t: ModelTransfer; className?: string }): React.JSX.Element {
  const active = isActiveTransfer(t)
  const retry = t.state === 'error' || t.state === 'paused' || t.state === 'canceled'
  return (
    <motion.div layout="position" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 16 }} transition={spring} className={cn('rounded-xl border border-line bg-white/[0.02] px-3 py-2.5', className)}>
      <div className="flex items-center gap-2.5">
        <span
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-lg border [&>svg]:size-3.5',
            t.state === 'done' ? 'border-success/25 bg-success/10 text-success' : t.state === 'error' ? 'border-danger/25 bg-danger/10 text-danger' : 'border-line bg-white/[0.04] text-fg-2'
          )}
        >
          {t.state === 'done' ? <Check /> : t.state === 'error' ? <AlertTriangle /> : t.kind === 'download' ? <ArrowDownToLine /> : <Copy />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium" title={t.name}>
            {t.name}
          </div>
          <div className={cn('truncate text-[11px] tabular-nums', t.state === 'error' ? 'text-danger' : 'text-fg-3')} title={t.error ?? t.note}>
            {folderLabel(t.folder)} · {transferText(t)}
          </div>
        </div>
        {retry && (
          <Button size="xs" icon={<RotateCcw className="size-3" />} className="max-md:h-8" onClick={() => invoke('cluster:retryTransfer', t.id).catch((e) => toast.error('Retry', errorText(e)))}>
            {(t.kind === 'copy' || t.kind === 'fetch') && t.done > 0 && t.state !== 'canceled' ? 'Resume' : 'Retry'}
          </Button>
        )}
        {active && (
          <IconButton label="Cancel" size="xs" className="max-md:size-8" onClick={() => void invoke('cluster:cancelTransfer', t.id)}>
            <X className="size-3.5" />
          </IconButton>
        )}
      </div>
      {active && <ProgressBar className="mt-2" value={t.total ? t.done / t.total : undefined} />}
    </motion.div>
  )
}

const HOW: Record<NodePlanFile['how'], { icon: ReactNode; tone: 'success' | 'default' | 'accent' | 'warning' }> = {
  'on-node': { icon: <Check />, tone: 'success' },
  copy: { icon: <Copy />, tone: 'default' },
  download: { icon: <ArrowDownToLine />, tone: 'accent' },
  none: { icon: <AlertTriangle />, tone: 'warning' }
}

/** The files of a plan: there already, copied from here, downloaded there, or nowhere to get. */
export function PlanFiles({ plan, nodeName, transfers, only }: { plan: NodePlan; nodeName: string; transfers: ModelTransfer[]; only?: 'missing' }): React.JSX.Element {
  const byId = new Map(transfers.map((t) => [t.id, t]))
  const files = only === 'missing' ? plan.files.filter((f) => f.how !== 'on-node') : plan.files
  return (
    <div className="divide-y divide-line rounded-xl border border-line px-3">
      {files.map((f) => {
        const t = f.transferId ? byId.get(f.transferId) : undefined
        const how = HOW[f.how]
        const label = f.how === 'on-node' ? `On ${nodeName}` : f.how === 'copy' ? 'Copy from this PC' : f.how === 'download' ? 'Download there' : 'No source'
        return (
          <div key={`${f.folder}/${f.name}`} className="flex items-start gap-3 py-2">
            <span
              className={cn(
                'mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg border [&>svg]:size-3.5',
                how.tone === 'success' ? 'border-success/25 bg-success/10 text-success' : how.tone === 'warning' ? 'border-warning/25 bg-warning/10 text-warning' : 'border-line bg-white/[0.04] text-fg-2'
              )}
            >
              {how.icon}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="min-w-0 truncate text-[12.5px] font-medium" title={f.name}>
                  {baseName(f.name)}
                </span>
                {!t && (
                  <Badge tone={how.tone} className="shrink-0 max-md:hidden">
                    {label}
                  </Badge>
                )}
              </div>
              <div className="mt-0.5 truncate text-[11px] text-fg-3" title={t ? transferText(t) : undefined}>
                {t ? transferText(t) : [f.label !== f.folder ? f.label : '', folderLabel(f.folder), f.size ? formatBytes(f.size) : ''].filter(Boolean).join(' · ')}
              </div>
              {t && isActiveTransfer(t) && <ProgressBar className="mt-1.5" value={t.total ? t.done / t.total : undefined} />}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function planProgress(plan: NodePlan, transfers: ModelTransfer[]): { active: ModelTransfer[]; pct?: number } {
  const ids = new Set(plan.files.map((f) => f.transferId).filter(Boolean))
  const active = transfers.filter((t) => ids.has(t.id) && isActiveTransfer(t))
  const total = active.reduce((n, t) => n + t.total, 0)
  return { active, pct: total ? active.reduce((n, t) => n + t.done, 0) / total : undefined }
}

/** Needs in words: "Needs 3 files — copy 8.2 GB (~2 min), download 4 GB". */
export function planSummary(plan: NodePlan): string {
  const missing = plan.files.filter((f) => f.how !== 'on-node')
  if (!missing.length) return `${pluralize(plan.files.length, 'file')} · ${formatBytes(plan.files.reduce((n, f) => n + f.size, 0))}`
  const parts = [plan.copyBytes ? `copy ${formatBytes(plan.copyBytes)}${plan.copyEta ? ` (${timeLeft(plan.copyEta)})` : ''}` : '', plan.downloadBytes ? `download ${formatBytes(plan.downloadBytes)}` : '', plan.unknown.length ? `no source for ${plan.unknown.join(', ')}` : ''].filter(Boolean)
  return `Needs ${pluralize(missing.length, 'file')} — ${parts.join(', ')}`
}

/** One feature (recipe) on a node: ready, or what it needs with one button that installs it all. */
export function FeatureCard({ plan, nodeName, transfers, compact, quiet, onInstalled }: { plan: NodePlan; nodeName: string; transfers: ModelTransfer[]; compact?: boolean; quiet?: boolean; onInstalled?: () => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(!compact)
  const kind = kindMeta(plan.kind)
  const { active, pct } = planProgress(plan, transfers)
  const installable = plan.files.some((f) => (f.how === 'copy' || f.how === 'download') && !f.transferId)
  const canDownloadAll = plan.files.some((f) => f.how === 'copy' && f.canDownload && !f.transferId)
  const install = async (download?: boolean): Promise<void> => {
    setBusy(true)
    const ok = await installOnNode(plan.nodeId, nodeName, { recipeId: plan.recipeId || undefined, entryId: plan.recipeId ? undefined : plan.entryId, download })
    setBusy(false)
    if (ok) onInstalled?.()
  }
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={springSoft} layout="position" className={cn('rounded-2xl border border-line bg-white/[0.02]', compact ? 'p-3' : 'p-3.5')}>
      <div className="flex items-center gap-3 max-md:flex-wrap">
        <span className={cn('grid size-9 shrink-0 place-items-center rounded-xl [&>svg]:size-4', plan.ready ? 'bg-grad text-white' : 'border border-line bg-white/[0.04] text-fg-2')}>{kind.icon}</span>
        <button className="min-w-0 flex-1 text-left max-md:basis-[calc(100%-3rem)]" onClick={() => !plan.ready && setOpen((o) => !o)}>
          <div className="flex items-center gap-1.5 text-[13px] font-semibold">
            <span className="truncate">{plan.name}</span>
            {!plan.ready && <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-300', open && 'rotate-180')} />}
          </div>
          <div className={cn('truncate text-[11.5px]', plan.unknown.length && !plan.ready ? 'text-warning' : 'text-fg-3')}>
            {active.length ? `${active.length === 1 ? transferText(active[0]) : `${pluralize(active.length, 'transfer')} · ${Math.round((pct ?? 0) * 100)}%`}` : planSummary(plan)}
          </div>
        </button>
        {plan.ready ? (
          <Badge tone="success" className="max-md:ml-12">
            <Check className="size-2.5" /> Ready on {nodeName}
          </Badge>
        ) : active.length && !installable ? (
          <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-accent tabular-nums max-md:ml-12">
            <Spinner className="size-3" /> {pct !== undefined ? `${Math.round(pct * 100)}%` : 'Queued'}
          </span>
        ) : installable ? (
          <div className="flex items-center gap-1.5 max-md:ml-12">
            {canDownloadAll && !compact && (
              <Tooltip content={`Let ${nodeName} download everything itself instead of copying from this PC`}>
                <Button size="sm" variant="ghost" className="max-md:h-9" icon={<ArrowDownToLine className="size-3.5" />} disabled={busy} onClick={() => void install(true)}>
                  Download there
                </Button>
              </Tooltip>
            )}
            <Button size="sm" variant={quiet ? 'secondary' : 'primary'} className="max-md:h-9" loading={busy} icon={plan.downloadBytes && !plan.copyBytes ? <ArrowDownToLine className="size-3.5" /> : <Copy className="size-3.5" />} onClick={() => void install()}>
              {compact ? `Install on ${nodeName}` : 'Install everything it needs'}
            </Button>
          </div>
        ) : null}
      </div>
      <AnimatePresence initial={false}>
        {!plan.ready && open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="pt-2.5">
              <PlanFiles plan={plan} nodeName={nodeName} transfers={transfers} only="missing" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {active.length > 0 && pct !== undefined && (plan.ready || !open) && <ProgressBar className="mt-2.5" value={pct} />}
    </motion.div>
  )
}

// ─── Tabs ────────────────────────────────────────────────────────────────────

function ByFeature({ view, transfers, reload }: { view: NodeModelsView; transfers: ModelTransfer[]; reload: () => void }): React.JSX.Element {
  const [more, setMore] = useState(false)
  const order = ['image', 'video', 'audio', 'voice', '']
  const used = view.features.filter((f) => f.onThisPc || f.ready)
  const other = view.features.filter((f) => !f.onThisPc && !f.ready)
  const groups = order.map((k) => ({ k, list: used.filter((f) => (order.includes(f.kind) ? f.kind : '') === k).sort((a, b) => Number(a.ready) - Number(b.ready) || a.name.localeCompare(b.name)) })).filter((g) => g.list.length)
  return (
    <div className="space-y-5">
      {!groups.length && <EmptyState className="py-10" icon={<Sparkles />} title="Nothing set up here yet" body="Features show here once this PC has their models — or install them on this PC's Models page first." />}
      {groups.map((g) => (
        <section key={g.k} className="space-y-2">
          <div className="label-caps flex items-center gap-1.5 [&>svg]:size-3">
            {kindMeta(g.k).icon} {kindMeta(g.k).label}
          </div>
          <div className="space-y-2">
            {g.list.map((p) => (
              <FeatureCard key={p.recipeId} plan={p} nodeName={view.nodeName} transfers={transfers} onInstalled={reload} />
            ))}
          </div>
        </section>
      ))}
      {other.length > 0 && (
        <section className="space-y-2">
          <button className="label-caps flex items-center gap-1.5 hover:text-fg-2" onClick={() => setMore((m) => !m)}>
            <ChevronDown className={cn('size-3 transition-transform duration-300', more && 'rotate-180')} />
            Not set up on this PC either · {other.length}
          </button>
          <AnimatePresence initial={false}>
            {more && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="space-y-2 overflow-hidden">
                {other.map((p) => (
                  <FeatureCard key={p.recipeId} plan={p} nodeName={view.nodeName} transfers={transfers} compact quiet onInstalled={reload} />
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </section>
      )}
    </div>
  )
}

const STATUS_ICON: Record<NodeFileStatus, ReactNode> = { both: <Check />, local: <Monitor />, node: <Server /> }

function FileRow({ row, view, transfer, onRemove }: { row: NodeModelRow; view: NodeModelsView; transfer?: ModelTransfer; onRemove: (r: NodeModelRow) => void }): React.JSX.Element {
  const [busy, setBusy] = useState<'copy' | 'download' | null>(null)
  const node = view.nodeName
  const act = async (how: 'copy' | 'download'): Promise<void> => {
    setBusy(how)
    await installOnNode(view.nodeId, node, { files: [{ folder: row.folder, name: row.name, how }] })
    setBusy(null)
  }
  const size = row.status === 'both' && row.differs ? `${formatBytes(row.localSize)} here · ${formatBytes(row.nodeSize)} there` : formatBytes(row.localSize ?? row.nodeSize)
  const sub = [folderLabel(row.folder), row.nodeSize === 0 && row.status === 'node' ? '' : size, row.usedBy.length ? row.usedBy.map((u) => u.name).join(', ') : ''].filter(Boolean).join(' · ')
  const active = transfer && isActiveTransfer(transfer)
  return (
    <div className="flex items-center gap-3 border-b border-line/60 px-3.5 py-2.5 last:border-b-0 hover:bg-white/[0.02] max-md:flex-wrap max-md:px-3">
      <Tooltip content={row.status === 'both' ? `On this PC and ${node}` : row.status === 'local' ? 'Only on this PC' : `Only on ${node}`}>
        <span
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-lg border [&>svg]:size-3.5',
            row.status === 'both' ? 'border-success/25 bg-success/10 text-success' : row.status === 'local' ? 'border-line bg-white/[0.04] text-fg-2' : 'border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] text-accent'
          )}
        >
          {STATUS_ICON[row.status]}
        </span>
      </Tooltip>
      <div className="min-w-0 flex-1 max-md:basis-[calc(100%-2.5rem)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-[12.5px] font-medium" title={row.name}>
            {baseName(row.name)}
          </span>
          {row.differs && <Badge tone="warning">Different size</Badge>}
          {row.partial !== undefined && !active && <Badge tone="warning">Interrupted · {row.localSize ? Math.round((row.partial / row.localSize) * 100) : 0}%</Badge>}
        </div>
        <div className="mt-0.5 truncate text-[11px] text-fg-3" title={sub}>
          {active ? transferText(transfer) : sub}
        </div>
        {active && <ProgressBar className="mt-1.5" value={transfer.total ? transfer.done / transfer.total : undefined} />}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-md:ml-10">
        {active ? (
          <IconButton label="Cancel" size="xs" className="max-md:size-8" onClick={() => void invoke('cluster:cancelTransfer', transfer.id)}>
            <X className="size-3.5" />
          </IconButton>
        ) : row.status === 'local' ? (
          <>
            <Button size="xs" className="max-md:h-8" icon={<Copy className="size-3" />} loading={busy === 'copy'} disabled={!view.online || !!busy} onClick={() => void act('copy')}>
              {row.partial !== undefined ? 'Resume copy' : 'Copy'}
            </Button>
            {row.downloadable && view.supported && (
              <Button size="xs" variant="ghost" className="max-md:h-8" icon={<ArrowDownToLine className="size-3" />} loading={busy === 'download'} disabled={!view.online || !!busy} onClick={() => void act('download')}>
                Download there
              </Button>
            )}
          </>
        ) : (
          view.supported && (
            <IconButton label={`Remove from ${node}`} size="xs" className="hover:text-danger max-md:size-8" disabled={!view.online} onClick={() => onRemove(row)}>
              <Trash2 className="size-3.5" />
            </IconButton>
          )
        )}
      </div>
    </div>
  )
}

function Files({ view, transfers }: { view: NodeModelsView; transfers: ModelTransfer[] }): React.JSX.Element {
  const [q, setQ] = useState('')
  const [status, setStatus] = useState<'all' | NodeFileStatus>('all')
  const [folder, setFolder] = useState('all')
  const [limit, setLimit] = useState(150)
  const [confirm, setConfirm] = useState<NodeModelRow | null>(null)
  const [removing, setRemoving] = useState(false)
  useEffect(() => setLimit(150), [q, status, folder])
  const active = useMemo(() => new Map(transfers.filter(isActiveTransfer).map((t) => [fileKey(t.folder, t.name), t])), [transfers])
  const inStatus = view.rows.filter((r) => status === 'all' || r.status === status)
  const t = q.trim().toLowerCase()
  const list = inStatus.filter((r) => (folder === 'all' || r.folder === folder) && (!t || `${r.name} ${folderLabel(r.folder)} ${r.usedBy.map((u) => u.name).join(' ')}`.toLowerCase().includes(t)))
  const count = (s: NodeFileStatus): number => view.rows.filter((r) => r.status === s).length
  const folders = MODEL_FOLDERS.map((f) => ({ ...f, n: inStatus.filter((r) => r.folder === f.key).length })).filter((f) => f.n)

  const remove = async (): Promise<void> => {
    if (!confirm) return
    setRemoving(true)
    try {
      await invoke('cluster:nodeRemove', view.nodeId, confirm.folder, confirm.nodeName ?? confirm.name)
      toast.success(`Removed from ${view.nodeName}`, `${baseName(confirm.name)} was deleted there.`)
      setConfirm(null)
    } catch (err) {
      toast.error('Could not remove it', errorText(err))
    } finally {
      setRemoving(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchField value={q} onChange={setQ} placeholder="Search files or features…" className="w-[250px] max-md:w-full" />
        <Segmented
          size="sm"
          value={status}
          onChange={setStatus}
          className="max-md:w-full max-md:overflow-x-auto"
          items={[
            { value: 'all', label: 'All', count: view.rows.length },
            { value: 'both', label: 'On both', count: count('both') },
            { value: 'local', label: 'Only here', count: count('local') },
            { value: 'node', label: `Only on ${view.nodeName}`, count: count('node') }
          ]}
        />
      </div>
      {folders.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          <Chip active={folder === 'all'} onClick={() => setFolder('all')} className="max-md:h-8">
            All types
          </Chip>
          {folders.map((f) => (
            <Chip key={f.key} active={folder === f.key} onClick={() => setFolder(f.key)} className="max-md:h-8">
              {f.label} <span className="text-fg-3 tabular-nums">{f.n}</span>
            </Chip>
          ))}
        </div>
      )}
      <div className="overflow-hidden rounded-2xl border border-line">
        {!list.length ? (
          <EmptyState className="py-10" icon={<Boxes />} title={t || folder !== 'all' || status !== 'all' ? 'No matches' : 'No model files'} body={t ? 'Try another search.' : undefined} />
        ) : (
          <>
            {list.slice(0, limit).map((r) => (
              <FileRow key={`${r.status}:${r.folder}/${r.name}`} row={r} view={view} transfer={active.get(fileKey(r.folder, r.name))} onRemove={setConfirm} />
            ))}
            {list.length > limit && (
              <button className="w-full px-4 py-2.5 text-[12px] font-medium text-fg-3 hover:bg-white/[0.03] hover:text-fg" onClick={() => setLimit((l) => l + 300)}>
                Show {Math.min(300, list.length - limit)} more of {list.length - limit}
              </button>
            )}
          </>
        )}
      </div>
      <Dialog
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        width={460}
        title={`Remove from ${view.nodeName}?`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={removing} icon={<Trash2 className="size-3.5" />} onClick={() => void remove()}>
              Delete there
            </Button>
          </>
        }
      >
        {confirm && (
          <div className="space-y-3 p-5 text-[12.5px] leading-relaxed text-fg-2">
            <div>
              <div className="font-semibold break-all text-fg">{baseName(confirm.name)}</div>
              <div className="mt-0.5 text-[11.5px] text-fg-3">
                {folderLabel(confirm.folder)}
                {confirm.nodeSize ? ` · ${formatBytes(confirm.nodeSize)}` : ''}
              </div>
            </div>
            <p>It's deleted for good on {view.nodeName} — model files skip the Trash.{confirm.status === 'both' ? ' The copy on this PC stays.' : ''}</p>
            {confirm.usedBy.some((u) => u.id !== 'loras') && (
              <p className="rounded-xl border border-warning/25 bg-warning/[0.07] p-3 text-[12px]">
                <b className="text-warning">In use:</b> {view.nodeName} can't run {confirm.usedBy.filter((u) => u.id !== 'loras').map((u) => u.name).join(', ')} without it.
              </p>
            )}
          </div>
        )}
      </Dialog>
    </div>
  )
}

function Transfers({ transfers }: { transfers: ModelTransfer[] }): React.JSX.Element {
  if (!transfers.length) return <EmptyState className="py-10" icon={<Network />} title="No transfers yet" body="Copies from this PC and downloads on that PC show here with their speed and time left." />
  return (
    <div className="space-y-2">
      <AnimatePresence initial={false}>
        {transfers.map((t) => (
          <TransferRow key={t.id} t={t} />
        ))}
      </AnimatePresence>
    </div>
  )
}

// ─── Dialog ──────────────────────────────────────────────────────────────────

type Tab = 'features' | 'files' | 'transfers'

export function NodeModelsDialog({ node, onClose }: { node: { id: string; name: string } | null; onClose: () => void }): React.JSX.Element {
  const { view, error, loading, reload } = useNodeModels(node?.id)
  const transfers = useTransfers(node?.id)
  const [tab, setTab] = useState<Tab>('features')
  useEffect(() => {
    if (node) setTab('features')
  }, [node?.id])
  const running = transfers.filter(isActiveTransfer)
  const notReady = view?.features.filter((f) => f.onThisPc && !f.ready).length ?? 0
  const name = view?.nodeName ?? node?.name ?? ''

  return (
    <Dialog
      open={!!node}
      onOpenChange={(o) => !o && onClose()}
      width={880}
      title={
        <span className="flex items-center gap-2.5">
          <span className="grid size-7 place-items-center rounded-lg bg-grad text-white">
            <Boxes className="size-3.5" />
          </span>
          Models on {name}
        </span>
      }
      description="Everything in its models folders next to this PC’s. Copy over your network, or let it download."
      headerAction={
        <Tooltip content="Read its folders again">
          <IconButton label="Refresh" size="sm" onClick={() => reload(true)} disabled={loading}>
            {loading ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
          </IconButton>
        </Tooltip>
      }
    >
      <div className="min-w-0 space-y-4 p-5 max-md:px-4">
        {error && !view && <div className="rounded-xl border border-danger/25 bg-danger/10 p-3 text-[12px] text-danger">{error}</div>}
        {!view && !error && (
          <div className="space-y-2">
            <Skeleton className="h-12" />
            <Skeleton className="h-20" />
            <Skeleton className="h-20" />
          </div>
        )}
        {view && (
          <>
            <div className="flex flex-wrap items-stretch gap-2">
              {view.drives.map((d) => (
                <div key={d.root} className="flex min-w-[220px] flex-1 items-center gap-3 rounded-xl border border-line bg-white/[0.02] px-3 py-2 max-md:min-w-0 max-md:basis-full">
                  <HardDrive className="size-4 shrink-0 text-fg-3" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="truncate font-medium text-fg-2">
                        {d.root}
                        {d.home ? ' · new models go here' : ''}
                      </span>
                      <span className="shrink-0 text-fg-3 tabular-nums">{formatBytes(d.free)} free</span>
                    </div>
                    <Meter className="mt-1.5" value={d.total ? 1 - d.free / d.total : 0} tone={d.home ? 'grad' : 'soft'} />
                  </div>
                </div>
              ))}
              {view.copySpeed ? (
                <div className="flex items-center gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2 text-[11.5px] text-fg-2 max-md:basis-full">
                  <Network className="size-4 text-fg-3" /> Copies run at ~{formatBytes(view.copySpeed)}/s
                </div>
              ) : null}
            </div>

            {!view.online && (
              <div className="flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning/[0.07] p-3 text-[12px] text-fg-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" /> {view.nodeName} is offline — this is what it had when it was last connected.
              </div>
            )}
            {view.online && !view.supported && (
              <div className="flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning/[0.07] p-3 text-[12px] text-fg-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" /> {view.nodeName} runs an older Stitch: it takes copies from this PC, but can’t report sizes, download or remove models. Update Stitch there to manage everything from here.
              </div>
            )}

            <Tabs
              value={tab}
              onChange={setTab}
              className="max-md:overflow-x-auto"
              items={[
                { value: 'features', label: 'By feature', icon: <Sparkles />, count: notReady || undefined },
                { value: 'files', label: 'Files', icon: <Boxes />, count: view.rows.length },
                { value: 'transfers', label: 'Transfers', icon: <Network />, count: running.length || undefined }
              ]}
            />
            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.22, ease }}>
                {tab === 'features' ? <ByFeature view={view} transfers={transfers} reload={() => reload()} /> : tab === 'files' ? <Files view={view} transfers={transfers} /> : <Transfers transfers={transfers} />}
              </motion.div>
            </AnimatePresence>

            <p className="flex items-start gap-2 text-[11.5px] leading-relaxed text-fg-3">
              <Info className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Text models (GGUF) stay on this PC — when the text engine uses {view.nodeName}’s GPUs, llama.cpp streams the layers there. The voice engine always runs on this PC. Removed files are deleted there at once.
              </span>
            </p>
          </>
        )}
      </div>
    </Dialog>
  )
}

/** GPU page: a workload assigned to a node GPU whose models aren't all there yet. */
export function NodeModelNeeds({ nodeId, nodeName, kinds, onManage }: { nodeId: string; nodeName: string; kinds: { kind: string; pinned: boolean }[]; onManage: () => void }): React.JSX.Element | null {
  const { view, reload } = useNodeModels(nodeId)
  const transfers = useTransfers(nodeId)
  if (!view) return null
  const wanted = new Map(kinds.map((k) => [k.kind, k.pinned]))
  const needs = view.features.filter((f) => wanted.has(f.kind) && f.onThisPc && !f.ready)
  const pinned = kinds.filter((k) => k.pinned).map((k) => ({ image: 'image', video: 'video', audio: 'music and sound' })[k.kind] ?? k.kind)
  if (!needs.length) {
    const ready = view.features.filter((f) => wanted.has(f.kind) && f.ready).length
    if (!ready) return null
    return (
      <div className="mt-3 flex items-center gap-2 text-[12px] text-fg-2">
        <Check className="size-3.5 text-success" /> {nodeName} has the models for everything this PC runs there.
      </div>
    )
  }
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease }} className="mt-4 space-y-3 rounded-2xl border border-warning/25 bg-warning/[0.05] p-4 max-md:p-3.5">
      <div className="flex items-start gap-3 max-md:flex-wrap">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">
            {nodeName} is missing models for {pluralize(needs.length, 'feature')}
          </div>
          <p className="mt-0.5 text-[12px] leading-relaxed text-fg-2">
            {pinned.length
              ? `Its GPU takes all ${pinned.join(' and ')} jobs: these wait until their files are there.`
              : `Until they're there, these jobs run on this PC's GPUs instead.`}{' '}
            Copy them over your network, or let {nodeName} download them.
          </p>
        </div>
        <Button size="sm" variant="ghost" className="max-md:ml-7 max-md:h-9" icon={<Boxes className="size-3.5" />} onClick={onManage}>
          Manage models
        </Button>
      </div>
      <div className="space-y-2">
        {needs.map((p) => (
          <FeatureCard key={p.recipeId} plan={p} nodeName={nodeName} transfers={transfers} compact onInstalled={() => reload()} />
        ))}
      </div>
    </motion.div>
  )
}
