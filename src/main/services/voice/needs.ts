// GPU memory the voice models need while they speak — how Settings → GPUs decides which GPUs of linked
// PCs can take the voice engine. server.py reports each model's peak (PyTorch's reserve while it spoke
// alone on the GPU); every engine that reports one — this PC's or a linked PC's — refines the estimate.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VoiceConnector } from '@shared/types'
import type { VoiceLocalEngine, VoiceNeeds, VoiceVramNeed } from '@shared/voice-node'
import { dataDir, db } from '../../store'

const GB = 1024 ** 3
const MB = 1024 ** 2
/** The server process's CUDA context and allocator slack, on top of what PyTorch reserves. */
const CONTEXT = 450 * MB

/** Peak PyTorch reserve while speaking (bf16 weights + generation), until a real run measured it. */
const ESTIMATE: Record<string, number> = {
  'base-1.7b': 4.6 * GB,
  'custom-1.7b': 4.6 * GB,
  'design-1.7b': 4.6 * GB,
  'base-0.6b': 2.2 * GB,
  'custom-0.6b': 2.2 * GB,
  'kokoro-82m': 0.5 * GB
}

/** What the GPUs page lists: one row per size class (the heaviest model of the class counts). */
const CLASSES: { label: string; engine: VoiceLocalEngine; models: string[]; cpu?: boolean }[] = [
  { label: 'Qwen3-TTS 1.7B', engine: 'qwen3', models: ['base-1.7b', 'custom-1.7b', 'design-1.7b'] },
  { label: 'Qwen3-TTS 0.6B', engine: 'qwen3', models: ['base-0.6b', 'custom-0.6b'] },
  { label: 'Kokoro', engine: 'kokoro', models: ['kokoro-82m'] },
  { label: 'Pocket TTS (CPU)', engine: 'pocket', models: ['pocket-english'], cpu: true }
]

const file = (): string => join(dataDir(), 'voice-vram.json')
let measured: Record<string, number> | null = null

function load(): Record<string, number> {
  if (measured) return measured
  try {
    measured = existsSync(file()) ? (JSON.parse(readFileSync(file(), 'utf8')) as Record<string, number>) : {}
  } catch {
    measured = {}
  }
  return measured
}

/** Peaks from a voice server's /health (`peaks`: model id → bytes). Keeps the largest seen per model. */
export function recordPeaks(peaks: Record<string, number> | undefined): void {
  if (!peaks) return
  const m = load()
  let dirty = false
  for (const [id, raw] of Object.entries(peaks)) {
    const bytes = Math.round(Number(raw))
    if (!(id in ESTIMATE) || !(bytes > 16 * MB) || bytes > 64 * GB) continue
    if (bytes > (m[id] ?? 0)) {
      m[id] = bytes
      dirty = true
    }
  }
  if (!dirty) return
  try {
    writeFileSync(file(), JSON.stringify(m, null, 2))
  } catch {
    /* read-only profile */
  }
}

const isCpu = (model: string): boolean => model.startsWith('pocket-')

/** GPU memory `model` needs (bytes; 0 = runs on the CPU). */
export function needFor(model: string | undefined): number {
  if (!model || isCpu(model)) return 0
  const m = load()
  const base = m[model] ?? ESTIMATE[model]
  return base ? Math.round(base + CONTEXT) : 0
}

export function modelNeedLabel(model: string): string {
  return CLASSES.find((c) => c.models.includes(model))?.label ?? model
}

/** Engines behind this PC's enabled local voice connectors (all three when none is set up yet). */
export function enginesInUse(): VoiceLocalEngine[] {
  const kinds: Record<string, VoiceLocalEngine> = { 'local-qwen': 'qwen3', 'local-kokoro': 'kokoro', 'local-pocket': 'pocket' }
  const used = new Set<VoiceLocalEngine>()
  for (const c of db('connectors').list()) {
    if (c.category !== 'voice' || !c.enabled) continue
    const e = kinds[(c as VoiceConnector).kind]
    if (e) used.add(e)
  }
  return used.size ? [...used] : ['qwen3', 'kokoro', 'pocket']
}

export function voiceNeeds(): VoiceNeeds {
  const m = load()
  const models: VoiceVramNeed[] = CLASSES.map((c) => {
    if (c.cpu) return { model: c.models[0], label: c.label, engine: c.engine, bytes: 0, cpu: true }
    const heaviest = [...c.models].sort((a, b) => needFor(b) - needFor(a))[0]
    return { model: heaviest, label: c.label, engine: c.engine, bytes: needFor(heaviest), measured: c.models.some((id) => id in m) || undefined }
  })
  return { models, inUse: enginesInUse() }
}
