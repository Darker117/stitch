// Words in pictures (`@shared/layout` boxes + OCR): which models letter text themselves and how (`textSkill`: in
// layout boxes — MOSS-Image, Ideogram 4, Qwen Image Edit's boxed edits — or from words in the prompt — Qwen Image 2.1,
// Flux.2 Klein), quoted words in a prompt turned into text boxes (`quotedText`, `autoTextBoxes`), boxes put in words
// for the models that letter from the prompt (`proseText`), and what the OCR read checked against the boxes
// (`matchText`: ok / misspelled / moved / missing) with the boxes to letter again (`textToFix`, `fixInstruction`).
// Pure: main's OCR service, the renderer and app tools use it. `node scripts/test-ocr.mjs` (with the OCR models),
// `node scripts/test-text-layout.mjs`.
import { boxWhere, editInstruction, type LayoutBox } from './layout'

/** A line of text the OCR found: its words and where (fractions of the picture). */
export interface OcrLine {
  text: string
  x: number
  y: number
  w: number
  h: number
  score: number
}

export interface OcrResult {
  lines: OcrLine[]
  width: number
  height: number
  ms: number
  /** Close-up reads asked for (`crops`), in order: the lines in each, in the picture's fractions. */
  near?: OcrLine[][]
}

/** The text reader (main `services/ocr`): its models here or not, and their download. */
export interface OcrStatus {
  installed: boolean
  /** Bytes still to fetch. */
  bytes: number
  downloading?: { received: number; total: number }
  error?: string
}

export type TextSkill = 'boxes' | 'prose' | 'none'

/**
 * How a recipe's model letters words: `boxes` = it reads layout boxes and draws their text where they say (MOSS-Image,
 * Ideogram 4; Qwen Image Edit for boxed edits), `prose` = it letters what the prompt quotes well, placed by words
 * (Qwen Image 2.1, Flux.2 Klein, MiniMax H3 Image), `none` = text comes out garbled — Stitch letters it itself where it can.
 */
export const TEXT_RECIPES: Record<string, TextSkill> = {
  'moss-image': 'boxes',
  ideogram4: 'boxes',
  'qwen21-edit': 'boxes',
  'qwen21-t2i': 'prose',
  'flux2-klein': 'prose',
  'minimax-h3-image': 'prose'
}

export const textSkill = (recipeId: string | undefined): TextSkill => (recipeId ? (TEXT_RECIPES[recipeId] ?? 'none') : 'none')

/** Recipes that paint a new picture with boxes (not edits). */
export const BOX_PAINTERS = ['moss-image', 'ideogram4']

// ─── Words in prompts ────────────────────────────────────────────────────────

/** Quoted words meant to be lettered: double quotes, curly quotes, «…», 「…」 / 『…』 — short enough to be a sign or a title. */
export function quotedText(prompt: string): { text: string; at: number; before: string; after: string }[] {
  const out: { text: string; at: number; before: string; after: string }[] = []
  const re = /"([^"\n]{1,80})"|“([^”\n]{1,80})”|«([^»\n]{1,80})»|「([^」\n]{1,40})」|『([^』\n]{1,40})』/g
  let m: RegExpExecArray | null
  let last = 0
  while ((m = re.exec(prompt))) {
    const end = m.index + m[0].length
    const text = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim()
    if (text && text.split(/\s+/).length <= 10) {
      const next = prompt.slice(end).search(/["“«「『]/)
      // the words since the quote before (its own trailing "at the bottom" is its, not this one's) and up to the next
      const before = prompt.slice(Math.max(last, m.index - 60), m.index).toLowerCase().replace(TRAILING, '')
      const after = prompt.slice(end, Math.min(end + 60, next < 0 ? Infinity : end + next)).toLowerCase()
      out.push({ text, at: m.index, before, after })
    }
    last = end
  }
  return out
}

/** A place said right after the words: '"Look up" at the bottom'. */
const TRAILING = /^[\s,]*(?:(?:is |are )?(?:written |lettered |placed |printed )?)(at the top|across the top|along the top|at the bottom|along the bottom|across the bottom|in the middle|in the centre|in the center)\b/

const BANDS: ['top' | 'bottom' | 'middle', RegExp][] = [
  ['top', /\b(?:title[ds]?|heading|headline|banner|masthead|logo|at the top|top of|across the top)\b/g],
  ['bottom', /\b(?:caption|footer|subtitle|small print|tagline|at the bottom|bottom of|underneath|below)\b/g],
  ['middle', /\b(?:sign|board|label|says|reads|reading|written|lettering|neon)\b/g]
]

/** Where a quote's own words put it: a place right after it, else the nearest word before it — a title / heading at the top, a caption / footer at the bottom, a sign in the middle. */
function bandOf(before: string, after = ''): 'top' | 'bottom' | 'middle' | undefined {
  const trailing = TRAILING.exec(after)?.[1]
  if (trailing) return /top/.test(trailing) ? 'top' : /bottom/.test(trailing) ? 'bottom' : 'middle'
  let band: 'top' | 'bottom' | 'middle' | undefined
  let at = -1
  for (const [b, re] of BANDS) for (const m of before.matchAll(re)) if (m.index >= at) [at, band] = [m.index, b]
  return band
}

/**
 * Text boxes for the quoted words a prompt has no box for yet: titles across the top, captions along the bottom, the
 * rest down the middle in the order they're written — each sized by its length. Boxes already there stay (a quote they
 * already letter isn't added again).
 */
export function autoTextBoxes(prompt: string, existing: LayoutBox[] = []): LayoutBox[] {
  const have = new Set(existing.filter((b) => b.kind === 'text').map((b) => norm(b.text ?? '')))
  const quotes = quotedText(prompt).filter((q) => !have.has(norm(q.text)))
  if (!quotes.length) return existing
  const bands = quotes.map((q, i) => bandOf(q.before, q.after) ?? (i === 0 && quotes.length > 1 ? 'top' : 'middle'))
  const out = [...existing]
  const placed: Record<string, number> = { top: 0, middle: 0, bottom: 0 }
  quotes.forEach((q, i) => {
    const band = bands[i]
    const n = placed[band]++
    const chars = [...q.text].length
    const w = Math.min(0.84, Math.max(0.24, 0.05 + chars * (band === 'top' ? 0.055 : 0.04)))
    const h = band === 'top' ? 0.14 : band === 'bottom' ? 0.08 : 0.11
    const y = band === 'top' ? 0.05 + n * 0.16 : band === 'bottom' ? 0.86 - n * 0.1 : 0.4 + n * 0.14
    out.push({ id: `auto${i + 1}`, kind: 'text', x: (1 - w) / 2, y: Math.min(0.9, Math.max(0.02, y)), w, h, desc: band === 'top' ? 'a bold title, large clean lettering' : band === 'bottom' ? 'small clean caption lettering' : 'clear, legible lettering', text: q.text })
  })
  return out
}

/**
 * Text boxes as sentences for a model that letters from the prompt but reads no layout (Qwen Image 2.1, Flux.2
 * Klein): "The exact words "OPEN" are written at the top left in big red letters." — added to its prompt.
 */
export function proseText(boxes: LayoutBox[]): string {
  return boxes
    .filter((b) => b.kind === 'text' && b.text?.trim())
    .map((b) => `The exact words "${b.text!.trim()}" are written ${boxWhere(b) === 'the centre' ? 'in the centre' : `at ${boxWhere(b)}`}${b.desc.trim() ? `, ${b.desc.trim().replace(/\.$/, '')}` : ''}, spelled exactly like that.`)
    .join(' ')
}

// ─── Checking what was lettered ──────────────────────────────────────────────

/** Letters and digits only, case-folded and width-folded (Ｆ → f): what OCR and the box are compared on. */
export function norm(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 1 = the same words (punctuation, spacing and case aside), 0 = nothing alike (edit distance over the longer). */
export function textScore(want: string, got: string): number {
  const a = [...norm(want)]
  const b = [...norm(got)]
  if (!a.length || !b.length) return a.length === b.length ? 1 : 0
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length)
}

/**
 * The words wanted against what was read, where the read text may run on into a neighbouring bubble or sign
 * ("The passis snowed in Then we"): the best run of read words about as long as the wanted ones.
 */
export function wordsScore(want: string, read: string): number {
  let best = textScore(want, read)
  const words = read.split(/\s+/).filter(Boolean)
  const n = want.split(/\s+/).filter(Boolean).length
  if (words.length <= n) return best
  for (let size = Math.max(1, n - 1); size <= Math.min(words.length, n + 2); size++) {
    for (let i = 0; i + size <= words.length; i++) best = Math.max(best, textScore(want, words.slice(i, i + size).join(' ')))
  }
  return best
}

/**
 * How sure the reader must be (its mean confidence over the lines read) before a read that doesn't match counts as
 * wrong. Measured on comic pages from Ideogram 4: right reads 0.89–0.97, its condensed hand lettering misread at 0.60–0.73.
 */
export const READ_SURE = 0.82

/** Read close enough to call it right (one slip in a dozen letters). */
export const TEXT_OK = 0.85

export interface TextCheck {
  id: string
  want: string
  /** `unclear` = something like the words is there but the reader isn't sure of it (stylised, condensed lettering): not fixed. */
  status: 'ok' | 'misspelled' | 'moved' | 'missing' | 'unclear'
  /** What was read in the box (or where it was found). */
  read?: string
  score: number
  /** Moved: where the words were lettered instead; misspelled: where the wrong words are. */
  found?: { x: number; y: number; w: number; h: number }
}

const overlap = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

const union = (ls: OcrLine[]): { x: number; y: number; w: number; h: number } => {
  const x = Math.min(...ls.map((l) => l.x))
  const y = Math.min(...ls.map((l) => l.y))
  return { x, y, w: Math.max(...ls.map((l) => l.x + l.w)) - x, h: Math.max(...ls.map((l) => l.y + l.h)) - y }
}

/** Reading order: rows top to bottom, left to right within a row. */
const ordered = (lines: OcrLine[]): OcrLine[] => [...lines].sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) / 2 ? a.x - b.x : a.y - b.y))

/** Lines that read as one block: a line and the lines right under it that overlap it across (a bubble's wrapped rows, a long title), up to four. */
function blocks(lines: OcrLine[]): OcrLine[][] {
  const out: OcrLine[][] = []
  for (const l of lines) {
    const chain = [l]
    for (let k = 0; k < 3; k++) {
      const last = chain[chain.length - 1]
      const next = lines
        .filter((m) => !chain.includes(m) && m.y > last.y + last.h * 0.3 && m.y < last.y + last.h * 2.2 && Math.min(m.x + m.w, last.x + last.w) - Math.max(m.x, last.x) > 0.3 * Math.min(m.w, last.w))
        .sort((a, b) => a.y - b.y)[0]
      if (!next) break
      chain.push(next)
    }
    for (let n = 1; n <= chain.length; n++) out.push(chain.slice(0, n))
  }
  return out
}

const joined = (ls: OcrLine[]): string => ls.map((l) => l.text).join(' ')

/**
 * Each text box against what the OCR read: the lines mostly inside it (with a margin — a model letters a little past
 * its box) read together, or a block of them (a bubble's wrapped rows); the right words there = ok, other words there
 * = misspelled, the words lettered elsewhere = moved (with where), nothing = missing. `near` = what a close-up read of
 * each box found (by box id; small or narrow lettering the whole-picture read misses), in the picture's fractions.
 */
export function matchText(boxes: LayoutBox[], lines: OcrLine[], near: Record<string, OcrLine[]> = {}): TextCheck[] {
  const sorted = ordered(lines)
  const groups = [...blocks(sorted), ...Object.values(near).flatMap((ls) => blocks(ordered(ls)))]
  return boxes
    .filter((b) => b.kind === 'text' && b.text?.trim())
    .map((b) => {
      const want = b.text!.trim()
      const pad = { x: b.x - b.w * 0.15, y: b.y - b.h * 0.35, w: b.w * 1.3, h: b.h * 1.7 }
      const within = (ls: OcrLine[]): OcrLine[] => ls.filter((l) => overlap(l, pad) >= 0.5 * l.w * l.h)
      const here = [within(sorted), within(ordered(near[b.id] ?? []))].filter((ls) => ls.length)
      // what was read there, every way it can be put together
      const tries = here.flatMap((ls) => [ls, ...blocks(ls), ...ls.map((l) => [l])])
      let best = { score: 0, read: '', sure: 1 }
      for (const t of tries) {
        const score = wordsScore(want, joined(t))
        if (score > best.score) best = { score, read: joined(t), sure: t.reduce((n, l) => n + l.score, 0) / t.length }
      }
      if (best.score >= TEXT_OK) return { id: b.id, want, status: 'ok' as const, read: best.read, score: best.score }
      // Elsewhere: a line, or a block of them, nowhere near this box.
      const mine = new Set(here.flat())
      let away: { score: number; ls: OcrLine[] } = { score: 0, ls: [] }
      for (const g of groups) {
        if (g.some((l) => mine.has(l) || overlap(l, pad) >= 0.5 * l.w * l.h)) continue
        const score = wordsScore(want, joined(g))
        if (score > away.score) away = { score, ls: g }
      }
      if (away.score >= TEXT_OK) return { id: b.id, want, status: 'moved' as const, read: joined(away.ls), score: away.score, found: union(away.ls) }
      // Like the words, but read unsurely: the reader can't tell — not called wrong.
      if (here.length && best.score >= 0.5 && best.sure < READ_SURE) return { id: b.id, want, status: 'unclear' as const, read: best.read, score: best.score }
      // other words there: where they are (their own balloon) — Stitch letters the right ones over just them
      if (here.length) return { id: b.id, want, status: 'misspelled' as const, read: best.read || joined(here[0]), score: best.score, found: union(here[0]) }
      return { id: b.id, want, status: 'missing' as const, score: 0 }
    })
}

/** Close-up regions to read for these boxes (fractions of the picture): each text box with room around it; whole-picture checks need none. */
export function textCrops(boxes: LayoutBox[]): { id: string; x: number; y: number; w: number; h: number }[] {
  return boxes
    .filter((b) => b.kind === 'text' && b.text?.trim() && (b.w < 0.99 || b.h < 0.99))
    .map((b) => {
      const x = Math.max(0, b.x - b.w * 0.3)
      const y = Math.max(0, b.y - b.h * 0.6)
      return { id: b.id, x, y, w: Math.min(1, b.x + b.w * 1.3) - x, h: Math.min(1, b.y + b.h * 1.6) - y }
    })
}

/** Boxes to letter again: what came out misspelled or missing (moved words are right, just elsewhere — `moved` adds them). */
export function textToFix(boxes: LayoutBox[], checks: TextCheck[], moved = false): LayoutBox[] {
  const bad = new Set(checks.filter((c) => c.status === 'misspelled' || c.status === 'missing' || (moved && c.status === 'moved')).map((c) => c.id))
  return boxes.filter((b) => bad.has(b.id))
}

/** The image editor's instruction to letter those boxes exactly (Qwen Image Edit's boxed edit). */
export function fixInstruction(boxes: LayoutBox[]): string {
  return editInstruction('Rewrite the lettering so it reads exactly as given, spelled letter for letter, in the same style, colour and size as the lettering around it. Change nothing else.', boxes.map((b) => ({ ...b, desc: b.desc || 'the same lettering style' })))
}

/** One line for a card / a tool result: "2 of 3 lettered right — "Sector 7" came out "Sectr 7"". */
export function textSummary(checks: TextCheck[]): string {
  if (!checks.length) return ''
  const ok = checks.filter((c) => c.status === 'ok').length
  const unclear = checks.filter((c) => c.status === 'unclear').length
  const bad = checks.find((c) => c.status !== 'ok' && c.status !== 'unclear')
  if (!bad) {
    if (!unclear) return checks.length === 1 ? 'Lettered right' : `All ${checks.length} lettered right`
    return ok ? `${ok} of ${checks.length} lettered right; ${unclear} too stylised to read back` : `Too stylised to read back`
  }
  const why = bad.status === 'missing' ? `"${bad.want}" isn't there` : bad.status === 'moved' ? `"${bad.want}" is lettered somewhere else` : `"${bad.want}" came out "${bad.read}"`
  return `${ok} of ${checks.length} lettered right — ${why}`
}
