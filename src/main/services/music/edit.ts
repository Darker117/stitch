// Non-AI audio edits with ffmpeg (`music:edit`): crop, remove a section, reverse, speed, pitch, fades,
// join, mix, pad and loudness normalisation. Each writes a new FLAC asset next to the library's audio.
import { existsSync, unlinkSync } from 'node:fs'
import type { MusicEditMeta, MusicEditRequest } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { db } from '../../store'
import { newAssetPath, registerAsset } from '../assets'
import { audioInfo, ffmpeg, hasFilter, needFfmpeg, num, type AudioInfo } from './ffmpeg'

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** Chain of atempo filters for any factor (each instance handles 0.5–100). */
export function atempoChain(factor: number): string[] {
  const out: string[] = []
  let f = factor
  while (f < 0.5) {
    out.push('atempo=0.5')
    f /= 0.5
  }
  while (f > 100) {
    out.push('atempo=100')
    f /= 100
  }
  if (Math.abs(f - 1) > 1e-6) out.push(`atempo=${num(f)}`)
  return out
}

function label(req: MusicEditRequest): string {
  switch (req.op) {
    case 'crop':
      return 'Cropped'
    case 'remove':
      return 'Section removed'
    case 'reverse':
      return 'Reversed'
    case 'speed':
      return `${num(Math.round(clamp(req.rate, 0.5, 2) * 100) / 100)}× speed`
    case 'pitch': {
      const s = Math.round(req.semitones * 10) / 10
      return `${s > 0 ? '+' : ''}${s} st`
    }
    case 'fade-in':
      return 'Fade in'
    case 'fade-out':
      return 'Fade out'
    case 'concat':
      return 'Joined'
    case 'mix':
      return 'Mix'
    case 'pad':
      return 'Padded'
    case 'normalize':
      return 'Normalized'
  }
}

function sourceIds(req: MusicEditRequest): ID[] {
  return req.op === 'concat' || req.op === 'mix' ? req.assetIds : [req.assetId]
}

interface Src {
  asset: Asset
  info: AudioInfo
}

/** The filter graph for an edit: `[0:a]`, `[1:a]`… in, `[out]` out. */
export async function editGraph(req: MusicEditRequest, srcs: Src[]): Promise<string> {
  const s = srcs[0].info
  const dur = s.duration
  const sr = s.sampleRate
  const rubber = await hasFilter('rubberband')
  switch (req.op) {
    case 'crop': {
      const a = clamp(req.start, 0, dur)
      const b = clamp(req.end, 0, dur || req.end)
      if (!(b > a)) throw new Error('Pick a range to keep')
      return `[0:a]atrim=start=${num(a)}:end=${num(b)},asetpts=PTS-STARTPTS[out]`
    }
    case 'remove': {
      const a = clamp(Math.min(req.start, req.end), 0, dur)
      const b = clamp(Math.max(req.start, req.end), 0, dur)
      if (!(b > a)) throw new Error('Pick a section to remove')
      const head = a > 0.001
      const tail = b < dur - 0.001
      if (!head && !tail) throw new Error('That would remove the whole track')
      if (!head) return `[0:a]atrim=start=${num(b)},asetpts=PTS-STARTPTS[out]`
      if (!tail) return `[0:a]atrim=end=${num(a)},asetpts=PTS-STARTPTS[out]`
      const cf = Math.min(Math.max(0, req.crossfade ?? 0), a / 2, (dur - b) / 2)
      const parts = `[0:a]asplit=2[s1][s2];[s1]atrim=end=${num(a)},asetpts=PTS-STARTPTS[p1];[s2]atrim=start=${num(b)},asetpts=PTS-STARTPTS[p2]`
      return cf >= 0.005
        ? `${parts};[p1][p2]acrossfade=d=${num(cf)}:c1=qsin:c2=qsin[out]`
        : `${parts};[p1][p2]concat=n=2:v=0:a=1[out]`
    }
    case 'reverse':
      return '[0:a]areverse[out]'
    case 'speed': {
      const rate = clamp(req.rate, 0.5, 2)
      if (req.keepPitch) {
        const f = rubber ? [`rubberband=tempo=${num(rate)}:pitchq=quality:channels=together`] : atempoChain(rate)
        return `[0:a]${f.length ? f.join(',') : 'anull'}[out]`
      }
      return `[0:a]asetrate=${Math.round(sr * rate)},aresample=${sr}[out]`
    }
    case 'pitch': {
      const st = clamp(req.semitones, -24, 24)
      const f = Math.pow(2, st / 12)
      if (Math.abs(st) < 0.01) return '[0:a]anull[out]'
      if (rubber) return `[0:a]rubberband=pitch=${num(f)}:pitchq=quality:channels=together[out]`
      return `[0:a]${[`asetrate=${Math.round(sr * f)}`, `aresample=${sr}`, ...atempoChain(1 / f)].join(',')}[out]`
    }
    case 'fade-in': {
      const d = clamp(req.seconds, 0.01, dur || req.seconds)
      return `[0:a]afade=t=in:st=0:d=${num(d)}[out]`
    }
    case 'fade-out': {
      const d = clamp(req.seconds, 0.01, dur || req.seconds)
      return `[0:a]afade=t=out:st=${num(Math.max(0, dur - d))}:d=${num(d)}[out]`
    }
    case 'pad': {
      const d = clamp(req.seconds, 0, 3600)
      return `[0:a]apad=pad_dur=${num(d)}[out]`
    }
    case 'concat': {
      if (srcs.length < 2) throw new Error('Pick at least two tracks to join')
      const fmt = srcs.map((_, i) => `[${i}:a]aformat=sample_fmts=fltp:sample_rates=${sr}:channel_layouts=stereo[f${i}]`)
      const cf = Math.max(0, req.crossfade ?? 0)
      if (cf < 0.005) return `${fmt.join(';')};${srcs.map((_, i) => `[f${i}]`).join('')}concat=n=${srcs.length}:v=0:a=1[out]`
      const chain: string[] = []
      let prev = 'f0'
      let prevLen = srcs[0].info.duration
      for (let i = 1; i < srcs.length; i++) {
        const d = Math.min(cf, prevLen / 2, srcs[i].info.duration / 2)
        const outLabel = i === srcs.length - 1 ? 'out' : `x${i}`
        chain.push(d >= 0.005 ? `[${prev}][f${i}]acrossfade=d=${num(d)}:c1=qsin:c2=qsin[${outLabel}]` : `[${prev}][f${i}]concat=n=2:v=0:a=1[${outLabel}]`)
        prev = outLabel
        prevLen = prevLen + srcs[i].info.duration - (d >= 0.005 ? d : 0)
      }
      return `${fmt.join(';')};${chain.join(';')}`
    }
    case 'mix': {
      if (srcs.length < 2) throw new Error('Pick at least two tracks to mix')
      const gains = srcs.map((_, i) => clamp(req.gains?.[i] ?? 1, 0, 2))
      const pre = srcs.map((_, i) => `[${i}:a]aformat=sample_fmts=fltp:sample_rates=${sr}:channel_layouts=stereo,volume=${num(gains[i])}[m${i}]`)
      // Summed as is (normalize=0 keeps each part's level), then a limiter so loud parts don't clip.
      return `${pre.join(';')};${srcs.map((_, i) => `[m${i}]`).join('')}amix=inputs=${srcs.length}:normalize=0:duration=longest:dropout_transition=0,alimiter=limit=0.98:level=disabled[out]`
    }
    case 'normalize':
      throw new Error('normalize is two-pass (see normalizeArgs)')
  }
}

interface LoudnormMeasure {
  input_i: string
  input_tp: string
  input_lra: string
  input_thresh: string
  target_offset: string
}

/** First loudnorm pass: the file's integrated loudness, true peak, LRA and threshold. */
export async function measureLoudness(ff: string, path: string, lufs: number): Promise<LoudnormMeasure | null> {
  const err = await ffmpeg(ff, ['-i', path, '-af', `loudnorm=I=${num(lufs)}:TP=-1:LRA=11:print_format=json`, '-f', 'null', '-'], { logLevel: 'info', keepStderr: true })
  const start = err.lastIndexOf('{')
  const end = err.lastIndexOf('}')
  if (start < 0 || end < start) return null
  try {
    const m = JSON.parse(err.slice(start, end + 1)) as LoudnormMeasure
    if (!Number.isFinite(Number(m.input_i)) || !Number.isFinite(Number(m.input_tp))) return null
    return m
  } catch {
    return null
  }
}

/** Output encoding for edits: lossless FLAC at the source rate. */
const OUT_ARGS = ['-c:a', 'flac', '-sample_fmt', 's16', '-map_metadata', '-1']

/** Run an edit and register the result as a new audio asset. */
export async function editAudio(req: MusicEditRequest, meta: MusicEditMeta = {}): Promise<Asset> {
  const ids = sourceIds(req)
  if (!ids.length) throw new Error('Nothing to edit')
  const srcs: Src[] = []
  for (const id of ids) {
    const asset = db('assets').get(id)
    if (!asset || !existsSync(asset.path)) throw new Error('That audio file is gone')
    if (asset.kind !== 'audio' && asset.kind !== 'video') throw new Error(`${asset.name} is not audio`)
    srcs.push({ asset, info: await audioInfo(asset.path) })
  }
  const ff = await needFfmpeg()
  const first = srcs[0]
  const name = meta.name ?? `${first.asset.name} · ${label(req)}`
  const { id, path } = newAssetPath('audio', '.flac', name)
  const inputs = srcs.flatMap((s) => ['-i', s.asset.path])
  try {
    if (req.op === 'normalize') {
      const lufs = clamp(req.lufs ?? -14, -40, -5)
      const m = await measureLoudness(ff, first.asset.path, lufs)
      // Silence (or an unmeasurable file) can't be normalised: keep it as is.
      const af = m
        ? `loudnorm=I=${num(lufs)}:TP=-1:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true,aresample=${first.info.sampleRate}`
        : 'anull'
      await ffmpeg(ff, [...inputs, '-map', '0:a:0', '-af', af, '-ar', String(first.info.sampleRate), ...OUT_ARGS, path])
    } else {
      // Even frames out: a trim that starts on some frame boundaries (a crop at exactly 30 s, ffmpeg 9) hands the FLAC
      // encoder an empty first frame and it gives up (EINVAL, nothing written). Re-batching drops it, sample-exact.
      const graph = `${await editGraph(req, srcs)};[out]asetnsamples=n=4096:p=0[even]`
      await ffmpeg(ff, [...inputs, '-filter_complex', graph, '-map', '[even]', ...OUT_ARGS, path])
    }
    return await registerAsset(id, path, 'audio', {
      name,
      source: 'edited',
      prompt: first.asset.prompt,
      projectId: first.asset.projectId,
      characterIds: first.asset.characterIds,
      ...(meta.songId ? { origin: { type: 'music' as const, id: meta.songId } } : {}),
      params: { edit: req, editedFrom: ids }
    })
  } catch (err) {
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      /* locked */
    }
    throw err
  }
}
