// Live agent runs, kept outside React so they survive navigation. A chat's turn runs on its agent's engine: Stitch's
// own loop (`runAgent`, the chat's text model) or a harness (DeepSeek Harness / Hermes) in main (`agents:send`, with
// progress on `agents:live` → `stores/agents`).
import { create } from 'zustand'
import { nanoid } from 'nanoid'
import type { ChatAgent } from '@shared/agents'
import type { Chat, ChatToolCall, ID } from '@shared/types'
import { errorText, invoke, on } from '@/lib/api'
import { defaultLlm } from '@/lib/llm'
import { isPhone } from '@/lib/platform'
import { setBusy } from '@/lib/idle'
import { beginRun, engineFor, ensureAgentsReady, failRun, isHarnessRunning, setRunTurn, useAgents, waitRunEnd } from '@/stores/agents'
import { db } from '@/stores/db'
import { toast } from '@/stores/toast'
import { runAgent, systemPrompt, titleChat } from './agent'
import { endTurnPoint } from '@/lib/agent/effects'
import { setChatBusy } from '@/lib/mind-presence'
import type { SilenceAct } from '@shared/mind/silence'

interface Approval {
  call: ChatToolCall
  resolve: (ok: boolean) => void
}

interface RuntimeState {
  live: Record<ID, Chat>
  running: Record<ID, boolean>
  approvals: Record<ID, Approval | undefined>
}

export const useRuntime = create<RuntimeState>(() => ({ live: {}, running: {}, approvals: {} }))
// A reply being written keeps the window busy (and a phone's link to the PC open in the background).
useRuntime.subscribe((st) => setBusy('chat', Object.values(st.running).some(Boolean)))
// …and isn't quiet for Stitch's mind (`lib/mind-presence`).
useRuntime.subscribe((st, prev) => {
  for (const id of new Set([...Object.keys(st.running), ...Object.keys(prev.running)])) if (!!st.running[id] !== !!prev.running[id]) setChatBusy(id, !!st.running[id])
})

const handles = new Map<ID, { abort: () => void }>()
/** Stop pressed before the turn had a handle (it was still picking its engine): it doesn't start. */
const stopEarly = new Set<ID>()
/** When each chat's turn in progress started (Stop ends the subagents, workflow runs and Director runs that turn started). */
const turnStarted = new Map<ID, number>()

export function isRunning(chatId: ID): boolean {
  return !!useRuntime.getState().running[chatId] || isHarnessRunning(chatId)
}

/** A chat's turn is running (its own loop, or a harness turn — also one started elsewhere, e.g. voice chat). */
export function useChatRunning(chatId: ID): boolean {
  const own = useRuntime((s) => !!s.running[chatId])
  const harness = useAgents((s) => !!s.runs[chatId]?.running)
  return own || harness
}

/** Each running turn's key for its restore points (`lib/agent/effects.ts`): the user's message, or the harness turn. */
const turnKeys = new Map<ID, string>()

function finish(chatId: ID): void {
  handles.delete(chatId)
  turnStarted.delete(chatId)
  // The point after the turn (when it changed anything), so it can be undone on its own.
  endTurnPoint(chatId, turnKeys.get(chatId))
  turnKeys.delete(chatId)
  useRuntime.setState((s) => {
    const live = { ...s.live }
    delete live[chatId]
    return { running: { ...s.running, [chatId]: false }, live, approvals: { ...s.approvals, [chatId]: undefined } }
  })
}

function start(chatId: ID, urgeNote?: string): void {
  turnStarted.set(chatId, Date.now())
  stopEarly.delete(chatId)
  useRuntime.setState((s) => ({ running: { ...s.running, [chatId]: true } }))
  void (async () => {
    // Which engine runs this turn needs the harness status and the agents list (bounded wait on a PC without them).
    await ensureAgentsReady()
    if (stopEarly.delete(chatId)) return finish(chatId)
    const chat = db.get('chats', chatId)
    if (chat && engineFor(chat) !== 'stitch') startHarness(chat, urgeNote)
    else startLoop(chatId, urgeNote)
  })()
}

/** Stitch's own agent loop with the chat's text model (`urgeNote`: a turn of its own — its mind acting on a quiet). */
function startLoop(chatId: ID, urgeNote?: string): void {
  const lastUser = [...(db.get('chats', chatId)?.messages ?? [])].reverse().find((m) => m.role === 'user')
  if (lastUser) turnKeys.set(chatId, lastUser.id)
  const h = runAgent(
    chatId,
    {
      onUpdate: (chat) => useRuntime.setState((s) => ({ live: { ...s.live, [chatId]: chat } })),
      approve: (call) =>
        new Promise<boolean>((resolve) => {
          useRuntime.setState((s) => ({ approvals: { ...s.approvals, [chatId]: { call, resolve } } }))
        })
    },
    // A chat heard and answered out loud on a Rabbit R1 (`lib/r1-turns.ts`) runs with the voice rules.
    { ...(urgeNote ? { urge: urgeNote } : {}), ...(db.get('chats', chatId)?.spoken ? { voice: true } : {}) }
  )
  handles.set(chatId, h)
  h.done.catch((err) => toast.error('The assistant stopped', errorText(err))).finally(() => finish(chatId))
}

/** A harness turn: main runs it and writes each step into the chat; the turn ends with `done` / `error`. */
function startHarness(chat: Chat, urgeNote?: string): void {
  const chatId = chat.id
  const user = [...chat.messages].reverse().find((m) => m.role === 'user')
  if (!user && !urgeNote) return finish(chatId)
  beginRun(chatId)
  handles.set(chatId, { abort: () => void invoke('agents:cancel', chatId).catch(() => {}) })
  waitRunEnd(chatId)
    .then((r) => {
      if (r.error) toast.error('The agent stopped', r.error)
    })
    .finally(() => finish(chatId))
  invoke('agents:send', urgeNote ? { chatId, urge: urgeNote } : { chatId, messageId: user!.id })
    .then((r) => {
      turnKeys.set(chatId, r.turn)
      setRunTurn(chatId, r.turn)
    })
    .catch((err) => {
      const msg = errorText(err)
      // Stopped while it got ready: it just ends (no error to show).
      if (/stopped before it started/i.test(msg)) return failRun(chatId, '')
      // A turn this window didn't start (the other device, after a restart) is still going: say so, not "stopped".
      if (/still (working|getting ready)/i.test(msg)) {
        failRun(chatId, '')
        toast.info('The agent is still working', `${msg}. Press Stop first, or wait for it.`)
        return
      }
      failRun(chatId, msg)
    })
}

export function resolveApproval(chatId: ID, ok: boolean): void {
  const a = useRuntime.getState().approvals[chatId]
  if (!a) return
  useRuntime.setState((s) => ({ approvals: { ...s.approvals, [chatId]: undefined } }))
  a.resolve(ok)
}

/** Stop the turn in progress (its own loop or a harness turn). */
function stopTurn(chatId: ID): void {
  const h = handles.get(chatId)
  if (!h && useRuntime.getState().running[chatId]) stopEarly.add(chatId)
  if (h) h.abort()
  // A harness turn started elsewhere (voice chat, the phone, carried on after a restart) stops the same way — also
  // before this window has heard a word of it (the chat's `agent.run` says it runs; main ignores it when nothing does).
  else if (isHarnessRunning(chatId) || db.get('chats', chatId)?.agent?.run) void invoke('agents:cancel', chatId).catch(() => {})
  resolveApproval(chatId, false)
}

/**
 * Stop: the reply, and what it started in the background — subagent batches, workflow runs, the Director runs (with
 * their renders); what earlier replies started keeps going (a run's bar above the box stops it).
 */
export function stop(chatId: ID): void {
  const since = turnStarted.get(chatId) ?? (isHarnessRunning(chatId) ? useAgents.getState().runs[chatId]?.startedAt : undefined) ?? db.get('chats', chatId)?.agent?.run?.startedAt
  stopTurn(chatId)
  if (since !== undefined) void stopBackground(chatId, 'stopped — its renders still going were canceled (finished shots stay). Say “carry on” to pick it up again.', since)
}

/** What a chat's reply set going in the background — subagent batches, workflow runs, the Director's runs — stops too. */
async function stopBackground(chatId: ID, why?: string, since?: number): Promise<void> {
  await stopHelpers(chatId, since)
  const { stopRunsFrom } = await import('@/features/studio/director/autopilot')
  await stopRunsFrom(chatId, why, since).catch(() => {})
}

/** The subagent batches and workflow runs a chat started (since then) — they live in this window only. */
async function stopHelpers(chatId: ID, since?: number): Promise<void> {
  const { cancelChatBatches } = await import('@/lib/agent/subagents')
  cancelChatBatches(chatId, since)
  const { cancelChatWorkflows } = await import('@/lib/agent/workflows')
  cancelChatWorkflows(chatId, since)
}

// A harness turn stopped anywhere — Stop on the phone or in another window, its chat deleted — ends the workflow runs
// and subagent batches it started over MCP, which run here in the PC's window (a Stop pressed here has already ended
// them: stopping a run twice does nothing; the Director's runs stop through their documents from any device).
if (typeof window !== 'undefined' && window.stitch && !isPhone) on('agents:turnCancelled', (e) => void stopHelpers(e.chatId, e.since))

/**
 * Delete a chat: its turn stops first (a loop still writing would otherwise outlive it), a voice call on it ends, and
 * everything it set going stops — its subagents, every workflow run, the Director's runs with their renders — so
 * nothing carries on, now or after a restart.
 */
export async function deleteChat(chatId: ID): Promise<void> {
  stopTurn(chatId)
  const { useVoiceChat } = await import('@/lib/voice-chat/conversation')
  if (useVoiceChat.getState().chatId === chatId) {
    const { endVoiceChat } = await import('@/lib/voice-chat/view')
    endVoiceChat()
  }
  await db.remove('chats', chatId)
  // After it's gone (a slow cancel never keeps it around; the PC's window ends the runs of a missing chat anyway).
  void stopBackground(chatId)
}

/** Create a chat from the first message and start the agent (`agent`: run by that agent instead of Stitch). */
export async function startChat(
  text: string,
  attachments: ID[],
  opts: { projectId?: ID; askBeforeGenerating: boolean; llm?: Chat['llm']; agent?: ChatAgent; approvals?: Chat['approvals']; skills?: Chat['skills']; effort?: Chat['effort'] }
): Promise<ID> {
  const now = Date.now()
  const chat: Chat = {
    id: nanoid(10),
    title: text.replace(/\s+/g, ' ').slice(0, 48) || 'New chat',
    projectId: opts.projectId,
    createdAt: now,
    updatedAt: now,
    askBeforeGenerating: opts.askBeforeGenerating,
    llm: opts.llm ?? defaultLlm(),
    ...(opts.agent ? { agent: opts.agent } : {}),
    ...(opts.approvals ? { approvals: opts.approvals } : {}),
    ...(opts.effort ? { effort: opts.effort } : {}),
    ...(opts.skills && Object.keys(opts.skills).length ? { skills: opts.skills } : {}),
    messages: [{ id: nanoid(10), role: 'user', content: text, createdAt: now, attachments }]
  }
  await db.put('chats', chat)
  start(chat.id)
  void titleChat(chat.id, text)
  return chat.id
}

/**
 * A reply that failed ("⚠ …" — the model's server was down, the connection dropped, the provider was busy): it goes,
 * and the turn runs again from where it stood (the user's message, the steps before it).
 */
/**
 * A turn of its own: Stitch's mind chose to act on a moment of quiet in this chat (`lib/mind-presence`). It runs on
 * the chat's engine — or, in a voice call on this chat, out loud at the next pause — with the inner note; the model
 * decides what it does. What came of it: spoke / did (tools, nothing said) / quiet (it chose nothing) / waited (it
 * couldn't — something was already going on).
 */
export async function urge(chatId: ID, note: string): Promise<SilenceAct> {
  const { voiceUrge } = await import('@/lib/voice-chat/conversation')
  const spoken = voiceUrge(chatId, note)
  if (spoken) return spoken
  if (isRunning(chatId) || !db.get('chats', chatId)) return 'waited'
  const since = Date.now()
  start(chatId, note)
  await new Promise<void>((resolve) => {
    const off = useRuntime.subscribe((s) => {
      if (s.running[chatId]) return
      off()
      resolve()
    })
  })
  return outcomeSince(db.get('chats', chatId), since)
}

/** What a turn of its own left in the chat. */
export function outcomeSince(chat: Chat | undefined, since: number): SilenceAct {
  const mine = (chat?.messages ?? []).filter((m) => m.role === 'assistant' && m.createdAt >= since)
  if (mine.some((m) => m.content.trim() && !m.content.startsWith('⚠'))) return 'spoke'
  if (mine.some((m) => m.toolCalls?.length)) return 'did'
  return 'quiet'
}

export async function retryReply(chatId: ID, messageId: ID): Promise<void> {
  if (isRunning(chatId)) return
  await db.update('chats', chatId, (c) => {
    const i = c.messages.findIndex((m) => m.id === messageId)
    return i < 0 ? c : { ...c, messages: c.messages.slice(0, i), updatedAt: Date.now() }
  })
  start(chatId)
}

export async function send(chatId: ID, text: string, attachments: ID[]): Promise<void> {
  // A voice call is on this chat: what they typed (and the pictures) goes through the call — the voice hears it.
  const { voiceTyped } = await import('@/lib/voice-chat/conversation')
  if (voiceTyped(chatId, text, attachments)) return
  if (isRunning(chatId)) return
  // A chat started empty (from Agents or a workspace) takes its title from the first message.
  const first = !db.get('chats', chatId)?.messages.some((m) => m.role === 'user')
  await db.update('chats', chatId, (c) => ({
    ...c,
    ...(first ? { title: text.replace(/\s+/g, ' ').slice(0, 48) || c.title } : {}),
    updatedAt: Date.now(),
    messages: [...c.messages, { id: nanoid(10), role: 'user', content: text, createdAt: Date.now(), attachments }]
  }))
  start(chatId)
  if (first) void titleChat(chatId, text)
}

// Dev (and `--mode development` capture builds): drive chats from STITCH_DEBUG_JS.
// `runAgent` / `systemPrompt` let tests run a voice chat's turn (`{ voice: true }`) without the realtime voice engine.
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__chat = { send, startChat, stop, deleteChat, useRuntime, runAgent, systemPrompt, urge }
