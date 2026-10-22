// Layout boxes: rectangles drawn on a picture, each saying what goes there — an object, a character, or text to render
// (with the words) — and optionally its colours. One shape everywhere (`LayoutBox`, fractions of the picture, origin at
// the top left), put in each model's own words when its graph is built:
// - MOSS-Image reads a JSON layout prompt: { summary: { caption }, items: [{ label, caption, text?, palette?, bbox }] },
//   bbox = [y0, x0, y1, x1] in pixels with the origin at the picture's centre ("abs_centralized", "yxyx") — exactly what
//   ComfyUI's MOSS-Image Layout Prompt node writes (`mossLayoutPrompt`).
// - Ideogram 4 only reads JSON captions: { high_level_description, style_description?, compositional_deconstruction:
//   { background, elements: [{ type: obj | text, bbox: [y0, x0, y1, x1] on 0–1000, text?, desc, color_palette? }] } },
//   keys in its training order (`ideogramCaption`; a prompt that already is such a caption passes, with the boxes merged).
// - An image editor (Qwen Image Edit) gets the boxes outlined on the picture it edits, each in its own colour, and an
//   instruction naming each box by its colour and place (`editInstruction`); the graph puts back only what's inside
//   them (`BOX_COLORS`).
// Pure: used by main (recipes), the renderer (the box editor) and app tools (`normalizeBoxes`).

export type LayoutKind = 'object' | 'character' | 'text'

export interface LayoutBox {
  id: string
  /** Left, top, width, height — fractions of the picture (0–1). */
  x: number
  y: number
  w: number
  h: number
  kind: LayoutKind
  /** What goes there ("a red fox curled up asleep"; for text: how it looks — "big cream serif capitals"). */
  desc: string
  /** Text boxes: the words to render. */
  text?: string
  /** Up to 5 colours, #RRGGBB. */
  palette?: string[]
}

/**
 * How a recipe reads boxes (`ParamSpec.layout`): MOSS-Image's / Ideogram 4's own layouts, an editor's outlined boxes,
 * or `prose` = put in words in the prompt for models that letter well but read no layout (Qwen Image 2.1, Flux.2 Klein).
 */
export type LayoutMode = 'moss' | 'ideogram' | 'edit' | 'prose'

/** Each box's colour on screen and in the picture an editor gets (strong, far apart, the 1st red like Qwen's examples). */
export const BOX_COLORS = ['#FF3B30', '#1E88FF', '#00C853', '#FFB300', '#D500F9', '#00E5FF', '#FF6D00', '#FFFFFF']
export const BOX_COLOR_NAMES = ['red', 'blue', 'green', 'yellow', 'purple', 'cyan', 'orange', 'white']
export const MAX_BOXES = 24
/** Boxes an editor is given (more colours than that read as one another). */
export const MAX_EDIT_BOXES = BOX_COLORS.length

export const boxColor = (i: number): string => BOX_COLORS[i % BOX_COLORS.length]
export const colorInt = (hex: string): number => parseInt(hex.replace('#', ''), 16)

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0)
const hexes = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,]+/) : []).map((c) => String(c).trim().toUpperCase()).filter((c) => /^#[0-9A-F]{6}$/.test(c))

/**
 * Boxes as anyone may give them — the editor's own, or an agent's: { x, y, w, h } as fractions (or 0–1000), or
 * bbox: [y0, x0, y1, x1] on 0–1000; kind / type / label object | obj | character | text; desc / caption / description;
 * text; palette / color_palette. Kept inside the picture, at least a sliver big, at most `MAX_BOXES`.
 */
export function normalizeBoxes(raw: unknown): LayoutBox[] {
  if (!Array.isArray(raw)) return []
  const out: LayoutBox[] = []
  for (const [i, r] of raw.entries()) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    let x: number, y: number, w: number, h: number
    if (Array.isArray(o.bbox) && o.bbox.length === 4) {
      const [y0, x0, y1, x1] = o.bbox.map(Number)
      ;[x, y, w, h] = [x0 / 1000, y0 / 1000, (x1 - x0) / 1000, (y1 - y0) / 1000]
    } else {
      ;[x, y, w, h] = [Number(o.x), Number(o.y), Number(o.w ?? o.width), Number(o.h ?? o.height)]
      if ([x, y, w, h].some((v) => v > 1.0001)) [x, y, w, h] = [x / 1000, y / 1000, w / 1000, h / 1000]
    }
    if (w < 0) (x += w), (w = -w)
    if (h < 0) (y += h), (h = -h)
    x = clamp01(x)
    y = clamp01(y)
    w = Math.min(clamp01(w), 1 - x)
    h = Math.min(clamp01(h), 1 - y)
    if (!(w > 0.005 && h > 0.005)) continue
    const k = String(o.kind ?? o.type ?? o.label ?? 'object').toLowerCase()
    const kind: LayoutKind = k === 'text' ? 'text' : k === 'character' || k === 'person' ? 'character' : 'object'
    const desc = String(o.desc ?? o.caption ?? o.description ?? '').trim()
    const text = typeof o.text === 'string' ? o.text : undefined
    const palette = hexes(o.palette ?? o.color_palette).slice(0, 5)
    out.push({ id: typeof o.id === 'string' && o.id ? o.id : `b${i + 1}`, x, y, w, h, kind, desc, ...(kind === 'text' ? { text: text ?? '' } : {}), ...(palette.length ? { palette } : {}) })
    if (out.length >= MAX_BOXES) break
  }
  return out
}

/** Boxes worth sending: something said about them (a text box needs its words or a description). */
export const usableBoxes = (boxes: LayoutBox[]): LayoutBox[] => boxes.filter((b) => b.desc.trim() || (b.kind === 'text' && b.text?.trim()))

/** Where a box sits, in words ("the top left", "the centre", "the bottom"). */
export function boxWhere(b: Pick<LayoutBox, 'x' | 'y' | 'w' | 'h'>): string {
  const cx = b.x + b.w / 2
  const cy = b.y + b.h / 2
  const v = cy < 0.36 ? 'top' : cy > 0.64 ? 'bottom' : ''
  const hz = cx < 0.36 ? 'left' : cx > 0.64 ? 'right' : ''
  if (b.w > 0.8 && b.h > 0.8) return 'most of the picture'
  if (!v && !hz) return 'the centre'
  if (b.w > 0.7) return `across the ${v || 'middle'}`
  if (b.h > 0.7) return `down the ${hz || 'middle'}`
  return `the ${[v, hz].filter(Boolean).join(' ')}`
}

/**
 * Boxes as sentences after the prompt, for a model that reads no layout: "The exact words "OPEN" are written at the
 * top left in big red neon letters. A black cat curled up asleep at the bottom right." No boxes = the prompt.
 */
export function proseLayout(prompt: string, boxes: LayoutBox[]): string {
  const lines = usableBoxes(boxes).map((b) => {
    const where = boxWhere(b)
    const at = where === 'the centre' ? 'in the centre' : where === 'most of the picture' ? 'filling most of the picture' : where.startsWith('across') || where.startsWith('down') ? where : `at ${where}`
    const desc = b.desc.trim().replace(/[.\s]+$/, '')
    if (b.kind === 'text') return `The exact words "${(b.text ?? '').trim()}" are written ${at}${desc ? `, ${desc}` : ''} — spelled exactly like that.`
    return `${desc.charAt(0).toUpperCase()}${desc.slice(1)} ${at}.`
  })
  return lines.length ? `${prompt.trim()}\n\n${lines.join(' ')}` : prompt
}

// ─── MOSS-Image ──────────────────────────────────────────────────────────────

/** The box's edges in pixels enclosing it (floor / ceil, as ComfyUI's node). */
function pixels(b: LayoutBox, width: number, height: number): [number, number, number, number] {
  const r = (v: number): number => Math.round(v * 1e9) / 1e9
  return [Math.floor(r(b.y * height)), Math.floor(r(b.x * width)), Math.ceil(r((b.y + b.h) * height)), Math.ceil(r((b.x + b.w) * width))]
}

/**
 * MOSS-Image's layout prompt for a `width` × `height` picture: the prompt as the whole scene's caption, each box an item
 * (text / character / object). No boxes = the prompt as it is.
 */
export function mossLayoutPrompt(prompt: string, boxes: LayoutBox[], width: number, height: number): string {
  const items = usableBoxes(boxes).map((b) => {
    const label = b.kind === 'text' ? 'text' : b.kind
    const item: Record<string, unknown> = { label, caption: b.desc.trim() }
    if (label === 'text') item.text = b.text ?? ''
    if (b.palette?.length) item.palette = b.palette
    const [y0, x0, y1, x1] = pixels(b, width, height)
    item.bbox = [y0 - Math.floor(height / 2), x0 - Math.floor(width / 2), y1 - Math.floor(height / 2), x1 - Math.floor(width / 2)]
    return item
  })
  if (!items.length) return prompt
  return JSON.stringify({ summary: { caption: prompt.trim() }, items, bbox_coord_space: 'abs_centralized', bbox_format: 'yxyx' })
}

// ─── Ideogram 4 ──────────────────────────────────────────────────────────────

export interface IdeogramStyle {
  /** photograph / illustration / 3d_render / painting / graphic_design …; unset = no style block. */
  medium?: string
  aesthetics?: string
  lighting?: string
  /** Camera / lens for photographs, the art style for everything else. */
  look?: string
  palette?: string[]
}

const bbox1000 = (b: LayoutBox): number[] => [Math.round(b.y * 1000), Math.round(b.x * 1000), Math.round((b.y + b.h) * 1000), Math.round((b.x + b.w) * 1000)].map((v) => Math.min(1000, Math.max(0, v)))

/** A box as an Ideogram 4 element, keys in the order it was trained on. */
function ideogramElement(b: LayoutBox): Record<string, unknown> {
  const e: Record<string, unknown> = { type: b.kind === 'text' ? 'text' : 'obj', bbox: bbox1000(b) }
  if (b.kind === 'text') e.text = b.text ?? ''
  e.desc = b.desc.trim() || (b.kind === 'text' ? 'Clear, legible lettering.' : '')
  if (b.palette?.length) e.color_palette = b.palette.slice(0, 5)
  return e
}

/** Is it already an Ideogram 4 caption? */
export function parseIdeogramCaption(prompt: string): Record<string, unknown> | undefined {
  const t = prompt.trim()
  if (!t.startsWith('{')) return undefined
  try {
    const j = JSON.parse(t) as Record<string, unknown>
    return j && typeof j === 'object' && (j.compositional_deconstruction || j.high_level_description) ? j : undefined
  } catch {
    return undefined
  }
}

/**
 * The JSON caption Ideogram 4 reads (it only works from these). A plain prompt becomes the high-level description and
 * the background, the style block comes from `style`, the boxes become the elements (with no boxes, one element: the
 * prompt). A prompt that already is a caption keeps everything, with the boxes added to its elements.
 */
export function ideogramCaption(prompt: string, boxes: LayoutBox[], style: IdeogramStyle = {}, background?: string): string {
  const elements = usableBoxes(boxes).map(ideogramElement)
  const given = parseIdeogramCaption(prompt)
  if (given) {
    const cd = (given.compositional_deconstruction ?? {}) as Record<string, unknown>
    const own = Array.isArray(cd.elements) ? cd.elements : []
    const merged = { ...given, compositional_deconstruction: { background: cd.background ?? background ?? '', elements: [...own, ...elements] } }
    return JSON.stringify(merged)
  }
  const text = prompt.trim()
  const caption: Record<string, unknown> = { high_level_description: text }
  const medium = style.medium?.trim()
  if (medium) {
    const photo = medium === 'photograph'
    const s: Record<string, unknown> = { aesthetics: style.aesthetics?.trim() || 'balanced, polished', lighting: style.lighting?.trim() || 'natural, even light' }
    if (photo) {
      s.photo = style.look?.trim() || 'sharp focus, natural perspective'
      s.medium = 'photograph'
    } else {
      s.medium = medium
      s.art_style = style.look?.trim() || medium.replace(/_/g, ' ')
    }
    const pal = hexes(style.palette).slice(0, 16)
    if (pal.length) s.color_palette = pal
    caption.style_description = s
  }
  caption.compositional_deconstruction = { background: background?.trim() || text, elements: elements.length ? elements : [{ type: 'obj', desc: text }] }
  return JSON.stringify(caption)
}

// ─── An image editor ─────────────────────────────────────────────────────────

/**
 * The words an editor gets with the boxes drawn on the picture: what to do in each (by number, colour and place), and
 * to change nothing else. `picture` = how this model names the picture being edited ("<image1>"); `prompt` = the
 * user's own words for the whole edit (may be empty).
 */
export function editInstruction(prompt: string, boxes: LayoutBox[], picture = 'the first picture'): string {
  const list = usableBoxes(boxes).slice(0, MAX_EDIT_BOXES)
  if (!list.length) return prompt
  const lines = list.map((b, i) => {
    const what = b.kind === 'text' ? `write ${JSON.stringify(b.text ?? '')}${b.desc.trim() ? ` — ${b.desc.trim()}` : ''}` : b.desc.trim()
    const pal = b.palette?.length ? ` (colours ${b.palette.join(', ')})` : ''
    return `In the ${BOX_COLOR_NAMES[i % BOX_COLOR_NAMES.length]} box (${boxWhere(b)}): ${what}${pal}.`
  })
  const head = `${picture} has ${list.length === 1 ? 'a coloured box' : `${list.length} coloured boxes`} outlined on it. Change only what is inside ${list.length === 1 ? 'the box' : 'the boxes'}, as said below, so it fits the rest of the picture naturally; keep everything outside exactly as it is, and leave no box outlines in the result.`
  return [head, ...lines, prompt.trim() ? `Overall: ${prompt.trim()}` : ''].filter(Boolean).join('\n')
}
