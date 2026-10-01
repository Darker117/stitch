// The song clock for AI plugins' code nodes (`beat`, `bpm`, `playing` in fx/dsp-lang.ts). In the live context it
// follows the transport: a message to the worklet whenever play / stop / seek / the tempo change (the processor
// re-anchors only when it drifted, so the 90 ms playhead updates never make it jump). Offline renders (exports,
// the sound check) start at beat 0 at the project tempo, playing. Reads the DAW store at run time only (the
// store → engine → registry → plugins import chain loops back here, as it does for tempo.ts).
import { useDaw } from '../store'
import { projectBpm } from './tempo'

export interface SongClock {
  bpm: number
  /** Song position in beats at context time `at`. */
  beat: number
  at: number
  playing: boolean
}

const isLive = (ctx: BaseAudioContext): ctx is AudioContext => typeof AudioContext !== 'undefined' && ctx instanceof AudioContext

/** Where the song is now, for a node being built in `ctx`. */
export function songClock(ctx: BaseAudioContext): SongClock {
  let bpm = 120
  try {
    bpm = projectBpm()
  } catch {
    /* no studio store (tests) */
  }
  if (!isLive(ctx)) return { bpm, beat: 0, at: 0, playing: true }
  const t = useDaw.getState().transport
  // The playhead is what's heard; the processor runs ahead of that by the output latency.
  const lead = t.playing ? (ctx.outputLatency || 0) + (ctx.baseLatency || 0) : 0
  return { bpm, beat: ((t.time + lead) * bpm) / 60, at: ctx.currentTime, playing: t.playing }
}

/** Keep a code node's clock on the song while it lives; returns the stop. */
export function followSong(ctx: BaseAudioContext, port: MessagePort): () => void {
  if (!isLive(ctx)) return () => {}
  const send = (): void => {
    try {
      port.postMessage({ t: 'clock', ...songClock(ctx) })
    } catch {
      /* node gone */
    }
  }
  return useDaw.subscribe((s, prev) => {
    if (s.transport.playing !== prev.transport.playing || s.transport.time !== prev.transport.time || s.project?.bpm !== prev.project?.bpm) send()
  })
}
