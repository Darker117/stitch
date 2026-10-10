// Subagents of Stitch's own agent loop (`spawn_subagents`): what a batch looks like while it runs, and the memory plan
// that decides which model each subagent runs on and how many run at once. Pure — the renderer gathers the facts
// (`lib/agent/subagents.ts`), `scripts/test-subagent-planner.mjs` checks the rules.
//
// Rules, in order:
// - A subagent runs on the model it asked for, else the parent's.
// - A hosted model (OpenAI, Anthropic, OpenRouter, Gemini, a remote server) costs no local memory: they run in
//   parallel up to the cap (`maxParallel`, auto = 4).
// - A local model that is already loaded is shared: requests go to the same instance, as many at once as it serves
//   (llama.cpp's parallel slots, LM Studio's parallel predictions, else one) — the rest wait for a free slot. Nothing
//   new is loaded.
// - A local model that isn't loaded is loaded only when it fits next to everything else: free GPU memory after the
//   reserves (the voice engine and realtime listening during a voice call, ComfyUI's working room) or, for a CPU
//   model, free RAM. Stitch's llama.cpp engine holds one model at a time, so a different GGUF there never loads
//   beside the parent's. What doesn't fit runs on a hosted model when the user has one, else on the parent's model.
// - The user's own LM Studio / Ollama models are never unloaded for subagents; what a batch loaded is let go after.
// - A subagent's tools are the areas it asked for, never more than its parent agent may use (`helperToolGroups`).

export type SubagentStatus = 'waiting' | 'running' | 'done' | 'error' | 'cancelled'

/** One subagent of a batch, as the chat's card shows it. */
export interface SubagentRun {
  id: string
  name: string
  task: string
  status: SubagentStatus
  /** Waiting: for a free slot / memory (the plan's cap) or for the one before it (in sequence). */
  waitingFor?: 'memory' | 'turn'
  /** The model it runs on (label). */
  model?: string
  steps: number
  startedAt?: number
  endedAt?: number
  /** Its final report (trimmed). */
  report?: string
  error?: string
  /** Its conversation (hidden in the card until revealed), trimmed to a sensible size. */
  transcript?: TranscriptItem[]
  /** Its own context use (tokens at its last request) and its model's window. */
  usage?: { used: number; limit?: number }
}

/** One step of a helper agent's conversation, as the chat shows it (Stitch subagents and DeepSeek Harness helpers). */
export interface TranscriptItem {
  role: 'user' | 'assistant' | 'tool'
  text: string
  reasoning?: string
  /** Tool calls this step made, with what they answered. */
  tools?: { name: string; args?: string; result?: string; error?: boolean }[]
}

/**
 * The tool areas a helper agent (a subagent, a workflow's agent) gets: what it asked for — unset = all of its
 * parent's — but never more than the parent agent may use ('all' = every area, 'none' = none, a list = those).
 */
export function helperToolGroups<G extends string>(parent: 'all' | 'none' | G[] | undefined, asked: 'all' | 'none' | G[] | undefined): 'all' | 'none' | G[] {
  const p = parent ?? 'all'
  if (asked === undefined) return p
  if (p === 'none' || asked === 'none') return 'none'
  if (p === 'all') return asked
  if (asked === 'all') return p
  const both = [...new Set(asked)].filter((g) => p.includes(g))
  return both.length ? both : 'none'
}

/** Limits that keep stored conversations small. */
export const TRANSCRIPT_LIMITS = { items: 60, text: 2000, reasoning: 1500, args: 300, result: 1200, total: 40_000 }

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Trim a conversation for storing: per-field caps, then the oldest steps go (the task stays first). */
export function trimTranscript(items: TranscriptItem[]): TranscriptItem[] {
  const L = TRANSCRIPT_LIMITS
  let out = items.map((it) => ({
    role: it.role,
    text: clip(it.text, L.text),
    ...(it.reasoning ? { reasoning: clip(it.reasoning, L.reasoning) } : {}),
    ...(it.tools?.length ? { tools: it.tools.map((t) => ({ name: t.name, ...(t.args ? { args: clip(t.args, L.args) } : {}), ...(t.result ? { result: clip(t.result, L.result) } : {}), ...(t.error ? { error: true } : {}) })) } : {})
  }))
  const size = (xs: TranscriptItem[]): number => xs.reduce((n, x) => n + x.text.length + (x.reasoning?.length ?? 0) + (x.tools ?? []).reduce((m, t) => m + (t.args?.length ?? 0) + (t.result?.length ?? 0), 0), 0)
  while (out.length > 2 && (out.length > L.items || size(out) > L.total)) out = [out[0], ...out.slice(2)]
  return out
}

export interface SubagentBatchView {
  id: string
  chatId: string
  mode: 'parallel' | 'sequence'
  /** Started from voice chat / with wait off: the tool returned at once; results arrive as a note in the chat. */
  background: boolean
  runs: SubagentRun[]
  /** The memory plan in words ("2 at a time on Qwen3 8B — its parallel slots"). */
  plan: string
  startedAt: number
  endedAt?: number
}

// ─── the plan ────────────────────────────────────────────────────────────────

export type ModelPlace = 'hosted' | 'llamacpp' | 'lmstudio' | 'ollama' | 'local'

/** A text model a subagent could run on. */
export interface PlanModel {
  /** `connectorId::model` */
  key: string
  label: string
  place: ModelPlace
  /** Loaded right now (local models). */
  loaded: boolean
  /** Replies the loaded instance serves at once (llama.cpp slots, LM Studio parallel); unset = 1 (local) / no limit (hosted). */
  slots?: number
  /** Memory a fresh load needs (bytes, weights + context), when known. */
  needBytes?: number
  /** Loads onto the CPU / RAM (no GPU). */
  cpu?: boolean
}

export interface SubagentPlanInput {
  parent: PlanModel
  /** Per subagent: the model it asked for (unset = the parent's). */
  wanted: (PlanModel | undefined)[]
  /** Each GPU: free memory now (bytes). */
  gpus: { key: string; free: number }[]
  ramFree: number
  /** Memory to keep free besides what's loaded: per GPU (ComfyUI's working room, a voice engine about to load) and RAM (realtime listening). */
  reserve: { gpu?: string; bytes: number }[]
  ramReserve: number
  /** `settings.agents.subagents.maxParallel`: 0 / unset = auto. */
  maxParallel?: number
  /**
   * Workflow runs (`@shared/workflows`): how many at once on auto, and the most `maxParallel` may ask for — hosted
   * models run up to `WORKFLOW_LIMITS.hostedParallel` there. Unset (batches) = 4 on auto, at most 8.
   */
  autoCap?: number
  mode: 'parallel' | 'sequence'
  /** A hosted model the user has set up, for what doesn't fit locally. */
  hosted?: PlanModel
}

export interface SubagentPlan {
  /** Per subagent: the model it runs on, whether the batch loads it, and why it isn't the one it asked for. */
  assign: { model: PlanModel; load: boolean; note?: string }[]
  /** At most this many run at once. */
  parallel: number
  /** Per model key: at most this many of its subagents at once. */
  perModel: Record<string, number>
  /** The decision in words. */
  note: string
}

const AUTO_CAP = 4
const MAX_CAP = 8
/** Context, compute buffers and a margin on top of a model file. */
const LOAD_FACTOR = 1.2
const LOAD_EXTRA = 1.0 * 2 ** 30

/** Memory a model needs to load (weights + context + margin), when its file size is known. */
export function loadNeed(fileBytes: number | undefined): number | undefined {
  return fileBytes ? Math.round(fileBytes * LOAD_FACTOR + LOAD_EXTRA) : undefined
}

const gb = (b: number): string => `${(b / 2 ** 30).toFixed(b >= 10 * 2 ** 30 ? 0 : 1)} GB`

export function planSubagents(input: SubagentPlanInput): SubagentPlan {
  const n = input.wanted.length
  const auto = input.autoCap && input.autoCap > 0 ? Math.round(input.autoCap) : AUTO_CAP
  const cap = Math.max(1, Math.min(Math.max(MAX_CAP, auto), input.maxParallel && input.maxParallel > 0 ? Math.round(input.maxParallel) : auto))
  // Room left per GPU and in RAM after the reserves; loads the batch decides on come off it.
  const room = new Map(input.gpus.map((g) => [g.key, g.free - input.reserve.filter((r) => r.gpu === g.key).reduce((a, r) => a + r.bytes, 0)]))
  const unplaced = input.reserve.filter((r) => !r.gpu || !room.has(r.gpu)).reduce((a, r) => a + r.bytes, 0)
  let ram = input.ramFree - input.ramReserve - unplaced
  const loads = new Map<string, boolean>()
  const notes: string[] = []

  const fitLoad = (m: PlanModel): boolean => {
    if (loads.has(m.key)) return loads.get(m.key)!
    let ok = false
    if (m.needBytes !== undefined) {
      if (m.cpu) {
        if (ram >= m.needBytes) {
          ram -= m.needBytes
          ok = true
        }
      } else {
        const best = [...room.entries()].sort((a, b) => b[1] - a[1])[0]
        if (best && best[1] >= m.needBytes) {
          room.set(best[0], best[1] - m.needBytes)
          ok = true
        }
      }
    }
    loads.set(m.key, ok)
    return ok
  }

  const assign = input.wanted.map((w): SubagentPlan['assign'][number] => {
    const m = w ?? input.parent
    if (m.place === 'hosted' || m.loaded) return { model: m, load: false }
    // Not loaded. Stitch's llama.cpp engine holds one model: another GGUF would replace the parent's.
    const replacesParent = m.place === 'llamacpp' && input.parent.place === 'llamacpp' && m.key !== input.parent.key
    if (!replacesParent && fitLoad(m)) return { model: m, load: true }
    const why = replacesParent ? `${m.label} would replace the model this chat runs on` : m.needBytes === undefined ? `${m.label} isn’t loaded and its size is unknown` : `${m.label} (${gb(m.needBytes)}) doesn’t fit next to what’s loaded`
    if (input.hosted) return { model: input.hosted, load: false, note: `${why} — runs on ${input.hosted.label}` }
    if (m.key !== input.parent.key) return { model: input.parent, load: input.parent.place !== 'hosted' && !input.parent.loaded, note: `${why} — runs on ${input.parent.label}` }
    // The parent's own model isn't loaded either (it loads with the first request, as for the chat itself).
    return { model: m, load: false }
  })

  // Per model: hosted = the cap; local = its slots (shared instance), one when it isn't known.
  const perModel: Record<string, number> = {}
  for (const a of assign) {
    const m = a.model
    perModel[m.key] = m.place === 'hosted' ? cap : Math.max(1, Math.min(cap, m.slots ?? 1))
  }
  const users = new Map<string, number>()
  for (const a of assign) users.set(a.model.key, (users.get(a.model.key) ?? 0) + 1)
  let parallel = input.mode === 'sequence' ? 1 : Math.min(cap, n, [...users.entries()].reduce((s, [k, c]) => s + Math.min(c, perModel[k]), 0))
  parallel = Math.max(1, parallel)

  // In words: per model, how many share it at once.
  const parts = [...users.entries()].map(([k, count]) => {
    const m = assign.find((a) => a.model.key === k)!.model
    const at = input.mode === 'sequence' ? 1 : Math.min(count, perModel[k])
    const how = m.place === 'hosted' ? 'hosted' : assign.some((a) => a.model.key === k && a.load) ? 'loaded for them' : m.loaded ? (at > 1 ? `shares its ${m.slots} parallel slots` : 'shares the loaded model') : 'loads with the first request'
    return `${count} on ${m.label} (${how}${count > at ? `, ${at} at a time` : ''})`
  })
  notes.push(...assign.map((a) => a.note).filter((x): x is string => !!x))
  const head = input.mode === 'sequence' ? 'One after another' : parallel >= n ? `All ${n} at once` : `${parallel} at a time`
  return { assign, parallel, perModel, note: [`${head}: ${parts.join('; ')}.`, ...[...new Set(notes)].map((x) => `${x}.`)].join(' ') }
}
