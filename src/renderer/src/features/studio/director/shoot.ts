// Shooting a production's shots. Per shot, by its path (`cinema.ts pickModel`):
// - keyframe: the image editor paints the first frame from the references — each character's sheet view that matches
//   how they face the camera, the scene's location view that fits the camera, props, the style frame — with the
//   framing, poses and light of the shot; the clip renders on it (a chained render: `then` into `firstFrame`, so the
//   queue finishes it with the Studio closed). A painting model (the production's, Settings → Images → Director)
//   paints the frame instead; it unloads and the image editor (Qwen Image 2.1 Edit unless Settings says otherwise)
//   makes it on-model — the characters from their sheets, the place from its location sheet, the props from theirs.
//   Each model leaves the GPU before the next one in the chain loads (`GenFollowUp.free`).
// - reference: the sheets go straight into a reference-to-video model as <Picture n> (and the voices as <Audio n>),
//   on the keyframe when there is one.
// - continue: starts on the last frame of the shot before (one continuous take).
// Lip sync: the shot's lines are spoken in each character's voice and laid at the times the maths gave them into one
// guide track from frame 0 (sung lines / music-video performance: the song's vocals for the shot's span) — the model
// moves the lips to it. Results reach the production through main's hook; `landing.ts` puts clips on the timeline.
import type { Production, Scene, Shot, ShotPerson } from '@shared/production'
import type { Character, GenJob, GenRequest, ID, RecipeInfo, SheetSlot } from '@shared/types'
import { ANATOMY, CONTINUOUS_TAKE, ENDS_ON_LAST, faceHidden, SILENT, STEADY, styleGuard, timedBeats, type TakePlan } from '@shared/inspect'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { characterRefs, pickEditRecipe, pickTextImageRecipe, sceneImageRequest, takesImages, withChoice, withEditSettings } from '@/lib/characters'
import { isFlowCanceled, passthroughRun, startFlow, type FlowRun } from '@/lib/flows'
import { buildPrompt, cameraTags, h3Clock, negativeFor, promptFormat, type PromptSubject } from '@/lib/prompt-format'
import { hasVoice, voiceReferences } from '@/lib/voice-refs'
import { lipSyncPass, needsLipSyncPass, withLipSync } from '@/lib/lip-sync'
import { encodeWav } from '@/components/audio'
import { db } from '@/stores/db'
import { useGen, waitForChain } from '@/stores/gen'
import { cameraWords, limitsOf, sheetAngleFor, viewFor } from './cinema'
import { getProduction, imageOf, placeSheet, refOf, replan, sceneOf, shotNo, songOf, updateProduction } from './production'
import { castCharacter, namedIn, refPicture, refsBusy, refsSettled } from './refs'

/** H3's frame: a clip that carries on from a frame repeats it as its first frame (trimmed when it lands). */
export const CARRY_TRIM = 1 / 24

const live = (id: ID | undefined): ID | undefined => (id && db.get('assets', id) ? id : undefined)

export function peopleOf(p: Production, shot: Shot): { person: ShotPerson; c?: Character }[] {
  return shot.people.map((person) => ({ person, c: (person.characterId && db.get('characters', person.characterId)) || castCharacter(p, person.name) }))
}

/**
 * How a character looks, word for word: the production's bible for them (written from their approved sheet by a model
 * that can see), else their own appearance.
 */
export function lookOf(p: Production, c: Character | undefined, name?: string): string | undefined {
  const sheet = p.refs.find((r) => r.kind === 'character' && ((c && r.characterId === c.id) || (!!name && r.name.toLowerCase() === name.toLowerCase())))
  return sheet?.bible?.trim() || c?.appearance?.trim() || sheet?.description?.trim() || undefined
}

/** The lines that keep each person on-model in a prompt: their look word for word, a hidden face kept hidden. */
function lookLines(p: Production, people: { person: ShotPerson; c?: Character }[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const { person, c } of people) {
    const key = c?.id ?? person.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const look = lookOf(p, c, person.name)
    if (look) out.push(`${person.name} looks exactly like this: ${look.replace(/[.\s]+$/, '')}.`)
    if (faceHidden(look)) out.push(`${person.name}'s face is ALWAYS completely hidden behind their mask — never draw a human face, skin, nose, mouth or hair where the mask is.`)
  }
  return out
}

/** Words that say people are in a shot though nobody is named (a crowd, soldiers, a figure in the doorway). */
export const UNNAMED_PEOPLE = /\b(crowd|people|person|someone|somebody|figure|figures|man|men|woman|women|child|children|kids?|students?|soldiers?|guards?|villagers?|passers?-?by|pedestrians?|dancers?|audience|army|team|band|strangers?|silhouettes?)\b/i

export const SIDE: Record<string, string> = { left: 'on the left of the frame', center: 'in the centre of the frame', right: 'on the right of the frame' }
export const FACING: Record<string, string> = {
  camera: 'facing the camera',
  'three-quarter-left': 'turned three-quarters toward screen-left',
  'three-quarter-right': 'turned three-quarters toward screen-right',
  left: 'facing screen-left, in profile',
  right: 'facing screen-right, in profile',
  away: 'with their back to the camera'
}

/** The scene's place and light in words. */
export function settingWords(p: Production, scene: Scene | undefined): { place: string; light: string } {
  const loc = refOf(p, scene?.locationId)
  const place = (loc ? `${loc.name}${loc.description ? ` — ${loc.description.slice(0, 220)}` : ''}` : (scene?.title ?? '')).replace(/[.\s]+$/, '')
  const light = [scene?.time, scene?.lighting, scene?.weather, scene?.palette ? `palette: ${scene.palette}` : ''].filter(Boolean).join(', ')
  return { place, light }
}

/** The first frame in words, for the image editor: camera, the moment, each person's place / facing / pose, the setting and light. */
export function stillPrompt(p: Production, shot: Shot, scene: Scene | undefined, people: ShotPerson[] = shot.people): string {
  const { place, light } = settingWords(p, scene)
  const who = people.map((x) => [`${x.name} ${SIDE[x.side] ?? ''}${x.depth ? `, in the ${x.depth}` : ''}`, FACING[x.facing], x.pose, x.action, x.expression ? `${x.expression} expression` : ''].filter(Boolean).join(', ')).join('. ')
  const action = shot.action?.trim() ? (/[.!?]$/.test(shot.action.trim()) ? shot.action.trim() : `${shot.action.trim()}.`) : ''
  return [cameraWords(shot.camera), action, who && `${who}.`, place && `Setting: ${place}.`, light && `Light: ${light}.`, scene?.mood ? `Mood: ${scene.mood}.` : '', people.length ? '' : 'Nobody in frame unless described.']
    .filter(Boolean)
    .join(' ')
}

/**
 * The clip in the video model's own words. H3 (a director's block): ONE continuous take — a "[Shot 1]" tag with timed
 * beats reads as a multi-shot script there and the model cuts to invented shots — the framing held, the place, exactly
 * the people in the first frame with their looks word for word, how the take unfolds (the take plan's three beats when
 * there is one, starting on what the first frame really shows), the light, that it ends on the last frame, steady
 * anatomy, and silent mouths unless someone speaks or sings (FastH3 makes up speech by itself). Other models: the
 * format's own words.
 */
export function clipPrompt(
  p: Production,
  shot: Shot,
  scene: Scene | undefined,
  recipeId: string,
  opts: { looks?: boolean; tags?: string; people?: { person: ShotPerson; c?: Character }[]; take?: TakePlan; last?: boolean; seconds?: number; notes?: string } = {}
): string {
  const fmt = promptFormat(recipeId)
  const { place, light } = settingWords(p, scene)
  // A performance that lip-syncs to the song's vocals: whoever faces the camera most sings it (the guide drives their
  // lips; the words say so, so the model animates singing rather than talking or a still mouth).
  const spoken = (shot.lines ?? []).filter((l) => !l.thought && l.text.trim())
  const sungGuide = !!shot.lipSync && !!songOf(p) && (spoken.some((l) => l.sung) || (p.kind === 'music-video' && !spoken.length))
  const singer = sungGuide ? singerOf(p, shot) : undefined
  if (fmt.format === 'h3') return takeClipPrompt(p, shot, scene, { place, light, spoken, singer, sungGuide, ...opts })
  const subjects: PromptSubject[] = (opts.people ?? peopleOf(p, shot)).map(({ person, c }) => ({
    name: person.name,
    look: opts.looks ? (c?.appearance || undefined) : undefined,
    pose: person.pose,
    action: person === singer ? [person.action, 'sings the song with feeling, lips moving exactly with the vocals'].filter(Boolean).join(', ') : person.action,
    motion: person.motion && person.motion !== person.action ? person.motion : undefined,
    expression: person.expression
  }))
  const body = buildPrompt(fmt, {
    camera: cameraWords(shot.camera).replace(/\.$/, ''),
    action: shot.action,
    subjects,
    setting: place || undefined,
    lighting: light || undefined,
    mood: scene?.mood,
    style: [p.look, p.videoTrigger].filter(Boolean).join(', ') || undefined,
    dialogue: (shot.lines ?? []).map((l) => ({ speaker: l.speaker, text: l.text, thought: l.thought || undefined, at: l.at })),
    sound: shot.sound || (p.kind === 'music-video' ? 'the music of the song' : [scene?.weather, refOf(p, scene?.locationId) ? `the ambience of ${refOf(p, scene?.locationId)!.name}` : ''].filter(Boolean).join(', ') || undefined)
  })
  return opts.tags ? `${opts.tags}. ${body}` : body
}

/** An H3 clip as one continuous take (`clipPrompt`). */
function takeClipPrompt(
  p: Production,
  shot: Shot,
  scene: Scene | undefined,
  o: {
    place: string
    light: string
    spoken: NonNullable<Shot['lines']>
    singer?: ShotPerson
    sungGuide: boolean
    tags?: string
    people?: { person: ShotPerson; c?: Character }[]
    take?: TakePlan
    last?: boolean
    seconds?: number
    notes?: string
  }
): string {
  const people = o.people ?? peopleOf(p, shot)
  const seconds = o.seconds ?? shot.duration
  const doing = people.map(({ person }) => {
    const where = [SIDE[person.side], person.depth ? `in the ${person.depth}` : '', FACING[person.facing]].filter(Boolean).join(', ')
    const act = person === o.singer ? [person.action, 'sings the song with feeling, lips moving exactly with the vocals'].filter(Boolean).join(', ') : person.action
    return [`${person.name} — ${where}`, person.pose ? `starts ${person.pose}` : '', act, person.motion && person.motion !== person.action ? `then ${person.motion}` : '', person.expression ? `${person.expression} expression` : ''].filter(Boolean).join(', ')
  })
  const crowd = UNNAMED_PEOPLE.test(shot.action ?? '')
  const nobody = !people.length && !crowd
  const silent = !o.spoken.length && !o.sungGuide && !shot.lipSync
  // Every line in order at its time — thoughts as voice-over, with the lips still.
  const lines = (shot.lines ?? [])
    .filter((l) => l.text.trim())
    .map((l) => {
      const when = l.at !== undefined && l.at >= 0 ? `At ${h3Clock(l.at)} ` : ''
      return l.thought ? `${when}${l.speaker} thinks, in voice-over (lips still): "${l.text}"` : `${when}${l.speaker} says${l.sung ? ', singing' : ''}: "${l.text}"`
    })
  // Nobody speaks: silent mouths (only a voice-over, when there are thoughts).
  const voice = silent ? (lines.length ? `${lines.join(' ')} Every mouth stays closed and still for the whole shot — the only voice is the voice-over.` : SILENT) : lines.join(' ')
  const sound = shot.sound || (p.kind === 'music-video' ? 'the music of the song' : [scene?.weather, refOf(p, scene?.locationId) ? `the ambience of ${refOf(p, scene?.locationId)!.name}` : ''].filter(Boolean).join(', ') || 'natural room tone')
  const beats = o.take?.beats
  return [
    [p.videoTrigger, o.tags].filter(Boolean).join('. '),
    CONTINUOUS_TAKE,
    `FRAMING (held for the whole take): ${cameraWords(shot.camera)}`,
    o.place ? `PLACE: ${o.place}.` : '',
    nobody
      ? 'There are NO people, NO human characters, NO human figures, NO hands and NO human faces anywhere in this shot at any time — only the place and what the shot describes.'
      : doing.length
        ? `CHARACTERS (exactly these, exactly as in the first frame, in every frame; nobody else appears): ${doing.join('. ')}.`
        : '',
    ...lookLines(p, people),
    shot.action?.trim() ? `WHAT HAPPENS: ${shot.action.trim().replace(/[.\s]+$/, '')}.` : '',
    beats ? timedBeats(beats, seconds) : '',
    o.light ? `LIGHT: ${o.light}.` : '',
    scene?.mood ? `MOOD: ${scene.mood}.` : '',
    o.last ? ENDS_ON_LAST : '',
    STEADY,
    people.length || crowd ? ANATOMY : '',
    voice,
    o.singer && !o.spoken.length ? `${o.singer.name} sings the song, lips moving exactly with the vocals.` : '',
    p.look || styleGuard(p.look) ? `Style: ${[p.look?.trim().replace(/[.\s]+$/, ''), styleGuard(p.look)].filter(Boolean).join('. ')}` : '',
    o.notes ?? '',
    `Ambient sound: ${sound}.`
  ]
    .filter(Boolean)
    .join('\n')
}

/** Who sings a lip-synced shot: the person a sung line names, else the one who faces the camera most. */
function singerOf(p: Production, shot: Shot): ShotPerson | undefined {
  const named = (shot.lines ?? []).find((l) => l.sung)?.speaker.toLowerCase()
  if (named) {
    const hit = shot.people.find((x) => x.name.toLowerCase() === named)
    if (hit) return hit
  }
  const rank: Record<string, number> = { camera: 0, 'three-quarter-left': 1, 'three-quarter-right': 1, left: 2, right: 2, away: 9 }
  return [...shot.people].filter((x) => x.facing !== 'away').sort((a, b) => (rank[a.facing] ?? 5) - (rank[b.facing] ?? 5) || (a.depth === 'background' ? 1 : 0) - (b.depth === 'background' ? 1 : 0))[0]
}

// ─── References ──────────────────────────────────────────────────────────────
// A render gets only what its shot shows: each person in it from their own sheet — the panel that matches how the
// camera sees them, then their face (their outfit, in a wide shot) — the scene's place from its location sheet in the
// view that fits the camera, the props it uses and the user's own pictures for it. Never another character's pictures,
// another place, a style frame or a painting of strangers: an edit model mixes whatever it is given.

export interface Refs {
  /** Everyone in the shot: the shot list's people, plus cast members its action names that the list left out (`added`). */
  people: { person: ShotPerson; c?: Character; added?: boolean }[]
  /** Those of them who are Stitch characters. */
  characters: Character[]
  /** The sheet angle each character is seen from. */
  angles: Record<ID, SheetSlot>
  /** The place's view for this camera, from its location sheet. */
  place?: ID
  /** The location sheet it came from (the scene's own, or the one its title / the action names). */
  placeId?: ID
  placeName?: string
  placeView?: string
  things: { name: string; ref: ID; user?: boolean }[]
}

export function refsFor(p: Production, shot: Shot, scene: Scene | undefined): Refs {
  const people: Refs['people'] = peopleOf(p, shot)
  const castSheets = p.refs.filter((r) => r.kind === 'character' && r.characterId)
  const castNames = castSheets.map((r) => r.name)
  for (const sheet of castSheets) {
    const c = db.get('characters', sheet.characterId!)
    if (!c || people.some((x) => x.c?.id === c.id)) continue
    if (!namedIn(shot.action ?? '', sheet.name, castNames) && !namedIn(shot.action ?? '', c.name, castNames)) continue
    // A free side of the frame, turned towards whoever is already there.
    const side = (['right', 'left', 'center'] as const).find((x) => !people.some((y) => y.person.side === x)) ?? 'center'
    const facing = !people.length ? 'camera' : side === 'right' ? 'three-quarter-left' : side === 'left' ? 'three-quarter-right' : 'camera'
    people.push({ person: { name: c.name, characterId: c.id, side, facing }, c, added: true })
  }
  const characters = [...new Map(people.filter((x) => x.c).map((x) => [x.c!.id, x.c!])).values()]
  const angles = Object.fromEntries(people.filter((x) => x.c).map((x) => [x.c!.id, sheetAngleFor(x.person.facing, shot.camera.angle)]))
  // The scene's place; a scene without a sheet takes the one place with a sheet its title or the action names.
  let sheet = placeSheet(p, scene)
  if (!sheet) {
    const places = p.refs.filter((r) => r.kind === 'location' && Object.values(r.views).some((id) => live(id)))
    const named = places.filter((r) => namedIn(`${scene?.title ?? ''} ${shot.action ?? ''}`, r.name, places.map((x) => x.name)))
    if (named.length === 1) sheet = named[0]
  }
  const view = viewFor(shot, scene)
  const place = sheet ? refPicture(sheet, view) : undefined
  const placeView = sheet && place ? (Object.entries(sheet.views).find(([, id]) => id === place)?.[0] ?? view) : undefined
  // The props the shot uses (and any its action names), each in the view that fits.
  const props = p.refs.filter((r) => r.kind === 'prop')
  const used = new Set(shot.props ?? [])
  for (const r of props) if (!used.has(r.id) && namedIn(shot.action ?? '', r.name, props.map((x) => x.name))) used.add(r.id)
  const propView = shot.camera.size === 'insert' || shot.camera.size === 'ecu' ? 'detail' : shot.camera.angle === 'overhead' ? 'top' : undefined
  const things: Refs['things'] = [...used]
    .map((id) => refOf(p, id))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .map((r) => ({ name: r.name, ref: refPicture(r, propView)! }))
    .filter((t) => !!t.ref)
  // The user's own pictures for this shot (an outfit, a pose, an object, a look).
  for (const id of shot.imageRefs ?? []) if (live(id)) things.push({ name: db.get('assets', id)?.name?.replace(/\.[a-z0-9]{2,5}$/i, '') || 'what this reference shows', ref: id, user: true })
  return { people, characters, angles, place, placeId: place ? sheet?.id : undefined, placeName: sheet?.name, placeView, things }
}

/** The scene as the references see it: set in the place whose picture goes in, when that's not the scene's own sheet. */
export function sceneWithPlace(scene: Scene | undefined, refs: Refs): Scene | undefined {
  if (!refs.placeId || scene?.locationId === refs.placeId) return scene
  return { ...(scene ?? { id: '', title: '', time: '', lighting: '' }), locationId: refs.placeId }
}

/** One picture a render is given, and what it stands for. */
export interface Picture {
  id: ID
  who?: Character
  place?: boolean
  thing?: { name: string; user?: boolean }
  /** What it shows, in words ("seen from the left", "their face straight on"). */
  what: string
}

const CLOSE_SIZES = new Set(['ecu', 'cu'])
const WIDE_SIZES = new Set(['full', 'ws', 'ews'])
const EXPRESSION_SLOTS: [RegExp, SheetSlot, string][] = [
  [/smil|happy|joy|laugh|grin|delight|cheer/i, 'expr-happy', 'smiling'],
  [/sad|sorrow|tear|cry|grief|melanchol|mourn/i, 'expr-sad', 'sad'],
  [/ang|rage|fur|scowl|snarl|livid/i, 'expr-angry', 'angry'],
  [/surpris|shock|astonish|wide-eyed|gasp|startl/i, 'expr-surprised', 'surprised'],
  [/calm|neutral|serene|stoic|blank|composed/i, 'expr-neutral', 'calm']
]
const SLOT_WORDS: Partial<Record<SheetSlot, string>> = {
  front: 'facing the camera',
  'three-quarter-left': 'in three-quarter view',
  'three-quarter-right': 'in three-quarter view',
  'profile-left': 'in profile',
  'profile-right': 'in profile',
  back: 'from behind',
  'low-angle': 'from below',
  'high-angle': 'from above',
  'full-body': 'full body, head to toe'
}

type Pick = { slot: SheetSlot; how: 'exact' | 'near' | 'mirror' | 'front' }
const picks = (exact: SheetSlot, near: SheetSlot[], mirror: SheetSlot[]): Pick[] => [
  { slot: exact, how: 'exact' },
  ...near.map((slot) => ({ slot, how: 'near' as const })),
  ...mirror.map((slot) => ({ slot, how: 'mirror' as const })),
  { slot: 'front', how: exact === 'front' ? 'exact' : 'front' }
]
/** Sheet panels for each angle, best first: the angle, a step round on the same side, the other side (mirrored), straight on. */
const ANGLE_PICKS: Partial<Record<SheetSlot, Pick[]>> = {
  front: picks('front', ['expr-neutral', 'three-quarter-left', 'three-quarter-right'], []),
  'three-quarter-left': picks('three-quarter-left', ['profile-left'], ['three-quarter-right', 'profile-right']),
  'three-quarter-right': picks('three-quarter-right', ['profile-right'], ['three-quarter-left', 'profile-left']),
  'profile-left': picks('profile-left', ['three-quarter-left'], ['profile-right', 'three-quarter-right']),
  'profile-right': picks('profile-right', ['three-quarter-right'], ['profile-left', 'three-quarter-left']),
  back: picks('back', ['full-body'], []),
  'low-angle': picks('low-angle', [], []),
  'high-angle': picks('high-angle', [], [])
}

/** The panels of one person's sheet this shot needs: how the camera sees them, then what keeps them recognisable. */
function panelsFor(c: Character, person: ShotPerson, shot: Shot): { primary?: Picture; second?: Picture } {
  const has = (s: SheetSlot): ID | undefined => live(c.sheet[s])
  const angle = sheetAngleFor(person.facing, shot.camera.angle)
  const size = shot.camera.size
  const towards = person.facing === 'camera' || person.facing === 'three-quarter-left' || person.facing === 'three-quarter-right'
  const expr = person.expression ? EXPRESSION_SLOTS.find(([re]) => re.test(person.expression!)) : undefined
  let primary: Picture | undefined
  if (CLOSE_SIZES.has(size) && towards && expr && has(expr[1])) primary = { id: has(expr[1])!, who: c, what: `their face, ${expr[2]}` }
  else if (WIDE_SIZES.has(size) && person.facing === 'camera' && has('full-body')) primary = { id: has('full-body')!, who: c, what: 'full body, head to toe' }
  else {
    const pick = ANGLE_PICKS[angle]?.map((x) => ({ ...x, id: has(x.slot) })).find((x) => x.id)
    if (pick?.id) primary = { id: pick.id, who: c, what: pick.how === 'exact' ? (SLOT_WORDS[pick.slot] ?? 'as the shot sees them') : pick.how === 'near' ? `${SLOT_WORDS[pick.slot]} — turn them as described` : pick.how === 'mirror' ? `${SLOT_WORDS[pick.slot]} from the other side — mirror it` : 'facing the camera — turn them as described' }
    else if (live(c.referenceAssetId)) primary = { id: c.referenceAssetId!, who: c, what: 'their portrait' }
  }
  // Recognisable: the outfit head to toe in a wide shot, else the face straight on (the sheet's, else their portrait).
  const face = has('front') ?? live(c.referenceAssetId)
  const body = has('full-body')
  const id2 = (WIDE_SIZES.has(size) ? [body, face] : [face, body]).find((id) => id && id !== primary?.id)
  return { primary, second: id2 ? { id: id2, who: c, what: id2 === body ? 'their outfit, head to toe' : 'their face straight on' } : undefined }
}

/**
 * The pictures a render of this shot gets, at most `cap`: everyone in front first (the panel for how the camera sees
 * them), the place, the props and the user's pictures, then a second panel for the people in front, then whoever is far
 * back. In order: each person's pictures together, then things, then the place — the place first in wide shots, where
 * the setting leads the frame.
 */
export function picturesFor(refs: Refs, shot: Shot, cap: number): Picture[] {
  const rank: Record<string, number> = { camera: 0, 'three-quarter-left': 1, 'three-quarter-right': 1, left: 2, right: 2, away: 3 }
  const cast = refs.people
    .filter((x): x is { person: ShotPerson; c: Character } => !!x.c)
    .filter((x, i, all) => all.findIndex((y) => y.c.id === x.c.id) === i)
    .sort((a, b) => Number(!!refs.people.find((x) => x.c?.id === a.c.id)?.added) - Number(!!refs.people.find((x) => x.c?.id === b.c.id)?.added) || (a.person.depth === 'background' ? 1 : 0) - (b.person.depth === 'background' ? 1 : 0) || (rank[a.person.facing] ?? 5) - (rank[b.person.facing] ?? 5))
  const front = cast.filter((x) => x.person.depth !== 'background' && shot.camera.size !== 'ews')
  const back = cast.filter((x) => !front.includes(x))
  const panels = new Map(cast.map((x) => [x.c.id, panelsFor(x.c, x.person, shot)]))
  const chosen: Picture[] = []
  const add = (pic: Picture | undefined): void => {
    if (pic && chosen.length < cap && !chosen.some((x) => x.id === pic.id)) chosen.push(pic)
  }
  for (const x of front) add(panels.get(x.c.id)?.primary)
  if (refs.place) add({ id: refs.place, place: true, what: `${refs.placeName ?? 'the place'}${refs.placeView ? ` (${refs.placeView} view)` : ''}` })
  for (const t of refs.things) add({ id: t.ref, thing: { name: t.name, user: t.user }, what: t.name })
  for (const x of front) add(panels.get(x.c.id)?.second)
  for (const x of back) add(panels.get(x.c.id)?.primary)
  const people = cast.flatMap((x) => chosen.filter((pic) => pic.who?.id === x.c.id))
  const things = chosen.filter((pic) => pic.thing)
  const place = chosen.filter((pic) => pic.place)
  const placeFirst = shot.camera.size === 'ews' || shot.camera.size === 'ws' || !people.length
  return placeFirst ? [...place, ...people, ...things] : [...people, ...things, ...place]
}

/** What each picture was, in words (on the job and the shot report). */
function picturesUsed(pics: Picture[]): string[] {
  return pics.map((pic) => (pic.who ? `${pic.who.name}: ${pic.what}` : pic.place ? `place: ${pic.what}` : pic.thing?.user ? `your picture: ${pic.what}` : `prop: ${pic.what}`))
}

/**
 * The keyframe made by the image editor from the shot's own references (Qwen Image 2.1 Edit unless Settings says
 * otherwise): who is the person in which picture, the place, the props — and that nothing else gets in.
 */
function keyframeFromRefs(p: Production, shot: Shot, scene: Scene | undefined, refs: Refs, editor: RecipeInfo, opts: { origin: GenRequest['origin']; label: string; meta: Record<string, unknown>; extra?: Record<string, unknown>; notes?: string }): GenRequest {
  const klein = editor.id === 'flux2-klein'
  const most = klein ? 4 : 6
  const cap = Math.min(editor.params.find((x) => x.key === 'images')?.maxItems ?? most, most)
  const pics = picturesFor(refs, shot, cap)
  const images = pics.map((x) => x.id)
  const label = (id: ID): string => (klein ? `image ${images.indexOf(id) + 1}` : `<image${images.indexOf(id) + 1}>`)
  const lines: string[] = []
  for (const c of refs.characters) {
    const mine = pics.filter((x) => x.who?.id === c.id)
    if (mine.length) lines.push(`${c.name} is the person in ${mine.map((x) => `${label(x.id)} (${x.what})`).join(' and ')}`)
  }
  for (const pic of pics.filter((x) => x.thing)) lines.push(pic.thing!.user ? `${label(pic.id)} is a reference for ${pic.thing!.name} — use only what it shows` : `the ${pic.thing!.name} is exactly the object in ${label(pic.id)} (the same shape, materials, colours and markings)`)
  const place = pics.find((x) => x.place)
  if (place) lines.push(`the setting is exactly the place in ${label(place.id)} — the same architecture, layout, materials, colours and landmarks, seen from this shot's camera, and nobody from it joins the picture`)
  const unseen = refs.people.filter((x) => !pics.some((pic) => pic.who && pic.who.id === x.c?.id)).map((x) => x.person.name)
  const all = shot.camera.size === 'ews'
  const inFront = refs.people.filter((x) => all || x.person.depth !== 'background')
  const n = inFront.length
  const count = n ? ` Exactly ${n === 1 ? 'one person' : `${['', '', 'two', 'three', 'four', 'five', 'six'][n] ?? n} people`} ${all ? 'in the frame' : 'in the foreground'}: ${inFront.map((x) => x.person.name).join(', ')}.` : refs.people.length ? '' : ' Nobody in frame unless described.'
  const rules = `${count} Use each picture only for what it is said to show. Keep each character's face, hair, skin tone, build and outfit exactly as in their own pictures — never mix one person's look with another's — but pose them as described here, not as they stand in their pictures, and leave out their pictures' plain backgrounds.${unseen.length ? ` ${unseen.join(', ')} ${unseen.length === 1 ? 'has' : 'have'} no picture: draw them as described.` : ''} Add no text.`
  // Word for word, every time: each person's look (the production's bible for them) and a hidden face kept hidden,
  // correct anatomy, the medium (a drawn production never drifts into 3D), and what the last take got wrong.
  const looks = lookLines(p, refs.people)
  const guard = [refs.people.length ? ANATOMY : '', styleGuard(p.look)].filter(Boolean).join(' ')
  const prompt = `${stillPrompt(p, shot, sceneWithPlace(scene, refs), refs.people.map((x) => x.person))}${p.look ? ` Style: ${p.look}.` : ''}${lines.length ? ` References: ${lines.join('; ')}.` : ''}${looks.length ? ` ${looks.join(' ')}` : ''}${rules}${guard ? ` ${guard}` : ''}${opts.notes ? ` ${opts.notes}` : ''}`
  let req: GenRequest = {
    recipeId: editor.id,
    params: { prompt, images, aspect: p.aspect, quality: '1', ...opts.meta, shotRefs: picturesUsed(pics) },
    label: opts.label,
    origin: opts.origin,
    characterIds: refs.characters.map((c) => c.id)
  }
  req = withEditSettings(req)
  if (opts.extra) req.params = { ...req.params, ...Object.fromEntries(Object.entries(opts.extra).filter(([k, v]) => v !== undefined && k !== 'images' && !(Array.isArray(v) && !v.length))) }
  // The frame is the shot's shape, never a sheet panel's.
  if (editor.params.some((x) => x.key === 'sizeFrom')) req.params.sizeFrom = 'aspect'
  return req
}

// ─── Keyframes ───────────────────────────────────────────────────────────────

/**
 * The keyframe render for a shot. Anything in it with a reference (a person with a sheet, the place, a prop, the
 * user's picture) → the image editor makes it straight from those references, never from a painting of strangers.
 * A shot with nothing to reference is painted from words in the production's look.
 */
export async function keyframeRequest(p: Production, shot: Shot, at: number, run?: FlowRun, take?: { notes?: string }): Promise<GenRequest> {
  const scene = sceneOf(p, shot.sceneId)
  const refs = refsFor(p, shot, scene)
  const recipes = useGen.getState().recipes
  // The production's own image model, else Settings → Images → Director.
  const img = imageOf(p)
  const chosen = img?.recipeId ? recipes.find((r) => r.id === img.recipeId && r.available) : undefined
  const painter = chosen && !takesImages(chosen) ? chosen : undefined
  const editor = chosen && takesImages(chosen) ? chosen : pickEditRecipe(recipes)
  const pictured = refs.characters.some((c) => characterRefs(c, 1).length) || !!refs.place || refs.things.length > 0
  // A take for the picture checks lands nowhere by itself (`take:` — the checks decide); a plain keyframe lands on the shot.
  const origin = { type: 'production' as const, id: p.id, sub: take ? `take:${shot.id}:key` : `key:${shot.id}` }
  const label = `${p.title} · #${shotNo(p, shot.id)} keyframe`
  const meta = { productionRun: at }
  if (pictured && editor) return keyframeFromRefs(p, shot, scene, refs, editor, { origin, label, meta, extra: chosen && chosen.id === editor.id ? img?.params : undefined, notes: take?.notes })
  // Painted from words in the production's look (its painting model, the plan's pick, or the best installed).
  const planned = run?.image ? recipes.find((r) => r.id === run.image!.recipeId && r.available && !takesImages(r)) : undefined
  const recipe: RecipeInfo | undefined = painter ?? planned ?? pickTextImageRecipe(recipes)
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  const model = painter && typeof img?.params?.model === 'string' ? img.params.model : planned ? run?.image?.model : undefined
  const fmt = promptFormat(recipe.id, model)
  const { place, light } = settingWords(p, scene)
  const prompt = buildPrompt(fmt, {
    camera: cameraWords(shot.camera),
    cameraTags: cameraTags(`${shot.camera.size} ${shot.camera.angle}`),
    action: shot.action,
    subjects: refs.people.map(({ person, c }) => ({ name: person.name, look: lookOf(p, c, person.name), tags: c?.appearanceTags, pose: person.pose, action: person.action, expression: person.expression, view: refs.angles[c?.id ?? ''] })),
    setting: place || undefined,
    lighting: light || undefined,
    mood: scene?.mood,
    style: p.look || undefined,
    extra: take?.notes || undefined
  })
  let req = sceneImageRequest({ prompt, characters: [], aspect: p.aspect, origin, recipeId: recipe.id, formatted: true, negative: negativeFor(fmt), meta, extraParams: model ? { model } : undefined, facesPass: false })
  req = { ...req, label, characterIds: refs.characters.length ? refs.characters.map((c) => c.id) : undefined }
  // The production's own painting model: every setting chosen for it (sampling, hires fix, LoRAs…).
  if (painter && img) req = await withChoice(req, img)
  return req
}

/** Put `next` at the end of a request's chain of follow-ups (the image models leave the GPU before the video model loads). */
function chainTo(req: GenRequest, next: GenRequest, into: 'firstFrame'): GenRequest {
  if (!req.then) return { ...req, then: { request: next, into, free: true } }
  return { ...req, then: { ...req.then, request: chainTo(req.then.request, next, into) } }
}

// ─── Lip sync ────────────────────────────────────────────────────────────────

async function decode(path: string, ctx: BaseAudioContext): Promise<AudioBuffer> {
  const res = await fetch(fileUrl(path))
  if (!res.ok) throw new Error('Could not read a spoken line')
  return ctx.decodeAudioData(await res.arrayBuffer())
}

/** The song's vocals stem when it has one. */
export function vocalsStem(songId: ID): ID | undefined {
  const stems = db.get('songs', songId)?.stems ?? []
  const id = (stems.find((s) => /^vocals?$/i.test(s.label.trim())) ?? stems.find((s) => /lead/i.test(s.label)) ?? stems.find((s) => /vocal/i.test(s.label) && !/back|instrument/i.test(s.label)))?.assetId
  return id && db.get('assets', id) ? id : undefined
}

/** Splits in progress per song (one split serves every shot that waits for it). */
const splitting = new Map<ID, Promise<ID>>()

/**
 * The song's vocals stem, split first when the song has none (waits for the split; a first split may install the
 * stem splitter, which the tools ask the user about beforehand — `vocalsReady`). Fails as soon as the split does.
 */
export function vocalsOf(songId: ID): Promise<ID> {
  const have = vocalsStem(songId)
  if (have) return Promise.resolve(have)
  const running = splitting.get(songId)
  if (running) return running
  const work = (async () => {
    const song = db.get('songs', songId)
    if (!song?.assetId) throw new Error('The song has no audio yet')
    const run = await invoke('music:stems', song.assetId, { split: 2, songId })
    for (let i = 0; i < 1800; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      const id = vocalsStem(songId)
      if (id) return id
      const now = (await invoke('music:toolRuns').catch(() => [])).find((x) => x.id === run.id)
      if (now?.state === 'error' || now?.state === 'canceled') throw new Error(`Splitting the song's vocals ${now.state === 'canceled' ? 'was canceled' : `failed: ${now.error ?? 'unknown error'}`}`)
    }
    throw new Error('Splitting the song into vocals took over an hour')
  })()
  splitting.set(songId, work)
  work.catch(() => {}).finally(() => splitting.delete(songId))
  return work
}

/**
 * Can the shots lip-sync to this production's song? Its vocals are split (or splitting), or the stem splitter is
 * installed; otherwise what installing it costs — never installed without the user's yes.
 */
export async function vocalsReady(p: Production): Promise<{ ok: true } | { ok: false; install: string }> {
  const song = songOf(p)
  if (!song || vocalsStem(song.id) || splitting.has(song.id)) return { ok: true }
  const s = await invoke('music:toolsStatus').catch(() => undefined)
  if (!s || (s.stems === 'ready' && s.runtime === 'ready')) return { ok: true }
  const size = s.stemsBytes ? `about ${Math.round(s.stemsBytes / 1024 ** 2)} MB${s.runtime !== 'ready' ? ' plus the voice engine runtime' : ''}` : 'a one-time download'
  return { ok: false, install: `Lip sync to the song needs its vocals split out, and the stem splitter isn’t installed yet (${size}).` }
}

/**
 * The guide a clip lip-syncs to, from frame 0: sung (music video performance, or lines marked sung) = the song's
 * vocals for the shot's span; spoken = each line in its character's voice at its time. Undefined = nothing to sync.
 */
export async function shotGuide(p: Production, shot: Shot, seconds: number): Promise<{ id?: ID; notes: string[] }> {
  const notes: string[] = []
  const origin = { type: 'production' as const, id: p.id, sub: `voice:${shot.id}` }
  const spoken = (shot.lines ?? []).filter((l) => !l.thought && l.text.trim())
  const song = songOf(p)
  const sung = !!song && (spoken.some((l) => l.sung) || (p.kind === 'music-video' && !spoken.length))
  // The guide runs on the clip's own clock: a carried-on take starts with the previous clip's last frame repeated,
  // which the landing trims off — so its audio starts that frame earlier and the lips stay exactly on the song.
  const head = shot.model?.path === 'continue' ? CARRY_TRIM : 0
  if (sung && song) {
    const vocals = await vocalsOf(song.id)
    // (A carried-on take never opens the cut, so its span always starts after the song's first frame.)
    const start = Math.max(0, (shot.songFrom ?? 0) - head)
    const cut = await invoke('music:edit', { op: 'crop', assetId: vocals, start, end: start + seconds }, { name: `${p.title} · #${shotNo(p, shot.id)} vocals` })
    await db.patch('assets', cut.id, { origin })
    return { id: cut.id, notes }
  }
  if (!spoken.length) return { notes }
  const decoder = new OfflineAudioContext(1, 1, 44100)
  const pieces: { buf: AudioBuffer; at: number; id: ID; who: ID }[] = []
  for (const l of spoken) {
    const c = (l.characterId && db.get('characters', l.characterId)) || castCharacter(p, l.speaker)
    if (!c || !hasVoice(c.voice)) {
      notes.push(`${l.speaker} has no voice, so “${l.text.slice(0, 40)}” isn't in the lip-sync guide.`)
      continue
    }
    const a = await invoke('voice:speak', { connectorId: c.voice!.connectorId, text: l.text, voice: c.voice!, name: `${c.name} · line`, characterIds: [c.id] })
    pieces.push({ buf: await decode(a.path, decoder), at: (l.at ?? 0.35) + head, id: a.id, who: c.id })
  }
  if (!pieces.length) return { notes }
  const rate = 44100
  const end = Math.max(seconds, ...pieces.map((x) => x.at + x.buf.duration + 0.3))
  const ctx = new OfflineAudioContext(1, Math.ceil(end * rate), rate)
  for (const x of pieces) {
    const src = ctx.createBufferSource()
    src.buffer = x.buf
    src.connect(ctx.destination)
    src.start(x.at)
  }
  const data = (await ctx.startRendering()).getChannelData(0)
  const people = [...new Set(pieces.map((x) => x.who))]
  const guide = await invoke('assets:saveBytes', encodeWav(data, rate), 'audio', 'wav', {
    source: 'voice',
    name: `${p.title} · #${shotNo(p, shot.id)} lines`,
    prompt: spoken.map((l) => `${l.speaker}: ${l.text}`).join('\n'),
    origin,
    characterIds: people,
    duration: data.length / rate,
    tags: ['production-guide']
  })
  for (const x of pieces) void invoke('assets:delete', x.id, true).catch(() => {})
  return { id: guide.id, notes }
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/** Seconds to render: the shot (plus the repeated first frame of a carried-on take), within the model's limits. */
export function renderSeconds(shot: Shot, recipe: RecipeInfo | undefined): number {
  const lim = limitsOf(recipe)
  const want = shot.duration + (shot.model?.path === 'continue' ? CARRY_TRIM : 0)
  return Math.min(lim.max, Math.max(lim.min, Math.ceil(want / lim.step - 1e-6) * lim.step))
}

/**
 * A shot's clip. `lastFrame` = the approved last frame it ends on (models that take one); `take` = it's a take for the
 * picture checks (lands nowhere by itself), with what the last take got wrong (`notes`) and the take's plan.
 */
export async function clipRequest(p: Production, shot: Shot, recipe: RecipeInfo, at: number, opts: { firstFrame?: string; guide?: ID; lastFrame?: ID; take?: { notes?: string; plan?: TakePlan } }): Promise<GenRequest> {
  const scene = sceneOf(p, shot.sceneId)
  const path = shot.model?.path ?? 'keyframe'
  // the settings the production chose for this video model first (keys it has); what the shot needs goes over them
  const chosen = Object.fromEntries(Object.entries(p.videoParams?.[recipe.id] ?? {}).filter(([k, v]) => v !== undefined && v !== null && recipe.params.some((x) => x.key === k)))
  const params: Record<string, unknown> = { ...chosen, duration: renderSeconds(shot, recipe), aspect: p.aspect, productionRun: at }
  if (opts.firstFrame && recipe.params.some((x) => x.key === 'firstFrame')) params.firstFrame = opts.firstFrame
  const last = opts.lastFrame && params.firstFrame && recipe.params.some((x) => x.key === 'lastFrame') ? opts.lastFrame : undefined
  if (last) params.lastFrame = last
  if (recipe.params.some((x) => x.key === 'sizeFrom')) params.sizeFrom = opts.firstFrame || path === 'keyframe' ? 'image' : 'aspect'
  if (opts.guide && recipe.params.some((x) => x.key === 'voiceGuide')) params.voiceGuide = opts.guide
  // The production's quality (Auto = the best the GPU that renders it holds), for models that take a preset.
  if (recipe.params.some((x) => x.key === 'videoQuality')) params.videoQuality = p.quality ?? 'auto'
  // Its LoRAs for the video model (motion, camera, style), on models that take them.
  if (p.videoLoras?.length && recipe.params.some((x) => x.type === 'loras')) params.loras = p.videoLoras
  const refs = refsFor(p, shot, scene)
  let tags = ''
  if (path === 'reference' && recipe.params.some((x) => x.key === 'images')) {
    // The same pictures a keyframe gets, by the same rules: only what this shot shows.
    const cap = Math.min(recipe.params.find((x) => x.key === 'images')?.maxItems ?? 9, 7)
    const pics = picturesFor(refs, shot, cap)
    const images: ID[] = pics.map((x) => x.id)
    const at = (id: ID): string => `<Picture ${images.indexOf(id) + 1}>`
    const lines: string[] = []
    for (const c of refs.characters) {
      const mine = pics.filter((x) => x.who?.id === c.id)
      if (mine.length) lines.push(`${mine.map((x) => at(x.id)).join(' and ')} ${mine.length > 1 ? 'show' : 'is'} ${c.name} (${mine.map((x) => x.what).join('; ')})`)
    }
    for (const pic of pics.filter((x) => x.thing)) lines.push(pic.thing!.user ? `${at(pic.id)} is a reference for ${pic.thing!.name}` : `${at(pic.id)} is the ${pic.thing!.name}`)
    const placePic = pics.find((x) => x.place)
    if (placePic) lines.push(`${at(placePic.id)} is the place`)
    if (!images.length && opts.firstFrame && live(opts.firstFrame)) {
      images.push(opts.firstFrame)
      lines.push('<Picture 1> is the first frame')
    }
    if (pics.length) params.shotRefs = picturesUsed(pics)
    // The user's clip whose motion and camera this shot follows (H3 takes 2–15 s): its soundtrack is <Audio 1>, so
    // the other sounds count on from 2.
    const refKey = recipe.params.find((x) => x.key === 'refVideo' || x.type === 'video')?.key
    const refClip = refKey && live(shot.refVideo) ? db.get('assets', shot.refVideo!) : undefined
    const useRef = !!refClip && (!refClip.duration || (refClip.duration >= 2 && refClip.duration <= 15))
    const tag = (n: number): string => `<Audio ${n + (useRef ? 1 : 0)}>`
    const voices = recipe.params.some((x) => x.key === 'audios') && !opts.guide ? await voiceReferences(refs.characters.filter((c) => hasVoice(c.voice))) : {}
    const audios: ID[] = []
    for (const c of refs.characters) {
      const v = voices[c.id]
      if (!v || audios.length >= 3) continue
      audios.push(v)
      lines.push(`${c.name} speaks with the voice of ${tag(audios.length)}`)
    }
    // The user's own sounds for the shot (an effect, a voice, an ambience).
    if (recipe.params.some((x) => x.key === 'audios') && !opts.guide) {
      for (const id of shot.audioRefs ?? []) {
        if (!live(id) || audios.length >= 3 || audios.includes(id)) continue
        audios.push(id)
        lines.push(`${tag(audios.length)} is a sound in the shot (${db.get('assets', id)?.name ?? 'a reference sound'})`)
      }
    }
    if (images.length) params.images = images
    if (audios.length) params.audios = audios
    if (useRef && refKey) {
      params[refKey] = shot.refVideo
      lines.push('<Video 1> shows the motion and camera move to follow')
    }
    tags = lines.join('. ')
  }
  params.prompt = clipPrompt(p, shot, sceneWithPlace(scene, refs), recipe.id, { looks: path === 'text', tags, people: refs.people, take: opts.take?.plan ?? shot.take, last: !!last, seconds: params.duration as number, notes: opts.take?.notes })
  return {
    recipeId: recipe.id,
    params,
    label: `${p.title} · #${shotNo(p, shot.id)}`,
    origin: { type: 'production', id: p.id, sub: opts.take ? `take:${shot.id}:clip` : `clip:${shot.id}` },
    characterIds: refs.characters.length ? refs.characters.map((c) => c.id) : undefined
  }
}

// ─── Running ─────────────────────────────────────────────────────────────────

export type ShootWhat = 'keyframes' | 'clips' | 'both'

export interface ShootReport {
  /** `refs` = the pictures the shot's render was given (who / which panel, the place's view, props). */
  queued: { shot: string; what: string; jobs: ID[]; refs?: string[] }[]
  skipped: { shot: string; why: string }[]
  notes: string[]
}

/** Wait for a shot's render in progress to finish (its clip), up to `ms`. */
async function settle(prodId: ID, shotId: ID, ms: number): Promise<Shot | undefined> {
  const end = Date.now() + ms
  for (;;) {
    const s = getProduction(prodId)?.shots.find((x) => x.id === shotId)
    if (!s || s.status !== 'rendering' || Date.now() > end) return s
    const first = s.jobs?.keyframe ?? s.jobs?.clip
    if (first) await waitForChain(first).catch(() => {})
    await new Promise((r) => setTimeout(r, 1500))
  }
}

/**
 * Shoot shots, in order (a carried-on take waits for the one before). `which` = shot ids, 'all', or 'missing' (no
 * clip yet / no keyframe yet for keyframes). Keyframes alone are cheap to review; clips reuse a shot's keyframe. The
 * returned promise settles once every render is queued; `onQueued` fires as each one is.
 */
export async function shootShots(prodId: ID, which: ID[] | 'all' | 'missing', what: ShootWhat, onQueued?: (r: ShootReport) => void, stop?: () => boolean): Promise<ShootReport> {
  let p = getProduction(prodId)
  if (!p) throw new Error('That production was deleted')
  // Every picture checked before anything is built on it (the production's picture checks: on whenever a model that
  // can see is set up) — keyframes, first → last frame takes and clips round by round (`qa.ts`).
  const qa = await import('./qa')
  if (qa.checksOn(p)) return qa.shootChecked(prodId, which, what, onQueued, stop)
  p = await updateProduction(prodId, (cur) => replan(cur))
  const report: ShootReport = { queued: [], skipped: [], notes: [] }
  // The user's own footage is never rendered.
  const chosen = p.shots.filter((s) => !s.footage && (which === 'all' ? true : which === 'missing' ? (what === 'keyframes' ? !live(s.keyframeAssetId) : !live(s.clipAssetId)) : which.includes(s.id)))
  // Stopped before anything went out: no plan, no models moved.
  if (!chosen.length || stop?.()) return report
  // Keyframes paint from the sheets: sheets still painting (asked for a moment ago) are waited for first, so no shot is
  // made from half a character — and the plan below is made from the GPUs as they are once they're in.
  if (what !== 'clips' && refsBusy(getProduction(prodId)!)) {
    if (!(await refsSettled(prodId, undefined, stop))) report.notes.push('Some reference sheets were still painting after an hour; the shots used what was ready.')
    if (stop?.() || !getProduction(prodId)) return report
    p = getProduction(prodId)!
  }
  const recipes = useGen.getState().recipes
  const intent = [p.look, p.logline].filter(Boolean).join('. ')
  const run = await startFlow(
    {
      kind: 'production-shots',
      label: `${p.title} · ${chosen.length} shot${chosen.length === 1 ? '' : 's'}`,
      prompt: intent,
      needs: {
        edit: { intent, count: chosen.length },
        ...(what !== 'keyframes' ? { video: { intent, dialogue: chosen.some((s) => s.lipSync), refs: chosen.some((s) => s.model?.path === 'reference'), recipeId: p.videoRecipeId } } : {}),
        ...(what !== 'keyframes' && chosen.some((s) => s.lipSync) ? { voice: {} } : {})
      }
    },
    { background: true }
  )
  try {
    for (const target of chosen) {
      // Stopped (or the production deleted) meanwhile: nothing more goes out.
      if (stop?.() || !getProduction(prodId)) break
      p = getProduction(prodId)!
      let shot = p.shots.find((s) => s.id === target.id)
      const no = `#${shotNo(p, target.id)}`
      if (!shot) continue
      if (shot.status === 'rendering' && shot.jobs) {
        report.skipped.push({ shot: no, why: 'already rendering' })
        continue
      }
      const model = shot.model
      const recipe = model ? recipes.find((r) => r.id === model.recipeId) : undefined
      if (what !== 'keyframes' && (!model || !recipe)) {
        report.skipped.push({ shot: no, why: 'no video model can render it (start ComfyUI / install MiniMax H3)' })
        continue
      }
      try {
        const at = Date.now()
        let path = model?.path ?? 'keyframe'
        let firstFrame: string | undefined
        // A carried-on take starts on the last frame of the shot before (waiting for it while it renders).
        if (what !== 'keyframes' && path === 'continue') {
          const i = p.shots.findIndex((s) => s.id === shot!.id)
          let prev = p.shots[i - 1]
          if (prev?.status === 'rendering') prev = (await settle(prodId, prev.id, 20 * 60_000)) ?? prev
          const prevClip = live(prev?.clipAssetId)
          if (prevClip) firstFrame = await invoke('editor:lastFrame', prevClip)
          else {
            path = 'keyframe'
            report.notes.push(`${no}: the shot before has no clip yet, so it starts on its own keyframe instead of carrying on.`)
          }
        }
        // A fresh keyframe for keyframes / both; clips alone reuse the one the shot has (a keyframe path needs one).
        const hasKey = !!live(shot.keyframeAssetId)
        const makeKey = path !== 'continue' && path !== 'text' && (what !== 'clips' || (path === 'keyframe' && !hasKey))
        const key = makeKey ? await keyframeRequest(p, shot, at, run) : undefined
        if (!key && hasKey && path !== 'continue' && what !== 'keyframes') firstFrame = shot.keyframeAssetId
        let req: GenRequest | undefined = key
        let used = key?.params.shotRefs as string[] | undefined
        let guide: ID | undefined
        if (what !== 'keyframes' && recipe) {
          if (shot.lipSync) {
            const g = await run.step('voice', () => shotGuide(p!, shot!, renderSeconds(shot!, recipe)))
            guide = g.id
            report.notes.push(...g.notes.map((n) => `${no}: ${n}`))
          }
          // A clip on the keyframe it already has ends on that keyframe's approved last frame (a fresh keyframe has none yet).
          let clip = await clipRequest(p, shot, recipe, at, { firstFrame, guide, lastFrame: !key && firstFrame && firstFrame === shot.keyframeAssetId ? live(shot.endFrameAssetId) : undefined })
          // A model that can't take the voice itself: the lip-sync pass over its clip syncs the mouths to the guide.
          if (guide && needsLipSyncPass(recipe)) {
            if (lipSyncPass()) clip = withLipSync(clip, guide)
            else report.notes.push(`${no}: ${recipe.name} can’t follow a voice by itself and the lip-sync pass (LatentSync) isn’t installed — the lips won’t match the line. Install it from Models (Lip sync), or use MiniMax H3.`)
          }
          req = key ? chainTo(key, clip, 'firstFrame') : clip
          used = used ?? (clip.params.shotRefs as string[] | undefined)
        }
        if (!req) {
          report.skipped.push({ shot: no, why: path === 'continue' ? 'it carries on from the shot before — it has no keyframe of its own' : 'nothing to render' })
          continue
        }
        await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === shot!.id ? { ...s, status: 'rendering', error: undefined, jobs: { at }, ...(guide ? { guideAssetId: guide } : {}) } : s)) }))
        const final: GenRequest = req
        const [job] = await run.step(what === 'keyframes' ? 'images' : 'video', () => useGen.getState().submit(run.pin(final)))
        await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === shot!.id && s.jobs?.at === at ? { ...s, jobs: { at, ...(key ? { keyframe: job.id } : { clip: job.id }) } } : s)) }))
        report.queued.push({ shot: no, what: what === 'keyframes' ? 'keyframe' : key ? `keyframe → ${recipe!.name} clip` : `${recipe!.name} clip${firstFrame ? ' on its keyframe' : ''}`, jobs: [job.id], ...(used?.length ? { refs: used } : {}) })
        onQueued?.(report)
        shot = getProduction(prodId)?.shots.find((s) => s.id === target.id)
      } catch (err) {
        if (isFlowCanceled(err)) throw err
        report.skipped.push({ shot: no, why: errorText(err) })
        await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === target.id ? { ...s, status: 'error', error: errorText(err), jobs: undefined } : s)) })).catch(() => {})
      }
    }
  } finally {
    run.done()
  }
  return report
}

/**
 * The request a shot's keyframe or clip renders with, as the Director would send it (its references, prompt, quality,
 * LoRAs, the lip-sync pass) — to open as a workflow on the ComfyUI page. The clip starts on the shot's keyframe, or the
 * last frame of the clip before for a carried-on take.
 */
export async function shotRequest(prodId: ID, shotId: ID, which: 'keyframe' | 'clip'): Promise<GenRequest> {
  const p = getProduction(prodId)
  const shot = p?.shots.find((s) => s.id === shotId)
  if (!p || !shot) throw new Error('That shot is gone.')
  const at = Date.now()
  if (which === 'keyframe') return keyframeRequest(p, shot, at, passthroughRun())
  const recipe = useGen.getState().recipes.find((r) => r.id === shot.model?.recipeId)
  if (!recipe) throw new Error('No video model is picked for this shot yet — plan it first.')
  let firstFrame = live(shot.keyframeAssetId) ? shot.keyframeAssetId : undefined
  if (shot.model?.path === 'continue') {
    const i = p.shots.findIndex((s) => s.id === shot.id)
    const prevClip = live(p.shots[i - 1]?.clipAssetId)
    if (prevClip) firstFrame = await invoke('editor:lastFrame', prevClip)
  }
  const guide = live(shot.guideAssetId) ? shot.guideAssetId : undefined
  const clip = await clipRequest(p, shot, recipe, at, { firstFrame, guide, lastFrame: live(shot.endFrameAssetId) })
  return guide && needsLipSyncPass(recipe) && lipSyncPass() ? withLipSync(clip, guide) : clip
}

/** Cancel a shot's render in progress. */
export async function cancelShot(prodId: ID, shotId: ID): Promise<void> {
  const s = getProduction(prodId)?.shots.find((x) => x.id === shotId)
  const ids = [s?.jobs?.keyframe, s?.jobs?.clip].filter((x): x is ID => !!x)
  const jobs = useGen.getState().jobs
  // The whole chain: a keyframe's follow-ups too.
  const chain: ID[] = []
  for (let id of ids) {
    for (let i = 0; i < 6 && id; i++) {
      chain.push(id)
      const next: GenJob | undefined = jobs[id]
      id = next?.next ?? ''
    }
  }
  for (const id of chain) await invoke('gen:cancel', id).catch(() => {})
  await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((x) => (x.id === shotId ? { ...x, status: x.clipAssetId ? 'done' : 'planned', jobs: undefined } : x)) }))
}
