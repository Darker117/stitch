// Frame helpers for story clips (ffmpeg): the last frame of a clip, so the next shot in the same place
// can start exactly where it ended, and burning speech / thought bubbles (full-frame transparent PNGs
// drawn by the renderer, each shown for its time range) into a copy of a still or a clip for export.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { Asset, ID } from '@shared/types'
import { handle } from '../ipc'
import { getSettings } from '../settings'
import { db } from '../store'
import { newAssetPath, probeMedia, registerAsset } from './assets'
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

async function needFfmpeg(): Promise<string> {
  const ffmpeg = await detectFfmpeg()
  if (!ffmpeg) throw new Error('ffmpeg was not found. Install it (winget install Gyan.FFmpeg) or set its path in Settings.')
  return ffmpeg
}

const inflight = new Map<string, Promise<string>>()

/** The clip's very last frame as a PNG (cached under the library's `.frames`). */
export function lastFrame(assetId: ID): Promise<string> {
  const asset = db('assets').get(assetId)
  if (!asset || asset.kind !== 'video' || !existsSync(asset.path)) return Promise.reject(new Error('That clip is gone'))
  const dir = join(getSettings().libraryDir, '.frames')
  const file = join(dir, `${asset.id}-${Math.round(statSync(asset.path).mtimeMs)}-last.png`)
  if (existsSync(file)) return Promise.resolve(file)
  const running = inflight.get(file)
  if (running) return running
  const job = (async () => {
    const ffmpeg = await needFfmpeg()
    mkdirSync(dir, { recursive: true })
    const tmp = `${file}.part.png`
    // Decode the last second and keep overwriting one image: what's left is the final frame.
    await runFfmpeg(ffmpeg, ['-sseof', '-1', '-i', asset.path, '-an', '-update', '1', '-f', 'image2', '-c:v', 'png', tmp])
    if (!existsSync(tmp)) throw new Error('Could not read the last frame')
    renameSync(tmp, file)
    return file
  })().finally(() => inflight.delete(file))
  inflight.set(file, job)
  return job
}

export interface OverlayLayer {
  /** Full-frame transparent PNG. */
  png: Uint8Array
  /** Seconds; unset = the whole clip. */
  start?: number
  end?: number
}

const sec = (v: number): string => (Math.round(v * 1000) / 1000).toFixed(3)

/** A copy of an image or video asset with the overlays burned in. */
export async function burnIn(assetId: ID, layers: OverlayLayer[], meta: Partial<Asset> = {}): Promise<Asset> {
  const asset = db('assets').get(assetId)
  if (!asset || (asset.kind !== 'video' && asset.kind !== 'image') || !existsSync(asset.path)) throw new Error('That picture or clip is gone')
  if (!layers.length) throw new Error('Nothing to burn in')
  const ffmpeg = await needFfmpeg()
  const probe = await probeMedia(asset.path)
  const W = Math.max(2, probe.width ?? asset.width ?? 0)
  const H = Math.max(2, probe.height ?? asset.height ?? 0)
  const work = join(tmpdir(), `stitch-burn-${nanoid(8)}`)
  mkdirSync(work, { recursive: true })
  const video = asset.kind === 'video'
  const ext = video ? '.mp4' : extname(asset.path).toLowerCase() === '.jpg' || extname(asset.path).toLowerCase() === '.jpeg' ? '.jpg' : '.png'
  const { id, path } = newAssetPath(asset.kind, ext, meta.name ?? `${asset.name} · bubbles`)
  try {
    const inputs: string[] = ['-i', asset.path]
    const chains: string[] = []
    let last = '0:v'
    layers.forEach((l, i) => {
      const f = join(work, `layer-${i}.png`)
      writeFileSync(f, l.png)
      inputs.push('-i', f)
      chains.push(`[${i + 1}:v]scale=${W}:${H},format=rgba[o${i}]`)
      const timed = video && l.start !== undefined && l.end !== undefined
      chains.push(`[${last}][o${i}]overlay=0:0${timed ? `:enable='between(t,${sec(l.start!)},${sec(l.end!)})'` : ''}:eof_action=repeat[v${i}]`)
      last = `v${i}`
    })
    chains.push(`[${last}]format=${video ? 'yuv420p' : 'rgb24'}[vout]`)
    const graph = join(work, 'graph.txt')
    writeFileSync(graph, chains.join(';\n'), 'utf8')
    const outArgs = video
      ? ['-map', '[vout]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart']
      : ['-map', '[vout]', '-frames:v', '1', ...(ext === '.jpg' ? ['-q:v', '2'] : [])]
    await runFfmpeg(ffmpeg, [...inputs, '-/filter_complex', graph, ...outArgs, path])
    return await registerAsset(id, path, asset.kind, {
      source: 'edited',
      prompt: asset.prompt,
      projectId: asset.projectId,
      characterIds: asset.characterIds,
      duration: asset.duration,
      ...meta,
      params: { ...(meta.params ?? {}), burnedFrom: asset.id }
    })
  } catch (err) {
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      /* locked */
    }
    throw err
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

export function registerStoryFrames(): void {
  handle('editor:lastFrame', (assetId) => lastFrame(assetId))
  handle('editor:burnIn', (assetId, layers, meta) => burnIn(assetId, layers, meta))
}
