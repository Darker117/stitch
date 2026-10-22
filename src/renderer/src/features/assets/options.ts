// The names stacks show: story titles and covers, timeline / chat / DAW project names.
import { useMemo } from 'react'
import type { ID } from '@shared/types'
import { useCollection } from '@/stores/db'
import type { StackOptions } from './stacks'

export function useStackOptions(extended = false): StackOptions {
  const adventures = useCollection('adventures')
  const scenarios = useCollection('scenarios')
  const timelines = useCollection('timelines')
  const chats = useCollection('chats')
  const projects = useCollection('dawProjects')
  const productions = useCollection('productions')
  const scenes = useCollection('longScenes')
  return useMemo(() => {
    const stories = new Map<string, { title: string; coverAssetId?: ID }>()
    for (const a of adventures) stories.set(`adventure:${a.id}`, { title: a.title, coverAssetId: a.coverAssetId })
    for (const s of scenarios) stories.set(`scenario:${s.id}`, { title: s.title, coverAssetId: s.coverAssetId })
    return {
      extended,
      stories,
      timelines: new Map(timelines.map((t) => [t.id, t.name])),
      chats: new Map(chats.map((c) => [c.id, c.title])),
      daw: new Map(projects.map((p) => [p.id, p.name])),
      productions: new Map(productions.map((p) => [p.id, { title: p.title, timelineId: p.timelineId, refs: new Map(p.refs.map((r) => [r.id, { name: r.name, kind: r.kind }])) }])),
      scenes: new Map(scenes.map((s) => [s.id, s.title]))
    }
  }, [extended, adventures, scenarios, timelines, chats, projects, productions, scenes])
}
