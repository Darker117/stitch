// Sharing DAW projects (`music:exportProject` / `music:importProject`): a `.stitchsong` is a zip with
// `project.json` (the DawProject, the plugins its effects use, and a manifest of its audio) and every audio
// file the project references under `audio/`. Import adds the audio to the library with new ids and remaps
// every reference in the project (clips, takes, warps, sampler instruments, effect params…).
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import { nanoid } from 'nanoid'
import type { DawPlugin, DawProject } from '@shared/music'
import type { Asset, AssetKind, ID } from '@shared/types'
import { db } from '../../store'
import { kindForPath, newAssetPath, registerAsset } from '../assets'
import { extractEntry, listZip, readEntry, writeZipFile, type ZipSource } from './zip'

const FORMAT = 'stitchsong'
const VERSION = 1

interface Manifest {
  format: typeof FORMAT
  version: number
  exportedAt: number
  project: DawProject
  plugins: DawPlugin[]
  assets: { id: ID; file: string; name: string; kind: AssetKind; duration?: number }[]
}

/** Every string in a value (deep). */
function strings(v: unknown, out = new Set<string>()): Set<string> {
  if (typeof v === 'string') out.add(v)
  else if (Array.isArray(v)) for (const x of v) strings(x, out)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out)
  return out
}

/** Copy of a value with strings replaced through `map` (ids appear as whole string values only). */
function remap<T>(v: T, map: Map<string, string>): T {
  if (typeof v === 'string') return (map.get(v) ?? v) as T
  if (Array.isArray(v)) return v.map((x) => remap(x, map)) as T
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remap(x, map)])) as T
  return v
}

/** Assets a project uses: any string in it that is the id of a library asset with a file on disk. */
export function projectAssets(project: DawProject): Asset[] {
  const out: Asset[] = []
  for (const s of strings(project)) {
    if (s.length < 6 || s.length > 64) continue
    const a = db('assets').get(s)
    if (a && existsSync(a.path)) out.push(a)
  }
  return out
}

export async function exportProject(projectId: ID, dest: string): Promise<void> {
  const project = db('dawProjects').get(projectId)
  if (!project) throw new Error('That project is gone')
  const assets = projectAssets(project)
  const pluginIds = new Set<string>()
  for (const s of strings(project)) if (s.startsWith('plugin:')) pluginIds.add(s.slice(7))
  const plugins = [...pluginIds].map((id) => db('dawPlugins').get(id)).filter((p): p is DawPlugin => !!p)
  const manifest: Manifest = {
    format: FORMAT,
    version: VERSION,
    exportedAt: Date.now(),
    project,
    plugins,
    assets: assets.map((a) => ({ id: a.id, file: `audio/${a.id}${extname(a.path).toLowerCase() || '.bin'}`, name: a.name, kind: a.kind, duration: a.duration }))
  }
  const entries: ZipSource[] = [
    { name: 'project.json', data: Buffer.from(JSON.stringify(manifest, null, 1), 'utf8') },
    ...assets.map((a, i) => ({ name: manifest.assets[i].file, file: a.path }))
  ]
  mkdirSync(dirname(dest), { recursive: true })
  const part = `${dest}.part`
  try {
    await writeZipFile(part, entries)
    rmSync(dest, { force: true })
    renameSync(part, dest)
  } catch (err) {
    rmSync(part, { force: true })
    throw err
  }
}

export async function importProject(path: string): Promise<ID> {
  if (!existsSync(path)) throw new Error('That file is gone')
  const entries = await listZip(path)
  const manifestEntry = entries.find((e) => e.name === 'project.json')
  if (!manifestEntry) throw new Error('That is not a Stitch song project (no project.json)')
  let manifest: Manifest
  try {
    manifest = JSON.parse((await readEntry(path, manifestEntry, 32 * 1024 * 1024)).toString('utf8')) as Manifest
  } catch {
    throw new Error('The project inside that file is damaged')
  }
  if (manifest.format !== FORMAT || !manifest.project || typeof manifest.project !== 'object') throw new Error('That is not a Stitch song project')
  if (manifest.version > VERSION) throw new Error('That project was made by a newer Stitch — update Stitch to open it')

  const projectId = nanoid(12)
  const idMap = new Map<string, string>()
  const added: Asset[] = []
  try {
    for (const a of manifest.assets ?? []) {
      const entry = entries.find((e) => e.name === a.file)
      if (!entry || typeof a.id !== 'string') continue
      const ext = extname(a.file).toLowerCase()
      const kind = kindForPath(a.file) ?? (a.kind === 'image' || a.kind === 'video' || a.kind === 'audio' ? a.kind : undefined)
      if (!kind) continue
      const { id, path: dest } = newAssetPath(kind, ext, a.name || 'audio')
      await extractEntry(path, entry, dest)
      const asset = await registerAsset(id, dest, kind, {
        name: typeof a.name === 'string' && a.name ? a.name : 'Imported audio',
        source: 'imported',
        origin: { type: 'daw', id: projectId },
        params: { importedFrom: 'stitchsong', originalId: a.id }
      })
      added.push(asset)
      idMap.set(a.id, asset.id)
    }

    // Plugins: keep the ones this PC already has (same id), add the rest.
    for (const p of manifest.plugins ?? []) {
      if (!p || typeof p.id !== 'string' || db('dawPlugins').get(p.id)) continue
      db('dawPlugins').put({ ...p, updatedAt: Date.now() })
    }

    const now = Date.now()
    const src = remap(manifest.project, idMap)
    const project: DawProject = {
      ...src,
      id: projectId,
      name: uniqueName(src.name || 'Imported song'),
      createdAt: now,
      updatedAt: now
    }
    if (project.songId && !db('songs').get(project.songId)) delete project.songId
    db('dawProjects').put(project)
    return projectId
  } catch (err) {
    // Leave nothing half-imported behind.
    for (const a of added) {
      db('assets').delete(a.id)
      rmSync(a.path, { force: true })
    }
    throw err
  }
}

function uniqueName(name: string): string {
  const taken = new Set(db('dawProjects').list().map((p) => p.name))
  if (!taken.has(name)) return name
  for (let i = 2; ; i++) if (!taken.has(`${name} (${i})`)) return `${name} (${i})`
}
