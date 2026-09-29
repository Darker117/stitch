// Studio settings (Ctrl+Shift+,): audio devices, latency, metronome, count-in, snapping (hover help = the
// Learn provider's What's This, stored by learn.tsx).
// Per machine (devices differ between the PC and a phone), so they live in localStorage.
import { create } from 'zustand'
import type { SnapMode } from './model'

export interface StudioSettings {
  /** '' = the system default. */
  outputDevice: string
  inputDevice: string
  /** AudioContext latency hint: interactive = lowest latency, playback = most stable. */
  latency: 'interactive' | 'balanced' | 'playback'
  /** Extra shift applied to recordings (ms, + moves the take earlier). */
  recordOffsetMs: number
  metronome: boolean
  metronomeSound: 'click' | 'wood' | 'beep'
  /** 0–1. */
  metronomeVolume: number
  /** Bars counted in before recording. */
  countIn: number
  snap: SnapMode
  follow: boolean
}

const KEY = 'stitch.daw.settings'

export const STUDIO_DEFAULTS: StudioSettings = {
  outputDevice: '',
  inputDevice: '',
  latency: 'interactive',
  recordOffsetMs: 0,
  metronome: false,
  metronomeSound: 'click',
  metronomeVolume: 0.7,
  countIn: 1,
  snap: 'auto',
  follow: true
}

function load(): StudioSettings {
  try {
    return { ...STUDIO_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<StudioSettings>) }
  } catch {
    return STUDIO_DEFAULTS
  }
}

export const useStudioSettings = create<StudioSettings>(() => load())

export function setStudioSettings(patch: Partial<StudioSettings>): void {
  useStudioSettings.setState(patch)
  try {
    localStorage.setItem(KEY, JSON.stringify(useStudioSettings.getState()))
  } catch {
    /* storage full / unavailable */
  }
}
