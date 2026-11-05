// App tools: stories — scenarios (the template: premise, plot, story cards, opening) and adventures (one
// playthrough). Writing a scenario from an idea runs the composer's generator (`features/stories/composer/ai.ts`);
// starting and playing run the story engine without the play screen (`./story-util.ts`); See / Animate / Narrate
// are the play screen's own (`engine/media.ts`, each under the story's automation plan).
import { nanoid } from 'nanoid'
import { BookOpen, BookPlus, Clapperboard, ExternalLink, EyeOff, Feather, Library, Play, SquarePen, StickyNote, Trash2 } from 'lucide-react'
import type { Adventure, GenJob, ID, Scenario, StoryAction, StoryCard, StoryCardType } from '@shared/types'
import { errorText, parseJsonLoose } from '@/lib/api'
import { pickTextImageRecipe } from '@/lib/characters'
import { isFlowCanceled, passthroughRun, startFlow } from '@/lib/flows'
import { defaultLlm } from '@/lib/llm'
import { timeAgo } from '@/lib/utils'
import { db } from '@/stores/db'
import { hasRecipeKind, useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast, useToasts } from '@/stores/toast'
import { generateDraft, isAborted, type OpeningPref } from '@/features/stories/composer/ai'
import { draftToScenario, emptyDraft, toCardDraft, type CardDraft } from '@/features/stories/composer/draft'
import { action as makeAction, deleteScenarioTree, scenarioTexts } from '@/features/stories/engine/adventure'
import { addToCast, castTriggers, detachIfEdited } from '@/features/stories/engine/cast'
import { generateCover } from '@/features/stories/engine/cover'
import { characterFor } from '@/features/stories/engine/director'
import { CARD_TYPES, LIMITS, newCard } from '@/features/stories/engine/defaults'
import { storyModel } from '@/features/stories/engine/llm'
import { animateAction, narrateAction, seeAction } from '@/features/stories/engine/media'
import { clipRecipe, clipsRunnable } from '@/lib/characters'
import { findPrompts, promptLabel } from '@/features/stories/engine/placeholders'
import { playerLabel } from '@/features/stories/engine/player'
import { isAiAction, playerLine } from '@/features/stories/engine/text'
import { storyThinking } from '@/features/stories/engine/thinking'
import { turnThinking } from '@/features/stories/engine/turn'
import { textSig } from '@shared/story-text'
import { storyNsfw } from '@/components/nsfw'
import { navigateApp } from '../app-nav'
import { assetInfo, bool, fail, failed, findCharacter, findCharacters, followJobs, list, num, ok, renderResult, shouldWait, str, WAIT_PARAM } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { awaitingSetup, clipText, ensureStoryData, findStory, playTurn, startStory, turnCount, type StoryHit, type TurnMode } from './story-util'

const CARD_TYPE_IDS = CARD_TYPES.map((t) => t.value)
const collectionOf = (hit: StoryHit): 'scenarios' | 'adventures' => (hit.kind === 'scenario' ? 'scenarios' : 'adventures')

/** Scenarios being written in the background (create_story without waiting): id → idea. */
const drafting = new Map<ID, string>()

function notFound(ref: unknown, what = 'story'): ReturnType<typeof fail> {
  const id = str(ref).trim()
  if (id && drafting.has(id)) return fail('That scenario is still being written — try again in a moment.')
  return fail(id ? `No ${what} matches “${id}”. list_stories shows the ids.` : `Say which ${what} (id or title).`)
}

/** Can a cover be painted (an image model, and ComfyUI up or starting on demand)? */
function canPaint(): boolean {
  return !!pickTextImageRecipe() && (useGen.getState().comfy.some((c) => c.online) || !!useSettings.getState().settings?.comfyAutoLaunch)
}

/** Does this chat ask before generating (and the user hasn't agreed to this call)? */
function asksFirst(ctx: AppToolContext, args: Record<string, unknown>): boolean {
  return !!ctx.chatId && !!db.get('chats', ctx.chatId)?.askBeforeGenerating && args.approved !== true
}

/** How an action reads in a result: the player's line as the story shows it, or the passage. */
/** What the living world read of the latest passage: the others' wants and next moves, what happens if the player waits. */
function latestDirection(a: Adventure): { cast: string[]; ifWaits?: string; place?: string } | undefined {
  const last = [...a.actions].reverse().find((x) => isAiAction(x) && x.text.trim())
  const d = last?.direction
  if (!d || !last || d.sig !== textSig(last.text)) return undefined
  return { cast: d.cast.map((c) => `${c.name}: wants ${c.wants}; next ${c.next}`), ifWaits: d.pressure, place: d.place }
}

function turnLine(a: StoryAction, max: number): { id: ID; who: 'player' | 'story'; type: StoryAction['type']; text: string; media?: string[] } {
  const ai = isAiAction(a)
  const text = a.type === 'see' ? `(See: ${a.text || 'this moment'})` : ai ? a.text : playerLine(a.type, a.text)
  const media = a.media?.length ? a.media.map((m) => m.role) : undefined
  return { id: a.id, who: ai ? 'story' : 'player', type: a.type, text: clipText(text, max), ...(media ? { media } : {}) }
}

function cardLine(c: StoryCard, brief = false): Record<string, unknown> {
  const who = c.characterId ? db.get('characters', c.characterId)?.name : undefined
  return {
    id: c.id,
    type: c.type === 'custom' ? c.customType || 'custom' : c.type,
    name: c.name,
    ...(brief ? {} : { entry: clipText(c.entry, 220) }),
    ...(who ? { character: who } : {}),
    ...(c.cast ? { cast: true } : {})
  }
}

// ─── list / get ──────────────────────────────────────────────────────────────

const listStories: AppTool = {
  spec: {
    name: 'list_stories',
    group: 'stories',
    description: 'List the user’s stories, newest first: scenarios (templates to start from) and adventures (stories being played, with turn counts and when last played).',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'scenarios', 'adventures'], description: 'Default all.' },
        query: { type: 'string', description: 'Words in the title, description or tags.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Per kind (default 15).' }
      }
    }
  },
  ui: { running: 'Looking through stories', done: 'Looked through stories', icon: Library, detail: 'query' },
  run: async (args, ctx) => {
    await ensureStoryData()
    const kind = str(args.kind) || 'all'
    const q = str(args.query).trim().toLowerCase()
    const limit = num(args.limit, 1, 50, 15)
    const hit = (d: { title: string; description: string; tags: string[] }): boolean => !q || [d.title, d.description, ...d.tags].join(' ').toLowerCase().includes(q)
    const scenarios =
      kind === 'adventures'
        ? undefined
        : db
            .all('scenarios')
            .filter((s) => !s.parentId && hit(s))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, limit)
            .map((s) => ({
              ...(ctx.voice ? { id: s.id, title: s.title || 'Untitled scenario' } : { id: s.id, title: s.title || 'Untitled scenario', about: clipText(s.description, 140) || undefined, cards: s.cards.length, opening: s.openingType, updated: timeAgo(s.updatedAt) }),
              ...(storyNsfw('scenario', s) ? { nsfw: true } : {})
            }))
    const adventures =
      kind === 'scenarios'
        ? undefined
        : db
            .all('adventures')
            .filter(hit)
            .sort((a, b) => (b.lastPlayedAt ?? b.updatedAt) - (a.lastPlayedAt ?? a.updatedAt))
            .slice(0, limit)
            .map((a) => ({ id: a.id, title: a.title || 'Untitled adventure', turns: turnCount(a), lastPlayed: timeAgo(a.lastPlayedAt ?? a.updatedAt), ...(ctx.voice ? {} : { scenarioId: a.scenarioId, started: a.actions.length > 0 || undefined }), ...(storyNsfw('adventure', a) ? { nsfw: true } : {}) }))
    return ok({ scenarios, adventures })
  }
}

const getStory: AppTool = {
  spec: {
    name: 'get_story',
    group: 'stories',
    description:
      'Read a scenario or adventure: premise, plot essentials, story cards and cast; for adventures also who the player is, the model, how it thinks (the levels the model has — none = it doesn’t think — and the story’s narrator / helper levels and budget) and the last few turns.',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string', description: 'Scenario or adventure id (or title).' },
        turns: { type: 'integer', minimum: 0, maximum: 20, description: 'Adventures: how many recent turns to include (default 4).' }
      },
      required: ['story']
    }
  },
  ui: { running: 'Reading a story', done: 'Read a story', icon: BookOpen },
  run: async (args, ctx) => {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const d = hit.doc
    const common = {
      id: d.id,
      kind: hit.kind,
      title: d.title,
      premise: clipText(d.description, ctx.voice ? 300 : 800) || undefined,
      tags: d.tags.length ? d.tags : undefined,
      plotEssentials: clipText(d.plot.plotEssentials, ctx.voice ? 300 : 900) || undefined,
      summary: d.plot.storySummary.trim() ? clipText(d.plot.storySummary, 600) : undefined,
      cards: d.cards.map((c) => cardLine(c, ctx.voice || d.cards.length > 24)),
      cover: d.coverAssetId ? assetInfo(d.coverAssetId) : undefined,
      nsfw: storyNsfw(hit.kind, d) || undefined
    }
    if (hit.kind === 'scenario') {
      const s = hit.doc
      const choices = s.openingType === 'multipleChoice' ? s.choices.map((id) => db.get('scenarios', id)).filter((x): x is Scenario => !!x).map((x, i) => ({ n: i + 1, title: x.title })) : undefined
      const questions = findPrompts(scenarioTexts(s)).map(promptLabel)
      return ok(
        {
          ...common,
          opening: s.openingType,
          openingText: clipText(s.opening, ctx.voice ? 300 : 900) || undefined,
          choices,
          creatorFields: s.openingType === 'characterCreator' ? s.creatorFields.map((f) => f.label) : undefined,
          questions: questions.length ? questions : undefined,
          played: db.all('adventures').filter((a) => a.scenarioId === s.id).length
        },
        { assets: s.coverAssetId ? [s.coverAssetId] : undefined }
      )
    }
    const a = hit.doc
    const n = num(args.turns, 0, 20, 4)
    const model = storyModel(a)
    // The narrator's thinking on this model: what it has, what the story asks for, what runs.
    const plan = turnThinking(a, model)
    const think = storyThinking(a.settings)
    const thinking = plan.support.levels.length
      ? {
          levels: plan.support.levels,
          recommended: plan.support.recommended,
          how: plan.support.how,
          effort: think.effort,
          runsAt: plan.runs,
          budget: plan.budget ?? (plan.takesBudget ? plan.levelBudget : undefined),
          helpers: think.helpers,
          perHelper: Object.keys(think.helper).length ? think.helper : undefined
        }
      : { levels: [], note: 'This model doesn’t think — the thinking settings do nothing on it.' }
    return ok(
      {
        ...common,
        scenarioId: a.scenarioId,
        player: `${playerLabel(a)}${a.player.name ? ` (${a.player.name})` : ''}`,
        model: model?.model,
        thinking,
        turns: turnCount(a),
        lastPlayed: timeAgo(a.lastPlayedAt ?? a.updatedAt),
        setupPending: awaitingSetup(a) || undefined,
        auto: { see: a.settings.autoSee, animate: !!a.settings.autoAnimate, narrate: a.settings.autoNarrate },
        // The living world (default on) and what it read of the latest passage.
        livingWorld: a.settings.livingWorld !== false ? { on: true, others: latestDirection(a) } : { on: false },
        // The INFO box every reply opens with (update_story settings.info_box), and the latest one.
        infoBox: a.settings.infoPanel !== false ? { on: true, keptBy: a.settings.infoBy ?? 'narrator', latest: [...a.actions].reverse().find((x) => x.info)?.info } : { on: false },
        recent: n ? a.actions.slice(-n).map((x) => turnLine(x, ctx.voice ? 400 : 900)) : undefined
      },
      { assets: a.coverAssetId ? [a.coverAssetId] : undefined }
    )
  }
}

// ─── create ──────────────────────────────────────────────────────────────────

function cardsFrom(v: unknown): CardDraft[] {
  if (!Array.isArray(v)) return []
  return v.map((c) => toCardDraft(c)).filter((c): c is CardDraft => !!c)
}

/** Paint a cover for a scenario in the background (it attaches itself when the render lands). */
async function paintCover(id: ID, ctx: AppToolContext): Promise<GenJob | undefined> {
  return generateCover({ collection: 'scenarios', id }, { llm: ctx.llm ?? defaultLlm(), quiet: true, background: true }).catch((err) => {
    if (!isFlowCanceled(err)) console.warn('[agent · stories] cover', err)
    return undefined
  })
}

const createStory: AppTool = {
  spec: {
    name: 'create_story',
    group: 'stories',
    core: true,
    description:
      'Create an interactive story scenario the user can play (AI Dungeon style). Either give an `idea` and the story model writes the whole scenario (premise, world, rules, story cards, opening — like Stories → Generate with AI), or write it yourself with title + opening (+ plot essentials, cards…). Returns the scenario id; play it with start_story.',
    parameters: {
      type: 'object',
      properties: {
        idea: { type: 'string', description: 'A premise, vibe or brief — the whole scenario is written from it. Leave out to write the fields yourself.' },
        title: { type: 'string' },
        description: { type: 'string', description: 'The pitch shown on the story card.' },
        opening: { type: 'string', description: 'Opening passage in second person present tense (or the world description for a character creator).' },
        opening_type: { type: 'string', enum: ['auto', 'story', 'characterCreator'], description: 'characterCreator: the player makes a hero (name + class/race… picked from the cards). Default auto (idea) / story.' },
        ai_instructions: { type: 'string', description: 'Extra narrator rules (added to Stitch’s default narrator instructions).' },
        plot_essentials: { type: 'string', description: 'What the narrator must always remember.' },
        authors_note: { type: 'string', description: 'Tone and style note kept close to the latest text.' },
        cards: {
          type: 'array',
          description: 'Story cards (explicit form).',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: CARD_TYPE_IDS },
              name: { type: 'string' },
              entry: { type: 'string' },
              triggers: { type: 'string', description: 'Comma-separated words that bring the card into the context (default: its name).' }
            },
            required: ['type', 'name', 'entry']
          }
        },
        card_count: { type: 'integer', enum: [5, 8, 12], description: 'With `idea`: how many story cards to write (default 8).' },
        tags: { type: 'array', items: { type: 'string' } },
        nsfw: { type: 'boolean', description: 'Tag the story NSFW (adult content): its pictures blur in the user’s lists when Settings say so. Default no.' },
        cover: { type: 'boolean', description: 'Also paint a cover from the story (a render). Default: yes with `idea` when an image model can run, else no.' },
        ...WAIT_PARAM
      }
    }
  },
  ui: { running: 'Writing a story', done: 'Wrote a story', icon: BookPlus, detail: 'title' },
  run: async (args, ctx) => {
    await ensureStoryData()
    const idea = str(args.idea).trim()
    const typeArg = str(args.opening_type)
    if (!idea) {
      // Explicit fields: the model wrote it.
      const title = str(args.title).trim()
      const opening = str(args.opening).trim()
      if (!title && !opening) return fail('Give an `idea` to write the scenario from, or at least a title and an opening.')
      const d = emptyDraft()
      d.title = title
      d.description = str(args.description)
      d.tags = list(args.tags)
      d.plotEssentials = str(args.plot_essentials)
      d.aiInstructions = str(args.ai_instructions)
      d.authorsNote = str(args.authors_note)
      d.openingType = typeArg === 'characterCreator' ? 'characterCreator' : 'story'
      d.opening = opening
      d.cards = cardsFrom(args.cards)
      d.nsfw = bool(args.nsfw, false)
      const s = draftToScenario(d, { projectId: ctx.projectId })
      await db.put('scenarios', s)
      const cover = bool(args.cover, false) && !asksFirst(ctx, args) && canPaint() ? await paintCover(s.id, ctx) : undefined
      return ok({ id: s.id, title: s.title, cards: s.cards.length, cover: cover ? 'painting' : undefined, next: 'Play it with start_story.' }, { jobIds: cover ? [cover.id] : undefined })
    }

    const llm = ctx.llm ?? defaultLlm()
    if (!llm) return fail('No text model is set up to write it. Add one under Connectors, or pass the fields yourself.')
    const pref: OpeningPref = typeArg === 'story' || typeArg === 'characterCreator' ? typeArg : 'auto'
    const cardCount = num(args.card_count, 3, 16, 8)
    // A cover is a render: never in chats that ask before generating (the user paints one from the story card).
    const paint = bool(args.cover, true) && !asksFirst(ctx, args) && canPaint()
    const id = nanoid(10)
    const work = (async (): Promise<{ s: Scenario; cover?: GenJob }> => {
      // An automation (lib/flows.ts): the writer (the chat's model, kept loaded) placed next to the cover's image model.
      const flow = await startFlow(
        { kind: 'story-draft', label: 'Generate scenario', prompt: idea, needs: { text: { purpose: 'creative', context: 8192, calls: 3, llm, keep: true }, ...(paint ? { image: { intent: idea } } : {}) } },
        { background: true }
      ).catch(() => passthroughRun())
      let writer = llm
      try {
        writer = flow.llm ?? llm
        const { draft } = await flow.step('text', () => generateDraft(idea, { llm: writer, pref, cardCount, signal: ctx.signal }))
        if (str(args.title).trim()) draft.title = str(args.title).trim()
        const tags = list(args.tags)
        if (tags.length) draft.tags = tags
        draft.nsfw = bool(args.nsfw, false)
        const s = draftToScenario(draft, { id, projectId: ctx.projectId })
        await db.put('scenarios', s)
        flow.done()
        return { s, cover: paint ? await paintCover(id, { ...ctx, llm: writer }) : undefined }
      } finally {
        flow.done()
      }
    })()
    if (!shouldWait(args, ctx)) {
      drafting.set(id, idea)
      void work
        .then(({ s }) =>
          useToasts.getState().push({ title: `Created “${s.title}”`, body: paint ? 'Painting the cover in the background…' : 'Ready to play.', tone: 'success', ms: 10000, action: { label: 'Open', run: () => void navigateApp(`/stories/scenario/${s.id}`) } })
        )
        .catch((err) => {
          if (!isAborted(err)) toast.error('Could not write the scenario', errorText(err))
        })
        .finally(() => drafting.delete(id))
      return ok({ id, status: 'writing', note: 'The story model is writing it (about a minute); it shows up in Stories when done — start_story works once it’s saved.' })
    }
    try {
      const { s, cover } = await work
      return ok(
        {
          id: s.id,
          title: s.title,
          premise: clipText(s.description, ctx.voice ? 200 : 500),
          opening: s.openingType,
          cards: ctx.voice ? s.cards.length : s.cards.map((c) => `${c.name} (${c.type === 'custom' ? c.customType || 'custom' : c.type})`),
          cover: cover ? 'painting' : undefined,
          next: 'Play it with start_story, or open it (open_story) to review.'
        },
        { jobIds: cover ? [cover.id] : undefined }
      )
    } catch (err) {
      if (isAborted(err)) return fail('Stopped.')
      return failed(err)
    }
  }
}

// ─── start / play ────────────────────────────────────────────────────────────

const PLAY_AS: Record<string, 'persona' | 'character' | 'story'> = { yourself: 'persona', persona: 'persona', me: 'persona', character: 'character', hero: 'story', story: 'story' }

const startStoryTool: AppTool = {
  spec: {
    name: 'start_story',
    group: 'stories',
    description:
      'Start playing a scenario: makes a new adventure the way Stories → Play does and returns its id and opening. Who the player is: yourself (the user’s profile, default), one of the user’s characters, or the story’s own hero (default for character-creator scenarios). When the scenario still needs a choice or answers, nothing is created and the result lists what to ask — call again with `choice` / `answers` (or `surprise: true`).',
    parameters: {
      type: 'object',
      properties: {
        scenario: { type: 'string', description: 'Scenario id (or title).' },
        play_as: { type: 'string', enum: ['yourself', 'character', 'hero'] },
        character: { type: 'string', description: 'With play_as "character": which of the user’s characters (name or id).' },
        hero_name: { type: 'string', description: 'The hero’s name (play_as "hero" in a character creator).' },
        choice: { type: 'array', items: { type: 'string' }, description: 'Multiple-choice openings: the option to take at each menu, as its number or title.' },
        answers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Character-creator picks by field ("Class": "Ranger") and answers to the scenario’s questions (question text → answer).' },
        cast: { type: 'array', items: { type: 'string' }, description: 'The user’s characters to bring into the story (names).' },
        surprise: { type: 'boolean', description: 'Pick menu options and creator options at random when not given.' },
        begin: { type: 'boolean', description: 'Let the story model write the first scene when the opening leaves it to them (default yes).' },
        open: { type: 'boolean', description: 'Show it in the play screen.' }
      },
      required: ['scenario']
    }
  },
  ui: { running: 'Starting a story', done: 'Started a story', icon: Play, detail: 'scenario' },
  run: async (args, ctx) => {
    await ensureStoryData()
    const hit = findStory(args.scenario, 'scenario')
    if (!hit || hit.kind !== 'scenario') {
      const adv = findStory(args.scenario, 'adventure')
      if (adv?.kind === 'adventure') return fail(`“${adv.doc.title}” is an adventure already under way — play it with story_turn.`, { adventure_id: adv.doc.id })
      return notFound(args.scenario, 'scenario')
    }
    const root = hit.doc.parentId ? (db.get('scenarios', hit.doc.parentId) ?? hit.doc) : hit.doc
    const as = PLAY_AS[str(args.play_as).toLowerCase()] ?? (args.character ? 'character' : undefined)
    const character = as === 'character' ? findCharacter(args.character) : undefined
    if (as === 'character' && !character) return fail(args.character ? `No saved character matches “${str(args.character)}”.` : 'Say which character to play (`character`).')
    const answers: Record<string, string> = {}
    let given: unknown = args.answers
    if (typeof given === 'string') given = parseJsonLoose(given)
    if (given && typeof given === 'object') for (const [k, v] of Object.entries(given as Record<string, unknown>)) if (str(v).trim()) answers[k] = str(v)
    // One pick per menu: a list, or a single number / title (titles may hold commas).
    const choices = Array.isArray(args.choice) ? args.choice.map(str).filter(Boolean) : str(args.choice).trim() ? [str(args.choice).trim()] : []
    const cast = findCharacters(args.cast)
    const res = await startStory(root, { choices, as, characterId: character?.id, heroName: str(args.hero_name), answers, cast, surprise: bool(args.surprise) })
    if ('needs' in res) return ok({ started: false, needs: res.needs, note: 'This scenario asks the player first. Ask the user (or pass surprise: true for random picks), then call start_story again with the answers.' })
    const adv = res.adventure
    let passage: StoryAction | undefined
    let note: string | undefined
    if (res.writeOpening && bool(args.begin, true)) {
      try {
        const t = await playTurn(adv.id, 'continue', '', ctx.signal)
        passage = t.passage
        note = t.note
      } catch (err) {
        note = `The first scene wasn’t written: ${errorText(err)}`
      }
    }
    const fresh = db.get('adventures', adv.id) ?? adv
    const start = fresh.actions.find((a) => a.type === 'start')
    const max = ctx.voice ? 900 : 2500
    const opened = bool(args.open) ? navigateApp(`/play/${adv.id}`) : undefined
    return ok({
      adventure_id: adv.id,
      title: adv.title,
      player: `${playerLabel(fresh)}${fresh.player.name ? ` (${fresh.player.name})` : ''}`,
      opening: start ? clipText(start.text, max) : undefined,
      passage: passage ? clipText(passage.text, max) : undefined,
      note,
      opened,
      next: 'Take turns with story_turn.'
    })
  }
}

const storyTurn: AppTool = {
  spec: {
    name: 'story_turn',
    group: 'stories',
    core: true,
    description:
      'Play a turn in an adventure with its own story model and settings (scripts, memory, automatic pictures included) and get the new passage. mode: do = the player acts ("draw my sword"), say = the player speaks (just the words), story = the player writes what happens, continue = let the story go on, retry = rewrite the last passage, undo = take back the last turn.',
    parameters: {
      type: 'object',
      properties: {
        adventure: { type: 'string', description: 'Adventure id (or title).' },
        mode: { type: 'string', enum: ['do', 'say', 'story', 'continue', 'retry', 'undo'] },
        text: { type: 'string', description: 'The player’s input for do / say / story, without “You”.' }
      },
      required: ['adventure', 'mode']
    }
  },
  ui: { running: 'Playing a turn', done: 'Played a turn', icon: Feather, detail: 'text' },
  run: async (args, ctx) => {
    await ensureStoryData()
    const hit = findStory(args.adventure, 'adventure')
    if (!hit) return notFound(args.adventure, 'adventure')
    if (hit.kind !== 'adventure') return fail(`“${hit.doc.title}” is a scenario — start it with start_story first.`, { scenario_id: hit.doc.id })
    const mode = (['do', 'say', 'story', 'continue', 'retry', 'undo'].includes(str(args.mode)) ? str(args.mode) : 'continue') as TurnMode
    const text = str(args.text).trim()
    if ((mode === 'do' || mode === 'say' || mode === 'story') && !text) return fail(`mode "${mode}" needs the player’s text (or use mode "continue").`)
    const out = await playTurn(hit.doc.id, mode, text, ctx.signal)
    const adv = db.get('adventures', hit.doc.id) ?? hit.doc
    const max = ctx.voice ? 900 : 2500
    if (!out.passage) return ok({ adventure_id: adv.id, note: out.note, turns: turnCount(adv) })
    return ok({
      adventure_id: adv.id,
      ...(out.action && out.action.text !== text ? { you: playerLine(out.action.type, out.action.text) } : {}),
      passage: clipText(out.passage.text, max),
      turn_id: out.passage.id,
      turns: turnCount(adv),
      media: out.media?.length ? `Also making: ${out.media.join(', ')} (the story's automatic media)` : undefined
    })
  }
}

const storyMedia: AppTool = {
  spec: {
    name: 'story_media',
    group: 'stories',
    generative: true,
    description:
      'Picture, clip or narration for a passage of an adventure, like the play screen’s buttons: see = a still of the moment (characters on-model), animate = a short clip with the lines spoken in the characters’ voices, narrate = read it aloud (narrator + character voices). Default: the latest passage. With `focus`, see adds a “See” turn showing that instead.',
    parameters: {
      type: 'object',
      properties: {
        adventure: { type: 'string', description: 'Adventure id (or title).' },
        kind: { type: 'string', enum: ['see', 'animate', 'narrate'] },
        turn: { type: 'string', description: 'A passage id (turn_id from story_turn / get_story); default the latest passage.' },
        focus: { type: 'string', description: 'see: what to show ("the dragon’s lair from above").' },
        people: {
          type: 'object',
          description:
            'see / animate: who is in the picture, by name or character id ("you" = the player). include = put them in whatever the passage says; exclude = leave them out. Kept on the turn for its later pictures; empty lists clear it. Without it, the scene director decides (only people the passage has there).',
          properties: { include: { type: 'array', items: { type: 'string' } }, exclude: { type: 'array', items: { type: 'string' } } }
        },
        ...WAIT_PARAM
      },
      required: ['adventure', 'kind']
    }
  },
  ui: { running: 'Bringing the story to life', done: 'Made story media', icon: Clapperboard, detail: 'kind' },
  run: async (args, ctx) => {
    await ensureStoryData()
    const hit = findStory(args.adventure, 'adventure')
    if (!hit) return notFound(args.adventure, 'adventure')
    if (hit.kind !== 'adventure') return fail('Pictures, clips and narration belong to adventures — start the scenario with start_story first.')
    let adv: Adventure = hit.doc
    const kind = str(args.kind)
    const focus = str(args.focus).trim()
    const wait = shouldWait(args, ctx)
    let target: StoryAction | undefined
    if (kind === 'see' && focus) {
      // Like the "See" turn mode: a see action with what to show; the still lands on it.
      const a = makeAction('see', focus)
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: [...cur.actions, a], redo: [], updatedAt: Date.now(), lastPlayedAt: Date.now() }))
      adv = db.get('adventures', adv.id) ?? adv
      target = a
    } else {
      const want = str(args.turn).trim()
      target = want ? adv.actions.find((a) => a.id === want) : [...adv.actions].reverse().find((a) => isAiAction(a))
      if (!target) return fail(want ? 'No turn with that id in this adventure.' : 'The adventure has no passage yet — play a turn first.')
    }
    const t = target
    // Who is in this turn's pictures, as asked: kept on the turn (`StoryAction.cast`), applied after the director's plan.
    const people = args.people && typeof args.people === 'object' ? (args.people as { include?: unknown; exclude?: unknown }) : undefined
    if (people && (kind === 'see' || kind === 'animate')) {
      const refs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter((x) => x.trim()) : [])
      const unknown: string[] = []
      const ids = (v: unknown): ID[] => [
        ...new Set(
          refs(v).flatMap((r) => {
            const id = characterFor(adv, r)
            if (!id) unknown.push(r)
            return id ? [id] : []
          })
        )
      ]
      const include = ids(people.include)
      const exclude = ids(people.exclude)
      if (unknown.length) return fail(`Not a character in this story or one of yours: ${unknown.join(', ')}. People without a character are painted from the passage's words — leave them out of include.`)
      const cast = include.length || exclude.length ? { ...(include.length ? { include } : {}), ...(exclude.length ? { exclude } : {}) } : undefined
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: cur.actions.map((a) => (a.id === t.id ? { ...a, cast } : a)) }))
      adv = db.get('adventures', adv.id) ?? adv
    }
    if (kind === 'see') {
      const jobs = await seeAction(adv, t, focus || undefined)
      if (!jobs.length) return fail('The still wasn’t queued.')
      return renderResult(await followJobs(jobs, ctx, { wait }), { turn_id: t.id })
    }
    if (kind === 'animate') {
      if (!hasRecipeKind('video')) return fail('No video model is listed — clips need MiniMax H3 in ComfyUI.')
      if (!clipsRunnable()) return fail(clipRecipe({ videoRecipeId: adv.settings.videoRecipeId, characters: [] }).why ?? 'No video model can run yet — install MiniMax H3 (install_models).')
      const ids: ID[] = []
      let begun: () => void = () => {}
      const started = new Promise<void>((r) => (begun = r))
      const job = animateAction(adv, t, (_stage, j) => {
        if (!ids.includes(j.id)) ids.push(j.id)
        ctx.onJobs?.([...ids])
        begun()
      })
      if (!wait) {
        const early = await Promise.race([started.then(() => null), job.then(() => null, (err: unknown) => err ?? new Error('failed'))])
        if (early) return failed(early)
        void job.then((j) => j.status === 'error' && toast.error('Animation failed', j.error)).catch((err) => toast.error('Could not animate the scene', errorText(err)))
        return renderResult({ jobIds: ids, assets: [], errors: [], waiting: true }, { turn_id: t.id })
      }
      const final = await job
      return renderResult({ jobIds: ids, assets: final.status === 'done' ? final.outputs : [], errors: final.status === 'done' ? [] : [final.error ?? final.status], waiting: false }, { turn_id: t.id })
    }
    if (kind === 'narrate') {
      const p = narrateAction(adv, t)
      if (!wait) {
        void p.catch((err) => toast.error('Narration unavailable', errorText(err)))
        return ok({ status: 'narrating', turn_id: t.id, note: 'It attaches to the passage when it’s spoken.' })
      }
      const asset = await p
      return ok({ asset: assetInfo(asset.id), turn_id: t.id }, { assets: [asset.id] })
    }
    return fail('kind must be see, animate or narrate.')
  }
}

// ─── cards ───────────────────────────────────────────────────────────────────

function findCard(cards: StoryCard[], ref: unknown): StoryCard | undefined {
  const key = str(ref).trim()
  if (!key) return undefined
  const low = key.toLowerCase()
  return cards.find((c) => c.id === key) ?? cards.find((c) => c.name.trim().toLowerCase() === low) ?? cards.find((c) => c.name.toLowerCase().includes(low))
}

const cardType = (v: unknown): StoryCardType | undefined => (CARD_TYPE_IDS.includes(str(v) as StoryCardType) ? (str(v) as StoryCardType) : undefined)

async function writeCards(hit: StoryHit, fn: (cards: StoryCard[]) => StoryCard[]): Promise<void> {
  if (hit.kind === 'scenario') await db.update('scenarios', hit.doc.id, (cur) => ({ ...cur, cards: fn(cur.cards), updatedAt: Date.now() }))
  else await db.update('adventures', hit.doc.id, (cur) => ({ ...cur, cards: fn(cur.cards), updatedAt: Date.now() }))
}

const addStoryCard: AppTool = {
  spec: {
    name: 'add_story_card',
    group: 'stories',
    description:
      'Add a story card (a character, place, faction, race, class or lore the narrator remembers when its triggers come up) to a scenario or adventure. Pass `character` instead to bring one of the user’s saved characters into the story’s cast (their card is built from their profile and follows it).',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string', description: 'Scenario or adventure id (or title).' },
        type: { type: 'string', enum: CARD_TYPE_IDS },
        name: { type: 'string' },
        entry: { type: 'string', description: 'What the narrator should know (up to ~1000 characters).' },
        triggers: { type: 'string', description: 'Comma-separated words that bring it into the context (default: the name).' },
        custom_type: { type: 'string', description: 'Category name for type "custom" (e.g. "Item", "Spell").' },
        notes: { type: 'string', description: 'Player-facing blurb (character-creator options).' },
        character: { type: 'string', description: 'A saved character to add to the cast (name or id).' }
      },
      required: ['story']
    }
  },
  ui: { running: 'Adding a story card', done: 'Added a story card', icon: StickyNote, detail: 'name' },
  run: async (args) => {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    if (args.character) {
      const c = findCharacter(args.character)
      if (!c) return fail(`No saved character matches “${str(args.character)}”.`)
      if (hit.kind === 'adventure' && hit.doc.player.characterId === c.id) return fail(`${c.name} is who the player plays in this story.`)
      await writeCards(hit, (cards) => addToCast(cards, [c]))
      const card = (db.get(collectionOf(hit), hit.doc.id)?.cards ?? []).find((x) => x.characterId === c.id)
      return ok({ story: hit.doc.id, card: card ? cardLine(card, true) : undefined, note: `${c.name} joined the cast.` })
    }
    const name = str(args.name).trim()
    const entry = str(args.entry).trim()
    if (!name || !entry) return fail('A card needs a name and an entry (or pass `character`).')
    const type = cardType(args.type) ?? 'custom'
    const card = newCard({
      type,
      customType: type === 'custom' ? str(args.custom_type).trim() || 'Lore' : undefined,
      name: name.slice(0, 80),
      entry: entry.slice(0, LIMITS.entry),
      triggers: str(args.triggers).trim() || (type === 'character' ? castTriggers({ name }) : name),
      notes: str(args.notes).trim()
    })
    await writeCards(hit, (cards) => [...cards, card])
    return ok({ story: hit.doc.id, card: cardLine(card, true) })
  }
}

const updateStoryCard: AppTool = {
  spec: {
    name: 'update_story_card',
    group: 'stories',
    description: 'Change a story card of a scenario or adventure (by card id or name). Only the fields given change; `character` links the card to a saved character (their face and voice).',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string', description: 'Scenario or adventure id (or title).' },
        card: { type: 'string', description: 'Card id or name.' },
        name: { type: 'string' },
        type: { type: 'string', enum: CARD_TYPE_IDS },
        entry: { type: 'string' },
        triggers: { type: 'string' },
        custom_type: { type: 'string' },
        notes: { type: 'string' },
        character: { type: 'string', description: 'Link to a saved character (name or id).' }
      },
      required: ['story', 'card']
    }
  },
  ui: { running: 'Updating a story card', done: 'Updated a story card', icon: SquarePen, detail: 'card' },
  run: async (args) => {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const prev = findCard(hit.doc.cards, args.card)
    if (!prev) return fail(`No card “${str(args.card)}” in “${hit.doc.title}”.`, { cards: hit.doc.cards.map((c) => c.name) })
    const linked = args.character ? findCharacter(args.character) : undefined
    if (args.character && !linked) return fail(`No saved character matches “${str(args.character)}”.`)
    const type = cardType(args.type)
    const patch: Partial<StoryCard> = {}
    if (str(args.name).trim()) patch.name = str(args.name).trim().slice(0, 80)
    if (type) patch.type = type
    if (args.entry !== undefined) patch.entry = str(args.entry).slice(0, LIMITS.entry)
    if (args.triggers !== undefined) patch.triggers = str(args.triggers)
    if (args.custom_type !== undefined) patch.customType = str(args.custom_type).trim() || undefined
    if (args.notes !== undefined) patch.notes = str(args.notes)
    if (linked) patch.characterId = linked.id
    if (!Object.keys(patch).length) return fail('Nothing to change — pass the fields to update.')
    // Editing a cast card's text by hand stops it following its character (as in the card editor).
    const next = detachIfEdited({ ...prev, ...patch, updatedAt: Date.now() }, prev)
    await writeCards(hit, (cards) => cards.map((c) => (c.id === prev.id ? next : c)))
    return ok({ story: hit.doc.id, card: cardLine(next) })
  }
}

// ─── NSFW tag ────────────────────────────────────────────────────────────────

const setStoryNsfw: AppTool = {
  spec: {
    name: 'set_story_nsfw',
    group: 'stories',
    description:
      'Tag a scenario or adventure NSFW (or take the tag off), like the NSFW switch in its Details. Tagged stories’ covers, stills and clips blur in the user’s lists (Stories, Assets, pickers) while settings `stories.nsfwThumbs` is blur; inside the story they always show. An adventure without a tag of its own follows its scenario.',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string', description: 'Scenario or adventure id (or title).' },
        nsfw: { type: 'boolean', description: 'true = tag it NSFW, false = not NSFW.' }
      },
      required: ['story', 'nsfw']
    }
  },
  ui: { running: 'Tagging a story', done: 'Tagged a story', icon: EyeOff, detail: 'story' },
  run: async (args) => {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    if (typeof args.nsfw !== 'boolean' && args.nsfw !== 'true' && args.nsfw !== 'false') return fail('Say whether it’s NSFW: `nsfw` true or false.')
    const nsfw = bool(args.nsfw, false)
    if (hit.kind === 'scenario') await db.update('scenarios', hit.doc.id, (cur) => ({ ...cur, nsfw, updatedAt: Date.now() }))
    else await db.update('adventures', hit.doc.id, (cur) => ({ ...cur, nsfw, updatedAt: Date.now() }))
    const blur = (useSettings.getState().settings?.stories?.nsfwThumbs ?? 'blur') === 'blur'
    return ok({
      story: hit.doc.id,
      kind: hit.kind,
      title: hit.doc.title,
      nsfw,
      note: nsfw ? (blur ? 'Its pictures now blur in lists.' : 'Tagged; lists show NSFW pictures unblurred (settings stories.nsfwThumbs = show).') : 'Its pictures show normally in lists.'
    })
  }
}

// ─── open / delete ───────────────────────────────────────────────────────────

const openStory: AppTool = {
  spec: {
    name: 'open_story',
    group: 'stories',
    description: 'Show a story: an adventure opens in the play screen, a scenario in its editor. Without `story`, the Stories page.',
    parameters: { type: 'object', properties: { story: { type: 'string', description: 'Scenario or adventure id (or title).' } } }
  },
  ui: { running: 'Opening a story', done: 'Opened a story', icon: ExternalLink, detail: 'story' },
  run: async (args) => {
    await ensureStoryData()
    let path = '/stories'
    if (str(args.story).trim()) {
      const hit = findStory(args.story)
      if (!hit) return notFound(args.story)
      path = hit.kind === 'adventure' ? `/play/${hit.doc.id}` : `/stories/scenario/${hit.doc.id}`
    }
    return navigateApp(path) ? ok({ opened: path }) : fail('No Stitch window is showing to open it in.')
  }
}

const deleteStory: AppTool = {
  spec: {
    name: 'delete_story',
    group: 'stories',
    destructive: true,
    description: 'Delete a scenario (with its multiple-choice branches) or an adventure. Adventures already played from a scenario stay; characters made from a story stay.',
    parameters: { type: 'object', properties: { story: { type: 'string', description: 'Scenario or adventure id (or title).' } }, required: ['story'] }
  },
  ui: { running: 'Deleting a story', done: 'Deleted a story', icon: Trash2, detail: 'story' },
  run: async (args) => {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const title = hit.doc.title || (hit.kind === 'scenario' ? 'Untitled scenario' : 'Untitled adventure')
    if (hit.kind === 'scenario') await deleteScenarioTree(hit.doc.id)
    else await db.remove('adventures', hit.doc.id)
    return ok({ deleted: { id: hit.doc.id, kind: hit.kind, title } })
  }
}

export const tools: AppTool[] = [listStories, getStory, createStory, startStoryTool, storyTurn, storyMedia, addStoryCard, updateStoryCard, setStoryNsfw, openStory, deleteStory]

export function guide(ctx: { voice: boolean }): string {
  return [
    '- Stories: a scenario is the template (premise, story cards, opening); an adventure is one playthrough. create_story (an `idea` writes the whole scenario) → start_story → story_turn. Titles work where ids are asked.',
    '- story_turn: pass only what the player does or says (“open the door”, not “You open the door”); the result’s passage IS the story — give it to the user as written' + (ctx.voice ? ', read aloud, without commentary.' : ', then offer what they might do next.'),
    '- Story cards shape what the narrator knows; to put one of the user’s characters into a story use add_story_card with `character` (or `cast` in start_story).'
  ].join('\n')
}
