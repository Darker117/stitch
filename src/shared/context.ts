// A chat's context use: the parts of what the model reads (for the composer's context popover), the context windows of
// hosted models the providers don't list, token estimates where nothing reports exact counts, and the numbers in words
// ("683.8k / 1M (68%)"). The renderer fills `Chat.usage` (`lib/agent/context.ts`); the harness reports its own.

export type ContextPart = 'system' | 'tools' | 'messages' | 'results' | 'files' | 'summary' | 'reasoning' | 'reply'

/** Bar order, labels and colour tokens (the popover's segmented bar and legend). */
export const CONTEXT_PARTS: { id: ContextPart; label: string; help: string }[] = [
  { id: 'system', label: 'Instructions', help: 'The agent’s instructions, the app map, skills and your project' },
  { id: 'tools', label: 'Tools', help: 'Descriptions of the tools it can call' },
  { id: 'summary', label: 'Summary', help: 'The summary of the compacted conversation' },
  { id: 'messages', label: 'Messages', help: 'What you and the agent said' },
  { id: 'results', label: 'Tool results', help: 'What the tools answered' },
  { id: 'files', label: 'Attachments', help: 'Pictures and files in the conversation' },
  { id: 'reasoning', label: 'Thinking', help: 'The model’s thinking in its last reply' },
  { id: 'reply', label: 'Reply', help: 'The last reply' }
]

/** Context windows of hosted models whose servers don't say (by model id). Local servers report their own. */
const WINDOWS: [RegExp, number][] = [
  [/claude-haiku-4-5|claude-3/i, 200_000],
  [/claude-(opus|sonnet)-4-[0-5]\b|claude-(opus|sonnet)-4-[0-5]-|claude-(opus|sonnet)-4-\d{8}/i, 200_000],
  [/claude/i, 1_000_000],
  [/gpt-4\.1/i, 1_047_576],
  [/gpt-5/i, 400_000],
  [/^o[134]/i, 200_000],
  [/gpt-4o|gpt-4-turbo/i, 128_000],
  [/gpt-oss/i, 131_072],
  [/gemini-(1\.5-pro|2|3)/i, 1_048_576],
  [/gemini/i, 1_048_576],
  [/deepseek/i, 128_000],
  // Abliteration's (`@shared/abliteration`; its model list says them too).
  [/^abliterated-model-large-flash/i, 1_048_576],
  [/^abliterated-model-large/i, 1_000_000],
  [/^abliterated-model/i, 262_144]
]

/** A hosted model's id as the tables read it: OpenRouter's provider prefix dropped, its dotted Claude versions dashed. */
function plainId(model: string): string {
  const id = model.toLowerCase().replace(/^[\w.-]+\//, '')
  return /claude/.test(id) ? id.replace(/(\d)\.(\d)/g, '$1-$2') : id
}

export function knownWindow(model: string): number | undefined {
  const id = plainId(model)
  return WINDOWS.find(([re]) => re.test(id))?.[1]
}

/** Output caps (most tokens one reply may have, thinking included) of hosted models whose servers don't say. */
const OUTPUTS: [RegExp, number][] = [
  [/claude-3-5-(haiku|sonnet)/, 8192],
  [/claude-3-7/, 64_000],
  [/claude-3/, 4096],
  [/claude-opus-4(-[01])?(-\d{8})?(?!-?\d)/, 32_000],
  [/claude-(opus|sonnet|haiku)-4(-[0-5])?(-\d{8})?(?!-?\d)/, 64_000],
  [/claude/, 128_000],
  [/^gpt-5(\.\d+)?-chat/, 16_384],
  [/^gpt-5/, 128_000],
  [/^gpt-4\.1/, 32_768],
  [/^gpt-4o/, 16_384],
  [/^gpt-4/, 4096],
  [/^o1-mini/, 65_536],
  [/^o1-preview/, 32_768],
  [/^o\d/, 100_000],
  [/^gpt-oss/, 131_072],
  [/gemini-(1\.5|2\.0)|gemini-2-/, 8192],
  [/gemini/, 65_536],
  [/deepseek-reasoner|deepseek-r1/, 65_536],
  [/deepseek/, 8192],
  [/^abliterated-model-large-flash/, 262_144],
  [/^abliterated-model-large/, 999_990],
  [/^abliterated-model/, 262_134]
]

/**
 * A hosted model's output cap when its server doesn't list one (`LlmModelInfo.maxOutput` wins): OpenAI, Claude,
 * Gemini, DeepSeek — OpenRouter ids too ('anthropic/claude-sonnet-4.5'). Never for local models (`modelOutput`).
 */
export function knownOutput(model: string): number | undefined {
  const id = plainId(model)
  return OUTPUTS.find(([re]) => re.test(id))?.[1]
}

/** Kinds whose models run elsewhere (their names are the provider's own, so the tables above apply). */
const HOSTED = new Set(['openai', 'anthropic', 'gemini', 'openrouter', 'openai-compatible', 'abliteration', 'codex'])

/** A model's window: what its server lists, else Ollama's usual 32k, else a known hosted window. */
export function modelWindow(kind: string, id: string, listed?: number): number | undefined {
  return listed || (kind === 'ollama' ? 32768 : knownWindow(id))
}

/** A model's output cap: what its server lists, else a known hosted cap (local models: none — the context bounds them). */
export function modelOutput(kind: string, id: string, listed?: number): number | undefined {
  return listed || (HOSTED.has(kind) ? knownOutput(id) : undefined)
}

/** Text tokens from length when no tokenizer is at hand (~3.6 characters a token for English prose and JSON). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6)
}

/** Picture tokens for the estimate (vision models: roughly a thousand a picture). */
export const IMAGE_TOKENS = 1100

/** 683812 → "683.8k", 1000000 → "1M", 950 → "950". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

/** Tokens in the context after the last request: what was read plus the reply (it's part of the next request). */
export function usedTokens(u: { input: number; output: number }): number {
  return u.input + u.output
}

/** "683.8k / 1M (68%)" — or just the count when the window isn't known. The window reads as it's set ("128k"). */
export function contextLine(u: { input: number; output: number; limit?: number }): string {
  const used = usedTokens(u)
  if (!u.limit) return formatTokens(used)
  return `${formatTokens(used)} / ${sizeLabel(u.limit)} (${Math.round((used / u.limit) * 100)}%)`
}

/** Default threshold for compacting a chat before a request (setting `agents.autoCompact`): 1 = when it's full. */
export const AUTO_COMPACT = 1

/**
 * Room a full context still needs for the next reply (its cap plus the thinking room on top, `@shared/llm-params`
 * thinkingRoom), at most half the window: "full" means the next request plus its reply wouldn't fit any more — that's
 * when a chat compacts by default.
 */
export function replyRoom(limit: number, maxTokens = CHAT_REPLY, thinking = 0): number {
  return Math.min(Math.round(limit / 2), maxTokens + thinking)
}

/**
 * A reply cap that fits: at most `maxOutput` (the model's output cap) and what the window has left after the prompt,
 * the thinking room and a margin — never under `floor`.
 */
export function fitReply(cap: number, o: { window?: number; prompt: number; thinking?: number; maxOutput?: number; margin?: number; floor?: number }): number {
  const left = o.window ? o.window - o.prompt - (o.thinking ?? 0) - (o.margin ?? 1024) : Infinity
  return Math.max(o.floor ?? 256, Math.min(cap, o.maxOutput ?? Infinity, left))
}

/** Is a chat with this usage due to compact (threshold `at`: a share of the window, 1 = full, 0 = never)? */
export function compactDue(u: { input: number; output: number; limit?: number } | undefined, at: number, room?: number): boolean {
  if (!u?.limit || !at) return false
  const used = usedTokens(u)
  return at >= 1 ? used + (room ?? replyRoom(u.limit)) >= u.limit : used / u.limit >= at
}

/** Tokens a chat may still use before it compacts (negative = due). */
export function untilCompact(u: { input: number; output: number; limit?: number }, at: number, room?: number): number | undefined {
  if (!u.limit || !at) return undefined
  return (at >= 1 ? u.limit - (room ?? replyRoom(u.limit)) : Math.round(u.limit * at)) - usedTokens(u)
}

// ─── Chat token limits (per text model, chat + voice chat) ──────────────────
//
// `settings.chatModels['<connectorId>::<model>']`: the context length a local model is loaded with for chats (and its
// window), and the longest reply. Unset = automatic: local models load as much context as the conversation needs (in
// steps, so it rarely reloads) up to `AUTO_CONTEXT_CAP` or the model's own maximum; replies get `CHAT_REPLY` tokens in
// chat, `VOICE_REPLY` spoken. The renderer's loop and the agents' model bridge both read these.

export interface ChatModelTokens {
  /** Context length to load the model with (local servers) — null / unset = automatic. */
  contextLength?: number | null
  /** Most tokens one reply may have (thinking comes on top) — null / unset = automatic. */
  maxTokens?: number | null
  /** The same for spoken replies (voice chat) — null / unset = automatic (`VOICE_REPLY`). */
  voiceMaxTokens?: number | null
}

export const CHAT_REPLY = 8192
export const VOICE_REPLY = 1500
/** Automatic context: the window a chat may grow to, and the smallest it's loaded with. */
export const AUTO_CONTEXT_CAP = 131_072
export const AUTO_CONTEXT_MIN = 16_384

export const CONTEXT_CHOICES = [8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576]
export const REPLY_CHOICES = [1024, 2048, 4096, 8192, 16384, 32768, 65536]

/** A token size as people set it: 4096 → "4k", 131072 and 128000 → "128k", 1048576 and 1000000 → "1M" (else `formatTokens`). */
export function sizeLabel(n: number): string {
  if (!n) return formatTokens(n)
  if (n % 1_000_000 === 0) return `${n / 1_000_000}M`
  if (n % 1_048_576 === 0) return `${n / 1_048_576}M`
  if (n % 1000 === 0) return `${n / 1000}k`
  if (n % 1024 === 0) return `${n / 1024}k`
  return formatTokens(n)
}

export function chatModelKey(connectorId: string, model: string): string {
  return `${connectorId}::${model}`
}

/**
 * The window a chat on this model has: the chosen context length, else (automatic) the model's maximum up to
 * `AUTO_CONTEXT_CAP`. `loads` = the server loads the model with a context length (LM Studio, Ollama, llama.cpp);
 * otherwise the provider's window is what it is.
 */
export function chatWindow(loads: boolean, modelMax: number | undefined, tokens: ChatModelTokens | undefined): number | undefined {
  if (!loads) return modelMax
  const set = tokens?.contextLength
  if (set) return modelMax ? Math.min(set, modelMax) : set
  return Math.min(modelMax ?? AUTO_CONTEXT_CAP, AUTO_CONTEXT_CAP)
}

/**
 * The context to load for one request that needs `needed` tokens (prompt + reply room): the chosen length, else the
 * next power of two that holds it — at least `AUTO_CONTEXT_MIN`, at most the window (bigger requests compact first).
 */
export function loadContext(window: number | undefined, needed: number, tokens: ChatModelTokens | undefined): number | undefined {
  if (tokens?.contextLength) return window ?? tokens.contextLength
  if (!window) return undefined
  let n = AUTO_CONTEXT_MIN
  while (n < needed * 1.1 && n < window) n *= 2
  return Math.min(n, window)
}
