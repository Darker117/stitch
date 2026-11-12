// MiniMax H3 Image (recipe `minimax-h3-image`): one model that paints from words and edits with reference pictures.
// The graphs are built and checked the way ComfyUI 0.45 would (`validateWorkflow`) against its real node definitions
// (scripts/fixtures/object-info-h3-image.json, cut from a real /object_info with the file lists emptied), plus what
// keeps it apart from the H3 video models that share its name and encoder.
//   node scripts/test-h3-image.mjs
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'h3image-'))
const src = (p) => join(root, p).replace(/\\/g, '/')
await build({
  stdin: {
    contents: [
      `export * as recipes from '${src('src/main/services/comfy/recipes.ts')}'`,
      `export * as wf from '${src('src/shared/comfy-workflows.ts')}'`,
      `export * as arch from '${src('src/shared/model-arch.ts')}'`,
      `export * as styles from '${src('src/shared/image-styles.ts')}'`,
      `export * as text from '${src('src/shared/text-layout.ts')}'`,
      `export * as tags from '${src('src/shared/ref-tags.ts')}'`
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [{ name: 'shared', setup: (b) => b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' })) }]
})
const { recipes, wf, arch, styles, text, tags } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what, detail) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  }
}
const section = (name) => console.log(`\n${name}`)

const INT8 = 'minimax_h3_image_pruned_int8_convrot.safetensors'
const W4A8 = 'minimax_h3_image_pruned_w4a8.safetensors'
const M = {
  diffusion_models: [W4A8, INT8, 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 'fasth3_omniref_8step_pruned_int8_convrot.safetensors'],
  text_encoders: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'qwen3vl_8b_int8_convrot.safetensors'],
  vae: ['minimax_h3_video_vae_fp16.safetensors', 'minimax_h3_audio_vae_fp32.safetensors', 'minimax_h3_image_vae_fp16.safetensors'],
  loras: ['h3_image_style.safetensors'],
  __nodes: ['MiniMaxH3ImageConditioning']
}
const unmet = (r, m) => r.requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name || f.endsWith('/' + q.name) : q.match.test(f))))
const nodes = (g) => Object.values(g.nodes)
const byClass = (g, c) => nodes(g).filter((n) => n.class_type === c)
const one = (g, c) => byClass(g, c)[0]
const r = recipes.recipeById('minimax-h3-image')
const defaults = Object.fromEntries(r.params.filter((p) => p.default !== undefined).map((p) => [p.key, p.default]))

// the fixture with this test's files listed, as a ComfyUI that has them would
const info = JSON.parse(readFileSync(join(root, 'scripts/fixtures/object-info-h3-image.json'), 'utf8'))
const combo = (cls, key, files) => {
  const spec = info[cls].input.required[key]
  if (Array.isArray(spec[0])) spec[0] = files
  else spec[1].options = files
}
combo('UNETLoader', 'unet_name', M.diffusion_models)
combo('CLIPLoader', 'clip_name', M.text_encoders)
combo('VAELoader', 'vae_name', M.vae)
combo('LoadImage', 'image', ['a.png', 'b.png', 'c.png'])
combo('LoraLoaderModelOnly', 'lora_name', M.loras)
const validate = (g, what) => {
  const { issues, missingClasses } = wf.validateWorkflow(g.nodes, info)
  const errors = issues.filter((i) => i.level === 'error')
  ok(!missingClasses.length && !errors.length, `${what}: ComfyUI 0.45 would take it`, [...missingClasses, ...errors.map((e) => e.message)].slice(0, 4))
}

section('the recipe')
{
  ok(r && r.kind === 'image' && r.mode === 'reference' && r.refs?.syntax === 'h3', 'built in: an image model that also takes pictures, <Picture n> its words')
  const images = r.params.find((p) => p.key === 'images')
  ok(images?.type === 'images' && !images.required && images.maxItems === 16, 'pictures are optional, up to 16')
  ok(!r.params.some((p) => p.key === 'negative' || p.key === 'cfg'), 'no negative prompt, no CFG knob (distilled, guidance 1)')
  ok(unmet(r, M).length === 0, 'available with the model, H3’s encoder, its VAE and ComfyUI 0.45’s node')
  ok(unmet(r, { ...M, __nodes: [] }).length === 1, 'an older ComfyUI: not available')
  ok(unmet(r, { ...M, vae: M.vae.slice(0, 2) }).length === 1, 'H3’s video VAE doesn’t stand in for the image VAE')
  ok(unmet(r, { ...M, diffusion_models: M.diffusion_models.slice(2) }).length === 1, 'FastH3 isn’t the image model')
}

section('text to image')
{
  const g = r.build({ ...defaults, prompt: 'A plush fox above a summer meadow', aspect: '16:9', quality: '4', seed: 7 }, M)
  validate(g, 'text to image')
  const c = one(g, 'MiniMaxH3ImageConditioning').inputs
  ok(c.prompt === 'A plush fox above a summer meadow' && !Object.keys(c).some((k) => k.startsWith('images.')), 'the prompt as written, no pictures')
  ok(c.width % 32 === 0 && c.height % 32 === 0 && Math.abs(c.width * c.height - 4 * 1024 * 1024) < 200_000 && c.width > c.height, '16:9 at 4 MP on the 32 px grid', [c.width, c.height])
  const k = one(g, 'KSampler').inputs
  ok(k.steps === 6 && k.cfg === 1 && k.sampler_name === 'euler' && k.scheduler === 'simple' && k.denoise === 1 && k.seed === 7, '6 euler steps at guidance 1, as the template')
  ok(one(g, 'ConditioningZeroOut') && k.negative[0] !== k.positive[0], 'the negative side is the zeroed conditioning')
  ok(one(g, 'UNETLoader').inputs.unet_name === INT8, 'the int8 build first')
  ok(one(g, 'CLIPLoader').inputs.type === 'minimax' && one(g, 'CLIPLoader').inputs.clip_name === 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'H3’s Qwen3-VL 32B encoder')
  ok(one(g, 'VAELoader').inputs.vae_name === 'minimax_h3_image_vae_fp16.safetensors' && byClass(g, 'VAELoader').length === 1, 'the image VAE, not the video one')
  const big = one(r.build({ ...defaults, prompt: 'x', aspect: '16:9', quality: '16' }, M), 'MiniMaxH3ImageConditioning').inputs
  ok(big.width === 5472 && big.height === 3072, 'native 16:9 is 5472 × 3072', [big.width, big.height])
  const small = one(r.build({ ...defaults, prompt: 'x', aspect: '1:1', quality: '1' }, M), 'MiniMaxH3ImageConditioning').inputs
  ok(small.width * small.height >= 2 * 1024 * 1024 * 0.95, 'another model’s 1 MP setting is lifted to 2 MP (it falls apart below)', [small.width, small.height])
  const exact = one(r.build({ ...defaults, prompt: 'x', width: 2000, height: 3000 }, M), 'MiniMaxH3ImageConditioning').inputs
  ok(exact.width === 2016 && exact.height === 3008, 'an exact size snaps to 32', [exact.width, exact.height])
  const picked = r.build({ ...defaults, prompt: 'x', model: W4A8, loras: [{ name: 'h3_image_style.safetensors', strength: 0.8 }], batchSize: 3 }, M)
  validate(picked, 'a picked build, a LoRA, a batch')
  ok(one(picked, 'UNETLoader').inputs.unet_name === W4A8 && one(picked, 'LoraLoaderModelOnly') && one(picked, 'RepeatLatentBatch')?.inputs.amount === 3, 'the w4a8 build when picked, the LoRA on the model, three at once')
  ok(one(r.build({ ...defaults, prompt: 'x', model: 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors' }, M), 'UNETLoader').inputs.unet_name === INT8, 'a video model left in the setting is never loaded as the image model')
}

section('editing with pictures')
{
  const g = r.build({ ...defaults, prompt: 'Replace the taxi in <Picture 1> with the truck from <image2>', images: ['a.png', 'b.png'], sizeFrom: 'reference' }, M)
  validate(g, 'an edit with two pictures')
  const c = one(g, 'MiniMaxH3ImageConditioning').inputs
  ok(Array.isArray(c['images.image_1']) && Array.isArray(c['images.image_2']) && byClass(g, 'LoadImage').length === 2, 'each picture goes in as image_1, image_2')
  ok(c.width === 0 && c.height === 0, 'Match first picture: the node takes its size')
  ok(c.prompt === 'Replace the taxi in <Picture 1> with the truck from <Picture 2>', 'Qwen’s <image2> wording is read as <Picture 2>', c.prompt)
  const sized = one(r.build({ ...defaults, prompt: 'x', images: ['a.png'], aspect: '3:4', quality: '4' }, M), 'MiniMaxH3ImageConditioning').inputs
  ok(sized.width > 0 && sized.height > sized.width, 'Use aspect ratio: the edit comes out in that shape')
  const many = r.build({ ...defaults, prompt: 'x', images: Array.from({ length: 20 }, (_, i) => ['a.png', 'b.png', 'c.png'][i % 3]) }, M)
  ok(byClass(many, 'LoadImage').length === 16, 'sixteen pictures at most')
  const t = tags.translateRefTags('Put @image2’s hat on the person in @image1', r.refs.syntax, { images: 2, audios: 0, videos: 0 })
  ok(t.text === 'Put <Picture 2>’s hat on the person in <Picture 1>', '@image tags become <Picture n> at dispatch', t.text)
}

section('kept apart from the H3 video models')
{
  const fast = recipes.recipeById('h3-fast')
  const only = { ...M, diffusion_models: [INT8, W4A8] }
  ok(unmet(fast, only).some((q) => q.folder === 'diffusion_models'), 'the image model alone doesn’t make FastH3 available')
  ok(arch.archFromHeader({ keys: [], shapes: {} }, INT8) === 'h3-image' && arch.ARCHES['h3-image'].recipe === 'minimax-h3-image', 'its file reads as MiniMax H3 Image')
  ok(arch.archFromHeader({ keys: [], shapes: {} }, 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors') === 'h3', 'FastH3 still reads as MiniMax H3')
  ok(styles.baseFits(r.baseModelMatch, 'MiniMax H3 Image') && !styles.baseFits(r.baseModelMatch, 'MiniMax H3'), 'its LoRAs are its own, not the video model’s')
  ok(!styles.baseFits(fast.baseModelMatch, 'MiniMax H3 Image'), 'and FastH3 doesn’t take them')
  ok(text.textSkill('minimax-h3-image') === 'prose', 'it letters from words')
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
