// The 3D studio (route /studio/3d/*): text → picture → 3D model with TRELLIS.2, Pixal3D or Idol, a viewport to look at it,
// and an inspector to rig, animate and export it. Sub-paths:
//   /studio/3d                Create (the create panel, the viewport with the open model, the inspector)
//   /studio/3d?model=<id>     the same with that model open
//   /studio/3d/library        Library (every 3D model, newest first)
import { useEffect, useMemo, useRef, useState } from 'react'
import { Route, Routes, useLocation, useNavigate, useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Box, ChevronLeft, Download, FolderOpen, HardDriveDownload, Library, PersonStanding, Play, Sparkles, Trash2, X } from 'lucide-react'
import type { Asset, GenJob, ID } from '@shared/types'
import { EXPORT_FORMATS, meshModel, type ExportFormat } from '@shared/three-d'
import { cn, timeAgo } from '@/lib/utils'
import { ease, rise, stagger } from '@/lib/motion'
import { errorText, invoke, thumbUrl } from '@/lib/api'
import { useCompact } from '@/lib/platform'
import { useCollection, useDoc } from '@/stores/db'
import { jobStatusText, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Page } from '@/components/shell/page'
import { Button, IconButton } from '@/components/ui/button'
import { SearchField } from '@/components/ui/input'
import { Tabs } from '@/components/ui/controls'
import { Badge, EmptyState, ProgressBar } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { LiquidPill, useLiquidEdges } from '@/components/ui/liquid'
import { MeshArt } from '@/components/art'
import { downloadAssets, AssetThumb } from '@/components/media'
import { StudioSwitch, rememberThreePath } from '@/features/music/StudioSwitch'
import { exportModel } from './engine/export'
import { CreatePanel } from './CreatePanel'
import { Viewport, useViewer } from './Viewport'
import { useThree, type InspectorTab } from './store'
import { useRig } from './rig/store'
import { RigPanel } from './rig/RigPanel'
import { AnimatePanel } from './rig/AnimatePanel'
import { CleanPanel, applyQuick, useQuick } from './CleanPanel'
import { ModelsDialog } from './ModelsDialog'
import { MakeMesh, SplatExport } from './SplatPanels'
import { isSplatAsset } from './requests'

type View = 'create' | 'library'

const NAV: { view: View; label: string; to: string; icon: React.ReactNode }[] = [
  { view: 'create', label: 'Create', to: '/studio/3d', icon: <Sparkles /> },
  { view: 'library', label: 'Library', to: '/studio/3d/library', icon: <Library /> }
]

function Nav({ view }: { view: View }): React.JSX.Element {
  const navigate = useNavigate()
  const ref = useRef<HTMLElement>(null)
  const edges = useLiquidEdges(ref, view, 'x')
  return (
    <nav ref={ref} className="milled relative flex items-center gap-1 rounded-full p-1">
      <LiquidPill edges={edges} className="clay" lift />
      {NAV.map((n) => {
        const active = n.view === view
        return (
          <button
            key={n.view}
            data-liquid={n.view}
            role="tab"
            aria-selected={active}
            onClick={() => !active && navigate(n.to)}
            className={cn('relative flex h-7.5 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold transition-[color,text-shadow] duration-200 [&_svg]:size-3.5', active ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}
          >
            <span className="relative flex items-center gap-1.5">
              {n.icon}
              {n.label}
            </span>
          </button>
        )
      })}
    </nav>
  )
}

function Header({ view }: { view: View }): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  const [models, setModels] = useState(false)
  return (
    <header className="relative z-20 flex shrink-0 items-center gap-4 border-b border-line px-5 py-2.5 max-md:flex-wrap max-md:gap-2.5 max-md:px-3">
      {compact && (
        <IconButton label="Studio" size="sm" onClick={() => navigate('/studio')} className="-ml-1">
          <ChevronLeft className="size-4.5" />
        </IconButton>
      )}
      <StudioSwitch value="3d" />
      <span className="h-5 w-px bg-line max-md:hidden" />
      <Nav view={view} />
      <div className="flex-1" />
      <Button size="sm" variant="ghost" icon={<HardDriveDownload className="size-3.5" />} onClick={() => setModels(true)}>
        3D models
      </Button>
      <ModelsDialog open={models} onOpenChange={setModels} />
    </header>
  )
}

/** The id of the latest 3D studio render still going (a picture or a model) — a string, so progress events don't re-render the page. */
function liveJobId(jobs: Record<string, GenJob>): string | undefined {
  let best: GenJob | undefined
  for (const j of Object.values(jobs)) {
    if (j.origin?.type !== 'three' || (j.status !== 'queued' && j.status !== 'running') || (j.origin.sub !== 'model' && j.origin.sub !== 'picture' && j.origin.sub !== 'clean')) continue
    if (!best || j.createdAt > best.createdAt) best = j
  }
  return best?.id
}

function JobOverlay({ id }: { id: string }): React.JSX.Element | null {
  const job = useGen((s) => s.jobs[id])
  const cancel = useGen((s) => s.cancel)
  if (!job) return null
  return <JobCard job={job} onCancel={() => void cancel(job.id)} />
}

function JobCard({ job, onCancel }: { job: GenJob; onCancel: () => void }): React.JSX.Element {
  const picture = useDoc('assets', typeof job.params.image === 'string' ? job.params.image : undefined)
  const model = job.origin?.sub === 'model'
  const clean = job.origin?.sub === 'clean'
  const steps = job.progress?.max ? job.progress.value / job.progress.max : undefined
  const maker = meshModel(job.recipeId)?.name
  return (
    <motion.div
      initial={{ opacity: 0, y: 14, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 10, scale: 0.98 }}
      transition={{ duration: 0.3, ease }}
      className="glass-strong absolute bottom-4 left-1/2 z-10 flex w-[min(440px,calc(100%-24px))] -translate-x-1/2 items-center gap-3 rounded-2xl p-3 shadow-[var(--shadow-pop)]"
    >
      <div className="relative size-14 shrink-0 overflow-hidden rounded-xl ring-1 ring-line">
        {job.preview ? (
          <img src={job.preview} className="size-full object-cover" />
        ) : picture ? (
          <>
            <img src={thumbUrl(picture.path, 160)} className="size-full object-cover" />
            {/* the picture being read into 3D: a light sweeping over it (CSS, so it rests with the window) */}
            <div className="three-scan absolute inset-x-0 h-1/3 bg-gradient-to-b from-transparent via-[color-mix(in_oklab,var(--accent)_45%,transparent)] to-transparent" data-idle-pause />
          </>
        ) : (
          <div className="grid size-full place-items-center">
            <Loader size={26} />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-semibold">{clean ? 'Rebuilding the mesh' : model ? (maker ? `Making the 3D model · ${maker}` : 'Making a mesh from the splat') : 'Painting the picture'}</div>
        <div className="mt-0.5 truncate text-[11.5px] text-fg-3">{jobStatusText(job)}</div>
        <ProgressBar value={steps} className="mt-2" />
      </div>
      <IconButton label="Cancel" size="sm" onClick={onCancel}>
        <X className="size-3.5" />
      </IconButton>
    </motion.div>
  )
}

/** The model's facts and what it was made from. */
function ModelTab({ asset }: { asset: Asset }): React.JSX.Element {
  const viewer = useViewer((s) => s.viewer)
  const rev = useViewer((s) => s.rev)
  const stats = useMemo(() => (viewer && useViewer.getState().assetId === asset.id ? viewer.stats() : null), [viewer, rev, asset.id])
  const picture = useDoc('assets', typeof asset.params?.image === 'string' ? asset.params.image : undefined)
  const made = meshModel(asset.recipeId)
  const fmt = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : String(n))
  const row = (k: string, v: React.ReactNode): React.JSX.Element => (
    <div className="flex items-center justify-between gap-3 py-1.5 text-[12px]">
      <span className="text-fg-3">{k}</span>
      <span className="text-right font-medium tabular-nums">{v}</span>
    </div>
  )
  return (
    <div className="flex flex-col gap-4">
      <div>
        <div className="text-[14px] font-semibold">{asset.name}</div>
        <div className="mt-0.5 text-[11.5px] text-fg-3">
          {made ? `${made.name} · ` : ''}
          {timeAgo(asset.createdAt)}
        </div>
      </div>
      {stats && (
        <div className="milled divide-y divide-line rounded-xl px-3 py-1">
          {stats.splats > 0 ? (
            row('Gaussians', fmt(stats.splats))
          ) : (
            <>
              {row('Triangles', fmt(stats.triangles))}
              {row('Vertices', fmt(stats.vertices))}
            </>
          )}
          {row('Size', stats.size.map((n) => n.toFixed(2)).join(' × '))}
          {stats.splats === 0 && row('Materials', stats.materials)}
          {stats.textures.length > 0 && row('Textures', stats.textures.map((t) => `${t.name} ${t.size.split(' × ')[0]}`).join(', '))}
          {stats.bones > 0 && row('Bones', stats.bones)}
          {stats.animations > 0 && row('Animations', stats.animations)}
        </div>
      )}
      {picture && (
        <div>
          <div className="label-caps mb-1.5">Made from</div>
          <AssetThumb asset={picture} className="aspect-square w-32" />
        </div>
      )}
      {asset.params && made && (
        <div className="flex flex-wrap gap-1.5">
          {asset.params.detail != null && <Badge>Detail {String(asset.params.detail)}</Badge>}
          {asset.params.mode === 'real' && <Badge>From a photo</Badge>}
          {asset.params.textures !== false && asset.params.textureSize != null && <Badge>{String(asset.params.textureSize)} textures</Badge>}
          {Number(asset.params.faces) > 0 && <Badge>≤ {fmt(Number(asset.params.faces))} faces</Badge>}
          {asset.params.seed != null && <Badge>Seed {String(asset.params.seed)}</Badge>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" icon={<Download className="size-3.5" />} onClick={() => void downloadAssets([asset])}>
          Download
        </Button>
        <Button size="sm" variant="ghost" icon={<FolderOpen className="size-3.5" />} onClick={() => void invoke('sys:showInFolder', asset.path)}>
          Show in folder
        </Button>
        <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => void import('@/features/assets/ask-delete').then((m) => m.askToDelete([asset.id]))}>
          Delete
        </Button>
      </div>
    </div>
  )
}

/** Export: the model as it is now in the viewer (rigged, with its animations) to a file in the library, then download. */
export function ExportTab({ asset }: { asset: Asset }): React.JSX.Element {
  const viewer = useViewer((s) => s.viewer)
  const [format, setFormat] = useState<ExportFormat>('glb')
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    if (!viewer?.model) return
    setBusy(true)
    try {
      const bytes = await exportModel(viewer.model, format, format === 'glb' || format === 'gltf' ? viewer.clips : [])
      const saved = await invoke('assets:saveBytes', bytes, '3d', format, { name: `${asset.name}${viewer.clips.length ? ' (animated)' : ''}`, source: 'edited', origin: { type: 'three', id: 'studio', sub: 'export' }, params: { exportedFrom: asset.id, format } })
      await downloadAssets([saved])
    } catch (err) {
      toast.error('Export failed', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const info = EXPORT_FORMATS.find((f) => f.id === format)!
  const clips = viewer?.clips.length ?? 0
  return (
    <div className="flex flex-col gap-3">
      <Select value={format} onChange={(v) => setFormat(v as ExportFormat)} options={EXPORT_FORMATS.map((f) => ({ value: f.id, label: f.label, hint: f.hint }))} />
      <p className="text-[11.5px] leading-relaxed text-fg-3">
        {info.hint}.{(format === 'glb' || format === 'gltf') && clips > 0 ? ` With its rig and ${clips} animation${clips === 1 ? '' : 's'}.` : ''}
      </p>
      <Button variant="primary" icon={<Download className="size-4" />} loading={busy} disabled={!viewer?.model} onClick={() => void run()}>
        Export {info.label}
      </Button>
    </div>
  )
}

function Inspector({ asset, onStarted }: { asset: Asset; onStarted: (ids: string[]) => void }): React.JSX.Element {
  const tab = useThree((s) => s.tab)
  const setTab = useThree((s) => s.setTab)
  // known from where it came from, or (an imported .ply) once it has opened
  const opened = useViewer((s) => s.splat && s.assetId === asset.id)
  const splat = opened || isSplatAsset(asset)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 px-4 pt-3">
        <Tabs<InspectorTab>
          value={tab}
          onChange={setTab}
          items={[
            { value: 'model', label: 'Model' },
            { value: 'clean', label: 'Clean' },
            { value: 'rig', label: 'Rig' },
            { value: 'animate', label: 'Animate' },
            { value: 'export', label: 'Export' }
          ]}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }}>
            {tab === 'model' && <ModelTab asset={asset} />}
            {tab === 'clean' && (splat ? <MakeMesh asset={asset} onStarted={onStarted} why="clean" /> : <CleanPanel asset={asset} onStarted={onStarted} />)}
            {tab === 'rig' && (splat ? <MakeMesh asset={asset} onStarted={onStarted} why="rig" /> : <RigPanel asset={asset} />)}
            {tab === 'animate' && (splat ? <MakeMesh asset={asset} onStarted={onStarted} why="animate" /> : <AnimatePanel asset={asset} />)}
            {tab === 'export' && (splat ? <SplatExport asset={asset} onStarted={onStarted} /> : <ExportTab asset={asset} />)}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  )
}

function CreateView(): React.JSX.Element {
  const [search, setSearch] = useSearchParams()
  const id = search.get('model') ?? undefined
  const asset = useDoc('assets', id)
  const live = useGen((s) => liveJobId(s.jobs))
  const compact = useCompact()
  const watching = useRef<Set<ID>>(new Set())
  // a model this page started opens when it's in (followed outside React: no re-render per progress event)
  useEffect(
    () =>
      useGen.subscribe((s) => {
        for (const jid of watching.current) {
          const j = s.jobs[jid]
          if (!j) continue
          if (j.status === 'done' && j.next) {
            watching.current.delete(jid)
            watching.current.add(j.next)
          } else if (j.status === 'done' && (j.origin?.sub === 'model' || j.origin?.sub === 'clean') && j.outputs[0]) {
            watching.current.delete(jid)
            setSearch({ model: j.outputs[0] }, { replace: true })
          } else if (j.status === 'error' || j.status === 'canceled' || (j.status === 'done' && j.origin?.sub === 'picture')) watching.current.delete(jid)
        }
      }),
    [setSearch]
  )
  const model = asset?.kind === '3d' ? asset : undefined
  const follow = (ids: string[]): void => ids.forEach((j) => watching.current.add(j))
  return (
    <div className={cn('grid h-full min-h-0', compact ? 'grid-rows-[minmax(300px,48vh)_1fr] overflow-y-auto' : model ? 'grid-cols-[360px_1fr_320px]' : 'grid-cols-[360px_1fr]')}>
      <aside className={cn('min-h-0 overflow-y-auto border-line', compact ? 'order-2 border-t' : 'border-r')}>
        <CreatePanel onStarted={follow} />
      </aside>
      <Viewport asset={model} className="min-h-0">
        {!model && !live && (
          <div className="pointer-events-none absolute inset-0 grid place-items-center p-6">
            <EmptyState icon={<Box />} title="Your 3D model appears here" body="Describe something or start from a picture. TRELLIS.2 and Pixal3D turn it into a textured mesh you can rig, animate and export. Idol makes a photoreal splat in under a minute." />
          </div>
        )}
        <AnimatePresence>{live && <JobOverlay key={live} id={live} />}</AnimatePresence>
      </Viewport>
      {model && !compact && (
        <aside className="min-h-0 border-l border-line">
          <Inspector asset={model} onStarted={follow} />
        </aside>
      )}
      {model && compact && (
        <div className="order-3 border-t border-line">
          <Inspector asset={model} onStarted={follow} />
        </div>
      )}
    </div>
  )
}

function ModelTile({ asset, onOpen }: { asset: Asset; onOpen: () => void }): React.JSX.Element {
  const rigged = !!asset.params?.rig
  const splat = isSplatAsset(asset)
  return (
    <motion.button variants={rise} onClick={onOpen} className="group flex flex-col gap-2 text-left">
      <div className="relative aspect-square w-full overflow-hidden rounded-2xl ring-1 ring-line transition group-hover:ring-line-strong">
        {asset.thumbPath ? (
          <>
            <div aria-hidden className="absolute inset-0 bg-[radial-gradient(ellipse_70%_60%_at_50%_60%,color-mix(in_oklab,var(--accent)_12%,transparent),transparent_70%)]" />
            <img src={thumbUrl(asset.thumbPath, 480)} alt={asset.name} loading="lazy" draggable={false} className="relative size-full object-contain p-3 transition-transform duration-700 ease-out group-hover:scale-[1.05]" />
          </>
        ) : (
          <MeshArt seed={asset.id} icon={<Box />} className="size-full" />
        )}
        {(rigged || splat || Number(asset.params?.animations) > 0) && (
          <div className="absolute top-2 left-2 flex gap-1">
            {splat && <Badge>Splat</Badge>}
            {rigged && (
              <Badge>
                <PersonStanding className="size-3" /> Rigged
              </Badge>
            )}
            {Number(asset.params?.animations) > 0 && (
              <Badge>
                <Play className="size-2.5 fill-current" /> Animated
              </Badge>
            )}
          </div>
        )}
      </div>
      <div className="min-w-0 px-0.5">
        <div className="truncate text-[12.5px] font-semibold">{asset.name}</div>
        <div className="text-[11px] text-fg-3">{timeAgo(asset.createdAt)}</div>
      </div>
    </motion.button>
  )
}

function LibraryView(): React.JSX.Element {
  const assets = useCollection('assets')
  const navigate = useNavigate()
  const [q, setQ] = useState('')
  const list = useMemo(() => {
    const t = q.trim().toLowerCase()
    return assets.filter((a) => a.kind === '3d' && (!t || a.name.toLowerCase().includes(t) || (a.prompt ?? '').toLowerCase().includes(t))).sort((a, b) => b.createdAt - a.createdAt)
  }, [assets, q])
  return (
    <div className="h-full overflow-y-auto">
      <div className="flex items-center gap-3 px-6 pt-5 pb-3 max-md:px-4">
        <div className="min-w-0 flex-1">
          <div className="display text-[18px] font-semibold tracking-tight">3D models</div>
          <div className="text-[12px] text-fg-3">{list.length ? `${list.length} model${list.length === 1 ? '' : 's'}` : 'Nothing yet'}</div>
        </div>
        {assets.some((a) => a.kind === '3d') && <SearchField value={q} onChange={setQ} placeholder="Search models" className="w-56 max-md:w-40" />}
      </div>
      {list.length === 0 ? (
        <EmptyState icon={<Box />} title="No 3D models yet" body="Make one in Create, or drop a GLB, OBJ, FBX, STL, PLY or SPLAT file on the Assets page." action={<Button variant="primary" icon={<Sparkles className="size-4" />} onClick={() => navigate('/studio/3d')}>Create a model</Button>} />
      ) : (
        <motion.div variants={stagger(0.03, 0.04)} initial="initial" animate="animate" className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-4 px-6 pb-10 max-md:grid-cols-2 max-md:gap-3 max-md:px-4">
          {list.map((a) => (
            <ModelTile key={a.id} asset={a} onOpen={() => navigate(`/studio/3d?model=${a.id}`)} />
          ))}
        </motion.div>
      )}
    </div>
  )
}

/** The location while it's a 3D studio page: leaving (to Music, Video…) keeps rendering the last one during the exit
 * animation instead of handing the nested routes a path outside /studio/3d. */
function useThreeLocation(): ReturnType<typeof useLocation> {
  const live = useLocation()
  const last = useRef(live)
  if (/^\/studio\/3d(\/|$)/.test(live.pathname)) last.current = live
  return last.current
}

export function ThreeStudio(): React.JSX.Element {
  const location = useThreeLocation()
  const view: View = location.pathname.startsWith('/studio/3d/library') ? 'library' : 'create'
  useEffect(() => rememberThreePath(location.pathname + location.search), [location.pathname, location.search])
  // the background remover / MoGe files for the model settings' pickers
  useEffect(() => void useGen.getState().loadModels(['diffusion_models', 'background_removal', 'geometry_estimation', 'clip_vision', 'vae']), [])
  // dev builds: drive the studio from STITCH_DEBUG_JS captures
  useEffect(() => {
    if (import.meta.env.DEV || import.meta.env.MODE === 'development') (window as unknown as Record<string, unknown>).__three = { studio: useThree, rig: useRig, viewer: useViewer, clean: { state: useQuick, apply: applyQuick }, exportModel }
  }, [])
  return (
    <Page scroll={false} className="flex flex-col">
      <Header view={view} />
      <div className="relative min-h-0 flex-1">
        <motion.div key={view} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.28, ease }} className="absolute inset-0">
          <Routes location={location}>
            <Route index element={<CreateView />} />
            <Route path="library" element={<LibraryView />} />
          </Routes>
        </motion.div>
      </div>
    </Page>
  )
}
