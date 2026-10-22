// Long scenes: up to 3 minutes of video made as consecutive clips of up to 15 s. The first clip renders with FastH3 or
// H3 Reference (the user's choice, characters and all); every clip after it is H3 Reference carrying the scene on —
// it starts on the clip before's exact last frame and gets that clip as <Video 1> (its people, place, motion and the
// voices in its soundtrack), plus the characters' sheet pictures and voice samples. The renderer writes every clip's
// request when the scene starts (`lib/long-scene.ts`); main fills in the clip before and its last frame as each one is
// in and, after the last, joins them into one video — each continuation's first frame (the frame before it, again)
// left out — and puts it on the timeline (`services/comfy/scene-jobs.ts`), so a scene finishes with the window closed.
import type { GenRequest, ID } from './types'

export const SEGMENT_MAX = 15
export const SEGMENT_MIN = 2
export const SCENE_MAX = 180
export const SCENE_FPS = 24
/** A continuation starts on the frame its clip before ended on: that one frame is left out when they're joined. */
export const SCENE_TRIM = 1 / SCENE_FPS
/**
 * <Video 1> of a continuation = the clip before's last seconds at a smaller size, not the whole clip: H3 Reference reads a
 * reference video at 2 fps and keeps it at its own size when that's under the canvas, and the whole 15 s clip at 768p more
 * than doubled what it attends over — on a 16 GB RTX 4080 its first step hadn't finished after 18 minutes (measured).
 */
export const REF_TAIL = 5
export const REF_TAIL_HEIGHT = 480

export type SceneStatus = 'rendering' | 'stitching' | 'done' | 'paused' | 'stopped'
export type SegmentStatus = 'waiting' | 'rendering' | 'done' | 'failed' | 'stopped'

export interface SceneSegment {
  index: number
  /** What happens in it (one beat of the scene). */
  beat: string
  seconds: number
  status: SegmentStatus
  /**
   * Clips after the first: the H3 Reference request, written when the scene started; main adds the clip before
   * (`refVideo`) and its last frame (`firstFrame`, and as the first picture when there's no other) when it starts it.
   */
  request?: GenRequest
  jobId?: ID
  /** The clip it made. */
  clipId?: ID
  /** The frame it started on (the clip before's last). */
  frameId?: ID
  /** The clip that frame was taken from (a retry reuses it while that clip stands). */
  frameOf?: ID
  /** The end of the clip before as its <Video 1> (`REF_TAIL`), deleted once this clip is in. */
  refId?: ID
  error?: string
  /** Renders it took (a failed one is tried once more by itself). */
  tries?: number
}

export interface LongScene {
  id: ID
  title: string
  /** The whole scene, in the user's words. */
  prompt: string
  createdAt: number
  updatedAt: number
  timelineId?: ID
  projectId?: ID
  aspect: string
  /** The first clip's model: FastH3 (`h3-fast`) or H3 Reference; every clip after it is H3 Reference. */
  firstRecipeId: string
  /** The first clip as the user set it up (its model's settings, their pictures, a start frame) — Continue remakes it the same way. */
  first?: { params?: Record<string, unknown>; images?: ID[]; firstFrame?: ID }
  characterIds: ID[]
  segments: SceneSegment[]
  status: SceneStatus
  /** Put the joined scene at the end of the timeline when it's done. */
  place: boolean
  /** The joined video. */
  joinedId?: ID
  placed?: boolean
  error?: string
}

/** Clip lengths for a scene of `seconds`: 15 s each, the rest at the end — a rest under 2 s is shared with the clip before. */
export function planSegments(seconds: number): number[] {
  const total = Math.min(SCENE_MAX, Math.max(SEGMENT_MIN, Math.round(seconds * 2) / 2))
  const n = Math.max(1, Math.ceil(total / SEGMENT_MAX - 1e-9))
  const out: number[] = Array(n).fill(SEGMENT_MAX)
  const rest = Math.round((total - SEGMENT_MAX * (n - 1)) * 2) / 2
  out[n - 1] = rest
  if (n > 1 && rest < SEGMENT_MIN) {
    const two = SEGMENT_MAX + rest
    out[n - 2] = Math.round((two / 2) * 2) / 2
    out[n - 1] = Math.round((two - out[n - 2]) * 2) / 2
  }
  return out
}

/** How long the scene is once joined. */
export function joinedSeconds(seconds: number[]): number {
  return Math.max(0, seconds.reduce((a, b) => a + b, 0) - Math.max(0, seconds.length - 1) * SCENE_TRIM)
}

/** mm:ss */
export const clockOf = (s: number): string => {
  const r = Math.max(0, Math.round(s))
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`
}

/** Where a scene is, in a few words ("Clip 4 of 12", "Joining the clips", "Done · 2:59"). */
export function sceneStatusText(s: LongScene): string {
  const n = s.segments.length
  const at = s.segments.findIndex((x) => x.status !== 'done')
  if (s.status === 'done') return `Done · ${clockOf(joinedSeconds(s.segments.map((x) => x.seconds)))}`
  if (s.status === 'stitching') return 'Joining the clips'
  if (s.status === 'stopped') return `Stopped at clip ${Math.max(1, at + 1)} of ${n}`
  if (s.status === 'paused') return `Clip ${at + 1} of ${n} failed${s.error ? ` — ${s.error}` : ''}`
  return `Clip ${at < 0 ? n : at + 1} of ${n}`
}

/** What the continuation clips are told about <Video 1>. */
export const CONTINUE_NOTE =
  '<Video 1> is how the scene so far ends: carry it straight on from its very last frame as one continuous take — the same people, outfits, place, light, camera and voices, no cut and no recap at the start'

/** The system prompt that splits a scene into its clips' beats (`lib/long-scene.ts planBeats`). */
export function beatsSystem(n: number, seconds: number[]): string {
  return [
    `You plan one continuous video scene as ${n} consecutive clips (${seconds.map((s, i) => `clip ${i + 1}: ${s} s`).join(', ')}).`,
    'Each clip carries on exactly where the one before ended — same place unless the story moves there, same people, nothing repeated, no recaps, no cuts back.',
    'For each clip write what happens in its seconds as a full video prompt — as much as it needs, about 80–180 words: the action moment by moment, the camera (shot sizes, angles, moves), and every spoken line in double quotes right after its speaker’s name ("Mira says “…”"), word for word as the scene gives it. A clip may cut between shots when the scene does ("[Shot 1] … [Shot 2] At 00:06.0 the camera cuts to …"); keep every shot and line the scene already describes, in its order. Keep each clip to what fits in its time; the first clip opens the scene and sets the place, the last one lands it.',
    `Answer with JSON only: {"clips": [{"beat": "…"}, …]} — exactly ${n} clips.`
  ].join('\n')
}

/**
 * The ffmpeg filter that joins `clips` in order: every clip scaled / padded to the first one's size at 24 fps, each
 * continuation's first frame (and its sound's first 1/24 s) left out, missing sound as silence. Pure, for tests.
 */
export function joinFilter(clips: { duration?: number; audio: boolean }[], width: number, height: number): string {
  const parts: string[] = []
  const pairs: string[] = []
  clips.forEach((c, i) => {
    const cut = i > 0
    parts.push(`[${i}:v]${cut ? 'trim=start_frame=1,' : ''}setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${SCENE_FPS},format=yuv420p[v${i}]`)
    if (c.audio) parts.push(`[${i}:a]${cut ? `atrim=start=${(1 / SCENE_FPS).toFixed(6)},` : ''}asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`)
    else parts.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${Math.max(0.05, (c.duration ?? 1) - (cut ? 1 / SCENE_FPS : 0)).toFixed(4)}[a${i}]`)
    pairs.push(`[v${i}][a${i}]`)
  })
  return `${parts.join(';')};${pairs.join('')}concat=n=${clips.length}:v=1:a=1[v][a]`
}
