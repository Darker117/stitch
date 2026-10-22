// Create: turn the form into songs. One Song per variation (Suno makes two, sharing `batchId`), created at once in
// 'writing' / 'queued' so they show straight away; the text model writes what's missing (Simple: title, style and
// lyrics from the description or a picture; otherwise a title) and an artwork prompt in the image model's format;
// each variation renders with its own seed (`origin { type: 'music', id }` — main's job hook finishes the song even
// with the studio closed), and artwork paints after (`sub: 'cover-art'`). With smart model management on
// (`automation.ts`, Settings → Automations → Music studio) it runs under a flow plan (`lib/flows.ts`): text → audio →
// images, taking turns when they share a GPU; off, the same steps run straight through.
import { nanoid } from 'nanoid'
import type { FlowNeeds } from '@shared/flows'
import { estimateSongSeconds, type MusicCreateInput, type MusicRecipeParams, type Song, type SongOp } from '@shared/music'
import type { GenJob, GenRequest, ID, RecipeInfo } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { pickTextImageRecipe, sceneImageRequest, withChoice } from '@/lib/characters'
import { chosenRecipe, imageChoice } from '@/lib/image-settings'
import { isFlowCanceled, passthroughRun, type FlowRun } from '@/lib/flows'
import { startMusicFlow } from './automation'
import { defaultLlm } from '@/lib/llm'
import { isOffline, NEEDS_PC } from '@/lib/offline'
import { negativeFor, promptFormat, type FormatInfo } from '@/lib/prompt-format'
import { clamp } from '@/lib/utils'
import { db, loadCollection } from '@/stores/db'
import { useGen, waitForJob } from '@/stores/gen'
import { capWords, coverModeOf, resolveModel, type Resolved } from './models'
import { nameIt, visionLlm, withoutVocals, writeSong } from './llm'
import { ensureWorkspace, loadAsset, loadSong, newSong } from './songs'
import { appendTag, commonTags, tasteWords } from './styles'

type Use = NonNullable<MusicCreateInput['audio']>['use']

/** What each + Audio use makes. */
export const USE_OP: Record<Use, SongOp> = {
  cover: 'cover',
  remix: 'remix',
  extend: 'extend',
  reference: 'create',
  sample: 'sample',
  replace: 'replace-section',
  'add-vocal': 'add-vocal',
  'add-instrumental': 'add-instrumental',
  remaster: 'remaster',
  mashup: 'mashup'
}

/** "Audio influence" defaults (0–100: how much of the source survives). */
export const DEFAULT_STRENGTH: Partial<Record<Use, number>> = { cover: 45, remix: 45, 'add-vocal': 20, 'add-instrumental': 30, remaster: 75, mashup: 40 }

export const USE_LABEL: Record<Use, string> = {
  cover: 'Cover',
  remix: 'Remix',
  extend: 'Extend',
  reference: 'Reference',
  sample: 'Sample',
  replace: 'Replace section',
  'add-vocal': 'Add vocals',
  'add-instrumental': 'Add instrumental',
  remaster: 'Remaster',
  mashup: 'Mashup'
}

const randomSeed = (): number => Math.floor(Math.random() * 2 ** 31)

// ─── Checks (the Create button) ──────────────────────────────────────────────

export interface CreateCheck {
  ok: boolean
  /** Why Create can't run yet. */
  reason?: string
  resolved: Resolved
  /** The chosen model isn't installed: offer "Get it". */
  install?: boolean
  /** Things worth knowing that don't block (no text model…). */
  notes: string[]
}

export function checkCreate(input: MusicCreateInput, recipes: RecipeInfo[] = useGen.getState().recipes): CreateCheck {
  const resolved = resolveModel(input, recipes)
  const notes: string[] = []
  const fail = (reason: string, install?: boolean): CreateCheck => ({ ok: false, reason, resolved, install, notes })
  if (isOffline()) return fail(NEEDS_PC)
  const has = (s?: string): boolean => !!s?.trim()
  if (input.mode === 'sounds' && !has(input.description)) return fail('Describe the sound you want')
  if (input.mode === 'simple' && !has(input.description) && !input.imageAssetId && !input.audio) return fail('Describe your song')
  if (input.mode === 'advanced' && !has(input.style) && !has(input.lyrics) && !input.audio) return fail('Write lyrics or a style')
  if (input.audio?.use === 'add-vocal' && !has(input.lyrics) && input.mode !== 'simple') return fail('Write the lyrics to sing over it')
  if (input.audio?.use === 'cover' && coverModeOf(input) === 'melody' && !has(input.lyrics)) return fail('Keeping the melody needs the words — paste or write the lyrics')
  if (resolved.lacks.length) return fail(`${resolved.model.label} can’t ${capWords(resolved.lacks[0])} — pick Auto or another model`)
  // "Run on this PC instead" armed (a linked PC that runs music lacks it): this PC's copy renders the next one.
  if (!resolved.ready && !useGen.getState().runHere[resolved.model.recipeId]) {
    const listed = recipes.some((r) => r.id === resolved.model.recipeId)
    return fail(listed ? `${resolved.model.label} isn’t installed` : `${resolved.model.label} isn’t in this version of Stitch yet`, listed)
  }
  const llm = defaultLlm()
  if (input.mode === 'simple' && !llm) notes.push('No text model: the description becomes the style and the song is instrumental. Add one under Connectors for lyrics.')
  const instrumental = input.mode !== 'sounds' && (!!input.instrumental || (input.mode === 'advanced' && !input.lyrics?.trim()))
  if (input.voiceId && instrumental) notes.push('Instrumental — the voice only applies to singing. Add lyrics to hear it.')
  if (input.mode === 'simple' && input.imageAssetId && !visionLlm()) {
    if (!has(input.description)) return fail('Needs a text model that can see pictures (LM Studio / Ollama vision model, or a cloud one)')
    notes.push('No text model here can see pictures — only the description is used.')
  }
  return { ok: true, resolved, notes }
}

// ─── Create ──────────────────────────────────────────────────────────────────

export interface CreateOptions {
  /** How it was made (defaults from + Audio's use). */
  op?: SongOp
  parentIds?: ID[]
  /** Automatic runs: no plan dialogs. */
  background?: boolean
  /** Remaster: loudness-normalize the result when it's in. */
  normalize?: boolean
  /** Keep this artwork (edits of a song) instead of painting new. */
  coverAssetId?: ID
  /** The song documents exist (before writing / rendering): callers can show them at once. */
  onSongs?: (songs: Song[]) => void
}

function shortTitle(text: string | undefined, words = 4): string {
  const t = (text ?? '').replace(/[\n"“”]+/g, ' ').trim()
  if (!t) return 'Untitled'
  const w = t.split(/\s+/).slice(0, words).join(' ')
  return w.charAt(0).toUpperCase() + w.slice(1)
}

/** Seconds an extension adds: what its own lyrics need (about 30 s without words). */
function extendSeconds(newLyrics: string | undefined): number {
  return newLyrics?.trim() ? clamp(estimateSongSeconds(newLyrics) - 8, 20, 180) : 30
}

/** The inspiration songs (+ Inspo playlist and songs), with audio. */
async function inspoSongs(input: MusicCreateInput): Promise<Song[]> {
  if (!input.inspo) return []
  await loadCollection('playlists')
  await loadCollection('songs')
  const ids = new Set<ID>([...(input.inspo.playlistId ? (db.get('playlists', input.inspo.playlistId)?.songIds ?? []) : []), ...(input.inspo.songIds ?? [])])
  return [...ids].map((id) => db.get('songs', id)).filter((s): s is Song => !!s && !!s.assetId && s.status === 'done')
}

/** The model chosen for artwork (Settings → Images) as a flow need: always used, only its placement planned. */
function artworkNeed(): { recipeId?: string; model?: string } {
  const mine = chosenRecipe('artwork')
  const model = imageChoice('artwork').params?.model
  return mine ? { recipeId: mine.id, model: typeof model === 'string' ? model : undefined } : {}
}

/** Where the artwork renders: the model chosen for artwork, else the plan's image model, else the usual text-to-image pick. */
function coverPick(run?: FlowRun): { recipe: RecipeInfo; model?: string } | undefined {
  const recipes = useGen.getState().recipes
  const mine = chosenRecipe('artwork', recipes)
  if (mine) return { recipe: mine, model: artworkNeed().model }
  const planned = run?.image ? recipes.find((r) => r.id === run.image!.recipeId && r.available && r.kind === 'image' && r.mode === 'text') : undefined
  if (planned) return { recipe: planned, model: run!.image!.model }
  const r = pickTextImageRecipe(recipes)
  return r ? { recipe: r } : undefined
}

function fallbackCover(fmt: FormatInfo, info: { title: string; style: string; description?: string }): string {
  const mood = info.style.split(',').slice(0, 5).join(',')
  if (fmt.format === 'danbooru' || fmt.format === 'pony' || fmt.format === 'anima')
    return [fmt.prefix, 'no humans, scenery, album cover, dramatic lighting, vivid colors, atmospheric', mood].filter(Boolean).join(', ')
  return `Album cover art for a song called “${info.title}”. ${info.description ? `${info.description}. ` : ''}Mood and sound: ${mood}. A striking, atmospheric image with bold composition and rich colour, no text or lettering.`
}

/**
 * Make songs from the Create form: one Song per variation, rendered through the music recipe with `origin`
 * `{ type: 'music', id }`. Returns once the renders are queued (cover art follows in the background).
 * Throws when it can't start (nothing installed, offline…); songs that fail later carry `status: 'error'`.
 */
export async function createSongs(input: MusicCreateInput, opts: CreateOptions = {}): Promise<Song[]> {
  if (isOffline()) throw new Error(NEEDS_PC)
  const recipes = useGen.getState().recipes
  const resolved = resolveModel(input, recipes)
  const model = resolved.model
  if (resolved.lacks.length) throw new Error(`${model.label} can’t ${capWords(resolved.lacks[0])}.`)
  if (!resolved.ready) throw new Error(`${model.label} isn’t installed yet — get it from the model picker.`)
  const caps = model.caps
  const sounds = input.mode === 'sounds'
  const use = input.audio?.use
  const op: SongOp = opts.op ?? (use ? USE_OP[use] : 'create')
  const count = clamp(Math.round(input.count ?? 2), 1, 4)
  const workspaceId = await ensureWorkspace(input.workspaceId)
  const source = input.audio?.songId ? await loadSong(input.audio.songId) : undefined
  const sourceAsset = await loadAsset(input.audio?.assetId)
  if (input.audio && !sourceAsset) throw new Error('The audio you added is gone — add it again.')
  const description = input.description?.trim() || undefined
  let instrumental = sounds || (input.mode === 'simple' ? !!input.instrumental : !!input.instrumental || !input.lyrics?.trim())
  // Rework ops keep their source's name; new songs get one written.
  const keepsTitle = op !== 'create' && op !== 'sample' && op !== 'mashup'
  const title0 = input.title?.trim() || (keepsTitle && source ? source.title : '')
  const writeAll = input.mode === 'simple' && (!!description || !!input.imageAssetId)
  const llm0 = defaultLlm()
  const wantCover = !opts.coverAssetId && input.coverArt !== false && !!pickTextImageRecipe(recipes)
  const inspo = await inspoSongs(input)
  // Extend: the model gets the lyrics of the whole result — the kept part's words, then the new part's.
  const newLyrics = input.lyrics?.trim() ?? ''
  const wholeLyrics = use === 'extend' && source?.lyrics && !source.instrumental ? [source.lyrics.trim(), newLyrics].filter(Boolean).join('\n\n') : newLyrics

  // The songs show up at once.
  const batchId = nanoid(8)
  const now = Date.now()
  const placeholder = title0 || (sounds || input.mode === 'simple' ? shortTitle(description, sounds ? 3 : 5) : 'Untitled')
  const songs: Song[] = Array.from({ length: count }, (_, i) =>
    newSong({
      kind: sounds ? 'sound' : 'song',
      title: placeholder,
      style: sounds ? (description ?? '') : (input.style?.trim() ?? ''),
      excludeStyles: input.excludeStyles?.trim() || undefined,
      lyrics: instrumental && !wholeLyrics ? undefined : wholeLyrics || undefined,
      instrumental,
      description,
      status: writeAll && llm0 ? 'writing' : 'queued',
      op,
      parentIds: opts.parentIds ?? [input.audio?.songId, input.audio?.withSongId].filter((x): x is ID => !!x),
      batchId,
      workspaceId,
      model: model.id,
      recipeId: model.recipeId,
      voiceId: input.voiceId,
      coverAssetId: opts.coverAssetId,
      input: { ...input, workspaceId },
      bpm: sounds ? input.sound?.bpm : input.bpm,
      key: sounds ? input.sound?.key : input.key,
      sound: sounds ? { type: input.sound?.type ?? 'one-shot', bpm: input.sound?.bpm, key: input.sound?.key } : undefined,
      createdAt: now + i,
      updatedAt: now + i
    })
  )
  await Promise.all(songs.map((s) => db.put('songs', s)))
  opts.onSongs?.(songs)
  const fail = async (err: unknown): Promise<void> => {
    const msg = errorText(err)
    await Promise.all(songs.map((s) => (db.get('songs', s.id)?.status === 'done' ? undefined : db.patch('songs', s.id, { status: 'error', error: msg, updatedAt: Date.now() }))))
  }

  // Plan where the text model, the music model and the image model run.
  const needs: FlowNeeds = { audio: { recipeId: model.recipeId, count } }
  if (llm0 && (writeAll || !title0 || wantCover)) needs.text = { purpose: 'creative', context: writeAll ? 4096 : 2048, calls: 1, prefer: llm0 }
  if (wantCover) needs.image = { intent: [input.style, description].filter(Boolean).join(', ') || 'album cover art', count, ...artworkNeed() }
  let run: FlowRun
  try {
    run = await startMusicFlow({ kind: 'music-create', label: sounds ? 'Make sounds' : 'Make a song', prompt: [description, input.style].filter(Boolean).join('. ') || 'album cover art', needs }, { background: opts.background })
  } catch (err) {
    if (isFlowCanceled(err)) {
      await Promise.all(songs.map((s) => db.remove('songs', s.id, { forever: true })))
      return []
    }
    run = passthroughRun()
  }

  let coversStarted = false
  try {
    const llm = run.llm ?? llm0
    const cover = wantCover ? coverPick(run) : undefined
    const fmt = cover ? promptFormat(cover.recipe.id, cover.model) : undefined
    let title = title0
    let style = input.style?.trim() ?? ''
    let lyrics = instrumental && !wholeLyrics ? '' : wholeLyrics
    let coverPrompt: string | undefined
    const taste = input.personalize ? tasteWords(db.all('songs')) : []
    // Inspo (and + Audio "reference") guide the style: the words the chosen songs share.
    const refSong = use === 'reference' && source ? [source] : []
    const inspoWords = inspo.length || refSong.length ? commonTags([...inspo, ...refSong], 5) : []

    // ── Text ──
    if (writeAll) {
      if (!llm) {
        // No text model: the description is the style, instrumental.
        style = description ?? ''
        instrumental = true
        lyrics = ''
      } else {
        const image = input.imageAssetId ? await loadAsset(input.imageAssetId) : undefined
        const seeing = image ? visionLlm(llm) : llm
        const images = image && seeing ? [image.path] : undefined
        if (image && !seeing && !description) throw new Error('No text model here can see pictures.')
        const hint = [...inspoWords, ...taste].slice(0, 6).join(', ') || undefined
        const w = await run.step('text', () =>
          writeSong({
            description: description ?? (image && !images ? (image.prompt ?? '') : ''),
            instrumental,
            vocalGender: input.vocalGender,
            language: input.language,
            duration: input.duration,
            images,
            coverGuide: fmt?.guide,
            styleHint: hint,
            llm: images ? seeing : llm
          })
        )
        title = title0 || w.title
        style = w.style
        lyrics = instrumental ? '' : w.lyrics
        coverPrompt = w.cover
      }
    } else if (llm && (!title0 || fmt)) {
      try {
        const n = await run.step('text', () =>
          nameIt({ lyrics, style: sounds ? undefined : style, description: sounds ? description : (description ?? source?.title), sound: sounds, coverGuide: fmt?.guide, needTitle: !title0, llm })
        )
        title = title0 || n.title || ''
        coverPrompt = n.cover
      } catch (err) {
        console.warn('[music] naming:', err)
      }
    }
    title = title || (sounds ? shortTitle(description, 3) : shortTitle(lyrics.split('\n').find((l) => l.trim() && !l.trim().startsWith('[')) ?? style, 4))
    const styleForSong = sounds ? (description ?? '') : style
    await Promise.all(
      songs.map((s) => db.patch('songs', s.id, { title, style: styleForSong, lyrics: lyrics || undefined, instrumental, status: 'queued', updatedAt: Date.now() }))
    )

    // ── Params ──
    let prompt = sounds ? (description ?? '') : style
    if (!sounds) {
      if (!instrumental && input.vocalGender && caps.vocals && !/\b(male|female)\b[^,]*vocal|vocal[^,]*\b(male|female)\b/i.test(prompt)) prompt = appendTag(prompt, `${input.vocalGender} vocals`)
      if (instrumental) prompt = appendTag(withoutVocals(prompt), 'instrumental')
      // Personalize ("My Taste") and Inspo lean the sound toward the user's songs.
      for (const w of [...taste.slice(0, 3), ...(writeAll ? [] : inspoWords.slice(0, 3))]) prompt = appendTag(prompt, w)
    }
    const base: MusicRecipeParams = {
      prompt,
      lyrics: sounds ? undefined : instrumental ? '[instrumental]' : lyrics,
      negative: caps.negative ? input.excludeStyles?.trim() || undefined : undefined,
      duration: 0,
      quality: input.maxMode ? 'max' : 'fast',
      weirdness: (input.weirdness ?? 50) / 100,
      styleInfluence: (input.styleInfluence ?? 50) / 100,
      variety: (input.variety ?? 50) / 100
    }
    if (sounds) {
      const s = input.sound ?? { type: 'one-shot' as const }
      base.soundType = s.type
      base.soundCategory = s.type === 'loop' ? 'music' : /kick|snare|hat|clap|chord|stab|pluck|note|bass|synth|piano|guitar|drum|808|pad|lead|bell/i.test(prompt) ? 'one-shot' : 'sfx'
      if (s.bpm && caps.bpm) base.bpm = s.bpm
      if (s.key && caps.key) base.key = s.key
      base.duration = input.duration ?? (s.type === 'loop' && s.bpm ? Math.min(30, Math.round(((8 * 4 * 60) / s.bpm) * 10) / 10) : 0)
    } else {
      if (input.bpm && caps.bpm) base.bpm = input.bpm
      if (input.key && caps.key) base.key = input.key
      if (input.timeSignature && caps.timeSignature) base.timeSignature = input.timeSignature
      if (input.language && caps.language) base.language = input.language
      base.duration = input.duration ?? 0
    }

    // ── + Audio ──
    const a = input.audio
    if (a && sourceAsset) {
      const srcSeconds = sourceAsset.duration ?? source?.duration ?? 0
      const strength = (a.strength ?? DEFAULT_STRENGTH[a.use] ?? 50) / 100
      switch (a.use) {
        case 'cover':
          base.sourceAudio = sourceAsset.id
          // Keep the melody (YuE2 transcribes it) or the arrangement (ACE audio to audio at ~0.45 influence).
          base.coverMode = caps.audioToAudio ? 'full' : 'melody'
          if (caps.audioToAudio) base.sourceStrength = strength
          if (!input.duration && srcSeconds) base.duration = Math.round(srcSeconds)
          break
        case 'remix':
        case 'remaster':
        case 'add-vocal':
        case 'add-instrumental':
          base.sourceAudio = sourceAsset.id
          base.sourceStrength = strength
          if (a.use === 'remaster') {
            base.quality = 'max'
            base.coverMode = 'full'
          }
          if (!input.duration && srcSeconds) base.duration = Math.round(srcSeconds)
          break
        case 'extend':
          base.sourceAudio = sourceAsset.id
          base.extendFrom = clamp(a.start ?? srcSeconds, 0, srcSeconds || Infinity)
          // Seconds to add.
          base.duration = input.duration ?? extendSeconds(newLyrics)
          break
        case 'replace':
          base.sourceAudio = sourceAsset.id
          base.repaintStart = a.start ?? 0
          base.repaintEnd = a.end ?? srcSeconds
          if (srcSeconds) base.duration = Math.round(srcSeconds)
          break
        case 'reference':
          // Style guidance only (the words above): no model follows reference audio well enough.
          break
        case 'sample': {
          // The chosen part opens the new song, which continues from it in the new style.
          const start = a.start ?? 0
          const end = a.end ?? Math.min(srcSeconds || 20, start + 20)
          const clip = await invoke('music:edit', { op: 'crop', assetId: sourceAsset.id, start, end }, { name: `${source?.title ?? sourceAsset.name} (sample)`, songId: songs[0].id })
          base.sourceAudio = clip.id
          base.extendFrom = Math.round((clip.duration ?? end - start) * 10) / 10
          base.duration = input.duration ?? (lyrics ? clamp(estimateSongSeconds(lyrics, input.bpm), 30, caps.maxSeconds) : 90)
          break
        }
        case 'mashup': {
          const other = await loadAsset(a.withAssetId)
          if (!other) throw new Error('The second song of the mashup is gone — pick it again.')
          const bed = await invoke('music:edit', { op: 'mix', assetIds: [sourceAsset.id, other.id], gains: [1, 1] }, { name: `${title} (mashup bed)`, songId: songs[0].id })
          base.sourceAudio = bed.id
          base.sourceStrength = strength
          if (!input.duration) base.duration = Math.round(bed.duration ?? Math.max(srcSeconds, other.duration ?? 0))
          break
        }
      }
    }
    if (base.duration) base.duration = Math.min(caps.maxSeconds, base.duration)
    // + Voice isn't sent to the model: main converts the vocals to the voice after the render (`Song.voiceId` → `voiceStage`).
    // a model picked by hand: its settings from More Options (keys it has) under what the song itself needs; a fixed
    // seed counts up per variation so they still differ
    const recipe = recipes.find((r) => r.id === model.recipeId)
    const chosen = input.model === model.id ? Object.fromEntries(Object.entries(input.settings?.[model.id] ?? {}).filter(([k, v]) => v !== undefined && v !== null && recipe?.params.some((p) => p.key === k))) : {}
    const fixedSeed = typeof chosen.seed === 'number' && chosen.seed >= 0 ? chosen.seed : undefined
    const params = songs.map((_, i) => strip({ ...chosen, ...base, seed: fixedSeed !== undefined ? fixedSeed + i : randomSeed() }))

    // ── Render ──
    // Pinned to the ComfyUI the plan placed the music model on (`run.audio`).
    const pin = <T extends GenRequest>(req: T): T => run.pin(req)
    const jobs = await run.hold(
      'audio',
      async () => {
        const out: (GenJob | undefined)[] = []
        for (const [i, song] of songs.entries()) {
          // Trashed or deleted while it was being written: it isn't rendered.
          const now0 = db.get('songs', song.id)
          if (!now0 || now0.trashedAt) {
            out.push(undefined)
            continue
          }
          try {
            const [job] = await useGen.getState().submit(pin({ recipeId: model.recipeId, params: params[i] as Record<string, unknown>, label: `${sounds ? 'Sound' : 'Song'} · ${title}`, origin: { type: 'music', id: song.id } }))
            // Main's hook may already have finished it (an instant failure): don't move it back.
            const cur = db.get('songs', song.id)
            if (cur?.status === 'done' || cur?.status === 'error') await db.patch('songs', song.id, { jobId: job.id, params: params[i] })
            else await db.patch('songs', song.id, { status: 'rendering', jobId: job.id, params: params[i], updatedAt: Date.now() })
            out.push(job)
          } catch (err) {
            await db.patch('songs', song.id, { status: 'error', error: errorText(err), params: params[i], updatedAt: Date.now() })
            out.push(undefined)
          }
        }
        return out
      },
      (list) => Promise.all(list.map((j) => (j ? waitForJob(j.id).catch(() => undefined) : undefined)))
    )
    if (!jobs.some(Boolean)) throw new Error(db.get('songs', songs[0].id)?.error ?? 'The music model didn’t start.')
    if (opts.normalize) for (const [i, j] of jobs.entries()) if (j) void afterRender(songs[i].id, j.id, (id) => normalizeInto(songs[i].id, id, op === 'remaster' ? `${title} (remastered)` : title))

    // ── Artwork (after the audio when they share a GPU) ──
    if (cover && fmt) {
      coversStarted = true
      const promptText = coverPrompt?.trim() || fallbackCover(fmt, { title, style: styleForSong, description })
      void paintCovers(
        songs.filter((_, i) => jobs[i]),
        { prompt: promptText, fmt, recipe: cover.recipe, model: cover.model, title },
        run
      )
        .catch((err) => console.warn('[music] cover art:', err))
        .finally(() => run.done())
    }
    return songs.map((s) => db.get('songs', s.id) ?? s)
  } catch (err) {
    await fail(err)
    throw err
  } finally {
    if (!coversStarted) run.done()
  }
}

function strip<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')) as T
}

async function paintCovers(songs: Song[], c: { prompt: string; fmt: FormatInfo; recipe: RecipeInfo; model?: string; title: string }, run: FlowRun): Promise<void> {
  if (!songs.length) return
  const negative = negativeFor(c.fmt)
  await run.hold(
    'images',
    async () => {
      const out: GenJob[] = []
      for (const song of songs) {
        const req = await withChoice(sceneImageRequest({ prompt: c.prompt, characters: [], aspect: '1:1', recipeId: c.recipe.id, extraParams: c.model ? { model: c.model } : undefined, negative, formatted: true }), imageChoice('artwork'))
        req.label = `Artwork · ${c.title}`
        req.origin = { type: 'music', id: song.id, sub: 'cover-art' }
        try {
          const [job] = await useGen.getState().submit(run.pin(req))
          await db.patch('songs', song.id, { coverJobId: job.id })
          out.push(job)
        } catch (err) {
          console.warn('[music] cover art:', errorText(err))
        }
      }
      return out
    },
    (jobs) => Promise.all(jobs.map((j) => waitForJob(j.id).catch(() => undefined)))
  )
}

/** Paint (new) artwork for one song — the Artwork action. The text model writes the prompt when there is one. */
export async function paintCoverArt(song: Song, steer?: string, opts: { /** No plan dialogs (agent tools). */ background?: boolean } = {}): Promise<GenJob | undefined> {
  if (isOffline()) throw new Error(NEEDS_PC)
  const intent = [steer, song.style, song.description].filter(Boolean).join(', ')
  let run: FlowRun
  try {
    run = await startMusicFlow(
      { kind: 'music-cover', label: 'Artwork', prompt: intent || song.title, needs: { ...(defaultLlm() ? { text: { purpose: 'creative' as const, context: 2048, prefer: defaultLlm() } } : {}), image: { intent: intent || 'album cover art', count: 1, ...artworkNeed() } } },
      { background: opts.background }
    )
  } catch (err) {
    if (isFlowCanceled(err)) return undefined
    throw err
  }
  try {
    const cover = coverPick(run)
    if (!cover) throw new Error('No image model is available. Start ComfyUI and check Models.')
    const fmt = promptFormat(cover.recipe.id, cover.model)
    const llm = run.llm ?? defaultLlm()
    let prompt: string | undefined
    if (llm) {
      try {
        const n = await run.step('text', () =>
          nameIt({ lyrics: song.lyrics, style: song.style, description: [song.description, steer && `Artwork idea: ${steer}`].filter(Boolean).join('. ') || song.title, sound: song.kind === 'sound', coverGuide: fmt.guide, needTitle: false, llm })
        )
        prompt = n.cover
      } catch (err) {
        console.warn('[music] cover prompt:', err)
      }
    }
    prompt ||= fallbackCover(fmt, { title: song.title, style: [steer, song.style].filter(Boolean).join(', '), description: song.description })
    const req = await withChoice(sceneImageRequest({ prompt, characters: [], aspect: '1:1', recipeId: cover.recipe.id, extraParams: cover.model ? { model: cover.model } : undefined, negative: negativeFor(fmt), formatted: true }), imageChoice('artwork'))
    req.label = `Artwork · ${song.title}`
    req.origin = { type: 'music', id: song.id, sub: 'cover-art' }
    const [job] = await run.hold(
      'images',
      () => useGen.getState().submit(run.pin(req)),
      (j) => (j[0] ? waitForJob(j[0].id) : undefined)
    )
    if (job) await db.patch('songs', song.id, { coverJobId: job.id })
    return job
  } finally {
    run.done()
  }
}

/** After a song's render is in (and main attached it), run `fn` with the output asset. */
/**
 * Make a song that failed again, in place: the same settings and seed it was sent with (`song.params`) as its new take
 * (main's hooks follow `Song.jobId`), evened out afterwards like its first take would have been (Remaster / Add
 * Instrumental). A song that failed before it was sent (its words never came) is made again from what was asked
 * (`song.input`) and the failed one goes.
 */
export async function retrySong(songId: ID): Promise<void> {
  if (isOffline()) throw new Error(NEEDS_PC)
  const song = db.get('songs', songId) ?? (await loadSong(songId))
  if (!song) throw new Error('That song is gone')
  if (song.params && song.recipeId) {
    const recipeId = song.recipeId
    const run = await startMusicFlow({ kind: 'music-create', label: 'Try again', prompt: song.style || song.title || 'a song', needs: { audio: { recipeId, count: 1 } } }, { background: true })
    try {
      const [job] = await run.step('audio', () => useGen.getState().submit(run.pin({ recipeId, params: song.params as Record<string, unknown>, label: `${song.kind === 'sound' ? 'Sound' : 'Song'} · ${song.title}`, origin: { type: 'music', id: song.id } })))
      // Main's hook may already have moved it on (an instant failure): only a song still failed is set rendering.
      await db.update('songs', song.id, (cur) => (cur.status === 'error' ? { ...cur, status: 'rendering', jobId: job.id, error: undefined, updatedAt: Date.now() } : { ...cur, jobId: job.id }))
      if (song.op === 'remaster' || song.op === 'add-instrumental') void afterRender(song.id, job.id, (id) => normalizeInto(song.id, id, song.op === 'remaster' ? `${song.title} (remastered)` : song.title))
    } finally {
      run.done()
    }
    return
  }
  if (!song.input) throw new Error('There’s nothing to make it from — try Reuse Prompt.')
  await createSongs({ mode: 'advanced', ...song.input, count: 1 } as MusicCreateInput, { op: song.op, parentIds: song.parentIds, coverAssetId: song.coverAssetId, background: true })
  await db.remove('songs', song.id, { forever: true })
}

async function afterRender(songId: ID, jobId: ID, fn: (assetId: ID) => Promise<void>): Promise<void> {
  const job = await waitForJob(jobId).catch(() => undefined)
  const out = job?.status === 'done' ? job.outputs[0] : undefined
  if (!out) return
  for (let i = 0; i < 40; i++) {
    const s = (await invoke('db:get', 'songs', songId).catch(() => null)) as Song | null
    if (!s || s.assetId === out || s.status === 'done') break
    await new Promise((r) => setTimeout(r, 500))
  }
  await fn(out).catch((err) => console.warn('[music] after render:', err))
}

async function normalizeInto(songId: ID, assetId: ID, title: string): Promise<void> {
  const a = await invoke('music:edit', { op: 'normalize', assetId, lufs: -14 }, { name: title, songId })
  // Only over the render it evened out (a + Voice result that landed first is already evened out in main).
  await db.update('songs', songId, (cur) => (cur.assetId === assetId ? { ...cur, assetId: a.id, duration: a.duration ?? cur.duration, updatedAt: Date.now() } : cur))
}
