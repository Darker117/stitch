// Which microphone and speaker Stitch uses — voice chat, recordings, voice previews, the music player and every
// other <audio>/<video> the app plays. Per machine (device ids differ between the PC and a phone), so the choice
// lives in localStorage; '' = the system default. Settings → Sound, the Voice studio and voice mode all edit it.
//
//   micStream({ echoCancellation: true })   // getUserMedia on the chosen microphone (falls back to the default)
//   audioOutput() / onAudioOutput(fn)       // the chosen speaker, for code that plays through its own AudioContext
//
// `installAudioOutput()` (once, at startup) routes every media element to the chosen speaker: it sets the sink
// before any play() and on every 'play' event (autoplay), and moves elements that already played when the choice
// changes. A speaker that's gone (unplugged) falls back to the default quietly.
import { create } from 'zustand'

export interface AudioDeviceChoice {
  /** Microphone deviceId ('' = system default). */
  input: string
  /** Speaker deviceId ('' = system default). */
  output: string
}

interface AudioDevicesState extends AudioDeviceChoice {
  inputs: MediaDeviceInfo[]
  outputs: MediaDeviceInfo[]
  /** Device names are only listed once the app may use the microphone. */
  named: boolean
  /** The browser can route audio to a chosen speaker (not on every phone). */
  canPickOutput: boolean
}

const KEY = 'stitch.audio.devices'

function load(): AudioDeviceChoice {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<AudioDeviceChoice>
    return { input: typeof v.input === 'string' ? v.input : '', output: typeof v.output === 'string' ? v.output : '' }
  } catch {
    return { input: '', output: '' }
  }
}

type SinkElement = HTMLMediaElement & { sinkId?: string; setSinkId?: (id: string) => Promise<void> }

const canSink = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype

export const useAudioDevices = create<AudioDevicesState>(() => ({ ...load(), inputs: [], outputs: [], named: false, canPickOutput: canSink }))

function save(): void {
  const { input, output } = useAudioDevices.getState()
  try {
    localStorage.setItem(KEY, JSON.stringify({ input, output }))
  } catch {
    /* storage unavailable */
  }
}

/** Real devices only (Chromium also lists 'default' / 'communications' aliases). */
const real = (d: MediaDeviceInfo): boolean => d.deviceId !== '' && d.deviceId !== 'default' && d.deviceId !== 'communications'

let watching = false

/**
 * List the microphones and speakers (and follow them from then on). Only when something shows or uses the lists —
 * listing devices starts the browser's device services (on the PC a ~110 MB video-capture process that stayed for
 * the whole session), and playback only needs the chosen id, which is saved.
 */
export async function refreshAudioDevices(): Promise<void> {
  const md = navigator.mediaDevices
  if (!md?.enumerateDevices) return
  if (!watching) {
    watching = true
    md.addEventListener?.('devicechange', () => void refreshAudioDevices())
  }
  try {
    const all = await md.enumerateDevices()
    const inputs = all.filter((d) => d.kind === 'audioinput' && real(d))
    const outputs = all.filter((d) => d.kind === 'audiooutput' && real(d))
    useAudioDevices.setState({ inputs, outputs, named: all.some((d) => d.kind === 'audioinput' && !!d.label) })
  } catch {
    /* no media devices here */
  }
}

/** Ask for the microphone once so device names can be listed. */
export async function revealAudioDevices(): Promise<void> {
  const s = await navigator.mediaDevices.getUserMedia({ audio: true })
  for (const t of s.getTracks()) t.stop()
  await refreshAudioDevices()
}

export function audioInput(): string {
  return useAudioDevices.getState().input
}

export function audioOutput(): string {
  return useAudioDevices.getState().output
}

export function setAudioInput(id: string): void {
  useAudioDevices.setState({ input: id })
  save()
}

export function setAudioOutput(id: string): void {
  useAudioDevices.setState({ output: id })
  save()
}

/** Called with the new speaker id whenever the choice changes. */
export function onAudioOutput(fn: (id: string) => void): () => void {
  return useAudioDevices.subscribe((s, prev) => {
    if (s.output !== prev.output) fn(s.output)
  })
}

/** Called with the new microphone id whenever the choice changes. */
export function onAudioInput(fn: (id: string) => void): () => void {
  return useAudioDevices.subscribe((s, prev) => {
    if (s.input !== prev.input) fn(s.input)
  })
}

/** getUserMedia on the chosen microphone (or `deviceId` when given); a microphone that's gone falls back to the default. */
export async function micStream(constraints: MediaTrackConstraints = {}, deviceId: string = audioInput()): Promise<MediaStream> {
  const md = navigator.mediaDevices
  if (!md?.getUserMedia) throw new Error('This device has no microphone access')
  if (deviceId) {
    try {
      return await md.getUserMedia({ audio: { ...constraints, deviceId: { exact: deviceId } } })
    } catch (err) {
      const name = (err as { name?: string }).name
      if (name !== 'OverconstrainedError' && name !== 'NotFoundError' && name !== 'NotReadableError') throw err
    }
  }
  return md.getUserMedia({ audio: constraints })
}

/** Route one element to a speaker ('' = default). Unknown / unplugged devices fall back to the default. */
export async function sinkElement(el: HTMLMediaElement, id: string = audioOutput()): Promise<void> {
  const e = el as SinkElement
  if (!e.setSinkId || (e.sinkId ?? '') === id) return
  try {
    await e.setSinkId(id)
  } catch {
    if (id) await e.setSinkId('').catch(() => {})
  }
}

type SinkContext = AudioContext & { sinkId?: string | object; setSinkId?: (id: string) => Promise<void> }

/** Route an AudioContext to a speaker ('' = default). */
export async function sinkContext(ctx: AudioContext, id: string = audioOutput()): Promise<void> {
  const c = ctx as SinkContext
  if (!c.setSinkId || (typeof c.sinkId === 'string' ? c.sinkId : '') === id) return
  try {
    await c.setSinkId(id)
  } catch {
    if (id) await c.setSinkId('').catch(() => {})
  }
}

let installed = false

/** Route every media element the app plays to the chosen speaker. Idempotent. */
export function installAudioOutput(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  if (!canSink) return
  // Elements that have played, so a new choice can move them (weakly held: players come and go).
  const played = new Set<WeakRef<HTMLMediaElement>>()
  const track = (el: HTMLMediaElement): void => {
    for (const r of played) if (r.deref() === el) return
    played.add(new WeakRef(el))
  }
  const proto = HTMLMediaElement.prototype
  const play = proto.play
  proto.play = function (this: HTMLMediaElement): Promise<void> {
    track(this)
    const id = audioOutput()
    const e = this as SinkElement
    if (!e.setSinkId || (e.sinkId ?? '') === id) return play.call(this)
    // Switch first so the first sound already comes out of the right speaker.
    return sinkElement(this, id).then(() => play.call(this))
  }
  // Autoplaying elements start without calling play().
  document.addEventListener(
    'play',
    (ev) => {
      const el = ev.target
      if (el instanceof HTMLMediaElement) {
        track(el)
        void sinkElement(el)
      }
    },
    true
  )
  onAudioOutput((id) => {
    for (const r of [...played]) {
      const el = r.deref()
      if (!el) played.delete(r)
      else void sinkElement(el, id)
    }
    for (const el of document.querySelectorAll('audio, video')) void sinkElement(el as HTMLMediaElement, id)
  })
}

/** A short two-note chime on the chosen speaker. */
export async function testSpeaker(id: string = audioOutput()): Promise<void> {
  const rate = 24000
  const len = Math.round(rate * 0.7)
  const pcm = new Int16Array(len)
  for (let i = 0; i < len; i++) {
    const t = i / rate
    const f = t < 0.28 ? 660 : 880
    const local = t < 0.28 ? t : t - 0.28
    const env = Math.min(1, local * 60) * Math.exp(-local * 7)
    pcm[i] = Math.round(Math.sin(2 * Math.PI * f * t) * env * 0.35 * 32767)
  }
  const header = new ArrayBuffer(44)
  const v = new DataView(header)
  const str = (o: number, s: string): void => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF')
  v.setUint32(4, 36 + pcm.byteLength, true)
  str(8, 'WAVEfmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, pcm.byteLength, true)
  const url = URL.createObjectURL(new Blob([header, pcm.buffer], { type: 'audio/wav' }))
  const el = new Audio()
  el.src = url
  try {
    await sinkElement(el, id)
    await el.play()
    await new Promise<void>((r) => el.addEventListener('ended', () => r(), { once: true }))
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Label for a device id in a list ('' = default). */
export function deviceLabel(list: MediaDeviceInfo[], id: string, fallback: string): string {
  if (!id) return fallback
  return list.find((d) => d.deviceId === id)?.label || 'A device that isn’t connected'
}
