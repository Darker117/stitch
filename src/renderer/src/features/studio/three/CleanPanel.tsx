// The 3D studio's Clean tab: a rough generated model made nicer two ways.
//  - Quick clean (here, instant, live in the viewport): loose pieces dropped and the surface smoothed — the UVs stay,
//    so the textures stay; Save keeps it as a new model.
//  - Rebuild the mesh (ComfyUI, a queue job — the `mesh-cleanup` recipe): holes filled, an even surface re-extracted
//    and smoothed, simplified, and the colours baked back onto new UVs; the result is a new model in the library.
import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { useNavigate } from 'react-router'
import { Eye, Hammer, RotateCcw, Save, Sparkles, Wand2 } from 'lucide-react'
import type { Asset, ID } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { SliderField } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { Loader } from '@/components/ui/loader'
import { ParamSections } from '@/features/generate/sections'
import { ParamControl } from '@/features/generate/params'
import { changed, resolved, visible } from '@/features/generate/spec'
import { exportModel } from './engine/export'
import { Cleaner, cleanableMeshes } from './engine/cleaner'
import { useViewer } from './Viewport'
import { useThree } from './store'
import { cleanRequest, madeName } from './requests'

const fmt = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))

/** The quick clean of the model open in the viewport — kept across tab switches, let go when another model opens. */
interface QuickState {
  assetId?: ID
  cleaner: Cleaner | null
  loading: boolean
  error?: string
  /** Loose pieces smaller than this share of the biggest go (0 = keep all). */
  share: number
  smooth: number
  busy: boolean
  result?: { removedPieces: number; removedFaces: number }
}

export const useQuick = create<QuickState>(() => ({ cleaner: null, loading: false, share: 0, smooth: 0, busy: false }))

let timer = 0

/** Sets the quick clean's sliders and shows the result on the model (debounced; the newest wins). */
export function applyQuick(share: number, smooth: number): void {
  useQuick.setState({ share, smooth })
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    const { cleaner } = useQuick.getState()
    const viewer = useViewer.getState().viewer
    if (!cleaner || !viewer) return
    if (share === 0 && smooth === 0) {
      cleaner.reset()
      viewer.refreshGeometry()
      useViewer.getState().bump()
      return useQuick.setState({ result: undefined })
    }
    useQuick.setState({ busy: true })
    cleaner
      .run({ minFaces: cleaner.minFaces(share), smooth })
      .then((r) => {
        if (!r) return
        viewer.refreshGeometry()
        useViewer.getState().bump()
        useQuick.setState({ result: r })
      })
      .catch((err) => toast.error('Couldn’t clean it up', errorText(err)))
      .finally(() => useQuick.setState({ busy: false }))
  }, 180)
}

function closeQuick(): void {
  window.clearTimeout(timer)
  useQuick.getState().cleaner?.dispose()
  useQuick.setState({ assetId: undefined, cleaner: null, loading: false, error: undefined, share: 0, smooth: 0, busy: false, result: undefined })
}

function QuickClean({ asset }: { asset: Asset }): React.JSX.Element {
  const viewer = useViewer((s) => s.viewer)
  const rev = useViewer((s) => s.rev)
  const navigate = useNavigate()
  const q = useQuick()
  const [saving, setSaving] = useState(false)
  const skinned = useMemo(() => (viewer?.model ? cleanableMeshes(viewer.model).skinned : false), [viewer, rev])

  // one cleaner per model in the viewport
  useEffect(() => {
    const model = viewer?.model
    const s = useQuick.getState()
    if (!model || useViewer.getState().assetId !== asset.id) return
    if (s.assetId === asset.id && s.cleaner?.root === model) return
    closeQuick()
    if (cleanableMeshes(model).skinned) return
    useQuick.setState({ assetId: asset.id, loading: true })
    Cleaner.open(model)
      .then((cleaner) => {
        if (useQuick.getState().assetId !== asset.id) return cleaner.dispose()
        useQuick.setState({ cleaner, loading: false })
      })
      .catch((err) => useQuick.setState({ loading: false, error: errorText(err) }))
  }, [viewer, rev, asset.id])
  const apply = applyQuick
  const peek = (on: boolean): void => {
    if (!q.cleaner?.peek(on)) return
    viewer?.refreshGeometry()
  }
  const reset = (): void => {
    window.clearTimeout(timer)
    q.cleaner?.reset()
    viewer?.refreshGeometry()
    useViewer.getState().bump()
    useQuick.setState({ share: 0, smooth: 0, result: undefined })
  }

  const save = async (): Promise<void> => {
    if (!viewer?.model || !q.cleaner?.applied) return
    setSaving(true)
    try {
      q.cleaner.compact()
      const bytes = await exportModel(viewer.model, 'glb', [])
      const saved = await invoke('assets:saveBytes', bytes, '3d', 'glb', {
        name: madeName(asset.name, 'cleaned'),
        source: 'edited',
        prompt: asset.prompt,
        origin: { type: 'three', id: 'studio', sub: 'model' },
        params: { cleanedFrom: asset.id, image: asset.params?.image, cleanup: { loosePieces: q.share, smooth: q.smooth } }
      })
      closeQuick()
      navigate(`/studio/3d?model=${saved.id}`)
      toast.success('Saved the cleaned model', 'The original is still in the library.')
    } catch (err) {
      toast.error('Couldn’t save it', errorText(err))
    } finally {
      setSaving(false)
    }
  }

  if (skinned) {
    return <p className="text-[12px] leading-relaxed text-fg-2">This model has a skeleton. Clean up the model it was rigged from, then rig the cleaned one.</p>
  }
  const loose = q.cleaner?.loose(q.share)
  const pieces = q.cleaner?.pieces.length ?? 0
  return (
    <div className="flex flex-col gap-4">
      {q.loading && (
        <div className="flex items-center gap-2 text-[12px] text-fg-3">
          <Loader size={16} /> Reading the mesh…
        </div>
      )}
      {q.error && <p className="text-[12px] text-danger">{q.error}</p>}
      {q.cleaner && (
        <>
          <SliderField
            label="Loose pieces"
            help={
              pieces <= 1
                ? 'It’s all one piece.'
                : q.share === 0
                  ? `${pieces - 1} piece${pieces === 2 ? '' : 's'} besides the main one.`
                  : loose && loose.pieces > 0
                    ? `Removes ${loose.pieces} piece${loose.pieces === 1 ? '' : 's'} · ${fmt(loose.faces)} triangles`
                    : 'Nothing that small.'
            }
            value={q.share * 100}
            onChange={(v) => apply(v / 100, q.smooth)}
            min={0}
            max={25}
            step={0.5}
            defaultValue={0}
            format={(v) => (v === 0 ? 'Off' : `Under ${v}% of the model`)}
          />
          <SliderField
            label="Smooth the surface"
            help="Evens out bumps and noise without shrinking it. A little goes a long way."
            value={q.smooth}
            onChange={(v) => apply(q.share, v)}
            min={0}
            max={10}
            step={1}
            defaultValue={0}
            format={(v) => (v === 0 ? 'Off' : `${v} pass${v === 1 ? '' : 'es'}`)}
          />
          <div className="flex items-center gap-2 text-[11px] text-fg-3">
            {q.busy ? <Loader size={14} /> : <Sparkles className="size-3.5 text-accent" />}
            {q.busy ? 'Working…' : q.result ? `${q.result.removedFaces ? `${fmt(q.result.removedFaces)} triangles gone · ` : ''}shown on the model` : 'Changes show on the model as you go. Textures stay as they are.'}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="sm" icon={<Save className="size-3.5" />} loading={saving} disabled={!q.cleaner.applied || q.busy} onClick={() => void save()}>
              Save as a new model
            </Button>
            <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} disabled={!q.cleaner.applied && q.share === 0 && q.smooth === 0} onClick={reset}>
              Reset
            </Button>
            {q.cleaner.applied && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Eye className="size-3.5" />}
                className="ml-auto select-none"
                onPointerDown={() => peek(true)}
                onPointerUp={() => peek(false)}
                onPointerLeave={() => peek(false)}
                onKeyDown={(e) => e.key === ' ' && peek(true)}
                onKeyUp={(e) => e.key === ' ' && peek(false)}
                aria-label="Hold to see the original"
              >
                Hold for original
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function Rebuild({ asset, onStarted }: { asset: Asset; onStarted: (ids: string[]) => void }): React.JSX.Element {
  const recipe = useGen((s) => s.recipes.find((r) => r.id === 'mesh-cleanup'))
  const submit = useGen((s) => s.submit)
  const own = useThree((s) => s.cleanParams)
  const setOwn = useThree((s) => s.setCleanParams)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const values = useMemo(() => resolved(recipe, own), [recipe, own])
  const quick = recipe?.params.filter((p) => !p.group && p.key !== 'model' && visible(p, values)) ?? []

  const run = async (): Promise<void> => {
    setBusy(true)
    try {
      const jobs = await submit(cleanRequest(asset, own))
      onStarted(jobs.map((j) => j.id))
      toast.info('Rebuilding the model', 'It opens here when it’s ready — the original stays.')
    } catch (err) {
      toast.error('Couldn’t start the rebuild', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[11.5px] leading-relaxed text-fg-3">
        For really rough models: holes filled, a new even surface without bumps or loose bits, simplified, and its colours baked onto it again. Runs in ComfyUI and makes a new model — the original stays.
      </p>
      {!recipe ? (
        <p className="text-[12px] text-fg-3">Needs a ComfyUI that Stitch runs.</p>
      ) : (
        <>
          {!recipe.available && <p className="text-[12px] text-warning">Needs a ComfyUI that Stitch runs, version 0.41 or newer (its mesh nodes) — start one in Settings → GPUs.</p>}
          {quick.map((spec) => (
            <ParamControl key={spec.key} spec={spec} value={values[spec.key]} values={values} onChange={(v) => setOwn({ [spec.key]: v })} onPatch={setOwn} />
          ))}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="label-caps">Every setting</span>
              {changed(recipe, own) && (
                <button onClick={() => setOwn(null)} className="flex items-center gap-1 text-[11px] font-semibold text-accent hover:brightness-125">
                  <RotateCcw className="size-3" /> Defaults
                </button>
              )}
            </div>
            <ParamSections
              recipe={recipe}
              values={values}
              open={open}
              onOpen={(id, o) => setOpen((s) => ({ ...s, [id]: o }))}
              onToggle={(key, on) => setOwn({ [key]: on })}
              render={(spec) => <ParamControl key={spec.key} spec={spec} value={values[spec.key]} values={values} onChange={(v) => setOwn({ [spec.key]: v })} onPatch={setOwn} />}
            />
          </div>
          <Button variant="primary" icon={<Hammer className="size-4" />} loading={busy} disabled={!recipe.available} onClick={() => void run()}>
            Rebuild the mesh
          </Button>
        </>
      )}
    </div>
  )
}

export function CleanPanel({ asset, onStarted }: { asset: Asset; onStarted: (ids: string[]) => void }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Wand2 className="size-4 text-accent" />
          <span className="text-[13px] font-semibold">Quick clean</span>
          <Badge>keeps textures</Badge>
        </div>
        <QuickClean asset={asset} />
      </section>
      <div className="h-px bg-line" />
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Hammer className="size-4 text-accent" />
          <span className="text-[13px] font-semibold">Rebuild the mesh</span>
        </div>
        <Rebuild asset={asset} onStarted={onStarted} />
      </section>
    </div>
  )
}
