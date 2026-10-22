// The quick clean-up off the UI thread: each mesh's topology is built once (welding, pieces, neighbours) and kept,
// so moving a slider only runs the clean-up itself.
import { buildTopology, cleanMesh, type CleanOptions, type Topology } from './cleanup'

type In =
  | { type: 'load'; id: number; meshes: { pos: Float32Array; index: Uint32Array }[] }
  | { type: 'clean'; id: number; opts: CleanOptions }
  | { type: 'drop' }

let meshes: { pos: Float32Array; index: Uint32Array; topo: Topology }[] = []

self.onmessage = (e: MessageEvent<In>): void => {
  const m = e.data
  try {
    if (m.type === 'drop') {
      meshes = []
      return
    }
    if (m.type === 'load') {
      meshes = m.meshes.map((x) => ({ ...x, topo: buildTopology(x.pos, x.index) }))
      // every piece's size, biggest first (the panel turns its slider into "N pieces, M faces")
      const pieces = meshes.flatMap((x) => Array.from(x.topo.compFaces)).sort((a, b) => b - a)
      self.postMessage({ type: 'loaded', id: m.id, pieces, faces: meshes.reduce((n, x) => n + x.index.length / 3, 0) })
      return
    }
    const results = meshes.map((x) => cleanMesh(x.pos, x.index, x.topo, m.opts))
    const transfer = results.flatMap((r) => [r.index.buffer, r.positions.buffer, r.normals.buffer])
    self.postMessage({ type: 'cleaned', id: m.id, results }, { transfer })
  } catch (err) {
    self.postMessage({ type: 'error', id: 'id' in m ? m.id : 0, message: err instanceof Error ? err.message : String(err) })
  }
}
