// A clip that follows a piece of audio (the Studio's Gen Space, `generate_video`): the part of a song or recording the
// clip covers becomes its own audio asset, anchored on MiniMax H3 from frame 0 (`voiceGuide`) — the clip is as long
// as that part and the characters' lips follow it (sung or spoken), or it just plays under the shot.
import type { Asset, GenRequest, ID, RecipeInfo } from '@shared/types'
import { LIP_SYNC_RECIPE, nativeLipSync } from '@shared/video-quality'
import { useGen } from '@/stores/gen'
import { invoke } from '@/lib/api'
import { db, loadCollection } from '@/stores/db'

/** H3 clips are 2–15 s. */
export const SPAN_MIN = 2
export const SPAN_MAX = 15

/** Sung = they sing along; spoken = they say the words; music = it plays under the shot, nobody's lips follow it. */
export type LipSyncMode = 'sung' | 'spoken' | 'music'

export interface AudioSpan {
  assetId: ID
  /** Seconds into the audio. */
  start: number
  end: number
}

const round = (s: number): number => Math.round(s * 10) / 10

/** The clip's length for a span (H3's 2–15 s, half-second steps). */
export function spanSeconds(span: Pick<AudioSpan, 'start' | 'end'>): number {
  return Math.min(SPAN_MAX, Math.max(SPAN_MIN, Math.round((span.end - span.start) * 2) / 2))
}

/** A first span for an audio file: from the top, as long as the clip may be (or the whole file when shorter). */
export function defaultSpan(asset: Asset | undefined, seconds = 8): AudioSpan | undefined {
  if (!asset) return undefined
  const d = asset.duration ?? seconds
  return { assetId: asset.id, start: 0, end: round(Math.min(d, Math.max(SPAN_MIN, Math.min(SPAN_MAX, seconds)))) }
}

/** Keep a span inside its file and H3's limits (moving the end, then the start). */
export function fitSpan(span: AudioSpan): AudioSpan {
  const d = db.get('assets', span.assetId)?.duration ?? span.end
  let start = Math.max(0, Math.min(span.start, Math.max(0, d - SPAN_MIN)))
  let end = Math.min(d, Math.max(span.end, start + SPAN_MIN))
  if (end - start > SPAN_MAX) end = start + SPAN_MAX
  if (end - start < SPAN_MIN) start = Math.max(0, end - SPAN_MIN)
  return { assetId: span.assetId, start: round(start), end: round(end) }
}

/**
 * The span as its own audio asset (the whole file when the span is all of it), tagged with where it's for. It stays
 * in the library with the clip it guided.
 */
export async function cropSpan(span: AudioSpan, opts: { name?: string; origin?: GenRequest['origin']; projectId?: ID } = {}): Promise<ID> {
  const a = db.get('assets', span.assetId)
  if (!a) throw new Error('That audio file is gone from the library')
  const s = fitSpan(span)
  const whole = s.start <= 0.05 && (!a.duration || s.end >= a.duration - 0.05)
  if (whole) return a.id
  const cut = await invoke('music:edit', { op: 'crop', assetId: a.id, start: s.start, end: s.end }, { name: opts.name ?? `${a.name.replace(/\.[a-z0-9]{2,5}$/i, '')} · ${clock(s.start)}–${clock(s.end)}` })
  await db.patch('assets', cut.id, { ...(opts.origin ? { origin: opts.origin } : {}), ...(opts.projectId ? { projectId: opts.projectId } : {}) })
  return cut.id
}

// ─── Lips on the vocals alone ────────────────────────────────────────────────
// A full song as the guide makes lips chew on the drums and the bass: singing clips follow the song's vocals stem
// (split once with the stem splitter, kept with the file — `params.stemOf` — and on its song when it has one), cut at
// the same span, and get the whole mix back as their sound after the render (`params.soundtrack`, main's
// `comfy/soundtrack.ts`).

const isVocals = (label: unknown): boolean => typeof label === 'string' && (/^vocals?$/i.test(label.trim()) || (/vocal|lead/i.test(label) && !/back|instrument|no.?vocal/i.test(label)))

/** The vocals stem already split from this audio file, if any. */
export function vocalsStemOf(assetId: ID): ID | undefined {
  const song = db.all('songs').find((s) => s.assetId === assetId && !s.trashedAt && s.stems?.length)
  const fromSong = song?.stems?.find((x) => isVocals(x.label))?.assetId
  if (fromSong && db.get('assets', fromSong)) return fromSong
  return db.all('assets').find((a) => a.kind === 'audio' && a.params?.stemOf === assetId && isVocals(a.params?.stem))?.id
}

export interface StemSplitter {
  ready: boolean
  /** What installing it costs ("about 300 MB"), when it isn't installed. */
  download?: string
}

/** Is the stem splitter installed (and what it costs to get). */
export async function stemSplitter(): Promise<StemSplitter> {
  const s = await invoke('music:toolsStatus').catch(() => undefined)
  if (!s) return { ready: false }
  if (s.stems === 'ready' && s.runtime === 'ready') return { ready: true }
  const mb = s.stemsBytes ? `about ${Math.round(s.stemsBytes / 1024 ** 2)} MB` : 'a one-time download'
  return { ready: false, download: s.runtime !== 'ready' ? `${mb} plus the voice engine runtime` : mb }
}

const splits = new Map<ID, Promise<ID>>()

/**
 * The vocals stem of an audio file, split first when it has none (vocals + instrumental; a song that owns the file
 * gets the stems too). `install`: allowed to install the stem splitter first — only when the user said so.
 */
export function vocalsOfFile(assetId: ID, opts: { install?: boolean } = {}): Promise<ID> {
  const have = vocalsStemOf(assetId)
  if (have) return Promise.resolve(have)
  const running = splits.get(assetId)
  if (running) return running
  const work = (async () => {
    const tool = await stemSplitter()
    if (!tool.ready && !opts.install) throw new Error(`Splitting out the vocals needs the stem splitter, which isn’t installed (${tool.download ?? 'a one-time download'}).`)
    await loadCollection('songs')
    const song = db.all('songs').find((s) => s.assetId === assetId && !s.trashedAt)
    const run = await invoke('music:stems', assetId, { split: 2, ...(song ? { songId: song.id } : {}) })
    for (let i = 0; i < 1800; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      const now = (await invoke('music:toolRuns').catch(() => [])).find((x) => x.id === run.id)
      const stem = now?.stems?.find((x) => isVocals(x.label))?.assetId
      if (now?.state === 'done') {
        if (!stem) throw new Error('The split made no vocals stem.')
        return stem
      }
      if (now?.state === 'error' || now?.state === 'canceled') throw new Error(`Splitting out the vocals ${now.state === 'canceled' ? 'was canceled' : `failed: ${now.error ?? 'unknown error'}`}`)
    }
    throw new Error('Splitting out the vocals took over an hour.')
  })()
  splits.set(assetId, work)
  work.catch(() => {}).finally(() => splits.delete(assetId))
  return work
}

export interface LipSyncAudio {
  /** Anchored from frame 0: the vocals for the span when they sing it, else the span as it is. */
  guide: ID
  /** The whole mix for the span, put back as the clip's sound (`params.soundtrack`) when the guide is the vocals. */
  soundtrack?: ID
  /** The guide is the vocals stem. */
  vocals: boolean
}

/**
 * The audio a clip follows for a span: sung + `vocals` (default) = the song's vocals cut at the span (split first),
 * with the whole mix as its soundtrack; otherwise the span itself.
 */
export async function lipSyncAudio(span: AudioSpan, mode: LipSyncMode, opts: { vocals?: boolean; install?: boolean; origin?: GenRequest['origin']; projectId?: ID } = {}): Promise<LipSyncAudio> {
  const s = fitSpan(span)
  const mix = await cropSpan(s, opts)
  if (mode !== 'sung' || opts.vocals === false) return { guide: mix, vocals: false }
  const stem = await vocalsOfFile(span.assetId, { install: opts.install })
  const name = db.get('assets', span.assetId)?.name.replace(/\.[a-z0-9]{2,5}$/i, '') ?? 'Song'
  const guide = await cropSpan({ assetId: stem, start: s.start, end: s.end }, { ...opts, name: `${name} (vocals) · ${clock(s.start)}–${clock(s.end)}` })
  return { guide, soundtrack: mix, vocals: true }
}

/** "1:05.5" */
export function clock(t: number): string {
  const m = Math.floor(t / 60)
  const s = t - m * 60
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`
}

/** Sentences joined into one prompt: each ends with its own full stop (none doubled). */
export function sentences(...parts: (string | undefined)[]): string {
  return parts
    .map((p) => (p ?? '').trim())
    .filter(Boolean)
    .map((p) => (/[.!?…"”')\]]$/.test(p) ? p : `${p}.`))
    .join(' ')
}

const list = (names: string[]): string => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

/** What the prompt says about the soundtrack, so the model animates singing / talking in time — or nobody mouthing it. */
export function lipSyncLine(mode: LipSyncMode, who: string[]): string {
  const names = who.filter(Boolean)
  const many = names.length > 1
  if (mode === 'music') return 'The soundtrack is the music under the shot; nobody sings or speaks along to it.'
  const subject = names.length ? list(names) : 'The person on screen'
  if (mode === 'sung') return `${subject} ${many ? 'sing' : 'sings'} the song in the soundtrack with feeling, lips, jaw and breath moving exactly with the sung words, in time with the music.`
  return `${subject} ${many ? 'speak' : 'speaks'} the words heard in the soundtrack, lips moving exactly with them.`
}

/** A guess at how a file is used: music (a song, a long track) is sung, a short recording is spoken. */
export function guessMode(asset: Asset | undefined): LipSyncMode {
  if (!asset) return 'sung'
  const songish = asset.origin?.type === 'music' || !!db.all('songs').some((s) => s.assetId === asset.id || s.originalAssetId === asset.id)
  if (songish) return 'sung'
  return (asset.duration ?? 0) > 30 ? 'sung' : 'spoken'
}

// ─── The lip-sync pass (any video model) ─────────────────────────────────────

/** The lip-sync pass (LatentSync), when it's installed where it runs. */
export function lipSyncPass(): RecipeInfo | undefined {
  return useGen.getState().recipes.find((r) => r.id === LIP_SYNC_RECIPE && r.available)
}

/** Does a clip from this model need the pass for its lips to follow a voice (it can't take one itself)? */
export function needsLipSyncPass(recipe: Pick<RecipeInfo, 'id' | 'params'> | undefined): boolean {
  return !!recipe && recipe.id !== LIP_SYNC_RECIPE && !nativeLipSync(recipe)
}

/**
 * `req` (and its own follow-ups), then the lip-sync pass over the clip it ends on: mouths synced to `voice` (the spoken
 * lines, or a song's vocals alone), playing `mix` when given (the whole song). If the pass fails, the clip stands.
 */
export function withLipSync(req: GenRequest, voice: ID, opts: { mix?: ID; label?: string } = {}): GenRequest {
  // The pass goes after the chain's last render (the clip), with what rides along on that clip.
  const pass = (clip: GenRequest): GenRequest => ({
    recipeId: LIP_SYNC_RECIPE,
    params: { audio: voice, ...(opts.mix ? { mix: opts.mix } : {}), ...pick(clip) },
    label: opts.label ?? clip.label,
    origin: clip.origin,
    characterIds: clip.characterIds,
    projectId: clip.projectId
  })
  const last = (r: GenRequest): GenRequest => (r.then ? { ...r, then: { ...r.then, request: last(r.then.request) } } : { ...r, then: { request: pass(r), into: 'video', fallback: true, free: true } })
  return last(req)
}

/** What rides along from the clip to its synced copy (the shot's lines, the story turn, the production run…). */
function pick(req: GenRequest): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(req.params)) if (/^(?:story|production|shot|chainedFrom|storyLines)/.test(k)) out[k] = v
  return out
}
