// Cover studio: design a story's cover (its "face" on story cards) with any installed image model —
// recipe, checkpoint and LoRA stack, the prompt written in that model's own format
// (`lib/prompt-format.ts`) — optionally with characters on it, kept on-model through an edit / reference
// model and their sheet references (`characterRefs` in `lib/characters.ts`).
//
// How it paints (`planCover`):
//  - no characters with pictures: the chosen model (Automatic = the best text-to-image model, or the
//    family the LoRAs were made for) paints from the prompt;
//  - characters + a model that takes references (Qwen Edit, Flux 2 Klein, or Automatic): one render with
//    their references, the prompt naming them ("Mara is the person in <image1>…" is added);
//  - characters + a text-only model (SDXL, Krea, Anima…): that model paints the cover first (a draft, with
//    their looks in words), then the edit model repaints it with each character from their sheet —
//    the chosen model's look, the characters' faces.
// Every render is a job with `origin: { type: 'scenario' | 'adventure', id, sub: 'cover-option' }` (drafts
// 'cover-draft'), so the results stay with the story even if the page closes; the user picks one as the
// cover (`setCover`). A draft whose repaint was still to come when the app quit stays a draft.
import { create } from 'zustand'
import type { Adventure, Asset, Character, GenJob, GenRequest, ID, LoraRef, RecipeInfo, Scenario, StoryCard } from '@shared/types'
import { errorText } from '@/lib/api'
import { characterRefs, lorasFor, pickEditRecipe, resolveSceneRecipe, sceneImageRequest, takesImages, withEditSettings, type LoraInfo } from '@/lib/characters'
import { imageChoice, withImageSettings } from '@/lib/image-settings'
import type { LlmChoice } from '@/lib/llm'
import { buildPrompt, negativeFor, promptFormat, type FormatInfo, type PromptSubject } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { toast } from '@/stores/toast'
import type { StoryInfo } from './ai'
import { castIds } from './cast'
import type { CoverTarget } from './cover'
import { complete, storyModel } from './llm'
import { helperEffort } from './thinking'
import { characterById, PERSONA_ID, personaAvatarId, playerMode } from './player'
import { withStoryRun } from './story-characters'

export const COVER_OPTION = 'cover-option'
export const COVER_DRAFT = 'cover-draft'

const originType = (t: CoverTarget): 'scenario' | 'adventure' => (t.collection === 'scenarios' ? 'scenario' : 'adventure')

/** What the user set up in the studio. */
export interface CoverDesign {
  /** undefined = Automatic. */
  recipeId?: string
  /** Checkpoint / diffusion model file for the chosen recipe. */
  model?: string
  loras?: LoraRef[]
  /** The chosen model's other settings (sampling, size, hires fix…; on Automatic the hires fix). */
  params?: Record<string, unknown>
  /** Characters on the cover (their ids; `PERSONA_ID` = the player's profile). */
  characterIds: ID[]
  prompt: string
  aspect: string
  /** Variations to choose from (1–4). */
  count: number
}

/** How a design will render. */
export interface CoverPlan {
  /** The recipe that paints the picture. */
  recipe?: RecipeInfo
  /** Its model file, when known (decides the prompt format). */
  model?: string
  /** Automatic picked the recipe. */
  auto: boolean
  /** The characters' references go into that same render. */
  refs: boolean
  /** Painted by `recipe` first, then this edit model repaints it with the characters' references. */
  restage?: RecipeInfo
  /** The format the prompt is written in (of `recipe`). */
  format: FormatInfo
  /** Characters kept on-model from their pictures, and those only described in words. */
  referenced: Character[]
  described: Character[]
  /** Why it can't render as set up. */
  problem?: string
}

const TAG_FORMATS = new Set(['danbooru', 'pony', 'anima'])
export const isTagFormat = (f: FormatInfo): boolean => TAG_FORMATS.has(f.format)

/** Image recipes the studio offers: everything that paints stills except pure image editors. */
export function coverRecipes(recipes: RecipeInfo[] = useGen.getState().recipes): RecipeInfo[] {
  return recipes.filter((r) => r.kind === 'image' && r.mode !== 'image-edit')
}

const needsImages = (r: RecipeInfo): boolean => r.params.some((p) => p.key === 'images' && p.required)

export function charactersOf(ids: ID[]): Character[] {
  return ids.map((id) => characterById(id)).filter((c): c is Character => !!c)
}

/** Work out which recipe(s) paint the design and in which prompt format. */
export function planCover(d: Pick<CoverDesign, 'recipeId' | 'model' | 'characterIds'>, loras: LoraInfo[] = []): CoverPlan {
  const recipes = useGen.getState().recipes
  const chars = charactersOf(d.characterIds)
  const withPics = chars.filter((c) => characterRefs(c, 1).length > 0)
  const words = chars.filter((c) => !withPics.includes(c))
  const chosen = d.recipeId ? recipes.find((r) => r.id === d.recipeId) : undefined
  if (d.recipeId && !chosen) {
    return { auto: false, refs: false, format: promptFormat(d.recipeId, d.model), referenced: [], described: chars, problem: 'That image model isn’t available right now — pick another or Automatic.' }
  }
  if (chosen) {
    const run = resolveSceneRecipe({ recipeId: chosen.id, refs: withPics.length > 0, loras, model: d.model })
    const model = run.model
    const missing = !chosen.available ? `${chosen.name} is missing ${chosen.missing?.join(', ') || 'model files'} — get them on the Models page.` : undefined
    if (withPics.length && takesImages(chosen)) {
      return { recipe: chosen, model, auto: false, refs: true, format: promptFormat(chosen.id, model, { refs: true }), referenced: withPics, described: words, problem: missing }
    }
    if (withPics.length) {
      // A text-only model: it paints the cover, then the edit model puts the characters in from their sheets.
      const edit = pickEditRecipe(recipes)
      if (edit) return { recipe: chosen, model, auto: false, refs: false, restage: edit, format: promptFormat(chosen.id, model), referenced: withPics, described: words, problem: missing }
      return { recipe: chosen, model, auto: false, refs: false, format: promptFormat(chosen.id, model), referenced: [], described: chars, problem: missing }
    }
    return {
      recipe: chosen,
      model,
      auto: false,
      refs: false,
      format: promptFormat(chosen.id, model),
      referenced: [],
      described: chars,
      problem: missing ?? (needsImages(chosen) ? `${chosen.name} paints from reference pictures — add a character with a sheet, or pick another model.` : undefined)
    }
  }
  const run = resolveSceneRecipe({ refs: withPics.length > 0, loras })
  if (!run.recipe) return { auto: true, refs: false, format: promptFormat(undefined), referenced: [], described: chars, problem: 'No image model is available. Start ComfyUI and check Models.' }
  return {
    recipe: run.recipe,
    model: run.model,
    auto: true,
    refs: run.refs,
    format: promptFormat(run.recipe.id, run.model, { refs: run.refs }),
    referenced: run.refs ? withPics : [],
    described: run.refs ? words : chars
  }
}

/** "A", "A and B", "A, B and C". */
function listNames(cs: Character[]): string {
  const n = cs.map((c) => c.name)
  return n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}` : (n[0] ?? '')
}

/** One line on how the plan paints, for the studio. */
export function planSummary(p: CoverPlan): string {
  if (!p.recipe || p.problem) return p.problem ?? ''
  const names = listNames
  if (p.restage) return `${p.recipe.name} paints the cover, then ${p.restage.name} repaints ${names(p.referenced)} from their sheet${p.referenced.length > 1 ? 's' : ''}.`
  if (p.refs) return `${p.recipe.name} paints with ${names(p.referenced)}’s reference pictures, so they stay on-model.`
  if (p.described.length) return `${p.recipe.name} paints from the prompt — ${names(p.described)} ${p.described.length > 1 ? 'are' : 'is'} described in words${p.described.some((c) => characterRefs(c, 1).length) ? ' (no edit model to keep faces)' : ''}.`
  return `${p.recipe.name}${p.auto ? ' (Automatic)' : ''} paints from the prompt.`
}

// ─── The story: characters and words ─────────────────────────────────────────

const isAdventure = (d: Scenario | Adventure): d is Adventure => 'actions' in d

/** Characters that belong to the story: the player, the cast and story characters (cards linked to characters). */
export function storyCharacterIds(doc: Scenario | Adventure): ID[] {
  const out: ID[] = []
  const add = (id: ID | undefined): void => {
    if (id && !out.includes(id)) out.push(id)
  }
  if (isAdventure(doc)) {
    const mode = playerMode(doc.player)
    if (mode === 'character') add(doc.player.characterId)
    else if (mode === 'persona' && personaAvatarId()) add(PERSONA_ID)
  }
  for (const id of castIds(doc.cards)) add(id)
  for (const c of doc.cards as StoryCard[]) if (c.characterId && db.get('characters', c.characterId)) add(c.characterId)
  return out
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n).replace(/[\s,;:]+\S*$/, '')}…` : t
}

/**
 * First sentence(s) of a text, up to `n` characters, for a picture: placeholders dropped, and sentences
 * told to "you" left out (they don't describe anything an image model can paint).
 */
function sentences(s: string, n: number): string {
  const t = s.replace(/\$\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim()
  const parts = (t.match(/[^.!?]+[.!?]+["”’]?/g) ?? [t]).map((p) => p.trim()).filter((p) => !/\b(you|your|yours|yourself)\b/i.test(p))
  let out = ''
  for (const p of parts) {
    if ((out + p).length > n && out) break
    out = out ? `${out} ${p}` : p
  }
  return out ? clip(out, n) : ''
}

/** Where the story happens, in words: a location card, else the plot essentials or the premise. */
export function storySetting(info: StoryInfo): string {
  const place = info.cards.find((c) => c.type === 'location' && c.entry.trim())
  if (place) return [place.name.trim(), sentences(place.entry, 200)].filter(Boolean).join(' — ')
  return sentences(info.plot.plotEssentials, 200) || sentences(info.description, 200) || sentences(info.opening, 200)
}

/** A setting sentence as short tags: "a black islet with a white lighthouse whose lamp…" → "black islet", "white lighthouse", … */
function settingTags(setting: string): string[] {
  return setting
    .toLowerCase()
    .split(/[,;:.—–()]|\s-\s|\b(?:with|whose|where|which|while|and|of|in|on|at|under|over)\b/)
    .map((t) => t.trim().replace(/^(a|an|the|its|their|his|her)\s+/, ''))
    .filter((t) => t && t.split(/\s+/).length <= 4 && t.length > 2)
    .slice(0, 10)
}

const COVER_TAGS = ['cinematic composition', 'dramatic lighting', 'detailed background']

/** 1girl / 1boy for tag models, from how a character is described. */
function countFor(c: Character): string | undefined {
  const own = c.appearanceTags?.find((t) => /^\d(girl|boy|other)s?$/.test(t))
  if (own) return own
  const t = `${c.appearance} ${c.description}`.toLowerCase()
  const fem = /\b(woman|girl|female|lady|she|her|queen|princess|mother|sister|daughter)\b/.test(t)
  const male = /\b(man|boy|male|he|him|his|king|prince|father|brother|son)\b/.test(t)
  return fem && !male ? '1girl' : male && !fem ? '1boy' : undefined
}

/**
 * A ready-to-edit prompt from the story (premise, setting) and the chosen characters, in the format of
 * the model that will paint. Characters with references in the same render are named only (their
 * pictures show them); everyone else is described.
 */
export function templatePrompt(info: StoryInfo, plan: CoverPlan, characters: Character[], trigger?: string): string {
  const fmt = plan.format
  const tagged = isTagFormat(fmt)
  const pictured = new Set(plan.refs ? plan.referenced.map((c) => c.id) : [])
  // Names (and looks where no picture shows them); the pose and framing go in the camera line.
  const subjects: PromptSubject[] = characters.map((c) => ({
    name: c.name,
    look: pictured.has(c.id) ? undefined : c.appearance || undefined,
    tags: c.appearanceTags?.filter((t) => !/^\d(girl|boy|other)s?$/.test(t)),
    count: tagged ? countFor(c) : undefined
  }))
  const setting = storySetting(info)
  if (tagged) {
    return buildPrompt(fmt, {
      subjects,
      cameraTags: characters.length ? ['cowboy shot', 'looking at viewer', ...COVER_TAGS] : ['wide shot', 'scenery', 'no humans', ...COVER_TAGS],
      setting,
      settingTags: settingTags(setting),
      extra: trigger
    })
  }
  const premise = setting.includes(sentences(info.description, 220)) ? '' : sentences(info.description, 220)
  const camera =
    characters.length > 1
      ? 'Cinematic key art for a story cover: the characters stand together in the foreground, full figures, facing the viewer'
      : characters.length
        ? 'Cinematic key art for a story cover: the character stands in the foreground, full figure, facing the viewer with a determined look'
        : 'Cinematic key art for a story cover, a wide establishing view'
  return buildPrompt(fmt, {
    camera,
    subjects,
    setting,
    mood: premise ? `The story: ${premise}` : undefined,
    lighting: 'Dramatic, atmospheric lighting with depth and a strong focal point',
    style: 'richly detailed illustration, like a book cover or game key art, no text or lettering',
    extra: trigger
  })
}

function storyBrief(info: StoryInfo): string {
  const places = info.cards.filter((c) => c.type === 'location' && c.entry.trim()).slice(0, 3)
  return [
    info.title && `Title: ${info.title}`,
    info.description && `Premise: ${clip(info.description, 700)}`,
    info.plot.plotEssentials && `Plot essentials: ${clip(info.plot.plotEssentials, 900)}`,
    info.opening && `Opening: ${clip(info.opening.replace(/\$\{[^}]*\}/g, 'the hero'), 800)}`,
    places.length && `Places: ${places.map((p) => `${p.name} — ${clip(p.entry, 200)}`).join('; ')}`
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * The story model writes the cover prompt in the painting model's format, with the chosen characters
 * (by name, and their looks when no picture shows them). `direction`: what the user already wrote.
 */
export async function writeCoverPrompt(opts: { info: StoryInfo; plan: CoverPlan; characters: Character[]; direction?: string; trigger?: string; llm?: LlmChoice }): Promise<string> {
  const { info, plan, characters } = opts
  const fmt = plan.format
  const pictured = new Set(plan.refs ? plan.referenced.map((c) => c.id) : [])
  const who = characters.length
    ? `The cover shows these characters, recognisably, as its focus:\n${characters.map((c) => `- ${c.name}${pictured.has(c.id) ? ' (their reference pictures are attached for you — refer to them by name only)' : c.appearance ? `: ${clip(c.appearance, 260)}` : ''}`).join('\n')}`
    : 'No particular characters: pick the single most iconic image for the story — a place, a moment, an object, or figures seen from afar.'
  const system = [
    'You design the cover illustration of an interactive story — its face on the story card, like a book cover or game key art. Write ONE prompt for the image model that paints it.',
    `How that model reads prompts: ${fmt.guide}`,
    fmt.format === 'edit' ? 'Refer to each character by name; the reference bindings are added after your prompt.' : '',
    'Describe only what is visible. Never write the title or any words, captions, signs or lettering into the prompt (image models paint them as text). Reply with the prompt only — no preamble, no quotes.'
  ]
    .filter(Boolean)
    .join('\n')
  const prompt = [
    storyBrief(info),
    who,
    opts.direction?.trim() ? `The author's direction for the cover (follow it): ${clip(opts.direction, 600)}` : '',
    'Write the cover prompt.'
  ]
    .filter(Boolean)
    .join('\n\n')
  // The cover studio isn't tied to a story's settings: Settings' default for stories (else Off).
  const text = await complete({ system, prompt, temperature: 0.85, maxTokens: 420, llm: opts.llm, effort: helperEffort(undefined, 'writing') })
  let out = text
    .replace(/^(image |cover )?prompt:\s*/i, '')
    .replace(/[*_`#]+/g, '')
    .replace(/["“”]([^"“”]{0,80})["“”]/g, '$1')
    .replace(/["“”]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!out) throw new Error('The model did not return a cover prompt. Try again or pick another model.')
  if (isTagFormat(fmt) && fmt.prefix && !out.toLowerCase().startsWith(fmt.prefix.split(',')[0])) out = `${fmt.prefix}, ${out}`
  const t = opts.trigger?.trim()
  if (t && !out.toLowerCase().includes(t.toLowerCase())) out = `${out.replace(/[,.]?\s*$/, ',')} ${t}`
  return out
}

/** The story model for prompt writing: the adventure's own, else the app default. */
export function coverLlm(t: CoverTarget): LlmChoice | undefined {
  return t.collection === 'adventures' ? storyModel(db.get('adventures', t.id)) : storyModel()
}

// ─── Rendering ───────────────────────────────────────────────────────────────

/** Draft jobs waiting to be repainted with the characters (job id → true). */
export const useRestaging = create<{ ids: Record<ID, true> }>(() => ({ ids: {} }))
function restaging(id: ID, on: boolean): void {
  useRestaging.setState((s) => {
    const ids = { ...s.ids }
    if (on) ids[id] = true
    else delete ids[id]
    return { ids }
  })
}

const NO_TEXT = 'text, title, logo, lettering, watermark, signature'

/** The request that repaints a draft cover with each character from their references. */
export function restageRequest(opts: { draft: ID; characters: Character[]; edit: RecipeInfo; aspect: string; origin: GenRequest['origin']; projectId?: ID; loras?: LoraRef[]; label?: string }): GenRequest {
  const { edit } = opts
  const klein = edit.id === 'flux2-klein'
  const cap = edit.params.find((p) => p.key === 'images')?.maxItems ?? (klein ? 4 : 6)
  const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
  const images: ID[] = [opts.draft]
  const names: string[] = []
  const people = opts.characters.slice(0, Math.max(1, cap - 1))
  const each = Math.max(1, Math.min(2, Math.floor((cap - 1) / Math.max(1, people.length))))
  for (const c of people) {
    const refs = characterRefs(c, each)
      .filter((id) => !images.includes(id))
      .slice(0, Math.max(0, cap - images.length))
    if (!refs.length) continue
    const first = images.length + 1
    images.push(...refs)
    names.push(`${c.name} is the person in ${refs.map((_, i) => label(first + i)).join(' and ')}`)
  }
  const prompt = `Repaint ${label(1)} keeping its composition, camera, poses, setting, lighting, colours and art style exactly, but make each character in it look exactly like their reference: ${names.join('; ')}. Keep their faces, hair and outfits exactly as in the references, rendered in the art style of ${label(1)}. Change nothing else and add no text.`
  const params: Record<string, unknown> = { prompt, images, aspect: opts.aspect, quality: '1', coverStage: 'characters' }
  if (edit.params.some((p) => p.key === 'sizeFrom')) params.sizeFrom = 'reference'
  if (opts.loras?.length && edit.params.some((p) => p.type === 'loras')) params.loras = opts.loras
  return withEditSettings({ recipeId: edit.id, params, label: opts.label, origin: opts.origin, characterIds: opts.characters.map((c) => c.id), projectId: opts.projectId })
}

/** Build the render(s) for a design without submitting (the studio also shows what will run). */
export function coverRequest(t: CoverTarget, d: CoverDesign, plan: CoverPlan, loras: LoraInfo[]): GenRequest {
  const doc = db.get(t.collection, t.id)
  if (!plan.recipe) throw new Error(plan.problem ?? 'No image model is available.')
  const chars = charactersOf(d.characterIds)
  const negative = [...new Set([negativeFor(plan.format), NO_TEXT].join(', ').split(/\s*,\s*/).filter(Boolean))].join(', ')
  // The reference bindings ("Mara is the person in <image1>…") follow as their own sentence.
  const prompt = plan.refs ? d.prompt.trim().replace(/([^.!?])$/, '$1.') : d.prompt.trim()
  const req = sceneImageRequest({
    prompt,
    // Same render: the referenced characters go in as pictures; a draft for repainting paints them from words.
    characters: plan.refs ? chars : [],
    aspect: d.aspect,
    origin: { type: originType(t), id: t.id, sub: plan.restage ? COVER_DRAFT : COVER_OPTION },
    projectId: doc?.projectId,
    recipeId: plan.recipe.id,
    extraParams: plan.auto ? undefined : { model: d.model },
    loras: lorasFor(plan.recipe, loras),
    negative,
    formatted: true,
    meta: plan.restage ? { coverStage: 'draft' } : undefined
  })
  // Every setting chosen for the model (on Automatic the hires fix).
  const full = withImageSettings(req, plan.auto ? undefined : plan.recipe.id, d.params)
  full.characterIds = chars.map((c) => c.id)
  full.label = `Cover · ${doc?.title || 'Story'}`.slice(0, 60)
  return full
}

/**
 * Paint `count` cover options for a story. Returns the queued jobs; with a repaint step each draft
 * is handed to the edit model as soon as it lands (even if the studio was closed).
 */
export async function paintCovers(t: CoverTarget, d: CoverDesign, loras: LoraInfo[]): Promise<GenJob[]> {
  const doc = db.get(t.collection, t.id)
  if (!doc) throw new Error('The story no longer exists.')
  if (!d.prompt.trim()) throw new Error('Write a prompt first.')
  const plan = planCover(d, loras)
  if (plan.problem) throw new Error(plan.problem)
  const req = coverRequest(t, d, plan, loras)
  // Under the story's automation plan (lib/flows.ts): drafts and repaints on the ComfyUI it placed them on.
  return withStoryRun({ kind: t.collection, id: t.id }, false, async (run) => {
    const jobs = await run.hold(
      'images',
      () => useGen.getState().submit(run.pin({ ...req, batch: Math.max(1, Math.min(4, d.count)) })),
      (js) => Promise.all(js.map((j) => waitForJob(j.id)))
    )
    if (plan.restage) {
      const edit = plan.restage
      const people = plan.referenced
      for (const j of jobs) void repaintWhenDone(j, { t, edit, people, aspect: d.aspect, loras: lorasFor(edit, loras), label: req.label, projectId: doc.projectId, pin: run.pin })
    } else {
      for (const j of jobs) void reportFailure(j)
    }
    return jobs
  })
}

async function reportFailure(j: GenJob): Promise<void> {
  const done = await waitForJob(j.id).catch(() => undefined)
  if (done?.status === 'error') toast.error('A cover didn’t render', done.error)
}

async function repaintWhenDone(job: GenJob, o: { t: CoverTarget; edit: RecipeInfo; people: Character[]; aspect: string; loras?: LoraRef[]; label?: string; projectId?: ID; pin?: (req: GenRequest) => GenRequest }): Promise<void> {
  restaging(job.id, true)
  try {
    const done = await waitForJob(job.id)
    if (done.status === 'error') toast.error('A cover didn’t render', done.error)
    const draft = done.status === 'done' ? done.outputs.find((id) => db.get('assets', id)?.kind !== 'video') ?? done.outputs[0] : undefined
    if (!draft) return
    const req = restageRequest({ draft, characters: o.people, edit: o.edit, aspect: o.aspect, origin: { type: originType(o.t), id: o.t.id, sub: COVER_OPTION }, projectId: o.projectId, loras: o.loras, label: o.label })
    const [next] = await useGen.getState().submit(o.pin ? o.pin(req) : req)
    if (next) void reportFailure(next)
  } catch (err) {
    toast.error('Couldn’t put the characters on the cover', errorText(err))
  } finally {
    restaging(job.id, false)
  }
}

/** Is this job one of the story's cover renders (options, drafts, or the one-click cover)? */
export function isCoverRender(j: Pick<GenJob, 'origin'>, t: CoverTarget): boolean {
  const o = j.origin
  return !!o && o.type === originType(t) && o.id === t.id && (o.sub === COVER_OPTION || o.sub === COVER_DRAFT || o.sub === 'cover')
}

/** Covers made for the story (options and earlier painted covers), newest first. */
export function coverOptions(assets: Asset[], t: CoverTarget): Asset[] {
  return assets
    .filter((a) => a.kind === 'image' && a.origin?.type === originType(t) && a.origin.id === t.id && (a.origin.sub === COVER_OPTION || a.origin.sub === 'cover'))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** When the studio was last opened per story (this session): newer options count as new. */
export const useCoverSeen = create<{ at: Record<string, number> }>(() => ({ at: {} }))
export const coverKey = (t: CoverTarget): string => `${t.collection}:${t.id}`
export function markCoversSeen(t: CoverTarget): void {
  useCoverSeen.setState((s) => ({ at: { ...s.at, [coverKey(t)]: Date.now() } }))
}

// ─── Remembered setup ────────────────────────────────────────────────────────

const LAST = 'stitch.coverStudio'

type Remembered = Pick<CoverDesign, 'recipeId' | 'model' | 'loras' | 'params' | 'aspect' | 'count'>

/** The last studio setup on this device (model, LoRAs, aspect, variations). */
export function lastDesign(): Partial<Remembered> {
  try {
    const raw = localStorage.getItem(LAST)
    return raw ? (JSON.parse(raw) as Partial<Remembered>) : {}
  } catch {
    return {}
  }
}

export function rememberDesign(d: Remembered): void {
  try {
    localStorage.setItem(LAST, JSON.stringify({ recipeId: d.recipeId, model: d.model, loras: d.loras, params: d.params, aspect: d.aspect, count: d.count }))
  } catch {
    // Storage unavailable: the studio just starts from its defaults next time.
  }
}

/** Where a new studio session starts: an adventure's own scene model, else the last setup, else the covers' model (Settings → Images). */
export function initialDesign(t: CoverTarget): Omit<CoverDesign, 'prompt' | 'characterIds'> & { trigger?: string } {
  const saved = lastDesign()
  const choice = imageChoice('covers')
  // Never used on this device: the covers' model and settings.
  const last: Partial<Remembered> = Object.keys(saved).length ? saved : { recipeId: choice.recipeId, model: choice.params?.model as string | undefined, loras: choice.params?.loras as LoraRef[] | undefined, params: choice.params }
  const adv = t.collection === 'adventures' ? db.get('adventures', t.id) : undefined
  const s = adv?.settings
  const own = !!(s?.imageRecipeId || s?.imageGen?.loras?.length)
  const recipeId = own ? s?.imageRecipeId : last.recipeId
  const known = !recipeId || useGen.getState().recipes.some((r) => r.id === recipeId)
  const params = own ? s?.imageGen?.params : last.params
  return {
    recipeId: known ? recipeId : undefined,
    model: known ? (own ? s?.imageGen?.model : last.model) : undefined,
    loras: own ? s?.imageGen?.loras : last.loras,
    params: known ? Object.fromEntries(Object.entries(params ?? {}).filter(([k]) => k !== 'model' && k !== 'loras')) : undefined,
    trigger: own ? s?.imageGen?.trigger : undefined,
    aspect: last.aspect ?? '16:9',
    count: last.count ?? 2
  }
}
