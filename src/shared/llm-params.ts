// Text-model parameters: the single source of truth for what each connector
// kind accepts, with ranges and help text. The UI (stories/play/ModelSettings)
// reads the metadata; the backends (main/services/llm/*) map the values to each
// API's own names and send only what the kind supports.
import type { LlmKind, LlmModelInfo } from './types'
import { abliterationModel } from './abliteration'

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

/** Sampling a story starts with on a model whose makers say how it writes best. */
export interface StorySampling {
  temperature: number
  topP: number
  /** 0 = off. */
  topK: number
  samplers?: LlmSamplers
}

/** Models with their own recommended sampling (by model id / file name). */
const MODEL_STORY_SAMPLING: { match: RegExp; sampling: StorySampling }[] = [
  // Hemmingway-1 Heretic V3's card: temperature 0.7 with min-p 0.1 (top-p / top-k left to min-p).
  { match: /hemmingway/i, sampling: { temperature: 0.7, topP: 1, topK: 0, samplers: { minP: 0.1 } } }
]

/** The sampling a story on `model` starts with; undefined = Stitch's own story defaults. */
export function storySamplingFor(model: string | undefined): StorySampling | undefined {
  return model ? MODEL_STORY_SAMPLING.find((m) => m.match.test(model))?.sampling : undefined
}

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
  device: ['temperature', 'topP', 'topK'],
  // Strata's server (serve/server.py): these, under llama.cpp's names too (repeat_penalty / repeat_last_n).
  strata: ['temperature', 'topP', 'topK', 'minP', 'repeatPenalty', 'repeatLastN', 'presencePenalty', 'frequencyPenalty', 'seed'],
  // Abliteration's request schema lists only these (no top_k / min_p / repetition_penalty — anything else is refused).
  abliteration: ['temperature', 'topP', 'presencePenalty', 'frequencyPenalty', 'seed'],
  // Codex's app-server takes no samplers (`services/llm/codex.ts`).
  codex: []
}

/** Server defaults that differ from the spec's, for what an unset control shows. */
const KIND_DEFAULTS: Partial<Record<LlmKind, Partial<Record<LlmParamKey, number>>>> = {
  openrouter: { minP: 0, repeatPenalty: 1, topK: 0, temperature: 1, topP: 1 },
  openai: { temperature: 1, topP: 1 },
  anthropic: { temperature: 1, topP: 1, topK: 0 },
  gemini: { temperature: 1, topP: 0.95 },
  ollama: { topP: 0.9, minP: 0 },
  llamacpp: { repeatPenalty: 1 },
  'openai-compatible': { repeatPenalty: 1 },
  // Qwen3.8-Flash-Next's own (its /props); min_p 0 and repetition 1 are its "off".
  strata: { temperature: 1, topP: 0.95, topK: 20, minP: 0, repeatPenalty: 1 }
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

/** Thinking modes the user can pick between (none or one = no toggle). Only what the server lists for the model. */
export function reasoningOptions(_kind: LlmKind, model?: LlmModelInfo): LlmReasoning[] {
  return model?.reasoning?.options ?? []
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

// ─── Thinking effort ─────────────────────────────────────────────────────────
//
// How much a model thinks before it answers, per chat (the composer's effort pill). One scale for every backend;
// `effortSupport` says what a kind / model really does with it and the backends map it:
// - native: the server takes levels — OpenAI `reasoning_effort`, OpenRouter `reasoning`, Gemini `reasoning_effort`,
//   Anthropic adaptive thinking + `output_config.effort` (or `budget_tokens` on older models), Ollama / LM Studio /
//   llama.cpp `reasoning_effort` for models that have levels (gpt-oss).
// - budget: models that only think on / off (Qwen3, DeepSeek-R1, `<think>` models on LM Studio, Ollama, llama.cpp):
//   Stitch counts the thinking as it streams and, at the level's budget (`EFFORT_BUDGET`), stops it and continues the
//   same turn with the thinking closed (`services/llm/budget.ts`) — so Low really thinks less than High.
// - none: the model doesn't think (the pill is hidden).
//
// Ultra sits above Max and isn't a model level: it's Max thinking (the model's highest level — `effectiveEffort`
// resolves it, so no backend ever sees 'ultra') plus multi-agent workflows — the agent writes a workflow and Stitch runs
// many helper agents through it (`@shared/workflows`). Called "Ultracode" in code chats (`ultraKindOf`).

export type ThinkingEffort = 'off' | 'low' | 'medium' | 'high' | 'max' | 'ultra'

export const EFFORT_LEVELS: { id: ThinkingEffort; label: string; help: string }[] = [
  { id: 'off', label: 'Off', help: 'Answers straight away, without thinking first.' },
  { id: 'low', label: 'Low', help: 'A quick think — fast answers for everyday requests.' },
  { id: 'medium', label: 'Medium', help: 'Thinks things through before answering.' },
  { id: 'high', label: 'High', help: 'Thinks hard — for tricky problems and multi-step work.' },
  { id: 'max', label: 'Max', help: 'As much thinking as the model can do. Slowest.' },
  { id: 'ultra', label: 'Ultra', help: 'Max thinking, and the agent plans the work as a workflow: many helper agents take it in phases at the same time, check each other and report back combined. The most thorough — and it uses your limits far faster.' }
]

export function isEffort(v: unknown): v is ThinkingEffort {
  return v === 'off' || v === 'low' || v === 'medium' || v === 'high' || v === 'max' || v === 'ultra'
}

/** Ultra = Max for the model (the orchestration is the agent's); every other level as it is. */
export function modelLevel(e: ThinkingEffort): Exclude<ThinkingEffort, 'ultra'> {
  return e === 'ultra' ? 'max' : e
}

export function effortLabel(e: ThinkingEffort): string {
  return EFFORT_LEVELS.find((l) => l.id === e)?.label ?? e
}

/** Budget forcing: thinking tokens each level may spend before Stitch closes the thinking (max = no limit). */
export const EFFORT_BUDGET: Record<Exclude<ThinkingEffort, 'off'>, number | undefined> = { low: 1024, medium: 4096, high: 12288, max: undefined, ultra: undefined }

/**
 * Off on a budget-forced model: thinking is switched off, and a server or template that ignores the switch is cut here
 * and the reply continued.
 */
export const OFF_BUDGET = 256

/** An exact thinking budget (`LlmRequest.thinkingBudget`, a story's budget slider): its range in tokens. */
export const THINK_BUDGET = { min: 256, max: 32768, step: 256 }

/** The level stories start at (they favour quick turns; the narrator's slider marks it). */
export const STORY_EFFORT: ThinkingEffort = 'low'

/** Anthropic `budget_tokens` for models that take a thinking budget (Haiku 4.5, Sonnet / Opus 4.5 and older). */
export const ANTHROPIC_BUDGET: Record<Exclude<ThinkingEffort, 'off'>, number> = { low: 2048, medium: 8192, high: 16384, max: 32000, ultra: 32000 }

/** Room on top of the reply for Claude's adaptive thinking (it counts against max_tokens). */
export const ANTHROPIC_HEADROOM: Record<Exclude<ThinkingEffort, 'off'>, number> = { low: 8000, medium: 16000, high: 32000, max: 64000, ultra: 64000 }

export interface EffortSupport {
  /** Levels this model can be set to (in order). Empty = it doesn't think. */
  levels: ThinkingEffort[]
  recommended: ThinkingEffort
  how: 'native' | 'budget' | 'none'
  /** The provider takes the thinking budget in tokens (Claude `budget_tokens`, OpenRouter `reasoning.max_tokens`). */
  budgetTokens?: boolean
}

const NONE: EffortSupport = { levels: [], recommended: 'off', how: 'none' }
const ALL: ThinkingEffort[] = ['off', 'low', 'medium', 'high', 'max']
const NO_OFF: ThinkingEffort[] = ['low', 'medium', 'high', 'max']

/** Claude models that think adaptively (effort sets the depth) — the 4.6+ families, and any family numbered 5 or up. */
export const CLAUDE_ADAPTIVE = /claude-(fable|mythos)|claude-(opus|sonnet|haiku)-4-[6-9]\b|claude-[a-z]+-([5-9]|[1-9]\d)\b/
/** Claude models whose thinking can't be switched off (effort only). */
export const CLAUDE_ALWAYS_THINKS = /claude-(fable|mythos)|claude-opus-5-5/
/** Claude models that think with a token budget (`budget_tokens`). */
export const CLAUDE_BUDGET = /claude-3-7|claude-(opus|sonnet|haiku)-4-[0-5]\b|claude-(opus|sonnet|haiku)-4-[0-5]-|claude-(opus|sonnet)-4-\d{8}|claude-haiku-4-5/

/** OpenAI reasoning models (o-series, GPT-5, gpt-oss) — not the GPT-5 chat builds, which take no reasoning effort. */
// GPT-5 and later (gpt-6…), the o-series, the codex builds.
const OPENAI_REASONING = /^(o\d|gpt-([5-9]|\d{2,})|gpt-oss|codex)/i
const OPENAI_CHAT = /^gpt-\d+(\.\d+)?-chat|^chatgpt-/i
/** GPT-5.1 and later: Off is `none` (GPT-5 itself has `minimal`). */
const OPENAI_NONE = /^gpt-(5\.([1-9]|\d{2,})|[6-9]|\d{2,})/i
/** Models that take `xhigh` (Max): GPT-5.2 and later, the Codex Max builds. */
const OPENAI_XHIGH = /^gpt-(5\.([2-9]|\d{2,})|[6-9]|\d{2,})|codex-max/i
const GEMINI_THINKING = /gemini-(2\.5|3|[4-9])|gemini-(flash|pro)(-lite)?-latest/i
/** Gemini Pro models think whatever they're told (no Off). */
const GEMINI_PRO = /gemini-[\d.]+-pro|gemini-pro-latest/i

/** Does this OpenAI model take `reasoning_effort` (and refuse temperature / top_p / penalties)? */
export function isOpenAiReasoning(id: string): boolean {
  return OPENAI_REASONING.test(id) && !OPENAI_CHAT.test(id)
}

/** OpenAI's `reasoning_effort` for a level (the model has it — `effortSupport`). */
export function openAiEffort(id: string, e: ThinkingEffort): string {
  if (e === 'off') return OPENAI_NONE.test(id) ? 'none' : 'minimal'
  if (e === 'max' || e === 'ultra') return OPENAI_XHIGH.test(id) ? 'xhigh' : 'high'
  return e
}

/** Open models that think, by name — for servers that don't say (a generic OpenAI-compatible server, a GGUF whose header isn't read yet). */
const THINKS_BY_NAME = /thinking|thinker|reason(ing|er)|(^|[-_/.\s])r1([-_.\s]|$)|qwq|gpt-oss|magistral|deepseek-v3\.[1-9]|deepseek-v[4-9]|glm-4\.[5-9]|glm-[5-9]|kimi-k2-thinking|seed-oss|exaone-deep|hermes-4|gemma-?4/i
/** …of those, the ones that always think (thinking can't be switched off — Off is their lowest level instead). */
const THINKS_ALWAYS = /thinking|thinker|reasoner|(^|[-_/.\s])r1([-_.\s]|$)|qwq|exaone-deep|kimi-k2-thinking|magistral/i

export function thinksByName(id: string): boolean {
  // Qwen3 hybrids think; their Instruct / Coder / VL builds don't.
  return THINKS_BY_NAME.test(id) || (/qwen-?3/i.test(id) && !/instruct|coder|embed|rerank|-vl|omni/i.test(id))
}

/** A model that thinks whatever it's told, by name (QwQ, DeepSeek-R1, *-Thinking-2507, Magistral…). */
export function thinksAlways(id: string): boolean {
  return THINKS_ALWAYS.test(id)
}

/** Budget-forced levels for a model known to think by name: no Off for the ones that always think. */
function byName(id: string): EffortSupport {
  return { levels: thinksAlways(id) ? NO_OFF : ALL, recommended: 'medium', how: 'budget' }
}

/**
 * How a chat template thinks (llama.cpp reads it from the GGUF): `levels` = it takes an effort (gpt-oss, newer Qwen),
 * `toggle` = thinking on / off (`enable_thinking`), `always` = it writes `<think>` blocks it can't skip, undefined = it
 * doesn't think — including templates that pre-fill an empty `<think></think>` (Qwen3 Instruct-style builds).
 */
export function templateThinking(tpl: string): 'levels' | 'toggle' | 'always' | undefined {
  if (!tpl) return undefined
  const levels = /reasoning_effort/.test(tpl)
  if (/enable_thinking|enable_reasoning|thinking_mode/.test(tpl)) return levels ? 'levels' : 'toggle'
  if (levels && /<\|channel\|>|<\|start\|>/.test(tpl)) return 'levels'
  // The reply always starts with an empty thinking block: the model was trained not to think.
  if (/add_generation_prompt[\s\S]{0,200}<think>(\\n|\s)*<\/think>/.test(tpl)) return undefined
  if (/<think>|<\|think\|>|\[THINK\]|<\|begin_of_thought\|>/.test(tpl)) return 'always'
  return undefined
}

/** What a model does with the effort scale (no levels = it doesn't think: no effort pill, no "Thinking" tag). */
export function effortSupport(kind: LlmKind, model?: Pick<LlmModelInfo, 'id' | 'reasoning' | 'thinks'>): EffortSupport {
  const id = (model?.id ?? '').toLowerCase()
  const opts = model?.reasoning?.options ?? []
  const levelled = opts.some((o) => o === 'low' || o === 'medium' || o === 'high')
  if (model?.thinks === false) return NONE
  const oss: EffortSupport = { levels: ['low', 'medium', 'high'], recommended: 'medium', how: 'native' }
  switch (kind) {
    case 'anthropic':
      if (CLAUDE_ADAPTIVE.test(id)) return { levels: CLAUDE_ALWAYS_THINKS.test(id) ? NO_OFF : ALL, recommended: 'medium', how: 'native' }
      if (CLAUDE_BUDGET.test(id)) return { levels: ALL, recommended: 'off', how: 'native', budgetTokens: true }
      return NONE
    case 'openai': {
      if (!isOpenAiReasoning(id)) return NONE
      const levels: ThinkingEffort[] = /^gpt-([5-9]|\d{2,})|^gpt-oss/.test(id) ? ['off', 'low', 'medium', 'high'] : ['low', 'medium', 'high']
      return { levels: OPENAI_XHIGH.test(id) ? [...levels, 'max'] : levels, recommended: 'medium', how: 'native' }
    }
    case 'gemini':
      return GEMINI_THINKING.test(id) ? { levels: GEMINI_PRO.test(id) ? ['low', 'medium', 'high'] : ['off', 'low', 'medium', 'high'], recommended: 'medium', how: 'native' } : NONE
    case 'openrouter':
      // Routes that always reason (R1, Gemini Pro…) have no Off; a budget goes as reasoning.max_tokens.
      return opts.length ? { levels: thinksAlways(id) || GEMINI_PRO.test(id) ? NO_OFF : ALL, recommended: 'medium', how: 'native', budgetTokens: true } : NONE
    case 'ollama':
      // Older Ollama doesn't report thinking: the name decides then.
      if (/gpt-oss/.test(id) && (opts.length || thinksByName(id))) return oss
      if (opts.length) return { levels: ALL, recommended: 'medium', how: 'budget' }
      return thinksByName(id) ? byName(id) : NONE
    case 'lmstudio':
      // LM Studio often lists no reasoning for R1 distills / QwQ (and never on its older API): the name decides then.
      if (!opts.length) return /gpt-oss/.test(id) ? oss : thinksByName(id) ? byName(id) : NONE
      // Max = its xhigh (LM Studio 0.4.8+): the top stop the effort slider (and its Max animation) offers everywhere
      if (levelled) return { levels: [...(opts.includes('off') ? (['off'] as const) : []), 'low', 'medium', 'high', 'max'], recommended: 'medium', how: 'native' }
      return { levels: opts.includes('off') ? ALL : NO_OFF, recommended: 'medium', how: 'budget' }
    case 'strata':
      // Qwen3.8-Flash-Next takes none / low / medium / high (high = its xhigh) and a hard thinking budget
      // (reasoning_budget_tokens). Its default is high. High thinks within High's budget and Max without a limit
      // (`openai.ts effortFields`), so the slider's Max stop is real here too.
      return { levels: ['off', 'low', 'medium', 'high', 'max'], recommended: 'medium', how: 'native', budgetTokens: true }
    case 'abliteration': {
      // Each model's own levels (`@shared/abliteration`); one it adds later gets the whole ladder, which its API maps
      // onto what the model has.
      const known = abliterationModel(id)
      return known ? { levels: known.levels, recommended: known.recommended, how: 'native' } : { levels: ALL, recommended: 'medium', how: 'native' }
    }
    case 'codex':
      // What the plan's model lists; there's no way to switch thinking off, and Max is its top level (`codexEffort`).
      return { levels: [...(opts.length ? (['low', 'medium', 'high'] as const).filter((o) => opts.includes(o)) : (['low', 'medium', 'high'] as const)), ...(!opts.length || model?.reasoning?.xhigh ? (['max'] as const) : [])], recommended: 'medium', how: 'native' }
    case 'llamacpp':
    case 'openai-compatible': {
      if (/gpt-oss/.test(id)) return oss
      // llama.cpp: the GGUF's chat template says (`thinks`, `reasoning`); a generic server only has the name. Levels act
      // through budget forcing (and enable_thinking off).
      if (opts.length) return { levels: opts.includes('off') ? ALL : NO_OFF, recommended: 'medium', how: 'budget' }
      return model?.thinks || (model?.thinks === undefined && thinksByName(id)) ? byName(id) : NONE
    }
    default:
      return NONE
  }
}

/** The level a request runs at: the chat's choice when the model has it (else the nearest it has), else recommended. */
export function effectiveEffort(support: EffortSupport, chosen: ThinkingEffort | undefined): ThinkingEffort | undefined {
  if (!support.levels.length) return undefined
  if (!chosen) return support.recommended
  // Ultra thinks at Max (the model's highest level); the workflows are the agent's part.
  if (chosen === 'ultra') chosen = 'max'
  if (support.levels.includes(chosen)) return chosen
  const order = ALL.indexOf(chosen)
  // The nearest level the model has, preferring the next one up (Off on a model that always thinks = its lowest).
  return [...support.levels].sort((a, b) => Math.abs(ALL.indexOf(a) - order) - Math.abs(ALL.indexOf(b) - order) || ALL.indexOf(b) - ALL.indexOf(a))[0]
}

/** The older on/off switch for code that still speaks it (story turns, the model bridge). */
export function effortFromReasoning(r: LlmReasoning | undefined): ThinkingEffort | undefined {
  if (!r) return undefined
  return r === 'on' ? 'medium' : r
}

/** Tokens added to a reply's cap for thinking at each level (servers count thinking against max tokens). */
export const EFFORT_HEADROOM: Record<Exclude<ThinkingEffort, 'off'>, number> = { low: 2048, medium: 8192, high: 16384, max: 32768, ultra: 32768 }

/** An exact thinking budget, kept inside `THINK_BUDGET`. */
export function clampBudget(n: number): number {
  return Math.max(THINK_BUDGET.min, Math.min(THINK_BUDGET.max, Math.round(n)))
}

/** Does this model take an exact thinking budget (`LlmRequest.thinkingBudget`)? Budget-forced models, Claude's budget models, OpenRouter. */
export function takesBudget(kind: LlmKind, model: string | { id: string } | undefined, support: EffortSupport): boolean {
  if (!support.levels.length) return false
  const id = (typeof model === 'string' ? model : (model?.id ?? '')).toLowerCase()
  return support.how === 'budget' || !!support.budgetTokens || (kind === 'anthropic' && CLAUDE_BUDGET.test(id)) || kind === 'openrouter'
}

/**
 * Tokens of thinking room a request gets on top of its reply cap — exactly what main adds (`services/llm` runLlm, and
 * `anthropicThinking` for Claude) before it clamps to the model's output cap, so the renderer can size the context and
 * the compaction point the same way. 0 when the model doesn't think or `effort` is unset or Off — except Off on a
 * budget-forced model (`OFF_BUDGET`: a server that ignores the switch is cut there). `budget` = `thinkingBudget`.
 */
export function thinkingRoom(kind: LlmKind, support: EffortSupport, effort?: ThinkingEffort, budget?: number): number {
  if (!effort || support.how === 'none') return 0
  const e = effectiveEffort(support, effort)
  if (!e) return 0
  const exact = budget !== undefined && budget > 0 && takesBudget(kind, undefined, support) ? clampBudget(budget) : undefined
  if (support.how === 'budget') return e === 'off' ? OFF_BUDGET : (exact ?? EFFORT_BUDGET[e] ?? EFFORT_HEADROOM.max)
  if (e === 'off') return 0
  if (kind === 'anthropic') return support.budgetTokens ? Math.max(1024, exact ?? ANTHROPIC_BUDGET[e]) : ANTHROPIC_HEADROOM[e]
  return exact ?? EFFORT_HEADROOM[e]
}

/**
 * Tokens of a loaded context to keep free for thinking (stories budget their prompt with it): 0 on servers that don't
 * load the model with a context, and when it doesn't think. The level's budget on budget-forced models (16k for Max),
 * the headroom on models with levels — or `budget` when given.
 */
export function thinkReserve(kind: LlmKind, effort: ThinkingEffort | undefined, how: EffortSupport['how'], budget?: number): number {
  if (!CONTEXT_LOADS.includes(kind) || !effort || effort === 'off' || how === 'none') return 0
  return budget ?? (how === 'budget' ? (EFFORT_BUDGET[effort] ?? 16384) : EFFORT_HEADROOM[effort])
}

// ─── Harness effort ──────────────────────────────────────────────────────────
//
// Agent harnesses (DeepSeek Harness, Codex, Gemini CLI…) offer their own reasoning values (ACP config option
// `reasoning_effort`: none / minimal / low / medium / high / xhigh / max, or only some of them). Each sits on Stitch's
// scale; a level the harness lacks runs at the nearest one it has (the higher one on a tie).

const HARNESS_RANK: Record<string, number> = { none: 0, minimal: 0, off: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 4 }
/** Among values on the same step: the plainest first (Off = none before minimal, Max = max before xhigh). */
const HARNESS_PREFER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'max', 'xhigh']

/** The harness value for a Stitch level: the same step, else the nearest it has (higher on a tie). Undefined = it has no levels. */
export function nearestHarnessValue(e: ThinkingEffort, values: string[]): string | undefined {
  const want = ALL.indexOf(modelLevel(e))
  let best: { v: string; rank: number } | undefined
  for (const v of values) {
    const rank = HARNESS_RANK[v.toLowerCase()]
    if (rank === undefined) continue
    if (!best) {
      best = { v, rank }
      continue
    }
    const d = Math.abs(rank - want)
    const bd = Math.abs(best.rank - want)
    const better = d < bd || (d === bd && rank > best.rank) || (d === bd && rank === best.rank && HARNESS_PREFER.indexOf(v.toLowerCase()) < HARNESS_PREFER.indexOf(best.v.toLowerCase()))
    if (better) best = { v, rank }
  }
  return best?.v
}

/** What a harness's reasoning values give the effort pill (`current` = the value it runs at now: shown as recommended). */
export function harnessEffortSupport(values: string[], current?: string): EffortSupport {
  const ranks = new Set(values.map((v) => HARNESS_RANK[v.toLowerCase()]).filter((r): r is number => r !== undefined))
  const levels = ALL.filter((_, i) => ranks.has(i))
  if (!levels.length) return NONE
  const now = current === undefined ? undefined : HARNESS_RANK[current.toLowerCase()]
  const recommended = now !== undefined && ranks.has(now) ? ALL[now] : effectiveEffort({ levels, recommended: levels[0], how: 'native' }, 'medium')!
  return { levels, recommended, how: 'native' }
}
