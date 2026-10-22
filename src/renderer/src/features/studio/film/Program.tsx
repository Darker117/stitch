// The Edit tab's Program monitor: FilmCraft's own render of the sequence (every effect, grade, title, caption and
// transition exactly as it exports), Premiere's transport (marks, lift / extract, export frame), playback resolution,
// safe margins, and the selected clip's Motion handle to drag its position straight on the picture. The sound plays
// from the mirrored timeline (`FilmSound`) on the same clock.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Bookmark,
  Camera,
  ChevronsLeftRight,
  Clapperboard,
  Expand,
  Grid3x3,
  MonitorPlay,
  Pause,
  Play,
  Repeat,
  StepBack,
  StepForward,
  Volume2,
  VolumeX
} from 'lucide-react'
import { toTicks } from '@shared/craft'
import { invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { Badge } from '@/components/ui/misc'
import { Menu, MenuCheck, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { toast } from '@/stores/toast'
import { clock, useClockPlaying } from '../clock'
import { Engine } from '../engine'
import { useAssetMap } from '../helpers'
import { MonitorFrame, TransportButton, dragAlong, tip, useFitBox } from '../Monitors'
import { timecode } from '../model'
import { useEditor } from '../store'
import { FramePump, type Frame } from './frames'
import { film, primaryClip, useFilm } from './store'

/** The engine's frames at a playback resolution, never larger than the picture on screen needs. */
function sideFor(seqW: number, seqH: number, boxW: number, boxH: number, resolution: number): number {
  const dpr = window.devicePixelRatio || 1
  const want = Math.max(seqW, seqH) * resolution
  const screen = Math.max(boxW, boxH) * dpr
  return Math.max(160, Math.round(Math.min(want, screen || want)))
}

export function FilmProgram(): React.JSX.Element {
  const doc = useFilm((s) => s.doc)
  const status = useFilm((s) => s.status)
  const error = useFilm((s) => s.error)
  const timelineId = useFilm((s) => s.timelineId)
  const resolution = useFilm((s) => s.resolution)
  const selection = useFilm((s) => s.selection)
  const tool = useFilm((s) => s.tool)
  const wrapRef = useRef<HTMLDivElement>(null)
  const tcRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const [frame, setFrame] = useState<Frame | null>(null)
  const [safe, setSafe] = useState(false)
  const [loop, setLoop] = useState(clock.loop)
  const [muted, setMuted] = useState(false)
  const { playing, rate } = useClockPlaying()
  const seq = doc?.sequence
  const aspect = seq ? seq.width / seq.height : 16 / 9
  const box = useFitBox(wrapRef, aspect, 12)
  const boxRef = useRef(box)
  boxRef.current = box
  const revRef = useRef(doc?.rev ?? 0)
  revRef.current = doc?.rev ?? 0
  const resRef = useRef(resolution)
  resRef.current = resolution
  const duration = seq?.duration ?? 0
  const durRef = useRef(duration)
  durRef.current = duration

  // One pump per open timeline.
  const pump = useMemo(
    () =>
      timelineId && status === 'ready'
        ? new FramePump((t, side) => invoke('film:frame', timelineId, t, side), setFrame, () => {
            const s = useFilm.getState().doc?.sequence
            return { side: s ? sideFor(s.width, s.height, boxRef.current.w, boxRef.current.h, resRef.current) : 0, rev: revRef.current }
          })
        : null,
    [timelineId, status]
  )
  useEffect(() => () => pump?.dispose(), [pump])
  useEffect(() => pump?.refresh(), [pump, doc?.rev, resolution, box.w])

  useEffect(
    () =>
      clock.onTime((t) => {
        const fps = useFilm.getState().doc?.sequence.fps ?? 24
        if (tcRef.current) tcRef.current.textContent = timecode(t, Math.round(fps))
        if (barRef.current) barRef.current.style.transform = `scaleX(${durRef.current > 0 ? Math.min(1, t / durRef.current) : 0})`
      }),
    []
  )

  const seekBar = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    clock.pause()
    dragAlong(e, (x) => {
      const r = el.getBoundingClientRect()
      clock.seek(Math.round(((x - r.left) / r.width) * durRef.current * clock.fps) / clock.fps)
    })
  }, [])

  const markIn = (): void => void film.run([{ id: 'markers.markIn', params: { time: toTicks(clock.time), target: 'program' } }], { quiet: true })
  const markOut = (): void => void film.run([{ id: 'markers.markOut', params: { time: toTicks(clock.time), target: 'program' } }], { quiet: true })
  // Premiere's Export Frame: the frame at full size, as a still in the library (from this timeline).
  const exportFrame = async (): Promise<void> => {
    if (!timelineId || !seq) return
    const t = clock.time
    const bytes = await invoke('film:frame', timelineId, t, Math.max(seq.width, seq.height)).catch(() => null)
    if (!bytes?.length) return void toast.error('Couldn’t export the frame')
    const name = `${seq.name || 'Frame'} ${timecode(t, Math.round(seq.fps)).replace(/:/g, '.')}`
    await invoke('assets:saveBytes', bytes, 'image', 'png', { name, source: 'edited', width: seq.width, height: seq.height, origin: { type: 'timeline', id: timelineId }, params: { frameAt: t } })
    toast.success('Frame exported', name)
  }

  const inPct = seq?.markIn !== undefined && duration > 0 ? (seq.markIn / duration) * 100 : undefined
  const outPct = seq?.markOut !== undefined && duration > 0 ? (seq.markOut / duration) * 100 : undefined

  const sel = primaryClip(doc, selection)
  const motionFx = sel?.track.kind === 'video' ? sel.clip.effects.find((e) => e.effect === 'motion') : undefined

  return (
    <MonitorFrame
      title="Program"
      subtitle={seq?.name}
      focused
      actions={
        <>
          {seq && (
            <Badge tone="outline" className="font-mono">
              {seq.width}×{seq.height} · {Math.round(seq.fps * 1000) / 1000}
            </Badge>
          )}
          <Menu
            trigger={
              <button className="clay-ghost flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-semibold text-fg-2 hover:text-fg" aria-label="Playback resolution">
                {resolution === 1 ? 'Full' : resolution === 0.5 ? '1/2' : '1/4'}
              </button>
            }
          >
            <MenuLabel>Playback resolution</MenuLabel>
            <MenuCheck checked={resolution === 1} onChange={() => film.set({ resolution: 1 })}>
              Full
            </MenuCheck>
            <MenuCheck checked={resolution === 0.5} onChange={() => film.set({ resolution: 0.5 })}>
              1/2
            </MenuCheck>
            <MenuCheck checked={resolution === 0.25} onChange={() => film.set({ resolution: 0.25 })}>
              1/4
            </MenuCheck>
            <MenuSeparator />
            <MenuCheck checked={safe} onChange={setSafe}>
              Safe margins
            </MenuCheck>
          </Menu>
        </>
      }
      transport={
        <div className="shrink-0">
          <div className="group/bar relative h-3 cursor-pointer px-3" onPointerDown={seekBar}>
            <div className="absolute inset-x-3 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden rounded-full bg-white/[0.08] transition-[height] duration-200 group-hover/bar:h-[5px]">
              {inPct !== undefined && (
                <div className="absolute inset-y-0 bg-[color-mix(in_oklab,var(--accent)_30%,transparent)]" style={{ left: `${inPct}%`, right: `${100 - (outPct ?? 100)}%` }} />
              )}
              <div ref={barRef} className="h-full w-full origin-left bg-grad will-change-transform" style={{ transform: 'scaleX(0)' }} />
            </div>
          </div>
          <div className="flex h-11 items-center gap-1 px-3">
            <span ref={tcRef} className="w-[92px] font-mono text-[11.5px] text-accent tabular-nums [text-shadow:0_0_10px_var(--glow-soft)]" title="Playhead position">
              00:00:00:00
            </span>
            <div className="flex flex-1 items-center justify-center gap-0.5">
              <TransportButton label={tip('Add Marker', 'M')} onClick={() => void film.run([{ id: 'markers.add', params: { target: 'program', time: toTicks(clock.time) } }], { quiet: true })}>
                <Bookmark />
              </TransportButton>
              <TransportButton label={tip('Mark In', 'I')} onClick={markIn}>
                <BracketIn />
              </TransportButton>
              <TransportButton label={tip('Mark Out', 'O')} onClick={markOut}>
                <BracketOut />
              </TransportButton>
              <TransportButton label={tip('Go to In', 'Shift+I')} onClick={() => seq?.markIn !== undefined && (clock.pause(), clock.seek(seq.markIn))}>
                <ChevronsLeftRight className="rotate-180" />
              </TransportButton>
              <TransportButton label={tip('Step Back 1 Frame', '←')} onClick={() => clock.step(-1)}>
                <StepBack />
              </TransportButton>
              <TransportButton big label={tip(playing ? 'Stop' : 'Play', 'Space')} onClick={() => clock.toggle()} disabled={duration <= 0}>
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span key={playing ? 'p' : 'l'} initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={{ duration: 0.16, ease }}>
                    {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
                  </motion.span>
                </AnimatePresence>
              </TransportButton>
              <TransportButton label={tip('Step Forward 1 Frame', '→')} onClick={() => clock.step(1)}>
                <StepForward />
              </TransportButton>
              <TransportButton label={tip('Go to Out', 'Shift+O')} onClick={() => seq?.markOut !== undefined && (clock.pause(), clock.seek(seq.markOut))}>
                <ChevronsLeftRight />
              </TransportButton>
              <TransportButton label={tip('Lift', ';')} onClick={() => void film.run([{ id: 'sequence.lift' }])} disabled={inPct === undefined}>
                <ArrowUpFromLine />
              </TransportButton>
              <TransportButton label={tip('Extract', "'")} onClick={() => void film.run([{ id: 'sequence.extract' }])} disabled={inPct === undefined}>
                <ArrowDownToLine />
              </TransportButton>
              <TransportButton label="Export Frame" onClick={() => void exportFrame()}>
                <Camera />
              </TransportButton>
            </div>
            <div className="flex w-[92px] items-center justify-end gap-0.5">
              {playing && Math.abs(rate) !== 1 && <span className="mr-1 font-mono text-[10.5px] text-accent">{rate > 0 ? `${rate}×` : `◀ ${-rate}×`}</span>}
              <TransportButton
                label="Loop playback"
                active={loop}
                onClick={() => {
                  clock.loop = !clock.loop
                  setLoop(clock.loop)
                }}
              >
                <Repeat />
              </TransportButton>
              <TransportButton label={muted ? 'Unmute monitor' : 'Mute monitor'} onClick={() => setMuted((m) => !m)}>
                {muted ? <VolumeX /> : <Volume2 />}
              </TransportButton>
              <TransportButton label="Full screen" onClick={() => void wrapRef.current?.requestFullscreen?.()}>
                <Expand />
              </TransportButton>
            </div>
          </div>
          <FilmSound muted={muted} />
        </div>
      }
    >
      <div ref={wrapRef} className="relative grid min-h-0 flex-1 place-items-center bg-black/35" onDoubleClick={() => void wrapRef.current?.requestFullscreen?.()}>
        <div
          className="relative overflow-hidden bg-black shadow-[0_20px_50px_-20px_rgb(0_0_0/0.9)] ring-1 ring-white/[0.06]"
          style={{ width: box.w, height: box.h }}
          onClick={(e) => {
            if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.frame) clock.toggle()
          }}
        >
          {frame && <img data-frame="1" src={frame.url} alt="" draggable={false} className="absolute inset-0 size-full object-contain select-none" />}
          {safe && <SafeMargins />}
          {motionFx && seq && !playing && tool !== 'hand' && <MotionHandle clipId={sel!.clip.id} position={motionFx.params.position?.value} seqW={seq.width} seqH={seq.height} boxW={box.w} boxH={box.h} />}
        </div>
        <AnimatePresence>
          {status !== 'ready' && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }} className="absolute inset-0 grid place-items-center">
              {status === 'error' ? (
                <div className="flex max-w-[340px] flex-col items-center gap-2 px-4 text-center text-fg-3">
                  <MonitorPlay className="size-6" strokeWidth={1.5} />
                  <span className="text-[12.5px] text-fg-2">FilmCraft couldn’t open this timeline</span>
                  <span className="text-[11.5px]">{error}</span>
                  <button className="clay-btn mt-1 h-7 rounded-lg px-2.5 text-[12px] font-medium" onClick={() => timelineId && void film.open(timelineId)}>
                    Try again
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-3 text-fg-3">
                  <Loader size={36} />
                  <span className="text-[12px]">Opening in FilmCraft…</span>
                </div>
              )}
            </motion.div>
          )}
          {status === 'ready' && duration <= 0 && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }} className="pointer-events-none absolute inset-0 grid place-items-center">
              <div className="flex flex-col items-center gap-2 text-fg-3">
                <Clapperboard className="size-6" strokeWidth={1.5} />
                <span className="text-[12px]">Drag media onto the timeline to start cutting</span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MonitorFrame>
  )
}

function BracketIn(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M10 4H6v16h4" />
      <path d="M14 12h4" />
    </svg>
  )
}

function BracketOut(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 4h4v16h-4" />
      <path d="M6 12h4" />
    </svg>
  )
}

/** Action safe (90 %) and title safe (80 %), with centre cross. */
function SafeMargins(): React.JSX.Element {
  return (
    <div className="pointer-events-none absolute inset-0">
      <div className="absolute inset-[5%] rounded-[2px] border border-white/35" />
      <div className="absolute inset-[10%] rounded-[2px] border border-white/25" />
      <div className="absolute top-1/2 left-1/2 h-4 w-px -translate-x-1/2 -translate-y-1/2 bg-white/40" />
      <div className="absolute top-1/2 left-1/2 h-px w-4 -translate-x-1/2 -translate-y-1/2 bg-white/40" />
      <Grid3x3 className="absolute top-2 right-2 size-3 text-white/30" />
    </div>
  )
}

/**
 * The selected clip's Motion position as a handle on the picture: drag it to move the clip (one undo step for the
 * whole drag — the engine's `begin` / `merge`), the frame following as it renders.
 */
function MotionHandle({ clipId, position, seqW, seqH, boxW, boxH }: { clipId: number; position: unknown; seqW: number; seqH: number; boxW: number; boxH: number }): React.JSX.Element | null {
  const [drag, setDrag] = useState<[number, number] | null>(null)
  const pos = drag ?? (Array.isArray(position) && position.length >= 2 ? [Number(position[0]), Number(position[1])] : [seqW / 2, seqH / 2])
  const k = boxW / seqW
  const send = useRef<{ busy: boolean; next: [number, number] | null; first: boolean }>({ busy: false, next: null, first: true })
  const push = (p: [number, number]): void => {
    const s = send.current
    s.next = p
    if (s.busy) return
    const go = async (): Promise<void> => {
      while (s.next) {
        const v = s.next
        s.next = null
        s.busy = true
        await film.run([{ id: 'effects.setParam', params: { clip: clipId, effect: 'motion', param: 'position', value: [Math.round(v[0] * 10) / 10, Math.round(v[1] * 10) / 10], time: toTicks(clock.time), ...(s.first ? { begin: true } : { merge: true }) } }], { quiet: true })
        s.first = false
      }
      s.busy = false
    }
    void go()
  }
  return (
    <div
      role="slider"
      aria-label="Clip position"
      aria-valuetext={`${Math.round(pos[0])}, ${Math.round(pos[1])}`}
      className="absolute z-10 grid size-7 -translate-x-1/2 -translate-y-1/2 cursor-move touch-none place-items-center"
      style={{ left: pos[0] * k, top: pos[1] * (boxH / seqH) }}
      onPointerDown={(e) => {
        e.preventDefault()
        e.stopPropagation()
        const start: [number, number] = [pos[0], pos[1]]
        const x0 = e.clientX
        const y0 = e.clientY
        send.current.first = true
        const move = (ev: PointerEvent): void => {
          const p: [number, number] = [start[0] + (ev.clientX - x0) / k, start[1] + (ev.clientY - y0) / (boxH / seqH)]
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

/**
 * The cut's sound: Stitch's own player over the mirrored timeline (the Edit tab keeps it in step), sound only, on the
 * same clock as the engine's pictures.
 */
export function FilmSound({ muted }: { muted: boolean }): React.JSX.Element {
  const tl = useEditor((s) => s.tl)
  const assets = useAssetMap()
  const stageRef = useRef<HTMLDivElement>(null)
  const engine = useMemo(() => {
    const e = new Engine()
    e.audioOnly = true
    return e
  }, [])
  useEffect(() => {
    engine.attach(stageRef.current!)
    return () => engine.detach()
  }, [engine])
  useEffect(() => {
    if (tl) engine.setTimeline(tl, (id) => assets.get(id))
  }, [tl, assets, engine])
  useEffect(() => engine.setMonitorVolume(1, muted), [muted, engine])
  return <div ref={stageRef} aria-hidden className="pointer-events-none fixed -left-[9999px] size-px overflow-hidden opacity-0" />
}

