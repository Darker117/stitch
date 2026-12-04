// How long renders will take on this PC: from its own finished jobs (the median of the last ones of that model, per
// second of video for clips, per picture for stills), else the model's own estimate scaled by the quality preset — so a
// production, a long clip or a whole music video can say "about 2 h 10 min" before it starts and "≈ 40 min left" while
// it runs. Pure but for reading the job list.
import type { GenJob, RecipeInfo } from '@shared/types'
import { EDIT_OVERHEAD, editSeconds, editWork, VIDEO_EDIT_RECIPE, type ClipInfo } from '@shared/video-edit'
import { PRESET_COST, resolveQuality, type VideoQuality } from '@shared/video-quality'

/** How much work a job is: seconds of video for a clip, one for anything else. */
function unitsOf(recipe: Pick<RecipeInfo, 'kind'> | undefined, params: Record<string, unknown>): number {
  const d = typeof params.duration === 'number' ? params.duration : undefined
  return recipe?.kind === 'video' ? Math.max(1, d ?? 5) : 1
}

const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

/** Seconds per unit this PC took for a model's jobs (at that quality preset), from the last ones that finished. */
export function measuredRate(jobs: GenJob[], recipe: Pick<RecipeInfo, 'id' | 'kind'>, quality?: string): number | undefined {
  const rates = jobs
    .filter((j) => j.recipeId === recipe.id && j.status === 'done' && j.startedAt && j.finishedAt && j.finishedAt > j.startedAt && (quality === undefined || String(j.params.videoQuality ?? 'custom') === quality))
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, 12)
    .map((j) => (j.finishedAt! - j.startedAt!) / 1000 / unitsOf(recipe, j.params))
  return median(rates)
}

/**
 * Seconds one job will take: measured on this PC when it has run that model (at that quality), else the model's own
 * estimate (`RecipeInfo.estSeconds`, for a 5 s clip at Draft or one picture) scaled by the preset.
 */
export function jobSeconds(recipe: RecipeInfo | undefined, params: Record<string, unknown>, jobs: GenJob[], vramGb?: number, shared = false): number {
  if (!recipe) return 0
  if (recipe.id === VIDEO_EDIT_RECIPE) return editJobSeconds(params, jobs)
  const units = unitsOf(recipe, params)
  const q = typeof params.videoQuality === 'string' ? params.videoQuality : undefined
  const rate = measuredRate(jobs, recipe, q) ?? (q ? measuredRate(jobs, recipe) : undefined)
  if (rate) return rate * units
  // A model without its own estimate: a minute a picture, three a clip second (slow is the safer guess).
  const est = recipe.estSeconds ?? (recipe.kind === 'video' ? 900 : 60)
  const base = recipe.kind === 'video' ? est / 5 : est
  const preset = resolveQuality(q as VideoQuality | undefined, vramGb, shared)
  return base * units * (recipe.kind === 'video' && preset ? PRESET_COST[preset] : 1)
}

/**
 * A video edit (Ditto): its time follows how much it renders — the clip's length, frame rate and size, the speed, the
 * windows (`@shared/video-edit editWork`). This PC's own finished edits (those that kept their clip's facts) set the pace;
 * before there are any, an RTX 4080's.
 */
function editJobSeconds(params: Record<string, unknown>, jobs: GenJob[]): number {
  const info = params.sourceVideoInfo as ClipInfo | undefined
  const rates = jobs
    .filter((j) => j.recipeId === VIDEO_EDIT_RECIPE && j.status === 'done' && j.startedAt && j.finishedAt && j.params.sourceVideoInfo)
    .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    .slice(0, 8)
    .map((j) => Math.max(0.1, ((j.finishedAt! - j.startedAt!) / 1000 - EDIT_OVERHEAD) / Math.max(1, editWork(j.params.sourceVideoInfo as ClipInfo, j.params))))
  const rate = median(rates)
  return rate ? EDIT_OVERHEAD + rate * editWork(info, params) : editSeconds(info, params)
}

/** Work spread over the GPUs that take it (`lanes`), each job whole: about how long until all of it is done. */
export function spread(seconds: number[], lanes: number): number {
  const n = Math.max(1, Math.floor(lanes))
  const busy = new Array<number>(n).fill(0)
  for (const s of [...seconds].sort((a, b) => b - a)) {
    const i = busy.indexOf(Math.min(...busy))
    busy[i] += s
  }
  return Math.max(0, ...busy)
}

/** "about 2 h 10 min", "about 12 min", "under a minute". */
export function etaWords(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'no time'
  if (seconds < 60) return 'under a minute'
  const m = Math.round(seconds / 60)
  if (m < 60) return `about ${m} min`
  let h = Math.floor(m / 60)
  let r = Math.round((m - h * 60) / 5) * 5
  if (r === 60) {
    h++
    r = 0
  }
  return `about ${h} h${r ? ` ${r} min` : ''}`
}

/** When it should be done, from now: "around 21:40" (tomorrow's say so). */
export function finishWords(seconds: number, now = Date.now()): string {
  const at = new Date(now + seconds * 1000)
  const day = (d: Date): number => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000)
  const days = day(at) - day(new Date(now))
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return days <= 0 ? `around ${time}` : days === 1 ? `around ${time} tomorrow` : `in about ${days} days`
}
