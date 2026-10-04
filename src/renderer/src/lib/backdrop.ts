// The see-through theme in the renderer (Settings → Appearance → Desktop): whether this window really shows Windows
// 11's material behind the page (`sys:backdrop`, asked once), and the desktop wallpaper for accents / the stand-in.
import { create } from 'zustand'
import type { BackgroundSettings } from '@shared/types'
import { invoke } from './api'
import { isPhone } from './platform'

interface BackdropState {
  /** null = not asked yet. */
  supported: boolean | null
  wallpaper?: string
}

export const useBackdrop = create<BackdropState>(() => ({ supported: null }))

let asked = false

/** Ask once whether this PC draws the material (phones never do: they show the PC's wallpaper instead). */
export function loadBackdrop(): void {
  if (asked) return
  asked = true
  if (isPhone) {
    useBackdrop.setState({ supported: false })
    return
  }
  void invoke('sys:backdrop').then(
    (r) => useBackdrop.setState({ supported: r.supported, wallpaper: r.wallpaper }),
    () => useBackdrop.setState({ supported: false })
  )
}

/** The desktop wallpaper as it is now (it may have changed since Stitch started). */
export async function desktopWallpaper(): Promise<string | undefined> {
  if (isPhone) return useBackdrop.getState().wallpaper
  const r = await invoke('sys:backdrop').catch(() => undefined)
  if (r) useBackdrop.setState({ supported: r.supported, wallpaper: r.wallpaper })
  return r?.wallpaper
}

/** Is the page see-through right now: the desktop theme on a PC whose Windows draws the material. */
export function seeThrough(bg: BackgroundSettings, supported: boolean | null = useBackdrop.getState().supported): boolean {
  return bg.type === 'desktop' && supported === true && !isPhone
}
