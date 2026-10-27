// App tools: studio — video timelines (the Studio editor) and projects. Edits go through the editor's own undo
// history when that timeline is open (`editor.commit`, so the open editor never saves over them), else straight
// into the timeline document. Export renders an MP4 into the library with ffmpeg (`editor:export`).
import { nanoid } from 'nanoid'
import { Clapperboard, Film, FolderKanban, Scissors, StepForward } from 'lucide-react'
import type { ExportProgress } from '@shared/ipc'
import type { Asset, ID, Project, Timeline, TimelineClip, TimelineTrack } from '@shared/types'
import { invoke, on } from '@/lib/api'
import { db, loadCollection } from '@/stores/db'
import { editor, flushSave, useEditor } from '@/features/studio/store'
import {
  addTrack,
  carve,
  clipDur,
  clipEnd,
  clipForAsset,
  duplicateClips,
  duplicateTimeline,
  newTimeline,
  RES_PRESETS,
  rippleDelete,
  rippleInsert,
  sourceLength,
  splitClips,
  textClip,
  timelineDuration,
  onTimeline,
  trackKindFor,
  type TimelineAsset
} from '@/features/studio/model'
import { navigateApp, useAppLocation } from '../app-nav'
import { assetInfo, bool, confirmed, fail, findCharacters, list, num, ok, str } from '../helpers'
import type { AppTool } from '../types'

const r1 = (n: number): number => Math.round(n * 100) / 100

export async function findTimeline(ref: unknown): Promise<Timeline | undefined> {
  await loadCollection('timelines')
  const r = str(ref).trim()
  if (!r) {
    const open = useEditor.getState().tl
    if (open) return open
    // The editor page is showing but hasn't loaded its timeline yet.
    const m = /^\/studio\/(?!music)([^/]+)$/.exec(useAppLocation.getState().path)
    return m ? db.get('timelines', m[1]) : undefined
  }
  const open = useEditor.getState().tl
  if (open && (open.id === r || open.name.toLowerCase() === r.toLowerCase())) return open
  const all = db.all('timelines')
  const n = r.toLowerCase()
  return db.get('timelines', r) ?? all.find((t) => t.name.toLowerCase() === n) ?? all.find((t) => t.name.toLowerCase().includes(n))
}

/** The timeline as it is now: the editor's working copy when it's open there. */
function current(id: ID): Timeline | undefined {
  const open = useEditor.getState().tl
  return open?.id === id ? open : db.get('timelines', id)
}

/** Apply an edit: one undo step in the open editor, else written to the document. */
async function apply(id: ID, fn: (tl: Timeline) => Timeline, select?: ID[]): Promise<Timeline> {
  if (useEditor.getState().tl?.id === id) {
    editor.commit(fn, select)
    return useEditor.getState().tl!
  }
  await db.update('timelines', id, (tl) => ({ ...fn(tl), updatedAt: Date.now() }))
  return db.get('timelines', id)!
}

function trackOf(tl: Timeline, ref: unknown): TimelineTrack | undefined {
  const r = str(ref).trim().toLowerCase()
  if (!r) return undefined
  return tl.tracks.find((t) => t.id === str(ref).trim() || t.name.toLowerCase() === r)
}

function clipOf(tl: Timeline, ref: unknown): TimelineClip | undefined {
  const r = str(ref).trim()
  return tl.clips.find((c) => c.id === r)
}

function clipLine(tl: Timeline, c: TimelineClip): Record<string, unknown> {
  const a = c.assetId ? db.get('assets', c.assetId) : undefined
  const track = tl.tracks.find((t) => t.id === c.trackId)
  return {
    id: c.id,
    track: track?.name,
    what: c.text ? `title "${c.text.content}"` : a ? `${a.kind} “${a.name || a.id}”` : `missing asset ${c.assetId}`,
    ...(a ? { asset: a.id } : {}),
    start: r1(c.start),
    end: r1(clipEnd(c)),
    ...(c.in ? { in: r1(c.in) } : {}),
    ...(c.volume !== 1 ? { volume: c.volume } : {}),
    ...(c.muted ? { muted: true } : {}),
    ...(c.fadeIn ? { fade_in: c.fadeIn } : {}),
    ...(c.fadeOut ? { fade_out: c.fadeOut } : {})
  }
}

function describe(tl: Timeline, full: boolean): Record<string, unknown> {
  const clips = [...tl.clips].sort((a, b) => a.start - b.start)
  return {
    id: tl.id,
    name: tl.name,
    size: `${tl.width}×${tl.height} @ ${tl.fps} fps`,
    length: `${r1(timelineDuration(tl))} s`,
    ...(tl.projectId ? { project: db.get('projects', tl.projectId)?.name } : {}),
    ...(useEditor.getState().tl?.id === tl.id ? { open_in_editor: true } : {}),
    ...(full
      ? {
          tracks: tl.tracks.map((t) => `${t.name} [${t.id}] ${t.kind}${t.muted ? ' muted' : ''}${t.hidden ? ' hidden' : ''}${t.locked ? ' locked' : ''}`),
          clips: clips.slice(0, 120).map((c) => clipLine(tl, c)),
          ...(clips.length > 120 ? { more_clips: clips.length - 120 } : {}),
          ...(tl.pending?.length ? { extending: tl.pending.map((p) => ({ id: p.id, after_clip: p.afterClipId, job: p.jobId, seconds: r1(p.duration) })) } : {})
        }
      : { clips: tl.clips.length })
  }
}

/** Track for an asset kind: the named one if it takes it, else the first unlocked one of that kind (made if none). */
function trackFor(tl: Timeline, asset: TimelineAsset, pref?: TimelineTrack, fresh?: boolean): { tl: Timeline; track: TimelineTrack } {
  const kind = trackKindFor(asset.kind)
  if (fresh) return addTrack(tl, kind)
  if (pref && pref.kind === kind && !pref.locked) return { tl, track: pref }
  const found = tl.tracks.find((t) => t.kind === kind && !t.locked)
  return found ? { tl, track: found } : addTrack(tl, kind)
}

function placeAll(tl: Timeline, assets: Asset[], opts: { at?: number | 'end'; track?: TimelineTrack; insert?: boolean; newTrack?: boolean }): { tl: Timeline; ids: ID[] } {
  let next = tl
  const ids: ID[] = []
  let t = -1
  let fresh: TimelineTrack | undefined
  // 3D models don't go on a timeline (the 3D studio has them)
  for (const asset of assets.filter(onTimeline)) {
    const r = opts.newTrack && (!fresh || fresh.kind !== trackKindFor(asset.kind)) ? trackFor(next, asset, undefined, true) : trackFor(next, asset, fresh ?? opts.track)
    next = r.tl
    if (opts.newTrack) fresh = r.track
    const track = r.track
    if (t < 0) t = opts.at === 'end' || opts.at === undefined ? next.clips.filter((c) => c.trackId === track.id).reduce((m, c) => Math.max(m, clipEnd(c)), 0) : Math.max(0, opts.at)
    const clip = clipForAsset(asset, track.id, Math.round(t * next.fps) / next.fps)
    ids.push(clip.id)
    const clips = opts.insert ? rippleInsert(next.clips, track.id, clip.start, clipDur(clip)) : carve(next.clips, track.id, clip.start, clipEnd(clip), new Set())
    next = { ...next, clips: [...clips, clip] }
    t = clipEnd(clip)
  }
  return { tl: next, ids }
}

function assetsOf(ids: unknown): { assets: Asset[]; missing: string[] } {
  const want = list(ids)
  const assets: Asset[] = []
  const missing: string[] = []
  for (const id of want) {
    const a = db.get('assets', id)
    if (a && (a.kind === 'image' || a.kind === 'video' || a.kind === 'audio')) assets.push(a)
    else missing.push(id)
  }
  return { assets, missing }
}

// ─── export progress ─────────────────────────────────────────────────────────

const exports = new Map<ID, ExportProgress>()
let listening = false
function listen(): void {
  if (listening || typeof window === 'undefined' || !window.stitch) return
  listening = true
  on('editor:export', (ev) => exports.set(ev.timelineId, ev))
}

function exportResult(tl: Timeline, ev: ExportProgress | undefined): ReturnType<typeof ok> {
  if (!ev) return ok({ timeline: tl.name, status: 'not exported in this session' })
  if (!ev.done) return ok({ timeline: tl.name, status: 'exporting', progress: `${Math.round(ev.progress * 100)}%`, note: 'Call export_timeline with check: true later.' })
  if (ev.error) return fail(ev.canceled ? 'The export was cancelled.' : `Export failed: ${ev.error}`)
  return ok({ timeline: tl.name, status: 'done', ...(ev.assetId ? { asset: assetInfo(ev.assetId) } : {}), ...(ev.path ? { file: ev.path } : {}), ...(ev.missing?.length ? { left_out: ev.missing, note: 'Those clips’ media is gone from the library: they exported as gaps.' } : {}) }, ev.assetId ? { assets: [ev.assetId] } : {})
}

// ─── projects ────────────────────────────────────────────────────────────────

async function findProject(ref: unknown): Promise<Project | undefined> {
  await loadCollection('projects')
  const r = str(ref).trim()
  if (!r) return undefined
  const n = r.toLowerCase()
  const all = db.all('projects')
  return db.get('projects', r) ?? all.find((p) => p.name.toLowerCase() === n) ?? all.find((p) => p.name.toLowerCase().includes(n))
}

// ─── tools ───────────────────────────────────────────────────────────────────

export const tools: AppTool[] = [
  {
    spec: {
      name: 'list_timelines',
      group: 'studio',
      description: 'Video timelines in the Studio editor (newest first), or one timeline in full with `timeline`: its tracks and every clip (id, track, what it is, start / end seconds, in-point, volume, fades) — the ids timeline_edit works with.',
      parameters: { type: 'object', properties: { timeline: { type: 'string', description: 'Id or name: show this one in full ("" = the one open in the editor).' }, search: { type: 'string' } } }
    },
    ui: { running: 'Reading timelines', done: 'Read timelines', icon: Film, detail: 'timeline' },
    async run(args) {
      await Promise.all([loadCollection('timelines'), loadCollection('assets'), loadCollection('projects')])
      if (args.timeline !== undefined) {
        const tl = await findTimeline(args.timeline)
        if (!tl) return fail(str(args.timeline) ? `No timeline "${str(args.timeline)}".` : 'No timeline is open in the editor — name one.')
        return ok(describe(current(tl.id) ?? tl, true))
      }
      const q = str(args.search).toLowerCase()
      const all = db
        .all('timelines')
        .filter((t) => !q || t.name.toLowerCase().includes(q))
        .sort((a, b) => b.updatedAt - a.updatedAt)
      return ok({ timelines: all.slice(0, 40).map((t) => describe(current(t.id) ?? t, false)), ...(all.length > 40 ? { more: all.length - 40 } : {}) })
    }
  },
  {
    spec: {
      name: 'create_timeline',
      group: 'studio',
      description: 'Make a new video timeline (or a copy of one with copy_of): name, size (preset landscape 1920×1080, vertical 1080×1920, hd 1280×720, square 1080×1080, or width / height), fps, project, and library items to lay out one after another (pictures 4 s each). open shows it in the editor.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          preset: { type: 'string', enum: RES_PRESETS.map((p) => p.id) },
          width: { type: 'number' },
          height: { type: 'number' },
          fps: { type: 'number', description: 'Default 30.' },
          project: { type: 'string', description: 'Project name or id.' },
          assets: { type: 'array', items: { type: 'string' }, description: 'Asset ids in order (clips, pictures, sounds — sounds go on an audio track).' },
          copy_of: { type: 'string', description: 'Duplicate this timeline instead.' },
          open: { type: 'boolean' }
        }
      }
    },
    ui: { running: 'Making a timeline', done: 'Made a timeline', icon: Clapperboard, detail: 'name' },
    async run(args) {
      await Promise.all([loadCollection('timelines'), loadCollection('assets')])
      let tl: Timeline
      if (str(args.copy_of)) {
        const src = await findTimeline(args.copy_of)
        if (!src) return fail(`No timeline "${str(args.copy_of)}".`)
        if (useEditor.getState().tl?.id === src.id) await flushSave()
        tl = duplicateTimeline(current(src.id) ?? src, str(args.name).trim() || undefined)
      } else {
        const preset = RES_PRESETS.find((p) => p.id === str(args.preset))
        const w = Math.round(num(args.width, 64, 7680, preset?.w ?? 1920))
        const h = Math.round(num(args.height, 64, 7680, preset?.h ?? 1080))
        const project = args.project ? await findProject(args.project) : undefined
        if (args.project && !project) return fail(`No project "${str(args.project)}".`)
        tl = newTimeline(str(args.name).trim() || 'Untitled timeline', w - (w % 2), h - (h % 2), Math.round(num(args.fps, 1, 120, 30)), project?.id)
        const { assets, missing } = assetsOf(args.assets)
        if (missing.length) return fail(`Not pictures, clips or sounds in the library: ${missing.join(', ')}.`)
        const vis = assets.filter((a) => a.kind !== 'audio')
        const aud = assets.filter((a) => a.kind === 'audio')
        if (vis.length) tl = placeAll(tl, vis, { at: 0 }).tl
        if (aud.length) tl = placeAll(tl, aud, { at: 0 }).tl
      }
      await db.put('timelines', tl)
      if (bool(args.open) && navigateApp(`/studio/${tl.id}`)) {
        // Edits right after go through the editor's history once it has the timeline.
        for (let i = 0; i < 30 && useEditor.getState().tl?.id !== tl.id; i++) await new Promise((r) => setTimeout(r, 100))
      }
      return ok(describe(tl, true))
    }
  },
  {
    spec: {
      name: 'timeline_edit',
      group: 'studio',
      description:
        'Edit a video timeline (one undo step each in the open editor). Actions: add (library items at a time or the end of a track; insert pushes later clips right), move (clip to start / track), trim (clip in / out / duration), split (at a time: a clip or every clip there), remove (clips; ripple closes the gaps), duplicate (clips), set (clip volume, mute, fades, title text / size / colour / position), title (a text overlay), track (add / remove / rename / mute / unmute / hide / show / lock / unlock), settings (name, size, fps), undo / redo (editor open). Times in seconds; list_timelines shows clip and track ids.',
      parameters: {
        type: 'object',
        properties: {
          timeline: { type: 'string', description: 'Id or name ("" = the one open in the editor).' },
          action: { type: 'string', enum: ['add', 'move', 'trim', 'split', 'remove', 'duplicate', 'set', 'title', 'track', 'settings', 'undo', 'redo'] },
          assets: { type: 'array', items: { type: 'string' }, description: 'add: asset ids in order.' },
          at: { description: 'add / title / split: seconds, or "end" (add).' },
          track: { type: 'string', description: 'Track id or name (V1, A1, T1…).' },
          insert: { type: 'boolean', description: 'add: push later clips right instead of overwriting.' },
          new_track: { type: 'boolean', description: 'add: on a new track.' },
          clip: { type: 'string', description: 'Clip id.' },
          clips: { type: 'array', items: { type: 'string' }, description: 'remove / duplicate: clip ids.' },
          start: { type: 'number', description: 'move: new start.' },
          in: { type: 'number', description: 'trim: source in-point.' },
          out: { type: 'number', description: 'trim: source out-point.' },
          duration: { type: 'number', description: 'trim / title: length on the timeline.' },
          ripple: { type: 'boolean', description: 'remove: close the gaps.' },
          volume: { type: 'number', description: 'set: 0–2 (1 = as recorded).' },
          muted: { type: 'boolean' },
          fade_in: { type: 'number' },
          fade_out: { type: 'number' },
          text: { type: 'string', description: 'title / set: title text.' },
          size: { type: 'number', description: 'title / set: font size in px.' },
          color: { type: 'string', description: 'title / set: #rrggbb.' },
          x: { type: 'number', description: 'title / set: 0–1 across.' },
          y: { type: 'number', description: 'title / set: 0–1 down.' },
          op: { type: 'string', enum: ['add', 'remove', 'rename', 'mute', 'unmute', 'hide', 'show', 'lock', 'unlock'], description: 'track: what to do.' },
          kind: { type: 'string', enum: ['video', 'audio', 'text'], description: 'track add: which kind.' },
          name: { type: 'string', description: 'track rename / settings: the name.' },
          width: { type: 'number' },
          height: { type: 'number' },
          fps: { type: 'number' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Editing a timeline', done: 'Edited a timeline', icon: Scissors, detail: 'action' },
    async run(args) {
      await Promise.all([loadCollection('timelines'), loadCollection('assets')])
      const found = await findTimeline(args.timeline)
      if (!found) return fail(str(args.timeline) ? `No timeline "${str(args.timeline)}". list_timelines shows them.` : 'No timeline is open in the editor — name one.')
      const id = found.id
      const tl = current(id) ?? found
      const action = str(args.action)
      const open = useEditor.getState().tl?.id === id
      const locked = (c: TimelineClip): boolean => !!tl.tracks.find((t) => t.id === c.trackId)?.locked
      const done = (next: Timeline, extra: Record<string, unknown> = {}): ReturnType<typeof ok> => ok({ timeline: next.name, length: `${r1(timelineDuration(next))} s`, ...extra })
      switch (action) {
        case 'undo':
        case 'redo': {
          if (!open) return fail('Undo / redo works while the timeline is open in the editor (navigate open timeline).')
          if (action === 'undo') editor.undo()
          else editor.redo()
          return done(useEditor.getState().tl!, { did: action })
        }
        case 'add': {
          const { assets, missing } = assetsOf(args.assets)
          if (missing.length) return fail(`Not pictures, clips or sounds in the library: ${missing.join(', ')}.`)
          if (!assets.length) return fail('add needs assets (ids).')
          const at = args.at === 'end' || args.at === undefined ? 'end' : num(args.at, 0, 86400, 0)
          let ids: ID[] = []
          const next = await apply(id, (cur) => {
            const r = placeAll(cur, assets, { at, track: trackOf(cur, args.track), insert: bool(args.insert), newTrack: bool(args.new_track) })
            ids = r.ids
            return r.tl
          })
          if (open) editor.select(ids)
          return done(next, { added: ids.map((cid) => clipLine(next, next.clips.find((c) => c.id === cid)!)) })
        }
        case 'move':
        case 'trim':
        case 'set': {
          const c = clipOf(tl, args.clip)
          if (!c) return fail(`No clip "${str(args.clip)}" on ${tl.name}. list_timelines { timeline } shows the ids.`)
          if (locked(c)) return fail('That clip is on a locked track — unlock the track first.')
          if (action === 'move' && args.track !== undefined) {
            const to = trackOf(tl, args.track)
            if (!to) return fail(`No track "${str(args.track)}" (tracks: ${tl.tracks.map((t) => t.name).join(', ')}).`)
            if (to.kind !== tl.tracks.find((t) => t.id === c.trackId)?.kind) return fail(`${to.name} holds ${to.kind === 'text' ? 'titles' : `${to.kind}`} — this clip can’t go there.`)
            if (to.locked) return fail(`${to.name} is locked.`)
          }
          const a = c.assetId ? db.get('assets', c.assetId) : undefined
          const next = await apply(id, (cur) => {
            let clip = cur.clips.find((x) => x.id === c.id)
            if (!clip) return cur
            let rest = cur.clips.filter((x) => x.id !== c.id)
            if (action === 'move') {
              const track = args.track !== undefined ? trackOf(cur, args.track) : undefined
              clip = { ...clip, start: args.start !== undefined ? Math.max(0, num(args.start, 0, 86400, clip.start)) : clip.start, trackId: track?.id ?? clip.trackId }
              rest = carve(rest, clip.trackId, clip.start, clipEnd(clip), new Set())
            } else if (action === 'trim') {
              const len = sourceLength(a)
              let i = args.in !== undefined ? Math.max(0, num(args.in, 0, 86400, clip.in)) : clip.in
              let o = args.out !== undefined ? num(args.out, 0, 86400, clip.out) : args.duration !== undefined ? i + Math.max(0.05, num(args.duration, 0.05, 86400, 1)) : clip.out
              if (len !== undefined) o = Math.min(o, len)
              if (o - i < 0.05) i = Math.max(0, o - 0.05)
              clip = { ...clip, in: i, out: o, start: args.start !== undefined ? Math.max(0, num(args.start, 0, 86400, clip.start)) : clip.start }
              rest = carve(rest, clip.trackId, clip.start, clipEnd(clip), new Set())
            } else {
              clip = {
                ...clip,
                ...(args.volume !== undefined ? { volume: num(args.volume, 0, 2, 1) } : {}),
                ...(args.muted !== undefined ? { muted: bool(args.muted) } : {}),
                ...(args.fade_in !== undefined ? { fadeIn: num(args.fade_in, 0, 30, 0) } : {}),
                ...(args.fade_out !== undefined ? { fadeOut: num(args.fade_out, 0, 30, 0) } : {}),
                ...(clip.text && (args.text !== undefined || args.size !== undefined || args.color !== undefined || args.x !== undefined || args.y !== undefined)
                  ? {
                      text: {
                        content: args.text !== undefined ? str(args.text) : clip.text.content,
                        size: num(args.size, 8, 400, clip.text.size),
                        color: /^#[0-9a-f]{6}$/i.test(str(args.color)) ? str(args.color) : clip.text.color,
                        x: num(args.x, 0, 1, clip.text.x),
                        y: num(args.y, 0, 1, clip.text.y)
                      }
                    }
                  : {})
              }
            }
            return { ...cur, clips: [...rest, clip] }
          })
          const after = next.clips.find((x) => x.id === c.id)
          return done(next, after ? { clip: clipLine(next, after) } : {})
        }
        case 'split': {
          const t = num(args.at, 0, 86400, NaN)
          if (!Number.isFinite(t)) return fail('split needs at (seconds).')
          const ids = args.clip ? [str(args.clip)] : tl.clips.filter((c) => c.start < t && clipEnd(c) > t && !locked(c)).map((c) => c.id)
          if (!ids.length) return fail(`No clip runs across ${t} s.`)
          let created: ID[] = []
          const next = await apply(id, (cur) => {
            const r = splitClips(cur.clips, new Set(ids), t)
            created = r.created
            return { ...cur, clips: r.clips }
          })
          return done(next, { new_clips: created })
        }
        case 'remove': {
          const ids = list(args.clips).concat(args.clip ? [str(args.clip)] : []).filter((x) => tl.clips.some((c) => c.id === x && !locked(c)))
          if (!ids.length) return fail('remove needs clip ids (on unlocked tracks).')
          const next = await apply(id, (cur) => ({ ...cur, clips: bool(args.ripple) ? rippleDelete(cur.clips, new Set(ids)) : cur.clips.filter((c) => !ids.includes(c.id)) }), [])
          return done(next, { removed: ids.length, ...(open ? { note: 'timeline_edit undo puts them back.' } : {}) })
        }
        case 'duplicate': {
          const ids = list(args.clips).concat(args.clip ? [str(args.clip)] : [])
          if (!ids.length) return fail('duplicate needs clip ids.')
          let created: ID[] = []
          const next = await apply(id, (cur) => {
            const r = duplicateClips(cur.clips, new Set(ids))
            created = r.created
            return { ...cur, clips: r.clips }
          })
          return done(next, { new_clips: created })
        }
        case 'title': {
          const text = str(args.text).trim()
          if (!text) return fail('title needs text.')
          const at = num(args.at, 0, 86400, 0)
          let cid = ''
          const next = await apply(id, (cur) => {
            const pref = trackOf(cur, args.track)
            const r = pref?.kind === 'text' && !pref.locked ? { tl: cur, track: pref } : (cur.tracks.find((t) => t.kind === 'text' && !t.locked) ? { tl: cur, track: cur.tracks.find((t) => t.kind === 'text' && !t.locked)! } : addTrack(cur, 'text'))
            const base = textClip(r.track.id, at, text)
            const clip: TimelineClip = {
              ...base,
              out: Math.max(0.2, num(args.duration, 0.2, 3600, base.out)),
              text: { content: text, size: num(args.size, 8, 400, base.text!.size), color: /^#[0-9a-f]{6}$/i.test(str(args.color)) ? str(args.color) : base.text!.color, x: num(args.x, 0, 1, base.text!.x), y: num(args.y, 0, 1, base.text!.y) }
            }
            cid = clip.id
            return { ...r.tl, clips: [...carve(r.tl.clips, r.track.id, clip.start, clipEnd(clip), new Set()), clip] }
          })
          return done(next, { title: cid })
        }
        case 'track': {
          const op = str(args.op)
          if (op === 'add') {
            const kind = (['video', 'audio', 'text'].includes(str(args.kind)) ? str(args.kind) : 'video') as TimelineTrack['kind']
            let made: TimelineTrack | undefined
            const next = await apply(id, (cur) => {
              const r = addTrack(cur, kind)
              made = r.track
              return r.tl
            })
            return done(next, { track: made ? `${made.name} [${made.id}]` : undefined })
          }
          const track = trackOf(tl, args.track)
          if (!track) return fail(`No track "${str(args.track)}" (tracks: ${tl.tracks.map((t) => t.name).join(', ')}).`)
          if (op === 'remove') {
            const n = tl.clips.filter((c) => c.trackId === track.id).length
            if (tl.tracks.filter((t) => t.kind === track.kind).length <= 1) return fail(`${track.name} is the last ${track.kind} track.`)
            const next = await apply(id, (cur) => ({ ...cur, tracks: cur.tracks.filter((t) => t.id !== track.id), clips: cur.clips.filter((c) => c.trackId !== track.id) }))
            return done(next, { removed: track.name, clips_removed: n })
          }
          const patch: Partial<TimelineTrack> | undefined =
            op === 'rename' ? { name: str(args.name).trim() || track.name } : op === 'mute' ? { muted: true } : op === 'unmute' ? { muted: false } : op === 'hide' ? { hidden: true } : op === 'show' ? { hidden: false } : op === 'lock' ? { locked: true } : op === 'unlock' ? { locked: false } : undefined
          if (!patch) return fail('track op is add, remove, rename, mute, unmute, hide, show, lock or unlock.')
          const next = await apply(id, (cur) => ({ ...cur, tracks: cur.tracks.map((t) => (t.id === track.id ? { ...t, ...patch } : t)) }))
          return done(next, { track: track.name, ...patch })
        }
        case 'settings': {
          const preset = RES_PRESETS.find((p) => p.id === str(args.preset))
          const next = await apply(id, (cur) => ({
            ...cur,
            ...(str(args.name).trim() ? { name: str(args.name).trim() } : {}),
            ...(args.width !== undefined || preset ? { width: Math.round(num(args.width, 64, 7680, preset?.w ?? cur.width) / 2) * 2 } : {}),
            ...(args.height !== undefined || preset ? { height: Math.round(num(args.height, 64, 7680, preset?.h ?? cur.height) / 2) * 2 } : {}),
            ...(args.fps !== undefined ? { fps: Math.round(num(args.fps, 1, 120, cur.fps)) } : {})
          }))
          return ok(describe(next, false))
        }
      }
      return fail('Unknown action. See the tool description.')
    }
  },
  {
    spec: {
      name: 'export_timeline',
      group: 'studio',
      description: 'Render a video timeline to an MP4 (H.264 + AAC, ffmpeg on this PC) into the library — the same as the editor’s Export. Waits for it in text chats (long videos take minutes); check: true reports on an export already running.',
      parameters: { type: 'object', properties: { timeline: { type: 'string', description: 'Id or name ("" = the open one).' }, check: { type: 'boolean' }, wait: { type: 'boolean' } } }
    },
    ui: { running: 'Exporting a video', done: 'Exported a video', icon: Film, detail: 'timeline' },
    async run(args, ctx) {
      listen()
      const tl = await findTimeline(args.timeline)
      if (!tl) return fail('Which timeline? (list_timelines)')
      if (bool(args.check)) return exportResult(tl, exports.get(tl.id))
      if (!(current(tl.id) ?? tl).clips.length) return fail(`${tl.name} is empty.`)
      if (useEditor.getState().tl?.id === tl.id) await flushSave()
      exports.delete(tl.id)
      const { exportId } = await invoke('editor:export', tl.id, '')
      const wait = bool(args.wait, !ctx.voice) && ctx.source !== 'harness'
      const until = Date.now() + (wait ? 20 * 60_000 : ctx.source === 'harness' ? 40_000 : 0)
      while (Date.now() < until) {
        const ev = exports.get(tl.id)
        if (ev && ev.exportId === exportId && ev.done) break
        await new Promise((r) => setTimeout(r, 400))
      }
      const ev = exports.get(tl.id)
      return exportResult(tl, ev?.exportId === exportId ? ev : { exportId, timelineId: tl.id, progress: 0, done: false })
    }
  },
  {
    spec: {
      name: 'delete_timeline',
      group: 'studio',
      destructive: true,
      description: 'Delete a video timeline (the clips’ media stay in the library). A timeline the Director made takes its production with it: the production’s run stops and its renders still going are canceled. Asks first.',
      parameters: { type: 'object', properties: { timeline: { type: 'string' } }, required: ['timeline'] }
    },
    ui: { running: 'Deleting a timeline', done: 'Deleted a timeline', icon: Film, detail: 'timeline' },
    async run(args) {
      const tl = await findTimeline(args.timeline)
      if (!tl || !str(args.timeline)) return fail(`No timeline "${str(args.timeline)}".`)
      // The editor's copy has the newest extensions on their way (they're canceled with it).
      const pendingNow = useEditor.getState().tl?.id === tl.id ? useEditor.getState().tl?.pending : undefined
      if (useEditor.getState().tl?.id === tl.id) {
        editor.unload()
        navigateApp('/studio')
      }
      const { deleteTimeline } = await import('@/features/studio/director/autopilot')
      const production = await deleteTimeline(tl.id, pendingNow)
      return ok({ deleted: tl.name, ...(production ? { production_deleted: production } : {}) })
    }
  },
  {
    spec: {
      name: 'extend_clip',
      group: 'studio',
      generative: true,
      description:
        'Extend a video clip on a timeline, like the editor’s Extend: a new clip that carries on from its last frame (or from an earlier moment — the clip is then cut there) and lands right after it on its track (later clips move along), its repeated first frame trimmed. Optional: what happens next (prompt), how long (2–15 s), characters in it (their sheets and voices), lines they say, music under it. The timeline opens in the Studio. action retry / dismiss = a failed or unwanted extension (`pending` id from get_timeline’s `extending`).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['extend', 'retry', 'dismiss'], description: 'Default extend.' },
          timeline: { type: 'string', description: 'Timeline id or name (default: the one open in the editor).' },
          clip: { type: 'string', description: 'The clip id (get_timeline lists them). Default: the selected video clip, else the last video clip.' },
          from: { type: ['number', 'string'], description: '"last" (default) = carry on from the clip’s last frame; a number = the second of the clip’s source to carry on from (the clip is cut there).' },
          prompt: { type: 'string', description: 'What happens next. Default: carries on from the clip’s own prompt.' },
          duration: { type: 'number', description: 'Seconds, 2–15 (default the clip’s own setting).' },
          characters: { type: 'array', items: { type: 'string' }, description: 'Characters in it (names or ids): their sheets as references.' },
          lines: { type: 'array', items: { type: 'object', properties: { speaker: { type: 'string' }, text: { type: 'string' } } }, description: 'Lines spoken in the clip, each in its speaker’s voice.' },
          music: { type: 'string', description: 'An audio asset id to play under it.' },
          engine: { type: 'string', enum: ['auto', 'fast', 'reference'], description: 'auto (default), fast = FastH3 from the frame, reference = a reference model (FastH3 Omni, else H3 Reference; a ref2va model file picks H3 Reference).' },
          pending: { type: 'string', description: 'retry / dismiss: the extension’s id.' }
        }
      }
    },
    ui: { running: 'Extending a clip', done: 'Extended a clip', icon: StepForward, detail: 'prompt' },
    async run(args) {
      const tl0 = await findTimeline(args.timeline)
      if (!tl0) return fail(str(args.timeline) ? `No timeline "${str(args.timeline)}".` : 'No timeline is open — say which one (list_timelines).')
      // Extend works on the editor's working copy: open the timeline there first.
      if (useEditor.getState().tl?.id !== tl0.id) {
        navigateApp(`/studio/${tl0.id}`)
        for (let i = 0; i < 40 && useEditor.getState().tl?.id !== tl0.id; i++) await new Promise((r) => setTimeout(r, 100))
        if (useEditor.getState().tl?.id !== tl0.id) return fail('The timeline didn’t open in the Studio — open it, then try again.')
      }
      const tl = useEditor.getState().tl!
      const ext = await import('@/features/studio/extend')
      const action = str(args.action) || 'extend'
      if (action === 'retry' || action === 'dismiss') {
        const p = (tl.pending ?? []).find((x) => x.id === str(args.pending).trim()) ?? (tl.pending?.length === 1 ? tl.pending[0] : undefined)
        if (!p) return fail(tl.pending?.length ? 'Say which extension (`pending`: an id from get_timeline’s extending).' : 'Nothing is being extended on this timeline.')
        if (action === 'dismiss') {
          ext.dismissExtend(p)
          return ok({ dismissed: p.id })
        }
        await ext.retryExtend(p)
        const again = useEditor.getState().tl?.pending?.find((x) => x.id === p.id)
        return { text: JSON.stringify({ ok: true, retrying: p.id }), jobIds: again ? [again.jobId] : undefined }
      }
      // The clip: as named, else the one selected, else the last video clip.
      const isVideo = (c: TimelineClip): boolean => !!c.assetId && db.get('assets', c.assetId)?.kind === 'video'
      const selected = useEditor.getState().selection.map((id) => tl.clips.find((c) => c.id === id)).filter((c): c is TimelineClip => !!c && isVideo(c))
      const clip = str(args.clip).trim() ? clipOf(tl, args.clip) : selected.length === 1 ? selected[0] : [...tl.clips].filter(isVideo).sort((a, b) => clipEnd(b) - clipEnd(a))[0]
      if (!clip) return fail(str(args.clip) ? `No clip ${str(args.clip)} on ${tl.name}.` : `${tl.name} has no video clip to extend.`)
      if (!isVideo(clip)) return fail('Only video clips can be extended.')
      const source = db.get('assets', clip.assetId!)!
      const { useGen } = await import('@/stores/gen')
      const base = ext.defaultSettings(source, useGen.getState().recipes)
      const chars = findCharacters(args.characters)
      const people = Array.isArray(args.lines) ? args.lines : []
      const lines = people
        .map((l) => (l && typeof l === 'object' ? (l as Record<string, unknown>) : {}))
        .filter((l) => str(l.text).trim())
        .map((l) => ({ id: nanoid(6), characterId: findCharacters([l.speaker])[0]?.id, speaker: str(l.speaker).trim(), text: str(l.text).trim() }))
      // Every line is spoken in its speaker's own voice: a saved character with one.
      const unvoiced = lines.filter((l) => !l.characterId || !ext.hasVoice(db.get('characters', l.characterId) ?? undefined))
      if (unvoiced.length)
        return fail(
          `Each line needs a saved character with a voice: ${unvoiced.map((l) => (l.characterId ? `${db.get('characters', l.characterId)?.name} has no voice yet` : `“${l.speaker || '?'}” isn’t a saved character`)).join('; ')}.`
        )
      const music = str(args.music).trim()
      if (music && db.get('assets', music)?.kind !== 'audio') return fail(`No audio asset ${music}.`)
      const settings = {
        ...base,
        ...(str(args.prompt).trim() ? { prompt: str(args.prompt).trim() } : {}),
        ...(typeof args.duration === 'number' ? { duration: ext.clampSeconds(args.duration) } : {}),
        // Speakers are in it too.
        characterIds: [...new Set([...base.characterIds, ...chars.map((c) => c.id), ...lines.map((l) => l.characterId).filter((id): id is ID => !!id)])],
        ...(lines.length ? { lines: lines.map(({ id, characterId, text }) => ({ id, characterId, text })) } : {}),
        ...(music ? { music } : {}),
        ...(['auto', 'fast', 'reference'].includes(str(args.engine)) ? { engine: str(args.engine) as typeof base.engine } : {})
      }
      const from = typeof args.from === 'number' ? args.from : /^\d+(\.\d+)?$/.test(str(args.from).trim()) ? Number(str(args.from)) : 'last'
      const { job, pending } = await ext.submitExtend({ target: { assetId: source.id, clipId: clip.id }, settings, from })
      return {
        text: JSON.stringify({
          ok: true,
          extending: clip.id,
          pending: pending.id,
          seconds: settings.duration,
          note: 'It lands right after the clip on the timeline when it’s rendered (later clips move along).'
        }),
        jobIds: [job.id]
      }
    }
  },
  {
    spec: {
      name: 'project',
      group: 'studio',
      description:
        'Projects group work under one style and cast: list them, get one (its chats, timelines, assets), create (name, style notes every chat in it follows, cast), update (name, description, style, add / remove characters, add / remove library items), open, or delete (asks first; its chats, timelines and media stay).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'open', 'delete'] },
          project: { type: 'string', description: 'Name or id (not for list / create).' },
          name: { type: 'string' },
          description: { type: 'string' },
          style: { type: 'string', description: 'Style notes every render in the project follows.' },
          characters: { type: 'array', items: { type: 'string' }, description: 'create / update: characters to add (names).' },
          remove_characters: { type: 'array', items: { type: 'string' } },
          add_assets: { type: 'array', items: { type: 'string' }, description: 'update: asset ids to add to it.' },
          remove_assets: { type: 'array', items: { type: 'string' } },
          confirm: { type: 'boolean', description: 'delete: only after the user said yes.' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on a project', done: 'Worked on a project', icon: FolderKanban, detail: 'action' },
    async run(args, ctx) {
      await Promise.all([loadCollection('projects'), loadCollection('characters'), loadCollection('assets'), loadCollection('chats'), loadCollection('timelines')])
      const action = str(args.action)
      const brief = (p: Project): Record<string, unknown> => ({ id: p.id, name: p.name, ...(p.style ? { style: p.style } : {}), cast: p.characterIds.map((id) => db.get('characters', id)?.name ?? id) })
      if (action === 'list') return ok({ projects: db.all('projects').sort((a, b) => b.updatedAt - a.updatedAt).map(brief) })
      if (action === 'create') {
        const now = Date.now()
        const p: Project = { id: nanoid(10), name: str(args.name).trim() || 'New project', description: str(args.description).trim(), style: str(args.style).trim(), characterIds: findCharacters(args.characters).map((c) => c.id), createdAt: now, updatedAt: now }
        await db.put('projects', p)
        return ok(brief(p))
      }
      const p = await findProject(args.project)
      if (!p) return fail(`No project "${str(args.project)}".`)
      if (action === 'get') {
        const assets = db.all('assets').filter((a) => a.projectId === p.id && !a.hidden)
        return ok({
          ...brief(p),
          ...(p.description ? { description: p.description } : {}),
          chats: db.all('chats').filter((c) => c.projectId === p.id).map((c) => ({ id: c.id, title: c.title })),
          timelines: db.all('timelines').filter((t) => t.projectId === p.id).map((t) => ({ id: t.id, name: t.name })),
          assets: assets.length,
          recent: assets.sort((a, b) => b.createdAt - a.createdAt).slice(0, 12).map((a) => assetInfo(a.id))
        })
      }
      if (action === 'open') return navigateApp(`/projects/${p.id}`) ? ok({ opened: p.name }) : fail('No Stitch window is showing pages.')
      if (action === 'delete') {
        if (!confirmed(args, ctx, 'unsafe')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Deleting the project ${p.name} (its chats, timelines and media stay). Ask the user; call again with confirm: true after a yes.` }) }
        await db.remove('projects', p.id)
        return ok({ deleted: p.name })
      }
      if (action !== 'update') return fail('action is list, get, create, update, open or delete.')
      const add = findCharacters(args.characters).map((c) => c.id)
      const drop = new Set(findCharacters(args.remove_characters).map((c) => c.id))
      await db.patch('projects', p.id, {
        ...(str(args.name).trim() ? { name: str(args.name).trim() } : {}),
        ...(args.description !== undefined ? { description: str(args.description).trim() } : {}),
        ...(args.style !== undefined ? { style: str(args.style).trim() } : {}),
        characterIds: [...new Set([...p.characterIds, ...add])].filter((id) => !drop.has(id)),
        updatedAt: Date.now()
      })
      const added = list(args.add_assets).filter((id) => db.get('assets', id))
      for (const id of added) await db.patch('assets', id, { projectId: p.id })
      const removed = list(args.remove_assets).filter((id) => db.get('assets', id)?.projectId === p.id)
      for (const id of removed) await db.patch('assets', id, { projectId: undefined })
      return ok({ ...brief(db.get('projects', p.id) ?? p), ...(added.length ? { assets_added: added.length } : {}), ...(removed.length ? { assets_removed: removed.length } : {}) })
    }
  }
]
