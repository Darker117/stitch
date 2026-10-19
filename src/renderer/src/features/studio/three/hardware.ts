// Which GPUs a 3D job can land on (Settings → GPUs: the 3D row's pin, else every enabled GPU) — for the "will it fit?"
// check before a TRELLIS.2 / Pixal3D run.
import { useEffect, useMemo, useState } from 'react'
import type { MeshGpu } from '@shared/three-d'
import { invoke } from '@/lib/api'
import { useSettings } from '@/stores/settings'

type Listed = { index: number; name: string; memoryMB: number }[]

let listed: Promise<Listed> | null = null
function gpuList(): Promise<Listed> {
  listed ??= invoke('gpu:list').catch(() => {
    listed = null
    return []
  })
  return listed
}

const shortName = (n: string): string => n.replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '')

/** The GPUs 3D jobs run on here, biggest first; null while the list loads. */
export function useMeshGpus(): MeshGpu[] | null {
  const [all, setAll] = useState<Listed | null>(null)
  const gpu = useSettings((s) => s.settings?.gpu)
  useEffect(() => {
    let live = true
    void gpuList().then((l) => live && setAll(l))
    return () => {
      live = false
    }
  }, [])
  return useMemo(() => {
    if (!all) return null
    const enabled = gpu?.enabled?.length ? all.filter((g) => gpu.enabled.includes(g.index)) : all
    const pinned = gpu?.assign?.['3d']
    const pool = typeof pinned === 'number' ? enabled.filter((g) => g.index === pinned) : enabled
    return (pool.length ? pool : enabled).map((g) => ({ name: shortName(g.name), totalGb: g.memoryMB / 1024 })).sort((a, b) => b.totalGb - a.totalGb)
  }, [all, gpu])
}
