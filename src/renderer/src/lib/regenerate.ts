// Regenerate anything Stitch made (the lightbox's Regenerate, app tool `regenerate`): the same request again with new
// seeds, so it lands where the first one went — a story still on its turn, a sheet panel in its slot, a cover as the
// cover, a Generate render in its feed. Made by a chain (a painting + the repaint that put the characters in), the
// chain runs again from its first step; a story page put together panel by panel is planned and drawn again for its
// turn. Without its job any more (pruned after two weeks), the picture's own recipe and settings are sent again.
import type { Asset, GenFollowUp, GenJob, GenRequest } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { useGen } from '@/stores/gen'

/** What a render's results carry (read back after it ran), not what it was asked to do. */
const RESULT_KEYS = new Set(['lettering', 'inspection', 'storyPagePanels', 'comfyPromptId', 'burnedFrom', 'gpuVramGb', 'gpuShared', 'splitGpus'])

const jobOf = (a: Asset): GenJob | undefined => Object.values(useGen.getState().jobs).find((j) => j.outputs?.includes(a.id))

/** A story page Stitch put together from its panels: drawn again through its turn. */
const composedPage = (a: Asset): boolean => a.origin?.type === 'adventure' && !!a.origin.sub && typeof a.params?.storyPageId === 'string'

/** Can this be made again? (Generated, with a recipe, its job or its turn to go by.) */
export function canRegenerate(a: Asset | undefined): boolean {
  if (!a || a.source !== 'generated') return false
  return composedPage(a) || !!a.recipeId || !!jobOf(a)
}

/** Every seed of the request (and its follow-ups') picked anew. */
function reseed(req: GenRequest): GenRequest {
  const recipe = useGen.getState().recipes.find((r) => r.id === req.recipeId)
  const seeds = new Set(recipe?.params.filter((p) => p.type === 'seed').map((p) => p.key) ?? ['seed'])
  seeds.add('seed')
  const params = Object.fromEntries(Object.entries(req.params).filter(([k]) => !RESULT_KEYS.has(k)).map(([k, v]) => [k, seeds.has(k) ? -1 : v]))
  const then: GenFollowUp | undefined = req.then ? { ...req.then, request: reseed(req.then.request) } : undefined
  return { ...req, params, ...(then ? { then } : {}) }
}

const onTurn = (a: Asset): boolean => a.origin?.type === 'adventure' && !!a.origin.sub && !['cover', 'cover-option', 'cover-draft'].includes(a.origin.sub)

/** The request (and its follow-ups) marked as taking the old picture's place where it lands. */
function replacing(req: GenRequest, old: string): GenRequest {
  return { ...req, params: { ...req.params, storyReplaces: old }, ...(req.then ? { then: { ...req.then, request: replacing(req.then.request, old) } } : {}) }
}

/** Make it again; resolves with the queued jobs (the story turn's, for a composed page). */
export async function regenerate(a: Asset): Promise<GenJob[]> {
  if (composedPage(a)) {
    await loadCollection('adventures')
    const adv = db.get('adventures', a.origin!.id)
    const turn = adv?.actions.find((x) => x.id === a.origin!.sub)
    if (!adv || !turn) throw new Error('The story turn this page was drawn for is gone.')
    const { seeAction } = await import('@/features/stories/engine/media')
    return seeAction(adv, turn, undefined, { replaces: a.id })
  }
  const gen = useGen.getState()
  const job = jobOf(a)
  let req: GenRequest
  if (job) {
    // the chain from its first step (the painting before its repaint)
    let first = job
    for (let i = 0; i < 6 && first.prev && gen.jobs[first.prev]; i++) first = gen.jobs[first.prev]
    req = { recipeId: first.recipeId, params: first.params, label: first.label, origin: first.origin, projectId: first.projectId, characterIds: first.characterIds, ...(first.then ? { then: first.then } : {}) }
  } else {
    if (!a.recipeId) throw new Error('Stitch doesn’t know how this was made any more.')
    req = { recipeId: a.recipeId, params: { ...(a.params ?? {}) }, label: a.name, origin: a.origin, projectId: a.projectId, characterIds: a.characterIds }
  }
  if (!gen.recipes.some((r) => r.id === req.recipeId)) throw new Error('The model it was made with isn’t installed any more.')
  const again = reseed(req)
  // a story's picture: the new one takes its place on the turn and this one goes to the Trash
  return gen.submit(onTurn(a) ? replacing(again, a.id) : again)
}
