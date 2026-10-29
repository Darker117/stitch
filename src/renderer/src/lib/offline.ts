// Offline capability. Only the Stitch phone app sets it — while its PC can't be reached it keeps running
// from an offline copy of the stories, with text and images made on the phone. The desktop never sets
// it, so everything reading it stays exactly as it is on the PC.
import type { ComponentType } from 'react'
import { create } from 'zustand'

export interface OfflineState {
  /** The phone app is running without its PC (from its offline copy). */
  offline: boolean
  /** Text requests for PC models are answered by this on-device model meanwhile (its name), if one is downloaded. */
  phoneModel?: string
  /** Its context window in tokens (stories budget their context for it). */
  phoneContext?: number
  /** A small text model to suggest when the phone has none yet. */
  suggest?: { name: string; size: string }
  /** The text model is slow (on-device): optional helper calls (the scene planner) are skipped. */
  slowText?: boolean
  /** Open the phone's own model manager for a task (get a text or image model). */
  openModels?: (task: 'text' | 'image' | 'voice') => void
  /** Voice chat runs on the phone itself (no PC, or "Only this phone"): it takes natural turns only. */
  phoneVoice?: boolean
  /** The phone runs on its own — never paired with a PC (standalone), not just away from it. */
  standalone?: boolean
}

export const useOffline = create<OfflineState>(() => ({ offline: false }))

export const isOffline = (): boolean => useOffline.getState().offline

/** Voice chat can't start now: the phone is away from its PC and can't hold the call itself. */
export const voiceAway = (s: OfflineState): boolean => s.offline && !s.phoneVoice

/** What a page that needs the PC says while the phone is offline. */
export const NEEDS_PC = 'Needs your PC — reconnect to use this.'

/**
 * UI the phone app plugs into shared pages (unset on desktop): Settings → Phone shows the phone's own
 * settings (where models run, offline copy, web search) there; Mind → Settings shows how this phone gets its
 * thoughts (the connection service's state).
 */
export const phoneSlots: { settings?: ComponentType; mind?: ComponentType } = {}
