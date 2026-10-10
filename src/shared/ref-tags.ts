// Picture / sound / clip references in prompts: one canonical token everywhere — `@image1`, `@audio1`, `@video1`
// (numbered per kind in the request's own order: `images`, `audios`, `refVideo`) — which the UI shows as a chip with a
// thumbnail and main's job queue translates into the words of the model that runs it at dispatch (`translateRefTags`:
// Qwen Image 2.1 `<image1>`, MiniMax H3 `<Picture 1>` / `<Audio 1>` / `<Video 1>`, Klein "image 1", Kontext left /
// right, nothing for models that paint from words). Jobs and assets keep the canonical text, so chips always resolve
// against `params.images` / `audios` / `refVideo`. A follow-up (`GenFollowUp` into 'images') counts the picture it's
// handed as @image1. Older prompts (`<image1>`, `<Picture 1>`…) are left as they are and read back for display only.

export type RefKind = 'image' | 'audio' | 'video'
/** How a recipe's model names its inputs (`RecipeInfo.refSyntax`; 'none' = it never sees pictures — tags are dropped). */
export type RefSyntax = 'qwen' | 'flux2' | 'kontext' | 'h3' | 'h3-frames' | 'words' | 'none'

export interface RefTag {
  kind: RefKind
  n: number
  start: number
  end: number
  raw: string
  legacy?: boolean
}

const KIND: Record<string, RefKind> = { image: 'image', img: 'image', picture: 'image', pic: 'image', photo: 'image', audio: 'audio', sound: 'audio', voice: 'audio', video: 'video', clip: 'video' }
/** `@image1` / `@image 1` (and a few aliases); never inside a word or an e-mail address. */
const CANON = /(?<![\w@])@(image|img|picture|pic|photo|audio|sound|voice|video|clip)\s?(\d{1,2})(?!\d)/gi
/** Older prompts in the library (and models' own words): <image1>, <Picture 1>, <Audio 2>, <Video 1>. */
const LEGACY = /<(image|picture|audio|video)\s?(\d{1,2})>/gi

export function parseRefTags(text: string, opts: { legacy?: boolean } = {}): RefTag[] {
  const out: RefTag[] = []
  for (const m of text.matchAll(CANON)) out.push({ kind: KIND[m[1].toLowerCase()], n: Number(m[2]), start: m.index!, end: m.index! + m[0].length, raw: m[0] })
  if (opts.legacy) for (const m of text.matchAll(LEGACY)) out.push({ kind: KIND[m[1].toLowerCase()] ?? 'image', n: Number(m[2]), start: m.index!, end: m.index! + m[0].length, raw: m[0], legacy: true })
  return out.filter((t) => t.n >= 1).sort((a, b) => a.start - b.start)
}

/** The token as written into prompts ('@image2'). */
export const refTag = (kind: RefKind, n: number): string => `@${kind}${n}`
/** The token as shown on a chip ('@image 2'). */
export const refLabel = (kind: RefKind, n: number): string => `@${kind} ${n}`
/** Does the text carry any reference token (canonical, or legacy with `legacy`)? */
export const hasRefTags = (text: string, opts: { legacy?: boolean } = {}): boolean => parseRefTags(text, opts).length > 0

function rewrite(text: string, fn: (t: RefTag) => string, legacy = false): string {
  let out = ''
  let at = 0
  for (const t of parseRefTags(text, { legacy })) {
    out += text.slice(at, t.start) + fn(t)
    at = t.end
  }
  return out + text.slice(at)
}

/** Producers that put `by` inputs in front of the user's: their tags move on by that much. */
export function shiftRefTags(text: string, kind: RefKind, by: number): string {
  return by ? rewrite(text, (t) => (t.kind === kind ? refTag(kind, t.n + by) : t.raw)) : text
}

/** A reordered / trimmed list: `map(n)` = the new number, undefined = gone (the tag is removed). */
export function remapRefTags(text: string, kind: RefKind, map: (n: number) => number | undefined): string {
  return tidy(
    rewrite(text, (t) => {
      if (t.kind !== kind) return t.raw
      const n = map(t.n)
      return n ? refTag(kind, n) : ''
    })
  )
}

export interface RefCounts {
  images: number
  audios: number
  videos: number
  /** H3: the reference clip brings its soundtrack, labelled as the <Audio> before <Video 1> (only when it has sound). */
  videoAudio?: boolean
}

const tidy = (s: string): string =>
  s
    .replace(/\(\s*\)/g, '')
    .replace(/\s*,(\s*,)+/g, ',')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([,.;:!?])/g, '$1')
    .replace(/([,;:])(?=[.!?])/g, '')
    .trim()

/** The prompt in the words the model that runs it reads. Tags without an input are dropped (and reported). */
export function translateRefTags(text: string, syntax: RefSyntax, counts: RefCounts): { text: string; unmatched: RefTag[] } {
  const unmatched: RefTag[] = []
  let dropped = false
  const have = (t: RefTag): boolean => t.n <= (t.kind === 'image' ? counts.images : t.kind === 'audio' ? counts.audios : counts.videos)
  const out = rewrite(text, (t) => {
    if (syntax === 'none') {
      dropped = true
      return ''
    }
    if (!have(t)) {
      unmatched.push(t)
      return ''
    }
    if (t.kind === 'image') {
      if (syntax === 'qwen') return `<image${t.n}>`
      if (syntax === 'h3' || syntax === 'h3-frames') return `<Picture ${t.n}>`
      if (syntax === 'kontext') return counts.images < 2 ? 'the input image' : t.n === 1 ? 'the left image' : 'the right image'
      return `image ${t.n}`
    }
    if (syntax === 'h3') return t.kind === 'audio' ? `<Audio ${t.n + (counts.videoAudio ? 1 : 0)}>` : `<Video ${t.n}>`
    unmatched.push(t)
    return ''
  })
  return { text: dropped || unmatched.length ? tidy(out) : out, unmatched }
}

/** Text-only models: no tags at all. */
export const stripRefTags = (text: string): string => translateRefTags(text, 'none', { images: 0, audios: 0, videos: 0 }).text

/** Older prompts → canonical tags (display): H3's audio numbers include the clip's soundtrack. */
export function canonicalRefTags(text: string, opts: { videoAudio?: boolean } = {}): string {
  return rewrite(
    text,
    (t) => {
      if (!t.legacy) return t.raw
      if (t.kind === 'audio' && opts.videoAudio) return t.n === 1 ? '@video1' : refTag('audio', t.n - 1)
      return refTag(t.kind, t.n)
    },
    true
  )
}

/** Matches any reference wording a planner model might parrot (canonical, legacy, "image 2", "Picture 3"). */
export const REF_WORDING = /\b(?:the image model|reference images?)\b|\b(?:image|picture|img)\s*#?\d+\b|<\s*(?:image|picture|audio|video)\s*\d+\s*>|(?<![\w@])@(?:image|img|picture|audio|video)\s?\d/i
