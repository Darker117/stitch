// A Rabbit R1's turns (`@shared/r1`, main `remote/r1.ts`): the R1 asks the PC for a turn in its conversation and this
// window — the PC's, never a phone's — runs it like a typed message (the chat is `spoken`: voice rules), telling the
// R1 how it goes (`r1:live` → `r1:reply`): the reply so far, then the whole of it with what it made.
import type { Chat, ID } from '@shared/types'
import type { R1Live } from '@shared/r1'
import { invoke, on } from './api'
import { isPhone } from './platform'

/** The reply of the turn that began at `since`: every step's words, and what its tools made. */
function replyOf(chat: Chat | undefined, since: number): Pick<R1Live, 'text' | 'assets' | 'jobs'> {
  const mine = (chat?.messages ?? []).filter((m) => m.role === 'assistant' && m.createdAt >= since)
  const text = mine
    .map((m) => m.content.trim())
    .filter(Boolean)
    .join('\n\n')
  const calls = mine.flatMap((m) => m.toolCalls ?? [])
  const assets = [...new Set(calls.flatMap((c) => c.assets ?? []))]
  const jobs = [...new Set(calls.flatMap((c) => c.jobIds ?? []))]
  return { text, ...(assets.length ? { assets } : {}), ...(jobs.length ? { jobs } : {}) }
}

const toPc = (live: R1Live): void => void invoke('r1:live', live).catch(() => {})

/** Run a turn of the R1's conversation here and say how it goes (`tell`: to main for an R1 creation, or on the device). */
export async function runR1Turn(chatId: ID, text: string, tell: (live: R1Live) => void = toPc): Promise<void> {
  const [{ isRunning, send, stop, useRuntime }, { db, loadCollection }] = await Promise.all([import('@/features/create/runtime'), import('@/stores/db')])
  await loadCollection('chats')
  // Talking over a reply still being written: that one stops and the new words are answered.
  if (isRunning(chatId)) {
    stop(chatId)
    await new Promise<void>((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        if (!isRunning(chatId) || Date.now() - t0 > 15_000) {
          clearInterval(iv)
          resolve()
        }
      }, 100)
    })
  }
  if (!db.get('chats', chatId)) {
    tell({ chatId, text: '', writing: false, done: true, error: 'Its conversation is gone on the PC.' })
    return
  }
  const since = Date.now()
  let sent = ''
  let ended = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = (): void => {
    timer = null
    const live = useRuntime.getState().live[chatId]
    const r = replyOf(live ?? db.get('chats', chatId), since)
    if (r.text === sent) return
    sent = r.text
    tell({ chatId, ...r, writing: true })
  }
  const off = useRuntime.subscribe((s, prev) => {
    if (s.live[chatId] !== prev.live[chatId] && !timer) timer = setTimeout(flush, 250)
    if (prev.running[chatId] && !s.running[chatId]) {
      ended = true
      off()
      if (timer) clearTimeout(timer)
      const r = replyOf(db.get('chats', chatId), since)
      const failed = r.text.startsWith('⚠')
      tell({ chatId, ...r, text: failed ? '' : r.text, writing: false, done: true, ...(failed ? { error: r.text.replace(/^⚠\s*/, '') } : {}) })
    }
  })
  try {
    await send(chatId, text, [])
    // Nothing started (a reply was still going after all): the R1 isn't left waiting.
    if (!ended && !isRunning(chatId)) {
      off()
      tell({ chatId, text: '', writing: false, done: true, error: 'Stitch was still busy with the last reply — try again.' })
    }
  } catch (err) {
    off()
    tell({ chatId, text: '', writing: false, done: true, error: err instanceof Error ? err.message : String(err) })
  }
}

/** The PC's window runs the turns Rabbit R1s ask for. */
export function installR1Turns(): void {
  if (isPhone) return
  on('r1:turn', (t) => {
    if (t.stop) {
      void import('@/features/create/runtime').then((m) => m.stop(t.chatId))
      return
    }
    if (t.text) void runR1Turn(t.chatId, t.text)
  })
}
