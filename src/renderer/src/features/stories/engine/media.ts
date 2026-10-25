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
// Who is in a picture is said outright: an edit model gets everyone left to right (`rosterOf`), "nobody else", and the
// people a reference picture shows who aren't in this moment by name. It carries on from the moment before only when
// that still shows everyone now in it (else the place's own picture: `placePicture`), image to image only with the same
// people, and only from pictures made for their turn's current words (`madeFor`).
//
// Every prompt carries the moment itself (`shot.moment` + `props`: what happens and the things in it), not only who
// stands where. Work for different GPUs overlaps: a clip's lines are spoken while its keyframe renders, narration
// pieces several at a time (steps that share a GPU still take turns).
//
// Poses (`poses.ts`, planned by the director): every still (prose and tag formats — pose tags for Danbooru models), the
// faces pass (told to keep each pose exactly as painted), continuity (image to image repaints more freely when someone's
// posture changed), panels, keyframes and clips (each person's starting pose, their motion with their first line, the
// lines at the times they're heard) say what each body is doing, what they hold and how they look.
import { nanoid } from 'nanoid'
import { REF_WORDING } from '@shared/ref-tags'
import { proseLayout, type LayoutBox } from '@shared/layout'
import { BOX_PAINTERS, textSkill } from '@shared/text-layout'
import type { Adventure, AdventureSettings, Asset, Character, GenJob, GenRequest, ID, LoraRef, RecipeInfo, SheetSlot, ShotLine, ShotSubject, StoryAction, StoryShot, Timeline, TimelineClip, TimelineTrack } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { andList, animateScene, characterRefs, characterRefsFor, clipRecipe, clipsRunnable, facesPassRequest, loraFits, loraInfo, lorasFor, pickEditRecipe, resolveSceneRecipe, sceneImageRequest, takesImages, withEditSettings, type LoraInfo, type SceneCast } from '@/lib/characters'
import type { FlowRun } from '@/lib/flows'
import { withImageSettings } from '@/lib/image-settings'
import { storyEditLoras, storyEditStyle } from '@/lib/image-styles'
import { buildPrompt, negativeFor, promptFormat, type FormatInfo, type PromptParts, type PromptSubject } from '@/lib/prompt-format'
import { voiceReferences } from '@/lib/voice-refs'
import { db } from '@/stores/db'
import { chainResult, hasRecipeKind, useGen, type ChainResult } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { bubbleLayers, bubblesOn, COMIC_STYLE, storyLines } from './bubbles'
import { resolveCharacter, voiceCharacter, voiceNotes } from './cast-voices'
import { cardMatches } from './context'
import { clampClip, estimateTimings, lineSpeaker, speakLines, storyPeople, type SpokenLines } from './dialogue'
import { angleFor, cameraWords, castOverride, strangerIn, currentPlace, directorInput, keepShot, liveShot, momentOf, notePeople, planShot, POSITION_X, recentStory, rememberPlaceStill, strayNames, textSig, updateFresh } from './director'
import { locationRefFor } from './location-sheets'
import { characterById, playerCharacter } from './player'
import { ingClause, poseShift, quietPose } from './poses'
import { settingLead, settingNegative, settingTags } from './setting'
import { isPlayerAction, playerLine } from './text'
import { textOf, withStoryRun } from './story-characters'
import { canCheckPanels, checkPanels, panelCheck, type PanelCheck } from './panel-checks'
import { ANATOMY } from '@shared/inspect'
import { performNarration, planNarration, speakNarration } from './narration'
import { pageAspect, pageCaption, pageStyleFor, storyPage, type PagePanel, type PageStyle } from './page-layout'
import { storyModel } from './llm'
import { useOffline } from '@/lib/offline'
import { writeStillPrompt } from './prompt-writer'
import { planPage, planPanels, type PanelPlan } from './page-planner'
import { balloonLead, balloonWords, mangaPage, pageBoxes, pageModeOf, pageSetting, panelCamera, panelCraft, panelRange, panelsFromLines, panelWho, type MangaPage } from './manga-page'
import { energyWords, komaRenderSize, komaShape, MANHWA_CRAFT, panelEnergy, type PagePanelPlan } from '@shared/manga'
import type { LlmChoice } from '@/lib/llm'

/** Stitch characters whose cards are mentioned in `text` (an unlinked card naming one of the user's characters too). */
export function charactersIn(adv: Adventure, text: string): Character[] {
  const out: Character[] = []
  for (const card of adv.cards) {
    if ((!card.characterId && card.type !== 'character') || !cardMatches(card, text)) continue
    const c = card.characterId ? db.get('characters', card.characterId) : resolveCharacter(adv, { name: card.name })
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

/** A turn's stills, newest first — the whole-scene picture of a moment before its closer panels. */
export function wholeFirst(media: StoryAction['media']): NonNullable<StoryAction['media']> {
  const images = [...(media ?? [])].reverse().filter((m) => m.kind === 'image')
  const closer = (id: ID): boolean => Number(db.get('assets', id)?.params?.storyPanel ?? 0) > 0
  return [...images.filter((m) => !closer(m.assetId)), ...images.filter((m) => closer(m.assetId))]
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

/** Words of 4+ letters (for "does the prompt already say it?"). */
const sigWords = (s: string): string[] => s.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []
/** Most of `phrase`'s words are already in `text`. */
const covered = (text: string, phrase: string | undefined): boolean => {
  const w = sigWords(phrase ?? '')
  const low = text.toLowerCase()
  return w.length > 0 && w.filter((x) => low.includes(x)).length >= Math.ceil(w.length * 0.6)
}

/** What they hold, their hands, where they look and their condition, in words ("holding the rusted sword, looking at Kael, bandaged left arm"). */
function poseExtras(shot: StoryShot, s: ShotSubject, opts: { tags?: boolean; held?: boolean } = {}): string {
  let said = `${s.pose ?? ''} ${s.action ?? ''}`
  const out: string[] = []
  const add = (t: string | undefined): void => {
    if (!t || covered(said, t)) return
    out.push(t)
    said += ` ${t}`
  }
  const held = (s.holding ?? []).filter((h) => !covered(said, h))
  if (!opts.tags && held.length) add(`holding the ${held.join(' and the ')}`)
  if (opts.held) return out.map((t) => unyou(shot, t)!).join(', ')
  if (!opts.tags) add(s.hands)
  if (!opts.tags && s.gaze) add(gazeWords(s.gaze))
  if (s.state?.length) add(s.state.join(', '))
  return out.map((t) => unyou(shot, t)!).join(', ')
}

/** Where someone looks, as a phrase: "looking at the street" for a bare "street", "looking down", "staring at Kael". */
export function gazeWords(gaze: string): string {
  const g = gaze.trim()
  if (/^(?:looking|staring|glancing|gazing|glaring|peering|eyes|watching)\b/i.test(g)) return g
  if (/^(?:fixed|focused|locked|lost|glued|riveted)\b/i.test(g)) return `eyes ${g}`
  if (/^(?:up|down|away|back|ahead|around|out|over|forward|straight|sideways|left|right|off|into|through|toward|towards|at|to|past|across)\b/i.test(g)) return `looking ${g.replace(/^(?:At|Towards?|Into)\b/, (m) => m.toLowerCase())}`
  return `looking at ${/^(?:the|a|an|his|her|their|your|its|[\p{Lu}])/u.test(g) ? g : `the ${g}`}`
}

/** Pose, action and the rest for someone, as one phrase ("bent forward over the table, tracing the route, holding a quill"). */
export function poseWords(shot: StoryShot, s: ShotSubject): string {
  const action = s.action && !covered(s.pose ?? '', s.action) ? s.action : ''
  return [unyou(shot, s.pose), unyou(shot, action), poseExtras(shot, s)].filter(Boolean).join(', ')
}

function subjectParts(shot: StoryShot, format: FormatInfo, refs: boolean, opts: { clip?: boolean; lean?: boolean } = {}): PromptSubject[] {
  const tagFormat = TAG_FORMATS.has(format.format)
  return shot.subjects.map((s) => {
    const c = characterById(s.characterId)
    const referenced = refs && !!c && characterRefs(c, 1).length > 0
    const tags = tagFormat ? (s.tags?.length ? s.tags : c?.appearanceTags) : undefined
    // The action only when the pose doesn't already say it; what they hold, hands, gaze and condition after it.
    const action = s.action && !covered(s.pose ?? '', s.action) ? unyou(shot, s.action) : undefined
    return {
      name: s.name,
      // Looks in words only when no reference picture shows them.
      look: referenced ? undefined : (c?.appearance || s.look),
      tags: tags?.filter((t) => !/^\d\+?(girl|boy|other)s?$/.test(t)),
      count: tagFormat ? countTag(tags, c, s.look) : undefined,
      pose: unyou(shot, s.pose),
      poseTags: tagFormat ? s.poseTags : undefined,
      motion: opts.clip ? unyou(shot, s.motion) : undefined,
      // Kept short (`lean`): the pose, what they hold and where they are; the rest goes.
      action: [opts.lean ? undefined : action, poseExtras(shot, s, { tags: tagFormat, held: opts.lean }), positionWords(s)].filter(Boolean).join(', '),
      expression: s.expression,
      view: s.angle
    }
  })
}

function facingWords(s: Pick<ShotSubject, 'facing'>): string {
  return s.facing === 'camera' ? 'facing the camera' : s.facing === 'away' ? 'with their back to the camera' : s.facing.startsWith('three-quarter') ? `turned three-quarters toward frame ${s.facing.endsWith('left') ? 'left' : 'right'}` : `in profile facing frame ${s.facing}`
}

function positionWords(s: StoryShot['subjects'][number]): string {
  const side = s.position === 'center' ? 'in the centre of the frame' : `on the ${s.position} of the frame`
  return `${side}, ${facingWords(s)}`
}

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']

/**
 * Everyone in the shot, left to right, as an edit model is told: where each stands ("second from the left") and faces, a
 * pose or a thing in hand that tells them apart, and their look in words (for whoever has no picture).
 */
export function rosterOf(shot: StoryShot): SceneCast[] {
  const order = shot.subjects
    .map((s, i) => ({ s, i }))
    .sort((a, b) => POSITION_X[a.s.position] - POSITION_X[b.s.position] || a.i - b.i)
    .map((x) => x.s)
  return order.map((s, i) => {
    const at = order.length === 1 ? WHERE[s.position] : `${ORDINAL[i] ?? `number ${i + 1}`} from the left`
    const pose = unyou(shot, s.pose) || unyou(shot, s.action)
    const held = s.holding?.find((h) => !covered(pose ?? '', h))
    const c = characterById(s.characterId)
    return {
      name: s.name,
      characterId: s.characterId,
      where: `${at}, ${facingWords(s)}`,
      doing: [pose, held ? `holding the ${held}` : ''].filter(Boolean).join(', ') || undefined,
      look: c?.appearance || s.look
    }
  })
}

function shotParts(shot: StoryShot, format: FormatInfo, opts: { refs: boolean; trigger?: string; clip?: boolean; lean?: boolean }): PromptParts {
  const lighting = [shot.time, shot.lighting, shot.weather].filter(Boolean).join(', ')
  return {
    subjects: subjectParts(shot, format, opts.refs, { clip: opts.clip, lean: opts.lean }),
    action: unyou(shot, shot.moment),
    actionTags: shot.momentTags,
    props: shot.props,
    where: settingLead(shot.setting, shot.location.name),
    setting: `${shot.location.name} — ${unyou(shot, shot.location.description)}`,
    // Tag models: indoors / outdoors first (they know those tags well), then the place's own.
    settingTags: shot.setting || shot.location.tags?.length ? [...settingTags(shot.setting), ...(shot.location.tags ?? []).filter((t) => !/^(?:indoors|outdoors)$/.test(t))] : undefined,
    camera: cameraWords(shot, opts.clip),
    lighting: lighting || undefined,
    mood: shot.mood,
    extra: opts.trigger?.trim() || undefined
  }
}

export { strangerIn } from './director'

/** A prompt written as comma-separated tags rather than prose. */
function looksLikeTags(p: string): boolean {
  const words = p.split(/\s+/).length
  const commas = (p.match(/,/g) ?? []).length
  return commas / Math.max(1, words) > 0.28 && !/\b(is|are|stands|walks|looks|holds|sits)\b/i.test(p)
}

/** Words a prose still prompt built from the plan stays under (Krea / Flux / Qwen read far more, but the essentials should lead). */
const STILL_WORDS = 170
/** And a clip's (H3 reads long prompts; past this the per-person extras go first). */
const CLIP_WORDS = 230

// Bubbles are lettered by Stitch on top: ask for headroom in camera terms (asking for "empty space" makes some models paint a blank banner).
const NO_TEXT = 'No text, letters, signs with writing or speech bubbles anywhere in the image.'
const HEADROOM = `Frame the people with generous headroom above them, their heads in the lower two-thirds of the picture. ${NO_TEXT}`
const BUBBLE_NEGATIVE = 'speech bubble, text, english text, letters, watermark'

/** The still's prompt, in the image model's own format, with the camera and the place always spelled out. */
function stillPrompt(shot: StoryShot, format: FormatInfo, opts: { refs: boolean; trigger?: string; bubbles: boolean; absent?: string[]; headroom?: boolean }): string {
  const parts = shotParts(shot, format, opts)
  let prompt: string
  const planned = shot.prompt?.trim()
  // Tag models get tags assembled from the plan; prose models the director's own prompt (when it is
  // prose), anchored so the camera and the place are always in it.
  // …unless it paints people who aren't in the moment, or parrots the format guide back.
  const strays = (opts.absent ?? []).some((n) => n.length > 1 && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(planned ?? '')) || strangerIn(planned ?? '', shot)
  const parroted = REF_WORDING.test(planned ?? '')
  if (TAG_FORMATS.has(format.format) || !planned || planned.split(/\s+/).length < 10 || looksLikeTags(planned) || /\[shot\s*\d/i.test(planned) || strays || parroted) {
    prompt = buildPrompt(format, parts)
    // Prose kept to a sensible length: with many people, their poses stay and the extras go first.
    if (!TAG_FORMATS.has(format.format) && prompt.split(/\s+/).length > STILL_WORDS) prompt = buildPrompt(format, { ...shotParts(shot, format, { ...opts, lean: true }), mood: undefined })
  } else {
    prompt = planned.replace(/^(image )?prompt:\s*/i, '').replace(/["“”]([^"“”]{0,80})["“”]/g, '$1')
    prompt = unyou(shot, prompt) ?? prompt
    // Where everyone stands and faces, and how each is posed — spelled out: bubble tails, angle references and the
    // faces pass rely on it, and a prompt that leaves out a pose gets it.
    const before = prompt
    if (shot.subjects.length) prompt = `${prompt.trim().replace(/[,.]?$/, '.')} Composition: ${shot.subjects.map((x) => [`${x.name} ${positionWords(x)}`, x.pose && !covered(before, x.pose) ? unyou(shot, x.pose) : '', poseExtras(shot, x) && !covered(before, poseExtras(shot, x)) ? poseExtras(shot, x) : ''].filter(Boolean).join(', ')).join('; ')}.`
    const words = sigWords
    const low = prompt.toLowerCase()
    if (!new RegExp(`\\b${shot.camera.shot.split(' ')[0]}`, 'i').test(prompt) || (shot.camera.view !== 'third-person' && !/pov|point of view|shoulder/i.test(prompt))) prompt = `${cameraWords(shot)[0].toUpperCase()}${cameraWords(shot).slice(1)}. ${prompt}`
    if (!words(shot.location.name).some((w) => low.includes(w))) prompt = `${prompt.replace(/\s*$/, '')} Setting: ${shot.location.name} — ${shot.location.description}.`
    // Inside or outside, said up front: a prose prompt that doesn't say it often paints the street outside the room.
    const lead = settingLead(shot.setting, shot.location.name)
    if (lead && !(shot.setting === 'interior' ? /\b(?:interior|inside|indoors)\b/i : /\b(?:exterior|outside|outdoors)\b/i).test(prompt.slice(0, 220))) {
      const cam = cameraWords(shot)
      prompt = prompt.toLowerCase().startsWith(cam.toLowerCase().slice(0, 12)) ? prompt.replace(/^([^.]*\.)/, `$1 ${lead}.`) : `${lead}. ${prompt}`
    }
    // The moment itself: a prompt that only paints the place gets what happens in it, and the things the story puts there.
    const told = words(shot.moment ?? '')
    if (told.length && told.filter((w) => low.includes(w)).length < told.length / 3) prompt = `${prompt.trim().replace(/[,.]?$/, '.')} ${unyou(shot, shot.moment)!.replace(/[.]?$/, '.')}`
    const unseen = (shot.props ?? []).filter((p) => !(words(p).length ? words(p).some((w) => low.includes(w)) : low.includes(p.toLowerCase())))
    if (unseen.length) prompt = `${prompt.trim().replace(/[,.]?$/, '.')} In the picture: ${unseen.join(', ')}.`
    if (opts.trigger?.trim()) prompt = `${prompt.trim().replace(/[,.]?$/, ',')} ${opts.trigger.trim()}`
  }
  if (opts.bubbles && shot.lines.length) prompt = TAG_FORMATS.has(format.format) ? prompt : `${prompt.trim()} ${opts.headroom === false ? NO_TEXT : HEADROOM}`
  return prompt
}

/** "Exactly two people on screen: Mira (on the left), Kael (on the right). Nobody else appears." — who the clip shows, and only them. */
export function onScreenRoster(shot: Pick<StoryShot, 'subjects'>): string {
  const n = shot.subjects.length
  if (!n) return 'No people on screen.'
  const count = ['', 'one person', 'two people', 'three people', 'four people'][n] ?? `${n} people`
  const who = [...shot.subjects].sort((a, b) => POSITION_X[a.position] - POSITION_X[b.position]).map((s) => `${s.name} (${WHERE[s.position]})`)
  return `Exactly ${count} on screen: ${who.join(', ')}. Nobody else appears.`
}

/** Where a speaker is across the frame, from their line's x. */
const sideOf = (x: number): string => (x < 0.4 ? WHERE.left : x > 0.6 ? WHERE.right : WHERE.center)

/**
 * The clip's prompt for MiniMax H3: a director's shot with the exact lines and the sound bed. Who is on screen is said
 * outright; a line from someone off screen is a voice only. `voiced` = the lines are in the spoken guide: thoughts are
 * silent there, so they aren't given to H3 to voice.
 */
export function clipPrompt(shot: StoryShot, lines: ShotLine[], opts: { trigger?: string; path: 'reference' | 'fast'; tags: string; chained?: boolean; voiced?: boolean }): string {
  const format = promptFormat('h3-fast')
  const said = opts.voiced ? lines.filter((l) => l.kind !== 'thought') : lines
  const build = (lean: boolean): string => {
    const parts = shotParts(shot, format, { refs: opts.path === 'reference', trigger: opts.trigger, clip: true, lean })
    // One shot per turn: H3 otherwise likes to cut away when the first frame and the description differ.
    parts.camera = `${parts.camera}. ${opts.chained ? 'One continuous take that carries straight on from the first frame' : 'One continuous take'}, no cuts`
    parts.action = [parts.action?.trim().replace(/[.]?$/, '.'), onScreenRoster(shot)].filter(Boolean).join(' ')
    // Each person starts in their pose. A speaker's movement goes with their first line (they move as they say it, at the
    // time it's heard); everyone else's with who they are.
    const first = new Map<string, number>()
    said.forEach((l, i) => {
      const k = l.speaker?.toLowerCase()
      if (k && l.kind === 'speech' && l.x !== undefined && !first.has(k)) first.set(k, i)
    })
    const movers = new Map(shot.subjects.filter((s) => s.motion).map((s) => [s.name.toLowerCase(), s]))
    parts.subjects = parts.subjects?.map((p) => (p.name && first.has(p.name.toLowerCase()) && movers.has(p.name.toLowerCase()) ? { ...p, motion: undefined } : p))
    parts.dialogue = said.map((l, i) => {
      const k = l.speaker?.toLowerCase()
      const mover = k && first.get(k) === i ? movers.get(k) : undefined
      const motion = mover?.motion ? unyou(shot, mover.motion.replace(new RegExp(`^${mover.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i'), '')) : undefined
      // Someone not in frame is a voice only (else H3 puts them in, or moves another mouth to their words).
      const who = l.x === undefined ? `${l.player ? 'The player' : (l.speaker ?? 'Someone')} (off screen, voice only)` : `${l.speaker ?? 'Someone'} (${sideOf(l.x)})`
      return { speaker: who, text: l.text, thought: l.kind === 'thought', at: l.start, doing: motion ? ingClause(motion) : undefined }
    })
    parts.sound = shot.sound
    if (lean) parts.mood = undefined
    return buildPrompt(format, parts)
  }
  let body = build(false)
  if (body.split(/\s+/).length > CLIP_WORDS) body = build(true)
  return opts.tags ? `${opts.tags}. ${body}` : body
}

// ─── Planning a turn's shot ──────────────────────────────────────────────────

interface Directed {
  adv: Adventure
  shot: StoryShot
  characters: Character[]
  angles: Record<ID, SheetSlot>
  placeRef?: ID
  /** The place's picture and who is in it (`placePicture`). */
  place?: PlacePicture
}

/** Plan (or reuse) the shot for a turn and keep it on the turn and in the scene state. */
async function direct(adv: Adventure, target: StoryAction, opts: { focus?: string; format: FormatInfo; clip?: boolean; reuse?: boolean; run?: FlowRun }): Promise<Directed> {
  // Only a plan of this very passage is reused (a retried or edited turn is planned again).
  let shot = opts.reuse && !opts.focus && target.shot?.textSig === textSig(target.text) ? target.shot : undefined
  if (!shot) {
    const run = opts.run
    const input = { adv, target, focus: opts.focus, format: opts.format, clip: opts.clip }
    // The director's call is a text step of the story's plan (its text model, its turn on a shared GPU).
    shot = { ...(run ? await run.step('text', () => planShot({ ...input, llm: textOf(run, adv) })) : await planShot(input)), textSig: textSig(target.text) }
    adv = (await keepShot(adv.id, target.id, shot)) ?? adv
    notePeople(adv, shot)
  }
  // Who the user picked for this turn's pictures has the last word (kept on the turn, not in the plan).
  shot = castOverride(adv, target, shot)
  const characters: Character[] = []
  const angles: Record<ID, SheetSlot> = {}
  for (const s of shot.subjects) {
    const c = characterById(s.characterId)
    if (!c || characters.some((x) => x.id === c.id)) continue
    characters.push(c)
    angles[c.id] = s.angle
  }
  const place = placePicture(adv, shot, target)
  return { adv, shot, characters, angles, placeRef: place?.id, place }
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

/** Where everyone in the shot stands across the frame: bubbles keep clear of their heads, speaking or not. */
const peopleAt = (shot: StoryShot): number[] => [...new Set(shot.subjects.map((x) => POSITION_X[x.position]))]

interface StillPlan {
  req: GenRequest
  /** A page made panel by panel: every panel's render (`req` = the first); main puts the page together. */
  reqs?: GenRequest[]
  /** …and each panel's check (`panel-checks.ts`) when a model that can see is set up. */
  checks?: PanelCheck[]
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
  const place = !!here && !!placePicture(adv, { location: here, change: 'same' }, target)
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

/** The edit model for repaints (everyone at once, from their references): the one the story's plan placed, else the best installed. */
function editRecipeFor(flow: FlowRun | undefined): RecipeInfo | undefined {
  const recipes = useGen.getState().recipes
  const planned = flow?.edit ? recipes.find((r) => r.id === flow.edit!.recipeId && r.available && !r.autoNsfw && takesImages(r) && r.mode === 'reference') : undefined
  return planned ?? pickEditRecipe(recipes, { multiRef: true })
}

const takesInit = (r: RecipeInfo | undefined): boolean => !!r?.params.some((p) => p.key === 'initImage')

/** Was this still (or clip) made for the words its turn has now? One made before a Retry or an Edit isn't (older ones don't say). */
export function madeFor(asset: Asset | undefined, a: Pick<StoryAction, 'text'>): asset is Asset {
  const sig = asset?.params?.storyTextSig
  return !!asset && (sig === undefined || sig === textSig(a.text))
}

/** Who a still shows, by name: as it was painted (`storyPeopleNames`), else its turn's plan; undefined = not known. */
function peopleIn(asset: Asset, shot?: StoryShot): string[] | undefined {
  const named = asset.params?.storyPeopleNames
  if (Array.isArray(named)) return named.filter((n): n is string => typeof n === 'string')
  return shot?.subjects.map((x) => x.name)
}

/** Every one of `names` is among `shown` (names, ignoring case). */
const among = (names: string[], shown: string[]): boolean => names.every((n) => shown.some((m) => m.toLowerCase() === n.toLowerCase()))

/** A picture of the place, and who is in it (an edit model is told to leave them out). */
export interface PlacePicture {
  id: ID
  people: string[]
  /** A view of the place's location sheet: nobody in it. */
  sheet?: boolean
}

/**
 * The picture that shows a place (stills, clips): the view of its location sheet that fits the shot (nobody in it); else
 * a still taken there with nobody in it; else one with people — the latest for a scene carrying on, the one that
 * established the place for a revisit — whose people are then left out by name. Only stills made for the words their
 * turns have now.
 */
export function placePicture(adv: Adventure, shot: Pick<StoryShot, 'location' | 'change'> & Partial<Pick<StoryShot, 'camera' | 'time' | 'lighting' | 'setting'>>, target: StoryAction): PlacePicture | undefined {
  const sheet = locationRefFor(adv, shot)
  if (sheet) return { id: sheet, people: [], sheet: true }
  if (shot.change === 'new') return undefined
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const stills: (PlacePicture & { known: boolean })[] = []
  for (const a of [...(idx >= 0 ? adv.actions.slice(0, idx) : adv.actions)].reverse()) {
    const live = liveShot(a)
    if (live?.location.id !== shot.location.id) continue
    // Only a picture of the same side of the place: an interior shot never takes the street outside as its place.
    if (!sameSide(live.setting, shot.setting)) continue
    for (const m of wholeFirst(a.media)) {
      const asset = db.get('assets', m.assetId)
      if (!madeFor(asset, a) || stills.some((x) => x.id === asset.id) || !sameSide(stillSide(asset), shot.setting)) continue
      const people = peopleIn(asset, live)
      stills.push({ id: asset.id, people: people ?? [], known: !!people })
    }
  }
  const pick = (x: PlacePicture | undefined): PlacePicture | undefined => x && { id: x.id, people: x.people }
  const empty = stills.find((x) => x.known && !x.people.length)
  if (empty) return pick(empty)
  // The still that established the place (kept for revisits) — on this side of it — when its turn is gone or planned anew.
  const place = adv.scene?.places.find((p) => p.id === shot.location.id)
  const side = shot.setting ? place?.stills?.[shot.setting] : undefined
  const first = place?.stillAssetId && sameSide(stillSide(db.get('assets', place.stillAssetId)), shot.setting) ? place.stillAssetId : undefined
  const est = side && db.get('assets', side) ? side : first
  const established = stills.find((x) => x.id === est) ?? (est && db.get('assets', est) ? { id: est, people: peopleIn(db.get('assets', est)!) ?? [] } : undefined)
  return pick(shot.change === 'same' ? (stills[0] ?? established) : (established ?? stills[0]))
}

/** Which side of its place a still shows (`params.storySetting`); unset for stills made before it was recorded. */
function stillSide(asset: Asset | undefined): StoryShot['setting'] {
  const v = asset?.params?.storySetting
  return v === 'interior' || v === 'exterior' ? v : undefined
}

/** Two shots on the same side of a place: both inside, both outside, or one of them not known. */
const sameSide = (a: StoryShot['setting'], b: StoryShot['setting']): boolean => !a || !b || a === b

/**
 * The previous turn's still, when this shot carries on in the same place (and the still has this aspect): what a
 * continuing still grows from. `close` = straight on and framed the same (a small step); `framed` = the same framing;
 * `people` = who it shows. Turns planned for other words (retried or edited since) and stills made for them don't count.
 */
function previousStill(adv: Adventure, target: StoryAction, shot: StoryShot, aspect: string): { asset: Asset; close: boolean; framed: boolean; shot?: StoryShot; people: string[] } | undefined {
  if (adv.settings.imageGen?.continuity === false || shot.change !== 'same') return undefined
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const before = idx >= 0 ? adv.actions.slice(0, idx) : adv.actions
  for (const a of before.slice(-6).reverse()) {
    const live = liveShot(a)
    if (!live) continue
    // The story moved away and back since, or went inside / out: no carrying on.
    if (live.location.id !== shot.location.id || !sameSide(live.setting, shot.setting)) return undefined
    const asset = wholeFirst(a.media)
      .map((m) => db.get('assets', m.assetId))
      .find((x): x is Asset => madeFor(x, a) && fitsAspect(x, aspect))
    // That turn only has a clip: look one turn further back.
    if (!asset) continue
    const framed = live.camera.shot === shot.camera.shot && live.camera.view === shot.camera.view
    return { asset, close: shot.continuous && framed, framed, shot: live, people: peopleIn(asset, live) ?? [] }
  }
  return undefined
}

/**
 * How freely image to image repaints the previous still of the same people: a small step keeps most of it (0.58), the
 * same framing a little less (0.7); when someone's pose changed (sat down, drew a sword, jumped) it must be free to
 * re-pose them (0.85).
 */
export function carryDenoise(prev: { close: boolean; shot?: StoryShot }, shot: StoryShot): number {
  return poseShift(prev.shot, shot) === 'none' ? (prev.close ? 0.58 : 0.7) : 0.85
}

/** No edit model to keep someone on-model: a still of one person, close enough, starts from their picture (image to image). */
function portraitInit(shot: StoryShot, aspect: string): ID | undefined {
  if (shot.subjects.length !== 1 || !/close|medium/.test(shot.camera.shot)) return undefined
  const s = shot.subjects[0]
  // A reference stands still: a body doing something else (kneeling, jumping, bent over) would keep its pose instead.
  if (!quietPose(s) && !/close-up/.test(shot.camera.shot)) return undefined
  const c = characterById(s.characterId)
  const a = c ? db.get('assets', characterRefsFor(c, s.angle, 1)[0] ?? '') : undefined
  if (!a?.width || !a.height) return undefined
  // Only a picture of about the still's shape (a square avatar cropped to 16:9 would lose the face).
  const r = a.width / a.height / ratioOf(aspect)
  return r > 0.72 && r < 1.4 ? a.id : undefined
}

const WHERE: Record<StoryShot['subjects'][number]['position'], string> = { left: 'on the left', center: 'in the centre', right: 'on the right' }

// ─── Panels: more than one picture for a busy moment ────────────────────────

const MAX_PANELS = 3
const PANEL_LINES = 3
const PANEL_CHARS = 150

/**
 * The shot's lines over as many pictures as they need, so every line gets a bubble with room around it: up to
 * three lines (or ~150 characters) a picture, three pictures at most (the last takes what is left, up to four).
 */
export function panelLines(lines: ShotLine[], many: boolean): ShotLine[][] {
  if (!many) return [lines.slice(0, STILL_LINES)]
  const groups: ShotLine[][] = [[]]
  let chars = 0
  for (const l of lines) {
    const cur = groups[groups.length - 1]
    const full = cur.length >= PANEL_LINES || (cur.length > 0 && chars + l.text.length > PANEL_CHARS)
    if (full && groups.length < MAX_PANELS) {
      groups.push([l])
      chars = l.text.length
    } else if (cur.length < STILL_LINES) {
      cur.push(l)
      chars += l.text.length
    }
  }
  return groups
}

const ACROSS: ShotSubject['position'][][] = [[], ['center'], ['left', 'right'], ['left', 'center', 'right']]

/**
 * A later picture of the same moment: closer on whoever says its lines (nobody on screen speaking = whoever the
 * picture before was on, listening), in the same place and light, straight on from the first.
 */
/** A panel's shot with the storyboard's camera on it (its words then follow it into the panel's prompt). */
function withPanelCamera(shot: StoryShot, plan: PanelPlan | undefined): StoryShot {
  if (!plan) return shot
  const view = /pov/.test(plan.angle) ? 'pov' : /over-the-shoulder/.test(plan.angle) ? 'over-the-shoulder' : shot.camera.view === 'pov' ? 'pov' : 'third-person'
  return {
    ...shot,
    camera: { ...shot.camera, shot: plan.shot, angle: /pov|over-the-shoulder/.test(plan.angle) ? 'eye level' : plan.angle, ...(plan.lens ? { lens: plan.lens } : {}), view, ...(plan.movement ? { motion: plan.movement } : {}) },
    ...(plan.action && plan.frames ? { moment: `${plan.frames}: ${plan.action}` } : {})
  }
}

export function panelShot(shot: StoryShot, lines: ShotLine[], before: ShotSubject[]): StoryShot {
  const names = new Set(lines.filter((l) => l.x !== undefined && l.speaker).map((l) => l.speaker!.toLowerCase()))
  let on = shot.subjects.filter((x) => names.has(x.name.toLowerCase()))
  if (!on.length) on = before.length ? before : shot.subjects
  const fewer = on.length < shot.subjects.length
  const closer = fewer || /wide|full/.test(shot.camera.shot)
  const camera: StoryShot['camera'] = { ...shot.camera, shot: closer ? (on.length === 1 ? 'medium close-up' : 'medium') : shot.camera.shot, motion: undefined }
  // Left to right as they stood, spread over the closer frame.
  const order = [...on].sort((x, y) => POSITION_X[x.position] - POSITION_X[y.position])
  const subjects = order.map((x, i) => ({ ...x, position: fewer && order.length <= 3 ? ACROSS[order.length][i] : x.position, angle: angleFor(x.facing, camera) }))
  const spot = new Map(subjects.map((x) => [x.name.toLowerCase(), POSITION_X[x.position]]))
  const speaking = lines.some((l) => l.kind === 'speech' && l.x !== undefined)
  return {
    ...shot,
    change: 'same',
    continuous: true,
    camera,
    subjects,
    lines: lines.map((l) => ({ ...l, x: l.speaker ? spot.get(l.speaker.toLowerCase()) : undefined })),
    // Everyone still in it: the moment as planned. Closer on the speakers: them, talking (their own action and look stay).
    moment: fewer ? (speaking ? `${subjects.map((x) => x.name).join(' and ')} ${subjects.length > 1 ? 'talking' : 'speaking'}` : undefined) : shot.moment,
    momentTags: fewer ? (speaking ? ['talking'] : undefined) : shot.momentTags,
    // The first picture's prompt describes the whole scene: this one is built from its own plan.
    prompt: undefined
  }
}

// ─── Stills ──────────────────────────────────────────────────────────────────

/**
 * How a still's bubbles are lettered: by the model in its layout boxes (MOSS-Image, Ideogram 4), by the model from the
 * same boxes put in words (Qwen Image 2.1, Flux.2 Klein, Qwen Image Edit — they letter well), or by Stitch on top.
 */
function letterMode(adv: Adventure, recipeId: string | undefined): 'boxes' | 'prose' | 'none' {
  if (adv.settings.imageGen?.lettering === 'stitch') return 'none'
  if (recipeId && BOX_PAINTERS.includes(recipeId)) return 'boxes'
  return textSkill(recipeId) === 'none' ? 'none' : 'prose'
}

/** A panel's own words: its plan as a prompt, kept short (the page's caption says who and what kind of page). */
function panelWords(shot: StoryShot, format: FormatInfo, refs: boolean, absent: string[]): string {
  const p = stillPrompt(shot, format, { refs, bubbles: false, absent }).replace(/\s+/g, ' ')
  const words = p.split(' ')
  return words.length > 70 ? `${words.slice(0, 70).join(' ').replace(/[,;:]$/, '')}…` : p
}

/**
 * Build a still's request from a plan. `after` = the first picture of this moment, which a later panel carries on
 * from. `page` = the moment's panels, for a page laid out with boxes (a lettering model); `write` = the story model
 * rewrites the assembled prompt for the image model's format (a text step).
 */
async function stillRequest(
  adv: Adventure,
  target: StoryAction,
  d: Directed,
  loras: LoraInfo[],
  opts: {
    aspect: string
    origin?: GenRequest['origin']
    flow?: FlowRun
    lines: ShotLine[]
    panel?: { id: string; i: number; n: number }
    after?: Asset
    editLoras?: LoraRef[]
    page?: StoryShot[]
    /** The storyboard's camera, movement and effects per panel of the page. */
    plans?: PanelPlan[]
    keyframe?: boolean
    write?: (draft: string, format: FormatInfo, lettering: boolean, absent: string[], comic: boolean) => Promise<string>
    /** A panel of a page made panel by panel: framed anew (nothing carried from the turn before), its balloons left for Stitch to letter on the page. */
    panelOfPage?: { width: number; height: number; craft?: string; editStyle?: string; lead?: string }
  }
): Promise<GenRequest> {
  const s = adv.settings
  // Who's really in frame and whether the place has a still.
  const pictured = d.characters.filter((c) => characterRefs(c, 1).length > 0)
  const people = pictured.length > 0
  const run = stillRecipe(adv, { refs: people || !!d.placeRef || !!opts.after, placeOnly: !people, people, loras, flow: opts.flow })
  // A model that can't take their pictures paints; the edit model then repaints each of them from their references.
  const edit = run.refs ? undefined : (run.restage ?? (people && s.imageGen?.faces !== false && run.recipe && !run.recipe.id.startsWith('phone') ? editRecipeFor(opts.flow) : undefined))
  // What it grows from: the first picture of this moment for a later panel, else the previous turn's still.
  const prev = opts.panelOfPage ? undefined : opts.after ? { asset: opts.after, close: false, framed: false, shot: undefined, people: peopleIn(opts.after) ?? [] } : previousStill(d.adv, target, d.shot, opts.aspect)
  // Who is in this moment: the picture it grows from must show all of them (else the editor invents who arrived), and
  // whoever it shows who isn't here now is left out by name.
  const names = d.shot.subjects.map((x) => x.name)
  const roster = rosterOf(d.shot)
  const format = promptFormat(run.recipe?.id, run.model, { refs: run.refs })
  const comic = comicStyle(d.adv, run.recipe, run.model, loras, s.imageGen?.trigger, format)
  // A panel of a page: Stitch letters its balloons on the page — headroom for them, no lettering by the model.
  const bubbles = opts.panelOfPage ? true : wantsBubbles(d.adv, comic)
  // People the director's prose mustn't paint: everyone not in the shot (the player by name too, when they aren't).
  const absent = strayNames(d.adv, d.shot)
  // A model that letters well draws the bubbles itself, in boxes by each speaker (a page of panels for a busy moment).
  const letter = !opts.panelOfPage && bubbles && opts.lines.length && !opts.keyframe ? letterMode(d.adv, run.recipe?.id) : 'none'
  let prompt = stillPrompt(d.shot, format, { refs: run.refs, trigger: s.imageGen?.trigger, bubbles: bubbles && letter === 'none', absent, headroom: !opts.panelOfPage })
  // The storyboard's craft for the panel (composition, background, drawn effects).
  if (opts.panelOfPage?.craft) prompt = TAG_FORMATS.has(format.format) ? `${prompt.trim().replace(/,$/, '')}, ${opts.panelOfPage.craft}` : `${prompt.trim().replace(/[.]?$/, '.')} ${opts.panelOfPage.craft}`
  // the panel's exact camera and staging lead its prompt (models weigh the first words most)
  if (opts.panelOfPage?.lead) prompt = TAG_FORMATS.has(format.format) ? `${opts.panelOfPage.lead}, ${prompt.trim()}` : `${opts.panelOfPage.lead.replace(/[.]?$/, '.')} ${prompt.trim()}`
  // The story model writes it properly for this model's format (the facts kept; else the assembled one stands). A page
  // of panels is described by its caption and each panel's own words instead.
  const paged = letter !== 'none' && (opts.page?.length ?? 0) > 1
  if (opts.write && !paged) prompt = await opts.write(prompt, format, letter !== 'none', absent, !!comic)
  let lines = opts.lines
  let aspect = opts.aspect
  let boxes: LayoutBox[] | undefined
  let pageOf: { style: PageStyle; panels: number } | undefined
  if (letter !== 'none') {
    const shots = opts.page?.length ? opts.page : [d.shot]
    const style = pageStyleFor([run.recipe?.family, run.model, s.imageGen?.trigger, ...(d.adv.tags ?? [])].filter(Boolean).join(' '), s.imageGen?.pageStyle)
    const panels: PagePanel[] = shots.map((shot, i) => ({ shot, lines: opts.page?.length ? shot.lines : opts.lines, desc: shots.length === 1 ? prompt : panelWords(shot, format, run.refs, absent), ...(opts.plans?.[i] ? { plan: opts.plans[i] } : {}) }))
    const page = storyPage(panels, style)
    lines = page.lines
    if (shots.length > 1) {
      aspect = pageAspect(style, shots.length, opts.aspect)
      prompt = pageCaption(style, panels, s.imageGen?.trigger ?? '')
      pageOf = { style, panels: shots.length }
    }
    if (letter === 'boxes') boxes = page.boxes
    else prompt = proseLayout(prompt, page.boxes.filter((b) => b.kind !== 'character'))
  }
  const negative = [negativeFor(format), bubbles && opts.lines.length && letter === 'none' ? BUBBLE_NEGATIVE : '', settingNegative(d.shot.setting) ?? ''].filter(Boolean).join(', ') || undefined
  const meta = {
    storyLines: lines,
    // the model lettered the bubbles: main's text reader checks them (`services/ocr/lettering.ts`)
    ...(letter !== 'none' ? { storyLettering: letter } : {}),
    ...(pageOf ? { storyPage: pageOf.panels, storyPageStyle: pageOf.style } : {}),
    storyTextSig: d.shot.textSig,
    storyLocation: d.shot.location.id,
    // its name, for the picture's description (`@shared/asset-describe`)
    storyPlace: d.shot.location.name,
    ...(d.shot.setting ? { storySetting: d.shot.setting } : {}),
    storyBubbles: comic,
    storyFormat: format.format,
    storyPeople: peopleAt(d.shot),
    storyPeopleNames: names,
    ...(opts.panel ? { storyPanel: opts.panel.i, storyPanels: opts.panel.n, storyPanelOf: opts.panel.id } : {})
  }
  // An edit model carrying on straight from the moment before gets that still as the picture to grow from — when it
  // shows everyone in this moment; else the place's own picture.
  const carry = run.refs && !!prev && d.shot.continuous && among(names, prev.people)
  const req = sceneImageRequest({
    prompt,
    characters: d.characters,
    angles: d.angles,
    placeRef: run.refs ? (carry ? prev!.asset.id : d.place?.id) : undefined,
    placeMode: carry ? 'continue' : 'place',
    placePeople: carry ? prev!.people : d.place?.people,
    cast: roster,
    aspect,
    origin: opts.origin,
    projectId: adv.projectId,
    recipeId: run.recipe?.id,
    extraParams: run.planned ? (run.model ? { model: run.model } : undefined) : run.auto ? undefined : { model: s.imageGen?.model },
    loras: lorasFor(run.recipe, loras),
    negative,
    formatted: true,
    meta,
    // The faces pass is decided here (the story's "faces" switch, poses, who stands where).
    facesPass: false
  })
  // The settings chosen for the stills' model (sampling, size, hires fix…; on Automatic the hires fix).
  Object.assign(req, withImageSettings(req, s.imageRecipeId, s.imageGen?.params))
  // A panel of a page: its own shape, exactly (models that take a size), else the nearest aspect ratio.
  if (opts.panelOfPage && run.recipe?.params.some((p) => p.key === 'width')) req.params = { ...req.params, width: opts.panelOfPage.width, height: opts.panelOfPage.height }
  // The page's boxes: panels, the people where they stand, each bubble with its words.
  if (boxes?.length) req.params = { ...req.params, boxes }
  // Image to image for a model that paints from words: the previous still when the moment carries on there with the same
  // people (a small step keeps more of it; someone who left would stay as a ghost, someone new be painted over another),
  // else — with no edit model to repaint them — one person's own picture for a close shot. A later panel is framed
  // anew, so it starts fresh.
  if (!run.refs && takesInit(run.recipe) && !opts.after && !pageOf && !opts.panelOfPage) {
    const same = !!prev && among(names, prev.people) && among(prev.people, names)
    const init = prev && same && (prev.framed || d.shot.continuous) ? { id: prev.asset.id, denoise: carryDenoise(prev, d.shot) } : !edit ? ((id) => (id ? { id, denoise: 0.78 } : undefined))(portraitInit(d.shot, opts.aspect)) : undefined
    if (init) req.params = { ...req.params, initImage: init.id, denoise: init.denoise, resizeMode: 'crop' }
  }
  if (edit) {
    // Everyone left to right as painted, each told apart by where they stand and what they do: the repaint keeps them
    // posed exactly so. The place's picture keeps the setting the same place (a later panel's: the moment's first).
    // The story's image style: its line for the editor ("keep it black-and-white…") and its edit LoRAs.
    const editLoras = [...lorasFor(edit, loras), ...(opts.editLoras ?? []).filter((l) => !loras.some((x) => x.ref.name === l.name))]
    // A page: every panel's people, the borders and the lettering kept; lettered bubbles: their words kept.
    const keep = pageOf
      ? `This picture is a ${pageOf.style} page of ${pageOf.panels} panels: make every appearance of each person in every panel look exactly like their reference, keeping each panel's framing and pose, the panel borders, the speech bubbles and every word in them exactly as they are.`
      : letter !== 'none'
        ? 'Keep the speech bubbles and every word in them exactly as they are.'
        : ''
    const follow = facesPassRequest({ characters: pictured, edit, aspect, angles: d.angles, cast: pageOf ? undefined : roster, place: pageOf ? undefined : (opts.after?.id ?? d.place?.id), origin: opts.origin, projectId: adv.projectId, loras: editLoras.length ? editLoras : undefined, meta, style: [keep, storyEditStyle(s), opts.panelOfPage?.editStyle].filter(Boolean).join(' ') || undefined })
    // The painting's picture goes first; if the repaint fails the painting stands as the turn's still (a draft). Only
    // the repaint counts as the characters' picture.
    if (follow) {
      // The painter leaves its GPU for the editor when they share a ComfyUI; a clip chained after a repaint that failed
      // still goes on, on the painting (`skip`).
      req.then = { request: follow, into: 'images', fallback: true, skip: true, free: true }
      req.characterIds = undefined
      req.params = { ...req.params, storyStage: 'draft' }
    }
  }
  return req
}

/**
 * Plan a still for a turn and build its request (not submitted) — always one picture. A moment with more lines than
 * one picture has room for (with bubbles on) is laid out as a page of up to three panels on a model that letters
 * (`page-layout.ts`: panels, people and bubbles as boxes — each later panel closer on the speakers of its lines, the
 * same place and people); on other models the first lines get bubbles. The story model writes the prompt for the
 * image model's format (`prompt-writer.ts`) unless the story switched that off. `keyframe` = a clip's start frame (no
 * bubbles lettered in it).
 */
export async function planStill(
  adv: Adventure,
  target: StoryAction,
  opts: { focus?: string; aspect: string; origin?: GenRequest['origin']; reuse?: boolean; flow?: FlowRun; directed?: Directed; keyframe?: boolean }
): Promise<StillPlan> {
  const s = adv.settings
  const loras = await loraInfo(s.imageGen?.loras)
  // Resolve Automatic before planning so the director writes for the model that will run (a clip's keyframe uses the clip's own plan).
  const d = opts.directed ?? (await direct(adv, target, { focus: opts.focus, format: expectedStillFormat(adv, target, loras, opts.focus, opts.flow), reuse: opts.reuse, run: opts.flow }))
  // A manga / manhwa / comic story: every See is a page (`manga-page.ts`) — never a clip's keyframe, never offline
  // (the phone's own model draws one picture; a page put together needs the PC).
  const pageMode = !opts.keyframe && !useOffline.getState().offline ? pageModeOf(d.adv, [s.imageGen?.trigger, s.imageGen?.style].filter(Boolean).join(' ')) : undefined
  if (pageMode) return planPagePicture(adv, target, d, loras, pageMode, opts)
  // Bubbles in this style, on a model that letters them? Then a busy moment is a page of panels in one picture.
  const guess = stillRecipe(adv, { refs: d.characters.some((c) => characterRefs(c, 1).length > 0) || !!d.placeRef, placeOnly: !d.characters.length, people: d.characters.length > 0, loras, flow: opts.flow })
  const lettered = !opts.keyframe && wantsBubbles(d.adv, comicStyle(d.adv, guess.recipe, guess.model, loras, s.imageGen?.trigger, promptFormat(guess.recipe?.id, guess.model, { refs: guess.refs })))
  const paged = lettered && s.imageGen?.panels !== false && letterMode(d.adv, guess.recipe?.id) !== 'none'
  const groups = panelLines(d.shot.lines, paged)
  let page: StoryShot[] | undefined
  if (groups.length > 1) {
    page = [{ ...d.shot, lines: groups[0] }]
    let before = d.shot.subjects
    for (const lines of groups.slice(1)) {
      const shot = panelShot(d.shot, lines, before)
      before = shot.subjects
      page.push(shot)
    }
  }
  const writing = s.imageGen?.writePrompt !== false && !useOffline.getState().slowText
  const llmFor = (): LlmChoice | undefined => (opts.flow ? textOf(opts.flow, d.adv) : undefined) ?? storyModel(d.adv)
  // The page storyboarded: each panel's camera (shot, angle, lens), how its movement is drawn and its effects —
  // planned by the story model like a manga / manhwa artist would, else the panels' own shots.
  let plans: PanelPlan[] | undefined
  const llm = writing && page ? llmFor() : undefined
  if (page && llm) {
    const style = pageStyleFor([guess.recipe?.family, guess.model, s.imageGen?.trigger, ...(d.adv.tags ?? [])].filter(Boolean).join(' '), s.imageGen?.pageStyle)
    const board = (): Promise<PanelPlan[] | undefined> => planPanels({ passage: target.text, shot: d.shot, groups, style, llm })
    plans = await (opts.flow ? opts.flow.step('text', board) : board())
    if (plans) page = page.map((shot, i) => withPanelCamera(shot, plans![i]))
  }
  const editLoras = await storyEditLoras(s)
  // The prompt written for the image model by the story model, as a text step of the story's plan.
  const write = !writing
    ? undefined
    : (draft: string, format: FormatInfo, lettering: boolean, absent: string[], comic: boolean): Promise<string> => {
          const llm = llmFor()
          if (!llm) return Promise.resolve(draft)
          const ask = (): Promise<string> => writeStillPrompt({ turn: target, shot: d.shot, format, draft, llm, absent, lettering, comic })
          return opts.flow ? opts.flow.step('text', ask) : ask()
        }
  const req = await stillRequest(adv, target, d, loras, { ...opts, lines: groups[0] ?? [], page, plans, editLoras, write })
  return { req, shot: d.shot, adv: d.adv, characters: d.characters }
}

// ─── Pages: a manga / manhwa / comic story's See ─────────────────────────────

type PageColor = 'color' | 'bw'

/** A page in colour or black and white: the story's choice, else by its kind (manga black and white, the rest colour). */
export function pageColorOf(adv: Pick<Adventure, 'settings'>, style: PageStyle): PageColor {
  return adv.settings.imageGen?.pageColor ?? (style === 'manga' ? 'bw' : 'color')
}

/** "black-and-white manga page read right to left" — what kind of page, in words. */
function pageWords(style: PageStyle, color: PageColor): string {
  const tone = color === 'bw' ? 'black-and-white' : 'full-colour'
  return style === 'manga' ? `${tone} manga page read right to left` : style === 'manhwa' ? `${tone} manhwa / webtoon strip read top to bottom` : `${tone} comic book page read left to right`
}

/** How each kind of page is drawn (added to its prompt; the story's own look decides the rest). */
function pageCraft(style: PageStyle, color: PageColor): string {
  const shade = color === 'bw' ? 'crisp ink line art, screentone shading' : 'clean line art, rich colour with cel shading'
  if (style === 'manhwa') return `Manhwa craft: ${MANHWA_CRAFT}${color === 'bw' ? ', but in black and white with screentone' : ''}`
  if (style === 'manga') return `Manga craft: a different camera in every panel, ${shade}, concentration and speed lines where things move or hit`
  return `Comic craft: a different camera in every panel, bold inks, ${color === 'bw' ? 'black and white with hatching' : 'flat bright colours'}, dynamic angles, motion lines and impact bursts`
}

/** The colour rule said outright (a page drew panels in colour on a black-and-white manga page). */
function colorRule(color: PageColor): string {
  return color === 'bw' ? 'Black and white only: ink and screentone shading, no colour anywhere' : 'Full colour: every panel coloured, the colours from the scene and its light'
}

/** How a page is drawn: from layout boxes (a model that reads them), the editor filling the coloured layout, or panel by panel. */
function pageMethodFor(adv: Adventure, run: ReturnType<typeof stillRecipe>, flow?: FlowRun): { method: 'boxes' | 'layout' | 'panels'; editor?: RecipeInfo } {
  const s = adv.settings
  const chosen = s.imageGen?.pageMethod
  const editor = run.recipe && takesImages(run.recipe) && run.recipe.mode === 'reference' && !run.recipe.id.startsWith('phone') ? run.recipe : editRecipeFor(flow)
  if (chosen === 'panels') return { method: 'panels' }
  if (chosen === 'layout') return editor ? { method: 'layout', editor } : { method: 'panels' }
  if (chosen === 'boxes' && run.recipe && BOX_PAINTERS.includes(run.recipe.id)) return { method: 'boxes' }
  // Automatic: panel by panel — the only way every panel keeps its exact shape, camera and staging. Measured on the
  // 4080: Qwen Image 2.1 Edit filling the coloured layout lettered well but re-laid the page out in every try (split
  // panels, painted gutters); MOSS-Image from boxes moved panels, repeated lines and added people.
  return { method: 'panels' }
}

/** The page's caption: what kind of page, its craft, the look, who is in it (the same people throughout). */
function pageCaptionOf(page: MangaPage, look: string, lettered: boolean, color: PageColor): string {
  const seen = new Map<string, string | undefined>()
  for (const s of page.panels.flatMap((p) => p.shot.subjects)) if (!seen.has(s.name) || (!seen.get(s.name) && s.look)) seen.set(s.name, s.look)
  const people = [...seen].map(([name, l]) => (l ? `${name} (${l})` : name))
  const n = page.panels.length
  return [
    n > 1 ? `A ${pageWords(page.style, color)} with ${n} panels, thin black borders and white gutters` : `A single-panel ${pageWords(page.style, color)}`,
    pageCraft(page.style, color),
    colorRule(color),
    look.trim(),
    people.length ? `The same ${people.length === 1 ? 'character' : 'characters'} throughout: ${people.join(', ')}, each looking exactly the same in every panel` : '',
    lettered ? 'Every balloon holds exactly the words given, cleanly hand-lettered; sound effects only where given, drawn into the art; no other text anywhere' : 'No text, letters or speech balloons anywhere: the lettering is added afterwards'
  ]
    .filter(Boolean)
    .join('. ')
    .replace(/\.\./g, '.')
}

/** Where a balloon sits in its panel, in words ("at the top right, above Kael"). */
function balloonWhere(l: ShotLine, koma: MangaPage['panels'][number]['koma']): string {
  const b = l.box
  if (!b) return ''
  const inner = koma.inner
  const cx = (b.x + b.w / 2 - inner.x) / Math.max(0.01, inner.w)
  const cy = (b.y + b.h / 2 - inner.y) / Math.max(0.01, inner.h)
  const v = cy < 0.34 ? 'top' : cy > 0.66 ? 'bottom' : 'middle'
  const h = cx < 0.34 ? 'left' : cx > 0.66 ? 'right' : 'centre'
  return `at the ${v === 'middle' && h === 'centre' ? 'centre' : `${v} ${h}`}${l.kind !== 'narration' && l.speaker && l.x !== undefined ? `, above ${l.speaker}` : ''}`
}

/**
 * A See on a manga / manhwa / comic story: the story model storyboards the page (how many panels, each one's camera and
 * craft, which line goes where, narration captions), the panels are laid out (`manga-page.ts`) and the page is drawn
 * as `pageMethodFor` says — one render from boxes or from the coloured layout (that model letters every balloon; main
 * reads them back and Stitch covers any it got wrong), or one render per panel put together by main and lettered by
 * Stitch.
 */
async function planPagePicture(adv: Adventure, target: StoryAction, d: Directed, loras: LoraInfo[], style: PageStyle, opts: { aspect: string; origin?: GenRequest['origin']; flow?: FlowRun }): Promise<StillPlan> {
  const s = adv.settings
  const lines = d.shot.lines
  const { min, max } = panelRange(style, lines.length, s.imageGen?.pagePanels)
  const writing = s.imageGen?.writePrompt !== false && !useOffline.getState().slowText
  const llm = writing ? ((opts.flow ? textOf(opts.flow, d.adv) : undefined) ?? storyModel(d.adv)) : undefined
  const color = pageColorOf(adv, style)
  let plans: PagePanelPlan[] | undefined
  if (llm) {
    const board = (): Promise<PagePanelPlan[] | undefined> => planPage({ passage: target.text, shot: d.shot, lines, style, min, max, llm, color })
    plans = await (opts.flow ? opts.flow.step('text', board) : board())
  }
  plans ??= panelsFromLines(d.shot, lines, style, s.imageGen?.pagePanels)
  const page = mangaPage(d.shot, lines, plans, style, `${target.id}|${textSig(target.text)}`)
  const pictured = d.characters.filter((c) => characterRefs(c, 1).length > 0)
  const run = stillRecipe(adv, { refs: pictured.length > 0 || !!d.placeRef, placeOnly: !pictured.length, people: pictured.length > 0, loras, flow: opts.flow })
  const { method, editor } = pageMethodFor(adv, run, opts.flow)
  const lettered = s.imageGen?.lettering !== 'stitch' && method !== 'panels'
  const look = [s.imageGen?.trigger].filter(Boolean).join(', ')
  const format = promptFormat(run.recipe?.id, run.model, { refs: run.refs })
  const absent = strayNames(d.adv, d.shot)
  const pageId = nanoid(10)
  const meta = {
    storyLines: page.lines,
    storyPage: page.panels.length,
    storyPageStyle: style,
    storyPageMode: true,
    storyBubbles: true,
    storyTextSig: d.shot.textSig,
    storyLocation: d.shot.location.id,
    storyPlace: d.shot.location.name,
    ...(d.shot.setting ? { storySetting: d.shot.setting } : {}),
    storyFormat: format.format,
    storyPeopleNames: d.shot.subjects.map((x) => x.name),
    ...(lettered ? { storyLettering: method === 'boxes' ? 'boxes' : 'prose' } : {})
  }
  const aspect = page.layout.aspect
  const panelRequests = async (check = false): Promise<GenRequest[]> => (await panelRequestsOf({ adv, target, d, loras, page, pageId, style, color, flow: opts.flow }, check)).reqs
  // A page drawn in one render carries its layout and the panel-by-panel requests: main checks the page kept the
  // layout (a split or moved panel is drawn again once, then made panel by panel — exact by construction).
  const checked = async (): Promise<Record<string, unknown>> => ({ storyKoma: page.layout, storyPageFallback: await panelRequests() })
  if (method === 'boxes') {
    // MOSS-Image / Ideogram 4: every panel, person and balloon as a box; the editor then puts the characters in.
    const boxes = pageBoxes(page, (p) => `${panelWho(p)}.${p === page.panels[0] ? ` ${pageSetting(d.shot)}.` : ''}`).filter((b) => lettered || b.kind !== 'text')
    const req = sceneImageRequest({ prompt: pageCaptionOf(page, look, lettered, color), characters: [], aspect, origin: opts.origin, projectId: adv.projectId, recipeId: run.recipe?.id, extraParams: run.model ? { model: run.model } : undefined, loras: lorasFor(run.recipe, loras), negative: negativeFor(format), formatted: true, meta, facesPass: false })
    Object.assign(req, withImageSettings(req, s.imageRecipeId, s.imageGen?.params))
    req.params = { ...req.params, boxes }
    const edit = pictured.length && s.imageGen?.faces !== false ? editRecipeFor(opts.flow) : undefined
    const follow = edit ? facesPassRequest({ characters: pictured, edit, aspect, angles: d.angles, origin: opts.origin, projectId: adv.projectId, meta, style: [`This picture is a ${style} page of ${page.panels.length} panels: make every appearance of each person in every panel look exactly like their reference, keeping each panel's framing and pose, the panel borders, the balloons and every word in them exactly as they are.`, `${colorRule(color)}.`, storyEditStyle(s)].filter(Boolean).join(' ') }) : undefined
    const check = await checked()
    if (follow) {
      follow.params = { ...follow.params, ...check }
      req.then = { request: follow, into: 'images', fallback: true, skip: true, free: true }
      req.characterIds = undefined
    } else req.params = { ...req.params, ...check }
    return { req, shot: d.shot, adv: d.adv, characters: d.characters }
  }
  if (method === 'layout' && editor) {
    // The editor fills in the coloured layout: one picture of each person (as the camera sees them) after it.
    const cap = Math.max(0, (editor.params.find((p) => p.key === 'images')?.maxItems ?? 4) - 1)
    const refs: { c: Character; id: ID }[] = []
    for (const p of page.panels) {
      for (const sub of p.shot.subjects) {
        const c = characterById(sub.characterId)
        if (!c || refs.some((r) => r.c.id === c.id) || refs.length >= cap) continue
        const views = page.panels.flatMap((q) => q.shot.subjects.filter((x) => x.characterId === c.id).map((x) => x.angle))
        const most = views.sort((a, b) => views.filter((v) => v === b).length - views.filter((v) => v === a).length)[0]
        const id = characterRefsFor(c, most && views.filter((v) => v === most).length > views.length / 2 && most !== 'back' ? most : 'front', 1)[0]
        if (id) refs.push({ c, id })
      }
    }
    const named = new Set(refs.map((r) => r.c.name))
    // One line a panel: its camera and craft, who is in it and how, its lettering (the setting is said once for the
    // page — a panel described twice over was drawn as two).
    const panelsText = page.panels.map((p, i) => {
      const balloons = p.lines.map((l) => `${balloonLead(l)} "${l.text.replace(/[,;]\s*$/, '')}" in ${balloonWords(l)} ${balloonWhere(l, p.koma)}`.trim())
      const talk = p.lines.filter((l) => l.kind !== 'sfx').length
      return `Panel ${i + 1}, the ${p.koma.colorName} panel (${p.koma.where}): ${panelCraft(p, page.layout)}. ${panelWho(p)}.${balloons.length ? (lettered ? ` Lettering: ${balloons.join('; ')}.` : talk ? ` Leave room for ${talk} balloon${talk === 1 ? '' : 's'} near the top; draw no lettering.` : ' Draw no lettering.') : ''}`
    })
    const unpictured = [...new Map(page.panels.flatMap((p) => p.shot.subjects).filter((x) => !named.has(x.name) && x.look).map((x) => [x.name, x.look])).entries()].map(([n, l]) => `${n}: ${l}`)
    const prompt = [
      `Turn this page layout (@image1) into a finished ${pageWords(style, color)} with exactly ${page.panels.length} panel${page.panels.length === 1 ? '' : 's'}. Keep the layout exactly: every flat-coloured shape is one panel — keep each panel's shape, size and place, the thin black borders and the white gutters between them. Never split a panel into smaller ones, never add or merge panels.`,
      // a colour left showing (a magenta glow where the magenta panel was) — said outright
      `The flat colours only mark where each panel is: none of them may show in the finished page — paint over every colour completely; ${color === 'bw' ? 'the page is black and white, shaded with screentone only' : "the page is in full colour, its colours only from the scene and its light"}.`,
      pageCraft(style, color) + '.',
      look ? `Look: ${look}.` : '',
      // the story's image style's own line for the editor ("keep it black-and-white with screentone…")
      storyEditStyle(s) ?? '',
      `Setting of every panel: ${pageSetting(d.shot)}.`,
      ...panelsText,
      refs.length ? `The characters: ${refs.map((r, k) => `@image${k + 2} is ${r.c.name}`).join(', ')} — draw each exactly like their picture (face, hair, body, outfit) in every panel they appear in, never mixing their looks.` : '',
      unpictured.length ? `Without a picture: ${unpictured.join('; ')}.` : '',
      lettered ? 'All lettering is clean black hand-lettered comic text inside its balloon or caption box, exactly the words given; the sound effects given are drawn into the art as big hand-drawn manga onomatopoeia where they are placed; no other text or captions anywhere.' : 'No text, letters or balloons anywhere.'
    ]
      .filter(Boolean)
      .join('\n')
    const req: GenRequest = {
      recipeId: editor.id,
      params: { prompt, images: refs.map((r) => r.id), komaLayout: page.layout, aspect, ...(editor.params.some((p) => p.key === 'sizeFrom') ? { sizeFrom: 'reference' } : {}), ...meta },
      origin: opts.origin,
      projectId: adv.projectId,
      characterIds: refs.map((r) => r.c.id)
    }
    const editLoras = await storyEditLoras(s)
    if (editLoras.length && editor.params.some((p) => p.type === 'loras')) req.params.loras = editLoras
    Object.assign(req.params, await checked())
    return { req: withEditSettings(req), shot: d.shot, adv: d.adv, characters: d.characters }
  }
  // Panel by panel: each painted alone in its panel's shape (its characters put in by the editor as usual); main puts the
  // page together — after every panel passed its check, when a model that can see is set up.
  const checking = s.imageGen?.panelChecks !== false && canCheckPanels()
  const { reqs, checks } = await panelRequestsOf({ adv, target, d, loras, page, pageId, style, color, flow: opts.flow }, checking)
  return { req: reqs[0], reqs, ...(checks.length ? { checks } : {}), shot: d.shot, adv: d.adv, characters: d.characters }
}

/** The pieces of a page plan the panel-by-panel requests need. */
interface PanelJob {
  adv: Adventure
  target: StoryAction
  d: Directed
  loras: LoraInfo[]
  page: MangaPage
  pageId: string
  style: PageStyle
  color: PageColor
  flow?: FlowRun
}

/** A page's panels as renders of their own: each panel's exact shape, camera and staging; main puts the page together. */
/** What a disfigured panel looks like, for models that take a negative prompt. */
const PANEL_NEGATIVE = 'deformed, disfigured, extra limbs, extra fingers, fused fingers, mutated hands, melted face, duplicate person, malformed body'

async function panelRequestsOf({ adv, target, d, loras, page, pageId, style, color, flow }: PanelJob, check = false): Promise<{ reqs: GenRequest[]; checks: PanelCheck[] }> {
  const editLoras = await storyEditLoras(adv.settings)
  const reqs: GenRequest[] = []
  const checks: PanelCheck[] = []
  const compose = { pageId, count: page.panels.length, actionId: target.id, layout: page.layout, lines: page.lines }
  const origin = { type: 'adventure' as const, id: adv.id, sub: `page:${target.id}` }
  for (const [i, p] of page.panels.entries()) {
    const size = komaRenderSize(p.koma, page.layout)
    const chars = d.characters.filter((c) => p.shot.subjects.some((x) => x.characterId === c.id))
    // each person's reference as they're turned in this panel (a profile panel gets their profile)
    const dp: Directed = { ...d, shot: p.shot, characters: chars, angles: Object.fromEntries(chars.map((c) => [c.id, p.shot.subjects.find((x) => x.characterId === c.id)?.angle ?? d.angles[c.id]])) }
    const craft = [colorRule(color), energyWords(panelEnergy(p.plan), style), ANATOMY, p.plan.composition ? `Composition: ${p.plan.composition}` : '', p.plan.background ? `Background: ${p.plan.background}` : '', p.plan.effects?.length ? `Drawn effects: ${p.plan.effects.join(', ')}` : '', `A panel of a ${pageWords(style, color)}`].filter(Boolean).join('. ')
    const req = await stillRequest(adv, target, dp, loras, { aspect: size.aspect, flow, lines: p.lines, editLoras, panelOfPage: { width: size.width, height: size.height, craft, editStyle: `${colorRule(color)}. Keep the panel's camera exactly as painted — the same framing (how close it is), angle, crop and composition; change only how each person looks. Keep every person turned and placed exactly as painted: ${panelWho(p)}.${p.plan.angle === 'over-the-shoulder' ? ` The dark, out-of-focus shoulder in the near foreground stays exactly as it is — it's ${p.plan.over && p.plan.over !== 'player' ? `${p.plan.over}'s` : `the player's`}, seen from behind.` : ''}`, lead: `${komaShape(p.koma, page.layout)[0].toUpperCase()}${komaShape(p.koma, page.layout).slice(1)}: ${panelCamera(p)}. ${panelWho(p)}` } })
    const stamp = (r: GenRequest): GenRequest => ({ ...r, origin, label: r.label, params: { ...r.params, storyPageCompose: { ...compose, index: i } } })
    const out = stamp(req)
    if (out.then) out.then = { ...out.then, request: stamp(out.then.request) }
    // a painter that takes a negative prompt is also told what a disfigured panel looks like
    const painter = useGen.getState().recipes.find((r) => r.id === out.recipeId)
    if (painter?.params.some((x) => x.key === 'negative')) out.params = { ...out.params, negative: [typeof out.params.negative === 'string' ? out.params.negative : '', PANEL_NEGATIVE].filter(Boolean).join(', ') }
    if (check) {
      const c = panelCheck(i, out, {
        brief: `${komaShape(p.koma, page.layout)}: ${panelCamera(p)}. ${panelWho(p)}. ${p.plan.action ?? ''}`.trim(),
        camera: panelCamera(p),
        people: p.shot.subjects.map((x) => ({ c: chars.find((c) => c.id === x.characterId), name: x.name, look: x.look, where: `on the ${x.position === 'center' ? 'middle' : x.position}, ${x.facing}`, angle: x.angle })),
        style: [adv.settings.imageGen?.trigger, colorRule(color)].filter(Boolean).join('. '),
        overShoulder: p.plan.angle === 'over-the-shoulder'
      })
      checks.push(c)
      reqs.push(c.req)
    } else reqs.push(out)
  }
  return { reqs, checks }
}

/** Render a still for a turn — more than one when its lines need the room. The images attach to the action as they finish. */
export async function seeAction(adv: Adventure, target: StoryAction, focus?: string, opts: { replaces?: ID } = {}): Promise<GenJob[]> {
  return withStoryRun({ kind: 'adventures', id: adv.id }, true, async (flow) => {
    const origin = { type: 'adventure' as const, id: adv.id, sub: target.id }
    const plan = await planStill(adv, target, { focus, aspect: stillAspect(adv), origin, flow })
    const label = `See · ${adv.title}`.slice(0, 60)
    // a regenerated picture takes the old one's place on the turn (main moves the old one to the Trash)
    const stamp = (r: GenRequest): void => {
      if (opts.replaces) r.params = { ...r.params, storyReplaces: opts.replaces }
    }
    const named = (req: GenRequest): GenRequest => {
      req.label = label
      stamp(req)
      if (req.then) {
        req.then.request.label = label
        stamp(req.then.request)
      }
      return req
    }
    // On the planned ComfyUI; the images' turn on a shared GPU lasts until every picture of the moment is in (repaints too).
    // A page made panel by panel: every panel's render (main puts the page together and gives it to the turn).
    const reqs = plan.reqs ?? [plan.req]
    const jobs = await flow.hold(
      'images',
      async () => {
        const out: GenJob[] = []
        for (const r of reqs) out.push(...(await useGen.getState().submit(flow.pin(named(r)))))
        return out
      },
      async (j) => {
        if (!j[0]) return
        // A repaint that failed leaves its draft as the still: the moment's other pictures and the place go on from it.
        const results = await Promise.all(j.map((x) => chainResult(x.id)))
        const done = results[0]
        noteDraft(adv, done)
        // every panel looked at (and repaired / drawn again) before main puts the page together
        if (plan.checks?.length) {
          const checks = plan.checks
          void withStoryRun({ kind: 'adventures', id: adv.id }, true, (run) => checkPanels(checks, j, run)).catch((err) => console.warn('[stories] panel checks stopped:', err))
        }
        if (plan.reqs) return
        const first = done.outputs[0] ? db.get('assets', done.outputs[0]) : undefined
        if (!first) return
        // The first still in a place (on each side of it) becomes its look for later visits — not a page of panels.
        if (!first.params?.storyPage) void rememberPlaceStill(adv.id, plan.shot.location.id, first.id, plan.shot.setting)
      }
    )
    return jobs
  })
}

/** Stories told this session that a repaint couldn't put their characters in. */
const toldDraft = new Set<ID>()

/** The repaint that puts the characters in failed and the painting stands as the picture: say so once per story — who, and why. */
function noteDraft(adv: Pick<Adventure, 'id'>, r: ChainResult): void {
  if (r.stage !== 'draft' || toldDraft.has(adv.id)) return
  toldDraft.add(adv.id)
  const who = (r.failed?.characterIds ?? []).map((id) => characterById(id)?.name).filter((n): n is string => !!n)
  toast.error(`Couldn’t put ${who.length ? andList(who) : 'the characters'} in the picture`, `${r.failed?.error ? `${r.failed.error} — ` : ''}the painting before the repaint stands as the still.`)
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/**
 * The clip this one carries straight on from: the clip of the nearest turn before with a shot (passages without one in
 * between are fine), in the same place, made for that turn's words, with no still of that moment made after it, and
 * showing everyone in this shot. Else none: the clip starts on the turn's own still, or a keyframe.
 */
export function previousClip(adv: Adventure, target: StoryAction, shot: StoryShot, aspect: string): Asset | undefined {
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  for (const a of adv.actions.slice(Math.max(0, idx - 6), Math.max(0, idx)).reverse()) {
    const live = liveShot(a)
    if (!live) continue
    if (live.location.id !== shot.location.id || !sameSide(live.setting, shot.setting)) return undefined
    const media = (a.media ?? []).map((m) => ({ kind: m.kind, asset: db.get('assets', m.assetId) })).filter((m) => madeFor(m.asset, a))
    const clip = [...media].reverse().find((m) => m.kind === 'video')?.asset
    if (!clip || clip.params?.storyLocation !== shot.location.id || !fitsAspect(clip, aspect)) return undefined
    // A still of that moment made after the clip: the story's picture moved on from its last frame.
    if (media.some((m) => m.kind === 'image' && (m.asset?.createdAt ?? 0) > (clip.createdAt ?? 0))) return undefined
    // Everyone in this shot is in the clip: else they'd appear from nowhere on its last frame.
    const ids = clip.characterIds ?? []
    const named = peopleIn(clip)
    return shot.subjects.every((x) => (x.characterId ? ids.includes(x.characterId) : !named || among([x.name], named))) ? clip : undefined
  }
  return undefined
}

/** Stories told this session that their automatic clips are skipped. */
const toldNoClips = new Set<ID>()

/**
 * Should a new turn get its clip on its own? Auto clips are on and a video model is listed (none at all: the phone app
 * offline) — and one can run: else the clip is skipped (said once per story) instead of painting a keyframe for nothing.
 */
export function autoClips(adv: Adventure): boolean {
  if (!adv.settings.autoAnimate || !hasRecipeKind('video')) return false
  if (clipsRunnable()) return true
  if (!toldNoClips.has(adv.id)) {
    toldNoClips.add(adv.id)
    toast.info('Clips are skipped for now', clipRecipe({ videoRecipeId: adv.settings.videoRecipeId, characters: [] }).why ?? 'No video model can run yet.')
  }
  return false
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
  // No video model that can run: say so before anything is planned, spoken or painted.
  if (!clipsRunnable()) throw new Error(clipRecipe({ videoRecipeId: s.videoRecipeId, characters: [] }).why ?? 'Clips need a video model (MiniMax H3) — install it from the Models page.')
  const vloras = await loraInfo(s.videoGen?.loras)
  // Reuse this turn's plan (a still was just planned for it), else plan now.
  // The director writes the keyframe's image prompt; the H3 prompt is assembled from the plan.
  const iloras = await loraInfo(s.imageGen?.loras)
  const d = await direct(adv, target, { format: expectedStillFormat(adv, target, iloras, undefined, flow), clip: true, reuse: true, run: flow })
  adv = d.adv
  target = adv.actions.find((a) => a.id === target.id) ?? target
  const shot = d.shot
  const pick = clipRecipe({ videoRecipeId: s.videoRecipeId, characters: d.characters })
  if (!pick.recipe) throw new Error(pick.why ?? 'Clips need a video model.')
  const video = pick.recipe
  const path = pick.path
  const comic = comicStyle(adv, video, s.videoGen?.model, vloras, s.videoGen?.trigger)

  // Continuity: same place, straight on from the last clip → start on its last frame.
  const prev = s.videoGen?.continuity !== false && shot.change === 'same' && shot.continuous ? previousClip(adv, target, shot, aspect) : undefined
  let firstFrame: string | undefined
  if (prev) firstFrame = await invoke('editor:lastFrame', prev.id).catch((err) => (console.warn('[stories] no last frame, starting fresh', err), undefined))

  // The exact lines, spoken in each speaker's voice and anchored from the first frame. They're spoken while the
  // keyframe renders: the voice engine and the image model overlap when they sit on different GPUs (on one GPU
  // the plan's steps take turns, as before).
  const wantVoices = s.videoGen?.voices !== false
  // Who speaks, read fresh (a card linked since the plan, a name that is one of the user's characters): their own voices.
  const people = storyPeople(adv)
  const speakers = [
    ...new Set(
      shot.lines
        .filter((l) => l.kind === 'speech')
        .map((l) => {
          const who = lineSpeaker(l, people)
          return who ? voiceCharacter(adv, who)?.id : undefined
        })
        .filter((x): x is ID => !!x)
    )
  ]
  const byName = new Map(shot.subjects.map((x) => [x.name, x]))
  const speaking: Promise<SpokenLines | null> =
    wantVoices && shot.lines.some((l) => l.kind === 'speech')
      ? flow
          .step('voice', () => speakLines(adv, shot.lines, { delivery: (l) => (l.speaker ? byName.get(l.speaker)?.expression : undefined) }))
          .then((sp) => {
            voiceNotes(adv, sp.notes)
            return sp
          })
          .catch((err) => {
            console.warn('[stories] dialogue voices unavailable, lines stay in the prompt', err)
            // Nobody's voice could say them (not even the narrator's): the clip model voices them itself.
            voiceNotes(adv, [`The clip’s lines couldn’t be spoken in the characters’ voices (${errorText(err)}) — the video model voices them itself.`])
            return null
          })
      : Promise.resolve(null)
  // FastH3 Omni hears who speaks: each on-screen speaker's voice as an <Audio> reference (their sample, or a line in their
  // voice). Someone heard off screen has no face in the clip to give it to.
  const onScreen = speakers.filter((id) => d.characters.some((c) => c.id === id))
  const voicing: Promise<Record<ID, ID>> =
    path === 'reference' && wantVoices && onScreen.length
      ? flow
          .step('voice', () => voiceReferences(onScreen.map((id) => characterById(id)).filter((c): c is Character => !!c), 3))
          .catch(() => ({}))
      : Promise.resolve({})
  const dropSpoken = (): void => void speaking.then((sp) => sp && invoke('assets:delete', sp.asset.id, true)).catch(() => {})

  try {
    // FastH3 without continuity animates a keyframe: the turn's still when it fits the clip, else a fresh one from the plan.
    // FastH3 Omni starts on the turn's still too, so the clip is the picture the reader saw coming to life.
    let keyframeAssetId: ID | undefined
    let keyframeRequest: GenRequest | undefined
    // A still made for other words (before a Retry or an Edit) isn't this passage's start frame.
    const still = firstFrame ? undefined : wholeFirst(target.media).find((m) => fitsAspect(db.get('assets', m.assetId), aspect) && madeFor(db.get('assets', m.assetId), target))
    const takesFrame = path !== 'custom' || video.params.some((p) => p.key === 'firstFrame' || p.type === 'image')
    if (path !== 'reference' && !firstFrame && takesFrame) {
      if (still) keyframeAssetId = still.assetId
      else {
        // The clip's own plan: the keyframe and the clip's prompt are the same shot. It goes to the queue with the clip
        // as one chain (painted, the characters put in, then animated), so the clip comes even if this window closes.
        keyframeRequest = (await planStill(adv, target, { aspect, reuse: true, flow, directed: d, keyframe: true, origin: { type: 'adventure', id: adv.id, sub: target.id } })).req
        const stage = (r: GenRequest): GenRequest => ({ ...r, params: { ...r.params, storyKeyframe: true }, ...(r.then ? { then: { ...r.then, request: stage(r.then.request) } } : {}) })
        keyframeRequest = stage(keyframeRequest)
      }
    } else if (path === 'reference' && still) firstFrame = still.assetId

    // The lines are spoken first: the chain needs its guide when it's handed over.
    const [spoken, voiceRefs] = await Promise.all([speaking, voicing])
    // The clip lasts as long as its lines (2–15 s); without lines the Clip length setting applies.
    let lines = shot.lines
    let duration = s.videoGen?.duration ?? 5
    if (lines.length) {
      const timed = spoken ?? estimateTimings(lines)
      lines = timed.lines
      duration = clampClip(timed.duration)
    }
    return await animateScene({
      prompt: '',
      promptFor: (p, tags) => clipPrompt(shot, lines, { trigger: s.videoGen?.trigger, path: p, tags, chained: !!firstFrame, voiced: !!spoken }),
      characters: d.characters,
      angles: d.angles,
      placeRef: d.placeRef,
      keyframeAssetId,
      firstFrame,
      voiceGuide: spoken?.asset.id,
      keyframeRequest,
      chain: !!keyframeRequest,
      keepKeyframe: true,
      between: flow.between,
      voiceIds: onScreen,
      voiceRefs,
      // The story's lines are its own business (spoken above, or left to the model when the story says so).
      autoVoices: false,
      refVideo: s.videoGen?.refClip && prev ? prev.id : undefined,
      aspect,
      duration,
      origin: { type: 'adventure', id: adv.id, sub: target.id },
      projectId: adv.projectId,
      onStage,
      videoRecipeId: s.videoRecipeId,
      // every setting of the chosen video model the story set (side panel → Clips → settings), only keys that model has
      videoParams: { ...clipSettings(s), model: s.videoGen?.model },
      // Auto unless the story says: the best the GPU that renders it holds (low quality is what smears and morphs).
      quality: s.videoGen?.quality ?? 'auto',
      loras: lorasFor(video, vloras),
      meta: { storyLines: lines, storyTextSig: shot.textSig, storyLocation: shot.location.id, storyPlace: shot.location.name, ...(shot.setting ? { storySetting: shot.setting } : {}), storyBubbles: comic, storyPeople: peopleAt(shot), storyPeopleNames: shot.subjects.map((x) => x.name), ...(firstFrame && prev ? { chainedFrom: prev.id } : {}) },
      // The clip on the ComfyUI the plan picked, as its step.
      pin: flow.pin,
      step: flow.step
    })
  } finally {
    dropSpoken()
  }
}

/** The settings the story chose for its clips' video model (keys that model really has). */
function clipSettings(s: AdventureSettings): Record<string, unknown> {
  const recipe = useGen.getState().recipes.find((r) => r.id === s.videoRecipeId)
  const keys = new Set(recipe?.params.map((p) => p.key))
  return Object.fromEntries(Object.entries(s.videoGen?.params ?? {}).filter(([k, v]) => keys.has(k) && v !== undefined && v !== null))
}

/** The story just before a turn, for a helper that reads one passage (who speaks a line). */
function before(adv: Adventure, target: StoryAction): string {
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const prior = (idx >= 0 ? adv.actions.slice(0, idx) : adv.actions).filter((a) => a.type !== 'see').slice(-2)
  return prior
    .map((a) => (isPlayerAction(a) ? playerLine(a.type, a.text) : a.text))
    .join('\n\n')
    .slice(-1200)
}

/**
 * Speak a turn aloud and attach the clip: the narrator reads the telling, and every quoted line is read by
 * whoever says it in their own voice (`narration.ts`).
 */
export async function narrateAction(adv: Adventure, target: StoryAction): Promise<Asset> {
  adv = latest(adv)
  target = adv.actions.find((a) => a.id === target.id) ?? target
  const text = isPlayerAction(target) ? playerLine(target.type, target.text) : target.text
  const settings = useSettings.getState().settings
  const voice = adv.settings.narrator ?? { connectorId: settings?.defaultVoice?.connectorId }
  const characters = charactersIn(adv, text)
  const connectorId = voice.connectorId ?? settings?.defaultVoice?.connectorId
  const assets = await withStoryRun({ kind: 'adventures', id: adv.id }, true, async (flow) => {
    // Who reads what: from the text, and for lines it leaves open the story model (a text step of the plan).
    const cast = await planNarration(adv, target, text, { ask: (fn) => flow.step('text', fn), llm: textOf(flow, adv), recent: before(adv, target) }).catch((err) => {
      console.warn('[stories] could not cast the narration, narrating plainly', err)
      return null
    })
    // Voices that perform audio tags (ElevenLabs v3 / v4) get the passage performed by the story model first.
    const { plan, text: spoken } = await performNarration(adv, text, cast, { ask: (fn) => flow.step('text', fn), llm: textOf(flow, adv) })
    // A voice step of the story's plan: the engine where it planned it, its turn on a shared GPU.
    return flow.step('voice', async () => {
      // A character's voice that can't speak (engine off or failing) gives only their lines to the narrator, with a note.
      const voiced = plan?.pieces.length
        ? await speakNarration(adv, target, text, plan).catch((err) => {
            // Only the narrator's own voice failing gets here: the plain narration below says so if it fails too.
            console.warn('[stories] narration with character voices failed, narrating plainly', err)
            return null
          })
        : null
      voiceNotes(adv, voiced?.notes ?? plan?.notes)
      return (
        voiced?.assets ?? [
          await invoke('voice:speak', {
            connectorId,
            text: spoken,
            voice,
            name: `${adv.title} · narration`,
            origin: { type: 'adventure', id: adv.id, sub: target.id },
            projectId: adv.projectId,
            characterIds: characters.map((c) => c.id)
          })
        ]
      )
    })
  })
  // The words it reads: shown with this version of the passage only (another version, an edit, has none yet).
  const sig = textSig(target.text)
  for (const x of assets) void db.patch('assets', x.id, { params: { ...(x.params ?? {}), storyTextSig: sig } }).catch(() => {})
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
    // What was made for the words the turn has now (not another version's, nor the old words' before an edit).
    const media = (a.media ?? []).filter((m) => {
      const asset = db.get('assets', m.assetId)
      return !asset || madeFor(asset, a)
    })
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


/** A request as the dev dump shows it: the recipe, the prompt, what it starts from, and the faces pass after it. */
function summarize(r: GenRequest): Record<string, unknown> {
  const p = r.params
  return {
    recipeId: r.recipeId,
    prompt: p.prompt,
    negative: p.negative,
    images: p.images,
    initImage: p.initImage,
    denoise: p.denoise,
    then: r.then ? { recipeId: r.then.request.recipeId, prompt: r.then.request.params.prompt, images: r.then.request.params.images } : undefined
  }
}

/**
 * Dev: the planned shot for a turn and every prompt built from it — the still (and its faces pass), the other panels,
 * the clip's prompt for both H3 paths — plus what the director was told about poses (carried state, the passage's
 * cues). Plans with the story model when the turn has no shot yet (or with `plan: true`); submits nothing.
 * `__storyMedia.dumpShot(advId, actionId, { plan, aspect })`.
 */
async function dumpShot(advOrId: Adventure | ID, actionOrId: StoryAction | ID, opts: { plan?: boolean; aspect?: string } = {}): Promise<Record<string, unknown>> {
  const adv = typeof advOrId === 'string' ? db.get('adventures', advOrId) : latest(advOrId)
  if (!adv) throw new Error('No such adventure')
  const id = typeof actionOrId === 'string' ? actionOrId : actionOrId.id
  const target = adv.actions.find((a) => a.id === id)
  if (!target) throw new Error('No such turn')
  const told = directorInput(adv, target)
  const plan = await planStill(adv, target, { aspect: opts.aspect ?? stillAspect(adv), reuse: !opts.plan })
  const timed = plan.shot.lines.length ? estimateTimings(plan.shot.lines).lines : []
  return {
    told,
    shot: plan.shot,
    still: summarize(plan.req),
    clip: {
      fast: clipPrompt(plan.shot, timed, { path: 'fast', tags: '', trigger: adv.settings.videoGen?.trigger }),
      reference: clipPrompt(plan.shot, timed, { path: 'reference', tags: '', trigger: adv.settings.videoGen?.trigger })
    }
  }
}

// Dev: plan a still for a turn that already has its shot (no director call) — `__storyMedia.planStill(adv, action, { aspect, reuse: true })`;
// `__storyMedia.dumpShot(advId, actionId)` = the shot and every prompt built from it; `castNarration(advId, actionId)` = who
// reads what and how it's performed for voices that take audio tags (no voice spoken).
// (Also in `--mode development` test builds, like `__chat`.)
async function castNarration(advId: ID, actionId: ID): Promise<unknown> {
  const adv = (db.get('adventures', advId) ?? (await invoke('db:get', 'adventures', advId))) as Adventure
  const target = adv.actions.find((a) => a.id === actionId)!
  const text = isPlayerAction(target) ? playerLine(target.type, target.text) : target.text
  const cast = await planNarration(adv, target, text, { recent: before(adv, target) })
  return performNarration(adv, text, cast)
}
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__storyMedia = { planStill, seeAction, animateAction, dumpShot, castNarration, bubbleLayers }
