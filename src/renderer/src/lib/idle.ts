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
/** The decorative loops rest: idle, or asked to stay calm while someone looks (a hot phone — `setCalm`). */
let decor = false
const calm = new Set<string>()
const listeners = new Set<() => void>()

function update(): void {
  const next = !active || document.hidden
  const rest = next || calm.size > 0
  if (next === idle && rest === decor) return
  idle = next
  decor = rest
  // CSS rests only decoration on it, so calm counts there too; `isIdle()` stays "nobody's looking".
  document.documentElement.dataset.idle = rest ? 'true' : 'false'
  listeners.forEach((fn) => fn())
}

/**
 * Rest the decorative loops even while someone looks (`reason` names who asks — the phone app while it runs hot).
 * Only decoration: what depends on whether anyone is looking (`isIdle`) doesn't change.
 */
export function setCalm(reason: string, on: boolean): void {
  if (on) calm.add(reason)
  else calm.delete(reason)
  if (typeof document !== 'undefined') update()
}

/** Decoration rests now (idle, or calm). */
export function decorResting(): boolean {
  return decor
}

/** True while decoration rests (re-renders when that changes). */
export function useDecorRest(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => decor,
    () => false
  )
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
/** The parts busy right now (the phone keeps its link to the PC open in the background while one of them is). */
export function busyParts(): string[] {
  return [...parts].filter(([, b]) => b).map(([p]) => p)
}

export function setBusy(part: string, busy: boolean): void {
  parts.set(part, busy)
  const any = [...parts.values()].some(Boolean)
  if (isPhone || any === lastBusy) return
  lastBusy = any
  void invoke('app:busy', any).catch(() => {})
}
