// When the phone runs from its offline copy. `engaged`: the PC is away (a few seconds into an outage, or a
// cold start that couldn't reach it) — PC calls are answered here or fail fast, text and pictures run on the
// phone. `dataLocal`: documents come from the copy — while engaged, and after reconnecting until the sync
// sheet is settled (so the phone's edits stay on screen while you choose).
import { create } from 'zustand'

export type SyncPhase = 'idle' | 'checking' | 'review' | 'applying'

interface OfflineMode {
  engaged: boolean
  /** Documents answered from the offline copy (engaged, or a sync waiting for the user). */
  dataLocal: boolean
  /** The copy is loaded in memory. */
  ready: boolean
  /** The app was opened offline from the copy in this session. */
  coldStart: boolean
  sync: SyncPhase
  /** The sync sheet is open. */
  sheet: boolean
  /** Edits made on the phone not yet settled with the PC. */
  pending: number
}

export const useOfflineMode = create<OfflineMode>(() => ({ engaged: false, dataLocal: false, ready: false, coldStart: false, sync: 'idle', sheet: false, pending: 0 }))

export const isEngaged = (): boolean => useOfflineMode.getState().engaged
export const isDataLocal = (): boolean => useOfflineMode.getState().dataLocal
