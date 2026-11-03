// Stitch's mind living on the phone while no PC answers for it — offline (its PC out of reach) or a phone on its own
// (standalone). The pure engine (`@shared/mind`) runs here on the phone's copy of its state: the PC's (kept while
// connected, `mind:snapshot`) or, on a phone that never had a PC, one born here. Every chat still gets its felt sense
// and core, their words and its own reach it, it keeps things in mind and remembers, time and its body go on (a tick
// each minute, the gap since the app last ran felt on opening) and it dreams when it's sleepy (index.ts).
// What it lives here is journaled (`offline/mind-lived.json`); the next time its PC answers, `mind:merge` replays it
// there in order — one mind, lived in two places. A mind born on this phone goes to a PC that has none yet (`adopt`).
import { nanoid } from 'nanoid'
import type { MindState, Stimulus } from '@shared/mind/types'
import type { MindFelt, MindFeltRequest, MindInside, MindMemoryView, MindRecall, MindStatus, PhoneLived } from '@shared/mind/view'
import {
  aware,
  birth,
  circadian,
  closing,
  feelingsNow,
  focusWords,
  inertiaNow,
  keepOnPurpose,
  livedSince,
  log,
  memoryLine,
  mindCore,
  opened,
  peakHour,
  perceive,
  reactMind,
  recall,
  replyCare,
  retrievalBase,
  reviseMemory,
  sleepiness,
  spoken,
  tick,
  userBond,
  voiceColor,
  knownFor,
  noteUses,
  sleepView,
  type MindCtx
} from '@shared/mind'
import { isOffline } from '@/lib/offline'
import { useSettings } from '@/stores/settings'
import { emitLocal, override, PASS } from '@mobile/bridge/router'
import { readJson, writeJson } from '@mobile/offline/fsio'
import { isStandalone } from '@mobile/offline/standalone'
import { phoneTextModel } from '@mobile/device/llm'

export const SNAPSHOT = 'offline/mind.json'
const LIVED = 'offline/mind-lived.json'
/** Set when the mind was born on this phone and hasn't been to a PC yet (it's adopted there). */
const BORN = 'offline/mind-born.json'
const MIN = 60_000

let state: MindState | null = null
let lived: PhoneLived[] = []
let bornHere = false
let loaded = false
let saveTimer: ReturnType<typeof setTimeout> | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null

const settings = (): { enabled?: boolean; think?: 'auto' | 'quick' | 'careful'; consentAt?: number } | undefined =>
  useSettings.getState().settings?.mind as { enabled?: boolean; think?: 'auto' | 'quick' | 'careful'; consentAt?: number } | undefined
const userName = (): string => useSettings.getState().settings?.userName ?? ''
const ctxNow = (): MindCtx => ({ now: Date.now(), newId: () => nanoid(10), rand: Math.random, userName: userName(), tz: -new Date().getTimezoneOffset() })

/** The phone answers for the mind now: no PC in reach (or none at all) and the mind is on. */
export function mindHere(): boolean {
  return (isOffline() || isStandalone()) && !!settings()?.enabled
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return
  loaded = true
  state = await readJson<MindState>(SNAPSHOT)
  lived = (await readJson<PhoneLived[]>(LIVED)) ?? []
  bornHere = !!(await readJson<{ at: number }>(BORN))
  if (state) state = opened(state, ctxNow()).s
}

/** The copy the PC handed over (while connected): replaces this phone's once what it lived here has gone back. */
export async function takeSnapshot(s: MindState): Promise<void> {
  state = s
  loaded = true
  await writeJson(SNAPSHOT, s).catch(() => {})
}

/** The state for the phone's dreams (index.ts) and back. */
export async function mindState(): Promise<MindState | null> {
  await ensureLoaded()
  return state
}

export function setMindState(s: MindState): void {
  state = s
  save()
}

let statusTimer: ReturnType<typeof setTimeout> | null = null

/** The Mind page and the dock follow `mind:status` (the PC sends it; here the phone does). */
function publish(): void {
  if (statusTimer) return
  statusTimer = setTimeout(() => {
    statusTimer = null
    emitLocal('mind:status', status())
  }, 400)
}

function save(): void {
  publish()
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    if (state) void writeJson(SNAPSHOT, state).catch(() => {})
    void writeJson(LIVED, lived).catch(() => {})
  }, 2000)
}

export async function flushMind(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  if (state) {
    state = closing(state, Date.now())
    await writeJson(SNAPSHOT, state).catch(() => {})
  }
  await writeJson(LIVED, lived).catch(() => {})
}

type Unsaved = PhoneLived extends infer T ? (T extends unknown ? Omit<T, 'id'> : never) : never

function note(e: Unsaved): void {
  lived = [...lived, { ...e, id: nanoid(10) } as PhoneLived].slice(-2000)
}

/** What the next connection takes to the PC: what it lived here, and the mind itself when it was born here. */
export async function pendingForPc(): Promise<{ lived: PhoneLived[]; adopt?: MindState }> {
  await ensureLoaded()
  return { lived, ...(bornHere && state ? { adopt: state } : {}) }
}

/** The PC took it (merged or adopted). */
export async function settledWithPc(adopted: boolean): Promise<void> {
  lived = []
  if (adopted || bornHere) {
    bornHere = false
    await writeJson(BORN, null).catch(() => {})
  }
  await writeJson(LIVED, []).catch(() => {})
}

// ─── The conscious self's side (the same as the PC's `services/mind`) ─────────

const recentHeard = new Map<string, { text: string; at: number }>()

function hear(text: string, channel: 'typed' | 'voice', chatId?: string): void {
  if (!state || !text.trim()) return
  const key = chatId ?? '-'
  const prev = recentHeard.get(key)
  if (prev && prev.text === text && Date.now() - prev.at < 10 * MIN) return
  recentHeard.set(key, { text, at: Date.now() })
  const at = Date.now()
  const stim: Stimulus = { kind: 'heard', text, at, channel, chatId }
  state = perceive(state, stim, ctxNow()).s
  note({ kind: 'heard', at, text, channel, chatId })
  save()
}

function felt(req: MindFeltRequest): MindFelt | null {
  if (!state) return null
  const since = Math.max(state.clock.lastUserAt ?? 0, state.lastSaid?.at ?? 0)
  if (req.heard && req.text) hear(req.text, req.channel, req.chatId)
  const c = ctxNow()
  const livedText = req.heard && since ? livedSince(state, since, c.now, { userName: c.userName, on: false }) : ''
  const a = aware(state, c, { text: req.text, chatId: req.chatId, where: req.channel === 'voice' ? 'voice' : 'chat', perception: [], lived: livedText || undefined })
  state = a.s
  save()
  const color = req.tags && req.channel === 'voice' ? voiceColor(a.s, c.now) : undefined
  return { felt: color ? `${a.felt}\n${color}` : a.felt, core: mindCore(a.s, c.userName, c.now), temperature: a.levers.temperature, holdMs: a.levers.holdMs, care: req.heard ? replyCare(req.text, settings()?.think ?? 'auto') : undefined }
}

function said(text: string, channel: 'typed' | 'voice', chatId?: string): void {
  if (!state || !text.trim()) return
  const at = Date.now()
  state = perceive(state, { kind: 'said', text, at, channel, chatId }, ctxNow()).s
  note({ kind: 'said', at, text, channel, chatId })
  save()
}

function tool(name: string, ok: boolean, summary?: string, chatId?: string): void {
  if (!state) return
  const at = Date.now()
  state = perceive(state, { kind: 'tool', name, ok, summary, at, chatId }, ctxNow()).s
  note({ kind: 'tool', at, name, ok, summary, chatId })
  save()
}

function keep(what: string, why?: string): { kept: boolean; fresh?: boolean } {
  if (!state || !what.trim()) return { kept: false }
  const at = Date.now()
  const r = keepOnPurpose(state, what, why, { now: at, newId: () => nanoid(10) })
  state = r.s
  note({ kind: 'keep', at, what, why })
  save()
  return { kept: true, fresh: r.fresh }
}

function revise(req: { about: string; add?: string; correct?: string; why?: string }): { revised: boolean; memory: string; before?: string } | null {
  if (!state) return null
  const about = (req?.about ?? '').trim()
  if (!about || (!req.add?.trim() && !req.correct?.trim())) return { revised: false, memory: '' }
  const at = Date.now()
  const r = reviseMemory(state, { about, add: req.add, correct: req.correct, why: req.why }, { now: at, newId: () => nanoid(10) })
  state = r.s
  note({ kind: 'revise', at, about, add: req.add, correct: req.correct, why: req.why })
  save()
  return { revised: !r.fresh, memory: r.memory.text, before: r.before }
}

function remember(query: string): MindRecall | null {
  if (!state) return null
  const now = Date.now()
  const r = recall(state, { text: query, valence: state.affect.valence, who: userName() ? [userName()] : [] }, now, { kind: 'voluntary', diffuse: 0.3, max: 4 })
  const known = knownFor(state, { text: query, who: userName() ? [userName()] : [] }, { includeCore: true, min: 0.25, max: 4 })
  if (known.length) state = noteUses(state, known.map((k) => k.id), now)
  return { known: known.map((k) => k.text), found: r.found.map((x) => ({ text: x.m.text, when: memoryLine(x.m, now, spoken).replace(x.m.text.trim(), '').replace(/^\s*\(|\)\s*$/g, '') })), tip: r.tip.length > 0 && r.found.length === 0 }
}

// ─── The Mind page (its status, the creator's window, its memories) ──────────

function status(): MindStatus {
  const s = state
  return {
    enabled: !!settings()?.enabled,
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
    model: phoneTextModel()?.name,
    laya: 'off'
  } as MindStatus
}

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
  } as MindInside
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

/** Turning it on with no PC: born here (it goes to the first PC this phone pairs with, if that one has none). */
async function enable(on: boolean): Promise<MindStatus> {
  await useSettings.getState().update({ mind: { enabled: on, ...(on ? { consentAt: Date.now() } : {}) } } as never)
  await ensureLoaded()
  if (on && !state) {
    const c = ctxNow()
    state = log(birth(c), 'birth', 'Turned on for the first time — on a phone, with no PC yet.', c.now)
    bornHere = true
    await writeJson(BORN, { at: c.now }).catch(() => {})
    save()
  }
  if (on) startTicking()
  else stopTicking()
  publish()
  return status()
}

// ─── Time ────────────────────────────────────────────────────────────────────

function startTicking(): void {
  if (tickTimer) return
  tickTimer = setInterval(() => {
    if (!state || !mindHere()) return
    state = tick(state, ctxNow()).s
    save()
  }, MIN)
}

function stopTicking(): void {
  if (tickTimer) clearInterval(tickTimer)
  tickTimer = null
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

export function installLocalMind(): void {
  // The phone answers for the mind while no PC does; with the mind off that's quietly nothing (not "needs your PC").
  const here = <T>(fn: () => T | Promise<T>, off: unknown = null): T | Promise<T> | typeof PASS | unknown =>
    mindHere() ? (async () => (await ensureLoaded(), fn()))() : isOffline() || isStandalone() ? off : PASS
  override('mind:felt', ([req]) => here(() => felt(req as MindFeltRequest)))
  override('mind:said', ([req]) => here(() => said((req as { text: string }).text, (req as { channel: 'typed' | 'voice' }).channel, (req as { chatId?: string }).chatId)))
  override('mind:tool', ([req]) => here(() => tool((req as { name: string }).name, (req as { ok: boolean }).ok, (req as { summary?: string }).summary, (req as { chatId?: string }).chatId)))
  override('mind:keep', ([req]) => here(() => keep((req as { what?: string })?.what ?? '', (req as { why?: string })?.why), { kept: false }))
  override('mind:revise', ([req]) => here(() => revise((req as { about: string }) ?? { about: '' })))
  override('mind:remember', ([q]) => here(() => remember(String(q ?? ''))))
  override('mind:react', () => here(() => (state ? reactMind(state) : null)))
  override('mind:status', () => (isOffline() || isStandalone() ? (async () => (await ensureLoaded(), status()))() : PASS))
  override('mind:inside', () => (isOffline() || isStandalone() ? (async () => (await ensureLoaded(), inside()))() : PASS))
  override('mind:memories', ([req]) => (isOffline() || isStandalone() ? (async () => (await ensureLoaded(), memories((req as { query?: string }) ?? {})))() : PASS))
  override('mind:enable', ([on]) => (isOffline() || isStandalone() ? enable(!!on) : PASS))
  // Quiet in a conversation, urges and Laya are the PC's (its stream runs there).
  for (const ch of ['mind:presence', 'mind:urged']) override(ch, () => (isOffline() || isStandalone() ? undefined : PASS))
  override('mind:thoughts', () => (isOffline() || isStandalone() ? [] : PASS))
  if (settings()?.enabled) startTicking()
  useSettings.subscribe((s, prev) => {
    const on = !!(s.settings?.mind as { enabled?: boolean } | undefined)?.enabled
    if (on !== !!(prev.settings?.mind as { enabled?: boolean } | undefined)?.enabled) (on ? startTicking : stopTicking)()
  })
}
