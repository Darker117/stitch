// The Timeline panel, as in After Effects: the composition's layers top to bottom — A/V switches (video, solo, lock),
// label, #, name, blending mode and parent on the left; on the right each layer's bar from its In to its Out point
// (drag to move it in time, its ends to trim), the current time indicator and the work area. Twirl a layer open for its
// property groups (Transform, Text, Contents, Effects, Masks): every property with its stopwatch, value (scrub it) and
// keyframes on its row. P / S / R / T / A reveal one Transform property, U the animated ones.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, Diamond, Eye, EyeOff, Lock, LockOpen, Plus } from 'lucide-react'
import type { MotionLayer, MotionProp } from '@shared/craft'
import { cn } from '@/lib/utils'
import { Checkbox } from '@/components/ui/controls'
import { Menu, MenuItem, Select } from '@/components/ui/overlay'
import { rulerLabel, timecode } from '../model'
import { ColorSwatch, ScrubNumber, Stopwatch, toHex } from '../film/controls'
import { motion, motionClock, useMotion } from './store'

const OUTLINE_W = 360
const ROW = 26
const LAYER_ROW = 30
const RULER_H = 30
const BLEND = ['Normal', 'Dissolve', 'Darken', 'Multiply', 'Color Burn', 'Linear Burn', 'Lighten', 'Screen', 'Color Dodge', 'Add', 'Overlay', 'Soft Light', 'Hard Light', 'Linear Light', 'Vivid Light', 'Pin Light', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity']
/** 2D layers show the 2D Transform (After Effects hides the 3D ones). */
const TRANSFORM_2D = ['transform/anchor', 'transform/position', 'transform/scale', 'transform/rotation', 'transform/opacity']

/** Label hues around the theme's accent (labels are the user's, the colours stay the theme's). */
const LABEL_TURN: Record<string, number> = { Red: 0, Yellow: 50, Aqua: 160, Pink: -30, Lavender: -70, Peach: 25, 'Sea Foam': 130, Blue: -110, Green: 110, Purple: -90, Orange: 30, Brown: 15, Fuchsia: -45, Cyan: 180, Sandstone: 40, 'Dark Green': 120 }
const labelColor = (label?: string): string => `oklch(from var(--accent) l c calc(h + ${LABEL_TURN[label ?? ''] ?? 0}))`

interface Row {
  kind: 'layer' | 'group' | 'prop'
  layer: MotionLayer
  prop?: MotionProp
  depth: number
  top: number
  h: number
}

export function LayerTimeline(): React.JSX.Element {
  const doc = useMotion((s) => s.doc)
  const zoom = useMotion((s) => s.zoom)
  const selection = useMotion((s) => s.selection)
  const open = useMotion((s) => s.open)
  const trees = useMotion((s) => s.trees)
  const comp = doc?.comp ?? null
  const scrollRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const lineRef = useRef<HTMLDivElement>(null)
  const [viewW, setViewW] = useState(600)
  const [drag, setDrag] = useState<{ id: number; edge: 'in' | 'out' | null; dt: number } | null>(null)
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setViewW(el.clientWidth - OUTLINE_W))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // A composition opens fitted to the panel.
  useEffect(() => {
    if (comp?.duration && viewW > 100) motion.set({ zoom: Math.max(8, (viewW - 24) / comp.duration) })
  }, [comp?.id, viewW > 100])

  useEffect(
    () =>
      motionClock.onTime((t) => {
        const x = t * zoomRef.current
        if (headRef.current) headRef.current.style.transform = `translateX(${x}px)`
        if (lineRef.current) lineRef.current.style.transform = `translateX(${OUTLINE_W + x}px)`
      }),
    []
  )
  useEffect(() => {
    const x = motionClock.time * zoom
    if (headRef.current) headRef.current.style.transform = `translateX(${x}px)`
    if (lineRef.current) lineRef.current.style.transform = `translateX(${OUTLINE_W + x}px)`
  }, [zoom, doc?.rev])

  const rows = useMemo<Row[]>(() => {
    if (!comp) return []
    const out: Row[] = []
    let y = 0
    const push = (r: Omit<Row, 'top'>): void => {
      out.push({ ...r, top: y })
      y += r.h
    }
    for (const l of comp.layers) {
      push({ kind: 'layer', layer: l, depth: 0, h: LAYER_ROW })
      const groups = open[l.id]
      const tree = trees[l.id]?.properties
      if (!groups || !tree) continue
      const three = !!l.switches.three_d
      for (const g of tree.children ?? []) {
        if (!g.match) continue
        const props = leaves(g).filter((p) => g.match !== 'transform' || three || TRANSFORM_2D.includes(p.path))
        if (!props.length && g.match !== 'effects') continue
        const showGroup = groups.includes(g.match) || (groups.includes('animated') && props.some((p) => p.keys?.length))
        if (!showGroup && !(groups.includes('transform') && g.match === 'transform')) {
          // Single revealed Transform properties (P / S / R / T / A).
          const singles = props.filter((p) => groups.includes(p.path))
          for (const p of singles) push({ kind: 'prop', layer: l, prop: p, depth: 1, h: ROW })
          if (!singles.length) push({ kind: 'group', layer: l, prop: g, depth: 1, h: ROW })
          continue
        }
        push({ kind: 'group', layer: l, prop: g, depth: 1, h: ROW })
        for (const p of groups.includes('animated') && !groups.includes(g.match) ? props.filter((x) => x.keys?.length) : props) push({ kind: 'prop', layer: l, prop: p, depth: 2, h: ROW })
      }
    }
    return out
  }, [comp, open, trees])
  const height = rows.length ? rows[rows.length - 1].top + rows[rows.length - 1].h + 30 : 120
  const width = Math.max(viewW, (comp?.duration ?? 5) * zoom + 40)
  const fps = comp?.fps ?? 24

  const scrub = (e: React.PointerEvent<HTMLDivElement>): void => {
    const el = scrollRef.current!
    motionClock.pause()
    const at = (x: number): number => {
      const r = el.getBoundingClientRect()
      return Math.min(comp?.duration ?? 0, Math.max(0, Math.round(((x - r.left - OUTLINE_W + el.scrollLeft) / zoom) * fps) / fps))
    }
    motionClock.seek(at(e.clientX))
    const move = (ev: PointerEvent): void => motionClock.seek(at(ev.clientX))
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const barDown = (e: React.PointerEvent, l: MotionLayer, edge: 'in' | 'out' | null): void => {
    e.stopPropagation()
    if (e.button !== 0) return
    motion.select(e.shiftKey ? [...new Set([...selection, l.id])] : [l.id])
    if (l.switches.locked) return
    const x0 = e.clientX
    let dt = 0
    const move = (ev: PointerEvent): void => {
      dt = Math.round(((ev.clientX - x0) / zoom) * fps) / fps
      setDrag({ id: l.id, edge, dt })
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDrag(null)
      if (Math.abs(dt) < 1e-6) return
      void motion.run([{ id: 'layer.timing', params: edge === 'in' ? { layers: [l.id], in: l.in + dt } : edge === 'out' ? { layers: [l.id], out: l.out + dt } : { layers: [l.id], delta: dt } }])
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  if (!comp)
    return (
      <div className="grid flex-1 place-items-center p-4 text-center text-[12px] text-fg-3">
        <div className="flex flex-col items-center gap-3">
          No composition open.
          <button className="clay-btn h-8 rounded-lg px-3 text-[12px] font-medium" onClick={() => void motion.run([{ id: 'comp.new', params: { name: 'Comp 1', width: 1920, height: 1080, frameRate: 24, duration: 5 } }])}>
            New Composition
          </button>
        </div>
      </div>
    )

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-2.5">
        <span className="font-mono text-[13px] text-accent tabular-nums [text-shadow:0_0_10px_var(--glow-soft)]">
          <LiveTc fps={Math.round(fps)} />
        </span>
        <span className="label-caps text-fg-2">{comp.name}</span>
        <div className="flex-1" />
        <NewLayerMenu />
      </div>
      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto overscroll-contain">
        <div className="relative" style={{ width: OUTLINE_W + width, height: RULER_H + height }}>
          {/* Ruler + column heads */}
          <div className="sticky top-0 z-40 flex border-b border-line bg-solid" style={{ height: RULER_H }}>
            <div className="sticky left-0 z-10 grid shrink-0 grid-cols-[74px_22px_1fr_96px] items-center gap-1 border-r border-line bg-solid px-2 text-[10px] font-semibold tracking-wide text-fg-3 uppercase" style={{ width: OUTLINE_W }}>
              <span>A/V · Lock</span>
              <span>#</span>
              <span>Layer Name</span>
              <span>Mode</span>
            </div>
            <div className="relative cursor-ew-resize touch-none" style={{ width }} onPointerDown={scrub}>
              <Ruler zoom={zoom} duration={comp.duration} fps={fps} workArea={comp.workArea} />
              <div ref={headRef} className="pointer-events-none absolute top-0 left-0 z-10 will-change-transform">
                <div className="absolute top-[3px] -left-[7px] h-[15px] w-[15px] rounded-[4px] rounded-b-[8px] bg-accent shadow-[0_2px_10px_-2px_var(--accent)]" />
              </div>
            </div>
          </div>
          {/* Rows */}
          <div className="relative" style={{ height }}>
            {rows.map((r) => (
              <div key={`${r.layer.id}:${r.kind}:${r.prop?.path ?? ''}`} className={cn('absolute inset-x-0 flex', r.kind === 'layer' && 'border-t border-white/[0.04]')} style={{ top: r.top, height: r.h }}>
                <div className={cn('sticky left-0 z-30 flex shrink-0 items-center border-r border-line pr-2', r.kind === 'layer' ? (selection.includes(r.layer.id) ? 'bg-[color-mix(in_oklab,var(--accent)_10%,var(--panel-solid))]' : 'bg-solid') : 'bg-solid')} style={{ width: OUTLINE_W }}>
                  {r.kind === 'layer' ? <LayerOutline l={r.layer} selected={selection.includes(r.layer.id)} open={!!open[r.layer.id]} /> : r.kind === 'group' ? <GroupOutline r={r} /> : <PropOutline r={r} />}
                </div>
                <div className="relative" style={{ width }}>
                  {r.kind === 'layer' && <LayerBar l={r.layer} zoom={zoom} selected={selection.includes(r.layer.id)} drag={drag?.id === r.layer.id ? drag : null} onDown={barDown} />}
                  {r.kind === 'prop' &&
                    r.prop?.keys?.map((k, i) => {
                      // Keys are in layer time; on the composition's ruler they sit from the layer's start.
                      const at = r.layer.start + (k.time * r.layer.stretch) / 100
                      return (
                        <button
                          key={i}
                          aria-label={`Keyframe at ${timecode(at, Math.round(fps))}`}
                          title={`${timecode(at, Math.round(fps))} · ${k.in ?? ''}${k.out && k.out !== k.in ? ` / ${k.out}` : ''}`}
                          onClick={() => (motionClock.pause(), motionClock.seek(at))}
                          className="absolute top-1/2 grid size-4 -translate-x-1/2 -translate-y-1/2 place-items-center text-accent"
                          style={{ left: at * zoom }}
                        >
                          <Diamond className={cn('size-2.5 fill-current drop-shadow-[0_0_4px_var(--glow)]', k.in === 'Hold' && 'rounded-none')} />
                        </button>
                      )
                    })}
                </div>
              </div>
            ))}
          </div>
          <div ref={lineRef} className="pointer-events-none absolute top-0 z-20 w-0 will-change-transform" style={{ height: RULER_H + height }}>
            <div className="absolute inset-y-0 -left-px w-[1.5px] bg-accent shadow-[0_0_10px_color-mix(in_oklab,var(--accent)_60%,transparent)]" />
          </div>
        </div>
      </div>
    </div>
  )
}

function leaves(p: MotionProp): MotionProp[] {
  if (!p.children?.length) return p.type ? [p] : []
  return p.children.flatMap(leaves)
}

function LayerOutline({ l, selected, open }: { l: MotionLayer; selected: boolean; open: boolean }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const sw = (key: string, value: boolean): void => void motion.run([{ id: 'layer.setSwitch', params: { layers: [l.id], switch: key, value } }], { quiet: true })
  const video = l.switches.video !== false
  const locked = !!l.switches.locked
  return (
    <div className="grid w-full grid-cols-[74px_22px_1fr_96px] items-center gap-1 pl-1.5">
      <span className="flex items-center gap-0.5">
        <Switch on={video} label={video ? 'Video (on)' : 'Video (off)'} onClick={() => sw('video', !video)}>
          {video ? <Eye /> : <EyeOff />}
        </Switch>
        <Switch on={!!l.switches.solo} label="Solo" onClick={() => sw('solo', !l.switches.solo)}>
          <span className="size-2 rounded-full border border-current" />
        </Switch>
        <Switch on={locked} label={locked ? 'Unlock' : 'Lock'} onClick={() => sw('lock', !locked)}>
          {locked ? <Lock /> : <LockOpen />}
        </Switch>
      </span>
      <span className="flex items-center gap-1 text-[11px] text-fg-3 tabular-nums">
        <span className="size-2.5 rounded-[3px]" style={{ background: labelColor(l.label) }} />
        {l.index}
      </span>
      <span className="flex min-w-0 items-center gap-1">
        <button aria-expanded={open} aria-label={open ? 'Collapse layer' : 'Expand layer'} onClick={() => motion.toggleOpen(l.id)} className="grid size-4 shrink-0 place-items-center text-fg-3 hover:text-fg">
          <ChevronRight className={cn('size-3 transition-transform duration-200', open && 'rotate-90')} />
        </button>
        {editing ? (
          <input
            autoFocus
            defaultValue={l.name}
            aria-label="Layer name"
            onBlur={(e) => {
              setEditing(false)
              if (e.target.value.trim() && e.target.value !== l.name) void motion.run([{ id: 'layer.rename', params: { layer: l.id, name: e.target.value.trim() } }])
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'Escape') setEditing(false)
            }}
            className="milled-field h-6 min-w-0 flex-1 rounded-md px-1.5 text-[11.5px]"
          />
        ) : (
          <button onClick={(e) => motion.select([l.id], e.shiftKey ? 'toggle' : 'set')} onDoubleClick={() => setEditing(true)} className={cn('min-w-0 flex-1 truncate text-left text-[12px] font-medium', selected ? 'text-fg' : 'text-fg-2 hover:text-fg')} title={`${l.type} · double-click to rename`}>
            {l.name}
          </button>
        )}
      </span>
      <Select size="sm" value={BLEND.includes(l.blendMode) ? l.blendMode : 'Normal'} onChange={(mode) => void motion.run([{ id: 'layer.setBlendMode', params: { layers: [l.id], mode } }], { quiet: true })} options={BLEND.map((b) => ({ value: b, label: b }))} className="h-6 text-[11px]" />
    </div>
  )
}

function Switch({ on, label, onClick, children }: { on: boolean; label: string; onClick: () => void; children: ReactNode }): React.JSX.Element {
  return (
    <button aria-label={label} aria-pressed={on} title={label} data-on={on ? 'true' : undefined} onClick={onClick} className={cn('clay-ghost grid size-[22px] place-items-center rounded-md [&>svg]:size-3', on ? 'glow-accent' : 'text-fg-3 hover:text-fg')}>
      {children}
    </button>
  )
}

function GroupOutline({ r }: { r: Row }): React.JSX.Element {
  const open = useMotion((s) => s.open[r.layer.id] ?? [])
  const isOpen = !!r.prop?.match && open.includes(r.prop.match)
  return (
    <div className="flex w-full items-center gap-1" style={{ paddingLeft: 100 + (r.depth - 1) * 14 }}>
      <button aria-expanded={isOpen} onClick={() => r.prop?.match && motion.toggleOpen(r.layer.id, r.prop.match)} className="flex items-center gap-1 text-[11.5px] font-semibold text-fg-2 hover:text-fg">
        <ChevronRight className={cn('size-3 transition-transform duration-200', isOpen && 'rotate-90')} />
        {r.prop?.name}
      </button>
      {r.prop?.match === 'effects' && <span className="text-[10.5px] text-fg-3">{r.prop.children?.length ? `${r.prop.children.length}` : 'none'}</span>}
    </div>
  )
}

function PropOutline({ r }: { r: Row }): React.JSX.Element {
  const p = r.prop!
  const animated = !!p.keys?.length
  const set = (value: unknown, merge = false): void =>
    void motion.run([...(animated ? [{ id: 'time.set', params: { time: motionClock.time } }] : []), { id: 'prop.set', params: { layer: r.layer.id, path: p.path, value, ...(merge ? { merge: true } : {}) } }], { quiet: true })
  const v = p.value
  let control: ReactNode
  if (p.type === 'scalar' || p.type === 'enum') control = <ScrubNumber label={p.name} value={Number(v) || 0} step={p.type === 'enum' ? 1 : /opacity/i.test(p.path) ? 0.5 : 0.1} decimals={p.type === 'enum' ? 0 : 1} unit={/opacity/i.test(p.path) ? '%' : /rotation/i.test(p.path) ? '°' : undefined} onChange={(x, first) => set(x, !first)} onCommit={(x) => set(x)} />
  else if ((p.type === 'vec2' || p.type === 'vec3') && Array.isArray(v)) {
    const dims = r.layer.switches.three_d ? v.length : Math.min(2, v.length)
    control = (
      <span className="flex items-center gap-0.5">
        {Array.from({ length: dims }, (_, i) => (
          <ScrubNumber key={i} label={`${p.name} ${'XYZ'[i]}`} value={Number(v[i]) || 0} step={1} decimals={1} onChange={(x, first) => set(v.map((y, j) => (j === i ? x : y)), !first)} onCommit={(x) => set(v.map((y, j) => (j === i ? x : y)))} />
        ))}
      </span>
    )
  } else if (p.type === 'color') control = <ColorSwatch label={p.name} value={toHex(v)} onChange={(hex) => set(hex)} />
  else if (p.type === 'bool') control = <Checkbox checked={!!v} onChange={(x: boolean) => set(x)} />
  else control = <span className="truncate text-[11px] text-fg-3">{typeof v === 'string' ? v : ''}</span>
  return (
    <div className="group/row flex w-full items-center gap-1" style={{ paddingLeft: 100 + (r.depth - 1) * 14 }}>
      <Stopwatch on={animated} onClick={() => void motion.run([{ id: 'time.set', params: { time: motionClock.time } }, { id: 'prop.toggleAnimation', params: { layer: r.layer.id, path: p.path } }], { quiet: true })} />
      <span className="w-[96px] shrink-0 truncate text-[11.5px] text-fg-2" title={p.path}>
        {p.name}
      </span>
      <div className="flex min-w-0 flex-1 items-center">{control}</div>
      {animated && (
        <button aria-label="Add or remove keyframe at the current time" title="Add or remove keyframe" onClick={() => void motion.run([{ id: 'time.set', params: { time: motionClock.time } }, { id: 'prop.toggleKey', params: { layer: r.layer.id, path: p.path } }], { quiet: true })} className="grid size-5 place-items-center text-fg-3 hover:text-accent">
          <Diamond className="size-2.5" />
        </button>
      )}
    </div>
  )
}

function LayerBar({ l, zoom, selected, drag, onDown }: { l: MotionLayer; zoom: number; selected: boolean; drag: { edge: 'in' | 'out' | null; dt: number } | null; onDown: (e: React.PointerEvent, l: MotionLayer, edge: 'in' | 'out' | null) => void }): React.JSX.Element {
  const a = l.in + (drag && drag.edge !== 'out' ? drag.dt : 0)
  const b = l.out + (drag && drag.edge !== 'in' ? drag.dt : 0)
  const tone = labelColor(l.label)
  return (
    <div
      role="button"
      aria-label={`${l.name} ${timecode(l.in, 30)}–${timecode(l.out, 30)}`}
      aria-pressed={selected}
      className="absolute inset-y-[5px] cursor-grab touch-none rounded-[6px]"
      style={{
        left: a * zoom,
        width: Math.max(4, (b - a) * zoom),
        background: `linear-gradient(180deg, color-mix(in oklab, ${tone} 34%, transparent), color-mix(in oklab, ${tone} 18%, transparent))`,
        boxShadow: selected ? `inset 0 0 0 1.5px ${tone}, 0 4px 16px -6px color-mix(in oklab, ${tone} 70%, transparent)` : `inset 0 1px 0 color-mix(in oklab, ${tone} 60%, transparent), inset 0 0 0 1px color-mix(in oklab, ${tone} 35%, transparent)`,
        opacity: l.switches.video === false ? 0.45 : 1
      }}
      onPointerDown={(e) => onDown(e, l, null)}
    >
      <div className="absolute inset-y-0 left-0 w-[6px] cursor-ew-resize" onPointerDown={(e) => onDown(e, l, 'in')} />
      <div className="absolute inset-y-0 right-0 w-[6px] cursor-ew-resize" onPointerDown={(e) => onDown(e, l, 'out')} />
    </div>
  )
}

function Ruler({ zoom, duration, fps, workArea }: { zoom: number; duration: number; fps: number; workArea: [number, number] }): React.JSX.Element {
  const steps = [1 / fps, 2 / fps, 5 / fps, 10 / fps, 0.5, 1, 2, 5, 10, 30, 60]
  const step = steps.find((s) => s * zoom >= 80) ?? 60
  const minor = step / 5
  const ticks: ReactNode[] = []
  for (let i = 0; i <= Math.min(4000, Math.ceil(duration / minor)); i++) {
    const t = i * minor
    const major = i % 5 === 0
    ticks.push(<div key={i} className={cn('absolute bottom-0 w-px', major ? 'h-2.5 bg-white/30' : 'h-1.5 bg-white/12')} style={{ left: t * zoom }} />)
    if (major)
      ticks.push(
        <span key={`l${i}`} className="absolute top-[3px] font-mono text-[10px] text-fg-3 tabular-nums" style={{ left: t * zoom + 4 }}>
          {rulerLabel(t, Math.round(fps), step < 1)}
        </span>
      )
  }
  return (
    <div className="pointer-events-none absolute inset-0">
      <div className="absolute bottom-0 h-[3px] rounded-full bg-[color-mix(in_oklab,var(--accent-2)_55%,transparent)]" style={{ left: workArea[0] * zoom, width: Math.max(1, (workArea[1] - workArea[0]) * zoom) }} />
      {ticks}
      <div className="absolute inset-y-0 bg-black/30" style={{ left: duration * zoom, right: 0 }} />
    </div>
  )
}

function LiveTc({ fps }: { fps: number }): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => motionClock.onTime((t) => ref.current && (ref.current.textContent = timecode(t, fps))), [fps])
  return <span ref={ref}>00:00:00:00</span>
}

export function NewLayerMenu(): React.JSX.Element {
  const comp = useMotion((s) => s.doc?.comp)
  const run = (id: string, params: Record<string, unknown> = {}): void => void motion.run([{ id, params }])
  return (
    <Menu
      align="end"
      trigger={
        <button className="clay-btn flex h-7.5 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-fg-2 hover:text-fg">
          <Plus className="size-3.5" /> New Layer
        </button>
      }
    >
      <MenuItem onSelect={() => run('layer.newText', { text: 'Text', size: Math.round((comp?.height ?? 1080) / 9), fill: '#ffffff' })} hint="Ctrl+Alt+Shift+T">
        Text
      </MenuItem>
      <MenuItem onSelect={() => run('layer.newSolid', { color: '#202020' })} hint="Ctrl+Y">
        Solid
      </MenuItem>
      <MenuItem onSelect={() => run('layer.newShape', { kind: 'rect', fill: '#ffffff' })}>Shape Layer</MenuItem>
      <MenuItem onSelect={() => run('layer.newNull')} hint="Ctrl+Alt+Shift+Y">
        Null Object
      </MenuItem>
      <MenuItem onSelect={() => run('layer.newAdjustment')} hint="Ctrl+Alt+Y">
        Adjustment Layer
      </MenuItem>
      <MenuItem onSelect={() => run('layer.newCamera', { preset: '35mm' })}>Camera</MenuItem>
      <MenuItem onSelect={() => run('layer.newLight', { kind: 'Spot' })}>Light</MenuItem>
    </Menu>
  )
}
