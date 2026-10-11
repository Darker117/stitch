// Long grids that show their items a page at a time while you scroll: a library of thousands put every thumbnail on
// the page at once and froze it (on phones for minutes). The first `first` show at once; the next `page` come in as
// the end of the list gets within a screen or so of the view. `reset` (a key made of the filters, the tab) starts it
// over.
import { useEffect, useRef, useState, type RefObject } from 'react'

/** The nearest ancestor that scrolls vertically (the intersection root), or null for the viewport. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY
    if (y === 'auto' || y === 'scroll') return p
  }
  return null
}

export function usePaged(total: number, { first, page, reset }: { first: number; page: number; reset: string }): { shown: number; more: RefObject<HTMLDivElement | null> } {
  const [shown, setShown] = useState(first)
  const more = useRef<HTMLDivElement>(null)
  useEffect(() => setShown(first), [reset, first])
  useEffect(() => {
    const el = more.current
    if (!el || shown >= total) return
    const io = new IntersectionObserver(([e]) => e?.isIntersecting && setShown((n) => n + page), { root: scrollParent(el), rootMargin: '1500px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [shown, total, page])
  return { shown: Math.min(shown, total), more }
}
