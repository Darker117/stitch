// Character renders for app tools, made the way Character Studio and story characters make them: a portrait
// from words in the image model's own prompt format, the character sheet from the reference with the model chosen
// for sheets (an edit model, or any model that paints each panel for the image editor to match), and a designed voice sample — each inside the tool's automation plan (`lib/flows.ts`), renders pinned
// to the ComfyUI the plan picked.
import type { FlowNeeds } from '@shared/flows'
import type { Asset, Character, GenJob, GenRequest, ID, ImageChoice, RecipeInfo, SheetSlot } from '@shared/types'
import { invoke } from '@/lib/api'
import { paintedSheetRequest, pickEditRecipe, pickTextImageRecipe, sheetSlotRequest, slotsFor, takesImages, withChoice, withEditSettings } from '@/lib/characters'
import type { FlowRun } from '@/lib/flows'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import type { LlmChoice } from '@/lib/llm'
import { buildPrompt, promptFormat, tagsFor } from '@/lib/prompt-format'
import { DEFAULT_PREVIEW_LINE } from '@/lib/voice'
import { db, loadCollection } from '@/stores/db'
import { useGen, waitForChain, waitForJob } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { painterNeeds, painterProblem, sheetLookTags, sheetPainter } from '@/features/characters/sheet'
import { completeJson } from '@/features/stories/engine/llm'
import { imageOf } from '@/features/studio/director/production'

export async function ensureCharacterData(): Promise<void> {
  await Promise.all((['characters', 'assets', 'adventures', 'scenarios', 'connectors'] as const).map((n) => loadCollection(n).catch(() => {})))
}

/** A portrait renders from words: recipes that insist on reference images can't. */
const fromText = (r: RecipeInfo | undefined): r is RecipeInfo => !!r && r.kind === 'image' && r.mode !== 'image-edit' && !r.params.some((p) => p.key === 'images' && p.required)

const recipeById = (id: string | undefined): RecipeInfo | undefined => (id ? useGen.getState().recipes.find((r) => r.id === id) : undefined)

/** Can a portrait / a sheet render right now (a model is listed, and ComfyUI is up or starts on demand)? */
export function renderReady(): { portrait: boolean; sheet: boolean } {
  const comfy = useGen.getState().comfy.some((c) => c.online) || !!useSettings.getState().settings?.comfyAutoLaunch
  return { portrait: comfy && !!pickTextImageRecipe(), sheet: comfy && !!pickEditRecipe() }
}

/** Why a portrait / the sheet can't start for this character (checked before any planning), or undefined. */
export function cantRender(c: Character, what: 'portrait' | 'sheet', director?: DirectorWorkflow): string | undefined {
  if (what === 'portrait') {
    if (!c.appearance.trim() && !c.description.trim()) return `Describe how ${c.name} looks first (update_character appearance).`
    if (!pickTextImageRecipe()) return 'No image model is available. Start ComfyUI and check Models.'
    return undefined
  }
  if (!c.referenceAssetId && !c.sheet.front) return `${c.name} has no reference picture yet — make a portrait first (generate_character_portrait) or give a reference image.`
  const paint = director ? undefined : sheetPainter(chosenRecipe('sheets'))
  if (paint) return painterProblem(paint)
  if (!pickEditRecipe()) return 'Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.'
  return undefined
}

/**
 * The Director's workflow for a chat with the Director agent: its image model (the chat's production's own, else
 * Settings → Images → Director) paints the portrait, then the image editor makes every panel of the sheet from it —
 * never the sheets' own painting model. Undefined in any other chat.
 */
export interface DirectorWorkflow {
  /** The painting model and its settings; unset = Automatic (the plan's pick for the look). */
  choice?: ImageChoice
}

export function directorWorkflow(ctx: { chatId?: ID; agentId?: ID }): DirectorWorkflow | undefined {
  const chat = ctx.chatId ? db.get('chats', ctx.chatId) : undefined
  if (ctx.agentId !== 'director' && chat?.agent?.agentId !== 'director') return undefined
  const p = chat?.productionId ? db.get('productions', chat.productionId) : undefined
  const choice = p ? imageOf(p) : imageChoice('director')
  return { choice: choice?.recipeId ? choice : undefined }
}

/** The ComfyUI to unload before the image editor works on a picture a job just painted (unless the editor painted it). */
export async function painterToFree(jobId: ID, run: FlowRun): Promise<ID | undefined> {
  const job = await waitForJob(jobId)
  const editor = recipeById(run.edit?.recipeId)
  const edit = editor?.available && takesImages(editor) ? editor : pickEditRecipe()
  return job.connectorId && edit && job.recipeId !== edit.id ? job.connectorId : undefined
}

/** The sheets' painting model and its file, when Settings → Images → Character sheets is one that paints from words. */
function sheetPaint(): { paint?: RecipeInfo; model?: string } {
  const paint = sheetPainter(chosenRecipe('sheets'))
  const model = imageChoice('sheets').params?.model
  return { paint, model: paint && typeof model === 'string' ? model : undefined }
}

/** What a character's renders need from the flow planner (the chat's text model is added by `toolFlow`). */
export function characterNeeds(c: Character, want: { portrait?: boolean; sheet?: boolean; voice?: boolean; count?: number; style?: string }, director?: DirectorWorkflow): FlowNeeds {
  const intent = [c.appearance || c.description || c.name, want.style].filter(Boolean).join('. ')
  const needs: FlowNeeds = {}
  const own = director?.choice?.recipeId ? { recipeId: director.choice.recipeId, ...(typeof director.choice.params?.model === 'string' ? { model: director.choice.params.model } : {}) } : {}
  if (want.portrait) needs.image = { intent, count: want.count ?? 1, ...own }
  if (want.sheet) {
    const { paint, model } = director ? { paint: undefined, model: undefined } : sheetPaint()
    const n = slotsFor(c.sheetDetail).length
    // A painting model for sheets paints each panel and the image editor matches it (a portrait keeps the image need).
    if (paint) needs.image ??= painterNeeds(c, paint, model, n).image
    needs.edit = { intent, count: n }
  }
  if (want.voice) needs.voice = { design: true }
  return needs
}

const ensureAvailable = (r: RecipeInfo): void => {
  if (!r.available) throw new Error(`${r.name} isn't ready${r.missing?.length ? ` — missing ${r.missing.join(', ')}` : ''}. Start ComfyUI or install the model.`)
}

/**
 * Queue a portrait from the character's look: upper body, facing the camera, plain background — in the format the
 * image model reads (Danbooru tags for anime checkpoints, prose for the rest). The plan's image pick, else the usual
 * order. The images phase stays taken until the first portrait is in.
 */
/** `choice`: a model picked for this kind of picture (the Director's, Settings → Images) — used with all its settings. */
export async function portraitJobs(c: Character, run: FlowRun, opts: { style?: string; extra?: string; count?: number; llm?: LlmChoice; choice?: ImageChoice }): Promise<GenJob[]> {
  const look = c.appearance.trim() || c.description.trim()
  if (!look) throw new Error(`Describe how ${c.name} looks first (appearance).`)
  const mine = recipeById(opts.choice?.recipeId)
  const own = fromText(mine) && mine.available ? mine : undefined
  const planned = recipeById(run.image?.recipeId)
  const recipe = own ?? (fromText(planned) && planned.available ? planned : pickTextImageRecipe())
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  ensureAvailable(recipe)
  const file = own ? (typeof opts.choice?.params?.model === 'string' ? opts.choice.params.model : undefined) : recipe.id === planned?.id ? run.image?.model : undefined
  const fmt = promptFormat(recipe.id, file)
  const tagged = fmt.format === 'danbooru' || fmt.format === 'pony' || fmt.format === 'anima'
  const extra = [opts.extra?.trim()].filter(Boolean).join(', ') || undefined
  let prompt: string
  if (tagged) {
    let tags = c.appearanceTags ?? []
    if (!tags.length) {
      tags = await run.step('text', () => tagsFor(look, run.llm ?? opts.llm))
      if (tags.length) await db.patch('characters', c.id, { appearanceTags: tags })
    }
    prompt = buildPrompt(fmt, { subjects: [{ tags, view: 'front' }], cameraTags: ['upper body', 'looking at viewer', 'standing'], settingTags: ['simple background', 'grey background'], style: opts.style, extra })
  } else {
    prompt = buildPrompt(fmt, {
      subjects: [{ look, action: 'looking at the viewer', view: 'front' }],
      camera: 'Upper-body character portrait, facing the camera, the outfit clearly visible',
      setting: 'a plain light grey studio background',
      lighting: 'Soft even studio lighting, sharp focus, highly detailed',
      style: opts.style,
      extra
    })
  }
  const params: Record<string, unknown> = { prompt, aspect: '3:4' }
  if (file) params.model = file
  if (fmt.negative && recipe.params.some((p) => p.key === 'negative')) params.negative = fmt.negative
  const count = Math.max(1, Math.min(4, Math.round(opts.count ?? 1)))
  const req: GenRequest = { recipeId: recipe.id, params, batch: count, label: `${c.name} · Portrait`, origin: { type: 'character', id: c.id }, characterIds: [c.id], projectId: c.projectId }
  return run.hold(
    'images',
    async () => useGen.getState().submit(run.pin(own && opts.choice ? await withChoice(req, opts.choice) : req)),
    (jobs) => (jobs[0] ? waitForJob(jobs[0].id) : undefined)
  )
}

/** The first picture a render made (throws with the render's error). */
export async function outputOf(jobId: ID): Promise<ID> {
  const j = await waitForJob(jobId)
  if (j.status === 'done' && j.outputs[0]) return j.outputs[0]
  throw new Error(j.status === 'canceled' ? 'The render was canceled' : j.error || 'Nothing came back from the render')
}

/**
 * Queue the character sheet (every panel of its detail level, or `only` these) from the reference, with the model
 * chosen for sheets (Settings → Images, with its settings): an edit model paints each panel from the reference; a model
 * that paints from words paints it and the image editor makes it the character. Else the plan's edit model (Qwen Edit
 * / Klein). Each panel lands in its sheet slot as it finishes (main's `character` hook).
 */
/**
 * The character sheet's panels. `editor`: always the image editor making each panel from the reference picture (the
 * Director: paint the portrait → unload → edit), whatever Settings → Images → Sheets says; `free`: the ComfyUI that
 * painted that picture, whose models are unloaded before the editor runs.
 */
export async function sheetJobs(c: Character, run: FlowRun, only?: SheetSlot[], opts: { editor?: boolean; free?: ID } = {}): Promise<GenJob[]> {
  if (!c.referenceAssetId && !c.sheet.front) throw new Error(`${c.name} has no reference picture yet — make a portrait first (generate_character_portrait) or give a reference image.`)
  const choice = imageChoice('sheets')
  const mine = opts.editor ? undefined : chosenRecipe('sheets')
  const { paint, model } = opts.editor ? { paint: undefined, model: undefined } : sheetPaint()
  if (paint) {
    const problem = painterProblem(paint)
    if (problem) throw new Error(problem)
  }
  const planned = recipeById(run.edit?.recipeId)
  const recipe = mine?.available && takesImages(mine) ? mine : planned?.available && takesImages(planned) ? planned : pickEditRecipe()
  if (!recipe) throw new Error('Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.')
  ensureAvailable(recipe)
  const slots = slotsFor(c.sheetDetail).filter((s) => !only?.length || only.includes(s.slot))
  if (!slots.length) throw new Error(`None of those panels are on a ${c.sheetDetail} sheet.`)
  const tags = paint ? await sheetLookTags(c, paint, model, run) : undefined
  const panel = async (s: (typeof slots)[number]): Promise<GenRequest> => {
    const req = paint ? await withChoice(paintedSheetRequest(c, s, paint, recipe, { model, tags }), choice) : opts.editor ? withEditSettings(sheetSlotRequest(c, s, recipe)) : await withChoice(withEditSettings(sheetSlotRequest(c, s, recipe)), choice)
    return opts.free ? { ...req, free: opts.free } : req
  }
  // Taking turns with the text model on one GPU: the images' turn lasts until the sheet is in.
  return run.hold(
    'images',
    async () => {
      const jobs: GenJob[] = []
      for (const s of slots) jobs.push(...(await useGen.getState().submit(run.pin(await panel(s)))))
      return jobs
    },
    (jobs) => (run.plan?.sequence ? Promise.all(jobs.map((j) => waitForChain(j.id))) : undefined)
  )
}

/** A voice description and a line in character, written by the text model from who they are. */
async function writeVoice(c: Character, llm: LlmChoice | undefined): Promise<{ voice?: string; line?: string }> {
  const res = await completeJson<Record<string, unknown>>({
    system:
      'You cast voices for characters. Reply with ONE JSON object: {"voice": string, "line": string}. voice: one line for a voice designer — gender, age, pitch and timbre, accent, pace and manner. line: one sentence of 8–20 words they would say, in character, without quote marks.',
    prompt: `Character: ${c.name}\nLooks: ${c.appearance || 'unknown'}\nWho they are: ${c.description || 'unknown'}`,
    maxTokens: 300,
    temperature: 0.6,
    llm
  }).catch(() => null)
  const s = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
  return { voice: s(res?.voice).slice(0, 300) || undefined, line: s(res?.line).replace(/^["“'‘]+|["”'’]+$/g, '').slice(0, 200) || undefined }
}

/**
 * Design a voice for the character (Qwen3-TTS VoiceDesign) and make its sample their voice — narration, dialogue
 * and the H3 <Audio> reference use it. The description: `description`, else the one they have, else written from
 * who they are.
 */
export async function designVoice(c: Character, run: FlowRun, opts: { description?: string; line?: string; llm?: LlmChoice; onStart?: () => void }): Promise<Asset> {
  let description = opts.description?.trim() || c.voice?.design?.trim() || c.fromStory?.voiceDesign?.trim()
  let line = opts.line?.trim() || c.fromStory?.voiceLine?.trim()
  if (!description) {
    const w = await run.step('text', () => writeVoice(c, run.llm ?? opts.llm))
    description = w.voice
    line ||= w.line
  }
  if (!description) throw new Error(`Couldn’t tell how ${c.name} sounds — pass a voice description.`)
  const text = line || DEFAULT_PREVIEW_LINE
  const design = description
  opts.onStart?.()
  // The voice engine runs where the plan put it (a GPU with room, or after the images).
  const asset = await run.step('voice', () => invoke('voice:design', { description: design, text, language: c.voice?.language, name: `${c.name} voice`, characterIds: [c.id] }))
  const connectorId = typeof asset.params?.connectorId === 'string' ? asset.params.connectorId : undefined
  await db.update('characters', c.id, (cur) => ({
    ...cur,
    voice: { ...(connectorId ? { connectorId } : {}), design, sampleAssetId: asset.id, sampleText: text, ...(cur.voice?.language ? { language: cur.voice.language } : {}) },
    updatedAt: Date.now()
  }))
  return asset
}

/** How a character's voice is set up, in a word. */
export function voiceKind(c: Character): string | undefined {
  const v = c.voice
  if (!v) return undefined
  if (v.sampleAssetId) return v.design ? 'designed' : 'cloned'
  if (v.voiceId) return 'library voice'
  if (v.design) return 'described (no sample yet)'
  return undefined
}
