// App tools: stories, the rest of the play screen and the scenario editor — editing / deleting / redoing turns and
// switching retry versions, everything in a story's side panel (plot, details, the story model and samplers, scene
// and narration settings, memories, cover), the cast and who the player is, story characters, deleting a story
// card and turning a story's media into a video timeline. (stories.ts holds the core story tools.)
import { BookMarked, ImagePlus, Map as MapIcon, PenLine, UserRoundCog, Users } from 'lucide-react'
import { THINK_BUDGET, isEffort, type ThinkingEffort } from '@shared/llm-params'
import type { Adventure, AdventureSettings, ID, LlmConnector, LocationView, Scenario, StoryAction, StoryCard, StoryHelper, StoryThinking } from '@shared/types'
import { clearLocationSheet, isLocationCard, LOCATION_VIEWS, locationSheetCandidates, locationSig, makeLocationSheet } from '@/features/stories/engine/location-sheets'
import { addToCast, castMembers, refreshCastCard, removeFromCast } from '@/features/stories/engine/cast'
import { generateCover } from '@/features/stories/engine/cover'
import { buildTimeline } from '@/features/stories/engine/media'
import { playerFields, withoutCastMember } from '@/features/stories/engine/player'
import { makeAllStoryCharacters, makeStoryCharacter, storyCastOf, type StoryRef } from '@/features/stories/engine/story-characters'
import { isAiAction } from '@/features/stories/engine/text'
import { HELPERS, thinkingPatch } from '@/features/stories/engine/thinking'
import { mergeImageParams } from '@/lib/image-settings'
import { db } from '@/stores/db'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, findCharacter, findCharacters, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { clipText, ensureStoryData, findStory, type StoryHit } from './story-util'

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
  raw_output: { key: 'rawOutput', kind: 'bool' },
  context_warning: { key: 'contextWarning', kind: 'bool' },
  theme: { key: 'theme', kind: ['dynamic', 'orcish', 'atlantis', 'smores', 'cyber'] },
  text_style: { key: 'textStyle', kind: ['print', 'clean', 'hacker'] },
  text_animation: { key: 'textAnimation', kind: 'bool' },
  large_text: { key: 'largeText', kind: 'bool' },
  sticky_input: { key: 'stickyInput', kind: 'bool' },
  compact_buttons: { key: 'compactButtons', kind: 'bool' }
}
const STILLS = { aspect: 'str', trigger: 'str', continuity: 'bool', faces: 'bool', panels: 'bool' } as const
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
        if (k === 'stills' && sk === 'settings') {
          if (sv && typeof sv === 'object' && !Array.isArray(sv)) out.params = mergeImageParams(cur.imageGen?.params, Object.fromEntries(Object.entries(sv as Record<string, unknown>).map(([pk, pv]) => [pk, pv === null ? undefined : pv])))
          else errors.push('stills.settings must be an object of the model’s settings')
          continue
        }
        const t = shape[sk]
        if (!t) {
          errors.push(`${k}.${sk} isn’t a setting (${[...Object.keys(shape), ...(k === 'stills' ? ['checkpoint', 'loras', 'settings'] : [])].join(', ')})`)
          continue
        }
        const c = coerce(t, sv, 1, 60)
        if (c.error) errors.push(`${k}.${sk} ${c.error}`)
        else out[sk === 'ref_clip' ? 'refClip' : sk] = c.value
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
      if (!adv.redo.length) return ok({ note: 'Nothing to redo.' })
      const back = adv.redo[adv.redo.length - 1]
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: [...cur.actions, cur.redo[cur.redo.length - 1]], redo: cur.redo.slice(0, -1), updatedAt: Date.now() }))
      return ok({ redone: turnLine(back, adv.actions.length) })
    }
    const t = turnOf(adv, args.turn, action === 'version')
    if (!t) return fail(`No turn "${str(args.turn)}" (1–${adv.actions.length}, an id, or "last").`)
    const n = adv.actions.indexOf(t)
    if (action === 'edit') {
      const text = str(args.text).trim()
      if (!text) return fail('edit needs text.')
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: cur.actions.map((a) => (a.id === t.id ? { ...a, text, ...(a.alternates?.length ? { alternates: a.alternates.map((x) => (x === a.text ? text : x)) } : {}) } : a)), updatedAt: Date.now() }))
      return ok({ edited: turnLine({ ...t, text }, n) })
    }
    if (action === 'delete') {
      if (t.type === 'start' && n === 0) return fail('The opening can’t be deleted (edit it instead).')
      if (!confirmed(args, ctx, 'unsafe')) return ask(`Deleting turn ${n + 1} (“${clipText(t.text, 80)}”) takes it out for good. Ask the user; call again with confirm: true after a yes.`)
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: cur.actions.filter((a) => a.id !== t.id), updatedAt: Date.now() }))
      return ok({ deleted: n + 1 })
    }
    if (action === 'version') {
      const alts = t.alternates ?? [t.text]
      if (alts.length < 2) return fail('That passage has only one version (story_turn retry makes another).')
      const at = Math.max(0, alts.indexOf(t.text))
      const v = str(args.version).toLowerCase()
      const i = v === 'next' ? (at + 1) % alts.length : v === 'previous' || v === 'prev' ? (at - 1 + alts.length) % alts.length : Math.round(num(v, 1, alts.length, at + 1)) - 1
      await db.update('adventures', adv.id, (cur) => ({ ...cur, actions: cur.actions.map((a) => (a.id === t.id ? { ...a, text: alts[i] } : a)), updatedAt: Date.now() }))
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
      'Change a scenario or adventure the way its Details, Plot and settings panels do: title, description, tags, the opening (scenarios), plot (AI instructions, Plot Essentials, Author’s Note, Story Summary, third person), cover (an image asset id, or "" to remove), forget memories, and — for adventures — settings: model ("connectorId::model" or a model name), context_length, response_length, temperature, top_k, top_p, memory_bank, auto_summarize, safety, auto_see / auto_animate / auto_narrate, image_model / video_model (recipe ids), bubbles, cast_voices, stills { aspect, trigger, continuity, faces, panels, checkpoint, loras [{ name, strength }], settings { sampler, scheduler, steps, cfg, seed, quality, width, height, hires, hiresScale, hiresUpscaler, hiresDenoise… of the stills’ model — recipe_params lists them; on Automatic only the hires fix applies; null clears one } }, clips { aspect, trigger, duration, continuity, voices, ref_clip }, story_characters { auto, sheets, voices, sheet_detail, locations (paint location sheets on their own) }, thinking { effort (the narrator: off / low / medium / high / max — the model runs the nearest level it has; null = the default, Low), budget (about how many tokens it thinks, 256–32768, on models that take a budget; null = the level’s own), helpers (the scene director, who says what, summary & memories, story characters, covers: a level or "story" = like the narrator; default off), director / speakers / upkeep / characters / writing (one helper; "default" = helpers), show (collapsed / open / hidden), keep (last = the last few passages keep their thinking, all, none), scripts (format = a script’s reply format wins and that turn runs without thinking, or think) } — get_story says which levels the model has (none = it doesn’t think); "reasoning" / "effort" alone set the narrator’s level, theme, text_style and other display switches. Only what’s given changes.',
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
          properties: { ai_instructions: { type: 'string' }, plot_essentials: { type: 'string' }, authors_note: { type: 'string' }, story_summary: { type: 'string' }, third_person: { type: 'boolean' } }
        },
        cover: { type: 'string', description: 'Image asset id for the cover; "" removes it. (paint_story_cover paints a new one.)' },
        forget_memories: { type: 'array', items: { type: 'string' }, description: 'Adventures: memory ids to forget (get_story / this tool’s memories list).' },
        list_memories: { type: 'boolean', description: 'Adventures: also return the memories.' },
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
          ...(p.third_person !== undefined ? { thirdPerson: bool(p.third_person) } : {})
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
      ...(hit.kind === 'adventure' && Object.keys(settings).length ? { settings: { ...(cur as Adventure).settings, ...settings } } : {}),
      ...(forget.length ? { memories: (cur as Adventure).memories.filter((m) => !forget.includes(m.id)) } : {})
    }))
    const fresh = hit.kind === 'adventure' ? db.get('adventures', hit.doc.id) : undefined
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

export const tools: AppTool[] = [editTurn, updateStory, storyCast, makeStoryCharacters, locationSheets, paintCover, deleteCard, toTimeline]
