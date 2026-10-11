// The composer's thinking effort: a pill with the level's name that opens a popover — "Effort  <Level>" with help,
// Faster … Smarter, a wide slider (stops as dots, the recommended one a bar with "Recommended" under it, a white
// knob; the levels below Max a soft fill up to the knob) — and Max lights up the way the user's reference does: a
// halftone of square dots grows out of the knob to the left, its front dithered, each dot fading in grey and warming
// to the accent, brightest near the knob and dimmer towards Faster, dots twinkling at random (`MaxHalftone`, a canvas
// drawn per frame while it's on screen; replays whenever the slider shows Max). Levels and what they do per model
// come from `@shared/llm-params` (effortSupport); the chat keeps its choice (`Chat.effort`). Reusable wherever a model
// is picked (`EffortPanel`). The pill shows the level a request really runs at (the nearest the model has —
// `effort-math.ts displayLevel`), and the popover keeps the reply limit next to it (thinking comes on top of it).
//
// Where agents work (chats, the System Director, the Director, the Workflow Builder — not stories) the slider goes one
// stop further: Ultra, called Ultracode in code chats (`@shared/workflows`) — Max thinking plus multi-agent workflows.
// Choosing it grows the track (a clip, so nothing reflows), the deep accent gradient sweeps in from the right and the
// pixel unicorn takes the knob's place and gallops, each stride sending a grid wave across the track
// (`components/unicorn-run`); a Budget row under it caps what the chat's workflow runs may spend. A model that doesn't
// think gets two stops then: Standard (one agent, as usual — it clears the chat's effort: `UltraOption.onStandard`)
// and Ultra.
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, ChevronDown, HelpCircle } from 'lucide-react'
import { EFFORT_LEVELS, effectiveEffort, effortLabel, type EffortSupport, type ThinkingEffort } from '@shared/llm-params'
import { budgetLabel, chatLedgerSpend, ultraHelp, ultraKindOf, ultraLabel, ULTRA_BUDGETS, type UltraKind } from '@shared/workflows'
import { formatTokens } from '@shared/context'
import type { Chat, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease, spring, springSnappy } from '@/lib/motion'
import type { LlmChoice } from '@/lib/llm'
import { db, useDoc } from '@/stores/db'
import { engineFor, useAgents } from '@/stores/agents'
import { useWorkflows } from '@/lib/agent/workflows'
import { Segmented } from '@/components/ui/controls'
import { Popover, Tooltip } from '@/components/ui/overlay'
import { UnicornGlyph, UnicornRun } from '@/components/unicorn-run'
import { ReplyLimitRow } from './ContextMeter'
import { displayLevel, effortStops, KNOB, levelName, pickIndex, stopLeft, storedEffort } from './effort-math'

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

/** The Ultra plate's shape: the track's own pill, grown 8 px above and below (`-top-2 -bottom-2`). */
const PLATE_TRACK = 'inset(8px 0px 8px 0px round 999px)'
const PLATE_FULL = 'inset(0px 0px 0px 0px round 999px)'

/**
 * Levels as stops (the recommended one a bar), a soft fill up to the knob below Max, the halftone at Max, a white knob.
 * With Ultra as the last stop the slider keeps room above and below the track, and at Ultra a taller plate grows out
 * of the track (clip-path) with the running unicorn where the knob was. A press always sets the level under it (also
 * the one shown — a chat whose choice the model doesn't have takes it); a drag sets each new level once.
 */
const EffortSlider = forwardRef<
  HTMLDivElement,
  { levels: ThinkingEffort[]; value: ThinkingEffort; recommended: ThinkingEffort; onChange: (e: ThinkingEffort) => void; labelOf: (e: ThinkingEffort) => string }
>(function EffortSlider({ levels, value, recommended, onChange, labelOf }, ref) {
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
  const tall = levels[levels.length - 1] === 'ultra'
  const ultra = tall && value === 'ultra'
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
        aria-valuetext={labelOf(value)}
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
        className={cn('group relative cursor-pointer touch-none outline-none focus-visible:shadow-none', tall && 'py-2')}
      >
        <div className="milled relative h-7 rounded-full group-focus-visible:shadow-[var(--milled-shadow),var(--glow-ring)] max-md:h-9">
          <div className="absolute inset-0 overflow-hidden rounded-full">
            {/* Below Max: a soft fill up to the knob (a clip, so it glides). */}
            <motion.div
              className="absolute inset-0 bg-[linear-gradient(90deg,color-mix(in_oklab,var(--accent-2)_16%,transparent),color-mix(in_oklab,var(--accent)_34%,transparent))]"
              initial={false}
              animate={{ clipPath: `inset(0 ${Math.max(0, 100 - ((knobX + KNOB) / Math.max(1, width)) * 100).toFixed(2)}% 0 0 round 999px)`, opacity: max || ultra ? 0 : 1 }}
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
          {/* Ultra: the plate grows out of the track and the unicorn runs on it (its grid dissolves when it goes). */}
          <AnimatePresence>
            {ultra && width > 0 && (
              <motion.div
                key="ultra"
                className="pointer-events-none absolute inset-x-0 -top-2 -bottom-2"
                initial={{ clipPath: PLATE_TRACK }}
                animate={{ clipPath: PLATE_FULL, transition: { type: 'spring', stiffness: 380, damping: 24 } }}
                exit={{ clipPath: PLATE_TRACK, opacity: 0, transition: { duration: 0.34, ease } }}
              >
                <UnicornRun />
                <span className="absolute inset-0 rounded-full shadow-[inset_0_1px_0_rgb(255_255_255/0.14),inset_0_0_0_1px_rgb(255_255_255/0.06)]" />
              </motion.div>
            )}
          </AnimatePresence>
          {ultra && <span className="pointer-events-none absolute inset-x-0 -top-2 -bottom-2 rounded-full opacity-0 shadow-[var(--glow-ring)] group-focus-visible:opacity-100" />}
          {/* Stops — the recommended one a bar; on the Ultra plate they stay as faint marks (none under the unicorn). */}
          {levels.map((l, i) =>
            ultra && i === index ? null : i === rec ? (
              <span key={l} className={cn('absolute top-1/2 h-2.5 w-0.5 -translate-y-1/2 rounded-full', ultra ? 'bg-white/45' : i < index && !max ? 'bg-white/75' : 'bg-fg-3/80')} style={{ left: stopX(i) + KNOB / 2 - 1 }} />
            ) : (
              <span key={l} className={cn('absolute top-1/2 size-[3px] -translate-y-1/2 rounded-[1px]', ultra ? 'bg-white/40' : i < index && !max ? 'bg-white/70' : 'bg-fg-3/70')} style={{ left: stopX(i) + KNOB / 2 - 1.5 }} />
            )
          )}
          {/* Knob: a white rounded tile (at Ultra the unicorn takes its place) */}
          <motion.span
            className="absolute top-[3px] bottom-[3px] left-0 rounded-[7px] bg-white shadow-[0_1px_6px_rgb(0_0_0/0.45)]"
            style={{ width: KNOB }}
            initial={false}
            animate={{ x: knobX, opacity: ultra ? 0 : 1, scale: ultra ? 0.4 : 1 }}
            transition={springSnappy}
          />
        </div>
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
function missingLevel(chosen: ThinkingEffort, runs: ThinkingEffort, name: (e: ThinkingEffort) => string, thinks: boolean): string {
  if (!thinks) return `This model doesn’t think — runs at ${name(runs)}.`
  return chosen === 'off' ? `This model always thinks — Off runs at ${name(runs)}.` : `This model has no ${effortLabel(chosen)} — runs at ${name(runs)}.`
}

/**
 * Its content's height, eased: the popover opens upwards from its pill, so whatever under the slider grows or shrinks
 * (Ultra's longer help, its Budget row) would make the slider jump — this way it glides.
 */
function Glide({ children }: { children: ReactNode }): React.JSX.Element {
  const inner = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number>()
  // Clipped only while it moves (the budget's segments and focus rings show whole otherwise).
  const [moving, setMoving] = useState(false)
  useLayoutEffect(() => {
    const el = inner.current
    if (!el) return
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <motion.div
      initial={false}
      animate={height === undefined ? undefined : { height }}
      transition={springSnappy}
      onAnimationStart={() => setMoving(true)}
      onAnimationComplete={() => setMoving(false)}
      className={cn(moving && 'overflow-hidden')}
    >
      <div ref={inner}>{children}</div>
    </motion.div>
  )
}

/** Standard's help (a model that doesn't think, where Ultra is offered). */
const STANDARD_HELP = 'One agent answers as usual.'

/**
 * Ultra / Ultracode on the slider: what the top stop is called and, with a chat to keep it, the budget its workflow
 * runs may spend (`Chat.ultraBudget`, output tokens) and what they've spent so far.
 */
export interface UltraOption {
  kind: UltraKind
  /** null = no limit. */
  budget?: number | null
  spent?: number
  /** Set the budget (absent before there's a chat: the Budget row stays hidden). */
  onBudget?: (n: number | null) => void
  /** Shown at Ultra instead of the Budget row when the chat's engine runs workflows of its own (no budget applies). */
  budgetNote?: string
  /**
   * Standard picked (a model that doesn't think): it isn't a level, so the choice is cleared, not kept as Off — a model
   * that thinks later runs at its recommended level. `useUltra` sets it for a chat; before there's one, the caller
   * clears the pending choice the chat-to-be gets (the composer tray, the Director's / System Director's strips).
   * Absent, `onChange` gets 'off'.
   */
  onStandard?: () => void
}

/** DeepSeek Harness runs its own `workflow` tool: Stitch can't count or cap what those runs spend. */
const DSH_BUDGET_NOTE = 'DeepSeek Harness runs these workflows with its own tool — there’s no budget to set; what they spend shows in the context ring.'

/** Budget choices as Segmented keys. */
const budgetKey = (n: number | null): string => (n ? String(n) : 'none')

/** Under the slider at Ultra: the budget for all of this chat's workflow runs, and what they've spent so far. */
function BudgetRow({ budget, spent, onBudget }: { budget: number | null; spent: number; onBudget: (n: number | null) => void }): React.JSX.Element {
  // A budget set elsewhere (an app tool) that isn't one of the choices still shows, in its place.
  const choices = ULTRA_BUDGETS.includes(budget) ? ULTRA_BUDGETS : [...ULTRA_BUDGETS, budget].sort((a, b) => (a ?? 0) - (b ?? 0))
  const over = !!budget && spent >= budget
  return (
    <div className="mt-2.5 border-t border-line px-1 pt-2.5">
      <div className="flex items-center gap-1.5 pb-2">
        <span className="label-caps">Budget</span>
        <Tooltip content={<span className="block max-w-[240px] leading-snug">The most output tokens all of this chat’s workflow runs may spend together (thinking included). Once it’s spent, runs start no more agents and finish with what they have.</span>}>
          <button type="button" aria-label="About the budget" className="clay-ghost grid size-5 place-items-center rounded-md text-fg-3 hover:text-fg">
            <HelpCircle className="size-3" />
          </button>
        </Tooltip>
        <span className="flex-1" />
        {spent > 0 && (
          <span className={cn('text-[11px] tabular-nums', over ? 'text-warning' : 'text-fg-3')}>
            Spent so far: {formatTokens(spent)}
            {budget ? ` of ${budgetLabel(budget)}` : ''}
          </span>
        )}
      </div>
      <div className="max-md:overflow-x-auto max-md:[scrollbar-width:none]! max-md:[&::-webkit-scrollbar]:hidden">
        <Segmented size="sm" value={budgetKey(budget)} onChange={(k) => onBudget(k === 'none' ? null : Number(k))} items={choices.map((n) => ({ value: budgetKey(n), label: budgetLabel(n) }))} />
      </div>
      {over && <p className="pt-1.5 text-[11px] leading-snug text-warning">The budget is spent — new workflow runs won’t start agents until you raise it.</p>}
    </div>
  )
}

/**
 * The popover's body (also usable inline, e.g. a story's model settings). `value` = the choice as stored (unset =
 * recommended); the slider shows the level it runs at on this model. `footer` sits under a line (the reply limit).
 * `ultra` adds the Ultra / Ultracode stop on top (where agents work) and, at Ultra, its Budget row.
 */
export function EffortPanel({
  value,
  support,
  onChange,
  note,
  footer,
  sliderRef,
  ultra
}: {
  value: ThinkingEffort | undefined
  support: EffortSupport
  onChange: (e: ThinkingEffort) => void
  note?: ReactNode
  footer?: ReactNode
  /** The slider (the popover focuses it when it opens). */
  sliderRef?: Ref<HTMLDivElement>
  ultra?: UltraOption
}): React.JSX.Element {
  const thinks = support.levels.length > 0
  const runs = displayLevel(support, value, !!ultra)
  const isUltra = runs === 'ultra'
  const name = (e: ThinkingEffort): string => levelName(e, ultra?.kind, thinks)
  // Standard clears the chat's choice (unset still shows Standard: `displayLevel`); every other stop is kept as it is.
  const choose = (e: ThinkingEffort): void => {
    if (storedEffort(support, e, !!ultra) === undefined && ultra?.onStandard) ultra.onStandard()
    else onChange(e)
  }
  const level = EFFORT_LEVELS.find((l) => l.id === runs)
  const help = isUltra && ultra ? ultraHelp(ultra.kind) : !thinks && ultra ? STANDARD_HELP : level?.help
  // Ultra thinks at the model's highest level — say so when that isn't Max (or when the model doesn't think at all).
  const top = support.levels[support.levels.length - 1]
  const ultraThinks = !isUltra ? undefined : !thinks ? 'This model doesn’t think — its agents answer straight away.' : top !== 'max' ? `Thinks at ${effortLabel(top)} — this model’s most.` : undefined
  const how = !thinks
    ? 'This model doesn’t think before it answers.'
    : `How much the model thinks before it answers. ${support.how === 'budget' ? 'This model only switches thinking on or off — Stitch stops its thinking at each level’s budget, so lower levels really think less.' : 'Sent to the model as its own thinking setting.'}`
  const about = ultra ? `${how} At the top, ${ultraLabel(ultra.kind)}: the agent also hands the work to many helper agents at once.` : how
  return (
    <div className="w-[340px] max-w-full p-2.5 max-md:w-[calc(100vw-56px)]">
      <div className="flex items-center gap-2 pb-2">
        <span className="text-[13px] font-semibold">Effort</span>
        <span className={cn('text-[13px] font-semibold drop-shadow-[0_0_6px_var(--glow-soft)]', isUltra ? 'text-grad' : 'text-accent')}>{name(runs)}</span>
        <span className="flex-1" />
        <Tooltip content={<span className="block max-w-[240px] leading-snug">{about}</span>}>
          <button type="button" aria-label="About effort" className="clay-ghost grid size-6 place-items-center rounded-md text-fg-3 hover:text-fg">
            <HelpCircle className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      <div className="flex justify-between px-1 pb-1.5 text-[11px] text-fg-3">
        <span>Faster</span>
        <span>Smarter</span>
      </div>
      <EffortSlider ref={sliderRef} levels={effortStops(support, !!ultra)} value={runs} recommended={thinks ? support.recommended : 'off'} onChange={choose} labelOf={name} />
      {/* With Ultra on the slider, what's under it changes height between levels: it glides (`Glide`). */}
      {ultra ? (
        <Glide>
          <p className="px-1 pt-1.5 text-[11.5px] leading-snug text-fg-2">{help}</p>
          {ultraThinks && <p className="px-1 pt-1 text-[11px] leading-snug text-fg-3">{ultraThinks}</p>}
          {value && value !== runs && <p className="px-1 pt-1 text-[11px] leading-snug text-warning">{missingLevel(value, runs, name, thinks)}</p>}
          {note && <p className="px-1 pt-1 text-[11px] leading-snug text-fg-3">{note}</p>}
          <AnimatePresence initial={false}>
            {isUltra && ultra.onBudget && (
              <motion.div key="budget" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
                <BudgetRow budget={ultra.budget ?? null} spent={ultra.spent ?? 0} onBudget={ultra.onBudget} />
              </motion.div>
            )}
            {isUltra && !ultra.onBudget && ultra.budgetNote && (
              <motion.p key="budget-note" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} className="px-1 pt-1 text-[11px] leading-snug text-fg-3">
                {ultra.budgetNote}
              </motion.p>
            )}
          </AnimatePresence>
        </Glide>
      ) : (
        <>
          <p className="px-1 pt-1.5 text-[11.5px] leading-snug text-fg-2">{help}</p>
          {value && value !== runs && <p className="px-1 pt-1 text-[11px] leading-snug text-warning">{missingLevel(value, runs, name, thinks)}</p>}
          {note && <p className="px-1 pt-1 text-[11px] leading-snug text-fg-3">{note}</p>}
        </>
      )}
      {footer && <div className="mt-2.5 border-t border-line px-1 pt-2.5">{footer}</div>}
    </div>
  )
}

const Pill = forwardRef<HTMLButtonElement, { label: string; ultra?: boolean; className?: string }>(function Pill({ label, ultra, className, ...rest }, ref) {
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
      {ultra ? <UnicornGlyph size={14} /> : <Brain className="glow-accent" />}
      <span className={cn(ultra && 'text-grad')}>{label}</span>
      <ChevronDown className="size-3! opacity-60" />
    </motion.button>
  )
})

/**
 * The pill (the level a request runs at) that opens the effort popover — focus lands on the slider, so the arrow keys
 * work at once. With `llm` the popover also sets the model's longest reply (`voice`: the spoken one). Renders nothing
 * for models that don't think — unless `ultra` is offered (Standard / Ultra), where the unicorn stands in for the
 * brain while Ultra is chosen.
 */
export function EffortPill({
  value,
  support,
  onChange,
  className,
  llm,
  voice,
  ultra
}: {
  value: ThinkingEffort | undefined
  support: EffortSupport
  onChange: (e: ThinkingEffort) => void
  className?: string
  llm?: LlmChoice
  voice?: boolean
  ultra?: UltraOption
}): React.JSX.Element | null {
  const slider = useRef<HTMLDivElement>(null)
  if (!support.levels.length && !ultra) return null
  const runs = displayLevel(support, value, !!ultra)
  return (
    <Popover
      side="top"
      align="end"
      onOpenAutoFocus={(e) => {
        e.preventDefault()
        slider.current?.focus()
      }}
      trigger={<Pill label={levelName(runs, ultra?.kind, support.levels.length > 0)} ultra={runs === 'ultra'} className={className} />}
    >
      <EffortPanel value={value} support={support} onChange={onChange} sliderRef={slider} ultra={ultra} footer={llm ? <ReplyLimitRow llm={llm} voice={voice} effort={effectiveEffort(support, runs) ?? runs} /> : undefined} />
    </Popover>
  )
}

// ─── Ultra for a chat ────────────────────────────────────────────────────────

/**
 * A chat's fields changed from the effort popover: through a voice call's copy when one is on this chat. A patch — main
 * may be writing the chat (a harness turn), so never the whole doc; undefined clears a field.
 */
async function patchChat(chatId: ID, patch: Partial<Chat>): Promise<void> {
  const { voicePatch } = await import('@/lib/voice-chat/conversation')
  if (!voicePatch(chatId, (c) => ({ ...c, ...patch }))) await db.patch('chats', chatId, patch)
}

/** A chat's Ultra budget changed (null = no limit: the field is cleared). */
export async function setUltraBudget(chatId: ID, n: number | null): Promise<void> {
  await patchChat(chatId, { ultraBudget: n ?? undefined })
}

/**
 * The Ultra option for an effort pill: for a chat, its kind (Ultracode in code chats — also when its agent has a
 * default folder), budget and what its workflow runs spent, and Standard clearing its effort; before there's a chat,
 * just the kind — from `kind`, else the agent / workspace picked for it.
 */
export function useUltra(chat: Chat | undefined, kind?: UltraKind, pending?: { agentId?: string; workspaceId?: ID }): UltraOption {
  // Spent so far = the budget's ledger: the chat's runs in this window's store (going, or ended before their card or
  // note is in) and what its cards kept of the others.
  const spent = useWorkflows((s) => (chat ? chatLedgerSpend(chat.id, chat.messages, Object.values(s.runs)) : 0))
  const agent = useDoc('agents', kind ? undefined : (chat ? chat.agent?.agentId : pending?.agentId))
  const k = kind ?? ultraKindOf(chat ?? { agent: pending }, agent)
  // (Re-read when the harnesses' status changes: a chat runs on DeepSeek Harness only while it's usable.)
  useAgents((s) => s.status)
  if (!chat) return { kind: k }
  const id = chat.id
  const onStandard = (): void => void patchChat(id, { effort: undefined })
  if (engineFor(chat) === 'dsh') return { kind: k, budgetNote: DSH_BUDGET_NOTE, onStandard }
  return { kind: k, budget: chat.ultraBudget ?? null, spent, onBudget: (n) => void setUltraBudget(id, n), onStandard }
}
