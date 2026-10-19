// Recipe parameter helpers for the Generate page: defaults, visibility, sections and their one-line summaries.
import type { ParamSpec, RecipeInfo } from '@shared/types'
import { baseSize, hiresSize } from '@shared/gen-size'

export type Values = Record<string, unknown>

/** Collapsible sections, in the order A1111 users expect. */
export const GROUPS: { id: string; label: string }[] = [
  { id: 'sampling', label: 'Sampling' },
  { id: 'size', label: 'Size & batch' },
  { id: 'hires', label: 'Hires. fix' },
  { id: 'refiner', label: 'Refiner' },
  { id: 'img2img', label: 'Image to image' },
  // the 3D studio's (TRELLIS.2 / Pixal3D)
  { id: 'input', label: 'Picture' },
  { id: 'camera', label: 'Camera' },
  { id: 'holes', label: 'Holes' },
  { id: 'mesh', label: 'Mesh' },
  { id: 'bake', label: 'Textures & maps' },
  { id: 'structure', label: 'Structure stage' },
  { id: 'shape', label: 'Shape stage' },
  { id: 'detailing', label: 'Detail stage' },
  { id: 'texture', label: 'Texture stage' },
  { id: 'advanced', label: 'Advanced' }
]

/** Section of a param: its group, or 'advanced' for older `advanced` params; undefined = always visible. */
export function groupOf(spec: ParamSpec): string | undefined {
  if (spec.group) return spec.group === 'main' ? undefined : spec.group
  return spec.advanced ? 'advanced' : undefined
}

export function defaultsOf(recipe: RecipeInfo | undefined): Values {
  const out: Values = {}
  for (const s of recipe?.params ?? []) if (s.default !== undefined) out[s.key] = s.default
  return out
}

/** Every param's value: the form's, else the recipe default. */
export function resolved(recipe: RecipeInfo | undefined, params: Values): Values {
  const out = defaultsOf(recipe)
  for (const [k, v] of Object.entries(params)) if (v !== undefined) out[k] = v
  return out
}

const truthy = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 : !!v)

export function visible(spec: ParamSpec, values: Values): boolean {
  const c = spec.showIf
  if (!c) return true
  const v = values[c.key]
  if (c.is && !c.is.includes(v)) return false
  if (c.not && c.not.includes(v)) return false
  if (c.truthy !== undefined && truthy(v) !== c.truthy) return false
  if (!c.is && !c.not && c.truthy === undefined && !truthy(v)) return false
  return true
}

/** Sections with at least one visible param, in order (unknown group ids after the known ones). */
export function sections(recipe: RecipeInfo, values: Values): { id: string; label: string; specs: ParamSpec[]; toggle?: ParamSpec }[] {
  const ids = [...new Set(recipe.params.map(groupOf).filter((g): g is string => !!g))]
  const known = GROUPS.map((g) => g.id)
  ids.sort((a, b) => (known.indexOf(a) === -1 ? 99 : known.indexOf(a)) - (known.indexOf(b) === -1 ? 99 : known.indexOf(b)))
  return ids
    .map((id) => {
      const all = recipe.params.filter((s) => groupOf(s) === id && s.type !== 'prompt')
      const toggle = all.find((s) => s.groupToggle && s.type === 'bool')
      const specs = all.filter((s) => s !== toggle && visible(s, values))
      return { id, label: GROUPS.find((g) => g.id === id)?.label ?? id.replace(/^./, (c) => c.toUpperCase()), specs, toggle: toggle && visible(toggle, values) ? toggle : undefined }
    })
    .filter((s) => s.specs.length || s.toggle)
}

/** Params kept by "Reset to defaults": inputs (pictures, references) and the chosen model/LoRAs. */
export function keptOnReset(spec: ParamSpec): boolean {
  return ['image', 'images', 'audio', 'audios', 'video', 'mask', 'model', 'loras', 'lora', 'prompt'].includes(spec.type) && spec.group !== 'refiner'
}

/** Does anything a reset would change differ from its default? */
export function changed(recipe: RecipeInfo | undefined, params: Values): boolean {
  if (!recipe) return false
  return recipe.params.some((s) => {
    if (keptOnReset(s)) return false
    if (s.type === 'size') return (s.keys ?? []).some((k) => Number(params[k]) > 0)
    const v = params[s.key]
    return v !== undefined && JSON.stringify(v) !== JSON.stringify(s.default)
  })
}

// ─── Sizes ───────────────────────────────────────────────────────────────────

export function multipleOf(recipe: RecipeInfo | undefined): number {
  return recipe?.params.find((s) => s.type === 'size' && !s.scaleKey)?.multiple ?? 8
}

/**
 * The first pass's size when it's known here: an exact width × height, or aspect × quality. Undefined when the
 * picture decides (an input image's shape, a reference, "keep its shape" image to image).
 */
export function knownBase(recipe: RecipeInfo | undefined, values: Values): { width: number; height: number } | undefined {
  if (!recipe) return undefined
  const m = multipleOf(recipe)
  if (Number(values.width) > 0 && Number(values.height) > 0) return baseSize(values, m)
  if (!recipe.params.some((s) => s.key === 'aspect')) return undefined
  if (values.sizeFrom === 'reference') return undefined
  if (values.initImage && (values.resizeMode ?? 'image') === 'image') return undefined
  return baseSize(values, m)
}

/** What a size control shows when it's on Auto. */
export function autoSize(recipe: RecipeInfo | undefined, spec: ParamSpec, values: Values): { width: number; height: number } | undefined {
  // The base size control: aspect × quality (not the exact size it may be showing).
  if (!spec.scaleKey) return knownBase(recipe, { ...values, width: 0, height: 0 })
  // Hires: the first pass × "Upscale by".
  const base = knownBase(recipe, values)
  return base ? hiresSize(base, Number(values[spec.scaleKey]) || 2, 0, 0, spec.multiple ?? multipleOf(recipe)) : undefined
}

// ─── Summaries ───────────────────────────────────────────────────────────────

const label = (spec: ParamSpec | undefined, v: unknown): string => spec?.options?.find((o) => o.value === v)?.label ?? String(v ?? '')
const fmt = (n: unknown): string => {
  const x = Number(n)
  return Number.isFinite(x) ? String(Math.round(x * 100) / 100) : ''
}
const file = (v: unknown): string => String(v ?? '').split(/[\\/]/).pop()!.replace(/\.(safetensors|pth|pt|ckpt|bin|gguf)$/i, '')

/** One line under a collapsed section's title, e.g. "Euler a · Normal · 28 steps · CFG 5.5". */
export function summary(recipe: RecipeInfo, id: string, values: Values): string {
  const spec = (k: string): ParamSpec | undefined => recipe.params.find((s) => s.key === k)
  const has = (k: string): boolean => !!spec(k)
  const parts: string[] = []
  switch (id) {
    case 'sampling': {
      if (has('sampler')) parts.push(label(spec('sampler'), values.sampler))
      if (has('scheduler')) parts.push(label(spec('scheduler'), values.scheduler).replace(/ \(.*\)$/, ''))
      if (has('steps')) parts.push(`${values.steps} steps`)
      if (has('cfg')) parts.push(`CFG ${fmt(values.cfg)}`)
      if (has('guidance')) parts.push(`guidance ${fmt(values.guidance)}`)
      if (values.turbo === true) parts.push('turbo')
      if (has('seed')) parts.push(Number(values.seed) >= 0 ? `seed ${values.seed}` : 'random seed')
      if (Number(values.variationStrength) > 0) parts.push(`variation ${fmt(values.variationStrength)}`)
      break
    }
    case 'size': {
      const s = recipe.params.find((x) => x.type === 'size' && !x.scaleKey)
      const size = s ? (Number(values.width) > 0 && Number(values.height) > 0 ? baseSize(values, multipleOf(recipe)) : autoSize(recipe, s, values)) : undefined
      parts.push(size ? `${size.width} × ${size.height}` : 'Auto size')
      const b = Number(values.batchSize ?? 1)
      if (b > 1) parts.push(`${b} per run`)
      break
    }
    case 'hires': {
      if (values.hires !== true) return 'Off'
      const up = values.hiresUpscaler
      const upLabel = spec('hiresUpscaler')?.options?.find((o) => o.value === up)?.label ?? file(up)
      const w = Number(values.hiresWidth)
      const h = Number(values.hiresHeight)
      parts.push(w > 0 || h > 0 ? `to ${w || 'auto'} × ${h || 'auto'}` : `${fmt(values.hiresScale)}×`, upLabel, `denoise ${fmt(values.hiresDenoise)}`)
      break
    }
    case 'refiner':
      if (values.refine !== true) return 'Off'
      parts.push(values.refinerModel ? file(values.refinerModel) : 'no checkpoint chosen', `switch at ${fmt(values.refinerSwitch)}`)
      break
    case 'img2img':
      if (!values.initImage) return 'Off'
      parts.push(`denoise ${fmt(values.denoise)}`, label(spec('resizeMode'), values.resizeMode))
      if (values.mask) parts.push('inpaint')
      break
    default: {
      const specs = recipe.params.filter((s) => groupOf(s) === id)
      for (const s of specs) {
        const v = values[s.key]
        if (s.type === 'model') parts.push(v ? file(v) : `${s.label}: ${s.placeholder ?? 'auto'}`)
        else if (s.type === 'bool') v === true && parts.push(s.label)
        else if (s.type === 'int' || s.type === 'number') parts.push(`${s.label} ${fmt(v)}`)
        else if (s.type === 'select') parts.push(label(s, v))
      }
    }
  }
  return parts.filter(Boolean).join(' · ')
}
