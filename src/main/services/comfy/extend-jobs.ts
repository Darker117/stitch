// Extending a clip from Generate: the clip's last frame (to start on) and its end as the reference clip — the last
// `REF_TAIL` seconds at most `REF_TAIL_HEIGHT` high, as long scenes do, since a whole clip at full size stalls the
// reference models (`gen:extendPrep`) — and, once the continuation is in, the two joined into the longer video
// (`extendJobDone`), so it's made with the window closed too.
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync } from 'node:fs'
import type { Asset, GenJob, ID } from '@shared/types'
import { joinFilter, REF_TAIL, REF_TAIL_HEIGHT, SCENE_FPS, SEGMENT_MIN } from '@shared/long-scene'
import { handle } from '../../ipc'
import { db } from '../../store'
import { lastFrame } from '../story-frames'
import { hasSoundtrack, newAssetPath, registerAsset } from '../assets'
import { needFfmpeg } from '../music/ffmpeg'

const even = (n: number | undefined, d: number): number => Math.max(2, Math.round((n ?? d) / 2) * 2)

function ffmpegRun(ffmpeg: string, args: string[], what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => (err = (err + String(d)).slice(-2000)))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg couldn’t ${what}: ${err.trim().split('\n').pop() ?? code}`))))
  })
}

const clipOf = (id: ID): Asset => {
  const clip = db('assets').get(id)
  if (!clip || clip.kind !== 'video' || !existsSync(clip.path)) throw new Error('That clip is gone from the library')
  return clip
}

/** What a continuation of the clip starts from: its last frame, and its end (with its sound) as the reference clip when it's long enough to be one. */
async function extendPrep(id: ID): Promise<{ frame: ID; ref?: ID; seconds: number }> {
  const clip = clipOf(id)
  const base = clip.name.replace(/\.[a-z0-9]+$/i, '')
  const png = await lastFrame(id)
  const f = newAssetPath('image', '.png', `${base} · last frame`)
  copyFileSync(png, f.path)
  const frame = await registerAsset(f.id, f.path, 'image', { name: `${base} · last frame`, source: 'edited', projectId: clip.projectId, characterIds: clip.characterIds, params: { extendOf: id } })
  const duration = clip.duration ?? 0
  if (duration < SEGMENT_MIN) return { frame: frame.id, seconds: 0 }
  const secs = Math.min(REF_TAIL, Math.max(SEGMENT_MIN, duration - 0.05))
  const ffmpeg = await needFfmpeg()
  const r = newAssetPath('video', '.mp4', `${base} · end`)
  await ffmpegRun(ffmpeg, ['-y', '-loglevel', 'error', '-sseof', `-${secs.toFixed(3)}`, '-i', clip.path, '-vf', `scale=-2:'min(${REF_TAIL_HEIGHT},ih)':flags=lanczos,fps=${SCENE_FPS}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', r.path], 'cut the end of the clip')
  const ref = await registerAsset(r.id, r.path, 'video', { name: `${base} · end`, source: 'edited', projectId: clip.projectId, characterIds: clip.characterIds, params: { extendOf: id } })
  return { frame: frame.id, ref: ref.id, seconds: Math.round(secs * 10) / 10 }
}

/**
 * A continuation is in (`params.extendOf` = the clip it continues): the clip and it joined into one video — its first
 * frame (the clip's last, repeated) and that moment's sound dropped, as long scenes join theirs. The joined video, for
 * the job's results.
 */
export async function extendJobDone(job: GenJob, assets: Asset[]): Promise<Asset | undefined> {
  const origId = typeof job.params.extendOf === 'string' ? job.params.extendOf : undefined
  const next = assets.find((a) => a.kind === 'video')
  if (!origId || !next) return undefined
  const orig = clipOf(origId)
  const ok = [orig, next]
  const ffmpeg = await needFfmpeg()
  const audio = await Promise.all(ok.map((c) => hasSoundtrack(c.path)))
  const w = even(orig.width, 1280)
  const h = even(orig.height, 720)
  const filter = joinFilter(ok.map((c, i) => ({ duration: c.duration, audio: audio[i] !== false })), w, h)
  const name = `${orig.name.replace(/\.[a-z0-9]+$/i, '').replace(/ \(extended\)$/, '')} (extended)`
  const { id, path } = newAssetPath('video', '.mp4', name)
  await ffmpegRun(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', ...ok.flatMap((c) => ['-i', c.path]), '-filter_complex', filter, '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path], 'join the clips')
  return registerAsset(id, path, 'video', {
    name,
    source: 'edited',
    prompt: next.prompt,
    origin: job.origin,
    projectId: orig.projectId ?? next.projectId,
    characterIds: [...new Set([...(orig.characterIds ?? []), ...(next.characterIds ?? [])])],
    params: { extendOf: orig.id, clips: ok.map((c) => c.id) }
  })
}

export function registerExtend(): void {
  handle('gen:extendPrep', (id) => extendPrep(id))
}
