// The composer's thinking effort: a pill with the level's name that opens a popover — "Effort  <Level>" with help,
// Faster … Smarter, a wide slider (stops as dots, the recommended one a bar with "Recommended" under it, a white
// knob; the levels below Max a soft fill up to the knob) — and Max lights up the way the user's reference does: a
// halftone of square dots grows out of the knob to the left, its front dithered, each dot fading in grey and warming
// to the accent, brightest near the knob and dimmer towards Faster, dots twinkling at random (`MaxHalftone`, a canvas
// drawn per frame while it's on screen; replays whenever the slider shows Max). Levels and what they do per model
// come from `@shared/llm-params` (effortSupport); the chat keeps its choice (`Chat.effort`). Reusable wherever a model
// is picked (`EffortPanel`). The pill shows the level a request really runs at (the nearest the model has —
// `effort-math.ts displayLevel`), and the popover keeps the reply limit next to it (thinking comes on top of it).
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, ChevronDown, HelpCircle } from 'lucide-react'
import { EFFORT_LEVELS, effortLabel, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'
import { cn } from '@/lib/utils'
import { spring, springSnappy } from '@/lib/motion'
import type { LlmChoice } from '@/lib/llm'
import { Popover, Tooltip } from '@/components/ui/overlay'
import { ReplyLimitRow } from './ContextMeter'
import { displayLevel, KNOB, pickIndex, stopLeft } from './effort-math'

// ─── Max: the halftone ───────────────────────────────────────────────────────

/** Grid pitch and dot size (CSS px), as in the reference: 2 px square dots every 4 px. */
const PITCH = 4
const DOT = 2.2
/** How the front travels: share of the track reached after t seconds = 1 − e^(−t/τ) (reference: ¼ at 0.4 s, ½ at 0.8 s, ¾ at 1.6 s). */
const TAU = 1.15
/** How ragged the front is (px of random lead / lag per dot). */
const DITHER = 26

/** A CSS colour (custom properties, color-mix, oklch…) as RGB, read back from a 1×1 canvas. */
function rgbOf(css: string, fallback: [number, number, number]): [number, number, number] {
  try {
    const c = document.createElement('canvas')
    c.width = c.height = 1
    const x = c.getContext('2d', { willReadFrequently: true })
    if (!x || !css) return fallback
    x.fillStyle = '#000'
    x.fillStyle = css
    x.fillRect(0, 0, 1, 1)
    const d = x.getImageData(0, 0, 1, 1).data
    return d[3] ? [d[0], d[1], d[2]] : fallback
  } catch {
    return fallback
  }
}

/** Seeded random (stable per dot, so a re-render doesn't reshuffle the grid). */
function rand(i: number): number {
  const s = Math.sin(i * 12.9898 + 78.233) * 43758.5453
  return s - Math.floor(s)
}

/**
 * The Max fill: a canvas over the whole track. From the moment it mounts, dots appear from the knob (`originX`) to the
 * left; each fades in grey and warms to the accent; the settled intensity falls off with the distance from the knob;
 * about a third of the dots twinkle now and then (brighter, a touch bigger). Reduced motion: the settled grid, still.
 */
function MaxHalftone({ originX }: { originX: number }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  const origin = useRef(originX)
  origin.current = originX
  useLayoutEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const styles = getComputedStyle(canvas)
    const accent = rgbOf(styles.getPropertyValue('--accent').trim(), [150, 130, 220])
    const accent2 = rgbOf(styles.getPropertyValue('--accent-2').trim(), accent)
    const grey = rgbOf(styles.getPropertyValue('--fg-3').trim(), [120, 120, 130])
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    const t0 = performance.now()
    let raf = 0
    let w = 0
    let h = 0
    const size = (): void => {
      const dpr = window.devicePixelRatio || 1
      w = canvas.clientWidth
      h = canvas.clientHeight
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    size()
    const mix =(a: [number, number, number], b: [number, number, number], f: number): [number, number, number] => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
    const draw = (now: number): void => {
      const t = still ? 60 : (now - t0) / 1000
      ctx.clearRect(0, 0, w, h)
      const cols = Math.ceil(w / PITCH)
      const rows = Math.max(1, Math.floor(h / PITCH))
      const y0 = (h - rows * PITCH) / 2 + (PITCH - DOT) / 2
      const ox = origin.current
      const span = Math.max(1, ox)
      // The front's final reach (px from the knob), past the far end so the dithered edge clears it.
      const R = span + DITHER
      for (let c = 0; c < cols; c++) {
        const x = c * PITCH + (PITCH - DOT) / 2
        const dx = ox - (x + DOT / 2)
        if (dx < -PITCH) continue
        const share = Math.min(1, Math.max(0, dx / span))
        // Settled intensity: full near the knob, easing down to dim towards Faster.
        const settled = 0.16 + 0.84 * (1 - smooth(0.3, 1, share))
        for (let r = 0; r < rows; r++) {
          const i = c * 31 + r * 7919
          // When the front (R·(1 − e^(−t/τ)) from the knob) reaches this dot — a little early or late at random: the dither.
          const arrive = Math.max(0, dx) + (rand(i) - 0.5) * DITHER
          const at = arrive <= 0 ? 0 : -TAU * Math.log(1 - Math.min(0.999, arrive / R))
          if (t <= at) continue
          const age = Math.min(4, t - at)
          const fade = Math.min(1, age / 0.35)
          // Grey when it appears, warming to the accent (the far, dim end stays greyer); a little muted, as the reference.
          const warm = Math.min(1, age / 0.9) * (0.2 + 0.65 * settled)
          let rgb = mix(grey, mix(accent2, accent, 0.35 + 0.65 * (1 - share)), warm)
          let alpha = fade * settled * 0.82
          let grow = 0
          // Twinkles: about a quarter of the dots, each on its own slow period — short, soft, brighter bumps.
          if (!still && rand(i + 3) < 0.26) {
            const period = 2.4 + rand(i + 5) * 3.6
            const bump = Math.pow(Math.max(0, Math.sin(((t + rand(i + 7) * period) / period) * Math.PI * 2)), 26) * fade
            if (bump > 0.01) {
              rgb = mix(rgb, [255, 255, 255], 0.38 * bump)
              alpha = Math.min(1, alpha + bump * 0.6)
              grow = bump * 1.1
            }
          }
          const y = y0 + r * PITCH
          // A faint wash in the dot's cell: the fill reads as a tinted haze with a grid in it, not dots on black.
          ctx.fillStyle = `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${(alpha * 0.16).toFixed(3)})`
          ctx.fillRect(x - (PITCH - DOT) / 2, y - (PITCH - DOT) / 2, PITCH, PITCH)
          ctx.fillStyle = `rgba(${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0},${alpha.toFixed(3)})`
          ctx.beginPath()
          ctx.roundRect(x - grow / 2, y - grow / 2, DOT + grow, DOT + grow, 0.6 + grow / 3)
          ctx.fill()
        }
      }
      if (!still) raf = requestAnimationFrame(draw)
    }
    // A resize clears the canvas: the still grid is drawn again (the animated one is redrawn every frame anyway).
    const ro = new ResizeObserver(() => {
      size()
      if (still) draw(performance.now())
    })
    ro.observe(canvas)
    raf = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [])
  return <canvas ref={ref} aria-hidden className="pointer-events-none absolute inset-0 size-full" />
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

// ─── The slider ──────────────────────────────────────────────────────────────

/**
 * Levels as stops (the recommended one a bar), a soft fill up to the knob below Max, the halftone at Max, a white knob.
 * A press always sets the level under it (also the one shown — a chat whose choice the model doesn't have takes it);
 * a drag sets each new level once.
 */
const EffortSlider = forwardRef<HTMLDivElement, { levels: ThinkingEffort[]; value: ThinkingEffort; recommended: ThinkingEffort; onChange: (e: ThinkingEffort) => void }>(function EffortSlider(
  { levels, value, recommended, onChange },
  ref
) {
  const track = useRef<HTMLDivElement>(null)
  useImperativeHandle(ref, () => track.current as HTMLDivElement, [])
  const [width, setWidth] = useState(0)
  const dragging = useRef(false)
  const lastEmitted = useRef<ThinkingEffort | undefined>(undefined)
  useEffect(() => {
    const el = track.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  const n = Math.max(1, levels.length - 1)
  const index = Math.max(0, levels.indexOf(value))
  const max = value === 'max'
  /** Left edge of the knob at stop i. */
  const stopX = (i: number): number => stopLeft(i, levels.length, width)
  const knobX = stopX(index)
  /** The level under the pointer (the nearest stop): a press always sets it, a drag only when it changes. */
  const pick = (clientX: number, press: boolean): void => {
    const el = track.current
    if (!el) return
    const next = levels[pickIndex(clientX, el.getBoundingClientRect(), levels.length)]
    if (!next || (!press && next === lastEmitted.current)) return
    lastEmitted.current = next
    onChange(next)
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
          pick(e.clientX, true)
        }}
        onPointerMove={(e) => dragging.current && pick(e.clientX, false)}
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
        <div className="absolute inset-0 overflow-hidden rounded-full">
          {/* Below Max: a soft fill up to the knob (a clip, so it glides). */}
          <motion.div
            className="absolute inset-0 bg-[linear-gradient(90deg,color-mix(in_oklab,var(--accent-2)_16%,transparent),color-mix(in_oklab,var(--accent)_34%,transparent))]"
            initial={false}
            animate={{ clipPath: `inset(0 ${Math.max(0, 100 - ((knobX + KNOB) / Math.max(1, width)) * 100).toFixed(2)}% 0 0 round 999px)`, opacity: max ? 0 : 1 }}
            transition={spring}
          />
          {/* Max: the halftone grows out of the knob (replays each time Max shows). */}
          <AnimatePresence>
            {max && width > 0 && (
              <motion.div key="max" className="absolute inset-0" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
                <MaxHalftone originX={stopX(index) + KNOB / 2} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {/* Stops — the recommended one a bar */}
        {levels.map((l, i) =>
          i === rec ? (
            <span key={l} className={cn('absolute top-1/2 h-2.5 w-0.5 -translate-y-1/2 rounded-full', i < index && !max ? 'bg-white/75' : 'bg-fg-3/80')} style={{ left: stopX(i) + KNOB / 2 - 1 }} />
          ) : (
            <span key={l} className={cn('absolute top-1/2 size-[3px] -translate-y-1/2 rounded-[1px]', i < index && !max ? 'bg-white/70' : 'bg-fg-3/70')} style={{ left: stopX(i) + KNOB / 2 - 1.5 }} />
          )
        )}
        {/* Knob: a white rounded tile */}
        <motion.span
          className="absolute top-[3px] bottom-[3px] left-0 rounded-[7px] bg-white shadow-[0_1px_6px_rgb(0_0_0/0.45)]"
          style={{ width: KNOB }}
          initial={false}
          animate={{ x: knobX }}
          transition={springSnappy}
        />
      </div>
      {/* "Recommended" under its stop */}
      <div className="relative mt-1.5 h-4">
        {rec >= 0 && (
          <span
            className={cn('absolute text-[10.5px] font-medium whitespace-nowrap', rec === index ? 'text-accent' : 'text-fg-3')}
            style={{ left: stopX(rec) + KNOB / 2, transform: `translateX(${rec === 0 ? '-10%' : rec === levels.length - 1 ? '-90%' : '-50%'})` }}
          >
            Recommended
          </span>
        )}
      </div>
    </div>
  )
})

/** Why the chosen level isn't the one that runs (the model doesn't have it). */
function missingLevel(chosen: ThinkingEffort, runs: ThinkingEffort): string {
  return chosen === 'off' ? `This model always thinks — Off runs at ${effortLabel(runs)}.` : `This model has no ${effortLabel(chosen)} — runs at ${effortLabel(runs)}.`
}

/**
 * The popover's body (also usable inline, e.g. a story's model settings). `value` = the choice as stored (unset =
 * recommended); the slider shows the level it runs at on this model. `footer` sits under a line (the reply limit).
 */
export function EffortPanel({
  value,
  support,
  onChange,
  note,
  footer,
  sliderRef
}: {
  value: ThinkingEffort | undefined
  support: EffortSupport
  onChange: (e: ThinkingEffort) => void
  note?: ReactNode
  footer?: ReactNode
  /** The slider (the popover focuses it when it opens). */
  sliderRef?: Ref<HTMLDivElement>
}): React.JSX.Element {
  const runs = displayLevel(support, value)
  const level = EFFORT_LEVELS.find((l) => l.id === runs)
  const how = support.how === 'budget' ? 'This model only switches thinking on or off — Stitch stops its thinking at each level’s budget, so lower levels really think less.' : 'Sent to the model as its own thinking setting.'
  return (
    <div className="w-[340px] max-w-full p-2.5 max-md:w-[calc(100vw-40px)]">
      <div className="flex items-center gap-2 pb-2">
        <span className="text-[13px] font-semibold">Effort</span>
        <span className="text-[13px] font-semibold text-accent drop-shadow-[0_0_6px_var(--glow-soft)]">{effortLabel(runs)}</span>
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
      <EffortSlider ref={sliderRef} levels={support.levels} value={runs} recommended={support.recommended} onChange={onChange} />
      <p className="px-1 pt-1.5 text-[11.5px] leading-snug text-fg-2">{level?.help}</p>
      {value && value !== runs && <p className="px-1 pt-1 text-[11px] leading-snug text-warning">{missingLevel(value, runs)}</p>}
      {note && <p className="px-1 pt-1 text-[11px] leading-snug text-fg-3">{note}</p>}
      {footer && <div className="mt-2.5 border-t border-line px-1 pt-2.5">{footer}</div>}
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

/**
 * The pill (the level a request runs at) that opens the effort popover — focus lands on the slider, so the arrow keys
 * work at once. With `llm` the popover also sets the model's longest reply (`voice`: the spoken one). Renders nothing
 * for models that don't think.
 */
export function EffortPill({
  value,
  support,
  onChange,
  className,
  llm,
  voice
}: {
  value: ThinkingEffort | undefined
  support: EffortSupport
  onChange: (e: ThinkingEffort) => void
  className?: string
  llm?: LlmChoice
  voice?: boolean
}): React.JSX.Element | null {
  const slider = useRef<HTMLDivElement>(null)
  if (!support.levels.length) return null
  const runs = displayLevel(support, value)
  return (
    <Popover
      side="top"
      align="end"
      onOpenAutoFocus={(e) => {
        e.preventDefault()
        slider.current?.focus()
      }}
      trigger={<Pill label={effortLabel(runs)} className={className} />}
    >
      <EffortPanel value={value} support={support} onChange={onChange} sliderRef={slider} footer={llm ? <ReplyLimitRow llm={llm} voice={voice} effort={runs} /> : undefined} />
    </Popover>
  )
}
