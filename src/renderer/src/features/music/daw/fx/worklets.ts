// Loads the DAW's AudioWorklet processors (processors.js) into a context once. The module is served as a
// same-origin asset (allowed by the renderer CSP's script-src 'self'); a blob: copy is the fallback where
// a page allows blob scripts. When neither loads, effects fall back to native-node versions.
//
// AI plugins' `dsp` nodes run in their own processor (`stitch-dsp`, fx/dsp.worklet.ts), bundled with the DSP
// language as one module (`?worker&url`: a same-origin script in builds, the dev server's module in dev).
import processorsUrl from './processors.js?url&no-inline'
import processorsSource from './processors.js?raw'
import dspWorkletUrl from './dsp.worklet.ts?worker&url'

const loaded = new WeakMap<BaseAudioContext, Promise<boolean>>()

export type WorkletName = 'stitch-gate' | 'stitch-limiter' | 'stitch-crusher'

async function load(ctx: BaseAudioContext): Promise<boolean> {
  if (!ctx.audioWorklet) return false
  try {
    await ctx.audioWorklet.addModule(processorsUrl)
    return true
  } catch (err) {
    console.warn('[daw] worklet module (asset) did not load:', err)
  }
  try {
    const url = URL.createObjectURL(new Blob([processorsSource], { type: 'text/javascript' }))
    try {
      await ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
    return true
  } catch (err) {
    console.warn('[daw] worklet module (blob) did not load — using native fallbacks:', err)
    return false
  }
}

/** True when the processors are available in this context. */
export function ensureWorklets(ctx: BaseAudioContext): Promise<boolean> {
  let p = loaded.get(ctx)
  if (!p) {
    p = load(ctx)
    loaded.set(ctx, p)
  }
  return p
}

/** A processor node, or undefined when worklets can't run here. */
export async function workletNode(ctx: BaseAudioContext, name: WorkletName, parameterData?: Record<string, number>): Promise<AudioWorkletNode | undefined> {
  if (!(await ensureWorklets(ctx))) return undefined
  try {
    return new AudioWorkletNode(ctx, name, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], parameterData })
  } catch (err) {
    console.warn(`[daw] ${name}:`, err)
    return undefined
  }
}

// ─── AI plugins' code nodes ──────────────────────────────────────────────────

const dspLoaded = new WeakMap<BaseAudioContext, Promise<boolean>>()

/** True when `stitch-dsp` is available in this context. */
export function ensureDspWorklet(ctx: BaseAudioContext): Promise<boolean> {
  let p = dspLoaded.get(ctx)
  if (!p) {
    p = ctx.audioWorklet
      ? ctx.audioWorklet.addModule(dspWorkletUrl).then(
          () => true,
          (err: unknown) => {
            console.warn('[daw] code-node worklet did not load — code nodes pass the sound through:', err)
            return false
          }
        )
      : Promise.resolve(false)
    dspLoaded.set(ctx, p)
  }
  return p
}

/** What a `stitch-dsp` node runs (fx/dsp.worklet.ts reads it from processorOptions). */
export interface DspNodeOptions {
  init?: string
  process: string
  /** Knob variables, in p0… order. */
  vars: string[]
  bpm?: number
  /** Song position (beats) at context time `at`. */
  beat?: number
  at?: number
  playing?: boolean
}

/**
 * A code node: input 0 = audio, input 1 = sidechain, one stereo output; `parameterData` = the knob variables'
 * starting values as p0…. Undefined when the worklet can't run here.
 */
export async function dspWorkletNode(ctx: BaseAudioContext, options: DspNodeOptions, parameterData: Record<string, number>): Promise<AudioWorkletNode | undefined> {
  if (!(await ensureDspWorklet(ctx))) return undefined
  try {
    return new AudioWorkletNode(ctx, 'stitch-dsp', {
      numberOfInputs: 2,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      parameterData,
      processorOptions: options
    })
  } catch (err) {
    console.warn('[daw] stitch-dsp:', err)
    return undefined
  }
}
