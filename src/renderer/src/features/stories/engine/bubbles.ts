// Speech and thought bubbles for anime / comic story styles. The words must be exactly the story's,
// so Stitch letters them itself instead of trusting the image model: manga-style oval speech bubbles
// with a tail toward the speaker, cloud bubbles with a trail of dots for thoughts, laid out along the
// picture where it is emptiest near each speaker — off faces, figures and the things that matter, read from the
// picture itself (`bubble-map.ts`) — shown over the still / clip in the story and burned into copies for Studio. Geometry is plain SVG path data so the story view (SVG) and the
// export (canvas → PNG, `Path2D`) draw the very same shapes.
import type { Adventure, Asset, ShotLine } from '@shared/types'
import { coverage, faceAt, type Box01, type BubbleMap } from './bubble-map'
import { frameMap, stillMap } from './bubble-maps'

export const BUBBLE_FONT = '"Comic Neue", "Comic Sans MS", "Chalkboard SE", "Segoe UI", system-ui, sans-serif'
const WEIGHT = 700
/** Sound effects are Japanese: the heaviest Japanese face the system has. */
export const SFX_FONT = '"Yu Gothic", "YuGothic", "Meiryo", "Hiragino Sans", "Noto Sans JP", "Noto Sans CJK JP", sans-serif'

/** Anime / comic looks: model files, recipes, LoRAs, trigger words and story tags that say so. */
export const COMIC_STYLE = /anime|manga|manhwa|manhua|manwha|webtoon|comic|cartoon|toon|cel[- ]?shad|chibi|waifu|illustrious|noob|pony|anima(?![tl])|ghibli|2d style/i

/** Show bubbles on this still / clip? Off, always, or (auto) when it was rendered in an anime / comic style. */
export function bubblesOn(adv: Pick<Adventure, 'settings'>, asset: Pick<Asset, 'params'> | undefined): boolean {
  const mode = adv.settings.bubbles ?? 'auto'
  if (!asset) return false
  const lines = storyLines(asset)
  if (!lines.length) return false
  // A manga / manhwa / comic page is always lettered (its balloons are part of the page).
  if (asset.params?.storyPageMode === true) return true
  if (mode === 'off') return false
  return mode === 'always' || asset.params?.storyBubbles === true
}

/** The shot's lines saved with a still / clip. */
export function storyLines(asset: Pick<Asset, 'params'> | undefined): ShotLine[] {
  const v = asset?.params?.storyLines
  return Array.isArray(v) ? (v as ShotLine[]).filter((l) => l && typeof l.text === 'string' && l.text.trim()) : []
}

/**
 * The lines Stitch letters itself: all of them, except those the model lettered in the picture and the text reader
 * found right (`ShotLine.lettered 'native'`). Lines the model was asked to letter but got wrong — or not checked yet —
 * keep their box: Stitch's bubble goes exactly over that spot.
 */
export function overlayLines(asset: Pick<Asset, 'params'> | undefined): ShotLine[] {
  return storyLines(asset).filter((l) => l.lettered !== 'native')
}

/** Where the model's own bubbles are (lines it lettered right): Stitch's bubbles keep off them. */
export function nativeBoxes(asset: Pick<Asset, 'params'> | undefined): Box01[] {
  return storyLines(asset).flatMap((l) => (l.lettered === 'native' && l.box ? [l.box] : []))
}

/** Where everyone in the shot stands across the frame (0..1), saved with a still / clip. */
export function storyPeopleAt(asset: Pick<Asset, 'params'> | undefined): number[] {
  const v = asset?.params?.storyPeople
  return Array.isArray(v) ? (v as unknown[]).filter((x): x is number => typeof x === 'number' && x >= 0 && x <= 1) : []
}

/** When each line's bubble shows in a clip: from its start until the next line starts (at most 0.8 s after it ends). */
export function bubbleWindows(lines: ShotLine[], duration?: number): { line: ShotLine; start: number; end: number }[] {
  const timed = lines.filter((l) => typeof l.start === 'number' && typeof l.end === 'number')
  return timed.map((l, i) => {
    const next = timed[i + 1]?.start
    const end = Math.min(l.end! + 0.8, next !== undefined ? next - 0.08 : Infinity, duration ?? Infinity)
    return { line: l, start: Math.max(0, l.start! - 0.08), end: Math.max(l.start! + 0.6, end) }
  })
}

// ─── Layout ──────────────────────────────────────────────────────────────────

export interface BubbleShape {
  line: ShotLine
  /** Ellipse centre and radii, px. */
  cx: number
  cy: number
  rx: number
  ry: number
  /** Outline pieces (drawn with a double-width stroke, then filled: their union reads as one bubble). */
  outline: string[]
  /** Thought trail. */
  dots: { cx: number; cy: number; r: number }[]
  text: { lines: string[]; x: number; y: number; size: number; lineHeight: number }
  stroke: number
  /** A whisper's dashed outline. */
  dash?: boolean
  /** A sound effect: no balloon, big outlined letters turned this many degrees. */
  sfx?: number
  /** A flashback caption: white lettering on black. */
  dark?: boolean
}

let measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined
function measure(text: string, size: number, font = BUBBLE_FONT, weight = WEIGHT): number {
  if (measureCtx === undefined) {
    try {
      measureCtx = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8).getContext('2d') : document.createElement('canvas').getContext('2d')
    } catch {
      measureCtx = null
    }
  }
  if (!measureCtx) return text.length * size * 0.55
  measureCtx.font = `${weight} ${size}px ${font}`
  return measureCtx.measureText(text).width
}

function wrap(text: string, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const out: string[] = []
  let cur = ''
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w
    if (cur && measure(next, size) > maxWidth) {
      out.push(cur)
      cur = w
    } else cur = next
  }
  if (cur) out.push(cur)
  return out
}

const f = (v: number): string => (Math.round(v * 10) / 10).toString()

function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  return `M${f(cx - rx)} ${f(cy)}A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)}A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)}Z`
}

/** A curved wedge from the ellipse toward (tx, ty). */
function tailPath(cx: number, cy: number, rx: number, ry: number, tx: number, ty: number, maxLen: number): string {
  const ang = Math.atan2(ty - cy, tx - cx)
  // Point on the ellipse edge in the target's direction, and the wedge's base on either side of it.
  const edge = (a: number): [number, number] => [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]
  const spread = 0.2
  const [ax, ay] = edge(ang - spread)
  const [bx, by] = edge(ang + spread)
  const [ex, ey] = edge(ang)
  const dist = Math.hypot(tx - ex, ty - ey)
  const len = Math.max(ry * 0.45, Math.min(maxLen, dist * 0.7))
  const px = ex + Math.cos(ang) * len
  const py = ey + Math.sin(ang) * len
  // Pull the wedge back inside the ellipse so the fill covers the seam.
  const inset = (x: number, y: number): [number, number] => [x + (cx - x) * 0.25, y + (cy - y) * 0.25]
  const [ix, iy] = inset(ax, ay)
  const [jx, jy] = inset(bx, by)
  const bend = 0.18 * len
  const nx = -Math.sin(ang) * bend
  const ny = Math.cos(ang) * bend
  return `M${f(ix)} ${f(iy)}Q${f((ax + px) / 2 + nx)} ${f((ay + py) / 2 + ny)} ${f(px)} ${f(py)}Q${f((bx + px) / 2 + nx * 0.4)} ${f((by + py) / 2 + ny * 0.4)} ${f(jx)} ${f(jy)}Z`
}

/** A narration caption: a plain box. */
function rectPath(x: number, y: number, w: number, h: number): string {
  return `M${f(x)} ${f(y)}H${f(x + w)}V${f(y + h)}H${f(x)}Z`
}

/** A shout: a spiky burst around an ellipse. */
function burstPath(cx: number, cy: number, rx: number, ry: number): string {
  const n = Math.max(14, Math.round((rx + ry) / 9))
  let d = ''
  for (let i = 0; i < n * 2; i++) {
    const a = (i / (n * 2)) * Math.PI * 2
    const k = i % 2 ? 0.8 : 1.06 + 0.06 * Math.sin(i * 1.7)
    d += `${i ? 'L' : 'M'}${f(cx + rx * k * Math.cos(a))} ${f(cy + ry * k * Math.sin(a))}`
  }
  return `${d}Z`
}

/** Scalloped cloud around an ellipse: the ellipse plus circles along its edge. */
function cloudPaths(cx: number, cy: number, rx: number, ry: number): string[] {
  const n = Math.max(9, Math.round((rx + ry) / 14))
  const out = [ellipsePath(cx, cy, rx * 0.92, ry * 0.9)]
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2
    const r = Math.min(rx, ry) * (i % 2 ? 0.34 : 0.42)
    const x = cx + rx * 0.9 * Math.cos(a)
    const y = cy + ry * 0.86 * Math.sin(a)
    out.push(ellipsePath(x, y, r * 1.15, r))
  }
  return out
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

const overlaps = (a: Box, b: Box, pad: number): boolean => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad

interface Sized {
  rows: string[]
  size: number
  lineHeight: number
  th: number
  rx: number
  ry: number
  stroke: number
}

/** A line's lettering and the ellipse around it, sized to the frame (`scale` < 1 = smaller lettering for a crowded picture). */
function sizeLine(line: ShotLine, W: number, H: number, scale = 1, maxWidth?: number, base = 1): Sized {
  const short = Math.min(W, H)
  // Lettering sized to the frame: readable in a half-width story tile, not shouting in a full one (`base` < 1: a page,
  // whose lettering is a page's, not a single picture's).
  const size = Math.max(11, Math.round(short * (W >= H ? 0.052 : 0.045) * scale * base))
  const lineHeight = Math.round(size * 1.18)
  // A line lifted out of its sentence ("Papers," the guard growls) drops the comma that tied it to the telling.
  const rows = wrap(line.text.replace(/[,;]\s*$/, ''), size, maxWidth ?? W * (W >= H ? 0.3 : 0.56))
  const tw = Math.max(...rows.map((r) => measure(r, size)), size * 2)
  const th = rows.length * lineHeight
  const thought = line.kind === 'thought'
  const stroke = Math.max(1.2, short * 0.0042 * (base < 1 ? 0.7 : 1))
  // A caption box hugs its words; a shout's burst needs more room than an oval.
  if (line.kind === 'narration') return { rows, size, lineHeight, th, rx: tw / 2 + size * 0.6, ry: th / 2 + size * 0.45, stroke }
  const loud = line.tone === 'shout' ? 1.12 : 1
  // An ellipse around the text box, a little roomier for clouds.
  return { rows, size, lineHeight, th, rx: ((tw / 2) * (thought ? 1.32 : 1.24) + size * 0.5) * loud, ry: ((th / 2) * (thought ? 1.5 : 1.42) + size * 0.4) * loud, stroke }
}

/** The finished bubble at (cx, cy) with its tail (or thought trail) toward (tx, ty). */
function shapeOf(line: ShotLine, z: Sized, cx: number, cy: number, tx: number, ty: number, maxTail: number, H: number): BubbleShape {
  const thought = line.kind === 'thought'
  const { rx, ry, size } = z
  const outline =
    line.kind === 'narration'
      ? [rectPath(cx - rx, cy - ry, rx * 2, ry * 2)]
      : thought
        ? cloudPaths(cx, cy, rx, ry)
        : line.tone === 'shout'
          ? [burstPath(cx, cy, rx, ry), tailPath(cx, cy, rx * 0.8, ry * 0.8, tx, ty, maxTail)]
          : [ellipsePath(cx, cy, rx, ry), tailPath(cx, cy, rx, ry, tx, ty, maxTail)]
  const dots: BubbleShape['dots'] = []
  if (thought) {
    const ang = Math.atan2(ty - cy, tx - cx)
    const sx = cx + Math.cos(ang) * rx * 1.02
    const sy = cy + Math.sin(ang) * ry * 1.08
    const step = Math.min(H * 0.045, Math.max(size * 0.9, Math.hypot(tx - sx, ty - sy) / 5))
    for (let i = 0; i < 3; i++) dots.push({ cx: sx + Math.cos(ang) * step * (i + 0.6), cy: sy + Math.sin(ang) * step * (i + 0.6), r: size * (0.34 - i * 0.09) })
  }
  return { line, cx, cy, rx, ry, outline, dots, stroke: z.stroke, ...(line.tone === 'whisper' ? { dash: true } : {}), ...(line.kind === 'narration' && line.tone === 'memory' ? { dark: true } : {}), text: { lines: z.rows, x: cx, y: cy - z.th / 2 + z.lineHeight * 0.8, size, lineHeight: z.lineHeight } }
}

/**
 * Lay the lines out as bubbles on a W×H frame. With the picture's map (`bubble-map.ts`) each bubble goes where
 * the picture is emptiest near its speaker — never on a face, off the figures and the things they hold when
 * there's room, clear of the other bubbles and their tails, lettering a size smaller in a crowded frame — with
 * its tail to the speaker's face. `people` are
 * the places across the frame (0..1) of everyone in the shot: where no face was found, the head is assumed to be
 * there and kept clear too. Without a map: in reading order along the top (headroom), each as close above its
 * speaker as fits. An off-screen speaker (the player's POV) speaks from the bottom edge. With `together` off
 * each line is placed as if alone (clip bubbles take turns).
 */
export function layoutBubbles(all: ShotLine[], W: number, H: number, together = true, map?: BubbleMap | null, people: number[] = [], avoid: Box01[] = [], base = 1): BubbleShape[] {
  // Sound effects (pages only, always boxed): lettered as art in their box.
  const sfx = all.filter((l) => l.kind === 'sfx' && l.box).map((l, i) => sfxShape(l, W, H, i))
  const lines = all.filter((l) => l.kind !== 'sfx')
  if (!lines.length) return sfx
  return [...sfx, ...layoutTalk(lines, W, H, together, map, people, avoid, base)]
}

/** A sound effect in its box: the biggest heavy letters that fit, turned a little (alternating), no balloon. */
function sfxShape(line: ShotLine, W: number, H: number, i: number): BubbleShape {
  const b = line.box!
  const w = b.w * W
  const h = b.h * H
  const text = line.text
  let size = Math.max(14, h * 0.82)
  while (size > 14 && measure(text, size, SFX_FONT, 900) > w * 0.94) size *= 0.92
  const cx = (b.x + b.w / 2) * W
  const cy = (b.y + b.h / 2) * H
  return { line, cx, cy, rx: w / 2, ry: h / 2, outline: [], dots: [], stroke: Math.max(2, size * 0.09), sfx: i % 2 ? 7 : -8, text: { lines: [text], x: cx, y: cy + size * 0.34, size, lineHeight: size } }
}

function layoutTalk(lines: ShotLine[], W: number, H: number, together: boolean, map: BubbleMap | null | undefined, people: number[], avoid: Box01[], base: number): BubbleShape[] {
  // A line the model lettered wrong in its own balloon: just its words, over theirs (the balloon stays the model's).
  const patched = lines.filter((l) => l.patch)
  // Lines with a box (the model's own bubble, checked wrong or not yet): Stitch's bubble over that very spot. A page
  // balloon Stitch letters (its box drawn by the storyboard, which couldn't see the picture) moves off a face it landed on.
  const boxed = lines.filter((l) => l.box && !l.patch).map((l) => (l.panel && !l.lettered ? offFaces(l, map, [...avoid, ...patched.map((x) => x.patch!)]) : l))
  const free = lines.filter((l) => !l.box && !l.patch)
  const over = [...patched.map((l) => patchOver(l, W, H, base)), ...boxed.map((l) => overBox(l, W, H, base))]
  if (!free.length) return over
  // The rest keep off those and off the bubbles the model lettered right (`avoid`).
  return [...over, ...(map ? layoutOnMap(free, W, H, together, map, people, [...avoid, ...boxed.map((l) => l.box!), ...patched.map((l) => l.patch!)], base) : layoutAlongTop(free, W, H, together, base))]
}

/** A page balloon's box where it is, unless a face is under it: then the nearest clear spot in its panel. */
function offFaces(line: ShotLine, map: BubbleMap | null | undefined, taken: Box01[]): ShotLine {
  const b = line.box
  const p = line.panel
  if (!map || !b || !p || line.kind === 'sfx') return line
  const at = (r: Box01): { mean: number; face: number } => coverage(map, r.x, r.y, r.w, r.h)
  if (at(b).face < 0.04) return line
  const clash = (r: Box01): boolean => taken.some((t) => r.x < t.x + t.w && t.x < r.x + r.w && r.y < t.y + t.h && t.y < r.y + r.h)
  let best: Box01 = b
  let cost = Infinity
  const w = Math.min(b.w, p.w)
  const h = Math.min(b.h, p.h)
  for (let ry = 0; ry <= 1.0001; ry += 0.1) {
    for (let rx = 0; rx <= 1.0001; rx += 0.1) {
      const c = { x: p.x + rx * (p.w - w), y: p.y + ry * (p.h - h), w, h }
      if (clash(c)) continue
      const cv = at(c)
      const k = cv.face * 6 + cv.mean * 0.8 + Math.hypot(c.x - b.x, c.y - b.y) * 1.5
      if (k < cost) [cost, best] = [k, c]
    }
  }
  return { ...line, box: best }
}

/** How big a story picture's lettering is: a page's balloons are a page's size, not a single picture's. */
export function letteringBase(asset: Pick<Asset, 'params'> | undefined): number {
  return asset?.params?.storyPage ? 0.62 : 1
}

/**
 * The right words over the wrong ones inside the model's own balloon: a soft white patch just over its lettering (no
 * outline — the balloon's own stays), the words fitted to it.
 */
function patchOver(line: ShotLine, W: number, H: number, base: number): BubbleShape {
  const b = line.patch!
  const w = b.w * W * 1.18
  const h = b.h * H * 1.3
  let z = sizeLine(line, W, H, 1, w * 0.96, base)
  for (const s of [0.9, 0.8, 0.7, 0.62]) if (z.th > h * 1.05 || Math.max(...z.rows.map((r) => measure(r, z.size))) > w) z = sizeLine(line, W, H, s, w * 0.96, base)
  const cx = (b.x + b.w / 2) * W
  const cy = (b.y + b.h / 2) * H
  const rx = Math.max(w / 2, Math.max(...z.rows.map((r) => measure(r, z.size))) / 2 + z.size * 0.3)
  const ry = Math.max(h / 2, z.th / 2 + z.size * 0.2)
  return { line, cx, cy, rx, ry, outline: [ellipsePath(cx, cy, rx, ry)], dots: [], stroke: 0, text: { lines: z.rows, x: cx, y: cy - z.th / 2 + z.lineHeight * 0.8, size: z.size, lineHeight: z.lineHeight } }
}

/** A bubble covering a line's box (its own bubble drawn there by the model), its lettering fitted, its tail to the speaker. */
function overBox(line: ShotLine, W: number, H: number, base = 1): BubbleShape {
  const b = line.box!
  // wrapped to the box (a page's panel boxes are narrow), letters smaller until they sit inside its oval, never below two-thirds
  const wide = b.w * W * (line.kind === 'narration' ? 0.9 : 0.78)
  let z = sizeLine(line, W, H, 1, wide, base)
  for (const s of [0.88, 0.78, 0.68]) if (z.rx > b.w * W * 0.62 || z.ry > b.h * H * 0.62) z = sizeLine(line, W, H, s, wide, base)
  const sized = { ...z, rx: Math.max(z.rx, (b.w * W) / 2 * (line.kind === 'narration' ? 1 : 1.08)), ry: Math.max(z.ry, (b.h * H) / 2 * (line.kind === 'narration' ? 1 : 1.12)) }
  // kept on the page, a shout's spikes and all
  const reach = line.tone === 'shout' ? 1.14 : 1.02
  const pad = Math.min(W, H) * 0.012
  const cx = Math.min(W - pad - sized.rx * reach, Math.max(pad + sized.rx * reach, (b.x + b.w / 2) * W))
  const cy = Math.min(H - pad - sized.ry * reach, Math.max(pad + sized.ry * reach, (b.y + b.h / 2) * H))
  const tx = line.x !== undefined ? line.x * W : cx
  const ty = line.x !== undefined ? Math.min(H * 0.95, cy + sized.ry * 2.2) : H
  return shapeOf(line, sized, cx, cy, tx, ty, Math.min(W, H) * 0.12, H)
}

const SCALES = [1, 0.88, 0.78]

interface Head {
  x: number
  y: number
  /** A head nobody found: the part of the frame it is assumed to be in. */
  guess?: Box
}

function layoutOnMap(lines: ShotLine[], W: number, H: number, together: boolean, map: BubbleMap, people: number[], avoid: Box01[] = [], base = 1): BubbleShape[] {
  const short = Math.min(W, H)
  const diag = Math.hypot(W, H)
  const margin = short * 0.025
  const step = short * 0.03
  const placed: { box: Box; cx: number; cy: number; ry: number; tail: [number, number][] }[] = avoid.map((b) => ({ box: { x: b.x * W, y: b.y * H, w: b.w * W, h: b.h * H }, cx: (b.x + b.w / 2) * W, cy: (b.y + b.h / 2) * H, ry: (b.h * H) / 2, tail: [] }))
  const out: BubbleShape[] = []
  // One head per place across the frame (a speaker's second line points at the same face): the face found
  // there, else where a head usually is in a shot framed with headroom.
  const heads = new Map<number, Head>()
  const taken: Box01[] = []
  const places = [...new Set([...lines.map((l) => l.x).filter((v): v is number => v !== undefined), ...people])].sort((a, b) => a - b)
  for (const x of places) {
    const face = faceAt(map, x, taken)
    if (face) {
      taken.push(face)
      heads.set(x, { x: (face.x + face.w / 2) * W, y: (face.y + face.h / 2) * H })
    } else heads.set(x, { x: x * W, y: H * 0.38, guess: { x: (x - 0.1) * W, y: H * 0.2, w: 0.2 * W, h: H * 0.36 } })
  }
  const guesses = [...heads.values()].flatMap((h) => (h.guess ? [h.guess] : []))
  for (const line of lines) {
    const off = line.x === undefined
    const thought = line.kind === 'thought'
    const head = off ? undefined : heads.get(line.x!)
    // An off-screen voice comes from below the frame.
    const hx = head?.x ?? W / 2
    const hy = head?.y ?? H * 1.04
    const rivals = [...heads.values()].filter((h) => h !== head)
    const others = together ? placed : placed.slice(0, avoid.length)
    // The best spot per lettering size: one that touches no other bubble (or its tail), and the best of all.
    let clear: Spot | undefined
    let any: Spot | undefined
    for (const scale of SCALES) {
      const z = sizeLine(line, W, H, scale, undefined, base)
      const { rx, ry } = z
      const pad = z.size * 0.3
      let free: Spot | undefined
      let best: Spot | undefined
      for (let cy = margin + ry; cy <= H - margin - ry + 0.5; cy += step) {
        for (let cx = margin + rx; cx <= W - margin - rx + 0.5; cx += step) {
          const box: Box = { x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 }
          const tail = tailPoints(cx, cy, rx, ry, off ? cx : hx, off ? H + z.size : hy, H * (off ? 0.1 : 0.14), thought, z.size, H)
          // Bubbles keep off each other, tails and thought trails included.
          const hits = others.filter((o) => overlaps(box, o.box, pad) || o.tail.some((t) => inside(t, box, pad)) || tail.some((t) => inside(t, o.box, pad * 0.5))).length
          // What the ellipse really covers (its corners are empty).
          const inner: Box = { x: cx - rx * 0.86, y: cy - ry * 0.86, w: rx * 1.72, h: ry * 1.72 }
          const c = coverage(map, inner.x / W, inner.y / H, inner.w / W, inner.h / H)
          const onGuess = guesses.reduce((m, g) => Math.max(m, shared(inner, g)), 0)
          // How far its edge is from the speaker's head: close by, a little above rather than below.
          const away = Math.max(0, Math.hypot((cx - hx) / rx, (cy - hy) / ry) - 1) * Math.min(rx, ry)
          let cost = 6 * c.face + 3 * onGuess + 2.2 * c.mean + (1.8 * away) / diag + (!off && cy > hy ? 0.12 : 0) + hits * 2.5
          // Nearer to someone else's head than to its speaker's reads as theirs.
          const own = Math.hypot(cx - hx, cy - hy)
          if (rivals.some((r) => Math.hypot(cx - r.x, cy - r.y) < own)) cost += 0.8
          // Reading order: a later line doesn't sit above an earlier one, nor left of it on the same row.
          for (const o of others) {
            if (cy + ry < o.cy - o.ry * 0.4) cost += 0.6
            else if (Math.abs(cy - o.cy) < ry + o.ry && cx < o.cx) cost += 0.55
          }
          const spot: Spot = { z, cx, cy, cost, tail, calm: c.face + onGuess < 0.02 && c.mean < 0.2 }
          if (!best || cost < best.cost) best = spot
          if (!hits && (!free || cost < free.cost)) free = spot
        }
      }
      // A frame too small for the grid (tiny previews): by the speaker, at the top (the bottom for an off-screen voice).
      if (!best) best = { z, cx: Math.min(W - margin - rx, Math.max(margin + rx, hx)), cy: off ? H - margin - ry : margin + ry, cost: 9, tail: [], calm: false }
      // Smaller lettering only when it clearly keeps more of the picture clear.
      if (free && (!clear || free.cost < clear.cost - 0.15)) clear = free
      if (!any || best.cost < any.cost - 0.15) any = best
      if (free?.calm) break
    }
    // Touching another bubble only when no lettering size leaves room for it anywhere.
    const { z, cx, cy, tail } = clear ?? any!
    placed.push({ box: { x: cx - z.rx, y: cy - z.ry, w: z.rx * 2, h: z.ry * 2 }, cx, cy, ry: z.ry, tail })
    // Tail toward the speaker's head, or the bottom edge when off screen.
    out.push(shapeOf(line, z, cx, cy, off ? cx : hx, off ? H + z.size : hy, H * (off ? 0.1 : 0.14), H))
  }
  return out
}

interface Spot {
  z: Sized
  cx: number
  cy: number
  cost: number
  tail: [number, number][]
  /** Nothing that matters is under it. */
  calm: boolean
}

/** Points along a bubble's tail (or thought trail) toward (tx, ty), as `tailPath` / the trail dots draw it. */
function tailPoints(cx: number, cy: number, rx: number, ry: number, tx: number, ty: number, maxLen: number, thought: boolean, size: number, H: number): [number, number][] {
  const ang = Math.atan2(ty - cy, tx - cx)
  const ex = cx + rx * Math.cos(ang)
  const ey = cy + ry * Math.sin(ang)
  const dist = Math.hypot(tx - ex, ty - ey)
  const len = thought ? Math.min(H * 0.045, Math.max(size * 0.9, dist / 5)) * 2.8 : Math.max(ry * 0.45, Math.min(maxLen, dist * 0.7))
  return [0.4, 0.7, 1].map((k) => [ex + Math.cos(ang) * len * k, ey + Math.sin(ang) * len * k])
}

const inside = (p: [number, number], b: Box, pad: number): boolean => p[0] > b.x - pad && p[0] < b.x + b.w + pad && p[1] > b.y - pad && p[1] < b.y + b.h + pad

/** The share of `a` that lies inside `b`. */
function shared(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? (w * h) / (a.w * a.h) : 0
}

function layoutAlongTop(lines: ShotLine[], W: number, H: number, together: boolean, base = 1): BubbleShape[] {
  const short = Math.min(W, H)
  const margin = short * 0.025
  const placed: Box[] = []
  const out: BubbleShape[] = []
  for (const line of lines) {
    const z = sizeLine(line, W, H, 1, undefined, base)
    const { rx, ry, size } = z
    const off = line.x === undefined
    const targetX = (line.x ?? 0.5) * W
    const box = (cx: number, cy: number): Box => ({ x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 })
    const clampX = (x: number): number => Math.min(W - margin - rx, Math.max(margin + rx, x))
    const others = together ? placed : []
    // Along the top row (bottom for an off-screen voice), as near the speaker as the bubbles already there
    // allow: beside them first — a second row down would sit on faces — and a row lower only when the row is full.
    const gap = size * 0.5
    const free = (x: number, y: number): boolean => !others.some((b) => overlaps(box(x, y), b, size * 0.3))
    let cx = clampX(targetX)
    let cy = off ? H - margin - ry - H * 0.08 : margin + ry
    for (let row = 0; row < 4 && !free(cx, cy); row++) {
      const xs = [targetX, ...others.flatMap((b) => [b.x + b.w + gap + rx, b.x - gap - rx])].map(clampX).sort((a, b) => Math.abs(a - targetX) - Math.abs(b - targetX))
      const x = xs.find((v) => free(v, cy))
      if (x !== undefined) {
        cx = x
        break
      }
      cy += off ? -(ry * 2 + gap) : ry * 2 + gap
      cx = clampX(targetX)
    }
    placed.push(box(cx, cy))
    // Tail toward the speaker's head (roughly 40% down the frame), or the bottom edge when off screen.
    out.push(shapeOf(line, z, cx, cy, off ? cx : targetX, off ? H + size : H * 0.42, H * (off ? 0.1 : 0.14), H))
  }
  return out
}

// ─── Drawing (canvas) ────────────────────────────────────────────────────────

/** Draw bubbles onto a canvas the size of the frame. */
export function drawBubbles(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, shapes: BubbleShape[]): void {
  for (const s of shapes) {
    if (s.sfx !== undefined) {
      // white letters in a heavy black outline, turned
      ctx.save()
      ctx.translate(s.cx, s.cy)
      ctx.rotate((s.sfx * Math.PI) / 180)
      ctx.translate(-s.cx, -s.cy)
      ctx.font = `900 ${s.text.size}px ${SFX_FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'alphabetic'
      ctx.lineJoin = 'round'
      ctx.lineWidth = s.stroke * 2
      ctx.strokeStyle = '#111'
      ctx.strokeText(s.text.lines[0], s.text.x, s.text.y)
      ctx.fillStyle = '#fff'
      ctx.fillText(s.text.lines[0], s.text.x, s.text.y)
      ctx.restore()
      continue
    }
    const paths = s.outline.map((d) => new Path2D(d))
    ctx.save()
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#111'
    ctx.fillStyle = s.dark ? '#151515' : '#fff'
    ctx.lineWidth = s.stroke * 2
    if (s.dash) ctx.setLineDash([s.stroke * 3, s.stroke * 2.5])
    if (s.stroke > 0) for (const p of paths) ctx.stroke(p)
    ctx.setLineDash([])
    for (const p of paths) ctx.fill(p)
    ctx.lineWidth = s.stroke
    for (const d of s.dots) {
      ctx.beginPath()
      ctx.ellipse(d.cx, d.cy, d.r, d.r * 0.85, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
    }
    ctx.fillStyle = s.dark ? '#f2f2f2' : '#111'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.font = `${s.line.kind === 'thought' || s.dark ? 'italic ' : ''}${WEIGHT} ${s.text.size}px ${BUBBLE_FONT}`
    s.text.lines.forEach((row, i) => ctx.fillText(row, s.text.x, s.text.y + i * s.text.lineHeight))
    ctx.restore()
  }
}

async function png(W: number, H: number, shapes: BubbleShape[]): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(W, H)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas unavailable')
  drawBubbles(ctx, shapes)
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  return new Uint8Array(await blob.arrayBuffer())
}

/**
 * Full-frame transparent PNG layers for burning bubbles into a copy of the media: one layer for a
 * still (every line), one per line for a clip (shown while it's heard).
 */
export async function bubbleLayers(asset: Asset): Promise<{ png: Uint8Array; start?: number; end?: number }[]> {
  const W = asset.width ?? 1280
  const H = asset.height ?? 720
  // what the model lettered right is in the picture already
  const lines = overlayLines(asset)
  const avoid = nativeBoxes(asset)
  if (!lines.length) return []
  const people = storyPeopleAt(asset)
  if (asset.kind !== 'video') return [{ png: await png(W, H, layoutBubbles(lines, W, H, true, await stillMap(asset), people, avoid, letteringBase(asset))) }]
  const out: { png: Uint8Array; start?: number; end?: number }[] = []
  for (const w of bubbleWindows(lines, asset.duration)) out.push({ png: await png(W, H, layoutBubbles([w.line], W, H, false, await frameMap(asset.id, windowFrame(w)), people)), start: w.start, end: w.end })
  return out
}

/** The moment of a clip a line's bubble is laid out on: the middle of the time it shows. */
export function windowFrame(w: { start: number; end: number }): number {
  return (w.start + w.end) / 2
}
