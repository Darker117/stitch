// The Studio Agent's conversation (kept per project on this machine) and its tool loop: stream the text
// model with the DAW tools, run the calls it makes (native tool calls, or `<tool_call>` text from models
// without a tool channel), feed the results back, until it answers without calling anything.
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { LlmMessage } from '@shared/ipc'
import type { ID } from '@shared/types'
import { errorText, streamLlm, type StreamHandle } from '@/lib/api'
import type { LlmChoice } from '@/lib/llm'
import { useDaw } from '../store'
import { fxRegistry } from '../fx/registry'
import { AGENT_TOOLS, projectSummary, runTool, TOOL_NAMES } from './tools'

export interface AgentCall {
  id: string
  name: string
  args: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  /** One line for people. */
  summary?: string
  /** What the model got back. */
  result?: string
  jobIds?: ID[]
  /** Live progress ("Rendering…"). */
  status_text?: string
}

export interface AgentMsg {
  id: string
  role: 'user' | 'assistant' | 'tool'
  content: string
  reasoning?: string
  calls?: AgentCall[]
  /** tool: the call it answers. */
  callId?: string
  /** user: the context chips it was sent with. */
  context?: string[]
  createdAt: number
}

interface AgentState {
  convos: Record<ID, AgentMsg[]>
  busy: Record<ID, boolean>
}

export const useAgent = create<AgentState>(() => ({ convos: {}, busy: {} }))

const KEY = (projectId: ID): string => `stitch.daw.agent.${projectId}`
const MAX_KEPT = 80

export function loadConvo(projectId: ID): AgentMsg[] {
  const have = useAgent.getState().convos[projectId]
  if (have) return have
  let msgs: AgentMsg[] = []
  try {
    msgs = JSON.parse(localStorage.getItem(KEY(projectId)) ?? '[]') as AgentMsg[]
    // A run that was cut off (app closed mid-call) shouldn't look like it's still going.
    msgs = msgs.map((m) => (m.calls?.some((c) => c.status === 'running') ? { ...m, calls: m.calls.map((c) => (c.status === 'running' ? { ...c, status: 'error' as const, summary: 'Stopped' } : c)) } : m))
  } catch {
    msgs = []
  }
  useAgent.setState((s) => ({ convos: { ...s.convos, [projectId]: msgs } }))
  return msgs
}

const writes = new Map<ID, ReturnType<typeof setTimeout>>()

/** Update the conversation now; write it to disk a moment later (streaming updates come per token). */
function save(projectId: ID, msgs: AgentMsg[]): void {
  useAgent.setState((s) => ({ convos: { ...s.convos, [projectId]: msgs } }))
  clearTimeout(writes.get(projectId))
  writes.set(
    projectId,
    setTimeout(() => {
      writes.delete(projectId)
      try {
        localStorage.setItem(KEY(projectId), JSON.stringify((useAgent.getState().convos[projectId] ?? []).slice(-MAX_KEPT)))
      } catch {
        /* too big / private mode: the conversation still lives for this session */
      }
    }, 400)
  )
}

export function clearConvo(projectId: ID): void {
  save(projectId, [])
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

function systemPrompt(textTools: boolean): string {
  const fx = fxRegistry
    .list()
    .map((d) => `${d.id}${d.id.startsWith('plugin:') ? ` (“${d.name}”)` : ''}`)
    .join(', ')
  return `You are the Studio Agent in Stitch's music studio, a DAW on the user's own computer. You change the open project with tools and can generate new audio with local music models.

How to work:
- Do what's asked with tools, then answer in one or two short sentences saying what changed. Prefer doing over asking; ask one short question only when the request is really unclear.
- "This track" / "here" means the selected track or clip in the context. Tracks can be named by name, number (1 = first), id, "selected" or "master" (the Main bus).
- Times are bars: bar 1 is the start, 5.5 is the middle of bar 5.
- Effects: add_effect with a type (${fx}). Match the words with params, e.g. a warm reverb = {"type":"reverb","params":{"damping":70,"size":65}}; a big hall = {"type":"reverb","params":{"size":90,"mix":30}}; a dark delay = {"type":"delay","params":{"tone":2000}}; a gritty delay = a delay, then {"type":"saturation","params":{"drive":55}}. For other keys, check list_effect_types first.
- New sounds, loops, stems or songs: generate_audio (it fits the tempo and lands on the timeline at the playhead unless you give at_bar). For a drum pattern or melody you can also write MIDI: add_track (kind "midi", instrument "drums" for beats), then add_midi_clip — drums as steps, e.g. {"track":"Drums","bars":1,"steps":[{"pitch":36,"steps":"x...x...x...x..."},{"pitch":42,"steps":"x.x.x.x.x.x.x.x."}]} (36 kick, 38 snare, 39 clap, 42 closed hat, 46 open hat, 49 crash).
- If no effect does what's asked, create_plugin builds one from scratch (it writes its own DSP code, so describe the sound and behaviour). To change an existing effect or plugin ("this reverb but it ducks when the vocal comes in"), pass start_from with the effect id or the plugin's name.
- Never invent ids: use the ones below or from get_project.
${textTools ? `\nTo use a tool, write one line per call: <tool_call>{"name": "<tool>", "arguments": {…}}</tool_call>\nTools: ${AGENT_TOOLS.map((t) => `${t.name} — ${t.description} Arguments: ${JSON.stringify((t.parameters as { properties?: unknown }).properties ?? {})}`).join('\n')}\n` : ''}
The project now:
${projectSummary()}`
}

/** Context line for a user message (what's selected). */
export function contextNote(chips: string[]): string {
  return chips.length ? `\n\n[Context: ${chips.join(' · ')}]` : ''
}

function toLlm(msgs: AgentMsg[]): LlmMessage[] {
  const out: LlmMessage[] = []
  for (const m of msgs) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content + contextNote(m.context ?? []) })
    else if (m.role === 'assistant') {
      const text = m.calls?.filter((c) => c.id.startsWith('txt_')) ?? []
      if (text.length) out.push({ role: 'assistant', content: [m.content, ...text.map((c) => `<tool_call>${JSON.stringify({ name: c.name, arguments: c.args })}</tool_call>`)].filter(Boolean).join('\n') })
      else out.push({ role: 'assistant', content: m.content, toolCalls: m.calls?.map((c) => ({ id: c.id, name: c.name, args: c.args })) })
    } else if (m.callId?.startsWith('txt_')) out.push({ role: 'user', content: `[Tool result]\n${m.content}` })
    else out.push({ role: 'tool', content: m.content, toolCallId: m.callId })
  }
  return out
}

/**
 * Tool calls written as text (Qwen/Hermes `<tool_call>` tags, Mistral `[TOOL_CALLS]`, fenced or bare JSON)
 * — the same recovery the chat agent does (features/create/agent.ts), for the DAW's tool names.
 */
export function recoverToolCalls(text: string): { calls: { name: string; args: Record<string, unknown> }[]; rest: string } {
  const calls: { name: string; args: Record<string, unknown> }[] = []
  let rest = text
  const take = (raw: string): boolean => {
    try {
      const j = JSON.parse(raw) as unknown
      let found = false
      for (const item of (Array.isArray(j) ? j : [j]) as Record<string, unknown>[]) {
        const fn = item.function as Record<string, unknown> | undefined
        const name = String(item.name ?? fn?.name ?? '')
        let args = item.arguments ?? item.parameters ?? fn?.arguments ?? {}
        if (typeof args === 'string') args = JSON.parse(args)
        if (TOOL_NAMES.has(name)) {
          calls.push({ name, args: (args ?? {}) as Record<string, unknown> })
          found = true
        }
      }
      return found
    } catch {
      return false
    }
  }
  for (const m of text.matchAll(/(?:<tool_call>)?\s*(\{[\s\S]*?\})\s*<\/tool_call>/g)) if (take(m[1])) rest = rest.replace(m[0], '')
  const mistral = /\[TOOL_CALLS\]\s*(\[[\s\S]*\])/.exec(rest)
  if (mistral && take(mistral[1])) rest = rest.replace(mistral[0], '')
  if (!calls.length) for (const m of rest.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) if (take(m[1])) rest = rest.replace(m[0], '')
  if (!calls.length) {
    // Bare {"name": …} objects, possibly several, possibly missing a closing brace.
    let from = 0
    while (true) {
      const start = rest.indexOf('{"name"', from)
      if (start < 0) break
      let depth = 0
      let end = -1
      for (let i = start; i < rest.length; i++) {
        if (rest[i] === '{') depth++
        else if (rest[i] === '}' && --depth === 0) {
          end = i
          break
        }
      }
      if (end < 0) {
        for (let k = 1; k <= depth && !calls.length; k++) if (take(rest.slice(start) + '}'.repeat(k))) rest = rest.slice(0, start)
        break
      }
      if (take(rest.slice(start, end + 1))) {
        rest = rest.slice(0, start) + rest.slice(end + 1)
        from = start
      } else from = end + 1
    }
  }
  return { calls, rest: rest.replace(/<\/?tool_call>/g, '').trim() }
}

// ─── The loop ────────────────────────────────────────────────────────────────

const MAX_STEPS = 8
const running = new Map<ID, { abort: () => void }>()

export function isRunning(projectId: ID): boolean {
  return running.has(projectId)
}

export function stopAgent(projectId: ID): void {
  running.get(projectId)?.abort()
}

/** Kinds whose servers take native tool calls (others get the tools described in the prompt). */
function nativeTools(connectorKind: string | undefined): boolean {
  return connectorKind !== 'device'
}

export async function sendToAgent(projectId: ID, text: string, context: string[], llm: LlmChoice, connectorKind?: string): Promise<void> {
  if (running.has(projectId)) return
  let msgs = [...loadConvo(projectId), { id: nanoid(10), role: 'user' as const, content: text.trim(), context, createdAt: Date.now() }]
  save(projectId, msgs)
  let current: StreamHandle | null = null
  const ctl = new AbortController()
  running.set(projectId, {
    abort: () => {
      ctl.abort()
      current?.abort()
    }
  })
  useAgent.setState((s) => ({ busy: { ...s.busy, [projectId]: true } }))
  const put = (next: AgentMsg[]): void => {
    msgs = next
    save(projectId, msgs)
  }
  const patchMsg = (id: string, fn: (m: AgentMsg) => AgentMsg): void => put(msgs.map((m) => (m.id === id ? fn(m) : m)))
  const native = nativeTools(connectorKind)
  try {
    for (let step = 0; step < MAX_STEPS && !ctl.signal.aborted; step++) {
      if (useDaw.getState().project?.id !== projectId) break
      const msgId = nanoid(10)
      put([...msgs, { id: msgId, role: 'assistant', content: '', createdAt: Date.now() }])
      const history = toLlm(msgs.filter((m) => m.id !== msgId))
      current = streamLlm(
        { connectorId: llm.connectorId, model: llm.model, system: systemPrompt(!native), messages: history, tools: native ? AGENT_TOOLS : undefined, maxTokens: 3000, temperature: 0.4 },
        (full) => patchMsg(msgId, (m) => ({ ...m, content: full })),
        (thought) => patchMsg(msgId, (m) => ({ ...m, reasoning: thought }))
      )
      let res
      try {
        res = await current.done
      } catch (err) {
        if (!ctl.signal.aborted) patchMsg(msgId, (m) => ({ ...m, content: `⚠ ${errorText(err)}` }))
        return
      }
      let content = res.text
      let calls: AgentCall[] = (res.toolCalls ?? []).filter((c) => TOOL_NAMES.has(c.name)).map((c) => ({ id: c.id || nanoid(8), name: c.name, args: c.args ?? {}, status: 'running' }))
      if (!calls.length) {
        const r = recoverToolCalls(content)
        if (r.calls.length) {
          content = r.rest
          calls = r.calls.map((c) => ({ id: `txt_${nanoid(8)}`, name: c.name, args: c.args, status: 'running' }))
        }
      }
      patchMsg(msgId, (m) => ({ ...m, content, reasoning: res.reasoning || m.reasoning, calls: calls.length ? calls : undefined }))
      if (!calls.length || ctl.signal.aborted) return
      for (const call of calls) {
        if (ctl.signal.aborted) break
        const setCall = (patch: Partial<AgentCall>): void => patchMsg(msgId, (m) => ({ ...m, calls: m.calls?.map((c) => (c.id === call.id ? { ...c, ...patch } : c)) }))
        let result: string
        // Its project was closed (another one opened) mid-step: nothing more runs on whatever is open now.
        if (useDaw.getState().project?.id !== projectId) {
          const msg = 'The project was closed, so this wasn’t done.'
          setCall({ status: 'error', summary: msg, result: JSON.stringify({ ok: false, error: msg }), status_text: undefined })
          put([...msgs, { id: nanoid(10), role: 'tool', callId: call.id, content: JSON.stringify({ ok: false, error: msg }), createdAt: Date.now() }])
          continue
        }
        try {
          const out = await runTool(call.name, call.args, {
            projectId,
            llm,
            signal: ctl.signal,
            onStatus: (t) => setCall({ status_text: t }),
            onJobs: (ids) => setCall({ jobIds: ids })
          })
          setCall({ status: out.ok ? 'done' : 'error', summary: out.summary, result: out.result, status_text: undefined })
          result = out.result
        } catch (err) {
          const msg = errorText(err)
          setCall({ status: 'error', summary: msg, result: JSON.stringify({ ok: false, error: msg }), status_text: undefined })
          result = JSON.stringify({ ok: false, error: msg })
        }
        put([...msgs, { id: nanoid(10), role: 'tool', callId: call.id, content: result, createdAt: Date.now() }])
      }
    }
  } finally {
    running.delete(projectId)
    useAgent.setState((s) => ({ busy: { ...s.busy, [projectId]: false } }))
  }
}
