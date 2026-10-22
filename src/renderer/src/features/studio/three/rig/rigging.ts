// Rigging a 3D model with one of Mesh2Motion's skeletons (CC0): the skeleton is fitted to the model (scaled to its
// size, stood on its floor), the user nudges joints into place (mirrored left ↔ right, optionally kept in the middle
// of the mesh), then the skin is bound — Mesh2Motion's solvers (vendored, MIT) give every vertex its bone weights.
// Everything happens in the model's own space: its meshes are baked (transforms applied) into a fresh root.
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { rigInfo, type RigType } from '@shared/three-d'
import SkinningAlgorithm from './mesh2motion/solvers/SkinningAlgorithm'
import { SkeletonType } from './mesh2motion/enums/SkeletonType'

/** A file in the renderer's bundled `mesh2motion/` assets (works served and from the packaged app). */
export function assetUrl(path: string): string {
  return new URL(`mesh2motion/${path}`, document.baseURI).href
}

const gltfCache = new Map<string, Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>>()
export function loadGlb(path: string): Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }> {
  let p = gltfCache.get(path)
  if (!p) {
    p = new GLTFLoader().loadAsync(assetUrl(path)).then((g) => ({ scene: g.scene, animations: g.animations }))
    p.catch(() => gltfCache.delete(path))
    gltfCache.set(path, p)
  }
  return p
}

const SKELETON_TYPE: Record<RigType, SkeletonType> = {
  human: SkeletonType.Human,
  fox: SkeletonType.Fox,
  horse: SkeletonType.Horse,
  bird: SkeletonType.Bird,
  dragon: SkeletonType.Dragon,
  kaiju: SkeletonType.Kaiju,
  spider: SkeletonType.Spider,
  snake: SkeletonType.Snake,
  fish: SkeletonType.Fish
}

/** The template skeleton: the parent of its first bone, cloned (bones keep their names). */
export async function loadArmature(type: RigType): Promise<THREE.Object3D> {
  const info = rigInfo(type)!
  const g = await loadGlb(info.rig)
  let armature: THREE.Object3D | undefined
  g.scene.traverse((o) => {
    if (!armature && (o as THREE.Bone).isBone) armature = o.parent ?? undefined
  })
  if (!armature) throw new Error(`The ${info.name} skeleton has no bones`)
  const copy = armature.clone(true)
  copy.position.set(0, 0, 0)
  copy.updateMatrixWorld(true)
  return copy
}

export const bonesOf = (root: THREE.Object3D): THREE.Bone[] => {
  const out: THREE.Bone[] = []
  root.traverse((o) => (o as THREE.Bone).isBone && out.push(o as THREE.Bone))
  return out
}

/** The side twin of a bone: hand_l ↔ hand_r, L_Arm ↔ R_Arm, left… ↔ right…. */
export function mirrorName(name: string): string | undefined {
  const swaps: [RegExp, string][] = [
    [/_l$/i, '_r'], [/_r$/i, '_l'], [/^l_/i, 'r_'], [/^r_/i, 'l_'],
    [/left/i, 'right'], [/right/i, 'left'], [/\.l$/i, '.r'], [/\.r$/i, '.l'], [/L$/, 'R'], [/R$/, 'L']
  ]
  for (const [re, to] of swaps) {
    if (re.test(name)) {
      const m = name.replace(re, (x) => (x === x.toUpperCase() ? to.toUpperCase() : to))
      return m !== name ? m : undefined
    }
  }
  return undefined
}

/** Words for a bone's name in the joint list: "upperarm_l" → "Upper arm (left)". */
export function boneLabel(name: string): string {
  const side = /(_l|^l_|left|\.l)$/i.test(name) || /^l_/i.test(name) ? ' (left)' : /(_r|^r_|right|\.r)$/i.test(name) || /^r_/i.test(name) ? ' (right)' : ''
  const base = name.replace(/(_l|_r|\.l|\.r)$/i, '').replace(/^(l_|r_)/i, '').replace(/left|right/gi, '').replace(/_+/g, ' ').trim()
  const nice = base.replace(/upperarm/i, 'upper arm').replace(/lowerarm/i, 'forearm').replace(/(\d+)/g, ' $1').replace(/\s+/g, ' ')
  return (nice.charAt(0).toUpperCase() + nice.slice(1) || name) + side
}

interface Baked {
  geometry: THREE.BufferGeometry
  material: THREE.Material | THREE.Material[]
}

export class RigSession {
  /** The model's meshes with their transforms applied, in the rig's space (shown while editing). */
  readonly root = new THREE.Group()
  readonly armature: THREE.Object3D
  readonly bones: THREE.Bone[]
  /** The template's size → the model's: position keyframes of its animations scale by it. */
  scale = 1
  private baked: Baked[] = []
  private readonly helpers = new THREE.Group()
  private joints: THREE.InstancedMesh | null = null
  private lines: THREE.LineSegments | null = null
  /** The template's rest positions (scaled), to measure how far the user moved the tracking bone. */
  readonly templateRest = new Map<string, THREE.Vector3>()
  selected: THREE.Bone | null = null

  constructor(readonly type: RigType, model: THREE.Object3D, armature: THREE.Object3D, accent: THREE.Color) {
    this.armature = armature
    this.bones = bonesOf(armature)
    model.updateMatrixWorld(true)
    const inv = new THREE.Matrix4().copy(model.matrixWorld).invert()
    model.traverse((o) => {
      const m = o as THREE.Mesh
      if (!m.isMesh) return
      // bake the mesh's transform relative to the model root; skinning needs plain, non-indexed-agnostic positions
      const g = m.geometry.clone()
      g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld))
      for (const k of Object.keys(g.attributes)) if (k === 'skinIndex' || k === 'skinWeight') g.deleteAttribute(k)
      this.baked.push({ geometry: g, material: m.material })
    })
    for (const b of this.baked) {
      const mesh = new THREE.Mesh(b.geometry, b.material)
      mesh.castShadow = true
      this.root.add(mesh)
    }
    this.root.add(armature)
    this.helpers.renderOrder = 999
    this.root.add(this.helpers)
    this.fit()
    this.buildHelpers(accent)
  }

  /** Model bounds in the rig's space. */
  modelBox(): THREE.Box3 {
    const box = new THREE.Box3()
    for (const b of this.baked) {
      b.geometry.computeBoundingBox()
      box.union(b.geometry.boundingBox!)
    }
    return box
  }

  private boneBox(): THREE.Box3 {
    this.root.updateMatrixWorld(true)
    const box = new THREE.Box3()
    const p = new THREE.Vector3()
    for (const b of this.bones) box.expandByPoint(b.getWorldPosition(p))
    return box
  }

  /** Scale the template to the model and stand it on the model's floor, centred. */
  fit(): void {
    const model = this.modelBox()
    // undo any earlier fit: back to the template's own size
    for (const b of this.bones) b.position.multiplyScalar(1 / this.scale)
    this.scale = 1
    this.armature.position.set(0, 0, 0)
    const bones = this.boneBox()
    const ms = model.getSize(new THREE.Vector3())
    const bs = bones.getSize(new THREE.Vector3())
    const lying = this.type === 'snake' || this.type === 'fish'
    const four = this.type === 'fox' || this.type === 'horse' || this.type === 'dragon' || this.type === 'spider'
    const byY = ms.y / Math.max(bs.y, 1e-4)
    const byZ = ms.z / Math.max(bs.z, 1e-4)
    // bones sit inside the skin: a little smaller than the model's outline
    const s = (lying ? byZ : four ? (byY + byZ) / 2 : byY) * 0.94
    for (const b of this.bones) b.position.multiplyScalar(s)
    this.scale = s
    const nb = this.boneBox()
    const mc = model.getCenter(new THREE.Vector3())
    const bc = nb.getCenter(new THREE.Vector3())
    this.armature.position.set(mc.x - bc.x, model.min.y - nb.min.y + ms.y * (lying ? 0.5 : 0.015) - (lying ? (nb.max.y - nb.min.y) / 2 : 0), mc.z - bc.z)
    this.root.updateMatrixWorld(true)
    this.templateRest.clear()
    for (const b of this.bones) this.templateRest.set(b.name, b.position.clone())
    this.refresh()
  }

  private buildHelpers(accent: THREE.Color): void {
    const size = Math.max(this.modelBox().getSize(new THREE.Vector3()).length() * 0.009, 0.004)
    const joint = new THREE.SphereGeometry(size, 12, 8)
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false, transparent: true })
    this.joints = new THREE.InstancedMesh(joint, mat, this.bones.length)
    this.joints.frustumCulled = false
    this.joints.renderOrder = 1000
    for (let i = 0; i < this.bones.length; i++) this.joints.setColorAt(i, accent)
    this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: accent, depthTest: false, depthWrite: false, transparent: true, opacity: 0.85 }))
    this.lines.frustumCulled = false
    this.lines.renderOrder = 999
    // the viewer's view modes and stats leave the handles alone
    this.joints.userData.stitchHelper = true
    this.lines.userData.stitchHelper = true
    this.helpers.add(this.lines, this.joints)
    this.accent = accent.clone()
    this.refresh()
  }

  private accent = new THREE.Color()

  /** Redraw the joints and bones after a change. */
  refresh(): void {
    this.root.updateMatrixWorld(true)
    if (!this.joints || !this.lines) return
    const inv = new THREE.Matrix4().copy(this.root.matrixWorld).invert()
    const m = new THREE.Matrix4()
    const p = new THREE.Vector3()
    const pts: number[] = []
    this.bones.forEach((b, i) => {
      b.getWorldPosition(p).applyMatrix4(inv)
      m.makeTranslation(p.x, p.y, p.z)
      this.joints!.setMatrixAt(i, m)
      this.joints!.setColorAt(i, b === this.selected ? new THREE.Color(0xffffff) : this.accent)
      const parent = b.parent as THREE.Bone | null
      if (parent?.isBone) {
        const q = parent.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv)
        pts.push(q.x, q.y, q.z, p.x, p.y, p.z)
      }
    })
    this.joints.instanceMatrix.needsUpdate = true
    if (this.joints.instanceColor) this.joints.instanceColor.needsUpdate = true
    this.lines.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3))
  }

  setHelpersVisible(on: boolean): void {
    this.helpers.visible = on
  }

  /** The joint under a screen point (canvas pixels), within `radius` px. */
  pick(camera: THREE.Camera, x: number, y: number, w: number, h: number, radius = 16): THREE.Bone | null {
    this.root.updateMatrixWorld(true)
    let best: THREE.Bone | null = null
    let bestD = radius
    const p = new THREE.Vector3()
    for (const b of this.bones) {
      b.getWorldPosition(p).project(camera)
      if (p.z > 1) continue
      const sx = ((p.x + 1) / 2) * w
      const sy = ((1 - p.y) / 2) * h
      const d = Math.hypot(sx - x, sy - y)
      if (d < bestD) {
        bestD = d
        best = b
      }
    }
    return best
  }

  twin(b: THREE.Bone): THREE.Bone | undefined {
    const n = mirrorName(b.name)
    return n ? this.bones.find((x) => x.name === n) : undefined
  }

  /**
   * Put a joint at a world point. `children` = the bones under it come along (else they stay where they are);
   * `mirror` = its twin on the other side moves to the mirrored spot (across the skeleton's centre line).
   */
  moveJoint(b: THREE.Bone, world: THREE.Vector3, opts: { children: boolean; mirror: boolean }): void {
    const apply = (bone: THREE.Bone, target: THREE.Vector3): void => {
      const kids = opts.children ? [] : (bone.children.filter((c) => (c as THREE.Bone).isBone) as THREE.Bone[]).map((c) => ({ c, w: c.getWorldPosition(new THREE.Vector3()) }))
      const parent = bone.parent!
      bone.position.copy(parent.worldToLocal(target.clone()))
      bone.updateMatrixWorld(true)
      for (const k of kids) {
        k.c.position.copy(bone.worldToLocal(k.w))
        k.c.updateMatrixWorld(true)
      }
    }
    apply(b, world)
    if (opts.mirror) {
      const t = this.twin(b)
      if (t) {
        // mirror across the armature's x = 0 plane
        const local = this.armature.worldToLocal(world.clone())
        local.x = -local.x
        apply(t, this.armature.localToWorld(local))
      }
    }
    this.refresh()
  }

  /**
   * Keep a joint inside the mesh: along the camera ray through it, the middle between where the ray enters and
   * leaves the surface (Mesh2Motion places bones the same way).
   */
  centreInMesh(b: THREE.Bone, camera: THREE.Camera, opts: { children: boolean; mirror: boolean }): boolean {
    this.root.updateMatrixWorld(true)
    const p = b.getWorldPosition(new THREE.Vector3())
    const origin = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
    const dir = p.clone().sub(origin).normalize()
    const ray = new THREE.Raycaster(origin, dir)
    const meshes = this.root.children.filter((c) => (c as THREE.Mesh).isMesh)
    for (const m of meshes) for (const mat of [((m as THREE.Mesh).material as THREE.Material | THREE.Material[])].flat()) mat.side = THREE.DoubleSide
    const hits = ray.intersectObjects(meshes, false)
    if (hits.length < 2) return false
    // the entry / exit pair around the joint (or the first two)
    const dist = origin.distanceTo(p)
    let a = hits[0].distance
    let z = hits[1].distance
    for (let i = 0; i < hits.length - 1; i++) {
      if (hits[i].distance <= dist && hits[i + 1].distance >= dist) {
        a = hits[i].distance
        z = hits[i + 1].distance
        break
      }
    }
    this.moveJoint(b, origin.clone().addScaledVector(dir, (a + z) / 2), opts)
    return true
  }

  /** Turn the model about its vertical axis (the skeleton's front is +Z). */
  turnModel(deg: number): void {
    const r = new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(deg))
    const box = this.modelBox()
    const c = box.getCenter(new THREE.Vector3())
    const t = new THREE.Matrix4().makeTranslation(-c.x, 0, -c.z)
    const back = new THREE.Matrix4().makeTranslation(c.x, 0, c.z)
    const m = new THREE.Matrix4().multiplyMatrices(back, r).multiply(t)
    for (const b of this.baked) b.geometry.applyMatrix4(m)
    this.refresh()
  }

  vertexCount(): number {
    return this.baked.reduce((n, b) => n + (b.geometry.getAttribute('position')?.count ?? 0), 0)
  }

  /**
   * Bind: every vertex gets its bone weights (Mesh2Motion's solvers: nearest bone segment, boundary smoothing, limb /
   * hand / head corrections), and the model becomes skinned meshes on this skeleton. Returns the new root.
   */
  async bind(): Promise<{ root: THREE.Group; skeleton: THREE.Skeleton }> {
    // the solvers read bone positions in world space: measure on a copy of the skeleton at the origin
    const measure = new THREE.Group()
    const arm = this.armature.clone(true)
    measure.add(arm)
    measure.updateMatrixWorld(true)
    const firstBone = bonesOf(arm)[0]
    const solver = new SkinningAlgorithm(firstBone.parent && (firstBone.parent as THREE.Bone).isBone ? firstBone.parent : firstBone, SKELETON_TYPE[this.type])
    solver.set_arm_plane_correction_enabled(this.type === 'human')
    const out = new THREE.Group()
    out.name = `${rigInfo(this.type)?.name ?? 'Rigged'} model`
    const finalArm = this.armature.clone(true)
    out.add(finalArm)
    out.updateMatrixWorld(true)
    const skeleton = new THREE.Skeleton(bonesOf(finalArm))
    for (const b of this.baked) {
      await new Promise((r) => setTimeout(r, 0))
      const geometry = b.geometry.clone()
      solver.set_geometry(geometry)
      const [indices, weights] = solver.calculate_indexes_and_weights()
      geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(indices, 4))
      geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4))
      const mesh = new THREE.SkinnedMesh(geometry, b.material)
      mesh.castShadow = true
      out.add(mesh)
      out.updateMatrixWorld(true)
      mesh.bind(skeleton)
    }
    return { root: out, skeleton }
  }

  dispose(): void {
    this.helpers.traverse((o) => {
      const m = o as THREE.Mesh
      m.geometry?.dispose()
      ;(m.material as THREE.Material | undefined)?.dispose?.()
    })
    for (const b of this.baked) b.geometry.dispose()
  }
}
