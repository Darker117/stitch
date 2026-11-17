// Voice chat — the call: the voice server's socket, the microphone, the player, the chat's copy. Three conversation
// styles run on it (`settings.voiceChat.mode`):
//
// Natural turns (the default, `turns.ts`): the user's turn ends when they're done (Smart Turn after a pause, as patient
// as the "Wait for me" setting says), the chat's agent answers it in one reply — thinking first when the chat's effort
// says so — and the user can cut in at any time. One message per turn in the chat.
//
// Haru (`haru.ts`): Haru-4B, a full-duplex speech-to-speech model, listens and talks for itself — no turns, no agent;
// the call only writes the conversation into the chat.
//
// Micro-turns (experimental, below): the model speaks and listens at the same time (`@shared/duplex`). There are no
// turns. Every 0.6 s the voice server (`voice:chatStart` → realtime.py duplex mode) sends what the microphone heard in
// that moment, the chat's own text model reads it as one more message and writes the next few words to say, or
// <listen> — so it carries on through "mm-hm", stops when the user cuts in (it chose to listen: the rest of the reply
// is dropped, what was heard stays), waits through mid-thought pauses and can cut in itself. Its words are phrased
// for the voice as they come (`phraseCut`) and spoken by the voice server.
//
// Agent mode, always: when the user asks for something in the app the model writes <do>, and the chat's agent works
// on it in the background — Stitch's own loop (`runAgent` with `duplex`) or a harness (`agents:send`) — while the call
// goes on. What the agent does and says comes back to the voice as [app] lines it tells the user about at a good
// moment. The user steers it by talking: their new words reach a running loop at its next step (a harness turn is
// cancelled and sent again with them — same session). Everything is in the chat as ordinary messages
// (`ChatMessage.voice`).
//
//   useVoiceChat.getState().start(chatId)   // connect + listen
//   useVoiceChat.getState().stop()
//
// Levels for the orb come from `voiceLevels()` (read per frame; not store state).
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { AgentLiveEvent, HarnessId } from '@shared/agents'
import type { Chat, ChatMessage, CharacterVoice, ID, VoiceChatMode, VoiceChatPick, VoicePatience } from '@shared/types'
import type { LlmRequest } from '@shared/ipc'
import { LEARN_EASE, LEARN_MAX, LEARN_STEP, speakAfter, VOICE_PATIENCE, type VoiceChatEvent, type VoiceChatSession } from '@shared/voice-chat'
import { cutsIn, DO, DuplexHistory, duplexSystem, echoesUser, gateReply, isBackchannel, LISTEN, looksLikeRequest, phraseCut, readReply, smallModel, tagProbability, tagTokens, TICK, tickMessage, turnLooksDone, type DuplexReply } from '@shared/duplex'
import { errorText, invoke, on, streamLlm, type StreamHandle } from '@/lib/api'
import { setBusy } from '@/lib/idle'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { isOffline, useOffline } from '@/lib/offline'
import { useAppLocation } from '@/lib/agent/app-nav'
import { requestTokens } from '@/lib/agent/context'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { agentPromptTokens, canSee, runAgent } from '@/features/create/agent'
import { audioInput, audioOutput, onAudioInput, onAudioOutput } from '@/lib/audio-devices'
import { openMic, openPlayer, readAudioFrame, type MicHandle, type PlayerHandle } from './audio'
import { speakable } from './clauses'
import { turnBrain, type TurnBrain } from './turns'
import { haruBrain } from './haru'
import { HARU_HOLD } from '@shared/haru'
import { setCallingChat } from '@/lib/mind-presence'
import type { SilenceAct } from '@shared/mind/silence'

export type VoicePhase = 'off' | 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'error'

interface State {
  phase: VoicePhase
  chatId?: ID
  muted: boolean
  /** What the user is saying right now (live caption). */
  heard: string
  /** What the assistant has said so far in what it's saying now. */
  said: string
  voice?: VoiceChatSession['voice']
  /** Fatal (phase 'error') or about the last moment (the conversation goes on). */
  error?: string
  /** The user's last words → the first sound of the answer (ms). */
  latency?: number
  /** The agent is working on something the user asked for (what, in a few words). */
  working?: string
  /** How long the model takes to answer a moment (ms, the median of the last few): above ~1.5 s duplex feels slow. */
  tickMs?: number
  /** The model has been thinking since (Date.now()) — nothing said yet. */
  thinkingSince?: number
  /** The user's last finished turn (shown above the reply). */
  lastTurn?: string
  /** The call's conversation style. */
  mode: VoiceChatMode
  /** They're holding the floor (Space or the orb held down): it won't take the turn until they let go. */
  holding: boolean
  start: (chatId: ID, opts?: { voice?: CharacterVoice; llm?: LlmChoice }) => Promise<void>
  stop: () => void
  setMuted: (m: boolean) => void
  /** Stop what it's saying or thinking of now (a tap on the orb, Space) — the call goes on, listening. */
  interrupt: () => void
  /**
   * Hold the floor (natural turns): it stops talking, and no pause of theirs ends their turn until `hold(false)` —
   * then it answers at once.
   */
  hold: (on: boolean) => void
  /**
   * Install a local voice engine from the call (the picker's rows for engines that aren't on this PC, the "Get Kokoro"
   * offer) and speak with it: the call ends while the voice engine installs and the window starts it again after.
   */
  addVoice: (engine: 'kokoro' | 'pocket' | 'qwen3') => Promise<void>
  /**
   * Speak with another voice (null = the default voice): remembered for voice chat, and a call in progress switches
   * from its next phrase on (the voice server loads it right away).
   */
  setVoice: (pick: VoiceChatPick | null) => Promise<void>
  /** ElevenLabs voices: the model they speak with (a call on one switches from its next phrase). */
  setElevenModel: (model: string) => Promise<void>
  /** How long it waits through pauses (remembered; a call in progress changes at once). */
  setPatience: (p: VoicePatience) => Promise<void>
  /** Natural turns or micro-turns (remembered; a call in progress starts over in the new style). */
  setMode: (m: VoiceChatMode) => Promise<void>
}

/** What the conversation styles get from the call (`turns.ts`). */
export interface CallContext {
  send: (msg: Record<string, unknown>) => void
  player: () => PlayerHandle | null
  /** The call's copy of the chat, and writing through it (`now` = to the store at once). */
  doc: () => Chat | null
  save: (fn: (c: Chat) => Chat, now?: boolean) => void
  set: (p: Partial<State>) => void
  get: () => State
  harness: () => HarnessId | null
  /** The call's generation: work of an ended call stops where it is. */
  gen: () => number
  llm: () => LlmChoice | undefined
  voice: () => VoiceChatSession['voice'] | undefined
  debug: (...args: unknown[]) => void
}

const debug = (...args: unknown[]): void => console.debug('[voice-chat]', ...args)

/** What a voice says when it's picked mid-call, so they hear it before they go on. */
const VOICE_HELLO = ['Okay — this is how I sound now.', 'Here’s this voice. How’s that?', 'Switched. This is me now.']
let helloAt = 0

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

// ─── the call ────────────────────────────────────────────────────────────────

let ws: WebSocket | null = null
/** The chat's agent runs on a harness: requests go through main (`agents:send`). */
let harness: HarnessId | null = null
let offLive: (() => void) | null = null
let offDevices: (() => void) | null = null
let llmChoice: LlmChoice | undefined
/** The server is listening (its models are loaded): microphone audio goes out only from then on. */
let listening = false
/** The microphone hears voice right now (the server's voice activity — only for the orb and ducking). */
let userTalking = false
/** Bumped by every start and stop: work of an ended call stops where it is. */
let callGen = 0
/** Natural turns: the brain of this call (null = micro-turns, the code below). */
let brain: TurnBrain | null = null

const voicePatience = (): VoicePatience => useSettings.getState().settings?.voiceChat?.patience ?? 'normal'
/** The server's turn-taking tuning for the patience; a Haru call also gets how hard Haru is held back (`HARU_HOLD`). */
const turnTuning = (p: VoicePatience, haru = voiceMode() === 'haru'): Record<string, number> => ({ ...VOICE_PATIENCE[p], ...(haru ? { haruTalk: HARU_HOLD[p].talking, haruBreath: HARU_HOLD[p].breath, haruPause: HARU_HOLD[p].pause, haruNudge: HARU_HOLD[p].nudge } : {}) })
// The phone's own voice chat (no PC) takes natural turns only: micro-turns need the PC's streaming recognizer.
const voiceMode = (): VoiceChatMode => (useOffline.getState().phoneVoice ? 'turns' : (useSettings.getState().settings?.voiceChat?.mode ?? 'turns'))
let pumpTimer: ReturnType<typeof setInterval> | null = null
/**
 * This conversation's copy of the chat. Every write goes out from it: the store's copy can briefly hold an older
 * version (main's echo of an earlier write lands after a newer optimistic one), and reading that back would drop
 * words.
 */
let doc: Chat | null = null

const set = (p: Partial<State>): void => useVoiceChat.setState(p)
const get = (): State => useVoiceChat.getState()

function send(msg: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

/**
 * The call's chat: the conversation is the call's own copy (messages and usage — it writes faster than the store
 * echoes back), every other field is the chat as it is now, so a model, "Ask before generating" or approval mode
 * changed mid-call counts and the call's next write never puts the old one back.
 */
function callDoc(): Chat | null {
  if (!doc) return null
  const now = db.get('chats', doc.id)
  if (!now) return doc
  // Messages something else added during the call (another device, a note) aren't lost under the call's copy.
  const mine = new Set(doc.messages.map((m) => m.id))
  const added = now.messages.filter((m) => !mine.has(m.id) && m.createdAt >= callStarted && !dropped.has(m.id))
  const messages = added.length ? [...doc.messages, ...added].sort((a, b) => a.createdAt - b.createdAt) : doc.messages
  return { ...now, messages, ...(doc.usage ? { usage: doc.usage } : {}) }
}

/** When the call started (messages added elsewhere since are kept), and transcript lines the call removed itself. */
let callStarted = 0
const dropped = new Set<ID>()

let putTimer: ReturnType<typeof setTimeout> | null = null
/** The call's copy has changes the store hasn't had yet. */
let unsaved = false

/**
 * Hand the call's copy to the store — only when it changed since: a copy nothing wrote through (a harness chat's,
 * whose lines go to main as they happen) is the chat as it was when the call began, and putting it back when the call
 * ended erased every turn of the call and every reply the agent wrote.
 */
function flushPut(): void {
  if (putTimer) clearTimeout(putTimer)
  putTimer = null
  if (!doc || !unsaved) return
  unsaved = false
  void db.put('chats', doc)
}

/** Change the call's chat now; the store hears of it at most every 0.5 s (words arrive every tick) unless `now`. */
function saveChat(fn: (c: Chat) => Chat, now = false): void {
  const base = callDoc()
  if (!base) return
  doc = { ...fn(base), updatedAt: Date.now() }
  unsaved = true
  if (now) flushPut()
  else if (!putTimer) putTimer = setTimeout(flushPut, 500)
}

/**
 * Harness chats: main writes the agent's messages into the chat while it works, so the call never puts the whole chat
 * from a copy (that could undo main's latest). Its own lines — the user's words, what the voice said — go to main as
 * they happen (`chats:messages`, applied to main's copy), so they're in the chat at once, whatever the agent is doing.
 * (They used to wait for the agent's turn to end, and were lost when the call ended first.)
 */
let harnessTurn: string | null = null
/** The call's own lines in a harness chat as it last wrote them (the store's copy may not have them back yet). */
const lines = new Map<ID, ChatMessage>()
const linesGone = new Set<ID>()

function writeTranscript(fn: (c: Chat) => Chat, now = false): void {
  if (!harness) return saveChat(fn, now)
  const id = get().chatId
  const cur = id ? db.get('chats', id) : undefined
  if (!id || !cur) return
  // The chat as the store has it, with the call's own lines as the call last wrote them.
  const seen = new Set(cur.messages.map((m) => m.id))
  const base: Chat = { ...cur, messages: [...cur.messages.filter((m) => !linesGone.has(m.id)).map((m) => lines.get(m.id) ?? m), ...[...lines.values()].filter((m) => !seen.has(m.id))] }
  const next = fn(base)
  const after = new Map(next.messages.map((m) => [m.id, m]))
  const upsert: ChatMessage[] = []
  const remove: ID[] = []
  for (const m of next.messages) {
    if (!transcript.has(m.id) || lines.get(m.id) === m) continue
    lines.set(m.id, m)
    upsert.push(m)
  }
  for (const m of base.messages) {
    if (!transcript.has(m.id) || after.has(m.id)) continue
    lines.delete(m.id)
    linesGone.add(m.id)
    remove.push(m.id)
  }
  if (upsert.length || remove.length) void invoke('chats:messages', id, { upsert, remove, ...(next.title !== base.title ? { title: next.title } : {}) }).catch(() => {})
}

/** Write to the chat a call is on through the call's own copy (else the next write of the call would drop it). */
export function voicePatch(chatId: ID, fn: (c: Chat) => Chat): boolean {
  if (!doc || get().chatId !== chatId || get().phase === 'off') return false
  if (harness) return false // main owns a harness chat's writes during its turns
  saveChat(fn, true)
  return true
}

/**
 * Something finished while the call goes on (subagents' results, a workflow run): the note goes into the chat for the
 * agent, and the voice tells the user about it at a good moment. Returns false when no call is on that chat (the caller
 * writes it into the chat instead).
 */
/**
 * A moment of quiet its mind chose to act on, in a call on this chat: natural turns say it at the next pause (the
 * agent decides what, if anything); a micro-turn call lives its quiet tick by tick already. Null = no call here.
 */
export function voiceUrge(chatId: ID, note: string): Promise<SilenceAct> | null {
  const ph = get().phase
  if (get().chatId !== chatId || ph === 'off' || ph === 'error') return null
  if (ph === 'connecting' || !brain || harness) return Promise.resolve('waited')
  return brain.urge(note)
}

export function voiceAnnounce(chatId: ID, note: string): boolean {
  const ph = get().phase
  if (!doc || get().chatId !== chatId || ph === 'off' || ph === 'error' || ph === 'connecting') return false
  if (brain) return brain.announce(note)
  if (harness) {
    appLines.push('The work running in the background finished — the results are in the chat.')
    return false
  }
  saveChat((c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'user', content: note, createdAt: Date.now(), note: true, voice: {} }] }), true)
  appLines.push(`Finished in the background: ${short(note, 360)}`)
  return true
}

const short = (s: string, n: number): string => {
  const t = speakable(s).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// ─── the micro-turn brain ────────────────────────────────────────────────────

let hist = new DuplexHistory()
/** This call's system prompt — fixed for the call so the model's prompt cache holds (the fold adds to it). */
let system = ''
let busy: StreamHandle | null = null
/** Ticks that came in while the model was still answering one: they go together in the next. */
let waiting = { heard: '', ticks: 0 }
/** [app] lines for the next tick (what the agent did, notes). */
const appLines: string[] = []
/**
 * Stitch's mind (docs/MIND.md) on this call: its felt sense goes to the model as [inner] lines — at the start of the
 * call and after each of their utterances — and what it says goes back to the mind.
 */
let innerLines: string[] = []
let mindCall = false
/** The felt sense as [inner] lines (its header is the system prompt's job). */
const feltLines = (felt: string): string[] =>
  felt
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[Your inner sense'))
/** Ticks in a row with nothing going on (the model is asked again only for a few of them). */
let idle = 0
/** When the user last said words, and whether the model has spoken since. */
let lastWordsAt = 0
let spokeSince = true
let failures = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null
/**
 * Their words since the last hand-off. A slow moment can come back after more words arrived: a <do> takes only what
 * the model had read when it wrote it (`seen`), the rest waits for the next.
 */
let reqWords = ''
const tickTimes: number[] = []
/** The voice server sends ticks (an older one only sends turns: the call ticks itself then). */
let serverTicks = false
let lastTickAt = 0
/**
 * The context the call's model is loaded with: room for the agent's turns too, asked for on the first moment only — so
 * the agent starting mid-call never makes a local server reload the model (seconds of silence), and later moments
 * just use what's loaded.
 */
let loadContext: { contextLength: number; contextAuto?: boolean } | null = null
let loaded = false

/** The chat's model now (picked mid-call counts), else the one the call started with. */
function callLlm(): LlmChoice | undefined {
  return callDoc()?.llm ?? llmChoice ?? defaultLlm()
}

/** Servers that report the first token's probabilities (the speak-or-listen rule). */
const PROBS = new Set(['llamacpp', 'lmstudio', 'openai', 'openai-compatible', 'openrouter', 'abliteration'])

/**
 * Whose turn it is (`gateReply`): Smart Turn's verdict on their last pause (`tick.done`, from the voice server), the
 * words they said since it last spoke, and what it heard lately (an echo of those isn't an answer).
 */
let turnP: number | undefined
let theirs = ''
let recentHeard = ''

/** Their turn is over: Smart Turn says so (or they've been quiet the patience's longest pause), else their words' shape. */
function turnDone(heard: string): boolean {
  if (heard || userTalking) return false
  const pat = VOICE_PATIENCE[voicePatience()]
  const quiet = performance.now() - voiceAt
  if (!voiceAt) return false
  if (turnP !== undefined) return quiet >= pat.maxPauseMs || (turnP >= pat.threshold && quiet >= 250)
  return turnLooksDone(theirs, quiet, { short: pat.pauseMs, long: pat.maxPauseMs })
}

function onTick(ev: { text: string; voice?: boolean; final?: boolean; done?: number }): void {
  lastTickAt = performance.now()
  const heard = ev.text.trim()
  // Smart Turn's verdict comes with the tick that closes their stretch; new words make it stale.
  if (heard || ev.voice) turnP = undefined
  if (ev.final && typeof ev.done === 'number') turnP = ev.done
  if (heard) {
    theirs = `${theirs} ${heard}`.trim().slice(-600)
    recentHeard = `${recentHeard} ${heard}`.trim().split(/\s+/).slice(-24).join(' ')
    lastWordsAt = performance.now()
    spokeSince = false
    userWords(heard)
    reqWords = `${reqWords} ${heard}`.trim().slice(-600)
  }
  waiting = { heard: [waiting.heard, heard].filter(Boolean).join(' '), ticks: waiting.ticks + 1 }
  // They finished a thought: the mind hears it, and how it feels now reaches the next moment.
  if (ev.final && mindCall && userMsg?.text) {
    const gen = callGen
    void invoke('mind:felt', { chatId: get().chatId ?? undefined, channel: 'voice', text: userMsg.text, heard: true })
      .then((m) => {
        if (m && gen === callGen) innerLines = feltLines(m.felt)
      })
      .catch(() => {})
  }
  if (!busy && !retryTimer) void nextTick()
}

async function nextTick(): Promise<void> {
  if (!waiting.ticks) return
  const gen = callGen
  const heard = waiting.heard
  waiting = { heard: '', ticks: 0 }
  const app = appLines.splice(0)
  // Nothing going on (no words, nothing to tell, nothing being said): the model has had its say after a few such
  // moments — it isn't asked again until something happens (its history doesn't fill with silence).
  const quiet = !heard && !app.length && !userTalking && (!utter || utter.written)
  if (quiet) {
    idle++
    // It spoke and they haven't answered: nothing to add until they do (a plain model fills silences otherwise).
    // They spoke last: long enough for their longest pause to pass (an answer is due then). At the start: a hello.
    const limit = spokeSince ? 0 : lastWordsAt ? Math.ceil((VOICE_PATIENCE[voicePatience()].maxPauseMs + 1200) / (TICK * 1000)) : 2
    if (idle > limit) return
  } else idle = 0
  const llm = callLlm()
  if (!llm) {
    set({ phase: 'error', error: 'No text model is set up — add one in Connectors.' })
    return
  }
  const user = tickMessage(heard, app, innerLines.splice(0))
  const seen = reqWords.length
  const sys = system + hist.earlierText()
  const messages = hist.messages(user)
  const conn = db.get('connectors', llm.connectorId)
  const kind = conn && 'kind' in conn ? String(conn.kind) : ''
  const req: LlmRequest = {
    connectorId: llm.connectorId,
    model: llm.model,
    system: sys,
    messages,
    temperature: 0,
    effort: 'off',
    maxTokens: 32,
    ...(!loaded && loadContext ? loadContext : {}),
    ...(PROBS.has(kind) ? { firstProbs: 8 } : {})
  }
  const started = performance.now()
  let reply: DuplexReply
  try {
    busy = streamLlm(req)
    const res = await busy.done
    loaded = true
    reply = readReply(res.text)
    const p = tagProbability(res.firstTokens, res.text)
    // Whose turn it is decides, not the model (`gateReply`): mid-thought, only "mm-hm" goes through; an echo of their
    // words is never said; their turn over and it still listens → asked again with <listen> taken off the table.
    const speakingNow = !!utter && !utter.canceled && !finished(utter)
    const gate = gateReply(reply, { turnDone: turnDone(heard), speaking: speakingNow, recent: recentHeard, theirs, answered: spokeSince })
    if (gate === 'force') {
      const ban = tagTokens(res.firstTokens)
      busy = streamLlm({ ...req, firstProbs: undefined, banTokens: ban.length ? ban : ['<'] })
      const again = readReply((await busy.done).text)
      reply = again.kind === 'say' && (again.text || again.act) && !(again.text && echoesUser(again.text, recentHeard)) ? again : { kind: 'listen' }
    } else if (gate === 'drop') reply = { kind: 'listen' }
    failures = 0
    debug('tick', Math.round(performance.now() - started), 'ms', JSON.stringify(user), '→', reply.kind === 'listen' ? LISTEN : `${reply.act ? `${DO} ` : ''}${reply.text}`, gate === 'say' || gate === 'listen' ? '' : `(${gate})`, p === undefined ? '' : `P(<) ${p.toFixed(2)}`)
  } catch (err) {
    busy = null
    if (gen !== callGen) return
    // Try the same moment again shortly (its words and lines stay for the model).
    waiting = { heard: [heard, waiting.heard].filter(Boolean).join(' '), ticks: waiting.ticks + 1 }
    appLines.unshift(...app)
    failures++
    if (failures === 1 || failures % 10 === 0) set({ error: errorText(err) })
    retryTimer = setTimeout(() => {
      retryTimer = null
      void nextTick()
    }, Math.min(4000, 400 * failures))
    return
  }
  busy = null
  if (gen !== callGen) return
  tickTimes.push(performance.now() - started)
  if (tickTimes.length > 9) tickTimes.shift()
  const sorted = [...tickTimes].sort((a, b) => a - b)
  set({ tickMs: Math.round(sorted[Math.floor(sorted.length / 2)]) })
  hist.push(user, reply.kind === 'listen' ? LISTEN : [reply.act ? DO : '', reply.text].filter(Boolean).join(' '))
  act(reply, heard, seen)
  if (waiting.ticks) void nextTick()
}

function act(reply: DuplexReply, heard: string, seen: number): void {
  // They talked on while its answer waited for their pause: that answer goes unheard (this moment's reply is new).
  if (cutsIn(heard)) dropWaiting(hist.count - 1)
  const cut = cutsIn(heard) && !!utter && !utter.canceled && !finished(utter)
  // It had only just begun to speak when they carried on: it started too early — wait longer from now on.
  if (cut && utter?.firstSound && performance.now() - utter.firstSound < 2500) {
    microLearned = Math.min(LEARN_MAX, microLearned + LEARN_STEP)
    debug('spoke too early — waiting', microLearned, 'ms longer from now on')
  }
  if (reply.kind === 'listen') {
    // It chose to listen while they cut in: what it was saying stops here (what was heard stays).
    if (cut) {
      cutReply(true)
      set({ phase: 'hearing' })
    } else if (utter && !utter.written) endUtter(utter)
    return
  }
  // They cut in and it answers them: the rest of what it was saying (not heard yet) goes — its new words are the
  // answer to what they just said.
  if (cut) cutReply(true)
  if (reply.act) handOff(seen)
  if (reply.text) speak(reply.text)
  spokeSince = true
  theirs = ''
}

// ─── speaking ────────────────────────────────────────────────────────────────

interface Utter {
  /** The voice server's reply id (say / cancel / audio). */
  id: string
  /** Its message in the chat (the latest — `segs` has one per message when they spoke in between). */
  msgId: ID
  /** Where each of its messages starts in `text`: it carries on after they said something → a new message after theirs. */
  segs: { msgId: ID; start: number }[]
  /** Every word the model wrote in it so far. */
  text: string
  /** It began answering their words (performance.now() of the last words before it): the latency counts from there. */
  answers?: number
  /** How much of `text` went to the voice. */
  sent: number
  seq: number
  texts: Map<number, string>
  /** Where each phrase's audio sits in the player (absolute sample positions at the player's rate). */
  queued: Map<number, { start: number; end: number }>
  audioDone: Set<number>
  /** The model is done with it (it listened). */
  written: boolean
  canceled: boolean
  firstSound?: number
  /**
   * Its voice waits for the user's pause (the "Wait for me" setting) — ms of quiet after their last sound — and the
   * moment (`hist.count`) whose reply began it: when they talk on before it's heard, those words are taken back.
   */
  wait?: number
  histAt?: number
  /** It's in the chat (from its first phrase sent to the voice). */
  shown?: boolean
}

/** When the user's microphone last heard them (micro-turns: a new utterance waits for their pause after it). */
let voiceAt = 0
/** What this call learned of their pace: added to every wait (they carried on right after it began to speak). */
let microLearned = 0

/** The utterance is waiting for the user's pause. */
function holding(u: Utter): boolean {
  if (!u.wait || u.firstSound || u.seq) return false
  if (userTalking || performance.now() - voiceAt < u.wait) return true
  u.wait = 0
  return false
}

/**
 * They talked on before a waiting utterance was heard: it goes, and the model's history says it listened (moments
 * `histAt`…`to`; a moment just answered with new words keeps them).
 */
function dropWaiting(to?: number): boolean {
  const u = utter
  if (!u || u.canceled || !u.wait || u.firstSound || u.seq) return false
  u.canceled = true
  utter = null
  setUtterText(u, '')
  if (u.histAt !== undefined) hist.retract(u.histAt, to)
  spokeSince = false
  debug('dropped a reply that waited for their pause:', JSON.stringify(u.text))
  set({ phase: userTalking ? 'hearing' : 'listening', said: '' })
  return true
}

let utter: Utter | null = null
let pendingAudio: { seq: number; rate: number } | null = null
/** Samples pushed to the player since it opened (its own `written` count). */
let pushed = 0
/** The call's transcript messages (the agent's own messages are the rest). */
const transcript = new Set<ID>()

const played = (): number => player?.played().samples ?? 0
const queuedSec = (): number => (player ? Math.max(0, pushed - played()) / player.played().rate : 0)

function clauseHeard(u: Utter, seq: number): boolean {
  if (!u.audioDone.has(seq)) return false
  const q = u.queued.get(seq)
  return !q || played() >= q.end
}

function finished(u: Utter): boolean {
  return u.written && u.sent >= u.text.length && [...u.texts.keys()].every((seq) => clauseHeard(u, seq))
}

/** What of it was actually heard (whole phrases + the heard part of the one playing). */
function heardText(u: Utter): string {
  const now = played()
  let out = ''
  for (const [seq, text] of [...u.texts.entries()].sort((a, b) => a[0] - b[0])) {
    if (clauseHeard(u, seq)) {
      out = `${out} ${text}`.trim()
      continue
    }
    const q = u.queued.get(seq)
    if (q && now > q.start) {
      const frac = Math.min(1, (now - q.start) / Math.max(1, q.end - q.start))
      const w = text.split(/\s+/)
      out = `${out} ${w.slice(0, Math.max(1, Math.round(w.length * frac))).join(' ')}`.trim()
    }
    break
  }
  return out
}

/**
 * A new utterance. It joins the chat (and their words so far become a message of their own) once its first phrase goes
 * to the voice — one that waits for their pause and is dropped never shows, and their words stay one message.
 */
function startUtter(): Utter {
  const msgId = nanoid(10)
  const u: Utter = { id: nanoid(8), msgId, segs: [{ msgId, start: 0 }], text: '', sent: 0, seq: 0, texts: new Map(), queued: new Map(), audioDone: new Set(), written: false, canceled: false }
  utter = u
  return u
}

/** The utterance is about to be heard: their message ends here and its own goes in after it. */
function showUtter(u: Utter): void {
  if (u.shown) return
  u.shown = true
  closeUserMessage()
  addSegMessage(u.msgId)
  setUtterText(u, u.text)
}

function addSegMessage(msgId: ID): void {
  transcript.add(msgId)
  writeTranscript((c) => ({ ...c, messages: [...c.messages, { id: msgId, role: 'assistant', content: '', createdAt: Date.now(), voice: {} }] }))
}

/** Write what it said into its messages (`content` = the whole text, or what was heard of it). */
function setUtterText(u: Utter, content: string, interrupted = false): void {
  if (!u.shown) return // not in the chat yet (it waits for their pause, or never got heard)
  const parts = u.segs.map((s, i) => ({ id: s.msgId, text: content.slice(s.start, u.segs[i + 1]?.start ?? content.length).trim() }))
  for (const p of parts) if (!p.text) dropped.add(p.id)
  const last = parts[parts.length - 1]?.id
  writeTranscript((c) => ({
    ...c,
    messages: c.messages
      .map((m) => {
        const p = parts.find((x) => x.id === m.id)
        return p && p.text ? { ...m, content: interrupted && m.id === last ? `${p.text} —` : p.text, voice: interrupted && m.id === last ? { interrupted: true } : {} } : m
      })
      .filter((m) => !parts.some((p) => p.id === m.id && !p.text))
  }))
}

function speak(text: string): void {
  let u = utter
  if (!u || u.canceled || finished(u)) {
    const asked = userMsg?.text ?? ''
    u = startUtter()
    if (!spokeSince && lastWordsAt) u.answers = lastWordsAt
    // Answering them: its voice waits for their pause ("Wait for me"), longer after a statement than a question — so
    // it never talks into a pause they're about to fill. "Mm-hm" under their words goes at once.
    if (u.answers && !isBackchannel(text)) {
      u.wait = speakAfter(voicePatience(), asked, { learned: microLearned })
      u.histAt = hist.count - 1
    }
  } else {
    // It carries on while it's still being heard: the same reply (after a pause of its own)…
    if (u.written) u.written = false
    // …but when they said something in between, what it says now is a new message after theirs.
    if (userMsg && u.shown) {
      closeUserMessage()
      const msgId = nanoid(10)
      u.segs.push({ msgId, start: u.text.length + 1 })
      u.msgId = msgId
      addSegMessage(msgId)
    }
  }
  u.text = u.text ? `${u.text} ${text}` : text.charAt(0).toUpperCase() + text.slice(1)
  setUtterText(u, u.text)
  pump(u)
  if (!u.firstSound) set({ phase: 'thinking' })
}

function endUtter(u: Utter): void {
  u.written = true
  pump(u)
  progress()
  if (mindCall && u.text.trim()) void invoke('mind:said', { chatId: get().chatId ?? undefined, channel: 'voice', text: u.text }).catch(() => {})
}

/** Hand the voice what's ready: phrases, not three-word scraps (`phraseCut`). */
function pump(u: Utter | null = utter): void {
  if (!u || u.canceled || holding(u)) return
  for (let guard = 0; guard < 8; guard++) {
    const rest = u.text.slice(u.sent)
    const cut = phraseCut(rest, { first: u.seq === 0, queuedSec: queuedSec(), done: u.written })
    if (cut <= 0) return
    u.sent += cut
    const piece = speakable(rest.slice(0, cut))
    if (!piece) continue
    showUtter(u)
    const seq = u.seq++
    u.texts.set(seq, piece)
    send({ type: 'say', id: u.id, seq, text: piece })
    debug('say', u.id, seq, piece)
  }
}

/** Playback moved on: the caption, and the reply closes once it's all been heard. */
function progress(): void {
  const u = utter
  if (!u || u.canceled) return
  const said = heardText(u)
  if (said !== get().said) set({ said })
  if (finished(u)) {
    utter = null
    setUtterText(u, u.text)
    // Heard in full without them talking over its start: it waited long enough — a little of what it learned goes back.
    if (u.wait !== undefined) microLearned = Math.max(0, microLearned - LEARN_EASE)
    send({ type: 'playback', playing: false })
    set({ phase: userTalking ? 'hearing' : 'listening', said: '' })
  }
}

/** Stop what it's saying now: cut the sound, keep what was heard in the chat. */
function cutReply(keepText: boolean): void {
  const u = utter
  if (!u || u.canceled) return
  u.canceled = true
  send({ type: 'cancel', id: u.id })
  const heard = keepText ? heardText(u) : ''
  debug('cut', u.id, heard ? `kept “${heard}”` : 'dropped')
  player?.stop()
  send({ type: 'playback', playing: false })
  utter = null
  setUtterText(u, heard, true)
  set({ said: '' })
}

// ─── the user's words in the chat ────────────────────────────────────────────

let userMsg: { id: ID; text: string } | null = null
/** User messages since the last hand-off (their words that become the next request). */
let since: ID[] = []

function userWords(words: string): void {
  // "mm-hm" under the reply is listening, not a message.
  if (utter && !utter.canceled && !finished(utter) && isBackchannel(words)) return
  set({ heard: userMsg ? `${userMsg.text} ${words}` : words })
  if (!userMsg) {
    const msg: ChatMessage = { id: nanoid(10), role: 'user', content: words, createdAt: Date.now(), voice: {} }
    userMsg = { id: msg.id, text: words }
    transcript.add(msg.id)
    // A request is what they said lately (the last few things), not everything since the last one.
    since = [...since.slice(-3), msg.id]
    writeTranscript((c) => ({ ...c, messages: [...c.messages, msg], title: c.messages.length ? c.title : words.slice(0, 60) }))
    return
  }
  userMsg.text = `${userMsg.text} ${words}`
  const { id, text } = userMsg
  writeTranscript((c) => ({ ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, content: text } : m)), title: c.messages[0]?.id === id ? text.slice(0, 60) : c.title }))
}

function closeUserMessage(): void {
  userMsg = null
  set({ heard: '' })
}

// ─── typed in the chat during the call, and pictures ─────────────────────────

/**
 * The user typed (or attached files) in the chat while a call is on it: it goes through the call — the voice hears
 * what they typed, sees the pictures (described once by the call's model, when it can see) and the agent takes it as
 * a request (it reads the pictures themselves). False when no call is on that chat.
 */
export function voiceTyped(chatId: ID, text: string, attachments: ID[]): boolean {
  const ph = get().phase
  if (!doc || get().chatId !== chatId || ph === 'off' || ph === 'error' || ph === 'connecting') return false
  if (brain) {
    brain.typed(text, attachments)
    return true
  }
  const words = text.trim()
  const msg: ChatMessage = { id: nanoid(10), role: 'user', content: words, createdAt: Date.now(), ...(attachments.length ? { attachments } : {}), voice: { request: !!words } }
  closeUserMessage()
  if (harness) {
    if (words || attachments.length) void handHarness(words || 'Look at what I attached.', attachments)
  } else {
    transcript.add(msg.id)
    saveChat((c) => ({ ...c, messages: [...c.messages, msg], title: c.messages.length ? c.title : (words || 'Voice chat').slice(0, 60) }), true)
  }
  if (words) appLines.push(`They typed: "${short(words, 400)}"`)
  const pictures = attachments.map((id) => db.get('assets', id)).filter((a): a is NonNullable<typeof a> => !!a && a.kind === 'image')
  if (pictures.length) void describePictures(pictures.map((a) => a.path))
  else if (attachments.length) appLines.push(`They attached ${attachments.length === 1 ? 'a file' : `${attachments.length} files`}.`)
  // Typed words are a request; a picture alone is something to talk about.
  if (words && !harness) {
    if (agentRun) steerAt = Date.now()
    else startAgent()
  }
  return true
}

/** When they last shared a picture: a <do> about it goes to the agent (it sees the picture itself). */
let pictureAt = 0

/** The voice can't read pictures every moment: the call's model looks once and tells it what's there. */
async function describePictures(paths: string[]): Promise<void> {
  pictureAt = performance.now()
  const gen = callGen
  const llm = callLlm()
  const one = paths.length === 1
  if (!llm || !canSee(llm)) {
    appLines.push(`They shared ${one ? 'a picture' : `${paths.length} pictures`} — this model can't see pictures, but the app's assistant can work with ${one ? 'it' : 'them'}.`)
    return
  }
  try {
    const r = await invoke('llm:complete', {
      connectorId: llm.connectorId,
      model: llm.model,
      system: 'You describe pictures for a voice assistant on a live call that cannot see them. Plain sentences, no lists or preamble: what it shows, the people and things in it and where they are, the colours and style — then every piece of readable text in it word for word (buttons, labels, signs, titles), with where it is.',
      messages: [{ role: 'user', content: one ? 'What is in this picture?' : `What is in these ${paths.length} pictures? One or two sentences each.`, images: paths }],
      maxTokens: 420,
      temperature: 0.2,
      effort: 'off'
    })
    if (gen !== callGen) return
    const said = short(r.text, 600)
    appLines.push(said ? `They shared ${one ? 'a picture' : `${paths.length} pictures`}: ${said}` : 'They shared a picture.')
  } catch (err) {
    if (gen === callGen) appLines.push(`They shared a picture (looking at it failed: ${short(errorText(err), 120)}).`)
  }
}

// ─── agent mode ──────────────────────────────────────────────────────────────

let agentRun: { abort: () => void; startedAt: number } | null = null
/** They added to the task while it ran (when): cleared once a step of the run starts after it — else the run ended before reading it, and another starts. */
let steerAt = 0

const label = (name: string): string => name.replace(/^mcp__stitch__/, '').replace(/_/g, ' ')

/** The model wrote <do>: what the user asked since the last hand-off (as far as it had heard it) goes to the agent. */
function handOff(seen: number = reqWords.length): void {
  const ids = since
  since = []
  const words = reqWords.slice(0, seen).trim()
  reqWords = reqWords.slice(seen).trim()
  closeUserMessage()
  if (!words) return
  debug('hand-off', JSON.stringify(words), agentRun || harnessTurn ? '(steering)' : '')
  // "Stop that" / "never mind" with a task running: it stops.
  if (/^(stop|cancel|never ?mind|forget (it|that)|don'?t (do|bother))\b/i.test(words) && (agentRun || harnessTurn)) {
    stopAgent()
    appLines.push('Stopped the task, as they asked.')
    return
  }
  // A question or a thought isn't work for the app: the voice answers it itself (a running task still hears it).
  const aboutPicture = !!pictureAt && performance.now() - pictureAt < 10 * 60_000
  if (!looksLikeRequest(words) && !aboutPicture && !agentRun && !harnessTurn) {
    debug('not an app request — the voice answers it')
    return
  }
  writeTranscript((c) => ({ ...c, messages: c.messages.map((m) => (ids.includes(m.id) ? { ...m, voice: { request: true } } : m)) }), true)
  if (harness) {
    // Their words are in the chat already: the agent gets the request they add up to, as the latest of them.
    void handHarness(words, [], ids[ids.length - 1])
    return
  }
  // A run going on reads their new words at its next step: that's how they steer it.
  if (agentRun) {
    steerAt = Date.now()
    return
  }
  startAgent()
}

function startAgent(): void {
  const chatId = get().chatId
  const llm = callLlm()
  if (!chatId || !llm) return
  const startedAt = Date.now()
  const told = new Map<string, string>()
  const gen = callGen
  set({ working: 'On it' })
  const run = runAgent(
    chatId,
    {
      // What the agent does reaches the voice as [app] lines.
      onUpdate: (c) => {
        for (const m of c.messages) {
          if (m.role !== 'assistant' || m.createdAt < startedAt || transcript.has(m.id)) continue
          // A step that started after they steered has read their words.
          if (steerAt && m.createdAt > steerAt) steerAt = 0
          for (const t of m.toolCalls ?? []) {
            const before = told.get(t.id)
            if (before === t.status) continue
            told.set(t.id, t.status)
            if (t.status === 'running' && before !== 'done') {
              appLines.push(`Working: ${label(t.name)}`)
              set({ working: label(t.name) })
            } else if (t.status === 'error') appLines.push(`${label(t.name)} failed: ${short(t.result ?? '', 160)}`)
          }
        }
      },
      approve: async () => true
    },
    { voice: true, duplex: true, llm, doc: { get: () => callDoc() ?? undefined, save: (fn) => saveChat(fn, true) } }
  )
  agentRun = { abort: run.abort, startedAt }
  const mine = agentRun
  run.done
    .then(() => {
      if (gen !== callGen) return
      // Its last words are what it has to say: done, or a question for them.
      const last = [...(callDoc()?.messages ?? [])].reverse().find((m) => m.role === 'assistant' && m.createdAt >= startedAt && !transcript.has(m.id) && m.content.trim())
      const said = last ? short(last.content, 420) : ''
      appLines.push(said ? (/\?\s*$/.test(said) ? `Asks: ${said}` : `Done: ${said}`) : 'Done.')
    })
    .catch((err: unknown) => {
      if (gen === callGen) appLines.push(`The task failed: ${short(errorText(err), 200)}`)
    })
    .finally(() => {
      if (agentRun !== mine) return
      agentRun = null
      set({ working: undefined })
      // They added to it after its last step began: it never read that — another run takes it.
      if (steerAt && gen === callGen) {
        steerAt = 0
        startAgent()
      }
    })
}

function stopAgent(): void {
  agentRun?.abort()
  agentRun = null
  const chatId = get().chatId
  if (harnessTurn && chatId) void invoke('agents:cancel', chatId, { messages: [] }).catch(() => {})
  set({ working: undefined })
}

/**
 * A harness chat: the request goes to main; a turn already running is stopped and sent again with the new words (same
 * session — that steers it). `messageId`: their words are already in the chat (spoken) — else main adds `words` as a
 * message of theirs (typed).
 */
async function handHarness(words: string, attachments: ID[] = [], messageId?: ID): Promise<void> {
  const chatId = get().chatId
  if (!chatId) return
  if (harnessTurn) {
    await invoke('agents:cancel', chatId, { messages: [] }).catch(() => {})
    harnessTurn = null
  }
  const loc = useAppLocation.getState()
  const page = await import('@/lib/agent/tools/app-util')
    .then((m) => m.describePage(loc.path, loc.search))
    .then((p) => `${p.page} (${loc.path || '/'})`)
    .catch(() => loc.path || '/')
  set({ working: 'On it' })
  try {
    const { turn } = await invoke('agents:send', {
      chatId,
      ...(messageId ? { messageId, prompt: words } : { messageId: nanoid(10), text: words }),
      ...(attachments.length ? { attachments } : {}),
      voice: true,
      context: `The user is on a live voice call while looking at ${page} in Stitch. A voice talks with them and passes on what they ask; your replies are told to them in short — keep them brief and plain. They may correct you mid-task: the latest words win.`
    })
    harnessTurn = turn
  } catch (err) {
    appLines.push(`The task couldn't start: ${short(errorText(err), 200)}`)
    set({ working: undefined })
  }
}

const harnessText = new Map<string, string>()

function onLive(ev: AgentLiveEvent): void {
  if (brain) return brain.onLive(ev)
  if (ev.chatId !== get().chatId) return
  // The harness agent working on its own (goal rounds, helpers, jobs): told when it settles.
  const mine = ev.turn === harnessTurn
  if (!mine && !ev.turn.startsWith('bg-')) return
  if (ev.type === 'text') harnessText.set(ev.turn, ev.text)
  else if (ev.type === 'permission') appLines.push('It needs their OK for something — the request is in the chat.')
  else if (ev.type === 'plan' && mine) {
    const doing = ev.entries.find((e) => e.status === 'in_progress')
    if (doing) set({ working: short(doing.content, 60) })
  } else if (ev.type === 'done' || ev.type === 'error') {
    const said = short(harnessText.get(ev.turn) ?? '', 420)
    harnessText.delete(ev.turn)
    if (ev.type === 'error') appLines.push(`The task failed: ${short(ev.message, 200)}`)
    else if (said) appLines.push(/\?\s*$/.test(said) ? `Asks: ${said}` : `Done: ${said}`)
    if (mine) {
      harnessTurn = null
      set({ working: undefined })
    }
  }
}

// ─── the voice server ────────────────────────────────────────────────────────

function onEvent(ev: VoiceChatEvent): void {
  if (brain && ev.type !== 'ready' && ev.type !== 'error') {
    brain.onEvent(ev)
    return
  }
  switch (ev.type) {
    case 'ready':
      debug('ready')
      listening = true
      // Haru: listening once its first frame comes (`haru_ready`).
      set({ phase: get().mode === 'haru' ? 'connecting' : 'listening', error: undefined })
      break
    case 'tick':
      serverTicks = true
      if (ev.voice) voiceAt = performance.now()
      onTick(ev)
      break
    case 'vad':
      userTalking = ev.speaking
      // (The server says they stopped once they've paused a third of a second.) An answer waiting for their pause
      // waits on while they make a sound; their words drop it (`act`) — a cough doesn't.
      voiceAt = performance.now() - (ev.speaking ? 0 : 320)
      // Talking over it: the reply eases down while they talk (it stops only if the model chooses to listen).
      player?.duck(ev.speaking && utter?.firstSound ? 0.35 : 1)
      if (ev.speaking && !utter?.firstSound) set({ phase: 'hearing' })
      else if (!ev.speaking && get().phase === 'hearing') set({ phase: utter ? (utter.firstSound ? 'speaking' : 'thinking') : 'listening' })
      break
    case 'partial':
      set({ heard: ev.text, ...(utter?.firstSound ? {} : { phase: 'hearing' as const }) })
      break
    case 'turn':
      // An older voice server (no duplex mode): its turns come in as one tick each.
      onTick({ text: ev.text, final: true })
      break
    case 'interrupt':
      break
    case 'audio_start':
      if (utter && ev.id === utter.id) pendingAudio = { seq: ev.seq, rate: ev.sampleRate }
      break
    case 'audio_end':
      if (utter && ev.id === utter.id) {
        utter.audioDone.add(ev.seq)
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
  if (brain) return brain.onAudio(data)
  const u = utter
  if (!u || u.canceled || !player || data.byteLength < 6) return
  // Slices of an utterance that was cut can still be on their way: they never play as part of the next one.
  const frame = readAudioFrame(data)
  if (!frame || (frame.id !== undefined && frame.id !== u.id)) return
  const { seq, pcm } = frame
  const rate = pendingAudio?.seq === seq ? pendingAudio.rate : 24000
  const outLen = Math.floor(pcm.length / (rate / player.played().rate))
  const q = u.queued.get(seq) ?? { start: Math.max(pushed, played()), end: Math.max(pushed, played()) }
  q.end += outLen
  u.queued.set(seq, q)
  pushed = q.end
  player.push(seq, pcm, rate)
  if (!u.firstSound) {
    u.firstSound = performance.now()
    const latency = u.answers ? Math.round(u.firstSound - u.answers) : undefined
    if (latency !== undefined) debug('first sound', latency, 'ms after their last words')
    set({ phase: 'speaking', ...(latency !== undefined && latency < 20000 ? { latency } : {}) })
    if (userTalking) player.duck(0.35)
    send({ type: 'playback', playing: true })
  }
}

function sendMic(pcm: ArrayBuffer): void {
  if (!listening || ws?.readyState !== WebSocket.OPEN) return
  // Haru steps one frame per frame of microphone: muted, it gets silence (it would stop talking otherwise).
  if (get().muted) {
    if (get().mode === 'haru') ws.send(new ArrayBuffer(pcm.byteLength))
    return
  }
  ws.send(pcm)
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

/** The harness the chat's agent runs on, when it's available (else Stitch's own loop does the work). */
async function harnessFor(chat: Chat): Promise<HarnessId | null> {
  if (isOffline()) return null
  const agentId = chat.agent?.agentId ?? 'stitch'
  const agent = db.get('agents', agentId) ?? ((await invoke('db:get', 'agents', agentId).catch(() => null)) as import('@shared/agents').AgentDef | null)
  const engine = agent?.engine ?? 'stitch'
  if (engine === 'stitch') return null
  const status = await invoke('agents:status').catch(() => null)
  return status?.harnesses.some((h) => h.id === engine && h.available) ? engine : null
}

/** The call's system prompt: the trained micro-turn prompt + how to behave + who it is, where the user is, the chat before. */
async function callSystem(chat: Chat): Promise<string> {
  const agent = db.get('agents', chat.agent?.agentId ?? 'stitch')
  const loc = useAppLocation.getState()
  const page = await import('@/lib/agent/tools/app-util')
    .then((m) => m.describePage(loc.path, loc.search))
    .then((p) => p.page)
    .catch(() => loc.path || '')
  const before = chat.messages
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim() && !m.note)
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${short(m.content, 280)}`)
    .join('\n')
  // Stitch itself, with its mind on: its core in the prompt, how it feels now as the first [inner] lines.
  const self = agent?.builtin === 'stitch' || !agent
  const mind = self ? await invoke('mind:felt', { chatId: chat.id, channel: 'voice' }).catch(() => null) : null
  mindCall = !!mind
  innerLines = mind ? feltLines(mind.felt) : []
  const llm = chat.llm ?? llmChoice ?? defaultLlm()
  return duplexSystem({
    small: !!llm && smallModel(llm.model),
    name: self ? 'Stitch' : agent.name,
    userName: useSettings.getState().settings?.userName || undefined,
    agent: true,
    persona: agent?.builtin === 'stitch' ? undefined : agent?.instructions,
    page: page || undefined,
    before,
    mind: mind?.core
  })
}

/** The context to load the call's model with (the agent's turns need the most). */
async function callContext(chat: Chat): Promise<{ contextLength: number; contextAuto?: boolean } | null> {
  const llm = chat.llm ?? llmChoice ?? defaultLlm()
  if (!llm) return null
  const need = await agentPromptTokens(chat, llm).catch(() => 0)
  const t = requestTokens(llm, Math.max(need, 4000), true)
  return t.contextLength ? { contextLength: t.contextLength, ...(t.contextAuto ? { contextAuto: true } : {}) } : null
}

const callCtx: CallContext = {
  send,
  player: () => player,
  doc: callDoc,
  save: saveChat,
  set,
  get,
  harness: () => harness,
  gen: () => callGen,
  llm: callLlm,
  voice: () => get().voice,
  debug
}

/** Playback moved on: the conversation style's caption and close-out (micro-turns: and the next phrase, before it runs dry). */
const onPlayback = (): void => {
  if (brain) return brain.progress()
  pump()
  progress()
}

function reset(): void {
  hist = new DuplexHistory()
  unsaved = false
  voiceAt = 0
  microLearned = 0
  system = ''
  busy?.abort()
  busy = null
  waiting = { heard: '', ticks: 0 }
  appLines.length = 0
  idle = 0
  lastWordsAt = 0
  spokeSince = true
  failures = 0
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
  loadContext = null
  loaded = false
  serverTicks = false
  lastTickAt = 0
  utter = null
  pendingAudio = null
  pushed = 0
  steerAt = 0
  reqWords = ''
  pictureAt = 0
  tickTimes.length = 0
  transcript.clear()
  dropped.clear()
  userMsg = null
  since = []
  lines.clear()
  linesGone.clear()
  harnessText.clear()
}

export const useVoiceChat = create<State>(() => ({
  phase: 'off',
  muted: false,
  heard: '',
  said: '',
  mode: 'turns',
  holding: false,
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
    reset()
    doc = chat
    callStarted = Date.now()
    const style = voiceMode()
    set({ phase: 'connecting', chatId, error: undefined, heard: '', said: '', latency: undefined, working: undefined, tickMs: undefined, thinkingSince: undefined, lastTurn: undefined, mode: style })
    llmChoice = opts.llm
    const engine = await harnessFor(chat)
    if (stale()) return
    harness = engine
    offLive = harness ? on('agents:live', onLive) : null
    debug('agent engine', harness ?? 'stitch', '· style', style)
    if (style === 'micro') {
      system = await callSystem(chat)
      loadContext = await callContext(chat)
    }
    if (stale()) return
    try {
      const session = style === 'haru' ? await invoke('voice:haruStart', { chatId }) : await invoke('voice:chatStart', opts.voice)
      if (stale()) return
      set({ voice: session.voice })
      pushed = 0
      // The worklet reports progress per ~100 ms slice and when it runs dry: both move the caption on.
      const out = await openPlayer({ onHeard: onPlayback, onIdle: onPlayback, onProgress: onPlayback }, audioOutput())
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
          if (stale()) {
            sock.close()
            reject(new Error('ended'))
            return
          }
          if (session.hello) sock.send(JSON.stringify(session.hello))
          // (frames 2: audio slices carry their reply's id — `readAudioFrame`.)
          if (style === 'micro') sock.send(JSON.stringify({ type: 'start', mode: 'duplex', tick: TICK, tts: session.tts, frames: 2 }))
          else if (style === 'haru') sock.send(JSON.stringify({ type: 'start', mode: 'haru', haru: session.haru, turn: turnTuning(voicePatience(), true), frames: 2 }))
          else sock.send(JSON.stringify({ type: 'start', tts: session.tts, turn: VOICE_PATIENCE[voicePatience()], frames: 2 }))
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
      debug('microphone open')
      if (get().muted) mic.setMuted(true)
      // Stitch's mind lives the quiet of this call (`lib/mind-presence`).
      setCallingChat(chatId)
      if (style === 'turns') brain = turnBrain(callCtx)
      else if (style === 'haru') brain = haruBrain(callCtx)
      // Micro-turns: phrases go out as the voice is about to run dry, and the caption follows playback.
      else
        pumpTimer = setInterval(() => {
          pump()
          progress()
          if (!serverTicks && listening && performance.now() - lastTickAt >= TICK * 1000) onTick({ text: '' })
        }, 120)
      // Picking another microphone or speaker mid-call switches it without hanging up.
      const offIn = onAudioInput((id) => void switchMic(id))
      const offOut = onAudioOutput((id) => player?.setSink(id))
      offDevices = () => {
        offIn()
        offOut()
      }
    } catch (err) {
      if (stale()) return
      get().stop()
      set({ phase: 'error', chatId, error: errorText(err) })
    }
  },
  stop() {
    callGen++
    brain?.close()
    brain = null
    cutReply(true)
    flushPut()
    if (pumpTimer) clearInterval(pumpTimer)
    pumpTimer = null
    offLive?.()
    offLive = null
    offDevices?.()
    offDevices = null
    mic?.close()
    mic = null
    player?.close()
    player = null
    const sock = ws
    ws = null
    sock?.close()
    // The agent's work carries on in the chat after the call (it isn't the call's to stop).
    agentRun = null
    harness = null
    harnessTurn = null
    listening = false
    userTalking = false
    reset()
    doc = null
    levels.input = levels.output = 0
    setCallingChat(null)
    set({ phase: 'off', chatId: undefined, heard: '', said: '', working: undefined, thinkingSince: undefined, lastTurn: undefined, holding: false })
  },
  setMuted(m) {
    mic?.setMuted(m)
    set({ muted: m })
  },
  interrupt() {
    const { phase, mode } = get()
    // Haru talks for itself: talking over it is what stops it.
    if (mode === 'haru' || (phase !== 'speaking' && phase !== 'thinking')) return
    debug('stopped by hand')
    if (brain) brain.cut(true)
    else {
      cutReply(true)
      // Micro-turns: the model is told, or its next moment would carry on where it was stopped.
      appLines.push('They stopped you mid-sentence. Listen.')
    }
    set({ phase: userTalking ? 'hearing' : 'listening', said: '', thinkingSince: undefined })
  },
  hold(on) {
    const { phase, mode, holding } = get()
    if (on === holding) return
    if (on && (mode !== 'turns' || phase === 'off' || phase === 'error' || phase === 'connecting')) return
    if (on) get().interrupt()
    set({ holding: on })
    send({ type: 'hold', on })
    debug(on ? 'holding the floor' : 'let go of the floor')
  },
  async addVoice(engine) {
    // The voice engine stops for the install: the call ends here (the window starts it again once it's in).
    if (get().phase !== 'off') get().stop()
    await invoke('voice:chatAddVoice', engine)
  },
  async setVoice(pick) {
    const next = await invoke('voice:chatVoice', pick)
    // Haru reads its voice from a clip at the start of a call: a new voice is a new call (same chat).
    if (get().mode === 'haru' && get().chatId && get().phase !== 'off') {
      const chatId = get().chatId!
      get().stop()
      await get().start(chatId, { llm: llmChoice })
      return
    }
    // The old voice's model is let go now; the new one loads when they next start talking (ready for the reply) —
    // or right away for the line it says so they hear what they picked (nothing playing, nobody talking).
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'voice', tts: next.tts, lazy: true }))
    if (get().phase !== 'off') set({ voice: next.voice })
    if (pick && get().phase === 'listening') brain?.say?.(VOICE_HELLO[helloAt++ % VOICE_HELLO.length])
  },
  async setElevenModel(model) {
    const next = await invoke('voice:chatElevenModel', model)
    if (!next) return
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'voice', tts: next.tts, lazy: true }))
    if (get().phase !== 'off') set({ voice: next.voice })
  },
  async setPatience(p) {
    await useSettings.getState().update({ voiceChat: { patience: p } })
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'turn', turn: turnTuning(p) }))
  },
  async setMode(m) {
    await useSettings.getState().update({ voiceChat: { mode: m } })
    const { chatId, phase } = get()
    // Haru not set up yet: the call stops and the window shows its setup (it starts once Haru is ready).
    if (m === 'haru' && chatId && phase !== 'off' && !(await invoke('voice:haruStatus').catch(() => null))?.ready) {
      get().stop()
      return
    }
    // The call starts over in the new style (same chat, same voice).
    if (chatId && phase !== 'off' && get().mode !== m) {
      get().stop()
      await get().start(chatId, { llm: llmChoice })
    }
  }
}))

if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') {
  const w = window as unknown as Record<string, unknown>
  w.__voiceChat = useVoiceChat
  // Tests without the voice engine: put a chat "on a call" (no audio) and drive it tick by tick.
  w.__voiceChatAttach = async (chatId: ID): Promise<void> => {
    const chat = db.get('chats', chatId) ?? ((await invoke('db:get', 'chats', chatId)) as Chat | null)
    reset()
    doc = chat
    callStarted = Date.now()
    harness = chat ? await harnessFor(chat) : null
    if (harness) offLive = on('agents:live', onLive)
    const style = voiceMode()
    brain?.close()
    brain = style === 'turns' ? turnBrain(callCtx) : style === 'haru' ? haruBrain(callCtx) : null
    if (style === 'micro') {
      system = chat ? await callSystem(chat) : ''
      loadContext = chat ? await callContext(chat) : null
    }
    set({ phase: 'listening', chatId, mode: style })
  }
  /** One tick as if the server heard `text` ('' = nothing). */
  w.__voiceChatTick = (text: string): void => onTick({ text })
  /** Any voice server event (an interruption, voice activity…). */
  w.__voiceChatEvent = (ev: VoiceChatEvent): void => onEvent(ev)
  /** Speak a sentence: one turn (natural turns), or three words a tick then a silent one (micro-turns). */
  w.__voiceChatTurn = (text: string, continues = false): void => {
    if (brain) return brain.onEvent({ type: 'turn', text, continues })
    const words = text.split(/\s+/).filter(Boolean)
    for (let i = 0; i < words.length; i += 3) onTick({ text: words.slice(i, i + 3).join(' ') })
    onTick({ text: '', final: true })
  }
  /** "The speaker played everything" (no audio in these tests). */
  w.__voiceChatDrain = (): void => {
    if (brain) return brain.drain()
    if (!utter) return
    for (const seq of utter.texts.keys()) utter.audioDone.add(seq)
    progress()
  }
  w.__voiceChatHistory = () => ({ system, earlier: hist.earlier, turns: hist.turns, appLines: [...appLines], working: get().working })
}

// A call keeps the window busy (and a phone's link to the PC open in the background).
useVoiceChat.subscribe((st, prev) => st.phase !== prev.phase && setBusy('call', st.phase !== 'off'))
