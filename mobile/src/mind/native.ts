// Contract for the native `StitchMind` plugin (android/app/src/main/java/com/stitch/mobile/mind): the connection
// service that brings Stitch's thoughts with the app closed — one request held open to the PC
// (`GET /api/mind/wait`), answered the moment a thought is shared. Android only; elsewhere every call is a no-op.
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export type MindLinkState = 'connected' | 'waiting' | 'unpaired' | 'stopped'

export interface MindLinkStatus {
  enabled: boolean
  state: MindLinkState
  /** The PC address it's connected through. */
  base?: string | null
  /** Android lets it run unrestricted (battery optimisation off), so a deep sleep doesn't cut it. */
  unrestricted: boolean
  notifications: boolean
  lastAt: number
  /** configure only: Android accepted the start. */
  started?: boolean
}

interface StitchMindPlugin {
  configure(o: { enabled: boolean; endpoints?: string[]; token?: string; lastAt?: number; name?: string }): Promise<MindLinkStatus>
  seen(o: { at: number }): Promise<void>
  status(): Promise<MindLinkStatus>
  allowAlways(): Promise<MindLinkStatus>
  addListener(event: 'state', fn: (e: { state: MindLinkState; base?: string | null }) => void): Promise<PluginListenerHandle>
  addListener(event: 'open', fn: (e: { path: string }) => void): Promise<PluginListenerHandle>
}

/** The service exists here (Android). */
export const mindLinkHere = Capacitor.getPlatform() === 'android'

export const StitchMind = registerPlugin<StitchMindPlugin>('StitchMind')
