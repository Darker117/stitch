// Is anyone looking? The window is idle when it isn't the active window or is hidden / minimised. Idle, the
// decorative loops rest — the background's drifting light, the logo's foil, glowing borders, the switches' foil
// (`html[data-idle='true']` in styles.css, `useIdle` in components) — so Stitch costs nothing while you work in
// another app. Loaders and progress keep moving. The desktop window also tells main when it's busy (a voice call,
// an agent turn, renders, a radio waiting on its next song) so a minimised or tray-hidden window throttles only
// when nothing in it needs to run (`app:busy`, main `applyThrottle`).
import { useSyncExternalStore } from 'react'
import { invoke, on } from '@/lib/api'
import { isPhone } from '@/lib/platform'

let active = typeof document === 'undefined' ? true : document.hasFocus()
let idle = false
const listeners = new Set<() => void>()

function update(): void {
  const next = !active || document.hidden
  if (next === idle) return
  idle = next
  document.documentElement.dataset.idle = idle ? 'true' : 'false'
  listeners.forEach((fn) => fn())
}

let installed = false

/** Start following the window (once, from the shell). */
export function installIdle(): void {
  if (installed || typeof document === 'undefined') return
  installed = true
  // Main says when the window is active (a frame inside the page taking focus doesn't count); a phone app's page
  // is active while it's shown.
  if (!isPhone) on('app:windowActive', (a) => {
    active = a
    update()
  })
  else active = true
  window.addEventListener('focus', () => {
    active = true
    update()
  })
  document.addEventListener('visibilitychange', update)
  update()
}

export function isIdle(): boolean {
  return idle
}

/** Follow idle changes outside React; returns the unsubscribe. */
export function onIdleChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** True while nobody's looking (re-renders when that changes). */
export function useIdle(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => idle,
    () => false
  )
}

let lastBusy: boolean | undefined
const parts = new Map<string, boolean>()

/**
 * Something in the window must keep running at full speed while it's minimised / in the tray (`part` names who:
 * the shell's watch over calls, turns and renders; the AI radio). Main hears the sum.
 */
export function setBusy(part: string, busy: boolean): void {
  parts.set(part, busy)
  const any = [...parts.values()].some(Boolean)
  if (isPhone || any === lastBusy) return
  lastBusy = any
  void invoke('app:busy', any).catch(() => {})
}
