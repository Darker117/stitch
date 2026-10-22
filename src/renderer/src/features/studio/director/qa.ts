// Picture checks for a production (`@shared/inspect` = what is checked and how it's worded, `lib/inspect.ts` = the model
// that looks). Nothing is built on a picture until a model that can see has passed it:
//   keyframes  — each shot's first frame is painted, checked (fingers, faces, who is in it, outfits against the sheets,
//                the place, text, style, framing, artifacts) and, when it fails, repaired by a targeted edit (only the
//                defects change) or painted again with what went wrong spelled out — until it passes, else the best take
//                stands and the shot says what's still wrong;
//   last frames — first frame → last frame takes: the take is planned by looking at the approved first frame (where the
//                camera ends, everyone's end pose, three beats that start on what the frame really shows), the image
//                editor makes the last frame from the first, and it's checked against it (same people, outfits, place,
//                style — only the planned change);
//   clips      — rendered from the approved first frame to the approved last frame and checked frame by frame (cuts,
//                morphing, faces drifting, extra people, mouths moving in a silent shot, motion that never happens);
//                a failed clip is rendered again with what went wrong spelled out.
// Rendering goes round by round (every shot's renders, then every check) so the image models and the checking model
// take turns on a GPU they share at most once a round. Takes are `take:<shotId>:<part>` jobs: they land nowhere by
// themselves (main's production hook ignores them) — this file approves them onto the shot. Turned-down takes go to the
// Recycle Bin. Sheets get the same checks before any shot (`checkSheets`), and their approved pictures are written up
// word for word (`writeBibles`, quoted in every prompt after).
import type { InspectPerson, InspectSpec, InspectVerdict, TakePlan } from '@shared/inspect'
import { bestTake, endFrameInstruction, faceHidden, judge, NO_END_FRAME, redoNotes, repairInstruction, verdictLine } from '@shared/inspect'
import type { PropView, Production, RefSheet, Shot, ShotQa } from '@shared/production'
import type { Character, GenRequest, ID, LocationView, SheetSlot } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { pickEditRecipe, refBudget, sheetSlotRequest, SHEET_SLOTS, withEditSettings } from '@/lib/characters'
import { isFlowCanceled, startFlow, type FlowRun } from '@/lib/flows'
import { inspectClip, inspectLlm, inspectModelName, inspectPicture, noteVerdict, planTake, trashTakes, writeBible, type InspectRef } from '@/lib/inspect'
import { lipSyncPass, needsLipSyncPass, withLipSync } from '@/lib/lip-sync'
import type { LlmChoice } from '@/lib/llm'
import { nanoid } from 'nanoid'
import { db, loadCollection } from '@/stores/db'
import { chainResult, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { cameraWords } from './cinema'
import { productionLlm } from './llm'
import { firstLastOn, getProduction, refOf, sceneOf, shotNo, updateProduction } from './production'
import { firstRequest, refsBusy, refsSettled, viewRequest, viewsOf } from './refs'
import { clipRequest, FACING, keyframeRequest, lookOf, picturesFor, refsFor, renderSeconds, SIDE, sceneWithPlace, shotGuide, stillPrompt, UNNAMED_PEOPLE, type Picture, type Refs, type ShootReport, type ShootWhat } from './shoot'

const live = (id: ID | undefined): ID | undefined => (id && db.get('assets', id) ? id : undefined)
const pathOf = (id: ID | undefined): string | undefined => (id ? db.get('assets', id)?.path : undefined)
const clamp = (v: number | undefined, lo: number, hi: number, d: number): number => Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? (v as number) : d)))

// ─── Settings ────────────────────────────────────────────────────────────────

export interface QaSettings {
  /** The checks run: on (the default) and a model that can see is set up. */
  on: boolean
  llm?: LlmChoice
  /** Why they don't, when they don't. */
  why?: string
  firstLast: boolean
  attempts: number
  clipAttempts: number
  endTakes: number
  keepRejects: boolean
}

export function qaSettings(p: Production): QaSettings {
  const llm = inspectLlm(productionLlm(p))
  const off = p.qa?.enabled === false
  return {
    on: !off && !!llm,
    llm,
    why: off ? 'picture checks are off for this production' : !llm ? 'no model that can see pictures is set up (Settings → Images → Picture checks)' : undefined,
    firstLast: firstLastOn(p),
    attempts: clamp(p.qa?.attempts, 1, 8, 4),
    clipAttempts: clamp(p.qa?.clipAttempts, 1, 6, 3),
    endTakes: clamp(p.qa?.endTakes, 1, 4, 2),
    keepRejects: !!p.qa?.keepRejects
  }
}

/** Do this production's renders go through the picture checks? */
export const checksOn = (p: Production): boolean => qaSettings(p).on

// ─── What a picture must show ────────────────────────────────────────────────

/** Quoted words a shot wants written in the picture ("a sign reading “OPEN”"). */
export function wantedText(action: string | undefined): string[] {
  const out: string[] = []
  const re = /\b(?:reads?|reading|says|saying|titled|title|caption(?:ed)?|logo|sign|banner|text|letters?|words?|spells?)\b[^"“]{0,24}["“]([^"”]{1,48})["”]/gi
  for (let m = re.exec(action ?? ''); m; m = re.exec(action ?? '')) out.push(m[1].trim())
  return out
}

/** Everyone in a shot as the checker is told about them. */
function peopleSpec(p: Production, refs: Refs): InspectPerson[] {
  return refs.people.map(({ person, c }) => {
    const look = lookOf(p, c, person.name)
    return {
      name: person.name,
      look,
      where: [SIDE[person.side], person.depth ? `in the ${person.depth}` : '', FACING[person.facing], person.pose, person.action, person.expression ? `${person.expression} expression` : ''].filter(Boolean).join(', '),
      faceHidden: faceHidden(look)
    }
  })
}

/** The reference pictures a check of this shot gets (the same ones its renders got), tied to who / what they are. */
function refsOf(refs: Refs, pics: Picture[]): InspectRef[] {
  const out: InspectRef[] = []
  for (const pic of pics) {
    const path = pathOf(pic.id)
    if (!path) continue
    if (pic.who) {
      const name = refs.people.find((x) => x.c?.id === pic.who!.id)?.person.name ?? pic.who.name
      out.push({ path, what: `${name}’s reference — ${pic.what}`, of: { person: name } })
    } else if (pic.place) out.push({ path, what: `the place’s reference — ${pic.what}`, of: { place: true } })
    else if (pic.thing) out.push({ path, what: pic.thing.user ? `a reference for ${pic.thing.name}` : `the ${pic.thing.name}’s reference`, of: pic.thing.user ? undefined : { prop: pic.thing.name } })
  }
  return out
}

interface ShotSpec {
  spec: InspectSpec
  refs: InspectRef[]
  /** Pictures for an edit of this shot (identity references after the picture itself). */
  pics: Picture[]
  people: InspectPerson[]
  inFront: number
  /** The shot's name for each character in it. */
  names: Map<ID, string>
}

/** What a shot's first frame must show, and the references to compare it with. */
export function shotSpec(p: Production, shot: Shot, kind: InspectSpec['kind'] = 'keyframe'): ShotSpec {
  const scene = sceneOf(p, shot.sceneId)
  const refs = refsFor(p, shot, scene)
  const pics = picturesFor(refs, shot, 4)
  const all = shot.camera.size === 'ews'
  const inFront = refs.people.filter((x) => all || x.person.depth !== 'background').length
  const people = peopleSpec(p, refs)
  const placeRef = refOf(p, refs.placeId)
  const text = wantedText(shot.action)
  const propOf = (name: string): RefSheet | undefined => p.refs.find((r) => r.kind === 'prop' && r.name === name)
  const spec: InspectSpec = {
    kind,
    brief: stillPrompt(p, shot, sceneWithPlace(scene, refs), refs.people.map((x) => x.person)),
    camera: cameraWords(shot.camera),
    people,
    count: refs.people.length ? { n: inFront, scope: all ? 'frame' : 'foreground' } : UNNAMED_PEOPLE.test(shot.action ?? '') ? undefined : { n: 0, scope: 'frame' },
    props: refs.things.filter((t) => !t.user).map((t) => ({ name: t.name, look: propOf(t.name)?.bible || propOf(t.name)?.description || undefined })),
    place: refs.placeName ? { name: refs.placeName, look: placeRef?.bible || placeRef?.description || undefined, empty: !refs.people.length && !UNNAMED_PEOPLE.test(shot.action ?? '') } : undefined,
    text: text.length ? { exact: text } : { none: true },
    style: p.look || undefined
  }
  const names = new Map(refs.people.filter((x) => x.c).map((x) => [x.c!.id, x.person.name]))
  return { spec, refs: refsOf(refs, pics), pics, people, inFront, names }
}

// ─── Running ─────────────────────────────────────────────────────────────────

type Part = 'keyframe' | 'end' | 'clip'

interface Take {
  asset: ID
  verdict?: InspectVerdict
}

interface PartRun {
  tries: number
  repairs: number
  takes: Take[]
  next: { mode: 'new' | 'redo' | 'repair'; base?: ID; verdict?: InspectVerdict }
  done?: boolean
  error?: string
}

interface ShotRun {
  id: ID
  no: string
  key?: PartRun
  end?: PartRun
  clip?: PartRun
  plan?: TakePlan
  guide?: ID
  /** Job ids still out for it (canceled when the shot is called off). */
  out: Set<ID>
}

interface Ctx {
  prodId: ID
  at: number
  run: FlowRun
  cfg: QaSettings
  what: ShootWhat
  report: ShootReport
  stop?: () => boolean
  onQueued?: (r: ShootReport) => void
  queued: () => void
  /** Takes made in this run, to tidy at the end (those that weren't approved go to the Recycle Bin). */
  made: Set<ID>
  approved: Set<ID>
  counts: { passed: number; repaired: number; redone: number; review: string[] }
}

/** Shots a run is working on right now, per production (two runs never take the same shot). */
const working = new Map<ID, Set<ID>>()

const shotOf = (ctx: Ctx, id: ID): Shot | undefined => getProduction(ctx.prodId)?.shots.find((s) => s.id === id)

/** Still this run's: not stopped, the shot still there, still rendering for this run (not canceled from the Board). */
function alive(ctx: Ctx, id: ID): boolean {
  if (ctx.stop?.()) return false
  const s = shotOf(ctx, id)
  return !!s && s.status === 'rendering' && s.jobs?.at === ctx.at
}

async function patchShot(ctx: Ctx, id: ID, fn: (s: Shot) => Shot): Promise<void> {
  await updateProduction(ctx.prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (s.id === id && s.jobs?.at === ctx.at ? fn(s) : s)) })).catch(() => {})
}

const stageOf = (ctx: Ctx, id: ID, stage: string, job?: { part: Part; id: ID }): Promise<void> =>
  patchShot(ctx, id, (s) => ({ ...s, qa: { ...s.qa, stage }, ...(job ? { jobs: { at: ctx.at, ...(job.part === 'clip' ? { clip: job.id } : { keyframe: job.id }) } } : {}) }))

const newPart = (): PartRun => ({ tries: 0, repairs: 0, takes: [], next: { mode: 'new' } })

/** A progress line for the user: a toast, and a note in the production's chat when it has one. */
async function say(p: Production, text: string, kind: 'info' | 'success' | 'error' = 'info'): Promise<void> {
  const line = `${p.title}: ${text}`
  if (kind === 'error') toast.error('Picture checks', line)
  else if (kind === 'success') toast.success('Picture checks', line)
  else toast.info('Picture checks', line)
  const chatId = p.autopilot?.chatId ?? p.chatId
  if (!chatId || !db.get('chats', chatId)) return
  const { appendToChat } = await import('@/lib/agent/subagents')
  await appendToChat(chatId, { id: nanoid(10), role: 'user', content: `Director progress — ${line}`, createdAt: Date.now(), note: true }).catch(() => {})
}

/** Render a round: every request queued (pinned to the plan's ComfyUI), then their results — the phase held till they're in. */
async function renderRound(ctx: Ctx, phase: 'images' | 'video', items: { sr: ShotRun; part: Part; req: GenRequest; what: string }[]): Promise<{ sr: ShotRun; part: Part; asset?: ID; error?: string }[]> {
  if (!items.length) return []
  const sent = await ctx.run.hold(
    phase,
    async () => {
      const out: { item: (typeof items)[number]; job: ID }[] = []
      for (const item of items) {
        if (!alive(ctx, item.sr.id)) continue
        try {
          const [job] = await useGen.getState().submit(ctx.run.pin(item.req))
          item.sr.out.add(job.id)
          out.push({ item, job: job.id })
          await stageOf(ctx, item.sr.id, item.what, { part: item.part, id: job.id })
          ctx.report.queued.push({ shot: item.sr.no, what: item.what, jobs: [job.id] })
          ctx.onQueued?.(ctx.report)
          ctx.queued()
        } catch (err) {
          if (isFlowCanceled(err)) throw err
          out.push({ item, job: '' })
          item.sr[partKey(item.part)]!.error = errorText(err)
        }
      }
      return out
    },
    (out) => Promise.all(out.map((o) => (o.job ? chainResult(o.job).catch(() => undefined) : undefined)))
  )
  const results: { sr: ShotRun; part: Part; asset?: ID; error?: string }[] = []
  for (const o of sent) {
    if (!o.job) {
      results.push({ sr: o.item.sr, part: o.item.part, error: o.item.sr[partKey(o.item.part)]?.error })
      continue
    }
    const r = await chainResult(o.job).catch(() => undefined)
    o.item.sr.out.delete(o.job)
    const want = o.item.part === 'clip' ? 'video' : 'image'
    const asset = r?.outputs.find((id) => db.get('assets', id)?.kind === want)
    if (asset) ctx.made.add(asset)
    results.push({ sr: o.item.sr, part: o.item.part, asset, error: asset ? undefined : (r?.job.error ?? (r?.job.status === 'canceled' ? 'Canceled' : 'The render didn’t come back')) })
  }
  return results
}

const partKey = (part: Part): 'key' | 'end' | 'clip' => (part === 'keyframe' ? 'key' : part)

/** One check, in the text phase (the checking model takes its turn on a GPU it shares with the renders). Undefined = it couldn't check. */
async function checked(ctx: Ctx, fn: () => Promise<InspectVerdict>, sr: ShotRun, what: string): Promise<InspectVerdict | undefined> {
  if (!alive(ctx, sr.id)) return undefined
  await stageOf(ctx, sr.id, what)
  try {
    return await ctx.run.step('text', fn)
  } catch (err) {
    if (isFlowCanceled(err)) throw err
    ctx.report.notes.push(`${sr.no}: couldn’t check it (${errorText(err)}) — it was used unchecked.`)
    return undefined
  }
}

/** After a check: what this part does next (accept / repair / redo / give up with the best take). */
function decide(ctx: Ctx, pr: PartRun, asset: ID, v: InspectVerdict | undefined, kind: InspectSpec['kind'], limit: number): 'accept' | 'again' | 'best' {
  pr.takes.push({ asset, verdict: v })
  if (!v || v.pass) return 'accept'
  if (pr.tries >= limit) return 'best'
  const action = judge(v, { kind, repairs: pr.repairs })
  pr.next = action === 'repair' ? { mode: 'repair', base: asset, verdict: v } : { mode: 'redo', verdict: v }
  return 'again'
}

/** The take that stands for a part whose checks never passed (the best one), and what's still wrong with it. */
function bestOf(pr: PartRun): Take | undefined {
  return bestTake(pr.takes)
}

/** Tally an approved take: passed first time, repaired, or made again. */
function count(ctx: Ctx, pr: PartRun, take: Take): void {
  if (!take.verdict?.pass) return
  if (pr.takes.length <= 1) ctx.counts.passed++
  else if (pr.repairs) ctx.counts.repaired++
  else ctx.counts.redone++
}

export function reviewLine(no: string, part: string, v: InspectVerdict | undefined): string {
  return `${no} ${part}: ${verdictLine(v)}`
}

// ─── Keyframes ───────────────────────────────────────────────────────────────

/** A targeted edit of a picture: keep it all, fix only what the check found (the people's sheets after it). */
function repairRequest(p: Production, shot: Shot, ctx: Ctx, base: ID, v: InspectVerdict, info: ShotSpec, part: Part): GenRequest | undefined {
  const edit = pickEditRecipe(undefined, { multiRef: true })
  if (!edit) return undefined
  const klein = edit.id === 'flux2-klein'
  const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
  const extra = info.pics.filter((x) => x.who).slice(0, Math.min(3, refBudget(edit) - 1))
  const images = [base, ...extra.map((x) => x.id)]
  const lines = extra.map((x, i) => `${label(i + 2)} is ${info.names.get(x.who!.id) ?? x.who!.name}’s reference (${x.what}) — copy their look from it, never their pose or background.`)
  const prompt = `${repairInstruction(v, info.spec, label(1))}${lines.length ? ` ${lines.join(' ')}` : ''}`
  const params: Record<string, unknown> = { prompt, images, aspect: p.aspect, productionRun: ctx.at }
  if (edit.params.some((x) => x.key === 'sizeFrom')) params.sizeFrom = 'reference'
  return withEditSettings({
    recipeId: edit.id,
    params,
    label: `${p.title} · #${shotNo(p, shot.id)} ${part === 'end' ? 'last frame' : 'keyframe'} · repair`,
    origin: { type: 'production', id: p.id, sub: `take:${shot.id}:${part === 'end' ? 'end' : 'key'}` },
    characterIds: info.pics.filter((x) => x.who).map((x) => x.who!.id)
  })
}

async function keyframes(ctx: Ctx, shots: ShotRun[]): Promise<void> {
  for (const sr of shots) sr.key = newPart()
  for (let round = 0; round < ctx.cfg.attempts + 1; round++) {
    const todo = shots.filter((sr) => sr.key && !sr.key.done && alive(ctx, sr.id))
    if (!todo.length) return
    const p = getProduction(ctx.prodId)!
    const items: { sr: ShotRun; part: Part; req: GenRequest; what: string }[] = []
    for (const sr of todo) {
      const shot = shotOf(ctx, sr.id)!
      const pr = sr.key!
      pr.tries++
      try {
        const n = pr.next
        const req =
          n.mode === 'repair' && n.base && n.verdict
            ? repairRequest(p, shot, ctx, n.base, n.verdict, shotSpec(p, shot), 'keyframe')
            : await keyframeRequest(p, shot, ctx.at, ctx.run, { notes: n.mode === 'redo' ? redoNotes(n.verdict) : undefined })
        if (!req) throw new Error('No image editor is installed to repair it (Qwen Image Edit)')
        if (n.mode === 'repair') pr.repairs++
        items.push({ sr, part: 'keyframe', req, what: `${n.mode === 'repair' ? 'repairing' : 'painting'} the keyframe · take ${pr.tries}` })
      } catch (err) {
        if (isFlowCanceled(err)) throw err
        pr.done = true
        pr.error = errorText(err)
      }
    }
    const results = await renderRound(ctx, 'images', items)
    for (const r of results) {
      const pr = r.sr.key!
      if (!r.asset) {
        pr.error = r.error
        if (pr.tries >= ctx.cfg.attempts) pr.done = true
        continue
      }
      const shot = shotOf(ctx, r.sr.id)
      if (!shot || !alive(ctx, r.sr.id)) continue
      const p2 = getProduction(ctx.prodId)!
      const info = shotSpec(p2, shot)
      const path = pathOf(r.asset)!
      const v = await checked(ctx, () => inspectPicture({ path, spec: info.spec, refs: info.refs, llm: ctx.cfg.llm }), r.sr, `checking the keyframe · take ${pr.tries}`)
      if (v) await noteVerdict(r.asset, v, 'keyframe')
      const next = decide(ctx, pr, r.asset, v, 'keyframe', ctx.cfg.attempts)
      if (next === 'again') continue
      const take = next === 'accept' ? { asset: r.asset, verdict: v } : bestOf(pr)!
      await approveKeyframe(ctx, r.sr, take, next === 'best')
    }
  }
  // Out of rounds: whatever is left takes its best.
  for (const sr of shots) if (sr.key && !sr.key.done && sr.key.takes.length && alive(ctx, sr.id)) await approveKeyframe(ctx, sr, bestOf(sr.key)!, true)
}

async function approveKeyframe(ctx: Ctx, sr: ShotRun, take: Take, best: boolean): Promise<void> {
  const pr = sr.key!
  pr.done = true
  ctx.approved.add(take.asset)
  count(ctx, pr, take)
  const review = best ? [reviewLine(sr.no, 'keyframe', take.verdict)] : []
  if (best) ctx.counts.review.push(review[0])
  const going = ctx.what !== 'keyframes'
  await patchShot(ctx, sr.id, (s) => ({
    ...s,
    keyframeAssetId: take.asset,
    // A new first frame has no last frame or take plan yet.
    endFrameAssetId: undefined,
    take: undefined,
    ...(going ? {} : { status: s.clipAssetId ? 'done' : 'planned', jobs: undefined }),
    qa: { ...s.qa, keyframe: take.verdict, end: undefined, stage: going ? 'keyframe approved' : undefined, tries: { ...s.qa?.tries, keyframe: pr.tries }, review: [...(s.qa?.review ?? []).filter((x) => !x.includes(' keyframe:')), ...review] }
  }))
}

// ─── Last frames ─────────────────────────────────────────────────────────────

/** Does a shot get a last frame: its video model takes one, the take moves, and it starts on a keyframe of its own. */
function wantsEnd(p: Production, shot: Shot): boolean {
  const recipe = useGen.getState().recipes.find((r) => r.id === shot.model?.recipeId)
  if (!recipe?.params.some((x) => x.key === 'lastFrame') || !recipe.params.some((x) => x.key === 'firstFrame')) return false
  if (shot.model?.path !== 'keyframe' || NO_END_FRAME.has(shot.camera.move)) return false
  // A locked-off camera on an empty place: nothing for a last frame to say.
  const moving = shot.camera.move !== 'static' || shot.people.some((x) => x.motion || x.action)
  return moving && !!live(shot.keyframeAssetId) && firstLastOn(p)
}

function endRequest(p: Production, shot: Shot, ctx: Ctx, plan: TakePlan, info: ShotSpec, notes?: string): GenRequest | undefined {
  const edit = pickEditRecipe(undefined, { multiRef: true })
  const key = live(shot.keyframeAssetId)
  if (!edit || !key) return undefined
  const klein = edit.id === 'flux2-klein'
  const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
  const extra = info.pics.filter((x) => x.who || x.thing).slice(0, Math.min(3, refBudget(edit) - 1))
  const images = [key, ...extra.map((x) => x.id)]
  const lines = extra.map((x, i) => (x.who ? `${label(i + 2)} is ${info.names.get(x.who.id) ?? x.who.name}’s reference (${x.what}) — keep their look from it.` : `${label(i + 2)} is the ${x.thing!.name} — keep it exactly.`))
  const prompt = [endFrameInstruction(plan, { people: info.people, style: p.look || undefined, label: label(1), count: info.inFront }), ...lines, notes ?? ''].filter(Boolean).join('\n')
  const params: Record<string, unknown> = { prompt, images, aspect: p.aspect, productionRun: ctx.at }
  if (edit.params.some((x) => x.key === 'sizeFrom')) params.sizeFrom = 'reference'
  return withEditSettings({
    recipeId: edit.id,
    params,
    label: `${p.title} · #${shotNo(p, shot.id)} last frame`,
    origin: { type: 'production', id: p.id, sub: `take:${shot.id}:end` },
    characterIds: extra.filter((x) => x.who).map((x) => x.who!.id)
  })
}

async function endFrames(ctx: Ctx, shots: ShotRun[]): Promise<void> {
  const p0 = getProduction(ctx.prodId)!
  const todo0 = shots.filter((sr) => {
    const s = shotOf(ctx, sr.id)
    return !!s && wantsEnd(p0, s) && alive(ctx, sr.id)
  })
  if (!todo0.length) return
  // Plan every take by looking at its approved first frame.
  for (const sr of todo0) {
    const shot = shotOf(ctx, sr.id)
    if (!shot || !alive(ctx, sr.id)) continue
    const recipe = useGen.getState().recipes.find((r) => r.id === shot.model?.recipeId)
    const seconds = renderSeconds(shot, recipe)
    await stageOf(ctx, sr.id, 'planning the take from its first frame')
    const scene = sceneOf(p0, shot.sceneId)
    const input = {
      move: shot.camera.move,
      speed: shot.camera.speed,
      seconds,
      action: shot.action,
      people: shot.people.map((x) => ({ name: x.name, motion: x.motion, action: x.action })),
      camera: cameraWords(shot.camera),
      brief: stillPrompt(p0, shot, scene)
    }
    const first = pathOf(shot.keyframeAssetId)!
    sr.plan = await ctx.run.step('text', () => planTake({ first, input, llm: ctx.cfg.llm }))
    await patchShot(ctx, sr.id, (s) => ({ ...s, take: sr.plan }))
    sr.end = newPart()
  }
  for (let round = 0; round < ctx.cfg.attempts + 1; round++) {
    const todo = todo0.filter((sr) => sr.end && !sr.end.done && sr.plan && alive(ctx, sr.id))
    if (!todo.length) return
    const p = getProduction(ctx.prodId)!
    const items: { sr: ShotRun; part: Part; req: GenRequest; what: string }[] = []
    for (const sr of todo) {
      const shot = shotOf(ctx, sr.id)!
      const pr = sr.end!
      const info = shotSpec(p, shot, 'endframe')
      const n = pr.next
      // The first round renders a few candidates; later rounds one repair or redo each.
      const count = round === 0 ? ctx.cfg.endTakes : 1
      for (let k = 0; k < count; k++) {
        pr.tries++
        const req = n.mode === 'repair' && n.base && n.verdict ? repairRequest(p, shot, ctx, n.base, n.verdict, { ...info, spec: { ...info.spec, change: sr.plan!.change } }, 'end') : endRequest(p, shot, ctx, sr.plan!, info, n.mode === 'redo' ? redoNotes(n.verdict) : undefined)
        if (!req) {
          pr.done = true
          ctx.report.notes.push(`${sr.no}: no image editor to make its last frame — the clip runs from its first frame alone.`)
          break
        }
        if (n.mode === 'repair') pr.repairs++
        items.push({ sr, part: 'end', req, what: `${n.mode === 'repair' ? 'repairing' : 'making'} the last frame · take ${pr.tries}` })
      }
    }
    const results = await renderRound(ctx, 'images', items)
    // Each shot's candidates are checked; the best passing one is approved.
    const byShot = new Map<ShotRun, { asset?: ID; error?: string }[]>()
    for (const r of results) byShot.set(r.sr, [...(byShot.get(r.sr) ?? []), r])
    for (const [sr, rs] of byShot) {
      const pr = sr.end!
      const shot = shotOf(ctx, sr.id)
      if (!shot || !alive(ctx, sr.id)) continue
      const p2 = getProduction(ctx.prodId)!
      const info = shotSpec(p2, shot, 'endframe')
      const first = pathOf(shot.keyframeAssetId)
      const fresh: Take[] = []
      for (const r of rs) {
        if (!r.asset) continue
        const v = await checked(
          ctx,
          () => inspectPicture({ path: pathOf(r.asset)!, spec: { ...info.spec, kind: 'endframe', change: sr.plan!.change }, refs: [...(first ? [{ path: first, what: 'the take’s approved FIRST frame — the last frame must be this same take a moment later', of: { first: true } }] : []), ...info.refs].slice(0, 4), llm: ctx.cfg.llm }),
          sr,
          `checking the last frame · take ${pr.takes.length + fresh.length + 1}`
        )
        if (v) await noteVerdict(r.asset, v, 'endframe')
        fresh.push({ asset: r.asset, verdict: v })
      }
      if (!fresh.length) {
        if (pr.tries >= ctx.cfg.attempts) pr.done = true
        continue
      }
      const top = bestTake(fresh)!
      for (const t of fresh) if (t !== top) pr.takes.push(t)
      const next = decide(ctx, pr, top.asset, top.verdict, 'endframe', ctx.cfg.attempts)
      if (next === 'again') continue
      const take = next === 'accept' ? top : bestOf(pr)!
      await approveEnd(ctx, sr, take, next === 'best')
    }
  }
  for (const sr of todo0) if (sr.end && !sr.end.done && sr.end.takes.length && alive(ctx, sr.id)) await approveEnd(ctx, sr, bestOf(sr.end)!, true)
}

async function approveEnd(ctx: Ctx, sr: ShotRun, take: Take, best: boolean): Promise<void> {
  const pr = sr.end!
  pr.done = true
  // A last frame that never got past a blocker would drag the clip into the defect: the clip runs from its first frame alone.
  const blocked = best && !!take.verdict?.problems.some((x) => x.severity === 'blocker')
  if (blocked) {
    ctx.report.notes.push(`${sr.no}: no last frame passed its check (${verdictLine(take.verdict)}) — the clip runs from its first frame alone.`)
    await patchShot(ctx, sr.id, (s) => ({ ...s, endFrameAssetId: undefined, qa: { ...s.qa, end: take.verdict, tries: { ...s.qa?.tries, end: pr.tries } } }))
    return
  }
  ctx.approved.add(take.asset)
  const review = best ? [reviewLine(sr.no, 'last frame', take.verdict)] : []
  if (best) ctx.counts.review.push(review[0])
  await patchShot(ctx, sr.id, (s) => ({ ...s, endFrameAssetId: take.asset, qa: { ...s.qa, end: take.verdict, stage: 'last frame approved', tries: { ...s.qa?.tries, end: pr.tries }, review: [...(s.qa?.review ?? []).filter((x) => !x.includes(' last frame:')), ...review] } }))
}

// ─── Clips ───────────────────────────────────────────────────────────────────

/** What a clip must be, from its shot (the same people, place and style as its first frame) and its take. */
function clipSpecOf(p: Production, shot: Shot, seconds: number, last: boolean): ShotSpec {
  const info = shotSpec(p, shot, 'clip')
  const spoken = (shot.lines ?? []).filter((l) => !l.thought && l.text.trim())
  const motion = shot.take?.beats.join(' Then ') ?? [cameraWords(shot.camera), ...shot.people.map((x) => [x.name, x.action, x.motion].filter(Boolean).join(' '))].join(' ')
  return {
    ...info,
    spec: {
      ...info.spec,
      kind: 'clip',
      brief: [shot.action, shot.take?.sees ? `It starts on: ${shot.take.sees}` : ''].filter(Boolean).join(' '),
      clip: { seconds, silent: !spoken.length && !shot.lipSync, lipSync: !!shot.lipSync, motion, endsOnLast: last }
    }
  }
}

async function clips(ctx: Ctx, shots: ShotRun[]): Promise<void> {
  for (const sr of shots) sr.clip = newPart()
  const order = (id: ID): number => getProduction(ctx.prodId)?.shots.findIndex((s) => s.id === id) ?? 0
  shots.sort((a, b) => order(a.id) - order(b.id))
  const recipes = useGen.getState().recipes
  for (let round = 0; round < ctx.cfg.clipAttempts * 3 + 2; round++) {
    const p = getProduction(ctx.prodId)!
    const todo = shots.filter((sr) => sr.clip && !sr.clip.done && alive(ctx, sr.id))
    if (!todo.length) return
    const items: { sr: ShotRun; part: Part; req: GenRequest; what: string }[] = []
    const firsts = new Map<ShotRun, string | undefined>()
    for (const sr of todo) {
      const shot = shotOf(ctx, sr.id)!
      const pr = sr.clip!
      const recipe = recipes.find((r) => r.id === shot.model?.recipeId)
      if (!recipe) {
        pr.done = true
        pr.error = 'No video model can render it (start ComfyUI / install MiniMax H3)'
        continue
      }
      // A carried-on take waits for the shot before it (in this run or not) to have its clip.
      let firstFrame: string | undefined
      let path = shot.model?.path ?? 'keyframe'
      if (path === 'continue') {
        const i = p.shots.findIndex((s) => s.id === shot.id)
        const prev = p.shots[i - 1]
        const prevRun = shots.find((x) => x.id === prev?.id)
        if (prevRun && prevRun.clip && !prevRun.clip.done) continue
        const prevClip = live(prev?.clipAssetId)
        if (prevClip) firstFrame = await invoke('editor:lastFrame', prevClip).catch(() => undefined)
        else path = 'keyframe'
      }
      if (path !== 'continue' && path !== 'text') firstFrame = live(shot.keyframeAssetId)
      if (path === 'keyframe' && !firstFrame) {
        pr.done = true
        pr.error = 'It has no approved keyframe to start on'
        continue
      }
      firsts.set(sr, firstFrame)
      // The lip-sync guide once per run.
      if (shot.lipSync && !sr.guide) {
        const g = await ctx.run.step('voice', () => shotGuide(p, shot, renderSeconds(shot, recipe))).catch((err) => {
          ctx.report.notes.push(`${sr.no}: no lip-sync guide (${errorText(err)}).`)
          return { id: undefined, notes: [] as string[] }
        })
        sr.guide = g.id
        ctx.report.notes.push(...g.notes.map((n) => `${sr.no}: ${n}`))
      }
      pr.tries++
      const last = path === 'keyframe' ? live(shot.endFrameAssetId) : undefined
      let req = await clipRequest(p, shot, recipe, ctx.at, { firstFrame, guide: sr.guide, lastFrame: last, take: { notes: pr.next.mode === 'redo' ? redoNotes(pr.next.verdict) : undefined, plan: shot.take } })
      if (sr.guide && needsLipSyncPass(recipe)) {
        if (lipSyncPass()) req = withLipSync(req, sr.guide)
        else ctx.report.notes.push(`${sr.no}: ${recipe.name} can’t follow a voice by itself and the lip-sync pass (LatentSync) isn’t installed — the lips won’t match the line.`)
      }
      items.push({ sr, part: 'clip', req, what: `rendering the clip${last ? ' (first → last frame)' : ''} · take ${pr.tries}` })
    }
    if (!items.length) {
      // Only carried-on takes waiting on shots that can't finish: they start on their own keyframes next round.
      if (!todo.some((sr) => !sr.clip!.done)) return
      continue
    }
    const results = await renderRound(ctx, 'video', items)
    for (const r of results) {
      const pr = r.sr.clip!
      if (!r.asset) {
        pr.error = r.error
        if (pr.tries >= ctx.cfg.clipAttempts) pr.done = true
        continue
      }
      const shot = shotOf(ctx, r.sr.id)
      if (!shot || !alive(ctx, r.sr.id)) continue
      const p2 = getProduction(ctx.prodId)!
      const recipe = recipes.find((x) => x.id === shot.model?.recipeId)
      const last = shot.model?.path === 'keyframe' ? live(shot.endFrameAssetId) : undefined
      const info = clipSpecOf(p2, shot, renderSeconds(shot, recipe), !!last)
      const first = firsts.get(r.sr)
      const firstPath = first ? (db.get('assets', first)?.path ?? first) : undefined
      const v = await checked(ctx, () => inspectClip({ assetId: r.asset!, spec: info.spec, first: firstPath, last: pathOf(last), refs: info.refs.slice(0, 2), llm: ctx.cfg.llm }), r.sr, `checking the clip frame by frame · take ${pr.tries}`)
      if (v) await noteVerdict(r.asset, v, 'clip')
      const next = decide(ctx, pr, r.asset, v, 'clip', ctx.cfg.clipAttempts)
      if (next === 'again') continue
      const take = next === 'accept' ? { asset: r.asset, verdict: v } : bestOf(pr)!
      await approveClip(ctx, r.sr, take, next === 'best')
    }
  }
  for (const sr of shots) if (sr.clip && !sr.clip.done && sr.clip.takes.length && alive(ctx, sr.id)) await approveClip(ctx, sr, bestOf(sr.clip)!, true)
}

async function approveClip(ctx: Ctx, sr: ShotRun, take: Take, best: boolean): Promise<void> {
  const pr = sr.clip!
  pr.done = true
  ctx.approved.add(take.asset)
  count(ctx, pr, take)
  const review = best ? [reviewLine(sr.no, 'clip', take.verdict)] : []
  if (best) ctx.counts.review.push(review[0])
  await patchShot(ctx, sr.id, (s) => ({
    ...s,
    clipAssetId: take.asset,
    ...(sr.guide ? { guideAssetId: sr.guide } : {}),
    status: 'done',
    jobs: undefined,
    error: undefined,
    qa: { ...s.qa, clip: take.verdict, stage: undefined, tries: { ...s.qa?.tries, clip: pr.tries }, review: [...(s.qa?.review ?? []).filter((x) => !x.includes(' clip:')), ...review] }
  }))
}

// ─── Shooting with checks ────────────────────────────────────────────────────

/**
 * Shoot shots with every picture checked (`shootShots` hands over when the production's checks are on). Resolves with
 * the report once the first renders are queued (or when it's done); the run goes on in the background, shot by shot
 * marked rendering until its last part is approved. Same arguments as `shootShots`.
 */
export async function shootChecked(prodId: ID, which: ID[] | 'all' | 'missing', what: ShootWhat, onQueued?: (r: ShootReport) => void, stop?: () => boolean): Promise<ShootReport> {
  await Promise.all((['assets', 'characters', 'connectors'] as const).map((n) => loadCollection(n).catch(() => {})))
  let p = getProduction(prodId)
  if (!p) throw new Error('That production was deleted')
  p = await updateProduction(prodId, (cur) => cur)
  const report: ShootReport = { queued: [], skipped: [], notes: [] }
  const cfg = qaSettings(p)
  const busy = working.get(prodId) ?? new Set<ID>()
  const chosen = p.shots.filter((s) => !s.footage && (which === 'all' ? true : which === 'missing' ? (what === 'keyframes' ? !live(s.keyframeAssetId) && s.model?.path !== 'continue' && s.model?.path !== 'text' : !live(s.clipAssetId)) : which.includes(s.id)))
  for (const s of chosen) if (busy.has(s.id) || (s.status === 'rendering' && s.jobs)) report.skipped.push({ shot: `#${shotNo(p, s.id)}`, why: 'already rendering' })
  const mine = chosen.filter((s) => !busy.has(s.id) && !(s.status === 'rendering' && s.jobs))
  if (!mine.length || stop?.()) return report
  // Keyframes are made from the sheets: sheets still painting are waited for first.
  if (what !== 'clips' && refsBusy(p)) {
    if (!(await refsSettled(prodId, undefined, stop))) report.notes.push('Some reference sheets were still painting after an hour; the shots used what was ready.')
    if (stop?.() || !getProduction(prodId)) return report
    p = getProduction(prodId)!
  }
  const at = Date.now()
  for (const s of mine) busy.add(s.id)
  working.set(prodId, busy)
  await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (mine.some((m) => m.id === s.id) ? { ...s, status: 'rendering', error: undefined, jobs: { at }, qa: { ...s.qa, stage: 'waiting to start', review: undefined } } : s)) }))
  const intent = [p.look, p.logline].filter(Boolean).join('. ')
  const run = await startFlow(
    {
      kind: 'production-shots',
      label: `${p.title} · ${mine.length} shot${mine.length === 1 ? '' : 's'} with picture checks`,
      prompt: intent,
      needs: {
        edit: { intent, count: mine.length * 2 },
        ...(cfg.llm ? { text: { purpose: 'extract' as const, calls: mine.length * 4, llm: cfg.llm } } : {}),
        ...(what !== 'keyframes' ? { video: { intent, dialogue: mine.some((s) => s.lipSync), refs: mine.some((s) => s.model?.path === 'reference'), recipeId: p.videoRecipeId } } : {}),
        ...(what !== 'keyframes' && mine.some((s) => s.lipSync) ? { voice: {} } : {})
      }
    },
    { background: true }
  ).catch(async (err) => {
    await release(prodId, at, mine.map((s) => s.id))
    throw err
  })
  let first: () => void = () => {}
  const queued = new Promise<void>((r) => (first = r))
  const ctx: Ctx = { prodId, at, run, cfg, what, report, stop, onQueued, queued: () => first(), made: new Set(), approved: new Set(), counts: { passed: 0, repaired: 0, redone: 0, review: [] } }
  const runs: ShotRun[] = mine.map((s) => ({ id: s.id, no: `#${shotNo(p!, s.id)}`, out: new Set() }))
  const work = (async () => {
    try {
      const keyless = (s: Shot): boolean => s.model?.path !== 'continue' && s.model?.path !== 'text'
      const needKey = runs.filter((sr) => {
        const s = shotOf(ctx, sr.id)
        return !!s && keyless(s) && (what !== 'clips' || !live(s.keyframeAssetId))
      })
      if (needKey.length) await keyframes(ctx, needKey)
      if (what !== 'keyframes') {
        await endFrames(ctx, runs.filter((sr) => !shotOf(ctx, sr.id)?.endFrameAssetId || needKey.includes(sr)))
        await clips(ctx, runs)
      }
    } catch (err) {
      if (!isFlowCanceled(err)) report.notes.push(errorText(err))
    } finally {
      run.done()
      first()
      // Called off (stopped, canceled): what's still out for it is canceled.
      for (const sr of runs) if (!alive(ctx, sr.id)) for (const id of sr.out) void invoke('gen:cancel', id).catch(() => {})
      await finish(ctx, runs)
      await release(prodId, at, runs.map((r) => r.id))
    }
  })()
  void work
  await Promise.race([queued, work])
  return report
}

/** Close a run: shots still its own go back to done / planned (or failed, with why); turned-down takes are tidied. */
async function finish(ctx: Ctx, runs: ShotRun[]): Promise<void> {
  const failures: string[] = []
  await updateProduction(ctx.prodId, (cur) => ({
    ...cur,
    shots: cur.shots.map((s) => {
      const sr = runs.find((r) => r.id === s.id)
      if (!sr || s.jobs?.at !== ctx.at || s.status !== 'rendering') return s
      const err = sr.clip?.error && !live(s.clipAssetId) ? sr.clip.error : sr.key?.error && !live(s.keyframeAssetId) ? sr.key.error : undefined
      if (err && !ctx.stop?.()) failures.push(`${sr.no}: ${err}`)
      return { ...s, status: err && !ctx.stop?.() ? 'error' : live(s.clipAssetId) ? 'done' : 'planned', error: err && !ctx.stop?.() ? err : undefined, jobs: undefined, qa: { ...s.qa, stage: undefined } }
    })
  })).catch(() => {})
  // Takes made in this run that weren't approved: to the Recycle Bin (unless the production keeps them).
  const rejects = [...ctx.made].filter((id) => !ctx.approved.has(id))
  if (!ctx.cfg.keepRejects && rejects.length) await trashTakes(rejects)
  const p = getProduction(ctx.prodId)
  if (!p || ctx.stop?.()) return
  const c = ctx.counts
  const total = c.passed + c.repaired + c.redone + c.review.length
  if (!total && !failures.length) return
  const parts = [`${c.passed} passed first time`, c.repaired ? `${c.repaired} repaired` : '', c.redone ? `${c.redone} made again` : '', rejects.length && !ctx.cfg.keepRejects ? `${rejects.length} rejected take${rejects.length === 1 ? '' : 's'} sent to the Recycle Bin` : ''].filter(Boolean)
  const tail = [c.review.length ? `needs a look: ${c.review.slice(0, 4).join('; ')}${c.review.length > 4 ? ` (+${c.review.length - 4} more)` : ''}` : '', failures.length ? `failed: ${failures.slice(0, 3).join('; ')}` : ''].filter(Boolean).join(' — ')
  await say(p, `checked with ${inspectModelName(ctx.cfg.llm)} — ${parts.join(', ')}${tail ? ` — ${tail}` : ''}.`, failures.length ? 'error' : c.review.length ? 'info' : 'success')
}

async function release(prodId: ID, at: number, ids: ID[]): Promise<void> {
  const set = working.get(prodId)
  if (set) {
    for (const id of ids) set.delete(id)
    if (!set.size) working.delete(prodId)
  }
  // Shots this run claimed that never got going (planning failed): back to where they were.
  await updateProduction(prodId, (cur) => ({ ...cur, shots: cur.shots.map((s) => (ids.includes(s.id) && s.jobs?.at === at && s.status === 'rendering' ? { ...s, status: live(s.clipAssetId) ? 'done' : 'planned', jobs: undefined, qa: { ...s.qa, stage: undefined } } : s)) })).catch(() => {})
}

/** Is a run checking shots of this production right now (in this window)? */
export const checking = (prodId: ID): boolean => !!working.get(prodId)?.size

// ─── Reference sheets ────────────────────────────────────────────────────────

/** A sheet picture to check: a character's panel or a place's / prop's view. */
interface SheetPic {
  ref: RefSheet
  /** The panel / view it is. */
  slot: string
  asset: ID
  c?: Character
}

const generated = (id: ID): boolean => {
  const a = db.get('assets', id)
  return !!a && (a.source === 'generated' || a.source === 'edited')
}

function sheetSpec(p: Production, x: SheetPic): { spec: InspectSpec; refs: InspectRef[] } {
  if (x.ref.kind === 'character' && x.c) {
    const slot = SHEET_SLOTS.find((s) => s.slot === x.slot)
    const look = lookOf(p, x.c, x.ref.name)
    const portrait = live(x.c.referenceAssetId) ?? live(x.c.sheet.front)
    return {
      spec: { kind: 'sheet', brief: `${x.ref.name}: ${slot?.prompt ?? x.slot} On a plain light-grey background, alone.`, people: [{ name: x.ref.name, look, faceHidden: faceHidden(look) }], count: { n: 1, scope: 'frame' }, text: { none: true }, style: p.look || undefined },
      refs: portrait && portrait !== x.asset ? [{ path: pathOf(portrait)!, what: `${x.ref.name}’s portrait — the design every panel must match`, of: { person: x.ref.name } }] : []
    }
  }
  const views = viewsOf(x.ref.kind)
  const v = views.find((y) => y.view === x.slot)
  const base = live(x.ref.views[views[0]?.view as keyof RefSheet['views']])
  const look = x.ref.bible || x.ref.description || x.ref.name
  const refs: InspectRef[] = base && base !== x.asset ? [{ path: pathOf(base)!, what: `the ${x.ref.kind === 'location' ? 'place' : 'object'}’s first view — this view must be the very same ${x.ref.kind === 'location' ? 'place' : 'object'}`, of: x.ref.kind === 'location' ? { place: true } : { prop: x.ref.name } }] : []
  return x.ref.kind === 'location'
    ? { spec: { kind: 'place', brief: `${x.ref.name}, ${v?.label ?? x.slot} view${v?.edit ? ` (${v.edit})` : ''}. Empty: nobody in it.`, place: { name: x.ref.name, look, empty: true }, count: { n: 0, scope: 'frame' }, text: { none: true }, style: p.look || undefined }, refs }
    : { spec: { kind: 'prop', brief: `${x.ref.name}, ${v?.label ?? x.slot} view${v?.edit ? ` (${v.edit})` : ''}, alone on a plain light-grey background.`, props: [{ name: x.ref.name, look }], count: { n: 0, scope: 'frame' }, text: { none: true }, style: p.look || undefined }, refs }
}

/** The pictures of a production's sheets to check: generated ones only (the user's own pictures are theirs), locked characters skipped. */
function sheetPictures(p: Production): SheetPic[] {
  const out: SheetPic[] = []
  for (const ref of p.refs) {
    if (ref.kind === 'style') continue
    if (ref.kind === 'character') {
      const c = ref.characterId ? db.get('characters', ref.characterId) : undefined
      if (!c || c.locked) continue
      for (const [slot, id] of Object.entries(c.sheet)) if (live(id) && generated(id!) && id !== c.referenceAssetId) out.push({ ref, slot, asset: id!, c })
      continue
    }
    for (const [slot, id] of Object.entries(ref.views)) if (live(id) && generated(id!)) out.push({ ref, slot, asset: id! })
  }
  return out
}

/** A sheet picture made again: the same panel / view request with what the last one got wrong. */
async function sheetRedo(p: Production, x: SheetPic, run: FlowRun, at: number, v: InspectVerdict | undefined): Promise<GenRequest | undefined> {
  const notes = redoNotes(v)
  const origin = { type: 'production' as const, id: p.id, sub: `take:${x.ref.id}:${x.slot}` }
  if (x.ref.kind === 'character' && x.c) {
    const slot = SHEET_SLOTS.find((s) => s.slot === (x.slot as SheetSlot))
    const edit = pickEditRecipe()
    if (!slot || !edit) return undefined
    const req = withEditSettings(sheetSlotRequest(x.c, slot, edit))
    return { ...req, params: { ...req.params, prompt: `${req.params.prompt}${notes ? ` ${notes}` : ''}`, productionRun: at }, origin }
  }
  const views = viewsOf(x.ref.kind)
  const view = views.find((y) => y.view === x.slot)
  if (!view) return undefined
  if (view.view === views[0].view) {
    const req = await firstRequest(p, x.ref, run, at)
    return { ...req, params: { ...req.params, prompt: `${req.params.prompt}${notes ? ` ${notes}` : ''}` }, origin }
  }
  const base = live(x.ref.views[views[0].view as keyof RefSheet['views']])
  const req = base ? viewRequest(p, x.ref, base, view, at) : undefined
  return req ? { ...req, params: { ...req.params, prompt: `${req.params.prompt}${notes ? ` ${notes}` : ''}` }, origin } : undefined
}

/** A sheet picture repaired: a targeted edit (its portrait / first view after it for identity). */
function sheetRepair(p: Production, x: SheetPic, base: ID, v: InspectVerdict, info: { spec: InspectSpec; refs: InspectRef[] }, at: number): GenRequest | undefined {
  const edit = pickEditRecipe()
  if (!edit) return undefined
  const klein = edit.id === 'flux2-klein'
  const label = (n: number): string => (klein ? `image ${n}` : `<image${n}>`)
  const identity = x.c ? (live(x.c.referenceAssetId) ?? live(x.c.sheet.front)) : live(x.ref.views[viewsOf(x.ref.kind)[0]?.view as keyof RefSheet['views']])
  const images = [base, ...(identity && identity !== base ? [identity] : [])]
  const prompt = `${repairInstruction(v, info.spec, label(1))}${images.length > 1 ? ` ${label(2)} is the reference it must match — copy the design from it, never its pose or framing.` : ''}`
  const params: Record<string, unknown> = { prompt, images, productionRun: at }
  if (edit.params.some((y) => y.key === 'sizeFrom')) params.sizeFrom = 'reference'
  return withEditSettings({ recipeId: edit.id, params, label: `${x.ref.name} · ${x.slot} · repair`, origin: { type: 'production', id: p.id, sub: `take:${x.ref.id}:${x.slot}` }, ...(x.c ? { characterIds: [x.c.id] } : {}) })
}

async function approveSheet(prodId: ID, x: SheetPic, asset: ID): Promise<void> {
  if (asset === x.asset) return
  if (x.c) await db.update('characters', x.c.id, (cur) => ({ ...cur, sheet: { ...cur.sheet, [x.slot]: asset }, updatedAt: Date.now() }))
  else await updateProduction(prodId, (cur) => ({ ...cur, refs: cur.refs.map((r) => (r.id === x.ref.id ? { ...r, views: { ...r.views, [x.slot as LocationView | PropView]: asset } } : r)) }))
}

/**
 * Check every generated picture of a production's reference sheets (character panels, place and prop views) and
 * repair or redo the ones that fail, before any shot is made from them. Locked characters and the user's own pictures
 * are left as they are. Returns a line for the user.
 */
export async function checkSheets(prodId: ID, stop?: () => boolean): Promise<string | undefined> {
  await Promise.all((['assets', 'characters', 'connectors'] as const).map((n) => loadCollection(n).catch(() => {})))
  let p = getProduction(prodId)
  if (!p) return undefined
  const cfg = qaSettings(p)
  if (!cfg.on) return undefined
  const pics = sheetPictures(p).filter((x) => !(db.get('assets', x.asset)?.params as Record<string, unknown> | undefined)?.inspection)
  if (!pics.length) return undefined
  const at = Date.now()
  const run = await startFlow({ kind: 'production-refs', label: `${p.title} · checking ${pics.length} sheet pictures`, prompt: p.look, needs: { edit: { intent: p.look || p.title, count: pics.length }, ...(cfg.llm ? { text: { purpose: 'extract' as const, calls: pics.length * 2, llm: cfg.llm } } : {}) } }, { background: true })
  const made = new Set<ID>()
  const keep = new Set<ID>()
  let fixed = 0
  const review: string[] = []
  try {
    type Item = { x: SheetPic; pr: PartRun; current: ID; fresh: boolean }
    const items: Item[] = pics.map((x) => ({ x, pr: newPart(), current: x.asset, fresh: true }))
    // Round 0 checks what's there; later rounds check repairs / redos.
    for (let round = 0; round <= cfg.attempts; round++) {
      if (stop?.() || !getProduction(prodId)) return undefined
      p = getProduction(prodId)!
      const todo = items.filter((it) => !it.pr.done)
      if (!todo.length) break
      if (round > 0) {
        // Every request is built first: a first view painted again may need its tags from the text model, a text step that
        // must never run inside the images phase it would wait for.
        const reqs: { it: Item; req: GenRequest }[] = []
        for (const it of todo) {
          const n = it.pr.next
          const info = sheetSpec(p, it.x)
          const req = n.mode === 'repair' && n.base && n.verdict ? sheetRepair(p, it.x, n.base, n.verdict, info, at) : await sheetRedo(p, it.x, run, at, n.verdict)
          if (!req) {
            it.pr.done = true
            continue
          }
          if (n.mode === 'repair') it.pr.repairs++
          it.pr.tries++
          reqs.push({ it, req })
        }
        const sent: { it: Item; job: ID }[] = await run.hold(
          'images',
          async () => {
            const out: { it: Item; job: ID }[] = []
            for (const { it, req } of reqs) {
              const [job] = await useGen.getState().submit(run.pin(req))
              out.push({ it, job: job.id })
            }
            return out
          },
          (out) => Promise.all(out.map((o) => chainResult(o.job).catch(() => undefined)))
        )
        for (const o of sent) {
          const r = await chainResult(o.job).catch(() => undefined)
          const asset = r?.outputs.find((id) => db.get('assets', id)?.kind === 'image')
          if (asset) {
            made.add(asset)
            o.it.current = asset
            o.it.fresh = true
          } else if (o.it.pr.tries >= cfg.attempts) o.it.pr.done = true
        }
      }
      for (const it of items.filter((y) => !y.pr.done)) {
        if (stop?.()) return undefined
        if (!it.fresh) continue
        it.fresh = false
        const info = sheetSpec(getProduction(prodId)!, it.x)
        const v = await run.step('text', () => inspectPicture({ path: pathOf(it.current)!, spec: info.spec, refs: info.refs, llm: cfg.llm })).catch(() => undefined)
        if (v) await noteVerdict(it.current, v, info.spec.kind)
        it.pr.takes.push({ asset: it.current, verdict: v })
        if (!v || v.pass) {
          it.pr.done = true
          keep.add(it.current)
          if (it.current !== it.x.asset) {
            fixed++
            await approveSheet(prodId, it.x, it.current)
          }
          continue
        }
        if (it.pr.tries >= cfg.attempts) {
          it.pr.done = true
          const best = bestTake(it.pr.takes)!
          keep.add(best.asset)
          if (best.asset !== it.x.asset) await approveSheet(prodId, it.x, best.asset)
          review.push(`${it.x.ref.name} ${it.x.slot}: ${verdictLine(best.verdict)}`)
          continue
        }
        const action = judge(v, { kind: info.spec.kind, repairs: it.pr.repairs })
        it.pr.next = action === 'repair' ? { mode: 'repair', base: it.current, verdict: v } : { mode: 'redo', verdict: v }
      }
    }
  } finally {
    run.done()
    // Pictures that were replaced or turned down: the takes this made, and the originals a passing take replaced.
    const replaced = pics.filter((x) => !keep.has(x.asset)).map((x) => x.asset)
    const drop = [...made, ...replaced].filter((id) => !keep.has(id))
    if (!cfg.keepRejects && drop.length) await trashTakes(drop)
  }
  const line = `checked ${pics.length} reference sheet picture${pics.length === 1 ? '' : 's'}${fixed ? `, fixed ${fixed}` : ''}${review.length ? ` — needs a look: ${review.slice(0, 4).join('; ')}` : ''}`
  return line
}

/** The pictures a reference's bible is written from (its approved ones, the most telling first). */
function biblePictures(ref: RefSheet): ID[] {
  if (ref.kind === 'character') {
    const c = ref.characterId ? db.get('characters', ref.characterId) : undefined
    if (!c) return []
    return [c.referenceAssetId, c.sheet['full-body'], c.sheet.front, c.sheet['three-quarter-left'], c.sheet.back].map(live).filter((x): x is ID => !!x).filter((x, i, a) => a.indexOf(x) === i).slice(0, 4)
  }
  return viewsOf(ref.kind)
    .map((v) => live(ref.views[v.view as keyof RefSheet['views']]))
    .filter((x): x is ID => !!x)
    .slice(0, 4)
}

/** Write (or rewrite, when its pictures changed) each reference's word-for-word description. Returns how many. */
export async function writeBibles(prodId: ID, stop?: () => boolean): Promise<number> {
  const p = getProduction(prodId)
  if (!p) return 0
  const cfg = qaSettings(p)
  if (!cfg.llm) return 0
  let n = 0
  for (const ref of p.refs) {
    if (stop?.() || ref.kind === 'style') continue
    const pics = biblePictures(ref)
    const sig = pics.join(',')
    if (!pics.length || (ref.bible && ref.bibleOf === sig)) continue
    const c = ref.kind === 'character' && ref.characterId ? db.get('characters', ref.characterId) : undefined
    const bible = await writeBible({ kind: ref.kind as 'character' | 'location' | 'prop', name: ref.name, known: c?.appearance || ref.description, pictures: pics.map((id) => pathOf(id)!).filter(Boolean), llm: cfg.llm }).catch(() => undefined)
    if (!bible) continue
    await updateProduction(prodId, (cur) => ({ ...cur, refs: cur.refs.map((r) => (r.id === ref.id ? { ...r, bible, bibleOf: sig } : r)) })).catch(() => {})
    n++
  }
  return n
}

/** The shot's checks in a line for people and agents. */
export function qaLine(s: Pick<Shot, 'qa'>): string | undefined {
  const q: ShotQa | undefined = s.qa
  if (!q) return undefined
  if (q.stage) return q.stage
  const parts = [q.keyframe ? `keyframe ${verdictLine(q.keyframe)}` : '', q.end ? `last frame ${verdictLine(q.end)}` : '', q.clip ? `clip ${verdictLine(q.clip)}` : ''].filter(Boolean)
  return parts.length ? parts.join(' · ') : undefined
}
