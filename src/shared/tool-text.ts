// Tool calls written as text. Many local models (Qwen/Hermes/Mistral chat templates) print their calls instead of
// using the API's tool channel; this recovers them so the agent still acts. Used by the chat's own loop and by the
// model bridge harnesses use (`services/agents/model-bridge.ts`).

export interface TextToolCall {
  name: string
  args: Record<string, unknown>
}

/** Where text that may be a tool call starts (nothing after it should be shown or spoken yet). */
export function toolTextStart(text: string): number {
  const at = [text.indexOf('<tool_call>'), text.indexOf('[TOOL_CALLS]'), text.indexOf('{"name"'), text.indexOf('```')].filter((i) => i >= 0)
  return at.length ? Math.min(...at) : -1
}

/** Calls to any of `names` found in `text`, and the text without them. */
export function recoverToolCalls(text: string, names: ReadonlySet<string>): { calls: TextToolCall[]; rest: string } {
  const calls: TextToolCall[] = []
  let rest = text

  const take = (raw: string): boolean => {
    try {
      const j = JSON.parse(raw) as unknown
      const list = Array.isArray(j) ? j : [j]
      let found = false
      for (const item of list as Record<string, unknown>[]) {
        const fn = item.function as Record<string, unknown> | undefined
        const name = String(item.name ?? fn?.name ?? '')
        let args = item.arguments ?? item.parameters ?? fn?.arguments ?? {}
        if (typeof args === 'string') args = JSON.parse(args)
        if (names.has(name)) {
          calls.push({ name, args: (args ?? {}) as Record<string, unknown> })
          found = true
        }
      }
      return found
    } catch {
      return false
    }
  }

  // <tool_call>{…}</tool_call>, possibly with a missing opening tag.
  const tagged = /(?:<tool_call>)?\s*(\{[\s\S]*?\})\s*<\/tool_call>/g
  for (const m of text.matchAll(tagged)) if (take(m[1])) rest = rest.replace(m[0], '')
  // Mistral: [TOOL_CALLS] [ … ]
  const mistral = /\[TOOL_CALLS\]\s*(\[[\s\S]*\])/.exec(rest)
  if (mistral && take(mistral[1])) rest = rest.replace(mistral[0], '')
  // Fenced or bare JSON objects that look like a call.
  if (!calls.length) {
    for (const m of rest.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) if (take(m[1])) rest = rest.replace(m[0], '')
  }
  if (!calls.length) {
    const start = rest.indexOf('{"name"')
    if (start >= 0) {
      let depth = 0
      let closed = false
      for (let i = start; i < rest.length; i++) {
        if (rest[i] === '{') depth++
        else if (rest[i] === '}' && --depth === 0) {
          closed = true
          if (take(rest.slice(start, i + 1))) rest = rest.slice(0, start) + rest.slice(i + 1)
          break
        }
      }
      // Small models sometimes forget the call's last brace: close it after the last one they wrote.
      if (!closed && depth > 0) {
        const end = rest.lastIndexOf('}')
        for (let k = 1; end > start && k <= depth && !calls.length; k++) {
          if (take(rest.slice(start, end + 1) + '}'.repeat(k))) rest = rest.slice(0, start) + rest.slice(end + 1)
        }
      }
    }
  }
  return { calls, rest: rest.replace(/<\/?tool_call>/g, '').trim() }
}
