// The Composition panel, as in After Effects: EffectCraft's render of the active composition at the current time
// (every layer, effect, text animator, mask, light and camera), the transparency grid, resolution, safe margins, and
// the tools acting on the picture — the Selection tool drags the selected layer's position (one undo step), the Type
// tool clicks out a text layer, the shape tools draw a shape layer where you click.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion as m } from 'motion/react'
import { Grid3x3, Pause, Play, SkipBack, StepBack, StepForward, Wand2 } from 'lucide-react'
import { invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { Badge } from '@/components/ui/misc'
import { Menu, MenuCheck, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { MonitorFrame, TransportButton, dragAlong, tip, useFitBox } from '../Monitors'
import { timecode } from '../model'
import { FramePump, type Frame } from '../film/frames'
import { motion, motionClock, propAt, useMotion } from './store'

export function CompViewer(): React.JSX.Element {
  const doc = useMotion((s) => s.doc)
  const status = useMotion((s) => s.status)
  const error = useMotion((s) => s.error)
  const timelineId = useMotion((s) => s.timelineId)
  const transparent = useMotion((s) => s.transparent)
  const resolution = useMotion((s) => s.resolution)
  const tool = useMotion((s) => s.tool)
  const selection = useMotion((s) => s.selection)
  const trees = useMotion((s) => s.trees)
  const comp = doc?.comp ?? null
  const wrapRef = useRef<HTMLDivElement>(null)
  const tcRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const [frame, setFrame] = useState<Frame | null>(null)
  const [safe, setSafe] = useState(false)
  const [playing, setPlaying] = useState(false)
  const box = useFitBox(wrapRef, comp ? comp.width / comp.height : 16 / 9, 12)
  const boxRef = useRef(box)
  boxRef.current = box
  const state = useRef({ rev: 0, res: resolution, transparent, comp: comp?.id })
  state.current = { rev: doc?.rev ?? 0, res: resolution, transparent, comp: comp?.id }

  const pump = useMemo(
    () =>
      timelineId && status === 'ready'
        ? new FramePump(
            (t, side) => invoke('motion:frame', timelineId, t, side, { comp: state.current.comp, transparent: state.current.transparent }),
            setFrame,
            () => {
              const c = useMotion.getState().doc?.comp
              const dpr = window.devicePixelRatio || 1
              const side = c ? Math.max(160, Math.round(Math.min(Math.max(c.width, c.height) * state.current.res, Math.max(boxRef.current.w, boxRef.current.h) * dpr))) : 0
              return { side, rev: state.current.rev }
            },
            motionClock
          )
        : null,
    [timelineId, status]
  )
  useEffect(() => () => pump?.dispose(), [pump])
  useEffect(() => pump?.refresh(), [pump, doc?.rev, resolution, transparent, box.w, comp?.id])
  useEffect(() => motionClock.onState(() => setPlaying(motionClock.playing)), [])
  useEffect(
    () =>
      motionClock.onTime((t) => {
        const c = useMotion.getState().doc?.comp
        if (tcRef.current) tcRef.current.textContent = timecode(t, Math.round(c?.fps ?? 24))
        if (barRef.current) barRef.current.style.transform = `scaleX(${c?.duration ? Math.min(1, t / c.duration) : 0})`
      }),
    []
  )

  // Clicks on the picture: in comp pixels.
  const compAt = (e: React.PointerEvent | React.MouseEvent, el: HTMLElement): [number, number] => {
    const r = el.getBoundingClientRect()
    return [Math.round(((e.clientX - r.left) / r.width) * (comp?.width ?? 1920)), Math.round(((e.clientY - r.top) / r.height) * (comp?.height ?? 1080))]
  }
  const onStageDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!comp) return
    const at = compAt(e, e.currentTarget)
    if (tool === 'type') return void motion.run([{ id: 'layer.newText', params: { text: 'Text', position: at, size: Math.round(comp.height / 9), fill: '#ffffff' } }])
    if (tool === 'rect' || tool === 'ellipse' || tool === 'star')
      return void motion.run([{ id: 'layer.newShape', params: { kind: tool, position: at, size: [Math.round(comp.width / 4), Math.round(comp.height / 6)], fill: '#ffffff' } }])
    if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.frame) motion.select([])
  }

  const sel = selection.length === 1 ? selection[0] : undefined
  const pos = sel !== undefined ? propAt(trees[sel]?.properties, 'transform/position') : undefined

  return (
    <MonitorFrame
      title="Composition"
      subtitle={comp?.name}
      focused
      actions={
        <>
          {comp && (
            <Badge tone="outline" className="font-mono">
              {comp.width}×{comp.height} · {Math.round(comp.fps * 100) / 100}
            </Badge>
          )}
          <button
            aria-label="Toggle Transparency Grid"
            aria-pressed={transparent}
            data-on={transparent || undefined}
            title="Toggle Transparency Grid"
            onClick={() => motion.set({ transparent: !transparent })}
            className={transparent ? 'clay-ghost glow-accent grid size-6 place-items-center rounded-md' : 'clay-ghost grid size-6 place-items-center rounded-md text-fg-3 hover:text-fg'}
          >
            <Grid3x3 className="size-3.5" />
          </button>
          <Menu
            trigger={
              <button className="clay-ghost flex h-6 items-center rounded-md px-1.5 text-[11px] font-semibold text-fg-2 hover:text-fg" aria-label="Resolution">
                {resolution === 1 ? 'Full' : resolution === 0.5 ? 'Half' : 'Quarter'}
              </button>
            }
          >
            <MenuLabel>Resolution</MenuLabel>
            <MenuCheck checked={resolution === 1} onChange={() => motion.set({ resolution: 1 })}>
              Full
            </MenuCheck>
            <MenuCheck checked={resolution === 0.5} onChange={() => motion.set({ resolution: 0.5 })}>
              Half
            </MenuCheck>
            <MenuCheck checked={resolution === 0.25} onChange={() => motion.set({ resolution: 0.25 })}>
              Quarter
            </MenuCheck>
            <MenuSeparator />
            <MenuCheck checked={safe} onChange={setSafe}>
              Title/Action Safe
            </MenuCheck>
          </Menu>
        </>
      }
      transport={
        <div className="shrink-0">
          <div
            className="group/bar relative h-3 cursor-pointer px-3"
            onPointerDown={(e) => {
              const el = e.currentTarget
              motionClock.pause()
              dragAlong(e, (x) => {
                const r = el.getBoundingClientRect()
                const d = useMotion.getState().doc?.comp?.duration ?? 0
                motionClock.seek(Math.round(((x - r.left) / r.width) * d * motionClock.fps) / motionClock.fps)
              })
            }}
          >
            <div className="absolute inset-x-3 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden rounded-full bg-white/[0.08] group-hover/bar:h-[5px]">
              <div ref={barRef} className="h-full w-full origin-left bg-grad will-change-transform" style={{ transform: 'scaleX(0)' }} />
            </div>
          </div>
          <div className="flex h-11 items-center gap-1 px-3">
            <span ref={tcRef} className="w-[92px] font-mono text-[11.5px] text-accent tabular-nums [text-shadow:0_0_10px_var(--glow-soft)]">
              00:00:00:00
            </span>
            <div className="flex flex-1 items-center justify-center gap-0.5">
              <TransportButton label={tip('First Frame', 'Home')} onClick={() => (motionClock.pause(), motionClock.seek(0))}>
                <SkipBack />
              </TransportButton>
              <TransportButton label={tip('Previous Frame', 'PageUp')} onClick={() => motionClock.step(-1)}>
                <StepBack />
              </TransportButton>
              <TransportButton big label={tip(playing ? 'Stop' : 'Play', 'Space')} onClick={() => motionClock.toggle()} disabled={!comp}>
                <AnimatePresence mode="popLayout" initial={false}>
                  <m.span key={playing ? 'p' : 'l'} initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={{ duration: 0.16, ease }}>
                    {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
                  </m.span>
                </AnimatePresence>
              </TransportButton>
              <TransportButton label={tip('Next Frame', 'PageDown')} onClick={() => motionClock.step(1)}>
                <StepForward />
              </TransportButton>
            </div>
            <span className="w-[92px] text-right font-mono text-[11px] text-fg-3 tabular-nums">{comp ? timecode(comp.duration, Math.round(comp.fps)) : ''}</span>
          </div>
        </div>
      }
    >
      <div ref={wrapRef} className="relative grid min-h-0 flex-1 place-items-center bg-black/35">
        <div
          className={tool === 'type' ? 'relative cursor-text overflow-hidden ring-1 ring-white/[0.06]' : tool === 'rect' || tool === 'ellipse' || tool === 'star' ? 'relative cursor-crosshair overflow-hidden ring-1 ring-white/[0.06]' : 'relative overflow-hidden ring-1 ring-white/[0.06]'}
          style={{
            width: box.w,
            height: box.h,
            background: transparent ? 'repeating-conic-gradient(rgb(255 255 255 / 0.12) 0 25%, rgb(255 255 255 / 0.04) 0 50%) 0 0 / 16px 16px' : '#000'
          }}
          onPointerDown={onStageDown}
        >
          {frame && <img data-frame="1" src={frame.url} alt="" draggable={false} className="absolute inset-0 size-full select-none" />}
          {safe && (
            <div className="pointer-events-none absolute inset-0">
              <div className="absolute inset-[5%] border border-white/35" />
              <div className="absolute inset-[10%] border border-white/25" />
            </div>
          )}
          {comp && sel !== undefined && Array.isArray(pos?.value) && !playing && tool === 'select' && <PositionHandle layer={sel} value={pos!.value as number[]} animated={!!pos!.keys?.length} compW={comp.width} compH={comp.height} boxW={box.w} boxH={box.h} />}
        </div>
        <AnimatePresence>
          {status !== 'ready' && (
            <m.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }} className="absolute inset-0 grid place-items-center">
              {status === 'error' ? (
                <div className="flex max-w-[340px] flex-col items-center gap-2 px-4 text-center text-fg-3">
                  <Wand2 className="size-6" strokeWidth={1.5} />
                  <span className="text-[12.5px] text-fg-2">EffectCraft couldn’t open this project</span>
                  <span className="text-[11.5px]">{error}</span>
                  <button className="clay-btn mt-1 h-7 rounded-lg px-2.5 text-[12px] font-medium" onClick={() => timelineId && void motion.open(timelineId)}>
                    Try again
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-3 text-fg-3">
                  <Loader size={36} />
                  <span className="text-[12px]">Opening in EffectCraft…</span>
                </div>
              )}
            </m.div>
          )}
        </AnimatePresence>
      </div>
    </MonitorFrame>
  )
}

/** The selected layer's position, dragged on the picture: one undo step for the whole drag (`prop.set` merge). */
function PositionHandle({ layer, value, animated, compW, compH, boxW, boxH }: { layer: number; value: number[]; animated: boolean; compW: number; compH: number; boxW: number; boxH: number }): React.JSX.Element {
  const [drag, setDrag] = useState<number[] | null>(null)
  const v = drag ?? value
  const kx = boxW / compW
  const ky = boxH / compH
  const q = useRef<{ busy: boolean; next: number[] | null; first: boolean }>({ busy: false, next: null, first: true })
  const push = (p: number[]): void => {
    const s = q.current
    s.next = p
    if (s.busy) return
    void (async () => {
      while (s.next) {
        const nv = s.next
        s.next = null
        s.busy = true
        // Animated: a key at the current time (the engine's time follows ours first); else the static value.
        await motion.run([...(animated ? [{ id: 'time.set', params: { time: motionClock.time } }] : []), { id: 'prop.set', params: { layer, path: 'transform/position', value: nv, ...(s.first ? {} : { merge: true }) } }], { quiet: true })
        s.first = false
      }
      s.busy = false
    })()
  }
  return (
    <div
      role="slider"
      aria-label="Layer position"
      aria-valuetext={`${Math.round(v[0])}, ${Math.round(v[1])}`}
      className="absolute z-10 grid size-7 -translate-x-1/2 -translate-y-1/2 cursor-move touch-none place-items-center"
      style={{ left: v[0] * kx, top: v[1] * ky }}
      onPointerDown={(e) => {
        e.preventDefault()
        e.stopPropagation()
        const start = [...value]
        const x0 = e.clientX
        const y0 = e.clientY
        q.current.first = true
        const move = (ev: PointerEvent): void => {
          const p = [Math.round((start[0] + (ev.clientX - x0) / kx) * 10) / 10, Math.round((start[1] + (ev.clientY - y0) / ky) * 10) / 10, ...start.slice(2)]
          setDrag(p)
          push(p)
        }
        const up = (): void => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          setTimeout(() => setDrag(null), 400)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }}
    >
      <span className="absolute size-5 rounded-full border-[1.5px] border-accent shadow-[0_0_10px_var(--glow)]" />
      <span className="absolute h-3 w-[1.5px] bg-accent" />
      <span className="absolute h-[1.5px] w-3 bg-accent" />
    </div>
  )
}
