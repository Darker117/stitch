// Answers for PC channels while the phone runs from its offline copy. Documents: the mirror with the phone's
// own edits on top (journaled for the sync). Settings: the PC's last settings plus the changes made here
// (queued for the PC). Lists the PC would fill (jobs, ComfyUI, PC recipes) are empty so the phone's own
// additions (`src/device`) show. Everything else fails at once with "Needs your PC" — no 20-second waits.
import type { AppSettings, Asset, AssetKind, DbChange } from '@shared/types'
import type { DeepPartial } from '@shared/ipc'
import { NEEDS_PC } from '@/lib/offline'
import { emitLocal, PASS } from '@mobile/bridge/router'
import { journalDelete, journalPut, overlayGet, overlayList } from './journal'
import { deleteLocal, isLocalId, localAsset, localAssets, patchLocal, saveLocalBytes } from './local-assets'
import { mirror } from './mirror'
import { isDataLocal, isEngaged } from './state'
import { pendingSettings, queueSettings } from './settings-queue'
import { isMirrored, isWritable, type Doc } from './util'
import { isStandalone, standaloneSettings } from './standalone'

export class NeedsPcError extends Error {
  constructor(what?: string) {
    super(what ? `${what} needs your PC — reconnect to use it.` : NEEDS_PC)
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function mergeDeep<T>(base: T, patch: unknown): T {
  if (!isObject(base) || !isObject(patch)) return (patch === undefined ? base : patch) as T
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue
    out[k] = isObject(v) && isObject(out[k]) ? mergeDeep(out[k], v) : v
  }
  return out as T
}

/** Settings a phone can change without its PC (they apply here, and reach the PC on the next sync). */
const PHONE_SETTINGS = new Set(['theme', 'userName', 'persona', 'defaultLlm', 'defaultVoice', 'web', 'onboardingDone', 'civitai', 'stories', 'mind'])

export function offlineSettings(): AppSettings | null {
  // A phone on its own starts from its own settings (there's no PC copy to start from).
  const base = mirror.settings ?? (isStandalone() ? standaloneSettings() : null)
  if (!base) return null
  return mergeDeep(base, pendingSettings())
}

function emit(ch: DbChange): void {
  emitLocal('db:changed', ch)
}

// ─── Documents ───────────────────────────────────────────────────────────────

function listDocs(col: unknown): unknown[] {
  if (!isMirrored(col)) return []
  if (col === 'assets') return [...overlayList('assets'), ...localAssets()]
  if (col === 'connectors' || col === 'skills') return mirror.list(col)
  return overlayList(col)
}

function getDoc(col: unknown, id: string): unknown {
  if (!isMirrored(col)) return null
  if (col === 'assets') return localAsset(id) ?? overlayGet('assets', id)
  if (col === 'connectors' || col === 'skills') return mirror.get(col, id) ?? null
  return overlayGet(col, id)
}

async function putDoc(col: unknown, doc: Doc): Promise<unknown> {
  if (!doc?.id) throw new Error('A document needs an id')
  if (col === 'assets') {
    if (isLocalId(doc.id)) return patchLocal(doc.id, doc as unknown as Partial<Asset>)
    journalPut('assets', doc)
  } else if (isWritable(col)) journalPut(col, doc)
  else throw new NeedsPcError(col === 'connectors' ? 'Changing connectors' : undefined)
  emit({ collection: col, id: doc.id, op: 'put', doc })
  return doc
}

async function patchDoc(col: unknown, id: string, patch: Record<string, unknown>): Promise<unknown> {
  const cur = getDoc(col, id) as Doc | null
  if (!cur) throw new Error(`${String(col)}/${id} not found`)
  return putDoc(col, { ...cur, ...patch, id })
}

async function deleteDoc(col: unknown, id: string): Promise<void> {
  if (col === 'assets') {
    if (isLocalId(id)) return deleteLocal(id)
    return // Library clean-ups of PC files wait for the PC.
  }
  if (!isWritable(col)) throw new NeedsPcError()
  journalDelete(col, id)
  emit({ collection: col, id, op: 'delete' })
}

// ─── The transport ───────────────────────────────────────────────────────────

const EMPTY_LISTS = new Set(['gen:recipes', 'gen:jobs', 'comfy:status', 'comfy:models', 'models:local', 'voice:engines', 'civitai:downloads', 'llama:models'])
const QUIET = new Set(['gen:cancel', 'gen:clearFinished', 'models:changed', 'gpu:apply', 'remote:pairCancel', 'app:log', 'llm:countTokens', 'llm:abort'])

/**
 * Document calls. While the PC is away every mirrored collection is answered here (the rest are empty). In the
 * moment after reconnecting, before the sync sheet is settled, only the collections the phone may have
 * changed (and its own pictures) stay local; everything else already goes to the PC.
 */
function answerDb(channel: string, [a, b, c]: unknown[]): unknown {
  const engaged = isEngaged()
  const local = isWritable(a) || (a === 'assets' && (engaged || (channel === 'db:get' && isLocalId(String(b))) || (channel !== 'db:list' && isLocalId(String((b as Doc | undefined)?.id ?? b)))))
  if (!local && !(engaged && isMirrored(a))) {
    if (!engaged) return PASS
    if (channel === 'db:list') return []
    if (channel === 'db:get') return null
    throw new NeedsPcError()
  }
  switch (channel) {
    // Only whole lists here: the renderer's cache then reads it with db:list (and forgets where it stood on the PC).
    case 'db:since':
      throw new NeedsPcError()
    case 'db:list':
      return listDocs(a)
    case 'db:get':
      return getDoc(a, String(b))
    case 'db:put':
      return putDoc(a, b as Doc)
    case 'db:patch':
      return patchDoc(a, String(b), (c ?? {}) as Record<string, unknown>)
    case 'db:delete':
      return deleteDoc(a, String(b))
  }
  return PASS
}

async function answer(channel: string, args: unknown[]): Promise<unknown> {
  const [a, b, c] = args
  if (channel.startsWith('db:')) return answerDb(channel, args)
  // Past this point only while the PC is away (documents may stay local a moment longer, for the sync).
  if (!isEngaged()) return PASS
  if (EMPTY_LISTS.has(channel)) return []
  // No harness runs without the PC: every chat is on Stitch's own loop with the phone's model.
  if (channel === 'agents:status') return { harnesses: [] }
  if (QUIET.has(channel)) return undefined
  switch (channel) {
    case 'settings:get': {
      const s = offlineSettings()
      if (!s) throw new NeedsPcError()
      return s
    }
    case 'settings:update': {
      const patch = (a ?? {}) as DeepPartial<AppSettings>
      const blocked = Object.keys(patch).filter((k) => !PHONE_SETTINGS.has(k))
      if (blocked.length) throw new NeedsPcError(blocked.length === 1 ? `Changing “${blocked[0]}”` : 'Changing those settings')
      queueSettings(patch)
      const next = offlineSettings()
      if (next) emitLocal('settings:changed', next)
      return next
    }
    case 'llm:models':
      return ((mirror.get('connectors', String(a)) as { models?: unknown[] } | undefined)?.models ?? []) as unknown[]
    case 'assets:saveBytes':
      return saveLocalBytes(a as Uint8Array, b as AssetKind, String(c ?? 'bin'), (args[3] ?? {}) as Partial<Asset>)
    case 'assets:delete':
      if (isLocalId(String(a))) await deleteLocal(String(a))
      return undefined
    case 'assets:deleteMany':
      for (const id of (a as string[]) ?? []) if (isLocalId(id)) await deleteLocal(id)
      return { deleted: 0, kept: 0 }
    case 'assets:probe': {
      const local = localAssets().find((x) => x.path === a) ?? mirror.list('assets').find((x) => x.path === a)
      if (!local) throw new NeedsPcError()
      const x = local as unknown as Asset
      return { duration: x.duration, width: x.width, height: x.height, hasAudio: x.kind !== 'image', hasVideo: x.kind === 'video' }
    }
    case 'gen:submit':
      throw new Error('Video and music need your PC — reconnect to make them. Stills are made on this phone.')
    case 'gen:wait':
      throw new Error('That render is on your PC — reconnect to follow it.')
    case 'voice:speak':
    case 'voice:design':
      throw new Error('Download a phone voice in More → This phone to narrate while your PC is away.')
  }
  throw new NeedsPcError()
}

/** Answers in place of the PC when documents are local or the PC is away; PASS otherwise. */
export function offlineTransport(channel: string, args: unknown[]): unknown | typeof PASS | Promise<unknown> {
  const engaged = isEngaged()
  if (!engaged && !isDataLocal()) return PASS
  if (!engaged && !channel.startsWith('db:')) return PASS
  return (async () => {
    await mirror.load()
    return answer(channel, args)
  })()
}
