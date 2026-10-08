// App tools: characters — the user's saved people that stay on-model across pictures, clips and voices. Creating
// one can also make what Character Studio and story characters make: a portrait in the image model's own prompt
// format, the character sheet (angles the scene tools pick references from) and a designed voice
// (`./character-util.ts`), all under one automation plan.
import { nanoid } from 'nanoid'
import { AudioLines, Contact, ExternalLink, ImagePlus, LayoutGrid, Trash2, UserRoundPen, UserRoundPlus, Users } from 'lucide-react'
import type { Character, GenJob, ID, SheetSlot } from '@shared/types'
import { errorText } from '@/lib/api'
import { SHEET_SLOTS, slotsFor } from '@/lib/characters'
import { db, loadCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { storyOriginLabel } from '@/features/stories/engine/story-characters'
import { navigateApp } from '../app-nav'
import { asset, assetInfo, bool, confirmed, fail, findCharacter, followJobs, list, num, ok, renderResult, shouldWait, str, toolFlow, WAIT_PARAM } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { cantRender, characterNeeds, designVoice, directorWorkflow, ensureCharacterData, outputOf, painterToFree, portraitJobs, renderReady, sheetJobs, voiceKind } from './character-util'
import { clipText } from './story-util'

const SLOT_IDS = SHEET_SLOTS.map((s) => s.slot)

function notFound(ref: unknown): ReturnType<typeof fail> {
  const name = str(ref).trim()
  return fail(name ? `No saved character matches “${name}”. list_characters shows them.` : 'Say which character (name or id).')
}

/** Does this chat ask before generating (and the user hasn't agreed to this call)? */
function asksFirst(ctx: AppToolContext, args: Record<string, unknown>): boolean {
  return !!ctx.chatId && !!db.get('chats', ctx.chatId)?.askBeforeGenerating && args.approved !== true
}

const sheetCount = (c: Character): string => {
  const slots = slotsFor(c.sheetDetail)
  return `${slots.filter((s) => c.sheet[s.slot]).length}/${slots.length}`
}

function summary(c: Character, brief: boolean): Record<string, unknown> {
  const story = c.fromStory ? storyOriginLabel(c)?.title : undefined
  if (brief) return { id: c.id, name: c.name, ...(story ? { story } : {}) }
  return {
    id: c.id,
    name: c.name,
    appearance: clipText(c.appearance, 140) || undefined,
    portrait: !!c.referenceAssetId,
    sheet: sheetCount(c),
    voice: voiceKind(c),
    locked: c.locked || undefined,
    ...(story ? { story } : {})
  }
}

// ─── read ────────────────────────────────────────────────────────────────────

const listCharacters: AppTool = {
  spec: {
    name: 'list_characters',
    group: 'characters',
    core: true,
    description: 'List saved characters: name, look, whether they have a portrait, how much of their sheet is rendered, their voice. Characters a story made are marked with that story.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words in the name, look or description.' },
        include_story: { type: 'boolean', description: 'Include characters stories made from their cards (default yes).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 40.' }
      }
    }
  },
  ui: { running: 'Looking at characters', done: 'Looked at characters', icon: Users, detail: 'query' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    const q = str(args.query).trim().toLowerCase()
    const all = db
      .all('characters')
      .filter((c) => (bool(args.include_story, true) || !c.fromStory) && (!q || [c.name, c.appearance, c.description, ...c.tags].join(' ').toLowerCase().includes(q)))
      // The user's own first, then story characters grouped by their story.
      .sort((a, b) => Number(!!a.fromStory) - Number(!!b.fromStory) || (a.fromStory?.title ?? '').localeCompare(b.fromStory?.title ?? '') || b.updatedAt - a.updatedAt)
    const limit = num(args.limit, 1, 100, 40)
    return ok({ characters: all.slice(0, limit).map((c) => summary(c, !!ctx.voice)), total: all.length })
  }
}

const getCharacter: AppTool = {
  spec: {
    name: 'get_character',
    group: 'characters',
    description: 'Everything about a saved character: look, personality, portrait, which sheet panels exist, their voice, the story that made them and the stories they are in.',
    parameters: { type: 'object', properties: { character: { type: 'string', description: 'Name or id.' } }, required: ['character'] }
  },
  ui: { running: 'Reading a character', done: 'Read a character', icon: Contact, detail: 'character' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    const c = findCharacter(args.character)
    if (!c) return notFound(args.character)
    const slots = slotsFor(c.sheetDetail)
    const inStories = [
      ...db.all('adventures').filter((a) => a.player.characterId === c.id || a.cards.some((x) => x.characterId === c.id)).map((a) => ({ id: a.id, kind: 'adventure', title: a.title, as: a.player.characterId === c.id ? 'player' : 'cast' })),
      ...db.all('scenarios').filter((s) => s.cards.some((x) => x.characterId === c.id)).map((s) => ({ id: s.id, kind: 'scenario', title: s.title, as: 'cast' }))
    ].slice(0, 20)
    const origin = c.fromStory ? storyOriginLabel(c) : undefined
    return ok(
      {
        id: c.id,
        name: c.name,
        appearance: c.appearance || undefined,
        personality: clipText(c.description, ctx.voice ? 300 : 1200) || undefined,
        tags: c.appearanceTags?.length ? c.appearanceTags : undefined,
        portrait: c.referenceAssetId ? assetInfo(c.referenceAssetId) : undefined,
        sheet: { detail: c.sheetDetail, have: slots.filter((s) => c.sheet[s.slot]).map((s) => s.slot), missing: slots.filter((s) => !c.sheet[s.slot]).map((s) => s.slot) },
        locked: c.locked,
        voice: c.voice ? { kind: voiceKind(c), design: c.voice.design, sample: c.voice.sampleAssetId ? assetInfo(c.voice.sampleAssetId) : undefined } : undefined,
        fromStory: origin ? { title: origin.title, adventureId: c.fromStory?.adventureId, scenarioId: c.fromStory?.scenarioId } : undefined,
        inStories: inStories.length ? inStories : undefined
      },
      { assets: c.referenceAssetId ? [c.referenceAssetId] : undefined }
    )
  }
}

// ─── make ────────────────────────────────────────────────────────────────────

interface Want {
  portrait: boolean
  sheet: boolean
  voice: boolean
  style?: string
  voiceDescription?: string
  voiceLine?: string
}

interface Made {
  portrait?: ID
  sheetJobs: ID[]
  voice?: ID
  jobIds: ID[]
  errors: string[]
}

/**
 * Portrait → sheet, and the voice alongside, under one plan. `onStart` fires once the first render is queued (or
 * the voice design begins), for callers that don't wait. Never throws: failures are collected in `made.errors`.
 */
async function make(c: Character, want: Want, ctx: AppToolContext, made: Made, onStart: () => void): Promise<Made> {
  const track = (jobs: GenJob[]): void => {
    made.jobIds.push(...jobs.map((j) => j.id))
    ctx.onJobs?.([...made.jobIds])
    onStart()
  }
  // In a Director chat: the Director's model paints the portrait, it unloads, the image editor makes the sheet.
  const director = directorWorkflow(ctx)
  const run = await toolFlow(ctx, characterNeeds(c, want, director), [c.appearance || c.description || c.name, want.style].filter(Boolean).join('. '), 'Character')
  try {
    const look = async (): Promise<void> => {
      let free: ID | undefined
      if (want.portrait) {
        const jobs = await portraitJobs(c, run, { style: want.style, llm: ctx.llm, choice: director?.choice })
        if (!jobs[0]) throw new Error('The portrait wasn’t queued')
        track(jobs)
        const id = await outputOf(jobs[0].id)
        if (director) free = await painterToFree(jobs[0].id, run)
        await db.update('characters', c.id, (cur) => ({ ...cur, referenceAssetId: id, updatedAt: Date.now() }))
        made.portrait = id
      }
      if (want.sheet) {
        const jobs = await sheetJobs(db.get('characters', c.id) ?? c, run, undefined, { editor: !!director, free })
        made.sheetJobs = jobs.map((j) => j.id)
        track(jobs)
      }
    }
    const voice = async (): Promise<void> => {
      if (!want.voice) return
      made.voice = (await designVoice(db.get('characters', c.id) ?? c, run, { description: want.voiceDescription, line: want.voiceLine, llm: ctx.llm, onStart })).id
    }
    const results = await Promise.allSettled([look(), voice()])
    for (const r of results) if (r.status === 'rejected') made.errors.push(errorText(r.reason))
  } finally {
    run.done()
  }
  return made
}

/** Run `make`, waiting for the portrait and voice (wait) or only until the first thing started (not waiting). */
async function makeAndReport(c: Character, want: Want, args: Record<string, unknown>, ctx: AppToolContext): Promise<{ made: Made; waited: boolean }> {
  const made: Made = { sheetJobs: [], jobIds: [], errors: [] }
  let begun: () => void = () => {}
  const started = new Promise<void>((r) => (begun = r))
  const job = make(c, want, ctx, made, begun)
  if (shouldWait(args, ctx)) return { made: await job, waited: true }
  // Finished (or failed) before anything started: report it as it is.
  if (await Promise.race([started.then(() => false), job.then(() => true)])) return { made, waited: true }
  void job.then((m) => {
    if (m.errors.length) toast.error(`${c.name}: not everything was made`, m.errors[0])
  })
  return { made, waited: false }
}

function madeResult(c: Character, made: Made, waited: boolean, extra: Record<string, unknown> = {}): ReturnType<typeof ok> {
  const assets = [made.portrait, made.voice].filter((x): x is ID => !!x)
  return ok(
    {
      id: c.id,
      name: c.name,
      ...extra,
      ...(waited
        ? {
            portrait: made.portrait ? assetInfo(made.portrait) : undefined,
            sheet: made.sheetJobs.length ? `${made.sheetJobs.length} panels rendering — they fill in on the character as they finish` : undefined,
            voice: made.voice ? assetInfo(made.voice) : undefined
          }
        : {
            status: made.jobIds.length || !made.errors.length ? 'rendering' : 'failed',
            note: [extra.note, 'The rest finishes in the background; list_characters shows progress.'].filter(Boolean).join(' ')
          }),
      errors: made.errors.length ? made.errors : undefined
    },
    { assets: assets.length ? assets : undefined, jobIds: made.jobIds.length ? made.jobIds : undefined }
  )
}

const createCharacter: AppTool = {
  spec: {
    name: 'create_character',
    group: 'characters',
    core: true,
    generative: true,
    description:
      'Create a saved character that stays consistent in pictures, clips and voices. By default it also paints a portrait from `appearance` (unless you give a reference image) and renders their character sheet (the angles scenes use) when image models can run; `voice_description` (or voice: true) also designs their voice.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string', description: 'Personality, role, backstory.' },
        appearance: { type: 'string', description: 'Concise visual description used in prompts (age, build, face, hair, outfit, marks).' },
        reference_asset_id: { type: 'string', description: 'An image asset of them to use as the reference instead of a painted portrait.' },
        style: { type: 'string', description: 'Art style for the portrait (e.g. "anime", "photo", "oil painting") — also picks the image model family.' },
        voice_description: { type: 'string', description: 'How they sound (gender, age, pitch, accent, manner).' },
        voice_line: { type: 'string', description: 'A line in character for the voice sample.' },
        portrait: { type: 'boolean', description: 'Paint a portrait (default: yes without a reference image).' },
        sheet: { type: 'boolean', description: 'Render the character sheet (default: yes when an edit model is available).' },
        sheet_detail: { type: 'string', enum: ['compact', 'studio'], description: 'compact = 9 angles (default), studio = angles + expressions + lighting.' },
        voice: { type: 'boolean', description: 'Design a voice (default: yes when voice_description is given).' },
        ...WAIT_PARAM
      },
      required: ['name']
    }
  },
  ui: { running: 'Creating a character', done: 'Created a character', icon: UserRoundPlus, detail: 'name' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    const name = str(args.name).trim()
    if (!name) return fail('A character needs a name.')
    const refId = str(args.reference_asset_id).trim()
    const ref = refId ? asset(refId) : undefined
    if (refId && ref?.kind !== 'image') return fail('reference_asset_id must be an image in the library.')
    const now = Date.now()
    const voiceDescription = str(args.voice_description).trim()
    const c: Character = {
      id: nanoid(10),
      name,
      description: str(args.description).trim(),
      appearance: str(args.appearance).trim(),
      createdAt: now,
      updatedAt: now,
      projectId: ctx.projectId,
      referenceAssetId: ref?.id,
      sheet: {},
      sheetDetail: str(args.sheet_detail) === 'studio' ? 'studio' : 'compact',
      locked: false,
      voice: voiceDescription ? { design: voiceDescription } : undefined,
      tags: []
    }
    await db.put('characters', c)
    // The picked reference belongs to them now (it shows under their generations).
    if (ref && !ref.characterIds?.includes(c.id)) void db.patch('assets', ref.id, { characterIds: [...(ref.characterIds ?? []), c.id] }).catch(() => {})
    // Defaults: a portrait without a reference, then the sheet, when the models can run; asked-for renders that
    // can't start are left out with the reason (nothing is planned for them).
    const ready = renderReady()
    const notes: string[] = []
    let portrait = !ref && bool(args.portrait, !!(c.appearance || c.description) && ready.portrait)
    const noPortrait = portrait ? cantRender(c, 'portrait') : undefined
    if (noPortrait) {
      portrait = false
      notes.push(`No portrait: ${noPortrait}`)
    }
    let sheet = (!!ref || portrait) && bool(args.sheet, ready.sheet)
    const noSheet = sheet ? cantRender({ ...c, referenceAssetId: ref?.id ?? 'portrait' }, 'sheet') : undefined
    if (noSheet) {
      sheet = false
      notes.push(`No sheet: ${noSheet}`)
    }
    const want: Want = {
      portrait,
      sheet,
      voice: bool(args.voice, !!voiceDescription),
      style: str(args.style).trim() || undefined,
      voiceDescription: voiceDescription || undefined,
      voiceLine: str(args.voice_line).trim() || undefined
    }
    const note = notes.join(' ') || undefined
    if (!want.portrait && !want.sheet && !want.voice) {
      const declined = args.portrait === false || args.sheet === false
      return ok({ id: c.id, name, note: note ?? (declined || ready.portrait || ref ? 'Created. Make their portrait / sheet with generate_character_portrait / generate_character_sheet.' : 'Created. Image models aren’t available right now (ComfyUI), so no portrait or sheet was made.') })
    }
    const { made, waited } = await makeAndReport(c, want, args, ctx)
    return madeResult(db.get('characters', c.id) ?? c, made, waited, { made: [want.portrait && 'portrait', want.sheet && 'sheet', want.voice && 'voice'].filter(Boolean), note })
  }
}

const updateCharacter: AppTool = {
  spec: {
    name: 'update_character',
    group: 'characters',
    description: 'Change a saved character’s name, look, personality, reference picture, voice description or sheet settings. Only the fields given change. rerender_sheet renders the whole sheet again from the (new) reference.',
    parameters: {
      type: 'object',
      properties: {
        character: { type: 'string', description: 'Name or id.' },
        name: { type: 'string' },
        description: { type: 'string', description: 'Personality, role, backstory.' },
        appearance: { type: 'string' },
        reference_asset_id: { type: 'string', description: 'An image asset to use as their reference (portrait).' },
        voice_description: { type: 'string', description: 'How they sound — make_character_voice turns it into a voice sample.' },
        sheet_detail: { type: 'string', enum: ['compact', 'studio'] },
        locked: { type: 'boolean', description: 'Lock the character once the sheet looks right.' },
        rerender_sheet: { type: 'boolean' }
      },
      required: ['character']
    }
  },
  ui: { running: 'Updating a character', done: 'Updated a character', icon: UserRoundPen, detail: 'character' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    const c = findCharacter(args.character)
    if (!c) return notFound(args.character)
    const patch: Partial<Character> = {}
    if (str(args.name).trim()) patch.name = str(args.name).trim()
    if (args.description !== undefined) patch.description = str(args.description).trim()
    if (args.appearance !== undefined) {
      patch.appearance = str(args.appearance).trim()
      // Their tags were read from the old look.
      if (patch.appearance !== c.appearance) patch.appearanceTags = undefined
    }
    if (str(args.reference_asset_id).trim()) {
      const ref = asset(args.reference_asset_id)
      if (ref?.kind !== 'image') return fail('reference_asset_id must be an image in the library.')
      patch.referenceAssetId = ref.id
    }
    if (args.voice_description !== undefined) patch.voice = { ...(c.voice ?? {}), design: str(args.voice_description).trim() || undefined }
    if (args.sheet_detail === 'compact' || args.sheet_detail === 'studio') patch.sheetDetail = args.sheet_detail
    if (typeof args.locked === 'boolean' || args.locked === 'true' || args.locked === 'false') patch.locked = bool(args.locked)
    const rerender = bool(args.rerender_sheet)
    if (!Object.keys(patch).length && !rerender) return fail('Nothing to change — pass the fields to update.')
    if (Object.keys(patch).length) await db.patch('characters', c.id, { ...patch, updatedAt: Date.now() })
    const cur = db.get('characters', c.id) ?? { ...c, ...patch }
    if (!rerender) return ok({ character: summary(cur, !!ctx.voice), changed: Object.keys(patch) })
    if (asksFirst(ctx, args)) return ok({ character: summary(cur, true), changed: Object.keys(patch), note: 'This chat asks before generating — ask the user, then call generate_character_sheet.' })
    const director = directorWorkflow(ctx)
    const why = cantRender(cur, 'sheet', director)
    if (why) return fail(`Saved the changes, but the sheet can’t render: ${why}`)
    const run = await toolFlow(ctx, characterNeeds(cur, { sheet: true }, director), cur.appearance || cur.name, 'Character sheet')
    try {
      const jobs = await sheetJobs(cur, run, undefined, { editor: !!director })
      ctx.onJobs?.(jobs.map((j) => j.id))
      return ok({ character: summary(cur, true), changed: Object.keys(patch), sheet: `${jobs.length} panels rendering` }, { jobIds: jobs.map((j) => j.id) })
    } catch (err) {
      return fail(`Saved the changes, but the sheet didn’t start: ${errorText(err)}`)
    } finally {
      run.done()
    }
  }
}

const generatePortrait: AppTool = {
  spec: {
    name: 'generate_character_portrait',
    group: 'characters',
    generative: true,
    description: 'Paint a new portrait of a saved character from their appearance (upper body, plain background) and make it their reference picture. then_sheet re-renders the sheet from it. To change their look, update_character first.',
    parameters: {
      type: 'object',
      properties: {
        character: { type: 'string', description: 'Name or id.' },
        style: { type: 'string', description: 'Art style (e.g. "anime", "photo") — also picks the image model family.' },
        extra: { type: 'string', description: 'Extra words for the prompt (pose, expression, outfit detail).' },
        count: { type: 'integer', minimum: 1, maximum: 4, description: 'Variations (default 1); the first becomes the reference.' },
        set_reference: { type: 'boolean', description: 'Make it their reference picture (default yes).' },
        then_sheet: { type: 'boolean', description: 'Render the character sheet from the new portrait (default no).' },
        ...WAIT_PARAM
      },
      required: ['character']
    }
  },
  ui: { running: 'Painting a portrait', done: 'Painted a portrait', icon: ImagePlus, detail: 'character' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    const c = findCharacter(args.character)
    if (!c) return notFound(args.character)
    const setRef = bool(args.set_reference, true)
    const thenSheet = setRef && bool(args.then_sheet)
    const count = num(args.count, 1, 4, 1)
    const style = str(args.style).trim() || undefined
    const why = cantRender(c, 'portrait')
    if (why) return fail(why)
    const director = directorWorkflow(ctx)
    const run = await toolFlow(ctx, characterNeeds(c, { portrait: true, sheet: thenSheet, count, style }, director), [c.appearance || c.name, style].filter(Boolean).join('. '), 'Portrait')
    let jobs: GenJob[]
    try {
      jobs = await portraitJobs(c, run, { style, extra: str(args.extra), count, llm: ctx.llm, choice: director?.choice })
    } catch (err) {
      run.done()
      return fail(errorText(err))
    }
    // When the portrait is in: their reference, then (optionally) the sheet from it — also when this call doesn't wait.
    const after = (async (): Promise<{ sheet: ID[]; error?: string }> => {
      try {
        const first = await outputOf(jobs[0].id)
        if (!setRef) return { sheet: [] }
        await db.update('characters', c.id, (cur) => ({ ...cur, referenceAssetId: first, updatedAt: Date.now() }))
        if (!thenSheet) return { sheet: [] }
        const free = director ? await painterToFree(jobs[0].id, run) : undefined
        const sheet = await sheetJobs(db.get('characters', c.id) ?? c, run, undefined, { editor: !!director, free })
        return { sheet: sheet.map((j) => j.id) }
      } catch (err) {
        return { sheet: [], error: errorText(err) }
      } finally {
        run.done()
      }
    })()
    const r = await followJobs(jobs, ctx, { wait: shouldWait(args, ctx) })
    if (r.waiting) {
      void after.then((a) => a.error && toast.error(`${c.name}’s portrait`, a.error))
      return renderResult(r, { character: c.id })
    }
    const a = await after
    if (a.sheet.length) ctx.onJobs?.([...r.jobIds, ...a.sheet])
    return renderResult({ ...r, jobIds: [...r.jobIds, ...a.sheet] }, { character: c.id, reference: setRef && r.assets[0] ? r.assets[0] : undefined, sheet: a.sheet.length ? `${a.sheet.length} panels rendering` : undefined, note: a.error })
  }
}

const generateSheet: AppTool = {
  spec: {
    name: 'generate_character_sheet',
    group: 'characters',
    generative: true,
    description: 'Render a saved character’s sheet panels (angles, and for studio detail expressions and lighting) from their reference picture with the model chosen for sheets (Settings → Images: an edit model, or any model that paints each panel for the image editor to match). Default: the missing panels, or all when every panel exists.',
    parameters: {
      type: 'object',
      properties: {
        character: { type: 'string', description: 'Name or id.' },
        detail: { type: 'string', enum: ['compact', 'studio'], description: 'compact = 9 angles, studio = + expressions and lighting.' },
        slots: { type: 'array', items: { type: 'string', enum: SLOT_IDS }, description: 'Only these panels.' },
        redo_all: { type: 'boolean', description: 'Render every panel again.' },
        ...WAIT_PARAM
      },
      required: ['character']
    }
  },
  ui: { running: 'Rendering a character sheet', done: 'Rendered a character sheet', icon: LayoutGrid, detail: 'character' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    let c = findCharacter(args.character)
    if (!c) return notFound(args.character)
    if ((args.detail === 'compact' || args.detail === 'studio') && args.detail !== c.sheetDetail) {
      await db.patch('characters', c.id, { sheetDetail: args.detail, updatedAt: Date.now() })
      c = db.get('characters', c.id) ?? { ...c, sheetDetail: args.detail }
    }
    const asked = list(args.slots).filter((s): s is SheetSlot => (SLOT_IDS as string[]).includes(s))
    const missing = slotsFor(c.sheetDetail).filter((s) => !c.sheet[s.slot]).map((s) => s.slot)
    const only = asked.length ? asked : bool(args.redo_all) ? undefined : missing.length ? missing : undefined
    const director = directorWorkflow(ctx)
    const why = cantRender(c, 'sheet', director)
    if (why) return fail(why)
    const run = await toolFlow(ctx, characterNeeds(c, { sheet: true }, director), c.appearance || c.name, 'Character sheet')
    try {
      const jobs = await sheetJobs(c, run, only, { editor: !!director })
      return renderResult(await followJobs(jobs, ctx, { wait: shouldWait(args, ctx) }), { character: c.id, panels: jobs.length })
    } catch (err) {
      return fail(errorText(err))
    } finally {
      run.done()
    }
  }
}

const makeVoice: AppTool = {
  spec: {
    name: 'make_character_voice',
    group: 'characters',
    generative: true,
    description: 'Design a voice for a saved character (local voice design) and make it theirs — narration, dialogue and clips speak with it. Uses `description`, else their saved voice description, else one written from who they are.',
    parameters: {
      type: 'object',
      properties: {
        character: { type: 'string', description: 'Name or id.' },
        description: { type: 'string', description: 'How they sound: gender, age, pitch and timbre, accent, pace and manner.' },
        line: { type: 'string', description: 'What the sample says (a line in character).' },
        ...WAIT_PARAM
      },
      required: ['character']
    }
  },
  ui: { running: 'Designing a voice', done: 'Designed a voice', icon: AudioLines, detail: 'character' },
  run: async (args, ctx) => {
    await ensureCharacterData()
    const c = findCharacter(args.character)
    if (!c) return notFound(args.character)
    const want: Want = { portrait: false, sheet: false, voice: true, voiceDescription: str(args.description).trim() || undefined, voiceLine: str(args.line).trim() || undefined }
    const { made, waited } = await makeAndReport(c, want, args, ctx)
    if (waited && !made.voice) return fail(made.errors[0] ?? 'No voice was made.')
    const cur = db.get('characters', c.id) ?? c
    return waited ? ok({ id: c.id, name: c.name, voice: made.voice ? assetInfo(made.voice) : undefined, design: cur.voice?.design }, { assets: made.voice ? [made.voice] : undefined }) : madeResult(cur, made, false)
  }
}

// ─── open / delete ───────────────────────────────────────────────────────────

const openCharacter: AppTool = {
  spec: {
    name: 'open_character',
    group: 'characters',
    description: 'Show a character’s page (sheet, voice, generations). Without `character`, the Characters page; studio: true opens Character Studio.',
    parameters: { type: 'object', properties: { character: { type: 'string', description: 'Name or id.' }, studio: { type: 'boolean' } } }
  },
  ui: { running: 'Opening a character', done: 'Opened a character', icon: ExternalLink, detail: 'character' },
  run: async (args) => {
    await ensureCharacterData()
    let path = bool(args.studio) ? '/characters/studio' : '/characters'
    if (str(args.character).trim() && !bool(args.studio)) {
      const c = findCharacter(args.character)
      if (!c) return notFound(args.character)
      path = `/characters/${c.id}`
    }
    return navigateApp(path) ? ok({ opened: path }) : fail('No Stitch window is showing to open it in.')
  }
}

const deleteCharacter: AppTool = {
  spec: {
    name: 'delete_character',
    group: 'characters',
    destructive: true,
    description: 'Delete a saved character (as Characters → Delete character does). Their pictures and voice samples stay in the library; story cards that named them stay as plain cards.',
    parameters: { type: 'object', properties: { character: { type: 'string', description: 'Name or id.' } }, required: ['character'] }
  },
  ui: { running: 'Deleting a character', done: 'Deleted a character', icon: Trash2, detail: 'character' },
  run: async (args) => {
    await ensureCharacterData()
    const c = findCharacter(args.character)
    if (!c) return notFound(args.character)
    await db.remove('characters', c.id)
    const { unlinkCharacterCards } = await import('@/features/stories/engine/story-characters')
    await unlinkCharacterCards(c.id)
    return ok({ deleted: { id: c.id, name: c.name } })
  }
}

// ─── Character Studio workflows ──────────────────────────────────────────────

async function ensureFlows(): Promise<void> {
  await ensureCharacterData()
  await loadCollection('flows').catch(() => {})
}

async function studioModules(): Promise<{
  run: typeof import('@/features/characters/studio/run')
  graph: typeof import('@/features/characters/studio/graph')
  templates: typeof import('@/features/characters/studio/templates')
}> {
  const [run, graph, templates] = await Promise.all([import('@/features/characters/studio/run'), import('@/features/characters/studio/graph'), import('@/features/characters/studio/templates')])
  return { run, graph, templates }
}

function findFlow(ref: unknown): import('@shared/types').CharacterFlow | undefined {
  const r = str(ref).trim()
  if (!r) return undefined
  const all = db.all('flows')
  const n = r.toLowerCase()
  return db.get('flows', r) ?? all.find((f) => f.name.toLowerCase() === n) ?? all.find((f) => f.name.toLowerCase().includes(n))
}

/** A node's settings for the model: plain values only (results show as counts). */
function nodeData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(data)) {
    if (k === 'pending' || k === 'pendingSig' || k === 'sig') continue
    if (Array.isArray(v)) out[k] = v.length > 6 ? `${v.length} items` : v
    else if (typeof v === 'string') out[k] = v.length > 200 ? `${v.slice(0, 199)}…` : v
    else out[k] = v
  }
  return out
}

const characterWorkflow: AppTool = {
  spec: {
    name: 'character_workflow',
    group: 'characters',
    description:
      'Character Studio workflows (node canvases: Idea → Portrait → Character → Voice / Sheet, references, models, LoRAs, edits): list, get (nodes with their settings and what feeds them), create (from a template: idea, loras, photo, outfits, blank), set (a node’s settings, e.g. the Idea node’s concept / name, a Portrait’s prompt or count, a Model’s checkpoint), expand_idea (the text model fills in an Idea node), open, delete (asks first). run_character_workflow renders it.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create', 'set', 'expand_idea', 'open', 'delete'] },
        workflow: { type: 'string', description: 'Name or id.' },
        template: { type: 'string', enum: ['idea', 'loras', 'photo', 'outfits', 'blank'] },
        name: { type: 'string' },
        node: { type: 'string', description: 'set / expand_idea: node id (get lists them).' },
        values: { type: 'object', description: 'set: settings to change on the node.' },
        confirm: { type: 'boolean' }
      },
      required: ['action']
    }
  },
  ui: { running: 'Working in Character Studio', done: 'Worked in Character Studio', icon: LayoutGrid, detail: 'action' },
  async run(args, ctx) {
    await ensureFlows()
    const action = str(args.action)
    const { run, graph, templates } = await studioModules()
    if (action === 'list') return ok({ workflows: db.all('flows').sort((a, b) => b.updatedAt - a.updatedAt).map((f) => ({ id: f.id, name: f.name, nodes: f.nodes.length, ...(f.template ? { template: f.template } : {}) })), templates: templates.TEMPLATES.map((t) => ({ id: t.id, name: t.name, about: t.blurb })) })
    if (action === 'create') {
      const f = await templates.createFlow(str(args.template) || 'idea', str(args.name).trim() || undefined)
      return ok({ id: f.id, name: f.name, nodes: f.nodes.map((n) => ({ id: n.id, kind: n.kind })) })
    }
    const f = findFlow(args.workflow)
    if (!f) return fail(`No workflow "${str(args.workflow)}".`)
    switch (action) {
      case 'get': {
        const runs = run.useRuns.getState().nodes
        return ok({
          id: f.id,
          name: f.name,
          nodes: f.nodes.map((n) => ({
            id: n.id,
            kind: n.kind,
            title: graph.SPECS[n.kind].title,
            settings: nodeData(n.data),
            inputs: f.edges.filter((e) => e.to === n.id).map((e) => `${e.toPort} ← ${f.nodes.find((x) => x.id === e.from)?.kind ?? e.from}.${e.fromPort}`),
            ...(runs[n.id] ? { run: runs[n.id]!.status } : {})
          }))
        })
      }
      case 'set': {
        const node = f.nodes.find((n) => n.id === str(args.node))
        if (!node) return fail(`No node "${str(args.node)}" (${f.nodes.map((n) => `${n.id}: ${n.kind}`).join(', ')}).`)
        const values = (args.values && typeof args.values === 'object' ? args.values : {}) as Record<string, unknown>
        if (!Object.keys(values).length) return fail('set needs values.')
        await run.patchNode(f.id, node.id, values)
        return ok({ node: node.id, settings: nodeData({ ...node.data, ...values }) })
      }
      case 'expand_idea': {
        const node = f.nodes.find((n) => n.id === str(args.node)) ?? f.nodes.find((n) => n.kind === 'idea')
        if (!node) return fail('This workflow has no Idea node.')
        await run.expandIdea(f.id, node.id)
        return ok({ node: node.id, settings: nodeData(db.get('flows', f.id)?.nodes.find((n) => n.id === node.id)?.data ?? {}) })
      }
      case 'open': {
        // The studio opens the workflow it remembers (`Studio.tsx` LAST); remount it when it's already showing.
        try {
          localStorage.setItem('stitch.studio.flow', f.id)
        } catch {
          /* storage unavailable: it opens the last one */
        }
        const { useAppLocation } = await import('../app-nav')
        if (useAppLocation.getState().path === '/characters/studio') {
          navigateApp('/characters')
          await new Promise((r) => setTimeout(r, 60))
        }
        return navigateApp('/characters/studio') ? ok({ opened: f.name }) : fail('No Stitch window is showing pages.')
      }
      case 'delete':
        if (!confirmed(args, ctx, 'unsafe')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Deleting the workflow ${f.name} (characters it made stay). Ask the user; call again with confirm: true after a yes.` }) }
        await db.remove('flows', f.id)
        return ok({ deleted: f.name })
    }
    return fail('Unknown action.')
  }
}

const runCharacterWorkflow: AppTool = {
  spec: {
    name: 'run_character_workflow',
    group: 'characters',
    generative: true,
    description: 'Run a Character Studio workflow (every step whose result is out of date, or all with force), or one node. Renders run in the background; the models are placed by the automation planner (it may ask on screen before unloading the user’s own models).',
    parameters: { type: 'object', properties: { workflow: { type: 'string' }, node: { type: 'string', description: 'Only this node.' }, force: { type: 'boolean' } }, required: ['workflow'] }
  },
  ui: { running: 'Running a workflow', done: 'Ran a workflow', icon: LayoutGrid, detail: 'workflow' },
  async run(args) {
    await ensureFlows()
    const { run } = await studioModules()
    const f = findFlow(args.workflow)
    if (!f) return fail(`No workflow "${str(args.workflow)}".`)
    const node = str(args.node) ? f.nodes.find((n) => n.id === str(args.node)) : undefined
    if (str(args.node) && !node) return fail(`No node "${str(args.node)}".`)
    const p = node ? run.runNode(f.id, node.id) : run.runFlow(f.id, { force: bool(args.force) })
    p.catch((err) => toast.error('The workflow stopped', errorText(err)))
    return ok({ workflow: f.name, running: node ? node.id : 'all steps that need it', note: 'It runs in the background; character_workflow get shows each node’s state.' })
  }
}

export const tools: AppTool[] = [listCharacters, getCharacter, createCharacter, updateCharacter, generatePortrait, generateSheet, makeVoice, openCharacter, deleteCharacter, characterWorkflow, runCharacterWorkflow]

export function guide(): string {
  return [
    '- Characters stay on-model through their reference picture and sheet: create_character paints a portrait and renders the sheet by default; then pass their names to picture and clip tools (`characters`).',
    '- A sheet needs a reference first (a portrait or reference_asset_id). A new look = update_character (appearance) → generate_character_portrait with then_sheet.'
  ].join('\n')
}
