// A small face detector: OpenCV-format LBP cascades (the kind `opencv_traincascade` makes) evaluated in plain
// TypeScript, so it runs in the app window and on the phone alike with no runtime to ship. A cascade is a
// 24×24 window of boosted stumps over local-binary-pattern features; it is slid over an image pyramid and
// overlapping hits are merged (as `detectMultiScale` does). Used to keep speech bubbles off faces
// (`bubble-map.ts`); the cascade files live in `cascades/`.

export interface Cascade {
  width: number
  height: number
  /** Feature rectangles: x, y, w, h of the top-left block of a 3×3 grid, four numbers each. */
  rects: Int16Array
  stages: { threshold: number; first: number; count: number }[]
  /** Per weak classifier: the feature index. */
  feature: Int32Array
  /** Per weak classifier: 256 bits saying which patterns take the first leaf, 8 ints each. */
  subsets: Int32Array
  /** Per weak classifier: the two leaf values. */
  leaves: Float32Array
}

export interface FaceBox {
  x: number
  y: number
  w: number
  h: number
  /** How many overlapping windows agreed. */
  votes: number
}

/** Read an OpenCV cascade XML (`featureType` LBP, stumps). Throws when it's another kind. */
export function parseCascade(xml: string): Cascade {
  if (!/<featureType>\s*LBP\s*<\/featureType>/.test(xml)) throw new Error('Not an LBP cascade')
  const num = (tag: string): number => Number(new RegExp(`<${tag}>\\s*([-\\d.eE+]+)\\s*</${tag}>`).exec(xml)?.[1])
  const width = num('width')
  const height = num('height')
  const body = xml.slice(xml.indexOf('<stages>'), xml.indexOf('</stages>'))
  const stages: Cascade['stages'] = []
  const feature: number[] = []
  const subsets: number[] = []
  const leaves: number[] = []
  // Each stage: a threshold, then its stumps (internalNodes "0 -1 <feature> <8 ints>", leafValues "<a> <b>").
  const stageRe = /<stageThreshold>\s*([-\d.eE+]+)\s*<\/stageThreshold>\s*<weakClassifiers>([\s\S]*?)<\/weakClassifiers>/g
  for (const st of body.matchAll(stageRe)) {
    const first = feature.length
    const nodeRe = /<internalNodes>\s*([\s\S]*?)<\/internalNodes>\s*<leafValues>\s*([\s\S]*?)<\/leafValues>/g
    for (const w of st[2].matchAll(nodeRe)) {
      const n = w[1].trim().split(/\s+/).map(Number)
      const l = w[2].trim().split(/\s+/).map(Number)
      if (n.length !== 11 || l.length !== 2) throw new Error('Unsupported cascade (only stumps)')
      feature.push(n[2])
      subsets.push(...n.slice(3))
      leaves.push(l[0], l[1])
    }
    stages.push({ threshold: Number(st[1]), first, count: feature.length - first })
  }
  const rects: number[] = []
  const feats = xml.slice(xml.indexOf('<features>'))
  for (const r of feats.matchAll(/<rect>\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*<\/rect>/g)) rects.push(Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4]))
  if (!stages.length || !rects.length || !(width > 0) || !(height > 0)) throw new Error('Empty cascade')
  return { width, height, rects: Int16Array.from(rects), stages, feature: Int32Array.from(feature), subsets: Int32Array.from(subsets), leaves: Float32Array.from(leaves) }
}

/** Spread a grey image's levels over the whole range (histogram equalisation): cascades are trained on such pictures. */
export function equalize(gray: Uint8Array | Uint8ClampedArray): Uint8Array {
  const hist = new Int32Array(256)
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++
  const lut = new Uint8Array(256)
  let first = 0
  while (first < 255 && !hist[first]) first++
  const span = gray.length - hist[first]
  let sum = 0
  for (let v = 0; v < 256; v++) {
    sum += hist[v]
    lut[v] = span > 0 ? Math.max(0, Math.min(255, Math.round(((sum - hist[first]) * 255) / span))) : v
  }
  const out = new Uint8Array(gray.length)
  for (let i = 0; i < gray.length; i++) out[i] = lut[gray[i]]
  return out
}

/** Area-averaged resize of a grey image. */
function resize(src: Uint8Array | Uint8ClampedArray, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const out = new Uint8Array(dw * dh)
  const fx = sw / dw
  const fy = sh / dh
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * fy)
    const y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * fy)))
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * fx)
      const x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * fx)))
      let s = 0
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += src[yy * sw + xx]
      out[y * dw + x] = s / ((y1 - y0) * (x1 - x0))
    }
  }
  return out
}

/**
 * Faces in a grey image (one byte per pixel). Boxes are in the image's own pixels. `minNeighbors` overlapping
 * hits are needed for a face (fewer = more faces and more false ones).
 */
export function detectFaces(gray: Uint8Array | Uint8ClampedArray, width: number, height: number, c: Cascade, o: { scale?: number; minNeighbors?: number; minSize?: number } = {}): FaceBox[] {
  const factor = o.scale ?? 1.1
  const hits: { x: number; y: number; w: number; h: number }[] = []
  for (let s = Math.max(1, (o.minSize ?? c.width) / c.width); ; s *= factor) {
    const w = Math.round(width / s)
    const h = Math.round(height / s)
    if (w < c.width || h < c.height) break
    const img = s === 1 ? gray : resize(gray, width, height, w, h)
    // Integral image, one row and column of zeros first.
    const iw = w + 1
    const ii = new Int32Array(iw * (h + 1))
    for (let y = 0; y < h; y++) {
      let row = 0
      for (let x = 0; x < w; x++) {
        row += img[y * w + x]
        ii[(y + 1) * iw + x + 1] = ii[y * iw + x + 1] + row
      }
    }
    const step = s > 2 ? 1 : 2
    for (let y = 0; y <= h - c.height; y += step) {
      for (let x = 0; x <= w - c.width; x += step) {
        if (passes(ii, iw, x, y, c)) hits.push({ x: x * s, y: y * s, w: c.width * s, h: c.height * s })
      }
    }
  }
  return group(hits, o.minNeighbors ?? 3)
}

function passes(ii: Int32Array, iw: number, x: number, y: number, c: Cascade): boolean {
  for (const st of c.stages) {
    let sum = 0
    for (let k = st.first; k < st.first + st.count; k++) {
      const f = c.feature[k] * 4
      const bx = x + c.rects[f]
      const by = y + c.rects[f + 1]
      const bw = c.rects[f + 2]
      const bh = c.rects[f + 3]
      // The 16 corners of the 3×3 grid of blocks.
      const r0 = by * iw + bx
      const r1 = r0 + bh * iw
      const r2 = r1 + bh * iw
      const r3 = r2 + bh * iw
      const p0 = ii[r0]
      const p1 = ii[r0 + bw]
      const p2 = ii[r0 + 2 * bw]
      const p3 = ii[r0 + 3 * bw]
      const p4 = ii[r1]
      const p5 = ii[r1 + bw]
      const p6 = ii[r1 + 2 * bw]
      const p7 = ii[r1 + 3 * bw]
      const p8 = ii[r2]
      const p9 = ii[r2 + bw]
      const p10 = ii[r2 + 2 * bw]
      const p11 = ii[r2 + 3 * bw]
      const p12 = ii[r3]
      const p13 = ii[r3 + bw]
      const p14 = ii[r3 + 2 * bw]
      const p15 = ii[r3 + 3 * bw]
      const centre = p5 - p6 - p9 + p10
      const code =
        (p0 - p1 - p4 + p5 >= centre ? 128 : 0) |
        (p1 - p2 - p5 + p6 >= centre ? 64 : 0) |
        (p2 - p3 - p6 + p7 >= centre ? 32 : 0) |
        (p6 - p7 - p10 + p11 >= centre ? 16 : 0) |
        (p10 - p11 - p14 + p15 >= centre ? 8 : 0) |
        (p9 - p10 - p13 + p14 >= centre ? 4 : 0) |
        (p8 - p9 - p12 + p13 >= centre ? 2 : 0) |
        (p4 - p5 - p8 + p9 >= centre ? 1 : 0)
      sum += c.leaves[k * 2 + (c.subsets[k * 8 + (code >> 5)] & (1 << (code & 31)) ? 0 : 1)]
    }
    if (sum < st.threshold) return false
  }
  return true
}

/** Merge overlapping hits (OpenCV's groupRectangles): clusters of similar boxes, kept when enough agree. */
function group(hits: { x: number; y: number; w: number; h: number }[], minNeighbors: number): FaceBox[] {
  const eps = 0.2
  const similar = (a: (typeof hits)[number], b: (typeof hits)[number]): boolean => {
    const d = eps * (Math.min(a.w, b.w) + Math.min(a.h, b.h)) * 0.5
    return Math.abs(a.x - b.x) <= d && Math.abs(a.y - b.y) <= d && Math.abs(a.x + a.w - b.x - b.w) <= d && Math.abs(a.y + a.h - b.y - b.h) <= d
  }
  const label = new Int32Array(hits.length).fill(-1)
  let classes = 0
  for (let i = 0; i < hits.length; i++) {
    if (label[i] >= 0) continue
    label[i] = classes
    const stack = [i]
    while (stack.length) {
      const a = stack.pop()!
      for (let j = 0; j < hits.length; j++) {
        if (label[j] < 0 && similar(hits[a], hits[j])) {
          label[j] = classes
          stack.push(j)
        }
      }
    }
    classes++
  }
  const sums = Array.from({ length: classes }, () => ({ x: 0, y: 0, w: 0, h: 0, votes: 0 }))
  hits.forEach((r, i) => {
    const s = sums[label[i]]
    s.x += r.x
    s.y += r.y
    s.w += r.w
    s.h += r.h
    s.votes++
  })
  const boxes = sums.filter((s) => s.votes >= Math.max(1, minNeighbors)).map((s) => ({ x: s.x / s.votes, y: s.y / s.votes, w: s.w / s.votes, h: s.h / s.votes, votes: s.votes }))
  // A small box inside a bigger, better-supported one is the same face seen twice.
  return boxes.filter((a) => !boxes.some((b) => b !== a && b.votes >= a.votes && a.x >= b.x - b.w * 0.2 && a.y >= b.y - b.h * 0.2 && a.x + a.w <= b.x + b.w * 1.2 && a.y + a.h <= b.y + b.h * 1.2 && (b.votes > a.votes || b.w > a.w)))
}
