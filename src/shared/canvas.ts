// The Infinite Canvas (the user's reference: Loova AI's agentic Infinite Canvas, reverse engineered 2026-11-09 —
// Desktop/REA project/loova). Pure: the saved document, node defaults and sizes, what a node's connections feed it,
// the video modes a model has, how a node's render request is built, and the operations the Canvas Agent sends.
// The renderer draws it with React Flow (`features/canvas/`), main lands renders on their node (`comfy/canvas-jobs.ts`).
import type { ID, RecipeInfo } from './types'

export type CanvasNodeType = 'text' | 'image' | 'video' | 'audio' | 'group' | 'script'
export const MEDIA_TYPES = ['image', 'video', 'audio'] as const
export type CanvasMediaType = (typeof MEDIA_TYPES)[number]

/** How a picture feeds a video (Loova's "imageRole" connection label). */
export type FrameRole = 'first' | 'last' | 'reference'
export const ROLE_LABEL: Record<FrameRole, string> = { first: 'First Frame', last: 'Last Frame', reference: 'Reference' }
export const ORDER_LABEL = ['① First', '② Second', '③ Third', '④ Fourth', '⑤ Fifth']

/** Loova's video modes; which ones a model has follows its inputs (`videoModes`). */
export type VideoMode = 'text' | 'frames' | 'reference' | 'refvideo' | 'extend' | 'edit'
export const VIDEO_MODE_LABEL: Record<VideoMode, string> = {
  text: 'Text to Video',
  frames: 'Frames to Video',
  reference: 'Reference to Video',
  refvideo: 'Reference Video to Video',
  extend: 'Video Extend',
  // Stitch's own: change a connected clip with words (Ditto — `@shared/video-edit`)
  edit: 'Video Edit'
}
export const VIDEO_MODE_SHORT: Record<VideoMode, string> = { text: 'Text', frames: 'Frames', reference: 'Reference', refvideo: 'Ref. video', extend: 'Extend', edit: 'Edit' }

/** What an Audio node makes: a song, a sound, or speech in a voice. */
export type AudioMode = 'music' | 'sound' | 'voice'
export const AUDIO_MODE_LABEL: Record<AudioMode, string> = { music: 'Music', sound: 'Sound', voice: 'Voice' }

export type NodeRunStatus = 'idle' | 'running' | 'done' | 'error'

/** A render in flight or finished for a node. */
export interface CanvasRun {
  status: NodeRunStatus
  /** The queue jobs started for it (a batch of pictures = several). */
  jobIds: ID[]
  startedAt?: number
  /** When main last wrote a result here (the editor takes main's result fields when they're newer than its own). */
  resultAt?: number
  error?: string
  /** 0–1 while running, from the queue. */
  progress?: number
}

/** A media node's own generator settings (the panel under it). */
export interface CanvasGen {
  /** The model (a recipe id); unset = the first available one of its kind. */
  recipeId?: string
  prompt: string
  /** The recipe's own settings (aspect, duration, quality, LoRAs…), as Generate kept them. */
  params: Record<string, unknown>
  /** Pictures a batch makes (Image nodes). */
  count?: number
  mode?: VideoMode
  audioMode?: AudioMode
  /** Voice mode: who speaks (a character's voice) or a voice of its own. */
  speakerId?: ID
  voice?: import('./types').CharacterVoice
  /** Text nodes: the language model that writes it. */
  llm?: { connectorId: ID; model: string }
}

export interface CanvasNodeData {
  label: string
  createdAt: number
  updatedAt: number
  /** Media nodes: the main result (what the node shows and what it hands downstream). */
  assetId?: ID
  /** Media nodes: every result made or put here, newest last (the stack; the main one is among them). */
  takes?: ID[]
  /** Uploaded or brought in (not made here). */
  source?: 'generated' | 'upload' | 'library'
  /** Text nodes: the writing (markdown). */
  content?: string
  gen?: CanvasGen
  run?: CanvasRun
  /** Groups: size and colour. */
  width?: number
  height?: number
  color?: string
  /** Placed by the Canvas Agent and still where it put it (it may move it again while laying out). */
  agentPlaced?: boolean
  /** Script & Storyboard nodes. */
  script?: ScriptState
  /** A media node's natural size (pictures / clips), for its shape on the canvas. */
  naturalWidth?: number
  naturalHeight?: number
  duration?: number
}

export interface CanvasNode {
  id: ID
  type: CanvasNodeType
  position: { x: number; y: number }
  /** Inside a group (position relative to it). */
  parentId?: ID
  zIndex?: number
  data: CanvasNodeData
}

export interface CanvasEdge {
  id: ID
  source: ID
  target: ID
  /** A picture into a video. */
  role?: FrameRole
  /** The order of pictures / prompts going into a node (① …). */
  order?: number
}

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export type CanvasBackground = 'dots' | 'grid' | 'blank'

export interface CanvasDoc {
  id: ID
  title: string
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  viewport: CanvasViewport
  background?: CanvasBackground
  /** Connections shown only for the selected node. */
  hideConnections?: boolean
  snapToGrid?: boolean
  /** The Canvas Agent's conversations on this canvas (chat ids, newest first) and the one shown. */
  agentChats?: ID[]
  agentChat?: ID
  /** Agent operation batches already applied (once each). */
  opKeys?: string[]
  /** A picture for the projects page (the newest result, else none). */
  coverAssetId?: ID
  createdAt: number
  updatedAt: number
}

/** A Subject: a named set of references that travel together (a character's approved views, a location's pictures). */
export interface CanvasSubject {
  id: ID
  name: string
  /** Library media (pictures, clips, sounds) and text items. */
  items: { assetId?: ID; text?: string }[]
  createdAt: number
  updatedAt: number
}

// ———————————————————————————————————————— Script & Storyboard ————————————————————————————————————————

export const SHOT_DISTANCES = ['Extreme Close-Up', 'Close-Up', 'Medium Close-Up', 'Medium Shot', 'Medium Long Shot', 'Wide Shot', 'Extreme Wide Shot'] as const
export type ScriptAssetType = 'character' | 'scene' | 'prop'

export interface ScriptAsset {
  id: ID
  type: ScriptAssetType
  name: string
  description: string
  /** Its picture (a library asset), when there is one. */
  assetId?: ID
  /** A Stitch character it is. */
  characterId?: ID
  /** The canvas node that holds its picture. */
  nodeId?: ID
}

export interface ScriptLine {
  kind: 'dialogue' | 'voiceover'
  speaker?: string
  text: string
}

export interface ScriptShot {
  id: ID
  number: number
  /** 4–15 s. */
  duration: number
  description: string
  shotDesign: string
  lighting: string
  lines: ScriptLine[]
  sound: string
  camera: string
  assetIds: ID[]
  /** The composed prompts (Composition Prompt step). */
  imagePrompt?: string
  videoPrompt?: string
  /** Changed since its prompt was composed. */
  dirty?: boolean
  /** The storyboard picture / clip nodes made for it. */
  imageNodeId?: ID
  videoNodeId?: ID
}

export interface ScriptState {
  /** 'initial' = the three ways in, 'writing' = the model writes it, 'ready' = shots exist. */
  phase: 'initial' | 'writing' | 'ready'
  step: 1 | 2 | 3
  language: string
  style: string
  assets: ScriptAsset[]
  shots: ScriptShot[]
}

// ———————————————————————————————————————— defaults and sizes ————————————————————————————————————————

export const NODE_MIN_SIDE = 320
export const TEXT_SIZE = { width: 350, height: 240 }
export const AUDIO_EMPTY = { width: 350, height: 350 }
export const AUDIO_FULL = { width: 268, height: 128 }
export const SCRIPT_SIZE = { width: 268, height: 268 }
export const GROUP_SIZE = { width: 480, height: 320 }
export const GROUP_COLORS = ['accent', 'accent-2', 'success', 'warning', 'danger', 'neutral'] as const
/** The gap the agent leaves between nodes it places side by side. */
export const LAYOUT_GAP = 80

const TYPE_LABEL: Record<CanvasNodeType, string> = { text: 'Text', image: 'Image', video: 'Video', audio: 'Audio', group: 'Group', script: 'Script & Storyboard' }

/** "Image", then "Image 2", "Image 3"… (Loova's labels). */
export function nextLabel(type: CanvasNodeType, nodes: readonly CanvasNode[]): string {
  const n = nodes.filter((x) => x.type === type).length
  return n && type !== 'script' ? `${TYPE_LABEL[type]} ${n + 1}` : TYPE_LABEL[type]
}

export function defaultData(type: CanvasNodeType, nodes: readonly CanvasNode[], now = Date.now()): CanvasNodeData {
  const base = { label: nextLabel(type, nodes), createdAt: now, updatedAt: now }
  switch (type) {
    case 'text':
      return { ...base, content: '', gen: { prompt: '', params: {} } }
    case 'image':
      return { ...base, takes: [], gen: { prompt: '', params: {}, count: 1 } }
    case 'video':
      return { ...base, takes: [], gen: { prompt: '', params: {} } }
    case 'audio':
      return { ...base, takes: [], gen: { prompt: '', params: {}, audioMode: 'music' } }
    case 'group':
      return { ...base, ...GROUP_SIZE, color: 'accent' }
    case 'script':
      return { ...base, gen: { prompt: '', params: {} }, script: { phase: 'initial', step: 1, language: 'English', style: '', assets: [], shots: [] } }
  }
}

/** "16:9" → 16/9; anything unreadable → undefined. */
export function ratioOf(aspect: unknown): number | undefined {
  const m = String(aspect ?? '').match(/^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/)
  if (!m) return undefined
  const r = Number(m[1]) / Number(m[2])
  return Number.isFinite(r) && r > 0 ? r : undefined
}

/** Shorter side 320 px, the other by the shape (Loova's media sizing). */
export function sideSize(ratio: number): { width: number; height: number } {
  return ratio >= 1 ? { width: Math.round(NODE_MIN_SIDE * ratio), height: NODE_MIN_SIDE } : { width: NODE_MIN_SIDE, height: Math.round(NODE_MIN_SIDE / ratio) }
}

/** A node's size on the canvas: media by the picture / clip it holds, else the shape its settings ask for. */
export function nodeSize(n: Pick<CanvasNode, 'type' | 'data'>): { width: number; height: number } {
  const d = n.data
  switch (n.type) {
    case 'group':
      return { width: d.width ?? GROUP_SIZE.width, height: d.height ?? GROUP_SIZE.height }
    case 'text':
      return TEXT_SIZE
    case 'script':
      return SCRIPT_SIZE
    case 'audio':
      return d.assetId && d.run?.status !== 'running' ? AUDIO_FULL : AUDIO_EMPTY
    case 'image':
    case 'video': {
      const natural = d.naturalWidth && d.naturalHeight ? d.naturalWidth / d.naturalHeight : undefined
      const asked = ratioOf(d.gen?.params?.aspect)
      return sideSize(natural ?? asked ?? (n.type === 'video' ? 16 / 9 : 3 / 4))
    }
  }
}

/** Where a node sits on the canvas (a group's children are relative to it). */
export function absolutePosition(n: CanvasNode, nodes: readonly CanvasNode[]): { x: number; y: number } {
  let x = n.position.x
  let y = n.position.y
  let p = n.parentId ? nodes.find((m) => m.id === n.parentId) : undefined
  const seen = new Set<ID>([n.id])
  while (p && !seen.has(p.id)) {
    seen.add(p.id)
    x += p.position.x
    y += p.position.y
    p = p.parentId ? nodes.find((m) => m.id === p!.parentId) : undefined
  }
  return { x, y }
}

/** The box around nodes (absolute). */
export function boundsOf(nodes: readonly CanvasNode[], all: readonly CanvasNode[] = nodes): { x: number; y: number; width: number; height: number } | undefined {
  if (!nodes.length) return undefined
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const n of nodes) {
    const p = absolutePosition(n, all)
    const s = nodeSize(n)
    x0 = Math.min(x0, p.x)
    y0 = Math.min(y0, p.y)
    x1 = Math.max(x1, p.x + s.width)
    y1 = Math.max(y1, p.y + s.height)
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

export function newCanvas(id: ID, title = 'Untitled Canvas', now = Date.now()): CanvasDoc {
  return { id, title, nodes: [], edges: [], viewport: { x: 100, y: 50, zoom: 0.8 }, background: 'dots', createdAt: now, updatedAt: now }
}

// ———————————————————————————————————————— connections ————————————————————————————————————————

/** What a connection from `source` into `target` carries (Loova's edge types). */
export function edgeKind(source: CanvasNodeType, target: CanvasNodeType): 'role' | 'imageOrder' | 'promptOrder' | 'plain' {
  if (source === 'image' && target === 'video') return 'role'
  if (source === 'image' && (target === 'image' || target === 'text' || target === 'audio')) return 'imageOrder'
  if (source === 'text' && target !== 'group') return 'promptOrder'
  return 'plain'
}

/** Would `source → target` close a loop (a node feeding itself through others)? */
export function makesCycle(edges: readonly Pick<CanvasEdge, 'source' | 'target'>[], source: ID, target: ID): boolean {
  if (source === target) return true
  const out = new Map<ID, ID[]>()
  for (const e of edges) out.set(e.source, [...(out.get(e.source) ?? []), e.target])
  const stack = [target]
  const seen = new Set<ID>()
  while (stack.length) {
    const id = stack.pop()!
    if (id === source) return true
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...(out.get(id) ?? []))
  }
  return false
}

/** Groups and Script nodes only feed through what they make; everything else connects. */
export function canConnect(source: CanvasNode | undefined, target: CanvasNode | undefined, edges: readonly CanvasEdge[]): boolean {
  if (!source || !target || source.id === target.id) return false
  if (source.type === 'group' || target.type === 'group') return false
  if (edges.some((e) => e.source === source.id && e.target === target.id)) return false
  return !makesCycle(edges, source.id, target.id)
}

/** A new connection's role / order: the next free number, and for a picture into a video the frame it plays. */
export function connectionFor(source: CanvasNode, target: CanvasNode, edges: readonly CanvasEdge[], nodes: readonly CanvasNode[]): Pick<CanvasEdge, 'role' | 'order'> {
  const kind = edgeKind(source.type, target.type)
  const into = edges.filter((e) => e.target === target.id)
  if (kind === 'role') {
    const roles = into.map((e) => e.role)
    const mode = target.data.gen?.mode
    if (mode === 'frames' && !roles.includes('first')) return { role: 'first' }
    if (mode === 'frames' && !roles.includes('last')) return { role: 'last' }
    return { role: 'reference', order: nextOrder(into, nodes, 'image') }
  }
  if (kind === 'imageOrder') return { order: nextOrder(into, nodes, 'image') }
  if (kind === 'promptOrder') return { order: nextOrder(into, nodes, 'text') }
  return {}
}

function nextOrder(into: readonly CanvasEdge[], nodes: readonly CanvasNode[], type: CanvasNodeType): number {
  const used = into.filter((e) => nodes.find((n) => n.id === e.source)?.type === type).map((e) => e.order ?? 0)
  return used.length ? Math.max(...used) + 1 : 1
}

/** Give a picture a role on a video: the one holding that role (first / last) gives it up (Loova swaps). */
export function assignRole(edges: readonly CanvasEdge[], edgeId: ID, role: FrameRole): CanvasEdge[] {
  const e = edges.find((x) => x.id === edgeId)
  if (!e) return [...edges]
  return edges.map((x) => {
    if (x.id === edgeId) return { ...x, role }
    if (role !== 'reference' && x.target === e.target && x.role === role) return { ...x, role: e.role ?? 'reference' }
    return x
  })
}

/** Move a connection to position `order` among its node's pictures / prompts; the one there takes its place. */
export function assignOrder(edges: readonly CanvasEdge[], edgeId: ID, order: number): CanvasEdge[] {
  const e = edges.find((x) => x.id === edgeId)
  if (!e) return [...edges]
  return edges.map((x) => (x.id === edgeId ? { ...x, order } : x.target === e.target && x.order === order ? { ...x, order: e.order } : x))
}

export interface NodeInputs {
  /** Connected writing, in prompt order. */
  texts: { nodeId: ID; text: string }[]
  /** Connected pictures in reference order (@image1 …), each with its role on a video. */
  images: { nodeId: ID; assetId: ID; role?: FrameRole }[]
  videos: { nodeId: ID; assetId: ID }[]
  audios: { nodeId: ID; assetId: ID }[]
  /** Connected nodes that have nothing yet. */
  empty: ID[]
}

const byOrder = (a: CanvasEdge, b: CanvasEdge): number => (a.order ?? 99) - (b.order ?? 99)

/** What flows into a node from its connections (a media node gives its main result). */
export function inputsOf(doc: Pick<CanvasDoc, 'nodes' | 'edges'>, nodeId: ID): NodeInputs {
  const into = doc.edges.filter((e) => e.target === nodeId).sort(byOrder)
  const out: NodeInputs = { texts: [], images: [], videos: [], audios: [], empty: [] }
  for (const e of into) {
    const n = doc.nodes.find((x) => x.id === e.source)
    if (!n) continue
    if (n.type === 'text') {
      const text = (n.data.content ?? '').trim()
      if (text) out.texts.push({ nodeId: n.id, text })
      else out.empty.push(n.id)
      continue
    }
    const a = n.data.assetId
    if (!a) {
      if (n.type === 'image' || n.type === 'video' || n.type === 'audio') out.empty.push(n.id)
      continue
    }
    if (n.type === 'image') out.images.push({ nodeId: n.id, assetId: a, role: e.role })
    else if (n.type === 'video') out.videos.push({ nodeId: n.id, assetId: a })
    else if (n.type === 'audio') out.audios.push({ nodeId: n.id, assetId: a })
  }
  return out
}

/** The @ mentions a node's prompt can use: its connected media, numbered per kind in their order. */
export function mentionsOf(doc: Pick<CanvasDoc, 'nodes' | 'edges'>, nodeId: ID): { tag: string; nodeId: ID; assetId: ID; kind: CanvasMediaType; label: string }[] {
  const i = inputsOf(doc, nodeId)
  const label = (id: ID): string => doc.nodes.find((n) => n.id === id)?.data.label ?? ''
  return [
    ...i.images.map((x, k) => ({ tag: `@image${k + 1}`, nodeId: x.nodeId, assetId: x.assetId, kind: 'image' as const, label: label(x.nodeId) })),
    ...i.videos.map((x, k) => ({ tag: `@video${k + 1}`, nodeId: x.nodeId, assetId: x.assetId, kind: 'video' as const, label: label(x.nodeId) })),
    ...i.audios.map((x, k) => ({ tag: `@audio${k + 1}`, nodeId: x.nodeId, assetId: x.assetId, kind: 'audio' as const, label: label(x.nodeId) }))
  ]
}

// ———————————————————————————————————————— models and requests ————————————————————————————————————————

const has = (r: Pick<RecipeInfo, 'params'> | undefined, key: string): boolean => !!r?.params.some((p) => p.key === key)
const ofType = (r: Pick<RecipeInfo, 'params'> | undefined, type: string): string | undefined => r?.params.find((p) => p.type === type)?.key

/** The video modes a model has (Loova: "the mode selector changes with the selected model"). */
export function videoModes(r: Pick<RecipeInfo, 'params'> | undefined): VideoMode[] {
  if (!r) return ['text']
  // a model that changes a clip (its `sourceVideo`) does only that
  if (has(r, 'sourceVideo')) return ['edit']
  const modes: VideoMode[] = []
  const needsFrame = !!r.params.find((p) => p.key === 'firstFrame')?.required
  if (!needsFrame) modes.push('text')
  if (has(r, 'firstFrame')) modes.push('frames')
  if (ofType(r, 'images')) modes.push('reference')
  if (has(r, 'refVideo')) modes.push('refvideo')
  if (has(r, 'firstFrame') || has(r, 'refVideo')) modes.push('extend')
  return modes.length ? modes : ['text']
}

/** The mode a video node runs in: its own when the model has it, else the model's first. */
export function modeFor(r: Pick<RecipeInfo, 'params'> | undefined, asked: VideoMode | undefined): VideoMode {
  const modes = videoModes(r)
  return asked && modes.includes(asked) ? asked : modes[0]
}

/** The prompt a media node sends: its connected writing in order, then its own words. */
export function promptOf(doc: Pick<CanvasDoc, 'nodes' | 'edges'>, node: CanvasNode): string {
  const i = inputsOf(doc, node.id)
  return [...i.texts.map((t) => t.text), node.data.gen?.prompt ?? ''].map((s) => s.trim()).filter(Boolean).join('\n\n')
}

export interface CanvasRequest {
  recipeId: string
  params: Record<string, unknown>
  batch?: number
  origin: { type: 'canvas'; id: ID; sub: ID }
  label: string
  /** Inputs the model can't take, said to the user. */
  unused: string[]
}

/**
 * A picture or clip node's render: its settings, the prompt with its connected writing, and its connected media put
 * where its model takes them — pictures as references (@image1 …) or the picture to repaint, a picture's First /
 * Last Frame role, a clip as the reference video, a sound as the voice guide or audio references.
 */
export function mediaRequest(doc: Pick<CanvasDoc, 'id' | 'nodes' | 'edges'>, node: CanvasNode, recipe: Pick<RecipeInfo, 'id' | 'params' | 'name'>): CanvasRequest {
  const gen = node.data.gen ?? { prompt: '', params: {} }
  const params: Record<string, unknown> = { ...gen.params }
  const unused: string[] = []
  const i = inputsOf(doc, node.id)
  const promptKey = ofType(recipe, 'prompt')
  if (promptKey) params[promptKey] = promptOf(doc, node)
  const imagesKey = ofType(recipe, 'images')
  const imageKey = recipe.params.find((p) => p.type === 'image' && p.key !== 'firstFrame' && p.key !== 'lastFrame' && p.key !== 'mask')?.key
  const cap = recipe.params.find((p) => p.key === imagesKey)?.maxItems ?? 8

  if (node.type === 'video') {
    const mode = modeFor(recipe, gen.mode)
    if (mode === 'edit') {
      // the connected clip is what changes; the words say how
      if (i.videos.length) params.sourceVideo = i.videos[0].assetId
      if (i.videos.length > 1) unused.push(`${i.videos.length - 1} more ${i.videos.length === 2 ? 'clip' : 'clips'} (an edit changes one)`)
      if (i.images.length) unused.push(`${i.images.length === 1 ? 'a picture' : `${i.images.length} pictures`} (an edit takes only the clip and your words)`)
      if (i.audios.length) unused.push('the connected sound (the clip keeps its own)')
      return { recipeId: recipe.id, params, origin: { type: 'canvas', id: doc.id, sub: node.id }, label: node.data.label, unused }
    }
    const first = i.images.find((x) => x.role === 'first')
    const last = i.images.find((x) => x.role === 'last')
    const refs = i.images.filter((x) => x.role !== 'first' && x.role !== 'last')
    if (mode === 'frames' || mode === 'extend') {
      const start = first ?? (mode === 'frames' && !last ? refs[0] : undefined)
      if (start && has(recipe, 'firstFrame')) params.firstFrame = start.assetId
      if (last && has(recipe, 'lastFrame')) params.lastFrame = last.assetId
      else if (last) unused.push(`${recipe.name} has no last frame`)
    } else if (first || last) {
      if (first && has(recipe, 'firstFrame')) params.firstFrame = first.assetId
      if (last && has(recipe, 'lastFrame')) params.lastFrame = last.assetId
    }
    const refPictures = (mode === 'frames' && !first && !last ? refs.slice(1) : refs).map((x) => x.assetId)
    if (refPictures.length) {
      if (imagesKey) params[imagesKey] = refPictures.slice(0, cap)
      else if (mode !== 'frames' && !params.firstFrame && has(recipe, 'firstFrame')) params.firstFrame = refPictures[0]
      else unused.push(`${refPictures.length === 1 ? 'a picture' : `${refPictures.length} pictures`} (${recipe.name} takes no references)`)
    }
    if (i.videos.length) {
      if (has(recipe, 'refVideo') && (mode === 'refvideo' || mode === 'reference' || mode === 'extend')) params.refVideo = i.videos[0].assetId
      else unused.push(`the connected clip (${mode === 'text' ? 'Text to Video uses none' : `${recipe.name} takes no reference clip`})`)
    }
    if (i.audios.length) {
      const audiosKey = ofType(recipe, 'audios')
      if (has(recipe, 'voiceGuide')) params.voiceGuide = i.audios[0].assetId
      else if (audiosKey) params[audiosKey] = i.audios.map((a) => a.assetId)
      else unused.push(`the connected sound (${recipe.name} takes none)`)
    }
    if (mode === 'extend' && i.videos.length) params.extendOf = i.videos[0].assetId
    return { recipeId: recipe.id, params, origin: { type: 'canvas', id: doc.id, sub: node.id }, label: node.data.label, unused }
  }

  if (node.type === 'image') {
    const pics = i.images.map((x) => x.assetId)
    if (pics.length) {
      if (imagesKey) params[imagesKey] = pics.slice(0, cap)
      else if (imageKey) params[imageKey] = pics[0]
      else unused.push(`${pics.length === 1 ? 'the connected picture' : 'the connected pictures'} (${recipe.name} paints from words only)`)
      if (imagesKey && pics.length > cap) unused.push(`${pics.length - cap} pictures past the ${cap} ${recipe.name} takes`)
    }
    if (i.videos.length) unused.push('the connected clip (pictures can’t take clips)')
    if (i.audios.length) unused.push('the connected sound (pictures can’t take sound)')
    const count = Math.max(1, Math.min(10, gen.count ?? 1))
    return { recipeId: recipe.id, params, batch: count, origin: { type: 'canvas', id: doc.id, sub: node.id }, label: node.data.label, unused }
  }

  // Audio (music / sound): a connected sound is its source (cover, extend…) when the model takes one.
  if (i.audios.length) {
    const audioKey = recipe.params.find((p) => p.type === 'audio')?.key
    if (audioKey) params[audioKey] = i.audios[0].assetId
    else unused.push(`the connected sound (${recipe.name} takes none)`)
  }
  if (i.images.length) unused.push('the connected pictures (sound models take none)')
  return { recipeId: recipe.id, params, origin: { type: 'canvas', id: doc.id, sub: node.id }, label: node.data.label, unused }
}

/** Which kind of recipe a node uses. */
export function recipeKind(node: Pick<CanvasNode, 'type' | 'data'>): 'image' | 'video' | 'audio' | undefined {
  if (node.type === 'image' || node.type === 'video') return node.type
  if (node.type === 'audio' && node.data.gen?.audioMode !== 'voice') return 'audio'
  return undefined
}

/** Music vs sound recipes (song models take lyrics; sound effects don't). */
export function audioRecipeMode(r: Pick<RecipeInfo, 'id' | 'params'>): AudioMode {
  return r.params.some((p) => p.key === 'lyrics') || /music|song|yue|ace/i.test(r.id) ? 'music' : 'sound'
}

// ———————————————————————————————————————— results ————————————————————————————————————————

/** A render finished: its results join the node's stack; the first becomes the main one unless it already has one. */
export function withResults(node: CanvasNode, assetIds: readonly ID[], jobId: ID, now = Date.now()): CanvasNode {
  const takes = [...(node.data.takes ?? []), ...assetIds.filter((a) => !(node.data.takes ?? []).includes(a))]
  const run = node.data.run ?? { status: 'idle', jobIds: [] }
  const left = run.jobIds.filter((j) => j !== jobId)
  return {
    ...node,
    data: {
      ...node.data,
      takes,
      // A new render becomes the main result (Loova shows the newest; the stack keeps the earlier ones).
      assetId: assetIds[0] ?? node.data.assetId,
      source: assetIds.length ? 'generated' : node.data.source,
      naturalWidth: undefined,
      naturalHeight: undefined,
      run: { ...run, jobIds: left, status: left.length ? 'running' : 'done', error: undefined, resultAt: now, progress: left.length ? run.progress : undefined },
      updatedAt: now
    }
  }
}

/** A render failed or was stopped. */
export function withFailure(node: CanvasNode, jobId: ID, error: string | undefined, now = Date.now()): CanvasNode {
  const run = node.data.run ?? { status: 'idle', jobIds: [] }
  const left = run.jobIds.filter((j) => j !== jobId)
  if (!run.jobIds.includes(jobId)) return node
  return {
    ...node,
    data: {
      ...node.data,
      run: { ...run, jobIds: left, status: left.length ? 'running' : error ? 'error' : node.data.assetId ? 'done' : 'idle', error: left.length ? run.error : error, resultAt: now, progress: undefined },
      updatedAt: now
    }
  }
}

/** Every library item a canvas holds (results, uploads, stacks) — kept while the canvas exists. */
export function canvasAssets(doc: Pick<CanvasDoc, 'nodes' | 'coverAssetId'>): ID[] {
  const out = new Set<ID>()
  for (const n of doc.nodes) {
    if (n.data.assetId) out.add(n.data.assetId)
    for (const t of n.data.takes ?? []) out.add(t)
    for (const a of n.data.script?.assets ?? []) if (a.assetId) out.add(a.assetId)
    for (const k of ['initImage', 'mask'] as const) {
      const v = n.data.gen?.params?.[k]
      if (typeof v === 'string') out.add(v)
    }
  }
  if (doc.coverAssetId) out.add(doc.coverAssetId)
  return [...out]
}

// ———————————————————————————————————————— the Canvas Agent's operations ————————————————————————————————————————

/** What the Canvas Agent asks for (Loova's `canvas.operations.requested`). */
export type CanvasOperation =
  | { op: 'add_node'; node_type: Exclude<CanvasNodeType, 'group' | 'script'> | 'script'; node_id?: string; client_id?: string; label?: string; content?: string; prompt?: string; recipe_id?: string; params?: Record<string, unknown>; mode?: VideoMode; audio_mode?: AudioMode; count?: number; asset_id?: ID; group?: string }
  | { op: 'add_connection'; source: string; target: string; role?: FrameRole; order?: number }
  | { op: 'update_node'; node_id: string; label?: string; content?: string; prompt?: string; recipe_id?: string; params?: Record<string, unknown>; mode?: VideoMode; audio_mode?: AudioMode; count?: number }
  | { op: 'remove_node'; node_id: string }
  | { op: 'remove_connection'; source: string; target: string }
  | { op: 'group'; node_ids: string[]; label?: string }

export interface AppliedOps {
  doc: CanvasDoc
  /** New node ids, in the order they were added (the view moves to the last). */
  added: ID[]
  /** client_id / given id → the node it became. */
  ids: Record<string, ID>
  problems: string[]
}

const idFor = (ops: readonly CanvasOperation[], nodes: readonly CanvasNode[]): ((wanted?: string) => ID) => {
  let n = nodes.reduce((m, x) => Math.max(m, Number(/^node_(\d+)$/.exec(x.id)?.[1] ?? -1)), -1) + 1
  const taken = new Set(nodes.map((x) => x.id))
  void ops
  return (wanted?: string) => {
    if (wanted && /^[\w-]{1,64}$/.test(wanted) && !taken.has(wanted)) {
      taken.add(wanted)
      return wanted
    }
    while (taken.has(`node_${n}`)) n++
    taken.add(`node_${n}`)
    return `node_${n++}`
  }
}

/**
 * Apply the agent's operations once (`key`): nodes are placed below what's on the canvas, left to right with the
 * layout gap, connections get the next free order / role, nothing makes a loop. Pure.
 */
export function applyOperations(doc: CanvasDoc, ops: readonly CanvasOperation[], key: string, now = Date.now()): AppliedOps {
  if (doc.opKeys?.includes(key)) return { doc, added: [], ids: {}, problems: [] }
  const nodes = [...doc.nodes]
  let edges = [...doc.edges]
  const added: ID[] = []
  const ids: Record<string, ID> = {}
  const problems: string[] = []
  const nextId = idFor(ops, nodes)
  const resolve = (ref: string): ID | undefined => ids[ref] ?? nodes.find((n) => n.id === ref)?.id ?? nodes.find((n) => n.data.label.toLowerCase() === ref.toLowerCase())?.id
  const top = nodes.filter((n) => !n.parentId)
  const below = boundsOf(top, nodes)
  let cursor = below ? { x: below.x, y: below.y + below.height + LAYOUT_GAP } : { x: 100, y: 100 }
  for (const o of ops) {
    if (o.op === 'add_node') {
      if (!['text', 'image', 'video', 'audio', 'script'].includes(o.node_type)) {
        problems.push(`Can’t add a ${String(o.node_type)} node`)
        continue
      }
      const id = nextId(o.node_id)
      if (o.client_id) ids[o.client_id] = id
      if (o.node_id) ids[o.node_id] = id
      const data = defaultData(o.node_type, nodes, now)
      if (o.label) data.label = o.label.slice(0, 80)
      if (o.content !== undefined) data.content = o.content
      if (data.gen) {
        data.gen = {
          ...data.gen,
          ...(o.prompt !== undefined ? { prompt: o.prompt } : {}),
          ...(o.recipe_id ? { recipeId: o.recipe_id } : {}),
          ...(o.params ? { params: { ...data.gen.params, ...o.params } } : {}),
          ...(o.mode ? { mode: o.mode } : {}),
          ...(o.audio_mode ? { audioMode: o.audio_mode } : {}),
          ...(o.count ? { count: o.count } : {})
        }
      }
      if (o.asset_id) {
        data.assetId = o.asset_id
        data.takes = [o.asset_id]
        data.source = 'library'
      }
      data.agentPlaced = true
      const node: CanvasNode = { id, type: o.node_type, position: { ...cursor }, data }
      nodes.push(node)
      added.push(id)
      cursor = { x: cursor.x + nodeSize(node).width + LAYOUT_GAP, y: cursor.y }
    } else if (o.op === 'add_connection') {
      const s = resolve(o.source)
      const t = resolve(o.target)
      const sn = nodes.find((n) => n.id === s)
      const tn = nodes.find((n) => n.id === t)
      if (!sn || !tn) {
        problems.push(`No node ${!sn ? o.source : o.target} to connect`)
        continue
      }
      if (!canConnect(sn, tn, edges)) {
        if (!edges.some((e) => e.source === sn.id && e.target === tn.id)) problems.push(`Can’t connect ${sn.data.label} to ${tn.data.label}`)
        continue
      }
      const auto = connectionFor(sn, tn, edges, nodes)
      const edge: CanvasEdge = { id: `edge_${sn.id}_${tn.id}`, source: sn.id, target: tn.id, ...auto, ...(o.role && edgeKind(sn.type, tn.type) === 'role' ? { role: o.role } : {}), ...(o.order ? { order: o.order } : {}) }
      edges.push(edge)
      if (o.role && o.role !== 'reference') edges = assignRole(edges, edge.id, o.role)
    } else if (o.op === 'update_node') {
      const id = resolve(o.node_id)
      const k = nodes.findIndex((n) => n.id === id)
      if (k < 0) {
        problems.push(`No node ${o.node_id}`)
        continue
      }
      const n = nodes[k]
      const gen = n.data.gen
        ? {
            ...n.data.gen,
            ...(o.prompt !== undefined ? { prompt: o.prompt } : {}),
            ...(o.recipe_id ? { recipeId: o.recipe_id } : {}),
            ...(o.params ? { params: { ...n.data.gen.params, ...o.params } } : {}),
            ...(o.mode ? { mode: o.mode } : {}),
            ...(o.audio_mode ? { audioMode: o.audio_mode } : {}),
            ...(o.count ? { count: o.count } : {})
          }
        : undefined
      nodes[k] = { ...n, data: { ...n.data, ...(o.label ? { label: o.label.slice(0, 80) } : {}), ...(o.content !== undefined ? { content: o.content } : {}), ...(gen ? { gen } : {}), updatedAt: now } }
    } else if (o.op === 'remove_node') {
      const id = resolve(o.node_id)
      if (!id) {
        problems.push(`No node ${o.node_id}`)
        continue
      }
      const gone = new Set([id, ...nodes.filter((n) => n.parentId === id).map((n) => n.id)])
      for (let k = nodes.length - 1; k >= 0; k--) if (gone.has(nodes[k].id)) nodes.splice(k, 1)
      edges = edges.filter((e) => !gone.has(e.source) && !gone.has(e.target))
    } else if (o.op === 'remove_connection') {
      const s = resolve(o.source)
      const t = resolve(o.target)
      edges = edges.filter((e) => !(e.source === s && e.target === t))
    } else if (o.op === 'group') {
      const members = o.node_ids.map(resolve).filter((x): x is ID => !!x)
      const g = groupNodes({ nodes }, members, nextId(), now, o.label)
      if (!g) {
        problems.push('Grouping needs two or more nodes outside groups')
        continue
      }
      nodes.splice(0, nodes.length, ...g.nodes)
    }
  }
  return { doc: { ...doc, nodes, edges, opKeys: [...(doc.opKeys ?? []), key].slice(-500), updatedAt: now }, added, ids, problems }
}

/** Put nodes into a new group sized around them (Loova: two or more top-level nodes). */
export function groupNodes(doc: Pick<CanvasDoc, 'nodes'>, ids: readonly ID[], groupId: ID, now = Date.now(), label = 'Group'): { nodes: CanvasNode[]; groupId: ID } | undefined {
  const members = doc.nodes.filter((n) => ids.includes(n.id) && n.type !== 'group' && !n.parentId)
  if (members.length < 2) return undefined
  const b = boundsOf(members, doc.nodes)!
  const pad = 40
  const box = { x: b.x - pad, y: b.y - pad - 24, width: b.width + pad * 2, height: b.height + pad * 2 + 24 }
  const group: CanvasNode = { id: groupId, type: 'group', position: { x: box.x, y: box.y }, zIndex: -1, data: { label, createdAt: now, updatedAt: now, width: box.width, height: box.height, color: 'accent' } }
  const set = new Set(members.map((m) => m.id))
  const nodes = [group, ...doc.nodes.map((n) => (set.has(n.id) ? { ...n, parentId: groupId, position: { x: n.position.x - box.x, y: n.position.y - box.y } } : n))]
  return { nodes, groupId }
}

/** Take a group apart: its nodes keep where they are. */
export function ungroup(doc: Pick<CanvasDoc, 'nodes'>, groupId: ID): CanvasNode[] {
  const g = doc.nodes.find((n) => n.id === groupId && n.type === 'group')
  if (!g) return [...doc.nodes]
  return doc.nodes.filter((n) => n.id !== groupId).map((n) => (n.parentId === groupId ? { ...n, parentId: undefined, position: { x: n.position.x + g.position.x, y: n.position.y + g.position.y } } : n))
}

/** A group's nodes in the order they can run (upstream first) — "Run Entire Group". */
export function runOrder(doc: Pick<CanvasDoc, 'nodes' | 'edges'>, ids: readonly ID[]): ID[] {
  const set = new Set(ids)
  const done = new Set<ID>()
  const out: ID[] = []
  const visit = (id: ID, path: Set<ID>): void => {
    if (done.has(id) || path.has(id)) return
    path.add(id)
    for (const e of doc.edges) if (e.target === id && set.has(e.source)) visit(e.source, path)
    path.delete(id)
    done.add(id)
    out.push(id)
  }
  for (const id of ids) visit(id, new Set())
  return out
}

/** A short account of the canvas for the agent (nodes, what each holds, connections). */
export function describeCanvas(doc: CanvasDoc, selected: readonly ID[] = []): string {
  const lines = [`Canvas "${doc.title}" (${doc.nodes.length} nodes, ${doc.edges.length} connections)`]
  for (const n of doc.nodes) {
    const bits = [`${n.id} ${n.type} "${n.data.label}"`]
    if (n.parentId) bits.push(`in ${n.parentId}`)
    if (n.type === 'text') bits.push(n.data.content ? `text: ${JSON.stringify(n.data.content.slice(0, 160))}` : 'empty')
    if (n.data.gen?.recipeId) bits.push(`model ${n.data.gen.recipeId}`)
    if (n.data.gen?.mode) bits.push(`mode ${n.data.gen.mode}`)
    if (n.data.gen?.audioMode) bits.push(`makes ${n.data.gen.audioMode}`)
    if (n.data.gen?.prompt) bits.push(`prompt: ${JSON.stringify(n.data.gen.prompt.slice(0, 160))}`)
    if (n.data.assetId) bits.push(`holds asset ${n.data.assetId}${(n.data.takes?.length ?? 0) > 1 ? ` (+${n.data.takes!.length - 1} more takes)` : ''}`)
    if (n.data.run?.status === 'running') bits.push('rendering')
    if (n.data.run?.status === 'error') bits.push(`failed: ${n.data.run.error ?? ''}`)
    if (selected.includes(n.id)) bits.push('SELECTED')
    lines.push('- ' + bits.join(' · '))
  }
  for (const e of doc.edges) lines.push(`- ${e.source} → ${e.target}${e.role ? ` as ${ROLE_LABEL[e.role]}` : ''}${e.order ? ` #${e.order}` : ''}`)
  return lines.join('\n')
}
