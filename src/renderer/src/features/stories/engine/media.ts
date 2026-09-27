// See / Animate / Narrate for story turns, and Send to Studio.
// Stills and clips are planned by the scene director (`director.ts`): the place the story is in right
// now, the camera, who stands where facing which way (→ angle-matched character references), the exact
// lines. Prompts are written in the format of the model that actually runs (`lib/prompt-format.ts`).
import { nanoid } from 'nanoid'
import type { Adventure, Asset, Character, GenJob, GenRequest, ID, RecipeInfo, SheetSlot, ShotLine, StoryAction, StoryShot, Timeline, TimelineClip, TimelineTrack } from '@shared/types'
import { invoke } from '@/lib/api'
import { animateScene, characterRefs, clipPath, loraInfo, lorasFor, resolveSceneRecipe, sceneImageRequest, type LoraInfo } from '@/lib/characters'
import { buildPrompt, negativeFor, promptFormat, type FormatInfo, type PromptParts, type PromptSubject } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { bubbleLayers, bubblesOn, COMIC_STYLE, storyLines } from './bubbles'
import { cardMatches } from './context'
import { clampClip, estimateTimings, speakLines, storyPeople, type SpokenLines } from './dialogue'
import { cameraWords, currentPlace, keepShot, momentOf, notePeople, placeRefFor, planShot, recentStory, rememberPlaceStill, updateFresh } from './director'
import { isPlayerAction, playerLine } from './text'
import { castNarration } from './voices'

/** Linked Stitch characters whose cards are mentioned in `text`. */
export function charactersIn(adv: Adventure, text: string): Character[] {
  const out: Character[] = []
  for (const card of adv.cards) {
    if (!card.characterId || !cardMatches(card, text)) continue
    const c = db.get('characters', card.characterId)
    if (c && !out.some((x) => x.id === c.id)) out.push(c)
  }
  if (adv.player.characterId && adv.player.name && new RegExp(`\\b${adv.player.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) {
    const c = db.get('characters', adv.player.characterId)
    if (c && !out.some((x) => x.id === c.id)) out.push(c)
  }
  return out
}

export const stillAspect = (adv: Pick<Adventure, 'settings'>): string => adv.settings.imageGen?.aspect ?? '16:9'
export const clipAspect = (adv: Pick<Adventure, 'settings'>): string => adv.settings.videoGen?.aspect ?? stillAspect(adv)

function ratioOf(aspect: string): number {
  const [w, h] = aspect.split(':').map(Number)
  return w > 0 && h > 0 ? w / h : 16 / 9
}

/** Does an asset have (about) this aspect ratio? */
function fitsAspect(asset: Asset | undefined, aspect: string): boolean {
  if (!asset?.width || !asset.height) return true
  return Math.abs(asset.width / asset.height / ratioOf(aspect) - 1) < 0.04
}

function latest(adv: Adventure): Adventure {
  return db.get('adventures', adv.id) ?? adv
}

// ─── Shot → prompt ───────────────────────────────────────────────────────────

const TAG_FORMATS = new Set(['danbooru', 'pony', 'anima'])

/** 1girl / 1boy / 1other for a subject, from their tags or how they're described. */
function countTag(tags: string[] | undefined, c: Character | undefined, look?: string): string | undefined {
  const own = tags?.find((t) => /^\d\+?(girl|boy|other)s?$/.test(t))
  if (own) return own
  const t = `${c?.appearance ?? ''} ${c?.description ?? ''} ${look ?? ''}`.toLowerCase()
  const fem = /\b(woman|girl|female|lady|she|her|queen|princess|mother|sister|daughter)\b/.test(t)
  const male = /\b(man|boy|male|he|him|his|king|prince|father|brother|son)\b/.test(t)
  return fem && !male ? '1girl' : male && !fem ? '1boy' : undefined
}

/** The player is the camera unless they're in frame: "beside you" → "beside the viewer" (else models paint a second person). */
function unyou(shot: StoryShot, text: string | undefined): string | undefined {
  if (!text || shot.subjects.some((x) => x.player)) return text
  return text.replace(/\byour\b/gi, "the viewer's").replace(/\byou\b/gi, 'the viewer')
}

function subjectParts(shot: StoryShot, format: FormatInfo, refs: boolean): PromptSubject[] {
  const tagFormat = TAG_FORMATS.has(format.format)
  return shot.subjects.map((s) => {
    const c = s.characterId ? db.get('characters', s.characterId) : undefined
    const referenced = refs && !!c && characterRefs(c, 1).length > 0
    const tags = tagFormat ? (s.tags?.length ? s.tags : c?.appearanceTags) : undefined
    return {
      name: s.name,
      // Looks in words only when no reference picture shows them.
      look: referenced ? undefined : (c?.appearance || s.look),
      tags: tags?.filter((t) => !/^\d\+?(girl|boy|other)s?$/.test(t)),
      count: tagFormat ? countTag(tags, c, s.look) : undefined,
      action: [unyou(shot, s.action), positionWords(s)].filter(Boolean).join(', '),
      expression: s.expression,
      view: s.angle
    }
  })
}

function positionWords(s: StoryShot['subjects'][number]): string {
  const side = s.position === 'center' ? 'in the centre of the frame' : `on the ${s.position} of the frame`
  const facing = s.facing === 'camera' ? 'facing the camera' : s.facing === 'away' ? 'with their back to the camera' : s.facing.startsWith('three-quarter') ? `turned three-quarters toward frame ${s.facing.endsWith('left') ? 'left' : 'right'}` : `in profile facing frame ${s.facing}`
  return `${side}, ${facing}`
}

function shotParts(shot: StoryShot, format: FormatInfo, opts: { refs: boolean; trigger?: string; clip?: boolean }): PromptParts {
  const lighting = [shot.time, shot.lighting, shot.weather].filter(Boolean).join(', ')
  return {
    subjects: subjectParts(shot, format, opts.refs),
    setting: `${shot.location.name} — ${unyou(shot, shot.location.description)}`,
    settingTags: shot.location.tags,
    camera: cameraWords(shot, opts.clip),
    lighting: lighting || undefined,
    mood: shot.mood,
    extra: opts.trigger?.trim() || undefined
  }
}

/** A prompt written as comma-separated tags rather than prose. */
function looksLikeTags(p: string): boolean {
  const words = p.split(/\s+/).length
  const commas = (p.match(/,/g) ?? []).length
  return commas / Math.max(1, words) > 0.28 && !/\b(is|are|stands|walks|looks|holds|sits)\b/i.test(p)
}

// Bubbles are lettered by Stitch on top: ask for headroom in camera terms (asking for "empty space" makes some models paint a blank banner).
const HEADROOM = 'Frame the people with generous headroom above them, their heads in the lower two-thirds of the picture. No text, letters, signs with writing or speech bubbles anywhere in the image.'
const BUBBLE_NEGATIVE = 'speech bubble, text, english text, letters, watermark'

/** The still's prompt, in the image model's own format, with the camera and the place always spelled out. */
function stillPrompt(shot: StoryShot, format: FormatInfo, opts: { refs: boolean; trigger?: string; bubbles: boolean; absent?: string[] }): string {
  const parts = shotParts(shot, format, opts)
  let prompt: string
  const planned = shot.prompt?.trim()
  // Tag models get tags assembled from the plan; prose models the director's own prompt (when it is
  // prose), anchored so the camera and the place are always in it.
  // …unless it paints people who aren't in the moment, or parrots the format guide back.
  const strays = (opts.absent ?? []).some((n) => n.length > 1 && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(planned ?? ''))
  const parroted = /\b(the image model|reference images?|image \d|<image\d>)\b/i.test(planned ?? '')
  if (TAG_FORMATS.has(format.format) || !planned || planned.split(/\s+/).length < 10 || looksLikeTags(planned) || /\[shot\s*\d/i.test(planned) || strays || parroted) {
    prompt = buildPrompt(format, parts)
  } else {
    prompt = planned.replace(/^(image )?prompt:\s*/i, '').replace(/["“”]([^"“”]{0,80})["“”]/g, '$1')
    prompt = unyou(shot, prompt) ?? prompt
    // Where everyone stands and faces, spelled out: bubble tails and angle references rely on it.
    if (shot.subjects.length) prompt = `${prompt.trim().replace(/[,.]?$/, '.')} Composition: ${shot.subjects.map((x) => `${x.name} ${positionWords(x)}`).join('; ')}.`
    const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []
    const low = prompt.toLowerCase()
    if (!new RegExp(`\\b${shot.camera.shot.split(' ')[0]}`, 'i').test(prompt) || (shot.camera.view !== 'third-person' && !/pov|point of view|shoulder/i.test(prompt))) prompt = `${cameraWords(shot)[0].toUpperCase()}${cameraWords(shot).slice(1)}. ${prompt}`
    if (!words(shot.location.name).some((w) => low.includes(w))) prompt = `${prompt.replace(/\s*$/, '')} Setting: ${shot.location.name} — ${shot.location.description}.`
    if (opts.trigger?.trim()) prompt = `${prompt.trim().replace(/[,.]?$/, ',')} ${opts.trigger.trim()}`
  }
  if (opts.bubbles && shot.lines.length) prompt = TAG_FORMATS.has(format.format) ? prompt : `${prompt.trim()} ${HEADROOM}`
  return prompt
}

/** The clip's prompt for MiniMax H3: a director's shot with the exact lines and the sound bed. */
function clipPrompt(shot: StoryShot, lines: ShotLine[], opts: { trigger?: string; path: 'reference' | 'fast'; tags: string; chained?: boolean }): string {
  const format = promptFormat('h3-fast')
  const parts = shotParts(shot, format, { refs: opts.path === 'reference', trigger: opts.trigger, clip: true })
  // One shot per turn: H3 otherwise likes to cut away when the first frame and the description differ.
  parts.camera = `${parts.camera}. ${opts.chained ? 'One continuous take that carries straight on from the first frame' : 'One continuous take'}, no cuts`
  parts.dialogue = lines.map((l) => ({ speaker: l.player && l.x === undefined ? 'The player, off screen,' : (l.speaker ?? 'Someone off screen'), text: l.text, thought: l.kind === 'thought' }))
  parts.sound = shot.sound
  const body = buildPrompt(format, parts)
  return opts.tags ? `${opts.tags}. ${body}` : body
}

// ─── Planning a turn's shot ──────────────────────────────────────────────────

interface Directed {
  adv: Adventure
  shot: StoryShot
  characters: Character[]
  angles: Record<ID, SheetSlot>
  placeRef?: ID
}

/** Plan (or reuse) the shot for a turn and keep it on the turn and in the scene state. */
async function direct(adv: Adventure, target: StoryAction, opts: { focus?: string; format: FormatInfo; clip?: boolean; reuse?: boolean }): Promise<Directed> {
  let shot = opts.reuse && !opts.focus ? target.shot : undefined
  if (!shot) {
    shot = await planShot({ adv, target, focus: opts.focus, format: opts.format, clip: opts.clip })
    adv = (await keepShot(adv.id, target.id, shot)) ?? adv
    notePeople(adv, shot)
  }
  const characters: Character[] = []
  const angles: Record<ID, SheetSlot> = {}
  for (const s of shot.subjects) {
    const c = s.characterId ? db.get('characters', s.characterId) : undefined
    if (!c || characters.some((x) => x.id === c.id)) continue
    characters.push(c)
    angles[c.id] = s.angle
  }
  return { adv, shot, characters, angles, placeRef: placeRefFor(adv, shot, target) }
}

/** Anime / comic style for this render (auto bubbles, headroom). */
function comicStyle(adv: Adventure, recipe: RecipeInfo | undefined, model: string | undefined, loras: LoraInfo[], trigger?: string, format?: FormatInfo): boolean {
  if (format && TAG_FORMATS.has(format.format)) return true
  const hay = [recipe?.id, recipe?.family, model, trigger, ...loras.flatMap((l) => [l.ref.name, l.base]), ...(adv.tags ?? []), adv.title].filter(Boolean).join(' ')
  return COMIC_STYLE.test(hay) || (recipe?.id === 'anima-t2i')
}

function wantsBubbles(adv: Adventure, comic: boolean): boolean {
  const mode = adv.settings.bubbles ?? 'auto'
  return mode === 'always' || (mode === 'auto' && comic)
}

const STILL_LINES = 4

interface StillPlan {
  req: GenRequest
  shot: StoryShot
  adv: Adventure
  characters: Character[]
}

/**
 * The prompt format of the image model a still for this turn will most likely run on — Automatic
 * resolved from who the passage names and whether the current place has a still — so the director
 * writes its prompt for that model.
 */
function expectedStillFormat(adv: Adventure, target: StoryAction, loras: LoraInfo[], focus?: string): FormatInfo {
  const s = adv.settings
  const moment = momentOf(adv, target)
  const guess = charactersIn(adv, `${moment.text}\n${recentStory(adv, target, 2)}\n${focus ?? ''}`)
  const here = currentPlace(adv)
  const people = guess.some((c) => characterRefs(c, 1).length > 0)
  const place = !!here && !!placeRefFor(adv, { location: here, change: 'same' }, target)
  const pre = resolveSceneRecipe({ recipeId: s.imageRecipeId, refs: people || place, placeOnly: !people, loras, model: s.imageGen?.model })
  return promptFormat(pre.recipe?.id, pre.model, { refs: pre.refs })
}

/** Plan a still for a turn and build its request (not submitted). */
async function planStill(adv: Adventure, target: StoryAction, opts: { focus?: string; aspect: string; origin?: GenRequest['origin']; reuse?: boolean }): Promise<StillPlan> {
  const s = adv.settings
  const loras = await loraInfo(s.imageGen?.loras)
  // Resolve Automatic before planning so the director writes for the model that will run.
  const d = await direct(adv, target, { focus: opts.focus, format: expectedStillFormat(adv, target, loras, opts.focus), reuse: opts.reuse })
  // Now with who's really in frame and whether the place has a still.
  const people = d.characters.some((c) => characterRefs(c, 1).length > 0)
  const run = resolveSceneRecipe({ recipeId: s.imageRecipeId, refs: people || !!d.placeRef, placeOnly: !people, loras, model: s.imageGen?.model })
  const format = promptFormat(run.recipe?.id, run.model, { refs: run.refs })
  const comic = comicStyle(d.adv, run.recipe, run.model, loras, s.imageGen?.trigger, format)
  const bubbles = wantsBubbles(d.adv, comic)
  const lines = d.shot.lines.slice(0, STILL_LINES)
  const absent = storyPeople(d.adv)
    .filter((p) => !p.player && !d.shot.subjects.some((x) => x.name === p.name))
    .map((p) => p.name)
  const prompt = stillPrompt(d.shot, format, { refs: run.refs, trigger: s.imageGen?.trigger, bubbles, absent })
  const negative = [negativeFor(format), bubbles && d.shot.lines.length ? BUBBLE_NEGATIVE : ''].filter(Boolean).join(', ') || undefined
  const req = sceneImageRequest({
    prompt,
    characters: d.characters,
    angles: d.angles,
    placeRef: run.refs ? d.placeRef : undefined,
    aspect: opts.aspect,
    origin: opts.origin,
    projectId: adv.projectId,
    recipeId: run.recipe?.id,
    extraParams: run.auto ? undefined : { model: s.imageGen?.model },
    loras: lorasFor(run.recipe, loras),
    negative,
    formatted: true,
    meta: { storyLines: lines, storyLocation: d.shot.location.id, storyBubbles: comic, storyFormat: format.format }
  })
  return { req, shot: d.shot, adv: d.adv, characters: d.characters }
}

/** Render a still for a turn. The image attaches to the action when it finishes. */
export async function seeAction(adv: Adventure, target: StoryAction, focus?: string): Promise<GenJob[]> {
  const plan = await planStill(adv, target, { focus, aspect: stillAspect(adv), origin: { type: 'adventure', id: adv.id, sub: target.id } })
  plan.req.label = `See · ${adv.title}`.slice(0, 60)
  const jobs = await useGen.getState().submit(plan.req)
  // The first still in a place becomes its look for later visits.
  if (jobs[0]) {
    void waitForJob(jobs[0].id).then((done) => {
      if (done.status === 'done' && done.outputs[0]) void rememberPlaceStill(adv.id, plan.shot.location.id, done.outputs[0])
    })
  }
  return jobs
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/** The clip this one continues: the latest clip a few turns back, if it was in the same place (and aspect). */
function previousClip(adv: Adventure, target: StoryAction, shot: StoryShot, aspect: string): Asset | undefined {
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  for (const a of adv.actions.slice(Math.max(0, idx - 6), Math.max(0, idx)).reverse()) {
    const m = [...(a.media ?? [])].reverse().find((x) => x.kind === 'video')
    if (!m) continue
    const asset = db.get('assets', m.assetId)
    return asset && asset.params?.storyLocation === shot.location.id && fitsAspect(asset, aspect) ? asset : undefined
  }
  return undefined
}

/** Animate a turn: the shot's place, camera and people, its exact lines in the speakers' voices, continuing the last clip. */
export async function animateAction(adv: Adventure, target: StoryAction, onStage?: (stage: 'keyframe' | 'video', job: GenJob) => void): Promise<GenJob> {
  adv = latest(adv)
  target = adv.actions.find((a) => a.id === target.id) ?? target
  const s = adv.settings
  const aspect = clipAspect(adv)
  const vloras = await loraInfo(s.videoGen?.loras)
  // Reuse this turn's plan (a still was just planned for it), else plan now.
  // The director writes the keyframe's image prompt; the H3 prompt is assembled from the plan.
  const iloras = await loraInfo(s.imageGen?.loras)
  const d = await direct(adv, target, { format: expectedStillFormat(adv, target, iloras), clip: true, reuse: true })
  adv = d.adv
  const shot = d.shot
  const path = clipPath({ videoRecipeId: s.videoRecipeId, characters: d.characters })
  const video = useGen.getState().recipes.find((r) => r.id === (path === 'reference' ? 'h3-reference' : 'h3-fast'))
  const comic = comicStyle(adv, video, s.videoGen?.model, vloras, s.videoGen?.trigger)

  // Continuity: same place, straight on from the last clip → start on its last frame.
  const prev = s.videoGen?.continuity !== false && shot.change === 'same' && shot.continuous ? previousClip(adv, target, shot, aspect) : undefined
  let firstFrame: string | undefined
  if (prev) firstFrame = await invoke('editor:lastFrame', prev.id).catch((err) => (console.warn('[stories] no last frame, starting fresh', err), undefined))

  // The exact lines, spoken in each speaker's voice and anchored from the first frame.
  let spoken: SpokenLines | null = null
  let lines = shot.lines
  let duration = s.videoGen?.duration ?? 5
  if (lines.length) {
    if (s.videoGen?.voices !== false && lines.some((l) => l.kind === 'speech')) {
      const byName = new Map(shot.subjects.map((x) => [x.name, x]))
      spoken = await speakLines(adv, lines, { delivery: (l) => (l.speaker ? byName.get(l.speaker)?.expression : undefined) }).catch((err) => {
        console.warn('[stories] dialogue voices unavailable, lines stay in the prompt', err)
        return null
      })
    }
    // The clip lasts as long as its lines (2–15 s); without lines the Clip length setting applies.
    const timed = spoken ?? estimateTimings(lines)
    lines = timed.lines
    duration = clampClip(timed.duration)
  }

  // FastH3 without continuity animates a keyframe: the turn's still when it fits the clip, else a fresh one from the plan.
  let keyframeAssetId: ID | undefined
  let keyframeRequest: GenRequest | undefined
  if (path === 'fast' && !firstFrame) {
    const still = [...(target.media ?? [])].reverse().find((m) => m.kind === 'image' && fitsAspect(db.get('assets', m.assetId), aspect))
    if (still) keyframeAssetId = still.assetId
    else keyframeRequest = (await planStill(adv, target, { aspect, reuse: true })).req
  }
  const speakers = [...new Set(lines.map((l) => l.characterId).filter((x): x is ID => !!x))]
  try {
    return await animateScene({
      prompt: '',
      promptFor: (p, tags) => clipPrompt(shot, lines, { trigger: s.videoGen?.trigger, path: p, tags, chained: !!firstFrame }),
      characters: d.characters,
      angles: d.angles,
      placeRef: d.placeRef,
      keyframeAssetId,
      keyframeRequest,
      firstFrame,
      voiceGuide: spoken?.asset.id,
      voiceIds: speakers,
      refVideo: s.videoGen?.refClip && prev ? prev.id : undefined,
      aspect,
      duration,
      origin: { type: 'adventure', id: adv.id, sub: target.id },
      projectId: adv.projectId,
      onStage,
      videoRecipeId: s.videoRecipeId,
      videoParams: { model: s.videoGen?.model },
      loras: lorasFor(video, vloras),
      meta: { storyLines: lines, storyLocation: shot.location.id, storyBubbles: comic, ...(firstFrame && prev ? { chainedFrom: prev.id } : {}) }
    })
  } finally {
    if (spoken) void invoke('assets:delete', spoken.asset.id, true).catch(() => {})
  }
}

/**
 * Speak a turn aloud and attach the clip: the narrator's voice, with quoted
 * dialogue of voiced characters in the story in their own voices.
 */
export async function narrateAction(adv: Adventure, target: StoryAction): Promise<Asset> {
  const text = isPlayerAction(target) ? playerLine(target.type, target.text) : target.text
  const settings = useSettings.getState().settings
  const voice = adv.settings.narrator ?? { connectorId: settings?.defaultVoice?.connectorId }
  const characters = charactersIn(adv, text)
  const connectorId = voice.connectorId ?? settings?.defaultVoice?.connectorId
  // A character voice that can't speak (connector off, engine missing) falls back to the narrator alone.
  const voiced = await castNarration(adv, target, text, { connectorId, voice }, characters.map((c) => c.id)).catch((err) => {
    console.warn('[stories] character voices failed, narrating plainly', err)
    return null
  })
  const assets = voiced ?? [
    await invoke('voice:speak', {
      connectorId,
      text,
      voice,
      name: `${adv.title} · narration`,
      origin: { type: 'adventure', id: adv.id, sub: target.id },
      projectId: adv.projectId,
      characterIds: characters.map((c) => c.id)
    })
  ]
  // From main's copy: a still or clip landing meanwhile isn't dropped.
  await updateFresh(adv.id, (cur) => ({
    ...cur,
    actions: cur.actions.map((a) =>
      a.id === target.id
        ? { ...a, media: [...(a.media ?? []), ...assets.filter((x) => !(a.media ?? []).some((m) => m.assetId === x.id)).map((x) => ({ assetId: x.id, kind: 'audio' as const, role: 'narrate' as const }))] }
        : a
    )
  }))
  return assets[0]
}

// ─── Send to Studio ──────────────────────────────────────────────────────────

async function durationOf(asset: Asset): Promise<number> {
  if (asset.duration && asset.duration > 0) return asset.duration
  try {
    const p = await invoke('assets:probe', asset.path)
    return p.duration && p.duration > 0 ? p.duration : asset.kind === 'image' ? 4 : 5
  } catch {
    return asset.kind === 'image' ? 4 : 5
  }
}

/** Frame size for a story timeline: 1080 on the short side at the story's aspect. */
function frameFor(aspect: string): { width: number; height: number } {
  const r = ratioOf(aspect)
  const even = (v: number): number => Math.round(v / 2) * 2
  return r >= 1 ? { width: even(1080 * r), height: 1080 } : { width: 1080, height: even(1080 / r) }
}

/** A copy of the still / clip with its speech bubbles burned in (made once, then reused). */
async function withBubbles(adv: Adventure, asset: Asset): Promise<Asset> {
  if (!bubblesOn(adv, asset)) return asset
  const sig = JSON.stringify(storyLines(asset).map((l) => [l.text, l.kind, l.x, l.start, l.end]))
  const have = db.all('assets').find((a) => a.params?.burnedFrom === asset.id && a.params?.bubbleSig === sig)
  if (have) return have
  try {
    const layers = await bubbleLayers(asset)
    if (!layers.length) return asset
    return await invoke('editor:burnIn', asset.id, layers, { name: `${asset.name} · bubbles`, projectId: adv.projectId, params: { bubbleSig: sig } })
  } catch (err) {
    console.warn('[stories] could not burn bubbles in, using the clean media', err)
    return asset
  }
}

/**
 * Build a Studio timeline from the adventure's media: V1 stills (4 s) and videos (their duration),
 * A1 narration aligned to its turn, T1 for titles. Clips chained from the previous one's last frame
 * skip that repeated first frame so they play back-to-back without a jump; bubbles are burned in.
 */
export async function buildTimeline(adv: Adventure): Promise<Timeline> {
  const now = Date.now()
  const V: TimelineTrack = { id: nanoid(8), kind: 'video', name: 'V1', muted: false, locked: false, hidden: false }
  const A: TimelineTrack = { id: nanoid(8), kind: 'audio', name: 'A1', muted: false, locked: false, hidden: false }
  const T: TimelineTrack = { id: nanoid(8), kind: 'text', name: 'T1', muted: false, locked: false, hidden: false }
  const clips: TimelineClip[] = []
  const hasVideo = adv.actions.some((a) => a.media?.some((m) => m.kind === 'video'))
  const { width, height } = frameFor(hasVideo ? clipAspect(adv) : stillAspect(adv))
  let cursor = 0
  let lastVisual: ID | undefined
  for (const a of adv.actions) {
    const media = a.media ?? []
    if (!media.length) continue
    const turnStart = cursor
    let visualEnd = turnStart
    // Prefer an animation over its keyframe still for the same turn.
    const videos = media.filter((m) => m.kind === 'video')
    const visuals = videos.length ? videos : media.filter((m) => m.kind === 'image')
    for (const m of visuals) {
      const asset = db.get('assets', m.assetId)
      if (!asset) continue
      const d = m.kind === 'image' ? 4 : await durationOf(asset)
      // Its first frame is the previous clip's last one: start one frame in.
      const skip = m.kind === 'video' && asset.params?.chainedFrom && asset.params.chainedFrom === lastVisual ? 1 / 24 : 0
      const shown = await withBubbles(adv, asset)
      clips.push({ id: nanoid(8), assetId: shown.id, trackId: V.id, start: visualEnd, in: skip, out: d, volume: 1 })
      visualEnd += d - skip
      lastVisual = asset.id
    }
    let audioEnd = turnStart
    for (const m of media.filter((x) => x.kind === 'audio')) {
      const asset = db.get('assets', m.assetId)
      if (!asset) continue
      const d = await durationOf(asset)
      clips.push({ id: nanoid(8), assetId: asset.id, trackId: A.id, start: audioEnd, in: 0, out: d, volume: 1 })
      audioEnd += d
    }
    cursor = Math.max(visualEnd, audioEnd)
  }
  const tl: Timeline = {
    id: nanoid(10),
    name: adv.title || 'Adventure',
    projectId: adv.projectId,
    width,
    height,
    fps: 30,
    tracks: [V, A, T],
    clips,
    createdAt: now,
    updatedAt: now
  }
  await db.put('timelines', tl)
  return tl
}

