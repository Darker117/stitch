// What Model server → Load model keeps per model, without the UI (the `model_server` app tool uses it too): a text
// model's load options — Stitch's llama.cpp engine in `settings.llama.models[id]`, LM Studio in `settings.lmstudioLoad`
// (only what its REST load takes) — and the server's own name / inference defaults for it (`settings.serve.models`).
import type { LlmLoadTarget } from '@shared/llm-params'
import type { ServeInference, ServeModel } from '@shared/serve'
import type { LlamaModelLoad } from '@shared/types'
import { useSettings } from '@/stores/settings'

export type LoadEngine = 'llamacpp' | 'lmstudio'

/** The engine that loads this text model when Stitch can choose how (else undefined: it runs elsewhere). */
export const loadEngineOf = (m: ServeModel | undefined): LoadEngine | undefined => (m?.type === 'text' && !m.auto && (m.connectorKind === 'llamacpp' || m.connectorKind === 'lmstudio') ? m.connectorKind : undefined)

export const lmKey = (m: ServeModel): string => `${m.connectorId}::${m.model}`

export const fromLmTarget = (t: LlmLoadTarget): LlamaModelLoad => ({
  ...(t.contextLength ? { ctx: t.contextLength } : {}),
  ...(t.evalBatchSize ? { batch: t.evalBatchSize } : {}),
  ...(t.flashAttention !== undefined ? { flashAttn: t.flashAttention ? ('on' as const) : ('off' as const) } : {}),
  ...(t.offloadKvCache !== undefined ? { kvOffload: t.offloadKvCache } : {})
})

/** The form's values as what LM Studio's load takes. */
export const toLmTarget = (l: LlamaModelLoad): LlmLoadTarget => ({
  ...(l.ctx ? { contextLength: l.ctx } : {}),
  ...(l.batch ? { evalBatchSize: l.batch } : {}),
  ...(l.flashAttn && l.flashAttn !== 'auto' ? { flashAttention: l.flashAttn === 'on' } : {}),
  ...(l.kvOffload !== undefined ? { offloadKvCache: l.kvOffload } : {})
})

/** Only what's set. */
export function cleanLoad(l: LlamaModelLoad): LlamaModelLoad | undefined {
  const out = Object.fromEntries(Object.entries(l).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && !Number.isFinite(v)))) as LlamaModelLoad
  return Object.keys(out).length ? out : undefined
}

/** Keep (or forget) a model's load options. Settings merge deeply, so the old ones are cleared first. */
export async function keepLoad(m: ServeModel, load: LlamaModelLoad | undefined): Promise<void> {
  const update = useSettings.getState().update
  const clean = load ? cleanLoad(load) : undefined
  if (!m.model) return
  if (m.connectorKind === 'llamacpp') {
    await update({ llama: { models: { [m.model]: null } } } as never)
    if (clean) await update({ llama: { models: { [m.model]: clean } } } as never)
  } else {
    await update({ lmstudioLoad: { [lmKey(m)]: null } } as never)
    const t = clean ? toLmTarget(clean) : undefined
    if (t && Object.keys(t).length) await update({ lmstudioLoad: { [lmKey(m)]: t } } as never)
  }
}

/** Keep the server's own settings for a text model: its API identifier, its inference defaults. */
export async function keepServeModel(id: string, patch: { name?: string; inference?: ServeInference }): Promise<void> {
  const update = useSettings.getState().update
  const now = useSettings.getState().settings?.serve?.models?.[id] ?? {}
  const next = { ...now, ...patch }
  const name = next.name?.trim()
  const inference = next.inference && Object.values(next.inference).some((v) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)) ? next.inference : undefined
  await update({ serve: { models: { [id]: null } } } as never)
  if (name || inference) await update({ serve: { models: { [id]: { ...(name ? { name } : {}), ...(inference ? { inference } : {}) } } } } as never)
}
