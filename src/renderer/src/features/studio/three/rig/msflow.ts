// MSFlow (LY Corporation's MotionSpaceFlow, through Stitch's own ComfyUI node): the motion comes back as joint positions
// — HumanML3D's 22-joint body, metres, Y up, the person starting at the origin facing +Z with their left at +X — and
// becomes rotations on the fitted Human skeleton, the way the inZOI animation framework's fromJoints does it: each bone
// swings from its parent's pose to point at its next joint (no twist of its own), the pelvis takes its whole
// orientation from the hip line and the spine, and the pelvis travels with the motion, scaled by leg length. Its height
// comes from the feet: the rig's own legs (proportioned unlike the source's) are posed, and the pelvis goes where the
// lowest foot touches the floor whenever the source's does — lifting with jumps. Joints the body doesn't have (fingers,
// the head's tilt) stay as they rest.
import * as THREE from 'three'
import { disposeTree, loadModel } from '../engine/viewer'
import { fileUrl, invoke } from '@/lib/api'
import { motionJob } from './hymotion'
import type { Bound } from './store'

/** HumanML3D's joints, in its order (what the node names its GLB's nodes). */
const JOINTS = ['pelvis', 'left_hip', 'right_hip', 'spine1', 'left_knee', 'right_knee', 'spine2', 'left_ankle', 'right_ankle', 'spine3', 'left_foot', 'right_foot', 'neck', 'left_collar', 'right_collar', 'head', 'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow', 'left_wrist', 'right_wrist']

/** The Human skeleton's bones (Unreal mannequin names) → the joint each starts at. */
const JOINT_OF: Record<string, number> = {
  pelvis: 0, thigh_l: 1, thigh_r: 2, spine_01: 3, calf_l: 4, calf_r: 5, spine_02: 6, foot_l: 7, foot_r: 8, spine_03: 9, ball_l: 10, ball_r: 11,
  neck_01: 12, clavicle_l: 13, clavicle_r: 14, head: 15, upperarm_l: 16, upperarm_r: 17, lowerarm_l: 18, lowerarm_r: 19, hand_l: 20, hand_r: 21
}

/** The bone each one points at (its next joint in the body). */
const AIM: Record<string, string> = {
  spine_01: 'spine_02', spine_02: 'spine_03', spine_03: 'neck_01', neck_01: 'head',
  clavicle_l: 'upperarm_l', upperarm_l: 'lowerarm_l', lowerarm_l: 'hand_l', clavicle_r: 'upperarm_r', upperarm_r: 'lowerarm_r', lowerarm_r: 'hand_r',
  thigh_l: 'calf_l', calf_l: 'foot_l', foot_l: 'ball_l', thigh_r: 'calf_r', calf_r: 'foot_r', foot_r: 'ball_r'
}

/** Joint positions per frame from MSFlow's GLB (a node per joint, its translation animated). */
export function readJoints(clip: THREE.AnimationClip): { frames: THREE.Vector3[][]; fps: number } {
  const byName = new Map(clip.tracks.filter((t) => t.name.endsWith('.position')).map((t) => [t.name.slice(0, -'.position'.length), t]))
  const tracks = JOINTS.map((n) => byName.get(n))
  if (tracks.some((t) => !t)) throw new Error('MSFlow’s file is missing joints')
  const times = tracks[0]!.times
  const count = times.length
  const frames: THREE.Vector3[][] = []
  for (let f = 0; f < count; f++) frames.push(tracks.map((t) => new THREE.Vector3(t!.values[f * 3], t!.values[f * 3 + 1], t!.values[f * 3 + 2])))
  const fps = count > 1 ? Math.round((count - 1) / (times[count - 1] - times[0])) : 20
  return { frames, fps }
}

/** A rotation whose x axis is `left` and y axis `up` (made square to it): a body's facing from two lines. */
function basis(left: THREE.Vector3, up: THREE.Vector3): THREE.Quaternion {
  const l = left.clone().normalize()
  const u = up.clone().sub(l.clone().multiplyScalar(up.dot(l))).normalize()
  const f = new THREE.Vector3().crossVectors(l, u)
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(l, u, f))
}

const isBone = (o: THREE.Object3D | null): o is THREE.Bone => !!(o as THREE.Bone | null)?.isBone

/**
 * How far below level the source's ankle → foot line points when the person stands (measured on MSFlow: 11–14°). The
 * rig's foot → ball line rests steeper (its ball sits higher on the foot), so its feet are aimed relative to standing.
 */
const STANDING_FOOT_PITCH = (12.5 * Math.PI) / 180

/** Joint positions → a clip on the bound Human skeleton (a track for every bone, the pelvis's position too). */
export function jointsToClip(frames: THREE.Vector3[][], fps: number, ctx: Bound, name = 'MSFlow'): THREE.AnimationClip {
  const bones = ctx.skeleton.bones
  const byName = new Map(bones.map((b) => [b.name, b]))
  const missing = Object.keys(JOINT_OF).filter((n) => !byName.has(n))
  if (missing.length) throw new Error(`The skeleton has no ${missing.slice(0, 3).join(', ')} bone — rig the model with the Human skeleton.`)
  if (!frames.length) throw new Error('MSFlow made no frames')

  // the rest pose in the model's own space (its root's), parents before children
  ctx.root.updateMatrixWorld(true)
  const rootInv = ctx.root.matrixWorld.clone().invert()
  const restM = new Map<THREE.Bone, THREE.Matrix4>()
  const topM = new Map<THREE.Bone, THREE.Matrix4>() // the (static) non-bone parent of each top bone
  const order: THREE.Bone[] = []
  const visit = (b: THREE.Bone, parentM: THREE.Matrix4): void => {
    const local = new THREE.Matrix4().compose(ctx.now.get(b.name) ?? b.position, ctx.restQ.get(b.name) ?? b.quaternion, b.scale)
    const m = parentM.clone().multiply(local)
    restM.set(b, m)
    order.push(b)
    for (const c of b.children) if (isBone(c) && byName.get(c.name) === c) visit(c, m)
  }
  for (const b of bones) {
    if (isBone(b.parent) && byName.get(b.parent.name) === b.parent) continue
    const pm = b.parent ? rootInv.clone().multiply(b.parent.matrixWorld) : new THREE.Matrix4()
    topM.set(b, pm)
    visit(b, pm)
  }
  const P = new Map<string, THREE.Vector3>()
  const Q = new Map<THREE.Bone, THREE.Quaternion>()
  for (const [b, m] of restM) {
    const p = new THREE.Vector3()
    const q = new THREE.Quaternion()
    m.decompose(p, q, new THREE.Vector3())
    P.set(b.name, p)
    Q.set(b, q)
  }
  const topQ = new Map([...topM].map(([b, m]) => [b, new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(m))]))
  const at = (n: string): THREE.Vector3 => P.get(n)!

  // sizes: the motion travels scaled by leg length; how high a foot is counts from its lowest (the source) / its rest
  // height standing (the rig), for the ankle and the ball of the foot each
  const f0 = frames[0]
  const srcLeg = (f0[1].distanceTo(f0[4]) + f0[4].distanceTo(f0[7]) + f0[2].distanceTo(f0[5]) + f0[5].distanceTo(f0[8])) / 2
  const rigLeg = (at('thigh_l').distanceTo(at('calf_l')) + at('calf_l').distanceTo(at('foot_l')) + at('thigh_r').distanceTo(at('calf_r')) + at('calf_r').distanceTo(at('foot_r'))) / 2
  const k = srcLeg > 1e-4 ? rigLeg / srcLeg : 1
  let ankleMin = Infinity
  let toeMin = Infinity
  for (const fr of frames) {
    ankleMin = Math.min(ankleMin, fr[7].y, fr[8].y)
    toeMin = Math.min(toeMin, fr[10].y, fr[11].y)
  }
  const srcLift = (fr: THREE.Vector3[]): number => Math.max(0, Math.min(fr[7].y - ankleMin, fr[8].y - ankleMin, fr[10].y - toeMin, fr[11].y - toeMin))
  const FEET: [string, number][] = [
    ['foot_l', at('foot_l').y],
    ['foot_r', at('foot_r').y],
    ['ball_l', at('ball_l').y],
    ['ball_r', at('ball_r').y]
  ]
  const feet = FEET.map(([n]) => byName.get(n)!)
  const hipsRestInv = basis(at('thigh_l').clone().sub(at('thigh_r')), at('spine_02').clone().sub(at('pelvis'))).invert()
  const pelvis = byName.get('pelvis')!
  // the direction each bone rests in, as the source's matching line would point in that pose: the bone's own, except
  // the feet — their heading (toe-out included) with the source's standing pitch
  const restDir = new Map<string, THREE.Vector3>()
  for (const [b, aim] of Object.entries(AIM)) {
    const d = at(aim).clone().sub(at(b))
    if (b === 'foot_l' || b === 'foot_r') {
      const flat = new THREE.Vector3(d.x, 0, d.z)
      if (flat.lengthSq() > 1e-10) d.copy(flat.normalize().multiplyScalar(Math.cos(STANDING_FOOT_PITCH))).setY(-Math.sin(STANDING_FOOT_PITCH))
    }
    restDir.set(b, d)
  }
  const pelvisParentInv = (isBone(pelvis.parent) && restM.get(pelvis.parent) ? restM.get(pelvis.parent)! : topM.get(pelvis) ?? new THREE.Matrix4()).clone().invert()

  const times = new Float32Array(frames.length)
  const quats = new Map(order.map((b) => [b, new Float32Array(frames.length * 4)]))
  const hips = new Float32Array(frames.length * 3)
  const heights = new Float32Array(frames.length)
  const fk = new Map<THREE.Bone, THREE.Matrix4>()
  const local = new THREE.Quaternion()
  const tmp = new THREE.Matrix4()
  const pos = new THREE.Vector3()
  const D = new Map<THREE.Bone, THREE.Quaternion>()
  const W = new Map<THREE.Bone, THREE.Quaternion>()
  const d0 = new THREE.Vector3()
  const dir = new THREE.Vector3()
  const swing = new THREE.Quaternion()
  frames.forEach((fr, f) => {
    times[f] = f / fps
    for (const b of order) {
      const parentD = isBone(b.parent) ? D.get(b.parent) : undefined
      let d: THREE.Quaternion
      if (b.name === 'pelvis') {
        d = basis(fr[1].clone().sub(fr[2]), fr[6].clone().sub(fr[0])).multiply(hipsRestInv)
      } else {
        d = parentD ? parentD.clone() : new THREE.Quaternion()
        const aim = AIM[b.name]
        if (aim) {
          d0.copy(restDir.get(b.name)!).applyQuaternion(d)
          dir.copy(fr[JOINT_OF[aim]]).sub(fr[JOINT_OF[b.name]])
          if (d0.lengthSq() > 1e-12 && dir.lengthSq() > 1e-12) d = swing.setFromUnitVectors(d0.normalize(), dir.normalize()).clone().multiply(d)
        }
      }
      D.set(b, d)
      const w = d.clone().multiply(Q.get(b)!)
      W.set(b, w)
      const parentW = isBone(b.parent) && W.has(b.parent) ? W.get(b.parent)! : topQ.get(b) ?? new THREE.Quaternion()
      local.copy(parentW).invert().multiply(w)
      local.toArray(quats.get(b)!, f * 4)
      // the posed rig (pelvis where it rests), to see how far below the pelvis its feet are in this pose
      tmp.compose(ctx.now.get(b.name) ?? b.position, local, b.scale)
      fk.set(b, (isBone(b.parent) && fk.has(b.parent) ? fk.get(b.parent)! : topM.get(b) ?? new THREE.Matrix4()).clone().multiply(tmp))
    }
    const pelvisY = pos.setFromMatrixPosition(fk.get(pelvis)!).y
    // lowest foot above where it stands, if the pelvis were at y = 0 → the pelvis height that puts it at the source's lift
    let low = Infinity
    feet.forEach((b, i) => (low = Math.min(low, pos.setFromMatrixPosition(fk.get(b)!).y - pelvisY - FEET[i][1])))
    heights[f] = srcLift(fr) * k - low
  })
  const rest = at('pelvis')
  frames.forEach((fr, f) => {
    // a light 3-frame average: which foot is lowest can switch between frames
    const y = (heights[Math.max(0, f - 1)] + heights[f] * 2 + heights[Math.min(frames.length - 1, f + 1)]) / 4
    pos.set(rest.x + (fr[0].x - f0[0].x) * k, y, rest.z + (fr[0].z - f0[0].z) * k).applyMatrix4(pelvisParentInv)
    pos.toArray(hips, f * 3)
  })
  const tracks: THREE.KeyframeTrack[] = order.map((b) => new THREE.QuaternionKeyframeTrack(`${b.name}.quaternion`, times, quats.get(b)!))
  tracks.push(new THREE.VectorKeyframeTrack('pelvis.position', times, hips))
  return new THREE.AnimationClip(name, frames.length > 1 ? (frames.length - 1) / fps : 0, tracks)
}

export async function msflowTake(prompt: string, opts: { seconds?: number; params?: Record<string, unknown>; ctx: Bound; onPhase?: (s: string) => void }): Promise<THREE.AnimationClip> {
  if (opts.ctx.type !== 'human') throw new Error('MSFlow animates people — rig the model with the Human skeleton.')
  const asset = await motionJob(
    { recipeId: 'msflow-motion', params: { ...opts.params, prompt, duration: Math.min(9.8, Math.max(2, opts.seconds ?? 4)) }, label: `MSFlow · ${prompt.slice(0, 40)}`, origin: { type: 'three', id: 'studio', sub: 'motion' } },
    opts.onPhase
  )
  const m = await loadModel(fileUrl(asset.path), 'glb')
  const clip = m.clips[0]
  disposeTree(m.root)
  // the joint file was only a step: the take (and the model saved with it) is what stays
  void invoke('assets:delete', asset.id, true).catch(() => undefined)
  if (!clip) throw new Error('MSFlow’s file has no motion in it')
  const { frames, fps } = readJoints(clip)
  return jointsToClip(frames, fps, opts.ctx, prompt.length > 48 ? `${prompt.slice(0, 46).trimEnd()}…` : prompt)
}
