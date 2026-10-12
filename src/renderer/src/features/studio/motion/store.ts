// The Effects tab's session: the timeline's EffectCraft motion project (main's `services/craft/effect.ts`), the active
// composition, selected layers, the twirled-open property trees, the tool, and its own clock (After Effects' current
// time indicator — a composition's time, not the sequence's). Every edit is an engine command or MCP tool
// (`motion:run`); undo / redo are the engine's own.
import { create } from 'zustand'
import type { ID } from '@shared/types'
import type { FilmStep, MotionDoc, MotionLayerTree, MotionProp } from '@shared/craft'
import { errorText, invoke, on } from '@/lib/api'
import { toast } from '@/stores/toast'
import { Clock } from '../clock'

/** After Effects' tools. */
export type MotionTool = 'select' | 'hand' | 'zoom' | 'rotate' | 'panBehind' | 'rect' | 'ellipse' | 'star' | 'pen' | 'type'

export type LeftTab = 'project' | 'effectControls'
export type RightTab = 'effects' | 'character' | 'align' | 'info'

/** The Effects tab's current time (its compositions'). */
export const motionClock = new Clock()

interface MotionState {
  timelineId: ID | null
  doc: MotionDoc | null
  status: 'idle' | 'opening' | 'ready' | 'error'
  error?: string
  selection: number[]
  /** Layers twirled open in the Timeline, and which of their groups. */
  open: Record<number, string[]>
  /** Property trees of the open / selected layers (read at the current time). */
  trees: Record<number, MotionLayerTree>
  tool: MotionTool
  left: LeftTab
  right: RightTab
  /** px per second in the Timeline. */
  zoom: number
  transparent: boolean
  resolution: 1 | 0.5 | 0.25
  busy: number
}

export const useMotion = create<MotionState>(() => ({
  timelineId: null,
  doc: null,
  status: 'idle',
  selection: [],
  open: {},
  trees: {},
  tool: 'select',
  left: 'project',
  right: 'effects',
  zoom: 120,
  transparent: false,
  resolution: 0.5,
  busy: 0
}))

let off: (() => void) | null = null
let gen = 0

function take(doc: MotionDoc): void {
  const cur = useMotion.getState().doc
  if (cur && cur.timelineId === doc.timelineId && doc.rev < cur.rev) return
  const ids = new Set(doc.comp?.layers.map((l) => l.id) ?? [])
  useMotion.setState((s) => ({ doc, status: 'ready', error: undefined, selection: s.selection.filter((id) => ids.has(id)) }))
  if (doc.comp) {
    motionClock.duration = doc.comp.duration
    motionClock.fps = doc.comp.fps
    if (motionClock.time > doc.comp.duration) motionClock.seek(doc.comp.duration)
  }
  void motion.loadTrees()
}

export const motion = {
  async open(timelineId: ID): Promise<void> {
    const g = ++gen
    if (useMotion.getState().timelineId !== timelineId) useMotion.setState({ timelineId, doc: null, status: 'opening', selection: [], open: {}, trees: {} })
    off?.()
    off = on('motion:changed', (e) => {
      if (e.timelineId !== useMotion.getState().timelineId) return
      const cur = useMotion.getState().doc
      if (!e.closed && e.rev !== undefined && cur && e.rev <= cur.rev) return
      void motion.reload()
    })
    try {
      const doc = await invoke('motion:open', timelineId)
      if (g === gen) take(doc)
    } catch (err) {
      if (g === gen) useMotion.setState({ status: 'error', error: errorText(err) })
    }
  },

  async reload(): Promise<void> {
    const id = useMotion.getState().timelineId
    if (!id) return
    try {
      take(await invoke('motion:doc', id))
    } catch (err) {
      useMotion.setState({ status: 'error', error: errorText(err) })
    }
  },

  close(): void {
    gen++
    off?.()
    off = null
    motionClock.pause()
    useMotion.setState({ timelineId: null, doc: null, status: 'idle', selection: [], open: {}, trees: {} })
  },

  async run(steps: FilmStep[], opts: { quiet?: boolean } = {}): Promise<{ results: unknown[]; errors: { id: string; error: string }[] } | undefined> {
    const id = useMotion.getState().timelineId
    if (!id || !steps.length) return undefined
    useMotion.setState((s) => ({ busy: s.busy + 1 }))
    try {
      const r = await invoke('motion:run', id, steps)
      if (useMotion.getState().timelineId === id) take(r.doc)
      if (r.errors.length && !opts.quiet) toast.error(r.errors[0].error)
      return r
    } catch (err) {
      if (!opts.quiet) toast.error(errorText(err))
      return undefined
    } finally {
      useMotion.setState((s) => ({ busy: Math.max(0, s.busy - 1) }))
    }
  },

  undo(): void {
    void motion.run([{ id: 'tool:undo' }], { quiet: true })
  },
  redo(): void {
    void motion.run([{ id: 'tool:redo' }], { quiet: true })
  },

  select(ids: number[], mode: 'set' | 'toggle' = 'set'): void {
    const cur = useMotion.getState().selection
    const next = mode === 'set' ? ids : ids.reduce((acc, id) => (acc.includes(id) ? acc.filter((x) => x !== id) : [...acc, id]), cur)
    useMotion.setState({ selection: next })
    void motion.loadTrees()
  },

  toggleOpen(layer: number, group?: string): void {
    const open = { ...useMotion.getState().open }
    const cur = open[layer]
    if (!group) {
      if (cur) delete open[layer]
      else open[layer] = ['transform']
    } else open[layer] = cur?.includes(group) ? cur.filter((g) => g !== group) : [...(cur ?? []), group]
    useMotion.setState({ open })
    void motion.loadTrees()
  },

  /** Reveal one Transform property on the selected layers (After Effects' P, S, R, T, A). */
  reveal(group: string): void {
    const { selection, open } = useMotion.getState()
    const next = { ...open }
    for (const id of selection) next[id] = [...new Set([...(next[id] ?? []), group])]
    useMotion.setState({ open: next })
    void motion.loadTrees()
  },

  /** Property trees of the open and selected layers, at the current time. */
  async loadTrees(): Promise<void> {
    const { timelineId, open, selection, doc } = useMotion.getState()
    if (!timelineId || !doc?.comp) return
    const want = [...new Set([...Object.keys(open).map(Number), ...selection])].filter((id) => doc.comp!.layers.some((l) => l.id === id))
    const t = motionClock.time
    const out: Record<number, MotionLayerTree> = {}
    await Promise.all(
      want.map(async (id) => {
        try {
          out[id] = await invoke('motion:layer', timelineId, id, { time: t })
        } catch {
          // gone meanwhile
        }
      })
    )
    if (useMotion.getState().timelineId === timelineId) useMotion.setState({ trees: out })
  },

  set(patch: Partial<Pick<MotionState, 'tool' | 'left' | 'right' | 'zoom' | 'transparent' | 'resolution'>>): void {
    useMotion.setState(patch)
  }
}

/** Find a property by path in a tree. */
export function propAt(tree: MotionProp | undefined, path: string): MotionProp | undefined {
  if (!tree) return undefined
  if (tree.path === path) return tree
  for (const c of tree.children ?? []) {
    const hit = propAt(c, path)
    if (hit) return hit
  }
  return undefined
}

// The trees follow the current time while paused (values of animated properties change with it).
let treeTimer: ReturnType<typeof setTimeout> | null = null
motionClock.onTime(() => {
  if (motionClock.playing) return
  if (treeTimer) clearTimeout(treeTimer)
  treeTimer = setTimeout(() => void motion.loadTrees(), 120)
})

if (import.meta.env.DEV || import.meta.env.MODE === 'development') (window as unknown as Record<string, unknown>).__motion = { motion, useMotion, motionClock }
