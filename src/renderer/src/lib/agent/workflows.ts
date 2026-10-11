// Workflow runs — the engine behind "Ultra" / "Ultracode" on the effort slider (`@shared/workflows`). A script the
// agent wrote (`@shared/workflow-script`: its meta and hooks) runs in the hardened sandbox worker (`lib/skills-sandbox`,
// its workflow surface), and every `agent()` call is a helper agent: Stitch's own loop on an in-memory chat, exactly
// like a subagent (`subagents.ts openHelper`), its tools acting for the parent chat (renders land there) and never
// more of them than the chat's own agent may use. As many run at once as the memory plan allows (`planBatch`: hosted
// models up to `WORKFLOW_LIMITS.hostedParallel`, a loaded local model through its parallel slots, a load only when it
// fits — the models a run loads are planned together — never the user's models unloaded; what the run loaded is let
// go after) — the rest wait for a slot. The chat's Ultra budget is one ledger for all its runs (`chatBudget`): checked
// before every agent starts and on every step, and once it's spent agents stop and agent() gives null — the script
// returns what it has. Live state is `useWorkflows` (the card follows the phases and opens each thread); a run started
// in the background hands its result to the chat as a note (`deliverWorkflow`), or to the voice call at its next pause.
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import { APP_TOOL_GROUPS, type AppToolGroup } from '@shared/agents'
import { isEffort, type ThinkingEffort } from '@shared/llm-params'
import { helperToolGroups, type PlanModel, type TranscriptItem } from '@shared/subagents'
import type { Chat, LlmConnector } from '@shared/types'
import { AGENT_OPTIONS, checkSchema, lastJson, parseWorkflowScript, schemaProblem, wrapWorkflow } from '@shared/workflow-script'
import { budgetLabel, chatWorkflowSpend, runCounts, WORKFLOW_LIMITS, type WorkflowAgentView, type WorkflowMeta, type WorkflowRunView } from '@shared/workflows'
import { on } from '@/lib/api'
import type { LlmChoice } from '@/lib/llm'
import { runInSandbox, type SandboxResult } from '@/lib/skills-sandbox'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { appendToChat, choiceOf, findModel, holdLoad, isHostedConnector, keyOf, openHelper, parentToolGroups, planBatch, releaseLoads, type Helper, type HelperProgress } from './subagents'

export const useWorkflows = create<{ runs: Record<string, WorkflowRunView> }>(() => ({ runs: {} }))

export interface StartWorkflowOptions {
  /**
   * `workflowRunId(chat.id, callId)` when a tool call starts it (its card finds the live run by it). Taken already —
   * providers number calls per reply (`call_0`…), so an earlier run may have it — the run gets `<id>#2`, `#3`…
   */
  id?: string
  callId?: string
  parent: Chat
  /** The chat's model: agents run on it unless they ask for another. */
  llm: LlmChoice
  /** With `export const meta = {...}`, or just the body when `meta` is given. */
  script: string
  /** DeepSeek Harness-style meta: an object or JSON. */
  meta?: unknown
  args?: unknown
  background: boolean
  voiceCall: boolean
  /** The parent turn: cancels the run unless it runs in the background. */
  signal?: AbortSignal
}

type AgentOpts = {
  label?: string
  phase?: string
  schema?: Record<string, unknown>
  tools?: 'all' | 'none' | AppToolGroup[]
  model?: string
  effort?: Exclude<ThinkingEffort, 'ultra'>
  instructions?: string
}

/** What every host call answers besides its own result: the run's spend, and what the chat's budget has left (null = no limit). */
type Tally = { spent: number; left: number | null }

/**
 * What a host call of agent() answers (the prelude: ok → the value, failed → null, misuse → the script dies;
 * `skipped` = never started — the budget was spent — so it doesn't count towards the run's agents).
 */
type AgentReply = ({ ok: true; value: unknown } | { ok: false; error: string; skipped?: true } | { misuse: string }) & Tally

/** The model agents run on, as planned: how many of them at once, and why it isn't the one asked for. */
interface ModelPick {
  llm: LlmChoice
  key: string
  label: string
  cap: number
  model?: PlanModel
  load?: boolean
  note?: string
}

interface Waiting {
  seq: number
  key: string
  cap: number
  go: () => void
  drop: (why: 'cancelled' | 'budget') => void
}

/** A run's working state (the view is in the store). */
interface Live {
  id: string
  meta: WorkflowMeta
  parent: Chat
  llm: LlmChoice
  voiceCall: boolean
  stop: AbortController
  stopped: boolean
  /** Agents at once in all. */
  cap: number
  /** Planned models: '' = the chat's, else by key. */
  picks: Map<string, Promise<ModelPick>>
  /** Models this run plans to load, the chat's own included: a later plan counts them against free memory (two can't both be told they fit). */
  loads: string[]
  /** Plans are made one at a time. */
  planning: Promise<unknown>
  notes: Set<string>
  active: number
  perModel: Map<string, number>
  queue: Waiting[]
  /** Agents working now (`why`: what stopped it, for its card). */
  helpers: Map<number, { helper?: Helper; why?: string }>
  /** agent() calls in flight (the run's end waits briefly for them to settle). */
  inflight: Set<Promise<AgentReply>>
  /** agent() calls that reached the run (each one's card number). */
  seq: number
  /** Agents started or waiting for a slot (the run's limit; skipped ones don't count). */
  calls: number
  /** What the chat's budget had left when the run started (null = no limit) — the script's `budget.total`. */
  total: number | null
  spentBy: Map<number, number>
  /** The chat's budget is spent and the run said so (cleared once it has room again — the user raised it). */
  budgetHit: boolean
}

const live = new Map<string, Live>()
/** Background runs whose result hasn't reached their chat yet: kept in the store (the budget counts them) until it has. */
const undelivered = new Set<string>()

const PROMPT_MAX = 200_000
const PROMPT_VIEW = 4000
const CARD_MAX = 150_000
const KEEP_FINISHED = 30
const BUDGET_STOP = 'Stopped: the chat’s Ultra budget is spent.'
const BUDGET_SKIP = 'Not started: the chat’s Ultra budget was spent.'
const ENDED_FIRST = 'The workflow ended before it finished.'

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)
const json = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? 'null'
  } catch {
    return String(v)
  }
}
const size = (v: unknown): number => json(v).length
const tok = (n: number): string => (n < 1000 ? `${n}` : `${+(n / 1000).toFixed(1)}k`)
const view = (id: string): WorkflowRunView | undefined => useWorkflows.getState().runs[id]
const spentOf = (L: Live): number => [...L.spentBy.values()].reduce((a, b) => a + b, 0)

function patchRun(id: string, fn: (r: WorkflowRunView) => WorkflowRunView): void {
  useWorkflows.setState((s) => (s.runs[id] ? { runs: { ...s.runs, [id]: fn(s.runs[id]) } } : s))
}

function patchAgent(id: string, seq: number, p: Partial<WorkflowAgentView>): void {
  patchRun(id, (r) => ({ ...r, agents: r.agents.map((a) => (a.seq === seq ? { ...a, ...p } : a)) }))
}

/** Agents at once in all: the hosted cap, or the user's own (Settings → Agents → subagents at once). */
function runCap(): number {
  const m = useSettings.getState().settings?.agents?.subagents?.maxParallel
  return Math.max(1, Math.min(WORKFLOW_LIMITS.hostedParallel, m && m > 0 ? Math.round(m) : WORKFLOW_LIMITS.hostedParallel))
}

function modelLabel(llm: LlmChoice): string {
  const conn = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  return conn?.models?.find((m) => m.id === llm.model)?.name ?? llm.model
}

/** A line on the run's card, once. */
function noteOnce(L: Live, text: string): void {
  if (L.notes.has(text)) return
  L.notes.add(text)
  addLog(L, text)
}

// ─── the chat's budget ───────────────────────────────────────────────────────

/**
 * A chat's Ultra budget as one ledger for all its runs: `Chat.ultraBudget` (0 / unset = no limit, `left` null), less
 * what its runs spent — each run in this window's store (going, or ended and maybe not delivered yet) by its own
 * spend, every other one by the copy its chat keeps (a tool call's card, a note). `parent` = the chat as a run got it
 * (the store's copy wins when it has one: the budget may change while runs go).
 */
export function chatBudget(chatId: string, parent?: Chat): { budget: number | null; spent: number; left: number | null } {
  const doc = db.get('chats', chatId) as Chat | undefined
  const budget = (doc ?? parent)?.ultraBudget || null
  const runs = Object.values(useWorkflows.getState().runs).filter((r) => r.chatId === chatId)
  const inStore = runs.reduce((n, r) => {
    const L = live.get(r.id)
    return n + (L ? spentOf(L) : r.budget.spent || 0)
  }, 0)
  const kept = chatWorkflowSpend([...(doc?.messages ?? []), ...(parent?.messages ?? [])], new Set(runs.map((r) => r.id)))
  const spent = inStore + kept
  return { budget, spent, left: budget === null ? null : Math.max(0, budget - spent) }
}

const tally = (L: Live): Tally => ({ spent: spentOf(L), left: chatBudget(L.parent.id, L.parent).left })

/**
 * The chat's budget, checked (never latched — a raised budget lets the next agents start): once it's spent, every
 * run of the chat stops its agents still working (but `except`, whose reply just used it up and stands) and drops
 * those waiting for a slot. True = it's spent.
 */
function enforceBudget(chatId: string, parent: Chat, except?: { L: Live; seq: number }): boolean {
  const b = chatBudget(chatId, parent)
  const runs = [...live.values()].filter((x) => x.parent.id === chatId && !x.stopped)
  if (b.left === null || b.left > 0) {
    for (const x of runs) x.budgetHit = false
    return false
  }
  for (const x of runs) {
    if (!x.budgetHit) {
      x.budgetHit = true
      addLog(x, `The chat’s Ultra budget is spent (${tok(b.spent)} of ${tok(b.budget ?? 0)} output tokens) — agents still working stop, and agent() gives null from here on.`)
    }
    for (const [seq, h] of x.helpers) {
      if (h.why || (except && except.L === x && except.seq === seq)) continue
      h.why = BUDGET_STOP
      h.helper?.abort()
    }
    for (const q of x.queue.splice(0)) q.drop('budget')
  }
  return true
}

// ─── the memory plan ─────────────────────────────────────────────────────────

/** Agents at once a model can serve, from the last plan (the guide's estimate before a run). */
const hints = new Map<string, { n: number; at: number }>()
const refreshing = new Set<string>()
const HINT_FRESH = 30_000

/**
 * Plan one model for a run: where its agents run (the planner may send them elsewhere) and how many at once. Plans
 * are made one after another, each with the models the run already plans to load in front — so the planner takes
 * their memory off before it decides whether this one fits too.
 */
function planPick(L: Live, llm: LlmChoice, own: boolean): Promise<ModelPick> {
  const p = L.planning.then(() => planOne(L, llm, own))
  L.planning = p.catch(() => {})
  return p
}

async function planOne(L: Live, llm: LlmChoice, own: boolean): Promise<ModelPick> {
  try {
    const before = L.loads.map((key) => ({ task: '', model: key }))
    const plan = await planBatch(L.llm, [...before, { task: '', ...(own ? {} : { model: keyOf(llm) }) }], 'parallel', L.voiceCall, { autoCap: WORKFLOW_LIMITS.hostedParallel })
    const a = plan.assign[plan.assign.length - 1]
    const key = a.model.key
    // Every load counts against later plans, the chat's own model's too; what the run loads is let go after — never the
    // chat's own model, which the chat goes on using. A plan that comes back after the run was stopped holds nothing:
    // none of its agents will start (and its loads were let go already).
    const load = a.load && key !== keyOf(L.llm)
    if (a.load && !L.stopped) {
      if (!L.loads.includes(key)) L.loads.push(key)
      if (load) holdLoad(L.id, key)
    }
    const cap = Math.max(1, plan.perModel[key] ?? 1)
    hints.set(keyOf(llm), { n: cap, at: Date.now() })
    return { llm: choiceOf(key), key, label: a.model.label, cap, model: a.model, load, ...(a.note ? { note: a.note } : {}) }
  } catch {
    return { llm, key: keyOf(llm), label: modelLabel(llm), cap: 1 }
  }
}

function pickFor(L: Live, llm: LlmChoice, own: boolean): Promise<ModelPick> {
  const k = own ? '' : keyOf(llm)
  let p = L.picks.get(k)
  if (!p) {
    p = planPick(L, llm, own)
    L.picks.set(k, p)
  }
  return p
}

/** The plan in words, for the card. */
function planText(pick: ModelPick, cap: number): string {
  const n = Math.min(cap, pick.cap)
  const m = pick.model
  const how =
    !m || m.place === 'hosted'
      ? 'hosted'
      : pick.load
        ? 'loaded for this run, let go after'
        : m.loaded
          ? n > 1
            ? `the loaded model’s ${m.slots ?? n} parallel slots`
            : 'the loaded model answers one at a time'
          : 'it loads with the first request'
  const head = n > 1 ? `Up to ${n} agents at once on ${pick.label}` : `One agent at a time on ${pick.label}`
  return `${head} (${how}); the rest wait for a slot.${pick.note ? ` ${pick.note}.` : ''}`
}

/**
 * Agents at once on this model, for the guide (sync): hosted = the cap; a local one = its slots from the last plan, else
 * 1 — and a fresh plan is made in the background for next time.
 */
export function parallelHint(llm: LlmChoice | undefined): number {
  if (!llm) return 1
  const cap = runCap()
  const conn = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  if (conn && isHostedConnector(conn)) return cap
  const key = keyOf(llm)
  const h = hints.get(key)
  if (conn && (!h || Date.now() - h.at > HINT_FRESH) && !refreshing.has(key)) {
    refreshing.add(key)
    void planBatch(llm, [{ task: '' }], 'parallel', false, { autoCap: WORKFLOW_LIMITS.hostedParallel })
      .then((p) => hints.set(key, { n: Math.max(1, p.perModel[p.assign[0].model.key] ?? 1), at: Date.now() }))
      .catch(() => {})
      .finally(() => refreshing.delete(key))
  }
  return Math.min(cap, h?.n ?? 1)
}

// ─── slots ───────────────────────────────────────────────────────────────────

function slot(L: Live, seq: number, pick: ModelPick): Promise<'go' | 'cancelled' | 'budget'> {
  return new Promise((resolve) => {
    L.queue.push({ seq, key: pick.key, cap: pick.cap, go: () => resolve('go'), drop: (why) => resolve(why) })
    pump(L)
  })
}

/**
 * Start waiting agents, in the order they were called, while the run and their model have room — and the chat's
 * budget has something left (checked as each one leaves the queue; spent = everyone waiting is dropped).
 */
function pump(L: Live): void {
  if (!L.queue.length || enforceBudget(L.parent.id, L.parent)) return
  for (let k = 0; k < L.queue.length && L.active < L.cap; ) {
    const q = L.queue[k]
    if ((L.perModel.get(q.key) ?? 0) >= q.cap) {
      k++
      continue
    }
    L.queue.splice(k, 1)
    L.active++
    L.perModel.set(q.key, (L.perModel.get(q.key) ?? 0) + 1)
    q.go()
  }
}

function freeSlot(L: Live, key: string): void {
  L.active--
  L.perModel.set(key, (L.perModel.get(key) ?? 1) - 1)
  if (!L.stopped) pump(L)
}

// ─── hooks ───────────────────────────────────────────────────────────────────

/** Phases a run lists (a script naming a phase per item doesn't grow the card without end). */
const PHASES_MAX = 60

function setPhase(L: Live, raw: unknown): void {
  const title = clip(String(raw ?? '').trim(), 80)
  if (!title) return
  const now = Date.now()
  patchRun(L.id, (r) => ({
    ...r,
    phase: title,
    phases: r.phases.some((p) => p.title === title)
      ? r.phases.map((p) => (p.title === title && !p.startedAt ? { ...p, startedAt: now } : p))
      : r.phases.length < PHASES_MAX
        ? [...r.phases, { title, startedAt: now }]
        : r.phases
  }))
}

function addLog(L: Live, raw: unknown): void {
  const text = clip(String(raw ?? '').trim(), 500)
  if (!text) return
  patchRun(L.id, (r) => ({ ...r, logs: [...r.logs, { at: Date.now(), text, ...(r.phase ? { phase: r.phase } : {}) }].slice(-WORKFLOW_LIMITS.logs) }))
}

/** agent()'s options, checked (a string = what's wrong, which kills the script). */
function readOpts(raw: unknown): AgentOpts | string {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'opts must be an object, e.g. { label: "reader", schema: { … } }'
  const o = raw as Record<string, unknown>
  const unknown = Object.keys(o).filter((k) => !(AGENT_OPTIONS as readonly string[]).includes(k))
  if (unknown.length) return `unknown option ${unknown.join(', ')} (it takes ${AGENT_OPTIONS.join(', ')})`
  const out: AgentOpts = {}
  for (const [k, max] of [
    ['label', 60],
    ['phase', 80],
    ['model', 200],
    ['instructions', 8000]
  ] as const) {
    const v = o[k]
    if (v === undefined || v === null) continue
    if (typeof v !== 'string') return `opts.${k} must be a string`
    if (v.trim()) out[k] = clip(v.trim(), max)
  }
  if (o.effort !== undefined && o.effort !== null) {
    if (!isEffort(o.effort)) return 'opts.effort must be "off", "low", "medium", "high" or "max"'
    // Ultra is the chat's own (it orchestrates); a helper thinks at Max at most.
    out.effort = o.effort === 'ultra' ? 'max' : o.effort
  }
  if (o.tools !== undefined && o.tools !== null) {
    if (o.tools === 'all' || o.tools === 'none') out.tools = o.tools
    else if (Array.isArray(o.tools) && o.tools.every((g) => typeof g === 'string')) {
      const bad = (o.tools as string[]).filter((g) => !APP_TOOL_GROUPS.some((x) => x.id === g))
      if (bad.length) return `opts.tools: no tool area ${bad.join(', ')} — use "all", "none" or areas of ${APP_TOOL_GROUPS.map((g) => g.id).join(', ')}`
      out.tools = o.tools as AppToolGroup[]
    } else return 'opts.tools must be "all", "none" or a list of tool areas'
  }
  if (o.schema !== undefined && o.schema !== null) {
    const p = schemaProblem(o.schema)
    if (p) return `opts.${p}`
    out.schema = o.schema as Record<string, unknown>
  }
  return out
}

const wantsArray = (schema: Record<string, unknown>): boolean => schema.type === 'array' || (Array.isArray(schema.type) && schema.type.includes('array') && !schema.type.includes('object'))

/** The checked JSON of a reply, or what's wrong with it. */
function readReply(text: string, schema: Record<string, unknown>): { value: unknown } | { problem: string } {
  const want = wantsArray(schema) ? 'array' : 'object'
  const found = lastJson(text, want)
  if (!found.found) return { problem: `there is no JSON ${want} in it` }
  const problem = checkSchema(found.value, schema)
  return problem ? { problem } : { value: found.value }
}

function agentInstructions(L: Live, opts: AgentOpts): string {
  const m = L.meta
  const kind = opts.schema && wantsArray(opts.schema) ? 'array' : 'object'
  return [
    `You are one agent of the workflow “${m.name}” (${m.description}) that the main agent in the user’s chat is running — it handed you one task. Work on it with your tools. You can’t talk with the user and nobody answers questions — decide sensibly and keep going.`,
    'Your last reply is what the workflow gets back: end with exactly what the task asks for — no greeting, no account of your steps.',
    opts.schema ? `End with only a JSON ${kind} (no other text, no code fence) that matches this JSON Schema:\n${JSON.stringify(opts.schema)}` : '',
    L.parent.askBeforeGenerating ? 'In this chat the user approves every render first: don’t start renders — put what you would make (prompt, model) in your result and the main agent will ask them.' : '',
    opts.instructions ? `\nInstructions for this task:\n${opts.instructions}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

/** Tool areas in words ("images, web"). */
const areas = (g: 'all' | 'none' | AppToolGroup[]): string => (g === 'all' ? 'all' : g === 'none' || !g.length ? 'none' : g.join(', '))

/** An agent's step: its card follows, the run's spend adds up, and the chat's budget is checked again (`final`: its turn's end). */
function progress(L: Live, seq: number, p: HelperProgress, final = false): void {
  L.spentBy.set(seq, p.spent)
  const spent = spentOf(L)
  patchRun(L.id, (r) => ({
    ...r,
    budget: { ...r.budget, spent },
    agents: r.agents.map((a) => (a.seq === seq ? { ...a, steps: p.steps, transcript: p.transcript, spent: p.spent, ...(p.usage ? { usage: p.usage } : {}) } : a))
  }))
  enforceBudget(L.parent.id, L.parent, final ? { L, seq } : undefined)
}

/** One agent() call: checked, queued for a slot, run as a helper, its reply checked against the schema. */
async function agentCall(L: Live, rawPrompt: unknown, rawOpts: unknown): Promise<AgentReply> {
  const misuse = (m: string): AgentReply => ({ misuse: m, ...tally(L) })
  if (L.stopped) return misuse('the run was stopped')
  if (typeof rawPrompt !== 'string' || !rawPrompt.trim()) return misuse('the prompt must be a non-empty string with everything the agent needs')
  if (rawPrompt.length > PROMPT_MAX) return misuse(`the prompt is ${rawPrompt.length} characters — at most ${PROMPT_MAX}; give the agent ids or names to look up instead of whole documents`)
  const opts = readOpts(rawOpts)
  if (typeof opts === 'string') return misuse(opts)
  if (L.calls >= WORKFLOW_LIMITS.agents) return misuse(`more than ${WORKFLOW_LIMITS.agents} agents in one run — give each agent a bigger part of the job`)
  let llm = L.llm
  if (opts.model) {
    const c = findModel(opts.model)
    if (!c) return misuse(`no text model “${opts.model}” is set up — use "connectorId::model" or a model’s name (this chat’s is "${keyOf(L.llm)}")`)
    llm = c
  }
  // A helper never gets more tools than the chat's own agent may use (`openHelper` holds to it too).
  if (opts.tools) {
    const allowed = parentToolGroups(L.parent)
    if (areas(helperToolGroups(allowed, opts.tools)) !== areas(opts.tools)) noteOnce(L, `Agents get only the tool areas this chat’s agent may use (${areas(allowed)}).`)
  }
  const own = !opts.model
  const seq = ++L.seq
  const prompt = rawPrompt.trim()
  const label = opts.label || clip(prompt.replace(/\s+/g, ' '), 40)
  const phase = opts.phase ?? view(L.id)?.phase
  const now = Date.now()
  // The chat's budget is spent: it never starts — null for the script, skipped on the card.
  const spent = enforceBudget(L.parent.id, L.parent)
  patchRun(L.id, (r) => ({
    ...r,
    phases: phase && !r.phases.some((p) => p.title === phase) && r.phases.length < PHASES_MAX ? [...r.phases, { title: phase, startedAt: now }] : r.phases,
    agents: [
      ...r.agents,
      {
        seq,
        label,
        ...(phase ? { phase } : {}),
        prompt: clip(prompt, PROMPT_VIEW),
        ...(spent ? { status: 'skipped' as const, error: BUDGET_SKIP, endedAt: now } : { status: 'waiting' as const, waitingFor: 'slot' as const }),
        model: modelLabel(llm),
        steps: 0,
        spent: 0
      }
    ]
  }))
  if (spent) return { ok: false, error: 'budget spent', skipped: true, ...tally(L) }
  L.calls++
  const pick = await pickFor(L, llm, own)
  if (pick.note) noteOnce(L, `${pick.note}.`)
  if (pick.label !== modelLabel(llm)) patchAgent(L.id, seq, { model: pick.label })
  const go = L.stopped ? 'cancelled' : await slot(L, seq, pick)
  if (go !== 'go') {
    if (go === 'budget') {
      L.calls--
      patchAgent(L.id, seq, { status: 'skipped', waitingFor: undefined, error: BUDGET_SKIP, endedAt: Date.now() })
      return { ok: false, error: 'budget spent', skipped: true, ...tally(L) }
    }
    patchAgent(L.id, seq, { status: 'cancelled', waitingFor: undefined, endedAt: Date.now() })
    return { ok: false, error: 'cancelled', ...tally(L) }
  }
  const entry: { helper?: Helper; why?: string } = {}
  L.helpers.set(seq, entry)
  patchAgent(L.id, seq, { status: 'running', waitingFor: undefined, startedAt: Date.now() })
  try {
    const helper = await openHelper({
      chatId: `sub_wf_${nanoid(8)}`,
      name: label,
      task: prompt,
      instructions: agentInstructions(L, opts),
      tools: opts.tools,
      llm: pick.llm,
      parent: L.parent,
      ...(opts.effort ? { effort: opts.effort } : {}),
      maxSteps: WORKFLOW_LIMITS.agentSteps,
      onStep: (p) => progress(L, seq, p)
    })
    entry.helper = helper
    try {
      if (L.stopped || entry.why) helper.abort()
      let t = await helper.turn()
      let checked: { value: unknown } | { problem: string } | undefined
      if (!t.cancelled && t.error === undefined && opts.schema) {
        checked = readReply(t.text, opts.schema)
        // One more turn to fix the shape.
        if ('problem' in checked && !L.stopped && !entry.why) {
          const kind = wantsArray(opts.schema) ? 'array' : 'object'
          t = await helper.turn(`Your reply didn’t match the schema: ${checked.problem}. Reply with only the JSON ${kind}.`, 4)
          if (!t.cancelled && t.error === undefined) checked = readReply(t.text, opts.schema)
        }
      }
      // (Decided before its spend is added: a budget this agent's last reply used up stops the others, not it.)
      const why = t.cancelled ? (entry.why ?? (view(L.id)?.status === 'running' ? undefined : ENDED_FIRST)) : undefined
      progress(L, seq, t, true)
      const end = { waitingFor: undefined, endedAt: Date.now(), steps: t.steps, transcript: t.transcript, spent: t.spent, ...(t.usage ? { usage: t.usage } : {}) }
      if (t.cancelled) {
        patchAgent(L.id, seq, { status: 'cancelled', ...end, ...(why ? { error: why } : {}) })
        return { ok: false, error: why ?? 'cancelled', ...tally(L) }
      }
      if (t.error !== undefined) {
        patchAgent(L.id, seq, { status: 'error', error: clip(t.error, 600), ...end })
        return { ok: false, error: t.error, ...tally(L) }
      }
      if (checked && 'problem' in checked) {
        const error = `Its reply didn’t match the schema: ${checked.problem}`
        patchAgent(L.id, seq, { status: 'error', error, ...(t.text ? { result: clip(t.text, WORKFLOW_LIMITS.agentResultChars) } : {}), ...end })
        return { ok: false, error, ...tally(L) }
      }
      if (!checked && !t.text.trim()) {
        patchAgent(L.id, seq, { status: 'error', error: 'It finished without a reply (out of steps?).', ...end })
        return { ok: false, error: 'no reply', ...tally(L) }
      }
      const value = checked ? checked.value : t.text
      patchAgent(L.id, seq, { status: 'done', result: clip(checked ? json(value) : t.text, WORKFLOW_LIMITS.agentResultChars), ...end })
      return { ok: true, value, ...tally(L) }
    } finally {
      helper.close()
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    patchAgent(L.id, seq, { status: 'error', error: clip(error, 600), waitingFor: undefined, endedAt: Date.now() })
    return { ok: false, error, ...tally(L) }
  } finally {
    L.helpers.delete(seq)
    freeSlot(L, pick.key)
  }
}

/** The sandbox's host calls. */
async function dispatch(L: Live, method: string, params: unknown[]): Promise<unknown> {
  if (method === 'workflow.agent') {
    const p = agentCall(L, params[0], params[1]).catch((err): AgentReply => ({ ok: false, error: err instanceof Error ? err.message : String(err), ...tally(L) }))
    L.inflight.add(p)
    try {
      return await p
    } finally {
      L.inflight.delete(p)
    }
  }
  if (method === 'workflow.phase') {
    if (!L.stopped) setPhase(L, params[0])
    return tally(L)
  }
  if (method === 'workflow.log') {
    if (!L.stopped) addLog(L, params[0])
    return tally(L)
  }
  if (method === 'workflow.budget') return { total: L.total, ...tally(L) }
  throw new Error(`${method} isn’t a workflow call`)
}

// ─── runs ────────────────────────────────────────────────────────────────────

/** Finished runs beyond the newest few are dropped from memory (their cards keep the stored copy) — once delivered. */
function pruned(runs: Record<string, WorkflowRunView>): Record<string, WorkflowRunView> {
  const ended = Object.values(runs)
    .filter((r) => r.status !== 'running' && !undelivered.has(r.id))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
  if (ended.length <= KEEP_FINISHED) return runs
  const next = { ...runs }
  for (const r of ended.slice(KEEP_FINISHED)) delete next[r.id]
  return next
}

/** The run a `workflow` call's result names (a background run answers with its id at once). */
function resultRun(result: string | undefined): string | undefined {
  try {
    const r = (JSON.parse(result ?? '') as { run?: unknown }).run
    return typeof r === 'string' && r ? r : undefined
  } catch {
    return undefined
  }
}

/** Every run id this chat has used: the runs in the store and every run its messages keep (cards, notes, results). */
function takenIds(chat: Chat): Set<string> {
  const out = new Set([...Object.keys(useWorkflows.getState().runs), ...live.keys()])
  const doc = db.get('chats', chat.id) as Chat | undefined
  for (const m of [...(doc?.messages ?? []), ...(chat.messages ?? [])]) {
    if (m.workflow?.id) out.add(m.workflow.id)
    for (const t of m.toolCalls ?? []) {
      if (t.workflow?.id) out.add(t.workflow.id)
      const r = t.name === 'workflow' ? resultRun(t.result) : undefined
      if (r) out.add(r)
    }
  }
  return out
}

/** `base`, or — taken by an earlier run of the chat — `base#2`, `#3`… */
function uniqueRunId(chat: Chat, base: string): string {
  const taken = takenIds(chat)
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) if (!taken.has(`${base}#${n}`)) return `${base}#${n}`
}

/**
 * The run a tool call started (for its card while the call is still going — before the call keeps the run, or the
 * run's id isn't the call's own because an earlier run had it): the newest of the chat's runs started from that
 * call id, a running one first. `since` = when the call's message was written: an earlier reply's run with the same
 * call id (still going in the background) isn't this call's.
 */
export function callRunId(runs: Record<string, WorkflowRunView>, chatId: string, callId: string, since?: number): string | undefined {
  let best: WorkflowRunView | undefined
  for (const r of Object.values(runs)) {
    if (r.chatId !== chatId || r.callId !== callId) continue
    if (since !== undefined && r.startedAt < since - 1000) continue
    const running = r.status === 'running'
    if (!best || (running !== (best.status === 'running') ? running : r.startedAt > best.startedAt)) best = r
  }
  return best?.id
}

/**
 * Start a run. Resolves once it's set up (refused scripts never start: `ok: false` says what to fix); `done` resolves
 * when it has ended — finished, failed or cancelled. `signal` (the parent turn) cancels it unless it runs in the background.
 */
export async function startWorkflow(o: StartWorkflowOptions): Promise<{ ok: true; id: string; run: WorkflowRunView; done: Promise<WorkflowRunView> } | { ok: false; error: string }> {
  const parsed = parseWorkflowScript(o.script, o.meta)
  if (!parsed.ok) return parsed
  if (!o.background && o.signal?.aborted) return { ok: false, error: 'Stopped before it started.' }
  await Promise.all([loadCollection('connectors'), loadCollection('workspaces'), loadCollection('agents')]).catch(() => {})
  const parent = o.parent
  const id = uniqueRunId(parent, o.id ?? nanoid(10))
  // The chat's budget, less what all its runs spent (`chatBudget`): this run may spend what's left now — and stops
  // sooner when its other runs spend it first.
  const b = chatBudget(parent.id, parent)
  const total = b.left
  if (total === 0) return { ok: false, error: `This chat’s Ultra budget (${budgetLabel(b.budget)} output tokens) is spent — the user can raise it or set no limit.` }
  const L: Live = {
    id,
    meta: parsed.meta,
    parent,
    llm: o.llm,
    voiceCall: o.voiceCall,
    stop: new AbortController(),
    stopped: false,
    cap: runCap(),
    picks: new Map(),
    loads: [],
    planning: Promise.resolve(),
    notes: new Set(),
    active: 0,
    perModel: new Map(),
    queue: [],
    helpers: new Map(),
    inflight: new Set(),
    seq: 0,
    calls: 0,
    total,
    spentBy: new Map(),
    budgetHit: false
  }
  live.set(id, L)
  if (o.background) undelivered.add(id)
  const run: WorkflowRunView = {
    id,
    chatId: parent.id,
    ...(o.callId ? { callId: o.callId } : {}),
    meta: parsed.meta,
    status: 'running',
    phases: (parsed.meta.phases ?? []).map((p) => ({ ...p })),
    agents: [],
    logs: [],
    background: o.background,
    parallel: 1,
    plan: 'Planning…',
    budget: { total, spent: 0 },
    startedAt: Date.now()
  }
  useWorkflows.setState((s) => ({ runs: { ...pruned(s.runs), [id]: run } }))
  if (!o.background) o.signal?.addEventListener('abort', () => cancelWorkflow(id, 'Stopped with the reply.'), { once: true })
  const pick = await pickFor(L, o.llm, true)
  patchRun(id, (r) => ({ ...r, parallel: Math.min(L.cap, pick.cap), plan: planText(pick, L.cap) }))
  const wrapped = wrapWorkflow(parsed.body)
  const done = (async (): Promise<WorkflowRunView> => {
    let res: Pick<SandboxResult, 'ok' | 'value' | 'error' | 'line'>
    try {
      res = L.stopped
        ? { ok: false, error: 'Stopped' }
        : await runInSandbox(
            wrapped.code,
            o.args ?? {},
            { workflow: { total, maxAgents: WORKFLOW_LIMITS.agents, lineOffset: wrapped.lineOffset, bodyLines: wrapped.bodyLines } },
            (method, params) => dispatch(L, method, params),
            { cpuMs: WORKFLOW_LIMITS.cpuMs, wallMs: WORKFLOW_LIMITS.wallMs, signal: L.stop.signal, onLog: (l) => addLog(L, l.message) }
          )
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    return finish(L, res)
  })()
  return { ok: true, id, run: view(id) ?? run, done }
}

/** The script ended (or was stopped): agents still at work stop, what the run loaded is let go, the run is closed. */
async function finish(L: Live, res: Pick<SandboxResult, 'ok' | 'value' | 'error' | 'line'>): Promise<WorkflowRunView> {
  const stopped = L.stopped
  L.stopped = true
  for (const h of L.helpers.values()) {
    h.why ??= ENDED_FIRST
    h.helper?.abort()
  }
  for (const q of L.queue.splice(0)) q.drop('cancelled')
  // Their last steps reach the card before it's closed (a stopped request ends in a moment).
  if (L.inflight.size) await Promise.race([Promise.allSettled([...L.inflight]), new Promise((r) => setTimeout(r, 3000))])
  const now = Date.now()
  patchRun(L.id, (r) => {
    const status = r.status === 'cancelled' || stopped ? 'cancelled' : res.ok ? 'done' : 'error'
    return {
      ...r,
      status,
      endedAt: r.endedAt ?? now,
      ...(status === 'done' ? { result: clip(json(res.value ?? null), WORKFLOW_LIMITS.resultChars) } : {}),
      ...(status === 'error' ? { error: res.error || 'The workflow failed.', ...(res.line ? { line: res.line } : {}) } : {}),
      ...(status === 'cancelled' && !r.error ? { error: 'Stopped.' } : {}),
      agents: r.agents.map((a) => (a.status === 'running' || a.status === 'waiting' ? { ...a, status: 'cancelled', waitingFor: undefined, endedAt: a.endedAt ?? now, error: a.error ?? ENDED_FIRST } : a))
    }
  })
  live.delete(L.id)
  void releaseLoads(L.id)
  return view(L.id)!
}

/** Stop a run: its script, every agent working and every one waiting. */
export function cancelWorkflow(id: string, why?: string): boolean {
  const L = live.get(id)
  const r = view(id)
  if (!L || !r || r.status !== 'running' || L.stopped) return false
  L.stopped = true
  const now = Date.now()
  for (const h of L.helpers.values()) h.helper?.abort()
  for (const q of L.queue.splice(0)) q.drop('cancelled')
  patchRun(id, (x) => ({
    ...x,
    status: 'cancelled',
    error: why ?? 'Stopped.',
    endedAt: now,
    agents: x.agents.map((a) => (a.status === 'running' || a.status === 'waiting' ? { ...a, status: 'cancelled', waitingFor: undefined, endedAt: now } : a))
  }))
  L.stop.abort()
  return true
}

/** Runs going now (all chats, or one). */
export function runningWorkflows(chatId?: string): WorkflowRunView[] {
  return Object.values(useWorkflows.getState().runs).filter((r) => r.status === 'running' && (!chatId || r.chatId === chatId))
}

/** Stop the runs a chat started — `since`: only those started from then on (the reply being stopped). */
export function cancelChatWorkflows(chatId: string, since?: number): number {
  let n = 0
  for (const r of runningWorkflows(chatId)) if ((since === undefined || r.startedAt >= since) && cancelWorkflow(r.id, 'Stopped with the reply.')) n++
  return n
}

// A chat deleted anywhere (here, on the other device, by a tool): its runs stop with it.
on('db:changed', (e) => {
  if (e.collection === 'chats' && e.op === 'delete') for (const r of runningWorkflows(e.id)) cancelWorkflow(r.id, 'Its chat was deleted.')
})

// ─── what the model and the chat get ─────────────────────────────────────────

function resultValue(result: string): unknown {
  try {
    return JSON.parse(result)
  } catch {
    return result
  }
}

/**
 * Characters of a run's result the model reads back in a chat with this context window: about 15% of the window
 * (≈ 3.5 characters a token), at least 1500 and never over `WORKFLOW_LIMITS.resultChars`. The run's card keeps it whole.
 */
export function resultCharsFor(window: number | undefined): number {
  const cap = WORKFLOW_LIMITS.resultChars
  if (!window || !(window > 0)) return cap
  return Math.max(1500, Math.min(cap, Math.floor(window * 0.15 * 3.5)))
}

/**
 * A run as the model reads it back: compact — counts, failures, the result (cut to `resultChars`, saying so); never
 * the threads.
 */
export function workflowSummary(run: WorkflowRunView, voice = false, resultChars: number = WORKFLOW_LIMITS.resultChars): Record<string, unknown> {
  const c = runCounts(run)
  const phases = run.phases.map((p) => {
    const of = run.agents.filter((a) => a.phase === p.title)
    return { title: p.title, agents: of.length, ...(of.length ? { done: of.filter((a) => a.status === 'done').length } : {}) }
  })
  const failures = run.agents
    .filter((a) => a.status === 'error')
    .slice(0, voice ? 3 : 8)
    .map((a) => ({ agent: a.seq, label: a.label, error: clip(a.error ?? 'failed', 200) }))
  const skipped = run.agents.filter((a) => a.status === 'skipped').length
  let result: unknown
  let cut: string | undefined
  if (run.result !== undefined) {
    const v = resultValue(run.result)
    if (voice) result = clip(typeof v === 'string' ? v : json(v), 600)
    else if (run.result.length > resultChars) {
      result = clip(typeof v === 'string' ? v : run.result, resultChars)
      cut = `The result is ${run.result.length} characters — cut to ${resultChars} to fit this chat’s context. The whole result is on the run’s card in the chat.`
    } else result = v
  }
  return {
    run: run.id,
    name: run.meta.name,
    status: run.status,
    ...(run.status === 'running'
      ? {
          phase: run.phase ?? null,
          working: run.agents
            .filter((a) => a.status === 'running')
            .slice(0, 12)
            .map((a) => a.label)
        }
      : {}),
    phases,
    agents: { done: c.done, failed: c.failed, total: c.total, ...(c.running ? { running: c.running } : {}), ...(c.waiting ? { waiting: c.waiting } : {}), ...(skipped ? { skipped } : {}) },
    spent: run.budget.spent,
    budget: run.budget.total ?? 'no limit',
    seconds: Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000),
    ...(failures.length ? { failures } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(cut ? { result_note: cut } : {}),
    ...(run.error ? { error: run.error, ...(run.line ? { line: run.line } : {}) } : {}),
    ...(run.status !== 'running' && run.logs.length ? { logs: run.logs.slice(-6).map((l) => l.text) } : {})
  }
}

/** A thread trimmed to about `chars`: per-field caps, then the oldest steps after the task go. */
function fitTranscript(items: TranscriptItem[], chars: number): TranscriptItem[] {
  const cap = Math.max(160, Math.floor(chars / 4))
  let out: TranscriptItem[] = items.map((it) => ({
    role: it.role,
    text: clip(it.text, cap),
    ...(it.reasoning ? { reasoning: clip(it.reasoning, Math.floor(cap / 2)) } : {}),
    ...(it.tools?.length ? { tools: it.tools.map((t) => ({ name: t.name, ...(t.args ? { args: clip(t.args, 200) } : {}), ...(t.result ? { result: clip(t.result, Math.floor(cap / 2)) } : {}), ...(t.error ? { error: true } : {}) })) } : {})
  }))
  while (out.length > 2 && size(out) > chars) out = [out[0], ...out.slice(2)]
  return out
}

/**
 * A run as it's stored on its tool call / note: the whole result (what the model may only read part of), every agent
 * kept, its prompt, result and thread trimmed to fit ~150 KB (the result too, only when nothing else is left to trim).
 */
export function forCard(run: WorkflowRunView): WorkflowRunView {
  const n = Math.max(1, run.agents.length)
  const shrink = (per: number, threads: boolean, resultMax: number): WorkflowRunView => ({
    ...run,
    ...(run.result !== undefined ? { result: clip(run.result, resultMax) } : {}),
    ...(run.error ? { error: clip(run.error, 2000) } : {}),
    logs: run.logs.slice(-100).map((l) => ({ ...l, text: clip(l.text, 300) })),
    agents: run.agents.map((a) => {
      const { transcript, ...rest } = a
      return {
        ...rest,
        prompt: clip(a.prompt, Math.min(1500, Math.max(200, Math.round(per * 0.15)))),
        ...(a.result ? { result: clip(a.result, Math.min(WORKFLOW_LIMITS.agentResultChars, Math.max(300, Math.round(per * 0.35)))) } : {}),
        ...(a.error ? { error: clip(a.error, 600) } : {}),
        ...(threads && transcript?.length ? { transcript: fitTranscript(transcript, Math.round(per * 0.5)) } : {})
      }
    })
  })
  const whole = WORKFLOW_LIMITS.resultChars
  let per = Math.floor(120_000 / n)
  let out = shrink(per, true, whole)
  while (size(out) > CARD_MAX && per > 400) {
    per = Math.floor(per / 2)
    out = shrink(per, true, whole)
  }
  if (size(out) <= CARD_MAX) return out
  out = shrink(per, false, whole)
  return size(out) > CARD_MAX ? shrink(per, false, 20_000) : out
}

/** The note a background run leaves in its chat (`voice`: a line or two to be told at a pause). */
function runNote(run: WorkflowRunView, voice = false): string {
  const c = runCounts(run)
  const secs = Math.max(1, Math.round(((run.endedAt ?? Date.now()) - run.startedAt) / 1000))
  const took = secs >= 60 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${secs}s`
  const name = `Workflow “${run.meta.name}”`
  const head = run.status === 'done' ? `${name} finished` : run.status === 'cancelled' ? `${name} was stopped` : `${name} failed`
  const v = run.result !== undefined ? resultValue(run.result) : undefined
  const result = v === undefined ? '' : typeof v === 'string' ? v : json(v)
  if (voice) return run.status === 'done' ? `${head}: ${clip(result, 600)}` : `${head}${run.error ? `: ${clip(run.error, 200)}` : '.'}`
  const stats = `${c.total} agent${c.total === 1 ? '' : 's'} (${c.done} done${c.failed ? `, ${c.failed} failed` : ''}) · ${tok(run.budget.spent)} output tokens · ${took}`
  const body = run.status === 'done' ? `Result:\n${clip(result, 8000)}` : `${run.error ?? ''}${run.line ? ` (line ${run.line})` : ''}`
  return `${head} — ${stats}.${body.trim() ? `\n\n${body}` : ''}`
}

/**
 * A background run ended: its result goes into the chat as a note carrying the run (its card), or — in a voice call on
 * that chat — is told at the next pause, the run kept on the tool call that started it.
 */
export async function deliverWorkflow(run: WorkflowRunView): Promise<void> {
  try {
    const card = forCard(run)
    const voice = await import('@/lib/voice-chat/conversation')
    if (voice.voiceAnnounce(run.chatId, runNote(run, true))) {
      // The call that started it: the one whose result names the run (providers reuse call ids), else the newest.
      if (run.callId)
        voice.voicePatch(run.chatId, (c) => {
          const calls = c.messages.flatMap((m) => (m.toolCalls ?? []).filter((t) => t.id === run.callId))
          const target = calls.find((t) => resultRun(t.result) === run.id) ?? calls[calls.length - 1]
          return target ? { ...c, messages: c.messages.map((m) => (m.toolCalls?.includes(target) ? { ...m, toolCalls: m.toolCalls.map((t) => (t === target ? { ...t, workflow: card } : t)) } : m)) } : c
        })
      return
    }
    await appendToChat(run.chatId, { id: nanoid(10), role: 'user', content: runNote(run), createdAt: Date.now(), note: true, workflow: card })
  } finally {
    undelivered.delete(run.id)
  }
}

// Dev (and `--mode development` test builds): drive and inspect runs.
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__workflows = { useWorkflows, startWorkflow, cancelWorkflow, chatBudget }
