// The see-through theme (Settings → Appearance → Desktop): Windows 11 draws its own material behind a transparent
// page — acrylic (whatever is behind the window, frosted) or mica (the desktop wallpaper's colours, calmer). Older
// Windows and the phone app get the desktop wallpaper itself, blurred, as a stand-in (`sys:backdrop` finds it).
import { app, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import type { BackgroundSettings } from '@shared/types'
import { handle } from './ipc'

/** The window's own colour behind the page (what shows before the page paints). */
export const WINDOW_COLOR = '#0b0a12'

/** Windows 11 22H2 (build 22621) and up draw system backdrops. */
export function backdropSupported(): boolean {
  if (process.platform !== 'win32') return false
  return Number(release().split('.')[2] ?? 0) >= 22621
}

/** The material a background asks for on this PC (none when it isn't the desktop theme or Windows can't draw it). */
export function materialOf(bg: BackgroundSettings | undefined): 'acrylic' | 'mica' | undefined {
  if (bg?.type !== 'desktop' || !backdropSupported()) return undefined
  return bg.material === 'mica' ? 'mica' : 'acrylic'
}

let shown: string | undefined = 'unset'

/** Put the window's material in step with the theme (a transparent window colour lets it through the page). */
export function applyBackdrop(win: BrowserWindow | null | undefined, bg: BackgroundSettings | undefined): void {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return
  const m = materialOf(bg)
  if (m === shown) return
  shown = m
  win.setBackgroundColor(m ? '#00000000' : WINDOW_COLOR)
  if (backdropSupported()) win.setBackgroundMaterial(m ?? 'none')
}

const regValue = (key: string, name: string): Promise<string> =>
  new Promise((resolve) =>
    execFile('reg', ['query', key, '/v', name], { windowsHide: true }, (err, out) => resolve(err ? '' : (new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`, 'i').exec(out)?.[1]?.trim() ?? '')))
  )

/**
 * The picture on this PC's desktop, copied into Stitch's data (the accents are picked from it; phones and older
 * Windows show it in place of the window material). The copy is named by the picture's change time, so a new
 * wallpaper is a new file; earlier copies go.
 */
async function desktopWallpaper(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined
  const chosen = await regValue('HKCU\\Control Panel\\Desktop', 'WallPaper')
  const transcoded = join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper')
  const src = [chosen, transcoded].find((p) => !!p && existsSync(p) && statSync(p).isFile() && statSync(p).size > 0)
  if (!src) return undefined
  const dir = join(app.getPath('userData'), 'desktop-wallpaper')
  mkdirSync(dir, { recursive: true })
  const ext = /\.(png|jpe?g|bmp|webp|gif)$/i.exec(src)?.[0]?.toLowerCase() ?? '.jpg'
  const name = `wallpaper-${Math.round(statSync(src).mtimeMs)}-${statSync(src).size}${ext}`
  const out = join(dir, name)
  if (!existsSync(out)) {
    copyFileSync(src, out)
    for (const old of readdirSync(dir)) if (old !== name) rmSync(join(dir, old), { force: true })
  }
  return out
}

export function registerBackdrop(): void {
  handle('sys:backdrop', async () => ({ supported: backdropSupported(), wallpaper: await desktopWallpaper().catch(() => undefined) }))
}
