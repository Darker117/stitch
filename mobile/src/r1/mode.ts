// R1 mode: the Stitch app on a Rabbit R1 (Android on it — LineageOS with Rabbit's kernel, after its developer mode)
// shows the R1's own screens (`@/r1/app`, the same ones the r1 creation shows) instead of the phone's, with the R1's
// side button and wheel (MainActivity forwards them as rabbitOS's creation events). Automatic on R1 hardware; switched
// in This phone → Rabbit R1 layout, or `?r1=1` in the web build.
import { Preferences } from '@capacitor/preferences'
import { create } from 'zustand'
import { StitchDevice } from '@mobile/device/plugin'
import { useDevice } from '@mobile/device/store'

export type R1Pref = 'auto' | 'on' | 'off'
const KEY = 'stitch.r1.mode'

interface R1Mode {
  pref: R1Pref
  /** The R1 screens are showing. */
  on: boolean
  /** The connect screen is up (pairing with a PC from the R1's settings). */
  pairing: boolean
}

export const useR1Mode = create<R1Mode>(() => ({ pref: 'auto', on: false, pairing: false }))

/** Rabbit's hardware: its vendor names it, or its 480 × 640 portrait screen gives it away. */
export function looksLikeR1(): boolean {
  const info = useDevice.getState().info
  if (info && /rabbit|\br1\b/i.test(`${info.manufacturer} ${info.model}`)) return true
  const w = Math.round(screen.width * devicePixelRatio)
  const h = Math.round(screen.height * devicePixelRatio)
  return Math.min(w, h) === 480 && Math.max(w, h) === 640
}

function decide(pref: R1Pref): boolean {
  if (new URLSearchParams(location.search).get('r1') === '1') return true
  return pref === 'on' || (pref === 'auto' && looksLikeR1())
}

/** At start: the saved switch, then the hardware (again once the device info is in). */
export async function loadR1Mode(): Promise<void> {
  const v = (await Preferences.get({ key: KEY }).catch(() => ({ value: null }))).value
  const pref: R1Pref = v === 'on' || v === 'off' ? v : 'auto'
  apply(pref)
  useDevice.subscribe((s, prev) => {
    if (s.info !== prev.info && useR1Mode.getState().pref === 'auto') apply('auto')
  })
}

function apply(pref: R1Pref): void {
  const on = decide(pref)
  useR1Mode.setState({ pref, on })
  // The side button and the wheel come to the page only in R1 mode (a phone's volume keys stay its own).
  void StitchDevice.r1Keys({ on }).catch(() => {})
}

export async function setR1Pref(pref: R1Pref): Promise<void> {
  await Preferences.set({ key: KEY, value: pref }).catch(() => {})
  apply(pref)
}

/** Leave the R1 screens for the whole app until the next start (its model manager, everything else). */
export function openFullApp(): void {
  useR1Mode.setState({ on: false })
  void StitchDevice.r1Keys({ on: false }).catch(() => {})
}
