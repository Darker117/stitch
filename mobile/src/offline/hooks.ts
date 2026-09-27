// What the PC's job queue does when a render lands (`jobs.ts runHooks`), for renders made on the phone:
// attach the result to whatever asked for it — a character's sheet slot, a story cover, an adventure turn —
// even if that screen is closed. Goes through the normal db channels, so it writes to the PC when connected
// and to the offline copy when not.
import type { Adventure, Asset, Character, GenJob, Scenario, StoryAction } from '@shared/types'
import { route } from '@mobile/bridge/router'

async function get<T>(col: string, id: string): Promise<T | null> {
  return (await route('db:get', [col, id])) as T | null
}

async function put(col: string, doc: unknown): Promise<void> {
  await route('db:put', [col, doc])
}

export async function attachResults(job: Pick<GenJob, 'origin'>, assets: Asset[]): Promise<void> {
  const o = job.origin
  if (!o || !assets.length) return
  try {
    if (o.type === 'character' && o.sub) {
      const c = await get<Character>('characters', o.id)
      if (c) await put('characters', { ...c, sheet: { ...c.sheet, [o.sub]: assets[0].id }, updatedAt: Date.now() })
      return
    }
    if ((o.type === 'scenario' || o.type === 'adventure') && o.sub === 'cover') {
      const cover = assets.find((x) => x.kind === 'image') ?? assets[0]
      const doc = await get<Scenario | Adventure>(o.type === 'scenario' ? 'scenarios' : 'adventures', o.id)
      if (doc) await put(o.type === 'scenario' ? 'scenarios' : 'adventures', { ...doc, coverAssetId: cover.id, updatedAt: Date.now() })
      return
    }
    if (o.type === 'adventure' && o.sub) {
      const adv = await get<Adventure>('adventures', o.id)
      if (!adv) return
      const actions: StoryAction[] = adv.actions.map((a) =>
        a.id === o.sub
          ? {
              ...a,
              media: [
                ...(a.media ?? []),
                ...assets.filter((x) => !(a.media ?? []).some((m) => m.assetId === x.id)).map((x) => ({ assetId: x.id, kind: x.kind, role: (x.kind === 'video' ? 'animate' : x.kind === 'audio' ? 'narrate' : 'see') as 'animate' | 'see' | 'narrate' }))
              ]
            }
          : a
      )
      await put('adventures', { ...adv, actions, updatedAt: Date.now() })
    }
  } catch (err) {
    console.warn('[offline] could not attach a phone render to', o, err)
  }
}
