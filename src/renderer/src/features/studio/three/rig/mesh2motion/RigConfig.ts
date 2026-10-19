// Mesh2Motion's rig table as the vendored solvers read it: each skeleton's position-tracking bone (Stitch keeps the
// table itself in @shared/three-d `RIGS`).
import { RIGS } from '@shared/three-d'
import type { SkeletonType } from './enums/SkeletonType'

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class RigConfig {
  static by_skeleton_type (skeleton_type: SkeletonType): { position_tracking_bone_name: string } | undefined {
    const id = skeleton_type === 'fish' ? 'fish' : skeleton_type
    const rig = RIGS.find((r) => r.id === id)
    return rig ? { position_tracking_bone_name: rig.trackingBone } : undefined
  }
}
