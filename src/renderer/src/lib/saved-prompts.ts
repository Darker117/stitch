// Prompts saved to use again (collection `savedPrompts`): Generate's Saved menu (`features/generate/SavedPrompts.tsx`)
// and the `saved_prompts` app tool share these.
import { nanoid } from 'nanoid'
import type { GenKind, SavedPrompt } from '@shared/types'
import { db } from '@/stores/db'
import { useGenerateForm } from '@/features/generate/form'

/** Save a prompt (the same words for the same kind update the one saved before instead of adding another). */
export async function savePrompt(p: { kind: GenKind; prompt: string; negative?: string; name?: string; recipeId?: string }): Promise<SavedPrompt> {
  const now = Date.now()
  const same = db.all('savedPrompts').find((x) => x.kind === p.kind && x.prompt.trim() === p.prompt.trim())
  const doc: SavedPrompt = { ...(same ?? { id: nanoid(10), createdAt: now }), kind: p.kind, prompt: p.prompt.trim(), negative: p.negative?.trim() || undefined, name: p.name?.trim() || same?.name || undefined, recipeId: p.recipeId ?? same?.recipeId, updatedAt: now }
  await db.put('savedPrompts', doc)
  return doc
}

/**
 * Use a saved prompt: a picture's or clip's goes on a new node of the Infinite Canvas; a sound's into Generate's Audio
 * form (its prompt, and its negative on the model chosen there). Marks it used.
 */
export function fillGenerateWith(p: SavedPrompt): void {
  if (p.kind === 'image' || p.kind === 'video') {
    void import('@/features/canvas/entry').then((m) => m.promptOnCanvas(p))
    return
  }
  useGenerateForm.getState().set((f) => {
    const recipe = f.recipe[p.kind] ?? p.recipeId
    return {
      prompt: { ...f.prompt, [p.kind]: p.prompt },
      ...(recipe && p.negative !== undefined ? { params: { ...f.params, [recipe]: { ...(f.params[recipe] ?? {}), negative: p.negative } } } : {})
    }
  })
  void db.patch('savedPrompts', p.id, { usedAt: Date.now() })
}
