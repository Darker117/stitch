// The 3D studio's Rig step: pick a skeleton (Mesh2Motion's — people, four legs, birds, dragons…), it's fitted to the
// model, drag its joints onto the model's own (mirrored left ↔ right, kept in the middle of the mesh), then bind the
// skin. The rigged model can be saved to the library and animated (the Animate tab).
import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, Bone as BoneIcon, Check, Crosshair, FlipHorizontal2, Move3d, PersonStanding, RotateCcw, RotateCw, Save, Undo2, X } from 'lucide-react'
import type { Asset } from '@shared/types'
import { RIGS, rigInfo, type RigType } from '@shared/three-d'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { errorText, invoke } from '@/lib/api'
import { toast } from '@/stores/toast'
import { Button, IconButton } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { Loader } from '@/components/ui/loader'
import { useNavigate } from 'react-router'
import { exportModel } from '../engine/export'
import { useViewer } from '../Viewport'
import { useThree } from '../store'
import { assetUrl, bonesOf, boneLabel, loadArmature, RigSession } from './rigging'
import { useRig } from './store'

const accentColour = (): THREE.Color => {
  const el = document.createElement('span')
  el.style.color = 'var(--accent)'
  document.body.appendChild(el)
  const c = getComputedStyle(el).color
  el.remove()
  return new THREE.Color(c || '#ff7a59')
}

/** Is the model in the viewer skinned already (a rigged GLB)? */
export function useSkinned(): { bones: number } | null {
  const viewer = useViewer((s) => s.viewer)
  const rev = useViewer((s) => s.rev)
  return useMemo(() => {
    let bones = 0
    viewer?.model?.traverse((o) => {
      const s = o as THREE.SkinnedMesh
      if (s.isSkinnedMesh) bones = Math.max(bones, s.skeleton?.bones.length ?? 0)
    })
    return bones ? { bones } : null
  }, [viewer, rev])
}

function SkeletonPicker({ value, onChange }: { value: RigType; onChange: (r: RigType) => void }): React.JSX.Element {
  return (
    <div role="radiogroup" className="grid grid-cols-3 gap-2">
      {RIGS.map((r) => {
        const on = r.id === value
        return (
          <motion.button
            key={r.id}
            whileTap={{ scale: 0.97 }}
            role="radio"
            aria-checked={on}
            aria-label={`${r.name}: ${r.fits}`}
            title={r.fits}
            onClick={() => onChange(r.id)}
            data-on={on ? 'true' : undefined}
            className={cn('clay-btn flex flex-col items-center gap-1 rounded-xl p-2 text-center', on && 'outline-1 -outline-offset-1 outline-[color-mix(in_oklab,var(--accent)_42%,transparent)] outline-solid')}
          >
            <img src={assetUrl(`rigs/reference/${r.rig.replace(/^rigs\/rig-|\.glb$/g, '')}.png`)} alt="" draggable={false} className={cn('h-14 w-full rounded-md object-cover opacity-60 transition', on && 'opacity-100')} />
            <span className={cn('text-[11.5px] font-semibold', on ? 'glow-accent' : 'text-fg-2')}>{r.name}</span>
          </motion.button>
        )
      })}
    </div>
  )
}

export function RigPanel({ asset }: { asset: Asset }): React.JSX.Element {
  const viewer = useViewer((s) => s.viewer)
  const navigate = useNavigate()
  const setTab = useThree((s) => s.setTab)
  const rigs = useThree((s) => s.rigs)
  const setRigFor = useThree((s) => s.setRig)
  const session = useRig((s) => s.session)
  const bound = useRig((s) => s.bound)
  const set = useRig((s) => s.set)
  const skinned = useSkinned()
  const [type, setType] = useState<RigType>(rigs[asset.id] ?? 'human')
  const [busy, setBusy] = useState<string | null>(null)
  const [mirror, setMirror] = useState(true)
  const [children, setChildren] = useState(true)
  const [inside, setInside] = useState(true)
  const [selected, setSelected] = useState<string | null>(null)
  const original = useRef<{ root: THREE.Object3D; clips: THREE.AnimationClip[] } | null>(null)
  const history = useRef<Map<string, THREE.Vector3>[]>([])

  useEffect(() => useRig.getState().setFor(asset.id), [asset.id])

  // leaving the tab while placing joints: back to the model as it was
  useEffect(
    () => () => {
      const s = useRig.getState()
      const v = useViewer.getState().viewer
      if (s.session && !s.bound && original.current && v) {
        v.setXray(false)
        v.setModel(original.current, { keep: true })
        s.session.dispose()
        useRig.getState().set({ session: null })
      }
    },
    []
  )

  const snapshot = (s: RigSession): Map<string, THREE.Vector3> => new Map(s.bones.map((b) => [b.name, b.position.clone()]))

  const start = async (): Promise<void> => {
    if (!viewer?.model) return
    setBusy('Loading the skeleton…')
    try {
      const armature = await loadArmature(type)
      const s = new RigSession(type, viewer.model, armature, accentColour())
      original.current = { root: viewer.model, clips: viewer.clips }
      viewer.setModel({ root: s.root, clips: [] }, { keep: true })
      viewer.setXray(true)
      viewer.view('front')
      history.current = [snapshot(s)]
      setRigFor(asset.id, type)
      set({ session: s, bound: null })
    } catch (err) {
      toast.error('Couldn’t load the skeleton', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const cancel = (): void => {
    if (!viewer || !session) return
    viewer.setXray(false)
    if (original.current) viewer.setModel(original.current, { keep: true })
    session.dispose()
    set({ session: null })
  }

  // dragging joints in the viewport
  useEffect(() => {
    if (!viewer || !session || bound) return
    const canvas = viewer.canvas
    const ray = new THREE.Raycaster()
    const plane = new THREE.Plane()
    const hit = new THREE.Vector3()
    let drag: THREE.Bone | null = null
    const local = (e: PointerEvent): { x: number; y: number; w: number; h: number; ndc: THREE.Vector2 } => {
      const r = canvas.getBoundingClientRect()
      const x = e.clientX - r.left
      const y = e.clientY - r.top
      return { x, y, w: r.width, h: r.height, ndc: new THREE.Vector2((x / r.width) * 2 - 1, -(y / r.height) * 2 + 1) }
    }
    const down = (e: PointerEvent): void => {
      if (e.button !== 0) return
      const p = local(e)
      const b = session.pick(viewer.camera, p.x, p.y, p.w, p.h)
      if (!b) return
      e.preventDefault()
      e.stopPropagation()
      drag = b
      viewer.controls.enabled = false
      canvas.setPointerCapture(e.pointerId)
      session.selected = b
      setSelected(b.name)
      const n = new THREE.Vector3()
      viewer.camera.getWorldDirection(n)
      plane.setFromNormalAndCoplanarPoint(n, b.getWorldPosition(new THREE.Vector3()))
      session.refresh()
      viewer.requestRender()
    }
    const move = (e: PointerEvent): void => {
      const p = local(e)
      if (!drag) {
        canvas.style.cursor = session.pick(viewer.camera, p.x, p.y, p.w, p.h) ? 'grab' : ''
        return
      }
      canvas.style.cursor = 'grabbing'
      ray.setFromCamera(p.ndc, viewer.camera)
      if (ray.ray.intersectPlane(plane, hit)) {
        session.moveJoint(drag, hit, { children, mirror })
        viewer.requestRender()
      }
    }
    const up = (e: PointerEvent): void => {
      if (!drag) return
      if (inside) session.centreInMesh(drag, viewer.camera, { children, mirror })
      drag = null
      viewer.controls.enabled = true
      canvas.releasePointerCapture(e.pointerId)
      canvas.style.cursor = ''
      history.current.push(snapshot(session))
      if (history.current.length > 60) history.current.shift()
      viewer.requestRender()
    }
    canvas.addEventListener('pointerdown', down, { capture: true })
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerup', up)
    return () => {
      canvas.removeEventListener('pointerdown', down, { capture: true })
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', up)
      canvas.style.cursor = ''
      viewer.controls.enabled = true
    }
  }, [viewer, session, bound, mirror, children, inside])

  const undo = (): void => {
    if (!session || history.current.length < 2) return
    history.current.pop()
    const prev = history.current[history.current.length - 1]
    for (const b of session.bones) {
      const p = prev.get(b.name)
      if (p) b.position.copy(p)
    }
    session.refresh()
    viewer?.requestRender()
  }

  const bind = async (): Promise<void> => {
    if (!viewer || !session) return
    setBusy(session.vertexCount() > 250_000 ? `Binding ${Math.round(session.vertexCount() / 1000)}k vertices — a big model takes a little while…` : 'Binding the skin…')
    await new Promise((r) => setTimeout(r, 50))
    try {
      const { root, skeleton } = await session.bind()
      const height = session.modelBox().getSize(new THREE.Vector3()).y
      const now = new Map(bonesOf(root).map((b) => [b.name, b.position.clone()]))
      const restQ = new Map(bonesOf(root).map((b) => [b.name, b.quaternion.clone()]))
      viewer.setXray(false)
      viewer.setModel({ root, clips: [] }, { keep: true })
      set({ bound: { type: session.type, root, skeleton, scale: session.scale, template: session.templateRest, now, restQ, height } })
      toast.success('Rigged', 'Try a move in Animate, or save the rigged model.')
    } catch (err) {
      toast.error('Couldn’t bind the skin', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const save = async (): Promise<void> => {
    if (!viewer?.model || !bound) return
    setBusy('Saving the rigged model…')
    try {
      const bytes = await exportModel(viewer.model, 'glb', useRig.getState().takes.map((t) => t.clip))
      const takes = useRig.getState().takes.length
      const saved = await invoke('assets:saveBytes', bytes, '3d', 'glb', {
        name: `${asset.name.replace(/ \((rigged|animated)\)$/, '')} (${takes ? 'animated' : 'rigged'})`,
        source: 'edited',
        prompt: asset.prompt,
        origin: { type: 'three', id: 'studio', sub: 'export' },
        params: { riggedFrom: asset.id, rig: bound.type, rigScale: bound.scale, animations: takes, image: asset.params?.image }
      })
      navigate(`/studio/3d?model=${saved.id}`)
      toast.success('Saved to your library')
    } catch (err) {
      toast.error('Couldn’t save it', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  if (busy) {
    return (
      <div className="flex flex-col items-center gap-3 py-12 text-center text-[12px] text-fg-2">
        <Loader size={36} />
        {busy}
      </div>
    )
  }

  // a model that came rigged (a saved rigged model, an imported character)
  if (skinned && !session && !bound) {
    return (
      <div className="flex flex-col gap-3">
        <div className="milled flex items-center gap-3 rounded-xl p-3">
          <PersonStanding className="size-5 text-accent" />
          <div className="min-w-0 flex-1 text-[12.5px]">
            <div className="font-semibold">Already rigged</div>
            <div className="text-[11.5px] text-fg-3">{skinned.bones} bones{asset.params?.rig ? ` · ${rigInfo(String(asset.params.rig))?.name ?? ''} skeleton` : ''}</div>
          </div>
        </div>
        <Button variant="primary" iconRight={<ArrowRight className="size-3.5" />} onClick={() => setTab('animate')}>
          Animate it
        </Button>
      </div>
    )
  }

  if (bound) {
    const info = rigInfo(bound.type)!
    return (
      <div className="flex flex-col gap-3">
        <div className="milled flex items-center gap-3 rounded-xl p-3">
          <span className="grid size-8 place-items-center rounded-lg bg-grad text-white">
            <Check className="size-4" />
          </span>
          <div className="min-w-0 flex-1 text-[12.5px]">
            <div className="font-semibold">Rigged · {info.name} skeleton</div>
            <div className="text-[11.5px] text-fg-3">{bound.skeleton.bones.length} bones</div>
          </div>
        </div>
        <Button variant="primary" iconRight={<ArrowRight className="size-3.5" />} onClick={() => setTab('animate')}>
          Animate it
        </Button>
        <Button icon={<Save className="size-3.5" />} onClick={() => void save()}>
          Save the rigged model
        </Button>
        <Button
          variant="ghost"
          icon={<Move3d className="size-3.5" />}
          onClick={() => {
            if (!viewer || !session) return
            viewer.setModel({ root: session.root, clips: [] }, { keep: true })
            viewer.setXray(true)
            set({ bound: null, takes: [], playing: undefined })
          }}
        >
          Adjust the joints again
        </Button>
      </div>
    )
  }

  if (session) {
    const info = rigInfo(session.type)!
    const sel = session.bones.find((b) => b.name === selected)
    return (
      <div className="flex flex-col gap-4">
        <div className="flex items-start gap-3">
          <img src={assetUrl(`rigs/reference/${info.rig.replace(/^rigs\/rig-|\.glb$/g, '')}.png`)} alt="" className="h-20 w-16 shrink-0 rounded-lg object-cover ring-1 ring-line" />
          <p className="text-[12px] leading-relaxed text-fg-2">Drag the glowing joints onto the model’s own — shoulders, elbows, wrists, hips, knees, ankles. The skeleton faces you in the Front view; turn the model if it doesn’t.</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" icon={<RotateCcw className="size-3.5" />} onClick={() => (session.turnModel(-90), session.fit(), viewer?.requestRender())}>
            Turn left
          </Button>
          <Button size="sm" variant="secondary" icon={<RotateCw className="size-3.5" />} onClick={() => (session.turnModel(90), session.fit(), viewer?.requestRender())}>
            Turn right
          </Button>
          <Button size="sm" variant="secondary" icon={<FlipHorizontal2 className="size-3.5" />} onClick={() => (session.turnModel(180), session.fit(), viewer?.requestRender())}>
            Turn around
          </Button>
          <Button size="sm" variant="ghost" onClick={() => (session.fit(), (history.current = [snapshot(session)]), viewer?.requestRender())}>
            Fit again
          </Button>
          <IconButton label="Undo the last move" size="sm" disabled={history.current.length < 2} onClick={undo}>
            <Undo2 className="size-3.5" />
          </IconButton>
        </div>
        <div className="space-y-3">
          <SwitchRow label="Mirror left and right" help="Moving a joint moves its twin on the other side." checked={mirror} onChange={setMirror} />
          <SwitchRow label="Keep joints inside the mesh" help="After a move the joint goes to the middle of the body along your view." checked={inside} onChange={setInside} />
          <SwitchRow label="Move the bones below with it" checked={children} onChange={setChildren} />
        </div>
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="label-caps">Joints</span>
            {sel && (
              <button className="flex items-center gap-1 text-[11px] font-semibold text-accent hover:brightness-125" onClick={() => viewer && (session.centreInMesh(sel, viewer.camera, { children, mirror }), history.current.push(snapshot(session)), viewer.requestRender())}>
                <Crosshair className="size-3" /> Centre in the mesh
              </button>
            )}
          </div>
          <div className="milled max-h-48 overflow-y-auto rounded-xl p-1">
            {session.bones
              .filter((b) => !/(leaf|tip)$/i.test(b.name))
              .map((b) => (
                <button
                  key={b.name}
                  onClick={() => {
                    session.selected = b
                    setSelected(b.name)
                    session.refresh()
                    viewer?.requestRender()
                  }}
                  className={cn('flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[11.5px] transition', b.name === selected ? 'bg-white/[0.07] text-fg' : 'text-fg-2 hover:bg-white/[0.04]')}
                >
                  <BoneIcon className="size-3 shrink-0 text-fg-3" />
                  {boneLabel(b.name)}
                </button>
              ))}
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" icon={<X className="size-3.5" />} onClick={cancel}>
            Cancel
          </Button>
          <Button variant="primary" className="flex-1" icon={<Check className="size-4" />} onClick={() => void bind()}>
            Bind the skin
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[12px] leading-relaxed text-fg-2">Give the model a skeleton so it can move. Pick the one closest to its body — it’s fitted to the model, then you nudge the joints into place.</p>
      <SkeletonPicker value={type} onChange={setType} />
      <div className="flex items-center gap-2 text-[11.5px] text-fg-3">
        <Badge>{rigInfo(type)!.name}</Badge>
        <span className="min-w-0 truncate">{rigInfo(type)!.fits}</span>
      </div>
      <Button variant="primary" icon={<PersonStanding className="size-4" />} disabled={!viewer?.model} onClick={() => void start()}>
        Place the skeleton
      </Button>
      <AnimatePresence>
        <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.3, ease }} className="text-[11px] leading-relaxed text-fg-3">
          Skeletons and moves by Mesh2Motion (CC0). A model made for animating rigs best standing straight, arms a little away from the body, with fewer than ~200k faces.
        </motion.p>
      </AnimatePresence>
    </div>
  )
}
