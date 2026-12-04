// How long a production takes to render on this PC: every sheet still to paint, every keyframe and clip still to make
// (at the production's quality, lip-sync passes included), spread over the ComfyUIs that render — measured from this
// PC's own finished jobs where it has them (`lib/render-eta.ts`). The Board shows it before shooting and while it
// runs; finish_production says it before it starts (anything over a minute takes a while on most hardware).
import type { Production } from '@shared/production'
import type { RecipeInfo } from '@shared/types'
import { LIP_SYNC_RECIPE } from '@shared/video-quality'
import { pickEditRecipe } from '@/lib/characters'
import { needsLipSyncPass } from '@/lib/lip-sync'
import { jobSeconds, spread } from '@/lib/render-eta'
import { useGen } from '@/stores/gen'
import { songOf } from './production'
import { refPainted } from './refs'
import { renderSeconds } from './shoot'

export interface ProductionEta {
  /** Seconds until everything left is rendered. */
  seconds: number
  /** Still to make. */
  clips: number
  keyframes: number
  sheets: number
  /** ComfyUIs the work is spread over. */
  lanes: number
  /** Seconds of finished film it adds up to. */
  runtime: number
  /** Built from this PC's own render times (else the models' estimates). */
  measured: boolean
}

/** Pictures a reference sheet still needs: a character's portrait and panels, a place's or a thing's views. */
const SHEET_PICTURES = { character: 8, location: 6, prop: 4, style: 2 } as const

export function productionEta(p: Production, opts: { vramGb?: number; shared?: boolean } = {}): ProductionEta {
  const gen = useGen.getState()
  const jobs = Object.values(gen.jobs)
  const recipes = gen.recipes
  const byId = (id?: string): RecipeInfo | undefined => (id ? recipes.find((r) => r.id === id) : undefined)
  const edit = pickEditRecipe(recipes, { multiRef: true })
  const quality = p.quality ?? 'auto'
  const work: number[] = []
  let measured = false
  const add = (recipe: RecipeInfo | undefined, params: Record<string, unknown>): void => {
    if (!recipe) return
    const s = jobSeconds(recipe, params, jobs, opts.vramGb, opts.shared)
    if (jobs.some((j) => j.recipeId === recipe.id && j.status === 'done' && j.finishedAt)) measured = true
    // A job already running: only what's left of it.
    work.push(s)
  }
  let sheets = 0
  for (const r of p.refs) {
    if (refPainted(r)) continue
    sheets++
    for (let i = 0; i < SHEET_PICTURES[r.kind]; i++) add(edit, {})
  }
  let clips = 0
  let keyframes = 0
  let runtime = 0
  for (const shot of p.shots) {
    runtime += shot.duration
    if (shot.footage) continue
    const video = byId(shot.model?.recipeId)
    if (!shot.keyframeAssetId && shot.model?.path !== 'continue' && shot.model?.path !== 'text') {
      keyframes++
      add(edit, {})
    }
    if (shot.clipAssetId || !video) continue
    clips++
    const seconds = renderSeconds(shot, video)
    add(video, { duration: seconds, videoQuality: quality })
    if (shot.lipSync && needsLipSyncPass(video)) add(byId(LIP_SYNC_RECIPE), { duration: seconds })
  }
  // A music video not cut yet: about a shot every four seconds of the song, each a keyframe and a clip.
  if (!p.shots.length) {
    const song = songOf(p)
    const length = song?.duration ?? p.target
    const video = byId(p.videoRecipeId) ?? recipes.find((r) => r.id === 'h3-reference' && r.available) ?? recipes.find((r) => r.id === 'h3-ref2va' && r.available) ?? recipes.find((r) => r.id === 'h3-fast' && r.available)
    if (length > 0 && video) {
      const n = Math.max(1, Math.round(length / 4))
      runtime = length
      for (let i = 0; i < n; i++) {
        keyframes++
        add(edit, {})
        clips++
        add(video, { duration: length / n, videoQuality: quality })
        if (p.lipSync !== false && needsLipSyncPass(video) && i % 2 === 0) add(byId(LIP_SYNC_RECIPE), { duration: length / n })
      }
    }
  }
  // Renders in progress have a head start.
  const now = Date.now()
  const running = jobs.filter((j) => j.origin?.type === 'production' && j.origin.id === p.id && j.status === 'running' && j.startedAt)
  const head = running.reduce((n, j) => n + (now - j.startedAt!) / 1000, 0)
  const lanes = Math.max(1, gen.comfy.filter((c) => c.online).length)
  return { seconds: Math.max(0, spread(work, lanes) - head / lanes), clips, keyframes, sheets, lanes, runtime, measured }
}
