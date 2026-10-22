// `@shared/asset-describe` with main's store as the lookups: a render's description when it's saved.
import { describeAsset, type DescribeInput, type DescribeLookups } from '@shared/asset-describe'
import { db } from '../store'

export const mainLookups: DescribeLookups = {
  character: (id) => db('characters').get(id)?.name,
  story: (id) => db('adventures').get(id)?.title ?? db('scenarios').get(id)?.title,
  production: (id) => {
    const p = db('productions').get(id)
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
  timeline: (id) => db('timelines').get(id)?.name,
  song: (id) => db('songs').get(id)?.title
}

export function describeRender(a: DescribeInput): string | undefined {
  try {
    return describeAsset(a, mainLookups)
  } catch {
    return undefined
  }
}
