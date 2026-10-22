// Text models in use right now: every request `runLlm` makes (chats, voice, stories, agents through the bridge) holds
// its model until it ends — first while it gets the model ready (loading, a bigger context), then while it streams.
// Whatever unloads or reloads models — a flow making room for a render, Free GPU memory, LM Studio reloading a model
// with a bigger context, llama.cpp switching models — asks here first and waits for (or leaves alone) a model that's
// answering, instead of cutting a reply off ("Model unloaded").

interface Use {
  n: number
  last: number
}

const uses = new Map<string, Use>()
const waiters = new Set<() => void>()

/** One name for a model however it's written: LM Studio's instance ids (`key:2`), a GGUF path or file name. */
export function modelKey(model: string): string {
  return model
    .replace(/\\/g, '/')
    .replace(/^.*\//, '')
    .replace(/\.gguf$/i, '')
    .replace(/:\d+$/, '')
    .toLowerCase()
}

export interface ModelQuery {
  connectorId?: string
  kind?: string
  model?: string
}

const keyOf = (q: ModelQuery): string => (q.model && q.connectorId ? `${q.connectorId}::${modelKey(q.model)}` : q.connectorId ? `c:${q.connectorId}` : q.kind ? `k:${q.kind}` : '')
const keysOf = (connectorId: string, kind: string, model: string): string[] => [`c:${connectorId}`, `k:${kind}`, `${connectorId}::${modelKey(model)}`]

function bump(k: string, d: number): void {
  const u = uses.get(k) ?? { n: 0, last: 0 }
  u.n = Math.max(0, u.n + d)
  u.last = Date.now()
  uses.set(k, u)
}

function changed(): void {
  for (const w of [...waiters]) w()
}

export interface ModelHold {
  /** It's past getting the model ready and streams from it now. */
  streaming(): void
  /** The request is over (twice is harmless). */
  release(): void
}

/** Mark a model in use for one request. */
export function holdModel(connectorId: string, kind: string, model: string): ModelHold {
  const keys = keysOf(connectorId, kind, model)
  for (const k of keys) bump(`any|${k}`, 1)
  let live = false
  let done = false
  return {
    streaming: () => {
      if (live || done) return
      live = true
      for (const k of keys) bump(`live|${k}`, 1)
      changed()
    },
    release: () => {
      if (done) return
      done = true
      for (const k of keys) bump(`any|${k}`, -1)
      if (live) for (const k of keys) bump(`live|${k}`, -1)
      changed()
    }
  }
}

/**
 * How many requests use it: a model of a connector, a whole connector, or every connector of a kind ('llamacpp').
 * `streaming` = only those streaming from it now (not ones still waiting for it to load).
 */
export function modelUses(q: ModelQuery, streaming = false): number {
  return uses.get(`${streaming ? 'live' : 'any'}|${keyOf(q)}`)?.n ?? 0
}

/** Milliseconds since it was last used (0 = in use now, Infinity = never). */
export function idleFor(q: ModelQuery): number {
  const u = uses.get(`any|${keyOf(q)}`)
  if (!u) return Infinity
  return u.n ? 0 : Date.now() - u.last
}

/**
 * Wait until nothing uses it (`streaming`: nothing streams from it), up to `maxMs`. True = it's free; false = still
 * busy when the time ran out or `signal` stopped the wait.
 */
export function whenFree(q: ModelQuery, maxMs: number, opts: { streaming?: boolean; signal?: AbortSignal } = {}): Promise<boolean> {
  const busy = (): boolean => modelUses(q, opts.streaming) > 0
  if (!busy()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(timer)
      waiters.delete(check)
      opts.signal?.removeEventListener('abort', stop)
      resolve(ok)
    }
    const check = (): void => {
      if (!busy()) done(true)
    }
    const stop = (): void => done(false)
    const timer = setTimeout(() => done(!busy()), maxMs)
    waiters.add(check)
    opts.signal?.addEventListener('abort', stop, { once: true })
  })
}
