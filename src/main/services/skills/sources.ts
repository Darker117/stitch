// Where skills are installed from: a folder, a .zip (or a lone SKILL.md), pasted text, a link to a
// SKILL.md or .zip, or a GitHub repository path (`https://github.com/o/r/tree/<ref>/<path>` or `o/r/path`).
// A source holding several skills (a skills repo) returns their folders to pick from.
import { readFileSync, statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { SkillSource } from '@shared/skills'
import { LIMITS, readFolder, type SkillFiles } from './disk'
import { httpGet } from './net'
import { readZip, safeRelPath } from './zip'

export interface Loaded {
  files: SkillFiles
  origin: string
  sourceUrl?: string
  candidates?: string[]
}

const isSkillMd = (k: string): boolean => /(^|\/)skill\.md$/i.test(k)

/** Re-root `files` at the chosen skill folder, or list the folders to choose from. */
function narrow(files: SkillFiles, subpath?: string): { files: SkillFiles; candidates?: string[]; picked?: string } {
  const dirs = [...files.keys()].filter(isSkillMd).map((k) => k.split('/').slice(0, -1).join('/'))
  if (!dirs.length) throw new Error('No SKILL.md found — a skill is a folder with a SKILL.md at its top.')
  const want = subpath?.replace(/^\/+|\/+$/g, '')
  const pick = want !== undefined && want !== '' ? dirs.find((d) => d === want) : dirs.includes('') ? '' : dirs.length === 1 ? dirs[0] : undefined
  if (pick === undefined) return { files, candidates: [...new Set(dirs)].sort() }
  if (!pick) return { files, picked: '' }
  const prefix = `${pick}/`
  return { files: new Map([...files].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v])), picked: pick }
}

// ─── GitHub ──────────────────────────────────────────────────────────────────

interface GithubRef {
  owner: string
  repo: string
  ref?: string
  path: string
}

export function parseGithub(input: string): GithubRef | null {
  const s = input.trim().replace(/\.git$/, '')
  let m = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?\/?$/i.exec(s)
  if (m) return { owner: m[1], repo: m[2], ref: m[3], path: (m[4] ?? '').replace(/\/+$/, '') }
  m = /^https?:\/\/raw\.githubusercontent\.com\/([\w.-]+)\/([\w.-]+)\/([^/]+)\/(.*)$/i.exec(s)
  if (m) return { owner: m[1], repo: m[2], ref: m[3], path: m[4] }
  m = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([\w.-]+)(?:\/(.*))?$/.exec(s)
  if (m && !s.includes('://') && !/\.(md|zip|json)$/i.test(m[2])) return { owner: m[1], repo: m[2], path: (m[3] ?? '').replace(/\/+$/, '') }
  return null
}

async function githubJson<T>(path: string): Promise<T> {
  const r = await httpGet(`https://api.github.com${path}`, { accept: 'application/vnd.github+json', maxBytes: 20 * 1024 * 1024 }).catch((err: Error) => {
    throw new Error(/403|429/.test(err.message) ? 'GitHub is rate-limiting requests from this network — try again in a while, or download the folder and import it.' : /404/.test(err.message) ? 'GitHub has no such repository or path (private repositories can’t be imported).' : err.message)
  })
  return JSON.parse(r.buf.toString('utf8')) as T
}

async function fromGithub(g: GithubRef, subpath?: string): Promise<Loaded> {
  const ref = g.ref ?? (await githubJson<{ default_branch: string }>(`/repos/${g.owner}/${g.repo}`)).default_branch
  const tree = await githubJson<{ tree: { path: string; type: string; size?: number }[]; truncated?: boolean }>(`/repos/${g.owner}/${g.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`)
  // A link to a file (SKILL.md itself, or anything inside the skill) means its folder.
  let base = g.path
  const exact = tree.tree.find((t) => t.path === base)
  if (exact && exact.type === 'blob') base = base.split('/').slice(0, -1).join('/')
  const under = (p: string): boolean => !base || p.startsWith(`${base}/`)
  const rel = (p: string): string => (base ? p.slice(base.length + 1) : p)
  const blobs = tree.tree.filter((t) => t.type === 'blob' && under(t.path))
  if (!blobs.length) throw new Error(tree.truncated ? 'That repository is too big to list — link to the skill folder itself.' : 'Nothing found at that GitHub path.')
  // Pick the skill folder before downloading anything.
  const listing: SkillFiles = new Map(blobs.map((b) => [rel(b.path), Buffer.alloc(0)]))
  const n = narrow(listing, subpath)
  const origin = `github.com/${g.owner}/${g.repo}${base ? `/${base}` : ''}`
  if (n.candidates) return { files: new Map(), candidates: n.candidates, origin, sourceUrl: `https://github.com/${g.owner}/${g.repo}/tree/${ref}/${base}` }
  const root = [base, n.picked].filter(Boolean).join('/')
  const files = blobs.filter((b) => !root || b.path.startsWith(`${root}/`))
  if (files.length > LIMITS.files || files.reduce((s, b) => s + (b.size ?? 0), 0) > LIMITS.bytes) throw new Error('That skill is too large (400 files / 30 MB at most)')
  const out: SkillFiles = new Map()
  for (const b of files) {
    const p = safeRelPath(root ? b.path.slice(root.length + 1) : b.path)
    if (!p || p.split('/').some((x) => x.startsWith('.'))) continue
    const url = `https://raw.githubusercontent.com/${g.owner}/${g.repo}/${encodeURIComponent(ref)}/${b.path.split('/').map(encodeURIComponent).join('/')}`
    out.set(p, (await httpGet(url, { maxBytes: 10 * 1024 * 1024 })).buf)
  }
  return { files: out, origin: `github.com/${g.owner}/${g.repo}${root ? `/${root}` : ''}`, sourceUrl: `https://github.com/${g.owner}/${g.repo}/tree/${ref}${root ? `/${root}` : ''}` }
}

// ─── Everything else ─────────────────────────────────────────────────────────

function fromFile(path: string): SkillFiles {
  if (statSync(path).size > LIMITS.bytes) throw new Error('That file is too large for a skill')
  const buf = readFileSync(path)
  if (buf.subarray(0, 2).toString('latin1') === 'PK') return readZip(buf)
  const ext = extname(path).toLowerCase()
  if (ext === '.json') throw new Error('That is a ComfyUI workflow — use "ComfyUI workflow" to make a skill from it.')
  if (ext === '.md' || ext === '.txt' || ext === '') return new Map([['SKILL.md', buf]])
  throw new Error('Pick a .zip or a SKILL.md')
}

export async function loadSource(src: SkillSource): Promise<Loaded> {
  let files: SkillFiles
  let origin: string
  let sourceUrl: string | undefined
  switch (src.kind) {
    case 'folder':
      files = readFolder(src.path)
      origin = src.path
      break
    case 'zip':
      files = fromFile(src.path)
      origin = basename(src.path)
      break
    case 'text':
      if (!src.text.trim()) throw new Error('Paste the SKILL.md text first')
      files = new Map([['SKILL.md', Buffer.from(src.text, 'utf8')]])
      origin = 'Pasted text'
      break
    case 'url': {
      const gh = parseGithub(src.url)
      if (gh) {
        const loaded = await fromGithub(gh, src.subpath)
        if (loaded.candidates) return loaded
        return { ...loaded, ...narrow(loaded.files) }
      }
      const r = await httpGet(src.url, { accept: 'text/markdown, text/plain, application/zip, */*' })
      origin = new URL(r.url).host
      sourceUrl = r.url
      if (r.buf.subarray(0, 2).toString('latin1') === 'PK') files = readZip(r.buf)
      else {
        const text = r.buf.toString('utf8')
        if (/^\s*<(!doctype|html)/i.test(text)) throw new Error('That link is a web page, not a SKILL.md or .zip — link to the raw file or a GitHub folder.')
        files = new Map([['SKILL.md', r.buf]])
      }
      break
    }
  }
  const n = narrow(files, 'subpath' in src ? src.subpath : undefined)
  return { files: n.files, candidates: n.candidates, origin, sourceUrl }
}
