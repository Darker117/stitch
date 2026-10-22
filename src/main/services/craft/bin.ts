// Where ArtCraft's engines are: an update Stitch installed and tested (`<userData>/craft/<app>/current.json`), else the
// copy bundled with the app (`resources/craft/<app>`, `npm run craft`), else — dev only — STITCH_FILMCRAFT_BIN /
// STITCH_EFFECTCRAFT_BIN. Each runs with its own data folders under userData (presets, auto-saves), never the user's.
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CraftApp } from '@shared/craft'

export const EXE: Record<CraftApp, string> = { filmcraft: 'filmcraft-cli.exe', effectcraft: 'effectcraft-cli.exe' }
export const REPO: Record<CraftApp, string> = { filmcraft: 'storytold/filmcraft', effectcraft: 'storytold/effectcraft' }

export const craftHome = (): string => join(app.getPath('userData'), 'craft')
export const appHome = (a: CraftApp): string => join(craftHome(), a)

/** The bundled copy's folder. */
function bundledDir(a: CraftApp): string | undefined {
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'craft', a)] : [join(app.getAppPath(), 'resources', 'craft', a), join(__dirname, '../../resources/craft', a)]
  return dirs.find((d) => existsSync(join(d, EXE[a])))
}

function bundledVersion(): Record<string, { version?: string }> {
  for (const d of app.isPackaged ? [join(process.resourcesPath, 'craft')] : [join(app.getAppPath(), 'resources', 'craft')]) {
    try {
      return JSON.parse(readFileSync(join(d, 'VERSION.json'), 'utf8')) as Record<string, { version?: string }>
    } catch {
      // not built
    }
  }
  return {}
}

export interface CraftBin {
  exe: string
  version?: string
  source: 'bundled' | 'updated' | 'dev'
}

/** What `current.json` names, when its exe is there. */
export function updatedBin(a: CraftApp): CraftBin | undefined {
  try {
    const cur = JSON.parse(readFileSync(join(appHome(a), 'current.json'), 'utf8')) as { version: string; exe: string }
    if (cur.exe && existsSync(cur.exe)) return { exe: cur.exe, version: cur.version, source: 'updated' }
  } catch {
    // none
  }
  return undefined
}

export function bundledBin(a: CraftApp): CraftBin | undefined {
  const d = bundledDir(a)
  return d ? { exe: join(d, EXE[a]), version: bundledVersion()[a]?.version, source: 'bundled' } : undefined
}

/** The engine to run: dev override, a tested update newer than the bundle, else the bundle. */
export function craftBin(a: CraftApp): CraftBin | undefined {
  const dev = process.env[a === 'filmcraft' ? 'STITCH_FILMCRAFT_BIN' : 'STITCH_EFFECTCRAFT_BIN']
  if (dev && !app.isPackaged && existsSync(dev)) return { exe: dev, source: 'dev' }
  const updated = updatedBin(a)
  const bundled = bundledBin(a)
  if (updated && (!bundled?.version || newer(updated.version, bundled.version) >= 0)) return updated
  return bundled ?? updated
}

/** -1 / 0 / 1: a vs b as dotted versions. */
export function newer(a: string | undefined, b: string | undefined): number {
  const pa = (a ?? '0').replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0)
  const pb = (b ?? '0').replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

/** The environment an engine runs in: its own config / data folders (never the user's own ArtCraft settings). */
export function craftEnv(a: CraftApp): NodeJS.ProcessEnv {
  const data = join(appHome(a), 'data')
  mkdirSync(data, { recursive: true })
  return {
    ...process.env,
    ...(a === 'filmcraft' ? { FILMCRAFT_CONFIG_DIR: data, FILMCRAFT_DATA_DIR: data } : { EFFECTCRAFT_CONFIG_DIR: data })
  }
}

export const dataDir = (a: CraftApp): string => join(appHome(a), 'data')
