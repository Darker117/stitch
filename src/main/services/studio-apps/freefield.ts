// Freefield's apps as Stitch recipes (`freefield:<app>`): each of its ~120 apps is a manifest (inputs, where each binds
// in its ComfyUI workflow, its models) and an API-format workflow — so Stitch's own Generate page, Gen Space, the
// Director and the agents run them through Stitch's queue like any built-in model, and their results land in the
// library. The manifests come from the Freefield on this PC (its code once set up, kept current by its updates), else
// from the copy the installer carries (resources/studio-apps/freefield-apps.json). Inputs are filled exactly as
// Freefield's own runner fills them (server/runner.ts applyInputs): defaults, templates with {placeholders}, a
// select option's `sets`, presets, multiple selects joined with their prefix / join / suffix. No ComfyUI imports here:
// the job queue imports this module.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ParamSpec, RecipeInfo } from '@shared/types'
import { variantFor } from '@shared/model-variants'
import { appCode, bundleRoot, installedApp, nodesDir } from './paths'

type Bind = { node: string; field: string; template?: string }
type SetField = { node: string; field: string; value: unknown }
type Option = { value: unknown; label: string; sets?: SetField[] }
interface FfInput {
  id: string
  type: 'text' | 'textarea' | 'number' | 'slider' | 'select' | 'toggle' | 'seed' | 'image' | 'video' | 'audio'
  label: string
  help?: string
  default?: unknown
  required?: boolean
  min?: number
  max?: number
  step?: number
  options?: Option[]
  multiple?: { max?: number; join?: string; prefix?: string; suffix?: string }
  paint?: string
  bind?: Bind[]
}
type Graph = Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } }>
export interface FfApp {
  id: string
  name: string
  section: 'image' | 'video' | 'audio' | 'utility'
  summary?: string
  higgsfield_feature?: string
  pack: string
  status: 'draft' | 'ready'
  inputs: FfInput[]
  presets?: { id: string; label: string; sets: SetField[] }[]
  outputs: { node: string; type: 'image' | 'video' | 'audio' }[]
  models: { file: string; dir: string; optional?: boolean }[]
  vram?: { peak_gb?: number | null }
  graph: Graph
}

let memo: { key: string; apps: FfApp[] } | undefined

/** Freefield's apps: from its code on this PC, else the installer's copy of the manifests. */
export function freefieldApps(): FfApp[] {
  const code = installedApp('freefield') ? appCode('freefield') : undefined
  const bundled = bundleRoot() ? join(bundleRoot()!, 'freefield-apps.json') : undefined
  const src = code && existsSync(join(code, 'apps')) ? join(code, 'apps') : bundled && existsSync(bundled) ? bundled : undefined
  if (!src) return []
  let key = src
  try {
    key += `|${statSync(src).mtimeMs}`
  } catch {
    return []
  }
  if (memo?.key === key) return memo.apps
  let apps: FfApp[] = []
  try {
    apps = src.endsWith('.json') ? (JSON.parse(readFileSync(src, 'utf8')) as { apps: FfApp[] }).apps : readAppsDir(src)
  } catch (err) {
    console.warn('[freefield] apps not read', err)
  }
  apps = apps.filter((a) => a.status === 'ready' && a.section !== 'utility' && a.graph && Object.keys(a.graph).length)
  memo = { key, apps }
  return apps
}

/** Every apps/<id>/app.json with its workflow (also what the bundle script writes as freefield-apps.json). */
export function readAppsDir(dir: string): FfApp[] {
  const out: FfApp[] = []
  for (const id of readdirSync(dir)) {
    const manifest = join(dir, id, 'app.json')
    if (!existsSync(manifest)) continue
    try {
      const m = JSON.parse(readFileSync(manifest, 'utf8')) as FfApp & { workflow?: string }
      const wf = m.workflow ? join(dir, id, m.workflow) : undefined
      out.push({ ...m, graph: wf && existsSync(wf) ? (JSON.parse(readFileSync(wf, 'utf8')) as Graph) : {} })
    } catch (err) {
      console.warn('[freefield] app not read', id, err)
    }
  }
  return out
}

export const freefieldApp = (recipeId: string): FfApp | undefined => (recipeId.startsWith('freefield:') ? freefieldApps().find((a) => a.id === recipeId.slice('freefield:'.length)) : undefined)

const KIND: Record<string, RecipeInfo['kind']> = { image: 'image', video: 'video', audio: 'audio' }

function modeOf(a: FfApp): string {
  const images = a.inputs.filter((i) => i.type === 'image' && !i.paint).length
  if (a.inputs.some((i) => i.type === 'video')) return 'video-edit'
  if (a.section === 'video') return images ? 'first-frame' : 'text'
  if (a.section === 'image') return images >= 2 ? 'reference' : images ? 'image-edit' : 'text'
  return 'text'
}

/** The input Stitch's `prompt` fills: one named prompt, else the first long text. */
const promptInput = (a: FfApp): FfInput | undefined => a.inputs.find((i) => i.id === 'prompt') ?? a.inputs.find((i) => i.type === 'textarea')
/** A video app's one picture: its first frame (what Stitch's animate paths send as `firstFrame`). */
const frameInput = (a: FfApp): FfInput | undefined => {
  if (a.section !== 'video') return undefined
  const pics = a.inputs.filter((i) => i.type === 'image' && !i.paint)
  return pics.length === 1 && !a.inputs.some((i) => i.type === 'video') ? pics[0] : undefined
}
/**
 * A param's key here: the prompt input is `prompt` and a video app's one picture `firstFrame` (what Gen Space, the
 * Director, stories and agents send), the rest their own ids.
 */
const keyOf = (a: FfApp, i: FfInput): string => (promptInput(a) === i ? 'prompt' : frameInput(a) === i ? 'firstFrame' : i.id)

/** Its inputs as Generate-page params. */
export function freefieldParams(a: FfApp): ParamSpec[] {
  const out: ParamSpec[] = []
  for (const i of a.inputs) {
    const base = { key: keyOf(a, i), label: i.label, ...(i.help ? { help: i.help.slice(0, 300) } : {}), ...(i.required ? { required: true } : {}) }
    switch (i.type) {
      case 'text':
      case 'textarea':
        out.push({ ...base, type: promptInput(a) === i ? 'prompt' : 'text', ...(typeof i.default === 'string' ? { default: i.default } : {}) })
        break
      case 'number':
      case 'slider':
        out.push({ ...base, type: 'number', ...(typeof i.default === 'number' ? { default: i.default } : {}), ...(i.min !== undefined ? { min: i.min } : {}), ...(i.max !== undefined ? { max: i.max } : {}), ...(i.step !== undefined ? { step: i.step } : {}) })
        break
      case 'toggle':
        out.push({ ...base, type: 'bool', default: i.default === true })
        break
      case 'seed':
        out.push({ ...base, type: 'seed', default: -1, advanced: true })
        break
      case 'select': {
        const options = (i.options ?? []).map((o) => ({ value: String(o.value), label: o.label }))
        // a multiple select takes one pick here (Freefield's own page inside Stitch takes several)
        const def = Array.isArray(i.default) ? i.default[0] : i.default
        out.push({ ...base, type: 'select', options, ...(def !== undefined ? { default: String(def) } : {}) })
        break
      }
      case 'image':
        out.push(i.paint ? { ...base, type: 'mask', source: i.paint } : { ...base, type: 'image' })
        break
      case 'video':
        out.push({ ...base, type: 'video' })
        break
      case 'audio':
        out.push({ ...base, type: 'audio' })
        break
    }
  }
  if (a.presets?.length) out.push({ key: 'preset', label: 'Preset', type: 'select', options: [{ value: '', label: 'None' }, ...a.presets.map((p) => ({ value: p.id, label: p.label }))], default: '', advanced: true })
  return out
}

/** Freefield's node packs are in place (its LTX-2.5 / H3 apps need them). */
function packsHere(): boolean {
  return ['ComfyUI-LTXVideo', 'ComfyUI-CrossViewWarp'].every((p) => existsSync(join(nodesDir(), p)))
}

const folderOf = (dir: string): string => (dir === 'unet' ? 'diffusion_models' : dir === 'clip' ? 'text_encoders' : dir)
const fileName = (n: string): string => n.split(/[\\/]/).pop() ?? n

export function freefieldRecipes(models: Record<string, string[]>): RecipeInfo[] {
  const packs = packsHere()
  return freefieldApps().map((a) => {
    const missing: string[] = []
    // a file it names is there, or the same model in another precision is (`@shared/model-variants`)
    const has: Record<string, string> = {}
    for (const m of a.models) {
      if (m.optional) continue
      const want = fileName(m.file)
      const list = models[folderOf(m.dir)]
      if (!list) continue
      const got = variantFor(want, list)
      if (got) has[want] = fileName(got)
      else missing.push(want)
    }
    if (!packs && (a.pack === 'video-ltx25' || a.pack === 'video-h3')) missing.push('Freefield’s node packs (Studio → Apps → Freefield → Set up)')
    return {
      id: `freefield:${a.id}`,
      name: a.name,
      kind: KIND[a.section] ?? 'image',
      mode: modeOf(a),
      family: 'Freefield',
      description: `${a.summary ?? a.name}${a.higgsfield_feature ? ` (rebuilds Higgsfield’s ${a.higgsfield_feature})` : ''} — a Freefield app by neuregex${a.vram?.peak_gb ? `, peak ${a.vram.peak_gb} GB measured` : ''}`,
      params: freefieldParams(a),
      requires: a.models.filter((m) => !m.optional).map((m) => ({ folder: m.dir, name: has[fileName(m.file)] ?? fileName(m.file) })),
      estSeconds: a.section === 'video' ? 300 : 40,
      builtin: false,
      available: missing.length === 0,
      missing,
      refSyntax: 'none'
    } satisfies RecipeInfo
  })
}

// ─── Filling the workflow (Freefield's runner, server/runner.ts) ────────────

function renderTemplate(template: string, values: Record<string, unknown>): string {
  return template
    .replace(/\{([a-z][a-z0-9_]*)\}/g, (_, k: string) => (values[k] === undefined ? '' : String(values[k])))
    .replace(/\s+,/g, ',')
    .replace(/,\s*,+/g, ',')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/,$/, '')
}
const setValue = (value: unknown, values: Record<string, unknown>): unknown => (typeof value === 'string' && /\{[a-z][a-z0-9_]*\}/.test(value) ? renderTemplate(value, values) : value)

/** The model files a graph names, each as the ComfyUI has it — or that model's other build there. */
export function withModelsHere(graph: Graph, models: Record<string, string[]>): Graph {
  const all = Object.values(models).flat()
  if (!all.length) return graph
  for (const node of Object.values(graph)) {
    for (const [k, v] of Object.entries(node.inputs ?? {})) {
      if (typeof v !== 'string' || !/\.(safetensors|sft|gguf|ckpt|pt|pth|bin)$/i.test(v)) continue
      const got = variantFor(v, all)
      if (got && got !== v) node.inputs[k] = got
    }
  }
  return graph
}

/**
 * The workflow with a job's values in it. `media` turns an image / video / audio param into the ComfyUI input file
 * name (the queue uploads it); `models` = the ComfyUI's model lists, so a file it has in another precision is used.
 * Returns the seeds it chose.
 */
export async function freefieldGraph(a: FfApp, params: Record<string, unknown>, media: (v: unknown) => Promise<string | undefined>, models: Record<string, string[]> = {}): Promise<{ graph: Graph; seeds: Record<string, number> }> {
  const graph = withModelsHere(JSON.parse(JSON.stringify(a.graph)) as Graph, models)
  const seeds: Record<string, number> = {}
  const set = (node: string, field: string, v: unknown): void => {
    if (graph[node]) graph[node].inputs[field] = v
  }
  const values: Record<string, unknown> = {}
  for (const i of a.inputs) {
    let v = params[keyOf(a, i)] ?? params[i.id]
    const emptyIsOption = i.type === 'select' && (!!i.multiple || (i.options ?? []).some((o) => o.value === ''))
    if (v === undefined || v === null || (v === '' && !emptyIsOption)) v = i.default
    if (i.type === 'seed') {
      const n = typeof v === 'number' ? v : Number(v)
      v = Number.isFinite(n) && n >= 0 ? Math.trunc(n) : Math.floor(Math.random() * 2 ** 48)
      seeds[i.id] = v as number
    }
    if (v === undefined) continue
    if (i.type === 'image' || i.type === 'video' || i.type === 'audio') {
      const name = await media(v)
      if (!name) {
        if (i.required) throw new Error(`${a.name}: ${i.label} is needed`)
        continue
      }
      values[i.id] = name
      continue
    }
    if (i.type === 'number' || i.type === 'slider') {
      const n = typeof v === 'number' ? v : Number(v)
      if (!Number.isFinite(n)) continue
      values[i.id] = Math.min(i.max ?? Infinity, Math.max(i.min ?? -Infinity, n))
    } else if (i.type === 'toggle') values[i.id] = v === true || v === 'true' || v === '1' || v === 'on'
    else if (i.type === 'select') {
      const opts = i.options ?? []
      if (i.multiple) {
        const list = (Array.isArray(v) ? v : [v]).map((x) => opts.find((o) => String(o.value) === String(x))?.value).filter((x) => x !== undefined && x !== '')
        values[i.id] = [...new Set(list.map(String))].slice(0, i.multiple.max ?? 99)
      } else {
        const hit = opts.find((o) => String(o.value) === String(v))
        values[i.id] = hit ? hit.value : i.default
      }
    } else values[i.id] = v
  }
  // multiple selects as the one string templates get
  const text: Record<string, unknown> = { ...values }
  for (const i of a.inputs) {
    if (!i.multiple || !Array.isArray(values[i.id])) continue
    const items = (values[i.id] as string[]).filter(Boolean)
    text[i.id] = items.length ? `${i.multiple.prefix ?? ''}${items.join(i.multiple.join ?? ', ')}${i.multiple.suffix ?? ''}` : ''
  }
  for (const i of a.inputs) {
    const v = text[i.id]
    if (v === undefined) continue
    for (const b of i.bind ?? []) set(b.node, b.field, b.template ? renderTemplate(b.template, text) : v)
    const chosen = i.type === 'select' ? i.options?.find((o) => o.value === values[i.id]) : undefined
    for (const s of chosen?.sets ?? []) set(s.node, s.field, setValue(s.value, text))
  }
  const preset = typeof params.preset === 'string' && params.preset ? a.presets?.find((p) => p.id === params.preset) : undefined
  for (const s of preset?.sets ?? []) set(s.node, s.field, setValue(s.value, text))
  return { graph, seeds }
}
