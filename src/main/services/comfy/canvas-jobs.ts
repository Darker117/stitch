// Infinite canvas renders in main (`@shared/canvas`): a node's job (origin `{ type: 'canvas', id: <canvas>, sub:
// <node> }`) lands on its node when it's done — its results join the node's stack and the newest becomes the main one —
// and a failed or stopped one marks the node, with the canvas closed too. The editor merges these result fields into
// what it shows (`resultAt`), so nothing it was doing meanwhile is lost.
import type { Asset, GenJob, ID } from '@shared/types'
import { withFailure, withResults, type CanvasDoc, type CanvasNode } from '@shared/canvas'
import { db } from '../../store'

function patchNode(canvasId: ID, nodeId: ID, fn: (n: CanvasNode) => CanvasNode): void {
  const doc = db('canvases').get(canvasId) as CanvasDoc | null
  if (!doc) return
  const k = doc.nodes.findIndex((n) => n.id === nodeId)
  if (k < 0) return
  const next = fn(doc.nodes[k])
  if (next === doc.nodes[k]) return
  const nodes = [...doc.nodes]
  nodes[k] = next
  // The newest picture or clip becomes the projects page's cover while the canvas has none of its own choosing.
  const cover = next.data.assetId && (next.type === 'image' || next.type === 'video') ? next.data.assetId : doc.coverAssetId
  db('canvases').put({ ...doc, nodes, coverAssetId: cover, updatedAt: Date.now() })
}

/** A node's render is in. `assets` = what it made (a joined clip for Video Extend). */
export function canvasJobDone(job: GenJob, assets: Asset[], root: ID = job.id): void {
  const o = job.origin
  if (o?.type !== 'canvas' || !o.sub) return
  const media = assets.filter((a) => a.kind === 'image' || a.kind === 'video' || a.kind === 'audio')
  if (!media.length) return
  patchNode(o.id, o.sub, (n) => {
    // A render the node no longer waits for (it was started again, or cleared) still lands in its stack.
    // The node keeps the id it submitted: a chain's first job (a render that went on in a follow-up ends on another).
    const id = n.data.run?.jobIds.includes(job.id) ? job.id : root
    const live = !!n.data.run?.jobIds.includes(id)
    const r = withResults(n, media.map((a) => a.id), id)
    return live ? r : { ...r, data: { ...r.data, run: n.data.run, assetId: n.data.assetId ?? media[0].id } }
  })
}

/** A node's render failed or was stopped (the last step of its chain). */
export function canvasJobChanged(job: GenJob, root: ID = job.id): void {
  const o = job.origin
  if (o?.type !== 'canvas' || !o.sub) return
  if ((job.status !== 'error' && job.status !== 'canceled') || job.next) return
  patchNode(o.id, o.sub, (n) => {
    const id = n.data.run?.jobIds.includes(job.id) ? job.id : root
    return withFailure(n, id, job.status === 'canceled' ? undefined : (job.error ?? 'The render failed'))
  })
}
