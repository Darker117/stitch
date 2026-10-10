// The chat's workflow card (a `workflow` run call, or the note a background run leaves): the run by its phases — a rail
// of phases (done / now / still to come) and under each its threads, one per agent() call: a dot and a line that grows
// to a dot at its end while the agent works, filled once it's done — each opening to the agent's whole conversation;
// then the run's progress lines, its budget and the combined result. Live from `useWorkflows`; afterwards from what the
// call / note kept (`ChatToolCall.workflow`, `ChatMessage.workflow`). Once the run and its turn are over it folds into
// one line ("Workflow fox-research · 12 agents · done in 3m 10s"). The card is its own size container (`@container/wf`):
// its rows compact by the card's width, not the window's — the floating System Director, Workflow Builder and Director
// windows are narrow on a wide screen, where `max-md` never applies. Under 600 px the model chips and a folded phase's
// dots go; under 460 px a thread row is its name and a short line and a phase's count moves under its title, as on phones.
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Check, ChevronDown, CircleSlash, Copy, Square, Workflow } from 'lucide-react'
import { formatTokens } from '@shared/context'
import type { TranscriptItem } from '@shared/subagents'
import { runCounts, type WorkflowAgentStatus, type WorkflowAgentView, type WorkflowRunView } from '@shared/workflows'
import type { ChatToolCall, ID } from '@shared/types'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { callRunId, cancelWorkflow, useWorkflows } from '@/lib/agent/workflows'
import { Button, IconButton } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { toast } from '@/stores/toast'
import { TranscriptView } from './Transcript'

/** Threads a phase shows before "Show all" (a run may have dozens). */
const VISIBLE = 8
/** Progress lines shown before "Show all". */
const LOG_LINES = 3

/** A section folding open / shut. */
const folds = { initial: { height: 0, opacity: 0 }, animate: { height: 'auto', opacity: 1 }, exit: { height: 0, opacity: 0 } }

// ─── The call / note → the run ─────────────────────────────────────────────

/** What a `workflow` call does: its action, `run` when it only carries a script (the tool's default). */
export function workflowAction(call: ChatToolCall): string {
  const a = typeof call.args?.action === 'string' ? call.args.action.trim() : ''
  return a || (call.args?.script !== undefined || call.args?.meta !== undefined ? 'run' : '')
}

/** A call that started a run — its card stays in view below the turn's actions. */
export function isWorkflowRun(call: ChatToolCall): boolean {
  return call.name === 'workflow' && !call.harness && (!!call.workflow || workflowAction(call) === 'run')
}

/** The run's name before there is a run: the meta parameter, else the script's `export const meta` literal. */
function nameFromArgs(args: Record<string, unknown> | undefined): string | undefined {
  let meta = args?.meta
  if (typeof meta === 'string') {
    try {
      meta = JSON.parse(meta) as unknown
    } catch {
      meta = undefined
    }
  }
  if (meta && typeof meta === 'object' && typeof (meta as { name?: unknown }).name === 'string') return (meta as { name: string }).name
  const script = typeof args?.script === 'string' ? args.script : ''
  return /export\s+const\s+meta\s*=\s*\{[\s\S]*?\bname\s*:\s*(['"`])([^'"`\n]{1,80})\1/.exec(script)?.[2]
}

function parsed(result?: string): { run?: unknown; error?: unknown } {
  try {
    const j = JSON.parse(result ?? '{}') as unknown
    return j && typeof j === 'object' ? (j as { run?: unknown; error?: unknown }) : {}
  } catch {
    return {}
  }
}

/** The id a call's run has: as kept, or as the result named it (background runs). */
function keptRunId(call: ChatToolCall): string | undefined {
  if (call.workflow?.id) return call.workflow.id
  const r = parsed(call.result).run
  return typeof r === 'string' && r ? r : undefined
}

/**
 * The run a call's card follows: as kept / named, else — only while the call is still going (a finished call that
 * kept nothing never had a run) — the live run started from this call id (`callRunId`: the id may carry a `#2` when
 * an earlier run of the chat had the provider's call id; `since` = the call's message, so an earlier reply's run
 * with that call id still going in the background isn't taken for it).
 */
function useCallRunId(call: ChatToolCall, chatId?: ID, since?: number): string | undefined {
  const exact = keptRunId(call)
  const going = call.status === 'running' || call.status === 'pending' || call.status === 'approved'
  const fallback = useWorkflows((s) => (!exact && going && chatId ? callRunId(s.runs, chatId, call.id, since) : undefined))
  return exact ?? fallback
}

const CALL_LABELS: Record<string, [string, string]> = {
  run: ['Running workflow', 'Ran workflow'],
  status: ['Checking on workflow', 'Checked on workflow'],
  wait: ['Waiting for workflow', 'Waited for workflow'],
  cancel: ['Stopping workflow', 'Stopped workflow'],
  list: ['Listing workflows', 'Listed workflows']
}

/** How a `workflow` call names itself in the turn's actions: its label and the run it's about. */
export function workflowCallMeta(call: ChatToolCall): { label: string; detail: string } {
  const action = workflowAction(call)
  const [going, done] = CALL_LABELS[action] ?? ['Workflow', 'Workflow']
  let label = call.status === 'done' || call.status === 'error' ? done : call.status === 'rejected' ? 'Workflow' : going
  if (action === 'run' && (call.status === 'error' || call.workflow?.status === 'error')) label = 'Workflow failed'
  else if (action === 'run' && call.workflow?.status === 'cancelled') label = 'Workflow stopped'
  if (action === 'run') return { label, detail: call.workflow?.meta.name ?? nameFromArgs(call.args) ?? '' }
  if (action === 'list') return { label, detail: '' }
  const ref = typeof call.args?.run === 'string' ? call.args.run.trim() : ''
  const named = ref ? Object.values(useWorkflows.getState().runs).find((r) => r.id === ref || r.id.endsWith(`:${ref}`))?.meta.name : undefined
  return { label, detail: named ?? ref }
}

/** The run a card shows: the live one (`useWorkflows`) by its id, else the copy the call / note kept. */
export function useWorkflowRun(id: string | undefined, stored?: WorkflowRunView): { run?: WorkflowRunView; live: boolean } {
  const live = useWorkflows((s) => (id ? s.runs[id] : undefined))
  return live ? { run: live, live: true } : { run: stored, live: false }
}

/**
 * A `workflow` run call's card: the live run, else what the call kept, else (still starting, or run elsewhere) its
 * name. `since` = when the call's message was written.
 */
export function WorkflowCallCard({ call, chatId, turn, since }: { call: ChatToolCall; chatId?: ID; turn?: boolean; since?: number }): React.JSX.Element {
  const { run, live } = useWorkflowRun(useCallRunId(call, chatId, since), call.workflow)
  if (run) return <WorkflowCard run={run} live={live} turn={turn} />
  const name = nameFromArgs(call.args) ?? 'workflow'
  const going = call.status === 'running' || call.status === 'pending' || call.status === 'approved'
  // A script that didn't parse or check never became a run: the tool's error says where.
  const err = parsed(call.result).error
  const error = typeof err === 'string' ? err : call.status === 'error' ? call.result || 'It didn’t start.' : undefined
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline overflow-hidden rounded-2xl">
      <div className="flex items-center gap-2.5 px-3.5 py-2.5 max-md:px-3">
        <span className={cn('clay grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5', error ? 'clay-danger text-danger' : going ? 'glow-accent' : 'text-fg-2')}>
          <Workflow />
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-2 text-[12.5px]">
          <span className="shrink-0 font-medium">Workflow</span>
          <NameChip name={name} />
          <span className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] text-fg-3">
            {going ? (
              <>
                <Loader size={12} className="shrink-0" />
                Starting…
              </>
            ) : error ? (
              <span className="text-danger">didn’t start</span>
            ) : (
              'ran in the background'
            )}
          </span>
        </span>
      </div>
      {error && <div className="selectable border-t border-line px-3.5 py-2 text-[11.5px] break-words text-danger max-md:px-3">{error}</div>}
    </motion.div>
  )
}

/** A background run's card under its note (the run as it ended, or live while it's still in this window's store). */
export function WorkflowNoteCard({ run: stored }: { run: WorkflowRunView }): React.JSX.Element {
  const { run, live } = useWorkflowRun(stored.id, stored)
  return <WorkflowCard run={run ?? stored} live={live} />
}

// ─── Small parts ────────────────────────────────────────────────────────────

function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

/** "1:12" — a progress line's time into the run. */
function offset(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const mm = String(Math.floor(s / 60) % 60).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm}:${ss}` : `${Math.floor(s / 60)}:${ss}`
}

/** The clock, ticking each second while something runs. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  return now
}

/** The model most of the run's agents use (rows name theirs only when it differs). */
function commonModel(agents: WorkflowAgentView[]): string | undefined {
  const n = new Map<string, number>()
  for (const a of agents) if (a.model) n.set(a.model, (n.get(a.model) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0]
}

function NameChip({ name }: { name: string }): React.JSX.Element {
  return <span className="milled min-w-0 shrink truncate rounded-full px-2 py-0.5 font-mono text-[11px] leading-4 text-fg">{name}</span>
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success('Copied')
  } catch {
    toast.error('Couldn’t copy')
  }
}

/** JSON pretty-printed (a JSON string as its text); anything else as it is. */
function pretty(text: string): string {
  try {
    const v = JSON.parse(text) as unknown
    return typeof v === 'string' ? v : JSON.stringify(v, null, 2)
  } catch {
    return text
  }
}

/** A result: a short preview that opens to all of it, with a copy button. */
function ResultBlock({ text, label = 'Result' }: { text: string; label?: string }): React.JSX.Element {
  const [all, setAll] = useState(false)
  const body = pretty(text)
  const lines = body.split('\n')
  const long = lines.length > 8 || body.length > 700
  const shown = long && !all ? `${lines.slice(0, 8).join('\n').slice(0, 700)}…` : body
  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-h-6 items-center gap-1.5">
        <span className="label-caps flex-1">{label}</span>
        {long && (
          <button type="button" onClick={() => setAll((a) => !a)} className="clay-ghost rounded-md px-1.5 py-0.5 text-[11px] text-fg-3 hover:text-fg-2 max-md:py-1.5">
            {all ? 'Show less' : 'Show all'}
          </button>
        )}
        <IconButton size="xs" label={`Copy ${label.toLowerCase()}`} onClick={() => void copy(body)} className="max-md:size-8">
          <Copy className="size-3" />
        </IconButton>
      </div>
      <pre className="milled selectable max-h-80 overflow-y-auto rounded-lg px-2.5 py-2 font-mono text-[10.5px] leading-relaxed break-words whitespace-pre-wrap text-fg-2">{shown}</pre>
    </div>
  )
}

// ─── Threads ────────────────────────────────────────────────────────────────

/** A thread's status as shown: in a run nothing runs any more (kept as running, interrupted), working ones read as stopped. */
function shownStatus(a: WorkflowAgentView, frozen: boolean): WorkflowAgentStatus {
  return frozen && (a.status === 'running' || a.status === 'waiting') ? 'cancelled' : a.status
}

/**
 * How far along its line a thread is drawn: done = the whole line; working = an estimate that grows with its steps
 * and time and never reaches the end (an agent's length isn't known up front).
 */
function reach(a: WorkflowAgentView, status: WorkflowAgentStatus, now: number): number {
  if (status === 'done') return 1
  if (status === 'waiting' || status === 'skipped' || !a.startedAt) return 0
  const t = Math.max(0, ((a.endedAt ?? (status === 'running' ? now : a.startedAt)) - a.startedAt) / 1000)
  return 0.08 + 0.84 * (1 - Math.exp(-(a.steps + t / 30) / 5))
}

/** The dot a thread starts with: hollow while it waits, lit inside while it works, filled when done. */
function ThreadNode({ status }: { status: WorkflowAgentStatus }): React.JSX.Element {
  if (status === 'done') return <span className="size-3 shrink-0 rounded-full bg-[image:var(--orb)] shadow-[0_0_7px_-1px_var(--glow)]" />
  if (status === 'error') return <span className="size-3 shrink-0 rounded-full bg-danger shadow-[0_0_7px_-1px_var(--danger)]" />
  return (
    <span className={cn('milled grid size-3 shrink-0 place-items-center rounded-full ring-1', status === 'running' ? 'ring-[color-mix(in_oklab,var(--accent)_60%,transparent)]' : 'ring-fg-3/35')}>
      {status === 'running' && <span className="size-[5px] rounded-full bg-[image:var(--orb)] shadow-[0_0_5px_var(--glow)]" />}
      {(status === 'cancelled' || status === 'skipped') && <span className="h-px w-1.5 rounded-full bg-fg-3/70" />}
    </span>
  )
}

/** The thread's line: a milled groove, the accent drawn along it to a dot at its end (a glint runs along while it works). */
function ThreadLine({ a, status, now }: { a: WorkflowAgentView; status: WorkflowAgentStatus; now: number }): React.JSX.Element {
  if (status === 'waiting')
    return (
      <span className="min-w-6 flex-1 truncate text-[10.5px] text-fg-3 italic max-md:w-16 max-md:flex-none @max-[460px]/wf:w-16 @max-[460px]/wf:flex-none">
        waiting<span className="max-md:hidden @max-[460px]/wf:hidden">{a.waitingFor === 'slot' ? ' for a slot' : ''}</span>
      </span>
    )
  const p = reach(a, status, now)
  const stopped = status === 'cancelled' || status === 'skipped'
  const fill = status === 'error' ? 'bg-danger/75' : stopped ? 'bg-fg-3/35' : 'bg-[image:var(--liquid)]'
  const head =
    status === 'running'
      ? 'size-[7px] bg-[image:var(--orb)] shadow-[0_0_8px_var(--glow)]'
      : status === 'done'
        ? 'size-[6px] bg-[color-mix(in_oklab,var(--accent),white_28%)] shadow-[0_0_5px_var(--glow-soft)]'
        : status === 'error'
          ? 'size-[7px] bg-danger'
          : 'size-[6px] bg-[color:var(--milled)] ring-1 ring-fg-3/50'
  return (
    // overflow-x: clip keeps the travelling head's box from widening any scroll area; its glow still shows above and below.
    <span className="relative h-3 min-w-6 flex-1 overflow-x-clip max-md:w-16 max-md:flex-none @max-[460px]/wf:w-16 @max-[460px]/wf:flex-none" aria-hidden>
      <span className="milled absolute inset-x-[4px] top-1/2 h-[3px] -translate-y-1/2 rounded-full" />
      <span className={cn('absolute inset-x-[4px] top-1/2 h-[3px] -translate-y-1/2', !stopped && status !== 'error' && '[filter:drop-shadow(0_0_3px_var(--glow-soft))]')}>
        <motion.span className={cn('absolute inset-0 overflow-hidden rounded-full', fill)} initial={false} animate={{ clipPath: `inset(0 ${((1 - p) * 100).toFixed(2)}% 0 0 round 9px)` }} transition={{ duration: 0.8, ease }}>
          {status === 'running' && <span data-idle-pause className="absolute inset-0 bg-[linear-gradient(90deg,transparent,rgb(255_255_255/0.7),transparent)] bg-[length:35%_100%] bg-no-repeat [animation:shimmer_1.7s_linear_infinite]" />}
        </motion.span>
      </span>
      {p > 0 && (
        <span className="absolute inset-x-[4px] inset-y-0">
          <motion.span className="absolute inset-0" initial={false} animate={{ x: `${(p * 100).toFixed(2)}%` }} transition={{ duration: 0.8, ease }}>
            <span className={cn('absolute top-1/2 left-0 -translate-x-1/2 -translate-y-1/2 rounded-full', head)} />
          </motion.span>
        </span>
      )}
    </span>
  )
}

/** A thread opened: its numbers, its conversation, and its result or error. */
function ThreadDetail({ a, facts }: { a: WorkflowAgentView; facts: string }): React.JSX.Element {
  const items: TranscriptItem[] = a.transcript?.length ? a.transcript : [{ role: 'user', text: a.prompt }, ...(a.result ? [{ role: 'assistant' as const, text: a.result }] : [])]
  const said = [...items].reverse().find((i) => i.role === 'assistant')?.text.trim()
  // A checked object (opts.schema) isn't the agent's last words: show it as well.
  const result = a.result && a.transcript?.length && a.result.trim() !== said ? a.result : undefined
  const line = [a.model, facts, a.usage ? `context ${formatTokens(a.usage.used)}${a.usage.limit ? ` / ${formatTokens(a.usage.limit)}` : ''}` : ''].filter(Boolean).join(' · ')
  return (
    <div className="mb-1.5 ml-[30px] flex flex-col gap-1.5 pt-0.5 max-md:ml-1.5 @max-[460px]/wf:ml-1.5">
      {line && <div className="text-[10.5px] text-fg-3 tabular-nums">{line}</div>}
      <TranscriptView items={items} className="milled" />
      {result && <ResultBlock text={result} />}
      {a.error &&
        (a.status === 'error' ? (
          <div className="selectable rounded-lg bg-[color-mix(in_oklab,var(--danger)_11%,transparent)] px-2.5 py-1.5 text-[11.5px] break-words text-danger">{a.error}</div>
        ) : (
          // Stopped or never started (the run ended first, its budget ran out): a note, not a failure.
          <div className="selectable text-[11.5px] break-words text-fg-3">{a.error}</div>
        ))}
    </div>
  )
}

function ThreadRow({ a, now, frozen, common }: { a: WorkflowAgentView; now: number; frozen: boolean; common?: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const status = shownStatus(a, frozen)
  const end = a.endedAt ?? (status === 'running' ? now : undefined)
  const seconds = a.startedAt && end ? Math.max(0, Math.round((end - a.startedAt) / 1000)) : undefined
  const model = a.model && a.model !== common ? a.model : undefined
  const facts = [a.steps ? `${a.steps} ${a.steps === 1 ? 'step' : 'steps'}` : '', a.spent ? `${formatTokens(a.spent)} tokens` : '', seconds !== undefined ? duration(seconds * 1000) : ''].filter(Boolean).join(' · ')
  const dim = status === 'cancelled' || status === 'skipped' || status === 'waiting'
  return (
    <motion.div initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: { duration: 0.12 } }} transition={{ duration: 0.3, ease }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={a.status === 'error' && a.error ? a.error : undefined}
        className="group flex min-h-7 w-full items-center gap-2.5 rounded-lg px-1.5 text-left transition-colors hover:bg-white/[0.03] max-md:min-h-10"
      >
        <ThreadNode status={status} />
        <span className={cn('w-[34%] max-w-[15rem] shrink-0 truncate text-[12px] max-md:w-auto max-md:max-w-none max-md:min-w-0 max-md:flex-1 max-md:shrink @max-[460px]/wf:w-auto @max-[460px]/wf:max-w-none @max-[460px]/wf:min-w-0 @max-[460px]/wf:flex-1 @max-[460px]/wf:shrink', dim ? 'text-fg-3' : 'text-fg', status === 'error' && 'text-danger')}>{a.label}</span>
        <ThreadLine a={a} status={status} now={now} />
        {model && <span className="milled max-w-[8rem] min-w-0 shrink truncate rounded-full px-1.5 py-px text-[10px] text-fg-3 max-md:hidden @max-[600px]/wf:hidden">{model}</span>}
        <span className="w-[10.5rem] shrink-0 truncate text-right text-[10.5px] text-fg-3 tabular-nums max-md:hidden @max-[460px]/wf:hidden">{facts}</span>
        <ChevronDown className={cn('size-3 shrink-0 text-fg-3 opacity-50 transition-[transform,opacity] duration-200 group-hover:opacity-100', open && 'rotate-180 opacity-100')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div {...folds} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <ThreadDetail a={a} facts={facts} />
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/** One dot per thread (the threads a list doesn't show, a folded phase): the run's state at a glance. */
function Dots({ agents, frozen, max = 40 }: { agents: WorkflowAgentView[]; frozen: boolean; max?: number }): React.JSX.Element {
  const tone = (s: WorkflowAgentStatus): string =>
    s === 'done'
      ? 'bg-[image:var(--orb)] shadow-[0_0_4px_-1px_var(--glow)]'
      : s === 'running'
        ? 'bg-[color-mix(in_oklab,var(--accent)_30%,transparent)] ring-1 ring-accent'
        : s === 'error'
          ? 'bg-danger'
          : s === 'waiting'
            ? 'milled'
            : 'bg-fg-3/25'
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-[3px]" aria-hidden>
      {agents.slice(0, max).map((a) => (
        <span key={a.seq} className={cn('size-[5px] shrink-0 rounded-full', tone(shownStatus(a, frozen)))} />
      ))}
      {agents.length > max && <span className="pl-0.5 text-[10px] text-fg-3">+{agents.length - max}</span>}
    </span>
  )
}

/** The threads to show while the list is short: the working and failed ones first (following the run), in their order. */
function pick(agents: WorkflowAgentView[]): WorkflowAgentView[] {
  const rank = (a: WorkflowAgentView): number => (a.status === 'running' ? 0 : a.status === 'error' ? 1 : 2)
  const chosen = new Set([...agents].sort((a, b) => rank(a) - rank(b) || a.seq - b.seq).slice(0, VISIBLE))
  return agents.filter((a) => chosen.has(a))
}

function Threads({ agents, now, frozen, common }: { agents: WorkflowAgentView[]; now: number; frozen: boolean; common?: string }): React.JSX.Element {
  const [all, setAll] = useState(false)
  const many = agents.length > VISIBLE + 2
  const shown = many && !all ? pick(agents) : agents
  const hidden = many && !all ? agents.filter((a) => !shown.includes(a)) : []
  return (
    <div className="flex flex-col pt-1">
      <AnimatePresence initial={false}>
        {shown.map((a) => (
          <ThreadRow key={a.seq} a={a} now={now} frozen={frozen} common={common} />
        ))}
      </AnimatePresence>
      {many && (
        <button type="button" onClick={() => setAll((x) => !x)} className="clay-ghost mt-1 ml-1 flex max-w-full items-center gap-2 self-start rounded-md px-2 py-1 text-[11px] text-fg-3 hover:text-fg-2 max-md:min-h-9">
          {!all && <Dots agents={hidden} frozen={frozen} max={28} />}
          <span className="shrink-0">{all ? 'Show fewer' : `Show all ${agents.length}`}</span>
        </button>
      )}
    </div>
  )
}

// ─── Phases ─────────────────────────────────────────────────────────────────

type PhaseState = 'done' | 'now' | 'next' | 'skipped' | 'failed' | 'stopped'

interface Group {
  key: string
  title?: string
  detail?: string
  agents: WorkflowAgentView[]
  state: PhaseState
}

const busy = (a: WorkflowAgentView): boolean => a.status === 'running' || a.status === 'waiting'

/** The run's agents by phase (meta.phases' order, then phase() titles), each with where the run is in it. */
function groupsOf(run: WorkflowRunView, going: boolean): Group[] {
  const titles = new Set(run.phases.map((p) => p.title))
  const byPhase = new Map<string, WorkflowAgentView[]>()
  const loose: WorkflowAgentView[] = []
  for (const a of run.agents) {
    if (a.phase && titles.has(a.phase)) byPhase.set(a.phase, [...(byPhase.get(a.phase) ?? []), a])
    else loose.push(a)
  }
  const cur = run.phases.findIndex((p) => p.title === run.phase)
  let reached = cur
  run.phases.forEach((p, i) => {
    if (p.startedAt !== undefined || byPhase.has(p.title)) reached = Math.max(reached, i)
  })
  // Where an ended run stopped: the furthest phase it reached shows how it ended.
  const ending: PhaseState = run.status === 'error' ? 'failed' : run.status === 'done' ? 'done' : 'stopped'
  const out: Group[] = []
  // Agents started before the first phase() (or in a phase meta doesn't list).
  if (loose.length) out.push({ key: '\u0000loose', agents: loose, state: going && loose.some(busy) ? 'now' : reached < 0 && !going ? ending : 'done' })
  run.phases.forEach((p, i) => {
    const agents = byPhase.get(p.title) ?? []
    // Pipelines run stages side by side: any phase with agents at work is "now".
    const state: PhaseState = going && (i === cur || agents.some(busy)) ? 'now' : i > reached ? (going ? 'next' : 'skipped') : i === reached && !going ? ending : 'done'
    out.push({ key: p.title, title: p.title, detail: p.detail, agents, state })
  })
  return out
}

/** A phase's dot on the rail: filled when done, a lit ring with a soft pulse while it runs, hollow when still to come. */
function PhaseNode({ state }: { state: PhaseState }): React.JSX.Element {
  if (state === 'done')
    return (
      <span className="grid size-4 place-items-center rounded-full bg-[image:var(--orb)] text-accent-fg shadow-[0_0_9px_-2px_var(--glow)]">
        <Check className="size-2.5" strokeWidth={3.2} />
      </span>
    )
  if (state === 'now')
    return (
      <span className="relative grid size-4 place-items-center rounded-full border-[1.5px] border-accent shadow-[0_0_9px_-2px_var(--glow)]">
        <span data-idle-pause className="absolute -inset-px animate-ping rounded-full border border-accent opacity-40 [animation-duration:2.2s]" />
        <span className="size-[6px] rounded-full bg-[image:var(--orb)]" />
      </span>
    )
  if (state === 'failed')
    return (
      <span className="grid size-4 place-items-center rounded-full border-[1.5px] border-danger">
        <span className="size-[6px] rounded-full bg-danger" />
      </span>
    )
  return (
    <span className={cn('milled grid size-4 place-items-center rounded-full ring-1 ring-fg-3/35', state === 'skipped' && 'opacity-50')}>
      {state === 'stopped' && <span className="h-px w-2 rounded-full bg-fg-3/80" />}
    </span>
  )
}

function phaseCount(g: Group): string {
  if (!g.agents.length) return g.state === 'next' ? '' : g.state === 'skipped' ? 'not reached' : ''
  const c = runCounts({ agents: g.agents, budget: { total: null, spent: 0 } })
  const n = `${g.agents.length} ${g.agents.length === 1 ? 'agent' : 'agents'}`
  if (c.done === c.total) return `${n} · all done`
  return [n, c.running && `${c.running} running`, c.done && `${c.done} done`, c.failed && `${c.failed} failed`].filter(Boolean).join(' · ')
}

function PhaseBlock({ g, last, open, onToggle, now, frozen, common }: { g: Group; last: boolean; open: boolean; onToggle: () => void; now: number; frozen: boolean; common?: string }): React.JSX.Element {
  const count = phaseCount(g)
  const lit = g.state === 'done' || g.state === 'now'
  return (
    <div className="relative flex gap-2.5">
      <div className="relative flex w-4 shrink-0 justify-center pt-[5px]">
        <PhaseNode state={g.state} />
        {!last && <span className={cn('absolute top-[25px] -bottom-[3px] w-px', g.state === 'done' ? 'bg-[color-mix(in_oklab,var(--accent)_45%,transparent)]' : 'bg-line')} />}
      </div>
      <div className={cn('min-w-0 flex-1', !last && 'pb-2')}>
        <button type="button" onClick={onToggle} disabled={!g.agents.length} aria-expanded={g.agents.length ? open : undefined} className="group flex min-h-7 w-full min-w-0 items-center gap-2 rounded-lg px-1 text-left max-md:min-h-9">
          <span className="min-w-0 flex-1">
            <span className={cn('block truncate text-[12.5px] font-medium', lit ? 'text-fg' : g.state === 'failed' ? 'text-danger' : 'text-fg-3')}>{g.title ?? 'Agents'}</span>
            {g.detail && <span className="block truncate text-[11px] text-fg-3">{g.detail}</span>}
            {count && <span className="hidden truncate text-[11px] text-fg-3 tabular-nums max-md:block @max-[460px]/wf:block">{count}</span>}
          </span>
          {!open && g.agents.length > 0 && (
            <span className="max-w-[40%] max-md:hidden @max-[600px]/wf:hidden">
              <Dots agents={g.agents} frozen={frozen} max={24} />
            </span>
          )}
          {count && <span className="shrink-0 text-[11px] text-fg-3 tabular-nums max-md:hidden @max-[460px]/wf:hidden">{count}</span>}
          {g.agents.length > 0 && <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 opacity-60 transition-[transform,opacity] duration-300 group-hover:opacity-100', open && 'rotate-180')} />}
        </button>
        <AnimatePresence initial={false}>
          {open && g.agents.length > 0 && (
            <motion.div {...folds} transition={{ duration: 0.3, ease }} className="overflow-hidden">
              <div className="-ml-1.5">
                <Threads agents={g.agents} now={now} frozen={frozen} common={common} />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}

function Phases({ run, going, now, common }: { run: WorkflowRunView; going: boolean; now: number; common?: string }): React.JSX.Element {
  const [opened, setOpened] = useState<Record<string, boolean>>({})
  const frozen = !going
  const groups = groupsOf(run, going)
  if (!run.phases.length) {
    // No phases: the threads straight away.
    return (
      <div className="px-2 pt-2 pb-1.5 max-md:px-1.5">
        {run.agents.length ? <Threads agents={run.agents} now={now} frozen={frozen} common={common} /> : <div className="px-1.5 py-1 text-[11.5px] text-fg-3">{going ? 'Starting its first agents…' : 'No agents ran.'}</div>}
      </div>
    )
  }
  const lastWith = groups.map((g) => g.agents.length > 0).lastIndexOf(true)
  return (
    <div className="px-3.5 pt-2.5 pb-2 max-md:px-3">
      {groups.map((g, i) => {
        // While it runs: the phases at work (and any with failures) open; afterwards the last one and any that failed.
        const auto = going ? g.state === 'now' || g.agents.some((a) => a.status === 'error') : i === lastWith || g.agents.some((a) => a.status === 'error')
        return <PhaseBlock key={g.key} g={g} last={i === groups.length - 1} open={opened[g.key] ?? auto} onToggle={() => setOpened((o) => ({ ...o, [g.key]: !(o[g.key] ?? auto) }))} now={now} frozen={frozen} common={common} />
      })}
    </div>
  )
}

// ─── The rest of the run ────────────────────────────────────────────────────

function Logs({ run }: { run: WorkflowRunView }): React.JSX.Element | null {
  const [all, setAll] = useState(false)
  if (!run.logs.length) return null
  const from = all ? 0 : Math.max(0, run.logs.length - LOG_LINES)
  // Keyed by the line itself: the engine drops the oldest lines past its cap, so positions shift.
  const seen = new Map<string, number>()
  const keyed = run.logs.slice(from).map((l) => {
    const k = `${l.at}:${l.text}`
    const n = seen.get(k) ?? 0
    seen.set(k, n + 1)
    return { l, key: n ? `${k}#${n}` : k }
  })
  return (
    <div className="border-t border-line px-3.5 py-2.5 max-md:px-3">
      <div className="flex min-h-6 items-center gap-2 pb-1">
        <span className="label-caps flex-1">Progress</span>
        {run.logs.length > LOG_LINES && (
          <button type="button" onClick={() => setAll((a) => !a)} className="clay-ghost rounded-md px-1.5 py-0.5 text-[11px] text-fg-3 hover:text-fg-2 max-md:py-1.5">
            {all ? 'Show less' : `Show all ${run.logs.length}`}
          </button>
        )}
      </div>
      <div className={cn('selectable flex flex-col gap-1', all && 'milled max-h-56 overflow-y-auto rounded-lg px-2.5 py-2')}>
        <AnimatePresence initial={false}>
          {keyed.map(({ l, key }) => (
            <motion.div key={key} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease }} className="flex gap-2.5 text-[11.5px] leading-snug">
              <span className="w-10 shrink-0 pt-px font-mono text-[10.5px] text-fg-3 tabular-nums">{offset(l.at - run.startedAt)}</span>
              <span className="min-w-0 break-words text-fg-2">
                {l.phase && <span className="text-fg-3">{l.phase} · </span>}
                {l.text}
              </span>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  )
}

/** Spent against what the run may spend: a milled track, the spend drawn in, a tick where the budget ends. */
function BudgetBar({ budget }: { budget: WorkflowRunView['budget'] }): React.JSX.Element | null {
  const total = budget.total
  if (!total) return null
  const scale = Math.max(total * 1.25, budget.spent)
  const p = Math.min(1, budget.spent / scale)
  const share = budget.spent / total
  const fill = share >= 1 ? 'bg-danger' : share >= 0.8 ? 'bg-warning' : 'bg-[image:var(--liquid)]'
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline gap-2 text-[11px] text-fg-3 tabular-nums">
        <span className="label-caps flex-1">Budget</span>
        <span className={cn(share >= 1 && 'text-danger')}>
          {formatTokens(budget.spent)} of {formatTokens(total)} tokens · {Math.min(999, Math.round(share * 100))}%
        </span>
      </div>
      <div className="relative h-4">
        <span className="milled absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full" />
        <span className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 [filter:drop-shadow(0_0_4px_var(--glow-soft))]">
          <motion.span className={cn('absolute inset-0 rounded-full', fill)} initial={false} animate={{ clipPath: `inset(0 ${((1 - p) * 100).toFixed(2)}% 0 0 round 9px)` }} transition={{ duration: 0.6, ease }} />
        </span>
        <span className="absolute inset-y-0 w-px -translate-x-1/2 bg-fg-2" style={{ left: `${(total / scale) * 100}%` }} title={`Budget: ${formatTokens(total)} tokens`}>
          <span className="absolute -top-[2px] left-1/2 size-[5px] -translate-x-1/2 rounded-full bg-fg-2" />
        </span>
      </div>
    </div>
  )
}

// ─── The card ───────────────────────────────────────────────────────────────

/**
 * A workflow run. `live` = it's the run from `useWorkflows` (it can be stopped, its clock ticks); `turn` = the turn
 * that started it is still going (the card stays open until both are over, unless the user folds it).
 */
export function WorkflowCard({ run, live = false, turn = false }: { run: WorkflowRunView; live?: boolean; turn?: boolean }): React.JSX.Element {
  const going = run.status === 'running' && live
  const [open, setOpen] = useState(going || turn)
  const touched = useRef(false)
  const now = useNow(going)
  useEffect(() => {
    if (touched.current) return
    if (going) {
      setOpen(true)
      return
    }
    if (turn) return
    // Done: a moment to see it end, then it folds into its line.
    const t = setTimeout(() => setOpen(false), 1400)
    return () => clearTimeout(t)
  }, [going, turn])

  const c = runCounts(run)
  const name = run.meta.name || 'workflow'
  const took = duration((run.endedAt ?? (going ? now : run.startedAt)) - run.startedAt)
  const common = commonModel(run.agents)
  const stale = run.status === 'running' && !live
  const agents = `${c.total} ${c.total === 1 ? 'agent' : 'agents'}`
  const status: { icon: React.ReactNode; text: string; tone?: string } = going
    ? { icon: <Loader size={12} className="shrink-0" />, text: open ? `Running · ${took}` : `${c.done} of ${agents} · ${took}` }
    : run.status === 'done'
      ? { icon: <Check className="size-3.5 shrink-0 text-success" />, text: open ? `Done in ${took}` : `${agents} · done in ${took}` }
      : run.status === 'error'
        ? { icon: <AlertTriangle className="size-3.5 shrink-0" />, text: open ? `Failed after ${took}` : `${agents} · failed after ${took}`, tone: 'text-danger' }
        : stale
          ? { icon: <CircleSlash className="size-3.5 shrink-0" />, text: run.background ? 'in the background' : 'interrupted' }
          : { icon: <CircleSlash className="size-3.5 shrink-0" />, text: open ? `Stopped after ${took}` : `${agents} · stopped after ${took}` }
  const facts = [
    `${c.done} of ${agents}`,
    c.running ? `${c.running} running` : '',
    c.waiting ? `${c.waiting} waiting` : '',
    `${formatTokens(run.budget.spent)} tokens`,
    common ? `on ${common}` : '',
    going && run.parallel > 0 ? `${run.parallel} at once` : '',
    going && run.background ? 'in the background' : ''
  ].filter(Boolean)
  const toggle = (): void => {
    touched.current = true
    setOpen((o) => !o)
  }

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline @container/wf overflow-hidden rounded-2xl">
      <div className="flex items-center gap-2 px-3.5 py-2.5 max-md:px-3">
        <button type="button" onClick={toggle} aria-expanded={open} aria-label={`${open ? 'Fold' : 'Open'} workflow ${name} (${status.text})`} className="group flex min-w-0 flex-1 items-center gap-2.5 text-left">
          <span className={cn('clay grid size-7 shrink-0 place-items-center rounded-lg [&>svg]:size-3.5', run.status === 'error' ? 'clay-danger text-danger' : going ? 'glow-accent' : 'text-fg-2')}>
            <Workflow />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2 max-md:flex-wrap max-md:gap-y-0.5 @max-[460px]/wf:flex-wrap @max-[460px]/wf:gap-y-0.5">
              <span className="shrink-0 text-[12.5px] font-medium max-md:hidden @max-[460px]/wf:hidden">Workflow</span>
              <NameChip name={name} />
              <span className={cn('flex min-w-0 shrink-0 items-center gap-1.5 text-[11.5px] text-fg-3 tabular-nums max-md:shrink @max-[460px]/wf:shrink', status.tone)}>
                {status.icon}
                <span className="truncate">{status.text}</span>
              </span>
            </span>
            {open && run.meta.description && <span className="mt-0.5 block truncate text-[11.5px] text-fg-3 max-md:line-clamp-2 max-md:whitespace-normal @max-[460px]/wf:line-clamp-2 @max-[460px]/wf:whitespace-normal">{run.meta.description}</span>}
          </span>
          <ChevronDown className={cn('size-3.5 shrink-0 text-fg-3 opacity-60 transition-[transform,opacity] duration-300 group-hover:opacity-100', open && 'rotate-180')} />
        </button>
        {going && (
          <Button size="xs" variant="ghost" icon={<Square className="size-2.5 fill-current" />} onClick={() => cancelWorkflow(run.id, 'Stopped by the user.')} className="max-md:h-8 max-md:px-2.5">
            Stop
          </Button>
        )}
      </div>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div {...folds} transition={{ duration: 0.32, ease }} className="overflow-hidden">
            <div className="flex flex-col gap-2 border-t border-line px-3.5 py-2.5 max-md:px-3">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-fg-3 tabular-nums">
                {facts.map((f, i) => (
                  <span key={f} className={cn(i === 0 && 'font-medium text-fg-2')}>
                    {i > 0 && <span className="pr-1.5 text-fg-3/60">·</span>}
                    {f}
                  </span>
                ))}
                {c.failed > 0 && (
                  <span className="text-danger">
                    <span className="pr-1.5 text-fg-3/60">·</span>
                    {c.failed} failed
                  </span>
                )}
              </div>
              {going && run.plan && <div className="text-[11px] leading-snug text-fg-3">{run.plan}</div>}
              <BudgetBar budget={run.budget} />
            </div>

            <div className="border-t border-line">
              <Phases run={run} going={going} now={now} common={common} />
            </div>

            <Logs run={run} />

            {(run.result || run.error) && (
              <div className="flex flex-col gap-2 border-t border-line px-3.5 py-2.5 max-md:px-3">
                {run.error &&
                  (run.status === 'error' ? (
                    <div className="flex flex-col gap-1">
                      <span className="label-caps">{run.line ? `Error · line ${run.line}` : 'Error'}</span>
                      <div className="selectable rounded-lg bg-[color-mix(in_oklab,var(--danger)_11%,transparent)] px-2.5 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-danger">{run.error}</div>
                    </div>
                  ) : (
                    // A stopped run keeps why it stopped.
                    <div className="flex items-center gap-2 text-[11.5px] text-fg-3">
                      <CircleSlash className="size-3.5 shrink-0" />
                      <span className="selectable min-w-0 break-words">{run.error}</span>
                    </div>
                  ))}
                {run.result && <ResultBlock text={run.result} />}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
