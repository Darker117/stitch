// Settings → Text engine → Hardware: CPU name / architecture / instruction sets, RAM, GPUs on this
// PC and linked PCs, and live usage for the resource monitor.
import { execFile } from 'node:child_process'
import { arch, cpus, freemem, totalmem } from 'node:os'
import { promisify } from 'node:util'
import type { LlamaHardware } from '@shared/llama'
import { linkedNodes } from '../../cluster'
import { gpuStats } from '../../cluster/hardware'

const run = promisify(execFile)

// IsProcessorFeaturePresent: SSE3, SSSE3, SSE4.1, SSE4.2, AVX, AVX2, AVX-512F.
const FEATURES: [number, string][] = [
  [13, 'SSE3'],
  [36, 'SSSE3'],
  [37, 'SSE4.1'],
  [38, 'SSE4.2'],
  [39, 'AVX'],
  [40, 'AVX2'],
  [41, 'AVX512']
]

let flags: Promise<string[]> | null = null
/** Set from llama.cpp's own system_info line once the engine has run (it knows FMA, F16C, VNNI…). */
let fromLlama: string[] | undefined

export function setLlamaCpuFeatures(list: string[]): void {
  if (list.length) fromLlama = list
}

function cpuFlags(): Promise<string[]> {
  flags ??= (async () => {
    if (process.platform !== 'win32') return []
    const ids = FEATURES.map(([n]) => n).join(',')
    const ps = `Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint f);'; (@(${ids}) | % { '{0}={1}' -f $_, [int][W.K]::IsProcessorFeaturePresent($_) }) -join ','`
    try {
      const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true, timeout: 20_000 })
      const on = new Set(
        (/[\d=,]+/.exec(stdout)?.[0] ?? '')
          .split(',')
          .filter((p) => p.endsWith('=1'))
          .map((p) => Number(p.split('=')[0]))
      )
      return FEATURES.filter(([n]) => on.has(n)).map(([, name]) => name)
    } catch {
      return []
    }
  })()
  return flags
}

// Whole-system CPU load from the time spent idle between two samples.
let lastCpu: { idle: number; total: number } | null = null
function cpuLoad(): number | undefined {
  const c = cpus()
  const idle = c.reduce((n, x) => n + x.times.idle, 0)
  const total = c.reduce((n, x) => n + x.times.idle + x.times.user + x.times.sys + x.times.irq + x.times.nice, 0)
  const prev = lastCpu
  lastCpu = { idle, total }
  if (!prev || total <= prev.total) return undefined
  return Math.round(100 * (1 - (idle - prev.idle) / (total - prev.total)))
}

async function workingSet(pid: number): Promise<number | undefined> {
  if (process.platform !== 'win32') return undefined
  try {
    const { stdout } = await run('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5000 })
    // "llama-server.exe","1234","Console","1","8,123,456 K"
    const m = /"([\d.,\s ]+)\s*K"\s*$/m.exec(stdout.trim())
    return m ? Number(m[1].replace(/[^\d]/g, '')) * 1024 : undefined
  } catch {
    return undefined
  }
}

export async function llamaHardware(enginePid?: number): Promise<LlamaHardware> {
  const [gpus, list, memory] = await Promise.all([gpuStats(), cpuFlags(), enginePid ? workingSet(enginePid) : Promise.resolve(undefined)])
  const c = cpus()
  return {
    cpu: { model: (c[0]?.model ?? 'CPU').replace(/\s+/g, ' ').trim(), arch: arch(), threads: c.length, flags: fromLlama ?? list, load: cpuLoad() },
    ram: { total: totalmem(), free: freemem() },
    gpus,
    nodes: linkedNodes().map((l) => ({ id: l.id, name: l.rec.name, online: l.online, hardware: l.hw })),
    engine: enginePid ? { pid: enginePid, memory } : undefined,
    at: Date.now()
  }
}
