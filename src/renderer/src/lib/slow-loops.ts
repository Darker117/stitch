// Slow decorative loops on one shared, gentle clock.
//
// The ambient loops — the background's drifting light, the logo's foil, a story's drifting backdrop, the Take a turn
// glow, the switches' foil, placeholder art drifting, the phone's breathing LEDs — move a few pixels a second. Left to
// the browser they run at the display's rate, so every page drew 60–120 frames a second while nothing happened, each
// frame re-blurring every glass panel above the moving light (measured on a phone-sized page: 60 fps idle, the page's
// main thread recalculating style 60–120 times a second). Stepped together from one clock at 15–30 frames a second they
// look the same — each step moves them a fraction of a pixel — and the page draws a quarter as often or less.
//
// CSS loops are taken over by animation name (`SLOW`): when one starts, its animation is paused and its time is set
// on every tick. JS loops (`useSlowLoop`) get the clock's seconds. The clock only runs while something it drives is on
// screen, and it rests while the window is idle (`lib/idle`): the loops stay where they are, as the CSS rule for idle
// windows did. Reduced motion: nothing is taken over (the loops' own reduced-motion rules apply).
import { useEffect, useRef, type RefObject } from 'react'
import { decorResting, onIdleChange } from './idle'

/** CSS animation names this clock drives, and the frame rate each needs to look exactly as before. */
const SLOW: Record<string, number> = {
  // the sunset background's light (components/shell/background.tsx): ~2–5 px a second
  'sg-drift-a': 15,
  'sg-drift-b': 15,
  'sg-drift-c': 15,
  // a story's blurred backdrop (features/stories/PlayScreen.tsx) and placeholder art (components/art.tsx MeshArt)
  'st-drift': 15,
  'mesh-drift': 15,
  // the Take a turn button's glow pulse (features/stories/play/bits.tsx): under half a pixel a step
  'st-glow': 15,
  // the switches' foil (.holo-foil): its sheen crosses a switch in a second or so
  'holo-foil': 30,
  // the focused box's turning light (.glow-turn: a turn in 5 s) — the home page's message box is focused from the
  // start, and at the display's rate (165 Hz here) it kept the GPU re-blurring the glass above it all the time. Its
  // light sweeps a wide box's edge at ~250 px a second, so 60 (30 stepped visibly)
  'glow-turn': 60,
  // the phone's status LEDs (mobile.css .phone-led)
  'phone-breathe': 15,
  // status dots (Tailwind's animate-ping / animate-pulse: an online dot, Recording…, a working row): at a 120 Hz
  // phone's rate they kept the whole screen redrawing; a ring growing over 1–2 s needs no more than these
  ping: 30,
  pulse: 20,
  // waiting loops (styles.css): a glow breathing behind a logo while something loads or connects, the logo bobbing,
  // a drifting glow on a loading screen, the typing dots while a reply is written
  'glow-breathe': 20,
  'mark-bob': 20,
  'drift-glow': 15,
  'typing-dot': 30
}

interface Css {
  anim: Animation
  el: Element
  /** Its time (ms) minus the clock's when it was taken over. */
  offset: number
  fps: number
  visible: boolean
  /** When it's next stepped (ms): each loop moves at its own rate, all on the same ticks. */
  due: number
}

interface Js {
  el: Element
  fps: number
  visible: boolean
  due: number
  step: (t: number) => void
}

const css = new Set<Css>()
const js = new Set<Js>()
const byEl = new Map<Element, Set<Css | Js>>()
const taken = new WeakSet<Animation>()
/** Seconds the clock has run (it doesn't move while the window is idle or hidden). */
let clock = 0
let last = 0
let timer: ReturnType<typeof setTimeout> | null = null
let io: IntersectionObserver | null = null

const reduced = (): boolean => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
const resting = (): boolean => decorResting() || document.hidden

function observe(el: Element, entry: Css | Js): void {
  let set = byEl.get(el)
  if (!set) {
    byEl.set(el, (set = new Set()))
    io?.observe(el)
  }
  set.add(entry)
}

function forget(el: Element, entry: Css | Js): void {
  const set = byEl.get(el)
  if (!set) return
  set.delete(entry)
  if (!set.size) {
    byEl.delete(el)
    io?.unobserve(el)
  }
}

/** Take a CSS animation over (once). */
function take(anim: Animation): void {
  const name = (anim as CSSAnimation).animationName
  const fps = name ? SLOW[name] : undefined
  if (!fps || taken.has(anim)) return
  const el = (anim.effect as KeyframeEffect | null)?.target
  if (!el) return
  taken.add(anim)
  const time = typeof anim.currentTime === 'number' ? anim.currentTime : 0
  anim.pause()
  const entry: Css = { anim, el, offset: time - clock * 1000, fps, visible: true, due: 0 }
  css.add(entry)
  observe(el, entry)
  kick()
}

function interval(): number {
  let fps = 0
  for (const e of css) if (e.visible && e.fps > fps) fps = e.fps
  for (const e of js) if (e.visible && e.fps > fps) fps = e.fps
  return fps ? 1000 / fps : 0
}

/** Its next step: on average `fps` a second, whatever the ticks' own rate (the fastest loop on screen sets that). */
function due(e: { due: number; fps: number }, now: number): number {
  const period = 1000 / e.fps
  return Math.max(e.due + period, now + period / 2)
}

function tick(): void {
  timer = null
  if (resting()) return
  const now = performance.now()
  clock += Math.min(250, now - last) / 1000
  last = now
  // Ticks land a little early or late: a loop due within half a tick is stepped now.
  const at = now + interval() / 2
  for (const e of css) {
    // Gone: its element left the page, or its class / animation changed (a new one is taken over when it starts).
    if (e.anim.playState === 'idle' || !e.el.isConnected) {
      css.delete(e)
      forget(e.el, e)
      continue
    }
    if (e.visible && at >= e.due) {
      e.anim.currentTime = clock * 1000 + e.offset
      e.due = due(e, now)
    }
  }
  for (const e of js) {
    if (!e.visible || at < e.due) continue
    e.step(clock)
    e.due = due(e, now)
  }
  schedule()
}

function schedule(): void {
  if (timer || resting()) return
  const ms = interval()
  if (!ms) return
  timer = setTimeout(tick, ms)
}

/** Something new to drive, came on screen, or the window woke up: run (again) from now. */
function kick(): void {
  if (timer) return
  last = performance.now()
  schedule()
}

/** Loops that started while the clock wasn't listening (e.g. mounted in an idle window). */
function sweep(): void {
  if (typeof document.getAnimations !== 'function') return
  for (const a of document.getAnimations()) take(a)
}

let installed = false

/** Start the clock's watch (once, from the shell, after `installIdle`). */
export function installSlowLoops(): void {
  if (installed || typeof document === 'undefined' || reduced()) return
  installed = true
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver((entries) => {
      for (const en of entries) for (const e of byEl.get(en.target) ?? []) e.visible = en.isIntersecting
      kick()
    })
  }
  document.addEventListener(
    'animationstart',
    (e) => {
      if (!SLOW[e.animationName] || !(e.target instanceof Element)) return
      for (const a of e.target.getAnimations()) if ((a as CSSAnimation).animationName === e.animationName) take(a)
    },
    true
  )
  const wake = (): void => {
    if (resting()) return
    sweep()
    kick()
  }
  onIdleChange(wake)
  document.addEventListener('visibilitychange', wake)
  sweep()
}

/**
 * A JS loop on the clock: `step(t)` gets the clock's seconds `fps` times a second while `el` is on screen and the
 * window isn't idle (steps of several loops land on the same ticks, so they share frames). Returns the unsubscribe.
 * Reduced motion: never stepped.
 */
export function addSlowLoop(el: Element, step: (t: number) => void, fps: number): () => void {
  if (reduced()) return () => {}
  const entry: Js = { el, fps, visible: true, due: 0, step }
  js.add(entry)
  observe(el, entry)
  entry.step(clock)
  kick()
  return () => {
    js.delete(entry)
    forget(el, entry)
  }
}

/** `addSlowLoop` for a component: `on: false` (reduced motion, a still variant) leaves it alone. */
export function useSlowLoop(ref: RefObject<Element | null>, step: (t: number) => void, fps: number, on = true): void {
  const fn = useRef(step)
  fn.current = step
  useEffect(() => {
    const el = ref.current
    if (!on || !el) return
    return addSlowLoop(el, (t) => fn.current(t), fps)
  }, [ref, fps, on])
}
