// The open Infinite Canvas (`@shared/canvas`): its nodes and connections as React Flow holds them, the editor's tools
// and panels, undo / redo (50 steps, like Loova), the clipboard, and saving — debounced into the `canvases` document.
// Renders main lands on a node while the canvas is open come in through `subscribeDoc` (result fields only, by
// `run.resultAt`), so nothing being edited here is lost.
import { applyEdgeChanges, applyNodeChanges, type Edge, type EdgeChange, type Node, type NodeChange } from '@xyflow/react'
import { nanoid } from 'nanoid'
import { create } from 'zustand'
import {
  applyOperations,
  assignOrder,
  assignRole,
  canConnect,
  connectionFor,
  defaultData,
  groupNodes,
  newCanvas,
  nodeSize,
  ungroup,
  type CanvasBackground,
  type CanvasDoc,
  type CanvasEdge,
  type CanvasGen,
  type CanvasNode,
  type CanvasNodeData,
  type CanvasNodeType,
  type CanvasOperation,
  type FrameRole
} from '@shared/canvas'
import type { ID } from '@shared/types'
import { db, loadCollection, subscribeDoc } from '@/stores/db'

export type FlowNode = Node<CanvasNodeData & Record<string, unknown>, CanvasNodeType>
export type FlowEdge = Edge<{ role?: FrameRole; order?: number }>

interface Snapshot {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

export interface CanvasPanels {
  agent: boolean
  assets: boolean
  minimap: boolean
  history: boolean
  shortcuts: boolean
}

interface CanvasState {
  id: ID | null
  title: string
  nodes: FlowNode[]
  edges: FlowEdge[]
  viewport: CanvasDoc['viewport']
  background: CanvasBackground
  hideConnections: boolean
  snapToGrid: boolean
  agentChats: ID[]
  agentChat?: ID
  opKeys: string[]
  coverAssetId?: ID
  createdAt: number
  past: Snapshot[]
  future: Snapshot[]
  tool: 'select' | 'hand'
  panels: CanvasPanels
  saving: 'saved' | 'saving' | 'failed'
  clipboard: Snapshot | null
  /** The Script & Storyboard node whose editor is open. */
  scriptOpen: ID | null
  /** The Video node whose trim editor is open. */
  videoEdit: ID | null
  /** Nodes being saved as a Subject (its dialog is open). */
  subjectDraft: ID[] | null
}

export const useCanvas = create<CanvasState>(() => ({
  id: null,
  title: '',
  nodes: [],
  edges: [],
  viewport: { x: 100, y: 50, zoom: 0.8 },
  background: 'dots',
  hideConnections: false,
  snapToGrid: false,
  agentChats: [],
  opKeys: [],
  createdAt: 0,
  past: [],
  future: [],
  tool: 'select',
  panels: { agent: true, assets: false, minimap: false, history: false, shortcuts: false },
  saving: 'saved',
  clipboard: null,
  scriptOpen: null,
  videoEdit: null,
  subjectDraft: null
}))

// ———————————————————————————————————————— document ⇄ flow ————————————————————————————————————————

export function toFlowNode(n: CanvasNode, selected = false): FlowNode {
  const size = n.type === 'group' ? nodeSize(n) : undefined
  return {
    id: n.id,
    type: n.type,
    position: { ...n.position },
    data: n.data as FlowNode['data'],
    ...(n.parentId ? { parentId: n.parentId } : {}),
    ...(n.zIndex !== undefined ? { zIndex: n.zIndex } : n.type === 'group' ? { zIndex: -1 } : {}),
    ...(size ? { width: size.width, height: size.height } : {}),
    selected,
    // Groups grab only by their header (the inside is the canvas, to select what's in it).
    ...(n.type === 'group' ? { dragHandle: '.canvas-group-handle' } : {})
  }
}

export function toFlowEdge(e: CanvasEdge): FlowEdge {
  return { id: e.id, source: e.source, target: e.target, type: 'canvas', data: { role: e.role, order: e.order } }
}

function fromFlowNode(n: FlowNode): CanvasNode {
  const { ...data } = n.data as CanvasNodeData
  return { id: n.id, type: n.type as CanvasNodeType, position: { x: n.position.x, y: n.position.y }, ...(n.parentId ? { parentId: n.parentId } : {}), ...(n.zIndex !== undefined && n.type !== 'group' ? { zIndex: n.zIndex } : {}), data }
}

function fromFlowEdge(e: FlowEdge): CanvasEdge {
  return { id: e.id, source: e.source, target: e.target, ...(e.data?.role ? { role: e.data.role } : {}), ...(e.data?.order ? { order: e.data.order } : {}) }
}

/** React Flow wants a group before the nodes in it. */
function parentsFirst(nodes: FlowNode[]): FlowNode[] {
  const groups = nodes.filter((n) => n.type === 'group')
  return groups.length ? [...groups, ...nodes.filter((n) => n.type !== 'group')] : nodes
}

/** The open canvas as its document. */
export function docNow(): CanvasDoc {
  const s = useCanvas.getState()
  return {
    id: s.id ?? '',
    title: s.title,
    nodes: s.nodes.map(fromFlowNode),
    edges: s.edges.map(fromFlowEdge),
    viewport: s.viewport,
    background: s.background,
    hideConnections: s.hideConnections,
    snapToGrid: s.snapToGrid,
    agentChats: s.agentChats,
    agentChat: s.agentChat,
    opKeys: s.opKeys,
    coverAssetId: s.coverAssetId,
    createdAt: s.createdAt,
    updatedAt: Date.now()
  }
}

const snapshot = (): Snapshot => {
  const s = useCanvas.getState()
  return { nodes: s.nodes.map(fromFlowNode), edges: s.edges.map(fromFlowEdge) }
}

// ———————————————————————————————————————— saving + history ————————————————————————————————————————

let saveTimer: ReturnType<typeof setTimeout> | null = null
let historyTimer: ReturnType<typeof setTimeout> | null = null
/** What the history last recorded (a change that ends where it was makes no step). */
let lastRecorded = ''
/** Our own writes: their echo from main isn't taken as news. */
const written = new Set<number>()
/** The last version this editor saved (its echo can be read back later, after `written` let go of it). */
let lastOwn = 0
/**
 * Every node this editor has held since the canvas opened. A node in the saved copy that isn't on the canvas any more
 * was deleted here (or undone away) — never brought back; only nodes it never had are news (another device, the agent).
 * Before, a save read back the copy it had saved before and re-added whatever was deleted since: deleted nodes came
 * back half a second later.
 */
const seen = new Set<ID>()
useCanvas.subscribe((st, prev) => {
  if (st.nodes !== prev.nodes) for (const n of st.nodes) seen.add(n.id)
})
let unsubscribe: (() => void) | null = null

export function saveSoon(delay = 500): void {
  if (saveTimer) clearTimeout(saveTimer)
  useCanvas.setState({ saving: 'saving' })
  saveTimer = setTimeout(() => void saveNow(), delay)
}

export async function saveNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  const s = useCanvas.getState()
  if (!s.id) return
  // What main wrote meanwhile (a render that just landed) comes in first, so this save never writes over it.
  const latest = db.get('canvases', s.id)
  if (latest && latest.updatedAt !== lastOwn && !written.has(latest.updatedAt)) takeOutside(latest)
  const doc = docNow()
  written.add(doc.updatedAt)
  lastOwn = doc.updatedAt
  try {
    await db.put('canvases', doc)
    if (useCanvas.getState().id === doc.id) useCanvas.setState({ saving: 'saved' })
  } catch {
    useCanvas.setState({ saving: 'failed' })
  }
}

/** A change happened: one undo step once things settle (180 ms, Loova's), and a save. */
export function changed(): void {
  saveSoon()
  if (historyTimer) clearTimeout(historyTimer)
  historyTimer = setTimeout(record, 180)
}

function record(): void {
  historyTimer = null
  const snap = snapshot()
  const key = JSON.stringify(snap)
  if (key === lastRecorded) return
  const prev = lastRecorded ? (JSON.parse(lastRecorded) as Snapshot) : null
  lastRecorded = key
  if (!prev) return
  useCanvas.setState((s) => ({ past: [...s.past, prev].slice(-50), future: [] }))
}

function restore(snap: Snapshot): void {
  const selected = new Set(useCanvas.getState().nodes.filter((n) => n.selected).map((n) => n.id))
  lastRecorded = JSON.stringify(snap)
  useCanvas.setState({ nodes: parentsFirst(snap.nodes.map((n) => toFlowNode(n, selected.has(n.id)))), edges: snap.edges.map(toFlowEdge) })
  saveSoon()
}

export function undo(): boolean {
  if (historyTimer) {
    clearTimeout(historyTimer)
    record()
  }
  const s = useCanvas.getState()
  const prev = s.past[s.past.length - 1]
  if (!prev) return false
  const now = snapshot()
  useCanvas.setState({ past: s.past.slice(0, -1), future: [now, ...s.future].slice(0, 50) })
  restore(prev)
  return true
}

export function redo(): boolean {
  const s = useCanvas.getState()
  const next = s.future[0]
  if (!next) return false
  const now = snapshot()
  useCanvas.setState({ future: s.future.slice(1), past: [...s.past, now].slice(-50) })
  restore(next)
  return true
}

// ———————————————————————————————————————— open / close ————————————————————————————————————————

/** Open a canvas in the editor (and follow what main writes to it). */
export async function openCanvas(id: ID): Promise<boolean> {
  await loadCollection('canvases')
  const doc = db.get('canvases', id)
  if (!doc) return false
  if (useCanvas.getState().id !== id) await closeCanvas()
  lastRecorded = JSON.stringify({ nodes: doc.nodes, edges: doc.edges })
  seen.clear()
  lastOwn = 0
  for (const n of doc.nodes) seen.add(n.id)
  useCanvas.setState({
    id,
    title: doc.title,
    nodes: parentsFirst(doc.nodes.map((n) => toFlowNode(n))),
    edges: doc.edges.map(toFlowEdge),
    viewport: doc.viewport ?? { x: 100, y: 50, zoom: 0.8 },
    background: doc.background ?? 'dots',
    hideConnections: !!doc.hideConnections,
    snapToGrid: !!doc.snapToGrid,
    agentChats: doc.agentChats ?? [],
    agentChat: doc.agentChat,
    opKeys: doc.opKeys ?? [],
    coverAssetId: doc.coverAssetId,
    createdAt: doc.createdAt,
    past: [],
    future: [],
    saving: 'saved'
  })
  unsubscribe?.()
  unsubscribe = subscribeDoc('canvases', id, (next) => {
    if (!next || useCanvas.getState().id !== id) return
    if (written.has(next.updatedAt)) {
      written.delete(next.updatedAt)
      return
    }
    if (next.updatedAt === lastOwn) return
    takeOutside(next)
  })
  return true
}

export async function closeCanvas(): Promise<void> {
  if (saveTimer) await saveNow()
  unsubscribe?.()
  unsubscribe = null
  useCanvas.setState({ id: null, nodes: [], edges: [], past: [], future: [] })
}

/**
 * The document changed elsewhere (main landed a render, the agent worked on it while the editor was closed then
 * reopened…): take every node's result fields when they're newer than ours, and nodes we don't have.
 */
function takeOutside(doc: CanvasDoc): void {
  const s = useCanvas.getState()
  const mine = new Map(s.nodes.map((n) => [n.id, n]))
  let touched = false
  const nodes = s.nodes.map((n) => {
    const other = doc.nodes.find((x) => x.id === n.id)
    if (!other) return n
    const theirs = other.data.run?.resultAt ?? 0
    const ours = (n.data as CanvasNodeData).run?.resultAt ?? 0
    if (theirs <= ours) return n
    touched = true
    const d = n.data as CanvasNodeData
    return { ...n, data: { ...d, assetId: other.data.assetId, takes: other.data.takes, source: other.data.source, run: other.data.run, naturalWidth: other.data.naturalWidth, naturalHeight: other.data.naturalHeight } as FlowNode['data'] }
  })
  // nodes it never had (another device, the agent while it was closed) — not ones deleted here
  const added = doc.nodes.filter((x) => !mine.has(x.id) && !seen.has(x.id))
  if (added.length) touched = true
  if (doc.coverAssetId !== s.coverAssetId) useCanvas.setState({ coverAssetId: doc.coverAssetId })
  if (!touched) return
  useCanvas.setState({ nodes: parentsFirst([...nodes, ...added.map((n) => toFlowNode(n))]) })
  // our copy now has them too (no undo step for a render landing)
  lastRecorded = JSON.stringify(snapshot())
}

// ———————————————————————————————————————— editing ————————————————————————————————————————

export function onNodesChange(changes: NodeChange<FlowNode>[]): void {
  const removed = new Set(changes.filter((c) => c.type === 'remove').map((c) => (c as { id: string }).id))
  useCanvas.setState((s) => {
    let nodes = applyNodeChanges(changes, s.nodes)
    // A group's nodes go with it.
    if (removed.size) nodes = nodes.filter((n) => !n.parentId || !removed.has(n.parentId))
    const edges = removed.size ? s.edges.filter((e) => nodes.some((n) => n.id === e.source) && nodes.some((n) => n.id === e.target)) : s.edges
    return { nodes, edges }
  })
  // A drag that ended, a removal or a resize is an edit; selecting and measuring aren't.
  if (changes.some((c) => c.type === 'remove' || (c.type === 'position' && c.dragging === false) || (c.type === 'dimensions' && c.resizing === false))) changed()
}

export function onEdgesChange(changes: EdgeChange<FlowEdge>[]): void {
  useCanvas.setState((s) => ({ edges: applyEdgeChanges(changes, s.edges) }))
  if (changes.some((c) => c.type === 'remove')) changed()
}

const nodeIds = (): ID => {
  const nodes = useCanvas.getState().nodes
  let n = nodes.reduce((m, x) => Math.max(m, Number(/^node_(\d+)$/.exec(x.id)?.[1] ?? -1)), -1) + 1
  while (nodes.some((x) => x.id === `node_${n}`)) n++
  return `node_${n}`
}

/** The nearest place right of `at` where a node of `size` overlaps nothing (absolute positions, a 40 px margin). */
/**
 * The nearest spot to `at` (a top-left) where a node of `size` doesn't land on another one, searched outward ring by
 * ring. `view` = the part of the canvas on screen (flow coordinates): spots that keep the node on screen come first —
 * a node placed past the edge (under the Agent panel) is one nobody sees arrive.
 */
export function freeSpot(at: { x: number; y: number }, size: { width: number; height: number }, view?: { x: number; y: number; width: number; height: number }): { x: number; y: number } {
  const doc = docNow()
  const boxes = doc.nodes.filter((n) => !n.parentId).map((n) => ({ ...n.position, ...nodeSize(n) }))
  const gap = 40
  const free = (x: number, y: number): boolean => !boxes.some((b) => x < b.x + b.width + gap && x + size.width + gap > b.x && y < b.y + b.height + gap && y + size.height + gap > b.y)
  const onScreen = (x: number, y: number): boolean => !view || (x >= view.x && y >= view.y && x + size.width <= view.x + view.width && y + size.height <= view.y + view.height)
  if (free(at.x, at.y) && onScreen(at.x, at.y)) return at
  const step = 60
  let offScreen: { x: number; y: number } | null = null
  for (let ring = 1; ring <= 40; ring++) {
    const spots: { x: number; y: number; d: number }[] = []
    for (let i = -ring; i <= ring; i++)
      for (const [dx, dy] of [[i, -ring], [i, ring], [-ring, i], [ring, i]] as const) spots.push({ x: at.x + dx * step, y: at.y + dy * step, d: Math.hypot(dx, dy) })
    spots.sort((a, b) => a.d - b.d)
    for (const s of spots) {
      if (!free(s.x, s.y)) continue
      if (onScreen(s.x, s.y)) return { x: s.x, y: s.y }
      offScreen ??= { x: s.x, y: s.y }
    }
  }
  return offScreen ?? at
}

/** Where a node made from another one goes: just right of it, else the nearest free spot. */
export function spotBeside(sourceId: ID, type: CanvasNodeType, data: Partial<CanvasNodeData> = {}): { x: number; y: number } {
  const src = docNow().nodes.find((n) => n.id === sourceId)
  if (!src) return { x: 0, y: 0 }
  const size = nodeSize({ type, data: { label: '', createdAt: 0, updatedAt: 0, ...data } as CanvasNodeData })
  return freeSpot({ x: src.position.x + nodeSize(src).width + 120, y: src.position.y }, size)
}

/** A new node at a canvas position (its top-left; `centered` = the point is its middle). */
export function addNode(type: CanvasNodeType, at: { x: number; y: number }, data?: Partial<CanvasNodeData>, opts: { centered?: boolean; select?: boolean } = {}): ID {
  const s = useCanvas.getState()
  const id = nodeIds()
  const base = defaultData(type, s.nodes.map(fromFlowNode))
  const node: CanvasNode = { id, type, position: at, data: { ...base, ...data, gen: data?.gen ? { ...base.gen!, ...data.gen } : base.gen } }
  if (opts.centered) {
    const size = nodeSize(node)
    node.position = { x: at.x - size.width / 2, y: at.y - size.height / 2 }
  }
  const select = opts.select ?? true
  useCanvas.setState((st) => ({ nodes: parentsFirst([...st.nodes.map((n) => (select && n.selected ? { ...n, selected: false } : n)), toFlowNode(node, select)]) }))
  changed()
  return id
}

export function nodeData(id: ID): CanvasNodeData | undefined {
  return useCanvas.getState().nodes.find((n) => n.id === id)?.data as CanvasNodeData | undefined
}

export function updateNode(id: ID, patch: Partial<CanvasNodeData> | ((d: CanvasNodeData) => Partial<CanvasNodeData>), opts: { history?: boolean } = {}): void {
  useCanvas.setState((s) => ({
    nodes: s.nodes.map((n) => {
      if (n.id !== id) return n
      const d = n.data as CanvasNodeData
      const p = typeof patch === 'function' ? patch(d) : patch
      const next = { ...n, data: { ...d, ...p, updatedAt: Date.now() } as FlowNode['data'] }
      // a group's size lives on the flow node too
      if (n.type === 'group' && (p.width || p.height)) return { ...next, width: p.width ?? n.width, height: p.height ?? n.height }
      return next
    })
  }))
  if (opts.history === false) saveSoon()
  else changed()
}

export function updateGen(id: ID, patch: Partial<CanvasGen> | ((g: CanvasGen) => Partial<CanvasGen>)): void {
  updateNode(id, (d) => {
    const g = d.gen ?? { prompt: '', params: {} }
    return { gen: { ...g, ...(typeof patch === 'function' ? patch(g) : patch) } }
  })
}

export function removeNodes(ids: readonly ID[]): void {
  const set = new Set(ids)
  useCanvas.setState((s) => {
    const nodes = s.nodes.filter((n) => !set.has(n.id) && !(n.parentId && set.has(n.parentId)))
    const left = new Set(nodes.map((n) => n.id))
    return { nodes, edges: s.edges.filter((e) => left.has(e.source) && left.has(e.target)) }
  })
  changed()
}

export function selectedIds(): ID[] {
  return useCanvas.getState().nodes.filter((n) => n.selected).map((n) => n.id)
}

export function selectOnly(ids: readonly ID[]): void {
  const set = new Set(ids)
  useCanvas.setState((s) => ({ nodes: s.nodes.map((n) => (n.selected === set.has(n.id) ? n : { ...n, selected: set.has(n.id) })), edges: s.edges.map((e) => (e.selected ? { ...e, selected: false } : e)) }))
}

/** Connect two nodes (no loops, no repeats); returns the connection, or why not. */
export function connect(source: ID, target: ID): { ok: true; edge: CanvasEdge } | { ok: false; why: string } {
  const doc = docNow()
  const s = doc.nodes.find((n) => n.id === source)
  const t = doc.nodes.find((n) => n.id === target)
  if (!canConnect(s, t, doc.edges)) {
    const why = !s || !t ? 'Nothing to connect' : s.id === t.id ? 'A node can’t feed itself' : doc.edges.some((e) => e.source === source && e.target === target) ? 'Already connected' : s.type === 'group' || t.type === 'group' ? 'Groups don’t connect' : 'That would make a loop'
    return { ok: false, why }
  }
  const edge: CanvasEdge = { id: `edge_${source}_${target}`, source, target, ...connectionFor(s!, t!, doc.edges, doc.nodes) }
  useCanvas.setState((st) => ({ edges: [...st.edges, toFlowEdge(edge)] }))
  changed()
  return { ok: true, edge }
}

export function setRole(edgeId: ID, role: FrameRole): void {
  const next = assignRole(docNow().edges, edgeId, role)
  useCanvas.setState({ edges: next.map(toFlowEdge) })
  changed()
}

export function setOrder(edgeId: ID, order: number): void {
  const next = assignOrder(docNow().edges, edgeId, order)
  useCanvas.setState({ edges: next.map(toFlowEdge) })
  changed()
}

export function removeEdge(edgeId: ID): void {
  useCanvas.setState((s) => ({ edges: s.edges.filter((e) => e.id !== edgeId) }))
  changed()
}

export function groupSelection(label?: string): ID | null {
  const ids = selectedIds()
  const doc = docNow()
  const r = groupNodes(doc, ids, nodeIds(), Date.now(), label)
  if (!r) return null
  useCanvas.setState({ nodes: parentsFirst(r.nodes.map((n) => toFlowNode(n, n.id === r.groupId))) })
  changed()
  return r.groupId
}

export function ungroupNode(groupId: ID): void {
  const nodes = ungroup(docNow(), groupId)
  useCanvas.setState({ nodes: parentsFirst(nodes.map((n) => toFlowNode(n))) })
  changed()
}

/** Copy the selected nodes and the connections between them. */
export function copySelection(): number {
  const doc = docNow()
  const ids = new Set(selectedIds())
  // a selected group takes what's in it
  for (const n of doc.nodes) if (n.parentId && ids.has(n.parentId)) ids.add(n.id)
  const nodes = doc.nodes.filter((n) => ids.has(n.id))
  if (!nodes.length) return 0
  useCanvas.setState({ clipboard: { nodes, edges: doc.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) } })
  return nodes.length
}

/** Paste the clipboard (or the given nodes) offset from where they were, selected; renders in flight aren't copied. */
export function pasteNodes(from?: Snapshot | null, offset = { x: 48, y: 48 }): ID[] {
  const clip = from ?? useCanvas.getState().clipboard
  if (!clip?.nodes.length) return []
  const map = new Map<ID, ID>()
  for (const n of clip.nodes) map.set(n.id, nodeIds2(map))
  const nodes: CanvasNode[] = clip.nodes.map((n) => {
    const parent = n.parentId && map.get(n.parentId)
    const run = n.data.run?.status === 'running' ? undefined : n.data.run
    return { ...n, id: map.get(n.id)!, parentId: parent || undefined, position: parent ? n.position : { x: n.position.x + offset.x, y: n.position.y + offset.y }, data: { ...structuredClone(n.data), run, agentPlaced: undefined, createdAt: Date.now(), updatedAt: Date.now() } }
  })
  const edges: CanvasEdge[] = clip.edges.map((e) => ({ ...e, id: `edge_${map.get(e.source)}_${map.get(e.target)}`, source: map.get(e.source)!, target: map.get(e.target)! }))
  useCanvas.setState((s) => ({
    nodes: parentsFirst([...s.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...nodes.map((n) => toFlowNode(n, !n.parentId))]),
    edges: [...s.edges, ...edges.map(toFlowEdge)]
  }))
  changed()
  return nodes.map((n) => n.id)

  function nodeIds2(taken: Map<ID, ID>): ID {
    const used = new Set([...useCanvas.getState().nodes.map((x) => x.id), ...taken.values()])
    let k = [...used].reduce((m, x) => Math.max(m, Number(/^node_(\d+)$/.exec(x)?.[1] ?? -1)), -1) + 1
    while (used.has(`node_${k}`)) k++
    return `node_${k}`
  }
}

export function duplicateSelection(): ID[] {
  const doc = docNow()
  const ids = new Set(selectedIds())
  for (const n of doc.nodes) if (n.parentId && ids.has(n.parentId)) ids.add(n.id)
  const nodes = doc.nodes.filter((n) => ids.has(n.id))
  return pasteNodes({ nodes, edges: doc.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) })
}

export function setTitle(title: string): void {
  useCanvas.setState({ title: title.trim().slice(0, 120) || 'Untitled Canvas' })
  saveSoon(200)
}

export function setViewport(viewport: CanvasDoc['viewport']): void {
  useCanvas.setState({ viewport })
  saveSoon(1200)
}

export function setLook(patch: Partial<Pick<CanvasState, 'background' | 'hideConnections' | 'snapToGrid'>>): void {
  useCanvas.setState(patch)
  saveSoon(300)
}

export function setPanel(panel: keyof CanvasPanels, open?: boolean): void {
  useCanvas.setState((s) => ({ panels: { ...s.panels, [panel]: open ?? !s.panels[panel] } }))
}

export function clearCanvas(): void {
  useCanvas.setState({ nodes: [], edges: [] })
  changed()
}

/** The agent's operations, once per key; the view goes to the last new node (returned). */
export function applyOps(ops: readonly CanvasOperation[], key: string): { added: ID[]; problems: string[]; ids: Record<string, ID> } {
  const doc = docNow()
  const r = applyOperations(doc, ops, key)
  if (!r.added.length && r.doc === doc) return { added: [], problems: r.problems, ids: r.ids }
  useCanvas.setState({ nodes: parentsFirst(r.doc.nodes.map((n) => toFlowNode(n))), edges: r.doc.edges.map(toFlowEdge), opKeys: r.doc.opKeys ?? [] })
  changed()
  return { added: r.added, problems: r.problems, ids: r.ids }
}

export function setAgentChat(chatId: ID | undefined): void {
  useCanvas.setState((s) => ({ agentChat: chatId, agentChats: chatId && !s.agentChats.includes(chatId) ? [chatId, ...s.agentChats] : s.agentChats }))
  saveSoon(200)
}

// ———————————————————————————————————————— canvases ————————————————————————————————————————

/** A new, empty canvas (returns its id). */
export async function createCanvas(title?: string): Promise<ID> {
  const id = nanoid()
  await db.put('canvases', newCanvas(id, title))
  return id
}

export async function deleteCanvas(id: ID): Promise<void> {
  if (useCanvas.getState().id === id) await closeCanvas()
  await db.remove('canvases', id)
}

/** Copy a canvas (its nodes and results; renders in flight stay with the original). */
export async function duplicateCanvas(id: ID): Promise<ID | undefined> {
  const doc = db.get('canvases', id)
  if (!doc) return undefined
  const copy: CanvasDoc = {
    ...structuredClone(doc),
    id: nanoid(),
    title: `${doc.title} Copy`,
    agentChats: [],
    agentChat: undefined,
    opKeys: [],
    nodes: doc.nodes.map((n) => ({ ...n, data: { ...n.data, run: n.data.run?.status === 'running' ? undefined : n.data.run } })),
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  await db.put('canvases', copy)
  return copy.id
}

/** Edit a canvas that isn't open (the agent, app tools): through the store when it is. */
export async function editCanvas(id: ID, fn: (doc: CanvasDoc) => CanvasDoc): Promise<CanvasDoc | undefined> {
  if (useCanvas.getState().id === id) {
    const next = fn(docNow())
    useCanvas.setState({ nodes: parentsFirst(next.nodes.map((n) => toFlowNode(n))), edges: next.edges.map(toFlowEdge), title: next.title, opKeys: next.opKeys ?? [] })
    changed()
    return next
  }
  return db.update('canvases', id, (cur) => ({ ...fn(cur), updatedAt: Date.now() }))
}
