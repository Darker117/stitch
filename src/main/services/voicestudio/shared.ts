// What Stitch shares with VoiceStudio, so it never needs a second copy of what's already on this PC:
//  - speech-to-text: the voice chat's Parakeet, through an OpenAI-compatible route on the proxy
//    (`/__stitch/v1/audio/transcriptions` → the local voice engine's `/v1/audio/transcriptions`) — VoiceStudio's
//    "OpenAI-compatible (remote server)" ASR engine, which its reference transcription, dubbing and Transcribe use;
//  - the Hugging Face token (HF_TOKEN in its backend's environment: gated downloads like pyannote);
//  - the user's local text model (LM Studio / Ollama) for its translation and writing tools.
// Its own settings are set once, and only where the user hasn't chosen something themselves.
import { app } from 'electron'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { deeplBase } from '@shared/keys'
import { STITCH_LLM_MODEL, VOICESTUDIO_SKILLS } from '@shared/voicestudio'
import { getSettings } from '../../settings'
import { serviceBaseUrl, serviceKey } from '../keys'
import { bridgeModelId, onBridgeRequest } from '../agents/model-bridge'
import { db } from '../../store'
import { engineUrl, ensureEngine, isLocalUrl } from '../voice/engine'
import { voiceChatStatus } from '../voice/realtime'
import { modelsDir } from './paths'

export const STITCH_STT_MODEL = 'parakeet-tdt-0.6b-v3'
const STT_MISSING = "Stitch's speech-to-text (Parakeet) isn't set up yet — start voice chat once in Stitch (the chat's voice button) to install it."

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
  res.end(body)
}

const sttReady = (): boolean => {
  const s = voiceChatStatus()
  return s.packages && s.models
}

/** The proxy's `/__stitch/v1/*`: the OpenAI-compatible routes VoiceStudio is pointed at. */
export async function stitchApi(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const p = path.replace(/^\/__stitch\/v1/, '') || '/'
  if (p === '/models' && req.method === 'GET') {
    const data = [{ id: STITCH_LLM_MODEL, object: 'model', owned_by: 'stitch' }, ...(sttReady() ? [{ id: STITCH_STT_MODEL, object: 'model', owned_by: 'stitch' }] : [])]
    return sendJson(res, 200, { object: 'list', data })
  }
  // Its text requests: answered by the model Stitch uses (its default text model) through Stitch's model bridge —
  // any connector works (LM Studio, Ollama, llama.cpp, Anthropic, OpenAI…), loaded the way Stitch loads it.
  if (p === '/chat/completions' && req.method === 'POST') return chat(req, res)
  if (p === '/audio/translations') {
    req.resume()
    return sendJson(res, 400, { error: { message: "Stitch's Parakeet transcribes in the language spoken; it doesn't translate." } })
  }
  if (p !== '/audio/transcriptions' || req.method !== 'POST') {
    req.resume()
    return sendJson(res, 404, { error: { message: `No route ${p}` } })
  }
  if (!sttReady()) {
    req.resume()
    return sendJson(res, 400, { error: { message: STT_MISSING } })
  }
  const url = engineUrl()
  if (!isLocalUrl(url)) {
    req.resume()
    return sendJson(res, 400, { error: { message: "Stitch's voice engine runs on another computer — speech-to-text for VoiceStudio needs it on this PC." } })
  }
  try {
    await ensureEngine()
  } catch (err) {
    req.resume()
    return sendJson(res, 503, { error: { message: `Stitch's voice engine didn't start: ${err instanceof Error ? err.message : String(err)}` } })
  }
  const u = new URL(url)
  const headers: Record<string, string | string[]> = {}
  for (const k of ['content-type', 'content-length']) {
    const v = req.headers[k]
    if (v !== undefined) headers[k] = v
  }
  const up = httpRequest({ host: u.hostname, port: Number(u.port || 80), method: 'POST', path: '/v1/audio/transcriptions', headers }, (r) => {
    let body = ''
    if ((r.statusCode ?? 500) >= 400) {
      // The voice server answers { error: "…" }; OpenAI's clients read { error: { message } }.
      r.setEncoding('utf8')
      r.on('data', (c: string) => (body += c))
      r.on('end', () => {
        let msg = body.slice(0, 500)
        try {
          const j = JSON.parse(body) as { error?: unknown }
          if (typeof j.error === 'string') msg = j.error
        } catch {
          /* not JSON */
        }
        sendJson(res, r.statusCode ?? 500, { error: { message: msg } })
      })
      return
    }
    res.writeHead(r.statusCode ?? 200, { 'content-type': r.headers['content-type'] ?? 'application/json' })
    r.pipe(res)
  })
  up.on('error', (err) => {
    if (!res.headersSent) sendJson(res, 502, { error: { message: `Stitch's voice engine didn't answer: ${err.message}` } })
    else res.destroy()
  })
  req.pipe(up)
}

async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const def = getSettings().defaultLlm
  const c = def ? db('connectors').get(def.connectorId) : undefined
  if (!def || !c || c.category !== 'llm') {
    req.resume()
    return sendJson(res, 503, { error: { message: 'Pick a text model in Stitch first (Settings → the default model) — VoiceStudio uses the one Stitch uses.' } })
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > 20 * 1024 * 1024) return sendJson(res, 413, { error: { message: 'Request too large' } })
    chunks.push(chunk)
  }
  let body: Record<string, unknown>
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  } catch {
    return sendJson(res, 400, { error: { message: 'Bad JSON' } })
  }
  body.model = bridgeModelId(def.connectorId, def.model)
  req.url = '/v1/chat/completions'
  return onBridgeRequest(req, res, JSON.stringify(body))
}

// ─── Setting VoiceStudio up to use them ──────────────────────────────────────

interface SharedState {
  /** Its speech-to-text engine was pointed at Stitch's (once). */
  asr?: boolean
  /** Its text model was set to the user's local one (once). */
  llm?: boolean
}

const stateFile = (): string => join(app.getPath('userData'), 'voicestudio-shared.json')
function readState(): SharedState {
  try {
    return JSON.parse(readFileSync(stateFile(), 'utf8')) as SharedState
  } catch {
    return {}
  }
}
function writeState(s: SharedState): void {
  try {
    writeFileSync(stateFile(), JSON.stringify(s))
  } catch {
    /* read-only profile */
  }
}

/** A Hugging Face repo in its model cache with a snapshot (what its engine would load). */
function cached(repo: string): boolean {
  try {
    const dir = join(modelsDir(), `models--${repo.replace(/\//g, '--')}`, 'snapshots')
    return readdirSync(dir).some((rev) => readdirSync(join(dir, rev)).length > 0)
  } catch {
    return false
  }
}

/**
 * Clone voices whose reference transcript is empty (saved while no speech-to-text was there — VoiceStudio only fills
 * it in at save time, and without one every render falls back to OmniVoice's own Whisper, which isn't downloaded):
 * transcribed with Stitch's Parakeet and saved on the voice. Runs at start and every minute while it runs; a voice
 * that couldn't be done waits ten minutes before another try.
 */
const triedAt = new Map<string, number>()
export async function fillTranscripts(api: string, log: (line: string) => void): Promise<number> {
  if (!sttReady()) return 0
  const url = engineUrl()
  if (!isLocalUrl(url)) return 0
  const list = (await call(api, '/profiles').catch(() => [])) as { id: string; name?: string; kind?: string; ref_text?: string | null; ref_audio_path?: string | null }[]
  const todo = (Array.isArray(list) ? list : []).filter((p) => p.kind === 'clone' && p.ref_audio_path && !(p.ref_text ?? '').trim() && Date.now() - (triedAt.get(p.id) ?? 0) > 10 * 60_000)
  if (!todo.length) return 0
  let done = 0
  try {
    await ensureEngine()
  } catch {
    return 0
  }
  for (const p of todo) {
    try {
      const audio = await fetch(`${api}/profiles/${encodeURIComponent(p.id)}/audio`, { signal: AbortSignal.timeout(30_000) })
      if (!audio.ok) throw new Error(`its clip: HTTP ${audio.status}`)
      const form = new FormData()
      form.append('file', new Blob([await audio.arrayBuffer()], { type: audio.headers.get('content-type') ?? 'audio/wav' }), 'reference.wav')
      form.append('model', STITCH_STT_MODEL)
      form.append('response_format', 'json')
      const r = await fetch(`${url.replace(/\/+$/, '')}/v1/audio/transcriptions`, { method: 'POST', body: form, signal: AbortSignal.timeout(180_000) })
      const j = (await r.json().catch(() => ({}))) as { text?: string; error?: unknown }
      const text = (j.text ?? '').trim()
      if (!r.ok || !text) throw new Error(typeof j.error === 'string' ? j.error : `no words heard (HTTP ${r.status})`)
      await call(api, `/profiles/${encodeURIComponent(p.id)}`, { method: 'PUT', body: JSON.stringify({ ref_text: text }) })
      triedAt.delete(p.id)
      done++
      log(`· Transcribed the reference clip of “${p.name ?? p.id}” with Stitch's Parakeet`)
    } catch (err) {
      triedAt.set(p.id, Date.now())
      log(`· Couldn't transcribe the reference clip of “${p.name ?? p.id}”: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return done
}

async function call(api: string, path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(`${api}${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`)
  return res.json().catch(() => ({}))
}

/** Point VoiceStudio at what Stitch shares (after its backend is up). Never throws: it's a convenience. */
export async function shareWithVoiceStudio(api: string, origin: string, log: (line: string) => void): Promise<void> {
  const state = readState()
  const ours = `${origin}/__stitch/v1`
  try {
    if (sttReady()) {
      // The server address: Stitch's, unless the user pointed it at a server of their own.
      const cur = (await call(api, '/api/settings/asr-openai-compat')) as { base_url?: string; model?: string }
      const mine = !cur.base_url || /\/__stitch\/v1$/.test(cur.base_url)
      if (mine && (cur.base_url !== ours || cur.model !== STITCH_STT_MODEL)) {
        await call(api, '/api/settings/asr-openai-compat', { method: 'PUT', body: JSON.stringify({ base_url: ours, model: STITCH_STT_MODEL }) })
      }
      // The engine: Stitch's whenever the one VoiceStudio has selected can't run — its model isn't downloaded (a
      // dictation model alone doesn't count). A working choice of its own stays.
      const eng = (await call(api, '/engines/asr')) as { active?: string; active_model?: string | null }
      if (mine && eng.active !== 'openai-compat-asr' && !(eng.active_model && cached(eng.active_model))) {
        await call(api, '/engines/select', { method: 'POST', body: JSON.stringify({ family: 'asr', backend_id: 'openai-compat-asr' }) })
        log(`· Speech-to-text: Stitch's Parakeet (${eng.active ?? 'its engine'} has no model downloaded)`)
      }
      state.asr = true
    }
  } catch (err) {
    log(`· Couldn't hand VoiceStudio Stitch's speech-to-text: ${err instanceof Error ? err.message : String(err)}`)
  }
  // Its text model is Stitch's (its own provider settings are hidden — bridge.js): its OpenAI-compatible "custom"
  // provider, pointed at the proxy's /__stitch/v1, is the active one — every start, so nothing else takes the slot
  // (a Hugging Face token in its environment would make its Hugging Face provider the automatic pick).
  try {
    const list = (await call(api, '/api/settings/llm-providers')) as { active?: string | null; providers?: { id: string; base_url?: string; model?: string }[] }
    const cur = list.providers?.find((x) => x.id === 'custom')
    if (list.active !== 'custom' || cur?.base_url?.replace(/\/+$/, '') !== ours || cur?.model !== STITCH_LLM_MODEL) {
      await call(api, '/api/settings/llm-providers/custom', { method: 'PUT', body: JSON.stringify({ base_url: ours, model: STITCH_LLM_MODEL, make_active: true }) })
      log("· Text model: Stitch's (whatever model Stitch uses)")
    }
    state.llm = true
  } catch (err) {
    log(`· Couldn't hand VoiceStudio the text model: ${err instanceof Error ? err.message : String(err)}`)
  }
  await applySkills(api, log)
  await fillTranscripts(api, log).catch(() => 0)
  writeState(state)
}

/** Its AI features on / off as Stitch's Skills page has them, each on Stitch's model (no per-feature provider). */
export async function applySkills(api: string, log: (line: string) => void): Promise<void> {
  try {
    const want = getSettings().voiceStudio?.skills ?? {}
    const cur = (await call(api, '/api/settings/llm-skills')) as { skills?: { id: string; enabled: boolean; provider_override: string | null }[] }
    for (const s of cur.skills ?? []) {
      if (!VOICESTUDIO_SKILLS.some((k) => k.id === s.id)) continue
      const on = want[s.id] !== false
      if (s.enabled !== on || s.provider_override) await call(api, `/api/settings/llm-skills/${s.id}`, { method: 'PUT', body: JSON.stringify({ enabled: on, provider_override: null }) })
    }
  } catch (err) {
    log(`· Couldn't set VoiceStudio's AI features: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Is VoiceStudio's speech-to-text Stitch's? (for its status) */
/**
 * The keys Stitch holds that VoiceStudio uses, as the environment its backend reads at start (nothing is saved in
 * VoiceStudio; its own key fields are hidden — bridge.js): DeepL / Microsoft Translator from Connectors → Keys (a free
 * DeepL key gets the free endpoint). The Hugging Face token goes in backend.ts; its text requests come to Stitch's own
 * model (`chat`), so AI providers' keys never leave Stitch. A key saved in Stitch restarts it when nothing is open on it.
 */
export function voiceStudioKeyEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  const deepl = serviceKey('deepl')
  if (deepl) {
    env.DEEPL_API_KEY = deepl
    env.DEEPL_BASE_URL = deeplBase(deepl, serviceBaseUrl('deepl'))
  }
  const ms = serviceKey('microsoft-translator')
  if (ms) {
    env.MICROSOFT_API_KEY = ms
    const base = serviceBaseUrl('microsoft-translator')
    if (base) env.MICROSOFT_BASE_URL = base.replace(/\/+$/, '')
  }
  return env
}

/** Secrets VoiceStudio reads (a change restarts it): the translators' keys and the Hugging Face token. */
export function voiceStudioReads(secretId: string): boolean {
  return secretId === 'huggingface' || secretId === 'deepl' || secretId === 'microsoft-translator'
}

export function sharesStt(): boolean {
  return existsSync(stateFile()) && !!readState().asr && sttReady()
}
