// ffmpeg / ffprobe plumbing for the music tools: finding the binaries, running them (with progress and
// cancel), reading an audio file's format, and which optional filters this build has (rubberband…).
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { detectFfmpeg } from '../system'

const run = promisify(execFile)

export async function needFfmpeg(): Promise<string> {
  const ffmpeg = await detectFfmpeg()
  if (!ffmpeg) throw new Error('ffmpeg was not found. Install it (winget install Gyan.FFmpeg) or set its path in Settings.')
  return ffmpeg
}

let probePath: { for: string; path: string | null } | undefined

async function ffprobe(): Promise<string> {
  const ffmpeg = await needFfmpeg()
  if (probePath?.for === ffmpeg && probePath.path) return probePath.path
  const guess = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe'))
  const path = existsSync(guess) ? guess : null
  probePath = { for: ffmpeg, path }
  if (!path) throw new Error('ffprobe was not found next to ffmpeg')
  return path
}

export interface AudioInfo {
  /** Seconds. */
  duration: number
  sampleRate: number
  channels: number
  codec?: string
  /** Tags of the file (format level, lower-case keys). */
  tags: Record<string, string>
}

/** Format of the first audio stream. */
export async function audioInfo(path: string): Promise<AudioInfo> {
  const probe = await ffprobe()
  const { stdout } = await run(probe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-select_streams', 'a:0', path], {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  })
  const info = JSON.parse(stdout) as {
    streams?: { sample_rate?: string; channels?: number; codec_name?: string; duration?: string; tags?: Record<string, string> }[]
    format?: { duration?: string; tags?: Record<string, string> }
  }
  const a = info.streams?.[0]
  if (!a) throw new Error('That file has no audio')
  const tags: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...(a.tags ?? {}), ...(info.format?.tags ?? {}) })) tags[k.toLowerCase()] = v
  return {
    duration: Number(info.format?.duration ?? a.duration) || 0,
    sampleRate: Number(a.sample_rate) || 44100,
    channels: a.channels || 2,
    codec: a.codec_name,
    tags
  }
}

/** Raw ffprobe JSON (tests and metadata checks). */
export async function probeJson(path: string, extra: string[] = []): Promise<Record<string, unknown>> {
  const probe = await ffprobe()
  const { stdout } = await run(probe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', ...extra, path], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(stdout) as Record<string, unknown>
}

let filterCache: { for: string; names: Set<string> } | undefined

/** Filters this ffmpeg build has (rubberband, loudnorm…). */
export async function hasFilter(name: string): Promise<boolean> {
  const ffmpeg = await needFfmpeg()
  if (filterCache?.for !== ffmpeg) {
    let names = new Set<string>()
    try {
      const { stdout } = await run(ffmpeg, ['-hide_banner', '-filters'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
      names = new Set(
        stdout
          .split(/\r?\n/)
          .map((l) => /^\s*[.A-Z|]{2,4}\s+(\S+)\s/.exec(l)?.[1])
          .filter((x): x is string => !!x)
      )
    } catch {
      /* keep empty: callers fall back */
    }
    filterCache = { for: ffmpeg, names }
  }
  return filterCache.names.has(name)
}

export interface FfmpegRun {
  done: Promise<string>
  cancel: () => void
}

function parseTime(line: string): number | undefined {
  let t: number | undefined
  for (const m of line.matchAll(/time=\s*(-?\d+):(\d+):(\d+(?:\.\d+)?)/g)) t = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return t
}

/**
 * Run ffmpeg; resolves with its stderr (loudnorm's measurements are read from it). `duration` + `onProgress`
 * report 0..1 from its `time=` stats. Errors carry the last lines ffmpeg printed.
 */
export function ffmpegRun(
  ffmpeg: string,
  args: string[],
  opts: { duration?: number; onProgress?: (p: number) => void; logLevel?: 'error' | 'info'; keepStderr?: boolean } = {}
): FfmpegRun {
  let proc: ChildProcess | null = null
  let canceled = false
  const done = new Promise<string>((resolve, reject) => {
    const level = opts.logLevel ?? 'error'
    const full = ['-y', '-hide_banner', '-nostdin', '-v', level, ...(opts.onProgress ? ['-stats'] : []), ...args]
    const p = spawn(ffmpeg, full, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    proc = p
    let all = ''
    const tail: string[] = []
    let buf = ''
    let last = 0
    p.stderr!.setEncoding('utf8')
    p.stderr!.on('data', (chunk: string) => {
      if (opts.keepStderr) all += chunk
      buf += chunk
      const parts = buf.split(/[\r\n]+/)
      buf = parts.pop() ?? ''
      for (const line of parts) {
        const t = parseTime(line)
        if (t !== undefined) {
          if (opts.onProgress && opts.duration && Date.now() - last > 150) {
            last = Date.now()
            opts.onProgress(Math.max(0, Math.min(0.99, t / opts.duration)))
          }
        } else if (line.trim()) {
          tail.push(line.trim())
          if (tail.length > 12) tail.shift()
        }
      }
    })
    p.on('error', reject)
    p.on('close', (code) => {
      proc = null
      if (canceled) reject(new Error('canceled'))
      else if (code === 0) resolve(all)
      else reject(new Error(tail.filter((l) => !/^\[.*@\s*0x/.test(l) || /error/i.test(l)).slice(-3).join('\n') || tail.slice(-3).join('\n') || `ffmpeg exited with code ${code}`))
    })
  })
  return {
    done,
    cancel: () => {
      canceled = true
      proc?.kill()
    }
  }
}

export function ffmpeg(ffmpegPath: string, args: string[], opts?: Parameters<typeof ffmpegRun>[2]): Promise<string> {
  return ffmpegRun(ffmpegPath, args, opts).done
}

/** Seconds with fixed precision (no exponent notation in filter graphs). */
export function num(v: number): string {
  return (Math.round(v * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, '') || '0'
}

/** Escape a value for a filter option, then for the filter graph (two levels). */
export function fv(value: string): string {
  const opt = value.replace(/[\\':]/g, (c) => `\\${c}`)
  return opt.replace(/[\\'[\],;]/g, (c) => `\\${c}`)
}

/** A bold UI font for drawtext (forward slashes; Windows fonts first). */
export function pickFont(bold = true): string | undefined {
  const dir = process.env.WINDIR ? join(process.env.WINDIR, 'Fonts') : 'C:/Windows/Fonts'
  const names = bold ? ['segoeuib.ttf', 'seguisb.ttf', 'arialbd.ttf', 'segoeui.ttf', 'arial.ttf'] : ['segoeui.ttf', 'arial.ttf', 'segoeuib.ttf']
  for (const f of names) {
    const p = join(dir, f)
    if (existsSync(p)) return p.replace(/\\/g, '/')
  }
  for (const p of ['/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf']) if (existsSync(p)) return p
  return undefined
}
