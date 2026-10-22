// The phone cools itself down when it runs warm (Android's thermal status and its 10-second headroom forecast,
// `ThermalWatcher.kt`): warm (light throttling, the forecast close to it, or battery saver) = the ambient decoration
// rests (`lib/idle setCalm` — the background's drift, the foil, glowing borders) and the display is asked for 60 Hz
// instead of 120; hot (moderate or worse) = also lighter glass (`html[data-heat='hot']`, mobile.css) and the offline
// copy stops fetching pictures. Back to normal once it's cool. What the user started (a reply, a render on the phone)
// keeps running.
import { Capacitor } from '@capacitor/core'
import { create } from 'zustand'
import { setCalm } from '@/lib/idle'
import { StitchDevice, type PhoneThermal } from './plugin'

export type Heat = 'cool' | 'warm' | 'hot'

export const useHeat = create<{ heat: Heat; status: number; headroom?: number }>(() => ({ heat: 'cool', status: 0 }))

/** Android's status: 1 light, 2 moderate, 3 severe…; the headroom forecast reaches 1.0 where throttling starts. */
export function heatOf(t: PhoneThermal): Heat {
  const h = t.headroom ?? 0
  if (t.status >= 2 || h >= 0.95) return 'hot'
  if (t.status >= 1 || h >= 0.75 || t.powerSave) return 'warm'
  return 'cool'
}

export const isHot = (): boolean => useHeat.getState().heat === 'hot'

function apply(t: PhoneThermal): void {
  const heat = heatOf(t)
  const was = useHeat.getState().heat
  useHeat.setState({ heat, status: t.status, headroom: t.headroom })
  if (heat === was) return
  document.documentElement.dataset.heat = heat
  setCalm('heat', heat !== 'cool')
  void StitchDevice.frameRate({ fps: heat === 'cool' ? 0 : 60 }).catch(() => {})
  console.info(`[thermal] ${heat} (status ${t.status}${t.headroom !== undefined ? `, headroom ${t.headroom.toFixed(2)}` : ''})`)
}

let installed = false

export async function installThermal(): Promise<void> {
  if (installed || !Capacitor.isNativePlatform()) return
  installed = true
  document.documentElement.dataset.heat = 'cool'
  void StitchDevice.addListener('thermal', apply).catch(() => {})
  const t = await StitchDevice.thermal().catch(() => null)
  if (t) apply(t)
}
