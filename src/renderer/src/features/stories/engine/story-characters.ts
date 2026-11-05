// Characters the story itself introduces: story cards (and people the scene director spots) turned
// into Stitch characters with a portrait, a sheet and a voice, built from how the story describes them.
//
// Make: the character is created and the card linked at once; the story model reads the card and every
// passage that mentions them (look in prose + Danbooru tags, personality, voice, a line in character);
// a portrait renders in the story's own image style (its recipe, checkpoint, LoRAs and trigger words,
// the prompt in that model's format — `lib/prompt-format.ts`); the edit model turns it into the sheet
// (angles at least — the scene director picks one per shot); a voice is designed from the description
// and its sample becomes the character's voice (and the H3 <Audio> reference in clips). Renders go
// through the job queue with `origin` set, and their job ids live on `Character.fromStory.pending`, so a
// run finishes after the page closes and resumes after a restart.
//
// Dynamic: while a story is open (`useStoryCharacters`), a changed card or a passage with new physical
// details about one of its characters updates their look. With automatic sheets on, the portrait is
// edited to match and the sheet re-rendered — debounced, never while a refresh runs, and the new
// portrait and panels swap in only when all of them are done. The user's own cast is never touched.
//
// Models: all of this is an automated flow (`lib/flows.ts`) — one plan per story while its characters
// are being made (Make, Make all, automatic mode, refresh, voice). The plan picks the text model for
// reading (the story's model unless a loaded or smaller one saves real time), the image family from the
// story's style unless the story names one (its characters share one look: the first portrait's model is
// kept), and where each runs, so reading, rendering and voice design never pile onto one full GPU —
// taking turns when they have to share one.
import { useEffect, useMemo, useRef } from 'react'
import { useIdle } from '@/lib/idle'
import { useLease } from '@/lib/lease'
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { FlowRequest } from '@shared/flows'
import type { Adventure, Character, GenRequest, ID, LoraRef, RecipeInfo, Scenario, SheetSlot, StoryCard, StoryCastSettings, StoryCharacterOrigin } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { loraInfo, pickEditRecipe, pickTextImageRecipe, SHEET_SLOTS, sheetSlotRequest, takesImages, withChoice, withEditSettings, type SlotDef } from '@/lib/characters'
import { imageChoice, withImageSettings } from '@/lib/image-settings'
import { isFlowCanceled, passthroughRun, startFlow, type FlowRun } from '@/lib/flows'
import type { LlmChoice } from '@/lib/llm'
import { buildPrompt, promptFormat, tagsFor, type FormatInfo } from '@/lib/prompt-format'
import { db, loadCollection, useCollection, useDoc } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { castTriggers, TITLES } from './cast'
import { cardKeys } from './context'
import { LIMITS, newCard } from './defaults'
import { completeJson, storyModel } from './llm'
import { helperEffort } from './thinking'
import { isAiAction } from './text'
import { isLocationCard, makeLocationSheet, missingViews, resumeLocationSheets } from './location-sheets'
import { textSig } from '@shared/story-text'

/** Someone the scene director sees in a shot. */
export interface StoryPerson {
  name: string
  /** How the story describes them (looks, clothing, age…), when the shot plan has it. */
  description?: string
}

// ─── Stories (adventures and scenarios) ──────────────────────────────────────

export type StoryKind = 'adventures' | 'scenarios'
export interface StoryRef {
  kind: StoryKind
  id: ID
}
export type StoryDoc = Adventure | Scenario

const refKey = (ref: StoryRef): string => `${ref.kind}:${ref.id}`
const isAdventureDoc = (d: StoryDoc): d is Adventure => 'actions' in d

export function getStory(ref: StoryRef): StoryDoc | undefined {
  return ref.kind === 'adventures' ? db.get('adventures', ref.id) : db.get('scenarios', ref.id)
}

/** What a character card becomes unless the story says otherwise: made by hand, portrait + 9 angles + voice. */
export const STORY_CAST_DEFAULTS: StoryCastSettings = { auto: false, sheets: true, voices: true, sheetDetail: 'angles' }

export function storyCastOf(doc: StoryDoc | undefined): StoryCastSettings {
  const s = doc ? (isAdventureDoc(doc) ? doc.settings.storyCast : doc.storyCast) : undefined
  return { ...STORY_CAST_DEFAULTS, ...s }
}

const llmOf = (doc: StoryDoc): LlmChoice | undefined => storyModel(isAdventureDoc(doc) ? doc : undefined)

// Background writes to a story that is open in an editor go through its autosave overlay (so a pending
// edit there can't overwrite them); otherwise straight to the store.
type Editor = (fn: (cur: StoryDoc) => Partial<StoryDoc>) => void
const editors = new Map<string, Editor>()

export async function editStory(ref: StoryRef, fn: (cur: StoryDoc) => Partial<StoryDoc>): Promise<void> {
  const ed = editors.get(refKey(ref))
  if (ed) return ed(fn)
  if (ref.kind === 'adventures') await db.update('adventures', ref.id, (cur) => ({ ...cur, ...(fn(cur) as Partial<Adventure>), updatedAt: Date.now() }))
  else await db.update('scenarios', ref.id, (cur) => ({ ...cur, ...(fn(cur) as Partial<Scenario>), updatedAt: Date.now() }))
}

async function linkCard(ref: StoryRef, cardId: ID, characterId: ID): Promise<void> {
  // A link to a character that was deleted counts as no link (main has the last word on whether it's gone).
  const old = getStory(ref)?.cards.find((c) => c.id === cardId)?.characterId
  const dangling = !!old && old !== characterId && !db.get('characters', old) && !(await invoke('db:get', 'characters', old).catch(() => true))
  return editStory(ref, (cur) => ({ cards: cur.cards.map((c) => (c.id === cardId && (!c.characterId || (dangling && c.characterId === old)) ? { ...c, characterId } : c)) }))
}

/**
 * Delete a character: into the Trash with the story cards it was linked to noted, then those cards become plain cards
 * (a restore links them again).
 */
export async function deleteCharacter(characterId: ID): Promise<void> {
  await Promise.all([loadCollection('adventures'), loadCollection('scenarios')]).catch(() => {})
  const cardLinks = [
    ...db.all('adventures').flatMap((d) => d.cards.filter((c) => c.characterId === characterId).map((c) => ({ kind: 'adventures' as const, id: d.id, cardId: c.id, cast: !!c.cast }))),
    ...db.all('scenarios').flatMap((d) => d.cards.filter((c) => c.characterId === characterId).map((c) => ({ kind: 'scenarios' as const, id: d.id, cardId: c.id, cast: !!c.cast })))
  ]
  await db.remove('characters', characterId, { meta: { cardLinks } })
  await unlinkCharacterCards(characterId)
}

/**
 * A character was deleted: the story cards linked to it become plain cards again (a story character's card can be made
 * into a character anew; a cast member's stays as the text it had).
 */
export async function unlinkCharacterCards(characterId: ID): Promise<void> {
  await Promise.all([loadCollection('adventures'), loadCollection('scenarios')]).catch(() => {})
  const refs: StoryRef[] = [
    ...db.all('adventures').filter((d) => d.cards.some((c) => c.characterId === characterId)).map((d) => ({ kind: 'adventures' as const, id: d.id })),
    ...db.all('scenarios').filter((d) => d.cards.some((c) => c.characterId === characterId)).map((d) => ({ kind: 'scenarios' as const, id: d.id }))
  ]
  for (const ref of refs) await editStory(ref, (cur) => ({ cards: cur.cards.map((c) => (c.characterId === characterId ? { ...c, characterId: undefined, cast: undefined } : c)) })).catch(() => {})
}

function markSeen(ref: StoryRef, cardId: ID): Promise<void> {
  return editStory(ref, (cur) => {
    const s = isAdventureDoc(cur) ? cur.settings.storyCast : cur.storyCast
    if (!s || s.seen?.includes(cardId)) return {}
    const next: StoryCastSettings = { ...s, seen: [...(s.seen ?? []), cardId].slice(-400) }
    return isAdventureDoc(cur) ? { settings: { ...cur.settings, storyCast: next } } : { storyCast: next }
  })
}

// ─── Characters from this story ──────────────────────────────────────────────

/** Was this character made from one of this story's cards? */
export function ownedBy(c: Character | undefined, ref: StoryRef): boolean {
  const fs = c?.fromStory
  return !!fs && (ref.kind === 'adventures' ? fs.adventureId === ref.id : fs.scenarioId === ref.id)
}

/** The character made from a card of this story (linked or not). */
export function storyCharacterFor(ref: StoryRef, cardId: ID): Character | undefined {
  return db.all('characters').find((c) => ownedBy(c, ref) && c.fromStory?.cardId === cardId)
}

/** Character cards that can become characters: named, not linked, not the user's cast, not the player. */
export function storyCharacterCandidates(doc: StoryDoc): StoryCard[] {
  const player = isAdventureDoc(doc) ? doc.player.name.trim().toLowerCase() : ''
  return doc.cards.filter((c) => c.type === 'character' && !c.characterId && !c.cast && c.name.trim() && c.name.trim().toLowerCase() !== player)
}

/** "From <story>" for a character a story made. */
export function storyOriginLabel(c: Character): { title: string; to?: string } | undefined {
  const fs = c.fromStory
  if (!fs) return undefined
  const adv = fs.adventureId ? db.get('adventures', fs.adventureId) : undefined
  const sc = fs.scenarioId ? db.get('scenarios', fs.scenarioId) : undefined
  const doc = adv ?? sc
  return { title: doc?.title?.trim() || fs.title || 'a story', to: adv ? `/play/${adv.id}` : sc ? `/stories/scenario/${sc.id}` : undefined }
}

// ─── Run state (what's happening now, for the UI) ────────────────────────────

export type StoryCharPhase = 'reading' | 'updating' | 'portrait' | 'sheet' | 'voice'

interface RunState {
  /** Character id → phases in progress in this window. Renders also show from `fromStory.pending`. */
  runs: Record<ID, Partial<Record<StoryCharPhase, true>>>
}

export const useStoryCharRuns = create<RunState>(() => ({ runs: {} }))

function phase(id: ID, p: StoryCharPhase, on: boolean): void {
  useStoryCharRuns.setState((s) => {
    const cur = { ...(s.runs[id] ?? {}) }
    if (on) cur[p] = true
    else delete cur[p]
    const runs = { ...s.runs }
    if (Object.keys(cur).length) runs[id] = cur
    else delete runs[id]
    return { runs }
  })
}

/** One at a time: story-model calls (they share the model with the story) and voice designs (one engine). */
function serial(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }
}
const llmQueue = serial()
const voiceQueue = serial()

const making = new Set<string>()
const looking = new Set<ID>()
const voicing = new Set<ID>()
const reading = new Map<ID, Promise<void>>()
const finishing = new Map<ID, Promise<void>>()

const warn = (what: string) => (err: unknown): void => console.warn(`[story characters] ${what}`, err)

async function patchOrigin(id: ID, patch: Partial<StoryCharacterOrigin>): Promise<void> {
  await db.update('characters', id, (cur) => (cur.fromStory ? { ...cur, fromStory: { ...cur.fromStory, ...patch } } : cur))
}

// ─── Models: one plan per story (lib/flows.ts) ───────────────────────────────

interface StoryRun {
  run: Promise<FlowRun>
  users: number
  at: number
  timer?: ReturnType<typeof setTimeout>
}

const storyRuns = new Map<string, StoryRun>()
/** Back-to-back work (automatic mode) shares a plan for a while; then the hardware is looked at again. */
const PLAN_FRESH = 10 * 60_000

/** A portrait renders from words: recipes that insist on reference images can't. */
const fromText = (r: RecipeInfo | undefined): r is RecipeInfo => !!r && r.kind === 'image' && r.mode !== 'image-edit' && !r.params.some((p) => p.key === 'images' && p.required)

/** The look this story's characters already have: recipe (and model) of a portrait made from words. */
function storyLook(ref: StoryRef): { recipeId: string; model?: string } | undefined {
  const recipes = useGen.getState().recipes
  for (const c of db.all('characters')) {
    if (!ownedBy(c, ref) || !c.referenceAssetId) continue
    const a = db.get('assets', c.referenceAssetId)
    const r = a?.recipeId ? recipes.find((x) => x.id === a.recipeId) : undefined
    const refs = Array.isArray(a?.params?.images) && (a.params.images as unknown[]).length > 0
    if (a && fromText(r) && r.available && !refs) return { recipeId: r.id, model: typeof a.params?.model === 'string' && a.params.model ? a.params.model : undefined }
  }
  return undefined
}

/**
 * What the story's automations need, for one plan: reading and shot planning (text — the story's model,
 * which stays in use for its turns), portraits, sheets, stills and covers in its style, clips, voices.
 */
async function storyRequest(ref: StoryRef, doc: StoryDoc): Promise<FlowRequest> {
  const s = storyCastOf(doc)
  const set = isAdventureDoc(doc) ? doc.settings : undefined
  const recipes = useGen.getState().recipes
  const chosen = set?.imageRecipeId ? recipes.find((r) => r.id === set.imageRecipeId) : undefined
  const model = set?.imageGen?.model || undefined
  // The story's own image model wins; else the look its first characters were made in.
  const look = fromText(chosen) ? { recipeId: chosen.id, model } : storyLook(ref)
  const intent = [set?.imageGen?.trigger, doc.title, doc.description && clip(doc.description, 300), doc.plot.plotEssentials && clip(doc.plot.plotEssentials, 300)].filter(Boolean).join('\n')
  const loraBases = !look && set?.imageGen?.loras?.length ? (await loraInfo(set.imageGen.loras).catch(() => [])).map((l) => l.base).filter((b): b is string => !!b) : undefined
  const needs: FlowRequest['needs'] = {
    text: { purpose: 'extract', prefer: llmOf(doc), calls: 4, context: 4096, keep: true },
    image: { intent, stable: true, loraBases, ...(look ?? {}) },
    edit: { intent, stable: true, ...(chosen && takesImages(chosen) ? { recipeId: chosen.id, model } : {}) }
  }
  // Clips (Animate, by hand or after each turn) when there's a video model to make them.
  const video = set?.videoRecipeId ? recipes.find((r) => r.id === set.videoRecipeId) : undefined
  if (set && (video?.available || recipes.some((r) => r.kind === 'video' && r.available))) needs.video = { intent, dialogue: true, refs: true, ...(video ? { recipeId: video.id, model: set.videoGen?.model || undefined } : {}) }
  // The voice engine: character voices, narration, and the spoken lines of clips.
  if (s.voices || (set && (set.autoNarrate || set.narrator || (needs.video && set.videoGen?.voices !== false)))) needs.voice = { design: s.voices }
  return { kind: 'story', label: doc.title.trim() || 'Story', prompt: intent, needs }
}

function finishRun(key: string, e: StoryRun): void {
  clearTimeout(e.timer)
  if (storyRuns.get(key) === e) storyRuns.delete(key)
  void e.run.then((r) => r.done()).catch(() => {})
}

/**
 * Run `fn` under this story's plan, making one when there's none (or it's gone stale). `background`
 * (automatic mode, nobody clicked): no dialogs, and the user's own models stay loaded unless Settings allows.
 */
export async function withStoryRun<T>(ref: StoryRef, background: boolean, fn: (run: FlowRun) => Promise<T>): Promise<T> {
  const key = refKey(ref)
  let e = storyRuns.get(key)
  if (e && e.users === 0 && Date.now() - e.at > PLAN_FRESH) {
    finishRun(key, e)
    e = undefined
  }
  if (!e) {
    const doc = getStory(ref)
    const made: StoryRun = { users: 0, at: Date.now(), run: (async () => (doc ? startFlow(await storyRequest(ref, doc), { background }) : passthroughRun()))() }
    storyRuns.set(key, made)
    // A cancelled plan isn't kept for the next task.
    made.run.catch(() => {
      if (storyRuns.get(key) === made) storyRuns.delete(key)
    })
    e = made
  }
  const entry = e
  clearTimeout(entry.timer)
  entry.users++
  try {
    return await fn(await entry.run)
  } finally {
    entry.users--
    if (entry.users <= 0)
      entry.timer = setTimeout(() => {
        if (entry.users <= 0) finishRun(key, entry)
      }, 30_000)
  }
}

/** The story's plan while a task runs under it (steps inside a task), else none. */
function runOf(ref: StoryRef): Promise<FlowRun> {
  return storyRuns.get(refKey(ref))?.run.catch(() => passthroughRun()) ?? Promise.resolve(passthroughRun())
}

/** The text model for a step: the plan's, else the story's. */
export const textOf = (run: FlowRun, doc: StoryDoc): LlmChoice | undefined => run.llm ?? llmOf(doc)

/** A cancelled plan isn't a failure. */
const unlessCanceled = (err: unknown): void => {
  if (!isFlowCanceled(err)) throw err
}

// ─── Text helpers ────────────────────────────────────────────────────────────

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : t
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function keyRe(keys: string[]): RegExp | null {
  const ks = keys.map((k) => k.trim()).filter((k) => k.length >= 2)
  return ks.length ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${ks.map(escapeRe).join('|')})(?![\\p{L}\\p{N}_])`, 'iu') : null
}

/** Stable signature of a card's text (its look is re-read when this changes). */
export function cardSig(card: Pick<StoryCard, 'name' | 'entry'>): string {
  const s = `${card.name.trim()}\n${card.entry.replace(/\s+/g, ' ').trim()}`
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return `${(h >>> 0).toString(36)}.${s.length}`
}

const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(', ') : '')

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** What the story says about someone: paragraphs naming them — the first two, then the most recent — within a budget. */
export function storyExcerpts(doc: StoryDoc, keys: string[], budget = 2400): string {
  const re = keyRe(keys)
  if (!re) return ''
  const texts = [doc.plot.plotEssentials, doc.plot.storySummary, ...(isAdventureDoc(doc) ? doc.actions.filter((a) => a.type !== 'see').map((a) => a.text) : [doc.opening])]
  const paras = texts
    .flatMap((t) => (t ?? '').split(/\n+/))
    .map((p) => p.trim())
    .filter((p) => p && re.test(p))
  const piece = (p: string): string => {
    if (p.length <= 480) return p
    const at = Math.max(0, p.search(re))
    return `…${p.slice(Math.max(0, at - 160), at + 320).trim()}…`
  }
  const picked = new Map<number, string>()
  let used = 0
  const take = (i: number): void => {
    if (picked.has(i) || used >= budget) return
    const t = piece(paras[i])
    picked.set(i, t)
    used += t.length
  }
  for (let i = 0; i < Math.min(2, paras.length); i++) take(i)
  for (let i = paras.length - 1; i >= 2 && used < budget; i--) take(i)
  return [...picked.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, t]) => t)
    .join('\n')
}

// ─── Image style of the story ────────────────────────────────────────────────

export interface Style {
  recipe: RecipeInfo
  /** Checkpoint / LoRAs — only when the recipe is the one the story picked. */
  model?: string
  loras?: LoraRef[]
  /** The story's other settings for that recipe (sampling, size, hires fix…). */
  settings?: Record<string, unknown>
  trigger?: string
  fmt: FormatInfo
}

/** The model file a recipe picks when none is set (mirrors main's `pick` for the recipes whose prompt format depends on it). */
const AUTO_FILES: Record<string, { folder: string; prefer: RegExp[] }> = {
  'sdxl-checkpoint': { folder: 'checkpoints', prefer: [/illustrious/i, /^(?!.*(stable_audio|yue|ace_?step|audio)).+$/i] },
  'anima-t2i': { folder: 'diffusion_models', prefer: [/^anima-base/i, /anima/i] }
}

function autoModelFile(recipe: RecipeInfo): string | undefined {
  const a = AUTO_FILES[recipe.id]
  if (!a) return undefined
  const files = useGen.getState().models[a.folder] ?? []
  for (const re of a.prefer) {
    const f = files.find((x) => re.test(x))
    if (f) return f
  }
  return undefined
}

/**
 * Recipe, checkpoint, LoRAs, trigger words and prompt format for a portrait in this story's style: the
 * story's own image model; else the look its first characters were made in; else the plan's pick for
 * the story's style (anime → Anima…); else the usual order.
 */
export function storyStyle(doc: StoryDoc, run?: FlowRun, ref?: StoryRef): Style | undefined {
  const s = isAdventureDoc(doc) ? doc.settings : undefined
  const recipes = useGen.getState().recipes
  const chosen = s?.imageRecipeId ? recipes.find((r) => r.id === s.imageRecipeId) : undefined
  const look = !fromText(chosen) && ref ? storyLook(ref) : undefined
  const prior = look ? recipes.find((r) => r.id === look.recipeId) : undefined
  const planned = run?.image ? recipes.find((r) => r.id === run.image!.recipeId && r.available) : undefined
  const recipe = fromText(chosen) ? chosen : fromText(prior) ? prior : fromText(planned) ? planned : pickTextImageRecipe(recipes)
  if (!recipe) return undefined
  const own = recipe.id === chosen?.id
  const model = own ? s?.imageGen?.model || undefined : recipe.id === prior?.id ? look?.model : recipe.id === planned?.id ? run?.image?.model : undefined
  return {
    recipe,
    model,
    loras: own && s?.imageGen?.loras?.length ? s.imageGen.loras : undefined,
    settings: own ? s?.imageGen?.params : undefined,
    trigger: s?.imageGen?.trigger?.trim() || undefined,
    fmt: promptFormat(recipe.id, model ?? autoModelFile(recipe))
  }
}

const TAG_FORMATS = new Set(['danbooru', 'pony', 'anima'])
const isTagged = (fmt: FormatInfo | undefined): boolean => !!fmt && TAG_FORMATS.has(fmt.format)

function ensureAvailable(r: RecipeInfo): void {
  if (!r.available) throw new Error(`${r.name} isn't ready${r.missing?.length ? ` — missing ${r.missing.join(', ')}` : ''}. Start ComfyUI or pick another image model for the story.`)
}

/** The portrait request: upper body, facing the camera, plain background — in the story model's prompt format. */
async function portraitParams(c: Character, style: Style, llm: LlmChoice | undefined, run: FlowRun): Promise<Record<string, unknown>> {
  const { fmt } = style
  let prompt: string
  if (isTagged(fmt)) {
    let tags = c.appearanceTags ?? []
    if (!tags.length) {
      tags = await run.step('text', () => tagsFor(c.appearance || c.name, llm))
      if (tags.length) await db.patch('characters', c.id, { appearanceTags: tags })
    }
    prompt = buildPrompt(fmt, {
      subjects: [{ tags, view: 'front' }],
      cameraTags: ['upper body', 'looking at viewer', 'standing'],
      settingTags: ['simple background', 'grey background'],
      extra: style.trigger
    })
  } else {
    prompt = buildPrompt(fmt, {
      subjects: [{ look: c.appearance || c.name, action: 'looking at the viewer', view: 'front' }],
      camera: 'Upper-body character portrait, facing the camera, the outfit clearly visible',
      setting: 'a plain light grey studio background',
      lighting: 'Soft even studio lighting, sharp focus, highly detailed',
      extra: style.trigger
    })
  }
  const params: Record<string, unknown> = { prompt, aspect: '3:4' }
  if (style.model) params.model = style.model
  if (style.loras) params.loras = style.loras
  if (fmt.negative && style.recipe.params.some((p) => p.key === 'negative')) params.negative = fmt.negative
  return params
}

const STYLE_KEEP = 'Match the art style and rendering of the reference exactly'

/** Edit model for sheets and portrait updates: the story's own recipe when it takes references, else the plan's pick, else Qwen Edit / Klein. */
function editSetup(doc: StoryDoc, run?: FlowRun): { recipe?: RecipeInfo; params: Record<string, unknown> } {
  const s = isAdventureDoc(doc) ? doc.settings : undefined
  const recipes = useGen.getState().recipes
  const chosen = s?.imageRecipeId ? recipes.find((r) => r.id === s.imageRecipeId) : undefined
  if (chosen && takesImages(chosen) && chosen.available) return { recipe: chosen, params: { model: s?.imageGen?.model, loras: s?.imageGen?.loras, words: [STYLE_KEEP] } }
  const planned = run?.edit ? recipes.find((r) => r.id === run.edit!.recipeId && r.available && takesImages(r)) : undefined
  return { recipe: planned ?? pickEditRecipe(recipes), params: { words: [STYLE_KEEP] } }
}

const QUICK_SLOTS: SheetSlot[] = ['front', 'three-quarter-left', 'three-quarter-right', 'full-body']

export function storySheetSlots(detail: StoryCastSettings['sheetDetail']): SlotDef[] {
  if (detail === 'full') return SHEET_SLOTS
  const angles = SHEET_SLOTS.filter((s) => s.group === 'angles')
  return detail === 'quick' ? angles.filter((s) => QUICK_SLOTS.includes(s.slot)) : angles
}

async function outputOf(jobId: ID): Promise<ID> {
  const j = await waitForJob(jobId)
  if (j.status === 'done' && j.outputs[0]) return j.outputs[0]
  throw new Error(j.status === 'canceled' ? 'Canceled' : j.error || 'Nothing came back from the render')
}

// ─── Reading the story ───────────────────────────────────────────────────────

interface Reading {
  appearance: string
  tags: string[]
  /** 1girl / 1boy / 1other, from the gender the story gives them. */
  count?: string
  personality: string
  voice?: string
  line?: string
  /** Set when the story model couldn't help (the card text was used as is). */
  note?: string
}

function readSystem(fmt: FormatInfo | undefined): string {
  return `You read an interactive story and describe one of its characters for a consistent-character pipeline: a portrait, a character sheet and a voice.
Reply with ONE JSON object only:
{"name": string, "gender": "female" | "male" | "other", "appearance": string, "personality": string, "voice": string, "line": string}
- appearance: 40–80 words of visible traits only, in plain English: apparent age, gender, build, face, eyes, hair, skin, clothing, accessories, distinguishing marks (scars, tattoos, prosthetics). Use everything the story says; invent plausible details only where it is silent, fitting the story's setting. No name, no personality, no scenery.
- personality: 2–3 sentences: temperament, their part in the story, what they want.
- voice: one line for a voice designer: gender, age, pitch and timbre, accent, pace and manner (e.g. "gravelly baritone man in his sixties, slow Scottish lilt, dry and patient").
- line: one sentence of 8–20 words they would say, in character, without quote marks.${
    fmt
      ? `\nTheir portrait is painted by an image model that reads ${fmt.label.toLowerCase()}${isTagged(fmt) ? ' (the look is turned into tags for it — name every visible feature, garment and colour plainly)' : ' — make "appearance" concrete and visual, it is what the model sees'}. How that model reads prompts: ${fmt.guide}`
      : ''
  }`
}

const COUNT_TAG: Record<string, string> = { female: '1girl', male: '1boy', other: '1other' }
const COUNT_RE = /^\d+(girl|boy|other)s?$/

const GENDER_TAGS: Record<string, RegExp> = {
  '1girl': /^(?:\d*boys?|man|men|male|husband|father|old man)$/,
  '1boy': /^(?:\d*girls?|woman|women|female|wife|mother|old woman)$/
}

/** Count tag first (from the gender the story gives them), stray fragments and tags of the other gender dropped. */
function withCount(tags: string[], count: string | undefined): string[] {
  const own = count ?? tags.find((t) => COUNT_RE.test(t))
  const wrong = own ? GENDER_TAGS[own] : undefined
  const kept = tags.filter((t) => t.length > 2 && !/^\d+$/.test(t) && !(wrong && wrong.test(t)) && !(own && COUNT_RE.test(t) && t !== own))
  if (!kept.length) return kept
  return own && !kept.includes(own) ? [own, ...kept] : kept
}

/** The story model's reading of a character card and the passages about them. Never throws. */
async function readCharacter(doc: StoryDoc, card: StoryCard, fmt: FormatInfo | undefined, llm: LlmChoice | undefined): Promise<Reading> {
  const name = card.name.trim()
  const said = storyExcerpts(doc, cardKeys(card))
  const player = isAdventureDoc(doc) ? doc.player.name.trim() : ''
  const prompt = [
    doc.title && `Story: ${doc.title}`,
    doc.description && `Premise: ${clip(doc.description, 500)}`,
    `Character card "${name}"${card.triggers.trim() ? ` (also called: ${card.triggers.trim()})` : ''}:\n${card.entry.trim() || '(no entry yet)'}`,
    said && `What the story says about them (oldest first):\n"""\n${said}\n"""`,
    player && player.toLowerCase() !== name.toLowerCase() && `${player} is the player — describe ${name}, not them.`,
    `Describe ${name}.`
  ]
    .filter(Boolean)
    .join('\n\n')
  const fallback = (note: string): Reading => ({ appearance: clip(card.entry, 320), tags: [], personality: clip(card.entry, 420), note })
  try {
    const res = await completeJson<Record<string, unknown>>({ system: readSystem(fmt), prompt, maxTokens: 900, temperature: 0.4, llm, effort: helperEffort(isAdventureDoc(doc) ? doc.settings : undefined, 'characters') })
    if (!res) return fallback("The story model's answer wasn't usable — made from the card text")
    const appearance = clip(str(res.appearance), 700)
    const gender = str(res.gender).toLowerCase()
    const count = COUNT_TAG[/^f|woman|girl/.test(gender) ? 'female' : /^m|^man|boy/.test(gender) ? 'male' : gender ? 'other' : '']
    if (!appearance) return fallback("The story model didn't describe their look — made from the card text")
    return { appearance, tags: [], count, personality: clip(str(res.personality), 600) || clip(card.entry, 420), voice: clip(str(res.voice), 300) || undefined, line: clip(str(res.line).replace(/^["“'‘]+|["”'’]+$/g, ''), 200) || undefined }
  } catch (err) {
    return fallback(`The story model couldn't read them (${errorText(err)}) — made from the card text`)
  }
}

function readInto(ref: StoryRef, id: ID, card: StoryCard): Promise<void> {
  const cur = reading.get(id)
  if (cur) return cur
  const run = readIntoNow(ref, id, card).finally(() => reading.delete(id))
  reading.set(id, run)
  return run
}

async function readIntoNow(ref: StoryRef, id: ID, card: StoryCard): Promise<void> {
  phase(id, 'reading', true)
  try {
    const doc = getStory(ref)
    if (!doc) return
    const run = await runOf(ref)
    const llm = textOf(run, doc)
    const r = await run.step('text', () => llmQueue(() => readCharacter(doc, card, storyStyle(doc, run, ref)?.fmt, llm)))
    // Danbooru tags from the visual description alone (kept for tag-trained models: portraits and scenes).
    if (r.appearance) r.tags = withCount(await run.step('text', () => llmQueue(() => tagsFor(r.appearance, llm))), r.count)
    await db.update('characters', id, (cur) => ({
      ...cur,
      appearance: r.appearance || cur.appearance,
      appearanceTags: r.tags.length ? r.tags : cur.appearanceTags,
      description: r.personality || cur.description,
      fromStory: cur.fromStory && { ...cur.fromStory, sourceSig: cardSig(card), voiceDesign: r.voice ?? cur.fromStory.voiceDesign, voiceLine: r.line ?? cur.fromStory.voiceLine, error: r.note },
      updatedAt: Date.now()
    }))
  } finally {
    phase(id, 'reading', false)
  }
}

// ─── Portrait and sheet ──────────────────────────────────────────────────────

type PortraitMode = 'text' | 'edit' | 'keep'

/**
 * Render the portrait (from words, as an edit of the current one, or keep it) and then the sheet.
 * `replace`: the character already has a look — the new one swaps in only when every render is done.
 */
async function renderLook(ref: StoryRef, id: ID, mode: { replace: boolean; portrait: PortraitMode }): Promise<void> {
  const c = db.get('characters', id)
  const doc = getStory(ref)
  if (!c || !doc) return
  const edit = c.fromStory?.lookEdit
  const applied = mode.portrait !== 'keep' ? edit : undefined
  let portrait = c.referenceAssetId
  if (!portrait || mode.portrait !== 'keep') {
    phase(id, 'portrait', true)
    try {
      const run = await runOf(ref)
      let req: GenRequest
      const ed = editSetup(doc, run)
      if (mode.portrait === 'edit' && portrait && edit && ed.recipe?.available) {
        const keep = ed.recipe.id === 'flux2-klein' ? 'Keep the exact same person from image 1' : 'Keep the exact same person from <image1>'
        const extra = Object.fromEntries(Object.entries(ed.params).filter(([k, v]) => k !== 'words' && v !== undefined && !(Array.isArray(v) && !v.length)))
        req = withEditSettings({
          recipeId: ed.recipe.id,
          params: { prompt: `${edit.replace(/[.;\s]+$/, '')}. ${keep}: identical face, skin tone and art style, the same framing and plain background.`, images: [portrait], sizeFrom: 'reference', aspect: '3:4', ...extra }
        })
      } else {
        const style = storyStyle(doc, run, ref)
        if (!style) throw new Error('No image model is available. Start ComfyUI and check Models.')
        ensureAvailable(style.recipe)
        // The story's settings for its stills' model (sampling, hires fix…) paint the portrait too.
        req = withImageSettings({ recipeId: style.recipe.id, params: await portraitParams(c, style, textOf(run, doc), run) }, style.recipe.id, style.settings)
      }
      req.label = `${c.name} · Portrait`
      req.origin = { type: 'character', id }
      req.characterIds = [id]
      req.projectId = c.projectId
      const made: GenRequest = req
      // Rendered on the ComfyUI the plan picked; its turn lasts until the portrait is in.
      portrait = await run.step('images', async () => {
        const [job] = await useGen.getState().submit(run.pin(made))
        await patchOrigin(id, { pending: { step: 'portrait', jobs: { portrait: job.id }, replace: mode.replace, edit: applied, at: Date.now() }, error: undefined })
        return outputOf(job.id)
      })
      if (!mode.replace) await db.update('characters', id, (cur) => ({ ...cur, referenceAssetId: portrait, updatedAt: Date.now() }))
    } catch (err) {
      await patchOrigin(id, { pending: undefined, error: `Portrait: ${errorText(err)}` })
      throw err
    } finally {
      phase(id, 'portrait', false)
    }
  }
  await renderSheet(ref, id, portrait, mode.replace, applied)
}

async function renderSheet(ref: StoryRef, id: ID, portrait: ID, replace: boolean, applied?: string): Promise<void> {
  const c = db.get('characters', id)
  const doc = getStory(ref)
  if (!c || !doc) return
  const detail = storyCastOf(doc).sheetDetail ?? 'angles'
  const sheetDetail: Character['sheetDetail'] = detail === 'full' ? 'studio' : 'compact'
  phase(id, 'sheet', true)
  try {
    const run = await runOf(ref)
    const { recipe, params } = editSetup(doc, run)
    if (!recipe) throw new Error('Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein — start ComfyUI and check Models.')
    ensureAvailable(recipe)
    if (c.sheetDetail !== sheetDetail) await db.patch('characters', id, { sheetDetail })
    const base: Character = { ...c, sheetDetail, referenceAssetId: portrait }
    await run.step('images', async () => {
      const jobs: Record<string, ID> = {}
      for (const slot of storySheetSlots(detail)) {
        // The image editor's settings, then the sheets' (Settings → Images); the story's own model settings win.
        const plain = sheetSlotRequest(base, slot, recipe, params)
        const req = await withChoice(withEditSettings(plain), imageChoice('sheets'))
        for (const k of Object.keys(params)) if (k in plain.params) req.params[k] = plain.params[k]
        // A refresh keeps the current panels until every new one is in (they're swapped in by finishSheet).
        if (replace) req.origin = { type: 'character', id }
        const [job] = await useGen.getState().submit(run.pin(req))
        jobs[slot.slot] = job.id
      }
      await patchOrigin(id, { pending: { step: 'sheet', jobs, replace, portrait, edit: applied, at: Date.now() }, error: undefined })
      await finishSheet(id)
    })
  } catch (err) {
    await patchOrigin(id, { pending: undefined, error: `Sheet: ${errorText(err)}` })
    throw err
  } finally {
    phase(id, 'sheet', false)
  }
}

/** Whatever is left of `edit` once `applied` (its older part) is on the sheet. */
function remainingEdit(edit: string | undefined, applied: string | undefined): string | undefined {
  if (!edit || !applied) return edit
  if (edit === applied) return undefined
  return edit.startsWith(applied) ? edit.slice(applied.length).replace(/^[;\s]+/, '') || undefined : edit
}

async function finishSheet(id: ID): Promise<void> {
  const p = db.get('characters', id)?.fromStory?.pending
  if (!p || p.step !== 'sheet') return
  const done = await Promise.all(Object.entries(p.jobs).map(async ([slot, jobId]) => ({ slot: slot as SheetSlot, job: await waitForJob(jobId).catch(() => undefined) })))
  const cur = db.get('characters', id)
  if (!cur?.fromStory || cur.fromStory.pending?.at !== p.at) return
  const ok = done.filter((d) => d.job?.status === 'done' && d.job.outputs[0])
  const error = ok.length ? undefined : `Sheet: ${done.find((d) => d.job?.error)?.job?.error ?? 'nothing came back from the renders'}`
  if (p.replace && ok.length) {
    const slots = Object.fromEntries(ok.map((d) => [d.slot, d.job!.outputs[0]])) as Partial<Record<SheetSlot, ID>>
    await db.update('characters', id, (c) => ({
      ...c,
      sheet: { ...c.sheet, ...slots },
      referenceAssetId: p.portrait ?? c.referenceAssetId,
      fromStory: c.fromStory && { ...c.fromStory, pending: undefined, lookEdit: remainingEdit(c.fromStory.lookEdit, p.edit), error },
      updatedAt: Date.now()
    }))
    // They are sheet panels now, not loose generations.
    for (const d of ok) void db.patch('assets', d.job!.outputs[0], { origin: { type: 'character', id, sub: d.slot } }).catch(() => {})
  } else {
    await patchOrigin(id, { pending: undefined, error, ...(ok.length ? { lookEdit: remainingEdit(cur.fromStory.lookEdit, p.edit) } : {}) })
  }
}

const refreshTimers = new Map<ID, ReturnType<typeof setTimeout>>()
const refreshAgain = new Set<ID>()

/** Portrait + sheet work for one character, one run at a time. */
async function lookTask(ref: StoryRef, id: ID, mode: { replace: boolean; portrait: PortraitMode }): Promise<void> {
  if (looking.has(id)) {
    refreshAgain.add(id)
    return
  }
  looking.add(id)
  try {
    await renderLook(ref, id, mode)
  } finally {
    looking.delete(id)
    // The story changed their look again while this ran: go again (debounced).
    if (refreshAgain.delete(id) && db.get('characters', id)?.fromStory?.lookEdit) scheduleRefresh(ref, id)
  }
}

function scheduleRefresh(ref: StoryRef, id: ID, delay = 15_000): void {
  clearTimeout(refreshTimers.get(id))
  refreshTimers.set(
    id,
    setTimeout(() => {
      refreshTimers.delete(id)
      if (looking.has(id)) refreshAgain.add(id)
      else void refreshStoryLook(ref, id, { background: true }).catch(warn('refresh'))
    }, delay)
  )
}

/**
 * Re-render a story character's portrait and sheet. Look changes the story made are applied as an
 * edit of the current portrait (same face); `reroll` paints a new portrait from their description.
 */
export async function refreshStoryLook(ref: StoryRef, id: ID, opts: { reroll?: boolean; background?: boolean } = {}): Promise<void> {
  const c = db.get('characters', id)
  if (!c) return
  const has = !!c.referenceAssetId || Object.keys(c.sheet).length > 0
  const portrait: PortraitMode = !c.referenceAssetId || opts.reroll ? 'text' : c.fromStory?.lookEdit ? 'edit' : 'keep'
  await withStoryRun(ref, !!opts.background, () => lookTask(ref, id, { replace: has, portrait })).catch(unlessCanceled)
}

// ─── Voice ───────────────────────────────────────────────────────────────────

const DEFAULT_LINE = "You came all this way to find me. Sit down, and tell me what you really want."

async function readVoice(c: Character, doc: StoryDoc | undefined, llm: LlmChoice | undefined): Promise<{ voice?: string; line?: string }> {
  const res = await completeJson<Record<string, unknown>>({
    system:
      'You cast voices for story characters. Reply with ONE JSON object: {"voice": string, "line": string}. voice: one line for a voice designer — gender, age, pitch and timbre, accent, pace and manner. line: one sentence of 8–20 words they would say, in character, without quote marks.',
    prompt: `${doc?.title ? `Story: ${doc.title}\n` : ''}Character: ${c.name}\nLooks: ${c.appearance || 'unknown'}\nWho they are: ${c.description || 'unknown'}`,
    maxTokens: 300,
    temperature: 0.6,
    llm,
    effort: helperEffort(doc && isAdventureDoc(doc) ? doc.settings : undefined, 'characters')
  })
  return { voice: clip(str(res?.voice), 300) || undefined, line: clip(str(res?.line).replace(/^["“'‘]+|["”'’]+$/g, ''), 200) || undefined }
}

/** Design a voice from how the story describes them; its sample becomes their voice (narration, dialogue, H3 <Audio>). */
export async function makeStoryVoice(ref: StoryRef, id: ID, opts: { background?: boolean } = {}): Promise<void> {
  if (voicing.has(id)) return
  voicing.add(id)
  phase(id, 'voice', true)
  try {
    await withStoryRun(ref, !!opts.background, async (run) => {
      const c = db.get('characters', id)
      if (!c) return
      let design = c.fromStory?.voiceDesign?.trim()
      let line = c.fromStory?.voiceLine?.trim()
      if (!design) {
        const doc = getStory(ref)
        const v = await run.step('text', () => llmQueue(() => readVoice(c, doc, doc ? textOf(run, doc) : undefined)))
        design = v.voice
        line = line || v.line
        if (design) await patchOrigin(id, { voiceDesign: design, voiceLine: line })
      }
      if (!design) throw new Error("Couldn't tell how they sound — describe their voice in Characters")
      await patchOrigin(id, { voicePending: true })
      const text = line || DEFAULT_LINE
      const description = design
      // The voice engine runs where the plan put it (a GPU with room, or after the images).
      const asset = await run.step('voice', () => voiceQueue(() => invoke('voice:design', { description, text, name: `${c.name} voice`, characterIds: [id] })))
      const connectorId = typeof asset.params?.connectorId === 'string' ? asset.params.connectorId : undefined
      await db.update('characters', id, (cur) => ({
        ...cur,
        voice: { ...(connectorId ? { connectorId } : {}), design: description, sampleAssetId: asset.id, sampleText: text },
        fromStory: cur.fromStory && { ...cur.fromStory, voicePending: false, error: cur.fromStory.error?.startsWith('Voice:') ? undefined : cur.fromStory.error },
        updatedAt: Date.now()
      }))
    })
  } catch (err) {
    await patchOrigin(id, isFlowCanceled(err) ? { voicePending: false } : { voicePending: false, error: `Voice: ${errorText(err)}` })
    if (!isFlowCanceled(err)) throw err
  } finally {
    voicing.delete(id)
    phase(id, 'voice', false)
  }
}

// ─── Making characters ───────────────────────────────────────────────────────

/**
 * Read (if not yet) and render / voice per the story's settings. One run per character, under the story's
 * plan (`background`: automatic mode). A plan the user cancelled leaves the character to finish later.
 */
function finishCharacter(ref: StoryRef, id: ID, card: StoryCard, background = false): Promise<void> {
  const cur = finishing.get(id)
  if (cur) return cur
  const run = withStoryRun(ref, background, () => finishNow(ref, id, card, background))
    .catch(unlessCanceled)
    .finally(() => finishing.delete(id))
  finishing.set(id, run)
  return run
}

async function finishNow(ref: StoryRef, id: ID, card: StoryCard, background: boolean): Promise<void> {
  if (db.get('characters', id)?.fromStory?.sourceSig === undefined) await readInto(ref, id, card)
  const c = db.get('characters', id)
  const s = storyCastOf(getStory(ref))
  if (!c) return
  const tasks: Promise<unknown>[] = []
  if (s.sheets && !c.fromStory?.pending && !looking.has(id) && !Object.keys(c.sheet).length) tasks.push(lookTask(ref, id, { replace: false, portrait: c.referenceAssetId ? 'keep' : 'text' }))
  if (s.voices && !c.voice?.sampleAssetId && !c.fromStory?.voicePending) tasks.push(makeStoryVoice(ref, id, { background }))
  const failed = (await Promise.allSettled(tasks)).find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failed) throw failed.reason
}

/**
 * Turn a character card into a Stitch character. Resolves once the character exists and the card is
 * linked; `done` settles when its portrait, sheet and voice are in (per the story's settings).
 * `card` passes a card that may not be saved yet (the card editor's draft).
 */
export async function makeStoryCharacter(ref: StoryRef, cardId: ID, opts: { card?: StoryCard; auto?: boolean } = {}): Promise<{ character: Character; done: Promise<void> } | undefined> {
  const key = `${refKey(ref)}|${cardId}`
  if (making.has(key)) return undefined
  making.add(key)
  try {
    await loadCollection('characters')
    const doc = getStory(ref)
    if (!doc) throw new Error('This story was deleted')
    const card = opts.card ?? doc.cards.find((c) => c.id === cardId)
    if (!card || card.type !== 'character') throw new Error('Only character cards can become characters')
    if (!card.name.trim()) throw new Error('Give the card a name first')
    const linked = card.characterId ? db.get('characters', card.characterId) : undefined
    if (linked) {
      // Ours but unfinished (the app closed while reading): pick it up.
      const done = ownedBy(linked, ref) && linked.fromStory?.sourceSig === undefined ? finishCharacter(ref, linked.id, card, !!opts.auto) : Promise.resolve()
      return { character: linked, done }
    }
    const s = storyCastOf(doc)
    let c = storyCharacterFor(ref, cardId)
    if (!c) {
      const now = Date.now()
      c = {
        id: nanoid(10),
        name: card.name.trim(),
        description: '',
        appearance: '',
        createdAt: now,
        updatedAt: now,
        projectId: doc.projectId,
        sheet: {},
        sheetDetail: s.sheetDetail === 'full' ? 'studio' : 'compact',
        locked: false,
        tags: ['story'],
        fromStory: { ...(ref.kind === 'adventures' ? { adventureId: ref.id } : { scenarioId: ref.id }), cardId, title: doc.title.trim() || 'Untitled story' }
      }
      await db.put('characters', c)
    }
    await linkCard(ref, cardId, c.id)
    if (opts.auto) await markSeen(ref, cardId)
    const id = c.id
    const done = finishCharacter(ref, id, card, !!opts.auto)
    return { character: c, done }
  } finally {
    // Stays guarded until the card is linked; later calls see the link.
    setTimeout(() => making.delete(key), 1500)
  }
}

/** A story character still missing what the story's settings ask for (portrait + sheet, voice) and not being worked on. */
export function isUnfinished(c: Character, s: StoryCastSettings): boolean {
  const fs = c.fromStory
  if (!fs || looking.has(c.id) || voicing.has(c.id) || finishing.has(c.id) || reading.has(c.id)) return false
  return fs.sourceSig === undefined || (s.sheets && !fs.pending && !Object.keys(c.sheet).length) || (s.voices && !fs.voicePending && !c.voice?.sampleAssetId)
}

/** This story's characters that are linked to their card but unfinished (e.g. ComfyUI was off). */
export function unfinishedStoryCharacters(ref: StoryRef, doc: StoryDoc): { card: StoryCard; character: Character }[] {
  const s = storyCastOf(doc)
  const out: { card: StoryCard; character: Character }[] = []
  for (const card of doc.cards) {
    const c = card.characterId ? db.get('characters', card.characterId) : undefined
    if (c && ownedBy(c, ref) && c.fromStory?.cardId === card.id && !card.cast && isUnfinished(c, s)) out.push({ card, character: c })
  }
  return out
}

/**
 * "Make all": every character card that isn't a character yet, and this story's characters still missing
 * their portrait, sheet or voice (tried again). Returns how many were started.
 */
export async function makeAllStoryCharacters(ref: StoryRef, onError?: (name: string, err: unknown) => void): Promise<number> {
  const doc = getStory(ref)
  if (!doc) return 0
  const cards = storyCharacterCandidates(doc)
  if (!cards.length && !unfinishedStoryCharacters(ref, doc).length) return 0
  // One plan for the whole batch, settled (and asked about, if it must) before anything starts.
  try {
    await withStoryRun(ref, false, async () => {})
  } catch (err) {
    if (isFlowCanceled(err)) return 0
    throw err
  }
  for (const card of cards) {
    void makeStoryCharacter(ref, card.id)
      .then((r) => r?.done)
      .catch((err) => onError?.(card.name, err))
  }
  const unfinished = unfinishedStoryCharacters(ref, doc)
  for (const { card, character } of unfinished) {
    void patchOrigin(character.id, { error: undefined })
      .then(() => finishCharacter(ref, character.id, card))
      .catch((err) => onError?.(card.name, err))
  }
  return cards.length + unfinished.length
}

// ─── The story changes them ──────────────────────────────────────────────────

const LOOK_SYSTEM = `You keep a story character's look in sync with an interactive story. Compare their current appearance with what the story now says about them. Only visible, physical changes count — hair, clothing, injuries, scars, age, build, accessories — not mood, actions or where they are.
Reply with ONE JSON object only: {"changed": true | false, "appearance": string, "edit": string}
- appearance: the full updated description (40–80 words, visible traits only, plain English); the current one unchanged when nothing visible changed.
- edit: one short image-edit instruction in the imperative that names only what visibly changed, or "" when nothing changed.`

const WORD_RE = /[\p{L}]{4,}/gu

/** Longer words in `after` that `before` doesn't have. */
function freshWords(before: string, after: string): string[] {
  const old = new Set((before.toLowerCase().match(WORD_RE) ?? []).map((w) => w))
  return [...new Set((after.toLowerCase().match(WORD_RE) ?? []).filter((w) => !old.has(w)))]
}

/** The parts of the new description the old one doesn't have ("shaved bald, black eyepatch over her right eye"). */
function lookDiff(before: string, after: string): string {
  const parts = (s: string): string[] =>
    s
      .split(/[,;]|\.\s+|\s+and\s+/)
      .map((x) => x.trim())
      .filter(Boolean)
  const old = new Set(parts(before).map(norm))
  return parts(after)
    .filter((x) => !old.has(norm(x)))
    .join(', ')
}

/** An edit instruction for the portrait: the model's, when it's about what changed; else built from the difference. */
function lookEditFor(before: string, after: string, suggested: string): string {
  const fresh = freshWords(before, after)
  const said = suggested.toLowerCase()
  if (suggested && (!fresh.length || fresh.some((w) => said.includes(w)))) return suggested
  const diff = lookDiff(before, after)
  return diff ? `Change their look: ${clip(diff, 260)}` : `Change their look to: ${clip(after, 260)}`
}

const checked = new Map<ID, string>()

/** Re-read a story character's look after their card changed or a passage described them anew. */
async function updateLook(ref: StoryRef, cardId: ID, id: ID, evidence?: string): Promise<void> {
  const doc = getStory(ref)
  const c = db.get('characters', id)
  const card = doc?.cards.find((x) => x.id === cardId)
  if (!doc || !c?.fromStory || !card || card.cast || !ownedBy(c, ref)) return
  phase(id, 'updating', true)
  try {
    // A renamed card renames its character.
    if (!evidence && card.name.trim() && card.name.trim() !== c.name) await db.update('characters', id, (cur) => ({ ...cur, name: card.name.trim(), updatedAt: Date.now() }))
    const sig = cardSig(card)
    const prompt = [`Character: ${c.name}`, `Current appearance: ${c.appearance || '(none yet)'}`, `Their story card now says:\n${card.entry.trim() || '(empty)'}`, evidence && `New passage about them:\n"""\n${evidence}\n"""`]
      .filter(Boolean)
      .join('\n\n')
    // Under the story's plan (automatic, so it never asks): the text model it placed.
    const res = await withStoryRun(ref, true, (run) => run.step('text', () => llmQueue(() => completeJson<Record<string, unknown>>({ system: LOOK_SYSTEM, prompt, maxTokens: 700, temperature: 0.3, llm: textOf(run, doc), effort: helperEffort(isAdventureDoc(doc) ? doc.settings : undefined, 'characters') }))))
    const appearance = clip(str(res?.appearance), 700)
    const changed = res?.changed === true || str(res?.changed).toLowerCase() === 'true'
    if (!res || !changed || !appearance || norm(appearance) === norm(c.appearance)) {
      if (res) await patchOrigin(id, { sourceSig: evidence ? c.fromStory.sourceSig : sig })
      return
    }
    const tags = withCount(await withStoryRun(ref, true, (run) => run.step('text', () => llmQueue(() => tagsFor(appearance, textOf(run, doc))))), c.appearanceTags?.find((t) => COUNT_RE.test(t)))
    const edit = lookEditFor(c.appearance, appearance, clip(str(res.edit), 300))
    await db.update('characters', id, (cur) => ({
      ...cur,
      appearance,
      appearanceTags: tags.length ? tags : cur.appearanceTags,
      fromStory: cur.fromStory && { ...cur.fromStory, sourceSig: evidence ? cur.fromStory.sourceSig : sig, lookEdit: [cur.fromStory.lookEdit, edit].filter(Boolean).join('; ').slice(-900) },
      updatedAt: Date.now()
    }))
    const s = storyCastOf(getStory(ref))
    if (s.auto && s.sheets && (c.referenceAssetId || Object.keys(c.sheet).length)) scheduleRefresh(ref, id)
  } finally {
    phase(id, 'updating', false)
  }
}

/** Words that mark a sentence as describing how someone looks. */
const PHYSICAL =
  /\b(hair|haired|bald|shaved|braids?|braided|ponytail|dyed|beard|bearded|moustache|mustache|eyes?|eyed|eyepatch|scars?|scarred|tattoos?|tattooed|freckles?|piercings?|pierced|wrinkles?|wearing|wears|wore|dressed|clad|cloak|coat|armou?r|robes?|dress|gown|jacket|uniform|mask|masked|helmet|hood|hooded|glasses|spectacles|crown|hat|boots|gloves|earrings?|necklace|amulet|bandages?|bandaged|bruised|bruises|wound|wounded|limp|prosthetic|missing (?:an? )?(?:arm|leg|eye|hand|finger)|bloodied|blood-?(?:stained|soaked)|pale|tanned|sunburnt|gaunt|muscular|scrawny|towering|pregnant|aged|older|younger)\b/i

function scanPassage(ref: StoryRef, actionId: ID): void {
  const doc = getStory(ref)
  if (!doc || !isAdventureDoc(doc) || !storyCastOf(doc).auto) return
  const a = doc.actions.find((x) => x.id === actionId)
  if (!a) return
  const sentences = a.text.split(/(?<=[.!?…]["”’']?)\s+|\n+/)
  for (const card of doc.cards) {
    if (!card.characterId || card.cast) continue
    const c = db.get('characters', card.characterId)
    if (!c?.fromStory || !ownedBy(c, ref) || c.fromStory.cardId !== card.id || c.fromStory.sourceSig === undefined) continue
    const re = keyRe(cardKeys(card))
    if (!re) continue
    // Sentences naming them, and the one after (“She wears …”).
    const hits: string[] = []
    sentences.forEach((t, i) => {
      if (!re.test(t)) return
      for (const x of [t, sentences[i + 1]]) if (x && PHYSICAL.test(x) && !hits.includes(x)) hits.push(x)
    })
    if (hits.length) void updateLook(ref, card.id, c.id, clip(hits.join(' '), 700)).catch(warn('passage look'))
  }
}

/** Automatic makes for new character cards; look updates for story characters whose card changed. */
function reconcile(ref: StoryRef): void {
  const doc = getStory(ref)
  if (!doc) return
  const s = storyCastOf(doc)
  if (s.auto) {
    for (const card of storyCharacterCandidates(doc)) {
      if (s.seen?.includes(card.id)) continue
      if (!card.entry.trim() && !storyExcerpts(doc, cardKeys(card), 200)) continue
      void makeStoryCharacter(ref, card.id, { auto: true })
        .then((r) => r?.done)
        .catch(warn(`make ${card.name}`))
    }
  }
  for (const card of doc.cards) {
    if (!card.characterId || card.cast) continue
    const c = db.get('characters', card.characterId)
    const fs = c?.fromStory
    // (While their first portrait / sheet renders the look can still change; the refresh waits for that run.)
    if (!c || !fs || !ownedBy(c, ref) || fs.cardId !== card.id || fs.sourceSig === undefined || reading.has(c.id)) continue
    const sig = cardSig(card)
    if (sig === fs.sourceSig || checked.get(c.id) === sig) continue
    checked.set(c.id, sig)
    void updateLook(ref, card.id, c.id).catch(warn('card look'))
  }
}

/** Renders queued before the page closed (or before a restart), voices and readings cut short: pick them up. */
export function resumeStoryCharacters(ref: StoryRef): void {
  const doc = getStory(ref)
  if (!doc) return
  for (const c of db.all('characters')) {
    const fs = c.fromStory
    if (!fs || !ownedBy(c, ref)) continue
    const card = doc.cards.find((x) => x.id === fs.cardId && x.characterId === c.id)
    if (fs.sourceSig === undefined) {
      if (card) void finishCharacter(ref, c.id, card, true).catch(warn('resume'))
      continue
    }
    if (fs.pending && !looking.has(c.id)) {
      const p = fs.pending
      looking.add(c.id)
      void (async () => {
        try {
          if (p.step === 'portrait') {
            phase(c.id, 'portrait', true)
            let portrait: ID
            try {
              portrait = await outputOf(p.jobs.portrait)
            } catch (err) {
              await patchOrigin(c.id, { pending: undefined, error: `Portrait: ${errorText(err)}` })
              return
            } finally {
              phase(c.id, 'portrait', false)
            }
            if (!p.replace) await db.update('characters', c.id, (cur) => ({ ...cur, referenceAssetId: portrait, updatedAt: Date.now() }))
            // New sheet renders: under the story's plan (automatic — it never asks).
            await withStoryRun(ref, true, () => renderSheet(ref, c.id, portrait, !!p.replace, p.edit)).catch(unlessCanceled)
          } else {
            phase(c.id, 'sheet', true)
            try {
              await finishSheet(c.id)
            } finally {
              phase(c.id, 'sheet', false)
            }
          }
        } catch (err) {
          warn('resume render')(err)
        } finally {
          looking.delete(c.id)
        }
      })()
    }
    if (fs.voicePending && !voicing.has(c.id)) void makeStoryVoice(ref, c.id, { background: true }).catch(warn('resume voice'))
  }
}

// ─── The scene director's people ─────────────────────────────────────────────

/** Words that name a role, not a person ("the guard", "Bartender", "Old woman"). */
const ROLES = new Set(
  'guard guards soldier soldiers woman women man men girl girls boy boys child children kid kids stranger strangers figure figures person people someone somebody anyone everyone everybody nobody crowd voice voices bartender barkeep barmaid innkeeper merchant vendor shopkeeper waiter waitress servant maid butler driver pilot officer policeman policewoman cop detective doctor nurse priest priestess monk nun knight villager villagers farmer townsfolk bandit bandits thug thugs mercenary mercenaries assassin thief thieves hunter traveler traveller elder elderly narrator player protagonist hero heroine villain enemy enemies creature creatures monster monsters beast wolf dog cat horse dragon robot android computer receptionist clerk teacher student boss manager operator mom dad wife husband son daughter grandmother grandfather grandma grandpa friend companion leader chief guide healer soldier scout sentry watchman captain crew sailor sailors pirate pirates rider riders noble nobles courtier messenger herald orc elf dwarf goblin troll vampire ghost spirit shadow unknown'.split(' ')
)

/** "the guard", "a woman", "Bartender", "Old man" — not a named person. */
export function isGenericPerson(name: string): boolean {
  const n = name.trim()
  if (!n) return true
  if (/^(?:the|a|an|some|another|one|two|three|several|many|few|any|every|each|this|that|these|those|his|her|their|my|your|our|its)\s/i.test(n)) return true
  // Scripts with capitals: a name has one ("guard" isn't one, "Mira" is).
  if (/[\p{Ll}\p{Lu}]/u.test(n) && !/\p{Lu}/u.test(n)) return true
  const words = n
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}'-]/gu, '').toLowerCase())
    .filter(Boolean)
  return !words.length || words.every((w) => ROLES.has(w) || TITLES.has(w.replace(/\.$/, '')))
}

/** Does a card already stand for this person? */
function cardFor(cards: StoryCard[], name: string): StoryCard | undefined {
  const low = name.trim().toLowerCase()
  const words = low.split(/\s+/).filter((w) => w.length >= 3 && !TITLES.has(w))
  return cards.find((c) => {
    if (c.type !== 'character') return false
    const keys = cardKeys(c)
    const named = new Set(c.name.toLowerCase().split(/\s+/))
    return keys.includes(low) || keys.some((k) => words.includes(k)) || (words.length > 0 && words.every((w) => named.has(w))) || (keyRe(keys)?.test(name) ?? false)
  })
}

const noted = new Map<ID, Set<string>>()

/**
 * The scene director calls this with the named people in every shot it plans. When the adventure's
 * "create characters from the story" setting is on, new people get a story card and a Stitch
 * character (portrait → sheet → voice). Returns at once — the work runs in the background — and
 * never throws.
 */
export function noteStoryPeople(adv: Adventure, people: StoryPerson[]): void {
  try {
    const doc = db.get('adventures', adv.id) ?? adv
    const s = storyCastOf(doc)
    if (!s.auto || !Array.isArray(people) || !people.length) return
    const ref: StoryRef = { kind: 'adventures', id: adv.id }
    const mine = noted.get(adv.id) ?? new Set<string>()
    noted.set(adv.id, mine)
    const player = doc.player.name.trim().toLowerCase()
    const self = doc.player.characterId ? db.get('characters', doc.player.characterId)?.name.trim().toLowerCase() : undefined
    for (const p of people) {
      const name = typeof p?.name === 'string' ? p.name.replace(/\s+/g, ' ').replace(/^["“'‘]+|["”'’]+$/g, '').trim() : ''
      const low = name.toLowerCase()
      if (!name || name.length > 60 || mine.has(low)) continue
      mine.add(low)
      if (low === 'you' || low === player || low === self || isGenericPerson(name)) continue
      const existing = cardFor(doc.cards, name)
      if (existing) {
        // Already in the story: the user's cast and linked characters stay as they are; an unlinked card is made.
        if (!existing.characterId && !existing.cast && !s.seen?.includes(existing.id)) void makeStoryCharacter(ref, existing.id, { auto: true }).then((r) => r?.done).catch(warn(`make ${name}`))
        continue
      }
      const description = typeof p.description === 'string' ? p.description.replace(/\s+/g, ' ').trim() : ''
      const card = newCard({
        type: 'character',
        name,
        entry: description ? `${name}: ${clip(description, LIMITS.entry - name.length - 4)}` : `${name} is a character in this story.`,
        triggers: castTriggers({ name })
      })
      let added = false
      void editStory(ref, (cur) => {
        if (cardFor(cur.cards, name)) return {}
        added = true
        return { cards: [...cur.cards, card] }
      })
        .then(() => (added ? makeStoryCharacter(ref, card.id, { card, auto: true }) : undefined))
        .then((r) => r?.done)
        .catch(warn(`make ${name}`))
    }
  } catch (err) {
    warn('noteStoryPeople')(err)
  }
}

// ─── While a story is open ───────────────────────────────────────────────────

/**
 * Mount on a story's editor (play screen, scenario editor): background writes merge through its
 * autosave `change`, unfinished renders resume, and — per the story's settings — new character cards
 * become characters and story characters follow changes to their card and the passages about them.
 */
export function useStoryCharacters<T extends StoryDoc>(kind: StoryKind, doc: T | undefined, change: (fn: (cur: T) => Partial<T>) => void): void {
  const id = doc?.id
  const ref = useMemo<StoryRef | undefined>(() => (id ? { kind, id } : undefined), [kind, id])
  const characters = useCollection('characters')
  const loaded = characters.length > 0 || db.all('characters').length > 0
  // The story open on the PC and a phone at once: the background work (resuming, automatic characters and location
  // sheets, reading new passages) is done by one of them — the one in use (a minimised PC lets the phone have it).
  const idle = useIdle()
  const lead = useLease(ref ? `story:${refKey(ref)}` : undefined, !idle)

  useEffect(() => {
    if (!ref) return
    const k = refKey(ref)
    const ed = change as unknown as Editor
    editors.set(k, ed)
    return () => {
      if (editors.get(k) === ed) editors.delete(k)
    }
  }, [ref, change])

  const resumed = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!ref || !lead || resumed.current === ref.id) return
    // Wait for the characters to load (an empty list could just mean "not yet").
    const t = setTimeout(() => {
      resumed.current = ref.id
      void loadCollection('characters').then(() => resumeStoryCharacters(ref))
      resumeLocationSheets(ref)
    }, loaded ? 300 : 1500)
    return () => clearTimeout(t)
  }, [ref, loaded, lead])

  const s = doc ? storyCastOf(doc) : undefined
  const cards = doc?.cards
  // This story's characters (what their looks were read from): a finished run re-checks against the cards.
  const oursKey = useMemo(
    () =>
      id
        ? characters
            .filter((c) => c.fromStory && (c.fromStory.adventureId === id || c.fromStory.scenarioId === id))
            .map((c) => `${c.id}:${c.fromStory?.sourceSig ?? ''}:${c.fromStory?.pending ? 1 : 0}`)
            .join('|')
        : '',
    [characters, id]
  )
  useEffect(() => {
    if (!ref || !cards || !lead) return
    const t = setTimeout(() => reconcile(ref), 1500)
    return () => clearTimeout(t)
  }, [ref, cards, s?.auto, s?.sheets, oursKey, lead])

  // Location sheets on their own: location cards with none get one (a card being written waits until it settles).
  const unsheeted = useMemo(
    () => (cards ?? []).filter((c) => isLocationCard(c) && c.name.trim() && c.entry.trim() && (!c.sheet || (!c.sheet.pending && !c.sheet.error && missingViews(c).some((v) => v.startsWith('inside'))))).map((c) => c.id).join(','),
    [cards]
  )
  useEffect(() => {
    if (!ref || !lead || !s?.locations || !unsheeted) return
    const t = setTimeout(() => {
      const doc = getStory(ref)
      if (!doc) return
      void (async () => {
        for (const c of doc.cards.filter((x) => isLocationCard(x) && x.name.trim() && x.entry.trim() && !x.sheet)) await makeLocationSheet(ref, c.id, { background: true }).catch((err) => console.warn('[location sheets]', errorText(err)))
        // A building painted before sheets had an inside gets its main room (once: a failed run leaves its error and waits).
        for (const c of doc.cards.filter((x) => isLocationCard(x) && x.sheet && !x.sheet.pending && !x.sheet.error && missingViews(x).some((v) => v.startsWith('inside')))) await makeLocationSheet(ref, c.id, { background: true, only: missingViews(c).filter((v) => v.startsWith('inside')) }).catch((err) => console.warn('[location sheets]', errorText(err)))
      })()
    }, 4000)
    return () => clearTimeout(t)
  }, [ref, s?.locations, unsheeted, lead])

  // New passages — and a new version of the newest one (Retry): story characters they describe anew (automatic mode).
  const last = doc && isAdventureDoc(doc) ? doc.actions[doc.actions.length - 1] : undefined
  const lastId = last?.id
  const lastKey = last ? `${last.id}:${textSig(last.text)}` : undefined
  const lastAi = !!last && isAiAction(last)
  const seen = useRef<{ init: boolean; key?: string }>({ init: false })
  useEffect(() => {
    if (!ref || !doc) return
    if (!seen.current.init) {
      seen.current = { init: true, key: lastKey }
      return
    }
    if (seen.current.key === lastKey) return
    seen.current.key = lastKey
    if (!lastId || !lastAi || !s?.auto || !lead) return
    const t = setTimeout(() => scanPassage(ref, lastId), 2500)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, lastKey])
}

// ─── Status for the story card UI ────────────────────────────────────────────

export interface StoryCardStatus {
  character?: Character
  /** Made from this story's card: story actions (refresh, voice) apply. */
  ours: boolean
  /** What's happening now (reading, updating, portrait, sheet, voice). */
  phase?: StoryCharPhase
  /** Portrait / sheet jobs while they render. */
  progress?: { done: number; total: number; value?: number }
  error?: string
  /** The story changed their look since the sheet was rendered. */
  lookChanged: boolean
}

const PHASE_ORDER: StoryCharPhase[] = ['reading', 'updating', 'portrait', 'sheet', 'voice']

export function useStoryCardStatus(ref: StoryRef | undefined, card: StoryCard): StoryCardStatus {
  const character = useDoc('characters', card.characterId)
  const runs = useStoryCharRuns((st) => (character ? st.runs[character.id] : undefined))
  const pending = character?.fromStory?.pending
  const jobIds = pending ? Object.values(pending.jobs) : []
  // A string, so tiles re-render only when these jobs move.
  const key = useGen((st) => {
    if (!jobIds.length) return ''
    let done = 0
    let sum = 0
    for (const j of jobIds) {
      const job = st.jobs[j]
      if (!job) continue
      if (job.status === 'done' || job.status === 'error' || job.status === 'canceled') {
        done++
        sum += 1
      } else if (job.status === 'running' && job.progress?.max) sum += job.progress.value / job.progress.max
    }
    return `${done}/${jobIds.length}/${(sum / jobIds.length).toFixed(2)}`
  })
  const ours = !!ref && ownedBy(character, ref)
  const live = PHASE_ORDER.find((p) => runs?.[p])
  const ph: StoryCharPhase | undefined = live ?? (pending ? pending.step : character?.fromStory?.voicePending ? 'voice' : undefined)
  const [d, t, v] = key.split('/')
  return {
    character,
    ours,
    phase: ph,
    progress: key ? { done: Number(d), total: Number(t), value: Number(v) } : undefined,
    error: character?.fromStory?.error,
    lookChanged: !!character?.fromStory?.lookEdit
  }
}

export const PHASE_LABEL: Record<StoryCharPhase, string> = {
  reading: 'Reading',
  updating: 'Updating look',
  portrait: 'Portrait',
  sheet: 'Sheet',
  voice: 'Voice'
}
