// Animation for a rigged model: the skeleton's library of moves (Mesh2Motion, CC0) adapted to the fitted skeleton,
// strung into one take, and text → animation — a text model picking moves from the library, or writing the bones'
// keyframes itself. Every take is a three.js AnimationClip on the skeleton's bone names (exports with the model).
import * as THREE from 'three'
import { rigInfo, type RigType } from '@shared/three-d'
import type { LlmChoice } from '@/lib/llm'
import { askJson } from '@/features/music/engine/llm'
import { loadGlb } from './rigging'

/** A library move: its name as shown, the clip as authored, how long. */
export interface Move {
  name: string
  label: string
  clip: THREE.AnimationClip
  seconds: number
  /** Root motion (the clip moves the whole body: "…RM"). */
  travels: boolean
}

export const moveLabel = (name: string): string =>
  name
    .replace(/_RM$|\sRM$/i, ' (moving)')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase())

/** Every move of a skeleton's library (loaded once), the rest pose left out. */
export async function libraryMoves(type: RigType): Promise<Move[]> {
  const info = rigInfo(type)!
  const files = await Promise.all(info.animations.map((f) => loadGlb(f)))
  const out: Move[] = []
  const seen = new Set<string>()
  for (const f of files) {
    for (const clip of f.animations) {
      if (/^rest[\s_]?pose$/i.test(clip.name) || seen.has(clip.name)) continue
      seen.add(clip.name)
      out.push({ name: clip.name, label: moveLabel(clip.name), clip, seconds: clip.duration, travels: /(_|\s)RM$/i.test(clip.name) })
    }
  }
  return out.sort((a, b) => a.label.localeCompare(b.label))
}

/**
 * A library clip made for this skeleton: rotation tracks as authored; position only for the root (root-motion moves)
 * and the tracking bone (hips / pelvis), scaled to the fitted size and moved by how far the user moved that bone.
 */
export function adaptClip(clip: THREE.AnimationClip, type: RigType, scale: number, rest: { template: Map<string, THREE.Vector3>; now: Map<string, THREE.Vector3> }): THREE.AnimationClip {
  const tracking = (rigInfo(type)?.trackingBone ?? 'hips').toLowerCase()
  const travels = /(_|\s)RM$/i.test(clip.name)
  const tracks: THREE.KeyframeTrack[] = []
  for (const t of clip.tracks) {
    const [node, prop] = splitTrack(t.name)
    const lower = node.toLowerCase()
    if (prop === 'quaternion') {
      tracks.push(t.clone())
      continue
    }
    if (prop !== 'position') continue
    const isTracking = lower.includes(tracking)
    if (!isTracking && !(travels && lower === 'root')) continue
    const c = t.clone()
    const v = c.values
    for (let i = 0; i < v.length; i++) v[i] *= scale
    if (isTracking) {
      // the user moved the hips: keep the motion, around where the hips are now
      const tpl = rest.template.get(node)
      const now = rest.now.get(node)
      if (tpl && now) {
        const k = tpl.y !== 0 ? now.y / tpl.y : 1
        for (let i = 0; i < v.length; i += 3) {
          v[i] = now.x + (v[i] - tpl.x) * k
          v[i + 1] = now.y + (v[i + 1] - tpl.y) * k
          v[i + 2] = now.z + (v[i + 2] - tpl.z) * k
        }
      }
    }
    tracks.push(c)
  }
  return new THREE.AnimationClip(clip.name, clip.duration, tracks)
}

function splitTrack(name: string): [string, string] {
  const i = name.lastIndexOf('.')
  return [name.slice(0, i), name.slice(i + 1)]
}

export interface TakePart {
  move: string
  /** Times through (default 1). */
  repeat?: number
  /** Playback speed (default 1). */
  speed?: number
}

/**
 * Moves one after another as a single clip: each played `repeat` times at its speed, the joins blended over `blend`
 * seconds (the next move starts from where the last one ended — no pop).
 */
export function stringMoves(parts: { clip: THREE.AnimationClip; repeat: number; speed: number }[], name: string, blend = 0.25): THREE.AnimationClip {
  const byTrack = new Map<string, { times: number[]; values: number[]; size: number; type: typeof THREE.KeyframeTrack }>()
  let t0 = 0
  parts.forEach((p, n) => {
    const speed = Math.min(4, Math.max(0.1, p.speed || 1))
    const len = p.clip.duration / speed
    for (let r = 0; r < Math.max(1, Math.min(20, Math.round(p.repeat || 1))); r++) {
      const start = t0 + (n > 0 || r > 0 ? blend : 0)
      for (const tr of p.clip.tracks) {
        const size = tr.getValueSize()
        let acc = byTrack.get(tr.name)
        if (!acc) {
          acc = { times: [], values: [], size, type: tr.constructor as typeof THREE.KeyframeTrack }
          byTrack.set(tr.name, acc)
        }
        for (let i = 0; i < tr.times.length; i++) {
          const t = start + tr.times[i] / speed
          if (acc.times.length && t <= acc.times[acc.times.length - 1]) continue
          acc.times.push(t)
          for (let k = 0; k < size; k++) acc.values.push(tr.values[i * size + k])
        }
      }
      t0 = start + len
    }
  })
  const tracks = [...byTrack].map(([trackName, a]) => new a.type(trackName, a.times, a.values))
  return new THREE.AnimationClip(name, t0, tracks)
}

// ─── Text → animation ────────────────────────────────────────────────────────

const PLAN_SYSTEM = `You direct animation for a rigged 3D model. You get the skeleton's library of moves (exact names, seconds) and what the user wants.
Answer with JSON: {"title": short name for the take, "parts": [{"move": exact name from the list, "repeat": 1-8, "speed": 0.5-2}], "loop": true|false}.
Rules:
- Use only names from the list, spelled exactly. 1-8 parts. A cycle (walk, run, idle, swim, fly) repeated reads as one longer action.
- Order matters: start, the action, how it ends. Prefer "(moving)" moves only when they should travel across the ground.
- loop = true for a cycle or idle that should repeat seamlessly; false for a one-off action.`

export async function planFromLibrary(prompt: string, moves: Move[], llm: LlmChoice | undefined): Promise<{ title: string; parts: TakePart[]; loop: boolean }> {
  const list = moves.map((m) => `${m.name} (${m.seconds.toFixed(1)} s)`).join('\n')
  const res = await askJson<{ title?: string; parts?: { move?: string; repeat?: number; speed?: number }[]; loop?: boolean }>({
    system: PLAN_SYSTEM,
    user: `Moves:\n${list}\n\nThe user wants: ${prompt}`,
    maxTokens: 700,
    temperature: 0.4,
    llm
  })
  const byName = new Map(moves.map((m) => [m.name.toLowerCase(), m.name]))
  const fuzzy = (n: string): string | undefined => byName.get(n.toLowerCase()) ?? moves.find((m) => m.label.toLowerCase() === n.toLowerCase() || m.name.toLowerCase().replace(/[\s_]/g, '') === n.toLowerCase().replace(/[\s_]/g, ''))?.name
  const parts = (res?.parts ?? [])
    .map((p) => ({ move: fuzzy(String(p.move ?? '')), repeat: Number(p.repeat) || 1, speed: Number(p.speed) || 1 }))
    .filter((p): p is { move: string; repeat: number; speed: number } => !!p.move)
    .slice(0, 8)
  if (!parts.length) throw new Error('The text model didn’t pick any moves from the library — try describing it differently, or another model.')
  return { title: String(res?.title ?? prompt).slice(0, 60), parts, loop: res?.loop !== false }
}

const KEY_SYSTEM = `You are an animator writing keyframes for a rigged 3D model's skeleton. Rotations are Euler angles in degrees (x, y, z) RELATIVE to each bone's rest pose, in the bone's own local axes; small values (5-60°) look natural. The model faces +Z, +Y is up, its left is +X.
Answer with JSON: {"title": short name, "seconds": 1-10, "loop": true|false, "bones": [{"bone": exact bone name, "keys": [{"t": seconds, "rot": [x, y, z]}]}], "root": [{"t": seconds, "move": [x, y, z] in model heights}]}.
Rules: only bone names from the list; first and last keys at t=0 and t=seconds (equal for a loop); 2-12 keys per bone; animate only the bones the motion needs; "root" is optional travel (e.g. a hop: up 0.15 then back).`

export interface KeyedTake {
  title: string
  seconds: number
  loop: boolean
  bones: { bone: string; keys: { t: number; rot: [number, number, number] }[] }[]
  root?: { t: number; move: [number, number, number] }[]
}

export async function writeKeyframes(prompt: string, bones: THREE.Bone[], llm: LlmChoice | undefined): Promise<KeyedTake> {
  const list = bones.filter((b) => !/(leaf|tip)$/i.test(b.name)).map((b) => `${b.name}${(b.parent as THREE.Bone | null)?.isBone ? ` (child of ${b.parent!.name})` : ' (root)'}`).join('\n')
  const res = await askJson<Partial<KeyedTake>>({ system: KEY_SYSTEM, user: `Bones:\n${list}\n\nAnimate: ${prompt}`, maxTokens: 2600, temperature: 0.5, llm })
  const names = new Set(bones.map((b) => b.name))
  const seconds = Math.min(10, Math.max(0.5, Number(res?.seconds) || 2))
  const num3 = (v: unknown): [number, number, number] => {
    const a = Array.isArray(v) ? v.map(Number) : []
    return [a[0] || 0, a[1] || 0, a[2] || 0]
  }
  const take: KeyedTake = {
    title: String(res?.title ?? prompt).slice(0, 60),
    seconds,
    loop: res?.loop !== false,
    bones: (res?.bones ?? [])
      .filter((b) => b && names.has(String(b.bone)))
      .map((b) => ({ bone: String(b.bone), keys: (b.keys ?? []).map((k) => ({ t: Math.min(seconds, Math.max(0, Number(k.t) || 0)), rot: num3(k.rot) })).sort((x, y) => x.t - y.t) }))
      .filter((b) => b.keys.length),
    root: (res?.root ?? []).map((k) => ({ t: Math.min(seconds, Math.max(0, Number(k.t) || 0)), move: num3(k.move) })).sort((x, y) => x.t - y.t)
  }
  if (!take.bones.length) throw new Error('The text model didn’t write any keyframes the skeleton has — try a clearer description, or another model.')
  return take
}

/** A keyed take as a clip: each key's rotation on top of the bone's rest rotation; root travel in model heights. */
export function keyedClip(take: KeyedTake, bones: THREE.Bone[], height: number): THREE.AnimationClip {
  const byName = new Map(bones.map((b) => [b.name, b]))
  const tracks: THREE.KeyframeTrack[] = []
  const e = new THREE.Euler()
  const q = new THREE.Quaternion()
  for (const b of take.bones) {
    const bone = byName.get(b.bone)
    if (!bone) continue
    const keys = take.loop && b.keys[0].t > 0 ? [{ t: 0, rot: b.keys[b.keys.length - 1].rot }, ...b.keys] : b.keys
    const times: number[] = []
    const values: number[] = []
    for (const k of keys) {
      e.set(THREE.MathUtils.degToRad(k.rot[0]), THREE.MathUtils.degToRad(k.rot[1]), THREE.MathUtils.degToRad(k.rot[2]))
      q.copy(bone.quaternion).multiply(new THREE.Quaternion().setFromEuler(e))
      times.push(k.t)
      values.push(q.x, q.y, q.z, q.w)
    }
    tracks.push(new THREE.QuaternionKeyframeTrack(`${bone.name}.quaternion`, times, values))
  }
  const root = bones[0]
  if (take.root?.length && root) {
    const times: number[] = []
    const values: number[] = []
    for (const k of take.root) {
      times.push(k.t)
      values.push(root.position.x + k.move[0] * height, root.position.y + k.move[1] * height, root.position.z + k.move[2] * height)
    }
    tracks.push(new THREE.VectorKeyframeTrack(`${root.name}.position`, times, values))
  }
  return new THREE.AnimationClip(take.title, take.seconds, tracks)
}
