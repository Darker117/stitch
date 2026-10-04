// Skill folders on disk (`<userData>/skills/<dir>/SKILL.md` …) and the `skills` collection that mirrors
// them with the user's state. Every scan re-reads the folders: content comes from disk, `enabled`,
// `grants` and `areaOff` stay the user's. Workflow skills saved before skills became plugins (one ComfyUI
// graph per doc, no folder) are migrated into folders with the same id, so `skill:<id>` recipes keep working.
import { app } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { GenKind, SkillDoc, SkillToolDoc, SkillWorkflowDoc } from '@shared/types'
import { readSkillMd, scanSkill, slugify, writeSkillMd, type SkillManifest } from '@shared/skills'
import { db } from '../../store'
import { getSettings } from '../../settings'
import { BUILTIN_ON, BUILTINS } from './builtin'
import { readWorkflowFile, workflowFileText } from './workflows'
import { safeRelPath } from './zip'

export type SkillFiles = Map<string, Buffer>

export const LIMITS = { files: 400, bytes: 30 * 1024 * 1024 }

export function skillsRoot(): string {
  const dir = join(app.getPath('userData'), 'skills')
  mkdirSync(dir, { recursive: true })
  return dir
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.github'])

/** Every file under `dir` as relative posix paths (dot folders, node_modules and oversize packages refused). */
export function readFolder(dir: string): SkillFiles {
  const out: SkillFiles = new Map()
  let total = 0
  const walk = (abs: string, rel: string, depth: number): void => {
    if (depth > 8) return
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
        walk(join(abs, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1)
      } else if (e.isFile()) {
        if (e.name === '.DS_Store' || e.name === 'Thumbs.db') continue
        const p = join(abs, e.name)
        const size = statSync(p).size
        total += size
        if (out.size >= LIMITS.files || total > LIMITS.bytes) throw new Error('That folder is too large for a skill (400 files / 30 MB at most)')
        out.set(rel ? `${rel}/${e.name}` : e.name, readFileSync(p))
      }
    }
  }
  walk(dir, '', 0)
  return out
}

/**
 * What a folder holds, cheaply (names, sizes and modified times — no file is read): when it matches the last scan's,
 * the folder hasn't changed and isn't read again.
 */
export function folderSig(dir: string): string {
  const parts: string[] = []
  const walk = (abs: string, rel: string, depth: number): void => {
    if (depth > 8 || parts.length > 2000) return
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
        walk(join(abs, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1)
      } else if (e.isFile()) {
        const st = statSync(join(abs, e.name))
        parts.push(`${rel}/${e.name}:${st.size}:${Math.round(st.mtimeMs)}`)
      }
    }
  }
  walk(dir, '', 0)
  return createHash('sha1').update(parts.sort().join('\n')).digest('hex').slice(0, 20)
}

export function skillMdKey(files: SkillFiles): string | undefined {
  return [...files.keys()].find((k) => /^skill\.md$/i.test(k))
}

function writeFolder(dir: string, files: SkillFiles): void {
  for (const [rel, buf] of files) {
    const p = safeRelPath(rel)
    if (!p) continue
    const abs = join(dir, p)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, buf)
  }
}

/** A free folder name for a skill id. */
export function uniqueDir(slug: string): string {
  const root = skillsRoot()
  const taken = new Set([...db('skills').list().map((d) => d.dir), ...BUILTINS.keys()])
  let dir = slug
  for (let n = 2; existsSync(join(root, dir)) || taken.has(dir); n++) dir = `${slug}-${n}`
  return dir
}

function uniqueId(base: string): string {
  let id = base
  for (let n = 2; db('skills').get(id) || BUILTINS.has(id); n++) id = `${base}-${n}`
  return id
}

export interface DocBase {
  id: string
  dir?: string
  source: SkillDoc['source']
  sourceUrl?: string
  native?: SkillDoc['native']
  enabled?: boolean
  grants?: string[]
  areaOff?: SkillDoc['areaOff']
  createdAt?: number
  updatedAt?: number
  coverAssetId?: string
}

const workflowOrder = (a: SkillWorkflowDoc, b: SkillWorkflowDoc): number => (a.id === 'workflow' ? -1 : b.id === 'workflow' ? 1 : a.id.localeCompare(b.id))

/** Build the stored doc from a skill's files. Throws when there is no SKILL.md. */
export function buildDoc(files: SkillFiles, base: DocBase): SkillDoc {
  const mdKey = skillMdKey(files)
  if (!mdKey) throw new Error('No SKILL.md in this skill')
  const { manifest, problems } = readSkillMd(files.get(mdKey)!.toString('utf8'), base.dir ?? base.id)
  const used = new Set([mdKey])
  const tools: SkillToolDoc[] = manifest.tools.map((t) => {
    if (t.code) return { name: t.name, description: t.description, parameters: t.parameters, code: t.code, timeout: t.timeout }
    const script = safeRelPath(t.script ?? `tools/${t.name}.js`) ?? `tools/${t.name}.js`
    const buf = files.get(script)
    if (buf) used.add(script)
    else problems.push({ level: 'caution', message: `Tool ${t.name}: ${script} is missing.` })
    return { name: t.name, description: t.description, parameters: t.parameters, script, code: buf ? buf.toString('utf8') : '', timeout: t.timeout }
  })
  const workflows: SkillWorkflowDoc[] = []
  for (const [path, buf] of files) {
    const m = /^workflows\/([^/]+)\.json$/i.exec(path)
    if (!m) continue
    const r = readWorkflowFile(buf.toString('utf8'), m[1].replace(/[^a-zA-Z0-9_-]+/g, '-'))
    if (r.wf) {
      workflows.push(r.wf)
      used.add(path)
    } else if (r.problem) problems.push({ level: 'caution', message: r.problem })
  }
  workflows.sort(workflowOrder)
  const resources = [...files]
    .filter(([p]) => !used.has(p))
    .map(([path, b]) => ({ path, size: b.length }))
    .sort((a, b) => a.path.localeCompare(b.path))
  const warnings = [...problems, ...scanSkill(manifest.instructions, manifest.prompts, tools, manifest.capabilities)]
  const now = Date.now()
  return {
    id: base.id,
    dir: base.dir,
    source: base.source,
    sourceUrl: base.sourceUrl,
    native: base.native,
    slug: manifest.slug,
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    author: manifest.author,
    license: manifest.license,
    icon: manifest.icon,
    areas: manifest.areas,
    capabilities: manifest.capabilities,
    grants: (base.grants ?? []).filter((g) => manifest.capabilities.includes(g)),
    enabled: base.enabled ?? false,
    areaOff: base.areaOff?.length ? base.areaOff : undefined,
    instructions: manifest.instructions,
    prompts: manifest.prompts,
    formats: manifest.formats.length ? manifest.formats : undefined,
    tools,
    workflows,
    files: resources,
    extra: Object.keys(manifest.extra).length ? manifest.extra : undefined,
    warnings: warnings.length ? warnings : undefined,
    coverAssetId: base.coverAssetId,
    createdAt: base.createdAt ?? now,
    updatedAt: base.updatedAt ?? now
  }
}

/** Store `next` unless nothing but timestamps changed (keeps startup quiet and list order stable). */
function putIfChanged(prev: SkillDoc | null | undefined, next: SkillDoc): SkillDoc {
  const strip = (d: SkillDoc): string => JSON.stringify({ ...d, updatedAt: 0, createdAt: 0 })
  if (prev && strip(prev) === strip(next)) return prev
  const doc = { ...next, createdAt: prev?.createdAt ?? next.createdAt, updatedAt: Date.now() }
  db('skills').put(doc)
  return doc
}

// ─── Legacy workflow skills ──────────────────────────────────────────────────

interface LegacySkill {
  id: string
  name?: string
  description?: string
  kind?: GenKind
  graph: SkillWorkflowDoc['graph']
  bindings?: SkillWorkflowDoc['bindings']
  estSeconds?: number
  coverAssetId?: string
  createdAt?: number
}

function isLegacy(raw: unknown): raw is LegacySkill {
  const o = raw as Record<string, unknown>
  return !!o && typeof o === 'object' && typeof o.graph === 'object' && !('slug' in o)
}

function migrateLegacy(old: LegacySkill): void {
  const name = old.name?.trim() || 'Workflow skill'
  const slug = slugify(name)
  const dir = uniqueDir(slug)
  const wf: SkillWorkflowDoc = { id: 'workflow', name, description: old.description, kind: old.kind ?? 'image', graph: old.graph, bindings: old.bindings ?? [], estSeconds: old.estSeconds }
  const inputs = wf.bindings.map((b) => b.label).join(', ')
  const manifest: SkillManifest = {
    slug,
    name,
    description: old.description?.trim() || `Runs the ComfyUI workflow "${name}".`,
    version: '1.0.0',
    areas: ['generate'],
    capabilities: [],
    prompts: {},
    formats: [],
    tools: [],
    instructions: `Runs the ComfyUI workflow **${name}** on your GPUs. Pick it in Generate (it is listed with the ${wf.kind} models) or run it from Skills.${inputs ? `\n\nInputs: ${inputs}.` : ''}`,
    extra: {}
  }
  const files: SkillFiles = new Map([
    ['SKILL.md', Buffer.from(writeSkillMd(manifest))],
    ['workflows/workflow.json', Buffer.from(workflowFileText(wf))]
  ])
  writeFolder(join(skillsRoot(), dir), files)
  const doc = buildDoc(files, { id: old.id, dir, source: 'user', enabled: true, grants: [], createdAt: old.createdAt, coverAssetId: old.coverAssetId })
  db('skills').put(doc, true)
  console.log(`[skills] migrated workflow skill "${name}" to ${dir}/`)
}

// ─── Built-ins ───────────────────────────────────────────────────────────────

function syncBuiltins(): void {
  const col = db('skills')
  for (const [slug, files] of BUILTINS) {
    const prev = col.get(slug)
    const native = slug === 'web-search' ? ('web' as const) : undefined
    try {
      const doc = buildDoc(files, {
        id: slug,
        source: 'builtin',
        native,
        // Built-ins ship with Stitch: their permissions are granted.
        grants: undefined,
        enabled: native === 'web' ? getSettings().web?.enabled !== false : (prev?.enabled ?? BUILTIN_ON.has(slug)),
        areaOff: prev?.areaOff,
        createdAt: prev?.createdAt,
        updatedAt: prev?.updatedAt
      })
      doc.grants = [...doc.capabilities]
      putIfChanged(prev, doc)
    } catch (err) {
      console.error(`[skills] built-in ${slug} is broken:`, err)
    }
  }
  for (const d of col.list()) if (d.source === 'builtin' && !BUILTINS.has(d.id)) col.delete(d.id)
}

// ─── Scan ────────────────────────────────────────────────────────────────────

/** Migrate, refresh built-ins and re-read every skill folder. Returns how many skills there are. */
export function syncSkills(): number {
  const col = db('skills')
  for (const raw of col.list() as unknown[]) {
    if (!isLegacy(raw)) continue
    try {
      migrateLegacy(raw)
    } catch (err) {
      console.error('[skills] could not migrate a workflow skill:', err)
    }
  }
  syncBuiltins()
  const root = skillsRoot()
  const docs = col.list()
  const byDir = new Map(docs.filter((d) => d.dir).map((d) => [d.dir!, d]))
  const seen = new Set<string>()
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    const abs = join(root, e.name)
    const prevDoc = byDir.get(e.name)
    // Unchanged since the last scan: nothing to read.
    let sig: string | undefined
    try {
      sig = folderSig(abs)
    } catch {
      sig = undefined
    }
    if (sig && prevDoc?.scanSig === sig) {
      seen.add(e.name)
      continue
    }
    let files: SkillFiles
    try {
      files = readFolder(abs)
    } catch (err) {
      console.warn(`[skills] skipped ${e.name}:`, err instanceof Error ? err.message : err)
      continue
    }
    if (!skillMdKey(files)) continue
    seen.add(e.name)
    const prev = byDir.get(e.name)
    try {
      const base: DocBase = prev ? { ...prev } : { id: uniqueId(e.name), dir: e.name, source: 'user' }
      const doc = buildDoc(files, base)
      if (sig) doc.scanSig = sig
      // A folder dropped in by hand is on unless it asks for permissions (those need the user's OK).
      if (!prev) doc.enabled = doc.capabilities.length === 0
      putIfChanged(prev, doc)
    } catch (err) {
      console.warn(`[skills] could not read ${e.name}:`, err instanceof Error ? err.message : err)
    }
  }
  for (const d of docs) if (d.source !== 'builtin' && d.dir && !seen.has(d.dir) && col.get(d.id)) col.delete(d.id)
  return col.list().length
}

export { uniqueId, writeFolder }

/** Remove a folder's files that are not in `keep` (used when the editor rewrites a skill). */
export function pruneFolder(dir: string, remove: string[]): void {
  for (const rel of remove) {
    const p = safeRelPath(rel)
    if (!p) continue
    try {
      rmSync(join(dir, p), { force: true })
    } catch {
      /* ignore */
    }
  }
}
