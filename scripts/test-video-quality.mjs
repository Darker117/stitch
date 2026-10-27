// Video quality presets, the lip-sync pass and render-time estimates. Bundles the real recipes.ts (graphs for each preset
// and the lip-sync pass), lib/lip-sync.ts (the pass chained after a clip) and lib/render-eta.ts with small stubs, and runs
// them in Node — no ComfyUI, no Electron. Run: node scripts/test-video-quality.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const renderer = join(root, 'src/renderer/src')
const dir = mkdtempSync(join(tmpdir(), 'video-quality-'))
const STUBS = {
  '@/stores/gen': `const state = (globalThis.__gen ??= { recipes: [], jobs: {}, comfy: [] })
export const useGen = Object.assign((sel) => (sel ? sel(state) : state), { getState: () => state })`,
  '@/lib/api': 'export async function invoke() { throw new Error("no IPC in test") }',
  '@/stores/db': 'export const db = { get: () => undefined }\nexport async function loadCollection() {}'
}
await build({
  stdin: {
    contents: [
      `export * as recipes from '${join(root, 'src/main/services/comfy/recipes.ts').replace(/\\/g, '/')}'`,
      `export * as quality from '${join(root, 'src/shared/video-quality.ts').replace(/\\/g, '/')}'`,
      `export * as lip from '@/lib/lip-sync'`,
      `export * as eta from '@/lib/render-eta'`
    ].join('\n'),
    resolveDir: renderer,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [
    {
      name: 'stitch',
      setup(b) {
        b.onResolve({ filter: /^@\// }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : { path: join(renderer, a.path.slice(2)) + '.ts' }))
        b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
const { recipes, quality, lip, eta } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}
const node = (g, cls) => Object.values(g.nodes).find((n) => n.class_type === cls)
const models = {
  diffusion_models: ['fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 'fasth3_omniref_8step_pruned_int8_convrot.safetensors'],
  text_encoders: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'],
  vae: ['minimax_h3_video_vae_fp16.safetensors', 'minimax_h3_audio_vae_fp32.safetensors'],
  loras: [],
  checkpoints: ['LatentSync-1.6/latentsync_unet.pt', 'LatentSync-1.6/whisper/tiny.pt', 'LatentSync-1.6/vae/diffusion_pytorch_model.safetensors', 'illustrious.safetensors'],
  __nodes: ['LatentSyncEnhanced']
}
const recipe = (id) => recipes.RECIPES.find((r) => r.id === id)

console.log('presets')
{
  check('Auto: Best on 24 and 16 GB, Balanced on 12 GB, Draft on 8 GB, Balanced when unknown', quality.presetForVram(24) === 'best' && quality.presetForVram(16) === 'best' && quality.presetForVram(12) === 'balanced' && quality.presetForVram(8) === 'draft' && quality.presetForVram(undefined) === 'balanced')
  const fast = (p) => recipe('h3-fast').build({ prompt: 'x', firstFrame: 'kf.png', ...p }, models)
  const custom = fast({ videoQuality: 'custom' })
  check('Custom keeps the recipe’s own settings (480p, 10% sparse)', node(custom, 'ImageScaleToTotalPixels').inputs.megapixels === 0.4 && node(custom, 'BlockSparseAttention').inputs['selection.keep_percent'] === 10)
  check('the setting defaults to Auto (Custom’s own 480p with sparse attention is what smears)', recipe('h3-fast').params.find((x) => x.key === 'videoQuality').default === 'auto')
  const unsaid = fast({ gpuVramGb: 16 })
  check('a job that doesn’t say is Auto: 768p, full attention on 16 GB', node(unsaid, 'ImageScaleToTotalPixels').inputs.megapixels === 0.98 && !node(unsaid, 'BlockSparseAttention'))
  const ownSize = fast({ quality: '0.6', gpuVramGb: 16 })
  check('…but one that set its own resolution keeps it (Custom)', node(ownSize, 'ImageScaleToTotalPixels').inputs.megapixels === 0.6)
  const auto16 = fast({ videoQuality: 'auto', gpuVramGb: 16 })
  check('Auto on a 16 GB GPU: native 768p, full attention', node(auto16, 'ImageScaleToTotalPixels').inputs.megapixels === 0.98 && !node(auto16, 'BlockSparseAttention'))
  const auto12 = fast({ videoQuality: 'auto', gpuVramGb: 12 })
  check('Auto on a 12 GB GPU: 608p, sparse attention keeps 25%', node(auto12, 'ImageScaleToTotalPixels').inputs.megapixels === 0.6 && node(auto12, 'BlockSparseAttention').inputs['selection.keep_percent'] === 25)
  const best = fast({ videoQuality: 'best' })
  check('Best: native 768p and full attention', node(best, 'ImageScaleToTotalPixels').inputs.megapixels === 0.98 && !node(best, 'BlockSparseAttention'))
  check('the first frame is scaled with Lanczos (not nearest-exact)', node(custom, 'ImageScaleToTotalPixels').inputs.upscale_method === 'lanczos')
  const ref = (p) => recipe('h3-reference').build({ prompt: 'x', images: ['a.png'], ...p }, models)
  const refBest = ref({ videoQuality: 'best' })
  check('FastH3 Omni Best: 8 steps, full attention, references matched at full size', node(refBest, 'BasicScheduler').inputs.steps === 8 && !node(refBest, 'BlockSparseAttention') && node(refBest, 'MiniMaxH3ReferenceToVideo').inputs.ref_image_size === 'max')
  const refDraft = ref({ videoQuality: 'draft' })
  check('…Draft: 8 steps with block-sparse attention, references matched to the output', node(refDraft, 'BasicScheduler').inputs.steps === 8 && node(refDraft, 'BlockSparseAttention')?.inputs['selection.keep_percent'] === 10 && node(refDraft, 'MiniMaxH3ReferenceToVideo').inputs.ref_image_size === 'match')
  const shift = node(refDraft, 'MiniMaxH3SigmaShift')
  check('…as ComfyUI’s template runs it: video shift 12, audio shift 3, Comfy Kitchen attention, euler, guidance 1 (BasicGuider), no LoRA', shift?.inputs.shift_video === 12 && shift.inputs.shift_audio === 3 && node(refDraft, 'ModelAttentionBackend')?.inputs.attention === 'comfy kitchen attention' && node(refDraft, 'KSamplerSelect').inputs.sampler_name === 'euler' && !!node(refDraft, 'BasicGuider') && !node(refDraft, 'LoraLoaderModelOnly'))

  // H3 Reference: MiniMax's own ref2va model, next to FastH3 Omni.
  const r2Models = { ...models, diffusion_models: [...models.diffusion_models, 'minimax_h3_ref2va_pruned_int8_convrot.safetensors'], loras: ['minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors'] }
  const r2 = (p, m = r2Models) => recipe('h3-ref2va').build({ prompt: 'x', images: ['a.png'], ...p }, m)
  const r2Draft = r2({ videoQuality: 'draft' })
  check('H3 Reference is a recipe of its own, after FastH3 Omni (the Director takes the first reference model listed)', recipes.RECIPES.findIndex((r) => r.id === 'h3-ref2va') > recipes.RECIPES.findIndex((r) => r.id === 'h3-reference') && recipe('h3-ref2va').name === 'H3 Reference')
  check('H3 Reference Draft: its turbo LoRA at 4 steps, res_multistep, no Omni shift or sparse attention', node(r2Draft, 'LoraLoaderModelOnly')?.inputs.lora_name.includes('ref2v_turbo_4step') && node(r2Draft, 'BasicScheduler').inputs.steps === 4 && node(r2Draft, 'KSamplerSelect').inputs.sampler_name === 'res_multistep' && !node(r2Draft, 'MiniMaxH3SigmaShift') && !node(r2Draft, 'BlockSparseAttention'))
  const r2Best = r2({ videoQuality: 'best' })
  check('…Best: the full 20 steps without the LoRA, references at full size', node(r2Best, 'BasicScheduler').inputs.steps === 20 && !node(r2Best, 'LoraLoaderModelOnly') && node(r2Best, 'MiniMaxH3ReferenceToVideo').inputs.ref_image_size === 'max')
  check('…its ref2va model, never Omni or FastH3, even when one was picked', node(r2({ model: 'fasth3_omniref_8step_pruned_int8_convrot.safetensors', videoQuality: 'draft' }), 'UNETLoader').inputs.unet_name === 'minimax_h3_ref2va_pruned_int8_convrot.safetensors')
  check('…without its turbo LoRA installed: 20 steps at Draft too', node(r2({ videoQuality: 'draft' }, { ...r2Models, loras: [] }), 'BasicScheduler').inputs.steps === 20)
  const r2All = r2({ videoQuality: 'draft', firstFrame: 'kf.png', voiceGuide: 'v.flac', refVideo: 'prev.mp4', audios: ['voice.flac'] })
  check('…the same references and anchors as FastH3 Omni: voices, the previous shot with its sound, first frame and voice guide', !!r2All.nodes && Object.values(r2All.nodes).filter((n) => n.class_type === 'MiniMaxH3AddGuide').length === 2 && !!node(r2All, 'MiniMaxH3ReferenceToVideo').inputs['ref_videos.ref_video_0'] && !!node(r2All, 'MiniMaxH3ReferenceToVideo').inputs['ref_audios.ref_audio_0'])
  check('…it takes the same params the clips send (images, audios, refVideo, firstFrame, voiceGuide, duration, quality)', ['images', 'audios', 'refVideo', 'firstFrame', 'voiceGuide', 'duration', 'videoQuality'].every((k) => recipe('h3-ref2va').params.some((x) => x.key === k)))
}

console.log('what made clips smear')
{
  const onlyFast = { ...models, diffusion_models: ['darkBeastH3Director_darkBeastKREA2FP8_fp8.safetensors', 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors'], loras: [...models.loras] }
  const unmet = (id, m) => recipe(id).requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name : q.match.test(f))))
  check('FastH3 Omni needs its own model — FastH3 alone doesn’t make it available', unmet('h3-reference', onlyFast).length === 1 && unmet('h3-reference', models).length === 0)
  check('…and MiniMax’s ref2va model doesn’t either — it makes H3 Reference available instead', unmet('h3-reference', { ...models, diffusion_models: ['minimax_h3_ref2va_pruned_int8_convrot.safetensors'] }).length === 1 && unmet('h3-ref2va', { ...models, diffusion_models: ['minimax_h3_ref2va_pruned_int8_convrot.safetensors'] }).length === 0)
  check('…and neither FastH3 nor Omni makes H3 Reference available', unmet('h3-ref2va', models).length === 1)
  const ref = recipe('h3-reference').build({ prompt: 'x', images: ['a.png'], model: 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', videoQuality: 'draft' }, models)
  check('…and never runs FastH3 for references, even when it was picked', node(ref, 'UNETLoader').inputs.unet_name === 'fasth3_omniref_8step_pruned_int8_convrot.safetensors')
  check('FastH3 Omni samples on the simple schedule (ComfyUI’s template), not beta', node(ref, 'BasicScheduler').inputs.scheduler === 'simple')
  const nv = recipe('h3-reference').build({ prompt: 'x', images: ['a.png'], model: 'fasth3_omniref_qad_nvfp4_comfy.safetensors', videoQuality: 'draft' }, { ...models, diffusion_models: [...models.diffusion_models, 'fasth3_omniref_qad_nvfp4_comfy.safetensors'] })
  check('…the NVFP4 build when that’s the one picked', node(nv, 'UNETLoader').inputs.unet_name === 'fasth3_omniref_qad_nvfp4_comfy.safetensors')
  const fastBoth = recipe('h3-fast').build({ prompt: 'x', firstFrame: 'kf.png', videoQuality: 'best' }, { ...models, diffusion_models: ['fasth3_omniref_8step_pruned_int8_convrot.safetensors', 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors'] })
  check('FastH3 never takes the Omni model (it has “fasth3” in its name too)', node(fastBoth, 'UNETLoader').inputs.unet_name === 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors')
  check('…and the Omni model alone doesn’t make FastH3 available', unmet('h3-fast', { ...models, diffusion_models: ['fasth3_omniref_8step_pruned_int8_convrot.safetensors'] }).length === 1)
  const fast = recipe('h3-fast').build({ prompt: 'x', videoQuality: 'best' }, onlyFast)
  check('FastH3 never takes a Krea 2 checkpoint that has “H3” in its name', node(fast, 'UNETLoader').inputs.unet_name.startsWith('fastvideo_fasth3'))
  check('a Krea 2 file alone doesn’t make FastH3 available', unmet('h3-fast', { ...onlyFast, diffusion_models: ['darkBeastH3Director_darkBeastKREA2FP8_fp8.safetensors'] }).length === 1)
  const base = { ...models, diffusion_models: ['minimax_h3_fl2va_pruned_int8_convrot.safetensors'] }
  const plain = recipe('h3-fast').build({ prompt: 'x', videoQuality: 'best' }, base)
  check('the base H3 model without its turbo LoRA: 20 steps (8 leave it half-made), no FastH3 shift', node(plain, 'BasicScheduler').inputs.steps === 20 && !node(plain, 'MiniMaxH3SigmaShift') && !node(plain, 'BlockSparseAttention'))
  const turbo = recipe('h3-fast').build({ prompt: 'x', videoQuality: 'best' }, { ...base, loras: ['minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors'] })
  check('…with it: the turbo LoRA at 8 steps', node(turbo, 'LoraLoaderModelOnly')?.inputs.lora_name.includes('fl2v_turbo_8step') && node(turbo, 'BasicScheduler').inputs.steps === 8)
}

console.log('one clip on every GPU')
{
  const split = (p) => recipe('h3-fast').build({ prompt: 'x', firstFrame: 'kf.png', splitGpus: true, ...p }, models)
  const dense = split({ videoQuality: 'best' })
  const s = node(dense, 'StitchSplitGPUs')
  check('lent other GPUs, a dense clip gets Stitch’s split node, after the LoRAs and attention backend, before the guider', !!s && node(dense, 'BasicGuider').inputs.model[0] === Object.entries(dense.nodes).find(([, n]) => n === s)[0] && s.inputs.model[0] === Object.entries(dense.nodes).find(([, n]) => n.class_type === 'ModelAttentionBackend')[0])
  const sparse = split({ videoQuality: 'draft' })
  check('a sparse-attention clip (Draft) stays on one GPU', !node(sparse, 'StitchSplitGPUs') && !!node(sparse, 'BlockSparseAttention'))
  check('without other GPUs lent, no split node', !node(recipe('h3-fast').build({ prompt: 'x', videoQuality: 'best' }, models), 'StitchSplitGPUs'))
  const ref = recipe('h3-reference').build({ prompt: 'x', images: ['a.png'], videoQuality: 'best', splitGpus: true }, models)
  check('FastH3 Omni (dense, Best) splits after its attention backend', node(ref, 'StitchSplitGPUs')?.inputs.model[0] === Object.entries(ref.nodes).find(([, n]) => n.class_type === 'ModelAttentionBackend')[0])
  check('…and stays on one GPU with sparse attention (Draft)', !node(recipe('h3-reference').build({ prompt: 'x', images: ['a.png'], videoQuality: 'draft', splitGpus: true }, models), 'StitchSplitGPUs'))
  const r2 = recipe('h3-ref2va').build({ prompt: 'x', images: ['a.png'], videoQuality: 'draft', splitGpus: true }, { ...models, diffusion_models: ['minimax_h3_ref2va_pruned_int8_convrot.safetensors'] })
  check('H3 Reference (always dense attention) splits at any quality', !!node(r2, 'StitchSplitGPUs'))
  check('the queue asks each ComfyUI for the split node', recipes.EXTENSION_CLASSES.includes('StitchSplitGPUs'))
}

console.log('the lip-sync pass')
{
  const g = recipe('lipsync-latentsync').build({ video: 'clip.mp4', audio: 'vocals.flac', mix: 'song.flac', gpuVramGb: 16 }, models)
  const ls = node(g, 'LatentSyncEnhanced')
  check('LatentSync Enhanced syncs the clip’s frames to the voice, at the clip’s own frame rate', ls && ls.inputs.images[0] === ls.inputs.video_fps[0] && ls.inputs.video_fps[1] === 2)
  check('…in chunks sized for the GPU (48 frames on 16 GB)', ls?.inputs.chunk_frames === 48)
  const video = node(g, 'CreateVideo')
  const mix = Object.entries(g.nodes).find(([, n]) => n.class_type === 'LoadAudio' && n.inputs.audio === 'song.flac')?.[0]
  check('the finished clip plays the whole mix, not LatentSync’s 16 kHz copy', video.inputs.audio[0] === mix && video.inputs.fps[1] === 2)
  const av = recipe('lipsync-latentsync').build({ video: 'clip.mp4', audio: 'v.flac' }, { ...models, __nodes: ['AVLatentSync'] })
  check('with only the AV-LatentSync node installed, that one runs', !!node(av, 'AVLatentSync') && !node(av, 'LatentSyncEnhanced'))
  check('LatentSync’s own files never show as checkpoints to pick', recipes.HELPER_FILES.test('LatentSync-1.6/vae/diffusion_pytorch_model.safetensors') && !recipes.HELPER_FILES.test('illustrious.safetensors'))
  check('a model with a voice guide lip-syncs by itself (no pass)', !lip.needsLipSyncPass({ id: 'h3-fast', params: [{ key: 'voiceGuide', type: 'audio' }] }))
  check('a ComfyUI workflow without one needs the pass', lip.needsLipSyncPass({ id: 'workflow:wan', params: [{ key: 'prompt' }, { key: 'firstFrame', type: 'image' }] }))
  const chained = lip.withLipSync({ recipeId: 'kf', params: {}, origin: { type: 'production', id: 'p', sub: 'key:s1' }, then: { request: { recipeId: 'workflow:wan', params: { productionRun: 7, prompt: 'x' }, origin: { type: 'production', id: 'p', sub: 'clip:s1' } }, into: 'firstFrame' } }, 'guide-1', { mix: 'song-1' })
  const pass = chained.then.request.then
  check('the pass goes after the chain’s last render (the clip), on its video, falling back to the clip', pass.into === 'video' && pass.fallback === true && pass.request.recipeId === quality.LIP_SYNC_RECIPE && pass.request.params.audio === 'guide-1' && pass.request.params.mix === 'song-1')
  check('…with the clip’s origin and run (so it lands as the shot)', pass.request.origin.sub === 'clip:s1' && pass.request.params.productionRun === 7 && pass.request.params.prompt === undefined)
}

console.log('render times')
{
  const fast = { id: 'h3-fast', kind: 'video', estSeconds: 150, params: [] }
  check('no history: the model’s estimate, per clip second, scaled by the preset', Math.round(eta.jobSeconds(fast, { duration: 5, videoQuality: 'balanced' }, [])) === Math.round(150 * 2.1))
  const jobs = [1, 2, 3].map((i) => ({ id: `j${i}`, recipeId: 'h3-fast', status: 'done', params: { duration: 4, videoQuality: 'balanced' }, createdAt: 0, startedAt: 1000, finishedAt: 1000 + 4 * 50_000 }))
  check('measured on this PC: 50 s per clip second → a 6 s clip ≈ 300 s', Math.round(eta.jobSeconds(fast, { duration: 6, videoQuality: 'balanced' }, jobs)) === 300)
  check('spread over two GPUs, each job whole', eta.spread([300, 200, 100], 2) === 300 && eta.spread([300, 200, 100], 1) === 600)
  check('words: under a minute, minutes, hours (119 min is “about 2 h”)', eta.etaWords(30) === 'under a minute' && eta.etaWords(12 * 60) === 'about 12 min' && eta.etaWords(119 * 60) === 'about 2 h' && eta.etaWords(130 * 60) === 'about 2 h 10 min')
  const noon = new Date(2026, 9, 12, 12, 0, 0).getTime()
  check('finish: today, tomorrow, in days', /^around /.test(eta.finishWords(3600, noon)) && / tomorrow$/.test(eta.finishWords(14 * 3600, noon)) && eta.finishWords(3 * 86_400, noon) === 'in about 3 days')
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
