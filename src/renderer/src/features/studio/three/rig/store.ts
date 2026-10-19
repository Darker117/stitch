// The rig and its takes for the model open in the 3D studio (this session only — a saved rigged / animated model is a
// new library item).
import { create } from 'zustand'
import type * as THREE from 'three'
import type { ID } from '@shared/types'
import type { RigType } from '@shared/three-d'
import type { RigSession } from './rigging'

export interface Bound {
  type: RigType
  root: THREE.Group
  skeleton: THREE.Skeleton
  /** The template → model scale (position keyframes scale by it). */
  scale: number
  /** Each bone's rest position as the template had it (scaled) and as it is now (after the user's edits). */
  template: Map<string, THREE.Vector3>
  now: Map<string, THREE.Vector3>
  /** Each bone's rest rotation (local), for motions made from joint positions (MSFlow). */
  restQ: Map<string, THREE.Quaternion>
  height: number
}

export interface Take {
  id: string
  name: string
  clip: THREE.AnimationClip
  /** How it was made: library moves, AI keyframes, HY-Motion… */
  made: string
  loop: boolean
}

interface RigState {
  /** The model asset this state belongs to. */
  assetId?: ID
  session: RigSession | null
  bound: Bound | null
  takes: Take[]
  playing?: string
  setFor: (assetId: ID | undefined) => void
  set: (patch: Partial<Omit<RigState, 'set' | 'setFor'>>) => void
}

export const useRig = create<RigState>((set, get) => ({
  session: null,
  bound: null,
  takes: [],
  setFor: (assetId) => {
    if (get().assetId === assetId) return
    get().session?.dispose()
    set({ assetId, session: null, bound: null, takes: [], playing: undefined })
  },
  set: (patch) => set(patch)
}))
