// The launch animation — the user's "logo ripple" reference, as on the desktop dock's brand. Tapping the app icon
// opens on the same dark as Android's splash (its icon is blank, so nothing pops in first); the mark ripples in at the
// middle of the screen and slides over while the wordmark wipes in. It mounts from main.tsx in a root of its own and
// starts once the app's code has loaded (parsing it mid-ripple froze the disc on a Pixel 8a). Once the app is ready
// it is mounted underneath; the lockup holds until the top bar has drawn, then flies onto the top bar's logo (which
// takes over without a ripple of its own) while the dark fades away.
import { useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { create } from 'zustand'
import { LogoReveal } from '@/components/shell/logo'
import { Loader } from '@/components/ui/loader'
import { ease } from '@/lib/motion'

/** Set once the launch animation has played, so the top bar's logo doesn't ripple a second time. */
export const launch = { played: false }

/** Between the intro and boot.tsx's Root: Root says when to leave, the intro says when it's revealed / done. */
export const useLaunch = create<{
  /** The reveal is over (the lockup is whole). */
  revealed: boolean
  /** The app (or the connect screen) is mounted underneath and can take over. */
  leave: boolean
  /** Still waiting for the PC: the loader shows under the lockup. */
  connecting: boolean
  /** Gone: the app is on its own. */
  done: boolean
  /** The app's code has loaded and rendered: the ripple starts now, so parsing it doesn't stall the animation. */
  go: boolean
}>(() => ({ revealed: false, leave: false, connecting: false, done: false, go: false }))

/** Before the ripple starts: the WebView is already painted dark, so only a beat (the desktop window waits 0.4 s). */
const LEAD = 0.15
/** The reveal is over: the lead, the ripple, the mark's slide and the wordmark's wipe (logo.tsx LogoReveal). */
const REVEALED_MS = LEAD * 1000 + 1950
/** The top bar's lockup (26 / 14 / 6) scaled up, so the flight lands on it exactly. */
const MARK = 72
const WORD = (MARK * 14) / 26
const GAP = (MARK * 6) / 26
/** Android's splash and the WebView's background (capacitor.config, res/values/colors.xml). */
const LAUNCH_BG = '#07060b'

const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()))

/** The top bar's mark, once the app has drawn it (up to `ms`). */
async function topBarMark(ms: number): Promise<DOMRect | null> {
  const until = performance.now() + ms
  while (performance.now() < until) {
    const r = document.querySelector('[data-launch-target] svg')?.getBoundingClientRect()
    if (r && r.height > 0) return r
    await nextFrame()
  }
  return null
}

function LaunchIntro({ onGone }: { onGone: () => void }): React.JSX.Element {
  const still = !!useReducedMotion()
  const go = useLaunch((s) => s.go)
  const revealed = useLaunch((s) => s.revealed)
  const leave = useLaunch((s) => s.leave)
  const connecting = useLaunch((s) => s.connecting)
  const scope = useRef<HTMLDivElement>(null)
  const lockup = useRef<HTMLDivElement>(null)

  // Start anyway if the app's code is slow to arrive.
  useEffect(() => {
    const t = setTimeout(() => useLaunch.setState({ go: true }), 1500)
    return () => clearTimeout(t)
  }, [])

  useEffect(() => {
    if (!go) return
    const t = setTimeout(() => useLaunch.setState({ revealed: true }), still ? 500 : REVEALED_MS)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go])

  useEffect(() => {
    if (!leave) return
    let gone = false
    void (async () => {
      // The app is mounting underneath: hold the lockup until its top bar is on screen. The two frames wait out the
      // app's first paint — started any sooner, the flight stalls behind it (a Pixel 8a needs a second or two to raster
      // the glass; faster phones much less).
      const to = await topBarMark(4000)
      await nextFrame()
      await nextFrame()
      const el = lockup.current
      const bg = scope.current?.querySelector<HTMLElement>('[data-launch-bg]')
      if (!el || !bg || gone) return
      // Native animations: the compositor runs them, so whatever the app still does on the main thread doesn't stall them.
      const fade = bg.animate({ opacity: [1, 0] }, { duration: 600, delay: 120, easing: 'cubic-bezier(0.33, 0, 0.2, 1)', fill: 'forwards' }).finished
      const from = el.querySelector('svg')?.getBoundingClientRect()
      const target = to && document.querySelector('[data-launch-target] svg')?.getBoundingClientRect()
      if (from && target && target.height > 0 && !still) {
        const box = el.getBoundingClientRect()
        const fx = from.left + from.width / 2
        const fy = from.top + from.height / 2
        // Scale about the mark's centre, then carry that centre onto the top bar mark's; it hands over to the real logo
        // while it settles (fading over the last stretch), so the two never sit doubled.
        el.style.transformOrigin = `${fx - box.left}px ${fy - box.top}px`
        const end = `translate(${target.left + target.width / 2 - fx}px, ${target.top + target.height / 2 - fy}px) scale(${target.height / from.height})`
        const fly = el.animate({ transform: ['none', end] }, { duration: 720, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', fill: 'forwards' }).finished
        const out = el.animate({ opacity: [1, 1, 0], offset: [0, 0.8, 1] }, { duration: 720, fill: 'forwards' }).finished
        await Promise.all([fly, out])
      } else {
        await el.animate({ opacity: [1, 0], transform: ['none', 'scale(1.04)'], filter: ['none', 'blur(6px)'] }, { duration: 450, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' }).finished
      }
      await fade
      if (gone) return
      useLaunch.setState({ done: true })
      onGone()
    })()
    return () => {
      gone = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leave])

  return (
    <div ref={scope} className={leave ? 'pointer-events-none fixed inset-0 z-[300]' : 'fixed inset-0 z-[300]'} aria-hidden>
      <div data-launch-bg className="absolute inset-0" style={{ background: LAUNCH_BG }} />
      <div className="absolute inset-0 grid place-items-center">
        <div className="relative">
          <div ref={lockup} className="flex">
            {go && <LogoReveal size={MARK} wordHeight={WORD} gap={GAP} lead={LEAD} />}
          </div>
          <AnimatePresence>
            {revealed && connecting && !leave && (
              <motion.div
                className="absolute top-full left-1/2 mt-12 -translate-x-1/2"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.4, delay: 0.3, ease }}
              >
                <Loader size={40} label="Connecting to your PC" />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}

/** Lets the ripple start: called once the app's root has rendered (boot.tsx). */
export function launchGo(): void {
  requestAnimationFrame(() => requestAnimationFrame(() => useLaunch.setState({ go: true })))
}

/** Starts the launch animation in a root of its own (main.tsx, before the app's code has loaded). */
export function mountLaunch(): void {
  launch.played = true
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  root.render(
    <LaunchIntro
      onGone={() => {
        // After this render: unmounting a root from inside its own effect isn't allowed.
        setTimeout(() => {
          root.unmount()
          host.remove()
        })
      }}
    />
  )
}
