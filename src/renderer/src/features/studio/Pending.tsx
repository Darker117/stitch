// Extensions on their way: a placeholder where each will land on its track (the start frame, live
// preview and progress, then retry / dismiss if it fails), a hatch over the tail it replaces when it
// continues from an earlier frame, and the watcher that puts finished ones on the timeline.
import { memo, useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, RotateCcw, Sparkles, X } from 'lucide-react'
import type { Asset, ID, TimelineClip, TimelinePending } from '@shared/types'
import { errorText, fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { db, useCollection } from '@/stores/db'
import { isActive, useGen } from '@/stores/gen'
import { deviceKey } from '@/lib/platform'
import { toast, useToasts } from '@/stores/toast'
import { dismissExtend, dropTemp, landExtension, landedAsset, pendingSpan, retryExtend } from './extend'
import { editor, useEditor } from './store'

// ─── Landing ─────────────────────────────────────────────────────────────────

const landing = new Set<ID>()

function land(p: TimelinePending, asset: Asset): void {
  const tl = editor.get().tl
  if (!tl || !tl.pending?.some((x) => x.id === p.id)) {
    landing.delete(p.id)
    return
  }
  // Mid-drag: wait for the gesture to finish so it isn't folded into it.
  if (editor.gestureBase) {
    setTimeout(() => land(p, asset), 300)
    return
  }
  const src = tl.clips.find((c) => c.id === p.afterClipId)
  const srcName = src ? db.get('assets', src.assetId)?.name : undefined
  let clipId = ''
  editor.commit((cur) => {
    const r = landExtension(cur, p, asset)
    clipId = r.clipId
    return r.tl
  })
  dropTemp(p.temp)
  useToasts.getState().push({
    title: 'Extension placed',
    body: srcName ? `Right after “${srcName}”` : undefined,
    tone: 'success',
    ms: 7000,
    action: { label: 'Extend again', run: () => editor.openExtend({ assetId: asset.id, clipId }) }
  })
}

/** How long another device leaves a finished extension to the one that started it (its save has long arrived by then). */
const HANDOVER = 20_000
const later = new Map<ID, ReturnType<typeof setTimeout>>()

/**
 * Put finished extensions of the open timeline where they belong (also ones that finished while it was closed). The
 * device that started one places it; another editor on the same timeline only when it's still waiting a while after
 * its render finished (that device is gone) — so two devices never both place it.
 */
export function useExtendLanding(): void {
  const tlId = useEditor((s) => s.tl?.id)
  const pending = useEditor((s) => s.tl?.pending)
  const jobs = useGen((s) => s.jobs)
  const assets = useCollection('assets')
  const [, recheck] = useState(0)
  useEffect(() => {
    if (!tlId || !pending?.length) return
    const me = deviceKey()
    for (const p of pending) {
      if (landing.has(p.id)) continue
      const job = jobs[p.jobId]
      const asset = landedAsset(p, tlId, job, assets)
      if (!asset) continue
      if (p.by && p.by !== me) {
        const wait = (job?.finishedAt ?? asset.createdAt) + HANDOVER - Date.now()
        if (wait > 0) {
          if (!later.has(p.id))
            later.set(
              p.id,
              setTimeout(() => {
                later.delete(p.id)
                recheck((n) => n + 1)
              }, wait + 50)
            )
          continue
        }
      }
      landing.add(p.id)
      land(p, asset)
    }
  }, [tlId, pending, jobs, assets])
}

// ─── Placeholders ────────────────────────────────────────────────────────────

/** Placeholders for the extensions landing on one track. */
export const LanePending = memo(function LanePending({
  trackId,
  pending,
  clips,
  zoom,
  height,
  compact
}: {
  trackId: ID
  pending: TimelinePending[] | undefined
  clips: TimelineClip[]
  zoom: number
  height: number
  compact: boolean
}): React.JSX.Element | null {
  if (!pending?.length) return null
  const mine = pending.map((p) => ({ p, span: pendingSpan({ clips }, p) })).filter((x) => x.span.trackId === trackId)
  return (
    <AnimatePresence initial={false}>
      {mine.map(({ p, span }) => (
        <PendingItem key={p.id} p={p} start={span.start} cut={span.cut} zoom={zoom} height={height} compact={compact} />
      ))}
    </AnimatePresence>
  )
})

function PendingItem({
  p,
  start,
  cut,
  zoom,
  height,
  compact
}: {
  p: TimelinePending
  start: number
  cut?: { from: number; to: number }
  zoom: number
  height: number
  compact: boolean
}): React.JSX.Element {
  const job = useGen((s) => s.jobs[p.jobId])
  // Its run is gone from the job list (cleared, or days old): nothing will come — extend again or dismiss it.
  // (A fresh one may just not have reached this device's list yet.)
  const lost = useGen((s) => s.ready && !s.jobs[p.jobId] && Date.now() - p.createdAt > 30_000)
  const h = height - 4
  const w = Math.max(18, p.duration * zoom)
  const failed = lost || job?.status === 'error' || job?.status === 'canceled'
  const running = !!job && isActive(job)
  const value = job?.progress ? job.progress.value / Math.max(1, job.progress.max) : undefined
  const label = lost ? 'Lost — extend again' : failed ? (job?.status === 'canceled' ? 'Canceled' : 'Failed') : !job ? 'Waiting…' : job.status === 'queued' ? 'Queued' : value !== undefined ? `${Math.round(value * 100)}%` : job.status === 'done' ? 'Placing…' : 'Starting…'
  const art = job?.preview ?? (p.framePath ? fileUrl(p.framePath) : undefined)
  return (
    <>
      {cut && cut.to - cut.from > 0.01 && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="pointer-events-none absolute top-[2px] z-[6] overflow-hidden rounded-r-[7px] bg-[repeating-linear-gradient(135deg,rgb(0_0_0/0.55)_0_5px,color-mix(in_oklab,var(--accent)_22%,transparent)_5px_7px)]"
          style={{ left: cut.from * zoom, width: Math.max(2, (cut.to - cut.from) * zoom), height: h }}
          title="Replaced by the extension"
        />
      )}
      <motion.div
        initial={{ opacity: 0, scaleX: 0.4 }}
        animate={{ opacity: 1, scaleX: 1 }}
        exit={{ opacity: 0, scale: 0.96 }}
        transition={spring}
        className="group/pend pointer-events-none absolute top-[2px] z-[7] origin-left"
        style={{ left: start * zoom, width: w, height: h }}
        title={lost ? 'Its run is gone — extend the clip again, or dismiss this' : failed ? (job?.error ?? 'The extension failed') : String(job?.label ?? 'Extension')}
      >
        <div
          className={cn(
            'relative size-full overflow-hidden rounded-[7px] border border-dashed bg-[color-mix(in_oklab,var(--accent)_10%,#0b0a10)] shadow-[0_8px_22px_-10px_color-mix(in_oklab,var(--accent)_70%,transparent)]',
            failed ? 'border-danger/60' : 'border-[color-mix(in_oklab,var(--accent)_70%,transparent)]'
          )}
        >
          {art && <img src={art} alt="" draggable={false} className={cn('absolute inset-0 size-full object-cover', failed ? 'opacity-20 grayscale' : 'opacity-45')} />}
          {running && <div className="shimmer absolute inset-0 opacity-60" />}
          {running && value !== undefined && (
            <motion.div
              className="absolute inset-y-0 left-0 w-full origin-left bg-[color-mix(in_oklab,var(--accent)_26%,transparent)]"
              initial={false}
              animate={{ scaleX: value }}
              transition={{ duration: 0.4, ease: 'easeOut' }}
            />
          )}
          <div className="absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-black/70 to-transparent" />
          {w > 30 && (
            <div className={cn('absolute top-[3px] left-1.5 flex max-w-[calc(100%-12px)] items-center gap-1 text-[10.5px] leading-none font-semibold text-white', failed && 'text-danger')}>
              {failed ? <AlertTriangle className="size-2.5 shrink-0" /> : <Sparkles className="size-2.5 shrink-0 text-accent" />}
              {w > 84 && <span className="truncate drop-shadow-[0_1px_1px_rgb(0_0_0/0.8)]">{failed ? label : `Extending · ${label}`}</span>}
            </div>
          )}
          {w > 44 && h > 30 && (
            <div className={cn('pointer-events-auto absolute right-1 bottom-1 flex items-center gap-0.5 transition-opacity', !failed && !compact && 'opacity-0 group-hover/pend:opacity-100')}>
              {failed && !lost && (
                <button
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => void retryExtend(p).catch((err) => toast.error('Could not retry', errorText(err)))}
                  className="grid size-5.5 place-items-center rounded-md bg-black/60 text-white backdrop-blur transition hover:bg-black/85 max-md:size-7"
                  aria-label="Retry"
                  title="Retry"
                >
                  <RotateCcw className="size-3" />
                </button>
              )}
              <button
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => dismissExtend(p)}
                className="grid size-5.5 place-items-center rounded-md bg-black/60 text-white backdrop-blur transition hover:bg-black/85 max-md:size-7"
                aria-label={failed ? 'Dismiss' : 'Cancel extension'}
                title={failed ? 'Dismiss' : 'Cancel extension'}
              >
                <X className="size-3" />
              </button>
            </div>
          )}
          <div className="absolute inset-y-0 left-0 w-[2px] bg-accent shadow-[0_0_10px_var(--accent)]" />
        </div>
      </motion.div>
    </>
  )
}
