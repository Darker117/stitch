// A library item in words for text models (`@shared/asset-describe`): the description its render saved, else one made
// now from what's known (older renders), else its name for files the user brought in.
import type { Asset } from '@shared/types'
import { describeAsset, type DescribeLookups } from '@shared/asset-describe'
import { db } from '@/stores/db'

const lookups: DescribeLookups = {
  character: (id) => db.get('characters', id)?.name,
  story: (id) => db.get('adventures', id)?.title ?? db.get('scenarios', id)?.title,
  production: (id) => {
    const p = db.get('productions', id)
    if (!p) return undefined
    return {
      title: p.title,
      ref: (refId) => p.refs.find((r) => r.id === refId)?.name,
      shot: (shotId) => {
        const i = p.shots.findIndex((s) => s.id === shotId)
        return i < 0 ? undefined : { n: i + 1, action: p.shots[i].action }
      }
    }
  },
  timeline: (id) => db.get('timelines', id)?.name,
  song: (id) => db.get('songs', id)?.title
}

const KIND: Record<string, string> = { image: 'Picture', video: 'Video clip', audio: 'Sound', '3d': '3D model' }

export function assetDescription(a: Asset | undefined): string | undefined {
  if (!a) return undefined
  if (a.description) return a.description
  if (a.source === 'generated' || a.source === 'edited') {
    try {
      return describeAsset(a, lookups)
    } catch {
      return undefined
    }
  }
  const size = a.width && a.height ? ` (${a.width}×${a.height})` : a.duration ? ` (${Math.round(a.duration)} s)` : ''
  return `${KIND[a.kind] ?? 'File'} the user brought in: “${a.name}”${size}.`
}

/** `assetNote` with a description made when the asset has none. */
export function describedNote(a: Asset, label = 'Attached'): string {
  const d = assetDescription(a)
  return `[${label} ${a.kind} asset id: ${a.id}${d ? ` — ${d}` : ''}]`
}
