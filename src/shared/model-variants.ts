// The same model in another precision. An app's workflow names one build of a model — Freefield's H3 apps ask for
// `minimax_h3_video_vae_int8_convrot.safetensors`, the PC has `minimax_h3_video_vae_fp16.safetensors` — and ComfyUI's
// loaders read every one of these builds (bf16 / fp16 / fp32, fp8 scaled / e4m3fn, int8 convrot, NVFP4, MXFP8…), so a
// file asked for and not there is met by the same model's other build. Never another model (FastH3 isn't the base
// H3), never another format (a GGUF needs its own loader). Pure: scripts/test-studio-apps.mjs.

/** Name parts that only say how a model is stored, not which model it is. */
const STORAGE = new Set([
  'bf16', 'fp16', 'fp32', 'f16', 'f32', 'half', 'full',
  'fp8', 'e4m3fn', 'e4m3', 'e5m2', 'scaled', 'fp8e4m3fn', 'fp8scaled',
  'int8', 'int4', 'uint8', 'convrot', 'nf4', 'bnb', '4bit', '8bit',
  'nvfp4', 'mxfp8', 'mxfp4', 'fp4', 'awq', 'gptq', 'w4a8', 'w8a8', 'w4a16', 'w8a16', 'svdq', 'quant', 'quantized',
  'pruned', 'mixed'
])

const EXT = /\.(safetensors|sft|gguf|ckpt|pt|pth|bin|onnx)$/i

/** A model file's identity apart from how it's stored: its name parts minus precision / quantization, + its format. */
export function modelKey(file: string): string | undefined {
  const name = (file.split(/[\\/]/).pop() ?? file).toLowerCase()
  const ext = EXT.exec(name)?.[1]
  if (!ext) return undefined
  const parts = name.slice(0, -(ext.length + 1)).split(/[-_.\s]+/).filter(Boolean)
  const kept = parts.filter((p) => !STORAGE.has(p))
  if (!kept.length) return undefined
  return `${kept.join('_')}.${ext === 'sft' ? 'safetensors' : ext}`
}

const storage = (file: string): string[] => (file.split(/[\\/]/).pop() ?? file).toLowerCase().replace(EXT, '').split(/[-_.\s]+/).filter((p) => STORAGE.has(p))
/** Which build to take when several are there: the closest in how it's stored, then full precision first. */
const RANK = ['bf16', 'fp16', 'fp32', 'fp8', 'int8', 'mxfp8', 'nvfp4', 'int4', 'nf4']

/**
 * `want` itself when `files` has it (by its base name, any subfolder), else the same model in another precision
 * from `files`, else undefined.
 */
export function variantFor(want: string, files: readonly string[]): string | undefined {
  const base = (want.split(/[\\/]/).pop() ?? want).toLowerCase()
  const exact = files.find((f) => (f.split(/[\\/]/).pop() ?? f).toLowerCase() === base)
  if (exact) return exact
  const key = modelKey(want)
  if (!key) return undefined
  const same = files.filter((f) => modelKey(f) === key)
  if (!same.length) return undefined
  const wanted = storage(want)
  const score = (f: string): number => {
    const s = storage(f)
    const shared = s.filter((p) => wanted.includes(p)).length
    const rank = RANK.findIndex((r) => s.includes(r))
    return shared * 100 - (rank < 0 ? RANK.length : rank)
  }
  return [...same].sort((a, b) => score(b) - score(a))[0]
}
