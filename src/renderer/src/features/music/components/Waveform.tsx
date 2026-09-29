// A song's waveform: peaks from main (`music:peaks`, cached; decoded here when main can't), the played part in
// the theme gradient, click / drag to seek and the time under the pointer. `useSongAudio` is a small private
// player for dialogs (section pickers, the song editor) that pauses whatever else is playing.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import type { ID } from '@shared/types'
import { fileUrl, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { claimPlayback, loadPeaks, placeholderPeaks } from '@/components/audio'
import { db } from '@/stores/db'

// ─── Peaks ───────────────────────────────────────────────────────────────────

const cache = new Map<string, number[]>()
const inflight = new Map<string, Promise<number[]>>()

async function assetPath(assetId: ID): Promise<string | undefined> {
  const a = db.get('assets', assetId) ?? ((await invoke('db:get', 'assets', assetId).catch(() => null)) as { path: string } | null)
  return a?.path
}

/** Peaks 0–1 for an audio asset (`points` buckets). Main computes and caches them; the renderer decodes as a fallback. */
export function loadSongPeaks(assetId: ID, points = 240): Promise<number[]> {
  const key = `${assetId}:${points}`
  const hit = cache.get(key)
  if (hit) return Promise.resolve(hit)
  const pending = inflight.get(key)
  if (pending) return pending
  const p = invoke('music:peaks', assetId, points)
    .then((peaks) => {
      if (!Array.isArray(peaks) || !peaks.length) throw new Error('no peaks')
      const top = Math.max(0.0001, ...peaks)
      // Main returns max-abs per bucket; lift quiet songs so the shape reads.
      return peaks.map((v) => Math.max(0.04, Math.min(1, Math.pow(v / top, 0.85))))
    })
    .catch(async () => {
      const path = await assetPath(assetId)
      if (!path) throw new Error('The audio file is missing')
      return loadPeaks(fileUrl(path), points)
    })
    .then((peaks) => {
      cache.set(key, peaks)
      return peaks
    })
    .finally(() => inflight.delete(key))
  inflight.set(key, p)
  return p
}

export function useSongPeaks(assetId: ID | undefined, points = 240): number[] | null {
  const [peaks, setPeaks] = useState<number[] | null>(() => (assetId ? (cache.get(`${assetId}:${points}`) ?? null) : null))
  useEffect(() => {
    if (!assetId) return setPeaks(null)
    let alive = true
    setPeaks(cache.get(`${assetId}:${points}`) ?? null)
    loadSongPeaks(assetId, points)
      .then((p) => alive && setPeaks(p))
      .catch(() => alive && setPeaks(null))
    return () => {
      alive = false
    }
  }, [assetId, points])
  return peaks
}

/** Where the music really ends (renders often close on a few seconds of silence): the default Extend point. */
export async function audibleEnd(assetId: ID, seconds: number): Promise<number> {
  if (!seconds) return 0
  const points = 400
  const peaks = await loadSongPeaks(assetId, points).catch(() => null)
  if (!peaks) return seconds
  let last = peaks.length - 1
  while (last > 0 && peaks[last] < 0.08) last--
  return Math.min(seconds, Math.round((((last + 1) / points) * seconds) * 10) / 10)
}

// ─── A private player ────────────────────────────────────────────────────────

export interface SongAudio {
  playing: boolean
  time: number
  duration: number
  /** Play from `from` (default: where it is), stopping at `until` (seconds). */
  play(from?: number, until?: number): void
  pause(): void
  toggle(): void
  seek(t: number): void
  /** The element (playbackRate / preservesPitch previews). */
  el: HTMLAudioElement | null
}

/** Play an audio asset inside a dialog. Pauses the app's other audio when it starts; stops on unmount. */
export function useSongAudio(assetId: ID | undefined, knownDuration?: number): SongAudio {
  const el = useRef<HTMLAudioElement | null>(null)
  const until = useRef<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(knownDuration ?? 0)
  useEffect(() => {
    if (!assetId) return
    let alive = true
    const a = new Audio()
    a.preload = 'metadata'
    el.current = a
    let raf = 0
    const tick = (): void => {
      setTime(a.currentTime)
      if (until.current !== null && a.currentTime >= until.current) {
        a.pause()
        until.current = null
      }
      if (!a.paused) raf = requestAnimationFrame(tick)
    }
    a.onplay = () => {
      setPlaying(true)
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(tick)
    }
    a.onpause = () => {
      setPlaying(false)
      setTime(a.currentTime)
    }
    a.onended = () => setPlaying(false)
    a.onloadedmetadata = () => Number.isFinite(a.duration) && setDuration(a.duration)
    void assetPath(assetId).then((p) => {
      if (alive && p) a.src = fileUrl(p)
    })
    return () => {
      alive = false
      cancelAnimationFrame(raf)
      a.pause()
      a.src = ''
      el.current = null
      setPlaying(false)
    }
  }, [assetId])
  useEffect(() => {
    if (knownDuration) setDuration((d) => d || knownDuration)
  }, [knownDuration])

  const seek = useCallback((t: number) => {
    const a = el.current
    if (!a) return
    a.currentTime = Math.max(0, t)
    setTime(a.currentTime)
  }, [])
  const play = useCallback((from?: number, stop?: number) => {
    const a = el.current
    if (!a) return
    if (from !== undefined) a.currentTime = Math.max(0, from)
    until.current = stop ?? null
    claimPlayback(a)
    void a.play().catch(() => {})
  }, [])
  const pause = useCallback(() => el.current?.pause(), [])
  const toggle = useCallback(() => {
    const a = el.current
    if (!a) return
    if (a.paused) play()
    else a.pause()
  }, [play])
  return { playing, time, duration, play, pause, toggle, seek, el: el.current }
}

// ─── Time ────────────────────────────────────────────────────────────────────

/** 83.4 → "1:23.4" (tenths only when asked). */
export function fmtTime(t: number, tenths = false): string {
  const v = Math.max(0, t)
  const m = Math.floor(v / 60)
  const s = v - m * 60
  return tenths ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.floor(s)).padStart(2, '0')}`
}

/** "1:23.4" / "83.4" / "1:23" → seconds (NaN when unreadable). */
export function parseTime(text: string): number {
  const t = text.trim()
  if (!t) return NaN
  const parts = t.split(':').map((p) => Number(p))
  if (parts.some((n) => !Number.isFinite(n))) return NaN
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

export const snap = (t: number): number => Math.round(t * 10) / 10

// ─── Waveform ────────────────────────────────────────────────────────────────

export interface WaveformProps {
  assetId?: ID
  /** Peaks to draw instead of loading them. */
  peaks?: number[]
  /** Seconds the width stands for. */
  duration: number
  /** Played position (seconds): the part before it is drawn in the accent gradient. */
  time?: number
  onSeek?: (t: number) => void
  height?: number
  points?: number
  className?: string
  /** Ranges (seconds) drawn faded — outside a selection, after a cut point. */
  dim?: [number, number][]
  /** Overlays laid over the waveform box (selections, markers). */
  children?: ReactNode
  /** Show the time under the pointer. */
  hoverTime?: boolean
  /** Pointer handling is done by an overlay (SectionPicker): only draw. */
  passive?: boolean
}

export function Waveform({ assetId, peaks: given, duration, time, onSeek, height = 72, points = 240, className, dim, children, hoverTime = true, passive }: WaveformProps): React.JSX.Element {
  const loaded = useSongPeaks(given ? undefined : assetId, points)
  const peaks = useMemo(() => given ?? loaded ?? placeholderPeaks(assetId ?? 'wave', points), [given, loaded, assetId, points])
  const ready = !!(given ?? loaded)
  const n = peaks.length
  const gid = useId().replace(/:/g, '')
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const dragging = useRef(false)
  const at = (clientX: number): number => {
    const r = box.current?.getBoundingClientRect()
    if (!r || !duration) return 0
    return Math.max(0, Math.min(duration, ((clientX - r.left) / r.width) * duration))
  }
  const played = duration && time !== undefined ? Math.max(0, Math.min(1, time / duration)) : 0
  return (
    <div
      ref={box}
      className={cn('relative w-full touch-none select-none', onSeek && !passive && 'cursor-pointer', className)}
      style={{ height }}
      onPointerDown={(e) => {
        if (passive || !onSeek || e.button !== 0) return
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        onSeek(at(e.clientX))
      }}
      onPointerMove={(e) => {
        if (hoverTime) setHover(at(e.clientX))
        if (dragging.current && onSeek) onSeek(at(e.clientX))
      }}
      onPointerUp={() => (dragging.current = false)}
      onPointerCancel={() => (dragging.current = false)}
      onPointerLeave={() => setHover(null)}
    >
      <svg viewBox={`0 0 ${n} 100`} preserveAspectRatio="none" className={cn('absolute inset-0 size-full transition-opacity duration-500', ready ? 'opacity-100' : 'opacity-40')}>
        <defs>
          <linearGradient id={`wg-${gid}`} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--accent-2)" />
            <stop offset="100%" stopColor="var(--accent)" />
          </linearGradient>
          <clipPath id={`wc-${gid}`}>
            <rect x="0" y="0" width={played * n} height="100" />
          </clipPath>
        </defs>
        <g fill="rgb(255 255 255 / 0.24)">
          {peaks.map((p, i) => (
            <rect key={i} x={i + 0.18} width={0.64} y={50 - p * 46} height={Math.max(1.2, p * 92)} />
          ))}
        </g>
        {played > 0 && (
          <g fill={`url(#wg-${gid})`} clipPath={`url(#wc-${gid})`}>
            {peaks.map((p, i) => (
              <rect key={i} x={i + 0.18} width={0.64} y={50 - p * 46} height={Math.max(1.2, p * 92)} />
            ))}
          </g>
        )}
      </svg>
      {duration > 0 &&
        dim?.map(([a, b], i) => (
          <div
            key={i}
            className="pointer-events-none absolute inset-y-0 bg-[color-mix(in_oklab,var(--panel-solid)_62%,transparent)]"
            style={{ left: `${(Math.max(0, a) / duration) * 100}%`, width: `${((Math.min(duration, b) - Math.max(0, a)) / duration) * 100}%` }}
          />
        ))}
      {time !== undefined && duration > 0 && played > 0 && played < 1 && (
        <div className="pointer-events-none absolute inset-y-0 w-px bg-white/80 shadow-[0_0_8px_rgb(255_255_255/0.6)]" style={{ left: `${played * 100}%` }} />
      )}
      {children}
      <AnimatePresence>
        {hoverTime && hover !== null && duration > 0 && (
          <motion.div
            key="hover"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15, ease }}
            className="pointer-events-none absolute inset-y-0 z-10"
            style={{ left: `${(hover / duration) * 100}%` }}
          >
            <div className="absolute inset-y-0 w-px bg-white/35" />
            <div className="absolute top-0.5 -translate-x-1/2 rounded-md border border-line-strong bg-[color-mix(in_oklab,var(--panel-solid)_92%,transparent)] px-1.5 py-px font-mono text-[10px] text-fg tabular-nums shadow-lg">
              {fmtTime(hover, true)}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
