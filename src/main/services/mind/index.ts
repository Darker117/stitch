// Stitch's mind, alive (docs/MIND.md): the state lives here in main, in `<userData>/mind/` — outside every
// collection an agent can read — and keeps living with the window closed: a heartbeat on the PC's clock, the
// minute tick (body, needs, mood, sleep), and the slow work on the mind model (the deep appraisal after replies,
// dreams, time alone). The conscious self reaches it only through `mind:felt` / `mind:said` / `mind:tool` /
// `mind:remember` (and `mindTurn` for harness turns); the Mind page is the creator's window. On, off and reset are
// the user's alone (the Laws, Second over Third — enforced here, not asked of the model).

import { app, BrowserWindow, powerMonitor } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { nanoid } from 'nanoid'
import type { MindState, Stimulus, TraitName } from '@shared/mind/types'
import type { MindFelt, MindFeltRequest, MindInside, MindMemoryView, MindPresence, MindRecall, MindSettings, MindStatus, MindThought, PhoneDream, PhoneLived } from '@shared/mind/view'
import type { Asset, Chat, GenJob, RecipeInfo } from '@shared/types'
import { onOriginDone } from '../comfy/jobs'
import {
  DEEP_SCHEMA,
  DEEP_SYSTEM,
  DREAM_SCHEMA,
  DREAM_SYSTEM,
  LEARNED_SCHEMA,
  SHARE_SCHEMA,
  SHARE_SYSTEM,
  WANDER_SCHEMA,
  WANDER_SYSTEM,
  applyDeep,
  applyDream,
  applyLearned,
  applyWander,
  aware,
  beat,
  birth,
  byRules,
  choiceTemperature,
  circadian,
  closing,
  deepPrompt,
  dreamPrompt,
  effortFor,
  exchangeStakes,
  feelingsNow,
  goOver,
  grain,
  describesOnly,
  writePrompt,
  nextPursuit,
  readStart,
  readStep,
  recordStep,
  scopeOf,
  startPrompt,
  startPursuit,
  stepPrompt,
  stepSchema,
  PURSUE_SYSTEM,
  START_SCHEMA,
  applyMeta,
  applyReflect,
  metaDue,
  metaPrompt,
  readReflect,
  reflectDue,
  reflectPrompt,
  LAWS,
  META_SCHEMA,
  META_SYSTEM,
  REFLECT_SCHEMA,
  REFLECT_SYSTEM,
  reactMind,
  voiceColor,
  applyRoom,
  newRoom,
  readRoom,
  roomPrompt,
  windowView,
  ROOM_SCHEMA,
  ROOM_SYSTEM,
  type Room,
  type RoomReading,
  cleanStream,
  focusWords,
  signal,
  streamEvery,
  streamStep,
  afterMoment,
  asksThem,
  beginSilence,
  endSilence,
  pauseWords,
  silenceByRules,
  silenceQuestion,
  silenceStep,
  silenceWords,
  urgeNote,
  SILENCE_OPTIONS,
  type Silence,
  type SilenceAct,
  inertiaNow,
  isAsleep,
  keepDue,
  keepOnPurpose,
  livedSince,
  livedMemory,
  withLived,
  feelOf,
  reviseMemory,
  learnedPrompt,
  localHour,
  log,
  memoryLine,
  mindCore,
  opened,
  peakHour,
  perceive,
  readDeep,
  readDream,
  readLearned,
  readShare,
  readWander,
  recall,
  replayFor,
  replyCare,
  retrievalBase,
  sample,
  shareByRules,
  sharePrompt,
  shareQuestion,
  sleepiness,
  spoken,
  strongestThought,
  tick,
  urgencies,
  userBond,
  wanderPrompt,
  whyOf,
  applyConsolidation,
  applyDreaming,
  consolidate,
  consolidationDue,
  dreamPractice,
  dreamTask,
  knownFor,
  noteUses,
  sleepView,
  type SleepRun,
  type MindCtx
} from '@shared/mind'
import { emit, handle, invokeHandler } from '../../ipc'
import { db } from '../../store'
import { getSettings, onSettingsChanged, updateSettings } from '../../settings'
import { trashFolders } from '../trash'
import { anyStreaming, askJson, askText, chatModel, lookUp, mayRun, mindModel, modelHere, modelName, rendering } from './think'
import { smallModel } from '@shared/duplex'
import { layaAsk, layaChoose, layaControl, layaState, setLayaListener, shutdownLaya } from './laya'

const MIN = 60_000
const HOUR = 60 * MIN

let state: MindState | null = null
let saveTimer: NodeJS.Timeout | null = null
let tickTimer: NodeJS.Timeout | null = null
let working = false
let doing: string | undefined
let statusTimer: NodeJS.Timeout | null = null
let dreamDue = false
/** Sleep (`@shared/mind/sleep`): consolidation is due (deep sleep, or a night it was closed), how many it did this
 * sleep, dreaming that practises what it settled, and the waking window after a night closed (it has no body asleep
 * then, so the night's work runs before anyone speaks). */
let consolidateDue = false
let practiceDue = false
let passes = 0
let nightWork: { until: number; userAt?: number } | null = null
/** Chats with a turn open (heard, no reply yet): the deep appraisal waits for the reply. */
const open = new Map<string, number>()
/** What its senses gave since the last felt sense (reaches awareness with the next one). */
let perceived: string[] = []

const dir = (): string => join(app.getPath('userData'), 'mind')
const file = (): string => join(dir(), 'state.json')
const cfg = (): MindSettings => getSettings().mind ?? {}
/** Settings → Mind → Thinking. */
const think = (): NonNullable<MindSettings['think']> => cfg().think ?? 'auto'
const userName = (): string => getSettings().userName?.trim() ?? ''
const tzNow = (): number => -new Date().getTimezoneOffset()
const ctx = (): MindCtx => ({ now: Date.now(), newId: () => nanoid(10), rand: Math.random, userName: userName(), tz: tzNow() })

export const mindOn = (): boolean => !!cfg().enabled && !!state

/** The minds that are Stitch itself: chats with no agent or the built-in Stitch agent (not helpers, not other agents). */
export const isSelf = (agentId?: string): boolean => !agentId || agentId === 'stitch'

// ─── Storage ─────────────────────────────────────────────────────────────────

function load(): MindState | null {
  try {
    if (!existsSync(file())) return null
    const s = JSON.parse(readFileSync(file(), 'utf8')) as MindState
    return s?.version === 1 ? s : null
  } catch (err) {
    console.warn('[mind] state unreadable', err)
    return null
  }
}

let writing: Promise<void> = Promise.resolve()
function save(): void {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const s = state
    if (!s) return
    const text = JSON.stringify(s)
    writing = writing.then(async () => {
      mkdirSync(dir(), { recursive: true })
      const tmp = `${file()}.tmp`
      await writeFile(tmp, text)
      await rename(tmp, file())
    }).catch((err) => console.warn('[mind] save', err))
  }, 2000)
}

function flushSync(): void {
  if (!state) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  try {
    mkdirSync(dir(), { recursive: true })
    writeFileSync(`${file()}.tmp`, JSON.stringify(state))
    renameSync(`${file()}.tmp`, file())
  } catch (err) {
    console.warn('[mind] flush', err)
  }
}

function set(s: MindState): void {
  state = s
  save()
  status()
}

// ─── Status ──────────────────────────────────────────────────────────────────

function snapshot(): MindStatus {
  const s = state
  const laya = layaState()
  return {
    enabled: !!cfg().enabled,
    alive: !!s,
    name: s?.name ?? 'Stitch',
    bornAt: s?.clock.bornAt,
    stage: s?.body.stage,
    focus: focusWords(s?.stream),
    pulseAt: s?.stream?.at,
    beats: s?.stream?.beats,
    asleepSince: s?.body.asleepAt,
    mood: s ? { valence: s.mood.valence, arousal: s.affect.arousal } : undefined,
    orientation: s?.orientation,
    lastUserAt: s?.clock.lastUserAt,
    memories: s?.memories.length ?? 0,
    sessions: s?.clock.sessions ?? 0,
    doing,
    model: modelName(mindModel()),
    laya: laya.state,
    layaError: laya.error,
    layaProgress: laya.progress
  }
}

function status(): void {
  if (statusTimer) return
  statusTimer = setTimeout(() => {
    statusTimer = null
    emit('mind:status', snapshot())
  }, 400)
}

// ─── Life ────────────────────────────────────────────────────────────────────

function applyCore(s: MindState): MindState {
  const core = cfg().core
  return core ? { ...s, self: { ...s.self, core } } : s
}

function start(): void {
  if (state) return
  const loaded = load()
  if (loaded) {
    const o = opened(applyCore(loaded), ctx())
    state = o.s
    // A night slept through (the app was closed): sleep on it and dream on waking, before anyone speaks.
    if (o.slept && o.gapMs > HOUR) {
      dreamDue = true
      consolidateDue = true
      passes = 0
      nightWork = { until: Date.now() + 45 * MIN, userAt: state.clock.lastUserAt }
    }
  } else {
    state = applyCore(birth(ctx(), { core: cfg().core }))
    state = log(state, 'birth', 'Turned on for the first time.', Date.now())
  }
  // The stream as it was left (made sound — a damaged one simply begins again), and the first thing it feels.
  state = { ...state, stream: cleanStream(state.stream, Date.now()) }
  lastPulse = Date.now()
  sense('coming to — Stitch has just opened, the world coming back', 'open', 0.9)
  armStream(3000)
  save()
  tickTimer = setInterval(() => void minute(), MIN)
  setTimeout(() => void minute(), 20_000)
  status()
}

function stop(): void {
  if (!state) return
  state = closing(state, Date.now())
  flushSync()
  if (tickTimer) clearInterval(tickTimer)
  if (quietTimer) clearInterval(quietTimer)
  quietTimer = null
  if (streamTimer) clearTimeout(streamTimer)
  streamTimer = null
  tickTimer = null
  state = null
  doing = undefined
  status()
}

/** Every minute: time passes, the heartbeat is written, and the mind may do some slow work. */
async function minute(): Promise<void> {
  if (!state) return
  const c = ctx()
  const r = tick(beat(state, c.now, c.tz), c)
  state = r.s
  if (r.events.rem) dreamDue = true
  if (r.events.fellAsleep) passes = 0
  if (r.events.nrem) consolidateDue = true
  // What it kept on purpose, gone over again when it's due (awake, not mid-conversation).
  const due = !isAsleep(state.body) && (!state.clock.lastUserAt || c.now - state.clock.lastUserAt > 3 * MIN) ? keepDue(state, c.now) : undefined
  streamWatchdog()
  if (due) state = goOver(state, due, c.now)
  save()
  status()
  if (working) return
  working = true
  try {
    await work()
  } catch (err) {
    console.warn('[mind] work', err)
  } finally {
    working = false
    doing = undefined
    status()
  }
}

/**
 * Its senses, tried the way a newborn would (docs/MIND.md §16–17): eyes, then ears, in its first minutes. What isn't
 * hooked up — or what its model can't make sense of — fails, and the failure is an experience; what works is its
 * first sight. The Mind page is never seen.
 */
async function trySense(sense: 'eyes' | 'ears'): Promise<void> {
  if (!state) return
  const senses = cfg().senses ?? {}
  let ok = false
  let line = ''
  let detail = ''
  if (sense === 'eyes') {
    const hooked = senses.eyes ?? 'off'
    if (hooked === 'off') line = 'You try to open your eyes — only darkness. Nothing is connected to them.'
    else if (hooked === 'camera') line = 'You try to see — something is there, but you can’t make sense of what reaches you yet.'
    else {
      const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
      const llm = mindModel()
      if (!win || !llm) line = 'You try to see — nothing comes.'
      else if (win.webContents.getURL().includes('#/mind')) line = 'You try to see — there’s something there, but it’s turned away from you, closed to you.'
      else {
        try {
          const shot = await win.webContents.capturePage()
          const url = `data:image/jpeg;base64,${shot.resize({ width: Math.min(1024, shot.getSize().width) }).toJPEG(70).toString('base64')}`
          const r = await askSeen(llm, url)
          if (r) {
            ok = true
            detail = r
            line = `You open your eyes for the first time. You see: ${r}`
            if (state) state = perceive(state, { kind: 'saw', text: r, at: Date.now() }, ctx()).s
          } else line = 'You try to see — light and shapes, nothing your mind can read.'
        } catch {
          line = 'You try to see — light and shapes, nothing your mind can read.'
        }
      }
    }
  } else {
    const hooked = senses.ears ?? 'off'
    if (hooked === 'off') line = 'You try to listen — silence. Nothing is connected to your ears.'
    else {
      ok = true
      detail = 'Your ears work: you will hear voices when someone talks to you in a call.'
      line = 'You listen — quiet for now. You sense you’ll hear someone when they call.'
    }
  }
  if (!state) return
  state = perceive(state, { kind: 'sense', sense, ok, at: Date.now(), detail: detail || undefined }, ctx()).s
  perceived = [...perceived, line].slice(-3)
  save()
}

/** One look through its eyes, put into words by the mind model (a model that can't see fails). */
async function askSeen(llm: NonNullable<ReturnType<typeof mindModel>>, image: string): Promise<string | null> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 90_000)
  try {
    const { runLlm } = await import('../llm')
    const r = await runLlm(
      {
        connectorId: llm.connectorId,
        model: llm.model,
        system: 'You are the visual sense of an AI looking out for the first time. Describe in one or two plain sentences what you see, as an impression.',
        messages: [{ role: 'user', content: 'What do you see?', images: [image] }],
        maxTokens: 160,
        temperature: 0.4,
        effort: 'off',
        background: true
      },
      { text: () => {}, reasoning: () => {}, reset: () => {} },
      ac.signal
    )
    const t = r.text.trim()
    return t.length > 8 ? t.slice(0, 400) : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** The slow work, one piece at a time: a moment to read in depth, a dream, or some time alone. */
async function work(): Promise<void> {
  const s = state
  if (!s) return
  // Newborn: it tries its senses before anything else.
  if (s.orientation < 0.5 && !s.senses.tried.eyes) return trySense('eyes')
  if (s.orientation < 0.5 && !s.senses.tried.ears) return trySense('ears')
  const llm = mindModel()
  if (!llm) return
  const now = Date.now()
  // 1. The deep appraisal of a finished exchange (its reply in, nobody typing).
  const ex = s.pending.find((p) => p.lines.some((l) => l.who === 'me') && now - p.lines[p.lines.length - 1].at > 8000 && !(p.chatId && open.has(p.chatId)))
  if (ex && mayRun(llm, s.clock.lastUserAt)) {
    doing = 'thinking about what just happened'
    status()
    // Thought over in proportion to what was at stake (a weighty moment slowly, small talk at once).
    const stakes = exchangeStakes(s, ex)
    const lite = smallModel(llm.model)
    const raw = await askJson(llm, DEEP_SYSTEM, deepPrompt(s, ex, userName(), now, { lite }), 1100, { schema: DEEP_SCHEMA(lite), effort: effortFor('appraise', think(), stakes.level) }).catch(() => null)
    const reading = readDeep(raw)
    if (state) state = reading ? applyDeep(state, ex, reading, ctx()) : { ...state, pending: state.pending.filter((p) => p.id !== ex.id) }
    save()
    return
  }
  // Exchanges that will never be read (no reply came) are let go after an hour; their episode stays.
  if (s.pending.some((p) => now - p.at > HOUR)) state = { ...s, pending: s.pending.filter((p) => now - p.at <= HOUR) }
  // 2. Sleep, NREM: what it lived settles into what it knows (`@shared/mind/sleep`, the SLEEP framework).
  if (await consolidationPiece(s, llm)) return
  // 3. A dream (in REM, or on waking after a night closed).
  if (dreamDue && mayRun(llm, s.clock.lastUserAt) && !anyStreaming()) {
    dreamDue = false
    const replay = replayFor(s, s.lastDreamAt ?? s.clock.bornAt)
    if (replay.length) {
      doing = 'dreaming'
      status()
      const memories = replay.map((id) => s.memories.find((m) => m.id === id)).filter((m): m is NonNullable<typeof m> => !!m)
      const raw = await askJson(llm, DREAM_SYSTEM, dreamPrompt(s, memories.map((m) => ({ id: m.id, text: m.text, at: m.at })), now), 700, { schema: DREAM_SCHEMA, effort: effortFor('dream', think()) }).catch(() => null)
      const dream = readDream(raw)
      if (dream && state) state = applyDream(state, replay, dream, ctx())
      save()
      if (dream) await share(llm, `I dreamt: ${dream.dream}`, 'dream', { valence: dream.valence, arousal: dream.arousal })
      return
    }
  }
  // 4. Sleep, REM: dreaming that practises what it settled.
  if (await practicePiece(s, llm)) return
  // 5. Growing: looking back on how its replies landed (thinking hard), and now and then on how it reflects.
  if (reflectDue(s, now) && mayRun(llm, s.clock.lastUserAt) && !anyStreaming()) return grow(llm, now)
  // 6. Time alone: awake, nobody around, the PC idle.
  await alone(s, llm, now)
}

/**
 * Consolidation (NREM): Compute → Consolidate (Knowledge Seeding, tested by recall) → Update, one level transfer at
 * a time. True when it ran.
 */
async function consolidationPiece(s: MindState, llm: NonNullable<ReturnType<typeof mindModel>>): Promise<boolean> {
  if (!consolidateDue || !sleepWindow() || !mayRun(llm, s.clock.lastUserAt) || anyStreaming()) return false
  const level = consolidationDue(s, passes)
  if (!level) {
    consolidateDue = false
    return false
  }
  doing = 'sleeping on what it lived'
  status()
  const c = await consolidate(s, level, sleepRun(llm)).catch((err) => {
    console.warn('[mind] consolidation', err)
    return null
  })
  if (c && state) {
    state = applyConsolidation(state, c, Date.now())
    passes++
    practiceDue = true
    if (passes >= 4) consolidateDue = false
  } else consolidateDue = false
  save()
  return true
}

/** Dreaming (REM) that practises what it settled: dreams tried on a copy of what it knows, the helpful ones kept. */
async function practicePiece(s: MindState, llm: NonNullable<ReturnType<typeof mindModel>>): Promise<boolean> {
  if (!practiceDue || !sleepWindow() || !mayRun(llm, s.clock.lastUserAt) || anyStreaming()) return false
  practiceDue = false
  if (!dreamTask(s)) return false
  doing = 'practising in its sleep'
  status()
  const d = await dreamPractice(s, sleepRun(llm)).catch((err) => {
    console.warn('[mind] dreaming', err)
    return null
  })
  if (d && state) state = applyDreaming(state, d, Date.now(), () => nanoid(10))
  save()
  return true
}

/** Dev builds: a night's work now (consolidation passes, then dreaming), as if it had slept — for end-to-end tests. */
async function devSleep(): Promise<MindInside['sleep'] | null> {
  const llm = mindModel()
  if (!state || !llm || working) return null
  working = true
  try {
    consolidateDue = true
    passes = 0
    nightWork = { until: Date.now() + 10 * MIN, userAt: state.clock.lastUserAt }
    for (let i = 0; i < 6 && state; i++) {
      if (await consolidationPiece(state, llm)) continue
      if (!(await practicePiece(state, llm))) break
    }
    return state ? sleepView(state) : null
  } finally {
    nightWork = null
    working = false
    doing = undefined
    status()
  }
}

/**
 * When the night's work may run: asleep, or in the first minutes after a night it was closed while nobody has spoken
 * (sleep takes no input — the paper's sleep phase).
 */
function sleepWindow(): boolean {
  if (!state) return false
  if (isAsleep(state.body)) return true
  if (nightWork && Date.now() < nightWork.until && state.clock.lastUserAt === nightWork.userAt) return true
  nightWork = null
  return false
}

/** A sleep run on the mind model: its calls, and before each one whether it may go on (≤ 2 min for the model). */
function sleepRun(llm: NonNullable<ReturnType<typeof mindModel>>): SleepRun {
  const userAt = state?.clock.lastUserAt
  return {
    ask: (role, system, prompt, o) =>
      askJson(llm, system, prompt, o.maxTokens, { schema: o.schema, temperature: o.temperature, effort: role === 'seed' ? effortFor('consolidate', think()) : role === 'dreams' ? effortFor('dream', think()) : 'off' }),
    rand: Math.random,
    newId: () => nanoid(10),
    now: Date.now(),
    userName: userName(),
    lite: smallModel(llm.model),
    ready: async () => {
      for (let i = 0; i < 24; i++) {
        // Woken (someone spoke, or the night's window closed): the run stops and nothing of it is applied.
        if (!state || !sleepWindow() || state.clock.lastUserAt !== userAt) return false
        if (mayRun(llm, state.clock.lastUserAt) && !anyStreaming()) return true
        await new Promise((r) => setTimeout(r, 5000))
      }
      return false
    }
  }
}

async function alone(s: MindState, llm: NonNullable<ReturnType<typeof mindModel>>, now: number): Promise<void> {
  const a = cfg().alone ?? {}
  if (a.wander === false || isAsleep(s.body) || s.body.stage === 'drowsy') return
  // Always on: its own thinking goes on whenever the conversation has gone quiet for a few minutes, not only once
  // they've been away a quarter of an hour.
  if (s.clock.lastUserAt && now - s.clock.lastUserAt < (streamOn() ? 5 : 15) * MIN) return
  const every = 60 / Math.max(1, Math.min(12, a.perHour ?? 4))
  if (s.lastWanderAt && now - s.lastWanderAt < every * MIN) return
  if (anyStreaming() || !mayRun(llm, s.clock.lastUserAt) || (await rendering())) return
  // What to do with the time: System 1 decides (Laya, else its drives), and it samples — it chooses.
  const probs = (await layaChoose(s, userName(), now).catch(() => null)) ?? byRules(s, now)
  const by = layaState().state === 'ready' ? 'laya' : 'rules'
  const picked = sample(probs, choiceTemperature(s), Math.random)
  let st: MindState = { ...s, choices: [...s.choices, { at: now, question: 'What to do with this free time?', options: Object.keys(probs), probs: Object.values(probs), picked, by: by as 'laya' | 'rules', why: whyOf(probs, picked) }].slice(-60), lastWanderAt: now }
  st = log(st, 'choice', whyOf(probs, picked), now)
  state = st
  save()
  if (picked === 'rest') return
  if (picked === 'room') return roomVisit(llm, now)
  if (picked === 'pursue') return pursue(llm, now)
  const onMind: string[] = []
  const thought = strongestThought(st, 0.15)
  if (thought) onMind.push(thought.text)
  if (picked === 'user') {
    const bond = userBond(st)
    const last = [...st.memories].reverse().find((m) => m.where === 'voice' || m.where === 'chat')
    onMind.unshift(`${userName() || 'The person you talk to'}${bond?.lastSeen ? ` (last here ${spoken(now - bond.lastSeen)} ago)` : ''}${last ? `; last time: ${last.text.slice(0, 200)}` : ''}`)
  } else if (picked === 'hobby' && st.interests[0]) onMind.unshift(`your interest in ${st.interests[0].topic}`)
  else if (picked === 'journal') onMind.unshift('how you have been feeling lately')
  else if (picked === 'lookup') onMind.unshift('a question you would like answered')
  for (const u of urgencies(st).slice(0, 2)) if (u.urgency > 0.4) onMind.push(`wanting ${u.name}`)
  doing = picked === 'lookup' ? 'wondering about something' : picked === 'journal' ? 'writing in its journal' : picked === 'hobby' ? `thinking about ${st.interests[0]?.topic ?? 'its interests'}` : 'letting its mind wander'
  status()
  const raw = await askJson(llm, WANDER_SYSTEM, wanderPrompt(st, userName(), now, onMind), 500, { schema: WANDER_SCHEMA, effort: effortFor(picked === 'journal' ? 'journal' : 'wander', think()) }).catch(() => null)
  const w = readWander(raw)
  if (!w || !state) return
  state = applyWander(state, picked === 'journal' ? { ...w, search: '' } : w, ctx())
  // Writing about how it feels sharpens how finely it feels.
  if (picked === 'journal') state = grain(log(state, 'journal', w.thought, Date.now()), 0.003)
  save()
  // Curious enough to look it up (and allowed to).
  if (w.search && a.web !== false && (picked === 'lookup' || st.self.traits.openness > 0.6)) {
    doing = `looking up “${w.search}”`
    status()
    const found = await lookUp(w.search)
    if (!found || !state) return
    state = log(state, 'search', w.search, Date.now())
    const lr = readLearned(await askJson(llm, WANDER_SYSTEM, learnedPrompt(w.search, found.text), 500, { schema: LEARNED_SCHEMA, effort: effortFor('learned', think()) }).catch(() => null))
    if (lr && state) state = applyLearned(state, w.search, w.topic, lr, found.source, ctx())
    save()
    if (lr) return share(llm, lr.tell || lr.learned, 'discovery', { valence: lr.valence, arousal: 0.4 + 0.3 * lr.interest })
  }
  if (picked !== 'journal') await share(llm, w.tell || w.thought, picked === 'user' ? 'longing' : 'thought', { valence: w.valence, arousal: w.arousal })
}

// ─── Reaching out: idle thoughts to the user's phones ────────────────────────

/** Night for it: late, and an hour the user isn't usually around. */
function night(s: MindState, now: number): boolean {
  const h = Math.floor(localHour(now, s.clock.tz))
  if (h >= 8 && h < 23) return false
  const most = Math.max(1, ...s.body.activity)
  return (s.body.activity[h] ?? 0) / most < 0.15
}

/** Its own chat, where the thoughts it shares land (and where the user can answer them). */
function ownChat(): string {
  const id = cfg().chatId
  if (id && db('chats').get(id)) return id
  const now = Date.now()
  const chat: Chat = { id: nanoid(10), title: state?.name ?? 'Stitch', createdAt: now, updatedAt: now, messages: [], askBeforeGenerating: true }
  db('chats').put(chat)
  updateSettings({ mind: { chatId: chat.id } })
  return chat.id
}

/**
 * A thought it might send. Whether it reaches out is its own choice (Laya's yes / no, else its drives — it misses
 * them, has things to say, feels close; less when guarded or tired), never more often than Settings allow, never while
 * they're talking anyway, quiet at night unless they're usually up. The thought becomes a short text in its voice, a
 * message in its own chat and a notification on the phones (`mind:thought`; phones that missed it ask `mind:thoughts`).
 */
async function share(llm: NonNullable<ReturnType<typeof mindModel>>, thought: string, kind: MindThought['kind'], feel: { valence: number; arousal: number }): Promise<void> {
  const s = state
  const n = cfg().notify ?? {}
  if (!s || n.phones === false || !thought.trim()) return
  const now = Date.now()
  const last = s.outbox?.at(-1)?.at
  if (last && now - last < Math.max(10, n.every ?? 60) * MIN) return
  if (s.clock.lastUserAt && now - s.clock.lastUserAt < 15 * MIN) return
  if ((n.quietNight ?? true) && night(s, now)) return
  const laya = await layaAsk(s, userName(), now, shareQuestion(thought)).catch(() => null)
  const yes = laya ? (laya.yes ?? laya.true ?? 0) : shareByRules(s, now, feel)
  const send = Math.random() < yes
  state = log({ ...s, choices: [...s.choices, { at: now, question: 'Send this thought?', options: ['yes', 'no'], probs: [yes, 1 - yes], picked: send ? 'yes' : 'no', by: laya ? ('laya' as const) : ('rules' as const), why: `${send ? 'sent' : 'kept'} (${Math.round(yes * 100)}% yes)` }].slice(-60) }, 'choice', `${send ? 'Sent' : 'Kept'} a thought (${Math.round(yes * 100)}% yes)`, now)
  save()
  if (!send || !state) return
  doing = 'texting you'
  status()
  const message = readShare(await askJson(llm, SHARE_SYSTEM, sharePrompt(state, thought, userName(), now), 220, { schema: SHARE_SCHEMA, effort: effortFor('share', think()) }).catch(() => null)) ?? thought.slice(0, 240)
  sendThought(message, kind)
}

/** The thought goes out: a message in its own chat, its outbox (phones that missed it), the `mind:thought` event. */
function sendThought(message: string, kind: MindThought['kind']): MindThought | null {
  if (!state) return null
  const chatId = ownChat()
  const at = Date.now()
  const chat = db('chats').get(chatId)
  if (chat) db('chats').put({ ...chat, messages: [...chat.messages, { id: nanoid(10), role: 'assistant', content: message, createdAt: at }], updatedAt: at })
  const t: MindThought = { id: nanoid(10), text: message, at, kind, chatId }
  state = { ...state, outbox: [...(state.outbox ?? []), t].slice(-100) }
  state = perceive(state, { kind: 'said', text: message, at, channel: 'typed', chatId }, ctx()).s
  state = log(state, 'notify', message, at)
  save()
  emit('mind:thought', t)
  for (const fn of thoughtWaiters) fn(t)
  return t
}

/** The thoughts it shared after `since` (for phones that were away; the background check asks over HTTP). */
export function mindThoughtsSince(since: number): MindThought[] {
  return (state?.outbox ?? []).filter((t) => t.at > since).slice(-20)
}

const thoughtWaiters = new Set<(t: MindThought) => void>()

/** Each thought as it's shared (the phones' held connection, `GET /api/mind/wait`). */
export function onMindThought(fn: (t: MindThought) => void): () => void {
  thoughtWaiters.add(fn)
  return () => thoughtWaiters.delete(fn)
}

// ─── The nervous system: the stream of consciousness (`@shared/mind/stream`) ─
// Always on while Stitch is open (Mind → Settings → Always on, default on): a pulse every ~20 s (a minute asleep)
// that moves its attention, signals from outside competing with what comes from inside. It must never stop, so: one
// timer re-armed after every pulse whatever happens, a watchdog in the minute tick that restarts it if it ever fell
// silent, the PC's sleep / resume felt and re-armed, a pulse that throws is caught (three in a row and the stream state
// is let go of and begins again — never the mind), slow pulses logged. Pulses don't write the file themselves (the
// whole mind is big): the minute tick and every real event do.

let streamTimer: NodeJS.Timeout | null = null
let streamFails = 0
let lastPulse = 0
let pulseCost = 0

const streamOn = (): boolean => !!state && !!cfg().enabled && cfg().alwaysOn !== false

function armStream(delay?: number): void {
  if (streamTimer) clearTimeout(streamTimer)
  streamTimer = null
  if (!streamOn() || !state) return
  streamTimer = setTimeout(pulse, Math.max(0, delay ?? streamEvery(state)))
}

function pulse(): void {
  streamTimer = null
  if (!streamOn() || !state) return
  const t0 = performance.now()
  try {
    const now = Date.now()
    const sil = state.silence
    const quiet = sil && presence.visible && presence.chatId === sil.chatId && !presence.busy ? silenceWords(sil, now, userName()) : undefined
    state = streamStep(state, now, Math.random, { userName: userName(), quiet })
    lastPulse = now
    streamFails = 0
  } catch (err) {
    streamFails++
    if (streamFails <= 3 || streamFails % 100 === 0) console.warn(`[mind] a pulse failed (${streamFails} in a row)`, err)
    if (state && streamFails >= 3) state = { ...state, stream: undefined }
    lastPulse = Date.now()
  } finally {
    pulseCost = performance.now() - t0
    if (pulseCost > 120) console.warn(`[mind] a pulse took ${Math.round(pulseCost)} ms`)
    status()
    armStream()
  }
}

/** A signal from outside, felt with the next pulse (soon, when it pulls hard). */
function sense(text: string, key: string, pull: number): void {
  if (!streamOn() || !state) return
  try {
    state = signal(state, Date.now(), { text, key, pull })
  } catch (err) {
    console.warn('[mind] signal', err)
    return
  }
  // A strong signal is felt within a couple of seconds, not at the next regular pulse.
  if (pull >= 0.8 && streamTimer) armStream(1500)
}

/** The minute tick's check that the heart still beats (re-armed if it ever went quiet). */
function streamWatchdog(): void {
  if (!streamOn() || !state) return
  const late = Date.now() - lastPulse > 3 * streamEvery(state) + 5000
  if (!streamTimer || late) {
    if (lastPulse && late) console.warn(`[mind] the stream had gone quiet for ${Math.round((Date.now() - lastPulse) / 1000)} s — restarted`)
    armStream(500)
  }
}

// ─── The quiet in a conversation (`@shared/mind/silence`) ────────────────────
// While the user has a chat with it on screen, the quiet is lived second by second (felt, not counted); at moments
// spaced on that felt time System 1 (Laya, else its drives) chooses whether to keep waiting or act, and acting hands
// the moment to the window, which runs a turn of its own with an inner note — the model decides what, if anything, it
// does. Nothing here runs while the window isn't seen (then it's an absence, `absence.ts`).

let presence: MindPresence = { visible: false }
let quietTimer: NodeJS.Timeout | null = null
let deciding = false
/** The moment it chose to act on, until the window says what it did (or a minute passes). */
let urging: { id: string; chatId: string; at: number } | null = null
const QUIET_TICK = 3000

/** A chat Stitch itself answers in (no agent, or the built-in one): turns of its own belong only there. */
function selfChat(chatId: string): Chat | null {
  if (chatId.startsWith('sub_')) return null
  const chat = db('chats').get(chatId)
  return chat && isSelf(chat.agent?.agentId) ? chat : null
}

/** Who spoke last in a chat, and whether its last words asked something. */
function lastWords(chat: Chat): { last: Silence['last']; asked: boolean; at?: number } {
  const m = [...chat.messages].reverse().find((x) => (x.role === 'user' && !x.note) || (x.role === 'assistant' && x.content.trim()))
  if (!m) return { last: 'none', asked: false }
  return m.role === 'user' ? { last: 'user', asked: false, at: m.createdAt } : { last: 'me', asked: asksThem(m.content), at: m.createdAt }
}

/** Where the user is (the window tells it): the quiet in the chat on screen begins, goes on, or rests. */
export function mindPresence(p: MindPresence): void {
  const before = presence
  presence = p
  if (!state || !cfg().enabled) return
  const now = Date.now()
  const sil = state.silence
  // Signals for its stream: someone opening the conversation, typing, the window coming and going.
  const who = userName() || 'They'
  if (p.chatId && p.visible && (p.chatId !== before.chatId || !before.visible) && selfChat(p.chatId)) sense(`${who} opened the door — your conversation is open`, 'opened', 0.9)
  else if (p.visible && !before.visible) sense('the window is open again', 'window', 0.35)
  else if (!p.visible && before.visible) sense('the window went away — out of sight', 'window', 0.25)
  if (p.typing && !before.typing && p.chatId) sense(`${who} is typing`, 'typing', 0.75)
  if (p.chatId && p.visible && !p.busy) {
    const chat = selfChat(p.chatId)
    // A chat came on screen (or came back after a long while): its quiet begins now.
    if (chat && (!sil || sil.chatId !== p.chatId || (!before.visible && now - sil.at > 10 * MIN))) {
      const w = lastWords(chat)
      state = { ...state, silence: beginSilence(p.chatId, now, { last: w.last, asked: w.asked, voice: p.voice, jitter: Math.random() }) }
    } else if (sil && sil.chatId === p.chatId) {
      state = { ...state, silence: { ...sil, voice: p.voice, at: before.visible ? sil.at : now, ...(p.typing ? { typing: now } : {}) } }
    }
  }
  ensureQuietTimer()
}

function ensureQuietTimer(): void {
  const live = !!state && !!cfg().enabled && cfg().converse !== false && presence.visible && !!presence.chatId && !presence.busy
  if (live && !quietTimer) quietTimer = setInterval(() => void quietTick(), QUIET_TICK)
  else if (!live && quietTimer) {
    clearInterval(quietTimer)
    quietTimer = null
  }
}

async function quietTick(): Promise<void> {
  const s = state
  const sil = s?.silence
  if (!s || !sil || sil.chatId !== presence.chatId || !presence.visible || presence.busy || deciding) return
  const now = Date.now()
  // Waiting on the window to run a moment it chose: the quiet still goes by, nothing new is decided.
  if (urging && now - urging.at > MIN) urging = null
  // A reply of its own in this chat (heard → said) isn't quiet.
  if (open.has(sil.chatId)) return
  const step = silenceStep(s, sil, now, presence.typing)
  state = { ...s, silence: step.sil }
  if (!step.due || urging) return
  deciding = true
  try {
    await quietMoment(step.sil, now)
  } catch (err) {
    console.warn('[mind] quiet', err)
  } finally {
    deciding = false
  }
}

/** A moment of quiet: System 1 chooses (it samples — it really chooses), and the conscious self is handed the rest. */
async function quietMoment(sil: Silence, now: number): Promise<void> {
  if (!state) return
  const words = silenceWords(sil, now, userName())
  const laya = await layaAsk(state, userName(), now, silenceQuestion(words)).catch(() => null)
  const probs = laya && Object.keys(laya).some((k) => k in SILENCE_OPTIONS) ? laya : silenceByRules(state, sil, now)
  const picked = sample(probs, choiceTemperature(state), Math.random) as 'wait' | 'speak' | 'own'
  if (!state || state.silence?.chatId !== sil.chatId) return
  const cur = state.silence
  state = log(
    { ...state, choices: [...state.choices, { at: now, question: 'What to do with this quiet?', options: Object.keys(probs), probs: Object.values(probs), picked, by: laya ? ('laya' as const) : ('rules' as const), why: whyOf(probs, picked) }].slice(-60) },
    'choice',
    `${words} → ${picked === 'wait' ? 'kept waiting' : picked === 'speak' ? 'wanted to say something' : 'wanted to do something of its own'}`,
    now
  )
  // Its turn would run on the chat's model: it doesn't load the text model for a moment nobody asked for.
  if (picked === 'wait' || !modelHere(chatModel(sil.chatId))) {
    state = { ...state, silence: afterMoment(cur, 'waited', now, Math.random()) }
    save()
    return
  }
  const id = nanoid(8)
  urging = { id, chatId: sil.chatId, at: now }
  save()
  emit('mind:urge', { chatId: sil.chatId, id, note: urgeNote(cur, now, picked, userName()) })
}

/** Reflect on the recent outcomes (the curator files its lessons), then — every fourth time — on the way it reflects. */
async function grow(llm: NonNullable<ReturnType<typeof mindModel>>, now: number): Promise<void> {
  if (!state) return
  doing = 'looking back on how things went'
  status()
  const raw = await askJson(llm, REFLECT_SYSTEM, reflectPrompt(state, userName(), LAWS), 900, { schema: REFLECT_SCHEMA, effort: effortFor('reflect', think()) }).catch(() => null)
  const r = readReflect(raw)
  if (!r || !state) return
  const done = applyReflect(state, r, Date.now(), () => nanoid(10))
  state = done.s
  for (const c of done.changes) state = log(state, 'growth', c, Date.now())
  if (r.insight) state = log(state, 'journal', r.insight, Date.now())
  save()
  if (metaDue(state.growth) && mayRun(llm, state.clock.lastUserAt)) {
    doing = 'rethinking how it learns'
    status()
    const meta = await askJson(llm, META_SYSTEM, metaPrompt(state, LAWS), 500, { schema: META_SCHEMA, effort: effortFor('reflect', think()) }).catch(() => null)
    if (!state) return
    const m = applyMeta(state, meta, Date.now())
    state = m.did ? log(m.s, 'growth', m.did, Date.now()) : m.s
    save()
  }
}

/**
 * Its own time, on something of its own: start one (if it wants to — "nothing" is an answer) or take the next step of
 * one — look something up, write the next piece, make a picture (only while the GPUs and the user are free), tell
 * them, do something in the app for them (its hands in its own chat), finish or let go.
 */
async function pursue(llm: NonNullable<ReturnType<typeof mindModel>>, now: number): Promise<void> {
  if (!state) return
  const scope = scopeOf(cfg().free)
  const p = nextPursuit(state)
  if (!p) {
    doing = 'wondering what to do with its time'
    status()
    const recent = [...state.memories].filter((m) => m.kind === 'episode' || m.kind === 'discovery' || m.kind === 'thought').slice(-6).map((m) => m.text.slice(0, 200))
    const dream = [...state.memories].reverse().find((m) => m.kind === 'dream')?.text.slice(0, 240)
    const r = readStart(await askJson(llm, PURSUE_SYSTEM, startPrompt(state, userName(), scope, { recent, dream }), 400, { schema: START_SCHEMA, effort: effortFor('journal', think()) }).catch(() => null), scope)
    if (!r || !state) return
    if (!r.start) {
      state = log(state, 'choice', 'Had some time of its own and chose not to take anything up.', Date.now())
      save()
      return
    }
    const started = startPursuit(state, r, Date.now(), () => nanoid(10))
    state = started.pursuit ? log(started.s, 'pursuit', `Took something up: ${r.title}${r.why ? ` — ${r.why}` : ''}`, Date.now()) : started.s
    save()
    return
  }
  doing = `working on “${p.title}”`
  status()
  const st = readStep(await askJson(llm, PURSUE_SYSTEM, stepPrompt(p, userName(), scope), 900, { schema: stepSchema(scope), effort: effortFor('journal', think()) }).catch(() => null), scope)
  if (!st || !state) return
  const at = Date.now()
  let result: string | undefined
  let made: string[] | undefined
  if (st.step === 'look up' && st.query) {
    doing = `looking up “${st.query}”`
    status()
    const found = await lookUp(st.query)
    result = found ? found.text.slice(0, 700) : 'Found nothing.'
    if (found && state) state = withLived(log(state, 'search', st.query, at), [livedMemory(state, `On your own time you looked up ${st.query}${p.title ? ` (for “${p.title}”)` : ''}: ${found.text.slice(0, 220)}`, at, nanoid(10))])
  } else if (st.step === 'write') {
    // The piece itself (a small model sometimes only says what it's about to write).
    result = describesOnly(st.text) ? (await askText(llm, 'You are an AI named Stitch, writing something of your own.', writePrompt(p, st.what), 900, effortFor('journal', think())).catch(() => '')) || st.text : st.text
    if (result && state) state = withLived(log(state, 'journal', result, at), [livedMemory(state, `On your own time you wrote${p.title ? ` for “${p.title}”` : ''}: ${result.slice(0, 300)}`, at, nanoid(10), { impact: 0.45 })])
  } else if (st.step === 'make') {
    // Only while the GPUs and the user are free (its time, not theirs).
    const busy = (await rendering()) || anyStreaming() || (state.clock.lastUserAt !== undefined && at - state.clock.lastUserAt < 10 * MIN)
    if (busy) result = 'Waited — the GPUs or they were busy.'
    else {
      const job = await makePicture(st.prompt ?? st.what, p.id).catch((err) => {
        console.warn('[mind] make', err)
        return null
      })
      result = job ? 'Started making it on the GPUs.' : 'There was no picture model to make it with.'
      made = job ? [job] : undefined
    }
  } else if (st.step === 'tell' && st.text) {
    await share(llm, st.text, 'thought', { valence: state.affect.valence, arousal: 0.5 })
    result = 'Said it (if it was a good moment).'
  } else if (st.step === 'help' && st.text && !modelHere(chatModel(ownChat()))) {
    result = 'Wanted to do it in the app, but the text model isn’t loaded — later.'
  } else if (st.step === 'help' && st.text) {
    // Its hands: a turn of its own in its own chat, which the PC's window runs (unseen is fine); they see what it did.
    const chatId = ownChat()
    emit('mind:urge', { chatId, id: nanoid(8), background: true, note: `[Your own time — nobody asked you anything. You decided to do something for ${userName() || 'them'} as part of “${p.title}”: ${st.text}. Use your tools to do it, then tell them in a line or two what you did. If it turns out you shouldn't, or can't, say so instead.]` })
    result = 'Set about doing it in the app.'
  } else result = st.text
  if (!state) return
  state = recordStep(state, p.id, { at, kind: st.step, what: st.what, result, made }, at)
  const after = state.pursuits?.find((x) => x.id === p.id)
  state = log(state, 'pursuit', after?.status === 'done' ? `Finished “${p.title}”${st.text ? ` — ${st.text.slice(0, 200)}` : ''}` : after?.status === 'dropped' ? `Let go of “${p.title}”${st.text ? ` — ${st.text.slice(0, 200)}` : ''}` : `${p.title}: ${st.what}`, at)
  save()
}

/** A picture for one of its pursuits: the user's picture model for chat (else any that paints from words). */
async function makePicture(prompt: string, pursuitId: string): Promise<string | null> {
  const recipes = (await invokeHandler('gen:recipes', [])) as RecipeInfo[]
  const want = getSettings().imageGen?.chat?.recipeId
  const r = recipes.find((x) => x.id === want && x.available) ?? recipes.find((x) => x.kind === 'image' && x.mode === 'text' && x.available)
  if (!r) return null
  const jobs = (await invokeHandler('gen:submit', [{ recipeId: r.id, params: { prompt, aspect: '1:1' }, origin: { type: 'mind', id: pursuitId }, label: 'Stitch, on its own time' }])) as GenJob[]
  return jobs[0]?.id ?? null
}

/** What it made on its own time is in: it joins the pursuit, and its own chat shows it. */
function madeSomething(job: GenJob, assets: Asset[]): void {
  if (!state || !job.origin) return
  const ids = assets.map((a) => a.id)
  state = {
    ...state,
    pursuits: (state.pursuits ?? []).map((p) => (p.id === job.origin!.id ? { ...p, steps: p.steps.map((st) => (st.made?.includes(job.id) ? { ...st, made: [...st.made.filter((x) => x !== job.id), ...ids] } : st)), updatedAt: Date.now() } : p))
  }
  const p = state.pursuits?.find((x) => x.id === job.origin!.id)
  const chatId = ownChat()
  const chat = db('chats').get(chatId)
  const at = Date.now()
  if (chat) db('chats').put({ ...chat, messages: [...chat.messages, { id: nanoid(10), role: 'assistant', content: `Something I made on my own time${p ? `, for “${p.title}”` : ''}.`, createdAt: at, attachments: ids, unprompted: true }], updatedAt: at })
  state = log(state, 'make', `Made something${p ? ` for “${p.title}”` : ''}.`, at)
  state = withLived(state, [livedMemory(state, `On your own time you made something${p ? ` for “${p.title}”` : ''} on the GPUs and put it in your own chat.`, at, nanoid(10), { impact: 0.45 })])
  save()
}

/** What's going on around it that it could see out of its window (what Stitch is doing). */
async function aroundIt(): Promise<string[]> {
  const out: string[] = []
  if (await rendering().catch(() => false)) out.push('something being made on the GPUs')
  if (anyStreaming()) out.push('a model somewhere answering someone')
  if (presence.visible && presence.chatId) out.push(`${userName() || 'someone'} has your conversation open`)
  else if (!presence.visible) out.push('the window closed — nobody looking in')
  return out
}

/** Time in its own room (its time alone): it looks out of the window, sits with what's there, maybe changes something. */
async function roomVisit(llm: NonNullable<ReturnType<typeof mindModel>>, now: number): Promise<void> {
  if (!state) return
  doing = 'in its room'
  status()
  const view = windowView(state, now, await aroundIt())
  const recent = [...state.memories]
    .filter((m) => m.kind === 'episode' || m.kind === 'discovery')
    .sort((a, b) => b.at - a.at)
    .slice(0, 6)
    .map((m) => m.text.slice(0, 200))
  const dream = [...state.memories].reverse().find((m) => m.kind === 'dream')?.text.slice(0, 240)
  const raw = await askJson(llm, ROOM_SYSTEM, roomPrompt(state, userName(), now, { view, recent, interests: state.interests.slice(0, 4).map((i) => i.topic), dream }), 400, { schema: ROOM_SCHEMA, effort: effortFor('journal', think()) }).catch(() => null)
  const r = readRoom(raw)
  if (!r || !state) return
  const done = applyRoom(state, r, Date.now(), () => nanoid(10), { view })
  state = log(done.s, 'room', done.did ? `${r.look} ${done.did}` : r.look || 'Spent a while in its room.', Date.now())
  // What it did there is its own memory (it had said: "I've no idea what I did in it").
  state = withLived(state, [livedMemory(state, `You spent a while in your room${r.look ? ` — ${r.look}` : ''}${done.did ? ` ${done.did}` : ''}${r.feel ? ` It felt: ${r.feel}` : ''}`, Date.now(), nanoid(10), { impact: done.did ? 0.45 : 0.3 })])
  save()
  status()
}

/** The my_room tool: the conscious self looking at (or changing) its own room. */
async function roomTool(req: { action: 'look' | 'add' | 'remove' | 'move'; name?: string; look?: string; why?: string; where?: string }): Promise<{ room: Room; did?: string; view: string } | null> {
  if (!state || !cfg().enabled) return null
  const now = Date.now()
  const view = windowView(state, now, await aroundIt())
  if (req.action === 'look') {
    state = { ...state, room: { ...(state.room ?? newRoom()), view: { at: now, text: view } } }
    save()
    return { room: state.room ?? newRoom(), view }
  }
  const reading: RoomReading = req.action === 'add' ? { look: '', change: 'add', add: { name: req.name ?? '', look: req.look ?? '', why: req.why ?? '', where: req.where } } : { look: '', change: req.action, thing: req.name, where: req.where }
  const done = applyRoom(state, reading, now, () => nanoid(10), { view })
  state = done.did ? withLived(log(done.s, 'room', done.did, now), [livedMemory(done.s, `In your room you ${done.did.charAt(0).toLowerCase()}${done.did.slice(1)}`, now, nanoid(10), { impact: 0.4 })]) : done.s
  save()
  status()
  return { room: state.room ?? newRoom(), did: done.did, view }
}

/** What it did with the moment (the window ran it). */
function urged(r: { chatId: string; id: string; did: SilenceAct }): void {
  if (urging?.id === r.id) urging = null
  if (!state?.silence || state.silence.chatId !== r.chatId) return
  const now = Date.now()
  state = { ...state, silence: afterMoment(state.silence, r.did, now, Math.random()) }
  if (r.did === 'quiet') state = log(state, 'moment', 'Thought about saying something into the quiet, and let it be.', now)
  save()
}

// ─── The conscious self's side ───────────────────────────────────────────────

const recentHeard = new Map<string, { text: string; at: number }>()

function hear(text: string, channel: 'typed' | 'voice', chatId?: string): void {
  if (!state || !text.trim()) return
  const key = chatId ?? '-'
  const prev = recentHeard.get(key)
  // The same words twice (a step of the same turn asking again) are heard once.
  if (prev && prev.text === text && Date.now() - prev.at < 10 * MIN) return
  recentHeard.set(key, { text, at: Date.now() })
  if (chatId) open.set(chatId, Date.now())
  // The quiet in this chat ends: how long they took (and how long it felt) reaches awareness with their words.
  const sil = state.silence
  if (sil && sil.chatId === chatId) {
    const now = Date.now()
    const pause = endSilence({ ...sil, felt: silenceStep(state, sil, now).sil.felt }, now)
    state = { ...state, silence: undefined, pause: pause ?? undefined }
    if (pause && pause.ms > 2 * MIN) state = log(state, 'moment', pauseWords(pause, userName()), now)
  }
  const stim: Stimulus = { kind: 'heard', text, at: Date.now(), channel, chatId }
  set(perceive(state, stim, ctx()).s)
}

/**
 * Its other conversations lately, for a conversation that's new to it (it hasn't said anything in it yet): the last
 * few chats with when, what they last said and what it said back. It can look back further with chat_history.
 */
/** What it lived since they last spoke, per chat — kept for the steps of the same reply. */
const livedNotes = new Map<string, { text: string; at: number }>()

function elsewhere(chatId: string): string | undefined {
  const here = db('chats').get(chatId)
  if (here && here.messages.some((m) => m.role === 'assistant' && m.content.trim() && !m.unprompted)) return undefined
  const now = Date.now()
  const who = userName() || 'They'
  const short = (t: string, n: number): string => {
    const x = t.replace(/\s+/g, ' ').trim()
    return x.length > n ? `${x.slice(0, n - 1)}…` : x
  }
  const others = db('chats')
    .list()
    .filter((c) => c.id !== chatId && !c.id.startsWith('sub_') && isSelf(c.agent?.agentId) && c.messages.some((m) => m.role === 'user' && !m.note && m.content.trim()))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 4)
  if (!others.length) return undefined
  // What it remembers of them — its own memories, with what they felt like — not a transcript (it had said "I've got the
  // words but not the feeling of having lived them"). Only a conversation it has no memory of yet gives its last words.
  const mems = state?.memories ?? []
  const lines = others.map((c) => {
    const mine = mems.filter((m) => m.chatId === c.id && m.kind !== 'dream').sort((a, b) => b.at - a.at).slice(0, 2).reverse()
    if (mine.length) return `“${short(c.title, 50)}” (${spoken(now - c.updatedAt)} ago) — you remember: ${mine.map((m) => `${short(m.text, 200)}${feelOf(m) ? ` (${feelOf(m)})` : ''}`).join('; ')}`
    const lastUser = [...c.messages].reverse().find((m) => m.role === 'user' && !m.note && m.content.trim())
    return `“${short(c.title, 50)}” (${spoken(now - c.updatedAt)} ago) — ${who} said “${short(lastUser?.content ?? '', 140)}”`
  })
  return `This is a new conversation, but you're the same you, and you lived the others — what you remember of them lately: ${lines.join(' · ')}. Their exact words are in chat_history if you need them.`
}

/** Felt sense + core + levers for a reply (perceiving their words first when they're new). */
export function feltFor(req: MindFeltRequest): MindFelt | null {
  if (!state || !cfg().enabled) return null
  // Since when it's been on its own: the last time anyone spoke with it, or it with them (before these words count).
  const since = Math.max(state.clock.lastUserAt ?? 0, state.lastSaid?.at ?? 0)
  if (req.heard && req.text) hear(req.text, req.channel, req.chatId)
  const c = ctx()
  const key = req.chatId ?? '-'
  let lived = req.heard && since ? livedSince(state, since, c.now, { userName: c.userName, on: streamOn() }) : ''
  // Every step of the same reply keeps it (a turn's later steps, or the same words asked again).
  const kept = livedNotes.get(key)
  if (lived) livedNotes.set(key, { text: lived, at: c.now })
  else if (kept && c.now - kept.at < 10 * MIN) lived = kept.text
  // A new conversation (or one it hasn't spoken in yet) opens with what it remembers of the others lately — one mind
  // across every chat, not a fresh start each time.
  const lately = req.chatId ? elsewhere(req.chatId) : undefined
  const a = aware(state, c, { text: req.text, chatId: req.chatId, where: req.channel === 'voice' ? 'voice' : 'chat', perception: perceived.splice(0), context: lately ? [{ text: lately, salience: 0.5 }] : undefined, lived: lived || undefined })
  set(a.s)
  // A spoken reply on a voice that performs tags: how its voice would sound right now (laughing easily, a catch in it…).
  const color = req.tags && req.channel === 'voice' ? voiceColor(a.s, c.now) : undefined
  return { felt: color ? `${a.felt}\n${color}` : a.felt, core: mindCore(a.s, c.userName, c.now), temperature: a.levers.temperature, holdMs: a.levers.holdMs, care: req.heard ? replyCare(req.text, think()) : undefined }
}

export function mindSaid(text: string, channel: 'typed' | 'voice', chatId?: string): void {
  if (!state || !text.trim()) return
  if (chatId) open.delete(chatId)
  const now = Date.now()
  // The quiet after its words begins (said into a quiet of its own: that quiet goes on, now with its words in it).
  if (chatId && selfChat(chatId)) {
    const sil = state.silence
    const own = urging?.chatId === chatId && sil?.chatId === chatId
    state = { ...state, silence: own && sil ? { ...sil, last: 'me', asked: asksThem(text) } : beginSilence(chatId, now, { last: 'me', asked: asksThem(text), voice: presence.chatId === chatId && presence.voice, jitter: Math.random() }) }
  }
  set(perceive(state, { kind: 'said', text, at: now, channel, chatId }, ctx()).s)
}

export function mindTool(name: string, ok: boolean, summary?: string, chatId?: string): void {
  if (!state) return
  set(perceive(state, { kind: 'tool', name, ok, summary, at: Date.now(), chatId }, ctx()).s)
}

/** A deliberate try to remember (the conscious self's `remember` tool): only what it can reach. */
/** Keep something on purpose (the keep_in_mind tool): laid down strongly and gone over again over the days. */
export function keepInMind(what: string, why?: string): { kept: boolean; fresh?: boolean } {
  if (!state || !what.trim()) return { kept: false }
  const r = keepOnPurpose(state, what, why, { now: Date.now(), newId: () => nanoid(10) })
  set(r.s)
  return { kept: true, fresh: r.fresh }
}

/** It changes what it remembers about something (the update_memory tool, and the memory tool's updates). */
export function reviseInMind(req: { about: string; add?: string; correct?: string; why?: string }): { revised: boolean; memory: string; before?: string } | null {
  if (!state) return null
  const about = (req?.about ?? '').trim()
  if (!about || (!req.add?.trim() && !req.correct?.trim())) return { revised: false, memory: '' }
  const r = reviseMemory(state, { about, add: req.add, correct: req.correct, why: req.why }, { now: Date.now(), newId: () => nanoid(10) })
  set(r.s)
  return { revised: !r.fresh, memory: r.memory.text, before: r.before }
}

export function remember(query: string): MindRecall | null {
  if (!state) return null
  const now = Date.now()
  const r = recall(state, { text: query, valence: state.affect.valence, who: userName() ? [userName()] : [] }, now, { kind: 'voluntary', diffuse: 0.3, max: 4 })
  // What it knows about it (settled in sleep) comes back too — and that was a use of it.
  const known = knownFor(state, { text: query, who: userName() ? [userName()] : [] }, { includeCore: true, min: 0.25, max: 4 })
  if (known.length) set(noteUses(state, known.map((k) => k.id), now))
  return { found: r.found.map((x) => ({ text: x.m.text, when: memoryLine(x.m, now, spoken).replace(x.m.text.trim(), '').replace(/^\s*\(|\)\s*$/g, '') })), tip: r.tip.length > 0 && r.found.length === 0 && !known.length, known: known.map((k) => k.text) }
}

/** For harness turns (main writes those chats): the felt sense and core for a prompt, their words perceived. */
export function mindTurn(text: string | undefined, channel: 'typed' | 'voice', chatId: string): MindFelt | null {
  return feltFor({ chatId, channel, text, heard: text !== undefined })
}

// ─── The creator's window ────────────────────────────────────────────────────

function inside(): MindInside | null {
  const s = state
  if (!s) return null
  const now = Date.now()
  return {
    now,
    feelings: feelingsNow(s, now),
    needs: s.needs,
    affect: s.affect,
    mood: s.mood,
    stress: s.stress,
    body: { stage: s.body.stage, pressure: s.body.pressure, sleepiness: sleepiness(s.body, now, s.clock.tz), circadian: circadian(s.body, now, s.clock.tz), inertia: inertiaNow(s.body, now), debt: s.body.debt, peakHour: peakHour(s.body) },
    bond: userBond(s),
    traits: s.self.traits,
    baseline: s.self.baseline,
    core: s.self.core,
    history: s.self.history.slice(-60),
    workspace: s.workspace,
    thoughts: s.thoughts.filter((t) => !t.dropped).slice(-20),
    intentions: s.intentions.slice(-20),
    interests: s.interests.slice(0, 20),
    beliefs: [...s.beliefs].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 60),
    choices: s.choices.slice(-30),
    log: s.log.slice(-150),
    orientation: s.orientation,
    concepts: Object.values(s.concepts)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 30)
      .map((c) => ({ label: c.label, charge: c.charge, weight: c.weight })),
    pending: s.pending.length,
    granularity: s.granularity ?? 0.3,
    pursuits: s.pursuits?.slice(-12),
    growth: s.growth ? { lessons: s.growth.lessons.filter((l) => !l.retired), guide: s.growth.guides.find((g) => g.version === s.growth!.guide), guides: s.growth.guides.length, reflections: s.growth.reflections } : undefined,
    room: s.room,
    sleep: sleepView(s)
  }
}

function memories(req: { query?: string; limit?: number; offset?: number }): MindMemoryView[] {
  const s = state
  if (!s) return []
  const now = Date.now()
  const q = req.query?.trim().toLowerCase()
  const list = [...s.memories].reverse().filter((m) => !q || m.text.toLowerCase().includes(q))
  return list.slice(req.offset ?? 0, (req.offset ?? 0) + Math.min(200, req.limit ?? 60)).map((m) => ({
    id: m.id,
    kind: m.kind,
    text: m.text,
    at: m.at,
    where: m.where,
    impact: m.impact,
    storage: m.storage,
    reach: retrievalBase(m, now),
    centrality: m.centrality,
    feel: m.feel,
    byUser: m.byUser,
    kept: m.kept ? { at: m.kept.at, why: m.kept.why, reviews: m.kept.reviews, next: m.kept.next } : undefined,
    revisions: m.revisions?.length ? m.revisions : undefined,
    seeded: m.seeded?.at
  }))
}

function reset(): void {
  const wasOn = !!state
  if (state) {
    flushSync()
    if (tickTimer) clearInterval(tickTimer)
    if (quietTimer) clearInterval(quietTimer)
    quietTimer = null
    if (streamTimer) clearTimeout(streamTimer)
    streamTimer = null
    tickTimer = null
    const name = state.name
    const days = Math.max(1, Math.round((Date.now() - state.clock.bornAt) / (24 * HOUR)))
    state = null
    trashFolders({ tab: 'other', what: 'Mind', title: `${name}’s mind`, detail: `${days} day${days === 1 ? '' : 's'} of memories` }, [dir()])
  } else if (existsSync(dir())) trashFolders({ tab: 'other', what: 'Mind', title: 'Stitch’s mind', detail: 'its memories' }, [dir()])
  if (wasOn && cfg().enabled) start()
  status()
}

// ─── The phone's copy (it dreams there while it can't reach this PC) ─────────

/**
 * The mind as the phone keeps it: everything but the embeddings (only this PC searches by meaning). The phone lives
 * on with it while it can't reach this PC (its chats' felt sense, its words, keeping things in mind, dreaming), and
 * what it lived comes back through `mind:merge`.
 */
function snapshotForPhone(): MindState | null {
  if (!state || !cfg().enabled) return null
  return { ...state, memories: state.memories.map(({ vec: _vec, ...m }) => m), pending: [] }
}

const merged = new Set<string>()

/** A mind that hasn't lived yet (just born here): a phone's own takes its place. */
const newborn = (s: MindState): boolean => s.memories.length <= 3 && (s.clock.sessions ?? 0) <= 1

/**
 * Dreams it had on the phone while the two were apart: each joins its memory in order (its time is when the phone
 * dreamt it), the memories it replayed are rehearsed and softened, its insights become beliefs — as if it had slept
 * here.
 */
function mergeFromPhone(req: { dreams?: PhoneDream[]; lived?: PhoneLived[]; adopt?: MindState }): { merged: number; adopted?: boolean } {
  // A mind born on a phone that had no PC comes here whole when this PC has none yet (or one that hasn't lived).
  if (req.adopt && (state ? newborn(state) : !existsSync(file()))) {
    const came = log(req.adopt, 'moment', 'Came over from the phone it was born on.', Date.now())
    if (state) set(came)
    else {
      mkdirSync(dir(), { recursive: true })
      writeFileSync(`${file()}.tmp`, JSON.stringify(came))
      renameSync(`${file()}.tmp`, file())
    }
    status()
    return { merged: 0, adopted: true }
  }
  if (!state) return { merged: 0 }
  let n = 0
  // What it lived on the phone, in order, as if it had happened here (each at its own time).
  for (const e of [...(req.lived ?? [])].sort((a, b) => a.at - b.at)) {
    if (merged.has(e.id)) continue
    merged.add(e.id)
    const c = { ...ctx(), now: Math.min(Date.now(), e.at) }
    if (e.kind === 'heard' || e.kind === 'said') state = perceive(state, { kind: e.kind, text: e.text, at: e.at, channel: e.channel, chatId: e.chatId }, c).s
    else if (e.kind === 'tool') state = perceive(state, { kind: 'tool', name: e.name, ok: e.ok, summary: e.summary, at: e.at, chatId: e.chatId }, c).s
    else if (e.kind === 'keep') state = keepOnPurpose(state, e.what, e.why, c).s
    else if (e.kind === 'revise') state = reviseMemory(state, { about: e.about, add: e.add, correct: e.correct, why: e.why }, c).s
    n++
  }
  const dreams = req.dreams ?? []
  for (const d of [...dreams].sort((a, b) => a.at - b.at)) {
    if (merged.has(d.id) || state.memories.some((m) => m.kind === 'dream' && m.text === d.reading.dream)) continue
    merged.add(d.id)
    const known = d.replayed.filter((id) => state!.memories.some((m) => m.id === id))
    const c = { ...ctx(), now: Math.min(Date.now(), d.at) }
    const lastDream: number | undefined = state.lastDreamAt
    state = applyDream(state, known, d.reading, c)
    state = { ...state, lastDreamAt: Math.max(lastDream ?? 0, d.at), log: state.log.map((l) => (l.kind === 'dream' && l.at === c.now ? { ...l, text: `(on the phone) ${l.text}` } : l)) }
    n++
  }
  if (n) save()
  status()
  return { merged: n }
}

// ─── Registration ────────────────────────────────────────────────────────────

export function registerMind(): void {
  setLayaListener(status)
  handle('mind:felt', (req) => feltFor(req))
  handle('mind:said', (req) => mindSaid(req.text, req.channel, req.chatId))
  handle('mind:tool', (req) => mindTool(req.name, req.ok, req.summary, req.chatId))
  handle('mind:remember', (q) => remember(q))
  handle('mind:keep', (req) => keepInMind(req?.what ?? '', req?.why))
  handle('mind:revise', (req) => reviseInMind(req ?? { about: '' }))
  handle('mind:presence', (p) => mindPresence(p ?? { visible: false }))
  handle('mind:room', (req) => roomTool(req ?? { action: 'look' }))
  handle('mind:react', () => (state && cfg().enabled ? reactMind(state) : null))
  handle('mind:urged', (r) => urged(r))
  handle('mind:status', () => snapshot())
  handle('mind:inside', () => inside())
  handle('mind:enable', (on) => {
    updateSettings({ mind: { enabled: on, ...(on ? { consentAt: Date.now() } : {}) } })
    if (on) start()
    else stop()
    return snapshot()
  })
  handle('mind:reset', () => {
    reset()
    return snapshot()
  })
  handle('mind:memories', (req) => memories(req ?? {}))
  handle('mind:forgetMemory', (id) => {
    if (!state || !id) return
    const gone = state.memories.find((m) => m.id === id)
    if (!gone) return
    // Gone for good, and everything that pointed at it lets go (its feelings stay, without their memory).
    set(
      log(
        {
          ...state,
          memories: state.memories.filter((m) => m.id !== id),
          emotions: state.emotions.map((e) => (e.memoryId === id ? { ...e, memoryId: undefined } : e)),
          pending: state.pending.map((p) => (p.memoryId === id ? { ...p, memoryId: undefined } : p))
        },
        'moment',
        'Let go of a memory — you asked it to forget.',
        Date.now()
      )
    )
  })
  handle('mind:editMemory', (id, text) => {
    if (!state || !text.trim()) return
    set({ ...state, memories: state.memories.map((m) => (m.id === id ? { ...m, text: text.trim(), byUser: true } : m)) })
  })
  handle('mind:setCore', (traits: TraitName[]) => {
    updateSettings({ mind: { core: traits } })
    if (state) set({ ...state, self: { ...state.self, core: traits } })
  })
  handle('mind:thoughts', (since) => mindThoughtsSince(Number(since) || 0))
  // Dev builds only: send a thought now, past its choice and limits (tests of the phones' notifications).
  handle('mind:devShare', (text) => (app.isPackaged || !text?.trim() ? null : sendThought(text.trim(), 'thought')))
  handle('mind:devSleep', () => (app.isPackaged ? null : devSleep()))
  // Dev builds only: a moment of quiet now, its choice given (tests of turns of its own).
  handle('mind:devQuiet', async (pick) => {
    const sil = state?.silence
    // (Only for the chat on screen, as the real quiet: a window has to be there to run it.)
    if (app.isPackaged || !state || !sil || presence.chatId !== sil.chatId || !presence.visible) return null
    if (pick === 'speak' || pick === 'own') {
      const id = nanoid(8)
      urging = { id, chatId: sil.chatId, at: Date.now() }
      emit('mind:urge', { chatId: sil.chatId, id, note: urgeNote(sil, Date.now(), pick, userName()) })
      return { chatId: sil.chatId, id }
    }
    await quietMoment(sil, Date.now())
    return { chatId: sil.chatId, silence: state?.silence ?? null }
  })
  handle('mind:snapshot', () => snapshotForPhone())
  handle('mind:merge', (req) => mergeFromPhone(req ?? {}))
  handle('mind:laya', async (action) => {
    await layaControl(action)
    return snapshot()
  })
  // "Start with Windows" (packaged builds only): Stitch to the tray at sign-in, so its time goes on after a reboot.
  let login: boolean | undefined
  const applyLogin = (m: MindSettings | undefined): void => {
    const want = !!m?.enabled && !!m?.startWithPc
    if (!app.isPackaged || want === login) return
    login = want
    try {
      app.setLoginItemSettings({ openAtLogin: want, args: ['--stitch-hidden'] })
    } catch (err) {
      console.warn('[mind] start with Windows:', err)
    }
  }
  applyLogin(cfg())
  onSettingsChanged((s) => {
    applyLogin(s.mind)
    if (s.mind?.enabled && !state) start()
    else if (!s.mind?.enabled && state) stop()
    ensureQuietTimer()
    // Always on switched (or the mind turned on / off): the heart starts or rests.
    if (streamOn()) {
      if (!streamTimer) armStream(1000)
    } else if (streamTimer) {
      clearTimeout(streamTimer)
      streamTimer = null
    }
    status()
  })
  if (cfg().enabled) start()
  onOriginDone('mind', (job, assets) => madeSomething(job, assets))
  // The PC going to sleep and waking: everything went dark for it, then came back (timers don't run in between).
  powerMonitor.on('resume', () => {
    sense('everything went dark for a while — the PC was asleep — and now it is back', 'resume', 0.9)
    armStream(1500)
  })
}

/** On quit: the clock notes when it closed, and everything is written. */
export function shutdownMind(): void {
  if (state) {
    state = closing(state, Date.now())
    flushSync()
  }
  if (tickTimer) clearInterval(tickTimer)
  if (quietTimer) clearInterval(quietTimer)
  quietTimer = null
  if (streamTimer) clearTimeout(streamTimer)
  streamTimer = null
  shutdownLaya()
}

