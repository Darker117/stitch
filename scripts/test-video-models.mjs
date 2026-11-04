// The video models beyond H3 (`services/comfy/video-models.ts`: LTX-2 / 2.3 / 2.5, HunyuanVideo 1.5, Kandinsky 5; and
// `any-models.ts` Wan 2.2 with its 4-step LoRAs, LTX-Video distilled): their families read from the files (safetensors
// and GGUF), and every graph built and checked the way ComfyUI 0.43 would (`validateWorkflow`) against real node
// definitions in scripts/fixtures/object-info-video.json — cut from a real ComfyUI's /object_info:
//   node scripts/test-video-models.mjs [--fixture-from <object_info.json>]
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined)
const dir = join(root, 'node_modules', '.cache', 'stitch-test-video')
mkdirSync(dir, { recursive: true })
const fwd = (p) => join(root, p).replace(/\\/g, '/')
await build({
  stdin: {
    contents: [
      `export * as recipes from '${fwd('src/main/services/comfy/recipes.ts')}'`,
      `export * as video from '${fwd('src/main/services/comfy/video-models.ts')}'`,
      `export * as arch from '${fwd('src/shared/model-arch.ts')}'`,
      `export * as wf from '${fwd('src/shared/comfy-workflows.ts')}'`,
      `export * as gguf from '${fwd('src/main/services/llama/gguf.ts')}'`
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
const { recipes, video, arch, wf, gguf } = await import(pathToFileURL(join(dir, 'b.mjs')).href)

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
section('the new families from their weights')
const H = (keys, shapes = {}) => ({ keys, shapes })
const U = 'model.diffusion_model.'
const cases = [
  ['LTX-2.5 (audio + video)', H([`${U}adaln_single.emb.timestep_embedder.linear_1.bias`, `${U}scale_shift_table`, `${U}audio_adaln_single.linear.weight`]), 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors', 'ltx2'],
  ['LTX-2.3 checkpoint', H([`${U}adaln_single.emb.timestep_embedder.linear_1.bias`, `${U}scale_shift_table`, `${U}audio_adaln_single.linear.weight`, 'vae.decoder.conv_in.conv.weight']), 'ltx-2.3-22b-distilled-fp8.safetensors', 'ltx2'],
  ['LTX-Video 0.9.8 stays LTX-Video', H([`${U}adaln_single.emb.timestep_embedder.linear_1.bias`, `${U}scale_shift_table`]), 'ltxv-2b-0.9.8-distilled.safetensors', 'ltxv'],
  ['HunyuanVideo 1.5', H(['img_in.proj.weight', 'txt_in.individual_token_refiner.blocks.0.norm1.weight', 'cond_type_embedding.weight', 'vision_in.proj.0.weight']), 'hunyuanvideo1.5_480p_i2v_step_distilled_fp8_scaled.safetensors', 'hunyuan-video-15'],
  ['HunyuanVideo (1.0) stays itself', H(['img_in.proj.weight', 'txt_in.individual_token_refiner.blocks.0.norm1.weight']), 'hunyuan_video_t2v_720p_bf16.safetensors', 'hunyuan-video'],
  ['Kandinsky 5 Lite video', H(['visual_transformer_blocks.0.cross_attention.key_norm.weight', 'visual_embeddings.in_layer.bias'], { 'visual_embeddings.in_layer.bias': [1792] }), 'kandinsky5lite_t2v_sft_5s.safetensors', 'kandinsky5'],
  ['Kandinsky 5 image model is not a video model', H(['visual_transformer_blocks.0.cross_attention.key_norm.weight', 'visual_embeddings.in_layer.bias'], { 'visual_embeddings.in_layer.bias': [2560] }), 'kandinsky5lite_t2i.safetensors', 'unknown']
]
for (const [what, h, name, want] of cases) {
  const got = arch.archFromHeader(h, name)
  ok(got === want, `${what} → ${got}${got === want ? '' : ` (wanted ${want})`}`)
}
section('…and from a name alone (files whose tensors say nothing)')
for (const [name, want] of [
  ['ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf', 'ltx2'],
  ['ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf', 'ltx2'],
  ['ltxv-2b-0.9.8-distilled.safetensors', 'ltxv'],
  ['hunyuanvideo1.5_480p_t2v_cfg_distilled_fp8_scaled.safetensors', 'hunyuan-video-15'],
  ['kandinsky5lite_i2v_5s.safetensors', 'kandinsky5'],
  ['wan2.2_ti2v_5B_fp16.safetensors', 'wan22-5b'],
  ['wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', 'wan22-i2v'],
  ['wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors', 'wan22'],
  ['dreamshaper_8.safetensors', 'unknown']
]) {
  const got = arch.archFromName(name)
  ok(got === want, `${name} → ${got}${got === want ? '' : ` (wanted ${want})`}`)
}
ok(Object.values(arch.ARCHES).every((a) => !a.recipe || recipes.recipeById(a.recipe)), 'every family that names a recipe names one that exists')

section('a GGUF diffusion model’s tensors (read like a safetensors header)')
{
  // a tiny GGUF v3: one string key, two tensors (GGUF stores dimensions innermost first)
  const parts = []
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b) }
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b) }
  const str = (s) => { u64(Buffer.byteLength(s)); parts.push(Buffer.from(s)) }
  u32(0x46554747); u32(3); u64(2); u64(1)
  str('general.architecture'); u32(8); str('ltxv')
  str('audio_adaln_single.linear.weight'); u32(2); u64(2048); u64(12288); u32(1); u64(0)
  str('adaln_single.emb.timestep_embedder.linear_1.bias'); u32(1); u64(4096); u32(0); u64(64)
  const file = join(dir, 'tiny.gguf')
  writeFileSync(file, Buffer.concat([...parts, Buffer.alloc(256)]))
  const { kv, tensors } = await gguf.readGgufTensorsAsync(file)
  ok(kv.get('general.architecture') === 'ltxv' && tensors.length === 2, 'its metadata and both tensors read')
  ok(JSON.stringify(tensors[0][1]) === '[12288,2048]', `shapes in PyTorch order (${JSON.stringify(tensors[0][1])})`)
  ok(arch.archFromHeader({ keys: tensors.map(([k]) => k), shapes: {} }, 'x.gguf') === 'ltx2', 'its family read from its tensors: LTX-2')
  ok((await gguf.readGgufKvAsync(file)).get('general.architecture') === 'ltxv', 'the text engine’s metadata reader still reads it')
}
rmSync(dir, { recursive: true, force: true })

// ── graphs ───────────────────────────────────────────────────────────────────
const FIXTURE = join(root, 'scripts', 'fixtures', 'object-info-video.json')
const FILES = {
  checkpoints: { 'ltx-2.3-22b-distilled-fp8.safetensors': 'ltx2', 'ltx-2.3-22b-dev-fp8.safetensors': 'ltx2', 'ltxv-2b-0.9.8-distilled.safetensors': 'ltxv' },
  diffusion_models: {
    'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors': 'ltx2',
    'hunyuanvideo1.5_480p_i2v_step_distilled_fp8_scaled.safetensors': 'hunyuan-video-15',
    'hunyuanvideo1.5_480p_t2v_cfg_distilled_fp8_scaled.safetensors': 'hunyuan-video-15',
    'kandinsky5lite_t2v_sft_5s.safetensors': 'kandinsky5',
    'kandinsky5lite_i2v_5s.safetensors': 'kandinsky5',
    'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors': 'wan22-i2v',
    'wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors': 'wan22-i2v',
    'wan2.2_ti2v_5B_fp16.safetensors': 'wan22-5b'
  },
  unet_gguf: { 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf': 'ltx2', 'ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf': 'ltx2' }
}
const bundles = { 'ltx-2.3-22b-distilled-fp8.safetensors': ['vae'], 'ltx-2.3-22b-dev-fp8.safetensors': ['vae'], 'ltxv-2b-0.9.8-distilled.safetensors': ['vae'] }
const models = {
  checkpoints: Object.keys(FILES.checkpoints),
  diffusion_models: Object.keys(FILES.diffusion_models),
  unet_gguf: Object.keys(FILES.unet_gguf),
  text_encoders: ['gemma_3_12B_it_fp4_mixed.safetensors', 'ltx-2.3-22b-distilled_embeddings_connectors.safetensors', 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors', 'qwen_2.5_vl_7b_fp8_scaled.safetensors', 'byt5_small_glyphxl_fp16.safetensors', 'clip_l.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', 't5xxl_fp8_e4m3fn_scaled.safetensors'],
  vae: ['ltx-2.3-22b-distilled_video_vae.safetensors', 'ltx-2.3-22b-distilled_audio_vae.safetensors', 'ltx-2.5-video-vae-bf16.safetensors', 'ltx-2.5-audio-vae-bf16.safetensors', 'hunyuanvideo15_vae_fp16.safetensors', 'hunyuan_video_vae_bf16.safetensors', 'wan_2.1_vae.safetensors', 'wan2.2_vae.safetensors'],
  latent_upscale_models: ['ltx-2.3-spatial-upscaler-x2-1.1.safetensors', 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors'],
  clip_vision: ['sigclip_vision_patch14_384.safetensors'],
  loras: ['wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors', 'wan2.2_i2v_lightx2v_4steps_lora_v1_low_noise.safetensors', 'hunyuanvideo1.5_t2v_480p_lightx2v_4step_lora_rank_32_bf16.safetensors', 'ltx-2.3-22b-distilled-lora-384-1.1.safetensors', 'mvmt_ltx_25_500.safetensors']
}
recipes.setArchLookup((folder, name) => {
  const f = folder === 'unet' ? 'diffusion_models' : folder
  const a = FILES[f]?.[name] ?? (f === 'diffusion_models' ? FILES.unet_gguf[name] : undefined)
  return a ? { arch: a, bundles: bundles[name] } : undefined
})
const IDS = [video.LTX2_RECIPE, video.HUNYUAN15_RECIPE, video.KANDINSKY5_RECIPE, 'any-wan', 'any-ltxv']
const R = Object.fromEntries(IDS.map((id) => [id, recipes.recipeById(id)]))
ok(IDS.every((id) => R[id]), `every recipe is registered (${IDS.join(', ')})`)
ok([...video.ENCODER_SPLIT_RECIPES].every((id) => recipes.recipeById(id)), 'every recipe that borrows a GPU for its text encoder exists')
ok(recipes.requiredNodeClasses().includes('UnetLoaderGGUF'), 'the queue asks each ComfyUI whether it has ComfyUI-GGUF')

const VARIANTS = {
  [video.LTX2_RECIPE]: [
    [{ model: 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf' }, 'LTX-2.3 GGUF, text to video (two stages)'],
    [{ model: 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf', firstFrame: 'stitch/start.png' }, 'picture to video'],
    [{ firstFrame: 'stitch/start.png', lastFrame: 'stitch/end.png' }, 'first + last picture'],
    [{ model: 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf', firstFrame: 'stitch/start.png', voiceGuide: 'stitch/line.flac', duration: 6 }, 'lips to a voice line'],
    [{ model: 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors', loras: [{ name: 'mvmt_ltx_25_500.safetensors', strength: 0.8 }] }, 'LTX-2.5 split files with a LoRA'],
    [{ model: 'ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf' }, 'LTX-2.5 GGUF'],
    [{ model: 'ltx-2.3-22b-distilled-fp8.safetensors' }, 'LTX-2.3 all-in-one checkpoint'],
    [{ model: 'ltx-2.3-22b-dev-fp8.safetensors' }, 'LTX-2.3 dev (one stage, its own CFG)'],
    [{ splitGpus: true }, 'text encoder on the other GPU']
  ],
  [video.HUNYUAN15_RECIPE]: [
    [{}, 'text to video (4-step LoRA)'],
    [{ firstFrame: 'stitch/start.png' }, 'picture to video (step-distilled)'],
    [{ splitGpus: true }, 'text encoder on the other GPU']
  ],
  [video.KANDINSKY5_RECIPE]: [
    [{}, 'text to video'],
    [{ firstFrame: 'stitch/start.png' }, 'picture to video']
  ],
  'any-wan': [
    [{ model: 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', firstFrame: 'stitch/start.png' }, '2.2 14B picture to video, 4 steps'],
    [{ model: 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', firstFrame: 'stitch/start.png', lastFrame: 'stitch/end.png' }, '2.2 14B first + last picture'],
    [{ model: 'wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors', firstFrame: 'stitch/start.png', fast: false }, '2.2 14B without the 4-step LoRAs'],
    [{ model: 'wan2.2_ti2v_5B_fp16.safetensors', splitGpus: true }, '2.2 5B, text encoder on the other GPU']
  ],
  'any-ltxv': [
    [{}, 'LTX-Video 2B distilled'],
    [{ firstFrame: 'stitch/start.png' }, 'LTX-Video picture to video']
  ]
}
const builds = []
for (const id of IDS) for (const [v, what] of VARIANTS[id]) builds.push([id, what, () => R[id].build({ prompt: 'a lighthouse keeper climbs the stairs, a storm outside, "almost there", thunder', duration: 5, ...v }, models).nodes])

if (arg('--fixture-from')) {
  const info = JSON.parse(readFileSync(arg('--fixture-from'), 'utf8'))
  const used = new Set()
  for (const [, , b] of builds) for (const n of Object.values(b())) used.add(n.class_type)
  const cut = Object.fromEntries([...used].filter((c) => info[c]).map((c) => [c, info[c]]))
  for (const def of Object.values(cut)) for (const sec of ['required', 'optional']) for (const [k, v] of Object.entries(def.input?.[sec] ?? {})) {
    if (!/^(ckpt_name|unet_name|clip_name\d?|vae_name|lora_name|image|model_name|text_encoder|audio)$/.test(k)) continue
    if (Array.isArray(v[0])) v[0] = []
    else if (v[1] && Array.isArray(v[1].options)) v[1].options = []
  }
  mkdirSync(dirname(FIXTURE), { recursive: true })
  writeFileSync(FIXTURE, JSON.stringify(cut))
  console.log(`\nfixture: ${Object.keys(cut).length} node classes → ${FIXTURE}${[...used].filter((c) => !info[c]).length ? ` (not in that ComfyUI: ${[...used].filter((c) => !info[c]).join(', ')})` : ''}`)
}

section('every graph, as ComfyUI 0.43 would check it')
if (!existsSync(FIXTURE)) console.log('  skipped — no fixture (node scripts/test-video-models.mjs --fixture-from <object_info.json>)')
else {
  const info = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  // ComfyUI-GGUF's loader (an extension, not in a plain ComfyUI's list)
  info.UnetLoaderGGUF ??= { input: { required: { unet_name: [[]] } }, output: ['MODEL'], output_name: ['MODEL'] }
  // a ComfyUI that renders video sees the PC's other GPU too (`--cuda-device own,other`)
  for (const c of ['SelectCLIPDevice']) if (info[c]) info[c].input.required.device[1].options = ['default', 'cpu', 'gpu:0', 'gpu:1']
  const all = Object.values(models).flat()
  for (const def of Object.values(info)) for (const sec of ['required', 'optional']) for (const [k, v] of Object.entries(def.input?.[sec] ?? {})) {
    if (!/^(ckpt_name|unet_name|clip_name\d?|vae_name|lora_name|model_name|text_encoder)$/.test(k)) continue
    if (Array.isArray(v[0])) v[0] = [...new Set([...v[0], ...all])]
    else if (v[1] && Array.isArray(v[1].options)) v[1].options = [...new Set([...v[1].options, ...all])]
  }
  const upload = (g, i) => i.node && /^(image|audio)$/.test(i.input ?? '') && /^Load(Image|Audio)$/.test(g[i.node]?.class_type ?? '')
  const graphs = {}
  for (const [id, what, b] of builds) {
    let g
    try {
      g = b()
    } catch (err) {
      ok(false, `${id} ${what}: building threw ${err?.message ?? err}`)
      continue
    }
    const errors = wf.validateWorkflow(g, info).issues.filter((i) => i.level === 'error' && !upload(g, i))
    ok(!errors.length, `${id} · ${what} (${Object.keys(g).length} nodes)${errors.length ? ' — ' + errors.slice(0, 4).map((i) => i.message).join(' | ') : ''}`)
    graphs[`${id}|${what}`] = Object.values(g)
  }
  const G = (id, what) => graphs[`${id}|${what}`] ?? []
  const has = (nodes, cls, f = () => true) => nodes.some((n) => n.class_type === cls && f(n.inputs))
  const count = (nodes, cls) => nodes.filter((n) => n.class_type === cls).length

  section('what each graph does')
  const t2v = G(video.LTX2_RECIPE, 'LTX-2.3 GGUF, text to video (two stages)')
  ok(has(t2v, 'UnetLoaderGGUF') && has(t2v, 'DualCLIPLoader', (i) => i.type === 'ltxv' && /connectors/.test(i.clip_name2)), 'LTX-2.3 GGUF: ComfyUI-GGUF’s loader, Gemma 3 + the connectors as its text encoder')
  ok(count(t2v, 'SamplerCustomAdvanced') === 2 && has(t2v, 'LTXVLatentUpsampler') && has(t2v, 'EmptyLTXVLatentVideo', (i) => i.width === 640 && i.height === 352 && i.length === 121), 'two stages: 640 × 352 first, upscaled ×2 to 1280 × 704, 121 frames for 5 s')
  ok(has(t2v, 'CreateVideo', (i) => Array.isArray(i.audio)) && has(t2v, 'LTXVAudioVAEDecode'), 'the clip carries the sound the model made')
  const lips = G(video.LTX2_RECIPE, 'lips to a voice line')
  ok(has(lips, 'LTXVAudioVAEEncode') && count(lips, 'SetLatentNoiseMask') === 2 && !has(lips, 'LTXVEmptyLatentAudio'), 'a voice line is held fixed in both stages (no sound made up)')
  ok(has(lips, 'CreateVideo', (i) => Array.isArray(i.audio) && lips.find((n) => n.class_type === 'TrimAudioDuration')) && !has(lips, 'LTXVAudioVAEDecode'), 'the clip keeps the voice line exactly as it came')
  // lead-in: the model hears silence first, and those frames are cut off the clip
  const leadIn = video.LTX2_LEAD_IN
  ok(has(lips, 'ImageFromBatch', (i) => i.batch_index === Math.round(leadIn * 24)) && has(lips, 'EmptyAudio', (i) => Math.abs(i.duration - Math.round(leadIn * 24) / 24) < 1e-9) && has(lips, 'TrimAudioDuration', (i) => i.duration === 6), `a ${leadIn} s lead-in before the line, cut off after; the sound exactly 6 s`)
  ok(has(lips, 'EmptyLTXVLatentVideo', (i) => i.length === 161), 'the render is long enough for the lead-in (161 frames = 6 s + 0.6 s)')
  const noLead = Object.values(R[video.LTX2_RECIPE].build({ prompt: 'x', duration: 6, firstFrame: 'stitch/start.png', voiceGuide: 'stitch/line.flac', leadIn: 0, model: 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf' }, models).nodes)
  ok(!has(noLead, 'ImageFromBatch') && has(noLead, 'EmptyLTXVLatentVideo', (i) => i.length === 145), 'lead-in 0 = off (the clip as long as asked)')
  ok(!has(t2v, 'ImageFromBatch') && !has(t2v, 'EmptyAudio'), 'no sound to follow = no lead-in')
  const flf = G(video.LTX2_RECIPE, 'first + last picture')
  ok(count(flf, 'LTXVAddGuide') === 2 && has(flf, 'LTXVCropGuides') && has(flf, 'LTXVAddGuide', (i) => i.frame_idx === -1), 'first + last: guides at frame 0 and the last frame, cropped before the second stage')
  const i2v = G(video.LTX2_RECIPE, 'picture to video')
  ok(count(i2v, 'LTXVImgToVideoInplace') === 2 && has(i2v, 'LTXVPreprocess'), 'picture to video: the picture in place in both stages')
  const v25 = G(video.LTX2_RECIPE, 'LTX-2.5 split files with a LoRA')
  ok(has(v25, 'CLIPLoader', (i) => i.type === 'ltxv' && /gemma4/.test(i.clip_name)) && has(v25, 'LTXVDualCFGGuider', (i) => i.video_cfg === 1 && i.audio_cfg === 1) && has(v25, 'LoraLoaderModelOnly'), 'LTX-2.5: Gemma 4 with its projections, the dual guider at CFG 1, the LoRA')
  ok(has(v25, 'VAELoader', (i) => i.vae_name === 'ltx-2.5-video-vae-bf16.safetensors') && has(v25, 'VAELoader', (i) => i.vae_name === 'ltx-2.5-audio-vae-bf16.safetensors') && has(v25, 'LatentUpscaleModelLoader', (i) => /2\.5/.test(i.model_name)), 'LTX-2.5 picks its own VAEs and upscaler, not 2.3’s')
  const ck = G(video.LTX2_RECIPE, 'LTX-2.3 all-in-one checkpoint')
  ok(has(ck, 'CheckpointLoaderSimple') && has(ck, 'LTXAVTextEncoderLoader') && has(ck, 'LTXVAudioVAELoader'), 'LTX-2.3 checkpoint: its own VAE, audio VAE and connectors')
  const dev = G(video.LTX2_RECIPE, 'LTX-2.3 dev (one stage, its own CFG)')
  ok(count(dev, 'SamplerCustomAdvanced') === 1 && has(dev, 'LTXVScheduler', (i) => i.steps === 30) && has(dev, 'LTXVDualCFGGuider', (i) => i.video_cfg === 3), 'a dev model without the distilled LoRA: one stage, 30 steps, CFG 3')
  ok(has(G(video.LTX2_RECIPE, 'text encoder on the other GPU'), 'SelectCLIPDevice', (i) => i.device === 'gpu:1') && !has(t2v, 'SelectCLIPDevice'), 'a borrowed GPU takes the text encoder (and only then)')
  const hyT = G(video.HUNYUAN15_RECIPE, 'text to video (4-step LoRA)')
  ok(has(hyT, 'LoraLoaderModelOnly', (i) => /lightx2v/.test(i.lora_name)) && has(hyT, 'BasicScheduler', (i) => i.steps === 4) && has(hyT, 'CFGGuider', (i) => i.cfg === 1) && has(hyT, 'UNETLoader', (i) => /t2v/.test(i.unet_name)), 'HunyuanVideo 1.5 text to video: the 480p t2v model with its 4-step LoRA, CFG 1')
  const hyI = G(video.HUNYUAN15_RECIPE, 'picture to video (step-distilled)')
  ok(has(hyI, 'UNETLoader', (i) => /i2v_step/.test(i.unet_name)) && has(hyI, 'BasicScheduler', (i) => i.steps === 8) && has(hyI, 'HunyuanVideo15ImageToVideo') && has(hyI, 'CLIPVisionEncode'), 'HunyuanVideo 1.5 picture to video: the step-distilled i2v model, 8 steps, SigLIP')
  const kI = G(video.KANDINSKY5_RECIPE, 'picture to video')
  ok(has(kI, 'UNETLoader', (i) => /i2v/.test(i.unet_name)) && has(kI, 'ReplaceVideoLatentFrames') && has(kI, 'NormalizeVideoLatentStart'), 'Kandinsky 5 picture to video: its i2v model, the picture’s latent back in front')
  ok(has(G(video.KANDINSKY5_RECIPE, 'text to video'), 'UNETLoader', (i) => /t2v/.test(i.unet_name)), 'Kandinsky 5 text to video: its t2v model')
  const wanFast = G('any-wan', '2.2 14B picture to video, 4 steps')
  ok(has(wanFast, 'KSamplerAdvanced', (i) => i.steps === 4 && i.cfg === 1 && i.sampler_name === 'euler') && has(wanFast, 'ModelSamplingSD3', (i) => i.shift === 5), 'Wan 2.2 14B: 4 steps, CFG 1, euler, shift 5 with lightx2v (ComfyUI’s template)')
  const loraOn = (nodes, half) => nodes.filter((n) => n.class_type === 'LoraLoaderModelOnly' && new RegExp(`${half}_noise`).test(n.inputs.lora_name)).length
  ok(loraOn(wanFast, 'high') === 1 && loraOn(wanFast, 'low') === 1, 'each half gets its own 4-step LoRA')
  ok(has(G('any-wan', '2.2 14B first + last picture'), 'WanFirstLastFrameToVideo', (i) => Array.isArray(i.end_image) && Array.isArray(i.start_image)), 'Wan 2.2 14B: first + last picture')
  ok(has(G('any-wan', '2.2 14B without the 4-step LoRAs'), 'KSamplerAdvanced', (i) => i.steps === 20) && !has(G('any-wan', '2.2 14B without the 4-step LoRAs'), 'LoraLoaderModelOnly'), 'Fast off: the full 20 steps, no LoRAs')
  ok(has(G('any-wan', '2.2 5B, text encoder on the other GPU'), 'SelectCLIPDevice', (i) => i.device === 'gpu:1'), 'Wan: a borrowed GPU takes the text encoder')
  const ltxv = G('any-ltxv', 'LTX-Video 2B distilled')
  ok(has(ltxv, 'ManualSigmas') && has(ltxv, 'SamplerCustom', (i) => i.cfg === 1), 'LTX-Video distilled: its own 8 steps, no CFG')
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
