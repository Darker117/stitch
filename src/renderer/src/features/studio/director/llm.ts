// The Director's text model: the built-in Director agent's own model (Agents → Director, or the picker under the
// Director window's message box), else the app's default text model. New productions start on it; each production's
// chat keeps the model it was last given (`Chat.llm`), and its background helpers (prompt tags for tag-trained image
// models, a character's designed voice) use that chat's model too.
import type { Production } from '@shared/production'
import type { ID } from '@shared/types'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { agentById, useAgent } from '@/stores/agents'
import { db } from '@/stores/db'

function ownOf(model: ReturnType<typeof agentById>['model']): LlmChoice | undefined {
  return model?.kind === 'stitch' && model.connectorId && model.model ? { connectorId: model.connectorId, model: model.model } : undefined
}

/** The model new Director productions start on. */
export function directorLlm(): LlmChoice | undefined {
  return ownOf(agentById('director').model) ?? defaultLlm()
}

/** Reactive `directorLlm`. */
export function useDirectorLlm(): LlmChoice | undefined {
  const agent = useAgent('director')
  return ownOf(agent.model) ?? defaultLlm()
}

/** The text model a production's own work uses: its Director chat's, else the Director's. */
export function productionLlm(p: Pick<Production, 'id' | 'chatId' | 'autopilot'>): LlmChoice | undefined {
  const chatId = p.chatId ?? p.autopilot?.chatId
  const chat = (chatId ? db.get('chats', chatId) : undefined) ?? db.all('chats').find((c) => c.productionId === p.id)
  return chat?.llm ?? directorLlm()
}

/** Make `llm` the Director's model (for new productions) and, when given, the model of that production's chat. */
export async function setDirectorLlm(llm: LlmChoice, chatId?: ID): Promise<void> {
  if (chatId && db.get('chats', chatId)) {
    const { voicePatch } = await import('@/lib/voice-chat/conversation')
    if (!voicePatch(chatId, (c) => ({ ...c, llm }))) await db.patch('chats', chatId, { llm })
  }
  const agent = agentById('director')
  if (agent.id !== 'director') return
  const model = { kind: 'stitch' as const, connectorId: llm.connectorId, model: llm.model }
  const saved = await db.update('agents', 'director', (cur) => ({ ...cur, model, updatedAt: Date.now() }))
  // Not seeded into this profile yet: save the built-in with the model.
  if (!saved) await db.put('agents', { ...agent, model, updatedAt: Date.now() })
}
