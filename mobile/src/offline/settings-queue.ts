// Settings changed on the phone while its PC was away (appearance, profile, default model, web search):
// they apply here at once and are sent to the PC as one patch on reconnect (the phone's change wins, like
// any settings change made from the phone while connected).
import type { AppSettings } from '@shared/types'
import type { DeepPartial } from '@shared/ipc'
import { readJson, writeJson } from './fsio'

const FILE = 'offline/settings-pending.json'
let pending: DeepPartial<AppSettings> = {}
let loaded: Promise<void> | null = null

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function merge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    out[k] = isObject(v) && isObject(out[k]) ? merge(out[k] as Record<string, unknown>, v) : v
  }
  return out
}

export function loadSettingsQueue(): Promise<void> {
  loaded ??= readJson<DeepPartial<AppSettings>>(FILE).then((p) => {
    if (p) pending = merge(p as Record<string, unknown>, pending as Record<string, unknown>) as DeepPartial<AppSettings>
  })
  return loaded
}

export function pendingSettings(): DeepPartial<AppSettings> {
  return pending
}

export function hasPendingSettings(): boolean {
  return Object.keys(pending).length > 0
}

export function queueSettings(patch: DeepPartial<AppSettings>): void {
  pending = merge(pending as Record<string, unknown>, patch as Record<string, unknown>) as DeepPartial<AppSettings>
  void writeJson(FILE, pending).catch(() => undefined)
}

export async function clearSettingsQueue(): Promise<void> {
  pending = {}
  await writeJson(FILE, {}).catch(() => undefined)
}
