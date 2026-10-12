// Location sheets: a location story card becomes views of the place with nobody in them — a wide establishing view
// painted from the card in the story's style (Settings → Images → Location sheets when chosen, else the story's stills
// model), then the image editor (Qwen Image Edit) turns that picture into the reverse angle, a side view, the view
// from above, a closer look and the place at night. They live on the card (`StoryCard.sheet`); stills of the place
// use the view that fits the shot as the edit model's place reference and H3 Reference clips get it as a picture of
// the place (`media.ts placePicture`). Job ids stay on the card until the views are in, so a run carries on when
// the story opens again (`resumeLocationSheets`).
//
// Inside and out (`setting.ts placeSetting`): a room's views are all of the room; somewhere outdoors, all outdoors; a
// building (an inn, a shop, a ship) gets its outside — establishing, reverse, from above, at night — and its main room,
// painted from the card as the inside, then turned around, from the side and closer. A shot only ever gets a view of
// its own side (`sheetViewFor`): an interior still never takes the street outside as its place.
import { create } from 'zustand'
import { refTag, translateRefTags, type RefSyntax } from '@shared/ref-tags'
import type { Adventure, GenJob, GenRequest, ID, LocationSheet, LocationView, PlaceSetting, StoryCard, StoryShot } from '@shared/types'
import { errorText } from '@/lib/api'
import { pickEditRecipe, pickTextImageRecipe, withChoice, withEditSettings } from '@/lib/characters'
import { isFlowCanceled, type FlowRun } from '@/lib/flows'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import { buildPrompt, negativeFor, promptFormat, tagsFor } from '@/lib/prompt-format'
import { db } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { cardKeys } from './context'
import { placeSetting } from './setting'
import { editStory, getStory, storyStyle, textOf, withStoryRun, type StoryDoc, type StoryRef } from './story-characters'

export interface LocationViewDef {
  view: LocationView
  label: string
  hint: string
  /** How the image editor turns its base picture into this view (outdoors / a room); none = painted from words. */
  edit?: string
  room?: string
  /** The picture it's made from: the establishing view, or a building's inside. */
  base?: 'wide' | 'inside'
}

export const LOCATION_VIEWS: LocationViewDef[] = [
  { view: 'wide', label: 'Establishing', hint: 'The whole place at eye level' },
  {
    view: 'reverse',
    label: 'Reverse angle',
    hint: 'Turned around',
    edit: 'from the opposite direction, as if the camera turned around 180 degrees: what was behind the viewer is now in view',
    room: 'from the opposite side of the room, as if the camera turned around 180 degrees: the wall that was behind the viewer is now in view',
    base: 'wide'
  },
  {
    view: 'side',
    label: 'Side view',
    hint: 'From the side',
    edit: 'from the side, the camera moved about 90 degrees around it, looking across the place',
    room: 'from the side of the room, the camera moved about 90 degrees around it, looking across the room to the other wall',
    base: 'wide'
  },
  {
    view: 'high',
    label: 'From above',
    hint: 'The layout',
    edit: 'from high above, looking down over the whole place so its layout is clear',
    room: 'from high up in a corner of the room, looking down so its layout is clear — the same walls, floor and furniture',
    base: 'wide'
  },
  {
    view: 'close',
    label: 'Closer look',
    hint: 'Its details',
    edit: 'from much closer, on its most distinctive features — doors, signs, walls, plants or terrain',
    room: 'from much closer, inside the same room, on its most distinctive features — furniture, counters, hearth, shelves, decorations',
    base: 'wide'
  },
  {
    view: 'night',
    label: 'At night',
    hint: 'Its own lights',
    edit: 'at night, from the same camera: a dark sky, the place lit only by its own lights — lamps, windows, fires, moonlight',
    room: 'at night, from the same camera, inside the same room: lit only by its own lamps, candles, fire or screens, the windows dark',
    base: 'wide'
  },
  { view: 'inside', label: 'Inside', hint: 'Its main room' },
  {
    view: 'inside-reverse',
    label: 'Inside, turned around',
    hint: 'The other wall',
    room: 'from the opposite side of the room, as if the camera turned around 180 degrees: the wall that was behind the viewer is now in view',
    base: 'inside'
  },
  {
    view: 'inside-side',
    label: 'Inside, from the side',
    hint: 'Across the room',
    room: 'from the side of the room, the camera moved about 90 degrees around it, looking across the room to the other wall',
    base: 'inside'
  },
  {
    view: 'inside-close',
    label: 'Inside, closer',
    hint: 'Its details',
    room: 'from much closer, inside the same room, on its most distinctive features — furniture, counters, hearth, shelves, decorations',
    base: 'inside'
  }
]

const STANDARD: LocationView[] = ['wide', 'reverse', 'side', 'high', 'close', 'night']
const BUILDING: LocationView[] = ['wide', 'reverse', 'high', 'night', 'inside', 'inside-reverse', 'inside-side', 'inside-close']

/** What a location card is: a room, outdoors, or a building (its sheet's own record first). */
export function cardSetting(card: Pick<StoryCard, 'name' | 'entry' | 'sheet'>): PlaceSetting | undefined {
  return card.sheet?.setting ?? placeSetting(card.name, card.entry)
}

/** The views a place of that kind gets: a building its outside and its main room; a room or somewhere outdoors six of it. */
export function viewsFor(setting: PlaceSetting | undefined): LocationViewDef[] {
  const want = setting === 'both' ? BUILDING : STANDARD
  return want.map((v) => LOCATION_VIEWS.find((d) => d.view === v)!)
}

/** Views a card's sheet should have and doesn't (a building painted before it had its inside, a view that failed). */
export function missingViews(card: StoryCard): LocationView[] {
  const views = card.sheet?.views ?? {}
  return viewsFor(placeSetting(card.name, card.entry))
    .map((d) => d.view)
    .filter((v) => !live(views[v]))
}

const NO_PEOPLE = 'people, person, man, woman, child, crowd, figure, character, text, watermark, signature'
const NO_SKY = 'outdoors, sky, street, open air'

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

/**
 * The view of a place that fits a shot: its side first (inside or outside — never the other one), then night for a night
 * scene, from above for a high angle, the reverse, the side, closer for a close shot. `kind` = what the place is when
 * its sheet doesn't say (sheets painted before it was recorded): a building's old views are all outside.
 */
export function sheetViewFor(sheet: LocationSheet | undefined, shot: Partial<Pick<StoryShot, 'camera' | 'time' | 'lighting' | 'setting'>>, kind?: PlaceSetting): ID | undefined {
  const v = sheet?.views
  if (!v) return undefined
  const what = sheet?.setting ?? kind
  const side = shot.setting
  // A room has no outside to show, the open air no inside.
  if ((what === 'interior' && side === 'exterior') || (what === 'exterior' && side === 'interior')) return undefined
  // Painted before anyone knew: an interior shot takes no chances with what might be the street.
  if (!what && side === 'interior') return undefined
  const inside = what === 'both' && side === 'interior'
  const when = `${shot.time ?? ''} ${shot.lighting ?? ''}`
  const cam = `${shot.camera?.angle ?? ''} ${shot.camera?.view ?? ''}`
  const size = shot.camera?.shot ?? ''
  const order: LocationView[] = []
  if (inside) {
    if (/reverse|behind/i.test(cam)) order.push('inside-reverse')
    if (/side|profile/i.test(cam)) order.push('inside-side')
    if (/close/.test(size)) order.push('inside-close')
    order.push('inside', 'inside-reverse', 'inside-side', 'inside-close')
  } else {
    if (/night|midnight|moon|after dark|starlit|candlelit/i.test(when)) order.push('night')
    if (/high|above|bird|overhead|aerial/i.test(cam)) order.push('high')
    if (/reverse|behind/i.test(cam)) order.push('reverse')
    if (/side|profile/i.test(cam)) order.push('side')
    if (/close/.test(size)) order.push('close')
    order.push('wide', 'reverse', 'side', 'high', 'close', 'night')
  }
  for (const view of order) {
    const id = live(v[view])
    if (id) return id
  }
  return undefined
}

/** The view of the place a shot is set in, when its location card has a sheet. */
export function locationRefFor(doc: Pick<StoryDoc, 'cards'>, shot: Pick<StoryShot, 'location'> & Partial<Pick<StoryShot, 'camera' | 'time' | 'lighting' | 'setting'>>): ID | undefined {
  const card = locationCardFor(doc, shot.location)
  return card ? sheetViewFor(card.sheet, shot, cardSetting(card)) : undefined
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

/**
 * A view painted from words, nobody in it, in the story's look: the establishing view (the place itself, a room seen
 * whole, or a building from outside), or `inside` = a building's main room.
 */
async function wideRequest(ref: StoryRef, doc: StoryDoc, card: StoryCard, run: FlowRun, view: 'wide' | 'inside' = 'wide'): Promise<GenRequest> {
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
  const kind = placeSetting(card.name, card.entry)
  // Inside: a room's establishing view, or a building's main room.
  const room = view === 'inside' || kind === 'interior'
  const words = `${card.name}. ${card.entry.trim()}`
  const tags = tagged ? await run.step('text', () => tagsFor(room ? `The inside of ${words}` : words, textOf(run, doc), room ? 'a room' : 'a place')) : []
  const prompt = buildPrompt(fmt, {
    where: room ? `Interior, inside ${card.name}${view === 'inside' ? ', its main room' : ''}` : kind === 'both' ? `Exterior: the outside of ${card.name}, the whole building in view` : undefined,
    setting: `${card.name}: ${card.entry.trim() || card.name}`,
    settingTags: [...(room ? ['indoors'] : kind ? ['outdoors'] : []), ...tags.filter((t) => !/^(?:indoors|outdoors)$/.test(t)), 'scenery', 'no humans', 'wide shot'],
    camera: room ? 'Wide establishing shot of the room at eye level, the whole interior in view — walls, floor, furniture, windows and its light sources' : 'Wide establishing shot at eye level, the whole place in view',
    lighting: room ? 'Its own light: lamps, fire, windows' : 'The light the place would have by day',
    // The story's trigger words; tag models get "no humans" above.
    extra: [style?.trigger, tagged ? '' : 'Nobody in it — an empty scene, no people.'].filter(Boolean).join(', ') || undefined
  })
  const negative = [negativeFor(fmt), NO_PEOPLE, room ? NO_SKY : ''].filter(Boolean).join(', ')
  let req: GenRequest = {
    recipeId: recipe.id,
    params: { prompt, aspect: aspectOf(doc), ...(model ? { model } : {}), ...(style?.loras?.length ? { loras: style.loras } : {}), ...(recipe.params.some((p) => p.key === 'negative') ? { negative } : {}) },
    label: `${card.name} · ${view === 'inside' ? 'Inside' : 'Establishing'}`,
    origin: { type: originType(ref), id: ref.id, sub: `location:${card.id}` },
    projectId: doc.projectId
  }
  // The location sheets' settings when chosen; else the story's own for its stills' model.
  req = mine ? await withChoice(req, choice) : await withChoice(req, { recipeId: isAdventure(doc) && doc.settings.imageRecipeId === recipe.id ? recipe.id : undefined, params: isAdventure(doc) ? doc.settings.imageGen?.params : undefined })
  return req
}

/** One of the other views, made from its base picture (the establishing view, or a building's inside) by the image editor. */
function viewRequest(ref: StoryRef, doc: StoryDoc, card: StoryCard, wide: ID, view: LocationViewDef): GenRequest | undefined {
  const edit = pickEditRecipe()
  const room = view.base === 'inside' || placeSetting(card.name, card.entry) === 'interior'
  const how = room ? view.room : view.edit
  if (!edit || !how) return undefined
  // Written with the canonical picture token, then in the words the editor reads (Qwen `<image1>`, Klein "image 1").
  const image = refTag('image', 1)
  const what = card.entry.trim() ? ` This place is ${card.name}: ${card.entry.trim().slice(0, 600)}` : ''
  const syntax: RefSyntax = /klein|flux2/i.test(edit.id) ? 'flux2' : /kontext/i.test(edit.id) ? 'kontext' : 'qwen'
  const prompt = translateRefTags(`Show the ${room ? 'room' : 'place'} in ${image} ${how}.${what} Keep it exactly the same ${room ? 'room — still indoors, the same walls, floor, furniture, materials, colours, era and art style' : 'place — the same architecture, layout, materials, colours, era and art style'} as ${image}. Nobody in it: no people, no text.`, syntax, { images: 1, audios: 0, videos: 0 }).text
  const params: Record<string, unknown> = { prompt, images: [wide], aspect: aspectOf(doc) }
  if (edit.params.some((p) => p.key === 'sizeFrom')) params.sizeFrom = 'reference'
  if (edit.params.some((p) => p.key === 'negative')) params.negative = room ? `${NO_PEOPLE}, ${NO_SKY}` : NO_PEOPLE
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
  // What the place is decides its views (a card reworded from a street to a tavern is painted again from scratch).
  const setting = placeSetting(card.name, card.entry)
  const all = viewsFor(setting).map((v) => v.view)
  const wanted = (opts.only ?? all).filter((v) => all.includes(v))
  const fresh = !opts.only && (card.sheet?.sourceSig !== locationSig(card) || (!!card.sheet?.setting && card.sheet.setting !== setting))
  const derived = (base: 'wide' | 'inside'): LocationView[] => wanted.filter((v) => LOCATION_VIEWS.find((d) => d.view === v)?.base === base)
  phase(cardId, 'wide')
  try {
    return await withStoryRun(ref, !!opts.background, async (run) => {
      // The pictures painted from words: the establishing view, and a building's inside.
      const base = async (view: 'wide' | 'inside'): Promise<ID> => {
        const req = await wideRequest(ref, doc, card, run, view)
        const id = await run.step('images', async () => {
          const [job] = await useGen.getState().submit(run.pin(req))
          await patchSheet(ref, cardId, (s) => ({ ...s, pending: { jobs: { [view]: job.id }, at: Date.now() }, error: undefined }))
          return outputOf(job.id)
        })
        await patchSheet(ref, cardId, (s) => ({ ...s, setting, views: fresh && view === 'wide' ? { wide: id } : { ...s.views, [view]: id }, pending: undefined, sourceSig: locationSig(card) }))
        return id
      }
      const needWide = wanted.includes('wide') || derived('wide').length > 0
      let wide = !fresh && !wanted.includes('wide') ? live(card.sheet?.views.wide) : undefined
      if (!wide && needWide) wide = await base('wide')
      if (wide) await paintViews(ref, cardId, wide, derived('wide'), run)
      if (setting === 'both' && (wanted.includes('inside') || derived('inside').length)) {
        let inside = !fresh && !wanted.includes('inside') ? live(getStory(ref)?.cards.find((c) => c.id === cardId)?.sheet?.views.inside) : undefined
        if (!inside) inside = await base('inside')
        await paintViews(ref, cardId, inside, derived('inside'), run)
      }
      await patchSheet(ref, cardId, (s) => ({ ...s, setting }))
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
    for (const v of LOCATION_VIEWS.filter((x) => views.includes(x.view) && x.base)) {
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

/** Location cards whose sheet is missing, painted from older words, or without a view it should have (a building's inside). */
export function locationSheetCandidates(doc: StoryDoc): StoryCard[] {
  return doc.cards.filter((c) => isLocationCard(c) && c.name.trim() && !c.sheet?.pending && (!live(c.sheet?.views.wide) || c.sheet?.sourceSig !== locationSig(c) || missingViews(c).length > 0))
}

/** Paint every location card that has no sheet (or an outdated one), one after another. */
export async function makeAllLocationSheets(ref: StoryRef, opts: { background?: boolean } = {}): Promise<number> {
  const doc = getStory(ref)
  if (!doc) return 0
  let n = 0
  for (const c of locationSheetCandidates(doc)) {
    try {
      // Up to date but short of a view (a building painted before it had its inside): only what's missing.
      const only = live(c.sheet?.views.wide) && c.sheet?.sourceSig === locationSig(c) ? missingViews(c) : undefined
      if (await makeLocationSheet(ref, c.id, { ...opts, only })) n++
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
    // A base picture (the establishing view or a building's inside) was rendering: its own views come after it.
    const baseView = Object.keys(jobs).length === 1 ? (jobs.wide ? 'wide' : jobs.inside ? 'inside' : undefined) : undefined
    void (async () => {
      phase(c.id, baseView ? 'wide' : 'views')
      try {
        if (!baseView) return await collect(ref, c.id, jobs)
        const id = await outputOf(jobs[baseView]!)
        const setting = placeSetting(c.name, c.entry)
        await patchSheet(ref, c.id, (s) => ({ ...s, setting, views: baseView === 'wide' ? { wide: id } : { ...s.views, inside: id }, pending: undefined, sourceSig: locationSig(c) }))
        await paintViews(ref, c.id, id, viewsFor(setting).filter((v) => v.base === baseView).map((v) => v.view))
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
