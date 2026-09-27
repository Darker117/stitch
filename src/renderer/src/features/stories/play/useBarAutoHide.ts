// Reading back through the story slides the turn bar away; scrolling down,
// reaching the end or a new passage brings it back. It never hides while
// the input is focused or holds a draft, while a turn is being written, or
// when the player keeps the input sticky.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

/** Distance from the end that counts as "at the bottom" (matches the auto-scroll pin). */
const BOTTOM = 140
/** Scroll this far up (px, in one direction) before the bar goes… */
const HIDE_AFTER = 36
/** …and this far down before it returns. */
const SHOW_AFTER = 18

export function useBarAutoHide({
  scroller,
  enabled,
  hold,
  reveal
}: {
  scroller: RefObject<HTMLElement | null>
  /** Off with the sticky input (or outside play). */
  enabled: boolean
  /** Input focused, a draft typed, the turn input open or a turn running: keep the bar. */
  hold: boolean
  /** Changes whenever something should bring the bar back (a new passage). */
  reveal: unknown
}): { hidden: boolean; onScroll: () => void } {
  const [away, setAway] = useState(false)
  const last = useRef<number | null>(null)
  const run = useRef(0)
  const holdRef = useRef(hold)
  holdRef.current = hold || !enabled

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const top = el.scrollTop
    const prev = last.current ?? top
    last.current = top
    const delta = top - prev
    if (el.scrollHeight - top - el.clientHeight < BOTTOM) {
      run.current = 0
      setAway(false)
      return
    }
    if (!delta) return
    // Count distance travelled in one direction; a change of direction starts over.
    run.current = Math.sign(delta) === Math.sign(run.current) ? run.current + delta : delta
    if (run.current <= -HIDE_AFTER && !holdRef.current) setAway(true)
    else if (run.current >= SHOW_AFTER) setAway(false)
  }, [scroller])

  // Anything that holds the bar, or a new passage, resets it to shown.
  useEffect(() => {
    if (hold || !enabled) setAway(false)
  }, [hold, enabled])
  useEffect(() => {
    run.current = 0
    setAway(false)
  }, [reveal])

  return { hidden: away && enabled && !hold, onScroll }
}
