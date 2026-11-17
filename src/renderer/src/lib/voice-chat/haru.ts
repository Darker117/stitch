// Voice chat with Haru-4B (`settings.voiceChat.mode 'haru'`, `@shared/haru`): a full-duplex speech-to-speech model that
// hears the user and talks back at the same time, in the voice of a clip and as the character a card describes. Nothing
// here decides anything — no turns, no agent, no text model: realtime.py ("mode": "haru") passes the microphone to
// Stitch's Haru worker and sends every 133 ms frame of its voice back (reply "haru", one endless stream) with its words
// (`haru_text`). This writes the conversation into the chat: the user's turns from the listening half (`turn`), Haru's
// words as they come, one message per stretch of its talking (`ChatMessage.voice.haru`). Talking over it stops it:
// its voice eases down as they start, and on `interrupt` what's still queued is dropped (the server hushes the model
// itself until their turn is over) and its message ends " —".
import { nanoid } from 'nanoid'
import type { ChatMessage, ID } from '@shared/types'
import type { VoiceChatEvent } from '@shared/voice-chat'
import type { SilenceAct } from '@shared/mind/silence'
import { toast } from '@/stores/toast'
import { readAudioFrame } from './audio'
import { rememberCall } from './haru-memory'
import type { CallContext } from './conversation'
import type { TurnBrain } from './turns'

/** Words this many frames (133 ms each) after its last ones start a new message: it stopped and came back. */
const NEW_MESSAGE_FRAMES = 22
/** A frame slower than this on the GPU can't keep up with the call (133 ms is the frame). */
const SLOW_MS = 125
/** GPU memory free under this (MB): the card is full — another program's or a render's models — and everything on it crawls. */
const FULL_MB = 350
/** The notes this writes on the call (so it only ever clears its own). */
const NOTE = { slow: 'slow', lost: 'lost' } as const

const spaced = (a: string, b: string): string => (a ? a + b : b.replace(/^\s+/, ''))

export function haruBrain(ctx: CallContext): TurnBrain {
  const began = Date.now()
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
  /** Reports in a row that were too slow, the note showing ('' = none) and when a "skipped" note goes. */
  let slowRun = 0
  let note: '' | (typeof NOTE)[keyof typeof NOTE] = ''
  let noteTimer: ReturnType<typeof setTimeout> | null = null

  function setNote(kind: typeof note, text?: string): void {
    if (noteTimer) clearTimeout(noteTimer)
    noteTimer = null
    if (!kind && !note) return
    note = kind
    ctx.set({ error: kind ? text : undefined })
  }

  /** How it's keeping up (every ~5 s, and at once when frames were let go). One slow report is a hiccup — another
   *  program's burst on the GPU — and it catches up by itself; the note comes when it stays slow, and goes when it's fine. */
  function stats(ev: Extract<VoiceChatEvent, { type: 'haru_stats' }>): void {
    ctx.set({ tickMs: ev.step_ms })
    const full = typeof ev.free_mb === 'number' && ev.free_mb < FULL_MB
    const why = full ? ' Its GPU’s memory is full: something else (a render, another model, another program) is using the same card.' : ''
    if (ev.dropped) {
      setNote(NOTE.lost, `Haru fell behind for a moment and missed a little of what you said.${why}`)
      noteTimer = setTimeout(() => note === NOTE.lost && setNote(''), 12_000)
      return
    }
    slowRun = ev.step_ms > SLOW_MS ? slowRun + 1 : 0
    if (slowRun >= 2) setNote(NOTE.slow, `Haru takes ${ev.step_ms} ms for each 133 ms of conversation right now — it can’t keep up.${why || ' Something else may be using its GPU.'}`)
    else if (!slowRun && note === NOTE.slow) setNote('')
  }

  /** They talked over it: what's queued of its voice goes, and what it had said so far is where its message ends. */
  function interrupted(): void {
    const player = ctx.player()
    player?.stop()
    player?.duck(1)
    const id = msgId
    if (id && speaking && ctx.doc()?.messages.some((m) => m.id === id)) {
      const content = /[—–-]\s*$/.test(said) ? said : `${said.trimEnd()} —`
      ctx.save((c) => ({ ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, content, voice: { ...m.voice, haru: true, interrupted: true } } : m)) }), true)
    }
    // Whatever it says next is a new message.
    theirsSince = true
    speaking = false
    ctx.set({ said: '' })
    phase()
  }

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
          stats(ev)
          break
        case 'vad':
          userTalking = ev.speaking
          // Starting to talk while it talks: it eases down at once (it stops when it's clear they're cutting in).
          ctx.player()?.duck(ev.speaking && speaking ? 0.3 : 1)
          phase()
          break
        case 'interrupt':
          ctx.debug('interrupt', ev.text)
          interrupted()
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
      if (noteTimer) clearTimeout(noteTimer)
      ctx.save((c) => c, true)
      // What they said about themself in the call goes into Stitch's memory (Haru keeps nothing by itself): the next
      // call — and every chat — knows it.
      const chat = ctx.doc()
      if (chat) {
        const said = chat.messages.filter((m) => m.createdAt >= began && (m.role === 'user' || m.voice?.haru))
        void rememberCall(chat.id, said)
          .then((n) => n && toast.info(n === 1 ? 'Saved one thing from your call to memory' : `Saved ${n} things from your call to memory`))
          .catch(() => {})
      }
    }
  }
}
