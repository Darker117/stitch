// The project tempo for tempo-synced effects (delay, tremolo, filter LFO). Read from the DAW store at run
// time only (the store → engine → registry import chain loops back here).
import { useDaw } from '../store'

export function projectBpm(): number {
  const bpm = useDaw.getState().project?.bpm
  return bpm && Number.isFinite(bpm) && bpm > 0 ? bpm : 120
}

export function beatsPerBar(): number {
  const ts = useDaw.getState().project?.timeSignature
  return ts ? (ts[0] * 4) / ts[1] : 4
}

/** Call `cb` whenever the project tempo changes; returns the unsubscribe. */
export function onBpm(cb: (bpm: number) => void): () => void {
  let last = projectBpm()
  return useDaw.subscribe((s) => {
    const b = s.project?.bpm
    if (b && b !== last) {
      last = b
      cb(b)
    }
  })
}

/** Note divisions for synced times, in beats (a bar follows the time signature). */
export const DIVISIONS: { value: string; label: string; beats: number | 'bar' | '2bars' }[] = [
  { value: '1/32', label: '1/32', beats: 0.125 },
  { value: '1/16t', label: '1/16T', beats: 1 / 6 },
  { value: '1/16', label: '1/16', beats: 0.25 },
  { value: '1/16d', label: '1/16D', beats: 0.375 },
  { value: '1/8t', label: '1/8T', beats: 1 / 3 },
  { value: '1/8', label: '1/8', beats: 0.5 },
  { value: '1/8d', label: '1/8D', beats: 0.75 },
  { value: '1/4t', label: '1/4T', beats: 2 / 3 },
  { value: '1/4', label: '1/4', beats: 1 },
  { value: '1/4d', label: '1/4D', beats: 1.5 },
  { value: '1/2', label: '1/2', beats: 2 },
  { value: '1/2d', label: '1/2D', beats: 3 },
  { value: '1', label: '1 bar', beats: 'bar' },
  { value: '2', label: '2 bars', beats: '2bars' }
]

export function divisionBeats(div: string): number {
  const d = DIVISIONS.find((x) => x.value === div)?.beats ?? 0.5
  return d === 'bar' ? beatsPerBar() : d === '2bars' ? 2 * beatsPerBar() : d
}

export function divisionSeconds(div: string, bpm = projectBpm()): number {
  return (divisionBeats(div) * 60) / bpm
}
