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
import { errorText, fileUrl, invoke } from '@/lib/api'
import { characterRefs, characterRefsFor, facesPassRequest, pickEditRecipe, pickTextImageRecipe, sceneImageRequest, takesImages, withChoice } from '@/lib/characters'
import { isFlowCanceled, startFlow, type FlowRun } from '@/lib/flows'
import { buildPrompt, cameraTags, negativeFor, promptFormat, type PromptSubject } from '@/lib/prompt-format'
import { hasVoice, voiceReferences } from '@/lib/voice-refs'
import { encodeWav } from '@/components/audio'
import { db } from '@/stores/db'
import { useGen, waitForChain } from '@/stores/gen'
import { cameraWords, limitsOf, sheetAngleFor, viewFor } from './cinema'
import { getProduction, imageOf, placeSheet, refOf, replan, sceneOf, shotNo, songOf, updateProduction } from './production'
import { castCharacter, refPicture, refsBusy, refsSettled } from './refs'

/** H3's frame: a clip that carries on from a frame repeats it as its first frame (trimmed when it lands). */
export const CARRY_TRIM = 1 / 24

const live = (id: ID | undefined): ID | undefined => (id && db.get('assets', id) ? id : undefined)

function peopleOf(p: Production, shot: Shot): { person: ShotPerson; c?: Character }[] {
  return shot.people.map((person) => ({ person, c: (person.characterId && db.get('characters', person.characterId)) || castCharacter(p, person.name) }))
}

const SIDE: Record<string, string> = { left: 'on the left of the frame', center: 'in the centre of the frame', right: 'on the right of the frame' }
const FACING: Record<string, string> = {
  camera: 'facing the camera',
  'three-quarter-left': 'turned three-quarters toward screen-left',
  'three-quarter-right': 'turned three-quarters toward screen-right',
  left: 'facing screen-left, in profile',
  right: 'facing screen-right, in profile',
  away: 'with their back to the camera'
}

/** The scene's place and light in words. */
function settingWords(p: Production, scene: Scene | undefined): { place: string; light: string } {
  const loc = refOf(p, scene?.locationId)
  const place = (loc ? `${loc.name}${loc.description ? ` — ${loc.description.slice(0, 220)}` : ''}` : (scene?.title ?? '')).replace(/[.\s]+$/, '')
  const light = [scene?.time, scene?.lighting, scene?.weather, scene?.palette ? `palette: ${scene.palette}` : ''].filter(Boolean).join(', ')
  return { place, light }
}

/** The first frame in words, for the image editor: camera, the moment, each person's place / facing / pose, the setting and light. */
export function stillPrompt(p: Production, shot: Shot, scene: Scene | undefined): string {
  const { place, light } = settingWords(p, scene)
  const who = shot.people.map((x) => [`${x.name} ${SIDE[x.side] ?? ''}${x.depth ? `, in the ${x.depth}` : ''}`, FACING[x.facing], x.pose, x.action, x.expression ? `${x.expression} expression` : ''].filter(Boolean).join(', ')).join('. ')
  return [cameraWords(shot.camera), shot.action, who && `${who}.`, place && `Setting: ${place}.`, light && `Light: ${light}.`, scene?.mood ? `Mood: ${scene.mood}.` : '', shot.people.length ? '' : 'Nobody in frame unless described.']
    .filter(Boolean)
    .join(' ')
}

/** The clip in the video model's own words (H3: a director's shot with timed lines and a sound line). */
export function clipPrompt(p: Production, shot: Shot, scene: Scene | undefined, recipeId: string, opts: { looks?: boolean; tags?: string } = {}): string {
  const fmt = promptFormat(recipeId)
  const { place, light } = settingWords(p, scene)
  // A performance that lip-syncs to the song's vocals: whoever faces the camera most sings it (the guide drives their
  // lips; the words say so, so the model animates singing rather than talking or a still mouth).
  const spoken = (shot.lines ?? []).filter((l) => !l.thought && l.text.trim())
  const sungGuide = !!shot.lipSync && !!songOf(p) && (spoken.some((l) => l.sung) || (p.kind === 'music-video' && !spoken.length))
  const singer = sungGuide ? singerOf(p, shot) : undefined
  const subjects: PromptSubject[] = peopleOf(p, shot).map(({ person, c }) => ({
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
    style: p.look || undefined,
    dialogue: (shot.lines ?? []).map((l) => ({ speaker: l.speaker, text: l.text, thought: l.thought || undefined, at: l.at })),
    sound: shot.sound || (p.kind === 'music-video' ? 'the music of the song' : [scene?.weather, refOf(p, scene?.locationId) ? `the ambience of ${refOf(p, scene?.locationId)!.name}` : ''].filter(Boolean).join(', ') || undefined)
  })
  return opts.tags ? `${opts.tags}. ${body}` : body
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

// ─── Keyframes ───────────────────────────────────────────────────────────────

interface Refs {
  characters: Character[]
  angles: Record<ID, SheetSlot>
  place?: ID
  things: { name: string; ref: ID }[]
  style?: ID
}

function refsFor(p: Production, shot: Shot, scene: Scene | undefined): Refs {
  const people = peopleOf(p, shot)
  const characters = people.map((x) => x.c).filter((c): c is Character => !!c)
  const angles = Object.fromEntries(people.filter((x) => x.c).map((x) => [x.c!.id, sheetAngleFor(x.person.facing, shot.camera.angle)]))
  const sheet = placeSheet(p, scene)
  const place = sheet ? refPicture(sheet, viewFor(shot, scene)) : undefined
  const things = (shot.props ?? [])
    .map((id) => refOf(p, id))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .map((r) => ({ name: r.name, ref: refPicture(r, shot.camera.size === 'insert' || shot.camera.size === 'ecu' ? 'detail' : undefined)! }))
    .filter((t) => !!t.ref)
  // The user's own pictures for this shot (an outfit, a pose, an object, a look).
  for (const id of shot.imageRefs ?? []) if (live(id)) things.push({ name: db.get('assets', id)?.name?.replace(/\.[a-z0-9]{2,5}$/i, '') || 'what this reference shows', ref: id })
  const style = refPicture(p.refs.find((r) => r.kind === 'style'))
  return { characters, angles, place, things, style }
}

/** The keyframe render for a shot (with the faces pass chained when a painting model paints it). */
export async function keyframeRequest(p: Production, shot: Shot, at: number, run?: FlowRun): Promise<GenRequest> {
  const scene = sceneOf(p, shot.sceneId)
  const refs = refsFor(p, shot, scene)
  const recipes = useGen.getState().recipes
  // The production's own image model, else Settings → Images → Director.
  const img = imageOf(p)
  const chosen = img?.recipeId ? recipes.find((r) => r.id === img.recipeId && r.available) : undefined
  const painter = chosen && !takesImages(chosen) ? chosen : undefined
  const editor = chosen && takesImages(chosen) ? chosen : pickEditRecipe(recipes)
  const withRefs = refs.characters.some((c) => characterRefs(c, 1).length) || !!refs.place || refs.things.length > 0 || !!refs.style
  const origin = { type: 'production' as const, id: p.id, sub: `key:${shot.id}` }
  const label = `${p.title} · #${shotNo(p, shot.id)} keyframe`
  const meta = { productionRun: at }
  if (withRefs && editor && !painter) {
    const req = sceneImageRequest({
      prompt: stillPrompt(p, shot, scene),
      characters: refs.characters,
      angles: refs.angles,
      placeRef: refs.place,
      things: refs.things,
      styleRef: refs.style,
      aspect: p.aspect,
      style: p.look || undefined,
      origin,
      recipeId: chosen?.id,
      extraParams: chosen ? img?.params : undefined,
      meta
    })
    return { ...req, label }
  }
  // Painted from words in the production's look (its painting model, the plan's pick, or the best installed).
  const planned = run?.image ? recipes.find((r) => r.id === run.image!.recipeId && r.available && !takesImages(r)) : undefined
  const recipe: RecipeInfo | undefined = painter ?? planned ?? pickTextImageRecipe(recipes)
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  const model = painter && typeof img?.params?.model === 'string' ? img.params.model : planned ? run?.image?.model : undefined
  const fmt = promptFormat(recipe.id, model)
  const people = peopleOf(p, shot)
  const { place, light } = settingWords(p, scene)
  const prompt = buildPrompt(fmt, {
    camera: cameraWords(shot.camera),
    cameraTags: cameraTags(`${shot.camera.size} ${shot.camera.angle}`),
    action: shot.action,
    subjects: people.map(({ person, c }) => ({ name: person.name, look: c?.appearance || undefined, tags: c?.appearanceTags, pose: person.pose, action: person.action, expression: person.expression, view: refs.angles[c?.id ?? ''] })),
    setting: place || undefined,
    lighting: light || undefined,
    mood: scene?.mood,
    style: p.look || undefined
  })
  let req = sceneImageRequest({ prompt, characters: [], aspect: p.aspect, origin, recipeId: recipe.id, formatted: true, negative: negativeFor(fmt), meta, extraParams: model ? { model } : undefined })
  req = { ...req, label, characterIds: refs.characters.map((c) => c.id) }
  // The production's own painting model: every setting chosen for it (sampling, hires fix, LoRAs…).
  if (painter && img) req = await withChoice(req, img)
  // Then the image editor makes it on-model, keeping the painting's composition and look: everyone from their sheets,
  // the place from its location sheet, the props from theirs. The painter leaves the GPU before the editor loads.
  const pass = editor ? facesPassRequest({ characters: refs.characters, edit: editor, aspect: p.aspect, angles: refs.angles, place: refs.place, things: refs.things, origin, meta, label }) : undefined
  if (pass) req = { ...req, then: { request: pass, into: 'images', fallback: true, free: true } }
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

async function clipRequest(p: Production, shot: Shot, recipe: RecipeInfo, at: number, opts: { firstFrame?: string; guide?: ID }): Promise<GenRequest> {
  const scene = sceneOf(p, shot.sceneId)
  const path = shot.model?.path ?? 'keyframe'
  const params: Record<string, unknown> = { duration: renderSeconds(shot, recipe), aspect: p.aspect, productionRun: at }
  if (opts.firstFrame && recipe.params.some((x) => x.key === 'firstFrame')) params.firstFrame = opts.firstFrame
  if (recipe.params.some((x) => x.key === 'sizeFrom')) params.sizeFrom = opts.firstFrame || path === 'keyframe' ? 'image' : 'aspect'
  if (opts.guide && recipe.params.some((x) => x.key === 'voiceGuide')) params.voiceGuide = opts.guide
  const refs = refsFor(p, shot, scene)
  let tags = ''
  if (path === 'reference' && recipe.params.some((x) => x.key === 'images')) {
    const cap = recipe.params.find((x) => x.key === 'images')?.maxItems ?? 9
    const images: ID[] = []
    const lines: string[] = []
    const add = (id: ID | undefined, what: string): void => {
      if (!id || images.includes(id) || images.length >= cap) return
      images.push(id)
      lines.push(`<Picture ${images.length}> ${what}`)
    }
    const each = Math.max(1, Math.min(2, Math.floor((cap - (refs.place ? 1 : 0)) / Math.max(1, refs.characters.length))))
    for (const c of refs.characters) {
      const ids = characterRefsFor(c, refs.angles[c.id], each).filter((id) => !images.includes(id))
      const first = images.length + 1
      for (const id of ids) if (images.length < cap) images.push(id)
      if (images.length >= first) lines.push(`${ids.slice(0, images.length - first + 1).map((_, i) => `<Picture ${first + i}>`).join(' and ')} ${ids.length > 1 ? 'show' : 'is'} ${c.name}`)
    }
    add(refs.place, 'is the place')
    for (const t of refs.things) add(t.ref, shot.imageRefs?.includes(t.ref) ? `is a reference for ${t.name}` : `is the ${t.name}`)
    if (!images.length && opts.firstFrame && live(opts.firstFrame)) add(opts.firstFrame, 'is the first frame')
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
  params.prompt = clipPrompt(p, shot, scene, recipe.id, { looks: path === 'text', tags })
  return {
    recipeId: recipe.id,
    params,
    label: `${p.title} · #${shotNo(p, shot.id)}`,
    origin: { type: 'production', id: p.id, sub: `clip:${shot.id}` },
    characterIds: refs.characters.length ? refs.characters.map((c) => c.id) : undefined
  }
}

// ─── Running ─────────────────────────────────────────────────────────────────

export type ShootWhat = 'keyframes' | 'clips' | 'both'

export interface ShootReport {
  queued: { shot: string; what: string; jobs: ID[] }[]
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
export async function shootShots(prodId: ID, which: ID[] | 'all' | 'missing', what: ShootWhat, onQueued?: (r: ShootReport) => void): Promise<ShootReport> {
  let p = getProduction(prodId)
  if (!p) throw new Error('That production was deleted')
  p = await updateProduction(prodId, (cur) => replan(cur))
  const report: ShootReport = { queued: [], skipped: [], notes: [] }
  // The user's own footage is never rendered.
  const chosen = p.shots.filter((s) => !s.footage && (which === 'all' ? true : which === 'missing' ? (what === 'keyframes' ? !live(s.keyframeAssetId) : !live(s.clipAssetId)) : which.includes(s.id)))
  if (!chosen.length) return report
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
    // Keyframes paint from the sheets: sheets still painting (asked for a moment ago) are waited for, so no shot is
    // made from half a character.
    if (what !== 'clips' && refsBusy(getProduction(prodId)!)) {
      if (!(await refsSettled(prodId))) report.notes.push('Some reference sheets were still painting after an hour; the shots used what was ready.')
    }
    for (const target of chosen) {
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
        let guide: ID | undefined
        if (what !== 'keyframes' && recipe) {
          if (shot.lipSync) {
            const g = await run.step('voice', () => shotGuide(p!, shot!, renderSeconds(shot!, recipe)))
            guide = g.id
            report.notes.push(...g.notes.map((n) => `${no}: ${n}`))
          }
          const clip = await clipRequest(p, shot, recipe, at, { firstFrame, guide })
          req = key ? chainTo(key, clip, 'firstFrame') : clip
        }
        if (!req) {
          report.skipped.push({ shot: no, why: path === 'continue' ? 'it carries on from the shot before — it has no keyframe of its own' : 'nothing to render' })
          continue
        }
        await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === shot!.id ? { ...s, status: 'rendering', error: undefined, jobs: { at }, ...(guide ? { guideAssetId: guide } : {}) } : s)) }))
        const final: GenRequest = req
        const [job] = await run.step(what === 'keyframes' ? 'images' : 'video', () => useGen.getState().submit(run.pin(final)))
        await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === shot!.id && s.jobs?.at === at ? { ...s, jobs: { at, ...(key ? { keyframe: job.id } : { clip: job.id }) } } : s)) }))
        report.queued.push({ shot: no, what: what === 'keyframes' ? 'keyframe' : key ? `keyframe → ${recipe!.name} clip` : `${recipe!.name} clip${firstFrame ? ' on its keyframe' : ''}`, jobs: [job.id] })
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
