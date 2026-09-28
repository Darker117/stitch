// Skills that ship with Stitch: real skill folders under ./builtin/<id>/ (SKILL.md + tools), bundled as text.
// They are read-only (duplicate one to change it) and their permissions are granted.
const RAW = import.meta.glob('./builtin/**/*', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

export const BUILTINS = new Map<string, Map<string, Buffer>>()
for (const [key, text] of Object.entries(RAW)) {
  const m = /^\.\/builtin\/([^/]+)\/(.+)$/.exec(key)
  if (!m) continue
  let files = BUILTINS.get(m[1])
  if (!files) BUILTINS.set(m[1], (files = new Map()))
  files.set(m[2], Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8'))
}

/** Built-ins that start switched on (style skills that change every story start off). */
export const BUILTIN_ON = new Set(['web-search', 'danbooru-prompts', 'backstory-writer', 'chat-summary', 'timeline-helper'])
