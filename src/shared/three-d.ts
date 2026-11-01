// The 3D studio's shared facts: the image → 3D models (TRELLIS.2, Pixal3D and Pixal3D multi-view — all run natively in
// ComfyUI 0.41+ — and Idol, which makes a Gaussian splat rather than a mesh, on ComfyUI 0.42's TripoSplat nodes), the views a multi-view model takes (and a character sheet's panels as views), what
// they need from a GPU, the skeletons a model can be rigged with (Mesh2Motion's, MIT code / CC0 rigs and animations)
// and the text → animation models. Pure: used by main (recipes, catalog), the renderer (studio, warnings) and app tools.

/** The image → 3D models. */
export type MeshModel = 'trellis2' | 'pixal3d' | 'pixal3d-mv' | 'idol' | 'hunyuan3d'

export interface MeshModelInfo {
  id: MeshModel
  /** Its built-in recipe (`services/comfy/recipes.ts`). */
  recipeId: string
  /** Its catalog entry (Models → install). */
  catalogId: string
  name: string
  by: string
  license: string
  url: string
  /** One line for the picker. */
  blurb: string
  /** What it's best at, for the picker's detail line. */
  good: string
  /** Takes several views of the subject (front, left, back, right); the others use the front picture alone. */
  views?: boolean
  /** Makes a Gaussian splat (.ply), not a mesh: it has no surface to clean or rig until "Make a mesh" gives it one. */
  splat?: boolean
  /** A model the user brought (`comfy/any-models.ts`): shown only while it's installed, nothing to download. */
  anyModel?: boolean
}

export const MESH_MODELS: MeshModelInfo[] = [
  {
    id: 'trellis2',
    recipeId: 'trellis2-3d',
    catalogId: 'trellis-2',
    name: 'TRELLIS.2',
    by: 'Microsoft',
    license: 'MIT',
    url: 'https://huggingface.co/microsoft/TRELLIS.2-4B',
    blurb: 'Microsoft’s 4B image-to-3D model: clean shapes with PBR textures.',
    good: 'Objects, props, characters in a neutral pose'
  },
  {
    id: 'pixal3d',
    recipeId: 'pixal3d-3d',
    catalogId: 'pixal3d',
    name: 'Pixal3D',
    by: 'TencentARC',
    license: 'MIT',
    url: 'https://huggingface.co/TencentARC/Pixal3D',
    blurb: 'TRELLIS.2’s architecture, pixel-aligned to the picture: it keeps what the image shows where it shows it.',
    good: 'Matching the picture closely, photos (it estimates the camera)'
  },
  {
    id: 'pixal3d-mv',
    recipeId: 'pixal3d-mv-3d',
    catalogId: 'pixal3d-multiview',
    name: 'Pixal3D multi-view',
    by: 'TencentARC',
    license: 'MIT',
    url: 'https://huggingface.co/TencentARC/Pixal3D',
    blurb: 'Pixal3D from up to four views of the same subject — front, left, back and right — so its sides and back come out as they really look.',
    good: 'A character from their sheet, turnarounds, a thing photographed from around it',
    views: true
  },
  {
    id: 'idol',
    recipeId: 'idol-3d',
    catalogId: 'idol',
    name: 'Idol',
    by: 'Speridlabs',
    license: 'Apache-2.0',
    url: 'https://huggingface.co/speridlabs/idol',
    blurb: 'A photoreal 3D Gaussian splat from one picture, sides it doesn’t show included, in under a minute. A splat isn’t a mesh: make one from it to clean, rig or animate it.',
    good: 'Fast, true-to-life objects to look at and share',
    splat: true
  },
  {
    id: 'hunyuan3d',
    recipeId: 'any-hunyuan3d',
    catalogId: '',
    name: 'Hunyuan3D 2',
    by: 'Tencent',
    license: 'Tencent Hunyuan Community',
    url: 'https://huggingface.co/tencent/Hunyuan3D-2',
    blurb: 'Your Hunyuan3D 2 model (2.0, 2mv, mini): a shape from a picture, or from its front, sides and back.',
    good: 'Clean shapes; texture it in the 3D studio or with another tool',
    views: true,
    anyModel: true
  }
]

// ─── Views (multi-view models) ───────────────────────────────────────────────

export const VIEW_SLOTS = ['front', 'left', 'back', 'right'] as const
export type ViewSlot = (typeof VIEW_SLOTS)[number]
/** Image asset ids by view. */
export type Views = Partial<Record<ViewSlot, string>>

export const VIEW_LABEL: Record<ViewSlot, string> = { front: 'Front', left: 'Left side', back: 'Back', right: 'Right side' }
/** Each view's recipe parameter — the front is the model's `image`, which a describe → picture chain hands on. */
export const VIEW_PARAM: Record<ViewSlot, string> = { front: 'image', left: 'left', back: 'back', right: 'right' }

export const viewCount = (v: Views | undefined): number => (v ? VIEW_SLOTS.filter((s) => !!v[s]).length : 0)

/**
 * A character sheet's panels as views: its front, profiles and back (the subject's left side is the profile facing the
 * picture's left), all framed alike — head and shoulders. Without side or back panels, one picture: the full body, the
 * front panel or the portrait.
 */
export function sheetViews(sheet: Partial<Record<string, string>>, portrait?: string): Views {
  const front = sheet.front
  const sides: Views = {}
  if (sheet['profile-left']) sides.left = sheet['profile-left']
  if (sheet.back) sides.back = sheet.back
  if (sheet['profile-right']) sides.right = sheet['profile-right']
  if (front && Object.keys(sides).length) return { front, ...sides }
  const one = sheet['full-body'] ?? front ?? portrait
  return one ? { front: one } : {}
}

export const meshModel = (id: string | undefined): MeshModelInfo | undefined => MESH_MODELS.find((m) => m.id === id || m.recipeId === id)
export const isMeshRecipe = (recipeId: string | undefined): boolean => !!recipeId && MESH_MODELS.some((m) => m.recipeId === recipeId)
/** The recipe that gives a Gaussian splat a surface. */
export const SPLAT_MESH_RECIPE = 'splat-mesh'

// ─── What a run needs from a GPU ─────────────────────────────────────────────
// Peak VRAM of one run (int8 weights, ComfyUI's dynamic VRAM streams what doesn't fit), by the detail stage's voxel
// resolution — it dominates: the sparse latent grows with it — plus the texture bake's atlas. Measured on an RTX 4080
// (16 GB, ComfyUI 0.41): 1024 with 4K textures peaked at 14.8 GB and took 5 min; at 1536 the shape decode filled the
// card and crawled (no result in 15 min). Above that, scaled by voxel count.

/** Detail resolution → peak GB (shape + texture stages, both models alike). */
const PEAK_BY_DETAIL: [number, number][] = [
  [1024, 12.5],
  [1280, 15],
  [1536, 18],
  [1792, 22],
  [2048, 27]
]

/** Texture atlas size → extra GB for the bake (atlas + normal / AO maps). */
const BAKE_EXTRA: [number, number][] = [
  [1024, 0.3],
  [2048, 0.8],
  [4096, 2],
  [8192, 6]
]

function lerp(table: [number, number][], x: number): number {
  if (x <= table[0][0]) return table[0][1]
  for (let i = 1; i < table.length; i++) {
    const [x1, y1] = table[i]
    const [x0, y0] = table[i - 1]
    if (x <= x1) return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0)
  }
  const [xa, ya] = table[table.length - 2]
  const [xb, yb] = table[table.length - 1]
  return yb + ((yb - ya) * (x - xb)) / (xb - xa)
}

/**
 * Pixal3D peaks lower than TRELLIS.2 at the same settings (measured at 1024 + 4K textures: 12.3 GB against 14.8); the
 * multi-view model is the same network conditioned on up to four views (not measured: a little more for the views).
 */
const MODEL_OFFSET_GB: Record<Exclude<MeshModel, 'idol'>, number> = { trellis2: 0, pixal3d: -2.5, 'pixal3d-mv': -2, hunyuan3d: -4 }

const numParam = (params: Record<string, unknown>, k: string, d: number): number => (typeof params[k] === 'number' ? (params[k] as number) : Number(params[k]) || d)

/**
 * Idol's peak: measured on an RTX 4080 at 262 k Gaussians, about 5 GB (Speridlabs' own code: 7.2 GB, it keeps more on the
 * GPU at once). It hardly moves with the count: only the decoder grows, ComfyUI reserves ~0.25 GB for it at 262 k and
 * ~0.75 GB at a million.
 */
const idolVramGb = (params: Record<string, unknown>): number => Math.round((4.75 + (0.25 * numParam(params, 'gaussians', 262144)) / 262144) * 10) / 10

/** The GB a run of a 3D recipe needs on one GPU (`params` = the recipe's: `detail`, `textureSize`, `textures`). */
export function meshVramGb(params: Record<string, unknown>, model: MeshModel = 'trellis2'): number {
  if (model === 'idol') return idolVramGb(params)
  const detail = numParam(params, 'detail', 1024)
  const textures = params.textures !== false
  const tex = textures ? lerp(BAKE_EXTRA, numParam(params, 'textureSize', 4096)) : 0
  return Math.round((lerp(PEAK_BY_DETAIL, detail) + tex + MODEL_OFFSET_GB[model]) * 10) / 10
}

export interface MeshGpu {
  name: string
  /** Total VRAM in GB. */
  totalGb: number
}

export type MeshFitVerdict = 'fits' | 'tight' | 'unlikely'

export interface MeshFit {
  verdict: MeshFitVerdict
  needGb: number
  /** The biggest GPU that would take the job. */
  gpu?: MeshGpu
  /** For the warning: what to change. */
  note: string
}

/** Windows and the display keep about this much of a card for themselves. */
const RESERVED_GB = 0.8

/**
 * Will a run fit? `fits` = comfortably; `tight` = within 10% (it may spill weights to RAM and slow down, or run out at
 * the bake); `unlikely` = it more than likely runs out of memory — the studio warns and asks before trying.
 */
export function meshFit(params: Record<string, unknown>, gpus: MeshGpu[], model: MeshModel = 'trellis2'): MeshFit {
  const needGb = meshVramGb(params, model)
  const gpu = [...gpus].sort((a, b) => b.totalGb - a.totalGb)[0]
  if (!gpu) return { verdict: 'unlikely', needGb, note: 'No NVIDIA GPU was found — the 3D models need one (CUDA).' }
  const have = gpu.totalGb - RESERVED_GB
  // what would make it lighter: less detail first, then smaller or no texture maps
  const textures = params.textures !== false
  const lower =
    model === 'idol'
      ? 'Fewer Gaussians lighten it a little.'
      : numParam(params, 'detail', 1024) > 1024
        ? `Lower Detail (1024 needs about ${meshVramGb({ ...params, detail: 1024 }, model)} GB) or the texture size.`
        : textures && numParam(params, 'textureSize', 4096) > 2048
          ? `A 2K texture size needs about ${meshVramGb({ ...params, textureSize: 2048 }, model)} GB.`
          : textures
            ? `Without PBR textures it needs about ${meshVramGb({ ...params, textures: false }, model)} GB.`
            : 'It’s already at the lightest settings.'
  if (have >= needGb * 1.1) return { verdict: 'fits', needGb, gpu, note: `Fits on the ${gpu.name}.` }
  if (have >= needGb * 0.9) return { verdict: 'tight', needGb, gpu, note: `About ${needGb} GB — tight on the ${gpu.name} (${Math.round(gpu.totalGb)} GB). It may run slower or run out of memory. ${lower}` }
  return { verdict: 'unlikely', needGb, gpu, note: `About ${needGb} GB — more than the ${gpu.name} has (${Math.round(gpu.totalGb)} GB). It will more than likely run out of memory. ${lower}` }
}

// ─── The picture a 3D model is made from ─────────────────────────────────────

/** Words that make a picture a good 3D source: the whole object, centred, on a plain background, even light. */
export const OBJECT_WORDS = {
  natural: 'A single subject, fully in view and centred, on a plain light grey background, soft even studio lighting, no cast shadows, nothing cropped, three-quarter front view.',
  tags: 'solo, full body, centered, simple background, grey background, studio lighting, no shadow, three-quarter view'
}

/** A prompt for the reference picture: the user's words + the object words in the model's style. */
export function objectPrompt(prompt: string, style: 'natural' | 'tags' = 'natural'): string {
  const p = prompt.trim().replace(/[.\s]+$/, '')
  return style === 'tags' ? `${p}, ${OBJECT_WORDS.tags}` : `${p}. ${OBJECT_WORDS.natural}`
}

// ─── Rigging (Mesh2Motion's skeletons) ───────────────────────────────────────

export type RigType = 'human' | 'fox' | 'horse' | 'bird' | 'dragon' | 'kaiju' | 'spider' | 'snake' | 'fish'

export interface RigInfo {
  id: RigType
  name: string
  /** What it fits, for the picker. */
  fits: string
  /** Its skeleton file and animation files under the renderer's `mesh2motion/` assets. */
  rig: string
  animations: string[]
  /** The one bone that keeps its position keyframes (besides root). */
  trackingBone: string
}

export const RIGS: RigInfo[] = [
  { id: 'human', name: 'Human', fits: 'People, humanoids, robots', rig: 'rigs/rig-human.glb', animations: ['animations/human-base-animations.glb', 'animations/human-addon-animations.glb', 'animations/human-mocap-animations.glb'], trackingBone: 'pelvis' },
  { id: 'fox', name: 'Four legs', fits: 'Dogs, cats, foxes, most animals', rig: 'rigs/rig-fox.glb', animations: ['animations/fox-animations.glb'], trackingBone: 'hips' },
  { id: 'horse', name: 'Horse', fits: 'Horses, deer, long-legged animals', rig: 'rigs/rig-horse.glb', animations: ['animations/horse-animations.glb'], trackingBone: 'hips' },
  { id: 'bird', name: 'Bird', fits: 'Birds, winged creatures', rig: 'rigs/rig-bird.glb', animations: ['animations/bird-animations.glb'], trackingBone: 'hips' },
  { id: 'dragon', name: 'Dragon', fits: 'Dragons, four legs and wings', rig: 'rigs/rig-dragon.glb', animations: ['animations/dragon-animations.glb'], trackingBone: 'hips' },
  { id: 'kaiju', name: 'Kaiju', fits: 'Monsters standing on two legs with a tail', rig: 'rigs/rig-kaiju.glb', animations: ['animations/kaiju-animations.glb'], trackingBone: 'hips' },
  { id: 'spider', name: 'Spider', fits: 'Spiders, many-legged creatures', rig: 'rigs/rig-spider.glb', animations: ['animations/spider-animations.glb'], trackingBone: 'hips' },
  { id: 'snake', name: 'Snake', fits: 'Snakes, worms, tentacles', rig: 'rigs/rig-snake.glb', animations: ['animations/snake-animations.glb'], trackingBone: 'head' },
  { id: 'fish', name: 'Fish', fits: 'Fish, sharks, whales', rig: 'rigs/rig-shark.glb', animations: ['animations/shark-animations.glb'], trackingBone: 'pelvis' }
]

export const rigInfo = (id: string | undefined): RigInfo | undefined => RIGS.find((r) => r.id === id)

// ─── Text → animation ────────────────────────────────────────────────────────

/**
 * How a description becomes motion:
 * - `library`: a text model (any of the user's) picks and strings together moves from the rig's animation library
 *   (Mesh2Motion's, CC0) — every skeleton, instant, the most reliable.
 * - `keyframes`: a text model writes the bones' keyframes itself — any skeleton, any motion it can describe.
 * - `hy-motion` / `hy-motion-lite`: Tencent's HY-Motion 1.0 text-to-motion diffusion model generates human motion
 *   (ComfyUI extension ComfyUI-HY-Motion1), retargeted onto the human skeleton.
 */
export type MotionModelId = 'library' | 'keyframes' | 'msflow' | 'hy-motion' | 'hy-motion-lite'

export interface MotionModelInfo {
  id: MotionModelId
  name: string
  blurb: string
  /** Skeletons it can animate; undefined = every one. */
  rigs?: RigType[]
  /** Uses one of the user's text models (picked in the panel). */
  textModel: boolean
  /** Runs in ComfyUI (a recipe) — installs from Models. */
  recipeId?: string
  /** What installing it brings, for the panel's install card. */
  installs?: string
  /** The longest take it makes, in seconds. */
  maxSeconds?: number
  license?: string
}

export const MOTION_MODELS: MotionModelInfo[] = [
  { id: 'library', name: 'Motion library', blurb: 'Your text model picks moves from the skeleton’s library (Mesh2Motion, CC0) and strings them together. Every skeleton, instant.', textModel: true },
  { id: 'keyframes', name: 'Keyframes by AI', blurb: 'Your text model writes the bones’ keyframes itself — anything it can describe, on any skeleton. Best for simple, stylised moves.', textModel: true },
  { id: 'msflow', name: 'MSFlow', blurb: 'LY Corporation’s MotionSpaceFlow: quick, light human motion from a description — a few seconds a take in about 1 GB of GPU memory. One or two clear actions work best.', rigs: ['human'], textModel: false, recipeId: 'msflow-motion', installs: 'its model and text encoder (about 820 MB)', maxSeconds: 9.8, license: 'Apache-2.0 (weights) · trained on HumanML3D — follow its terms' },
  { id: 'hy-motion', name: 'HY-Motion 1.0', blurb: 'Tencent’s 1B text-to-motion model: realistic human motion from a description, up to 12 s. Best with longer, trickier descriptions.', rigs: ['human'], textModel: false, recipeId: 'hy-motion', installs: 'a ComfyUI extension plus its model and text encoders (about 12 GB)', maxSeconds: 12, license: 'Tencent Hunyuan Community (not in the EU, UK or South Korea)' },
  { id: 'hy-motion-lite', name: 'HY-Motion 1.0 Lite', blurb: 'The 0.46B version: lighter on the GPU, a little less detailed.', rigs: ['human'], textModel: false, recipeId: 'hy-motion', installs: 'a ComfyUI extension plus its model and text encoders (about 9.7 GB)', maxSeconds: 12, license: 'Tencent Hunyuan Community (not in the EU, UK or South Korea)' }
]

export const motionModel = (id: string | undefined): MotionModelInfo | undefined => MOTION_MODELS.find((m) => m.id === id)

/** Formats the viewer exports (three.js exporters); GLB keeps rigs and animations. */
export const EXPORT_FORMATS = [
  { id: 'glb', label: 'GLB', hint: 'One file with textures, rig and animations — games, Blender, the web' },
  { id: 'gltf', label: 'glTF', hint: 'JSON + embedded textures' },
  { id: 'obj', label: 'OBJ', hint: 'Geometry only, every 3D app' },
  { id: 'stl', label: 'STL', hint: 'For 3D printing (geometry only)' },
  { id: 'usdz', label: 'USDZ', hint: 'Apple AR Quick Look' }
] as const

export type ExportFormat = (typeof EXPORT_FORMATS)[number]['id']

/** What a Gaussian splat exports to: there's no surface for the mesh formats until "Make a mesh" gives it one. */
export const SPLAT_EXPORT_FORMATS = [
  { id: 'ply', label: 'PLY', hint: 'The standard 3D Gaussian splat file, every splat viewer and editor reads it' },
  { id: 'splat', label: 'SPLAT', hint: 'About half the size, for web viewers (base colours only)' }
] as const

export type SplatExportFormat = (typeof SPLAT_EXPORT_FORMATS)[number]['id']
