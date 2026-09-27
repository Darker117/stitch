// Free GPU memory from anywhere (command palette, Text engine page, GPUs page).
import type { GpuFreeResult } from '@shared/ipc'
import { errorText, invoke } from '@/lib/api'
import { formatBytes } from '@/lib/utils'
import { toast } from '@/stores/toast'

/** One line for a toast: "Freed 14.2 GB" or what went wrong. */
export function freeSummary(r: GpuFreeResult): { ok: boolean; title: string; detail?: string } {
  const freed = Math.max(0, r.before - r.after)
  const failed = r.results.filter((x) => !x.ok)
  if (!r.results.length) return { ok: true, title: 'Nothing was holding GPU memory', detail: 'No models are loaded in Stitch, ComfyUI, LM Studio or Ollama.' }
  const title = freed > 128 * 2 ** 20 ? `Freed ${formatBytes(freed)} of GPU memory` : 'Asked everything to unload'
  const notes = r.results.filter((x) => x.ok && x.note).map((x) => `${x.label}: ${x.note}`)
  const errors = failed.map((x) => `${x.label}: ${x.error}`)
  return { ok: !failed.length, title, detail: [...errors, ...notes].join(' · ') || undefined }
}

/** Unload everything that holds GPU memory, with a toast. */
export async function freeAllGpuMemory(): Promise<GpuFreeResult | undefined> {
  try {
    const r = await invoke('gpu:free')
    const s = freeSummary(r)
    if (s.ok) toast.success(s.title, s.detail)
    else toast.error(s.title, s.detail)
    return r
  } catch (err) {
    toast.error('Couldn’t free GPU memory', errorText(err))
    return undefined
  }
}
