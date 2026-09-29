// Voice chat — a realtime, full-duplex conversation with the chat's text model. The microphone is always open: the
// voice server (`voice:chatStart` → realtime.py) says when a turn ends, the model's reply streams in and is spoken
// clause by clause as it arrives, and talking over it stops it mid-word (the reply is kept up to where it was heard).
// Everything lands in the chat as ordinary messages (`ChatMessage.voice`).
//
//   useVoiceChat.getState().start(chatId)   // connect + listen
//   useVoiceChat.getState().stop()
//
// Levels for the orb come from `voiceLevels()` (read per frame; not store state).
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import { reasoningOptions } from '@shared/llm-params'
import type { Chat, ChatMessage, CharacterVoice, ID, LlmConnector } from '@shared/types'
import type { VoiceChatEvent, VoiceChatSession } from '@shared/voice-chat'
import { errorText, invoke, streamLlm, type StreamHandle } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toLlmMessages } from '@/features/create/agent'
import { audioInput, audioOutput, onAudioInput, onAudioOutput } from '@/lib/audio-devices'
import { openMic, openPlayer, type MicHandle, type PlayerHandle } from './audio'
import { Clauses, speakable } from './clauses'

export type VoicePhase = 'off' | 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'error'

interface State {
  phase: VoicePhase
  chatId?: ID
  muted: boolean
  /** What the user is saying right now (live caption). */
  heard: string
  /** What the assistant has said so far in this reply. */
  said: string
  voice?: VoiceChatSession['voice']
  /** Fatal (phase 'error') or about the last reply (the conversation goes on). */
  error?: string
  /** Latency of the last reply: end of the user's turn → first sound (ms). */
  latency?: number
  start: (chatId: ID, opts?: { voice?: CharacterVoice; llm?: LlmChoice }) => Promise<void>
  stop: () => void
  setMuted: (m: boolean) => void
}

const debug = (...args: unknown[]): void => console.debug('[voice-chat]', ...args)

// ─── live levels (per frame, outside React) ──────────────────────────────────

const levels = { input: 0, output: 0 }
let mic: MicHandle | null = null
let player: PlayerHandle | null = null

/** Microphone and reply levels (0…1), smoothed — read every animation frame by the orb. */
export function voiceLevels(): { input: number; output: number } {
  const i = mic?.level() ?? 0
  const o = player?.level() ?? 0
  levels.input += (Math.min(1, i * 2.2) - levels.input) * (i > levels.input ? 0.5 : 0.12)
  levels.output += (Math.min(1, o * 1.8) - levels.output) * (o > levels.output ? 0.55 : 0.1)
  return levels
}

// ─── the conversation ────────────────────────────────────────────────────────

const VOICE_SYSTEM = (name: string): string =>
  [
    'You are talking with the user out loud, in real time, like on a phone call. Everything you write is spoken by a voice as soon as you write it.',
    'Keep it natural and short: usually one to three sentences, like a person talking. Longer only when they ask for it (a story, an explanation) — then keep talking in plain spoken sentences.',
    'Never use markdown, lists, headings, code, emojis, URLs or stage directions. Spell out what a voice should say (numbers, symbols) the way a person would.',
    'They can interrupt you. When a reply of yours ends with "—" it was cut off there: they only heard that much. Don’t repeat it; answer what they said next. If they only tell you to stop or wait, just say something very short like "Sure." and let them talk.',
    name ? `The user's name is ${name}.` : ''
  ]
    .filter(Boolean)
    .join('\n')

interface Reply {
  id: string
  msgId: ID
  stream: StreamHandle | null
  clauses: Clauses
  /** Clause texts by seq. */
  texts: Map<number, string>
  /** Where each clause's audio sits in the player (absolute sample positions at the player's rate). */
  queued: Map<number, { start: number; end: number }>
  /** Clauses whose audio has all arrived (or that had none). */
  audioDone: Set<number>
  llmDone: boolean
  firstSound?: number
  canceled: boolean
}

let ws: WebSocket | null = null
let reply: Reply | null = null
let lastTurnAt = 0
let lastUserMsg: ID | undefined
let llmChoice: LlmChoice | undefined
let pending: { seq: number; rate: number } | null = null
/** Samples pushed to the player since it opened (its own `written` count). */
let pushed = 0
/** The user is mid-turn (from the server's voice activity) — live captions only count then. */
let userTalking = false
/** The server is listening (its models are loaded): microphone audio goes out only from then on. */
let listening = false
/** Unsubscribes from microphone / speaker changes made during the call. */
let offDevices: (() => void) | null = null
/**
 * This conversation's copy of the chat. Every write goes out from it: the store's copy can briefly hold an older
 * version (main's echo of an earlier write lands after a newer optimistic one), and reading that back would drop
 * turns.
 */
let doc: Chat | null = null

const set = (p: Partial<State>): void => useVoiceChat.setState(p)
const get = (): State => useVoiceChat.getState()

function send(msg: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

function saveChat(fn: (c: Chat) => Chat): void {
  if (!doc) return
  doc = { ...fn(doc), updatedAt: Date.now() }
  void db.put('chats', doc)
}

function patchMessage(id: ID, patch: Partial<ChatMessage>): void {
  saveChat((c) => ({ ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) }))
}

const played = (): number => player?.played().samples ?? 0

/** A clause has been heard once all its audio arrived and the player went past its last sample. */
function clauseHeard(r: Reply, seq: number): boolean {
  if (!r.audioDone.has(seq)) return false
  const q = r.queued.get(seq)
  return !q || played() >= q.end
}

function finished(r: Reply): boolean {
  return r.llmDone && [...r.texts.keys()].every((seq) => clauseHeard(r, seq))
}

/** Text of the reply that was actually heard (whole clauses heard + the heard part of the one playing). */
function heardText(r: Reply): string {
  const now = played()
  const parts: string[] = []
  for (const [seq, text] of [...r.texts.entries()].sort((a, b) => a[0] - b[0])) {
    const q = r.queued.get(seq)
    if (clauseHeard(r, seq)) parts.push(text)
    else if (q && now > q.start) {
      const frac = Math.min(1, (now - q.start) / Math.max(1, q.end - q.start))
      const words = text.split(/\s+/)
      parts.push(words.slice(0, Math.max(1, Math.round(words.length * frac))).join(' '))
      break
    } else break
  }
  return parts.join(' ').trim()
}

/** Playback moved on: update the caption and close the reply once it has all been heard. */
function progress(): void {
  const r = reply
  if (!r || r.canceled) return
  const said = heardText(r)
  if (said !== get().said) set({ said })
  if (finished(r)) {
    debug('reply heard in full', r.id)
    reply = null
    send({ type: 'playback', playing: false })
    set({ phase: userTalking ? 'hearing' : 'listening' })
  }
}

/** Stop the reply now: cut the sound, stop the model, keep what was heard. */
function cutReply(keepText: boolean): void {
  const r = reply
  if (!r || r.canceled) return
  r.canceled = true
  r.stream?.abort()
  send({ type: 'cancel', id: r.id })
  const text = keepText ? heardText(r) : ''
  debug('cut reply', r.id, keepText ? `kept “${text}”` : 'dropped')
  player?.stop()
  send({ type: 'playback', playing: false })
  reply = null
  if (text) patchMessage(r.msgId, { content: `${text} —`, voice: { interrupted: true } })
  else saveChat((c) => ({ ...c, messages: c.messages.filter((m) => m.id !== r.msgId) }))
  set({ said: '' })
}

function onTurn(text: string, continues: boolean): void {
  const clean = text.trim()
  userTalking = false
  if (!clean) return
  lastTurnAt = performance.now()
  // They picked up right after the previous turn (it ended too early): that turn and this are one.
  if (continues && lastUserMsg && doc?.messages.some((m) => m.id === lastUserMsg)) {
    cutReply(false)
    const id = lastUserMsg
    saveChat((c) => ({
      ...c,
      messages: c.messages.filter((m, i, all) => !(m.role === 'assistant' && m.voice && all[i - 1]?.id === id)).map((m) => (m.id === id ? { ...m, content: clean } : m)),
      // The chat was named after the first part ("Hey."): name it after the whole turn.
      title: c.messages[0]?.id === id ? clean.slice(0, 60) : c.title
    }))
  } else {
    if (reply) cutReply(true)
    const msg: ChatMessage = { id: nanoid(10), role: 'user', content: clean, createdAt: Date.now(), voice: {} }
    lastUserMsg = msg.id
    saveChat((c) => ({ ...c, messages: [...c.messages, msg], title: c.messages.length ? c.title : clean.slice(0, 60) }))
  }
  debug('turn', continues ? '(continues)' : '', clean)
  set({ heard: '' })
  void respond()
}

async function respond(): Promise<void> {
  const c = doc
  if (!c) return
  const llm = llmChoice ?? c.llm ?? defaultLlm()
  if (!llm) {
    set({ phase: 'error', error: 'No text model is set up — add one in Connectors.' })
    return
  }
  const r: Reply = { id: nanoid(8), msgId: nanoid(10), stream: null, clauses: new Clauses(), texts: new Map(), queued: new Map(), audioDone: new Set(), llmDone: false, canceled: false }
  // Earlier replies that failed stay out of what the model reads.
  const history = toLlmMessages(c.messages.filter((m) => m.role !== 'tool' && !(m.role === 'assistant' && (!m.content || m.content.startsWith('⚠')))))
  reply = r
  set({ phase: userTalking ? 'hearing' : 'thinking', said: '', error: undefined })
  saveChat((cc) => ({ ...cc, messages: [...cc.messages, { id: r.msgId, role: 'assistant', content: '', createdAt: Date.now(), voice: {} }] }))
  const conn = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  // Thinking first would add seconds of silence: off where the model can switch it.
  const canThink = conn?.category === 'llm' && reasoningOptions(conn.kind, conn.models?.find((m) => m.id === llm.model)).includes('off')
  let seq = 0
  const say = (clause: string): void => {
    if (r.canceled) return
    const t = speakable(clause)
    if (!t) return
    r.texts.set(seq, t)
    send({ type: 'say', id: r.id, seq, text: t })
    debug('say', r.id, seq, t)
    seq++
  }
  const started = performance.now()
  let tokens = false
  r.stream = streamLlm(
    {
      connectorId: llm.connectorId,
      model: llm.model,
      system: VOICE_SYSTEM(useSettings.getState().settings?.userName ?? ''),
      messages: history,
      maxTokens: 700,
      temperature: 0.7,
      ...(canThink ? { reasoning: 'off' as const } : {})
    },
    (full) => {
      if (r.canceled) return
      if (!tokens && full.trim()) {
        tokens = true
        debug('first tokens after', Math.round(performance.now() - started), 'ms')
      }
      for (const clause of r.clauses.feed(full)) say(clause)
    }
  )
  try {
    const res = await r.stream.done
    if (r.canceled) return
    for (const clause of r.clauses.flush(res.text)) say(clause)
    r.llmDone = true
    patchMessage(r.msgId, { content: res.text.trim() })
    if (!r.texts.size) {
      reply = null
      saveChat((cc) => ({ ...cc, messages: cc.messages.filter((m) => m.id !== r.msgId || m.content) }))
      set({ phase: userTalking ? 'hearing' : 'listening' })
    } else progress()
  } catch (err) {
    if (r.canceled) return
    debug('reply failed', errorText(err))
    reply = null
    saveChat((cc) => ({ ...cc, messages: cc.messages.filter((m) => m.id !== r.msgId) }))
    set({ phase: userTalking ? 'hearing' : 'listening', error: errorText(err) })
  }
}

function onEvent(ev: VoiceChatEvent): void {
  switch (ev.type) {
    case 'ready':
      debug('ready')
      listening = true
      set({ phase: 'listening', error: undefined })
      break
    case 'vad':
      if (ev.speaking) {
        userTalking = true
        if (reply?.firstSound) player?.duck(0.28)
        else set({ phase: 'hearing' })
        // Picking up right after a turn: whatever reply was starting is premature — hold it until the turn is clear.
        if (ev.continues && reply && !reply.firstSound) player?.duck(0.1)
      } else {
        userTalking = false
        player?.duck(1)
        const phase: VoicePhase = reply ? (reply.firstSound ? 'speaking' : 'thinking') : 'listening'
        set({ phase, ...(ev.backchannel ? { heard: '' } : {}) })
      }
      break
    case 'partial':
      // Late partials of a turn that already ended would put old words back up.
      if (userTalking) set({ heard: ev.text, ...(reply?.firstSound ? {} : { phase: 'hearing' as const }) })
      break
    case 'turn':
      debug('turn timing', JSON.stringify(ev.timing))
      onTurn(ev.text, !!ev.continues)
      break
    case 'interrupt':
      debug('interrupt', ev.text)
      cutReply(true)
      set({ phase: 'hearing' })
      break
    case 'audio_start':
      if (reply && ev.id === reply.id) pending = { seq: ev.seq, rate: ev.sampleRate }
      break
    case 'audio_end':
      if (reply && ev.id === reply.id) {
        reply.audioDone.add(ev.seq)
        progress()
      }
      break
    case 'error':
      debug('server error', ev.message)
      set({ error: ev.message })
      break
  }
}

function onAudio(data: ArrayBuffer): void {
  const r = reply
  if (!r || r.canceled || !player || data.byteLength < 6) return
  const view = new DataView(data)
  const seq = view.getUint32(1, true)
  const rate = pending?.seq === seq ? pending.rate : 24000
  const pcm = new Int16Array(data.slice(5))
  const outLen = Math.floor(pcm.length / (rate / player.played().rate))
  const q = r.queued.get(seq) ?? { start: pushed, end: pushed }
  q.end += outLen
  r.queued.set(seq, q)
  pushed += outLen
  player.push(seq, pcm, rate)
  if (!r.firstSound) {
    r.firstSound = performance.now()
    const latency = Math.round(r.firstSound - lastTurnAt)
    debug('first sound', latency, 'ms after the turn')
    set({ ...(userTalking ? {} : { phase: 'speaking' as const }), latency })
    if (userTalking) player.duck(0.28)
    send({ type: 'playback', playing: true })
  }
}

function sendMic(pcm: ArrayBuffer): void {
  if (listening && ws?.readyState === WebSocket.OPEN && !get().muted) ws.send(pcm)
}

async function switchMic(deviceId: string): Promise<void> {
  if (!mic) return
  try {
    const next = await openMic(sendMic, deviceId)
    if (!mic) return next.close()
    mic.close()
    mic = next
    if (get().muted) mic.setMuted(true)
    debug('microphone switched', deviceId || 'default')
  } catch (err) {
    set({ error: `Couldn’t switch the microphone: ${errorText(err)}` })
  }
}

export const useVoiceChat = create<State>(() => ({
  phase: 'off',
  muted: false,
  heard: '',
  said: '',
  async start(chatId, opts = {}) {
    if (get().phase !== 'off') get().stop()
    const chat = db.get('chats', chatId) ?? ((await invoke('db:get', 'chats', chatId)) as Chat | null)
    if (!chat) {
      set({ phase: 'error', chatId, error: 'This chat no longer exists.' })
      return
    }
    doc = chat
    set({ phase: 'connecting', chatId, error: undefined, heard: '', said: '', latency: undefined })
    llmChoice = opts.llm
    try {
      const session = await invoke('voice:chatStart', opts.voice)
      set({ voice: session.voice })
      pushed = 0
      // The worklet reports progress per ~100 ms slice and when it runs dry: both move the caption on.
      player = await openPlayer({ onHeard: progress, onIdle: progress }, audioOutput())
      await new Promise<void>((resolve, reject) => {
        const sock = new WebSocket(session.url)
        sock.binaryType = 'arraybuffer'
        ws = sock
        sock.onopen = () => {
          if (session.hello) sock.send(JSON.stringify(session.hello))
          sock.send(JSON.stringify({ type: 'start', tts: session.tts }))
          resolve()
        }
        sock.onerror = () => reject(new Error('Couldn’t reach the voice engine'))
        sock.onclose = () => {
          if (ws === sock && get().phase !== 'off') set({ phase: 'error', error: 'The voice engine stopped' })
        }
        sock.onmessage = (e) => {
          if (typeof e.data === 'string') onEvent(JSON.parse(e.data) as VoiceChatEvent)
          else onAudio(e.data as ArrayBuffer)
        }
      })
      mic = await openMic(sendMic, audioInput())
      if (get().muted) mic.setMuted(true)
      // Picking another microphone or speaker mid-call switches it without hanging up.
      const offIn = onAudioInput((id) => void switchMic(id))
      const offOut = onAudioOutput((id) => player?.setSink(id))
      offDevices = () => {
        offIn()
        offOut()
      }
    } catch (err) {
      get().stop()
      set({ phase: 'error', chatId, error: errorText(err) })
    }
  },
  stop() {
    cutReply(true)
    offDevices?.()
    offDevices = null
    mic?.close()
    mic = null
    player?.close()
    player = null
    const sock = ws
    ws = null
    sock?.close()
    reply = null
    lastUserMsg = undefined
    userTalking = false
    listening = false
    doc = null
    levels.input = levels.output = 0
    set({ phase: 'off', heard: '', said: '' })
  },
  setMuted(m) {
    mic?.setMuted(m)
    set({ muted: m })
  }
}))

if (import.meta.env.DEV && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__voiceChat = useVoiceChat
