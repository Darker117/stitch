/// <reference types="vite/client" />

/** The Stitch release this build belongs to (the repo's package.json version). */
declare const __STITCH_VERSION__: string

// The bridge the desktop renderer talks to (desktop: Electron preload; here: bridge/install.ts).
interface StitchBridgeShape {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  on: (channel: string, listener: (payload: unknown) => void) => () => void
  pathForFile: (file: File) => string
  platform: string
  mediaUrl?: (url: string, opts?: { thumb?: number }) => string
  phone?: {
    openFile: (path: string) => Promise<void>
    /** Lending this phone to the PC's text engine (src/lend). */
    lend?: {
      status: () => Promise<import('@shared/pool').PhoneLendStatus>
      setEnabled: (on: boolean) => Promise<import('@shared/pool').PhoneLendStatus>
      onChange: (fn: (s: import('@shared/pool').PhoneLendStatus) => void) => () => void
    }
  }
}

interface Window {
  stitch: StitchBridgeShape
}

interface ImportMetaEnv {
  readonly VITE_STITCH_PC?: string
  readonly VITE_STITCH_TOKEN?: string
  /** Dev only: '1' = pretend to be a phone (src/dev/device-stub.ts). */
  readonly VITE_STITCH_DEVICE_STUB?: string
  /** '1' = the on-device test hook `window.__phoneTest` (debug APKs for tests only). */
  readonly VITE_PHONE_TEST?: string
}
