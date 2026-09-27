// Pictures and sounds made on the phone that haven't reached the PC yet. Each is an ordinary Asset with an id
// `local-…` and the phone file as its path, so stories render it offline through the usual `fileUrl`. On
// reconnect it uploads (`assets:saveBytes`), the PC id is remembered (a restart mid-way never uploads twice)
// and every reference in synced documents is remapped to it.
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import type { Asset, AssetKind } from '@shared/types'
import { link } from '@mobile/bridge/connection'
import { emitLocal } from '@mobile/bridge/router'
import { StitchDevice } from '@mobile/device/plugin'
import { useDevice } from '@mobile/device/store'
import { deleteByPath, preloadWeb, readBytes, readJson, writeBytes, writeJson } from './fsio'

export const LOCAL = 'local-'
export const isLocalId = (id: string): boolean => id.startsWith(LOCAL)

export interface LocalAsset {
  asset: Asset
  ext: string
  /** The PC's id once uploaded. */
  pcId?: string
  /** The file lives in the offline folder (ours to delete), rather than the engine's output folder. */
  owned?: boolean
}

const FILE = 'offline/local-assets.json'

export const useLocalAssets = create<{ items: Record<string, LocalAsset> }>(() => ({ items: {} }))

let loaded: Promise<void> | null = null

export function loadLocalAssets(): Promise<void> {
  loaded ??= readJson<Record<string, LocalAsset>>(FILE).then(async (items) => {
    if (items) useLocalAssets.setState({ items: { ...items, ...useLocalAssets.getState().items } })
    await preloadWeb(Object.values(useLocalAssets.getState().items).map((x) => x.asset.path))
  })
  return loaded
}

let saving: Promise<void> = Promise.resolve()
function save(): Promise<void> {
  const snapshot = useLocalAssets.getState().items
  saving = saving.then(() => writeJson(FILE, snapshot)).catch((err) => console.warn('[offline] local assets not saved', err))
  return saving
}

export function localAsset(id: string): Asset | undefined {
  return useLocalAssets.getState().items[id]?.asset
}

export function localAssets(): Asset[] {
  return Object.values(useLocalAssets.getState().items).map((x) => x.asset)
}

/**
 * The engines write their results into the app's cache folder, which Android may clear under storage pressure —
 * a picture waiting for the next sync moves into the data folder (ours from then on).
 */
async function secure(path: string, id: string, ext: string): Promise<{ path: string; owned: boolean } | null> {
  if (!useDevice.getState().native || !/\/cache\//.test(path)) return null
  try {
    const moved = await writeBytes(`offline/files/${id}.${ext}`, await readBytes(path))
    void StitchDevice.deleteFile({ path }).catch(() => {})
    return { path: moved, owned: true }
  } catch (err) {
    console.warn('[offline] could not move', path, err)
    return null
  }
}

/** Keep a file made on the phone as a local asset (it goes to the PC library on the next sync). */
export async function keepLocal(path: string, kind: AssetKind, ext: string, meta: Partial<Asset>, owned = false): Promise<Asset> {
  const id = `${LOCAL}${nanoid(12)}`
  const safe = owned ? null : await secure(path, id, ext.replace(/^\./, '') || 'bin')
  if (safe) {
    path = safe.path
    owned = true
  }
  const asset: Asset = {
    name: 'Made on this phone',
    source: 'generated',
    ...meta,
    id,
    kind,
    path,
    createdAt: Date.now()
  }
  useLocalAssets.setState((s) => ({ items: { ...s.items, [asset.id]: { asset, ext, owned } } }))
  await save()
  emitLocal('db:changed', { collection: 'assets', id: asset.id, op: 'put', doc: asset })
  return asset
}

/** Save bytes as a local asset (sounds joined on the phone, `assets:saveBytes` while offline). */
export async function saveLocalBytes(bytes: Uint8Array, kind: AssetKind, ext: string, meta: Partial<Asset> = {}): Promise<Asset> {
  const e = ext.replace(/^\./, '') || 'bin'
  const path = await writeBytes(`offline/files/${nanoid(12)}.${e}`, bytes)
  return keepLocal(path, kind, e, meta, true)
}

export async function patchLocal(id: string, patch: Partial<Asset>): Promise<Asset | undefined> {
  const cur = useLocalAssets.getState().items[id]
  if (!cur) return undefined
  const asset = { ...cur.asset, ...patch, id, path: cur.asset.path }
  useLocalAssets.setState((s) => ({ items: { ...s.items, [id]: { ...cur, asset } } }))
  await save()
  emitLocal('db:changed', { collection: 'assets', id, op: 'put', doc: asset })
  return asset
}

async function dropFile(x: LocalAsset): Promise<void> {
  if (x.owned || !useDevice.getState().native || !/^\/?(data|storage|sdcard)\//.test(x.asset.path)) await deleteByPath(x.asset.path)
  else await StitchDevice.deleteFile({ path: x.asset.path }).catch(() => deleteByPath(x.asset.path))
}

export async function deleteLocal(id: string): Promise<void> {
  const cur = useLocalAssets.getState().items[id]
  if (!cur) return
  useLocalAssets.setState((s) => {
    const { [id]: _, ...rest } = s.items
    return { items: rest }
  })
  await save()
  await dropFile(cur)
  emitLocal('db:changed', { collection: 'assets', id, op: 'delete' })
}

const inflight = new Map<string, Promise<string>>()

/** Upload a local asset to the PC library once; returns its PC id. */
export function uploadLocal(id: string): Promise<string> {
  const cur = useLocalAssets.getState().items[id]
  if (!cur) return Promise.reject(new Error('That picture is no longer on this phone'))
  if (cur.pcId) return Promise.resolve(cur.pcId)
  const running = inflight.get(id)
  if (running) return running
  const job = (async () => {
    const bytes = await readBytes(cur.asset.path)
    const { id: _id, path: _path, createdAt: _c, ...meta } = cur.asset
    const pc = (await link.call('assets:saveBytes', [bytes, cur.asset.kind, cur.ext, meta])) as Asset
    const now = useLocalAssets.getState().items[id]
    if (now) {
      useLocalAssets.setState((s) => ({ items: { ...s.items, [id]: { ...now, pcId: pc.id } } }))
      await save()
    }
    return pc.id
  })().finally(() => inflight.delete(id))
  inflight.set(id, job)
  return job
}

/** Local id → PC id for every uploaded one. */
export function uploadedMap(): Map<string, string> {
  return new Map(
    Object.entries(useLocalAssets.getState().items)
      .filter(([, x]) => !!x.pcId)
      .map(([id, x]) => [id, x.pcId!])
  )
}

/** Uploaded and no longer referenced by anything on the phone: forget it and free the file. */
export async function retireUploaded(stillUsed: Set<string>): Promise<void> {
  const items = useLocalAssets.getState().items
  const done = Object.entries(items).filter(([id, x]) => x.pcId && !stillUsed.has(id))
  if (!done.length) return
  useLocalAssets.setState((s) => ({ items: Object.fromEntries(Object.entries(s.items).filter(([id]) => !done.some(([d]) => d === id))) }))
  await save()
  for (const [, x] of done) await dropFile(x)
}
