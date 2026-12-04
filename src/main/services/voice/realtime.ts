// Voice chat — realtime, full-duplex conversations (`voice:chat*`, types `@shared/voice-chat`). The listening half runs
// inside Stitch Voice's server (`resources/voice-server/realtime.py`): a WebSocket on this PC's loopback that takes
// the microphone, streams what it hears in 0.6 s micro-turns (duplex: the text model decides when to talk — see
// `@shared/duplex`) and speaks reply phrases with the engine's own voices. It needs the voice
// engine's env plus `websockets` + `onnx-asr` (installed as an env extra) and three small models in
// `<voice-engine>/realtime-models` (Silero VAD, Smart Turn v3, Parakeet TDT 0.6B v3 int8 ≈ 680 MB), downloaded by
// `server.py --download realtime`. The renderer (`lib/voice-chat`) connects to the URL `voice:chatStart` returns.
//
// Replies speak with a local engine's voice or an ElevenLabs one (the account's voices; Eleven v4 Turbo by default, which
// performs audio tags). The ElevenLabs key never goes to the renderer: main hands it to the voice server
// (`/realtime/start` secrets, `/realtime/secret`) and the call's tts request only names the connector.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Character, CharacterVoice, VoiceChatPick, VoiceConnector } from '@shared/types'
import type { VoiceChatElevenModels, VoiceChatEngineOffer, VoiceChatSession, VoiceChatStatus, VoiceChatVoiceOption } from '@shared/voice-chat'
import { tagModel } from '@shared/audio-tags'
import { emit, handle } from '../../ipc'
import { getSecret, getSettings, updateSettings } from '../../settings'
import { db } from '../../store'
import { elevenBase, elevenModels, elevenVoices } from './elevenlabs'
import { downloadModel, engineDir, engineInstalled, engineStatus, engineUrl, ensureEngine, envProcessEnv, envPython, installEnvExtra, isLocalUrl, LOCAL_ENGINES, localEngineRunning, modelDownloaded, onEngineChange, runtimeInstalled, serverScript, setEnvExtras } from './engine'
import { KOKORO_VOICES, kokoroRequest } from './kokoro'
import { LOCAL_SPEAKERS, qwenRequest, sizeFor } from './local'
import { POCKET_VOICES, pocketRequest } from './pocket'
import { setHaruRealtime } from './haru'
import { detectGpus } from '../system'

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
// onnxruntime and soxr are named outright: onnx-asr doesn't depend on a runtime (it's an extra) and they had only ever
// been there because Qwen3-TTS brings them — on a PC with Kokoro or Pocket TTS alone the setup failed at its check
// ("No module named 'onnxruntime'"), and removing Qwen3-TTS took them away from under a working voice chat.
const SPECS = ['websockets>=13', 'onnx-asr>=0.12', 'onnxruntime>=1.20', 'soxr>=0.5']
const MODULES = ['websockets', 'onnx_asr', 'onnxruntime', 'soxr']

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

/**
 * The listening tools are really there: set up, and the speech recognizer's runtime still in the environment (it used
 * to come only with Qwen3-TTS — removing that engine left voice chat "installed" and unable to start).
 */
function toolsReady(): boolean {
  if (!readMarker()) return false
  if (process.platform !== 'win32') return true
  return existsSync(join(engineDir(), 'venv', 'Lib', 'site-packages', 'onnxruntime'))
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

/**
 * The local voices that answer in real time: Kokoro (on a GPU or the processor) and Pocket TTS stream as they speak.
 * Qwen3-TTS makes each clause whole before a sound comes out — seconds of silence a turn. A PC set up with only
 * Qwen3-TTS (the setup intro's voice pack was just that) had voice chat talking through it, with nothing in the voice
 * picker but its nine speakers: voice chat's own setup now brings Kokoro, and the picker offers what isn't installed.
 */
const fastVoice = (): boolean => engineInstalled('kokoro') || engineInstalled('pocket')

/** About what the voice engine's Python + PyTorch download when nothing of it is here yet. */
const RUNTIME_BYTES = { gpu: 3000 * MB, cpu: 300 * MB }
/** This PC has an NVIDIA GPU (the runtime is the CUDA build then) — looked up once, for the setup card's size. */
let nvidia = true

/** What setting voice chat up adds when no voice here answers in real time: Kokoro (and the runtime under it). */
function adds(): VoiceChatStatus['adds'] {
  if (fastVoice()) return undefined
  return { voice: 'kokoro', bytes: LOCAL_ENGINES.kokoro.downloadBytes, runtime: runtimeInstalled() ? undefined : RUNTIME_BYTES[nvidia ? 'gpu' : 'cpu'] }
}

export function voiceChatStatus(): VoiceChatStatus {
  const packages = toolsReady()
  const models = FILES.every(([dir, f]) => existsSync(join(modelsDir(), dir, ...f.split('/'))))
  const remote = !isLocalUrl(engineUrl())
  const engine = anyEngine()
  const ready = engine && packages && models && !remote
  // Once voice chat works, a missing real-time voice is an offer in the call, not a setup step.
  const more = ready ? undefined : adds()
  const downloadBytes = (models ? 0 : DOWNLOAD_BYTES) + (more ? more.bytes + (more.runtime ?? 0) : 0)
  return { engine, packages, models, ready, remote: remote || undefined, installing, error: lastError, downloadBytes, adds: more }
}

function changed(): void {
  emit('voice:chat', voiceChatStatus())
}

/** The first weights of an engine, fetched with it so the first call doesn't wait on a download (Qwen3-TTS: on first use). */
const FIRST_MODEL: Partial<Record<LocalEngine, string>> = { kokoro: 'kokoro-82m', pocket: 'pocket-english' }

/** What `registerVoiceChat` is given: installing an engine the way Generate → Voice does (with its connector). */
let installLocal: (id: LocalEngine) => Promise<void> = async () => {
  throw new Error('The voice engine isn’t ready yet.')
}
/** The step shown while an engine installs: the engine's own progress fills in its detail. */
let engineStep: { label: string; step: number; steps: number } | undefined

function showEngineStep(): void {
  if (!engineStep) return
  const a = engineStatus().activity
  const detail = a ? `${a.label}${a.progress ? ` · ${Math.round(a.progress * 100)}%` : ''}` : undefined
  if (installing?.label === engineStep.label && installing.detail === detail) return
  installing = { ...engineStep, detail }
  changed()
}

/** A local voice engine and its first voices, as one step of an install. */
async function installVoice(id: LocalEngine, step: number, steps: number): Promise<void> {
  const name = ENGINE_LABEL[id]
  engineStep = { label: `Installing ${name}`, step, steps }
  showEngineStep()
  try {
    if (!engineInstalled(id)) await installLocal(id)
    const model = FIRST_MODEL[id]
    if (model && !modelDownloaded(model)) {
      engineStep = { label: `Downloading ${name}’s voices`, step, steps }
      showEngineStep()
      await downloadModel(model)
    }
  } finally {
    engineStep = undefined
  }
}

/** The preset an engine speaks with when nothing else is picked. */
async function firstPick(id: LocalEngine): Promise<VoiceChatPick> {
  if (id === 'kokoro') {
    const voice = String(kokoroRequest({}).body.voice)
    const v = KOKORO_VOICES.find((x) => x.id === voice) ?? KOKORO_VOICES[0]
    return { key: `kokoro:${v.id}`, engine: 'kokoro', voice: { voiceId: v.id }, name: v.name }
  }
  if (id === 'pocket') {
    const voice = String((await pocketRequest({})).body.voice ?? '')
    const v = POCKET_VOICES.find((x) => x.id === voice) ?? POCKET_VOICES[0]
    return { key: `pocket:${v.id}`, engine: 'pocket', voice: { voiceId: v.id }, name: v.name }
  }
  const v = LOCAL_SPEAKERS.find((x) => x.id === 'Ryan') ?? LOCAL_SPEAKERS[0]
  return { key: `qwen3:${v.id}`, engine: 'qwen3', voice: { voiceId: v.id }, name: v.name }
}

/**
 * Set voice chat up (nothing happens silently: the user starts this): Kokoro when no voice here answers in real time
 * (with the voice engine's Python and PyTorch when nothing of it is installed), the listening tools, the listening models.
 */
async function install(): Promise<VoiceChatStatus> {
  if (installing) return voiceChatStatus()
  lastError = undefined
  const voice = adds()
  const first = voice ? 1 : 0
  const steps = first + 2
  try {
    if (voice) {
      await installVoice(voice.voice, 1, steps)
      // Voice chat speaks with it unless they picked a voice themselves (a default voice on Qwen3-TTS would stay the slow one).
      if (!getSettings().voiceChat?.voice) updateSettings({ voiceChat: { voice: await firstPick(voice.voice) } })
    }
    if (!toolsReady()) {
      installing = { label: 'Installing the listening tools', step: first + 1, steps }
      changed()
      const r = await installEnvExtra('voice-chat', {
        label: 'Voice chat',
        specs: SPECS,
        modules: MODULES,
        dists: ['websockets', 'onnx-asr'],
        onStep: (label) => {
          installing = { label: 'Installing the listening tools', step: first + 1, steps, detail: label }
          changed()
        }
      })
      writeFileSync(markerFile(), JSON.stringify({ packages: r.packages, bytes: r.bytes, versions: r.versions, installedAt: Date.now() } satisfies Marker, null, 2))
    }
    if (!voiceChatStatus().models) {
      installing = { label: 'Downloading the listening models', step: first + 2, steps, detail: '≈ 680 MB' }
      changed()
      await downloadModels((line) => {
        installing = { label: 'Downloading the listening models', step: first + 2, steps, detail: line }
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

/**
 * Add a local voice engine from the voice chat window (the picker's rows for engines that aren't installed, the call's
 * "Get Kokoro" offer) and make it voice chat's voice. The voice engine stops for the install, so the window ends its
 * call first and starts it again when this is done.
 */
async function addVoice(id: LocalEngine): Promise<VoiceChatStatus> {
  if (!(id in ENGINE_KIND)) throw new Error(`Unknown voice engine '${id}'`)
  if (installing) return voiceChatStatus()
  lastError = undefined
  try {
    await installVoice(id, 1, 1)
    updateSettings({ voiceChat: { voice: await firstPick(id) } })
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

type Resolved = VoiceChatSession['voice'] & { tts: Record<string, unknown> }

// ─── ElevenLabs ──────────────────────────────────────────────────────────────

/** An ElevenLabs connector voice chat can speak with (switched on, with a key). */
function elevenConnector(id: string | undefined): VoiceConnector | undefined {
  const c = id ? (db('connectors').get(id) as VoiceConnector | undefined) : undefined
  return c?.category === 'voice' && c.kind === 'elevenlabs' && c.enabled && getSecret(c.id) ? c : undefined
}

const elevenConnectors = (): VoiceConnector[] =>
  (db('connectors').list() as VoiceConnector[]).filter((c) => c.category === 'voice' && c.kind === 'elevenlabs' && c.enabled && !!getSecret(c.id))

/** Real time first: what voice chat recommends from an account's models. */
const REALTIME_ORDER = ['eleven_v4_turbo', 'eleven_flash_v2_5', 'eleven_v3_conversational', 'eleven_turbo_v2_5', 'eleven_flash_v2']

const LIVE_HINT: Record<string, string> = {
  eleven_v4_turbo: 'Real time · audio tags — recommended',
  eleven_flash_v2_5: 'Fastest · no audio tags',
  eleven_v3_conversational: 'Real time · audio tags',
  eleven_v4: 'Slower to start · audio tags',
  eleven_v3: 'Slower to start · audio tags',
  eleven_multilingual_v2: 'Slower to start'
}

/** The account's models for voice chat, and the one it speaks with (the user's pick when the account has it). */
async function elevenChoice(c: VoiceConnector): Promise<VoiceChatElevenModels> {
  const list = await elevenModels(c, getSecret(c.id)).catch(() => [])
  const models = list.map((m) => ({ ...m, hint: LIVE_HINT[m.value] ?? m.hint }))
  const has = (id: string): boolean => models.some((m) => m.value === id)
  const want = getSettings().voiceChat?.elevenModel
  const model = (want && has(want) ? want : REALTIME_ORDER.find(has)) ?? want ?? 'eleven_flash_v2_5'
  return { models, model }
}

/** Give the voice server this connector's key (voice chat speaks with it); quiet when voice chat isn't running yet. */
async function shareKey(c: VoiceConnector): Promise<void> {
  const key = getSecret(c.id)
  // No voice chat server up (never started, or the engine stopped since the last call): the next call's start hands
  // every key over. This used to go by `upstream` alone, which outlived the engine — picking an ElevenLabs voice after
  // the engine had stopped failed with "the voice engine is older than this Stitch".
  if (!key || !upstream || !localEngineRunning()) return
  const res = await fetch(`${engineUrl()}/realtime/secret`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id, key }), signal: AbortSignal.timeout(10_000) }).catch(() => null)
  if (!res) return
  if (!res.ok) throw new Error('The voice engine is older than this Stitch — stop it once (Generate → Voice) so voice chat can use ElevenLabs.')
}

async function elevenVoice(c: VoiceConnector, voiceId: string, name: string): Promise<Resolved> {
  const { model } = await elevenChoice(c)
  return {
    engine: 'elevenlabs',
    name,
    model,
    tags: tagModel(model),
    tts: { engine: 'elevenlabs', key: c.id, voice: voiceId, model, base: elevenBase(c) }
  }
}

/** The voice to speak with: the one asked for, else the default voice — on a local engine that can stream, or ElevenLabs. */
async function resolveVoice(voice?: CharacterVoice): Promise<Resolved> {
  const settings = getSettings()
  const want = voice ?? (settings.defaultVoice as CharacterVoice | undefined) ?? {}
  const conn = want.connectorId ? (db('connectors').get(want.connectorId) as VoiceConnector | undefined) : undefined
  const kind = conn?.category === 'voice' ? conn.kind : undefined
  const eleven = kind === 'elevenlabs' && want.voiceId && !want.voiceId.startsWith('clone:') ? elevenConnector(conn?.id) : undefined
  if (eleven && want.voiceId) return elevenVoice(eleven, want.voiceId, 'ElevenLabs voice')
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
    return { engine: 'qwen3', name, ...slowVoice(), tts: r.body }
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
    const slow = slowVoice()
    return { engine: 'qwen3', name: 'Ryan', ...slow, note: note ?? slow.note, tts: r.body }
  }
  throw new Error('Voice chat needs a local voice — install Kokoro (fastest), Pocket TTS or Qwen3-TTS in Generate → Voice.')
}

/**
 * What a call on Qwen3-TTS says about its voice: it speaks clause by clause, and when no real-time voice is installed
 * the call offers Kokoro right there.
 */
function slowVoice(): Pick<Resolved, 'note' | 'offer'> {
  if (fastVoice()) return { note: 'Qwen3-TTS speaks clause by clause — Kokoro and Pocket TTS answer faster.' }
  return { note: 'Qwen3-TTS makes each sentence whole before you hear it, so replies start late.', offer: { engine: 'kokoro', bytes: LOCAL_ENGINES.kokoro.downloadBytes } }
}

// ─── Picking the voice in the voice chat window ──────────────────────────────

type LocalEngine = Exclude<VoiceChatPick['engine'], 'elevenlabs' | 'phone'>
const ENGINE_LABEL: Record<VoiceChatPick['engine'], string> = { kokoro: 'Kokoro', pocket: 'Pocket TTS', qwen3: 'Qwen3-TTS', elevenlabs: 'ElevenLabs', phone: 'This phone' }
const ENGINE_KIND: Record<LocalEngine, VoiceConnector['kind']> = { kokoro: 'local-kokoro', pocket: 'local-pocket', qwen3: 'local-qwen' }

const presetDetail = (labels: Record<string, string> | undefined): string | undefined =>
  [labels?.language, labels?.gender].filter(Boolean).join(' · ') || undefined

/**
 * How one of your characters' voices can speak in real time: their ElevenLabs voice, their own preset on a local
 * engine, a clone of their sample (Pocket TTS, else Qwen3-TTS), or their design (Qwen3-TTS). OpenAI / Azure voices
 * can't stream here.
 */
function characterPick(c: Character): VoiceChatPick | null {
  const v = c.voice
  if (!v) return null
  const conn = v.connectorId ? (db('connectors').get(v.connectorId) as VoiceConnector | undefined) : undefined
  if (conn?.kind === 'elevenlabs' && v.voiceId && !v.voiceId.startsWith('clone:') && elevenConnector(conn.id)) return { key: `char:${c.id}`, engine: 'elevenlabs', voice: { connectorId: conn.id, voiceId: v.voiceId }, name: c.name }
  const own = (Object.keys(ENGINE_KIND) as LocalEngine[]).find((e) => ENGINE_KIND[e] === conn?.kind)
  if (own && engineInstalled(own) && (v.voiceId || v.sampleAssetId || v.design)) return { key: `char:${c.id}`, engine: own, voice: v, name: c.name }
  if (v.sampleAssetId && engineInstalled('pocket')) return { key: `char:${c.id}`, engine: 'pocket', voice: { sampleAssetId: v.sampleAssetId, sampleText: v.sampleText, language: v.language }, name: c.name }
  if ((v.sampleAssetId || v.design) && engineInstalled('qwen3')) return { key: `char:${c.id}`, engine: 'qwen3', voice: v, name: c.name }
  return null
}

/** What each local engine is, in the picker's words (its row when it isn't installed). */
const ENGINE_HINT: Record<LocalEngine, string> = {
  kokoro: `Fastest · ${KOKORO_VOICES.length} voices`,
  pocket: 'Fast on the processor · clones',
  qwen3: 'Clones and designs · slower'
}

function engineOffers(): VoiceChatEngineOffer[] {
  return (['kokoro', 'pocket', 'qwen3'] as LocalEngine[]).map((id) => ({
    id,
    name: ENGINE_LABEL[id],
    hint: ENGINE_HINT[id],
    installed: engineInstalled(id),
    downloadBytes: LOCAL_ENGINES[id].downloadBytes + (runtimeInstalled() ? 0 : RUNTIME_BYTES[nvidia ? 'gpu' : 'cpu'])
  }))
}

async function chatVoiceOptions(): Promise<{ options: VoiceChatVoiceOption[]; current?: string; eleven?: VoiceChatElevenModels; engines: VoiceChatEngineOffer[] }> {
  const options: VoiceChatVoiceOption[] = []
  for (const c of db('characters').list() as Character[]) {
    if (c.fromStory) continue
    const pick = characterPick(c)
    if (!pick) continue
    const how = pick.engine === 'elevenlabs' ? 'Voice' : pick.voice.sampleAssetId && pick.engine !== 'kokoro' ? 'Clone' : pick.voice.design && !pick.voice.voiceId ? 'Designed' : 'Preset'
    options.push({ key: pick.key, name: c.name, detail: `${how} · ${ENGINE_LABEL[pick.engine]}`, group: 'yours', pick, avatarAssetId: c.referenceAssetId })
  }
  if (engineInstalled('kokoro'))
    for (const v of KOKORO_VOICES) options.push({ key: `kokoro:${v.id}`, name: v.name, detail: presetDetail(v.labels), group: 'kokoro', pick: { key: `kokoro:${v.id}`, engine: 'kokoro', voice: { voiceId: v.id }, name: v.name } })
  if (engineInstalled('pocket'))
    for (const v of POCKET_VOICES) options.push({ key: `pocket:${v.id}`, name: v.name, detail: presetDetail(v.labels), group: 'pocket', pick: { key: `pocket:${v.id}`, engine: 'pocket', voice: { voiceId: v.id }, name: v.name } })
  if (engineInstalled('qwen3'))
    for (const v of LOCAL_SPEAKERS) options.push({ key: `qwen3:${v.id}`, name: v.name, detail: presetDetail(v.labels), group: 'qwen3', pick: { key: `qwen3:${v.id}`, engine: 'qwen3', voice: { voiceId: v.id }, name: v.name } })
  // The ElevenLabs account's voices (its own, cloned and added from the library).
  let eleven: VoiceChatElevenModels | undefined
  for (const c of elevenConnectors()) {
    const voices = await elevenVoices(c, getSecret(c.id)!).catch(() => [])
    for (const v of voices) {
      const key = `eleven:${c.id}:${v.id}`
      const detail = [v.labels?.accent, v.labels?.gender, v.cloned ? 'clone' : undefined].filter(Boolean).join(' · ') || v.description
      options.push({ key, name: v.name, detail, group: 'elevenlabs', pick: { key, engine: 'elevenlabs', voice: { connectorId: c.id, voiceId: v.id }, name: v.name } })
    }
    eleven ??= await elevenChoice(c)
  }
  return { options, current: getSettings().voiceChat?.voice?.key ?? undefined, eleven, engines: engineOffers() }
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
  const name = p.name ?? 'Voice'
  if (p.engine === 'elevenlabs') {
    const c = elevenConnector(p.voice.connectorId)
    if (!c || !p.voice.voiceId) throw new Error('That ElevenLabs voice can’t be used — check the ElevenLabs connector and its key.')
    await shareKey(c)
    return elevenVoice(c, p.voice.voiceId, name)
  }
  // A phone's own voice (its voice chat without a PC) never reaches the PC's voice server.
  if (p.engine === 'phone') throw new Error('That voice lives on your phone: it speaks in the phone’s own voice chat. Pick one of this PC’s voices.')
  if (!engineInstalled(p.engine)) throw new Error(`${ENGINE_LABEL[p.engine]} isn't installed on this PC.`)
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
  return { engine: 'qwen3', name, ...slowVoice(), tts: r.body }
}

/** Switch (and remember) voice chat's voice; null = back to the default voice. */
async function chooseVoice(pick: VoiceChatPick | null): Promise<Pick<VoiceChatSession, 'tts' | 'voice'>> {
  const v = pick ? await resolvePick(pick) : await resolveVoice(undefined)
  if (!pick && v.engine === 'elevenlabs') {
    const c = elevenConnector(String(v.tts.key))
    if (c) await shareKey(c)
  }
  updateSettings({ voiceChat: { voice: pick ?? (null as unknown as undefined) } })
  const { tts, ...voice } = v
  return { tts, voice }
}

/** The ElevenLabs model voice chat speaks with; → the voice again when the one in use is an ElevenLabs voice. */
async function chooseElevenModel(model: string): Promise<Pick<VoiceChatSession, 'tts' | 'voice'> | null> {
  updateSettings({ voiceChat: { elevenModel: model } })
  const pick = getSettings().voiceChat?.voice
  const v = pick ? await resolvePick(pick).catch(() => null) : await resolveVoice(undefined).catch(() => null)
  if (!v || v.engine !== 'elevenlabs') return null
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
  const { url } = await startServer(v.tts)
  const { tts, ...info } = v
  return { url, tts, voice: info }
}

/** The voice chat server running (the listening models and `tts`'s voice loading while the renderer connects). */
async function startServer(tts: Record<string, unknown> | undefined): Promise<{ url: string }> {
  await ensureEngine()
  // Cloud voices' keys go to the voice server itself (every ElevenLabs account, so a voice picked mid-call works too).
  const secrets = Object.fromEntries(elevenConnectors().map((c) => [c.id, getSecret(c.id)!]))
  const res = await fetch(`${engineUrl()}/realtime/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(tts ? { tts } : {}), secrets }), signal: AbortSignal.timeout(30_000) })
  const body = (await res.json().catch(() => ({}))) as { port?: number; token?: string; error?: string }
  if (!res.ok || !body.port || !body.token) throw new Error(body.error ?? `The voice engine couldn't start voice chat (${res.status})`)
  upstream = { port: body.port, token: body.token }
  return { url: `ws://127.0.0.1:${body.port}/?token=${encodeURIComponent(body.token)}` }
}

/** For Haru's voice clip: the voice a pick (else the default voice) speaks with in voice chat. */
async function clipVoice(pick: VoiceChatPick | undefined): Promise<{ engine: string; name: string; tts: Record<string, unknown> }> {
  const v = pick ? await resolvePick(pick) : await resolveVoice(undefined)
  return { engine: v.engine, name: v.name, tts: v.tts }
}

/** This PC's local voices, fastest engine first — what Haru's clip falls back to when the picked voice can't make one. */
async function localVoices(): Promise<{ engine: string; name: string; tts: Record<string, unknown> }[]> {
  const out: { engine: string; name: string; tts: Record<string, unknown> }[] = []
  if (engineInstalled('kokoro')) {
    const r = kokoroRequest({})
    out.push({ engine: 'kokoro', name: KOKORO_VOICES.find((v) => v.id === r.body.voice)?.name ?? String(r.body.voice), tts: r.body })
  }
  if (engineInstalled('pocket')) out.push({ engine: 'pocket', name: 'Alba', tts: (await pocketRequest({})).body })
  if (engineInstalled('qwen3')) {
    const conn = (db('connectors').list() as VoiceConnector[]).find((x) => x.category === 'voice' && x.kind === 'local-qwen')
    out.push({ engine: 'qwen3', name: 'Ryan', tts: (await qwenRequest({ voiceId: 'Ryan' }, sizeFor(conn?.model), undefined)).body })
  }
  return out
}

/** What a Haru call lacks of voice chat (its listening writes the user's words into the chat), or null. */
function haruMissing(): string | null {
  const st = voiceChatStatus()
  if (st.remote) return 'Voice chat needs the voice engine on this PC — its server is set to another machine (Connectors → Stitch Voice).'
  if (!st.engine || !st.packages || !st.models) return 'Haru’s calls use voice chat’s listening (for the transcript) — set voice chat up first.'
  return null
}

export function registerVoiceChat(hooks: { installEngine: (id: 'kokoro' | 'pocket' | 'qwen3') => Promise<void> }): void {
  installLocal = hooks.installEngine
  // An engine installing as a step of voice chat's setup: its own steps and download progress show in the card.
  onEngineChange(showEngineStep)
  // The voice chat server goes with the engine: nothing connects to (or shares keys with) one that has stopped.
  onEngineChange(() => {
    if (upstream && !localEngineRunning()) upstream = undefined
  })
  void detectGpus().then(
    (list) => (nvidia = list.some((g) => (g.vendor ?? 'nvidia') === 'nvidia')),
    () => {}
  )
  // A Haru call's server: the listening half only (Haru speaks itself). Its voice clip is read by the voice voice chat
  // would speak with (else by one of this PC's local voices).
  setHaruRealtime({ missing: haruMissing, start: () => startServer(undefined), voices: { pick: clipVoice, local: localVoices } })
  // Its packages stay when a voice engine is removed (the env is shared).
  setEnvExtras(() => {
    const m = readMarker()
    return m ? [{ packages: m.packages, specs: SPECS, bytes: m.bytes }] : []
  })
  handle('voice:chatStatus', () => voiceChatStatus())
  handle('voice:chatInstall', () => install())
  handle('voice:chatStart', (voice) => start(voice))
  handle('voice:chatVoices', () => chatVoiceOptions())
  handle('voice:chatAddVoice', (engine) => addVoice(engine))
  handle('voice:chatVoice', (pick) => chooseVoice(pick ?? null))
  handle('voice:chatElevenModel', (model) => chooseElevenModel(model))
}
