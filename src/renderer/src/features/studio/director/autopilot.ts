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
// restart from `Production.autopilot` (`useProductionRuns`, mounted with the Director's host; runs a phone asked for too).
import { useEffect } from 'react'
import { nanoid } from 'nanoid'
import type { Autopilot, AutopilotStage, CameraMove, Facing, Production, RefSheet, Scene, Shot, ShotPerson, ShotSize } from '@shared/production'
import type { ID } from '@shared/types'
import { errorText } from '@/lib/api'
import { hasVoice } from '@/lib/voice-refs'
import { isPhone } from '@/lib/platform'
import { db, useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { clock, layout, SIZES } from './cinema'
import { landShots, timelineFor } from './landing'
import { beatFor, getProduction, loadProductions, songOf, updateProduction } from './production'
import { addRef, castCharacter, paintRef, refPainted, refsSettled } from './refs'
import { shootShots, vocalsOf, vocalsReady } from './shoot'

const ACTIVE: AutopilotStage[] = ['references', 'plan', 'keyframes', 'clips', 'cut']
const running = new Set<ID>()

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
  await updateProduction(prodId, (cur) => ({ ...cur, autopilot: { stage: 'references', ...pilot, retried: [], error: undefined, startedAt: now, updatedAt: now } }))
  if (!isPhone) void runAutopilot(prodId)
}

/** The PC's window runs every production run there is — after a restart, and runs a phone asked for. */
export function useProductionRuns(enabled = true): void {
  const productions = useCollection('productions')
  useEffect(() => {
    if (!enabled) return
    for (const p of productions) if (p.autopilot && ACTIVE.includes(p.autopilot.stage) && !running.has(p.id)) void runAutopilot(p.id)
  }, [productions, enabled])
}

/** Stop a run (renders already queued finish; nothing new starts). */
export async function stopAutopilot(prodId: ID): Promise<void> {
  await setPilot(prodId, { stage: 'stopped' })
}

export async function runAutopilot(prodId: ID): Promise<void> {
  if (running.has(prodId) || isPhone) return
  await loadProductions()
  running.add(prodId)
  try {
    for (let guard = 0; guard < 12; guard++) {
      const p = getProduction(prodId)
      const pilot = p?.autopilot
      if (!p || !pilot || !ACTIVE.includes(pilot.stage)) return
      try {
        const next = await runStage(p, pilot)
        // Stopped meanwhile: keep it stopped.
        if (getProduction(prodId)?.autopilot?.stage !== pilot.stage) return
        await setPilot(prodId, { stage: next })
      } catch (err) {
        const msg = errorText(err)
        await setPilot(prodId, { stage: 'error', error: msg })
        await note(getProduction(prodId) ?? p, `stopped — ${msg}`, 'error')
        return
      }
    }
  } finally {
    running.delete(prodId)
  }
}

const after = (pilot: Autopilot, stage: Autopilot['stopAfter'], next: AutopilotStage): AutopilotStage => (pilot.stopAfter === stage ? 'done' : next)

async function runStage(p: Production, pilot: Autopilot): Promise<AutopilotStage> {
  switch (pilot.stage) {
    case 'references':
      await references(p)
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
  if (!todo.length) return
  await note(p, `painting what's missing on ${todo.length} reference sheet${todo.length === 1 ? '' : 's'} (${todo.map((r) => r.name).join(', ')}) — saved characters keep their own pictures.`)
  for (const r of todo) {
    await paintRef(p.id, r.id, { missing: true, voice: !!r.characterId && speakers.has(r.characterId) }).catch((err) => note(p, `couldn't paint ${r.name}: ${errorText(err)}`, 'error'))
  }
  const settled = await refsSettled(p.id, 3 * 60 * 60_000)
  const now = getProduction(p.id)!
  const failed = now.refs.filter((r) => r.error || !refPainted(r))
  await note(now, settled ? `reference sheets are ready${failed.length ? ` (still missing: ${failed.map((r) => `${r.name}${r.error ? ` — ${r.error}` : ''}`).join('; ')})` : ''}.` : 'reference sheets are still painting after 3 hours; carrying on with what is ready.')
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
    if (!p || p.autopilot?.stage === 'stopped' || !p.shots.some((s) => s.status === 'rendering') || Date.now() > end) return
    await new Promise((r) => setTimeout(r, 3000))
  }
}

/** Render what's missing, wait, give each failed shot one more try, and say how it went. */
async function shoot(prodId: ID, what: 'keyframes' | 'clips'): Promise<void> {
  const p = getProduction(prodId)!
  const todo = p.shots.filter((s) => !s.footage && (what === 'keyframes' ? !s.keyframeAssetId && s.model?.path !== 'continue' && s.model?.path !== 'text' : !s.clipAssetId))
  if (!todo.length) return
  await note(p, `rendering ${todo.length} ${what === 'keyframes' ? 'keyframe' : 'clip'}${todo.length === 1 ? '' : 's'}…`)
  const report = await shootShots(prodId, 'missing', what)
  await shotsSettled(prodId)
  let now = getProduction(prodId)!
  if (now.autopilot?.stage === 'stopped') return
  const retried = new Set(now.autopilot?.retried ?? [])
  const again = now.shots.filter((s) => s.status === 'error' && !retried.has(s.id)).map((s) => s.id)
  if (again.length) {
    await setPilot(prodId, { retried: [...retried, ...again] })
    await shootShots(prodId, again, what)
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
  }
  await shoot(p.id, 'clips')
}

async function cut(prodId: ID): Promise<void> {
  const placed = await landShots(prodId, { all: true })
  const p = getProduction(prodId)!
  await timelineFor(p)
  const missing = p.shots.filter((s) => !s.clipAssetId).map((s) => `#${p.shots.indexOf(s) + 1}`)
  await note(p, `the cut is on its timeline — ${placed} of ${p.shots.length} shots, ${clock(layout(p.shots).total)}${missing.length ? `; not shot: ${missing.join(', ')}` : ''}. Open it from the Studio (or assemble_cut with open).`, missing.length ? 'info' : 'success')
}
