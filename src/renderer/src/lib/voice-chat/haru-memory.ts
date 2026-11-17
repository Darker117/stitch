// What a Haru call leaves in Stitch's memory. Haru itself keeps nothing: it's a speech model with a character card,
// no tools and no text model behind it — so what it knows going into a call is put into its card (main
// `services/voice/haru.ts memoryFor`: Settings → Memory, this chat so far, other chats lately), and what the person
// said about themself in a call is picked out afterwards here, by a text model, and saved to Settings → Memory like
// the `memory` tool saves in a chat. Only with a text model that can answer right now: a hosted one, or a local one
// that's already loaded — a call never loads a model nobody asked for (and Haru is holding the GPU).
import { nanoid } from 'nanoid'
import { sameAs } from '@shared/user-memory'
import type { ChatMessage, ID, LlmConnector } from '@shared/types'
import { invoke, parseJsonLoose, streamLlm } from '@/lib/api'
import { areaLlm, isLocalKind, type LlmChoice } from '@/lib/llm'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'

/** The most a call adds, and the least of their talking worth reading. */
const MAX_NEW = 5
const MIN_WORDS = 25

const SCHEMA = { type: 'object', properties: { memories: { type: 'array', items: { type: 'string' }, maxItems: MAX_NEW } }, required: ['memories'] }

function system(user: string, known: string[]): string {
  return [
    `You keep a short list of lasting things an assistant knows about ${user}, from their conversations. Below is a voice call: ${user}'s words were written down by speech recognition (expect small mishearings), the other speaker is the assistant.`,
    `Pick out what ${user} said about themself that will still matter in later conversations: names of people and pets in their life, where they live or work, what they like and dislike, plans, things they own or are working on, things they asked to be remembered.`,
    `Write each as one short sentence that stands on its own and names them ("${user}'s dog is called Biscuit.", "${user} works nights at a hospital."). At most ${MAX_NEW}, the most lasting first.`,
    'Leave out: small talk, moods of the moment, anything about this call itself, anything the assistant said or guessed, anything unclear or possibly misheard, and what is already known.',
    known.length ? `ALREADY KNOWN (don't repeat; if the call corrects one, write the corrected sentence):\n${known.map((k) => `- ${k}`).join('\n')}` : '',
    'Reply with JSON only: {"memories": ["…"]} — an empty list when nothing qualifies, which is common.'
  ]
    .filter(Boolean)
    .join('\n')
}

/** A text model that can answer now without anything being loaded for it. */
async function readyModel(): Promise<LlmChoice | undefined> {
  const llm = areaLlm('chat')
  if (!llm) return undefined
  const c = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  if (!c?.enabled) return undefined
  if (!isLocalKind(c.kind)) return llm
  const models = await invoke('serve:text').catch(() => [])
  return models.some((m) => m.connectorId === llm.connectorId && m.model === llm.model && m.loaded) ? llm : undefined
}

/**
 * Save what they said about themself in this call (`said` = the call's messages, in order). Returns how many memories
 * were added or updated; quietly 0 when memory is off, the call was short, or no text model can answer right now.
 */
export async function rememberCall(chatId: ID, said: ChatMessage[]): Promise<number> {
  const settings = useSettings.getState().settings
  if (settings?.memory?.enabled === false) return 0
  const theirs = said.filter((m) => m.role === 'user' && m.content.trim())
  if (theirs.reduce((n, m) => n + m.content.trim().split(/\s+/).length, 0) < MIN_WORDS) return 0
  const llm = await readyModel()
  if (!llm) return 0
  await loadCollection('userMemories').catch(() => {})
  const all = db.all('userMemories')
  const user = settings?.userName?.trim() || 'the user'
  const talk = said
    .filter((m) => m.role !== 'tool' && m.content.trim())
    .slice(-60)
    .map((m) => `${m.role === 'user' ? user : 'Assistant'}: ${m.content.replace(/\s+/g, ' ').trim().slice(0, 600)}`)
    .join('\n')
  const known = [...all].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 40).map((m) => m.text)
  let reply = ''
  try {
    const res = await streamLlm({
      connectorId: llm.connectorId,
      model: llm.model,
      system: system(user, known),
      messages: [{ role: 'user', content: talk }],
      maxTokens: 500,
      temperature: 0.2,
      effort: 'off',
      json: true,
      jsonSchema: SCHEMA,
      // Never loads a model for this (llama.cpp answers only when it's the one loaded).
      background: true
    }).done
    reply = res.text
  } catch (e) {
    console.debug('[voice-chat] haru memories: no answer', e)
    return 0
  }
  const found = parseJsonLoose<{ memories?: unknown }>(reply)?.memories
  if (!Array.isArray(found)) return 0
  let n = 0
  const now = Date.now()
  for (const raw of found.slice(0, MAX_NEW)) {
    const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
    if (text.length < 8) continue
    const current = db.all('userMemories')
    const same = sameAs(current, text)
    if (same) {
      if (same.text === text) continue
      await db.patch('userMemories', same.id, { text, updatedAt: now, usedAt: now })
    } else await db.put('userMemories', { id: nanoid(10), text, by: 'assistant', chatId, createdAt: now, updatedAt: now })
    // With Stitch's mind on, it's also something the mind keeps.
    void invoke('mind:keep', { what: text, why: 'they told me in a call' }).catch(() => {})
    n++
  }
  return n
}
