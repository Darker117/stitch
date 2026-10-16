// Performing a script for a voice that takes ElevenLabs audio tags (`@shared/audio-tags`): a text model reads it and
// adds tags where the delivery should change ("[whispers]", "[laughs]", "[short pause]") without touching a word — a
// reply that changed the words is thrown away and that part stays as written. Generate → Voice's "Add tags with AI" and
// story narration on an Eleven v3 / v4 voice use it.
import { keptWords, PERFORM_SYSTEM, takesTags } from '@shared/audio-tags'
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'

/** One model call: system + prompt → its reply text. */
export type Complete = (system: string, prompt: string, maxTokens: number) => Promise<string>

/** A completion on a chat model (the default one unless given). */
export function completeWith(llm: LlmChoice | undefined = defaultLlm()): Complete {
  return async (system, prompt, maxTokens) => {
    if (!llm) throw new Error('No text model is set up — add one in Connectors.')
    const r = await invoke('llm:complete', { connectorId: llm.connectorId, model: llm.model, system, messages: [{ role: 'user', content: prompt }], maxTokens, temperature: 0.4, effort: 'off' })
    return r.text
  }
}

/** Does this voice connector (with this model, else its own) perform audio tags? */
export function tagVoice(connectorId: ID | undefined, model?: string): boolean {
  const c = connectorId ? db.get('connectors', connectorId) : undefined
  return !!c && c.category === 'voice' && takesTags(c.kind, model ?? c.model)
}

/** The model's reply, as script: no fences, no "Here's…" line, no quotes it put around the whole thing. */
function scriptOf(reply: string, original: string): string {
  let t = reply.replace(/```[a-z]*\n?|```/gi, '').trim()
  t = t.replace(/^(here(?:'s| is)[^\n]*:\s*\n)/i, '')
  if (!/^["“]/.test(original.trim())) t = t.replace(/^["“]([\s\S]*)["”]$/, '$1')
  return t.trim()
}

/** Parts of a long script, cut at paragraphs (a model performs a couple of thousand characters well). */
function partsOf(text: string, max = 2400): string[] {
  const paras = text.split(/(\n\s*\n)/)
  const out: string[] = []
  let cur = ''
  for (const p of paras) {
    if (cur && cur.length + p.length > max) {
      out.push(cur)
      cur = ''
    }
    cur += p
  }
  if (cur) out.push(cur)
  return out
}

/** The script with audio tags added (each part kept as written when the model changed its words). */
export async function performScript(text: string, complete: Complete, context?: string): Promise<{ text: string; changed: boolean }> {
  const parts = partsOf(text)
  let changed = false
  const out: string[] = []
  for (const part of parts) {
    if (!part.trim()) {
      out.push(part)
      continue
    }
    const lead = part.match(/^\s*/)?.[0] ?? ''
    const trail = part.match(/\s*$/)?.[0] ?? ''
    const prompt = [context ? `ABOUT IT: ${context}` : '', `SCRIPT:\n${part.trim()}`].filter(Boolean).join('\n\n')
    try {
      const done = scriptOf(await complete(PERFORM_SYSTEM, prompt, Math.min(4000, Math.round(part.length / 2.6) + 300)), part)
      if (done && keptWords(part, done)) {
        out.push(lead + done + trail)
        changed ||= done !== part.trim()
        continue
      }
    } catch (err) {
      if (parts.length === 1) throw err
    }
    out.push(part)
  }
  return { text: out.join(''), changed }
}

/**
 * Several pieces of one passage, each read by someone (narration with a cast): performed in one call. Returns the
 * pieces with tags (a piece the model rewrote, or didn't return, stays as it was).
 */
export async function performPieces(pieces: { text: string; who: string }[], complete: Complete, context?: string): Promise<string[]> {
  if (!pieces.length) return []
  const prompt = [
    context ? `ABOUT IT: ${context}` : '',
    'PIECES (who reads each is in brackets — don’t copy that):',
    pieces.map((p, i) => `${i + 1}. [${p.who}] ${p.text}`).join('\n'),
    'Return a single JSON object {"pieces": {"<number>": "<that piece with tags added>"}} with every piece — no prose, no code fences.'
  ]
    .filter(Boolean)
    .join('\n\n')
  const reply = await complete(PERFORM_SYSTEM, prompt, Math.min(6000, Math.round(pieces.reduce((n, p) => n + p.text.length, 0) / 2.4) + 200 + pieces.length * 12))
  let parsed: Record<string, unknown> = {}
  try {
    const m = reply.match(/\{[\s\S]*\}/)
    const j = m ? (JSON.parse(m[0]) as { pieces?: Record<string, unknown> }) : {}
    parsed = (j.pieces ?? j) as Record<string, unknown>
  } catch {
    return pieces.map((p) => p.text)
  }
  return pieces.map((p, i) => {
    const v = parsed[String(i + 1)]
    let t = typeof v === 'string' ? scriptOf(v, p.text) : ''
    // Copied who reads it ("[Narrator] …").
    if (t.toLowerCase().startsWith(`[${p.who.toLowerCase()}]`)) t = t.slice(p.who.length + 2).trimStart()
    return t && keptWords(p.text, t) ? t : p.text
  })
}
