// ComfyUI extensions (custom nodes): what's installed in the ComfyUI Stitch runs (`custom_nodes` — registry installs,
// git checkouts, single files, disabled ones), which node classes each provides (from a running ComfyUI's /object_info
// `python_module`), which failed to load (its log's "IMPORT FAILED" lines), which extension provides a node a workflow
// needs, packs by search and in full (the Comfy Registry, `api.comfy.org`, GET only, cached) — and installing one: a
// task queued with ComfyUI Manager in that ComfyUI (`/v2/manager/queue/task`, the same request ComfyUI's own Manager
// dialog sends), then this PC's Stitch-run ComfyUIs restart and the new node classes are read. Installs are the
// user's yes only (the app tool always asks); ComfyUI Manager has to be on (Stability Matrix's --enable-manager,
// `settings.comfyManager`).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { nanoid } from 'nanoid'
import { emit, handle } from '../../ipc'
import { allInstances, restartLocalComfy } from './index'
import { comfyHome, processLogs, processState } from './process'
import { nodeCatalog } from './canvas'
import type { ExtensionInstall, ExtensionMatch, ExtensionPack, ExtensionPackInfo, InstalledExtension } from '@shared/comfy-extensions'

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
  const dir = comfyHome()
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
  const dir = comfyHome()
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

// ─── Packs by search, in full ────────────────────────────────────────────────

const REGISTRY = 'https://api.comfy.org'
const cached = new Map<string, { at: number; value: unknown }>()
async function registryGet<T>(path: string, ttl = 3600_000): Promise<T> {
  const hit = cached.get(path)
  if (hit && Date.now() - hit.at < ttl) return hit.value as T
  const res = await fetch(`${REGISTRY}${path}`, { headers: { Accept: 'application/json', 'User-Agent': 'Stitch' }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(res.status === 404 ? 'Not in the Comfy Registry.' : `The Comfy Registry answered ${res.status}.`)
  const value = (await res.json()) as T
  cached.set(path, { at: Date.now(), value })
  return value
}

type RegistryNode = { id?: string; name?: string; description?: string; repository?: string; downloads?: number; github_stars?: number; status?: string; publisher?: { name?: string }; license?: string; supported_os?: string[] | null; supported_accelerators?: string[] | null; latest_version?: { version?: string; dependencies?: string[] } }

function installedFolders(): Map<string, string> {
  const out = new Map<string, string>()
  const dir = comfyHome()
  try {
    if (dir) for (const f of readdirSync(join(dir, 'custom_nodes'))) if (!/\.disabled$/i.test(f)) out.set(f.toLowerCase(), f)
  } catch {
    /* none */
  }
  return out
}

function toPack(j: RegistryNode, folders = installedFolders()): ExtensionPack | undefined {
  if (!j.id) return undefined
  const repoName = j.repository?.split('/').pop()?.toLowerCase()
  const installed = folders.get(j.id.toLowerCase()) ?? (repoName ? folders.get(repoName) : undefined)
  return {
    id: j.id,
    name: j.name || j.id,
    ...(j.description ? { description: j.description.slice(0, 500) } : {}),
    ...(j.repository ? { repo: j.repository } : {}),
    ...(j.latest_version?.version ? { version: j.latest_version.version } : {}),
    ...(typeof j.downloads === 'number' ? { downloads: j.downloads } : {}),
    ...(typeof j.github_stars === 'number' ? { stars: j.github_stars } : {}),
    ...(j.publisher?.name ? { publisher: j.publisher.name } : {}),
    active: j.status === 'NodeStatusActive',
    page: `https://registry.comfy.org/nodes/${j.id}`,
    ...(installed ? { installed } : {})
  }
}

/** Packs in the Comfy Registry matching words ("face detailer", "video helper"), most relevant first. */
export async function searchPacks(query: string, limit = 10): Promise<ExtensionPack[]> {
  const q = query.trim()
  if (!q) return []
  const j = await registryGet<{ nodes?: RegistryNode[] }>(`/nodes/search?search=${encodeURIComponent(q)}&limit=${Math.max(1, Math.min(25, limit))}`, 600_000)
  const folders = installedFolders()
  return (j.nodes ?? []).map((n) => toPack(n, folders)).filter((p): p is ExtensionPack => !!p)
}

/** A pack in full: description, popularity, dependencies and every node class it adds. */
export async function packInfo(id: string): Promise<ExtensionPackInfo> {
  const j = await registryGet<RegistryNode>(`/nodes/${encodeURIComponent(id.trim())}`)
  const pack = toPack(j)
  if (!pack) throw new Error(`No pack “${id}” in the Comfy Registry.`)
  const nodes: string[] = []
  let total: number | undefined
  if (pack.version) {
    for (let page = 1; page <= 4; page++) {
      try {
        const r = await registryGet<{ comfy_nodes?: { comfy_node_name?: string }[]; totalNumberOfPages?: number }>(`/nodes/${encodeURIComponent(pack.id)}/versions/${encodeURIComponent(pack.version)}/comfy-nodes?limit=100&page=${page}`)
        for (const n of r.comfy_nodes ?? []) if (n.comfy_node_name) nodes.push(n.comfy_node_name)
        if (!r.totalNumberOfPages || page >= r.totalNumberOfPages) break
        total = r.totalNumberOfPages * 100
      } catch {
        break
      }
    }
  }
  return {
    ...pack,
    nodes: [...new Set(nodes)].sort(),
    ...(total && total > nodes.length ? { nodesTotal: total } : {}),
    ...(j.latest_version?.dependencies?.length ? { dependencies: j.latest_version.dependencies.slice(0, 40) } : {}),
    ...(j.license && j.license !== '{}' ? { license: j.license.slice(0, 120) } : {}),
    ...(j.supported_os?.length ? { os: j.supported_os } : {}),
    ...(j.supported_accelerators?.length ? { accelerators: j.supported_accelerators } : {})
  }
}

// ─── Installing (ComfyUI Manager) ────────────────────────────────────────────

const installs = new Map<string, ExtensionInstall>()
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function publish(job: ExtensionInstall, patch: Partial<ExtensionInstall>): ExtensionInstall {
  Object.assign(job, patch)
  if (job.log.length > 60) job.log.splice(0, job.log.length - 60)
  emit('comfy:extensionInstall', { ...job, log: [...job.log] })
  return job
}

type LocalInstance = ReturnType<typeof allInstances>[number]

/** The ComfyUI an install goes to: the one asked for, else this PC's running one (Stitch's own first). */
function installTarget(connectorId?: string): LocalInstance {
  const all = allInstances().filter((i) => !i.connector.node)
  const inst = connectorId ? all.find((i) => i.connector.id === connectorId) : all.filter((i) => i.online).sort((a, b) => Number(!!b.connector.managed) - Number(!!a.connector.managed))[0]
  if (!inst) throw new Error(connectorId ? 'Extensions install into a ComfyUI on this PC.' : 'No ComfyUI is running on this PC — start one first (comfyui start).')
  if (!inst.online) throw new Error(`${inst.connector.name} isn’t running — start it first.`)
  return inst
}

/** Queue a pack's install with ComfyUI Manager; it goes on in the background (`comfy:extensionInstall`). */
export async function installPack(id: string, connectorId?: string): Promise<ExtensionInstall> {
  const inst = installTarget(connectorId)
  const base = inst.connector.url.replace(/\/+$/, '')
  const mgr = await fetch(`${base}/api/v2/manager/version`, { signal: AbortSignal.timeout(6000) }).catch(() => undefined)
  if (!mgr?.ok) throw new Error('ComfyUI Manager isn’t on in this ComfyUI. Turn it on (the setting comfyManager: true) and restart ComfyUI, or install the pack in Stability Matrix.')
  const info = await packInfo(id)
  if (!info.active) throw new Error(`${info.name} isn’t active in the Comfy Registry (removed or banned) — pick another pack.`)
  const running = [...installs.values()].find((j) => j.pack === info.id && !['done', 'failed'].includes(j.state))
  if (running) return running
  const job: ExtensionInstall = { id: `stitch-${nanoid(10)}`, pack: info.id, connectorId: inst.connector.id, state: 'queued', startedAt: Date.now(), log: [] }
  installs.set(job.id, job)
  if (info.installed) return publish(job, { state: 'done', finishedAt: Date.now(), log: [`${info.name} is installed already (custom_nodes/${info.installed}).`] })
  publish(job, { log: [`Installing ${info.name}${info.version ? ` ${info.version}` : ''} with ComfyUI Manager…`] })
  void runInstall(job, inst, info).catch((err) => publish(job, { state: 'failed', finishedAt: Date.now(), error: err instanceof Error ? err.message : String(err) }))
  return job
}

/**
 * Update an installed pack to the Registry's newest version with ComfyUI Manager (the studio apps keep ComfyArt current
 * this way): `{ kind: 'update', params: { node_name, node_ver } }`, then the same restart as an install. Null when it's
 * already the newest (or not installed).
 */
export async function updatePack(id: string, connectorId?: string): Promise<ExtensionInstall | null> {
  const inst = installTarget(connectorId)
  const info = await packInfo(id)
  if (!info.installed) return null
  const here = (await installedExtensions()).items.find((x) => x.folder.toLowerCase() === info.installed!.toLowerCase())
  if (!info.version || (here?.version && here.version === info.version)) return null
  const job: ExtensionInstall = { id: `stitch-${nanoid(10)}`, pack: info.id, connectorId: inst.connector.id, state: 'queued', startedAt: Date.now(), log: [] }
  installs.set(job.id, job)
  publish(job, { log: [`Updating ${info.name}${here?.version ? ` ${here.version}` : ''} → ${info.version} with ComfyUI Manager…`] })
  void runInstall(job, inst, info, here?.version).catch((err) => publish(job, { state: 'failed', finishedAt: Date.now(), error: err instanceof Error ? err.message : String(err) }))
  return job
}

async function runInstall(job: ExtensionInstall, inst: LocalInstance, info: ExtensionPackInfo, updateFrom?: string): Promise<void> {
  const base = inst.connector.url.replace(/\/+$/, '')
  const before = new Set(Object.keys(await nodeCatalog(inst, true).catch(() => ({}))))
  // What ComfyUI's own Manager dialog sends: unclaimed packs install from their repo's latest commit.
  const version = info.publisher === 'Unclaimed' ? 'nightly' : (info.version ?? 'latest')
  const body =
    updateFrom !== undefined
      ? { kind: 'update', params: { node_name: info.id, node_ver: updateFrom || null }, ui_id: job.id, client_id: 'stitch' }
      : { kind: 'install', params: { id: info.id, version, selected_version: version, repository: info.repo ?? '', channel: 'dev', mode: 'cache' }, ui_id: job.id, client_id: 'stitch' }
  const q = await fetch(`${base}/api/v2/manager/queue/task`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
  if (!q.ok) throw new Error(q.status === 403 ? 'ComfyUI Manager refused it: its security level doesn’t allow installs from here.' : `ComfyUI Manager refused it (${q.status}): ${(await q.text()).slice(0, 300)}`)
  await fetch(`${base}/api/v2/manager/queue/start`, { method: 'POST', signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
  publish(job, { state: 'installing' })
  const until = Date.now() + 25 * 60_000
  let result: { status_str?: string; completed?: boolean; messages?: string[] } | undefined
  let text = ''
  while (Date.now() < until) {
    await sleep(2500)
    const h = await fetch(`${base}/api/v2/manager/queue/history?ui_id=${encodeURIComponent(job.id)}`, { signal: AbortSignal.timeout(8000) }).catch(() => undefined)
    if (!h?.ok) continue
    type Task = { result?: string; status?: { status_str?: string; completed?: boolean; messages?: string[] } }
    // ComfyUI Manager answers { history: <the task> } when asked by ui_id and { history: { <ui_id>: task } } without;
    // older builds the task itself (read only the top level, a finished install looked unfinished for 25 minutes)
    const raw = (await h.json().catch(() => ({}))) as Task & { history?: Task & Record<string, Task> }
    const item: Task | undefined = raw?.history?.status ? raw.history : (raw?.history?.[job.id] ?? (raw?.status ? raw : undefined))
    if (item?.status?.completed || item?.status?.status_str) {
      result = item.status
      text = String(item.result ?? '')
      break
    }
    // The Manager keeps its history in memory: a ComfyUI restart (another pack's, the moment it went idle) wipes the
    // record — the pack's folder in place with nothing left in the Manager's queue is the install done.
    if (!updateFrom && installedFolders().has(info.id.toLowerCase())) {
      const st = (await fetch(`${base}/api/v2/manager/queue/status`, { signal: AbortSignal.timeout(6000) })
        .then((r) => r.json())
        .catch(() => undefined)) as { is_processing?: boolean; pending_count?: number } | undefined
      if (st && !st.is_processing && !st.pending_count) {
        result = { status_str: 'success', completed: true, messages: [`${info.name} is in custom_nodes (the Manager's record went with a restart).`] }
        break
      }
    }
  }
  if (!result) throw new Error('ComfyUI Manager is still on it after 25 minutes — check the Manager on the ComfyUI page.')
  const okish = result.status_str === 'success' || result.status_str === 'skip' || result.status_str === 'skipped'
  publish(job, { log: [...job.log, ...(result.messages ?? []).slice(-6).map((m) => String(m).slice(0, 300)), ...(text ? [text.slice(0, 300)] : [])] })
  if (!okish) throw new Error(`ComfyUI Manager couldn’t install it: ${(result.messages ?? []).slice(-2).join(' ') || text || result.status_str}`)
  // Its nodes load when ComfyUI starts again: Stitch restarts the ComfyUIs it runs here; others are the user's.
  if (!inst.connector.managed) return void publish(job, { state: 'done', finishedAt: Date.now(), restartByUser: true, log: [...job.log, 'Installed. Restart this ComfyUI (Stability Matrix) to load its nodes.'] })
  // Renders still running on these ComfyUIs finish first (a restart would lose them).
  const busy = (): boolean => allInstances().some((i) => !i.connector.node && i.connector.managed && i.online && i.queueRemaining > 0)
  if (busy()) publish(job, { state: 'restarting', log: [...job.log, 'Installed — waiting for the renders in progress before restarting ComfyUI…'] })
  for (const until = Date.now() + 15 * 60_000; busy() && Date.now() < until; ) await sleep(2000)
  publish(job, { state: 'restarting', log: [...job.log, 'Installed — restarting ComfyUI to load it…'] })
  restartLocalComfy()
  const back = Date.now() + 6 * 60_000
  await sleep(4000)
  // the instance as it is now: a restarted ComfyUI is a fresh Instance (the one held from before stays offline)
  const now = (): LocalInstance | undefined => allInstances().find((i) => i.connector.id === inst.connector.id)
  while (Date.now() < back && !(now()?.online && processState(inst.connector.id) === 'running')) await sleep(1500)
  const up = now()
  if (!up?.online) throw new Error('Installed, but ComfyUI didn’t come back — its log says why (comfyui logs).')
  const after = Object.keys(await nodeCatalog(up, true).catch(() => ({})))
  const added = after.filter((c) => !before.has(c)).sort()
  const failed = processLogs(inst.connector.id).some((l) => /IMPORT FAILED/i.test(l) && l.toLowerCase().includes(info.id.toLowerCase()))
  publish(job, { state: failed ? 'failed' : 'done', finishedAt: Date.now(), newClasses: added, ...(failed ? { error: `${info.name} installed but failed to load — its log line says why (comfyui logs).` } : {}) })
}

export function registerExtensions(): void {
  handle('comfy:extensions', () => installedExtensions())
  handle('comfy:findExtensions', (classes) => findExtensions(classes))
  handle('comfy:searchExtensions', (query, limit) => searchPacks(query, limit))
  handle('comfy:extensionInfo', (id) => packInfo(id))
  handle('comfy:installExtension', (id, connectorId) => installPack(id, connectorId))
  handle('comfy:extensionInstalls', () => [...installs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 20))
}
