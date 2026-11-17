// Voice chat — natural turns, the default conversation style. The microphone is always open: the voice server
// (realtime.py turn mode) says when the user's turn is over — a pause long enough for Smart Turn v3 to judge it finished,
// tuned by the "Wait for me" setting (`VOICE_PATIENCE`) — and the chat's agent answers it in one reply: it can think
// first (the chat's effort; the voice says a short "let me think" when thinking runs long), use the app's tools, and
// its words are spoken clause by clause as they stream. The user can cut in at any time: the reply stops where they
// were heard and the chat keeps what was said up to there ("…—"). Picking up again right after a turn ended carries
// that turn on: the early reply is dropped and both parts are one message. The reply is thought of as soon as a turn
// ends, but its voice waits until they've been quiet a moment longer (`speakAfter`: shorter after a question, longer
// after a statement or a trailing "and…", longer still once a reply of this call started too early), so a fast model
// never talks into a pause they were about to fill. Every turn is a message of its own in the
// chat — the user's words, then the reply (one message per step when it uses tools).
//
// Run by `conversation.ts` (`turnBrain(ctx)`): it owns the call (socket, microphone, player, the chat's copy) and hands
// this brain the server's events and the reply audio.
import { nanoid } from 'nanoid'
import type { AgentLiveEvent } from '@shared/agents'
import type { ChatMessage, ID } from '@shared/types'
import { LEARN_EASE, LEARN_MAX, LEARN_STEP, speakAfter, VOICE_PATIENCE, type VoiceChatEvent } from '@shared/voice-chat'
import { stripTags } from '@shared/audio-tags'
import { toolTextStart } from '@shared/tool-text'
import { errorText, invoke } from '@/lib/api'
import { useAppLocation } from '@/lib/agent/app-nav'
import { runAgent } from '@/features/create/agent'
import { useSettings } from '@/stores/settings'
import { Clauses, speakable } from './clauses'
import { readAudioFrame } from './audio'
import type { CallContext } from './conversation'
import type { SilenceAct } from '@shared/mind/silence'
import { reaction, type ReactMind, type ReactState, type Reaction } from '@shared/voice-react'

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
  /** Which step's message each clause belongs to ('' = no message: a "let me think" filler, ready-made lines). */
  owner: Map<number, ID>
  /** Where each clause's audio sits in the player (absolute sample positions at the player's rate). */
  queued: Map<number, { start: number; end: number }>
  /** Clauses whose audio has all arrived (or that had none). */
  audioDone: Set<number>
  /** Words heard so far of the clause playing (never goes back). */
  heardWords: Map<number, number>
  llmDone: boolean
  firstSound?: number
  canceled: boolean
  /** Ready-made lines said at a pause (no agent run behind them: cutting them stops nothing else). */
  lines?: boolean
  /** When the reply began (its step messages are newer). */
  started: number
  /** When the model started thinking (performance.now()), and whether the "let me think" filler was said. */
  thinkingAt?: number
  filler?: boolean
}

export interface TurnBrain {
  onEvent(ev: VoiceChatEvent): void
  onAudio(data: ArrayBuffer): void
  /** Playback moved on (the player's callbacks). */
  progress(): void
  /** Stop the reply now (the call ends, the user stopped it). */
  cut(keepText: boolean): void
  /** The user typed in the chat during the call (+ attachments): a turn of theirs. */
  typed(text: string, attachments: ID[]): void
  /** Something finished in the background: told at the next real pause. False = the caller writes it into the chat. */
  announce(note: string): boolean
  /** Say a ready-made line now (a newly picked voice saying hello). False = something is being said or heard. */
  say?(text: string): boolean
  /**
   * Its mind chose to act on the quiet (`@shared/mind/silence`): at the next real pause the agent gets the inner note
   * and decides what, if anything, it says or does. Dropped ('waited') if they start talking first.
   */
  urge(note: string): Promise<SilenceAct>
  /** Harness chats: `agents:live`. */
  onLive(ev: AgentLiveEvent): void
  /** Tests without audio: "the speaker played everything". */
  drain(): void
  close(): void
}

/** Thinking this long with nothing said yet: the voice says it's thinking (silence on a call feels like it dropped). */
const FILLER_AFTER = 2600
const FILLERS = ['Hmm, let me think.', 'Let me think about that.', 'Good question — one moment.', 'Hmm, give me a second.']
const TAG_FILLERS = ['[thoughtful] Hmm… let me think.', '[thoughtful] Let me think about that.', '[curious] Hmm, one moment.', '[thoughtful] Give me a second…']
/** Announcements wait for the user to be quiet this long. */
const PAUSE_MS = 1500

const label = (name: string): string => name.replace(/^mcp__stitch__/, '').replace(/_/g, ' ')

/** The part of a reply before any tool call the model wrote as text (those are never spoken). */
function spokenPart(text: string): string {
  const cut = toolTextStart(text)
  return cut >= 0 ? text.slice(0, cut) : text
}

export function turnBrain(ctx: CallContext): TurnBrain {
  let reply: Reply | null = null
  let lastTurnAt = 0
  let lastUserMsg: ID | undefined
  let pending: { seq: number; rate: number } | null = null
  /** Samples pushed to the player since it opened (its own `written` count). */
  let pushed = 0
  /** The user is mid-turn (the server's voice activity): live captions only count then. */
  let userTalking = false
  /** When the user last made a sound: announcements wait for a real pause after it. */
  let lastVoiceAt = 0
  /** Notes waiting for the next pause (Stitch's loop answers them) and lines to say as they are (harness background work). */
  const notes: string[] = []
  const lines: string[] = []
  /** Moments of quiet its mind chose to act on, waiting for a pause. */
  const urges: { note: string; resolve: (did: SilenceAct) => void }[] = []
  const dropUrges = (): void => {
    for (const u of urges.splice(0)) u.resolve('waited')
  }
  /** Background harness rounds on this chat: their text so far, per turn (said at the next pause when they end). */
  const bgText = new Map<string, string>()
  let fillers = 0
  /** A spoken turn's reply speaks no earlier than this (performance.now()); its first audio waits in `held` till then. */
  let holdUntil = 0
  let held: ArrayBuffer[] = []
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  /** The speech going on carries the last turn on (the server said so when it began). */
  let carrying = false
  /**
   * What this call has learned of their pace (ms added to every wait): a reply that started into a pause they then
   * filled makes it wait longer from then on; replies that land well take some of that back.
   */
  let learned = 0
  /** The last reply that was stopped: when, and whether it had been heard at all (a premature start, if they carry on). */
  let lastCut: { at: number; audible: boolean } | null = null
  /**
   * Reacting while they talk (`@shared/voice-react`): "mm-hm" at phrase breaks, a laugh, a real cut-in now and then —
   * said over them (the server doesn't take their speech as cutting it off), on its own little reply.
   */
  let reactSt: ReactState = { startedAt: 0, seen: 0 }
  let reactMind: ReactMind | undefined
  let reacting: { id: string; rate: number } | null = null
  /** They're talking over the reply: it's turned down at once, and nearly off if they're still talking a moment later. */
  let deepDuck: ReturnType<typeof setTimeout> | null = null
  const DUCK = 0.28
  const DEEP_DUCK = 0.07
  const DEEP_AFTER = 260
  function unduck(): void {
    if (deepDuck) clearTimeout(deepDuck)
    deepDuck = null
    ctx.player()?.duck(1)
    if (reply?.firstSound) ctx.debug('back to full volume')
  }
  function duckUnder(): void {
    const player = ctx.player()
    player?.duck(DUCK)
    ctx.debug('they are talking over it — turned down')
    if (deepDuck) clearTimeout(deepDuck)
    deepDuck = setTimeout(() => {
      deepDuck = null
      if (!userTalking || !reply?.firstSound) return
      ctx.player()?.duck(DEEP_DUCK)
      ctx.debug('still talking — turned right down')
    }, DEEP_AFTER)
  }
  const reactionsOn = (): boolean => useSettings.getState().settings?.voiceChat?.reactions !== false
  const timer = setInterval(tick, 300)

  /**
   * How much longer than the pause that ended the turn (`timing.pause` ms) its reply waits to talk: the patience
   * setting's wait, shorter after a question or request, longer after a statement or a trailing "and…", plus what the
   * call has learned.
   */
  function holdFor(text: string, timing?: Record<string, number>): number {
    // They held the floor and let go: the turn is theirs to hand over — nothing to be sure of.
    if (timing?.released) return 0
    const p = useSettings.getState().settings?.voiceChat?.patience ?? 'normal'
    const quiet = speakAfter(p, text, { prob: timing?.prob, learned })
    return Math.max(0, quiet - (timing?.pause ?? VOICE_PATIENCE[p].pauseMs))
  }

  function dropHeld(): void {
    held = []
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
  }

  /** The hold is over (and they're quiet): the reply's audio goes to the player. */
  function releaseHeld(): void {
    holdTimer = null
    if (userTalking) return // they're talking: it waits for them (a continuation cuts it)
    holdUntil = 0
    const pieces = held
    held = []
    for (const d of pieces) play(d)
  }

  const played = (): number => ctx.player()?.played().samples ?? 0

  function clauseHeard(r: Reply, seq: number): boolean {
    // Audio waiting out the hold hasn't been heard (none of the reply has: it's held only before its first sound).
    if (held.length || !r.audioDone.has(seq)) return false
    const q = r.queued.get(seq)
    return !q || played() >= q.end
  }

  function finished(r: Reply): boolean {
    return r.llmDone && [...r.texts.keys()].every((seq) => clauseHeard(r, seq))
  }

  /** What was actually heard, per step message (whole clauses + the heard part of the one playing), and whether all of it was. */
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
          // A streamed clause's audio keeps arriving (its end moves out): what was heard of it only ever grows.
          const frac = Math.min(1, (now - q.start) / Math.max(1, q.end - q.start))
          const words = text.split(/\s+/)
          const n = Math.min(words.length, Math.max(r.heardWords.get(seq) ?? 0, 1, Math.round(words.length * frac)))
          r.heardWords.set(seq, n)
          cur.text = `${cur.text} ${words.slice(0, n).join(' ')}`.trim()
        }
        cur.whole = false
        stopped = true
      }
    }
    return out
  }

  /** The reply as heard so far (the caption — fillers included, tags left out, even one half heard: "[short"). */
  function heardText(r: Reply): string {
    return stripTags(
      [...heardParts(r).values()]
        .map((p) => p.text)
        .filter(Boolean)
        .join(' ')
    )
      .replace(/\[[^\]]*$/, '')
      .trim()
  }

  function idlePhase(): 'hearing' | 'listening' {
    return userTalking ? 'hearing' : 'listening'
  }

  function progress(): void {
    const r = reply
    if (!r || r.canceled) return
    const said = heardText(r)
    if (said !== ctx.get().said) ctx.set({ said })
    if (finished(r)) {
      ctx.debug('reply heard in full', r.id)
      // It waited long enough this time: a little of what it learned goes back.
      if (!r.lines) learned = Math.max(0, learned - LEARN_EASE)
      reply = null
      ctx.send({ type: 'playback', playing: false })
      ctx.set({ phase: idlePhase(), thinkingSince: undefined, working: undefined })
    }
  }

  /** Stop the reply now: cut the sound, stop the agent, keep what was heard (and every tool call it made). */
  function cut(keepText: boolean): void {
    const r = reply
    if (!r || r.canceled) return
    r.canceled = true
    r.run?.abort()
    ctx.send({ type: 'cancel', id: r.id })
    if (deepDuck) clearTimeout(deepDuck)
    deepDuck = null
    lastCut = { at: performance.now(), audible: !!r.firstSound && !r.lines }
    const parts = heardParts(r)
    ctx.debug('cut reply', r.id, keepText ? `kept “${heardText(r)}”` : 'dropped')
    ctx.player()?.stop()
    ctx.send({ type: 'playback', playing: false })
    reply = null
    dropHeld()
    ctx.set({ said: '', thinkingSince: undefined, working: undefined })
    if (r.lines) return
    parts.delete('')
    if (ctx.harness()) {
      // Main owns the chat during harness turns: it stops the turn and cuts the spoken messages to what was heard.
      const messages = [...parts].filter(([, p]) => !p.whole || !keepText).map(([id, p]) => ({ id, text: keepText ? p.text : '' }))
      const chatId = ctx.get().chatId
      if (chatId) void invoke('agents:cancel', chatId, { messages }).catch(() => {})
      return
    }
    // The step being spoken when they cut in (it would have said more unless the reply was all written).
    const speaking = r.llmDone ? undefined : [...parts.keys()].pop()
    ctx.save(
      (c) => ({
        ...c,
        messages: c.messages
          .map((m) => {
            const p = parts.get(m.id)
            if (!p) return m
            if (!keepText) return { ...m, content: '', voice: { interrupted: true } }
            // Heard in full and finished: as it is (a step still streaming has no saved text yet — it gets what was said).
            if (p.whole && m.id !== speaking) return m.content ? m : { ...m, content: p.text }
            return { ...m, content: p.text ? `${p.text} —` : '', voice: { interrupted: true } }
          })
          // Steps with nothing heard and no tool calls go (including the one still being written).
          .filter((m) => !(m.role === 'assistant' && m.voice && !m.content && !m.toolCalls?.length && (parts.has(m.id) || m.createdAt >= r.started)))
      }),
      true
    )
  }

  function newReply(): Reply {
    return { id: nanoid(8), run: null, msgText: '', step: -1, clauses: new Clauses(), seq: 0, texts: new Map(), owner: new Map(), queued: new Map(), audioDone: new Set(), heardWords: new Map(), llmDone: false, canceled: false, started: Date.now() }
  }

  function sayClause(r: Reply, clause: string, owner: ID): void {
    if (r.canceled) return
    const t = speakable(clause)
    if (!t) return
    const seq = r.seq++
    r.texts.set(seq, t)
    r.owner.set(seq, owner)
    ctx.send({ type: 'say', id: r.id, seq, text: t })
    ctx.debug('say', r.id, seq, t)
  }

  /**
   * Say a reaction over them. A real cut-in ("Wait — what?") goes into the chat as something it said (the next reply
   * knows it cut in); a "mm-hm" or a laugh doesn't.
   */
  function sayOver(x: Reaction): void {
    const t = speakable(x.text)
    if (!t) return
    const id = nanoid(8)
    reacting = { id, rate: 24000 }
    ctx.send({ type: 'say', id, seq: 0, text: t, over: true })
    ctx.debug('reacting', x.kind, t)
    if (x.kind === 'interject') {
      ctx.save((c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'assistant', content: x.text, createdAt: Date.now(), voice: { interjected: true } }] }), true)
      void invoke('mind:said', { chatId: ctx.doc()?.id, channel: 'voice', text: stripTags(x.text) }).catch(() => {})
    }
  }

  /** The reply is complete: close its playback once heard (or right away when it said nothing). */
  function replyDone(r: Reply): void {
    r.llmDone = true
    if (!r.texts.size) {
      if (reply === r) reply = null
      ctx.set({ phase: idlePhase(), thinkingSince: undefined, working: undefined })
    } else progress()
  }

  // ─── the user's turns ──────────────────────────────────────────────────────

  function onTurn(text: string, continues: boolean, timing?: Record<string, number>): void {
    const clean = text.trim()
    userTalking = false
    if (!clean) return
    // They carried on after a reply had begun to speak: it started too early — wait longer from now on.
    const premature = continues && ((!!reply?.firstSound && !reply.lines) || (!!lastCut?.audible && performance.now() - lastCut.at < 8000))
    if (premature) {
      learned = Math.min(LEARN_MAX, learned + LEARN_STEP)
      ctx.debug('the reply started too early — waiting', learned, 'ms longer from now on')
    }
    lastCut = null
    lastTurnAt = performance.now()
    holdUntil = lastTurnAt + holdFor(clean, timing)
    ctx.set({ heard: '', lastTurn: clean })
    if (ctx.harness()) {
      // They picked up right after the previous turn: main replaces that message with the whole turn.
      const merge = continues ? lastUserMsg : undefined
      if (reply) cut(!merge)
      const id = merge ?? nanoid(10)
      lastUserMsg = id
      ctx.debug('turn', merge ? '(continues)' : '', clean)
      void respondHarness({ text: clean, messageId: id, replaces: merge })
      return
    }
    // They picked up right after the previous turn (it ended too early): that turn and this are one.
    if (continues && lastUserMsg && ctx.doc()?.messages.some((m) => m.id === lastUserMsg)) {
      cut(false)
      const id = lastUserMsg
      ctx.save(
        (c) => ({
          ...c,
          // The reply to the first part goes (its tool calls stay: whatever they started is running).
          messages: c.messages
            .filter((m, i, all) => !(m.role === 'assistant' && m.voice && !m.toolCalls?.length && all[i - 1]?.id === id))
            .map((m) => (m.id === id ? { ...m, content: clean } : m)),
          // The chat was named after the first part ("Hey."): name it after the whole turn.
          title: c.messages[0]?.id === id ? clean.slice(0, 60) : c.title
        }),
        true
      )
    } else {
      if (reply) cut(true)
      const msg: ChatMessage = { id: nanoid(10), role: 'user', content: clean, createdAt: Date.now(), voice: {} }
      lastUserMsg = msg.id
      ctx.save((c) => ({ ...c, messages: [...c.messages, msg], title: c.messages.length ? c.title : clean.slice(0, 60) }), true)
    }
    ctx.debug('turn', continues ? '(continues)' : '', clean)
    void respond()
  }

  function typed(text: string, attachments: ID[]): void {
    const words = text.trim()
    if (!words && !attachments.length) return
    lastTurnAt = performance.now()
    holdUntil = 0
    ctx.set({ lastTurn: words || 'Shared a file' })
    if (ctx.harness()) {
      if (reply) cut(true)
      const id = nanoid(10)
      lastUserMsg = id
      void respondHarness({ text: words || 'Look at what I attached.', messageId: id, attachments })
      return
    }
    if (reply) cut(true)
    const msg: ChatMessage = { id: nanoid(10), role: 'user', content: words, createdAt: Date.now(), ...(attachments.length ? { attachments } : {}), voice: {} }
    lastUserMsg = msg.id
    ctx.save((c) => ({ ...c, messages: [...c.messages, msg], title: c.messages.length ? c.title : (words || 'Voice chat').slice(0, 60) }), true)
    void respond()
  }

  // ─── the reply ─────────────────────────────────────────────────────────────

  async function respond(urgeNote?: string): Promise<void> {
    const c = ctx.doc()
    if (!c) return
    const llm = ctx.llm()
    if (!llm) {
      ctx.set({ phase: 'error', error: 'No text model is set up — add one in Connectors.' })
      return
    }
    const gen = ctx.gen()
    const r = newReply()
    reply = r
    ctx.set({ phase: userTalking ? 'hearing' : 'thinking', said: '', error: undefined, thinkingSince: undefined })
    const stepOf = (index: number): void => {
      if (index === r.step) return
      r.step = index
      r.clauses = new Clauses()
    }
    const started = performance.now()
    let tokens = false
    const tools = new Map<string, string>()
    const run = runAgent(
      c.id,
      {
        // A step running a tool: what it's doing, for the voice view ("Generate image").
        onUpdate: (chat) => {
          if (r.canceled || gen !== ctx.gen()) return
          for (const m of chat.messages) {
            if (m.role !== 'assistant' || m.createdAt < r.started) continue
            for (const t of m.toolCalls ?? []) {
              if (tools.get(t.id) === t.status) continue
              tools.set(t.id, t.status)
              if (t.status === 'running') ctx.set({ working: label(t.name) })
              else if (t.status !== 'pending' && ctx.get().working === label(t.name)) ctx.set({ working: undefined })
            }
          }
        },
        approve: async () => true
      },
      {
        voice: true,
        voiceTags: !!ctx.voice()?.tags,
        llm,
        ...(urgeNote ? { urge: urgeNote } : {}),
        doc: { get: () => ctx.doc() ?? undefined, save: (fn) => ctx.save(fn, true) },
        onReasoning: (thought) => {
          if (r.canceled || r.thinkingAt || !thought.trim()) return
          r.thinkingAt = performance.now()
          ctx.set({ thinkingSince: Date.now() })
        },
        onText: (full, step) => {
          if (r.canceled) return
          stepOf(step.index)
          if (!tokens && full.trim()) {
            tokens = true
            ctx.debug('first tokens after', Math.round(performance.now() - started), 'ms')
            if (ctx.get().thinkingSince) ctx.set({ thinkingSince: undefined })
          }
          for (const clause of r.clauses.feed(spokenPart(full))) sayClause(r, clause, step.messageId)
        },
        onStepDone: (text, step) => {
          if (r.canceled) return
          stepOf(step.index)
          for (const clause of r.clauses.flush(spokenPart(text))) sayClause(r, clause, step.messageId)
          if (step.tools) ctx.debug('step', step.index, 'uses', step.tools, 'tool(s)')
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
      ctx.debug('reply failed', errorText(err))
      reply = null
      ctx.save((cc) => ({ ...cc, messages: cc.messages.filter((m) => !(m.role === 'assistant' && m.voice && m.createdAt >= r.started && (!m.content || m.content.startsWith('⚠')) && !m.toolCalls?.length)) }), true)
      ctx.set({ phase: idlePhase(), error: errorText(err), thinkingSince: undefined, working: undefined })
    }
  }

  // ─── harness turns ─────────────────────────────────────────────────────────

  /** Speak what's left of the message being spoken (its last sentence may have no full stop yet). */
  function finishMessage(r: Reply): void {
    if (!r.msg) return
    for (const clause of r.clauses.flush(spokenPart(r.msgText))) sayClause(r, clause, r.msg)
  }

  async function respondHarness(req: { text: string; messageId: ID; replaces?: ID; attachments?: ID[] }): Promise<void> {
    const chatId = ctx.get().chatId
    if (!chatId) return
    const r = newReply()
    reply = r
    ctx.set({ phase: userTalking ? 'hearing' : 'thinking', said: '', error: undefined })
    const loc = useAppLocation.getState()
    // The page in words ("Settings → GPUs", "Playing the story: “The Harbor”"), so "this" / "here" resolve.
    const page = await import('@/lib/agent/tools/app-util')
      .then((m) => m.describePage(loc.path, loc.search))
      .then((p) => `${p.page} (${loc.path || '/'})`)
      .catch(() => loc.path || '/')
    try {
      const { turn } = await invoke('agents:send', {
        chatId,
        messageId: req.messageId,
        text: req.text,
        replaces: req.replaces,
        ...(req.attachments?.length ? { attachments: req.attachments } : {}),
        voice: true,
        context: `The user is talking with you by voice while looking at ${page} in Stitch. Everything you write is read out to them: plain spoken sentences, short unless they ask for more, no markdown or lists.`
      })
      r.turn = turn
    } catch (err) {
      if (reply !== r) return
      reply = null
      ctx.set({ phase: idlePhase(), error: errorText(err) })
    }
  }

  function onLive(ev: AgentLiveEvent): void {
    // The harness agent working on its own (goal rounds, helper agents, jobs) — tell the user when it settles.
    if (ev.chatId === ctx.get().chatId && ev.turn.startsWith('bg-')) {
      if (ev.type === 'text') bgText.set(ev.turn, ev.text)
      if (ev.type === 'done' || ev.type === 'error') {
        const text = spokenPart(bgText.get(ev.turn) ?? '')
        bgText.delete(ev.turn)
        const short = speakable(text).split(/(?<=[.!?])\s+/).slice(0, 2).join(' ').slice(0, 280)
        if (short) lines.push(short)
      }
      return
    }
    const r = reply
    if (!r || r.canceled || !r.turn || ev.turn !== r.turn || ev.chatId !== ctx.get().chatId) return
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
        ctx.set({ error: 'The agent is asking for your OK — answer it in the chat.' })
        break
      case 'plan': {
        const doing = ev.entries.find((e) => e.status === 'in_progress')
        if (doing) ctx.set({ working: doing.content.slice(0, 60) })
        break
      }
      case 'error':
        finishMessage(r)
        ctx.set({ error: ev.message })
        replyDone(r)
        break
      case 'done':
        finishMessage(r)
        replyDone(r)
        break
    }
  }

  // ─── at a pause: announcements, the thinking filler ────────────────────────

  function announce(note: string): boolean {
    if (ctx.harness()) {
      lines.push('By the way, the work running in the background finished — the results are in the chat.')
      return false
    }
    notes.push(note)
    return true
  }

  /** Say ready-made lines (no model): a reply that is only these clauses. */
  function speakLines(texts: string[]): void {
    const r = newReply()
    r.lines = true
    reply = r
    ctx.set({ phase: 'speaking', said: '', error: undefined })
    for (const t of texts) for (const clause of r.clauses.flush(t)) sayClause(r, clause, '')
    replyDone(r)
  }

  function tick(): void {
    const ph = ctx.get().phase
    if (ph === 'off' || ph === 'error' || ph === 'connecting') return
    const r = reply
    // A reply whose sound is all out closes even when no playback report came after its last clause (it sat on
    // "speaking" and the voice server took the next turn for a cut-in).
    if (r && !r.canceled && r.firstSound && r.llmDone) progress()
    // Thinking a while with nothing said: the voice says so (once a reply), so the silence isn't taken for a dropped call.
    if (r && !r.canceled && !r.seq && r.thinkingAt && !r.filler && !userTalking && performance.now() - r.thinkingAt > FILLER_AFTER) {
      r.filler = true
      const pool = ctx.voice()?.tags ? TAG_FILLERS : FILLERS
      sayClause(r, pool[fillers++ % pool.length], '')
    }
    if ((!notes.length && !lines.length && !urges.length) || reply || userTalking || ph !== 'listening' || performance.now() - lastVoiceAt < PAUSE_MS) return
    if (urges.length && !notes.length && !lines.length && !ctx.harness()) {
      const u = urges.shift()!
      dropUrges()
      const since = Date.now()
      ctx.debug('acting on the quiet')
      void respond(u.note).then(() => {
        const mine = (ctx.doc()?.messages ?? []).filter((m) => m.role === 'assistant' && m.createdAt >= since)
        u.resolve(mine.some((m) => m.content.trim()) ? 'spoke' : mine.some((m) => m.toolCalls?.length) ? 'did' : 'quiet')
      })
      return
    }
    if (notes.length && !ctx.harness()) {
      const text = notes.splice(0).join('\n\n')
      ctx.save((c) => ({ ...c, messages: [...c.messages, { id: nanoid(10), role: 'user', content: text, createdAt: Date.now(), note: true, voice: {} }] }), true)
      ctx.debug('telling a note at the pause')
      void respond()
      return
    }
    if (lines.length) speakLines(lines.splice(0))
  }

  // ─── the voice server ──────────────────────────────────────────────────────

  function onEvent(ev: VoiceChatEvent): void {
    const player = ctx.player()
    switch (ev.type) {
      case 'vad':
        lastVoiceAt = performance.now()
        if (ev.speaking) {
          userTalking = true
          dropUrges()
          if (!ev.continues) reactSt = { ...reactSt, startedAt: Date.now(), seen: 0 }
          // How it feels right now (its mind, when on) for reacting while they talk.
          if (reactionsOn()) void invoke('mind:react').then((m) => (reactMind = m ?? undefined)).catch(() => {})
          carrying = !!ev.continues
          if (reply?.firstSound) duckUnder()
          else ctx.set({ phase: 'hearing' })
          // Picking up right after a turn (or right after its reply began): that reply is premature — hold it down
          // until the turn is clear (it goes when their words carry the turn on).
          if (ev.continues && reply) player?.duck(0.1)
        } else {
          userTalking = false
          unduck()
          // Held audio waits no longer than the hold (a sound that wasn't a turn — a cough — doesn't keep it back); after
          // speech that carried their turn on, a moment more for the turn that follows (it drops this reply).
          if (held.length && !holdTimer) holdTimer = setTimeout(releaseHeld, Math.max(holdUntil - performance.now(), carrying ? 400 : 0))
          ctx.set({ phase: reply ? (reply.firstSound ? 'speaking' : 'thinking') : 'listening', ...(ev.backchannel ? { heard: '' } : {}) })
        }
        break
      case 'partial':
        lastVoiceAt = performance.now()
        // Late partials of a turn that already ended would put old words back up.
        if (userTalking) ctx.set({ heard: ev.text, ...(reply?.firstSound ? {} : { phase: 'hearing' as const }) })
        // Reacting while they talk — never over a reply of its own that's playing (that's them interrupting it).
        if (userTalking && reactionsOn() && !reply?.firstSound && !ctx.harness()) {
          const r = reaction(ev.text, reactSt, Date.now(), { mind: reactMind, tags: !!ctx.voice()?.tags, rand: Math.random })
          reactSt = r.st
          if (r.react) sayOver(r.react)
        }
        break
      case 'turn':
        ctx.debug('turn timing', JSON.stringify(ev.timing))
        onTurn(ev.text, !!ev.continues, ev.timing)
        break
      case 'interrupt':
        ctx.debug('interrupt', ev.text)
        cut(true)
        ctx.set({ phase: 'hearing' })
        break
      case 'audio_start':
        if (reply && ev.id === reply.id) pending = { seq: ev.seq, rate: ev.sampleRate }
        else if (reacting && ev.id === reacting.id) reacting.rate = ev.sampleRate
        break
      case 'audio_end':
        if (reply && ev.id === reply.id) {
          reply.audioDone.add(ev.seq)
          progress()
        }
        break
      default:
        break
    }
  }

  function onAudio(data: ArrayBuffer): void {
    // A reaction said over them plays at once, at full volume (not held, not ducked).
    if (reacting) {
      const f = readAudioFrame(data)
      if (f && f.id === reacting.id) {
        const player = ctx.player()
        if (player) {
          player.push(9000 + f.seq, f.pcm, reacting.rate)
          pushed += Math.floor(f.pcm.length / (reacting.rate / player.played().rate))
        }
        return
      }
    }
    const r = reply
    if (!r || r.canceled || data.byteLength < 6) return
    // Slices of a reply that was stopped can still be on their way: they never play as part of this one.
    const frame = readAudioFrame(data)
    if (!frame || (frame.id !== undefined && frame.id !== r.id)) return
    // The reply came quicker than the hold: it waits (they may still be finishing their thought).
    if (!r.firstSound && (held.length || performance.now() < holdUntil || (holdUntil && userTalking))) {
      held.push(data)
      if (!holdTimer && !userTalking) holdTimer = setTimeout(releaseHeld, Math.max(0, holdUntil - performance.now()))
      return
    }
    play(data)
  }

  function play(data: ArrayBuffer): void {
    const r = reply
    const player = ctx.player()
    if (!r || r.canceled || !player || data.byteLength < 6) return
    const frame = readAudioFrame(data)
    if (!frame || (frame.id !== undefined && frame.id !== r.id)) return
    const { seq, pcm } = frame
    const rate = pending?.seq === seq ? pending.rate : 24000
    const outLen = Math.floor(pcm.length / (rate / player.played().rate))
    const q = r.queued.get(seq) ?? { start: Math.max(pushed, played()), end: Math.max(pushed, played()) }
    q.end += outLen
    r.queued.set(seq, q)
    pushed = q.end
    player.push(seq, pcm, rate)
    if (!r.firstSound) {
      r.firstSound = performance.now()
      const latency = Math.round(r.firstSound - lastTurnAt)
      ctx.debug('first sound', latency, 'ms after the turn')
      // (Ready-made lines — a newly picked voice saying hello — answer no turn: no latency to show.)
      ctx.set({ ...(userTalking ? {} : { phase: 'speaking' as const }), ...(lastTurnAt && latency < 60_000 && !r.lines ? { latency } : {}) })
      if (userTalking) duckUnder()
      ctx.send({ type: 'playback', playing: true })
    }
  }

  return {
    onEvent,
    onAudio,
    progress,
    cut,
    typed,
    announce,
    say(text) {
      if (reply || userTalking || ctx.get().phase !== 'listening') return false
      speakLines([text])
      return true
    },
    urge(note) {
      return new Promise<SilenceAct>((resolve) => urges.push({ note, resolve }))
    },
    onLive,
    drain() {
      if (holdTimer) {
        clearTimeout(holdTimer)
        releaseHeld()
      }
      if (!reply) return
      for (const seq of reply.texts.keys()) reply.audioDone.add(seq)
      progress()
    },
    close() {
      clearInterval(timer)
      if (deepDuck) clearTimeout(deepDuck)
      dropHeld()
      cut(true)
      notes.length = lines.length = 0
      dropUrges()
      bgText.clear()
    }
  }
}
