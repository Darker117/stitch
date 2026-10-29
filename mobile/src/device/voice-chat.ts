// Voice chat on the phone itself — no PC (offline, standalone) or "Only this phone". The shared voice mode
// (`@/lib/voice-chat`: natural turns, patience, holding a reply, cutting in, reactions, captions) talks to the voice
// server's protocol (resources/voice-server/realtime.py); this answers that protocol right here, over a socket that
// never leaves the app:
//   ears  — a voice detector on the microphone (energy against a learned noise floor, 20 ms frames), the turn's end
//           from the pause (patience's pauseMs / maxPauseMs / hardPauseMs, an unfinished "and…" waits longer), the
//           words from the phone model that hears (LFM3-Omni: "Perform ASR"), on the side lane so the chat's cache
//           stays; live captions while it's otherwise idle;
//   cut-ins — 0.7 s of voice while the reply is heard interrupts it (a shorter "mm-hm" doesn't), and every reply
//           being spoken stops at once;
//   mouth — the picked phone voice: LFM3-Omni's own (streamed as it's made, or a clause at a time when the phone
//           makes speech slower than it's heard) or a phone TTS model, clause by clause.
// Micro-turns need the PC's streaming recognizer: the phone takes natural turns (`useOffline.phoneVoice`).
import { isBackchannel } from '@shared/duplex'
import { trailsOff, VOICE_PATIENCE, type VoiceChatSession, type VoiceChatVoiceOption } from '@shared/voice-chat'
import type { CharacterVoice, VoiceChatPick } from '@shared/types'
import { isOffline, useOffline } from '@/lib/offline'
import { useSettings } from '@/stores/settings'
import { override, PASS } from '@mobile/bridge/router'
import { readBytes } from '@mobile/offline/fsio'
import type { CatalogModel } from './catalog'
import { StitchDevice } from './plugin'
import { inUse } from './idle-unload'
import { deviceOnly, modelById, readyModels, resolveBackend, useDevice } from './store'
import { dropPhoneFile, phoneWav } from './media-files'
import { speakWithModel, speakingModels, stopSpeaking } from './voice'

const URL = 'stitch-phone-voice://call'
const RATE = 16000
const FRAME = 320 // 20 ms
type Tuning = (typeof VOICE_PATIENCE)['normal']

/** The phone model that hears (its projector takes sound). */
function hearingModel(): CatalogModel | undefined {
  const ready = readyModels('text').filter((m) => m.config?.hears === true)
  const want = useDevice.getState().prefs.textModel
  return ready.find((m) => m.id === want) ?? ready[0]
}

/** Does voice chat run on the phone now? */
export function phoneVoiceNow(): boolean {
  return isOffline() || deviceOnly() || !!useOffline.getState().standalone
}

// ─── Voices ──────────────────────────────────────────────────────────────────

interface PhoneTts {
  engine: 'phone'
  model: string
  voice?: string
}

/** Every voice the phone can speak a call with: the hearing model's own first, then the phone's TTS voices. */
function phoneVoiceOptions(): VoiceChatVoiceOption[] {
  const out: VoiceChatVoiceOption[] = []
  const pick = (model: string, voice: string, name: string): VoiceChatPick => ({ key: `phone:${model}/${voice}`, engine: 'phone', name, voice: { connectorId: 'phone-voice', voiceId: `${model}/${voice}`, name } as CharacterVoice })
  for (const m of speakingModels()) {
    for (const v of (m.config?.voices as string[] | undefined) ?? ['female']) {
      const name = `${m.name} · ${v === 'male' ? 'Male' : 'Female'}`
      out.push({ key: `phone:${m.id}/${v}`, name, detail: 'Its own voice', group: 'phone', pick: pick(m.id, v, name) })
    }
  }
  for (const m of readyModels('voice')) {
    for (const v of m.voices ?? []) {
      const name = `${v.name}`
      out.push({ key: `phone:${m.id}/${v.id}`, name, detail: m.name, group: 'phone', pick: pick(m.id, v.id, name) })
    }
  }
  return out
}

function ttsFor(key: string | undefined): { tts: PhoneTts; name: string } | null {
  const options = phoneVoiceOptions()
  const o = options.find((x) => x.key === key) ?? options[0]
  if (!o) return null
  const [model, voice] = o.key.slice('phone:'.length).split('/')
  return { tts: { engine: 'phone', model, voice }, name: o.name }
}

const PICK_KEY = 'stitch.phone.voiceChat'
const chosenKey = (): string | undefined => {
  try {
    return localStorage.getItem(PICK_KEY) ?? undefined
  } catch {
    return undefined
  }
}

function session(key?: string): VoiceChatSession {
  if (!hearingModel()) throw new Error('Voice chat on this phone needs a model that hears — get LFM3-Omni in More → This phone.')
  const t = ttsFor(key ?? chosenKey())
  if (!t) throw new Error('Voice chat on this phone needs a voice — LFM3-Omni speaks with its own, or get a phone voice in More → This phone.')
  return { url: URL, tts: t.tts as unknown as Record<string, unknown>, voice: { engine: 'phone', name: t.name } }
}

// ─── The socket ──────────────────────────────────────────────────────────────

/** A WebSocket the shared voice mode talks to, answered by a [Call] on the phone. */
class LocalSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = 0
  binaryType: BinaryType = 'arraybuffer'
  onopen: ((e: Event) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onclose: ((e: CloseEvent) => void) | null = null
  onerror: ((e: Event) => void) | null = null
  private call: Call

  constructor() {
    this.call = new Call((data) => {
      if (this.readyState === 1) this.onmessage?.({ data } as MessageEvent)
    })
    setTimeout(() => {
      this.readyState = 1
      this.onopen?.(new Event('open'))
    }, 0)
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 1) return
    if (typeof data === 'string') this.call.message(JSON.parse(data) as Record<string, unknown>)
    else this.call.audio(data instanceof ArrayBuffer ? new Int16Array(data) : new Int16Array(data.buffer, data.byteOffset, data.byteLength >> 1))
  }

  close(): void {
    if (this.readyState >= 2) return
    this.readyState = 3
    this.call.close()
    this.onclose?.({ code: 1000 } as CloseEvent)
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

function installSocket(): void {
  const Real = window.WebSocket
  const Patched = function (this: unknown, url: string | URL, protocols?: string | string[]) {
    if (String(url).startsWith(URL)) return new LocalSocket()
    return new Real(url, protocols)
  } as unknown as typeof WebSocket
  Object.assign(Patched, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })
  ;(Patched as unknown as { prototype: unknown }).prototype = Real.prototype
  window.WebSocket = Patched
}

// ─── A call ──────────────────────────────────────────────────────────────────

interface Clause {
  id: string
  seq: number
  text: string
}

const enc = new TextEncoder()

class Call {
  private tuning: Tuning = VOICE_PATIENCE.normal
  private tts: PhoneTts | null = null
  private closed = false
  // Listening.
  private noise = 0.004 // the room's level (RMS 0…1), learned while nobody speaks
  private voiced = 0 // consecutive voiced frames
  private quiet = 0 // consecutive quiet frames
  private speaking = false
  private speechMs = 0 // voice in this stretch (for cut-ins)
  private pre: Int16Array[] = [] // the last 300 ms before speech starts
  private turn: Int16Array[] = [] // this turn's audio
  private lastVoiceAt = 0
  private heardSoFar = '' // what the turn said before a pause it carried on past
  private lastTurnAt = 0
  private lastTurnText = ''
  private hearing: Promise<void> | null = null
  private partialAt = 0
  private playing = false
  private interrupted = false
  // Speaking.
  private queue: Clause[] = []
  private canceled = new Set<string>()
  private current: Clause | null = null
  private slowVoice = false // the phone makes speech slower than it's heard: whole clauses
  private endTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private emit: (data: string | ArrayBuffer) => void) {}

  private send(ev: Record<string, unknown>): void {
    if (!this.closed) this.emit(JSON.stringify(ev))
  }

  message(m: Record<string, unknown>): void {
    switch (m.type) {
      case 'start':
        this.tts = (m.tts as PhoneTts) ?? null
        if (m.turn) this.tuning = { ...this.tuning, ...(m.turn as Tuning) }
        this.send({ type: 'ready' })
        break
      case 'turn':
        if (m.turn) this.tuning = { ...this.tuning, ...(m.turn as Tuning) }
        break
      case 'voice':
        this.tts = (m.tts as PhoneTts) ?? this.tts
        break
      case 'playback':
        this.playing = !!m.playing
        if (!this.playing) this.interrupted = false
        break
      case 'say':
        this.queue.push({ id: String(m.id), seq: Number(m.seq) || 0, text: String(m.text ?? '') })
        void this.speakNext()
        break
      case 'cancel':
        this.cancel(String(m.id))
        break
    }
  }

  close(): void {
    this.closed = true
    this.queue = []
    if (this.current) stopSpeaking()
    if (this.endTimer) clearTimeout(this.endTimer)
  }

  private cancel(id: string): void {
    this.canceled.add(id)
    this.queue = this.queue.filter((c) => c.id !== id)
    if (this.current?.id === id) stopSpeaking()
  }

  /** The user talks over the reply: every reply given so far stops now (the client's cancel comes after). */
  private stopAll(): void {
    for (const c of this.queue) this.canceled.add(c.id)
    if (this.current) this.canceled.add(this.current.id)
    this.queue = []
    if (this.current) stopSpeaking()
  }

  // ─── Ears ──────────────────────────────────────────────────────────────────

  audio(pcm: Int16Array): void {
    if (this.closed) return
    for (let i = 0; i + FRAME <= pcm.length; i += FRAME) this.frame(pcm.subarray(i, i + FRAME))
  }

  private frame(f: Int16Array): void {
    let sum = 0
    for (let i = 0; i < f.length; i++) sum += f[i] * f[i]
    const rms = Math.sqrt(sum / f.length) / 32768
    // A frame is voice when it stands well above the room (and above a floor that ignores hiss); while the reply is
    // heard, twice that, so what the echo canceller leaves of it never counts as them.
    const voice = rms > Math.max(0.012, this.noise * 3.2) * (this.playing ? 2 : 1)
    if (!this.speaking) this.noise = this.noise * 0.995 + Math.min(rms, 0.05) * 0.005
    const now = performance.now()
    const copy = new Int16Array(f)
    if (voice) {
      this.voiced++
      this.quiet = 0
      this.lastVoiceAt = now
    } else {
      this.quiet++
      this.voiced = 0
    }
    if (!this.speaking) {
      this.pre.push(copy)
      if (this.pre.length > 15) this.pre.shift()
      // Three voiced frames in a row (60 ms) start speech.
      if (this.voiced >= 3) {
        this.speaking = true
        this.speechMs = 60
        const continues = this.lastTurnAt > 0 && now - this.lastTurnAt < this.tuning.mergeMs
        if (this.turn.length === 0) this.turn = [...this.pre]
        this.pre = []
        if (this.endTimer) {
          clearTimeout(this.endTimer)
          this.endTimer = null
        }
        this.send({ type: 'vad', speaking: true, ...(continues ? { continues: true } : {}) })
      }
      return
    }
    this.turn.push(copy)
    if (voice) this.speechMs += 20
    // Cutting in: 0.7 s of voice while the reply is heard (a short "mm-hm" doesn't).
    if (this.playing && !this.interrupted && this.speechMs >= 700) {
      this.interrupted = true
      this.stopAll()
      this.send({ type: 'interrupt', text: this.heardSoFar })
    }
    // Live caption now and then for a long turn, when the model is free (never as a pause begins: the turn's own
    // hearing would wait behind it).
    if (voice && !this.current && !this.hearing && now - this.partialAt > 2500 && this.turnMs() > 3000) {
      this.partialAt = now
      void this.partial()
    }
    const pauseMs = this.quiet * 20
    if (pauseMs >= this.tuning.pauseMs) {
      this.speaking = false
      this.voiced = 0
      this.send({ type: 'vad', speaking: false })
      void this.endOfTurn(now - pauseMs)
    }
  }

  private turnMs(): number {
    return this.turn.reduce((n, f) => n + f.length, 0) / (RATE / 1000)
  }

  private audioOfTurn(): Int16Array {
    const n = this.turn.reduce((s, f) => s + f.length, 0)
    const out = new Int16Array(n)
    let at = 0
    for (const f of this.turn) {
      out.set(f, at)
      at += f.length
    }
    return out
  }

  /** The words of this turn so far. */
  private hear(pcm: Int16Array): Promise<string> {
    return hearOnPhone(pcm)
  }

  private async partial(): Promise<void> {
    const text = await this.hear(this.audioOfTurn()).catch(() => '')
    if (text && this.speaking) this.send({ type: 'partial', text })
  }

  /** A pause: the turn ends unless the words trail off (or they pick up again meanwhile). */
  private async endOfTurn(lastVoice: number): Promise<void> {
    if (this.hearing) await this.hearing
    if (this.speaking || this.closed) return
    const pcm = this.audioOfTurn()
    const run = (async () => {
      const text = await this.hear(pcm).catch(() => '')
      if (this.closed) return
      // Picked up again while it was heard: the turn goes on (this part is kept).
      if (this.speaking) {
        this.heardSoFar = text
        return
      }
      const pause = performance.now() - lastVoice
      // "…and", "um": wait for more, up to the longest pause an unfinished thought may take.
      if (text && trailsOff(text) && pause < this.tuning.maxPauseMs) {
        this.heardSoFar = text
        this.endTimer = setTimeout(() => {
          this.endTimer = null
          if (!this.speaking) this.finish(this.heardSoFar, performance.now() - lastVoice)
        }, Math.max(0, this.tuning.maxPauseMs - pause))
        return
      }
      this.finish(text, pause)
    })()
    this.hearing = run
    await run.finally(() => {
      if (this.hearing === run) this.hearing = null
    })
  }

  private finish(text: string, pauseMs: number): void {
    const wasCutIn = this.interrupted
    this.turn = []
    this.speechMs = 0
    this.heardSoFar = ''
    // Noise, or only a listening noise: no turn.
    if (!text || (isBackchannel(text) && !wasCutIn)) {
      if (text) this.send({ type: 'vad', speaking: false, backchannel: true })
      return
    }
    const now = performance.now()
    const continues = this.lastTurnAt > 0 && now - pauseMs - this.lastTurnAt < this.tuning.mergeMs
    const full = continues ? `${this.lastTurnText} ${text}` : text
    this.lastTurnAt = now
    this.lastTurnText = full
    this.send({ type: 'turn', text: full, ...(continues ? { continues: true } : {}), timing: { pause: Math.round(pauseMs) } })
  }

  // ─── Mouth ─────────────────────────────────────────────────────────────────

  private async speakNext(): Promise<void> {
    if (this.current || this.closed) return
    const c = this.queue.shift()
    if (!c) return
    if (this.canceled.has(c.id)) return this.speakNext()
    this.current = c
    let samples = 0
    let started = false
    let rate = 24000
    const start = (r: number): void => {
      if (started) return
      started = true
      rate = r
      this.send({ type: 'audio_start', id: c.id, seq: c.seq, sampleRate: r })
    }
    const out = (pcm: Int16Array): void => {
      if (this.canceled.has(c.id) || this.closed) return
      // [u8 2][u32 LE seq][u8 n][id][PCM16 LE], 100 ms slices.
      const idBytes = enc.encode(c.id)
      const step = Math.round(rate / 10)
      for (let i = 0; i < pcm.length; i += step) {
        const slice = pcm.subarray(i, i + step)
        const buf = new ArrayBuffer(6 + idBytes.length + slice.length * 2)
        const v = new DataView(buf)
        v.setUint8(0, 2)
        v.setUint32(1, c.seq, true)
        v.setUint8(5, idBytes.length)
        new Uint8Array(buf, 6, idBytes.length).set(idBytes)
        new Int16Array(buf, 6 + idBytes.length, slice.length).set(slice)
        this.emit(buf)
      }
      samples += pcm.length
    }
    try {
      const text = c.text.replace(/\[[^\]]{1,40}\]/g, ' ').replace(/\s+/g, ' ').trim()
      const t = this.tts
      const m = t ? modelById(t.model) : undefined
      const st = m ? useDevice.getState().status[m.id] : undefined
      if (text && m && st?.ready) {
        if (m.task === 'text') {
          // The model's own voice, streamed unless the phone makes it slower than it's heard.
          const t0 = performance.now()
          const held: Int16Array[] = []
          const res = await speakWithModel(m, st.dir, text, t?.voice, (pcm, r) => {
            start(r)
            if (this.slowVoice) held.push(pcm)
            else out(pcm)
          })
          for (const pcm of held) out(pcm)
          const took = (performance.now() - t0) / 1000
          if (res.duration > 0.5) this.slowVoice = took > res.duration * 0.9
        } else {
          const res = await inUse('voice', () => StitchDevice.speak({ modelId: m.id, backend: resolveBackend('voice', m), dir: st.dir, format: m.format, text, voice: t?.voice, config: m.config }))
          const bytes = await readBytes(res.path)
          void StitchDevice.deleteFile({ path: res.path }).catch(() => {})
          start(res.sampleRate)
          out(new Int16Array(bytes.buffer.slice(bytes.byteOffset + 44, bytes.byteOffset + bytes.byteLength - ((bytes.byteLength - 44) % 2))))
        }
      }
    } catch {
      /* this clause says nothing; the next one goes on */
    } finally {
      if (!this.canceled.has(c.id) && !this.closed) {
        start(rate)
        this.send({ type: 'audio_end', id: c.id, seq: c.seq, samples })
      }
      this.current = null
      void this.speakNext()
    }
  }
}

/** What 16 kHz PCM says, heard by the phone's own model that hears (LFM3-Omni; '' without one). Also the R1 mode's ears. */
export async function hearOnPhone(pcm: Int16Array): Promise<string> {
  const m = hearingModel()
  const st = m ? useDevice.getState().status[m.id] : undefined
  if (!m || !st?.ready) return ''
  const path = await phoneWav(pcm, RATE, `turn-${Date.now()}`)
  try {
    const lang = (useSettings.getState().settings?.voiceChat as { language?: string } | undefined)?.language ?? 'English'
    const r = await inUse('text', () =>
      StitchDevice.textGenerate({
        requestId: `hear-${Math.random().toString(36).slice(2)}`,
        modelId: m.id,
        backend: resolveBackend('text', m),
        dir: st.dir,
        file: m.entry ?? m.files[0]?.path ?? '',
        format: 'gguf',
        system: `Perform ASR in ${lang}.`,
        messages: [{ role: 'user', content: '', media: [path] }],
        maxTokens: 220,
        temperature: 0,
        config: { ...m.config, lane: 'side', enableThinking: false }
      })
    )
    return r.text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/\s+/g, ' ').trim()
  } finally {
    void dropPhoneFile(path)
  }
}

/** `text` spoken by the phone (the voice a call would use: the hearing model's own, else a phone voice) as a WAV file's bytes. */
export async function speakOnPhone(text: string): Promise<Uint8Array | null> {
  const t = ttsFor(chosenKey())
  const m = t ? modelById(t.tts.model) : undefined
  const st = m ? useDevice.getState().status[m.id] : undefined
  if (!t || !m || !st?.ready || !text.trim()) return null
  const res = m.task === 'text' ? await speakWithModel(m, st.dir, text, t.tts.voice) : await inUse('voice', () => StitchDevice.speak({ modelId: m.id, backend: resolveBackend('voice', m), dir: st.dir, format: m.format, text, voice: t.tts.voice, config: m.config }))
  try {
    return await readBytes(res.path)
  } finally {
    void StitchDevice.deleteFile({ path: res.path }).catch(() => {})
  }
}

/** The phone has a model that hears (voice input works with no PC). */
export const phoneHears = (): boolean => !!hearingModel()

// ─── Wiring ──────────────────────────────────────────────────────────────────

export function installPhoneVoiceChat(): void {
  installSocket()
  override('voice:chatStart', () => (phoneVoiceNow() ? session() : PASS))
  override('voice:chatStatus', () =>
    phoneVoiceNow() ? { engine: !!hearingModel(), packages: true, models: !!hearingModel(), ready: !!hearingModel() && phoneVoiceOptions().length > 0, phone: true, downloadBytes: 0 } : PASS
  )
  override('voice:chatVoices', () => (phoneVoiceNow() ? { options: phoneVoiceOptions(), current: chosenKey() ?? phoneVoiceOptions()[0]?.key } : PASS))
  override('voice:chatVoice', ([pick]) => {
    if (!phoneVoiceNow()) return PASS
    const key = (pick as VoiceChatPick | null)?.key
    try {
      if (key) localStorage.setItem(PICK_KEY, key)
    } catch {
      /* not kept */
    }
    const s = session(key)
    return { tts: s.tts, voice: s.voice }
  })
  // The shared voice mode takes natural turns while the call runs here.
  const publish = (): void => {
    const on = phoneVoiceNow()
    if (useOffline.getState().phoneVoice !== on) useOffline.setState({ phoneVoice: on })
  }
  publish()
  useOffline.subscribe(publish)
  useDevice.subscribe(publish)
}
