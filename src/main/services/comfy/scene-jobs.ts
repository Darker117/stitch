// Long scenes in main (`@shared/long-scene`): each clip's render reports here (origin `{ type: 'scene', id, sub:
// <index> }`). Its clip is recorded and the next clip starts on that clip's exact last frame with the clip itself as
// <Video 1>; a clip that fails is tried once more by itself, then the scene waits (Continue). After the last clip they
// are joined into one video — each continuation's first frame (the frame before it, again) left out, sizes and sound
// evened out — which goes to the end of the scene's timeline. All of it runs with the window closed; a scene a restart
// interrupted carries on by itself when its clip finished meanwhile, else waits for Continue.
import { copyFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { nanoid } from 'nanoid'
import type { Asset, GenJob, GenRequest, ID, Timeline } from '@shared/types'
import { joinFilter, REF_TAIL, REF_TAIL_HEIGHT, SCENE_FPS, SEGMENT_MIN, type LongScene, type SceneSegment } from '@shared/long-scene'
import { handle } from '../../ipc'
import { db } from '../../store'
import { lastFrame } from '../story-frames'
import { hasSoundtrack, newAssetPath, registerAsset, removeAssetsNow } from '../assets'
import { needFfmpeg } from '../music/ffmpeg'
import { cancelWhere, listJobs, submit } from './jobs'

const get = (id: ID): LongScene | undefined => db('longScenes').get(id) ?? undefined
const save = (s: LongScene): LongScene => db('longScenes').put({ ...s, updatedAt: Date.now() })
const withSegment = (s: LongScene, k: number, patch: Partial<SceneSegment>): LongScene => ({ ...s, segments: s.segments.map((x) => (x.index === k ? { ...x, ...patch } : x)) })
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))
/** Scenes being moved on right now (a clip's hook and a Continue can't both start the next one). */
const busy = new Set<ID>()

/** A clip of a scene is in: record it, then the next clip — or the join after the last. */
export function sceneJobDone(job: GenJob, assets: Asset[]): void {
  const o = job.origin
  if (o?.type !== 'scene') return
  const clip = assets.find((a) => a.kind === 'video')
  if (!clip) return
  const k = Number(o.sub)
  const scene = get(o.id)
  if (!scene || !scene.segments[k]) return
  const ref = scene.segments[k].refId
  save(withSegment(scene, k, { status: 'done', clipId: clip.id, jobId: job.id, error: undefined, refId: undefined }))
  // the clip before's end was only for this render
  if (ref) removeAssetsNow([ref], true)
  void carryOn(o.id)
}

/** A clip's render failed or was stopped: one more try by itself, else the scene waits. */
export function sceneJobChanged(job: GenJob): void {
  const o = job.origin
  if (o?.type !== 'scene' || (job.status !== 'error' && job.status !== 'canceled') || job.next) return
  const k = Number(o.sub)
  const scene = get(o.id)
  const seg = scene?.segments[k]
  if (!scene || !seg || seg.status === 'done' || scene.status === 'stopped') return
  // an older render of this clip (one replaced by a retry) says nothing about it
  if (seg.jobId && seg.jobId !== job.id && !job.prev) return
  if (job.status === 'canceled') {
    save({ ...withSegment(scene, k, { status: 'stopped' }), status: 'stopped' })
    return
  }
  const error = job.error ?? 'The render failed'
  if (k > 0 && seg.request && (seg.tries ?? 1) < 2) {
    save(withSegment(scene, k, { error }))
    void begin(scene.id, k).catch((err) => pause(scene.id, k, message(err)))
    return
  }
  pause(scene.id, k, error)
}

function pause(id: ID, k: number, error: string): void {
  const s = get(id)
  if (s) save({ ...withSegment(s, k, { status: 'failed', error }), status: 'paused', error })
}

/** The scene's next step: the first clip not done yet (after the first: started here), or the join. */
async function carryOn(id: ID): Promise<void> {
  if (busy.has(id)) return
  busy.add(id)
  try {
    const s = get(id)
    if (!s || s.status === 'stopped' || s.status === 'done') return
    const k = s.segments.findIndex((x) => x.status !== 'done')
    if (k < 0) return await join(id)
    const seg = s.segments[k]
    if (seg.status === 'rendering' && seg.jobId && live(seg.jobId)) return
    if (k === 0) return pause(id, 0, 'The first clip has to be made again — Continue makes it.')
    await begin(id, k)
  } catch (err) {
    const s = get(id)
    if (s) pause(id, Math.max(0, s.segments.findIndex((x) => x.status !== 'done')), message(err))
  } finally {
    busy.delete(id)
  }
}

const live = (jobId: ID): boolean => listJobs().some((j) => j.id === jobId && (j.status === 'queued' || j.status === 'running'))

/** Start clip `k` (after the first) on the clip before: its last frame to start on, the clip itself as <Video 1>. */
async function begin(id: ID, k: number): Promise<void> {
  const s = get(id)
  const seg = s?.segments[k]
  const before = s?.segments[k - 1]
  if (!s || !seg || !before) return
  if (!seg.request) throw new Error('This clip has no render to start')
  const clip = before.clipId ? db('assets').get(before.clipId) : undefined
  if (!clip || !existsSync(clip.path)) throw new Error(`Clip ${k} is gone from the library`)
  // a retry starts on the frame it took last time while the clip before is the same one
  const kept = seg.frameId && seg.frameOf === clip.id ? db('assets').get(seg.frameId) : undefined
  const frame = kept && existsSync(kept.path) ? kept : await saveFrame(s, k, await lastFrame(clip.id))
  const params: Record<string, unknown> = { ...seg.request.params, firstFrame: frame.id }
  const images = (Array.isArray(params.images) ? params.images : []).filter((x): x is string => typeof x === 'string' && !!db('assets').get(x))
  params.images = images.length ? images : [frame.id]
  let ref: Asset | undefined
  if ((clip.duration ?? SEGMENT_MIN) >= SEGMENT_MIN) {
    const had = seg.refId && seg.frameOf === clip.id ? db('assets').get(seg.refId) : undefined
    ref = had && existsSync(had.path) ? had : await tailOf(s, k, clip).catch((err) => (console.warn('[scenes] the end of clip', k, 'couldn’t be cut — the whole clip is the reference', err), undefined))
    params.refVideo = ref?.id ?? clip.id
  }
  const req: GenRequest = { ...seg.request, params, origin: { type: 'scene', id: s.id, sub: String(k) } }
  const [job] = submit(req)
  const now = get(id) ?? s
  save({ ...withSegment(now, k, { status: 'rendering', jobId: job?.id, frameId: frame.id, frameOf: clip.id, refId: ref?.id, tries: (seg.tries ?? 0) + 1 }), status: 'rendering', error: undefined })
}

/** The clip before's last `REF_TAIL` seconds, at most `REF_TAIL_HEIGHT` high, with its sound: the next clip's <Video 1>. */
async function tailOf(s: LongScene, k: number, clip: Asset): Promise<Asset> {
  const ffmpeg = await needFfmpeg()
  const name = `${s.title} · end of clip ${k}`
  const { id, path } = newAssetPath('video', '.mp4', name)
  const secs = Math.min(REF_TAIL, Math.max(SEGMENT_MIN, (clip.duration ?? REF_TAIL) - 0.05))
  await ffmpegRun(ffmpeg, ['-y', '-loglevel', 'error', '-sseof', `-${secs.toFixed(3)}`, '-i', clip.path, '-vf', `scale=-2:'min(${REF_TAIL_HEIGHT},ih)':flags=lanczos,fps=${SCENE_FPS}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path], 'cut the end of the clip')
  return registerAsset(id, path, 'video', { name, source: 'edited', origin: { type: 'scene', id: s.id, sub: `ref:${k}` }, projectId: s.projectId })
}

/** The frame a clip starts on, as a picture in the scene's stack. */
async function saveFrame(s: LongScene, k: number, png: string): Promise<Asset> {
  const name = `${s.title} · start of clip ${k + 1}`
  const { id, path } = newAssetPath('image', '.png', name)
  copyFileSync(png, path)
  return registerAsset(id, path, 'image', { name, source: 'edited', origin: { type: 'scene', id: s.id, sub: `frame:${k}` }, projectId: s.projectId })
}

function ffmpegRun(ffmpeg: string, args: string[], what = 'join the clips'): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => (err = (err + String(d)).slice(-2000)))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg couldn’t ${what}: ${err.trim().split('\n').pop() ?? code}`))))
  })
}

const even = (n: number | undefined, d: number): number => Math.max(2, Math.round((n ?? d) / 2) * 2)


/** Join the clips into one video, then put it on the timeline. */
async function join(id: ID): Promise<void> {
  let s = get(id)
  if (!s) return
  s = save({ ...s, status: 'stitching', error: undefined })
  const clips = s.segments.map((x) => (x.clipId ? db('assets').get(x.clipId) : undefined))
  const gone = clips.findIndex((c) => !c || !existsSync(c.path))
  if (gone >= 0) {
    save({ ...withSegment(s, gone, { status: 'failed', error: 'Its clip is gone from the library', clipId: undefined }), status: 'paused', error: `Clip ${gone + 1} is gone — Continue makes it again` })
    return
  }
  const ok = clips as Asset[]
  try {
    const ffmpeg = await needFfmpeg()
    const audio = await Promise.all(ok.map((c) => hasSoundtrack(c.path)))
    const w = even(ok[0].width, 1280)
    const h = even(ok[0].height, 720)
    const filter = joinFilter(ok.map((c, i) => ({ duration: c.duration, audio: audio[i] !== false })), w, h)
    const { id: assetId, path } = newAssetPath('video', '.mp4', s.title)
    await ffmpegRun(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...ok.flatMap((c) => ['-i', c.path]), '-filter_complex', filter, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path])
    const joined = await registerAsset(assetId, path, 'video', {
      name: s.title,
      source: 'edited',
      prompt: s.prompt,
      origin: { type: 'scene', id: s.id, sub: 'joined' },
      projectId: s.projectId,
      characterIds: s.characterIds.length ? s.characterIds : undefined,
      params: { scene: s.id, clips: ok.map((c) => c.id) }
    })
    const now = get(id) ?? s
    const placed = now.place && now.timelineId && !now.placed ? place(now.timelineId, joined) : !!now.placed
    save({ ...now, status: 'done', joinedId: joined.id, placed, error: undefined })
  } catch (err) {
    const now = get(id) ?? s
    save({ ...now, status: 'paused', error: message(err) })
  }
}

/** The joined scene at the end of the timeline's first video track (a FilmCraft timeline takes it in from its doc). */
function place(timelineId: ID, a: Asset): boolean {
  const tl = db('timelines').get(timelineId) as Timeline | undefined
  if (!tl) return false
  const tracks = [...tl.tracks]
  let track = tracks.find((t) => t.kind === 'video')
  if (!track) {
    track = { id: nanoid(10), kind: 'video', name: 'V1', muted: false, locked: false, hidden: false }
    tracks.unshift(track)
  }
  const end = Math.max(0, ...tl.clips.filter((c) => c.trackId === track!.id).map((c) => c.start + (c.out - c.in)))
  const clip = { id: nanoid(10), assetId: a.id, trackId: track.id, start: end, in: 0, out: a.duration ?? 0, volume: 1 }
  db('timelines').put({ ...tl, tracks, clips: [...tl.clips, clip], updatedAt: Date.now() })
  return true
}

/** At startup: scenes a restart interrupted carry on if their clip came in meanwhile, else wait for Continue. */
export function settleScenes(job: (id: ID) => GenJob | undefined): void {
  for (const s of db('longScenes').list()) {
    if (s.status === 'stitching') {
      void join(s.id)
      continue
    }
    if (s.status !== 'rendering') continue
    const k = s.segments.findIndex((x) => x.status !== 'done')
    if (k < 0) {
      void join(s.id)
      continue
    }
    const seg = s.segments[k]
    const j = seg.jobId ? job(seg.jobId) : undefined
    if (j && (j.status === 'queued' || j.status === 'running')) continue
    if (j?.status === 'done') {
      const clip = j.outputs.map((x) => db('assets').get(x)).find((a) => a?.kind === 'video')
      if (clip) {
        save(withSegment(s, k, { status: 'done', clipId: clip.id }))
        void carryOn(s.id)
        continue
      }
    }
    save({ ...withSegment(s, k, { status: 'failed', error: 'Interrupted by a restart' }), status: 'paused', error: 'Interrupted by a restart — Continue carries on' })
  }
}

export function registerScenes(): void {
  // Continue a scene that waits: the clip that failed (after the first) is made again, or the join runs again.
  handle('scene:continue', async (id) => {
    const s = get(id)
    if (!s) throw new Error('That scene is gone')
    const k = s.segments.findIndex((x) => x.status !== 'done')
    if (k === 0) return { first: true }
    save({ ...s, status: 'rendering', error: undefined, ...(k > 0 ? { segments: s.segments.map((x) => (x.index === k ? { ...x, tries: 0, status: 'waiting' } : x)) } : {}) })
    void carryOn(id)
    return { first: false }
  })
  handle('scene:stop', async (id) => {
    const s = get(id)
    if (!s) return
    // the clip being made stops with it (its job's canceled event finds the scene stopped and says nothing)
    save({ ...s, status: 'stopped', segments: s.segments.map((x) => (x.status === 'rendering' ? { ...x, status: 'stopped' } : x)) })
    await cancelWhere({ type: 'scene', id })
  })
  handle('scene:join', async (id) => {
    if (!get(id)) throw new Error('That scene is gone')
    await join(id)
  })
}
