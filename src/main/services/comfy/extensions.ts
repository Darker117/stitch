// ComfyUI extensions (custom nodes), read-only: what's installed in the ComfyUI Stitch runs (`custom_nodes` — registry
// installs, git checkouts, single files, disabled ones), which node classes each provides (from a running ComfyUI's
// /object_info `python_module`), which failed to load (its log's "IMPORT FAILED" lines), and which extension provides a
// node a workflow needs (the Comfy Registry, `api.comfy.org`, GET only, cached a day). Installing is the user's to do
// (ComfyUI Manager in Stability Matrix) — Stitch says which pack and where it's from.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { handle } from '../../ipc'
import { allInstances } from './index'
import { comfyDir, processLogs } from './process'
import type { ExtensionMatch, InstalledExtension } from '@shared/comfy-extensions'

const tomlField = (text: string, key: string): string | undefined => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, 'm').exec(text)?.[1]

/** Node classes per custom_nodes folder, from a running ComfyUI (cached per instance until its version changes). */
let classCache: { key: string; at: number; byFolder: Map<string, string[]>; all: Set<string> } | null = null

async function classesByFolder(): Promise<{ byFolder: Map<string, string[]>; all: Set<string> } | null> {
  const inst = allInstances().filter((i) => i.online && !i.connector.node).sort((a, b) => Number(!!b.connector.managed) - Number(!!a.connector.managed))[0]
  if (!inst) return classCache
  const key = `${inst.connector.id}|${inst.version ?? ''}`
  if (classCache?.key === key && Date.now() - classCache.at < 10 * 60_000) return classCache
  try {
    const info = (await inst.client.objectInfo()) as Record<string, { python_module?: string }>
    const byFolder = new Map<string, string[]>()
    for (const [cls, v] of Object.entries(info)) {
      const m = /^custom_nodes\.([^.]+)/.exec(v?.python_module ?? '')
      if (!m) continue
      const list = byFolder.get(m[1]) ?? []
      list.push(cls)
      byFolder.set(m[1], list)
    }
    classCache = { key, at: Date.now(), byFolder, all: new Set(Object.keys(info)) }
  } catch (err) {
    console.warn('[comfy] could not read the node list', err)
  }
  return classCache
}

/** Folders whose import failed, from the logs of the ComfyUIs Stitch runs. */
function failedFolders(): Set<string> {
  const out = new Set<string>()
  for (const inst of allInstances()) {
    for (const line of processLogs(inst.connector.id)) {
      const m = /\(IMPORT FAILED\)[^\n]*custom_nodes[\\/]([^\\/\s]+)/i.exec(line)
      if (m) out.add(m[1])
    }
  }
  return out
}

export async function installedExtensions(): Promise<{ comfyDir?: string; items: InstalledExtension[]; classesKnown: boolean }> {
  const dir = comfyDir()
  if (!dir) return { items: [], classesKnown: false }
  const root = join(dir, 'custom_nodes')
  if (!existsSync(root)) return { comfyDir: dir, items: [], classesKnown: false }
  const known = await classesByFolder()
  const failed = failedFolders()
  const items: InstalledExtension[] = []
  for (const entry of readdirSync(root)) {
    if (entry === '__pycache__' || entry.startsWith('.')) continue
    const path = join(root, entry)
    let st
    try {
      st = statSync(path)
    } catch {
      continue
    }
    const disabled = /\.disabled$/i.test(entry)
    const folder = entry.replace(/\.disabled$/i, '')
    if (!st.isDirectory()) {
      if (!/\.py$/i.test(entry) || entry === 'example_node.py.example') continue
      items.push({ folder, name: folder.replace(/\.py$/i, ''), kind: 'file', disabled, classes: known?.byFolder.get(folder.replace(/\.py$/i, '')) ?? [] })
      continue
    }
    let name = folder
    let version: string | undefined
    let repo: string | undefined
    try {
      const toml = readFileSync(join(path, 'pyproject.toml'), 'utf8')
      name = tomlField(toml, 'DisplayName') ?? tomlField(toml, 'name') ?? folder
      version = tomlField(toml, 'version')
      repo = tomlField(toml, 'Repository')
    } catch {
      /* not every extension has one */
    }
    const kind: InstalledExtension['kind'] = existsSync(join(path, '.tracking')) ? 'registry' : existsSync(join(path, '.git')) ? 'git' : 'plain'
    items.push({ folder, name, ...(version ? { version } : {}), ...(repo ? { repo } : {}), kind, disabled, classes: known?.byFolder.get(folder) ?? [], ...(failed.has(folder) ? { failed: true } : {}) })
  }
  return { comfyDir: dir, items: items.sort((a, b) => a.name.localeCompare(b.name)), classesKnown: !!known }
}

// ─── Finding the extension for a node ────────────────────────────────────────

const lookups = new Map<string, { at: number; match: ExtensionMatch }>()

async function registryPack(cls: string): Promise<ExtensionMatch> {
  const hit = lookups.get(cls)
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.match
  let match: ExtensionMatch = { class: cls, unknown: true }
  try {
    const res = await fetch(`https://api.comfy.org/comfy-nodes/${encodeURIComponent(cls)}/node`, { headers: { Accept: 'application/json', 'User-Agent': 'Stitch' }, signal: AbortSignal.timeout(15_000) })
    if (res.ok) {
      const j = (await res.json()) as { id?: string; name?: string; description?: string; repository?: string; downloads?: number; github_stars?: number; status?: string; latest_version?: { version?: string } }
      if (j.id)
        match = {
          class: cls,
          pack: {
            id: j.id,
            name: j.name || j.id,
            ...(j.description ? { description: j.description.slice(0, 300) } : {}),
            ...(j.repository ? { repo: j.repository } : {}),
            ...(j.latest_version?.version ? { version: j.latest_version.version } : {}),
            ...(typeof j.downloads === 'number' ? { downloads: j.downloads } : {}),
            ...(typeof j.github_stars === 'number' ? { stars: j.github_stars } : {}),
            active: j.status === 'NodeStatusActive',
            page: `https://registry.comfy.org/nodes/${j.id}`
          }
        }
    }
  } catch (err) {
    console.warn('[comfy] registry lookup failed', cls, err)
    return match
  }
  lookups.set(cls, { at: Date.now(), match })
  return match
}

/** For each node class: installed (which folder), built into ComfyUI, or the Comfy Registry pack that provides it. */
export async function findExtensions(classes: string[]): Promise<ExtensionMatch[]> {
  const wanted = [...new Set(classes.map((c) => c.trim()).filter(Boolean))].slice(0, 40)
  const known = await classesByFolder()
  const owner = new Map<string, string>()
  for (const [folder, list] of known?.byFolder ?? []) for (const c of list) owner.set(c, folder)
  // Without a ComfyUI running, a pack is still known to be installed by its folder.
  const folders = new Map<string, string>()
  const dir = comfyDir()
  try {
    if (dir) for (const f of readdirSync(join(dir, 'custom_nodes'))) if (!/\.disabled$/i.test(f)) folders.set(f.toLowerCase(), f)
  } catch {
    /* none */
  }
  return Promise.all(
    wanted.map(async (cls) => {
      if (owner.has(cls)) return { class: cls, installed: owner.get(cls) }
      if (known?.all.has(cls)) return { class: cls, core: true }
      const m = await registryPack(cls)
      const here = m.pack ? folders.get(m.pack.id.toLowerCase()) : undefined
      if (here) return { class: cls, installed: here }
      return m.unknown && !known ? { ...m, unknown: true, core: undefined } : m
    })
  )
}

export function registerExtensions(): void {
  handle('comfy:extensions', () => installedExtensions())
  handle('comfy:findExtensions', (classes) => findExtensions(classes))
}
