// The desktop window (set by index.ts). Things that must happen in exactly one renderer — app tool calls from
// agent harnesses — go to it rather than to every window (`emit` also reaches phones).
import type { BrowserWindow } from 'electron'

let win: BrowserWindow | null = null

export function setAppWindow(w: BrowserWindow | null): void {
  win = w
}

export function appWindow(): BrowserWindow | null {
  return win && !win.isDestroyed() ? win : null
}
