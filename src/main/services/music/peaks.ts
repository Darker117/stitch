// Waveform peaks for the player, library cards and the DAW (`music:peaks`). ffmpeg decodes the file once
// to 16-bit stereo at 22.05 kHz; we keep the max |sample| of every 1/100 s as bytes (0–255) in memory and
// under the library's `.peaks` (keyed by path + mtime), and max-pool that into the points asked for.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ID } from '@shared/types'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { needFfmpeg } from './ffmpeg'

const RATE = 22050
/** Peak buckets per second kept on disk. */
const PER_SECOND = 100
const BUCKET = RATE / PER_SECOND

const mem = new Map<string, Uint8Array>()
const inflight = new Map<string, Promise<Uint8Array>>()

function cacheKey(path: string): string {
  const st = statSync(path)
  return createHash('sha1').update(`${path.toLowerCase()}|${Math.round(st.mtimeMs)}|${st.size}`).digest('hex').slice(0, 20)
}

/** Decode and bucket the whole file: one byte (max |sample| × 255) per 1/100 s. */
function decodePeaks(ff: string, path: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const p = spawn(ff, ['-hide_banner', '-nostdin', '-v', 'error', '-i', path, '-map', '0:a:0', '-ac', '2', '-ar', String(RATE), '-f', 's16le', '-acodec', 'pcm_s16le', '-'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out: number[] = []
    let inBucket = 0
    let max = 0
    let carry: Buffer | null = null
    let err = ''
    p.stdout!.on('data', (chunk: Buffer) => {
      let buf = carry ? Buffer.concat([carry, chunk]) : chunk
      const usable = buf.length - (buf.length % 4)
      carry = usable < buf.length ? Buffer.from(buf.subarray(usable)) : null
      buf = buf.subarray(0, usable)
      for (let i = 0; i < usable; i += 4) {
        const l = Math.abs(buf.readInt16LE(i))
        const r = Math.abs(buf.readInt16LE(i + 2))
        const v = l > r ? l : r
        if (v > max) max = v
        if (++inBucket >= BUCKET) {
          out.push(Math.min(255, Math.round((max / 32768) * 255)))
          inBucket = 0
          max = 0
        }
      }
    })
    p.stderr!.setEncoding('utf8')
    p.stderr!.on('data', (c: string) => (err = (err + c).slice(-1500)))
    p.on('error', reject)
    p.on('close', (code) => {
      if (inBucket > 0) out.push(Math.min(255, Math.round((max / 32768) * 255)))
      if (code === 0 || out.length) resolve(Uint8Array.from(out))
      else reject(new Error(err.trim().split(/\r?\n/).slice(-2).join('\n') || `ffmpeg exited with code ${code}`))
    })
  })
}

/** Full-resolution peaks of a file (cached). */
export function filePeaks(path: string): Promise<Uint8Array> {
  if (!existsSync(path)) return Promise.reject(new Error('That audio file is gone'))
  const key = cacheKey(path)
  const hit = mem.get(key)
  if (hit) return Promise.resolve(hit)
  const running = inflight.get(key)
  if (running) return running
  const dir = join(getSettings().libraryDir, '.peaks')
  const file = join(dir, `${key}.bin`)
  const job = (async () => {
    let data: Uint8Array | undefined
    if (existsSync(file)) {
      try {
        data = new Uint8Array(readFileSync(file))
      } catch {
        data = undefined
      }
    }
    if (!data) {
      data = await decodePeaks(await needFfmpeg(), path)
      try {
        mkdirSync(dir, { recursive: true })
        writeFileSync(`${file}.part`, data)
        renameSync(`${file}.part`, file)
      } catch {
        /* cache is best effort */
      }
    }
    mem.set(key, data)
    if (mem.size > 200) mem.delete(mem.keys().next().value!)
    return data
  })().finally(() => inflight.delete(key))
  inflight.set(key, job)
  return job
}

/** Max-pool full-resolution peaks into `points` values 0–1. */
export function poolPeaks(data: Uint8Array, points: number): number[] {
  const n = Math.max(1, Math.min(20000, Math.round(points)))
  const out = new Array<number>(n).fill(0)
  if (!data.length) return out
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * data.length) / n)
    const b = Math.max(a + 1, Math.floor(((i + 1) * data.length) / n))
    let m = 0
    for (let j = a; j < b && j < data.length; j++) if (data[j] > m) m = data[j]
    out[i] = Math.round((m / 255) * 1000) / 1000
  }
  return out
}

export async function assetPeaks(assetId: ID, points = 1000): Promise<number[]> {
  const asset = db('assets').get(assetId)
  if (!asset || (asset.kind !== 'audio' && asset.kind !== 'video')) throw new Error('That audio file is gone')
  return poolPeaks(await filePeaks(asset.path), points)
}
