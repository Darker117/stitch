// App tools: workflow — multi-agent workflows (`@shared/workflows`, the engine in `lib/agent/workflows.ts`). The agent
// writes a short JavaScript script that hands a job to many helper agents in phases; Stitch runs it (as many agents at
// once as memory allows) and hands the script's result back combined. Offered directly while the chat is on Ultra /
// Ultracode (`features/create/agent.ts`), else through the agents group. A typed chat waits for the result; from voice
// chat, a harness or with wait: false it runs in the background and the result arrives in the chat as a note (spoken
// at the next pause in a call). The run's card follows it by its phases and opens every agent's conversation.
import { Workflow } from 'lucide-react'
import { runCounts, workflowRunId, type WorkflowRunView } from '@shared/workflows'
import type { Chat } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'
import { contextLimit } from '../context'
import { cancelWorkflow, deliverWorkflow, forCard, resultCharsFor, runningWorkflows, startWorkflow, useWorkflows, workflowSummary } from '../workflows'
import { fail, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'

/** The tool's name (the agent loop offers it directly on Ultra and never to helper agents). */
export const WORKFLOW_TOOL = 'workflow'

/**
 * How long one `wait` call waits, s: up to 50 in a typed chat, 10 in voice chat, and 45 from a harness — its call is
 * relayed through main, which answers for it after 50 s — default 30 within those.
 */
export function waitSeconds(seconds: unknown, ctx: Pick<AppToolContext, 'source' | 'voice'>): number {
  const max = ctx.voice || ctx.source === 'voice' ? 10 : ctx.source !== 'chat' ? 45 : 50
  return num(seconds, 1, max, Math.min(30, max))
}

/** The model the result is read by: its context window caps what of the result it gets back. */
function readerLlm(ctx: AppToolContext, chat?: Chat | null): LlmChoice | undefined {
  return ctx.llm ?? chat?.llm ?? defaultLlm()
}

const SCRIPT_HELP = [
  'The workflow, plain JavaScript (not TypeScript) with top-level await.',
  'It starts with a plain literal (no expressions): export const meta = { name: "short-kebab-name", description: "one line", phases: [{ title: "Find" }, { title: "Check" }] } — then the body, which ends with `return <value>` (JSON: what you get back).',
  'Hooks: agent(prompt, opts?) → Promise: one helper agent works the task to the end with its own tools and resolves to its final text — or, with opts.schema (JSON Schema: type / properties / required / items / enum), to a checked object; null when it fails (use .filter(Boolean)). It does NOT see this chat: the prompt holds everything it needs (ids, names, what to return).',
  'opts: label (shown on the card), phase (its group), schema, tools ("all", "none" or tool areas such as ["images", "music"] — never more than yours; default: yours), model ("connectorId::model" or a model name; default: this chat’s), effort ("off"…"max": its own thinking), instructions.',
  'pipeline(items, stage1, stage2, …) → each item runs through every stage on its own, no waiting between stages; a stage gets (previous, item, index); a stage that throws drops that item to null. The default for multi-stage work.',
  'parallel([() => agent(…), …]) → runs them at once and waits for all (a barrier — only when the next step needs every result together); a thunk that throws gives null.',
  'phase(title) starts a phase (use meta.phases’ titles); log(text) = a progress line the user sees; args = the run’s args; budget = { total, spent(), remaining() } in output tokens — the chat’s Ultra budget, shared by all its runs: agent() gives null once the budget is spent, so return what you have.',
  'No network, files or timers in the script itself — agents do the work, the script coordinates them.'
].join(' ')

/** The chat a call works for (the parent of the run). */
async function chatOf(ctx: AppToolContext): Promise<Chat | null> {
  const id = ctx.chatId
  if (!id) return null
  return db.get('chats', id) ?? ((await invoke('db:get', 'chats', id).catch(() => null)) as Chat | null)
}

/** A run of this chat: by id, by the call id it was started from (the newest of those), or by its name — default the newest. */
function findRun(ref: string, chatId: string | undefined): WorkflowRunView | undefined {
  const all = Object.values(useWorkflows.getState().runs)
    .filter((r) => !chatId || r.chatId === chatId)
    .sort((a, b) => b.startedAt - a.startedAt)
  if (!ref) return all[0]
  const n = ref.toLowerCase()
  return all.find((r) => r.id === ref) ?? all.find((r) => r.callId === ref || r.id.endsWith(`:${ref}`)) ?? all.find((r) => r.meta.name.toLowerCase() === n)
}

/** One line per run for `list`. */
function listed(r: WorkflowRunView): Record<string, unknown> {
  const c = runCounts(r)
  return {
    run: r.id,
    name: r.meta.name,
    status: r.status,
    ...(r.status === 'running' && r.phase ? { phase: r.phase } : {}),
    agents: `${c.done} of ${c.total} done${c.running ? `, ${c.running} running` : ''}${c.waiting ? `, ${c.waiting} waiting` : ''}${c.failed ? `, ${c.failed} failed` : ''}`,
    spent: r.budget.spent,
    ...(r.background ? { background: true } : {})
  }
}

export const tools: AppTool[] = [
  {
    spec: {
      name: WORKFLOW_TOOL,
      group: 'agents',
      description:
        'Run a workflow: a short JavaScript script that hands a big job to many helper agents in phases — they work at the same time (Stitch runs as many at once as memory and the model’s parallel slots allow), check each other, and the script combines what they return (not a ComfyUI workflow — that’s comfy_workflow). Use it when this chat is on Ultra / Ultracode (the user opted into multi-agent orchestration — its section of your instructions says how) or when the user asks for a workflow or several agents working together; for one or two independent helpers spawn_subagents is simpler. action run (the default when a script is given): typed chats wait for the result; voice chat, harness agents and wait: false run it in the background and the result arrives in this chat as a note. The chat shows the run’s card: its phases and every agent’s conversation. status / wait (up to 50 s a call — 45 s from a harness agent, 10 s in voice chat) / cancel follow one run; list shows this chat’s runs. A chat may cap what all its runs spend together (the Ultra budget, chat {action:"effort", budget}): agent() gives null once the budget is spent. A long result is cut to fit this chat’s context (the run’s card keeps it whole).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['run', 'status', 'wait', 'cancel', 'list'], description: 'Default run when a script is given.' },
          script: { type: 'string', description: `run: ${SCRIPT_HELP}` },
          meta: { type: 'object', description: 'run: the meta object ({ name, description, phases }) when the script has no `export const meta` — then the script is just the body.' },
          args: { description: 'run: any JSON the script reads as `args`.' },
          wait: { type: 'boolean', description: 'run: wait for the result (typed chats; default true). false = it runs in the background and the result arrives as a note.' },
          run: { type: 'string', description: 'status / wait / cancel: the run id `workflow` returned (default: the newest in this chat).' },
          seconds: { type: 'number', description: 'wait: how long (default 30, max 50; from a harness agent max 45, in voice chat max 10).' }
        }
      }
    },
    ui: { running: 'Running a workflow', done: 'Ran a workflow', icon: Workflow, detail: 'action' },
    async run(args, ctx) {
      const action = str(args.action).trim() || (args.script !== undefined || args.meta !== undefined ? 'run' : '')
      if (action === 'run') {
        const script = str(args.script)
        if (!script.trim()) return fail(`run needs script. ${SCRIPT_HELP}`)
        const chat = await chatOf(ctx)
        if (!chat) return fail('Workflows work for a chat — there is none here.')
        const llm = readerLlm(ctx, chat)
        if (!llm) return fail('No text model is set up.')
        const { useVoiceChat } = await import('@/lib/voice-chat/conversation')
        const voiceCall = useVoiceChat.getState().phase !== 'off'
        // A spoken turn can't wait, nor can a harness call (its MCP call times out at 60 s).
        const background = !!ctx.voice || ctx.source !== 'chat' || args.wait === false
        const started = await startWorkflow({
          // (The call's own id, or — an earlier run had it: providers number calls per reply — `<id>#2`…)
          id: ctx.callId ? workflowRunId(chat.id, ctx.callId) : undefined,
          callId: ctx.callId,
          parent: chat,
          llm,
          script,
          meta: args.meta,
          args: args.args,
          background,
          voiceCall,
          signal: ctx.signal
        })
        // A script that doesn't parse or check: the error says where, so the agent can fix it and run it again.
        if (!started.ok) return fail(started.error)
        const { id, run, done } = started
        if (background) {
          void done.then((r) => deliverWorkflow(r))
          return ok({
            run: id,
            started: run.meta.name,
            phases: run.phases.map((p) => p.title),
            parallel: run.parallel,
            plan: run.plan,
            ...(run.budget.total ? { budget: run.budget.total } : {}),
            note: ctx.voice
              ? 'It’s working now. Say in a few words what you started and carry on; its result comes to you at a pause — then tell the user briefly.'
              : ctx.source === 'harness'
                ? 'It runs in Stitch in the background. Follow it with workflow {action:"wait", run} (up to 45 s a call) until it has finished, then read its result there; it also lands in this chat as a note.'
                : 'It runs in the background; its result arrives in this chat as a note. workflow {action:"status"} or {action:"wait"} follows it.'
          })
        }
        const finished = await done
        // Every agent's conversation and the whole result stay on the tool card (the model reads the summary, its
        // result sized to the chat's context: it sits in this turn, which compaction never folds).
        return ok(workflowSummary(finished, !!ctx.voice, resultCharsFor(contextLimit(llm))), { workflow: forCard(finished) })
      }
      if (action === 'list') {
        const all = Object.values(useWorkflows.getState().runs).filter((r) => !ctx.chatId || r.chatId === ctx.chatId)
        const sorted = [...all].sort((a, b) => Number(a.status !== 'running') - Number(b.status !== 'running') || b.startedAt - a.startedAt)
        return ok({ running: runningWorkflows(ctx.chatId).length, runs: sorted.slice(0, 10).map(listed), ...(sorted.length > 10 ? { more: sorted.length - 10 } : {}) })
      }
      if (action !== 'status' && action !== 'wait' && action !== 'cancel') return fail('action is run (with a script), status, wait, cancel or list.')
      const ref = str(args.run).trim()
      const run = findRun(ref, ctx.chatId)
      if (!run) return fail(ref ? `No workflow run "${ref}" in this chat. workflow {action:"list"} shows them.` : 'No workflow runs in this chat yet.')
      const fit = resultCharsFor(contextLimit(readerLlm(ctx, ctx.chatId ? db.get('chats', ctx.chatId) : undefined)))
      if (action === 'status') return ok(workflowSummary(run, !!ctx.voice, fit))
      if (action === 'cancel') {
        if (run.status !== 'running') return ok({ run: run.id, cancelled: false, status: run.status, note: 'It had already ended.' })
        return ok({ run: run.id, cancelled: cancelWorkflow(run.id, 'Cancelled by the agent.') })
      }
      const until = Date.now() + waitSeconds(args.seconds, ctx) * 1000
      const now = (): WorkflowRunView => useWorkflows.getState().runs[run.id] ?? run
      while (Date.now() < until && now().status === 'running') {
        if (ctx.signal?.aborted) break
        await new Promise((r) => setTimeout(r, Math.min(500, Math.max(0, until - Date.now()))))
      }
      return ok(workflowSummary(now(), !!ctx.voice, fit))
    }
  }
]

export function guide(): string {
  return '- A big job for many helpers in phases (look everywhere, build and review, many takes judged): workflow — a short script of agent() calls Stitch runs, then hands back combined. Use it when the chat is on Ultra / Ultracode or the user asks for a workflow; for one or two independent helpers spawn_subagents is simpler.'
}
