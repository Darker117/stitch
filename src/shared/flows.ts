// Model management for automated flows — the "create with AI" buttons (Character Studio, story
// characters…). Main plans which models run where (`src/main/services/flows/`): which text model and on
// which hardware, which image recipe / model and on which ComfyUI, where the voice engine runs, and
// what has to be unloaded or sequenced so a big text model never lands on a GPU that's full with an
// image model. The renderer runs the plan (`renderer/src/lib/flows.ts`). Manual generation and chats
// never go through here.
import type { AppSettings, ID } from './types'

// ─── Settings (Settings → Automations) ───────────────────────────────────────

/** Hardware for one role: 'auto', 'cpu', or a device key ('local:<gpu>' | '<nodeId>:<gpu>'). */
export type FlowHardware = string

export interface AutomationSettings {
  /** Where text steps run. A GPU (or CPU) goes through Stitch's llama.cpp engine — the only one that can pick one. */
  text: FlowHardware
  /** Where image renders run: 'auto' or a GPU with a ComfyUI. */
  images: FlowHardware
  /** Where the voice engine runs: 'auto', a GPU of this PC, or 'cpu'. */
  voice: FlowHardware
  /** Unload idle models (ComfyUI caches, Stitch's own engines) when a step needs their memory. */
  makeRoom: boolean
  /** Also unload models you loaded in LM Studio / Ollama without asking. */
  unloadUserModels: boolean
  /** Use a model that's already loaded when it fits the job. */
  preferLoaded: boolean
  /** Show the plan and wait for Run before starting (off = a short note). */
  showPlan: boolean
  /**
   * Music generation (the music studio's Create, its Remix / Edit AI actions, the DAW's Studio Agent) plans
   * and places models like other automations only when this is on — off by default; the switch lives in
   * the music studio and Settings → Automations. Off = renders go straight to the queue, no plan.
   */
  music: boolean
}

export const AUTOMATION_DEFAULTS: AutomationSettings = {
  text: 'auto',
  images: 'auto',
  voice: 'auto',
  makeRoom: true,
  unloadUserModels: false,
  preferLoaded: true,
  showPlan: false,
  music: false
}

export function automationOf(s: Pick<AppSettings, 'automation'> | null | undefined): AutomationSettings {
  return { ...AUTOMATION_DEFAULTS, ...(s?.automation ?? {}) }
}

// ─── What a flow needs ───────────────────────────────────────────────────────

/** Parts of a flow that run one after another when they must share a GPU. */
export type FlowPhase = 'text' | 'images' | 'video' | 'voice' | 'audio'

/** extract = structure / JSON / tags (small and fast is fine); creative = writing; plan = long reasoning. */
export type TextPurpose = 'extract' | 'creative' | 'plan'

export interface LlmRef {
  connectorId: ID
  model: string
}

export interface FlowTextNeed {
  purpose: TextPurpose
  /** Tokens of context a step needs (prompt + reply). */
  context?: number
  /** Roughly how many calls the flow makes (a small fast model pays off for many). */
  calls?: number
  /** The user's explicit choice: always used, only its placement is planned. */
  llm?: LlmRef
  /** What the feature would use by default (a story's model): preferred unless it's costly to run. */
  prefer?: LlmRef
  /** Maybe not used at all (tags for a tag-trained image model): nothing is loaded ahead. */
  optional?: boolean
  /**
   * The preferred model stays in use outside the flow (a story being played, an open chat): it's never
   * released between phases, and never loaded a second time through another engine.
   */
  keep?: boolean
}

export interface FlowImageNeed {
  /** What it shows and in what style, in the user's words (picks the model family). */
  intent?: string
  /** The user's explicit recipe (+ model file): always used, only its placement is planned. */
  recipeId?: string
  model?: string
  /** Civitai base models of the user's LoRAs ('Illustrious', 'Krea 2'): the family they fit wins. */
  loraBases?: string[]
  /** Renders in the flow. */
  count?: number
  /** Keep the family stable (a story's characters share one look): what happens to be loaded doesn't decide. */
  stable?: boolean
}

export interface FlowVideoNeed {
  intent?: string
  /** Clips with spoken lines (MiniMax H3 speaks them). */
  dialogue?: boolean
  /** Characters referenced by picture (H3 ref2va). */
  refs?: boolean
  recipeId?: string
  model?: string
}

export interface FlowVoiceNeed {
  /** Voice design from a description (Qwen3-TTS VoiceDesign) rather than a clone. */
  design?: boolean
}

/** Music / sound renders (ACE-Step, YuE2, MiniMax Music, Stable Audio) — phase 'audio'. */
export interface FlowAudioNeed {
  /** The user's explicit recipe (a music model): always used, only its placement is planned. */
  recipeId?: string
  model?: string
  /** Renders in the flow (variations). */
  count?: number
  /** Sounds (effects, loops, one-shots) rather than songs: Stable Audio when nothing is chosen. */
  sound?: boolean
}

export interface FlowNeeds {
  text?: FlowTextNeed
  /** Text-to-image renders (portraits, stills). */
  image?: FlowImageNeed
  /** Renders from reference images (edits, character sheets). */
  edit?: FlowImageNeed
  video?: FlowVideoNeed
  voice?: FlowVoiceNeed
  audio?: FlowAudioNeed
}

export interface FlowRequest {
  /** What runs ('studio-flow', 'story-characters'…). */
  kind: string
  label?: string
  /** The user's prompt / idea: its words pick the image family (anime, photo, lettering…). */
  prompt?: string
  needs: FlowNeeds
  /** Unloading models the user loaded in LM Studio / Ollama: 'denied' plans around them. */
  consent?: 'ask' | 'granted' | 'denied'
}

// ─── The plan ────────────────────────────────────────────────────────────────

export interface FlowTextPlan {
  connectorId: ID
  model: string
  name: string
  engine: 'llamacpp' | 'lmstudio' | 'ollama' | 'strata' | 'cloud' | 'other'
  /** Where it runs, for people: "RTX 4080", "CPU (RAM)", "OpenAI". */
  where: string
  /** Device keys it occupies ('cpu' = RAM only). Unset = elsewhere (cloud, unknown server). */
  devices?: string[]
  loaded: boolean
  /** Picked for this flow instead of `prefer` / the default model. */
  swapped?: boolean
  /** An LM Studio model that Stitch's llama.cpp engine runs from the same file (it can pick the GPU). */
  via?: LlmRef & { name: string }
  bytes?: number
  slow?: boolean
  reason: string
}

export interface FlowImagePlan {
  recipeId: string
  recipeName: string
  family: string
  /** Model file picked for the intent (checkpoint families); unset = the recipe's own pick. */
  model?: string
  /** ComfyUI instance renders are pinned to (GenRequest.connectorId); unset = the queue routes them. */
  connectorId?: ID
  device?: string
  where: string
  loaded: boolean
  bytes?: number
  reason: string
}

export interface FlowVoicePlan {
  /** 'local:<gpu>', 'cpu', or 'remote' (a voice server on another machine). */
  device: string
  where: string
  reason: string
}

export type FlowActionKind =
  /** ComfyUI POST /free on one instance (it lets go after the job it's running). */
  | 'comfy-free'
  /** Stop Stitch's llama.cpp engine (it loads again on the next request). */
  | 'llama-stop'
  /** Load the flow's text model with Stitch's llama.cpp engine on these devices only. */
  | 'llama-pin'
  | 'lmstudio-unload'
  | 'ollama-unload'
  /** Unload Strata's model (its server stays: the next request loads it again). */
  | 'strata-unload'
  | 'voice-unload'
  /** Run the voice engine on this GPU (or the CPU) while the flow runs. */
  | 'voice-device'
  /** Let go of the flow's own text model before the GPU it shares is needed for images. */
  | 'text-release'

export interface FlowAction {
  id: string
  kind: FlowActionKind
  /** When it runs: at the start, or each time the flow enters a phase. */
  phase: 'start' | FlowPhase
  /** Connector (or holder) it acts on. */
  target?: string
  model?: string
  /** Device keys ('local:1', 'cpu'). */
  devices?: string[]
  label: string
  bytes?: number
  /** Unloads a model the user loaded: needs their OK unless Settings → Automations allows it. */
  ask?: boolean
}

export interface FlowDeviceView {
  key: string
  label: string
  pc: string
  total: number
  used: number
  free: number
  online: boolean
  /** What holds its memory (Stitch's engines, ComfyUI, LM Studio / Ollama estimates). */
  holders: { label: string; bytes?: number }[]
}

export interface FlowPlan {
  id: string
  kind: string
  label?: string
  createdAt: number
  text?: FlowTextPlan
  image?: FlowImagePlan
  edit?: FlowImagePlan
  video?: FlowImagePlan
  voice?: FlowVoicePlan
  /** Music / sound renders (`needs.audio`). */
  audio?: FlowImagePlan
  actions: FlowAction[]
  /** Phases that share a GPU and so never overlap (each waits for the other's steps to finish). */
  sequence?: FlowPhase[]
  devices: FlowDeviceView[]
  notes: string[]
  /** One line for toasts: "Text · Qwen3 14B on RTX 5060 Ti · Images · Krea 2 on RTX 4080". */
  summary: string
  /** Some actions need the user's OK. */
  ask: boolean
}

export interface FlowPrepareResult {
  results: { id: string; label: string; ok: boolean; error?: string; note?: string }[]
}

/** Devices and engines for Settings → Automations. */
export interface FlowHardwareInfo {
  devices: FlowDeviceView[]
  /** Stitch's llama.cpp engine is installed (needed to put text on a chosen GPU or the CPU). */
  textEngine: boolean
  /** The local voice engine is installed. */
  voiceEngine: boolean
  comfy: { connectorId: ID; name: string; device?: string; online: boolean }[]
}

// ─── Intent ──────────────────────────────────────────────────────────────────

export type ImageStyle = 'anime' | 'photo' | 'lettering' | 'art' | 'render'

const STYLE_WORDS: [ImageStyle, number, RegExp][] = [
  [
    'anime',
    2,
    /\b(anime|manga|manhwa|manhua|webtoon|chibi|waifu|husbando|cel[- ]?shad(?:ed|ing)|visual novel|vtuber|danbooru|booru|kawaii|shoujo|shojo|shonen|shounen|seinen|isekai|ghibli|genshin|jrpg|hentai|ecchi|bishoujo|bishounen|2d|cartoon|toon|comic|comics|illustrious|noobai)\b/gi
  ],
  [
    'photo',
    1,
    /\b(photo|photos|photograph|photography|photographic|photoreal|photorealistic|realistic|realism|hyper-?realistic|lifelike|cinematic|film still|35 ?mm|50 ?mm|85 ?mm|dslr|bokeh|headshot|candid|documentary|raw photo|editorial|selfie|polaroid|analog film|kodak|fujifilm|portra|studio photo|product shot|stock photo)\b/gi
  ],
  ['art', 2, /\b(painterly|fantasy illustration|book illustration|children'?s book|concept art|oil painting|oil on canvas|impasto|brushwork|brush ?strokes?|watercolou?r|gouache|storybook)\b/gi],
  ['art', 1, /\b(painting|painted|oils|digital art|fantasy art|artstation|ink drawing|sketch|charcoal|impressionis\w*|art nouveau|ukiyo-?e|pastel)\b/gi],
  ['render', 1, /\b(3d|3-d|pixar|octane|unreal engine|blender|cgi|claymation|clay|low[- ]poly|isometric|voxel|render(?:ed)?)\b/gi]
]

const LETTERING = /\b(sign|signs|signage|poster|logo|typography|lettering|lettered|text that says|says|caption|title card|banner|label|book cover|album cover|infographic|meme|headline|slogan|menu board|neon sign|comic panel with text|speech bubble)\b/i

/**
 * What an image prompt asks for, by its words: a style family (anime / manga / illustration → tag-trained
 * anime models; photo / realistic → Krea, Qwen, Flux; paintings and renders → natural-language models) and
 * whether it has text to letter (Qwen Image letters best).
 */
export function imageIntent(text: string | undefined): { style?: ImageStyle; lettering: boolean; words: string[] } {
  const t = text ?? ''
  const score = new Map<ImageStyle, number>()
  const words: string[] = []
  for (const [style, weight, re] of STYLE_WORDS) {
    const hits = t.match(re) ?? []
    if (!hits.length) continue
    score.set(style, (score.get(style) ?? 0) + hits.length * weight)
    for (const h of hits) if (!words.includes(h.toLowerCase())) words.push(h.toLowerCase())
  }
  // "Illustration" on its own reads as anime (tag-trained models draw it best); next to painterly words it's a painting.
  const illustration = t.match(/\b(illustration|illustrated)\b/gi) ?? []
  if (illustration.length) {
    const as: ImageStyle = (score.get('art') ?? 0) > 0 ? 'art' : 'anime'
    score.set(as, (score.get(as) ?? 0) + illustration.length * 2)
    for (const h of illustration) if (!words.includes(h.toLowerCase())) words.push(h.toLowerCase())
  }
  const quoted = /["“][^"”]{2,60}["”]/.test(t)
  const lettering = LETTERING.test(t) && (quoted || /\b(logo|typography|lettering|poster|sign|banner|title card|book cover|album cover)\b/i.test(t))
  let style: ImageStyle | undefined
  let best = 0
  // A tie goes to the painterly / photo side ("storybook watercolor illustration" is a painting).
  const TIE: ImageStyle[] = ['art', 'photo', 'render', 'anime']
  for (const [s, n] of score) if (n > best || (n === best && style && TIE.indexOf(s) < TIE.indexOf(style))) [style, best] = [s, n]
  if (!style && lettering) style = 'lettering'
  return { style, lettering, words: words.slice(0, 6) }
}

/**
 * How well each image model suits a look (lower = better): the automation planner ranks recipes with it, and the
 * agents' find_models suggests models for a style the user describes.
 */
export const STYLE_RANK: Record<ImageStyle | 'none', Record<string, number>> = {
  none: { 'krea2-t2i': 0, 'flux2-klein': 1, 'qwen21-t2i': 2, 'anima-t2i': 6, 'sdxl-checkpoint': 7, 'minimax-h3-image': 3 },
  art: { 'krea2-t2i': 0, 'flux2-klein': 1, 'qwen21-t2i': 2, 'anima-t2i': 6, 'sdxl-checkpoint': 7, 'minimax-h3-image': 3 },
  render: { 'krea2-t2i': 0, 'flux2-klein': 1, 'qwen21-t2i': 2, 'anima-t2i': 8, 'sdxl-checkpoint': 8, 'minimax-h3-image': 3 },
  anime: { 'anima-t2i': 0, 'sdxl-checkpoint': 0.5, 'krea2-t2i': 9, 'flux2-klein': 10, 'qwen21-t2i': 10, 'minimax-h3-image': 11 },
  photo: { 'krea2-t2i': 0, 'flux2-klein': 1, 'qwen21-t2i': 2, 'sdxl-checkpoint': 4, 'anima-t2i': 20, 'minimax-h3-image': 3 },
  lettering: { 'qwen21-t2i': 0, 'flux2-klein': 3, 'krea2-t2i': 4, 'anima-t2i': 12, 'sdxl-checkpoint': 14, 'minimax-h3-image': 2.5 }
}

/** SDXL-family checkpoint files made for anime / illustration, and photoreal ones (by file name or base model). */
export const ANIME_CHECKPOINT = /illustrious|noob|pony|anime|animagine|\bwai|hassaku|anything|counterfeit|\bil[-_ ]/i
export const PHOTO_CHECKPOINT = /juggernaut|realvis|realistic|photon|epicreal|zavy|cyberrealistic|leosam|copax|photo|\breal/i

/** The intent in a few words, for plan reasons ("anime", "a photo", "lettering"). */
export function intentLabel(style: ImageStyle | undefined, lettering: boolean): string {
  const s = style === 'anime' ? 'anime / illustration' : style === 'photo' ? 'photo-real' : style === 'art' ? 'painterly' : style === 'render' ? '3D render' : style === 'lettering' ? 'lettering' : ''
  return [s, lettering && style !== 'lettering' ? 'with lettering' : ''].filter(Boolean).join(' ')
}
