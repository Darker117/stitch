// Voice chat — realtime, full-duplex conversations (`voice:chat*`, types `@shared/voice-chat`). The listening half runs
// inside Stitch Voice's server (`resources/voice-server/realtime.py`): a WebSocket on this PC's loopback that takes
// the microphone, streams what it hears in 0.6 s micro-turns (duplex: the text model decides when to talk — see
// `@shared/duplex`) and speaks reply phrases with the engine's own voices. It needs the voice
// engine's env plus `websockets` + `onnx-asr` (installed as an env extra) and three small models in
// `<voice-engine>/realtime-models` (Silero VAD, Smart Turn v3, Parakeet TDT 0.6B v3 int8 ≈ 680 MB), downloaded by
// `server.py --download realtime`. The renderer (`lib/voice-chat`) connects to the URL `voice:chatStart` returns.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Character, CharacterVoice, VoiceChatPick, VoiceConnector } from '@shared/types'
import type { VoiceChatSession, VoiceChatStatus, VoiceChatVoiceOption } from '@shared/voice-chat'
import { emit, handle } from '../../ipc'
import { getSettings, updateSettings } from '../../settings'
import { db } from '../../store'
import { engineDir, engineInstalled, engineUrl, ensureEngine, envProcessEnv, envPython, installEnvExtra, isLocalUrl, serverScript, setEnvExtras } from './engine'
import { KOKORO_VOICES, kokoroRequest } from './kokoro'
import { LOCAL_SPEAKERS, qwenRequest, sizeFor } from './local'
import { POCKET_VOICES, pocketRequest } from './pocket'

const MB = 1024 * 1024
const DOWNLOAD_BYTES = 680 * MB

/** The files realtime.py loads (keep in step with its FILES). */
const FILES: [string, string][] = [
  ['parakeet', 'config.json'],
  ['parakeet', 'vocab.txt'],
  ['parakeet', 'nemo128.onnx'],
  ['parakeet', 'decoder_joint-model.int8.onnx'],
  ['parakeet', 'encoder-model.int8.onnx'],
  ['smart-turn', 'smart-turn-v3.2-cpu.onnx'],
  ['silero', 'onnx/model.onnx']
]
const SPECS = ['websockets>=13', 'onnx-asr>=0.12']

const modelsDir = (): string => join(engineDir(), 'realtime-models')
const markerFile = (): string => join(engineDir(), 'voice-chat.json')

interface Marker {
  packages: string[]
  bytes: number
  versions: Record<string, string>
  installedAt: number
}

function readMarker(): Marker | undefined {
  try {
    return JSON.parse(readFileSync(markerFile(), 'utf8')) as Marker
  } catch {
    return undefined
  }
}

let installing: VoiceChatStatus['installing']
/** The voice chat server the last session got (the phone relay connects to it). */
let upstream: { port: number; token: string } | undefined

/** Where the voice chat server listens on this PC's loopback, once a session has started it. */
export function realtimeUpstream(): { port: number; token: string } | undefined {
  return upstream
}
let lastError: string | undefined

function anyEngine(): boolean {
  return engineInstalled('kokoro') || engineInstalled('pocket') || engineInstalled('qwen3')
}

export function voiceChatStatus(): VoiceChatStatus {
  const packages = !!readMarker()
  const models = FILES.every(([dir, f]) => existsSync(join(modelsDir(), dir, ...f.split('/'))))
  const remote = !isLocalUrl(engineUrl())
  const engine = anyEngine()
  return { engine, packages, models, ready: engine && packages && models && !remote, remote: remote || undefined, installing, error: lastError, downloadBytes: DOWNLOAD_BYTES }
}

function changed(): void {
  emit('voice:chat', voiceChatStatus())
}

/** Install the listening tools and download the models (nothing happens silently: the user starts this). */
async function install(): Promise<VoiceChatStatus> {
  if (installing) return voiceChatStatus()
  lastError = undefined
  const steps = 2
  try {
    if (!readMarker()) {
      installing = { label: 'Installing the listening tools', step: 1, steps }
      changed()
      const r = await installEnvExtra('voice-chat', {
        label: 'Voice chat',
        specs: SPECS,
        modules: ['websockets', 'onnx_asr'],
        dists: ['websockets', 'onnx-asr'],
        onStep: (label) => {
          installing = { label: 'Installing the listening tools', step: 1, steps, detail: label }
          changed()
        }
      })
      writeFileSync(markerFile(), JSON.stringify({ packages: r.packages, bytes: r.bytes, versions: r.versions, installedAt: Date.now() } satisfies Marker, null, 2))
    }
    if (!voiceChatStatus().models) {
      installing = { label: 'Downloading the listening models', step: 2, steps, detail: '≈ 680 MB' }
      changed()
      await downloadModels((line) => {
        installing = { label: 'Downloading the listening models', step: 2, steps, detail: line }
        changed()
      })
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    throw err
  } finally {
    installing = undefined
    changed()
  }
  return voiceChatStatus()
}

function downloadModels(progress: (line: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(envPython(), [serverScript(), '--download', 'realtime'], { cwd: engineDir(), env: envProcessEnv({ STITCH_REALTIME_MODELS: modelsDir() }), windowsHide: true })
    const tail: string[] = []
    const onData = (d: Buffer): void => {
      for (const line of d.toString('utf8').split(/\r?\n/)) {
        const t = line.trim()
        if (!t || t.startsWith('@@')) continue
        tail.push(t)
        if (tail.length > 8) tail.shift()
        const m = /Downloading \S+\/(\S+)/.exec(t)
        if (m) progress(m[1])
      }
    }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
    proc.on('error', reject)
    proc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Downloading the voice chat models failed: ${tail.slice(-2).join(' · ') || `exit ${code}`}`))))
  })
}

/** The voice to speak with: the one asked for, else the default voice — on a local engine that can stream. */
async function resolveVoice(voice?: CharacterVoice): Promise<VoiceChatSession['voice'] & { tts: Record<string, unknown> }> {
  const settings = getSettings()
  const want = voice ?? (settings.defaultVoice as CharacterVoice | undefined) ?? {}
  const conn = want.connectorId ? (db('connectors').get(want.connectorId) as VoiceConnector | undefined) : undefined
  const kind = conn?.category === 'voice' ? conn.kind : undefined
  const note = kind && !['local-kokoro', 'local-pocket', 'local-qwen'].includes(kind) ? `${conn!.name} can't speak in real time here — using a local voice.` : undefined
  const use = (k: 'kokoro' | 'pocket' | 'qwen3'): boolean => engineInstalled(k) && (kind === undefined || note !== undefined || kind === `local-${k === 'qwen3' ? 'qwen' : k}`)
  if (kind === 'local-pocket' && engineInstalled('pocket')) {
    const r = await pocketRequest(want)
    const name = POCKET_VOICES.find((v) => v.id === r.body.voice)?.name ?? (r.body.ref_audio || r.body.ref_audio_b64 ? 'Cloned voice' : 'Alba')
    return { engine: 'pocket', name, note: r.notes[0], tts: r.body }
  }
  if (kind === 'local-qwen' && engineInstalled('qwen3')) {
    const r = await qwenRequest(want, sizeFor(conn?.model), undefined)
    const name = r.sampleId ? 'Cloned voice' : r.body.design ? 'Designed voice' : (LOCAL_SPEAKERS.find((s) => s.id === r.body.speaker)?.name ?? 'Ryan')
    return { engine: 'qwen3', name, note: 'Qwen3-TTS speaks clause by clause — Kokoro and Pocket TTS answer faster.', tts: r.body }
  }
  if (use('kokoro')) {
    const r = kokoroRequest(kind === 'local-kokoro' ? want : {})
    const name = KOKORO_VOICES.find((v) => v.id === r.body.voice)?.name ?? String(r.body.voice)
    return { engine: 'kokoro', name, note, tts: r.body }
  }
  if (use('pocket')) {
    const r = await pocketRequest({})
    return { engine: 'pocket', name: 'Alba', note, tts: r.body }
  }
  if (engineInstalled('qwen3')) {
    const r = await qwenRequest({ voiceId: 'Ryan' }, '1.7B', undefined)
    return { engine: 'qwen3', name: 'Ryan', note, tts: r.body }
  }
  throw new Error('Voice chat needs a local voice — install Kokoro (fastest), Pocket TTS or Qwen3-TTS in Generate → Voice.')
}

// ─── Picking the voice in the voice chat window ──────────────────────────────

const ENGINE_LABEL: Record<VoiceChatPick['engine'], string> = { kokoro: 'Kokoro', pocket: 'Pocket TTS', qwen3: 'Qwen3-TTS' }
const ENGINE_KIND: Record<VoiceChatPick['engine'], VoiceConnector['kind']> = { kokoro: 'local-kokoro', pocket: 'local-pocket', qwen3: 'local-qwen' }

const presetDetail = (labels: Record<string, string> | undefined): string | undefined =>
  [labels?.language, labels?.gender].filter(Boolean).join(' · ') || undefined

/**
 * How one of your characters' voices can speak in real time: their own preset on a local engine, a clone of their
 * sample (Pocket TTS, else Qwen3-TTS), or their design (Qwen3-TTS). Provider voices (ElevenLabs…) can't stream here.
 */
function characterPick(c: Character): VoiceChatPick | null {
  const v = c.voice
  if (!v) return null
  const conn = v.connectorId ? (db('connectors').get(v.connectorId) as VoiceConnector | undefined) : undefined
  const own = (Object.keys(ENGINE_KIND) as VoiceChatPick['engine'][]).find((e) => ENGINE_KIND[e] === conn?.kind)
  if (own && engineInstalled(own) && (v.voiceId || v.sampleAssetId || v.design)) return { key: `char:${c.id}`, engine: own, voice: v, name: c.name }
  if (v.sampleAssetId && engineInstalled('pocket')) return { key: `char:${c.id}`, engine: 'pocket', voice: { sampleAssetId: v.sampleAssetId, sampleText: v.sampleText, language: v.language }, name: c.name }
  if ((v.sampleAssetId || v.design) && engineInstalled('qwen3')) return { key: `char:${c.id}`, engine: 'qwen3', voice: v, name: c.name }
  return null
}

function chatVoiceOptions(): { options: VoiceChatVoiceOption[]; current?: string } {
  const options: VoiceChatVoiceOption[] = []
  for (const c of db('characters').list() as Character[]) {
    if (c.fromStory) continue
    const pick = characterPick(c)
    if (!pick) continue
    const how = pick.voice.sampleAssetId && pick.engine !== 'kokoro' ? 'Clone' : pick.voice.design && !pick.voice.voiceId ? 'Designed' : 'Preset'
    options.push({ key: pick.key, name: c.name, detail: `${how} · ${ENGINE_LABEL[pick.engine]}`, group: 'yours', pick, avatarAssetId: c.referenceAssetId })
  }
  if (engineInstalled('kokoro'))
    for (const v of KOKORO_VOICES) options.push({ key: `kokoro:${v.id}`, name: v.name, detail: presetDetail(v.labels), group: 'kokoro', pick: { key: `kokoro:${v.id}`, engine: 'kokoro', voice: { voiceId: v.id }, name: v.name } })
  if (engineInstalled('pocket'))
    for (const v of POCKET_VOICES) options.push({ key: `pocket:${v.id}`, name: v.name, detail: presetDetail(v.labels), group: 'pocket', pick: { key: `pocket:${v.id}`, engine: 'pocket', voice: { voiceId: v.id }, name: v.name } })
  if (engineInstalled('qwen3'))
    for (const v of LOCAL_SPEAKERS) options.push({ key: `qwen3:${v.id}`, name: v.name, detail: presetDetail(v.labels), group: 'qwen3', pick: { key: `qwen3:${v.id}`, engine: 'qwen3', voice: { voiceId: v.id }, name: v.name } })
  return { options, current: getSettings().voiceChat?.voice?.key ?? undefined }
}

/** A picked voice → the voice server request it speaks with (a character's pick is re-read, so edits to them count). */
async function resolvePick(pick: VoiceChatPick): Promise<VoiceChatSession['voice'] & { tts: Record<string, unknown> }> {
  let p = pick
  if (pick.key.startsWith('char:')) {
    const c = db('characters').get(pick.key.slice(5)) as Character | undefined
    const fresh = c ? characterPick(c) : null
    if (!fresh) throw new Error(`${pick.name ?? 'That character'} has no voice voice chat can use any more.`)
    p = fresh
  }
  if (!engineInstalled(p.engine)) throw new Error(`${ENGINE_LABEL[p.engine]} isn't installed on this PC.`)
  const name = p.name ?? 'Voice'
  if (p.engine === 'kokoro') {
    const r = kokoroRequest(p.voice)
    return { engine: 'kokoro', name, note: r.notes[0], tts: r.body }
  }
  if (p.engine === 'pocket') {
    const r = await pocketRequest(p.voice)
    return { engine: 'pocket', name, note: r.notes[0], tts: r.body }
  }
  const conn = (db('connectors').list() as VoiceConnector[]).find((x) => x.category === 'voice' && x.kind === 'local-qwen')
  const r = await qwenRequest(p.voice, sizeFor(conn?.model), undefined)
  return { engine: 'qwen3', name, note: 'Qwen3-TTS speaks clause by clause — Kokoro and Pocket TTS answer faster.', tts: r.body }
}

/** Switch (and remember) voice chat's voice; null = back to the default voice. */
async function chooseVoice(pick: VoiceChatPick | null): Promise<Pick<VoiceChatSession, 'tts' | 'voice'>> {
  const v = pick ? await resolvePick(pick) : await resolveVoice(undefined)
  updateSettings({ voiceChat: { voice: pick ?? (null as unknown as undefined) } })
  const { tts, ...voice } = v
  return { tts, voice }
}

async function start(voice?: CharacterVoice): Promise<VoiceChatSession> {
  const st = voiceChatStatus()
  if (st.remote) throw new Error('Voice chat needs the voice engine on this PC — its server is set to another machine (Connectors → Stitch Voice).')
  if (!st.engine) throw new Error('Voice chat needs a local voice — install Kokoro (fastest), Pocket TTS or Qwen3-TTS in Generate → Voice.')
  if (!st.packages || !st.models) throw new Error('Voice chat isn’t installed yet.')
  // The voice picked in the voice chat window, unless the caller asks for one; a pick that can't speak any more
  // (engine removed, character's voice gone) falls back to the default voice.
  const saved = !voice ? getSettings().voiceChat?.voice : undefined
  const v = saved ? await resolvePick(saved).catch(() => resolveVoice(undefined)) : await resolveVoice(voice)
  await ensureEngine()
  // The server starts loading the listening models and this voice right away, while the renderer connects.
  const res = await fetch(`${engineUrl()}/realtime/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tts: v.tts }), signal: AbortSignal.timeout(30_000) })
  const body = (await res.json().catch(() => ({}))) as { port?: number; token?: string; error?: string }
  if (!res.ok || !body.port || !body.token) throw new Error(body.error ?? `The voice engine couldn't start voice chat (${res.status})`)
  const { tts, ...info } = v
  upstream = { port: body.port, token: body.token }
  return { url: `ws://127.0.0.1:${body.port}/?token=${encodeURIComponent(body.token)}`, tts, voice: info }
}

export function registerVoiceChat(): void {
  // Its packages stay when a voice engine is removed (the env is shared).
  setEnvExtras(() => {
    const m = readMarker()
    return m ? [{ packages: m.packages, specs: SPECS, bytes: m.bytes }] : []
  })
  handle('voice:chatStatus', () => voiceChatStatus())
  handle('voice:chatInstall', () => install())
  handle('voice:chatStart', (voice) => start(voice))
  handle('voice:chatVoices', () => chatVoiceOptions())
  handle('voice:chatVoice', (pick) => chooseVoice(pick ?? null))
}
