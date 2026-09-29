// Songs follow their render jobs (origin `{ type: 'music', id: <Song id> }`) with the music studio closed:
// `rendering` once ComfyUI works on it, `done` with the audio asset and its length when the file is in,
// `error` when it fails or is canceled. `sub: 'cover-art'` jobs set the song's cover art instead. A job
// that isn't the song's current take (`Song.jobId`, e.g. after "Try again") never touches it.
import type { Asset, GenJob } from '@shared/types'
import { db } from '../../store'
import { voiceAfterRender } from '../music/voice'

const isCover = (job: GenJob): boolean => job.origin?.sub === 'cover-art'

/** Status changes of a music job (called by the queue on every change; `done` comes through `musicJobDone`). */
export function musicJobChanged(job: GenJob): void {
  const o = job.origin
  if (o?.type !== 'music') return
  const song = db('songs').get(o.id)
  if (!song) return
  const failed = job.status === 'error' || job.status === 'canceled'
  if (isCover(job)) {
    // The old cover stays; only the spinner goes.
    if (failed && song.coverJobId === job.id) db('songs').put({ ...song, coverJobId: undefined, updatedAt: Date.now() })
    return
  }
  if (song.jobId && song.jobId !== job.id) return
  if (job.status === 'running' && (song.status !== 'rendering' || !song.jobId)) {
    db('songs').put({ ...song, status: 'rendering', jobId: job.id, error: undefined, updatedAt: Date.now() })
  } else if (failed && song.status !== 'done') {
    db('songs').put({ ...song, status: 'error', jobId: job.id, error: job.status === 'canceled' ? 'Canceled' : (job.error ?? 'The render failed'), updatedAt: Date.now() })
  }
}

/** A music job's files are in the library. */
export function musicJobDone(job: GenJob, assets: Asset[]): void {
  const o = job.origin
  if (o?.type !== 'music') return
  const song = db('songs').get(o.id)
  if (!song) return
  const now = Date.now()
  if (isCover(job)) {
    const image = assets.find((a) => a.kind === 'image')
    // A newer cover already rendering wins.
    if (!image || (song.coverJobId && song.coverJobId !== job.id)) return
    db('songs').put({ ...song, coverAssetId: image.id, coverJobId: undefined, updatedAt: now })
    return
  }
  if (song.jobId && song.jobId !== job.id) return
  const audio = assets.find((a) => a.kind === 'audio') ?? assets[0]
  const seed = job.seeds?.seed
  db('songs').put({
    ...song,
    status: 'done',
    error: undefined,
    jobId: job.id,
    assetId: audio.id,
    duration: audio.duration ?? song.duration,
    params: seed !== undefined ? { ...(song.params ?? {}), seed } : song.params,
    updatedAt: now
  })
  // The file shows under the song's title in the library (unless the job already named it).
  if (song.title && !job.label && audio.name !== song.title) db('assets').patch(audio.id, { name: song.title })
  // "+ Voice": sing it in the chosen MusicVoice (split vocals → Seed-VC → mix back; services/music/voice.ts).
  if (song.voiceId) voiceAfterRender(song.id)
}
