// The 3D studio's Create panel: describe a thing (a picture is painted first — any image model, its settings) or
// start from pictures — the front, and for Pixal3D multi-view the sides and back too, from the library, a character's
// sheet or any stack (`ViewsDialog`) — pick TRELLIS.2, Pixal3D, Pixal3D multi-view or Idol (with a word on whether it fits
// this PC's GPU, and an install button when its files are missing; every model's download in `ModelsDialog`), set
// anything the model has, then make it. Text → picture → model runs as one queue chain (paint → unload → model), so it
// finishes with the studio closed; several pictures wait for a pick.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Box, Check, HardDriveDownload, ImagePlus, Layers, RotateCcw, Sparkles, Type, UsersRound, Wand2, X } from 'lucide-react'
import type { GenRequest, ID, RecipeInfo } from '@shared/types'
import { MESH_MODELS, meshFit, meshModel, VIEW_LABEL, viewCount, type MeshFit, type MeshModel, type Views } from '@shared/three-d'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { errorText } from '@/lib/api'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { useDocs } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Segmented, Switch } from '@/components/ui/controls'
import { Badge, Field } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { AssetThumb, MediaSlot } from '@/components/media'
import { ImageSettingsButton } from '@/components/image-settings'
import { pickTextImageRecipe } from '@/lib/characters'
import { InstallMissingButton } from '@/features/models/install'
import { ParamSections } from '@/features/generate/sections'
import { ParamControl } from '@/features/generate/params'
import { changed, resolved } from '@/features/generate/spec'
import { useMeshGpus } from './hardware'
import { useThree } from './store'
import { meshRequest, pictureRequest } from './requests'
import { ModelsDialog } from './ModelsDialog'
import { ViewsDialog, type ViewsSource } from './ViewsDialog'

/** The tone and words of a fit verdict. */
export function FitBadge({ fit }: { fit: MeshFit | null }): React.JSX.Element | null {
  if (!fit) return null
  if (fit.verdict === 'fits') return <Badge tone="success">Fits · ~{fit.needGb} GB</Badge>
  if (fit.verdict === 'tight') return <Badge tone="warning">Tight · ~{fit.needGb} GB</Badge>
  return <Badge tone="danger">Likely too big · ~{fit.needGb} GB</Badge>
}

/** The pictures made here lately (to pick one to model) — read as a string, so job progress doesn't re-render the panel. */
function useRecentPictures(): ID[] {
  const key = useGen((s) =>
    Object.values(s.jobs)
      .filter((j) => j.origin?.type === 'three' && j.origin.sub === 'picture' && j.status === 'done')
      .sort((a, b) => b.createdAt - a.createdAt)
      .flatMap((j) => j.outputs)
      .slice(0, 8)
      .join(',')
  )
  return useMemo(() => (key ? key.split(',') : []), [key])
}

function PictureChoices({ value, onPick }: { value: ID | undefined; onPick: (id: ID) => void }): React.JSX.Element | null {
  const ids = useRecentPictures()
  const assets = useDocs('assets', ids)
  const list = assets.filter((a) => a && a.kind === 'image' && !a.hidden)
  if (!list.length) return null
  return (
    <Field label="Pick the picture to model">
      <div className="grid grid-cols-4 gap-2">
        {list.map((a) => (
          <AssetThumb key={a!.id} asset={a!} className="aspect-square" selected={a!.id === value} onClick={() => onPick(a!.id)} />
        ))}
      </div>
    </Field>
  )
}

function ModelCard({ id, recipe, fit, active, onPick }: { id: MeshModel; recipe: RecipeInfo | undefined; fit: MeshFit | null; active: boolean; onPick: () => void }): React.JSX.Element {
  const info = meshModel(id)!
  return (
    <motion.button
      whileTap={{ scale: 0.985 }}
      onClick={onPick}
      role="radio"
      aria-checked={active}
      data-on={active ? 'true' : undefined}
      className={cn('clay-btn flex w-full flex-col gap-1.5 rounded-xl p-3 text-left', active && 'outline-1 -outline-offset-1 outline-[color-mix(in_oklab,var(--accent)_42%,transparent)] outline-solid')}
    >
      <div className="flex items-center gap-2">
        <span className={cn('grid size-7 place-items-center rounded-lg [&>svg]:size-3.5', active ? 'bg-grad text-white' : 'milled text-fg-2')}>
          <Box />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">{info.name}</div>
          <div className="text-[10.5px] text-fg-3">
            {info.by} · {info.license}
          </div>
        </div>
        {recipe && !recipe.available ? <Badge tone="outline">Not installed</Badge> : <FitBadge fit={fit} />}
      </div>
      <div className="text-[11.5px] leading-snug text-fg-2">{info.blurb}</div>
      <div className="text-[10.5px] text-fg-3">Best for: {info.good}</div>
    </motion.button>
  )
}

export function CreatePanel({ onStarted }: { onStarted?: (jobs: ID[]) => void }): React.JSX.Element {
  const form = useThree((s) => s.form)
  const setForm = useThree((s) => s.setForm)
  const setMeshParams = useThree((s) => s.setMeshParams)
  const resetMeshParams = useThree((s) => s.resetMeshParams)
  const recipes = useGen((s) => s.recipes)
  const submit = useGen((s) => s.submit)
  const gpus = useMeshGpus()
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [warn, setWarn] = useState<MeshFit | null>(null)
  const [viewsOpen, setViewsOpen] = useState<ViewsSource | null>(null)
  const [viewsSource, setViewsSource] = useState<ViewsSource>('characters')
  const [modelsOpen, setModelsOpen] = useState(false)

  const info = meshModel(form.mesh)!
  const recipe = recipes.find((r) => r.id === info.recipeId)
  const values = useMemo(() => resolved(recipe, form.meshParams[form.mesh] ?? {}), [recipe, form.meshParams, form.mesh])
  const fits = useMemo(() => {
    const out: Partial<Record<MeshModel, MeshFit>> = {}
    if (gpus) for (const m of MESH_MODELS) out[m.id] = meshFit(resolved(recipes.find((r) => r.id === m.recipeId), form.meshParams[m.id] ?? {}), gpus, m.id)
    return out
  }, [gpus, recipes, form.meshParams])
  const fit = fits[form.mesh] ?? null

  const picRecipe = form.imageRecipeId ? recipes.find((r) => r.id === form.imageRecipeId && r.available) : pickTextImageRecipe(recipes)
  const fromText = form.source === 'text'
  const prompt = form.prompt.trim()
  const ready = !!recipe?.available && (fromText ? !!picRecipe && (!!prompt || !!form.pictureId) : !!form.pictureId)

  const sides = fromText ? 0 : viewCount(form.views)
  const multiRecipe = recipes.find((r) => r.id === meshModel('pixal3d-mv')?.recipeId)
  const meshFor = (picture: ID | undefined, overrides: Record<string, unknown> = {}): GenRequest => meshRequest(form.mesh, recipe, { ...form.meshParams[form.mesh], ...overrides }, picture, prompt, fromText ? {} : (form.views ?? {}))

  /** Views from a character or a stack: the front becomes the picture; several move to the multi-view model when it's installed. */
  const pickViews = (views: Views, from: string): void => {
    setViewsOpen(null)
    setForm({ source: 'picture', pictureId: views.front, views: { left: views.left, back: views.back, right: views.right }, viewsFrom: from })
    const n = viewCount(views)
    if (n < 2 || meshModel(form.mesh)?.views) return
    if (multiRecipe?.available) {
      setForm({ mesh: 'pixal3d-mv' })
      toast.info('Using Pixal3D multi-view', `It makes the model from all ${n} views.`)
    } else toast.info(`${n} views ready`, 'Pixal3D multi-view makes every side from them — it downloads from 3D models.')
  }
  const pictureFor = (count: number, then?: GenRequest): GenRequest | null => (picRecipe ? pictureRequest(picRecipe, prompt, count, then, form.imageRecipeId, form.imageParams) : null)

  const start = async (overrides: Record<string, unknown> = {}): Promise<void> => {
    setWarn(null)
    setBusy(true)
    try {
      let jobs: ID[] = []
      if (fromText && !form.pictureId) {
        // describe → picture(s): one goes straight on to the model; several wait to be picked
        const one = form.variations <= 1
        const req = pictureFor(form.variations, one ? meshFor(undefined, overrides) : undefined)
        if (!req) throw new Error('No image model can run — install one in Models.')
        jobs = (await submit(req)).map((j) => j.id)
        toast.info(one ? 'Painting the picture, then the 3D model' : `Painting ${form.variations} pictures to choose from`)
      } else {
        jobs = (await submit(meshFor(form.pictureId, overrides))).map((j) => j.id)
        toast.info(`Making the 3D model with ${info.name}`)
      }
      onStarted?.(jobs)
    } catch (err) {
      toast.error('Couldn’t start it', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const go = (): void => {
    // asks first only when it more than likely won't fit (tight runs go: the note above says so)
    if (fit?.verdict === 'unlikely' && !(fromText && !form.pictureId && form.variations > 1)) setWarn(fit)
    else void start()
  }

  const lower = values.detail !== undefined && values.detail !== '1024'

  return (
    <div className="flex flex-col gap-5 p-4 pb-6">
      {/* 1. what to model */}
      <Field label="Start from">
        <Segmented
          value={form.source}
          onChange={(source) => setForm({ source })}
          items={[
            { value: 'text', label: 'Describe it', icon: <Type /> },
            { value: 'picture', label: 'Pictures', icon: <ImagePlus /> }
          ]}
          className="w-full [&>button]:flex-1 [&>button]:justify-center"
        />
      </Field>

      <AnimatePresence initial={false} mode="popLayout">
        {fromText ? (
          <motion.div key="text" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22, ease }} className="flex flex-col gap-3">
            <Textarea
              value={form.prompt}
              onChange={(e) => setForm({ prompt: e.target.value, pictureId: undefined })}
              placeholder="A weathered bronze knight’s helmet with a red horsehair plume"
              minRows={3}
              aria-label="Describe the 3D model"
            />
            <div className="flex items-center gap-2">
              <ImageSettingsButton
                recipeId={form.imageRecipeId}
                onRecipe={(id) => setForm({ imageRecipeId: id, imageParams: undefined })}
                params={form.imageParams}
                onParams={(p) => setForm({ imageParams: { ...form.imageParams, ...p } })}
                modes={['text']}
                omit={['aspect']}
                automatic="The best image model installed"
                title="Picture model"
                className="min-w-0 flex-1"
              />
              <Select
                size="sm"
                value={String(form.variations)}
                onChange={(v) => setForm({ variations: Number(v) })}
                options={[
                  { value: '1', label: '1 picture', hint: 'straight on to 3D' },
                  { value: '2', label: '2 to pick from' },
                  { value: '4', label: '4 to pick from' }
                ]}
                className="w-36"
              />
            </div>
            <p className="text-[11px] leading-relaxed text-fg-3">The picture is painted as one whole subject on a plain background, the way 3D models read pictures best.</p>
            <PictureChoices value={form.pictureId} onPick={(id) => setForm({ pictureId: id === form.pictureId ? undefined : id })} />
          </motion.div>
        ) : (
          <motion.div key="pic" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.22, ease }} className="flex flex-col gap-2.5">
            <MediaSlot value={form.pictureId} onChange={(id) => setForm({ pictureId: id, viewsFrom: undefined })} kind="image" label={info.views ? 'The front — choose or drop' : 'Choose or drop a picture'} aspect="aspect-square" />
            <div className="grid grid-cols-3 gap-2">
              {(['left', 'back', 'right'] as const).map((s) => (
                <div key={s} className="flex min-w-0 flex-col gap-1">
                  <span className="truncate text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">{VIEW_LABEL[s]}</span>
                  <MediaSlot value={form.views?.[s]} onChange={(id) => setForm({ views: { ...form.views, [s]: id }, viewsFrom: undefined })} kind="image" label="Add" aspect="aspect-square" />
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" icon={<UsersRound className="size-3.5" />} onClick={() => (setViewsSource('characters'), setViewsOpen('characters'))}>
                From a character
              </Button>
              <Button size="sm" variant="secondary" icon={<Layers className="size-3.5" />} onClick={() => (setViewsSource('stacks'), setViewsOpen('stacks'))}>
                From a stack
              </Button>
              {(form.pictureId || sides > 0) && (
                <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => setForm({ pictureId: undefined, views: undefined, viewsFrom: undefined })}>
                  Clear
                </Button>
              )}
            </div>
            <p className="text-[11px] leading-relaxed text-fg-3">
              {form.viewsFrom ? `From ${form.viewsFrom}. ` : ''}
              {info.views
                ? sides
                  ? `${info.name} makes the model from all ${sides + (form.pictureId ? 1 : 0)} views.`
                  : 'Add the sides and back too and every side comes from what it really looks like — or it works from the front alone.'
                : sides
                  ? `${info.name} uses the front picture; Pixal3D multi-view makes the sides and back from these views.`
                  : 'The sides and back are for Pixal3D multi-view; the other models use the front picture.'}
            </p>
            {sides > 0 && !info.views && (
              <Button size="sm" variant="ghost" icon={<Box className="size-3.5" />} className="self-start" onClick={() => setForm({ mesh: 'pixal3d-mv' })}>
                Use Pixal3D multi-view
              </Button>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* 2. the model */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="label-caps">3D model</span>
          <button onClick={() => setModelsOpen(true)} className="flex items-center gap-1 text-[11px] font-semibold text-accent transition hover:brightness-125">
            <HardDriveDownload className="size-3" /> All models & downloads
          </button>
        </div>
        <div role="radiogroup" aria-label="3D model" className="flex flex-col gap-2">
          {MESH_MODELS.filter((m) => !m.anyModel || recipes.some((r) => r.id === m.recipeId)).map((m) => (
            <ModelCard key={m.id} id={m.id} recipe={recipes.find((r) => r.id === m.recipeId)} fit={fits[m.id] ?? null} active={form.mesh === m.id} onPick={() => setForm({ mesh: m.id })} />
          ))}
        </div>
        {info.views && fromText && <p className="text-[11px] leading-relaxed text-fg-3">Describe it paints the front only — start from pictures to give it the sides and back.</p>}
      </div>
      {recipe && !recipe.available && (
        <div className="milled flex flex-col gap-2 rounded-xl p-3 text-[12px] text-fg-2">
          <span>{info.name} isn’t installed yet — its model files download into your models folder.</span>
          <InstallMissingButton recipe={recipe} size="sm" className="self-start" />
        </div>
      )}

      {recipe && (
        <>
          {recipe.params.some((p) => p.key === 'detail') && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Detail">
              <Select size="sm" value={String(values.detail)} onChange={(v) => setMeshParams(form.mesh, { detail: v })} options={recipe.params.find((p) => p.key === 'detail')?.options ?? []} />
            </Field>
            <Field label="PBR textures">
              <div className="flex h-8 items-center gap-2 text-[12px] text-fg-2">
                <Switch checked={values.textures !== false} onChange={(v) => setMeshParams(form.mesh, { textures: v })} />
                {values.textures !== false ? 'Baked maps' : 'Vertex colours'}
              </div>
            </Field>
          </div>
          )}
          {fit && fit.verdict !== 'fits' && (
            <div className={cn('flex items-start gap-2 rounded-xl border p-2.5 text-[11.5px] leading-snug', fit.verdict === 'tight' ? 'border-[color-mix(in_oklab,var(--warning)_35%,transparent)] text-warning' : 'border-[color-mix(in_oklab,var(--danger)_35%,transparent)] text-danger')}>
              <AlertTriangle className="mt-px size-3.5 shrink-0" />
              <span>{fit.note}</span>
            </div>
          )}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="label-caps">Every setting</span>
              {changed(recipe, form.meshParams[form.mesh] ?? {}) && (
                <button onClick={() => resetMeshParams(form.mesh)} className="flex items-center gap-1 text-[11px] font-semibold text-accent hover:brightness-125">
                  <RotateCcw className="size-3" /> Defaults
                </button>
              )}
            </div>
            <ParamSections
              recipe={recipe}
              values={values}
              open={open}
              onOpen={(id, o) => setOpen((s) => ({ ...s, [id]: o }))}
              onToggle={(key, on) => setMeshParams(form.mesh, { [key]: on })}
              render={(spec) => (
                <ParamControl key={spec.key} spec={spec} value={values[spec.key]} values={values} onChange={(v) => setMeshParams(form.mesh, { [spec.key]: v })} onPatch={(p) => setMeshParams(form.mesh, p)} />
              )}
            />
          </div>
        </>
      )}

      <Button variant="primary" size="lg" icon={fromText && !form.pictureId ? <Sparkles className="size-4" /> : <Wand2 className="size-4" />} disabled={!ready} loading={busy} onClick={go} className="w-full">
        {fromText && !form.pictureId ? (form.variations > 1 ? `Paint ${form.variations} pictures` : 'Make the 3D model') : 'Make the 3D model'}
      </Button>
      {!picRecipe && fromText && <p className="-mt-3 text-[11px] text-fg-3">No image model is installed to paint the picture — start from a picture, or install one in Models.</p>}

      <ViewsDialog open={!!viewsOpen} onOpenChange={(o) => !o && setViewsOpen(null)} source={viewsSource} onSource={setViewsSource} onPick={pickViews} />
      <ModelsDialog open={modelsOpen} onOpenChange={setModelsOpen} />

      <Dialog
        open={!!warn}
        onOpenChange={(o) => !o && setWarn(null)}
        title={warn?.verdict === 'tight' ? 'This is tight for your GPU' : 'This probably won’t fit on your GPU'}
        description={warn?.gpu ? `${info.name} at these settings needs about ${warn.needGb} GB; the ${warn.gpu.name} has ${Math.round(warn.gpu.totalGb)} GB.` : warn?.note}
        width={460}
        footer={
          <>
            <Button variant="ghost" onClick={() => setWarn(null)}>
              Cancel
            </Button>
            {lower && (
              <Button variant="secondary" icon={<Check className="size-3.5" />} onClick={() => void start({ detail: '1024' })}>
                Make it at 1024
              </Button>
            )}
            <Button variant={warn?.verdict === 'tight' ? 'primary' : 'danger'} onClick={() => void start()}>
              Try anyway
            </Button>
          </>
        }
      >
        <div className="space-y-2 px-5 pb-2 text-[12.5px] leading-relaxed text-fg-2">
          <p>{warn?.note}</p>
          <p className="text-fg-3">If it runs out of memory the job fails and nothing else is affected, and you can lighten the settings and try again. With ComfyUI’s dynamic VRAM some of the model may also wait in RAM, which is slower.</p>
        </div>
      </Dialog>
    </div>
  )
}
