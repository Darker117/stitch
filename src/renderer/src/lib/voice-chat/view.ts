// How voice chat is shown: the full view (orb + captions) on the chat the call belongs to, or the floating capsule
// (`components/shell/voice-float.tsx`) over whatever page the user is on. The call itself is `conversation.ts` — it
// outlives pages; it ends only when the user ends it (or its chat is deleted).
//
//   openVoiceChat(chatId)   // the chat's voice button: full view (starts the call once voice chat is set up)
//   endVoiceChat()          // X / Esc: hang up and close
//   useVoiceView.getState().collapse() / .expand()
import { create } from 'zustand'
import type { ID } from '@shared/types'
import { useVoiceChat, type VoicePhase } from './conversation'

/** Where the capsule sits, as fractions (0…1) of the room it can move in — so it stays put when the window resizes. */
export interface CapsulePos {
  fx: number
  fy: number
}

const KEY = 'stitch.voice.capsule'
const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5)

function readPos(): CapsulePos | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<CapsulePos> | null
    if (v && typeof v.fx === 'number' && typeof v.fy === 'number') return { fx: clamp01(v.fx), fy: clamp01(v.fy) }
  } catch {
    /* storage blocked or bad JSON: the default spot */
  }
  return null
}

interface VoiceView {
  /** The chat whose voice mode is open (the full view, its setup card, or collapsed into the capsule). */
  chatId?: ID
  /** The full view is wanted (shown while its chat is the page on screen). */
  expanded: boolean
  /** The capsule's spot, once the user has moved it (else a default per layout). */
  pos: CapsulePos | null
  expand: () => void
  collapse: () => void
  close: () => void
  setPos: (p: CapsulePos) => void
}

export const useVoiceView = create<VoiceView>((set) => ({
  expanded: false,
  pos: readPos(),
  expand: () => set({ expanded: true }),
  collapse: () => set({ expanded: false }),
  close: () => set({ chatId: undefined, expanded: false }),
  setPos(p) {
    const pos = { fx: clamp01(p.fx), fy: clamp01(p.fy) }
    set({ pos })
    try {
      localStorage.setItem(KEY, JSON.stringify(pos))
    } catch {
      /* remembered for this session only */
    }
  }
}))

/** Open voice mode on a chat (its voice button): the full view, which starts the call once voice chat is set up. */
export function openVoiceChat(chatId: ID): void {
  const vc = useVoiceChat.getState()
  // A call on this chat that stopped with an error starts over; a live one just comes back up.
  if (vc.chatId === chatId && vc.phase === 'error') vc.stop()
  useVoiceView.setState({ chatId, expanded: true })
}

/** Hang up and close voice mode. */
export function endVoiceChat(): void {
  useVoiceChat.getState().stop()
  useVoiceView.getState().close()
}

/** Route of a chat. */
export const chatPath = (id: ID): string => `/chat/${id}`

export const VOICE_LABEL: Record<VoicePhase, string> = {
  off: 'Voice chat',
  connecting: 'Connecting',
  listening: 'Listening',
  hearing: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  error: 'Voice chat stopped'
}

/** The latest words of a caption (live subtitles show what's being said now, not how it began). */
export function tail(text: string, words: number): string {
  const w = text.trim().split(/\s+/)
  return w.length > words ? `…${w.slice(-words).join(' ')}` : text.trim()
}

if (import.meta.env.DEV && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__voiceView = useVoiceView
