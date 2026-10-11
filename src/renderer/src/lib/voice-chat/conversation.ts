// Voice chat — a realtime, full-duplex conversation with the chat's agent. The microphone is always open: the
// voice server (`voice:chatStart` → realtime.py) says when a turn ends, the agent's reply streams in and is spoken
// clause by clause as it arrives, and talking over it stops it mid-word (the reply is kept up to where it was heard).
// The agent can use every app tool while talking: it says what it's doing, the tools run, and it carries on
// speaking. A chat whose agent runs on a harness (DeepSeek Harness / Hermes) talks through `agents:send` — main owns
// that chat's writes then, and the reply streams back on `agents:live`; otherwise Stitch's own loop runs here
// (`features/create/agent.ts runAgent` with `voice`). Everything lands in the chat as ordinary messages
// (`ChatMessage.voice`).
//
//   useVoiceChat.getState().start(chatId)   // connect + listen
//   useVoiceChat.getState().stop()
//
// Levels for the orb come from `voiceLevels()` (read per frame; not store state).
//
// Work that finishes while the call goes on — subagents the agent started (`lib/agent/subagents.ts`), a harness
// agent's background rounds — is told at the next pause (`voiceAnnounce`): never over the user, never mid-reply.
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { AgentLiveEvent, HarnessId } from '@shared/agents'
import type { Chat, ChatMessage, CharacterVoice, ID, VoiceChatPick } from '@shared/types'
import type { VoiceChatEvent, VoiceChatSession } from '@shared/voice-chat'
import { toolTextStart } from '@shared/tool-text'
import { errorText, invoke, on } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { isOffline } from '@/lib/offline'
import { useAppLocation } from '@/lib/agent/app-nav'
import { db } from '@/stores/db'
import { runAgent } from '@/features/create/agent'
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
  /**
   * Speak with another voice (null = the default voice): remembered for voice chat, and a call in progress switches
   * from its next clause on (the voice server loads it right away).
   */
  setVoice: (pick: VoiceChatPick | null) => Promise<void>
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

interface Reply {
  id: string
  /** The agent run behind this reply (one or more steps: text, tools, more text). */
  run: { abort: () => void } | null
  /** Harness turns: the `agents:send` turn id (its live events), the message being spoken and its text so far. */
  turn?: string
  msg?: ID
  msgText: string
  /** The step being spoken and its clause splitter. */
  step: number
  clauses: Clauses
  /** Next clause number. */
  seq: number
  /** Clause texts by seq. */
  texts: Map<number, string>
  /** Which step's message each clause belongs to. */
  owner: Map<number, ID>
  /** Where each clause's audio sits in the player (absolute sample positions at the player's rate). */
  queued: Map<number, { start: number; end: number }>
  /** Clauses whose audio has all arrived (or that had none). */
  audioDone: Set<number>
  llmDone: boolean
  firstSound?: number
  canceled: boolean
  /** Ready-made lines said at a pause (no agent run behind them: cutting them stops nothing else). */
  lines?: boolean
  /** When the reply began (its step messages are newer). */
  started: number
}

let ws: WebSocket | null = null
let reply: Reply | null = null
/** The chat's agent runs on a harness: turns go through main (`agents:send`). */
let harness: HarnessId | null = null
let offLive: (() => void) | null = null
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
/** When the user last made a sound (voice activity / captions): announcements wait for a real pause after it. */
let lastVoiceAt = 0
/** Notes waiting for the next pause (Stitch's loop answers them) and lines to say as they are (harness background work). */
const notes: string[] = []
const lines: string[] = []
let noteTimer: ReturnType<typeof setInterval> | null = null
/** Background harness rounds on this chat: their text so far, per turn (said at the next pause when they end). */
const bgText = new Map<string, string>()
const PAUSE_MS = 1500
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

/**
 * The call's chat: the conversation is the call's own copy (messages and usage — its replies write faster than the
 * store echoes them back), every other field is the chat as it is now, so a model, "Ask before generating" or approval
 * mode changed in the chat's header mid-call counts and the call's next write never puts the old one back.
 */
function callDoc(): Chat | null {
  if (!doc) return null
  const now = db.get('chats', doc.id)
  return now ? { ...now, messages: doc.messages, ...(doc.usage ? { usage: doc.usage } : {}) } : doc
}

function saveChat(fn: (c: Chat) => Chat): void {
  const base = callDoc()
  if (!base) return
  doc = { ...fn(base), updatedAt: Date.now() }
  void db.put('chats', doc)
}

/** Write to the chat a call is on through the call's own copy (else the next write of the call would drop it). */
export function voicePatch(chatId: ID, fn: (c: Chat) => Chat): boolean {
  if (!doc || get().chatId !== chatId || get().phase === 'off') return false
  if (harness) return false // main owns a harness chat's writes during its turns
  saveChat(fn)
  return true
}

/**
 * Something finished while the call goes on (subagents' results, a workflow run): Stitch's loop tells the user about it at the next
 * pause. Returns false when no call is on that chat (the caller writes it into the chat instead).
 */
export function voiceAnnounce(chatId: ID, note: string): boolean {
  const ph = get().phase
  if (!doc || get().chatId !== chatId || ph === 'off' || ph === 'error' || ph === 'connecting') return false
  if (harness) {
    // A harness chat: the note goes into the chat once its turn is done; the call just says it's there.
    lines.push('By the way, the work running in the background finished — the results are in the chat.')
    armNotes()
    return false
  }
  notes.push(note)
  armNotes()
  return true
}

function armNotes(): void {
  if (!noteTimer) noteTimer = setInterval(tellNotes, 400)
}

/** At a real pause (nothing playing or being written, the user quiet for a moment), say what's waiting. */
function tellNotes(): void {
  if ((!notes.length && !lines.length) || get().phase === 'off') {
    if (noteTimer) clearInterval(noteTimer)
    noteTimer = null
    if (get().phase === 'off') notes.length = lines.length = 0
    return
  }
  if (reply || userTalking || get().phase !== 'listening' || performance.now() - lastVoiceAt < PAUSE_MS) return
  if (notes.length && !harness) {
    const text = notes.splice(0).join('\n\n')
    saveChat((c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'user', content: text, createdAt: Date.now(), note: true, voice: {} }] }))
    debug('telling a note at the pause')
    void respond()
    return
  }
  if (lines.length) speakLines(lines.splice(0))
}

/** Say ready-made lines (no model): a reply that is only these clauses. */
function speakLines(texts: string[]): void {
  const r = newReply()
  r.lines = true
  reply = r
  set({ phase: 'speaking', said: '', error: undefined })
  for (const t of texts) for (const clause of r.clauses.flush(t)) sayClause(r, clause, '')
  replyDone(r)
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

/**
 * What was actually heard, per step message (whole clauses heard + the heard part of the one playing), and whether
 * everything that step said was heard.
 */
function heardParts(r: Reply): Map<ID, { text: string; whole: boolean }> {
  const now = played()
  const out = new Map<ID, { text: string; whole: boolean }>()
  let stopped = false
  for (const [seq, text] of [...r.texts.entries()].sort((a, b) => a[0] - b[0])) {
    const owner = r.owner.get(seq) ?? ''
    const cur = out.get(owner) ?? { text: '', whole: true }
    out.set(owner, cur)
    if (stopped) {
      cur.whole = false
      continue
    }
    const q = r.queued.get(seq)
    if (clauseHeard(r, seq)) cur.text = `${cur.text} ${text}`.trim()
    else {
      if (q && now > q.start) {
        const frac = Math.min(1, (now - q.start) / Math.max(1, q.end - q.start))
        const words = text.split(/\s+/)
        cur.text = `${cur.text} ${words.slice(0, Math.max(1, Math.round(words.length * frac))).join(' ')}`.trim()
      }
      cur.whole = false
      stopped = true
    }
  }
  return out
}

/** Text of the reply that was actually heard (for the caption). */
function heardText(r: Reply): string {
  return [...heardParts(r).values()]
    .map((p) => p.text)
    .filter(Boolean)
    .join(' ')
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

/** Stop the reply now: cut the sound, stop the agent, keep what was heard (and every tool call it made). */
function cutReply(keepText: boolean): void {
  const r = reply
  if (!r || r.canceled) return
  r.canceled = true
  r.run?.abort()
  send({ type: 'cancel', id: r.id })
  const parts = heardParts(r)
  debug('cut reply', r.id, keepText ? `kept “${heardText(r)}”` : 'dropped')
  player?.stop()
  send({ type: 'playback', playing: false })
  reply = null
  if (r.lines) {
    set({ said: '' })
    return
  }
  if (harness) {
    // Main owns the chat during harness turns: it stops the turn and cuts the spoken messages to what was heard.
    const messages = [...parts].filter(([, p]) => !p.whole || !keepText).map(([id, p]) => ({ id, text: keepText ? p.text : '' }))
    const chatId = get().chatId
    if (chatId) void invoke('agents:cancel', chatId, { messages }).catch(() => {})
    set({ said: '' })
    return
  }
  saveChat((c) => ({
    ...c,
    messages: c.messages
      .map((m) => {
        const p = parts.get(m.id)
        if (!p || (p.whole && keepText)) return m
        const text = keepText ? p.text : ''
        return { ...m, content: text ? `${text} —` : '', voice: { interrupted: true } }
      })
      // Steps with nothing heard and no tool calls go (including the one still being written).
      .filter((m) => !(m.role === 'assistant' && m.voice && !m.content && !m.toolCalls?.length && (parts.has(m.id) || m.createdAt >= r.started)))
  }))
  set({ said: '' })
}

function onTurn(text: string, continues: boolean): void {
  const clean = text.trim()
  userTalking = false
  if (!clean) return
  lastTurnAt = performance.now()
  if (harness) {
    // They picked up right after the previous turn: main replaces that message with the whole turn.
    const merge = continues ? lastUserMsg : undefined
    if (reply) cutReply(!merge)
    const id = merge ?? nanoid(10)
    lastUserMsg = id
    debug('turn', merge ? '(continues)' : '', clean)
    set({ heard: '' })
    void respondHarness({ text: clean, messageId: id, replaces: merge })
    return
  }
  // They picked up right after the previous turn (it ended too early): that turn and this are one.
  if (continues && lastUserMsg && doc?.messages.some((m) => m.id === lastUserMsg)) {
    cutReply(false)
    const id = lastUserMsg
    saveChat((c) => ({
      ...c,
      // The reply to the first part goes (its tool calls stay: whatever they started is running).
      messages: c.messages
        .filter((m, i, all) => !(m.role === 'assistant' && m.voice && !m.toolCalls?.length && all[i - 1]?.id === id))
        .map((m) => (m.id === id ? { ...m, content: clean } : m)),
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

function newReply(): Reply {
  return { id: nanoid(8), run: null, msgText: '', step: -1, clauses: new Clauses(), seq: 0, texts: new Map(), owner: new Map(), queued: new Map(), audioDone: new Set(), llmDone: false, canceled: false, started: Date.now() }
}

/** Send one clause of the reply to the voice. */
function sayClause(r: Reply, clause: string, owner: ID): void {
  if (r.canceled) return
  const t = speakable(clause)
  if (!t) return
  const seq = r.seq++
  r.texts.set(seq, t)
  r.owner.set(seq, owner)
  send({ type: 'say', id: r.id, seq, text: t })
  debug('say', r.id, seq, t)
}

/** The reply is complete: close its playback once heard (or right away when it said nothing). */
function replyDone(r: Reply): void {
  r.llmDone = true
  if (!r.texts.size) {
    if (reply === r) reply = null
    set({ phase: userTalking ? 'hearing' : 'listening' })
  } else progress()
}

// ─── harness turns ───────────────────────────────────────────────────────────

/** Speak what's left of the message being spoken (its last sentence may have no full stop yet). */
function finishMessage(r: Reply): void {
  if (!r.msg) return
  for (const clause of r.clauses.flush(spokenPart(r.msgText))) sayClause(r, clause, r.msg)
}

async function respondHarness(req: { text: string; messageId: ID; replaces?: ID }): Promise<void> {
  const chatId = get().chatId
  if (!chatId) return
  const r = newReply()
  reply = r
  set({ phase: userTalking ? 'hearing' : 'thinking', said: '', error: undefined })
  const loc = useAppLocation.getState()
  // The page in words ("Settings → GPUs", "Playing the story: “The Harbor”"), so "this" / "here" resolve.
  const page = await import('@/lib/agent/tools/app-util')
    .then((m) => m.describePage(loc.path, loc.search))
    .then((p) => `${p.page} (${loc.path || '/'})`)
    .catch(() => loc.path || '/')
  try {
    const { turn } = await invoke('agents:send', { chatId, messageId: req.messageId, text: req.text, replaces: req.replaces, voice: true, context: `The user is talking with you by voice while looking at ${page} in Stitch.` })
    r.turn = turn
  } catch (err) {
    if (reply !== r) return
    reply = null
    set({ phase: userTalking ? 'hearing' : 'listening', error: errorText(err) })
  }
}

function onLive(ev: AgentLiveEvent): void {
  // The harness agent working on its own (goal rounds, helper agents, jobs) — tell the user when it settles.
  if (ev.chatId === get().chatId && ev.turn.startsWith('bg-')) {
    if (ev.type === 'text') bgText.set(ev.turn, ev.text)
    if (ev.type === 'done' || ev.type === 'error') {
      const text = spokenPart(bgText.get(ev.turn) ?? '')
      bgText.delete(ev.turn)
      const short = speakable(text).split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 280)
      if (short) {
        lines.push(short)
        armNotes()
      }
    }
    return
  }
  const r = reply
  if (!r || r.canceled || !r.turn || ev.turn !== r.turn || ev.chatId !== get().chatId) return
  switch (ev.type) {
    case 'text':
      if (r.msg !== ev.messageId) {
        finishMessage(r)
        r.msg = ev.messageId
        r.msgText = ''
        r.clauses = new Clauses()
      }
      r.msgText = ev.text
      for (const clause of r.clauses.feed(spokenPart(ev.text))) sayClause(r, clause, ev.messageId)
      break
    case 'permission':
      set({ error: 'The agent is asking for your OK — answer it in the chat.' })
      break
    case 'error':
      finishMessage(r)
      set({ error: ev.message })
      replyDone(r)
      break
    case 'done':
      finishMessage(r)
      replyDone(r)
      break
  }
}

/** The part of a reply before any tool call the model wrote as text (those are never spoken). */
function spokenPart(text: string): string {
  const cut = toolTextStart(text)
  return cut >= 0 ? text.slice(0, cut) : text
}

async function respond(): Promise<void> {
  const c = callDoc()
  if (!c) return
  // The chat's model now (picked mid-call counts), else the one the call started with.
  const llm = c.llm ?? llmChoice ?? defaultLlm()
  if (!llm) {
    set({ phase: 'error', error: 'No text model is set up — add one in Connectors.' })
    return
  }
  const r = newReply()
  reply = r
  set({ phase: userTalking ? 'hearing' : 'thinking', said: '', error: undefined })
  const say = (clause: string, owner: ID): void => sayClause(r, clause, owner)
  // Each step of the run has its own text: a new step starts a new splitter.
  const stepOf = (index: number): void => {
    if (index === r.step) return
    r.step = index
    r.clauses = new Clauses()
  }
  const started = performance.now()
  let tokens = false
  const run = runAgent(
    c.id,
    { onUpdate: () => {}, approve: async () => true },
    {
      voice: true,
      llm,
      doc: { get: () => callDoc() ?? undefined, save: saveChat },
      onText: (full, step) => {
        if (r.canceled) return
        stepOf(step.index)
        if (!tokens && full.trim()) {
          tokens = true
          debug('first tokens after', Math.round(performance.now() - started), 'ms')
        }
        for (const clause of r.clauses.feed(spokenPart(full))) say(clause, step.messageId)
      },
      onStepDone: (text, step) => {
        if (r.canceled) return
        stepOf(step.index)
        for (const clause of r.clauses.flush(spokenPart(text))) say(clause, step.messageId)
        if (step.tools) debug('step', step.index, 'uses', step.tools, 'tool(s)')
      }
    }
  )
  r.run = run
  try {
    await run.done
    if (r.canceled) return
    replyDone(r)
  } catch (err) {
    if (r.canceled) return
    debug('reply failed', errorText(err))
    reply = null
    saveChat((cc) => ({ ...cc, messages: cc.messages.filter((m) => !(m.role === 'assistant' && m.voice && m.createdAt >= r.started && (!m.content || m.content.startsWith('⚠')) && !m.toolCalls?.length)) }))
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
      lastVoiceAt = performance.now()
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
      lastVoiceAt = performance.now()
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

/** The harness the chat's agent runs on, when it's available (else Stitch's own loop talks). */
async function harnessFor(chat: Chat): Promise<HarnessId | null> {
  if (isOffline()) return null
  const agentId = chat.agent?.agentId ?? 'stitch'
  const agent = db.get('agents', agentId) ?? ((await invoke('db:get', 'agents', agentId).catch(() => null)) as import('@shared/agents').AgentDef | null)
  const engine = agent?.engine ?? 'stitch'
  if (engine === 'stitch') return null
  const status = await invoke('agents:status').catch(() => null)
  return status?.harnesses.some((h) => h.id === engine && h.available) ? engine : null
}

/** Bumped by every start and stop: a start still connecting when the call is ended (or another starts) gives up. */
let callGen = 0

export const useVoiceChat = create<State>(() => ({
  phase: 'off',
  muted: false,
  heard: '',
  said: '',
  async start(chatId, opts = {}) {
    if (get().phase !== 'off') get().stop()
    const gen = ++callGen
    // Ended while connecting: what this start opened is closed and it goes no further.
    const stale = (): boolean => gen !== callGen
    const chat = db.get('chats', chatId) ?? ((await invoke('db:get', 'chats', chatId)) as Chat | null)
    if (stale()) return
    if (!chat) {
      set({ phase: 'error', chatId, error: 'This chat no longer exists.' })
      return
    }
    doc = chat
    set({ phase: 'connecting', chatId, error: undefined, heard: '', said: '', latency: undefined })
    llmChoice = opts.llm
    const engine = await harnessFor(chat)
    if (stale()) return
    harness = engine
    offLive = harness ? on('agents:live', onLive) : null
    debug('agent engine', harness ?? 'stitch')
    try {
      const session = await invoke('voice:chatStart', opts.voice)
      if (stale()) return
      set({ voice: session.voice })
      pushed = 0
      // The worklet reports progress per ~100 ms slice and when it runs dry: both move the caption on.
      const out = await openPlayer({ onHeard: progress, onIdle: progress }, audioOutput())
      if (stale()) {
        out.close()
        return
      }
      player = out
      await new Promise<void>((resolve, reject) => {
        const sock = new WebSocket(session.url)
        sock.binaryType = 'arraybuffer'
        ws = sock
        sock.onopen = () => {
          // Ended while it opened: it never asks the server to start listening.
          if (stale()) {
            sock.close()
            reject(new Error('ended'))
            return
          }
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
      if (stale()) return
      const input = await openMic(sendMic, audioInput())
      if (stale()) {
        input.close()
        return
      }
      mic = input
      if (get().muted) mic.setMuted(true)
      // Picking another microphone or speaker mid-call switches it without hanging up.
      const offIn = onAudioInput((id) => void switchMic(id))
      const offOut = onAudioOutput((id) => player?.setSink(id))
      offDevices = () => {
        offIn()
        offOut()
      }
    } catch (err) {
      // A start that was ended (or replaced by a newer call) must not tear that one down.
      if (stale()) return
      get().stop()
      set({ phase: 'error', chatId, error: errorText(err) })
    }
  },
  stop() {
    callGen++
    cutReply(true)
    offLive?.()
    offLive = null
    harness = null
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
    notes.length = lines.length = 0
    bgText.clear()
    levels.input = levels.output = 0
    set({ phase: 'off', chatId: undefined, heard: '', said: '' })
  },
  setMuted(m) {
    mic?.setMuted(m)
    set({ muted: m })
  },
  async setVoice(pick) {
    const next = await invoke('voice:chatVoice', pick)
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'voice', tts: next.tts }))
    if (get().phase !== 'off') set({ voice: next.voice })
  }
}))

if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__voiceChat = useVoiceChat
  // Tests without the voice engine: put a chat "on a call" (no audio) so announcements and voice turns can be driven.
  ;(window as unknown as Record<string, unknown>).__voiceChatAttach = async (chatId: ID): Promise<void> => {
    doc = db.get('chats', chatId) ?? ((await invoke('db:get', 'chats', chatId)) as Chat | null)
    harness = null
    lastVoiceAt = 0
    set({ phase: 'listening', chatId })
  }
  // …a turn as if the server heard it, and "the speaker played everything" (no audio in these tests).
  ;(window as unknown as Record<string, unknown>).__voiceChatTurn = (text: string): void => onTurn(text, false)
  ;(window as unknown as Record<string, unknown>).__voiceChatDrain = (): void => {
    if (!reply) return
    for (const seq of reply.texts.keys()) reply.audioDone.add(seq)
    progress()
  }
}
