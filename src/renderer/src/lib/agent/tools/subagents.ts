// App tools: subagents — the agent hands parts of a job to helpers that work at the same time (or one after another),
// each with its own task, instructions, tool areas, model and workspace (`lib/agent/subagents.ts`). In a typed chat
// it waits for them and reads their reports; from voice chat or a harness they work in the background and their
// results come back as a note in the chat (spoken at the next pause in a call). Memory decides how many run at once.
import { GitFork, ListChecks } from 'lucide-react'
import { APP_TOOL_GROUPS } from '@shared/agents'
import type { Chat } from '@shared/types'
import { invoke } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { db } from '@/stores/db'
import { batchSummary, cancelSubagents, deliverBatch, runningBatches, startBatch, toolGroupsOf, useSubagents, type SubagentSpec } from '../subagents'
import { fail, num, ok, str } from '../helpers'
import type { AppTool } from '../types'

const MAX_TASKS = 8

/** The batch id a call's card finds its live state by. */
export function batchIdOf(chatId: string, callId: string): string {
  return `${chatId}:${callId}`
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'spawn_subagents',
      group: 'agents',
      core: true,
      description:
        'Start subagents: helpers that each work on one part of the job with their own tools at the same time (or one after another), then report back. Use for work that splits into independent pieces (research several things, make several assets, check several places). Each gets a self-contained task (they don’t see this conversation), optional instructions, tool areas, a model and a workspace. Stitch decides how many run at once from memory (the loaded model’s parallel slots, what fits next to it). In a typed chat this waits and returns their reports; in voice chat they work in the background and you’re told when they finish.',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: `1–${MAX_TASKS} subagents.`,
            items: {
              type: 'object',
              properties: {
                task: { type: 'string', description: 'Everything it needs to do the job on its own.' },
                name: { type: 'string', description: 'A short name for the card ("Logo ideas").' },
                instructions: { type: 'string', description: 'How to work (style, limits, what to report).' },
                tools: { type: 'array', items: { type: 'string', enum: [...APP_TOOL_GROUPS.map((g) => g.id), 'all', 'none'] }, description: 'Tool areas it may use (default: the same as you).' },
                model: { type: 'string', description: 'A text model ("connectorId::model" or its name); default: this chat’s.' },
                workspace: { type: 'string', description: 'Workspace name or id it works in (default: this chat’s).' }
              },
              required: ['task']
            }
          },
          mode: { type: 'string', enum: ['parallel', 'sequence'], description: 'parallel (default) or one after another.' },
          wait: { type: 'boolean', description: 'Typed chats: wait for their reports (default true). false = background; results arrive as a note.' }
        },
        required: ['tasks']
      }
    },
    ui: { running: 'Subagents working', done: 'Subagents done', icon: GitFork },
    async run(args, ctx) {
      const raw = Array.isArray(args.tasks) ? args.tasks : []
      const specs: SubagentSpec[] = raw
        .map((t): SubagentSpec | null => {
          if (typeof t === 'string') return t.trim() ? { task: t.trim() } : null
          if (!t || typeof t !== 'object') return null
          const o = t as Record<string, unknown>
          const task = str(o.task ?? o.prompt).trim()
          if (!task) return null
          return { task, name: str(o.name).trim() || undefined, instructions: str(o.instructions).trim() || undefined, tools: toolGroupsOf(o.tools), model: str(o.model).trim() || undefined, workspace: str(o.workspace).trim() || undefined }
        })
        .filter((s): s is SubagentSpec => !!s)
      if (!specs.length) return fail('Give tasks: a list of { task } (each self-contained).')
      if (specs.length > MAX_TASKS) return fail(`At most ${MAX_TASKS} subagents at a time.`)
      const chatId = ctx.chatId
      const chat = chatId ? (db.get('chats', chatId) ?? ((await invoke('db:get', 'chats', chatId).catch(() => null)) as Chat | null)) : null
      if (!chat) return fail('Subagents work for a chat — there is none here.')
      const llm = ctx.llm ?? chat.llm ?? defaultLlm()
      if (!llm) return fail('No text model is set up.')
      const { useVoiceChat } = await import('@/lib/voice-chat/conversation')
      const voiceCall = useVoiceChat.getState().phase !== 'off'
      const background = !!ctx.voice || ctx.source !== 'chat' || args.wait === false
      const mode = str(args.mode) === 'sequence' ? 'sequence' : 'parallel'
      const { id, plan, done } = await startBatch({ id: ctx.callId ? batchIdOf(chat.id, ctx.callId) : undefined, parent: chat, llm, specs, mode, background, voiceCall, signal: ctx.signal })
      if (background) {
        void done.then((b) => deliverBatch(b))
        return ok({
          batch: id,
          started: specs.length,
          plan: plan.note,
          note: ctx.voice
            ? 'They’re working now. Say in a few words what you started and carry on; when they finish you’ll get their results at a pause — then tell the user briefly.'
            : 'They work in the background; their results arrive in this chat as a note. manage_subagents shows progress or waits for them.'
        })
      }
      const b = await done
      // Their conversations stay on the tool card (the model reads only the reports).
      return ok(batchSummary(b), { subagents: b.runs })
    }
  },
  {
    spec: {
      name: 'manage_subagents',
      group: 'agents',
      description: 'Subagents you started: list them (this chat’s, running first), a batch’s status and reports, wait for a batch to finish (up to 50 s per call), or cancel a batch or one subagent.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'status', 'wait', 'cancel'] },
          batch: { type: 'string', description: 'The batch id spawn_subagents returned (default: the newest in this chat).' },
          subagent: { type: 'string', description: 'cancel: one subagent (name or id) instead of the whole batch.' },
          seconds: { type: 'number', description: 'wait: how long (default 30, max 50).' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Checking subagents', done: 'Checked subagents', icon: ListChecks, detail: 'action' },
    async run(args, ctx) {
      const all = Object.values(useSubagents.getState().batches).filter((b) => !ctx.chatId || b.chatId === ctx.chatId)
      const action = str(args.action)
      if (action === 'list') {
        const sorted = [...all].sort((a, b) => Number(!!a.endedAt) - Number(!!b.endedAt) || b.startedAt - a.startedAt)
        return ok({ running: runningBatches(ctx.chatId).length, batches: sorted.slice(0, 10).map((b) => ({ batch: b.id, finished: !!b.endedAt, subagents: b.runs.map((r) => `${r.name}: ${r.status}`) })) })
      }
      const ref = str(args.batch).trim()
      const b = ref ? all.find((x) => x.id === ref || x.id.endsWith(`:${ref}`)) : [...all].sort((x, y) => y.startedAt - x.startedAt)[0]
      if (!b) return fail(ref ? `No batch "${ref}" here.` : 'No subagents in this chat yet.')
      if (action === 'status') return ok(batchSummary(b, !!ctx.voice))
      if (action === 'cancel') {
        const raw = str(args.subagent).trim()
        const name = raw.toLowerCase()
        const run = name ? b.runs.find((r) => r.id === raw || r.name.toLowerCase() === name) ?? b.runs.find((r) => r.name.toLowerCase().includes(name)) : undefined
        if (name && !run) return fail(`No subagent "${str(args.subagent)}" in that batch.`)
        return ok({ cancelled: cancelSubagents(b.id, run?.id) })
      }
      if (action === 'wait') {
        const until = Date.now() + num(args.seconds, 1, ctx.voice ? 10 : 50, 30) * 1000
        while (Date.now() < until && !useSubagents.getState().batches[b.id]?.endedAt) {
          if (ctx.signal?.aborted) break
          await new Promise((r) => setTimeout(r, 500))
        }
        return ok(batchSummary(useSubagents.getState().batches[b.id] ?? b, !!ctx.voice))
      }
      return fail('action is list, status, wait or cancel.')
    }
  }
]

export function guide(): string {
  return '- Work that splits into independent parts: spawn_subagents (each a self-contained task); Stitch runs as many at once as memory allows and you get their reports.'
}
