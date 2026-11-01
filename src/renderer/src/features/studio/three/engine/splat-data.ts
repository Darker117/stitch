// 3D Gaussian splat files → what the viewer draws, with no three.js in it (the sort runs in a worker, the tests in Node).
// Reads the standard .ply (`f_dc_*`, `opacity`, `scale_*`, `rot_*`; Idol's, and anything else that follows 3DGS) and the
// 32-byte .splat. Both are Y-down like 3DGS itself; the viewer is Y-up, so everything turns 180° about X on the way in.

const SH0 = 0.28209479177387814
const NEEDED = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
/** Floats per Gaussian in the viewer's data texture: 4 texels (x y z a · xx xy xz yy · yz zz r g · b - - -). */
export const SPLAT_STRIDE = 16

export interface SplatData {
  count: number
  /** xyz per Gaussian, in the viewer's Y-up frame (what the sort reads). */
  positions: Float32Array
  /** `SPLAT_STRIDE` floats per Gaussian: position, opacity, covariance, colour. */
  texels: Float32Array
  /** Bounds of what you can see: stray Gaussians past the 0.1st / 99.9th percentile don't count, so framing ignores them. */
  min: [number, number, number]
  max: [number, number, number]
}

const SIZES: Record<string, number> = { char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2, int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 }

interface PlyLayout {
  count: number
  start: number
  stride: number
  props: Map<string, { offset: number; type: string }>
}

/** The header of a little-endian binary PLY whose first element is the vertices, else null. */
function plyLayout(buffer: ArrayBuffer): PlyLayout | null {
  const head = new TextDecoder('ascii').decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 65536)))
  if (!head.startsWith('ply')) return null
  const end = /end_header\r?\n/.exec(head)
  if (!end) return null
  const lines = head.slice(0, end.index).split(/\r?\n/)
  if (!lines.some((l) => l.startsWith('format binary_little_endian'))) return null
  const props = new Map<string, { offset: number; type: string }>()
  let count = 0
  let stride = 0
  let inVertex = false
  for (const line of lines) {
    const w = line.trim().split(/\s+/)
    if (w[0] === 'element') {
      if (w[1] === 'vertex') (inVertex = true), (count = Number(w[2]))
      else if (inVertex) inVertex = false
      else return null // something before the vertices: not a layout splat tools write
    } else if (w[0] === 'property' && inVertex) {
      const size = SIZES[w[1]]
      if (!size) return null // a list on the vertices: a mesh file's
      props.set(w[w.length - 1], { offset: stride, type: w[1] })
      stride += size
    }
  }
  if (!count || !stride) return null
  return { count, start: end.index + end[0].length, stride, props }
}

/** Reads one property of a vertex at a byte position. */
function reader(view: DataView, type: string): (at: number) => number {
  switch (type) {
    case 'float':
    case 'float32':
      return (at) => view.getFloat32(at, true)
    case 'double':
    case 'float64':
      return (at) => view.getFloat64(at, true)
    case 'uchar':
    case 'uint8':
      return (at) => view.getUint8(at)
    case 'char':
    case 'int8':
      return (at) => view.getInt8(at)
    case 'short':
    case 'int16':
      return (at) => view.getInt16(at, true)
    case 'ushort':
    case 'uint16':
      return (at) => view.getUint16(at, true)
    case 'int':
    case 'int32':
      return (at) => view.getInt32(at, true)
    default:
      return (at) => view.getUint32(at, true)
  }
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

function boundsOf(positions: Float32Array, texels: Float32Array, count: number): Pick<SplatData, 'min' | 'max'> {
  const step = Math.max(1, Math.floor(count / 65536))
  const axes: number[][] = [[], [], []]
  for (let i = 0; i < count; i += step) {
    if (texels[i * SPLAT_STRIDE + 3] < 0.05) continue
    for (let a = 0; a < 3; a++) axes[a].push(positions[i * 3 + a])
  }
  const min: [number, number, number] = [-0.5, -0.5, -0.5]
  const max: [number, number, number] = [0.5, 0.5, 0.5]
  axes.forEach((values, a) => {
    if (!values.length) return
    values.sort((x, y) => x - y)
    min[a] = values[Math.floor((values.length - 1) * 0.001)]
    max[a] = values[Math.ceil((values.length - 1) * 0.999)]
  })
  return { min, max }
}

/** One Gaussian into the viewer's arrays. Rotation (w, x, y, z), scales linear, colour and opacity 0–1, all in the file's Y-down frame. */
function put(positions: Float32Array, texels: Float32Array, i: number, x: number, y: number, z: number, r: number, g: number, b: number, a: number, s0: number, s1: number, s2: number, qw: number, qx: number, qy: number, qz: number): void {
  const len = Math.hypot(qw, qx, qy, qz) || 1
  const w = qw / len
  const qa = qx / len
  const qb = qy / len
  const qc = qz / len
  const r00 = 1 - 2 * (qb * qb + qc * qc)
  const r01 = 2 * (qa * qb - w * qc)
  const r02 = 2 * (qa * qc + w * qb)
  const r10 = 2 * (qa * qb + w * qc)
  const r11 = 1 - 2 * (qa * qa + qc * qc)
  const r12 = 2 * (qb * qc - w * qa)
  const r20 = 2 * (qa * qc - w * qb)
  const r21 = 2 * (qb * qc + w * qa)
  const r22 = 1 - 2 * (qa * qa + qb * qb)
  const v0 = s0 * s0
  const v1 = s1 * s1
  const v2 = s2 * s2
  positions[i * 3] = x
  positions[i * 3 + 1] = -y
  positions[i * 3 + 2] = -z
  const t = i * SPLAT_STRIDE
  texels[t] = x
  texels[t + 1] = -y
  texels[t + 2] = -z
  texels[t + 3] = a
  // Σ = R diag(s²) Rᵀ, turned with the positions: the terms joining x to y or z change sign, the rest don't
  texels[t + 4] = r00 * r00 * v0 + r01 * r01 * v1 + r02 * r02 * v2
  texels[t + 5] = -(r00 * r10 * v0 + r01 * r11 * v1 + r02 * r12 * v2)
  texels[t + 6] = -(r00 * r20 * v0 + r01 * r21 * v1 + r02 * r22 * v2)
  texels[t + 7] = r10 * r10 * v0 + r11 * r11 * v1 + r12 * r12 * v2
  texels[t + 8] = r10 * r20 * v0 + r11 * r21 * v1 + r12 * r22 * v2
  texels[t + 9] = r20 * r20 * v0 + r21 * r21 * v1 + r22 * r22 * v2
  texels[t + 10] = r
  texels[t + 11] = g
  texels[t + 12] = b
}

/** A .ply → the viewer's data, or null when it isn't a Gaussian splat (a mesh or plain point cloud). */
export function parseSplatPly(buffer: ArrayBuffer): SplatData | null {
  const ply = plyLayout(buffer)
  if (!ply || !NEEDED.every((n) => ply.props.has(n))) return null
  const { count, start, stride, props } = ply
  if (buffer.byteLength < start + count * stride) throw new Error('This splat file is cut short.')
  const view = new DataView(buffer)
  const col = NEEDED.map((n) => {
    const p = props.get(n)!
    return { offset: p.offset, read: reader(view, p.type) }
  })
  const positions = new Float32Array(count * 3)
  const texels = new Float32Array(count * SPLAT_STRIDE)
  const at = (c: number, base: number): number => col[c].read(base + col[c].offset)
  for (let i = 0; i < count; i++) {
    const b = start + i * stride
    put(
      positions, texels, i,
      at(0, b), at(1, b), at(2, b),
      clamp01(0.5 + SH0 * at(3, b)), clamp01(0.5 + SH0 * at(4, b)), clamp01(0.5 + SH0 * at(5, b)),
      1 / (1 + Math.exp(-at(6, b))),
      Math.exp(at(7, b)), Math.exp(at(8, b)), Math.exp(at(9, b)),
      at(10, b), at(11, b), at(12, b), at(13, b)
    )
  }
  return { count, positions, texels, ...boundsOf(positions, texels, count) }
}

const DOT_SPLAT_RECORD = 32

/** A .splat: 32-byte records of position, scales, RGBA and rotation (bytes, (b − 128) / 128, w x y z). */
export function parseDotSplat(buffer: ArrayBuffer): SplatData {
  if (!buffer.byteLength || buffer.byteLength % DOT_SPLAT_RECORD) throw new Error('This isn’t a .splat file (its size isn’t a whole number of 32-byte records).')
  const count = buffer.byteLength / DOT_SPLAT_RECORD
  const view = new DataView(buffer)
  const positions = new Float32Array(count * 3)
  const texels = new Float32Array(count * SPLAT_STRIDE)
  const q = (at: number): number => (view.getUint8(at) - 128) / 128
  for (let i = 0; i < count; i++) {
    const b = i * DOT_SPLAT_RECORD
    put(
      positions, texels, i,
      view.getFloat32(b, true), view.getFloat32(b + 4, true), view.getFloat32(b + 8, true),
      view.getUint8(b + 24) / 255, view.getUint8(b + 25) / 255, view.getUint8(b + 26) / 255, view.getUint8(b + 27) / 255,
      view.getFloat32(b + 12, true), view.getFloat32(b + 16, true), view.getFloat32(b + 20, true),
      q(b + 28), q(b + 29), q(b + 30), q(b + 31)
    )
  }
  return { count, positions, texels, ...boundsOf(positions, texels, count) }
}

/** A splat .ply as a .splat file (the file's own frame kept; biggest, most opaque Gaussians first, as web viewers stream them). */
export function plyToDotSplat(buffer: ArrayBuffer): Uint8Array {
  const ply = plyLayout(buffer)
  if (!ply || !NEEDED.every((n) => ply.props.has(n))) throw new Error('This isn’t a Gaussian splat file.')
  const { count, start, stride, props } = ply
  const view = new DataView(buffer)
  const col = NEEDED.map((n) => {
    const p = props.get(n)!
    return { offset: p.offset, read: reader(view, p.type) }
  })
  const at = (c: number, base: number): number => col[c].read(base + col[c].offset)
  const weight = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const b = start + i * stride
    weight[i] = -Math.exp(at(7, b) + at(8, b) + at(9, b)) / (1 + Math.exp(-at(6, b)))
  }
  const order = Array.from({ length: count }, (_, i) => i).sort((x, y) => weight[x] - weight[y])
  const out = new ArrayBuffer(count * DOT_SPLAT_RECORD)
  const w = new DataView(out)
  const byte = (v: number): number => Math.round(clamp01(v) * 255)
  order.forEach((i, k) => {
    const b = start + i * stride
    const o = k * DOT_SPLAT_RECORD
    w.setFloat32(o, at(0, b), true)
    w.setFloat32(o + 4, at(1, b), true)
    w.setFloat32(o + 8, at(2, b), true)
    w.setFloat32(o + 12, Math.exp(at(7, b)), true)
    w.setFloat32(o + 16, Math.exp(at(8, b)), true)
    w.setFloat32(o + 20, Math.exp(at(9, b)), true)
    w.setUint8(o + 24, byte(0.5 + SH0 * at(3, b)))
    w.setUint8(o + 25, byte(0.5 + SH0 * at(4, b)))
    w.setUint8(o + 26, byte(0.5 + SH0 * at(5, b)))
    w.setUint8(o + 27, byte(1 / (1 + Math.exp(-at(6, b)))))
    const q = [at(10, b), at(11, b), at(12, b), at(13, b)]
    const len = Math.hypot(...q) || 1
    q.forEach((v, n) => w.setUint8(o + 28 + n, Math.max(0, Math.min(255, Math.round((v / len) * 128 + 128)))))
  })
  return new Uint8Array(out)
}

/** Sorts Gaussians back to front for a view (16-bit counting sort: a few milliseconds for a million). */
export class SplatSorter {
  private readonly keys: Uint16Array
  private readonly counts = new Uint32Array(65536)

  constructor(private readonly positions: Float32Array) {
    this.keys = new Uint16Array(positions.length / 3)
  }

  /** `a b c` = the view matrix's z row: the camera looks down −z, so the most negative is the farthest and draws first. */
  sort(a: number, b: number, c: number, order: Uint32Array): void {
    const { positions: p, keys, counts } = this
    const n = keys.length
    let lo = Infinity
    let hi = -Infinity
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const d = a * p[j] + b * p[j + 1] + c * p[j + 2]
      if (d < lo) lo = d
      if (d > hi) hi = d
    }
    const scale = hi > lo ? 65535 / (hi - lo) : 0
    counts.fill(0)
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const k = ((a * p[j] + b * p[j + 1] + c * p[j + 2] - lo) * scale) | 0
      keys[i] = k
      counts[k]++
    }
    let sum = 0
    for (let k = 0; k < 65536; k++) {
      const here = counts[k]
      counts[k] = sum
      sum += here
    }
    for (let i = 0; i < n; i++) order[counts[keys[i]]++] = i
  }
}
