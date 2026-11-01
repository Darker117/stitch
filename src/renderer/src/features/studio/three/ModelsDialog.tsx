// The 3D studio's Models window: every model it can use — the 3D models (TRELLIS.2, Pixal3D, Pixal3D multi-view, Idol), the
// picture model that paints a description first, and the animation models (MSFlow, HY-Motion) — with what's installed,
// what each download brings (its shared helpers too: the TRELLIS.2 VAEs, DINOv3, BiRefNet, MoGe), progress, and
// "Download everything missing". Each download goes through the same install dialog as Generate's (version, folder,
// licence); files already on disk elsewhere are added with "Add a folder you already have".
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Box, Check, ChevronDown, Download, FolderPlus, Footprints, HardDriveDownload, ImageIcon, Puzzle, Wrench, X } from 'lucide-react'
import type { InstallPlan, RecipeInfo } from '@shared/types'
import { MESH_MODELS, MOTION_MODELS } from '@shared/three-d'
import { errorText, invoke, on } from '@/lib/api'
import { cn, formatBytes, formatEta, pluralize } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { pickTextImageRecipe } from '@/lib/characters'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { useCivitai } from '@/features/models/store'
import { HiddenHelp, homeLabel, InstallDialog, refreshAfterInstall, useGroupProgress, useInstallPlan } from '@/features/models/install'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/controls'
import { Badge, ProgressBar, Skeleton } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useThree } from './store'

type Section = 'make' | 'picture' | 'animate'

interface Row {
  key: string
  section: Section
  recipeId: string
  /** The catalog entry its download is (unset = the recipe's default). */
  entryId?: string
  name: string
  blurb: string
  /** Another version of a model above it: left out of "Download everything" unless ticked. */
  alternative?: boolean
}

const SECTIONS: { id: Section; title: string; icon: React.ReactNode; note: string }[] = [
  { id: 'make', title: 'Make a 3D model', icon: <Box />, note: 'One of these turns a picture (or views) into a 3D model: a textured mesh, or Idol’s photoreal splat.' },
  { id: 'picture', title: 'Paint the picture', icon: <ImageIcon />, note: '“Describe it” paints a picture first with an image model.' },
  { id: 'animate', title: 'Animate', icon: <Footprints />, note: 'The motion library and keyframes by AI use your text model; these run on the GPU.' }
]

/** The catalog entry each motion model downloads. */
const MOTION_ENTRY: Record<string, string> = { msflow: 'msflow', 'hy-motion': 'hy-motion-1', 'hy-motion-lite': 'hy-motion-1-lite' }

function useRows(): Row[] {
  const recipes = useGen((s) => s.recipes)
  const imageRecipeId = useThree((s) => s.form.imageRecipeId)
  return useMemo(() => {
    const rows: Row[] = MESH_MODELS.filter((m) => !m.anyModel).map((m) => ({ key: m.id, section: 'make', recipeId: m.recipeId, entryId: m.catalogId, name: m.name, blurb: m.blurb }))
    // the picture model: the one chosen, else the best installed; with none installed, Krea 2 Turbo to download
    const chosen = (imageRecipeId && recipes.find((r) => r.id === imageRecipeId)) || pickTextImageRecipe(recipes)
    const pic = chosen ?? recipes.find((r) => r.id === 'krea2-t2i')
    if (pic) rows.push({ key: 'picture', section: 'picture', recipeId: pic.id, name: pic.name, blurb: chosen ? 'Paints the picture a description becomes (Describe it → Picture model to change it).' : 'No image model is installed yet — Krea 2 Turbo paints clean, whole subjects quickly.' })
    for (const m of MOTION_MODELS) if (m.recipeId) rows.push({ key: m.id, section: 'animate', recipeId: m.recipeId, entryId: MOTION_ENTRY[m.id], name: m.name, blurb: m.blurb, alternative: m.id === 'hy-motion-lite' })
    return rows
  }, [recipes, imageRecipeId])
}

/** Every row's plan, read together (for "Download everything missing"); follows downloads and model changes. */
function usePlans(rows: Row[], enabled: boolean): Record<string, InstallPlan | undefined> {
  const [plans, setPlans] = useState<Record<string, InstallPlan | undefined>>({})
  const downloads = useCivitai((s) => s.downloads)
  const sig = useMemo(() => Object.values(downloads).map((d) => `${d.id}:${d.status}`).join(','), [downloads])
  const key = rows.map((r) => `${r.key}:${r.recipeId}:${r.entryId ?? ''}`).join('|')
  const [tick, setTick] = useState(0)
  useEffect(() => (enabled ? on('models:changed', (c) => void (c?.looks || setTick((t) => t + 1))) : undefined), [enabled])
  useEffect(() => {
    if (!enabled) return
    let alive = true
    void Promise.all(rows.map((r) => invoke('models:installPlan', r.recipeId, r.entryId).then((p) => [r.key, p] as const).catch(() => [r.key, undefined] as const))).then((pairs) => alive && setPlans(Object.fromEntries(pairs)))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, sig, tick])
  return plans
}

/** The missing files of some plans, each file once (shared helpers are downloaded once). */
function missingOf(plans: (InstallPlan | undefined)[]): { files: number; bytes: number } {
  const seen = new Map<string, number>()
  for (const p of plans) for (const f of p?.files ?? []) if (f.status === 'missing') seen.set(`${f.folder}/${f.name}`.toLowerCase(), f.size ?? 0)
  return { files: seen.size, bytes: [...seen.values()].reduce((a, b) => a + b, 0) }
}

function ModelRow({ row, recipe }: { row: Row; recipe: RecipeInfo | undefined }): React.JSX.Element {
  const { plan } = useInstallPlan(row.recipeId, { entryId: row.entryId })
  const group = useGroupProgress(`recipe:${row.recipeId}`)
  const [install, setInstall] = useState(false)
  const [files, setFiles] = useState(false)
  const wasPending = useRef(false)
  useEffect(() => {
    if (group.pending.length) wasPending.current = true
    else if (wasPending.current) {
      wasPending.current = false
      refreshAfterInstall()
    }
  }, [group.pending.length])

  const missing = plan?.files.filter((f) => f.status === 'missing') ?? []
  const hidden = plan?.files.filter((f) => f.status === 'hidden') ?? []
  const ext = plan?.extensions?.filter((x) => x.status === 'missing') ?? []
  const installed = !!recipe?.available
  const downloading = group.pending.length > 0
  // nothing to download, yet not available: a ComfyUI node it needs (ComfyUI's own, or Stitch's) isn't there
  const needsNodes = !installed && !!plan && !missing.length && !hidden.length && !ext.length && !downloading ? (recipe?.missing ?? []) : []

  return (
    <div className="flex flex-col gap-2 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold">{row.name}</span>
            {installed ? <Badge tone="success">Installed</Badge> : downloading ? <Badge tone="accent">Downloading</Badge> : plan && missing.length ? <Badge tone="outline">{formatBytes(plan.bytes)}</Badge> : null}
          </div>
          <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{row.blurb}</div>
        </div>
        <div className="shrink-0">
          {!plan ? (
            <Skeleton className="h-7 w-24" />
          ) : downloading ? (
            <Button size="xs" variant="ghost" icon={<X className="size-3" />} onClick={() => group.pending.forEach((d) => void invoke('civitai:cancelDownload', d.id))}>
              Cancel
            </Button>
          ) : missing.length || ext.length ? (
            <Button size="xs" variant={installed ? 'ghost' : 'secondary'} icon={ext.length && !missing.length ? <Puzzle className="size-3" /> : <Download className="size-3" />} onClick={() => setInstall(true)}>
              {missing.length ? `Download · ${formatBytes(plan.bytes)}` : `Install ${ext.map((x) => x.name).join(', ')}`}
            </Button>
          ) : installed ? (
            <Check className="size-4 text-success" />
          ) : null}
        </div>
      </div>

      {downloading && (
        <div className="space-y-1">
          <ProgressBar value={group.total ? group.received / group.total : undefined} />
          <div className="truncate text-[11px] text-fg-3">
            {formatBytes(group.received)} of {formatBytes(group.total)}
            {group.speed ? ` · ${formatBytes(group.speed)}/s` : ''}
            {group.eta ? ` · ${formatEta(group.eta)} left` : ''}
          </div>
        </div>
      )}
      {!downloading && group.failed.length > 0 && <div className="line-clamp-2 text-[11px] text-danger">{group.failed[0].error}</div>}
      {hidden.length > 0 && !missing.length && !installed && <HiddenHelp />}
      {needsNodes.length > 0 && (
        <div className="flex items-start gap-1.5 text-[11px] leading-snug text-warning">
          <Wrench className="mt-px size-3 shrink-0" />
          <span>
            Needs {needsNodes.join(', ')}
            {needsNodes.some((n) => /ComfyUI 0\.4\d/.test(n)) ? ' — Stitch’s own ComfyUI has it (Settings → GPUs → ComfyUI).' : needsNodes.some((n) => /Stitch’s/.test(n)) ? ' — they load in the ComfyUI Stitch starts (Settings → GPUs).' : '.'}
          </span>
        </div>
      )}

      {plan && plan.files.length > 0 && (
        <div>
          <button onClick={() => setFiles((o) => !o)} className="flex items-center gap-1 text-[11px] font-medium text-fg-3 transition hover:text-fg-2" aria-expanded={files}>
            <ChevronDown className={cn('size-3 transition-transform', files && 'rotate-180')} />
            {pluralize(plan.files.length, 'file')}
            {missing.length ? ` · ${missing.length} to download` : ' · all on disk'}
          </button>
          <AnimatePresence initial={false}>
            {files && (
              <motion.ul initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2, ease }} className="mt-1.5 space-y-1 overflow-hidden">
                {plan.files.map((f) => (
                  <li key={`${f.folder}/${f.name}`} className="flex items-center gap-2 text-[11px]">
                    <span className={cn('grid size-4 shrink-0 place-items-center rounded-full', f.status === 'installed' ? 'bg-success/15 text-success' : 'milled text-fg-3')}>
                      {f.status === 'installed' ? <Check className="size-2.5" /> : <Download className="size-2.5" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-fg-2" title={f.name}>
                      {f.label ?? f.name}
                    </span>
                    <span className="shrink-0 text-fg-3 tabular-nums">{f.size ? formatBytes(f.size) : ''}</span>
                  </li>
                ))}
              </motion.ul>
            )}
          </AnimatePresence>
        </div>
      )}
      <InstallDialog open={install} onOpenChange={setInstall} recipeId={row.recipeId} entryId={plan?.entryId ?? row.entryId} title={row.name} />
    </div>
  )
}

/** "Download everything missing": which models (alternatives unticked), their licences, the total. */
function DownloadAll({ open, onOpenChange, rows, plans }: { open: boolean; onOpenChange: (o: boolean) => void; rows: Row[]; plans: Record<string, InstallPlan | undefined> }): React.JSX.Element {
  const needing = rows.filter((r) => plans[r.key]?.files.some((f) => f.status === 'missing') || plans[r.key]?.extensions?.some((x) => x.status === 'missing'))
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) setPicked(Object.fromEntries(needing.map((r) => [r.key, !r.alternative])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const chosen = needing.filter((r) => picked[r.key])
  const total = missingOf(chosen.map((r) => plans[r.key]))
  const catalog = useCatalogLicences()

  const start = async (): Promise<void> => {
    setBusy(true)
    let started = 0
    try {
      // one after another: helpers shared by several are queued by the first and skipped by the rest
      for (const r of chosen) {
        const plan = plans[r.key]
        for (const x of plan?.extensions?.filter((e) => e.status === 'missing') ?? []) {
          try {
            await invoke('comfy:installExtension', x.id)
            toast.info(`Installing ${x.name}`, 'ComfyUI Manager installs it, then Stitch restarts its ComfyUI to load it.')
          } catch (err) {
            toast.error(`Couldn’t install ${x.name}`, errorText(err))
          }
        }
        const fresh = await invoke('models:installPlan', r.recipeId, r.entryId)
        if (fresh.files.some((f) => f.status === 'missing')) started += (await invoke('models:install', { recipeId: r.recipeId, entryId: fresh.entryId ?? r.entryId })).length
      }
      if (started) toast.info(`Downloading ${pluralize(started, 'file')}`, `${formatBytes(total.bytes)} from Hugging Face — progress shows on each model.`)
      onOpenChange(false)
    } catch (err) {
      toast.error('Couldn’t start the downloads', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={480}
      title="Download everything missing"
      description="Into your models folder, checked and resumable. Files several models share download once."
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!chosen.length} icon={<Download className="size-3.5" />} onClick={() => void start()}>
            Download · {formatBytes(total.bytes)}
          </Button>
        </>
      }
    >
      <div className="space-y-1 px-5 pb-3">
        {needing.map((r) => {
          const plan = plans[r.key]
          const own = missingOf([plan])
          const licence = catalog[plan?.entryId ?? r.entryId ?? '']
          return (
            <label key={r.key} className="flex cursor-pointer items-start gap-3 rounded-xl px-2 py-2 hover:bg-white/[0.03]">
              <Checkbox checked={!!picked[r.key]} onChange={(v) => setPicked((s) => ({ ...s, [r.key]: v }))} className="mt-0.5" aria-label={r.name} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-[12.5px] font-medium">
                  {r.name}
                  <span className="text-[11px] font-normal text-fg-3 tabular-nums">{formatBytes(own.bytes)}</span>
                </span>
                {licence && <span className="block text-[11px] leading-snug text-fg-3">{licence}</span>}
              </span>
            </label>
          )
        })}
        <p className="pt-2 text-[11px] leading-relaxed text-fg-3">By downloading you accept each model’s licence. HY-Motion’s doesn’t allow use in the EU, the UK or South Korea.</p>
      </div>
    </Dialog>
  )
}

function useCatalogLicences(): Record<string, string> {
  const [map, setMap] = useState<Record<string, string>>({})
  useEffect(() => {
    void invoke('models:catalog').then((c) => setMap(Object.fromEntries(c.filter((e) => e.license).map((e) => [e.id, e.license!]))))
  }, [])
  return map
}

export function ModelsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }): React.JSX.Element {
  const recipes = useGen((s) => s.recipes)
  const rows = useRows()
  const plans = usePlans(rows, open)
  const [all, setAll] = useState(false)
  const [adding, setAdding] = useState(false)
  const home = Object.values(plans).find((p) => p)?.home
  const missing = missingOf(rows.filter((r) => !r.alternative).map((r) => plans[r.key]))
  useEffect(() => {
    if (open) useCivitai.getState().initDownloads()
  }, [open])

  const addFolder = async (): Promise<void> => {
    const dir = await invoke('sys:pickFolder', { title: 'The folder that holds your model folders (diffusion_models, vae, clip_vision…)' })
    if (!dir) return
    setAdding(true)
    try {
      const r = await invoke('models:addDir', dir)
      refreshAfterInstall()
      toast.success(r.known ? 'Stitch already reads that folder' : 'Folder added', `${r.dir} — ${r.folders.slice(0, 5).join(', ')}${r.folders.length > 5 ? '…' : ''}.${r.restarting ? ' ComfyUI restarts to read it once its renders are done.' : ''}`)
    } catch (err) {
      toast.error('Couldn’t add that folder', errorText(err))
    } finally {
      setAdding(false)
    }
  }

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        width={600}
        title={
          <span className="flex items-center gap-2.5">
            <span className="grid size-7 place-items-center rounded-lg bg-grad text-white">
              <HardDriveDownload className="size-3.5" />
            </span>
            3D models
          </span>
        }
        description="Everything the 3D studio can use, what’s installed, and the downloads — each brings the helper files it needs."
        footer={
          <>
            {!isPhone && (
              <Button variant="ghost" size="sm" loading={adding} icon={<FolderPlus className="size-3.5" />} onClick={() => void addFolder()}>
                Add a folder you already have
              </Button>
            )}
            <div className="flex-1" />
            <Button variant="primary" disabled={!missing.files} icon={<Download className="size-3.5" />} onClick={() => setAll(true)}>
              {missing.files ? `Download everything missing · ${formatBytes(missing.bytes)}` : 'Everything is installed'}
            </Button>
          </>
        }
      >
        <div className="space-y-5 px-5 pb-4">
          {SECTIONS.map((s) => {
            const list = rows.filter((r) => r.section === s.id)
            if (!list.length) return null
            return (
              <section key={s.id}>
                <div className="flex items-center gap-2">
                  <span className="text-fg-3 [&>svg]:size-3.5">{s.icon}</span>
                  <span className="label-caps">{s.title}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-fg-3">{s.note}</p>
                <div className="mt-1 divide-y divide-line">
                  {list.map((r) => (
                    <ModelRow key={r.key} row={r} recipe={recipes.find((x) => x.id === r.recipeId)} />
                  ))}
                </div>
              </section>
            )
          })}
          <section>
            <div className="flex items-center gap-2">
              <span className="text-fg-3">
                <Wrench className="size-3.5" />
              </span>
              <span className="label-caps">Clean, rig and export</span>
            </div>
            <p className="mt-0.5 text-[11px] leading-snug text-fg-3">Nothing to download: Quick clean, rigging and export run in Stitch; Rebuild the mesh and Make a mesh use ComfyUI’s mesh nodes and Stitch’s own.</p>
          </section>
          {home && (
            <p className="text-[11px] leading-relaxed text-fg-3">
              Downloads go to {homeLabel(home.source).toLowerCase()} — <span className="font-mono">{home.path}</span> (change it in Settings → Models & storage).
            </p>
          )}
        </div>
      </Dialog>
      <DownloadAll open={all} onOpenChange={setAll} rows={rows} plans={plans} />
    </>
  )
}
