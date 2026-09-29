// Every model file in every models folder of this PC (the same roots and names ComfyUI uses), with
// size and mtime, plus the drives they live on. A node answers the main's `models.inventory` with it;
// the main compares it with its own list (cluster/models.ts).
import { existsSync } from 'node:fs'
import { readdir, stat, statfs } from 'node:fs/promises'
import { dirname, parse, resolve } from 'node:path'
import type { PcDrive, PcModelFile } from '@shared/cluster-models'
import { LAYOUT, MODEL_EXT, modelBases, modelRoots, modelsHome } from '../services/models/home'

export interface FoundModel extends PcModelFile {
  path: string
}

const PART = /\.part$/i
/** `<model>.part`: an interrupted copy or download. */
export const isPartName = (n: string): boolean => PART.test(n) && MODEL_EXT.test(n.replace(PART, ''))

async function walk(dir: string, prefix: string, depth: number, out: { path: string; name: string }[]): Promise<void> {
  // Same depth as ComfyUI's listing through scanModelsDir (four levels).
  if (depth > 3) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!e.name.startsWith('.')) await walk(resolve(dir, e.name), `${prefix}${e.name}/`, depth + 1, out)
    } else if (e.isFile() && (MODEL_EXT.test(e.name) || isPartName(e.name))) out.push({ path: resolve(dir, e.name), name: prefix + e.name })
  }
}

/** Model files (and interrupted `.part`s) in every models folder Stitch knows on this PC. */
export async function scanModelFiles(): Promise<FoundModel[]> {
  const out: FoundModel[] = []
  const seen = new Set<string>()
  for (const root of modelRoots()) {
    if (!(root.folder in LAYOUT) || !existsSync(root.dir)) continue
    const found: { path: string; name: string }[] = []
    await walk(root.dir, '', 0, found)
    for (const f of found) {
      const key = f.path.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      try {
        const st = await stat(f.path)
        const partial = isPartName(f.name)
        out.push({ path: f.path, folder: root.folder, name: partial ? f.name.replace(PART, '') : f.name, size: st.size, mtime: Math.round(st.mtimeMs), ...(partial ? { partial: true } : {}) })
      } catch {
        /* vanished */
      }
    }
  }
  return out
}

async function space(p: string): Promise<{ free: number; total: number } | undefined> {
  try {
    const s = await statfs(p)
    return { free: Number(s.bavail) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) }
  } catch {
    return undefined
  }
}

/** Free space of each drive holding a models folder; `home` marks the one new files go to. */
export async function modelDrives(): Promise<PcDrive[]> {
  const existing = (p: string): string => {
    let cur = resolve(p)
    for (let i = 0; i < 16 && !existsSync(cur); i++) cur = dirname(cur)
    return cur
  }
  const homeRoot = parse(existing(modelsHome().path)).root.toLowerCase()
  const roots = new Map<string, string>()
  for (const b of modelBases()) {
    if (!existsSync(b.dir) && b.kind !== 'app' && b.kind !== 'settings') continue
    const r = parse(existing(b.dir)).root
    roots.set(r.toLowerCase(), r)
  }
  roots.set(homeRoot, parse(existing(modelsHome().path)).root)
  const out: PcDrive[] = []
  for (const [key, root] of roots) {
    const s = await space(root)
    if (s) out.push({ root, ...s, ...(key === homeRoot ? { home: true } : {}) })
  }
  return out.sort((a, b) => Number(!!b.home) - Number(!!a.home) || a.root.localeCompare(b.root))
}

/** Models folder (key) → file names, the shape recipes are checked against. */
export function namesByFolder(files: PcModelFile[]): Record<string, string[]> {
  const out: Record<string, string[]> = Object.fromEntries(Object.keys(LAYOUT).map((f) => [f, [] as string[]]))
  for (const f of files) if (!f.partial) (out[f.folder] ??= []).push(f.name)
  return out
}
