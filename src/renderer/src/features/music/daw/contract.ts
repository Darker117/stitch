// Runtime contract between the DAW core (store, engine, timeline, transport, mixer — daw/*) and the
// modules plugged into it (effects & instruments — daw/fx, the clip editor — daw/clip-editor, the Studio
// Agent — daw/agent, Learn / What's This — daw/learn.tsx). Both sides code against these types only.
import type { DawClip, DawEffect, DawInstrument, DawProject, DawTrack, MidiNote } from '@shared/music'
import type { ID } from '@shared/types'

// ─── Effects ─────────────────────────────────────────────────────────────────

export interface FxParamSpec {
  key: string
  label: string
  type: 'number' | 'select' | 'bool'
  default: number | string | boolean
  min?: number
  max?: number
  step?: number
  /** Shown after the value ('dB', 'ms', 'Hz', '%'). */
  unit?: string
  /** Knob travel is logarithmic (frequencies, times). */
  log?: boolean
  options?: { value: string; label: string }[]
  /** Numbers only: can be drawn in an automation lane (the instance exposes it through `param`). */
  automatable?: boolean
}

export interface FxDef {
  /** 'compressor', 'eq', 'delay'… or 'plugin:<DawPlugin id>'. */
  id: string
  name: string
  /** One line for the plugin browser card. */
  description: string
  category: 'dynamics' | 'eq' | 'time' | 'distortion' | 'modulation' | 'space' | 'utility' | 'custom'
  params: FxParamSpec[]
  /** A longer "Learn" explanation. */
  learn?: string
}

export interface FxInstance {
  input: AudioNode
  output: AudioNode
  /** Apply a param value (at `when` in context time, default now). */
  set(key: string, value: number | string | boolean, when?: number): void
  /** The AudioParam behind an automatable number param (the engine schedules automation on it). */
  param?(key: string): AudioParam | undefined
  /** Gain reduction / level for the rack's meters (dB), when the effect has one. */
  meter?(): number | undefined
  dispose(): void
}

export interface FxRegistry {
  /** Built-ins plus the user's AI-made plugins. */
  list(): FxDef[]
  get(type: string): FxDef | undefined
  /** Build an effect in any context (live AudioContext or an OfflineAudioContext for export). */
  create(ctx: BaseAudioContext, effect: DawEffect): Promise<FxInstance>
  /** Default params for a new effect of this type. */
  defaults(type: string): DawEffect['params']
}

// ─── Instruments (MIDI tracks) ───────────────────────────────────────────────

export interface InstrumentDef {
  /** 'synth', 'piano', 'drums', 'sampler'… */
  id: string
  name: string
  description: string
  params: FxParamSpec[]
}

export interface InstrumentInstance {
  output: AudioNode
  noteOn(pitch: number, velocity: number, when: number): void
  noteOff(pitch: number, when: number): void
  /** Stop every sounding note now (stop / seek). */
  allOff(when?: number): void
  set(key: string, value: number | string | boolean): void
  dispose(): void
}

export interface InstrumentRegistry {
  list(): InstrumentDef[]
  get(type: string): InstrumentDef | undefined
  /** `sample` = the decoded sampleAssetId for samplers. */
  create(ctx: BaseAudioContext, instrument: DawInstrument, sample?: AudioBuffer): Promise<InstrumentInstance>
  defaults(type: string): DawInstrument['params']
}

// ─── The store (daw/store.ts exports `useDaw`, a zustand store of DawState) ──

/** 'master' = the master bus. */
export type FxTarget = ID | 'master'

export interface DawSelection {
  trackId?: FxTarget
  clipIds: ID[]
  /** A selected time range (Export → Selected time range, loop, agent context). */
  range?: { start: number; end: number }
}

export interface DawTransport {
  playing: boolean
  recording: boolean
  /** Playhead, seconds. */
  time: number
  metronome: boolean
  /** Count-in bars before recording. */
  countIn: number
  /** Scroll the view with the playhead. */
  follow: boolean
}

export type DawPanel = 'plugins' | 'automation' | 'editor' | 'takes' | null

export interface DawState {
  project: DawProject | null
  selection: DawSelection
  transport: DawTransport
  /** Bottom panel / lane mode (the four toggles bottom-left). */
  panel: DawPanel
  canUndo: boolean
  canRedo: boolean

  load(id: ID): Promise<void>
  /**
   * Change the project: `fn` mutates a draft copy. Pushes one undo step (steps with the same `label` within
   * ~600 ms merge, so knob drags are one step) and autosaves.
   */
  update(fn: (draft: DawProject) => void, label?: string): void
  undo(): void
  redo(): void
  select(sel: Partial<DawSelection>): void
  setPanel(panel: DawPanel): void

  play(from?: number): void
  pause(): void
  stop(): void
  seek(time: number): void
  toggleRecord(): void

  addTrack(track: Partial<DawTrack> & { kind: DawTrack['kind'] }, index?: number): ID
  removeTrack(id: ID): void
  /** Adds a clip; an audio clip's duration comes from its asset when not given. Returns the clip id. */
  addClip(trackId: ID, clip: Partial<DawClip> & ({ assetId: ID } | { notes: MidiNote[] })): Promise<ID>
  updateClip(clipId: ID, patch: Partial<DawClip>, label?: string): void
  removeClips(ids: ID[]): void

  addEffect(target: FxTarget, type: string, params?: DawEffect['params'], index?: number): ID
  setEffect(target: FxTarget, effectId: ID, patch: Partial<DawEffect>): void
  /** Live param change (merged into one undo step while dragging). */
  setEffectParam(target: FxTarget, effectId: ID, key: string, value: number | string | boolean): void
  removeEffect(target: FxTarget, effectId: ID): void
  moveEffect(target: FxTarget, effectId: ID, toIndex: number): void
}

/** What the running engine exposes to editors, the rack and the agent (daw/engine.ts `dawEngine()`). */
export interface DawEngineApi {
  context(): AudioContext
  /** Decoded audio of an asset (cached). */
  buffer(assetId: ID): Promise<AudioBuffer>
  /** Waveform peaks for drawing (0–1 per bucket, cached). */
  peaks(assetId: ID, buckets: number): Promise<Float32Array>
  /** The live instance of an effect, for meters and curves. */
  effect(target: FxTarget, effectId: ID): FxInstance | undefined
  /** Audition a note on a MIDI track's instrument (clip editor keyboard). */
  previewNote(trackId: ID, pitch: number, velocity?: number, seconds?: number): void
  /** Post-fader level of a track or the master, 0–1, for meters. */
  level(target: FxTarget): number
}

// ─── Learn / What's This ─────────────────────────────────────────────────────

/**
 * Controls carry `data-learn="<key>"`; while What's This is on (the Learn button), hovering one shows its
 * card (daw/learn.tsx `LearnProvider` + `LEARN`). Keys the core uses:
 */
export const LEARN_KEYS = [
  'project', 'undo', 'redo', 'metronome', 'rewind', 'record', 'play', 'loop', 'follow', 'time', 'bars',
  'bpm', 'time-signature', 'export', 'library', 'track-name', 'track-mute', 'track-solo', 'track-automation',
  'track-volume', 'track-pan', 'add-track', 'master', 'plugins', 'automation', 'clip-editor', 'takes',
  'add-track-effects', 'add-effect', 'zoom-in', 'zoom-out', 'zoom-fit', 'agent', 'ruler', 'clip', 'playhead'
] as const
export type LearnKey = (typeof LEARN_KEYS)[number]
