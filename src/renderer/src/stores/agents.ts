// Agents in the renderer: the harness engines' status (DeepSeek Harness, Hermes Agent, the MCP endpoint), live
// harness turns per chat (`agents:live` — streamed text and thinking, the plan, context use, permission prompts), and
// which agent / engine a chat runs with. Main writes every committed step of a harness turn into the chat doc; this
// store only holds what hasn't landed there yet.
import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { AgentDef, AgentEngine, AgentLiveEvent, AgentPermissionRequest, AgentPlanEntry, AgentsStatus, HarnessId, HarnessStatus } from '@shared/agents'
import { HARNESS_NAME } from '@shared/agents'
import { harnessEffortSupport, type EffortSupport } from '@shared/llm-params'
import { DIRECTOR_INSTRUCTIONS } from '@shared/production'
import type { Chat, ChatMessage, ID } from '@shared/types'
import { errorText, invoke, on } from '@/lib/api'
import { modelLabel } from '@/lib/llm'
import { isOffline, useOffline } from '@/lib/offline'
import { db, loadCollection, useCollection, useDoc } from './db'
import { toast } from './toast'

// ─── Live harness turns ──────────────────────────────────────────────────────

export interface AgentRun {
  /** The `agents:send` turn this is (unknown for a moment after the renderer starts one). */
  turn?: string
  running: boolean
  /** The reply being written right now. */
  messageId?: ID
  /** Streamed reply text per message (whole text so far) — overlays the chat doc's (throttled) copy while running. */
  text: Record<ID, string>
  /** Streamed thinking per message (whole text so far). */
  thought: Record<ID, string>
  /** Messages in the order they started streaming (replies the chat doc doesn't have yet are shown in this order). */
  order: ID[]
  plan?: AgentPlanEntry[]
  usage?: { used?: number; size?: number }
  /** Permission prompts waiting for an answer. */
  permissions: AgentPermissionRequest[]
  error?: string
  stopReason?: string
  startedAt: number
}

interface AgentsState {
  status?: AgentsStatus
  statusError?: string
  statusLoading: boolean
  /** Harnesses being started from the UI (to learn their models). */
  starting: Partial<Record<HarnessId, boolean>>
  /** Why the last start of a harness failed. */
  startError: Partial<Record<HarnessId, string>>
  runs: Record<ID, AgentRun>
}

export const useAgents = create<AgentsState>(() => ({ statusLoading: false, starting: {}, startError: {}, runs: {} }))

const emptyRun = (running: boolean, turn?: string): AgentRun => ({ turn, running, text: {}, thought: {}, order: [], permissions: [], startedAt: Date.now() })

type RunEnd = { error?: string; stopReason?: string }
const waiters = new Map<ID, ((r: RunEnd) => void)[]>()

function settle(chatId: ID, r: RunEnd): void {
  const list = waiters.get(chatId)
  waiters.delete(chatId)
  for (const w of list ?? []) w(r)
}

/** Turns that are over for a chat: a cancelled turn's last events can arrive after the next one began. */
const staleTurns = new Map<ID, Set<string>>()
function markStale(chatId: ID, turn: string | undefined): void {
  if (!turn) return
  const set = staleTurns.get(chatId) ?? new Set<string>()
  set.add(turn)
  if (set.size > 20) set.delete(set.values().next().value as string)
  staleTurns.set(chatId, set)
}

const withMessage = (run: AgentRun, id: ID): Pick<AgentRun, 'messageId' | 'order'> => ({ messageId: id, order: run.order.includes(id) ? run.order : [...run.order, id] })

function apply(e: AgentLiveEvent): void {
  if (staleTurns.get(e.chatId)?.has(e.turn)) return
  const prev = useAgents.getState().runs[e.chatId]
  // Streamed events open a turn the renderer didn't start itself (voice chat, the phone, another window); plan / usage /
  // end events only update the turn they belong to.
  const opens = e.type === 'start' || e.type === 'text' || e.type === 'thought' || e.type === 'permission'
  let cur: AgentRun
  if (prev && (prev.turn === e.turn || (!prev.turn && prev.running))) cur = { ...prev, turn: e.turn }
  else if (opens) {
    markStale(e.chatId, prev?.turn)
    cur = emptyRun(true, e.turn)
  } else return
  let next: AgentRun
  switch (e.type) {
    case 'start':
      next = { ...cur, running: true, error: undefined, ...withMessage(cur, e.messageId) }
      break
    // Both carry the message's whole text so far.
    case 'text':
      next = { ...cur, running: true, ...withMessage(cur, e.messageId), text: { ...cur.text, [e.messageId]: e.text } }
      break
    case 'thought':
      next = { ...cur, running: true, ...withMessage(cur, e.messageId), thought: { ...cur.thought, [e.messageId]: e.text } }
      break
    case 'plan':
      next = { ...cur, plan: e.entries }
      break
    case 'usage':
      next = { ...cur, usage: { used: e.used ?? cur.usage?.used, size: e.size ?? cur.usage?.size } }
      break
    case 'permission':
      next = { ...cur, permissions: [...cur.permissions.filter((p) => p.requestId !== e.request.requestId), e.request] }
      break
    case 'permission-done':
      next = { ...cur, permissions: cur.permissions.filter((p) => p.requestId !== e.requestId) }
      break
    case 'done':
      next = { ...cur, running: false, permissions: [], stopReason: e.stopReason }
      break
    case 'error':
      next = { ...cur, running: false, permissions: [], error: e.message }
      break
  }
  useAgents.setState((s) => ({ runs: { ...s.runs, [e.chatId]: next } }))
  if (e.type === 'done') settle(e.chatId, { stopReason: e.stopReason })
  if (e.type === 'error') settle(e.chatId, { error: e.message })
}

/** A harness turn this renderer is starting (clears what the last turn streamed; its late events are ignored). */
export function beginRun(chatId: ID): void {
  markStale(chatId, useAgents.getState().runs[chatId]?.turn)
  useAgents.setState((s) => ({ runs: { ...s.runs, [chatId]: emptyRun(true) } }))
}

/** `agents:send` answered with the turn it started. */
export function setRunTurn(chatId: ID, turn: string): void {
  const run = useAgents.getState().runs[chatId]
  if (!run || run.turn === turn) return
  if (run.turn) markStale(chatId, run.turn)
  useAgents.setState((s) => ({ runs: { ...s.runs, [chatId]: { ...run, turn } } }))
}

/** Resolves when the chat's harness turn ends (`done` / `error` on `agents:live`). */
export function waitRunEnd(chatId: ID): Promise<RunEnd> {
  return new Promise((resolve) => waiters.set(chatId, [...(waiters.get(chatId) ?? []), resolve]))
}

/** The turn couldn't start (or main went away): end it here. */
export function failRun(chatId: ID, message: string): void {
  const run = useAgents.getState().runs[chatId]
  if (run?.turn) markStale(chatId, run.turn)
  useAgents.setState((s) => ({ runs: { ...s.runs, [chatId]: { ...(run ?? emptyRun(false)), running: false, permissions: [], error: message } } }))
  settle(chatId, { error: message })
}

/**
 * The chat's messages with the live turn on top: streamed text / thinking overlay the doc's (throttled) copy while the
 * turn runs, replies the doc doesn't have yet are appended, and a running turn with nothing streamed yet gets an empty
 * reply (the transcript's "thinking" dots).
 */
export function withLive(messages: ChatMessage[], run: AgentRun | undefined): ChatMessage[] {
  if (!run) return messages
  const has = new Set(messages.map((m) => m.id))
  const out = messages.map((m) => {
    const text = run.text[m.id]
    const thought = run.thought[m.id]
    if (text === undefined && thought === undefined) return m
    return {
      ...m,
      content: text !== undefined && (run.running || !m.content) ? text : m.content,
      reasoning: thought !== undefined && (run.running || !m.reasoning) ? thought || undefined : m.reasoning
    }
  })
  for (const id of run.order) {
    if (has.has(id) || !(run.text[id] || run.thought[id] || (run.running && id === run.messageId))) continue
    out.push({ id, role: 'assistant', content: run.text[id] ?? '', reasoning: run.thought[id] || undefined, createdAt: run.startedAt })
  }
  if (run.running && out[out.length - 1]?.role === 'user') out.push({ id: 'live-pending', role: 'assistant', content: '', createdAt: run.startedAt })
  return out
}

export function isHarnessRunning(chatId: ID): boolean {
  return !!useAgents.getState().runs[chatId]?.running
}

/** Answer a harness permission prompt (null = dismiss). */
export async function answerPermission(chatId: ID, requestId: string, optionId: string | null): Promise<void> {
  const before = useAgents.getState().runs[chatId]
  const req = before?.permissions.find((p) => p.requestId === requestId)
  useAgents.setState((s) => {
    const run = s.runs[chatId]
    return run ? { runs: { ...s.runs, [chatId]: { ...run, permissions: run.permissions.filter((p) => p.requestId !== requestId) } } } : s
  })
  try {
    await invoke('agents:permission', requestId, optionId)
  } catch (err) {
    toast.error('Couldn’t answer the agent', errorText(err))
    // Put the prompt back so it can be answered again.
    if (req)
      useAgents.setState((s) => {
        const run = s.runs[chatId]
        return run?.running ? { runs: { ...s.runs, [chatId]: { ...run, permissions: [...run.permissions, req] } } } : s
      })
  }
}

// ─── Harness status ──────────────────────────────────────────────────────────

let statusLoad: Promise<void> | null = null

export function loadAgentsStatus(force = false): Promise<void> {
  if (statusLoad && !force) return statusLoad
  useAgents.setState({ statusLoading: true })
  statusLoad = invoke('agents:status')
    .then((status) => useAgents.setState({ status, statusError: undefined, statusLoading: false }))
    .catch((err) => {
      useAgents.setState({ statusError: errorText(err), statusLoading: false })
      statusLoad = null
    })
  return statusLoad
}

/** Start a harness so it lists its models (or retry after an error). */
export async function startHarness(id: HarnessId): Promise<void> {
  useAgents.setState((s) => ({ starting: { ...s.starting, [id]: true }, startError: { ...s.startError, [id]: undefined } }))
  try {
    const h = await invoke('agents:start', id)
    useAgents.setState((s) => {
      const list = s.status?.harnesses ?? []
      const harnesses = list.some((x) => x.id === h.id) ? list.map((x) => (x.id === h.id ? h : x)) : [...list, h]
      return { status: { ...(s.status ?? {}), harnesses } }
    })
  } catch (err) {
    useAgents.setState((s) => ({ startError: { ...s.startError, [id]: errorText(err) } }))
  } finally {
    useAgents.setState((s) => ({ starting: { ...s.starting, [id]: false } }))
  }
}

if (typeof window !== 'undefined' && window.stitch) {
  on('agents:live', apply)
  on('agents:status', (status) => useAgents.setState({ status, statusError: undefined }))
}
// Dev (and `--mode development` capture builds): `__agents.live(event)` replays live events (UI tests without a harness).
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__agents = { useAgents, live: apply, beginRun }

/** Harness status, loaded on first use and kept current by the `agents:status` event. */
export function useAgentsStatus(): { status?: AgentsStatus; error?: string; loading: boolean } {
  useEffect(() => {
    void loadAgentsStatus()
  }, [])
  const status = useAgents((s) => s.status)
  const error = useAgents((s) => s.statusError)
  const loading = useAgents((s) => s.statusLoading)
  return { status, error, loading }
}

export function harnessStatus(id: HarnessId): HarnessStatus | undefined {
  return useAgents.getState().status?.harnesses.find((h) => h.id === id)
}

export function useHarness(id: HarnessId | undefined): HarnessStatus | undefined {
  return useAgents((s) => (id ? s.status?.harnesses.find((h) => h.id === id) : undefined))
}

/** A harness can take a turn now: installed / bundled, and the phone isn't running without its PC. */
export function harnessUsable(id: HarnessId, status = useAgents.getState().status, offline = isOffline()): boolean {
  return !offline && !!status?.harnesses.find((h) => h.id === id)?.available
}

/** Statuses and the agents list loaded (bounded: a PC without agents answers with an error, an old one not at all). */
export async function ensureAgentsReady(timeoutMs = 2500): Promise<void> {
  const ready = Promise.all([loadCollection('agents').catch(() => {}), loadAgentsStatus()])
  await Promise.race([ready, new Promise((r) => setTimeout(r, timeoutMs))])
}

// ─── Agents ──────────────────────────────────────────────────────────────────

export const ENGINE_LABEL: Record<AgentEngine, string> = { stitch: 'Stitch', dsh: HARNESS_NAME.dsh, hermes: HARNESS_NAME.hermes, codex: HARNESS_NAME.codex, gemini: HARNESS_NAME.gemini }

/** Stand-ins for the built-ins until main has seeded them (same values as `services/agents/seed.ts`). */
export const BUILTIN_AGENTS: Record<'stitch' | 'coder' | 'director', AgentDef> = {
  stitch: {
    id: 'stitch',
    name: 'Stitch',
    description: 'Runs the whole app for you: pictures, clips, stories, characters, music, voices and settings.',
    icon: 'Sparkles',
    engine: 'dsh',
    instructions: '',
    appTools: 'all',
    approvals: 'ask',
    builtin: 'stitch',
    createdAt: 0,
    updatedAt: 0
  },
  coder: {
    id: 'coder',
    name: 'Coder',
    description: 'Builds and fixes projects in a workspace: writes files, runs commands and tests, explains what it did.',
    icon: 'Code',
    engine: 'dsh',
    instructions: '',
    appTools: ['app', 'library', 'jobs', 'images', 'agents'],
    approvals: 'ask',
    builtin: 'coder',
    createdAt: 0,
    updatedAt: 0
  },
  director: {
    id: 'director',
    name: 'Director',
    description: 'Plans and shoots music videos, films, episodes, anime and adverts: reference sheets, scenes, shot lists, the right video model per shot, lip sync, the cut.',
    icon: 'Clapperboard',
    engine: 'stitch',
    instructions: DIRECTOR_INSTRUCTIONS,
    appTools: 'all',
    focus: ['director', 'studio', 'video', 'characters', 'images'],
    approvals: 'ask',
    builtin: 'director',
    createdAt: 0,
    updatedAt: 0
  }
}

const BUILTIN_ORDER: Record<string, number> = { stitch: 0, director: 1, coder: 2 }

function sortAgents(list: AgentDef[]): AgentDef[] {
  return [...list].sort((a, b) => (BUILTIN_ORDER[a.id] ?? 9) - (BUILTIN_ORDER[b.id] ?? 9) || a.createdAt - b.createdAt)
}

/** Every agent, the built-ins first. */
export function useAgentList(): AgentDef[] {
  const docs = useCollection('agents')
  const missing = (Object.keys(BUILTIN_AGENTS) as (keyof typeof BUILTIN_AGENTS)[]).filter((id) => !docs.some((d) => d.id === id)).map((id) => BUILTIN_AGENTS[id])
  return sortAgents([...docs, ...missing])
}

export function agentById(id: ID | undefined): AgentDef {
  const key = id ?? 'stitch'
  return db.get('agents', key) ?? BUILTIN_AGENTS[key as keyof typeof BUILTIN_AGENTS] ?? db.get('agents', 'stitch') ?? BUILTIN_AGENTS.stitch
}

/** The agent a chat runs with: `chat.agent.agentId`, else Stitch (also when that agent was deleted). */
export function agentFor(chat: Pick<Chat, 'agent'> | undefined): AgentDef {
  return agentById(chat?.agent?.agentId)
}

export function useAgent(id: ID | undefined): AgentDef {
  const key = id ?? 'stitch'
  const doc = useDoc('agents', key)
  const fallback = useDoc('agents', 'stitch')
  return doc ?? BUILTIN_AGENTS[key as keyof typeof BUILTIN_AGENTS] ?? fallback ?? BUILTIN_AGENTS.stitch
}

/** The engine that really runs an agent now: its harness when that's usable, else Stitch's own loop. */
export function engineOf(agent: AgentDef, status = useAgents.getState().status, offline = isOffline()): AgentEngine {
  return agent.engine !== 'stitch' && harnessUsable(agent.engine, status, offline) ? agent.engine : 'stitch'
}

/** The engine a chat's next turn runs on. */
export function engineFor(chat: Pick<Chat, 'agent'> | undefined): AgentEngine {
  return engineOf(agentFor(chat))
}

/** Reactive `engineOf`. */
export function useEngineOf(agent: AgentDef): AgentEngine {
  const status = useAgents((s) => s.status)
  const offline = useOffline((s) => s.offline)
  return engineOf(agent, status, offline)
}

/** The agent runs on the chat's own model (the chat's model picker applies). */
export function usesChatModel(agent: AgentDef): boolean {
  return !agent.model && (agent.engine === 'stitch' || agent.engine === 'dsh')
}

/**
 * The effort levels of a harness agent with a model of its own: the reasoning values its harness offers, on Stitch's
 * scale (`@shared/llm-params harnessEffortSupport`; recommended = the agent's own setting). None offered (Gemini CLI, or
 * a harness that hasn't opened a session yet) = no levels, so no pill. The chat's choice reaches the harness as the
 * nearest value it has (`services/agents/runs.ts`).
 */
export function useHarnessEffort(agent: AgentDef): EffortSupport {
  const values = useAgents((s) => (agent.engine === 'stitch' ? undefined : s.status?.harnesses.find((h) => h.id === agent.engine)?.reasoning))
  return useMemo(() => harnessEffortSupport(values?.map((v) => v.value) ?? [], agent.reasoning), [values, agent.reasoning])
}

/** `useHarnessEffort` outside React (app tools). */
export function harnessEffortOf(agent: AgentDef): EffortSupport {
  const values = agent.engine === 'stitch' ? undefined : harnessStatus(agent.engine)?.reasoning
  return harnessEffortSupport(values?.map((v) => v.value) ?? [], agent.reasoning)
}

/** The agent's model as a short label ("DeepSeek V3.2", "Chat’s model", "Harness default"). */
export function agentModelLabel(agent: AgentDef, status = useAgents.getState().status): string {
  const m = agent.model
  if (m?.kind === 'stitch') return modelLabel({ connectorId: m.connectorId, model: m.model })
  const h = agent.engine === 'stitch' ? undefined : status?.harnesses.find((x) => x.id === agent.engine)
  if (m?.kind === 'harness') return m.label ?? h?.models?.find((x) => x.value === m.value)?.label ?? m.value
  // Stitch's loop, and DeepSeek Harness without a model of its own, run on the chat's model (dsh through Stitch's bridge).
  if (usesChatModel(agent)) return 'Chat’s model'
  const def = h?.defaultModel
  return def ? (h?.models?.find((x) => x.value === def)?.label ?? def) : 'Its default model'
}
