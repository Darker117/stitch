// Enhance: a short idea written out as a full prompt for the model that renders it, by the text model — an
// automation (`lib/flows.ts`), so the text model is placed next to the model that renders next and doesn't push it
// out. Used by the Studio's Gen Space and Extend (Generate has its own, with the same wording).
import { streamLlm } from './api'
import { defaultLlm } from './llm'
import { startFlow, type FlowRun } from './flows'

export const ENHANCE_SYSTEM = {
  image:
    'Rewrite the user idea as a single rich image-generation prompt: subject, action, setting, composition/camera, lighting, colour palette and style. 60–110 words, no preamble, no quotes.',
  video:
    'Rewrite the user idea as a MiniMax H3 video prompt. Use 1–3 shots like "[Shot 1] … [Shot 2] At 00:02.5 the camera cuts to …" with camera moves and action, keep people and places consistent across shots, then end with "Soundscape:" describing ambience, sound effects and music, and put any spoken lines in quotes with the speaker. 90–160 words, no preamble.',
  audio:
    'Rewrite the user idea as a concise music/sound generation prompt: genre, mood, instruments, tempo (BPM), production style — or for a sound effect, a vivid physical description. Under 50 words, no preamble.',
  /** A clip that carries an existing shot on from its last frame: one take, no lines (Extend adds those itself). */
  extend:
    'You write MiniMax H3 video prompts for a clip that CONTINUES an existing shot from the frame it ends on. Rewrite the user idea as ONE continuous take (no "[Shot 1]" or cuts unless they ask for one): what the camera does, what the people do next moment by moment, keeping the same people, outfits, place and light as before; then "Soundscape:" with ambience, sound effects and music. Write no spoken lines — they are added separately. 70–130 words, no preamble, no quotes around it.'
} as const

export type EnhanceKind = keyof typeof ENHANCE_SYSTEM

export class NoTextModelError extends Error {
  constructor() {
    super('Add a text model in Connectors to enhance prompts.')
  }
}

/**
 * The idea as a full prompt, streamed into `onText` as it's written. `recipeId` = the model that renders next (the
 * flow keeps room for it); `context` = extra lines for the text model (who is in the shot…).
 */
export async function enhancePrompt(opts: { text: string; kind: EnhanceKind; recipeId?: string; context?: string; onText?: (full: string) => void }): Promise<string> {
  const original = opts.text.trim()
  if (!original) return original
  if (!defaultLlm()) throw new NoTextModelError()
  const video = opts.kind === 'video' || opts.kind === 'extend'
  let run: FlowRun | undefined
  try {
    run = await startFlow({
      kind: opts.kind === 'extend' ? 'extend-enhance' : 'studio-enhance',
      label: 'Enhance',
      prompt: original,
      needs: { text: { purpose: 'creative', context: 2048 }, ...(opts.recipeId ? (video ? { video: { recipeId: opts.recipeId } } : opts.kind === 'image' ? { image: { intent: original, recipeId: opts.recipeId } } : {}) : {}) }
    })
    const llm = run.llm ?? defaultLlm()!
    const r = await run.step('text', () =>
      streamLlm({ connectorId: llm.connectorId, model: llm.model, system: ENHANCE_SYSTEM[opts.kind], messages: [{ role: 'user', content: `${opts.context ? `${opts.context}\n` : ''}${original}` }], maxTokens: 450, temperature: 0.8 }, (full) => opts.onText?.(full)).done
    )
    return r.text.trim() || original
  } finally {
    run?.done()
  }
}
