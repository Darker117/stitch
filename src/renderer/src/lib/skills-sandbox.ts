// Host side of the skill tool sandbox: one fresh worker per run, a CPU budget (time the tool spends running
// its own code, paused while the host answers a `stitch.*` call), a wall-clock limit, and the call channel.
// What a call may do is decided by `dispatch` (`skills-tools.ts`), which checks the skill's permissions.

export interface SandboxLog {
  level: 'log' | 'info' | 'warn' | 'error'
  message: string
}

export interface SandboxCall {
  method: string
  ms: number
  ok: boolean
  /** Refused because the skill lacks the permission. */
  denied?: boolean
  error?: string
}

export interface SandboxResult {
  ok: boolean
  value?: unknown
  error?: string
  /** Line of the failure in the tool's code. */
  line?: number
  logs: SandboxLog[]
  calls: SandboxCall[]
  ms: number
  timedOut?: boolean
}

/** Raised by `dispatch` when a permission is missing. */
export class DeniedError extends Error {}

export type Dispatch = (method: string, params: unknown[]) => Promise<unknown>

const SPAWN_TIMEOUT_MS = 10_000

function spawn(): Promise<Worker> {
  return new Promise<Worker>((resolve, reject) => {
    let w: Worker
    try {
      w = new Worker(new URL('./skills-sandbox.worker.ts', import.meta.url), { type: 'module', name: 'stitch-skill-tool' })
    } catch (err) {
      reject(err)
      return
    }
    const timer = setTimeout(() => {
      w.terminate()
      reject(new Error('The skill sandbox did not start'))
    }, SPAWN_TIMEOUT_MS)
    w.onmessage = (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type !== 'ready') return
      clearTimeout(timer)
      w.onmessage = null
      w.onerror = null
      resolve(w)
    }
    w.onerror = (e: ErrorEvent) => {
      e.preventDefault()
      clearTimeout(timer)
      w.terminate()
      reject(new Error(e.message || 'The skill sandbox failed to start'))
    }
  })
}

let spare: Promise<Worker> | null = null

/** Start a worker ahead of time (the editor's tester does this when it opens). */
export function prewarmSkillSandbox(): void {
  if (!spare) {
    spare = spawn()
    spare.catch(() => (spare = null))
  }
}

async function take(): Promise<Worker> {
  const s = spare
  spare = null
  if (s) {
    try {
      return await s
    } catch {
      /* fall through */
    }
  }
  return spawn()
}

/**
 * Run a tool's code once: `run(args, stitch)`. Never throws.
 * `cpuMs` bounds the tool's own computing (endless loops), `wallMs` the whole run including host calls.
 */
export async function runInSandbox(
  code: string,
  args: unknown,
  context: Record<string, unknown>,
  dispatch: Dispatch,
  opts: { cpuMs?: number; wallMs?: number; onLog?: (l: SandboxLog) => void; signal?: AbortSignal } = {}
): Promise<SandboxResult> {
  const cpuMs = opts.cpuMs ?? 4000
  const wallMs = opts.wallMs ?? 300_000
  const logs: SandboxLog[] = []
  const calls: SandboxCall[] = []
  const t0 = performance.now()
  let w: Worker
  try {
    w = await take()
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), logs, calls, ms: 0 }
  }
  return new Promise<SandboxResult>((resolve) => {
    let done = false
    let outstanding = 0
    let cpuLeft = cpuMs
    let activeSince: number | null = null
    let cpuTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (r: Omit<SandboxResult, 'logs' | 'calls' | 'ms'>): void => {
      if (done) return
      done = true
      clearTimeout(cpuTimer)
      clearTimeout(wall)
      opts.signal?.removeEventListener('abort', onAbort)
      w.onmessage = null
      w.onerror = null
      w.terminate()
      resolve({ ...r, logs, calls, ms: Math.round(performance.now() - t0) })
    }
    const pause = (): void => {
      if (activeSince === null) return
      cpuLeft -= performance.now() - activeSince
      activeSince = null
      clearTimeout(cpuTimer)
    }
    const resume = (): void => {
      if (done || outstanding > 0 || activeSince !== null) return
      activeSince = performance.now()
      cpuTimer = setTimeout(() => finish({ ok: false, timedOut: true, error: `The tool ran its own code for over ${(cpuMs / 1000).toFixed(0)} s without stopping (an endless loop?)` }), Math.max(0, cpuLeft))
    }
    const wall = setTimeout(() => finish({ ok: false, timedOut: true, error: `The tool did not finish within ${Math.round(wallMs / 1000)} s` }), wallMs)
    const onAbort = (): void => finish({ ok: false, error: 'Stopped' })
    opts.signal?.addEventListener('abort', onAbort)

    w.onmessage = (e: MessageEvent) => {
      const msg = e.data as { type?: string; id?: number; method?: string; params?: unknown[]; level?: SandboxLog['level']; message?: string; ok?: boolean; value?: unknown; error?: string; line?: number }
      if (!msg || done) return
      if (msg.type === 'log') {
        const l = { level: msg.level ?? 'log', message: String(msg.message ?? '') }
        logs.push(l)
        opts.onLog?.(l)
      } else if (msg.type === 'call' && typeof msg.id === 'number') {
        const id = msg.id
        const method = String(msg.method ?? '')
        const started = performance.now()
        outstanding++
        pause()
        dispatch(method, Array.isArray(msg.params) ? msg.params : [])
          .then(
            (value) => {
              calls.push({ method, ms: Math.round(performance.now() - started), ok: true })
              return { type: 'reply', id, ok: true, value }
            },
            (err: unknown) => {
              const error = err instanceof Error ? err.message : String(err)
              calls.push({ method, ms: Math.round(performance.now() - started), ok: false, denied: err instanceof DeniedError || undefined, error })
              return { type: 'reply', id, ok: false, error }
            }
          )
          .then((reply) => {
            if (done) return
            try {
              w.postMessage(reply)
            } catch (err) {
              w.postMessage({ type: 'reply', id, ok: false, error: `The answer could not be passed to the tool: ${err instanceof Error ? err.message : String(err)}` })
            }
            outstanding--
            resume()
          })
      } else if (msg.type === 'done') {
        finish({ ok: !!msg.ok, value: msg.value, error: msg.error, line: msg.line })
      }
    }
    w.onerror = (e: ErrorEvent) => {
      e.preventDefault()
      finish({ ok: false, error: e.message || 'The tool crashed the sandbox' })
    }
    w.onmessageerror = () => finish({ ok: false, error: 'The tool produced data that cannot be passed back' })
    try {
      w.postMessage({ type: 'run', code, args, context })
      resume()
    } catch (err) {
      finish({ ok: false, error: `Could not pass the arguments to the tool: ${err instanceof Error ? err.message : String(err)}` })
    }
  })
}
