// The Director's renders land on their production even with the Studio closed (origin `{ type: 'production', id,
// sub }`): `key:<shotId>` = a shot's keyframe, `clip:<shotId>` = its clip (the keyframe it started on is the job
// before it in the chain), `ref:<refId>:<view>` = one view of a reference sheet. Every request carries
// `params.productionRun` = the run it belongs to (`Shot.jobs.at` / `RefSheet.pending.at`): a job from an older run
// never touches the production.
import type { Production, RefSheet, Shot } from '@shared/production'
import type { Asset, GenJob, ID } from '@shared/types'
import { LIP_SYNC_RECIPE } from '@shared/video-quality'
import { db } from '../../store'

type Sub = { kind: 'key' | 'clip'; shotId: ID } | { kind: 'ref'; refId: ID; view: string }

function parse(sub: string | undefined): Sub | undefined {
  if (!sub) return undefined
  const [kind, a, b] = sub.split(':')
  if ((kind === 'key' || kind === 'clip') && a) return { kind, shotId: a }
  if (kind === 'ref' && a && b) return { kind, refId: a, view: b }
  return undefined
}

const runOf = (job: GenJob): number | undefined => (typeof job.params.productionRun === 'number' ? job.params.productionRun : undefined)

/**
 * A picture-check take (`take:<id>:<part>`): the window's check run approves it onto its shot or sheet itself — this
 * hook leaves it alone, and after a restart (the run is gone with the window) nothing waits for it any more.
 */
export const isTake = (job: GenJob): boolean => job.origin?.type === 'production' && !!job.origin.sub?.startsWith('take:')

function patchShot(p: Production, id: ID, fn: (s: Shot) => Shot): Production {
  return { ...p, shots: p.shots.map((s) => (s.id === id ? fn(s) : s)), updatedAt: Date.now() }
}

function patchRef(p: Production, id: ID, fn: (r: RefSheet) => RefSheet): Production {
  return { ...p, refs: p.refs.map((r) => (r.id === id ? fn(r) : r)), updatedAt: Date.now() }
}

/**
 * The keyframe a shot's chain painted before its clip (`before` = the job before the clip): its picture, when that
 * job really was this shot's keyframe and it's in the library — a clip that fails or is canceled keeps it, so a retry
 * only renders the clip again.
 */
function chainKeyframe(before: GenJob | undefined, shotId: ID): ID | undefined {
  if (!before || before.status !== 'done' || before.origin?.sub !== `key:${shotId}`) return undefined
  return before.outputs.find((id) => db('assets').get(id)?.kind === 'image')
}

/** A production job's status changed: a failed or canceled render marks its shot / sheet view. */
export function productionJobChanged(job: GenJob, before?: GenJob): void {
  const o = job.origin
  if (o?.type !== 'production' || (job.status !== 'error' && job.status !== 'canceled')) return
  // A lip-sync pass that failed leaves the clip it was given as the shot's (its `fallback` lands it): no error here.
  if (job.status === 'error' && job.recipeId === LIP_SYNC_RECIPE) return
  const p = db('productions').get(o.id)
  const sub = parse(o.sub)
  if (!p || !sub) return
  const run = runOf(job)
  const error = job.status === 'canceled' ? 'Canceled' : (job.error ?? 'The render failed')
  if (sub.kind === 'ref') {
    const ref = p.refs.find((r) => r.id === sub.refId)
    if (!ref?.pending || ref.pending.at !== run) return
    const jobs = { ...ref.pending.jobs } as Record<string, ID>
    delete jobs[sub.view]
    db('productions').put(patchRef(p, ref.id, (r) => ({ ...r, pending: Object.keys(jobs).length ? { ...r.pending!, jobs } : undefined, error: `${sub.view}: ${error}` })))
    return
  }
  const shot = p.shots.find((s) => s.id === sub.shotId)
  if (!shot?.jobs || shot.jobs.at !== run) return
  // Canceled: back to where it was; failed: say why.
  const key = sub.kind === 'clip' ? chainKeyframe(before, shot.id) : undefined
  const kept = key ? { keyframeAssetId: key } : {}
  if (job.status === 'canceled') db('productions').put(patchShot(p, shot.id, (s) => ({ ...s, ...kept, status: s.clipAssetId ? 'done' : 'planned', error: undefined, jobs: undefined })))
  else db('productions').put(patchShot(p, shot.id, (s) => ({ ...s, ...kept, status: 'error', error, jobs: undefined })))
}

/**
 * At startup: shots and sheet views still waiting on renders that are gone — closed out as interrupted because Stitch
 * quit before ComfyUI had them (that path is silent), finished or canceled without the production hearing, or pruned —
 * stop waiting, so a run never waits hours on them and they can be rendered again. `jobOf` = the job, if known.
 */
export function releaseStuckShots(jobOf: (id: ID) => GenJob | undefined): number {
  // A chain (keyframe → repaint → clip) is still going while any job in it is queued or running — a picture-check take
  // never is: the run that would approve it didn't survive the restart.
  const going = (id: ID | undefined): boolean => {
    for (let i = 0; i < 8 && id; i++) {
      const j = jobOf(id)
      if (!j || isTake(j)) return false
      if (j.status === 'queued' || j.status === 'running') return true
      if (j.status !== 'done') return false
      id = j.next
    }
    return false
  }
  // The keyframe a chain finished before it stopped (its clip never came): the shot keeps it.
  const keyframeOf = (id: ID | undefined, shotId: ID): ID | undefined => {
    let found: ID | undefined
    for (let i = 0; i < 8 && id; i++) {
      const j = jobOf(id)
      if (!j) break
      const pic = chainKeyframe(j, shotId)
      if (pic) found = pic
      id = j.next
    }
    return found
  }
  let n = 0
  for (const p of db('productions').list()) {
    let changed = false
    const shots = p.shots.map((s) => {
      if (s.status !== 'rendering' || going(s.jobs?.keyframe) || going(s.jobs?.clip)) return s
      changed = true
      n++
      const key = keyframeOf(s.jobs?.keyframe, s.id)
      return { ...s, ...(key ? { keyframeAssetId: key } : {}), status: s.clipAssetId ? ('done' as const) : ('planned' as const), jobs: undefined }
    })
    const refs = p.refs.map((r) => {
      if (!r.pending || Object.values(r.pending.jobs ?? {}).some((id) => going(id as ID))) return r
      changed = true
      return { ...r, pending: undefined }
    })
    if (changed) db('productions').put({ ...p, shots, refs, updatedAt: Date.now() }, true)
  }
  return n
}

/**
 * A production job's files are in the library. `before` = the picture of the job before it in its chain (a clip's
 * keyframe, after any repaint).
 */
export function productionJobDone(job: GenJob, assets: Asset[], before?: ID): void {
  const o = job.origin
  if (o?.type !== 'production') return
  const p = db('productions').get(o.id)
  const sub = parse(o.sub)
  if (!p || !sub) return
  const run = runOf(job)
  if (sub.kind === 'ref') {
    const ref = p.refs.find((r) => r.id === sub.refId)
    const pic = assets.find((a) => a.kind === 'image') ?? assets[0]
    if (!ref || !pic || (ref.pending && ref.pending.at !== run)) return
    const jobs = { ...(ref.pending?.jobs ?? {}) } as Record<string, ID>
    delete jobs[sub.view]
    db('productions').put(patchRef(p, ref.id, (r) => ({ ...r, views: { ...r.views, [sub.view]: pic.id }, pending: Object.keys(jobs).length ? { ...r.pending!, jobs } : undefined, error: undefined })))
    return
  }
  const shot = p.shots.find((s) => s.id === sub.shotId)
  if (!shot || (shot.jobs && shot.jobs.at !== run)) return
  if (sub.kind === 'key') {
    const pic = assets.find((a) => a.kind === 'image')
    if (!pic) return
    db('productions').put(patchShot(p, shot.id, (s) => ({ ...s, keyframeAssetId: pic.id, status: s.clipAssetId ? 'done' : 'planned', jobs: undefined, error: undefined })))
    return
  }
  const clip = assets.find((a) => a.kind === 'video')
  if (!clip) return
  db('productions').put(patchShot(p, shot.id, (s) => ({ ...s, clipAssetId: clip.id, ...(before ? { keyframeAssetId: before } : {}), status: 'done', jobs: undefined, error: undefined })))
}
