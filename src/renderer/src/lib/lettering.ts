// Lettering that came out of a model (`@shared/text-layout`): the text reader (main `services/ocr`) checks a finished
// picture against its text boxes — or, for a prompt that only quotes words, anywhere in the picture — and what came
// out misspelled or missing is lettered again by the image editor: Qwen Image Edit's boxed edit (only those boxes
// change), else the editor told in words where and what. Used by generate_image, the picture editor, story pages.
import type { GenRequest, ID, RecipeInfo } from '@shared/types'
import { normalizeBoxes, proseLayout, type LayoutBox } from '@shared/layout'
import { fixInstruction, quotedText, textSkill, textSummary, textToFix, type TextCheck } from '@shared/text-layout'
import { invoke } from './api'
import { pickEditRecipe, withEditSettings } from './characters'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'

export interface LetteringCheck {
  assetId: ID
  checks: TextCheck[]
  summary: string
  /** The boxes to letter again. */
  fix: LayoutBox[]
}

/** The text boxes a render was made with (its params), else its prompt's quoted words as whole-picture checks. */
export function letteringBoxes(params: Record<string, unknown> | undefined, prompt?: string): LayoutBox[] {
  const boxes = normalizeBoxes(params?.boxes).filter((b) => b.kind === 'text' && b.text?.trim())
  if (boxes.length) return boxes
  const words = String(params?.userPrompt ?? prompt ?? params?.prompt ?? '')
  return quotedText(words).map((q, i) => ({ id: `q${i + 1}`, kind: 'text' as const, x: 0, y: 0, w: 1, h: 1, desc: '', text: q.text }))
}

/** Is it worth checking: a lettering model and words it was asked for. */
export function wantsLetteringCheck(recipeId: string | undefined, boxes: LayoutBox[]): boolean {
  return textSkill(recipeId) !== 'none' && boxes.some((b) => b.kind === 'text' && b.text?.trim())
}

/** Read the picture and check every text box (the reader's models download once, ~21 MB, the first time). */
export async function checkLettering(assetId: ID, boxes: LayoutBox[]): Promise<LetteringCheck> {
  const r = await invoke('ocr:check', { assetId }, boxes)
  // Whole-picture checks (quoted words without a box) can't be "moved".
  const checks = r.checks.map((c) => (c.status === 'moved' && boxes.find((b) => b.id === c.id && b.w >= 0.99 && b.h >= 0.99) ? { ...c, status: 'ok' as const } : c))
  return { assetId, checks, summary: textSummary(checks), fix: textToFix(boxes, checks).filter((b) => b.w < 0.99 || b.h < 0.99) }
}

/**
 * The image editor lettering `boxes` of a picture again with their exact words: a boxed edit where the editor reads
 * boxes (Qwen Image Edit), else the instruction in words. Undefined when no editor is installed.
 */
export function fixLetteringRequest(assetId: ID, boxes: LayoutBox[], opts: { origin?: GenRequest['origin']; label?: string } = {}): GenRequest | undefined {
  const recipes = useGen.getState().recipes
  const editor = pickEditRecipe(recipes)
  if (!editor || !boxes.length) return undefined
  const boxed = editor.params.some((p) => p.type === 'layout' && p.layout === 'edit')
  const a = db.get('assets', assetId)
  const prompt = boxed ? fixInstruction(boxes) : proseLayout('Rewrite the lettering in this picture so it reads exactly as given, spelled letter for letter, in the same style, colour and size. Change nothing else.', boxes)
  return withEditSettings({
    recipeId: editor.id,
    // the picture's own size (Qwen Image Edit: "Match first reference")
    params: { prompt, images: [assetId], ...(boxed ? { boxes } : {}), sizeFrom: 'reference' },
    origin: opts.origin,
    label: opts.label ?? 'Fix the lettering',
    characterIds: a?.characterIds
  })
}

/** Check, then fix what came out wrong (once): the fix's jobs, if any. */
export async function checkAndFix(assetId: ID, boxes: LayoutBox[], opts: { origin?: GenRequest['origin']; label?: string; fix?: boolean } = {}): Promise<LetteringCheck & { fixJobs: ID[] }> {
  const c = await checkLettering(assetId, boxes)
  if (opts.fix === false || !c.fix.length) return { ...c, fixJobs: [] }
  const req = fixLetteringRequest(assetId, c.fix, opts)
  if (!req) return { ...c, fixJobs: [] }
  const jobs = await useGen.getState().submit(req)
  return { ...c, fixJobs: jobs.map((j) => j.id) }
}

/** Recipes that can letter a picture again from boxes (an editor that reads them), for pickers. */
export const boxEditors = (recipes: RecipeInfo[]): RecipeInfo[] => recipes.filter((r) => r.kind === 'image' && r.available && r.params.some((p) => p.type === 'layout' && p.layout === 'edit'))
