// The Model server's suggestions (`@shared/model-tips`): one line that takes turns through what would help this model on
// this PC, with Apply where one setting does it. Turned off in Server Settings or with the × (`settings.serve.tips`).
// It waits while the pointer is on it and rests while nobody's looking.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronRight, Lightbulb, X } from 'lucide-react'
import { modelTips, shuffled, type ModelTip } from '@shared/model-tips'
import type { ServeModel } from '@shared/serve'
import { withModelLoad } from '@shared/llama'
import { ease } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { useIdle } from '@/lib/idle'
import { Tooltip } from '@/components/ui/overlay'
import { useAppSettings, useSettings } from '@/stores/settings'
import { useLlama } from '@/stores/cluster'
import { toast } from '@/stores/toast'
import { keepLoad, keepServeModel, useKeptLoad, useLoadEstimate, useServeModel } from './load-options'

const TURN_MS = 8000

export function ModelTips({ m, about, onReload, loaded, className }: { m: ServeModel; about?: ModelTip['about']; onReload?: () => void; loaded?: boolean; className?: string }): React.JSX.Element | null {
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const on = settings.serve?.tips !== false
  const kept = useKeptLoad(m)
  const { plan } = useLoadEstimate(on ? m : undefined, kept ?? {})
  const own = useServeModel(m.id)
  const llama = useLlama()
  const idle = useIdle()
  const running = m.connectorKind === 'llamacpp' && llama?.state === 'running' && llama.modelId === m.model
  const cfg = settings.llama ? withModelLoad(settings.llama, kept) : undefined
  const all = useMemo(
    () =>
      modelTips({
        name: m.model ?? m.name,
        kind: m.connectorKind,
        thinks: m.tags?.includes('thinks'),
        mtp: m.mtp,
        plan,
        cfg,
        own: kept,
        inference: own.inference,
        speed: running ? { prompt: llama?.promptPerSecond, gen: llama?.tokensPerSecond } : undefined
      }).filter((t) => !about || t.about === about),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [m.id, plan, JSON.stringify(kept), JSON.stringify(own.inference), cfg?.flashAttn, cfg?.kvType, cfg?.mlock, cfg?.ctx, about, running, llama?.promptPerSecond, llama?.tokensPerSecond]
  )
  // A new order per model; what's been applied drops out of it without the others jumping.
  const order = useMemo(() => shuffled(all.map((t) => t.id)), [m.id, about]) // eslint-disable-line react-hooks/exhaustive-deps
  const tips = useMemo(() => {
    const rank = (t: ModelTip): number => {
      const i = order.indexOf(t.id)
      return i < 0 ? order.length : i
    }
    return [...all].sort((a, b) => rank(a) - rank(b))
  }, [all, order])
  const [turn, setTurn] = useState(0)
  const [held, setHeld] = useState(false)
  const [saved, setSaved] = useState<string>()
  useEffect(() => {
    if (!on || idle || held || tips.length < 2) return
    const t = setInterval(() => setTurn((n) => n + 1), TURN_MS)
    return () => clearInterval(t)
  }, [on, idle, held, tips.length])
  useEffect(() => setSaved(undefined), [m.id])
  if (!on || !tips.length) return null
  const tip = tips[turn % tips.length]

  const apply = (t: ModelTip): void => {
    if (!t.apply) return
    if (t.apply.load) void keepLoad(m, { ...(kept ?? {}), ...t.apply.load })
    if (t.apply.inference) void keepServeModel(m.id, { inference: { ...(own.inference ?? {}), ...t.apply.inference } })
    setSaved(t.apply.load ? 'load' : 'inference')
    toast.success('Saved for this model', t.apply.load ? (loaded ? 'It applies when it next loads.' : undefined) : 'Calls that don’t set their own get it.')
  }

  return (
    <div onClick={(e) => e.stopPropagation()} onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} className={cn('flex min-h-7 items-center gap-1.5 text-[11.5px]', className)}>
      <Lightbulb className="glow-accent size-3.5 shrink-0" />
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span key={tip.id} className="block leading-snug text-fg-2" initial={{ opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -5 }} transition={{ duration: 0.22, ease }}>
            {tip.text}
          </motion.span>
        </AnimatePresence>
      </div>
      {saved === 'load' && loaded && onReload && (
        <button className="h-6 shrink-0 rounded-md border border-line px-2 text-[11px] text-fg hover:bg-white/[0.06]" onClick={() => { setSaved(undefined); onReload() }}>
          Reload now
        </button>
      )}
      {tip.apply && (
        <button className="clay-ghost h-6 shrink-0 rounded-md px-2 text-[11px] whitespace-nowrap text-fg" onClick={() => apply(tip)}>
          {tip.apply.label}
        </button>
      )}
      {tips.length > 1 && (
        <Tooltip content="Next suggestion">
          <button aria-label="Next suggestion" className="grid size-6 shrink-0 place-items-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg" onClick={() => setTurn((n) => n + 1)}>
            <ChevronRight className="size-3.5" />
          </button>
        </Tooltip>
      )}
      <Tooltip content="Turn suggestions off (Server Settings brings them back)">
        <button aria-label="Turn suggestions off" className="grid size-6 shrink-0 place-items-center rounded-md text-fg-3 hover:bg-white/[0.06] hover:text-fg" onClick={() => void update({ serve: { ...(settings.serve ?? {}), tips: false } })}>
          <X className="size-3.5" />
        </button>
      </Tooltip>
    </div>
  )
}
