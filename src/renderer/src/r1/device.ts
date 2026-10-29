// The r1 itself, as rabbitOS hands it to a creation (rabbit-hmi-oss/creations-sdk): the side button and the scroll
// wheel as window events, storage, the motion sensor, its own speech-to-text (`CreationVoiceHandler`), closing the
// creation. Every piece has a stand-in so the page also runs in a browser (keys: Space held = the side button held,
// Escape = a click, ↑ / ↓ = the wheel; the microphone through MediaRecorder when the page is on https).

type Bridge = { postMessage: (msg: string) => void }
interface CreationStorage {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}
interface R1Window {
  CreationVoiceHandler?: Bridge
  PluginMessageHandler?: Bridge
  closeWebView?: Bridge
  creationStorage?: { plain: CreationStorage; secure: CreationStorage }
  onPluginMessage?: (data: { type?: string; transcript?: string; message?: string; data?: string }) => void
}
const w = window as unknown as Window & R1Window

/** Running on an r1 (rabbitOS injected its bridge), not in a browser. */
export const onR1 = typeof w.PluginMessageHandler !== 'undefined' || typeof w.CreationVoiceHandler !== 'undefined'

// ─── Buttons ─────────────────────────────────────────────────────────────────

export type R1Button = 'click' | 'holdStart' | 'holdEnd' | 'up' | 'down' | 'shake'
const listeners = new Set<(b: R1Button) => void>()
const fire = (b: R1Button): void => {
  for (const fn of listeners) fn(b)
}

/** The side button (a click, held), the wheel and a shake — one place for the screens to follow them. */
export function onButton(fn: (b: R1Button) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let clickTimer: ReturnType<typeof setTimeout> | null = null
let holding = false

export function installDevice(): void {
  // A double click arrives as two clicks ~50 ms apart: one click it is.
  window.addEventListener('sideClick', () => {
    if (clickTimer) return
    clickTimer = setTimeout(() => (clickTimer = null), 120)
    fire('click')
  })
  window.addEventListener('longPressStart', () => {
    if (holding) return
    holding = true
    fire('holdStart')
  })
  window.addEventListener('longPressEnd', () => {
    if (!holding) return
    holding = false
    fire('holdEnd')
  })
  window.addEventListener('scrollUp', () => fire('up'))
  window.addEventListener('scrollDown', () => fire('down'))
  // In a browser: the keys stand in for the hardware (never while typing).
  const typing = (e: KeyboardEvent): boolean => e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement
  document.addEventListener('keydown', (e) => {
    if (typing(e)) return
    if (e.key === 'Escape') window.dispatchEvent(new Event('sideClick'))
    else if (e.key === 'ArrowUp') window.dispatchEvent(new Event('scrollUp'))
    else if (e.key === 'ArrowDown') window.dispatchEvent(new Event('scrollDown'))
    else if (e.key === ' ' && !e.repeat) window.dispatchEvent(new Event('longPressStart'))
    else return
    e.preventDefault()
  })
  document.addEventListener('keyup', (e) => {
    if (!typing(e) && e.key === ' ') window.dispatchEvent(new Event('longPressEnd'))
  })
  installShake()
}

/** A firm shake (the jolt between readings, m/s²): rabbitOS's own sensor bridge isn't on every firmware. */
function installShake(): void {
  let px: number | null = null
  let py = 0
  let pz = 0
  let ready = true
  window.addEventListener('devicemotion', (e) => {
    const a = e.accelerationIncludingGravity
    if (!a) return
    const x = a.x ?? 0
    const y = a.y ?? 0
    const z = a.z ?? 0
    if (px !== null && ready && Math.hypot(x - px, y - py, z - pz) > 9) {
      ready = false
      fire('shake')
      setTimeout(() => (ready = true), 1500)
    }
    px = x
    py = y
    pz = z
  })
}

/** Back to rabbitOS. */
export function closeCreation(): void {
  w.closeWebView?.postMessage('')
}

// ─── Storage ─────────────────────────────────────────────────────────────────

const b64 = (s: string): string => btoa(unescape(encodeURIComponent(s)))
const unb64 = (s: string): string => decodeURIComponent(escape(atob(s)))

/** The pairing token lives in rabbitOS's secure (hardware-encrypted) storage; localStorage in a browser. */
export async function readSecret(key: string): Promise<string | null> {
  try {
    const v = await w.creationStorage?.secure.getItem(key)
    if (v) return unb64(v)
  } catch {
    /* not on this firmware */
  }
  try {
    return localStorage.getItem(`stitch.r1.${key}`)
  } catch {
    return null
  }
}

export async function writeSecret(key: string, value: string | null): Promise<void> {
  try {
    if (w.creationStorage) {
      if (value === null) await w.creationStorage.secure.removeItem(key)
      else await w.creationStorage.secure.setItem(key, b64(value))
      return
    }
  } catch {
    /* fall through */
  }
  try {
    if (value === null) localStorage.removeItem(`stitch.r1.${key}`)
    else localStorage.setItem(`stitch.r1.${key}`, value)
  } catch {
    /* not kept */
  }
}

export function readPref<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`stitch.r1.${key}`)
    return v === null ? fallback : (JSON.parse(v) as T)
  } catch {
    return fallback
  }
}

export function writePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(`stitch.r1.${key}`, JSON.stringify(value))
  } catch {
    /* not kept */
  }
}

// ─── Listening ───────────────────────────────────────────────────────────────

/**
 * How it hears: the PC's own speech-to-text when the page may record (https — `navigator.mediaDevices` is missing on
 * plain http), else rabbitOS's speech-to-text (the words go through rabbit's servers), else not at all (type instead).
 */
export type Ears = 'stitch' | 'rabbit' | 'none'

export function earsHere(): Ears {
  if (typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder !== 'undefined') return 'stitch'
  if (typeof w.CreationVoiceHandler !== 'undefined') return 'rabbit'
  return 'none'
}

export interface Recording {
  /** Stop: the words (rabbitOS) or the audio (to transcribe on the PC). */
  stop(): Promise<{ text?: string; audio?: { bytes: Uint8Array; mime: string } }>
  cancel(): void
}

/** 16 kHz mono PCM16 as a WAV file (what on-device hearing and the PC's speech-to-text both read). */
export function wavFile(pcm: Int16Array, rate = 16000): Uint8Array {
  const out = new Uint8Array(44 + pcm.length * 2)
  const v = new DataView(out.buffer)
  const tag = (at: number, s: string): void => {
    for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i)
  }
  tag(0, 'RIFF')
  v.setUint32(4, 36 + pcm.length * 2, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  tag(36, 'data')
  v.setUint32(40, pcm.length * 2, true)
  new Int16Array(out.buffer, 44, pcm.length).set(pcm)
  return out
}

/** The microphone as 16 kHz PCM (averaged down from the context's rate) until stopped. */
async function listenWav(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } })
  const ctx = new AudioContext()
  const src = ctx.createMediaStreamSource(stream)
  const proc = ctx.createScriptProcessor(4096, 1, 1)
  const ratio = ctx.sampleRate / 16000
  const parts: Int16Array[] = []
  let carry = 0
  proc.onaudioprocess = (e) => {
    const x = e.inputBuffer.getChannelData(0)
    const n = Math.floor((x.length - carry) / ratio)
    const out = new Int16Array(Math.max(0, n))
    for (let i = 0; i < n; i++) {
      const at = carry + i * ratio
      const a = Math.floor(at)
      const b = Math.min(x.length - 1, Math.floor(at + ratio))
      let sum = 0
      for (let k = a; k <= b; k++) sum += x[k]
      out[i] = Math.max(-1, Math.min(1, sum / (b - a + 1))) * 0x7fff
    }
    carry = carry + n * ratio - x.length
    if (carry < 0) carry = 0
    parts.push(out)
  }
  src.connect(proc)
  proc.connect(ctx.destination)
  const release = (): void => {
    proc.disconnect()
    src.disconnect()
    stream.getTracks().forEach((t) => t.stop())
    void ctx.close()
  }
  return {
    async stop() {
      release()
      const total = parts.reduce((s, p) => s + p.length, 0)
      if (total < 16000 * 0.3) return {}
      const pcm = new Int16Array(total)
      let at = 0
      for (const p of parts) {
        pcm.set(p, at)
        at += p.length
      }
      return { audio: { bytes: wavFile(pcm), mime: 'audio/wav' } }
    },
    cancel: release
  }
}

/** Start listening (the side button went down). `wav`: plain PCM (for hearing on the device itself). */
export async function listen(ears: Ears, wav = false): Promise<Recording> {
  if (ears === 'stitch' && wav) return listenWav()
  if (ears === 'rabbit') {
    const h = w.CreationVoiceHandler!
    let done: ((text: string) => void) | null = null
    const heard = new Promise<string>((resolve) => (done = resolve))
    const prev = w.onPluginMessage
    w.onPluginMessage = (data) => {
      if (data?.type === 'sttEnded') done?.((data.transcript ?? '').trim())
      else prev?.(data)
    }
    h.postMessage('start')
    const restore = (): void => {
      w.onPluginMessage = prev
    }
    return {
      async stop() {
        h.postMessage('stop')
        const text = await Promise.race([heard, new Promise<string>((r) => setTimeout(() => r(''), 8000))])
        restore()
        return { text }
      },
      cancel() {
        h.postMessage('stop')
        restore()
      }
    }
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } })
  const mime = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4'].find((m) => MediaRecorder.isTypeSupported?.(m)) ?? ''
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
  const chunks: Blob[] = []
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data)
  }
  rec.start(250)
  const release = (): void => stream.getTracks().forEach((t) => t.stop())
  return {
    stop: () =>
      new Promise((resolve) => {
        rec.onstop = async () => {
          release()
          const blob = new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' })
          resolve(blob.size > 1200 ? { audio: { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type } } : {})
        }
        rec.stop()
      }),
    cancel() {
      try {
        rec.stop()
      } catch {
        /* stopped */
      }
      release()
    }
  }
}
