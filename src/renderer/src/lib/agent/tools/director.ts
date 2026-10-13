// App tools: director — the video Studio's Director (any agent can use them; the built-in Director agent leads with
// them). A production holds reference sheets, scenes and the shot list; every change is re-timed and checked
// (`features/studio/director/cinema.ts`) and the tools answer with that report, so the model sees each shot's length
// and why, its video model and path, and what a script supervisor would flag. `ask_user` puts a question card with
// options in the chat (any agent).
import { nanoid } from 'nanoid'
import { Boxes, Clapperboard, Compass, Film, Layers, ListOrdered, MessageCircleQuestion, Play, Scissors, Video } from 'lucide-react'
import type { Autopilot, CameraAngle, CameraMove, DialogueLine, Facing, FrameSide, MoveSpeed, Production, ProductionKind, RefKind, Scene, Shot, ShotPerson, ShotSize, Transition } from '@shared/production'
import { autopilotActive, PRODUCTION_KINDS } from '@shared/production'
import { isPhone } from '@/lib/platform'
import type { AppToolGroup } from '@shared/agents'
import type { Song } from '@shared/music'
import type { Asset, ID, LocationView } from '@shared/types'
import { characterRefs } from '@/lib/characters'
import { hasVoice } from '@/lib/voice-refs'
import { lipSyncPass } from '@/lib/lip-sync'
import { LIP_SYNC_RECIPE } from '@shared/video-quality'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { ANGLES, cameraShort, clock, layout, MOVES, SIZES, videoCaps } from '@/features/studio/director/cinema'
import { beatFor, createProduction, findProduction, getProduction, imageOf, loadProductions, refOf, shotNo, songOf, updateProduction } from '@/features/studio/director/production'
import { addRef, borrowViews, castCharacter, firstViewOf, paintRef, refPainted, refsBusy, removeRef, setRefView, sheetElsewhere, viewsOf } from '@/features/studio/director/refs'
import { createCharacter } from '@/features/characters/sheet'
import { cancelShot, shootShots, shotRequest, vocalsOf, vocalsReady, type ShootWhat } from '@/features/studio/director/shoot'
import { recommendLoras, applyLora } from '@/features/studio/director/loras'
import { invoke } from '@/lib/api'
import { cutCaptions, landShots, timelineFor } from '@/features/studio/director/landing'
import { openDirector, useDirector } from '@/features/studio/director/store'
import { autopilotRunning, deleteProduction, startAutopilot, stopAutopilot } from '@/features/studio/director/autopilot'
import { productionEta } from '@/features/studio/director/eta'
import { qaLine, qaSettings } from '@/features/studio/director/qa'
import { inspectModelName } from '@/lib/inspect'
import { etaWords, finishWords } from '@/lib/render-eta'
import type { Snap } from '@/components/floating-window'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, failed, list, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { imageSettingsFrom } from './models'

// ─── Words → the shot vocabulary ─────────────────────────────────────────────

const lc = (v: unknown): string => str(v).trim().toLowerCase()

/** The first of these keys the model filled in — small models name arguments in their own words. */
function pick(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]
  return undefined
}

/** The user's media by id (or exact file name) — pictures, songs, recordings, clips attached in the chat. */
function assetsOf(v: unknown, kind: Asset['kind']): ID[] {
  const ids = Array.isArray(v) ? v.map((x) => (typeof x === 'object' && x ? str((x as Record<string, unknown>).id ?? (x as Record<string, unknown>).asset) : str(x))) : list(v)
  const out: ID[] = []
  for (const raw of ids) {
    const a = db.get('assets', raw) ?? db.all('assets').find((x) => x.name === raw || x.name?.replace(/\.[a-z0-9]{2,5}$/i, '') === raw)
    if (a && a.kind === kind && !out.includes(a.id)) out.push(a.id)
  }
  return out
}

/** An action in the model's own words ("new", "render", "delete") → the tool's own. */
function actionOf(v: unknown, map: Record<string, string>, dflt: string): string {
  const a = lc(v).replace(/[\s_-]+/g, ' ')
  return map[a] ?? (a || dflt)
}

/** A number, also when written as text ("30", "30s", "1:30"). */
function numberOf(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const t = str(v).trim()
  const mmss = /^(\d+):(\d{1,2})$/.exec(t)
  if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2])
  const n = parseFloat(t)
  return Number.isFinite(n) ? n : undefined
}

const PERSON_WORDS = /\b(woman|man|girl|boy|lady|guy|singer|rapper|dancer|kid|child|teen|person|she|he|her|his|they|their|years? old|hair|eyes|wearing|dressed|outfit|skin|face|beard|freckles)\b/
const PLACE_WORDS =
  /\b(street|city|room|bar|club|stage|studio|forest|woods|beach|desert|rooftop|roof|alley|house|apartment|bedroom|kitchen|bathroom|park|road|highway|parking|garage|warehouse|church|school|classroom|office|diner|cafe|café|restaurant|subway|station|platform|field|meadow|mountain|lake|river|ocean|sea|shore|space|planet|castle|palace|garden|hall|arena|stadium|bridge|tunnel|interior|exterior|skyline|landscape|town|village|motel|hotel|lobby|corridor|hallway|market|mall|gym|pool|cave|ruins|island|dock|harbor|harbour|pier|farm|barn|cemetery|temple|shrine|library|museum|theatre|theater|cinema|airport|train|bus stop|laundromat)\b/
const PROP_WORDS = /\b(car|bike|bicycle|motorcycle|motorbike|guitar|piano|drums?|microphone|mic|phone|sword|gun|knife|ring|necklace|bag|hat|robot|dragon|creature|monster|ship|boat|truck|van|plane|helmet|mask|bottle|book|lamp|chair|vehicle|camera|skateboard|umbrella|flower|bouquet|letter|key|crown|box)\b/

/** What kind of reference sheet something is when the model didn't say: a known character, else by its words. */
function refKindOf(p: Production, name: string, description: string, explicit: unknown): RefKind {
  const k = lc(explicit)
  if (['character', 'location', 'prop', 'style'].includes(k)) return k as RefKind
  if (/^(person|people|cast|actor|singer|human)$/.test(k)) return 'character'
  if (/^(place|setting|set|scene|environment|background)$/.test(k)) return 'location'
  if (/^(object|item|vehicle|creature|thing)$/.test(k)) return 'prop'
  if (/^(look|aesthetic|art ?style)$/.test(k)) return 'style'
  if (castCharacter(p, name)) return 'character'
  const name_ = name.toLowerCase()
  const words = `${name} ${description}`.toLowerCase()
  if (/\b(look|style|aesthetic|palette|mood board)\b/.test(name_)) return 'style'
  if (PERSON_WORDS.test(words)) return 'character'
  if (PLACE_WORDS.test(words)) return 'location'
  if (PROP_WORDS.test(words)) return 'prop'
  return 'character'
}

/** One shot in the model's own words → the shot tool's fields (a nested `camera`, `characters`, `dialogue`…). */
function shotInput(raw: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = { ...raw }
  const cam = o.camera
  if (cam && typeof cam === 'object' && !Array.isArray(cam)) {
    const c = cam as Record<string, unknown>
    o.size ??= pick(c, 'size', 'shot_size', 'shot', 'framing_size', 'type')
    o.angle ??= pick(c, 'angle', 'camera_angle')
    o.lens ??= pick(c, 'lens', 'focal_length', 'lens_mm')
    o.move ??= pick(c, 'move', 'movement', 'motion', 'camera_move')
    o.speed ??= c.speed
    o.focus ??= c.focus
    o.framing ??= c.framing
  } else if (typeof cam === 'string' && cam.trim()) {
    // "slow push-in on a low-angle close-up": every camera word it holds.
    o.size ??= cam
    o.angle ??= cam
    o.move ??= cam
    o.framing ??= cam
  }
  o.action = pick(o, 'action', 'description', 'beat', 'summary', 'what', 'content', 'shot_description', 'happens')
  o.size = pick(o, 'size', 'shot_size', 'shot_type', 'type', 'framing_size')
  o.angle = pick(o, 'angle', 'camera_angle')
  o.move = pick(o, 'move', 'movement', 'camera_move', 'camera_movement', 'camera_motion')
  o.lens = pick(o, 'lens', 'focal_length', 'lens_mm')
  o.people = pick(o, 'people', 'characters', 'cast', 'subjects', 'who', 'performers')
  o.lines = pick(o, 'lines', 'dialogue', 'dialog', 'speech')
  const lyrics = pick(o, 'lyrics', 'lyric', 'sings')
  if (o.lines === undefined && typeof lyrics === 'string' && lyrics.trim()) {
    const first = Array.isArray(o.people) ? o.people[0] : undefined
    const who = typeof first === 'string' ? first : first && typeof first === 'object' ? str((first as Record<string, unknown>).name ?? (first as Record<string, unknown>).character) : ''
    o.lines = [{ speaker: who || 'Singer', text: lyrics, sung: true }]
  }
  const sync = pick(o, 'lip_sync', 'lipsync', 'lipSync', 'lip_synced', 'singing', 'performance')
  if (sync !== undefined) o.lip_sync = sync
  o.scene = pick(o, 'scene', 'scene_id', 'scene_title', 'location', 'place', 'setting')
  o.transition = pick(o, 'transition', 'cut')
  o.continuity = pick(o, 'continuity', 'continues')
  if (o.continuity === true) o.continuity = 'continue'
  o.sound = pick(o, 'sound', 'audio', 'sfx', 'ambience')
  // `duration` fixes a length by hand; "length" / "seconds" are read the same way.
  if (o.duration === undefined) {
    const d = numberOf(pick(o, 'seconds', 'length', 'duration_seconds', 'time'))
    if (d !== undefined) o.duration = d
  } else o.duration = numberOf(o.duration)
  o.id = pick(o, 'id', 'shot', 'number', 'shot_id', 'n')
  return o
}

function sizeOf(v: unknown, dflt: ShotSize = 'ms'): ShotSize {
  const s = lc(v)
  if (!s) return dflt
  if (s in SIZES) return s as ShotSize
  if (/extreme close|ecu|macro/.test(s)) return 'ecu'
  if (/medium close|mcu|chest/.test(s)) return 'mcu'
  if (/close/.test(s)) return 'cu'
  if (/insert|detail/.test(s)) return 'insert'
  if (/cowboy|medium long|mls|knee|thigh/.test(s)) return 'cowboy'
  if (/extreme wide|ews|establish|extreme long/.test(s)) return 'ews'
  if (/full|long shot|head to toe/.test(s)) return 'full'
  if (/wide|ws|long/.test(s)) return 'ws'
  if (/medium|waist|mid/.test(s)) return 'ms'
  return dflt
}

function angleOf(v: unknown): CameraAngle {
  const s = lc(v)
  if (s in ANGLES) return s as CameraAngle
  if (/over.?the.?shoulder|ots/.test(s)) return 'ots'
  if (/pov|point of view|first.person/.test(s)) return 'pov'
  if (/worm/.test(s)) return 'worm'
  if (/overhead|bird|top.?down|aerial/.test(s)) return 'overhead'
  if (/dutch|canted|tilted/.test(s)) return 'dutch'
  if (/low/.test(s)) return 'low'
  if (/high/.test(s)) return 'high'
  return 'eye'
}

function moveOf(v: unknown): CameraMove {
  const s = lc(v).replace(/\s+/g, '-')
  if (!s) return 'static'
  if (s in MOVES) return s as CameraMove
  const dir = /left/.test(s) ? 'left' : /right/.test(s) ? 'right' : /up/.test(s) ? 'up' : /down/.test(s) ? 'down' : /out|back/.test(s) ? 'out' : 'in'
  if (/whip/.test(s)) return 'whip-pan'
  if (/rack|focus/.test(s)) return 'rack-focus'
  if (/drone|aerial|fly/.test(s)) return 'drone'
  if (/orbit|arc|circle/.test(s)) return dir === 'right' ? 'orbit-right' : 'orbit-left'
  if (/crane|jib/.test(s)) return dir === 'down' ? 'crane-down' : 'crane-up'
  if (/pedestal|boom/.test(s)) return dir === 'down' ? 'pedestal-down' : 'pedestal-up'
  if (/truck|crab|slide/.test(s)) return dir === 'right' ? 'truck-right' : 'truck-left'
  if (/dolly/.test(s)) return dir === 'out' ? 'dolly-out' : 'dolly-in'
  if (/push/.test(s)) return 'push-in'
  if (/pull/.test(s)) return 'pull-out'
  if (/zoom/.test(s)) return dir === 'out' ? 'zoom-out' : 'zoom-in'
  if (/pan/.test(s)) return dir === 'right' ? 'pan-right' : 'pan-left'
  if (/tilt/.test(s)) return dir === 'down' ? 'tilt-down' : 'tilt-up'
  if (/steadi|gimbal/.test(s)) return 'steadicam'
  if (/track|follow/.test(s)) return 'tracking'
  if (/hand/.test(s)) return 'handheld'
  return 'static'
}

const SPEEDS: MoveSpeed[] = ['slow', 'medium', 'fast']
const SIDES: FrameSide[] = ['left', 'center', 'right']
const TRANSITIONS: Transition[] = ['cut', 'match-cut', 'smash-cut', 'dissolve', 'fade', 'whip']
const VIEWS: LocationView[] = ['wide', 'reverse', 'side', 'high', 'close', 'night']
const KINDS = Object.keys(PRODUCTION_KINDS) as ProductionKind[]

function facingOf(v: unknown): Facing {
  const s = lc(v).replace(/\s+/g, '-')
  if (/away|back|behind/.test(s)) return 'away'
  if (/(3\/4|three|quarter).*left/.test(s)) return 'three-quarter-left'
  if (/(3\/4|three|quarter).*right/.test(s)) return 'three-quarter-right'
  if (/left/.test(s)) return 'left'
  if (/right/.test(s)) return 'right'
  return 'camera'
}

function lensOf(v: unknown, size: ShotSize): number {
  const n = typeof v === 'number' ? v : parseFloat(str(v))
  if (Number.isFinite(n) && n >= 8 && n <= 600) return Math.round(n)
  const [a, b] = SIZES[size].lens
  return Math.round((a + b) / 2 / 5) * 5
}

// ─── Finding things ──────────────────────────────────────────────────────────

async function productionFor(args: Record<string, unknown>, ctx: AppToolContext): Promise<Production | undefined> {
  await loadProductions()
  return findProduction(str(args.production) || undefined, ctx.chatId)
}

const noProduction = () => fail('No production yet — create one first (production action: "create"), or name it with `production`.')

/**
 * The song a music video follows: a song's id, an audio file's id (an upload attached in the chat, or a song's own
 * audio) — a new upload song is made from a file that isn't a song yet — or a title / file name.
 */
async function resolveSong(ref: string): Promise<Song | undefined> {
  if (!ref) return undefined
  const byId = db.get('songs', ref)
  if (byId) return byId
  const songs = db.all('songs').filter((s) => !s.trashedAt)
  const fromAsset = async (asset: Asset): Promise<Song | undefined> => {
    const has = songs.find((s) => s.assetId === asset.id || s.originalAssetId === asset.id)
    if (has) return has
    const { songsFromAssets } = await import('@/features/music/library/ops')
    return (await songsFromAssets([asset]))[0]
  }
  const asset = db.get('assets', ref)
  if (asset?.kind === 'audio') return fromAsset(asset)
  const q = ref.toLowerCase()
  const titled = songs.find((s) => s.title?.toLowerCase() === q) ?? songs.find((s) => s.title?.toLowerCase().includes(q))
  if (titled) return titled
  const bare = (name: string): string => name.toLowerCase().replace(/\.[a-z0-9]{2,5}$/, '')
  const file = db.all('assets').find((a) => a.kind === 'audio' && !!a.name && (a.name.toLowerCase() === q || bare(a.name) === bare(q)))
  return file ? fromAsset(file) : undefined
}

function songMissing(ref: string): string {
  const some = db
    .all('songs')
    .filter((s) => !s.trashedAt && s.status === 'done')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 8)
    .map((s) => `${s.title} (${s.id})`)
  return `No song or audio file “${ref}” — pass a song's id or title, or the id of an audio file (one attached in the chat works).${some.length ? ` Recent songs: ${some.join(', ')}.` : ''} Set it later with action "update" and \`song\`.`
}

function sceneFor(p: Production, ref: unknown): Scene | undefined {
  const r = lc(ref)
  if (!r) return p.scenes[p.scenes.length - 1]
  const n = /^#?(\d+)$/.exec(r)
  return p.scenes.find((s) => s.id === str(ref)) ?? (n ? p.scenes[Number(n[1]) - 1] : undefined) ?? p.scenes.find((s) => s.title.toLowerCase() === r) ?? p.scenes.find((s) => s.title.toLowerCase().includes(r))
}

function shotFor(p: Production, ref: unknown): Shot | undefined {
  const r = str(ref).trim()
  const n = /^#?(\d+)$/.exec(r)
  return p.shots.find((s) => s.id === r) ?? (n ? p.shots[Number(n[1]) - 1] : undefined)
}

function refFor(p: Production, ref: unknown, kind?: RefKind): Production['refs'][number] | undefined {
  const r = lc(ref)
  if (!r) return undefined
  const list = kind ? p.refs.filter((x) => x.kind === kind) : p.refs
  return list.find((x) => x.id === str(ref)) ?? list.find((x) => x.name.toLowerCase() === r) ?? list.find((x) => x.name.toLowerCase().includes(r))
}

// ─── Reports ─────────────────────────────────────────────────────────────────

function refLine(r: Production['refs'][number]): Record<string, unknown> {
  if (r.kind === 'character') {
    const c = r.characterId ? db.get('characters', r.characterId) : undefined
    const sheet = c ? Object.values(c.sheet).filter((id) => id && db.get('assets', id)).length : 0
    return { id: r.id, kind: r.kind, name: r.name, character: c?.id, portrait: !!(c && characterRefs(c, 1).length), sheet_panels: sheet, voice: !!(c && hasVoice(c.voice)), painting: !!r.pending, error: r.error, ...(r.bible ? { look: r.bible } : {}) }
  }
  const views = viewsOf(r.kind).map((v) => v.view)
  return { id: r.id, kind: r.kind, name: r.name, views_done: views.filter((v) => r.views[v as keyof typeof r.views] && db.get('assets', r.views[v as keyof typeof r.views]!)), views_missing: views.filter((v) => !r.views[v as keyof typeof r.views]), painting: r.pending ? Object.keys(r.pending.jobs) : undefined, error: r.error, ...(r.bible ? { look: r.bible } : {}) }
}

function shotLine(p: Production, s: Shot, start: number): string {
  const scene = p.scenes.findIndex((x) => x.id === s.sceneId) + 1
  const who = s.people.map((x) => `${x.name} ${x.side} facing ${x.facing}${x.action ? ` (${x.action.slice(0, 50)})` : ''}`).join('; ')
  const lines = (s.lines ?? []).map((l) => `${l.speaker} @${l.at ?? '?'}s: "${l.text.slice(0, 60)}"`).join(' ')
  const model = s.model ? `${useGen.getState().recipes.find((r) => r.id === s.model!.recipeId)?.name ?? s.model.recipeId} via ${s.model.path}` : 'no video model'
  const state = s.status === 'done' ? 'shot' : s.status === 'rendering' ? 'rendering' : s.status === 'error' ? `failed: ${s.error}` : s.keyframeAssetId ? 'keyframe ready' : 'planned'
  const checks = qaLine(s)
  return [`#${shotNo(p, s.id)} (${s.id}) scene ${scene} @${clock(start)} ${s.duration}s [${s.timing ?? ''}]`, cameraShort(s.camera), s.action.slice(0, 90), who, lines, s.lipSync ? 'lip sync' : '', s.continuity === 'continue' ? 'continues' : '', model, state, s.endFrameAssetId ? 'first → last frame' : '', checks ? `CHECKS: ${checks}` : '', s.qa?.review?.length ? `NEEDS A LOOK: ${s.qa.review.join(' / ')}` : '', s.notes?.length ? `NOTES: ${s.notes.join(' / ')}` : '']
    .filter(Boolean)
    .join(' | ')
}

function report(p: Production, opts: { shots?: ID[] } = {}): Record<string, unknown> {
  const { starts, total } = layout(p.shots)
  const song = songOf(p)
  const picked = opts.shots ? p.shots.filter((s) => opts.shots!.includes(s.id)) : p.shots
  return {
    production: { id: p.id, title: p.title, kind: PRODUCTION_KINDS[p.kind].label, logline: p.logline, look: p.look, aspect: p.aspect, runtime: `${clock(total)} of ${clock(p.target)} target`, shots: p.shots.length, song: song ? `${song.title}${song.bpm ? ` · ${song.bpm} BPM` : ''}` : undefined, timeline: p.timelineId },
    references: p.refs.map(refLine),
    scenes: p.scenes.map((s, i) => ({ n: i + 1, id: s.id, title: s.title, location: refOf(p, s.locationId)?.name, time: s.time, lighting: s.lighting, axis: s.axis })),
    shots: picked.map((s) => shotLine(p, s, starts[p.shots.indexOf(s)])),
    checks: p.checks,
    picture_checks: checksReport(p)
  }
}

/** The production's picture checks in a line an agent can pass on. */
function checksReport(p: Production): Record<string, unknown> {
  const q = qaSettings(p)
  return q.on
    ? { on: true, checked_by: inspectModelName(q.llm), first_last_frame: q.firstLast, takes_per_picture: q.attempts, takes_per_clip: q.clipAttempts }
    : { on: false, why: q.why, first_last_frame: q.firstLast }
}

// ─── Shot input ──────────────────────────────────────────────────────────────

function personOf(p: Production, raw: unknown): ShotPerson | undefined {
  if (typeof raw === 'string') raw = { name: raw }
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const name = str(pick(o, 'name', 'character', 'who', 'person')).trim()
  if (!name) return undefined
  const c = castCharacter(p, name)
  const side = lc(pick(o, 'side', 'position', 'screen_position', 'where'))
  return {
    name: c?.name ?? name,
    characterId: c?.id,
    side: /left/.test(side) ? 'left' : /right/.test(side) ? 'right' : 'center',
    depth: ['foreground', 'midground', 'background'].includes(lc(o.depth)) ? (lc(o.depth) as ShotPerson['depth']) : undefined,
    facing: facingOf(pick(o, 'facing', 'faces', 'direction', 'looking')),
    pose: str(pick(o, 'pose', 'posture', 'stance', 'starts')).trim() || undefined,
    action: str(pick(o, 'action', 'doing', 'does', 'activity', 'acting')).trim() || undefined,
    motion: str(pick(o, 'motion', 'movement', 'moves', 'then')).trim() || undefined,
    expression: str(pick(o, 'expression', 'emotion', 'face', 'feeling')).trim() || undefined
  }
}

function lineOf(p: Production, raw: unknown): DialogueLine | undefined {
  if (typeof raw === 'string') raw = { text: raw }
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const text = str(pick(o, 'text', 'line', 'words', 'lyric', 'lyrics', 'says')).trim()
  if (!text) return undefined
  const speaker = str(pick(o, 'speaker', 'character', 'name', 'who', 'by'))
  const c = castCharacter(p, speaker)
  const at = typeof o.at === 'number' && o.at >= 0 ? o.at : undefined
  return { speaker: c?.name ?? (speaker.trim() || 'Someone'), characterId: c?.id, text, at, thought: bool(o.thought) || undefined, sung: bool(pick(o, 'sung', 'sings', 'singing')) || undefined }
}

/** A shot from the model's words, on top of `base` (an update keeps what isn't given). */
function shotOf(p: Production, raw: Record<string, unknown>, base?: Shot): Shot {
  const has = (k: string): boolean => raw[k] !== undefined && raw[k] !== null
  const size = has('size') ? sizeOf(raw.size, base?.camera.size) : (base?.camera.size ?? 'ms')
  const camera = {
    size,
    angle: has('angle') ? angleOf(raw.angle) : (base?.camera.angle ?? 'eye'),
    lens: has('lens') ? lensOf(raw.lens, size) : (base?.camera.lens ?? lensOf(undefined, size)),
    move: has('move') ? moveOf(raw.move) : (base?.camera.move ?? 'static'),
    speed: has('speed') && SPEEDS.includes(lc(raw.speed) as MoveSpeed) ? (lc(raw.speed) as MoveSpeed) : base?.camera.speed,
    focus: has('focus') ? str(raw.focus).trim() || undefined : base?.camera.focus,
    framing: has('framing') ? str(raw.framing).trim() || undefined : base?.camera.framing
  }
  const scene = has('scene') ? sceneFor(p, raw.scene) : undefined
  let fixed = has('duration') ? num(raw.duration, 0.3, 60, 0) : undefined
  const beat = p.kind === 'music-video' ? beatFor(p) : undefined
  if (fixed && beat) fixed = Math.max(1, Math.round(fixed / beat)) * beat
  const model = has('model') && str(raw.model) && str(raw.model) !== 'auto' ? str(raw.model) : undefined
  const path = ['keyframe', 'reference', 'continue', 'text'].includes(lc(raw.path)) ? (lc(raw.path) as NonNullable<Shot['model']>['path']) : undefined
  return {
    id: base?.id ?? nanoid(8),
    sceneId: scene?.id ?? base?.sceneId ?? p.scenes[p.scenes.length - 1]?.id ?? '',
    title: has('title') ? str(raw.title).trim() || undefined : base?.title,
    action: has('action') ? str(raw.action).trim() : (base?.action ?? ''),
    duration: fixed ?? base?.duration ?? 0,
    fixedDuration: fixed !== undefined ? fixed > 0 : base?.fixedDuration,
    camera,
    people: has('people') ? (Array.isArray(raw.people) ? raw.people : []).map((x) => personOf(p, x)).filter((x): x is ShotPerson => !!x) : (base?.people ?? []),
    props: has('props') ? list(raw.props).map((n) => refFor(p, n, 'prop')?.id).filter((x): x is ID => !!x) : base?.props,
    view: has('view') && VIEWS.includes(lc(raw.view) as LocationView) ? (lc(raw.view) as LocationView) : base?.view,
    lines: has('lines') ? (Array.isArray(raw.lines) ? raw.lines : []).map((x) => lineOf(p, x)).filter((x): x is DialogueLine => !!x) : base?.lines,
    lipSync: has('lip_sync') ? bool(raw.lip_sync) : base?.lipSync,
    sound: has('sound') ? str(raw.sound).trim() || undefined : base?.sound,
    transition: has('transition') && TRANSITIONS.includes(lc(raw.transition) as Transition) ? (lc(raw.transition) as Transition) : base?.transition,
    continuity: has('continuity') ? (lc(raw.continuity) === 'continue' ? 'continue' : 'new') : base?.continuity,
    model: model ? { recipeId: model, path: path ?? base?.model?.path ?? 'keyframe', reason: 'Chosen by the Director.', locked: true } : lc(raw.model) === 'auto' ? undefined : base?.model,
    status: base?.status ?? 'planned',
    jobs: base?.jobs,
    keyframeAssetId: base?.keyframeAssetId,
    clipAssetId: base?.clipAssetId,
    guideAssetId: base?.guideAssetId,
    placed: base?.placed,
    footage: base?.footage,
    imageRefs: base?.imageRefs,
    refVideo: base?.refVideo,
    audioRefs: base?.audioRefs,
    // Last, so the user's footage / start frame win over what the shot had.
    ...shotMedia(raw, base)
  }
}

/** The user's own media on a shot: footage cut in as it is, a start frame, reference pictures / clip / sounds. */
function shotMedia(raw: Record<string, unknown>, base?: Shot): Partial<Shot> {
  const out: Partial<Shot> = {}
  const footage = assetsOf(pick(raw, 'footage', 'use_video', 'video_clip', 'clip_asset'), 'video')[0]
  if (footage) Object.assign(out, { footage: true, clipAssetId: footage, status: 'done' as const })
  const start = assetsOf(pick(raw, 'start_frame', 'first_frame', 'keyframe', 'start_image'), 'image')[0]
  if (start) out.keyframeAssetId = start
  const pics = assetsOf(pick(raw, 'reference_images', 'images', 'pictures', 'photos', 'image_refs'), 'image')
  if (pics.length) out.imageRefs = [...new Set([...(base?.imageRefs ?? []), ...pics])].slice(0, 6)
  const motion = assetsOf(pick(raw, 'reference_video', 'motion_video', 'ref_video', 'video_reference'), 'video')[0]
  if (motion) out.refVideo = motion
  const sounds = assetsOf(pick(raw, 'sounds', 'audio_refs', 'reference_audio', 'sound_refs'), 'audio')
  if (sounds.length) out.audioRefs = [...new Set([...(base?.audioRefs ?? []), ...sounds])].slice(0, 3)
  return out
}

function sceneOf(p: Production, raw: Record<string, unknown>, base?: Scene): Scene {
  const has = (k: string): boolean => raw[k] !== undefined && raw[k] !== null
  const loc = has('location') ? refFor(p, raw.location, 'location') : undefined
  const names = (v: unknown): string[] => list(v).map((n) => castCharacter(p, n)?.name ?? n)
  const axis = has('left') || has('right') ? { left: names(raw.left), right: names(raw.right) } : base?.axis
  return {
    id: base?.id ?? nanoid(8),
    title: has('title') ? str(raw.title).trim() || 'Scene' : (base?.title ?? 'Scene'),
    locationId: has('location') ? loc?.id : base?.locationId,
    time: has('time') ? str(raw.time).trim() : (base?.time ?? 'day'),
    lighting: has('lighting') ? str(raw.lighting).trim() : (base?.lighting ?? ''),
    weather: has('weather') ? str(raw.weather).trim() || undefined : base?.weather,
    mood: has('mood') ? str(raw.mood).trim() || undefined : base?.mood,
    palette: has('palette') ? str(raw.palette).trim() || undefined : base?.palette,
    summary: has('summary') ? str(raw.summary).trim() || undefined : base?.summary,
    axis
  }
}

const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')

// ─── Tools ───────────────────────────────────────────────────────────────────

const askUser: AppTool = {
  spec: {
    name: 'ask_user',
    group: 'app',
    core: true,
    description:
      'Ask the user a question with options they can tap (a card in the chat) — for choices that are genuinely theirs (style, length, which song, who is in it). Give 2–6 short options; they can also answer in their own words. After asking, END YOUR TURN and wait for the answer — it arrives as their next message. Ask a few related questions in one go by calling it several times in one step.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' }, description: '2–6 short answers.' },
        multiple: { type: 'boolean', description: 'They may pick several.' },
        why: { type: 'string', description: 'One short line on why it matters (shown under the question).' }
      },
      required: ['question']
    }
  },
  ui: { running: 'Asking', done: 'Asked', icon: MessageCircleQuestion, detail: 'question' },
  run: async (args, ctx) => {
    const q = str(args.question).trim()
    if (!q) return fail('Say what to ask.')
    if (ctx.voice) return ok({ asked: q, next: 'You are talking out loud: ask it in one short spoken sentence (with the options) and wait for their answer.' })
    return ok({ asked: q, options: list(args.options).slice(0, 6), next: 'The question card is showing. End your turn now and wait — their answer comes as their next message.' })
  }
}

const openDirectorTool: AppTool = {
  spec: {
    name: 'open_director',
    group: 'director',
    description: 'Open the Director’s floating window on this chat (its chat or its Board: references, scenes, shots and their status), and place it: docked left / right (full height), in a corner, filling the window, or floating.',
    parameters: {
      type: 'object',
      properties: {
        tab: { type: 'string', enum: ['chat', 'board'] },
        place: { type: 'string', enum: ['left', 'right', 'full', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'float'] }
      }
    }
  },
  ui: { running: 'Opening the Director', done: 'Opened the Director', icon: Clapperboard },
  run: async (args, ctx) => {
    if (!useDirector.getState().hosted) return fail('The Director’s window opens in Stitch on the PC and on tablets — this phone’s screen is too small for it. Every Director tool still works from this chat (productions, sheets, shots, renders, the cut).')
    openDirector({ chatId: ctx.chatId && !ctx.chatId.startsWith('sub_') ? ctx.chatId : undefined, tab: lc(args.tab) === 'board' ? 'board' : lc(args.tab) === 'chat' ? 'chat' : undefined })
    const SNAP: Record<string, Snap | null> = { left: 'left', right: 'right', full: 'max', 'top-left': 'tl', 'top-right': 'tr', 'bottom-left': 'bl', 'bottom-right': 'br', float: null }
    const where = SNAP[lc(args.place)]
    if (where !== undefined) {
      const d = useDirector.getState()
      d.set({ place: { ...d.place, snap: where ?? undefined } })
    }
    return ok({ opened: true, ...(where !== undefined ? { placed: lc(args.place) } : {}) })
  }
}

const openSystemDirectorTool: AppTool = {
  spec: {
    name: 'open_system_director',
    group: 'app',
    description: 'Open the System Director’s floating window (the built-in agent that knows every page, button and setting and changes anything, with a restore point before each change) — optionally on a new conversation.',
    parameters: { type: 'object', properties: { fresh: { type: 'boolean', description: 'Start a new conversation.' } } }
  },
  ui: { running: 'Opening the System Director', done: 'Opened the System Director', icon: Compass },
  run: async (args) => {
    const { openSystemDirector, useSystemDirector } = await import('@/features/system/store')
    if (!useSystemDirector.getState().hosted) return fail('The System Director’s window opens in Stitch on the PC and on tablets — on a phone, start a chat with the System Director agent instead.')
    openSystemDirector({ fresh: args.fresh === true })
    return ok({ opened: true })
  }
}

const productionTool: AppTool = {
  spec: {
    name: 'production',
    group: 'director',
    description:
      'Productions the Director plans and shoots. action: list | get (the full report: references, scenes, every shot with timing, camera, model, status and the checks) | create (title, kind, logline, look, aspect, target_seconds, song for music videos) | update | use (make it this chat’s production) | delete. The chat’s production is used when `production` is left out.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'use', 'delete'] },
        production: { type: 'string', description: 'Id or title (default: this chat’s).' },
        title: { type: 'string' },
        kind: { type: 'string', enum: KINDS },
        logline: { type: 'string', description: 'The idea in a sentence or two.' },
        look: { type: 'string', description: 'The visual style every frame shares (medium, rendering, palette, film stock / animation style).' },
        aspect: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '21:9'] },
        target_seconds: { type: 'number' },
        song: { type: 'string', description: 'Music videos: the song the cut follows — a song id or title, or the id of an audio file (e.g. one attached in the chat; it becomes a song).' },
        bpm: { type: 'number', description: 'Tempo when the song has none.' },
        lip_sync: { type: 'boolean', description: 'Lip-sync dialogue by default.' },
        image_model: { type: 'string', description: 'Recipe id for this production’s keyframes and sheets ("auto" = Settings → Images → Director, which is the image editor with references unless the user chose another).' },
        image_settings: {
          type: 'object',
          description:
            'The image model’s settings: model (its checkpoint / model file, by name), loras ([{ name, strength }] or names — found among the installed ones by file or Civitai name; find_models / search_civitai + download_model for others), sampler, steps, cfg… With loras and no image_model, the model they were made for. The LoRAs’ trigger words are added to the look.'
        },
        video_model: { type: 'string', description: 'Recipe id every shot prefers ("auto" = picked per shot).' },
        checks: {
          type: 'object',
          description: 'Picture checks (on by default whenever a model that can see is set up): a model that can see checks every keyframe, last frame, clip and sheet picture before the next step and repairs or remakes what fails. on, first_last (clips from the keyframe to a last frame made from it; default on), takes (most takes per picture, default 4), keep_rejects (default false: turned-down takes go to the Recycle Bin).',
          properties: { on: { type: 'boolean' }, first_last: { type: 'boolean' }, takes: { type: 'number' }, keep_rejects: { type: 'boolean' } }
        },
        notes: { type: 'string' },
        confirm: { type: 'boolean', description: 'delete: only after the user said yes.' }
      },
      required: ['action']
    }
  },
  ui: { running: 'Working on the production', done: 'Updated the production', icon: Film, detail: 'title' },
  run: async (input, ctx) => {
    try {
      await loadProductions()
      const args = productionArgs(input)
      const action = lc(args.action)
      if (action === 'list') return ok({ productions: db.all('productions').sort((a, b) => b.updatedAt - a.updatedAt).map((p) => ({ id: p.id, title: p.title, kind: p.kind, shots: p.shots.length, done: p.shots.filter((s) => s.clipAssetId).length, runtime: clock(layout(p.shots).total) })) })
      const songRef = str(args.song).trim()
      const song = await resolveSong(songRef)
      // A song that can't be found never stops the production: it's made without it and the note says how to add it.
      const songNote = songRef && !song ? { songNote: songMissing(songRef) } : {}
      const chatId = ctx.chatId && !ctx.chatId.startsWith('sub_') ? ctx.chatId : undefined
      if (action === 'create') {
        const kind = kindOf(args.kind, !!song)
        const p = await createProduction(
          { title: str(args.title) || 'Untitled production', kind, logline: str(args.logline), look: str(args.look), aspect: str(args.aspect) || undefined, target: typeof args.target_seconds === 'number' ? args.target_seconds : undefined, songId: song?.id, bpm: typeof args.bpm === 'number' ? args.bpm : undefined, lipSync: args.lip_sync === undefined ? undefined : bool(args.lip_sync), notes: str(args.notes) || undefined },
          chatId
        )
        const img = await imageArgs(args, undefined)
        if (str(args.image_model) || str(args.video_model) || img) await updateProduction(p.id, (cur) => withModels(cur, args, img))
        if (args.checks && typeof args.checks === 'object') await updateProduction(p.id, (cur) => withChecks(cur, args.checks as Record<string, unknown>))
        const vocals = await prepareVocals(getProduction(p.id)!)
        return ok({ created: report(getProduction(p.id)!), ...imageNotes(img), ...songNote, ...vocals, next: 'Add reference sheets for the cast, places and props (reference_sheet), then scenes and shots — or make_music_video to have the rest done in one go.' })
      }
      const p = findProduction(str(args.production) || undefined, chatId)
      if (!p) return noProduction()
      if (action === 'get') return ok(report(p))
      if (action === 'use') {
        if (!chatId) return fail('Only a chat can use a production.')
        await db.patch('chats', chatId, { productionId: p.id })
        await updateProduction(p.id, (cur) => ({ ...cur, chatId }))
        return ok({ using: p.title })
      }
      if (action === 'delete') {
        if (!confirmed(args, ctx, 'unsafe')) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `Deleting the production “${p.title}” (its pictures, clips and timeline stay). Ask the user; call again with confirm: true after a yes.` }) }
        await deleteProduction(p.id)
        return ok({ deleted: p.title, note: 'Its run (if any) stopped and its renders still going were canceled.' })
      }
      if (action === 'update') {
        const img = await imageArgs(args, imageOf(p)?.recipeId)
        const next = await updateProduction(p.id, (cur) =>
          withModels(
            {
              ...cur,
              ...(str(args.title) ? { title: str(args.title) } : {}),
              ...(str(args.kind) ? { kind: kindOf(args.kind, !!(song ?? songOf(cur))) } : {}),
              ...(args.logline !== undefined ? { logline: str(args.logline) } : {}),
              ...(args.look !== undefined ? { look: str(args.look) } : {}),
              ...(str(args.aspect) ? { aspect: str(args.aspect) } : {}),
              ...(typeof args.target_seconds === 'number' ? { target: args.target_seconds } : {}),
              ...(song ? { songId: song.id } : {}),
              ...(typeof args.bpm === 'number' ? { bpm: args.bpm } : {}),
              ...(args.lip_sync !== undefined ? { lipSync: bool(args.lip_sync) } : {}),
              ...(args.notes !== undefined ? { notes: str(args.notes) } : {})
            },
            args,
            img
          )
        )
        if (args.checks && typeof args.checks === 'object') await updateProduction(p.id, (cur) => withChecks(cur, args.checks as Record<string, unknown>))
        const vocals = song ? await prepareVocals(next) : {}
        return ok({ ...report(next), ...imageNotes(img), ...songNote, ...vocals })
      }
      return fail('action: list, get, create, update, use or delete.')
    } catch (err) {
      return failed(err)
    }
  }
}

/** The `checks` argument onto the production. */
function withChecks(p: Production, c: Record<string, unknown>): Production {
  const takes = typeof c.takes === 'number' ? Math.max(1, Math.min(8, Math.round(c.takes))) : undefined
  return {
    ...p,
    qa: {
      ...p.qa,
      ...(c.on !== undefined || c.enabled !== undefined ? { enabled: bool(c.on ?? c.enabled) } : {}),
      ...(c.first_last !== undefined ? { firstLast: bool(c.first_last) } : {}),
      ...(takes ? { attempts: takes, clipAttempts: Math.max(2, Math.round(takes * 0.75)) } : {}),
      ...(c.keep_rejects !== undefined ? { keepRejects: bool(c.keep_rejects) } : {})
    }
  }
}

/** The production tool's arguments in the tool's own words. */
function productionArgs(a: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = { ...a }
  o.title = pick(a, 'title', 'name')
  o.logline = pick(a, 'logline', 'description', 'idea', 'brief', 'concept', 'story', 'synopsis')
  o.look = pick(a, 'look', 'style', 'visual_style', 'aesthetic', 'art_style')
  const target = numberOf(pick(a, 'target_seconds', 'target', 'length', 'duration', 'seconds', 'length_seconds', 'runtime'))
  o.target_seconds = target
  o.song = pick(a, 'song', 'song_id', 'audio', 'audio_id', 'audio_file', 'track', 'music', 'file')
  o.action = actionOf(
    a.action,
    { new: 'create', make: 'create', start: 'create', add: 'create', show: 'get', status: 'get', report: 'get', read: 'get', view: 'get', edit: 'update', set: 'update', change: 'update', modify: 'update', select: 'use', switch: 'use', open: 'use', attach: 'use', remove: 'delete', all: 'list' },
    o.title || o.song ? 'create' : 'get'
  )
  return o
}

/** The kind of production in the model's own words; a song makes it a music video. */
function kindOf(v: unknown, song: boolean): ProductionKind {
  const k = lc(v)
  if (KINDS.includes(k as ProductionKind)) return k as ProductionKind
  if (/music|mv|clip/.test(k)) return 'music-video'
  if (/ad|commercial|promo/.test(k)) return 'advert'
  if (/anime|cartoon|animation/.test(k)) return 'anime'
  if (/episode|show|series|tv/.test(k)) return 'episode'
  if (/film|movie|short|cinema/.test(k)) return 'movie'
  return song ? 'music-video' : 'movie'
}

/**
 * A music video lip-syncs to its song's vocals: start splitting them now when the stem splitter is there (the shots
 * need them by the time clips render); otherwise say what installing it takes.
 */
async function prepareVocals(p: Production): Promise<Record<string, unknown>> {
  const song = songOf(p)
  if (!song || p.kind !== 'music-video' || p.lipSync === false) return {}
  const ready = await vocalsReady(p)
  if (!ready.ok) return { lip_sync: `${ready.install} Ask the user before the clips render; then call render_shots / make_music_video with install_tools: true.` }
  void vocalsOf(song.id).catch(() => {})
  return {}
}

type ImageArgs = Awaited<ReturnType<typeof imageSettingsFrom>>

/** `image_settings` resolved against the installed files (the model it's for: `image_model`, else the production's). */
async function imageArgs(args: Record<string, unknown>, current: string | undefined): Promise<ImageArgs | undefined> {
  if (!args.image_settings || typeof args.image_settings !== 'object') return undefined
  const named = str(args.image_model)
  const given = named && named !== 'auto' && useGen.getState().recipes.some((r) => r.id === named && r.kind === 'image')
  return imageSettingsFrom(args.image_settings, given ? named : current, !!given)
}

/** What a result says about image settings: LoRAs it couldn't find, trigger words it added to the look. */
function imageNotes(img: ImageArgs | undefined): Record<string, unknown> {
  if (!img) return {}
  return {
    ...(img.unknown.length ? { not_installed: img.unknown, next: 'find_models / search_civitai for these, then download_model (ask first).' } : {}),
    ...(img.triggers.length ? { trigger_words_added_to_look: img.triggers } : {}),
    ...(img.notes.length ? { image_notes: img.notes } : {})
  }
}

function withModels(p: Production, args: Record<string, unknown>, settings?: ImageArgs): Production {
  const recipes = useGen.getState().recipes
  const img = str(args.image_model)
  const vid = str(args.video_model)
  let image = img ? (img === 'auto' ? undefined : recipes.some((r) => r.id === img && r.kind === 'image') ? { recipeId: img, params: p.image?.recipeId === img ? p.image.params : undefined } : p.image) : p.image
  let look = p.look
  if (settings) {
    // The model the settings are for (named, the production's, or the one its LoRAs were made for).
    const recipeId = settings.recipeId ?? image?.recipeId
    if (recipeId) image = { recipeId, params: { ...(image?.recipeId === recipeId ? image.params : {}), ...settings.params } }
    // A LoRA works through its trigger words: they go into the look every keyframe prompt carries.
    const missing = settings.triggers.filter((t) => !(look ?? '').toLowerCase().includes(t.toLowerCase()))
    if (missing.length) look = [look?.trim(), missing.join(', ')].filter(Boolean).join(', ')
  }
  return {
    ...p,
    look,
    image,
    ...(vid ? { videoRecipeId: vid === 'auto' ? undefined : recipes.some((r) => r.id === vid && r.kind === 'video') ? vid : p.videoRecipeId } : {})
  }
}

const referenceTool: AppTool = {
  spec: {
    name: 'reference_sheet',
    group: 'director',
    generative: true,
    description:
      'Reference sheets keep a production consistent, each in its own stack. kind character = a Stitch character (an existing one by name, else made from `description`): paint = portrait in the production’s look → character sheet → a voice when `voice`. kind location = six empty views (wide, reverse, side, high, close, night); prop (props, vehicles, creatures) = front, three-quarter, side, back, top, detail; style = a key frame of the look. action: check (names → what already exists: saved characters with their portrait / sheet / voice, sheets painted for other productions — do this first and ask whether to use them) | list | add (kind, name, description — what exists is used as it is, only what’s missing is painted, unless paint: false; `new: true` = a new one even if one exists; several at once with `sheets`: [{ kind, name, description }…]) | paint (one sheet by name: what it’s missing, `views`, or `again: true` to regenerate it; no name = every sheet not painted yet) | remove. Shots wait for sheets that are still painting.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check', 'list', 'add', 'paint', 'remove'] },
        production: { type: 'string' },
        kind: { type: 'string', enum: ['character', 'location', 'prop', 'style'] },
        name: { type: 'string' },
        description: { type: 'string', description: 'What it looks like — concrete visual detail (for characters: age, build, face, hair, outfit, colours, marks).' },
        image: { type: 'string', description: 'The user’s own picture (an attached image’s id): a character’s reference photo — their sheet is made from it — or the first view of a place / prop / style.' },
        voice_sample: { type: 'string', description: 'Characters: a recording of their voice (an attached audio’s id) — they speak with it.' },
        character: { type: 'string', description: 'An existing Stitch character (name or id) for a character sheet.' },
        views: { type: 'array', items: { type: 'string' } },
        voice: { type: 'boolean', description: 'Characters: also design their voice (they speak in the production).' },
        paint: { type: 'boolean', description: 'add: paint what it’s missing right away (default true) — a saved character keeps their own portrait and sheet.' },
        again: { type: 'boolean', description: 'paint: regenerate it — every view, or for a character a new portrait and sheet — not just what’s missing.' },
        new: { type: 'boolean', description: 'add: make a new one even when a saved character / a sheet of that name exists (else what exists is used as it is).' },
        names: { type: 'array', items: { type: 'string' }, description: 'check: the names to look up.' },
        sheets: {
          type: 'array',
          description: 'add: several sheets in one call.',
          items: { type: 'object', properties: { kind: { type: 'string', enum: ['character', 'location', 'prop', 'style'] }, name: { type: 'string' }, description: { type: 'string' }, character: { type: 'string' }, image: { type: 'string' }, voice_sample: { type: 'string' }, voice: { type: 'boolean' } }, required: ['name'] }
        }
      },
      required: ['action']
    }
  },
  // check / list / remove don't paint; add paints what's missing unless paint: false.
  generativeCall: (a) => {
    const action = String(a.action ?? '').toLowerCase().trim().replace(/[\s_-]+/g, ' ')
    if (/^(check|find|lookup|exists|search|list|show|get|remove|delete)$/.test(action)) return false
    if (!action && !String(a.name ?? '').trim() && !(Array.isArray(a.sheets) && a.sheets.length)) return false
    return !(a.paint === false && /^(add|create|new|make|)$/.test(action))
  },
  ui: { running: 'Making reference sheets', done: 'Made reference sheets', icon: Layers, detail: 'name' },
  run: async (input, ctx) => {
    try {
      const found = await productionFor(input, ctx)
      const batch = objects(pick(input, 'sheets', 'refs', 'references', 'items', 'characters', 'locations', 'props', 'cast', 'places'))
      const wantsCheck = /^(check|find|lookup|exists|search)$/.test(lc(input.action))
      if (!found && !wantsCheck) return noProduction()
      // (`check` also works before there's a production.)
      const p: Production = found ?? { id: '', title: '', kind: 'movie', logline: '', look: '', aspect: '16:9', target: 60, refs: [], scenes: [], shots: [], createdAt: 0, updatedAt: 0 }
      const args: Record<string, unknown> = { ...input, description: pick(input, 'description', 'look', 'appearance', 'details', 'desc', 'prompt'), kind: pick(input, 'kind', 'type', 'category') }
      const action = actionOf(input.action, { create: 'add', new: 'add', make: 'add', render: 'paint', generate: 'paint', draw: 'paint', repaint: 'paint', regenerate: 'paint', redo: 'paint', delete: 'remove', show: 'list', get: 'list', find: 'check', lookup: 'check', exists: 'check', search: 'check' }, batch.length || str(input.name) ? 'add' : 'list')
      if (action === 'list') return ok({ references: p.refs.map(refLine) })
      if (action === 'check') {
        // What already exists for these names: saved characters with their pictures, this production's sheets, and
        // places / props / looks painted for other productions — before offering to make new ones.
        const names = [...new Set([...list(input.names), ...list(pick(input, 'name', 'character')), ...batch.map((x) => str(pick(x, 'name', 'character')))].filter(Boolean))]
        if (!names.length) return fail('Say which names to check (names).')
        const found = names.map((n) => {
          const q = n.toLowerCase()
          const saved = db
            .all('characters')
            .filter((c) => c.name.toLowerCase() === q || c.name.toLowerCase().includes(q))
            .slice(0, 4)
            .map((c) => ({ id: c.id, name: c.name, portrait: characterRefs(c, 1).length > 0, sheet_panels: Object.values(c.sheet).filter((id) => id && db.get('assets', id)).length, voice: hasVoice(c.voice), look: c.appearance?.slice(0, 120) || undefined, ...(c.fromStory ? { from_story: true } : {}) }))
          const here = p.refs.filter((r) => r.name.toLowerCase() === q).map(refLine)
          const elsewhere = (['location', 'prop', 'style'] as RefKind[]).flatMap((k) => sheetElsewhere(p.id, k, n).slice(0, 2).map((x) => ({ production: x.production.title, kind: k, views: Object.values(x.ref.views).filter((id) => id && db.get('assets', id)).length })))
          return { name: n, saved_characters: saved, in_this_production: here, painted_for_other_productions: elsewhere }
        })
        return ok({
          found,
          next: 'Where something exists, ask the user (ask_user): use it as it is (reference_sheet add with character: <id>, or the same name — nothing is repainted), regenerate it (paint with again: true), or make a new one (add with new: true).'
        })
      }
      if (action === 'add') {
        // One sheet, or several in one call ([{ kind, name, description }…]); painted right away unless paint: false.
        const items: Record<string, unknown>[] = batch.length ? batch.map((x) => ({ ...x, description: pick(x, 'description', 'look', 'appearance', 'details', 'desc'), kind: pick(x, 'kind', 'type', 'category') ?? args.kind })) : [args]
        const added: Record<string, unknown>[] = []
        const jobIds: ID[] = []
        for (const item of items) {
          const paint = item.paint === undefined ? args.paint === undefined || bool(args.paint) : bool(item.paint)
          const r = await addSheet(p, { ...item, views: item.views ?? args.views, voice: item.voice ?? args.voice }, paint)
          jobIds.push(...r.jobs)
          ctx.onJobs?.(jobIds)
          added.push(r.line)
        }
        return ok({ added, note: 'Sheets paint in the background; shots wait for them before their keyframes.' }, { jobIds })
      }
      const ref = refFor(p, pick(args, 'name', 'character', 'sheet', 'id'), (['character', 'location', 'prop', 'style'].includes(lc(args.kind)) ? lc(args.kind) : undefined) as RefKind | undefined)
      if (action === 'paint' && !ref && !str(pick(args, 'name', 'character', 'sheet', 'id'))) {
        // "Paint them": every sheet that isn't painted yet.
        const todo = p.refs.filter((r) => !refPainted(r))
        const jobIds: ID[] = []
        const started: string[] = []
        for (const r of todo) {
          const res = await paintRef(p.id, r.id, { voice: bool(args.voice), missing: true })
          jobIds.push(...res.jobs)
          started.push(...res.started)
        }
        ctx.onJobs?.(jobIds)
        return ok({ painting: started.length ? started : 'Every sheet is already painted.' }, { jobIds })
      }
      if (!ref) return fail(`No reference sheet called “${str(pick(args, 'name', 'character'))}” in ${p.title}. It has: ${p.refs.map((r) => r.name).join(', ') || 'none yet'} — add it first (action add).`)
      if (action === 'paint') {
        // What it's missing — or every view again with `again`, or the views named.
        const r = await paintRef(p.id, ref.id, { only: list(args.views), voice: bool(args.voice), missing: !list(args.views).length && !bool(args.again), again: bool(args.again) })
        ctx.onJobs?.(r.jobs)
        return ok({ painting: r.started, note: 'Views land on the sheet as they finish (and in its own stack in Assets).' }, { jobIds: r.jobs })
      }
      if (action === 'remove') {
        await removeRef(p.id, ref.id)
        return ok({ removed: ref.name, note: ref.kind === 'character' ? 'The Stitch character stays.' : 'Its pictures stay in the library.' })
      }
      return fail('action: list, add, paint or remove.')
    } catch (err) {
      return failed(err)
    }
  }
}

/**
 * Add one reference sheet from the model's words: its kind (said, or worked out), the user's own picture (a character's
 * reference photo, else the sheet's first view) and voice recording, and — `paint` — what it's missing painted (a saved
 * character's own portrait and sheet are kept as they are).
 */
async function addSheet(p: Production, item: Record<string, unknown>, paint: boolean): Promise<{ ref: Production['refs'][number]; line: Record<string, unknown>; jobs: ID[] }> {
  const fresh_ = bool(pick(item, 'new', 'fresh', 'make_new'))
  const known = str(item.character) ? castCharacter(p, str(item.character)) : undefined
  const name = str(pick(item, 'name', 'title', 'character')) || known?.name || 'Untitled'
  const description = str(pick(item, 'description', 'look', 'appearance', 'details', 'desc'))
  const kind = refKindOf(p, name, description, pick(item, 'kind', 'type', 'category'))
  // `new`: a brand-new character even when one of that name is saved (else the saved one joins with its pictures).
  const made = fresh_ && kind === 'character' && !known ? await createCharacter({ name, appearance: description || undefined, detail: 'compact' }) : undefined
  const ref = await addRef(p.id, { kind, name, description, characterId: made?.id ?? known?.id })
  // The user's own picture: a character's reference (their sheet is edited from it), else the sheet's first view
  // (the others are made from it). A recording: the character's voice, cloned.
  const photo = assetsOf(pick(item, 'image', 'photo', 'picture', 'reference', 'reference_image', 'portrait', 'images'), 'image')[0]
  // A place / prop / look painted for another production is reused as it is — unless `new`, or the user gave a
  // photo of this one (its views are made from the photo).
  const borrowed = !fresh_ && !photo && kind !== 'character' ? await borrowViews(p.id, ref.id) : undefined
  const sample = assetsOf(pick(item, 'voice_sample', 'voice_clip', 'sample', 'audio', 'voice_audio', 'recording'), 'audio')[0]
  let only = list(item.views)
  if (kind === 'character' && ref.characterId) {
    const c = db.get('characters', ref.characterId)
    if (c && photo) await db.patch('characters', c.id, { referenceAssetId: photo })
    if (c && sample) await db.patch('characters', c.id, { voice: { ...(c.voice ?? {}), sampleAssetId: sample } })
  } else if (photo) {
    await setRefView(p.id, ref.id, firstViewOf(kind), photo)
    if (!only.length) only = viewsOf(kind).map((v) => v.view).filter((v) => v !== firstViewOf(kind))
  }
  const fresh = getProduction(p.id)!.refs.find((x) => x.id === ref.id) ?? ref
  const reused = borrowed ? { reused: `the views painted for ${borrowed}` } : kind === 'character' && !made && refPainted(fresh) ? { reused: 'their own portrait and sheet' } : {}
  if (!paint) return { ref: fresh, line: { ...refLine(fresh), ...reused, ...(refPainted(fresh) ? {} : { next: 'paint it (reference_sheet action paint) when ready.' }) }, jobs: [] }
  const r = await paintRef(p.id, ref.id, { only: only.length ? only : undefined, missing: !only.length, voice: bool(item.voice) })
  const after = getProduction(p.id)!.refs.find((x) => x.id === ref.id) ?? fresh
  return { ref: after, line: { ...refLine(after), ...reused, painting: r.jobs.length || r.started.length ? r.started : 'nothing missing — it keeps its own pictures' }, jobs: r.jobs }
}


const scenesTool: AppTool = {
  spec: {
    name: 'scenes',
    group: 'director',
    description:
      'Scenes of the production: where (a location sheet), when and in what light, and the 180° line — who stays screen-left / screen-right for the whole scene. action: set (replace all, in order) | add | update (by id or number) | remove. Shots belong to a scene.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'add', 'update', 'remove'] },
        production: { type: 'string' },
        scenes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'update / remove: id or number.' },
              title: { type: 'string' },
              location: { type: 'string', description: 'A location sheet’s name.' },
              time: { type: 'string', description: '"night", "golden hour", "overcast noon".' },
              lighting: { type: 'string', description: 'Key light, quality, colour ("hard low sun from screen-right, warm; cool fill").' },
              weather: { type: 'string' },
              mood: { type: 'string' },
              palette: { type: 'string' },
              summary: { type: 'string' },
              left: { type: 'array', items: { type: 'string' }, description: 'Who stays screen-left.' },
              right: { type: 'array', items: { type: 'string' }, description: 'Who stays screen-right.' }
            }
          }
        }
      },
      required: ['scenes']
    }
  },
  ui: { running: 'Blocking scenes', done: 'Blocked scenes', icon: Boxes },
  run: async (input, ctx) => {
    try {
      let p = await productionFor(input, ctx)
      if (!p) return noProduction()
      const rawItems = pick(input, 'scenes', 'scene', 'items', 'list')
      const items = (Array.isArray(rawItems) ? rawItems : rawItems !== undefined ? [rawItems] : [])
        .map((x) => (typeof x === 'string' ? { title: x } : x))
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .map((x): Record<string, unknown> => ({
          ...x,
          title: pick(x, 'title', 'name', 'scene'),
          location: pick(x, 'location', 'place', 'setting', 'where'),
          time: pick(x, 'time', 'time_of_day', 'when'),
          lighting: pick(x, 'lighting', 'light', 'lights'),
          summary: pick(x, 'summary', 'description', 'what', 'action')
        }))
      const action = actionOf(input.action, { create: 'add', new: 'add', append: 'add', replace: 'set', edit: 'update', change: 'update', modify: 'update', delete: 'remove' }, p.scenes.length ? 'add' : 'set')
      // A place named that has no sheet yet gets one (painted with the others — reference_sheet paint, or
      // make_music_video), so the scene has somewhere to be.
      const newPlaces: string[] = []
      if (action !== 'remove') {
        for (const x of items) {
          const where = str(x.location).trim()
          if (!where || refFor(p, where, 'location')) continue
          await addRef(p.id, { kind: 'location', name: where, description: str(x.summary) })
          newPlaces.push(where)
          p = getProduction(p.id)!
        }
      }
      const next = await updateProduction(p.id, (cur) => {
        if (action === 'set') {
          const scenes = items.map((x, i) => sceneOf(cur, x, cur.scenes[i]))
          return { ...cur, scenes, shots: cur.shots.map((s) => (scenes.some((x) => x.id === s.sceneId) ? s : { ...s, sceneId: scenes[0]?.id ?? '' })) }
        }
        if (action === 'add') return { ...cur, scenes: [...cur.scenes, ...items.map((x) => sceneOf(cur, x))] }
        if (action === 'update') return { ...cur, scenes: cur.scenes.map((s) => { const x = items.find((i) => sceneFor(cur, i.id ?? i.title)?.id === s.id); return x ? sceneOf(cur, x, s) : s }) }
        if (action === 'remove') {
          const gone = new Set(items.map((i) => sceneFor(cur, i.id ?? i.title)?.id).filter(Boolean))
          return { ...cur, scenes: cur.scenes.filter((s) => !gone.has(s.id)), shots: cur.shots.filter((s) => !gone.has(s.sceneId)) }
        }
        return cur
      })
      return ok({ scenes: report(next).scenes, checks: next.checks, ...(newPlaces.length ? { new_location_sheets: newPlaces, next: 'Paint them (reference_sheet action paint with no name paints every sheet not painted yet).' } : {}) })
    } catch (err) {
      return failed(err)
    }
  }
}

const SHOT_ITEM = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'update / remove / move: the shot’s id or number ("3").' },
    scene: { type: 'string', description: 'Scene id, number or title.' },
    title: { type: 'string' },
    action: { type: 'string', description: 'What happens in this shot — the beat it carries.' },
    size: { type: 'string', enum: Object.keys(SIZES) },
    angle: { type: 'string', enum: Object.keys(ANGLES) },
    lens: { type: 'number', description: 'Focal length, mm.' },
    move: { type: 'string', enum: Object.keys(MOVES) },
    speed: { type: 'string', enum: SPEEDS },
    focus: { type: 'string' },
    framing: { type: 'string', description: 'Composition notes (thirds, headroom, leading lines, foreground).' },
    people: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          side: { type: 'string', enum: SIDES },
          depth: { type: 'string', enum: ['foreground', 'midground', 'background'] },
          facing: { type: 'string', enum: ['camera', 'three-quarter-left', 'three-quarter-right', 'left', 'right', 'away'], description: 'Screen direction.' },
          pose: { type: 'string', description: 'How they start (the keyframe).' },
          action: { type: 'string', description: 'What they do in the shot.' },
          motion: { type: 'string', description: 'How they move over the shot, after the start ("spins round, throws her arms up") — the clip animates it.' },
          expression: { type: 'string' }
        },
        required: ['name']
      }
    },
    props: { type: 'array', items: { type: 'string' }, description: 'Prop sheets in the shot.' },
    view: { type: 'string', enum: VIEWS, description: 'Location view (default: worked out from the camera and the time).' },
    lines: {
      type: 'array',
      items: { type: 'object', properties: { speaker: { type: 'string' }, text: { type: 'string' }, thought: { type: 'boolean' }, sung: { type: 'boolean' }, at: { type: 'number' } }, required: ['speaker', 'text'] }
    },
    lip_sync: { type: 'boolean' },
    sound: { type: 'string', description: 'Ambient sound and effects.' },
    transition: { type: 'string', enum: TRANSITIONS },
    continuity: { type: 'string', enum: ['new', 'continue'], description: 'continue = starts on the previous shot’s last frame.' },
    duration: { type: 'number', description: 'Only to fix the length by hand — normally worked out.' },
    model: { type: 'string', description: 'Video recipe id to lock (or "auto").' },
    path: { type: 'string', enum: ['keyframe', 'reference', 'continue', 'text'] },
    footage: { type: 'string', description: 'The user’s own video (an attached clip’s id) IS this shot — cut in as it is, never rendered.' },
    start_frame: { type: 'string', description: 'The user’s picture this shot starts on (an attached image’s id).' },
    reference_images: { type: 'array', items: { type: 'string' }, description: 'The user’s pictures for this shot (outfit, pose, object, look) — attached images’ ids.' },
    reference_video: { type: 'string', description: 'A clip whose motion / camera move this shot follows (reference-to-video models).' },
    sounds: { type: 'array', items: { type: 'string' }, description: 'The user’s sounds for this shot (effects, ambience) — attached audio ids.' }
  }
}

const shotsTool: AppTool = {
  spec: {
    name: 'shots',
    group: 'director',
    description:
      'The shot list. action: add (after `after` or at the end) | set (replace all) | update (by id / number; only the fields given change) | remove | move (`to` = new number) | cancel (stop renders). Give each shot its scene (a scene title, or a place — a scene there is made when there is none), action, size, angle, lens, move (+ speed), who is in frame with side / facing / pose (how they start) / action / motion (how they move over the shot — the clip animates exactly this) / expression, lines, lip sync (singers: lip_sync true, lines marked sung or none — their lips follow the song’s vocals), sound, transition, continuity. Lengths, line timings, the video model and path are worked out; the answer is every affected shot with its timing, model and notes plus the checks — fix what they flag.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'set', 'update', 'remove', 'move', 'cancel'] },
        production: { type: 'string' },
        shots: { type: 'array', items: SHOT_ITEM },
        after: { type: 'string', description: 'add: after this shot (id or number).' },
        to: { type: 'number', description: 'move: the new position (1 = first).' }
      },
      required: ['action']
    }
  },
  ui: { running: 'Planning shots', done: 'Planned shots', icon: ListOrdered },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const rawItems = pick(args, 'shots', 'shot', 'items', 'list', 'shot_list')
      const items = (Array.isArray(rawItems) ? rawItems : rawItems !== undefined ? [rawItems] : [])
        .map((x) => (typeof x === 'string' || typeof x === 'number' ? { id: String(x) } : x))
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .map(shotInput)
      const action = actionOf(args.action, { create: 'add', new: 'add', append: 'add', insert: 'add', plan: 'add', replace: 'set', edit: 'update', change: 'update', modify: 'update', fix: 'update', delete: 'remove', reorder: 'move', stop: 'cancel' }, 'add')
      // Every shot belongs to a scene: one named by title or by its place (a new scene there when there's none), else
      // the last one — and a first scene when the production has none yet.
      const fresh: Scene[] = []
      if (action === 'add' || action === 'set' || action === 'update') {
        for (const x of items) {
          const ref = str(x.scene).trim()
          if (!ref) continue
          const all = [...p.scenes, ...fresh]
          const found = all.find((s) => s.id === ref) ?? sceneFor({ ...p, scenes: all }, ref)
          const loc = refFor(p, ref, 'location')
          const byPlace = loc ? all.find((s) => s.locationId === loc.id) : undefined
          if (byPlace && (!found || found.locationId !== loc!.id)) {
            x.scene = byPlace.id
            continue
          }
          if (found) {
            x.scene = found.id
            continue
          }
          const sc: Scene = { id: nanoid(8), title: ref, locationId: loc?.id, time: 'day', lighting: '' }
          fresh.push(sc)
          x.scene = sc.id
        }
        if (!p.scenes.length && !fresh.length) fresh.push({ id: nanoid(8), title: 'Scene 1', locationId: p.refs.find((r) => r.kind === 'location')?.id, time: 'day', lighting: '' })
      }
      let touched: ID[] = []
      if (action === 'cancel') {
        for (const x of items) {
          const s = shotFor(p, x.id)
          if (s) await cancelShot(p.id, s.id)
        }
        return ok(report(getProduction(p.id)!, { shots: items.map((x) => shotFor(p, x.id)?.id).filter((x): x is ID => !!x) }))
      }
      const next = await updateProduction(p.id, (before) => {
        const cur = fresh.length ? { ...before, scenes: [...before.scenes, ...fresh] } : before
        if (action === 'set') {
          const shots = items.map((x, i) => shotOf(cur, x, cur.shots[i]?.id === str(x.id) ? cur.shots[i] : undefined))
          touched = shots.map((s) => s.id)
          return { ...cur, shots }
        }
        if (action === 'add') {
          const fresh = items.map((x) => shotOf(cur, x))
          touched = fresh.map((s) => s.id)
          const after = shotFor(cur, args.after)
          const at = after ? cur.shots.indexOf(after) + 1 : cur.shots.length
          return { ...cur, shots: [...cur.shots.slice(0, at), ...fresh, ...cur.shots.slice(at)] }
        }
        if (action === 'update') {
          return {
            ...cur,
            shots: cur.shots.map((s) => {
              const x = items.find((i) => shotFor(cur, i.id)?.id === s.id)
              if (!x) return s
              touched.push(s.id)
              return shotOf(cur, x, s)
            })
          }
        }
        if (action === 'remove') {
          const gone = new Set(items.map((i) => shotFor(cur, i.id)?.id).filter(Boolean))
          return { ...cur, shots: cur.shots.filter((s) => !gone.has(s.id)) }
        }
        if (action === 'move') {
          const s = shotFor(cur, items[0]?.id)
          if (!s) return cur
          const rest = cur.shots.filter((x) => x.id !== s.id)
          const to = Math.max(0, Math.min(rest.length, Math.round(num(numberOf(args.to ?? items[0]?.to), 1, 9999, rest.length + 1)) - 1))
          touched = [s.id]
          return { ...cur, shots: [...rest.slice(0, to), s, ...rest.slice(to)] }
        }
        return cur
      })
      const r = report(next, { shots: touched.length ? touched : undefined })
      return ok({ ...r, scenes: undefined, references: undefined })
    } catch (err) {
      return failed(err)
    }
  }
}

const videoModelsTool: AppTool = {
  spec: {
    name: 'video_models',
    group: 'director',
    description: 'The video models this PC can render with and what each can do (start on a keyframe, take reference pictures / voices, lip-sync to a guide, a reference clip, shortest / longest clip), plus which shots of the production use which.',
    parameters: { type: 'object', properties: { production: { type: 'string' } } }
  },
  ui: { running: 'Checking video models', done: 'Checked video models', icon: Video },
  run: async (args, ctx) => {
    const p = await productionFor(args, ctx)
    const models = useGen
      .getState()
      .recipes.filter((r) => r.kind === 'video' && r.id !== LIP_SYNC_RECIPE)
      .map((r) => {
        const c = videoCaps(r, !!lipSyncPass())
        return { id: c.id, name: c.name, ready: c.available, first_frame: c.firstFrame, reference_pictures: c.refs, voice_samples: c.voices, lip_sync: c.lipSync ? (c.nativeLipSync ? 'built in' : 'through the lip-sync pass (LatentSync)') : 'no — install the lip-sync pass (LatentSync) from Models', reference_clip: c.refVideo, seconds: `${c.limits.min}–${c.limits.max} (step ${c.limits.step})`, shots: p ? p.shots.filter((s) => s.model?.recipeId === c.id).map((s) => `#${shotNo(p, s.id)} ${s.model!.path}`) : undefined }
      })
    return ok({ models, paths: 'keyframe = painted from the sheets, then animated (exact framing and identity) · reference = sheets straight in (big moves around a subject) · continue = from the previous shot’s last frame · text = from words only' })
  }
}

const renderTool: AppTool = {
  spec: {
    name: 'render_shots',
    group: 'director',
    generative: true,
    description:
      'Shoot shots: what = keyframes (cheap — review the framing first), clips (on each shot’s keyframe when it has one) or both. shots = numbers / ids (re-renders them even when they have a keyframe / clip — to regenerate one), "missing" (default: not shot yet) or "all". Shots wait for reference sheets still painting, and a shot that carries on waits for the one before. With picture checks on (the default whenever a model that can see is set up) every keyframe is checked and repaired or remade until it passes, each clip goes from its keyframe to a last frame made from it and checked, and the clips are checked frame by frame — all in the background; a shot that never passes keeps its best take and says what needs a look (production get). Clips land on the production’s timeline as they finish. Tell the user what is rendering; it takes minutes per clip.',
    parameters: {
      type: 'object',
      properties: {
        production: { type: 'string' },
        shots: { description: 'Numbers / ids, or "missing" / "all".', oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        what: { type: 'string', enum: ['keyframes', 'clips', 'both'] },
        install_tools: { type: 'boolean', description: 'Lip sync needs the song’s vocals split out: install the stem splitter if it isn’t there (only after the user said yes).' }
      }
    }
  },
  ui: { running: 'Shooting', done: 'Started shooting', icon: Play, detail: 'what' },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      if (!p.shots.length) return fail('No shots to render yet — plan them with `shots` first.')
      const raw = pick(args, 'shots', 'shot', 'which', 'ids')
      const word = lc(raw)
      const which: ID[] | 'all' | 'missing' =
        word === 'all' || word === 'every' || word === 'everything' ? 'all' : word === 'missing' || word === 'remaining' || word === 'rest' ? 'missing' : list(Array.isArray(raw) ? raw.map(String) : raw).length ? list(Array.isArray(raw) ? raw.map(String) : raw).map((x) => shotFor(p, x)?.id).filter((x): x is ID => !!x) : 'missing'
      const what = actionOf(pick(args, 'what', 'render', 'type', 'mode'), { keyframe: 'keyframes', frames: 'keyframes', frame: 'keyframes', images: 'keyframes', stills: 'keyframes', pictures: 'keyframes', clip: 'clips', video: 'clips', videos: 'clips', animate: 'clips', all: 'both', everything: 'both', full: 'both' }, 'both') as ShootWhat
      // Lip sync to the song needs its vocals: ask before installing the splitter, start splitting early otherwise.
      if (what !== 'keyframes' && p.kind === 'music-video' && songOf(p) && p.shots.some((s) => s.lipSync)) {
        const ready = await vocalsReady(p)
        if (!ready.ok && !bool(args.install_tools)) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `${ready.install} Ask the user; if they say yes, call render_shots again with install_tools: true. (Keyframes don't need it — render those meanwhile.)` }) }
        void vocalsOf(songOf(p)!.id).catch(() => {})
      }
      let latest = { queued: [] as { shot: string; what: string; jobs: ID[] }[], skipped: [] as { shot: string; why: string }[], notes: [] as string[] }
      const work = shootShots(p.id, which, what, (r) => {
        latest = r
        ctx.onJobs?.(r.queued.flatMap((q) => q.jobs))
      })
      // Most shots queue at once; a carried-on take waits for the one before, in the background.
      const done = await Promise.race([work.then((r) => ({ r, all: true })), new Promise<{ r: typeof latest; all: boolean }>((res) => setTimeout(() => res({ r: latest, all: false }), 25_000))])
      const jobIds = done.r.queued.flatMap((q) => q.jobs)
      const waiting = !done.all ? (refsBusy(getProduction(p.id)!) ? 'The reference sheets are still painting: the shots wait for them, then queue by themselves.' : 'Some shots are still waiting for the shot before them; they queue by themselves.') : undefined
      const q = qaSettings(getProduction(p.id) ?? p)
      const checking = q.on ? { picture_checks: `on — ${inspectModelName(q.llm)} checks every keyframe${what !== 'keyframes' ? ', last frame and clip' : ''} before the next step and repairs or remakes what fails, in the background; progress shows on the Board and as notes here` } : { picture_checks: `off — ${q.why}` }
      return ok({ queued: done.r.queued, skipped: done.r.skipped, notes: done.r.notes, ...checking, ...(waiting ? { more: waiting } : {}) }, { jobIds })
    } catch (err) {
      return failed(err)
    }
  }
}

const assembleTool: AppTool = {
  spec: {
    name: 'assemble_cut',
    group: 'director',
    description: 'Lay every shot that has a clip on the production’s timeline at its place in the cut (re-placing all of them after re-timing), the song on the audio track for music videos, and every line as a caption (FilmCraft caption track “Lines”, burned in on export; `captions: false` leaves them out); `open` shows it in the editor.',
    parameters: { type: 'object', properties: { production: { type: 'string' }, open: { type: 'boolean' }, captions: { type: 'boolean', description: 'Lines as captions (default true when the shots have lines).' } } }
  },
  ui: { running: 'Assembling the cut', done: 'Assembled the cut', icon: Scissors },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const n = await landShots(p.id, { all: true })
      const tl = await timelineFor(getProduction(p.id)!)
      const captions = bool(args.captions, true) ? await cutCaptions(getProduction(p.id)!, tl.id) : undefined
      if (bool(args.open)) navigateApp(`/studio/${tl.id}`)
      const missing = p.shots.filter((s) => !s.clipAssetId).map((s) => `#${shotNo(p, s.id)}`)
      return ok({ timeline: tl.id, placed: n, ...(captions ? { captions } : {}), not_shot_yet: missing.length ? missing : undefined, runtime: clock(layout(p.shots).total) })
    } catch (err) {
      return failed(err)
    }
  }
}

/** Where a production's background run is, in numbers. */
/** How long what's left takes on this PC, in words an agent can pass on ("about 2 h 10 min on 2 GPUs, done around 21:40"). */
function renderTime(p: Production): Record<string, unknown> {
  const eta = productionEta(p)
  if (!eta.clips && !eta.keyframes && !eta.sheets) return {}
  return {
    time_left: `${etaWords(eta.seconds)} on ${eta.lanes} GPU${eta.lanes === 1 ? '' : 's'}, done ${finishWords(eta.seconds)}${eta.measured ? '' : ' (estimated — this PC hasn’t rendered these models yet)'}`,
    ...(eta.runtime > 60 || eta.seconds > 15 * 60 ? { tell_the_user: `This is ${clock(eta.runtime)} of film: it takes a while on this hardware — ${etaWords(eta.seconds)}. It keeps going in the background, with the Director window closed too.` } : {})
  }
}

function runStatus(p: Production): Record<string, unknown> {
  const a = p.autopilot
  return {
    production: p.title,
    stage: a?.stage ?? 'not started',
    ...(a ? { stop_after: a.stopAfter, ...(a.error ? { error: a.error } : {}), running: autopilotRunning(p.id) } : {}),
    references: `${p.refs.filter(refPainted).length} of ${p.refs.length} painted`,
    shots: p.shots.length,
    keyframes: p.shots.filter((s) => s.keyframeAssetId).length,
    clips: p.shots.filter((s) => s.clipAssetId).length,
    rendering: p.shots.filter((s) => s.status === 'rendering').length,
    failed: p.shots.filter((s) => s.status === 'error').map((s) => `#${shotNo(p, s.id)}: ${s.error}`),
    runtime: clock(layout(p.shots).total),
    ...renderTime(p),
    timeline: p.timelineId
  }
}

const finishTool: AppTool = {
  spec: {
    name: 'finish_production',
    group: 'director',
    generative: true,
    description:
      'Make the whole video and finish it in the background — music videos, episodes, films, adverts, anime. It starts from whatever the production has and does the rest, in order: every character in it joins with their own pictures (saved characters keep their portrait and sheet — only what is missing is painted; speakers get voices), places and props painted; a music video with no shot list gets one cut to its song (`beats` = what happens, in the user’s words, as story shots between performance shots that lip-sync to the vocals); keyframes; clips (each failed shot retried once); the cut on the timeline with the song. Progress notes appear in this chat and it carries on after a restart. No production yet: pass title, kind, song, look, logline, `cast` and `places` (with the user’s photos / voice recordings as attached ids) and it is made. Write the shot list first for episodes and films (with shots); for music videos it is optional. action: start (default) | status | stop.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'status', 'stop'] },
        production: { type: 'string', description: 'Id or title (default: this chat’s).' },
        stop_after: { type: 'string', enum: ['references', 'plan', 'keyframes', 'clips', 'cut'], description: 'Where to stop (default: the finished cut). plan = the shot list for the user to review before anything renders; keyframes = paint every first frame for review first. Run finish_production again to carry on from there.' },
        beats: { type: 'array', items: { type: 'string' }, description: 'Music videos without a shot list: what happens, in order, in the user’s words ("Mia dances on the rooftop at dusk", "they drive through the neon city") — each becomes a story shot of whoever it names doing exactly that.' },
        title: { type: 'string' },
        kind: { type: 'string', enum: KINDS },
        song: { type: 'string', description: 'The song / score: a song id or title, or an attached audio file’s id.' },
        logline: { type: 'string' },
        look: { type: 'string' },
        aspect: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '21:9'] },
        target_seconds: { type: 'number' },
        cast: {
          type: 'array',
          description: 'Who is in it: saved characters by name (their own pictures are used), or new ones with a description — and the user’s photo / voice recording as attached ids.',
          items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, image: { type: 'string' }, voice_sample: { type: 'string' } }, required: ['name'] }
        },
        places: {
          type: 'array',
          description: 'Where it happens (a reference photo of the place as an attached image id when the user gave one).',
          items: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, image: { type: 'string' } }, required: ['name'] }
        },
        lip_sync: { type: 'boolean', description: 'false = no lip sync (default: on for music videos and dialogue).' },
        install_tools: { type: 'boolean', description: 'Lip sync to a song needs its vocals split out: install the stem splitter if it isn’t there (only after the user said yes).' }
      }
    }
  },
  // status and stop don't render.
  generativeCall: (a) => !/^(status|check|progress|get|stop|cancel|pause|halt)$/.test(String(a.action ?? '').toLowerCase().trim().replace(/[\s_-]+/g, ' ')),
  ui: { running: 'Starting the production run', done: 'Started the production run', icon: Clapperboard, detail: 'title' },
  run: async (input, ctx) => {
    try {
      await loadProductions()
      const action = actionOf(input.action, { go: 'start', run: 'start', make: 'start', begin: 'start', resume: 'start', continue: 'start', finish: 'start', check: 'status', progress: 'status', get: 'status', cancel: 'stop', pause: 'stop', halt: 'stop' }, 'start')
      const chatId = ctx.chatId && !ctx.chatId.startsWith('sub_') ? ctx.chatId : undefined
      let p = findProduction(str(input.production) || undefined, chatId)
      if (action === 'status') return p ? ok(runStatus(p)) : noProduction()
      if (action === 'stop') {
        if (!p) return noProduction()
        await stopAutopilot(p.id, { cancel: true })
        return ok({ stopped: p.title, note: 'Nothing new starts and its renders still queued or running were canceled (finished shots stay). Run it again to carry on from where it stopped.' })
      }
      // Going: here, or on the PC when asked from a phone (its window runs it — starting it again would throw away its renders).
      if (p && autopilotActive(p) && (autopilotRunning(p.id) || isPhone)) return ok({ already_running: true, ...runStatus(p) })
      // No production yet: made from what was given.
      const pa = productionArgs(input)
      const song = await resolveSong(str(pa.song).trim())
      if (!p) {
        p = await createProduction(
          { title: str(pa.title) || 'Untitled production', kind: kindOf(pa.kind, !!song), logline: str(pa.logline), look: str(pa.look), aspect: str(pa.aspect) || undefined, target: typeof pa.target_seconds === 'number' ? pa.target_seconds : undefined, songId: song?.id, lipSync: input.lip_sync === undefined ? undefined : bool(input.lip_sync) },
          chatId
        )
      } else if (song && p.songId !== song.id) {
        p = await updateProduction(p.id, (cur) => ({ ...cur, songId: song.id }))
      }
      if (input.lip_sync !== undefined) p = await updateProduction(p.id, (cur) => ({ ...cur, lipSync: bool(input.lip_sync), shots: bool(input.lip_sync) ? cur.shots : cur.shots.map((s) => ({ ...s, lipSync: false })) }))
      // The cast and places, with the user's own pictures and recordings (painted by the run, missing parts only).
      const asItems = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : v ? [v] : []).map((x) => (typeof x === 'string' ? { name: x } : x)).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      for (const c of asItems(pick(input, 'cast', 'characters', 'people'))) await addSheet(getProduction(p.id)!, { ...c, kind: 'character' }, false)
      for (const pl of asItems(pick(input, 'places', 'locations', 'settings'))) await addSheet(getProduction(p.id)!, { ...pl, kind: 'location' }, false)
      p = getProduction(p.id)!
      // Lip sync to the song needs its vocals split out: ask before installing the splitter.
      if (p.kind === 'music-video' && songOf(p) && p.lipSync !== false && !bool(input.install_tools)) {
        const ready = await vocalsReady(p)
        if (!ready.ok) return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `${ready.install} Ask the user; if they say yes, call finish_production again with install_tools: true (or lip_sync: false to make it without lip sync).` }) }
      }
      if (p.kind !== 'music-video' && !p.shots.length) return fail(`${p.title} has no shots yet — write the scenes and shot list first (scenes, shots: who is in each shot, what they do and say), then call finish_production. Music videos can skip that: their shot list is cut to the song.`)
      const rawBeats = pick(input, 'beats', 'moments', 'story', 'actions', 'events')
      const beats = Array.isArray(rawBeats) ? rawBeats.map(str).map((b) => b.trim()).filter(Boolean) : str(rawBeats).split(/\n+|(?<=[.!?])\s+/).map((b) => b.trim()).filter(Boolean)
      const stopAfter = (['references', 'plan', 'keyframes', 'clips', 'cut'].includes(lc(input.stop_after)) ? lc(input.stop_after) : /shot ?list|shots|plann?ing/.test(lc(input.stop_after)) ? 'plan' : 'cut') as Autopilot['stopAfter']
      // Stop pressed while this call was getting things ready: nothing starts.
      if (ctx.signal?.aborted) return fail('Stopped before the run started.')
      await startAutopilot(p.id, { stopAfter, chatId, beats: beats.length ? beats : undefined, installTools: bool(input.install_tools) })
      return ok({
        started: p.title,
        ...renderTime(getProduction(p.id) ?? p),
        kind: PRODUCTION_KINDS[p.kind].label,
        song: songOf(p)?.title,
        cast: p.refs.filter((r) => r.kind === 'character').map((r) => r.name),
        places: p.refs.filter((r) => r.kind === 'location').map((r) => r.name),
        shots: p.shots.length || (p.kind === 'music-video' ? 'cut to the song once the sheets are painted' : 0),
        stop_after: stopAfter,
        note: 'It runs in the background and posts progress notes in this chat; it carries on after a restart. Tell the user it has started and what comes next. Check with action: status; stop with action: stop.'
      })
    } catch (err) {
      return failed(err)
    }
  }
}

const lorasTool: AppTool = {
  spec: {
    name: 'production_loras',
    group: 'director',
    description:
      'LoRAs for a production: recommend (Civitai LoRAs made for exactly the video model its shots run on and the image model of its keyframes, picked for its look, kind, camera moves and lip sync — each with what it is for, why, trigger words, size, installed or not), use (an installed one onto the clips or the keyframes, trigger words into the look), remove, or list what it uses. Downloading is download_model { model_id, version_id, confirm: true } after the user says yes.',
    parameters: {
      type: 'object',
      properties: {
        production: { type: 'string' },
        action: { type: 'string', enum: ['recommend', 'use', 'remove', 'list'], description: 'Default recommend.' },
        model_id: { type: 'number', description: 'use / remove: the Civitai model id from recommend.' },
        strength: { type: 'number', description: 'use: 0.1–1.5 (default 0.8).' }
      }
    }
  },
  ui: { running: 'Looking for LoRAs', done: 'Looked for LoRAs', icon: Layers },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const action = lc(args.action) || 'recommend'
      const keyframeLoras = (pp: Production): string[] => (Array.isArray(pp.image?.params?.loras) ? (pp.image!.params!.loras as { name: string }[]).map((l) => l.name) : [])
      if (action === 'list') return ok({ production: p.title, clips: (p.videoLoras ?? []).map((l) => `${l.name} @ ${l.strength}`), keyframes: keyframeLoras(p), clip_trigger_words: p.videoTrigger })
      const recs = await recommendLoras(p)
      if (action === 'recommend')
        return ok({
          production: p.title,
          picks: recs.picks.map((x) => ({ model_id: x.modelId, version_id: x.versionId, name: x.name, for: `${x.target === 'video' ? 'clips' : 'keyframes'} (${x.recipeName})`, purpose: x.purpose, why: x.why, trigger_words: x.trigger, size_mb: x.sizeMb, installed: !!x.installed, url: x.url })),
          ...(recs.notes.length ? { notes: recs.notes } : {}),
          next: 'Tell the user what each is for and ask which to download (download_model { model_id, version_id, confirm: true }), then production_loras use { model_id }. The Board’s LoRAs button lists them too.'
        })
      const id = num(args.model_id, 0, 1e12, 0)
      const pick = recs.picks.find((x) => x.modelId === id)
      if (!pick) return fail(`No recommended LoRA with model_id ${args.model_id} — production_loras recommend lists them.`)
      if (!pick.installed) return fail(`${pick.name} isn’t downloaded yet — ask the user, then download_model { model_id: ${pick.modelId}, version_id: ${pick.versionId}, confirm: true }.`)
      if (action === 'use') {
        const strength = num(args.strength, 0.1, 1.5, 0.8)
        const next = await updateProduction(p.id, (cur) => applyLora(cur, pick, strength))
        return ok({ using: pick.name, on: pick.target === 'video' ? 'every clip' : 'every keyframe', strength, ...(pick.trigger.length ? { trigger_words: pick.trigger } : {}), clips: (next.videoLoras ?? []).map((l) => l.name), keyframes: keyframeLoras(next) })
      }
      const next = await updateProduction(p.id, (cur) =>
        pick.target === 'video'
          ? { ...cur, videoLoras: (cur.videoLoras ?? []).filter((l) => l.name !== pick.installed) }
          : { ...cur, image: { ...(cur.image ?? {}), params: { ...(cur.image?.params ?? {}), loras: keyframeLoras(cur).filter((n) => n !== pick.installed).map((name) => ({ name, strength: 0.8 })) } } }
      )
      return ok({ removed: pick.name, clips: (next.videoLoras ?? []).map((l) => l.name), keyframes: keyframeLoras(next) })
    } catch (err) {
      return failed(err)
    }
  }
}

const workflowOfShotTool: AppTool = {
  spec: {
    name: 'shot_workflow',
    group: 'director',
    description: 'A shot’s keyframe or clip as the ComfyUI workflow the Director sends (its references, prompt, quality, LoRAs, lip-sync pass): open it on the ComfyUI page’s canvas (default), or return the graph.',
    parameters: {
      type: 'object',
      properties: {
        production: { type: 'string' },
        shot: { type: 'string', description: 'Shot number ("3") or id.' },
        which: { type: 'string', enum: ['keyframe', 'clip'], description: 'Default clip.' },
        open: { type: 'boolean', description: 'Default true: put it on the canvas. false = return the graph.' }
      },
      required: ['shot']
    }
  },
  ui: { running: 'Building the shot’s workflow', done: 'Built the shot’s workflow', icon: Clapperboard },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const ref = str(args.shot).replace(/^#/, '')
      const shot = p.shots.find((s) => s.id === ref) ?? p.shots[Number(ref) - 1]
      if (!shot) return fail(`No shot ${args.shot} in ${p.title}.`)
      const which = lc(args.which) === 'keyframe' ? 'keyframe' : 'clip'
      const req = await shotRequest(p.id, shot.id, which)
      const { graph, connectorId } = await invoke('gen:graph', req)
      if (args.open === false) return ok({ shot: shotNo(p, shot.id), which, node_count: Object.keys(graph).length, graph })
      if (isPhone) return fail('The ComfyUI canvas is in Stitch on the PC — ask with open: false for the graph.')
      const { openOnCanvas } = await import('@/features/comfyui/open')
      await openOnCanvas(graph, `${p.title} · #${shotNo(p, shot.id)} ${which}`, connectorId)
      return ok({ opened: `Shot ${shotNo(p, shot.id)}’s ${which} on the ComfyUI page`, node_count: Object.keys(graph).length })
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [openSystemDirectorTool, askUser, openDirectorTool, productionTool, referenceTool, scenesTool, shotsTool, videoModelsTool, renderTool, assembleTool, finishTool, lorasTool, workflowOfShotTool]

export function guide(ctx: { groups: 'all' | AppToolGroup[]; vision: boolean; voice: boolean }): string {
  if (ctx.groups !== 'all' && !ctx.groups.includes('director')) return '- ask_user: a question card with options, for choices that are the user’s — then end your turn and wait.'
  return [
    'Directing (production, reference_sheet, scenes, shots, video_models, render_shots, assemble_cut, finish_production, production_loras, shot_workflow):',
    '- Quality and time: clips render at the production’s quality (Auto = the best the GPU holds). finish_production / status say how long it takes (time_left): tell the user — anything over a minute of film takes a while on most hardware.',
    '- Picture checks (on by default whenever a model that can see is set up — production get says picture_checks): every sheet picture, keyframe, last frame and clip is checked in detail by that model (fingers, faces, outfits against the sheets, who is in it, the place, text, style; clips for cuts, morphing and moving lips) and repaired or remade until it passes; each clip runs from its keyframe to a last frame made from it. A shot whose best take still has problems says NEEDS A LOOK: tell the user, and re-render it (render_shots) after changing what caused it. No model that can see: recommend adding one (Settings → Images → Picture checks) — the results are far better with it.',
    '- Prompts: say everything — each person’s exact look (the references’ word-for-word look is quoted for you), where they stand and face, their pose and hands, what moves over the shot (camera move and speed, what each person does, cloth / hair / smoke), the light. Places: a few big, simple structures (busy scenery morphs), nobody in them. Nobody speaks or sings unless the shot has lines.',
    '- LoRAs: production_loras recommend finds the ones its video and keyframe models need (style, motion, camera, lip sync); tell the user what each does, download only after their yes, then use. shot_workflow opens a shot’s exact ComfyUI workflow on the ComfyUI page.',
    '- Lip sync works on every video model: H3 follows the voice itself; any other model’s clips get the lip-sync pass (LatentSync) — video_models says which, and how to install it.',
    '- Never end a turn after saying what you will do — do it with the tools in the same turn. Keep going step by step until the plan is done or you need the user (ask_user).',
    '- finish_production makes the whole video in the background (sheets → shot list for music videos → keyframes → clips → the cut) and posts progress here: use it once the plan is ready (episodes / films: after the shot list; music videos: as soon as you know the song, cast, places and the user’s moments — `beats`).',
    '- Before adding anyone or anywhere, reference_sheet check their names: a saved character (or a place painted for another production) is used as it is — ask the user whether to use it, regenerate it (paint again: true) or make a new one (add new: true). Re-render any shot by number (render_shots shots: ["3"]) to regenerate its keyframe or clip.',
    '- Use what the user gives: attached pictures (a character’s photo → reference_sheet image; a place / prop / style → its first view; a frame → shots start_frame; a look → shots reference_images), audio (a song → production song; a voice recording → reference_sheet voice_sample; sounds → shots sounds) and video (footage → shots footage, cut in as it is; a motion reference → shots reference_video). Saved characters bring their own portrait and sheet — name them.',
    '- Add several sheets in one call (reference_sheet add with sheets: [...]) and many shots in one shots call.',
    '- Order: brief → ask_user for what you must know (kind, length, look, aspect, song, who is in it) → production create → reference_sheet for every recurring character, place and prop (paint them; a style frame when the look matters) → scenes (place, time, light, the 180° line) → shots → read the notes and checks and fix them → show the plan → render_shots keyframes → look at them if you can see pictures → render_shots clips → assemble_cut.',
    '- Coverage: open scenes on an establishing wide (movies, episodes, anime); dialogue in shot / reverse shot with over-the-shoulders and singles, eyelines matched, everyone on their side of the line; cut on action; vary sizes (wide → medium → close as tension rises); inserts for objects that matter; motivated camera moves only.',
    '- Lenses: 14–24mm wide spaces and energy, 35–50mm natural, 85–135mm faces and compression. Angles: low = power, high = vulnerability, dutch = unease (sparingly), POV / over-the-shoulder for subjectivity.',
    '- Music videos: performance shots lip-sync to the vocals (lines marked sung, or no lines), cuts land on the beat (worked out from the song’s tempo), verses calmer, choruses wider and faster. Adverts: hook in 2 s, the product clear, a hero shot, an end card. Anime: held frames, reaction shots, impact moments.',
    '- Consistency: everyone recurring gets a character sheet; every place a location sheet; important props a prop sheet; one look for the whole production. Keyframe paths paint from those sheets; continue = one take across two shots.',
    '- Lengths are worked out (lines at speaking pace, the camera move, the pace of the kind, the beat). Only pass duration to fix one by hand. A shot longer than the model’s longest clip: split it into two, the second with continuity: continue.',
    ctx.voice ? '- Out loud: talk the plan through briefly; details are on the Board (open_director tab board).' : '- The Board (open_director tab: board) shows references, scenes and shots with thumbnails and notes.'
  ].join('\n')
}
