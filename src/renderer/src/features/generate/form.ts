// The Generate page's form, kept outside the page so it survives tab switches and navigation — and so an image style
// (`lib/image-styles.ts`) or an agent can set it up from anywhere before the page opens.
import { create } from 'zustand'
import type { GenKind } from '@shared/types'

export interface FormState {
  recipe: Partial<Record<GenKind, string>>
  params: Record<string, Record<string, unknown>>
  prompt: Partial<Record<GenKind, string>>
  cast: string[]
  /** Batch count: runs queued at once (each with the next seed when the seed is locked). */
  count: number
  /** Open settings sections (Sampling, Hires. fix…), by id. */
  open: Record<string, boolean>
  /** Per recipe: the seeds of the result whose settings were reused, for "reuse seed". */
  seedsFrom: Record<string, Record<string, number>>
  /** The image style last applied here (its name shows over the model picker until another model is picked). */
  style?: string
  set: (fn: (s: FormState) => Partial<FormState>) => void
}

export const useGenerateForm = create<FormState>((set) => ({ recipe: {}, params: {}, prompt: {}, cast: [], count: 1, open: {}, seedsFrom: {}, set: (fn) => set(fn) }))
