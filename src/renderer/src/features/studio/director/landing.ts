// Finished shots land on the production's timeline at their place in the cut: video track 1 at the shot's start
// (layout of the shot list), trimmed to the shot's length (a carried-on take loses its repeated first frame), a
// re-shot replacing the clip it had. Music videos put the song on the audio track from 0 and mute the clips (the
// song carries the sound). Mounted once in the desktop shell (`useProductionLanding`), so clips land whenever the
// window is open — into the editor's working copy when that timeline is open there (one undo step), else the document.
// Only the PC lands them (its window stays alive in the tray while phones are on, so a tablet's Director never waits
// for it, and two devices never land the same shot); an editor open on a tablet takes the change (`editor.adopt`).
import { useEffect } from 'react'
import type { Production } from '@shared/production'
import type { ID, Timeline } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { putCaptions, type CaptionLine } from '../film/captions'
import { db, useCollection } from '@/stores/db'
import { carve, clipEnd, clipForAsset, newTimeline, sourceLength } from '../model'
import { editor, useEditor } from '../store'
import { layout } from './cinema'
import { frameOf, getProduction, songOf } from './production'
import { CARRY_TRIM } from './shoot'

function current(id: ID): Timeline | undefined {
  const open = useEditor.getState().tl
  return open?.id === id ? open : db.get('timelines', id)
}

async function apply(id: ID, fn: (tl: Timeline) => Timeline): Promise<void> {
  if (useEditor.getState().tl?.id === id) {
    editor.commit(fn)
    return
  }
  await db.update('timelines', id, (tl) => ({ ...fn(tl), updatedAt: Date.now() }))
}

/**
 * The production's timeline, made when it has none (size from its aspect, 24 fps — H3's rate). `remake` false = a
 * timeline the user deleted stays deleted (finished shots landing on their own never bring it back; assembling the cut
 * on purpose does).
 */
export async function timelineFor(p: Production): Promise<Timeline>
export async function timelineFor(p: Production, remake: boolean): Promise<Timeline | undefined>
export async function timelineFor(p: Production, remake = true): Promise<Timeline | undefined> {
  const have = p.timelineId ? (current(p.timelineId) ?? ((await invoke('db:get', 'timelines', p.timelineId).catch(() => null)) as Timeline | null) ?? undefined) : undefined
  if (have) return have
  if (p.timelineId && !remake) return undefined
  const { width, height } = frameOf(p.aspect)
  const tl = newTimeline(p.title, width, height, 24)
  await db.put('timelines', tl)
  await db.update('productions', p.id, (cur) => ({ ...cur, timelineId: tl.id }))
  return tl
}

const video = (tl: Timeline) => tl.tracks.find((t) => t.kind === 'video')
const audio = (tl: Timeline) => tl.tracks.find((t) => t.kind === 'audio')

/**
 * Put shots on the timeline: `only` those (default: every shot whose clip isn't there yet; `all` re-places every
 * finished shot at its current start — after the cut was re-timed). Returns how many clips were placed.
 */
export async function landShots(prodId: ID, opts: { all?: boolean; only?: ID[]; remake?: boolean } = {}): Promise<number> {
  let p = getProduction(prodId)
  if (!p) return 0
  const due = p.shots.filter((s) => s.clipAssetId && db.get('assets', s.clipAssetId) && (opts.all || (opts.only ? opts.only.includes(s.id) : s.placed?.assetId !== s.clipAssetId)))
  const song = songOf(p)
  const songAsset = song?.assetId ? db.get('assets', song.assetId) : undefined
  if (!due.length && !opts.all) return 0
  const tl = await timelineFor(p, opts.remake ?? true)
  if (!tl) return 0
  p = getProduction(prodId)!
  const { starts } = layout(p.shots)
  const placed: Record<ID, { clipId: ID; assetId: ID }> = {}
  const muted = p.kind === 'music-video' && !!songAsset
  await apply(tl.id, (cur) => {
    let next = cur
    const v = video(next)
    if (!v) return next
    for (const s of due) {
      const asset = db.get('assets', s.clipAssetId!)!
      const i = p!.shots.findIndex((x) => x.id === s.id)
      const head = s.model?.path === 'continue' ? CARRY_TRIM : 0
      const len = sourceLength(asset) ?? s.duration + head
      const clip = { ...clipForAsset(asset, v.id, Math.round(starts[i] * next.fps) / next.fps, { in: head, out: Math.min(len, head + s.duration) }), ...(muted ? { volume: 0 } : {}) }
      const old = s.placed?.clipId
      const clips = carve(
        next.clips.filter((c) => c.id !== old),
        v.id,
        clip.start,
        clipEnd(clip),
        new Set()
      )
      next = { ...next, clips: [...clips, clip] }
      placed[s.id] = { clipId: clip.id, assetId: asset.id }
    }
    // The song from the top, once.
    const a = audio(next)
    // A music video's song carries the sound; any other production's song is its score, under the dialogue.
    if (songAsset && a && !next.clips.some((c) => c.assetId === songAsset.id)) next = { ...next, clips: [...next.clips, { ...clipForAsset(songAsset, a.id, 0), ...(muted ? {} : { volume: 0.35 }) }] }
    return next
  })
  if (Object.keys(placed).length) await db.update('productions', prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (placed[s.id] ? { ...s, placed: placed[s.id] } : s)), updatedAt: Date.now() }))
  return Object.keys(placed).length
}

/**
 * The production's lines as the cut's captions (FilmCraft's caption track "Lines"): each from its time in its shot to
 * the next line or the shot's end. Nothing happens where FilmCraft isn't (an older PC behind a phone).
 */
export async function cutCaptions(p: Production, timelineId: ID): Promise<string | undefined> {
  const { starts } = layout(p.shots)
  const lines: CaptionLine[] = []
  p.shots.forEach((s, i) => {
    const ls = (s.lines ?? []).filter((l) => l.text.trim())
    ls.forEach((l, j) => {
      const start = starts[i] + (l.at ?? (j * s.duration) / Math.max(1, ls.length))
      const next = ls[j + 1]?.at !== undefined ? starts[i] + ls[j + 1].at! : starts[i] + s.duration
      lines.push({ start, end: Math.min(next, starts[i] + s.duration), text: l.text, speaker: l.speaker })
    })
  })
  if (!lines.length) return undefined
  try {
    const n = await putCaptions(timelineId, lines, { name: 'Lines' })
    return `${n} lines as captions (track “Lines”)`
  } catch (err) {
    return `no captions: ${errorText(err)}`
  }
}

let busy = false

/** Productions with finished shots to land — not ones whose timeline the user deleted. */
const dueNow = (): Production[] => db.all('productions').filter((p) => !(p.timelineId && gone.get(p.id) === p.timelineId) && p.shots.some((s) => s.clipAssetId && s.placed?.assetId !== s.clipAssetId && db.get('assets', s.clipAssetId)))
/** Production → the timeline of it the user deleted (a cut assembled again makes a new one, and landing resumes). */
const gone = new Map<ID, ID>()

/** Land every finished shot that isn't on its timeline yet (again while more come in meanwhile). */
async function drain(): Promise<void> {
  if (busy) return
  busy = true
  try {
    for (let round = 0; round < 5; round++) {
      const due = dueNow()
      if (!due.length) break
      for (const p of due) {
        const n = await landShots(p.id, { remake: false }).catch((err) => {
          console.warn('[director] landing failed', err)
          return 0
        })
        // Its timeline was deleted: leave it be until the cut is assembled again.
        if (!n && p.timelineId && !(await timelineFor(getProduction(p.id) ?? p, false))) gone.set(p.id, p.timelineId)
      }
    }
  } finally {
    busy = false
  }
}

/** Land shots as they finish (the PC's window; `enabled` false = another device does it). */
export function useProductionLanding(enabled = true): void {
  const productions = useCollection('productions')
  useEffect(() => {
    if (enabled && productions.some((p) => p.shots.some((s) => s.clipAssetId && s.placed?.assetId !== s.clipAssetId))) void drain()
  }, [productions, enabled])
}
