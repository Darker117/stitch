// The first-start setup (`features/onboarding/Onboarding.tsx`): what Stitch offers to download, sized to the PC.
// Packs install catalog entries (`models:install`), image styles (`styles:install`), VoiceStudio and the voice engine;
// the text engine (llama.cpp) is always set up, with one small model picked from `SETUP_TEXT_MODELS`.

export type SetupPackId = 'images' | 'video' | 'music' | '3d' | 'voice' | 'text'

export interface SetupHardware {
  /** The biggest NVIDIA GPU's memory, GB (0 = none). */
  vramMaxGb: number
  /** All NVIDIA GPUs together, GB. */
  vramTotalGb: number
  ramGb: number
  gpus: number
}

export interface SetupPack {
  id: SetupPackId
  title: string
  blurb: string
  /** Catalog entries it downloads on this PC (`models:catalog` ids). */
  entries: (hw: SetupHardware) => string[]
  /** Below this the pack still installs, with a note that it will be slow or may not fit. */
  minVramGb?: number
  /** Ticked when the setup opens (on PCs that meet `minVramGb`). */
  defaultOn: boolean
}

export const SETUP_PACKS: SetupPack[] = [
  {
    id: 'images',
    title: 'Pictures',
    blurb: 'Paint anything from words, and keep your characters the same in every picture.',
    // Krea 2 Turbo paints, Qwen Image 2.1 Turbo edits (the app's image editor); smaller GPUs get Flux.2 Klein 4B for both.
    entries: (hw) => (hw.vramMaxGb >= 12 ? ['krea-2-turbo', 'qwen-image-2.1-turbo'] : ['flux-2-klein-4b']),
    defaultOn: true
  },
  {
    id: 'video',
    title: 'Video',
    blurb: 'Clips with sound from a picture (FastH3), and shots of your characters that keep their faces and voices (FastH3 Omni).',
    entries: () => ['minimax-h3-fast', 'fasth3-omni'],
    minVramGb: 12,
    defaultOn: true
  },
  {
    id: 'music',
    title: 'Music',
    blurb: 'Songs with vocals (ACE-Step 1.5) and sound effects and loops (Stable Audio 3).',
    entries: () => ['ace-step-1.5-turbo', 'stable-audio-3-small'],
    minVramGb: 6,
    defaultOn: false
  },
  {
    id: '3d',
    title: '3D models',
    blurb: 'Turn a picture into a textured 3D model (TRELLIS.2), rig it and make it move (MSFlow).',
    entries: () => ['trellis-2', 'msflow'],
    minVramGb: 12,
    defaultOn: false
  },
  {
    id: 'voice',
    title: 'Voice studio',
    blurb: 'Clone and design voices, dub and narrate — the voice studio built into Stitch, plus voices for stories and clips.',
    entries: () => [],
    defaultOn: true
  },
  {
    id: 'text',
    title: 'Text model',
    blurb: 'A model on your own PC for stories, chat and agents — no account needed.',
    entries: () => [],
    defaultOn: true
  }
]

export interface SetupTextModel {
  id: string
  name: string
  /** Parameters, as people say it ("8B", "26B · 4B active"). */
  params: string
  repo: string
  /** The Q4_K_M file (a good balance of size and quality). */
  file: string
  size: number
  /** Vision projector (the model can look at pictures). */
  mmproj?: { file: string; size: number }
  blurb: string
  thinks?: boolean
  /** The pick for PCs with less (`low`) or more (`high`) to run it on. */
  recommended?: 'low' | 'high'
}

const GB = 1e9

/** 5–12B models that run well on a gaming PC, plus Gemma 4 26B A4B (only 4B active) for bigger ones. Sizes: Hugging Face, Q4_K_M. */
export const SETUP_TEXT_MODELS: SetupTextModel[] = [
  {
    id: 'gemma-4-e4b',
    name: 'Gemma 4 E4B',
    params: '8B · 4B effective',
    repo: 'unsloth/gemma-4-E4B-it-GGUF',
    file: 'gemma-4-E4B-it-Q4_K_M.gguf',
    size: 4.98 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 0.99 * GB },
    blurb: 'Google’s small all-rounder: quick, sees pictures, writes well. Runs on most GPUs.',
    thinks: true,
    recommended: 'low'
  },
  {
    id: 'gemma-4-26b-a4b',
    name: 'Gemma 4 26B A4B',
    params: '26B · 4B active',
    repo: 'unsloth/gemma-4-26B-A4B-it-GGUF',
    file: 'gemma-4-26B-A4B-it-UD-Q4_K_M.gguf',
    size: 16.95 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 1.19 * GB },
    blurb: 'Much smarter, still fast: only 4B of its 26B work per word. Best with 16 GB+ of VRAM (the rest can sit in RAM).',
    thinks: true,
    recommended: 'high'
  },
  {
    id: 'qwen3.5-9b',
    name: 'Qwen3.5 9B',
    params: '9B',
    repo: 'unsloth/Qwen3.5-9B-GGUF',
    file: 'Qwen3.5-9B-Q4_K_M.gguf',
    size: 5.68 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 0.92 * GB },
    blurb: 'Strong at reasoning, tools and agents; sees pictures.',
    thinks: true
  },
  {
    id: 'qwen3-vl-8b',
    name: 'Qwen3-VL 8B',
    params: '8B',
    repo: 'unsloth/Qwen3-VL-8B-Instruct-GGUF',
    file: 'Qwen3-VL-8B-Instruct-Q4_K_M.gguf',
    size: 5.03 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 1.16 * GB },
    blurb: 'Reads pictures closely — good for checking renders.'
  },
  {
    id: 'ministral-3-8b',
    name: 'Ministral 3 8B',
    params: '8B',
    repo: 'unsloth/Ministral-3-8B-Instruct-2512-GGUF',
    file: 'Ministral-3-8B-Instruct-2512-Q4_K_M.gguf',
    size: 5.2 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 0.86 * GB },
    blurb: 'Mistral’s small model: lively writing, many languages.'
  },
  {
    id: 'gemma-3-12b',
    name: 'Gemma 3 12B',
    params: '12B',
    repo: 'unsloth/gemma-3-12b-it-GGUF',
    file: 'gemma-3-12b-it-Q4_K_M.gguf',
    size: 7.3 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 0.85 * GB },
    blurb: 'A favourite for stories and role-play; sees pictures.'
  },
  {
    id: 'mistral-nemo-12b',
    name: 'Mistral NeMo 12B',
    params: '12B',
    repo: 'bartowski/Mistral-Nemo-Instruct-2407-GGUF',
    file: 'Mistral-Nemo-Instruct-2407-Q4_K_M.gguf',
    size: 7.48 * GB,
    blurb: 'Classic storyteller with a long memory (128k context).'
  },
  {
    id: 'nemotron-nano-9b',
    name: 'Nemotron Nano 9B v2',
    params: '9B',
    repo: 'bartowski/nvidia_NVIDIA-Nemotron-Nano-9B-v2-GGUF',
    file: 'nvidia_NVIDIA-Nemotron-Nano-9B-v2-Q4_K_M.gguf',
    size: 6.53 * GB,
    blurb: 'NVIDIA’s fast thinker for maths, code and tools.',
    thinks: true
  },
  {
    id: 'glm-4.6v-flash',
    name: 'GLM-4.6V Flash',
    params: '9B',
    repo: 'unsloth/GLM-4.6V-Flash-GGUF',
    file: 'GLM-4.6V-Flash-Q4_K_M.gguf',
    size: 6.17 * GB,
    mmproj: { file: 'mmproj-F16.gguf', size: 1.79 * GB },
    blurb: 'Sees pictures and thinks things through; good with tools.',
    thinks: true
  },
  {
    id: 'llama-3.1-8b',
    name: 'Llama 3.1 8B',
    params: '8B',
    repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF',
    file: 'Meta-Llama-3.1-8B-Instruct-Q4_K_M.gguf',
    size: 4.92 * GB,
    blurb: 'Meta’s dependable 8B: plain answers, good English writing.'
  },
  {
    id: 'granite-4-h-tiny',
    name: 'Granite 4.0 H Tiny',
    params: '7B · 1B active',
    repo: 'ibm-granite/granite-4.0-h-tiny-GGUF',
    file: 'granite-4.0-h-tiny-Q4_K_M.gguf',
    size: 4.23 * GB,
    blurb: 'Very fast and light — fine even on the CPU.'
  }
]

/** Room the model needs to run: its file, the vision projector, ~1.2 GB of context (8k) and buffers. */
const needGb = (m: SetupTextModel): number => (m.size + (m.mmproj?.size ?? 0)) / GB + 1.2

/** A bigger PC (VRAM to hold Gemma 4 26B A4B, or most of it with RAM for the rest) gets the bigger model. */
export function recommendedTextModel(hw: SetupHardware): SetupTextModel {
  const high = hw.vramTotalGb >= 20 || (hw.vramMaxGb >= 16 && hw.ramGb >= 32)
  return SETUP_TEXT_MODELS.find((m) => m.recommended === (high ? 'high' : 'low'))!
}

export type SetupFit = 'gpu' | 'split' | 'slow'

/** How it runs here: all on the GPU(s), partly in RAM (still fine — MoE models especially), or slowly. */
export function textModelFit(m: SetupTextModel, hw: SetupHardware): SetupFit {
  const need = needGb(m)
  if (need <= hw.vramTotalGb - 0.5) return 'gpu'
  if (need <= hw.vramTotalGb + hw.ramGb * 0.5) return 'split'
  return 'slow'
}

export const FIT_LABEL: Record<SetupFit, string> = { gpu: 'Fits your GPU', split: 'Partly in RAM', slow: 'Slow here' }
