// See / Animate / Narrate for story turns, and Send to Studio.
// Stills and clips are planned by the scene director (`director.ts`): the place the story is in right
// now, the camera, who stands where facing which way (→ angle-matched character references), the exact
// lines. Prompts are written in the format of the model that actually runs (`lib/prompt-format.ts`).
//
// Each of them runs under the story's automation plan (`withStoryRun`, `lib/flows.ts`) — by hand or after
// every turn, without dialogs: the director's text model, the image / video models and the voice engine
// are placed together (renders pinned to the planned ComfyUI), steps that share a GPU take turns, and the
// story's own model is let go for a render only when its GPU is really short (it loads again for the next turn,
// which waits for the render: `withTextTurn`). Automatic stills with no references take the look the plan
// picked for the story (its style, its characters' portraits).
//
// Consistency (`planStill`): a still in the same place carries on from the previous turn's still — image to image
// for a model that paints from words (denoise by how closely the moment follows), the "moment just before"
// reference for an edit model. A model that can't take reference pictures (the story's chosen style, or the
// family its LoRAs need) paints first and the edit model repaints every character from their references — the
// player from their avatar — as the queue's follow-up render (`GenRequest.then`, runs with the page closed).
// Without an edit model, a still of one person close up starts from their picture. Clips start from the turn's still.
import { nanoid } from 'nanoid'
import type { Adventure, Asset, Character, GenJob, GenRequest, ID, RecipeInfo, SheetSlot, ShotLine, StoryAction, StoryShot, Timeline, TimelineClip, TimelineTrack } from '@shared/types'
import { invoke } from '@/lib/api'
import { animateScene, characterRefs, characterRefsFor, clipPath, facesPassRequest, loraFits, loraInfo, lorasFor, pickEditRecipe, resolveSceneRecipe, sceneImageRequest, takesImages, type LoraInfo } from '@/lib/characters'
import type { FlowRun } from '@/lib/flows'
import { buildPrompt, negativeFor, promptFormat, type FormatInfo, type PromptParts, type PromptSubject } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen, waitForChain } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { bubbleLayers, bubblesOn, COMIC_STYLE, storyLines } from './bubbles'
import { cardMatches } from './context'
import { clampClip, estimateTimings, speakLines, storyPeople, type SpokenLines } from './dialogue'
import { cameraWords, currentPlace, keepShot, momentOf, notePeople, placeRefFor, planShot, recentStory, rememberPlaceStill, updateFresh } from './director'
import { characterById, playerCharacter } from './player'
import { isPlayerAction, playerLine } from './text'
import { textOf, withStoryRun } from './story-characters'
import { castNarration } from './voices'

/** Linked Stitch characters whose cards are mentioned in `text`. */
export function charactersIn(adv: Adventure, text: string): Character[] {
  const out: Character[] = []
  for (const card of adv.cards) {
    if (!card.characterId || !cardMatches(card, text)) continue
    const c = db.get('characters', card.characterId)
    if (c && !out.some((x) => x.id === c.id)) out.push(c)
  }
  // The player: their character, or the persona with the profile avatar as its picture (`engine/player.ts`).
  const pc = playerCharacter(adv)
  if (pc && adv.player.name && new RegExp(`\\b${adv.player.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) {
    if (!out.some((x) => x.id === pc.id)) out.push(pc)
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
    const c = characterById(s.characterId)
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
async function direct(adv: Adventure, target: StoryAction, opts: { focus?: string; format: FormatInfo; clip?: boolean; reuse?: boolean; run?: FlowRun }): Promise<Directed> {
  let shot = opts.reuse && !opts.focus ? target.shot : undefined
  if (!shot) {
    const run = opts.run
    const input = { adv, target, focus: opts.focus, format: opts.format, clip: opts.clip }
    // The director's call is a text step of the story's plan (its text model, its turn on a shared GPU).
    shot = run ? await run.step('text', () => planShot({ ...input, llm: textOf(run, adv) })) : await planShot(input)
    adv = (await keepShot(adv.id, target.id, shot)) ?? adv
    notePeople(adv, shot)
  }
  const characters: Character[] = []
  const angles: Record<ID, SheetSlot> = {}
  for (const s of shot.subjects) {
    const c = characterById(s.characterId)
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
function expectedStillFormat(adv: Adventure, target: StoryAction, loras: LoraInfo[], focus?: string, flow?: FlowRun): FormatInfo {
  const moment = momentOf(adv, target)
  const text = `${moment.text}\n${recentStory(adv, target, 2)}\n${focus ?? ''}`
  const guess = charactersIn(adv, text)
  // Told to "you": the player (their character, or the persona with its avatar) is likely in frame.
  const pc = playerCharacter(adv)
  if (pc && /\byou\b/i.test(moment.text) && !guess.some((c) => c.id === pc.id)) guess.push(pc)
  const here = currentPlace(adv)
  const people = guess.some((c) => characterRefs(c, 1).length > 0)
  const place = !!here && !!placeRefFor(adv, { location: here, change: 'same' }, target)
  const pre = stillRecipe(adv, { refs: people || place, placeOnly: !people, people, loras, flow })
  return promptFormat(pre.recipe?.id, pre.model, { refs: pre.refs })
}

/**
 * The recipe a still runs on: the story's choice, else Automatic (`resolveSceneRecipe`). Automatic with no
 * references and no LoRAs pulling elsewhere takes the look the story's plan picked (its style, its
 * characters' portraits), so stills match the characters.
 */
function stillRecipe(adv: Adventure, o: { refs: boolean; placeOnly: boolean; people?: boolean; loras: LoraInfo[]; flow?: FlowRun }): ReturnType<typeof resolveSceneRecipe> & { planned?: boolean; restage?: RecipeInfo } {
  const s = adv.settings
  const r = resolveSceneRecipe({ recipeId: s.imageRecipeId, refs: o.refs, placeOnly: o.placeOnly, loras: o.loras, model: s.imageGen?.model })
  // Automatic with characters, when the story's LoRAs were made for a family the edit model isn't: that family paints
  // (the look the LoRAs give) and the edit model then repaints the characters from their references.
  if (r.auto && r.refs && o.people && s.imageGen?.faces !== false) {
    const known = o.loras.filter((l) => l.base)
    if (known.length && r.recipe && !known.some((l) => loraFits(l, r.recipe))) {
      const t2i = resolveSceneRecipe({ refs: false, loras: o.loras })
      if (t2i.recipe && known.some((l) => loraFits(l, t2i.recipe))) return { ...t2i, restage: r.recipe }
    }
  }
  const pick = o.flow?.image
  const planned = pick ? useGen.getState().recipes.find((x) => x.id === pick.recipeId && x.available) : undefined
  if (r.auto && !r.refs && !o.loras.length && planned && planned.id !== r.recipe?.id) return { recipe: planned, auto: true, refs: false, model: pick?.model, planned: true }
  return r
}

/** The edit model for repaints: the one the story's plan placed, else the best installed. */
function editRecipeFor(flow: FlowRun | undefined): RecipeInfo | undefined {
  const recipes = useGen.getState().recipes
  const planned = flow?.edit ? recipes.find((r) => r.id === flow.edit!.recipeId && r.available && !r.autoNsfw && takesImages(r)) : undefined
  return planned ?? pickEditRecipe(recipes)
}

const takesInit = (r: RecipeInfo | undefined): boolean => !!r?.params.some((p) => p.key === 'initImage')

/**
 * The previous turn's still, when this shot carries on in the same place (and the still has this aspect): what a
 * continuing still grows from. `close` = straight on and framed the same (a small step); `framed` = the same framing.
 */
function previousStill(adv: Adventure, target: StoryAction, shot: StoryShot, aspect: string): { asset: Asset; close: boolean; framed: boolean } | undefined {
  if (adv.settings.imageGen?.continuity === false || shot.change !== 'same') return undefined
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const before = idx >= 0 ? adv.actions.slice(0, idx) : adv.actions
  for (const a of before.slice(-6).reverse()) {
    if (!a.shot) continue
    // The story moved away and back since: no carrying on.
    if (a.shot.location.id !== shot.location.id) return undefined
    const asset = [...(a.media ?? [])]
      .reverse()
      .filter((m) => m.kind === 'image')
      .map((m) => db.get('assets', m.assetId))
      .find((x): x is Asset => !!x && fitsAspect(x, aspect))
    // That turn only has a clip: look one turn further back.
    if (!asset) continue
    const framed = a.shot.camera.shot === shot.camera.shot && a.shot.camera.view === shot.camera.view
    return { asset, close: shot.continuous && framed, framed }
  }
  return undefined
}

/** No edit model to keep someone on-model: a still of one person, close enough, starts from their picture (image to image). */
function portraitInit(shot: StoryShot, aspect: string): ID | undefined {
  if (shot.subjects.length !== 1 || !/close|medium/.test(shot.camera.shot)) return undefined
  const s = shot.subjects[0]
  const c = characterById(s.characterId)
  const a = c ? db.get('assets', characterRefsFor(c, s.angle, 1)[0] ?? '') : undefined
  if (!a?.width || !a.height) return undefined
  // Only a picture of about the still's shape (a square avatar cropped to 16:9 would lose the face).
  const r = a.width / a.height / ratioOf(aspect)
  return r > 0.72 && r < 1.4 ? a.id : undefined
}

const WHERE: Record<StoryShot['subjects'][number]['position'], string> = { left: 'on the left', center: 'in the centre', right: 'on the right' }

/** Plan a still for a turn and build its request (not submitted). */
async function planStill(adv: Adventure, target: StoryAction, opts: { focus?: string; aspect: string; origin?: GenRequest['origin']; reuse?: boolean; flow?: FlowRun }): Promise<StillPlan> {
  const s = adv.settings
  const loras = await loraInfo(s.imageGen?.loras)
  // Resolve Automatic before planning so the director writes for the model that will run.
  const d = await direct(adv, target, { focus: opts.focus, format: expectedStillFormat(adv, target, loras, opts.focus, opts.flow), reuse: opts.reuse, run: opts.flow })
  // Now with who's really in frame and whether the place has a still.
  const pictured = d.characters.filter((c) => characterRefs(c, 1).length > 0)
  const people = pictured.length > 0
  const run = stillRecipe(adv, { refs: people || !!d.placeRef, placeOnly: !people, people, loras, flow: opts.flow })
  // A model that can't take their pictures paints; the edit model then repaints each of them from their references.
  const edit = run.refs ? undefined : (run.restage ?? (people && s.imageGen?.faces !== false && run.recipe && !run.recipe.id.startsWith('phone') ? editRecipeFor(opts.flow) : undefined))
  const prev = previousStill(d.adv, target, d.shot, opts.aspect)
  const format = promptFormat(run.recipe?.id, run.model, { refs: run.refs })
  const comic = comicStyle(d.adv, run.recipe, run.model, loras, s.imageGen?.trigger, format)
  const bubbles = wantsBubbles(d.adv, comic)
  const lines = d.shot.lines.slice(0, STILL_LINES)
  const absent = storyPeople(d.adv)
    .filter((p) => !p.player && !d.shot.subjects.some((x) => x.name === p.name))
    .map((p) => p.name)
  const prompt = stillPrompt(d.shot, format, { refs: run.refs, trigger: s.imageGen?.trigger, bubbles, absent })
  const negative = [negativeFor(format), bubbles && d.shot.lines.length ? BUBBLE_NEGATIVE : ''].filter(Boolean).join(', ') || undefined
  const meta = { storyLines: lines, storyLocation: d.shot.location.id, storyBubbles: comic, storyFormat: format.format }
  // An edit model carrying on straight from the moment before gets that still as the picture to grow from.
  const carry = run.refs && !!prev && d.shot.continuous
  const req = sceneImageRequest({
    prompt,
    characters: d.characters,
    angles: d.angles,
    placeRef: run.refs ? (carry ? prev!.asset.id : d.placeRef) : undefined,
    placeMode: carry ? 'continue' : 'place',
    aspect: opts.aspect,
    origin: opts.origin,
    projectId: adv.projectId,
    recipeId: run.recipe?.id,
    extraParams: run.planned ? (run.model ? { model: run.model } : undefined) : run.auto ? undefined : { model: s.imageGen?.model },
    loras: lorasFor(run.recipe, loras),
    negative,
    formatted: true,
    meta
  })
  // Image to image for a model that paints from words: the previous still when the moment carries on there (a small
  // step keeps more of it), else — with no edit model to repaint them — one person's own picture for a close shot.
  if (!run.refs && takesInit(run.recipe)) {
    const init = prev && (prev.framed || d.shot.continuous) ? { id: prev.asset.id, denoise: prev.close ? 0.58 : 0.7 } : !edit ? ((id) => (id ? { id, denoise: 0.78 } : undefined))(portraitInit(d.shot, opts.aspect)) : undefined
    if (init) req.params = { ...req.params, initImage: init.id, denoise: init.denoise, resizeMode: 'crop' }
  }
  if (edit) {
    const inShot = d.shot.subjects.filter((x) => x.characterId && pictured.some((c) => c.id === x.characterId))
    const where = Object.fromEntries(inShot.map((x) => [x.characterId!, WHERE[x.position]]))
    const doing = Object.fromEntries(inShot.filter((x) => x.action).map((x) => [x.characterId!, unyou(d.shot, x.action)!]))
    const others = d.shot.subjects.filter((x) => !inShot.includes(x)).map((x) => ({ name: x.name, where: WHERE[x.position] }))
    const follow = facesPassRequest({ characters: pictured, edit, aspect: opts.aspect, angles: d.angles, where, doing, others, origin: opts.origin, projectId: adv.projectId, loras: lorasFor(edit, loras), meta })
    // The painting's picture goes first; if the repaint fails the painting stands as the turn's still. Only the
    // repaint counts as the characters' picture.
    if (follow) {
      req.then = { request: follow, into: 'images', fallback: true }
      req.characterIds = undefined
    }
  }
  return { req, shot: d.shot, adv: d.adv, characters: d.characters }
}

/** Render a still for a turn. The image attaches to the action when it finishes. */
export async function seeAction(adv: Adventure, target: StoryAction, focus?: string): Promise<GenJob[]> {
  return withStoryRun({ kind: 'adventures', id: adv.id }, true, async (flow) => {
    const plan = await planStill(adv, target, { focus, aspect: stillAspect(adv), origin: { type: 'adventure', id: adv.id, sub: target.id }, flow })
    plan.req.label = `See · ${adv.title}`.slice(0, 60)
    if (plan.req.then) plan.req.then.request.label = plan.req.label
    // On the planned ComfyUI; the images' turn on a shared GPU lasts until the still is in (its repaint too).
    const jobs = await flow.hold(
      'images',
      () => useGen.getState().submit(flow.pin(plan.req)),
      (j) => (j[0] ? waitForChain(j[0].id) : undefined)
    )
    // The first still in a place becomes its look for later visits.
    if (jobs[0]) {
      void waitForChain(jobs[0].id).then((done) => {
        if (done.status === 'done' && done.outputs[0]) void rememberPlaceStill(adv.id, plan.shot.location.id, done.outputs[0])
      })
    }
    return jobs
  })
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
  return withStoryRun({ kind: 'adventures', id: adv.id }, true, (flow) => animateWith(flow, adv, target, onStage))
}

async function animateWith(flow: FlowRun, adv: Adventure, target: StoryAction, onStage?: (stage: 'keyframe' | 'video', job: GenJob) => void): Promise<GenJob> {
  adv = latest(adv)
  target = adv.actions.find((a) => a.id === target.id) ?? target
  const s = adv.settings
  const aspect = clipAspect(adv)
  const vloras = await loraInfo(s.videoGen?.loras)
  // Reuse this turn's plan (a still was just planned for it), else plan now.
  // The director writes the keyframe's image prompt; the H3 prompt is assembled from the plan.
  const iloras = await loraInfo(s.imageGen?.loras)
  const d = await direct(adv, target, { format: expectedStillFormat(adv, target, iloras, undefined, flow), clip: true, reuse: true, run: flow })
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
      // A voice step of the plan (the engine where it planned it; its turn on a shared GPU).
      spoken = await flow
        .step('voice', () => speakLines(adv, lines, { delivery: (l) => (l.speaker ? byName.get(l.speaker)?.expression : undefined) }))
        .catch((err) => {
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
  // H3 Reference starts on the turn's still too, so the clip is the picture the reader saw coming to life.
  let keyframeAssetId: ID | undefined
  let keyframeRequest: GenRequest | undefined
  const still = firstFrame ? undefined : [...(target.media ?? [])].reverse().find((m) => m.kind === 'image' && fitsAspect(db.get('assets', m.assetId), aspect))
  if (path === 'fast' && !firstFrame) {
    if (still) keyframeAssetId = still.assetId
    else keyframeRequest = (await planStill(adv, target, { aspect, reuse: true, flow })).req
  } else if (path === 'reference' && still) firstFrame = still.assetId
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
      meta: { storyLines: lines, storyLocation: shot.location.id, storyBubbles: comic, ...(firstFrame && prev ? { chainedFrom: prev.id } : {}) },
      // Keyframe and clip on the ComfyUI the plan picked, each as its step.
      pin: flow.pin,
      step: flow.step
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
  // A voice step of the story's plan: the engine where it planned it, its turn on a shared GPU.
  const assets = await withStoryRun({ kind: 'adventures', id: adv.id }, true, (flow) =>
    flow.step('voice', async () => {
      // A character voice that can't speak (connector off, engine missing) falls back to the narrator alone.
      const voiced = await castNarration(adv, target, text, { connectorId, voice }, characters.map((c) => c.id)).catch((err) => {
        console.warn('[stories] character voices failed, narrating plainly', err)
        return null
      })
      return (
        voiced ?? [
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
      )
    })
  )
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


// Dev: plan a still for a turn that already has its shot (no director call) — `__storyMedia.planStill(adv, action, { aspect, reuse: true })`.
if (import.meta.env.DEV && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__storyMedia = { planStill, seeAction, animateAction }
