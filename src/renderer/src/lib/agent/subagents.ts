// Subagents of Stitch's own agent loop (`spawn_subagents`, chat and voice chat): each runs the same loop
// (`features/create/agent.ts runAgent`) on an in-memory chat with an agent made for it — its task, instructions, tool
// groups, model and workspace — while its tools act for the parent chat (renders land there). A batch runs in
// parallel or in sequence under a memory plan (`@shared/subagents planSubagents`: share the loaded model through its
// parallel slots, load another only when it fits next to the voice engine / ComfyUI / what's loaded, else a hosted
// model or the parent's; never unload the user's models; what the batch loaded is let go after). Live state is
// `useSubagents` (the chat's subagent card); a batch started from voice chat or a harness runs in the background and
// its results arrive in the chat as a note — spoken at the next pause when a voice call is on that chat.
// The helper runner itself (`openHelper`) and the memory plan are shared with workflow runs (`workflows.ts`).
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import { APP_TOOL_GROUPS, type AgentDef, type AppToolGroup } from '@shared/agents'
import { approvalModeOf } from '@shared/approvals'
import type { ThinkingEffort } from '@shared/llm-params'
import { helperToolGroups, loadNeed, planSubagents, trimTranscript, type PlanModel, type SubagentBatchView, type SubagentPlan, type SubagentRun, type TranscriptItem } from '@shared/subagents'
import type { Chat, ChatMessage, ChatUsage, ID, LlmConnector } from '@shared/types'
import { invoke, on } from '@/lib/api'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'

export interface SubagentSpec {
  name?: string
  task: string
  instructions?: string
  tools?: 'all' | 'none' | AppToolGroup[]
  /** `connectorId::model`, or a model name / id the user has. */
  model?: string
  /** Workspace name or id. */
  workspace?: string
}

export const useSubagents = create<{ batches: Record<string, SubagentBatchView> }>(() => ({ batches: {} }))

const runHandles = new Map<string, { abort: () => void }>()
const batchStops = new Map<string, AbortController>()
/** Models batches and workflow runs loaded (key → the batches / runs using it), let go when the last one ends. */
const loadedBy = new Map<string, Set<string>>()

const HOSTED_KINDS = new Set<LlmConnector['kind']>(['openai', 'anthropic', 'openrouter', 'gemini', 'abliteration', 'codex'])
const GB = 2 ** 30

function loopback(url: string): boolean {
  try {
    const h = new URL(url).hostname
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
  } catch {
    return true
  }
}

/** A connector that costs no local memory (a provider, or a server on another machine); unknown counts as hosted. */
export function isHostedConnector(conn: LlmConnector | undefined): boolean {
  return !conn || HOSTED_KINDS.has(conn.kind) || (conn.kind === 'openai-compatible' && !loopback(conn.baseUrl))
}

export const keyOf = (llm: LlmChoice): string => `${llm.connectorId}::${llm.model}`
export const choiceOf = (key: string): LlmChoice => {
  const i = key.indexOf('::')
  return { connectorId: key.slice(0, i), model: key.slice(i + 2) }
}

function patchBatch(id: string, fn: (b: SubagentBatchView) => SubagentBatchView): void {
  useSubagents.setState((s) => (s.batches[id] ? { batches: { ...s.batches, [id]: fn(s.batches[id]) } } : s))
}

function patchRun(batch: string, run: string, p: Partial<SubagentRun>): void {
  patchBatch(batch, (b) => ({ ...b, runs: b.runs.map((r) => (r.id === run ? { ...r, ...p } : r)) }))
}

/** A model the user asked for by "connectorId::model", id or name. */
export function findModel(ref: string | undefined): LlmChoice | undefined {
  const r = (ref ?? '').trim()
  if (!r) return undefined
  if (r.includes('::')) {
    const c = choiceOf(r)
    return db.get('connectors', c.connectorId) ? c : undefined
  }
  const n = r.toLowerCase()
  for (const c of db.all('connectors')) {
    if (c.category !== 'llm' || !c.enabled) continue
    const m = (c as LlmConnector).models?.find((x) => x.id.toLowerCase() === n || x.name?.toLowerCase() === n) ?? (c as LlmConnector).models?.find((x) => x.id.toLowerCase().includes(n) || x.name?.toLowerCase().includes(n))
    if (m) return { connectorId: c.id, model: m.id }
  }
  return undefined
}

/** What the planner needs to know about one model. */
async function describe(llm: LlmChoice, mem: { ollama: string[] }): Promise<PlanModel> {
  const conn = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  const info = conn?.models?.find((m) => m.id === llm.model)
  const key = keyOf(llm)
  const label = info?.name ?? llm.model
  if (!conn || isHostedConnector(conn)) return { key, label, place: 'hosted', loaded: true }
  const need = loadNeed(info?.sizeBytes)
  if (conn.kind === 'llamacpp') {
    const st = await invoke('llama:status').catch(() => null)
    const loaded = st?.state === 'running' && st.modelId === llm.model
    return { key, label, place: 'llamacpp', loaded, slots: loaded ? (st?.slots ?? 1) : undefined, needBytes: need }
  }
  if (conn.kind === 'lmstudio') {
    const st = await invoke('llm:loadState', conn.id, llm.model).catch(() => null)
    const loaded = st?.state === 'loaded' || st?.state === 'unsupported'
    return { key, label, place: 'lmstudio', loaded, slots: st?.options?.parallel ?? (loaded ? 1 : undefined), needBytes: need }
  }
  if (conn.kind === 'ollama') return { key, label, place: 'ollama', loaded: mem.ollama.some((n) => n === llm.model || n.startsWith(`${llm.model}:`)), slots: 1, needBytes: need }
  // Strata answers one request at a time unless it runs batch slots: helpers on it share those (it loads by itself).
  if (conn.kind === 'strata') {
    const st = await invoke('strata:status').catch(() => null)
    return { key, label, place: 'local', loaded: true, slots: st?.slots ?? 1 }
  }
  // Another local server (a custom OpenAI-compatible one): Stitch can't see its memory — it answers what it has loaded.
  return { key, label, place: 'local', loaded: true, slots: 2 }
}

/** A hosted model the user has set up (what doesn't fit locally runs there). */
function hostedChoice(): LlmChoice | undefined {
  const d = defaultLlm()
  const dc = d && (db.get('connectors', d.connectorId) as LlmConnector | undefined)
  if (d && dc && HOSTED_KINDS.has(dc.kind)) return d
  const c = db.all('connectors').find((x): x is LlmConnector => x.category === 'llm' && x.enabled && HOSTED_KINDS.has((x as LlmConnector).kind) && !!(x as LlmConnector).models?.length)
  return c ? { connectorId: c.id, model: c.models![0].id } : undefined
}

/** The plan for a batch: who runs on what, how many at once (`autoCap`: workflow runs' cap, see `SubagentPlanInput`). */
export async function planBatch(parent: LlmChoice, specs: SubagentSpec[], mode: 'parallel' | 'sequence', voiceCall: boolean, opts: { autoCap?: number } = {}): Promise<SubagentPlan> {
  const [mem, hw] = await Promise.all([invoke('gpu:memory').catch(() => null), invoke('llama:hardware').catch(() => null)])
  const ollama = (mem?.holders ?? []).filter((h) => h.kind === 'ollama' && !h.pc).flatMap((h) => (h.detail ?? '').split(/,\s*/).filter(Boolean))
  const facts = { ollama }
  const parentModel = await describe(parent, facts)
  const wanted = await Promise.all(specs.map(async (s) => (findModel(s.model) ? describe(findModel(s.model)!, facts) : undefined)))
  const hosted = hostedChoice()
  const local = (mem?.gpus ?? []).filter((g) => g.key.startsWith('local:'))
  return planSubagents({
    parent: parentModel,
    wanted,
    gpus: local.map((g) => ({ key: g.key, free: Math.max(0, g.total - g.used) })),
    ramFree: hw?.ram.free ?? 0,
    // ComfyUI's working room and the display on every GPU of this PC; RAM for the OS and, in a call, listening.
    reserve: local.map((g) => ({ gpu: g.key, bytes: 1.5 * GB })),
    ramReserve: 2 * GB + (voiceCall ? 1 * GB : 0),
    maxParallel: useSettings.getState().settings?.agents?.subagents?.maxParallel,
    ...(opts.autoCap ? { autoCap: opts.autoCap } : {}),
    mode,
    hosted: hosted ? await describe(hosted, facts) : undefined
  })
}

function instructionsFor(spec: SubagentSpec, parent: Chat): string {
  return [
    'You are a subagent: the main agent in the user’s chat handed you one task. Work on it with your tools. You can’t talk with the user and nobody answers questions — decide sensibly and keep going.',
    'When you are done, end with a short report for the main agent (at most about 150 words): what you did, what came out (with ids of anything you made), and anything left open.',
    parent.askBeforeGenerating ? 'In this chat the user approves every render first: don’t start renders — put what you would make (prompt, model) in your report and the main agent will ask them.' : '',
    spec.instructions?.trim() ? `\nInstructions for this task:\n${spec.instructions.trim()}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

function workspaceOf(ref: string | undefined): ID | undefined {
  const n = (ref ?? '').toLowerCase().trim()
  if (!n) return undefined
  const all = db.all('workspaces')
  return (db.get('workspaces', ref!) ?? all.find((w) => w.name.toLowerCase() === n) ?? all.find((w) => w.name.toLowerCase().includes(n)))?.id
}

/** A subagent's conversation as the card reveals it (its task, replies, thinking, tool calls with their results). */
export function transcriptOf(messages: ChatMessage[]): TranscriptItem[] {
  const results = new Map(messages.filter((m) => m.role === 'tool' && m.toolCallId).map((m) => [m.toolCallId!, m.content]))
  const items: TranscriptItem[] = []
  for (const m of messages) {
    if (m.role === 'tool') continue
    const tools = m.toolCalls?.map((t) => ({ name: t.name, args: JSON.stringify(t.args), ...(results.has(t.id) ? { result: results.get(t.id) } : t.result ? { result: t.result } : {}), ...(t.status === 'error' ? { error: true } : {}) }))
    if (!m.content && !m.reasoning && !tools?.length) continue
    items.push({ role: m.role, text: m.content, ...(m.reasoning ? { reasoning: m.reasoning } : {}), ...(tools?.length ? { tools } : {}) })
  }
  return trimTranscript(items)
}

/** A helper agent (a subagent, a workflow's agent): who it is, what it does, what it runs on. */
export interface HelperOptions {
  /** Its in-memory chat's id — `sub_…` (tools that open windows for a chat leave helpers out by it). */
  chatId: string
  name: string
  /** Its task: the conversation's first message. */
  task: string
  /** Its virtual agent's instructions (who it is, how it works, what to end with). */
  instructions: string
  /** The tool areas it asks for (unset = its parent agent's), within what its parent agent may use. */
  tools?: 'all' | 'none' | AppToolGroup[]
  llm: LlmChoice
  /** The chat it works for: its tools act for it (renders land there), its approvals and skills apply. */
  parent: Chat
  workspaceId?: ID
  /** Its own thinking (unset = the model's recommended level). */
  effort?: ThinkingEffort
  maxSteps: number
  /** After each step (not each streamed token). */
  onStep?: (p: HelperProgress) => void
}

export interface HelperProgress {
  /** Tool calls finished so far. */
  steps: number
  transcript: TranscriptItem[]
  /** Context use at its last request. */
  usage?: { used: number; limit?: number }
  /** Output tokens its requests spent so far (thinking included). */
  spent: number
}

/** How a turn of a helper ended. */
export interface HelperTurn extends HelperProgress {
  cancelled: boolean
  /** Its last reply this turn ('' = none). */
  text: string
  /** The turn failed: the model's error, or the loop's. */
  error?: string
  /** The loop itself threw (before or around the model's replies). */
  thrown?: boolean
}

export interface Helper {
  /** Run a turn: the first works on the task; a later one adds `text` as the next message first. */
  turn(text?: string, maxSteps?: number): Promise<HelperTurn>
  abort(): void
  /** Done with it (its virtual agent goes). */
  close(): void
}

/** Tool calls a chat finished. */
const stepsOf = (c: Chat): number => c.messages.reduce((n, m) => n + (m.toolCalls?.filter((t) => t.status === 'done' || t.status === 'error').length ?? 0), 0)
const usageOf = (u: ChatUsage | undefined): HelperProgress['usage'] => (u ? { used: u.input + u.output, limit: u.limit } : undefined)

/** The tool areas a chat's own agent may use ('all' for a chat without an agent of its own: Stitch's, which has all). */
export function parentToolGroups(parent: Chat): 'all' | 'none' | AppToolGroup[] {
  const a = parent.agent?.agentId ? db.get('agents', parent.agent.agentId) : undefined
  return a?.appTools ?? 'all'
}

/**
 * A helper agent: the agent loop on its own in-memory chat with an agent made for it, its tools acting for the parent
 * — the areas it asked for, never more than the parent's agent may use.
 */
export async function openHelper(o: HelperOptions): Promise<Helper> {
  const { runAgent, setVirtualAgent } = await import('@/features/create/agent')
  const parent = o.parent
  const parentAgent = parent.agent?.agentId ? db.get('agents', parent.agent.agentId) : undefined
  const now = Date.now()
  const agent: AgentDef = {
    id: o.chatId.replace(/^sub_/, 'sub:'),
    name: o.name,
    description: o.task.slice(0, 120),
    engine: 'stitch',
    instructions: o.instructions,
    appTools: helperToolGroups(parentToolGroups(parent), o.tools),
    approvals: approvalModeOf(parent, parentAgent),
    createdAt: now,
    updatedAt: now
  }
  setVirtualAgent(o.chatId, agent)
  const workspaceId = o.workspaceId ?? parent.agent?.workspaceId
  let doc: Chat = {
    id: o.chatId,
    title: o.name,
    createdAt: now,
    updatedAt: now,
    askBeforeGenerating: parent.askBeforeGenerating,
    llm: o.llm,
    projectId: parent.projectId,
    agent: { agentId: agent.id, ...(workspaceId ? { workspaceId } : {}) },
    approvals: agent.approvals,
    ...(parent.skills ? { skills: parent.skills } : {}),
    ...(o.effort ? { effort: o.effort } : {}),
    messages: [{ id: nanoid(10), role: 'user', content: o.task, createdAt: now }]
  }
  // Output tokens: each request's usage is a new object on the chat — summed as they arrive.
  let spent = 0
  let counted: ChatUsage | undefined
  const progress = (): HelperProgress => ({ steps: stepsOf(doc), transcript: transcriptOf(doc.messages), usage: usageOf(doc.usage), spent })
  let handle: { abort: () => void; done: Promise<void> } | null = null
  let aborted = false
  let turns = 0
  return {
    async turn(text, maxSteps) {
      if (turns++ > 0 && text) doc = { ...doc, updatedAt: Date.now(), messages: [...doc.messages, { id: nanoid(10), role: 'user', content: text, createdAt: Date.now() }] }
      const from = doc.messages.length
      if (aborted) return { ...progress(), cancelled: true, text: '' }
      let lastKey = ''
      try {
        handle = runAgent(
          o.chatId,
          {
            onUpdate: (c) => {
              const n = stepsOf(c)
              const used = c.usage ? c.usage.input + c.usage.output : undefined
              // Its conversation follows each step (not every streamed token); usage when a request reports it.
              const key = `${n}|${c.messages.length}|${c.messages[c.messages.length - 1]?.toolCalls?.length ?? 0}|${used}`
              if (key === lastKey) return
              lastKey = key
              o.onStep?.({ steps: n, transcript: transcriptOf(c.messages), usage: usageOf(c.usage), spent })
            },
            // A helper can't show the user an approval card: renders in ask-first chats are left to the main agent.
            approve: async () => false
          },
          {
            llm: o.llm,
            attachTo: parent.id,
            maxSteps: maxSteps ?? o.maxSteps,
            doc: {
              get: () => doc,
              save: (fn) => {
                doc = { ...fn(doc), updatedAt: Date.now() }
                if (doc.usage && doc.usage !== counted) {
                  counted = doc.usage
                  spent += doc.usage.output
                }
              }
            }
          }
        )
        await handle.done
      } catch (err) {
        return { ...progress(), cancelled: aborted, text: '', error: err instanceof Error ? err.message : String(err), thrown: true }
      } finally {
        handle = null
      }
      // Stopped — unless its answer was already written (a final reply, no calls left): a stop that lands after it,
      // like a budget its own last reply used up, doesn't undo the answer.
      const end = doc.messages[doc.messages.length - 1]
      const answered = doc.messages.length > from && end?.role === 'assistant' && !!end.content.trim() && !end.toolCalls?.length && !end.cutOff && !end.content.startsWith('⚠')
      if (aborted && !answered) return { ...progress(), cancelled: true, text: '' }
      const last = doc.messages.slice(from).reverse().find((m) => m.role === 'assistant' && m.content.trim())
      if (last?.content.startsWith('⚠')) return { ...progress(), cancelled: false, text: '', error: last.content.replace(/^⚠\s*/, '') }
      return { ...progress(), cancelled: false, text: last?.content ?? '' }
    },
    abort() {
      aborted = true
      handle?.abort()
    },
    close() {
      setVirtualAgent(o.chatId, null)
    }
  }
}

/** One subagent: a helper on its own in-memory chat, its tools acting for the parent chat. */
async function runOne(batchId: string, run: SubagentRun, spec: SubagentSpec, llm: LlmChoice, parent: Chat): Promise<void> {
  let h: Helper | undefined
  try {
    h = await openHelper({
      chatId: `sub_${run.id}`,
      name: run.name,
      task: run.task,
      instructions: instructionsFor(spec, parent),
      tools: spec.tools,
      llm,
      parent,
      workspaceId: workspaceOf(spec.workspace),
      maxSteps: 16,
      onStep: (p) => patchRun(batchId, run.id, { steps: p.steps, transcript: p.transcript, ...(p.usage ? { usage: p.usage } : {}) })
    })
    patchRun(batchId, run.id, { status: 'running', waitingFor: undefined, startedAt: Date.now() })
    runHandles.set(run.id, h)
    const t = await h.turn()
    if (t.thrown) {
      patchRun(batchId, run.id, { status: 'error', error: t.error, endedAt: Date.now() })
      return
    }
    const cur = useSubagents.getState().batches[batchId]?.runs.find((r) => r.id === run.id)
    if (cur?.status === 'cancelled') return
    const end = { endedAt: Date.now(), steps: t.steps, transcript: t.transcript, ...(t.usage ? { usage: t.usage } : {}) }
    patchRun(batchId, run.id, t.error !== undefined ? { status: 'error', error: t.error.slice(0, 400), ...end } : { status: 'done', report: (t.text || 'Finished without a report.').slice(0, 1800), ...end })
  } catch (err) {
    patchRun(batchId, run.id, { status: 'error', error: err instanceof Error ? err.message : String(err), endedAt: Date.now() })
  } finally {
    runHandles.delete(run.id)
    h?.close()
  }
}

export interface BatchResult {
  batch: SubagentBatchView
}

/**
 * Start a batch. Resolves when every subagent has finished (or was cancelled); `signal` (the parent turn) cancels it
 * unless it runs in the background.
 */
export async function startBatch(opts: {
  id?: string
  parent: Chat
  llm: LlmChoice
  specs: SubagentSpec[]
  mode: 'parallel' | 'sequence'
  background: boolean
  voiceCall: boolean
  signal?: AbortSignal
}): Promise<{ id: string; plan: SubagentPlan; done: Promise<SubagentBatchView> }> {
  await Promise.all([loadCollection('connectors'), loadCollection('workspaces'), loadCollection('agents')])
  const id = opts.id ?? nanoid(10)
  const plan = await planBatch(opts.llm, opts.specs, opts.mode, opts.voiceCall)
  const runs: SubagentRun[] = opts.specs.map((s, i) => ({
    id: nanoid(8),
    name: (s.name?.trim() || s.task.replace(/\s+/g, ' ').slice(0, 40)).slice(0, 60),
    task: s.task,
    status: 'waiting',
    waitingFor: opts.mode === 'sequence' ? 'turn' : 'memory',
    model: plan.assign[i].model.label,
    steps: 0
  }))
  const view: SubagentBatchView = { id, chatId: opts.parent.id, mode: opts.mode, background: opts.background, runs, plan: plan.note, startedAt: Date.now() }
  useSubagents.setState((s) => ({ batches: { ...s.batches, [id]: view } }))
  const stop = new AbortController()
  batchStops.set(id, stop)
  if (!opts.background) opts.signal?.addEventListener('abort', () => cancelSubagents(id))
  for (const a of plan.assign) if (a.load) holdLoad(id, a.model.key)

  const done = new Promise<SubagentBatchView>((resolve) => {
    const pending = runs.map((_, i) => i)
    const perModel = new Map<string, number>()
    let active = 0
    const pump = (): void => {
      if (stop.signal.aborted) pending.length = 0
      for (let k = 0; k < pending.length && active < plan.parallel; ) {
        const i = pending[k]
        // Cancelled while it waited: it never starts.
        if (useSubagents.getState().batches[id]?.runs[i]?.status === 'cancelled') {
          pending.splice(k, 1)
          continue
        }
        const key = plan.assign[i].model.key
        if ((perModel.get(key) ?? 0) >= (plan.perModel[key] ?? 1)) {
          k++
          continue
        }
        pending.splice(k, 1)
        active++
        perModel.set(key, (perModel.get(key) ?? 0) + 1)
        void runOne(id, runs[i], opts.specs[i], choiceOf(key), opts.parent).finally(() => {
          active--
          perModel.set(key, (perModel.get(key) ?? 1) - 1)
          pump()
        })
      }
      if (!pending.length && active === 0) {
        patchBatch(id, (b) => ({ ...b, endedAt: Date.now() }))
        batchStops.delete(id)
        void releaseLoads(id)
        resolve(useSubagents.getState().batches[id])
      }
    }
    pump()
  })
  return { id, plan, done }
}

/** A batch or workflow run (`owner`) loads this model: it's let go once nobody that loaded it still uses it. */
export function holdLoad(owner: string, key: string): void {
  const users = loadedBy.get(key) ?? new Set<string>()
  users.add(owner)
  loadedBy.set(key, users)
}

/** Let go of models only this batch / run loaded (never the user's: those were loaded before it started). */
export async function releaseLoads(owner: string): Promise<void> {
  for (const [key, users] of loadedBy) {
    if (!users.delete(owner) || users.size) continue
    loadedBy.delete(key)
    const c = choiceOf(key)
    await invoke('llm:release', c.connectorId, c.model).catch(() => {})
  }
}

/** Stop a whole batch, or one subagent of it. */
export function cancelSubagents(batch: string, run?: string): number {
  const b = useSubagents.getState().batches[batch]
  if (!b) return 0
  let n = 0
  for (const r of b.runs) {
    if (run && r.id !== run) continue
    if (r.status !== 'waiting' && r.status !== 'running') continue
    n++
    runHandles.get(r.id)?.abort()
    patchRun(batch, r.id, { status: 'cancelled', endedAt: Date.now(), waitingFor: undefined })
  }
  if (!run) batchStops.get(batch)?.abort()
  return n
}

/** Running batches (all chats, or one). */
export function runningBatches(chatId?: ID): SubagentBatchView[] {
  return Object.values(useSubagents.getState().batches).filter((b) => !b.endedAt && (!chatId || b.chatId === chatId))
}

/** Stop the batches a chat started — `since`: only those started from then on (the reply being stopped). */
export function cancelChatBatches(chatId: ID, since?: number): number {
  let n = 0
  for (const b of runningBatches(chatId)) if (since === undefined || b.startedAt >= since) n += cancelSubagents(b.id)
  return n
}

// A chat deleted anywhere (here, on the other device, by a tool): the helpers working for it stop with it.
on('db:changed', (e) => {
  if (e.collection === 'chats' && e.op === 'delete') cancelChatBatches(e.id)
})

/** A batch's results for a model to read. */
export function batchSummary(b: SubagentBatchView, voice = false): Record<string, unknown> {
  const max = voice ? 500 : 1800
  return {
    batch: b.id,
    finished: !!b.endedAt,
    plan: b.plan,
    subagents: b.runs.map((r) => ({
      name: r.name,
      status: r.status,
      model: r.model,
      steps: r.steps,
      ...(r.startedAt ? { seconds: Math.round(((r.endedAt ?? Date.now()) - r.startedAt) / 1000) } : {}),
      ...(r.report ? { report: r.report.slice(0, max) } : {}),
      ...(r.error ? { error: r.error } : {})
    }))
  }
}

/** The note a background batch leaves in its chat when it ends. */
export function batchNote(b: SubagentBatchView): string {
  const lines = b.runs.map((r, i) => {
    const head = `${i + 1}. ${r.name} — ${r.status === 'done' ? 'done' : r.status === 'cancelled' ? 'cancelled' : r.status === 'error' ? 'failed' : r.status}${r.startedAt ? ` in ${Math.max(1, Math.round(((r.endedAt ?? Date.now()) - r.startedAt) / 1000))} s` : ''}`
    const body = r.report ?? r.error ?? ''
    return body ? `${head}\n${body}` : head
  })
  return `Subagents finished (${b.runs.length}):\n\n${lines.join('\n\n')}`
}

/**
 * Add a message to a chat without racing whoever else writes it: a voice call on it writes through its own copy; a
 * running turn (Stitch's loop or a harness) is waited for (its copy of the messages would drop this one).
 */
export async function appendToChat(chatId: ID, msg: ChatMessage): Promise<void> {
  const voice = await import('@/lib/voice-chat/conversation')
  if (voice.voicePatch(chatId, (c) => ({ ...c, messages: [...c.messages, msg] }))) return
  const { isRunning } = await import('@/features/create/runtime')
  for (let i = 0; i < 2 * 60 * 60 && isRunning(chatId); i++) await new Promise((r) => setTimeout(r, 1000))
  await db.update('chats', chatId, (c) => ({ ...c, updatedAt: Date.now(), messages: [...c.messages, msg] }))
}

/** A background batch ended: its results go into the chat (and are spoken at the next pause in a voice call). */
export async function deliverBatch(b: SubagentBatchView): Promise<void> {
  const text = batchNote(b)
  const voice = await import('@/lib/voice-chat/conversation')
  if (voice.voiceAnnounce(b.chatId, text)) return
  await appendToChat(b.chatId, { id: nanoid(10), role: 'user', content: text, createdAt: Date.now(), note: true, subagents: b.runs })
}

/** Groups by id (for the tool's argument check). */
export function toolGroupsOf(v: unknown): SubagentSpec['tools'] | undefined {
  if (v === 'all' || v === 'none') return v
  if (!Array.isArray(v)) return undefined
  const ids = v.map(String).filter((g) => APP_TOOL_GROUPS.some((x) => x.id === g)) as AppToolGroup[]
  return ids.length ? ids : undefined
}

// Dev (and `--mode development` test builds): inspect batches.
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__subagents = { useSubagents, planBatch, cancelSubagents }
