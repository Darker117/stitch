// Long scenes from the window (`@shared/long-scene`): the text model splits the scene into its clips' beats, every
// clip's request is written up front — the first with the user's model (FastH3 or FastH3 Omni, its characters through
// `animateScene`), every later one FastH3 Omni with the cast's sheet pictures, their voices and <Video 1> (the clip
// before, which main adds with its last frame) — the scene is saved and its first clip started; main carries it on
// (`services/comfy/scene-jobs.ts`) and joins the clips at the end.
import { nanoid } from 'nanoid'
import type { Character, GenRequest, ID, SheetSlot } from '@shared/types'
import { beatsSystem, CONTINUE_NOTE, planSegments, type LongScene, type SceneSegment } from '@shared/long-scene'
import { resolvePersonTags } from '@shared/ref-tags'
import { invoke, parseJsonLoose, streamLlm } from './api'
import { defaultLlm, type LlmChoice } from './llm'
import { animateScene, characterRefs, isRefRecipe, refRecipeId } from './characters'
import { hasVoice, voiceReferences } from './voice-refs'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'

export const FIRST_MODELS = ['h3-fast', 'h3-reference', 'h3-ref2va'] as const

/** The model every clip after the first runs on: the first clip's reference model when it started on one, else FastH3 Omni, else H3 Reference. */
export function nextModel(first?: string): string {
  return refRecipeId(first) ?? 'h3-reference'
}
/** Settings that belong to each clip, not to the scene. */
const OWN = new Set(['prompt', 'images', 'audios', 'firstFrame', 'lastFrame', 'refVideo', 'voiceGuide', 'duration', 'aspect', 'seed', 'sizeFrom'])

export interface LongSceneInput {
  /** The whole scene, in the user's words. */
  prompt: string
  /** How long, in seconds (≤ 3 min). */
  seconds: number
  /** What happens in each clip; unset (or a different count) = the text model writes them. */
  beats?: string[]
  characters: Character[]
  /** The first clip's model: FastH3 or FastH3 Omni. */
  firstRecipeId: string
  aspect: string
  /** The model's own settings (quality, model file, LoRAs…); later clips take the ones FastH3 Omni has. */
  params?: Record<string, unknown>
  /** The user's own pictures for the first clip (and the scene's references). */
  images?: ID[]
  /** The picture the first clip starts on (then no keyframe is painted). */
  firstFrame?: ID
  timelineId?: ID
  projectId?: ID
  title?: string
  /** Put the joined scene on the timeline when it's done (default on with a timeline). */
  place?: boolean
  llm?: LlmChoice
  onStage?: (what: string) => void
}

/** The scene split into `seconds.length` beats by the text model (one sentence per clip without one). */
export async function planBeats(prompt: string, seconds: number[], characters: Character[], llm = defaultLlm()): Promise<string[]> {
  const n = seconds.length
  if (n === 1) return [prompt.trim()]
  if (!llm) return seconds.map((_, i) => (i === 0 ? prompt.trim() : `The scene goes on: ${prompt.trim()}`))
  const people = characters.map((c) => `${c.name}${(c.appearance || c.description).trim() ? ` — ${(c.appearance || c.description).trim().replace(/\s+/g, ' ').slice(0, 200)}` : ''}`)
  const user = `${people.length ? `People in it:\n${people.join('\n')}\n\n` : ''}The scene:\n${prompt.trim()}`
  const r = await streamLlm({ connectorId: llm.connectorId, model: llm.model, system: beatsSystem(n, seconds), messages: [{ role: 'user', content: user }], maxTokens: Math.min(16000, 420 * n + 600), temperature: 0.7, json: true, effort: 'low' }).done
  const j = parseJsonLoose<{ clips?: { beat?: unknown }[] }>(r.text)
  const beats = (j?.clips ?? []).map((c) => (typeof c?.beat === 'string' ? c.beat.trim() : '')).filter(Boolean)
  if (beats.length < n) throw new Error(beats.length ? `The text model wrote ${beats.length} of ${n} clips — try again or write them yourself.` : 'The text model’s plan couldn’t be read — try again or write the clips yourself.')
  return beats.slice(0, n)
}

/** After their face and the portrait: the views that show the most of them, so a continuation sees two sides of everyone. */
const MORE_VIEWS: SheetSlot[] = ['full-body', 'three-quarter-left', 'three-quarter-right', 'profile-left', 'profile-right', 'back']

/** A character's pictures for a continuation: their face first, then other views. */
function scenePictures(c: Character, n: number): ID[] {
  const out = characterRefs(c, n)
  for (const s of MORE_VIEWS) {
    if (out.length >= n) break
    const id = c.sheet[s]
    if (id && !out.includes(id) && db.get('assets', id)) out.push(id)
  }
  return out
}

/** The reference model's own keys among the user's settings (quality, model file, LoRAs, steps…). */
function referenceParams(recipeId: string, params: Record<string, unknown> = {}): Record<string, unknown> {
  const ref = useGen.getState().recipes.find((r) => r.id === recipeId)
  const keys = new Set(ref?.params.map((p) => p.key) ?? [])
  return Object.fromEntries(Object.entries(params).filter(([k, v]) => v !== undefined && keys.has(k) && !OWN.has(k)))
}

/**
 * A clip after the first: the reference model (`nextModel`) carrying the scene on. <Video 1> (the clip before — its sound is <Audio 1>) and
 * the start frame are added by main; here the cast's sheet pictures (two each, nine in all), their voices and the beat.
 */
export function continuationRequest(o: { recipeId: string; beat: string; seconds: number; characters: Character[]; voiceRefs: Record<ID, ID>; images?: ID[]; aspect: string; params?: Record<string, unknown>; label: string; projectId?: ID }): GenRequest {
  const tags: string[] = [CONTINUE_NOTE]
  const images: ID[] = []
  const audios: ID[] = []
  const extra = (o.images ?? []).filter((id) => db.get('assets', id)).slice(0, 4)
  const withRefs = o.characters.filter((c) => characterRefs(c, 1).length)
  const room = 9 - extra.length
  const each = Math.max(1, Math.min(2, Math.floor(room / Math.max(1, withRefs.length))))
  for (const c of withRefs) {
    const refs = scenePictures(c, each).filter((id) => !images.includes(id)).slice(0, Math.max(0, room - images.length))
    if (!refs.length) continue
    const first = images.length + 1
    images.push(...refs)
    tags.push(`${refs.map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${refs.length > 1 ? 'show' : 'is'} ${c.name}`)
  }
  // the clip before's own sound is <Audio 1>; the voices come after it
  for (const c of o.characters) {
    const sample = o.voiceRefs[c.id]
    if (!sample || audios.length >= 3 || audios.includes(sample) || !db.get('assets', sample)) continue
    audios.push(sample)
    tags.push(`${c.name} speaks with the voice of <Audio ${audios.length + 1}>`)
  }
  if (extra.length) {
    const first = images.length + 1
    images.push(...extra)
    tags.push(`${extra.map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${extra.length > 1 ? 'are visual references' : 'is a visual reference'} for the scene`)
  }
  // nothing to reference: main puts the frame it starts on in as the first picture
  if (!images.length) tags.push('<Picture 1> is the frame it starts on')
  return {
    recipeId: o.recipeId,
    params: { ...referenceParams(o.recipeId, o.params), prompt: `${tags.join('. ')}. ${o.beat}`, images, audios, duration: o.seconds, aspect: o.aspect },
    label: o.label,
    projectId: o.projectId,
    characterIds: o.characters.length ? o.characters.map((c) => c.id) : undefined
  }
}

/** Start (or start again) a scene's first clip: the user's model, its characters kept on-model by `animateScene`. */
export async function startFirstClip(scene: LongScene, o: { characters: Character[]; params?: Record<string, unknown>; images?: ID[]; firstFrame?: ID }): Promise<void> {
  const seg = scene.segments[0]
  const origin = { type: 'scene' as const, id: scene.id, sub: '0' }
  const label = `${scene.title} · 1/${scene.segments.length}`
  const own = Object.fromEntries(Object.entries(o.params ?? {}).filter(([k]) => !OWN.has(k) || k === 'sizeFrom'))
  const pictured = o.characters.some((c) => characterRefs(c, 1).length)
  const start = o.firstFrame && db.get('assets', o.firstFrame) ? o.firstFrame : undefined
  db.put('longScenes', { ...scene, status: 'rendering', error: undefined, segments: scene.segments.map((s) => (s.index === 0 ? { ...s, status: 'rendering', error: undefined, tries: (s.tries ?? 0) + 1 } : s)), updatedAt: Date.now() })
  if (o.characters.length && (scene.firstRecipeId === 'h3-fast' || pictured)) {
    // keyframe → clip as one chain in the queue (FastH3), or the sheets as references (FastH3 Omni); the clip reports to main
    void animateScene({
      prompt: seg.beat,
      characters: o.characters,
      duration: seg.seconds,
      aspect: scene.aspect,
      images: o.images,
      origin,
      projectId: scene.projectId,
      videoRecipeId: scene.firstRecipeId,
      videoParams: own,
      autoVoices: true,
      chain: true,
      ...(start ? { keyframeAssetId: start } : {})
    }).catch((err) => db.update('longScenes', scene.id, (s) => ({ ...s, status: 'paused', error: String(err?.message ?? err), updatedAt: Date.now() })))
    return
  }
  const images = (o.images ?? []).filter((id) => db.get('assets', id))
  if (isRefRecipe(scene.firstRecipeId) && !images.length && !start) throw new Error('A reference model needs a picture to start from — add a character with a portrait, or a reference picture.')
  await useGen.getState().submit({
    recipeId: scene.firstRecipeId,
    params: { ...own, prompt: seg.beat, duration: seg.seconds, aspect: scene.aspect, ...(images.length ? { images } : {}), ...(start ? { firstFrame: start } : {}) },
    label,
    origin,
    projectId: scene.projectId
  })
}

/** A title of at most 60 characters, cut at a word. */
function shortTitle(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim()
  if (t.length <= 60) return t
  const cut = t.slice(0, 59)
  const at = cut.lastIndexOf(' ')
  return `${cut.slice(0, at > 30 ? at : 59).replace(/[,;:—–-]+$/, '')}…`
}

/** Plan, write and save a long scene, then start its first clip. Main carries it on from there. */
export async function startLongScene(x: LongSceneInput): Promise<LongScene> {
  const recipes = useGen.getState().recipes
  const first = recipes.find((r) => r.id === x.firstRecipeId)
  const nextId = nextModel(x.firstRecipeId)
  const next = recipes.find((r) => r.id === nextId)
  if (!FIRST_MODELS.includes(x.firstRecipeId as (typeof FIRST_MODELS)[number])) throw new Error('A long scene starts with FastH3, FastH3 Omni or H3 Reference.')
  if (!first?.available) throw new Error(`${first?.name ?? x.firstRecipeId} isn’t installed.`)
  const seconds = planSegments(x.seconds)
  if (seconds.length > 1 && !next?.available) throw new Error('Every clip after the first is made with a reference model — install FastH3 Omni (or H3 Reference) from the Models page.')
  x.onStage?.(seconds.length > 1 && x.beats?.length !== seconds.length ? 'Planning the clips' : 'Starting')
  const people = x.characters
  // @Ren Kuroe → Ren Kuroe: the clips' prompts name people (their pictures are tagged <Picture n> per clip)
  const beats = (x.beats?.length === seconds.length ? x.beats.map((b) => b.trim()) : await planBeats(x.prompt, seconds, x.characters, x.llm)).map((b) => resolvePersonTags(b, people).text)
  x.onStage?.(people.some((c) => hasVoice(c.voice)) ? 'Getting the voices ready' : 'Starting')
  const voiceRefs = seconds.length > 1 && people.length ? await voiceReferences(people, 3).catch(() => ({})) : {}
  const id = nanoid(10)
  const title = shortTitle(x.title?.trim() || x.prompt.trim().split(/[.!?\n]/)[0] || 'Long scene')
  const segments: SceneSegment[] = seconds.map((s, i) => ({
    index: i,
    beat: beats[i],
    seconds: s,
    status: 'waiting',
    ...(i > 0 ? { request: continuationRequest({ recipeId: nextId, beat: beats[i], seconds: s, characters: people, voiceRefs, images: x.images, aspect: x.aspect, params: x.params, label: `${title} · ${i + 1}/${seconds.length}`, projectId: x.projectId }) } : {})
  }))
  const scene: LongScene = {
    id,
    title,
    prompt: x.prompt.trim(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...(x.timelineId ? { timelineId: x.timelineId } : {}),
    ...(x.projectId ? { projectId: x.projectId } : {}),
    aspect: x.aspect,
    firstRecipeId: x.firstRecipeId,
    first: { ...(x.params ? { params: x.params } : {}), ...(x.images?.length ? { images: x.images } : {}), ...(x.firstFrame ? { firstFrame: x.firstFrame } : {}) },
    characterIds: people.map((c) => c.id),
    segments,
    status: 'rendering',
    place: x.place ?? !!x.timelineId
  }
  await db.put('longScenes', scene)
  await startFirstClip(scene, { characters: people, params: x.params, images: x.images, firstFrame: x.firstFrame })
  return db.get('longScenes', id) ?? scene
}

/** Carry on a scene that waits: main remakes the failed clip — or, for the first, this window does (as it was set up). */
export async function continueScene(scene: LongScene): Promise<void> {
  const r = await invoke('scene:continue', scene.id)
  if (!r.first) return
  const now = db.get('longScenes', scene.id) ?? scene
  const characters = now.characterIds.map((id) => db.get('characters', id)).filter((c): c is Character => !!c)
  await startFirstClip(now, { characters, params: now.first?.params, images: now.first?.images, firstFrame: now.first?.firstFrame })
}
