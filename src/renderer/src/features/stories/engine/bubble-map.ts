// What matters in a picture, so lettering stays off it. For a still (or a clip's frame) this finds the faces —
// small LBP cascades run in plain TypeScript (`face-cascade.ts`: drawn faces and photographed ones), plus
// Chromium's own face detector where the system has one — and a coarse importance map of everything else: what
// stands apart from the colours along the frame's top and sides (figures, the things they hold) and fine detail,
// with calm background (sky, walls, shadow) near zero. `bubbles.ts` lays speech bubbles where the map is emptiest
// near their speaker and never on a face. No model to download; the same on the phone. This file is the pure
// part (pixels in, map out); `bubble-read.ts` reads a picture from its URL, in a worker (`bubble-maps.ts`).
import { detectFaces, equalize, type Cascade } from './face-cascade'

export interface Box01 {
  x: number
  y: number
  w: number
  h: number
}

export interface BubbleMap {
  cols: number
  rows: number
  /** Importance per cell 0..1, row by row (faces = 1). */
  cells: Float32Array
  /** Faces found, as fractions of the frame. */
  faces: Box01[]
}

export const MAP_COLS = 64

export function mapRows(width: number, height: number, cols = MAP_COLS): number {
  return Math.max(12, Math.min(160, Math.round((cols * height) / Math.max(1, width))))
}

// sRGB byte → linear light.
const LIN = new Float32Array(256)
for (let i = 0; i < 256; i++) {
  const c = i / 255
  LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function boxBlur(src: Float32Array, cols: number, rows: number, r: number): Float32Array {
  if (r <= 0) return src
  const tmp = new Float32Array(src.length)
  const out = new Float32Array(src.length)
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let s = 0
      let n = 0
      for (let k = -r; k <= r; k++) {
        const xx = x + k
        if (xx < 0 || xx >= cols) continue
        s += src[y * cols + xx]
        n++
      }
      tmp[y * cols + x] = s / n
    }
  }
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      let s = 0
      let n = 0
      for (let k = -r; k <= r; k++) {
        const yy = y + k
        if (yy < 0 || yy >= rows) continue
        s += tmp[yy * cols + x]
        n++
      }
      out[y * cols + x] = s / n
    }
  }
  return out
}

/** Scale so the 95th percentile is 1 (one bright lamp doesn't flatten everything else). */
function normalize(a: Float32Array): Float32Array {
  const sorted = Float32Array.from(a).sort()
  const p = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || sorted[sorted.length - 1] || 1
  const out = new Float32Array(a.length)
  if (p <= 1e-6) return out
  for (let i = 0; i < a.length; i++) out[i] = Math.min(1, a[i] / p)
  return out
}

/** Importance a face's cells get, how much the rest of the picture can reach at most, and what the body under a face gets at least. */
const FACE = 1
const REST_MAX = 0.7
const BODY = 0.55

/**
 * The importance map of a frame from its pixels, already scaled down to `cols`×`rows` (RGBA bytes), and the
 * faces found in it (fractions of the frame). Pure: the same picture gives the same map everywhere.
 */
export function mapFromPixels(rgba: Uint8ClampedArray | Uint8Array, cols: number, rows: number, faces: Box01[] = []): BubbleMap {
  const n = cols * rows
  const L = new Float32Array(n)
  const A = new Float32Array(n)
  const B = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const r = LIN[rgba[i * 4]]
    const g = LIN[rgba[i * 4 + 1]]
    const b = LIN[rgba[i * 4 + 2]]
    // OKLab
    const l_ = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    const m_ = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    const s_ = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    L[i] = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
    A[i] = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
    B[i] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
  }
  // Figures and things: apart from the colours along the top and sides of the frame (the background shows there;
  // the bottom edge is left out — people are cut off by it).
  const palette: { l: number; a: number; b: number; n: number }[] = []
  let border = 0
  const add = (i: number): void => {
    border++
    const hit = palette.find((p) => Math.hypot(p.l / p.n - L[i], (p.a / p.n - A[i]) * 2, (p.b / p.n - B[i]) * 2) < 0.09)
    if (hit) {
      hit.l += L[i]
      hit.a += A[i]
      hit.b += B[i]
      hit.n++
    } else palette.push({ l: L[i], a: A[i], b: B[i], n: 1 })
  }
  for (let x = 0; x < cols; x++) for (let y = 0; y < 2; y++) add(y * cols + x)
  for (let y = 2; y < rows; y++) for (const x of [0, 1, cols - 2, cols - 1]) add(y * cols + x)
  const ground = palette.filter((p) => p.n >= border * 0.07).map((p) => ({ l: p.l / p.n, a: p.a / p.n, b: p.b / p.n }))
  const bl = boxBlur(L, cols, rows, 1)
  const ba = boxBlur(A, cols, rows, 1)
  const bb = boxBlur(B, cols, rows, 1)
  const stand = new Float32Array(n)
  if (ground.length) {
    for (let i = 0; i < n; i++) {
      let d = 1
      for (const p of ground) d = Math.min(d, Math.hypot(p.l - bl[i], (p.a - ba[i]) * 2, (p.b - bb[i]) * 2))
      stand[i] = d
    }
  }
  // Detail: edges of the lightness.
  const edge = new Float32Array(n)
  for (let y = 1; y < rows - 1; y++) {
    for (let x = 1; x < cols - 1; x++) {
      const i = y * cols + x
      const gx = L[i - cols + 1] + 2 * L[i + 1] + L[i + cols + 1] - L[i - cols - 1] - 2 * L[i - 1] - L[i + cols - 1]
      const gy = L[i + cols - 1] + 2 * L[i + cols] + L[i + cols + 1] - L[i - cols - 1] - 2 * L[i - cols] - L[i - cols + 1]
      edge[i] = Math.hypot(gx, gy)
    }
  }
  const standN = normalize(stand)
  const edgeN = normalize(boxBlur(edge, cols, rows, 1))
  let cells: Float32Array = new Float32Array(n)
  for (let i = 0; i < n; i++) cells[i] = Math.min(REST_MAX, 0.6 * standN[i] + 0.2 * edgeN[i])
  cells = boxBlur(cells, cols, rows, Math.max(1, Math.round(cols / 48)))
  // Under a face is its owner: shoulders and chest count for more than scenery, whatever their colours
  // (a figure dressed like its background doesn't stand out on its own).
  for (const f of faces) {
    const x0 = Math.max(0, Math.floor((f.x - f.w * 0.7) * cols))
    const x1 = Math.min(cols - 1, Math.ceil((f.x + f.w * 1.7) * cols) - 1)
    const y0 = Math.max(0, Math.floor((f.y + f.h * 1.3) * rows))
    const y1 = Math.min(rows - 1, Math.ceil((f.y + f.h * 4.2) * rows) - 1)
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (cells[y * cols + x] < BODY) cells[y * cols + x] = BODY
  }
  // Faces, with the brow and hair above them and a little room around.
  for (const f of faces) {
    const x0 = Math.max(0, Math.floor((f.x - f.w * 0.12) * cols))
    const x1 = Math.min(cols - 1, Math.ceil((f.x + f.w * 1.12) * cols) - 1)
    const y0 = Math.max(0, Math.floor((f.y - f.h * 0.25) * rows))
    // A detector's box often ends at the mouth: the chin is below it.
    const y1 = Math.min(rows - 1, Math.ceil((f.y + f.h * 1.3) * rows) - 1)
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) cells[y * cols + x] = FACE
  }
  return { cols, rows, cells, faces }
}

/** Mean importance, and the share that is a face, under a box given in fractions of the frame. */
export function coverage(map: BubbleMap, x: number, y: number, w: number, h: number): { mean: number; face: number } {
  const x0 = Math.max(0, Math.floor(x * map.cols))
  const x1 = Math.min(map.cols - 1, Math.ceil((x + w) * map.cols) - 1)
  const y0 = Math.max(0, Math.floor(y * map.rows))
  const y1 = Math.min(map.rows - 1, Math.ceil((y + h) * map.rows) - 1)
  let s = 0
  let hot = 0
  let n = 0
  for (let yy = y0; yy <= y1; yy++) {
    for (let xx = x0; xx <= x1; xx++) {
      const v = map.cells[yy * map.cols + xx]
      s += Math.min(v, REST_MAX)
      if (v > REST_MAX + 0.1) hot++
      n++
    }
  }
  return n ? { mean: s / n, face: hot / n } : { mean: 0, face: 0 }
}

/** The face of whoever stands at `x` (0..1 across the frame): the nearest one, the upper and larger when two are close. */
export function faceAt(map: BubbleMap, x: number, taken: Box01[] = []): Box01 | undefined {
  const rank = (f: Box01): number => Math.abs(f.x + f.w / 2 - x) + 0.25 * (f.y + f.h / 2) - 3 * f.w * f.h
  return map.faces.filter((f) => !taken.includes(f) && Math.abs(f.x + f.w / 2 - x) < 0.22).sort((a, b) => rank(a) - rank(b))[0]
}

// ─── Faces ───────────────────────────────────────────────────────────────────

/** A cascade and how many windows (over both views of the picture, see `cascadeFaces`) must agree on a face for it. */
export interface FaceFinder {
  cascade: Cascade
  minVotes: number
}

export function overlap(a: Box01, b: Box01): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? (w * h) / Math.min(a.w * a.h, b.w * b.h) : 0
}

/** Agreement that makes a face certain whatever its size. */
const SURE_VOTES = 8

/**
 * Faces in a grey frame by every cascade, as fractions of the frame. Each cascade looks at the picture as it is
 * and with its levels spread out (a dim scene, a bright close-up: one of the two reads) and the two are added up:
 * a real face is seen by several windows, in both views as a rule, while a lantern or a coat pocket that looks
 * like one is seen once. What's left that is much smaller than the picture's largest face is dropped too (people
 * in a shot are about the same size; small look-alikes aren't), unless many windows agree on it. The same face
 * from two cascades counts once — the larger box, which holds the whole face.
 */
export function cascadeFaces(gray: Uint8Array | Uint8ClampedArray, width: number, height: number, list: FaceFinder[]): Box01[] {
  const out: Box01[] = []
  const views = [gray, equalize(gray)]
  for (const { cascade, minVotes } of list) {
    const found: (Box01 & { votes: number })[] = []
    for (const view of views) {
      const seen = new Set<number>()
      for (const f of detectFaces(view, width, height, cascade, { minNeighbors: 1 })) {
        const box = { x: f.x / width, y: f.y / height, w: f.w / width, h: f.h / height, votes: f.votes }
        const same = found.findIndex((o, i) => !seen.has(i) && overlap(o, box) > 0.5)
        if (same < 0) found.push(box)
        else {
          seen.add(same)
          found[same] = box.w * box.h > found[same].w * found[same].h ? { ...box, votes: box.votes + found[same].votes } : { ...found[same], votes: box.votes + found[same].votes }
        }
      }
    }
    const faces = found.filter((f) => f.votes >= minVotes)
    const widest = Math.max(0, ...faces.map((f) => f.w))
    for (const f of faces) {
      if (f.w < widest * 0.6 && f.votes < SURE_VOTES) continue
      const box = { x: f.x, y: f.y, w: f.w, h: f.h }
      const same = out.findIndex((o) => overlap(o, box) > 0.5)
      if (same < 0) out.push(box)
      else if (box.w * box.h > out[same].w * out[same].h) out[same] = box
    }
  }
  return out
}
