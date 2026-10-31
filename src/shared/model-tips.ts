// Suggestions for loading and running a text model better (Model server → the cards and panels; `settings.serve.tips`,
// default on; app tool `model_server tips`): each one is about this model on this PC — from the plan of where it goes,
// its load options, its inference defaults and how fast it just ran — so nothing's offered that wouldn't change anything,
// and one that's been applied stops showing. Pure: `scripts/test-model-server.mjs` covers it.
import { sizeLabel } from './context'
import type { LlamaPlan } from './llama'
import type { ServeInference } from './serve'
import type { LlamaModelLoad } from './types'

export interface ModelTip {
  id: string
  /** Loading it, or how it answers. */
  about: 'load' | 'inference'
  text: string
  /** What Apply saves for this model, with its label (nothing = just something to know). */
  apply?: { label: string; load?: LlamaModelLoad; inference?: ServeInference }
}

export interface TipInput {
  name: string
  /** Its connector's kind: llama.cpp gets every load option, LM Studio its own few. */
  kind?: string
  thinks?: boolean
  mtp?: boolean
  /** The plan for where it goes (llama.cpp). */
  plan?: LlamaPlan
  /** The engine's settings with this model's own load options over them. */
  cfg?: { ctx?: number; flashAttn?: string; kvType?: string; mlock?: boolean }
  /** This model's own load options. */
  own?: LlamaModelLoad
  inference?: ServeInference
  /** What it measured last (llama.cpp's tokens per second). */
  speed?: { prompt?: number; gen?: number }
}

const GB = 2 ** 30
const gb = (n: number): string => `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)} GB`

export function modelTips(t: TipInput): ModelTip[] {
  const out: ModelTip[] = []
  const add = (id: string, about: ModelTip['about'], text: string, apply?: ModelTip['apply']): void => void out.push({ id, about, text, ...(apply ? { apply } : {}) })
  const own = t.own ?? {}
  const inf = t.inference ?? {}
  const llama = t.kind === 'llamacpp'
  const ctx = t.plan?.ctx ?? own.ctx ?? t.cfg?.ctx

  if (llama && t.plan) {
    const p = t.plan
    if (p.fit === 'partial' && p.cpu > 256 * 2 ** 20) {
      // Half the context only helps when the context is what's taking the room (at 32k on a Q8 cache it frees a few hundred MB).
      if (ctx && ctx > 16384 && p.need.context / 2 >= Math.min(GB, p.cpu / 2)) add('spill', 'load', `About ${gb(p.cpu)} of ${t.name} would run from RAM, which is much slower than the GPU. A smaller context keeps more of it on the GPU.`, { label: `Use ${sizeLabel(Math.round(ctx / 2))} context`, load: { ctx: Math.round(ctx / 2) } })
      else add('spill', 'load', `About ${gb(p.cpu)} of ${t.name} would run from RAM, which is much slower than the GPU. A smaller quantization of it fits more on the GPU.`)
    }
    const full = p.skipped.find((s) => /^Almost full/.test(s.reason))
    if (full) add('full', 'load', `${full.label} is almost full, so this model won't use it. Settings → GPUs → Free GPU memory shows what's holding it.`)
    const trained = p.model?.trainedCtx
    if (trained && ctx && ctx > trained) add('trained', 'load', `${t.name} was trained for ${sizeLabel(trained)} of context. Past that its answers tend to get worse.`, { label: `Use ${sizeLabel(trained)} context`, load: { ctx: trained } })
    // Room left after everything's placed: batch sizes cost GPU memory.
    const room = p.fit === 'gpu' && p.devices.length ? Math.min(...p.devices.map((d) => d.free - d.bytes)) : 0
    if (room > 2 * GB && !own.ubatch && !own.batch) add('batch', 'load', 'There’s room to spare on the GPU. A bigger batch reads long prompts faster, which helps apps that send long conversations.', { label: 'Use batch 4096 / 1024', load: { batch: 4096, ubatch: 1024 } })
  }
  if (llama) {
    if (t.cfg?.flashAttn === 'off') add('flash', 'load', 'Flash attention is off. Turning it on uses less memory and reads long prompts faster.', { label: 'Turn it on', load: { flashAttn: 'on' } })
    if ((t.cfg?.kvType ?? 'f16') === 'f16' && ctx && ctx >= 32768) add('kv', 'load', 'A Q8 context cache holds a long conversation in about half the memory, with little change in the answers.', { label: 'Use a Q8 cache', load: { kvType: 'q8_0', flashAttn: 'on' } })
    if (t.mtp && (own.spec ?? 'none') === 'none') add('mtp', 'load', 'This build has MTP heads for drafting ahead. Turning that on can make replies noticeably faster.', { label: 'Turn on MTP drafting', load: { spec: 'draft-mtp' } })
    else if (!t.mtp && (own.spec ?? 'none') === 'none') add('ngram', 'load', 'N-gram drafting speeds up replies that repeat text, like code and edits, at no memory cost.', { label: 'Turn it on', load: { spec: 'ngram-mod' } })
    if (own.parallel === 1) add('parallel', 'load', 'Parallel is 1, so calls take turns. Automatic lets several apps run side by side, sharing the context.', { label: 'Back to Automatic', load: { parallel: undefined } })
    if (ctx && ctx < 16384) add('short', 'load', 'Apps with tools send a lot up front: their tool lists alone can take 8–20k tokens. A short context means reloads, or calls that fail.', { label: 'Use 32k context', load: { ctx: 32768 } })
    if (t.plan?.fit === 'partial' && !t.cfg?.mlock && !own.mlock && t.plan.ram.free > t.plan.cpu * 1.5) add('mlock', 'load', 'Part of this model runs from RAM. Keeping it locked there stops Windows paging it out, so speed stays steady.', { label: 'Keep it in RAM', load: { mlock: true } })
  }
  if (t.kind === 'lmstudio' && !own.ctx) add('lm-ctx', 'load', 'Set a context length here and LM Studio won’t need to reload this model when a longer call comes in.', { label: 'Use 32k context', load: { ctx: 32768 } })

  if (t.speed?.gen !== undefined && t.speed.gen > 0 && t.speed.gen < 10) add('slow-gen', 'inference', `It last wrote ${t.speed.gen.toFixed(1)} tokens a second. A smaller quantization or context usually helps, and so does more of it on the GPU.`)
  if (t.speed?.prompt !== undefined && t.speed.prompt > 0 && t.speed.prompt < 200) add('slow-prompt', 'inference', `It last read prompts at ${Math.round(t.speed.prompt)} tokens a second, so long conversations take a while to start.`)
  if (t.thinks && !inf.thinking) add('think', 'inference', 'This model thinks before it answers. Turning that off makes replies start sooner for quick tasks.', { label: 'Thinking off', inference: { thinking: 'off' } })
  if (inf.temperature === undefined && inf.minP === undefined) add('sampling', 'inference', 'Temperature 0.7 with Min P 0.1 is a steady default: varied without rambling. It only fills in for calls that don’t set their own.', { label: 'Use them', inference: { temperature: 0.7, minP: 0.1 } })
  if (inf.repeatPenalty === undefined) add('repeat', 'inference', 'If replies start going round in circles, a Repeat Penalty of about 1.05 helps. Much higher hurts prose and code.', { label: 'Use 1.05', inference: { repeatPenalty: 1.05 } })
  if (inf.maxTokens === undefined) add('cap', 'inference', 'A Longest reply limit stops a runaway reply filling the context.', { label: 'Limit to 4096', inference: { maxTokens: 4096 } })
  if (llama) add('cache', 'inference', 'Long prompts are only read once. While an app keeps its earlier messages unchanged, the next call starts from the cache, so keep the model loaded between calls.')
  return out
}

/** A list in a new order each time, so the same suggestion doesn't always come first. */
export function shuffled<T>(list: T[], random: () => number = Math.random): T[] {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}
