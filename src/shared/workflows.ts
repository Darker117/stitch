// Multi-agent workflows — "Ultra" on the effort slider ("Ultracode" in code chats). With it on, the agent writes a
// workflow: a short JavaScript script that hands the work to many helper agents in phases (`agent()`, `pipeline()`,
// `parallel()`, `phase()`, `log()`), and Stitch runs it in the background as a workflow run — each agent its own
// conversation (a thread), as many at once as memory allows — then hands the script's result back to the agent,
// combined. The chat's card follows the run by its phases and opens each thread; a budget caps what a chat's runs
// may spend.
//
// Where it runs:
// - Stitch's own agent loop: the `workflow` app tool (`lib/agent/tools/workflows.ts`), the engine in
//   `lib/agent/workflows.ts` (script in the hardened sandbox worker, every agent = Stitch's loop on an in-memory chat,
//   like `spawn_subagents`), the script contract in `@shared/workflow-script` (meta, schema checks, the prelude).
// - DeepSeek Harness: dsh's own `workflow` tool (same contract; its helpers can edit files) — each prompt of an Ultra
//   turn carries `ultraTurnNote`, which is the user's explicit ask dsh's tool wants (not a voice turn's: dsh's tool
//   runs in the foreground). Other harnesses (Codex, Gemini CLI, Hermes) get Stitch's `workflow` tool over MCP, while
//   the chat is on Ultra or the agent may use the agents tool area.
// Helper agents never get more tools than the agent that runs the workflow, and the chat's budget is one ledger for all
// of its runs: once it's spent, agent() gives null.
//
// This file is pure (types, labels, the prompt texts): the renderer, main and tests share it.

import type { TranscriptItem } from './subagents'
import type { ThinkingEffort } from './llm-params'

// ─── Ultra / Ultracode ───────────────────────────────────────────────────────

/** What the top stop of the effort slider is called: Ultracode in code chats, Ultra everywhere else. */
export type UltraKind = 'ultra' | 'ultracode'

/** Built-in agents that work on code. */
const CODE_AGENTS = new Set(['coder'])

/**
 * A chat is a code chat when it works in a workspace folder — its own, or the default folder of its agent (`agent` =
 * the chat's agent, when the caller has it) — or runs a coding agent.
 */
export function ultraKindOf(chat: { agent?: { agentId?: string; workspaceId?: string } } | undefined, agent?: { workspaceId?: string }): UltraKind {
  const a = chat?.agent
  return a?.workspaceId || agent?.workspaceId || (a?.agentId && CODE_AGENTS.has(a.agentId)) ? 'ultracode' : 'ultra'
}

export function ultraLabel(kind: UltraKind): string {
  return kind === 'ultracode' ? 'Ultracode' : 'Ultra'
}

export function isUltra(e: ThinkingEffort | undefined): boolean {
  return e === 'ultra'
}

/** The slider's help for the top stop. */
export function ultraHelp(kind: UltraKind): string {
  return kind === 'ultracode'
    ? 'Max thinking, and the agent runs your task as a workflow: helper agents read the code, plan, build and review it in parallel phases, check each other’s work and report back combined. The most thorough — and it uses your limits far faster.'
    : 'Max thinking, and the agent runs your request as a workflow: many helper agents take it in parallel phases, check each other and report back combined. The most thorough — and it uses your limits far faster.'
}

/** Budget choices (output tokens a chat's runs may spend in all; null = no limit). */
export const ULTRA_BUDGETS: (number | null)[] = [null, 100_000, 250_000, 500_000, 1_000_000, 2_000_000]

export function budgetLabel(n: number | null | undefined): string {
  if (!n) return 'No limit'
  return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`
}

// ─── Runs ────────────────────────────────────────────────────────────────────

export const WORKFLOW_LIMITS = {
  /** Agents one run may start (a runaway-loop backstop). */
  agents: 200,
  /** Agents at once on hosted models (local ones: the memory plan decides). */
  hostedParallel: 8,
  /** Steps (tool calls) each agent may take. */
  agentSteps: 24,
  /** The script's own computing (endless loops), ms — paused while agents work. */
  cpuMs: 20_000,
  /** The whole run, ms. */
  wallMs: 6 * 60 * 60 * 1000,
  /** Characters of the script's result the agent reads back. */
  resultChars: 50_000,
  /** Characters of each agent's result kept on the card. */
  agentResultChars: 8_000,
  /** Progress lines kept. */
  logs: 200,
  /** Characters of a script. */
  scriptChars: 60_000
}

export type WorkflowStatus = 'running' | 'done' | 'error' | 'cancelled'
export type WorkflowAgentStatus = 'waiting' | 'running' | 'done' | 'error' | 'cancelled' | 'skipped'

/** The script's `meta`. */
export interface WorkflowMeta {
  /** Short kebab-case name. */
  name: string
  description: string
  whenToUse?: string
  phases?: { title: string; detail?: string }[]
}

/** One `agent()` call of a run — a thread on the card. */
export interface WorkflowAgentView {
  /** 1-based, in the order the script called agent(). */
  seq: number
  label: string
  /** Its phase (opts.phase, else the phase current when it was called). */
  phase?: string
  /** The prompt it got (trimmed). */
  prompt: string
  status: WorkflowAgentStatus
  /** Waiting for a free slot (the run's concurrency, the model's parallel slots). */
  waitingFor?: 'slot'
  /** The model it runs on (label). */
  model?: string
  steps: number
  startedAt?: number
  endedAt?: number
  /** Its final text, or the checked object as JSON (trimmed). */
  result?: string
  error?: string
  /** Output tokens it spent (thinking included). */
  spent: number
  /** Context use at its last request. */
  usage?: { used: number; limit?: number }
  /** Its conversation (hidden on the card until revealed). */
  transcript?: TranscriptItem[]
}

export interface WorkflowLog {
  at: number
  text: string
  phase?: string
}

export interface WorkflowPhaseView {
  title: string
  detail?: string
  startedAt?: number
}

export interface WorkflowRunView {
  id: string
  chatId: string
  /** The tool call that started it (its card shows it live). */
  callId?: string
  meta: WorkflowMeta
  status: WorkflowStatus
  /** The phase the script is in now. */
  phase?: string
  /** meta.phases, then any other phase() titles, in the order they appeared. */
  phases: WorkflowPhaseView[]
  agents: WorkflowAgentView[]
  logs: WorkflowLog[]
  /** Started from voice chat / a harness / wait off: results arrive as a note in the chat. */
  background: boolean
  /** Agents at once. */
  parallel: number
  /** The memory plan in words. */
  plan: string
  /** Output tokens: what this run may spend (null = no limit) and has spent. */
  budget: { total: number | null; spent: number }
  /** The script's return value as JSON (trimmed). */
  result?: string
  error?: string
  /** Where in the script it failed. */
  line?: number
  startedAt: number
  endedAt?: number
}

/** The id a tool call's run has (its card finds the live run by it). */
export function workflowRunId(chatId: string, callId: string): string {
  return `${chatId}:${callId}`
}

/** Output tokens a chat's earlier runs spent (on its tool calls and notes), for the chat's budget. */
export function chatWorkflowSpend(messages: { toolCalls?: { workflow?: { id: string; budget: { spent: number } } }[]; workflow?: { id: string; budget: { spent: number } } }[], skip?: Set<string>): number {
  let n = 0
  const seen = new Set<string>(skip)
  for (const m of messages) {
    for (const w of [...(m.toolCalls ?? []).map((t) => t.workflow), m.workflow]) {
      if (!w || seen.has(w.id)) continue
      seen.add(w.id)
      n += w.budget.spent || 0
    }
  }
  return n
}

/**
 * The chat budget's ledger: what the chat's runs held live (`live`: going, or ended before their card or note is in)
 * spent, plus what its cards and notes kept of the others.
 */
export function chatLedgerSpend(chatId: string, messages: Parameters<typeof chatWorkflowSpend>[0], live: Pick<WorkflowRunView, 'id' | 'chatId' | 'budget'>[]): number {
  const mine = live.filter((r) => r.chatId === chatId)
  return chatWorkflowSpend(messages, new Set(mine.map((r) => r.id))) + mine.reduce((n, r) => n + (r.budget.spent || 0), 0)
}

/** "3 of 12 agents · 41.2k tokens" */
export function runCounts(run: Pick<WorkflowRunView, 'agents' | 'budget'>): { done: number; running: number; waiting: number; failed: number; total: number } {
  let done = 0
  let running = 0
  let waiting = 0
  let failed = 0
  for (const a of run.agents) {
    if (a.status === 'done') done++
    else if (a.status === 'running') running++
    else if (a.status === 'waiting') waiting++
    else if (a.status === 'error') failed++
  }
  return { done, running, waiting, failed, total: run.agents.length }
}

// ─── What the agent is told ──────────────────────────────────────────────────

/**
 * The system prompt section for Stitch's own loop while the chat is on Ultra / Ultracode. `askFirst` = renders need the
 * user's yes in this chat; `voice` = a voice call. Nothing live in it (how many agents run at once changes as models
 * load: each run's result and plan say it), so the system prompt stays the same from turn to turn.
 */
export function workflowGuide(opts: { kind: UltraKind; askFirst?: boolean; voice?: boolean }): string {
  const name = ultraLabel(opts.kind)
  const code = opts.kind === 'ultracode'
  return [
    `## ${name}: multi-agent workflows`,
    `The user turned the effort slider up to ${name}: they opted into multi-agent orchestration for this chat. Optimize for the most thorough, correct result — not the fastest or cheapest. For every substantive task, write a workflow and run it with the \`workflow\` tool (action "run"): a short JavaScript script that hands the work to helper agents in phases, checks what they find and combines it. Work alone only on conversational turns or trivial one-step requests.`,
    'How a good run goes: scout first yourself when you need to (look at what there is, find the pieces), then run the workflow over them. Read each result before deciding the next step — for big jobs several workflows in a row (understand → plan → do → check) are normal.',
    '',
    '### The script',
    'Plain JavaScript (not TypeScript), with top-level await. It starts with a plain literal:',
    "  export const meta = { name: 'short-kebab-name', description: 'one line', phases: [{ title: 'Find' }, { title: 'Check' }] }",
    'then the body, which ends with `return <value>` (JSON — the tool hands it back to you).',
    'Hooks:',
    '- `agent(prompt, opts?)` → Promise: one helper agent works the task to the end with its own tools. It does NOT see this chat: the prompt must hold everything it needs (ids, names, what to return). Resolves to its final text — or, with `opts.schema` (JSON Schema: type / properties / required / items / enum), to a checked object. Resolves `null` when it fails or once the budget is spent (use `.filter(Boolean)`). opts: `label` (shown on the card), `phase` (its group), `schema`, `tools` (`"all"`, `"none"` or tool areas, e.g. `["images", "music"]` — helpers never get more than your own areas; default: yours), `model` (`"connectorId::model"` or a model name; default: this chat’s), `effort` (`"off"`…`"max"`: its own thinking), `instructions`.',
    '- `pipeline(items, stage1, stage2, …)` → each item runs through every stage on its own, with no waiting between stages; a stage gets `(previous, item, index)`; a stage that throws drops that item to null. The DEFAULT for multi-stage work.',
    '- `parallel([() => agent(…), …])` → runs them at once and waits for ALL (a barrier) — only when the next step needs every result together (dedupe, merge, stop early when nothing was found). A thunk that throws gives null.',
    '- `phase(title)` starts a phase (use the titles in meta.phases); `log(text)` = a progress line the user sees; `args` = the run’s args; `budget` = `{ total, spent(), remaining() }` in output tokens (the chat’s Ultra budget, shared by its runs; agent() gives null once the budget is spent — return what you have).',
    'The script has no network, files or timers — agents do the work, the script only coordinates them.',
    '',
    'Example:',
    "  export const meta = { name: 'pick-a-title', description: 'Three takes on a title, judged', phases: [{ title: 'Draft' }, { title: 'Judge' }] }",
    "  phase('Draft')",
    "  const takes = (await parallel(['playful', 'dramatic', 'minimal'].map((tone) => () =>",
    "    agent(`Suggest 5 ${tone} titles for a song about <…>. Return them as JSON.`, { label: `titles:${tone}`, schema: { type: 'object', properties: { titles: { type: 'array', items: { type: 'string' } } }, required: ['titles'] } })",
    '  ))).filter(Boolean)',
    "  phase('Judge')",
    "  return await agent(`Pick the best title of these and say why: ${JSON.stringify(takes)}`, { label: 'judge' })",
    '',
    'Patterns (combine them): adversarial verify (2–3 skeptics told to refute each finding — keep what survives), judge panel (several attempts from different angles, scored, the winner improved with the best of the rest), loop until dry (keep searching until two rounds bring nothing new), completeness critic (a last agent asks what’s missing). Don’t cap coverage silently — `log()` what was left out.',
    code
      ? 'Code: work in phases — understand (readers over the parts of the code) → design (2–3 approaches, judged) → change → review (reviewers by dimension: correctness, security, does it run) → fix. Helper agents get this chat’s tools: when they can’t edit files, have them read, plan and review, and make the changes yourself from what they found. Never let two agents change the same file.'
      : '',
    `Size: Stitch runs as many agents at once as memory and the model’s parallel slots allow (the run’s result and plan say how many); the rest wait for a slot. Keep a run to about 5–30 agents unless the job really needs more (never over ${WORKFLOW_LIMITS.agents}).`,
    opts.askFirst ? 'In this chat the user approves every render first: helper agents don’t render — they report what they would make, and you ask the user.' : '',
    opts.voice ? 'In voice chat a workflow runs in the background: say in a few words what you started; its result comes to you at a pause — then tell the user briefly.' : '',
    'Afterwards: check what came back and answer with the combined result, saying briefly what the workflow did (its phases, how many agents). The run’s card shows every agent’s conversation.'
  ]
    .filter((l) => l !== '')
    .join('\n')
}

/**
 * The note each prompt of an Ultra / Ultracode turn carries on an agent harness (its own system prompt can't be
 * changed per turn). `nativeWorkflow` = the harness has its own `workflow` tool (DeepSeek Harness); else it uses
 * Stitch's over MCP.
 */
export function ultraTurnNote(kind: UltraKind, nativeWorkflow: boolean): string {
  const name = ultraLabel(kind)
  const tool = nativeWorkflow
    ? 'your `workflow` tool (this note is the user’s explicit ask for workflows and multi-agent orchestration)'
    : 'Stitch’s `workflow` tool (in the stitch tools: action "run" with a JavaScript script — its description has the format). Its agents are Stitch’s own: they use Stitch’s app tools and can’t edit files, so use them to research, read, review and verify, and make file changes yourself'
  return [
    `<stitch-mode>${name} is on — the user turned Stitch’s effort slider all the way up: they opted into multi-agent orchestration for this chat.`,
    `Optimize for the most exhaustive, correct result, not the fastest or cheapest. For every substantive task, write and run a workflow with ${tool}: scout first to find the pieces, then fan out (pipeline by default), verify adversarially and synthesize; for big jobs several workflows in a row (understand → design → implement → review) are normal.`,
    'Work solo only on conversational or trivial turns.</stitch-mode>'
  ].join(' ')
}
