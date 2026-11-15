// Voice chat with Haru-4B (`settings.voiceChat.mode 'haru'`, `@shared/haru`): a full-duplex speech-to-speech model that
// hears the user and talks back at the same time, in the voice of a clip and as the character a card describes. Nothing
// here decides anything — no turns, no agent, no text model: realtime.py ("mode": "haru") passes the microphone to
// Stitch's Haru worker and sends every 133 ms frame of its voice back (reply "haru", one endless stream) with its words
// (`haru_text`). This writes the conversation into the chat: the user's turns from the listening half (`turn`), Haru's
// words as they come, one message per stretch of its talking (`ChatMessage.voice.haru`).
import { nanoid } from 'nanoid'
import type { ChatMessage, ID } from '@shared/types'
import type { VoiceChatEvent } from '@shared/voice-chat'
import type { SilenceAct } from '@shared/mind/silence'
import { readAudioFrame } from './audio'
import type { CallContext } from './conversation'
import type { TurnBrain } from './turns'

/** Words this many frames (133 ms each) after its last ones start a new message: it stopped and came back. */
const NEW_MESSAGE_FRAMES = 22
/** A frame slower than this on the GPU can't keep up with the call (133 ms is the frame). */
const SLOW_MS = 125

const spaced = (a: string, b: string): string => (a ? a + b : b.replace(/^\s+/, ''))

export function haruBrain(ctx: CallContext): TurnBrain {
  let ready = false
  let speaking = false
  let userTalking = false
  /** Haru's message being written, and the frame of its last words. */
  let msgId: ID | null = null
  let lastAt = -1000
  /** The user took a turn since its last words: its next words start a new message. */
  let theirsSince = false
  let lastUserMsg: ID | null = null
  let said = ''

  const phase = (): void => {
    if (!ready) return
    ctx.set({ phase: speaking ? 'speaking' : userTalking ? 'hearing' : 'listening' })
  }

  function words(text: string, at: number): void {
    if (!text) return
    const fresh = !msgId || theirsSince || at - lastAt > NEW_MESSAGE_FRAMES || !ctx.doc()?.messages.some((m) => m.id === msgId)
    lastAt = at
    theirsSince = false
    if (fresh) {
      const msg: ChatMessage = { id: nanoid(10), role: 'assistant', content: text.replace(/^\s+/, ''), createdAt: Date.now(), voice: { haru: true } }
      msgId = msg.id
      said = msg.content
      ctx.save((c) => ({ ...c, messages: [...c.messages, msg] }))
    } else {
      said = spaced(said, text)
      const id = msgId
      const content = said
      ctx.save((c) => ({ ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, content } : m)) }))
    }
    ctx.set({ said: said.split(/\s+/).slice(-26).join(' ') })
  }

  function turn(text: string, continues: boolean): void {
    const clean = text.trim()
    if (!clean) return
    ctx.set({ lastTurn: clean, heard: '' })
    if (continues && lastUserMsg && ctx.doc()?.messages.some((m) => m.id === lastUserMsg)) {
      const id = lastUserMsg
      ctx.save((c) => ({ ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, content: clean } : m)), title: c.messages[0]?.id === id ? clean.slice(0, 60) : c.title }), true)
      return
    }
    const msg: ChatMessage = { id: nanoid(10), role: 'user', content: clean, createdAt: Date.now(), voice: {} }
    lastUserMsg = msg.id
    theirsSince = true
    // Haru answers as they talk: words it said while they were still speaking stay after their turn.
    ctx.save((c) => {
      const at = msgId ? c.messages.findIndex((m) => m.id === msgId) : -1
      const messages = [...c.messages]
      if (at >= 0 && at === messages.length - 1 && speaking) messages.splice(at, 0, msg)
      else messages.push(msg)
      return { ...c, messages, title: c.messages.length ? c.title : clean.slice(0, 60) }
    }, true)
  }

  return {
    onEvent(ev: VoiceChatEvent) {
      switch (ev.type) {
        case 'haru_ready':
          ready = true
          ctx.debug('haru ready', ev.prompt_ms, 'ms on', ev.device)
          ctx.set({ error: undefined })
          phase()
          break
        case 'haru_speaking':
          speaking = ev.speaking
          if (!speaking) ctx.save((c) => c, true)
          phase()
          break
        case 'haru_text':
          words(ev.text, ev.at)
          break
        case 'haru_stats':
          ctx.set({ tickMs: ev.step_ms })
          if (ev.step_ms > SLOW_MS || ev.dropped) ctx.set({ error: `Haru takes ${ev.step_ms} ms for each 133 ms of conversation on this GPU — it can't keep up${ev.dropped ? ' (some of what you said was skipped)' : ''}.` })
          break
        case 'vad':
          userTalking = ev.speaking
          phase()
          break
        case 'partial':
          ctx.set({ heard: ev.text })
          break
        case 'turn':
          turn(ev.text, !!ev.continues)
          break
        default:
          break
      }
    },
    onAudio(data: ArrayBuffer) {
      const player = ctx.player()
      const frame = readAudioFrame(data)
      if (!player || !frame || (frame.id !== undefined && frame.id !== 'haru')) return
      player.push(frame.seq, frame.pcm, 24000)
    },
    progress() {},
    cut() {
      ctx.player()?.stop()
    },
    typed(text: string, attachments: ID[]) {
      // Haru only hears: what's typed goes into the chat as it is.
      const words = text.trim()
      if (!words && !attachments.length) return
      const msg: ChatMessage = { id: nanoid(10), role: 'user', content: words, createdAt: Date.now(), ...(attachments.length ? { attachments } : {}), voice: {} }
      ctx.save((c) => ({ ...c, messages: [...c.messages, msg] }), true)
    },
    announce() {
      return false
    },
    async urge(): Promise<SilenceAct> {
      return 'waited'
    },
    onLive() {},
    drain() {},
    close() {
      ctx.save((c) => c, true)
    }
  }
}
