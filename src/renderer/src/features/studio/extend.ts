// Studio → Extend: continue a clip with MiniMax H3 from its last frame (or an earlier one), with
// optional characters (sheet pictures + voices), extra pictures, voice lines anchored from the first
// frame, music (mixed into that guide or referenced) and the clip itself as <Video 1>. The job carries
// `origin: { type: 'timeline', id, sub: <pending id> }` and a `TimelinePending` entry on the timeline
// draws its placeholder; when it finishes it lands right after the clip (later clips ripple along) with
// its first frame trimmed, since that frame repeats the one it started from.
import { nanoid } from 'nanoid'
import type { Asset, Character, GenJob, GenRequest, ID, LoraRef, RecipeInfo, Timeline, TimelinePending } from '@shared/types'
import { H3_OMNI_FILE, H3_REF2VA_FILE, H3_REF2VA_RECIPE } from '@shared/video-quality'
import { fileUrl, invoke } from '@/lib/api'
import { characterRefs, characterRefsFor, hasRefModel, refRecipeId } from '@/lib/characters'
import { startFlow, type FlowRun } from '@/lib/flows'
import { voiceReferences } from '@/lib/voice-refs'
import { encodeWav } from '@/components/audio'
import { db } from '@/stores/db'
import { retryJob, useGen } from '@/stores/gen'
import { deviceKey } from '@/lib/platform'
import { ensureTrack } from './actions'
import { editor, type ExtendTarget } from './store'
import { clipDur, clipEnd, clipForAsset, rippleInsert, trackAccepts } from './model'

/** H3 renders at 24 fps; its first frame repeats the frame it started from. */
export const H3_FPS = 24
/** Just under a frame: ffmpeg's accurate seek (export) then drops frame 0 and keeps frame 1 despite rounding. */
export const TRIM_HEAD = 1 / H3_FPS - 0.0005
export const MIN_SECONDS = 2
export const MAX_SECONDS = 15
const EPS = 1e-4

export type ExtendPath = 'fast' | 'reference'
export type ExtendEngine = 'auto' | ExtendPath

/** A spoken line: typed (spoken in the character's voice when queued) or a recorded voice line. */
export interface ExtendLine {
  id: string
  characterId?: ID
  text: string
  /** A recorded line (audio asset) instead of speaking `text`. */
  assetId?: ID
}

export interface ExtendSettings {
  /** What happens next, in H3's director format (no reference bindings; they're added for the path taken). */
  prompt: string
  duration: number
  aspect: string
  quality: string
  characterIds: ID[]
  images: ID[]
  /** Extra <Audio> references (reference path). */
  audios: ID[]
  lines: ExtendLine[]
  music?: ID
  /** 'guide' = mixed into the soundtrack from the first frame; 'reference' = an <Audio> reference. */
  musicMode: 'guide' | 'reference'
  /** Reference the clip itself as <Video 1> (reference path, 2–15 s clips). */
  refClip: boolean
  engine: ExtendEngine
  model?: string
  loras: LoraRef[]
  /** Every other setting of the clip's model (steps, sampler, shift, seed…) — the dialog's settings. */
  settings?: Record<string, unknown>
}

/** Rides along in the job params (and so the new clip's asset) so "Extend again" starts from the same setup. */
export interface ExtendMeta {
  v: 1
  from: ID
  body: string
  path: ExtendPath
  engine: ExtendEngine
  duration: number
  quality: string
  aspect: string
  characterIds: ID[]
  images: ID[]
  audios: ID[]
  music?: ID
  musicMode: 'guide' | 'reference'
  refClip: boolean
  model?: string
  loras: LoraRef[]
  settings?: Record<string, unknown>
  lines?: { speaker: string; text: string }[]
}

export const clampSeconds = (s: number): number => Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(s * 2) / 2))

export function hasVoice(c: Character | undefined): boolean {
  const v = c?.voice
  return !!v && !!(v.voiceId || v.sampleAssetId || v.design)
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

/** Split text into sentences without breaking inside quotes. */
function sentences(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    cur += ch
    const closes = (ch === '"' && quoted) || ch === '”'
    if (ch === '"') quoted = !quoted
    else if (ch === '“') quoted = true
    else if (ch === '”') quoted = false
    // A sentence ends at . ! ? followed by a space — also right after a closing quote ("Hurry!" She…).
    const endsHere = closes ? /[.!?]/.test(text[i - 1] ?? '') : !quoted && /[.!?]/.test(ch)
    if (endsHere && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
      out.push(cur.trim())
      cur = ''
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

const BINDING = [
  /^(<Picture \d+>)((,| and|,? and) <Picture \d+>)* (is|are|shows?) /i,
  /\bspeaks? with the voice of <Audio \d+>/i,
  /^<Video \d+> is the previous shot/i,
  /^<Audio \d+> is (the|a) /i
]
const SPOKEN = /["“][^"”]+["”]/
const SPEECH_VERB = /\b(says?|said|asks?|whispers?|shouts?|yells?|replies|reply|thinks?|murmurs?|mutters?|calls? out|screams?|cries|answers?|adds?|continues?|sings?|exclaims?|voice-over)\b/i

/**
 * The clip's own prompt, ready to continue: the reference bindings of the run that made it and its
 * spoken lines are left out (the new clip would say them again). Extensions keep their exact body.
 */
export function continuationPrompt(asset: Asset | undefined): { prompt: string; droppedLines: boolean } {
  const meta = asset?.params?.extend as ExtendMeta | undefined
  if (meta?.body) return { prompt: meta.body, droppedLines: !!meta.lines?.length }
  const raw = asset?.prompt?.trim() ?? ''
  if (!raw) return { prompt: 'One single continuous take — the shot continues seamlessly from the first frame, no cuts. Ambient sound: natural room tone.', droppedLines: false }
  let dropped = false
  const kept = sentences(raw).filter((s) => {
    if (BINDING.some((re) => re.test(s))) return false
    if (SPOKEN.test(s) && SPEECH_VERB.test(s)) {
      dropped = true
      return false
    }
    return true
  })
  return { prompt: kept.join(' ').trim(), droppedLines: dropped }
}

/** Put the spoken lines into the prompt, word for word, before the sound line. */
export function withLines(body: string, lines: { speaker: string; text: string }[]): string {
  const said = lines
    .filter((l) => l.text.trim())
    .map((l) => `${l.speaker} says: "${l.text.trim().replace(/["“”]/g, "'")}"`)
    .join(' ')
  if (!said) return body.trim()
  const i = body.search(/\bAmbient sound:/i)
  return i >= 0 ? `${body.slice(0, i).trimEnd()} ${said} ${body.slice(i)}` : `${body.trim()} ${said}`
}

// ─── Defaults ────────────────────────────────────────────────────────────────

const h3Recipe = (recipes: RecipeInfo[], id = 'h3-fast'): RecipeInfo | undefined => recipes.find((r) => r.id === id)

export function optionsOf(recipes: RecipeInfo[], key: 'aspect' | 'quality'): { value: string; label: string }[] {
  return (h3Recipe(recipes)?.params.find((p) => p.key === key) ?? h3Recipe(recipes, 'h3-reference')?.params.find((p) => p.key === key))?.options ?? []
}

/** The listed aspect closest to a clip's frame. */
export function nearestAspect(w: number | undefined, h: number | undefined, options: string[], fallback = '16:9'): string {
  if (!w || !h) return fallback
  let best = fallback
  let bestD = Infinity
  for (const o of options) {
    const [a, b] = o.split(':').map(Number)
    if (!a || !b) continue
    const d = Math.abs(Math.log(a / b / (w / h)))
    if (d < bestD) {
      bestD = d
      best = o
    }
  }
  return best
}

/** The clip's own quality when H3 made it, else the listed quality closest to its pixel count. */
export function nearestQuality(asset: Asset | undefined, options: string[], fallback = '0.4'): string {
  const own = asset?.params?.quality
  if ((typeof own === 'string' || typeof own === 'number') && options.includes(String(own))) return String(own)
  if (!asset?.width || !asset.height || !options.length) return options.includes(fallback) ? fallback : (options[0] ?? fallback)
  const mp = (asset.width * asset.height) / (1024 * 1024)
  return options.reduce((best, o) => (Math.abs(Math.log(Number(o) / mp)) < Math.abs(Math.log(Number(best) / mp)) ? o : best), options[0])
}

export function defaultSettings(asset: Asset | undefined, recipes: RecipeInfo[]): ExtendSettings & { droppedLines: boolean } {
  const meta = asset?.params?.extend as ExtendMeta | undefined
  const aspects = optionsOf(recipes, 'aspect').map((o) => o.value)
  const qualities = optionsOf(recipes, 'quality').map((o) => o.value)
  const { prompt, droppedLines } = continuationPrompt(asset)
  const ownModel = typeof asset?.params?.model === 'string' && /h3|minimax/i.test(asset.params.model) ? asset.params.model : undefined
  const ownLoras = Array.isArray(asset?.params?.loras) ? (asset!.params!.loras as LoraRef[]).filter((l) => l && typeof l.name === 'string') : []
  const exists = (id: ID): boolean => !!db.get('assets', id)
  return {
    prompt,
    droppedLines,
    duration: meta?.duration ?? 5,
    aspect: meta?.aspect ?? nearestAspect(asset?.width, asset?.height, aspects),
    quality: meta?.quality && qualities.includes(meta.quality) ? meta.quality : nearestQuality(asset, qualities),
    characterIds: (meta?.characterIds ?? asset?.characterIds ?? []).filter((id) => !!db.get('characters', id)),
    images: (meta?.images ?? []).filter(exists),
    audios: (meta?.audios ?? []).filter(exists),
    lines: [],
    music: meta?.music && exists(meta.music) ? meta.music : undefined,
    musicMode: meta?.musicMode ?? 'guide',
    refClip: meta?.refClip ?? true,
    engine: meta?.engine ?? 'auto',
    model: meta?.model ?? ownModel,
    loras: meta?.loras ?? ownLoras,
    ...(meta?.settings ? { settings: meta.settings } : {})
  }
}

// ─── Path ────────────────────────────────────────────────────────────────────

export function availablePaths(recipes: RecipeInfo[] = useGen.getState().recipes): Record<ExtendPath, boolean> {
  return { fast: h3Recipe(recipes)?.available === true, reference: hasRefModel() }
}

/** The reference recipe an extension runs: H3 Reference when its ref2va file is picked, FastH3 Omni for an Omni file, else whichever is installed (Omni first). */
export function extendRefRecipe(model?: string): string {
  if (model && H3_REF2VA_FILE.test(model)) return H3_REF2VA_RECIPE
  if (model && H3_OMNI_FILE.test(model)) return 'h3-reference'
  return refRecipeId() ?? 'h3-reference'
}

/** H3 references a clip of 2–15 s as <Video 1>. */
export function refClipFits(asset: Asset | undefined): boolean {
  const d = asset?.duration ?? 0
  return d >= 2 && d <= 15
}

function wantsReferences(s: ExtendSettings, source: Asset | undefined): boolean {
  return (
    (s.refClip && refClipFits(source)) ||
    s.images.length > 0 ||
    s.audios.length > 0 ||
    (!!s.music && s.musicMode === 'reference') ||
    s.characterIds.some((id) => {
      const c = db.get('characters', id)
      return !!c && characterRefs(c, 1).length > 0
    })
  )
}

/**
 * FastH3 animates the start frame with an audio guide; the ref2va model also references pictures,
 * voices and the clip itself. Auto takes ref2va when it's installed and there's something to reference.
 */
export function pickPath(s: ExtendSettings, source: Asset | undefined, avail: Record<ExtendPath, boolean> = availablePaths()): ExtendPath {
  if (s.engine !== 'auto' && avail[s.engine]) return s.engine
  if (avail.reference && wantsReferences(s, source)) return 'reference'
  if (avail.fast) return 'fast'
  return avail.reference ? 'reference' : 'fast'
}

// ─── Request ─────────────────────────────────────────────────────────────────

export interface ExtendInputs {
  settings: ExtendSettings
  source: Asset
  path: ExtendPath
  /** The start frame (PNG path). */
  framePath: string
  /** Audio guide anchored from frame 0 (spoken lines, mixed music). */
  guide?: ID
  /** The spoken lines, as they go into the prompt. */
  lines: { speaker: string; text: string; characterId?: ID }[]
  /** The cast's voice references (character id → audio asset): their sample, or a line spoken in a voice that has none. */
  voiceRefs?: Record<ID, ID>
  duration: number
  origin: GenRequest['origin']
  projectId?: ID
}

const baseName = (name: string): string => name.replace(/^(Extend · )+/, '')

/** The generation request for an extension. Pure apart from reading characters and assets. */
export function buildExtendRequest(x: ExtendInputs): GenRequest {
  const s = x.settings
  const body = withLines(s.prompt, x.lines)
  const people = s.characterIds.map((id) => db.get('characters', id)).filter((c): c is Character => !!c)
  const meta: ExtendMeta = {
    v: 1,
    from: x.source.id,
    body: s.prompt.trim(),
    path: x.path,
    engine: s.engine,
    duration: x.duration,
    quality: s.quality,
    aspect: s.aspect,
    characterIds: people.map((c) => c.id),
    images: s.images,
    audios: s.audios,
    music: s.music,
    musicMode: s.musicMode,
    refClip: s.refClip,
    model: s.model,
    loras: s.loras,
    ...(s.settings && Object.keys(s.settings).length ? { settings: s.settings } : {}),
    lines: x.lines.map((l) => ({ speaker: l.speaker, text: l.text }))
  }
  const common: Record<string, unknown> = {
    // the settings chosen in the dialog first; what the extension itself needs goes over them
    ...Object.fromEntries(Object.entries(s.settings ?? {}).filter(([, v]) => v !== undefined && v !== null)),
    firstFrame: x.framePath,
    duration: x.duration,
    aspect: s.aspect,
    quality: s.quality,
    ...(x.guide ? { voiceGuide: x.guide } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.loras.length ? { loras: s.loras } : {}),
    extend: meta
  }
  const label = `Extend · ${baseName(x.source.name)}`.slice(0, 60)
  const req = (recipeId: string, params: Record<string, unknown>): GenRequest => ({
    recipeId,
    params,
    label,
    origin: x.origin,
    projectId: x.projectId ?? x.source.projectId,
    characterIds: people.length ? people.map((c) => c.id) : undefined
  })
  if (x.path === 'fast') return req('h3-fast', { prompt: body, sizeFrom: 'image', ...common })

  // Reference path: <Video 1> (its soundtrack is <Audio 1>), the cast's pictures and voices, the user's
  // pictures and sounds, then the music.
  const images: string[] = []
  const audios: ID[] = []
  const tags: string[] = []
  const refVideo = s.refClip && refClipFits(x.source)
  const audioTag = (): string => `<Audio ${audios.length + (refVideo ? 1 : 0)}>`
  if (refVideo) tags.push('<Video 1> is the previous shot: continue it seamlessly')
  const extra = s.images.filter((id) => db.get('assets', id)).slice(0, 8)
  const withRefs = people.filter((c) => characterRefs(c, 1).length)
  const room = 9 - extra.length
  const each = Math.max(1, Math.min(2, Math.floor(room / Math.max(1, withRefs.length))))
  for (const c of withRefs) {
    const refs = characterRefsFor(c, undefined, each).filter((id) => !images.includes(id)).slice(0, Math.max(0, room - images.length))
    if (!refs.length) continue
    const first = images.length + 1
    images.push(...refs)
    tags.push(`${refs.map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${refs.length > 1 ? 'show' : 'is'} ${c.name}`)
  }
  // Voices: whoever speaks first, then the rest of the cast.
  const speakers = new Set(x.lines.map((l) => l.characterId).filter(Boolean))
  for (const c of [...people.filter((p) => speakers.has(p.id)), ...people.filter((p) => !speakers.has(p.id))]) {
    const sample = x.voiceRefs?.[c.id] ?? c.voice?.sampleAssetId
    if (!sample || !db.get('assets', sample) || audios.length >= 3 || audios.includes(sample)) continue
    audios.push(sample)
    tags.push(`${c.name} speaks with the voice of ${audioTag()}`)
  }
  if (extra.length) {
    const first = images.length + 1
    images.push(...extra)
    tags.push(`${extra.map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${extra.length > 1 ? 'are visual references' : 'is a visual reference'} for the shot`)
  }
  for (const id of s.audios) {
    if (audios.length >= 3 || audios.includes(id) || !db.get('assets', id)) continue
    audios.push(id)
    tags.push(`${audioTag()} is a sound reference for the shot`)
  }
  if (s.music && s.musicMode === 'reference' && audios.length < 3 && db.get('assets', s.music)) {
    audios.push(s.music)
    tags.push(`${audioTag()} is the music that plays under the shot`)
  }
  // The recipe needs at least one picture: the start frame itself.
  if (!images.length) {
    images.push(x.framePath)
    tags.push('<Picture 1> is the opening frame of the shot')
  }
  const prompt = `${tags.join('. ')}. ${body}`
  return req(extendRefRecipe(s.model), { prompt, images, audios, ...(refVideo ? { refVideo: x.source.id } : {}), ...common })
}

// ─── Audio guide ─────────────────────────────────────────────────────────────

const LEAD = 0.35
const GAP = 0.3
const TAIL = 0.8
/** Music under spoken lines. */
const BED = 0.32

/** Rough spoken length of a line (for the duration hint before it's spoken). */
export function lineSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length
  return words ? Math.max(0.8, words / 2.6) : 0
}

/** How long typed and recorded lines need, lead-in and tail included (0 = no lines). */
export function linesSeconds(lines: ExtendLine[]): number {
  const parts = lines
    .map((l) => (l.assetId ? (db.get('assets', l.assetId)?.duration ?? lineSeconds(l.text)) : lineSeconds(l.text)))
    .filter((d) => d > 0)
  return parts.length ? LEAD + parts.reduce((a, b) => a + b, 0) + GAP * (parts.length - 1) + TAIL : 0
}

async function decode(asset: Asset, ctx: BaseAudioContext): Promise<AudioBuffer> {
  const res = await fetch(fileUrl(asset.path))
  if (!res.ok) throw new Error(`Could not read ${asset.name}`)
  return ctx.decodeAudioData(await res.arrayBuffer())
}

export interface Guide {
  guide?: ID
  /** Assets made for this run (deleted once it lands). */
  temp: ID[]
  /** Seconds the spoken lines need (0 = none). */
  seconds: number
  lines: { speaker: string; text: string; characterId?: ID }[]
}

/**
 * Speak the typed lines in their characters' voices, then lay every line end to end from a short
 * lead-in (music underneath when it's a guide) as one WAV the clip is anchored to from frame 0.
 */
export async function buildGuide(s: ExtendSettings, duration: number, opts: { projectId?: ID; onStage?: (label: string) => void } = {}): Promise<Guide> {
  const temp: ID[] = []
  const spoken: { asset: Asset; speaker: string; text: string; characterId?: ID; made: boolean }[] = []
  try {
    for (const l of s.lines) {
      const c = l.characterId ? db.get('characters', l.characterId) : undefined
      if (l.assetId) {
        const a = db.get('assets', l.assetId)
        if (!a) continue
        const cid = c?.id ?? a.characterIds?.find((id) => db.get('characters', id))
        const who = c ?? (cid ? db.get('characters', cid) : undefined)
        spoken.push({ asset: a, speaker: who?.name ?? 'Someone', text: (l.text || a.prompt || '').trim(), characterId: who?.id, made: false })
        continue
      }
      const text = l.text.trim()
      if (!text) continue
      if (!c || !hasVoice(c)) throw new Error(c ? `${c.name} has no voice yet — give them one on their character page` : 'Pick who says each line')
      opts.onStage?.(`Speaking ${c.name}'s line…`)
      const a = await invoke('voice:speak', { connectorId: c.voice!.connectorId, text, voice: c.voice!, name: `${c.name} · line`, projectId: opts.projectId, characterIds: [c.id] })
      temp.push(a.id)
      spoken.push({ asset: a, speaker: c.name, text, characterId: c.id, made: true })
    }
    const music = s.music && s.musicMode === 'guide' ? db.get('assets', s.music) : undefined
    const lines = spoken.map((p) => ({ speaker: p.speaker, text: p.text, characterId: p.characterId }))
    if (!spoken.length && !music) return { temp, seconds: 0, lines }
    // One recorded or spoken line on its own is the guide as it is.
    if (spoken.length === 1 && !music) {
      const d = spoken[0].asset.duration ?? lineSeconds(spoken[0].text)
      return { guide: spoken[0].asset.id, temp, seconds: d + TAIL, lines }
    }
    if (!spoken.length && music) return { guide: music.id, temp, seconds: 0, lines }
    opts.onStage?.('Mixing the soundtrack guide…')
    const decoder = new OfflineAudioContext(1, 1, 44100)
    const pieces = await Promise.all(spoken.map((p) => decode(p.asset, decoder)))
    const bed = music ? await decode(music, decoder) : undefined
    const rate = Math.min(44100, Math.max(22050, ...pieces.map((b) => b.sampleRate), bed?.sampleRate ?? 0))
    let t = LEAD
    const plan = pieces.map((b) => {
      const at = t
      t += b.duration + GAP
      return at
    })
    const speech = pieces.length ? t - GAP + TAIL : 0
    const total = Math.min(MAX_SECONDS, Math.max(speech, music ? duration : 0, 0.5))
    const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil(total * rate)), rate)
    if (bed) {
      const src = ctx.createBufferSource()
      src.buffer = bed
      const gain = ctx.createGain()
      gain.gain.value = pieces.length ? BED : 1
      src.connect(gain).connect(ctx.destination)
      src.start(0)
    }
    pieces.forEach((b, i) => {
      const src = ctx.createBufferSource()
      src.buffer = b
      src.connect(ctx.destination)
      src.start(plan[i])
    })
    const data = (await ctx.startRendering()).getChannelData(0)
    const people = [...new Set(lines.map((l) => l.characterId).filter((x): x is ID => !!x))]
    const asset = await invoke('assets:saveBytes', encodeWav(data, rate), 'audio', 'wav', {
      source: 'voice',
      name: lines.length ? 'Extend · dialogue' : 'Extend · music guide',
      prompt: lines.map((l) => `${l.speaker}: ${l.text}`).join('\n') || undefined,
      projectId: opts.projectId,
      characterIds: people.length ? people : undefined,
      duration: data.length / rate,
      tags: ['extend-guide']
    })
    temp.push(asset.id)
    // The spoken pieces live on in the joined guide.
    for (const p of spoken.filter((x) => x.made)) {
      void invoke('assets:delete', p.asset.id, true).catch(() => {})
      temp.splice(temp.indexOf(p.asset.id), 1)
    }
    return { guide: asset.id, temp, seconds: speech, lines }
  } catch (err) {
    dropTemp(temp)
    throw err
  }
}

export function dropTemp(ids: ID[] | undefined): void {
  for (const id of ids ?? []) void invoke('assets:delete', id, true).catch(() => {})
}

// ─── Landing ─────────────────────────────────────────────────────────────────

/** Where a pending extension lands: after its clip (or its cut point), and the tail it replaces. */
export function pendingSpan(tl: Pick<Timeline, 'clips'>, p: TimelinePending): { trackId: ID; start: number; cut?: { from: number; to: number } } {
  const src = tl.clips.find((c) => c.id === p.afterClipId)
  if (!src) return { trackId: p.trackId, start: p.at }
  const end = clipEnd(src)
  if (p.cutOut !== undefined && p.cutOut > src.in + EPS && p.cutOut < src.out - EPS) {
    const cut = src.start + (p.cutOut - src.in)
    return { trackId: src.trackId, start: cut, cut: { from: cut, to: end } }
  }
  return { trackId: src.trackId, start: end }
}

/**
 * Put a finished extension on the timeline: the clip it continues is cut at the chosen frame (later
 * clips on its track close up), then the new clip goes right after it, its duplicated first frame
 * trimmed, and everything after it on that track moves along.
 */
export function landExtension(tl: Timeline, p: TimelinePending, asset: Asset): { tl: Timeline; clipId: ID } {
  const src = tl.clips.find((c) => c.id === p.afterClipId)
  let clips = tl.clips
  let next = tl
  let at = p.at
  let trackId = src?.trackId ?? p.trackId
  if (src) {
    let end = clipEnd(src)
    if (p.cutOut !== undefined && p.cutOut > src.in + EPS && p.cutOut < src.out - EPS) {
      const removed = src.out - p.cutOut
      clips = clips.map((c) =>
        c.id === src.id ? { ...c, out: p.cutOut!, fadeOut: 0 } : c.trackId === src.trackId && c.start >= end - EPS ? { ...c, start: Math.max(0, c.start - removed) } : c
      )
      end -= removed
    } else if (src.fadeOut) clips = clips.map((c) => (c.id === src.id ? { ...c, fadeOut: 0 } : c))
    at = end
  }
  next = { ...next, clips }
  const track = next.tracks.find((t) => t.id === trackId)
  if (!track || track.locked || !trackAccepts(track, 'video')) {
    const r = ensureTrack(next, 'video')
    next = r.tl
    trackId = r.track.id
  }
  const len = asset.duration && asset.duration > TRIM_HEAD * 2 ? asset.duration : p.duration + p.trimHead
  const clip = { ...clipForAsset(asset, trackId, at, { in: Math.min(p.trimHead, len / 2), out: len }), ...(src ? { volume: src.volume, muted: src.muted } : {}) }
  clips = rippleInsert(next.clips, trackId, clip.start, clipDur(clip))
  const pending = (next.pending ?? []).filter((x) => x.id !== p.id)
  return { tl: { ...next, clips: [...clips, clip], pending: pending.length ? pending : undefined }, clipId: clip.id }
}

/** The finished clip for a pending extension, if it's in yet. */
export function landedAsset(p: TimelinePending, tlId: ID, job: GenJob | undefined, assets: Asset[]): Asset | undefined {
  if (job && job.status !== 'done') return undefined
  if (job) {
    const out = job.outputs.map((id) => db.get('assets', id)).find((a) => a?.kind === 'video')
    if (out) return out
  }
  return assets.find((a) => a.kind === 'video' && a.origin?.type === 'timeline' && a.origin.id === tlId && a.origin.sub === p.id)
}

// ─── Queueing ────────────────────────────────────────────────────────────────

/**
 * Queue an extension: read the start frame, speak and mix the guide, submit, then put the placeholder
 * on the timeline (a library clip is appended first so there's something to continue).
 */
export async function submitExtend(opts: {
  target: Pick<ExtendTarget, 'assetId' | 'clipId'>
  settings: ExtendSettings
  /** 'last' = the clip's last frame, else the source time of the frame to start from. */
  from: 'last' | number
  onStage?: (label: string) => void
}): Promise<{ job: GenJob; pending: TimelinePending }> {
  const tl = editor.get().tl
  if (!tl) throw new Error('No timeline is open')
  const source = db.get('assets', opts.target.assetId)
  if (!source || source.kind !== 'video') throw new Error('That clip is gone')
  const clipNow = opts.target.clipId ? tl.clips.find((c) => c.id === opts.target.clipId) : undefined
  if (opts.target.clipId && !clipNow) throw new Error('That clip was removed from the timeline')

  opts.onStage?.('Reading the start frame…')
  const lastT = clipNow && source.duration && clipNow.out < source.duration - 0.02 ? clipNow.out - 1e-3 : Infinity
  const frame = await invoke('editor:frameAt', source.id, opts.from === 'last' ? lastT : opts.from)
  // Starting earlier: the clip ends right after that frame and the new one replaces the rest.
  const cutOut = opts.from === 'last' ? undefined : frame.time + 1 / frame.fps

  const avail = availablePaths()
  const path = pickPath(opts.settings, source, avail)
  let duration = clampSeconds(opts.settings.duration)
  // An automation (lib/flows.ts): the voice engine for the spoken lines and the H3 clip are placed
  // together (the clip pinned to the ComfyUI planned for it); the lines are a voice step.
  const speaks = opts.settings.lines.some((l) => l.text.trim())
  const run = await startFlow({
    kind: 'studio-extend',
    label: 'Extend clip',
    prompt: opts.settings.prompt,
    needs: { video: { recipeId: path === 'reference' ? extendRefRecipe(opts.settings.model) : 'h3-fast', model: opts.settings.model || undefined, dialogue: speaks, refs: path === 'reference' }, ...(speaks ? { voice: {} } : {}) }
  })
  try {
    return await queueExtend(opts, run, { tl, source, clipNow, frame, cutOut, path, duration })
  } finally {
    run.done()
  }
}

async function queueExtend(
  opts: Parameters<typeof submitExtend>[0],
  run: FlowRun,
  x: { tl: Timeline; source: Asset; clipNow: Timeline['clips'][number] | undefined; frame: { path: string; time: number; fps: number }; cutOut: number | undefined; path: ExtendPath; duration: number }
): Promise<{ job: GenJob; pending: TimelinePending }> {
  const { tl, source, frame, cutOut, path } = x
  let duration = x.duration
  const guide = await run.step('voice', () => buildGuide(opts.settings, duration, { projectId: tl.projectId, onStage: opts.onStage }))
  try {
    if (guide.seconds > duration) duration = clampSeconds(Math.ceil(guide.seconds * 2) / 2)
    // The reference model hears the cast: whoever speaks first, then the others.
    let voiceRefs: Record<ID, ID> | undefined
    if (path === 'reference') {
      const cast = opts.settings.characterIds.map((cid) => db.get('characters', cid)).filter((c): c is Character => !!c)
      const speaks = new Set(guide.lines.map((l) => l.characterId).filter(Boolean))
      voiceRefs = await run.step('voice', () => voiceReferences([...cast.filter((c) => speaks.has(c.id)), ...cast.filter((c) => !speaks.has(c.id))], 3)).catch(() => undefined)
    }
    opts.onStage?.('Queuing…')
    const id = nanoid(10)
    const req = buildExtendRequest({
      settings: opts.settings,
      source,
      path,
      framePath: frame.path,
      guide: guide.guide,
      lines: guide.lines,
      voiceRefs,
      duration,
      origin: { type: 'timeline', id: tl.id, sub: id },
      projectId: tl.projectId
    })
    const [job] = await useGen.getState().submit(run.pin(req))
    // A library clip that isn't on the timeline yet goes at the end of the first video track.
    let clip = opts.target.clipId ? editor.get().tl?.clips.find((c) => c.id === opts.target.clipId) : undefined
    if (!clip) {
      editor.commit((cur) => {
        const { tl: withTrack, track } = ensureTrack(cur, 'video')
        const end = withTrack.clips.filter((c) => c.trackId === track.id).reduce((m, c) => Math.max(m, clipEnd(c)), 0)
        const c = clipForAsset(source, track.id, end)
        clip = c
        return { ...withTrack, clips: [...withTrack.clips, c] }
      })
    }
    const c = clip!
    const pending: TimelinePending = {
      id,
      jobId: job.id,
      afterClipId: c.id,
      trackId: c.trackId,
      at: cutOut !== undefined && cutOut > c.in && cutOut < c.out ? c.start + (cutOut - c.in) : clipEnd(c),
      ...(cutOut !== undefined ? { cutOut } : {}),
      duration: duration - TRIM_HEAD,
      trimHead: TRIM_HEAD,
      framePath: frame.path,
      ...(guide.temp.length ? { temp: guide.temp } : {}),
      // This device places it (two editors on the same timeline never both do).
      by: deviceKey(),
      createdAt: Date.now()
    }
    editor.setPending((p) => [...p, pending])
    return { job, pending }
  } catch (err) {
    dropTemp(guide.temp)
    throw err
  }
}

/** Run a failed extension again with the same inputs. */
export async function retryExtend(p: TimelinePending): Promise<void> {
  const job = useGen.getState().jobs[p.jobId]
  if (!job) throw new Error('That run is gone — extend the clip again')
  const [next] = await retryJob(job)
  // Retried here: this device places it now.
  editor.setPending((list) => list.map((x) => (x.id === p.id ? { ...x, jobId: next.id, by: deviceKey() } : x)))
}

/** Drop an extension that's on its way (cancelling its run). */
export function dismissExtend(p: TimelinePending): void {
  const job = useGen.getState().jobs[p.jobId]
  if (job && (job.status === 'queued' || job.status === 'running')) void useGen.getState().cancel(job.id)
  editor.setPending((list) => list.filter((x) => x.id !== p.id))
  dropTemp(p.temp)
}
