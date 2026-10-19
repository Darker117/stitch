// The quick clean-up applied to a model in the studio: its meshes go to the worker once, every change of the panel's
// sliders runs there (the newest wins) and lands in the meshes' geometry, so the viewport shows it live. The original
// geometry is kept for Reset; `compact` drops the vertices nothing uses any more before the model is saved.
import * as THREE from 'three'
import type { CleanOptions, CleanResult } from './cleanup'

interface Kept {
  mesh: THREE.Mesh
  index: THREE.BufferAttribute | null
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
  normal?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
  tangent?: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
}

const read = (a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): Float32Array => {
  const out = new Float32Array(a.count * 3)
  for (let i = 0; i < a.count; i++) (out[i * 3] = a.getX(i)), (out[i * 3 + 1] = a.getY(i)), (out[i * 3 + 2] = a.getZ(i))
  return out
}

/** The meshes a clean-up can change: plain meshes (a skinned one would lose its weights' order). */
export function cleanableMeshes(root: THREE.Object3D): { meshes: THREE.Mesh[]; skinned: boolean } {
  const meshes: THREE.Mesh[] = []
  let skinned = false
  root.traverse((o) => {
    const m = o as THREE.Mesh
    if (!m.isMesh || o.userData.stitchHelper || !m.geometry?.getAttribute('position')) return
    if ((m as THREE.SkinnedMesh).isSkinnedMesh) skinned = true
    else meshes.push(m)
  })
  return { meshes, skinned }
}

export class Cleaner {
  private readonly worker: Worker
  private readonly kept: Kept[]
  private seq = 0
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  /** Every piece's face count, biggest first, and the faces in all. */
  pieces: number[] = []
  faces = 0
  /** The options now applied (undefined = the original). */
  applied?: CleanOptions

  private constructor(readonly root: THREE.Object3D, meshes: THREE.Mesh[]) {
    this.worker = new Worker(new URL('./cleanup.worker.ts', import.meta.url), { type: 'module', name: 'stitch-mesh-cleanup' })
    this.worker.onmessage = (e: MessageEvent<{ type: string; id: number; message?: string }>): void => {
      const w = this.waiting.get(e.data.id)
      if (!w) return
      this.waiting.delete(e.data.id)
      if (e.data.type === 'error') w.reject(new Error(e.data.message))
      else w.resolve(e.data)
    }
    this.kept = meshes.map((mesh) => {
      const g = mesh.geometry
      return { mesh, index: g.index, position: g.getAttribute('position'), normal: g.getAttribute('normal') ?? undefined, tangent: g.getAttribute('tangent') ?? undefined }
    })
  }

  private ask<T>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.worker.postMessage({ ...msg, id }, transfer)
    })
  }

  static async open(root: THREE.Object3D): Promise<Cleaner> {
    const { meshes } = cleanableMeshes(root)
    if (!meshes.length) throw new Error('This model has no mesh the clean-up can change')
    const c = new Cleaner(root, meshes)
    const payload = c.kept.map((k) => {
      const pos = read(k.position)
      const index = k.index ? Uint32Array.from(k.index.array as ArrayLike<number>) : Uint32Array.from({ length: k.position.count }, (_, i) => i)
      return { pos, index }
    })
    const r = await c.ask<{ pieces: number[]; faces: number }>({ type: 'load', meshes: payload }, payload.flatMap((p) => [p.pos.buffer, p.index.buffer]))
    c.pieces = r.pieces
    c.faces = r.faces
    return c
  }

  /** Pieces with fewer faces than this share of the biggest piece's go: the face threshold. */
  minFaces(share: number): number {
    return share > 0 && this.pieces.length > 1 ? Math.ceil((this.pieces[0] ?? 0) * share) : 0
  }

  loose(share: number): { pieces: number; faces: number } {
    const min = this.minFaces(share)
    let pieces = 0
    let faces = 0
    for (const p of this.pieces) if (p < min) (pieces++, (faces += p))
    return { pieces, faces }
  }

  /** Runs the clean-up and puts the result in the meshes; a newer call makes an older one's answer go unused. */
  async run(opts: CleanOptions): Promise<{ removedPieces: number; removedFaces: number } | null> {
    const id = this.seq + 1
    const r = await this.ask<{ results: CleanResult[] }>({ type: 'clean', opts })
    if (id !== this.seq) return null
    this.peeking = null
    let removedPieces = 0
    let removedFaces = 0
    r.results.forEach((res, i) => {
      const k = this.kept[i]
      const g = k.mesh.geometry
      g.setIndex(new THREE.BufferAttribute(res.index, 1))
      g.setAttribute('position', new THREE.BufferAttribute(res.positions, 3))
      g.setAttribute('normal', new THREE.BufferAttribute(res.normals, 3))
      // tangents were for the old surface; the normal map works out its own without them
      if (g.getAttribute('tangent')) g.deleteAttribute('tangent')
      g.computeBoundingBox()
      g.computeBoundingSphere()
      removedPieces += res.removedPieces
      removedFaces += res.removedFaces
    })
    this.applied = opts.minFaces > 0 || opts.smooth > 0 ? opts : undefined
    return { removedPieces, removedFaces }
  }

  private peeking: { index: THREE.BufferAttribute | null; attrs: Record<string, THREE.BufferAttribute | THREE.InterleavedBufferAttribute> }[] | null = null

  /** Shows the original while held (on) and the clean-up again after; false when nothing changed. */
  peek(on: boolean): boolean {
    if (!this.applied || on === !!this.peeking) return false
    if (on) {
      this.peeking = this.kept.map((k) => ({ index: k.mesh.geometry.index, attrs: { ...k.mesh.geometry.attributes } }))
      this.kept.forEach((k) => this.restore(k))
    } else {
      const held = this.peeking ?? []
      held.forEach((p, i) => {
        const g = this.kept[i].mesh.geometry
        g.setIndex(p.index)
        for (const name of Object.keys(g.attributes)) if (!p.attrs[name]) g.deleteAttribute(name)
        for (const [name, a] of Object.entries(p.attrs)) g.setAttribute(name, a)
        g.computeBoundingBox()
        g.computeBoundingSphere()
      })
      this.peeking = null
    }
    return true
  }

  private restore(k: Kept): void {
    const g = k.mesh.geometry
    g.setIndex(k.index)
    g.setAttribute('position', k.position)
    if (k.normal) g.setAttribute('normal', k.normal)
    else g.deleteAttribute('normal')
    if (k.tangent) g.setAttribute('tangent', k.tangent)
    g.computeBoundingBox()
    g.computeBoundingSphere()
  }

  /** The model as it came. */
  reset(): void {
    this.seq++
    this.peeking = null
    for (const k of this.kept) this.restore(k)
    this.applied = undefined
  }

  /** Drops the vertices no triangle uses any more (after pieces went), from every attribute — before saving. */
  compact(): void {
    for (const { mesh } of this.kept) {
      const g = mesh.geometry
      if (!g.index) continue
      const idx = g.index.array as Uint32Array
      const count = g.getAttribute('position').count
      const remap = new Int32Array(count).fill(-1)
      let used = 0
      for (let i = 0; i < idx.length; i++) if (remap[idx[i]] === -1) remap[idx[i]] = used++
      if (used === count) continue
      for (const [name, attr] of Object.entries(g.attributes)) {
        const size = attr.itemSize
        const Ctor = (attr.array as unknown as { constructor: new (n: number) => THREE.TypedArray }).constructor
        const arr = new Ctor(used * size)
        const inter = (attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
        for (let v = 0; v < count; v++) {
          const to = remap[v]
          if (to < 0) continue
          for (let c = 0; c < size; c++) arr[to * size + c] = inter ? attr.getComponent(v, c) : (attr.array as THREE.TypedArray)[v * size + c]
        }
        g.setAttribute(name, new THREE.BufferAttribute(arr, size, attr.normalized))
      }
      const out = new Uint32Array(idx.length)
      for (let i = 0; i < idx.length; i++) out[i] = remap[idx[i]]
      g.setIndex(new THREE.BufferAttribute(out, 1))
    }
  }

  dispose(): void {
    this.worker.terminate()
    for (const w of this.waiting.values()) w.reject(new Error('Closed'))
    this.waiting.clear()
  }
}
