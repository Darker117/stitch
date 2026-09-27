// Dev-only switches for the web build. Never on in the APK (import.meta.env.DEV is false there).

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/**
 * Pretend to be a phone in the web build: a stand-in for the native `StitchDevice` plugin (`device-stub.ts`)
 * with a small fake text model, an image model that paints placeholder stills and a fake SearXNG — enough to
 * exercise on-device and offline flows end to end. `VITE_STITCH_DEVICE_STUB=1`, or localStorage `stitch.devStub` = '1'.
 */
export const DEVICE_STUB: boolean = import.meta.env.DEV && (import.meta.env.VITE_STITCH_DEVICE_STUB === '1' || stored('stitch.devStub') === '1')
