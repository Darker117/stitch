// Other parts of Stitch opening work on the Infinite Canvas (it took Generate's pictures and video): Extend a clip, a
// character's picture to work from, a saved ComfyUI workflow as a node's model, a style or a saved prompt on a new
// picture node. Each lands on the canvas that's open, else on a new one, and opens it with the new node selected.
import type { CanvasNodeType } from '@shared/canvas'
import type { ImageStylePreset } from '@shared/image-styles'
import type { Asset, Character, GenKind, ID, SavedPrompt } from '@shared/types'
import { navigateApp } from '@/lib/agent/app-nav'
import { refRecipeId } from '@/lib/characters'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { addNode, connect, createCanvas, docNow, openCanvas, saveNow, selectOnly, spotBeside, useCanvas } from './store'
import { boundsOf } from '@shared/canvas'
import { VIDEO_EDIT_RECIPE } from '@shared/video-edit'

/** The canvas to add to: the open one, else a new one. Returns where new nodes go (below what's there). */
async function ready(title: string): Promise<{ x: number; y: number }> {
  let id = useCanvas.getState().id
  if (!id) {
    id = await createCanvas(title)
    await openCanvas(id)
  }
  const doc = docNow()
  const b = boundsOf(doc.nodes.filter((n) => !n.parentId), doc.nodes)
  return b ? { x: b.x, y: b.y + b.height + 120 } : { x: 100, y: 100 }
}

async function show(select: ID): Promise<void> {
  selectOnly([select])
  await saveNow()
  navigateApp(`/canvas/${useCanvas.getState().id}`)
}

const typeOf = (a: Asset): CanvasNodeType => (a.kind === 'video' ? 'video' : a.kind === 'audio' ? 'audio' : 'image')

/** A library item as a node (the source a new node works from). */
function mediaNode(a: Asset, at: { x: number; y: number }): ID {
  return addNode(typeOf(a), at, { assetId: a.id, takes: [a.id], source: 'library', label: a.name.slice(0, 60), naturalWidth: a.width, naturalHeight: a.height, duration: a.duration }, { select: false })
}

/** Extend a clip: the clip, and a connected Video node in Video Extend on a reference model (FastH3 Omni first). */
export async function extendOnCanvas(clip: Asset): Promise<void> {
  const recipes = useGen.getState().recipes
  const r = recipes.find((x) => x.id === refRecipeId() && x.available) ?? recipes.find((x) => x.id === 'h3-fast' && x.available)
  if (!r) throw new Error('Extending a clip needs FastH3, FastH3 Omni or H3 Reference — install one from the Models page.')
  const at = await ready(`${clip.name} — extended`)
  const src = mediaNode(clip, at)
  const next = addNode('video', spotBeside(src, 'video'), { label: `${clip.name} - Extended`.slice(0, 80), gen: { prompt: '', params: {}, recipeId: r.id, mode: 'extend' } })
  connect(src, next)
  await show(next)
}

/**
 * Edit a clip with words: the clip, and a connected Video node in Video Edit (Ditto) with the instruction when one is
 * given. The node opens selected, its panel ready for the words; Ditto not installed yet = its panel offers the install.
 */
export async function editOnCanvas(clip: Asset, instruction = ''): Promise<ID> {
  const at = await ready(`${clip.name} — edited`)
  const src = mediaNode(clip, at)
  const next = addNode('video', spotBeside(src, 'video'), { label: `${clip.name} - Edited`.slice(0, 80), gen: { prompt: instruction, params: {}, recipeId: VIDEO_EDIT_RECIPE, mode: 'edit' } })
  connect(src, next)
  await show(next)
  return next
}

/** Make pictures or a clip of a character: their portrait (and front view) wired into a new node. */
export async function characterOnCanvas(c: Character, kind: 'image' | 'video'): Promise<void> {
  const at = await ready(c.name)
  const pics = [c.referenceAssetId, c.sheet?.front].filter((x, i, l): x is ID => !!x && l.indexOf(x) === i)
  const refs = pics.map((id) => db.get('assets', id)).filter((a): a is Asset => !!a).map((a, k) => mediaNode(a, { x: at.x, y: at.y + k * 460 }))
  const out = addNode(kind, { x: at.x + (refs.length ? 440 : 0), y: at.y }, { label: `${c.name}${kind === 'video' ? ' - Clip' : ''}`.slice(0, 80), gen: { prompt: refs.length ? `@image1 is ${c.name}. ` : `${c.name}. `, params: {}, ...(kind === 'image' ? { count: 1 } : { mode: 'reference' }) } })
  for (const r of refs) connect(r, out)
  await show(out)
}

/** A model (a saved ComfyUI workflow, any recipe) on a new node of its kind. */
export async function recipeOnCanvas(recipeId: string, kind: GenKind): Promise<void> {
  const type: CanvasNodeType = kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : 'image'
  const at = await ready('Untitled Canvas')
  const id = addNode(type, at, { gen: { prompt: '', params: {}, recipeId, ...(type === 'image' ? { count: 1 } : {}) } })
  await show(id)
}

/** A saved prompt on a new picture / clip node (its negative on the model it was saved for). */
export async function promptOnCanvas(p: SavedPrompt): Promise<void> {
  const type: CanvasNodeType = p.kind === 'video' ? 'video' : p.kind === 'audio' ? 'audio' : 'image'
  const at = await ready(p.name || 'Untitled Canvas')
  const id = addNode(type, at, { gen: { prompt: p.prompt, params: p.negative ? { negative: p.negative } : {}, ...(p.recipeId ? { recipeId: p.recipeId } : {}), ...(type === 'image' ? { count: 1 } : {}) } })
  void db.patch('savedPrompts', p.id, { usedAt: Date.now() })
  await show(id)
}

/**
 * A style on the canvas: the selected picture nodes take its model, settings and words; with none selected, a new
 * picture node does. The style's resolved files come from `lib/image-styles` (only installed ones).
 */
export async function styleOnCanvas(style: ImageStylePreset, resolved: { recipeId: string; params: Record<string, unknown>; trigger?: string }): Promise<number> {
  const open = !!useCanvas.getState().id
  const selected = open ? useCanvas.getState().nodes.filter((n) => n.selected && n.type === 'image').map((n) => n.id) : []
  const apply = (id: ID): void => {
    useCanvas.setState((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== id) return n
        const g = n.data.gen ?? { prompt: '', params: {} }
        const words = (resolved.trigger ?? '').split(',').map((w) => w.trim()).filter((w) => w && !g.prompt.toLowerCase().includes(w.toLowerCase()))
        return { ...n, data: { ...n.data, gen: { ...g, recipeId: resolved.recipeId, params: { ...g.params, ...resolved.params }, prompt: [g.prompt.trim(), words.join(', ')].filter(Boolean).join(g.prompt.trim() ? ', ' : '') } } }
      })
    }))
  }
  if (selected.length) {
    selected.forEach(apply)
    await saveNow()
    return selected.length
  }
  const at = await ready(style.name)
  const id = addNode('image', at, { label: style.name.slice(0, 60), gen: { prompt: '', params: {}, count: 1 } })
  apply(id)
  await show(id)
  return 1
}
