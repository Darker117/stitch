// Automation lanes (draw / move / delete points for volume, pan or any automatable effect parameter) and
// take lanes (every take of a track; click one to make it the take that plays).
import { memo, useRef } from 'react'
import { Check, Trash2, X } from 'lucide-react'
import type { DawAutomation, DawEffect, DawTrack } from '@shared/music'
import type { ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { Switch } from '@/components/ui/controls'
import type { FxTarget } from './contract'
import { fxRegistry } from './fx/registry'
import { useDaw } from './store'
import { useStudioSettings } from './settings'
import { automationAt, gridStep, snapTime, takeActive, takeRange, type AutoPoint, type AutoTargetInfo } from './model'
import { clearLane, deleteTake, editLane, pickTake, setLaneOn } from './actions'
import { formatDb, formatPan, gainToPos, posToGain } from './controls'
import { clipLook, lighten, useDrawWindow, WaveCanvas } from './clip'
import { LANE_H, TAKE_H } from './ui'

// ─── Targets ─────────────────────────────────────────────────────────────────

/** Everything a track (or the Main bus) can automate. */
export function autoTargets(owner: { volume: number; pan?: number; effects: DawEffect[] }): AutoTargetInfo[] {
  const out: AutoTargetInfo[] = [{ target: 'volume', label: 'Volume', min: 0, max: 2, base: owner.volume }]
  if (owner.pan !== undefined) out.push({ target: 'pan', label: 'Pan', min: -1, max: 1, base: owner.pan })
  for (const e of owner.effects) {
    const def = fxRegistry.get(e.type)
    for (const p of def?.params ?? []) {
      if (p.type !== 'number' || !p.automatable) continue
      const v = e.params[p.key]
      out.push({ target: `fx:${e.id}:${p.key}`, label: `${e.name ?? def?.name ?? e.type} · ${p.label}`, min: p.min ?? 0, max: p.max ?? 1, log: p.log, unit: p.unit, base: typeof v === 'number' ? v : Number(p.default) || 0 })
    }
  }
  return out
}

export function targetInfo(owner: { volume: number; pan?: number; effects: DawEffect[] }, target: string): AutoTargetInfo {
  return autoTargets(owner).find((t) => t.target === target) ?? { target, label: target, min: 0, max: 1, base: 0 }
}

/** Value ↔ 0–1 lane height (volume uses the fader law, log params a log scale). */
function toPos(info: AutoTargetInfo, v: number): number {
  if (info.target === 'volume') return gainToPos(v)
  if (info.log && info.min > 0) return Math.log(v / info.min) / Math.log(info.max / info.min)
  return (v - info.min) / (info.max - info.min || 1)
}
function fromPos(info: AutoTargetInfo, p: number): number {
  const k = Math.max(0, Math.min(1, p))
  if (info.target === 'volume') return posToGain(k)
  if (info.log && info.min > 0) return info.min * (info.max / info.min) ** k
  return info.min + k * (info.max - info.min)
}
export function formatValue(info: AutoTargetInfo, v: number): string {
  if (info.target === 'volume') return formatDb(v)
  if (info.target === 'pan') return formatPan(v)
  const n = Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)
  return `${n}${info.unit ? ` ${info.unit}` : ''}`
}

// ─── Automation lane ─────────────────────────────────────────────────────────

export function AutomationHeader({ owner, info, lane, width }: { owner: FxTarget; info: AutoTargetInfo; lane: DawAutomation | undefined; width: number }): React.JSX.Element {
  return (
    <div className="sticky left-0 z-20 flex shrink-0 flex-col justify-center gap-1.5 border-b border-line bg-[color-mix(in_oklab,var(--panel-solid),white_2%)] px-3 pl-6" style={{ width, height: LANE_H }}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-fg-2">{info.label}</span>
        {lane && (
          <button title="Clear this lane" className="grid size-5 place-items-center rounded-md text-fg-3 hover:bg-white/10 hover:text-fg" onClick={() => clearLane(owner, info.target)}>
            <Trash2 className="size-3" />
          </button>
        )}
        <Switch size="sm" checked={lane?.on ?? true} disabled={!lane} onChange={(v) => setLaneOn(owner, info.target, v)} />
      </div>
      <div className="text-[10.5px] text-fg-3">{lane?.points.length ? `${lane.points.length} points · ${lane.on ? 'drives playback' : 'off'}` : 'Click the lane to add a point'}</div>
    </div>
  )
}

export const AutomationLane = memo(function AutomationLane({ owner, info, lane, zoom, width, color, bpmKey }: { owner: FxTarget; info: AutoTargetInfo; lane: DawAutomation | undefined; zoom: number; width: number; color: string; bpmKey: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [w0, w1] = useDrawWindow()
  const H = LANE_H - 12
  const points = lane?.points ?? []
  const y = (v: number): number => 6 + (1 - toPos(info, v)) * H
  const a = Math.max(0, w0)
  const b = Math.min(width, w1)
  void bpmKey

  const drag = (e: React.PointerEvent, index: number | null): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    const el = ref.current!
    const p = useDaw.getState().project!
    const step = gridStep(p, useStudioSettings.getState().snap, zoom)
    const at = (ev: { clientX: number; clientY: number; shiftKey: boolean }): AutoPoint => {
      const r = el.getBoundingClientRect()
      const t = (ev.clientX - r.left) / zoom
      return { time: ev.shiftKey ? Math.max(0, t) : snapTime(t, step), value: fromPos(info, 1 - (ev.clientY - r.top - 6) / H) }
    }
    const pts: AutoPoint[] = points.map((x) => ({ ...x }))
    let grabbed: AutoPoint
    if (index === null) {
      grabbed = { ...at(e), curve: 'linear' }
      pts.push(grabbed)
    } else grabbed = pts[index]
    const commit = (): void => editLane(owner, info.target, () => pts.map((x) => ({ ...x })), 'lane-drag')
    useDaw.getState().beginGesture()
    commit()
    const move = (ev: PointerEvent): void => {
      const n = at(ev)
      grabbed.time = n.time
      grabbed.value = n.value
      commit()
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      useDaw.getState().endGesture()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const remove = (index: number): void => editLane(owner, info.target, (pts) => pts.filter((_, k) => k !== index))

  // Polyline across the visible window.
  let d = ''
  if (points.length) {
    const stepPx = 3
    for (let x = a; x <= b; x += stepPx) {
      const v = automationAt(points, x / zoom, info.base)
      d += `${d ? 'L' : 'M'}${x - a} ${y(v)} `
    }
  }
  const baseY = y(info.base)
  return (
    <div ref={ref} data-lane-auto={owner} className="relative shrink-0 cursor-crosshair border-b border-line bg-black/20" style={{ width, height: LANE_H }} onPointerDown={(e) => drag(e, null)}>
      <svg className="pointer-events-none absolute top-0" style={{ left: a }} width={Math.max(0, b - a)} height={LANE_H}>
        {!points.length && <line x1={0} x2={b - a} y1={baseY} y2={baseY} stroke={color} strokeOpacity="0.45" strokeDasharray="4 4" />}
        {d && <path d={d} fill="none" stroke={color} strokeWidth="1.6" strokeOpacity={lane?.on === false ? 0.35 : 0.95} />}
        {d && <path d={`${d} L${b - a} ${LANE_H} L0 ${LANE_H} Z`} fill={color} fillOpacity={lane?.on === false ? 0.04 : 0.1} />}
      </svg>
      {points.map((pt, i) => {
        const x = pt.time * zoom
        if (x < a - 10 || x > b + 10) return null
        return (
          <div
            key={i}
            title={`${formatValue(info, pt.value)} · double-click removes`}
            className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 cursor-grab rounded-full border-2 bg-[var(--panel-solid)] transition-transform hover:scale-125"
            style={{ left: x, top: y(pt.value), borderColor: color }}
            onPointerDown={(e) => drag(e, i)}
            onDoubleClick={(e) => {
              e.stopPropagation()
              remove(i)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              remove(i)
            }}
          />
        )
      })}
    </div>
  )
})

// ─── Take lanes ──────────────────────────────────────────────────────────────

export function TakeHeaders({ track, width }: { track: DawTrack; width: number }): React.JSX.Element {
  const takes = track.takes ?? []
  if (!takes.length)
    return (
      <div className="sticky left-0 z-20 flex shrink-0 items-center border-b border-line bg-[color-mix(in_oklab,var(--panel-solid),white_2%)] px-3 pl-6 text-[11px] text-fg-3" style={{ width, height: TAKE_H }}>
        No takes yet — record (R) or generate here
      </div>
    )
  return (
    <div className="sticky left-0 z-20 shrink-0" style={{ width }}>
      {takes.map((k) => {
        const active = takeActive(track, k)
        return (
          <div key={k.id} className={cn('flex items-center gap-2 border-b border-line px-3 pl-6', active ? 'bg-[color-mix(in_oklab,var(--panel-solid),white_6%)]' : 'bg-[color-mix(in_oklab,var(--panel-solid),white_2%)]')} style={{ height: TAKE_H }}>
            <button onClick={() => pickTake(track.id, k.id)} className={cn('grid size-4 place-items-center rounded-full border transition', active ? 'border-transparent bg-grad text-white' : 'border-line-strong text-transparent hover:border-white/40')}>
              <Check className="size-2.5" strokeWidth={3} />
            </button>
            <span className={cn('min-w-0 flex-1 truncate text-[11.5px]', active ? 'font-semibold text-fg' : 'text-fg-2')}>{k.name}</span>
            <button title="Delete take" className="grid size-5 place-items-center rounded-md text-fg-3 hover:bg-white/10 hover:text-fg" onClick={() => deleteTake(track.id, k.id)}>
              <X className="size-3" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export function TakeLanes({ track, zoom, width, bpm }: { track: DawTrack; zoom: number; width: number; bpm: number }): React.JSX.Element {
  const takes = track.takes ?? []
  if (!takes.length) return <div className="shrink-0 border-b border-line bg-black/20" style={{ width, height: TAKE_H }} />
  return (
    <div className="shrink-0" style={{ width }}>
      {takes.map((k) => {
        const active = takeActive(track, k)
        const r = takeRange(k)
        return (
          <div key={k.id} className="relative cursor-pointer border-b border-line bg-black/20 hover:bg-black/10" style={{ height: TAKE_H }} onPointerDown={(e) => e.stopPropagation()} onClick={() => pickTake(track.id, k.id as ID)}>
            {k.clips.map((c) => (
              <div
                key={c.id}
                className={cn('absolute top-1 overflow-hidden rounded-md transition-opacity', active ? 'opacity-100' : 'opacity-45 hover:opacity-75')}
                style={{ left: c.start * zoom, width: Math.max(3, c.duration * zoom), height: TAKE_H - 8, ...clipLook(track.color, false) }}
              >
                <WaveCanvas clip={c} zoom={zoom} height={TAKE_H - 8} bpm={bpm} ink={lighten(track.color, 0.35)} />
              </div>
            ))}
            {active && <div className="pointer-events-none absolute inset-y-1 rounded-md" style={{ left: r.start * zoom, width: (r.end - r.start) * zoom, boxShadow: `0 0 0 1px color-mix(in oklab, ${track.color} 90%, white), 0 0 12px -3px color-mix(in oklab, ${track.color} 70%, transparent)` }} />}
          </div>
        )
      })}
    </div>
  )
}
