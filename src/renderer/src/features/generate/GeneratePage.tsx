import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import {
  AlertTriangle,
  AudioLines,
  ChevronDown,
  Clapperboard,
  Copy,
  Download,
  FastForward,
  Film,
  FolderOpen,
  ImageIcon,
  LayoutGrid,
  Mic2,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
  X
} from 'lucide-react'
import type { Asset, Character, GenJob, ParamSpec, RecipeInfo } from '@shared/types'
import { errorText, invoke, streamLlm } from '@/lib/api'
import { sceneImageRequest } from '@/lib/characters'
import { voiceReferences } from '@/lib/voice-refs'
import { isFlowCanceled, startFlow, type FlowRun } from '@/lib/flows'
import { defaultLlm } from '@/lib/llm'
import { cleanNegative, negativeAsk, negativeSystem } from '@/lib/negative-prompt'
import { SavedPromptsButton } from './SavedPrompts'
import { isPhone, useCompact } from '@/lib/platform'
import { useVoiceStudio } from '@/features/voicestudio/store'
import { cn, formatBytes, formatEta } from '@/lib/utils'
import { ease, spring, springSoft } from '@/lib/motion'
import { Page } from '@/components/shell/page'
import { NsfwJobImg } from '@/components/nsfw'
import { AssetLightbox, AssetThumb, downloadAssets, REVEAL_LABEL, RevealIcon } from '@/components/media'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Textarea } from '@/components/ui/input'
import { Badge, EmptyState, Field, GlowRing, ProgressBar, Spinner } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator, Popover, Tooltip } from '@/components/ui/overlay'
import { db, useCollection, useCollectionLoaded, useDoc } from '@/stores/db'
import { askToDelete } from '@/features/assets/ask-delete'
import { isActive, isGenerateJob, jobStatusText, retryJob, useGen } from '@/stores/gen'
import { regenerate } from '@/lib/regenerate'
import { toast } from '@/stores/toast'
import { JobModelsFix } from '@/components/shell/job-tray'
import { chosenFiles, RunMissingContext, runHint, runMissing, RunWhere, useRunAvailability, useRunHereArmed } from '@/components/run-where'
import { InstallModelsCard, useInstallSizes } from '../models/install'
import { LiveDot, Pane, PaneTabs } from './mobile'
import { CastPicker, ParamControl, StyleTags } from './params'
import { ParamSections } from './sections'
import { autoSize, changed, groupOf, keptOnReset, resolved, visible } from './spec'
import { useGenerateForm } from './form'
import { extendInGenerate } from './extend'
import { StyleButton } from '@/components/image-styles'
import { applyStyleToGenerate, styleNow } from '@/lib/image-styles'
import { PromptField, refContext, useRefs } from '@/components/ref-tags'
import { remapRefTags, shiftRefTags } from '@shared/ref-tags'
import { enhanceSpec } from '@shared/enhance'

// Voice panel is built separately; load it only if present.
const voiceModules = import.meta.glob<{ VoicePanel: ComponentType }>('./VoicePanel.tsx')
const VoicePanel = voiceModules['./VoicePanel.tsx'] ? lazy(() => voiceModules['./VoicePanel.tsx']().then((m) => ({ default: m.VoicePanel }))) : null
// VoiceStudio (packaged, `@shared/voicestudio`) is the Voice studio's main view on the PC; Stitch's own text to speech
// stays one switch away (and is all a phone gets: VoiceStudio's page only runs on the PC).
const VoiceStudioPane = lazy(() => import('@/features/voicestudio/VoiceStudioPane').then((m) => ({ default: m.VoiceStudioPane })))
const VoiceStudioMenu = lazy(() => import('@/features/voicestudio/VoiceStudioPane').then((m) => ({ default: m.VoiceStudioMenu })))

type Tab = 'image' | 'video' | 'audio' | 'voice'

/** Form state survives tab switches and navigation (`./form.ts`). */
const useForm = useGenerateForm

/** Most runs queued by one click of Generate (the job queue takes at most 8). */
const MAX_COUNT = 8

const TAB_META: Record<Tab, { label: string; icon: React.ReactNode }> = {
  image: { label: 'Image', icon: <ImageIcon /> },
  video: { label: 'Video', icon: <Clapperboard /> },
  audio: { label: 'Audio', icon: <AudioLines /> },
  voice: { label: 'Voice', icon: <Mic2 /> }
}

function RecipePicker({ kind, recipes, value, onChange }: { kind: Tab; recipes: RecipeInfo[]; value?: RecipeInfo; onChange: (id: string) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  // Phones get a bottom sheet instead of a popover.
  const compact = useCompact()
  const list = recipes.filter((r) => r.kind === kind)
  const sizes = useInstallSizes(open ? list.filter((r) => r.builtin && !r.available && !r.runs?.blocked).map((r) => r.id) : [])
  const trigger = (
    <button
      {...(compact ? { 'data-state': open ? 'open' : 'closed', onClick: () => setOpen(true) } : {})}
      className="group flex w-full items-center gap-3 rounded-xl border border-line bg-white/[0.03] p-2.5 text-left transition hover:border-line-strong hover:bg-white/[0.06] max-md:active:scale-[0.99]"
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-grad text-white [&>svg]:size-4">{TAB_META[kind].icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          <span className="min-w-0 truncate">{value?.name ?? 'Choose a model'}</span>
          {value && !value.available && <Badge tone="warning">{runHint(value) ?? 'Missing files'}</Badge>}
        </div>
        <div className="truncate text-[11.5px] text-fg-3">{value ? `${value.family} · ${value.estSeconds ? formatEta(value.estSeconds) : ''}` : ''}</div>
      </div>
      <ChevronDown className="size-4 shrink-0 text-fg-3 transition-transform duration-300 group-data-[state=open]:rotate-180" />
    </button>
  )
  const body = (
    <div className="max-h-[420px] overflow-y-auto max-md:max-h-none">
      {list.map((r) => (
        <button
          key={r.id}
          onClick={() => {
            onChange(r.id)
            setOpen(false)
          }}
          className={cn('relative flex w-full items-start gap-3 rounded-xl p-2.5 text-left transition-colors', value?.id === r.id ? 'text-fg' : 'text-fg-2 hover:bg-white/[0.05]')}
        >
          {value?.id === r.id && <motion.span layoutId="recipe-active" className="absolute inset-0 rounded-xl bg-white/[0.07]" transition={springSoft} />}
          <div className="relative min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-fg">
              {r.name}
              {!r.builtin && <Badge tone="accent">Skill</Badge>}
              {!r.available && <Badge tone="warning">{runHint(r) ?? 'Not installed'}</Badge>}
            </div>
            <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{r.description}</div>
            {!r.available && r.runs?.blocked ? (
              <div className="mt-1 text-[11px] text-warning/90">
                {r.runs.blocked.nodeName} runs {kind} jobs and needs: {r.runs.blocked.missing.join(', ')}
                {r.runs.blocked.copyable ? <span className="font-semibold text-accent"> · on this PC, copy it over</span> : null}
              </div>
            ) : !r.available && r.missing?.length ? (
              <div className="mt-1 text-[11px] text-warning/90">
                {sizes[r.id] ? <span className="font-semibold text-accent">Download available · {formatBytes(sizes[r.id])}</span> : <>Needs: {r.missing.join(', ')}</>}
              </div>
            ) : null}
          </div>
          {r.estSeconds ? <span className="relative mt-0.5 text-[11px] text-fg-3 tabular-nums">{formatEta(r.estSeconds)}</span> : null}
        </button>
      ))}
    </div>
  )
  if (compact) {
    return (
      <>
        {trigger}
        <Dialog open={open} onOpenChange={setOpen} title={`${TAB_META[kind].label} models`} description={value ? `Using ${value.name}` : undefined}>
          <div className="p-2 pb-3">{body}</div>
        </Dialog>
      </>
    )
  }
  return (
    <Popover open={open} onOpenChange={setOpen} className="w-[380px] p-1.5" trigger={trigger}>
      {body}
    </Popover>
  )
}

/** The form is carrying a clip on: which one, and that the result is joined onto it — × stops (the settings stay). */
function ExtendingChip({ clipId, onClear }: { clipId: string; onClear: () => void }): React.JSX.Element {
  const clip = useDoc('assets', clipId)
  return (
    <div className="flex items-center gap-3 rounded-xl border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] p-2 pr-2.5">
      {clip ? <AssetThumb asset={clip} className="h-10 w-16 shrink-0 rounded-lg" fit="cover" /> : <div className="h-10 w-16 shrink-0 rounded-lg bg-white/[0.04]" />}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-fg">
          <FastForward className="size-3.5 text-accent" /> Extending
        </div>
        <div className="truncate text-[11.5px] text-fg-3">{clip ? `${clip.name} — joined onto it when it’s done` : 'That clip is gone from the library'}</div>
      </div>
      <IconButton label="Stop extending" size="sm" variant="ghost" onClick={onClear}>
        <X className="size-3.5" />
      </IconButton>
    </div>
  )
}

/** Phone: the hover actions of a result live in a "⋯" menu that's always visible. */
/** The same render again with a new seed (it joins the feed like this one). */
async function again(a: Asset): Promise<void> {
  try {
    await regenerate(a)
  } catch (err) {
    toast.error('Couldn’t make it again', errorText(err))
  }
}

function JobMenu({ asset, onReuse, onAnimate, onExtend }: { asset: Asset; onReuse: () => void; onAnimate: () => void; onExtend: () => void }): React.JSX.Element {
  return (
    <div className="absolute top-1.5 right-1.5" onClick={(e) => e.stopPropagation()}>
      <Menu
        align="end"
        trigger={
          <motion.button whileTap={{ scale: 0.88 }} transition={spring} aria-label="Actions" className="grid size-9 place-items-center rounded-full bg-black/45 text-white/90 ring-1 ring-white/10 backdrop-blur-md">
            <MoreHorizontal className="size-4" />
          </motion.button>
        }
      >
        {asset.kind === 'image' && (
          <MenuItem icon={<Film />} onSelect={onAnimate}>
            Animate with H3
          </MenuItem>
        )}
        {asset.kind === 'video' && (
          <MenuItem icon={<FastForward />} onSelect={onExtend}>
            Extend
          </MenuItem>
        )}
        <MenuItem icon={<RefreshCw />} onSelect={() => void again(asset)}>
          Regenerate
        </MenuItem>
        <MenuItem icon={<RotateCcw />} onSelect={onReuse}>
          Reuse settings
        </MenuItem>
        <MenuItem icon={<Download />} onSelect={() => void downloadAssets([asset])}>
          Download
        </MenuItem>
        <MenuItem icon={<RevealIcon />} onSelect={() => void invoke('sys:showInFolder', asset.path)}>
          {REVEAL_LABEL}
        </MenuItem>
        <MenuSeparator />
        <MenuItem icon={<Trash2 />} danger onSelect={() => askToDelete([asset.id])}>
          Delete
        </MenuItem>
      </Menu>
    </div>
  )
}

function JobCard({ job, onOpen, onReuse, onAnimate, onExtend }: { job: GenJob; onOpen: (id: string) => void; onReuse: (j: GenJob) => void; onAnimate: (assetId: string) => void; onExtend: (a: Asset) => void }): React.JSX.Element {
  const assets = useCollection('assets')
  const assetsIn = useCollectionLoaded('assets')
  const cancel = useGen((s) => s.cancel)
  const compact = useCompact()
  const outs = job.outputs.map((id) => assets.find((a) => a.id === id)).filter(Boolean) as Asset[]
  // Its results were deleted since (not just not loaded yet): a finished card, not one that looks like it's running.
  const deleted = job.status === 'done' && job.outputs.length > 0 && !outs.length && assetsIn
  const pct = job.progress?.max ? job.progress.value / job.progress.max : undefined
  const aspect = String(job.params.aspect ?? (job.kind === 'video' ? '16:9' : '1:1')).replace(':', ' / ')
  // Audio cards are wide strips on desktop; the phone's two-column grid needs them squarer.
  const audioAspect = compact ? '5 / 4' : '16 / 7'

  return (
    <motion.div layout initial={{ opacity: 0, scale: 0.97, y: 10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring} className="group relative max-md:space-y-2.5">
      {outs.length ? (
        outs.map((a) => (
          <div key={a.id} style={{ aspectRatio: a.kind === 'audio' ? audioAspect : a.width && a.height ? `${a.width} / ${a.height}` : aspect }}>
          <AssetThumb asset={a} onClick={() => onOpen(a.id)} className="size-full" fit="cover">
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent p-3 pt-10 opacity-0 transition-opacity duration-300 group-hover:opacity-100">
              <div className="line-clamp-2 text-[11.5px] text-white/85">{a.prompt}</div>
            </div>
            {compact ? (
              <JobMenu asset={a} onReuse={() => onReuse(job)} onAnimate={() => onAnimate(a.id)} onExtend={() => onExtend(a)} />
            ) : (
              <div className="absolute top-2 right-2 flex gap-1 opacity-0 transition-opacity duration-200 group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
                {a.kind === 'image' && (
                  <Tooltip content="Animate with H3">
                    <IconButton label="Animate" size="sm" variant="glass" onClick={() => onAnimate(a.id)}>
                      <Film className="size-3.5" />
                    </IconButton>
                  </Tooltip>
                )}
                {a.kind === 'video' && (
                  <Tooltip content="Extend — carry it on from its last frame, the clip as reference">
                    <IconButton label="Extend" size="sm" variant="glass" onClick={() => onExtend(a)}>
                      <FastForward className="size-3.5" />
                    </IconButton>
                  </Tooltip>
                )}
                <Tooltip content="Regenerate (new seed)">
                  <IconButton label="Regenerate" size="sm" variant="glass" onClick={() => void again(a)}>
                    <RefreshCw className="size-3.5" />
                  </IconButton>
                </Tooltip>
                <Tooltip content="Reuse settings">
                  <IconButton label="Reuse" size="sm" variant="glass" onClick={() => onReuse(job)}>
                    <RotateCcw className="size-3.5" />
                  </IconButton>
                </Tooltip>
                <Tooltip content="Download">
                  <IconButton label="Download" size="sm" variant="glass" onClick={() => void downloadAssets([a])}>
                    <Download className="size-3.5" />
                  </IconButton>
                </Tooltip>
                <Tooltip content="Show in folder">
                  <IconButton label="Show in folder" size="sm" variant="glass" onClick={() => invoke('sys:showInFolder', a.path)}>
                    <FolderOpen className="size-3.5" />
                  </IconButton>
                </Tooltip>
                <Tooltip content="Delete">
                  <IconButton label="Delete" size="sm" variant="glass" onClick={() => askToDelete([a.id])}>
                    <Trash2 className="size-3.5" />
                  </IconButton>
                </Tooltip>
              </div>
            )}
          </AssetThumb>
          </div>
        ))
      ) : (
        <div className="relative overflow-hidden rounded-xl bg-white/[0.03] ring-1 ring-line" style={{ aspectRatio: job.kind === 'audio' ? audioAspect : aspect }}>
          {job.preview ? <NsfwJobImg job={job} src={job.preview} className="absolute inset-0 size-full object-cover" /> : isActive(job) && (job.status === 'running' || job.promptId) && (
            <div className="shimmer absolute inset-0 grid place-items-center">
              <Spinner className="size-12" />
            </div>
          )}
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent p-3 pt-12">
            {job.status === 'error' || job.status === 'canceled' ? (
              <>
                {job.status === 'error' ? (
                  <div className="flex items-start gap-2 text-[11.5px] text-danger">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span className="line-clamp-3">{job.error}</span>
                  </div>
                ) : (
                  <div className="text-[11.5px] text-white/60">Canceled</div>
                )}
                {/* Its prompt and settings live only on this card now: run it again, or put them back in the form. */}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button size="xs" variant="glass" icon={<RefreshCw className="size-3" />} onClick={() => void retryJob(job).catch((err) => toast.error('Couldn’t start it again', errorText(err)))}>
                    Retry
                  </Button>
                  <Button size="xs" variant="glass" icon={<RotateCcw className="size-3" />} onClick={() => onReuse(job)}>
                    Reuse settings
                  </Button>
                </div>
              </>
            ) : deleted ? (
              <div className="text-[11.5px] text-white/60">Deleted from the library</div>
            ) : (
              <>
                <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-white/85">
                  <AnimatePresence mode="wait" initial={false}>
                    <motion.span key={jobStatusText(job).replace(/[\d/]+$/, '')} initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -3 }} transition={{ duration: 0.18 }} className="min-w-0 truncate">
                      {jobStatusText(job)}
                    </motion.span>
                  </AnimatePresence>
                  <span className="tabular-nums">{pct !== undefined ? `${Math.round(pct * 100)}%` : ''}</span>
                </div>
                {/* Waiting isn't progress: no bar until ComfyUI takes the job. */}
                {isActive(job) && (job.status === 'running' || job.promptId) ? <ProgressBar value={pct} /> : job.waiting === 'models' ? <JobModelsFix job={job} className="mt-0" /> : <div className="h-[3px] rounded-full bg-white/10" />}
              </>
            )}
          </div>
          {isActive(job) && (
            <button onClick={() => void cancel(job.id)} className="absolute top-2 right-2 grid size-7 place-items-center rounded-lg bg-black/50 text-white/80 opacity-0 backdrop-blur transition group-hover:opacity-100 hover:text-white max-md:top-1.5 max-md:right-1.5 max-md:size-9 max-md:rounded-full max-md:opacity-100" title="Cancel">
              <X className="size-3.5" />
            </button>
          )}
          {!isActive(job) && (
            <button onClick={() => void invoke('gen:dismiss', [job.id]).then(() => useGen.setState((s) => { const j = { ...s.jobs }; delete j[job.id]; return { jobs: j } }))} aria-label="Dismiss" className="absolute top-2 right-2 grid size-7 place-items-center rounded-lg bg-black/50 text-white/80 opacity-0 backdrop-blur transition group-hover:opacity-100 max-md:top-1.5 max-md:right-1.5 max-md:size-9 max-md:rounded-full max-md:opacity-100" title="Dismiss">
              <X className="size-3.5" />
            </button>
          )}
        </div>
      )}
    </motion.div>
  )
}

function GeneratorPanel({ kind }: { kind: Tab }): React.JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const recipes = useGen((s) => s.recipes)
  const submit = useGen((s) => s.submit)
  const jobs = useGen((s) => s.jobs)
  const form = useForm()
  const [busy, setBusy] = useState(false)
  const [enhancing, setEnhancing] = useState(false)
  // The negative prompt written / improved by a text model, and what it was before (Undo).
  const [negBusy, setNegBusy] = useState(false)
  const [negUndo, setNegUndo] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<string | null>(null)
  // Phone: the two columns become Create / Results panes.
  const compact = useCompact()
  const [view, setView] = useState<'create' | 'results'>('create')
  const controlsScroll = useRef<HTMLDivElement>(null)
  const resultsScroll = useRef<HTMLDivElement>(null)
  const kindRecipes = recipes.filter((r) => r.kind === kind)
  const recipe = kindRecipes.find((r) => r.id === form.recipe[kind]) ?? kindRecipes.find((r) => r.available) ?? kindRecipes[0]
  const params = (recipe && form.params[recipe.id]) ?? {}
  // What @image / @audio / @video tags in the prompt point at (the pictures and sounds set below).
  const promptRefs = useRefs(recipe, params)
  const prompt = form.prompt[kind] ?? ''
  const promptSpec = recipe?.params.find((p) => p.type === 'prompt')
  const hasRefs = !!recipe?.params.some((p) => p.type === 'images')
  /** Song recipes (style tags + lyrics) get genre/mood/vocal tag chips. */
  const music = kind === 'audio' && !!recipe?.params.some((p) => p.key === 'lyrics')
  /** Every param's value, defaults included (what the recipe will use). */
  const values = useMemo(() => resolved(recipe, params), [recipe, params])
  // Where it runs: with a linked PC in this kind's layout, the recipe and the files picked must be there.
  const picked = useMemo(() => chosenFiles(recipe, values), [recipe, values])
  const avail = useRunAvailability(recipe?.id, picked)
  const missingPicks = useMemo(() => runMissing(avail), [avail])
  const [runHere] = useRunHereArmed(recipe?.id)
  const patch = (next: Record<string, unknown>): void => {
    if (!recipe) return
    form.set((s) => ({ params: { ...s.params, [recipe.id]: { ...(s.params[recipe.id] ?? {}), ...next } } }))
  }
  const setParam = (key: string, v: unknown): void => {
    const next: Record<string, unknown> = { [key]: v }
    // An aspect or quality preset replaces an exact size; a new upscale factor replaces an exact hires size.
    if (key === 'aspect' || key === 'quality') Object.assign(next, { width: 0, height: 0 })
    if (key === 'hiresScale') Object.assign(next, { hiresWidth: 0, hiresHeight: 0 })
    // A mask belongs to the picture it was painted on.
    if (key === 'initImage' && v !== params.initImage) next.mask = undefined
    patch(next)
  }
  const resetDefaults = (): void => {
    if (!recipe) return
    const keep = Object.fromEntries(recipe.params.filter(keptOnReset).map((s) => [s.key, params[s.key]]))
    form.set((s) => ({ params: { ...s.params, [recipe.id]: keep } }))
  }

  // Arrive with a cast from a character page.
  const incomingCast = (location.state as { cast?: string[] } | null)?.cast
  useEffect(() => {
    if (incomingCast?.length) form.set(() => ({ cast: incomingCast }))
  }, [incomingCast]) // eslint-disable-line react-hooks/exhaustive-deps

  // Arrive with a first frame from "Animate".
  const incoming = (location.state as { firstFrame?: string } | null)?.firstFrame
  const consumed = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (kind !== 'video' || !incoming || consumed.current === incoming) return
    consumed.current = incoming
    const h3 = kindRecipes.find((r) => r.id === 'h3-fast')
    if (h3) {
      form.set((s) => ({ recipe: { ...s.recipe, video: h3.id }, params: { ...s.params, [h3.id]: { ...(s.params[h3.id] ?? {}), firstFrame: incoming } } }))
    }
  }, [kind, incoming, kindRecipes, form])

  // Only what was started here: stories, chats, characters, the Studio and other background work live in the job tray.
  // One card per render: a chain's earlier steps (the base picture the image editor then puts the cast into) showed as a
  // second result. The step before stays only when the one after it failed — it's what the render left.
  const feed = useMemo(
    () =>
      Object.values(jobs)
        .filter((j) => j.kind === kind && isGenerateJob(j) && !(j.next && jobs[j.next] && jobs[j.next].status !== 'error' && jobs[j.next].status !== 'canceled'))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 60),
    [jobs, kind]
  )
  const running = feed.filter(isActive).length
  const failed = feed.filter((j) => j.status === 'error' || j.status === 'canceled')
  const dismiss = (ids: string[]): void => {
    void invoke('gen:dismiss', ids)
    useGen.setState((s) => {
      const next = { ...s.jobs }
      for (const id of ids) delete next[id]
      return { jobs: next }
    })
  }

  // "Reuse seed": the seeds of the result whose settings were reused, else of the latest result of this model.
  const lastSeeds = useMemo(() => {
    if (!recipe) return {}
    const reused = form.seedsFrom[recipe.id]
    if (reused) return reused
    return feed.find((j) => j.recipeId === recipe.id && j.seeds)?.seeds ?? {}
  }, [recipe, form.seedsFrom, feed])

  const enhance = async (): Promise<void> => {
    if (!defaultLlm()) return toast.error('No text model', 'Add one in Connectors to enhance prompts.')
    if (!prompt.trim()) return
    setEnhancing(true)
    const original = prompt
    let run: FlowRun | undefined
    try {
      // An automation (lib/flows.ts): the text model goes where it fits next to the model that renders next,
      // so rewriting the prompt doesn't push the image / video model out. Generate itself stays as it is.
      const next = recipe?.kind === 'image' ? { image: { intent: original, recipeId: recipe.id } } : recipe?.kind === 'video' ? { video: { recipeId: recipe.id } } : {}
      // as much as the idea needs: every shot it names, its lines word for word, the clip's length (`@shared/enhance`)
      const spec = enhanceSpec(kind === 'video' || kind === 'audio' ? kind : 'image', original, { seconds: kind === 'video' && typeof values.duration === 'number' ? values.duration : undefined })
      run = await startFlow({ kind: 'generate-enhance', label: 'Enhance', prompt: original, needs: { text: { purpose: 'creative', context: Math.max(2048, spec.maxTokens + 1536) }, ...next } })
      const llm = run.llm ?? defaultLlm()!
      const r = await run.step('text', () =>
        streamLlm({ connectorId: llm.connectorId, model: llm.model, system: spec.system, messages: [{ role: 'user', content: [refContext(promptRefs), original].filter(Boolean).join('\n\n') }], maxTokens: spec.maxTokens, temperature: 0.8, effort: 'low' }, (full) =>
          form.set((s) => ({ prompt: { ...s.prompt, [kind]: full } }))
        ).done
      )
      form.set((s) => ({ prompt: { ...s.prompt, [kind]: r.text.trim() || original } }))
    } catch (err) {
      form.set((s) => ({ prompt: { ...s.prompt, [kind]: original } }))
      if (!isFlowCanceled(err)) toast.error('Enhance failed', errorText(err))
    } finally {
      run?.done()
      setEnhancing(false)
    }
  }

  /** The negative prompt for this model, written from the prompt — or the one there improved (`lib/negative-prompt.ts`). */
  const writeNegative = async (): Promise<void> => {
    if (!defaultLlm()) return toast.error('No text model', 'Add one in Connectors to write negative prompts.')
    if (!prompt.trim()) return toast.info('Write the prompt first', 'The negative prompt is written for it.')
    const before = String(params.negative ?? '')
    setNegBusy(true)
    let run: FlowRun | undefined
    try {
      // Like Enhance: the text model goes where it fits next to the model that renders next.
      const next = recipe?.kind === 'image' ? { image: { intent: prompt, recipeId: recipe.id } } : recipe?.kind === 'video' ? { video: { recipeId: recipe.id } } : {}
      run = await startFlow({ kind: 'generate-enhance', label: 'Negative prompt', prompt, needs: { text: { purpose: 'creative', context: 4096 }, ...next } })
      const llm = run.llm ?? defaultLlm()!
      const r = await run.step('text', () =>
        streamLlm({ connectorId: llm.connectorId, model: llm.model, system: negativeSystem(recipe, kind, !!before.trim()), messages: [{ role: 'user', content: negativeAsk(prompt, before) }], maxTokens: 700, temperature: 0.4, effort: 'off' }, (full) => setParam('negative', cleanNegative(full, prompt))).done
      )
      const clean = cleanNegative(r.text, prompt)
      setParam('negative', clean || before)
      setNegUndo(clean && clean !== before ? before : null)
    } catch (err) {
      setParam('negative', before)
      if (!isFlowCanceled(err)) toast.error('Couldn’t write the negative prompt', errorText(err))
    } finally {
      run?.done()
      setNegBusy(false)
    }
  }

  const generate = async (): Promise<void> => {
    if (!recipe) return
    if (promptSpec && !prompt.trim()) return toast.info('Write a prompt first')
    setBusy(true)
    // The feed shows only jobs started here.
    const origin = { type: 'generate' as const, id: kind }
    try {
      const cast = form.cast.map((id) => db.get('characters', id)).filter((c): c is Character => !!c)
      if (kind === 'image' && cast.length) {
        // The model and settings picked here: an edit model renders the cast from their references, a model that
        // paints from words paints and the image editor then puts them in (the scene's prompt and references win).
        const { [promptSpec?.key ?? 'prompt']: _p, images: own, initImage: _ii, mask: _m, ...mine } = params
        const req = sceneImageRequest({ prompt, characters: cast, aspect: String(values.aspect ?? '3:4'), recipeId: recipe.id, extraParams: mine })
        // The user's own reference pictures go after the cast's.
        const ownImages = Array.isArray(own) ? (own as string[]) : []
        if (ownImages.length && req.recipeId === recipe.id && Array.isArray(req.params.images)) {
          const cap = recipe.params.find((x) => x.key === 'images')?.maxItems ?? 8
          const images = [...(req.params.images as string[]), ...ownImages.filter((id) => !(req.params.images as string[]).includes(id))].slice(0, cap)
          // The user's @image tags point at their own pictures: move them to where those pictures ended up (gone = left out).
          const sent = typeof req.params.prompt === 'string' ? remapRefTags(req.params.prompt, 'image', (n) => (ownImages[n - 1] && images.includes(ownImages[n - 1]) ? images.indexOf(ownImages[n - 1]) + 1 : undefined)) : req.params.prompt
          const cut = ownImages.filter((id) => !images.includes(id)).length
          if (cut) toast.info(`${cut} of your pictures didn’t fit`, `${recipe.name} takes ${cap} pictures and the cast’s come first.`)
          req.params = { ...req.params, images, prompt: sent }
        }
        // What you wrote and picked, for Reuse settings (the prompt sent also has the cast's lines).
        req.params = { ...req.params, userPrompt: prompt, userImages: ownImages }
        await submit({ ...req, batch: form.count, label: undefined, origin })
      } else {
        const p = { ...params }
        if (promptSpec) p[promptSpec.key] = prompt
        // Characters on a reference recipe: prepend their references.
        if (cast.length && hasRefs) {
          const pictured = cast.filter((c) => c.referenceAssetId || c.sheet.front)
          const refs = pictured.map((c) => (c.referenceAssetId ?? c.sheet.front) as string)
          p.images = [...refs, ...((p.images as string[]) ?? [])]
          // The user's own picture tags move past the cast's pictures.
          if (promptSpec) p[promptSpec.key] = shiftRefTags(String(p[promptSpec.key] ?? ''), 'image', refs.length)
          // A model that takes voice references (FastH3 Omni): the cast's voices go in too — their sample, or a line
          // spoken in their voice — and the prompt says who is who, so they look and sound like themselves.
          const voiceSpec = recipe.params.find((x) => x.type === 'audios')
          if (voiceSpec) {
            const mine = (p[voiceSpec.key] as string[] | undefined) ?? []
            const voices = await voiceReferences(cast, Math.max(0, (voiceSpec.maxItems ?? 3) - mine.length))
            const voiced = cast.filter((c) => voices[c.id])
            if (voiced.length) p[voiceSpec.key] = [...voiced.map((c) => voices[c.id]), ...mine]
            if (promptSpec && voiced.length) p[promptSpec.key] = shiftRefTags(String(p[promptSpec.key] ?? ''), 'audio', voiced.length)
            // Who is who, as tags (main numbers them for the model — the reference clip's sound included).
            if (promptSpec && !/<(Picture|Audio|Video) \d+>/i.test(prompt)) {
              const who = [...pictured.map((c, i) => `@image${i + 1} is ${c.name}`), ...voiced.map((c, i) => `${c.name} speaks with the voice of @audio${i + 1}`)]
              if (who.length) p[promptSpec.key] = `${who.join('. ')}. ${String(p[promptSpec.key] ?? '')}`
            }
          }
          if (promptSpec) {
            p.userPrompt = prompt
          }
        }
        // Tagged with the cast only when the cast went into the render (references); else it's not theirs.
        await submit({ recipeId: recipe.id, params: p, batch: kind === 'image' ? form.count : 1, characterIds: cast.length && hasRefs ? cast.map((c) => c.id) : undefined, origin })
      }
      // Phone: follow the new job to Results so its live preview is on screen.
      if (compact) {
        setView('results')
        resultsScroll.current?.scrollTo({ top: 0, behavior: 'smooth' })
      }
    } catch (err) {
      toast.error('Could not start', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const reuse = (j: GenJob): void => {
    const r = recipes.find((x) => x.id === j.recipeId)
    if (!r) return
    const pKey = r.params.find((p) => p.type === 'prompt')?.key ?? 'prompt'
    // What the user wrote and picked (a cast render's prompt also carries the lines Stitch added).
    const { [pKey]: sent, userPrompt, userImages, ...rest } = j.params
    const pr = typeof userPrompt === 'string' ? userPrompt : sent
    if (Array.isArray(userImages)) rest.images = userImages
    // Pictures deleted since (an init image, a mask) can't come back.
    for (const s of r.params) {
      const v = rest[s.key]
      if ((s.type === 'image' || s.type === 'mask') && typeof v === 'string' && !db.get('assets', v)) delete rest[s.key]
      if (s.type === 'images' && Array.isArray(v)) rest[s.key] = v.filter((id) => typeof id !== 'string' || !!db.get('assets', id))
    }
    // Settings come back with a random seed; the seeds it used wait behind "reuse seed".
    const seeds = Object.fromEntries(r.params.filter((p) => p.type === 'seed').map((p) => [p.key, -1]))
    form.set((s) => ({
      recipe: { ...s.recipe, [kind]: r.id },
      params: { ...s.params, [r.id]: { ...rest, seed: -1, ...seeds } },
      prompt: { ...s.prompt, [kind]: String(pr ?? '') },
      seedsFrom: { ...s.seedsFrom, [r.id]: j.seeds ?? Object.fromEntries(Object.entries(j.params).filter(([k, v]) => k in seeds && typeof v === 'number' && v >= 0)) as Record<string, number> }
    }))
    if (compact) {
      setView('create')
      controlsScroll.current?.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }

  // Extend a clip: the video form set up to carry it on (its last frame, its end as @video1, its cast); the result is
  // joined onto it by main.
  const extend = async (a: Asset): Promise<void> => {
    try {
      await extendInGenerate(a)
      if (kind !== 'video') navigate('/generate/video')
      if (compact) setView('create')
      controlsScroll.current?.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (err) {
      toast.error('Couldn’t set up the extension', errorText(err))
    }
  }
  const extendOf = kind === 'video' && typeof params.extendOf === 'string' ? params.extendOf : undefined

  // LoRA activation words go at the end of the prompt, without duplicates.
  const insertWords = (words: string[]): void => {
    const cur = form.prompt[kind] ?? ''
    const add = words.filter((w) => w && !cur.toLowerCase().includes(w.toLowerCase()))
    if (!add.length) return
    form.set((s) => ({ prompt: { ...s.prompt, [kind]: [cur.trim(), add.join(', ')].filter(Boolean).join(cur.trim() ? ', ' : '') } }))
  }

  // Essentials stay visible; everything else sits in the recipe's sections (Sampling, Size & batch, Hires. fix…).
  const mainParams = recipe?.params.filter((p) => !groupOf(p) && p.type !== 'prompt' && visible(p, values)) ?? []
  const control = (spec: ParamSpec): React.JSX.Element => (
    <ParamControl
      key={`${recipe!.id}-${spec.key}`}
      spec={spec}
      value={params[spec.key]}
      onChange={(v) => setParam(spec.key, v)}
      baseModelMatch={recipe!.baseModelMatch}
      onInsertWords={insertWords}
      values={values}
      onPatch={patch}
      lastSeed={lastSeeds[spec.key]}
      auto={spec.type === 'size' ? autoSize(recipe, spec, values) : undefined}
      onRefRemoved={(k, n) => form.set((s) => ({ prompt: { ...s.prompt, [kind]: remapRefTags(s.prompt[kind] ?? '', k, (x) => (x < n ? x : x === n ? undefined : x - 1)) } }))}
      action={
        spec.key === 'negative' ? (
          <div className="flex items-center gap-3">
            {negUndo !== null && !negBusy && (
              <button onClick={() => (setParam('negative', negUndo), setNegUndo(null))} className="flex items-center gap-1 text-[11.5px] font-semibold text-fg-2 transition hover:text-fg">
                <RotateCcw className="size-3" /> Undo
              </button>
            )}
            <button onClick={() => void writeNegative()} disabled={negBusy || !prompt.trim()} className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125 disabled:opacity-40" title={String(params.negative ?? '').trim() ? 'Improve the negative prompt for this model with AI' : 'Write a negative prompt for this prompt and model with AI'}>
              {negBusy ? <Spinner className="size-3" /> : <Wand2 className="size-3" />} {String(params.negative ?? '').trim() ? 'Improve' : 'Write with AI'}
            </button>
          </div>
        ) : undefined
      }
    />
  )

  const controls = (
    <RunMissingContext.Provider value={missingPicks}>
    <div className="flex w-[380px] shrink-0 flex-col border-r border-line max-md:h-full max-md:w-full max-md:border-r-0">
      <div ref={controlsScroll} className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 max-md:px-4 max-md:pt-4 max-md:pb-6">
        {extendOf && <ExtendingChip clipId={extendOf} onClear={() => setParam('extendOf', undefined)} />}
        {kind === 'image' && (
          <StyleButton
            value={form.style && styleNow(form.style)?.recipeId === recipe?.id ? form.style : undefined}
            applyLabel="Use here"
            onApply={async (style, optional) => {
              const r = await applyStyleToGenerate(style, optional)
              if (r.notes[0]) toast.info(style.name, r.notes[0])
            }}
          />
        )}
        <RecipePicker kind={kind} recipes={recipes} value={recipe} onChange={(id) => form.set((s) => ({ recipe: { ...s.recipe, [kind]: id } }))} />
        {recipe?.runs ? <RunWhere key={recipe.id} recipeId={recipe.id} files={picked} label={recipe.name} availability={avail} /> : recipe && !recipe.available && <InstallModelsCard key={recipe.id} recipe={recipe} />}
        {promptSpec && (
          <Field
            label={promptSpec.label || 'Prompt'}
            help={promptSpec.help}
            action={
              <div className="flex items-center gap-3">
                <SavedPromptsButton
                  kind={kind}
                  prompt={prompt}
                  negative={recipe?.params.some((p) => p.key === 'negative') ? String(params.negative ?? '') : undefined}
                  recipeId={recipe?.id}
                  onUse={(p) => {
                    form.set((s) => ({ prompt: { ...s.prompt, [kind]: p.prompt } }))
                    if (p.negative !== undefined && recipe?.params.some((x) => x.key === 'negative')) setParam('negative', p.negative)
                  }}
                />
                <button onClick={() => void enhance()} disabled={enhancing || !prompt.trim()} className="flex items-center gap-1 text-[11.5px] font-semibold text-accent transition hover:brightness-125 disabled:opacity-40">
                  {enhancing ? <Spinner className="size-3" /> : <Wand2 className="size-3" />} Enhance
                </button>
              </div>
            }
          >
            <PromptField
                wrap={(field) => (
                  <div className="glow-border rounded-[12px]" data-active={enhancing || undefined}>
                    <GlowRing />
                    {field}
                  </div>
                )}
                refs={promptRefs}
                syntax={recipe?.refSyntax}
                modelName={recipe?.name}
                value={prompt}
                minRows={compact ? 4 : 5}
                maxRows={compact ? 9 : 14}
                placeholder={kind === 'video' ? 'Describe the shots, motion and the sound…' : kind === 'audio' ? (music ? 'Genre, mood, instruments, vocals, tempo…' : 'Describe the music or sound…') : 'Describe what you want to see…'}
                onChange={(v) => form.set((s) => ({ prompt: { ...s.prompt, [kind]: v } }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void generate()
                }}
              />
            {music && <StyleTags value={prompt} onChange={(v) => form.set((s) => ({ prompt: { ...s.prompt, [kind]: v } }))} />}
          </Field>
        )}
        {(kind === 'image' || hasRefs) && (
          <Field label="Cast" help={form.cast.length ? (recipe?.params.some((p) => p.type === 'audios') ? 'Their reference pictures and voices keep these characters on-model and sounding like themselves.' : 'Locked references keep these characters on-model.') : undefined}>
            <CastPicker value={form.cast} onChange={(cast) => form.set(() => ({ cast }))} />
          </Field>
        )}
        {mainParams.map(control)}
        {recipe && (
          <div className="space-y-2">
            <div className="flex h-5 items-center justify-between">
              <span className="label-caps">Settings</span>
              <AnimatePresence initial={false}>
                {changed(recipe, params) && (
                  <motion.button
                    initial={{ opacity: 0, x: 6 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: 6 }}
                    transition={{ duration: 0.2, ease }}
                    onClick={resetDefaults}
                    className="flex items-center gap-1 text-[11px] font-semibold tracking-wide text-accent uppercase transition hover:brightness-125"
                  >
                    <RotateCcw className="size-3" /> Reset to defaults
                  </motion.button>
                )}
              </AnimatePresence>
            </div>
            <ParamSections
              recipe={recipe}
              values={values}
              open={form.open}
              onOpen={(id, open) => form.set((s) => ({ open: { ...s.open, [id]: open } }))}
              onToggle={(key, on) => setParam(key, on)}
              render={control}
            />
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 border-t border-line p-4 max-md:px-3 max-md:py-3">
        {kind === 'image' && (
          <Tooltip content={`Batch count: ${form.count} run${form.count === 1 ? '' : 's'}${values.seed !== undefined && Number(values.seed) >= 0 ? ', each with the next seed' : ''}`}>
            <div className="flex h-11 items-center rounded-xl border border-line max-md:h-12 max-md:bg-white/[0.03]">
              <button onClick={() => form.set((s) => ({ count: Math.max(1, s.count - 1) }))} aria-label="Fewer runs" className="grid h-full w-8 place-items-center text-fg-3 hover:text-fg max-md:w-10 max-md:active:text-fg">
                <Minus className="size-3.5" />
              </button>
              <span className="w-5 text-center text-[13px] font-semibold tabular-nums">{form.count}</span>
              <button onClick={() => form.set((s) => ({ count: Math.min(MAX_COUNT, s.count + 1) }))} aria-label="More runs" className="grid h-full w-8 place-items-center text-fg-3 hover:text-fg max-md:w-10 max-md:active:text-fg">
                <Plus className="size-3.5" />
              </button>
            </div>
          </Tooltip>
        )}
        <Button variant="primary" size="lg" className="flex-1 max-md:h-12" loading={busy} disabled={!recipe || (!recipe.available && !runHere)} icon={<Sparkles className="size-4" />} onClick={() => void generate()}>
          Generate
          {recipe?.estSeconds ? <span className="ml-1 text-[12px] font-medium opacity-75">{formatEta(recipe.estSeconds)}</span> : null}
        </Button>
      </div>
    </div>
    </RunMissingContext.Provider>
  )

  const results = (
    <div ref={resultsScroll} className="min-w-0 flex-1 overflow-y-auto max-md:h-full">
      <div className={cn('sticky top-0 z-10 flex h-12 items-center justify-between border-b border-line bg-[color-mix(in_oklab,var(--panel-solid)_80%,transparent)] px-5 backdrop-blur-xl max-md:h-11 max-md:px-4', !feed.length && 'max-md:hidden')}>
        <div className="text-[12.5px] font-medium text-fg-2">
          {feed.length ? `${feed.length} generation${feed.length === 1 ? '' : 's'}` : 'Your generations'}
          {running > 0 && <span className="ml-2 text-accent">· {running} running</span>}
        </div>
        <div className="flex items-center gap-1">
          {failed.length > 0 && (
            <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} onClick={() => dismiss(failed.map((j) => j.id))}>
              Clear {failed.length} failed
            </Button>
          )}
          {feed.some((j) => j.status === 'done') && (
            <Button size="sm" variant="ghost" icon={<Copy className="size-3.5" />} onClick={() => navigate('/assets')} className="max-md:hidden">
              Open library
            </Button>
          )}
        </div>
      </div>
      {feed.length === 0 ? (
        <EmptyState
          className="h-[calc(100%-48px)] max-md:h-[calc(100%-44px)] max-md:px-6"
          icon={TAB_META[kind].icon}
          title={kind === 'video' ? 'Direct your first shot' : kind === 'audio' ? 'Make some noise' : 'Paint your first image'}
          body={kind === 'video' ? 'MiniMax H3 renders video with synced dialogue, effects and music on your GPU.' : 'Results appear here as they render, with live previews.'}
        />
      ) : (
        <div className={cn('grid gap-3 p-5 max-md:grid-cols-2 max-md:gap-2.5 max-md:p-3', kind === 'video' ? 'grid-cols-2' : kind === 'audio' ? 'grid-cols-3' : 'grid-cols-3 xl:grid-cols-4')}>
          <AnimatePresence initial={false} mode="popLayout">
            {feed.map((j) => (
              <JobCard key={j.id} job={j} onOpen={setLightbox} onReuse={reuse} onAnimate={(id) => navigate('/generate/video', { state: { firstFrame: id } })} onExtend={extend} />
            ))}
          </AnimatePresence>
        </div>
      )}
    </div>
  )

  if (compact) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <PaneTabs
          value={view}
          onChange={setView}
          items={[
            { value: 'create', label: 'Create', icon: <SlidersHorizontal /> },
            {
              value: 'results',
              label: (
                <span className="flex items-center gap-1.5">
                  Results
                  {running > 0 ? <LiveDot /> : feed.length > 0 && <span className="text-[11px] text-fg-3 tabular-nums">{feed.length}</span>}
                </span>
              ),
              icon: <LayoutGrid />
            }
          ]}
        />
        <div className="relative min-h-0 flex-1">
          <Pane active={view === 'create'} side="left">
            {controls}
          </Pane>
          <Pane active={view === 'results'} side="right">
            {results}
          </Pane>
        </div>
        <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0">
      {controls}
      {results}
      <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
    </div>
  )
}

export function GeneratePage(): React.JSX.Element {
  const { kind = 'image' } = useParams()
  const navigate = useNavigate()
  const tab = (['image', 'video', 'audio', 'voice'].includes(kind) ? kind : 'image') as Tab
  const voiceView = useVoiceStudio((s) => (isPhone ? 'tts' : s.view))
  const setVoiceView = useVoiceStudio((s) => s.setView)
  useCollection('characters')
  useCollection('assets')

  return (
    <Page scroll={false} className="flex flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-line px-5 max-md:h-auto max-md:border-b-0 max-md:px-3 max-md:pt-3 max-md:pb-1">
        <Segmented
          value={tab}
          onChange={(t) => navigate(`/generate/${t}`)}
          items={(Object.keys(TAB_META) as Tab[]).map((t) => ({ value: t, label: TAB_META[t].label, icon: TAB_META[t].icon }))}
          className="max-md:flex max-md:w-full max-md:[&>button]:h-9 max-md:[&>button]:flex-1 max-md:[&>button]:justify-center max-md:[&>button]:px-1"
        />
        {tab === 'voice' && !isPhone ? (
          <div className="flex items-center gap-2 max-md:hidden">
            <Segmented
              size="sm"
              value={voiceView}
              onChange={setVoiceView}
              items={[
                { value: 'studio', label: 'VoiceStudio' },
                { value: 'tts', label: 'Text to speech' }
              ]}
            />
            {voiceView === 'studio' && (
              <Suspense fallback={null}>
                <VoiceStudioMenu />
              </Suspense>
            )}
          </div>
        ) : (
          <div className="text-[12px] text-fg-3 max-md:hidden">Ctrl+Enter to generate</div>
        )}
      </div>
      <div className="relative min-h-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={tab} className="absolute inset-0" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.28, ease }}>
            {tab === 'voice' && voiceView === 'studio' ? (
              <Suspense fallback={<div className="grid h-full place-items-center"><Spinner className="size-12" label="Loading" /></div>}>
                <VoiceStudioPane onTts={() => setVoiceView('tts')} />
              </Suspense>
            ) : tab === 'voice' ? (
              VoicePanel ? (
                <Suspense fallback={<div className="grid h-full place-items-center"><Spinner className="size-12" label="Loading" /></div>}>
                  <VoicePanel />
                </Suspense>
              ) : (
                <EmptyState className="h-full" icon={<Mic2 />} title="Voice studio is being set up" body="Local Qwen3-TTS cloning plus ElevenLabs, OpenAI and Azure voices." />
              )
            ) : (
              <GeneratorPanel kind={tab} />
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </Page>
  )
}
