// Skills (plugins): SKILL.md folders in <userData>/skills plus the built-ins, mirrored into the `skills`
// collection with the user's state. Install (folder / zip / link / GitHub / text) previews first and asks
// before enabling; the in-app editor saves through `skills:save`. Tools run in the renderer's sandbox
// (`lib/skills-sandbox.ts`) — here are only their file reads and `stitch.fetch`.
import { shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { SkillDoc } from '@shared/types'
import { capabilityInfo, readSkillMd, SLUG_RE, TOOL_NAME_RE, writeSkillMd, type SkillDraft, type SkillInstallOpts, type SkillManifest, type SkillPreview, type SkillSource } from '@shared/skills'
import { handle } from '../../ipc'
import { db } from '../../store'
import { trashDoc } from '../trash'
import { analyzeWorkflow } from './analyze'
import { BUILTINS } from './builtin'
import { buildDoc, pruneFolder, readFolder, skillMdKey, skillsRoot, syncSkills, uniqueDir, uniqueId, writeFolder, type SkillFiles } from './disk'
import { skillFetch } from './net'
import { loadSource } from './sources'
import { workflowFileText } from './workflows'
import { safeRelPath, writeZip } from './zip'

interface Pending {
  files: SkillFiles
  origin: string
  sourceUrl?: string
  doc: SkillDoc
  at: number
}

const pending = new Map<string, Pending>()
const PENDING_MS = 30 * 60_000

function skill(id: string): SkillDoc {
  const s = db('skills').get(id)
  if (!s) throw new Error('That skill is not installed')
  return s
}

function filesOf(s: SkillDoc): SkillFiles {
  if (s.source === 'builtin') return BUILTINS.get(s.id) ?? new Map()
  if (!s.dir) throw new Error('This skill has no folder')
  return readFolder(join(skillsRoot(), s.dir))
}

async function trash(path: string): Promise<void> {
  if (!existsSync(path)) return
  try {
    await shell.trashItem(path)
  } catch {
    rmSync(path, { recursive: true, force: true })
  }
}

async function preview(src: SkillSource): Promise<SkillPreview> {
  for (const [k, p] of pending) if (Date.now() - p.at > PENDING_MS) pending.delete(k)
  const loaded = await loadSource(src)
  const token = nanoid(12)
  if (loaded.candidates) {
    const empty = { id: '', slug: '', name: '', description: '', source: 'import', areas: [], capabilities: [], grants: [], enabled: false, instructions: '', prompts: {}, tools: [], workflows: [], files: [], createdAt: 0, updatedAt: 0 } as SkillDoc
    return { token, doc: empty, origin: loaded.origin, candidates: loaded.candidates }
  }
  const doc = buildDoc(loaded.files, { id: '', source: 'import', sourceUrl: loaded.sourceUrl })
  pending.set(token, { files: loaded.files, origin: loaded.origin, sourceUrl: loaded.sourceUrl, doc, at: Date.now() })
  const same = db('skills')
    .list()
    .find((d) => d.slug === doc.slug && d.source !== 'builtin')
  return { token, doc, origin: loaded.origin, existing: same ? { id: same.id, name: same.name, version: same.version } : undefined }
}

async function install(token: string, opts: SkillInstallOpts): Promise<SkillDoc> {
  const p = pending.get(token)
  if (!p) throw new Error('That preview expired — read the skill again')
  const col = db('skills')
  const prev = opts.replaceId ? col.get(opts.replaceId) : null
  if (opts.replaceId && (!prev || prev.source === 'builtin' || !prev.dir)) throw new Error('Only installed skills can be updated')
  const dir = prev?.dir ?? uniqueDir(p.doc.slug)
  const abs = join(skillsRoot(), dir)
  if (prev) await trash(abs)
  writeFolder(abs, p.files)
  const doc = buildDoc(p.files, {
    id: prev?.id ?? uniqueId(dir),
    dir,
    source: 'import',
    sourceUrl: p.sourceUrl ?? p.origin,
    enabled: opts.enable,
    grants: opts.grants,
    areaOff: prev?.areaOff,
    createdAt: prev?.createdAt
  })
  col.put(doc)
  pending.delete(token)
  return doc
}

function manifestFromDraft(d: SkillDraft, prev: SkillDoc | null): SkillManifest {
  if (!SLUG_RE.test(d.slug) || d.slug.length > 64) throw new Error('The skill id may only use lowercase letters, digits and single hyphens')
  if (!d.name.trim()) throw new Error('Give the skill a name')
  if (!d.description.trim()) throw new Error('Describe what the skill does and when to use it — models pick skills by their description')
  const names = new Set<string>()
  for (const t of d.tools) {
    if (!TOOL_NAME_RE.test(t.name)) throw new Error(`Tool name "${t.name}": letters, digits and _ only, starting with a letter`)
    if (names.has(t.name)) throw new Error(`Two tools are called ${t.name}`)
    names.add(t.name)
    if (!t.parameters || typeof t.parameters !== 'object' || Array.isArray(t.parameters)) throw new Error(`Tool ${t.name}: parameters must be a JSON schema object`)
  }
  const prompts = Object.fromEntries(Object.entries(d.prompts).filter(([, v]) => v?.trim()).map(([k, v]) => [k, v!.trim()]))
  return {
    slug: d.slug,
    name: d.name.trim(),
    description: d.description.replace(/\s+/g, ' ').trim(),
    version: d.version?.trim() || undefined,
    author: d.author?.trim() || undefined,
    license: d.license?.trim() || undefined,
    icon: d.icon || undefined,
    areas: d.areas.length ? d.areas : ['chat'],
    capabilities: [...new Set(d.capabilities.map((c) => c.trim().toLowerCase()).filter((c) => capabilityInfo(c).valid))],
    prompts,
    formats: d.formats,
    tools: d.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, script: `tools/${t.name}.js`, timeout: t.timeout })),
    instructions: d.instructions,
    extra: prev?.extra ?? {}
  }
}

async function save(d: SkillDraft): Promise<SkillDoc> {
  const col = db('skills')
  const prev = d.id ? col.get(d.id) : null
  if (d.id && !prev) throw new Error('That skill is no longer installed')
  if (prev?.source === 'builtin') throw new Error('Built-in skills can’t be changed — duplicate it and edit the copy')
  const manifest = manifestFromDraft(d, prev)
  const dir = prev?.dir ?? uniqueDir(d.slug)
  const abs = join(skillsRoot(), dir)
  // Files this editor manages: SKILL.md, the old tools' scripts and workflows. Everything else stays.
  const stale = [...(prev?.tools ?? []).map((t) => t.script).filter((s): s is string => !!s), ...(prev?.workflows ?? []).map((w) => `workflows/${w.id}.json`)]
  const files: SkillFiles = new Map([['SKILL.md', Buffer.from(writeSkillMd(manifest))]])
  for (const t of d.tools) files.set(`tools/${t.name}.js`, Buffer.from(t.code.replace(/\r\n/g, '\n')))
  for (const w of d.workflows) files.set(`workflows/${w.id}.json`, Buffer.from(workflowFileText(w)))
  if (existsSync(abs)) {
    const md = skillMdKey(readFolder(abs))
    if (md && md !== 'SKILL.md') stale.push(md)
  }
  pruneFolder(abs, stale.filter((s) => !files.has(s)))
  writeFolder(abs, files)
  const doc = buildDoc(readFolder(abs), {
    id: prev?.id ?? uniqueId(dir),
    dir,
    source: prev?.source ?? 'user',
    sourceUrl: prev?.sourceUrl,
    enabled: prev?.enabled ?? true,
    grants: d.grants,
    areaOff: prev?.areaOff,
    createdAt: prev?.createdAt,
    coverAssetId: prev?.coverAssetId
  })
  col.put(doc)
  return doc
}

async function remove(id: string): Promise<void> {
  const s = skill(id)
  if (s.source === 'builtin') throw new Error('Built-in skills can’t be removed — switch it off instead')
  // Into Stitch's Trash with its folder (restore puts both back).
  const dir = s.dir ? join(skillsRoot(), s.dir) : ''
  if (trashDoc('skills', id, {}, { files: dir && existsSync(dir) ? [dir] : [] })) return
  if (dir) await trash(dir)
  db('skills').delete(id)
}

function exportZip(id: string, dest: string): string {
  const s = skill(id)
  const files = filesOf(s)
  const zip = writeZip(new Map([...files].map(([k, v]) => [`${s.slug}/${k}`, v])))
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, zip)
  return dest
}

/** One portable SKILL.md: tool code inline (workflows and other files are left out). */
function singleFile(id: string): string {
  const s = skill(id)
  const md = filesOf(s)
  const key = skillMdKey(md)
  const extra = key ? readSkillMd(md.get(key)!.toString('utf8')).manifest.extra : (s.extra ?? {})
  return writeSkillMd(
    {
      slug: s.slug,
      name: s.name,
      description: s.description,
      version: s.version,
      author: s.author,
      license: s.license,
      icon: s.icon,
      areas: s.areas,
      capabilities: s.capabilities,
      prompts: s.prompts,
      formats: s.formats ?? [],
      tools: s.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, code: t.code, timeout: t.timeout })),
      instructions: s.instructions,
      extra
    },
    { inline: true }
  )
}

function readSkillFile(id: string, path: string): string {
  const s = skill(id)
  const p = safeRelPath(path)
  if (!p) throw new Error('Not a file of this skill')
  let buf: Buffer | undefined
  if (s.source === 'builtin') buf = BUILTINS.get(s.id)?.get(p)
  else if (s.dir) {
    const abs = join(skillsRoot(), s.dir, p)
    if (existsSync(abs)) buf = readFileSync(abs)
  }
  if (!buf) throw new Error(`${path} is not in this skill`)
  if (buf.subarray(0, 8000).includes(0)) throw new Error(`${path} is a binary file`)
  const text = buf.toString('utf8')
  return text.length > 200_000 ? `${text.slice(0, 200_000)}\n…(truncated)` : text
}

export function registerSkills(): void {
  // Reading every skill folder waits until the window is up (the last scan's docs show meanwhile; the scan's
  // changes arrive as db:changed).
  setTimeout(() => {
    try {
      syncSkills()
    } catch (err) {
      console.error('[skills] scan failed:', err)
    }
  }, 1500)
  handle('skills:analyze', (json, name) => analyzeWorkflow(json, name))
  handle('skills:rescan', () => syncSkills())
  handle('skills:preview', (src) => preview(src))
  handle('skills:install', (token, opts) => install(token, opts))
  handle('skills:save', (draft) => save(draft))
  handle('skills:delete', (id) => remove(id))
  handle('skills:export', (id, dest) => exportZip(id, dest))
  handle('skills:text', (id) => singleFile(id))
  handle('skills:readFile', (id, path) => readSkillFile(id, path))
  handle('skills:fetch', (req) => skillFetch(req))
  handle('skills:dir', (id) => {
    if (!id) return skillsRoot()
    const s = skill(id)
    if (!s.dir) throw new Error('Built-in skills live inside Stitch')
    return join(skillsRoot(), s.dir)
  })
}
