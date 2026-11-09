// What the Canvas Agent is told each step (Loova sends the selected node ids with every message): the canvas its
// conversation belongs to — the open one when it's that — its nodes, connections, and what the user has selected.
import { describeCanvas, type CanvasDoc } from '@shared/canvas'
import type { ID } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { docNow, selectedIds, useCanvas } from '../store'

/** The canvas a conversation belongs to (the open one first). */
export function canvasOfChat(chatId: ID): CanvasDoc | undefined {
  const open = useCanvas.getState()
  if (open.id && (open.agentChats.includes(chatId) || open.agentChat === chatId)) return docNow()
  return db.all('canvases').find((c) => c.agentChats?.includes(chatId) || c.agentChat === chatId)
}

export async function canvasNote(chatId: ID): Promise<string> {
  await loadCollection('canvases')
  const doc = canvasOfChat(chatId) ?? (useCanvas.getState().id ? docNow() : undefined)
  if (!doc) return 'Now (a note from Stitch, not the user): no canvas is open. Open or create one with the canvas tool (action open / create).'
  const open = useCanvas.getState().id === doc.id
  const text = describeCanvas(doc, open ? selectedIds() : [])
  const cut = text.length > 6000 ? `${text.slice(0, 6000)}\n…(${doc.nodes.length} nodes in all — canvas action read for the rest)` : text
  return `Now (a note from Stitch, not the user — the canvas this conversation works on, id ${doc.id}${open ? ', open on screen' : ''}):\n${cut}`
}
