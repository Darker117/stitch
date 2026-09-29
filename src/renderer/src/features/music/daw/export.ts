// Offline render of a project (the same graph as playback, built in an OfflineAudioContext through the
// effect / instrument registries) → WAV bytes → a file (music:writeFile converts .mp3/.flac) or a new
// library song (kind 'studio', op 'studio-export').
import { nanoid } from 'nanoid'
import type { DawProject, DawTrack, Song } from '@shared/music'
import type { ID } from '@shared/types'
import { db } from '@/stores/db'
import { invoke } from '@/lib/api'
import { fxRegistry, instruments } from './fx/registry'
import { dawEngine } from './engine'
import type { FxInstance } from './contract'
import { clipSource, isSilenced, laneFor, makeChain, midiEvents, scheduleAudioClip, scheduleLane, wireFx, type Pass } from './graph'
import { projectEnd } from './model'

export type ExportFormat = 'wav' | 'mp3' | 'flac'

export interface RenderOptions {
  /** Timeline range; default = the whole song (+ a tail for reverbs and delays). */
  range?: { start: number; end: number }
  /** Render only this track, pre-master (multitrack stems). */
  trackId?: ID
  sampleRate?: number
  onProgress?: (fraction: number) => void
}

const TAIL = 1.5

/** Render the project (or one track of it) to an AudioBuffer. */
export async function renderProject(p: DawProject, opts: RenderOptions = {}): Promise<AudioBuffer> {
  const sampleRate = opts.sampleRate ?? 48000
  const start = opts.range?.start ?? 0
  const end = opts.range?.end ?? projectEnd(p) + TAIL
  const seconds = Math.max(0.1, end - start)
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(seconds * sampleRate), sampleRate })
  const pass: Pass = { from: start, to: start + seconds, at: 0 }
  const engine = dawEngine()
  const disposers: FxInstance[] = []

  async function effectsInto(chainInput: ReturnType<typeof makeChain>, effects: DawTrack['effects']): Promise<Map<ID, FxInstance>> {
    const made = new Map<ID, FxInstance>()
    const active: FxInstance[] = []
    for (const e of effects) {
      if (!e.on) continue
      const inst = await fxRegistry.create(ctx, e)
      made.set(e.id, inst)
      active.push(inst)
      disposers.push(inst)
    }
    wireFx(chainInput, active)
    return made
  }

  function automate(chain: ReturnType<typeof makeChain>, fx: Map<ID, FxInstance>, auto: DawTrack['automation'], volume: number, pan: number, effects: DawTrack['effects']): void {
    chain.volume.gain.value = volume
    chain.pan.pan.value = pan
    const vol = laneFor(auto, 'volume')
    if (vol) scheduleLane(chain.volume.gain, vol, pass, volume)
    const pn = laneFor(auto, 'pan')
    if (pn) scheduleLane(chain.pan.pan, pn, pass, pan)
    for (const lane of auto) {
      if (!lane.on || !lane.points.length || !lane.target.startsWith('fx:')) continue
      const [, effectId, key] = lane.target.split(':')
      const param = fx.get(effectId)?.param?.(key)
      const base = effects.find((e) => e.id === effectId)?.params[key]
      if (param) scheduleLane(param, lane, pass, typeof base === 'number' ? base : param.value)
    }
  }

  // Master bus (skipped for multitrack stems).
  let bus: AudioNode = ctx.destination
  if (!opts.trackId) {
    const m = makeChain(ctx, false)
    m.out.connect(ctx.destination)
    const fx = await effectsInto(m, p.master.effects)
    automate(m, fx, p.master.automation, p.master.volume, 0, p.master.effects)
    bus = m.input
  }

  const anySolo = p.tracks.some((t) => t.solo)
  for (const t of p.tracks) {
    if (opts.trackId ? t.id !== opts.trackId : isSilenced(t, anySolo)) continue
    const chain = makeChain(ctx, false)
    chain.out.connect(bus)
    const fx = await effectsInto(chain, t.effects)
    automate(chain, fx, t.automation, t.volume, t.pan, t.effects)
    if (t.kind === 'midi') {
      if (!t.instrument) continue
      const sample = t.instrument.sampleAssetId ? await engine.buffer(t.instrument.sampleAssetId).catch(() => undefined) : undefined
      const inst = await instruments.create(ctx, t.instrument, sample)
      inst.output.connect(chain.input)
      for (const ev of midiEvents(p, t, pass.from, pass.to)) {
        const when = ev.time - pass.from
        if (ev.on) inst.noteOn(ev.pitch, ev.velocity, when)
        else inst.noteOff(ev.pitch, when)
      }
      continue
    }
    for (const clip of t.clips) {
      const { assetId, stretched } = clipSource(clip)
      if (!assetId || clip.muted) continue
      if (clip.start + clip.duration <= pass.from || clip.start >= pass.to) continue
      const buf = await engine.buffer(assetId)
      scheduleAudioClip(ctx, clip, buf, chain.input, pass, p.bpm, stretched)
    }
  }

  // Progress: pause the render every few seconds of audio to report how far it got.
  if (opts.onProgress) {
    const step = Math.max(2, seconds / 40)
    for (let t = step; t < seconds - 0.5; t += step) {
      const at = t
      void ctx.suspend(at).then(() => {
        opts.onProgress?.(at / seconds)
        void ctx.resume()
      })
    }
  }
  const out = await ctx.startRendering()
  for (const d of disposers) {
    try {
      d.dispose()
    } catch {
      /* ignore */
    }
  }
  opts.onProgress?.(1)
  return out
}

// ─── WAV ─────────────────────────────────────────────────────────────────────

/** Interleaved PCM WAV (16- or 24-bit). */
export function encodeWav(buf: AudioBuffer, bits: 16 | 24 = 24): Uint8Array {
  const ch = buf.numberOfChannels
  const n = buf.length
  const bytes = bits / 8
  const dataLen = n * ch * bytes
  const out = new ArrayBuffer(44 + dataLen)
  const v = new DataView(out)
  const str = (o: number, s: string): void => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  str(0, 'RIFF')
  v.setUint32(4, 36 + dataLen, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, ch, true)
  v.setUint32(24, buf.sampleRate, true)
  v.setUint32(28, buf.sampleRate * ch * bytes, true)
  v.setUint16(32, ch * bytes, true)
  v.setUint16(34, bits, true)
  str(36, 'data')
  v.setUint32(40, dataLen, true)
  const chans = Array.from({ length: ch }, (_, i) => buf.getChannelData(i))
  let o = 44
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < ch; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]))
      if (bits === 16) {
        v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true)
        o += 2
      } else {
        const x = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff)
        v.setUint8(o, x & 0xff)
        v.setUint8(o + 1, (x >> 8) & 0xff)
        v.setUint8(o + 2, (x >> 16) & 0xff)
        o += 3
      }
    }
  }
  return new Uint8Array(out)
}

// ─── Destinations ────────────────────────────────────────────────────────────

export const safeName = (s: string): string => s.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled'

const FILTERS: Record<ExportFormat, { name: string; extensions: string[] }> = {
  wav: { name: 'WAV audio', extensions: ['wav'] },
  mp3: { name: 'MP3 audio', extensions: ['mp3'] },
  flac: { name: 'FLAC audio', extensions: ['flac'] }
}

/** Ask where to save, render, write. Returns the path, or null when the dialog was cancelled. */
export async function exportToFile(p: DawProject, format: ExportFormat, opts: RenderOptions & { name?: string } = {}): Promise<string | null> {
  const dest = await invoke('sys:saveDialog', { defaultPath: `${safeName(opts.name ?? p.name)}.${format}`, filters: [FILTERS[format]] })
  if (!dest) return null
  const buf = await renderProject(p, opts)
  await invoke('music:writeFile', dest, encodeWav(buf, format === 'mp3' ? 16 : 24))
  return dest
}

/** One file per track (pre-master) into a folder. Returns the folder, or null when cancelled. */
export async function exportMultitrack(p: DawProject, format: ExportFormat, onProgress?: (fraction: number, track: string) => void): Promise<string | null> {
  const folder = await invoke('sys:pickFolder', { title: 'Choose a folder for the tracks' })
  if (!folder) return null
  const sep = folder.includes('\\') ? '\\' : '/'
  const base = folder.replace(/[\\/]+$/, '')
  const tracks = p.tracks.filter((t) => t.clips.length)
  const end = projectEnd(p) + TAIL
  for (const [i, t] of tracks.entries()) {
    onProgress?.(i / tracks.length, t.name)
    const buf = await renderProject(p, { trackId: t.id, range: { start: 0, end }, onProgress: (f) => onProgress?.((i + f) / tracks.length, t.name) })
    const file = `${base}${sep}${String(i + 1).padStart(2, '0')} ${safeName(p.name)} - ${safeName(t.name)}.${format}`
    await invoke('music:writeFile', file, encodeWav(buf, format === 'mp3' ? 16 : 24))
  }
  onProgress?.(1, '')
  return folder
}

/** Render and add to the music library as a new song. */
export async function exportToLibrary(p: DawProject, opts: RenderOptions & { name?: string } = {}): Promise<Song> {
  const buf = await renderProject(p, opts)
  const title = opts.name ?? p.name
  const asset = await invoke('assets:saveBytes', encodeWav(buf, 16), 'audio', 'wav', {
    name: title,
    source: 'edited',
    duration: buf.duration,
    origin: { type: 'daw', id: p.id }
  })
  const now = Date.now()
  const song: Song = {
    id: nanoid(10),
    kind: 'studio',
    op: 'studio-export',
    title,
    style: '',
    status: 'done',
    assetId: asset.id,
    duration: buf.duration,
    bpm: p.bpm,
    key: p.key,
    parentIds: p.songId ? [p.songId] : undefined,
    params: { projectId: p.id },
    createdAt: now,
    updatedAt: now
  }
  await db.put('songs', song)
  return song
}
