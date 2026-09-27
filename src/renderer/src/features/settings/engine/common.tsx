// Settings → Text engine: shared hooks (plan, runtime, hardware) and the placement view.
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { TriangleAlert } from 'lucide-react'
import type { LlamaStatus } from '@shared/ipc'
import type { LlamaHardware, LlamaPlan, LlamaRuntime } from '@shared/llama'
import { invoke, on } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useAppSettings } from '@/stores/settings'

/** Where the model would go with the current settings; follows settings, the engine and free VRAM. */
export function usePlan(model: string | undefined, ctx: number, llama: LlamaStatus | null): LlamaPlan | null {
  const settings = useAppSettings()
  const [plan, setPlan] = useState<LlamaPlan | null>(null)
  const sig = JSON.stringify({ ...settings.llama, model, ctx })
  useEffect(() => {
    let alive = true
    const load = (): void => void invoke('llama:plan', { model, ctx }).then((p) => alive && setPlan(p)).catch(() => {})
    load()
    const t = setInterval(load, 6000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [sig, llama?.state, llama?.modelId])
  return plan
}

export function useLlamaRuntime(): [LlamaRuntime | null, (r: LlamaRuntime) => void] {
  const [rt, setRt] = useState<LlamaRuntime | null>(null)
  useEffect(() => {
    void invoke('llama:runtime').then(setRt)
    return on('llama:runtime', setRt)
  }, [])
  return [rt, setRt]
}

/** Live hardware for the resource monitor while `active`. */
export function useLlamaHardware(active: boolean, every = 2000): LlamaHardware | null {
  const [hw, setHw] = useState<LlamaHardware | null>(null)
  useEffect(() => {
    if (!active) return
    let alive = true
    const load = (): void => void invoke('llama:hardware').then((h) => alive && setHw(h)).catch(() => {})
    load()
    const t = setInterval(load, every)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [active, every])
  return hw
}

export const gb = (n: number): string => formatBytes(Math.max(0, n))

export const ctxLabel = (c: number): string => (c >= 1024 ? `${Math.round(c / 1024)}k` : String(c))

/** Minutes/seconds until `at`, ticking. */
export function useCountdown(at: number | undefined): string | undefined {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!at) return
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [at])
  if (!at) return undefined
  const mins = Math.max(0, Math.round((at - now) / 60_000))
  return mins < 1 ? 'under a minute' : `${mins} min`
}

interface Segment {
  key: string
  label: string
  bytes: number
  ram?: boolean
}

/** A stacked bar: one segment per GPU, then RAM (hatched). */
export function PlacementBar({ segments, className }: { segments: Segment[]; className?: string }): React.JSX.Element {
  const shown = segments.filter((s) => s.bytes > 16 * 2 ** 20)
  const gpuCount = shown.filter((s) => !s.ram).length
  let gi = 0
  return (
    <div className={cn('space-y-2', className)}>
      <div className="flex h-2.5 overflow-hidden rounded-full bg-white/[0.06]">
        <AnimatePresence initial={false}>
          {shown.map((s) => {
            const i = s.ram ? -1 : gi++
            return (
              <motion.div
                key={s.key}
                layout
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={spring}
                className={cn('h-full border-r border-bg last:border-r-0', s.ram && 'bg-[repeating-linear-gradient(135deg,rgb(255_255_255/0.28)_0_4px,rgb(255_255_255/0.12)_4px_8px)]')}
                style={s.ram ? { flexGrow: s.bytes, flexBasis: 0 } : { flexGrow: s.bytes, flexBasis: 0, background: i % 2 ? 'var(--accent-2)' : 'var(--accent)', opacity: 0.6 + 0.4 * ((i + 1) / Math.max(1, gpuCount)) }}
              />
            )
          })}
        </AnimatePresence>
      </div>
      <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[11px] text-fg-3">
        {shown.map((s) => {
          const i = s.ram ? -1 : shown.filter((x) => !x.ram).indexOf(s)
          return (
            <span key={s.key} className="flex items-center gap-1.5 tabular-nums">
              <span
                className={cn('size-2 rounded-full', s.ram && 'bg-white/30')}
                style={s.ram ? undefined : { background: i % 2 ? 'var(--accent-2)' : 'var(--accent)', opacity: 0.6 + 0.4 * ((i + 1) / Math.max(1, gpuCount)) }}
              />
              <span className="text-fg-2">{s.label}</span> {gb(s.bytes)}
            </span>
          )
        })}
      </div>
    </div>
  )
}

/** The plan (or, while running, what llama.cpp actually placed). */
export function PlanView({ plan, llama, compact }: { plan: LlamaPlan | null; llama: LlamaStatus | null; compact?: boolean }): React.JSX.Element | null {
  const prev = useRef<LlamaPlan | null>(null)
  if (plan) prev.current = plan
  const p = plan ?? prev.current
  if (!p) return null
  const live = llama?.state === 'running' && llama.placement && llama.placement.devices.length > 0 && llama.model === p.model?.path ? llama.placement : undefined
  const segments: Segment[] = live
    ? live.devices
        .map((d) => ({ key: d.label, label: d.label === 'RAM' ? 'RAM' : d.label.replace(/^This PC · /, ''), bytes: d.model + d.context + d.compute, ram: d.label === 'RAM' }))
        .sort((a, b) => Number(a.ram) - Number(b.ram))
    : [...p.devices.map((d) => ({ key: d.key, label: d.pc === 'This PC' ? d.label : `${d.label} · ${d.pc}`, bytes: d.bytes })), { key: 'ram', label: 'RAM', bytes: p.cpu, ram: true }]
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="text-[12.5px] font-medium text-fg">{live ? 'Placed by llama.cpp' : p.summary}</span>
        {live?.layers && (
          <span className="text-[11.5px] text-fg-3 tabular-nums">
            {live.layers.gpu}/{live.layers.total} layers on GPU
          </span>
        )}
        {!live && p.model && (
          <span className="text-[11.5px] text-fg-3 tabular-nums">
            ~{gb(p.need.weights)} weights · {gb(p.need.context)} for {ctxLabel(p.ctx)} context · {gb(p.need.compute)} buffers
          </span>
        )}
      </div>
      {p.model && <PlacementBar segments={segments} />}
      {!compact && p.skipped.length > 0 && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-fg-3">
          {p.skipped.map((s) => (
            <span key={s.key}>
              {s.label}
              {s.pc !== 'This PC' && ` (${s.pc})`}: {s.reason.toLowerCase()}
            </span>
          ))}
        </div>
      )}
      <AnimatePresence initial={false}>
        {p.blocked && (
          <motion.div key="blocked" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="flex items-start gap-2 rounded-xl border border-danger/25 bg-danger/[0.07] px-3 py-2.5 text-[12px] text-danger">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            <span>{p.blocked}</span>
          </motion.div>
        )}
        {p.warnings.map((w) => (
          <motion.div key={w} initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="flex items-start gap-2 text-[11.5px] text-warning">
            <TriangleAlert className="mt-0.5 size-3 shrink-0" />
            <span>{w}</span>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}
