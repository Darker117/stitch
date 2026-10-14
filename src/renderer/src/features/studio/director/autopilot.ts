// Finishing a production in the background (`finish_production`): from whatever it has to the cut on its timeline,
// whatever its kind (music video, episode, film, advert, anime). In order:
//   references — every character in the shots joins the production with their own pictures (a saved character's
//                portrait and sheet are used as they are), and only what's missing is painted: portraits, sheet
//                panels, a place's views; characters who speak get a voice;
//   plan       — a music video with no shot list gets one cut to its song (the user's beats as story shots between
//                performance shots that lip-sync to the vocals); other productions keep the shots the Director wrote;
//   keyframes  — then clips (each failed shot tried once more), lip sync from the song's vocals (split first) or the
//                characters' voices;
//   cut        — every finished shot on the production's timeline at its place, the song under it.
// A note goes into the chat at each step. Runs in the PC's window, one run per production, and carries on after a
// restart from `Production.autopilot` (`useProductionRuns`, mounted with the Director's host; runs a phone asked for too)
// — said with a toast that can stop it. It belongs to the chat that started it: Stop there (or the run's own bar above
// the box) stops it and cancels its renders, and a deleted chat or production ends it for good.
import { useEffect } from 'react'
import { nanoid } from 'nanoid'
import { AUTOPILOT_ACTIVE, autopilotActive, autopilotLabel, type Autopilot, type AutopilotStage, type CameraMove, type Facing, type Production, type RefSheet, type Scene, type Shot, type ShotPerson, type ShotSize } from '@shared/production'
import type { ID, TimelinePending } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { hasVoice } from '@/lib/voice-refs'
import { isPhone } from '@/lib/platform'
import { db, loadCollection, useCollection, useCollectionLoaded } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { clock, layout, SIZES } from './cinema'
import { cutCaptions, landShots, timelineFor } from './landing'
import { beatFor, getProduction, loadProductions, songOf, updateProduction } from './production'
import { addRef, castCharacter, haltPainting, paintRef, refPainted, refsSettled } from './refs'
import { shootShots, vocalsOf, vocalsReady } from './shoot'

const ACTIVE = AUTOPILOT_ACTIVE
const running = new Set<ID>()
/** Runs being stopped right now (their renders are being canceled). */
const ending = new Set<ID>()
/** Runs started in this window just now, by their `startedAt` (no "carrying on" notice for them). */
const fresh = new Map<ID, number>()
/** The run each loop works for (`Autopilot.startedAt`): a run started again makes the old loop wind down. */
const runOf = new Map<ID, number>()

/** The run is over: stopped, done, failed or its production deleted (not just started again). */
const over = (prodId: ID): boolean => !autopilotActive(getProduction(prodId) ?? {})

/** The run was stopped, started again, or its production deleted meanwhile. */
const halted = (prodId: ID): boolean => {
  const a = getProduction(prodId)?.autopilot
  if (!a || !ACTIVE.includes(a.stage)) return true
  const mine = runOf.get(prodId)
  return mine !== undefined && a.startedAt !== mine
}

export const autopilotRunning = (prodId: ID): boolean => running.has(prodId)

async function setPilot(prodId: ID, patch: Partial<Autopilot>): Promise<void> {
  await updateProduction(prodId, (cur) => (cur.autopilot ? { ...cur, autopilot: { ...cur.autopilot, ...patch, updatedAt: Date.now() } } : cur))
}

/** A progress note in the Director's chat (and a toast). */
async function note(p: Production, text: string, kind: 'info' | 'success' | 'error' = 'info'): Promise<void> {
  const line = `${p.title}: ${text}`
  if (kind === 'error') toast.error('Director', line)
  else if (kind === 'success') toast.success('Director', line)
  else toast.info('Director', line)
  const chatId = p.autopilot?.chatId
  if (!chatId || !db.get('chats', chatId)) return
  const { appendToChat } = await import('@/lib/agent/subagents')
  await appendToChat(chatId, { id: nanoid(10), role: 'user', content: `Director progress — ${line}`, createdAt: Date.now(), note: true }).catch(() => {})
}

/** Start (or continue) a production's run. It runs on the PC (a phone or tablet only asks for it). */
export async function startAutopilot(prodId: ID, pilot: Omit<Autopilot, 'startedAt' | 'updatedAt' | 'stage'> & { stage?: AutopilotStage }): Promise<void> {
  const now = Date.now()
  if (!isPhone) fresh.set(prodId, now)
  await updateProduction(prodId, (cur) => ({ ...cur, autopilot: { stage: 'references', ...pilot, retried: [], error: undefined, startedAt: now, updatedAt: now } }))
  // A loop still winding down from the run before starts this one as it leaves (`runAutopilot`'s finally).
  if (!isPhone && !running.has(prodId)) void runAutopilot(prodId)
}

const active = autopilotActive

/** The PC's window runs every production run there is — after a restart, and runs a phone asked for. */
export function useProductionRuns(enabled = true): void {
  const productions = useCollection('productions')
  const chats = useCollection('chats')
  const chatsLoaded = useCollectionLoaded('chats')
  useEffect(() => {
    if (!enabled || !chatsLoaded) return
    const ids = new Set(chats.map((c) => c.id))
    for (const p of productions) {
      if (!active(p) || running.has(p.id) || ending.has(p.id)) continue
      // The chat that started it was deleted: it's over, along with its renders.
      if (p.autopilot!.chatId && !ids.has(p.autopilot!.chatId)) {
        void endOrphan(p.id, p.autopilot!.chatId, true)
        continue
      }
      // Picked up after a restart (or asked for by a phone): say so, with a way to stop it.
      if (fresh.get(p.id) !== p.autopilot!.startedAt) {
        const lead = Date.now() - p.autopilot!.startedAt < 2 * 60_000 ? 'Working on' : 'Carrying on with'
        useToasts.getState().push({ title: 'Director', body: `${lead} “${p.title}” — ${autopilotLabel(p)}.`, ms: 12_000, action: { label: 'Stop', run: () => void stopAutopilot(p.id, { cancel: true, why: 'stopped from the notice — its renders still going were canceled. Say “carry on” to pick it up again.' }) } })
      }
      void runAutopilot(p.id)
    }
    // A run whose chat was deleted while it worked.
    for (const id of running) {
      const chatId = getProduction(id)?.autopilot?.chatId
      if (chatId && !ids.has(chatId) && !ending.has(id) && !halted(id)) void endOrphan(id, chatId, false)
    }
  }, [productions, chats, chatsLoaded, enabled])
}

/** Checks in flight: a run is judged once at a time. */
const checking = new Set<ID>()

/**
 * A run whose chat isn't in this window's cache: main has the last word (the cache can hold a chat or two before the
 * list is in) — gone there, the run ends with its renders.
 */
async function endOrphan(prodId: ID, chatId: ID, say: boolean): Promise<void> {
  if (checking.has(prodId)) return
  checking.add(prodId)
  try {
    const there = await invoke('db:get', 'chats', chatId).catch(() => undefined)
    // Main has it (or couldn't say): not an orphan — a run that isn't going yet starts.
    if (there !== null) {
      if (there && !running.has(prodId) && !over(prodId)) void runAutopilot(prodId)
      return
    }
    await stopAutopilot(prodId, { cancel: true })
    const p = getProduction(prodId)
    if (say && p) toast.info('Director', `Stopped “${p.title}” — the chat that started it was deleted.`)
  } finally {
    checking.delete(prodId)
  }
}

/**
 * Stop a run: nothing new starts. `cancel` also cancels its renders still queued or running (shots and sheet views)
 * and puts those shots back to planned; `why` = a note in its chat.
 */
export async function stopAutopilot(prodId: ID, opts: { cancel?: boolean; why?: string } = {}): Promise<void> {
  ending.add(prodId)
  try {
    // A run that's already done or failed keeps saying so.
    if (!over(prodId)) await setPilot(prodId, { stage: 'stopped' })
    if (opts.cancel) await cancelProductionRenders(prodId)
    const p = getProduction(prodId)
    if (p && opts.why) await note(p, opts.why)
  } finally {
    ending.delete(prodId)
  }
}

/**
 * Every render of a production still queued or running is canceled — its shots and sheet views (with their chains'
 * follow-ups) and its cast's portraits / sheet panels — and the sheet painting going on stops; its shots / sheets stop
 * waiting for them.
 */
export async function cancelProductionRenders(prodId: ID): Promise<number> {
  const painting = haltPainting(prodId)
  const n = await invoke('gen:cancelWhere', { type: 'production', id: prodId }, painting).catch(() => 0)
  if (getProduction(prodId)) {
    await updateProduction(prodId, (cur) => ({
      ...cur,
      shots: cur.shots.map((s) => (s.status === 'rendering' ? { ...s, status: s.clipAssetId ? 'done' : 'planned', jobs: undefined } : s)),
      refs: cur.refs.map((r) => (r.pending ? { ...r, pending: undefined } : r))
    })).catch(() => {})
  }
  return n
}

/**
 * Stop the runs a chat started — `since` = only those started from then on (the reply being stopped); none = all of
 * them (the chat going away).
 */
export async function stopRunsFrom(chatId: ID, why?: string, since?: number): Promise<number> {
  await loadCollection('productions').catch(() => {})
  const mine = db.all('productions').filter((p) => active(p) && p.autopilot?.chatId === chatId && (since === undefined || p.autopilot.startedAt >= since))
  for (const p of mine) await stopAutopilot(p.id, { cancel: true, why })
  return mine.length
}

/**
 * Delete a Studio timeline — and, when the Director made it, its production with it (the run stops, its renders are
 * canceled), so nothing lands on a timeline the user threw away.
 */
export async function deleteTimeline(timelineId: ID, pendingNow?: TimelinePending[]): Promise<string | undefined> {
  await loadCollection('productions').catch(() => {})
  // Its extensions on their way stop too (only those: Generate-panel renders share the origin and stay), and the
  // spoken guides made for them go. The editor's copy knows the newest ones (its save waits a moment).
  const { editor, useEditor } = await import('../store')
  const open = useEditor.getState().tl?.id === timelineId ? useEditor.getState().tl : undefined
  const pending = pendingNow ?? open?.pending ?? db.get('timelines', timelineId)?.pending ?? []
  if (open) editor.unload()
  if (pending.length) {
    await invoke('gen:cancelWhere', { type: 'timeline-extend', id: '' }, pending.map((p) => p.jobId)).catch(() => 0)
    const { dropTemp } = await import('../extend')
    for (const p of pending) dropTemp(p.temp)
  }
  const prod = db.all('productions').find((p) => p.timelineId === timelineId)
  // The production first: a run assembling its cut right now would make the timeline again. Both wait in the Trash
  // as one entry (named by the timeline).
  const group = `timelines:${timelineId}`
  if (prod) await deleteProduction(prod.id, group)
  await db.remove('timelines', timelineId, { group })
  return prod?.title
}

/** Delete a production: its run stops and its renders are canceled (pictures and clips already made stay in the library). */
export async function deleteProduction(prodId: ID, group?: string): Promise<void> {
  ending.add(prodId)
  try {
    if (!over(prodId)) await setPilot(prodId, { stage: 'stopped' })
    await cancelProductionRenders(prodId)
    await db.remove('productions', prodId, group ? { group } : undefined)
  } finally {
    ending.delete(prodId)
  }
}

export async function runAutopilot(prodId: ID): Promise<void> {
  if (running.has(prodId) || isPhone) return
  // Taken before anything is awaited: two callers never start two loops.
  running.add(prodId)
  let mine = 0
  try {
    await loadProductions()
    mine = getProduction(prodId)?.autopilot?.startedAt ?? 0
    runOf.set(prodId, mine)
    for (let guard = 0; guard < 12; guard++) {
      const p = getProduction(prodId)
      const pilot = p?.autopilot
      if (!p || !pilot || halted(prodId)) return
      try {
        const next = await runStage(p, pilot)
        // Stopped (or started again) meanwhile: leave it as it is.
        if (halted(prodId) || getProduction(prodId)?.autopilot?.stage !== pilot.stage) return
        await setPilot(prodId, { stage: next })
      } catch (err) {
        // Stopped or deleted while a step ran: that's not a failure.
        if (halted(prodId) || ending.has(prodId)) return
        const msg = errorText(err)
        await setPilot(prodId, { stage: 'error', error: msg })
        await note(getProduction(prodId) ?? p, `stopped — ${msg}`, 'error')
        return
      }
    }
  } finally {
    running.delete(prodId)
    runOf.delete(prodId)
    if (fresh.get(prodId) === mine) fresh.delete(prodId)
    // Started again while this loop wound down (here, or by another device): the new run starts now.
    const cur = getProduction(prodId)?.autopilot
    if (cur && autopilotActive({ autopilot: cur }) && cur.startedAt !== mine) void runAutopilot(prodId)
  }
}

const after = (pilot: Autopilot, stage: Autopilot['stopAfter'], next: AutopilotStage): AutopilotStage => (pilot.stopAfter === stage ? 'done' : next)

async function runStage(p: Production, pilot: Autopilot): Promise<AutopilotStage> {
  switch (pilot.stage) {
    case 'references':
      await references(p)
      await sheetChecks(p.id)
      return after(pilot, 'references', 'plan')
    case 'plan':
      await plan(p, pilot)
      return after(pilot, 'plan', 'keyframes')
    case 'keyframes':
      await shoot(p.id, 'keyframes')
      return after(pilot, 'keyframes', 'clips')
    case 'clips':
      await clips(p, pilot)
      return after(pilot, 'clips', 'cut')
    case 'cut':
      await cut(p.id)
      return 'done'
    default:
      return pilot.stage
  }
}

// ─── References ──────────────────────────────────────────────────────────────

/** Everyone the shots show or hear who has a Stitch character joins with a sheet; what's missing is painted. */
async function references(p0: Production): Promise<void> {
  if (halted(p0.id)) return
  let p = p0
  // Characters in the shots without a sheet in the production: a saved character brings their own pictures.
  const named = new Map<ID, string>()
  for (const s of p.shots) {
    for (const x of s.people) {
      const c = (x.characterId && db.get('characters', x.characterId)) || castCharacter(p, x.name)
      if (c) named.set(c.id, c.name)
    }
  }
  for (const [id, name] of named) {
    if (halted(p.id)) return
    if (p.refs.some((r) => r.kind === 'character' && r.characterId === id)) continue
    await addRef(p.id, { kind: 'character', name, characterId: id })
    p = getProduction(p.id)!
  }
  // Who speaks (their lines need a voice; sung lines follow the song's vocals instead).
  const speakers = new Set<ID>()
  for (const s of p.shots) {
    for (const l of s.lines ?? []) {
      if (l.thought || l.sung) continue
      const c = (l.characterId && db.get('characters', l.characterId)) || castCharacter(p, l.speaker)
      if (c) speakers.add(c.id)
    }
  }
  const todo: RefSheet[] = p.refs.filter((r) => {
    if (!refPainted(r)) return true
    const c = r.kind === 'character' && r.characterId ? db.get('characters', r.characterId) : undefined
    return !!c && speakers.has(c.id) && !hasVoice(c.voice)
  })
  if (!todo.length || halted(p.id)) return
  await note(p, `painting what's missing on ${todo.length} reference sheet${todo.length === 1 ? '' : 's'} (${todo.map((r) => r.name).join(', ')}) — saved characters keep their own pictures.`)
  for (const r of todo) {
    if (halted(p.id)) return
    await paintRef(p.id, r.id, { missing: true, voice: !!r.characterId && speakers.has(r.characterId) }).catch((err) => note(p, `couldn't paint ${r.name}: ${errorText(err)}`, 'error'))
  }
  const settled = await refsSettled(p.id, 3 * 60 * 60_000, () => halted(p.id))
  if (halted(p.id)) return
  const now = getProduction(p.id)!
  const failed = now.refs.filter((r) => r.error || !refPainted(r))
  await note(now, settled ? `reference sheets are ready${failed.length ? ` (still missing: ${failed.map((r) => `${r.name}${r.error ? ` — ${r.error}` : ''}`).join('; ')})` : ''}.` : 'reference sheets are still painting after 3 hours; carrying on with what is ready.')
}

/**
 * Before any shot is made from the sheets: every generated sheet picture is checked by a model that can see (repaired
 * or painted again when it fails), and each reference's approved pictures are written up word for word — the bible
 * every keyframe, last frame and clip prompt quotes after.
 */
async function sheetChecks(prodId: ID): Promise<void> {
  if (halted(prodId)) return
  const { checkSheets, checksOn, writeBibles } = await import('./qa')
  const p = getProduction(prodId)
  if (!p || !checksOn(p)) return
  await note(p, 'checking every reference sheet picture before the shots are made from them…')
  const line = await checkSheets(prodId, () => halted(prodId)).catch((err) => `couldn’t check the sheets (${errorText(err)})`)
  if (halted(prodId)) return
  const n = await writeBibles(prodId, () => halted(prodId)).catch(() => 0)
  if (halted(prodId)) return
  const parts = [line, n ? `wrote the word-for-word look of ${n} reference${n === 1 ? '' : 's'} from their approved pictures (every prompt quotes it)` : ''].filter(Boolean)
  if (parts.length) await note(getProduction(prodId) ?? p, `${parts.join(' — ')}.`)
}

// ─── Plan ────────────────────────────────────────────────────────────────────

async function plan(p: Production, pilot: Autopilot): Promise<void> {
  if (!p.shots.length) {
    if (p.kind !== 'music-video' || !songOf(p)) throw new Error('there are no shots yet. Write the shot list (shots), then call finish_production again.')
    const next = await updateProduction(p.id, (cur) => autoPlan(cur, pilot.beats ?? []))
    await note(next, `cut a shot list to the song: ${next.shots.length} shots over ${clock(layout(next.shots).total)} — performance shots lip-sync to the vocals${pilot.beats?.length ? `, your ${pilot.beats.length} moment${pilot.beats.length === 1 ? '' : 's'} in between` : ''}.`)
    return
  }
  // Every shot belongs to a scene.
  if (!p.scenes.length || p.shots.some((s) => !p.scenes.some((x) => x.id === s.sceneId))) {
    await updateProduction(p.id, (cur) => {
      const scenes: Scene[] = cur.scenes.length ? cur.scenes : [{ id: nanoid(8), title: 'Scene 1', locationId: cur.refs.find((r) => r.kind === 'location')?.id, time: 'day', lighting: '' }]
      return { ...cur, scenes, shots: cur.shots.map((s) => (scenes.some((x) => x.id === s.sceneId) ? s : { ...s, sceneId: scenes[0].id })) }
    })
  }
}

/** Sections of a song from its lyrics' [Verse] / [Chorus] tags, each weighted by its lines. */
function sections(lyrics: string | undefined): { kind: 'intro' | 'verse' | 'chorus' | 'bridge' | 'outro'; weight: number }[] {
  const out: { kind: 'intro' | 'verse' | 'chorus' | 'bridge' | 'outro'; weight: number }[] = []
  let cur: (typeof out)[number] | undefined
  for (const line of (lyrics ?? '').split('\n')) {
    const tag = /^\s*\[([^\]]+)\]/.exec(line)
    if (tag) {
      const t = tag[1].toLowerCase()
      const kind = /chorus|hook|refrain|drop/.test(t) ? 'chorus' : /bridge|break/.test(t) ? 'bridge' : /intro|instrumental/.test(t) ? 'intro' : /outro|end/.test(t) ? 'outro' : 'verse'
      cur = { kind, weight: kind === 'intro' || kind === 'outro' ? 2 : 0 }
      out.push(cur)
    } else if (line.trim() && cur) cur.weight++
    else if (line.trim() && !cur) {
      cur = { kind: 'verse', weight: 1 }
      out.push(cur)
    }
  }
  return out.filter((s) => s.weight > 0)
}

/** A lens that suits the framing (the middle of its usual range). */
const lensFor = (size: ShotSize): number => {
  const [a, b] = SIZES[size].lens
  return Math.round((a + b) / 2 / 5) * 5
}

const CLOSE = new Set<ShotSize>(['ecu', 'cu', 'mcu'])

/** The place a beat names after a preposition ("rides through the neon city" → "the neon city"), at most 5 words. */
export function placeIn(text: string): string | undefined {
  const m = /\b(?:through|in|inside|on|at|across|along|into|onto|over|under|beneath|by|near|outside|around|from)\s+((?:the|a|an)\s+[^,.;:!?]+?)(?=\s+(?:and|as|while|when|then|with|to|before|after|until|where|who)\b|[,.;:!?]|$)/i.exec(text)
  const where = m?.[1].trim()
  const words = where?.toLowerCase().split(/\s+/) ?? []
  return where && words.length <= 5 && !NOT_PLACES.has(words[words.length - 1]) ? where : undefined
}

/** Weather, light, time and company: "in the rain" is not somewhere. */
const NOT_PLACES = new Set(['rain', 'snow', 'storm', 'wind', 'fog', 'mist', 'dark', 'darkness', 'light', 'sun', 'sunlight', 'moonlight', 'shadows', 'night', 'morning', 'evening', 'dawn', 'dusk', 'distance', 'end', 'middle', 'crowd', 'air', 'moment', 'beat', 'music', 'rhythm', 'chorus', 'mirror', 'arms', 'eyes'])

/** What a beat has its people do, without their names in front ("Rex and Nova meet…" → "meet…"). */
export function deedOf(text: string, who: RefSheet[]): string {
  const t = text.trim().replace(/[.!]+$/, '')
  if (!who.length) return t
  const names = who.map((r) => r.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const rest = t.replace(new RegExp(`^(?:(?:${names})(?:\\s*(?:,|&|and)\\s*)?)+`, 'i'), '').trim()
  return rest && rest !== t && !/^(the|a|an|his|her|their)\s/i.test(rest) ? rest : t
}

const PERF_SIZES: ShotSize[] = ['mcu', 'ms', 'cu', 'cowboy', 'mcu', 'cu']
const PERF_MOVES: CameraMove[] = ['push-in', 'handheld', 'static', 'orbit-left', 'dolly-in', 'truck-right']
const STORY_SIZES: ShotSize[] = ['ms', 'full', 'ws', 'cowboy']
const STORY_MOVES: CameraMove[] = ['tracking', 'dolly-in', 'pan-right', 'steadicam']

/**
 * A shot list for a music video cut to its song: an opening wide, then shots of about two bars — performance shots of
 * the lead singing to the camera (lip sync) carry the choruses, the user's beats (what happens, in their words) the
 * verses, each with whoever it names doing it in the place it names — and a closing pull-out.
 */
export function autoPlan(p: Production, beats: string[]): Production {
  const song = songOf(p)
  const total = Math.max(8, Math.min(p.target || Infinity, song?.duration ?? p.target ?? 120))
  const beat = beatFor(p) ?? 0.5
  const cast = p.refs.filter((r) => r.kind === 'character')
  const places = p.refs.filter((r) => r.kind === 'location')
  const scenes: Scene[] = p.scenes.length
    ? [...p.scenes]
    : places.length
      ? places.map((r) => ({ id: nanoid(8), title: r.name, locationId: r.id, time: 'night', lighting: '', summary: r.description || undefined }))
      : [{ id: nanoid(8), title: 'Performance', time: 'night', lighting: '' }]
  // The opening, the performance and the closing stay in the production's own places (the ones with sheets).
  const stage = [...scenes]
  // A beat happens where it says: a place with a sheet, else the place it names ("through the neon city" → a scene of
  // its own, shared by every beat set there), else the scenes in turn.
  const sceneFor = (text: string, i: number): Scene => {
    const t = text.toLowerCase()
    const named = places.find((r) => t.includes(r.name.toLowerCase()))
    const known = named && scenes.find((s) => s.locationId === named.id)
    if (known) return known
    const where = placeIn(text)
    if (!where) return stage[i % stage.length]
    const same = scenes.find((s) => !s.locationId && s.title.toLowerCase() === where.toLowerCase())
    if (same) return same
    const made: Scene = { id: nanoid(8), title: where, time: scenes[0]?.time ?? 'night', lighting: '' }
    scenes.push(made)
    return made
  }
  // Whoever a beat names does it; a beat that names nobody and starts with a thing ("The city wakes up") has nobody in
  // frame, else the lead does it.
  const castIn = (text: string): RefSheet[] => {
    const t = text.toLowerCase()
    const hit = cast.filter((r) => t.includes(r.name.toLowerCase()))
    return hit.length ? hit : /^(the|a|an)\s/i.test(text.trim()) ? [] : cast.slice(0, 1)
  }
  const person = (r: RefSheet, side: ShotPerson['side'], facing: Facing, extra: Partial<ShotPerson> = {}): ShotPerson => ({ name: r.name, characterId: r.characterId, side, facing, ...extra })
  const lead = cast[0]
  // About two bars a shot — more, down to one bar, when the user's moments need the room (each gets a shot, plus the
  // opening, the closing and a couple of performance shots).
  const wanted = beats.filter((b) => b.trim()).length
  const roomy = Math.max(3, Math.floor(total / (beat * 4)))
  const n = Math.max(3, Math.min(80, Math.max(Math.round(total / (beat * 8)), Math.min(roomy, wanted + (lead ? 2 : 0) + 2))))
  const secs = sections(song?.lyrics)
  const totalWeight = secs.reduce((a, s) => a + s.weight, 0)
  const sectionAt = (f: number): string => {
    if (!secs.length) return Math.floor(f * n) % 4 === 3 ? 'verse' : 'chorus'
    let acc = 0
    for (const s of secs) {
      acc += s.weight / totalWeight
      if (f < acc) return s.kind
    }
    return secs[secs.length - 1].kind
  }
  const shots: Shot[] = []
  const queue = [...beats.map((b) => b.trim()).filter(Boolean)]
  let perf = 0
  let story = 0
  const base = (sceneId: ID, action: string, size: ShotSize, move: CameraMove, people: ShotPerson[], extra: Partial<Shot> = {}): Shot => ({
    id: nanoid(8),
    sceneId,
    action,
    duration: 0,
    camera: { size, angle: 'eye', lens: lensFor(size), move, speed: 'medium' },
    people,
    status: 'planned',
    ...extra
  })
  for (let i = 0; i < n; i++) {
    const f = i / n
    const sec = sectionAt(f)
    const scene = stage[Math.floor(f * stage.length) % stage.length]
    if (i === 0) {
      shots.push(base(scene.id, `Opening: ${places[0]?.name ?? 'the world of the song'} — ${p.logline || 'the mood of the song'}`, 'ews', 'crane-down', lead ? [person(lead, 'center', 'camera', { depth: 'background', action: 'stands in the distance' })] : [], { camera: { size: 'ews', angle: 'high', lens: lensFor('ews'), move: 'crane-down', speed: 'slow' } }))
      continue
    }
    if (i === n - 1) {
      shots.push(base(scene.id, `Closing: ${lead ? `${lead.name} ` : ''}${p.logline ? `— ${p.logline}` : 'as the song ends'}`, 'ws', 'pull-out', lead ? [person(lead, 'center', 'camera', { action: 'holds the last note, then looks away', motion: 'slowly turns away as the camera pulls back' })] : [], { camera: { size: 'ws', angle: 'eye', lens: lensFor('ws'), move: 'pull-out', speed: 'slow' } }))
      continue
    }
    // Every moment the user described gets its shot: once they need all the slots left, nothing else goes in.
    const wantStory = queue.length > 0 && (queue.length >= n - 1 - i || (sec === 'verse' || sec === 'bridge' || sec === 'intro' ? story <= perf : story * 3 < perf))
    if (wantStory || !lead) {
      const text = queue.length ? queue.shift()! : (beats[story % Math.max(1, beats.length)] ?? `${places[story % Math.max(1, places.length)]?.name ?? 'The world of the song'}, alive with the music`)
      const who = castIn(text)
      const sc = sceneFor(text, story)
      const size = STORY_SIZES[story % STORY_SIZES.length]
      const move = STORY_MOVES[story % STORY_MOVES.length]
      const doing = deedOf(text, who)
      const people = who.map((r, k) => person(r, who.length === 1 ? 'center' : k === 0 ? 'left' : 'right', who.length === 1 ? 'three-quarter-left' : k === 0 ? 'three-quarter-right' : 'three-quarter-left', { action: doing }))
      shots.push(base(sc.id, text, size, move, people))
      story++
      continue
    }
    // A performance shot: the lead sings to the camera; the choruses go wider and faster.
    const chorus = sec === 'chorus'
    const size = chorus ? PERF_SIZES[(perf + 1) % PERF_SIZES.length] : PERF_SIZES[perf % PERF_SIZES.length]
    const move = PERF_MOVES[perf % PERF_MOVES.length]
    const sc = stage[perf % stage.length]
    // Close shots are the singer's alone; wider chorus shots may have the others dancing behind.
    const others = chorus && !CLOSE.has(size) ? cast.slice(1, 3) : []
    const people = [person(lead, others.length ? 'center' : perf % 2 ? 'left' : 'center', 'camera', { action: chorus ? 'sings the chorus full out' : 'sings the verse to the camera', motion: chorus ? 'moves with the beat, gestures with the lyrics' : undefined }), ...others.map((r, k) => person(r, k === 0 ? 'left' : 'right', k === 0 ? 'three-quarter-right' : 'three-quarter-left', { depth: 'background' as const, action: 'dances to the song', motion: 'dances on the beat' }))]
    shots.push(base(sc.id, `${lead.name} performs the ${chorus ? 'chorus' : sec}`, size, move, people, { lipSync: true, camera: { size, angle: chorus && perf % 3 === 0 ? 'low' : 'eye', lens: lensFor(size), move, speed: chorus ? 'fast' : 'medium' } }))
    perf++
  }
  return { ...p, scenes, shots }
}

// ─── Shooting ────────────────────────────────────────────────────────────────

/** Wait until no shot renders any more (or `ms` passed). */
async function shotsSettled(prodId: ID, ms = 10 * 60 * 60_000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    const p = getProduction(prodId)
    if (!p || halted(prodId) || !p.shots.some((s) => s.status === 'rendering') || Date.now() > end) return
    await new Promise((r) => setTimeout(r, 3000))
  }
}

/** Render what's missing, wait, give each failed shot one more try, and say how it went. */
async function shoot(prodId: ID, what: 'keyframes' | 'clips'): Promise<void> {
  if (halted(prodId)) return
  const p = getProduction(prodId)!
  const todo = p.shots.filter((s) => !s.footage && (what === 'keyframes' ? !s.keyframeAssetId && s.model?.path !== 'continue' && s.model?.path !== 'text' : !s.clipAssetId))
  if (!todo.length) return
  await note(p, `rendering ${todo.length} ${what === 'keyframes' ? 'keyframe' : 'clip'}${todo.length === 1 ? '' : 's'}…`)
  const report = await shootShots(prodId, 'missing', what, undefined, () => halted(prodId))
  // Stopped while shots were being sent: what went out after the stop is canceled too (started again: they stay).
  if (halted(prodId)) {
    if (over(prodId)) await cancelProductionRenders(prodId)
    return
  }
  await shotsSettled(prodId)
  let now = getProduction(prodId)!
  if (halted(prodId)) return
  const retried = new Set(now.autopilot?.retried ?? [])
  const again = now.shots.filter((s) => s.status === 'error' && !retried.has(s.id)).map((s) => s.id)
  if (again.length) {
    await setPilot(prodId, { retried: [...retried, ...again] })
    await shootShots(prodId, again, what, undefined, () => halted(prodId))
    if (halted(prodId)) {
      if (over(prodId)) await cancelProductionRenders(prodId)
      return
    }
    await shotsSettled(prodId)
    now = getProduction(prodId)!
  }
  const failed = now.shots.filter((s) => s.status === 'error')
  const done = now.shots.filter((s) => (what === 'keyframes' ? !!s.keyframeAssetId : !!s.clipAssetId)).length
  const skipped = report.skipped.filter((x) => x.why !== 'already rendering')
  const extra = [failed.length ? `${failed.length} failed (${failed.slice(0, 4).map((s) => `#${now.shots.indexOf(s) + 1}: ${s.error}`).join('; ')})` : '', skipped.length ? `skipped ${skipped.slice(0, 4).map((x) => `${x.shot} (${x.why})`).join('; ')}` : '', report.notes.length ? report.notes.slice(0, 3).join(' ') : ''].filter(Boolean).join(' — ')
  await note(now, `${what} done: ${done} of ${now.shots.length} shots${extra ? ` — ${extra}` : ''}.`, failed.length ? 'error' : 'info')
}

async function clips(p: Production, pilot: Autopilot): Promise<void> {
  // Lip sync to the song needs its vocals: split them once up front (the shots don't each wait for it).
  const song = songOf(p)
  if (song && p.kind === 'music-video' && p.shots.some((s) => s.lipSync)) {
    const ready = await vocalsReady(p)
    if (!ready.ok && !pilot.installTools) throw new Error(`${ready.install} Ask the user, then run finish_production again with install_tools: true.`)
    await note(p, 'splitting the song’s vocals for lip sync…')
    await vocalsOf(song.id)
    if (halted(p.id)) return
  }
  await shoot(p.id, 'clips')
}

async function cut(prodId: ID): Promise<void> {
  const placed = await landShots(prodId, { all: true })
  const p = getProduction(prodId)!
  const tl = await timelineFor(p)
  // Every line as a caption in the cut (FilmCraft's track "Lines", burned in on export).
  await cutCaptions(p, tl.id)
  const missing = p.shots.filter((s) => !s.clipAssetId).map((s) => `#${p.shots.indexOf(s) + 1}`)
  await note(p, `the cut is on its timeline — ${placed} of ${p.shots.length} shots, ${clock(layout(p.shots).total)}${missing.length ? `; not shot: ${missing.join(', ')}` : ''}. Open it from the Studio (or assemble_cut with open).`, missing.length ? 'info' : 'success')
}
