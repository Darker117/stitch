// The main process's log: `<userData>/logs/main.log` (rotated to main.1.log past 4 MB). Packaged builds have no
// console, so every `console.warn` / `console.error` lands here too, with crashes, hangs and the renderer's errors —
// what's needed to tell later why something failed.
import { app } from 'electron'
import { appendFile, mkdir, open, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { inspect } from 'node:util'

export type LogLevel = 'info' | 'warn' | 'error'

const MAX_BYTES = 4 * 1024 * 1024

let dir: string | undefined
let queue: string[] = []
let writing = false
let size = -1

export function logDir(): string {
  dir ??= join(app.getPath('userData'), 'logs')
  return dir
}

export function logFile(): string {
  return join(logDir(), 'main.log')
}

const text = (v: unknown): string => (typeof v === 'string' ? v : v instanceof Error ? (v.stack ?? v.message) : inspect(v, { depth: 4, breakLength: 160 }))

/** Write one line (or several) to the log. Never throws, never blocks: lines are appended in the background. */
export function log(level: LogLevel, area: string, ...parts: unknown[]): void {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${area}] ${parts.map(text).join(' ')}`
  queue.push(line.length > 8000 ? `${line.slice(0, 8000)} …` : line)
  if (queue.length > 2000) queue = queue.slice(-1500)
  if (!writing) void drain()
}

async function drain(): Promise<void> {
  writing = true
  try {
    await mkdir(logDir(), { recursive: true })
    while (queue.length) {
      const batch = `${queue.join('\n')}\n`
      queue = []
      if (size < 0) size = await stat(logFile()).then((s) => s.size, () => 0)
      if (size + batch.length > MAX_BYTES) {
        await rename(logFile(), join(logDir(), 'main.1.log')).catch(() => {})
        size = 0
      }
      await appendFile(logFile(), batch, 'utf8')
      size += Buffer.byteLength(batch)
    }
  } catch {
    /* a log that can't be written must never take anything down */
  } finally {
    writing = false
  }
}

/** The log's last `lines` lines (only those containing `filter`, when given), from its last 512 KB. */
export async function logTail(lines = 80, filter?: string): Promise<string[]> {
  try {
    const f = await open(logFile(), 'r')
    try {
      const { size } = await f.stat()
      const len = Math.min(size, 512 * 1024)
      const buf = Buffer.alloc(len)
      await f.read(buf, 0, len, size - len)
      let all = buf.toString('utf8').split('\n')
      if (len < size) all = all.slice(1)
      const want = filter?.trim().toLowerCase()
      return all.filter((l) => l && (!want || l.toLowerCase().includes(want))).slice(-Math.max(1, Math.min(400, lines)))
    } finally {
      await f.close()
    }
  } catch {
    return []
  }
}

let installed = false

/** Mirror console.warn / console.error into the log (they keep printing to the console too). */
export function installConsoleLog(): void {
  if (installed) return
  installed = true
  const area = (args: unknown[]): [string, unknown[]] => {
    const first = args[0]
    const m = typeof first === 'string' ? /^\[([\w:/.-]+)\]\s*(.*)$/s.exec(first) : null
    return m ? [m[1], [m[2], ...args.slice(1)].filter((x) => x !== '')] : ['main', args]
  }
  for (const level of ['warn', 'error'] as const) {
    const orig = console[level].bind(console)
    console[level] = (...args: unknown[]): void => {
      orig(...args)
      // Electron repeats every failed IPC handler with a stack; `ipc.ts` already logged it in one line.
      if (typeof args[0] === 'string' && args[0].startsWith('Error occurred in handler for')) return
      const [a, rest] = area(args)
      log(level, a, ...rest)
    }
  }
}
