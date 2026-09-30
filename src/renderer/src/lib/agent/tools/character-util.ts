// Character renders for app tools, made the way Character Studio and story characters make them: a portrait
// from words in the image model's own prompt format, the character sheet from the reference with the edit
// model, and a designed voice sample — each inside the tool's automation plan (`lib/flows.ts`), renders pinned
// to the ComfyUI the plan picked.
import type { FlowNeeds } from '@shared/flows'
import type { Asset, Character, GenJob, ID, RecipeInfo, SheetSlot } from '@shared/types'
import { invoke } from '@/lib/api'
import { pickEditRecipe, pickTextImageRecipe, sheetSlotRequest, slotsFor, takesImages } from '@/lib/characters'
import type { FlowRun } from '@/lib/flows'
import type { LlmChoice } from '@/lib/llm'
import { buildPrompt, promptFormat, tagsFor } from '@/lib/prompt-format'
import { DEFAULT_PREVIEW_LINE } from '@/lib/voice'
import { db, loadCollection } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { completeJson } from '@/features/stories/engine/llm'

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
export function cantRender(c: Character, what: 'portrait' | 'sheet'): string | undefined {
  if (what === 'portrait') {
    if (!c.appearance.trim() && !c.description.trim()) return `Describe how ${c.name} looks first (update_character appearance).`
    if (!pickTextImageRecipe()) return 'No image model is available. Start ComfyUI and check Models.'
    return undefined
  }
  if (!c.referenceAssetId && !c.sheet.front) return `${c.name} has no reference picture yet — make a portrait first (generate_character_portrait) or give a reference image.`
  if (!pickEditRecipe()) return 'Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.'
  return undefined
}

/** What a character's renders need from the flow planner (the chat's text model is added by `toolFlow`). */
export function characterNeeds(c: Character, want: { portrait?: boolean; sheet?: boolean; voice?: boolean; count?: number; style?: string }): FlowNeeds {
  const intent = [c.appearance || c.description || c.name, want.style].filter(Boolean).join('. ')
  const needs: FlowNeeds = {}
  if (want.portrait) needs.image = { intent, count: want.count ?? 1 }
  if (want.sheet) needs.edit = { intent, count: slotsFor(c.sheetDetail).length }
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
export async function portraitJobs(c: Character, run: FlowRun, opts: { style?: string; extra?: string; count?: number; llm?: LlmChoice }): Promise<GenJob[]> {
  const look = c.appearance.trim() || c.description.trim()
  if (!look) throw new Error(`Describe how ${c.name} looks first (appearance).`)
  const planned = recipeById(run.image?.recipeId)
  const recipe = fromText(planned) && planned.available ? planned : pickTextImageRecipe()
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  ensureAvailable(recipe)
  const file = recipe.id === planned?.id ? run.image?.model : undefined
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
  return run.hold(
    'images',
    () =>
      useGen.getState().submit(
        run.pin({ recipeId: recipe.id, params, batch: count, label: `${c.name} · Portrait`, origin: { type: 'character', id: c.id }, characterIds: [c.id], projectId: c.projectId })
      ),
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
 * Queue the character sheet (every panel of its detail level, or `only` these) from the reference, with the plan's
 * edit model (else Qwen Edit / Klein). Each panel lands in its sheet slot as it finishes (main's `character` hook).
 */
export async function sheetJobs(c: Character, run: FlowRun, only?: SheetSlot[]): Promise<GenJob[]> {
  if (!c.referenceAssetId && !c.sheet.front) throw new Error(`${c.name} has no reference picture yet — make a portrait first (generate_character_portrait) or give a reference image.`)
  const planned = recipeById(run.edit?.recipeId)
  const recipe = planned?.available && takesImages(planned) ? planned : pickEditRecipe()
  if (!recipe) throw new Error('Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.')
  ensureAvailable(recipe)
  const slots = slotsFor(c.sheetDetail).filter((s) => !only?.length || only.includes(s.slot))
  if (!slots.length) throw new Error(`None of those panels are on a ${c.sheetDetail} sheet.`)
  // Taking turns with the text model on one GPU: the images' turn lasts until the sheet is in.
  return run.hold(
    'images',
    async () => {
      const jobs: GenJob[] = []
      for (const s of slots) jobs.push(...(await useGen.getState().submit(run.pin(sheetSlotRequest(c, s, recipe)))))
      return jobs
    },
    (jobs) => (run.plan?.sequence ? Promise.all(jobs.map((j) => waitForJob(j.id))) : undefined)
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
