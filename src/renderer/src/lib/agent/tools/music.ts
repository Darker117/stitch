// App tools: music — the music studio from a conversation. compose_song runs Music → Create's own `createSongs` (one
// Song per variation, rendered with origin `{ type: 'music', id }` so main finishes them even with the studio closed);
// song_action runs the Remix / Edit actions that need no dialog (quick ffmpeg edits, AI reworks, stems, MIDI, a
// singing voice, artwork); the rest plays, likes, renames, trashes and collects songs like the library does. The music
// code loads on first use (it's the music studio's own chunk).
import { nanoid } from 'nanoid'
import { AudioLines, FolderPlus, Heart, ListMusic, Music, Music2, Pause, PencilLine, Play, Trash2, Wand } from 'lucide-react'
import type { AppToolResult } from '@shared/agents'
import { MUSIC_MODELS, type MusicCreateInput, type MusicEditRequest, type MusicModelId, type MusicVoice, type Song, type SongOp, type StemOptions } from '@shared/music'
import type { ID } from '@shared/types'
import type { CreateOptions } from '@/features/music/engine/create'
import { errorText, invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { waitForJob } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { bool, fail, list, num, ok, shouldWait, str, WAIT_PARAM } from '../helpers'
import { navigateApp } from '../app-nav'
import type { AppTool, AppToolContext } from '../types'
import { ago, clip, need, recipesNow } from './media-util'

// ─── The music studio's code, loaded on first use ────────────────────────────

const load = () =>
  Promise.all([
    import('@/features/music/engine/create'),
    import('@/features/music/engine/songs'),
    import('@/features/music/engine/actions'),
    import('@/features/music/engine/dialogs/common'),
    import('@/features/music/engine/tools'),
    import('@/features/music/library/ops'),
    import('@/features/music/player/store')
  ]).then(([create, songs, actions, common, tools, ops, player]) => ({ create, songs, actions, common, tools, ops, player }))

let loaded: ReturnType<typeof load> | undefined
const studio = (): ReturnType<typeof load> => (loaded ??= load())

// ─── Songs ───────────────────────────────────────────────────────────────────

const MODEL_IDS = ['auto', ...MUSIC_MODELS.map((m) => m.id)] as MusicModelId[]

function songLine(s: Song, ctx?: AppToolContext): Record<string, unknown> {
  return {
    id: s.id,
    title: s.title,
    status: s.status,
    ...(s.kind !== 'song' ? { kind: s.kind } : {}),
    ...(s.duration ? { seconds: Math.round(s.duration) } : {}),
    ...(ctx?.voice ? {} : { style: clip(s.style, 90) }),
    ...(s.liked ? { liked: true } : {}),
    ...(s.op && s.op !== 'create' ? { made: s.op } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.voiceStage && s.voiceStage !== 'done' ? { voice: s.voiceStage } : {}),
    ...(s.trashedAt ? { trashed: true } : {})
  }
}

async function songById(id: unknown): Promise<Song | undefined> {
  if (typeof id !== 'string' || !id) return undefined
  return db.get('songs', id) ?? ((await invoke('db:get', 'songs', id).catch(() => null)) as Song | null) ?? undefined
}

/** A song by id, else by (partial) title — newest first. */
async function findSong(v: unknown): Promise<Song | undefined> {
  const byId = await songById(v)
  if (byId) return byId
  const want = str(v).toLowerCase().trim()
  if (!want) return undefined
  const all = db.all('songs').filter((s) => !s.trashedAt).sort((a, b) => b.createdAt - a.createdAt)
  return all.find((s) => s.title.toLowerCase() === want) ?? all.find((s) => s.title.toLowerCase().includes(want))
}

async function findSongs(ids: unknown): Promise<{ songs: Song[]; unknown: string[] }> {
  // Free radio's tracks the library doesn't keep yet (ids aud-…) become songs first.
  if (list(ids).some((id) => id.startsWith('aud-'))) await import('@/features/music/library/ops').then((o) => o.keepWebSongs(list(ids)))
  const songs: Song[] = []
  const unknown: string[] = []
  for (const id of list(ids)) {
    const s = await findSong(id)
    if (s && !songs.includes(s)) songs.push(s)
    else if (!s) unknown.push(id)
  }
  return { songs, unknown }
}

/** A singing voice (Music → Library → Voices) by id or name. */
function findSingingVoice(v: unknown): MusicVoice | undefined {
  const want = str(v).toLowerCase().trim()
  if (!want) return undefined
  const all = db.all('musicVoices')
  return all.find((x) => x.id === str(v) || x.name.toLowerCase() === want) ?? all.find((x) => x.name.toLowerCase().includes(want))
}

/** The song once main's job hook has settled it (done / error), polled briefly. */
async function settled(id: ID): Promise<Song | undefined> {
  for (let i = 0; i < 40; i++) {
    const s = (await invoke('db:get', 'songs', id).catch(() => null)) as Song | null
    if (!s || s.status === 'done' || s.status === 'error') return s ?? undefined
    await new Promise((r) => setTimeout(r, 500))
  }
  return songById(id)
}

/** The result of anything that renders songs: at once (rendering) or once they're in. */
async function songsResult(songs: Song[], ctx: AppToolContext, wait: boolean, extra: Record<string, unknown> = {}): Promise<AppToolResult> {
  const jobIds = songs.map((s) => s.jobId).filter((x): x is ID => !!x)
  if (jobIds.length) ctx.onJobs?.(jobIds)
  if (!songs.length) return fail('Nothing was started.')
  if (!wait) return ok({ status: 'rendering', songs: songs.map((s) => songLine(s, ctx)), note: 'Songs render in the music studio; wait_for_jobs with these jobs, or list_songs, shows when they’re done.', jobs: jobIds, ...extra }, { jobIds })
  await Promise.all(jobIds.map((id) => waitForJob(id).catch(() => undefined)))
  const final = (await Promise.all(songs.map((s) => settled(s.id)))).filter((s): s is Song => !!s)
  const assets = final.flatMap((s) => (s.status === 'done' && s.assetId ? [s.assetId] : []))
  if (!assets.length) return { ...fail(final[0]?.error ?? 'The songs didn’t render.', { songs: final.map((s) => songLine(s, ctx)) }), jobIds }
  const converting = final.some((s) => s.voiceId && s.voiceStage !== 'done' && s.voiceStage !== 'error')
  return ok({ songs: final.map((s) => songLine(s, ctx)), ...(converting ? { note: 'The singing voice is still being applied — the song updates when it’s done.' } : {}), ...extra }, { jobIds, assets })
}

/** Stems / MIDI / singing voice tools: installed, or what installing costs (never installed without the user's go). */
async function toolReady(tool: 'stems' | 'midi' | 'voice', install: boolean): Promise<string | undefined> {
  const s = await invoke('music:toolsStatus').catch(() => undefined)
  if (!s || (s[tool] === 'ready' && s.runtime === 'ready') || install) return undefined
  const bytes = tool === 'stems' ? s.stemsBytes : tool === 'midi' ? s.midiBytes : s.voiceBytes
  const size = bytes ? ` (about ${Math.round(bytes / 1024 ** 2)} MB${s.runtime !== 'ready' ? ' plus the voice engine runtime' : ''})` : ''
  const what = tool === 'stems' ? 'The stem splitter' : tool === 'midi' ? 'The MIDI transcriber' : 'The singing voice tool'
  return `${what} isn’t installed yet${size}. Ask the user; if they agree, call again with install: true.`
}

// ─── Create ──────────────────────────────────────────────────────────────────

async function createAndReport(input: MusicCreateInput, opts: CreateOptions, ctx: AppToolContext, wait: boolean, extra: Record<string, unknown> = {}): Promise<AppToolResult> {
  const [m] = await Promise.all([studio(), recipesNow()])
  const check = m.create.checkCreate(input)
  if (!check.ok) return fail(check.reason ?? 'It can’t start.', check.install ? { hint: 'The model isn’t installed — the user can get it from the model picker in Music → Create.' } : {})
  const songs = await m.create.createSongs(input, { ...opts, background: true })
  if (!songs.length) return fail('It was cancelled.')
  return songsResult(songs, ctx, wait, { model: check.resolved.model.label, ...(check.notes.length ? { notes: check.notes } : {}), ...extra })
}

const composeSong: AppTool = {
  spec: {
    name: 'compose_song',
    group: 'music',
    core: true,
    generative: true,
    description:
      'Make songs (or sounds) like Music → Create. Give `idea` and the text model writes title, style and lyrics; or give `style` and/or `lyrics` yourself. kind sound = effects, loops, one-shots. Makes 2 variations unless `variations` says otherwise.',
    parameters: {
      type: 'object',
      properties: {
        idea: { type: 'string', description: 'What the song (or sound) is about / should feel like.' },
        style: { type: 'string', description: 'Comma-separated genre, mood, instruments, vocal type, tempo words.' },
        lyrics: { type: 'string', description: 'Lyrics with section tags: [Verse] [Chorus] [Bridge] [Outro].' },
        instrumental: { type: 'boolean' },
        title: { type: 'string' },
        kind: { type: 'string', enum: ['song', 'sound'] },
        sound_type: { type: 'string', enum: ['one-shot', 'loop'], description: 'Sounds: a one-shot or a loop.' },
        duration: { type: 'number', description: 'Seconds (default: automatic from the lyrics).' },
        variations: { type: 'integer', minimum: 1, maximum: 4 },
        model: { type: 'string', enum: MODEL_IDS, description: 'Default auto (the best installed model for what’s asked).' },
        vocal_gender: { type: 'string', enum: ['male', 'female'] },
        language: { type: 'string', description: 'ISO code of the lyrics’ language (en, ja…).' },
        bpm: { type: 'number' },
        key: { type: 'string', description: 'e.g. "F# minor".' },
        exclude_styles: { type: 'string' },
        singing_voice: { type: 'string', description: 'A singing voice (list_voices → singing) to sing it in.' },
        max_quality: { type: 'boolean', description: 'The bigger model / more steps (slower).' },
        cover_art: { type: 'boolean', description: 'Also paint artwork (default yes).' },
        ...WAIT_PARAM
      }
    }
  },
  ui: { running: 'Composing', done: 'Composed', icon: Music, detail: 'idea' },
  async run(args, ctx) {
    await need('songs', 'musicVoices', 'musicSpaces', 'playlists', 'assets')
    const idea = str(args.idea).trim()
    const style = str(args.style).trim()
    const lyrics = str(args.lyrics).trim()
    const sound = str(args.kind) === 'sound'
    if (!idea && !style && !lyrics) return fail('Give an idea, or a style and/or lyrics.')
    let voiceId: ID | undefined
    if (str(args.singing_voice).trim()) {
      const v = findSingingVoice(args.singing_voice)
      if (!v) return fail(`No singing voice “${str(args.singing_voice)}”. list_voices shows the singing voices.`)
      const missing = await toolReady('voice', false)
      if (missing) return fail(`${missing.replace(/ Ask the user.*$/, '')} It installs from Music → Library → Voices.`)
      voiceId = v.id
    }
    const mode: MusicCreateInput['mode'] = sound ? 'sounds' : lyrics || (style && !idea) ? 'advanced' : 'simple'
    // Simple: the text model writes the style too — the given style words go in the description it writes from.
    const description = sound ? idea || style : mode === 'simple' && style ? `${idea}. Style: ${style}` : idea || undefined
    const input: MusicCreateInput = {
      mode,
      model: MODEL_IDS.includes(str(args.model) as MusicModelId) ? (str(args.model) as MusicModelId) : 'auto',
      description,
      style: sound || mode === 'simple' ? undefined : style || undefined,
      lyrics: sound ? undefined : lyrics || undefined,
      instrumental: bool(args.instrumental, mode === 'advanced' && !lyrics),
      title: str(args.title).trim() || undefined,
      duration: args.duration !== undefined && Number(args.duration) > 0 ? num(args.duration, 1, 600, 0) : undefined,
      count: Math.round(num(args.variations, 1, 4, 2)),
      vocalGender: args.vocal_gender === 'male' || args.vocal_gender === 'female' ? args.vocal_gender : undefined,
      language: str(args.language).trim() || undefined,
      bpm: sound ? undefined : Number(args.bpm) > 0 ? num(args.bpm, 40, 240, 120) : undefined,
      key: sound ? undefined : str(args.key).trim() || undefined,
      excludeStyles: str(args.exclude_styles).trim() || undefined,
      maxMode: args.max_quality === true || undefined,
      voiceId,
      coverArt: args.cover_art !== false,
      ...(sound ? { sound: { type: args.sound_type === 'loop' ? 'loop' : 'one-shot', bpm: Number(args.bpm) > 0 ? num(args.bpm, 40, 240, 120) : undefined, key: str(args.key).trim() || undefined } } : {})
    }
    return createAndReport(input, {}, ctx, shouldWait(args, ctx))
  }
}

/** The old chat tool: one piece of music or one sound effect. */
const generateAudio: AppTool = {
  spec: {
    name: 'generate_audio',
    group: 'music',
    generative: true,
    description: 'Make one piece of music (a track or instrumental) or one sound effect / ambience. compose_song has every option.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['music', 'sfx'] },
        prompt: { type: 'string', description: 'Genre/mood/instruments for music, or a vivid sound description for sfx.' },
        lyrics: { type: 'string' },
        duration: { type: 'number' },
        ...WAIT_PARAM
      },
      required: ['kind', 'prompt']
    }
  },
  ui: { running: 'Making audio', done: 'Made audio', icon: AudioLines, detail: 'prompt' },
  async run(args, ctx) {
    await need('songs', 'musicSpaces', 'assets')
    const prompt = str(args.prompt).trim()
    if (!prompt) return fail('Describe the music or sound.')
    const lyrics = str(args.lyrics).trim()
    const duration = Number(args.duration) > 0 ? Number(args.duration) : undefined
    const input: MusicCreateInput =
      args.kind === 'sfx'
        ? { mode: 'sounds', model: 'auto', description: prompt, duration, count: 1, coverArt: false, sound: { type: 'one-shot' } }
        : { mode: 'advanced', model: 'auto', style: prompt, lyrics: lyrics || undefined, instrumental: !lyrics, duration, count: 1, coverArt: false }
    return createAndReport(input, {}, ctx, shouldWait(args, ctx))
  }
}

const listSongs: AppTool = {
  spec: {
    name: 'list_songs',
    group: 'music',
    description: 'Songs in the music library, newest first: by words in the title, style or lyrics, liked, kind, workspace or playlist.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        liked: { type: 'boolean' },
        kind: { type: 'string', enum: ['song', 'sound', 'upload', 'stem', 'studio', 'recording'] },
        status: { type: 'string', enum: ['done', 'rendering', 'error'] },
        workspace: { type: 'string', description: 'Workspace name or id.' },
        playlist: { type: 'string', description: 'Playlist name or id ("liked" = liked songs).' },
        trashed: { type: 'boolean', description: 'List the trash instead.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        offset: { type: 'integer', minimum: 0 }
      }
    }
  },
  ui: { running: 'Looking through songs', done: 'Looked through songs', icon: ListMusic, detail: 'query' },
  async run(args, ctx) {
    await need('songs', 'musicSpaces', 'playlists')
    const q = str(args.query).toLowerCase().split(/\s+/).filter(Boolean)
    const byName = <T extends { id: ID; name: string }>(all: T[], v: string): T | undefined => all.find((x) => x.id === v || x.name.toLowerCase() === v.toLowerCase()) ?? all.find((x) => x.name.toLowerCase().includes(v.toLowerCase()))
    const ws = str(args.workspace).trim() ? byName(db.all('musicSpaces'), str(args.workspace).trim()) : undefined
    if (str(args.workspace).trim() && !ws) return fail(`No workspace “${str(args.workspace)}”.`)
    const pl = str(args.playlist).trim() && str(args.playlist).toLowerCase() !== 'liked' ? byName(db.all('playlists'), str(args.playlist).trim()) : undefined
    if (str(args.playlist).trim() && str(args.playlist).toLowerCase() !== 'liked' && !pl) return fail(`No playlist “${str(args.playlist)}”.`)
    const liked = args.liked === true || str(args.playlist).toLowerCase() === 'liked'
    const status = str(args.status)
    const all = db
      .all('songs')
      .filter((s) => (args.trashed === true ? !!s.trashedAt : !s.trashedAt))
      .filter((s) => (!liked || s.liked) && (!args.kind || s.kind === args.kind) && (!ws || s.workspaceId === ws.id) && (!pl || pl.songIds.includes(s.id)))
      .filter((s) => !status || (status === 'rendering' ? s.status === 'queued' || s.status === 'writing' || s.status === 'rendering' : s.status === status))
      .filter((s) => {
        if (!q.length) return true
        const hay = [s.title, s.style, s.lyrics, s.description].join(' ').toLowerCase()
        return q.every((w) => hay.includes(w))
      })
      .sort((a, b) => (pl ? pl.songIds.indexOf(a.id) - pl.songIds.indexOf(b.id) : b.createdAt - a.createdAt))
    const limit = Math.round(num(args.limit, 1, 50, ctx.voice ? 5 : 12))
    const offset = Math.round(num(args.offset, 0, 1e6, 0))
    return ok({
      total: all.length,
      songs: all.slice(offset, offset + limit).map((s) => ({ ...songLine(s, ctx), added: ago(s.createdAt) })),
      ...(all.length > offset + limit ? { more: `${all.length - offset - limit} more — pass offset ${offset + limit}` } : {}),
      ...(!ctx.voice && offset === 0 ? { playlists: db.all('playlists').map((p) => ({ id: p.id, name: p.name, songs: p.songIds.length })) } : {})
    })
  }
}

const getSong: AppTool = {
  spec: {
    name: 'get_song',
    group: 'music',
    description: 'One song in full: lyrics, style, how it was made, its stems, the songs it came from.',
    parameters: { type: 'object', properties: { song_id: { type: 'string', description: 'Song id or title.' } }, required: ['song_id'] }
  },
  ui: { running: 'Reading a song', done: 'Read a song', icon: Music2 },
  async run(args) {
    await need('songs', 'musicSpaces', 'playlists', 'musicVoices')
    const s = await findSong(args.song_id)
    if (!s) return fail(`No song “${str(args.song_id)}”. list_songs finds them.`)
    return ok(
      {
        ...songLine(s),
        style: s.style || undefined,
        excluded: s.excludeStyles,
        lyrics: s.instrumental ? 'instrumental' : clip(s.lyrics?.replace(/\n/g, ' / '), 3000),
        description: s.description,
        model: s.model,
        bpm: s.bpm,
        key: s.key,
        made: new Date(s.createdAt).toISOString(),
        from: s.parentIds?.map((id) => ({ id, title: db.get('songs', id)?.title })),
        stems: s.stems?.map((x) => ({ label: x.label, assetId: x.assetId, songId: x.songId })),
        singingVoice: s.voiceId ? (db.get('musicVoices', s.voiceId)?.name ?? s.voiceId) : undefined,
        workspace: s.workspaceId ? db.get('musicSpaces', s.workspaceId)?.name : undefined,
        playlists: db.all('playlists').filter((p) => p.songIds.includes(s.id)).map((p) => p.name),
        plays: s.plays,
        audioAsset: s.assetId,
        artwork: s.coverAssetId
      },
      { assets: s.assetId ? [s.assetId] : undefined }
    )
  }
}

// ─── Song actions ────────────────────────────────────────────────────────────

const ACTIONS = [
  'cover',
  'extend',
  'replace-section',
  'add-vocal',
  'add-instrumental',
  'remaster',
  'sample',
  'mashup',
  'crop',
  'remove-section',
  'reverse',
  'adjust-speed',
  'fade-in',
  'fade-out',
  'get-stems',
  'get-midi',
  'make-voice',
  'sing-in-voice',
  'cover-art',
  'try-again',
  'open-in-studio'
] as const
type Action = (typeof ACTIONS)[number]

const QUICK: Partial<Record<Action, true>> = { crop: true, 'remove-section': true, reverse: true, 'adjust-speed': true, 'fade-in': true, 'fade-out': true }

/** The loudest `len` seconds of a clip (the singing voice's sample), as the voice dialog picks it. */
async function bestWindow(assetId: ID, total: number, len: number): Promise<{ start: number; end: number }> {
  if (total <= len + 1) return { start: 0, end: total }
  const points = 400
  const peaks = await invoke('music:peaks', assetId, points).catch(() => null)
  if (!peaks?.length) return { start: Math.max(0, total * 0.25), end: Math.min(total, total * 0.25 + len) }
  const w = Math.max(1, Math.round((len / total) * peaks.length))
  let sum = peaks.slice(0, w).reduce((a, b) => a + b, 0)
  let best = sum
  let at = 0
  for (let i = w; i < peaks.length; i++) {
    sum += peaks[i] - peaks[i - w]
    if (sum > best) [best, at] = [sum, i - w + 1]
  }
  const start = (at / peaks.length) * total
  return { start: Math.round(start * 10) / 10, end: Math.round(Math.min(total, start + len) * 10) / 10 }
}

const songAction: AppTool = {
  spec: {
    name: 'song_action',
    group: 'music',
    generative: true,
    description:
      'Change or reuse a song (each result is a new song; the original stays). Quick edits: crop, remove-section (start, end), reverse, adjust-speed (rate), fade-in / fade-out (seconds). AI: cover (new style/lyrics), extend (from `start`, new lyrics), replace-section (start, end, lyrics), add-vocal (lyrics), add-instrumental, remaster, sample (start, end → a new song around it), mashup (with_song_id). Also get-stems, get-midi, make-voice (a singing voice from its vocals), sing-in-voice (its vocals sung again in one of the user’s voices — `voice`, optional `semitones`; the music stays), cover-art (new artwork), open-in-studio, try-again (a song that failed, made again with the same settings).',
    parameters: {
      type: 'object',
      properties: {
        song_id: { type: 'string', description: 'Song id or title.' },
        action: { type: 'string', enum: [...ACTIONS] },
        start: { type: 'number', description: 'Seconds.' },
        end: { type: 'number', description: 'Seconds.' },
        seconds: { type: 'number', description: 'Fade length, or how many seconds an extension adds.' },
        rate: { type: 'number', minimum: 0.5, maximum: 2, description: 'adjust-speed: 0.5–2.' },
        keep_pitch: { type: 'boolean', description: 'adjust-speed: keep the pitch (default yes).' },
        style: { type: 'string' },
        lyrics: { type: 'string' },
        strength: { type: 'number', minimum: 0, maximum: 100, description: 'How much of the original to keep (AI actions).' },
        cover_mode: { type: 'string', enum: ['full', 'melody'], description: 'cover: keep the arrangement (full) or the tune (melody, needs lyrics).' },
        vocal_gender: { type: 'string', enum: ['male', 'female'] },
        with_song_id: { type: 'string', description: 'mashup: the other song.' },
        split: { type: 'string', enum: ['2', '4', '6', 'full'], description: 'get-stems: 2 = vocals + instrumental, 4, 6, full (default 4).' },
        idea: { type: 'string', description: 'cover-art: what the artwork should show.' },
        name: { type: 'string', description: 'make-voice: the voice’s name.' },
        voice: { type: 'string', description: 'sing-in-voice: the singing voice (name or id — list_voices).' },
        semitones: { type: 'number', minimum: -12, maximum: 12, description: 'sing-in-voice: shift the voice (default: picked to fit).' },
        variations: { type: 'integer', minimum: 1, maximum: 3, description: 'AI actions (default 2).' },
        install: { type: 'boolean', description: 'Install the stem / MIDI tool if needed (only after the user agreed).' },
        ...WAIT_PARAM
      },
      required: ['song_id', 'action']
    }
  },
  // The quick ffmpeg edits, MIDI and opening it in the Studio aren't renders.
  generativeCall: (a) => !(QUICK[a.action as Action] || a.action === 'get-midi' || a.action === 'open-in-studio'),
  ui: { running: 'Working on a song', done: 'Worked on a song', icon: Wand, detail: 'action' },
  async run(args, ctx) {
    await need('songs', 'musicSpaces', 'musicVoices', 'playlists', 'assets')
    const action = ACTIONS.find((a) => a === args.action)
    if (!action) return fail(`Unknown action. One of: ${ACTIONS.join(', ')}.`)
    const song = await findSong(args.song_id)
    if (!song) return fail(`No song “${str(args.song_id)}”. list_songs finds them.`)
    const [m] = await Promise.all([studio(), recipesNow()])
    const state = m.actions.songActionState(action, song)
    if (!state.enabled) return fail(state.reason ?? 'Not available for this song.')
    const wait = shouldWait(args, ctx)
    const secs = m.songs.songSeconds(song)
    const assetId = song.assetId!
    const count = Math.round(num(args.variations, 1, 3, 2))
    const strength = args.strength !== undefined ? num(args.strength, 0, 100, 50) : undefined
    const has = (k: string): boolean => args[k] !== undefined && args[k] !== null && args[k] !== ''
    const range = (): { start: number; end: number } | string => {
      if (!has('start') || !has('end')) return 'Give start and end (seconds).'
      const start = num(args.start, 0, secs || 1e6, 0)
      const end = num(args.end, 0, secs || 1e6, secs)
      return end - start < 0.2 ? 'The range is empty — end must be after start.' : { start, end }
    }
    const keep = { parentIds: [song.id], coverAssetId: song.coverAssetId }

    if (action === 'try-again') {
      await m.create.retrySong(song.id)
      return ok({ trying_again: song.title, note: 'Made again with the same settings; it renders like a new song.' })
    }
    if (action === 'sing-in-voice') {
      const voice = findSingingVoice(args.voice)
      if (!voice) return fail(str(args.voice) ? `No singing voice “${str(args.voice)}”. list_voices shows the singing voices.` : 'Say which voice (`voice`: a singing voice’s name or id — list_voices).')
      const missing = await toolReady('voice', false)
      if (missing) return fail(`${missing.replace(/ Ask the user.*$/, '')} It installs from Music → Library → Voices.`)
      await invoke('music:applyVoice', song.id, { voiceId: voice.id, ...(typeof args.semitones === 'number' ? { semitones: Math.round(args.semitones) } : {}) })
      return ok({ singing: song.title, voice: voice.name, note: 'Its vocals are converted in the background (a few minutes); the song changes over by itself.' })
    }

    // Quick edits (ffmpeg): a new song at once.
    if (QUICK[action]) {
      let req: MusicEditRequest
      let op: SongOp
      let suffix: string | undefined
      if (action === 'crop' || action === 'remove-section') {
        const r = range()
        if (typeof r === 'string') return fail(r)
        req = action === 'crop' ? { op: 'crop', assetId, ...r } : { op: 'remove', assetId, ...r, crossfade: 0.08 }
        op = action
      } else if (action === 'reverse') {
        req = { op: 'reverse', assetId }
        op = 'reverse'
      } else if (action === 'adjust-speed') {
        if (!has('rate')) return fail('Give the rate (0.5–2, e.g. 1.1 = 10% faster).')
        const rate = Math.round(num(args.rate, 0.5, 2, 1) * 100) / 100
        const keepPitch = args.keep_pitch !== false
        req = { op: 'speed', assetId, rate, keepPitch }
        op = 'speed'
        suffix = `${rate}×${keepPitch ? '' : ' pitch'}`
      } else {
        const fade = action === 'fade-in' ? 'fade-in' : 'fade-out'
        req = { op: fade, assetId, seconds: num(args.seconds, 0.5, Math.max(1, Math.min(30, Math.floor(secs / 2))), fade === 'fade-in' ? 3 : 6) }
        op = fade
      }
      const made = await m.songs.editSong(song, req, op, { suffix, quiet: true })
      if (!made) {
        const failed = db.all('songs').filter((s) => s.parentIds?.includes(song.id) && s.op === op && s.status === 'error').sort((a, b) => b.createdAt - a.createdAt)[0]
        return fail(failed?.error ?? 'The edit didn’t work.')
      }
      return ok({ song: songLine(made, ctx) }, { assets: made.assetId ? [made.assetId] : undefined })
    }

    switch (action) {
      case 'cover': {
        const lyrics = has('lyrics') ? str(args.lyrics) : song.instrumental ? '' : (song.lyrics ?? '')
        const mode = args.cover_mode === 'melody' ? 'melody' : 'full'
        const input = m.common.inputFrom(song, {
          style: str(args.style).trim() || song.style,
          lyrics,
          instrumental: !lyrics.trim(),
          vocalGender: args.vocal_gender === 'male' || args.vocal_gender === 'female' ? args.vocal_gender : undefined,
          count,
          audio: { assetId, songId: song.id, use: 'cover', coverMode: mode, strength: strength ?? m.create.DEFAULT_STRENGTH.cover }
        })
        return createAndReport(input, { op: 'cover', ...keep }, ctx, wait)
      }
      case 'extend': {
        const at = has('start') ? num(args.start, 0, secs, secs) : await import('@/features/music/components/Waveform').then((w) => w.audibleEnd(assetId, secs)).catch(() => secs)
        const lyrics = str(args.lyrics).trim()
        const input = m.common.inputFrom(song, { lyrics, style: str(args.style).trim() || song.style, instrumental: !lyrics, duration: has('seconds') ? num(args.seconds, 5, 180, 30) : undefined, count, audio: { assetId, songId: song.id, use: 'extend', start: at } })
        return createAndReport(input, { op: 'extend', ...keep }, ctx, wait, { from: `${Math.round(at * 10) / 10}s` })
      }
      case 'replace-section': {
        const r = range()
        if (typeof r === 'string') return fail(r)
        const lyrics = has('lyrics') ? str(args.lyrics) : (song.lyrics ?? '')
        const input = m.common.inputFrom(song, { lyrics, style: str(args.style).trim() || song.style, instrumental: !!song.instrumental && !lyrics.trim(), count, audio: { assetId, songId: song.id, use: 'replace', ...r } })
        return createAndReport(input, { op: 'replace-section', ...keep }, ctx, wait)
      }
      case 'add-vocal': {
        const lyrics = str(args.lyrics).trim()
        if (!lyrics) return fail('Give the lyrics to sing over it.')
        const input = m.common.inputFrom(song, {
          title: song.title.replace(/\s*[([]\s*(instrumental|inst\.?)\s*[)\]]\s*$/i, '') || song.title,
          lyrics,
          style: str(args.style).trim() || song.style.replace(/,?\s*instrumental\b/gi, '').trim(),
          instrumental: false,
          vocalGender: args.vocal_gender === 'male' || args.vocal_gender === 'female' ? args.vocal_gender : undefined,
          count,
          audio: { assetId, songId: song.id, use: 'add-vocal', strength: strength ?? m.create.DEFAULT_STRENGTH['add-vocal'] }
        })
        return createAndReport(input, { op: 'add-vocal', ...keep }, ctx, wait)
      }
      case 'remaster': {
        const input = m.common.inputFrom(song, { maxMode: true, count, title: song.title, audio: { assetId, songId: song.id, use: 'remaster', strength: strength ?? m.create.DEFAULT_STRENGTH.remaster } })
        return createAndReport(input, { op: 'remaster', ...keep, normalize: true }, ctx, wait)
      }
      case 'sample': {
        const r = has('start') || has('end') ? range() : { start: 0, end: Math.min(secs || 20, 20) }
        if (typeof r === 'string') return fail(r)
        const lyrics = str(args.lyrics).trim()
        const input: MusicCreateInput = { mode: 'advanced', model: 'auto', style: str(args.style).trim() || undefined, lyrics: lyrics || undefined, instrumental: !lyrics, workspaceId: song.workspaceId, count, coverArt: true, audio: { assetId, songId: song.id, use: 'sample', ...r } }
        return createAndReport(input, { op: 'sample', parentIds: [song.id] }, ctx, wait)
      }
      case 'mashup': {
        const other = await findSong(args.with_song_id)
        if (!other) return fail('Give the other song (with_song_id).')
        if (other.id === song.id || other.status !== 'done' || !other.assetId || other.kind === 'sound') return fail(`“${other.title}” can’t be mashed up (${other.kind === 'sound' ? 'it’s a sound' : other.id === song.id ? 'it’s the same song' : 'it has no audio yet'}).`)
        const style = [...new Set([...song.style.split(','), ...other.style.split(',')].map((t) => t.trim()).filter(Boolean))].slice(0, 12).join(', ')
        const input: MusicCreateInput = {
          mode: 'advanced',
          model: 'auto',
          title: `${song.title} × ${other.title}`,
          style: str(args.style).trim() || style,
          lyrics: song.instrumental ? (other.instrumental ? '' : other.lyrics) : song.lyrics,
          instrumental: !!song.instrumental && !!other.instrumental,
          workspaceId: song.workspaceId,
          count,
          coverArt: true,
          audio: { assetId, songId: song.id, use: 'mashup', withAssetId: other.assetId, withSongId: other.id, strength: strength ?? m.create.DEFAULT_STRENGTH.mashup }
        }
        return createAndReport(input, { op: 'mashup', parentIds: [song.id, other.id] }, ctx, wait)
      }
      case 'add-instrumental': {
        const vocals = m.tools.vocalsStem(song)
        if (!vocals) {
          const missing = await toolReady('stems', args.install === true)
          if (missing) return fail(`It splits the vocals out first. ${missing}`)
        }
        const go = async (): Promise<AppToolResult> => {
          const v = await m.tools.ensureVocals(song)
          const input = m.common.inputFrom(song, { style: str(args.style).trim() || song.style, lyrics: song.lyrics ?? '', instrumental: false, count, audio: { assetId: v.assetId, songId: song.id, use: 'add-instrumental', strength: strength ?? m.create.DEFAULT_STRENGTH['add-instrumental'] } })
          return createAndReport(input, { op: 'add-instrumental', ...keep, normalize: true }, ctx, wait)
        }
        if (vocals || wait) return go()
        void go().catch((err) => toast.error('Add Instrumental didn’t start', errorText(err)))
        return ok({ status: 'splitting the vocals out, then rendering the new backing', note: 'The new song shows up in the music library when it’s done.' })
      }
      case 'get-stems':
      case 'get-midi': {
        const tool = action === 'get-stems' ? 'stems' : 'midi'
        const missing = await toolReady(tool, args.install === true)
        if (missing) return fail(missing)
        const split: StemOptions['split'] = args.split === 'full' ? 'full' : args.split === '2' ? 2 : args.split === '6' ? 6 : 4
        const run = tool === 'stems' ? await invoke('music:stems', assetId, { split, songId: song.id }) : await invoke('music:midi', assetId, { songId: song.id })
        if (!wait) return ok({ status: tool === 'stems' ? 'splitting' : 'transcribing', run: run.id, note: 'The song gets its stems / MIDI when it’s done.' })
        const done = await m.tools.waitForRun(run.id)
        if (tool === 'midi') return ok({ midi: done.midiPath })
        const stems = done.stems ?? []
        return ok({ stems: stems.map((x) => ({ label: x.label, assetId: x.assetId, songId: x.songId })) }, { assets: stems.map((x) => x.assetId) })
      }
      case 'make-voice': {
        const split = !m.tools.vocalsStem(song)
        if (split) {
          const missing = await toolReady('stems', args.install === true)
          if (missing) return fail(`It splits the vocals out first. ${missing}`)
        }
        const name = str(args.name).trim() || `${song.title} voice`
        // The clearest 30 seconds of the vocals, as the Voice dialog keeps them.
        const make = async (): Promise<MusicVoice> => {
          const vocals = await m.tools.ensureVocals(song)
          const total = db.get('assets', vocals.assetId)?.duration ?? song.duration ?? 0
          const win = await bestWindow(vocals.assetId, total, 30)
          const sample = total > 32 ? await invoke('music:edit', { op: 'crop', assetId: vocals.assetId, start: win.start, end: win.end }, { name: `${song.title} — voice sample`, songId: song.id }) : undefined
          const now = Date.now()
          const v: MusicVoice = { id: nanoid(10), name, sampleAssetId: sample?.id ?? vocals.assetId, imageAssetId: song.coverAssetId, songId: song.id, createdAt: now, updatedAt: now }
          await db.put('musicVoices', v)
          return v
        }
        if (split && !wait) {
          void make().then(
            (v) => toast.success('Voice created', v.name),
            (err) => toast.error('Couldn’t make the voice', errorText(err))
          )
          return ok({ status: 'splitting the vocals out first', note: `“${name}” shows up under the singing voices when it’s done.` })
        }
        const v = await make()
        return ok({ singingVoice: { id: v.id, name: v.name }, note: 'Use it with compose_song singing_voice.' }, { assets: [v.sampleAssetId] })
      }
      case 'cover-art': {
        const job = await m.create.paintCoverArt(song, str(args.idea).trim() || undefined, { background: true })
        if (!job) return fail('It was cancelled.')
        ctx.onJobs?.([job.id])
        if (!wait) return ok({ status: 'painting', jobs: [job.id] }, { jobIds: [job.id] })
        const done = await waitForJob(job.id)
        if (done.status !== 'done' || !done.outputs[0]) return { ...fail(done.error ?? 'The artwork didn’t render.'), jobIds: [job.id] }
        return ok({ artwork: done.outputs[0], song: song.title }, { jobIds: [job.id], assets: [done.outputs[0]] })
      }
      case 'open-in-studio': {
        const id = await import('@/features/music/daw/open').then((d) => d.openSongInStudio(song.id))
        navigateApp(`/studio/music/project/${id}`)
        return ok({ opened: 'the multitrack Studio', project: id })
      }
    }
    return fail('Not available.')
  }
}

// ─── Player & library ────────────────────────────────────────────────────────

const playSong: AppTool = {
  spec: {
    name: 'play_song',
    group: 'music',
    core: true,
    description: 'Play songs from the music library (the first now, the rest queued), or a song radio of songs like it. Without a song it resumes the player.',
    parameters: {
      type: 'object',
      properties: {
        song_id: { type: 'string', description: 'Song id or title.' },
        song_ids: { type: 'array', items: { type: 'string' }, description: 'Several, in order.' },
        radio: { type: 'boolean', description: 'Keep playing songs like it.' },
        show: { type: 'boolean', description: 'Open the song’s page in the music studio.' }
      }
    }
  },
  ui: { running: 'Starting music', done: 'Playing', icon: Play, detail: 'song_id' },
  async run(args) {
    await need('songs', 'assets')
    const m = await studio()
    const p = m.player.usePlayer.getState()
    const { songs, unknown } = await findSongs([...list(args.song_ids), ...list(args.song_id)])
    if (!songs.length) {
      if (unknown.length) return fail(`No song “${unknown[0]}”. list_songs finds them.`)
      if (!p.queue.length) return fail('Nothing to resume — name a song.')
      if (!p.playing) p.resume()
      return ok({ playing: db.get('songs', p.queue[p.index])?.title ?? 'the queue' })
    }
    const playable = songs.filter((s) => s.status === 'done' && s.assetId && !s.trashedAt)
    if (!playable.length) return fail(`“${songs[0].title}” has no audio yet (${songs[0].status}).`)
    const first = playable[0]
    const current = p.queue[p.index]
    if (args.radio === true) p.startRadio(first.id)
    else if (!(current === first.id && p.playing && playable.length === 1)) p.play(playable.map((s) => s.id), 0)
    if (args.show === true) navigateApp(`/studio/music/song/${first.id}`)
    return ok({ playing: first.title, ...(playable.length > 1 ? { queued: playable.slice(1).map((s) => s.title) } : {}), ...(args.radio === true ? { radio: true } : {}), ...(unknown.length ? { notFound: unknown } : {}) })
  }
}

const pauseMusic: AppTool = {
  spec: { name: 'pause_music', group: 'music', description: 'Pause the music player.', parameters: { type: 'object', properties: {} } },
  ui: { running: 'Pausing', done: 'Paused', icon: Pause },
  async run() {
    const m = await studio()
    const p = m.player.usePlayer.getState()
    if (!p.playing) return ok({ note: 'Nothing is playing.' })
    p.pause()
    return ok({ paused: db.get('songs', p.queue[p.index])?.title })
  }
}

const likeSong: AppTool = {
  spec: {
    name: 'like_song',
    group: 'music',
    description: 'Like songs (they join Liked songs and shape "My Taste"), or unlike them with like: false.',
    parameters: { type: 'object', properties: { song_ids: { type: 'array', items: { type: 'string' } }, like: { type: 'boolean' } }, required: ['song_ids'] }
  },
  ui: { running: 'Liking', done: 'Liked', icon: Heart },
  async run(args) {
    await need('songs')
    const m = await studio()
    const { songs, unknown } = await findSongs(args.song_ids)
    if (!songs.length) return fail(unknown.length ? `No song “${unknown[0]}”.` : 'Name the songs.')
    const like = args.like !== false
    await Promise.all(songs.map((s) => m.ops.patchSong(s.id, { liked: like, ...(like ? { disliked: false } : {}) })))
    return ok({ [like ? 'liked' : 'unliked']: songs.map((s) => s.title), ...(unknown.length ? { notFound: unknown } : {}) })
  }
}

const renameSong: AppTool = {
  spec: {
    name: 'rename_song',
    group: 'music',
    description: 'Rename a song.',
    parameters: { type: 'object', properties: { song_id: { type: 'string' }, title: { type: 'string' } }, required: ['song_id', 'title'] }
  },
  ui: { running: 'Renaming a song', done: 'Renamed a song', icon: PencilLine, detail: 'title' },
  async run(args) {
    await need('songs')
    const s = await findSong(args.song_id)
    if (!s) return fail(`No song “${str(args.song_id)}”.`)
    const title = str(args.title).replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!title) return fail('Give a title.')
    const m = await studio()
    await m.ops.patchSong(s.id, { title })
    return ok({ id: s.id, was: s.title, title })
  }
}

const deleteSongs: AppTool = {
  spec: {
    name: 'delete_songs',
    group: 'music',
    destructive: true,
    description: 'Move songs to the trash (Library → Trash restores them). forever: delete them for good; delete_files also deletes their audio and artwork files.',
    parameters: {
      type: 'object',
      properties: { song_ids: { type: 'array', items: { type: 'string' }, description: 'Song ids (list_songs).' }, forever: { type: 'boolean' }, delete_files: { type: 'boolean' } },
      required: ['song_ids']
    }
  },
  ui: { running: 'Deleting songs', done: 'Deleted songs', icon: Trash2 },
  async run(args) {
    await need('songs', 'playlists')
    const m = await studio()
    const ids = list(args.song_ids)
    const songs = (await Promise.all(ids.map(songById))).filter((s): s is Song => !!s)
    const unknown = ids.filter((id) => !songs.some((s) => s.id === id))
    if (!songs.length) return fail(unknown.length ? `No songs ${unknown.join(', ')} (use song ids from list_songs).` : 'Name the songs.')
    if (args.forever === true) {
      await m.ops.deleteSongsForever(songs.map((s) => s.id), args.delete_files === true)
      return ok({ deletedForever: songs.map((s) => s.title), files: args.delete_files === true ? 'deleted (files other songs use are kept)' : 'kept on disk', ...(unknown.length ? { notFound: unknown } : {}) })
    }
    await m.ops.trashSongs(songs.map((s) => s.id))
    return ok({ trashed: songs.map((s) => s.title), note: 'Library → Trash restores them.', ...(unknown.length ? { notFound: unknown } : {}) })
  }
}

const playlistTool: AppTool = {
  spec: {
    name: 'add_to_playlist',
    group: 'music',
    description: 'Add songs to a playlist by name or id — a new playlist with that name is made when there isn’t one.',
    parameters: {
      type: 'object',
      properties: { playlist: { type: 'string' }, song_ids: { type: 'array', items: { type: 'string' } } },
      required: ['playlist']
    }
  },
  ui: { running: 'Updating a playlist', done: 'Updated a playlist', icon: FolderPlus, detail: 'playlist' },
  async run(args) {
    await need('songs', 'playlists')
    const m = await studio()
    const want = str(args.playlist).trim()
    if (!want) return fail('Name the playlist.')
    const { songs, unknown } = await findSongs(args.song_ids)
    const all = db.all('playlists')
    const found = all.find((p) => p.id === want || p.name.toLowerCase() === want.toLowerCase())
    if (!found) {
      const p = await m.ops.createPlaylist(want, songs.map((s) => s.id))
      return ok({ created: { id: p.id, name: p.name }, added: songs.map((s) => s.title), ...(unknown.length ? { notFound: unknown } : {}) })
    }
    if (!songs.length) return fail(unknown.length ? `No song “${unknown[0]}”.` : 'Name the songs to add.')
    await m.ops.addToPlaylist(found.id, songs.map((s) => s.id))
    return ok({ playlist: found.name, added: songs.map((s) => s.title), ...(unknown.length ? { notFound: unknown } : {}) })
  }
}

export function guide(ctx: { voice: boolean }): string {
  const lines = [
    '- compose_song works like Music → Create: `idea` alone lets the text model write the title, style and lyrics; or give `style` (comma-separated genre, mood, instruments, vocals) and `lyrics` with [Verse]/[Chorus] tags.',
    '- song_action changes an existing song (every result is a new song); list_songs gives song ids.'
  ]
  return ctx.voice ? lines[0] : lines.join('\n')
}

export const tools: AppTool[] = [composeSong, generateAudio, listSongs, getSong, songAction, playSong, pauseMusic, likeSong, renameSong, deleteSongs, playlistTool]
