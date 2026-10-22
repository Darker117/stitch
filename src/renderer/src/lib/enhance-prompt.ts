// Enhance: a short idea written out as a full prompt for the model that renders it, by the text model — an
// automation (`lib/flows.ts`), so the text model is placed next to the model that renders next and doesn't push it
// out. Used by the Studio's Gen Space and Extend (Generate has its own flow with the same wording, `@shared/enhance`).
// It never asks to unload the user's own models (a declined or dismissed ask used to end Enhance silently), and when
// the planner can't help the text model is asked directly. Tags (`@image1`, `@Ren Kuroe`) are kept as they are. How much
// it writes follows the idea: every shot it asks for, its lines word for word, the clip's length (`enhanceSpec`).
import { enhanceSpec, type EnhanceKind } from '@shared/enhance'
import { streamLlm } from './api'
import { defaultLlm } from './llm'
import { isFlowCanceled, startFlow, type FlowRun } from './flows'

export type { EnhanceKind }

export class NoTextModelError extends Error {
  constructor() {
    super('Add a text model in Connectors to enhance prompts.')
  }
}

/**
 * The idea as a full prompt, streamed into `onText` as it's written. `recipeId` = the model that renders next (the
 * flow keeps room for it); `context` = extra lines for the text model (who is in the shot…); `seconds` = the clip's
 * length (a long scene's: with `clips`).
 */
export async function enhancePrompt(opts: { text: string; kind: EnhanceKind; recipeId?: string; context?: string; seconds?: number; clips?: number; onText?: (full: string) => void }): Promise<string> {
  const original = opts.text.trim()
  if (!original) return original
  if (!defaultLlm()) throw new NoTextModelError()
  const video = opts.kind === 'video' || opts.kind === 'extend' || opts.kind === 'scene'
  const spec = enhanceSpec(opts.kind, original, { seconds: opts.seconds, clips: opts.clips })
  let run: FlowRun | undefined
  try {
    run = await startFlow({
      kind: opts.kind === 'extend' ? 'extend-enhance' : 'studio-enhance',
      label: 'Enhance',
      prompt: original,
      // A rewrite isn't worth unloading the user's own models for: room comes from what Stitch loaded, else it takes turns.
      consent: 'denied',
      needs: { text: { purpose: 'creative', context: Math.max(2048, spec.maxTokens + 1536) }, ...(opts.recipeId ? (video ? { video: { recipeId: opts.recipeId } } : opts.kind === 'image' ? { image: { intent: original, recipeId: opts.recipeId } } : {}) : {}) }
    })
  } catch (err) {
    if (isFlowCanceled(err)) throw err
    // No plan (an older PC, the planner failed): the default text model as it is.
    console.warn('[enhance] planning failed, asking the text model directly', err)
  }
  try {
    const llm = run?.llm ?? defaultLlm()!
    // a low effort: thinking gets its own room on top, so it never eats the prompt (a thinking model used to stop mid-shot)
    const ask = (): Promise<{ text: string }> =>
      streamLlm({ connectorId: llm.connectorId, model: llm.model, system: spec.system, messages: [{ role: 'user', content: `${opts.context ? `${opts.context}\n` : ''}${original}` }], maxTokens: spec.maxTokens, temperature: 0.8, effort: 'low' }, (full) => opts.onText?.(full)).done
    const r = run ? await run.step('text', ask) : await ask()
    return r.text.trim() || original
  } catch (err) {
    console.warn('[enhance] failed', err)
    throw err
  } finally {
    run?.done()
  }
}
