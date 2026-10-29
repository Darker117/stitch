// Where the R1's screens get their answers: the PC over the creation's own link (`link.ts` — the page rabbitOS opens),
// or, inside the Stitch Android app running on an R1 (mobile `src/r1`), the app's own bridge — the PC when it's there,
// the R1's own models when it isn't.
import { create } from 'zustand'

/** ready = the PC answers; local = this R1 on its own (its own models, network servers); the rest = the link. */
export type R1State = 'pairing' | 'connecting' | 'ready' | 'offline' | 'unpaired' | 'local'

export const useR1Status = create<{ state: R1State; pcName?: string; error?: string; /** The creation's media key (`/api/f`). */ mediaKey?: string }>(() => ({ state: 'connecting' }))

export interface R1Backend {
  call<T = unknown>(ch: string, ...args: unknown[]): Promise<T>
  onEvent<T = unknown>(event: string, fn: (p: T) => void): () => void
  mediaUrl(path: string | undefined, size?: number): string | undefined
  /** Record plain WAV (the R1's own hearing reads PCM) rather than MediaRecorder's compressed audio. */
  wav?: boolean
  /** Forget the pairing. */
  unpair(): Promise<void>
}

let current: R1Backend | null = null

export function setR1Backend(b: R1Backend): void {
  current = b
}

const need = (): R1Backend => {
  if (!current) throw new Error('Stitch for the R1 isn’t set up')
  return current
}

export const call = <T = unknown>(ch: string, ...args: unknown[]): Promise<T> => need().call<T>(ch, ...args)
export const onEvent = <T = unknown>(event: string, fn: (p: T) => void): (() => void) => need().onEvent<T>(event, fn)
export const mediaUrl = (path: string | undefined, size?: number): string | undefined => need().mediaUrl(path, size)
export const wantsWav = (): boolean => !!current?.wav
export const unpair = (): Promise<void> => need().unpair()
