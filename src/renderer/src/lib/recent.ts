// Long lists that open on their latest stretch and grow upwards as you scroll (chats, stories).
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/**
 * A long list opens on its latest stretch (a chat's transcript, a story's passages): a 400-message chat rendered every
 * message before it could show (seconds on a phone). The items before the last `recent` come in a stretch at a time
 * as the top of the list scrolls near (put `top` on an element before the first item shown), and the scroll
 * position stays on what you were reading. `key` (the chat, the story) starts it over. Returns the first item shown.
 */
export function useRecent(count: number, key?: string, recent = 40): { start: number; top: RefObject<HTMLDivElement | null> } {
  // Frozen once there are items, so new ones coming in don't push older ones out from under you.
  const [from, setFrom] = useState<{ key?: string; start: number } | null>(null)
  // (A list that got shorter — a reply undone, history edited — starts over from its latest stretch.)
  const kept = from && from.key === key && from.start < count
  const start = kept ? from.start : Math.max(0, count - recent)
  useEffect(() => {
    if (count && !kept) setFrom({ key, start: Math.max(0, count - recent) })
  }, [count, key, kept, recent])
  const top = useRef<HTMLDivElement>(null)
  const keep = useRef<{ el: HTMLElement; fromBottom: number } | null>(null)
  useEffect(() => {
    const el = top.current
    if (!el || start <= 0) return
    let scroller: HTMLElement | null = null
    for (let p = el.parentElement; p; p = p.parentElement) {
      const y = getComputedStyle(p).overflowY
      if (y === 'auto' || y === 'scroll') {
        scroller = p
        break
      }
    }
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e?.isIntersecting || !scroller) return
        keep.current = { el: scroller, fromBottom: scroller.scrollHeight - scroller.scrollTop }
        setFrom({ key, start: Math.max(0, start - recent) })
      },
      { root: scroller, rootMargin: '1200px 0px 0px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [start, key, recent])
  // Earlier blocks went in above: stay on the same messages (WebKit has no scroll anchoring of its own).
  useLayoutEffect(() => {
    const k = keep.current
    if (!k) return
    keep.current = null
    k.el.scrollTop = k.el.scrollHeight - k.fromBottom
  }, [start])
  return { start, top }
}
