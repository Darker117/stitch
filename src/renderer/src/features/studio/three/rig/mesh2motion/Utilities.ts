// The few helpers of Mesh2Motion's `Utility` the vendored solvers use (MIT © 2025 Scott Petrovic — see LICENSE-MIT.md).
import { Bone, Vector3, type Object3D } from 'three'

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class Utility {
  static world_position_from_object (object: Object3D): Vector3 {
    const world_position = new Vector3()
    object.getWorldPosition(world_position)
    return world_position
  }

  static direction_between_points (point_1: Vector3, point_2: Vector3): Vector3 {
    return new Vector3().subVectors(point_2, point_1).normalize()
  }

  /** Childless bones named as tips / leaves only orient their parent: they get no vertices. */
  static is_leaf_bone (bone: Bone): boolean {
    if (bone.children.length > 0) return false
    const name = bone.name.toLowerCase()
    return name.includes('leaf') || name.includes('tip')
  }

  /** Halfway between a bone's joint and its first child's (its own position when childless). */
  static bone_midpoint_to_child (bone: Bone): Vector3 {
    const bone_position = Utility.world_position_from_object(bone)
    if (bone.children.length === 0) return bone_position.clone()
    const child_position = Utility.world_position_from_object(bone.children[0])
    return new Vector3().lerpVectors(bone_position, child_position, 0.5)
  }

  static bone_list_from_hierarchy (bone_hierarchy: Object3D): Bone[] {
    const bones: Bone[] = []
    bone_hierarchy?.traverse((b: Object3D) => {
      if (b instanceof Bone) bones.push(b)
    })
    return bones
  }
}
