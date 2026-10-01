// The `stitch-dsp` AudioWorklet processor: runs an AI plugin's `dsp` node code (fx/dsp-lang.ts) on the audio
// thread. Loaded by fx/worklets.ts as its own bundled module (`?worker&url`), in the live context and in
// OfflineAudioContext exports. The code comes in `processorOptions` and is compiled once here; the knob variables
// are the AudioParams p0…p7 (they glide and can be automated); input 0 is the audio (inL / inR), input 1 the
// sidechain (sideL / sideR). A program that doesn't compile, fails in init or runs over its budget passes the
// input through and reports why once on the port. The song clock arrives as `{ t: 'clock', … }` messages.
import { compileDsp, DSP_LIMITS, formatIssue, type DspProgram } from './dsp-lang'

declare const registerProcessor: (name: string, ctor: unknown) => void
declare const sampleRate: number
declare const currentTime: number
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}

/** Same shape as worklets.ts `DspNodeOptions` (this module exports nothing: it's a worklet entry). */
interface DspProcessorOptions {
  init?: string
  process: string
  /** Knob variables in p0… order. */
  vars: string[]
  bpm?: number
  /** Song position (beats) at context time `at`. */
  beat?: number
  at?: number
  playing?: boolean
}

interface Clock {
  t: 'clock'
  /** Context time the beat belongs to. */
  at: number
  beat: number
  bpm: number
  playing: boolean
}

const ZERO = new Float32Array(128)

class DspProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors(): { name: string; defaultValue: number; minValue: number; maxValue: number; automationRate: string }[] {
    return Array.from({ length: DSP_LIMITS.vars }, (_, i) => ({ name: `p${i}`, defaultValue: 0, minValue: -1e9, maxValue: 1e9, automationRate: 'a-rate' }))
  }

  private prog: DspProgram | null = null
  private alive = true
  private reported = false
  private lastStats = 0
  private sinceStats = 0
  private readonly vars: Float32Array[] = []
  private readonly names: string[]
  private bpm = 120
  private playing = false

  constructor(options: { processorOptions?: DspProcessorOptions }) {
    super()
    const o = options.processorOptions ?? { process: 'outL = inL\noutR = inR', vars: [] }
    this.names = (o.vars ?? []).slice(0, DSP_LIMITS.vars)
    for (let i = 0; i < this.names.length; i++) this.vars.push(ZERO)
    const r = compileDsp({ init: o.init, process: o.process }, { vars: this.names, sampleRate })
    if (!r.ok || !r.program) this.fail(r.errors.map(formatIssue).join('\n'))
    else {
      this.prog = r.program
      const err = this.prog.init()
      if (err) this.fail(err)
      else if (this.prog.notes.length) this.port.postMessage({ t: 'notes', notes: this.prog.notes })
      this.bpm = o.bpm && o.bpm > 0 ? o.bpm : 120
      this.playing = !!o.playing
      const beat = (o.beat ?? 0) + (o.at !== undefined ? ((currentTime - o.at) * this.bpm) / 60 : 0)
      this.prog.setClock(this.bpm, beat, this.playing)
    }
    this.port.onmessage = (e: MessageEvent) => {
      const d = e.data as 'stop' | Clock
      if (d === 'stop') this.alive = false
      else if (d && d.t === 'clock') this.clock(d)
    }
  }

  private fail(message: string): void {
    if (this.reported) return
    this.reported = true
    this.port.postMessage({ t: 'error', message })
  }

  /** Follow the song: re-anchor when the transport jumps (play, seek, loop) or the tempo changes; small drift is ignored. */
  private clock(c: Clock): void {
    const p = this.prog
    if (!p) return
    const bpm = c.bpm > 0 ? c.bpm : 120
    const want = c.beat + ((currentTime - c.at) * bpm) / 60
    if (bpm !== this.bpm || c.playing !== this.playing || Math.abs(want - p.beat) > 0.03) {
      this.bpm = bpm
      this.playing = c.playing
      p.setClock(bpm, want, c.playing)
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>): boolean {
    const out = outputs[0]
    const oL = out[0]
    if (!oL) return this.alive
    const oR = out[1] ?? oL
    const n = oL.length
    const main = inputs[0]
    const side = inputs[1]
    const iL = main && main.length ? main[0] : null
    const iR = main && main.length > 1 ? main[1] : iL
    const p = this.prog
    if (!p) {
      if (iL) oL.set(iL)
      else oL.fill(0)
      if (oR !== oL) {
        if (iR) oR.set(iR)
        else oR.fill(0)
      }
      return this.alive
    }
    for (let i = 0; i < this.vars.length; i++) this.vars[i] = params[`p${i}`] ?? ZERO
    const sL = side && side.length ? side[0] : null
    const sR = side && side.length > 1 ? side[1] : sL
    p.process(n, iL, iR, sL, sR, oL, oR, this.vars)
    if (p.error) this.fail(p.error)
    // Now and then: what the guards did (NaN resets, loops stopped at their cap).
    this.sinceStats += n
    if (this.sinceStats >= sampleRate) {
      this.sinceStats = 0
      const s = p.stats.nan + p.stats.loopCaps
      if (s !== this.lastStats) {
        this.lastStats = s
        this.port.postMessage({ t: 'stats', nan: p.stats.nan, loopCaps: p.stats.loopCaps, where: p.stats.loopCapWhere })
      }
    }
    return this.alive
  }
}

registerProcessor('stitch-dsp', DspProcessor)
