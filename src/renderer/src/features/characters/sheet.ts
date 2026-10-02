import { useMemo } from 'react'
import { nanoid } from 'nanoid'
import type { Character, GenJob, ID, RecipeInfo, SheetSlot } from '@shared/types'
import { pickEditRecipe, sheetSlotRequest, slotsFor, takesImages, withChoice, withEditSettings } from '@/lib/characters'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import { isFlowCanceled, startFlow, type FlowRun } from '@/lib/flows'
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

/**
 * Queue the whole sheet (or a subset of slots). Returns the number of jobs (0 = cancelled at its plan).
 * `opts` picks another edit model and its model file / LoRA stack (Character Studio).
 *
 * An automation (`lib/flows.ts`): the edit model — `opts.recipe`, else the one chosen for sheets (Settings → Images,
 * with its settings), else the image editor (Qwen Image Edit) — renders on the ComfyUI with room, making room first.
 */
export async function generateSheet(c: Character, only?: SheetSlot[], opts?: { recipe?: RecipeInfo; params?: Record<string, unknown> }): Promise<number> {
  const choice = opts?.recipe ? undefined : imageChoice('sheets')
  const mine = choice ? chosenRecipe('sheets') : undefined
  const explicit = opts?.recipe ?? (mine && takesImages(mine) ? mine : undefined)
  if (!explicit && !pickEditRecipe()) throw new Error('Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.')
  const slots = slotsFor(c.sheetDetail).filter((s) => !only || only.includes(s.slot))
  const chosenModel = opts?.params?.model ?? (explicit === mine ? choice?.params?.model : undefined)
  const model = typeof chosenModel === 'string' ? chosenModel : undefined
  let run: FlowRun
  try {
    // One panel again (a redo): no plan note unless it has to make room.
    run = await startFlow({ kind: 'character-sheet', label: `${c.name} · sheet`, prompt: c.appearance, needs: { edit: { intent: c.appearance || c.name, count: slots.length, ...(explicit ? { recipeId: explicit.id, model } : {}) } } }, { background: slots.length <= 1 })
  } catch (err) {
    if (isFlowCanceled(err)) return 0
    throw err
  }
  try {
    const planned = run.edit ? useGen.getState().recipes.find((r) => r.id === run.edit!.recipeId && r.available && takesImages(r)) : undefined
    const recipe = explicit ?? planned ?? pickEditRecipe()
    if (!recipe) throw new Error('Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.')
    await run.between('images')
    const { submit } = useGen.getState()
    for (const s of slots) {
      // The image editor's settings, then the sheets' own; Character Studio's node settings win over both.
      const base = sheetSlotRequest(c, s, recipe, opts?.params)
      let req = withEditSettings(base)
      if (choice) req = await withChoice(req, choice)
      for (const k of Object.keys(opts?.params ?? {})) if (k in base.params) req.params[k] = base.params[k]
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
