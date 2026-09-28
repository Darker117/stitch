// Single frames of a clip for the Studio's Extend (ffmpeg): the frame a continuation starts from,
// cached as PNGs next to the story frames under the library's `.frames`.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ID } from '@shared/types'
import { handle } from '../ipc'
import { getSettings } from '../settings'
import { db } from '../store'
import { probeMedia } from './assets'
import { detectFfmpeg } from './system'

function runFfmpeg(ffmpeg: string, args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const p = spawn(ffmpeg, ['-y', '-hide_banner', '-nostdin', '-v', 'error', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr!.setEncoding('utf8')
    p.stderr!.on('data', (c: string) => (err = (err + c).slice(-2000)))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolvePromise() : reject(new Error(err.trim().split(/\r?\n/).slice(-3).join('\n') || `ffmpeg exited with code ${code}`))))
  })
}

const probes = new Map<string, Promise<{ fps: number; duration: number }>>()

/** Frame rate and length of a clip (per file version). */
function timing(path: string, key: string, fallback?: number): Promise<{ fps: number; duration: number }> {
  let p = probes.get(key)
  if (!p) {
    p = probeMedia(path).then((m) => ({ fps: m.fps && m.fps > 1 && m.fps < 241 ? m.fps : 24, duration: m.duration ?? fallback ?? 0 }))
    probes.set(key, p)
    void p.catch(() => probes.delete(key))
  }
  return p
}

const inflight = new Map<string, Promise<{ path: string; time: number; fps: number }>>()

/**
 * The frame on screen at source time `time`: frame ⌊time·fps⌋, returned with its exact start time so a
 * continuation can cut the clip right after it. Times at or past the end give the very last frame.
 */
export async function frameAt(assetId: ID, time: number): Promise<{ path: string; time: number; fps: number }> {
  const asset = db('assets').get(assetId)
  if (!asset || asset.kind !== 'video' || !existsSync(asset.path)) throw new Error('That clip is gone')
  const version = Math.round(statSync(asset.path).mtimeMs)
  const { fps, duration } = await timing(asset.path, `${asset.id}-${version}`, asset.duration)
  const frames = Math.max(1, Math.floor(duration * fps + 1e-3))
  const last = !Number.isFinite(time) || time < 0 || time >= duration - 0.5 / fps
  const k = last ? frames - 1 : Math.max(0, Math.min(frames - 1, Math.floor(time * fps + 1e-3)))
  const dir = join(getSettings().libraryDir, '.frames')
  const file = join(dir, `${asset.id}-${version}-${last ? 'end' : `f${k}`}.png`)
  const result = { path: file, time: k / fps, fps }
  if (existsSync(file)) return result
  const running = inflight.get(file)
  if (running) return running
  const job = (async () => {
    const ffmpeg = await detectFfmpeg()
    if (!ffmpeg) throw new Error('ffmpeg was not found. Install it (winget install Gyan.FFmpeg) or set its path in Settings.')
    mkdirSync(dir, { recursive: true })
    const tmp = `${file}.part.png`
    if (!last) {
      // Accurate seek lands on the first frame at or after the time: aim a quarter frame early.
      const at = Math.max(0, (k - 0.25) / fps)
      await runFfmpeg(ffmpeg, ['-ss', at.toFixed(4), '-i', asset.path, '-an', '-frames:v', '1', '-f', 'image2', '-c:v', 'png', tmp]).catch(() => {})
    }
    if (!existsSync(tmp)) {
      // The last frame (or a seek past the end): decode the final second and keep the last image.
      await runFfmpeg(ffmpeg, ['-sseof', '-1', '-i', asset.path, '-an', '-update', '1', '-f', 'image2', '-c:v', 'png', tmp])
    }
    if (!existsSync(tmp)) throw new Error('Could not read that frame')
    renameSync(tmp, file)
    return result
  })().finally(() => inflight.delete(file))
  inflight.set(file, job)
  return job
}

export function registerStudioFrames(): void {
  handle('editor:frameAt', (assetId, time) => frameAt(assetId, time))
}
