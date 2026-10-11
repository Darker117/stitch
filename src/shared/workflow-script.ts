// The workflow script contract (`@shared/workflows`): what a script looks like and how its hooks behave. A script is
// plain JavaScript that starts with `export const meta = { … }` — a pure literal, read here without evaluating
// anything — and a body that coordinates helper agents with `agent()`, `pipeline()`, `parallel()`, `phase()`, `log()`,
// `args` and `budget`. DeepSeek Harness-style calls pass the meta on its own and the script is only the body.
//
// The body runs in the skill sandbox worker (`lib/skills-sandbox.worker.ts`, its workflow surface) inside the prelude
// below (`wrapWorkflow`), which defines the hooks over the worker's host calls; the engine (`lib/agent/workflows.ts`)
// answers them and checks everything again. Also here: the JSON Schema subset `agent(…, { schema })` checks replies
// against, and the reader that finds the JSON in an agent's last reply.
//
// Pure (no DOM): `scripts/test-workflows.mjs` runs the parser, the schema checks and the prelude in Node with a mock host.

import { WORKFLOW_LIMITS, type WorkflowMeta } from './workflows'

// ─── Literals ────────────────────────────────────────────────────────────────

export class LiteralError extends Error {
  constructor(
    message: string,
    /** Where in the source it went wrong. */
    readonly at: number
  ) {
    super(message)
  }
}

const ID_START = /[A-Za-z_$\p{L}]/u
const ID_PART = /[\w$\p{L}\p{N}‌‍]/u
const NUM = /^(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)/

/** 1-based line of a position. */
export function lineAt(src: string, at: number): number {
  let n = 1
  for (let i = 0; i < at && i < src.length; i++) if (src[i] === '\n') n++
  return n
}

/** Whitespace and comments from `i` on. */
function skipTrivia(src: string, i: number): number {
  for (;;) {
    const c = src[i]
    if (c === undefined) return i
    if (/\s/.test(c)) i++
    else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) throw new LiteralError('a /* comment is never closed', i)
      i = end + 2
    } else return i
  }
}

/**
 * Read one JavaScript literal at `at` — objects (bare, quoted or numeric keys, trailing commas), arrays, strings ('…',
 * "…", `…` without ${…}), numbers, true / false / null — with comments anywhere. Never evaluates code: anything else
 * (a variable, a call, an operator) is a LiteralError saying what to write instead.
 */
export function readLiteral(src: string, at = 0): { value: unknown; end: number } {
  let i = at
  const fail = (message: string, pos = i): never => {
    throw new LiteralError(message, pos)
  }
  const skip = (): void => {
    i = skipTrivia(src, i)
  }
  const word = (): string => {
    const s = i
    if (!ID_START.test(src[i] ?? '')) return ''
    i++
    while (i < src.length && ID_PART.test(src[i])) i++
    return src.slice(s, i)
  }
  const hex = (n: number): number => {
    const h = src.slice(i, i + n)
    if (h.length < n || !/^[\da-fA-F]+$/.test(h)) fail('a broken \\x / \\u escape in a string')
    i += n
    return parseInt(h, 16)
  }
  const string = (q: string): string => {
    const s = i
    i++
    let out = ''
    for (;;) {
      const c = src[i]
      if (c === undefined) fail(q === '`' ? 'a `backtick` string is never closed' : 'a string is never closed', s)
      if (c === q) {
        i++
        return out
      }
      if (q !== '`' && (c === '\n' || c === '\r')) fail('a string runs past the end of its line — close it, or use a `backtick` string for several lines', s)
      if (q === '`' && c === '$' && src[i + 1] === '{') fail('strings in meta can’t use ${…} — write the text itself')
      if (c === '\\') {
        const e = src[i + 1]
        i += 2
        if (e === undefined) fail('a string is never closed', s)
        else if (e === 'n') out += '\n'
        else if (e === 'r') out += '\r'
        else if (e === 't') out += '\t'
        else if (e === 'b') out += '\b'
        else if (e === 'f') out += '\f'
        else if (e === 'v') out += '\v'
        else if (e === '0' && !/\d/.test(src[i] ?? '')) out += '\0'
        else if (/\d/.test(e)) fail('octal escapes aren’t allowed in strings', i - 2)
        else if (e === 'x') out += String.fromCharCode(hex(2))
        else if (e === 'u') {
          if (src[i] === '{') {
            const close = src.indexOf('}', i)
            const h = close < 0 ? '' : src.slice(i + 1, close)
            const cp = /^[\da-fA-F]{1,6}$/.test(h) ? parseInt(h, 16) : NaN
            if (!(cp <= 0x10ffff)) fail('a broken \\u{…} escape in a string')
            out += String.fromCodePoint(cp)
            i = close + 1
          } else out += String.fromCharCode(hex(4))
        } else if (e === '\r') {
          if (src[i] === '\n') i++
        } else if (e !== '\n' && e !== ' ' && e !== ' ') out += e
        continue
      }
      // A backtick string's line breaks are \n whatever the file uses.
      if (q === '`' && c === '\r') {
        out += '\n'
        i += src[i + 1] === '\n' ? 2 : 1
        continue
      }
      out += c
      i++
    }
  }
  const number = (): number => {
    const s = i
    let sign = 1
    if (src[i] === '+' || src[i] === '-') {
      if (src[i] === '-') sign = -1
      i++
    }
    const m = NUM.exec(src.slice(i, i + 400))
    if (!m) fail('not a number', s)
    i += m![0].length
    if (ID_PART.test(src[i] ?? '')) fail('not a number', s)
    return sign * Number(m![0].replace(/_/g, ''))
  }
  const object = (depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    i++
    for (;;) {
      skip()
      if (src[i] === '}') {
        i++
        return out
      }
      const kAt = i
      const c = src[i]
      let key = ''
      if (c === undefined) fail('an object is never closed — a `}` is missing')
      else if (c === '"' || c === "'") key = string(c)
      else if (c === '`') fail('object keys can’t be `backtick` strings')
      else if (c === '[') fail('computed keys ([…]) aren’t allowed — write the key itself')
      else if (src.startsWith('...', i)) fail('spread (...) isn’t allowed — write the properties out')
      else if (/[\d.]/.test(c)) key = String(number())
      else {
        key = word()
        if (!key) fail(`unexpected \`${c}\` where a key should be`)
      }
      skip()
      if (src[i] !== ':') {
        if (src[i] === ',' || src[i] === '}') fail(`\`${key}\` has no value — shorthand properties aren’t allowed, write \`${key}: …\``, kAt)
        if (src[i] === '(') fail(`\`${key}\` is a method — only plain values are allowed`, kAt)
        fail(`expected \`:\` after the key \`${key}\``)
      }
      i++
      const v = value(depth + 1)
      // (defineProperty: a "__proto__" key is data, not the prototype.)
      if (v !== undefined) Object.defineProperty(out, key, { value: v, enumerable: true, writable: true, configurable: true })
      skip()
      if (src[i] === ',') {
        i++
        continue
      }
      if (src[i] === '}') {
        i++
        return out
      }
      fail(src[i] === undefined ? 'an object is never closed — a `}` is missing' : `expected \`,\` or \`}\` after the value of \`${key}\` — only plain values are allowed (no +, calls or other expressions)`)
    }
  }
  const array = (depth: number): unknown[] => {
    const out: unknown[] = []
    i++
    for (;;) {
      skip()
      if (src[i] === ']') {
        i++
        return out
      }
      if (src[i] === ',') fail('an empty slot in an array (two commas in a row)')
      if (src.startsWith('...', i)) fail('spread (...) isn’t allowed — write the items out')
      const v = value(depth + 1)
      out.push(v === undefined ? null : v)
      skip()
      if (src[i] === ',') {
        i++
        continue
      }
      if (src[i] === ']') {
        i++
        return out
      }
      fail(src[i] === undefined ? 'an array is never closed — a `]` is missing' : 'expected `,` or `]` in an array — only plain values are allowed (no +, calls or other expressions)')
    }
  }
  const value = (depth: number): unknown => {
    if (depth > 40) fail('it is nested too deeply')
    skip()
    const c = src[i]
    if (c === undefined) fail('it ends too early')
    if (c === '{') return object(depth)
    if (c === '[') return array(depth)
    if (c === '"' || c === "'" || c === '`') return string(c)
    if (/[\d.+-]/.test(c)) return number()
    const s = i
    const w = word()
    if (w === 'true') return true
    if (w === 'false') return false
    if (w === 'null') return null
    if (w === 'undefined') return undefined
    if (w) fail(`\`${w}\` isn’t a plain value — no variables, calls or expressions; write the value itself`, s)
    return fail(`unexpected \`${c}\``)
  }
  const v = value(0)
  return { value: v, end: i }
}

// ─── Scripts ─────────────────────────────────────────────────────────────────

export type ParsedWorkflow = { ok: true; meta: WorkflowMeta; body: string } | { ok: false; error: string }

const META_EXAMPLE = "export const meta = { name: 'short-kebab-name', description: 'one line', phases: [{ title: 'Find' }, { title: 'Check' }] }"
/** `export const meta =` (or `const meta =`) where the script starts… */
const META_AT = /^(?:export\s+)?const\s+meta\s*=/
/** …or `export const meta =` where the code (not a prompt quoting it) starts any line — `metaLine`. */
const META_LINE = /^export\s+const\s+meta\s*=/

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/** A meta given as an object, JSON or a literal, checked and tidied. */
export function checkMeta(raw: unknown): { ok: true; meta: WorkflowMeta } | { ok: false; error: string } {
  let v = raw
  if (typeof v === 'string') {
    const s = v.trim()
    try {
      v = JSON.parse(s)
    } catch {
      try {
        const lit = readLiteral(s)
        if (skipTrivia(s, lit.end) < s.length) return { ok: false, error: 'meta must be one object: { name, description, phases }' }
        v = lit.value
      } catch (e) {
        return { ok: false, error: `meta isn’t valid JSON or a plain object (${e instanceof Error ? e.message : String(e)})` }
      }
    }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: `meta must be an object: ${META_EXAMPLE}` }
  const m = v as Record<string, unknown>
  const name = typeof m.name === 'string' ? m.name.trim() : ''
  if (!name) return { ok: false, error: "meta.name is missing — a short kebab-case name, e.g. name: 'review-changes'" }
  const description = typeof m.description === 'string' ? m.description.trim() : ''
  if (!description) return { ok: false, error: "meta.description is missing — one line saying what the workflow does, e.g. description: 'Read every module and list the risks'" }
  if (m.whenToUse !== undefined && m.whenToUse !== null && typeof m.whenToUse !== 'string') return { ok: false, error: 'meta.whenToUse must be a string' }
  const phases: NonNullable<WorkflowMeta['phases']> = []
  if (m.phases !== undefined && m.phases !== null) {
    if (!Array.isArray(m.phases)) return { ok: false, error: "meta.phases must be an array, e.g. phases: [{ title: 'Find' }, { title: 'Check' }]" }
    for (const [i, p] of m.phases.entries()) {
      const title = typeof p === 'string' ? p.trim() : p && typeof p === 'object' && typeof (p as { title?: unknown }).title === 'string' ? (p as { title: string }).title.trim() : ''
      if (!title) return { ok: false, error: `meta.phases[${i}] needs a title, e.g. { title: 'Check' }` }
      const detail = p && typeof p === 'object' ? (p as { detail?: unknown }).detail : undefined
      if (detail !== undefined && detail !== null && typeof detail !== 'string') return { ok: false, error: `meta.phases[${i}].detail must be a string` }
      if (phases.some((x) => x.title === clip(title, 80))) continue
      phases.push({ title: clip(title, 80), ...(typeof detail === 'string' && detail.trim() ? { detail: clip(detail.trim(), 300) } : {}) })
    }
    if (phases.length > 24) return { ok: false, error: 'meta.phases: at most 24 phases' }
  }
  return {
    ok: true,
    meta: {
      name: clip(name, 80),
      description: clip(description, 400),
      ...(typeof m.whenToUse === 'string' && m.whenToUse.trim() ? { whenToUse: clip(m.whenToUse.trim(), 400) } : {}),
      ...(phases.length ? { phases } : {})
    }
  }
}

/** What follows meta's literal on its line: only `;` and comments. The end of the statement, or -1. */
function statementEnd(src: string, i: number): number {
  while (i < src.length) {
    const c = src[i]
    if (c === ' ' || c === '\t') i++
    else if (c === ';') return i + 1
    else if (c === '\n' || c === '\r' || (c === '/' && src[i + 1] === '/')) return i
    else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) return -1
      i = end + 2
    } else return -1
  }
  return i
}

/**
 * A script as the `workflow` tool gets it: Claude-style (`export const meta = { … }` first, then the body) or
 * DeepSeek Harness-style (`metaArg` = the meta as an object or JSON, the script = the body). The script's own meta wins.
 * The body keeps its line numbers (meta's lines become empty), so errors point at the script's own lines.
 */
export function parseWorkflowScript(script: string, metaArg?: unknown): ParsedWorkflow {
  if (typeof script !== 'string' || !script.trim()) return { ok: false, error: `The script is empty — write the workflow: ${META_EXAMPLE}, then the steps, ending with return <result>.` }
  if (script.length > WORKFLOW_LIMITS.scriptChars) return { ok: false, error: `The script is ${script.length} characters — at most ${WORKFLOW_LIMITS.scriptChars}. Pass data in args and build repeated prompts with a function.` }
  const src = script.replace(/^﻿/, '')
  let start = -1
  let valueAt = -1
  try {
    const lead = skipTrivia(src, 0)
    const first = META_AT.exec(src.slice(lead))
    if (first) {
      start = lead
      valueAt = lead + first[0].length
    }
  } catch {
    /* an unclosed comment: found below or refused by the sandbox */
  }
  if (start < 0) {
    const line = metaLine(src)
    if (line) ({ start, valueAt } = line)
  }
  let rawMeta: unknown
  let body = src
  if (start >= 0) {
    let lit: { value: unknown; end: number }
    try {
      lit = readLiteral(src, valueAt)
    } catch (e) {
      if (!(e instanceof LiteralError)) throw e
      return { ok: false, error: `meta (line ${lineAt(src, e.at)}): ${e.message}. meta is a plain literal: ${META_EXAMPLE}` }
    }
    const end = statementEnd(src, lit.end)
    if (end < 0) return { ok: false, error: `meta (line ${lineAt(src, lit.end)}): nothing may follow its object on that line but \`;\` — meta is a plain literal (no \`as const\`, calls or other expressions)` }
    rawMeta = lit.value
    body = src.slice(0, start) + src.slice(start, end).replace(/[^\n]/g, '') + src.slice(end)
  } else if (metaArg !== undefined && metaArg !== null && metaArg !== '') rawMeta = metaArg
  else return { ok: false, error: `The script needs its meta first: ${META_EXAMPLE} — then the steps, ending with return <result>.` }
  const meta = checkMeta(rawMeta)
  if (!meta.ok) return meta
  let empty = !body.trim()
  try {
    empty ||= skipTrivia(body, 0) >= body.length
  } catch {
    /* an unclosed comment: the sandbox says where */
  }
  if (empty) return { ok: false, error: 'The script has no steps after meta — call agent() / pipeline() / parallel() and end with return <result>.' }
  const s = stray(body)
  if (s?.kind === 'meta') return { ok: false, error: `line ${lineAt(body, s.at)}: the script has meta twice — keep the one export const meta = { … } at the top.` }
  if (s?.kind === 'export') return { ok: false, error: `line ${lineAt(body, s.at)}: Only meta is exported — the rest of the script is plain statements ending with return <result> (no export default / export function).` }
  if (s?.kind === 'import') return { ok: false, error: `line ${lineAt(body, s.at)}: a workflow can’t import anything — it has no modules, network or files; agents do the work with their tools and the script coordinates them with agent() / pipeline() / parallel().` }
  return { ok: true, meta: meta.meta, body }
}

/** Words after which a `/` starts a regex, not a division. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])
const isLineBreak = (c: string | undefined): boolean => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029'

/**
 * Where the body's own code starts a line with an import or an export (meta again, another export, a static import):
 * statements a workflow can't have. A prompt line that starts with "import " or "export " is just text (`codeLines`).
 */
function stray(src: string): { at: number; kind: 'import' | 'export' | 'meta' } | undefined {
  return codeLines(src, (i) => {
    const head = src.slice(i, i + 80)
    if (/^export\s+const\s+meta\b/.test(head)) return { at: i, kind: 'meta' }
    if (/^export\s*(?:[{*]|(?:default|const|let|var|function|class|async|enum|type|interface)\b)/.test(head)) return { at: i, kind: 'export' }
    if (/^import\s*[{*'"(]|^import\s+[A-Za-z_$][\w$]*\s*(?:,|from\b|[{*A-Za-z_$])/.test(head)) return { at: i, kind: 'import' }
    return undefined
  })
}

/** The first line the code starts with `export const meta =` (a prompt quoting one is text): where it starts and its value. */
function metaLine(src: string): { start: number; valueAt: number } | undefined {
  return codeLines(src, (i) => {
    const m = META_LINE.exec(src.slice(i, i + 200))
    return m ? { start: i, valueAt: i + m[0].length } : undefined
  })
}

/**
 * Calls `visit` where code starts a line (not a property after `x.` on the line before) until it answers. Only code is
 * read — strings, template literals (their ${…} parts are code again), comments and regexes are skipped. A spot it
 * can't read (an unclosed comment) ends the walk: the sandbox still refuses what follows as a SyntaxError.
 */
function codeLines<R>(src: string, visit: (at: number) => R | undefined): R | undefined {
  const n = src.length
  /** Per template expression open (`${`): the brace depth it closes at. */
  const tpl: number[] = []
  let depth = 0
  let lineStart = true
  /** The last code character before (for regex vs division), and the word it ended when it was one. */
  let prev = ''
  let word = ''
  /** A template literal's text from `i` (just after its backtick or a `}` closing a ${…}): where its code resumes. */
  const template = (i: number): number => {
    while (i < n) {
      const c = src[i]
      if (c === '\\') i += 2
      else if (c === '`') return i + 1
      else if (c === '$' && src[i + 1] === '{') {
        tpl.push(depth)
        depth++
        prev = '{'
        word = ''
        return i + 2
      } else i++
    }
    return n
  }
  let i = 0
  while (i < n) {
    const c = src[i]
    if (isLineBreak(c)) {
      lineStart = true
      i++
      continue
    }
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && !isLineBreak(src[i])) i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) return undefined
      if (/[\n\r\u2028\u2029]/.test(src.slice(i, end))) lineStart = true
      i = end + 2
      continue
    }
    if (lineStart) {
      lineStart = false
      // (Not `x.\nimport(…)` — a property named import. Object keys `import: …` are the visitor's to tell apart.)
      if (prev !== '.') {
        const hit = visit(i)
        if (hit !== undefined) return hit
      }
    }
    if (c === '"' || c === "'") {
      // A string ends at its quote — or, broken, at the end of its line (a `\` before \r\n continues it).
      i++
      while (i < n && src[i] !== c && !isLineBreak(src[i])) i += src[i] !== '\\' ? 1 : src[i + 1] === '\r' && src[i + 2] === '\n' ? 3 : 2
      if (src[i] === c) i++
      prev = '"'
      word = ''
      continue
    }
    if ((c === '+' || c === '-') && src[i + 1] === c) {
      // `n++ / 2` divides: after a postfix ++ / -- comes an operator, as after a value.
      if (prev === 'a' || prev === ')' || prev === ']' || prev === '"') prev = 'a'
      else prev = c
      word = ''
      i += 2
      continue
    }
    if (c === '`') {
      i = template(i + 1)
      if (src[i - 1] === '`' || i >= n) {
        prev = '"'
        word = ''
      }
      continue
    }
    if (c === '/') {
      const regex = prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev) || BEFORE_REGEX.has(word)
      i++
      if (regex) {
        // A regex literal: to its closing slash (not inside a [class]); never past its line.
        let cls = false
        while (i < n && !isLineBreak(src[i])) {
          const r = src[i]
          if (r === '\\') i += 2
          else {
            i++
            if (r === '[') cls = true
            else if (r === ']') cls = false
            else if (r === '/' && !cls) break
          }
        }
        while (i < n && /[\w$]/.test(src[i])) i++
        prev = '"'
      } else prev = '/'
      word = ''
      continue
    }
    if (/[\w$\u0080-\uffff]/.test(c)) {
      const s = i
      while (i < n && /[\w$\u0080-\uffff]/.test(src[i]) && !isLineBreak(src[i])) i++
      word = src.slice(s, i)
      prev = 'a'
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (tpl.length && depth === tpl[tpl.length - 1]) {
        tpl.pop()
        i = template(i + 1)
        if (src[i - 1] === '`' || i >= n) {
          prev = '"'
          word = ''
        }
        continue
      }
    }
    prev = c
    word = ''
    i++
  }
  return undefined
}

// ─── JSON Schema (the subset agent() checks against) ─────────────────────────

const SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'items', 'enum', 'const', 'additionalProperties', 'oneOf', 'anyOf', 'description', 'title'])
/** Annotations that change nothing (accepted, never checked). */
const SCHEMA_NOTES = new Set(['$schema', '$comment', 'default', 'examples'])
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const SUPPORTED = 'type, properties, required, items, enum, const, additionalProperties, oneOf, anyOf (plus description / title)'

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

const keyPath = (path: string, key: string): string => (/^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`)

/** Why a schema can't be used (null = fine). Unsupported keywords are refused, never silently ignored. */
export function schemaProblem(schema: unknown, path = 'schema', depth = 0): string | null {
  if (depth > 24) return `${path}: nested too deeply`
  if (depth === 0) {
    let size = 0
    try {
      size = JSON.stringify(schema)?.length ?? 0
    } catch {
      return 'schema must be plain JSON'
    }
    if (size > 20_000) return 'schema is too big (over 20 000 characters) — ask for less'
  }
  if (!isPlainObject(schema)) return `${path} must be an object (a JSON Schema like { type: "object", properties: { … }, required: [ … ] })`
  for (const k of Object.keys(schema)) if (!SCHEMA_KEYS.has(k) && !SCHEMA_NOTES.has(k)) return `${keyPath(path, k)} isn’t supported — use only ${SUPPORTED}`
  const t = schema.type
  if (t !== undefined) {
    const list = Array.isArray(t) ? t : [t]
    if (!list.length || list.some((x) => typeof x !== 'string' || !TYPES.has(x))) return `${path}.type must be one of object, array, string, number, integer, boolean, null (or a list of them)`
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) return `${path}.properties must be an object of schemas`
    for (const [k, s] of Object.entries(schema.properties)) {
      const p = schemaProblem(s, keyPath(`${path}.properties`, k), depth + 1)
      if (p) return p
    }
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((x) => typeof x !== 'string'))) return `${path}.required must be a list of property names`
  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) return `${path}.items must be one schema (lists of schemas per position aren’t supported)`
    const p = schemaProblem(schema.items, `${path}.items`, depth + 1)
    if (p) return p
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) return `${path}.enum must be a non-empty list of values`
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    const p = schemaProblem(schema.additionalProperties, `${path}.additionalProperties`, depth + 1)
    if (p) return p
  }
  for (const k of ['oneOf', 'anyOf'] as const) {
    const xs = schema[k]
    if (xs === undefined) continue
    if (!Array.isArray(xs) || !xs.length) return `${path}.${k} must be a non-empty list of schemas`
    for (const [i, s] of xs.entries()) {
      const p = schemaProblem(s, `${path}.${k}[${i}]`, depth + 1)
      if (p) return p
    }
  }
  for (const k of ['description', 'title'] as const) if (schema[k] !== undefined && typeof schema[k] !== 'string') return `${path}.${k} must be a string`
  return null
}

function kindOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number'
  return typeof v
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => sameValue(x, (b as unknown[])[i]))
  const ka = Object.keys(a as object)
  const kb = Object.keys(b as object)
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

const show = (v: unknown): string => clip(JSON.stringify(v) ?? String(v), 60)

/** Where `value` doesn't fit `schema` ("result.items[2].score: expected number, got string"), or null. */
export function checkSchema(value: unknown, schema: unknown, path = 'result'): string | null {
  if (!isPlainObject(schema)) return null
  const s = schema
  if (s.const !== undefined && !sameValue(value, s.const)) return `${path}: expected ${show(s.const)}`
  if (Array.isArray(s.enum) && !s.enum.some((x) => sameValue(value, x))) return `${path}: expected one of ${clip(s.enum.map((x) => JSON.stringify(x)).join(', '), 200)}, got ${show(value)}`
  if (s.type !== undefined) {
    const want = (Array.isArray(s.type) ? s.type : [s.type]) as string[]
    const k = kindOf(value)
    const fits = want.some((t) => t === k || (t === 'number' && k === 'integer'))
    if (!fits) return `${path}: expected ${want.join(' or ')}, got ${k === 'integer' ? 'number' : k}`
  }
  if (isPlainObject(value)) {
    for (const k of Array.isArray(s.required) ? (s.required as string[]) : []) if (value[k] === undefined) return `${keyPath(path, k)}: missing (required)`
    const props = isPlainObject(s.properties) ? s.properties : {}
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        const p = checkSchema(v, props[k], keyPath(path, k))
        if (p) return p
      } else if (s.additionalProperties === false) return `${keyPath(path, k)}: not allowed (the schema has no such property)`
      else if (isPlainObject(s.additionalProperties)) {
        const p = checkSchema(v, s.additionalProperties, keyPath(path, k))
        if (p) return p
      }
    }
  }
  if (Array.isArray(value) && isPlainObject(s.items)) {
    for (const [i, v] of value.entries()) {
      const p = checkSchema(v, s.items, `${path}[${i}]`)
      if (p) return p
    }
  }
  if (Array.isArray(s.anyOf)) {
    const problems = s.anyOf.map((x) => checkSchema(value, x, path))
    if (!problems.includes(null)) return `${path}: matches none of the allowed shapes (${problems[0]})`
  }
  if (Array.isArray(s.oneOf)) {
    const problems = s.oneOf.map((x) => checkSchema(value, x, path))
    const n = problems.filter((p) => p === null).length
    if (n === 0) return `${path}: matches none of the allowed shapes (${problems[0]})`
    if (n > 1) return `${path}: matches more than one of the oneOf shapes`
  }
  return null
}

// ─── Reading an agent's reply ────────────────────────────────────────────────

/** Balanced {…} / […] spans at the top level of a text (quotes count only inside a span: prose has apostrophes). */
function spans(text: string, open: '{' | '['): [number, number][] {
  const close = open === '{' ? '}' : ']'
  const out: [number, number][] = []
  let depth = 0
  let start = -1
  let inStr = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (depth > 0 && inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
      continue
    }
    if (depth > 0 && c === '"') inStr = true
    else if (c === open || (depth > 0 && (c === '{' || c === '['))) {
      if (depth === 0) start = i
      depth++
    } else if (depth > 0 && (c === '}' || c === ']')) {
      depth--
      if (depth === 0 && c === close) out.push([start, i + 1])
      else if (depth === 0) start = -1
    }
  }
  return out
}

/** Where the bracket opened at `start` closes (any bracket kind nests; strings skipped), or -1. */
function closeOf(text: string, start: number): number {
  let depth = 0
  let inStr = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

function tryParse(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) }
  } catch {
    try {
      // Models also write JS-style objects (bare keys, single quotes, trailing commas).
      const lit = readLiteral(s)
      return skipTrivia(s, lit.end) >= s.length ? { ok: true, value: lit.value } : { ok: false }
    } catch {
      return { ok: false }
    }
  }
}

/**
 * The JSON an agent's last reply ends with: the whole reply, else its last ```json``` block, else the last {…} (or […]
 * when the schema wants an array) that parses. `found: false` when there is none.
 */
export function lastJson(text: string, want: 'object' | 'array' = 'object'): { found: true; value: unknown } | { found: false } {
  const t = text.trim()
  const fits = (v: unknown): boolean => (want === 'array' ? Array.isArray(v) : isPlainObject(v))
  const whole = tryParse(t)
  if (whole.ok && fits(whole.value)) return { found: true, value: whole.value }
  const fences = [...t.matchAll(/```(?:json|javascript|js)?[ \t]*\r?\n?([\s\S]*?)```/gi)].map((m) => m[1].trim())
  for (const f of fences.reverse()) {
    const r = tryParse(f)
    if (r.ok && fits(r.value)) return { found: true, value: r.value }
  }
  const open = want === 'array' ? '[' : '{'
  for (const [a, b] of spans(t, open).reverse()) {
    const r = tryParse(t.slice(a, b))
    if (r.ok && fits(r.value)) return { found: true, value: r.value }
  }
  // A stray bracket in the prose before it unbalances the spans: try from each opening bracket instead (the one that
  // ends last wins, the outermost of those first).
  const starts: number[] = []
  for (let i = 0; i < t.length; i++) if (t[i] === open) starts.push(i)
  const cands = starts
    .slice(-200)
    .map((s) => [s, closeOf(t, s)] as const)
    .filter(([, e]) => e > 0)
    .sort((x, y) => y[1] - x[1] || x[0] - y[0])
  for (const [a, b] of cands) {
    const r = tryParse(t.slice(a, b))
    if (r.ok && fits(r.value)) return { found: true, value: r.value }
  }
  return { found: false }
}

// ─── The prelude: the hooks inside the sandbox ───────────────────────────────

/** The options agent() takes. */
export const AGENT_OPTIONS = ['label', 'phase', 'schema', 'tools', 'model', 'effort', 'instructions'] as const

/** The name misuse errors carry: pipeline() / parallel() pass them on instead of turning them into null. */
export const MISUSE = 'WorkflowMisuse'

/**
 * phase() / log() calls a run passes on (later ones are dropped): a script looping on log() would flood the app with
 * host calls — and keep the sandbox's CPU guard paused, which runs only while no call is waiting.
 */
export const NOTES_MAX = 2000

// The script body runs inside `run(args, host)` — the sandbox worker's entry point — as an async function, so top-level
// await and `return` work. `host` is the worker's workflow surface: host calls agent / phase / log / budget, each
// answered by the engine with the run's spend so far (`spent`) and what the chat's budget has left (`left`, null = no
// limit). A misused hook throws a MISUSE error; the first one is kept and re-thrown at every later hook call and when
// the body ends, so a script can't swallow it and carry on. A spent budget isn't misuse: agent() then resolves null
// without starting anyone, so the script returns what it has.
// (Plain JavaScript in a string: no backticks or ${ in it.)
const PRELUDE = `async function run(__args, __host) {
'use strict';
const __ctx = (__host && __host.context) || {};
const __OPTS = ${JSON.stringify(AGENT_OPTIONS)};
const __total = typeof __ctx.total === 'number' ? __ctx.total : null;
const __maxAgents = typeof __ctx.maxAgents === 'number' ? __ctx.maxAgents : ${WORKFLOW_LIMITS.agents};
let __fatal = null;
let __spent = 0;
let __left;
let __started = 0;
let __notes = 0;
function __misuse(message) {
  const e = new Error(String(message));
  e.name = '${MISUSE}';
  if (!__fatal) __fatal = e;
  return e;
}
function __isMisuse(e) {
  return !!e && typeof e === 'object' && e.name === '${MISUSE}';
}
function __alive() {
  if (__fatal) throw __fatal;
}
function __seen(r) {
  if (r && typeof r.spent === 'number' && r.spent > __spent) __spent = r.spent;
  if (r && (typeof r.left === 'number' || r.left === null)) __left = r.left;
  return r;
}
function __remaining() {
  if (__left === null) return Infinity;
  if (typeof __left === 'number') return Math.max(0, __left);
  return __total === null ? Infinity : Math.max(0, __total - __spent);
}
function __show(v) {
  if (typeof v === 'string') return v;
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch (e) {
    return String(v);
  }
}
const args = __args === undefined || __args === null ? {} : __args;
const budget = Object.freeze({
  total: __total,
  spent: function () { return __spent; },
  remaining: __remaining
});
function phase(title) {
  __alive();
  if (typeof title !== 'string' || !title.trim()) throw __misuse('phase(title): give it a title string, e.g. phase("Review")');
  if (++__notes <= ${NOTES_MAX}) __host.phase(title.trim()).then(__seen, function () {});
}
function log(...parts) {
  __alive();
  if (++__notes <= ${NOTES_MAX}) __host.log(parts.map(__show).join(' ')).then(__seen, function () {});
}
async function agent(prompt, opts) {
  __alive();
  if (typeof prompt !== 'string' || !prompt.trim()) throw __misuse('agent(prompt, opts): the prompt must be a non-empty string with everything the agent needs');
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) throw __misuse('agent(prompt, opts): opts must be an object, e.g. { label: "reader", schema: { type: "object" } }');
  const o = opts || {};
  const bad = Object.keys(o).filter(function (k) { return __OPTS.indexOf(k) < 0; });
  if (bad.length) throw __misuse('agent(): unknown option ' + bad.join(', ') + ' (it takes ' + __OPTS.join(', ') + ')');
  // The budget is spent: nobody more starts — null, like a failed agent, so the script returns what it has.
  if (__remaining() <= 0) return null;
  if (++__started > __maxAgents) throw __misuse('agent(): more than ' + __maxAgents + ' agents in one run — give each agent a bigger part of the job');
  let r;
  try {
    r = await __host.agent(prompt, o);
  } catch (e) {
    throw __misuse('agent(): ' + (e && e.message ? e.message : String(e)));
  }
  __seen(r);
  if (r && r.misuse) throw __misuse('agent(): ' + r.misuse);
  // Not started after all (the chat's budget ran out meanwhile): it doesn't count towards the run's agents.
  if (r && r.skipped) __started--;
  __alive();
  return r && r.ok ? (r.value === undefined ? null : r.value) : null;
}
async function parallel(thunks) {
  __alive();
  if (!Array.isArray(thunks)) throw __misuse('parallel(thunks): pass an array of functions, e.g. parallel(items.map((x) => () => agent("…")))');
  for (let i = 0; i < thunks.length; i++) {
    if (typeof thunks[i] !== 'function') throw __misuse('parallel(thunks): item ' + i + ' is ' + (thunks[i] === null ? 'null' : typeof thunks[i]) + ', not a function — wrap each call: () => agent("…")');
  }
  const out = await Promise.all(thunks.map(async function (t) {
    try {
      const v = await t();
      return v === undefined ? null : v;
    } catch (e) {
      if (__isMisuse(e)) throw e;
      return null;
    }
  }));
  __alive();
  return out;
}
async function pipeline(items, ...stages) {
  __alive();
  if (!Array.isArray(items)) throw __misuse('pipeline(items, stage1, stage2, …): items must be an array');
  if (!stages.length) throw __misuse('pipeline(items, stage1, …): give at least one stage function');
  for (let i = 0; i < stages.length; i++) {
    if (typeof stages[i] !== 'function') throw __misuse('pipeline(): stage ' + (i + 1) + ' is ' + (stages[i] === null ? 'null' : typeof stages[i]) + ', not a function — each stage is (previous, item, index) => …');
  }
  const out = await Promise.all(items.map(async function (item, index) {
    let prev = item;
    for (let s = 0; s < stages.length; s++) {
      try {
        prev = await stages[s](prev, item, index);
      } catch (e) {
        if (__isMisuse(e)) throw e;
        return null;
      }
    }
    return prev === undefined ? null : prev;
  }));
  __alive();
  return out;
}
const __value = await (async function () {
`

const EPILOGUE = `
})();
__alive();
return __value === undefined ? null : __value;
}
`

/** Lines of the prelude before the body's first line. */
export const PRELUDE_LINES = PRELUDE.split('\n').length - 1

/**
 * The code the sandbox runs for a body: `run(args, host)` with the hooks in scope. `lineOffset` + `bodyLines` let the
 * worker turn an error's line back into the script's own line.
 */
export function wrapWorkflow(body: string): { code: string; lineOffset: number; bodyLines: number } {
  return { code: PRELUDE + body + EPILOGUE, lineOffset: PRELUDE_LINES, bodyLines: body.split('\n').length }
}

/** The script line of a line in the wrapped code (undefined = in the prelude or after the body). */
export function scriptLine(codeLine: number, wrapped: { lineOffset: number; bodyLines: number }): number | undefined {
  const l = codeLine - wrapped.lineOffset
  return l >= 1 && l <= wrapped.bodyLines ? l : undefined
}
