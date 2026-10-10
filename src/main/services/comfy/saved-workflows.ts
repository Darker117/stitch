// Saved ComfyUI workflows (collection `comfyWorkflows`, built on Stitch's ComfyUI page) as recipes: `workflow:<id>`,
// listed with the mode their graph has (text to image, edits, clips from a start frame…) so every picker of that kind
// offers them, available when the files they load are there and the ComfyUI has their nodes. No ComfyUI imports here:
// the job queue imports this module (`canvas.ts` hands over the node classes it has seen).
import { workflowIdOf, workflowParams, type ComfyWorkflowDoc } from '@shared/comfy-workflows'
import type { RecipeInfo } from '@shared/types'
import { db } from '../../store'
import type { Models } from './recipes'

/** Node classes of the ComfyUI last read (`canvas.ts`), to tell when a workflow needs nodes that aren't installed. */
let knownClasses: Set<string> | undefined
export function setKnownClasses(classes: Set<string> | undefined): void {
  knownClasses = classes
}

/** The workflow behind a `workflow:…` recipe id. */
export function savedWorkflow(recipeId: string): ComfyWorkflowDoc | undefined {
  const id = workflowIdOf(recipeId)
  return (id && db('comfyWorkflows').get(id)) || undefined
}

const base = (n: string): string => (n.split(/[\\/]/).pop() ?? n).toLowerCase()

/** What a saved workflow lacks to run here: model files (in the folders Stitch lists) and node classes. */
export function workflowMissing(doc: ComfyWorkflowDoc, models: Models): string[] {
  const missing: string[] = []
  for (const r of doc.requires ?? []) {
    const list = models[r.folder]
    if (!list) continue // a folder Stitch doesn't list (controlnet, clip_vision…): ComfyUI will say
    if (!list.some((f) => f === r.name || base(f) === base(r.name))) missing.push(r.name)
  }
  if (knownClasses?.size) for (const c of doc.classes ?? []) if (!knownClasses.has(c)) missing.push(`node ${c}`)
  return missing
}

export function savedWorkflowRecipes(models: Models): RecipeInfo[] {
  return db('comfyWorkflows')
    .list()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((doc) => {
      const missing = workflowMissing(doc, models)
      return {
        id: `workflow:${doc.id}`,
        name: doc.name,
        kind: doc.kind,
        mode: doc.mode,
        family: 'ComfyUI workflow',
        description: doc.description || `Your ComfyUI workflow · ${Object.keys(doc.graph).length} nodes`,
        params: workflowParams(doc),
        requires: doc.requires ?? [],
        estSeconds: doc.estSeconds,
        builtin: false,
        available: missing.length === 0,
        missing,
        refSyntax: doc.refSyntax ?? 'none',
        ...(doc.promptFormat ? { promptFormat: doc.promptFormat } : {})
      }
    })
}
