// Phone-made files queued by earlier app versions while the PC was away: uploaded on the next connection.
// (New ones become local assets in the offline copy — `src/offline/local-assets.ts` — which render offline
// and sync with every reference remapped.)
import { Preferences } from '@capacitor/preferences'
import type { Asset, AssetKind } from '@shared/types'
import { invoke } from '@/lib/api'
import { toast } from '@/stores/toast'
import { link } from '@mobile/bridge/connection'
import { readBytes } from '@mobile/offline/fsio'
import { StitchDevice } from './plugin'

interface Pending {
  path: string
  kind: AssetKind
  ext: string
  meta: Partial<Asset>
  at: number
}

const KEY = 'stitch.device.outbox'

async function load(): Promise<Pending[]> {
  try {
    const { value } = await Preferences.get({ key: KEY })
    return value ? (JSON.parse(value) as Pending[]) : []
  } catch {
    return []
  }
}

async function store(list: Pending[]): Promise<void> {
  await Preferences.set({ key: KEY, value: JSON.stringify(list) })
}

let flushing = false

export async function flushOutbox(): Promise<void> {
  if (flushing) return
  flushing = true
  try {
    const list = await load()
    if (!list.length) return
    const left: Pending[] = []
    let sent = 0
    for (const p of list) {
      let bytes: Uint8Array
      try {
        bytes = await readBytes(p.path)
      } catch {
        continue // Missing file: drop it.
      }
      try {
        await invoke('assets:saveBytes', bytes, p.kind, p.ext, p.meta)
        void StitchDevice.deleteFile({ path: p.path }).catch(() => {})
        sent++
      } catch {
        left.push(p)
      }
    }
    await store(left)
    if (sent) toast.success(`Synced ${sent} phone creation${sent === 1 ? '' : 's'} to your PC`)
  } finally {
    flushing = false
  }
}

export function installOutbox(): void {
  link.onReady(() => void flushOutbox())
}
