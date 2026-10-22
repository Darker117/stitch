// Which music model runs a request. "Auto" picks by what's asked: sounds → Stable Audio; anything that re-renders
// or references audio (cover, remix, extend, replace, voice, inspo) → the model that can (ACE-Step); sung songs →
// the best installed vocal model; instrumentals → ACE-Step. A chosen model that can't do what's asked says why.
import { MUSIC_MODELS, musicModel, type MusicCreateInput, type MusicModelId, type MusicModelInfo } from '@shared/music'
import type { RecipeInfo } from '@shared/types'
import { useGen } from '@/stores/gen'

export type Caps = MusicModelInfo['caps']
export type CapKey = keyof Omit<Caps, 'maxSeconds'>

/** Installed = its recipe is listed and its files are there. */
export function recipeOf(m: MusicModelInfo, recipes: RecipeInfo[] = useGen.getState().recipes): RecipeInfo | undefined {
  return recipes.find((r) => r.id === m.recipeId)
}

export function isInstalled(m: MusicModelInfo, recipes: RecipeInfo[] = useGen.getState().recipes): boolean {
  return !!recipeOf(m, recipes)?.available
}

export type ModelState = 'ready' | 'missing' | 'unlisted'

export function modelState(m: MusicModelInfo, recipes: RecipeInfo[] = useGen.getState().recipes): ModelState {
  const r = recipeOf(m, recipes)
  return !r ? 'unlisted' : r.available ? 'ready' : 'missing'
}

/** Short name for pills ("ACE-Step", "Stable Audio"). */
export function shortLabel(id: MusicModelId): string {
  if (id === 'auto') return 'Auto'
  return musicModel(id)?.label.replace(/\s+\d+(\.\d+)?$/, '') ?? id
}

/** A cover keeps the melody (YuE2) when asked, or when YuE2 is the chosen model; else the arrangement (ACE-Step). */
export function coverModeOf(input: MusicCreateInput): 'melody' | 'full' {
  return input.audio?.coverMode ?? (input.model === 'yue2' ? 'melody' : 'full')
}

/** What a request needs from the model that renders it. */
export function needsOf(input: MusicCreateInput): CapKey[] {
  const need = new Set<CapKey>()
  if (input.mode === 'sounds') {
    need.add('sounds')
    return [...need]
  }
  need.add('songs')
  const lyrics = !input.instrumental && (input.mode === 'simple' || !!input.lyrics?.trim())
  if (lyrics) need.add('lyrics').add('vocals')
  // + Voice (converted after the render, in main) and Inspo (style words) work with every song model.
  const use = input.audio?.use
  if (use === 'cover') need.add(coverModeOf(input) === 'melody' ? 'melodyCover' : 'audioToAudio')
  if (use === 'extend' || use === 'replace' || use === 'sample') need.add('repaint')
  if (use === 'remix' || use === 'add-vocal' || use === 'add-instrumental' || use === 'remaster' || use === 'mashup') need.add('audioToAudio')
  return [...need]
}

const CAP_WORDS: Record<CapKey, string> = {
  songs: 'make songs',
  sounds: 'make sounds',
  lyrics: 'sing lyrics',
  vocals: 'sing',
  reference: 'follow a voice or reference',
  audioToAudio: 'rework existing audio',
  melodyCover: 'do melody-true covers',
  repaint: 'extend or replace parts',
  bpm: 'set the tempo',
  key: 'set the key',
  timeSignature: 'set the time signature',
  language: 'pick the language',
  negative: 'exclude styles'
}

export const capWords = (k: CapKey): string => CAP_WORDS[k]

/** Options set on the form that only some models honour. */
function softNeeds(input: MusicCreateInput): CapKey[] {
  if (input.mode === 'sounds') return [input.sound?.bpm ? 'bpm' : null, input.sound?.key ? 'key' : null].filter(Boolean) as CapKey[]
  const out: CapKey[] = []
  if (input.bpm) out.push('bpm')
  if (input.key) out.push('key')
  if (input.timeSignature) out.push('timeSignature')
  if (input.language) out.push('language')
  if (input.excludeStyles?.trim()) out.push('negative')
  return out
}

/** The best model for a request among `pool` (preference order per kind of request). */
function preferred(input: MusicCreateInput, need: CapKey[]): Exclude<MusicModelId, 'auto'>[] {
  if (input.mode === 'sounds') return ['stable-audio', 'stable-audio-open']
  if (need.includes('melodyCover')) return ['yue2']
  if (need.includes('audioToAudio') || need.includes('repaint')) return ['ace-step']
  if (need.includes('vocals')) return input.maxMode ? ['minimax-music', 'yue2', 'ace-step', 'ace-step-1'] : ['minimax-music', 'ace-step', 'yue2', 'ace-step-1']
  return ['ace-step', 'minimax-music', 'yue2', 'ace-step-1', 'stable-audio', 'stable-audio-open']
}

export interface Resolved {
  model: MusicModelInfo
  /** The model runs (installed). */
  ready: boolean
  /** Auto chose it. */
  auto: boolean
  /** What the chosen model can't do for this request. */
  lacks: CapKey[]
}

/** The model that renders a request (Auto resolved against what's installed). */
export function resolveModel(input: MusicCreateInput, recipes: RecipeInfo[] = useGen.getState().recipes): Resolved {
  const need = needsOf(input)
  const fits = (m: MusicModelInfo): boolean => need.every((k) => m.caps[k])
  if (input.model !== 'auto') {
    const m = musicModel(input.model) ?? MUSIC_MODELS[0]
    return { model: m, ready: isInstalled(m, recipes), auto: false, lacks: need.filter((k) => !m.caps[k]) }
  }
  // Options the user set (tempo, key, excluded styles…) lean Auto toward a model that honours them.
  const soft = softNeeds(input)
  const pref = preferred(input, need)
  const order = pref
    .map((id) => musicModel(id)!)
    .filter((m) => m && fits(m))
    .sort((a, b) => soft.filter((k) => b.caps[k]).length - soft.filter((k) => a.caps[k]).length || pref.indexOf(a.id) - pref.indexOf(b.id))
  const ready = order.find((m) => isInstalled(m, recipes))
  const m = ready ?? order[0] ?? MUSIC_MODELS[0]
  return { model: m, ready: !!ready, auto: true, lacks: fits(m) ? [] : need.filter((k) => !m.caps[k]) }
}

/** Caps the Create form offers: the chosen model's, or (Auto) what any installed model can do. */
export function offeredCaps(model: MusicModelId, recipes: RecipeInfo[] = useGen.getState().recipes): Caps {
  if (model !== 'auto') return (musicModel(model) ?? MUSIC_MODELS[0]).caps
  const installed = MUSIC_MODELS.filter((m) => isInstalled(m, recipes))
  const pool = installed.length ? installed : MUSIC_MODELS
  const caps = { ...pool[0].caps }
  for (const m of pool.slice(1)) {
    for (const k of Object.keys(caps) as (keyof Caps)[]) {
      if (k === 'maxSeconds') caps.maxSeconds = Math.max(caps.maxSeconds, m.caps.maxSeconds)
      else caps[k] = caps[k] || m.caps[k]
    }
  }
  return caps
}

/** Is any model that can do `cap` installed? */
export function anyCan(cap: CapKey, recipes: RecipeInfo[] = useGen.getState().recipes): MusicModelInfo | undefined {
  return MUSIC_MODELS.find((m) => m.caps[cap] && isInstalled(m, recipes))
}

/** The first model with `cap` (installed or not) — the one to offer when nothing installed can. */
export function modelWith(cap: CapKey): MusicModelInfo | undefined {
  return MUSIC_MODELS.find((m) => m.caps[cap])
}

export function useMusicRecipes(): RecipeInfo[] {
  return useGen((s) => s.recipes)
}
