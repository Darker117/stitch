// Productions in the renderer: create, find and change them, and keep every shot worked out — after each change the
// shot list is re-timed (lines, camera move, pace, the song's beat, the model's limits), each shot gets its video model
// and path, and the continuity checks run (`cinema.ts`). Tools, the Board and the landing all go through here.
import { nanoid } from 'nanoid'
import type { DialogueLine, Production, ProductionKind, RefSheet, Scene, Shot } from '@shared/production'
import { PRODUCTION_KINDS } from '@shared/production'
import type { Chat, ID, ImageChoice } from '@shared/types'
import type { Song } from '@shared/music'
import { characterRefs, hasRefModel, pickEditRecipe, pickTextImageRecipe } from '@/lib/characters'
import { hasVoice } from '@/lib/voice-refs'
import { lipSyncPass } from '@/lib/lip-sync'
import { LIP_SYNC_RECIPE } from '@shared/video-quality'
import { imageChoice } from '@/lib/image-settings'
import { db, loadCollection } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { beatOf, checkShots, layout, limitsOf, pickModel, timeShot, videoCaps } from './cinema'

export async function loadProductions(): Promise<void> {
  await Promise.all((['productions', 'characters', 'assets', 'songs', 'timelines', 'chats'] as const).map((n) => loadCollection(n).catch(() => {})))
}

export function getProduction(id: ID | undefined): Production | undefined {
  return id ? db.get('productions', id) : undefined
}

/** The production a chat works on, else by id / title, else the newest. */
export function findProduction(ref?: string, chatId?: ID): Production | undefined {
  const r = (ref ?? '').trim()
  const all = db.all('productions').sort((a, b) => b.updatedAt - a.updatedAt)
  if (r) {
    const n = r.toLowerCase()
    return db.get('productions', r) ?? all.find((p) => p.title.toLowerCase() === n) ?? all.find((p) => p.title.toLowerCase().includes(n))
  }
  const chat = chatId ? db.get('chats', chatId) : undefined
  return getProduction(chat?.productionId) ?? all.find((p) => p.chatId && p.chatId === chatId)
}

export interface NewProduction {
  title: string
  kind: ProductionKind
  logline?: string
  look?: string
  aspect?: string
  target?: number
  songId?: ID
  bpm?: number
  lipSync?: boolean
  notes?: string
}

export async function createProduction(input: NewProduction, chatId?: ID): Promise<Production> {
  const now = Date.now()
  const kind = PRODUCTION_KINDS[input.kind] ? input.kind : 'movie'
  const song = input.songId ? db.get('songs', input.songId) : undefined
  const p: Production = {
    id: nanoid(10),
    title: input.title.trim() || 'Untitled production',
    kind,
    logline: input.logline?.trim() ?? '',
    look: input.look?.trim() ?? '',
    aspect: input.aspect || PRODUCTION_KINDS[kind].aspect,
    target: input.target ?? (song?.duration ? Math.round(song.duration) : kind === 'advert' ? 30 : kind === 'music-video' ? 180 : 60),
    songId: song?.id,
    bpm: input.bpm,
    lipSync: input.lipSync ?? kind !== 'advert',
    notes: input.notes,
    chatId,
    refs: [],
    scenes: [],
    shots: [],
    createdAt: now,
    updatedAt: now
  }
  await db.put('productions', p)
  if (chatId && db.get('chats', chatId)) await db.patch('chats', chatId, { productionId: p.id } as Partial<Chat>)
  return p
}

/** Change a production and work the shot list out again. */
export async function updateProduction(id: ID, fn: (p: Production) => Production): Promise<Production> {
  await db.update('productions', id, (cur) => ({ ...replan(fn(cur)), updatedAt: Date.now() }))
  const p = db.get('productions', id)
  if (!p) throw new Error('That production was deleted')
  return p
}

export const songOf = (p: Production): Song | undefined => (p.songId ? db.get('songs', p.songId) : undefined)

/** Seconds per beat the cut follows (music videos, or any production with a song / tempo). */
/**
 * The image model a production paints its keyframes and reference sheets with: its own pick, else Settings → Images →
 * Director, else none (Automatic: the image editor from the references, the best installed model for sheets).
 */
export function imageOf(p: Production): ImageChoice | undefined {
  if (p.image?.recipeId) return p.image
  const choice = imageChoice('director')
  return choice.recipeId ? choice : undefined
}

export function beatFor(p: Production): number | undefined {
  const song = songOf(p)
  return p.kind === 'music-video' || song ? beatOf(song?.bpm ?? p.bpm) : undefined
}

export const sceneOf = (p: Production, id: ID | undefined): Scene | undefined => p.scenes.find((s) => s.id === id)

/** Clips run first frame → last frame (on unless the production turned it off). */
export const firstLastOn = (p: Pick<Production, 'qa'>): boolean => p.qa?.firstLast !== false
export const refOf = (p: Production, id: ID | undefined): RefSheet | undefined => p.refs.find((r) => r.id === id)

/** "#3" — a shot's number in the cut. */
export const shotNo = (p: Production, id: ID): number => p.shots.findIndex((s) => s.id === id) + 1

/** The location sheet of a scene's place, when it has views. */
export function placeSheet(p: Production, scene: Scene | undefined): RefSheet | undefined {
  const r = refOf(p, scene?.locationId)
  return r && Object.values(r.views).some((id) => id && db.get('assets', id)) ? r : undefined
}

/**
 * Work the shot list out: per shot the video model and path (`pickModel`), its length (`timeShot`, within that
 * model's limits; on the song's beat), when each line falls, music videos' span of the song, and the checks
 * (`checkShots`). Durations set by hand stay.
 */
export function replan(p: Production): Production {
  const recipes = useGen.getState().recipes
  // Every video model can take a lip-synced shot once the lip-sync pass is installed (it syncs their clips afterwards).
  const pass = !!lipSyncPass()
  const models = recipes.filter((r) => r.kind === 'video' && r.id !== LIP_SYNC_RECIPE).map((r) => videoCaps(r, pass))
  const beat = beatFor(p)
  const canPaint = !!(pickEditRecipe(recipes) || pickTextImageRecipe(recipes))
  const refModelReady = hasRefModel()
  const shots: Shot[] = []
  let prevPlanned = false
  for (const raw of p.shots) {
    // The user's own footage is cut in as it is: its own length (unless one was set), nothing to render.
    if (raw.footage && raw.clipAssetId) {
      const a = db.get('assets', raw.clipAssetId)
      const duration = raw.fixedDuration && raw.duration > 0 ? raw.duration : Math.round((a?.duration ?? raw.duration ?? 3) * 100) / 100
      shots.push({ ...raw, model: undefined, lipSync: false, duration, timing: 'your footage', notes: undefined, status: 'done', jobs: undefined })
      prevPlanned = true
      continue
    }
    const scene = sceneOf(p, raw.sceneId)
    const refs =
      raw.people.some((x) => {
        const c = x.characterId ? db.get('characters', x.characterId) : undefined
        return !!c && characterRefs(c, 1).length > 0
      }) || !!raw.imageRefs?.length
    const place = !!placeSheet(p, scene) || !!refOf(p, scene?.locationId)
    const lipSync = raw.lipSync ?? (!!p.lipSync && (raw.lines ?? []).some((l) => !l.thought))
    const shot: Shot = { ...raw, lipSync }
    const model = pickModel(shot, { models, prefer: p.videoRecipeId, refs, place, prevClip: prevPlanned, refModelReady, canPaint, refVideo: !!(raw.refVideo && db.get('assets', raw.refVideo)), firstLast: firstLastOn(p) })
    const recipe = recipes.find((r) => r.id === model?.recipeId)
    const timing = timeShot(shot, { kind: p.kind, beat, limits: recipe ? limitsOf(recipe) : undefined, modelName: recipe?.name })
    const lines: DialogueLine[] | undefined = shot.lines?.map((l, i) => ({ ...l, at: timing.lineAt[i] ?? l.at }))
    shots.push({ ...shot, model, duration: timing.duration, timing: timing.why, lines, notes: timing.notes })
    prevPlanned = true
  }
  const { starts } = layout(shots)
  // On the frame grid the landing puts each clip on (24 fps, H3's rate), so a shot's span of the song — and the
  // vocals its lips follow — start exactly where its clip does.
  if (p.kind === 'music-video' && p.songId) shots.forEach((s, i) => (s.songFrom = Math.round(starts[i] * 24) / 24))
  const next: Production = { ...p, shots }
  const checks = checkShots(next, {
    voiced: (name, characterId) => {
      const c = characterId ? db.get('characters', characterId) : db.all('characters').find((x) => x.name.toLowerCase() === name.toLowerCase())
      return !!c && hasVoice(c.voice)
    },
    vocals: !!songOf(p)?.stems?.some((s) => /vocal/i.test(s.label))
  })
  for (const s of next.shots) {
    const extra = checks.shots[s.id] ?? []
    if (extra.length) s.notes = [...(s.notes ?? []), ...extra]
    if (!s.notes?.length) delete s.notes
  }
  return { ...next, checks: checks.overall.length ? checks.overall : undefined }
}

/** Timeline size for an aspect ratio. */
export function frameOf(aspect: string): { width: number; height: number } {
  const [a, b] = aspect.split(':').map(Number)
  if (!a || !b) return { width: 1920, height: 1080 }
  if (a >= b) return { width: Math.round((1080 * a) / b / 2) * 2, height: 1080 }
  return { width: 1080, height: Math.round((1080 * b) / a / 2) * 2 }
}
