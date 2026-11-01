// The 3D studio's state: the create form (remembered on this device), the model open in the viewport and its view
// settings. Renders themselves are ordinary queue jobs (origin `three`), so they finish with the studio closed.
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { MeshModel, MotionModelId, RigType, Views } from '@shared/three-d'
import type { ImageParams } from '@/lib/image-settings'
import type { LlmChoice } from '@/lib/llm'
import type { Lighting, ViewMode } from './engine/viewer'

export type Source = 'text' | 'picture'
export type InspectorTab = 'model' | 'clean' | 'rig' | 'animate' | 'export'

export interface CreateForm {
  source: Source
  prompt: string
  /** The picture model (unset = Automatic) and its settings. */
  imageRecipeId?: string
  imageParams?: ImageParams
  /** Pictures to choose from (1 = straight on to the 3D model). */
  variations: number
  /** The picture the model is made from (an image asset) — the front view. */
  pictureId?: ID
  /** The other views for a multi-view model (left / back / right; the front is `pictureId`), and where they came from. */
  views?: Views
  viewsFrom?: string
  mesh: MeshModel
  /** Each 3D model's own settings (only what differs from its defaults). */
  meshParams: Partial<Record<MeshModel, Record<string, unknown>>>
}

export interface ViewSettings {
  mode: ViewMode
  lighting: Lighting
  wire: boolean
  grid: boolean
  shadow: boolean
  turntable: boolean
}

interface ThreeState {
  form: CreateForm
  view: ViewSettings
  tab: InspectorTab
  /** The text → animation model, the text model it uses, and each AI motion model's own settings (what differs from its defaults). */
  motion: { model: MotionModelId; llm?: LlmChoice; speed: number; seconds?: number; params?: Partial<Record<MotionModelId, Record<string, unknown>>> }
  /** The skeleton picked per model asset (until it's rigged). */
  rigs: Record<ID, RigType>
  /** "Rebuild the mesh" settings (only what differs from the recipe's defaults). */
  cleanParams: Record<string, unknown>
  /** "Make a mesh" settings (only what differs from the recipe's defaults). */
  splatMeshParams: Record<string, unknown>
  setForm: (patch: Partial<CreateForm>) => void
  setMeshParams: (mesh: MeshModel, patch: Record<string, unknown>) => void
  resetMeshParams: (mesh: MeshModel) => void
  setView: (patch: Partial<ViewSettings>) => void
  setTab: (tab: InspectorTab) => void
  setMotion: (patch: Partial<ThreeState['motion']>) => void
  setRig: (id: ID, rig: RigType) => void
  setCleanParams: (patch: Record<string, unknown> | null) => void
  setSplatMeshParams: (patch: Record<string, unknown>) => void
}

const KEY = 'stitch.three.studio'

const DEFAULTS: Pick<ThreeState, 'form' | 'view' | 'tab' | 'motion' | 'rigs' | 'cleanParams' | 'splatMeshParams'> = {
  form: { source: 'text', prompt: '', variations: 1, mesh: 'trellis2', meshParams: {} },
  view: { mode: 'textured', lighting: 'studio', wire: false, grid: true, shadow: true, turntable: false },
  tab: 'model',
  motion: { model: 'library', speed: 1 },
  rigs: {},
  cleanParams: {},
  splatMeshParams: {}
}

function load(): typeof DEFAULTS {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<typeof DEFAULTS> | null
    if (!raw) return DEFAULTS
    return {
      form: { ...DEFAULTS.form, ...raw.form, meshParams: { ...raw.form?.meshParams } },
      view: { ...DEFAULTS.view, ...raw.view },
      tab: raw.tab ?? DEFAULTS.tab,
      motion: { ...DEFAULTS.motion, ...raw.motion },
      rigs: { ...raw.rigs },
      cleanParams: { ...raw.cleanParams },
      splatMeshParams: { ...raw.splatMeshParams }
    }
  } catch {
    return DEFAULTS
  }
}

function save(s: ThreeState): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ form: s.form, view: s.view, tab: s.tab, motion: s.motion, rigs: s.rigs, cleanParams: s.cleanParams, splatMeshParams: s.splatMeshParams }))
  } catch {
    // private window / storage off: the form just isn't remembered
  }
}

export const useThree = create<ThreeState>((set, get) => {
  const commit = (patch: Partial<ThreeState>): void => {
    set(patch)
    save(get())
  }
  return {
    ...load(),
    setForm: (patch) => commit({ form: { ...get().form, ...patch } }),
    setMeshParams: (mesh, patch) => {
      const f = get().form
      const cur = { ...f.meshParams[mesh], ...patch }
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete cur[k]
      commit({ form: { ...f, meshParams: { ...f.meshParams, [mesh]: cur } } })
    },
    resetMeshParams: (mesh) => {
      const f = get().form
      const { [mesh]: _drop, ...rest } = f.meshParams
      commit({ form: { ...f, meshParams: rest } })
    },
    setView: (patch) => commit({ view: { ...get().view, ...patch } }),
    setTab: (tab) => commit({ tab }),
    setMotion: (patch) => commit({ motion: { ...get().motion, ...patch } }),
    setRig: (id, rig) => commit({ rigs: { ...get().rigs, [id]: rig } }),
    setCleanParams: (patch) => {
      if (!patch) return commit({ cleanParams: {} })
      const cur = { ...get().cleanParams, ...patch }
      for (const [k, v] of Object.entries(patch)) if (v === undefined) delete cur[k]
      commit({ cleanParams: cur })
    },
    setSplatMeshParams: (patch) => commit({ splatMeshParams: { ...get().splatMeshParams, ...patch } })
  }
})
