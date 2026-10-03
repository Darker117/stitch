// App tools: director — the video Studio's Director (any agent can use them; the built-in Director agent leads with
// them). A production holds reference sheets, scenes and the shot list; every change is re-timed and checked
// (`features/studio/director/cinema.ts`) and the tools answer with that report, so the model sees each shot's length
// and why, its video model and path, and what a script supervisor would flag. `ask_user` puts a question card with
// options in the chat (any agent).
import { nanoid } from 'nanoid'
import { Boxes, Clapperboard, Film, Layers, ListOrdered, MessageCircleQuestion, Play, Scissors, Video } from 'lucide-react'
import type { CameraAngle, CameraMove, DialogueLine, Facing, FrameSide, MoveSpeed, Production, ProductionKind, RefKind, Scene, Shot, ShotPerson, ShotSize, Transition } from '@shared/production'
import { PRODUCTION_KINDS } from '@shared/production'
import type { AppToolGroup } from '@shared/agents'
import type { ID, LocationView } from '@shared/types'
import { characterRefs } from '@/lib/characters'
import { hasVoice } from '@/lib/voice-refs'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { ANGLES, cameraShort, clock, layout, MOVES, SIZES, videoCaps } from '@/features/studio/director/cinema'
import { createProduction, findProduction, getProduction, imageOf, loadProductions, refOf, shotNo, songOf, updateProduction } from '@/features/studio/director/production'
import { addRef, castCharacter, paintRef, removeRef, viewsOf } from '@/features/studio/director/refs'
import { cancelShot, shootShots, type ShootWhat } from '@/features/studio/director/shoot'
import { landShots, timelineFor } from '@/features/studio/director/landing'
import { openDirector, useDirector } from '@/features/studio/director/store'
import type { Snap } from '@/components/floating-window'
import { navigateApp } from '../app-nav'
import { bool, confirmed, fail, failed, list, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { imageSettingsFrom } from './models'

// ─── Words → the shot vocabulary ─────────────────────────────────────────────

const lc = (v: unknown): string => str(v).trim().toLowerCase()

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
    return { id: r.id, kind: r.kind, name: r.name, character: c?.id, portrait: !!(c && characterRefs(c, 1).length), sheet_panels: sheet, voice: !!(c && hasVoice(c.voice)), painting: !!r.pending, error: r.error }
  }
  const views = viewsOf(r.kind).map((v) => v.view)
  return { id: r.id, kind: r.kind, name: r.name, views_done: views.filter((v) => r.views[v as keyof typeof r.views] && db.get('assets', r.views[v as keyof typeof r.views]!)), views_missing: views.filter((v) => !r.views[v as keyof typeof r.views]), painting: r.pending ? Object.keys(r.pending.jobs) : undefined, error: r.error }
}

function shotLine(p: Production, s: Shot, start: number): string {
  const scene = p.scenes.findIndex((x) => x.id === s.sceneId) + 1
  const who = s.people.map((x) => `${x.name} ${x.side} facing ${x.facing}${x.action ? ` (${x.action.slice(0, 50)})` : ''}`).join('; ')
  const lines = (s.lines ?? []).map((l) => `${l.speaker} @${l.at ?? '?'}s: "${l.text.slice(0, 60)}"`).join(' ')
  const model = s.model ? `${useGen.getState().recipes.find((r) => r.id === s.model!.recipeId)?.name ?? s.model.recipeId} via ${s.model.path}` : 'no video model'
  const state = s.status === 'done' ? 'shot' : s.status === 'rendering' ? 'rendering' : s.status === 'error' ? `failed: ${s.error}` : s.keyframeAssetId ? 'keyframe ready' : 'planned'
  return [`#${shotNo(p, s.id)} (${s.id}) scene ${scene} @${clock(start)} ${s.duration}s [${s.timing ?? ''}]`, cameraShort(s.camera), s.action.slice(0, 90), who, lines, s.lipSync ? 'lip sync' : '', s.continuity === 'continue' ? 'continues' : '', model, state, s.notes?.length ? `NOTES: ${s.notes.join(' / ')}` : '']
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
    checks: p.checks
  }
}

// ─── Shot input ──────────────────────────────────────────────────────────────

function personOf(p: Production, raw: unknown): ShotPerson | undefined {
  if (typeof raw === 'string') raw = { name: raw }
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const name = str(o.name).trim()
  if (!name) return undefined
  const c = castCharacter(p, name)
  return {
    name: c?.name ?? name,
    characterId: c?.id,
    side: SIDES.includes(lc(o.side) as FrameSide) ? (lc(o.side) as FrameSide) : lc(o.side) === 'centre' || lc(o.side) === 'middle' ? 'center' : 'center',
    depth: ['foreground', 'midground', 'background'].includes(lc(o.depth)) ? (lc(o.depth) as ShotPerson['depth']) : undefined,
    facing: facingOf(o.facing),
    pose: str(o.pose).trim() || undefined,
    action: str(o.action).trim() || undefined,
    expression: str(o.expression).trim() || undefined
  }
}

function lineOf(p: Production, raw: unknown): DialogueLine | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const text = str(o.text).trim()
  if (!text) return undefined
  const c = castCharacter(p, str(o.speaker))
  const at = typeof o.at === 'number' && o.at >= 0 ? o.at : undefined
  return { speaker: c?.name ?? (str(o.speaker).trim() || 'Someone'), characterId: c?.id, text, at, thought: bool(o.thought) || undefined, sung: bool(o.sung) || undefined }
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
  const fixed = has('duration') ? num(raw.duration, 0.3, 60, 0) : undefined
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
    placed: base?.placed
  }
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
        song: { type: 'string', description: 'Music videos: the song (id or title) the cut follows.' },
        bpm: { type: 'number', description: 'Tempo when the song has none.' },
        lip_sync: { type: 'boolean', description: 'Lip-sync dialogue by default.' },
        image_model: { type: 'string', description: 'Recipe id for this production’s keyframes and sheets ("auto" = Settings → Images → Director, which is the image editor with references unless the user chose another).' },
        image_settings: {
          type: 'object',
          description:
            'The image model’s settings: model (its checkpoint / model file, by name), loras ([{ name, strength }] or names — found among the installed ones by file or Civitai name; find_models / search_civitai + download_model for others), sampler, steps, cfg… With loras and no image_model, the model they were made for. The LoRAs’ trigger words are added to the look.'
        },
        video_model: { type: 'string', description: 'Recipe id every shot prefers ("auto" = picked per shot).' },
        notes: { type: 'string' },
        confirm: { type: 'boolean', description: 'delete: only after the user said yes.' }
      },
      required: ['action']
    }
  },
  ui: { running: 'Working on the production', done: 'Updated the production', icon: Film, detail: 'title' },
  run: async (args, ctx) => {
    try {
      await loadProductions()
      const action = lc(args.action)
      if (action === 'list') return ok({ productions: db.all('productions').sort((a, b) => b.updatedAt - a.updatedAt).map((p) => ({ id: p.id, title: p.title, kind: p.kind, shots: p.shots.length, done: p.shots.filter((s) => s.clipAssetId).length, runtime: clock(layout(p.shots).total) })) })
      const songRef = str(args.song).trim()
      const song = songRef ? (db.get('songs', songRef) ?? db.all('songs').find((s) => s.title?.toLowerCase() === songRef.toLowerCase()) ?? db.all('songs').find((s) => s.title?.toLowerCase().includes(songRef.toLowerCase()))) : undefined
      if (songRef && !song) return fail(`No song called “${songRef}” — list them with the music tools or make one first.`)
      const chatId = ctx.chatId && !ctx.chatId.startsWith('sub_') ? ctx.chatId : undefined
      if (action === 'create') {
        const kind = KINDS.includes(lc(args.kind) as ProductionKind) ? (lc(args.kind) as ProductionKind) : 'movie'
        const p = await createProduction(
          { title: str(args.title) || 'Untitled production', kind, logline: str(args.logline), look: str(args.look), aspect: str(args.aspect) || undefined, target: typeof args.target_seconds === 'number' ? args.target_seconds : undefined, songId: song?.id, bpm: typeof args.bpm === 'number' ? args.bpm : undefined, lipSync: args.lip_sync === undefined ? undefined : bool(args.lip_sync), notes: str(args.notes) || undefined },
          chatId
        )
        const img = await imageArgs(args, undefined)
        if (str(args.image_model) || str(args.video_model) || img) await updateProduction(p.id, (cur) => withModels(cur, args, img))
        return ok({ created: report(getProduction(p.id)!), ...imageNotes(img), next: 'Add reference sheets for the cast, places and props (reference_sheet), then scenes and shots.' })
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
        await db.remove('productions', p.id)
        return ok({ deleted: p.title })
      }
      if (action === 'update') {
        const img = await imageArgs(args, imageOf(p)?.recipeId)
        const next = await updateProduction(p.id, (cur) =>
          withModels(
            {
              ...cur,
              ...(str(args.title) ? { title: str(args.title) } : {}),
              ...(KINDS.includes(lc(args.kind) as ProductionKind) ? { kind: lc(args.kind) as ProductionKind } : {}),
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
        return ok({ ...report(next), ...imageNotes(img) })
      }
      return fail('action: list, get, create, update, use or delete.')
    } catch (err) {
      return failed(err)
    }
  }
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
      'Reference sheets keep a production consistent, each in its own stack. kind character = a Stitch character (an existing one by name, else made from `description`): paint = portrait in the production’s look → character sheet → a voice when `voice`. kind location = six empty views (wide, reverse, side, high, close, night); prop (props, vehicles, creatures) = front, three-quarter, side, back, top, detail; style = a key frame of the look. action: list | add (kind, name, description; `paint: true` paints it right away) | paint (all views, or `views`) | remove.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'paint', 'remove'] },
        production: { type: 'string' },
        kind: { type: 'string', enum: ['character', 'location', 'prop', 'style'] },
        name: { type: 'string' },
        description: { type: 'string', description: 'What it looks like — concrete visual detail (for characters: age, build, face, hair, outfit, colours, marks).' },
        character: { type: 'string', description: 'An existing Stitch character (name or id) for a character sheet.' },
        views: { type: 'array', items: { type: 'string' } },
        voice: { type: 'boolean', description: 'Characters: also design their voice (they speak in the production).' },
        paint: { type: 'boolean' }
      },
      required: ['action']
    }
  },
  ui: { running: 'Making reference sheets', done: 'Made reference sheets', icon: Layers, detail: 'name' },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const action = lc(args.action)
      if (action === 'list') return ok({ references: p.refs.map(refLine) })
      if (action === 'add') {
        const kind = (['character', 'location', 'prop', 'style'].includes(lc(args.kind)) ? lc(args.kind) : 'prop') as RefKind
        const known = str(args.character) ? castCharacter(p, str(args.character)) : undefined
        const ref = await addRef(p.id, { kind, name: str(args.name) || known?.name || 'Untitled', description: str(args.description), characterId: known?.id })
        if (!bool(args.paint)) return ok({ added: refLine(ref), next: 'paint it (reference_sheet action paint) when ready.' })
        const r = await paintRef(p.id, ref.id, { only: list(args.views), voice: bool(args.voice) })
        ctx.onJobs?.(r.jobs)
        return ok({ added: refLine(getProduction(p.id)!.refs.find((x) => x.id === ref.id)!), painting: r.started }, { jobIds: r.jobs })
      }
      const ref = refFor(p, args.name || args.character, (['character', 'location', 'prop', 'style'].includes(lc(args.kind)) ? lc(args.kind) : undefined) as RefKind | undefined)
      if (!ref) return fail(`No reference sheet called “${str(args.name)}” in ${p.title}. It has: ${p.refs.map((r) => r.name).join(', ') || 'none yet'}.`)
      if (action === 'paint') {
        const r = await paintRef(p.id, ref.id, { only: list(args.views), voice: bool(args.voice) })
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
      required: ['action', 'scenes']
    }
  },
  ui: { running: 'Blocking scenes', done: 'Blocked scenes', icon: Boxes },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const action = lc(args.action)
      const items = objects(args.scenes)
      const next = await updateProduction(p.id, (cur) => {
        if (action === 'set') {
          const scenes = items.map((x, i) => sceneOf(cur, x, cur.scenes[i]))
          return { ...cur, scenes, shots: cur.shots.map((s) => (scenes.some((x) => x.id === s.sceneId) ? s : { ...s, sceneId: scenes[0]?.id ?? '' })) }
        }
        if (action === 'add') return { ...cur, scenes: [...cur.scenes, ...items.map((x) => sceneOf(cur, x))] }
        if (action === 'update') return { ...cur, scenes: cur.scenes.map((s) => { const x = items.find((i) => sceneFor(cur, i.id)?.id === s.id); return x ? sceneOf(cur, x, s) : s }) }
        if (action === 'remove') {
          const gone = new Set(items.map((i) => sceneFor(cur, i.id)?.id).filter(Boolean))
          return { ...cur, scenes: cur.scenes.filter((s) => !gone.has(s.id)), shots: cur.shots.filter((s) => !gone.has(s.sceneId)) }
        }
        return cur
      })
      return ok({ scenes: report(next).scenes, checks: next.checks })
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
          pose: { type: 'string' },
          action: { type: 'string' },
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
    path: { type: 'string', enum: ['keyframe', 'reference', 'continue', 'text'] }
  }
}

const shotsTool: AppTool = {
  spec: {
    name: 'shots',
    group: 'director',
    description:
      'The shot list. action: add (after `after` or at the end) | set (replace all) | update (by id / number; only the fields given change) | remove | move (`to` = new number) | cancel (stop renders). Give each shot its scene, action, size, angle, lens, move (+ speed), who is in frame with side / facing / pose / action / expression, lines, lip sync, sound, transition, continuity. Lengths, line timings, the video model and path are worked out; the answer is every affected shot with its timing, model and notes plus the checks — fix what they flag.',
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
      if (!p.scenes.length && ['add', 'set'].includes(lc(args.action))) return fail('Block the scenes first (scenes action: "set") — every shot belongs to one.')
      const action = lc(args.action)
      const items = objects(args.shots)
      let touched: ID[] = []
      if (action === 'cancel') {
        for (const x of items) {
          const s = shotFor(p, x.id)
          if (s) await cancelShot(p.id, s.id)
        }
        return ok(report(getProduction(p.id)!, { shots: items.map((x) => shotFor(p, x.id)?.id).filter((x): x is ID => !!x) }))
      }
      const next = await updateProduction(p.id, (cur) => {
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
          const to = Math.max(0, Math.min(rest.length, Math.round(num(args.to, 1, 9999, rest.length + 1)) - 1))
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
      .recipes.filter((r) => r.kind === 'video')
      .map((r) => {
        const c = videoCaps(r)
        return { id: c.id, name: c.name, ready: c.available, first_frame: c.firstFrame, reference_pictures: c.refs, voice_samples: c.voices, lip_sync: c.lipSync, reference_clip: c.refVideo, seconds: `${c.limits.min}–${c.limits.max} (step ${c.limits.step})`, shots: p ? p.shots.filter((s) => s.model?.recipeId === c.id).map((s) => `#${shotNo(p, s.id)} ${s.model!.path}`) : undefined }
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
      'Shoot shots: what = keyframes (cheap — review the framing first), clips (on each shot’s keyframe when it has one) or both. shots = numbers / ids, "missing" (default: not shot yet) or "all". Shots that carry on from the one before wait for it. Clips land on the production’s timeline as they finish. Tell the user what is rendering; it takes minutes per clip.',
    parameters: {
      type: 'object',
      properties: {
        production: { type: 'string' },
        shots: { description: 'Numbers / ids, or "missing" / "all".', oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        what: { type: 'string', enum: ['keyframes', 'clips', 'both'] }
      }
    }
  },
  ui: { running: 'Shooting', done: 'Started shooting', icon: Play, detail: 'what' },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      if (!p.shots.length) return fail('No shots to render yet — plan them with `shots` first.')
      const raw = args.shots
      const which: ID[] | 'all' | 'missing' = raw === 'all' || raw === 'missing' ? raw : list(raw).length ? list(raw).map((x) => shotFor(p, x)?.id).filter((x): x is ID => !!x) : 'missing'
      const what = (['keyframes', 'clips', 'both'].includes(lc(args.what)) ? lc(args.what) : 'both') as ShootWhat
      let latest = { queued: [] as { shot: string; what: string; jobs: ID[] }[], skipped: [] as { shot: string; why: string }[], notes: [] as string[] }
      const work = shootShots(p.id, which, what, (r) => {
        latest = r
        ctx.onJobs?.(r.queued.flatMap((q) => q.jobs))
      })
      // Most shots queue at once; a carried-on take waits for the one before, in the background.
      const done = await Promise.race([work.then((r) => ({ r, all: true })), new Promise<{ r: typeof latest; all: boolean }>((res) => setTimeout(() => res({ r: latest, all: false }), 25_000))])
      const jobIds = done.r.queued.flatMap((q) => q.jobs)
      return ok({ queued: done.r.queued, skipped: done.r.skipped, notes: done.r.notes, ...(done.all ? {} : { more: 'Some shots are still waiting for the shot before them; they queue by themselves.' }) }, { jobIds })
    } catch (err) {
      return failed(err)
    }
  }
}

const assembleTool: AppTool = {
  spec: {
    name: 'assemble_cut',
    group: 'director',
    description: 'Lay every shot that has a clip on the production’s timeline at its place in the cut (re-placing all of them after re-timing), the song on the audio track for music videos; `open` shows it in the editor.',
    parameters: { type: 'object', properties: { production: { type: 'string' }, open: { type: 'boolean' } } }
  },
  ui: { running: 'Assembling the cut', done: 'Assembled the cut', icon: Scissors },
  run: async (args, ctx) => {
    try {
      const p = await productionFor(args, ctx)
      if (!p) return noProduction()
      const n = await landShots(p.id, { all: true })
      const tl = await timelineFor(getProduction(p.id)!)
      if (bool(args.open)) navigateApp(`/studio/${tl.id}`)
      const missing = p.shots.filter((s) => !s.clipAssetId).map((s) => `#${shotNo(p, s.id)}`)
      return ok({ timeline: tl.id, placed: n, not_shot_yet: missing.length ? missing : undefined, runtime: clock(layout(p.shots).total) })
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [askUser, openDirectorTool, productionTool, referenceTool, scenesTool, shotsTool, videoModelsTool, renderTool, assembleTool]

export function guide(ctx: { groups: 'all' | AppToolGroup[]; vision: boolean; voice: boolean }): string {
  if (ctx.groups !== 'all' && !ctx.groups.includes('director')) return '- ask_user: a question card with options, for choices that are the user’s — then end your turn and wait.'
  return [
    'Directing (production, reference_sheet, scenes, shots, video_models, render_shots, assemble_cut):',
    '- Order: brief → ask_user for what you must know (kind, length, look, aspect, song, who is in it) → production create → reference_sheet for every recurring character, place and prop (paint them; a style frame when the look matters) → scenes (place, time, light, the 180° line) → shots → read the notes and checks and fix them → show the plan → render_shots keyframes → look at them if you can see pictures → render_shots clips → assemble_cut.',
    '- Coverage: open scenes on an establishing wide (movies, episodes, anime); dialogue in shot / reverse shot with over-the-shoulders and singles, eyelines matched, everyone on their side of the line; cut on action; vary sizes (wide → medium → close as tension rises); inserts for objects that matter; motivated camera moves only.',
    '- Lenses: 14–24mm wide spaces and energy, 35–50mm natural, 85–135mm faces and compression. Angles: low = power, high = vulnerability, dutch = unease (sparingly), POV / over-the-shoulder for subjectivity.',
    '- Music videos: performance shots lip-sync to the vocals (lines marked sung, or no lines), cuts land on the beat (worked out from the song’s tempo), verses calmer, choruses wider and faster. Adverts: hook in 2 s, the product clear, a hero shot, an end card. Anime: held frames, reaction shots, impact moments.',
    '- Consistency: everyone recurring gets a character sheet; every place a location sheet; important props a prop sheet; one look for the whole production. Keyframe paths paint from those sheets; continue = one take across two shots.',
    '- Lengths are worked out (lines at speaking pace, the camera move, the pace of the kind, the beat). Only pass duration to fix one by hand. A shot longer than the model’s longest clip: split it into two, the second with continuity: continue.',
    ctx.voice ? '- Out loud: talk the plan through briefly; details are on the Board (open_director tab board).' : '- The Board (open_director tab: board) shows references, scenes and shots with thumbnails and notes.'
  ].join('\n')
}
