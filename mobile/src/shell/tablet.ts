// Tablet or phone: a screen whose shorter side is at least 600 px (Android's own tablet class, sw600dp) gets the
// PC's chrome — the dock, the brand in a title band, the Director window — instead of the phone's tab bar. Decided
// by the shorter side so turning the device never swaps the shell; pages still pick their own layout by width.
import { useSyncExternalStore } from 'react'

const TABLET = '(min-width: 600px) and (min-height: 600px)'

function subscribe(cb: () => void): () => void {
  const mq = window.matchMedia(TABLET)
  mq.addEventListener('change', cb)
  return () => mq.removeEventListener('change', cb)
}

export function useTablet(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(TABLET).matches, () => false)
}
