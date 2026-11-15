// A node pack's other copies: the one being unpacked during an update and the one it replaced (kept to roll back).
// Both live OUTSIDE nodes/ — ComfyUI loads every folder in a custom_nodes folder, so a copy kept beside the pack
// (`ComfyUI-Impact-Pack.prev`, before 0.55.0) loaded as a second copy of it: its web routes were registered twice and
// every Stitch-run ComfyUI died at start ("Added route will never be executed, method HEAD is already registered").
// No Electron here: `node scripts/test-studio-apps.mjs` runs it on a scratch folder.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export interface PackRecord {
  commit: string
  at: number
  /** Its Python packages are in ComfyUI's environment. */
  reqs: boolean
  /** The commit before the last update — its copy waits in nodes-prev/<folder>. */
  prev?: string
  /** This commit has loaded in a ComfyUI that started fine: nothing to roll back any more. */
  ok?: boolean
  error?: string
}

const rm = (d: string): void => rmSync(d, { recursive: true, force: true, maxRetries: 3 })

/** Folders an older Stitch left in nodes/ that aren't packs: `<pack>.prev` (moved to prevRoot) and `<pack>.new` (a half-unpacked update, deleted). */
export function tidyNodes(nodes: string, prevRoot: string): string[] {
  let names: string[]
  try {
    names = readdirSync(nodes)
  } catch {
    return []
  }
  const moved: string[] = []
  for (const name of names) {
    const m = /^(.+)\.(prev|new)$/.exec(name)
    if (!m) continue
    const from = join(nodes, name)
    try {
      if (m[2] === 'new') rm(from)
      else {
        const to = join(prevRoot, m[1])
        rm(to)
        mkdirSync(prevRoot, { recursive: true })
        renameSync(from, to)
      }
      moved.push(name)
    } catch (err) {
      console.warn(`[studio-apps] couldn’t move ${from} out of ComfyUI's node folder:`, err instanceof Error ? err.message : err)
    }
  }
  return moved
}

/**
 * Put a pack's new copy in place: `staged` (unpacked outside nodes/) becomes nodes/<folder>, and the copy it replaces
 * goes to prevRoot/<folder>. True when there was a copy before.
 */
export function swapIn(nodes: string, prevRoot: string, folder: string, staged: string): boolean {
  const dir = join(nodes, folder)
  const prev = join(prevRoot, folder)
  rm(prev)
  const had = existsSync(dir)
  if (had) {
    mkdirSync(prevRoot, { recursive: true })
    renameSync(dir, prev)
  }
  renameSync(staged, dir)
  return had
}

/** The copy before the update back in nodes/<folder>; false when there's none to go back to. */
export function swapBack(nodes: string, prevRoot: string, folder: string): boolean {
  const prev = join(prevRoot, folder)
  if (!existsSync(prev)) return false
  const dir = join(nodes, folder)
  rm(dir)
  renameSync(prev, dir)
  return true
}

/** Packs updated since a ComfyUI last started fine, whose copy before is still here. */
export function unproven(rec: Record<string, PackRecord>, prevRoot: string): string[] {
  return Object.entries(rec)
    .filter(([folder, r]) => r.prev && !r.ok && existsSync(join(prevRoot, folder)))
    .map(([folder]) => folder)
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Which updated packs to roll back after a ComfyUI died while it started: the ones its last traceback runs through
 * (a file inside the pack), else — when it died after loading the packs, and not over its port or the GPU — every
 * pack updated since one last started fine: a clash between packs (two registering the same route) dies in
 * ComfyUI's own code. None when the packs can't be what stopped it.
 */
export function startCrashTargets(candidates: string[], logs: string[]): string[] {
  const start = logs.map((l) => /Traceback \(most recent call last\)/.test(l)).lastIndexOf(true)
  const trace = start < 0 ? [] : logs.slice(start)
  const named = candidates.filter((f) => trace.some((l) => new RegExp(`[\\\\/]${escape(f)}[\\\\/]`, 'i').test(l)))
  if (named.length) return named
  const loaded = logs.some((l) => /Import times for custom nodes/i.test(l))
  const elsewhere = trace.some((l) => /address already in use|Errno 10048|error while attempting to bind|out of memory|CUDA error|no CUDA GPUs/i.test(l))
  return loaded && trace.length && !elsewhere ? candidates : []
}

/** Packs whose import failed in a ComfyUI's log ("0.1 seconds (IMPORT FAILED): <custom_nodes>\<folder>"). */
export function importFailed(candidates: string[], logs: string[]): string[] {
  const bad = logs.filter((l) => /IMPORT FAILED/i.test(l))
  return candidates.filter((f) => bad.some((l) => new RegExp(`[\\\\/]${escape(f)}\\s*$`, 'i').test(l)))
}
