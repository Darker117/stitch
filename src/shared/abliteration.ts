// Abliteration (api.abliteration.ai, docs.abliteration.ai): hosted open-weight models with their refusals removed,
// behind an OpenAI-compatible Chat Completions API (`Authorization: Bearer ak_…`). Its request schema refuses any field
// it doesn't list (a 422), so the `abliteration` connector kind sends only what it takes — `llm-params.ts PARAM_SUPPORT`
// (temperature, top_p, penalties, seed) and `openai.ts effortFields` (`reasoning_effort`). `/v1/models` lists each
// model's context, output cap, inputs and samplers; this table fills in what it doesn't say and stands in for the list
// when it can't be read, so the picker always has the models.

/** Thinking levels as `llm-params.ts ThinkingEffort` names them (kept here so this module imports nothing). */
type Level = 'off' | 'low' | 'medium' | 'high' | 'max'

export const ABLITERATION_URL = 'https://api.abliteration.ai/v1'
export const ABLITERATION_DOCS = 'https://docs.abliteration.ai/quickstart'

export interface AbliterationModel {
  id: string
  name: string
  /** Shared between the prompt and the reply. */
  contextLength: number
  maxOutput: number
  vision: boolean
  /** The levels it really has (their docs, "Reasoning effort"): the API maps other values onto these. */
  levels: Level[]
  /** Its own default. */
  recommended: Level
  deprecated?: boolean
}

export const ABLITERATION_MODELS: AbliterationModel[] = [
  // Off / low / high / max: `minimal` is its low, `medium` and `xhigh` its high. Default high.
  { id: 'abliterated-model-large-flash', name: 'Abliterated Large Flash', contextLength: 1_048_576, maxOutput: 262_144, vision: true, levels: ['off', 'low', 'high', 'max'], recommended: 'high' },
  // Every level; its top is xhigh (it refuses max). Default = its own depth.
  { id: 'abliterated-model', name: 'Abliterated Model', contextLength: 262_144, maxOutput: 262_134, vision: true, levels: ['off', 'low', 'medium', 'high', 'max'], recommended: 'medium' },
  // Can't stop thinking (none runs at low with the trace hidden). Default max.
  { id: 'abliterated-model-large-v2', name: 'Abliterated Large v2', contextLength: 1_000_000, maxOutput: 999_990, vision: false, levels: ['low', 'high', 'max'], recommended: 'high' },
  { id: 'abliterated-model-large', name: 'Abliterated Large', contextLength: 1_000_000, maxOutput: 999_990, vision: false, levels: ['off', 'high', 'max'], recommended: 'high', deprecated: true }
]

export function abliterationModel(id: string): AbliterationModel | undefined {
  const want = id.trim().toLowerCase()
  return ABLITERATION_MODELS.find((m) => m.id === want)
}

/** Their `reasoning_effort` for a level the model has: `none` for Off; Max is `max`, except the base model's `xhigh`. */
export function abliterationEffort(id: string, e: Level | 'ultra'): string {
  if (e === 'off') return 'none'
  if (e === 'max' || e === 'ultra') return id.trim().toLowerCase() === 'abliterated-model' ? 'xhigh' : 'max'
  return e
}
