// FilmCraft sessions: the engine behind the Studio's Edit tab. One headless engine (`filmcraft-cli mcp --project …`) per
// timeline open in the editor, at most a few at a time, closed after a while unused. A timeline's FilmCraft project lives
// in `<userData>/craft/projects/<timelineId>.fcproj`; the first time it opens, the project is built from the Stitch
// timeline (its media imported, clips placed, titles made). From then the project is the truth: every edit is an engine
// command (undoable there), the project is saved after it, and the Stitch timeline document becomes its mirror (tracks,
// clips with their library assets, titles) so the rest of Stitch — the Director, assets usage, the phone — keeps working.
// Edits other parts of Stitch make to that document (the Director landing a shot, Extend placing a clip) are taken into the
// project (`adoptExternal`). Preview frames come from the engine (`render_frame`, PNG); exports run in it (pure Rust
// codecs) and land in the library.
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fromTicks, parseEngineValue, toTicks, type FilmCaptionTrack, type FilmClip, type FilmCommand, type FilmDoc, type FilmEffect, type FilmEffectInfo, type FilmExportOptions, type FilmExportProgress, type FilmItem, type FilmKeys, type FilmRunResult, type FilmStep, type FilmTrack } from '@shared/craft'
import type { Asset, ID, Timeline, TimelineClip, TimelineTrack } from '@shared/types'
import { emit } from '../../ipc'
import { db, onPut } from '../../store'
import { newAssetPath, registerAsset } from '../assets'
import { craftBin, craftHome, dataDir, craftEnv } from './bin'
import { McpClient, resultImage, resultJson, type McpToolResult } from './mcp'

const MAX_SESSIONS = 3
const IDLE_MS = 15 * 60_000
const projectsDir = (): string => join(craftHome(), 'projects')
export const projectPath = (timelineId: ID): string => join(projectsDir(), `${timelineId.replace(/[^\w-]/g, '_')}.fcproj`)

interface Session {
  timelineId: ID
  client: McpClient
  project: string
  rev: number
  doc?: FilmDoc
  /** Commands run one at a time. */
  chain: Promise<unknown>
  lastUse: number
  saveTimer?: NodeJS.Timeout
  /** Item id → its file and library asset. */
  items: Map<number, { path?: string; assetId?: ID }>
  /** The engine's export job running for it (0 = starting, -1 = being stopped). */
  exportJob?: number
  /** A frame waiting behind the one rendering: newer asks replace it. */
  frameNext?: { seconds: number; maxSide: number; waiters: ((b: Buffer | undefined) => void)[] }
  framing?: boolean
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

/** Run one engine command; its result (JSON), or throw its error. */
async function command<T = unknown>(s: Session, id: string, params: Record<string, unknown> = {}): Promise<T> {
  const r = await s.client.call('command_run', { id, params })
  if (r.isError) throw new Error(text(r) || `${id} failed`)
  return resultJson<T>(r) as T
}

// ─── Opening ─────────────────────────────────────────────────────────────────

async function spawnSession(timelineId: ID, project: string, fresh: boolean): Promise<Session> {
  const bin = craftBin('filmcraft')
  if (!bin) throw new Error('FilmCraft isn’t installed — reinstall Stitch, or build it with npm run craft.')
  mkdirSync(projectsDir(), { recursive: true })
  const args = ['mcp', '--data-dir', dataDir('filmcraft'), ...(fresh ? [] : ['--project', project])]
  const client = new McpClient(bin.exe, args, craftEnv('filmcraft'), projectsDir())
  const s: Session = { timelineId, client, project, rev: 0, chain: Promise.resolve(), lastUse: Date.now(), items: new Map() }
  client.onExit = () => {
    if (sessions.get(timelineId) === s) sessions.delete(timelineId)
    emit('film:changed', { timelineId, closed: true })
  }
  await client.init('stitch')
  return s
}

/** Open a timeline in FilmCraft (building its project the first time) and return the engine's document of it. */
export async function openFilm(timelineId: ID): Promise<FilmDoc> {
  const s = await session(timelineId)
  return s.doc ?? (await refresh(s))
}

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
    const project = tl.craft?.project && existsSync(tl.craft.project) ? tl.craft.project : projectPath(timelineId)
    const fresh = !existsSync(project)
    // Room for it: the least recently used session goes.
    while (sessions.size >= MAX_SESSIONS) {
      const old = [...sessions.values()].sort((a, b) => a.lastUse - b.lastUse)[0]
      await closeFilm(old.timelineId)
    }
    const s = await spawnSession(timelineId, project, fresh)
    sessions.set(timelineId, s)
    if (fresh) {
      await serial(s, () => buildFrom(s, tl))
      await serial(s, () => command(s, 'file.saveAs', { path: project }))
    }
    await refresh(s)
    if (fresh) mirror(s, true)
    else {
      // What the timeline gained or lost while no session was open (a Director shot landing, a long scene placed,
      // timeline_edit, a phone's editor) goes into the project now — the next mirror rewrote the doc without it before.
      const now = db('timelines').get(timelineId)
      if (now) await adoptExternal(now).catch((err) => console.warn('[craft] could not take the timeline’s edits into its project', err))
    }
    return s
  })()
  opening.set(timelineId, p)
  try {
    return await p
  } finally {
    opening.delete(timelineId)
  }
}

/** A Stitch timeline as a FilmCraft sequence: its media imported, clips placed on V1… / A1…, text clips as titles. */
async function buildFrom(s: Session, tl: Timeline): Promise<void> {
  const videoTracks = tl.tracks.filter((t) => t.kind === 'video')
  const audioTracks = tl.tracks.filter((t) => t.kind === 'audio')
  const textTracks = tl.tracks.filter((t) => t.kind === 'text')
  await command(s, 'file.newSequence', { name: tl.name || 'Timeline', width: tl.width, height: tl.height, fps: tl.fps, video: Math.max(3, videoTracks.length + textTracks.length), audio: Math.max(3, audioTracks.length) })
  const assets = new Map<ID, Asset>()
  for (const c of tl.clips) {
    const a = c.assetId ? db('assets').get(c.assetId) : undefined
    if (a?.path && existsSync(a.path)) assets.set(a.id, a)
  }
  const itemOf = new Map<ID, number>()
  if (assets.size) {
    const list = [...assets.values()]
    const r = await s.client.call('media_import', { paths: list.map((a) => a.path) })
    const got = resultJson<{ items?: number[] }>(r)
    const ids = typeof got === 'object' && got?.items ? got.items : []
    list.forEach((a, i) => {
      if (ids[i] !== undefined) {
        itemOf.set(a.id, ids[i])
        s.items.set(ids[i], { path: a.path, assetId: a.id })
      }
    })
  }
  const map: Record<ID, number> = {}
  const place = async (c: TimelineClip, track: string, opts: { video: boolean; audio: boolean; audioTrack?: string }): Promise<void> => {
    const item = c.assetId ? itemOf.get(c.assetId) : undefined
    if (item === undefined) return
    const r = await command<{ clips?: number[] }>(s, 'timeline.place', { item, track, ...(opts.audioTrack ? { audioTrack: opts.audioTrack } : {}), seconds: c.start, sourceIn: toTicks(c.in), duration: toTicks(c.out - c.in), video: opts.video, audio: opts.audio, insert: false }).catch((err) => {
      console.warn('[craft] could not place a clip', err)
      return undefined
    })
    const clips = r?.clips ?? []
    if (clips[0] !== undefined) map[c.id] = clips[0]
    // Its sound at the clip's level (and fades), when it has any.
    const audioClip = opts.audio ? (opts.video ? clips[1] : clips[0]) : undefined
    if (audioClip !== undefined && c.volume !== 1 && c.volume > 0) await command(s, 'effects.setParam', { clip: audioClip, effect: 'volume', param: 'level', value: Math.max(-60, 20 * Math.log10(c.volume)) }).catch(() => undefined)
  }
  for (const [i, t] of videoTracks.entries()) {
    for (const c of tl.clips.filter((x) => x.trackId === t.id).sort((a, b) => a.start - b.start)) {
      const a = c.assetId ? assets.get(c.assetId) : undefined
      // A clip's own sound comes along on the matching audio track unless it's muted.
      const sound = a?.kind === 'video' && !c.muted && !t.muted && c.volume > 0
      await place(c, `V${i + 1}`, { video: true, audio: sound, audioTrack: sound ? `A${i + 1}` : undefined })
    }
  }
  for (const [i, t] of audioTracks.entries()) {
    for (const c of tl.clips.filter((x) => x.trackId === t.id).sort((a, b) => a.start - b.start)) await place(c, `A${i + 1 + videoTracks.length}`, { video: false, audio: true })
  }
  // Text clips: titles on the tracks above the pictures.
  for (const [i, t] of textTracks.entries()) {
    for (const c of tl.clips.filter((x) => x.trackId === t.id && x.text)) {
      const r = await command<{ clip?: number }>(s, 'graphics.newText', {
        text: c.text!.content,
        size: Math.round(c.text!.size * (tl.height / 1080)),
        position: [Math.round(c.text!.x * tl.width), Math.round(c.text!.y * tl.height)],
        seconds: Math.max(0.5, c.out - c.in),
        time: toTicks(c.start),
        track: videoTracks.length + i
      }).catch(() => undefined)
      if (r?.clip !== undefined) {
        map[c.id] = r.clip
        await command(s, 'graphics.set', { clip: r.clip, layer: 0, props: { fill_color: c.text!.color, align: 'center' } }).catch(() => undefined)
      }
    }
  }
  pendingMap.set(s.timelineId, map)
}

/** The clip ids a fresh build made (Stitch clip → engine clip), until the first mirror keeps them. */
const pendingMap = new Map<ID, Record<ID, number>>()

// ─── The document ────────────────────────────────────────────────────────────

/** Read the engine's document of the sequence (tracks, clips, effects, transitions, captions, items, history). */
async function refresh(s: Session): Promise<FilmDoc> {
  return serial(s, async () => {
    const raw = resultJson<Record<string, unknown>>(await s.client.call('doc_inspect', {}))
    const doc = (typeof raw === 'object' && raw) || {}
    const seq = (doc.sequence ?? doc) as Record<string, unknown>
    const proj = (doc.project ?? {}) as Record<string, unknown>
    const captions = await command<{ tracks?: unknown[] }>(s, 'captions.list', {}).catch(() => ({ tracks: [] }))
    const history = await command<{ undo?: string[]; redo?: string[] }>(s, 'history.list', {}).catch(() => ({ undo: [], redo: [] }))
    // Paths of items the session doesn't know yet (imported by an edit).
    // Items can sit in bins (folders) at any depth: flattened.
    const children: Record<string, unknown>[] = []
    const walk = (list: unknown): void => {
      for (const c of (Array.isArray(list) ? list : []) as Record<string, unknown>[]) {
        if (typeof c.item === 'number') children.push(c)
        if (Array.isArray(c.children)) walk(c.children)
      }
    }
    walk((proj.root as { children?: unknown } | undefined)?.children)
    const unknown = children.filter((c) => typeof c.item === 'number' && !s.items.has(c.item as number) && /movie|audio|still|image/i.test(String(c.type ?? '')))
    if (unknown.length) {
      const st = await command<{ item: number; path?: string }[]>(s, 'media.status', {}).catch(() => [] as { item: number; path?: string }[])
      for (const x of Array.isArray(st) ? st : []) if (x?.path) s.items.set(x.item, { path: x.path, assetId: assetByPath(x.path) })
    }
    s.rev++
    s.doc = normalize(s, seq, children, captions?.tracks ?? [], history ?? {})
    return s.doc
  })
}

/** The library asset a file is (by path). */
function assetByPath(path: string): ID | undefined {
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase()
  const want = norm(path)
  return db('assets').list().find((a) => a.path && norm(a.path) === want)?.id
}

function normalize(s: Session, seq: Record<string, unknown>, children: Record<string, unknown>[], captionTracks: unknown[], history: { undo?: string[]; redo?: string[] }): FilmDoc {
  const settings = (seq.settings ?? {}) as { width?: number; height?: number; frame_rate?: { num: number; den: number } }
  const fps = settings.frame_rate ? settings.frame_rate.num / settings.frame_rate.den : 24
  const itemType = new Map(children.map((c) => [c.item as number, String(c.type ?? '')]))
  const track = (t: Record<string, unknown>, kind: 'video' | 'audio'): FilmTrack => ({
    id: Number(t.id),
    name: String(t.name ?? ''),
    kind,
    enabled: t.enabled !== false,
    locked: !!t.locked,
    muted: !!t.muted,
    solo: !!t.solo,
    clips: ((t.items ?? []) as Record<string, unknown>[]).map((c): FilmClip => {
      const item = Number(c.item)
      const type = itemType.get(item) ?? ''
      return {
        id: Number(c.clip),
        item,
        name: String(c.name ?? ''),
        label: typeof c.label === 'string' ? c.label : undefined,
        start: fromTicks(Number(c.start ?? 0)),
        end: fromTicks(Number(c.end ?? 0)),
        sourceIn: fromTicks(Number(c.sourceIn ?? 0)),
        sourceOut: fromTicks(Number(c.sourceOut ?? 0)),
        speed: Number(c.speed ?? 1),
        reverse: !!c.reverse,
        enabled: c.enabled !== false,
        gainDb: Number(c.gainDb ?? 0),
        link: typeof c.link === 'number' ? c.link : undefined,
        assetId: s.items.get(item)?.assetId,
        kind: /graphic/i.test(type) ? 'graphic' : /sequence/i.test(type) ? 'sequence' : type ? 'media' : 'other',
        effects: ((c.effects ?? []) as Record<string, unknown>[]).map((e): FilmEffect => ({
          effect: String(e.effect ?? ''),
          enabled: e.enabled !== false,
          params: Object.fromEntries(Object.entries((e.params ?? {}) as Record<string, { value?: unknown; keyframes?: number }>).map(([k, v]) => [k, { value: parseEngineValue(v?.value), keyframes: Number(v?.keyframes ?? 0) }]))
        }))
      }
    }),
    transitions: ((t.transitions ?? []) as Record<string, unknown>[]).map((x) => ({
      id: Number(x.id),
      effect: String(x.effect ?? ''),
      from: typeof x.from === 'number' ? x.from : undefined,
      to: typeof x.to === 'number' ? x.to : undefined,
      start: fromTicks(Number(x.start ?? 0)),
      duration: fromTicks(Number(x.duration ?? 0)),
      align: String(x.align ?? 'center')
    }))
  })
  const captions: FilmCaptionTrack[] = (captionTracks as Record<string, unknown>[]).map((t) => ({
    id: Number(t.id),
    label: String(t.label ?? ''),
    name: String(t.name ?? ''),
    format: String(t.format ?? 'Subtitle'),
    language: typeof t.language === 'string' ? t.language : undefined,
    enabled: t.enabled !== false,
    locked: !!t.locked,
    style: (t.style ?? {}) as FilmCaptionTrack['style'],
    captions: ((t.captions ?? []) as Record<string, unknown>[]).map((c) => ({ id: Number(c.id), start: fromTicks(Number(c.start ?? 0)), end: fromTicks(Number(c.end ?? 0)), text: String(c.text ?? ''), speaker: typeof c.speaker === 'string' ? c.speaker : undefined }))
  }))
  const items: FilmItem[] = children.map((c) => ({ id: Number(c.item), name: String(c.name ?? ''), type: String(c.type ?? ''), duration: typeof c.duration === 'number' ? fromTicks(c.duration) : undefined, path: s.items.get(Number(c.item))?.path, assetId: s.items.get(Number(c.item))?.assetId }))
  const ticks = (v: unknown): number | undefined => (typeof v === 'number' ? fromTicks(v) : undefined)
  return {
    timelineId: s.timelineId,
    rev: s.rev,
    sequence: { id: Number(seq.id ?? 0), name: String(seq.name ?? ''), width: settings.width ?? 1920, height: settings.height ?? 1080, fps, duration: fromTicks(Number(seq.duration ?? 0)), playhead: ticks(seq.playhead), markIn: ticks(seq.in), markOut: ticks(seq.out) },
    video: ((seq.video ?? []) as Record<string, unknown>[]).map((t) => track(t, 'video')),
    audio: ((seq.audio ?? []) as Record<string, unknown>[]).map((t) => track(t, 'audio')),
    captions,
    markers: ((seq.markers ?? []) as Record<string, unknown>[]).map((m) => ({ id: typeof m.id === 'number' ? m.id : undefined, time: fromTicks(Number(m.start ?? m.time ?? 0)), duration: fromTicks(Number(m.duration ?? 0)), name: String(m.name ?? ''), comment: typeof m.comment === 'string' ? m.comment : undefined, color: typeof m.color === 'string' ? m.color : undefined })),
    items,
    selection: Array.isArray(seq.selection) ? (seq.selection as number[]) : [],
    undo: history.undo ?? [],
    redo: history.redo ?? []
  }
}

export async function filmDoc(timelineId: ID): Promise<FilmDoc> {
  return openFilm(timelineId)
}

// ─── Editing ─────────────────────────────────────────────────────────────────

/**
 * Run engine commands in order (each its own undo step, as in FilmCraft), then save the project, mirror it into the
 * Stitch timeline and tell the editor. A step that fails is reported and the rest go on.
 */
export async function filmRun(timelineId: ID, steps: FilmStep[]): Promise<FilmRunResult> {
  const s = await session(timelineId)
  const results: unknown[] = []
  const errors: { id: string; error: string }[] = []
  await serial(s, async () => {
    for (const st of steps) {
      try {
        if (st.id === 'media.importAssets') results.push(await importAssets(s, (st.params?.assets as ID[]) ?? []))
        else if (st.id === 'timeline.placeAssets') results.push(await placeAssets(s, st.params ?? {}))
        else if (st.id === 'keyframe.set') results.push(await setKey(s, st.params ?? {}))
        else if (st.id === 'keyframe.remove') results.push(await removeKey(s, st.params ?? {}))
        else results.push(await command(s, st.id, st.params ?? {}))
      } catch (err) {
        results.push(undefined)
        errors.push({ id: st.id, error: err instanceof Error ? err.message : String(err) })
      }
    }
  })
  const doc = await refresh(s)
  // The Stitch timeline follows at once (the Studio's sound, the Director, phones); the project file a moment later.
  mirror(s)
  scheduleSave(s)
  emit('film:changed', { timelineId, rev: doc.rev })
  return { results, errors, doc }
}

/**
 * `timeline.placeAssets`: library items onto the timeline one after another from `seconds` (imported first when the
 * project doesn't have them): { assets, track ('V1' | 'A2' | id), seconds, insert?, audioTrack?, video?, audio? }.
 * Returns the clips placed, per asset.
 */
async function placeAssets(s: Session, p: Record<string, unknown>): Promise<{ clips: number[][] }> {
  const ids = (p.assets as ID[]) ?? []
  const { items } = await importAssets(s, ids)
  let t = Number(p.seconds ?? 0)
  const out: number[][] = []
  for (const [i, item] of items.entries()) {
    if (item === undefined) {
      out.push([])
      continue
    }
    const a = db('assets').get(ids[i])
    const audioOnly = a?.kind === 'audio'
    // A marked range (the Source monitor's in / out) for a single item.
    const range = ids.length === 1 ? (p.range as { in?: number; out?: number } | undefined) : undefined
    const from = range?.in ?? 0
    const to = range?.out
    const r = await command<{ clips?: number[]; end?: number }>(s, 'timeline.place', {
      item,
      track: p.track ?? (audioOnly ? 'A1' : 'V1'),
      ...(p.audioTrack ? { audioTrack: p.audioTrack } : {}),
      seconds: t,
      insert: !!p.insert,
      video: p.video ?? !audioOnly,
      audio: p.audio ?? (a?.kind !== 'image'),
      ...(range ? { sourceIn: toTicks(from) } : {}),
      ...(range && to !== undefined && to > from ? { duration: toTicks(to - from) } : {})
    })
    const clips = r?.clips ?? []
    out.push(clips)
    // The next one goes where this one ends (its media's length; a still gets the engine's still duration).
    const len = to !== undefined ? to - from : a?.kind === 'image' ? 5 : (a?.duration ?? 5) - from
    t += len
  }
  return { clips: out }
}

/** A clip as the engine has it right now (keyframe steps need its timing and which parameters are animated). */
async function clipNow(s: Session, clip: number): Promise<{ start: number; sourceIn: number; speed: number; effects: { effect: string; params: Record<string, { keyframes?: number }> }[] }> {
  const seq = resultJson<Record<string, unknown>>(await s.client.call('sequence_inspect', {}))
  const tracks = typeof seq === 'object' && seq ? ([...((seq.video ?? []) as Record<string, unknown>[]), ...((seq.audio ?? []) as Record<string, unknown>[])]) : []
  for (const t of tracks) {
    const c = ((t.items ?? []) as Record<string, unknown>[]).find((x) => Number(x.clip) === clip)
    if (c) return { start: fromTicks(Number(c.start ?? 0)), sourceIn: fromTicks(Number(c.sourceIn ?? 0)), speed: Number(c.speed ?? 1) || 1, effects: (c.effects ?? []) as { effect: string; params: Record<string, { keyframes?: number }> }[] }
  }
  throw new Error(`There's no clip ${clip} in the sequence.`)
}

/**
 * `keyframe.set`: a key at sequence time `seconds` (`effects.setParam` with `keyframe: true` animates the parameter and
 * writes only that key), and its interpolation when given (the engine addresses keys by source time).
 */
async function setKey(s: Session, p: Record<string, unknown>): Promise<unknown> {
  const clip = Number(p.clip)
  const param = String(p.param ?? '')
  const seconds = Number(p.seconds)
  if (!Number.isFinite(clip) || !param || !Number.isFinite(seconds)) throw new Error('keyframe.set needs clip, effect, param and seconds.')
  const effect = p.effect ?? 'motion'
  const r = await command(s, 'effects.setParam', { clip, effect, param, value: p.value, time: toTicks(seconds), keyframe: true })
  if (typeof p.interpolation === 'string') {
    const c = await clipNow(s, clip)
    const media = c.sourceIn + (seconds - c.start) * c.speed
    await command(s, 'effects.setInterpolation', { clip, effect, param, mediaTime: toTicks(media), interpolation: p.interpolation })
  }
  return r
}

/** `keyframe.remove`: the key at sequence time `seconds`. */
async function removeKey(s: Session, p: Record<string, unknown>): Promise<unknown> {
  const clip = Number(p.clip)
  const c = await clipNow(s, clip)
  const media = c.sourceIn + (Number(p.seconds) - c.start) * c.speed
  return command(s, 'effects.deleteKeyframe', { clip, effect: p.effect ?? 'motion', param: String(p.param ?? ''), mediaTime: toTicks(media) })
}

/** Library items into the project (by their files): their item ids, in order. */
async function importAssets(s: Session, ids: ID[]): Promise<{ items: (number | undefined)[] }> {
  const list = ids.map((id) => db('assets').get(id)).filter((a): a is Asset => !!a?.path && existsSync(a.path))
  // Already in the project: the same item.
  const known = new Map([...s.items].filter(([, v]) => v.assetId).map(([k, v]) => [v.assetId!, k]))
  const fresh = list.filter((a) => !known.has(a.id))
  if (fresh.length) {
    const r = await s.client.call('media_import', { paths: fresh.map((a) => a.path) })
    const got = resultJson<{ items?: number[] }>(r)
    const items = typeof got === 'object' && got?.items ? got.items : []
    fresh.forEach((a, i) => {
      if (items[i] !== undefined) {
        s.items.set(items[i], { path: a.path, assetId: a.id })
        known.set(a.id, items[i])
      }
    })
  }
  return { items: ids.map((id) => known.get(id)) }
}

function scheduleSave(s: Session): void {
  if (s.saveTimer) clearTimeout(s.saveTimer)
  s.saveTimer = setTimeout(() => {
    s.saveTimer = undefined
    void serial(s, () => command(s, 'file.save', { path: s.project })).catch((err) => console.warn('[craft] could not save the project', err))
  }, 800)
}

// ─── The Stitch timeline as a mirror of the project ─────────────────────────

/** Docs this module writes itself (their echoes aren't edits to take in). */
const ownWrites = new Map<ID, number>()

/**
 * Write the Stitch timeline from the engine's document: its tracks and clips (media by library asset, titles as text
 * clips), keeping clip ids stable through `craft.clips`.
 */
function mirror(s: Session, first = false): void {
  const tl = db('timelines').get(s.timelineId)
  const doc = s.doc
  if (!tl || !doc) return
  const prevMap = first ? (pendingMap.get(s.timelineId) ?? {}) : (tl.craft?.clips ?? {})
  pendingMap.delete(s.timelineId)
  const byEngine = new Map(Object.entries(prevMap).map(([stitch, engine]) => [engine, stitch]))
  const tracks: TimelineTrack[] = []
  const clips: TimelineClip[] = []
  const map: Record<ID, number> = {}
  const keep = (engineId: number): ID => byEngine.get(engineId) ?? `fc${engineId}`
  const trackId = (t: FilmTrack): string => `fc-${t.kind}-${t.id}`
  for (const t of doc.video) {
    const graphics = t.clips.length > 0 && t.clips.every((c) => c.kind === 'graphic')
    tracks.push({ id: trackId(t), kind: graphics ? 'text' : 'video', name: t.name, muted: !t.enabled, locked: t.locked, hidden: !t.enabled })
    for (const c of t.clips) {
      const id = keep(c.id)
      map[id] = c.id
      if (c.kind === 'graphic') {
        const g = c.effects.find((e) => e.effect === 'graphic_text')
        const content = typeof g?.params.text?.value === 'string' ? g.params.text.value : c.name
        const color = Array.isArray(g?.params.fill_color?.value) ? rgbHex(g!.params.fill_color.value as number[]) : '#ffffff'
        const size = typeof g?.params.size?.value === 'number' ? (g.params.size.value as number) * (1080 / doc.sequence.height) : 64
        const pos = g?.params.position?.value
        const [x, y] = Array.isArray(pos) ? [pos[0] / doc.sequence.width, pos[1] / doc.sequence.height] : [0.5, 0.5]
        clips.push({ id, assetId: '', trackId: trackId(t), start: c.start, in: 0, out: c.end - c.start, volume: 1, text: { content, size, color, x, y } })
      } else if (c.assetId) clips.push({ id, assetId: c.assetId, trackId: trackId(t), start: c.start, in: c.sourceIn, out: c.sourceOut, volume: 1, muted: true })
    }
  }
  for (const t of doc.audio) {
    tracks.push({ id: trackId(t), kind: 'audio', name: t.name, muted: t.muted, locked: t.locked, hidden: false })
    for (const c of t.clips) {
      if (!c.assetId) continue
      const id = keep(c.id)
      map[id] = c.id
      const level = c.effects.find((e) => e.effect === 'volume')?.params.level?.value
      const db_ = (typeof level === 'number' ? level : 0) + c.gainDb
      clips.push({ id, assetId: c.assetId, trackId: trackId(t), start: c.start, in: c.sourceIn, out: c.sourceOut, volume: Math.min(2, Math.pow(10, db_ / 20)) })
    }
  }
  // Extensions on their way name a track of the old doc: the same kind's track at the same place now.
  const byKind = (list: TimelineTrack[], kind: TimelineTrack['kind']): TimelineTrack[] => list.filter((t) => (kind === 'text' ? t.kind === 'text' : t.kind === kind))
  const pending = tl.pending?.map((pe) => {
    if (tracks.some((t) => t.id === pe.trackId)) return pe
    const old = tl.tracks.find((t) => t.id === pe.trackId)
    if (!old) return pe
    const i = byKind(tl.tracks, old.kind).indexOf(old)
    const now = byKind(tracks, old.kind === 'text' ? 'video' : old.kind)[Math.max(0, i)]
    return now ? { ...pe, trackId: now.id } : pe
  })
  const now = Date.now()
  ownWrites.set(s.timelineId, now)
  db('timelines').put({ ...tl, width: doc.sequence.width, height: doc.sequence.height, fps: doc.sequence.fps, tracks, clips, ...(pending ? { pending } : {}), craft: { project: s.project, rev: doc.rev, at: now, clips: map }, updatedAt: now })
}

const rgbHex = (c: number[]): string => `#${c.slice(0, 3).map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join('')}`

/**
 * Another part of Stitch changed a timeline that FilmCraft edits (the Director landing a shot, Extend placing a clip,
 * an agent's timeline_edit): its new and removed clips go into the project. Moves and trims made there follow too.
 */
async function adoptExternal(tl: Timeline): Promise<void> {
  if (!tl.craft) return
  if ((ownWrites.get(tl.id) ?? 0) >= tl.updatedAt) return
  const s = sessions.get(tl.id)
  if (!s) return // opened later: the doc is taken in when its session opens (`session`)
  const map = tl.craft.clips ?? {}
  const doc = s.doc ?? (await refresh(s))
  const engineClips = new Map([...doc.video, ...doc.audio].flatMap((t) => t.clips.map((c) => [c.id, { c, t }] as const)))
  const steps: FilmStep[] = []
  // Removed in the doc: removed in the project.
  const keepIds = new Set(tl.clips.map((c) => c.id))
  const gone = Object.entries(map).filter(([stitch]) => !keepIds.has(stitch)).map(([, engine]) => engine).filter((e) => engineClips.has(e))
  if (gone.length) steps.push({ id: 'edit.clear', params: { clips: gone } })
  // New in the doc: placed (its media imported first).
  const fresh = tl.clips.filter((c) => !map[c.id] && c.assetId)
  if (fresh.length) {
    const { items } = await serial(s, () => importAssets(s, fresh.map((c) => c.assetId)))
    const vIndex = new Map(tl.tracks.filter((t) => t.kind === 'video').map((t, i) => [t.id, i]))
    const aIndex = new Map(tl.tracks.filter((t) => t.kind === 'audio').map((t, i) => [t.id, i]))
    fresh.forEach((c, i) => {
      const item = items[i]
      if (item === undefined) return
      const isVideo = vIndex.has(c.trackId)
      const track = isVideo ? `V${(vIndex.get(c.trackId) ?? 0) + 1}` : `A${(aIndex.get(c.trackId) ?? 0) + 1 + doc.video.length}`
      steps.push({ id: 'timeline.place', params: { item, track, seconds: c.start, sourceIn: toTicks(c.in), duration: toTicks(c.out - c.in), video: isVideo, audio: !isVideo || (!c.muted && c.volume > 0), insert: false } })
    })
  }
  // Trimmed / moved in the doc (a phone's editor, an agent's timeline_edit): trims first — a regular in-trim moves the
  // clip's start with it — then the move to where the doc has it.
  for (const c of tl.clips) {
    const e = map[c.id] !== undefined ? engineClips.get(map[c.id]) : undefined
    if (!e || c.text) continue
    const speed = e.c.speed || 1
    const dIn = c.in - e.c.sourceIn
    const dOut = c.out - e.c.sourceOut
    let start = e.c.start
    if (Math.abs(dIn) > 1e-3) {
      steps.push({ id: 'timeline.trim', params: { clip: e.c.id, edge: 'in', mode: 'regular', delta: toTicks(dIn / speed) } })
      start += dIn / speed
    }
    if (Math.abs(dOut) > 1e-3) steps.push({ id: 'timeline.trim', params: { clip: e.c.id, edge: 'out', mode: 'regular', delta: toTicks(dOut / speed) } })
    if (Math.abs(start - c.start) > 1e-3) steps.push({ id: 'timeline.move', params: { moves: [{ clip: e.c.id, track: e.t.id, time: toTicks(c.start) }], insert: false } })
  }
  if (!steps.length) return
  await filmRun(tl.id, steps)
}

onPut('timelines', (doc) => void adoptExternal(doc).catch((err) => console.warn('[craft] could not take a timeline edit into its project', err)))

// ─── Frames ──────────────────────────────────────────────────────────────────

/**
 * The program frame at `seconds` as a PNG (longest side `maxSide`). While one renders, a newer ask replaces the one
 * waiting behind it, so scrubbing never queues up stale frames.
 */
export async function filmFrame(timelineId: ID, seconds: number, maxSide = 960): Promise<Buffer | undefined> {
  const s = await session(timelineId)
  if (s.framing) {
    return new Promise((resolve) => {
      if (s.frameNext) {
        s.frameNext.seconds = seconds
        s.frameNext.maxSide = maxSide
        s.frameNext.waiters.push(resolve)
      } else s.frameNext = { seconds, maxSide, waiters: [resolve] }
    })
  }
  s.framing = true
  try {
    let out = await serial(s, async () => resultImage(await s.client.call('render_frame', { seconds, max_side: maxSide }, { timeoutMs: 30_000 })))
    while (s.frameNext) {
      const next = s.frameNext
      s.frameNext = undefined
      out = await serial(s, async () => resultImage(await s.client.call('render_frame', { seconds: next.seconds, max_side: next.maxSide }, { timeoutMs: 30_000 })))
      for (const w of next.waiters) w(out)
    }
    return out
  } finally {
    s.framing = false
  }
}

// ─── Export ──────────────────────────────────────────────────────────────────

/**
 * Export the sequence with FilmCraft's own encoders; the file lands in the library. The engine runs it as a job
 * (`file.exportMedia` without waiting), so frames and edits keep answering meanwhile; progress (frames done of total,
 * an ETA from the rate so far) goes out on `film:export`. A canceled export's partial file is removed.
 */
export async function filmExport(timelineId: ID, opts: FilmExportOptions = {}): Promise<{ assetId: ID }> {
  const s = await session(timelineId)
  if (s.exportJob !== undefined) throw new Error('This timeline is already exporting.')
  const tl = db('timelines').get(timelineId)
  const format = opts.format ?? 'h264'
  const ext = format === 'prores' || format === 'dnxhr' ? 'mov' : format === 'gif' ? 'gif' : format === 'wav' ? 'wav' : format === 'aiff' ? 'aiff' : format === 'aac' ? 'm4a' : 'mp4'
  const kind = format === 'wav' || format === 'aac' || format === 'aiff' ? 'audio' : 'video'
  const name = opts.name ?? tl?.name ?? 'Export'
  const { id, path } = newAssetPath(kind, ext, name)
  const progress = (p: Partial<FilmExportProgress>): void => emit('film:export', { timelineId, state: 'running', done: 0, total: 0, ...p })
  progress({ message: 'Starting…' })
  const params: Record<string, unknown> = {
    path,
    format,
    wait: false,
    burnCaptions: opts.burnCaptions ?? true,
    ...(opts.preset ? { preset: opts.preset } : {}),
    ...(opts.scale ? { scale: opts.scale } : {}),
    ...(opts.quality !== undefined ? { quality: opts.quality } : {}),
    ...(opts.crf !== undefined ? { bitrateMode: 'crf', crf: opts.crf } : {}),
    ...(opts.width ? { width: opts.width } : {}),
    ...(opts.height ? { height: opts.height } : {}),
    ...(opts.fps ? { fps: opts.fps } : {}),
    ...(opts.loudnessLufs !== undefined ? { loudnessLufs: opts.loudnessLufs } : {}),
    ...(opts.proresProfile ? { proresProfile: opts.proresProfile } : {}),
    ...(opts.alpha ? { alpha: true } : {}),
    ...(opts.noAudio ? { audio: false } : {}),
    ...(opts.start !== undefined || opts.end !== undefined ? { range: 'custom', startSeconds: opts.start ?? 0, endSeconds: opts.end ?? s.doc?.sequence.duration } : opts.range ? { range: opts.range } : {})
  }
  let canceled = false
  // Taken before the job exists, so a Stop while it starts still stops it.
  s.exportJob = 0
  try {
    const started = await serial(s, () => command<{ job?: number }>(s, 'file.exportMedia', params))
    const job = started?.job
    if (typeof job !== 'number') throw new Error('FilmCraft didn’t start the export.')
    if (s.exportJob === 0) s.exportJob = job
    const t0 = Date.now()
    for (;;) {
      await new Promise((r) => setTimeout(r, 400))
      if (s.exportJob !== job) {
        canceled = true
        await serial(s, () => command(s, 'jobs.cancel', { job })).catch(() => undefined)
        throw new Error('Export stopped.')
      }
      if (!s.client.alive) throw new Error('FilmCraft stopped while exporting.')
      const list = await serial(s, () => command<{ id: number; done: number; total: number; finished: boolean; status?: string; result?: { error?: string } | null }[]>(s, 'jobs.list', {}))
      const j = (Array.isArray(list) ? list : []).find((x) => x.id === job)
      if (!j) throw new Error('The export disappeared from FilmCraft’s jobs.')
      const secs = (Date.now() - t0) / 1000
      const eta = j.done > 4 && j.total > j.done ? ((j.total - j.done) * secs) / j.done : undefined
      if (!j.finished) {
        progress({ done: j.done, total: j.total, message: j.status, etaSeconds: eta })
        continue
      }
      if (j.result?.error) throw new Error(j.result.error === 'cancelled' ? 'Export stopped.' : j.result.error)
      break
    }
    if (!existsSync(path) || statSync(path).size === 0) throw new Error('FilmCraft didn’t write the file.')
    const asset = await registerAsset(id, path, kind, { name, origin: { type: 'timeline', id: timelineId }, params: { exportedBy: 'filmcraft', format, ...(opts.preset ? { preset: opts.preset } : {}) } })
    progress({ state: 'done', assetId: asset.id, done: 1, total: 1 })
    return { assetId: asset.id }
  } catch (err) {
    progress({ state: canceled ? 'canceled' : 'error', error: err instanceof Error ? err.message : String(err) })
    // What a stopped or failed export wrote isn't a file anyone wants.
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      // still open in the engine: the next launch's sweep takes it
    }
    throw err
  } finally {
    s.exportJob = undefined
  }
}

/** Stop a timeline's export (the engine stops the job; its partial file is removed). */
export function cancelFilmExport(timelineId: ID): void {
  const s = sessions.get(timelineId)
  if (s?.exportJob !== undefined) s.exportJob = -1
}

// ─── Catalogue ───────────────────────────────────────────────────────────────

let commandsCache: FilmCommand[] | undefined
let effectsCache: Record<string, FilmEffectInfo[]> = {}

/** A short-lived engine for questions that need no timeline (the command and effect lists). */
async function scratch<T>(fn: (s: Session) => Promise<T>): Promise<T> {
  const open = [...sessions.values()][0]
  if (open) return fn(open)
  const s = await spawnSession('__scratch__', '', true)
  try {
    return await fn(s)
  } finally {
    s.client.close()
  }
}

export async function filmCommands(filter?: string): Promise<FilmCommand[]> {
  commandsCache ??= await scratch(async (s) => {
    const r = resultJson<{ commands?: FilmCommand[] } | FilmCommand[]>(await s.client.call('command_list', {}, { timeoutMs: 30_000 }))
    return Array.isArray(r) ? r : typeof r === 'object' && r && Array.isArray(r.commands) ? r.commands : []
  })
  const f = filter?.toLowerCase()
  return f ? commandsCache.filter((c) => c.id.toLowerCase().includes(f) || c.label?.toLowerCase().includes(f)) : commandsCache
}

export async function filmEffects(kind?: string): Promise<FilmEffectInfo[]> {
  const key = kind ?? 'all'
  effectsCache[key] ??= await scratch(async (s) => {
    const r = await command<Record<string, unknown>[]>(s, 'effects.list', { ...(kind ? { kind } : {}), detail: true })
    return (Array.isArray(r) ? r : []).map((x) => ({
      id: String(x.id),
      name: String(x.name ?? x.id),
      kind: String(x.kind ?? 'Video') as FilmEffectInfo['kind'],
      folder: typeof x.folder === 'string' ? x.folder : undefined,
      path: typeof x.path === 'string' && x.path ? x.path : undefined,
      params: Array.isArray(x.params) ? (x.params as string[]) : undefined,
      paramInfo: Array.isArray(x.paramInfo)
        ? (x.paramInfo as Record<string, unknown>[]).map((p) => ({
            id: String(p.id),
            label: String(p.label ?? p.id),
            type: String(p.type ?? 'float'),
            min: typeof p.min === 'number' ? p.min : undefined,
            max: typeof p.max === 'number' ? p.max : undefined,
            unit: typeof p.unit === 'string' && p.unit ? p.unit : undefined,
            options: Array.isArray(p.options) ? (p.options as string[]) : undefined,
            animatable: !!p.animatable,
            default: p.default === undefined ? undefined : parseEngineValue(p.default)
          }))
        : undefined,
      accelerated: !!(x.badges as { accelerated?: boolean } | undefined)?.accelerated,
      float32: !!(x.badges as { float32?: boolean } | undefined)?.float32
    }))
  })
  return effectsCache[key]
}

/** An engine update replaced the binary: the catalogues are read again. */
export function forgetCatalogues(): void {
  commandsCache = undefined
  effectsCache = {}
}

// ─── Keyframes (the project file) ───────────────────────────────────────────

/**
 * A clip's keyframes, from the saved project (the engine's inspect reports only how many each parameter has): per effect
 * index and parameter, each key's source time, value and interpolation.
 */
export async function filmKeys(timelineId: ID, clipId: number): Promise<FilmKeys> {
  const s = await session(timelineId)
  await serial(s, () => command(s, 'file.save', { path: s.project }))
  if (s.saveTimer) {
    clearTimeout(s.saveTimer)
    s.saveTimer = undefined
  }
  return readKeys(s.project, clipId)
}

type RawKey = { time?: number; value: unknown; interp?: string; in_influence?: number; out_influence?: number }
type RawClip = { id: number; effects: { effect: string; params: Record<string, { keyframes?: RawKey[] }> }[] }

function readKeys(project: string, clipId: number): FilmKeys {
  const out: FilmKeys = {}
  try {
    const proj = JSON.parse(readFileSync(project, 'utf8')) as { project?: { items?: Record<string, { kind?: { Sequence?: { video_tracks?: { items: RawClip[] }[]; audio_tracks?: { items: RawClip[] }[] } } }> } }
    for (const it of Object.values(proj.project?.items ?? {})) {
      const seq = it.kind?.Sequence
      if (!seq) continue
      for (const t of [...(seq.video_tracks ?? []), ...(seq.audio_tracks ?? [])]) {
        const c = t.items.find((x) => x.id === clipId)
        if (!c) continue
        c.effects.forEach((e, i) => {
          for (const [k, p] of Object.entries(e.params ?? {})) {
            if (!Array.isArray(p.keyframes) || !p.keyframes.length) continue
            ;(out[String(i)] ??= {})[k] = p.keyframes.map((x) => ({
              media: fromTicks(Number(x.time ?? 0)),
              value: parseEngineValue(x.value),
              interp: lowerFirst(String(x.interp ?? 'Linear')),
              inInfluence: x.in_influence,
              outInfluence: x.out_influence
            }))
          }
        })
      }
    }
  } catch (err) {
    console.warn('[craft] could not read keyframes from the project', err)
  }
  return out
}

const lowerFirst = (x: string): string => x.charAt(0).toLowerCase() + x.slice(1)

// ─── Closing ─────────────────────────────────────────────────────────────────

export async function closeFilm(timelineId: ID): Promise<void> {
  const s = sessions.get(timelineId)
  if (!s) return
  sessions.delete(timelineId)
  if (s.saveTimer) {
    clearTimeout(s.saveTimer)
    await serial(s, () => command(s, 'file.save', { path: s.project })).catch(() => undefined)
    mirror(s)
  }
  s.client.close()
}

export async function closeAllFilm(): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => closeFilm(id)))
}

setInterval(() => {
  const now = Date.now()
  for (const s of sessions.values()) if (now - s.lastUse > IDLE_MS && s.exportJob === undefined) void closeFilm(s.timelineId)
}, 60_000).unref()
