// Reference sheets for a production — painted before any shot so everything stays on-model. Always the same
// workflow: the first picture is painted with the production's image model (its own, else Settings → Images →
// Director, with all its settings; else the planner's pick for the look), that model unloads, and the image editor
// (Qwen Image 2.1 Edit unless Settings → Images → Image edits says otherwise) makes every other view by editing it:
// - characters are real Stitch characters: the portrait, then each panel of their character sheet edited from it
//   (never repainted by the sheets' own model), then a designed voice when they speak — their pictures stack under
//   the character;
// - locations get six empty views (establishing, reverse, side, from above, closer, night), props / vehicles /
//   creatures six (front, three-quarter, side, back, top, detail), a style sheet its key frame.
// Views carry `origin: { type: 'production', id, sub: 'ref:<refId>:<view>' }` (one stack per sheet) and land on the
// sheet through main's production hook even with the Studio closed.
import { nanoid } from 'nanoid'
import type { PropView, Production, RefKind, RefSheet, StyleView } from '@shared/production'
import type { Character, GenJob, GenRequest, ID, ImageChoice, LocationView, RecipeInfo } from '@shared/types'
import { errorText } from '@/lib/api'
import { pickEditRecipe, pickTextImageRecipe, slotsFor, takesImages, withChoice, withEditSettings } from '@/lib/characters'
import { isFlowCanceled, startFlow, type FlowRun } from '@/lib/flows'
import { buildPrompt, negativeFor, promptFormat, tagsFor } from '@/lib/prompt-format'
import { hasVoice } from '@/lib/voice-refs'
import { designVoice, outputOf, painterToFree, portraitJobs, sheetJobs } from '@/lib/agent/tools/character-util'
import { createCharacter } from '@/features/characters/sheet'
import { LOCATION_VIEWS } from '@/features/stories/engine/location-sheets'
import { db, loadCollection } from '@/stores/db'
import { useGen, waitForChain } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { getProduction, imageOf, updateProduction } from './production'
import { productionLlm } from './llm'

type View = LocationView | PropView | StyleView

export const PROP_VIEWS: { view: PropView; label: string; edit?: string }[] = [
  { view: 'front', label: 'Front' },
  { view: 'three-quarter', label: 'Three-quarter', edit: 'turned three-quarters, seen from its front-left corner' },
  { view: 'side', label: 'Side', edit: 'from the side, in exact profile' },
  { view: 'back', label: 'Back', edit: 'from directly behind' },
  { view: 'top', label: 'Top', edit: 'from directly above, looking straight down' },
  { view: 'detail', label: 'Detail', edit: 'in a close-up of its most distinctive detail — a marking, mechanism, texture or emblem' }
]

export const STYLE_VIEWS: { view: StyleView; label: string; edit?: string }[] = [
  { view: 'key', label: 'Key frame' },
  { view: 'light', label: 'Lighting', edit: 'as the same world at a different time of day, showing how light and shadow are rendered' },
  { view: 'palette', label: 'Palette', edit: 'reduced to its colour palette and shapes — the same colours and rendering, simplified' },
  { view: 'texture', label: 'Texture', edit: 'in a close-up showing how surfaces, line work and texture are rendered' }
]

/** The views a kind of sheet has (characters: their character sheet). */
export function viewsOf(kind: RefKind): { view: View; label: string; edit?: string }[] {
  if (kind === 'location') return LOCATION_VIEWS
  if (kind === 'prop') return PROP_VIEWS
  if (kind === 'style') return STYLE_VIEWS
  return []
}

const firstView = (kind: RefKind): View => (kind === 'location' ? 'wide' : kind === 'prop' ? 'front' : 'key')

/** The view a sheet is painted from first (the one every other view is edited from). */
export const firstViewOf = (kind: RefKind): string => firstView(kind)

/** Put the user's own picture on a sheet as one of its views (the first one = what the other views are made from). */
export async function setRefView(prodId: ID, refId: ID, view: string, assetId: ID): Promise<void> {
  await patchRef(prodId, refId, (r) => ({ ...r, views: { ...r.views, [view]: assetId }, error: undefined }))
}

const NO_PEOPLE = 'people, person, man, woman, child, crowd, figure, character, text, watermark, signature'

const live = (id: ID | undefined): ID | undefined => (id && db.get('assets', id) ? id : undefined)

/** The picture a sheet offers as a reference: the view asked for, else its first one, else any. */
export function refPicture(ref: RefSheet | undefined, view?: View): ID | undefined {
  if (!ref) return undefined
  if (ref.kind === 'character') {
    const c = ref.characterId ? db.get('characters', ref.characterId) : undefined
    return live(c?.sheet.front) ?? live(c?.referenceAssetId)
  }
  return live(view ? ref.views[view] : undefined) ?? live(ref.views[firstView(ref.kind)]) ?? Object.values(ref.views).map(live).find(Boolean)
}

/** Words that don't tell people (or places) apart: titles, articles, sizes. */
const COMMON = new Set(['the', 'and', 'of', 'mr', 'mrs', 'ms', 'miss', 'dr', 'sir', 'lady', 'lord', 'master', 'captain', 'general', 'king', 'queen', 'prince', 'princess', 'officer', 'agent', 'doctor', 'professor', 'old', 'young', 'little', 'big', 'room', 'house', 'street'])
const nameWords = (s: string): string[] =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .split(/[\s'-]+/)
    .filter((w) => w.length >= 3 && !COMMON.has(w))

/** Does a name as said ("Windu", "Master Windu") name this full name ("Mace Windu")? Every telling word of the shorter is in the longer. */
export function namesMatch(said: string, full: string): boolean {
  const a = said.trim().toLowerCase()
  const b = full.trim().toLowerCase()
  if (!a || !b) return false
  if (a === b) return true
  const wa = nameWords(a)
  const wb = nameWords(b)
  if (!wa.length || !wb.length) return false
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa]
  return short.every((w) => long.includes(w))
}

/**
 * Does a text name this one ("Windu ignites his lightsaber" → Mace Windu)? Its full name, or a telling word of it no
 * other name in `others` shares.
 */
export function namedIn(text: string, name: string, others: string[] = []): boolean {
  const t = ` ${text.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ')} `
  const phrase = name.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (phrase && t.includes(` ${phrase} `)) return true
  const shared = new Set(others.filter((o) => o.toLowerCase() !== name.toLowerCase()).flatMap(nameWords))
  return nameWords(name).some((w) => !shared.has(w) && t.includes(` ${w} `))
}

/** The user's own character first (not one a story made), then one with pictures, then the most complete sheet. */
const charScore = (c: Character): number => (c.fromStory ? 0 : 4) + (live(c.referenceAssetId) || live(c.sheet.front) ? 2 : 0) + Object.values(c.sheet).filter((id) => live(id)).length / 100

/**
 * The character a production refers to by a cast sheet, a character id or a name: the production's cast first (the
 * exact name, else the one name it can only mean — "Windu" is Mace Windu), else one of the user's characters by that
 * exact name.
 */
export function castCharacter(p: Production, ref: string | undefined): Character | undefined {
  const raw = (ref ?? '').trim()
  const r = raw.toLowerCase()
  if (!r) return undefined
  const cast = p.refs
    .filter((x) => x.kind === 'character')
    .map((sheet) => ({ sheet, c: sheet.characterId ? db.get('characters', sheet.characterId) : undefined }))
    .filter((x): x is { sheet: RefSheet; c: Character } => !!x.c)
  const exact = cast.find(({ sheet, c }) => c.id === raw || sheet.id === raw || c.name.toLowerCase() === r || sheet.name.toLowerCase() === r)
  if (exact) return exact.c
  const loose = cast.filter(({ sheet, c }) => namesMatch(raw, c.name) || namesMatch(raw, sheet.name))
  if (loose.length === 1) return loose[0].c
  const byId = db.get('characters', raw)
  if (byId) return byId
  return db
    .all('characters')
    .filter((c) => c.name.toLowerCase() === r)
    .sort((a, b) => charScore(b) - charScore(a))[0]
}

/** Add a reference sheet (a character joins as a Stitch character: found by id or name, else made from the description). */
export async function addRef(prodId: ID, input: { kind: RefKind; name: string; description?: string; characterId?: ID }): Promise<RefSheet> {
  const p = getProduction(prodId)
  if (!p) throw new Error('That production was deleted')
  const name = input.name.trim() || 'Untitled'
  const existing = p.refs.find((r) => r.kind === input.kind && r.name.toLowerCase() === name.toLowerCase())
  if (existing) return existing
  let characterId: ID | undefined
  if (input.kind === 'character') {
    const known = (input.characterId && db.get('characters', input.characterId)) || db.all('characters').find((c) => !c.fromStory && c.name.toLowerCase() === name.toLowerCase())
    const c = known || (await createCharacter({ name, appearance: input.description?.trim(), detail: 'compact' }))
    if (!known && input.description?.trim()) await db.patch('characters', c.id, { appearance: input.description.trim() })
    characterId = c.id
  }
  const ref: RefSheet = { id: nanoid(8), kind: input.kind, name, description: input.description?.trim() ?? '', characterId, views: {}, createdAt: Date.now() }
  await updateProduction(prodId, (cur) => ({ ...cur, refs: [...cur.refs, ref] }))
  return ref
}

/** The same place / prop / look painted for another production (by kind and name), newest first. */
export function sheetElsewhere(prodId: ID, kind: RefKind, name: string): { production: Production; ref: RefSheet }[] {
  const n = name.trim().toLowerCase()
  return db
    .all('productions')
    .filter((x) => x.id !== prodId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .flatMap((production) => production.refs.filter((r) => r.kind === kind && r.name.toLowerCase() === n && Object.values(r.views).some((id) => live(id))).map((ref) => ({ production, ref })))
}

/** Reuse another production's views of the same place / prop / look (nothing is painted again). */
export async function borrowViews(prodId: ID, refId: ID): Promise<string | undefined> {
  const p = getProduction(prodId)
  const ref = p?.refs.find((r) => r.id === refId)
  if (!p || !ref || ref.kind === 'character' || Object.values(ref.views).some((id) => live(id))) return undefined
  const other = sheetElsewhere(prodId, ref.kind, ref.name)[0]
  if (!other) return undefined
  const views = Object.fromEntries(Object.entries(other.ref.views).filter(([, id]) => live(id)))
  await patchRef(prodId, refId, (r) => ({ ...r, views: { ...views, ...r.views }, description: r.description || other.ref.description }))
  return other.production.title
}

export async function removeRef(prodId: ID, refId: ID): Promise<void> {
  await updateProduction(prodId, (cur) => ({
    ...cur,
    refs: cur.refs.filter((r) => r.id !== refId),
    scenes: cur.scenes.map((s) => (s.locationId === refId ? { ...s, locationId: undefined } : s)),
    shots: cur.shots.map((s) => (s.props?.includes(refId) ? { ...s, props: s.props.filter((x) => x !== refId) } : s))
  }))
}

const patchRef = (prodId: ID, refId: ID, fn: (r: RefSheet) => RefSheet): Promise<Production> => updateProduction(prodId, (cur) => ({ ...cur, refs: cur.refs.map((r) => (r.id === refId ? fn(r) : r)) }))

export interface PaintResult {
  /** What was started, in words. */
  started: string[]
  jobs: ID[]
}

/**
 * Paint a sheet (or some of its views). Characters: portrait (when they have none) → sheet → a voice (when `voice`
 * and they have none). Other sheets: the first view (when missing or asked for), then the others from it. It queues
 * the first step and carries on in the background; failures land on the sheet (`error`) and as a toast.
 */
export async function paintRef(prodId: ID, refId: ID, opts: { only?: string[]; voice?: boolean; missing?: boolean; again?: boolean } = {}): Promise<PaintResult> {
  // Called off (the production's run stopped, it was deleted): the steps still to come don't run.
  const gen = paintGen.get(prodId) ?? 0
  const halt: Halt = {
    off: () => (paintGen.get(prodId) ?? 0) !== gen,
    track: (jobs) => {
      let set = paintJobs.get(prodId)
      if (!set) paintJobs.set(prodId, (set = new Set()))
      for (const j of jobs) set.add(j.id)
    }
  }
  // What a sheet already has is read from the cache: never judge it before the library is in.
  await Promise.all((['assets', 'characters'] as const).map((n) => loadCollection(n).catch(() => {})))
  const p = getProduction(prodId)
  const ref = p?.refs.find((r) => r.id === refId)
  if (!p || !ref) throw new Error('That reference sheet is gone')
  const out: PaintResult = { started: [], jobs: [] }
  let firstJobs: (jobs: GenJob[]) => void = () => {}
  const queued = new Promise<GenJob[]>((resolve) => (firstJobs = resolve))
  // `missing`: only what the sheet doesn't have yet (a character's portrait / sheet / voice, a place's absent views).
  const only = opts.missing && ref.kind !== 'character' && !opts.only?.length ? viewsOf(ref.kind).map((v) => v.view).filter((v) => !live(ref.views[v as View])) : opts.only
  if (opts.missing && ref.kind !== 'character' && !only?.length) return out
  const work = ref.kind === 'character' ? paintCharacter(p, ref, opts, firstJobs, halt) : paintViews(p, ref, only, firstJobs, halt)
  inFlight.set(refId, work)
  void work.catch(() => {}).finally(() => inFlight.get(refId) === work && inFlight.delete(refId))
  work.catch(async (err) => {
    firstJobs([])
    if (isFlowCanceled(err) || halt.off()) return
    await patchRef(prodId, refId, (r) => ({ ...r, pending: undefined, error: errorText(err) })).catch(() => {})
    toast.error(`Couldn’t paint ${ref.name}`, errorText(err))
  })
  // The first renders are queued within moments; the rest follow in the background.
  const jobs = await Promise.race([queued, new Promise<GenJob[]>((r) => setTimeout(() => r([]), 15_000))])
  out.jobs = jobs.map((j) => j.id)
  out.started.push(ref.kind === 'character' ? `${ref.name}: portrait → sheet${opts.voice ? ' → voice' : ''}` : `${ref.name}: ${(opts.only?.length ? opts.only : viewsOf(ref.kind).map((v) => v.view)).join(', ')}`)
  return out
}

/** Sheets being painted in this window (their first steps queue in the background). */
const inFlight = new Map<ID, Promise<void>>()

/** Every render a production's sheet painting queued (portraits and sheet panels are their character's jobs). */
const paintJobs = new Map<ID, Set<ID>>()
/** Bumped when a production's painting is called off. */
const paintGen = new Map<ID, number>()

interface Halt {
  /** Called off since this paint began. */
  off: () => boolean
  /** Renders it queued (so calling it off can cancel them). */
  track: (jobs: GenJob[]) => void
}

/**
 * Call off a production's sheet painting: steps of paints already going don't run (the next panel, view or voice),
 * and the renders they queued are returned for canceling.
 */
export function haltPainting(prodId: ID): ID[] {
  paintGen.set(prodId, (paintGen.get(prodId) ?? 0) + 1)
  const ids = [...(paintJobs.get(prodId) ?? [])]
  paintJobs.delete(prodId)
  return ids
}

/** Is anything of a production's reference sheets still painting (a sheet's views, a cast member's portrait / sheet)? */
export function refsBusy(p: Production): boolean {
  if (p.refs.some((r) => r.pending || inFlight.has(r.id))) return true
  const cast = new Set(p.refs.filter((r) => r.kind === 'character' && r.characterId).map((r) => r.characterId!))
  return Object.values(useGen.getState().jobs).some(
    (j) =>
      (j.status === 'queued' || j.status === 'running') &&
      ((j.origin?.type === 'character' && cast.has(j.origin.id)) || (j.origin?.type === 'production' && j.origin.id === p.id && !!j.origin.sub?.startsWith('ref:')))
  )
}

/** Wait until a production's reference sheets are painted (true), or `ms` passed / it's gone (false). */
export async function refsSettled(prodId: ID, ms = 60 * 60_000, stop?: () => boolean): Promise<boolean> {
  const end = Date.now() + ms
  for (;;) {
    const p = getProduction(prodId)
    if (!p || stop?.()) return false
    if (!refsBusy(p)) return true
    if (Date.now() > end) return false
    await new Promise((r) => setTimeout(r, 2000))
  }
}

/** Is a sheet painted (a character with a reference picture and sheet panels; other sheets with every view)? */
export function refPainted(r: RefSheet): boolean {
  if (r.kind === 'character') {
    const c = r.characterId ? db.get('characters', r.characterId) : undefined
    return !!c && !!(live(c.referenceAssetId) || live(c.sheet.front)) && Object.values(c.sheet).filter((id) => live(id)).length >= 3
  }
  return viewsOf(r.kind).every((v) => live(r.views[v.view as View]))
}

async function paintCharacter(p: Production, ref: RefSheet, opts: { voice?: boolean; missing?: boolean; again?: boolean }, firstJobs: (jobs: GenJob[]) => void, halt: Halt): Promise<void> {
  let c = ref.characterId ? db.get('characters', ref.characterId) : undefined
  if (!c) throw new Error(`${ref.name}'s character is gone`)
  // Only a voice missing: design it without painting the sheet again.
  if (opts.missing && refPainted(ref)) {
    if (!opts.voice || hasVoice(c.voice)) return firstJobs([])
    const run = await startFlow({ kind: 'production-refs', label: `${p.title} · ${c.name}'s voice`, prompt: c.appearance || c.name, needs: { voice: { design: true } } }, { background: true })
    try {
      firstJobs([])
      if (!halt.off()) await designVoice(c, run, { llm: productionLlm(p) })
    } finally {
      run.done()
    }
    return
  }
  if (!c.appearance.trim() && ref.description) {
    await db.patch('characters', c.id, { appearance: ref.description })
    c = db.get('characters', c.id)!
  }
  // `again`: a new portrait too (it becomes their reference picture), then the sheet from it.
  const portrait = !!opts.again || (!live(c.referenceAssetId) && !live(c.sheet.front))
  const intent = [c.appearance || ref.description || c.name, p.look].filter(Boolean).join('. ')
  const own = ownPainter(p)
  const run = await startFlow(
    {
      kind: 'production-refs',
      label: `${p.title} · ${c.name}`,
      prompt: intent,
      needs: { ...(portrait ? { image: { intent, ...(own ? { recipeId: own.recipe.id, model: own.model } : {}) } } : {}), edit: { intent, count: 9 }, ...(opts.voice && !hasVoice(c.voice) ? { voice: { design: true } } : {}) }
    },
    { background: true }
  )
  try {
    // The ComfyUI that painted the portrait unloads its model before the editor makes the sheet from it.
    let free: ID | undefined
    if (portrait) {
      const jobs = await portraitJobs(c, run, { style: p.look || undefined, choice: own?.choice, llm: productionLlm(p) })
      halt.track(jobs)
      firstJobs(jobs)
      const id = await outputOf(jobs[0].id)
      if (halt.off()) return
      free = await painterToFree(jobs[0].id, run)
      await db.update('characters', c.id, (cur) => ({ ...cur, referenceAssetId: opts.again ? id : (cur.referenceAssetId ?? id), updatedAt: Date.now() }))
      c = db.get('characters', c.id)!
    }
    // `missing` keeps the panels they already have: only the absent ones are made (none = nothing to paint).
    const absent = opts.missing && !portrait ? slotsFor(c.sheetDetail).map((s) => s.slot).filter((slot) => !live(c!.sheet[slot])) : undefined
    if (halt.off()) return
    const sheet = absent && !absent.length ? [] : await sheetJobs(c, run, absent, { editor: true, free })
    halt.track(sheet)
    if (!portrait) firstJobs(sheet)
    if (opts.voice && !hasVoice(c.voice) && !halt.off()) await designVoice(c, run, { llm: productionLlm(p) })
  } finally {
    run.done()
  }
}

/** The production's own painting model or Settings → Images → Director (`imageOf`), when one paints from words. */
function ownPainter(p: Production): { recipe: RecipeInfo; model?: string; choice: ImageChoice } | undefined {
  const img = imageOf(p)
  const recipe = img?.recipeId ? useGen.getState().recipes.find((r) => r.id === img.recipeId && r.available && !takesImages(r)) : undefined
  return recipe && img ? { recipe, model: typeof img.params?.model === 'string' ? img.params.model : undefined, choice: img } : undefined
}

/**
 * The model a sheet's first view is painted with: the production's own or Settings → Images → Director (`imageOf`),
 * else the plan's pick for the look, else the best installed.
 */
function painter(p: Production, run: FlowRun): { recipe?: RecipeInfo; model?: string; chosen: boolean } {
  const recipes = useGen.getState().recipes
  const own = ownPainter(p)
  if (own) return { recipe: own.recipe, model: own.model, chosen: true }
  const planned = run.image ? recipes.find((r) => r.id === run.image!.recipeId && r.available && !takesImages(r)) : undefined
  if (planned) return { recipe: planned, model: run.image?.model, chosen: false }
  return { recipe: pickTextImageRecipe(recipes), chosen: false }
}

/** A sheet's first view, painted from words with the production's model (exported for the picture checks' redos). */
export async function firstRequest(p: Production, ref: RefSheet, run: FlowRun, at: number): Promise<GenRequest> {
  const { recipe, model, chosen } = painter(p, run)
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  const fmt = promptFormat(recipe.id, model)
  const tagged = fmt.format === 'danbooru' || fmt.format === 'pony' || fmt.format === 'anima'
  const words = `${ref.name}. ${ref.description}`
  const tags = tagged ? await run.step('text', () => tagsFor(words, run.llm ?? productionLlm(p), ref.kind === 'location' ? 'a place' : 'an object')) : []
  const look = p.look || undefined
  const prompt =
    ref.kind === 'location'
      ? buildPrompt(fmt, {
          setting: `${ref.name}: ${ref.description || ref.name}`,
          settingTags: [...tags, 'scenery', 'no humans', 'wide shot'],
          camera: 'Wide establishing shot at eye level, the whole place in view',
          lighting: 'The light the place would have by day',
          style: look,
          extra: tagged ? undefined : 'Nobody in it — an empty scene, no people.'
        })
      : ref.kind === 'prop'
        ? buildPrompt(fmt, {
            action: tagged ? undefined : `${ref.name}: ${ref.description || ref.name}`,
            actionTags: tagged ? [...tags, 'no humans', 'object focus'] : undefined,
            camera: 'Reference shot of the whole object, centred, straight on from the front',
            setting: 'a plain light grey studio background',
            settingTags: ['simple background', 'grey background'],
            lighting: 'Soft even studio lighting, sharp focus, highly detailed',
            style: look,
            extra: tagged ? undefined : 'Nothing else in the picture — no people, no text.'
          })
        : buildPrompt(fmt, {
            action: tagged ? undefined : ref.description || p.logline,
            actionTags: tagged ? tags : undefined,
            camera: 'A key-art frame that sets the look of the whole production',
            style: [look, ref.name].filter(Boolean).join('. ')
          })
  const negative = [negativeFor(fmt), ref.kind === 'style' ? '' : NO_PEOPLE].filter(Boolean).join(', ')
  const req: GenRequest = {
    recipeId: recipe.id,
    params: { prompt, aspect: ref.kind === 'prop' ? '1:1' : p.aspect, productionRun: at, ...(model ? { model } : {}), ...(recipe.params.some((x) => x.key === 'negative') ? { negative } : {}) },
    label: `${ref.name} · ${viewsOf(ref.kind)[0].label}`,
    origin: { type: 'production', id: p.id, sub: `ref:${ref.id}:${firstView(ref.kind)}` }
  }
  const img = imageOf(p)
  return chosen && img ? withChoice(req, img) : req
}

/** `free`: the ComfyUI that painted `from`, unloaded before the editor runs. */
export function viewRequest(p: Production, ref: RefSheet, from: ID, view: { view: View; label: string; edit?: string }, at: number, free?: ID): GenRequest | undefined {
  const edit = pickEditRecipe()
  if (!edit || !view.edit) return undefined
  const img = edit.id === 'flux2-klein' ? 'image 1' : '<image1>'
  const what = ref.description ? ` This is ${ref.name}: ${ref.description.slice(0, 600)}` : ''
  const prompt =
    ref.kind === 'location'
      ? `Show the place in ${img} ${view.edit}.${what} Keep it exactly the same place — the same architecture, layout, materials, colours, era and art style as ${img}. Nobody in it: no people, no text.`
      : ref.kind === 'prop'
        ? `Show the same ${ref.name} from ${img} ${view.edit}.${what} Keep it exactly the same object — the same shape, proportions, materials, colours, markings and art style as ${img}. Plain light grey background, nothing else, no people, no text.`
        : `Show the world of ${img} ${view.edit}. Keep exactly the same art style, rendering, line work and colour handling as ${img}.`
  const params: Record<string, unknown> = { prompt, images: [from], aspect: ref.kind === 'prop' ? '1:1' : p.aspect, productionRun: at }
  if (edit.params.some((x) => x.key === 'sizeFrom')) params.sizeFrom = 'reference'
  if (ref.kind !== 'style' && edit.params.some((x) => x.key === 'negative')) params.negative = NO_PEOPLE
  return withEditSettings({ recipeId: edit.id, params, label: `${ref.name} · ${view.label}`, origin: { type: 'production', id: p.id, sub: `ref:${ref.id}:${view.view}` }, ...(free ? { free } : {}) })
}

async function paintViews(p: Production, ref: RefSheet, only: string[] | undefined, firstJobs: (jobs: GenJob[]) => void, halt: Halt): Promise<void> {
  const all = viewsOf(ref.kind)
  const want = all.filter((v) => !only?.length || only.includes(v.view))
  if (!want.length) throw new Error(`A ${ref.kind} sheet has the views ${all.map((v) => v.view).join(', ')}.`)
  const at = Date.now()
  const first = all[0]
  const intent = [ref.description || ref.name, p.look].filter(Boolean).join('. ')
  const own = ownPainter(p)
  const run = await startFlow(
    { kind: 'production-refs', label: `${p.title} · ${ref.name}`, prompt: intent, needs: { image: { intent, ...(own ? { recipeId: own.recipe.id, model: own.model } : {}) }, edit: { intent, count: want.length } } },
    { background: true }
  )
  try {
    await patchRef(p.id, ref.id, (r) => ({ ...r, pending: { jobs: {}, at }, error: undefined }))
    let base = live(ref.views[first.view])
    // The ComfyUI that painted the first view unloads its model before the editor makes the others from it.
    let free: ID | undefined
    if (!base || want.some((v) => v.view === first.view)) {
      const req = await firstRequest(p, ref, run, at)
      const [job] = await run.step('images', () => useGen.getState().submit(run.pin(req)))
      halt.track([job])
      firstJobs([job])
      await patchRef(p.id, ref.id, (r) => ({ ...r, pending: { jobs: { ...r.pending?.jobs, [first.view]: job.id }, at } }))
      const done = await waitForChain(job.id)
      if (halt.off()) return
      if (done.status !== 'done' || !done.outputs[0]) throw new Error(done.error ?? `The ${first.label.toLowerCase()} view didn't render`)
      base = done.outputs[0]
      free = await painterToFree(done.id, run)
    }
    const rest = want.filter((v) => v.view !== first.view)
    const jobs: GenJob[] = []
    for (const v of rest) {
      if (halt.off()) return
      const req = viewRequest(p, ref, base, v, at, free)
      if (!req) continue
      const [job] = await useGen.getState().submit(run.pin(req))
      halt.track([job])
      jobs.push(job)
    }
    if (rest.length && !jobs.length) throw new Error('The other views need an image editor (Qwen Image Edit or Flux 2 Klein).')
    if (jobs.length) {
      if (!want.some((v) => v.view === first.view)) firstJobs(jobs)
      const map = Object.fromEntries(rest.map((v, i) => [v.view, jobs[i]?.id]).filter(([, id]) => id))
      await patchRef(p.id, ref.id, (r) => ({ ...r, pending: !r.pending || r.pending.at === at ? { jobs: { ...r.pending?.jobs, ...map }, at } : r.pending }))
    } else await patchRef(p.id, ref.id, (r) => ({ ...r, pending: r.pending?.at === at && !Object.keys(r.pending.jobs).length ? undefined : r.pending }))
  } finally {
    run.done()
  }
}
