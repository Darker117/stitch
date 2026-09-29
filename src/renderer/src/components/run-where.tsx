// Where a generation runs when linked PCs take part (Settings → GPUs), and whether that system has the recipe's
// files and the ones the user picked (checkpoint, diffusion model, LoRAs, VAE, upscaler). One status line and
// the same actions under every model / recipe picker: Copy from this PC (size + time at the measured network
// speed) · Download on <PC> (the catalog file, or the Civitai version this PC's copy came from) · Run on this PC
// instead (one job). Work that only this PC runs shows nothing here — "Download model" / "Install missing" apply.
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowDownToLine, Check, Copy, Monitor, Server, X } from 'lucide-react'
import type { NodePlanFile, RunAvailability } from '@shared/cluster-models'
import type { LoraRef, RecipeInfo } from '@shared/types'
import { errorText, invoke, on } from '@/lib/api'
import { cn, formatBytes, pluralize } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { ProgressBar } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useTransfers } from '@/stores/cluster'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'

export type ChosenFile = { folder: string; name: string }

const baseName = (n: string): string => n.split('/').pop() ?? n
const MODEL_FILE = /\.(safetensors|gguf|ckpt|pt|pth|bin|sft)$/i

/** The model files a job of this recipe loads by the user's choice (model / upscaler / LoRA params). */
export function chosenFiles(recipe: RecipeInfo | undefined, values: Record<string, unknown>): ChosenFile[] {
  const out: ChosenFile[] = []
  for (const spec of recipe?.params ?? []) {
    const v = values[spec.key]
    if ((spec.type === 'model' || spec.type === 'upscaler') && spec.folder && typeof v === 'string' && MODEL_FILE.test(v)) out.push({ folder: spec.folder, name: v })
    else if (spec.type === 'lora' && typeof v === 'string' && v) out.push({ folder: spec.folder ?? 'loras', name: v })
    else if (spec.type === 'loras' && Array.isArray(v)) {
      for (const l of v as (LoraRef & { enabled?: boolean })[]) if (l?.name && l.enabled !== false && l.strength !== 0) out.push({ folder: 'loras', name: l.name })
    }
  }
  return out
}

/** Files for surfaces with their own model / LoRA fields (story settings, cover studio, extend). */
export function pickedFiles(recipe: RecipeInfo | undefined, model?: string, loras?: LoraRef[]): ChosenFile[] {
  const modelSpec = recipe?.params.find((p) => p.type === 'model' && p.key === 'model')
  return [...(model && modelSpec?.folder ? [{ folder: modelSpec.folder, name: model }] : []), ...(loras ?? []).filter((l) => l?.name && l.strength !== 0).map((l) => ({ folder: 'loras', name: l.name }))]
}

/** A recipe option's hint when a linked PC that runs it lacks its files ("Not on Studio PC"). */
export function runHint(r: RecipeInfo): string | undefined {
  return r.runs?.blocked ? `Not on ${r.runs.blocked.nodeName}` : undefined
}

/** A recipe or its picked files, on the system its kind of job runs on. Null while it's this PC's work only. */
export function useRunAvailability(recipeId: string | undefined, files?: ChosenFile[]): RunAvailability | null {
  const runs = useGen((s) => (recipeId ? s.recipes.find((r) => r.id === recipeId)?.runs : undefined))
  const [a, setA] = useState<RunAvailability | null>(null)
  const transfers = useTransfers()
  const filesKey = JSON.stringify(files ?? [])
  const runsKey = JSON.stringify(runs ?? null)
  // Re-check when a transfer finishes (not on every progress tick).
  const doneKey = transfers.filter((t) => t.state === 'done').length
  const [tick, setTick] = useState(0)
  useEffect(() => on('cluster:nodeModels', () => setTick((x) => x + 1)), [])
  const seq = useRef(0)
  useEffect(() => {
    if (!recipeId || !runs) {
      setA(null)
      return
    }
    const n = ++seq.current
    const t = setTimeout(() => {
      invoke('cluster:availability', { recipeId, files: JSON.parse(filesKey) as ChosenFile[] })
        .then((v) => n === seq.current && setA(v))
        .catch(() => n === seq.current && setA(null))
    }, 180)
    return () => clearTimeout(t)
  }, [recipeId, runsKey, filesKey, doneKey, tick])
  return runs ? a : null
}

/** "Next job runs on this PC" for a recipe (armed until that job is sent). */
export function useRunHereArmed(recipeId: string | undefined): [boolean, (on: boolean) => void] {
  const armed = useGen((s) => (recipeId ? !!s.runHere[recipeId] : false))
  const set = useGen((s) => s.setRunHere)
  return [armed, (v) => recipeId && set(recipeId, v)]
}

function Row({ f, nodeName }: { f: NodePlanFile; nodeName: string }): React.JSX.Element {
  return (
    <div className="flex min-w-0 items-center gap-2 text-[11.5px]">
      <span className={cn('grid size-5 shrink-0 place-items-center rounded-md [&>svg]:size-3', f.how === 'none' ? 'bg-warning/10 text-warning' : 'bg-white/[0.06] text-fg-2')}>
        {f.how === 'copy' ? <Copy /> : f.how === 'download' ? <ArrowDownToLine /> : <AlertTriangle />}
      </span>
      <span className="min-w-0 flex-1 truncate text-fg-2" title={f.name}>
        {baseName(f.name)}
      </span>
      <span className="shrink-0 text-fg-3 tabular-nums">{f.how === 'none' ? `not on this PC or ${nodeName}` : f.size ? formatBytes(f.size) : ''}</span>
    </div>
  )
}

/**
 * The status + actions under a picker. `label` names what's picked ("Anima", "this LoRA") in the headline;
 * `compact` fits recipe cards and node cards.
 */
export function RunWhere({
  recipeId,
  files,
  compact,
  className,
  label,
  availability
}: {
  recipeId: string | undefined
  files?: ChosenFile[]
  compact?: boolean
  className?: string
  label?: string
  /** Already fetched by the parent (it also feeds `RunMissingContext`). */
  availability?: RunAvailability | null
}): React.JSX.Element | null {
  const fetched = useRunAvailability(availability === undefined ? recipeId : undefined, files)
  const a = availability === undefined ? fetched : availability
  const recipe = useGen((s) => s.recipes.find((r) => r.id === recipeId))
  const [armed, setArmed] = useRunHereArmed(recipeId)
  const transfers = useTransfers(a?.node?.id)
  const [busy, setBusy] = useState<'copy' | 'download' | null>(null)
  const [open, setOpen] = useState(!compact)
  const active = useMemo(() => {
    const ids = new Set((a?.files ?? []).map((f) => f.transferId).filter(Boolean))
    return transfers.filter((t) => ids.has(t.id) && (t.state === 'queued' || t.state === 'running' || t.state === 'paused'))
  }, [a, transfers])
  if (!a || a.local) return null
  if (a.ready) {
    // Say where it runs when that's a linked PC.
    const onNode = a.on.filter((n) => n !== 'This PC')
    if (!onNode.length || a.on.includes('This PC')) return null
    return (
      <div className={cn('flex items-center gap-1.5 text-[11px] text-fg-3', className)}>
        <Check className="size-3 text-success" /> Runs on {onNode.join(' or ')} — {files?.length ? 'its model and your picks are there' : 'its models are there'}
      </div>
    )
  }
  const node = a.node!
  const todo = a.files.filter((f) => !f.transferId)
  const copyable = todo.filter((f) => f.how === 'copy')
  const downloadable = todo.filter((f) => f.how === 'download' || f.canDownload)
  const none = a.files.filter((f) => f.how === 'none')
  const canCopy = node.online && copyable.length > 0
  const canDownloadAll = node.online && a.canDownload && todo.length > 0 && downloadable.length === todo.length && (copyable.length > 0 || !canCopy)
  const total = active.reduce((n, t) => n + t.total, 0)
  const pct = total ? active.reduce((n, t) => n + t.done, 0) / total : undefined
  const chosenMissing = (files ?? []).filter((f) => a.files.some((x) => x.folder === f.folder && baseName(x.name).toLowerCase() === baseName(f.name).toLowerCase()))
  const what = label ?? recipe?.name ?? 'This model'
  const headline =
    active.length > 0
      ? `Putting ${pluralize(active.length, 'file')} on ${node.name}`
      : chosenMissing.length === 1 && a.files.length === 1
        ? `${baseName(chosenMissing[0].name)} isn’t on ${node.name}`
        : `${what} isn’t ready on ${node.name}`
  const sub =
    active.length > 0
      ? `${Math.round((pct ?? 0) * 100)}%${active.length === 1 && active[0].eta ? ` · ${Math.max(1, Math.round(active[0].eta))}s left` : ''} — the job can start once they’re there`
      : !node.online
        ? `${node.name} is offline — its jobs wait for it`
        : `${node.name} runs these jobs (Settings → GPUs) and needs ${pluralize(a.files.length, 'file')} there`

  const install = async (how: 'copy' | 'download'): Promise<void> => {
    setBusy(how)
    try {
      const items = todo.filter((f) => f.how !== 'none').map((f) => ({ folder: f.folder, name: f.name, how: how === 'download' && (f.canDownload || f.how === 'download') ? ('download' as const) : f.how === 'copy' ? ('copy' as const) : ('download' as const) }))
      const started = await invoke('cluster:nodeInstall', node.id, { files: items })
      if (started.length) {
        const c = started.filter((t) => t.kind === 'copy').length
        const d = started.length - c
        toast.success(`Putting it on ${node.name}`, [c ? `copying ${pluralize(c, 'file')} from this PC` : '', d ? `downloading ${pluralize(d, 'file')} there` : ''].filter(Boolean).join(', ') + '.')
      }
    } catch (err) {
      toast.error(`Couldn’t put it on ${node.name}`, errorText(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.28, ease }}
      className={cn('rounded-2xl border border-warning/25 bg-warning/[0.05]', compact ? 'p-2.5' : 'p-3.5', className)}
    >
      <div className="flex items-start gap-2.5">
        <span className={cn('grid shrink-0 place-items-center rounded-lg bg-white/[0.06] text-warning [&>svg]:size-3.5', compact ? 'size-6' : 'size-8')}>
          <Server />
        </span>
        <button className="min-w-0 flex-1 text-left" onClick={() => setOpen((o) => !o)}>
          <div className={cn('font-semibold text-fg', compact ? 'text-[12px]' : 'text-[12.5px]')}>{headline}</div>
          <div className="mt-0.5 text-[11px] leading-snug text-fg-3">{sub}</div>
        </button>
      </div>
      <AnimatePresence initial={false}>
        {open && a.files.length > 0 && !active.length && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="mt-2 space-y-1 pl-0.5">
              {a.files.slice(0, 6).map((f) => (
                <Row key={`${f.folder}/${f.name}`} f={f} nodeName={node.name} />
              ))}
              {a.files.length > 6 && <div className="text-[11px] text-fg-3">+{a.files.length - 6} more</div>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {active.length > 0 && <ProgressBar className="mt-2.5" value={pct} />}
      {none.length > 0 && !active.length && <p className="mt-2 text-[11px] leading-snug text-warning">No source for {none.map((f) => baseName(f.name)).join(', ')} — put it on this PC first (Models → Civitai), then copy it over.</p>}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {canCopy && !active.length && (
          <Button size="xs" variant="primary" className="max-md:h-8" loading={busy === 'copy'} disabled={!!busy} icon={<Copy className="size-3" />} onClick={() => void install('copy')}>
            Copy from this PC · {formatBytes(a.copyBytes)}
            {a.copyEta ? ` · ~${a.copyEta < 60 ? `${Math.max(1, Math.round(a.copyEta))}s` : `${Math.round(a.copyEta / 60)} min`}` : ''}
            {a.downloadBytes ? ` + download ${formatBytes(a.downloadBytes)}` : ''}
          </Button>
        )}
        {canDownloadAll && !active.length && (
          <Button size="xs" variant={canCopy ? 'secondary' : 'primary'} className="max-md:h-8" loading={busy === 'download'} disabled={!!busy} icon={<ArrowDownToLine className="size-3" />} onClick={() => void install('download')}>
            Download on {node.name}
          </Button>
        )}
        {a.here &&
          (armed ? (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_12%,transparent)] pr-1 pl-2 text-[11px] font-medium text-fg max-md:h-8">
              <Monitor className="size-3 text-accent" /> Next job runs on this PC
              <button onClick={() => setArmed(false)} aria-label="Undo" className="grid size-4.5 place-items-center rounded text-fg-3 hover:bg-white/10 hover:text-fg">
                <X className="size-3" />
              </button>
            </span>
          ) : (
            <Button size="xs" variant="ghost" className="max-md:h-8" icon={<Monitor className="size-3" />} onClick={() => setArmed(true)}>
              Run on this PC instead
            </Button>
          ))}
      </div>
    </motion.div>
  )
}

/** Picked files the linked PC that runs the job lacks — lets each picker say so under itself. */
export const RunMissingContext = createContext<{ nodeName: string; missing: Set<string> } | null>(null)

const pickKey = (folder: string, name: string): string => `${folder}|${baseName(name).toLowerCase()}`

export function runMissing(a: RunAvailability | null): { nodeName: string; missing: Set<string> } | null {
  if (!a || a.local || a.ready || !a.node) return null
  return { nodeName: a.node.name, missing: new Set(a.files.map((f) => pickKey(f.folder, f.name))) }
}

/** Under a model / LoRA / VAE / upscaler picker: "Not on Studio PC — see above". */
export function RunMissingNote({ folder, names }: { folder: string; names: string[] }): React.JSX.Element | null {
  const ctx = useContext(RunMissingContext)
  const miss = ctx ? names.filter((n) => n && ctx.missing.has(pickKey(folder, n))) : []
  if (!ctx || !miss.length) return null
  return (
    <div className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-snug text-warning">
      <Server className="mt-px size-3 shrink-0" />
      <span className="min-w-0">
        {miss.length === 1 && names.length === 1 ? `Not on ${ctx.nodeName} yet` : `${miss.map(baseName).join(', ')} ${miss.length === 1 ? 'isn’t' : 'aren’t'} on ${ctx.nodeName} yet`} — put it there from the card at the top
      </span>
    </div>
  )
}

/** The same, in a dialog (for pickers too small to hold it: the music model menu). */
export function RunWhereDialog({ recipeId, title, open, onOpenChange }: { recipeId: string | undefined; title: string; open: boolean; onOpenChange: (o: boolean) => void }): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={onOpenChange} width={460} title={title} description="Where this model runs, and how to get its files there.">
      <div className="p-5 max-md:px-4">
        <RunWhere recipeId={recipeId} />
      </div>
    </Dialog>
  )
}
