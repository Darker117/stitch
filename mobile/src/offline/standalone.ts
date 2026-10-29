// Standalone: the Stitch app on a phone with no PC — never paired, or "use this phone on its own" while its PC is out of
// reach with no offline copy yet. It runs the way offline mode does (`state.ts` engaged: the copy and the journal answer
// every PC channel, text / pictures / voice are made on the phone), starting from an empty copy and the phone's own
// settings. Everything made here is journaled as "made here", so pairing a PC later brings it all over through the
// usual sync sheet; from then on the phone is a companion again (and offline mode covers the times it's away).
import { Preferences } from '@capacitor/preferences'
import type { AppSettings } from '@shared/types'
import { SUNSET } from '@shared/theme'
import { useOffline } from '@/lib/offline'

const KEY = 'stitch.standalone'
let on = false

export const isStandalone = (): boolean => on

/** Read at start: was this phone running on its own? */
export async function loadStandalone(): Promise<boolean> {
  on = (await Preferences.get({ key: KEY }).catch(() => ({ value: null }))).value === '1'
  if (on) useOffline.setState({ standalone: true })
  return on
}

export async function setStandalone(value: boolean): Promise<void> {
  on = value
  useOffline.setState({ standalone: value })
  if (value) await Preferences.set({ key: KEY, value: '1' }).catch(() => {})
  else await Preferences.remove({ key: KEY }).catch(() => {})
}

/** The settings a phone on its own starts from (what a fresh PC would have, minus what only a PC runs). */
export function standaloneSettings(): AppSettings {
  return {
    libraryDir: '',
    gpu: { enabled: [], assign: { image: 'auto', video: 'auto', audio: 'auto', voice: 'auto', '3d': 'auto' }, managed: false },
    comfyAutoLaunch: false,
    theme: { background: { type: 'gradient', dim: 0.35, blur: 0 }, accentMode: 'auto', accent: SUNSET.accent, accent2: SUNSET.accent2, tint: SUNSET.tint },
    userName: 'Storyteller',
    onboardingDone: true,
    civitai: { hideNsfw: true },
    updates: { autoDownload: false },
    remote: { enabled: false, port: 47847 },
    web: { enabled: true, safeSearch: 1, maxResults: 6 },
    cluster: { role: 'main' }
  } as unknown as AppSettings
}
