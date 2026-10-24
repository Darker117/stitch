// Contract for the native `StitchLend` plugin (android/app/src/main/java/com/stitch/mobile/lend): lending this phone's
// memory to the PC's text engine — a foreground service linked to the PC like the Stitch Worker, llama.cpp's RPC
// server at the PC's build in a process of its own. Android only; elsewhere `lendHere` is false.
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { PhoneLendStatus } from '@shared/pool'

export type LendLinkState = PhoneLendStatus['state']
export type LendNativeStatus = PhoneLendStatus

interface StitchLendPlugin {
  configure(o: { enabled: boolean; urls?: string[]; token?: string; id?: string; pcName?: string; name?: string }): Promise<LendNativeStatus>
  status(): Promise<LendNativeStatus>
  addListener(event: 'state', fn: (e: { state: LendLinkState; base?: string | null }) => void): Promise<PluginListenerHandle>
}

export const lendHere = Capacitor.getPlatform() === 'android'

export const StitchLend = registerPlugin<StitchLendPlugin>('StitchLend')
