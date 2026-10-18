// A Strata folder on disk: is it one, which models are installed (its `strata-<tag>.json` run configs), where its
// Python is, and where Strata's own setup says other installs live. Read-only.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { strataModelTitle, STRATA_PORT, type StrataModel } from '@shared/strata'

/** A folder with Strata's code: its server and its setup. */
export function isStrataFolder(dir: string | undefined): dir is string {
  return !!dir && existsSync(join(dir, 'serve', 'server.py')) && existsSync(join(dir, 'setup.py'))
}

export const venvPython = (dir: string): string => join(dir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')

/** Stitch's own copy keeps its notes (and the Python its .venv was made from) here. */
export const stitchDir = (dir: string): string => join(dir, '.stitch')

export interface OwnCopy {
  /** The bundled Strata version it was made from. */
  version: string
  made: number
}

export function ownCopy(dir: string): OwnCopy | undefined {
  try {
    const j = JSON.parse(readFileSync(join(stitchDir(dir), 'stitch.json'), 'utf8')) as OwnCopy
    return typeof j.version === 'string' ? j : undefined
  } catch {
    return undefined
  }
}

/** The engine build in the folder (engine/BUILD.json). */
export function engineVersion(dir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(dir, 'engine', 'BUILD.json'), 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
}

/** The folder's Strata version: its git tag (a clone), else the version Stitch copied, else the engine's. */
export function folderVersion(dir: string): string | undefined {
  const own = ownCopy(dir)
  if (own) return own.version
  try {
    const head = readFileSync(join(dir, '.git', 'HEAD'), 'utf8').trim()
    const ref = /^ref: (.+)$/.exec(head)?.[1]
    const sha = ref ? readFileSync(join(dir, '.git', ref), 'utf8').trim() : head
    const packed = existsSync(join(dir, '.git', 'packed-refs')) ? readFileSync(join(dir, '.git', 'packed-refs'), 'utf8') : ''
    const tags = readdirSync(join(dir, '.git', 'refs', 'tags')).map((t) => ({ t, sha: readFileSync(join(dir, '.git', 'refs', 'tags', t), 'utf8').trim() }))
    const tag = tags.find((x) => x.sha === sha)?.t ?? new RegExp(`^${sha} refs/tags/(\\S+)$`, 'm').exec(packed)?.[1]
    if (tag) return tag.replace(/^v/, '')
  } catch {
    /* not a clone */
  }
  return engineVersion(dir)
}

export interface StrataConfig {
  path: string
  tag: string
  cfg: Record<string, unknown>
}

/** Every run config of the folder, the most recently used first (as Strata's setup starts them). */
export function configs(dir: string): StrataConfig[] {
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((n) => /^strata-.+\.json$/i.test(n) && !/\.shared-settings\.json$/i.test(n))
  } catch {
    return []
  }
  const out: (StrataConfig & { at: number })[] = []
  for (const n of names) {
    const path = join(dir, n)
    try {
      const cfg = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, '')) as Record<string, unknown>
      if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.args)) continue
      out.push({ path, tag: n.slice('strata-'.length, -'.json'.length).toLowerCase(), cfg, at: statSync(path).mtimeMs })
    } catch {
      /* unreadable: not a config */
    }
  }
  return out.sort((a, b) => b.at - a.at)
}

const argOf = (args: unknown[], k: string): string | undefined => {
  const i = args.indexOf(k)
  return i >= 0 && typeof args[i + 1] === 'string' ? (args[i + 1] as string) : undefined
}

/** What a config runs (Strata's MCP server describes them the same way). */
export function describe(c: StrataConfig): StrataModel {
  const args = c.cfg.args as unknown[]
  const files = [c.cfg.exe, ...args.filter((a) => typeof a === 'string' && /\.gguf$/i.test(a))].filter((p): p is string => typeof p === 'string')
  const missing = files.filter((p) => !existsSync(p))
  if (!c.cfg.exe) missing.unshift('the engine')
  const ctx = Number(argOf(args, '--max-context'))
  const gpu = c.cfg.gpu
  const gpus = Array.isArray(gpu) ? gpu.filter((g): g is number => typeof g === 'number') : typeof gpu === 'number' ? [gpu] : undefined
  let lastUsed: number | undefined
  try {
    lastUsed = statSync(c.path).mtimeMs
  } catch {
    /* gone */
  }
  return {
    id: c.tag,
    name: typeof c.cfg.model_name === 'string' && c.cfg.model_name ? c.cfg.model_name : c.tag,
    title: strataModelTitle(c.tag),
    ...(Number.isFinite(ctx) && ctx > 0 ? { context: ctx } : {}),
    images: !!c.cfg.vision && typeof c.cfg.vision === 'object',
    ...(gpus?.length ? { gpus } : {}),
    port: typeof c.cfg.port === 'number' ? c.cfg.port : STRATA_PORT,
    ready: !missing.length,
    ...(missing.length ? { missing: missing.slice(0, 3) } : {}),
    ...(lastUsed ? { lastUsed } : {})
  }
}

/** The API key a config set (the server then wants it): never shown, only sent. */
export function apiKeyOf(c: StrataConfig | undefined): string | undefined {
  const k = c?.cfg.api_key
  if (typeof k === 'string' && k) return k.split(',')[0].trim()
  if (Array.isArray(k) && typeof k[0] === 'string') return k[0]
  return undefined
}

/** Strata's own record of where it's installed (`%APPDATA%\Strata\settings.json`: data_dir, installs). */
export function strataRegistry(): { dataDir?: string; installs: string[] } {
  const base = process.platform === 'win32' ? join(process.env.APPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming'), 'Strata') : join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? '', '.config'), 'strata')
  try {
    const j = JSON.parse(readFileSync(join(base, 'settings.json'), 'utf8')) as { data_dir?: string; installs?: string[] }
    return { dataDir: j.data_dir, installs: Array.isArray(j.installs) ? j.installs.filter((p) => typeof p === 'string') : [] }
  } catch {
    return { installs: [] }
  }
}

/** The Strata folder an engine executable belongs to (…\Strata\engine\strata.exe → …\Strata). */
export function folderOfEngine(exe: string): string | undefined {
  const dir = dirname(dirname(exe))
  return isStrataFolder(dir) ? dir : undefined
}
