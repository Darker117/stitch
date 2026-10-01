// App tools: recipes — the Generate page for agents. `recipe_params` describes any recipe's parameters the way the
// page groups them (sampling, size, Hires. fix, refiner, img2img…, with ranges, options and defaults);
// `generate_with_recipe` renders with any recipe and any of those parameters (skill workflows included). The
// friendlier generate_image / generate_video tools cover the common cases.
import { SlidersVertical, Sparkles } from 'lucide-react'
import type { GenRequest, LoraRef, ParamSpec, RecipeInfo } from '@shared/types'
import { useGen } from '@/stores/gen'
import { asset, fail, list, num, ok, originOf, renderResult, shouldWait, str, toolFlow, WAIT_PARAM } from '../helpers'
import type { AppTool } from '../types'
import { findFile, modelFiles, notReady, recipesNow, renderInFlow } from './media-util'

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

function findAnyRecipe(recipes: RecipeInfo[], want: string): RecipeInfo | undefined {
  const w = norm(want)
  if (!w) return undefined
  return recipes.find((r) => r.id === want || norm(r.id) === w || norm(r.name) === w) ?? recipes.find((r) => norm(r.name).includes(w) || norm(r.id).includes(w))
}

const SECTION: Record<string, string> = { sampling: 'Sampling', size: 'Size & batch', hires: 'Hires. fix', refiner: 'Refiner', img2img: 'Image to image', advanced: 'Advanced' }

function describeParam(p: ParamSpec): Record<string, unknown> {
  const range = p.min !== undefined || p.max !== undefined ? `${p.min ?? ''}–${p.max ?? ''}${p.step ? ` step ${p.step}` : ''}` : undefined
  const kind: Record<string, string> = {
    image: 'asset id of a picture',
    images: `asset ids of pictures${p.maxItems ? ` (up to ${p.maxItems})` : ''}`,
    audio: 'asset id of a sound',
    audios: `asset ids of sounds${p.maxItems ? ` (up to ${p.maxItems})` : ''}`,
    video: 'asset id of a clip',
    model: `file name from the ${p.folder ?? 'model'} folder`,
    lora: 'a LoRA file name',
    loras: 'LoRAs: [{ name, strength }]',
    size: `{ width, height } (0 = automatic${p.multiple ? `, multiples of ${p.multiple}` : ''})`,
    upscaler: 'latent / pixel mode or an upscale model file',
    mask: 'asset id of a mask picture (white = repaint)',
    seed: 'number (-1 or unset = random)'
  }
  return {
    key: p.key,
    label: p.label,
    type: kind[p.type] ?? p.type,
    ...(p.default !== undefined && p.default !== '' ? { default: p.default } : {}),
    ...(range ? { range } : {}),
    ...(p.options?.length ? { options: p.options.slice(0, 40).map((o) => (typeof o.label === 'string' && o.label !== o.value ? `${o.value} = ${o.label}` : o.value)) } : {}),
    ...(p.required ? { required: true } : {}),
    ...(p.showIf ? { only_when: `${p.showIf.key}${p.showIf.is ? ` is ${p.showIf.is.join('/')}` : p.showIf.not ? ` isn’t ${p.showIf.not.join('/')}` : p.showIf.truthy === false ? ' is off' : ' is on'}` } : {}),
    ...(p.help ? { help: p.help.length > 140 ? `${p.help.slice(0, 139)}…` : p.help } : {})
  }
}

/** A parameter value checked and shaped for the recipe. */
async function coerce(p: ParamSpec, v: unknown): Promise<{ value?: unknown; error?: string }> {
  switch (p.type) {
    case 'number':
    case 'int':
    case 'seed': {
      const n = Number(v)
      if (!Number.isFinite(n)) return { error: `${p.key} must be a number` }
      const clamped = p.type === 'seed' ? n : Math.min(p.max ?? Infinity, Math.max(p.min ?? -Infinity, n))
      return { value: p.type === 'number' ? clamped : Math.round(clamped) }
    }
    case 'bool':
      return { value: v === true || v === 'true' || v === 1 || v === 'on' }
    case 'select':
    case 'aspect':
    case 'upscaler': {
      const s = str(v)
      const opt = p.options?.find((o) => o.value === s || norm(o.label) === norm(s)) ?? p.options?.find((o) => norm(o.value).includes(norm(s)))
      if (opt) return { value: opt.value }
      if (p.type === 'upscaler' && p.folder) {
        const f = findFile(await modelFiles(p.folder), s)
        if (f) return { value: f }
      }
      if (p.type === 'aspect' && /^\d+:\d+$/.test(s)) return { value: s }
      return { error: `${p.key} must be one of ${p.options?.map((o) => o.value).slice(0, 20).join(', ') ?? 'its options'}` }
    }
    case 'image':
    case 'audio':
    case 'video':
    case 'mask': {
      const a = asset(v)
      const want = p.type === 'mask' ? 'image' : p.type
      if (!a || a.kind !== want) return { error: `${p.key} must be the id of a ${want} in the library` }
      return { value: a.id }
    }
    case 'images':
    case 'audios': {
      const ids = list(v)
      const want = p.type === 'images' ? 'image' : 'audio'
      const bad = ids.filter((id) => asset(id)?.kind !== want && !(p.key === 'images' && asset(id)?.kind === 'video'))
      if (bad.length) return { error: `${p.key}: ${bad.join(', ')} ${bad.length === 1 ? 'isn’t a' : 'aren’t'} ${want} in the library` }
      return { value: p.maxItems ? ids.slice(0, p.maxItems) : ids }
    }
    case 'model':
    case 'lora': {
      if (!str(v)) return { value: '' }
      const f = findFile(await modelFiles(p.folder ?? (p.type === 'lora' ? 'loras' : 'checkpoints')), str(v))
      return f ? { value: f } : { error: `${p.key}: no ${p.folder ?? 'model'} file matches "${str(v)}"` }
    }
    case 'loras': {
      const items = Array.isArray(v) ? v : list(v)
      const files = await modelFiles('loras')
      const out: LoraRef[] = []
      for (const it of items) {
        const o: Record<string, unknown> = it && typeof it === 'object' ? (it as Record<string, unknown>) : { name: it }
        const f = findFile(files, str(o.name))
        if (!f) return { error: `loras: no LoRA file matches "${str(o.name)}"` }
        out.push({ name: f, strength: num(o.strength, -4, 4, 1) })
      }
      return { value: out }
    }
    default:
      return { value: typeof v === 'string' ? v : str(v) }
  }
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'recipe_params',
      group: 'images',
      description:
        'Every parameter of one render recipe (image, video or audio model, skill workflows too) the way the Generate page shows them: sections (Sampling, Size, Hires. fix, Refiner, Image to image…), types, ranges, options and defaults — for generate_with_recipe. Without `recipe`: the list of recipes by kind.',
      parameters: { type: 'object', properties: { recipe: { type: 'string', description: 'Recipe id or name (e.g. "sdxl", "krea", "wan").' } } }
    },
    ui: { running: 'Reading a model’s settings', done: 'Read a model’s settings', icon: SlidersVertical, detail: 'recipe' },
    run: async (args) => {
      const recipes = await recipesNow()
      const want = str(args.recipe).trim()
      if (!want) return ok({ recipes: recipes.map((r) => ({ id: r.id, name: r.name, kind: r.kind, mode: r.mode, ready: !!r.available })) })
      const r = findAnyRecipe(recipes, want)
      if (!r) return fail(`No recipe "${want}".`, { recipes: recipes.map((x) => x.id) })
      const groups = new Map<string, Record<string, unknown>[]>()
      for (const p of r.params) {
        const g = p.group && p.group !== 'main' ? (SECTION[p.group] ?? p.group) : p.advanced ? 'Advanced' : 'Main'
        groups.set(g, [...(groups.get(g) ?? []), describeParam(p)])
      }
      return ok({ id: r.id, name: r.name, kind: r.kind, mode: r.mode, ready: !!r.available, ...(r.available ? {} : { why: notReady(r) }), about: r.description, sections: Object.fromEntries(groups) })
    }
  },
  {
    spec: {
      name: 'generate_with_recipe',
      group: 'images',
      generative: true,
      description:
        'Render with any recipe and any of its parameters (recipe_params lists them): steps, CFG, sampler, scheduler, exact size, batch, Hires. fix, refiner, CLIP skip, VAE, LoRAs, img2img (init image, denoise, mask), first frames, audio guides… Unset parameters keep the recipe’s defaults. Results land in the chat (or the Generate page feed with to_generate_page).',
      parameters: {
        type: 'object',
        properties: {
          recipe: { type: 'string', description: 'Recipe id or name.' },
          params: { type: 'object', description: 'Parameter values by key (prompt included), e.g. {"prompt":"…","steps":30,"cfg":5.5,"hires":true,"hiresScale":1.5}.' },
          count: { type: 'integer', minimum: 1, maximum: 8, description: 'Runs with following seeds (default 1).' },
          here: { type: 'boolean', description: 'Run on this PC even when the GPU layout sends this kind of job to a linked PC.' },
          to_generate_page: { type: 'boolean', description: 'Show the results in the Generate page’s feed instead of this chat.' },
          ...WAIT_PARAM
        },
        required: ['recipe', 'params']
      }
    },
    ui: { running: 'Rendering', done: 'Rendered', icon: Sparkles, detail: 'recipe' },
    run: async (args, ctx) => {
      const recipes = await recipesNow()
      const r = findAnyRecipe(recipes, str(args.recipe))
      if (!r) return fail(`No recipe "${str(args.recipe)}". recipe_params lists them.`)
      if (!r.available) return fail(notReady(r))
      let raw: unknown = args.params
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw)
        } catch {
          return fail('params must be an object.')
        }
      }
      const given = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      const params: Record<string, unknown> = {}
      const errors: string[] = []
      const unknown: string[] = []
      for (const [k, v] of Object.entries(given)) {
        const p = r.params.find((x) => x.key === k) ?? r.params.find((x) => x.type === 'size' && x.keys?.includes(k))
        if (!p) {
          unknown.push(k)
          continue
        }
        if (p.type === 'size' && p.keys && !p.keys.includes(k)) {
          const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
          params[p.keys[0]] = Math.round(num(o.width, 0, 8192, 0))
          params[p.keys[1]] = Math.round(num(o.height, 0, 8192, 0))
          continue
        }
        if (p.type === 'size') {
          params[k] = Math.round(num(v, 0, 8192, 0))
          continue
        }
        const c = await coerce(p, v)
        if (c.error) errors.push(c.error)
        else params[k] = c.value
      }
      if (errors.length) return fail(errors.join('; '))
      const missing = r.params.filter((p) => p.required && params[p.key] === undefined && (p.default === undefined || p.default === ''))
      if (missing.length) return fail(`${r.name} needs ${missing.map((p) => `${p.key} (${p.label})`).join(', ')}.`)
      const count = Math.round(num(args.count, 1, 8, 1))
      const prompt = str(params.prompt ?? params.text ?? r.name)
      const origin = args.to_generate_page === true && (r.kind === 'image' || r.kind === 'video' || r.kind === 'audio') ? { type: 'generate' as const, id: r.kind } : originOf(ctx)
      const req: GenRequest = { recipeId: r.id, params, batch: count, label: r.name, origin, projectId: ctx.projectId, ...(args.here === true ? { here: true } : {}) }
      const phase = r.kind === 'video' ? 'video' : r.kind === 'audio' ? 'audio' : 'images'
      const needs = r.kind === 'video' ? { video: { recipeId: r.id } } : r.kind === 'image' ? { image: { recipeId: r.id, count } } : {}
      const run = await toolFlow(ctx, needs, prompt)
      const res = await renderInFlow(run, phase, () => useGen.getState().submit(run.pin(req)), ctx, shouldWait(args, ctx))
      return renderResult(res, { recipe: r.name, ...(unknown.length ? { ignored: unknown, note: 'Those keys aren’t parameters of this recipe (recipe_params lists them).' } : {}) })
    }
  }
]
