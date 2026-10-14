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
import type { LlmConnector } from '@shared/types'
import { getSettings } from '../../settings'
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
    if (!sttReady()) return sendJson(res, 503, { error: { message: STT_MISSING } })
    return sendJson(res, 200, { object: 'list', data: [{ id: STITCH_STT_MODEL, object: 'model', owned_by: 'stitch' }] })
  }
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

/** Its own speech-to-text models (faster-whisper, sherpa-onnx, Parakeet, Moonshine…) in its model cache. */
function hasOwnAsr(): boolean {
  try {
    return readdirSync(modelsDir()).some((n) => /^models--(Systran--faster|deepdml--faster-whisper|csukuangfj--sherpa-onnx|nvidia--parakeet|UsefulSensors--moonshine|openai--whisper|mlx-community--(whisper|parakeet))/i.test(n))
  } catch {
    return false
  }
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
      // The engine: once, when VoiceStudio has no speech-to-text model of its own (its own choice stays after that).
      if (!state.asr) {
        if (mine && !hasOwnAsr()) {
          await call(api, '/engines/select', { method: 'POST', body: JSON.stringify({ family: 'asr', backend_id: 'openai-compat-asr' }) })
          log("· Speech-to-text: Stitch's Parakeet")
        }
        state.asr = true
      }
    }
  } catch (err) {
    log(`· Couldn't hand VoiceStudio Stitch's speech-to-text: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    if (!state.llm) {
      const def = getSettings().defaultLlm
      const c = def ? (db('connectors').get(def.connectorId) as LlmConnector | undefined) : undefined
      const provider = c?.kind === 'lmstudio' ? 'lmstudio' : c?.kind === 'ollama' ? 'ollama' : undefined
      if (c && def && provider) {
        const list = (await call(api, '/api/settings/llm-providers')) as { active?: string | null; providers?: { id: string; has_key?: boolean; configured?: boolean }[] }
        // Only into an empty slot: a provider the user set up in VoiceStudio stays theirs.
        if (!list.active) {
          const base = c.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
          await call(api, `/api/settings/llm-providers/${provider}`, { method: 'PUT', body: JSON.stringify({ base_url: `${base}/v1`, model: def.model, make_active: true }) })
          log(`· Text model: ${def.model} (${provider === 'lmstudio' ? 'LM Studio' : 'Ollama'})`)
        }
      }
      state.llm = true
    }
  } catch (err) {
    log(`· Couldn't hand VoiceStudio the text model: ${err instanceof Error ? err.message : String(err)}`)
  }
  writeState(state)
}

/** Is VoiceStudio's speech-to-text Stitch's? (for its status) */
export function sharesStt(): boolean {
  return existsSync(stateFile()) && !!readState().asr && sttReady()
}
