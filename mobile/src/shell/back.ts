// Android back button (and the iPhone's swipe from the left edge): closes the top-most sheet/dialog first, then
// walks back through pages.
import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { StitchDevice } from '@mobile/device/plugin'

const stack: (() => void)[] = []

/** Register something the back button should close; returns the unregister function. */
export function pushBack(close: () => void): () => void {
  stack.push(close)
  return () => {
    const i = stack.lastIndexOf(close)
    if (i >= 0) stack.splice(i, 1)
  }
}

function openRadixLayer(): boolean {
  return !!document.querySelector('[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [data-radix-popper-content-wrapper]')
}

/** The iPhone's edge swipe: on for the phone shell, off on tablets (the dock lives on the left edge there). */
export function setBackGesture(on: boolean): void {
  if (Capacitor.getPlatform() !== 'ios') return
  void StitchDevice.setBackGesture({ on }).catch(() => {})
}

export function installBackButton(): void {
  if (!Capacitor.isNativePlatform()) return
  if (Capacitor.getPlatform() === 'ios') {
    // Nothing to minimize to on iOS: at the start page the swipe just does nothing. Phones have it from the start
    // (the connect screen too); the tablet shell turns it off while it's up.
    void StitchDevice.addListener('back', () => goBack(history.length > 1, false))
    setBackGesture(!window.matchMedia('(min-width: 600px) and (min-height: 600px)').matches)
    return
  }
  void App.addListener('backButton', ({ canGoBack }) => goBack(canGoBack, true))
}

function goBack(canGoBack: boolean, minimize: boolean): void {
  const top = stack[stack.length - 1]
  if (top) {
    top()
    return
  }
  // Radix dialogs/menus close on Escape.
  if (openRadixLayer()) {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    return
  }
  const hash = location.hash.replace(/^#/, '') || '/'
  if (hash !== '/' && (canGoBack || history.length > 1)) history.back()
  else if (hash !== '/') location.hash = '#/'
  else if (minimize) void App.minimizeApp()
}
