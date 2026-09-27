// Text-model parameters: the single source of truth for what each connector
// kind accepts, with ranges and help text. The UI (stories/play/ModelSettings)
// reads the metadata; the backends (main/services/llm/*) map the values to each
// API's own names and send only what the kind supports.
import type { LlmKind, LlmModelInfo } from './types'

/** Samplers beyond temperature / top P / top K. Unset = the server's own default (nothing is sent). */
export interface LlmSamplers {
  minP?: number
  typicalP?: number
  /** OpenRouter's Top A. */
  topA?: number
  /** llama.cpp top-nσ; 0 = off. */
  topNSigma?: number
  /** 1 = off. OpenRouter calls it repetition_penalty. */
  repeatPenalty?: number
  repeatLastN?: number
  presencePenalty?: number
  frequencyPenalty?: number
  /** Fixed seed for repeatable replies; unset = random. */
  seed?: number
  /** 0 = off, 1 = Mirostat, 2 = Mirostat 2.0. */
  mirostat?: number
  mirostatTau?: number
  mirostatEta?: number
  /** DRY ("Don't Repeat Yourself"); 0 = off. */
  dryMultiplier?: number
  dryBase?: number
  dryAllowedLength?: number
  dryPenaltyLastN?: number
  /** XTC ("Exclude Top Choices"); 0 = off. */
  xtcProbability?: number
  xtcThreshold?: number
}

export const SAMPLER_KEYS = [
  'minP',
  'typicalP',
  'topA',
  'topNSigma',
  'repeatPenalty',
  'repeatLastN',
  'presencePenalty',
  'frequencyPenalty',
  'seed',
  'mirostat',
  'mirostatTau',
  'mirostatEta',
  'dryMultiplier',
  'dryBase',
  'dryAllowedLength',
  'dryPenaltyLastN',
  'xtcProbability',
  'xtcThreshold'
] as const satisfies readonly (keyof LlmSamplers)[]

/** Thinking for models that can switch it. Unset = the model's default. */
export type LlmReasoning = 'off' | 'on' | 'low' | 'medium' | 'high'

/** How a local server loads the model (LM Studio; Ollama takes the batch size per request). Unset = the server's default. */
export interface LlmLoadOptions {
  flashAttention?: boolean
  /** Keep the KV cache in VRAM (off = system RAM). */
  offloadKvCache?: boolean
  evalBatchSize?: number
}

/** What a model should be loaded with. */
export interface LlmLoadTarget extends LlmLoadOptions {
  contextLength?: number
}

/** A model's load state on a server Stitch can load models on (LM Studio). */
export interface LlmLoadState {
  connectorId: string
  model: string
  /** `unsupported` = this server can't load models on request (older LM Studio); `offline` = not reachable. */
  state: 'unloaded' | 'loading' | 'loaded' | 'error' | 'offline' | 'unsupported'
  /** The loaded instance (LM Studio instance id). */
  instanceId?: string
  contextLength?: number
  maxContextLength?: number
  options?: LlmLoadOptions & { parallel?: number }
  /** What is being loaded, or what failed to load. */
  target?: LlmLoadTarget
  error?: string
  /** When the current load started (ms). */
  since?: number
}

export type LlmParamKey = 'temperature' | 'topP' | 'topK' | keyof LlmSamplers

export interface LlmParamSpec {
  key: LlmParamKey
  label: string
  help: string
  min: number
  max: number
  step: number
  /** What the control shows while unset — the usual server default. */
  default: number
  /** The value that switches this sampler off, if it has one. */
  off?: number
  /** `common` is shown up top; the rest sit under "Advanced samplers". */
  group: 'common' | 'penalties' | 'mirostat' | 'dry' | 'xtc' | 'other'
  /** Only meaningful while this other parameter is on (e.g. DRY base needs a DRY multiplier). */
  needs?: LlmParamKey
  /** `seed` = number field with a Random reset; `choice` = segmented choices. Default: slider. */
  control?: 'slider' | 'seed' | 'choice'
  choices?: { value: number; label: string }[]
}

export const PARAM_SPECS: LlmParamSpec[] = [
  { key: 'temperature', label: 'Temperature', help: 'Higher is more surprising, lower is more focused.', min: 0, max: 2, step: 0.05, default: 0.8, group: 'common' },
  { key: 'topP', label: 'Top P', help: 'Nucleus sampling — lower keeps the AI on the likeliest paths. 1 turns it off.', min: 0.05, max: 1, step: 0.01, default: 0.95, off: 1, group: 'common' },
  { key: 'topK', label: 'Top K', help: 'Only sample from the K most likely tokens. 0 turns it off.', min: 0, max: 200, step: 1, default: 40, off: 0, group: 'common' },
  { key: 'minP', label: 'Min P', help: 'Drop tokens less likely than this share of the top token — keeps prose coherent at high temperature. 0 turns it off.', min: 0, max: 1, step: 0.01, default: 0.05, off: 0, group: 'common' },
  { key: 'repeatPenalty', label: 'Repetition penalty', help: 'Discourages reusing recent words. 1 turns it off.', min: 1, max: 2, step: 0.01, default: 1.1, off: 1, group: 'common' },
  { key: 'presencePenalty', label: 'Presence penalty', help: 'Nudges the AI toward new words and topics once something has appeared at all.', min: 0, max: 2, step: 0.05, default: 0, off: 0, group: 'penalties' },
  { key: 'frequencyPenalty', label: 'Frequency penalty', help: 'Penalises words the more often they have already appeared.', min: 0, max: 2, step: 0.05, default: 0, off: 0, group: 'penalties' },
  { key: 'repeatLastN', label: 'Penalty range', help: 'How many recent tokens the repetition penalties look at. 0 turns them off.', min: 0, max: 4096, step: 16, default: 64, group: 'penalties' },
  { key: 'typicalP', label: 'Typical P', help: 'Locally typical sampling — keeps tokens close to the expected surprise. 1 turns it off.', min: 0.05, max: 1, step: 0.01, default: 1, off: 1, group: 'other' },
  { key: 'topA', label: 'Top A', help: 'Drops tokens far below the top token (scaled by its probability squared). 0 turns it off.', min: 0, max: 1, step: 0.01, default: 0, off: 0, group: 'other' },
  { key: 'topNSigma', label: 'Top nσ', help: 'Keeps tokens within n standard deviations of the top one — stable even at high temperature. 0 turns it off.', min: 0, max: 5, step: 0.1, default: 0, off: 0, group: 'other' },
  { key: 'seed', label: 'Seed', help: 'The same seed with the same settings and story gives the same reply. Empty = random.', min: 0, max: 2 ** 31 - 1, step: 1, default: 0, group: 'other', control: 'seed' },
  {
    key: 'mirostat',
    label: 'Mirostat',
    help: 'Steers toward a steady level of surprise instead of Top K / Top P.',
    min: 0,
    max: 2,
    step: 1,
    default: 0,
    off: 0,
    group: 'mirostat',
    control: 'choice',
    choices: [
      { value: 0, label: 'Off' },
      { value: 1, label: 'Mirostat' },
      { value: 2, label: 'Mirostat 2' }
    ]
  },
  { key: 'mirostatTau', label: 'Target surprise (τ)', help: 'Higher gives more varied text.', min: 0, max: 10, step: 0.1, default: 5, group: 'mirostat', needs: 'mirostat' },
  { key: 'mirostatEta', label: 'Learning rate (η)', help: 'How quickly Mirostat adapts.', min: 0, max: 1, step: 0.01, default: 0.1, group: 'mirostat', needs: 'mirostat' },
  { key: 'dryMultiplier', label: 'DRY', help: "Don't Repeat Yourself: penalises repeating longer phrases from the story. 0 turns it off; 0.8 is a good start.", min: 0, max: 5, step: 0.05, default: 0, off: 0, group: 'dry' },
  { key: 'dryBase', label: 'DRY base', help: 'How fast the penalty grows with the length of the repeat.', min: 1, max: 4, step: 0.05, default: 1.75, group: 'dry', needs: 'dryMultiplier' },
  { key: 'dryAllowedLength', label: 'DRY allowed length', help: 'Repeats up to this many tokens are never penalised.', min: 1, max: 20, step: 1, default: 2, group: 'dry', needs: 'dryMultiplier' },
  { key: 'dryPenaltyLastN', label: 'DRY range', help: 'How many recent tokens DRY scans. Default = the whole context.', min: 64, max: 16384, step: 64, default: 4096, group: 'dry', needs: 'dryMultiplier' },
  { key: 'xtcProbability', label: 'XTC', help: 'Exclude Top Choices: how often the likeliest tokens are cut for more creative prose. 0 turns it off.', min: 0, max: 1, step: 0.01, default: 0, off: 0, group: 'xtc' },
  { key: 'xtcThreshold', label: 'XTC threshold', help: 'Only tokens above this probability can be cut.', min: 0, max: 0.5, step: 0.01, default: 0.1, group: 'xtc', needs: 'xtcProbability' }
]

export const PARAM_GROUP_LABEL: Record<LlmParamSpec['group'], string> = {
  common: 'Sampling',
  penalties: 'Repetition',
  mirostat: 'Mirostat',
  dry: 'DRY',
  xtc: 'XTC',
  other: 'Other'
}

const LLAMA: LlmParamKey[] = [
  'temperature',
  'topP',
  'topK',
  'minP',
  'repeatPenalty',
  'presencePenalty',
  'frequencyPenalty',
  'repeatLastN',
  'typicalP',
  'topNSigma',
  'seed',
  'mirostat',
  'mirostatTau',
  'mirostatEta',
  'dryMultiplier',
  'dryBase',
  'dryAllowedLength',
  'dryPenaltyLastN',
  'xtcProbability',
  'xtcThreshold'
]

/**
 * What each connector kind accepts. LM Studio's OpenAI endpoint was checked
 * against a live server (it ignores typical_p, mirostat, DRY, XTC and
 * repeat_last_n); `openai-compatible` gets llama.cpp's names (llama-server,
 * KoboldCpp, TabbyAPI, text-generation-webui and vLLM ignore what they don't know).
 */
export const PARAM_SUPPORT: Record<LlmKind, readonly LlmParamKey[]> = {
  openai: ['temperature', 'topP', 'presencePenalty', 'frequencyPenalty', 'seed'],
  anthropic: ['temperature', 'topP', 'topK'],
  gemini: ['temperature', 'topP', 'presencePenalty', 'frequencyPenalty', 'seed'],
  openrouter: ['temperature', 'topP', 'topK', 'minP', 'topA', 'repeatPenalty', 'presencePenalty', 'frequencyPenalty', 'seed'],
  lmstudio: ['temperature', 'topP', 'topK', 'minP', 'repeatPenalty', 'presencePenalty', 'frequencyPenalty', 'seed'],
  ollama: ['temperature', 'topP', 'topK', 'minP', 'typicalP', 'repeatPenalty', 'repeatLastN', 'presencePenalty', 'frequencyPenalty', 'seed'],
  llamacpp: LLAMA,
  'openai-compatible': LLAMA,
  device: ['temperature', 'topP', 'topK']
}

/** Server defaults that differ from the spec's, for what an unset control shows. */
const KIND_DEFAULTS: Partial<Record<LlmKind, Partial<Record<LlmParamKey, number>>>> = {
  openrouter: { minP: 0, repeatPenalty: 1, topK: 0, temperature: 1, topP: 1 },
  openai: { temperature: 1, topP: 1 },
  anthropic: { temperature: 1, topP: 1, topK: 0 },
  gemini: { temperature: 1, topP: 0.95 },
  ollama: { topP: 0.9, minP: 0 },
  llamacpp: { repeatPenalty: 1 },
  'openai-compatible': { repeatPenalty: 1 }
}

/** Load options each kind can apply. */
export const LOAD_SUPPORT: Partial<Record<LlmKind, readonly (keyof LlmLoadOptions)[]>> = {
  lmstudio: ['flashAttention', 'offloadKvCache', 'evalBatchSize'],
  ollama: ['evalBatchSize']
}

/** Kinds whose server really loads the model with the requested context length (the rest only budget the prompt). */
export const CONTEXT_LOADS: readonly LlmKind[] = ['lmstudio', 'ollama', 'llamacpp', 'device']

export function paramSpec(key: LlmParamKey): LlmParamSpec {
  return PARAM_SPECS.find((p) => p.key === key)!
}

/** Does this connector kind (and model, when the server lists per-model parameters) accept `key`? */
export function supportsParam(kind: LlmKind, key: LlmParamKey, model?: LlmModelInfo): boolean {
  if (!PARAM_SUPPORT[kind]?.includes(key)) return false
  if (model?.samplers) return model.samplers.includes(key)
  return true
}

/** The parameters to show for this kind/model, in display order. */
export function paramsFor(kind: LlmKind, model?: LlmModelInfo): LlmParamSpec[] {
  return PARAM_SPECS.filter((p) => supportsParam(kind, p.key, model))
}

/** The spec with this kind's range and unset value (Anthropic caps temperature at 1). */
export function paramFor(spec: LlmParamSpec, kind: LlmKind): LlmParamSpec {
  const def = KIND_DEFAULTS[kind]?.[spec.key]
  let out = def === undefined ? spec : { ...spec, default: def }
  if (spec.key === 'temperature' && kind === 'anthropic') out = { ...out, max: 1 }
  return out
}

/** Is `value` the sampler's "off" position? */
export function isOff(spec: LlmParamSpec, value: number | undefined): boolean {
  return value === undefined || (spec.off !== undefined && value === spec.off)
}

/** Thinking modes the user can pick between (none or one = no toggle). */
export function reasoningOptions(kind: LlmKind, model?: LlmModelInfo): LlmReasoning[] {
  if (model?.reasoning?.options.length) return model.reasoning.options
  // Stitch's llama.cpp: chat templates that know `enable_thinking` (Qwen3 and friends) honour it.
  if (kind === 'llamacpp') return ['off', 'on']
  return []
}

export function formatParam(spec: Pick<LlmParamSpec, 'choices' | 'off' | 'step'>, v: number): string {
  if (spec.choices) return spec.choices.find((c) => c.value === v)?.label ?? String(v)
  if (spec.off !== undefined && v === spec.off) return 'Off'
  if (spec.step >= 1) return Math.round(v).toLocaleString()
  const digits = spec.step >= 0.1 ? 1 : 2
  return v.toFixed(digits)
}

/** Copy only the sampler fields that are set (for building a request from stored settings). */
export function pickSamplers(src: LlmSamplers | undefined): LlmSamplers {
  const out: LlmSamplers = {}
  if (!src) return out
  for (const k of SAMPLER_KEYS) {
    const v: unknown = src[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

/** Load options that are set. */
export function pickLoad(src: LlmLoadOptions | undefined): LlmLoadOptions | undefined {
  if (!src) return undefined
  const out: LlmLoadOptions = {}
  if (typeof src.flashAttention === 'boolean') out.flashAttention = src.flashAttention
  if (typeof src.offloadKvCache === 'boolean') out.offloadKvCache = src.offloadKvCache
  if (typeof src.evalBatchSize === 'number') out.evalBatchSize = src.evalBatchSize
  return Object.keys(out).length ? out : undefined
}
