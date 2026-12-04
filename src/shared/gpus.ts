// Which graphics cards this PC has and what can run on them, for every vendor (main `src/main/gpus.ts` reads them).
// NVIDIA cards run CUDA; AMD cards run ROCm (PyTorch — ComfyUI — and llama.cpp) and Vulkan (llama.cpp); a PC with both
// uses its NVIDIA cards. Pure: `node scripts/test-gpus.mjs`.

export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'other'

/** What this PC's models run on: NVIDIA's CUDA, AMD's ROCm, or the processor. */
export type GpuBackend = 'cuda' | 'rocm' | 'none'

/** A graphics adapter as Windows lists it (DXGI). */
export interface GpuAdapter {
  name: string
  vendorId: number
  deviceId: number
  /** "0x0000d3b5": names it in Windows' performance counters. */
  luid: string
  /** Bytes of memory of its own (an APU: the share of the PC's memory its firmware sets aside). */
  dedicated: number
  /** Bytes of the PC's memory Windows lets it borrow on top. */
  shared: number
  /** Microsoft's software renderer, a remote / virtual display. */
  software?: boolean
  /** Bytes in use now, when the counters answered. */
  used?: number
  usedShared?: number
  /** 0–100, when asked for. */
  util?: number
}

export function vendorOf(vendorId: number, name = ''): GpuVendor {
  if (vendorId === 0x10de) return 'nvidia'
  if (vendorId === 0x1002 || vendorId === 0x1022) return 'amd'
  if (vendorId === 0x8086) return 'intel'
  if (/nvidia|geforce|quadro|\brtx\b/i.test(name)) return 'nvidia'
  if (/radeon|\bamd\b/i.test(name)) return 'amd'
  if (/\bintel\b|\barc\b/i.test(name)) return 'intel'
  return 'other'
}

/** How far AMD's ROCm goes for a card: RDNA 3 and later are on AMD's Windows list; RDNA 2 cards have kernels but less testing. */
export type RocmTier = 'supported' | 'legacy'

export interface AmdTarget {
  /** ROCm's names for the chip (`gfx1151`); two when the name alone can't tell them apart. */
  gfx: string[]
  tier: RocmTier
  /** Part of the processor: it shares the PC's memory. */
  integrated?: boolean
}

// AMD's own list (rocm.docs.amd.com → Install PyTorch for ROCm, TheRock's gfx target table), by what Windows calls the card.
const AMD_TARGETS: { re: RegExp; t: AmdTarget }[] = [
  // RDNA 4
  { re: /\b(RX\s*907\d|R9[67]00[SD]?)\b/i, t: { gfx: ['gfx1201'], tier: 'supported' } },
  { re: /\bRX\s*90[56]\d/i, t: { gfx: ['gfx1200'], tier: 'supported' } },
  // RDNA 3.5 (Ryzen AI)
  { re: /\b80[4-6][05]S\b/i, t: { gfx: ['gfx1151'], tier: 'supported', integrated: true } },
  { re: /\b8[89]0M\b/i, t: { gfx: ['gfx1150'], tier: 'supported', integrated: true } },
  { re: /\b8[246]0M\b/i, t: { gfx: ['gfx1152', 'gfx1153'], tier: 'supported', integrated: true } },
  // RDNA 3 (the laptop cards first: an RX 7700S is the smaller chip, not the desktop 7700's)
  { re: /\bRX\s*7[67]00\s*[MS]\b/i, t: { gfx: ['gfx1102'], tier: 'supported' } },
  { re: /\b(RX\s*79\d\d|W7[89]00)/i, t: { gfx: ['gfx1100'], tier: 'supported' } },
  { re: /\b(RX\s*7[78]\d\d|W7700|V710)/i, t: { gfx: ['gfx1101'], tier: 'supported' } },
  { re: /\b(RX\s*7[456]\d\d|W7[56]00)/i, t: { gfx: ['gfx1102'], tier: 'supported' } },
  { re: /\b7[468]0M\b/i, t: { gfx: ['gfx1103'], tier: 'supported', integrated: true } },
  // RDNA 2
  { re: /\b(RX\s*6(8|9)\d\d|W6800|V620)/i, t: { gfx: ['gfx1030'], tier: 'legacy' } },
  { re: /\bRX\s*67\d\d/i, t: { gfx: ['gfx1031'], tier: 'legacy' } },
  { re: /\b(RX\s*66\d\d|W6600)/i, t: { gfx: ['gfx1032'], tier: 'legacy' } }
]

/** The ROCm target of an AMD card by its name; undefined = ROCm doesn't run it (older cards, small built-in graphics). */
export function amdTarget(name: string): AmdTarget | undefined {
  // "AMD Radeon RX 7900 XTX", "AMD Radeon(TM) 8060S Graphics", "Radeon RX 9070 XT", "AMD Radeon AI PRO R9700"
  const n = name.replace(/\((TM|R)\)/gi, ' ').replace(/\s+/g, ' ')
  return AMD_TARGETS.find((x) => x.re.test(n))?.t
}

/** AMD's PyTorch packages take the chip as an extra: `torch[device-gfx1151]`. Unknown chips get every kernel (`device-all`). */
export function rocmExtras(gfx: string[]): string {
  const known = [...new Set(gfx.filter((g) => /^gfx[0-9a-f]+$/i.test(g)).map((g) => g.toLowerCase()))].sort()
  return known.length ? known.map((g) => `device-${g}`).join(',') : 'device-all'
}

/** "gfx1151" from what PyTorch reports for a device ("gfx1151", "gfx90a:sramecc+:xnack-"). */
export function gfxOf(arch: string | undefined): string | undefined {
  return /gfx[0-9a-f]+/i.exec(arch ?? '')?.[0].toLowerCase()
}

/** A card's name without the parts that differ between who reports it (Windows, Vulkan, ROCm, PyTorch). */
export function gpuKey(name: string): string {
  return name
    .replace(/\((TM|R)\)/gi, ' ')
    .replace(/\b(amd|ati|nvidia|intel|corporation|graphics|series|geforce|gpu|laptop)\b/gi, ' ')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .toLowerCase()
}

/**
 * The same card under two names: equal keys, or one holding the other when it carries a model number ("radeon rx 7900
 * xtx" in "radeon rx 7900 xtx radv navi31") — a bare "radeon" (a processor's own graphics) is in every Radeon's name.
 */
export function sameGpu(a: string, b: string): boolean {
  const x = gpuKey(a)
  const y = gpuKey(b)
  if (!x || !y) return false
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return /\d/.test(short) && ` ${long} `.includes(` ${short} `)
}

/** Which of `names` is the card called `name`: the one with the same key first, else the first that holds it (-1 = none). */
export function matchGpu(names: string[], name: string): number {
  const key = gpuKey(name)
  const exact = names.findIndex((n) => gpuKey(n) === key)
  return exact >= 0 ? exact : names.findIndex((n) => sameGpu(n, name))
}

/** "AMD Radeon(TM) 8060S Graphics" → "Radeon 8060S"; "NVIDIA GeForce RTX 4080" → "RTX 4080". */
export function shortGpuName(name: string): string {
  return name
    .replace(/\((TM|R)\)/gi, '')
    .replace(/^NVIDIA\s+(GeForce\s+)?/i, '')
    .replace(/^(AMD|ATI)\s+/i, '')
    .replace(/\s+Graphics$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface ComputeGpu {
  index: number
  name: string
  vendor: GpuVendor
  /** What models may use: its own memory, plus what it may borrow from the PC (`borrowFor`). */
  memTotal: number
  memUsed: number
  util?: number
  gfx?: string
  integrated?: boolean
  /** Part of the processor: its own memory (set aside by the firmware) and the most Windows lets it borrow on top. */
  memOwn?: number
  memShared?: number
  /** `memTotal` is a limit Stitch keeps its engines to (their drivers count borrowed memory by themselves). */
  memLimit?: boolean
  /** Bytes of its own memory in use now, by every program. */
  memOwnUsed?: number
}

const GiB = 2 ** 30

/** A unified-memory card with this much set aside is big enough to run models from its own memory alone. */
export const OWN_ENOUGH = 12 * GiB

/**
 * Bytes of the PC's memory a unified-memory card may borrow on top of its own (Settings → GPUs → Memory for models,
 * `gpu.borrowGb`). Not set: none for a card with real memory set aside — borrowing takes it from Windows and every
 * other program — and `undefined` for a small share (a ROG Flow Z13 at its factory 4 GB), where only borrowed memory
 * makes a model fit: Stitch sets no limit there and the engines' drivers decide, as before.
 */
export function borrowFor(own: number, shared: number, gb: number | null | undefined): number | undefined {
  if (typeof gb === 'number' && Number.isFinite(gb)) return Math.max(0, Math.min(shared, Math.round(gb * GiB)))
  return own >= OWN_ENOUGH ? 0 : undefined
}

/**
 * The AMD cards models can run on, in ROCm's order. `hipOrder` = the names PyTorch listed the last time it was asked
 * (every AMD card the driver exposes, in ROCm's own order — the number `--cuda-device` takes); until then, cards with
 * the most memory of their own first. Cards ROCm doesn't run (no target) keep their place in that order but aren't listed.
 * `borrowGb` = how much of the PC's memory a card that shares it may borrow (`borrowFor`).
 */
export function amdCompute(adapters: GpuAdapter[], hipOrder?: string[], borrowGb?: number | null): ComputeGpu[] {
  const amd = realAdapters(adapters).filter((a) => vendorOf(a.vendorId, a.name) === 'amd')
  const byMemory = [...amd].sort((a, b) => b.dedicated - a.dedicated)
  let ordered = byMemory
  if (hipOrder?.length) {
    const left = [...byMemory]
    const placed: GpuAdapter[] = []
    for (const n of hipOrder) {
      const i = matchGpu(
        left.map((a) => a.name),
        n
      )
      if (i >= 0) placed.push(left.splice(i, 1)[0])
    }
    // Every name found its card: ROCm's order. Otherwise the cards changed since — the guess stands until it's asked again.
    if (placed.length === hipOrder.length || !left.length) ordered = [...placed, ...left]
  }
  const out: ComputeGpu[] = []
  ordered.forEach((a, index) => {
    const t = amdTarget(a.name)
    if (!t) return
    // Its own memory, and — a card that shares the PC's — what it may borrow: what's in use of that counts too.
    const borrow = t.integrated ? borrowFor(a.dedicated, a.shared, borrowGb) : 0
    const memTotal = a.dedicated + (borrow ?? 0)
    out.push({
      index,
      name: a.name.replace(/\((TM|R)\)/gi, '').replace(/\s+/g, ' ').trim(),
      vendor: 'amd',
      memTotal,
      memUsed: Math.min(memTotal, (a.used ?? 0) + (borrow ? (a.usedShared ?? 0) : 0)),
      ...(a.util !== undefined ? { util: a.util } : {}),
      gfx: t.gfx.join('+'),
      ...(t.integrated ? { integrated: true, memOwn: a.dedicated, memShared: a.shared, memOwnUsed: Math.min(a.dedicated, a.used ?? 0), ...(borrow !== undefined ? { memLimit: true } : {}) } : {})
    })
  })
  return out
}

/**
 * What a program on AMD's PyTorch (ROCm) gets of a card that shares the PC's memory. Measured on a Radeon 8060S with
 * 96 GB set aside: a program's blocks land in the card's own memory until it holds about 31 GiB — whatever is still
 * free there — and every block after that is borrowed from the PC, until nothing more can be borrowed and the next
 * one fails. Stitch measures it per PC (`comfy/engine.ts` own-memory check) and keeps ComfyUI to what it finds.
 */
export interface TorchRoom {
  /** Bytes of the card's own memory one program gets before its blocks are borrowed (undefined = all of it). */
  ceiling?: number
  /** How much PyTorch's "free" figure falls per byte borrowed (2 on that Radeon; 1 = what it should be). */
  factor?: number
}

/** A measured ceiling this close under the card's own memory isn't one. */
const NO_CEILING = 2 * GiB
/** Kept under a measured ceiling: the block that crosses it still lands in the card's own memory whole. */
const CEILING_MARGIN = GiB

/** Bytes of the card's own memory a PyTorch program can use: all of it, or what it gets before it starts borrowing. */
export function torchOwn(own: number, room?: TorchRoom): number {
  const c = room?.ceiling
  return c !== undefined && c > 0 && c < own - NO_CEILING ? Math.max(GiB, c - CEILING_MARGIN) : own
}

/** Bytes ComfyUI may hold on such a card: what lands in its own memory, plus what Settings → GPUs lets it borrow. */
export function torchBudget(own: number, borrow: number, room?: TorchRoom): number {
  return torchOwn(own, room) + Math.max(0, borrow)
}

/**
 * GB of what PyTorch counts on the card (`counted` — its own memory plus most of what it could borrow) that ComfyUI must
 * leave free to keep to that budget (`--reserve-vram`): PyTorch's count, minus the own memory a program really gets,
 * minus what it may borrow — times `factor`, since PyTorch's free figure falls that much per byte borrowed. ComfyUI's
 * own 0.6 GB for Windows is in the figure (the option replaces it). Undefined = nothing to hold back.
 */
export function torchReserveGb(counted: number, own: number, borrow: number, room?: TorchRoom): number | undefined {
  const keep = counted - torchOwn(own, room) - Math.max(1, room?.factor ?? 1) * Math.max(0, borrow)
  if (!(counted > 0) || keep < GiB / 2) return undefined
  return Math.round((keep / GiB + 0.6) * 10) / 10
}

/** What the own-memory check found (`TorchRoomCheck.ceiling` null = a program got all it asked for, up to `held`). */
export interface TorchRoomCheck {
  index: number
  /** The card's own and borrowable memory when it was measured, and the PyTorch it was measured with: another split or build is measured again. */
  own: number
  shared: number
  torch: string
  ceiling: number | null
  factor?: number
  /** Bytes the check held when it stopped. */
  held: number
  at: number
  note?: string
  /**
   * Bytes of two blocks a program asked for while it held nothing — the first just under the ceiling, then the second —
   * that both came from the card's own memory, and that PyTorch then cut everything it was asked for from. ComfyUI
   * takes them before a render (`resources/comfy-nodes/stitch_card`), so its models stay in the card's own memory.
   */
  blocks?: number[]
  /** Why there are none (the last try's words). */
  blocksNote?: string
}

/** Left of the card's own memory for Windows and the screen when ComfyUI takes its blocks. */
export const CARD_MARGIN = 2 * GiB
/** Blocks are only worth holding when they give models this much more than the ceiling does. */
const HOLD_GAIN = 4 * GiB

/** Does the check have blocks that give ComfyUI more of the card than it would get without? */
export function holdsCard(c: TorchRoomCheck | undefined): boolean {
  if (!c?.blocks?.length || c.ceiling === null) return false
  return c.blocks.reduce((a, b) => a + b, 0) >= c.ceiling + HOLD_GAIN
}

/**
 * The blocks to ask for now, `ownFree` bytes of the card's own memory being free: the measured ones, smaller when
 * something else (a text model) is on the card. Undefined = not worth it now — ComfyUI then keeps to the ceiling.
 */
export function cardBlocks(c: TorchRoomCheck | undefined, ownFree: number): number[] | undefined {
  if (!c || !holdsCard(c)) return undefined
  const room = ownFree - CARD_MARGIN
  const first = Math.min(c.blocks![0], room)
  const second = c.blocks![1] ? Math.min(c.blocks![1], room - first) : 0
  const sizes = second >= GiB ? [first, second] : [first]
  return sizes.reduce((a, b) => a + b, 0) >= (c.ceiling ?? 0) + HOLD_GAIN / 2 ? sizes.map((n) => Math.floor(n)) : undefined
}

/**
 * Bytes ComfyUI may count on such a card: the blocks it holds for a render when the check found some, else what a
 * program gets before the driver starts borrowing — plus, either way, what Settings → GPUs lets models borrow.
 */
export function cardBudget(own: number, borrow: number, c?: TorchRoomCheck): number {
  if (c && holdsCard(c)) return Math.min(own - CARD_MARGIN, c.blocks!.reduce((a, b) => a + b, 0)) + Math.max(0, borrow)
  return torchBudget(own, borrow, roomOf(c))
}

/** Is a kept check still about this card as it is now? */
export function roomCheckFits(c: TorchRoomCheck | undefined, own: number, shared: number, torch: string | undefined): boolean {
  return !!c && c.torch === torch && Math.abs(c.own - own) < GiB / 2 && Math.abs(c.shared - shared) < GiB
}

export function roomOf(c: TorchRoomCheck | undefined): TorchRoom | undefined {
  return c && c.ceiling !== null ? { ceiling: c.ceiling, ...(c.factor ? { factor: c.factor } : {}) } : undefined
}

/** An APU with little memory set aside for its graphics: models won't fit until that's raised. */
export function smallShare(g: { integrated?: boolean; memTotal: number; memOwn?: number }, ramBytes: number): boolean {
  return !!g.integrated && (g.memOwn ?? g.memTotal) < OWN_ENOUGH && ramBytes >= 30 * GiB
}

/** What to tell the owner of such a PC. */
export const SHARE_HINT =
  'Its graphics share the PC’s memory, and only what’s set aside for them counts. Raise it to about half the memory — on a ROG in Armoury Crate → System Settings → Free up memory, otherwise in the BIOS (UMA Frame Buffer Size) — then restart.'

/**
 * Windows lists a card twice when a virtual display hangs off it (the second without usage counters): one stays.
 * Two real cards of the same model both have counters and both stay.
 */
export function realAdapters(list: GpuAdapter[]): GpuAdapter[] {
  return list.filter((a) => !a.software && !(a.used === undefined && list.some((b) => b !== a && b.used !== undefined && b.name === a.name && b.deviceId === a.deviceId)))
}
