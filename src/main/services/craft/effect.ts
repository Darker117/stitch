// EffectCraft sessions: the engine behind the Studio's Effects tab (ArtCraft's open-source After Effects). One headless
// engine (`effectcraft-cli mcp`) per timeline open in that tab, a few at a time, closed after a while unused. Each
// timeline has its own motion project, `<userData>/craft/motion/<timelineId>.ecproj`, with a first composition the
// size and rate of the timeline. Edits are engine commands (`command_run`) or its MCP tools (`set_property`,
// `add_keyframe`, `add_effect`, `run_script`… as `tool:<name>` steps); the project is saved after each. Frames come from
// `render_preview`; renders go through its render queue (ProRes 4444 / WebM with alpha by default) into the library and
// can land on the Edit tab's timeline above the picture (`filmRun` → `timeline.placeAssets`).
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { MotionComp, MotionDoc, MotionEffectInfo, MotionItem, MotionLayer, MotionLayerTree, MotionRenderOptions, MotionRenderProgress, FilmRunResult, FilmStep } from '@shared/craft'
import type { ID } from '@shared/types'
import { emit } from '../../ipc'
import { db } from '../../store'
import { newAssetPath, registerAsset } from '../assets'
import { craftBin, craftEnv, craftHome } from './bin'
import { filmRun } from './film'
import { McpClient, resultImage, resultJson, type McpToolResult } from './mcp'

const MAX_SESSIONS = 2
const IDLE_MS = 15 * 60_000
const motionDir = (): string => join(craftHome(), 'motion')
export const motionPath = (timelineId: ID): string => join(motionDir(), `${timelineId.replace(/[^\w-]/g, '_')}.ecproj`)

interface Session {
  timelineId: ID
  client: McpClient
  project: string
  rev: number
  doc?: MotionDoc
  chain: Promise<unknown>
  lastUse: number
  saveTimer?: NodeJS.Timeout
  framing?: boolean
  frameNext?: { seconds: number; maxSide: number; comp?: number; transparent: boolean; waiters: ((b: Buffer | undefined) => void)[] }
  rendering?: boolean
}

const sessions = new Map<ID, Session>()
const opening = new Map<ID, Promise<Session>>()

function serial<T>(s: Session, fn: () => Promise<T>): Promise<T> {
  const next = s.chain.then(fn, fn)
  s.chain = next.catch(() => undefined)
  s.lastUse = Date.now()
  return next
}

const text = (r: McpToolResult): string => r.content.find((c) => c.type === 'text')?.text ?? ''

async function tool<T = unknown>(s: Session, name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
  const r = await s.client.call(name, args, { timeoutMs })
  if (r.isError) throw new Error(text(r) || `${name} failed`)
  return resultJson<T>(r) as T
}

const command = <T = unknown>(s: Session, id: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> => tool<T>(s, 'command_run', { id, params }, timeoutMs)

// ─── Opening ─────────────────────────────────────────────────────────────────

async function session(timelineId: ID): Promise<Session> {
  const have = sessions.get(timelineId)
  if (have?.client.alive) {
    have.lastUse = Date.now()
    return have
  }
  const going = opening.get(timelineId)
  if (going) return going
  const p = (async () => {
    const tl = db('timelines').get(timelineId)
    if (!tl) throw new Error('That timeline is gone.')
    const bin = craftBin('effectcraft')
    if (!bin) throw new Error('EffectCraft isn’t installed — reinstall Stitch, or build it with npm run craft.')
    while (sessions.size >= MAX_SESSIONS) {
      const old = [...sessions.values()].sort((a, b) => a.lastUse - b.lastUse)[0]
      await closeMotion(old.timelineId)
    }
    mkdirSync(motionDir(), { recursive: true })
    const project = motionPath(timelineId)
    const client = new McpClient(bin.exe, ['mcp'], craftEnv('effectcraft'), motionDir())
    const s: Session = { timelineId, client, project, rev: 0, chain: Promise.resolve(), lastUse: Date.now() }
    client.onExit = () => {
      if (sessions.get(timelineId) === s) sessions.delete(timelineId)
      emit('motion:changed', { timelineId, closed: true })
    }
    await client.init('stitch')
    sessions.set(timelineId, s)
    await serial(s, async () => {
      if (existsSync(project)) {
        const proj = await tool<{ activeComp?: number | null; items?: { id: number; type: string }[] }>(s, 'open_project', { path: project })
        // A project reopens with no comp open: the first one opens, as After Effects shows the last one used.
        const first = proj?.items?.find((i) => i.type === 'Composition')
        if ((proj?.activeComp ?? null) === null && first) await command(s, 'comp.open', { comp: first.id }).catch(() => undefined)
      } else {
        await tool(s, 'open_project', { new: true })
        // The first composition matches the timeline it's for.
        await command(s, 'comp.new', { name: 'Comp 1', width: tl.width, height: tl.height, frameRate: tl.fps, duration: 5 })
        await tool(s, 'save_project', { path: project })
      }
    })
    await refresh(s)
    return s
  })()
  opening.set(timelineId, p)
  try {
    return await p
  } finally {
    opening.delete(timelineId)
  }
}

export async function openMotion(timelineId: ID): Promise<MotionDoc> {
  const s = await session(timelineId)
  return s.doc ?? refresh(s)
}

export const motionDoc = openMotion

// ─── The document ────────────────────────────────────────────────────────────

async function refresh(s: Session): Promise<MotionDoc> {
  return serial(s, async () => {
    const proj = (await tool<Record<string, unknown>>(s, 'get_project')) ?? {}
    const active = typeof proj.activeComp === 'number' ? proj.activeComp : null
    const comp = active !== null ? await tool<Record<string, unknown>>(s, 'get_comp', { comp: active }).catch(() => null) : null
    s.rev++
    s.doc = {
      timelineId: s.timelineId,
      rev: s.rev,
      items: ((proj.items ?? []) as Record<string, unknown>[]).map(
        (i): MotionItem => ({
          id: Number(i.id),
          name: String(i.name ?? ''),
          type: String(i.type ?? ''),
          size: Array.isArray(i.size) ? (i.size as [number, number]) : undefined,
          duration: typeof i.duration === 'number' ? i.duration : undefined,
          fps: typeof i.frameRate === 'number' ? i.frameRate : undefined,
          layers: typeof i.layers === 'number' ? i.layers : undefined,
          parent: typeof i.parent === 'number' ? i.parent : null
        })
      ),
      activeComp: active,
      comp: comp ? normalizeComp(comp) : null,
      time: Number(proj.time ?? 0),
      selected: Array.isArray(proj.selectedLayers) ? (proj.selectedLayers as number[]) : [],
      undo: Array.isArray(proj.undo) ? (proj.undo as string[]) : []
    }
    return s.doc
  })
}

function normalizeComp(c: Record<string, unknown>): MotionComp {
  return {
    id: Number(c.id),
    name: String(c.name ?? ''),
    width: Number(c.width ?? 1920),
    height: Number(c.height ?? 1080),
    fps: Number(c.frameRate ?? 24),
    duration: Number(c.duration ?? 0),
    workArea: Array.isArray(c.workArea) ? (c.workArea as [number, number]) : [0, Number(c.duration ?? 0)],
    background: Array.isArray(c.background) ? (c.background as number[]) : [0, 0, 0],
    layers: ((c.layers ?? []) as Record<string, unknown>[]).map(
      (l): MotionLayer => ({
        id: Number(l.id),
        index: Number(l.index),
        name: String(l.name ?? ''),
        type: String(l.type ?? ''),
        label: typeof l.label === 'string' ? l.label : undefined,
        in: Number(l.in ?? 0),
        out: Number(l.out ?? 0),
        start: Number(l.start ?? 0),
        stretch: Number(l.stretch ?? 100),
        blendMode: String(l.blendMode ?? 'Normal'),
        parent: typeof l.parent === 'number' ? l.parent : null,
        trackMatte: l.trackMatte ?? null,
        switches: (l.switches ?? {}) as Record<string, boolean | string>
      })
    )
  }
}

// ─── Editing ─────────────────────────────────────────────────────────────────

/**
 * Steps in order: engine commands (`comp.new`, `layer.newText`, `prop.set`…) or MCP tools as `tool:<name>`
 * (`tool:set_property` { layer, path, value, time? }, `tool:add_keyframe`, `tool:add_effect`, `tool:run_script`,
 * `tool:undo`, `tool:redo`, `tool:batch`…). A failing step is reported and the rest go on; the project is saved after.
 */
export async function motionRun(timelineId: ID, steps: FilmStep[]): Promise<{ results: unknown[]; errors: { id: string; error: string }[]; doc: MotionDoc }> {
  const s = await session(timelineId)
  const results: unknown[] = []
  const errors: { id: string; error: string }[] = []
  await serial(s, async () => {
    for (const st of steps) {
      try {
        results.push(st.id.startsWith('tool:') ? await tool(s, st.id.slice(5), st.params ?? {}, 120_000) : await command(s, st.id, st.params ?? {}))
      } catch (err) {
        results.push(undefined)
        errors.push({ id: st.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
  })
  const doc = await refresh(s)
  scheduleSave(s)
  emit('motion:changed', { timelineId, rev: doc.rev })
  return { results, errors, doc }
}

function scheduleSave(s: Session): void {
  if (s.saveTimer) clearTimeout(s.saveTimer)
  s.saveTimer = setTimeout(() => {
    s.saveTimer = undefined
    void serial(s, () => tool(s, 'save_project', { path: s.project })).catch((err) => console.warn('[craft] could not save the motion project', err))
  }, 800)
}

/** A layer's property tree at `time` (comp seconds; default the engine's current time). */
export async function motionLayer(timelineId: ID, layer: number, opts: { comp?: number; time?: number } = {}): Promise<MotionLayerTree> {
  const s = await session(timelineId)
  return serial(s, async () => {
    const r = await tool<Record<string, unknown>>(s, 'get_layer', { layer, ...(opts.comp !== undefined ? { comp: opts.comp } : {}), ...(opts.time !== undefined ? { time: opts.time } : {}) })
    return { id: Number(r.id), name: String(r.name ?? ''), type: typeof r.type === 'string' ? r.type : undefined, properties: (r.properties ?? { path: '', name: '', children: [] }) as MotionLayerTree['properties'] }
  })
}

// ─── Frames ──────────────────────────────────────────────────────────────────

/** A comp frame as PNG; a newer ask replaces the one waiting (scrubbing never queues stale frames). */
export async function motionFrame(timelineId: ID, seconds: number, maxSide = 960, opts: { comp?: number; transparent?: boolean } = {}): Promise<Buffer | undefined> {
  const s = await session(timelineId)
  const ask = (w: { seconds: number; maxSide: number; comp?: number; transparent: boolean }): Promise<Buffer | undefined> =>
    serial(s, async () => resultImage(await s.client.call('render_preview', { time: w.seconds, max_side: w.maxSide, ...(w.comp !== undefined ? { comp: w.comp } : {}), ...(w.transparent ? { transparent: true } : {}) }, { timeoutMs: 30_000 })))
  const want = { seconds, maxSide, comp: opts.comp, transparent: !!opts.transparent }
  if (s.framing) {
    return new Promise((resolve) => {
      if (s.frameNext) Object.assign(s.frameNext, want, { waiters: [...s.frameNext.waiters, resolve] })
      else s.frameNext = { ...want, waiters: [resolve] }
    })
  }
  s.framing = true
  try {
    let out = await ask(want)
    while (s.frameNext) {
      const next = s.frameNext
      s.frameNext = undefined
      out = await ask(next)
      for (const w of next.waiters) w(out)
    }
    return out
  } finally {
    s.framing = false
  }
}

// ─── Catalogue ───────────────────────────────────────────────────────────────

let effects: MotionEffectInfo[] | undefined

export async function motionEffects(timelineId: ID): Promise<MotionEffectInfo[]> {
  if (effects) return effects
  const s = await session(timelineId)
  const list = await serial(s, () => tool<Record<string, unknown>[]>(s, 'list_effects', {}))
  effects = (Array.isArray(list) ? list : []).map((e) => ({
    id: String(e.id),
    name: String(e.name ?? e.id),
    category: String(e.category ?? 'Other'),
    gpu: !!e.gpu,
    float: !!e.float,
    params: Array.isArray(e.params) ? (e.params as MotionEffectInfo['params']) : undefined
  }))
  return effects
}

export function forgetMotionCatalogue(): void {
  effects = undefined
}

// ─── Render ──────────────────────────────────────────────────────────────────

const FORMAT: Record<NonNullable<MotionRenderOptions['format']>, { format: string; ext: string; alpha: boolean }> = {
  prores: { format: 'prores', ext: 'mov', alpha: true },
  webm: { format: 'webm', ext: 'webm', alpha: true },
  h264: { format: 'h264', ext: 'mp4', alpha: false },
  hevc: { format: 'hevc', ext: 'mp4', alpha: false },
  gif: { format: 'gif', ext: 'gif', alpha: false }
}

/**
 * Render a composition through the engine's render queue into the library (ProRes 4444 with alpha by default — what an
 * editor keys over the picture), then — `place` — onto the Edit tab's timeline above the picture at `at`.
 */
export async function motionRender(timelineId: ID, opts: MotionRenderOptions = {}): Promise<{ assetId: ID; placed?: FilmRunResult }> {
  const s = await session(timelineId)
  if (s.rendering) throw new Error('This timeline’s motion project is already rendering.')
  const f = FORMAT[opts.format ?? 'prores']
  const doc = s.doc ?? (await refresh(s))
  const comp = opts.comp ?? doc.activeComp ?? undefined
  const compInfo = doc.items.find((i) => i.id === comp)
  const name = opts.name ?? compInfo?.name ?? 'Motion'
  const { id, path } = newAssetPath('video', f.ext, name)
  const progress = (p: Partial<MotionRenderProgress>): void => emit('motion:render', { timelineId, state: 'running', done: 0, total: 0, ...p })
  s.rendering = true
  progress({})
  try {
    await serial(s, async () => {
      // A clean queue: earlier items (from an earlier render) aren't rendered again.
      const q = await command<{ items?: { id: number }[] }>(s, 'renderQueue.list', {}).catch(() => ({ items: [] }))
      for (const it of q?.items ?? []) await command(s, 'renderQueue.remove', { item: it.id }).catch(() => undefined)
      const alpha = opts.alpha ?? f.alpha
      await command(s, 'renderQueue.add', { ...(comp !== undefined ? { comp } : {}), format: f.format, output: path, ...(alpha && f.alpha ? { channels: 'rgba' } : {}), ...(f.format === 'prores' ? { proresProfile: alpha ? '4444' : 'hq' } : {}) })
      await command(s, 'renderQueue.render', { wait: true }, 6 * 3600_000)
    })
    if (!existsSync(path) || statSync(path).size === 0) throw new Error('EffectCraft didn’t write the file.')
    const asset = await registerAsset(id, path, 'video', { name, origin: { type: 'timeline', id: timelineId }, params: { renderedBy: 'effectcraft', motionComp: comp, alpha: opts.alpha ?? f.alpha } })
    progress({ state: 'done', assetId: asset.id, done: 1, total: 1 })
    let placed: FilmRunResult | undefined
    if (opts.place) {
      // Above everything already on the picture tracks at that time: a free video track, else a new one.
      placed = await filmRun(timelineId, [{ id: 'timeline.placeAssets', params: { assets: [asset.id], track: 'new', seconds: opts.at ?? 0, audio: false } }])
    }
    return { assetId: asset.id, placed }
  } catch (err) {
    progress({ state: 'error', error: err instanceof Error ? err.message : String(err) })
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      // still open
    }
    throw err
  } finally {
    s.rendering = false
  }
}

// ─── Closing ─────────────────────────────────────────────────────────────────

export async function closeMotion(timelineId: ID): Promise<void> {
  const s = sessions.get(timelineId)
  if (!s) return
  sessions.delete(timelineId)
  if (s.saveTimer) {
    clearTimeout(s.saveTimer)
    await serial(s, () => tool(s, 'save_project', { path: s.project })).catch(() => undefined)
  }
  s.client.close()
}

export async function closeAllMotion(): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => closeMotion(id)))
}

setInterval(() => {
  const now = Date.now()
  for (const s of sessions.values()) if (now - s.lastUse > IDLE_MS && !s.rendering) void closeMotion(s.timelineId)
}, 60_000).unref()
