// Image sizes for generation recipes, shared by the recipes (main) and the Generate page's size control.

export const ASPECTS: Record<string, number> = {
  '1:1': 1,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '4:3': 4 / 3,
  '3:4': 3 / 4,
  '3:2': 3 / 2,
  '2:3': 2 / 3,
  '21:9': 21 / 9
}

/** Width/height for an aspect ratio at a total pixel budget (1 MP = 1024²). */
export function dims(aspect: string, megapixels: number, multiple = 16): { width: number; height: number } {
  const ar = ASPECTS[aspect] ?? 1
  const total = megapixels * 1024 * 1024
  const w = Math.sqrt(total * ar)
  const h = w / ar
  const r = (v: number): number => Math.max(multiple, Math.round(v / multiple) * multiple)
  return { width: r(w), height: r(h) }
}

export const MIN_SIZE = 64
export const MAX_SIZE = 4096

/** A side length on the model's grid, within what the recipes accept. */
export function snapSide(v: number, multiple = 8): number {
  const m = Math.max(1, multiple)
  const n = Math.round(v / m) * m
  return Math.min(Math.floor(MAX_SIZE / m) * m, Math.max(Math.ceil(MIN_SIZE / m) * m, n))
}

/**
 * The first-pass size: exact width/height when both are set (> 0), else aspect × quality.
 * `quality` is megapixels (the recipes' quality select stores it as a string).
 */
export function baseSize(p: { width?: unknown; height?: unknown; aspect?: unknown; quality?: unknown }, multiple: number, fallback = { aspect: '1:1', quality: 1 }): { width: number; height: number; custom: boolean } {
  const w = Number(p.width)
  const h = Number(p.height)
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { width: snapSide(w, multiple), height: snapSide(h, multiple), custom: true }
  const q = Number(p.quality)
  return { ...dims(typeof p.aspect === 'string' && p.aspect ? p.aspect : fallback.aspect, Number.isFinite(q) && q > 0 ? q : fallback.quality, multiple), custom: false }
}

/** Hires. fix target: explicit width/height (0 = follow the other side / the scale), else base × scale. */
export function hiresSize(base: { width: number; height: number }, scale: number, width: number, height: number, multiple: number): { width: number; height: number } {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 2
  if (width > 0 && height > 0) return { width: snapSide(width, multiple), height: snapSide(height, multiple) }
  if (width > 0) return { width: snapSide(width, multiple), height: snapSide((width * base.height) / base.width, multiple) }
  if (height > 0) return { width: snapSide((height * base.width) / base.height, multiple), height: snapSide(height, multiple) }
  return { width: snapSide(base.width * s, multiple), height: snapSide(base.height * s, multiple) }
}
