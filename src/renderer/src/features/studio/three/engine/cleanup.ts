// Quick clean-up of a generated model, in the studio (a worker runs it — cleanup.worker.ts): loose pieces dropped,
// the surface smoothed, normals made again. Only positions, normals and the triangle list change — the UVs stay, so
// the textures stay on the model. Pure functions over typed arrays (tests run them in Node).
//
// Generated meshes duplicate vertices along UV seams, so the surface's connectivity comes from welding vertices that
// sit at the same place; pieces, smoothing and normals all work on the welded surface, and every copy of a vertex
// moves together (no cracks open along the seams).

export interface Topology {
  /** Vertex → its welded vertex. */
  weld: Uint32Array
  welded: number
  /** Face → its piece (connected component). */
  faceComp: Uint32Array
  /** Piece → its face count. */
  compFaces: Uint32Array
  /** Welded vertex → neighbouring welded vertices (CSR). */
  adjStart: Uint32Array
  adj: Uint32Array
  /** Welded vertex → the faces around it (CSR). */
  ringStart: Uint32Array
  ring: Uint32Array
  /** Vertex → its own faces (CSR): which side of a hard edge a split vertex is on. */
  ownStart: Uint32Array
  own: Uint32Array
}

export interface CleanOptions {
  /** Pieces with fewer faces than this go (0 = keep every piece). */
  minFaces: number
  /** Taubin smoothing passes (0 = off). */
  smooth: number
  /** Degrees: faces around a vertex further apart than this keep a hard edge where the mesh already splits it. */
  crease?: number
}

export interface CleanResult {
  index: Uint32Array
  positions: Float32Array
  normals: Float32Array
  removedPieces: number
  removedFaces: number
}

/** Groups vertices that sit at the same place (to a millionth of the model's size). */
export function weldVertices(pos: Float32Array): { weld: Uint32Array; welded: number } {
  const n = pos.length / 3
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1
  const eps = diag * 1e-6
  let size = 1
  while (size < n * 2) size <<= 1
  const mask = size - 1
  const table = new Int32Array(size).fill(-1)
  const q = new Int32Array(n * 3)
  const weld = new Uint32Array(n)
  const reps: number[] = []
  for (let i = 0; i < n; i++) {
    const qx = Math.round((pos[i * 3] - minX) / eps), qy = Math.round((pos[i * 3 + 1] - minY) / eps), qz = Math.round((pos[i * 3 + 2] - minZ) / eps)
    q[i * 3] = qx
    q[i * 3 + 1] = qy
    q[i * 3 + 2] = qz
    let h = (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791)) & mask
    for (;;) {
      const at = table[h]
      if (at === -1) {
        table[h] = i
        weld[i] = reps.length
        reps.push(i)
        break
      }
      if (q[at * 3] === qx && q[at * 3 + 1] === qy && q[at * 3 + 2] === qz) {
        weld[i] = weld[at]
        break
      }
      h = (h + 1) & mask
    }
  }
  return { weld, welded: reps.length }
}

function csr(count: number, pairs: (emit: (key: number, value: number) => void) => void): { start: Uint32Array; list: Uint32Array } {
  const start = new Uint32Array(count + 1)
  pairs((k) => start[k + 1]++)
  for (let i = 0; i < count; i++) start[i + 1] += start[i]
  const list = new Uint32Array(start[count])
  const fill = start.slice(0, count)
  pairs((k, v) => (list[fill[k]++] = v))
  return { start, list }
}

export function buildTopology(pos: Float32Array, index: Uint32Array): Topology {
  const { weld, welded } = weldVertices(pos)
  const faces = index.length / 3
  // pieces: union-find over welded vertices
  const parent = new Uint32Array(welded)
  for (let i = 0; i < welded; i++) parent[i] = i
  const find = (a: number): number => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]]
      a = parent[a]
    }
    return a
  }
  const union = (a: number, b: number): void => {
    a = find(a)
    b = find(b)
    if (a !== b) parent[a < b ? b : a] = a < b ? a : b
  }
  for (let f = 0; f < faces; f++) {
    const a = weld[index[f * 3]], b = weld[index[f * 3 + 1]], c = weld[index[f * 3 + 2]]
    union(a, b)
    union(a, c)
  }
  const compOf = new Int32Array(welded).fill(-1)
  const faceComp = new Uint32Array(faces)
  const counts: number[] = []
  for (let f = 0; f < faces; f++) {
    const r = find(weld[index[f * 3]])
    if (compOf[r] === -1) {
      compOf[r] = counts.length
      counts.push(0)
    }
    faceComp[f] = compOf[r]
    counts[compOf[r]]++
  }
  const adjacency = csr(welded, (emit) => {
    for (let f = 0; f < faces; f++) {
      const a = weld[index[f * 3]], b = weld[index[f * 3 + 1]], c = weld[index[f * 3 + 2]]
      emit(a, b), emit(a, c), emit(b, a), emit(b, c), emit(c, a), emit(c, b)
    }
  })
  const ring = csr(welded, (emit) => {
    for (let f = 0; f < faces; f++) for (let k = 0; k < 3; k++) emit(weld[index[f * 3 + k]], f)
  })
  const own = csr(pos.length / 3, (emit) => {
    for (let f = 0; f < faces; f++) for (let k = 0; k < 3; k++) emit(index[f * 3 + k], f)
  })
  return { weld, welded, faceComp, compFaces: Uint32Array.from(counts), adjStart: adjacency.start, adj: adjacency.list, ringStart: ring.start, ring: ring.list, ownStart: own.start, own: own.list }
}

/** How many pieces and faces a threshold would take away. */
export function looseCount(topo: Topology, minFaces: number): { pieces: number; faces: number } {
  let pieces = 0
  let faces = 0
  for (const c of topo.compFaces) if (c < minFaces) (pieces++, (faces += c))
  return { pieces, faces }
}

/** Taubin λ|μ smoothing on the welded surface: evens out bumps without shrinking the model. */
function smoothWelded(p: Float64Array, topo: Topology, passes: number): void {
  const { adjStart, adj, welded } = topo
  const tmp = new Float64Array(p.length)
  const step = (factor: number): void => {
    for (let w = 0; w < welded; w++) {
      const s = adjStart[w], e = adjStart[w + 1]
      if (e === s) {
        tmp[w * 3] = p[w * 3]
        tmp[w * 3 + 1] = p[w * 3 + 1]
        tmp[w * 3 + 2] = p[w * 3 + 2]
        continue
      }
      let x = 0, y = 0, z = 0
      for (let i = s; i < e; i++) {
        const o = adj[i] * 3
        x += p[o]
        y += p[o + 1]
        z += p[o + 2]
      }
      const k = 1 / (e - s)
      tmp[w * 3] = p[w * 3] + factor * (x * k - p[w * 3])
      tmp[w * 3 + 1] = p[w * 3 + 1] + factor * (y * k - p[w * 3 + 1])
      tmp[w * 3 + 2] = p[w * 3 + 2] + factor * (z * k - p[w * 3 + 2])
    }
    p.set(tmp)
  }
  for (let i = 0; i < passes; i++) {
    step(0.5)
    step(-0.53)
  }
}

export function cleanMesh(pos: Float32Array, index: Uint32Array, topo: Topology, opts: CleanOptions): CleanResult {
  const n = pos.length / 3
  const faces = index.length / 3
  const { weld, welded } = topo
  // 1. pieces
  const keep = new Uint8Array(faces)
  let kept = 0
  for (let f = 0; f < faces; f++) if (topo.compFaces[topo.faceComp[f]] >= opts.minFaces) (keep[f] = 1), kept++
  const out = new Uint32Array(kept * 3)
  for (let f = 0, o = 0; f < faces; f++) if (keep[f]) (out[o++] = index[f * 3]), (out[o++] = index[f * 3 + 1]), (out[o++] = index[f * 3 + 2])
  // 2. the surface
  const wp = new Float64Array(welded * 3)
  for (let i = 0; i < n; i++) {
    const w = weld[i] * 3
    wp[w] = pos[i * 3]
    wp[w + 1] = pos[i * 3 + 1]
    wp[w + 2] = pos[i * 3 + 2]
  }
  if (opts.smooth > 0) smoothWelded(wp, topo, Math.round(opts.smooth))
  const positions = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const w = weld[i] * 3
    positions[i * 3] = wp[w]
    positions[i * 3 + 1] = wp[w + 1]
    positions[i * 3 + 2] = wp[w + 2]
  }
  // 3. normals: area-weighted face normals around the welded vertex, the faces on this copy's side of a hard edge
  const fn = new Float64Array(faces * 3)
  for (let f = 0; f < faces; f++) {
    if (!keep[f]) continue
    const a = index[f * 3] * 3, b = index[f * 3 + 1] * 3, c = index[f * 3 + 2] * 3
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2]
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2]
    fn[f * 3] = uy * vz - uz * vy
    fn[f * 3 + 1] = uz * vx - ux * vz
    fn[f * 3 + 2] = ux * vy - uy * vx
  }
  const cosCrease = Math.cos(((opts.crease ?? 60) * Math.PI) / 180)
  const normals = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    // this copy's own faces say which way it faces
    let bx = 0, by = 0, bz = 0
    for (let k = topo.ownStart[i]; k < topo.ownStart[i + 1]; k++) {
      const f = topo.own[k]
      bx += fn[f * 3]
      by += fn[f * 3 + 1]
      bz += fn[f * 3 + 2]
    }
    const bl = Math.hypot(bx, by, bz)
    // a copy whose own faces have no area (a pole, a sliver) takes the whole surface around it
    const all = bl === 0
    if (!all) {
      bx /= bl
      by /= bl
      bz /= bl
    }
    let x = 0, y = 0, z = 0
    const w = weld[i]
    for (let k = topo.ringStart[w]; k < topo.ringStart[w + 1]; k++) {
      const f = topo.ring[k]
      const fx = fn[f * 3], fy = fn[f * 3 + 1], fz = fn[f * 3 + 2]
      const fl = Math.hypot(fx, fy, fz)
      if (fl === 0 || (!all && (fx * bx + fy * by + fz * bz) / fl < cosCrease)) continue
      x += fx
      y += fy
      z += fz
    }
    const l = Math.hypot(x, y, z)
    if (l === 0) {
      normals[i * 3 + 1] = 1
      continue
    }
    normals[i * 3] = x / l
    normals[i * 3 + 1] = y / l
    normals[i * 3 + 2] = z / l
  }
  let removedPieces = 0
  for (const c of topo.compFaces) if (c < opts.minFaces) removedPieces++
  return { index: out, positions, normals, removedPieces, removedFaces: faces - kept }
}

/** How rough the surface is: the mean distance of a vertex from its neighbours' average, over the model's size (tests, stats). */
export function roughness(pos: Float32Array, topo: Topology): number {
  const wp = new Float64Array(topo.welded * 3)
  for (let i = 0; i < pos.length / 3; i++) {
    const w = topo.weld[i] * 3
    wp[w] = pos[i * 3]
    wp[w + 1] = pos[i * 3 + 1]
    wp[w + 2] = pos[i * 3 + 2]
  }
  let sum = 0
  let count = 0
  let lo = Infinity, hi = -Infinity
  for (let w = 0; w < topo.welded; w++) {
    const s = topo.adjStart[w], e = topo.adjStart[w + 1]
    if (e === s) continue
    let x = 0, y = 0, z = 0
    for (let i = s; i < e; i++) {
      const o = topo.adj[i] * 3
      x += wp[o]
      y += wp[o + 1]
      z += wp[o + 2]
    }
    const k = 1 / (e - s)
    sum += Math.hypot(x * k - wp[w * 3], y * k - wp[w * 3 + 1], z * k - wp[w * 3 + 2])
    count++
    lo = Math.min(lo, wp[w * 3 + 1])
    hi = Math.max(hi, wp[w * 3 + 1])
  }
  return count ? sum / count / Math.max(hi - lo, 1e-9) : 0
}
