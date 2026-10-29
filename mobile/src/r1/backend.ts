// R1 mode's backend (`@/r1/backend`): the R1 screens' calls answered through the app. With its PC connected they go to
// the PC like an r1 creation's (`main/remote/r1.ts`: the PC runs the turn, Stitch's voice, its speech-to-text); away
// from it — or never paired — the R1 answers itself: a light spoken turn on its own model or a network server (the
// full agent's ~16k tokens of tools would take minutes on the R1's CPU), hearing and speaking with LFM3-Omni, stories
// and pictures from the offline copy and the app tools here.
import { nanoid } from 'nanoid'
import type { Chat, ChatMessage, ID } from '@shared/types'
import { R1_TOOLS, type R1Item, type R1Live, type R1Song, type R1Story } from '@shared/r1'
import { fileUrl, invoke, on, streamLlm, thumbUrl, type StreamHandle } from '@/lib/api'
import { isOffline, useOffline } from '@/lib/offline'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { setR1Backend, useR1Status, type R1Backend } from '@/r1/backend'
import { readPref } from '@/r1/device'
import { link, useLink } from '@mobile/bridge/connection'
import { clearPairing } from '@mobile/bridge/pairing'
import { PHONE_LLM_ID, phoneTextModel } from '@mobile/device/llm'
import { useNetServers, NET_PREFIX } from '@mobile/device/net-llm'
import { hearOnPhone, phoneHears, speakOnPhone } from '@mobile/device/voice-chat'

/** Who answers Talk: 'auto' = the PC when it's there, else a network server, else this R1 (R1 → Settings). */
export type R1Answers = 'auto' | 'pc' | 'phone' | `${typeof NET_PREFIX}${string}`

const pcUp = (): boolean => !isOffline() && useLink.getState().state === 'ready'
const answers = (): R1Answers => readPref<R1Answers>('answers', 'auto')

/** The model a light turn runs on: the server picked (or the first that answers), else the R1's own. */
export function lightModel(): { connectorId: ID; model: string; name: string } | null {
  const pick = answers()
  const servers = useNetServers.getState().servers.filter((s) => s.models?.length && !s.error)
  const server = pick.startsWith(NET_PREFIX) ? servers.find((s) => NET_PREFIX + s.id === pick) : pick === 'phone' ? undefined : servers[0]
  if (server) return { connectorId: NET_PREFIX + server.id, model: server.models![0].id, name: server.name }
  const m = phoneTextModel()
  return m ? { connectorId: PHONE_LLM_ID, model: m.id, name: m.name } : null
}

/** The PC's agent answers (its own models, every tool) unless this R1 was told to answer itself. */
const pcAnswers = (): boolean => pcUp() && (answers() === 'auto' || answers() === 'pc')

// ─── Events of its own ───────────────────────────────────────────────────────

const local = new Map<string, Set<(p: unknown) => void>>()
function emitLocal(event: string, payload: unknown): void {
  for (const fn of local.get(event) ?? []) fn(payload)
}

// ─── Talk on the R1 itself ───────────────────────────────────────────────────

const turns = new Map<ID, StreamHandle>()

function r1System(): string {
  const name = useSettings.getState().settings?.userName || 'them'
  return `You are Stitch, talking out loud with ${name} on their Rabbit R1 — a small handheld with a tiny screen, running on its own right now. Speak naturally and briefly: one to three short sentences, like a person in conversation. No lists, headings, markdown or emoji. If they ask for something you can't do from here (pictures, music, their PC's things), say so in a sentence and offer what you can.`
}

async function newChat(): Promise<ID> {
  const now = Date.now()
  const light = lightModel()
  const chat: Chat = { id: nanoid(10), title: 'Rabbit R1', createdAt: now, updatedAt: now, askBeforeGenerating: false, spoken: true, messages: [], ...(pcAnswers() ? {} : light ? { llm: { connectorId: light.connectorId, model: light.model } } : {}) }
  await db.put('chats', chat)
  return chat.id
}

async function chatFor(chatId: ID | undefined): Promise<ID> {
  await loadCollection('chats')
  return chatId && db.get('chats', chatId) ? chatId : newChat()
}

const clean = (t: string): string => t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim()

/** A spoken turn on the R1's own model (or a network server): a short prompt, the conversation so far. */
async function lightTurn(chatId: ID, text: string): Promise<void> {
  const tell = (live: R1Live): void => emitLocal('r1:reply', live)
  const llm = lightModel()
  if (!llm) {
    tell({ chatId, text: '', writing: false, done: true, error: 'Nothing here can answer yet — get LFM3-Omni in Settings, or connect your PC.' })
    return
  }
  turns.get(chatId)?.abort()
  const now = Date.now()
  const user: ChatMessage = { id: nanoid(10), role: 'user', content: text, createdAt: now, voice: {} }
  await db.update('chats', chatId, (c) => ({ ...c, updatedAt: now, messages: [...c.messages, user] }))
  const chat = db.get('chats', chatId)
  const history = (chat?.messages ?? [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim() && !m.content.startsWith('⚠'))
    .slice(-12)
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
  // Stitch's mind lives here too: its core and what it feels now go with the turn.
  let system = r1System()
  if ((useSettings.getState().settings?.mind as { enabled?: boolean } | undefined)?.enabled) {
    const felt = await invoke('mind:felt', { channel: 'voice', text, heard: true, chatId }).catch(() => null)
    if (felt?.core) system = `${felt.core}\n\n${system}`
    if (felt?.felt) system += `\n\nRight now: ${felt.felt}`
  }
  tell({ chatId, text: '', writing: false })
  const h = streamLlm({ connectorId: llm.connectorId, model: llm.model, system, messages: history, maxTokens: 320, temperature: 0.7, effort: 'off' }, (full) => tell({ chatId, text: clean(full), writing: true }))
  turns.set(chatId, h)
  try {
    const r = await h.done
    const reply = clean(r.text)
    await db.update('chats', chatId, (c) => ({ ...c, updatedAt: Date.now(), messages: [...c.messages, { id: nanoid(10), role: 'assistant', content: reply, createdAt: Date.now(), model: llm.model, voice: {} } as ChatMessage] }))
    void invoke('mind:said', { channel: 'voice', text: reply, chatId }).catch(() => {})
    tell({ chatId, text: reply, writing: false, done: true })
  } catch (err) {
    tell({ chatId, text: '', writing: false, done: true, error: err instanceof Error ? err.message : String(err) })
  } finally {
    if (turns.get(chatId) === h) turns.delete(chatId)
  }
}

// ─── Hearing ─────────────────────────────────────────────────────────────────

function pcmOf(wav: Uint8Array): Int16Array {
  // A plain 44-byte header (the R1 screens' own recorder — `@/r1/device wavFile`).
  const body = wav.subarray(44)
  return new Int16Array(body.buffer.slice(body.byteOffset, body.byteOffset + (body.byteLength & ~1)))
}

async function transcribe(bytes: Uint8Array, mime: string): Promise<{ text: string }> {
  // The PC's speech-to-text when it's there (quicker and surer than the R1's CPU); else this R1's own ears.
  if (pcUp()) {
    try {
      return await invoke('r1:transcribe', bytes, mime)
    } catch {
      /* not set up there — hear it here */
    }
  }
  if (!phoneHears()) throw new Error('To talk without your PC, get LFM3-Omni (Settings → On this R1).')
  return { text: await hearOnPhone(pcmOf(bytes)) }
}

// ─── What it shows, from the offline copy ────────────────────────────────────

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)
const pathOf = (id?: ID): string | undefined => (id ? db.get('assets', id)?.path : undefined)

async function storiesHere(): Promise<R1Story[]> {
  await Promise.all([loadCollection('adventures'), loadCollection('assets')])
  return db
    .all('adventures')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 40)
    .map((a) => {
      const last = [...(a.actions ?? [])].reverse().find((x) => x.type === 'continue' || x.type === 'start' || x.type === 'story')
      return { id: a.id, title: a.title || 'Untitled story', cover: pathOf(a.coverAssetId), updatedAt: a.updatedAt ?? a.createdAt, last: last ? clip(last.text, 280) : undefined }
    })
}

async function storyHere(id: ID): Promise<unknown> {
  await Promise.all([loadCollection('adventures'), loadCollection('assets')])
  const a = db.get('adventures', id)
  if (!a) return null
  const turnsOf = (a.actions ?? []).slice(-8).map((x) => ({ id: x.id, type: x.type, text: clip(x.text, 2400), still: pathOf(x.media?.filter((m) => m.role === 'see' && m.kind === 'image').pop()?.assetId) }))
  return { id: a.id, title: a.title || 'Untitled story', cover: pathOf(a.coverAssetId), turns: turnsOf }
}

async function recentHere(req: { kind: R1Item['kind']; limit?: number }): Promise<R1Item[]> {
  await loadCollection('assets')
  return db
    .all('assets')
    .filter((a) => a.kind === req.kind && !a.hidden)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, req.limit ?? 24)
    .map((a) => ({ id: a.id, kind: req.kind, path: a.path, name: a.name, prompt: a.prompt ? clip(a.prompt, 200) : undefined, createdAt: a.createdAt, duration: a.duration }))
}

// ─── The backend ─────────────────────────────────────────────────────────────

async function call(ch: string, ...args: unknown[]): Promise<unknown> {
  switch (ch) {
    case 'r1:say': {
      const req = args[0] as { text: string; chatId?: ID }
      if (pcAnswers()) return invoke('r1:say', req)
      const chatId = await chatFor(req.chatId)
      void lightTurn(chatId, req.text)
      return { chatId }
    }
    case 'r1:chat':
      return pcAnswers() ? invoke('r1:chat', true) : { chatId: await newChat() }
    case 'r1:stop': {
      const chatId = args[0] as ID
      const h = turns.get(chatId)
      if (h) return h.abort()
      return pcUp() ? invoke('r1:stop', chatId) : undefined
    }
    case 'r1:speak': {
      const text = String(args[0] ?? '')
      if (pcUp() && readPref('voice', 'stitch') === 'stitch') {
        try {
          return await invoke('r1:speak', text)
        } catch {
          /* no voice set up on the PC: the R1's */
        }
      }
      const wav = await speakOnPhone(text)
      if (!wav) throw new Error('No voice on this R1 yet')
      return { bytes: wav, mime: 'audio/wav' }
    }
    case 'r1:transcribe':
      return transcribe(args[0] as Uint8Array, String(args[1] ?? 'audio/wav'))
    case 'r1:tool': {
      const [name, toolArgs] = args as [string, Record<string, unknown>]
      if (!(R1_TOOLS as readonly string[]).includes(name)) throw new Error(`The R1 can't use ${name}.`)
      if (pcUp()) return invoke('r1:tool', name, toolArgs)
      const { runAppTool } = await import('@/lib/agent/registry')
      const r = await runAppTool(name, toolArgs ?? {}, { source: 'voice', voice: true })
      return { text: r.text, isError: r.isError, jobIds: r.jobIds, assets: r.assets }
    }
    case 'r1:stories':
      return pcUp() ? invoke('r1:stories') : storiesHere()
    case 'r1:story':
      return pcUp() ? invoke('r1:story', args[0] as ID) : storyHere(args[0] as ID)
    case 'r1:recent':
      return pcUp() ? invoke('r1:recent', args[0] as { kind: R1Item['kind'] }) : recentHere(args[0] as { kind: R1Item['kind'] })
    case 'r1:songs':
      return pcUp() ? invoke('r1:songs') : ([] as R1Song[])
    default:
      // db:get, mind:thoughts… — the app's bridge (the PC, or the offline copy / the phone's own mind).
      return (invoke as (c: string, ...a: unknown[]) => Promise<unknown>)(ch, ...args)
  }
}

const nativeBackend: R1Backend = {
  call: call as R1Backend['call'],
  onEvent(event, fn) {
    let set = local.get(event)
    if (!set) local.set(event, (set = new Set()))
    set.add(fn as (p: unknown) => void)
    // The PC's events (its turns' replies, renders, thoughts) come over the app's link; the R1's own from here.
    const off = (on as (e: string, f: (p: unknown) => void) => () => void)(event, fn as (p: unknown) => void)
    return () => {
      set!.delete(fn as (p: unknown) => void)
      off()
    }
  },
  mediaUrl: (path, size) => (path ? (size ? thumbUrl(path, size) : fileUrl(path)) : undefined),
  wav: true,
  async unpair() {
    link.stop()
    await clearPairing()
    location.reload()
  }
}

/** The R1 screens' status: the PC connected (ready), or this R1 on its own. */
function syncStatus(): void {
  const l = useLink.getState()
  useR1Status.setState({ state: pcUp() ? 'ready' : 'local', pcName: l.pcName || l.pairing?.pcName })
}

export function installR1Backend(): void {
  setR1Backend(nativeBackend)
  syncStatus()
  useLink.subscribe(syncStatus)
  useOffline.subscribe(syncStatus)
}

export { pcUp }
