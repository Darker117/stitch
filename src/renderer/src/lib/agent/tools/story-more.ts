// App tools: stories, the rest of the play screen and the scenario editor — editing / deleting / redoing turns and
// switching retry versions, everything in a story's side panel (plot, details, the story model and samplers, scene
// and narration settings, memories, cover), the cast and who the player is, story characters, deleting a story
// card, turning a story's media into a video timeline and the story's memory (`story_memory`). (stories.ts holds the core story tools.)
import { BookMarked, Brain, Gamepad2, ImagePlus, Map as MapIcon, PenLine, UserRoundCog, Users } from 'lucide-react'
import { nanoid } from 'nanoid'
import { THINK_BUDGET, isEffort, type ThinkingEffort } from '@shared/llm-params'
import type { Adventure, AdventureSettings, ID, LlmConnector, LocationView, Scenario, StoryAction, StoryCard, StoryHelper, StoryThinking } from '@shared/types'
import { clearLocationSheet, isLocationCard, LOCATION_VIEWS, locationSheetCandidates, locationSig, makeLocationSheet } from '@/features/stories/engine/location-sheets'
import { addToCast, castMembers, refreshCastCard, removeFromCast } from '@/features/stories/engine/cast'
import { generateCover } from '@/features/stories/engine/cover'
import { buildTimeline } from '@/features/stories/engine/media'
import { playerFields, withoutCastMember } from '@/features/stories/engine/player'
import { makeAllStoryCharacters, makeStoryCharacter, storyCastOf, type StoryRef } from '@/features/stories/engine/story-characters'
import { isAiAction } from '@/features/stories/engine/text'
import { gameOf, infoPanelPatch, saveAside, setEventState, setValues, storyCommands, suggestGame, trackLatest, trackPassage, untilTracked, withVersion } from '@/features/stories/engine/game'
import { withDirection } from '@/features/stories/engine/direction'
import { editPassage, passageChanged, redoTurn, removePassage } from '@/features/stories/engine/passage'
import { storyModel } from '@/features/stories/engine/llm'
import { runTurn } from '@/features/stories/engine/turn'
import {
  coerce as coerceVar,
  commandInstruction,
  commandName,
  DEFAULT_ENDING_EVERY,
  DEFAULT_ENDING_TURN,
  emptyGame,
  EVENT_STATES,
  eventsNow,
  findVar,
  formatValue,
  rulesText,
  stateBefore,
  turnAt,
  valuesOf,
  type EndingCond,
  type EndingOp,
  type EventState,
  type StoryEnding,
  type StoryGame,
  type StoryVar,
  type VarKind,
  type VarValue
} from '@shared/story-game'
import { bankStats, entitiesIn, findEntity, modelTitle, recall, type MemEntity, type MemFact, type MemModel, type MemObservation } from '@shared/hindsight'
import { askMemory, bankOf, editBank, loadBank, rebuildMemory, recallInput, refreshModel, rememberAll } from '@/features/stories/engine/hindsight-run'
import { HELPERS, thinkingPatch } from '@/features/stories/engine/thinking'
import { mergeImageParams } from '@/lib/image-settings'
import { db } from '@/stores/db'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, findCharacter, findCharacters, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { clipText, ensureStoryData, findStory, playTurn, type StoryHit } from './story-util'

const ask = (error: string): ReturnType<typeof ok> => ({ text: JSON.stringify({ ok: false, needsConfirmation: true, error }) })
const notFound = (ref: unknown): ReturnType<typeof fail> => fail(`No story “${str(ref)}”. list_stories shows them.`)

function adventureOf(ref: unknown): Adventure | undefined {
  const hit = findStory(ref, 'adventure')
  return hit?.kind === 'adventure' ? hit.doc : undefined
}

const refOf = (hit: StoryHit): StoryRef => ({ kind: hit.kind === 'adventure' ? 'adventures' : 'scenarios', id: hit.doc.id })

async function writeStory(hit: StoryHit, fn: (cur: Adventure | Scenario) => Partial<Adventure & Scenario>): Promise<void> {
  if (hit.kind === 'adventure') await db.update('adventures', hit.doc.id, (cur) => ({ ...cur, ...(fn(cur) as Partial<Adventure>), updatedAt: Date.now() }))
  else await db.update('scenarios', hit.doc.id, (cur) => ({ ...cur, ...(fn(cur) as Partial<Scenario>), updatedAt: Date.now() }))
}

/** A turn by id, "last" (latest AI passage for versions, else latest), or its 1-based number. */
function turnOf(adv: Adventure, ref: unknown, wantAi = false): StoryAction | undefined {
  const r = str(ref).trim()
  if (!r || r === 'last' || r === 'latest') return wantAi ? [...adv.actions].reverse().find((a) => isAiAction(a)) : adv.actions[adv.actions.length - 1]
  const byId = adv.actions.find((a) => a.id === r)
  if (byId) return byId
  const n = Number(r)
  return Number.isInteger(n) && n >= 1 && n <= adv.actions.length ? adv.actions[n - 1] : undefined
}

const turnLine = (a: StoryAction, i: number): Record<string, unknown> => ({ n: i + 1, id: a.id, type: a.type, text: clipText(a.text, 220), ...(a.alternates && a.alternates.length > 1 ? { versions: a.alternates.length } : {}) })

/** A text model by "connectorId::model", id or name across the enabled text connectors. */
function modelChoice(ref: string): { connectorId: ID; model: string } | undefined {
  const conns = db.all('connectors').filter((c): c is LlmConnector => c.category === 'llm' && c.enabled)
  const [cid, ...rest] = ref.split('::')
  if (rest.length && conns.some((c) => c.id === cid)) return { connectorId: cid, model: rest.join('::') }
  const m = ref.trim().toLowerCase()
  for (const test of [(id: string, name: string) => id.toLowerCase() === m || name.toLowerCase() === m, (id: string, name: string) => id.toLowerCase().includes(m) || name.toLowerCase().includes(m)]) {
    for (const c of conns) {
      const hit = c.models?.find((x) => test(x.id, x.name ?? ''))
      if (hit) return { connectorId: c.id, model: hit.id }
    }
  }
  return undefined
}

// ─── settings the play screen's side panel changes ───────────────────────────

type Kind = 'bool' | 'num' | 'str' | readonly string[]
const SETTING: Record<string, { key: keyof AdventureSettings; kind: Kind; min?: number; max?: number }> = {
  context_length: { key: 'contextLength', kind: 'num', min: 512, max: 1048576 },
  response_length: { key: 'responseLength', kind: 'num', min: 16, max: 4096 },
  temperature: { key: 'temperature', kind: 'num', min: 0, max: 2 },
  top_k: { key: 'topK', kind: 'num', min: 0, max: 500 },
  top_p: { key: 'topP', kind: 'num', min: 0, max: 1 },
  memory_bank: { key: 'memoryBank', kind: 'bool' },
  auto_summarize: { key: 'autoSummarize', kind: 'bool' },
  safety: { key: 'safety', kind: ['safe', 'moderate', 'mature'] },
  auto_see: { key: 'autoSee', kind: 'bool' },
  auto_animate: { key: 'autoAnimate', kind: 'bool' },
  auto_narrate: { key: 'autoNarrate', kind: 'bool' },
  image_model: { key: 'imageRecipeId', kind: 'str' },
  video_model: { key: 'videoRecipeId', kind: 'str' },
  bubbles: { key: 'bubbles', kind: ['off', 'auto', 'always'] },
  cast_voices: { key: 'castVoices', kind: 'bool' },
  living_world: { key: 'livingWorld', kind: 'bool' },
  suggest_replies: { key: 'suggestReplies', kind: 'bool' },
  info_panel: { key: 'infoPanel', kind: 'bool' },
  raw_output: { key: 'rawOutput', kind: 'bool' },
  context_warning: { key: 'contextWarning', kind: 'bool' },
  theme: { key: 'theme', kind: ['dynamic', 'orcish', 'atlantis', 'smores', 'cyber'] },
  text_style: { key: 'textStyle', kind: ['print', 'clean', 'hacker'] },
  text_animation: { key: 'textAnimation', kind: 'bool' },
  large_text: { key: 'largeText', kind: 'bool' },
  sticky_input: { key: 'stickyInput', kind: 'bool' },
  compact_buttons: { key: 'compactButtons', kind: 'bool' }
}
const STILLS = { aspect: 'str', trigger: 'str', continuity: 'bool', faces: 'bool', panels: 'bool', lettering: 'str', page_style: 'str', write_prompt: 'bool', layout: 'str', page_panels: 'num', page_method: 'str', page_color: 'str', panel_checks: 'bool' } as const
const CLIPS = { aspect: 'str', trigger: 'str', duration: 'num', continuity: 'bool', voices: 'bool', ref_clip: 'bool' } as const

function coerce(kind: Kind, v: unknown, min?: number, max?: number): { value?: unknown; error?: string } {
  if (kind === 'bool') return typeof v === 'boolean' ? { value: v } : v === 'true' || v === 'false' ? { value: v === 'true' } : { error: 'must be true or false' }
  if (kind === 'num') {
    const n = Number(v)
    if (!Number.isFinite(n)) return { error: 'must be a number' }
    return { value: Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n)) }
  }
  if (kind === 'str') return { value: str(v) }
  return kind.includes(str(v)) ? { value: str(v) } : { error: `must be one of ${kind.join(', ')}` }
}

const THINKING_KEYS = ['effort', 'budget', 'helpers', ...HELPERS.map((h) => h.id), 'show', 'keep', 'scripts']
const LEVELS = 'off, low, medium, high, max'

/** A thinking level from a tool argument: "on" = medium; null / "default" / "auto" = back to the default (`unset`). */
function levelOf(v: unknown, also: string[] = []): { value?: ThinkingEffort | 'story'; unset?: boolean; error?: string } {
  const s = v === null ? 'default' : str(v).trim().toLowerCase()
  if (s === 'default' || s === 'auto') return { unset: true }
  if (s === 'on') return { value: 'medium' }
  // Ultra (multi-agent workflows) is for chats, not stories.
  if (isEffort(s) && s !== 'ultra') return { value: s }
  if (also.includes('story') && (s === 'story' || s === 'same' || s === 'narrator')) return { value: 'story' }
  return { error: `must be ${LEVELS}${also.length ? `, ${also.join(', ')}` : ''} or null for the default` }
}

/** update_story's `thinking` object (and the `reasoning` / `effort` shorthands) → a StoryThinking change. */
function thinkingFrom(obj: Record<string, unknown>, cur: StoryThinking | undefined, errors: string[]): Partial<StoryThinking> {
  const out: Partial<StoryThinking> = {}
  const helper: Partial<Record<StoryHelper, ThinkingEffort | 'story' | undefined>> = { ...cur?.helper }
  let helperSet = false
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'effort') {
      const l = levelOf(v)
      if (l.error || l.value === 'story') errors.push(`thinking.effort ${l.error ?? `must be ${LEVELS}`}`)
      else out.effort = l.value as ThinkingEffort | undefined
    } else if (k === 'budget') {
      const n = Number(v)
      if (v === null || v === 'default') out.budget = undefined
      else if (!Number.isFinite(n) || n < THINK_BUDGET.min || n > THINK_BUDGET.max) errors.push(`thinking.budget must be a number of tokens from ${THINK_BUDGET.min} to ${THINK_BUDGET.max}, or null for the level’s own`)
      else out.budget = Math.round(n)
    } else if (k === 'helpers') {
      const l = levelOf(v, ['story'])
      if (l.error) errors.push(`thinking.helpers ${l.error}`)
      else out.helpers = l.value
    } else if (HELPERS.some((h) => h.id === k)) {
      const l = levelOf(v, ['story'])
      if (l.error) errors.push(`thinking.${k} ${l.error}`)
      else {
        helper[k as StoryHelper] = l.value
        helperSet = true
      }
    } else if (k === 'show') {
      const s = str(v) === 'folded' ? 'collapsed' : str(v)
      if (s === 'collapsed' || s === 'open' || s === 'hidden') out.show = s
      else errors.push('thinking.show must be collapsed, open or hidden')
    } else if (k === 'keep') {
      if (v === 'last' || v === 'all' || v === 'none') out.keep = v
      else errors.push('thinking.keep must be last (the last few passages), all or none')
    } else if (k === 'scripts') {
      const s = v === true ? 'format' : v === false ? 'think' : str(v)
      if (s === 'format' || s === 'think') out.scripts = s
      else errors.push('thinking.scripts must be format (a script’s reply format wins; that turn runs without thinking) or think')
    } else errors.push(`thinking.${k} isn’t a thinking setting (${THINKING_KEYS.join(', ')})`)
  }
  if (helperSet) out.helper = helper
  return out
}

function settingsPatch(raw: Record<string, unknown>, cur: AdventureSettings): { patch: Partial<AdventureSettings>; errors: string[] } {
  const patch: Partial<AdventureSettings> = {}
  const errors: string[] = []
  let thinking: Partial<StoryThinking> | undefined
  for (const [k, v] of Object.entries(raw)) {
    // Thinking: the object, or the narrator's level on its own ("reasoning" / "effort", "on" = medium).
    if (k === 'thinking' || k === 'reasoning' || k === 'effort') {
      const obj = k !== 'thinking' ? { effort: v } : v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
      if (!obj) errors.push(`settings.thinking must be an object (${THINKING_KEYS.join(', ')})`)
      else thinking = { ...thinking, ...thinkingFrom(obj, { ...cur.thinking, ...thinking }, errors) }
      continue
    }
    if (k === 'model') {
      if (!str(v)) patch.llm = undefined
      else {
        const m = modelChoice(str(v))
        if (m) patch.llm = m
        else errors.push(`model: no text model matches "${str(v)}" (list_text_models)`)
      }
      continue
    }
    if (k === 'stills' || k === 'clips') {
      const shape: Record<string, 'str' | 'bool' | 'num'> = k === 'stills' ? STILLS : CLIPS
      const obj = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const [sk, sv] of Object.entries(obj)) {
        // The stills' model settings, as the side panel's image settings set them.
        if (k === 'stills' && sk === 'checkpoint') {
          out.model = str(sv) || undefined
          continue
        }
        if (k === 'stills' && sk === 'loras') {
          out.loras = Array.isArray(sv) ? sv.map((x) => (x && typeof x === 'object' ? { name: str((x as Record<string, unknown>).name), strength: Number((x as Record<string, unknown>).strength ?? 0.8) } : { name: str(x), strength: 0.8 })).filter((l) => l.name) : []
          continue
        }
        // The clips' model settings (steps, sampler, attention…), as the side panel's video settings set them.
        if (k === 'clips' && sk === 'settings') {
          if (sv && typeof sv === 'object' && !Array.isArray(sv)) out.params = mergeImageParams(cur.videoGen?.params, Object.fromEntries(Object.entries(sv as Record<string, unknown>).map(([pk, pv]) => [pk, pv === null ? undefined : pv])))
          else errors.push('clips.settings must be an object of the video model’s settings')
          continue
        }
        if (k === 'stills' && sk === 'settings') {
          if (sv && typeof sv === 'object' && !Array.isArray(sv)) out.params = mergeImageParams(cur.imageGen?.params, Object.fromEntries(Object.entries(sv as Record<string, unknown>).map(([pk, pv]) => [pk, pv === null ? undefined : pv])))
          else errors.push('stills.settings must be an object of the model’s settings')
          continue
        }
        const t = shape[sk]
        if (!t) {
          errors.push(`${k}.${sk} isn’t a setting (${[...Object.keys(shape), ...(k === 'stills' ? ['checkpoint', 'loras', 'settings'] : ['settings'])].join(', ')})`)
          continue
        }
        const c = coerce(t, sv, 1, 60)
        if (c.error) errors.push(`${k}.${sk} ${c.error}`)
        else if (sk === 'lettering' && c.value !== 'model' && c.value !== 'stitch') errors.push('stills.lettering is "model" or "stitch"')
        else if (sk === 'page_style' && !['manga', 'manhwa', 'comic', 'auto'].includes(String(c.value))) errors.push('stills.page_style is manga, manhwa, comic or auto')
        else if (sk === 'page_style') out.pageStyle = c.value === 'auto' ? undefined : c.value
        else if (sk === 'layout' && !['single', 'manga', 'manhwa', 'comic', 'auto'].includes(String(c.value))) errors.push('stills.layout is single, manga, manhwa, comic or auto')
        else if (sk === 'layout') out.layout = c.value === 'auto' ? undefined : c.value
        else if (sk === 'page_method' && !['layout', 'boxes', 'panels', 'auto'].includes(String(c.value))) errors.push('stills.page_method is layout, boxes, panels or auto')
        else if (sk === 'page_color' && !['color', 'bw', 'auto'].includes(String(c.value))) errors.push('stills.page_color is color, bw or auto')
        else if (sk === 'page_method') out.pageMethod = c.value === 'auto' ? undefined : c.value
        else if (sk === 'page_color') out.pageColor = c.value === 'auto' ? undefined : c.value
        else if (sk === 'panel_checks') out.panelChecks = c.value === true ? undefined : false
        else if (sk === 'page_panels') out.pagePanels = Number(c.value) >= 1 ? Math.min(7, Math.round(Number(c.value))) : undefined
        else if (sk === 'lettering') out.lettering = c.value === 'model' ? undefined : c.value
        else out[sk === 'ref_clip' ? 'refClip' : sk === 'write_prompt' ? 'writePrompt' : sk] = c.value
      }
      if (k === 'stills') patch.imageGen = { ...(cur.imageGen ?? {}), ...out }
      else patch.videoGen = { ...(cur.videoGen ?? {}), ...out }
      continue
    }
    if (k === 'story_characters') {
      const obj = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
      const base = cur.storyCast ?? { auto: false, sheets: true, voices: true }
      patch.storyCast = {
        ...base,
        ...(obj.auto !== undefined ? { auto: bool(obj.auto) } : {}),
        ...(obj.sheets !== undefined ? { sheets: bool(obj.sheets) } : {}),
        ...(obj.voices !== undefined ? { voices: bool(obj.voices) } : {}),
        ...(obj.locations !== undefined ? { locations: bool(obj.locations) } : {}),
        ...(['quick', 'angles', 'full'].includes(str(obj.sheet_detail)) ? { sheetDetail: str(obj.sheet_detail) as 'quick' | 'angles' | 'full' } : {})
      }
      continue
    }
    const s = SETTING[k]
    if (!s) {
      errors.push(`settings.${k} isn’t a story setting (${[...Object.keys(SETTING), 'model', 'stills', 'clips', 'story_characters', 'thinking'].join(', ')})`)
      continue
    }
    const c = coerce(s.kind, v, s.min, s.max)
    if (c.error) errors.push(`settings.${k} ${c.error}`)
    else (patch as Record<string, unknown>)[s.key] = c.value === '' ? undefined : c.value
  }
  if (thinking) {
    const t = thinkingPatch(cur, thinking)
    patch.thinking = t.thinking
    if (t.reasoning !== cur.reasoning) patch.reasoning = t.reasoning
  }
  return { patch, errors }
}

// ─── tools ───────────────────────────────────────────────────────────────────

const editTurn: AppTool = {
  spec: {
    name: 'edit_story_turn',
    group: 'stories',
    description:
      'Change the turns of a story being played, like the play screen: edit (rewrite a turn’s text), delete (take any turn out; asks first), redo (bring back what undo took), version (switch a passage to another of its Retry versions: a number, "next" or "previous"), list (the turns with numbers and ids). Turn = id, its number, or "last".',
    parameters: {
      type: 'object',
      properties: {
        adventure: { type: 'string', description: 'Adventure id or title.' },
        action: { type: 'string', enum: ['list', 'edit', 'delete', 'redo', 'version'] },
        turn: { type: 'string', description: 'Turn id, number (1 = the opening) or "last".' },
        text: { type: 'string', description: 'edit: the new text.' },
        version: { type: 'string', description: 'version: 1-based number, "next" or "previous".' },
        from: { type: 'number', description: 'list: from this turn number (default: the last 12).' },
        confirm: { type: 'boolean', description: 'delete: only after the user said yes.' }
      },
      required: ['adventure', 'action']
    }
  },
  ui: { running: 'Editing the story', done: 'Edited the story', icon: PenLine, detail: 'action' },
  async run(args, ctx) {
    await ensureStoryData()
    const adv = adventureOf(args.adventure)
    if (!adv) return notFound(args.adventure)
    const action = str(args.action)
    if (action === 'list') {
      const from = Math.max(1, Math.round(num(args.from, 1, adv.actions.length || 1, Math.max(1, adv.actions.length - 11))))
      return ok({ story: adv.title, turns: adv.actions.slice(from - 1, from + 39).map((a, i) => turnLine(a, i + from - 1)), total: adv.actions.length, redo: adv.redo.length })
    }
    if (action === 'redo') {
      const back = await redoTurn(adv.id)
      if (!back) return ok({ note: 'Nothing to redo.' })
      return ok({ redone: turnLine(back, adv.actions.length) })
    }
    const t = turnOf(adv, args.turn, action === 'version')
    if (!t) return fail(`No turn "${str(args.turn)}" (1–${adv.actions.length}, an id, or "last").`)
    const n = adv.actions.indexOf(t)
    if (action === 'edit') {
      const text = str(args.text).trim()
      if (!text) return fail('edit needs text.')
      await editPassage(adv.id, t.id, text)
      return ok({ edited: turnLine({ ...t, text }, n) })
    }
    if (action === 'delete') {
      if (t.type === 'start' && n === 0) return fail('The opening can’t be deleted (edit it instead).')
      if (!confirmed(args, ctx, 'unsafe')) return ask(`Deleting turn ${n + 1} (“${clipText(t.text, 80)}”) takes it out for good. Ask the user; call again with confirm: true after a yes.`)
      await removePassage(adv.id, t.id)
      return ok({ deleted: n + 1 })
    }
    if (action === 'version') {
      const alts = t.alternates ?? [t.text]
      if (alts.length < 2) return fail('That passage has only one version (story_turn retry makes another).')
      const at = Math.max(0, alts.indexOf(t.text))
      const v = str(args.version).toLowerCase()
      const i = v === 'next' ? (at + 1) % alts.length : v === 'previous' || v === 'prev' ? (at - 1 + alts.length) % alts.length : Math.round(num(v, 1, alts.length, at + 1)) - 1
      // Each version keeps its own game state and living-world read (read when it has none yet).
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: cur.actions.map((a) => (a.id === t.id ? { ...withVersion(a, alts[i]), ...withDirection(a, alts[i]) } : a)), updatedAt: Date.now() }))
      passageChanged(adv.id, t.id)
      return ok({ turn: n + 1, version: `${i + 1} of ${alts.length}`, text: clipText(alts[i], 400) })
    }
    return fail('action is list, edit, delete, redo or version.')
  }
}

const updateStory: AppTool = {
  spec: {
    name: 'update_story',
    group: 'stories',
    description:
      'Change a scenario or adventure the way its Details, Plot and settings panels do: title, description, tags, the opening (scenarios), plot (AI instructions, Plot Essentials, Author’s Note, Story Summary, third person), cover (an image asset id, or "" to remove), forget older memory-bank facts (the story’s memory itself: story_memory), and — for adventures — settings: model ("connectorId::model" or a model name), context_length, response_length, temperature, top_k, top_p, memory_bank (the story’s Memory switch), auto_summarize, safety, auto_see / auto_animate / auto_narrate, image_model / video_model (recipe ids), bubbles, cast_voices, living_world (default on: after each passage the story model notes what the other characters want and will do next so they act on their own; new scenes open on the place, the story’s own rules are restated every turn, slips like a closing “What do you do?” are tidied out), suggest_replies (up to three suggested replies as chips over the turn box; default on while the living world is, on without it = a short call per passage), info_panel (the INFO box under each passage with where things stand — date, place, health, inventory, relationships, the story game’s numbers — and any status box the story’s own instructions ask the narrator for; off = no box and the narrator writes only the story, the game keeps running unseen; on for a story with no box gives it a starter one Stitch keeps after every passage), stills { aspect, trigger, continuity, faces, panels (a busy moment as one page of panels), lettering (model | stitch), page_style (manga | manhwa | comic | auto), write_prompt (the story model writes the picture’s prompt), layout (single | manga | manhwa | comic | auto — every See as a manga / manhwa / comic page the story model storyboards, every line, thought and narration lettered; auto = a page when the story’s image style is Manga or its look says manhwa), page_panels (panels a page at most, 1–7; 0 = as the moment needs), page_method (layout = the image editor fills the page’s coloured layout in one render | boxes = a layout-box model (MOSS-Image, Ideogram 4) draws it from boxes, the editor puts the characters in | panels = each panel painted by the stills’ model, put together and lettered by Stitch | auto), page_color (color | bw = black and white with screentone | auto = manga black and white, the rest colour), panel_checks (look at every panel with a vision model and repair / redraw disfigured ones; default on while one is set up), checkpoint, loras [{ name, strength }], settings { sampler, scheduler, steps, cfg, seed, quality, width, height, hires, hiresScale, hiresUpscaler, hiresDenoise… of the stills’ model — recipe_params lists them; on Automatic only the hires fix applies; null clears one } }, clips { aspect, trigger, duration, continuity, voices, ref_clip, settings { steps, sampler, scheduler, cfg, shift, seed… of the clips’ video model — recipe_params lists them; null clears one } }, story_characters { auto, sheets, voices, sheet_detail, locations (paint location sheets on their own) }, thinking { effort (the narrator: off / low / medium / high / max — the model runs the nearest level it has; null = the default, Low), budget (about how many tokens it thinks, 256–32768, on models that take a budget; null = the level’s own), helpers (the scene director, who says what, summary & memories, story characters, covers: a level or "story" = like the narrator; default off), director / speakers / upkeep / characters / writing / world (one helper — world = the living world’s read; "default" = helpers), show (collapsed / open / hidden), keep (last = the last few passages keep their thinking, all, none), scripts (format = a script’s reply format wins and that turn runs without thinking, or think) } — get_story says which levels the model has (none = it doesn’t think); "reasoning" / "effort" alone set the narrator’s level, theme, text_style and other display switches. Only what’s given changes.',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string', description: 'Scenario or adventure id or title.' },
        title: { type: 'string' },
        description: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        opening: { type: 'string', description: 'Scenarios: the opening.' },
        plot: {
          type: 'object',
          properties: {
            ai_instructions: { type: 'string' },
            plot_essentials: { type: 'string' },
            authors_note: { type: 'string' },
            story_summary: { type: 'string' },
            third_person: { type: 'boolean' },
            writing_guide: { type: 'boolean', description: "Stitch's writing guide before the story's own instructions (default on)." },
            play_out_turn: { type: 'boolean', description: "The narrator opens each passage by playing out the player's turn — their words as dialogue, typos fixed (default on). false = only what the world does with it." }
          }
        },
        cover: { type: 'string', description: 'Image asset id for the cover; "" removes it. (paint_story_cover paints a new one.)' },
        forget_memories: { type: 'array', items: { type: 'string' }, description: 'Adventures: older memory-bank fact ids to forget (list_memories lists them).' },
        list_memories: { type: 'boolean', description: 'Adventures: also return the older memory-bank facts.' },
        settings: { type: 'object', description: 'Adventures: settings to change (see the description).' }
      },
      required: ['story']
    }
  },
  ui: { running: 'Updating the story', done: 'Updated the story', icon: BookMarked, detail: 'story' },
  async run(args) {
    await ensureStoryData(['connectors'])
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const changed: string[] = []
    const errors: string[] = []
    const top: Partial<Adventure & Scenario> = {}
    if (args.title !== undefined && str(args.title).trim()) (top.title = str(args.title).trim()), changed.push('title')
    if (args.description !== undefined) (top.description = str(args.description)), changed.push('description')
    if (Array.isArray(args.tags)) (top.tags = args.tags.map(str).filter(Boolean).slice(0, 30)), changed.push('tags')
    if (args.opening !== undefined) {
      if (hit.kind !== 'scenario') errors.push('opening: an adventure’s opening is its first turn (edit_story_turn edit turn 1)')
      else (top.opening = str(args.opening)), changed.push('opening')
    }
    if (args.cover !== undefined) {
      const id = str(args.cover)
      if (id && db.get('assets', id)?.kind !== 'image') errors.push(`cover: "${id}" isn’t a picture in the library`)
      else (top.coverAssetId = id || undefined), changed.push(id ? 'cover' : 'cover removed')
    }
    const p = (args.plot && typeof args.plot === 'object' ? args.plot : undefined) as Record<string, unknown> | undefined
    const plotPatch = p
      ? {
          ...(p.ai_instructions !== undefined ? { aiInstructions: str(p.ai_instructions) } : {}),
          ...(p.plot_essentials !== undefined ? { plotEssentials: str(p.plot_essentials) } : {}),
          ...(p.authors_note !== undefined ? { authorsNote: str(p.authors_note) } : {}),
          ...(p.story_summary !== undefined ? { storySummary: str(p.story_summary) } : {}),
          ...(p.third_person !== undefined ? { thirdPerson: bool(p.third_person) } : {}),
          // Unset = on, as the plot editor's switches store them.
          ...(p.writing_guide !== undefined ? { writingGuide: bool(p.writing_guide) ? undefined : false } : {}),
          ...(p.play_out_turn !== undefined ? { playOut: bool(p.play_out_turn) ? undefined : false } : {})
        }
      : {}
    if (Object.keys(plotPatch).length) changed.push(...Object.keys(plotPatch).map((k) => `plot.${k}`))
    let settings: Partial<AdventureSettings> = {}
    if (args.settings && typeof args.settings === 'object') {
      if (hit.kind !== 'adventure') errors.push('settings belong to adventures (a story being played); scenarios hand their defaults over at start')
      else {
        const r = settingsPatch(args.settings as Record<string, unknown>, hit.doc.settings)
        errors.push(...r.errors)
        settings = r.patch
        changed.push(...Object.keys(settings).map((k) => `settings.${k}`))
      }
    }
    const forget = Array.isArray(args.forget_memories) ? args.forget_memories.map(str) : []
    if (forget.length && hit.kind !== 'adventure') errors.push('memories belong to adventures')
    if (errors.length) return fail(errors.join('; '))
    if (!changed.length && !forget.length) {
      if (bool(args.list_memories) && hit.kind === 'adventure') return ok({ memories: hit.doc.memories.map((m) => ({ id: m.id, text: clipText(m.text, 240) })) })
      return fail('Nothing to change — pass what to update.')
    }
    await writeStory(hit, (cur) => ({
      ...top,
      ...(Object.keys(plotPatch).length ? { plot: { ...cur.plot, ...plotPatch, enabled: { ...cur.plot.enabled, ...(plotPatch.storySummary !== undefined ? { storySummary: true } : {}), ...(plotPatch.thirdPerson !== undefined ? { thirdPerson: true } : {}) } } } : {}),
      // The info panel switched on for a story with nothing to show gets its starter box (as the switch does).
      ...(hit.kind === 'adventure' && Object.keys(settings).length
        ? settings.infoPanel !== undefined
          ? infoPanelPatch({ ...(cur as Adventure), settings: { ...(cur as Adventure).settings, ...settings } }, settings.infoPanel)
          : { settings: { ...(cur as Adventure).settings, ...settings } }
        : {}),
      ...(forget.length ? { memories: (cur as Adventure).memories.filter((m) => !forget.includes(m.id)) } : {})
    }))
    const fresh = hit.kind === 'adventure' ? db.get('adventures', hit.doc.id) : undefined
    if (fresh && settings.infoPanel) trackLatest(fresh)
    return ok({ story: hit.doc.title, changed: [...changed, ...(forget.length ? [`forgot ${forget.length} memories`] : [])], ...(bool(args.list_memories) && fresh ? { memories: fresh.memories.map((m) => ({ id: m.id, text: clipText(m.text, 240) })) } : {}) })
  }
}

const storyCast: AppTool = {
  spec: {
    name: 'story_cast',
    group: 'stories',
    description:
      'The cast of a scenario or adventure and who the player is: list (cast members and the player), add (the user’s characters by name — they join as story cards that follow their profile), remove, refresh (rebuild cast cards from the characters’ profiles), set_player (adventures: play as "persona" = the user’s profile, "character" = one of their characters, or "story" = the story’s own hero with an optional hero_name).',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string' },
        action: { type: 'string', enum: ['list', 'add', 'remove', 'refresh', 'set_player'] },
        characters: { type: 'array', items: { type: 'string' }, description: 'add / remove: names.' },
        as: { type: 'string', enum: ['persona', 'character', 'story'] },
        character: { type: 'string', description: 'set_player as character: name or id.' },
        hero_name: { type: 'string' }
      },
      required: ['story', 'action']
    }
  },
  ui: { running: 'Changing the cast', done: 'Changed the cast', icon: Users, detail: 'action' },
  async run(args) {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const action = str(args.action)
    const castList = (cards: StoryCard[]): string[] => castMembers(cards).map((m) => db.get('characters', m.characterId)?.name ?? m.card.name)
    const player = (a: Adventure): Record<string, unknown> => ({ as: a.player.as ?? 'unset', name: a.player.name, ...(a.player.characterId ? { character: db.get('characters', a.player.characterId)?.name } : {}) })
    if (action === 'list') return ok({ story: hit.doc.title, cast: castList(hit.doc.cards), ...(hit.kind === 'adventure' ? { player: player(hit.doc) } : {}) })
    if (action === 'add' || action === 'remove') {
      const chars = findCharacters(args.characters)
      if (!chars.length) return fail('Name the user’s characters (list_characters shows them).')
      await writeStory(hit, (cur) => ({ cards: action === 'add' ? addToCast(cur.cards, chars) : chars.reduce((cards, c) => removeFromCast(cards, c.id), cur.cards) }))
      const fresh = (hit.kind === 'adventure' ? db.get('adventures', hit.doc.id) : db.get('scenarios', hit.doc.id)) ?? hit.doc
      return ok({ story: hit.doc.title, cast: castList(fresh.cards) })
    }
    if (action === 'refresh') {
      await writeStory(hit, (cur) => ({
        cards: cur.cards.map((card) => {
          const c = card.cast && card.characterId ? db.get('characters', card.characterId) : undefined
          return c ? refreshCastCard(card, c) : card
        })
      }))
      return ok({ story: hit.doc.title, refreshed: castList(hit.doc.cards) })
    }
    if (action === 'set_player') {
      if (hit.kind !== 'adventure') return fail('Who the player is belongs to an adventure (start_story sets it for a new one).')
      const as = str(args.as) as 'persona' | 'character' | 'story'
      if (!['persona', 'character', 'story'].includes(as)) return fail('as is persona, character or story.')
      const c = as === 'character' ? findCharacter(args.character) : undefined
      if (as === 'character' && !c) return fail(`No character "${str(args.character)}".`)
      const fields = playerFields({ as, characterId: c?.id, name: str(args.hero_name).trim() || undefined })
      await db.update('adventures', hit.doc.id, (cur) => ({ ...cur, player: { ...cur.player, ...fields }, cards: c ? withoutCastMember(cur.cards, c.id) : cur.cards, updatedAt: Date.now() }))
      return ok({ story: hit.doc.title, player: player(db.get('adventures', hit.doc.id) ?? hit.doc) })
    }
    return fail('action is list, add, remove, refresh or set_player.')
  }
}

const makeStoryCharacters: AppTool = {
  spec: {
    name: 'make_story_characters',
    group: 'stories',
    generative: true,
    description:
      'Turn a story’s character cards into Stitch characters (side panel → Story cards → Make character / Make all): the story model reads how the story describes them, then a portrait in the story’s image style, a character sheet and a designed voice are made, as the story’s settings say. Give card names, or nothing for all (also retries unfinished ones).',
    parameters: { type: 'object', properties: { story: { type: 'string' }, cards: { type: 'array', items: { type: 'string' }, description: 'Card names (default: all).' } }, required: ['story'] }
  },
  ui: { running: 'Making story characters', done: 'Started story characters', icon: UserRoundCog, detail: 'story' },
  async run(args) {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const ref = refOf(hit)
    const names = Array.isArray(args.cards) ? args.cards.map(str).filter(Boolean) : []
    if (!names.length) {
      const n = await makeAllStoryCharacters(ref)
      return ok({ story: hit.doc.title, started: n, note: n ? 'They’re made in the background (portraits, sheets and voices take a while); Characters → From this story shows them.' : 'Every character card already has its character.' })
    }
    const started: string[] = []
    const missing: string[] = []
    for (const name of names) {
      const card = hit.doc.cards.find((c) => c.type === 'character' && c.name.toLowerCase() === name.toLowerCase()) ?? hit.doc.cards.find((c) => c.type === 'character' && c.name.toLowerCase().includes(name.toLowerCase()))
      if (!card) {
        missing.push(name)
        continue
      }
      const r = await makeStoryCharacter(ref, card.id)
      if (r) started.push(r.character.name)
    }
    return ok({ story: hit.doc.title, started, ...(missing.length ? { no_card: missing } : {}) })
  }
}

const paintCover: AppTool = {
  spec: {
    name: 'paint_story_cover',
    group: 'stories',
    generative: true,
    description: 'Paint a new cover for a scenario or adventure from the story (the story model writes the prompt; characters named on cards keep their faces), the same as "Paint from story". `steer` nudges it. For full control open the cover studio.',
    parameters: { type: 'object', properties: { story: { type: 'string' }, steer: { type: 'string', description: 'What the cover should show or feel like.' } }, required: ['story'] }
  },
  ui: { running: 'Painting a cover', done: 'Started a cover', icon: ImagePlus, detail: 'story' },
  async run(args, ctx) {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const job = await generateCover({ collection: hit.kind === 'adventure' ? 'adventures' : 'scenarios', id: hit.doc.id }, { steer: str(args.steer).trim() || undefined, quiet: true, background: true, llm: ctx.llm })
    if (!job) return fail('A cover is already being made for this story.')
    ctx.onJobs?.([job.id])
    return ok({ story: hit.doc.title, job: job.id, note: 'It becomes the cover when it’s done.' }, { jobIds: [job.id] })
  }
}

const locationSheets: AppTool = {
  spec: {
    name: 'location_sheets',
    group: 'stories',
    generative: true,
    description:
      'A story’s location sheets: each location card can have six views of the place with nobody in it (establishing, reverse angle, side, from above, closer, at night), painted in the story’s style (Settings → Images → Location sheets when set); stills and clips set there use the view that fits the shot as their place reference. action list = each location card and its views (asset ids); paint = paint cards (names; none = every card without a sheet or with an outdated one; `views` repaints only those views); remove = drop the sheets of the cards named (pictures stay in the library); auto = paint them on their own for new location cards (`on`).',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string' },
        action: { type: 'string', enum: ['list', 'paint', 'remove', 'auto'] },
        cards: { type: 'array', items: { type: 'string' }, description: 'Location card names (default: all).' },
        views: { type: 'array', items: { type: 'string', enum: ['wide', 'reverse', 'side', 'high', 'close', 'night'] }, description: 'paint: only these views (the establishing view stays).' },
        on: { type: 'boolean', description: 'auto: on or off.' }
      },
      required: ['story', 'action']
    }
  },
  // Only painting (now, or automatically from now on) renders; list / remove don't.
  generativeCall: (a) => /^(paint|auto)$/.test(String(a.action ?? '').trim()),
  ui: { running: 'Working on location sheets', done: 'Location sheets', icon: MapIcon, detail: 'story' },
  async run(args) {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const ref = refOf(hit)
    const places = hit.doc.cards.filter(isLocationCard)
    const names = Array.isArray(args.cards) ? args.cards.map((x) => str(x).trim().toLowerCase()).filter(Boolean) : []
    const picked = names.length ? places.filter((c) => names.includes(c.name.toLowerCase()) || names.includes(c.id.toLowerCase()) || names.some((n) => c.name.toLowerCase().includes(n))) : places
    const action = str(args.action)
    if (action === 'list')
      return ok({
        story: hit.doc.title,
        locations: places.map((c) => ({ card: c.name, views: c.sheet?.views ?? {}, painting: !!c.sheet?.pending, outdated: !!c.sheet && c.sheet.sourceSig !== locationSig(c), ...(c.sheet?.error ? { error: c.sheet.error } : {}) })),
        automatic: !!storyCastOf(hit.doc).locations
      })
    if (action === 'auto') {
      const on = bool(args.on)
      await writeStory(hit, (cur) => ('actions' in cur ? { settings: { ...cur.settings, storyCast: { ...storyCastOf(cur), locations: on } } } : { storyCast: { ...storyCastOf(cur), locations: on } }))
      return ok({ story: hit.doc.title, automatic: on })
    }
    if (!places.length) return fail('This story has no location cards. Add one (type location) first.')
    if (names.length && !picked.length) return fail('No such location cards.', { locations: places.map((c) => c.name) })
    if (action === 'remove') {
      for (const c of picked) await clearLocationSheet(ref, c.id)
      return ok({ story: hit.doc.title, removed: picked.map((c) => c.name) })
    }
    const views = Array.isArray(args.views) ? (args.views.map(str).filter((v) => LOCATION_VIEWS.some((x) => x.view === v)) as LocationView[]) : undefined
    const todo = names.length || views?.length ? picked : locationSheetCandidates(hit.doc)
    if (!todo.length) return ok({ story: hit.doc.title, note: 'Every location card already has an up-to-date sheet.' })
    // One after another in the background: the establishing view first, then the rest from it.
    void (async () => {
      for (const c of todo) await makeLocationSheet(ref, c.id, { only: views?.length ? views : undefined, background: true }).catch((err) => console.warn('[location_sheets]', err))
    })()
    return ok({ story: hit.doc.title, painting: todo.map((c) => c.name), note: 'They paint in the background; list shows the views when they’re in.' })
  }
}

const deleteCard: AppTool = {
  spec: {
    name: 'delete_story_card',
    group: 'stories',
    destructive: true,
    description: 'Delete story cards (by name or id) from a scenario or adventure. A cast member is better taken out with story_cast remove.',
    parameters: { type: 'object', properties: { story: { type: 'string' }, cards: { type: 'array', items: { type: 'string' } } }, required: ['story', 'cards'] }
  },
  ui: { running: 'Deleting story cards', done: 'Deleted story cards', icon: BookMarked, detail: 'story' },
  async run(args) {
    await ensureStoryData()
    const hit = findStory(args.story)
    if (!hit) return notFound(args.story)
    const want = (Array.isArray(args.cards) ? args.cards : [args.cards]).map((x) => str(x).trim().toLowerCase()).filter(Boolean)
    const ids = hit.doc.cards.filter((c) => want.includes(c.id.toLowerCase()) || want.includes(c.name.toLowerCase())).map((c) => c.id)
    if (!ids.length) return fail('No such cards.', { cards: hit.doc.cards.map((c) => c.name) })
    await writeStory(hit, (cur) => ({ cards: cur.cards.filter((c) => !ids.includes(c.id)) }))
    return ok({ story: hit.doc.title, deleted: ids.length })
  }
}

const toTimeline: AppTool = {
  spec: {
    name: 'story_to_timeline',
    group: 'stories',
    description: 'Send a story’s pictures, clips and narration to the video Studio as a new timeline, in story order (the play screen’s Send to Studio). open shows it in the editor.',
    parameters: { type: 'object', properties: { adventure: { type: 'string' }, open: { type: 'boolean' } }, required: ['adventure'] }
  },
  ui: { running: 'Building a timeline', done: 'Built a timeline', icon: BookMarked, detail: 'adventure' },
  async run(args) {
    await ensureStoryData(['timelines'])
    const adv = adventureOf(args.adventure)
    if (!adv) return notFound(args.adventure)
    if (!adv.actions.some((a) => a.media?.length)) return fail('This story has no pictures, clips or narration yet (story_media makes them).')
    const tl = await buildTimeline(adv)
    if (bool(args.open)) navigateApp(`/studio/${tl.id}`)
    return ok({ timeline: tl.id, name: tl.name, clips: tl.clips.length })
  }
}

const storyMemory: AppTool = {
  spec: {
    name: 'story_memory',
    group: 'stories',
    description:
      'An adventure’s memory (side panel → Memory) — Hindsight’s system: facts read from the passages as it’s played (the world’s and the player’s own; when / where / who / why, the people, places and things they name, what caused them), observations the memory forms from them (beliefs with their evidence and history), the people, places and things it knows, and standing answers it keeps current (now = where things stand, goal, people, threads = open threads, world). The narrator reads the standing answers and what recall finds every turn. Actions: get (overview); recall { query } = what the narrator would remember for that (with which searches found it); ask { question } = an answer from all of it, with what it cites; facts { entity, type world|experience, limit }; observations { entity, limit }; entities; entity { name } = their observations and facts; add_fact { text, when, type }; edit_fact { id, text }; forget_facts { ids }; add_observation { text }; edit_observation { id, text }; forget_observations { ids }; set_answer { model: now|goal|people|threads|world, text } (the user’s from then on); auto_answer { model } (the memory keeps it current again); refresh { model } (rewrite it now); mission { text } (what the memory should care about); disposition { skepticism, literalism, empathy } (1–5, how ask reasons); remember_now (read every passage not read yet, in the background); rebuild (forget what the story model wrote and read the whole story again — the user’s own stays); on / off (the story’s Memory switch). What the user or you write or edit stays.',
    parameters: {
      type: 'object',
      properties: {
        adventure: { type: 'string' },
        action: {
          type: 'string',
          enum: ['get', 'recall', 'ask', 'facts', 'observations', 'entities', 'entity', 'add_fact', 'edit_fact', 'forget_facts', 'add_observation', 'edit_observation', 'forget_observations', 'set_answer', 'auto_answer', 'refresh', 'mission', 'disposition', 'remember_now', 'rebuild', 'on', 'off']
        },
        query: { type: 'string', description: 'recall: what to look for.' },
        question: { type: 'string', description: 'ask: the question.' },
        id: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        text: { type: 'string' },
        when: { type: 'string', description: 'add_fact: when it happens in the story ("Day 2, evening").' },
        type: { type: 'string', enum: ['world', 'experience'], description: 'experience = the player’s own; world = everything else.' },
        entity: { type: 'string', description: 'facts / observations: only those about this person, place or thing.' },
        name: { type: 'string', description: 'entity: a person, place or thing (any name it goes by).' },
        model: { type: 'string', description: 'set_answer / auto_answer / refresh: now, goal, people, threads, world (or a model id).' },
        skepticism: { type: 'number' },
        literalism: { type: 'number' },
        empathy: { type: 'number' },
        limit: { type: 'number' },
        confirm: { type: 'boolean', description: 'forget_facts / forget_observations / rebuild: only after the user said yes.' }
      },
      required: ['adventure', 'action']
    }
  },
  ui: { running: 'Working on the story’s memory', done: 'The story’s memory', icon: Brain, detail: 'adventure' },
  async run(args, ctx) {
    await ensureStoryData()
    const adv = adventureOf(args.adventure)
    if (!adv) return notFound(args.adventure)
    const action = str(args.action)
    const now = Date.now()
    if (action === 'on' || action === 'off') {
      await db.update('adventures', adv.id, (cur) => ({ ...cur, settings: { ...cur.settings, memoryBank: action === 'on' } }))
      return ok({ story: adv.title, on: action === 'on' })
    }
    const bank = await loadBank(adv)
    const name = (id: string): string => bank.entities.find((e) => e.id === id)?.name ?? id
    const factView = (f: MemFact): Record<string, unknown> => ({ id: f.id, text: f.text, ...(f.when ? { when: f.when } : {}), ...(f.where ? { where: f.where } : {}), type: f.type, kind: f.kind, about: f.entities.map(name), passage: f.turn + 1, ...(f.causes?.length ? { caused_by: f.causes } : {}), ...(f.byUser ? { by_user: true } : {}) })
    const obsView = (o: MemObservation): Record<string, unknown> => ({ id: o.id, text: o.text, facts: o.proof, about: o.entities.map(name), ...(o.history.length ? { versions: o.history.length + 1 } : {}), ...(o.byUser ? { by_user: true } : {}) })
    const modelOf = (key: string): MemModel | undefined => bank.models.find((m) => m.builtin === key || m.id === key || modelTitle(m).toLowerCase() === key.toLowerCase())
    const entityOf = (n: string): MemEntity | undefined => findEntity(bank, n, adv.player.name) ?? bank.entities.find((e) => e.name.toLowerCase().includes(n.toLowerCase()))
    const limit = Math.max(1, Math.min(200, typeof args.limit === "number" ? args.limit : 40))
    if (action === 'get') {
      const s = bankStats(bank)
      return ok({
        story: adv.title,
        on: adv.settings.memoryBank,
        ...s,
        not_read_yet: adv.actions.filter((a, i) => a.type !== 'see' && a.text.trim() && i < adv.actions.length - 3 && !bank.retained[a.id]).length,
        answers: bank.models.map((m) => ({ model: m.builtin ?? m.id, title: modelTitle(m), answer: m.answer || '(not written yet)', ...(m.byUser ? { by_user: true } : {}) })),
        recent_observations: [...bank.observations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12).map(obsView),
        entities: bank.entities.slice(0, 40).map((e) => ({ name: e.name, kind: e.kind, ...(e.aliases.length ? { also: e.aliases } : {}) })),
        mission: bank.mission ?? '(default: everything the narrator needs)',
        disposition: bank.disposition,
        meaning_search: bank.embed ? bank.embed.model : 'off (keywords, the graph and story time)'
      })
    }
    if (action === 'recall') {
      const query = str(args.query ?? args.text).trim()
      if (!query) return fail('recall needs a query.')
      const { vector } = await recallInput(adv, query)
      const found = recall(bank, { text: query, vector, now: adv.actions.length, budget: 1600, playerName: adv.player.name })
      return ok({ story: adv.title, found: found.map((r) => ({ id: r.id, kind: r.kind, text: r.text, ...(r.when ? { when: r.when } : {}), found_by: Object.keys(r.ranks) })) })
    }
    if (action === 'ask') {
      const question = str(args.question ?? args.query ?? args.text).trim()
      if (!question) return fail('ask needs a question.')
      const r = await askMemory(adv.id, question, ctx.signal)
      return ok({ story: adv.title, answer: r.answer, cites: r.cites })
    }
    if (action === 'facts') {
      const e = args.entity ? entityOf(str(args.entity)) : undefined
      if (args.entity && !e) return fail('Nobody / nothing by that name in this memory.', { entities: bank.entities.slice(0, 40).map((x) => x.name) })
      const t = str(args.type)
      const list = bank.facts.filter((f) => (!e || f.entities.includes(e.id)) && (t !== 'world' && t !== 'experience' ? true : f.type === t))
      return ok({ story: adv.title, total: list.length, facts: list.slice(-limit).map(factView) })
    }
    if (action === 'observations') {
      const e = args.entity ? entityOf(str(args.entity)) : undefined
      if (args.entity && !e) return fail('Nobody / nothing by that name in this memory.')
      const list = bank.observations.filter((o) => !e || o.entities.includes(e.id)).sort((a, b) => b.updatedAt - a.updatedAt)
      return ok({ story: adv.title, total: list.length, observations: list.slice(0, limit).map(obsView) })
    }
    if (action === 'entities') {
      const count = (id: string): number => bank.facts.filter((f) => f.entities.includes(id)).length
      return ok({ story: adv.title, entities: [...bank.entities].sort((a, b) => count(b.id) - count(a.id)).map((e) => ({ name: e.name, kind: e.kind, facts: count(e.id), ...(e.aliases.length ? { also: e.aliases } : {}) })) })
    }
    if (action === 'entity') {
      const e = entityOf(str(args.name ?? args.entity))
      if (!e) return fail('Nobody / nothing by that name in this memory.', { entities: bank.entities.slice(0, 40).map((x) => x.name) })
      return ok({ story: adv.title, name: e.name, kind: e.kind, also: e.aliases, observations: bank.observations.filter((o) => o.entities.includes(e.id)).map(obsView), facts: bank.facts.filter((f) => f.entities.includes(e.id)).slice(-limit).map(factView) })
    }
    const text = str(args.text).trim()
    if (action === 'add_fact') {
      if (!text) return fail('add_fact needs text.')
      const turn = Math.max(0, adv.actions.length - 1)
      const id = nanoid(8)
      await editBank(adv.id, (b) => ({ ...b, facts: [...b.facts, { id, text, ...(str(args.when).trim() ? { when: str(args.when).trim() } : {}), kind: 'state', type: str(args.type) === 'experience' ? 'experience' : 'world', entities: entitiesIn(b, text, adv.player.name), turn, actionId: adv.actions[turn]?.id ?? '', sig: '', at: now, byUser: true }], pending: [...b.pending, id] }))
      return ok({ story: adv.title, added: id })
    }
    if (action === 'edit_fact') {
      const id = str(args.id)
      if (!bank.facts.some((f) => f.id === id) || !text) return fail('edit_fact needs the id of a fact (facts lists them) and text.')
      await editBank(adv.id, (b) => ({ ...b, facts: b.facts.map((f) => (f.id === id ? { ...f, text, byUser: true, vec: undefined } : f)) }))
      return ok({ story: adv.title, edited: id })
    }
    if (action === 'forget_facts' || action === 'forget_observations') {
      const ids = Array.isArray(args.ids) ? args.ids.map(str) : [str(args.id)].filter(Boolean)
      const facts = action === 'forget_facts'
      const hits = facts ? bank.facts.filter((f) => ids.includes(f.id)) : bank.observations.filter((o) => ids.includes(o.id))
      if (!hits.length) return fail(`No ${facts ? 'facts' : 'observations'} with those ids.`)
      if (!confirmed(args, ctx, 'caution')) return ask(`Forget ${hits.length} ${facts ? 'fact' : 'observation'}${hits.length === 1 ? '' : 's'} from the memory of “${adv.title}”? Ask the user; call again with confirm: true after a yes.`)
      await editBank(adv.id, (b) =>
        facts
          ? { ...b, facts: b.facts.filter((f) => !ids.includes(f.id)), pending: b.pending.filter((x) => !ids.includes(x)), observations: b.observations.map((o) => ({ ...o, facts: o.facts.filter((x) => !ids.includes(x)) })) }
          : { ...b, observations: b.observations.filter((o) => !ids.includes(o.id)) }
      )
      return ok({ story: adv.title, forgot: hits.length })
    }
    if (action === 'add_observation') {
      if (!text) return fail('add_observation needs text.')
      const turn = Math.max(0, adv.actions.length - 1)
      const id = nanoid(8)
      await editBank(adv.id, (b) => ({ ...b, observations: [...b.observations, { id, text, entities: entitiesIn(b, text, adv.player.name), facts: [], proof: 0, history: [], from: turn, to: turn, at: now, updatedAt: now, byUser: true }] }))
      return ok({ story: adv.title, added: id })
    }
    if (action === 'edit_observation') {
      const id = str(args.id)
      if (!bank.observations.some((o) => o.id === id) || !text) return fail('edit_observation needs the id of an observation (observations lists them) and text.')
      await editBank(adv.id, (b) => ({ ...b, observations: b.observations.map((o) => (o.id === id ? { ...o, text, byUser: true, history: [...o.history, { text: o.text, at: o.updatedAt, facts: o.facts, reason: 'Edited' }], updatedAt: now, vec: undefined } : o)) }))
      return ok({ story: adv.title, edited: id })
    }
    if (action === 'set_answer' || action === 'auto_answer' || action === 'refresh') {
      const m = modelOf(str(args.model))
      if (!m) return fail('Which answer? model: now, goal, people, threads or world.', { models: bank.models.map((x) => x.builtin ?? x.id) })
      if (action === 'refresh') {
        await refreshModel(adv.id, m.id)
        return ok({ story: adv.title, model: modelTitle(m), answer: bankOf(adv.id)?.models.find((x) => x.id === m.id)?.answer ?? '' })
      }
      if (action === 'auto_answer') {
        await editBank(adv.id, (b) => ({ ...b, models: b.models.map((x) => (x.id === m.id ? { ...x, byUser: false, seen: 0 } : x)) }))
        return ok({ story: adv.title, model: modelTitle(m), note: 'The memory keeps it current again (it’s rewritten after the next turn).' })
      }
      if (!text) return fail('set_answer needs text.')
      await editBank(adv.id, (b) => ({ ...b, models: b.models.map((x) => (x.id === m.id ? { ...x, answer: text, byUser: true, history: x.answer ? [...x.history, { answer: x.answer, at: x.refreshedAt }] : x.history, refreshedAt: now } : x)) }))
      return ok({ story: adv.title, model: modelTitle(m), answer: text })
    }
    if (action === 'mission') {
      await editBank(adv.id, (b) => ({ ...b, mission: text || undefined }))
      return ok({ story: adv.title, mission: text || '(default)' })
    }
    if (action === 'disposition') {
      const clamp = (v: unknown, cur: number): number => (typeof v === 'number' ? Math.max(1, Math.min(5, Math.round(v))) : cur)
      await editBank(adv.id, (b) => ({ ...b, disposition: { skepticism: clamp(args.skepticism, b.disposition.skepticism), literalism: clamp(args.literalism, b.disposition.literalism), empathy: clamp(args.empathy, b.disposition.empathy) } }))
      return ok({ story: adv.title, disposition: bankOf(adv.id)?.disposition })
    }
    if (action === 'remember_now') {
      if (!adv.settings.memoryBank) return fail('Memory is off for this story (action on switches it on).')
      void rememberAll(adv.id)
      return ok({ story: adv.title, note: 'Reading every passage not read yet, in the background (facts, then observations and the standing answers); get shows it as it grows. A new turn stops it.' })
    }
    if (action === 'rebuild') {
      if (!confirmed(args, ctx, 'caution')) return ask(`This forgets every fact, observation and standing answer the story model wrote for “${adv.title}” and reads the whole story again (the user’s own stay). Ask the user; call again with confirm: true after a yes.`)
      void rebuildMemory(adv.id)
      return ok({ story: adv.title, note: 'Reading the whole story again in the background.' })
    }
    return fail(`Unknown action ${action}.`)
  }
}

// ─── The story's game ────────────────────────────────────────────────────────

const gnorm = (s: unknown): string =>
  str(s)
    .toLowerCase()
    .replace(/^\/+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
const named = <T extends { name: string }>(xs: T[], n: unknown): T | undefined => xs.find((x) => gnorm(x.name) === gnorm(n)) ?? xs.find((x) => gnorm(n).length > 2 && gnorm(x.name).includes(gnorm(n)))
const KIND_OF: Record<string, VarKind> = { text: 'text', string: 'text', number: 'number', stat: 'number', int: 'number', flag: 'flag', bool: 'flag', boolean: 'flag', yesno: 'flag', list: 'list', inventory: 'list', array: 'list' }

/** A variable from an agent's arguments (`base` = the one being edited). */
function varFrom(args: Record<string, unknown>, base?: StoryVar): StoryVar | string {
  const name = str(args.name ?? base?.name).trim()
  if (!name) return 'A var needs a name.'
  const kind = KIND_OF[gnorm(args.kind)] ?? base?.kind ?? 'text'
  const v: StoryVar = { ...(base ?? { id: nanoid(8) }), name, kind }
  if (args.hint !== undefined) v.hint = str(args.hint) || undefined
  if (args.show !== undefined) v.show = bool(args.show)
  if (kind === 'number') {
    if (args.min !== undefined) v.min = num(args.min, -1e9, 1e9, 0)
    if (args.max !== undefined) v.max = num(args.max, -1e9, 1e9, 100)
    if (args.step !== undefined) v.step = num(args.step, 1, 1e9, 1)
    v.min ??= 0
    v.max ??= 100
    if (Array.isArray(args.levels)) {
      v.levels = (args.levels as Record<string, unknown>[])
        .filter((l) => l && str(l.name))
        .map((l) => ({ id: nanoid(8), name: str(l.name), min: num(l.min, -1e9, 1e9, v.min ?? 0), max: num(l.max, -1e9, 1e9, v.max ?? 100), prompt: str(l.prompt) }))
    }
  } else if (base?.kind === 'number') {
    delete v.min
    delete v.max
    delete v.step
    delete v.levels
  }
  if (args.start !== undefined) v.start = coerceVar(v, args.start)
  return v
}

function gameSummary(game: StoryGame | undefined, adv?: Adventure): Record<string, unknown> {
  if (!game) return { on: false, note: 'No game yet — setup proposes one from the story, or add vars / events / endings.' }
  const out: Record<string, unknown> = {
    on: game.enabled !== false,
    title: game.title ?? 'INFO',
    vars: game.vars.map((v) => ({ name: v.name, kind: v.kind, ...(v.hint ? { hint: v.hint } : {}), ...(v.start !== undefined ? { start: v.start } : {}), ...(v.kind === 'number' ? { min: v.min, max: v.max, ...(v.levels?.length ? { levels: v.levels.map((l) => `${l.name} ${l.min}–${l.max}: ${clipText(l.prompt, 80)}`) } : {}) } : {}), shown: v.show ?? v.kind !== 'list' })),
    events: game.events.map((e) => ({ name: e.name, when: e.when, what: clipText(e.what, 160) })),
    story_events: game.storyEvents !== false,
    endings: game.endings.map((e) => ({ name: e.name, conditions: clipText(e.conditions, 160), ...(e.requires?.conds.length ? { only_while: rulesText(game, e.requires) } : {}), min_turn: e.minTurn ?? DEFAULT_ENDING_TURN, ...(e.rarity ? { rarity: e.rarity } : {}), ...(adv ? { reached: !!adv.endings?.some((r) => r.id === e.id) } : {}) })),
    ...(game.pictures?.length ? { pictures: game.pictures.map((p) => ({ name: p.name, asset: p.assetId, ...(p.when ? { when: p.when } : {}) })) } : {}),
    ending_every: game.endingEvery ?? DEFAULT_ENDING_EVERY,
    commands: game.commands.map((c) => ({ name: `/${c.name}`, description: c.description, aside: !!c.aside }))
  }
  if (adv) {
    const state = stateBefore(adv.actions)
    const turn = turnAt(adv.actions)
    const values = valuesOf(game, state)
    out.now = {
      turn,
      values: Object.fromEntries(game.vars.map((v) => [v.name, formatValue(v, values[v.id])])),
      events: eventsNow(game, state, turn + 1).map((e) => ({ name: e.name, state: e.state, ...(e.when ? { when: e.when } : {}), ...(e.planned ? {} : { set_up_by_the_story: true }) })),
      endings_reached: (adv.endings ?? []).map((r) => ({ name: r.name, turn: r.turn, ...(r.epilogue ? { epilogue: clipText(r.epilogue, 400) } : {}) })),
      ...(state?.picture ? { picture: game.pictures?.find((p) => p.id === state.picture)?.name } : {})
    }
  }
  return out
}

const storyGame: AppTool = {
  spec: {
    name: 'story_game',
    group: 'stories',
    description:
      'A story’s game (play side panel → Adventure → Game; the scenario editor’s Game tab) — the systems Stitch keeps after every passage, so a story plays like a game on any model: a box under each passage with its state (vars: text such as the date / time / location / weather, numbers with levels whose notes steer the narrator while the number is in range, yes / no flags, lists such as an inventory), events (planned ones with when + what, woven into the story once due, plus ones the story sets up itself; each upcoming / due / active / done / failed / missed), endings (conditions checked every few turns from their minimum turn → an ending card with an epilogue; the story can go on) and slash commands (built in: /recap /inner /diary /ooc /suggest answer out of the story, /timeskip /describe /twist play the next turn; plus the story’s own and the user’s). Actions: get (the game, and for an adventure where things stand now); setup (the story model proposes the game from the story — adds what’s missing); on / off; set { title, story_events, ending_every }; add_var / edit_var { name, kind text|number|flag|list, hint, start, min, max, step, show, levels [{ name, min, max, prompt }] }; remove_var { name }; add_event { name, when, what }; remove_event { name }; add_ending { name, conditions (in words, judged strictly; may be empty with rules), rules [{ var, op at-least|at-most|is|is-not|has|lacks, value }] + match all|any (checked by code on the state after each passage — an ending whose rules don’t hold is never reached, one with rules and no conditions is reached as soon as they hold; the first ending in the list wins when several are met), min_turn, rarity common|rare|epic|legendary, hint, epilogue }; remove_ending { name }; add_picture { asset (an image asset id), name, when } — the creator’s own scene pictures: after each passage the game picks the one that fits (or none) and shows it under the passage, nothing rendered; remove_picture { name }; add_command { name, description, prompt ({{input}}, {{input|what to use without it}}, {{user}}), aside }; remove_command { name }; for adventures only: values { values: { "<var name>": value } } (set where things stand now), event { name, state } (or state "remove" for one the story set up), track (read the latest passage again), command { name, input } (run a slash command: out-of-story ones answer apart, the others play the next turn).',
    parameters: {
      type: 'object',
      properties: {
        story: { type: 'string', description: 'The adventure or scenario (id or title).' },
        action: {
          type: 'string',
          enum: ['get', 'setup', 'on', 'off', 'set', 'add_var', 'edit_var', 'remove_var', 'add_event', 'remove_event', 'add_ending', 'remove_ending', 'add_picture', 'remove_picture', 'add_command', 'remove_command', 'values', 'event', 'track', 'command']
        },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['text', 'number', 'flag', 'list'] },
        hint: { type: 'string' },
        start: { description: 'The value at the start (a number, true / false, a list as an array or "a, b").' },
        min: { type: 'number' },
        max: { type: 'number' },
        step: { type: 'number', description: 'Most a number moves in one turn.' },
        show: { type: 'boolean', description: 'In the box under each passage.' },
        levels: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' }, prompt: { type: 'string' } } } },
        when: { type: 'string' },
        what: { type: 'string' },
        conditions: { type: 'string' },
        rules: {
          type: 'array',
          description: 'add_ending: rules on the state, e.g. [{ "var": "Trust", "op": "at-least", "value": 70 }].',
          items: { type: 'object', properties: { var: { type: 'string' }, op: { type: 'string', enum: ['at-least', 'at-most', 'is', 'is-not', 'has', 'lacks'] }, value: {} }, required: ['var', 'op', 'value'] }
        },
        match: { type: 'string', enum: ['all', 'any'], description: 'add_ending: all rules (default) or any of them.' },
        asset: { type: 'string', description: 'add_picture: the image asset id.' },
        min_turn: { type: 'number' },
        rarity: { type: 'string' },
        epilogue: { type: 'string' },
        description: { type: 'string' },
        prompt: { type: 'string' },
        aside: { type: 'boolean', description: 'add_command: answered out of the story (true) or plays the next turn (false).' },
        title: { type: 'string' },
        story_events: { type: 'boolean' },
        ending_every: { type: 'number' },
        values: { type: 'object', description: 'values: var name → value.' },
        state: { type: 'string', enum: [...EVENT_STATES, 'remove'] },
        input: { type: 'string', description: 'command: what follows the command ("/inner Nina" → "Nina").' }
      },
      required: ['story', 'action']
    }
  },
  generativeCall: (args) => str(args.action) === 'command',
  ui: { running: 'Working on the story’s game', done: 'The story’s game', icon: Gamepad2, detail: 'story' },
  async run(args, ctx) {
    await ensureStoryData(['storyCommands'])
    const hit = findStory(args.story ?? args.adventure ?? args.scenario)
    if (!hit) return notFound(args.story)
    const action = str(args.action)
    const adv = hit.kind === 'adventure' ? hit.doc : undefined
    const game: StoryGame = hit.doc.game ? structuredClone(hit.doc.game) : emptyGame()
    const save = async (g: StoryGame): Promise<void> => writeStory(hit, () => ({ game: g }))
    const fresh = (): Adventure | undefined => (adv ? db.get('adventures', adv.id) : undefined)
    const report = (extra: Record<string, unknown> = {}): ReturnType<typeof ok> => ok({ ...extra, game: gameSummary(adv ? fresh()?.game : db.get('scenarios', hit.doc.id)?.game, adv ? fresh() : undefined) })

    if (action === 'get') return report()
    if (action === 'on' || action === 'off') {
      await save({ ...game, enabled: action === 'on' })
      if (action === 'on' && adv) trackLatest(db.get('adventures', adv.id) ?? adv)
      return report()
    }
    if (action === 'set') {
      if (args.title !== undefined) game.title = str(args.title) || undefined
      if (args.story_events !== undefined) game.storyEvents = bool(args.story_events)
      if (args.ending_every !== undefined) game.endingEvery = num(args.ending_every, 1, 100, DEFAULT_ENDING_EVERY)
      await save(game)
      return report()
    }
    if (action === 'setup') {
      const doc = hit.doc
      const info = { title: doc.title, description: doc.description, opening: adv ? (adv.actions[0]?.text ?? '') : (doc as Scenario).opening, plot: doc.plot, cards: doc.cards }
      const got = await suggestGame(info, storyModel(adv), ctx.signal)
      const merge = <T extends { name: string }>(have: T[], add: T[]): T[] => [...have, ...add.filter((x) => !named(have, x.name))]
      await save({ ...game, enabled: true, title: game.title || got.title, vars: merge(game.vars, got.vars), events: merge(game.events, got.events), endings: merge(game.endings, got.endings) })
      if (adv) trackLatest(db.get('adventures', adv.id) ?? adv)
      return report({ note: 'Set up from the story. Change anything with the other actions.' })
    }
    if (action === 'add_var' || action === 'edit_var') {
      const base = action === 'edit_var' ? named(game.vars, args.name) : undefined
      if (action === 'edit_var' && !base) return fail(`No var “${str(args.name)}”.`)
      const v = varFrom(args, base)
      if (typeof v === 'string') return fail(v)
      game.vars = base ? game.vars.map((x) => (x.id === base.id ? v : x)) : [...game.vars, v]
      game.enabled ??= true
      await save(game)
      return report()
    }
    if (action === 'remove_var' || action === 'remove_event' || action === 'remove_ending' || action === 'remove_command') {
      const key = action === 'remove_var' ? 'vars' : action === 'remove_event' ? 'events' : action === 'remove_ending' ? 'endings' : 'commands'
      const list = game[key] as { id: string; name: string }[]
      const x = named(list, args.name)
      if (!x) return fail(`Nothing named “${str(args.name)}”.`)
      ;(game[key] as { id: string }[]) = list.filter((y) => y.id !== x.id)
      await save(game)
      return report()
    }
    if (action === 'add_event') {
      if (!str(args.name) || !str(args.what)) return fail('add_event needs name and what.')
      game.events = [...game.events, { id: nanoid(8), name: str(args.name), when: str(args.when) || undefined, what: str(args.what) }]
      game.enabled ??= true
      await save(game)
      return report()
    }
    if (action === 'add_ending') {
      // Rules by var name → the var's id; an unknown var or rule is refused (it could never hold).
      const conds: EndingCond[] = []
      for (const r of Array.isArray(args.rules) ? (args.rules as Record<string, unknown>[]) : []) {
        const v = findVar(game, str(r?.var))
        const op = str(r?.op) as EndingOp
        if (!v) return fail(`No var “${str(r?.var)}” for a rule — add_var first.`)
        if (!['at-least', 'at-most', 'is', 'is-not', 'has', 'lacks'].includes(op)) return fail(`Unknown rule “${op}”.`)
        conds.push({ var: v.id, op, value: v.kind === 'number' ? Number(r.value) : v.kind === 'flag' ? r.value === true || /^(true|yes)$/i.test(String(r.value)) : str(r.value) })
      }
      if (!str(args.name) || (!str(args.conditions) && !conds.length)) return fail('add_ending needs a name and conditions, rules, or both.')
      const rarity = ['common', 'rare', 'epic', 'legendary'].includes(str(args.rarity)) ? (str(args.rarity) as StoryEnding['rarity']) : undefined
      game.endings = [
        ...game.endings,
        {
          id: nanoid(8),
          name: str(args.name),
          conditions: str(args.conditions),
          ...(conds.length ? { requires: { match: str(args.match) === 'any' ? 'any' : 'all', conds } } : {}),
          ...(args.min_turn !== undefined ? { minTurn: num(args.min_turn, 1, 10000, DEFAULT_ENDING_TURN) } : {}),
          ...(rarity ? { rarity } : {}),
          ...(str(args.hint) ? { hint: str(args.hint) } : {}),
          ...(str(args.epilogue) ? { epilogue: str(args.epilogue) } : {})
        }
      ]
      game.enabled ??= true
      await save(game)
      return report()
    }
    if (action === 'add_picture') {
      const asset = db.get('assets', str(args.asset))
      if (!asset || asset.kind !== 'image') return fail('add_picture needs asset = the id of an image in the library.')
      const name = str(args.name) || (asset.name ?? 'Picture').replace(/\.[a-z0-9]{2,5}$/i, '')
      game.pictures = [...(game.pictures ?? []).filter((p) => p.assetId !== asset.id), { id: nanoid(8), name, assetId: asset.id, ...(str(args.when) ? { when: str(args.when) } : {}) }]
      game.enabled ??= true
      await save(game)
      return report()
    }
    if (action === 'remove_picture') {
      const x = named(game.pictures ?? [], args.name)
      if (!x) return fail(`No picture named “${str(args.name)}”.`)
      game.pictures = (game.pictures ?? []).filter((p) => p.id !== x.id)
      await save(game)
      return report()
    }
    if (action === 'add_command') {
      const name = commandName(str(args.name))
      if (!name || !str(args.prompt)) return fail('add_command needs name and prompt.')
      game.commands = [...game.commands.filter((c) => c.name !== name), { id: nanoid(8), name, description: str(args.description) || name, prompt: str(args.prompt), aside: args.aside === undefined ? true : bool(args.aside) }]
      await save(game)
      return report()
    }

    // Adventures only from here.
    if (!adv) return fail(`${action} works on an adventure (one being played), not a scenario.`)
    const g = gameOf(adv)
    if (action === 'values') {
      if (!g) return fail('The game is off or empty — add vars first.')
      const vals = (args.values && typeof args.values === 'object' ? args.values : {}) as Record<string, unknown>
      const set: Record<string, VarValue> = {}
      const unknown: string[] = []
      for (const [k, raw] of Object.entries(vals)) {
        const v = findVar(g, k)
        const val = v ? coerceVar(v, raw) : undefined
        if (v && val !== undefined) set[v.id] = val
        else unknown.push(k)
      }
      if (!Object.keys(set).length) return fail(`None of those are vars of this game (${g.vars.map((v) => v.name).join(', ')}).`)
      await setValues(adv.id, set)
      return report(unknown.length ? { not_set: unknown } : {})
    }
    if (action === 'event') {
      if (!g) return fail('The game is off or empty.')
      const state = str(args.state)
      if (!(EVENT_STATES as string[]).includes(state) && state !== 'remove') return fail(`state is one of ${EVENT_STATES.join(', ')} or remove.`)
      const all = eventsNow(g, stateBefore(adv.actions), turnAt(adv.actions) + 1)
      const e = named(all, args.name)
      if (!e) return fail(`No event “${str(args.name)}” (${all.map((x) => x.name).join(', ') || 'none yet'}).`)
      await setEventState(adv.id, e.id, state as EventState | 'remove')
      return report()
    }
    if (action === 'track') {
      const last = [...adv.actions].reverse().find((a) => isAiAction(a) && a.text.trim())
      if (!g || !last) return fail('Nothing to read yet (the game is off, or there’s no passage).')
      await trackPassage(adv.id, last.id, { force: true })
      return report()
    }
    if (action === 'command') {
      const all = await storyCommands(adv)
      const cmd = all.find((c) => c.name === commandName(str(args.name)))
      if (!cmd) return fail(`No command “/${commandName(str(args.name))}” (${all.map((c) => `/${c.name}`).join(', ')}).`)
      const input = str(args.input).trim()
      if (!cmd.aside) {
        const res = await playTurn(adv.id, 'story', input, ctx.signal, { id: cmd.id, name: cmd.name, prompt: cmd.prompt })
        return ok({ command: `/${cmd.name}`, ...(res.passage ? { passage: clipText(res.passage.text, 1500) } : {}), ...(res.note ? { note: res.note } : {}) })
      }
      await untilTracked(adv.id)
      const cur = db.get('adventures', adv.id) ?? adv
      const h = runTurn(cur, cur.actions, () => {}, undefined, { command: commandInstruction(cmd.prompt, input, true), aside: true })
      const stop = (): void => h.abort()
      ctx.signal?.addEventListener('abort', stop, { once: true })
      try {
        const res = await h.done
        const saved = await saveAside(adv.id, { id: nanoid(10), command: { id: cmd.id, name: cmd.name }, ...(input ? { input } : {}), text: res.text.trim(), at: Date.now(), model: res.llm.model })
        return ok({ command: `/${cmd.name}`, out_of_the_story: true, text: saved.text })
      } finally {
        ctx.signal?.removeEventListener('abort', stop)
      }
    }
    return fail('Unknown action — see the description.')
  }
}

export const tools: AppTool[] = [editTurn, updateStory, storyCast, makeStoryCharacters, locationSheets, paintCover, deleteCard, toTimeline, storyMemory, storyGame]
