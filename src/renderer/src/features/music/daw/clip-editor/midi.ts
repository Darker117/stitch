// Pure note maths for the piano roll (beats are quarter notes from the clip's source start).
import type { MidiNote } from '@shared/music'

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
export const isBlack = (pitch: number): boolean => [1, 3, 6, 8, 10].includes(((pitch % 12) + 12) % 12)
export const noteName = (pitch: number): string => `${NOTE_NAMES[((pitch % 12) + 12) % 12]}${Math.floor(pitch / 12) - 1}`

/** Grid choices, in beats (0 = off). */
export const SNAPS: { value: string; label: string; beats: number }[] = [
  { value: '1/4', label: '1/4', beats: 1 },
  { value: '1/8', label: '1/8', beats: 0.5 },
  { value: '1/16', label: '1/16', beats: 0.25 },
  { value: '1/32', label: '1/32', beats: 0.125 },
  { value: '1/8t', label: '1/8T', beats: 1 / 3 },
  { value: '1/16t', label: '1/16T', beats: 1 / 6 },
  { value: 'off', label: 'Off', beats: 0 }
]

export const snapBeats = (snap: string): number => SNAPS.find((s) => s.value === snap)?.beats ?? 0.25

export function snapTo(beats: number, grid: number): number {
  return grid > 0 ? Math.round(beats / grid) * grid : Math.round(beats * 960) / 960
}

export function floorTo(beats: number, grid: number): number {
  return grid > 0 ? Math.floor(beats / grid + 1e-6) * grid : beats
}

/** Move / transpose notes (indexes) from their positions at drag start. */
export function moveNotes(base: MidiNote[], idx: number[], dBeats: number, dPitch: number): MidiNote[] {
  const set = new Set(idx)
  const minStart = Math.min(...idx.map((i) => base[i].startBeats))
  const shift = Math.max(dBeats, -minStart)
  return base.map((n, i) => (set.has(i) ? { ...n, startBeats: Math.max(0, n.startBeats + shift), pitch: Math.min(127, Math.max(0, n.pitch + dPitch)) } : n))
}

export function resizeNotes(base: MidiNote[], idx: number[], dBeats: number, min: number): MidiNote[] {
  const set = new Set(idx)
  return base.map((n, i) => (set.has(i) ? { ...n, lengthBeats: Math.max(min, n.lengthBeats + dBeats) } : n))
}

/** Snap starts to the grid (lengths keep their end when `ends`). */
export function quantize(notes: MidiNote[], idx: number[] | null, grid: number, ends = true): MidiNote[] {
  if (grid <= 0) return notes
  const set = idx ? new Set(idx) : null
  return notes.map((n, i) => {
    if (set && !set.has(i)) return n
    const start = snapTo(n.startBeats, grid)
    const end = ends ? Math.max(start + grid, snapTo(n.startBeats + n.lengthBeats, grid)) : start + n.lengthBeats
    return { ...n, startBeats: Math.max(0, start), lengthBeats: end - start }
  })
}

export function removeNotes(notes: MidiNote[], idx: number[]): MidiNote[] {
  const set = new Set(idx)
  return notes.filter((_, i) => !set.has(i))
}

/** Duplicate notes right after themselves; returns the new list and the copies' indexes. */
export function duplicateNotes(notes: MidiNote[], idx: number[], grid: number): { notes: MidiNote[]; idx: number[] } {
  if (!idx.length) return { notes, idx }
  const sel = idx.map((i) => notes[i])
  const start = Math.min(...sel.map((n) => n.startBeats))
  const end = Math.max(...sel.map((n) => n.startBeats + n.lengthBeats))
  const span = grid > 0 ? Math.max(grid, Math.ceil((end - start) / grid - 1e-6) * grid) : end - start
  const copies = sel.map((n) => ({ ...n, startBeats: n.startBeats + span }))
  return { notes: [...notes, ...copies], idx: copies.map((_, k) => notes.length + k) }
}

export function notesInRect(notes: MidiNote[], b0: number, b1: number, p0: number, p1: number): number[] {
  const [lo, hi] = [Math.min(b0, b1), Math.max(b0, b1)]
  const [plo, phi] = [Math.min(p0, p1), Math.max(p0, p1)]
  const out: number[] = []
  notes.forEach((n, i) => {
    if (n.pitch >= plo && n.pitch <= phi && n.startBeats < hi && n.startBeats + n.lengthBeats > lo) out.push(i)
  })
  return out
}

/**
 * Tempo of an audio buffer from its onset envelope (autocorrelation, 70–180 BPM preferred). Good enough for
 * loops and most songs; the user can type the exact value.
 */
export function detectBpm(buf: AudioBuffer): number | undefined {
  const sr = buf.sampleRate
  const hop = Math.round(sr / 200)
  const data = buf.getChannelData(0)
  const d2 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : null
  const len = Math.min(data.length, sr * 60)
  const frames = Math.floor(len / hop)
  if (frames < 400) return undefined
  const env = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    let s = 0
    for (let i = f * hop; i < (f + 1) * hop; i++) {
      const v = d2 ? (data[i] + d2[i]) / 2 : data[i]
      s += v * v
    }
    env[f] = Math.log(1e-9 + s / hop)
  }
  // Onset strength: positive change, mean removed.
  const onset = new Float32Array(frames)
  let mean = 0
  for (let f = 1; f < frames; f++) {
    onset[f] = Math.max(0, env[f] - env[f - 1])
    mean += onset[f]
  }
  mean /= frames
  for (let f = 0; f < frames; f++) onset[f] = Math.max(0, onset[f] - mean)
  const rate = sr / hop
  let best = 0
  let bestBpm = 0
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const lag = (60 / bpm) * rate
    let s = 0
    // Fractional lag: linear interpolation; also reward the half and double lag a little.
    for (let f = 0; f + 2 * lag + 1 < frames; f++) {
      const a = Math.floor(f + lag)
      const w = f + lag - a
      s += onset[f] * (onset[a] * (1 - w) + onset[a + 1] * w)
      const b = Math.floor(f + 2 * lag)
      const w2 = f + 2 * lag - b
      s += 0.5 * onset[f] * (onset[b] * (1 - w2) + onset[b + 1] * w2)
    }
    // Prefer the musical middle.
    const weight = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 115) / 0.9, 2))
    s *= weight
    if (s > best) [best, bestBpm] = [s, bpm]
  }
  return bestBpm ? Math.round(bestBpm * 2) / 2 : undefined
}
