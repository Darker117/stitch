// Replies in a format a script asked for. AI Dungeon feeds a script-built
// context to the model as one raw prompt, so a trailing <SYSTEM> block that
// says "start your output with (…)" is simply continued. Chat models, small
// ones especially, answer it with plain prose instead (Inner Self's thought
// tasks: 0 of 30 replies from a 4B model), so its brains never change. When
// the context ends with such an instruction and the backend supports it,
// Stitch starts the reply for the model ("assistant prefill").
import type { LlmKind } from '@shared/types'

export interface ReplyPrefill {
  /** The text the reply starts with. */
  text: string
  /** What a model continuing `text` writes next; anything else means the backend ignored the prefill. */
  continues: RegExp
}

/** Backends whose chat APIs continue a trailing assistant message. */
const PREFILL_KINDS = new Set<LlmKind>(['lmstudio', 'llamacpp', 'ollama', 'anthropic'])

/** Can this backend continue a prefilled reply? Not while the model thinks first. */
export function prefillSupported(kind: LlmKind | undefined, thinking: boolean): boolean {
  return !!kind && PREFILL_KINDS.has(kind) && !thinking
}

/** The prefill a script-built context asks for, if its closing <SYSTEM> block demands the reply start with "(". */
export function replyPrefill(context: string): ReplyPrefill | undefined {
  const tail = context.slice(-6000)
  const at = tail.lastIndexOf('<SYSTEM>')
  if (at < 0) return undefined
  const block = tail.slice(at)
  if (!/<\/SYSTEM>\s*$/.test(block)) return undefined
  const asks = /start your (?:output|reply|response)\s*\**\s*immediately\s*\**\s*with\s*:?\s*\**\s*\(/i.test(block) || /first char(?:acter)? of the (?:whole |entire )?(?:output|reply|response) must be\s*["“']\(/i.test(block)
  if (!asks) return undefined
  // A key and "=" / ":", or a delete/forget/remove operation.
  return { text: '(', continues: /^\s*(?:[A-Za-z_][\w ]{0,80}?\s*[=:]|(?:del(?:et(?:e[ds]?|ing))?|forget|forgot|remov(?:e[ds]?|ing))\b)/i }
}

/** The model's reply with the prefill put back — unless the backend ignored it (the reply then stands on its own). */
export function applyPrefill(prefill: ReplyPrefill | undefined, reply: string): string {
  if (!prefill) return reply
  const t = reply.replace(/^[\s​-‍]+/, '')
  if (t.startsWith(prefill.text) || !prefill.continues.test(t)) return reply
  return prefill.text + t
}

/**
 * Live display while output scripts run: hide a leading bracketed block (a
 * script's hidden answer, like Inner Self's thought) until it closes. The
 * Output hook decides what is kept once the reply is complete.
 */
export function hideLeadingBlock(text: string): string {
  const t = text.replace(/^[\s​-‍]+/, '')
  const open = t[0]
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : ''
  if (!close) return text
  let depth = 0
  for (let i = 0; i < t.length; i++) {
    if (t[i] === open) depth++
    else if (t[i] === close && --depth === 0) return t.slice(i + 1).replace(/^[\s'`´‘’]+/, '')
  }
  return ''
}
