// Chub state kept by main: <userData>/data/chub.json (NSFW switch, the OAuth client Stitch registered, the signed-in
// account's name / avatar / NSFW preference) plus reachability in memory. The token itself is an encrypted secret
// ('chub', settings.ts). Every change is pushed as `chub:status`.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChubStatus } from '@shared/chub'
import { emit } from '../../ipc'
import { dataDir } from '../../store'

export interface ChubState {
  /** The user's "show NSFW" switch in Stitch (default off). */
  nsfw: boolean
  /** OAuth client Stitch registered with Chub (public client, PKCE) — per redirect URI. */
  client?: { id: string; redirectUri: string; registeredAt: number; issuer: string }
  /** The signed-in account (cached; refreshed on status checks). */
  user?: { name: string; avatarUrl?: string; id?: string }
  /** The account's own NSFW preference, when Chub says (undefined = unknown → Stitch's switch decides). */
  accountNsfw?: boolean
}

let state: ChubState | null = null
const file = (): string => join(dataDir(), 'chub.json')

export function chubState(): ChubState {
  if (state) return state
  state = { nsfw: false }
  if (existsSync(file())) {
    try {
      const raw = JSON.parse(readFileSync(file(), 'utf8')) as Partial<ChubState>
      state = { ...state, ...raw, nsfw: raw.nsfw === true }
    } catch {
      /* start fresh */
    }
  }
  return state
}

export function saveChubState(patch: Partial<ChubState>): ChubState {
  state = { ...chubState(), ...patch }
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete (state as unknown as Record<string, unknown>)[k]
  const tmp = `${file()}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  renameSync(tmp, file())
  return state
}

// ─── Reachability ────────────────────────────────────────────────────────────

export const BLOCKED_MESSAGE =
  'Chub isn’t available from your region right now (it answered “This service is not available in your country.”). Card files still work: import PNG, JSON or CharX cards you have.'
export const OFFLINE_MESSAGE = 'Stitch can’t reach Chub right now (no answer). Card files still work.'

let reach: { reachable: ChubStatus['reachable']; message?: string; at: number } = { reachable: 'unknown', at: 0 }

export function reachability(): typeof reach {
  return reach
}

/** Record what the last request found (a status event goes out when it changes). */
export function noteReachable(reachable: ChubStatus['reachable'], message?: string): void {
  const changed = reach.reachable !== reachable
  reach = { reachable, message, at: Date.now() }
  if (changed) statusChanged()
}

type StatusFn = () => ChubStatus
let current: StatusFn | null = null

/** index.ts gives the function that builds the full status. */
export function setStatusSource(fn: StatusFn): void {
  current = fn
}

export function statusChanged(): void {
  if (!current) return
  try {
    emit('chub:status', current())
  } catch {
    /* no window yet */
  }
}
