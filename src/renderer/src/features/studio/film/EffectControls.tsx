// Effect Controls, as in Premiere: the selected clip's Video effects (Motion, Opacity, Time Remapping, then what was
// applied) and Audio effects (Volume, Channel Volume, Panner…) as twirl-downs; each parameter with its stopwatch,
// value control (from the engine's own parameter descriptions), keyframe navigator and reset; on the right a mini
// timeline of the clip with every keyframe — drag one to move it, click the lane to park the playhead. Values set
// while a parameter is animated write a keyframe at the playhead, as in Premiere. A selected transition shows its
// duration, alignment and settings instead.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Diamond, Power, Sparkles, Trash2 } from 'lucide-react'
import { keyOnTimeline, toTicks, type FilmClip, type FilmEffect, type FilmKey, type FilmParam, type FilmParamInfo, type FilmTrack } from '@shared/craft'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Checkbox } from '@/components/ui/controls'
import { Select } from '@/components/ui/overlay'
import { EmptyState } from '@/components/ui/misc'
import { clock } from '../clock'
import { timecode } from '../model'
import { useClipKeys, useEffectInfo } from './catalog'
import { ColorSwatch, KeyNav, ResetButton, ScrubNumber, Stopwatch, Twirl, toHex } from './controls'
import { film, findClip, primaryClip, trackLabel, useFilm } from './store'

const VIDEO_INTRINSIC = ['motion', 'opacity', 'time_remap']
const AUDIO_INTRINSIC = ['volume', 'channel_volume', 'panner']
const NAMES: Record<string, string> = { motion: 'Motion', opacity: 'Opacity', time_remap: 'Time Remapping', volume: 'Volume', channel_volume: 'Channel Volume', panner: 'Panner', graphic_text: 'Text' }

/** The clock's time, at most `hz` times a second (for values that follow the playhead). */
function useClockTime(hz = 12): number {
  const last = useRef({ t: clock.time, at: 0 })
  return useSyncExternalStore(
    (fn) =>
      clock.onTime((t) => {
        const now = performance.now()
        if (now - last.current.at < 1000 / hz && clock.playing) return
        last.current = { t, at: now }
        fn()
      }),
    () => last.current.t
  )
}

/** A parameter's value at timeline time `t` from its keys (linear between them; hold keys hold). */
function valueAt(keys: FilmKey[] | undefined, clip: FilmClip, t: number, fallback: FilmParam['value']): FilmParam['value'] {
  if (!keys?.length) return fallback
  const pts = keys.map((k) => ({ t: keyOnTimeline(clip, k.media), v: k.value, interp: k.interp })).sort((a, b) => a.t - b.t)
  if (t <= pts[0].t) return pts[0].v
  if (t >= pts[pts.length - 1].t) return pts[pts.length - 1].v
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]
    const b = pts[i + 1]
    if (t < a.t || t > b.t) continue
    if (a.interp === 'hold') return a.v
    const f = (t - a.t) / Math.max(1e-9, b.t - a.t)
    if (typeof a.v === 'number' && typeof b.v === 'number') return a.v + (b.v - a.v) * f
    if (Array.isArray(a.v) && Array.isArray(b.v)) return a.v.map((x, j) => x + ((b.v as number[])[j] - x) * f)
    return a.v
  }
  return fallback
}

export function EffectControls(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const selection = useFilm((s) => s.selection)
  const transition = useFilm((s) => s.transition)
  const timelineId = useFilm((s) => s.timelineId)
  const picked = primaryClip(doc, selection)
  // The picture clip's linked sound shows under Audio, as in Premiere.
  const audio = picked?.track.kind === 'video' && picked.clip.link !== undefined ? findClip(doc, picked.clip.link) : picked?.track.kind === 'audio' ? picked : undefined
  const video = picked?.track.kind === 'video' ? picked : undefined
  const animated = (c?: FilmClip): boolean => !!c?.effects.some((e) => Object.values(e.params).some((p) => p.keyframes > 0))
  const vKeys = useClipKeys(timelineId, video?.clip.id, animated(video?.clip), doc?.rev ?? 0)
  const aKeys = useClipKeys(timelineId, audio?.clip.id, animated(audio?.clip), doc?.rev ?? 0)

  if (transition !== null && doc) {
    const tr = [...doc.video, ...doc.audio].flatMap((t) => t.transitions).find((x) => x.id === transition)
    if (tr) return <TransitionControls id={tr.id} />
  }
  if (!doc || !picked) {
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Sparkles />} title="No clip selected" body="Select a clip on the timeline to see its Motion, Opacity, effects and keyframes." />
      </div>
    )
  }
  const head = video ?? audio!
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2.5 text-[11px]">
        <span className="text-fg-3">Source ·</span>
        <span className="truncate font-medium text-fg-2">{head.clip.name}</span>
        <span className="text-fg-3">›</span>
        <span className="truncate text-fg-3">
          {doc.sequence.name} · {trackLabel(doc, head.track)}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-6">
        {video && (
          <Section title="Video">
            {[...VIDEO_INTRINSIC.map((id) => video.clip.effects.findIndex((e) => e.effect === id)), ...video.clip.effects.map((e, i) => (VIDEO_INTRINSIC.includes(e.effect) ? -1 : i))]
              .filter((i) => i >= 0)
              .filter((i, n, arr) => arr.indexOf(i) === n)
              .map((i) => (
                <EffectBlock key={`${video.clip.id}:${i}:${video.clip.effects[i].effect}`} clip={video.clip} track={video.track} index={i} fx={video.clip.effects[i]} keys={vKeys[String(i)]} intrinsic={VIDEO_INTRINSIC.includes(video.clip.effects[i].effect)} />
              ))}
          </Section>
        )}
        {audio && (
          <Section title="Audio">
            {[...AUDIO_INTRINSIC.map((id) => audio.clip.effects.findIndex((e) => e.effect === id)), ...audio.clip.effects.map((e, i) => (AUDIO_INTRINSIC.includes(e.effect) ? -1 : i))]
              .filter((i) => i >= 0)
              .filter((i, n, arr) => arr.indexOf(i) === n)
              .map((i) => (
                <EffectBlock key={`${audio.clip.id}:${i}:${audio.clip.effects[i].effect}`} clip={audio.clip} track={audio.track} index={i} fx={audio.clip.effects[i]} keys={aKeys[String(i)]} intrinsic={AUDIO_INTRINSIC.includes(audio.clip.effects[i].effect)} />
              ))}
          </Section>
        )}
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="pt-1">
      <div className="label-caps px-2.5 pt-2 pb-1 text-fg-3">{title}</div>
      {children}
    </div>
  )
}

const OPEN = new Map<string, boolean>()

function EffectBlock({ clip, track, index, fx, keys, intrinsic }: { clip: FilmClip; track: FilmTrack; index: number; fx: FilmEffect; keys?: Record<string, FilmKey[]>; intrinsic: boolean }): React.JSX.Element {
  const info = useEffectInfo(fx.effect)
  const memoKey = `${fx.effect}`
  const [open, setOpen] = useState(OPEN.get(memoKey) ?? fx.effect !== 'time_remap')
  const toggle = (): void => {
    OPEN.set(memoKey, !open)
    setOpen(!open)
  }
  const params = useMemo(() => {
    const ids = Object.keys(fx.params)
    const order = info?.paramInfo?.map((p) => p.id) ?? ids
    return [...order.filter((id) => ids.includes(id)), ...ids.filter((id) => !order.includes(id))].filter((id) => id !== 'bypass' || track.kind === 'audio')
  }, [fx.params, info, track.kind])
  const name = NAMES[fx.effect] ?? info?.name ?? fx.effect
  return (
    <div className="border-b border-white/[0.04]">
      <Twirl
        open={open}
        onToggle={toggle}
        right={
          <span className="flex items-center gap-0.5">
            <ResetButton label={`Reset ${name}`} onClick={() => void film.run([{ id: 'effects.reset', params: { clip: clip.id, index } }])} />
            {!intrinsic && (
              <button aria-label={`Remove ${name}`} title="Remove effect" onClick={() => void film.run([{ id: 'effects.remove', params: { clip: clip.id, index } }])} className="grid size-5 place-items-center rounded-md text-fg-3 opacity-0 transition-opacity group-hover/row:opacity-100 hover:text-danger">
                <Trash2 className="size-3" />
              </button>
            )}
          </span>
        }
      >
        <button
          aria-label={fx.enabled ? `Bypass ${name}` : `Turn ${name} on`}
          aria-pressed={fx.enabled}
          title={fx.enabled ? 'Bypass' : 'Turn on'}
          onClick={() => void film.run([{ id: 'effects.toggleEnabled', params: { clip: clip.id, index } }])}
          className={cn('grid h-4.5 w-6 shrink-0 place-items-center rounded-[5px] text-[9px] font-bold tracking-wide', fx.enabled ? 'clay-btn glow-accent' : 'milled text-fg-3')}
        >
          {intrinsic ? <Power className="size-2.5" /> : 'fx'}
        </button>
        <span className={cn('truncate text-[12px] font-semibold', fx.enabled ? 'text-fg' : 'text-fg-3 line-through')}>{name}</span>
      </Twirl>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }} className="overflow-hidden">
            {params.map((p) => (
              <ParamRow key={p} clip={clip} index={index} effect={fx.effect} param={p} value={fx.params[p]} info={info?.paramInfo?.find((x) => x.id === p)} keys={keys?.[p]} />
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function ParamRow({ clip, index, effect, param, value, info, keys }: { clip: FilmClip; index: number; effect: string; param: string; value: FilmParam; info?: FilmParamInfo; keys?: FilmKey[] }): React.JSX.Element | null {
  const type = info?.type ?? (typeof value.value === 'boolean' ? 'bool' : Array.isArray(value.value) ? (value.value.length === 4 ? 'color' : 'point') : typeof value.value === 'number' ? 'float' : 'text')
  const animated = value.keyframes > 0
  const t = useClockTime(animated ? 12 : 1)
  if (type === 'curve' || type === 'wheel') return null
  const shown = animated ? valueAt(keys, clip, t, value.value) : value.value
  const atKey = !!keys?.some((k) => Math.abs(keyOnTimeline(clip, k.media) - t) < 0.5 / (clock.fps || 24))
  const set = (v: FilmParam['value'], gesture?: 'begin' | 'merge'): void => {
    void film.run(
      [{ id: 'effects.setParam', params: { clip: clip.id, effect: index, param, value: v, ...(animated ? { time: toTicks(clock.time), keyframe: true } : {}), ...(gesture === 'begin' ? { begin: true } : gesture === 'merge' ? { merge: true } : {}) } }],
      { quiet: true }
    )
  }
  const keyTimes = (keys ?? []).map((k) => keyOnTimeline(clip, k.media)).sort((a, b) => a - b)
  const go = (dir: -1 | 1): void => {
    const next = dir < 0 ? [...keyTimes].reverse().find((k) => k < clock.time - 1e-3) : keyTimes.find((k) => k > clock.time + 1e-3)
    if (next !== undefined) (clock.pause(), clock.seek(next))
  }
  const toggleKey = (): void => {
    if (atKey) void film.run([{ id: 'keyframe.remove', params: { clip: clip.id, effect: index, param, seconds: clock.time } }], { quiet: true })
    else void film.run([{ id: 'keyframe.set', params: { clip: clip.id, effect: index, param, seconds: clock.time, value: shown } }], { quiet: true })
  }
  const label = info?.label ?? param.replace(/_/g, ' ')
  const unit = info?.unit ?? (type === 'angle' ? '°' : undefined)
  const range = info?.max !== undefined && info.min !== undefined ? info.max - info.min : 100
  const step = type === 'angle' ? 0.5 : range <= 2 ? 0.01 : range <= 20 ? 0.05 : range <= 400 ? 0.5 : 1
  const decimals = range <= 2 ? 2 : range <= 400 ? 1 : 0

  let control: ReactNode
  if (type === 'bool') control = <Checkbox checked={!!shown} onChange={(v: boolean) => set(v)} />
  else if (type === 'choice' && info?.options)
    control = (
      <Select
        value={String(typeof shown === 'number' ? (info.options[shown] ?? info.options[0]) : shown)}
        onChange={(v) => set(info.options!.indexOf(v))}
        options={info.options.map((o) => ({ value: o, label: o }))}
        className="h-6 min-w-0 flex-1 text-[11px]"
      />
    )
  else if (type === 'color') control = <ColorSwatch label={label} value={toHex(shown)} onChange={(hex) => set(hex)} />
  else if (type === 'point') {
    const p = Array.isArray(shown) ? shown : [0, 0]
    control = (
      <span className="flex items-center gap-0.5">
        <ScrubNumber label={`${label} X`} value={p[0]} step={1} decimals={1} onChange={(v, first) => set([v, p[1]], first ? 'begin' : 'merge')} onCommit={(v) => set([v, p[1]])} />
        <ScrubNumber label={`${label} Y`} value={p[1]} step={1} decimals={1} onChange={(v, first) => set([p[0], v], first ? 'begin' : 'merge')} onCommit={(v) => set([p[0], v])} />
      </span>
    )
  } else if (type === 'text') control = <span className="min-w-0 flex-1 truncate text-[11px] text-fg-2">{String(shown) || '—'}</span>
  else
    control = (
      <ScrubNumber label={label} value={typeof shown === 'number' ? shown : Number(shown) || 0} min={info?.min} max={info?.max} step={step} decimals={decimals} unit={unit} onChange={(v, first) => set(v, first ? 'begin' : 'merge')} onCommit={(v) => set(v)} />
    )

  return (
    <div className="group/row flex h-7 items-center gap-1 pr-1.5 pl-6">
      <Stopwatch on={animated} disabled={!info?.animatable && info !== undefined} onClick={() => void film.run([{ id: 'effects.toggleAnimation', params: { clip: clip.id, effect: index, param } }], { quiet: true })} />
      <span className="w-[42%] max-w-[150px] min-w-[70px] shrink-0 truncate text-[11.5px] text-fg-2 capitalize" title={label}>
        {label}
      </span>
      <div className="flex min-w-0 flex-1 items-center">{control}</div>
      {animated && <KeyNav atKey={atKey} onPrev={() => go(-1)} onNext={() => go(1)} onToggle={toggleKey} />}
      <ResetButton onClick={() => void film.run([{ id: 'effects.resetParam', params: { clip: clip.id, effect: index, param } }], { quiet: true })} />
      {animated && keys && <KeyLane clip={clip} index={index} param={param} keys={keys} />}
    </div>
  )
}

/** The parameter's keyframes across the clip: drag a key to move it, click the lane to park the playhead. */
function KeyLane({ clip, index, param, keys }: { clip: FilmClip; index: number; param: string; keys: FilmKey[] }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<{ media: number; to: number } | null>(null)
  const dur = Math.max(1e-6, clip.end - clip.start)
  const headRef = useRef<HTMLDivElement>(null)
  useEffect(
    () =>
      clock.onTime((t) => {
        if (headRef.current) headRef.current.style.left = `${Math.min(100, Math.max(0, ((t - clip.start) / dur) * 100))}%`
      }),
    [clip.start, dur]
  )
  const at = (x: number): number => {
    const r = ref.current!.getBoundingClientRect()
    return clip.start + Math.min(1, Math.max(0, (x - r.left) / r.width)) * dur
  }
  return (
    <div
      ref={ref}
      className="milled relative ml-1 h-4 w-[34%] max-w-[180px] min-w-[70px] shrink-0 cursor-pointer rounded-md"
      title={`${timecode(clip.start, 30)} – ${timecode(clip.end, 30)}`}
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget) return
        clock.pause()
        clock.seek(Math.round(at(e.clientX) * clock.fps) / clock.fps)
      }}
    >
      <div ref={headRef} className="pointer-events-none absolute inset-y-0 w-px bg-accent shadow-[0_0_6px_var(--glow)]" />
      {keys.map((k, i) => {
        const tl = drag && Math.abs(drag.media - k.media) < 1e-9 ? keyOnTimeline(clip, drag.to) : keyOnTimeline(clip, k.media)
        return (
          <button
            key={i}
            aria-label={`Keyframe at ${timecode(tl, 30)}`}
            className="absolute top-1/2 grid size-3.5 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize touch-none place-items-center text-accent"
            style={{ left: `${((tl - clip.start) / dur) * 100}%` }}
            onDoubleClick={() => (clock.pause(), clock.seek(tl))}
            onPointerDown={(e) => {
              e.stopPropagation()
              e.preventDefault()
              const pid = e.pointerId
              let to = k.media
              const move = (ev: PointerEvent): void => {
                if (ev.pointerId !== pid) return
                const t = Math.round(at(ev.clientX) * clock.fps) / clock.fps
                to = clip.sourceIn + (t - clip.start) * (clip.speed || 1)
                setDrag({ media: k.media, to })
              }
              const up = (ev: PointerEvent): void => {
                if (ev.pointerId !== pid) return
                window.removeEventListener('pointermove', move)
                window.removeEventListener('pointerup', up)
                if (Math.abs(to - k.media) > 1e-6) void film.run([{ id: 'effects.moveKeyframe', params: { clip: clip.id, effect: index, param, mediaTime: toTicks(k.media), to: toTicks(to) } }], { quiet: true }).finally(() => setDrag(null))
                else {
                  setDrag(null)
                  clock.pause()
                  clock.seek(keyOnTimeline(clip, k.media))
                }
              }
              window.addEventListener('pointermove', move)
              window.addEventListener('pointerup', up)
            }}
          >
            <Diamond className={cn('size-2.5 fill-current drop-shadow-[0_0_4px_var(--glow)]', k.interp === 'hold' && 'rounded-none')} />
          </button>
        )
      })}
    </div>
  )
}

/** A selected transition: its duration, alignment, reverse, and its own settings. */
function TransitionControls({ id }: { id: number }): React.JSX.Element | null {
  const doc = useFilm((s) => s.doc)
  const tr = doc ? [...doc.video, ...doc.audio].flatMap((t) => t.transitions).find((x) => x.id === id) : undefined
  const info = useEffectInfo(tr?.effect)
  if (!tr || !doc) return null
  const fps = doc.sequence.fps
  const set = (params: Record<string, unknown>, gesture?: 'begin' | 'merge'): void => void film.run([{ id: 'sequence.setTransition', params: { transition: id, ...params, ...(gesture === 'begin' ? { begin: true } : gesture === 'merge' ? { merge: true } : {}) } }], { quiet: true })
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2.5 text-[11px]">
        <span className="text-fg-3">Transition ·</span>
        <span className="truncate font-medium text-fg-2 capitalize">{info?.name ?? tr.effect.replace(/_/g, ' ')}</span>
        <div className="flex-1" />
        <button onClick={() => void film.run([{ id: 'sequence.removeTransition', params: { transitions: [id] } }])} className="flex items-center gap-1 text-[11px] text-fg-3 hover:text-danger">
          <Trash2 className="size-3" /> Clear
        </button>
      </div>
      <div className="flex flex-col gap-1 p-2.5">
        <Row label="Duration">
          <ScrubNumber label="Duration in frames" value={Math.round(tr.duration * fps)} step={1} decimals={0} min={1} unit="fr" onChange={(v, first) => set({ frames: v }, first ? 'begin' : 'merge')} onCommit={(v) => set({ frames: v })} />
          <span className="ml-1 font-mono text-[10.5px] text-fg-3">{timecode(tr.duration, Math.round(fps))}</span>
        </Row>
        <Row label="Alignment">
          <Select
            value={tr.align}
            onChange={(v) => set({ align: v })}
            options={[
              { value: 'center', label: 'Center at Cut' },
              { value: 'start', label: 'Start at Cut' },
              { value: 'end', label: 'End at Cut' }
            ]}
            className="h-6 min-w-0 flex-1 text-[11px]"
          />
        </Row>
        <Row label="Reverse">
          <Checkbox checked={false} onChange={(v: boolean) => set({ reverse: v })} />
        </Row>
        {info?.paramInfo?.map((p) => (
          <Row key={p.id} label={p.label}>
            {p.type === 'bool' ? (
              <Checkbox checked={!!p.default} onChange={(v: boolean) => set({ params: { [p.id]: v } })} />
            ) : p.type === 'choice' && p.options ? (
              <Select value={p.options[Number(p.default) || 0]} onChange={(v) => set({ params: { [p.id]: p.options!.indexOf(v) } })} options={p.options.map((o) => ({ value: o, label: o }))} className="h-6 min-w-0 flex-1 text-[11px]" />
            ) : p.type === 'color' ? (
              <ColorSwatch label={p.label} value={toHex(p.default)} onChange={(hex) => set({ params: { [p.id]: hex } })} />
            ) : (
              <ScrubNumber label={p.label} value={typeof p.default === 'number' ? p.default : 0} min={p.min} max={p.max} step={p.max !== undefined && p.min !== undefined && p.max - p.min <= 2 ? 0.01 : 0.5} onChange={(v, first) => set({ params: { [p.id]: v } }, first ? 'begin' : 'merge')} onCommit={(v) => set({ params: { [p.id]: v } })} />
            )}
          </Row>
        ))}
        <button onClick={() => set({ reset: true })} className="mt-2 self-start text-[11px] font-semibold tracking-wide text-accent uppercase hover:brightness-125">
          Reset settings
        </button>
      </div>
    </div>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="flex h-7 items-center gap-2">
      <span className="w-[38%] shrink-0 truncate text-[11.5px] text-fg-2">{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  )
}
