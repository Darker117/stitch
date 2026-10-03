// Reaching the PC without the internet: the phone's side (`StitchNet` native plugin,
// android/app/src/main/java/com/stitch/mobile/net/StitchNetPlugin.kt) and what the link does with it.
//
//  - Same Wi-Fi as the PC, but that Wi-Fi has no internet: Android then sends the app's traffic over mobile data,
//    where the PC's LAN address can't be reached — `bindWifi` keeps the app on the Wi-Fi while that's so.
//  - The PC's address changed (DHCP) and the relay can't say where it went (no internet): `find` broadcasts for it
//    on the local networks (the PC answers on UDP 47846, `src/main/remote/beacon.ts`).
//  - No shared network at all (no router, or the phone isn't on the home Wi-Fi) while the PC has no internet: the
//    PC hosts its own Wi-Fi (`src/main/remote/direct.ts`) and `joinDirect` joins it for this app only — the rest of
//    the phone stays on its own networks.
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export interface NetState {
  /** The network Android gives apps by default. */
  defaultTransport: 'wifi' | 'cellular' | 'ethernet' | 'vpn' | 'other' | 'none'
  /** It reaches the internet. */
  validated: boolean
  /** The Wi-Fi the phone is on (not the PC's direct one), if any. */
  wifi: { connected: boolean; validated: boolean; internet: boolean; gateway?: string } | null
  /** What the app's own traffic is bound to. */
  bound: 'none' | 'wifi' | 'direct'
  direct: { joined: boolean; ssid?: string; gateway?: string }
}

export interface FoundPc {
  address: string
  port: number
  name: string
  id: string
  /** Answered on the PC's direct network. */
  direct: boolean
}

interface StitchNetPlugin {
  state(): Promise<NetState>
  bindWifi(opts: { on: boolean }): Promise<NetState>
  find(opts: { pcId: string; timeoutMs?: number }): Promise<{ found: FoundPc[] }>
  joinDirect(opts: { ssid: string; pass: string; timeoutMs?: number }): Promise<NetState>
  leaveDirect(): Promise<NetState>
  addListener(event: 'netChanged', fn: (s: NetState) => void): Promise<PluginListenerHandle>
}

export const StitchNet = registerPlugin<StitchNetPlugin>('StitchNet')

/** The web build (dev) has none of this. */
export const netAvailable = (): boolean => Capacitor.isNativePlatform()

export async function netState(): Promise<NetState | null> {
  if (!netAvailable()) return null
  return StitchNet.state().catch(() => null)
}

/**
 * Wi-Fi without internet while mobile data carries the phone's traffic: keep the app on the Wi-Fi so the PC's LAN
 * address is reachable. Undone once that Wi-Fi has internet again or is gone. Returns whether the app is bound to it.
 */
export async function followWifi(s?: NetState | null): Promise<boolean> {
  const st = s ?? (await netState())
  if (!st) return false
  const stranded = !!st.wifi?.connected && !st.wifi.validated && st.defaultTransport !== 'wifi'
  if (stranded && st.bound === 'none') {
    const next = await StitchNet.bindWifi({ on: true }).catch(() => null)
    return next?.bound === 'wifi'
  }
  if (st.bound === 'wifi' && (!st.wifi?.connected || st.wifi.validated)) await StitchNet.bindWifi({ on: false }).catch(() => null)
  return st.bound === 'wifi' && stranded
}

/** The paired PC on the phone's local networks (Wi-Fi, the PC's direct network). */
export async function findPc(pcId: string, timeoutMs = 1500): Promise<FoundPc[]> {
  if (!netAvailable()) return []
  const r = await StitchNet.find({ pcId, timeoutMs }).catch(() => null)
  return r?.found ?? []
}

/**
 * iOS builds signed without Apple's Hotspot capability (a free Apple ID) can't join a Wi-Fi themselves: the native
 * side copies the password and rejects with code MANUAL and the steps (Settings → Wi-Fi); the link finds the PC by
 * itself once the phone is on that network.
 */
export const isManualJoin = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'MANUAL'

/** Join the PC's own Wi-Fi (Android asks the user the first time) and bind the app to it. Throws with a reason. */
export async function joinDirect(ssid: string, pass: string): Promise<NetState> {
  if (!netAvailable()) throw new Error('Joining your PC’s Wi-Fi needs the Stitch app.')
  return StitchNet.joinDirect({ ssid, pass, timeoutMs: 45_000 })
}

export async function leaveDirect(): Promise<void> {
  if (netAvailable()) await StitchNet.leaveDirect().catch(() => {})
}

export function onNetChanged(fn: (s: NetState) => void): () => void {
  if (!netAvailable()) return () => {}
  const h = StitchNet.addListener('netChanged', fn)
  return () => void h.then((x) => x.remove())
}
