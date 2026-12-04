// The Director window's Board: the production at a glance — its runtime against the target, the checks, the reference
// sheets (each a little stack of its views), and the scenes with every shot: its frame (clip, else keyframe), number,
// place in the cut and length (and why), camera, action, who's in it, lip sync, the video model and path (why in the
// tooltip), status and the notes. Buttons shoot what's missing and assemble the cut; a shot's menu re-shoots it. The
// picture checks (`qa.ts`): on / off, the model that checks, first → last frame clips and takes per picture in the
// Checks chip; each shot shows what its checks are doing, its verdicts and what still needs a look.
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, ArrowRight, AudioLines, Box, Check, ChevronDown, Clapperboard, Clock, Eye, Film, Gauge, ImageIcon, Layers, Link2, MapPin, MoreHorizontal, Palette, Play, Scissors, ShieldAlert, ShieldCheck, Sparkles, UserRound, Wand2, Workflow, X } from 'lucide-react'
import type { Production, RefSheet, Shot } from '@shared/production'
import { PRODUCTION_KINDS } from '@shared/production'
import type { ID } from '@shared/types'
import { presetForVram, VIDEO_QUALITIES, type VideoQuality } from '@shared/video-quality'
import { useRenderShared, useRenderVram } from '@/components/video-quality'
import { etaWords, finishWords } from '@/lib/render-eta'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { AssetLightbox, AssetThumb } from '@/components/media'
import { Button, IconButton } from '@/components/ui/button'
import { Spinner } from '@/components/ui/misc'
import { Menu, MenuItem, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { cameraShort, clock, layout } from './cinema'
import { landShots, timelineFor } from './landing'
import { productionEta } from './eta'
import { firstLastOn, getProduction, songOf, updateProduction } from './production'
import { paintRef, viewsOf } from './refs'
import { cancelShot, shootShots, shotRequest, type ShootWhat } from './shoot'
import { LorasDialog } from './LorasDialog'
import { ImageSettingsButton } from '@/components/image-settings'
import { mergeImageParams, type ImageParams } from '@/lib/image-settings'
import { invoke } from '@/lib/api'
import { openOnCanvas } from '@/features/comfyui/open'
import { inspectModelName, useInspectLlm } from '@/lib/inspect'
import { productionLlm } from './llm'
import { checkSheets, qaLine, writeBibles } from './qa'

const KIND_ICON: Record<RefSheet['kind'], React.ReactNode> = { character: <UserRound />, location: <MapPin />, prop: <Box />, style: <Palette /> }

function Thumb({ id, className, onOpen }: { id?: ID; className?: string; onOpen: (id: ID) => void }): React.JSX.Element {
  const a = useDoc('assets', id)
  if (!a) return <div className={cn('milled grid place-items-center rounded-lg text-fg-3 [&>svg]:size-4', className)}><ImageIcon /></div>
  return <AssetThumb asset={a} className={className} rounded="rounded-lg" onClick={() => onOpen(a.id)} />
}

/** A shot's keyframe or clip as a ComfyUI workflow on the ComfyUI page (exactly what the Director would send). */
async function openWorkflow(p: Production, shotId: ID, which: 'keyframe' | 'clip'): Promise<void> {
  try {
    const req = await shotRequest(p.id, shotId, which)
    const { graph, connectorId } = await invoke('gen:graph', req)
    const no = p.shots.findIndex((s) => s.id === shotId) + 1
    await openOnCanvas(graph, `${p.title} · #${no} ${which}`, connectorId)
    toast.success(`Shot ${no}’s ${which} is on the canvas`, 'Change it there, run it, or save it to Stitch as a workflow of your own.')
  } catch (err) {
    toast.error('Couldn’t open the workflow', errorText(err))
  }
}

async function shoot(p: Production, which: ID[] | 'missing' | 'all', what: ShootWhat): Promise<void> {
  try {
    const r = await shootShots(p.id, which, what)
    if (r.queued.length) toast.success(`${r.queued.length} shot${r.queued.length === 1 ? '' : 's'} rendering`, r.queued.map((q) => `${q.shot} ${q.what}`).join(' · ').slice(0, 140))
    else toast.info('Nothing to shoot', r.skipped.map((s) => `${s.shot}: ${s.why}`).join(' · ').slice(0, 160) || 'Every shot has one already.')
  } catch (err) {
    toast.error('Couldn’t start shooting', errorText(err))
  }
}

const PRESET = { draft: 'Draft', balanced: 'Balanced', best: 'Best' } as const

/** Every setting of the clips' video model (the one the production prefers, else the one most shots use). */
function ClipSettings({ p }: { p: Production }): React.JSX.Element | null {
  const recipes = useGen((s) => s.recipes)
  const recipeId = useMemo(() => {
    if (p.videoRecipeId) return p.videoRecipeId
    const used = p.shots.map((s) => s.model?.recipeId).filter((x): x is string => !!x)
    const most = used.sort((a, b) => used.filter((x) => x === b).length - used.filter((x) => x === a).length)[0]
    return most ?? recipes.find((r) => r.kind === 'video' && r.available)?.id
  }, [p.videoRecipeId, p.shots, recipes])
  if (!recipeId) return null
  return (
    <ImageSettingsButton
      icon
      kind="video"
      title="Clip model & settings"
      recipeId={recipeId}
      onRecipe={(id) => id && void updateProduction(p.id, (cur) => ({ ...cur, videoRecipeId: id }))}
      params={(p.videoParams?.[recipeId] ?? {}) as ImageParams}
      onParams={(patch) => void updateProduction(p.id, (cur) => ({ ...cur, videoParams: { ...cur.videoParams, [recipeId]: mergeImageParams(cur.videoParams?.[recipeId] as ImageParams | undefined, patch) ?? {} } }))}
      automatic={false}
      omit={['loras', 'videoQuality', 'aspect', 'duration']}
    />
  )
}

/** The production's clip quality: Auto (what it comes to on this PC) or a preset. */
function QualityChip({ p }: { p: Production }): React.JSX.Element {
  const vram = useRenderVram()
  const shared = useRenderShared()
  const q = p.quality ?? 'auto'
  const label = q === 'auto' ? `Auto · ${PRESET[presetForVram(vram, shared)]}` : PRESET[q]
  return (
    <Menu
      trigger={
        <button aria-label={`Clip quality: ${label}`} className="clay-ghost flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[10.5px] font-semibold whitespace-nowrap text-fg-2">
          <Gauge className="size-3 text-accent" />
          {label}
          <ChevronDown className="size-3 text-fg-3" />
        </button>
      }
    >
      {VIDEO_QUALITIES.map((x) => (
        <MenuItem key={x.value} icon={q === x.value ? <Check /> : <span className="size-3.5" />} onSelect={() => void updateProduction(p.id, (cur) => ({ ...cur, quality: x.value as VideoQuality }))}>
          <span className="flex flex-col">
            <span>{x.label}</span>
            <span className="text-[11px] text-fg-3">{x.value === 'auto' ? `${PRESET[presetForVram(vram, shared)]} on ${vram ? `your ${Math.round(vram)} GB GPU` : 'this PC'}` : x.hint}</span>
          </span>
        </MenuItem>
      ))}
    </Menu>
  )
}

const TAKES = [2, 4, 6]

/**
 * The production's picture checks: on / off (on whenever a model that can see is set up), the model that checks,
 * first → last frame clips, how many takes a picture gets, and checking the sheets now.
 */
function ChecksChip({ p }: { p: Production }): React.JSX.Element {
  const navigate = useNavigate()
  const llm = useInspectLlm(productionLlm(p))
  const [busy, setBusy] = useState(false)
  const off = p.qa?.enabled === false
  const label = !llm ? 'Checks · no model' : off ? 'Checks off' : `Checks · ${inspectModelName(llm)}`
  const set = (patch: Partial<NonNullable<Production['qa']>>): void => void updateProduction(p.id, (cur) => ({ ...cur, qa: { ...cur.qa, ...patch } }))
  const attempts = p.qa?.attempts ?? 4
  return (
    <Menu
      trigger={
        <button aria-label={`Picture checks: ${label}`} className={cn('clay-ghost flex h-6 max-w-[220px] min-w-0 items-center gap-1 rounded-full px-2 text-[10.5px] font-semibold whitespace-nowrap', !llm || off ? 'text-fg-3' : 'text-fg-2')}>
          {!llm || off ? <ShieldAlert className="size-3 shrink-0 text-warning" /> : <ShieldCheck className="size-3 shrink-0 text-accent" />}
          <span className="truncate">{label}</span>
          {busy ? <Spinner className="size-3" /> : <ChevronDown className="size-3 shrink-0 text-fg-3" />}
        </button>
      }
    >
      <MenuItem icon={!off && llm ? <Check /> : <span className="size-3.5" />} disabled={!llm} onSelect={() => set({ enabled: off })}>
        <span className="flex flex-col">
          <span>Check every picture and clip</span>
          <span className="text-[11px] text-fg-3">{llm ? 'Keyframes, last frames, clips and sheets, before the next step' : 'Needs a model that can see pictures'}</span>
        </span>
      </MenuItem>
      <MenuItem icon={firstLastOn(p) ? <Check /> : <span className="size-3.5" />} onSelect={() => set({ firstLast: !firstLastOn(p) })}>
        <span className="flex flex-col">
          <span>First → last frame clips</span>
          <span className="text-[11px] text-fg-3">A last frame made from each keyframe holds everyone on-model</span>
        </span>
      </MenuItem>
      <MenuItem icon={p.qa?.keepRejects ? <Check /> : <span className="size-3.5" />} onSelect={() => set({ keepRejects: !p.qa?.keepRejects })}>
        Keep turned-down takes
      </MenuItem>
      <MenuSeparator />
      {TAKES.map((n) => (
        <MenuItem key={n} icon={attempts === n ? <Check /> : <span className="size-3.5" />} onSelect={() => set({ attempts: n, clipAttempts: Math.max(2, Math.round(n * 0.75)) })}>
          Up to {n} takes a picture
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem
        icon={<Eye />}
        disabled={!llm || off || busy}
        onSelect={() => {
          setBusy(true)
          void (async () => {
            try {
              const line = await checkSheets(p.id)
              const n = await writeBibles(p.id)
              toast.success('Reference sheets checked', [line ?? 'Every sheet picture was already checked', n ? `wrote ${n} word-for-word look${n === 1 ? '' : 's'}` : ''].filter(Boolean).join(' — '))
            } catch (err) {
              toast.error('Couldn’t check the sheets', errorText(err))
            } finally {
              setBusy(false)
            }
          })()
        }}
      >
        Check the reference sheets now
      </MenuItem>
      <MenuItem icon={<Gauge />} onSelect={() => navigate('/settings?tab=images')}>
        The model that checks…
      </MenuItem>
    </Menu>
  )
}

/**
 * How long what's left takes on this PC, and when it should be done — said before anything renders, and as it goes.
 * Over a minute of film takes a while on most hardware: it says so, and that it carries on with the window closed.
 */
function RenderTime({ p, rendering }: { p: Production; rendering: boolean }): React.JSX.Element | null {
  const jobs = useGen((s) => s.jobs)
  const comfy = useGen((s) => s.comfy)
  const vram = useRenderVram()
  const shared = useRenderShared()
  // The job list and ComfyUIs feed the estimate (measured times, GPUs up).
  const eta = useMemo(() => productionEta(p, { vramGb: vram, shared }), [p, jobs, comfy, vram, shared]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!eta.clips && !eta.keyframes && !eta.sheets) return null
  const parts = [eta.sheets ? `${eta.sheets} sheet${eta.sheets === 1 ? '' : 's'}` : '', eta.keyframes ? `${eta.keyframes} keyframe${eta.keyframes === 1 ? '' : 's'}` : '', eta.clips ? `${eta.clips} clip${eta.clips === 1 ? '' : 's'}` : ''].filter(Boolean)
  const gpus = `${eta.lanes} GPU${eta.lanes === 1 ? '' : 's'}`
  return (
    <div className="mt-2.5 flex items-start gap-1.5 text-[11.5px] leading-snug text-fg-2">
      <Clock className="mt-px size-3 shrink-0 text-accent" />
      <span>
        <span className="font-semibold text-fg">{rendering ? `≈ ${etaWords(eta.seconds).replace(/^about /, '')} left` : `${etaWords(eta.seconds)[0].toUpperCase()}${etaWords(eta.seconds).slice(1)} to render`}</span>
        {` — ${parts.join(', ')} on ${gpus}, done ${finishWords(eta.seconds)}.`}
        {eta.runtime > 60 && ' Over a minute of film takes a while on most hardware; it keeps going with this window closed.'}
        {!eta.measured && <span className="text-fg-3"> Estimated until this PC has rendered a few.</span>}
      </span>
    </div>
  )
}

export function Board({ production: p }: { production: Production }): React.JSX.Element {
  const navigate = useNavigate()
  const [lightbox, setLightbox] = useState<ID | null>(null)
  const [loras, setLoras] = useState(false)
  const { starts, total } = layout(p.shots)
  const song = songOf(p)
  const missingKeys = p.shots.filter((s) => !s.keyframeAssetId && s.model?.path !== 'continue').length
  const missingClips = p.shots.filter((s) => !s.clipAssetId).length
  const rendering = p.shots.filter((s) => s.status === 'rendering').length
  const pct = p.target > 0 ? Math.min(1, total / p.target) : 0
  return (
    <div className="flex flex-col gap-4 p-3.5">
      {/* The production */}
      <section className="glass hairline rounded-2xl p-3.5">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <div className="label-caps whitespace-nowrap">{PRODUCTION_KINDS[p.kind].label} · {p.aspect}</div>
              <QualityChip p={p} />
              <ChecksChip p={p} />
            </div>
            <div className="mt-1 truncate text-[14px] font-semibold text-fg">{p.title}</div>
            {p.logline && <div className="mt-0.5 line-clamp-2 text-[12px] leading-snug text-fg-3">{p.logline}</div>}
          </div>
          {song && (
            <div className="flex max-w-[40%] items-center gap-1.5 truncate rounded-full px-2.5 py-1 text-[11px] text-fg-2 milled">
              <AudioLines className="size-3 shrink-0 text-accent" />
              <span className="truncate">{song.title}</span>
            </div>
          )}
        </div>
        <div className="mt-3 flex items-center gap-2.5">
          <div className="milled relative h-2 flex-1 overflow-hidden rounded-full">
            <motion.div className="bg-grad absolute inset-y-0 left-0 rounded-full" initial={false} animate={{ width: `${pct * 100}%` }} transition={spring} />
          </div>
          <span className="shrink-0 text-[11.5px] text-fg-2 tabular-nums">
            {clock(total)} <span className="text-fg-3">/ {clock(p.target)}</span>
          </span>
        </div>
        <RenderTime p={p} rendering={rendering > 0} />
        {!!p.checks?.length && (
          <div className="mt-2.5 flex flex-col gap-1">
            {p.checks.map((c) => (
              <div key={c} className="flex items-start gap-1.5 text-[11.5px] leading-snug text-warning">
                <AlertTriangle className="mt-px size-3 shrink-0" />
                {c}
              </div>
            ))}
          </div>
        )}
        <div className="mt-3 flex flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" icon={<ImageIcon className="size-3.5" />} disabled={!missingKeys} onClick={() => void shoot(p, 'missing', 'keyframes')}>
            Keyframes{missingKeys ? ` (${missingKeys})` : ''}
          </Button>
          <Button size="sm" variant="primary" icon={<Play className="size-3.5" />} disabled={!missingClips} onClick={() => void shoot(p, 'missing', 'clips')}>
            Shoot{missingClips ? ` (${missingClips})` : ''}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={<Scissors className="size-3.5" />}
            disabled={!p.shots.some((s) => s.clipAssetId)}
            onClick={async () => {
              await landShots(p.id, { all: true })
              const tl = await timelineFor(getProduction(p.id)!)
              navigate(`/studio/${tl.id}`)
            }}
          >
            Open the cut
          </Button>
          <Button size="sm" variant="ghost" icon={<Layers className="size-3.5" />} onClick={() => setLoras(true)}>
            LoRAs{p.videoLoras?.length ? ` (${p.videoLoras.length})` : ''}
          </Button>
          <ClipSettings p={p} />
          {rendering > 0 && (
            <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-fg-2">
              <Spinner className="size-3" /> {rendering} rendering
            </span>
          )}
        </div>
      </section>

      {/* Reference sheets */}
      {p.refs.length > 0 && (
        <section>
          <div className="label-caps mb-2 px-0.5">Reference sheets</div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
            {p.refs.map((r) => (
              <RefCard key={r.id} p={p} r={r} onOpen={setLightbox} />
            ))}
          </div>
        </section>
      )}

      {/* Scenes and shots */}
      {p.scenes.map((scene, si) => {
        const shots = p.shots.filter((s) => s.sceneId === scene.id)
        const loc = p.refs.find((r) => r.id === scene.locationId)
        return (
          <section key={scene.id}>
            <div className="mb-2 flex items-baseline gap-2 px-0.5">
              <span className="label-caps">Scene {si + 1}</span>
              <span className="truncate text-[12.5px] font-medium text-fg">{scene.title}</span>
              <span className="ml-auto shrink-0 truncate text-[11px] text-fg-3">{[loc?.name, scene.time].filter(Boolean).join(' · ')}</span>
            </div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(360px,1fr))] gap-2">
              {shots.map((s) => (
                <ShotRow key={s.id} p={p} s={s} start={starts[p.shots.indexOf(s)]} onOpen={setLightbox} />
              ))}
              {!shots.length && <div className="rounded-xl border border-dashed border-line px-3 py-3 text-[12px] text-fg-3">No shots yet.</div>}
            </div>
          </section>
        )
      })}
      {!p.scenes.length && (
        <div className="rounded-2xl border border-dashed border-line px-4 py-6 text-center text-[12.5px] leading-relaxed text-fg-3">
          <Clapperboard className="mx-auto mb-2 size-5 text-fg-3" />
          The scenes and shot list show here as the Director plans them.
        </div>
      )}
      <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
      <LorasDialog production={p} open={loras} onOpenChange={setLoras} />
    </div>
  )
}

function RefCard({ p, r, onOpen }: { p: Production; r: RefSheet; onOpen: (id: ID) => void }): React.JSX.Element {
  const c = useDoc('characters', r.characterId)
  const views = r.kind === 'character' ? [] : viewsOf(r.kind).map((v) => r.views[v.view as keyof typeof r.views])
  const done = views.filter(Boolean).length
  const panels = c ? Object.values(c.sheet).filter(Boolean) : []
  const charBusy = useGen((st) => !!c && Object.values(st.jobs).some((j) => j.origin?.type === 'character' && j.origin.id === c.id && (j.status === 'queued' || j.status === 'running')))
  const busy = !!r.pending || charBusy
  const strip = [...new Set(r.kind === 'character' ? [c?.referenceAssetId, ...panels] : views)].filter(Boolean).slice(0, 3)
  return (
    <div className="glass hairline flex flex-col gap-2 rounded-xl p-2">
      <div className="grid grid-cols-3 gap-1">
        {[0, 1, 2].map((i) => (
          <Thumb key={i} id={strip[i]} className="aspect-square" onOpen={onOpen} />
        ))}
      </div>
      <div className="flex items-center gap-1.5">
        <span className="glow-accent shrink-0 [&>svg]:size-3">{KIND_ICON[r.kind]}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-fg">{r.name}</span>
        {busy ? (
          <Spinner className="size-3" />
        ) : (
          <Tooltip content={r.kind === 'character' ? 'Paint their portrait, sheet and voice' : 'Paint the views'}>
            <IconButton
              label={`Paint ${r.name}`}
              size="xs"
              onClick={() =>
                void paintRef(p.id, r.id, { voice: r.kind === 'character' })
                  .then((x) => toast.success(`Painting ${r.name}`, x.started.join(' · ')))
                  .catch((err) => toast.error(`Couldn’t paint ${r.name}`, errorText(err)))
              }
            >
              <Wand2 className="size-3" />
            </IconButton>
          </Tooltip>
        )}
      </div>
      <div className="-mt-1 truncate text-[10.5px] text-fg-3">{r.error ? <span className="text-danger">{r.error}</span> : r.kind === 'character' ? `${c?.referenceAssetId ? 'portrait' : 'no portrait'} · ${panels.length} panel${panels.length === 1 ? '' : 's'}${c?.voice?.sampleAssetId ? ' · voice' : ''}` : `${done}/${views.length} views`}</div>
    </div>
  )
}

const STATUS: Record<Shot['status'], { label: string; tone: string }> = {
  planned: { label: 'Planned', tone: 'text-fg-3' },
  rendering: { label: 'Rendering', tone: 'text-accent' },
  done: { label: 'Shot', tone: 'text-success' },
  error: { label: 'Failed', tone: 'text-danger' }
}

function ShotRow({ p, s, start, onOpen }: { p: Production; s: Shot; start: number; onOpen: (id: ID) => void }): React.JSX.Element {
  const [notes, setNotes] = useState(false)
  const recipe = useGen((st) => st.recipes.find((r) => r.id === s.model?.recipeId))
  const no = p.shots.indexOf(s) + 1
  const frame = s.clipAssetId ?? s.keyframeAssetId
  const st = s.status === 'rendering' && s.qa?.stage ? { label: s.qa.stage, tone: 'text-accent' } : s.status === 'planned' && s.keyframeAssetId ? { label: 'Keyframe', tone: 'text-fg-2' } : STATUS[s.status]
  const review = s.qa?.review ?? []
  const checked = !review.length && [s.qa?.keyframe, s.qa?.end, s.qa?.clip].some((v) => v?.pass)
  const notesList = [...review, ...(s.notes ?? [])]
  return (
    <motion.div layout transition={spring} className="glass hairline rounded-xl p-2">
      <div className="flex gap-2.5">
        <div className="relative w-[92px] shrink-0">
          <Thumb id={frame} className="aspect-video w-full" onOpen={onOpen} />
          {s.status === 'rendering' && (
            <div className="absolute inset-0 grid place-items-center rounded-lg bg-black/40">
              <Spinner className="size-4" />
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11.5px]">
            <span className="font-semibold text-fg">#{no}</span>
            <span className="text-fg-3 tabular-nums">{clock(start)}</span>
            <Tooltip content={s.timing ?? ''}>
              <span className="rounded-full px-1.5 py-px text-[10.5px] text-fg-2 tabular-nums milled">{s.duration.toFixed(1)} s</span>
            </Tooltip>
            <span className={cn('ml-auto min-w-0 truncate text-[10.5px] font-medium', st.tone)} title={st.label}>
              {st.label}
            </span>
            <Menu
              align="end"
              trigger={
                <IconButton label={`Shot ${no} options`} size="xs">
                  <MoreHorizontal className="size-3.5" />
                </IconButton>
              }
            >
              <MenuItem icon={<ImageIcon />} onSelect={() => void shoot(p, [s.id], 'keyframes')}>
                Paint the keyframe
              </MenuItem>
              <MenuItem icon={<Film />} onSelect={() => void shoot(p, [s.id], 'clips')}>
                Shoot the clip
              </MenuItem>
              <MenuItem icon={<Workflow />} onSelect={() => void openWorkflow(p, s.id, 'keyframe')}>
                Keyframe workflow in ComfyUI
              </MenuItem>
              <MenuItem icon={<Workflow />} disabled={!s.model} onSelect={() => void openWorkflow(p, s.id, 'clip')}>
                Clip workflow in ComfyUI
              </MenuItem>
              <MenuSeparator />
              <MenuItem icon={<Sparkles />} onSelect={() => void shoot(p, [s.id], 'both')}>
                New keyframe and clip
              </MenuItem>
              {s.status === 'rendering' && (
                <>
                  <MenuSeparator />
                  <MenuItem icon={<X />} onSelect={() => void cancelShot(p.id, s.id)}>
                    Cancel the render
                  </MenuItem>
                </>
              )}
            </Menu>
          </div>
          <div className="mt-0.5 truncate text-[11px] text-accent">{cameraShort(s.camera)}</div>
          <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-fg-2">{s.action || s.title}</div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {s.people.map((x) => (
              <span key={x.name} className="rounded-full px-1.5 py-px text-[10.5px] text-fg-2 milled">
                {x.name} <span className="text-fg-3">{x.side[0].toUpperCase()}</span>
              </span>
            ))}
            {s.lipSync && <span className="rounded-full px-1.5 py-px text-[10.5px] text-accent milled">lip sync</span>}
            {checked && (
              <Tooltip content={qaLine(s) ?? 'Checked'}>
                <span className="flex items-center gap-0.5 rounded-full px-1.5 py-px text-[10.5px] text-success milled">
                  <ShieldCheck className="size-2.5" /> checked
                </span>
              </Tooltip>
            )}
            {review.length > 0 && (
              <Tooltip content={review.join(' · ')}>
                <span className="flex items-center gap-0.5 rounded-full px-1.5 py-px text-[10.5px] text-warning milled">
                  <ShieldAlert className="size-2.5" /> needs a look
                </span>
              </Tooltip>
            )}
            {s.endFrameAssetId && (
              <button type="button" onClick={() => onOpen(s.endFrameAssetId!)} className="flex items-center gap-0.5 rounded-full px-1.5 py-px text-[10.5px] text-fg-2 milled hover:text-fg" aria-label={`Shot ${no}: its last frame`}>
                <ArrowRight className="size-2.5" /> last frame
              </button>
            )}
            {s.continuity === 'continue' && (
              <span className="flex items-center gap-0.5 rounded-full px-1.5 py-px text-[10.5px] text-fg-2 milled">
                <Link2 className="size-2.5" /> continues
              </span>
            )}
            {s.model && (
              <Tooltip content={s.model.reason}>
                <span className="truncate rounded-full px-1.5 py-px text-[10.5px] text-fg-3 milled">
                  {recipe?.name ?? s.model.recipeId} · {s.model.path}
                </span>
              </Tooltip>
            )}
          </div>
        </div>
      </div>
      {(s.error || notesList.length > 0) && (
        <button type="button" onClick={() => setNotes((v) => !v)} className="mt-1.5 flex w-full items-center gap-1.5 text-left text-[11px] text-warning">
          <AlertTriangle className="size-3 shrink-0" />
          <span className="truncate">{s.error ? <span className="text-danger">{s.error}</span> : `${notesList.length} note${notesList.length === 1 ? '' : 's'}${review.length ? ` — ${review.length} from the picture checks` : ''}`}</span>
        </button>
      )}
      <AnimatePresence initial={false}>
        {notes && notesList.length > 0 && (
          <motion.ul initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }} className="overflow-hidden">
            {notesList.map((n) => (
              <li key={n} className="mt-1 pl-4.5 text-[11px] leading-snug text-fg-3">
                {n}
              </li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
