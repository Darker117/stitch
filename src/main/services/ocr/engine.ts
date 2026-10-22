// PP-OCRv5 mobile (PaddlePaddle, Apache-2.0) in plain TypeScript around ONNX Runtime: the detector finds text lines
// (DB: a probability map → lines), the recogniser reads each (CTC over its ~18 000-character dictionary: Chinese,
// English, Japanese, digits, symbols). Pure — the worker (`ocr.worker.ts`) hands it raw RGB from sharp and the
// sessions; `node scripts/test-ocr.mjs` runs it on rendered text.
// Pre / post-processing as the models' own inference.yml: det = long side 960 (multiples of 32), BGR, ImageNet
// mean / std, DB thresh 0.3 / box 0.6 / unclip 1.5; rec = height 48, BGR, (x/255 − 0.5) / 0.5, CTC greedy.

import type { OcrLine } from '@shared/text-layout'

export type { OcrLine }

export interface Raw {
  /** Interleaved RGB, 3 bytes a pixel. */
  data: Uint8Array
  width: number
  height: number
}

export const DET_LONG = 960
const DET_MEAN = [0.485, 0.456, 0.406]
const DET_STD = [0.229, 0.224, 0.225]
export const DB = { thresh: 0.3, boxThresh: 0.6, unclip: 1.5, minSide: 3 }
export const REC_H = 48
/** Widest a line is read at (ratio 66:1); longer lines are squeezed. */
const REC_MAX_W = 3200

/** Bilinear resize of RGB to w × h (sharp did the decode; this keeps the worker free of a second sharp pass). */
export function resizeRgb(src: Raw, w: number, h: number): Raw {
  const out = new Uint8Array(w * h * 3)
  const sx = src.width / w
  const sy = src.height / h
  for (let y = 0; y < h; y++) {
    const fy = Math.min(src.height - 1, Math.max(0, (y + 0.5) * sy - 0.5))
    const y0 = Math.floor(fy)
    const y1 = Math.min(src.height - 1, y0 + 1)
    const wy = fy - y0
    for (let x = 0; x < w; x++) {
      const fx = Math.min(src.width - 1, Math.max(0, (x + 0.5) * sx - 0.5))
      const x0 = Math.floor(fx)
      const x1 = Math.min(src.width - 1, x0 + 1)
      const wx = fx - x0
      for (let c = 0; c < 3; c++) {
        const a = src.data[(y0 * src.width + x0) * 3 + c]
        const b = src.data[(y0 * src.width + x1) * 3 + c]
        const d = src.data[(y1 * src.width + x0) * 3 + c]
        const e = src.data[(y1 * src.width + x1) * 3 + c]
        out[(y * w + x) * 3 + c] = Math.round((a * (1 - wx) + b * wx) * (1 - wy) + (d * (1 - wx) + e * wx) * wy)
      }
    }
  }
  return { data: out, width: w, height: h }
}

/** The detector's input: NCHW float32, BGR, normalized; and the size it was resized to. */
export function detInput(img: Raw, long = DET_LONG): { data: Float32Array; width: number; height: number } {
  const ratio = long / Math.max(img.width, img.height)
  const w = Math.max(32, Math.round((img.width * ratio) / 32) * 32)
  const h = Math.max(32, Math.round((img.height * ratio) / 32) * 32)
  const r = resizeRgb(img, w, h)
  const plane = w * h
  const out = new Float32Array(3 * plane)
  for (let i = 0; i < plane; i++) {
    // channel 0 = B, 1 = G, 2 = R (the image is read as BGR; mean / std apply in that order)
    for (let c = 0; c < 3; c++) out[c * plane + i] = (r.data[i * 3 + (2 - c)] / 255 - DET_MEAN[c]) / DET_STD[c]
  }
  return { data: out, width: w, height: h }
}

/**
 * DB post-processing on the probability map: pixels over `thresh` grouped into 8-connected pieces, each a line whose
 * mean probability is at least `boxThresh`, grown by the unclip distance (area × ratio / perimeter) — boxes in the map's
 * pixels, axis-aligned (generated text is laid out straight; a tilted line gets the box around it).
 */
export function dbBoxes(prob: Float32Array, width: number, height: number, o = DB): { x0: number; y0: number; x1: number; y1: number; score: number }[] {
  const seen = new Uint8Array(width * height)
  const out: { x0: number; y0: number; x1: number; y1: number; score: number }[] = []
  const stack = new Int32Array(width * height)
  for (let start = 0; start < width * height; start++) {
    if (seen[start] || prob[start] <= o.thresh) continue
    let top = 0
    stack[top++] = start
    seen[start] = 1
    let x0 = width
    let y0 = height
    let x1 = -1
    let y1 = -1
    let sum = 0
    let n = 0
    while (top) {
      const p = stack[--top]
      const px = p % width
      const py = (p - px) / width
      sum += prob[p]
      n++
      if (px < x0) x0 = px
      if (px > x1) x1 = px
      if (py < y0) y0 = py
      if (py > y1) y1 = py
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy
        if (ny < 0 || ny >= height) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx
          if (nx < 0 || nx >= width || (!dx && !dy)) continue
          const q = ny * width + nx
          if (!seen[q] && prob[q] > o.thresh) {
            seen[q] = 1
            stack[top++] = q
          }
        }
      }
    }
    const w = x1 - x0 + 1
    const h = y1 - y0 + 1
    if (Math.min(w, h) < o.minSide) continue
    const score = sum / n
    if (score < o.boxThresh) continue
    const d = (w * h * o.unclip) / (2 * (w + h))
    out.push({ x0: Math.max(0, x0 - d), y0: Math.max(0, y0 - d), x1: Math.min(width, x1 + 1 + d), y1: Math.min(height, y1 + 1 + d), score })
  }
  return out
}

/** A line's crop as the recogniser's input: height 48, BGR, (x/255 − 0.5) / 0.5, NCHW. */
export function recInput(img: Raw, box: { x0: number; y0: number; x1: number; y1: number }): { data: Float32Array; width: number } {
  const bx = Math.max(0, Math.floor(box.x0))
  const by = Math.max(0, Math.floor(box.y0))
  const bw = Math.max(1, Math.min(img.width, Math.ceil(box.x1)) - bx)
  const bh = Math.max(1, Math.min(img.height, Math.ceil(box.y1)) - by)
  const crop = new Uint8Array(bw * bh * 3)
  for (let y = 0; y < bh; y++) crop.set(img.data.subarray(((by + y) * img.width + bx) * 3, ((by + y) * img.width + bx + bw) * 3), y * bw * 3)
  const w = Math.min(REC_MAX_W, Math.max(REC_H / 2, Math.ceil((REC_H * bw) / bh)))
  const r = resizeRgb({ data: crop, width: bw, height: bh }, w, REC_H)
  const plane = w * REC_H
  const out = new Float32Array(3 * plane)
  for (let i = 0; i < plane; i++) for (let c = 0; c < 3; c++) out[c * plane + i] = (r.data[i * 3 + (2 - c)] / 255 - 0.5) / 0.5
  return { data: out, width: w }
}

/** Greedy CTC: the best class per step, repeats collapsed, blanks (0) dropped; class k = dict[k − 1], one past = space. */
export function ctcDecode(probs: Float32Array, steps: number, classes: number, dict: string[]): { text: string; score: number } {
  let text = ''
  let last = -1
  let sum = 0
  let n = 0
  for (let t = 0; t < steps; t++) {
    let best = 0
    let bp = -Infinity
    const base = t * classes
    for (let c = 0; c < classes; c++) {
      const v = probs[base + c]
      if (v > bp) {
        bp = v
        best = c
      }
    }
    if (best !== 0 && best !== last) {
      text += best - 1 < dict.length ? dict[best - 1] : ' '
      sum += bp
      n++
    }
    last = best
  }
  return { text: text.trim(), score: n ? sum / n : 0 }
}

/** The recogniser's dictionary from its inference.yml (`character_dict:` list; YAML-quoted items unquoted). */
export function readDict(yml: string): string[] {
  const lines = yml.split(/\r?\n/)
  const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l))
  if (start < 0) throw new Error('No character_dict in the recogniser’s inference.yml')
  const out: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^\s+- (.*)$/.exec(lines[i])
    if (!m) {
      if (/^\s+-$/.test(lines[i])) continue
      break
    }
    let v = m[1]
    if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/''/g, "'")
    else if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) v = JSON.parse(v) as string
    out.push(v)
  }
  return out
}

/**
 * Pieces of one line joined: the detector cuts a line at wide gaps ("NEON" · "RAIN"). Two pieces join when they share
 * most of their height, are about as tall and the gap between them is under a letter-height.
 */
export function joinLines<T extends { text: string; x: number; y: number; w: number; h: number; score: number }>(lines: T[], aspect = 1): T[] {
  // `aspect` = width / height of the picture: gaps are compared in pixels, not fractions of different sides
  const out = [...lines].sort((a, b) => a.x - b.x)
  let changed = true
  while (changed) {
    changed = false
    for (let i = 0; i < out.length && !changed; i++) {
      for (let j = 0; j < out.length && !changed; j++) {
        if (i === j) continue
        const a = out[i]
        const b = out[j]
        if (b.x < a.x) continue
        const shared = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        const low = Math.min(a.h, b.h)
        const high = Math.max(a.h, b.h)
        const gap = (b.x - (a.x + a.w)) * aspect
        if (shared < 0.6 * low || high > 1.7 * low || gap > 1.1 * high || gap < -0.5 * high) continue
        const x = Math.min(a.x, b.x)
        const y = Math.min(a.y, b.y)
        out[i] = { ...a, text: `${a.text} ${b.text}`, x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y, score: (a.score * a.text.length + b.score * b.text.length) / Math.max(1, a.text.length + b.text.length) }
        out.splice(j, 1)
        changed = true
      }
    }
  }
  return out
}

/** Worth keeping: some letters or digits, read with some confidence (a dot or a stroke of a drawing isn't text). */
export const keepLine = (text: string, score: number): boolean => score >= 0.5 && /[\p{L}\p{N}]/u.test(text)

/** Lines in reading order: top to bottom, left to right within a row. */
export function readingOrder<T extends { x: number; y: number; h: number }>(lines: T[]): T[] {
  return [...lines].sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) / 2 ? a.x - b.x : a.y - b.y))
}
