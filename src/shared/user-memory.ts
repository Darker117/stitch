// What Stitch remembers about the user, in every chat (ChatGPT-style memory): short, lasting facts and preferences —
// saved by the assistant when the user shares something worth keeping or asks it to remember (the `memory` tool), or
// added by the user in Settings → Memory. They go with every chat's instructions (Stitch's own loop and the harnesses),
// whether or not Stitch's mind is on; with the mind on, the mind's own memories are its life story on top. Pure.

import type { UserMemory } from './types'

/** At most this much of them goes into a prompt (the newest and most used first). */
export const MEMORY_PROMPT_CHARS = 3000

const words = (t: string): Set<string> => new Set(t.toLowerCase().match(/[\p{L}\p{N}']+/gu)?.filter((w) => w.length > 2) ?? [])

/** How alike two memories are (word overlap, 0–1) — a save that says the same again updates instead of adding. */
export function alike(a: string, b: string): number {
  const x = words(a)
  const y = words(b)
  if (!x.size || !y.size) return 0
  let both = 0
  for (const w of x) if (y.has(w)) both++
  return both / Math.min(x.size, y.size)
}

/** The memory a new one repeats or corrects (≥ 70% the same words), if any. */
export function sameAs(all: UserMemory[], text: string): UserMemory | undefined {
  let best: UserMemory | undefined
  let score = 0.7
  for (const m of all) {
    const s = alike(m.text, text)
    if (s >= score) {
      best = m
      score = s
    }
  }
  return best
}

/** The memories as a block for the instructions (nothing when there are none). */
export function memoryBlock(all: UserMemory[], userName?: string): string {
  if (!all.length) return ''
  const sorted = [...all].sort((a, b) => (b.usedAt ?? b.updatedAt) - (a.usedAt ?? a.updatedAt))
  const lines: string[] = []
  let n = 0
  for (const m of sorted) {
    const line = `- ${m.text.replace(/\s+/g, ' ').trim()}`
    if (n + line.length > MEMORY_PROMPT_CHARS) break
    lines.push(line)
    n += line.length
  }
  return [
    `## What you remember about ${userName || 'the user'}`,
    'Saved from your conversations (or by them in Settings → Memory). Use them naturally where they help — don’t recite them. When they tell you something lasting about themselves (a preference, a fact about their life, how they like things done) or ask you to remember something, save it with the memory tool; when something here is wrong or out of date, update or forget it.',
    ...lines
  ].join('\n')
}

/** Their other recent conversations, for a chat that's just starting (when they've let Stitch use past chats). */
export function pastChatsBlock(chats: { title: string; updatedAt: number; lastUser?: string; lastReply?: string }[], now: number, ago: (ms: number) => string): string {
  if (!chats.length) return ''
  const clip = (t: string, n: number): string => {
    const x = t.replace(/\s+/g, ' ').trim()
    return x.length > n ? `${x.slice(0, n - 1)}…` : x
  }
  return [
    '## Your other conversations lately',
    'For context — this is a new chat, but you remember these (chat_history reads any conversation word for word):',
    ...chats.map((c) => `- “${clip(c.title, 50)}” (${ago(now - c.updatedAt)} ago): they said “${clip(c.lastUser ?? '', 140)}”${c.lastReply ? `; you said “${clip(c.lastReply, 140)}”` : ''}`)
  ].join('\n')
}
