// Where the user is, for Stitch's mind (`@shared/mind/silence`): the chat on screen, whether they're typing, whether
// this window is seen, a call on that chat, a reply being written. Main lives the quiet in that chat; when it chooses
// to act on a moment of it, it asks the window showing the chat (`mind:urge`) to run a turn of its own there — the
// model decides what, if anything, it does — and hears back what came of it (`mind:urged`).

import type { MindPresence } from '@shared/mind/view'
import type { SilenceAct } from '@shared/mind/silence'
import { invoke, on } from './api'
import { useSettings } from '@/stores/settings'
import { isPhone } from './platform'

let viewing: string | null = null
let calling: string | null = null
const busy = new Set<string>()
let typingAt = 0
let typingTimer: ReturnType<typeof setTimeout> | null = null
let last = ''

const enabled = (): boolean => !!useSettings.getState().settings?.mind?.enabled
const seen = (): boolean => typeof document === 'undefined' || document.visibilityState === 'visible'

function current(): MindPresence {
  const chatId = calling ?? viewing
  return {
    chatId,
    visible: seen() || !!calling,
    typing: !!chatId && Date.now() - typingAt < 6000,
    voice: !!calling && calling === chatId,
    busy: !!chatId && busy.has(chatId)
  }
}

function report(): void {
  if (!enabled()) return
  const p = current()
  const key = JSON.stringify(p)
  if (key === last) return
  last = key
  void invoke('mind:presence', p).catch(() => {})
}

/** The chat page shows this chat (null = it left). */
export function setViewingChat(chatId: string | null): void {
  viewing = chatId
  report()
}

/** A voice call is on this chat (null = it ended). */
export function setCallingChat(chatId: string | null): void {
  calling = chatId
  report()
}

/** A reply is being written in this chat (or done). */
export function setChatBusy(chatId: string, on: boolean): void {
  if (on) busy.add(chatId)
  else busy.delete(chatId)
  report()
}

/** They typed in the chat's composer (it knows they're typing; reported at most every couple of seconds). */
export function noteTyping(): void {
  const was = Date.now() - typingAt < 2000
  typingAt = Date.now()
  if (!was) {
    last = ''
    report()
  }
  if (typingTimer) clearTimeout(typingTimer)
  typingTimer = setTimeout(report, 6100)
}

/** This window runs the moments the mind chooses to act on — only for the chat it shows (or has a call on). */
export function installMindPresence(): void {
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', report)
  on('mind:urge', (u) => {
    // Something it decided to do for them runs in its own chat on the PC's window, seen or not (never on a phone);
    // everything else only where the chat is on screen (or has a call).
    const mine = u.background ? !isPhone : u.chatId === calling || (u.chatId === viewing && seen())
    if (!mine) return
    void (async () => {
      let did: SilenceAct = 'waited'
      try {
        const { urge } = await import('@/features/create/runtime')
        did = await urge(u.chatId, u.note)
      } catch {
        did = 'waited'
      }
      void invoke('mind:urged', { chatId: u.chatId, id: u.id, did }).catch(() => {})
    })()
  })
  // A window opened (or reloaded) mid-session tells it where things stand.
  useSettings.subscribe((s, prev) => {
    if (s.settings?.mind?.enabled && !prev.settings?.mind?.enabled) {
      last = ''
      report()
    }
  })
}
