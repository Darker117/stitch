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
  [/deepseek/i, 128_000]
]

export function knownWindow(model: string): number | undefined {
  return WINDOWS.find(([re]) => re.test(model))?.[1]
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
  if (n >= 1000) return `${+(n / 1000).toFixed(n >= 100_000 ? 1 : 1)}k`
  return String(Math.round(n))
}

/** Tokens in the context after the last request: what was read plus the reply (it's part of the next request). */
export function usedTokens(u: { input: number; output: number }): number {
  return u.input + u.output
}

/** "683.8k / 1M (68%)" — or just the count when the window isn't known. */
export function contextLine(u: { input: number; output: number; limit?: number }): string {
  const used = usedTokens(u)
  if (!u.limit) return formatTokens(used)
  return `${formatTokens(used)} / ${formatTokens(u.limit)} (${Math.round((used / u.limit) * 100)}%)`
}

/** Default threshold for compacting a chat before a request (setting `agents.autoCompact`). */
export const AUTO_COMPACT = 0.85
