// Every panel of a story page made panel by panel is looked at before the page is put together (`imageGen.panelChecks`,
// on while a model that can see is set up): the picture checker (`@shared/inspect`, `lib/inspect.ts`) compares it
// with the references of everyone in it and its planned camera — melted or extra limbs, wrong fingers, a face that
// morphed off-model, the wrong number of people, the wrong framing. A local defect is repaired by the image editor, a
// wrong panel is drawn again with what went wrong (up to three takes); the best take is marked `storyPanelOk` and the
// others `storyPanelReject`, and main composes the page once every panel is approved (`comfy/page-jobs.ts` — it
// composes anyway if this window never gets to it). Without a checker nothing waits.
import type { Asset, Character, GenJob, GenRequest, ID } from '@shared/types'
import { bestTake, judge, redoNotes, repairInstruction, type InspectSpec, type InspectVerdict } from '@shared/inspect'
import { characterRefsFor, pickEditRecipe, withEditSettings } from '@/lib/characters'
import type { FlowRun } from '@/lib/flows'
import { inspectLlm, inspectPicture, type InspectRef } from '@/lib/inspect'
import { db } from '@/stores/db'
import { chainResult, useGen } from '@/stores/gen'

/** One panel to check: its own request (to draw it again), what it must show, its people's references. */
export interface PanelCheck {
  index: number
  req: GenRequest
  spec: InspectSpec
  /** Reference pictures of the people in it (asset ids), labelled. */
  refs: { id: ID; what: string; person: string }[]
}

/** Takes a panel gets at most (the first included). */
const TAKES = 3

/** Is anyone set up to check? (a model that can see) */
export const canCheckPanels = (): boolean => !!inspectLlm()

/** A panel's spec and references from its plan pieces. */
export function panelCheck(index: number, req: GenRequest, o: { brief: string; camera: string; people: { c?: Character; name: string; look?: string; where: string; angle?: string }[]; style?: string; overShoulder?: boolean }): PanelCheck {
  const refs: PanelCheck['refs'] = []
  for (const p of o.people) {
    if (!p.c) continue
    const id = characterRefsFor(p.c, p.angle as never, 1)[0]
    if (id) refs.push({ id, what: `${p.name} — their reference`, person: p.name })
  }
  const spec: InspectSpec = {
    kind: 'picture',
    brief: o.brief,
    camera: o.camera,
    people: o.people.map((p) => ({ name: p.name, look: p.c?.appearance ?? p.look, where: p.where })),
    // an over-the-shoulder panel has a shoulder that isn't one of them
    ...(o.people.length && o.people.length <= 3 && !o.overShoulder ? { count: { n: o.people.length, scope: 'foreground' as const } } : {}),
    text: { none: true },
    ...(o.style ? { style: o.style } : {})
  }
  // the chain's last step makes the panel's picture: every step carries the mark (main waits for its approval)
  const marked = (r: GenRequest): GenRequest => ({ ...r, params: { ...r.params, storyPanelQa: true }, ...(r.then ? { then: { ...r.then, request: marked(r.then.request) } } : {}) })
  return { index, req: marked(req), spec, refs }
}

const assetOf = (id: ID | undefined): Asset | undefined => (id ? db.get('assets', id) : undefined)

async function mark(id: ID, key: 'storyPanelOk' | 'storyPanelReject'): Promise<void> {
  const a = assetOf(id)
  if (a) await db.patch('assets', id, { params: { ...a.params, [key]: true } })
}

/** The panel drawn again: its own request with a new seed and what the last take got wrong. */
function redo(req: GenRequest, v: InspectVerdict): GenRequest {
  const notes = redoNotes(v)
  const prompt = typeof req.params.prompt === 'string' && notes ? `${req.params.prompt.trim()} ${notes}` : req.params.prompt
  const fresh = (r: GenRequest): GenRequest => ({ ...r, params: { ...r.params, seed: -1 }, ...(r.then ? { then: { ...r.then, request: fresh(r.then.request) } } : {}) })
  return fresh({ ...req, params: { ...req.params, prompt } })
}

/** A targeted repair of the take by the image editor, the people's references after it. */
function repair(take: Asset, check: PanelCheck, v: InspectVerdict): GenRequest | undefined {
  const editor = pickEditRecipe(useGen.getState().recipes, { multiRef: true })
  if (!editor) return undefined
  const max = editor.params.find((p) => p.key === 'images')?.maxItems ?? 4
  const refs = check.refs.slice(0, Math.max(0, max - 1))
  const who = refs.map((r, i) => `@image${i + 2} is ${r.person}`).join(', ')
  const compose = check.req.params.storyPageCompose
  return withEditSettings({
    recipeId: editor.id,
    params: {
      prompt: [repairInstruction(v, check.spec, '@image1'), who ? `${who} — keep each exactly like their picture.` : ''].filter(Boolean).join(' '),
      images: [take.id, ...refs.map((r) => r.id)],
      ...(editor.params.some((p) => p.key === 'sizeFrom') ? { sizeFrom: 'image' } : {}),
      storyPageCompose: compose,
      storyPanelQa: true,
      storyStage: 'repair'
    },
    origin: check.req.origin,
    projectId: check.req.projectId,
    label: 'Repairing a panel'
  })
}

/** Draw a request and wait for its picture (the chain's last). */
async function render(req: GenRequest, run: FlowRun): Promise<Asset | undefined> {
  return run.step('images', async () => {
    const [job] = await useGen.getState().submit(run.pin(req))
    if (!job) return undefined
    const done = await chainResult(job.id)
    return assetOf(done.outputs[0])
  })
}

/**
 * Check the panels of a page made panel by panel (`jobs` = each panel's first job, in order). Runs in the background
 * once the panels are in; every panel ends with one take approved.
 */
export async function checkPanels(checks: PanelCheck[], jobs: GenJob[], run: FlowRun): Promise<void> {
  const llm = inspectLlm()
  await Promise.all(
    checks.map(async (check, k) => {
      const first = jobs[k] ? await chainResult(jobs[k].id) : undefined
      const start = assetOf(first?.outputs[0])
      if (!start) return
      let take: Asset = start
      const takes: { asset: Asset; verdict?: InspectVerdict }[] = []
      let repairs = 0
      for (let attempt = 0; attempt < TAKES; attempt++) {
        let verdict: InspectVerdict | undefined
        try {
          const refs: InspectRef[] = check.refs.flatMap((r) => {
            const a = assetOf(r.id)
            return a ? [{ path: a.path, what: r.what, of: { person: r.person } }] : []
          })
          const path = take.path
          verdict = await run.step('text', () => inspectPicture({ path, spec: check.spec, refs, llm }))
        } catch (err) {
          // no checker after all, or its reply couldn't be read: the take stands
          console.warn('[stories] couldn’t check a panel:', err instanceof Error ? err.message : err)
          takes.push({ asset: take })
          break
        }
        takes.push({ asset: take, verdict })
        const action = judge(verdict, { kind: 'picture', repairs })
        if (action === 'accept' || attempt === TAKES - 1) break
        const next: GenRequest | undefined = action === 'repair' ? repair(take, check, verdict) : undefined
        if (next) repairs++
        const made: Asset | undefined = await render(next ?? redo(check.req, verdict), run).catch(() => undefined)
        if (!made) break
        take = made
      }
      const best = bestTake(takes.filter((t) => t.verdict)) ?? takes[takes.length - 1]
      await mark(best.asset.id, 'storyPanelOk')
      for (const t of takes) if (t.asset.id !== best.asset.id) await mark(t.asset.id, 'storyPanelReject')
    })
  )
}
