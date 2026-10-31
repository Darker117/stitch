// What each text model is doing right now, request by request (`@shared/serve ServeActivity`): every request `runLlm`
// runs — a chat, a story, an app on the model server — is one entry from when it starts until it ends, so the Model
// server's cards can say what LM Studio's do ("7 PROCESSING PROMPT 24.05K", "7 GEN 91 tok  8 PROCESSING PROMPT 97.28%").
// The request's own async context carries its entry, so the deep stream code needs no handle passed down. Events only go
// out while something asked in the last 15 s (the page asks every few): a story turn costs nothing with the page closed.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ServeActivity } from '@shared/serve'
import { emit } from '../../ipc'

const store = new AsyncLocalStorage<ServeActivity>()
const live = new Map<number, ServeActivity>()
let count = 0
let watchedUntil = 0
let timer: NodeJS.Timeout | null = null

function tell(): void {
  if (timer || Date.now() > watchedUntil) return
  timer = setTimeout(() => {
    timer = null
    emit('serve:activity', activityNow())
  }, 250)
}

export const activityNow = (): ServeActivity[] => [...live.values()].map((a) => ({ ...a }))

/** Someone's looking: events flow for the next 15 s. */
export function watchActivity(): ServeActivity[] {
  watchedUntil = Date.now() + 15_000
  return activityNow()
}

/** Run one request as an entry (`model` = Stitch's id of it, `<connectorId>::<model>`). */
export async function withActivity<T>(model: string, fn: () => Promise<T>): Promise<T> {
  const entry: ServeActivity = { n: ++count, model, phase: 'waiting', tokens: 0 }
  live.set(entry.n, entry)
  tell()
  try {
    return await store.run(entry, fn)
  } finally {
    live.delete(entry.n)
    tell()
  }
}

/** The request this code runs for moved on. */
export function activityPhase(phase: ServeActivity['phase'], promptTokens?: number): void {
  const a = store.getStore()
  if (!a || a.phase === phase) return
  a.phase = phase
  if (promptTokens) a.promptTokens = promptTokens
  tell()
}

/** A piece of its reply arrived (a streamed piece is about a token). */
export function activityToken(): void {
  const a = store.getStore()
  if (!a) return
  a.phase = 'gen'
  a.tokens++
  tell()
}

/** How far the server is reading its prompt (llama-server's `prompt_progress`). */
export function activityPrompt(p: { total: number; processed: number; cache?: number }): void {
  const a = store.getStore()
  if (!a || a.phase === 'gen') return
  a.phase = 'prompt'
  a.promptTokens = p.total
  // Words the server had cached aren't read again, so the share counts only what's left to read.
  const todo = p.total - (p.cache ?? 0)
  a.progress = todo > 0 ? Math.min(1, Math.max(0, (p.processed - (p.cache ?? 0)) / todo)) : 1
  tell()
}
