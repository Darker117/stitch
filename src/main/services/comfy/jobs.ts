// Generation job queue: routes jobs to ComfyUI instances, tracks progress over
// the websocket, downloads outputs into the library and runs origin hooks.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, isAbsolute } from 'node:path'
import { nanoid } from 'nanoid'
import type { Asset, Character, ComfyConnector, GenJob, GenRequest, RecipeInfo } from '@shared/types'
import { emit } from '../../ipc'
import { db } from '../../store'
import { hasSoundtrack, kindForPath, probeMedia, saveBytes, trashAssets } from '../assets'
import type { ComfyClient, OutputFile } from './client'
import { autoPickFlagged, fileArch, recipeById, RECIPES, requiredNodeClasses, setArchLookup, setFlaggedModels, type Models, type RecipeDef } from './recipes'
import { ENCODER_SPLIT_RECIPES } from './video-models'
import { cachedLibrary, listLocal } from '../models/library'
import { MODEL_EXT as MODEL_FILE } from '../models/home'
import { scanModelsDir } from './process'
import { notifyFinished, updateTaskbar } from '../native'
import { workflowForRecipe, workflowRecipes } from '../skills/workflows'
import { musicJobChanged, musicJobDone } from './music-jobs'
import { isTake, productionJobChanged, productionJobDone, releaseStuckShots } from './production-jobs'
import { sceneJobChanged, sceneJobDone, settleScenes } from './scene-jobs'
import { canvasJobChanged, canvasJobDone } from './canvas-jobs'
import { extendJobDone } from './extend-jobs'
import { komaFile, layoutPageDone, pageJobChanged, pageJobDone, setPageHooks, setPageResubmit, setPageSubmit } from './page-jobs'
import type { KomaLayout } from '@shared/manga'
import { copyRef, dropCopy, dropUpload, keepInApp, sha1Of } from './outputs'
import { withSoundtrack } from './soundtrack'
import { translateRefTags, type RefCounts } from '@shared/ref-tags'
import { workflowGraph } from '@shared/comfy-workflows'
import { savedWorkflow, savedWorkflowRecipes } from './saved-workflows'
import { freefieldApp, freefieldGraph, freefieldRecipes } from '../studio-apps/freefield'
import { getSettings } from '../../settings'
import { H3_PRESETS, H3_REF2VA_RECIPE, resolveQuality } from '@shared/video-quality'
import { describeRender } from '../describe'
import { checkRenderLettering } from '../ocr/lettering'

export interface Instance {
  connector: ComfyConnector
  client: ComfyClient
  online: boolean
  models: Models
  modelsAt: number
  gpu?: string
  vramTotal?: number
  vramFree?: number
  /** Its card is part of the processor and shares the PC's memory (a lot of memory, a slower chip). */
  sharedMem?: boolean
  queueRemaining: number
  version?: string
  /** Its command line (`/system_stats`): where it keeps outputs (`comfy/outputs.ts`). */
  argv?: string[]
}

// unet_gguf = the .gguf diffusion models ComfyUI-GGUF lists (ComfyUI's own diffusion_models list leaves them out)
const MODEL_FOLDERS = ['diffusion_models', 'unet_gguf', 'text_encoders', 'vae', 'loras', 'checkpoints', 'upscale_models', 'latent_upscale_models', 'audio_encoders', 'clip_vision', 'geometry_estimation', 'background_removal', 'hymotion', 'msflow', 'idol']
const MAX_INFLIGHT = 2
/** An accepted job whose ComfyUI stays offline this long can't finish any more (a restarted ComfyUI forgets its queue). */
const OFFLINE_GRACE = 90_000

const jobs = new Map<string, GenJob>()
const waiters = new Map<string, ((j: GenJob) => void)[]>()
const inflight = new Map<string, Set<string>>() // connectorId → job ids
const uploadCache = new Map<string, string>() // `${connector}|${path}|${mtime}` → comfy name
/**
 * What Stitch uploaded to each ComfyUI (connector → ComfyUI input name) and which jobs use it: pictures go to ComfyUI only
 * while a job needs them (image to image, edits, video) — the last job using one takes it away (`comfy/outputs.ts`).
 */
const uploads = new Map<string, Map<string, { key: string; size: number; sha1: string; users: Set<string> }>>()
let getInstances: () => Instance[] = () => []

export function initJobs(instances: () => Instance[]): void {
  getInstances = instances
  // Story pages made panel by panel: put together here once every panel is in (`page-jobs.ts`).
  setPageHooks({ attach: attachToTurn, jobs: () => [...jobs.values()] })
  setPageResubmit((j) => {
    submit({ recipeId: j.recipeId, params: j.params, label: j.label, projectId: j.projectId, origin: j.origin, characterIds: j.characterIds, then: j.then, ...(j.pin ? { connectorId: j.pin } : {}) })
  })
  setPageSubmit((req) => {
    submit(req)
  })
  // Jobs ComfyUI accepted before Stitch closed keep running there — reattach
  // to them. Jobs that never reached ComfyUI can't be recovered.
  const interrupted: GenJob[] = []
  for (const saved of db('jobs').list()) {
    let j = { ...saved, preview: undefined }
    if (j.status === 'queued' || j.status === 'running') {
      if (j.promptId && j.connectorId) orphans.add(j.id)
      else {
        j = { ...j, status: 'error', error: 'Interrupted — Stitch was closed' }
        db('jobs').put(j, true)
        if (j.prev) interrupted.push(j)
      }
    }
    // What ComfyUI was doing belongs to the last session; the poller re-learns the rest.
    if (j.phase || j.waiting) j = { ...j, phase: undefined, waiting: undefined, missing: undefined }
    if (Date.now() - j.createdAt < 3 * 24 * 3600 * 1000 || orphans.has(j.id)) jobs.set(j.id, j)
  }
  // jobs.json only grew (it's read in full at every launch and rewritten on every change): finished jobs older
  // than two weeks go, keeping the newest 500 whatever their age. Their results stay in the library.
  const finished = db('jobs')
    .list()
    .filter((j) => !jobs.has(j.id) && !orphans.has(j.id) && j.status !== 'queued' && j.status !== 'running')
    .sort((a, b) => b.createdAt - a.createdAt)
  for (const j of finished.slice(500).concat(finished.slice(0, 500).filter((x) => Date.now() - x.createdAt > 14 * 24 * 3600 * 1000))) db('jobs').delete(j.id, true)
  // A follow-up that never reached ComfyUI: the render before it stands in (a still keeps its draft).
  for (const j of interrupted) fallBack(j)
  // The Director's shots waiting on renders that didn't survive the restart wait no more.
  releaseStuckShots((id) => jobs.get(id) ?? db('jobs').get(id) ?? undefined)
  // Long scenes a restart interrupted: on with the next clip when theirs came in meanwhile, else waiting for Continue.
  settleScenes((id) => jobs.get(id) ?? db('jobs').get(id) ?? undefined)
  // Picture-check takes still out belong to a check run that's gone with the restart: nothing would use them, so they
  // stop once the ComfyUIs are reachable again (their shots were released above and are made again by the next run).
  const takes = [...jobs.values()].filter((j) => isTake(j) && (j.status === 'queued' || j.status === 'running')).map((j) => j.id)
  if (takes.length) setTimeout(() => takes.forEach((id) => void cancel(id).catch(() => {})), 15_000)
  setInterval(() => void reconcile(), 3000)
}

/** Close out a job that can't finish any more, so no card spins forever. */
function fail(j: GenJob, error: string): void {
  misses.delete(j.id)
  orphans.delete(j.id)
  offlineSince.delete(j.id)
  if (j.promptId) graphs.delete(j.promptId)
  finishInflight(j)
  update(j.id, { status: 'error', error, finishedAt: Date.now(), preview: undefined, phase: undefined }, true)
}

/**
 * Safety net next to the websocket: poll ComfyUI for every job it has
 * accepted. Catches results that finished while Stitch was closed, missed
 * websocket events and dropped connections.
 */
const orphans = new Set<string>()
const misses = new Map<string, number>()
/** job id → when its ComfyUI was first seen offline (jobs it had accepted). */
const offlineSince = new Map<string, number>()
let reconciling = false
async function reconcile(): Promise<void> {
  if (reconciling) return
  reconciling = true
  try {
    const active = [...jobs.values()].filter((j) => j.promptId && (j.status === 'queued' || j.status === 'running'))
    for (const j of active) {
      const inst = getInstances().find((i) => i.connector.id === j.connectorId)
      if (!inst) {
        // The connector was removed (or this is a leftover from another setup): nothing will ever report back.
        if (getInstances().length || Date.now() - j.createdAt > OFFLINE_GRACE) fail(j, 'The ComfyUI that had this job is gone')
        continue
      }
      if (!inst.online || !inst.connector.enabled) {
        const since = offlineSince.get(j.id) ?? Date.now()
        offlineSince.set(j.id, since)
        if (Date.now() - since > OFFLINE_GRACE) {
          fail(j, `${inst.connector.name} isn't running — the job was lost`)
          pump()
        }
        continue
      }
      offlineSince.delete(j.id)
      try {
        const hist = await inst.client.history(j.promptId!)
        const entry = hist[j.promptId!]
        if (entry) {
          misses.delete(j.id)
          if (entry.status?.status_str === 'error') {
            fail(j, 'Failed in ComfyUI — see its log')
            pump()
          } else if (entry.status?.completed !== false) await finalize(j, inst)
          continue
        }
        const q = await inst.client.queue()
        const running = q.queue_running.some((item) => Array.isArray(item) && item[1] === j.promptId)
        const pending = q.queue_pending.some((item) => Array.isArray(item) && item[1] === j.promptId)
        if (running || pending) {
          misses.delete(j.id)
          if (running && j.status === 'queued') update(j.id, { status: 'running', startedAt: j.startedAt ?? Date.now() }, true)
          // Waiting behind other prompts (someone else's, or ours on another client): not running yet.
          if (pending && j.status === 'running' && !j.progress && !j.phase) update(j.id, { status: 'queued' }, true)
          if (orphans.has(j.id)) {
            const set = inflight.get(inst.connector.id) ?? new Set()
            set.add(j.id)
            inflight.set(inst.connector.id, set)
          }
          continue
        }
        // Between leaving the queue and appearing in history there's a short gap.
        const n = (misses.get(j.id) ?? 0) + 1
        misses.set(j.id, n)
        if (n >= 3) {
          fail(j, 'ComfyUI lost this job (was it restarted?)')
          pump()
        }
      } catch {
        /* try again next tick */
      }
    }
  } finally {
    reconciling = false
  }
}

export async function refreshModels(inst: Instance, force = false): Promise<void> {
  if (!force && Date.now() - inst.modelsAt < 60_000 && Object.keys(inst.models).length) return
  const models: Models = {}
  for (const f of MODEL_FOLDERS) {
    try {
      models[f] = await inst.client.models(f)
    } catch {
      models[f] = []
    }
  }
  // Node classes recipes need from ComfyUI extensions (the lip-sync pass), as the pseudo folder `__nodes`: asked one by
  // one (`/object_info/<class>` is small), so a recipe is only available — and only sent — where its node is installed.
  const nodes: string[] = []
  for (const cls of requiredNodeClasses()) {
    try {
      const info = await inst.client.objectInfo(cls)
      if (info && typeof info === 'object' && cls in info) nodes.push(cls)
    } catch {
      // an older ComfyUI or a hiccup: not listed this round
    }
  }
  models.__nodes = nodes
  inst.models = models
  inst.modelsAt = Date.now()
  // a ComfyUI that can borrow GPUs: what its split has measured so far (`borrowingWins`)
  if (inst.connector.managed?.alsoGpus?.length && nodes.includes(SPLIT_NODE)) void readSplit(inst)
}

/**
 * Union of models across online instances, plus this PC's models folders while none of its own ComfyUIs is up
 * (a linked PC's list alone must never decide what this PC has — its ComfyUI often answers first after a start).
 */
export function knownModels(): Models {
  const online = getInstances().filter((i) => i.online && Object.keys(i.models).length)
  const localUp = online.some((i) => !i.connector.node)
  const out: Models = {}
  for (const f of MODEL_FOLDERS) out[f] = [...new Set([...online.flatMap((i) => i.models[f] ?? []), ...(localUp ? [] : diskModels(f))])].sort()
  out.__nodes = [...new Set(online.flatMap((i) => i.models.__nodes ?? []))].sort()
  return out
}

/** This PC's files of a folder as a ComfyUI would list them: .gguf diffusion models under ComfyUI-GGUF's `unet_gguf`. */
function diskModels(folder: string): string[] {
  const gguf = (n: string): boolean => /\.gguf$/i.test(n)
  if (folder === 'unet_gguf') return scanModelsDir('diffusion_models').filter(gguf)
  return folder === 'diffusion_models' ? scanModelsDir(folder).filter((n) => !gguf(n)) : scanModelsDir(folder)
}

/** The folder ComfyUI lists a picked file under: a .gguf diffusion model is ComfyUI-GGUF's. */
const listFolder = (folder: string, name: string): string => (/\.gguf$/i.test(name) && (folder === 'diffusion_models' || folder === 'unet') ? 'unet_gguf' : folder)

/** Which family each whole model is, as the library read it from the files (diffusion_models and unet are one folder to ComfyUI). */
const archFolder = (f: string): string => (f === 'unet' || f === 'unet_gguf' ? 'diffusion_models' : f)
let archIndex: { lib: unknown; linked: number; map: Map<string, { arch: string; bundles?: string[] }>; folders: Map<string, Set<string>> } = { lib: null, linked: -1, map: new Map(), folders: new Map() }

type LinkedFile = { folder: string; name: string; arch?: string; bundles?: string[] }
let linkedLib: () => { ver: number; list: LinkedFile[] } = () => ({ ver: 0, list: [] })
/** Linked PCs' model files (cluster/linked-models.ts): their families count like this PC's own for jobs that pick one. */
export function setLinkedLibrary(fn: typeof linkedLib): void {
  linkedLib = fn
}

function indexLibrary(): typeof archIndex | undefined {
  const lib = cachedLibrary()
  if (!lib) return undefined
  const linked = linkedLib()
  if (archIndex.lib !== lib || archIndex.linked !== linked.ver) {
    const map = new Map<string, { arch: string; bundles?: string[] }>()
    const folders = new Map<string, Set<string>>()
    // this PC's files first: a linked PC's copy of the same file never overrides what was read here
    for (const m of [...lib, ...linked.list]) {
      const key = `${archFolder(m.folder)}|${fileBase(m.name)}`
      if (m.arch && !map.has(key)) map.set(key, { arch: m.arch, bundles: m.bundles })
      const base = fileBase(m.name)
      if (!folders.has(base)) folders.set(base, new Set())
      folders.get(base)!.add(archFolder(m.folder))
    }
    archIndex = { lib, linked: linked.ver, map, folders }
  }
  return archIndex
}
setArchLookup((folder, name) => indexLibrary()?.map.get(`${archFolder(folder)}|${fileBase(name)}`))

/**
 * The folder a model a job picked is in, for a setting that takes files from several (LTX-2: a diffusion model, a GGUF
 * or a checkpoint): where the library has it, a .gguf diffusion model under ComfyUI-GGUF's `unet_gguf`.
 */
function pickedFolder(folders: string[], name: string): string {
  const where = indexLibrary()?.folders.get(fileBase(name))
  const folder = (where && folders.find((f) => where.has(archFolder(f)))) ?? folders.find((f) => f !== 'unet_gguf') ?? folders[0]
  return listFolder(folder, name)
}

/** A recipe's required files that `models` lacks. */
export function recipeUnmet(r: RecipeDef, models: Models): RecipeDef['requires'] {
  const family = r.requires.find((q) => q.arch)
  const ofFamily = (folder: string, n: string): boolean => !!family?.arch?.includes(fileArch(folder, n)?.arch ?? '')
  return r.requires.filter((req) => {
    if (req.optional) return false
    // a whole model of the family, read from the files
    if (req.arch) return !(req.folders ?? [req.folder]).some((f) => (models[f] ?? []).some((n) => req.arch!.includes(fileArch(f, n)?.arch ?? '')))
    // an encoder / VAE a checkpoint of the family carries itself
    if (req.unlessBundled && (models.checkpoints ?? []).some((n) => ofFamily('checkpoints', n) && (fileArch('checkpoints', n)?.bundles ?? []).includes(req.unlessBundled!))) return false
    const files = models[req.folder] ?? []
    if (req.name ? files.some((f) => f === req.name || f.endsWith('/' + req.name)) : files.some((f) => req.match!.test(f))) return false
    // Also met by a bundle (e.g. ACE-Step's all-in-one checkpoint).
    return !(req.or && (models[req.or.folder] ?? []).some((f) => req.or!.match.test(f)))
  })
}

function checkRequirements(r: RecipeDef, models: Models): string[] {
  return recipeUnmet(r, models).map((q) => q.label)
}

/** Can this instance run the job's recipe — and the files the job picked — with its own models? (Unknown model lists count as yes.) */
function capable(inst: Instance, job: GenJob): boolean {
  const r = recipeById(job.recipeId)
  if (!r || !Object.keys(inst.models).length) return true
  return recipeUnmet(r, inst.models).length === 0 && jobFiles(job).every((f) => listed(inst.models, f.folder, f.name))
}

const fileBase = (n: string): string => (n.split('/').pop() ?? n).toLowerCase()
/** The instance's name for a file (it may keep it in another subfolder than this PC), if it has it. */
function listed(models: Models, folder: string, name: string): string | undefined {
  const list = models[folder] ?? []
  return list.includes(name) ? name : list.find((n) => fileBase(n) === fileBase(name))
}

let filesOf: (inst: Instance) => Models | undefined = (i) => (Object.keys(i.models).length ? i.models : undefined)
/** What a ComfyUI can load even while it's down (cluster/where.ts `instanceModels`: its list, else its PC's folders). */
export function setInstanceFiles(fn: typeof filesOf): void {
  filesOf = fn
}

/**
 * The linked PCs' ComfyUIs a job must go to: it picked model files (a checkpoint, LoRAs…) that no ComfyUI taking its
 * kind of job has, and these have them all — the user picked that PC's model (`models:linked`). Their GPU's role
 * doesn't matter then; nothing is copied. Empty = the job goes where its kind goes.
 */
export function pickedOn(job: Pick<GenJob, 'recipeId' | 'params' | 'kind' | 'here'>): Instance[] {
  if (job.here) return []
  const files = jobFiles(job)
  if (!files.length) return []
  const has = (m: Models | undefined): boolean => !!m && files.every((f) => listed(m, f.folder, f.name))
  const all = getInstances().filter((i) => i.connector.enabled)
  const takes = (i: Instance): boolean => !i.connector.roles.length || i.connector.roles.includes(job.kind)
  if (all.some((i) => takes(i) && has(filesOf(i)))) return []
  return all.filter((i) => i.connector.node && has(filesOf(i)))
}

/** Model files a job names itself — a chosen checkpoint or VAE, LoRAs, an upscale model — besides its recipe's requirements. */
export function jobFiles(job: Pick<GenJob, 'recipeId' | 'params'>): { folder: string; name: string }[] {
  const r = recipeById(job.recipeId)
  const out: { folder: string; name: string }[] = []
  for (const spec of r?.params ?? []) {
    const v = job.params[spec.key]
    if ((spec.type === 'model' || spec.type === 'upscaler') && spec.folder && typeof v === 'string' && MODEL_FILE.test(v)) out.push({ folder: pickedFolder(spec.folders?.length ? spec.folders : [spec.folder], v), name: v })
    else if (spec.type === 'lora' && typeof v === 'string' && v) out.push({ folder: spec.folder ?? 'loras', name: v })
    else if (spec.type === 'loras' && Array.isArray(v)) {
      for (const l of v as { name?: unknown; enabled?: unknown; strength?: unknown }[]) if (l && typeof l.name === 'string' && l.name && l.enabled !== false && l.strength !== 0) out.push({ folder: 'loras', name: l.name })
    }
  }
  return out
}

/** Point the job's own file choices at the instance's names for them (a linked PC may use other subfolders). */
function localizeFiles(recipe: RecipeDef, params: Record<string, unknown>, models: Models): void {
  for (const spec of recipe.params) {
    const v = params[spec.key]
    if ((spec.type === 'model' || spec.type === 'upscaler' || spec.type === 'lora') && typeof v === 'string' && v) params[spec.key] = listed(models, spec.type === 'lora' ? (spec.folder ?? 'loras') : pickedFolder(spec.folders?.length ? spec.folders : [spec.folder ?? 'loras'], v), v) ?? v
    else if (spec.type === 'loras' && Array.isArray(v)) params[spec.key] = v.map((l: { name?: unknown }) => (l && typeof l.name === 'string' ? { ...l, name: listed(models, 'loras', l.name) ?? l.name } : l))
  }
}

let libraryScan: Promise<unknown> | null = null

/**
 * Where a recipe runs when linked PCs take its kind of job (cluster/where.ts): then its availability is "the
 * system that takes the job has the files", not "installed on this PC". Unset / undefined = this PC only.
 */
type RunInfo = (r: RecipeDef) => { available: boolean; missing: string[]; runs: NonNullable<RecipeInfo['runs']> } | undefined
let runInfo: RunInfo = () => undefined
export function setRunInfo(fn: RunInfo): void {
  runInfo = fn
}

export function listRecipes(): RecipeInfo[] {
  const models = knownModels()
  const library = cachedLibrary()
  if (library) setFlaggedModels(library.filter((m) => m.meta?.nsfw).map((m) => m.name))
  // First call: scan the library once so the flags are there next time.
  else libraryScan ??= listLocal().then(() => emit('models:changed', null)).catch(() => {})
  const builtins: RecipeInfo[] = RECIPES.flatMap((r) => {
    const where = runInfo(r)
    const missing = where ? where.missing : checkRequirements(r, models)
    // an "any model" recipe only while a model of its family is installed (its first requirement)
    if (r.anyModel && !where && missing.includes(r.requires[0]?.label)) return []
    return [{
      id: r.id, name: r.name, kind: r.kind, mode: r.mode, family: r.family, description: r.description,
      params: r.params, requires: r.requires.map((q) => ({ folder: q.folder, name: q.name ?? q.label })),
      estSeconds: r.estSeconds, builtin: true, available: missing.length === 0, missing, baseModelMatch: r.baseModelMatch, refSyntax: r.refs?.syntax,
      autoNsfw: missing.length === 0 && autoPickFlagged(r, models),
      ...(r.anyModel ? { anyModel: true } : {}),
      ...(where ? { runs: where.runs } : {})
    }]
  })
  // ComfyUI workflows shipped in skills (services/skills/workflows.ts), and the ones saved from the ComfyUI page.
  // …and Freefield's ~120 apps (the studio apps, `services/studio-apps/freefield.ts`).
  return [...builtins, ...workflowRecipes(), ...savedWorkflowRecipes(models), ...freefieldRecipes(models)]
}

// ─── queue ───────────────────────────────────────────────────────────────────

/**
 * Progress steps and previews arrive many times a second; the window (and every card watching the queue) gets at
 * most 5 a second per job, always ending on the latest. Status changes go out at once.
 */
const lastSent = new Map<string, number>()
const trailing = new Map<string, NodeJS.Timeout>()

function sendJob(job: GenJob, urgent: boolean): void {
  const now = Date.now()
  const waitFor = 200 - (now - (lastSent.get(job.id) ?? 0))
  const pending = trailing.get(job.id)
  if (urgent || waitFor <= 0) {
    if (pending) clearTimeout(pending)
    trailing.delete(job.id)
    lastSent.set(job.id, now)
    emit('gen:job', job)
    updateTaskbar([...jobs.values()])
    if (job.status === 'done' || job.status === 'error' || job.status === 'canceled') lastSent.delete(job.id)
    return
  }
  if (pending) return
  trailing.set(
    job.id,
    setTimeout(() => {
      trailing.delete(job.id)
      const cur = jobs.get(job.id)
      if (!cur) return
      lastSent.set(job.id, Date.now())
      emit('gen:job', cur)
      updateTaskbar([...jobs.values()])
    }, waitFor)
  )
}

function publish(job: GenJob, persist: boolean): void {
  const prev = jobs.get(job.id)
  // A step the chain can skip failed: the chain goes on from the picture before it — decided first, so everyone who
  // hears of the failure also hears where the chain went (`next`).
  if (prev && prev.status !== 'error' && job.status === 'error' && job.prev && job.then && !job.next) {
    const next = skipFailed(job)
    if (next) job = { ...job, next: next.id }
  }
  jobs.set(job.id, job)
  if (persist) db('jobs').put({ ...job, preview: undefined }, true)
  sendJob(job, persist || !prev || prev.status !== job.status || prev.next !== job.next || prev.waiting !== job.waiting)
  // Songs follow their render (rendering / error) even with the music studio closed.
  if (job.origin?.type === 'music' && prev?.status !== job.status) musicJobChanged(job)
  // The Director's shots and reference sheets too (a clip that failed keeps the keyframe its chain painted first).
  if (job.origin?.type === 'production' && prev?.status !== job.status) productionJobChanged(job, job.prev ? (jobs.get(job.prev) ?? db('jobs').get(job.prev) ?? undefined) : undefined)
  // Long scenes: a clip that failed is tried once more, else its scene waits (`scene-jobs.ts`).
  if (job.origin?.type === 'scene' && prev?.status !== job.status) sceneJobChanged(job)
  // Infinite canvas nodes: a render that failed or was stopped marks its node (`canvas-jobs.ts`).
  if (job.origin?.type === 'canvas' && prev?.status !== job.status) canvasJobChanged(job, chainRoot(job))
  // A story page's panel: the same, else the page goes on without it (`page-jobs.ts`).
  if (job.origin?.type === 'adventure' && job.origin.sub?.startsWith('page:') && prev?.status !== job.status) pageJobChanged(job)
  if (job.status === 'done' || job.status === 'error' || job.status === 'canceled') {
    releaseUploads(job.id)
    for (const w of waiters.get(job.id) ?? []) w(job)
    waiters.delete(job.id)
    if (prev && prev.status !== job.status && job.status !== 'canceled') {
      notifyFinished(job, job.label ?? recipeById(job.recipeId)?.name ?? 'Generation')
    }
    // A follow-up that failed: the render it followed goes where the chain was headed (a still keeps its draft).
    if (prev && prev.status !== 'error' && job.status === 'error' && job.prev && !job.next) fallBack(job)
  }
}

/** How long an upload no job uses stays (the next turn's render often needs the same picture). */
const UPLOAD_LINGER = 20_000

/** A job ended: an upload no other job uses leaves ComfyUI shortly after, unless a new job takes it up meanwhile. */
function releaseUploads(jobId: string): void {
  for (const [connectorId, names] of uploads) {
    for (const [name, u] of names) {
      if (!u.users.delete(jobId) || u.users.size) continue
      setTimeout(() => {
        if (u.users.size || names.get(name) !== u) return
        names.delete(name)
        if (uploadCache.get(u.key) === name) uploadCache.delete(u.key)
        const inst = getInstances().find((i) => i.connector.id === connectorId)
        void dropUpload(name, u, { node: inst?.connector.node?.node, argv: inst?.argv }).catch(() => {})
      }, UPLOAD_LINGER).unref()
    }
  }
}

// ─── Making room for the next model ─────────────────────────────────────────
// A render that edits what another model painted (`GenRequest.free`, a follow-up with `free`) first has the painter's
// ComfyUI unload its models: the job waits here until that ComfyUI took the request (between prompts, it frees VRAM
// before running the next one). Models stay in that ComfyUI's RAM cache (no `free_memory`), so painting again is quick.

/** Jobs held until a ComfyUI has unloaded its models. */
const unloading = new Set<string>()

/**
 * Before a prompt goes to a ComfyUI on this PC: an engine that fills its GPU (Strata) lets go while it's idle, and for a
 * clip (`video`) Stitch's own idle models on that GPU let go too — set in main's index. `note` says what the job waits
 * for meanwhile.
 */
let beforeRender: ((inst: Instance, note: (text: string | undefined) => void, video: boolean) => Promise<void>) | undefined
export function setBeforeRender(fn: typeof beforeRender): void {
  beforeRender = fn
}
/** One unload per ComfyUI at a time; jobs asking meanwhile wait for the same one. */
const unloads = new Map<string, Promise<void>>()

function unloadModels(connectorId: string): Promise<void> {
  const busy = unloads.get(connectorId)
  if (busy) return busy
  const run = (async () => {
    const inst = getInstances().find((i) => i.connector.id === connectorId)
    if (!inst?.online) return
    try {
      await fetch(`${inst.connector.url.replace(/\/+$/, '')}/free`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true }),
        signal: AbortSignal.timeout(10_000)
      })
      // ComfyUI acts on it between prompts: a moment for it to happen before the next prompt arrives.
      await new Promise((r) => setTimeout(r, 1200))
    } catch (err) {
      console.warn('[comfy] could not unload models before the next render', err)
    }
  })().finally(() => unloads.delete(connectorId))
  unloads.set(connectorId, run)
  return run
}

/** The job before this one in its chain, done with pictures: past steps that failed and were skipped. */
function doneBefore(job: GenJob): GenJob | undefined {
  let cur: GenJob | undefined = job
  for (let i = 0; i < 6 && cur?.prev; i++) {
    cur = jobs.get(cur.prev) ?? db('jobs').get(cur.prev) ?? undefined
    if (cur?.status === 'done' && cur.outputs.length) return cur
  }
  return undefined
}

/** A skippable step failed (`GenFollowUp.skip`): start what came after it on the picture it was given. */
function skipFailed(job: GenJob): GenJob | undefined {
  const first = jobs.get(job.prev!) ?? db('jobs').get(job.prev!) ?? undefined
  if (!first?.then?.skip || !first.outputs.length) return undefined
  const assets = first.outputs.map((id) => db('assets').get(id)).filter((a): a is Asset => !!a)
  if (!assets.length) return undefined
  try {
    return followUp(job, assets)
  } catch (err) {
    console.warn('[comfy] could not carry on after a skipped step', err)
    return undefined
  }
}

function fallBack(job: GenJob): void {
  const first = jobs.get(job.prev!) ?? db('jobs').get(job.prev!) ?? undefined
  // The step before failed and was skipped: what it was given is the picture to fall back on.
  if (first?.then?.fallback && first.status === 'error') {
    const before = doneBefore(first)
    const assets = (before?.outputs ?? []).map((id) => db('assets').get(id)).filter((a): a is Asset => !!a)
    if (before && assets.length) runHooks({ ...before, next: undefined, origin: job.origin ?? before.origin }, assets)
    return
  }
  if (!first?.then?.fallback || !first.outputs.length) return
  const assets = first.outputs.map((id) => db('assets').get(id)).filter((a): a is Asset => !!a)
  if (assets.length) runHooks({ ...first, next: undefined, origin: job.origin ?? first.origin }, assets)
}

/** Start a job's follow-up on its picture (`GenRequest.then`). */
function followUp(job: GenJob, assets: Asset[]): GenJob | undefined {
  const f = job.then
  // A pass over the clip itself takes the video; everything else the picture (a keyframe's, a still's).
  const pic = f?.into === 'video' ? assets.find((a) => a.kind === 'video') : (assets.find((a) => a.kind === 'image') ?? assets[0])
  if (!f || !pic) return undefined
  const params = { ...f.request.params }
  if (f.into === 'images') params.images = [pic.id, ...(Array.isArray(params.images) ? params.images : [])]
  else params[f.into] = pic.id
  // Another model takes over on the same ComfyUI: the first one leaves its GPU first. One pinned to another ComfyUI
  // (a plan with a GPU each) needs no room made here — the first model stays loaded for the next turn.
  const elsewhere = !!f.request.connectorId && f.request.connectorId !== job.connectorId
  const free = f.free && job.connectorId && f.request.recipeId !== job.recipeId && !elsewhere ? job.connectorId : f.request.free
  const [next] = submit({ ...f.request, params, ...(free ? { free } : {}) })
  if (next) update(next.id, { prev: job.id }, true)
  return next
}

function update(id: string, patch: Partial<GenJob>, persist = false): GenJob | undefined {
  const cur = jobs.get(id)
  if (!cur) return undefined
  const next = { ...cur, ...patch }
  publish(next, persist)
  return next
}

export function submit(req: GenRequest): GenJob[] {
  const saved = savedWorkflow(req.recipeId)
  const ff = freefieldApp(req.recipeId)
  const known = req.recipeId.startsWith('skill:') || saved || ff || recipeById(req.recipeId)
  if (!known) throw new Error(req.recipeId.startsWith('workflow:') ? 'That ComfyUI workflow was deleted — pick another model.' : req.recipeId.startsWith('freefield:') ? 'That Freefield app isn’t in this version of Freefield any more.' : `Unknown recipe ${req.recipeId}`)
  const kind = req.recipeId.startsWith('skill:') ? (workflowForRecipe(req.recipeId)?.wf.kind ?? 'image') : saved ? saved.kind : ff ? (ff.section === 'video' ? 'video' : ff.section === 'audio' ? 'audio' : 'image') : recipeById(req.recipeId)!.kind
  const count = Math.max(1, Math.min(8, req.batch ?? 1))
  const created: GenJob[] = []
  // Batch count with fixed seeds: each run takes the next seed (and the next variation seed), like A1111.
  const seedKeys = recipeById(req.recipeId)?.params.filter((p) => p.type === 'seed').map((p) => p.key) ?? ['seed']
  for (let i = 0; i < count; i++) {
    const params = { ...req.params }
    for (const key of seedKeys) {
      const base = req.params[key]
      if (typeof base === 'number' && base >= 0) params[key] = base + i
    }
    const job: GenJob = {
      id: nanoid(10), recipeId: req.recipeId, kind, params, status: 'queued', createdAt: Date.now(), outputs: [],
      label: req.label, projectId: req.projectId, origin: req.origin, characterIds: req.characterIds,
      ...(req.connectorId ? { pin: req.connectorId } : {}),
      ...(req.here ? { here: true } : {}),
      ...(req.then ? { then: req.then } : {})
    }
    publish(job, true)
    created.push(job)
  }
  if (req.free) {
    for (const j of created) unloading.add(j.id)
    void unloadModels(req.free).finally(() => {
      for (const j of created) unloading.delete(j.id)
      pump()
    })
  }
  pump()
  return created
}

/** Run a queued job on this PC's ComfyUI instead of the linked PC the GPU layout sends it to. */
export function runHere(id: string): void {
  const j = jobs.get(id)
  if (!j || j.status !== 'queued' || j.promptId) return
  update(id, { here: true, pin: undefined, waiting: undefined, missing: undefined })
  pump()
}

export function listJobs(): GenJob[] {
  return [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 300)
}

/** Earlier steps of chains still going: a failed follow-up hands their picture back, a clip names its keyframe. */
function chainSteps(): Set<string> {
  const keep = new Set<string>()
  for (const j of jobs.values()) {
    if (j.status !== 'queued' && j.status !== 'running') continue
    for (let p = j.prev, i = 0; p && i < 8; i++) {
      keep.add(p)
      p = jobs.get(p)?.prev
    }
  }
  return keep
}

/** Forget finished jobs (dismissed cards): gone from the list for good, not just until the next re-read. */
export function dismissJobs(ids: string[]): void {
  const keep = chainSteps()
  for (const id of ids) {
    const j = jobs.get(id) ?? db('jobs').get(id) ?? undefined
    if (!j || keep.has(id) || !(j.status === 'done' || j.status === 'error' || j.status === 'canceled')) continue
    jobs.delete(id)
    db('jobs').delete(id)
  }
}

export function clearFinished(): void {
  const keep = chainSteps()
  for (const j of [...jobs.values()]) {
    if (keep.has(j.id)) continue
    if (j.status === 'done' || j.status === 'error' || j.status === 'canceled') {
      jobs.delete(j.id)
      db('jobs').delete(j.id)
    }
  }
}

export function waitFor(id: string): Promise<GenJob> {
  const j = jobs.get(id)
  if (!j) return Promise.reject(new Error('Job not found'))
  if (j.status === 'done' || j.status === 'error' || j.status === 'canceled') return Promise.resolve(j)
  return new Promise((resolve) => waiters.set(id, [...(waiters.get(id) ?? []), resolve]))
}

export async function cancel(id: string): Promise<void> {
  const j = jobs.get(id)
  if (!j) return
  if (j.status === 'queued' && !j.promptId) {
    update(id, { status: 'canceled', finishedAt: Date.now(), waiting: undefined }, true)
    // Being handed to a ComfyUI right now: dispatch sees it was canceled, takes the prompt back and frees the slot.
    if (!dispatching.has(id)) {
      finishInflight(j)
      pump()
    }
    return
  }
  const inst = getInstances().find((i) => i.connector.id === j.connectorId)
  if (inst && j.promptId) {
    if (j.status === 'running') await inst.client.interrupt(j.promptId)
    else await inst.client.deleteQueued(j.promptId)
  }
  finishInflight(j)
  if (j.promptId) graphs.delete(j.promptId)
  update(id, { status: 'canceled', finishedAt: Date.now(), preview: undefined, phase: undefined }, true)
  pump()
}

/**
 * Cancel every render still queued or running for an origin (a production's shots and sheet views) and the jobs in
 * `also` (by id), with the follow-ups their chains already started.
 */
export async function cancelWhere(origin: { type: string; id: string }, also: string[] = []): Promise<number> {
  const extra = new Set(also)
  const live = (j: GenJob): boolean => j.status === 'queued' || j.status === 'running'
  const todo = new Set<string>()
  for (const root of jobs.values()) {
    if (!((root.origin?.type === origin.type && root.origin.id === origin.id) || extra.has(root.id))) continue
    let cur: GenJob | undefined = root
    for (let i = 0; i < 8 && cur; i++) {
      if (live(cur)) todo.add(cur.id)
      cur = cur.next ? jobs.get(cur.next) : undefined
    }
  }
  await Promise.all([...todo].map((id) => cancel(id).catch(() => {})))
  return todo.size
}

/** A job that's over (a late message from ComfyUI never brings a canceled one back). */
const over = (j: GenJob): boolean => j.status === 'canceled' || j.status === 'done' || j.status === 'error'

function eligible(inst: Instance, job: GenJob): boolean {
  if (!inst.online || !inst.connector.enabled) return false
  // "Run on this PC" (a linked PC lacked the files): any ComfyUI here, whatever the GPU layout says.
  if (job.here) return !inst.connector.node
  const roles = inst.connector.roles
  return !roles.length || roles.includes(job.kind)
}

function finishInflight(job: GenJob): void {
  if (job.connectorId) inflight.get(job.connectorId)?.delete(job.id)
  // a clip that may have borrowed GPUs: what the split measured, for the next clip's choice (`borrowingWins`)
  if (lending.has(job.id) && job.connectorId) {
    const inst = getInstances().find((i) => i.connector.id === job.connectorId)
    // its text encoder sat on the borrowed GPU: that ComfyUI lets go of it before the GPU goes back (its RAM cache keeps
    // the models for the next clip), so the borrowed GPU's own ComfyUI has its memory again
    if (ENCODER_SPLIT_RECIPES.has(job.recipeId)) {
      const id = job.id
      void unloadModels(job.connectorId).finally(() => {
        releaseLent(id)
        pump()
      })
      return
    }
    if (inst) void readSplit(inst)
  }
  releaseLent(job.id)
}

// ─── A clip on more than one GPU ────────────────────────────────────────────
// With Settings → GPUs → "Use every GPU for a clip" (`gpu.videoSplit`, on unless switched off) the ComfyUI that renders
// video also sees this PC's other GPUs (`managed.alsoGpus`), and a clip goes out with Stitch's split node
// (resources/comfy-nodes/stitch_split) when those GPUs' own ComfyUIs are idle. They're lent to it: no other job goes
// to them until it's over, and they let go of their models first. The node measures what's fastest on this PC — the
// GPUs together, or the fastest one alone — and keeps to it.

/** ComfyUI connector id → the job it's lent to. */
const lent = new Map<string, string>()
/** Job id → the ComfyUIs lent to it. */
const lending = new Map<string, string[]>()

const SPLIT_RECIPES = new Set(['h3-fast', 'h3-reference', H3_REF2VA_RECIPE])
export const SPLIT_NODE = 'StitchSplitGPUs'

/** Will this run use dense attention? The split node works on dense attention only (FastH3's and FastH3 Omni's sparse attention picks blocks over the whole sequence; H3 Reference has none). */
function denseRun(job: GenJob, inst: Instance): boolean {
  if (job.recipeId === H3_REF2VA_RECIPE) return true
  const q = resolveQuality(job.params.videoQuality, inst.vramTotal ? inst.vramTotal / 1024 ** 3 : undefined, inst.sharedMem)
  return q ? !H3_PRESETS[q].sparse : job.params.sparse === false
}

/**
 * Could this clip on `inst` borrow other GPUs at all (setting, recipe, dense attention, the node there)? Their ComfyUIs.
 * Big video models without Stitch's split (LTX-2, HunyuanVideo 1.5, Kandinsky 5, Wan — `ENCODER_SPLIT_RECIPES`) borrow
 * another GPU for their text encoder (ComfyUI's own `SelectCLIPDevice`), so the diffusion model has this GPU to itself.
 */
function splitCandidates(inst: Instance, job: GenJob): Instance[] | undefined {
  const encoder = ENCODER_SPLIT_RECIPES.has(job.recipeId)
  if (getSettings().gpu.videoSplit === 'off' || inst.connector.node || (!SPLIT_RECIPES.has(job.recipeId) && !encoder)) return undefined
  const also = inst.connector.managed?.alsoGpus ?? []
  if (!also.length) return undefined
  if (!encoder && (!(inst.models.__nodes ?? []).includes(SPLIT_NODE) || !denseRun(job, inst))) return undefined
  return getInstances().filter((i) => !i.connector.node && i.connector.managed?.cudaDevice !== undefined && also.includes(i.connector.managed.cudaDevice))
}

const partnerBusy = (i: Instance): boolean => (inflight.get(i.connector.id)?.size ?? 0) > 0 || lent.has(i.connector.id) || i.queueRemaining > 0

/** The other GPUs' ComfyUIs a clip about to go to `inst` can borrow — all of them idle — or undefined to run it on one GPU. */
function splitPartners(inst: Instance, job: GenJob): Instance[] | undefined {
  const partners = splitCandidates(inst, job)
  if (!partners) return undefined
  return partners.some((p) => partnerBusy(p) || (reserved.has(p.connector.id) && reserved.get(p.connector.id) !== job.id)) ? undefined : partners
}

// What the split measured on each ComfyUI that can borrow GPUs (`GET /stitch/split`, read after its clips): per job
// size, each way → seconds a step. When the fastest way here always borrows another GPU, a clip waits for that GPU's
// current job instead of starting alone on the slower card (`HOLD_MS` at most), and holds it (`reserved`).
const splitSeen = new Map<string, { gpus: string[]; measured: Record<string, Record<string, number>> }>()
/** ComfyUI connector id → the clip waiting to borrow it (no new job goes there meanwhile). */
const reserved = new Map<string, string>()
const holdSince = new Map<string, number>()
const HOLD_MS = 20 * 60_000

async function readSplit(inst: Instance): Promise<void> {
  try {
    const r = await fetch(`${inst.connector.url.replace(/\/+$/, '')}/stitch/split`, { signal: AbortSignal.timeout(3000) })
    if (!r.ok) return
    const j = (await r.json()) as { gpus?: string[]; measured?: Record<string, Record<string, number>> }
    if (j.gpus?.length) splitSeen.set(inst.connector.id, { gpus: j.gpus, measured: j.measured ?? {} })
  } catch {
    // not answering: keep what it said before
  }
}

/** On this ComfyUI, has the fastest way for every size measured used another GPU? */
function borrowingWins(inst: Instance): boolean {
  const st = splitSeen.get(inst.connector.id)
  if (!st) return false
  const bests = Object.values(st.measured).map((ways) => Object.entries(ways).sort((a, b) => a[1] - b[1])[0]?.[0])
  return bests.length > 0 && bests.every((w) => !!w && w !== st.gpus[0])
}

/** Hold the clip for its partners' current jobs to finish (and reserve them), when borrowing them wins here. */
function holdForPartners(inst: Instance, job: GenJob): boolean {
  const partners = splitCandidates(inst, job)
  if (!partners?.length || !borrowingWins(inst)) return false
  // never behind another clip (that could take long), never for long
  const since = holdSince.get(job.id) ?? Date.now()
  if (Date.now() - since > HOLD_MS) return false
  if (partners.some((p) => [...(inflight.get(p.connector.id) ?? [])].some((id) => jobs.get(id)?.kind === 'video'))) return false
  holdSince.set(job.id, since)
  for (const p of partners) if (!reserved.has(p.connector.id)) reserved.set(p.connector.id, job.id)
  return true
}

function releaseHold(jobId: string): void {
  holdSince.delete(jobId)
  for (const [c, j] of reserved) if (j === jobId) reserved.delete(c)
}

function releaseLent(jobId: string): void {
  releaseHold(jobId)
  const ids = lending.get(jobId)
  if (!ids) return
  lending.delete(jobId)
  for (const id of ids) if (lent.get(id) === jobId) lent.delete(id)
}

/** Is this ComfyUI lent to a clip right now? (Free GPU memory and the flows planner leave it alone meanwhile.) */
export function lentTo(connectorId: string): string | undefined {
  return lent.get(connectorId)
}

let pumping = false
export function pump(): void {
  if (pumping) return
  pumping = true
  try {
    // Jobs being handed to a ComfyUI right now (uploading inputs, no prompt id yet) are in `inflight`: never twice.
    const handing = new Set([...inflight.values()].flatMap((s) => [...s]))
    const queued = [...jobs.values()].filter((j) => j.status === 'queued' && !j.promptId && !handing.has(j.id) && !unloading.has(j.id)).sort((a, b) => a.createdAt - b.createdAt)
    for (const job of queued) {
      // Instances that lack the recipe's models only get the job when none has them — then ComfyUI's own
      // error explains what's missing. A linked PC's ComfyUI never does: the job waits and says which files
      // aren't there (cluster/models.ts offers to copy or download them, or to run it on this PC).
      // A model it picked that only a linked PC has: that PC's ComfyUI, whatever its GPU's role (the user chose its file).
      const there = pickedOn(job)
      const eligibleNow = there.length ? there.filter((i) => i.online) : getInstances().filter((i) => eligible(i, job))
      // Pinned by an automated flow (services/flows): that instance only, while it's online.
      const pool = job.pin && eligibleNow.some((i) => i.connector.id === job.pin) ? eligibleNow.filter((i) => i.connector.id === job.pin) : eligibleNow
      const withModels = pool.filter((i) => capable(i, job))
      // …and never to a ComfyUI here that lacks it: the job waits for that PC instead.
      const usable = withModels.length ? withModels : there.length ? [] : pool.filter((i) => !i.connector.node)
      // a ComfyUI rendering a clip on borrowed GPUs takes no second clip meanwhile: the next one borrows them too
      const splitting = (i: Instance): boolean => [...lending.keys()].some((id) => jobs.get(id)?.connectorId === i.connector.id)
      const candidates = usable
        .map((i) => ({ i, load: inflight.get(i.connector.id)?.size ?? 0 }))
        // lent (or held for a clip about to borrow it) to a clip on another ComfyUI: its GPU is busy with that
        .filter((c) => c.load < MAX_INFLIGHT && !lent.has(c.i.connector.id) && !(reserved.has(c.i.connector.id) && reserved.get(c.i.connector.id) !== job.id))
        .filter((c) => !(splitCandidates(c.i, job) && splitting(c.i)))
        .sort((a, b) => a.load - b.load || (b.i.vramFree ?? 0) - (a.i.vramFree ?? 0))
      const target = candidates[0]?.i
      if (!target) {
        // Say why it waits: a linked PC lacks its files, no ComfyUI that can run it is online, or they're all busy.
        const lacking = !usable.length ? pool.find((i) => i.connector.node) : undefined
        const recipe = lacking ? recipeById(job.recipeId) : undefined
        const missing =
          lacking && recipe
            ? { connectorId: lacking.connector.id, files: [...recipeUnmet(recipe, lacking.models).map((q) => q.name ?? q.label), ...jobFiles(job).filter((f) => !listed(lacking.models, f.folder, f.name)).map((f) => f.name.split('/').pop()!)] }
            : undefined
        const waiting = missing ? 'models' : eligibleNow.length ? 'busy' : 'comfy'
        const phase = there.length && !eligibleNow.length ? `Waiting for ${there[0].connector.name} — the model you picked is on that PC` : undefined
        if (job.waiting !== waiting || JSON.stringify(job.missing) !== JSON.stringify(missing) || (phase && job.phase !== phase)) update(job.id, { waiting, missing, ...(phase ? { phase } : {}) })
        continue
      }
      const set = inflight.get(target.connector.id) ?? new Set()
      set.add(job.id)
      inflight.set(target.connector.id, set)
      const partners = splitPartners(target, job)
      if (!partners && holdForPartners(target, job)) {
        if (job.waiting !== 'busy') update(job.id, { waiting: 'busy', phase: 'Waiting for the other GPU — it renders clips faster here' })
        continue
      }
      job.connectorId = target.connector.id
      if (partners) {
        lending.set(job.id, partners.map((p) => p.connector.id))
        for (const p of partners) lent.set(p.connector.id, job.id)
      }
      void dispatch(job, target)
    }
  } finally {
    pumping = false
  }
}

async function resolveMedia(inst: Instance, value: unknown, jobId: string): Promise<string | undefined> {
  if (typeof value !== 'string' || !value) return undefined
  let path = value
  if (!isAbsolute(value)) {
    const asset = db('assets').get(value)
    if (!asset) return value // already a ComfyUI input name
    path = asset.path
  }
  if (!existsSync(path)) throw new Error(`Input file missing: ${path}`)
  const key = `${inst.connector.id}|${path}|${statSync(path).mtimeMs}`
  const namesOf = (): Map<string, { key: string; size: number; sha1: string; users: Set<string> }> => {
    let m = uploads.get(inst.connector.id)
    if (!m) uploads.set(inst.connector.id, (m = new Map()))
    return m
  }
  const cached = uploadCache.get(key)
  const known = cached ? namesOf().get(cached) : undefined
  if (cached && known) {
    known.users.add(jobId)
    return cached
  }
  const bytes = readFileSync(path)
  const name = await inst.client.upload(path)
  uploadCache.set(key, name)
  // Looked up after the upload: other jobs may have come and gone meanwhile.
  const u = namesOf().get(name)
  if (u) u.users.add(jobId)
  else namesOf().set(name, { key, size: bytes.length, sha1: sha1Of(bytes), users: new Set([jobId]) })
  return name
}

async function buildGraph(job: GenJob, inst: Instance): Promise<Record<string, { class_type: string; inputs: Record<string, unknown> }>> {
  if (job.recipeId.startsWith('skill:')) {
    const skill = workflowForRecipe(job.recipeId)?.wf
    if (!skill) throw new Error('Skill not found')
    const graph = JSON.parse(JSON.stringify(skill.graph)) as typeof skill.graph
    for (const b of skill.bindings) {
      let v = job.params[b.key] ?? b.default
      if (v === undefined) continue
      if (b.type === 'image' || b.type === 'audio' || b.type === 'video') v = await resolveMedia(inst, v, job.id)
      if (b.type === 'seed' && (typeof v !== 'number' || v < 0)) v = Math.floor(Math.random() * 2 ** 48)
      if (graph[b.node]) graph[b.node].inputs[b.input] = v
    }
    return graph
  }
  const saved = savedWorkflow(job.recipeId)
  if (saved) return savedGraph(job, inst, saved)
  const ff = freefieldApp(job.recipeId)
  if (ff) {
    const { graph, seeds } = await freefieldGraph(ff, job.params, (v) => resolveMedia(inst, v, job.id), inst.models)
    if (Object.keys(seeds).length) update(job.id, { seeds }, true)
    return graph
  }
  const recipe = recipeById(job.recipeId)!
  const params: Record<string, unknown> = { ...job.params }
  // A story page's coloured layout (`@shared/manga`): drawn now and handed to the editor as its first picture.
  if (params.komaLayout && recipe.params.some((p) => p.key === 'images')) {
    const layout = params.komaLayout as KomaLayout
    const rest = Array.isArray(params.images) ? (params.images as unknown[]) : []
    params.images = [await komaFile(layout), ...rest]
    params.imagesSizes = [[layout.width, layout.height], ...rest.map((x) => {
      const a = typeof x === 'string' ? db('assets').get(x) : undefined
      return a?.width && a?.height ? [a.width, a.height] : null
    })]
  }
  delete params.komaLayout
  // The GPU it renders on: quality presets ("Auto") and the lip-sync pass's chunks are sized for it.
  if (inst.vramTotal && params.gpuVramGb === undefined) params.gpuVramGb = Math.round((inst.vramTotal / 1024 ** 3) * 10) / 10
  if (inst.sharedMem && params.gpuShared === undefined) params.gpuShared = true
  // Other GPUs lent to it (splitPartners): the recipe adds Stitch's split node.
  params.splitGpus = lending.has(job.id)
  // Image, music and 3D recipes: pick random seeds here and remember them, so a result can be reproduced ("reuse seed").
  if (recipe.kind === 'image' || recipe.kind === 'audio' || recipe.kind === '3d') {
    const seeds: Record<string, number> = {}
    for (const spec of recipe.params) {
      if (spec.type !== 'seed') continue
      const v = params[spec.key] ?? spec.default
      seeds[spec.key] = typeof v === 'number' && v >= 0 ? Math.floor(v) : Math.floor(Math.random() * 2 ** 48)
      params[spec.key] = seeds[spec.key]
    }
    if (Object.keys(seeds).length) update(job.id, { seeds }, true)
  }
  for (const spec of recipe.params) {
    const v = params[spec.key]
    // Audio inputs bring their length (music recipes size extends and covers by it).
    if (spec.type === 'audio' && typeof v === 'string' && v && !isAbsolute(v) && params[`${spec.key}Seconds`] === undefined) {
      const seconds = db('assets').get(v)?.duration
      if (seconds) params[`${spec.key}Seconds`] = seconds
    }
    // Clips bring their length, frame rate and size (a video edit keeps all three).
    if (spec.type === 'video' && typeof v === 'string' && v && params[`${spec.key}Info`] === undefined) {
      const path = mediaPath(v)
      const probe = path ? await probeMedia(path).catch(() => undefined) : undefined
      if (probe?.hasVideo) {
        const info = { seconds: probe.duration, fps: probe.fps, width: probe.width, height: probe.height, sound: probe.hasAudio }
        params[`${spec.key}Info`] = info
        // kept on the job too: how long the edit took per unit of work is this PC's measure for the next estimate
        const cur = jobs.get(job.id)
        if (cur) update(job.id, { params: { ...cur.params, [`${spec.key}Info`]: info } }, true)
      }
    }
    if (spec.type === 'image' || spec.type === 'mask' || spec.type === 'audio' || spec.type === 'video' || spec.type === 'file3d') params[spec.key] = await resolveMedia(inst, v, job.id)
    if (spec.type === 'images' || spec.type === 'audios') {
      const arr = Array.isArray(v) ? v : v ? [v] : []
      // Pictures bring their pixel size (an editor's layout boxes are drawn on the first one).
      if (spec.type === 'images' && params[`${spec.key}Sizes`] === undefined) {
        params[`${spec.key}Sizes`] = arr.map((x) => {
          const a = typeof x === 'string' ? db('assets').get(x) : undefined
          return a?.width && a?.height ? [a.width, a.height] : null
        })
      }
      const outArr: string[] = []
      for (const x of arr) {
        const r = await resolveMedia(inst, x, job.id)
        if (r) outArr.push(r)
      }
      params[spec.key] = outArr
    }
  }
  // Picture / sound / clip tags (`@image1`…) in the words of the model that runs (`@shared/ref-tags`); legacy wording passes.
  if (recipe.refs && typeof params.prompt === 'string' && params.prompt) params.prompt = await promptForModel(recipe, job, params)
  // Layout boxes' words carry tags too ("the jacket from @image2").
  if (recipe.refs && Array.isArray(params.boxes)) {
    params.boxes = await Promise.all(
      (params.boxes as unknown[]).map(async (b) => {
        const box = b as { desc?: unknown } | null
        return box && typeof box.desc === 'string' && box.desc.includes('@') ? { ...box, desc: await promptForModel(recipe, job, { ...params, prompt: box.desc }) } : b
      })
    )
  }
  await refreshModels(inst)
  localizeFiles(recipe, params, inst.models)
  return recipe.build(params, inst.models).nodes
}

/** A saved ComfyUI workflow with the job's params written in: its pictures / sounds uploaded, tags in its model's words. */
async function savedGraph(job: GenJob, inst: Instance, doc: NonNullable<ReturnType<typeof savedWorkflow>>): Promise<Record<string, { class_type: string; inputs: Record<string, unknown> }>> {
  const params: Record<string, unknown> = { ...job.params }
  const media = new Set(doc.bindings.filter((b) => ['image', 'images', 'audio', 'audios', 'video'].includes(b.type)).map((b) => b.key))
  for (const key of media) {
    const v = params[key]
    if (Array.isArray(v)) {
      const out: string[] = []
      for (const x of v) {
        const r = await resolveMedia(inst, x, job.id)
        if (r) out.push(r)
      }
      params[key] = out
    } else if (v) params[key] = await resolveMedia(inst, v, job.id)
  }
  if (typeof params.prompt === 'string' && params.prompt) {
    const len = (v: unknown): number => (Array.isArray(v) ? v.filter(Boolean).length : v ? 1 : 0)
    const counts: RefCounts = { images: len(params.images) + len(params.firstFrame) + len(params.lastFrame) + len(params.initImage), audios: len(params.audios), videos: params.refVideo ? 1 : 0, videoAudio: false }
    params.prompt = translateRefTags(params.prompt, doc.refSyntax ?? 'none', counts).text
  }
  const { graph, seeds } = workflowGraph(doc, params)
  if (Object.keys(seeds).length) update(job.id, { seeds }, true)
  return graph
}

/** The local file of a media param (an asset id, or a path). */
function mediaPath(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v) return undefined
  return db('assets').get(v)?.path ?? (isAbsolute(v) ? v : undefined)
}

/**
 * A job's prompt with its reference tags in its model's words, counted against the inputs it really has. H3's reference
 * clip brings an <Audio> of its own only when it has sound (ComfyUI labels none for a silent clip), so voices after it
 * shift only then — also for older prompts that numbered them from <Audio 2>.
 */
async function promptForModel(recipe: RecipeDef, job: GenJob, params: Record<string, unknown>): Promise<string> {
  const syntax = recipe.refs!.syntax
  const len = (v: unknown): number => (Array.isArray(v) ? v.filter(Boolean).length : v ? 1 : 0)
  const cap = (key: string, n: number): number => Math.min(n, recipe.params.find((p) => p.key === key)?.maxItems ?? n)
  let videoAudio: boolean | undefined
  if (syntax === 'h3' && params.refVideo) {
    const path = mediaPath(job.params.refVideo)
    videoAudio = path ? await hasSoundtrack(path) : undefined
  }
  const counts: RefCounts = {
    images: syntax === 'h3-frames' ? (params.firstFrame ? 1 : 0) + (params.lastFrame ? 1 : 0) : cap('images', len(params.images)),
    audios: cap('audios', len(params.audios)),
    videos: params.refVideo ? 1 : 0,
    // Unknown: as it always was (the clip's sound is labelled).
    videoAudio: params.refVideo ? videoAudio !== false : false
  }
  let text = String(params.prompt)
  // A silent reference clip: older prompts counted its soundtrack as <Audio 1>; the voices are one lower.
  if (syntax === 'h3' && videoAudio === false) text = text.replace(/<Audio (\d+)>/g, (m, n: string) => (Number(n) >= 2 ? `<Audio ${Number(n) - 1}>` : m))
  const out = translateRefTags(text, syntax, counts)
  if (out.unmatched.length) console.warn(`[comfy] ${job.id}: ${out.unmatched.map((t) => t.raw).join(', ')} had nothing to point at — left out`)
  return out.text
}

/** Jobs being handed to a ComfyUI (uploading inputs, queueing the prompt): a cancel then is finished by `dispatch`. */
const dispatching = new Set<string>()

async function dispatch(job: GenJob, inst: Instance): Promise<void> {
  dispatching.add(job.id)
  // Canceled meanwhile: its slot is freed and nothing more is sent.
  const canceled = (): boolean => jobs.get(job.id)?.status === 'canceled'
  const giveUp = (): void => {
    finishInflight(job)
    pump()
  }
  try {
    update(job.id, { connectorId: inst.connector.id, waiting: undefined, missing: undefined })
    const graph = await buildGraph(job, inst)
    if (canceled()) return giveUp()
    const isVideo = recipeById(job.recipeId)?.kind === 'video'
    const borrowed = lending.get(job.id)
    if (borrowed?.length) {
      // the GPUs it borrows let go of their models first (kept in their RAM cache for their next job)
      update(job.id, { phase: ENCODER_SPLIT_RECIPES.has(job.recipeId) ? 'Moving the text encoder to the other GPU…' : borrowed.length > 1 ? 'Borrowing the other GPUs…' : 'Borrowing the other GPU…' })
      await Promise.all(borrowed.map((id) => unloadModels(id)))
      // an engine that fills a GPU (Strata) lets go of the borrowed ones too
      for (const id of borrowed) {
        const p = getInstances().find((i) => i.connector.id === id)
        if (p && beforeRender) await beforeRender(p, (text) => update(job.id, { phase: text }), isVideo).catch((err: unknown) => console.warn('[comfy] making room on the borrowed GPU:', err instanceof Error ? err.message : err))
      }
      if (canceled()) return giveUp()
    }
    if (beforeRender && !inst.connector.node) {
      await beforeRender(inst, (text) => update(job.id, { phase: text }), isVideo).catch((err: unknown) => console.warn('[comfy] making room before the render:', err instanceof Error ? err.message : err))
      if (canceled()) return giveUp()
    }
    // Pictures and sounds render into ComfyUI's temp folder, never its outputs: they stay only in Stitch.
    const temps = keepInApp(graph)
    const promptId = await inst.client.queuePrompt(graph)
    if (canceled()) {
      // Too late to not send it: take it back (or stop it, if ComfyUI already started on it).
      await inst.client.deleteQueued(promptId).catch(() => {})
      await inst.client.interrupt(promptId).catch(() => {})
      return giveUp()
    }
    graphs.set(promptId, Object.fromEntries(Object.entries(graph).map(([id, n]) => [id, { type: n.class_type, title: (n as { _meta?: { title?: string } })._meta?.title }])))
    update(job.id, { promptId, ...(temps.length ? { temps } : {}) }, true)
  } catch (err) {
    finishInflight(job)
    if (!canceled()) update(job.id, { status: 'error', error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() }, true)
    pump()
  } finally {
    dispatching.delete(job.id)
  }
}

/**
 * A request's ComfyUI graph as it would be sent, without queueing it (the Director's "Open in ComfyUI"): built for a
 * ComfyUI that can run it — the one asked for, else this PC's that has its files — with its pictures and sounds uploaded
 * so it runs from the canvas as it is. Outputs are left as Save nodes: canvas runs land in the library on their own.
 */
export async function graphFor(req: GenRequest, connectorId?: string): Promise<{ graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>; connectorId: string }> {
  const job: GenJob = { id: `canvas-${Date.now().toString(36)}`, recipeId: req.recipeId, kind: recipeById(req.recipeId)?.kind ?? 'image', params: { ...req.params }, status: 'queued', outputs: [], createdAt: Date.now() }
  const online = getInstances().filter((i) => i.online)
  const inst = (connectorId ? online.find((i) => i.connector.id === connectorId) : undefined) ?? online.filter((i) => !i.connector.node).find((i) => capable(i, job)) ?? online.find((i) => capable(i, job)) ?? online[0]
  if (!inst) throw new Error('No ComfyUI is running — start one first.')
  return { graph: await buildGraph(job, inst), connectorId: inst.connector.id }
}

function jobByPrompt(promptId: string | undefined | null): GenJob | undefined {
  if (!promptId) return undefined
  for (const j of jobs.values()) if (j.promptId === promptId) return j
  return undefined
}

// ─── What ComfyUI is doing ───────────────────────────────────────────────────

/** promptId → its nodes (class + title), to say what's running. Lost on restart: re-attached jobs just say "Running". */
const graphs = new Map<string, Record<string, { type: string; title?: string }>>()

const PHASES: [RegExp, string][] = [
  [/Loader|^Load(Checkpoint|Lora)/, 'Loading models…'],
  [/KSampler|SamplerCustom/, 'Sampling'],
  [/LatentUpscale|UpscaleWithModel/, 'Upscaling…'],
  [/VAEDecode/, 'Decoding…'],
  [/^Save|CreateVideo/, 'Saving…'],
  [/TextEncode|CLIPSetLastLayer|FluxGuidance|ReferenceLatent|Conditioning|AddGuide|ToVideo/, 'Reading the prompt…'],
  [/AddNoise|^Latent(Multiply|Add|Subtract)|EmptyImage/, 'Mixing the variation seed…'],
  [/Cache|Attention|SigmaShift|ModelSampling/, 'Preparing the model…'],
  [/^Load|Image|VAEEncode|Mask|Latent|Guider|Scheduler|Sigmas|Noise$/, 'Preparing…']
]

/** A short label for the node ComfyUI reports executing: its title (e.g. "Hires. fix") for samplers, else what that kind of node does. */
function phaseOf(promptId: string, node: string | undefined): string | undefined {
  const n = node ? graphs.get(promptId)?.[node] : undefined
  if (!n) return undefined
  const label = PHASES.find(([re]) => re.test(n.type))?.[1]
  if (label === 'Sampling' && n.title) return n.title
  return label ?? 'Working…'
}

/** Wire an instance's websocket into the job tracker. */
export function attachInstance(inst: Instance): void {
  inst.client.on('message', (msg: { type: string; data: Record<string, unknown> }) => {
    const d = msg.data ?? {}
    const job = jobByPrompt(d.prompt_id as string | undefined)
    switch (msg.type) {
      case 'status': {
        const q = (d.status as { exec_info?: { queue_remaining?: number } } | undefined)?.exec_info?.queue_remaining
        if (typeof q === 'number') inst.queueRemaining = q
        break
      }
      case 'execution_start':
        if (job && !over(job)) update(job.id, { status: 'running', startedAt: Date.now(), phase: undefined, waiting: undefined }, true)
        break
      case 'executing': {
        // The node ComfyUI works on now (null = the prompt is done). Steps belong to one node, so they reset.
        if (!job || !d.node || over(job)) break
        const phase = phaseOf(job.promptId!, String(d.node))
        if (phase !== job.phase || job.status !== 'running' || job.progress) update(job.id, { status: 'running', phase, progress: undefined })
        break
      }
      case 'progress':
        if (job && !over(job)) {
          const node = d.node as string | undefined
          update(job.id, { status: 'running', progress: { value: Number(d.value), max: Number(d.max), node }, phase: phaseOf(job.promptId!, node) ?? job.phase })
        }
        break
      case 'execution_success':
        if (job && job.status !== 'canceled') void finalize(job, inst)
        else if (job) settleEnded(job)
        break
      case 'execution_error':
        if (job && over(job)) settleEnded(job)
        else if (job) {
          finishInflight(job)
          graphs.delete(job.promptId!)
          const msgText = `${d.node_type ?? 'Node'}: ${String(d.exception_message ?? 'failed').trim()}`
          update(job.id, { status: 'error', error: msgText, finishedAt: Date.now(), preview: undefined, phase: undefined }, true)
          pump()
        }
        break
      case 'execution_interrupted':
        if (job && over(job)) settleEnded(job)
        else if (job) {
          finishInflight(job)
          graphs.delete(job.promptId!)
          update(job.id, { status: 'canceled', finishedAt: Date.now(), preview: undefined, phase: undefined }, true)
          pump()
        }
        break
    }
  })
  inst.client.on('preview', (promptId: string | null, dataUrl: string) => {
    // Previews of someone else's prompt on a shared ComfyUI never land on our cards; unlabelled ones go to our running job.
    const job = promptId ? jobByPrompt(promptId) : [...jobs.values()].find((j) => j.connectorId === inst.connector.id && j.status === 'running')
    if (job && !over(job)) update(job.id, { preview: dataUrl })
  })
  inst.client.on('open', () => {
    void refreshModels(inst, true)
    pump()
  })
}

/** ComfyUI's last word on a job that's already over here (canceled…): its slot is free, its status stays. */
function settleEnded(job: GenJob): void {
  finishInflight(job)
  if (job.promptId) graphs.delete(job.promptId)
  pump()
}

/**
 * An instance went away: jobs it hadn't accepted yet fail so the UI doesn't hang. Jobs it accepted may still finish
 * (a slow or briefly lost link): they keep their slot and are closed out by `reconcile` once it has been offline past
 * the grace, or found in neither its queue nor its history.
 */
export function instanceLost(inst: Instance): void {
  const kept = new Set<string>()
  for (const id of inflight.get(inst.connector.id) ?? []) {
    const j = jobs.get(id)
    if (!j || (j.status !== 'queued' && j.status !== 'running')) continue
    if (j.promptId) kept.add(id)
    else fail(j, `${inst.connector.name} disconnected`)
  }
  if (kept.size) inflight.set(inst.connector.id, kept)
  else inflight.delete(inst.connector.id)
  // Jobs still waiting now wait for a ComfyUI again — say so.
  pump()
}

const finalizing = new Set<string>()

async function finalize(job: GenJob, inst: Instance): Promise<void> {
  // Websocket success and the orphan poller can both land here; a canceled job stays canceled (nothing follows it).
  const was = jobs.get(job.id)?.status
  if (finalizing.has(job.id) || was === 'done' || was === 'canceled') return
  // Closed out as failed, and finished after all: a follow-up's draft already went to the origin (`fallBack`).
  const delivered = was === 'error' && !!job.prev
  finalizing.add(job.id)
  orphans.delete(job.id)
  try {
    // ComfyUI says "execution_success" a moment before it writes the prompt into its history (0.42: read 3 ms after,
    // the entry wasn't there and a finished render was failed as "no files") — so it's asked again for a few seconds.
    let entry = (await inst.client.history(job.promptId!))[job.promptId!]
    for (let i = 0; i < 20 && !Object.keys(entry?.outputs ?? {}).length; i++) {
      await new Promise((r) => setTimeout(r, 250))
      entry = (await inst.client.history(job.promptId!))[job.promptId!]
    }
    const files: OutputFile[] = []
    // Saved outputs, and the temp files of the saves pointed there (not previews a graph shows along the way).
    const temps = new Set(jobs.get(job.id)?.temps ?? job.temps ?? [])
    for (const [nodeId, nodeOut] of Object.entries(entry?.outputs ?? {})) {
      for (const key of ['images', 'gifs', 'videos', 'audio', 'video', '3d']) {
        const arr = nodeOut[key]
        if (Array.isArray(arr)) for (const f of arr as OutputFile[]) if (f?.filename && (f.type === 'output' || (f.type === 'temp' && temps.has(nodeId)))) files.push(f)
      }
    }
    const recipe = recipeById(job.recipeId)
    const skill = workflowForRecipe(job.recipeId)?.skill
    const assets: Asset[] = []
    for (const f of files) {
      const kind = kindForPath(f.filename)
      if (!kind) continue
      const bytes = await inst.client.download(f)
      const prompt = typeof job.params.prompt === 'string' ? job.params.prompt : undefined
      // The seeds actually used, not "random".
      const seeds = jobs.get(job.id)?.seeds ?? job.seeds
      const cleanParams = { ...Object.fromEntries(Object.entries(job.params).filter(([, v]) => typeof v !== 'string' || v.length < 2000)), ...seeds }
      // A clip lip-synced to the vocals alone gets the whole song back as its sound (`params.soundtrack`).
      const data = kind === 'video' && job.params.soundtrack ? await withSoundtrack(bytes, extname(f.filename), job.params.soundtrack) : bytes
      const saved = await saveBytes(data, kind, extname(f.filename), {
        name: job.label ?? recipe?.name ?? skill?.name ?? savedWorkflow(job.recipeId)?.name ?? freefieldApp(job.recipeId)?.name ?? 'generation',
        source: 'generated', prompt, recipeId: job.recipeId, params: cleanParams,
        projectId: job.projectId, origin: job.origin, characterIds: job.characterIds
      })
      // What it is, in words — text models get it with the picture (`@shared/asset-describe`).
      const description = describeRender({ ...saved, recipeName: recipe?.name ?? skill?.name ?? savedWorkflow(job.recipeId)?.name ?? (freefieldApp(job.recipeId) ? `Freefield’s ${freefieldApp(job.recipeId)!.name}` : undefined) })
      // Renders stay only in Stitch: ComfyUI's copy (same bytes) goes now; one that can't yet goes with the asset.
      const ref = copyRef(f, bytes)
      const left = ref ? await dropCopy(ref, { node: inst.connector.node?.node, argv: inst.argv }).catch(() => undefined) : undefined
      assets.push(left || description ? db('assets').put({ ...saved, ...(description ? { description } : {}), ...(left ? { comfyCopy: left } : {}) }) : saved)
    }
    finishInflight(job)
    if (!assets.length) throw new Error('ComfyUI finished but produced no files')
    // Canceled while its files came in: they stay in the library, but nothing follows it and it stays canceled.
    if (jobs.get(job.id)?.status === 'canceled') {
      pump()
      return
    }
    // A step of a chain: its follow-up starts on the picture (before this one reads as done, so waiters see `next`).
    let next: GenJob | undefined
    const current = jobs.get(job.id) ?? job
    if (current.then) {
      try {
        next = followUp(current, assets)
      } catch (err) {
        console.warn('[comfy] follow-up render could not start', err)
      }
    }
    const done = update(job.id, { status: 'done', outputs: assets.map((a) => a.id), finishedAt: Date.now(), preview: undefined, progress: undefined, phase: undefined, error: undefined, ...(next ? { next: next.id } : {}) }, true)
    // Only the last render of a chain goes to its origin (and only once).
    if (done && !next && !delivered) runHooks(done, assets)
    // Words a lettering model drew, read back (in the background): story bubbles left to it when they're right.
    if (done && !next) checkRenderLettering(done, assets)
  } catch (err) {
    finishInflight(job)
    update(job.id, { status: 'error', error: err instanceof Error ? err.message : String(err), finishedAt: Date.now(), preview: undefined, phase: undefined }, true)
  } finally {
    finalizing.delete(job.id)
    if (job.promptId) graphs.delete(job.promptId)
  }
  pump()
}

/** The picture the nearest render before this one in its chain made (a clip's keyframe), skipping renders that made a video. */
function pictureBefore(job: GenJob): string | undefined {
  let id = job.prev
  for (let i = 0; i < 6 && id; i++) {
    const prev = jobs.get(id) ?? db('jobs').get(id)
    if (!prev) return undefined
    const pic = prev.outputs.find((x) => db('assets').get(x)?.kind === 'image')
    if (pic) return pic
    if (prev.outputs.some((x) => db('assets').get(x)?.kind !== 'video')) return prev.outputs[0]
    id = prev.prev
  }
  return undefined
}

/** Attach results to whatever asked for them, even if that screen is closed. */
/** Hooks other services register for their origin (`onOriginDone`: the mind's own pictures). */
const originHooks = new Map<string, (job: GenJob, assets: Asset[]) => void>()
export function onOriginDone(type: string, fn: (job: GenJob, assets: Asset[]) => void): void {
  originHooks.set(type, fn)
}

/** A chain's first job: what its origin keeps (a render that went on in a follow-up finishes as another job). */
function chainRoot(job: GenJob): string {
  let cur = job
  const seen = new Set<string>([cur.id])
  while (cur.prev && !seen.has(cur.prev)) {
    const p = jobs.get(cur.prev) ?? db('jobs').get(cur.prev)
    if (!p) return cur.prev
    seen.add(p.id)
    cur = p
  }
  return cur.id
}

function runHooks(job: GenJob, assets: Asset[]): void {
  // A continuation of a clip (Extend): the two joined into the longer video, added to the job's results. On a canvas
  // node the joined video is what lands (else the continuation, when joining fails).
  if (job.params.extendOf && assets.some((a) => a.kind === 'video')) {
    void extendJobDone(job, assets)
      .then((joined) => {
        const cur = joined && jobs.get(job.id)
        if (cur && joined) update(job.id, { outputs: [...cur.outputs, joined.id] }, true)
        if (job.origin?.type === 'canvas') canvasJobDone(job, joined ? [joined] : assets, chainRoot(job))
      })
      .catch((err) => {
        console.warn('[jobs] joining an extended clip', err)
        if (job.origin?.type === 'canvas') canvasJobDone(job, assets, chainRoot(job))
      })
    if (job.origin?.type === 'canvas') return
  }
  const o = job.origin
  if (!o || !assets.length) return
  if (o.type === 'canvas') {
    canvasJobDone(job, assets, chainRoot(job))
    return
  }
  const hook = originHooks.get(o.type)
  if (hook) {
    try {
      hook(job, assets)
    } catch (err) {
      console.warn('[jobs] origin hook', o.type, err)
    }
    return
  }
  if (o.type === 'music') {
    musicJobDone(job, assets)
    return
  }
  if (o.type === 'production') {
    // A clip's keyframe is the picture of the render before it in the chain — past a pass over the clip itself (the lip
    // sync: the job before it made a video).
    productionJobDone(job, assets, pictureBefore(job))
    return
  }
  if (o.type === 'scene') {
    sceneJobDone(job, assets)
    return
  }
  if (o.type === 'character' && o.sub) {
    const c = db('characters').get(o.id)
    if (c) {
      const sheet = { ...c.sheet, [o.sub]: assets[0].id } as Character['sheet']
      db('characters').put({ ...c, sheet, updatedAt: Date.now() })
    }
  }
  // Story covers (scenario or adventure): the first image becomes the cover.
  if ((o.type === 'scenario' || o.type === 'adventure') && o.sub === 'cover') {
    const cover = assets.find((x) => x.kind === 'image') ?? assets[0]
    if (o.type === 'scenario') {
      const s = db('scenarios').get(o.id)
      if (s) db('scenarios').put({ ...s, coverAssetId: cover.id, updatedAt: Date.now() })
    } else {
      const adv = db('adventures').get(o.id)
      if (adv) db('adventures').put({ ...adv, coverAssetId: cover.id, updatedAt: Date.now() })
    }
    return
  }
  // A panel of a story page made panel by panel: the page goes to the turn once every panel is in (`page-jobs.ts`).
  if (o.type === 'adventure' && o.sub?.startsWith('page:')) {
    pageJobDone(job, assets)
    return
  }
  // A page drawn in one render: checked against its layout first (`page-jobs.ts layoutPageDone`).
  if (o.type === 'adventure' && o.sub && job.params.storyKoma) {
    void layoutPageDone(job, assets)
    return
  }
  if (o.type === 'adventure' && o.sub) attachToTurn(o.id, o.sub, assets)
}

/**
 * Story media onto its turn (a still / page as a See, a clip as an Animate). A regenerated one (`params.storyReplaces`)
 * takes the place of the picture it was made again from, and that one goes to the Trash.
 */
function attachToTurn(advId: string, actionId: string, assets: Asset[]): void {
  const adv = db('adventures').get(advId)
  if (!adv) return
  const replaced: string[] = []
  const actions = adv.actions.map((a) => {
    if (a.id !== actionId) return a
    const media = [...(a.media ?? [])]
    for (const x of assets) {
      const entry = { assetId: x.id, kind: x.kind, role: (x.kind === 'video' ? 'animate' : 'see') as 'animate' | 'see' }
      if (media.some((m) => m.assetId === x.id)) continue
      const old = typeof x.params?.storyReplaces === 'string' ? x.params.storyReplaces : undefined
      const at = old ? media.findIndex((m) => m.assetId === old) : -1
      if (at >= 0) {
        media[at] = entry
        if (!replaced.includes(old!)) replaced.push(old!)
      } else media.push(entry)
    }
    return { ...a, media }
  })
  db('adventures').put({ ...adv, actions, updatedAt: Date.now() })
  // once nothing on the turn points at it (anything else that still uses it keeps it, hidden, until it doesn't)
  if (replaced.length) trashAssets(replaced, { by: 'user', reason: 'Regenerated' })
}
