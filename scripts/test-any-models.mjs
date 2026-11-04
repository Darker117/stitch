// "Any installed model": a model file's family read from its weights (`@shared/model-arch`), and every family recipe
// (`services/comfy/any-models.ts`) built and checked the way ComfyUI would (`validateWorkflow`) against the real node
// definitions in scripts/fixtures/object-info-any.json — cut from a real ComfyUI's /object_info:
//   node scripts/test-any-models.mjs [--fixture-from <object_info.json>]
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined)
const dir = join(root, 'node_modules', '.cache', 'stitch-test-any')
mkdirSync(dir, { recursive: true })
const fwd = (p) => join(root, p).replace(/\\/g, '/')
await build({
  stdin: {
    contents: [`export * as recipes from '${fwd('src/main/services/comfy/recipes.ts')}'`, `export * as arch from '${fwd('src/shared/model-arch.ts')}'`, `export * as wf from '${fwd('src/shared/comfy-workflows.ts')}'`].join('\n'),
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
const { recipes, arch, wf } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const section = (s) => console.log(`\n${s}`)

// ── detection ────────────────────────────────────────────────────────────────
section('a model’s family from its weights')
const H = (keys, shapes = {}, meta) => ({ keys, shapes, meta })
const U = 'model.diffusion_model.'
const cases = [
  ['SD 1.5 checkpoint', H([`${U}input_blocks.0.0.weight`, `${U}input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight`, 'cond_stage_model.transformer.text_model.final_layer_norm.weight', 'first_stage_model.decoder.conv_in.weight'], { [`${U}input_blocks.0.0.weight`]: [320, 4, 3, 3], [`${U}input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight`]: [320, 768] }), 'dreamshaper_8.safetensors', 'sd15'],
  ['SD 1.5 inpainting', H([`${U}input_blocks.0.0.weight`, `${U}input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight`], { [`${U}input_blocks.0.0.weight`]: [320, 9, 3, 3], [`${U}input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight`]: [320, 768] }), 'x.safetensors', 'sd15-inpaint'],
  ['SD 2.1', H([`${U}input_blocks.0.0.weight`, `${U}input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight`], { [`${U}input_blocks.1.1.transformer_blocks.0.attn2.to_k.weight`]: [320, 1024] }), 'v2-1_768.safetensors', 'sd2'],
  ['SDXL', H([`${U}input_blocks.0.0.weight`, `${U}label_emb.0.0.weight`], { [`${U}label_emb.0.0.weight`]: [1280, 2816] }), 'juggernautXL.safetensors', 'sdxl'],
  ['SD 3.5', H([`${U}joint_blocks.0.context_block.attn.qkv.weight`]), 'sd3.5_large.safetensors', 'sd3'],
  ['Flux.1 dev', H(['double_blocks.0.img_attn.norm.key_norm.scale', 'img_in.weight', 'guidance_in.in_layer.weight'], { 'img_in.weight': [3072, 64] }), 'flux1-dev-fp8.safetensors', 'flux1'],
  ['Flux.1 schnell', H(['double_blocks.0.img_attn.norm.key_norm.scale', 'img_in.weight'], { 'img_in.weight': [3072, 64] }), 'flux1-schnell.safetensors', 'flux1-schnell'],
  ['Flux.1 Fill', H(['double_blocks.0.img_attn.norm.key_norm.scale', 'img_in.weight', 'guidance_in.in_layer.weight'], { 'img_in.weight': [3072, 384] }), 'flux1-fill-dev.safetensors', 'flux1-fill'],
  ['Chroma', H(['double_blocks.0.img_attn.norm.key_norm.scale', 'img_in.weight', 'distilled_guidance_layer.in_proj.weight'], { 'img_in.weight': [3072, 64] }), 'chroma-unlocked-v50.safetensors', 'chroma'],
  ['HiDream', H(['caption_projection.0.linear.weight', 'double_stream_blocks.0.block.ff_i.shared_experts.w1.weight']), 'hidream_i1_dev_fp8.safetensors', 'hidream'],
  ['Lumina 2', H(['cap_embedder.1.weight', 'noise_refiner.0.attention.qkv.weight'], { 'cap_embedder.1.weight': [2304, 2304] }), 'lumina_2_model_bf16.safetensors', 'lumina2'],
  ['Z-Image', H(['cap_embedder.1.weight'], { 'cap_embedder.1.weight': [3840, 2560] }), 'z_image_turbo_bf16.safetensors', 'z-image'],
  ['AuraFlow', H([`${U}double_layers.0.attn.w1q.weight`]), 'aura_flow_0.3.safetensors', 'auraflow'],
  ['Qwen-Image 1.x', H(['txt_norm.weight', 'img_in.weight', 'transformer_blocks.0.img_mod.1.weight']), 'qwen_image_2512_fp8.safetensors', 'qwen-image'],
  ['Qwen Image 2.1 (by name)', H(['txt_norm.weight', 'img_in.weight', 'transformer_blocks.0.img_mod.1.weight']), 'qwen_image_2.1_int8.safetensors', 'qwen-image-21'],
  ['Krea 2 finetune (by name)', H(['double_stream_modulation_img.lin.weight']), 'pornmasterKrea2_turboV2FP8.safetensors', 'krea2'],
  ['Flux.2', H(['double_stream_modulation_img.lin.weight']), 'flux2-dev.safetensors', 'flux2'],
  ['Wan 2.1 t2v', H(['head.modulation', 'patch_embedding.weight'], { 'patch_embedding.weight': [1536, 16, 1, 2, 2], 'head.modulation': [1, 2, 1536] }), 'wan2.1_t2v_1.3B_fp16.safetensors', 'wan21'],
  ['Wan 2.1 i2v', H(['head.modulation', 'patch_embedding.weight', 'img_emb.proj.0.weight'], { 'patch_embedding.weight': [5120, 36, 1, 2, 2] }), 'wan2.1_i2v_480p_14B.safetensors', 'wan21-i2v'],
  ['Wan 2.2 5B', H(['head.modulation', 'patch_embedding.weight'], { 'patch_embedding.weight': [3072, 48, 1, 2, 2] }), 'wan2.2_ti2v_5B_fp16.safetensors', 'wan22-5b'],
  ['Wan 2.2 14B t2v', H(['head.modulation', 'patch_embedding.weight'], { 'patch_embedding.weight': [5120, 16, 1, 2, 2] }), 'wan2.2_t2v_high_noise_14B_fp8.safetensors', 'wan22'],
  ['Wan 2.2 14B i2v', H(['head.modulation', 'patch_embedding.weight'], { 'patch_embedding.weight': [5120, 36, 1, 2, 2] }), 'wan2.2_i2v_low_noise_14B_fp8.safetensors', 'wan22-i2v'],
  ['HunyuanVideo', H(['double_blocks.0.img_attn.norm.key_norm.scale', 'img_in.proj.weight', 'txt_in.individual_token_refiner.blocks.0.norm1.weight']), 'hunyuan_video_t2v_720p_bf16.safetensors', 'hunyuan-video'],
  ['LTX-Video', H([`${U}adaln_single.emb.timestep_embedder.linear_1.bias`, `${U}scale_shift_table`, 'vae.decoder.conv_in.conv.weight']), 'ltx-video-2b-v0.9.5.safetensors', 'ltxv'],
  ['Stable Audio Open', H(['model.model.transformer.rotary_pos_emb.inv_freq', 'pretransform.model.decoder.layers.0.weight', 'conditioner.conditioners.seconds_total.embedder.embedding.1.weight']), 'stable-audio-open-1.0.safetensors', 'stable-audio'],
  ['ACE-Step 1.0', H(['ace_step_transformer.genre_embedder.weight', 'genre_embedder.weight', 'lyric_encoder.embed.weight']), 'ace_step_v1_3.5b.safetensors', 'ace-step-1'],
  ['Hunyuan3D 2', H([`${U}latent_in.weight`, `${U}double_blocks.0.img_attn_qkv.weight`]), 'hunyuan3d-dit-v2-mv_fp16.safetensors', 'hunyuan3d-2'],
  ['nothing it knows', H(['foo.weight', 'bar.bias']), 'mystery.safetensors', 'unknown']
]
for (const [what, h, name, want] of cases) {
  const got = arch.archFromHeader(h, name)
  ok(got === want, `${what} → ${got}${got === want ? '' : ` (wanted ${want})`}`)
}
ok(JSON.stringify(arch.bundledParts(H(['cond_stage_model.x', 'first_stage_model.y', 'model.diffusion_model.z']))) === '["clip","vae"]' && arch.bundledParts(H(['model.diffusion_model.z'])).length === 0, 'a checkpoint’s own text encoder / VAE seen, a bare diffusion model has neither')
ok(Object.values(arch.ARCHES).every((a) => !a.recipe || recipes.recipeById(a.recipe)), 'every family that names a recipe names one that exists')

// ── graphs ───────────────────────────────────────────────────────────────────
const FIXTURE = join(root, 'scripts', 'fixtures', 'object-info-any.json')
// the video models of `comfy/video-models.ts` have their own test (test-video-models.mjs, ComfyUI 0.43's nodes)
const anyRecipes = recipes.RECIPES.filter((r) => r.anyModel && !['ltx2-video', 'hunyuan-video-15', 'kandinsky5-video'].includes(r.id))

// files of each family, and the encoders / VAEs they look for
const FILES = {
  checkpoints: { 'dreamshaper_8.safetensors': 'sd15', 'sd3.5_large.safetensors': 'sd3', 'lumina_2.safetensors': 'lumina2', 'aura_flow_0.3.safetensors': 'auraflow', 'stable-audio-open-1.0.safetensors': 'stable-audio', 'ace_step_v1_3.5b.safetensors': 'ace-step-1', 'hunyuan3d-dit-v2-mv_fp16.safetensors': 'hunyuan3d-2', 'ltx-video-2b-v0.9.5.safetensors': 'ltxv' },
  diffusion_models: { 'flux1-dev-fp8.safetensors': 'flux1', 'chroma-unlocked-v50.safetensors': 'chroma', 'hidream_i1_dev_fp8.safetensors': 'hidream', 'z_image_turbo_bf16.safetensors': 'z-image', 'qwen_image_2512_fp8.safetensors': 'qwen-image', 'wan2.1_t2v_1.3B_fp16.safetensors': 'wan21', 'wan2.1_i2v_480p_14B_fp8.safetensors': 'wan21-i2v', 'wan2.2_ti2v_5B_fp16.safetensors': 'wan22-5b', 'wan2.2_i2v_high_noise_14B_fp8.safetensors': 'wan22-i2v', 'wan2.2_i2v_low_noise_14B_fp8.safetensors': 'wan22-i2v', 'hunyuan_video_t2v_720p_bf16.safetensors': 'hunyuan-video' }
}
const bundles = { 'dreamshaper_8.safetensors': ['clip', 'vae'], 'sd3.5_large.safetensors': ['vae'], 'lumina_2.safetensors': ['clip', 'vae'], 'aura_flow_0.3.safetensors': ['clip', 'vae'], 'stable-audio-open-1.0.safetensors': ['vae'], 'ace_step_v1_3.5b.safetensors': ['clip', 'vae'], 'hunyuan3d-dit-v2-mv_fp16.safetensors': ['clip', 'vae'], 'ltx-video-2b-v0.9.5.safetensors': ['vae'] }
const models = {
  checkpoints: Object.keys(FILES.checkpoints),
  diffusion_models: Object.keys(FILES.diffusion_models),
  text_encoders: ['clip_l.safetensors', 'clip_g.safetensors', 't5xxl_fp8_e4m3fn_scaled.safetensors', 'clip_l_hidream.safetensors', 'clip_g_hidream.safetensors', 'llama_3.1_8b_instruct_fp8_scaled.safetensors', 'gemma_2_2b_fp16.safetensors', 'qwen_3_4b.safetensors', 'qwen_2.5_vl_7b_fp8_scaled.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', 'llava_llama3_fp8_scaled.safetensors', 't5_base.safetensors'],
  vae: ['ae.safetensors', 'qwen_image_vae.safetensors', 'wan_2.1_vae.safetensors', 'wan2.2_vae.safetensors', 'hunyuan_video_vae_bf16.safetensors'],
  clip_vision: ['clip_vision_h.safetensors'],
  loras: ['test_lora.safetensors']
}
recipes.setArchLookup((folder, name) => {
  const a = FILES[folder === 'unet' ? 'diffusion_models' : folder]?.[name]
  return a ? { arch: a, bundles: bundles[name] } : undefined
})

if (arg('--fixture-from')) {
  // the node definitions these graphs use, cut from a real ComfyUI (file lists replaced by the test's own)
  const info = JSON.parse(readFileSync(arg('--fixture-from'), 'utf8'))
  const used = new Set()
  const VARIANTS = [{}, { loras: [{ name: 'test_lora.safetensors', strength: 0.8 }], hires: true }, { initImage: 'stitch/i.png' }, { firstFrame: 'stitch/test.png', left: 'stitch/l.png' }, ...Object.keys(FILES.diffusion_models).map((model) => ({ model, firstFrame: 'stitch/test.png' }))]
  for (const r of anyRecipes) for (const v of VARIANTS) for (const n of Object.values(r.build({ prompt: 'x', image: 'stitch/test.png', ...v }, models).nodes)) used.add(n.class_type)
  const cut = Object.fromEntries([...used].filter((c) => info[c]).map((c) => [c, info[c]]))
  // without the PC's own file lists (the test puts its own names in)
  for (const def of Object.values(cut)) for (const sec of ['required', 'optional']) for (const [k, v] of Object.entries(def.input?.[sec] ?? {})) {
    if (!/^(ckpt_name|unet_name|clip_name\d?|vae_name|lora_name|image|model_name|upscale_model)$/.test(k)) continue
    if (Array.isArray(v[0])) v[0] = []
    else if (v[1] && Array.isArray(v[1].options)) v[1].options = []
  }
  mkdirSync(dirname(FIXTURE), { recursive: true })
  writeFileSync(FIXTURE, JSON.stringify(cut))
  console.log(`\nfixture: ${Object.keys(cut).length} node classes → ${FIXTURE}${[...used].filter((c) => !info[c]).length ? ` (not in that ComfyUI: ${[...used].filter((c) => !info[c]).join(', ')})` : ''}`)
}

section('every family recipe, as ComfyUI would check it')
if (!existsSync(FIXTURE)) console.log('  skipped — no fixture (node scripts/test-any-models.mjs --fixture-from <object_info.json>)')
else {
  const info = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  // the test's file names stand in for ComfyUI's own lists
  const FILE_INPUT = /^(ckpt_name|unet_name|clip_name\d?|vae_name|lora_name)$/
  for (const def of Object.values(info)) for (const sec of ['required', 'optional']) for (const [k, v] of Object.entries(def.input?.[sec] ?? {})) {
    if (!FILE_INPUT.test(k)) continue
    const all = Object.values(models).flat()
    if (Array.isArray(v[0])) v[0] = [...new Set([...v[0], ...all])]
    else if (v[1] && Array.isArray(v[1].options)) v[1].options = [...new Set([...v[1].options, ...all])]
  }
  const upload = (g, i) => i.node && /^(image)$/.test(i.input ?? '') && g[i.node]?.class_type === 'LoadImage'
  const check = (r, extra, what) => {
    const p = { prompt: 'a lighthouse on a cliff at dusk, waves below', image: 'stitch/test.png', ...extra }
    let g
    try {
      g = r.build(p, models).nodes
    } catch (err) {
      return ok(false, `${r.id} ${what}: building threw ${err?.message ?? err}`)
    }
    const errors = wf.validateWorkflow(g, info).issues.filter((i) => i.level === 'error' && !upload(g, i))
    ok(!errors.length, `${r.id} ${what} (${Object.keys(g).length} nodes)${errors.length ? ' — ' + errors.slice(0, 4).map((i) => i.message).join(' | ') : ''}`)
    return g
  }
  for (const r of anyRecipes) {
    const g = check(r, {}, '')
    if (r.kind === 'image') {
      check(r, { loras: [{ name: 'test_lora.safetensors', strength: 0.8 }], hires: true }, 'with a LoRA + hires fix')
      check(r, { initImage: 'stitch/init.png', denoise: 0.6 }, 'image to image')
    }
    if (r.id === 'any-wan') {
      for (const [file, label] of [['wan2.1_i2v_480p_14B_fp8.safetensors', '2.1 image to video'], ['wan2.2_ti2v_5B_fp16.safetensors', '2.2 5B'], ['wan2.2_i2v_high_noise_14B_fp8.safetensors', '2.2 14B pair']]) {
        const gg = check(r, { model: file, firstFrame: 'stitch/start.png' }, label)
        if (label === '2.2 14B pair' && gg) ok(Object.values(gg).filter((n) => n.class_type === 'KSamplerAdvanced').length === 2 && Object.values(gg).some((n) => n.class_type === 'UNETLoader' && /low_noise/.test(n.inputs.unet_name)), 'Wan 2.2 14B renders with its high- then its low-noise model')
        if (label === '2.1 image to video' && gg) ok(Object.values(gg).some((n) => n.class_type === 'CLIPVisionEncode') && Object.values(gg).some((n) => n.class_type === 'WanImageToVideo'), 'Wan 2.1 i2v sees the start picture through CLIP vision')
      }
    }
    if (r.id === 'any-ltxv') check(r, { firstFrame: 'stitch/start.png' }, 'image to video')
    if (r.id === 'any-hunyuan3d') {
      const gg = check(r, { left: 'stitch/l.png', back: 'stitch/b.png', right: 'stitch/r.png' }, 'multi-view')
      if (gg) ok(Object.values(gg).some((n) => n.class_type === 'Hunyuan3Dv2ConditioningMultiView'), 'sides and back → the multi-view conditioning')
    }
    if (r.id === 'any-flux1' && g) ok(Object.values(g).some((n) => n.class_type === 'FluxGuidance') && Object.values(g).some((n) => n.class_type === 'DualCLIPLoader' && n.inputs.type === 'flux'), 'Flux.1: its two encoders and distilled guidance')
    if (r.id === 'any-sd15' && g) ok(Object.values(g).some((n) => n.class_type === 'CheckpointLoaderSimple') && !Object.values(g).some((n) => /CLIPLoader/.test(n.class_type)), 'SD 1.5: everything from the checkpoint')
    if (r.id === 'any-sd3' && g) ok(Object.values(g).some((n) => n.class_type === 'TripleCLIPLoader'), 'SD 3.5 without encoders in its checkpoint gets the three of them')
  }
  // a file's own defaults
  const flux = anyRecipes.find((r) => r.id === 'any-flux1')
  const schnell = Object.values(flux.build({ prompt: 'x', model: 'flux1-dev-fp8.safetensors' }, { ...models, diffusion_models: [...models.diffusion_models, 'flux1-schnell.safetensors'] }).nodes).find((n) => n.class_type === 'KSampler')
  ok(schnell?.inputs.steps === 20, 'Flux.1 dev: 20 steps')
  const fast = Object.values(flux.build({ prompt: 'x', model: 'flux1-schnell.safetensors' }, { ...models, diffusion_models: [...models.diffusion_models, 'flux1-schnell.safetensors'] }).nodes).find((n) => n.class_type === 'KSampler')
  ok(fast?.inputs.steps === 4, 'Flux.1 schnell: its own 4 steps while the family default is untouched')
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
