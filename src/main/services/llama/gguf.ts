// GGUF header reader + memory estimate for the text engine's planner and guardrails.
// Only the metadata section is read (a few MB at most, even with a 250k-token vocabulary);
// tensor data is never touched. Results are cached by path + size + mtime.
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { templateThinking } from '@shared/llm-params'

export interface GgufMeta {
  arch: string
  name?: string
  /** Transformer blocks. */
  layers: number
  embd: number
  heads: number
  /** KV heads per layer (0 = no attention on that layer, e.g. recurrent layers). */
  headsKv: number[]
  keyLength: number
  valueLength: number
  /** Trained context. */
  trainedCtx?: number
  vocab?: number
  experts?: number
  expertsUsed?: number
  /** Sliding-window size and which layers use it. */
  slidingWindow?: number
  swa?: boolean[]
  keyLengthSwa?: number
  valueLengthSwa?: number
  /** Recurrent state per sequence for layers without attention (Mamba / gated delta net hybrids). */
  recurrentBytes?: number
  /** MLA (DeepSeek-style): cached latent size per token and layer. */
  mlaWidth?: number
  fileType?: number
  sizeLabel?: string
  /** How its chat template thinks (`@shared/llm-params templateThinking`); unset = it doesn't. */
  thinking?: 'levels' | 'toggle' | 'always'
}

const T = { U8: 0, I8: 1, U16: 2, I16: 3, U32: 4, I32: 5, F32: 6, BOOL: 7, STR: 8, ARR: 9, U64: 10, I64: 11, F64: 12 } as const
const FIXED: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }

class Reader {
  private buf = Buffer.alloc(0)
  private off = 0
  private filePos = 0
  private fd: number
  constructor(fd: number) {
    this.fd = fd
  }
  private need(n: number): void {
    if (this.buf.length - this.off >= n) return
    const keep = this.buf.subarray(this.off)
    const chunk = Buffer.alloc(Math.max(n, 1 << 20))
    const got = readSync(this.fd, chunk, 0, chunk.length, this.filePos)
    this.filePos += got
    this.buf = Buffer.concat([keep, chunk.subarray(0, got)])
    this.off = 0
    if (this.buf.length < n) throw new Error('GGUF header is truncated')
  }
  u32(): number {
    this.need(4)
    const v = this.buf.readUInt32LE(this.off)
    this.off += 4
    return v
  }
  u64(): number {
    this.need(8)
    const v = Number(this.buf.readBigUInt64LE(this.off))
    this.off += 8
    return v
  }
  str(): string {
    const len = this.u64()
    if (len > 64 * 1024 * 1024) throw new Error('GGUF string too long')
    this.need(len)
    const s = this.buf.toString('utf8', this.off, this.off + len)
    this.off += len
    return s
  }
  skip(n: number): void {
    while (n > 0) {
      const step = Math.min(n, 1 << 20)
      this.need(step)
      this.off += step
      n -= step
    }
  }
  scalar(type: number): number | boolean | string {
    this.need(FIXED[type] ?? 0)
    const b = this.buf
    const o = this.off
    let v: number | boolean
    switch (type) {
      case T.U8: v = b.readUInt8(o); break
      case T.I8: v = b.readInt8(o); break
      case T.U16: v = b.readUInt16LE(o); break
      case T.I16: v = b.readInt16LE(o); break
      case T.U32: v = b.readUInt32LE(o); break
      case T.I32: v = b.readInt32LE(o); break
      case T.F32: v = b.readFloatLE(o); break
      case T.BOOL: v = b.readUInt8(o) !== 0; break
      case T.U64: v = Number(b.readBigUInt64LE(o)); break
      case T.I64: v = Number(b.readBigInt64LE(o)); break
      case T.F64: v = b.readDoubleLE(o); break
      case T.STR: return this.str()
      default: throw new Error(`Unknown GGUF value type ${type}`)
    }
    this.off += FIXED[type]
    return v
  }
}

type Value = number | boolean | string | (number | boolean)[] | { count: number }

/** Read every metadata key; arrays of numbers/bools up to 4096 entries are kept, others only counted. */
export function readGgufKv(path: string): Map<string, Value> {
  const fd = openSync(path, 'r')
  try {
    const r = new Reader(fd)
    if (r.u32() !== 0x46554747) throw new Error('Not a GGUF file')
    const version = r.u32()
    if (version < 2) throw new Error(`GGUF v${version} is too old`)
    r.u64() // tensors
    const kvCount = r.u64()
    const out = new Map<string, Value>()
    for (let i = 0; i < kvCount; i++) {
      const key = r.str()
      const type = r.u32()
      if (type !== T.ARR) {
        out.set(key, r.scalar(type))
        continue
      }
      const et = r.u32()
      const count = r.u64()
      if (et === T.STR) {
        for (let j = 0; j < count; j++) r.skip(r.u64())
        out.set(key, { count })
      } else if (FIXED[et] && count <= 4096) {
        const arr: (number | boolean)[] = []
        for (let j = 0; j < count; j++) arr.push(r.scalar(et) as number | boolean)
        out.set(key, arr)
      } else if (FIXED[et]) {
        r.skip(FIXED[et] * count)
        out.set(key, { count })
      } else throw new Error('Nested GGUF arrays are not supported')
    }
    return out
  } finally {
    closeSync(fd)
  }
}

const num = (v: Value | undefined): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

const cache = new Map<string, { sig: string; meta: GgufMeta | null }>()

/** The cached header when it's been read already (never touches the file beyond a stat). */
export function peekGgufMeta(path: string): GgufMeta | null | undefined {
  const hit = cache.get(path)
  if (!hit) return undefined
  try {
    const st = statSync(path)
    return hit.sig === `${st.size}:${st.mtimeMs}` ? hit.meta : undefined
  } catch {
    return undefined
  }
}

/** Model shape from the GGUF header (null when the file can't be read). */
export function ggufMeta(path: string): GgufMeta | null {
  let sig: string
  try {
    const st = statSync(path)
    sig = `${st.size}:${st.mtimeMs}`
  } catch {
    return null
  }
  const hit = cache.get(path)
  if (hit?.sig === sig) return hit.meta
  let meta: GgufMeta | null = null
  try {
    meta = parse(readGgufKv(path))
  } catch {
    meta = null
  }
  cache.set(path, { sig, meta })
  return meta
}

function parse(kv: Map<string, Value>): GgufMeta {
  const arch = String(kv.get('general.architecture') ?? 'llama')
  const a = (k: string): Value | undefined => kv.get(`${arch}.${k}`)
  const layers = num(a('block_count')) ?? 0
  const embd = num(a('embedding_length')) ?? 0
  const headsV = a('attention.head_count')
  const heads = num(headsV) ?? (Array.isArray(headsV) ? Math.max(...(headsV as number[])) : 0)
  const kvV = a('attention.head_count_kv')
  let headsKv: number[]
  if (Array.isArray(kvV)) headsKv = (kvV as number[]).map((x) => Number(x) || 0)
  else headsKv = new Array(layers).fill(num(kvV) ?? heads)
  // Hybrid models with attention on every n-th layer only (Qwen3-Next style).
  const interval = num(a('full_attention_interval'))
  if (interval && interval > 1 && !Array.isArray(kvV)) headsKv = headsKv.map((h, i) => ((i + 1) % interval === 0 ? h : 0))
  const keyLength = num(a('attention.key_length')) ?? (heads ? Math.round(embd / heads) : 0)
  const valueLength = num(a('attention.value_length')) ?? keyLength
  const lora = num(a('attention.kv_lora_rank'))
  const rot = num(a('rope.dimension_count'))
  const tokens = kv.get('tokenizer.ggml.tokens')
  const tpl = kv.get('tokenizer.chat_template')
  const vocab = num(a('vocab_size')) ?? (tokens && typeof tokens === 'object' && 'count' in tokens ? tokens.count : undefined)
  const window = num(a('attention.sliding_window'))
  let swa: boolean[] | undefined
  if (window) {
    const pat = a('attention.sliding_window_pattern')
    // Every n-th layer is global, the rest slide.
    const every = (n: number): boolean[] => Array.from({ length: layers }, (_, i) => (i + 1) % n !== 0)
    if (Array.isArray(pat)) swa = pat.map((x) => x === true || x === 1)
    else if (num(pat) && num(pat)! > 1) swa = every(num(pat)!)
    else if (/^gemma3/.test(arch)) swa = every(6)
    else if (/^(gemma2|gpt-?oss)/.test(arch)) swa = every(2)
    else if (/^(cohere2|llama4)/.test(arch)) swa = every(4)
  }
  // Layers without KV heads in a hybrid model carry a fixed recurrent state instead.
  const inner = num(a('ssm.inner_size'))
  const state = num(a('ssm.state_size'))
  let recurrentBytes: number | undefined
  if (inner && state) {
    const conv = num(a('ssm.conv_kernel')) ?? 4
    const groups = num(a('ssm.group_count')) ?? 1
    const perLayer = inner * state * 4 + (conv - 1) * (inner + 2 * groups * state) * 4
    const recurrent = headsKv.filter((h) => !h).length || (headsKv.every((h) => h) && /mamba|rwkv/.test(arch) ? layers : 0)
    recurrentBytes = perLayer * recurrent
  }
  return {
    arch,
    name: typeof kv.get('general.name') === 'string' ? (kv.get('general.name') as string) : undefined,
    layers,
    embd,
    heads,
    headsKv,
    keyLength,
    valueLength,
    trainedCtx: num(a('context_length')),
    vocab,
    experts: num(a('expert_count')),
    expertsUsed: num(a('expert_used_count')),
    slidingWindow: window,
    swa,
    keyLengthSwa: num(a('attention.key_length_swa')),
    valueLengthSwa: num(a('attention.value_length_swa')),
    recurrentBytes,
    mlaWidth: lora ? lora + (rot ?? 64) : undefined,
    fileType: num(kv.get('general.file_type')),
    sizeLabel: typeof kv.get('general.size_label') === 'string' ? (kv.get('general.size_label') as string) : undefined,
    thinking: templateThinking(typeof tpl === 'string' ? tpl : '')
  }
}

export type KvType = 'f16' | 'q8_0' | 'q4_0'
const KV_BYTES: Record<KvType, number> = { f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 }

/**
 * Context memory for `ctx` tokens: the KV cache (sliding-window layers keep only their window, MLA
 * models their latent) plus the recurrent state of hybrid models. Matches llama.cpp's own
 * "context" figure for the common architectures.
 */
export function kvBytes(meta: GgufMeta, ctx: number, typeK: KvType = 'f16', typeV: KvType = typeK, seqs = 4): number {
  const bk = KV_BYTES[typeK]
  const bv = KV_BYTES[typeV]
  if (meta.mlaWidth) return meta.layers * ctx * meta.mlaWidth * bk
  // llama-server keeps a recurrent state per slot (4 by default); the KV cache is shared.
  let total = (meta.recurrentBytes ?? 0) * seqs
  meta.headsKv.forEach((h, i) => {
    if (!h) return
    const slide = !!meta.swa?.[i] && !!meta.slidingWindow
    const tokens = slide ? Math.min(ctx, meta.slidingWindow! + 512) : ctx
    const k = slide ? (meta.keyLengthSwa ?? meta.keyLength) : meta.keyLength
    const v = slide ? (meta.valueLengthSwa ?? meta.valueLength) : meta.valueLength
    total += tokens * h * (k * bk + v * bv)
  })
  return total
}

/**
 * Scratch llama.cpp allocates on a device: the compute graph, dominated by the logits on the
 * device that holds the output layer (`last`), activations on the others.
 */
export function computeBytes(meta: GgufMeta | null, last = true): number {
  if (!meta) return (last ? 600 : 200) * 2 ** 20
  if (last) return (meta.vocab ?? 128_000) * 512 * 4 + 32 * 2 ** 20
  return Math.max(96 * 2 ** 20, meta.embd * 512 * 4 * 8 + 48 * 2 ** 20)
}
