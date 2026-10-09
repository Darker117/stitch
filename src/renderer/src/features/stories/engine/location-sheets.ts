// Location sheets: a location story card becomes views of the place with nobody in them — a wide establishing view
// painted from the card in the story's style (Settings → Images → Location sheets when chosen, else the story's stills
// model), then the image editor (Qwen Image Edit) turns that picture into the reverse angle, a side view, the view
// from above, a closer look and the place at night. They live on the card (`StoryCard.sheet`); stills of the place
// use the view that fits the shot as the edit model's place reference and H3 Reference clips get it as a picture of
// the place (`director.ts placeRefFor`). Job ids stay on the card until the views are in, so a run carries on when
// the story opens again (`resumeLocationSheets`).
import { create } from 'zustand'
import { refTag, translateRefTags, type RefSyntax } from '@shared/ref-tags'
import type { Adventure, GenJob, GenRequest, ID, LocationSheet, LocationView, StoryCard, StoryShot } from '@shared/types'
import { errorText } from '@/lib/api'
import { pickEditRecipe, pickTextImageRecipe, withChoice, withEditSettings } from '@/lib/characters'
import { isFlowCanceled, type FlowRun } from '@/lib/flows'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import { buildPrompt, negativeFor, promptFormat, tagsFor } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { cardKeys } from './context'
import { editStory, getStory, storyStyle, textOf, withStoryRun, type StoryDoc, type StoryRef } from './story-characters'

export const LOCATION_VIEWS: { view: LocationView; label: string; hint: string; edit?: string }[] = [
  { view: 'wide', label: 'Establishing', hint: 'The whole place at eye level' },
  {
    view: 'reverse',
    label: 'Reverse angle',
    hint: 'Turned around',
    edit: 'from the opposite direction, as if the camera turned around 180 degrees: what was behind the viewer is now in view'
  },
  { view: 'side', label: 'Side view', hint: 'From the side', edit: 'from the side, the camera moved about 90 degrees around it, looking across the place' },
  { view: 'high', label: 'From above', hint: 'The layout', edit: 'from high above, looking down over the whole place so its layout is clear' },
  { view: 'close', label: 'Closer look', hint: 'Its details', edit: 'from much closer, inside the place, on its most distinctive features — furniture, doors, decorations, plants or terrain' },
  { view: 'night', label: 'At night', hint: 'Its own lights', edit: 'at night, from the same camera: a dark sky, the place lit only by its own lights — lamps, windows, fires, moonlight' }
]

const NO_PEOPLE = 'people, person, man, woman, child, crowd, figure, character, text, watermark, signature'

/** Location cards: the location type, or a custom type that names places. */
export function isLocationCard(c: Pick<StoryCard, 'type' | 'customType'>): boolean {
  return c.type === 'location' || (c.type === 'custom' && /place|location|building|room|city|town|district|area|region|realm/i.test(c.customType ?? ''))
}

/** What the views are painted from: a changed card can be painted again. */
export const locationSig = (c: Pick<StoryCard, 'name' | 'entry'>): string => `${c.name.trim()}\n${c.entry.trim()}`

const isAdventure = (d: StoryDoc): d is Adventure => 'actions' in d
const originType = (ref: StoryRef): 'adventure' | 'scenario' => (ref.kind === 'adventures' ? 'adventure' : 'scenario')
const aspectOf = (doc: StoryDoc): string => (isAdventure(doc) ? (doc.settings.imageGen?.aspect ?? '16:9') : '16:9')

// ─── Matching a shot's place to a card ───────────────────────────────────────

const key = (s: string): string =>
  s
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/** `b`'s words, whole, inside `a`'s (both `key`-normalized): "the inn" is in "the old inn", not in "dinner hall". */
const hasWords = (a: string, b: string): boolean => !!b && ` ${a} `.includes(` ${b} `)

/** The location card a place is: its name, one of its keys (whole words), or named in the place's description. */
export function locationCardFor(doc: Pick<StoryDoc, 'cards'>, place: { name: string; description?: string }): StoryCard | undefined {
  const name = key(place.name)
  const desc = key(place.description ?? '')
  const cards = doc.cards.filter(isLocationCard)
  return (
    cards.find((c) => key(c.name) === name) ??
    cards.find((c) => name.length >= 4 && cardKeys(c).some((k) => key(k).length > 3 && (hasWords(name, key(k)) || hasWords(key(k), name)))) ??
    cards.find((c) => key(c.name).length > 4 && hasWords(desc, key(c.name)))
  )
}

const live = (id: ID | undefined): ID | undefined => (id && db.get('assets', id) ? id : undefined)

/** The view of a place that fits a shot: night for a night scene, from above for a high angle, closer for a close shot. */
export function sheetViewFor(sheet: LocationSheet | undefined, shot: Partial<Pick<StoryShot, 'camera' | 'time' | 'lighting'>>): ID | undefined {
  const v = sheet?.views
  if (!v) return undefined
  const when = `${shot.time ?? ''} ${shot.lighting ?? ''}`
  const cam = `${shot.camera?.angle ?? ''} ${shot.camera?.view ?? ''}`
  const size = shot.camera?.shot ?? ''
  const order: LocationView[] = []
  if (/night|midnight|moon|after dark|starlit|candlelit/i.test(when)) order.push('night')
  if (/high|above|bird|overhead|aerial/i.test(cam)) order.push('high')
  if (/reverse|behind/i.test(cam)) order.push('reverse')
  if (/side|profile/i.test(cam)) order.push('side')
  if (/close/.test(size)) order.push('close')
  order.push('wide', 'reverse', 'side', 'high', 'close', 'night')
  for (const view of order) {
    const id = live(v[view])
    if (id) return id
  }
  return undefined
}

/** The view of the place a shot is set in, when its location card has a sheet. */
export function locationRefFor(doc: Pick<StoryDoc, 'cards'>, shot: Pick<StoryShot, 'location'> & Partial<Pick<StoryShot, 'camera' | 'time' | 'lighting'>>): ID | undefined {
  return sheetViewFor(locationCardFor(doc, shot.location)?.sheet, shot)
}

// ─── Run state (for the UI) ──────────────────────────────────────────────────

/** Card id → what's being painted in this window ('wide' first, then 'views'). */
export const useLocationRuns = create<{ cards: Record<ID, 'wide' | 'views'> }>(() => ({ cards: {} }))
const phase = (cardId: ID, p: 'wide' | 'views' | undefined): void =>
  useLocationRuns.setState((s) => {
    const cards = { ...s.cards }
    if (p) cards[cardId] = p
    else delete cards[cardId]
    return { cards }
  })

function patchSheet(ref: StoryRef, cardId: ID, fn: (cur: LocationSheet) => LocationSheet | undefined): Promise<void> {
  return editStory(ref, (doc) => ({ cards: doc.cards.map((c) => (c.id === cardId ? { ...c, sheet: fn(c.sheet ?? { views: {} }), updatedAt: Date.now() } : c)) }))
}

async function outputOf(jobId: ID): Promise<ID> {
  const done = await waitForJob(jobId)
  const out = done.status === 'done' ? done.outputs.find((id) => db.get('assets', id)?.kind === 'image') ?? done.outputs[0] : undefined
  if (!out) throw new Error(done.status === 'canceled' ? 'Stopped before it was done' : (done.error ?? 'The image model returned nothing'))
  return out
}

// ─── Painting ────────────────────────────────────────────────────────────────

/** The establishing view's request: the place from its card, nobody in it, in the story's look. */
async function wideRequest(ref: StoryRef, doc: StoryDoc, card: StoryCard, run: FlowRun): Promise<GenRequest> {
  const recipes = useGen.getState().recipes
  const choice = imageChoice('locations')
  const mine = chosenRecipe('locations', recipes)
  const style = mine ? undefined : storyStyle(doc, run, ref)
  const recipe = mine ?? style?.recipe ?? pickTextImageRecipe(recipes)
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  if (!recipe.available) throw new Error(`${recipe.name} isn't ready${recipe.missing?.length ? ` — missing ${recipe.missing.join(', ')}` : ''}.`)
  const model = mine ? (typeof choice.params?.model === 'string' ? choice.params.model : undefined) : style?.model
  const fmt = promptFormat(recipe.id, model)
  const tagged = fmt.format === 'danbooru' || fmt.format === 'pony' || fmt.format === 'anima'
  const words = `${card.name}. ${card.entry.trim()}`
  const tags = tagged ? await run.step('text', () => tagsFor(words, textOf(run, doc), 'a place')) : []
  const prompt = buildPrompt(fmt, {
    setting: `${card.name}: ${card.entry.trim() || card.name}`,
    settingTags: [...tags, 'scenery', 'no humans', 'wide shot'],
    camera: 'Wide establishing shot at eye level, the whole place in view',
    lighting: 'The light the place would have by day',
    // The story's trigger words; tag models get "no humans" above.
    extra: [style?.trigger, tagged ? '' : 'Nobody in it — an empty scene, no people.'].filter(Boolean).join(', ') || undefined
  })
  const negative = [negativeFor(fmt), NO_PEOPLE].filter(Boolean).join(', ')
  let req: GenRequest = {
    recipeId: recipe.id,
    params: { prompt, aspect: aspectOf(doc), ...(model ? { model } : {}), ...(style?.loras?.length ? { loras: style.loras } : {}), ...(recipe.params.some((p) => p.key === 'negative') ? { negative } : {}) },
    label: `${card.name} · Establishing`,
    origin: { type: originType(ref), id: ref.id, sub: `location:${card.id}` },
    projectId: doc.projectId
  }
  // The location sheets' settings when chosen; else the story's own for its stills' model.
  req = mine ? await withChoice(req, choice) : await withChoice(req, { recipeId: isAdventure(doc) && doc.settings.imageRecipeId === recipe.id ? recipe.id : undefined, params: isAdventure(doc) ? doc.settings.imageGen?.params : undefined })
  return req
}

/** One of the other views, made from the establishing view by the image editor. */
function viewRequest(ref: StoryRef, doc: StoryDoc, card: StoryCard, wide: ID, view: (typeof LOCATION_VIEWS)[number]): GenRequest | undefined {
  const edit = pickEditRecipe()
  if (!edit || !view.edit) return undefined
  // Written with the canonical picture token, then in the words the editor reads (Qwen `<image1>`, Klein "image 1").
  const image = refTag('image', 1)
  const what = card.entry.trim() ? ` This place is ${card.name}: ${card.entry.trim().slice(0, 600)}` : ''
  const syntax: RefSyntax = /klein|flux2/i.test(edit.id) ? 'flux2' : /kontext/i.test(edit.id) ? 'kontext' : 'qwen'
  const prompt = translateRefTags(`Show the place in ${image} ${view.edit}.${what} Keep it exactly the same place — the same architecture, layout, materials, colours, era and art style as ${image}. Nobody in it: no people, no text.`, syntax, { images: 1, audios: 0, videos: 0 }).text
  const params: Record<string, unknown> = { prompt, images: [wide], aspect: aspectOf(doc) }
  if (edit.params.some((p) => p.key === 'sizeFrom')) params.sizeFrom = 'reference'
  if (edit.params.some((p) => p.key === 'negative')) params.negative = NO_PEOPLE
  return withEditSettings({ recipeId: edit.id, params, label: `${card.name} · ${view.label}`, origin: { type: originType(ref), id: ref.id, sub: `location:${card.id}` }, projectId: doc.projectId })
}

/**
 * Paint a location card's sheet (or some of its views). The establishing view comes first (unless it's there and not
 * asked for), then the others from it. Returns false when there's nothing to do or the plan was cancelled.
 */
export async function makeLocationSheet(ref: StoryRef, cardId: ID, opts: { only?: LocationView[]; background?: boolean } = {}): Promise<boolean> {
  const doc = getStory(ref)
  const card = doc?.cards.find((c) => c.id === cardId)
  if (!doc || !card) throw new Error('That location card no longer exists.')
  if (useLocationRuns.getState().cards[cardId] || card.sheet?.pending) return false
  const wanted = opts.only ?? LOCATION_VIEWS.map((v) => v.view)
  const fresh = !opts.only && card.sheet?.sourceSig !== locationSig(card)
  phase(cardId, 'wide')
  try {
    return await withStoryRun(ref, !!opts.background, async (run) => {
      let wide = !fresh && !wanted.includes('wide') ? live(card.sheet?.views.wide) : undefined
      if (!wide) {
        const req = await wideRequest(ref, doc, card, run)
        wide = await run.step('images', async () => {
          const [job] = await useGen.getState().submit(run.pin(req))
          await patchSheet(ref, cardId, (s) => ({ ...s, pending: { jobs: { wide: job.id }, at: Date.now() }, error: undefined }))
          return outputOf(job.id)
        })
        await patchSheet(ref, cardId, (s) => ({ ...s, views: fresh ? { wide } : { ...s.views, wide }, pending: undefined, sourceSig: locationSig(card) }))
      }
      await paintViews(ref, cardId, wide, wanted.filter((v) => v !== 'wide'), run)
      return true
    })
  } catch (err) {
    if (isFlowCanceled(err)) return false
    await patchSheet(ref, cardId, (s) => ({ ...s, pending: undefined, error: errorText(err) }))
    throw err
  } finally {
    phase(cardId, undefined)
  }
}

async function paintViews(ref: StoryRef, cardId: ID, wide: ID, views: LocationView[], run?: FlowRun): Promise<void> {
  const doc = getStory(ref)
  const card = doc?.cards.find((c) => c.id === cardId)
  if (!doc || !card || !views.length) return
  phase(cardId, 'views')
  const pin = run?.pin ?? ((r: GenRequest): GenRequest => r)
  const go = async (): Promise<void> => {
    const jobs: Partial<Record<LocationView, ID>> = {}
    for (const v of LOCATION_VIEWS.filter((x) => views.includes(x.view))) {
      const req = viewRequest(ref, doc, card, wide, v)
      if (!req) continue
      const [job] = await useGen.getState().submit(pin(req))
      jobs[v.view] = job.id
    }
    if (!Object.keys(jobs).length) return
    await patchSheet(ref, cardId, (s) => ({ ...s, pending: { jobs, at: Date.now() }, error: undefined }))
    await collect(ref, cardId, jobs)
  }
  await (run ? run.step('images', go) : go())
}

/** Wait for a run's jobs and put each view on the card as it lands. */
async function collect(ref: StoryRef, cardId: ID, jobs: Partial<Record<LocationView, ID>>): Promise<void> {
  const failed: string[] = []
  await Promise.all(
    Object.entries(jobs).map(async ([view, jobId]) => {
      try {
        const out = await outputOf(jobId!)
        await patchSheet(ref, cardId, (s) => ({ ...s, views: { ...s.views, [view]: out } }))
      } catch (err) {
        failed.push(`${LOCATION_VIEWS.find((v) => v.view === view)?.label ?? view}: ${errorText(err)}`)
      }
    })
  )
  await patchSheet(ref, cardId, (s) => ({ ...s, pending: undefined, error: failed.length ? failed.join(' · ') : undefined }))
}

/** Location cards whose sheet is missing or painted from older words. */
export function locationSheetCandidates(doc: StoryDoc): StoryCard[] {
  return doc.cards.filter((c) => isLocationCard(c) && c.name.trim() && !c.sheet?.pending && (!live(c.sheet?.views.wide) || c.sheet?.sourceSig !== locationSig(c)))
}

/** Paint every location card that has no sheet (or an outdated one), one after another. */
export async function makeAllLocationSheets(ref: StoryRef, opts: { background?: boolean } = {}): Promise<number> {
  const doc = getStory(ref)
  if (!doc) return 0
  let n = 0
  for (const c of locationSheetCandidates(doc)) {
    try {
      if (await makeLocationSheet(ref, c.id, opts)) n++
    } catch (err) {
      if (!opts.background) toast.error(`Couldn’t paint ${c.name}`, errorText(err))
    }
  }
  return n
}

/** Remove a card's sheet (the pictures stay in the library). */
export function clearLocationSheet(ref: StoryRef, cardId: ID): Promise<void> {
  return patchSheet(ref, cardId, () => undefined)
}

/** Pick up runs a restart (or a closed story) left: views still rendering, and the other views after an establishing view. */
export function resumeLocationSheets(ref: StoryRef): void {
  const doc = getStory(ref)
  if (!doc) return
  for (const c of doc.cards) {
    const p = c.sheet?.pending
    if (!p || useLocationRuns.getState().cards[c.id]) continue
    const jobs = p.jobs
    const onlyWide = Object.keys(jobs).length === 1 && !!jobs.wide
    void (async () => {
      phase(c.id, onlyWide ? 'wide' : 'views')
      try {
        if (!onlyWide) return await collect(ref, c.id, jobs)
        const wide = await outputOf(jobs.wide!)
        await patchSheet(ref, c.id, (s) => ({ ...s, views: { wide }, pending: undefined, sourceSig: locationSig(c) }))
        await paintViews(ref, c.id, wide, LOCATION_VIEWS.map((v) => v.view).filter((v) => v !== 'wide'))
      } catch (err) {
        await patchSheet(ref, c.id, (s) => ({ ...s, pending: undefined, error: errorText(err) }))
      } finally {
        phase(c.id, undefined)
      }
    })()
  }
}

/** The jobs a card's sheet is waiting on (for progress). */
export function sheetJobs(card: StoryCard): GenJob[] {
  const jobs = useGen.getState().jobs
  return Object.values(card.sheet?.pending?.jobs ?? {})
    .map((id) => (id ? jobs[id] : undefined))
    .filter((j): j is GenJob => !!j)
}
