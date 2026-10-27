// LoRAs a production should use: for the video model its shots run on and the image model that paints its keyframes,
// what the production needs — its look and kind (anime, a cinematic film, a music video's performance and dance), the
// camera moves its shots make (orbit, dolly, crane, handheld), lip sync — searched on Civitai among LoRAs made for
// exactly those models (`baseModelMatch`). Each pick says what it's for and why, its trigger words, size, whether it's
// installed, and how to use it; the Board lists them with Download and Use, and the `recommend_loras` tool hands them
// to the agent. Nothing downloads without the user's click (or their yes to the agent).
import type { Production } from '@shared/production'
import { isAdultModel, safeTriggers } from '@shared/civitai'
import type { CivitaiModel, CivitaiQuery, LocalModel, LoraRef, RecipeInfo } from '@shared/types'
import { LIP_SYNC_RECIPE } from '@shared/video-quality'
import { invoke } from '@/lib/api'
import { pickEditRecipe } from '@/lib/characters'
import { useGen } from '@/stores/gen'

export type LoraPurpose = 'style' | 'motion' | 'camera' | 'lip sync' | 'detail'

export interface LoraPick {
  modelId: number
  versionId: number
  fileId?: number
  name: string
  by?: string
  base: string
  /** The recipe it's for (the shots' video model, or the keyframes' image model). */
  recipeId: string
  recipeName: string
  target: 'video' | 'image'
  purpose: LoraPurpose
  /** Why it was picked ("the production is anime", "4 shots orbit"). */
  why: string
  trigger: string[]
  sizeMb?: number
  downloads?: number
  /** Installed: the file's name, to use it. */
  installed?: string
  url: string
}

export interface LoraRecommendations {
  picks: LoraPick[]
  /** What couldn't be searched (no LoRAs on Civitai for that model yet…). */
  notes: string[]
}

interface Want {
  purpose: LoraPurpose
  query?: string
  tag?: string
  why: string
}

const KIND_WANTS: Record<Production['kind'], Want[]> = {
  anime: [{ purpose: 'style', tag: 'anime', why: 'the production is anime' }],
  'music-video': [
    { purpose: 'motion', query: 'dance', why: 'a music video: performance and dance moves' },
    { purpose: 'style', tag: 'cinematic', why: 'a music video’s polished, cinematic look' }
  ],
  movie: [{ purpose: 'style', tag: 'cinematic', why: 'a film: a cinematic look' }],
  episode: [{ purpose: 'style', tag: 'cinematic', why: 'an episode: a consistent, cinematic look' }],
  advert: [{ purpose: 'style', query: 'commercial product', why: 'an advert: clean product shots' }]
}

const MOVE_WANTS: { re: RegExp; want: Want }[] = [
  { re: /orbit|arc|circle/i, want: { purpose: 'camera', query: 'orbit camera', why: 'shots orbit their subject' } },
  { re: /dolly|push|pull|track/i, want: { purpose: 'camera', query: 'dolly camera', why: 'shots dolly in and out' } },
  { re: /crane|jib|drone|aerial/i, want: { purpose: 'camera', query: 'drone shot', why: 'shots crane or fly over' } },
  { re: /handheld|shake/i, want: { purpose: 'camera', query: 'handheld camera', why: 'shots are handheld' } }
]

/** The look's own words worth searching ("80s cel anime, film grain" → "cel anime", "film grain"). */
function lookWants(look: string | undefined): Want[] {
  if (!look?.trim()) return []
  return look
    .split(/[,;.]|\band\b/)
    .map((x) => x.trim())
    .filter((x) => x.split(/\s+/).length <= 4 && x.length > 3)
    .slice(0, 2)
    .map((x) => ({ purpose: 'style' as const, query: x, why: `the look is “${x}”` }))
}

/** Does Civitai's base model belong to this recipe (its `baseModelMatch`)? */
function fits(base: string | undefined, r: RecipeInfo): boolean {
  if (!base || !r.baseModelMatch) return false
  try {
    return new RegExp(r.baseModelMatch, 'i').test(base)
  } catch {
    return false
  }
}

/** The video model the production's shots run on (most of them), else its preferred one. */
function videoModelOf(p: Production, recipes: RecipeInfo[]): RecipeInfo | undefined {
  const count = new Map<string, number>()
  for (const s of p.shots) if (s.model?.recipeId) count.set(s.model.recipeId, (count.get(s.model.recipeId) ?? 0) + 1)
  const top = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? p.videoRecipeId
  return recipes.find((r) => r.id === top && r.kind === 'video' && r.id !== LIP_SYNC_RECIPE) ?? recipes.find((r) => (r.id === 'h3-reference' || r.id === 'h3-ref2va' || r.id === 'h3-fast') && r.available)
}

/** The image model its keyframes paint with: the production's own, else the image editor. */
function imageModelOf(p: Production, recipes: RecipeInfo[]): RecipeInfo | undefined {
  return (p.image?.recipeId ? recipes.find((r) => r.id === p.image!.recipeId) : undefined) ?? pickEditRecipe(recipes, { multiRef: true })
}

const LORA_TYPES = ['LORA', 'LoCon', 'DoRA']

/** What a production needs, searched on Civitai for its video and keyframe models. */
export async function recommendLoras(p: Production, opts: { limit?: number; adult?: boolean } = {}): Promise<LoraRecommendations> {
  const recipes = useGen.getState().recipes
  const targets: { recipe: RecipeInfo; target: 'video' | 'image' }[] = []
  const video = videoModelOf(p, recipes)
  if (video) targets.push({ recipe: video, target: 'video' })
  const image = imageModelOf(p, recipes)
  if (image) targets.push({ recipe: image, target: 'image' })
  const notes: string[] = []
  const bases = await invoke('civitai:baseModels').catch(() => [] as string[])
  const local = await invoke('models:local', false).catch(() => [] as LocalModel[])
  const wants: Want[] = [...lookWants(p.look), ...KIND_WANTS[p.kind]]
  const moves = p.shots.map((s) => s.camera.move).join(' ')
  for (const m of MOVE_WANTS) if (m.re.test(moves)) wants.push({ ...m.want, why: `${p.shots.filter((s) => m.re.test(s.camera.move)).length} ${m.want.why}` })
  if (p.shots.some((s) => s.lipSync) || p.lipSync) wants.push({ purpose: 'lip sync', query: 'lip sync talking', why: 'shots are lip-synced' })
  const picks: LoraPick[] = []
  const seen = new Set<number>()
  for (const { recipe, target } of targets) {
    const mine = bases.filter((b) => fits(b, recipe))
    if (!mine.length) {
      notes.push(`Civitai has no base model for ${recipe.name} yet — no LoRAs to suggest for it.`)
      continue
    }
    // The keyframes don't move: camera and lip-sync LoRAs are for the video model only.
    const asked = wants.filter((w) => target === 'video' || w.purpose === 'style' || w.purpose === 'detail')
    for (const w of asked) {
      const q: CivitaiQuery = { query: w.query, ...(w.tag ? { tag: w.tag } : {}), types: LORA_TYPES, baseModels: mine, sort: 'Most Downloaded', period: 'AllTime', nsfw: !!opts.adult, limit: 12 }
      let items: CivitaiModel[] = []
      try {
        items = (await invoke('civitai:search', q)).items
      } catch (err) {
        notes.push(`Couldn’t search Civitai for ${w.query ?? w.tag}: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      let n = 0
      for (const m of items) {
        if (n >= 2 || seen.has(m.id) || (!opts.adult && isAdultModel(m))) continue
        const v = m.versions.find((x) => fits(x.baseModel, recipe) && (x.availability ?? 'Public') === 'Public')
        if (!v) continue
        const file = v.files.find((f) => f.primary) ?? v.files.find((f) => f.type === 'Model') ?? v.files[0]
        const have = local.find((l) => l.folder === 'loras' && (l.meta?.versionId === v.id || l.meta?.modelId === m.id))
        seen.add(m.id)
        n++
        picks.push({
          modelId: m.id,
          versionId: v.id,
          fileId: file?.id,
          name: m.name,
          by: m.creator,
          base: v.baseModel,
          recipeId: recipe.id,
          recipeName: recipe.name,
          target,
          purpose: w.purpose,
          why: w.why,
          trigger: safeTriggers(v.trainedWords ?? []).slice(0, 4),
          sizeMb: file ? Math.round(file.sizeKB / 1024) : undefined,
          downloads: m.stats?.downloadCount,
          installed: have?.name,
          url: `https://civitai.com/models/${m.id}?modelVersionId=${v.id}`
        })
      }
    }
  }
  return { picks: picks.slice(0, opts.limit ?? 16), notes }
}

/** A pick put to use: its LoRA on the production's clips (video) or keyframes (image), with its trigger words in the look. */
export function applyLora(p: Production, pick: LoraPick, strength = 0.8): Production {
  if (!pick.installed) return p
  const ref: LoraRef = { name: pick.installed, strength }
  if (pick.target === 'video') {
    const list = (p.videoLoras ?? []).filter((l) => l.name !== ref.name)
    const words = pick.trigger.filter((t) => !(p.videoTrigger ?? '').toLowerCase().includes(t.toLowerCase()))
    return { ...p, videoLoras: [...list, ref], ...(words.length ? { videoTrigger: [p.videoTrigger, ...words].filter(Boolean).join(', ') } : {}) }
  }
  const params = { ...(p.image?.params ?? {}) }
  const loras = (Array.isArray(params.loras) ? (params.loras as LoraRef[]) : []).filter((l) => l.name !== ref.name)
  params.loras = [...loras, ref]
  const trigger = pick.trigger.length && !(p.look ?? '').toLowerCase().includes(pick.trigger[0].toLowerCase()) ? pick.trigger.join(', ') : ''
  return { ...p, image: { ...(p.image ?? {}), recipeId: p.image?.recipeId ?? pick.recipeId, params }, ...(trigger ? { look: [p.look, trigger].filter(Boolean).join(', ') } : {}) }
}
