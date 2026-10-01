// The composer's thinking effort: a pill with the level's name that opens a popover — "Effort  <Level>" with help,
// Faster … Smarter, a wide slider whose filled part is a twinkling halftone (dots in the accent colours, a shimmer
// sweeping across; transform / opacity only) with a white knob, and "Recommended" under the model's recommended stop.
// Levels and what they do per model come from `@shared/llm-params` (effortSupport); the chat keeps its choice
// (`Chat.effort`). Reusable wherever a model is picked (`EffortPanel`).
import { forwardRef, useEffect, useRef, useState, type ReactNode } from 'react'
import { motion } from 'motion/react'
import { Brain, ChevronDown, HelpCircle } from 'lucide-react'
import { EFFORT_LEVELS, effortLabel, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'
import { cn } from '@/lib/utils'
import { spring, springSnappy } from '@/lib/motion'
import { Popover, Tooltip } from '@/components/ui/overlay'

const STYLE = `
@keyframes stitch-effort-twinkle { 0%, 100% { opacity: .25 } 50% { opacity: 1 } }
@keyframes stitch-effort-shimmer { from { transform: translateX(-100%) } to { transform: translateX(260%) } }
.stitch-effort-dots { background-image: linear-gradient(90deg, var(--accent-2), var(--accent)); -webkit-mask: radial-gradient(circle, #000 1.15px, transparent 1.6px) 0 0 / 6px 6px; mask: radial-gradient(circle, #000 1.15px, transparent 1.6px) 0 0 / 6px 6px; }
.stitch-effort-dots.b { -webkit-mask-position: 3px 3px; mask-position: 3px 3px; animation: stitch-effort-twinkle 1.9s ease-in-out infinite; }
.stitch-effort-dots.c { -webkit-mask-position: 1.5px 4.5px; mask-position: 1.5px 4.5px; animation: stitch-effort-twinkle 2.7s ease-in-out .8s infinite; }
.stitch-effort-shine { background: linear-gradient(90deg, transparent, rgb(255 255 255 / .35), transparent); animation: stitch-effort-shimmer 2.4s cubic-bezier(.4,0,.2,1) infinite; }
@media (prefers-reduced-motion: reduce) { .stitch-effort-dots.b, .stitch-effort-dots.c, .stitch-effort-shine { animation: none } }
`

/** The slider: levels as stops, the filled part a twinkling halftone, a white knob. */
function EffortSlider({ levels, value, recommended, onChange }: { levels: ThinkingEffort[]; value: ThinkingEffort; recommended: ThinkingEffort; onChange: (e: ThinkingEffort) => void }): React.JSX.Element {
  const track = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const dragging = useRef(false)
  useEffect(() => {
    const el = track.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  const n = Math.max(1, levels.length - 1)
  const at = (i: number): number => i / n
  const index = Math.max(0, levels.indexOf(value))
  const p = at(index)
  const KNOB = 18
  const pick = (clientX: number): void => {
    const el = track.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const f = Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)))
    const next = levels[Math.round(f * n)]
    if (next && next !== value) onChange(next)
  }
  const rec = levels.indexOf(recommended)
  return (
    <div className="px-1">
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label="Thinking effort"
        aria-valuemin={0}
        aria-valuemax={n}
        aria-valuenow={index}
        aria-valuetext={effortLabel(value)}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          dragging.current = true
          pick(e.clientX)
        }}
        onPointerMove={(e) => dragging.current && pick(e.clientX)}
        onPointerUp={() => (dragging.current = false)}
        onPointerCancel={() => (dragging.current = false)}
        onKeyDown={(e) => {
          const step = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0
          if (e.key === 'Home') onChange(levels[0])
          else if (e.key === 'End') onChange(levels[levels.length - 1])
          else if (step) onChange(levels[Math.min(levels.length - 1, Math.max(0, index + step))])
          else return
          e.preventDefault()
        }}
        className="milled relative h-7 cursor-pointer touch-none rounded-full outline-none focus-visible:shadow-[var(--milled-shadow),var(--glow-ring)] max-md:h-9"
      >
        {/* The filled part: a full-width halftone revealed up to the knob by two opposite translations. */}
        <div className="absolute inset-0 overflow-hidden rounded-full">
          <motion.div className="absolute inset-0 overflow-hidden" initial={false} animate={{ x: -(1 - p) * width }} transition={spring}>
            <motion.div className="absolute inset-0" initial={false} animate={{ x: (1 - p) * width }} transition={spring}>
              <div className="stitch-effort-dots absolute inset-0 opacity-70" />
              <div className="stitch-effort-dots b absolute inset-0" />
              <div className="stitch-effort-dots c absolute inset-0" />
              <div className="stitch-effort-shine absolute inset-y-0 left-0 w-1/3" />
            </motion.div>
          </motion.div>
        </div>
        {/* Stops */}
        {levels.map((l, i) => (
          <span key={l} className={cn('absolute top-1/2 size-1 -translate-y-1/2 rounded-full', i <= index ? 'bg-white/70' : 'bg-fg-3/50')} style={{ left: at(i) * Math.max(0, width - KNOB) + KNOB / 2 - 2 }} />
        ))}
        {/* Knob */}
        <motion.span
          className="absolute top-1/2 left-0 grid -translate-y-1/2 place-items-center rounded-full bg-white shadow-[0_2px_8px_rgb(0_0_0/0.45),0_0_0_3px_color-mix(in_oklab,var(--accent)_25%,transparent)]"
          style={{ width: KNOB, height: KNOB }}
          initial={false}
          animate={{ x: Math.max(0, p * (width - KNOB)) }}
          transition={springSnappy}
        />
      </div>
      {/* "Recommended" under its stop */}
      <div className="relative mt-1.5 h-4">
        {rec >= 0 && (
          <span
            className={cn('absolute text-[10.5px] font-medium whitespace-nowrap', rec === index ? 'text-accent' : 'text-fg-3')}
            style={{ left: at(rec) * Math.max(0, width - KNOB) + KNOB / 2, transform: `translateX(${rec === 0 ? '-10%' : rec === levels.length - 1 ? '-90%' : '-50%'})` }}
          >
            Recommended
          </span>
        )}
      </div>
    </div>
  )
}

/** The popover's body (also usable inline, e.g. a story's model settings). */
export function EffortPanel({ value, support, onChange, note }: { value: ThinkingEffort; support: EffortSupport; onChange: (e: ThinkingEffort) => void; note?: ReactNode }): React.JSX.Element {
  const level = EFFORT_LEVELS.find((l) => l.id === value)
  const how = support.how === 'budget' ? 'This model only switches thinking on or off — Stitch stops its thinking at each level’s budget, so lower levels really think less.' : 'Sent to the model as its own thinking setting.'
  return (
    <div className="w-[340px] max-w-full p-2.5 max-md:w-[calc(100vw-40px)]">
      <style>{STYLE}</style>
      <div className="flex items-center gap-2 pb-2">
        <span className="text-[13px] font-semibold">Effort</span>
        <span className="text-[13px] font-semibold text-accent drop-shadow-[0_0_6px_var(--glow-soft)]">{effortLabel(value)}</span>
        <span className="flex-1" />
        <Tooltip content={<span className="block max-w-[240px] leading-snug">How much the model thinks before it answers. {how}</span>}>
          <button type="button" aria-label="About effort" className="clay-ghost grid size-6 place-items-center rounded-md text-fg-3 hover:text-fg">
            <HelpCircle className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className="flex justify-between px-1 pb-1.5 text-[11px] text-fg-3">
        <span>Faster</span>
        <span>Smarter</span>
      </div>
      <EffortSlider levels={support.levels} value={value} recommended={support.recommended} onChange={onChange} />
      <p className="px-1 pt-1.5 text-[11.5px] leading-snug text-fg-2">{level?.help}</p>
      {note && <p className="px-1 pt-1 text-[11px] leading-snug text-fg-3">{note}</p>}
    </div>
  )
}

const Pill = forwardRef<HTMLButtonElement, { label: string; className?: string }>(function Pill({ label, className, ...rest }, ref) {
  return (
    <motion.button
      ref={ref}
      type="button"
      whileTap={{ scale: 0.95 }}
      transition={springSnappy}
      aria-label={`Thinking effort: ${label}`}
      className={cn('clay-ghost inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12px] font-medium text-fg-2 hover:text-fg max-md:h-8 [&>svg]:size-3.5', className)}
      {...rest}
    >
      <Brain className="glow-accent" />
      <span>{label}</span>
      <ChevronDown className="size-3! opacity-60" />
    </motion.button>
  )
})

/** The pill (the level's name) that opens the effort popover. Renders nothing for models that don't think. */
export function EffortPill({ value, support, onChange, className }: { value: ThinkingEffort | undefined; support: EffortSupport; onChange: (e: ThinkingEffort) => void; className?: string }): React.JSX.Element | null {
  if (!support.levels.length) return null
  const current = value && support.levels.includes(value) ? value : support.recommended
  return (
    <Popover side="top" align="end" trigger={<Pill label={effortLabel(current)} className={className} />}>
      <EffortPanel value={current} support={support} onChange={onChange} />
    </Popover>
  )
}
