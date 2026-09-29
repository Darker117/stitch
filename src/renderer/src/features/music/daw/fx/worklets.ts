// Loads the DAW's AudioWorklet processors (processors.js) into a context once. The module is served as a
// same-origin asset (allowed by the renderer CSP's script-src 'self'); a blob: copy is the fallback where
// a page allows blob scripts. When neither loads, effects fall back to native-node versions.
import processorsUrl from './processors.js?url&no-inline'
import processorsSource from './processors.js?raw'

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
