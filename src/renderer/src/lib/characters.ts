// Character consistency: sheet slots, reference selection and scene requests
// that keep characters on-model across images and video.
import type { Character, GenFollowUp, GenJob, GenRequest, ID, ImageChoice, LoraRef, RecipeInfo, SheetSlot } from '@shared/types'
import { faceHidden } from '@shared/face'
import { invoke } from '@/lib/api'
import { imageChoice, withImageSettings } from '@/lib/image-settings'
import { buildPrompt, promptFormat } from '@/lib/prompt-format'
import { H3_OMNI_FILE, H3_REF2VA_FILE, H3_REF2VA_RECIPE, type VideoQuality } from '@shared/video-quality'
import { lipSyncPass, needsLipSyncPass, withLipSync } from './lip-sync'
import { hasVoice, quotedLines, spokenGuide, voiceReferences } from '@/lib/voice-refs'
import { db } from '@/stores/db'
import { chainResult, useGen, waitForChain } from '@/stores/gen'
import { toast } from '@/stores/toast'

export interface SlotDef {
  slot: SheetSlot
  label: string
  group: 'angles' | 'expressions' | 'lighting'
  /** Instruction appended to the edit prompt. */
  prompt: string
  /** The panel as Danbooru tags, for tag-trained models that paint it from words. */
  tags: string
  aspect: string
}

/**
 * What a sheet panel keeps from the character's reference (`label`): the same person — or, when their face is always
 * hidden (a mask, a helmet), the same mask with the face kept hidden ("identical face" made editors draw one) — in the
 * reference's own art style and finish, so steep angles don't drift into 3D renders. Never the words drawing, line
 * work, redraw or reference sheet: Qwen Image 2.1 Edit read them as a concept-art sketch and turned panels into one.
 */
export function keepWords(c: Pick<Character, 'appearance'>, label = '<image1>'): string {
  const who = faceHidden(c.appearance)
    ? `Keep the exact same character from ${label}: the same mask covering their whole face — the face stays completely hidden exactly as in ${label}, never a human face, skin, nose or mouth where the mask is — and the same hair or hood, body shape, outfit, accessories and markings.`
    : `Keep the exact same person from ${label}: identical face, hairstyle, hair colour, eye colour, skin tone, body shape, outfit, accessories and markings.`
  return `${who} Rendered exactly like ${label}: the same art style, colours, shading and finish, fully coloured and as polished as ${label} (a photograph stays a photograph), never turned into a 3D render. Plain light-grey studio background, soft even light, sharp focus.`
}

export const SHEET_SLOTS: SlotDef[] = [
  { slot: 'front', label: 'Front', group: 'angles', aspect: '3:4', tags: 'upper body, portrait, looking at viewer, facing viewer, expressionless', prompt: 'Head-and-shoulders portrait facing the camera straight on, neutral expression.' },
  { slot: 'three-quarter-left', label: '3/4 Left', group: 'angles', aspect: '3:4', tags: 'upper body, portrait, three-quarter view, looking to the side', prompt: 'Head-and-shoulders portrait, head turned three-quarters to their left.' },
  { slot: 'three-quarter-right', label: '3/4 Right', group: 'angles', aspect: '3:4', tags: 'upper body, portrait, three-quarter view, looking to the side', prompt: 'Head-and-shoulders portrait, head turned three-quarters to their right.' },
  { slot: 'profile-left', label: 'Profile L', group: 'angles', aspect: '3:4', tags: 'upper body, portrait, from side, profile, facing left', prompt: 'Strict side profile facing left, head and shoulders.' },
  { slot: 'profile-right', label: 'Profile R', group: 'angles', aspect: '3:4', tags: 'upper body, portrait, from side, profile, facing right', prompt: 'Strict side profile facing right, head and shoulders.' },
  { slot: 'back', label: 'Back', group: 'angles', aspect: '3:4', tags: 'upper body, from behind, facing away, back', prompt: 'Seen from directly behind, head and shoulders, showing the back of the hair and outfit.' },
  { slot: 'low-angle', label: 'Low angle', group: 'angles', aspect: '3:4', tags: 'cowboy shot, from below, looking down at viewer', prompt: 'Dramatic low-angle shot looking up at the character, waist up.' },
  { slot: 'high-angle', label: 'High angle', group: 'angles', aspect: '3:4', tags: 'cowboy shot, from above, looking up at viewer', prompt: 'High-angle shot looking down at the character, waist up.' },
  { slot: 'full-body', label: 'Full body', group: 'angles', aspect: '9:16', tags: 'full body, standing, arms at sides, shoes', prompt: 'Full-body standing pose from head to feet, arms relaxed, whole outfit visible including shoes.' },
  { slot: 'expr-happy', label: 'Joy', group: 'expressions', aspect: '1:1', tags: 'portrait, close-up, smile, happy, looking at viewer', prompt: 'Close-up portrait, genuinely happy, warm smile.' },
  { slot: 'expr-sad', label: 'Sorrow', group: 'expressions', aspect: '1:1', tags: 'portrait, close-up, sad, tears, looking at viewer', prompt: 'Close-up portrait, sad expression, glistening eyes.' },
  { slot: 'expr-angry', label: 'Anger', group: 'expressions', aspect: '1:1', tags: 'portrait, close-up, angry, furrowed brow, looking at viewer', prompt: 'Close-up portrait, furious expression, furrowed brow.' },
  { slot: 'expr-surprised', label: 'Surprise', group: 'expressions', aspect: '1:1', tags: 'portrait, close-up, surprised, wide-eyed, open mouth, looking at viewer', prompt: 'Close-up portrait, shocked and surprised, eyes wide.' },
  { slot: 'expr-neutral', label: 'Calm', group: 'expressions', aspect: '1:1', tags: 'portrait, close-up, calm, closed mouth, looking at viewer', prompt: 'Close-up portrait, calm and thoughtful expression.' },
  { slot: 'light-golden', label: 'Golden hour', group: 'lighting', aspect: '3:4', tags: 'upper body, portrait, outdoors, golden hour, sunlight, bokeh', prompt: 'Portrait lit by warm golden-hour sunlight from the side, outdoor bokeh.' },
  { slot: 'light-night', label: 'Night neon', group: 'lighting', aspect: '3:4', tags: 'upper body, portrait, night, neon lights, city lights', prompt: 'Portrait at night lit by magenta and teal neon signs.' },
  { slot: 'light-studio', label: 'Studio key', group: 'lighting', aspect: '3:4', tags: 'upper body, portrait, dramatic lighting, spotlight, dark background', prompt: 'Portrait with a dramatic studio key light and dark background.' },
  { slot: 'light-rim', label: 'Rim light', group: 'lighting', aspect: '3:4', tags: 'upper body, portrait, backlighting, rim light, dark background', prompt: 'Portrait with strong rim light outlining the silhouette, moody.' },
  { slot: 'light-overcast', label: 'Overcast', group: 'lighting', aspect: '3:4', tags: 'upper body, portrait, outdoors, overcast, cloudy sky, muted colors', prompt: 'Portrait under soft overcast daylight, muted tones.' }
]

export function slotsFor(detail: Character['sheetDetail']): SlotDef[] {
  return detail === 'studio' ? SHEET_SLOTS : SHEET_SLOTS.filter((s) => s.group === 'angles')
}

/** Automatic's editors, best first: Qwen Image 2.1 Edit, Flux 2 Klein, then MiniMax H3 Image (the heaviest). */
const EDIT_ORDER = ['qwen21-edit', 'flux2-klein', 'minimax-h3-image']

/** Said once a session: the chosen editor edits one picture, so work with several went to another. */
let toldOnePicture = false

/**
 * The app's image editor, for every edit (sheets, scenes with references, repaints, Character Studio's Edit, the agents'
 * edit tool): the one chosen in Settings → Images → Image edits, else Qwen Image Edit, else Flux 2 Klein, else MiniMax H3 Image.
 * `multiRef` = work with several pictures at once (a scene with its people, a repaint of everyone, a keyframe): only an
 * editor that takes them as references does it — Flux Kontext edits one picture (it stitches the rest beside it), so
 * Qwen / Klein stand in for it there.
 */
export function pickEditRecipe(recipes: RecipeInfo[] = useGen.getState().recipes, opts: { multiRef?: boolean } = {}): RecipeInfo | undefined {
  const chosen = imageChoice('edits').recipeId
  const mine = chosen ? recipes.find((r) => r.id === chosen && r.available && takesImages(r)) : undefined
  if (mine && (!opts.multiRef || mine.mode === 'reference')) return mine
  const ok = (r: RecipeInfo): boolean => !!r.available && !r.autoNsfw
  const first = (fits: (r: RecipeInfo) => boolean): RecipeInfo | undefined => EDIT_ORDER.map((id) => recipes.find((r) => r.id === id && fits(r))).find(Boolean)
  const auto = first(ok) ?? first((r) => !!r.available)
  if (mine && !toldOnePicture) {
    toldOnePicture = true
    toast.info(`${mine.name} edits one picture at a time`, auto ? `Pictures with several people use ${auto.name} instead.` : 'Pictures with several people are painted from words — install Qwen Image 2.1 Edit or Flux 2 Klein for them.')
  }
  return auto
}

/**
 * How many pictures an editor gets for one render at most (a repaint's own painting counts): Qwen Image 2.1 Edit reads
 * each at about a megapixel, so past six looks blend and memory and time balloon; Flux 2 Klein takes four.
 */
export function refBudget(recipe: RecipeInfo): number {
  if (recipe.id === 'qwen21-edit') return 6
  if (recipe.id === 'flux2-klein') return 4
  return Math.min(recipe.params.find((p) => p.key === 'images')?.maxItems ?? 6, 6)
}

const T2I_ORDER = ['krea2-t2i', 'flux2-klein', 'qwen21-t2i', 'anima-t2i', 'sdxl-checkpoint', 'minimax-h3-image']

export function pickTextImageRecipe(recipes: RecipeInfo[] = useGen.getState().recipes): RecipeInfo | undefined {
  // Automatic picks skip recipes whose only installed models are NSFW finetunes, unless nothing else is available.
  return (
    T2I_ORDER.map((id) => recipes.find((r) => r.id === id && r.available && !r.autoNsfw)).find(Boolean) ??
    T2I_ORDER.map((id) => recipes.find((r) => r.id === id && r.available)).find(Boolean) ??
    // None of those: any other text-to-image recipe that can run (e.g. the phone's own models while its PC is away).
    recipes.find((r) => r.kind === 'image' && r.mode === 'text' && r.available)
  )
}

/** Best identity references for a character, most useful first. */
export function characterRefs(c: Character, max = 3): ID[] {
  const order: (SheetSlot | 'ref')[] = ['front', 'ref', 'full-body', 'three-quarter-left', 'three-quarter-right']
  const out: ID[] = []
  for (const k of order) {
    const id = k === 'ref' ? c.referenceAssetId : c.sheet[k]
    if (id && !out.includes(id) && db.get('assets', id)) out.push(id)
    if (out.length >= max) break
  }
  return out
}

/** Sheet slots that show a character from each angle, closest first. */
const ANGLE_ORDER: Partial<Record<SheetSlot, SheetSlot[]>> = {
  front: ['front', 'expr-neutral', 'three-quarter-left', 'three-quarter-right'],
  'three-quarter-left': ['three-quarter-left', 'profile-left', 'front'],
  'three-quarter-right': ['three-quarter-right', 'profile-right', 'front'],
  'profile-left': ['profile-left', 'three-quarter-left', 'front'],
  'profile-right': ['profile-right', 'three-quarter-right', 'front'],
  back: ['back', 'full-body', 'front'],
  'full-body': ['full-body', 'front'],
  'low-angle': ['low-angle', 'front', 'full-body'],
  'high-angle': ['high-angle', 'front']
}

/**
 * References for how the shot shows a character: the sheet angle that matches first (their back when
 * they walk away, a profile when side-on), then their face straight on for identity.
 */
export function characterRefsFor(c: Character, angle: SheetSlot | undefined, max = 2): ID[] {
  if (!angle || angle === 'front') return characterRefs(c, max)
  const have = (id: ID | undefined): id is ID => !!id && !!db.get('assets', id)
  const out: ID[] = []
  const add = (id: ID | undefined): void => {
    if (have(id) && !out.includes(id)) out.push(id)
  }
  add((ANGLE_ORDER[angle] ?? []).map((s) => c.sheet[s]).find(have))
  // Identity: the face straight on (or the portrait they were made from).
  if (out.length < max) add(c.sheet.front ?? c.referenceAssetId)
  for (const id of characterRefs(c, max + 1)) if (out.length < max) add(id)
  return out.slice(0, max)
}

/** Did the angle-matched reference exist, or is it a stand-in (the prompt must then say the angle)? */
export function hasAngle(c: Character, angle: SheetSlot | undefined): boolean {
  return !!angle && !!c.sheet[angle] && !!db.get('assets', c.sheet[angle]!)
}

/** Recipes that take reference images (edit / reference models), so they can render sheets and edits. */
export function takesImages(recipe: RecipeInfo | undefined): boolean {
  return !!recipe && recipe.kind === 'image' && recipe.params.some((p) => p.key === 'images')
}

/** Build a generation request for one sheet slot. `extra` carries a chosen model file / LoRA stack. */
export function sheetSlotRequest(c: Character, slot: SlotDef, recipe: RecipeInfo, extra?: Record<string, unknown>): GenRequest {
  const ref = c.referenceAssetId ?? c.sheet.front
  if (!ref) throw new Error('Upload a reference image first')
  const prompt = `${slot.prompt} ${keepWords(c, recipe.id === 'flux2-klein' ? 'image 1' : '<image1>')}`
  const words = Array.isArray(extra?.words) && extra.words.length ? ` ${(extra.words as string[]).join(', ')}` : ''
  const params = Object.fromEntries(Object.entries(extra ?? {}).filter(([k, v]) => k !== 'words' && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)))
  return {
    recipeId: recipe.id,
    params: { prompt: prompt + words, images: [ref], aspect: slot.aspect, quality: c.sheetDetail === 'studio' ? '1.5' : '1', ...params },
    label: `${c.name} · ${slot.label}`,
    origin: { type: 'character', id: c.id, sub: slot.slot },
    characterIds: [c.id],
    projectId: c.projectId
  }
}

/** Does this model read Danbooru tags (so a panel painted with it wants the character's look as tags)? */
export function paintsWithTags(recipe: RecipeInfo, model?: string): boolean {
  const f = promptFormat(recipe.id, model).format
  return f === 'danbooru' || f === 'pony' || f === 'anima'
}

/**
 * A sheet panel painted by a model that paints from words (any checkpoint, its LoRAs and settings — the caller merges
 * those in): the panel's angle, expression or light in that model's own look, from the character's description
 * (`tags` for tag-trained models). Its follow-up (`then`) is the image editor making the person exactly the character
 * from their reference, keeping the painting's style, pose, framing and light — only that one lands in the slot.
 */
export function paintedSheetRequest(c: Character, slot: SlotDef, paint: RecipeInfo, edit: RecipeInfo, opts: { model?: string; tags?: string[]; words?: string[] } = {}): GenRequest {
  const ref = c.referenceAssetId ?? c.sheet.front
  if (!ref) throw new Error('Upload a reference image first')
  const fmt = promptFormat(paint.id, opts.model)
  const studio = slot.group !== 'lighting'
  const look = c.appearance.trim()
  const extra = opts.words?.length ? opts.words.join(', ') : undefined
  const prompt = paintsWithTags(paint, opts.model)
    ? buildPrompt(fmt, {
        subjects: [{ tags: opts.tags?.length ? opts.tags : undefined, look: look || undefined }],
        cameraTags: slot.tags.split(', '),
        settingTags: studio ? ['simple background', 'grey background'] : [],
        extra
      })
    : buildPrompt(fmt, {
        camera: slot.prompt,
        subjects: [{ look: look || 'a person' }],
        setting: studio ? 'a plain light grey studio background' : undefined,
        lighting: studio ? 'Soft even studio lighting, sharp focus, highly detailed' : 'Sharp focus, highly detailed',
        extra
      })
  const params: Record<string, unknown> = { prompt, aspect: slot.aspect, quality: c.sheetDetail === 'studio' ? '1.5' : '1' }
  if (opts.model) params.model = opts.model
  if (fmt.negative && paint.params.some((p) => p.key === 'negative')) params.negative = fmt.negative
  // The image editor: the painting is image 1 (put in front by the queue), the reference image 2.
  const klein = edit.id === 'flux2-klein'
  const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
  const match: Record<string, unknown> = {
    prompt: `Edit ${label(1)} — keep its art style, finish, pose, camera angle, framing, expression, lighting and background exactly — but make the person in it exactly the person in ${label(2)}: ${faceHidden(c.appearance) ? `the same mask hiding their whole face (no human face visible), the same hair or hood` : 'identical face, hairstyle, hair colour, eye colour, skin tone'}, body shape, outfit, accessories and markings, rendered in the art style of ${label(1)}. Exactly one person. Change nothing else and add no text.`,
    images: [ref],
    aspect: slot.aspect,
    quality: params.quality
  }
  if (edit.params.some((p) => p.key === 'sizeFrom')) match.sizeFrom = 'reference'
  const base = { origin: { type: 'character' as const, id: c.id, sub: slot.slot }, characterIds: [c.id], projectId: c.projectId }
  return {
    recipeId: paint.id,
    params,
    label: `${c.name} · ${slot.label} · painting`,
    ...base,
    // No fallback: a panel that isn't the character mustn't land on the sheet.
    then: { request: withEditSettings({ recipeId: edit.id, params: match, label: `${c.name} · ${slot.label}`, ...base }), into: 'images' }
  }
}

// ─── LoRAs on any recipe ─────────────────────────────────────────────────────

/** A LoRA with the base model it was made for (from its Civitai metadata, else guessed from its name). */
export interface LoraInfo {
  ref: LoraRef
  base?: string
}

/**
 * Civitai's exact base model for a file without metadata, guessed from its name. A name that could be several
 * architectures ("krea" alone: Flux.1 Krea or Krea 2; "qwen" alone: Qwen-Image 1.x or 2.1) gets no guess — an
 * unknown base fits every model, so the user's pick is never hidden. "anima" only as its own word ("animagine",
 * "animation" are SDXL names).
 */
const FAMILY_HINTS: [RegExp, string][] = [
  [/minimax|(^|[^a-z])h3([^a-z0-9]|$)|fasth3/i, 'MiniMax H3'],
  [/krea[-_ ]?2|(^|[^a-z0-9])k2([^a-z0-9]|$)/i, 'Krea 2'],
  [/illustrious|noob|pony|sdxl|(^|[^a-z])(il|xl)([^a-z]|$)/i, 'Illustrious'],
  [/(^|[^a-z])anima([^a-z]|$)|anima[-_ ]?(base|turbo|v\d)/i, 'Anima'],
  [/klein[-_ ]?9b/i, 'Flux.2 Klein 9B'],
  [/klein|flux[._ -]?2/i, 'Flux.2 Klein 4B'],
  [/kontext/i, 'Flux.1 Kontext'],
  [/qwen[-_ ]?image[-_ ]?2[._]?1|qwen[-_ ]?2[._]1|qi2\.?1/i, 'Qwen 2.1']
]

/** The base model a model file was made for: its Civitai metadata, else guessed from its name. */
export function baseOfFile(name: string, meta?: { baseModel?: string }): string | undefined {
  return meta?.baseModel ?? FAMILY_HINTS.find(([re]) => re.test(name))?.[1]
}

/** Look up what each LoRA was made for. */
export async function loraInfo(loras: LoraRef[] | undefined): Promise<LoraInfo[]> {
  if (!loras?.length) return []
  // a LoRA picked from a linked PC's files (`models:linked`) is read the same way
  const [mine, linked] = await Promise.all([invoke('models:local', false).catch(() => []), invoke('models:linked', false).catch(() => [])])
  const local = [...mine, ...linked]
  const base = (n: string): string => n.split(/[\\/]/).pop()!.toLowerCase()
  return loras.map((ref) => {
    const m = local.find((x) => x.folder === 'loras' && (x.name === ref.name || base(x.name) === base(ref.name)))
    return { ref, base: m?.meta?.baseModel ?? FAMILY_HINTS.find(([re]) => re.test(ref.name))?.[1] }
  })
}

/** Does a LoRA fit this recipe? Unknown bases fit (the user picked it). */
export function loraFits(info: LoraInfo, recipe: RecipeInfo | undefined): boolean {
  if (!recipe?.baseModelMatch || !info.base) return true
  try {
    return new RegExp(recipe.baseModelMatch, 'i').test(info.base)
  } catch {
    return true
  }
}

/** A request with words added to the end of its prompt (those it has already stay once). */
export function withTrigger(req: GenRequest, trigger: string | undefined): GenRequest {
  const prompt = typeof req.params.prompt === 'string' ? req.params.prompt : ''
  const have = prompt.toLowerCase()
  const add = (trigger ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter((w) => w && !have.includes(w.toLowerCase()))
  if (!add.length) return req
  return { ...req, params: { ...req.params, prompt: [prompt.trim().replace(/[,.]?$/, prompt.trim() ? ',' : ''), add.join(', ')].filter(Boolean).join(' ') } }
}

/** The LoRAs from a stack that fit the recipe that will run. */
export function lorasFor(recipe: RecipeInfo | undefined, infos: LoraInfo[]): LoraRef[] {
  return infos.filter((i) => loraFits(i, recipe)).map((i) => i.ref)
}

/**
 * A render with a kind of picture's chosen settings (Settings → Images, or the feature's own `choice`): every setting
 * of the chosen model; on Automatic the LoRAs that fit the model that runs, and the hires fix.
 */
export async function withChoice(req: GenRequest, choice: ImageChoice): Promise<GenRequest> {
  const loras = !choice.recipeId && Array.isArray(choice.params?.loras) ? lorasFor(useGen.getState().recipes.find((r) => r.id === req.recipeId), await loraInfo(choice.params.loras as LoraRef[])) : undefined
  const out = withImageSettings(req, choice.recipeId, choice.params, loras?.length ? loras : undefined)
  // A style's words (its LoRAs' activation words) when its model is the one that runs.
  return choice.trigger && (!choice.recipeId || choice.recipeId === req.recipeId) ? withTrigger(out, choice.trigger) : out
}

// ─── Scene stills ────────────────────────────────────────────────────────────

/**
 * Which recipe a scene still runs on: the chosen one; on Automatic an edit model when there are
 * references (characters or the place), else the best text-to-image model — preferring one whose family
 * fits the user's LoRAs. `model` is the file the recipe will load when known (for prompt formats).
 */
export function resolveSceneRecipe(opts: { recipeId?: string; refs: boolean; placeOnly?: boolean; loras?: LoraInfo[]; model?: string }): { recipe?: RecipeInfo; auto: boolean; refs: boolean; model?: string } {
  const recipes = useGen.getState().recipes
  const chosen = opts.recipeId ? recipes.find((r) => r.id === opts.recipeId) : undefined
  // A chosen recipe that isn't listed at all (e.g. a PC model while the phone is offline) resolves like Automatic.
  if (chosen) return { recipe: chosen, auto: false, refs: opts.refs && takesImages(chosen), model: opts.model || autoModel(chosen) }
  // Text-to-image: the family most of the user's LoRAs were made for, when it's installed.
  const known = (opts.loras ?? []).filter((l) => l.base)
  const forLoras = known.length
    ? T2I_ORDER.map((id) => recipes.find((r) => r.id === id && r.available))
        .filter((r): r is RecipeInfo => !!r)
        .map((r) => ({ r, n: known.filter((l) => loraFits(l, r)).length }))
        .filter((x) => x.n > 0)
        .sort((a, b) => b.n - a.n)[0]?.r
    : undefined
  if (opts.refs) {
    const edit = pickEditRecipe(recipes, { multiRef: true })
    // Only the place to keep (no character references): LoRAs made for another family win — the look the user chose.
    const lorasElsewhere = opts.placeOnly && forLoras && edit && !known.some((l) => loraFits(l, edit))
    if (edit && !lorasElsewhere) return { recipe: edit, auto: true, refs: true, model: autoModel(edit) }
  }
  const recipe = forLoras ?? pickTextImageRecipe(recipes)
  return { recipe, auto: true, refs: false, model: autoModel(recipe) }
}

/** The model file a recipe loads on its own, where it matters for the prompt format. */
function autoModel(recipe: RecipeInfo | undefined): string | undefined {
  if (!recipe) return undefined
  const models = useGen.getState().models
  if (recipe.id === 'sdxl-checkpoint') {
    const list = (models.checkpoints ?? []).filter((m) => !/stable_audio|yue|ace_?step|audio/i.test(m))
    return list.find((m) => /illustrious/i.test(m)) ?? list[0]
  }
  if (recipe.id === 'anima-t2i') {
    const list = models.diffusion_models ?? []
    return list.find((m) => /^anima-base/i.test(m)) ?? list.find((m) => /anima/i.test(m))
  }
  return undefined
}

/** Someone in a picture as its plan has them: where they stand and face, what they do, and their look in words. */
export interface SceneCast {
  name: string
  characterId?: ID
  /** Across the frame and which way they face ("second from the left, facing frame right"). */
  where?: string
  /** A pose or a thing in hand that tells them apart ("leaning over the bar, holding the map"). */
  doing?: string
  /** Their look, for when no picture of them goes along. */
  look?: string
}

const COUNT = ['nobody', 'one person', 'two people', 'three people', 'four people', 'five people', 'six people']
const countOf = (n: number): string => COUNT[n] ?? `${n} people`
/** "Mira, Kael and Rhys". */
export const andList = (names: string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? ''))

/**
 * Pictures for people: one each first (how the shot sees them), then whatever the caller adds (`between`: the place,
 * things), then a second one (the face) for the first two while `images` has room (`cap`). `images` may already hold
 * pictures (the moment before). Returns each person's places in `images` (1-based).
 */
function allotPictures(people: Character[], angles: Record<ID, SheetSlot> | undefined, images: ID[], cap: number, between: () => void): Map<ID, number[]> {
  const refs = new Map(people.map((c) => [c.id, characterRefsFor(c, angles?.[c.id], 2)]))
  const pics = new Map<ID, number[]>()
  const take = (c: Character, i: number): void => {
    const id = refs.get(c.id)?.[i]
    if (!id || images.length >= cap || images.includes(id)) return
    images.push(id)
    pics.set(c.id, [...(pics.get(c.id) ?? []), images.length])
  }
  for (const c of people) take(c, 0)
  between()
  for (const c of people.filter((x) => pics.has(x.id)).slice(0, 2)) take(c, 1)
  return pics
}

/**
 * Scene still with any number of locked characters. Uses an edit model with
 * their references when available, otherwise folds their appearance into text.
 */
interface SceneOpts {
  prompt: string
  characters: Character[]
  aspect?: string
  style?: string
  origin?: GenRequest['origin']
  projectId?: ID
  recipeId?: string
  /** Model / LoRA params for recipeId — merged only when that recipe is the one used. */
  extraParams?: Record<string, unknown>
  /** How each character appears in the shot: their references are picked for that sheet angle. */
  angles?: Record<ID, SheetSlot>
  /** A still of the place: edit models keep the setting looking the same. */
  placeRef?: ID
  /**
   * How `placeRef` is used: 'place' (default) = only the setting; 'continue' = the moment just before, in the same
   * place — setting, light, and the people's clothes and places carry on into the new moment.
   */
  placeMode?: 'place' | 'continue'
  /**
   * Everyone in the frame, left to right (a story still's plan): the prompt says exactly who is there — each with their
   * picture, or their look in words when they have none or there's no room for it — and nobody else.
   */
  cast?: SceneCast[]
  /** Who the `placeRef` picture shows (the moment before, a still of the place): those not in `cast` are left out by name. */
  placePeople?: string[]
  /** Things that must look exactly as in their picture (a prop / vehicle / creature sheet view), after the people. */
  things?: { name: string; ref: ID }[]
  /** A picture of the look to match (a production's style frame) — its rendering, not its content. */
  styleRef?: ID
  /** LoRAs applied to whichever recipe runs (already filtered for its family). */
  loras?: LoraRef[]
  /** Negative prompt, for recipes that take one. */
  negative?: string
  /** The prompt is complete in the model's format: don't append looks or style. */
  formatted?: boolean
  /** Extra job params that ride along to the asset (e.g. the shot's dialogue lines). */
  meta?: Record<string, unknown>
  /**
   * When the chosen model paints from words only and can't take the characters' pictures: chain the image editor
   * to put them in from their sheets (default). False = the caller does that itself (story stills).
   */
  facesPass?: boolean
}

/** An edit render with the settings chosen for image edits (Settings → Images → Image edits). */
export function withEditSettings(req: GenRequest): GenRequest {
  const c = imageChoice('edits')
  return withImageSettings(req, c.recipeId, c.params)
}

export function sceneImageRequest(opts: SceneOpts): GenRequest {
  let req = buildSceneRequest(opts)
  // Painted from references by the image editor: its settings first, the caller's on top.
  if (Array.isArray(req.params.images) && req.params.images.length) req = withEditSettings(req)
  if (opts.extraParams && opts.recipeId && req.recipeId === opts.recipeId) {
    const extra = Object.fromEntries(Object.entries(opts.extraParams).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length)))
    req.params = { ...req.params, ...extra }
  }
  const recipe = useGen.getState().recipes.find((r) => r.id === req.recipeId)
  if (opts.loras?.length && recipe?.params.some((p) => p.type === 'loras')) req.params.loras = opts.loras
  if (opts.negative && recipe?.params.some((p) => p.key === 'negative') && !req.params.negative) req.params.negative = opts.negative
  if (opts.meta) req.params = { ...req.params, ...opts.meta }
  // The chosen model can't take the characters' pictures (it paints from words): it paints the scene in its look,
  // then the image editor puts them in from their sheets — never a picture of strangers in their place.
  const pictured = opts.characters.filter((c) => characterRefs(c, 1).length)
  if (opts.facesPass !== false && pictured.length && recipe && !takesImages(recipe) && !req.then) {
    const editor = pickEditRecipe(useGen.getState().recipes, { multiRef: true })
    const pass = editor ? facesPassRequest({ characters: pictured, edit: editor, aspect: opts.aspect ?? '16:9', angles: opts.angles, cast: opts.cast, origin: opts.origin, projectId: opts.projectId, label: req.label, meta: opts.meta }) : undefined
    if (pass) req = { ...req, characterIds: undefined, then: { request: pass, into: 'images', fallback: true } }
  }
  return req
}

const angleWords: Partial<Record<SheetSlot, string>> = {
  back: 'seen from behind',
  'profile-left': 'in profile',
  'profile-right': 'in profile',
  'three-quarter-left': 'in three-quarter view',
  'three-quarter-right': 'in three-quarter view',
  'full-body': 'full body',
  'low-angle': 'from a low angle',
  'high-angle': 'from above'
}

function buildSceneRequest(opts: SceneOpts): GenRequest {
  const recipes = useGen.getState().recipes
  const withRefs = opts.characters.filter((c) => characterRefs(c, 1).length)
  const chosen = opts.recipeId ? recipes.find((r) => r.id === opts.recipeId) : undefined
  // A chosen editor that edits one picture (Flux Kontext) can't take a scene's pictures: the multi-reference editor does.
  const onePicture = !!chosen && takesImages(chosen) && chosen.mode !== 'reference'
  const edit = chosen && !onePicture ? (chosen.mode === 'reference' ? chosen : undefined) : pickEditRecipe(recipes, { multiRef: true })
  const style = opts.style && !opts.formatted ? ` Style: ${opts.style}.` : ''
  const placeRef = opts.placeRef && db.get('assets', opts.placeRef) ? opts.placeRef : undefined
  const things = (opts.things ?? []).filter((t) => db.get('assets', t.ref))
  const styleRef = opts.styleRef && db.get('assets', opts.styleRef) ? opts.styleRef : undefined
  if ((withRefs.length || placeRef || things.length || styleRef) && edit) {
    const klein = edit.id === 'flux2-klein'
    const cap = refBudget(edit)
    const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
    const Label = (n: number): string => (klein ? `Image ${n}` : label(n))
    // Carrying on from the moment before: that still comes first — the picture the new moment grows from.
    const carry = !!placeRef && opts.placeMode === 'continue'
    const images: ID[] = carry ? [placeRef!] : []
    let placeAt = carry ? 1 : 0
    const objects: string[] = []
    let look = ''
    // One picture per person, then the place, things and the look, then a second picture (the face) for the first two.
    // Nobody is dropped for want of room: whoever gets no picture is described in words.
    const pics = allotPictures(withRefs, opts.angles, images, cap, () => {
      if (placeRef && !carry && images.length < cap) {
        images.push(placeRef)
        placeAt = images.length
      }
      for (const t of things) {
        if (images.length >= cap || images.includes(t.ref)) continue
        images.push(t.ref)
        objects.push(`the ${t.name} is the object in ${label(images.length)} — keep its design, shape and colours exactly`)
      }
      if (styleRef && images.length < cap && !images.includes(styleRef)) {
        images.push(styleRef)
        look = ` Match the art style, colour palette and rendering of ${label(images.length)} — it shows the look, not this scene.`
      }
    })
    const pictured = (c: Character): string => (pics.get(c.id) ?? []).map(label).join(' and ')
    let place = ''
    if (carry) {
      place = opts.cast
        ? ` ${Label(1)} is the moment just before, in this same place: keep its setting, layout, colours and light, and the clothes of everyone from it who is in this moment — then show the new moment described, each person in the pose described for them now.`
        : ` ${Label(1)} is the moment just before, in this same place: keep its setting, layout, colours and light, and anyone from it who is still here dressed exactly as they are there — then show the new moment described, each person in the pose described for them now (anyone whose pose isn't described keeps theirs).`
    } else if (placeAt) {
      place = ` ${Label(placeAt)} shows the place: keep its layout, architecture, colours and light, but not the people in it.`
    }
    const props = objects.length ? ` In it, ${objects.join('; ')}.` : ''
    let prompt: string
    if (opts.cast) {
      // Who is in the frame, left to right, and nobody else — each with their picture, or their look in words.
      const byId = new Map(opts.characters.map((c) => [c.id, c]))
      const said = opts.prompt.toLowerCase()
      let unseen = false
      const who = opts.cast.map((p) => {
        const c = p.characterId ? byId.get(p.characterId) : undefined
        const how = [p.where, p.doing].filter(Boolean).join('; ')
        if (c && pics.has(c.id)) return `${p.name}${how ? ` (${how})` : ''} — the face, hair and outfit of ${pictured(c)}`
        unseen = true
        const words = p.look ? (said.includes(p.look.toLowerCase().slice(0, 40)) ? ', as described' : `: ${p.look}`) : ''
        return `${p.name}${how ? ` (${how})` : ''} — no picture${words}`
      })
      // People a reference picture shows who aren't in this moment: named, so the editor doesn't bring them along.
      const gone = placeAt ? [...new Set(opts.placePeople ?? [])].filter((n) => !opts.cast!.some((p) => p.name.toLowerCase() === n.toLowerCase())) : []
      const roster = opts.cast.length ? `Exactly ${countOf(opts.cast.length)} in the frame, left to right: ${who.join('; ')}. Nobody else.` : 'Nobody in the frame.'
      const out = gone.length ? ` ${andList(gone)} from ${label(placeAt)} ${gone.length > 1 ? 'are' : 'is'} not here — leave them out.` : ''
      const rules = opts.cast.length ? ` Never mix one person's look with another's. Pose people as described, not as in their pictures.${unseen ? " Draw anyone without a picture as described, never with someone else's face." : ''}` : ''
      prompt = `${opts.prompt}${style}${place}${props}${look} ${roster}${out}${rules}`
    } else {
      const names = withRefs
        .filter((c) => pics.has(c.id))
        .map((c) => {
          const angle = opts.angles?.[c.id]
          const view = angle && angle !== 'front' ? angleWords[angle] : ''
          return `${c.name} is the person in ${pictured(c)}${view ? ` — show them ${view}` : ''}`
        })
      // No room left for someone's picture (or, unless the prompt is complete, none at all): their look in words.
      const unseen = opts.characters
        .filter((c) => !pics.has(c.id) && (withRefs.includes(c) || (!opts.formatted && c.appearance)))
        .map((c) => `${c.name} has no picture here${c.appearance ? `: ${c.appearance}` : ''} — never give them anyone else's face`)
      const keep = names.length ? ` ${names.join('; ')}. Keep each character's face, hair and outfit exactly as in their reference, but pose them as described here, not as they stand in the reference.` : ''
      prompt = `${opts.prompt}${style}${keep}${unseen.length ? ` ${unseen.join('; ')}.` : ''}${props}${place}${look}`
    }
    return {
      recipeId: edit.id,
      params: { prompt, images, aspect: opts.aspect ?? '16:9', quality: '1' },
      label: 'Scene',
      origin: opts.origin,
      characterIds: opts.characters.map((c) => c.id),
      projectId: opts.projectId
    }
  }
  // A chosen editor that needs a picture to edit never paints from words alone.
  const t2i = (!onePicture && chosen) || pickTextImageRecipe(recipes)
  if (!t2i) throw new Error('No image model is available. Start ComfyUI and check Connectors.')
  const looks = opts.formatted ? [] : opts.characters.filter((c) => c.appearance).map((c) => `${c.name}: ${c.appearance}`)
  return {
    recipeId: t2i.id,
    params: { prompt: `${opts.prompt}${style}${looks.length ? ` Characters — ${looks.join('; ')}.` : ''}`, aspect: opts.aspect ?? '16:9' },
    label: 'Scene',
    origin: opts.origin,
    characterIds: opts.characters.map((c) => c.id),
    projectId: opts.projectId
  }
}

/**
 * The repaint that keeps characters on-model in a picture painted by a model that can't take reference pictures (the
 * story's own style model): the edit model redraws each person from their references — the player from their avatar
 * — keeping the picture's composition, light and art style. It runs as the painting's follow-up
 * (`GenRequest.then` with `into: 'images'`): the painting becomes image 1, so references here start at image 2.
 */
export function facesPassRequest(opts: {
  characters: Character[]
  edit: RecipeInfo
  aspect: string
  /** Sheet angle each is seen from (their angle-matched reference first). */
  angles?: Record<ID, SheetSlot>
  /** Where each stands in the picture ("on the left"), so the right person gets the right face. */
  where?: Record<ID, string>
  /** What each is doing and how they're posed ("bent forward over the table, holding a lantern"): with two or more, a painting model often blends them — this re-stages them. */
  doing?: Record<ID, string>
  /** Others in the shot without a picture: they stay as painted (and count toward how many people are there). */
  others?: { name: string; where?: string }[]
  /**
   * Everyone in the frame, left to right (a story still's plan): listed in that order, each with their picture or — with
   * none, or no room for it — as painted, and all of them counted. Takes the place of `where` / `doing` / `others`.
   */
  cast?: SceneCast[]
  /** The place's sheet view: the setting is made exactly that place (the Director's keyframes keep their location). */
  place?: ID
  /** Things on their sheets (props, vehicles): each made exactly the one in its picture. */
  things?: { name: string; ref: ID }[]
  origin?: GenRequest['origin']
  projectId?: ID
  loras?: LoraRef[]
  label?: string
  /** Params that ride along to the final asset (the shot's lines…). */
  meta?: Record<string, unknown>
  /** The look to keep, in words (an image style's editor line: "Keep it a black-and-white manga panel…"). */
  style?: string
}): GenRequest | undefined {
  const { edit } = opts
  const klein = edit.id === 'flux2-klein'
  const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
  const people = opts.characters.filter((c) => characterRefs(c, 1).length)
  if (!people.length && !opts.place && !opts.things?.length) return undefined
  // The painting is image 1: the rest of the editor's pictures go to the people (one each first), the place and the
  // things, then a second picture for the first two. Nobody is dropped for want of room — they stay as painted.
  const room = refBudget(edit) - 1
  const images: ID[] = []
  let placeAt = 0
  const things: string[] = []
  const pics = allotPictures(people, opts.angles, images, room, () => {
    if (opts.place && images.length < room && !images.includes(opts.place)) {
      images.push(opts.place)
      placeAt = images.length + 1
    }
    for (const t of opts.things ?? []) {
      if (images.length >= room || images.includes(t.ref)) continue
      images.push(t.ref)
      things.push(`the ${t.name} is exactly the one in ${label(images.length + 1)} (the same shape, materials, colours and markings)`)
    }
  })
  if (!images.length) return undefined
  const looks = (c: Character | undefined): string => (c && pics.has(c.id) ? `looks exactly like ${pics.get(c.id)!.map((i) => label(i + 1)).join(' and ')}` : 'as painted')
  const names = opts.cast
    ? opts.cast.map((p) => {
        const how = [p.where, p.doing].filter(Boolean).join(', ')
        return `${p.name}${how ? `, ${how}` : ''} — ${looks(people.find((c) => c.id === p.characterId))}`
      })
    : [
        ...people.map((c) => {
          const how = [opts.where?.[c.id], opts.doing?.[c.id]].filter(Boolean).join(', ')
          return `${c.name}${how ? `, ${how}` : ''} — ${looks(c)}`
        }),
        ...(opts.others ?? []).map((o) => `${o.name}${o.where ? `, ${o.where}` : ''} — as painted`)
      ]
  const place = placeAt ? ` The setting is exactly the place in ${label(placeAt)} — the same architecture, layout, materials, colours and landmarks — seen from ${label(1)}'s camera; nobody from ${label(placeAt)} joins the picture.` : ''
  // Painting models often blend two people into one (or add strangers): say how many belong in the frame and who.
  const n = names.length
  const count = n === 1 ? 'exactly one person' : `exactly ${['', '', 'two', 'three', 'four', 'five', 'six'][n] ?? n} people`
  const doing = opts.cast?.some((p) => p.doing) || (opts.doing && Object.keys(opts.doing).length)
  // The references give looks only: their poses (a sheet stands straight) must not replace the painting's.
  const poses = `Keep every person's pose exactly as painted in ${label(1)} — the same posture, body position, limbs, hands, head turn and gaze, and anything they hold${doing ? ' (as described above)' : ''}; take only looks from the reference pictures, never their pose or background.`
  const keep = place ? 'its art style, composition, lighting, colours and camera' : 'its art style, setting, background, lighting, colours and camera'
  const thingsLine = things.length ? ` In it, ${things.join('; ')}.` : ''
  const styleLine = opts.style?.trim() ? ` ${opts.style.trim().replace(/[.]?$/, '.')}` : ''
  const prompt = n
    ? `Edit ${label(1)} into the same picture — keep ${keep} — with ${count} in the foreground${opts.cast ? ', left to right' : ''}: ${names.join('; ')}. Give everyone with a picture the face, hair, skin tone, build and outfit in it, rendered in the art style of ${label(1)}, and never mix one person's look with another's. ${poses}${place}${thingsLine}${styleLine} Anyone else in the foreground of ${label(1)} becomes one of them or is removed; people far in the background stay.${n > 1 ? ` If ${label(1)} shows fewer than ${['', '', 'two', 'three', 'four', 'five', 'six'][n] ?? n} people in the foreground, add whoever is missing where they are described, posed as described.` : ''} Change nothing else and add no text.`
    : `Edit ${label(1)} into the same picture — keep ${keep}, and everyone in it exactly as painted.${place}${thingsLine}${styleLine} Keep it all in the art style and finish of ${label(1)}. Change nothing else and add no text.`
  const params: Record<string, unknown> = { prompt, images, aspect: opts.aspect, quality: '1', storyStage: 'faces', ...(opts.meta ?? {}) }
  if (edit.params.some((p) => p.key === 'sizeFrom')) params.sizeFrom = 'reference'
  if (opts.loras?.length && edit.params.some((p) => p.type === 'loras')) params.loras = opts.loras
  return withEditSettings({ recipeId: edit.id, params, label: opts.label, origin: opts.origin, characterIds: people.filter((c) => pics.has(c.id)).map((c) => c.id), projectId: opts.projectId })
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/** The H3 reference-to-video recipes, in the order automatic clips use them: FastH3 Omni (8 steps), then MiniMax's own ref2va (H3 Reference). */
export const REF_RECIPES = ['h3-reference', H3_REF2VA_RECIPE] as const
export const isRefRecipe = (id: string | undefined): boolean => !!id && (REF_RECIPES as readonly string[]).includes(id)

function refReady(id: string): boolean {
  const ref = useGen.getState().recipes.find((r) => r.id === id && r.available)
  return !!ref && (ref.missing ?? []).length === 0 && hasModel(id === H3_REF2VA_RECIPE ? H3_REF2VA_FILE : H3_OMNI_FILE)
}

/** The reference recipe a clip runs on: the one asked for when it's installed, else FastH3 Omni, else H3 Reference; none = neither is. */
export function refRecipeId(prefer?: string): string | undefined {
  if (prefer && isRefRecipe(prefer) && refReady(prefer)) return prefer
  return REF_RECIPES.find(refReady)
}

/** Is an H3 reference-to-video model (FastH3 Omni or H3 Reference) installed, so characters can be referenced directly? */
export function hasRefModel(): boolean {
  return !!refRecipeId()
}

/** The H3 path a clip takes: 'reference' (a reference model with the characters' pictures and voices) or 'fast' (a keyframe animated by FastH3). */
export function clipPath(opts: { videoRecipeId?: string; characters: Character[] }): 'reference' | 'fast' {
  return hasRefModel() && (!opts.videoRecipeId || isRefRecipe(opts.videoRecipeId)) && opts.characters.some((c) => characterRefs(c, 1).length) ? 'reference' : 'fast'
}

/** A video model the user picked that isn't one of the H3 pair (a ComfyUI workflow from a skill): it runs as itself. */
export function customVideo(videoRecipeId: string | undefined): RecipeInfo | undefined {
  if (!videoRecipeId || videoRecipeId.startsWith('h3-')) return undefined
  return useGen.getState().recipes.find((r) => r.id === videoRecipeId && r.kind === 'video')
}

/**
 * Automatic's other video models, for a PC without MiniMax H3: the first one installed, in this order — LTX-2 (its own
 * sound, lips to a voice line), Wan 2.2 / 2.1, HunyuanVideo 1.5, Kandinsky 5, LTX-Video, HunyuanVideo. They run as
 * themselves (`animateCustom`: a keyframe painted first, the spoken guide where they take one, else the lip-sync pass).
 */
const AUTO_VIDEO = ['ltx2-video', 'any-wan', 'hunyuan-video-15', 'kandinsky5-video', 'any-ltxv', 'any-hunyuan-video']
export function autoVideo(): RecipeInfo | undefined {
  const recipes = useGen.getState().recipes
  if (recipes.some((r) => (r.id === 'h3-fast' || isRefRecipe(r.id)) && r.available)) return undefined
  for (const id of AUTO_VIDEO) {
    const r = recipes.find((x) => x.id === id && x.available)
    if (r) return r
  }
  return undefined
}

/**
 * The video model a clip will run on, or why none can — checked before anything is painted or spoken: the one chosen
 * (when it can run), else Automatic's H3 path.
 */
export function clipRecipe(opts: { videoRecipeId?: string; characters: Character[] }): { recipe?: RecipeInfo; path: 'reference' | 'fast' | 'custom'; why?: string } {
  const recipes = useGen.getState().recipes
  const missing = (r: RecipeInfo | undefined, name: string): string =>
    r ? `Clips need ${r.name}${r.missing?.length ? ` (missing ${r.missing.join(', ')})` : ''} — install it from the Models page, or pick another video model in the story’s side panel.` : `Clips need ${name} — install it from the Models page.`
  const custom = customVideo(opts.videoRecipeId) ?? (opts.videoRecipeId ? undefined : autoVideo())
  if (custom) return custom.available ? { recipe: custom, path: 'custom' } : { path: 'custom', why: missing(custom, custom.name) }
  if (opts.videoRecipeId && !recipes.some((r) => r.id === opts.videoRecipeId)) return { path: 'fast', why: `The story’s video model (${opts.videoRecipeId}) isn’t installed any more — pick another in the side panel.` }
  const path = clipPath(opts)
  const r = recipes.find((x) => x.id === (path === 'reference' ? (refRecipeId(opts.videoRecipeId) ?? 'h3-reference') : 'h3-fast'))
  return r?.available ? { recipe: r, path } : { path, why: missing(r, 'MiniMax H3') }
}

/** Can story clips run at all (a video model that's installed where it runs)? */
export function clipsRunnable(): boolean {
  return useGen.getState().recipes.some((r) => r.kind === 'video' && r.available)
}

/**
 * Animate a scene with consistent characters. With a reference model (FastH3 Omni, else H3 Reference — `refRecipeId`)
 * it references the characters (and their voices) directly; otherwise it first renders a locked keyframe and animates
 * it with FastH3.
 */
export async function animateScene(opts: {
  prompt: string
  characters: Character[]
  duration?: number
  aspect?: string
  keyframeAssetId?: ID
  origin?: GenRequest['origin']
  projectId?: ID
  onStage?: (stage: 'keyframe' | 'video', job: GenJob) => void
  /** Preferred video recipe ('h3-fast' | 'h3-reference' | 'h3-ref2va'); default picks the best available. */
  videoRecipeId?: string
  /** Model / LoRAs for the video recipe. */
  videoParams?: Record<string, unknown>
  /** Recipe + model / LoRAs for the keyframe still. */
  imageRecipeId?: string
  imageParams?: Record<string, unknown>
  /** The keyframe still's request, when the caller built it (story shots); else one is made from `prompt`. */
  keyframeRequest?: GenRequest
  /** Sheet angle per character (reference path: angle-matched pictures). */
  angles?: Record<ID, SheetSlot>
  /** A still of the place, referenced as a picture (reference path). */
  placeRef?: ID
  /** The user's own pictures for the shot (an outfit, a prop, a look), referenced after the cast (reference path). */
  images?: ID[]
  /** Start on exactly this frame (asset id or file path) — the previous clip's last frame. */
  firstFrame?: string
  /** Exact spoken lines (audio asset), anchored from frame 0 so they're said word for word. */
  voiceGuide?: ID
  /** Only these characters' voices become <Audio> references (default: everyone voiced). */
  voiceIds?: ID[]
  /** Their voice references when the caller already has them (character id → audio asset); else they're looked up here. */
  voiceRefs?: Record<ID, ID>
  /** FastH3 without a `voiceGuide`: speak the prompt's quoted lines in the cast's voices as the guide (default on). */
  autoVoices?: boolean
  /** A previous clip referenced as <Video 1> (reference path). */
  refVideo?: ID
  /** LoRAs applied to whichever H3 recipe runs. */
  loras?: LoraRef[]
  /** Clip quality for models that take a preset (H3); unset = as the recipe defaults. */
  quality?: VideoQuality
  /** Builds the final prompt for the path taken; `tags` are the <Picture i>/<Audio j> bindings (reference path). */
  promptFor?: (path: 'reference' | 'fast', tags: string) => string
  /** Extra job params that ride along to the clip's asset (dialogue lines, chain source). */
  meta?: Record<string, unknown>
  /** An automated flow (`lib/flows.ts`): renders go to the ComfyUI it planned… */
  pin?: (req: GenRequest) => GenRequest
  /** …and the keyframe / the clip run as its image / video steps (each until its render is in), spoken lines as a voice step. */
  step?: <T>(phase: 'images' | 'video' | 'voice', fn: () => Promise<T>) => Promise<T>
  /**
   * FastH3 with a keyframe to paint: the keyframe (with `origin`) and the clip go to the queue as one chain, so the clip
   * is made even when this window closes or a phone loses its link while the keyframe paints (Gen Space, story clips).
   */
  chain?: boolean
  /** In a chain: a clip that fails hands its keyframe to the origin (a story turn keeps the picture). */
  keepKeyframe?: boolean
  /** An automated flow's phase entered before a chain is handed over (its make-room steps for the keyframe run). */
  between?: (phase: 'images' | 'video') => Promise<void>
}): Promise<GenJob> {
  const pin = opts.pin ?? ((r: GenRequest): GenRequest => r)
  const step = opts.step ?? (<T>(_phase: 'images' | 'video' | 'voice', fn: () => Promise<T>): Promise<T> => fn())
  const submit = (req: GenRequest): Promise<GenJob[]> => useGen.getState().submit(pin(req))
  const extras = (id: string): Record<string, unknown> =>
    opts.videoParams && opts.videoRecipeId === id ? Object.fromEntries(Object.entries(opts.videoParams).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))) : {}
  const common = (id: string): Record<string, unknown> => ({
    ...(opts.quality && id.startsWith('h3-') ? { videoQuality: opts.quality } : {}),
    ...(opts.loras?.length ? { loras: opts.loras } : {}),
    ...extras(id),
    ...(opts.voiceGuide ? { voiceGuide: opts.voiceGuide } : {}),
    ...(opts.meta ?? {})
  })
  const custom = customVideo(opts.videoRecipeId) ?? (opts.videoRecipeId ? undefined : autoVideo())
  if (custom) return animateCustom(custom, opts, { submit, step, common })
  if (clipPath(opts) === 'reference') {
    const images: ID[] = []
    const audios: ID[] = []
    const tags: string[] = []
    const people = opts.characters.filter((c) => characterRefs(c, 1).length)
    const extra = (opts.images ?? []).filter((id) => db.get('assets', id)).slice(0, 4)
    const room = 9 - (opts.placeRef ? 1 : 0) - extra.length
    const each = Math.max(1, Math.min(2, Math.floor(room / Math.max(1, people.length))))
    // Everyone who speaks sounds like themselves: their sample, or a line spoken in their voice when it has none.
    const speakers = opts.characters.filter((c) => !opts.voiceIds || opts.voiceIds.includes(c.id))
    const voices = opts.voiceRefs ?? (speakers.some((c) => hasVoice(c.voice)) ? await step('voice', () => voiceReferences(speakers, 3)) : {})
    for (const c of opts.characters) {
      const refs = characterRefsFor(c, opts.angles?.[c.id], each).filter((id) => !images.includes(id)).slice(0, Math.max(0, room - images.length))
      if (refs.length) {
        const first = images.length + 1
        images.push(...refs)
        tags.push(`${refs.map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${refs.length > 1 ? 'show' : 'is'} ${c.name}`)
      }
      const sample = speakers.includes(c) ? voices[c.id] : undefined
      if (sample && audios.length < 3 && !audios.includes(sample)) {
        audios.push(sample)
        tags.push(`${c.name} speaks with the voice of <Audio ${audios.length + (opts.refVideo ? 1 : 0)}>`)
      }
    }
    // The place, when the first frame doesn't set it already: an empty view, or an earlier still whose people aren't
    // necessarily in this shot.
    const place = opts.placeRef && !opts.firstFrame ? db.get('assets', opts.placeRef) : undefined
    if (place) {
      images.push(place.id)
      const peopled = !!(place.characterIds?.length || (Array.isArray(place.params?.storyPeopleNames) && place.params.storyPeopleNames.length))
      tags.push(`<Picture ${images.length}> shows the place where it happens${peopled ? ' — only the place: nobody in that picture is in this shot unless named above' : ''}`)
    }
    if (extra.length) {
      const first = images.length + 1
      images.push(...extra)
      tags.push(`${extra.map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${extra.length > 1 ? 'are visual references' : 'is a visual reference'} for the shot`)
    }
    // The reference clip's soundtrack is <Audio 1>, labelled right before <Video 1>; standalone voices follow it.
    if (opts.refVideo) tags.push('<Video 1> is the previous shot: continue from it')
    const tagText = tags.join('. ')
    const prompt = opts.promptFor ? opts.promptFor('reference', tagText) : `${tagText}. ${opts.prompt}`
    const refId = refRecipeId(opts.videoRecipeId) ?? 'h3-reference'
    return step('video', async () => {
      const [job] = await submit({
        recipeId: refId,
        params: {
          prompt,
          images,
          audios,
          duration: opts.duration ?? 5,
          aspect: opts.aspect ?? '16:9',
          ...(opts.firstFrame ? { firstFrame: opts.firstFrame } : {}),
          ...(opts.refVideo ? { refVideo: opts.refVideo } : {}),
          ...common(refId)
        },
        label: 'Animated scene',
        origin: opts.origin,
        characterIds: opts.characters.map((c) => c.id),
        projectId: opts.projectId
      })
      opts.onStage?.('video', job)
      return waitForChain(job.id)
    })
  }

  // FastH3 takes no voice references: the prompt's quoted lines, spoken by the cast, become its audio guide.
  const fastPrompt = opts.promptFor ? opts.promptFor('fast', '') : opts.prompt
  const speaking = !opts.voiceGuide && opts.autoVoices !== false && opts.characters.some((c) => hasVoice(c.voice)) && !!quotedLines(fastPrompt, opts.characters)
  const guiding = speaking ? step('voice', () => spokenGuide(fastPrompt, opts.characters, { projectId: opts.projectId })) : undefined
  let keyframe: string | undefined = opts.firstFrame ?? opts.keyframeAssetId
  const clipRequest = (first: string | undefined, guide: { asset: { id: ID }; duration: number } | undefined): GenRequest => ({
    recipeId: 'h3-fast',
    params: {
      prompt: fastPrompt,
      ...(first ? { firstFrame: first } : {}),
      // The clip lasts at least as long as its lines.
      duration: guide ? Math.min(15, Math.max(opts.duration ?? 5, Math.ceil(guide.duration * 2) / 2)) : (opts.duration ?? 5),
      aspect: opts.aspect ?? '16:9',
      ...common('h3-fast'),
      ...(guide ? { voiceGuide: guide.asset.id } : {})
    },
    label: 'Animated scene',
    origin: opts.origin,
    characterIds: opts.characters.map((c) => c.id),
    projectId: opts.projectId
  })
  if (!keyframe && opts.chain) {
    // One chain: the keyframe (and any repaint of it), then the clip on its picture.
    const guide = await guiding
    const req = opts.keyframeRequest ?? sceneImageRequest({ prompt: opts.prompt, characters: opts.characters, aspect: opts.aspect ?? '16:9', projectId: opts.projectId, recipeId: opts.imageRecipeId, extraParams: opts.imageParams, angles: opts.angles })
    const chained = chainAfter({ ...req, origin: req.origin ?? opts.origin }, clipRequest(undefined, guide), 'firstFrame', opts.keepKeyframe)
    // The keyframe's turn to make room comes first; the whole chain then holds the video's turn until the clip is in.
    await opts.between?.('images')
    try {
      return await step('video', async () => {
        const [kf] = await submit(chained)
        opts.onStage?.('keyframe', kf)
        return waitForChain(kf.id)
      })
    } finally {
      if (guide && !opts.voiceGuide) void invoke('assets:delete', guide.asset.id, true).catch(() => {})
    }
  }
  if (!keyframe) {
    const req =
      opts.keyframeRequest ??
      sceneImageRequest({ prompt: opts.prompt, characters: opts.characters, aspect: opts.aspect ?? '16:9', projectId: opts.projectId, recipeId: opts.imageRecipeId, extraParams: opts.imageParams, angles: opts.angles })
    const done = await step('images', async () => {
      const [kf] = await submit(req)
      opts.onStage?.('keyframe', kf)
      // A keyframe painted in the story's style and then repainted with the characters: the repaint is the frame.
      return waitForChain(kf.id)
    })
    if (done.status !== 'done' || !done.outputs[0]) {
      void guiding?.then((g) => g && invoke('assets:delete', g.asset.id, true)).catch(() => {})
      return done
    }
    keyframe = done.outputs[0]
  }
  const first = keyframe
  const guide = await guiding
  try {
    return await step('video', async () => {
      const [job] = await submit(clipRequest(first, guide))
      opts.onStage?.('video', job)
      return waitForChain(job.id)
    })
  } finally {
    if (guide) void invoke('assets:delete', guide.asset.id, true).catch(() => {})
  }
}

/** `next` after the last render of `req`'s chain (a repaint of the picture…), on its picture; that model unloads first. */
type AnimateOpts = Parameters<typeof animateScene>[0]

/**
 * A clip on a video model of the user's own (a skill's ComfyUI workflow): only the settings it has — the prompt, a start
 * picture (the keyframe: painted first when there's none), length, aspect, the spoken guide, its model and LoRAs.
 */
async function animateCustom(
  recipe: RecipeInfo,
  opts: AnimateOpts,
  io: { submit: (req: GenRequest) => Promise<GenJob[]>; step: <T>(phase: 'images' | 'video' | 'voice', fn: () => Promise<T>) => Promise<T>; common: (id: string) => Record<string, unknown> }
): Promise<GenJob> {
  const has = (key: string): boolean => recipe.params.some((p) => p.key === key)
  const promptKey = recipe.params.find((p) => p.type === 'prompt')?.key ?? 'prompt'
  const imageKey = has('firstFrame') ? 'firstFrame' : recipe.params.find((p) => p.type === 'image')?.key
  const prompt = opts.promptFor ? opts.promptFor('fast', '') : opts.prompt
  const extra = io.common(recipe.id)
  const params: Record<string, unknown> = {
    [promptKey]: prompt,
    ...(has('duration') ? { duration: opts.duration ?? 5 } : {}),
    ...(has('aspect') ? { aspect: opts.aspect ?? '16:9' } : {}),
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'voiceGuide' || has('voiceGuide'))),
    ...(extra.loras && !recipe.params.some((p) => p.type === 'loras') ? { loras: undefined } : {})
  }
  // A model that can't take the spoken lines itself: the lip-sync pass after it syncs the mouths to them (when installed).
  const voice = opts.voiceGuide && !has('voiceGuide') && needsLipSyncPass(recipe) && lipSyncPass() ? opts.voiceGuide : undefined
  const synced = (r: GenRequest): GenRequest => (voice ? withLipSync(r, voice) : r)
  let first = opts.firstFrame ?? opts.keyframeAssetId
  if (imageKey && !first) {
    const req = opts.keyframeRequest ?? sceneImageRequest({ prompt: opts.prompt, characters: opts.characters, aspect: opts.aspect ?? '16:9', projectId: opts.projectId, recipeId: opts.imageRecipeId, extraParams: opts.imageParams, angles: opts.angles })
    if (imageKey === 'firstFrame' && opts.chain) {
      await opts.between?.('images')
      return io.step('video', async () => {
        const [kf] = await io.submit(synced(chainAfter({ ...req, origin: req.origin ?? opts.origin }, { recipeId: recipe.id, params, label: 'Animated scene', origin: opts.origin, characterIds: opts.characters.map((c) => c.id), projectId: opts.projectId }, 'firstFrame', opts.keepKeyframe)))
        opts.onStage?.('keyframe', kf)
        return waitForChain(kf.id)
      })
    }
    const done = await io.step('images', async () => {
      const [kf] = await io.submit(req)
      opts.onStage?.('keyframe', kf)
      return chainResult(kf.id)
    })
    if (!done.outputs[0]) return done.job
    first = done.outputs[0]
  }
  return io.step('video', async () => {
    const [job] = await io.submit(synced({ recipeId: recipe.id, params: { ...params, ...(imageKey && first ? { [imageKey]: first } : {}) }, label: 'Animated scene', origin: opts.origin, characterIds: opts.characters.map((c) => c.id), projectId: opts.projectId }))
    opts.onStage?.('video', job)
    return waitForChain(job.id)
  })
}

/** `req` (and its own follow-ups), then `next` on its last picture; `fallback` = a failed `next` hands that picture to the origin. */
export function chainAfter(req: GenRequest, next: GenRequest, into: GenFollowUp['into'], fallback = false): GenRequest {
  if (!req.then) return { ...req, then: { request: next, into, free: true, ...(fallback ? { fallback } : {}) } }
  return { ...req, then: { ...req.then, request: chainAfter(req.then.request, next, into, fallback) } }
}

function hasModel(re: RegExp): boolean {
  return (useGen.getState().models.diffusion_models ?? []).some((m) => re.test(m))
}
