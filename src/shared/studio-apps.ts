// The open-source Higgsfield apps from Comfy's "Open Source Higgsfield" challenge, built into Stitch: each one's own
// code ships in the installer (`npm run studio-apps` → resources/studio-apps, pinned in studio-apps/pin.json), runs on
// Stitch's own ComfyUI (their node packs load from `~/.stitch/studio-apps/nodes`, their jobs go through a Comfy API v2
// proxy in front of it), opens inside Stitch (Studio → Apps) and keeps itself current from its repo — every app and
// every node pack, tested before it's switched to (`src/main/services/studio-apps`). Only open-weights apps: the ones
// that rely on closed APIs (Scenario's Alter and Kinetic Film, BeatDesign's BeatAPI generation, Seedance workflows)
// aren't here. Models: each app's own installer code names the files it loads and where they come from (Hugging Face
// repo + path); `studioModels` reads them out of it, so an update that changes them is followed, and Stitch matches
// them against the files already on the PC before offering to download the rest.

export type StudioAppId = 'openjutsu' | 'freefield' | 'reangle' | 'openfield' | 'backlot' | 'openkatana' | 'paintaplate' | 'oscanvas' | 'comfyart'

/** How an app runs: its own Node server, its own Python server, or pages a ComfyUI node pack serves. */
export type StudioRuntime = 'node' | 'python' | 'comfy'

export interface StudioAppDef {
  id: StudioAppId
  name: string
  by: string
  repo: string
  license: string
  /** The Higgsfield feature it rebuilds. */
  rebuilds: string
  /** One line for its card. */
  blurb: string
  /** What it does, a few sentences. */
  about: string[]
  area: 'video' | 'image' | 'canvas' | 'edit' | 'vfx' | 'studio'
  runtime: StudioRuntime
  /** The node packs it needs in ComfyUI (folders in pin.json's packs). */
  packs: string[]
  /** Needs these packs only for some features (installed with the rest, a failure there doesn't stop the app). */
  optionalPacks?: string[]
  /** Talks to ComfyUI through comfy-api-proxy (the Comfy API v2), not ComfyUI's own API. */
  proxy?: boolean
  /** The page to open (relative to its server, or to ComfyUI for `comfy` apps). */
  page: string
  /** Oldest ComfyUI it runs on. */
  comfy?: string
  /** VRAM it was built and tested on (GB) — under this, renders may run out of memory. */
  vramGb?: number
  /** Ships in the installer. ComfyArt doesn't: its canvas is tldraw, whose licence forbids production use without a key. */
  bundled: boolean
  /** Installed from the Comfy Registry through ComfyUI Manager instead (ComfyArt). */
  registry?: string
  /** Model files that make its main feature work — the "recommended" download. Everything else it names is optional. */
  core?: string[]
  /** Where its own model list lives in its code (`studioModels` reads it). */
  models: StudioModelSource[]
  /** Sources for files its code names without saying where they come from (found on Hugging Face by hand). */
  sources?: StudioModel[]
  /** Caveats the page shows. */
  notes?: string[]
}

export type StudioModelSource =
  | { kind: 'freefield-packs' }
  | { kind: 'py-tuples'; file: string }
  | { kind: 'ts-objects'; file: string }
  | { kind: 'shell-get'; file: string }
  | { kind: 'hf-urls'; file: string }
  | { kind: 'md-tables'; file: string }

export const STUDIO_APPS: StudioAppDef[] = [
  {
    id: 'openjutsu',
    name: 'OPENjutsu',
    by: 'D3voz',
    repo: 'D3voz/openjutsu',
    license: 'MIT',
    rebuilds: 'Genjutsu',
    area: 'video',
    blurb: 'Swap a person, an outfit, a prop or the background in a video — the camera, cuts, motion and sound stay.',
    about: [
      'Drop a video and a character photo and the main person is replaced by your character, with the same moves, framing and soundtrack. Several people can each get their own photo, matched per shot.',
      'Object swap changes what SAM 3.1 tracks (hair, a jacket, a car), removes it, or changes the background around a person. From picture poses your character in the video frame first; Relight changes the light in the same pass. Fix faces redraws small faces at close-up size.',
      'Runs MiniMax H3 for the video, SAM 3.1 to track people and Qwen3-VL 8B to describe the pictures and shots.'
    ],
    runtime: 'node',
    proxy: true,
    page: '/',
    comfy: '0.41.2',
    vramGb: 16,
    bundled: true,
    packs: ['ComfyUI-MiniMaxH3-Context-Loop', 'ComfyUI-Fantastic-MiniMaxH3-PromptBuilder', 'ComfyUI-KJNodes', 'ComfyUI-VideoHelperSuite', 'comfyui-h3-oneclick-swap', 'comfyui-websocket-reconnect-fix'],
    optionalPacks: ['comfyui_controlnet_aux', 'SolarRenderer', 'ComfyUI-H3-FaceRefine', 'ComfyUI-Impact-Pack', 'comfyui-image-detail-contrast', 'Orion4D_FXMax'],
    core: [
      'minimax_h3_ref2va_pruned_int8_convrot.safetensors',
      'minimax_h3_DMAD_4step_full_lora_avg_rank_39_bf16.safetensors',
      'qwen3vl_32b_minimax_h3_int4_convrot.safetensors',
      'qwen3vl_8b_int8_convrot.safetensors',
      'minimax_h3_video_vae_int8_convrot.safetensors',
      'minimax_h3_audio_vae_fp32.safetensors',
      'sam3.1_multiplex_fp16.safetensors'
    ],
    models: [
      { kind: 'md-tables', file: 'README.md' },
      { kind: 'hf-urls', file: 'README.md' },
      { kind: 'hf-urls', file: 'components/welcome.tsx' },
      { kind: 'hf-urls', file: 'components/from-picture.tsx' }
    ],
    sources: [
      { file: 'minimax_h3_DMAD_4step_full_lora_avg_rank_39_bf16.safetensors', folder: 'loras', repo: 'Kijai/MiniMax-H3-experimental', path: 'loras/minimax_h3_DMAD_4step_full_lora_avg_rank_39_bf16.safetensors', gb: 0.37 },
      { file: 'qwen3vl_32b_minimax_h3_int4_convrot.safetensors', folder: 'text_encoders', repo: 'Merserk/MiniMax-H3-INT4-ConvRot', path: 'qwen3vl_32b_minimax_h3_int4_convrot.safetensors', gb: 14.95 },
      { file: 'face_yolov8m.pt', folder: 'ultralytics/bbox', repo: 'Bingsu/adetailer', path: 'face_yolov8m.pt', gb: 0.05, optional: true, for: ['Fix faces'], license: 'AGPL-3.0' },
      { file: 'person_yolov8m-seg.pt', folder: 'ultralytics/segm', repo: 'Bingsu/adetailer', path: 'person_yolov8m-seg.pt', gb: 0.05, optional: true, for: ['Fix faces'], license: 'AGPL-3.0' },
      { file: 'sam_vit_b_01ec64.pth', folder: 'sams', repo: 'ybelkada/segment-anything', path: 'checkpoints/sam_vit_b_01ec64.pth', gb: 0.38, optional: true, for: ['Fix faces'], license: 'Apache-2.0' }
    ],
    notes: ['Fix faces uses InsightFace’s buffalo_l (non-commercial research only) and AGPL YOLO weights.', 'Mirrors and reflections of the person don’t work yet.']
  },
  {
    id: 'freefield',
    name: 'Freefield',
    by: 'neuregex',
    repo: 'neuregex/freefield',
    license: 'MIT',
    rebuilds: 'The Higgsfield app suite',
    area: 'studio',
    blurb: '120 Higgsfield-style apps — image, video, VFX and audio — each one a ComfyUI workflow on open weights.',
    about: [
      'Create Image, Cinema Studio, Edit, Inpaint, Relight, Upscale, Create Video, Extend, VFX (clean plate, day to night, water), Transitions, Camera Controls, Genjutsu, Reframe, SDR to HDR, Mixed Media, Morph, Dub, Effects, Music, Sound FX, Recast, Motion Transfer, Reshoot, Speak, Soul ID and 72 one-click template apps.',
      'Every app is a folder with a manifest and a ComfyUI workflow, so they also show up in Stitch’s own Generate page as models of their own.',
      'Runs FLUX 3 Image Klein, LTX-2.5, MiniMax H3, Wan 2.1 / 2.2, Krea 2, Qwen Image Edit, SeedVR2, SCAIL-2, MiniMax Music 3 and Stable Audio 3, installed pack by pack.'
    ],
    runtime: 'node',
    proxy: true,
    page: '/',
    comfy: '0.42.0',
    vramGb: 24,
    bundled: true,
    packs: ['ComfyUI-LTXVideo', 'ComfyUI-CrossViewWarp'],
    models: [{ kind: 'freefield-packs' }],
    notes: ['Some apps need more than 24 GB (H3 Video, Reshoot, Dub) — the How it works tab of each app says what it measured.']
  },
  {
    id: 'reangle',
    name: 'ReAngle',
    by: 'Tekholms-LW',
    repo: 'Tekholms-LW/ReAngle',
    license: 'Apache-2.0',
    rebuilds: 'Angles 2.0 / Re-shoot',
    area: 'video',
    blurb: 'Re-shoot any clip from a new camera angle: draw the camera path in the clip’s own 3D space.',
    about: [
      'The first frame is lifted into a depth mesh; drag the camera, add keyframes and scrub a live warped preview — or start from orbit, low / high, push / pull, truck, crane or freeze-time presets.',
      'The whole clip is depth-estimated (Video Depth Anything), warped along the path and rendered by LTX-2.5 through the Layout-to-Render IC-LoRA. Revealed areas are filled from the background, long clips are chunked without drift and the original sound is kept.',
      'Small moves (10–20°) work best; one-click 9:16 social export with a before / after wipe.'
    ],
    runtime: 'python',
    page: '/',
    vramGb: 12,
    bundled: true,
    packs: ['ComfyUI-LTXVideo', 'ComfyUI-GGUF', 'ComfyUI-VideoHelperSuite', 'ComfyUI-Video-Depth-Anything', 'comfyui-reangle'],
    core: [
      'ltx-2.5-22b-distilled-Q4_K_M.gguf',
      'ltx-2.5-video-vae-bf16.safetensors',
      'ltx-2.5-audio-vae-bf16.safetensors',
      'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors',
      'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors',
      'ltx-2.5-22b-ic-lora-layout-to-render-1.0.safetensors',
      'video_depth_anything_vits.pth'
    ],
    models: [{ kind: 'md-tables', file: 'README.md' }],
    notes: ['Under 12 GB of VRAM it refuses to render.']
  },
  {
    id: 'openfield',
    name: 'OpenField',
    by: 'wexloops',
    repo: 'wexloops/openfield',
    license: 'MIT',
    rebuilds: 'The all-in-one studio',
    area: 'studio',
    blurb: 'Video, stills and 3D in one studio: Director, Scene, Stage, Mirror, Reshoot, Effects, Upscale, HDR — every take opens as its ComfyUI workflow.',
    about: [
      'Create video from text or a picture with 28 motion presets, stills on Qwen-Image or FLUX.2, seamless loops with a seam meter, textured 3D objects and soundtracks.',
      'Direct with genre, camera, framing, light, film stock and an era scrubber; write a scene and a local model plans 2–6 shots; block a shot in 3D (Stage) and it renders moving like the blocking; save a cast and @mention it.',
      'Transform with Mirror (your move onto any character), Reshoot, Effects, Edit, New angle, Relight, Expand and Speak; finish with Upscale, Extend, Transitions and HDR / EXR masters. 31 MCP tools let agents run every app.'
    ],
    runtime: 'node',
    proxy: true,
    page: '/',
    comfy: '0.38.0',
    vramGb: 24,
    bundled: true,
    packs: ['ComfyUI-VideoHelperSuite', 'ComfyUI-LTXVideo', 'ComfyUI-KJNodes', 'ComfyUI-Frame-Interpolation'],
    optionalPacks: ['comfyui_controlnet_aux', 'ComfyUI-CrossViewWarp', 'ComfyUI-SeedVR2_VideoUpscaler'],
    models: [{ kind: 'ts-objects', file: 'server/models.ts' }],
    notes: ['Video wants 24 GB (720p); 12–16 GB runs stills. MiniMax H3 and FLUX.2 are opt-in bundles (H3 isn’t licensed in the US, EU, UK and South Korea; FLUX.2 dev is non-commercial).']
  },
  {
    id: 'backlot',
    name: 'Backlot',
    by: 'Arfolomew',
    repo: 'Arfolomew/backlot',
    license: 'MIT',
    rebuilds: 'Cinema Studio',
    area: 'video',
    blurb: 'A cinema studio for a 16 GB card: 30 one-click camera moves, cinema-style pickers, 360° orbit and character swap.',
    about: [
      'MiniMax H3 video with sound — text or a picture to video, up to 9 reference images and 3 audio clips, latent chaining for scenes of any length — plus LTX-2.5 for fast drafts.',
      'Moves: push in, dolly zoom, orbit, FPV drone, crane, whip pan, earth zoom out and more, each with the prompt the Camera Motion LoRA was trained on. Cinema Studio: genre, era, light, camera body, lens, aperture and pacing as one multi-shot H3 prompt.',
      'Stills on Krea 2 Turbo, Qwen Image 2.1, Qwen Image Edit 2511 and MOSS-Image (posters, layout), 96-position camera angles, relight, cutouts, SeedVR2 4K upscale, YuE2 songs and Stable Audio 3 effects.'
    ],
    runtime: 'python',
    proxy: true,
    page: '/',
    comfy: '0.42.0',
    vramGb: 16,
    bundled: true,
    packs: ['ComfyUI-GGUF', 'ComfyUI-KJNodes', 'ComfyUI-H3-Multishot', 'ComfyUI-H3-Motion-Context', 'ComfyUI-Frame-Interpolation', 'ComfyUI-SeedVR2_VideoUpscaler'],
    optionalPacks: ['comfyui-krea2edit', 'h3-relay'],
    models: [{ kind: 'shell-get', file: 'setup/download-models.sh' }],
    notes: ['Built and measured on Linux; on Windows it runs the same Python app.']
  },
  {
    id: 'openkatana',
    name: 'OpenKatana',
    by: 'rk0neki',
    repo: 'rk0neki/OpenKatana',
    license: 'Apache-2.0',
    rebuilds: 'Katana',
    area: 'edit',
    blurb: 'Code-driven editing and motion design: cuts to the beat, transitions, typography and 3D scenes, written by an agent.',
    about: [
      'Your photos, footage and music in, a finished edit out: cuts, speed ramps, transitions, camera moves, beat analysis, audio mixing, animated lettering, masks and effects — all in one editable project.',
      'Code-authored WebGL 3D scenes, materials, lights, camera paths and morphs; Studio to review and refine; 74 tools that Stitch’s own agents can call.',
      'No GPU needed for editing and rendering; ComfyUI Apps (Full workflow, Video to edit…) and its 87 nodes connect local generation to the edit.'
    ],
    runtime: 'python',
    page: '/',
    bundled: true,
    packs: ['openkatana'],
    // editing and rendering need no model; its ComfyUI Apps use whatever models the workflow connected to them loads
    models: [],
    notes: ['Rendering uses a Chromium browser: Stitch points it at Microsoft Edge.']
  },
  {
    id: 'paintaplate',
    name: 'Paint a Plate',
    by: 'AInVFX',
    repo: 'AInVFX/ainvfx-paintaplate',
    license: 'Apache-2.0',
    rebuilds: 'Draw to Edit',
    area: 'vfx',
    blurb: 'Paint on the first frame of a shot to erase, add or relight — the edit carries through the whole shot.',
    about: [
      'Paint adds what you describe, Erase removes the object under your stroke (SAM 3.1 finds all of it), Light relights the shot from where you paint. FLUX 3 Image Klein edits the first frame in seconds, LTX-2.5 carries it through the shot.',
      'Fluid shots: paint flat blobs on a blank plate and ainvfx-fluid turns them into smoke, steam, fire, explosions, dust, fog or clouds.',
      'Reviews at the plate’s own quality through OpenColorIO and exports in the plate’s format — EXR, bit depth, frame numbers, timecode, audio and layers, untouched pixels identical.'
    ],
    runtime: 'comfy',
    page: '/extensions/ainvfx-paintaplate/paintaplate.html',
    comfy: '0.43.0',
    vramGb: 32,
    bundled: true,
    packs: ['ainvfx-paintaplate', 'ComfyUI-LTXVideo'],
    core: [
      'flux3-image-klein-int8-convrot.safetensors',
      'qwen3vl_4b_int8_convrot.safetensors',
      'qwen3.5_9b_flux3_prompt_upsampler_w4a8.safetensors',
      'flux2-vae.safetensors',
      'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors',
      'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors',
      'ltx-2.5-video-vae-conv-bf16.safetensors',
      'ltx-2.5-audio-vae-bf16.safetensors',
      'ltx-2.3-22b-ic-lora-in-outpainting-0.9.safetensors',
      'LTX25_Ripple_v11.safetensors',
      'sam3.1_multiplex_fp16.safetensors',
      'taeltx2_3.safetensors'
    ],
    models: [{ kind: 'py-tuples', file: 'get_models.py' }],
    notes: ['Recommended and tested with 32 GB of VRAM or more.']
  },
  {
    id: 'oscanvas',
    name: 'Open Source Canvas',
    by: 'Raphael Liu (raph651)',
    repo: 'raph651/open-source-canvas',
    license: 'MIT',
    rebuilds: 'Canvas',
    area: 'canvas',
    blurb: 'An infinite node board: prompts, references and models in, finished images and clips out.',
    about: [
      'Prompt, Image, Model, Output and Note nodes with typed connections; templates for a music video, a marketing film and more; @ references between nodes; every render kept in a history strip; chains where one node’s picture becomes the next one’s first frame.',
      'Boards autosave and export as JSON; comments and reactions pin to nodes.'
    ],
    runtime: 'node',
    page: '/',
    comfy: '0.40.0',
    bundled: true,
    packs: [],
    models: [{ kind: 'hf-urls', file: 'src/data.ts' }]
  },
  {
    id: 'comfyart',
    name: 'ComfyArt',
    by: 'jtydhr88',
    repo: 'jtydhr88/ComfyArt',
    license: 'MIT (its canvas: the tldraw licence)',
    rebuilds: 'Canvas',
    area: 'canvas',
    blurb: 'A design canvas with layers, text, vectors, mockups and a design agent — every image, video, audio and 3D model generated locally.',
    about: [
      'Artboards, auto layout, rich text, a pen tool and boolean shapes; image tools (edit, upscale, cut out, erase, inpaint, angles, expand, split layers, vectorize); Edit Elements turns a flat poster back into editable layers; product mockups.',
      'Video from text, frames or up to 9 references, music, voiceovers and 3D models as cards; an agent that works the canvas through MCP.'
    ],
    runtime: 'comfy',
    page: '/comfyart/',
    bundled: false,
    registry: 'comfyart',
    packs: [],
    // ComfyArt checks and names its own models on its page (most are the ones Stitch's own models page offers)
    models: [],
    notes: [
      'Not in Stitch’s installer: its canvas is the tldraw SDK, whose licence doesn’t allow production use without a tldraw licence key — Stitch installs it from the Comfy Registry when you ask, the way ComfyUI Manager does, and it runs in tldraw’s development mode (a small badge).'
    ]
  }
]

export const studioApp = (id: string): StudioAppDef | undefined => STUDIO_APPS.find((a) => a.id === id)

// ─── Status ──────────────────────────────────────────────────────────────────

export type StudioStep = 'unpacking' | 'python' | 'packs' | 'restarting' | 'starting'

export interface StudioModel {
  /** File name ComfyUI must see (what the app's workflows load). */
  file: string
  /** ComfyUI models folder key (diffusion_models, loras, vae…); a sub folder after a slash (`loras/h3-tier2`). */
  folder: string
  repo?: string
  /** Path inside the Hugging Face repo. */
  path?: string
  revision?: string
  gb?: number
  gated?: boolean
  optional?: boolean
  /** Which features / packs / bundles need it. */
  for?: string[]
  license?: string
}

/** A model file as this PC has it. */
export interface StudioModelState extends StudioModel {
  /** Where it already is (any folder Stitch's ComfyUI reads) — maybe as the same model in another precision. */
  have?: string
  /** It's there as this file: the same model in another precision (`@shared/model-variants`), used in its place. */
  haveAs?: string
  /** Downloading now: 0–1. */
  progress?: number
  /** No known source: the app names it, but its code says nowhere where to get it. */
  noSource?: boolean
  /** Part of the recommended set. */
  core?: boolean
}

export interface StudioAppUpdate {
  state: 'idle' | 'checking' | 'downloading' | 'building' | 'testing' | 'ready' | 'error'
  /** A newer version than the one in use. */
  latest?: string
  progress?: number
  error?: string
  checkedAt?: number
  /** The last update that came in, by itself or by hand. */
  updatedAt?: number
}

export interface StudioAppStatus {
  id: StudioAppId
  /** Its code is on this PC: the bundled version or an update. */
  installed: boolean
  version?: string
  commit?: string
  source?: 'bundled' | 'updated' | 'registry'
  /** Its ComfyUI node packs are in place (and their Python packages installed). */
  packsReady: boolean
  /** Node packs it needs that aren't there yet / failed to load in ComfyUI. */
  packsMissing: string[]
  packsFailed: string[]
  /** Set up = code unpacked + its Python environment + node packs. */
  ready: boolean
  state: 'stopped' | 'setting-up' | 'starting' | 'running' | 'error'
  step?: StudioStep
  stepLabel?: string
  progress?: number
  error?: string
  /** Where its page answers (running). */
  url?: string
  /** The ComfyUI it uses. */
  comfy?: string
  /** That ComfyUI's version is older than the app needs. */
  comfyTooOld?: string
  update: StudioAppUpdate
  log: string[]
  /** Its card's picture (a JPEG made from the first picture of its README on GitHub); none = Stitch's own art. */
  thumb?: string
}

export interface StudioAppsStatus {
  apps: StudioAppStatus[]
  /** settings.studioApps.autoUpdate (default on). */
  autoUpdate: boolean
  /** Stitch's ComfyUI isn't set up / running: apps can't render. */
  comfy: 'ready' | 'stopped' | 'missing'
  home: string
}

/** What a finished render of an app job landed as in the library. */
export interface StudioAppOutput {
  app: StudioAppId
  assetIds: string[]
}

// ─── Reading each app's own model list ───────────────────────────────────────

/** ComfyUI models folder keys an app's files go into. */
export const STUDIO_FOLDERS = [
  'checkpoints',
  'diffusion_models',
  'unet',
  'loras',
  'vae',
  'vae_approx',
  'text_encoders',
  'clip',
  'clip_vision',
  'controlnet',
  'model_patches',
  'upscale_models',
  'latent_upscale_models',
  'embeddings',
  'geometry_estimation',
  'background_removal',
  'audio_encoders',
  'sams',
  'ultralytics',
  'insightface',
  'videodepthanything',
  'SEEDVR2'
] as const

const FOLDER_ALIAS: Record<string, string> = { unet: 'diffusion_models', clip: 'text_encoders', seedvr2: 'SEEDVR2', videodepth: 'videodepthanything' }
const MODEL_FILE = /([A-Za-z0-9_.+\-]+\.(?:safetensors|gguf|pth|pt|ckpt|bin|onnx|sft))/

/** A folder key from a folder name or a path in a repo (`split_files/diffusion_models/x` → diffusion_models). */
export function folderOf(text: string): string | undefined {
  const parts = text.replace(/\\/g, '/').split('/').filter(Boolean)
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i].replace(/^models\//, '')
    const hit = STUDIO_FOLDERS.find((f) => f.toLowerCase() === p.toLowerCase())
    if (hit) {
      const key = FOLDER_ALIAS[hit.toLowerCase()] ?? hit
      // ultralytics/bbox, loras/h3-tier2: the sub folder is part of where it goes
      const sub = parts[i + 1] && !MODEL_FILE.test(parts[i + 1]) && (key === 'ultralytics' || key === 'loras') ? `/${parts[i + 1]}` : ''
      return key + sub
    }
  }
  return undefined
}

const fileName = (p: string): string => p.replace(/\\/g, '/').split('/').pop() ?? p

function add(out: Map<string, StudioModel>, m: StudioModel): void {
  const key = m.file.toLowerCase()
  const prev = out.get(key)
  if (!prev) return void out.set(key, m)
  out.set(key, {
    ...prev,
    repo: prev.repo ?? m.repo,
    path: prev.path ?? m.path,
    revision: prev.revision ?? m.revision,
    gb: prev.gb ?? m.gb,
    gated: prev.gated || m.gated,
    optional: prev.optional === false || m.optional === false ? false : prev.optional ?? m.optional,
    for: [...new Set([...(prev.for ?? []), ...(m.for ?? [])])],
    license: prev.license ?? m.license
  })
}

/** Freefield's packs/*.json: each pack's models with repo, size, licence and the apps that use them. */
export function fromFreefieldPacks(packs: { pack: string; models?: { repo: string; file: string; dir: string; gb?: number; name: string; gated?: boolean; license?: string; optional?: boolean }[] }[]): StudioModel[] {
  const out = new Map<string, StudioModel>()
  for (const p of packs)
    for (const m of p.models ?? [])
      add(out, { file: m.name, folder: FOLDER_ALIAS[m.dir.toLowerCase()] ?? m.dir, repo: m.repo, path: m.file, gb: m.gb, gated: !!m.gated, optional: true, for: [p.pack], license: m.license })
  return [...out.values()]
}

/** Python tuples `("repo", "path", "folder")` + a REVISIONS dict + an OPTIONAL tuple of names (Paint a plate's get_models.py). */
export function fromPyTuples(text: string): StudioModel[] {
  const out = new Map<string, StudioModel>()
  const revs = new Map<string, string>()
  for (const m of text.matchAll(/"([\w.-]+\/[\w.-]+)":\s*"([0-9a-f]{7,40})"/g)) revs.set(m[1], m[2])
  const optionalNames = new Set<string>()
  const opt = /OPTIONAL\s*=\s*\(([^)]*)\)/.exec(text)?.[1] ?? ''
  const consts = new Map<string, string[]>()
  for (const m of text.matchAll(/^([A-Z_]+)\s*=\s*\(?\s*((?:"[^"]+"\s*,?\s*)+)\)?/gm)) consts.set(m[1], [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]))
  for (const tok of opt.split(/[,\s*]+/).filter(Boolean)) {
    const q = /"([^"]+)"/.exec(tok)?.[1]
    if (q) optionalNames.add(q.toLowerCase())
    for (const n of consts.get(tok) ?? []) optionalNames.add(n.toLowerCase())
  }
  for (const m of text.matchAll(/\(\s*"([\w.-]+\/[\w.-]+)"\s*,\s*"([^"]+\.(?:safetensors|gguf|pth|pt|ckpt|bin))"\s*,\s*"([\w./-]+)"\s*\)/g)) {
    const file = fileName(m[2])
    add(out, { file, folder: FOLDER_ALIAS[m[3].toLowerCase()] ?? m[3], repo: m[1], path: m[2], revision: revs.get(m[1]), optional: optionalNames.has(file.toLowerCase()) })
  }
  return [...out.values()]
}

/** TS objects `{ file: '…', dir: '…', repo: '…', path: '…', gb: n, gated: true }` grouped by `id: '…'` bundles (OpenField's server/models.ts). */
export function fromTsObjects(text: string): StudioModel[] {
  const out = new Map<string, StudioModel>()
  // Each bundle: `{ id: 'x', … optional: true?, … files: [ … ] }` — bundle ids and optional flags apply to the files after them.
  const bundles = [...text.matchAll(/\bid:\s*'([\w-]+)'/g)].map((m) => ({ id: m[1], at: m.index ?? 0 }))
  const optionalAt = [...text.matchAll(/\boptional:\s*true/g)].map((m) => m.index ?? 0)
  const put = (at: number, file: string, dir: string, repo: string, path: string, gb: string, gated: boolean): void => {
    const b = [...bundles].reverse().find((x) => x.at < at)
    const next = bundles.find((x) => x.at > (b?.at ?? -1))?.at ?? Infinity
    const optional = !!b && optionalAt.some((o) => o > b.at && o < next)
    add(out, { file: fileName(file), folder: FOLDER_ALIAS[dir.toLowerCase()] ?? dir, repo, path, gb: Number(gb), gated, optional, for: b ? [b.id] : [] })
  }
  // spelled out, or through a helper: `{ file: '…', dir: '…', ...HF('repo', 'path', gb, gated) }`
  for (const m of text.matchAll(/\{\s*file:\s*'([^']+)',\s*dir:\s*'([^']+)',\s*repo:\s*'([^']+)',\s*path:\s*'([^']+)',\s*gb:\s*([\d.]+)(,\s*gated:\s*true)?/g)) put(m.index ?? 0, m[1], m[2], m[3], m[4], m[5], !!m[6])
  for (const m of text.matchAll(/\{\s*file:\s*'([^']+)',\s*dir:\s*'([^']+)',\s*\.\.\.\w+\(\s*'([^']+)',\s*'([^']+)',\s*([\d.]+)(?:,\s*(true|false))?\s*\)/g)) put(m.index ?? 0, m[1], m[2], m[3], m[4], m[5], m[6] === 'true')
  return [...out.values()]
}

/** Shell lines `get <repo> <path> <folder>`; indented ones (inside an `if`) are optional (Backlot's download-models.sh). */
export function fromShellGet(text: string): StudioModel[] {
  const out = new Map<string, StudioModel>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\s*)get\s+([\w.-]+\/[\w.-]+)\s+(\S+)\s+(\S+)/.exec(line)
    if (!m) continue
    const folder = m[4].replace(/\/+$/, '')
    const top = folder.split('/')[0]
    add(out, { file: fileName(m[3]), folder: (FOLDER_ALIAS[top.toLowerCase()] ?? top) + folder.slice(top.length), repo: m[2], path: m[3], optional: m[1].length > 0 })
  }
  return [...out.values()]
}

/** Hugging Face file URLs anywhere (`https://huggingface.co/<repo>/resolve/<rev>/<path>`), folder from the path. */
export function fromHfUrls(text: string): StudioModel[] {
  const out = new Map<string, StudioModel>()
  for (const m of text.matchAll(/https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/(?:resolve|blob)\/([\w.-]+)\/([^\s"'`)?#]+\.(?:safetensors|gguf|pth|pt|ckpt|bin|onnx))/g)) {
    const folder = folderOf(m[3])
    if (!folder) continue
    add(out, { file: fileName(m[3]), folder, repo: m[1], path: m[3], ...(/^[0-9a-f]{40}$/.test(m[2]) ? { revision: m[2] } : {}), optional: true })
  }
  return [...out.values()]
}

/**
 * Markdown table rows that name a model file: its folder from a folder cell (`diffusion_models`, `models/unet/`) or the
 * file's path, its repo from a Hugging Face link in the row (READMEs of OPENjutsu, ReAngle, ComfyArt).
 */
export function fromMarkdownTables(text: string): StudioModel[] {
  const out = new Map<string, StudioModel>()
  for (const row of text.split(/\r?\n/).filter((l) => /^\s*\|/.test(l))) {
    const cells = row.split('|').map((c) => c.trim())
    const repo = /huggingface\.co\/([\w.-]+\/[\w.-]+)/.exec(row)?.[1]?.replace(/\/(?:blob|resolve|tree)$/, '')
    // a cell that is a folder (`diffusion_models`, `ultralytics/bbox`)
    let rowFolder: string | undefined
    for (const c of cells) {
      if (MODEL_FILE.test(c)) continue
      const f = folderOf(c.replace(/[`*]/g, '').replace(/^models\//, ''))
      if (f) {
        rowFolder = f
        break
      }
    }
    for (const cell of cells) {
      // a folder named next to the file in its own cell: (`models/unet/`), (text_encoders)
      const near = [...cell.matchAll(/\(\s*`?(?:models\/)?([\w./-]+?)\/?`?\s*\)/g)].map((x) => folderOf(x[1])).find(Boolean)
      for (const m of cell.matchAll(/`([^`]+\.(?:safetensors|gguf|pth|pt|ckpt|bin|onnx))`/g)) {
        const name = fileName(m[1])
        const f = folderOf(m[1]) ?? near ?? rowFolder
        // without a folder it can still be placed when another list knows the file (`resolveModels`)
        add(out, { file: name, folder: f ?? '', ...(repo ? { repo } : {}), optional: true })
      }
    }
  }
  return [...out.values()]
}

/** Every model an app's code names, from its sources (`files`: path → text, read by the caller), core files marked. */
export function studioModels(app: StudioAppDef, files: Record<string, string>, freefieldPacks?: Parameters<typeof fromFreefieldPacks>[0]): StudioModel[] {
  const out = new Map<string, StudioModel>()
  for (const src of app.models) {
    const text = 'file' in src ? files[src.file] : undefined
    const list =
      src.kind === 'freefield-packs'
        ? fromFreefieldPacks(freefieldPacks ?? [])
        : !text
          ? []
          : src.kind === 'py-tuples'
            ? fromPyTuples(text)
            : src.kind === 'ts-objects'
              ? fromTsObjects(text)
              : src.kind === 'shell-get'
                ? fromShellGet(text)
                : src.kind === 'hf-urls'
                  ? fromHfUrls(text)
                  : fromMarkdownTables(text)
    for (const m of list) add(out, m)
  }
  // hand-found sources win over what a table row guessed (one row can name two folders for two files)
  for (const s of app.sources ?? []) {
    const key = s.file.toLowerCase()
    out.set(key, { ...(out.get(key) ?? {}), ...s, for: [...new Set([...(out.get(key)?.for ?? []), ...(s.for ?? [])])] })
  }
  const core = new Set((app.core ?? []).map((f) => f.toLowerCase()))
  // a core file its tables named without an extension or a folder: `resolveModels` finds it in the other lists
  for (const f of app.core ?? []) if (!out.has(f.toLowerCase())) out.set(f.toLowerCase(), { file: f, folder: folderOf(f) ?? '' })
  return [...out.values()].map((m) => (core.size ? { ...m, optional: !core.has(m.file.toLowerCase()) } : m))
}

/** Fill in repos / paths / sizes a model list left out from what other lists know about the same file name. */
export function resolveModels(list: StudioModel[], known: StudioModel[]): StudioModel[] {
  const by = new Map<string, StudioModel>()
  for (const k of known) {
    const key = k.file.toLowerCase()
    const prev = by.get(key)
    if (!prev || (!prev.repo && k.repo) || (!prev.gb && k.gb)) by.set(key, { ...prev, ...k, repo: k.repo ?? prev?.repo, gb: k.gb ?? prev?.gb })
  }
  return list.map((m) => {
    const k = by.get(m.file.toLowerCase())
    if (!k) return m
    return { ...m, folder: m.folder || k.folder, repo: m.repo ?? k.repo, path: m.path ?? (m.repo && m.repo !== k.repo ? undefined : k.path), revision: m.revision ?? (m.repo && m.repo !== k.repo ? undefined : k.revision), gb: m.gb ?? k.gb, gated: m.gated ?? k.gated, license: m.license ?? k.license }
  })
}

/** Version strings: releases ("1.0.5") or dated commits ("2026.10.30-7fe118b"). >0 when a is newer. */
export function compareStudioVersions(a: string | undefined, b: string | undefined): number {
  if (!a) return b ? -1 : 0
  if (!b) return 1
  const pa = a.split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x))
  const pb = b.split(/[.\-+]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x))
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i]
    const y = pb[i]
    if (x === y) continue
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return 1
    if (typeof y === 'number') return -1
    return 0
  }
  return 0
}

const BADGE = /shields\.io|badgen\.net|badge\.fury\.io|\/badges?[/.?]|badge\.svg|\/actions\/workflows\/|codecov\.io|travis-ci|circleci\.com|star-history|visitor-badge|komarev|hits\.|producthunt\.com|discord(app)?\.com\/api|buymeacoffee|ko-fi\.com\/img|\.svg([?#]|$)/i
const LOGO = /logo|wordmark|icon|favicon|brand|title|avatar|mark[-_.]/i

/**
 * A pack's requirements with its GitHub `git+` dependencies as GitHub's source archives of the same commit / branch:
 * uv needs the Git program for `git+` (Impact-Pack's `git+https://github.com/facebookresearch/sam2`), and plenty of
 * PCs have none. A name (`x @ git+…` or `#egg=x`) and environment markers stay, `subdirectory=` too; other hosts as
 * they were.
 */
export function gitFreeRequirements(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const m = /^(\s*)(?:([A-Za-z0-9][\w.-]*(?:\[[^\]]*\])?)\s*@\s*)?git\+https?:\/\/github\.com\/([^/\s]+)\/([^@#\s;]+?)(?:\.git)?(?:@([^#\s;]+))?(?:#([^\s;]*))?(\s*;.*)?\s*$/i.exec(line)
      if (!m) return line
      const [, indent, name, owner, repo, ref, frag, marker] = m
      const opts = new URLSearchParams(frag ?? '')
      const who = name ?? opts.get('egg') ?? undefined
      const sub = opts.get('subdirectory')
      return `${indent}${who ? `${who} @ ` : ''}https://github.com/${owner}/${repo}/archive/${ref ?? 'HEAD'}.tar.gz${sub ? `#subdirectory=${sub}` : ''}${marker ?? ''}`
    })
    .join('\n')
}

/** A README picture's address as a file GitHub serves (relative paths against the repo at `ref`). */
function rawUrl(u: string, repo: string, ref: string): string {
  const s = u.trim().replace(/^<|>$/g, '')
  const blob = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|raw)\/(.+)$/i.exec(s)
  if (blob) return `https://raw.githubusercontent.com/${blob[1]}/${blob[2].replace(/\?raw=true$/, '')}`
  if (/^https?:\/\//i.test(s)) return s
  const path = s.replace(/^\.?\//, '').split('#')[0]
  return `https://raw.githubusercontent.com/${repo}/${ref}/${path.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * The pictures an app's README shows, best first — screenshots, demos and hero pictures before logos and wordmarks;
 * badges, SVGs (badges and logos), data: URLs and anything inside HTML comments left out.
 */
export function readmeImages(md: string, repo: string, ref: string): { url: string; logo: boolean }[] {
  const text = md.replace(/<!--[\s\S]*?-->/g, '')
  const found: string[] = []
  const re = /!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)|<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']|<video\b[^>]*?\bposter\s*=\s*["']([^"']+)["']/gi
  for (const m of text.matchAll(re)) {
    const u = m[1] ?? m[2] ?? m[3]
    if (u) found.push(u)
  }
  const out: { url: string; logo: boolean }[] = []
  for (const u of found) {
    if (BADGE.test(u) || /^data:/i.test(u)) continue
    const url = rawUrl(u, repo, ref)
    if (out.some((o) => o.url === url)) continue
    out.push({ url, logo: LOGO.test(u.split('/').pop() ?? u) })
  }
  return [...out.filter((o) => !o.logo), ...out.filter((o) => o.logo)]
}
