import type { StitchBridge } from './index'
import type { PhoneLendStatus } from '../shared/pool'

/**
 * The phone app (`mobile/`) provides the same bridge over its connection to the PC,
 * plus a few extras the desktop never sets.
 */
export interface StitchRemoteExtras {
  /** Turn a stitch:// URL into one this page can load (the PC's media server). */
  mediaUrl?: (url: string, opts?: { thumb?: number }) => string
  /** Set by the phone app. */
  phone?: {
    /** Open a file that lives on the PC with the phone's viewer/share sheet. */
    openFile: (path: string) => Promise<void>
    /** Lending this phone's memory to the PC's text engine (the Android app; Settings → Computers → Devices). */
    lend?: {
      status: () => Promise<PhoneLendStatus>
      setEnabled: (on: boolean) => Promise<PhoneLendStatus>
      onChange: (fn: (s: PhoneLendStatus) => void) => () => void
    }
  }
}

declare global {
  interface Window {
    stitch: StitchBridge & StitchRemoteExtras
  }
}

export {}
