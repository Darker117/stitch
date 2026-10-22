// The Source monitor, as in Premiere: a library clip (double-click it in the Project or Library) with its own
// playhead, Mark In / Mark Out, and Insert (,) / Overwrite (.) at the timeline's playhead — the marked range only.
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Film, Pause, Play, StepBack, StepForward } from 'lucide-react'
import { fileUrl } from '@/lib/api'
import { ease } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { EmptyState } from '@/components/ui/misc'
import { clock } from '../clock'
import { TransportButton, dragAlong, tip } from '../Monitors'
import { usePeaks } from '../media-cache'
import { timecode } from '../model'
import { usePreviewPath } from '../proxy'
import { film, useFilm } from './store'

/** Insert / Overwrite from the Source monitor (also the , and . keys). */
export function placeFromSource(insert: boolean): void {
  const src = useFilm.getState().source
  if (!src) return
  void film.run([{ id: 'timeline.placeAssets', params: { assets: [src.assetId], seconds: clock.time, insert, range: { in: src.in, out: src.out } } }])
}

export function SourceMonitor(): React.JSX.Element {
  const src = useFilm((s) => s.source)
  const asset = useDoc('assets', src?.assetId)
  const preview = usePreviewPath(asset ?? undefined)
  const videoRef = useRef<HTMLVideoElement>(null)
  const [t, setT] = useState(0)
  const [playing, setPlaying] = useState(false)
  const dur = asset?.duration ?? 0
  const peaks = usePeaks(asset ?? undefined, asset?.kind === 'audio')
  const fps = Math.round(useFilm.getState().doc?.sequence.fps ?? 24)
  useEffect(() => {
    setT(src?.in ?? 0)
    setPlaying(false)
  }, [src?.assetId])
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const tick = (): void => setT(v.currentTime)
    v.addEventListener('timeupdate', tick)
    v.addEventListener('play', () => setPlaying(true))
    v.addEventListener('pause', () => setPlaying(false))
    return () => v.removeEventListener('timeupdate', tick)
  }, [asset?.id])
  if (!src || !asset)
    return (
      <div className="grid flex-1 place-items-center p-4">
        <EmptyState icon={<Film />} title="Source monitor" body="Double-click a clip in the Project or Library to mark a range and insert it at the playhead." />
      </div>
    )
  const seek = (x: number): void => {
    const v = videoRef.current
    setT(x)
    if (v) v.currentTime = x
  }
  const mark = (which: 'in' | 'out'): void => useFilm.setState((s) => (s.source ? { source: { ...s.source, [which]: t } } : {}))
  const inPct = src.in !== undefined && dur ? (src.in / dur) * 100 : 0
  const outPct = src.out !== undefined && dur ? (src.out / dur) * 100 : 100
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative grid min-h-0 flex-1 place-items-center bg-black/35">
        {asset.kind === 'video' && <video ref={videoRef} src={fileUrl(preview)} className="max-h-full max-w-full" playsInline preload="auto" onClick={() => (videoRef.current?.paused ? void videoRef.current.play() : videoRef.current?.pause())} />}
        {asset.kind === 'image' && <img src={fileUrl(asset.path)} alt="" className="max-h-full max-w-full object-contain" />}
        {asset.kind === 'audio' && peaks && (
          <svg className="h-2/3 w-[92%]" viewBox={`0 0 ${peaks.data.length} 1`} preserveAspectRatio="none">
            <path d={peaks.path} fill="color-mix(in oklab, var(--accent) 80%, white)" />
          </svg>
        )}
        {asset.kind === 'audio' && <audio ref={videoRef as unknown as React.RefObject<HTMLAudioElement>} src={fileUrl(asset.path)} preload="auto" />}
      </div>
      <div className="shrink-0">
        <div
          className="group/bar relative h-3 cursor-pointer px-3"
          onPointerDown={(e) => {
            const el = e.currentTarget
            dragAlong(e, (x) => {
              const r = el.getBoundingClientRect()
              seek(Math.min(dur, Math.max(0, ((x - r.left - 12) / (r.width - 24)) * dur)))
            })
          }}
        >
          <div className="absolute inset-x-3 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden rounded-full bg-white/[0.08] group-hover/bar:h-[5px]">
            <div className="absolute inset-y-0 bg-[color-mix(in_oklab,var(--accent)_30%,transparent)]" style={{ left: `${inPct}%`, right: `${100 - outPct}%` }} />
            <div className="h-full origin-left bg-grad" style={{ width: `${dur ? (t / dur) * 100 : 0}%` }} />
          </div>
        </div>
        <div className="flex h-11 items-center gap-1 px-3">
          <span className="w-[88px] font-mono text-[11.5px] text-accent tabular-nums">{timecode(t, fps)}</span>
          <div className="flex flex-1 items-center justify-center gap-0.5">
            <TransportButton label={tip('Mark In', 'I')} onClick={() => mark('in')}>
              <span className="text-[13px] font-bold">{'{'}</span>
            </TransportButton>
            <TransportButton label={tip('Mark Out', 'O')} onClick={() => mark('out')}>
              <span className="text-[13px] font-bold">{'}'}</span>
            </TransportButton>
            <TransportButton label="Step back" onClick={() => seek(Math.max(0, t - 1 / fps))}>
              <StepBack />
            </TransportButton>
            <TransportButton big label={playing ? 'Stop' : 'Play'} onClick={() => (videoRef.current?.paused ? void videoRef.current.play() : videoRef.current?.pause())} disabled={asset.kind === 'image'}>
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.span key={playing ? 'p' : 'l'} initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} transition={{ duration: 0.16, ease }}>
                  {playing ? <Pause className="size-3.5 fill-current" /> : <Play className="ml-0.5 size-3.5 fill-current" />}
                </motion.span>
              </AnimatePresence>
            </TransportButton>
            <TransportButton label="Step forward" onClick={() => seek(Math.min(dur, t + 1 / fps))}>
              <StepForward />
            </TransportButton>
            <TransportButton label={tip('Insert', ',')} onClick={() => placeFromSource(true)}>
              <InsertGlyph />
            </TransportButton>
            <TransportButton label={tip('Overwrite', '.')} onClick={() => placeFromSource(false)}>
              <OverwriteGlyph />
            </TransportButton>
          </div>
          <span className="w-[88px] truncate text-right text-[11px] text-fg-3" title={asset.name}>
            {asset.name}
          </span>
        </div>
      </div>
    </div>
  )
}

function InsertGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 16h7M14 16h7M12 4v9M9 10l3 3 3-3" />
    </svg>
  )
}

function OverwriteGlyph(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 16h18M12 4v9M9 10l3 3 3-3" />
    </svg>
  )
}
