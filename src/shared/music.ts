// Music studio (Suno-style): songs, workspaces, playlists, voices, saved lyrics/styles, and the DAW.
// Shared by the Create page, the library/player, the DAW and main (job hooks, audio tools).
import type { ID } from './types'

// ─── Models ──────────────────────────────────────────────────────────────────

/** A music model the Create page offers ('auto' = the best available for what's asked). */
export type MusicModelId = 'auto' | 'ace-step' | 'yue2' | 'minimax-music' | 'stable-audio' | 'ace-step-1' | 'stable-audio-open'

export interface MusicModelInfo {
  id: Exclude<MusicModelId, 'auto'>
  /** The ComfyUI recipe that renders it. */
  recipeId: string
  label: string
  /** One line for the picker. */
  blurb: string
  /** A model the user brought (`comfy/any-models.ts`): offered only while it's installed (nothing to download from here). */
  anyModel?: boolean
  /** What it can do — the Create page hides/greys options a model can't honour. */
  caps: {
    songs: boolean
    /** Short samples: effects, loops, one-shots. */
    sounds: boolean
    lyrics: boolean
    /** Sung vocals (instrumental-only models are false). */
    vocals: boolean
    /** A voice/timbre reference (+ Voice, Inspo) steers the result. */
    reference: boolean
    /** Re-render an existing track (Cover, Remix, Remaster, Add vocal…) with a strength. */
    audioToAudio: boolean
    /** Cover that keeps the melody (transcribed score). */
    melodyCover: boolean
    /** Regenerate a time range in place (Replace section, Extend). */
    repaint: boolean
    bpm: boolean
    key: boolean
    timeSignature: boolean
    language: boolean
    /** Exclude styles (negative prompt). */
    negative: boolean
    maxSeconds: number
  }
}

/**
 * Caps as measured with the ComfyUI 0.37 recipes (services/comfy/recipes.ts). ACE-Step: "reference" is off — ComfyUI's
 * ReferenceTimbreAudio is a cover-style reference (one latent for timbre and structure) and measured no pull toward the
 * reference; use audio to audio instead (cover ≈ influence 0.4–0.5 with coverMode 'full'). "negative" works only
 * with an SFT / base model (Max quality); turbo models ignore it. YuE2 and MiniMax take tempo / key / language as
 * words in the style (no separate inputs). MiniMax decides the length itself — duration is an upper limit.
 */
export const MUSIC_MODELS: MusicModelInfo[] = [
  {
    id: 'ace-step',
    recipeId: 'ace-step-music',
    label: 'ACE-Step 1.5',
    blurb: 'Fast full songs with vocals; covers, remixes, voices and section edits.',
    caps: { songs: true, sounds: false, lyrics: true, vocals: true, reference: false, audioToAudio: true, melodyCover: false, repaint: true, bpm: true, key: true, timeSignature: true, language: true, negative: true, maxSeconds: 600 }
  },
  {
    id: 'yue2',
    recipeId: 'yue2-music',
    label: 'YuE2',
    blurb: 'Complete sung songs that follow your lyrics; melody-true covers.',
    caps: { songs: true, sounds: false, lyrics: true, vocals: true, reference: false, audioToAudio: false, melodyCover: true, repaint: false, bpm: true, key: true, timeSignature: false, language: true, negative: false, maxSeconds: 360 }
  },
  {
    id: 'minimax-music',
    recipeId: 'minimax-music3',
    label: 'MiniMax Music 3',
    blurb: 'Studio-quality songs up to 5 minutes with stable structure.',
    caps: { songs: true, sounds: false, lyrics: true, vocals: true, reference: false, audioToAudio: false, melodyCover: false, repaint: false, bpm: true, key: true, timeSignature: false, language: true, negative: false, maxSeconds: 300 }
  },
  {
    id: 'stable-audio',
    recipeId: 'stable-audio-sfx',
    label: 'Stable Audio 3',
    blurb: 'Sounds: effects, loops, one-shots and instrumental beds.',
    caps: { songs: false, sounds: true, lyrics: false, vocals: false, reference: false, audioToAudio: false, melodyCover: false, repaint: false, bpm: true, key: true, timeSignature: false, language: false, negative: true, maxSeconds: 190 }
  },
  {
    id: 'ace-step-1',
    recipeId: 'any-ace-step',
    label: 'ACE-Step 1.0',
    blurb: 'Your ACE-Step 1.0 model: whole songs with vocals and lyrics.',
    anyModel: true,
    caps: { songs: true, sounds: false, lyrics: true, vocals: true, reference: false, audioToAudio: false, melodyCover: false, repaint: false, bpm: false, key: false, timeSignature: false, language: false, negative: false, maxSeconds: 240 }
  },
  {
    id: 'stable-audio-open',
    recipeId: 'any-stable-audio',
    label: 'Stable Audio Open',
    blurb: 'Your Stable Audio Open model: effects, ambiences and loops up to 47 s.',
    anyModel: true,
    caps: { songs: false, sounds: true, lyrics: false, vocals: false, reference: false, audioToAudio: false, melodyCover: false, repaint: false, bpm: false, key: false, timeSignature: false, language: false, negative: true, maxSeconds: 47 }
  }
]

export const musicModel = (id: MusicModelId | undefined): MusicModelInfo | undefined => MUSIC_MODELS.find((m) => m.id === id)

/**
 * "Auto" song length from the lyrics: about two bars per sung line, room for intro / outro / solo tags,
 * 30–360 s; instrumental (no lyrics or `[instrumental]`) = 90 s. What the music recipes use for duration 0.
 */
export function estimateSongSeconds(lyrics: string | undefined, bpm?: number): number {
  const text = (lyrics ?? '').trim()
  if (!text || /^\[?\s*instrumental\s*\]?$/i.test(text)) return 90
  const bar = 240 / Math.max(60, Math.min(200, bpm && bpm > 0 ? bpm : 110))
  let s = 4 * bar
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (/^\[[^\]]*\]$/.test(line)) s += /intro|outro/i.test(line) ? 4 * bar : /instrumental|solo|break|interlude|drop/i.test(line) ? 8 * bar : 0.5 * bar
    else s += 2 * bar
  }
  return Math.round(Math.max(30, Math.min(360, s)))
}

/**
 * Canonical params every music recipe understands (each ignores what it can't use). The Create page and
 * the remix/edit actions send these; `services/comfy/recipes.ts` maps them onto each model's nodes.
 */
export interface MusicRecipeParams {
  /** Style / caption: genre, mood, instruments, vocals. */
  prompt: string
  /** '' or '[instrumental]' = instrumental. Section tags: [Intro] [Verse] [Chorus] [Bridge] [Outro]. */
  lyrics?: string
  /** Exclude styles (negative conditioning where the model has it). */
  negative?: string
  /** Seconds; 0 / unset = automatic (the lyrics decide, or the model's default). */
  duration?: number
  bpm?: number
  /** 'C major', 'F# minor'… */
  key?: string
  timeSignature?: '2' | '3' | '4' | '6'
  /** ISO code ('en', 'ja'…). */
  language?: string
  seed?: number
  /** 0–1 → sampling temperature ("Weirdness"). */
  weirdness?: number
  /** 0–1 → guidance ("Style influence"). */
  styleInfluence?: number
  /** 0–1 → nucleus / top-k breadth ("Variety"). */
  variety?: number
  /** 'max' = the bigger model / more steps. */
  quality?: 'fast' | 'max'
  /** Audio asset id re-rendered by audio-to-audio ops (cover, remix, remaster, add vocal, extend, replace). */
  sourceAudio?: ID
  /** 0–1: how much of `sourceAudio` survives (1 = unchanged). */
  sourceStrength?: number
  /** Melody-true cover (YuE2 transcribes the source's melody first). */
  coverMode?: 'melody' | 'full'
  /** Timbre / voice / inspiration reference (audio asset id). */
  referenceAudio?: ID
  /** Replace section: regenerate only [repaintStart, repaintEnd) seconds of `sourceAudio`. */
  repaintStart?: number
  repaintEnd?: number
  /** Extend: keep `sourceAudio` up to this second and continue it for `duration` more seconds. */
  extendFrom?: number
  /** Sounds (Stable Audio): 'one-shot' | 'loop' and the prompt category. */
  soundType?: 'one-shot' | 'loop'
  soundCategory?: 'music' | 'instrument' | 'sfx' | 'one-shot'
}

// ─── Songs & library ─────────────────────────────────────────────────────────

/** song = generated with vocals or instrumental; sound = sample; upload = imported audio; stem = split part; studio = DAW export. */
/** web = a track from free radio (`web`), streamed until it's downloaded (then it has an `assetId`). */
export type SongKind = 'song' | 'sound' | 'upload' | 'stem' | 'studio' | 'recording' | 'web'

/** How it was made (badges, filters, the details panel). */
export type SongOp =
  | 'create'
  | 'cover'
  | 'remix'
  | 'extend'
  | 'remaster'
  | 'add-vocal'
  | 'add-instrumental'
  | 'replace-section'
  | 'mashup'
  | 'sample'
  | 'voice'
  | 'crop'
  | 'remove-section'
  | 'reverse'
  | 'speed'
  | 'fade-in'
  | 'fade-out'
  | 'stems'
  | 'studio-export'
  | 'upload'

export interface SongStem {
  /** 'Vocals', 'Backing vocals', 'Drums', 'Bass', 'Guitar', 'Piano / Keys', 'Other'… */
  label: string
  assetId: ID
  /** The stem's own Song doc (kind 'stem'). */
  songId?: ID
}

export interface Song {
  id: ID
  kind: SongKind
  title: string
  /** Style prompt (tags / caption) it was made with. */
  style: string
  excludeStyles?: string
  lyrics?: string
  instrumental?: boolean
  /** Simple mode: the song description it was written from. */
  description?: string
  /**
   * queued → writing (text model writing lyrics/style) → rendering (job running) → done | error.
   * Main's job hook (origin `{ type: 'music', id }`) moves rendering → done/error even with the UI closed.
   */
  status: 'queued' | 'writing' | 'rendering' | 'done' | 'error'
  error?: string
  jobId?: ID
  /** The audio file (Asset kind 'audio'). */
  assetId?: ID
  /** Cover art (image asset); `coverJobId` while it renders (origin `{ type: 'music', id, sub: 'cover-art' }`). */
  coverAssetId?: ID
  coverJobId?: ID
  duration?: number
  /** Music model / recipe it was rendered with. */
  model?: MusicModelId
  recipeId?: string
  /** Everything that was sent (Reuse prompt, Details). */
  params?: Partial<MusicRecipeParams> & Record<string, unknown>
  /** What the Create form held (Reuse prompt restores it exactly). */
  input?: Partial<MusicCreateInput>
  op?: SongOp
  /** Songs it came from (cover of, extended from, mashup of, stem of…). */
  parentIds?: ID[]
  /** Songs made by the same Create click (two variations). */
  batchId?: ID
  workspaceId?: ID
  liked?: boolean
  disliked?: boolean
  pinned?: boolean
  /** "Publish": shows under Public (there is no server — it's a label the phone and filters read). */
  public?: boolean
  /** In the trash since (hidden from lists; Library → Trash restores or empties). */
  trashedAt?: number
  plays?: number
  playedAt?: number
  /**
   * Sung in this MusicVoice: after the render, main splits the vocals, converts them to the voice
   * (singing voice conversion) and mixes them back (`voiceStage`); `originalAssetId` keeps the render.
   */
  voiceId?: ID
  voiceStage?: 'pending' | 'running' | 'done' | 'error'
  voiceError?: string
  originalAssetId?: ID
  stems?: SongStem[]
  /** Standard MIDI file written by Get stems / MIDI (a plain file path — MIDI isn't a library asset kind). */
  midiPath?: string
  bpm?: number
  key?: string
  sound?: { type: 'one-shot' | 'loop'; bpm?: number; key?: string }
  /** Free radio: where it streams from (kind 'web'); kept once liked, put in a playlist or downloaded. */
  web?: import('./webradio').WebTrack
  /** Free radio: a live station (never kept as a file; no length). */
  live?: import('./webradio').LiveStation
  createdAt: number
  updatedAt: number
}

export interface MusicWorkspace {
  id: ID
  name: string
  /** The AI radio's own workspace: never where your own new songs land by default. */
  radio?: true
  createdAt: number
  updatedAt: number
}

export interface Playlist {
  id: ID
  name: string
  description?: string
  songIds: ID[]
  coverAssetId?: ID
  createdAt: number
  updatedAt: number
}

/** A singing voice: a recording or upload of someone singing/speaking, used as the timbre reference. */
export interface MusicVoice {
  id: ID
  name: string
  description?: string
  /** Audio asset of the voice. */
  sampleAssetId: ID
  /** Portrait / art for the card. */
  imageAssetId?: ID
  /** Made from a Stitch character's voice. */
  characterId?: ID
  /** Made from a song ("Remix → Voice"). */
  songId?: ID
  favorite?: boolean
  createdAt: number
  updatedAt: number
}

/** Saved lyrics and saved style prompts (Library → Lyrics / Styles, and the pickers on Create). */
export interface MusicSaved {
  id: ID
  kind: 'lyrics' | 'style'
  title: string
  text: string
  createdAt: number
  updatedAt: number
}

/** The Create form. Stored on each song it made (`Song.input`) so Reuse prompt restores it. */
export interface MusicCreateInput {
  mode: 'simple' | 'advanced' | 'sounds'
  model: MusicModelId
  /** Simple: "Song description" — the text model writes title, style and lyrics from it. */
  description?: string
  instrumental?: boolean
  lyrics?: string
  style?: string
  excludeStyles?: string
  vocalGender?: 'male' | 'female'
  /** Seconds; unset = Auto. */
  duration?: number
  maxMode?: boolean
  /** 0–100 (UI scale). */
  weirdness?: number
  styleInfluence?: number
  /** 0–100; 50 = Normal. */
  variety?: number
  /** Lean on the styles of songs the user liked ("My Taste"). */
  personalize?: boolean
  title?: string
  workspaceId?: ID
  /** + Audio: an existing song/upload to cover, extend, remix or sample. */
  audio?: {
    assetId: ID
    songId?: ID
    use: 'cover' | 'remix' | 'extend' | 'reference' | 'sample' | 'replace' | 'add-vocal' | 'add-instrumental' | 'remaster' | 'mashup'
    /** Seconds: the range used (sample / replace) or the cut point (extend = start). */
    start?: number
    end?: number
    /** 0–100: how much of the source to keep ("Audio influence"). */
    strength?: number
    /** Mashup: the second song. */
    withAssetId?: ID
    withSongId?: ID
    /** Cover: 'melody' = keep the tune (YuE2 melody cover), 'full' = same arrangement, new sound (ACE audio to audio). */
    coverMode?: 'melody' | 'full'
  }
  voiceId?: ID
  /** + Inspo: a playlist (or songs) whose sound shapes the result. */
  inspo?: { playlistId?: ID; songIds?: ID[] }
  /** + Image (Simple): a picture the text model turns into the song idea. */
  imageAssetId?: ID
  bpm?: number
  key?: string
  timeSignature?: '2' | '3' | '4' | '6'
  language?: string
  sound?: { type: 'one-shot' | 'loop'; bpm?: number; key?: string }
  /** Variations per Create (Suno makes 2). */
  count?: number
  /** Also paint cover art (default on). */
  coverArt?: boolean
  /** Every other setting of a model picked by hand (steps, guidance, sampler, shift, seed…), per model. */
  settings?: Partial<Record<Exclude<MusicModelId, 'auto'>, Record<string, unknown>>>
}

// ─── Audio tools (main: services/music) ──────────────────────────────────────

/** Non-AI edits done with ffmpeg; each returns a new audio asset. */
export type MusicEditRequest =
  | { op: 'crop'; assetId: ID; start: number; end: number }
  | { op: 'remove'; assetId: ID; start: number; end: number; crossfade?: number }
  | { op: 'reverse'; assetId: ID }
  /** rate 0.5–2; keepPitch = time-stretch (atempo), else resample (pitch moves with speed). */
  | { op: 'speed'; assetId: ID; rate: number; keepPitch?: boolean }
  | { op: 'pitch'; assetId: ID; semitones: number }
  | { op: 'fade-in'; assetId: ID; seconds: number }
  | { op: 'fade-out'; assetId: ID; seconds: number }
  /** Joined end to end, optional crossfade seconds between parts (extend stitching). */
  | { op: 'concat'; assetIds: ID[]; crossfade?: number }
  /** Mixed on top of each other (mashup bed), gains 0–2 per input. */
  | { op: 'mix'; assetIds: ID[]; gains?: number[] }
  /** Silence added at the end (seconds) — the canvas an Extend repaints. */
  | { op: 'pad'; assetId: ID; seconds: number }
  | { op: 'normalize'; assetId: ID; lufs?: number }

export interface MusicEditMeta {
  name?: string
  /** Stored on the asset (`origin`), e.g. `{ type: 'music', id: songId }`. */
  songId?: ID
}

export interface MusicToolRun {
  id: string
  /** voice = singing voice conversion (Seed-VC) of a song into a MusicVoice. */
  tool: 'stems' | 'midi' | 'voice'
  assetId: ID
  songId?: ID
  state: 'installing' | 'queued' | 'running' | 'done' | 'error' | 'canceled'
  /** 0–1. */
  progress?: number
  /** What it's doing ("Installing Demucs", "Separating drums"…). */
  activity?: string
  error?: string
  /** stems: one asset per stem. */
  stems?: SongStem[]
  /** midi: the .mid file written. */
  midiPath?: string
  /** voice: the converted song (new audio asset). */
  resultAssetId?: ID
  startedAt: number
  finishedAt?: number
}

export interface StemOptions {
  /** 2 = vocals + instrumental, 4 = vocals/drums/bass/other, 6 = + guitar/piano, 'full' = 6 + lead/backing vocal split. */
  split: 2 | 4 | 6 | 'full'
}

export interface MusicToolsStatus {
  /** The Stitch voice engine's Python env (the tools install into it). */
  runtime: 'missing' | 'ready'
  stems: 'missing' | 'installing' | 'ready'
  midi: 'missing' | 'installing' | 'ready'
  /** Seed-VC singing voice conversion (+ Voice). */
  voice: 'missing' | 'installing' | 'ready'
  /** Rough download for a fresh install of each tool. */
  stemsBytes?: number
  midiBytes?: number
  voiceBytes?: number
}

// ─── DAW ─────────────────────────────────────────────────────────────────────
// Times are seconds on the project timeline unless named `…Beats`. MIDI notes are in beats from the clip start.

export interface DawProject {
  id: ID
  name: string
  bpm: number
  timeSignature: [number, number]
  key?: string
  /** Opened from this song ("Open in Studio"). */
  songId?: ID
  tracks: DawTrack[]
  master: { volume: number; effects: DawEffect[]; automation: DawAutomation[] }
  /** Loop / selected time range. */
  loop?: { start: number; end: number; on: boolean }
  markers?: { id: ID; time: number; label: string }[]
  /** View state kept with the project. */
  view?: { zoom?: number; scroll?: number; playhead?: number; trackWidth?: number; panel?: 'plugins' | 'automation' | 'editor' | 'takes' | null }
  createdAt: number
  updatedAt: number
}

export interface DawTrack {
  id: ID
  name: string
  kind: 'audio' | 'midi'
  /** Hex colour for the lane and clips. */
  color: string
  /** Linear gain 0–2 (1 = 0 dB). */
  volume: number
  /** −1…1. */
  pan: number
  mute?: boolean
  solo?: boolean
  /** Armed for recording. */
  armed?: boolean
  height?: number
  effects: DawEffect[]
  automation: DawAutomation[]
  clips: DawClip[]
  /** Take lanes: alternative recordings/generations; the active take's clips play. */
  takes?: DawTake[]
  /** MIDI tracks: the instrument that plays the notes. */
  instrument?: DawInstrument
  /** A stem track from a song. */
  stemOf?: { songId: ID; label: string }
}

export interface DawClip {
  id: ID
  name?: string
  /** Start on the timeline. */
  start: number
  duration: number
  /** Seconds into the source where the clip begins (trims). */
  offset: number
  /** Audio clips: the audio asset. */
  assetId?: ID
  /** MIDI clips. */
  notes?: MidiNote[]
  /** Linear gain 0–4. */
  gain?: number
  fadeIn?: number
  fadeOut?: number
  muted?: boolean
  reverse?: boolean
  /** Warp: play the source at `rate` (fit its tempo to the project); keepPitch uses a stretched render. */
  warp?: { on: boolean; sourceBpm?: number; rate?: number; keepPitch?: boolean; stretchedAssetId?: ID }
  color?: string
}

export interface MidiNote {
  /** MIDI note number 0–127. */
  pitch: number
  startBeats: number
  lengthBeats: number
  /** 0–1. */
  velocity: number
}

export interface DawTake {
  id: ID
  name: string
  clips: DawClip[]
  createdAt: number
}

export interface DawEffect {
  id: ID
  /** Built-in effect id ('compressor', 'eq'…) or 'plugin:<DawPlugin id>'. */
  type: string
  on: boolean
  params: Record<string, number | string | boolean>
  /** Custom display name. */
  name?: string
}

export interface DawInstrument {
  /** Built-in instrument id ('synth', 'piano', 'drums', 'sampler'…). */
  type: string
  params: Record<string, number | string | boolean>
  /** Sampler: the audio asset it plays. */
  sampleAssetId?: ID
}

export interface DawAutomation {
  id: ID
  /** 'volume' | 'pan' | `fx:<effectId>:<paramKey>`. */
  target: string
  on: boolean
  points: { time: number; value: number; curve?: 'linear' | 'step' | 'smooth' }[]
}

/**
 * A plugin made with "Create new plugin" (AI): a small graph — Web Audio primitives, the model's own per-sample
 * code (`dsp` nodes, fx/dsp-lang.ts) and built-in effects (`effect` nodes) — with macro knobs.
 */
export interface DawPlugin {
  id: ID
  name: string
  description: string
  /** What the user asked for. */
  prompt?: string
  graph: DawPluginGraph
  params: DawPluginParam[]
  createdAt: number
  updatedAt: number
}

export interface DawPluginGraph {
  /**
   * `dsp`: settings `process` (code run per sample) and optional `init` (run once) are strings; its number settings
   * are the code's knob variables. Input `<id>:1` is its sidechain.
   * `effect`: settings `effect` = a built-in effect id ('reverb'…); the other settings are that effect's params.
   */
  nodes: { id: string; type: 'gain' | 'biquad' | 'delay' | 'compressor' | 'waveshaper' | 'convolver' | 'panner' | 'oscillator' | 'split' | 'merge' | 'dsp' | 'effect'; settings: Record<string, number | string> }[]
  /** 'in' and 'out' are the plugin's ends; `param` connects to an AudioParam (LFOs, a code node's variable, an effect's automatable param). */
  edges: { from: string; to: string; param?: string }[]
}

export interface DawPluginParam {
  key: string
  label: string
  min: number
  max: number
  default: number
  unit?: string
  /** Node settings this knob drives, each scaled from the knob's range to [min, max] of the target. */
  targets: { node: string; setting: string; min: number; max: number; curve?: 'linear' | 'log' }[]
}

export interface DawVersion {
  id: ID
  projectId: ID
  label?: string
  /** The project as it was (without id/createdAt). */
  snapshot: Omit<DawProject, 'id' | 'createdAt'>
  createdAt: number
}
