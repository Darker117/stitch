// Audio clip editor: the clip's waveform with draggable fade-in / fade-out handles (their curves drawn) and a
// gain line, reverse, and warp — the source tempo (from the song when Stitch knows it, or detected) sets a
// rate that fits the project tempo; "Keep pitch" renders a time-stretched copy (music:edit speed keepPitch)
// that the engine plays instead (`warp.stretchedAssetId`).
import { useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'motion/react'
import { Activity, FlipHorizontal2, Gauge, Music2, RefreshCw, Wand2 } from 'lucide-react'
import type { DawClip, DawTrack, Song } from '@shared/music'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { springSoft } from '@/lib/motion'
import { useCollection, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Switch } from '@/components/ui/controls'
import { Spinner } from '@/components/ui/misc'
import { Tooltip } from '@/components/ui/overlay'
import { dawEngine } from '../engine'
import { useDaw } from '../store'
import { alpha, colors, FxCanvas } from '../fx/ui'
import { lighten } from '../clip'
import { detectBpm } from './midi'

const dbOf = (g: number): number => (g <= 0.0001 ? -60 : 20 * Math.log10(g))
const gainOf = (db: number): number => Math.pow(10, db / 20)
const GAIN_MIN = -24
const GAIN_MAX = 12

/** Source seconds per timeline second (the engine's rule). */
function rateOf(clip: DawClip, bpm: number): number {
  const w = clip.warp
  if (!w?.on) return 1
  if (w.rate && w.rate > 0) return w.rate
  if (w.sourceBpm && w.sourceBpm > 0) return bpm / w.sourceBpm
  return 1
}

/** A song's tempo for an audio asset: the song itself, a song it's a stem of, or its sound settings. */
function songBpm(assetId: string | undefined, songs: Song[]): number | undefined {
  if (!assetId) return undefined
  const song = songs.find((s) => s.assetId === assetId) ?? songs.find((s) => s.stems?.some((st) => st.assetId === assetId))
  if (!song) return undefined
  const pick = (s: Song | undefined): number | undefined => {
    const v = Number(s?.bpm ?? s?.params?.bpm ?? s?.sound?.bpm ?? s?.input?.bpm)
    return Number.isFinite(v) && v > 20 ? v : undefined
  }
  return pick(song) ?? pick(song.parentIds?.[0] ? songs.find((s) => s.id === song.parentIds![0]) : undefined)
}

function Row({ icon, label, children, hint }: { icon: React.ReactNode; label: string; children: React.ReactNode; hint?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="text-fg-3 [&>svg]:size-3.5">{icon}</span>
        <span className="text-[12px] font-medium text-fg-2">{label}</span>
        <div className="ml-auto flex items-center gap-1.5">{children}</div>
      </div>
      {hint && <div className="pl-5.5 text-[10.5px] leading-snug text-fg-3">{hint}</div>}
    </div>
  )
}

export function AudioClipEditor({ track, clip }: { track: DawTrack; clip: DawClip }): React.JSX.Element {
  const bpm = useDaw((s) => s.project?.bpm ?? 120)
  const songs = useCollection('songs')
  const asset = useDoc('assets', clip.assetId)
  const [src, setSrc] = useState<{ duration: number; peaks: Float32Array } | null>(null)
  const [busy, setBusy] = useState<'detect' | 'render' | null>(null)
  const [bpmText, setBpmText] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const drag = useRef<null | { kind: 'in' | 'out' | 'gain'; x0: number; y0: number; v0: number }>(null)
  const rate = rateOf(clip, bpm)
  const known = useMemo(() => songBpm(clip.assetId, songs), [clip.assetId, songs])
  const warp = clip.warp
  const color = clip.color ?? track.color

  useEffect(() => {
    setSrc(null)
    if (!clip.assetId) return
    let live = true
    const e = dawEngine()
    Promise.all([e.buffer(clip.assetId), e.peaks(clip.assetId, 2400)])
      .then(([buf, peaks]) => live && setSrc({ duration: buf.duration, peaks }))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [clip.assetId])
  useEffect(() => setBpmText(warp?.sourceBpm ? String(warp.sourceBpm) : ''), [warp?.sourceBpm, clip.id])

  const update = (patch: Partial<DawClip>, label = `clip:${clip.id}`): void => useDaw.getState().updateClip(clip.id, patch, label)

  /** Change warp: keeps the same source material, so the timeline length follows the new rate. */
  const setWarp = (next: { on: boolean; sourceBpm?: number; keepPitch?: boolean }): void => {
    const rNew = next.on && next.sourceBpm ? bpm / next.sourceBpm : 1
    const span = clip.duration * rate
    const duration = Math.max(0.05, span / rNew)
    const keepPitch = next.keepPitch ?? warp?.keepPitch ?? false
    const sameRender = !!warp?.stretchedAssetId && Math.abs((warp.rate ?? 0) - rNew) < 1e-4
    const w: DawClip['warp'] = { on: next.on, sourceBpm: next.sourceBpm, rate: next.on ? rNew : undefined, keepPitch, stretchedAssetId: sameRender ? warp?.stretchedAssetId : undefined }
    update({ warp: w, duration, fadeIn: Math.min(clip.fadeIn ?? 0, duration), fadeOut: Math.min(clip.fadeOut ?? 0, duration) }, 'Warp')
    if (w.on && keepPitch && Math.abs(rNew - 1) > 1e-4 && !w.stretchedAssetId) void render(rNew)
  }

  const render = async (r: number): Promise<void> => {
    if (!clip.assetId) return
    if (r < 0.5 || r > 2) {
      toast.error('Too far to stretch', 'Keep pitch works from half to double speed. Pick a closer tempo, or turn Keep pitch off.')
      return
    }
    setBusy('render')
    try {
      const a = await invoke('music:edit', { op: 'speed', assetId: clip.assetId, rate: r, keepPitch: true }, { name: `${clip.name ?? asset?.name ?? 'Clip'} · ${Math.round(bpm)} BPM` })
      const cur = useDaw.getState().project?.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id)
      if (cur?.warp?.on && Math.abs((cur.warp.rate ?? 0) - r) < 1e-4) useDaw.getState().updateClip(clip.id, { warp: { ...cur.warp, stretchedAssetId: a.id } }, 'Warp render')
    } catch (err) {
      toast.error('Couldn’t stretch the audio', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const detect = async (): Promise<void> => {
    if (!clip.assetId) return
    setBusy('detect')
    try {
      const buf = await dawEngine().buffer(clip.assetId)
      const found = detectBpm(buf)
      if (!found) toast.info('No steady beat found', 'Type the tempo instead.')
      else setWarp({ on: true, sourceBpm: found })
    } catch (err) {
      toast.error('Couldn’t read the audio', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const gainDb = dbOf(clip.gain ?? 1)
  const fi = clip.fadeIn ?? 0
  const fo = clip.fadeOut ?? 0
  const stale = warp?.on && warp.sourceBpm && Math.abs((warp.rate ?? 0) - bpm / warp.sourceBpm) > 1e-3

  const draw = (g: CanvasRenderingContext2D, w: number, h: number): void => {
    const c = colors()
    g.fillStyle = alpha(color, 0.08)
    g.fillRect(0, 0, w, h)
    const mid = h / 2
    const gain = clip.gain ?? 1
    if (src?.peaks.length) {
      const n = src.peaks.length
      const a = clip.offset / src.duration
      const b = (clip.offset + clip.duration * rate) / src.duration
      const cols = Math.max(2, Math.floor(w))
      const top: number[] = []
      for (let i = 0; i < cols; i++) {
        let u = i / cols
        if (clip.reverse) u = 1 - u
        const f0 = a + (b - a) * u
        const f1 = a + (b - a) * (u + 1 / cols)
        let m = 0
        for (let k = Math.floor(Math.min(f0, f1) * n); k <= Math.floor(Math.max(f0, f1) * n) && k < n; k++) if (k >= 0) m = Math.max(m, src.peaks[k])
        // Fades and gain shape what you'd hear.
        const t = (i / cols) * clip.duration
        const env = (fi > 0 ? Math.min(1, t / fi) : 1) * (fo > 0 ? Math.min(1, (clip.duration - t) / fo) : 1)
        top.push(Math.min(1, m * gain * env) * (h / 2 - 6))
      }
      // A filled, mirrored envelope (cleaner than bars at this size).
      g.beginPath()
      g.moveTo(0, mid)
      top.forEach((v, i) => g.lineTo((i / (cols - 1)) * w, mid - v))
      for (let i = cols - 1; i >= 0; i--) g.lineTo((i / (cols - 1)) * w, mid + top[i])
      g.closePath()
      // The clips' look: a glass fill brighter towards the peaks, outlined in a light tint of the colour.
      const fill = g.createLinearGradient(0, 0, 0, h)
      fill.addColorStop(0, alpha(color, 0.8))
      fill.addColorStop(0.5, alpha(color, 0.28))
      fill.addColorStop(1, alpha(color, 0.8))
      g.fillStyle = fill
      g.fill()
      g.strokeStyle = lighten(color, 0.4)
      g.lineWidth = 1
      g.stroke()
      g.strokeStyle = 'rgba(0,0,0,0.25)'
      g.beginPath()
      g.moveTo(0, mid)
      g.lineTo(w, mid)
      g.stroke()
    } else {
      g.font = '600 11px Inter Variable, system-ui'
      g.fillStyle = c.fg3
      g.textAlign = 'center'
      g.fillText(clip.assetId ? 'Loading the waveform…' : 'No audio', w / 2, mid + 4)
    }
    // Fade curves and the shaded parts they cut.
    const fx = (fi / clip.duration) * w
    const fox = w - (fo / clip.duration) * w
    g.fillStyle = 'rgba(0,0,0,0.35)'
    if (fi > 0) {
      g.beginPath()
      g.moveTo(0, 0)
      g.lineTo(fx, 0)
      g.lineTo(0, h)
      g.closePath()
      g.fill()
    }
    if (fo > 0) {
      g.beginPath()
      g.moveTo(w, 0)
      g.lineTo(fox, 0)
      g.lineTo(w, h)
      g.closePath()
      g.fill()
    }
    g.strokeStyle = c.fg
    g.lineWidth = 1.5
    if (fi > 0) {
      g.beginPath()
      g.moveTo(0, h)
      g.lineTo(fx, 0)
      g.stroke()
    }
    if (fo > 0) {
      g.beginPath()
      g.moveTo(fox, 0)
      g.lineTo(w, h)
      g.stroke()
    }
    // Gain line.
    const gy = h - ((gainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN)) * h
    g.strokeStyle = alpha(c.accent, 0.9)
    g.setLineDash([5, 4])
    g.beginPath()
    g.moveTo(0, gy)
    g.lineTo(w, gy)
    g.stroke()
    g.setLineDash([])
  }

  const onDown = (e: React.PointerEvent): void => {
    const r = box.current!.getBoundingClientRect()
    const x = e.clientX - r.left
    const y = e.clientY - r.top
    const w = r.width
    const h = r.height
    const fx = (fi / clip.duration) * w
    const fox = w - (fo / clip.duration) * w
    const gy = h - ((gainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN)) * h
    let kind: 'in' | 'out' | 'gain' | null = null
    if (y < 22 && Math.abs(x - fx) < 12) kind = 'in'
    else if (y < 22 && Math.abs(x - fox) < 12) kind = 'out'
    else if (Math.abs(y - gy) < 8) kind = 'gain'
    if (!kind) {
      // Click: move the playhead there.
      useDaw.getState().seek(clip.start + (x / w) * clip.duration)
      return
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    drag.current = { kind, x0: x, y0: y, v0: kind === 'in' ? fi : kind === 'out' ? fo : gainDb }
  }
  const onMove = (e: React.PointerEvent): void => {
    const d = drag.current
    if (!d) return
    const r = box.current!.getBoundingClientRect()
    const x = e.clientX - r.left
    const y = e.clientY - r.top
    const secs = ((x - d.x0) / r.width) * clip.duration
    if (d.kind === 'in') update({ fadeIn: Math.max(0, Math.min(clip.duration - fo, d.v0 + secs)) }, `fade:${clip.id}`)
    else if (d.kind === 'out') update({ fadeOut: Math.max(0, Math.min(clip.duration - fi, d.v0 - secs)) }, `fade:${clip.id}`)
    else {
      const db = Math.max(GAIN_MIN, Math.min(GAIN_MAX, d.v0 - ((y - d.y0) / r.height) * (GAIN_MAX - GAIN_MIN)))
      update({ gain: Math.abs(db) < 0.25 ? 1 : gainOf(db) }, `gain:${clip.id}`)
    }
  }

  return (
    <div className="flex h-full min-h-0 gap-3 p-3 max-md:flex-col max-md:overflow-y-auto max-md:p-2">
      <div className="flex min-h-[120px] min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center gap-2 text-[11.5px]">
          <span className="size-2 rounded-full" style={{ background: color }} />
          <span className="max-w-[260px] truncate font-semibold text-fg">{clip.name ?? asset?.name ?? 'Audio clip'}</span>
          <span className="text-fg-3 tabular-nums">
            {clip.duration.toFixed(2)} s{rate !== 1 ? ` · ×${rate.toFixed(3)}` : ''}
          </span>
          <span className="ml-auto flex items-center gap-2 text-[10.5px] text-fg-3">
            <span>Drag the top corners to fade · the dashed line for gain</span>
          </span>
        </div>
        <div ref={box} className="relative min-h-0 flex-1 cursor-pointer touch-none overflow-hidden rounded-xl border border-line" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={() => (drag.current = null)} onPointerCancel={() => (drag.current = null)}>
          <FxCanvas className="absolute inset-0" draw={draw} deps={[src, clip.offset, clip.duration, clip.gain, fi, fo, clip.reverse, rate, color]} />
          <Handle x={`${(fi / clip.duration) * 100}%`} label={fi > 0 ? `${fi.toFixed(2)} s` : 'Fade in'} side="left" />
          <Handle x={`${100 - (fo / clip.duration) * 100}%`} label={fo > 0 ? `${fo.toFixed(2)} s` : 'Fade out'} side="right" />
          <div className="pointer-events-none absolute right-2 rounded-md bg-black/50 px-1.5 py-0.5 font-mono text-[10px] text-fg-2" style={{ top: `calc(${(1 - (gainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN)) * 100}% - 20px)` }}>
            {gainDb >= 0 ? '+' : ''}
            {gainDb.toFixed(1)} dB
          </div>
        </div>
      </div>

      <div className="flex w-[268px] shrink-0 flex-col gap-3 overflow-y-auto rounded-xl border border-line bg-white/[0.025] p-3 max-md:w-full">
        <Row icon={<Activity />} label="Warp" hint={warp?.on ? `Plays ${rate > 1 ? 'faster' : rate < 1 ? 'slower' : 'as is'} to fit ${Math.round(bpm)} BPM` : 'Fit the clip to the project tempo.'}>
          <Switch size="sm" checked={!!warp?.on} onChange={(on) => setWarp({ on, sourceBpm: warp?.sourceBpm ?? known })} />
        </Row>
        <motion.div layout transition={springSoft} className={cn('flex flex-col gap-2.5 transition-opacity', !warp?.on && 'pointer-events-none opacity-45')}>
          <Row icon={<Gauge />} label="Source tempo">
            <input
              value={bpmText}
              inputMode="decimal"
              placeholder="BPM"
              onChange={(e) => setBpmText(e.target.value)}
              onBlur={() => {
                const v = Number(bpmText)
                if (Number.isFinite(v) && v >= 20 && v <= 400 && v !== warp?.sourceBpm) setWarp({ on: true, sourceBpm: v })
              }}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              className="h-7 w-[70px] rounded-lg border border-line bg-white/[0.04] px-2 text-right font-mono text-[12px] outline-none focus:border-[color-mix(in_oklab,var(--accent)_55%,transparent)]"
            />
            <Tooltip content="Detect the tempo from the audio">
              <button onClick={() => void detect()} className="grid size-7 place-items-center rounded-lg border border-line text-fg-2 hover:border-line-strong hover:text-fg" aria-label="Detect tempo">
                {busy === 'detect' ? <Spinner className="size-3.5" /> : <Wand2 className="size-3.5" />}
              </button>
            </Tooltip>
          </Row>
          {known && known !== warp?.sourceBpm && (
            <button onClick={() => setWarp({ on: true, sourceBpm: known })} className="flex items-center gap-1.5 self-start rounded-md bg-white/[0.05] px-2 py-1 text-[11px] text-fg-2 hover:text-fg">
              <Music2 className="size-3" /> Use the song’s {known} BPM
            </button>
          )}
          {stale && (
            <button onClick={() => setWarp({ on: true, sourceBpm: warp!.sourceBpm })} className="flex items-center gap-1.5 self-start rounded-md border border-[color-mix(in_oklab,var(--warning)_45%,transparent)] px-2 py-1 text-[11px] text-warning">
              <RefreshCw className="size-3" /> The tempo changed — fit again
            </button>
          )}
          <Row
            icon={<Music2 />}
            label="Keep pitch"
            hint={
              warp?.keepPitch
                ? busy === 'render'
                  ? 'Rendering a time-stretched copy…'
                  : warp.stretchedAssetId
                    ? 'Plays a time-stretched copy at the original pitch.'
                    : 'Needs a render at this tempo.'
                : 'Off: the pitch moves with the speed, like a record.'
            }
          >
            {busy === 'render' && <Spinner className="size-3.5 text-accent" />}
            {warp?.keepPitch && !warp.stretchedAssetId && busy !== 'render' && Math.abs(rate - 1) > 1e-4 && (
              <button onClick={() => void render(rate)} className="rounded-md border border-line px-1.5 py-0.5 text-[10.5px] font-semibold text-fg-2 hover:text-fg">
                Render
              </button>
            )}
            <Switch size="sm" checked={!!warp?.keepPitch} onChange={(keepPitch) => setWarp({ on: true, sourceBpm: warp?.sourceBpm ?? known, keepPitch })} />
          </Row>
        </motion.div>
        <div className="h-px bg-line" />
        <Row icon={<FlipHorizontal2 />} label="Reverse">
          <Switch size="sm" checked={!!clip.reverse} onChange={(reverse) => update({ reverse }, 'Reverse')} />
        </Row>
        <Row icon={<Activity />} label="Gain">
          <span className="font-mono text-[11px] text-fg-2 tabular-nums">
            {gainDb >= 0 ? '+' : ''}
            {gainDb.toFixed(1)} dB
          </span>
        </Row>
        <input
          type="range"
          min={GAIN_MIN}
          max={GAIN_MAX}
          step={0.1}
          value={gainDb}
          onChange={(e) => update({ gain: gainOf(Number(e.target.value)) }, `gain:${clip.id}`)}
          onDoubleClick={() => update({ gain: 1 }, 'Reset gain')}
          className="w-full accent-[var(--accent)]"
        />
        <div className="grid grid-cols-2 gap-2">
          {(['fadeIn', 'fadeOut'] as const).map((k) => (
            <label key={k} className="flex flex-col gap-1 text-[10.5px] text-fg-3">
              {k === 'fadeIn' ? 'Fade in (s)' : 'Fade out (s)'}
              <input
                type="number"
                min={0}
                step={0.05}
                value={Number((clip[k] ?? 0).toFixed(2))}
                onChange={(e) => update({ [k]: Math.max(0, Math.min(clip.duration, Number(e.target.value) || 0)) }, `fade:${clip.id}`)}
                className="h-7 rounded-lg border border-line bg-white/[0.04] px-2 font-mono text-[12px] text-fg outline-none focus:border-[color-mix(in_oklab,var(--accent)_55%,transparent)]"
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}

function Handle({ x, label, side }: { x: string; label: string; side: 'left' | 'right' }): React.JSX.Element {
  return (
    <div className="pointer-events-none absolute top-0" style={{ left: x }}>
      <div className="size-3.5 -translate-x-1/2 translate-y-1 rotate-45 rounded-[3px] border border-white/80 bg-[var(--accent)] shadow-[0_0_10px_-2px_var(--accent)]" />
      <div className={cn('absolute top-5 rounded-md bg-black/55 px-1.5 py-0.5 text-[9.5px] whitespace-nowrap text-fg-2', side === 'left' ? 'left-1' : 'right-1')}>{label}</div>
    </div>
  )
}

