// The 3D studio's Animate step: text → animation with the model of your choice — a text model picking moves from the
// skeleton's library (Mesh2Motion, CC0), a text model writing the keyframes, or MSFlow / HY-Motion 1.0 generating human
// motion (ComfyUI) — plus the library itself to try moves by hand. Each result is a take; the takes play on the model and
// export with it (a GLB with every take as an animation).
import { useEffect, useMemo, useState } from 'react'
import * as THREE from 'three'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Film, Library, Pause, Play, Plus, Repeat, RotateCcw, Save, SlidersHorizontal, Sparkles, Trash2, Wand2, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import type { Asset } from '@shared/types'
import { MOTION_MODELS, motionModel, rigInfo, type MotionModelId, type RigType } from '@shared/three-d'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { errorText, invoke } from '@/lib/api'
import { useDefaultLlm } from '@/lib/llm'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Button, IconButton } from '@/components/ui/button'
import { SearchField, Textarea } from '@/components/ui/input'
import { Segmented } from '@/components/ui/controls'
import { Badge, Field } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { ModelPicker } from '@/components/model-picker'
import { InstallMissingButton } from '@/features/models/install'
import { ParamControl } from '@/features/generate/params'
import { changed, resolved } from '@/features/generate/spec'
import { exportModel } from '../engine/export'
import { useViewer } from '../Viewport'
import { useThree } from '../store'
import { bonesOf, loadArmature } from './rigging'
import { adaptClip, keyedClip, libraryMoves, moveLabel, planFromLibrary, stringMoves, writeKeyframes, type Move } from './motion'
import { hyMotionTake } from './hymotion'
import { msflowTake } from './msflow'
import { useRig, type Bound, type Take } from './store'
import { useSkinned } from './RigPanel'

/** What the takes are made for: the rig bound this session, or a rigged model from the library (its skeleton read back). */
function useRigContext(asset: Asset): Bound | null {
  const bound = useRig((s) => s.bound)
  const viewer = useViewer((s) => s.viewer)
  const rev = useViewer((s) => s.rev)
  const [ctx, setCtx] = useState<Bound | null>(null)
  const type = (bound?.type ?? asset.params?.rig) as RigType | undefined
  useEffect(() => {
    if (bound) return setCtx(bound)
    let live = true
    let skeleton: THREE.Skeleton | undefined
    viewer?.model?.traverse((o) => {
      const s = o as THREE.SkinnedMesh
      if (s.isSkinnedMesh && !skeleton) skeleton = s.skeleton
    })
    if (!skeleton || !viewer?.model || !type || !rigInfo(type)) return setCtx(null)
    const scale = Number(asset.params?.rigScale) || 1
    void loadArmature(type).then((arm) => {
      if (!live || !skeleton) return
      const template = new Map(bonesOf(arm).map((b) => [b.name, b.position.clone().multiplyScalar(scale)]))
      const now = new Map(skeleton.bones.map((b) => [b.name, b.position.clone()]))
      const restQ = new Map(skeleton.bones.map((b) => [b.name, b.quaternion.clone()]))
      const height = viewer.bounds().getSize(new THREE.Vector3()).y
      setCtx({ type, root: viewer.model as THREE.Group, skeleton, scale, template, now, restQ, height })
    })
    return () => {
      live = false
    }
  }, [bound, viewer, rev, type, asset.params?.rigScale])
  return ctx
}

let takeSeq = 0
const newTakeId = (): string => `take-${Date.now().toString(36)}-${++takeSeq}`

export function AnimatePanel({ asset }: { asset: Asset }): React.JSX.Element {
  const viewer = useViewer((s) => s.viewer)
  const navigate = useNavigate()
  const setTab = useThree((s) => s.setTab)
  const motionPrefs = useThree((s) => s.motion)
  const setMotion = useThree((s) => s.setMotion)
  const takes = useRig((s) => s.takes)
  const playing = useRig((s) => s.playing)
  const set = useRig((s) => s.set)
  const skinned = useSkinned()
  const ctx = useRigContext(asset)
  const fallbackLlm = useDefaultLlm()
  const llm = motionPrefs.llm ?? fallbackLlm
  const recipes = useGen((s) => s.recipes)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [view, setView] = useState<'ai' | 'library'>('ai')
  const [moves, setMoves] = useState<Move[]>([])
  const [q, setQ] = useState('')
  const [seq, setSeq] = useState<string[]>([])
  const [tune, setTune] = useState(false)

  useEffect(() => useRig.getState().setFor(asset.id), [asset.id])
  useEffect(() => {
    if (!ctx) return
    let live = true
    void libraryMoves(ctx.type)
      .then((m) => live && setMoves(m))
      .catch((err) => toast.error('Couldn’t load the moves', errorText(err)))
    return () => {
      live = false
    }
  }, [ctx?.type])

  // the takes on the model (the viewer's clips export with it)
  useEffect(() => {
    if (viewer && ctx) viewer.clips = takes.map((t) => t.clip)
  }, [viewer, ctx, takes])

  const chosen = motionModel(motionPrefs.model) ?? MOTION_MODELS[0]
  const usable = MOTION_MODELS.filter((m) => !m.rigs || (ctx && m.rigs.includes(ctx.type)))
  const aiRecipe = chosen.recipeId ? recipes.find((r) => r.id === chosen.recipeId) : undefined
  // the AI model's own settings (the recipe's advanced ones: guidance, steps, turn, seed); length has its own control
  const own = motionPrefs.params?.[chosen.id] ?? {}
  const tuneValues = resolved(aiRecipe, own)
  const tunable = aiRecipe?.params.filter((s) => s.advanced && !['prompt', 'character', 'model', 'duration'].includes(s.key)) ?? []
  const setOwn = (patch: Record<string, unknown>): void => {
    const next = { ...own, ...patch }
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k]
    setMotion({ params: { ...motionPrefs.params, [chosen.id]: next } })
  }
  const maxSeconds = chosen.maxSeconds ?? 12
  const lengths = [...new Set([2, 3, 4, 5, 6, 8, 10, 12].filter((s) => s < maxSeconds).concat(maxSeconds))]
  const seconds = Math.min(maxSeconds, motionPrefs.seconds ?? 4)
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase()
    return t ? moves.filter((m) => m.label.toLowerCase().includes(t) || m.name.toLowerCase().includes(t)) : moves
  }, [moves, q])

  const play = (take: Take | null, loop = true): void => {
    if (!viewer) return
    viewer.play(take?.clip ?? null, { loop: take ? take.loop && loop : true, speed: motionPrefs.speed })
    set({ playing: take?.id })
  }

  const preview = (m: Move): void => {
    if (!viewer || !ctx) return
    const clip = adaptClip(m.clip, ctx.type, ctx.scale, ctx)
    viewer.play(clip, { loop: true, speed: motionPrefs.speed })
    set({ playing: `move:${m.name}` })
  }

  const addTake = (t: Omit<Take, 'id'>): void => {
    const take = { ...t, id: newTakeId() }
    set({ takes: [...useRig.getState().takes, take] })
    play(take)
  }

  const fromMoves = (names: string[], name: string, loop: boolean, parts?: { repeat: number; speed: number }[]): void => {
    if (!ctx) return
    const list = names.map((n, i) => ({ clip: adaptClip(moves.find((m) => m.name === n)!.clip, ctx.type, ctx.scale, ctx), repeat: parts?.[i]?.repeat ?? 1, speed: parts?.[i]?.speed ?? 1 }))
    const clip = list.length === 1 && list[0].repeat === 1 && list[0].speed === 1 ? list[0].clip : stringMoves(list, name)
    clip.name = name
    addTake({ name, clip, made: list.length === 1 ? 'Library move' : `${list.length} library moves`, loop })
  }

  const animate = async (): Promise<void> => {
    if (!ctx || !prompt.trim()) return
    setBusy(chosen.id === 'library' ? 'Picking moves…' : chosen.id === 'keyframes' ? 'Writing keyframes…' : 'Generating motion…')
    try {
      if (chosen.id === 'library') {
        const plan = await planFromLibrary(prompt.trim(), moves, llm)
        fromMoves(
          plan.parts.map((p) => p.move),
          plan.title,
          plan.loop,
          plan.parts.map((p) => ({ repeat: p.repeat ?? 1, speed: p.speed ?? 1 }))
        )
      } else if (chosen.id === 'keyframes') {
        const take = await writeKeyframes(prompt.trim(), ctx.skeleton.bones, llm)
        addTake({ name: take.title, clip: keyedClip(take, ctx.skeleton.bones, ctx.height), made: 'AI keyframes', loop: take.loop })
      } else if (chosen.id === 'msflow') {
        const clip = await msflowTake(prompt.trim(), { seconds, params: own, ctx, onPhase: setBusy })
        addTake({ name: clip.name, clip, made: chosen.name, loop: false })
      } else {
        const clip = await hyMotionTake(prompt.trim(), { lite: chosen.id === 'hy-motion-lite', seconds, params: own, ctx, onPhase: setBusy })
        addTake({ name: clip.name, clip, made: chosen.name, loop: false })
      }
    } catch (err) {
      toast.error('Couldn’t animate it', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const save = async (): Promise<void> => {
    if (!viewer?.model || !takes.length) return
    setBusy('Saving the animated model…')
    try {
      const bytes = await exportModel(viewer.model, 'glb', takes.map((t) => t.clip))
      const saved = await invoke('assets:saveBytes', bytes, '3d', 'glb', {
        name: `${asset.name.replace(/ \((rigged|animated)\)$/, '')} (animated)`,
        source: 'edited',
        prompt: asset.prompt,
        origin: { type: 'three', id: 'studio', sub: 'motion' },
        params: { riggedFrom: asset.params?.riggedFrom ?? asset.id, rig: ctx?.type, rigScale: ctx?.scale, animations: takes.length, takes: takes.map((t) => t.name), image: asset.params?.image }
      })
      navigate(`/studio/3d?model=${saved.id}`)
      toast.success('Saved with its animations', `${takes.length} take${takes.length === 1 ? '' : 's'} in one GLB`)
    } catch (err) {
      toast.error('Couldn’t save it', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  if (!skinned && !ctx) {
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <Film className="size-5 text-fg-3" />
        <p className="max-w-[240px] text-[12px] text-fg-2">Rig the model first — a skeleton is what animation moves.</p>
        <Button variant="primary" size="sm" onClick={() => setTab('rig')}>
          Rig it
        </Button>
      </div>
    )
  }
  if (!ctx) {
    return (
      <div className="flex flex-col gap-3 text-[12px] leading-relaxed text-fg-2">
        <p>This model has a skeleton Stitch didn’t make. Re-rig it with one of the skeletons (Rig tab) to use the motion library and text to animation.</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <Segmented
        value={view}
        onChange={setView}
        items={[
          { value: 'ai', label: 'Describe it', icon: <Sparkles /> },
          { value: 'library', label: 'Moves', icon: <Library />, count: moves.length || undefined }
        ]}
        className="w-full [&>button]:flex-1 [&>button]:justify-center"
      />

      <AnimatePresence mode="wait" initial={false}>
        {view === 'ai' ? (
          <motion.div key="ai" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }} className="flex flex-col gap-3">
            <Field label="Animation model">
              <Select
                value={chosen.id}
                onChange={(v) => setMotion({ model: v as MotionModelId })}
                options={usable.map((m) => ({ value: m.id, label: m.name, hint: m.textModel ? 'any text model' : m.rigs ? 'humans' : undefined }))}
              />
              <p className="text-[11px] leading-snug text-fg-3">{chosen.blurb}</p>
              {chosen.license && <p className="text-[10.5px] text-fg-3">License: {chosen.license}</p>}
            </Field>
            {chosen.textModel ? (
              <Field label="Text model">
                <ModelPicker value={llm} onChange={(c) => setMotion({ llm: c })} />
              </Field>
            ) : aiRecipe && !aiRecipe.available ? (
              <div className="milled flex flex-col gap-2 rounded-xl p-3 text-[12px] text-fg-2">
                <span>
                  {chosen.name} isn’t installed yet: {chosen.installs ?? 'its model files'}.
                </span>
                <InstallMissingButton recipe={aiRecipe} size="sm" className="self-start" />
              </div>
            ) : (
              <>
                <Field label="Length">
                  <Select
                    value={String(lengths.includes(seconds) ? seconds : 4)}
                    onChange={(v) => setMotion({ seconds: Number(v) })}
                    options={lengths.map((s) => ({ value: String(s), label: `${s} seconds`, hint: s === maxSeconds && maxSeconds % 1 ? 'the most it makes' : undefined }))}
                  />
                </Field>
                {tunable.length > 0 && (
                  <div>
                    <button
                      type="button"
                      onClick={() => setTune(!tune)}
                      aria-expanded={tune}
                      className="flex w-full items-center gap-1.5 text-[11.5px] font-semibold text-fg-2 transition-colors hover:text-fg"
                    >
                      <SlidersHorizontal className="size-3.5" />
                      Settings
                      {changed(aiRecipe, own) && <span className="size-1.5 rounded-full bg-accent" aria-label="changed" />}
                      <ChevronDown className={cn('ml-auto size-3.5 transition-transform duration-200', tune && 'rotate-180')} />
                    </button>
                    <AnimatePresence initial={false}>
                      {tune && (
                        <motion.div
                          key="tune"
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }}
                          exit={{ height: 0, opacity: 0, overflow: 'hidden' }}
                          transition={{ duration: 0.22, ease }}
                          className="overflow-hidden"
                        >
                          <div className="flex flex-col gap-3 pt-3">
                            {tunable.map((spec) => (
                              <ParamControl key={spec.key} spec={spec} value={tuneValues[spec.key]} values={tuneValues} onChange={(v) => setOwn({ [spec.key]: v })} onPatch={setOwn} />
                            ))}
                            {changed(aiRecipe, own) && (
                              <button type="button" onClick={() => setMotion({ params: { ...motionPrefs.params, [chosen.id]: {} } })} className="flex items-center gap-1 self-start text-[11px] font-semibold text-accent hover:brightness-125">
                                <RotateCcw className="size-3" /> Defaults
                              </button>
                            )}
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                )}
              </>
            )}
            <Textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder={ctx.type === 'human' ? 'Walks forward, stops, waves both arms and laughs' : 'Trots in a circle, then sits and looks around'} minRows={2} aria-label="Describe the motion" />
            <Button variant="primary" icon={<Wand2 className="size-4" />} loading={!!busy} disabled={!prompt.trim() || (chosen.textModel ? !llm : !aiRecipe?.available)} onClick={() => void animate()}>
              {busy ?? 'Animate'}
            </Button>
          </motion.div>
        ) : (
          <motion.div key="lib" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.2, ease }} className="flex flex-col gap-2">
            <SearchField value={q} onChange={setQ} placeholder={`Search ${moves.length} moves`} />
            <div className="milled max-h-64 overflow-y-auto rounded-xl p-1">
              {!moves.length && (
                <div className="grid place-items-center py-6">
                  <Loader size={22} />
                </div>
              )}
              {shown.map((m) => {
                const on = playing === `move:${m.name}`
                return (
                  <div key={m.name} className={cn('group flex items-center gap-2 rounded-lg px-2 py-1 text-[11.5px] transition', on ? 'bg-white/[0.07]' : 'hover:bg-white/[0.04]')}>
                    <button className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => (on ? play(null) : preview(m))} aria-label={`${on ? 'Stop' : 'Play'} ${m.label}`}>
                      {on ? <Pause className="size-3 shrink-0 text-accent" /> : <Play className="size-3 shrink-0 text-fg-3" />}
                      <span className={cn('min-w-0 truncate', on ? 'text-fg' : 'text-fg-2')}>{m.label}</span>
                      <span className="ml-auto shrink-0 text-[10.5px] text-fg-3 tabular-nums">{m.seconds.toFixed(1)} s</span>
                    </button>
                    <IconButton label={`Add ${m.label} to the sequence`} size="xs" onClick={() => setSeq((s) => [...s, m.name])}>
                      <Plus className="size-3" />
                    </IconButton>
                  </div>
                )
              })}
            </div>
            {seq.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap gap-1">
                  {seq.map((n, i) => (
                    <button key={`${n}-${i}`} onClick={() => setSeq((s) => s.filter((_, j) => j !== i))} className="clay-btn flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-fg-2 hover:text-fg" aria-label={`Remove ${moveLabel(n)}`}>
                      {moveLabel(n)} <X className="size-2.5" />
                    </button>
                  ))}
                </div>
                <Button size="sm" icon={<Film className="size-3.5" />} onClick={() => (fromMoves(seq, seq.map(moveLabel).join(' → ').slice(0, 60), false), setSeq([]))}>
                  Make a take from {seq.length === 1 ? 'it' : `these ${seq.length}`}
                </Button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="label-caps">Takes</span>
          <Select
            size="sm"
            value={String(motionPrefs.speed)}
            onChange={(v) => {
              setMotion({ speed: Number(v) })
              viewer?.mixer?.timeScale !== undefined && (viewer.mixer.timeScale = Number(v))
            }}
            options={['0.5', '0.75', '1', '1.5', '2'].map((s) => ({ value: s, label: `${s}×` }))}
            className="w-20"
          />
        </div>
        {takes.length === 0 ? (
          <p className="text-[11.5px] text-fg-3">Takes you make appear here. They play on the model and save with it.</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {takes.map((t) => {
              const on = playing === t.id
              return (
                <div key={t.id} className={cn('flex items-center gap-2 rounded-xl border p-2 transition', on ? 'border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_6%,transparent)]' : 'border-line')}>
                  <IconButton label={on ? `Stop ${t.name}` : `Play ${t.name}`} size="sm" active={on} onClick={() => play(on ? null : t)}>
                    {on ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                  </IconButton>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-semibold">{t.name}</div>
                    <div className="flex items-center gap-1.5 text-[10.5px] text-fg-3">
                      {t.made} · {t.clip.duration.toFixed(1)} s{t.loop && <Repeat className="size-2.5" />}
                    </div>
                  </div>
                  <IconButton label={`Delete ${t.name}`} size="sm" onClick={() => (on && play(null), set({ takes: takes.filter((x) => x.id !== t.id) }))}>
                    <Trash2 className="size-3.5" />
                  </IconButton>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {takes.length > 0 && (
        <Button icon={<Save className="size-3.5" />} onClick={() => void save()}>
          Save the model with {takes.length === 1 ? 'this take' : `these ${takes.length} takes`}
        </Button>
      )}
      <div className="flex flex-wrap gap-1.5 text-[10.5px] text-fg-3">
        <Badge>{rigInfo(ctx.type)?.name} skeleton</Badge>
        <Badge>{ctx.skeleton.bones.length} bones</Badge>
      </div>
    </div>
  )
}
