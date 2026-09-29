// Voice chat audio: the microphone (echo-cancelled, 16 kHz Int16 frames) and the reply's playback. The reply plays
// through a local WebRTC loopback (two RTCPeerConnections in this page) into an <audio> element: Chromium's echo
// canceller only uses audio played from WebRTC tracks as its reference, so this is what lets the microphone stay
// open while the reply plays (full duplex) without hearing it. Without WebRTC it plays directly and the voice server's
// echo check does the rest.
import { micStream, sinkContext, sinkElement } from '@/lib/audio-devices'
import processorsUrl from './processors.js?url&no-inline'
import processorsSource from './processors.js?raw'

async function addProcessors(ctx: BaseAudioContext): Promise<void> {
  try {
    await ctx.audioWorklet.addModule(processorsUrl)
  } catch {
    const url = URL.createObjectURL(new Blob([processorsSource], { type: 'text/javascript' }))
    try {
      await ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
  }
}

export interface MicHandle {
  /** Peak of the last 20 ms (0…1). */
  level(): number
  setMuted(muted: boolean): void
  close(): void
}

/** Open the microphone (`deviceId`: '' = the system default); `onFrame` gets 20 ms of 16 kHz PCM16. */
export async function openMic(onFrame: (pcm: ArrayBuffer) => void, deviceId = ''): Promise<MicHandle> {
  const stream = await micStream({ channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, deviceId)
  const ctx = new AudioContext({ latencyHint: 'interactive' })
  await addProcessors(ctx)
  const src = ctx.createMediaStreamSource(stream)
  const node = new AudioWorkletNode(ctx, 'stitch-vc-capture', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1 })
  let peak = 0
  let muted = false
  node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; peak: number }>) => {
    peak = muted ? 0 : e.data.peak
    if (!muted) onFrame(e.data.pcm)
  }
  src.connect(node)
  if (ctx.state === 'suspended') await ctx.resume()
  return {
    level: () => peak,
    setMuted(m) {
      muted = m
      for (const t of stream.getAudioTracks()) t.enabled = !m
    },
    close() {
      node.port.onmessage = null
      src.disconnect()
      node.disconnect()
      for (const t of stream.getTracks()) t.stop()
      void ctx.close()
    }
  }
}

export interface PlayerHandle {
  /** Queue a clause's audio (PCM16 at `sampleRate`). */
  push(seq: number, pcm: Int16Array, sampleRate: number): void
  /** Ease the level down while the user talks over the reply (1 = full). */
  duck(value: number): void
  /** Fade out and drop everything queued. */
  stop(): void
  level(): number
  /** Samples heard so far (at the player's rate) and the rate. */
  played(): { samples: number; rate: number }
  /** Play through another speaker ('' = the system default). */
  setSink(deviceId: string): void
  close(): void
}

export interface PlayerEvents {
  onStart?: () => void
  onIdle?: () => void
  onHeard?: (seq: number) => void
}

async function loopback(stream: MediaStream): Promise<{ audio: HTMLAudioElement; close: () => void } | null> {
  if (typeof RTCPeerConnection === 'undefined') return null
  const a = new RTCPeerConnection()
  const b = new RTCPeerConnection()
  a.onicecandidate = (e) => e.candidate && void b.addIceCandidate(e.candidate).catch(() => {})
  b.onicecandidate = (e) => e.candidate && void a.addIceCandidate(e.candidate).catch(() => {})
  const audio = new Audio()
  audio.autoplay = true
  const got = new Promise<void>((resolve) => {
    b.ontrack = (e) => {
      // Keep the jitter buffer as small as the network (none) allows.
      try {
        ;(e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = 0
      } catch {
        /* older Chromium */
      }
      audio.srcObject = e.streams[0] ?? new MediaStream([e.track])
      resolve()
    }
  })
  for (const t of stream.getAudioTracks()) a.addTrack(t, stream)
  const offer = await a.createOffer()
  // Opus at full band with 10 ms packets: speech quality and the lowest latency it offers.
  offer.sdp = offer.sdp?.replace(/a=fmtp:(\d+) (.*)/, (m, pt: string, rest: string) => (/opus/i.test(offer.sdp ?? '') ? `a=fmtp:${pt} ${rest};maxaveragebitrate=96000;useinbandfec=1;minptime=10` : m))
  await a.setLocalDescription(offer)
  await b.setRemoteDescription(offer)
  const answer = await b.createAnswer()
  await b.setLocalDescription(answer)
  await a.setRemoteDescription(answer)
  await Promise.race([got, new Promise((r) => setTimeout(r, 3000))])
  if (!audio.srcObject) {
    a.close()
    b.close()
    return null
  }
  await audio.play().catch(() => {})
  return {
    audio,
    close() {
      audio.pause()
      audio.srcObject = null
      a.close()
      b.close()
    }
  }
}

/** The reply's player. `sinkId`: an output device (default: the system's). */
export async function openPlayer(ev: PlayerEvents, sinkId?: string): Promise<PlayerHandle> {
  const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 24000 })
  await addProcessors(ctx)
  const node = new AudioWorkletNode(ctx, 'stitch-vc-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] })
  const dest = ctx.createMediaStreamDestination()
  node.connect(dest)
  let peak = 0
  let played = 0
  node.port.onmessage = (e: MessageEvent<{ type: string; peak?: number; played?: number; seq?: number }>) => {
    const m = e.data
    if (m.type === 'level') {
      peak = m.peak ?? 0
      played = m.played ?? played
    } else if (m.type === 'start') ev.onStart?.()
    else if (m.type === 'idle') ev.onIdle?.()
    else if (m.type === 'heard' && m.seq !== undefined) ev.onHeard?.(m.seq)
  }
  let lb = await loopback(dest.stream).catch(() => null)
  if (lb) await sinkElement(lb.audio, sinkId ?? '')
  else {
    node.connect(ctx.destination)
    await sinkContext(ctx, sinkId ?? '')
  }
  if (ctx.state === 'suspended') await ctx.resume()
  const resample = (x: Float32Array, from: number): Float32Array => {
    if (from === ctx.sampleRate) return x
    const ratio = from / ctx.sampleRate
    const n = Math.floor(x.length / ratio)
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const p = i * ratio
      const j = Math.floor(p)
      const f = p - j
      out[i] = x[j] * (1 - f) + (x[Math.min(j + 1, x.length - 1)] ?? 0) * f
    }
    return out
  }
  return {
    push(seq, pcm, rate) {
      const f = new Float32Array(pcm.length)
      for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768
      node.port.postMessage({ type: 'push', seq, samples: resample(f, rate) })
    },
    duck: (value) => node.port.postMessage({ type: 'duck', value }),
    stop: () => node.port.postMessage({ type: 'stop' }),
    level: () => peak,
    played: () => ({ samples: played, rate: ctx.sampleRate }),
    setSink(deviceId) {
      const done = lb ? sinkElement(lb.audio, deviceId) : sinkContext(ctx, deviceId)
      void done.then(() => console.debug('[voice-chat] speaker now', (lb?.audio as { sinkId?: string } | undefined)?.sinkId ?? deviceId ?? 'default'))
    },
    close() {
      node.port.onmessage = null
      node.disconnect()
      lb?.close()
      lb = null
      void ctx.close()
    }
  }
}
