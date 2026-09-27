// Speech and thought bubbles for anime / comic story styles. The words must be exactly the story's,
// so Stitch letters them itself instead of trusting the image model: manga-style oval speech bubbles
// with a tail toward the speaker, cloud bubbles with a trail of dots for thoughts, laid out along the
// top of the frame near each speaker (away from faces), shown over the still / clip in the story and
// burned into copies for Studio. Geometry is plain SVG path data so the story view (SVG) and the
// export (canvas → PNG, `Path2D`) draw the very same shapes.
import type { Adventure, Asset, ShotLine } from '@shared/types'

export const BUBBLE_FONT = '"Comic Neue", "Comic Sans MS", "Chalkboard SE", "Segoe UI", system-ui, sans-serif'
const WEIGHT = 700

/** Anime / comic looks: model files, recipes, LoRAs, trigger words and story tags that say so. */
export const COMIC_STYLE = /anime|manga|manhwa|manhua|manwha|webtoon|comic|cartoon|toon|cel[- ]?shad|chibi|waifu|illustrious|noob|pony|anima(?![tl])|ghibli|2d style/i

/** Show bubbles on this still / clip? Off, always, or (auto) when it was rendered in an anime / comic style. */
export function bubblesOn(adv: Pick<Adventure, 'settings'>, asset: Pick<Asset, 'params'> | undefined): boolean {
  const mode = adv.settings.bubbles ?? 'auto'
  if (mode === 'off' || !asset) return false
  const lines = storyLines(asset)
  if (!lines.length) return false
  return mode === 'always' || asset.params?.storyBubbles === true
}

/** The shot's lines saved with a still / clip. */
export function storyLines(asset: Pick<Asset, 'params'> | undefined): ShotLine[] {
  const v = asset?.params?.storyLines
  return Array.isArray(v) ? (v as ShotLine[]).filter((l) => l && typeof l.text === 'string' && l.text.trim()) : []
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
}

let measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined
function measure(text: string, size: number): number {
  if (measureCtx === undefined) {
    try {
      measureCtx = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8).getContext('2d') : document.createElement('canvas').getContext('2d')
    } catch {
      measureCtx = null
    }
  }
  if (!measureCtx) return text.length * size * 0.55
  measureCtx.font = `${WEIGHT} ${size}px ${BUBBLE_FONT}`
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

/**
 * Lay the lines out as bubbles on a W×H frame: in reading order along the top (headroom), each as
 * close above its speaker as fits; an off-screen speaker (the player's POV) speaks from the bottom
 * edge. With `together` off each line is placed as if alone (clip bubbles take turns).
 */
export function layoutBubbles(lines: ShotLine[], W: number, H: number, together = true): BubbleShape[] {
  const short = Math.min(W, H)
  // Lettering sized to the frame: readable in a half-width story tile, not shouting in a full one.
  const size = Math.max(12, Math.round(short * (W >= H ? 0.052 : 0.045)))
  const lineHeight = Math.round(size * 1.18)
  const stroke = Math.max(1.5, short * 0.0042)
  const maxText = W * (W >= H ? 0.3 : 0.56)
  const margin = short * 0.025
  const placed: Box[] = []
  const out: BubbleShape[] = []
  for (const line of lines) {
    const rows = wrap(line.text, size, maxText)
    const tw = Math.max(...rows.map((r) => measure(r, size)), size * 2)
    const th = rows.length * lineHeight
    const thought = line.kind === 'thought'
    // An ellipse around the text box, a little roomier for clouds.
    const rx = (tw / 2) * (thought ? 1.32 : 1.24) + size * 0.5
    const ry = (th / 2) * (thought ? 1.5 : 1.42) + size * 0.4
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
    const tx = off ? cx : targetX
    const ty = off ? H + size : H * 0.42
    const outline = thought ? cloudPaths(cx, cy, rx, ry) : [ellipsePath(cx, cy, rx, ry), tailPath(cx, cy, rx, ry, tx, ty, H * (off ? 0.1 : 0.14))]
    const dots: BubbleShape['dots'] = []
    if (thought) {
      const ang = Math.atan2(ty - cy, tx - cx)
      const sx = cx + Math.cos(ang) * rx * 1.02
      const sy = cy + Math.sin(ang) * ry * 1.08
      const step = Math.min(H * 0.045, Math.max(size * 0.9, Math.hypot(tx - sx, ty - sy) / 5))
      for (let i = 0; i < 3; i++) dots.push({ cx: sx + Math.cos(ang) * step * (i + 0.6), cy: sy + Math.sin(ang) * step * (i + 0.6), r: size * (0.34 - i * 0.09) })
    }
    out.push({ line, cx, cy, rx, ry, outline, dots, stroke, text: { lines: rows, x: cx, y: cy - th / 2 + lineHeight * 0.8, size, lineHeight } })
  }
  return out
}

// ─── Drawing (canvas) ────────────────────────────────────────────────────────

/** Draw bubbles onto a canvas the size of the frame. */
export function drawBubbles(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, shapes: BubbleShape[]): void {
  for (const s of shapes) {
    const paths = s.outline.map((d) => new Path2D(d))
    ctx.save()
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#111'
    ctx.fillStyle = '#fff'
    ctx.lineWidth = s.stroke * 2
    for (const p of paths) ctx.stroke(p)
    for (const p of paths) ctx.fill(p)
    ctx.lineWidth = s.stroke
    for (const d of s.dots) {
      ctx.beginPath()
      ctx.ellipse(d.cx, d.cy, d.r, d.r * 0.85, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
    }
    ctx.fillStyle = '#111'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.font = `${s.line.kind === 'thought' ? 'italic ' : ''}${WEIGHT} ${s.text.size}px ${BUBBLE_FONT}`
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
  const lines = storyLines(asset)
  if (!lines.length) return []
  if (asset.kind !== 'video') return [{ png: await png(W, H, layoutBubbles(lines, W, H)) }]
  const out: { png: Uint8Array; start?: number; end?: number }[] = []
  for (const w of bubbleWindows(lines, asset.duration)) out.push({ png: await png(W, H, layoutBubbles([w.line], W, H, false)), start: w.start, end: w.end })
  return out
}
