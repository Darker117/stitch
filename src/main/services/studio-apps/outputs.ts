// What the studio apps render lands in Stitch's library, like everything else: when Stitch's ComfyUI says its queue
// moved, its history is read for finished jobs that a studio app sent — the apps on comfy-api-proxy are told apart by
// asking each running proxy for the job (it knows its own ids; they're its jobs' ComfyUI prompt ids), the apps that talk
// to ComfyUI directly by being the only one of them running. Their pictures, clips and sounds become library items
// (origin `studioapp`, one stack per app run). ComfyUI's copies stay where they are — Stitch's own output folder for its
// ComfyUI — because the apps show and resume from them.
import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { Asset } from '@shared/types'
import { studioApp, type StudioAppId } from '@shared/studio-apps'
import { emit } from '../../ipc'
import { db } from '../../store'
import { kindForPath, saveBytes } from '../assets'
import { describeRender } from '../describe'
import { allInstances } from '../comfy'
import { runningDirect, runningProxies } from './index'

import type { Instance } from '../comfy/jobs'
type HistoryEntry = { prompt?: unknown[]; outputs?: Record<string, Record<string, unknown>>; status?: { completed?: boolean; status_str?: string } }

const stateFile = (): string => join(app.getPath('userData'), 'data', 'studio-apps-adopted.json')
let seen: string[] | undefined
const loadSeen = (): string[] => {
  if (seen) return seen
  try {
    seen = existsSync(stateFile()) ? (JSON.parse(readFileSync(stateFile(), 'utf8')) as string[]) : []
  } catch {
    seen = []
  }
  return seen
}
const saveSeen = (): void => {
  seen = loadSeen().slice(-800)
  try {
    writeFileSync(stateFile(), JSON.stringify(seen))
  } catch {
    /* next time */
  }
}

/** Whose job a prompt was: the proxy that knows it, else the one direct app running on that ComfyUI. */
async function ownerOf(promptId: string, clientId: string | undefined, comfy: string): Promise<StudioAppId | undefined> {
  if (clientId === promptId) {
    for (const p of runningProxies()) {
      if (p.comfy && p.comfy !== comfy) continue
      const ok = await fetch(`${p.url}/api/v2/jobs/${encodeURIComponent(promptId)}`, { signal: AbortSignal.timeout(4000) })
        .then(async (r) => {
          await r.body?.cancel().catch(() => undefined)
          return r.ok
        })
        .catch(() => false)
      if (ok) return p.id
    }
    return undefined
  }
  // Stitch's own queue and the ComfyUI page have client ids of their own (stitch-…, the canvas's): never theirs.
  if (!clientId || clientId.startsWith('stitch')) return undefined
  const direct = runningDirect().filter((d) => d.comfy === comfy && studioApp(d.id)?.runtime !== 'comfy')
  return direct.length === 1 ? direct[0].id : undefined
}

const busy = new Set<string>()
async function adopt(inst: Instance): Promise<void> {
  if (!inst.online || busy.has(inst.connector.id)) return
  if (!runningProxies().length && !runningDirect().length) return
  busy.add(inst.connector.id)
  const comfy = inst.connector.url.replace(/\/+$/, '')
  try {
    const res = await fetch(`${comfy}/history?max_items=30`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return
    const hist = (await res.json()) as Record<string, HistoryEntry>
    const s = loadSeen()
    for (const [promptId, entry] of Object.entries(hist)) {
      if (s.includes(promptId) || !entry.status?.completed || entry.status.status_str === 'error') continue
      const extra = (entry.prompt?.[3] ?? {}) as { client_id?: unknown }
      const owner = await ownerOf(promptId, typeof extra.client_id === 'string' ? extra.client_id : undefined, comfy)
      if (!owner) continue
      s.push(promptId)
      saveSeen()
      const def = studioApp(owner)!
      const assets: Asset[] = []
      for (const out of Object.values(entry.outputs ?? {})) {
        for (const key of ['images', 'gifs', 'videos', 'video', 'audio']) {
          const arr = out?.[key]
          if (!Array.isArray(arr)) continue
          for (const f of arr as { filename?: string; subfolder?: string; type?: string }[]) {
            if (!f?.filename || f.type !== 'output') continue
            const kind = kindForPath(f.filename)
            if (!kind) continue
            try {
              const bytes = await inst.client.download({ filename: f.filename, subfolder: f.subfolder ?? '', type: 'output' })
              const saved = await saveBytes(bytes, kind, extname(f.filename), {
                name: def.name,
                source: 'generated',
                recipeId: `studioapp:${owner}`,
                params: { comfyPromptId: promptId, connectorId: inst.connector.id, studioApp: owner },
                origin: { type: 'studioapp', id: owner, sub: promptId }
              })
              const description = describeRender({ ...saved, recipeName: `${def.name} (${def.by})` })
              assets.push(db('assets').put({ ...saved, ...(description ? { description } : {}) }))
            } catch (err) {
              console.warn('[studio-apps] an output wasn’t brought in', f.filename, err)
            }
          }
        }
      }
      if (assets.length) emit('studioApps:output', { app: owner, assetIds: assets.map((a) => a.id) })
    }
  } catch (err) {
    console.warn('[studio-apps] ComfyUI history not read', err)
  } finally {
    busy.delete(inst.connector.id)
  }
}

const watched = new WeakSet<Instance>()
const timers = new Map<string, NodeJS.Timeout>()
function schedule(inst: Instance): void {
  clearTimeout(timers.get(inst.connector.id))
  timers.set(inst.connector.id, setTimeout(() => void adopt(inst), 1500))
}

/** Listen to this PC's ComfyUIs (their `status` broadcasts reach every client) for as long as Stitch runs. */
export function startOutputs(): void {
  const tick = (): void => {
    for (const inst of allInstances()) {
      if (inst.connector.node || watched.has(inst)) continue
      watched.add(inst)
      inst.client.on('message', (msg: { type?: string }) => {
        if (msg?.type === 'status') schedule(inst)
      })
    }
  }
  tick()
  setInterval(tick, 15_000).unref()
}
