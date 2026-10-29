// The Rabbit R1 (`@shared/r1`): Stitch as an r1 creation. Its page (`src/renderer/r1.html`, built with the renderer)
// is served here at /r1/; it pairs like a phone (the creation's URL carries the pairing secret) and asks over the same
// link for what it does: a conversation with Stitch (the PC's window runs the turn — `lib/r1-turns.ts`), replies in
// Stitch's voice, Stitch's own speech-to-text, its stories, pictures and songs.
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { nanoid } from 'nanoid'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Chat, ID } from '@shared/types'
import { R1_TOOLS, type R1Caller, type R1Item, type R1Song, type R1Story } from '@shared/r1'
import { emit, handle } from '../ipc'
import { db } from '../store'
import { getSettings } from '../settings'
import { appWindow } from '../app-window'
import { callAppTool } from '../services/agents/relay'
import { speakAudio } from '../services/voice'
import { voiceChatStatus } from '../services/voice/realtime'
import { engineUrl, ensureEngine, isLocalUrl } from '../services/voice/engine'
import { STITCH_STT_MODEL } from '../services/voicestudio/shared'
import { deviceById, setDeviceChat } from './devices'
import { thumbnail } from './files'

// ─── The page ────────────────────────────────────────────────────────────────

/** The built renderer (out/renderer next to out/main): r1.html and its assets. */
const ROOT = join(__dirname, '../renderer')

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm'
}

/** The app icon: next to the installed app, or in the repo (dev runs and test snapshots start from it). */
function iconFile(): string | undefined {
  const candidates = app.isPackaged ? [join(process.resourcesPath, 'icon.png')] : [join(__dirname, '../../resources/icon.png'), join(app.getAppPath(), 'resources/icon.png'), join(process.cwd(), 'resources/icon.png')]
  return candidates.find((p) => existsSync(p))
}

/** GET /r1/… — the page, its built assets, its card icon. Nothing here needs the pairing (the page pairs itself). */
export async function serveR1(req: IncomingMessage, res: ServerResponse, rest: string[]): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405, 'Method not allowed')
  const sub = rest.map((p) => decodeURIComponent(p)).join('/')
  if (sub === 'icon.png') {
    const icon = iconFile()
    if (!icon) return end(res, 404, 'Not found')
    const thumb = await thumbnail(icon, 192).catch(() => null)
    return file(res, thumb ?? icon, 'image/png', 'public, max-age=86400')
  }
  // The page itself, or one of the renderer's built assets (hashed names: cached for good).
  const rel = sub === '' || sub === 'index.html' ? 'r1.html' : sub.startsWith('assets/') ? sub : ''
  if (!rel) return end(res, 404, 'Not found')
  const path = normalize(join(ROOT, rel))
  if (!path.startsWith(ROOT + sep)) return end(res, 403, 'Forbidden')
  const ok = await stat(path).then((s) => s.isFile()).catch(() => false)
  if (!ok) return end(res, 404, rel === 'r1.html' ? 'Stitch for the Rabbit R1 isn’t built here — run a build of Stitch (npm run build).' : 'Not found')
  return file(res, path, TYPES[extname(path)] ?? 'application/octet-stream', rel === 'r1.html' ? 'no-store' : 'public, max-age=31536000, immutable', req.method === 'HEAD')
}

async function file(res: ServerResponse, path: string, type: string, cache: string, head = false): Promise<void> {
  const body = await readFile(path)
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': String(body.length), 'Cache-Control': cache })
  res.end(head ? undefined : body)
}

function end(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end(text)
}

// ─── Its conversation ────────────────────────────────────────────────────────

/** The R1's conversation with Stitch: one per R1, made the first time (and again after it was deleted). */
function chatFor(caller: R1Caller, fresh: boolean): ID {
  const device = deviceById(caller.deviceId)
  const had = !fresh && device?.chatId ? db('chats').get(device.chatId) : null
  if (had) return had.id
  const now = Date.now()
  const chat: Chat = {
    id: nanoid(10),
    title: caller.name || 'Rabbit R1',
    createdAt: now,
    updatedAt: now,
    askBeforeGenerating: false,
    llm: getSettings().defaultLlm,
    spoken: true,
    messages: []
  }
  db('chats').put(chat)
  setDeviceChat(caller.deviceId, chat.id)
  return chat.id
}

function needWindow(): void {
  if (!appWindow()) throw new Error('Stitch’s window is closed on the PC — open Stitch there and try again.')
}

function needCaller(caller: R1Caller | undefined): R1Caller {
  if (!caller?.deviceId) throw new Error('Only a paired Rabbit R1 can do that.')
  return caller
}

// ─── Hearing ─────────────────────────────────────────────────────────────────

/** What a recording says, with Stitch's own speech-to-text (Parakeet, the voice chat's) on this PC. */
async function transcribe(bytes: Uint8Array, mime: string): Promise<string> {
  const s = voiceChatStatus()
  if (!s.packages || !s.models) throw new Error('Stitch’s speech-to-text isn’t set up on the PC yet — start a voice chat there once to download it.')
  const url = engineUrl()
  if (!isLocalUrl(url)) throw new Error('Stitch Voice runs on another machine, so this PC can’t transcribe.')
  await ensureEngine()
  const ext = /webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : /mp4|aac|m4a/.test(mime) ? 'm4a' : /mpeg|mp3/.test(mime) ? 'mp3' : 'wav'
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime || 'audio/wav' }), `r1.${ext}`)
  form.append('model', STITCH_STT_MODEL)
  form.append('response_format', 'json')
  const r = await fetch(`${url.replace(/\/+$/, '')}/v1/audio/transcriptions`, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) })
  const j = (await r.json().catch(() => ({}))) as { text?: string; error?: unknown }
  if (!r.ok) throw new Error(typeof j.error === 'string' ? j.error : `Speech-to-text failed (HTTP ${r.status})`)
  return (j.text ?? '').trim()
}

// ─── What it shows ───────────────────────────────────────────────────────────

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)
const assetPath = (id?: ID): string | undefined => (id ? db('assets').get(id)?.path : undefined)

function stories(): R1Story[] {
  return db('adventures')
    .list()
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 40)
    .map((a) => {
      const last = [...(a.actions ?? [])].reverse().find((x) => x.type === 'continue' || x.type === 'start' || x.type === 'story')
      return { id: a.id, title: a.title || 'Untitled story', cover: assetPath(a.coverAssetId), updatedAt: a.updatedAt ?? a.createdAt, last: last ? clip(last.text, 280) : undefined }
    })
}

function story(id: ID): { id: ID; title: string; cover?: string; turns: { id: ID; type: string; text: string; still?: string }[] } | null {
  const a = db('adventures').get(id)
  if (!a) return null
  const turns = (a.actions ?? []).slice(-8).map((x) => {
    const still = x.media?.filter((m) => m.role === 'see' && m.kind === 'image').pop()
    return { id: x.id, type: x.type, text: clip(x.text, 2400), still: assetPath(still?.assetId) }
  })
  return { id: a.id, title: a.title || 'Untitled story', cover: assetPath(a.coverAssetId), turns }
}

function recent(kind: R1Item['kind'], limit: number, before?: number): R1Item[] {
  return db('assets')
    .list()
    .filter((a) => a.kind === kind && !a.hidden && !a.trashedAt && !a.tags?.includes('voice-preview') && (!before || a.createdAt < before))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, Math.min(60, Math.max(1, limit)))
    .map((a) => ({ id: a.id, kind, path: a.path, name: a.name, prompt: a.prompt ? clip(a.prompt, 200) : undefined, createdAt: a.createdAt, duration: a.duration }))
}

function songs(): R1Song[] {
  return db('songs')
    .list()
    .filter((s) => s.status === 'done' && !s.trashedAt && s.assetId)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, 80)
    .flatMap((s) => {
      const path = assetPath(s.assetId)
      return path ? [{ id: s.id, title: s.title || 'Untitled', path, cover: assetPath(s.coverAssetId), duration: s.duration, style: s.style ? clip(s.style, 80) : undefined }] : []
    })
}

// ─── Channels ────────────────────────────────────────────────────────────────

export function registerR1(): void {
  handle('r1:say', (req, caller) => {
    const who = needCaller(caller)
    const text = String(req?.text ?? '').trim()
    if (!text) throw new Error('Nothing was heard.')
    needWindow()
    const chatId = req.chatId && db('chats').get(req.chatId) ? req.chatId : chatFor(who, !!req.fresh)
    emit('r1:turn', { chatId, text })
    return { chatId }
  })
  handle('r1:chat', (fresh, caller) => ({ chatId: chatFor(needCaller(caller), !!fresh) }))
  handle('r1:stop', (chatId) => {
    emit('r1:turn', { chatId, stop: true })
  })
  // The PC's window reports how a turn the R1 asked for goes (`lib/r1-turns.ts`).
  handle('r1:live', (live) => emit('r1:reply', live))
  handle('r1:speak', async (text) => {
    const out = await speakAudio(String(text ?? '').slice(0, 4000))
    return { bytes: out.bytes, mime: out.mime }
  })
  handle('r1:transcribe', async (bytes, mime) => {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('No recording came through.')
    if (bytes.length > 25 * 1024 * 1024) throw new Error('That recording is too long.')
    return { text: await transcribe(bytes, mime ?? 'audio/wav') }
  })
  handle('r1:tool', async (name, args, caller) => {
    const who = needCaller(caller)
    if (!(R1_TOOLS as readonly string[]).includes(name)) throw new Error(`The R1 can't use ${name}.`)
    needWindow()
    // A story turn waits on the story's own model: give it the time a slow local model takes.
    const wait = name === 'story_turn' || name === 'start_story' ? 6 * 60_000 : 90_000
    const chatId = deviceById(who.deviceId)?.chatId
    const r = await callAppTool(name, args ?? {}, { source: 'voice', voice: true, ...(chatId ? { chatId } : {}) }, wait)
    return { text: r.text, isError: r.isError, jobIds: r.jobIds, assets: r.assets }
  })
  handle('r1:stories', () => stories())
  handle('r1:story', (id) => story(id))
  handle('r1:recent', (req) => recent(req?.kind ?? 'image', req?.limit ?? 24, req?.before))
  handle('r1:songs', () => songs())
}
