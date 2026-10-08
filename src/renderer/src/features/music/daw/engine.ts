// The live Web Audio engine. Per track: clips → clip gain/fades → track input → effect chain → volume → pan
// → mute/solo → meter → master input → master effects → master volume → meter → output (device via setSinkId).
// It follows the store (useDaw): graph changes are reconciled by reference (the store shares unchanged
// objects), playback is scheduled in passes (a loop = one pass per turn) with a lookahead timer for MIDI
// notes and metronome clicks, automation is written onto AudioParams per pass. Effects and instruments are
// built only through the registries in fx/registry.ts. Also: decoded-buffer + peaks caches and recording.
import { nanoid } from 'nanoid'
import type { DawEffect, DawInstrument, DawProject, DawTrack } from '@shared/music'
import type { Asset, ID } from '@shared/types'
import { db } from '@/stores/db'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { toast } from '@/stores/toast'
import type { DawEngineApi, FxInstance, FxTarget, InstrumentInstance } from './contract'
import { fxRegistry, instruments } from './fx/registry'
import { useDaw } from './store'
import { setStudioSettings, useStudioSettings } from './settings'
import { audioInput, audioOutput, micStream, onAudioOutput } from '@/lib/audio-devices'
import { pauseOtherAudio } from '@/components/audio'
import { barSec, beatSec, chooseTake, clipEnd, overlaps, projectEnd } from './model'
import { click, clipSource, disposeChain, isSilenced, laneFor, makeChain, midiEvents, peakOf, scheduleAudioClip, scheduleLane, wireFx, type Chain, type NoteEvent, type Pass, type Scheduled } from './graph'

// ─── Context ─────────────────────────────────────────────────────────────────

let ctx: AudioContext | null = null
let metroBus: GainNode | null = null

function context(): AudioContext {
  if (ctx && ctx.state !== 'closed') return ctx
  const s = useStudioSettings.getState()
  ctx = new AudioContext({ latencyHint: s.latency })
  metroBus = ctx.createGain()
  metroBus.connect(ctx.destination)
  const out = s.outputDevice || audioOutput()
  if (out) void applySink(out)
  return ctx
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> }

async function applySink(deviceId: string): Promise<void> {
  const c = ctx as SinkContext | null
  if (!c?.setSinkId) return
  try {
    await c.setSinkId(deviceId)
  } catch (err) {
    toast.error('Couldn’t switch the output device', errorText(err))
  }
}

// ─── Buffers & peaks ─────────────────────────────────────────────────────────

const buffers = new Map<ID, AudioBuffer>()
const pendingBuffers = new Map<ID, Promise<AudioBuffer>>()
/** Bumped when the decoded audio is let go: a decode that finishes after that isn't kept. */
let bufferGen = 0

/**
 * Leaving the DAW: the decoded audio goes (a few minutes of stems is hundreds of MB of PCM) and the audio thread sleeps
 * until the next project plays. A context rebuild (`rebuildContext`) keeps them; only this lets them go.
 */
function release(): void {
  bufferGen++
  buffers.clear()
  pendingBuffers.clear()
  if (ctx && ctx.state === 'running') void ctx.suspend().catch(() => {})
}

function buffer(assetId: ID): Promise<AudioBuffer> {
  const hit = buffers.get(assetId)
  if (hit) return Promise.resolve(hit)
  let p = pendingBuffers.get(assetId)
  if (p) return p
  const gen = bufferGen
  p = (async () => {
    const asset = db.get('assets', assetId) ?? ((await invoke('db:get', 'assets', assetId)) as Asset | null)
    if (!asset) throw new Error('This audio file is no longer in the library')
    const res = await fetch(fileUrl(asset.path))
    if (!res.ok) throw new Error(`Couldn’t read ${asset.name}`)
    const buf = await context().decodeAudioData(await res.arrayBuffer())
    if (gen === bufferGen) buffers.set(assetId, buf)
    return buf
  })()
  pendingBuffers.set(assetId, p)
  p.then(
    () => pendingBuffers.delete(assetId),
    () => pendingBuffers.delete(assetId)
  )
  return p
}

/** Seconds of a decoded (or known) asset, when available without waiting. */
export function knownDuration(assetId: ID | undefined): number | undefined {
  if (!assetId) return undefined
  return buffers.get(assetId)?.duration ?? db.get('assets', assetId)?.duration
}

const BASE_PER_SEC = 200
const basePeaks = new Map<ID, Promise<Float32Array>>()
const peakCache = new Map<string, Promise<Float32Array>>()

function computePeaks(buf: AudioBuffer, buckets: number): Float32Array {
  const out = new Float32Array(Math.max(1, buckets))
  const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i))
  const per = buf.length / out.length
  for (let b = 0; b < out.length; b++) {
    const s = Math.floor(b * per)
    const e = Math.min(buf.length, Math.max(s + 1, Math.floor((b + 1) * per)))
    // Long buckets are sampled (every few frames) — the shape stays, the cost doesn't explode.
    const step = Math.max(1, Math.floor((e - s) / 512))
    let m = 0
    for (const ch of chans) for (let i = s; i < e; i += step) {
      const v = ch[i] < 0 ? -ch[i] : ch[i]
      if (v > m) m = v
    }
    out[b] = Math.min(1, m)
  }
  return out
}

function peaks(assetId: ID, buckets: number): Promise<Float32Array> {
  const n = Math.max(1, Math.round(buckets))
  const key = `${assetId}:${n}`
  let p = peakCache.get(key)
  if (p) return p
  let base = basePeaks.get(assetId)
  if (!base) {
    base = buffer(assetId).then((buf) => computePeaks(buf, Math.min(2_000_000, Math.ceil(buf.duration * BASE_PER_SEC))))
    basePeaks.set(assetId, base)
    base.catch(() => basePeaks.delete(assetId))
  }
  p = base.then(async (b) => {
    if (n >= b.length) return computePeaks(await buffer(assetId), n)
    const out = new Float32Array(n)
    const per = b.length / n
    for (let i = 0; i < n; i++) {
      let m = 0
      const e = Math.min(b.length, Math.max(Math.floor(i * per) + 1, Math.floor((i + 1) * per)))
      for (let j = Math.floor(i * per); j < e; j++) if (b[j] > m) m = b[j]
      out[i] = m
    }
    return out
  })
  peakCache.set(key, p)
  p.catch(() => peakCache.delete(key))
  if (peakCache.size > 400) peakCache.delete(peakCache.keys().next().value!)
  return p
}

// ─── Graph ───────────────────────────────────────────────────────────────────

interface Node {
  id: FxTarget
  chain: Chain
  fx: Map<ID, { type: string; inst: FxInstance; params: DawEffect['params'] }>
  effects: DawEffect[]
  fxBusy: Promise<void>
  instrument?: { type: string; sample?: ID; params: DawInstrument['params']; inst: InstrumentInstance }
  instBusy: Promise<void>
  track?: DawTrack
}

let master: Node | null = null
const nodes = new Map<ID, Node>()
const scratch = new Float32Array(1024)

function makeNode(id: FxTarget): Node {
  const c = context()
  const chain = makeChain(c, true)
  if (id === 'master') chain.out.connect(c.destination)
  else chain.out.connect(ensureMaster().chain.input)
  return { id, chain, fx: new Map(), effects: [], fxBusy: Promise.resolve(), instBusy: Promise.resolve() }
}

function ensureMaster(): Node {
  if (!master) master = makeNode('master')
  return master
}

function effectsOf(id: FxTarget): DawEffect[] | undefined {
  const p = useDaw.getState().project
  if (!p) return undefined
  return id === 'master' ? p.master.effects : p.tracks.find((t) => t.id === id)?.effects
}

/** Bring a node's effect instances in line with the project (create / retype / dispose / rewire). */
function reconcileFx(node: Node, effects: DawEffect[]): void {
  const prev = node.effects
  node.effects = effects
  // Only params moved (knob drags): set them now, no rebuild.
  if (prev.length === effects.length && prev.every((e, i) => e.id === effects[i].id && e.type === effects[i].type && e.on === effects[i].on) && effects.every((e) => node.fx.has(e.id))) {
    for (const e of effects) {
      const have = node.fx.get(e.id)!
      if (have.params === e.params) continue
      for (const [k, v] of Object.entries(e.params)) if (have.params[k] !== v) have.inst.set(k, v)
      have.params = e.params
    }
    return
  }
  node.fxBusy = node.fxBusy.then(async () => {
    const want = effectsOf(node.id) ?? []
    const c = context()
    let created = false
    for (const e of want) {
      const have = node.fx.get(e.id)
      if (have && have.type === e.type) {
        for (const [k, v] of Object.entries(e.params)) if (have.params[k] !== v) have.inst.set(k, v)
        have.params = e.params
        continue
      }
      if (have) {
        have.inst.dispose()
        node.fx.delete(e.id)
      }
      try {
        const inst = await fxRegistry.create(c, e)
        node.fx.set(e.id, { type: e.type, inst, params: e.params })
        created = true
      } catch (err) {
        console.warn('[daw] effect failed', e.type, err)
      }
    }
    for (const [id, h] of node.fx) {
      if (want.some((e) => e.id === id)) continue
      try {
        h.inst.output.disconnect()
      } catch {
        /* ignore */
      }
      h.inst.dispose()
      node.fx.delete(id)
    }
    const latest = effectsOf(node.id) ?? want
    wireFx(
      node.chain,
      latest.filter((e) => e.on).flatMap((e) => node.fx.get(e.id)?.inst ?? [])
    )
    if (created && session) requestRestart()
  })
}

function reconcileInstrument(node: Node, track: DawTrack): void {
  const want = track.kind === 'midi' ? track.instrument : undefined
  const have = node.instrument
  if (have && want && have.type === want.type && have.sample === want.sampleAssetId) {
    if (have.params !== want.params) {
      for (const [k, v] of Object.entries(want.params)) if (have.params[k] !== v) have.inst.set(k, v)
      have.params = want.params
    }
    return
  }
  if (!have && !want) return
  node.instBusy = node.instBusy.then(async () => {
    const cur = useDaw.getState().project?.tracks.find((t) => t.id === node.id)
    const inst = cur?.kind === 'midi' ? cur.instrument : undefined
    const old = node.instrument
    if (old && inst && old.type === inst.type && old.sample === inst.sampleAssetId) return
    if (old) {
      old.inst.allOff()
      try {
        old.inst.output.disconnect()
      } catch {
        /* ignore */
      }
      old.inst.dispose()
      node.instrument = undefined
    }
    if (!inst) return
    try {
      const sample = inst.sampleAssetId ? await buffer(inst.sampleAssetId).catch(() => undefined) : undefined
      const made = await instruments.create(context(), inst, sample)
      made.output.connect(node.chain.input)
      node.instrument = { type: inst.type, sample: inst.sampleAssetId, params: inst.params, inst: made }
    } catch (err) {
      console.warn('[daw] instrument failed', inst.type, err)
    }
  })
}

function setSmooth(param: AudioParam, v: number): void {
  const c = context()
  param.cancelScheduledValues(c.currentTime)
  param.setTargetAtTime(v, c.currentTime, 0.012)
}

/** Static volume / pan / mute (lanes that are drawing take over while playing). */
function applyMix(node: Node, volume: number, pan: number, silenced: boolean, auto: DawTrack['automation']): void {
  const playing = !!session
  if (!(playing && laneFor(auto, 'volume'))) setSmooth(node.chain.volume.gain, volume)
  if (!(playing && laneFor(auto, 'pan'))) setSmooth(node.chain.pan.pan, pan)
  setSmooth(node.chain.mute.gain, silenced ? 0 : 1)
}

function disposeNode(node: Node): void {
  node.instrument?.inst.allOff()
  node.instrument?.inst.dispose()
  for (const h of node.fx.values()) h.inst.dispose()
  disposeChain(node.chain)
}

/** Reconcile the whole graph with the project. */
function syncGraph(p: DawProject): void {
  const m = ensureMaster()
  if (m.effects !== p.master.effects) reconcileFx(m, p.master.effects)
  applyMix(m, p.master.volume, 0, false, p.master.automation)
  const anySolo = p.tracks.some((t) => t.solo)
  const seen = new Set<ID>()
  for (const t of p.tracks) {
    seen.add(t.id)
    let node = nodes.get(t.id)
    if (!node) {
      node = makeNode(t.id)
      nodes.set(t.id, node)
    }
    if (node.effects !== t.effects) reconcileFx(node, t.effects)
    if (node.track?.instrument !== t.instrument || node.track?.kind !== t.kind) reconcileInstrument(node, t)
    applyMix(node, t.volume, t.pan, isSilenced(t, anySolo), t.automation)
    node.track = t
  }
  for (const [id, node] of nodes) {
    if (seen.has(id)) continue
    disposeNode(node)
    nodes.delete(id)
  }
  // Decode what the project plays ahead of time.
  for (const t of p.tracks) {
    for (const c of t.clips) {
      const { assetId } = clipSource(c)
      if (assetId && !buffers.has(assetId)) void buffer(assetId).catch(() => {})
    }
    if (t.instrument?.sampleAssetId) void buffer(t.instrument.sampleAssetId).catch(() => {})
  }
}

// ─── Playback ────────────────────────────────────────────────────────────────

interface Session {
  passes: Pass[]
  sources: Set<Scheduled>
  /** Pending MIDI events per pass (cursor into a time-ordered list), per track. */
  midi: { pass: Pass; track: ID; events: NoteEvent[]; i: number }[]
  /** Metronome cursor per pass: the next beat index. */
  clicks: { pass: Pass; i: number }[]
  timer: ReturnType<typeof setInterval>
  loop?: { start: number; end: number }
  /** Stop when the playhead passes this (not while looping or recording). */
  end?: number
  /** Timeline time the play started from (stop returns there). */
  origin: number
  project: DawProject
  lastPush: number
}

let session: Session | null = null
const LOOKAHEAD = 0.3
const TICK_MS = 25

/** Playhead position in seconds (what's being heard now). */
function position(): number {
  const s = session
  if (!s || !ctx) return useDaw.getState().transport.time
  let now = ctx.currentTime
  const ts = ctx.getOutputTimestamp?.()
  if (ts?.contextTime && ts.performanceTime) now = ts.contextTime + Math.max(0, (performance.now() - ts.performanceTime) / 1000)
  for (let i = s.passes.length - 1; i >= 0; i--) {
    const p = s.passes[i]
    if (now >= p.at) return Math.min(p.to, p.from + (now - p.at))
  }
  return s.passes[0]?.from ?? 0
}

function passEnd(p: Pass): number {
  return p.at + (p.to - p.from)
}

function startPass(s: Session, from: number, to: number, at: number): void {
  const pass: Pass = { from, to, at }
  s.passes.push(pass)
  if (s.passes.length > 4) s.passes.shift()
  const p = s.project
  const c = context()
  for (const t of p.tracks) {
    const node = nodes.get(t.id)
    if (!node) continue
    if (t.kind === 'midi') {
      const events = midiEvents(p, t, from, to)
      if (events.length) s.midi.push({ pass, track: t.id, events, i: 0 })
    } else {
      for (const clip of t.clips) {
        if (clip.muted || clipEnd(clip) <= from || clip.start >= to) continue
        const { assetId, stretched } = clipSource(clip)
        const buf = assetId ? buffers.get(assetId) : undefined
        if (!buf) {
          // Not decoded yet: start it where the playhead is once it is.
          if (assetId) void buffer(assetId).then(() => session === s && requestRestart(), () => {})
          continue
        }
        const sch = scheduleAudioClip(c, clip, buf, node.chain.input, pass, p.bpm, stretched)
        if (sch) {
          s.sources.add(sch)
          sch.src.onended = () => {
            s.sources.delete(sch)
            try {
              sch.gain.disconnect()
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    scheduleAutomation(node, t.automation, t.volume, t.pan, pass)
  }
  if (master) scheduleAutomation(master, p.master.automation, p.master.volume, 0, pass)
  if (useDaw.getState().transport.metronome) s.clicks.push({ pass, i: Math.ceil(from / beatSec(p) - 1e-6) })
}

function scheduleAutomation(node: Node, auto: DawTrack['automation'], volume: number, pan: number, pass: Pass): void {
  for (const lane of auto) {
    if (!lane.on || !lane.points.length) continue
    if (lane.target === 'volume') scheduleLane(node.chain.volume.gain, lane, pass, volume)
    else if (lane.target === 'pan') scheduleLane(node.chain.pan.pan, lane, pass, pan)
    else if (lane.target.startsWith('fx:')) {
      const [, effectId, key] = lane.target.split(':')
      const h = node.fx.get(effectId)
      const param = h?.inst.param?.(key)
      const base = h?.params[key]
      if (param) scheduleLane(param, lane, pass, typeof base === 'number' ? base : param.value)
    }
  }
}

function tick(): void {
  const s = session
  if (!s || !ctx) return
  const now = ctx.currentTime
  const horizon = now + LOOKAHEAD
  // Next loop turn.
  const last = s.passes[s.passes.length - 1]
  if (s.loop && passEnd(last) < horizon + 0.05) startPass(s, s.loop.start, s.loop.end, passEnd(last))
  // MIDI notes.
  for (const m of s.midi) {
    const node = nodes.get(m.track)
    const inst = node?.instrument?.inst
    while (m.i < m.events.length) {
      const ev = m.events[m.i]
      const when = m.pass.at + (ev.time - m.pass.from)
      if (when > horizon) break
      m.i++
      if (!inst) continue
      if (ev.on) inst.noteOn(ev.pitch, ev.velocity, Math.max(when, now))
      else inst.noteOff(ev.pitch, Math.max(when, now))
    }
  }
  s.midi = s.midi.filter((m) => m.i < m.events.length)
  // Metronome.
  const st = useStudioSettings.getState()
  const b = beatSec(s.project)
  for (const k of s.clicks) {
    for (;;) {
      const time = k.i * b
      if (time >= k.pass.to) {
        k.i = -1
        break
      }
      const when = k.pass.at + (time - k.pass.from)
      if (when > horizon) break
      if (when >= now - 0.01) click(ctx, metroBus!, when, k.i % s.project.timeSignature[0] === 0, st.metronomeSound, st.metronomeVolume)
      k.i++
    }
  }
  s.clicks = s.clicks.filter((k) => k.i >= 0)
  // Playhead into the store (the timeline animates from position() itself).
  const pos = position()
  if (performance.now() - s.lastPush > 90) {
    s.lastPush = performance.now()
    useDaw.setState((st2) => ({ transport: { ...st2.transport, time: pos } }))
  }
  if (s.end !== undefined && !rec && pos >= s.end) pause(s.end)
}

function startSession(from: number, opts: { countIn?: number } = {}): void {
  const p = useDaw.getState().project
  if (!p) return
  const c = context()
  void c.resume()
  syncGraph(p)
  const countIn = opts.countIn ? opts.countIn * barSec(p) : 0
  const at = c.currentTime + 0.06 + countIn
  const loopOn = p.loop?.on && p.loop.end - p.loop.start > 0.05 && from < p.loop.end
  const end = projectEnd(p)
  const s: Session = {
    passes: [],
    sources: new Set(),
    midi: [],
    clicks: [],
    timer: 0 as unknown as ReturnType<typeof setInterval>,
    loop: loopOn ? { start: p.loop!.start, end: p.loop!.end } : undefined,
    end: !loopOn && from < end ? end + 0.05 : undefined,
    origin: from,
    project: p,
    lastPush: 0
  }
  session = s
  if (countIn) {
    const st = useStudioSettings.getState()
    const b = beatSec(p)
    const n = Math.round(countIn / b)
    for (let i = 0; i < n; i++) click(c, metroBus!, at - countIn + i * b, i % p.timeSignature[0] === 0, st.metronomeSound, Math.max(0.35, st.metronomeVolume))
  }
  startPass(s, from, loopOn ? p.loop!.end : Number.POSITIVE_INFINITY, at)
  s.timer = setInterval(tick, TICK_MS)
  tick()
  useDaw.setState((st2) => ({ transport: { ...st2.transport, playing: true, time: from } }))
}

/** Stop every scheduled sound; lanes fall back to static values. */
function endSession(): void {
  const s = session
  if (!s) return
  session = null
  clearInterval(s.timer)
  const now = ctx?.currentTime ?? 0
  for (const sch of s.sources) {
    try {
      sch.gain.gain.cancelScheduledValues(now)
      sch.gain.gain.setTargetAtTime(0, now, 0.008)
      sch.src.stop(now + 0.04)
    } catch {
      /* already stopped */
    }
  }
  for (const n of nodes.values()) n.instrument?.inst.allOff(now)
  const p = useDaw.getState().project
  if (!p) return
  for (const n of [master, ...nodes.values()]) {
    if (!n) continue
    for (const h of n.fx.values()) {
      for (const [k, v] of Object.entries(h.params)) {
        const param = h.inst.param?.(k)
        if (param && typeof v === 'number') setSmooth(param, v)
      }
    }
  }
  syncGraph(p)
}

let restartTimer: ReturnType<typeof setTimeout> | null = null
function requestRestart(): void {
  if (restartTimer) return
  restartTimer = setTimeout(() => {
    restartTimer = null
    // Never while recording: the take is lined up against the running pass.
    if (!session || rec) return
    const t = position()
    const origin = session.origin
    endSession()
    startSession(t)
    if (session) (session as Session).origin = origin
  }, 40)
}

function play(from?: number): void {
  // The library player (and any preview) steps aside while the project plays.
  pauseOtherAudio()
  const t = from ?? useDaw.getState().transport.time
  if (session) endSession()
  startSession(Math.max(0, t))
}

function pause(at?: number): void {
  if (rec) {
    void stopRecording()
    return
  }
  if (!session) return
  const t = at ?? position()
  endSession()
  useDaw.setState((st) => ({ transport: { ...st.transport, playing: false, time: Math.max(0, t) } }))
}

function stop(): void {
  if (rec) {
    void stopRecording()
    return
  }
  const origin = session?.origin
  pause()
  if (origin !== undefined) seek(origin)
}

function seek(time: number): void {
  const t = Math.max(0, time)
  if (session && !rec) {
    const origin = session.origin
    endSession()
    startSession(t)
    if (session) (session as Session).origin = origin
    return
  }
  useDaw.setState((st) => ({ transport: { ...st.transport, time: t } }))
}

// ─── Store sync ──────────────────────────────────────────────────────────────

/** What playback depends on — a change while playing reschedules from the playhead. */
function schedKey(p: DawProject): unknown[] {
  const out: unknown[] = [p.bpm, p.timeSignature, p.loop, p.master.automation, p.tracks.length]
  for (const t of p.tracks) out.push(t.id, t.kind, t.clips, t.automation)
  return out
}

let unsub: (() => void) | null = null
let unsubSettings: (() => void) | null = null
let lastKey: unknown[] = []

function attach(): void {
  const p = useDaw.getState().project
  // The audio thread slept while the DAW was closed (`release`).
  if (ctx && ctx.state === 'suspended') void ctx.resume().catch(() => {})
  if (p) {
    syncGraph(p)
    lastKey = schedKey(p)
  }
  if (unsub) return
  unsub = useDaw.subscribe((s, prev) => {
    if (s.project !== prev.project && s.project) {
      syncGraph(s.project)
      const key = schedKey(s.project)
      const changed = key.length !== lastKey.length || key.some((v, i) => v !== lastKey[i])
      lastKey = key
      if (session) {
        session.project = s.project
        if (changed) requestRestart()
      }
    }
    if (s.transport.metronome !== prev.transport.metronome && session) requestRestart()
  })
  const offApp = onAudioOutput((id) => {
    if (!useStudioSettings.getState().outputDevice) void applySink(id)
  })
  const offStudio = useStudioSettings.subscribe((s, prev) => {
    if (s.outputDevice !== prev.outputDevice) void applySink(s.outputDevice || audioOutput())
    if (s.latency !== prev.latency) void rebuildContext()
  })
  unsubSettings = () => {
    offApp()
    offStudio()
  }
}

function detach(): void {
  if (rec) void stopRecording()
  if (session) endSession()
  useDaw.setState((st) => ({ transport: { ...st.transport, playing: false, recording: false } }))
  unsub?.()
  unsubSettings?.()
  unsub = null
  unsubSettings = null
  for (const n of nodes.values()) disposeNode(n)
  nodes.clear()
  if (master) {
    disposeNode(master)
    master = null
  }
}

/** New latency hint = a new AudioContext; the graph is rebuilt on it (decoded audio is reused). */
async function rebuildContext(): Promise<void> {
  const wasAttached = !!unsub
  const t = position()
  const playing = !!session
  detach()
  const old = ctx
  ctx = null
  metroBus = null
  await old?.close().catch(() => {})
  context()
  if (wasAttached) {
    attach()
    if (playing) play(t)
  }
}

// ─── Recording ───────────────────────────────────────────────────────────────

interface RecState {
  recorder: MediaRecorder
  stream: MediaStream
  chunks: Blob[]
  trackId: ID
  from: number
  /** Context time the timeline `from` is heard at (after the count-in). */
  passAt: number
  startedAt: number
}

let rec: RecState | null = null

async function toggleRecord(): Promise<void> {
  if (rec) return stopRecording()
  const st = useDaw.getState()
  const p = st.project
  if (!p) return
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast.error('Recording isn’t available here')
    return
  }
  // The armed track, else the selected audio track, else a new one.
  let track = p.tracks.find((t) => t.armed && t.kind === 'audio') ?? p.tracks.find((t) => t.id === st.selection.trackId && t.kind === 'audio')
  const settings = useStudioSettings.getState()
  let stream: MediaStream
  try {
    stream = await micStream({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }, settings.inputDevice || audioInput())
  } catch (err) {
    toast.error('No microphone', errorText(err).includes('Requested device not found') || errorText(err).includes('NotFound') ? 'Connect a microphone (or pick one in Studio settings) to record.' : errorText(err))
    return
  }
  if (!track) {
    const id = st.addTrack({ kind: 'audio', name: 'Recording', armed: true })
    track = useDaw.getState().project!.tracks.find((t) => t.id === id)!
  } else if (!track.armed) {
    const tid = track.id
    st.update((d) => {
      for (const t of d.tracks) t.armed = t.id === tid
    }, 'arm')
  }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m))
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 256_000 } : undefined)
  const from = st.transport.time
  const c = context()
  const state: RecState = { recorder, stream, chunks: [], trackId: track.id, from, passAt: 0, startedAt: c.currentTime }
  recorder.ondataavailable = (e) => {
    if (e.data.size) state.chunks.push(e.data)
  }
  recorder.onstart = () => {
    state.startedAt = c.currentTime
  }
  if (session) endSession()
  recorder.start(500)
  state.startedAt = c.currentTime
  startSession(from, { countIn: st.transport.countIn })
  state.passAt = session?.passes[0]?.at ?? c.currentTime
  rec = state
  useDaw.setState((s) => ({ rec: { trackId: state.trackId, from }, transport: { ...s.transport, recording: true } }))
}

async function stopRecording(): Promise<void> {
  const r = rec
  if (!r) return
  rec = null
  // The project it was recorded in — the take goes there even if another one is open by the time it's saved.
  const p = useDaw.getState().project
  const c = context()
  const stoppedAt = c.currentTime
  const pos = position()
  if (session) endSession()
  useDaw.setState((s) => ({ rec: null, transport: { ...s.transport, playing: false, recording: false, time: pos } }))
  await new Promise<void>((resolve) => {
    r.recorder.onstop = () => resolve()
    try {
      r.recorder.stop()
    } catch {
      resolve()
    }
  })
  for (const t of r.stream.getTracks()) t.stop()
  if (stoppedAt < r.passAt + 0.05) return // stopped during the count-in
  if (!p) return
  try {
    const blob = new Blob(r.chunks, { type: r.recorder.mimeType || 'audio/webm' })
    if (!blob.size) throw new Error('The microphone sent no audio')
    const trackName = p.tracks.find((t) => t.id === r.trackId)?.name ?? 'Recording'
    const ext = blob.type.includes('ogg') ? 'ogg' : /mp4|aac/.test(blob.type) ? 'm4a' : 'webm'
    const asset = await invoke('assets:saveBytes', new Uint8Array(await blob.arrayBuffer()), 'audio', ext, {
      name: `${p.name} – ${trackName}`,
      source: 'imported',
      origin: { type: 'daw', id: p.id }
    })
    const buf = await buffer(asset.id)
    const inputLatency = (r.stream.getAudioTracks()[0]?.getSettings() as MediaTrackSettings & { latency?: number }).latency ?? 0.01
    const lat = (c.outputLatency || c.baseLatency || 0) + inputLatency + useStudioSettings.getState().recordOffsetMs / 1000
    const offset = Math.max(0, r.passAt - r.startedAt + lat)
    const duration = Math.min(buf.duration - offset, stoppedAt - r.passAt)
    if (duration < 0.05) return
    const take = { assetId: asset.id, start: r.from, offset, duration, name: `${trackName} take` }
    if (useDaw.getState().project?.id === p.id) addTake(r.trackId, take)
    else {
      // That project was closed meanwhile: the take goes into its saved copy.
      await db.update('dawProjects', p.id, (d) => {
        const next = structuredClone(d)
        pushTake(next, r.trackId, take)
        return { ...next, updatedAt: Date.now() }
      })
      toast.success('Take saved', `In “${p.name}”.`)
    }
  } catch (err) {
    toast.error('The recording couldn’t be saved', errorText(err))
  }
}

type TakeClip = { assetId?: ID; notes?: DawTrack['clips'][number]['notes']; start: number; offset: number; duration: number; name?: string }

/** A recorded (or generated) clip lands as a new take that plays; earlier loose clips there become Take 1. */
export function addTake(trackId: ID, clip: TakeClip, takeName?: string): void {
  useDaw.getState().update((d) => pushTake(d, trackId, clip, takeName), 'record')
}

/** Add a take to a project (a working copy being edited, or a saved one). */
function pushTake(d: DawProject, trackId: ID, clip: TakeClip, takeName?: string): void {
  {
    const t = d.tracks.find((x) => x.id === trackId)
    if (!t) return
    const id = nanoid(10)
    const c = { id, ...clip }
    const range = { start: c.start, end: c.start + c.duration }
    t.takes ??= []
    const inTakes = new Set(t.takes.flatMap((k) => k.clips.map((x) => x.id)))
    const loose = t.clips.filter((x) => !inTakes.has(x.id) && overlaps({ start: x.start, end: clipEnd(x) }, range))
    if (loose.length) t.takes.push({ id: `${id}-0`, name: `Take ${t.takes.length + 1}`, clips: loose.map((x) => ({ ...x })), createdAt: Date.now() - 1 })
    const takeId = `${id}-t`
    t.takes.push({ id: takeId, name: takeName ?? `Take ${t.takes.length + 1}`, clips: [c], createdAt: Date.now() })
    chooseTake(t, takeId)
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

function previewNote(trackId: ID, pitch: number, velocity = 0.8, seconds = 0.4): void {
  const c = context()
  void c.resume()
  const node = nodes.get(trackId)
  const go = (): void => {
    const inst = nodes.get(trackId)?.instrument?.inst
    if (!inst) return
    const now = c.currentTime + 0.005
    inst.noteOn(pitch, velocity, now)
    inst.noteOff(pitch, now + seconds)
  }
  if (node?.instrument) go()
  else if (node) void node.instBusy.then(go)
}

function level(target: FxTarget): number {
  const node = target === 'master' ? master : nodes.get(target)
  return peakOf(node?.chain.meter, scratch)
}

function effect(target: FxTarget, effectId: ID): FxInstance | undefined {
  const node = target === 'master' ? master : nodes.get(target)
  return node?.fx.get(effectId)?.inst
}

const api: DawEngineApi = {
  context,
  buffer,
  peaks,
  effect,
  previewNote,
  level
}

export function dawEngine(): DawEngineApi {
  return api
}

/** The engine as the store and the page drive it. */
export const engine = {
  api,
  attach,
  detach,
  play,
  pause: () => pause(),
  stop,
  seek,
  toggleRecord,
  position,
  isPlaying: (): boolean => !!session,
  /** Leaving the DAW: decoded audio freed, the audio thread asleep. */
  release,
  /** A recording in progress stops and its take is saved (waits until it's in). */
  finishRecording: (): Promise<void> => (rec ? stopRecording() : Promise.resolve()),
  /** Timeline time the current play started from. */
  origin: (): number | undefined => session?.origin,
  setOutputDevice: (id: string) => setStudioSettings({ outputDevice: id })
}
