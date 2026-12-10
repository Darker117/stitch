import { app, safeStorage } from 'electron'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DeepPartial } from '@shared/ipc'
import type { AppSettings } from '@shared/types'
import { SUNSET } from '@shared/theme'
import { emit } from './ipc'
import { dataDir, renameRetry } from './store'

function defaults(): AppSettings {
  return {
    libraryDir: join(app.getPath('documents'), 'Stitch'),
    gpu: { enabled: [], assign: { image: 'auto', video: 'auto', audio: 'auto', voice: 'auto', '3d': 'auto' }, managed: false },
    comfyAutoLaunch: false,
    theme: {
      background: { type: 'gradient', dim: 0.35, blur: 0 },
      accentMode: 'auto',
      accent: SUNSET.accent,
      accent2: SUNSET.accent2,
      tint: SUNSET.tint
    },
    userName: 'Storyteller',
    onboardingDone: false,
    civitai: { hideNsfw: true },
    updates: { autoDownload: true },
    remote: { enabled: false, port: 47847 },
    web: { enabled: true, safeSearch: 1, maxResults: 6 },
    cluster: { role: 'main' },
    // `strategy` has no default on purpose: services/llama resolves it (older settings with custom weights stay 'manual').
    llama: {
      ctx: 8192,
      devices: [],
      port: 8480,
      autoStart: false,
      gpuLayers: 'auto',
      dedicatedOnly: true,
      fitMargin: 1024,
      kvOffload: true,
      flashAttn: 'auto',
      kvType: 'f16',
      mlock: false,
      moeCpu: 0,
      guardrail: 'balanced',
      autoLoad: true,
      idleUnload: 0,
      flavor: 'auto',
      autoUpdate: false
    }
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function merge<T>(base: T, patch: unknown): T {
  if (!isObject(base) || !isObject(patch)) return (patch === undefined ? base : patch) as T
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    out[k] = isObject(v) && isObject(out[k]) ? merge(out[k], v) : v
  }
  return out as T
}

let current: AppSettings | null = null
const file = (): string => join(dataDir(), 'settings.json')
/** Unreadable files already copied aside, by their time (see keepCorrupt). */
const copiedAside = new Map<string, number>()

/**
 * A file that doesn't parse is kept as `<file>.corrupt-<time>` before anything writes over it (moved, else copied).
 * False = it couldn't be kept.
 */
function keepCorrupt(path: string, err: unknown): boolean {
  let at: number | undefined
  try {
    at = statSync(path).mtimeMs
  } catch {
    return true
  }
  // Copied already (it couldn't be moved): once is enough.
  if (copiedAside.get(path) === at) return true
  console.error(`[settings] could not read ${path}, keeping it as .corrupt`, err)
  const aside = `${path}.corrupt-${Date.now()}`
  try {
    renameSync(path, aside)
    return true
  } catch {
    try {
      copyFileSync(path, aside)
      copiedAside.set(path, at)
      return true
    } catch {
      return false
    }
  }
}

/** Write a small file whole or not at all: a tmp file renamed over it. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text)
  renameRetry(tmp, path)
}

export function getSettings(): AppSettings {
  if (current) return current
  let stored: unknown = {}
  if (existsSync(file())) {
    try {
      stored = JSON.parse(readFileSync(file(), 'utf8'))
    } catch (err) {
      // Starts on the defaults; the next change writes them, so the unreadable file is kept first.
      keepCorrupt(file(), err)
      stored = {}
    }
  }
  const base = defaults()
  // A section stored as null (an older version, a restore, a hand-edited file) is its defaults, not null: code reads
  // `settings.remote.enabled` and the like, and one null section stopped every service after it from starting.
  if (isObject(stored)) for (const [k, v] of Object.entries(base)) if (isObject(v) && stored[k] === null) delete stored[k]
  current = merge(base, stored)
  // Screenshot/test runs skip the first-run welcome unless asked for.
  if (!app.isPackaged && process.env.STITCH_CAPTURE && process.env.STITCH_ONBOARDING !== '1') current.onboardingDone = true
  mkdirSync(current.libraryDir, { recursive: true })
  return current
}

const changeListeners = new Set<(s: AppSettings) => void>()

/** Main-process code that follows the settings (e.g. the window's see-through material). */
export function onSettingsChanged(fn: (s: AppSettings) => void): () => void {
  changeListeners.add(fn)
  return () => changeListeners.delete(fn)
}

export function updateSettings(patch: DeepPartial<AppSettings>): AppSettings {
  return save(merge(getSettings(), patch))
}

/**
 * Top-level settings replaced whole (content sync from a linked PC): each key in `keys` takes its value from `values`,
 * or goes when `values` has none — a merge would keep what the other PC removed.
 */
export function replaceSettingKeys(values: Record<string, unknown>, keys: readonly string[]): AppSettings {
  const out = { ...(getSettings() as unknown as Record<string, unknown>) }
  for (const k of keys) {
    if (values[k] === undefined) delete out[k]
    else out[k] = values[k]
  }
  return save(merge(defaults(), out) as AppSettings)
}

/**
 * The settings put back to an earlier state (a restore point): the defaults under it — so settings that are newer than
 * it get their defaults — with `keep` (dotted paths: folders, network access, linked PCs) as they are now.
 */
export function replaceSettings(next: unknown, keep: readonly string[]): AppSettings {
  const now = getSettings() as unknown as Record<string, unknown>
  const out = merge(defaults(), next) as unknown as Record<string, unknown>
  for (const path of keep) {
    const parts = path.split('.')
    let src: unknown = now
    for (const p of parts) src = src && typeof src === 'object' ? (src as Record<string, unknown>)[p] : undefined
    let dst = out
    for (const p of parts.slice(0, -1)) {
      if (!dst[p] || typeof dst[p] !== 'object') dst[p] = {}
      dst = dst[p] as Record<string, unknown>
    }
    const last = parts[parts.length - 1]
    if (src === undefined) delete dst[last]
    else dst[last] = src
  }
  return save(out as unknown as AppSettings)
}

function save(next: AppSettings): AppSettings {
  current = next
  mkdirSync(current.libraryDir, { recursive: true })
  writeAtomic(file(), JSON.stringify(current, null, 2))
  emit('settings:changed', current)
  for (const fn of changeListeners) {
    try {
      fn(current)
    } catch (err) {
      console.error('[settings] listener failed', err)
    }
  }
  return current
}

// ─── Secrets (API keys) — encrypted with the OS keychain via safeStorage ────

type SecretFile = Record<string, string>
const secretsFile = (): string => join(dataDir(), 'secrets.json')

/** The stored secrets; `kept` false = the file doesn't parse and couldn't be kept aside, so nothing may write it. */
function readSecrets(): { all: SecretFile; kept: boolean } {
  if (!existsSync(secretsFile())) return { all: {}, kept: true }
  try {
    const all = JSON.parse(readFileSync(secretsFile(), 'utf8')) as unknown
    if (all && typeof all === 'object' && !Array.isArray(all)) return { all: all as SecretFile, kept: true }
    throw new Error('not a JSON object')
  } catch (err) {
    return { all: {}, kept: keepCorrupt(secretsFile(), err) }
  }
}

/** Listeners for a key being saved or removed (VoiceStudio takes Stitch's keys, so it restarts for new ones). */
const secretHooks: ((id: string) => void)[] = []
export function onSecretChanged(fn: (id: string) => void): void {
  secretHooks.push(fn)
}

export function setSecret(id: string, value: string | null): void {
  const { all, kept } = readSecrets()
  // Writing now would replace every other key with nothing.
  if (!kept) throw new Error('Stitch can’t read its saved keys (secrets.json) and couldn’t set the file aside, so it won’t overwrite it.')
  if (value === null || value === '') delete all[id]
  else {
    all[id] = safeStorage.isEncryptionAvailable()
      ? 'enc:' + safeStorage.encryptString(value).toString('base64')
      : 'raw:' + Buffer.from(value, 'utf8').toString('base64')
  }
  writeAtomic(secretsFile(), JSON.stringify(all))
  for (const fn of secretHooks) {
    try {
      fn(id)
    } catch (err) {
      console.warn('[secrets] listener failed', err)
    }
  }
}

export function getSecret(id: string): string | undefined {
  const v = readSecrets().all[id]
  if (!v) return undefined
  const data = Buffer.from(v.slice(4), 'base64')
  try {
    return v.startsWith('enc:') ? safeStorage.decryptString(data) : data.toString('utf8')
  } catch {
    return undefined
  }
}
