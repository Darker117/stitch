// App tools: image style presets (`@shared/image-styles`, `lib/image-styles.ts`) — the four built-in looks (anime,
// manga, cinematic, painterly fantasy) and the ones people and agents saved: what each needs, downloading it (always
// the user's yes first, like download_model), using it for a story's stills / every kind of picture / the Generate
// page, and saving a new one from models found with search_civitai + download_model.
import { Palette } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { Adventure, LocalModel, LoraRef } from '@shared/types'
import type { ImageStyle } from '@shared/flows'
import { baseFits, BUILTIN_STYLES, type ImageStylePreset, type StyleFile } from '@shared/image-styles'
import { safeTriggers } from '@shared/civitai'
import { invoke } from '@/lib/api'
import { allStylesNow, applyStyleToCanvas, applyStyleToUses, findStyle, installStyle, STYLE_USES, styleSize, styleStatus, storyStylePatch } from '@/lib/image-styles'
import { db } from '@/stores/db'
import { useAppLocation } from '../app-nav'
import { confirmed, fail, failed, list, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { ensureStoryData, findStory } from './story-util'
import { recipesNow } from './media-util'

const LOOKS: ImageStyle[] = ['anime', 'photo', 'art', 'render', 'lettering']

/** A style as a result line, with what it needs when `status` is given. */
function styleLine(s: ImageStylePreset, st?: Awaited<ReturnType<typeof styleStatus>>): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    look: s.blurb,
    image_model: s.recipeId,
    ...(s.builtin ? { built_in: true } : { saved_by: s.createdBy ?? 'user' }),
    files: s.files.map((f) => {
      const fs = st?.files.find((x) => x.key === f.key)
      return {
        key: f.key,
        title: f.title,
        role: f.role,
        base_model: f.baseModel,
        size: styleSize(f.size),
        ...(f.optional ? { optional: true, adds: f.note } : {}),
        ...(f.strength !== undefined && f.role !== 'model' ? { strength: f.strength } : {}),
        ...(fs ? { status: fs.status === 'alternative' ? `using ${fs.using} for now` : fs.status, ...(fs.progress !== undefined && fs.status === 'downloading' ? { progress: `${fs.progress}%` } : {}) } : {}),
        source: f.source.kind === 'catalog' ? 'Stitch catalog (Hugging Face, no key)' : f.source.kind === 'civitai' ? `Civitai model ${f.source.modelId} version ${f.source.versionId}` : 'a file on this PC (no download source)'
      }
    }),
    ...(s.prompt.trigger ? { prompt_words: s.prompt.trigger } : {}),
    ...(st ? { ready: st.ready, ...(st.bytes ? { to_download: styleSize(st.bytes) } : {}), ...(st.needsKey ? { needs: 'the user’s Civitai API key (Models → Civitai → Connect)' } : {}), ...(st.recipeMissing.length ? { image_model_missing: st.recipeMissing } : {}) } : {})
  }
}

/** The adventure a story apply means: named, else the one being played now. */
function storyFor(ref: unknown): Adventure | undefined {
  const named = str(ref)
  if (named) {
    const hit = findStory(named, 'adventure')
    return hit?.kind === 'adventure' ? hit.doc : undefined
  }
  const m = /^\/play\/([^/?#]+)/.exec(useAppLocation.getState().path)
  return m ? db.get('adventures', decodeURIComponent(m[1])) : undefined
}

/** A saved style from what an agent found: the model file and LoRAs must be installed (download_model first). */
async function styleFromArgs(args: Record<string, unknown>): Promise<ImageStylePreset | string> {
  const name = str(args.name).trim()
  if (!name) return 'name: what the style is called.'
  const recipes = (await recipesNow()).filter((r) => r.kind === 'image')
  const ref = str(args.image_model).toLowerCase()
  const recipe = recipes.find((r) => r.id.toLowerCase() === ref) ?? recipes.find((r) => r.name.toLowerCase().includes(ref))
  if (!ref || !recipe) return `image_model: one of ${recipes.map((r) => r.id).join(', ')}.`
  const local = await invoke('models:local', true).catch(() => [] as LocalModel[])
  const base = (n: string): string => n.split(/[\\/]/).pop()!.toLowerCase()
  const find = (folder: string, want: string): LocalModel | undefined => local.find((m) => m.folder === folder && (m.name === want || base(m.name) === base(want) || base(m.name).replace(/\.\w+$/, '') === base(want)))
  const files: StyleFile[] = []
  const toFile = (m: LocalModel, role: StyleFile['role'], strength?: number): StyleFile | string => {
    const b = m.meta?.baseModel
    if (b && !baseFits(recipe.baseModelMatch, b)) return `${m.name} was made for ${b} — ${recipe.name} can’t use it.`
    return {
      key: role === 'model' ? 'model' : `lora:${base(m.name).replace(/\.\w+$/, '').slice(0, 24)}`,
      role,
      folder: m.folder as StyleFile['folder'],
      name: m.name,
      title: m.meta?.name ? `${m.meta.name}${m.meta.versionName ? ` · ${m.meta.versionName}` : ''}` : base(m.name),
      size: m.size,
      ...(m.meta?.sha256 ? { sha256: m.meta.sha256.toLowerCase() } : {}),
      baseModel: b ?? recipe.family,
      ...(strength !== undefined ? { strength } : {}),
      ...(m.meta?.trainedWords?.length ? { trigger: safeTriggers(m.meta.trainedWords).slice(0, 3) } : {}),
      ...(m.meta?.modelId ? { page: `https://civitai.com/models/${m.meta.modelId}${m.meta.versionId ? `?modelVersionId=${m.meta.versionId}` : ''}` } : {}),
      source: m.meta?.modelId && m.meta.versionId ? { kind: 'civitai', modelId: m.meta.modelId, versionId: m.meta.versionId, fileId: 0 } : { kind: 'local' }
    }
  }
  const ck = str(args.checkpoint)
  if (ck) {
    const folder = recipe.params.find((p) => p.key === 'model' && p.type === 'model')?.folder ?? 'checkpoints'
    const m = find(folder, ck)
    if (!m) return `checkpoint “${ck}” isn’t installed in ${folder} — download_model it first (find_models lists what’s there).`
    const f = toFile(m, 'model')
    if (typeof f === 'string') return f
    files.push(f)
  }
  const rawLoras = Array.isArray(args.loras) ? args.loras : []
  for (const x of rawLoras) {
    const n = x && typeof x === 'object' ? str((x as Record<string, unknown>).name) : str(x)
    const strength = x && typeof x === 'object' ? Number((x as Record<string, unknown>).strength ?? 0.8) : 0.8
    if (!n) continue
    const m = find('loras', n)
    if (!m) return `LoRA “${n}” isn’t installed — download_model it first.`
    const f = toFile(m, 'lora', Number.isFinite(strength) ? strength : 0.8)
    if (typeof f === 'string') return f
    files.push(f)
  }
  const settings = args.settings && typeof args.settings === 'object' && !Array.isArray(args.settings) ? (args.settings as Record<string, unknown>) : {}
  const keys = new Set(recipe.params.map((p) => p.key))
  const bad = Object.keys(settings).filter((k) => !keys.has(k))
  if (bad.length) return `settings: ${bad.join(', ')} aren’t ${recipe.name} settings (recipe_params lists them).`
  const look = str(args.look) as ImageStyle
  const triggers = files.flatMap((f) => f.trigger ?? [])
  const words = [str(args.trigger), ...triggers].filter(Boolean).join(', ')
  const now = Date.now()
  return {
    id: str(args.id) && !BUILTIN_STYLES.some((b) => b.id === str(args.id)) ? str(args.id) : `style-${nanoid(8)}`,
    name,
    blurb: str(args.blurb) || `${name} on ${recipe.name}`,
    intent: LOOKS.includes(look) ? look : 'art',
    recipeId: recipe.id,
    params: settings,
    files,
    prompt: { ...(words ? { trigger: [...new Set(words.split(',').map((w) => w.trim()).filter(Boolean))].join(', ') } : {}), ...(str(args.negative) ? { negative: str(args.negative) } : {}) },
    ...(str(args.editor_line) ? { edit: { style: str(args.editor_line) } } : {}),
    ...(str(args.clip_words) ? { video: { trigger: str(args.clip_words) } } : {}),
    createdBy: 'agent',
    createdAt: now,
    updatedAt: now,
    ...(str(args.request) ? { request: str(args.request) } : {})
  }
}

const imageStyle: AppTool = {
  spec: {
    name: 'image_style',
    group: 'images',
    description:
      'Image style presets: a look with its exact base model, LoRAs (Civitai files pinned to exact versions), sampler settings and prompt words. Built in: anime (Plant Milk Walnut + Fine Anime Screencap), manga (the same checkpoint + Stylish Monochrome, optional hatching), cinematic (Krea 2 Turbo + Cinematic Movie Still), painterly (Krea 2 Turbo + Velvet’s Mythic Fantasy + Modern Fantasy Paint Art). list = every style and what it needs · status = one style’s files · install = download its missing files (ALWAYS the user’s yes first: the first call says what and how big; call again with confirm: true only after they agree) · apply = use it: to "story" (a story’s stills — named, or the one being played), "settings" (every kind of picture in Settings → Images except sheets and edits) or "canvas" (the selected picture nodes on the Infinite Canvas, else a new one); its files must be installed · save = a new style from installed files you found (search_civitai → download_model → find_models): name, image_model, checkpoint, loras [{ name, strength }], trigger, settings · remove = delete a saved style.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'status', 'install', 'apply', 'save', 'remove'], description: 'Default list.' },
        style: { type: 'string', description: 'A style id or name.' },
        to: { type: 'string', enum: ['story', 'settings', 'canvas'], description: 'apply: where.' },
        story: { type: 'string', description: 'apply to a story: its id or title (default: the story being played now).' },
        extras: { type: 'array', items: { type: 'string' }, description: 'Optional files to switch on, by key from status (e.g. "lora:hatching", "lora:consistency").' },
        name: { type: 'string', description: 'save: the style’s name.' },
        blurb: { type: 'string', description: 'save: one line about the look.' },
        look: { type: 'string', enum: LOOKS, description: 'save: the look family.' },
        image_model: { type: 'string', description: 'save: the image model id it runs on (sdxl-checkpoint, krea2-t2i, anima-t2i, qwen21-t2i, flux2-klein).' },
        checkpoint: { type: 'string', description: 'save: the installed model / checkpoint file.' },
        loras: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, strength: { type: 'number' } } }, description: 'save: installed LoRA files and strengths.' },
        trigger: { type: 'string', description: 'save: words every prompt gets (the LoRAs’ own trigger words are added).' },
        negative: { type: 'string', description: 'save: words for the negative prompt (models at CFG 1 ignore it).' },
        settings: { type: 'object', description: 'save: the image model’s settings (sampler, scheduler, steps, cfg, clipSkip… — recipe_params lists them).' },
        editor_line: { type: 'string', description: 'save: what the image editor is told when it puts characters into a picture of this look.' },
        clip_words: { type: 'string', description: 'save: words for story clips in this look.' },
        request: { type: 'string', description: 'save: what the user asked for.' },
        confirm: { type: 'boolean', description: 'install: only after the user said yes to this download. apply / remove: after they agreed.' }
      }
    }
  },
  ui: { running: 'Image styles', done: 'Image styles', icon: Palette, detail: 'style' },
  run: async (args, ctx) => {
    try {
      const action = str(args.action) || 'list'
      const extras = list(args.extras)
      if (action === 'list') {
        const all = allStylesNow()
        const rows = await Promise.all(all.map(async (s) => styleLine(s, await styleStatus(s).catch(() => undefined))))
        return ok({ styles: rows.map(({ files: _f, ...r }) => r), next: 'status for one style’s files; install (asks first) for what’s missing; apply to use it.' })
      }
      if (action === 'save') {
        const made = await styleFromArgs(args)
        if (typeof made === 'string') return fail(made)
        await db.put('imageStyles', made)
        return ok({ saved: made.name, id: made.id, style: styleLine(made), next: `image_style { action: "apply", style: "${made.id}", to: "story" | "settings" | "canvas" }` })
      }
      const style = findStyle(str(args.style))
      if (!style) return fail(`No style called “${str(args.style)}” — list shows them (${allStylesNow().map((s) => s.id).join(', ')}).`)
      if (action === 'status') {
        const st = await styleStatus(style, extras)
        return ok({ style: styleLine(style, st), ...(st.ready ? {} : { next: 'install downloads what’s missing — tell the user what and how big first, then call with confirm: true.' }) })
      }
      if (action === 'install') {
        const st = await styleStatus(style, extras)
        if (st.ready && !st.bytes) return ok({ style: style.name, note: 'Everything it needs is installed.' })
        if (st.needsKey) return fail('Its Civitai files need the user’s Civitai API key: they add it on the Models page → Civitai → Connect (Stitch never types it in).', { needs: 'civitai key' })
        const what = st.files.filter((f) => (!f.optional || extras.includes(f.key)) && (f.status === 'missing' || f.status === 'error' || f.status === 'alternative')).map((f) => `${f.title} (${styleSize(f.size)})`)
        // Always the user's yes — whatever the chat's approval mode (like download_model).
        if (args.confirm !== true)
          return ok({
            needs_confirmation: true,
            download: `${style.name}: ${what.join(', ')} — ${styleSize(st.bytes)} in all`,
            ask: `Ask the user whether to download ${styleSize(st.bytes)} for the ${style.name} style${ctx.voice ? ' (out loud)' : ' (ask_user)'}; call again with confirm: true only after they say yes.`
          })
        const started = await installStyle(style, extras)
        return ok({ downloading: started.map((d) => d.name), next: 'image_style status shows how far; apply once it’s ready.' })
      }
      if (action === 'remove') {
        if (style.builtin) return fail(`${style.name} is built in and can’t be removed.`)
        if (!confirmed(args, ctx, 'caution')) return ok({ needs_confirmation: true, ask: `Remove the saved style ${style.name}? Call again with confirm: true once the user agrees.` })
        await db.remove('imageStyles', style.id)
        return ok({ removed: style.name })
      }
      if (action === 'apply') {
        const to = str(args.to) || 'story'
        const st = await styleStatus(style, extras)
        if (!st.ready) return fail(`${style.name} isn’t installed yet (${styleSize(st.bytes)} to download${st.recipeMissing.length ? `; its image model also needs ${st.recipeMissing.join(', ')}` : ''}) — install it first (the user’s yes).`)
        if (to === 'story') {
          await ensureStoryData()
          const adv = storyFor(args.story)
          if (!adv) return fail(str(args.story) ? `No story being played called “${str(args.story)}”.` : 'Which story? Pass story (no story is being played right now).')
          if (!confirmed(args, ctx, 'caution')) return ok({ needs_confirmation: true, ask: `Use the ${style.name} style for “${adv.title}”’s stills? It replaces their image model, checkpoint, LoRAs and settings. Call again with confirm: true once the user agrees.` })
          const { patch, resolved } = await storyStylePatch(adv.settings, style, extras)
          await db.update('adventures', adv.id, (cur) => ({ ...cur, settings: { ...cur.settings, ...patch }, updatedAt: Date.now() }))
          return ok({ applied: style.name, story: adv.title, image_model: resolved.recipeId, ...(resolved.model ? { checkpoint: resolved.model } : {}), loras: resolved.loras.map((l: LoraRef) => `${l.name} @ ${l.strength}`), ...(resolved.notes.length ? { notes: resolved.notes } : {}) })
        }
        if (to === 'settings') {
          if (!confirmed(args, ctx, 'caution')) return ok({ needs_confirmation: true, ask: `Use ${style.name} for every kind of picture in Settings → Images (portraits, covers, location sheets, chats, the Director, artwork, the avatar)? Call again with confirm: true once the user agrees.` })
          const r = await applyStyleToUses(style, STYLE_USES, extras)
          return ok({ applied: style.name, to: STYLE_USES, ...(r.notes.length ? { notes: r.notes } : {}) })
        }
        if (to === 'canvas' || to === 'generate') {
          const r = await applyStyleToCanvas(style, extras)
          return ok({ applied: style.name, to: `${r.nodes} picture node${r.nodes === 1 ? '' : 's'} on the Infinite Canvas`, image_model: r.recipeId, next: 'run them with canvas_run, or generate_with_recipe with these settings.' })
        }
        return fail('to: story, settings or canvas.')
      }
      return fail('action: list, status, install, apply, save or remove.')
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [imageStyle]

export function guide(): string {
  return '- A look the user asks for ("make my story anime", "a manga style", "cinematic stills", "painterly"): image_style first — the built-in styles have the exact models and LoRAs. status → install (always ask first, say the size) → apply. For a look none of them has: search_civitai (tag finds style LoRAs) for a base model + LoRAs that run on one image model, download_model each (the user’s yes), then image_style save so it can be used again.'
}
