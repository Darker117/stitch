// Checks for the image style presets (src/shared/image-styles.ts) against the real recipes (comfy/recipes.ts): every
// built-in style runs on a real recipe with real settings, its files are of the family that recipe runs (and other
// architectures with similar names are refused), installed files are found by version / hash / name, a style builds a
// graph that loads its checkpoint and LoRAs, painterly / manga / cinematic words land on the right look, and Civitai's
// adult models are caught. Pure — nothing is downloaded and no ComfyUI is contacted.
// Run: node scripts/test-image-styles.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'image-styles-'))
const entry = join(dir, 'entry.ts')
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(join(root, 'src/shared/image-styles.ts'))}`,
    `export { RECIPES } from ${JSON.stringify(join(root, 'src/main/services/comfy/recipes.ts'))}`,
    `export { imageIntent } from ${JSON.stringify(join(root, 'src/shared/flows.ts'))}`,
    `export { isAdultModel, safeTriggers } from ${JSON.stringify(join(root, 'src/shared/civitai.ts'))}`
  ].join('\n')
)
const out = join(dir, 'bundle.mjs')
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared') }, logLevel: 'error' })
const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const { BUILTIN_STYLES, RECIPE_BASES, RECIPES, baseFits, matchLocal, localFor, resolveStyle, styleFiles, styleEditLoras, imageIntent, isAdultModel, safeTriggers } = m

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const recipe = (id) => RECIPES.find((r) => r.id === id)

console.log('built-in styles')
check('four built-in styles', BUILTIN_STYLES.length === 4 && ['anime', 'manga', 'cinematic', 'painterly'].every((id) => BUILTIN_STYLES.some((s) => s.id === id)))
for (const s of BUILTIN_STYLES) {
  const r = recipe(s.recipeId)
  check(`${s.id}: runs on a real recipe (${s.recipeId})`, !!r)
  if (!r) continue
  const keys = new Set(r.params.map((p) => p.key))
  const bad = Object.keys({ ...s.params, ...s.detail }).filter((k) => !keys.has(k))
  check(`${s.id}: every setting is one of ${r.name}'s`, !bad.length, bad.join(', '))
  for (const f of s.files) {
    const match = f.role === 'edit-lora' ? RECIPE_BASES['qwen21-edit'] : r.baseModelMatch
    check(`${s.id}: ${f.title} (${f.baseModel}) fits`, baseFits(match, f.baseModel))
    check(`${s.id}: ${f.title} has a size, source and file name`, f.size > 1e6 && !!f.source && /\.safetensors$/.test(f.name))
    if (f.source.kind === 'civitai') check(`${s.id}: ${f.title} is pinned to a version and file`, f.source.modelId > 0 && f.source.versionId > 0 && f.source.fileId > 0 && /^[0-9a-f]{64}$/.test(f.sha256 ?? ''))
  }
  check(`${s.id}: exactly one base model file`, s.files.filter((f) => f.role === 'model').length === 1)
  const sel = s.files.find((f) => f.role === 'model')
  check(`${s.id}: its model file goes where ${r.name} loads it`, sel.folder === (r.params.find((p) => p.key === 'model')?.folder ?? ''))
}

console.log('model families')
const fits = (id, base) => baseFits(recipe(id).baseModelMatch, base)
const yes = [
  ['krea2-t2i', 'Krea 2'],
  ['sdxl-checkpoint', 'Illustrious'],
  ['sdxl-checkpoint', 'NoobAI'],
  ['sdxl-checkpoint', 'Pony'],
  ['sdxl-checkpoint', 'SDXL 1.0'],
  ['sdxl-checkpoint', 'SDXL Lightning'],
  ['qwen21-edit', 'Qwen 2.1'],
  ['qwen21-t2i', 'Qwen 2'],
  ['flux2-klein', 'Flux.2 Klein 4B'],
  ['flux2-klein', 'Flux.2 Klein 4B-base'],
  ['flux-kontext', 'Flux.1 Kontext'],
  ['flux-kontext', 'Flux.1 D'],
  ['anima-t2i', 'Anima'],
  ['h3-fast', 'MiniMax H3']
]
const no = [
  ['krea2-t2i', 'Flux.1 Krea'],
  ['sdxl-checkpoint', 'Pony V7'],
  ['sdxl-checkpoint', 'SD 1.5'],
  ['qwen21-t2i', 'Qwen'],
  ['qwen21-edit', 'Qwen 3'],
  ['flux2-klein', 'Flux.2 Klein 9B'],
  ['flux2-klein', 'Flux.2 D'],
  ['anima-t2i', 'Animagine'],
  ['h3-fast', 'MiniMax Music 3'],
  ['minimax-music3', 'MiniMax H3']
]
for (const [id, b] of yes) check(`${id} runs ${b}`, fits(id, b))
for (const [id, b] of no) check(`${id} refuses ${b}`, !fits(id, b))
check('an unknown base fits (the user picked it)', fits('krea2-t2i', undefined))

// The krea / klein recipes' own file pick: Krea 2 and Klein 4B files, not Flux.1 Krea / Klein 9B.
const kreaReq = recipe('krea2-t2i').requires[0].match
const kleinReq = recipe('flux2-klein').requires[0].match
check('Krea 2 file names count as Krea 2', ['krea2_turbo_int8_convrot.safetensors', 'krea2_raw_int8_convrot.safetensors', 'darkBeastH3Director_KREA2.safetensors'].every((n) => kreaReq.test(n)))
check('a Flux.1 Krea file is not a Krea 2 model', !kreaReq.test('flux1-krea-dev_fp8_scaled.safetensors'))
check('Klein 4B counts, Klein 9B doesn’t', kleinReq.test('flux-2-klein-4b.safetensors') && !kleinReq.test('flux-2-klein-base-9b.safetensors'))

console.log('installed files')
const anime = BUILTIN_STYLES.find((s) => s.id === 'anime')
const manga = BUILTIN_STYLES.find((s) => s.id === 'manga')
const ckpt = anime.files.find((f) => f.role === 'model')
const lora = anime.files.find((f) => f.key === 'lora:screencap')
const L = (folder, name, meta) => ({ folder, name, path: `C:/m/${folder}/${name}`, size: 1, kind: folder === 'loras' ? 'lora' : 'checkpoint', ...(meta ? { meta: { source: 'civitai', name, trainedWords: [], tags: [], nsfw: false, ...meta } } : {}) })
check('found by Civitai version', matchLocal(ckpt, [L('checkpoints', 'renamed.safetensors', { versionId: 1714002 })])?.name === 'renamed.safetensors')
check('found by SHA-256', matchLocal(ckpt, [L('checkpoints', 'x.safetensors', { sha256: ckpt.sha256.toUpperCase() })])?.name === 'x.safetensors')
check('found by name in a subfolder', matchLocal(ckpt, [L('checkpoints', 'Illustrious/plantMilkModelSuite_walnut.safetensors')])?.name === 'Illustrious/plantMilkModelSuite_walnut.safetensors')
check('not found in another folder', !matchLocal(ckpt, [L('loras', 'plantMilkModelSuite_walnut.safetensors')]))
const alt = localFor(ckpt, [L('checkpoints', 'Illustrious-XL-v2.0.safetensors')])
check('Illustrious XL 2.0 stands in for Plant Milk', alt?.alternative === 'Illustrious XL 2.0')

console.log('applying')
const local = [L('checkpoints', 'plantMilkModelSuite_walnut.safetensors'), L('loras', 'anime_screencap-IL-NOOB_v3.safetensors'), L('loras', 'qwen-image-2.1-consistency.safetensors')]
const stills = resolveStyle(anime, local, { use: 'stills' })
check('stills: the checkpoint and LoRA at its strength', stills.model === 'plantMilkModelSuite_walnut.safetensors' && stills.loras.length === 1 && stills.loras[0].strength === 0.9, JSON.stringify(stills))
check('stills: no hires fix', stills.params.hires === undefined && stills.params.sampler === 'euler_ancestral' && stills.params.clipSkip === 2)
check('stills: the style’s words and negative', stills.trigger === 'anime screencap, anime coloring' && /pale color/.test(stills.params.negative))
check('edit LoRAs stay out of the painting model', !stills.loras.some((l) => /consistency/.test(l.name)))
check('single pictures get the hires fix', resolveStyle(anime, local, { use: 'single' }).params.hires === true)
check('the edit LoRA only when switched on', styleEditLoras(anime, local).length === 0 && styleEditLoras(anime, local, ['lora:consistency'])[0]?.name === 'qwen-image-2.1-consistency.safetensors')
const partial = resolveStyle(manga, [L('checkpoints', 'plantMilkModelSuite_walnut.safetensors')], { use: 'stills' })
check('a missing LoRA is reported and its words left out', partial.missing.includes('Stylish Monochrome · Illustrious') && !/greyscale/.test(partial.trigger ?? '') && /screentone/.test(partial.trigger ?? ''), JSON.stringify(partial))
check('optional files are off by default', styleFiles(manga).every((f) => !f.optional) && styleFiles(manga, ['lora:hatching']).some((f) => f.key === 'lora:hatching'))

const sdxl = recipe('sdxl-checkpoint')
const g = sdxl.build({ prompt: 'test', model: stills.model, loras: stills.loras, ...stills.params }, { checkpoints: ['plantMilkModelSuite_walnut.safetensors'], loras: ['anime_screencap-IL-NOOB_v3.safetensors'] })
const nodes = Object.values(g.nodes)
check('the graph loads the style’s checkpoint', nodes.some((n) => n.class_type === 'CheckpointLoaderSimple' && n.inputs.ckpt_name === 'plantMilkModelSuite_walnut.safetensors'))
check('…and its LoRA at 0.9', nodes.some((n) => n.class_type === 'LoraLoader' && n.inputs.lora_name === 'anime_screencap-IL-NOOB_v3.safetensors' && n.inputs.strength_model === 0.9))
check('…with its sampler, steps and CFG', nodes.some((n) => /KSampler/.test(n.class_type) && (n.inputs.sampler_name === 'euler_ancestral' || n.inputs.sampler === 'euler_ancestral') && n.inputs.steps === 28 && n.inputs.cfg === 4.5) || nodes.some((n) => n.class_type === 'KSamplerSelect' && n.inputs.sampler_name === 'euler_ancestral'))
const cine = BUILTIN_STYLES.find((s) => s.id === 'cinematic')
const cr = resolveStyle(cine, [L('diffusion_models', 'krea2_turbo_int8_convrot.safetensors'), L('loras', 'cinematic_movie_still_krea2.safetensors')], { use: 'stills' })
const kg = recipe('krea2-t2i').build({ prompt: 'test', model: cr.model, loras: cr.loras, ...cr.params }, { diffusion_models: ['krea2_turbo_int8_convrot.safetensors'], loras: ['cinematic_movie_still_krea2.safetensors'] })
check('cinematic: Krea 2 Turbo with the movie-still LoRA', Object.values(kg.nodes).some((n) => n.class_type === 'UNETLoader' && n.inputs.unet_name === 'krea2_turbo_int8_convrot.safetensors') && Object.values(kg.nodes).some((n) => n.class_type === 'LoraLoaderModelOnly' && n.inputs.lora_name === 'cinematic_movie_still_krea2.safetensors'))

console.log('looks')
const look = (t) => imageIntent(t).style
const cases = [
  ['a painterly fantasy illustration of a knight', 'art'],
  ['storybook watercolor illustration', 'art'],
  ['dark fantasy concept art, illustrated', 'art'],
  ["children's book illustration", 'art'],
  ['anime illustration of a girl', 'anime'],
  ['an illustration of a fox', 'anime'],
  ['black and white manga panel', 'anime'],
  ['cinematic film still, 35mm', 'photo'],
  ['oil painting of a harbour', 'art']
]
for (const [t, want] of cases) check(`“${t}” → ${want}`, look(t) === want, `got ${look(t)}`)

console.log('adult models')
const model = (o) => ({ id: 1, name: 'x', nsfw: false, versions: [{ id: 1, name: 'v', baseModel: 'Illustrious', trainedWords: [], images: [], files: [] }], ...o })
check('flagged nsfw', isAdultModel(model({ nsfw: true })))
check('X / XXX bits in the level bitmask (29)', isAdultModel(model({ nsfwLevel: 29 })))
check('PG / PG-13 / R only (7) is fine', !isAdultModel(model({ nsfwLevel: 7 })))
check('“SFW+NSFW” in the name', isAdultModel(model({ name: 'Manga Art Style LoRA || SFW+NSFW' })))
check('explicit trigger words', isAdultModel(model({ versions: [{ ...model({}).versions[0], trainedWords: ['manga', 'nude body , breasts , nipples'] }] })))
check('a clean manga LoRA passes', !isAdultModel(model({ name: 'Stylish Monochrome', nsfwLevel: 15 & 7, versions: [{ ...model({}).versions[0], trainedWords: ['monochrome', 'greyscale'] }] })))
check('adult trigger words are dropped', JSON.stringify(safeTriggers(['manga', 'nude', 'screentone'])) === JSON.stringify(['manga', 'screentone']))

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
