// Does a story page drawn in one render keep its layout (`page-jobs.ts`): pure apart from sharp, so
// `node scripts/test-manga.mjs` tests it on real pages.
import { createRequire } from 'node:module'
import type { KomaLayout } from '@shared/manga'

type Sharp = typeof import('sharp').default
let loading: Promise<Sharp> | undefined
/**
 * sharp, loaded the first time a page needs it — never when Stitch starts: a native module that won't load (0.31.0's
 * installer shipped without it) must cost one feature, not the whole app.
 */
export function loadSharp(): Promise<Sharp> {
  // require, not import(): it resolves inside app.asar the way the packaged app's other modules do
  loading ??= new Promise<Sharp>((resolve) => resolve(createRequire(import.meta.url)('sharp') as Sharp))
  loading.catch(() => (loading = undefined))
  return loading
}

const inside = (pts: { x: number; y: number }[], x: number, y: number): boolean => {
  let hit = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) if (pts[i].y > y !== pts[j].y > y && x < ((pts[j].x - pts[i].x) * (y - pts[i].y)) / (pts[j].y - pts[i].y) + pts[i].x) hit = !hit
  return hit
}

/**
 * Did a page drawn in one render keep its layout? An image editor filling the coloured layout sometimes splits a panel
 * in two or re-lays the page out. Read at 256 px wide in grey: no gutter may run through a planned panel (near-white
 * rows or columns across 90% of it with a dark border line on both sides — a plain white background has no borders),
 * and the planned gutters and margins must stay mostly light.
 */
export async function komaKept(file: string, layout: KomaLayout): Promise<{ ok: boolean; why?: string }> {
  const W = 256
  const sharp = await loadSharp()
  const { data, info } = await sharp(file).greyscale().resize({ width: W }).raw().toBuffer({ resolveWithObject: true })
  const H = info.height
  const lum = (x: number, y: number): number => data[y * W + x]
  // the share of a row (or column) of the panel's span that's near-white / dark
  const rowShare = (y: number, x0: number, x1: number, test: (v: number) => boolean): number => {
    let n = 0
    for (let x = x0; x < x1; x++) if (test(lum(x, y))) n++
    return n / Math.max(1, x1 - x0)
  }
  const colShare = (x: number, y0: number, y1: number, test: (v: number) => boolean): number => {
    let n = 0
    for (let y = y0; y < y1; y++) if (test(lum(x, y))) n++
    return n / Math.max(1, y1 - y0)
  }
  const white = (v: number): boolean => v > 232
  const dark = (v: number): boolean => v < 90
  for (const k of layout.panels) {
    const r = k.inner
    const x0 = Math.round((r.x + r.w * 0.06) * W)
    const x1 = Math.round((r.x + r.w * 0.94) * W)
    const y0 = Math.round((r.y + r.h * 0.06) * H)
    const y1 = Math.round((r.y + r.h * 0.94) * H)
    if (x1 - x0 < 8 || y1 - y0 < 8) continue
    // a white band at least two rows thick with a border line within four rows of each side
    const across = (from: number, to: number, share: (i: number, test: (v: number) => boolean) => number, lo: number, hi: number): boolean => {
      let start = -1
      for (let i = from; i <= to; i++) {
        if (i < to && share(i, white) > 0.9) {
          if (start < 0) start = i
          continue
        }
        if (start >= 0 && i - start >= 2) {
          const before = [1, 2, 3, 4].some((d) => start - d >= lo && share(start - d, dark) > 0.6)
          const after = [0, 1, 2, 3].some((d) => i + d < hi && share(i + d, dark) > 0.6)
          if (before && after) return true
        }
        start = -1
      }
      return false
    }
    if (across(y0, y1, (y, t) => rowShare(y, x0, x1, t), 0, H)) return { ok: false, why: `panel ${k.index + 1} came out split in two (a gutter across it)` }
    if (across(x0, x1, (x, t) => colShare(x, y0, y1, t), 0, W)) return { ok: false, why: `panel ${k.index + 1} came out split in two (a gutter down it)` }
  }
  // the white between the panels (well clear of every panel's edge)
  const off = 0.007
  let seen = 0
  let light = 0
  for (let y = 1; y < H - 1; y += 2) {
    for (let x = 1; x < W - 1; x += 2) {
      const fx = x / W
      const fy = y / H
      if (layout.panels.some((k) => inside(k.points, fx, fy) || inside(k.points, fx + off, fy) || inside(k.points, fx - off, fy) || inside(k.points, fx, fy + off) || inside(k.points, fx, fy - off))) continue
      seen++
      if (lum(x, y) > 200) light++
    }
  }
  if (seen > 40 && light / seen < 0.75) return { ok: false, why: 'the panels came out somewhere else than laid out (the gutters were painted over)' }
  return { ok: true }
}
