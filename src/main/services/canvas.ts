// The Infinite Canvas's tools that need ffmpeg (`@shared/canvas`; renders land through `comfy/canvas-jobs.ts`):
// Edit Video's trim — the kept range of a clip as a new library item (its sound with it), for a new Video node.
import { spawn } from 'node:child_process'
import type { ID } from '@shared/types'
import { handle } from '../ipc'
import { db } from '../store'
import { newAssetPath, registerAsset } from './assets'
import { needFfmpeg } from './music/ffmpeg'

function run(ffmpeg: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => (err = (err + String(d)).slice(-2000)))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg couldn’t trim the clip: ${err.trim().split('\n').pop() ?? code}`))))
  })
}

export function registerInfiniteCanvas(): void {
  handle('canvas:trimVideo', async (assetId: ID, start: number, end: number, origin) => {
    const src = db('assets').get(assetId)
    if (!src || src.kind !== 'video') throw new Error('That clip is gone from the library')
    const from = Math.max(0, start)
    const to = Math.max(from + 0.1, end)
    const ffmpeg = await needFfmpeg()
    const { id, path } = newAssetPath('video', '.mp4', `${src.name}-trimmed`)
    // Re-encoded so the cut lands exactly where it was asked (a stream copy snaps to keyframes).
    await run(ffmpeg, ['-y', '-ss', from.toFixed(3), '-i', src.path, '-t', (to - from).toFixed(3), '-c:v', 'libx264', '-crf', '17', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', path])
    return registerAsset(id, path, 'video', {
      name: `${src.name} - Trimmed`,
      origin: origin ?? src.origin,
      characterIds: src.characterIds,
      params: { trimmedFrom: assetId, start: from, end: to }
    })
  })
}
