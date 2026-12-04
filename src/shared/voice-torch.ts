// Which PyTorch the voice engine's Python runs on (it is shared by the music tools: stems, the singing voice, MIDI).
// NVIDIA cards take the CUDA build, AMD cards ROCm runs take AMD's own build, a PC with neither the processor's.
// Pure: `node scripts/test-gpus.mjs`.
import type { GpuVendor } from './gpus'

export type VoiceTorch = 'cu128' | 'rocm' | 'cpu'

/** The build an installed PyTorch is: "2.11.0+cu128", "2.15.0+rocm10.2.0", "2.11.0+cpu". */
export function voiceTorchOf(torch: string | undefined): VoiceTorch | undefined {
  if (!torch) return undefined
  return /\+cu\d+/.test(torch) ? 'cu128' : /\+rocm/i.test(torch) ? 'rocm' : 'cpu'
}

const vendor = (g: { vendor?: GpuVendor }): GpuVendor => g.vendor ?? 'nvidia'

/**
 * The build for the cards models run on here (`gpuStats` / `detectGpus`: NVIDIA's, else the AMD ones ROCm runs).
 * `forced` = dev / tests (`STITCH_VOICE_TORCH`).
 */
export function wantedVoiceTorch(cards: { vendor?: GpuVendor }[], forced?: string): VoiceTorch {
  const f = forced?.trim().toLowerCase()
  if (f === 'cpu' || f === 'cu128' || f === 'rocm') return f
  if (cards.some((g) => vendor(g) === 'nvidia')) return 'cu128'
  return cards.some((g) => vendor(g) === 'amd') ? 'rocm' : 'cpu'
}

/** The cards a build can run on: CUDA's on NVIDIA cards, ROCm's on AMD ones, the processor's on none. */
export function voiceCards<T extends { vendor?: GpuVendor }>(cards: T[], torch: VoiceTorch | undefined): T[] {
  if (torch === 'rocm') return cards.filter((g) => vendor(g) === 'amd')
  // The processor's build on an NVIDIA PC keeps its card in the list as it always did (PyTorch then says it has none).
  return cards.filter((g) => vendor(g) === 'nvidia')
}

/**
 * An installed build that should give way to the one this PC's cards take: anything but ROCm's on a PC whose cards are
 * AMD's — every such PC that set its voices up before Stitch ran them on AMD cards has the processor's build. Never
 * away from a GPU build by itself (an external card that's unplugged comes back).
 */
export function voiceTorchMoves(have: VoiceTorch | undefined, want: VoiceTorch): boolean {
  return !!have && want === 'rocm' && have !== 'rocm'
}

/** Download size of the runtime per build, for the "this will fetch…" figures (bytes). */
export const VOICE_RUNTIME_BYTES: Record<VoiceTorch, number> = { cu128: 3200 * 2 ** 20, rocm: 4300 * 2 ** 20, cpu: 250 * 2 ** 20 }

/** "PyTorch for CUDA 12.8", "AMD’s PyTorch for ROCm", "PyTorch for the processor". */
export function voiceTorchLabel(v: VoiceTorch): string {
  return v === 'cu128' ? 'PyTorch for CUDA 12.8' : v === 'rocm' ? 'AMD’s PyTorch for ROCm' : 'PyTorch for the processor'
}
