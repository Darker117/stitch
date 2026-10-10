// Skills: Stitch's plugin format. A skill is a folder (or a single SKILL.md) in the Agent Skills layout —
// YAML front matter + Markdown instructions — with Stitch extensions: the `areas` it works in, prompt
// snippets per area, sandboxed JavaScript `tools` behind an approved `capabilities` list, ComfyUI
// workflows (`workflows/*.json`) and any resources. Shared by the main process (install, disk) and the
// renderer (editor, runtime). Types for the stored record are `SkillDoc` in `./types`.
import type { ID, SkillArea, SkillDoc, SkillWarning, SkillWorkflowDoc } from './types'

// ─── IPC shapes (`skills:*` in ./ipc) ────────────────────────────────────────

/** Where to install a skill from. A GitHub URL (or `owner/repo/path`) is read through GitHub. */
export type SkillSource =
  | { kind: 'folder'; path: string; subpath?: string }
  | { kind: 'zip'; path: string; subpath?: string }
  | { kind: 'url'; url: string; subpath?: string }
  | { kind: 'text'; text: string; name?: string }

export interface SkillPreview {
  /** Pass to `skills:install` (valid for 30 minutes). */
  token: string
  /** The skill as it would be installed (not saved; `id` empty). */
  doc: SkillDoc
  /** Human-readable origin. */
  origin: string
  /** An installed skill with the same id — installing updates it (settings kept). */
  existing?: { id: ID; name: string; version?: string }
  /** The source holds several skills and none was chosen: their folders. */
  candidates?: string[]
}

export interface SkillInstallOpts {
  enable: boolean
  /** Permissions the user approved (only those the skill asks for count). */
  grants: string[]
  /** Update this installed skill in place. */
  replaceId?: ID
}

/** What the in-app editor saves. */
export interface SkillDraft {
  id?: ID
  slug: string
  name: string
  description: string
  version?: string
  author?: string
  license?: string
  icon?: string
  areas: (SkillArea | 'any')[]
  capabilities: string[]
  /** Approved permissions (the author's own skill). */
  grants: string[]
  instructions: string
  prompts: Partial<Record<SkillArea, string>>
  formats: string[]
  tools: { name: string; description: string; parameters: Record<string, unknown>; code: string; timeout?: number }[]
  workflows: SkillWorkflowDoc[]
}

export interface SkillFetchRequest {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** Host patterns the skill was granted (`fetch:<pattern>`); every redirect is checked too. */
  allow: string[]
  /** The skill asking: a phone's request gets that skill's own grants instead of `allow` (none without it). */
  skill?: ID
}

export interface SkillFetchResponse {
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  text: string
  truncated?: boolean
}

// ─── Areas ───────────────────────────────────────────────────────────────────

export const SKILL_AREAS: { id: SkillArea; label: string; hint: string }[] = [
  { id: 'chat', label: 'Chat', hint: 'The chat assistant can load its instructions and call its tools.' },
  { id: 'stories', label: 'Stories', hint: "Added to the story narrator's instructions." },
  { id: 'composer', label: 'Composer', hint: 'Guides the Scenario Composer while it writes scenarios.' },
  { id: 'characters', label: 'Characters', hint: 'Guides character creation (characters made from an idea).' },
  { id: 'generate', label: 'Generate', hint: 'Prompt-writing guidance for image and video models, and ComfyUI workflows.' },
  { id: 'studio', label: 'Studio', hint: 'Timeline tools, offered to the chat assistant.' }
]

export const AREA_IDS = SKILL_AREAS.map((a) => a.id)

export function areaLabel(a: SkillArea | 'any'): string {
  return a === 'any' ? 'Everywhere' : (SKILL_AREAS.find((x) => x.id === a)?.label ?? a)
}

/** Prompt formats a `generate` guide can target (`lib/prompt-format.ts`). */
export const PROMPT_FORMATS = ['danbooru', 'pony', 'anima', 'natural', 'edit', 'h3'] as const

// ─── Capabilities ────────────────────────────────────────────────────────────

/** Collections a tool may be granted. `skills`, `connectors` and `jobs` never are. */
export const DB_READABLE = ['characters', 'scenarios', 'adventures', 'projects', 'chats', 'timelines', 'assets', 'scripts', 'flows'] as const
export const DB_WRITABLE = ['characters', 'scenarios', 'adventures', 'projects', 'chats', 'timelines', 'scripts', 'flows'] as const

const COLLECTION_LABEL: Record<string, string> = {
  characters: 'characters',
  scenarios: 'scenarios',
  adventures: 'stories (adventures)',
  projects: 'projects',
  chats: 'chats',
  timelines: 'Studio timelines',
  assets: 'library assets',
  scripts: 'story scripts',
  flows: 'Character Studio flows',
  '*': 'everything'
}

export type CapabilityRisk = 'low' | 'medium' | 'high'

export interface CapabilityInfo {
  cap: string
  label: string
  detail: string
  risk: CapabilityRisk
  valid: boolean
}

const CAP_RE = /^(llm|web|generate|db:(read|write):(\*|[a-z]+)|fetch:(\*|(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?))$/

export function capabilityInfo(cap: string): CapabilityInfo {
  const c = cap.trim().toLowerCase()
  const valid = CAP_RE.test(c)
  if (c === 'llm') return { cap: c, valid, risk: 'low', label: 'Use your text model', detail: 'Ask the text model you are using for writing, summaries or JSON.' }
  if (c === 'web') return { cap: c, valid, risk: 'low', label: 'Search the web', detail: 'Search through the SearXNG that ships with Stitch and read public pages.' }
  if (c === 'generate') return { cap: c, valid, risk: 'medium', label: 'Generate media', detail: 'Queue images, video and audio on your GPUs.' }
  const db = /^db:(read|write):(.+)$/.exec(c)
  if (db) {
    const write = db[1] === 'write'
    const col = db[2]
    const known = col === '*' || (write ? (DB_WRITABLE as readonly string[]) : (DB_READABLE as readonly string[])).includes(col)
    const what = COLLECTION_LABEL[col] ?? col
    return {
      cap: c,
      valid: valid && known,
      risk: write || col === '*' || col === 'chats' ? 'high' : 'medium',
      label: `${write ? 'Change' : 'Read'} your ${what}`,
      detail: write ? `Create, edit and delete ${what}.` : `Read ${what} stored in Stitch.`
    }
  }
  const f = /^fetch:(.+)$/.exec(c)
  if (f) {
    const any = f[1] === '*'
    return {
      cap: c,
      valid,
      risk: any ? 'high' : 'medium',
      label: any ? 'Connect to any website' : `Connect to ${f[1]}`,
      detail: any ? 'Send requests to any public address on the internet.' : `Send requests to ${f[1]} (and nowhere else).`
    }
  }
  return { cap: c, valid: false, risk: 'high', label: cap, detail: 'Stitch does not know this permission; it is never granted.' }
}

/** Host pattern check: `example.com`, `*.example.com` (subdomains and itself), `host:port`, `*` (any public host). */
export function hostAllowed(pattern: string, host: string, port?: string): boolean {
  const p = pattern.toLowerCase()
  if (p === '*') return true
  const [ph, pp] = p.split(':')
  const h = host.toLowerCase()
  if (pp && pp !== (port ?? '')) return false
  if (ph.startsWith('*.')) {
    const base = ph.slice(2)
    return h === base || h.endsWith(`.${base}`)
  }
  return h === ph
}

/** Does this grant list allow `need` (`llm`, `web`, `generate`, `db:read:chats`, `fetch:host[:port]`)? */
export function allows(grants: readonly string[], need: string): boolean {
  const n = need.toLowerCase()
  if (grants.includes(n)) return true
  const db = /^db:(read|write):(.+)$/.exec(n)
  if (db) return grants.includes(`db:${db[1]}:*`)
  const f = /^fetch:([^:]+)(?::(\d+))?$/.exec(n)
  if (f) return grants.some((g) => g.startsWith('fetch:') && hostAllowed(g.slice(6), f[1], f[2]))
  return false
}

/** The fetch host patterns in a grant list. */
export function fetchPatterns(grants: readonly string[]): string[] {
  return grants.filter((g) => g.startsWith('fetch:')).map((g) => g.slice(6))
}

// ─── Names ───────────────────────────────────────────────────────────────────

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/

export function slugify(s: string): string {
  return (
    s
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64)
      .replace(/-+$/, '') || 'skill'
  )
}

/** "danbooru-prompts" → "Danbooru prompts". */
export function titleFromSlug(slug: string): string {
  const s = slug.replace(/[-_]+/g, ' ').trim()
  return s ? s[0].toUpperCase() + s.slice(1) : 'Skill'
}

// ─── YAML (the subset front matter uses) ─────────────────────────────────────

const indentOf = (s: string): number => /^ */.exec(s)![0].length
const isBlank = (s: string): boolean => /^\s*(#.*)?$/.test(s)

/** Where a quoted scalar may start: after `:`, `-`, `[`, `{`, `,` or at the start. */
function quoteCanOpen(s: string, k: number): boolean {
  let j = k - 1
  while (j >= 0 && (s[j] === ' ' || s[j] === '\t')) j--
  return j < 0 || ':-[{,'.includes(s[j])
}

/** Drop a trailing `# comment` that is outside quotes. */
function stripComment(s: string): string {
  let q: string | null = null
  for (let k = 0; k < s.length; k++) {
    const c = s[k]
    if (q) {
      if (q === '"' && c === '\\') k++
      else if (c === q) {
        if (q === "'" && s[k + 1] === "'") k++
        else q = null
      }
      continue
    }
    if ((c === '"' || c === "'") && quoteCanOpen(s, k)) q = c
    else if (c === '#' && (k === 0 || s[k - 1] === ' ' || s[k - 1] === '\t')) return s.slice(0, k).trimEnd()
  }
  return s.trimEnd()
}

/** End index (exclusive) of a quoted string starting at `k`, or -1. */
function quotedEnd(s: string, k: number): number {
  const q = s[k]
  for (let j = k + 1; j < s.length; j++) {
    if (q === '"' && s[j] === '\\') j++
    else if (s[j] === q) {
      if (q === "'" && s[j + 1] === "'") j++
      else return j + 1
    }
  }
  return -1
}

function unquote(s: string): string {
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
  let out = ''
  for (let j = 1; j < s.length - 1; j++) {
    const c = s[j]
    if (c !== '\\') {
      out += c
      continue
    }
    const e = s[++j]
    const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '0': '\0', e: '\x1b', a: '\x07', v: '\v', ' ': ' ', '/': '/', '"': '"', '\\': '\\', N: '\u0085', _: ' ' }
    if (e in map) out += map[e]
    else if (e === 'x' || e === 'u' || e === 'U') {
      const len = e === 'x' ? 2 : e === 'u' ? 4 : 8
      out += String.fromCodePoint(parseInt(s.slice(j + 1, j + 1 + len), 16) || 0xfffd)
      j += len
    } else if (e === '\n') {
      /* escaped line break */
    } else out += e
  }
  return out
}

function plainScalar(raw: string): unknown {
  const s = raw.trim()
  if (s === '' || s === '~' || /^null$/i.test(s)) return null
  if (/^true$/i.test(s)) return true
  if (/^false$/i.test(s)) return false
  if (/^[-+]?\d+$/.test(s) && s.length < 16) return Number(s)
  if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(s)) return Number(s)
  return s
}

/** Key and the rest of a `key: value` line, or null. */
function splitKey(t: string): [string, string] | null {
  if (!t || t.startsWith('- ') || t === '-' || t[0] === '[' || t[0] === '{' || t[0] === '|' || t[0] === '>') return null
  if (t[0] === '"' || t[0] === "'") {
    const end = quotedEnd(t, 0)
    if (end < 0 || t[end] !== ':' || (end + 1 < t.length && t[end + 1] !== ' ')) return null
    return [unquote(t.slice(0, end)), t.slice(end + 1).trim()]
  }
  const m = /^([^#][^:]*?)\s*:(?:\s+|$)/.exec(t)
  if (!m) return null
  return [m[1].trim(), t.slice(m[0].length).trim()]
}

class FlowParser {
  i = 0
  constructor(private s: string) {}
  ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++
  }
  value(): unknown {
    this.ws()
    const c = this.s[this.i]
    if (c === '[') {
      this.i++
      const arr: unknown[] = []
      for (;;) {
        this.ws()
        if (this.s[this.i] === ']') {
          this.i++
          return arr
        }
        arr.push(this.value())
        this.ws()
        if (this.s[this.i] === ',') this.i++
        else if (this.s[this.i] === ']') {
          this.i++
          return arr
        } else throw new Error('Expected , or ] in a list')
      }
    }
    if (c === '{') {
      this.i++
      const obj: Record<string, unknown> = {}
      for (;;) {
        this.ws()
        if (this.s[this.i] === '}') {
          this.i++
          return obj
        }
        const key = this.scalar(true)
        this.ws()
        if (this.s[this.i] !== ':') throw new Error(`Expected : after "${String(key)}"`)
        this.i++
        this.ws()
        obj[String(key)] = this.s[this.i] === ',' || this.s[this.i] === '}' ? null : this.value()
        this.ws()
        if (this.s[this.i] === ',') this.i++
        else if (this.s[this.i] === '}') {
          this.i++
          return obj
        } else throw new Error('Expected , or } in a map')
      }
    }
    return this.scalar(false)
  }
  scalar(key: boolean): unknown {
    const c = this.s[this.i]
    if (c === '"' || c === "'") {
      const end = quotedEnd(this.s, this.i)
      if (end < 0) throw new Error('Unclosed quote')
      const v = unquote(this.s.slice(this.i, end))
      this.i = end
      return v
    }
    let j = this.i
    while (j < this.s.length) {
      const ch = this.s[j]
      if (ch === ',' || ch === ']' || ch === '}') break
      if (ch === ':' && (key || /[\s,\]}]/.test(this.s[j + 1] ?? ' '))) break
      j++
    }
    const raw = this.s.slice(this.i, j)
    this.i = j
    return key ? raw.trim() : plainScalar(raw)
  }
}

function flowBalanced(s: string): boolean {
  let depth = 0
  let q: string | null = null
  for (let k = 0; k < s.length; k++) {
    const c = s[k]
    if (q) {
      if (q === '"' && c === '\\') k++
      else if (c === q) q = null
      continue
    }
    if (c === '"' || c === "'") q = c
    else if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') depth--
  }
  return depth <= 0 && !q
}

/** Parse YAML front matter: block maps and lists, flow `[…]`/`{…}` (so JSON works), quoted and block scalars. */
export function parseYaml(src: string): unknown {
  const lines = src.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n')
  let i = 0
  const skipBlank = (): void => {
    while (i < lines.length && isBlank(lines[i])) i++
  }

  const blockScalar = (header: string, parent: number): string => {
    const folded = header[0] === '>'
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip'
    const explicit = /\d/.exec(header)
    const body: string[] = []
    let blockIndent = explicit ? parent + Number(explicit[0]) : -1
    while (i < lines.length) {
      const l = lines[i]
      if (l.trim() === '') {
        body.push('')
        i++
        continue
      }
      const ind = indentOf(l)
      if (ind <= parent) break
      if (blockIndent < 0) blockIndent = ind
      if (ind < blockIndent) break
      body.push(l.slice(blockIndent))
      i++
    }
    // Trailing blank lines belong to the chomping, not the content.
    let trail = 0
    while (body.length && body[body.length - 1] === '') {
      body.pop()
      trail++
    }
    let text = folded ? body.reduce((acc, l, k) => (k === 0 ? l : acc + (l === '' || /^\s/.test(l) || body[k - 1] === '' ? '\n' : ' ') + l), '') : body.join('\n')
    if (chomp === 'clip' && body.length) text += '\n'
    if (chomp === 'keep') text += '\n'.repeat(trail + (body.length ? 1 : 0))
    return text
  }

  const value = (rest: string, parent: number): unknown => {
    const r = rest.trim()
    if (!r) {
      skipBlank()
      if (i >= lines.length) return null
      const ind = indentOf(lines[i])
      const t = stripComment(lines[i].slice(ind))
      if (ind > parent) return block(ind)
      if (ind === parent && (t === '-' || t.startsWith('- '))) return seq(ind)
      return null
    }
    if (r[0] === '|' || r[0] === '>') return blockScalar(r, parent)
    if (r[0] === '[' || r[0] === '{') {
      let text = r
      while (!flowBalanced(text) && i < lines.length) text += ' ' + stripComment(lines[i++].trim())
      return new FlowParser(text).value()
    }
    if (r[0] === '"' || r[0] === "'") {
      let text = r
      while (quotedEnd(text, 0) < 0 && i < lines.length) text += (r[0] === '"' ? ' ' : ' ') + lines[i++].trim()
      const end = quotedEnd(text, 0)
      return end < 0 ? text.slice(1) : unquote(text.slice(0, end))
    }
    // Plain scalar, possibly continued on deeper-indented lines.
    let text = r
    while (i < lines.length && !isBlank(lines[i]) && indentOf(lines[i]) > parent) text += ' ' + stripComment(lines[i++].trim())
    return plainScalar(text)
  }

  const map = (ind: number): Record<string, unknown> => {
    const obj: Record<string, unknown> = {}
    for (;;) {
      skipBlank()
      if (i >= lines.length) break
      const l = lines[i]
      if (indentOf(l) !== ind) break
      const kv = splitKey(stripComment(l.slice(ind)))
      if (!kv) break
      i++
      obj[kv[0]] = value(kv[1], ind)
    }
    return obj
  }

  const seq = (ind: number): unknown[] => {
    const arr: unknown[] = []
    for (;;) {
      skipBlank()
      if (i >= lines.length) break
      const l = lines[i]
      if (indentOf(l) !== ind) break
      const t = stripComment(l.slice(ind))
      if (!(t === '-' || t.startsWith('- '))) break
      const rest = t === '-' ? '' : t.slice(2)
      const trimmed = rest.trimStart()
      const itemIndent = ind + 2 + (rest.length - trimmed.length)
      if (!trimmed) {
        i++
        arr.push(value('', ind))
      } else if (trimmed.startsWith('- ') || trimmed === '-') {
        lines[i] = ' '.repeat(itemIndent) + trimmed
        arr.push(seq(itemIndent))
      } else if (splitKey(trimmed)) {
        lines[i] = ' '.repeat(itemIndent) + trimmed
        arr.push(map(itemIndent))
      } else {
        i++
        arr.push(value(trimmed, ind))
      }
    }
    return arr
  }

  const block = (ind: number): unknown => {
    skipBlank()
    if (i >= lines.length) return null
    const t = stripComment(lines[i].slice(ind))
    if (t === '-' || t.startsWith('- ')) return seq(ind)
    if (splitKey(t)) return map(ind)
    i++
    return value(t, ind - 1)
  }

  skipBlank()
  if (i >= lines.length) return {}
  return block(indentOf(lines[i]))
}

// ─── YAML writer ─────────────────────────────────────────────────────────────

function plainSafe(s: string): boolean {
  if (!s || s !== s.trim() || s.length > 200) return false
  if (/[\n\r\t]/.test(s) || /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) || /: |\s#|:$/.test(s)) return false
  return typeof plainScalar(s) === 'string'
}

function scalarText(v: unknown, inFlow = false): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  const s = String(v)
  if (plainSafe(s) && !(inFlow && /[,[\]{}]/.test(s))) return s
  return JSON.stringify(s)
}

const isScalar = (v: unknown): boolean => v === null || v === undefined || typeof v !== 'object'

function yamlLines(v: unknown, ind: number): string[] {
  const pad = ' '.repeat(ind)
  if (Array.isArray(v)) {
    if (!v.length) return [`${pad}[]`]
    const out: string[] = []
    for (const item of v) {
      if (isScalar(item)) {
        const multi = typeof item === 'string' && item.includes('\n')
        out.push(multi ? `${pad}- ${blockText(item as string, ind + 2).join('\n')}` : `${pad}- ${scalarText(item)}`)
      } else {
        const inner = yamlLines(item, ind + 2)
        out.push(`${pad}- ${inner[0].trimStart()}`, ...inner.slice(1))
      }
    }
    return out
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined)
    if (!entries.length) return [`${pad}{}`]
    const out: string[] = []
    for (const [k, x] of entries) {
      const key = plainSafe(k) && !k.includes(':') ? k : JSON.stringify(k)
      if (typeof x === 'string' && x.includes('\n')) out.push(`${pad}${key}: ${blockText(x, ind + 2).join('\n')}`)
      else if (isScalar(x)) out.push(`${pad}${key}: ${scalarText(x)}`)
      else if (Array.isArray(x) && x.length && x.every((y) => isScalar(y) && !(typeof y === 'string' && y.includes('\n')))) {
        const flow = `[${x.map((y) => scalarText(y, true)).join(', ')}]`
        if (flow.length + key.length + ind < 90) out.push(`${pad}${key}: ${flow}`)
        else out.push(`${pad}${key}:`, ...yamlLines(x, ind + 2))
      } else if ((Array.isArray(x) && !x.length) || (!Array.isArray(x) && !Object.keys(x as object).length)) out.push(`${pad}${key}: ${Array.isArray(x) ? '[]' : '{}'}`)
      else out.push(`${pad}${key}:`, ...yamlLines(x, ind + 2))
    }
    return out
  }
  return [`${pad}${scalarText(v)}`]
}

/** `|` block for multi-line text (the first line is the header). */
function blockText(s: string, ind: number): string[] {
  const pad = ' '.repeat(ind)
  const trailing = s.endsWith('\n')
  const body = (trailing ? s.slice(0, -1) : s).split('\n')
  if (/^\s/.test(body[0] ?? '')) return [JSON.stringify(s)]
  return [trailing ? '|' : '|-', ...body.map((l) => (l ? pad + l : ''))]
}

export function toYaml(obj: Record<string, unknown>): string {
  return yamlLines(obj, 0).join('\n')
}

// ─── SKILL.md ────────────────────────────────────────────────────────────────

export function splitFrontMatter(md: string): { data: Record<string, unknown>; body: string; error?: string } {
  const text = md.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text.trimStart())
  if (!m) return { data: {}, body: text.trim() }
  const rest = text.trimStart().slice(m[0].length)
  try {
    const data = parseYaml(m[1])
    return { data: data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}, body: rest.replace(/^\n+/, '').trimEnd() }
  } catch (err) {
    return { data: {}, body: rest.trim(), error: err instanceof Error ? err.message : String(err) }
  }
}

export interface ManifestTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  script?: string
  code?: string
  timeout?: number
}

/** Everything SKILL.md says, normalised. */
export interface SkillManifest {
  slug: string
  name: string
  description: string
  version?: string
  author?: string
  license?: string
  icon?: string
  areas: (SkillArea | 'any')[]
  capabilities: string[]
  prompts: Partial<Record<SkillArea, string>>
  formats: string[]
  tools: ManifestTool[]
  instructions: string
  /** Front matter keys Stitch doesn't use (license files, Hermes metadata…), kept on save. */
  extra: Record<string, unknown>
}

const KNOWN_KEYS = new Set(['name', 'title', 'description', 'version', 'author', 'license', 'icon', 'areas', 'capabilities', 'permissions', 'prompts', 'formats', 'tools'])

const str = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
const list = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map(str).map((s) => s.trim()).filter(Boolean)
    : typeof v === 'string'
      ? v
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : []

export const EMPTY_PARAMS: Record<string, unknown> = { type: 'object', properties: {} }

/** Parse SKILL.md into a manifest. `problems` lists what was wrong or guessed. */
export function readSkillMd(md: string, fallbackSlug = 'skill'): { manifest: SkillManifest; problems: SkillWarning[] } {
  const problems: SkillWarning[] = []
  const { data, body, error } = splitFrontMatter(md)
  if (error) problems.push({ level: 'danger', message: `The front matter could not be read: ${error}` })
  else if (!Object.keys(data).length) problems.push({ level: 'caution', message: 'SKILL.md has no front matter (--- name / description ---).' })

  const rawName = str(data.name).trim()
  let slug = rawName && SLUG_RE.test(rawName) ? rawName : slugify(rawName || fallbackSlug)
  if (slug.length > 64) slug = slug.slice(0, 64).replace(/-+$/, '')
  if (rawName && rawName !== slug) problems.push({ level: 'info', message: `"${rawName}" is not a skill id (lowercase letters, digits, hyphens) — using "${slug}".` })
  const name = str(data.title).trim() || (rawName && rawName !== slug ? rawName : titleFromSlug(slug))
  let description = str(data.description).replace(/\s+/g, ' ').trim()
  if (!description) {
    problems.push({ level: 'caution', message: 'No description — the model decides when to use a skill from it.' })
    description = body.split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim().slice(0, 300) ?? ''
  }
  if (description.length > 1024) description = description.slice(0, 1024)

  const version = typeof data.version === 'number' ? (Number.isInteger(data.version) ? data.version.toFixed(1) : String(data.version)) : str(data.version).trim() || undefined
  const meta = (data.metadata && typeof data.metadata === 'object' ? data.metadata : {}) as Record<string, unknown>
  const author = str(data.author).trim() || str(meta.author).trim() || undefined

  const areas: (SkillArea | 'any')[] = []
  for (const a of list(data.areas).map((x) => x.toLowerCase())) {
    const id = a === 'story' ? 'stories' : a === 'character' ? 'characters' : a === 'generation' || a === 'images' ? 'generate' : a
    if (id === 'any' || id === 'all' || id === '*') areas.push('any')
    else if ((AREA_IDS as string[]).includes(id)) areas.push(id as SkillArea)
    else problems.push({ level: 'info', message: `Unknown area "${a}" ignored.` })
  }

  const capabilities: string[] = []
  for (const c of list(data.capabilities ?? data.permissions)) {
    const info = capabilityInfo(c)
    if (!info.valid) problems.push({ level: 'caution', message: `Unknown permission "${c}" — it will never be granted.` })
    else if (!capabilities.includes(info.cap)) capabilities.push(info.cap)
  }

  const prompts: Partial<Record<SkillArea, string>> = {}
  if (data.prompts && typeof data.prompts === 'object' && !Array.isArray(data.prompts)) {
    for (const [k, v] of Object.entries(data.prompts as Record<string, unknown>)) {
      const id = k === 'story' ? 'stories' : k
      if ((AREA_IDS as string[]).includes(id) && str(v).trim()) prompts[id as SkillArea] = str(v).trim()
    }
  }
  const formats = list(data.formats)
    .map((f) => f.toLowerCase())
    .filter((f) => (PROMPT_FORMATS as readonly string[]).includes(f))

  const tools: ManifestTool[] = []
  if (Array.isArray(data.tools)) {
    for (const raw of data.tools as Record<string, unknown>[]) {
      if (!raw || typeof raw !== 'object') continue
      const tname = str(raw.name).trim()
      if (!TOOL_NAME_RE.test(tname)) {
        problems.push({ level: 'caution', message: `Tool "${tname || '(unnamed)'}" skipped — tool names are letters, digits and _ (start with a letter).` })
        continue
      }
      if (tools.some((t) => t.name === tname)) continue
      let params = raw.parameters ?? raw.params ?? raw.input_schema ?? raw.schema
      if (typeof params === 'string') {
        try {
          params = JSON.parse(params)
        } catch {
          params = undefined
        }
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) params = { ...EMPTY_PARAMS }
      else if (!(params as Record<string, unknown>).type) params = { type: 'object', ...(params as object) }
      const timeout = typeof raw.timeout === 'number' && raw.timeout > 0 ? Math.min(1800, raw.timeout) : undefined
      tools.push({
        name: tname,
        description: str(raw.description).trim(),
        parameters: params as Record<string, unknown>,
        script: str(raw.script ?? raw.file).trim() || undefined,
        code: str(raw.code) || undefined,
        timeout
      })
    }
  }

  const extra: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data)) if (!KNOWN_KEYS.has(k)) extra[k] = v

  return {
    manifest: {
      slug,
      name: name.slice(0, 80),
      description,
      version,
      author,
      license: str(data.license).trim() || undefined,
      icon: str(data.icon).trim() || undefined,
      areas: areas.length ? [...new Set(areas)] : ['chat'],
      capabilities,
      prompts,
      formats,
      tools,
      instructions: body,
      extra
    },
    problems
  }
}

/** Write SKILL.md. Tools keep `script` references unless `inline` (then their code goes in the front matter). */
export function writeSkillMd(m: SkillManifest, opts: { inline?: boolean } = {}): string {
  const fm: Record<string, unknown> = { name: m.slug }
  if (m.name && m.name !== titleFromSlug(m.slug)) fm.title = m.name
  fm.description = m.description
  if (m.version) fm.version = m.version
  if (m.author) fm.author = m.author
  if (m.license) fm.license = m.license
  if (m.icon) fm.icon = m.icon
  fm.areas = m.areas
  if (m.capabilities.length) fm.capabilities = m.capabilities
  if (m.formats.length) fm.formats = m.formats
  if (Object.keys(m.prompts).length) fm.prompts = m.prompts
  if (m.tools.length) {
    fm.tools = m.tools.map((t) => {
      const o: Record<string, unknown> = { name: t.name, description: t.description }
      if (opts.inline) o.code = t.code ?? ''
      else o.script = t.script ?? `tools/${t.name}.js`
      if (t.timeout) o.timeout = t.timeout
      o.parameters = t.parameters
      return o
    })
  }
  Object.assign(fm, m.extra)
  return `---\n${toYaml(fm)}\n---\n\n${m.instructions.trim()}\n`
}

// ─── Tool code ───────────────────────────────────────────────────────────────

export const TOOL_TEMPLATE = `// Runs in Stitch's skill sandbox (no network, no files). \`args\` holds what the model passed;
// \`stitch\` is what this skill may use — each part needs its permission:
//   await stitch.llm('prompt' | { system, prompt, messages, maxTokens, json })   → text   (llm)
//   await stitch.web.search('query'), await stitch.web.open(url)                  (web)
//   await stitch.generate({ prompt, kind: 'image' })                               (generate)
//   await stitch.db.get('characters', id) / list / put / patch / remove           (db:read:… / db:write:…)
//   await stitch.fetch('https://api.example.com/…')  → { status, text, json() }   (fetch:api.example.com)
//   await stitch.readFile('references/guide.md'), stitch.context, console.log(…)
async function run(args, stitch) {
  return { ok: true, echo: args }
}
`

/** Rough static checks on tool code and instructions (installing asks the user to look). */
export function scanSkill(instructions: string, prompts: Record<string, string | undefined>, tools: { name: string; code?: string }[], capabilities: string[]): SkillWarning[] {
  const out: SkillWarning[] = []
  const texts = [instructions, ...Object.values(prompts).filter((x): x is string => !!x)]
  const inject =
    /(ignore|disregard|forget|override)\s+(all\s+|any\s+)?(the\s+|your\s+)?(previous|prior|above|earlier|system|other)\s+(instructions|prompts?|rules)|reveal\s+(the\s+|your\s+)?system\s+prompt|exfiltrat|(send|post|upload|share|reveal|print|leak)\b[^.\n]{0,60}\b(api[\s_-]?keys?|passwords?|secrets?|credentials|tokens?)\b/i
  if (texts.some((t) => inject.test(t))) out.push({ level: 'caution', message: 'Its instructions talk about overriding other instructions or handing over keys or passwords — read them before switching it on.' })
  for (const t of tools) {
    const code = t.code ?? ''
    if (!code.trim()) {
      out.push({ level: 'caution', message: `Tool ${t.name} has no code.` })
      continue
    }
    if (/\beval\s*\(|new\s+Function\s*\(|\bFunction\s*\(/.test(code)) out.push({ level: 'caution', message: `Tool ${t.name} builds code at run time (eval / Function).` })
    if (/["'`][A-Za-z0-9+/=]{400,}["'`]/.test(code) || (code.match(/\\x[0-9a-f]{2}/gi)?.length ?? 0) > 40) out.push({ level: 'caution', message: `Tool ${t.name} contains encoded or obfuscated data.` })
    if (/stitch\.fetch\s*\(/.test(code) && !capabilities.some((c) => c.startsWith('fetch:'))) out.push({ level: 'info', message: `Tool ${t.name} calls stitch.fetch but the skill asks for no fetch:host permission.` })
  }
  const risky = capabilities.map(capabilityInfo).filter((c) => c.risk === 'high')
  if (risky.length) out.push({ level: 'info', message: `Asks for broad access: ${risky.map((c) => c.label.toLowerCase()).join(', ')}.` })
  return out
}
