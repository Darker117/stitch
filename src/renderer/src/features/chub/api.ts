// Chub.ai in the renderer: typed calls to the `chub:*` channels (services/chub in main), the account /
// reachability / NSFW status every Chub surface shares, and small helpers (labels, links, numbers).
import { create } from 'zustand'
import type { InvokeArgs, InvokeChannel, InvokeResult } from '@shared/ipc'
import type { ChubCredentials, ChubItem, ChubKind, ChubStatus } from '@shared/chub'
import { errorText, invoke, on } from '@/lib/api'
import { isOffline } from '@/lib/offline'
import { toast } from '@/stores/toast'

type ChubChannel = Extract<InvokeChannel, `chub:${string}`>

/**
 * Call a `chub:*` channel. Dev builds can answer them from fixtures (`window.__chubMock[channel]`) so the UI can
 * be exercised without the network; production builds drop that branch.
 */
export function chubCall<C extends ChubChannel>(channel: C, ...args: InvokeArgs<C>): Promise<InvokeResult<C>> {
  if (import.meta.env.DEV) {
    const mock = (window as unknown as { __chubMock?: Record<string, (...a: unknown[]) => unknown> }).__chubMock?.[channel]
    if (mock) return Promise.resolve().then(() => mock(...args)) as Promise<InvokeResult<C>>
  }
  return invoke(channel, ...args)
}

// ─── Status (account, reachability, NSFW) ────────────────────────────────────

interface ChubState {
  status: ChubStatus | null
  /** A status request is in flight. */
  checking: boolean
  /** When the last status arrived (ms). */
  at: number
  load: (refresh?: boolean) => Promise<ChubStatus | null>
  signIn: (cred: ChubCredentials) => Promise<ChubStatus>
  signOut: () => Promise<void>
  setNsfw: (on: boolean) => Promise<void>
}

let inflight: Promise<ChubStatus | null> | null = null
let listening = false

export const useChub = create<ChubState>((set, get) => ({
  status: null,
  checking: false,
  at: 0,
  load: (refresh = false) => {
    // Main tells us when the account / reachability / NSFW changes (sign-in finished in the browser, token expired…).
    if (!listening) {
      listening = true
      on('chub:status', (status) => set({ status, at: Date.now() }))
    }
    // The phone without its PC can't reach Chub (it goes through the PC).
    if (isOffline()) return Promise.resolve(get().status)
    if (inflight) return inflight
    if (!refresh && get().status && Date.now() - get().at < 5 * 60_000) return Promise.resolve(get().status)
    set({ checking: true })
    inflight = chubCall('chub:status', refresh)
      .then((status) => {
        set({ status, at: Date.now() })
        return status
      })
      .catch(() => {
        const status: ChubStatus = { reachable: 'offline', signedIn: false, nsfw: false, message: 'Stitch could not ask Chub right now.' }
        set({ status, at: Date.now() })
        return status
      })
      .finally(() => {
        inflight = null
        set({ checking: false })
      })
    return inflight
  },
  signIn: async (cred) => {
    const status = await chubCall('chub:signIn', cred)
    set({ status, at: Date.now() })
    return status
  },
  signOut: async () => {
    try {
      const status = await chubCall('chub:signOut')
      set({ status, at: Date.now() })
    } catch (err) {
      toast.error('Could not sign out of Chub', errorText(err))
    }
  },
  setNsfw: async (on) => {
    const prev = get().status
    // Optimistic: the toggle moves at once; the answer says what Chub allows.
    if (prev) set({ status: { ...prev, nsfw: on } })
    try {
      const status = await chubCall('chub:setNsfw', on)
      set({ status, at: Date.now() })
      if (on && !status.nsfw) toast.info('NSFW stays hidden', status.message || 'Your Chub account doesn’t allow NSFW results.')
    } catch (err) {
      if (prev) set({ status: prev })
      toast.error('Could not change the NSFW setting', errorText(err))
    }
  }
}))

/** Chub answers (not blocked / offline). Unknown counts as reachable until a request says otherwise. */
export function isReachable(s: ChubStatus | null | undefined): boolean {
  return !s || s.reachable === 'yes' || s.reachable === 'unknown'
}

/** NSFW shown (the account allows it and the user switched it on). */
export function useNsfw(): boolean {
  return useChub((s) => !!s.status?.nsfw)
}

// ─── Per-viewer preference: blur NSFW pictures even while NSFW is shown ───────

const BLUR_KEY = 'stitch.chub.blurNsfw'

function readBlur(): boolean {
  try {
    return localStorage.getItem(BLUR_KEY) === '1'
  } catch {
    return false
  }
}

export const useChubPrefs = create<{ blurNsfw: boolean; setBlurNsfw: (v: boolean) => void }>((set) => ({
  blurNsfw: readBlur(),
  setBlurNsfw: (v) => {
    try {
      localStorage.setItem(BLUR_KEY, v ? '1' : '0')
    } catch {
      /* private mode */
    }
    set({ blurNsfw: v })
  }
}))

// ─── Labels and links ────────────────────────────────────────────────────────

export const KIND_LABEL: Record<ChubKind, { one: string; many: string }> = {
  character: { one: 'Character', many: 'Characters' },
  lorebook: { one: 'Lorebook', many: 'Lorebooks' },
  preset: { one: 'Preset', many: 'Presets' },
  stage: { one: 'Stage', many: 'Stages' },
  chat: { one: 'Chat', many: 'Chats' }
}

const KIND_PATH: Record<ChubKind, string> = { character: 'characters', lorebook: 'lorebooks', preset: 'presets', stage: 'stages', chat: 'chats' }

/** The item's page on chub.ai. */
export function chubUrl(item: Pick<ChubItem, 'kind' | 'fullPath'> & { url?: string }): string {
  if (item.url) return item.url
  return `https://chub.ai/${KIND_PATH[item.kind]}/${item.fullPath.split('/').map(encodeURIComponent).join('/')}`
}

export function openOnChub(item: Pick<ChubItem, 'kind' | 'fullPath'> & { url?: string }): void {
  void invoke('sys:openExternal', chubUrl(item)).catch((err) => toast.error('Could not open chub.ai', errorText(err)))
}

/** 1234 → 1.2k */
export function fmtCount(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '–'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** Stable key for an item. */
export function itemKey(i: Pick<ChubItem, 'kind' | 'fullPath'>): string {
  return `${i.kind}:${i.fullPath}`
}

// Dev: the status store from the console / capture scripts.
if (import.meta.env.DEV) (window as unknown as { __chub?: unknown }).__chub = { useChub, useChubPrefs }
