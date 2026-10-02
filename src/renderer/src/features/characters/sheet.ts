import { useMemo } from 'react'
import { nanoid } from 'nanoid'
import type { FlowNeeds } from '@shared/flows'
import type { Character, GenJob, GenRequest, ID, RecipeInfo, SheetSlot } from '@shared/types'
import { paintedSheetRequest, paintsWithTags, pickEditRecipe, sheetSlotRequest, slotsFor, takesImages, withChoice, withEditSettings } from '@/lib/characters'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import { isFlowCanceled, startFlow, type FlowRun } from '@/lib/flows'
import { defaultLlm } from '@/lib/llm'
import { tagsFor } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'

export async function createCharacter(opts: { name: string; referenceAssetId?: ID; detail: Character['sheetDetail']; projectId?: ID; appearance?: string }): Promise<Character> {
  const now = Date.now()
  const c: Character = {
    id: nanoid(10),
    name: opts.name.trim() || 'Untitled character',
    description: '',
    appearance: opts.appearance ?? '',
    createdAt: now,
    updatedAt: now,
    projectId: opts.projectId,
    referenceAssetId: opts.referenceAssetId,
    sheet: {},
    sheetDetail: opts.detail,
    locked: false,
    tags: []
  }
  await db.put('characters', c)
  return c
}

const NEEDS_EDITOR = 'Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.'

/** The model a sheet paints with when it isn't an edit model: its panels are painted, then matched by the image editor. */
export function sheetPainter(recipe: RecipeInfo | undefined): RecipeInfo | undefined {
  return recipe && recipe.kind === 'image' && !takesImages(recipe) ? recipe : undefined
}

/** Why a painting model can't paint the sheet (it isn't ready, or there's no image editor to match the panels). */
export function painterProblem(paint: RecipeInfo): string | undefined {
  if (!paint.available) return `${paint.name} isn't ready${paint.missing?.length ? ` — missing ${paint.missing.join(', ')}` : ''}. Start ComfyUI or pick another sheet model.`
  if (!pickEditRecipe()) return `Painting with ${paint.name}, each panel is then made the character by Qwen Image 2.1 Edit (or Flux 2 Klein) — install one of them.`
  return undefined
}

/** What a painted sheet needs from the flow planner: the painting model, the image editor, and tags when the model reads them. */
export function painterNeeds(c: Character, paint: RecipeInfo, model: string | undefined, count: number): FlowNeeds {
  const intent = c.appearance || c.name
  return {
    image: { intent, recipeId: paint.id, ...(model ? { model } : {}), count },
    edit: { intent, count },
    ...(paintsWithTags(paint, model) && c.appearance.trim() && !storyTags(c) ? { text: { purpose: 'extract' as const, optional: true, calls: 1, context: 2048 } } : {})
  }
}

const storyTags = (c: Character): string[] | undefined => (c.fromStory && c.appearanceTags?.length ? c.appearanceTags : undefined)

/** The character's look as Danbooru tags for a tag-trained model (a story character's own, else written by the text model). */
export async function sheetLookTags(c: Character, paint: RecipeInfo, model: string | undefined, run: FlowRun): Promise<string[] | undefined> {
  if (!paintsWithTags(paint, model) || !c.appearance.trim()) return undefined
  return storyTags(c) ?? (await run.step('text', () => tagsFor(c.appearance, run.llm ?? defaultLlm())))
}

/**
 * Queue the whole sheet (or a subset of slots). Returns the number of jobs (0 = cancelled at its plan).
 * `opts` picks another edit model and its model file / LoRA stack (Character Studio).
 *
 * The model chosen for sheets (Settings → Images, with its settings) may be any image model. An edit model paints each
 * panel straight from the reference; any other model paints the panel in its own look (its checkpoint, LoRAs, hires
 * fix…) and the image editor (Qwen Image Edit unless Settings → Images says otherwise) then makes the person exactly
 * the character. On Automatic the image editor paints them. An automation (`lib/flows.ts`): every render goes to the
 * ComfyUI with room, making room first.
 */
export async function generateSheet(c: Character, only?: SheetSlot[], opts?: { recipe?: RecipeInfo; params?: Record<string, unknown> }): Promise<number> {
  const choice = opts?.recipe ? undefined : imageChoice('sheets')
  const mine = choice ? chosenRecipe('sheets') : undefined
  const paint = sheetPainter(mine)
  const explicit = opts?.recipe ?? (mine && takesImages(mine) ? mine : undefined)
  const problem = paint ? painterProblem(paint) : !explicit && !pickEditRecipe() ? NEEDS_EDITOR : undefined
  if (problem) throw new Error(problem)
  const slots = slotsFor(c.sheetDetail).filter((s) => !only || only.includes(s.slot))
  const chosenModel = opts?.params?.model ?? (mine ? choice?.params?.model : undefined)
  const model = typeof chosenModel === 'string' ? chosenModel : undefined
  const needs: FlowNeeds = paint ? painterNeeds(c, paint, model, slots.length) : { edit: { intent: c.appearance || c.name, count: slots.length, ...(explicit ? { recipeId: explicit.id, model } : {}) } }
  let run: FlowRun
  try {
    // One panel again (a redo): no plan note unless it has to make room.
    run = await startFlow({ kind: 'character-sheet', label: `${c.name} · sheet`, prompt: c.appearance, needs }, { background: slots.length <= 1 })
  } catch (err) {
    if (isFlowCanceled(err)) return 0
    throw err
  }
  try {
    const planned = run.edit ? useGen.getState().recipes.find((r) => r.id === run.edit!.recipeId && r.available && takesImages(r)) : undefined
    const recipe = explicit ?? planned ?? pickEditRecipe()
    if (!recipe) throw new Error(NEEDS_EDITOR)
    const tags = paint ? await sheetLookTags(c, paint, model, run) : undefined
    await run.between('images')
    const { submit } = useGen.getState()
    for (const s of slots) {
      let req: GenRequest
      if (paint) {
        // Painted with the sheets' model and every setting chosen for it; the image editor's settings ride on the match.
        req = await withChoice(paintedSheetRequest(c, s, paint, recipe, { model, tags }), choice!)
      } else {
        // The image editor's settings, then the sheets' own; Character Studio's node settings win over both.
        const base = sheetSlotRequest(c, s, recipe, opts?.params)
        req = withEditSettings(base)
        if (choice) req = await withChoice(req, choice)
        for (const k of Object.keys(opts?.params ?? {})) if (k in base.params) req.params[k] = base.params[k]
      }
      await submit(run.pin(req))
    }
    return slots.length
  } finally {
    run.done()
  }
}

/** Latest job per sheet slot for a character. */
export function useSlotJobs(characterId: ID | undefined): Partial<Record<SheetSlot, GenJob>> {
  const jobs = useGen((s) => s.jobs)
  return useMemo(() => {
    const out: Partial<Record<SheetSlot, GenJob>> = {}
    if (!characterId) return out
    for (const j of Object.values(jobs)) {
      if (j.origin?.type !== 'character' || j.origin.id !== characterId || !j.origin.sub) continue
      const slot = j.origin.sub as SheetSlot
      if (!out[slot] || out[slot]!.createdAt < j.createdAt) out[slot] = j
    }
    return out
  }, [jobs, characterId])
}
