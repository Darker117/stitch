// HY-Motion 1.0 (Tencent, text → human motion) through ComfyUI: Stitch hands the extension a copy of the fitted human
// skeleton with Mixamo's bone names (its retargeter speaks Mixamo), HY-Motion generates the motion and retargets it
// onto that copy, and the clip comes back here with the skeleton's own bone names — a take like any other.
import * as THREE from 'three'
import type { Asset, GenRequest } from '@shared/types'
import { fileUrl, invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { jobStatusText, useGen, waitForJob } from '@/stores/gen'
import { exportModel } from '../engine/export'
import { disposeTree, loadModel } from '../engine/viewer'
import { bonesOf } from './rigging'
import type { Bound } from './store'

const SIDE = { l: 'Left', r: 'Right' } as const
const FINGER = { thumb: 'Thumb', index: 'Index', middle: 'Middle', ring: 'Ring', pinky: 'Pinky' } as const

/** The human skeleton's bone (Unreal mannequin names) → Mixamo's. */
export function mixamoName(bone: string): string | undefined {
  const fixed: Record<string, string> = { pelvis: 'Hips', spine_01: 'Spine', spine_02: 'Spine1', spine_03: 'Spine2', neck_01: 'Neck', head: 'Head', head_leaf: 'HeadTop_End' }
  if (fixed[bone]) return fixed[bone]
  const limb = /^(clavicle|upperarm|lowerarm|hand|thigh|calf|foot|ball|ball_leaf)_(l|r)$/.exec(bone)
  if (limb) {
    const s = SIDE[limb[2] as 'l' | 'r']
    const part = { clavicle: 'Shoulder', upperarm: 'Arm', lowerarm: 'ForeArm', hand: 'Hand', thigh: 'UpLeg', calf: 'Leg', foot: 'Foot', ball: 'ToeBase', ball_leaf: 'Toe_End' }[limb[1]]
    return `${s}${part}`
  }
  const finger = /^(thumb|index|middle|ring|pinky)_0(\d)(?:_leaf)?_(l|r)$/.exec(bone)
  if (finger) return `${SIDE[finger[3] as 'l' | 'r']}Hand${FINGER[finger[1] as keyof typeof FINGER]}${finger[2]}`
  return undefined
}

/** The rigged model as a GLB whose bones carry Mixamo names (renamed only while it's written). */
async function mixamoCopy(root: THREE.Object3D): Promise<Uint8Array> {
  const bones = bonesOf(root)
  const was = bones.map((b) => b.name)
  for (const b of bones) {
    const m = mixamoName(b.name)
    if (m) b.name = `mixamorig:${m}`
  }
  try {
    return await exportModel(root, 'glb', [])
  } finally {
    bones.forEach((b, i) => (b.name = was[i]))
  }
}

/** A clip on the Mixamo-named copy (three.js drops the ':' from node names) → the same clip on the skeleton's own names. */
function backToOwnNames(clip: THREE.AnimationClip, bones: THREE.Bone[]): THREE.AnimationClip {
  const byMixamo = new Map<string, string>()
  for (const b of bones) {
    const m = mixamoName(b.name)
    if (m) byMixamo.set(`mixamorig${m}`.toLowerCase(), b.name)
  }
  const tracks: THREE.KeyframeTrack[] = []
  for (const t of clip.tracks) {
    const dot = t.name.lastIndexOf('.')
    const node = t.name.slice(0, dot).replace(/[:.]/g, '').toLowerCase()
    const prop = t.name.slice(dot + 1)
    const own = byMixamo.get(node)
    if (!own || (prop !== 'quaternion' && !(prop === 'position' && own === 'pelvis'))) continue
    const c = t.clone()
    c.name = `${own}.${prop}`
    if (prop === 'position') {
      // ComfyUI-HY-Motion1 writes the hips as an offset from their rest position (in the parent bone's space): put it
      // back on the rest position — unless the first key already sits there (absolute positions)
      const rest = bones.find((b) => b.name === own)?.position
      const v = c.values
      if (rest && v.length >= 3) {
        const first = new THREE.Vector3(v[0], v[1], v[2])
        if (first.distanceTo(rest) > first.length()) for (let i = 0; i < v.length; i += 3) (v[i] += rest.x), (v[i + 1] += rest.y), (v[i + 2] += rest.z)
      }
    }
    tracks.push(c)
  }
  return new THREE.AnimationClip(clip.name, clip.duration, tracks)
}

/** Runs a text → motion render in the queue, its status line on `onPhase`, and returns the file it made. */
export async function motionJob(req: GenRequest, onPhase?: (s: string) => void): Promise<Asset> {
  const [job] = await useGen.getState().submit(req)
  if (!job) throw new Error('The job didn’t start')
  const off = useGen.subscribe((s) => {
    const j = s.jobs[job.id]
    if (j && (j.status === 'queued' || j.status === 'running')) onPhase?.(jobStatusText(j))
  })
  let done
  try {
    done = await waitForJob(job.id)
  } finally {
    off()
  }
  if (done.status !== 'done' || !done.outputs[0]) throw new Error(done.error ?? 'The motion didn’t finish')
  const asset = db.get('assets', done.outputs[0]) ?? ((await invoke('db:get', 'assets', done.outputs[0])) as Asset | null)
  if (!asset) throw new Error('The motion was made but isn’t in the library')
  return asset
}

export async function hyMotionTake(prompt: string, opts: { lite: boolean; seconds?: number; params?: Record<string, unknown>; ctx: Bound; onPhase?: (s: string) => void }): Promise<THREE.AnimationClip> {
  if (opts.ctx.type !== 'human') throw new Error('HY-Motion animates people — rig the model with the Human skeleton.')
  opts.onPhase?.('Preparing the character…')
  const path = await invoke('assets:tempFile', await mixamoCopy(opts.ctx.root), 'glb')
  const asset = await motionJob(
    {
      recipeId: 'hy-motion',
      params: { ...opts.params, prompt, character: path, model: opts.lite ? 'HY-Motion-1.0-Lite' : 'HY-Motion-1.0', duration: opts.seconds ?? 4 },
      label: `HY-Motion · ${prompt.slice(0, 40)}`,
      origin: { type: 'three', id: 'studio', sub: 'motion' }
    },
    opts.onPhase
  )
  const m = await loadModel(fileUrl(asset.path), 'glb')
  const clip = m.clips[0]
  disposeTree(m.root)
  // the retargeted copy was only a step: the take (and the model saved with it) is what stays
  void invoke('assets:delete', asset.id, true).catch(() => undefined)
  if (!clip) throw new Error('HY-Motion’s file has no animation in it')
  const own = backToOwnNames(clip, opts.ctx.skeleton.bones)
  if (!own.tracks.length) throw new Error('The motion didn’t match the skeleton’s bones')
  own.name = prompt.length > 48 ? `${prompt.slice(0, 46).trimEnd()}…` : prompt
  return own
}
