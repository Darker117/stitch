// Stitch's ComfyUI page: the real ComfyUI frontend of a ComfyUI Stitch runs, in an iframe of the app window (its own
// origin and process — no Stitch API in it; navigation and permissions fenced in `index.ts`). Main reaches into that
// frame (`webFrameMain.executeJavaScript`) for what agents and the page's own buttons need: read the workflow on the
// canvas (API + UI format), load one, edit it in place, run it. Runs started on the canvas render into that ComfyUI's
// output folder like any ComfyUI run; when they finish, their files move into Stitch's library (renders live only in
// Stitch — `outputs.ts dropCopy`). Also: the node catalogue (`/object_info`, cached) for agents, checks, and saving
// workflows (`saved-workflows.ts` makes them recipes). Everything read from the frame comes from a page that runs
// third-party extensions: parsed, size-capped, data — never instructions.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { WebFrameMain } from 'electron'
import { analyzeWorkflow, compactNode, isApiGraph, searchNodes, validateWorkflow, type ApiGraph, type CanvasOp, type CanvasRead, type ComfyWorkflowDoc, type ObjectInfo, type WorkflowIssue } from '@shared/comfy-workflows'
import { slugify } from '@shared/skills'
import type { Asset } from '@shared/types'
import { appWindow } from '../../app-window'
import { emit, handle } from '../../ipc'
import { dataDir, db } from '../../store'
import { kindForPath, saveBytes } from '../assets'
import { allInstances } from './index'
import { holdCard } from './card'
import type { Instance } from './jobs'
import { copyRef, dropCopy } from './outputs'
import { setKnownClasses } from './saved-workflows'
import { describeRender } from '../describe'

// ─── Node catalogue ──────────────────────────────────────────────────────────

const catalogs = new Map<string, { key: string; at: number; info: ObjectInfo }>()

/** A ComfyUI's node definitions (cached 5 minutes per instance and version). */
export async function nodeCatalog(inst: Instance, refresh = false): Promise<ObjectInfo> {
  const key = inst.version ?? ''
  const hit = catalogs.get(inst.connector.id)
  if (!refresh && hit && hit.key === key && Date.now() - hit.at < 5 * 60_000) return hit.info
  const info = (await inst.client.objectInfo()) as ObjectInfo
  catalogs.set(inst.connector.id, { key, at: Date.now(), info })
  setKnownClasses(new Set(Object.keys(info)))
  return info
}

/** The ComfyUI open on the page (this run), if any. */
let openOn: string | null = null

/** The ComfyUI an action means: the one asked for, the page's, else this PC's (Stitch's own first), else any. */
function pickInstance(connectorId?: string): Instance | undefined {
  const all = allInstances()
  if (connectorId) return all.find((i) => i.connector.id === connectorId)
  return (
    all.find((i) => i.connector.id === openOn && i.online) ??
    all.filter((i) => i.online && !i.connector.node).sort((a, b) => Number(!!b.connector.managed) - Number(!!a.connector.managed))[0] ??
    all.find((i) => i.online)
  )
}

function onlineInstance(connectorId?: string): Instance {
  const inst = pickInstance(connectorId)
  if (!inst) throw new Error(connectorId ? 'That ComfyUI isn’t set up in Stitch.' : 'No ComfyUI is running — start one (comfyui start, or the ComfyUI page’s Start button).')
  if (!inst.online) throw new Error(`${inst.connector.name} isn’t running — start it first.`)
  return inst
}

// ─── The frame ───────────────────────────────────────────────────────────────

/** Origins compared with localhost and 127.0.0.1 as one (the page embeds 127.0.0.1). */
export function loopbackOrigin(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.hostname === 'localhost' ? '127.0.0.1' : u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`
  } catch {
    return ''
  }
}

/** Is this a URL a ComfyUI Stitch knows serves (the only thing the page's iframe may show)? */
export function isComfyOrigin(url: string): boolean {
  const o = loopbackOrigin(url)
  return !!o && allInstances().some((i) => loopbackOrigin(i.connector.url) === o)
}

function canvasFrame(connectorId: string): { frame: WebFrameMain; inst: Instance } {
  const inst = allInstances().find((i) => i.connector.id === connectorId)
  if (!inst) throw new Error('That ComfyUI isn’t set up in Stitch.')
  const win = appWindow()
  if (!win) throw new Error('The Stitch window isn’t open.')
  const want = loopbackOrigin(inst.connector.url)
  const main = win.webContents.mainFrame
  const frame = main.framesInSubtree.find((f) => f !== main && !f.isDestroyed() && loopbackOrigin(f.url) === want)
  if (!frame) throw new Error('The ComfyUI page isn’t open on this ComfyUI — open it first (navigate to /comfyui).')
  return { frame, inst }
}

const MAX_JSON = 24 * 1024 * 1024

async function inFrame<T>(frame: WebFrameMain, code: string, timeoutMs = 20_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const out = await Promise.race([
    frame.executeJavaScript(code, true) as Promise<unknown>,
    new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('ComfyUI didn’t answer in time')), timeoutMs)))
  ]).finally(() => clearTimeout(timer))
  if (typeof out !== 'string' || out.length > MAX_JSON) throw new Error('ComfyUI gave an answer Stitch can’t read')
  const parsed = JSON.parse(out) as T & { error?: unknown }
  if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') throw new Error(parsed.error.slice(0, 2000))
  return parsed
}

const APP = 'const app = (window.comfyAPI && window.comfyAPI.app && window.comfyAPI.app.app) || window.app; const api = window.comfyAPI && window.comfyAPI.api && window.comfyAPI.api.api;'
const READY = `${APP} if (!app || !app.graph) return JSON.stringify({ ready: false });`

const READ_JS = `(async () => { ${READY}
  const p = await app.graphToPrompt()
  let name = null
  try { const w = app.extensionManager && app.extensionManager.workflow && app.extensionManager.workflow.activeWorkflow; name = (w && (w.filename || w.path)) || null } catch (e) {}
  return JSON.stringify({ ready: true, name, graph: p.output || {}, ui: p.workflow || null, clientId: (api && api.clientId) || null })
})()`

const loadJs = (x: { graph?: ApiGraph; ui?: unknown; name?: string }): string => `(async (x) => { ${READY}
  if (x.ui) await app.loadGraphData(x.ui, true, true, x.name || null)
  else await app.loadApiJson(x.graph, x.name || 'Stitch workflow')
  return JSON.stringify({ ready: true })
})(${JSON.stringify(x)})`

const RUN_JS = `(async () => { ${READY}
  if (!api) return JSON.stringify({ error: 'ComfyUI is still loading' })
  const p = await app.graphToPrompt()
  if (!p.output || !Object.keys(p.output).length) return JSON.stringify({ error: 'The canvas is empty.' })
  try {
    const res = await api.queuePrompt(0, p)
    const errs = res && res.node_errors && Object.keys(res.node_errors).length ? res.node_errors : null
    return JSON.stringify({ ready: true, promptId: res && res.prompt_id, number: res && res.number, errors: errs })
  } catch (e) {
    const r = e && e.response
    const msg = r && r.error ? String(r.error.message || r.error.type) + (r.node_errors ? ' — ' + JSON.stringify(r.node_errors).slice(0, 1500) : '') : String((e && e.message) || e)
    return JSON.stringify({ error: msg })
  }
})()`

const editJs = (ops: CanvasOp[]): string => `(async (ops) => { ${READY}
  const LG = window.LiteGraph
  if (!LG) return JSON.stringify({ error: 'ComfyUI is still loading' })
  const g = (app.canvas && app.canvas.graph) || app.graph
  const alias = {}
  const all = () => g.nodes || g._nodes || []
  const get = (ref) => { const id = alias[ref] || String(ref); const n = g.getNodeById(Number(id)) || g.getNodeById(id); if (!n) throw new Error('no node ' + ref + ' on the canvas'); return n }
  const setValue = (n, name, value) => {
    const w = (n.widgets || []).find((x) => x.name === name)
    if (!w) throw new Error(n.type + ' #' + n.id + ' has no setting "' + name + '"' + ((n.widgets || []).length ? ' (its settings: ' + n.widgets.map((x) => x.name).join(', ') + ')' : ''))
    w.value = value
    try { if (w.callback) w.callback(value, app.canvas, n) } catch (e) {}
  }
  const slotIn = (n, name) => { const i = typeof name === 'number' ? name : n.findInputSlot(name); if (i < 0) throw new Error(n.type + ' #' + n.id + ' has no input "' + name + '"'); return i }
  let x = 0, y = Infinity
  for (const n of all()) { x = Math.max(x, n.pos[0] + ((n.size && n.size[0]) || 220)); y = Math.min(y, n.pos[1]) }
  if (!Number.isFinite(y)) y = 0
  const results = []
  for (const op of ops) {
    try {
      if (op.op === 'set') { setValue(get(op.node), op.input, op.value); results.push({ ok: true }) }
      else if (op.op === 'add') {
        const n = LG.createNode(op.class)
        if (!n) throw new Error('ComfyUI has no node class ' + op.class)
        n.pos = Array.isArray(op.pos) ? op.pos : [x + 60, y]
        y += ((n.size && n.size[1]) || 120) + 40
        g.add(n)
        if (op.title) n.title = String(op.title)
        if (op.id) alias[op.id] = String(n.id)
        for (const [k, v] of Object.entries(op.inputs || {})) {
          if (Array.isArray(v) && v.length === 2 && typeof v[1] === 'number') get(String(v[0])).connect(v[1], n, slotIn(n, k))
          else setValue(n, k, v)
        }
        results.push(Object.assign({ ok: true, id: String(n.id) }, op.id ? { ref: op.id } : {}))
      } else if (op.op === 'connect') {
        const a = get(op.from), b = get(op.to)
        if (!a.connect(op.output || 0, b, slotIn(b, op.input))) throw new Error('ComfyUI refused the link (do the types match?)')
        results.push({ ok: true })
      } else if (op.op === 'disconnect') { const b = get(op.node); b.disconnectInput(slotIn(b, op.input)); results.push({ ok: true }) }
      else if (op.op === 'remove') { g.remove(get(op.node)); results.push({ ok: true }) }
      else if (op.op === 'title') { get(op.node).title = String(op.title); results.push({ ok: true }) }
      else throw new Error('unknown op ' + op.op)
    } catch (e) { results.push({ error: String((e && e.message) || e) }) }
  }
  try { if (g.setDirtyCanvas) g.setDirtyCanvas(true, true); if (app.canvas && app.canvas.setDirty) app.canvas.setDirty(true, true) } catch (e) {}
  try { const w = app.extensionManager && app.extensionManager.workflow && app.extensionManager.workflow.activeWorkflow; if (w && w.changeTracker) w.changeTracker.checkState() } catch (e) {}
  return JSON.stringify({ ready: true, results })
})(${JSON.stringify(ops)})`

export async function readCanvas(connectorId: string): Promise<CanvasRead> {
  const { frame, inst } = canvasFrame(connectorId)
  const r = await inFrame<CanvasRead>(frame, READ_JS)
  if (!r.ready) return { ready: false }
  const graph = r.graph && typeof r.graph === 'object' && !Array.isArray(r.graph) ? r.graph : {}
  if (typeof r.clientId === 'string' && r.clientId && r.clientId.length < 200) noteClient(r.clientId, inst.connector.id)
  const name = typeof r.name === 'string' ? r.name.replace(/\.json$/i, '').slice(0, 200) : undefined
  if (name) names.set(inst.connector.id, name)
  return { ready: true, ...(name ? { name } : {}), graph, ui: r.ui ?? undefined, ...(typeof r.clientId === 'string' ? { clientId: r.clientId } : {}) }
}

// ─── Canvas runs → the library ───────────────────────────────────────────────

interface CanvasState {
  /** The canvas's ComfyUI client ids (runs it queued carry them) → instance + when seen. */
  clients: Record<string, { connectorId: string; at: number }>
  /** Prompt ids already handled (their files are in the library). */
  adopted: string[]
}
const statePath = (): string => join(dataDir(), 'comfy-canvas.json')
let state: CanvasState | null = null
function loadState(): CanvasState {
  if (state) return state
  try {
    if (existsSync(statePath())) {
      const s = JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<CanvasState>
      state = { clients: s.clients && typeof s.clients === 'object' ? s.clients : {}, adopted: Array.isArray(s.adopted) ? s.adopted.slice(-500) : [] }
      return state
    }
  } catch {
    /* start over */
  }
  state = { clients: {}, adopted: [] }
  return state
}
function saveState(): void {
  const s = loadState()
  const week = Date.now() - 7 * 86_400_000
  for (const [k, v] of Object.entries(s.clients)) if (v.at < week) delete s.clients[k]
  s.adopted = s.adopted.slice(-500)
  try {
    writeFileSync(statePath(), JSON.stringify(s))
  } catch (err) {
    console.warn('[comfy] canvas state not saved', err)
  }
}
function noteClient(clientId: string, connectorId: string): void {
  const s = loadState()
  const had = s.clients[clientId]
  s.clients[clientId] = { connectorId, at: Date.now() }
  if (!had || Date.now() - had.at > 3600_000) saveState()
}

/** The canvas's workflow name per instance (names the files it makes). */
const names = new Map<string, string>()
const adopting = new Set<string>()
const timers = new Map<string, NodeJS.Timeout>()
const watched = new WeakSet<Instance>()

type HistoryEntry = { prompt?: unknown[]; outputs?: Record<string, Record<string, unknown>>; status?: { completed?: boolean; status_str?: string } }
const base = (inst: Instance): string => inst.connector.url.replace(/\/+$/, '')

/** Finished canvas runs on this ComfyUI whose files aren't in the library yet: bring them in, drop ComfyUI's copies. */
async function adoptRuns(inst: Instance): Promise<void> {
  if (!inst.online || adopting.has(inst.connector.id)) return
  const s = loadState()
  const clients = new Set(Object.entries(s.clients).filter(([, v]) => v.connectorId === inst.connector.id).map(([k]) => k))
  if (!clients.size) return
  adopting.add(inst.connector.id)
  try {
    const res = await fetch(`${base(inst)}/history?max_items=24`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return
    const hist = (await res.json()) as Record<string, HistoryEntry>
    for (const [promptId, entry] of Object.entries(hist)) {
      if (s.adopted.includes(promptId)) continue
      // Only what the canvas queued (its client id) — never other clients' runs, never Stitch's own jobs.
      const extra = (entry.prompt?.[3] ?? {}) as { client_id?: unknown }
      if (typeof extra.client_id !== 'string' || !clients.has(extra.client_id)) continue
      if (entry.status?.status_str === 'error') {
        s.adopted.push(promptId)
        saveState()
        continue
      }
      if (!entry.status?.completed) continue
      s.adopted.push(promptId)
      saveState()
      const graph = entry.prompt?.[2]
      const prompt = isApiGraph(graph) ? analyzeWorkflow(graph).bindings.find((b) => b.key === 'prompt')?.default : undefined
      const assets: Asset[] = []
      for (const out of Object.values(entry.outputs ?? {})) {
        for (const key of ['images', 'gifs', 'videos', 'audio', 'video']) {
          const arr = out?.[key]
          if (!Array.isArray(arr)) continue
          for (const f of arr as { filename?: string; subfolder?: string; type?: string }[]) {
            if (!f?.filename || f.type !== 'output') continue
            const kind = kindForPath(f.filename)
            if (!kind) continue
            try {
              const file = { filename: f.filename, subfolder: f.subfolder ?? '', type: 'output' }
              const bytes = await inst.client.download(file)
              const saved = await saveBytes(bytes, kind, extname(f.filename), {
                name: names.get(inst.connector.id) || 'ComfyUI',
                source: 'generated',
                ...(typeof prompt === 'string' && prompt ? { prompt: prompt.slice(0, 4000) } : {}),
                recipeId: 'comfyui',
                params: { comfyPromptId: promptId, connectorId: inst.connector.id },
                origin: { type: 'comfyui', id: inst.connector.id }
              })
              const ref = copyRef(file, bytes)
              const left = ref ? await dropCopy(ref, { node: inst.connector.node?.node, argv: inst.argv }).catch(() => undefined) : undefined
              const description = describeRender({ ...saved, recipeName: `a ComfyUI workflow (“${names.get(inst.connector.id) || 'untitled'}”)` })
              assets.push(db('assets').put({ ...saved, ...(description ? { description } : {}), ...(left ? { comfyCopy: left } : {}) }))
            } catch (err) {
              console.warn('[comfy] canvas output not brought in', f.filename, err)
            }
          }
        }
      }
      if (assets.length) emit('comfy:canvasAdopted', { connectorId: inst.connector.id, promptId, assetIds: assets.map((a) => a.id) })
    }
  } catch (err) {
    console.warn('[comfy] canvas runs not read', err)
  } finally {
    adopting.delete(inst.connector.id)
  }
}

function scheduleAdopt(inst: Instance, ms = 1200): void {
  clearTimeout(timers.get(inst.connector.id))
  timers.set(inst.connector.id, setTimeout(() => void adoptRuns(inst), ms))
}

/** Listen to a ComfyUI's queue (its `status` broadcasts reach every client): a run finishing → bring it in. */
function watch(inst: Instance): void {
  if (watched.has(inst)) return
  watched.add(inst)
  inst.client.on('message', (msg: { type?: string }) => {
    if (msg?.type === 'status') scheduleAdopt(inst)
  })
}

/** The page opened (or closed) a canvas: learn its client id once ComfyUI's frontend is up, catch up on its runs. */
async function canvasOpened(connectorId: string | null): Promise<void> {
  openOn = connectorId
  if (!connectorId) return
  const inst = allInstances().find((i) => i.connector.id === connectorId)
  if (!inst) return
  watch(inst)
  for (let i = 0; i < 90 && openOn === connectorId; i++) {
    try {
      const { frame } = canvasFrame(connectorId)
      const id = (await frame.executeJavaScript('(window.comfyAPI && window.comfyAPI.api && window.comfyAPI.api.api && window.comfyAPI.api.api.clientId) || null', false)) as unknown
      if (typeof id === 'string' && id && id.length < 200) {
        noteClient(id, connectorId)
        scheduleAdopt(inst, 200)
        return
      }
    } catch {
      /* not there yet */
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
}

// ─── Saving ──────────────────────────────────────────────────────────────────

export async function saveWorkflow(input: { id?: string; name: string; description?: string; graph: ApiGraph; ui?: unknown; connectorId?: string }): Promise<{ doc: ComfyWorkflowDoc; issues: WorkflowIssue[] }> {
  if (!isApiGraph(input.graph)) throw new Error('That isn’t a ComfyUI workflow (API format) — or the canvas is empty.')
  const name = String(input.name ?? '').trim().slice(0, 80)
  if (!name) throw new Error('Name the workflow.')
  const inst = pickInstance(input.connectorId)
  const info = inst?.online ? await nodeCatalog(inst).catch(() => undefined) : undefined
  const a = analyzeWorkflow(input.graph, info)
  if (!a.outputs.length) throw new Error('Nothing in this workflow saves a result — add Save Image, Save Video or Save Audio first.')
  const issues = info ? validateWorkflow(input.graph, info).issues : []
  const col = db('comfyWorkflows')
  const had = input.id ? col.get(input.id) : undefined
  const now = Date.now()
  const doc: ComfyWorkflowDoc = {
    id: had?.id ?? `${slugify(name).slice(0, 32) || 'workflow'}-${nanoid(4)}`,
    name,
    ...(input.description?.trim() ? { description: input.description.trim().slice(0, 400) } : {}),
    kind: a.kind,
    mode: a.mode,
    graph: input.graph,
    ...(input.ui !== undefined && input.ui !== null ? { ui: input.ui } : had?.ui !== undefined ? { ui: had.ui } : {}),
    bindings: a.bindings,
    ...(a.area ? { area: a.area } : {}),
    classes: a.classes,
    requires: a.requires,
    ...(a.promptFormat ? { promptFormat: a.promptFormat } : {}),
    refSyntax: a.refSyntax,
    ...(inst ? { connectorId: inst.connector.id } : {}),
    createdAt: had?.createdAt ?? now,
    updatedAt: now
  }
  col.put(doc)
  emit('models:changed', null)
  return { doc, issues }
}

// ─── Channels ────────────────────────────────────────────────────────────────

export function registerCanvas(): void {
  handle('comfy:nodes', async (q) => {
    const inst = onlineInstance(q.connectorId)
    const info = await nodeCatalog(inst, q.refresh === true)
    const total = Object.keys(info).length
    if (q.classes?.length) {
      const wanted = [...new Set(q.classes.map((c) => String(c).trim()).filter(Boolean))].slice(0, 20)
      return { connectorId: inst.connector.id, total, nodes: wanted.filter((c) => info[c]).map((c) => compactNode(c, info[c])), missing: wanted.filter((c) => !info[c]) }
    }
    const hits = searchNodes(info, q)
    return { connectorId: inst.connector.id, total, nodes: hits.map((c) => compactNode(c, info[c], { brief: true })) }
  })
  handle('comfy:validateWorkflow', async (graph, connectorId) => {
    const inst = pickInstance(connectorId)
    const info = inst?.online ? await nodeCatalog(inst).catch(() => undefined) : undefined
    const analysis = isApiGraph(graph) ? analyzeWorkflow(graph, info) : undefined
    if (!info || !inst) return { checked: false, issues: [], missingClasses: [], analysis }
    return { checked: true, connectorId: inst.connector.id, ...validateWorkflow(graph, info), analysis }
  })
  handle('comfy:saveWorkflow', (input) => saveWorkflow(input))
  handle('comfy:canvasRead', (connectorId) => readCanvas(connectorId))
  handle('comfy:canvasLoad', async (connectorId, input) => {
    const { frame } = canvasFrame(connectorId)
    if (!input.ui && !isApiGraph(input.graph)) throw new Error('Nothing to load: a workflow in API format (graph) or a saved one.')
    const r = await inFrame<{ ready: boolean }>(frame, loadJs({ graph: input.graph, ui: input.ui, name: input.name?.slice(0, 120) }), 30_000)
    if (!r.ready) throw new Error('ComfyUI is still loading — try again in a moment.')
    if (input.name) names.set(connectorId, input.name)
    return { loaded: true }
  })
  handle('comfy:canvasEdit', async (connectorId, ops) => {
    if (!Array.isArray(ops) || !ops.length) throw new Error('No changes given.')
    const { frame } = canvasFrame(connectorId)
    const r = await inFrame<{ ready: boolean; results?: unknown[] }>(frame, editJs(ops.slice(0, 200)))
    if (!r.ready) throw new Error('ComfyUI is still loading — try again in a moment.')
    return { results: Array.isArray(r.results) ? r.results.slice(0, 200) : [] }
  })
  handle('comfy:canvasRun', async (connectorId) => {
    const { frame, inst } = canvasFrame(connectorId)
    watch(inst)
    // A Radeon that shares the PC's memory: its ComfyUI takes the card's own memory up front, like before any render.
    await holdCard(inst.connector)
    const r = await inFrame<{ ready?: boolean; promptId?: string; number?: number; errors?: unknown }>(frame, RUN_JS, 60_000)
    if (r.ready === false) throw new Error('ComfyUI is still loading — try again in a moment.')
    if (!r.promptId) throw new Error(r.errors ? `ComfyUI refused it: ${JSON.stringify(r.errors).slice(0, 1500)}` : 'ComfyUI didn’t queue it.')
    void readCanvas(connectorId).catch(() => {})
    return { promptId: String(r.promptId), ...(typeof r.number === 'number' ? { number: r.number } : {}) }
  })
  handle('comfy:canvasOpen', (connectorId) => {
    void canvasOpened(connectorId)
  })
  handle('comfy:canvasRun:status', async (connectorId, promptId) => {
    const inst = onlineInstance(connectorId)
    await adoptRuns(inst)
    const res = await fetch(`${base(inst)}/history/${encodeURIComponent(promptId)}`, { signal: AbortSignal.timeout(8000) }).catch(() => undefined)
    const entry = res?.ok ? ((await res.json()) as Record<string, HistoryEntry>)[promptId] : undefined
    const assetIds = db('assets').list().filter((a) => a.params?.comfyPromptId === promptId).map((a) => a.id)
    const status: 'queued' | 'done' | 'error' | 'unknown' = entry?.status?.status_str === 'error' ? 'error' : entry?.status?.completed ? 'done' : entry ? 'queued' : 'unknown'
    if (status !== 'unknown') return { status, assetIds }
    const queue = await inst.client.queue().catch(() => undefined)
    const waiting = !!queue && [...queue.queue_running, ...queue.queue_pending].some((q) => Array.isArray(q) && q[1] === promptId)
    return { status: waiting ? ('queued' as const) : ('unknown' as const), assetIds }
  })
}
