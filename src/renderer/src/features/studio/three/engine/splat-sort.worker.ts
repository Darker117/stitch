// Sorts a splat's Gaussians for the view while the viewer keeps drawing (`engine/splat.ts`). The order array goes back and
// forth with each request, so orbiting allocates nothing.
import { SplatSorter } from './splat-data'

let sorter: SplatSorter | null = null

self.onmessage = (e: MessageEvent<{ positions?: Float32Array; a?: number; b?: number; c?: number; order?: Uint32Array }>): void => {
  const { positions, a, b, c, order } = e.data
  if (positions) sorter = new SplatSorter(positions)
  if (!sorter || !order) return
  sorter.sort(a!, b!, c!, order)
  ;(self as unknown as Worker).postMessage({ order }, [order.buffer])
}
