// Where this renderer runs: the Electron desktop app, or the Stitch phone app (a remote for the PC
// that reuses these same pages over its connection — see `mobile/` in this repo).
import { useSyncExternalStore } from 'react'

/**
 * Running inside the Stitch phone app. Its build says so (`__STITCH_PHONE__`): the phone bridge's own imports reach
 * this module before `window.stitch` is set, so reading that alone made it false in the whole phone app.
 */
export const isPhone: boolean = (typeof __STITCH_PHONE__ !== 'undefined' && !!__STITCH_PHONE__) || (typeof window !== 'undefined' && !!window.stitch?.phone)

let key: string | undefined
/** This device's own id (the PC's window, a phone or tablet app), kept across restarts. */
export function deviceKey(): string {
  if (key) return key
  try {
    key = localStorage.getItem('stitch.deviceKey') ?? undefined
    if (!key) {
      key = `d${Math.random().toString(36).slice(2, 12)}`
      localStorage.setItem('stitch.deviceKey', key)
    }
  } catch {
    key = key ?? `d${Math.random().toString(36).slice(2, 12)}`
  }
  return key
}

const compactQuery = '(max-width: 767px)'

function subscribe(cb: () => void): () => void {
  const mq = window.matchMedia(compactQuery)
  mq.addEventListener('change', cb)
  return () => mq.removeEventListener('change', cb)
}

/** Narrow (phone-width) layout. Prefer Tailwind `max-md:` classes; use this when structure must change. */
export function useCompact(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(compactQuery).matches, () => false)
}

/** Touch-first device (no hover): hover-only affordances should stay visible. */
export const isTouch: boolean = typeof window !== 'undefined' && window.matchMedia?.('(hover: none)').matches
