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
  diffusion_models: ['fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 'minimax_h3_ref2va_pruned_int8_convrot.safetensors'],
  text_encoders: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'],
  vae: ['minimax_h3_video_vae_fp16.safetensors', 'minimax_h3_audio_vae_fp32.safetensors'],
  loras: ['minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors'],
  checkpoints: ['LatentSync-1.6/latentsync_unet.pt', 'LatentSync-1.6/whisper/tiny.pt', 'LatentSync-1.6/vae/diffusion_pytorch_model.safetensors', 'illustrious.safetensors'],
  __nodes: ['LatentSyncEnhanced']
}
const recipe = (id) => recipes.RECIPES.find((r) => r.id === id)

console.log('presets')
{
  check('Auto: Best on 24 and 16 GB, Balanced on 12 GB, Draft on 8 GB, Balanced when unknown', quality.presetForVram(24) === 'best' && quality.presetForVram(16) === 'best' && quality.presetForVram(12) === 'balanced' && quality.presetForVram(8) === 'draft' && quality.presetForVram(undefined) === 'balanced')
  const fast = (p) => recipe('h3-fast').build({ prompt: 'x', firstFrame: 'kf.png', ...p }, models)
  const custom = fast({})
  check('Custom keeps the recipe’s own settings (480p, 10% sparse)', node(custom, 'ImageScaleToTotalPixels').inputs.megapixels === 0.4 && node(custom, 'BlockSparseAttention').inputs['selection.keep_percent'] === 10)
  const auto16 = fast({ videoQuality: 'auto', gpuVramGb: 16 })
  check('Auto on a 16 GB GPU: native 768p, full attention', node(auto16, 'ImageScaleToTotalPixels').inputs.megapixels === 0.98 && !node(auto16, 'BlockSparseAttention'))
  const auto12 = fast({ videoQuality: 'auto', gpuVramGb: 12 })
  check('Auto on a 12 GB GPU: 608p, sparse attention keeps 25%', node(auto12, 'ImageScaleToTotalPixels').inputs.megapixels === 0.6 && node(auto12, 'BlockSparseAttention').inputs['selection.keep_percent'] === 25)
  const best = fast({ videoQuality: 'best' })
  check('Best: native 768p and full attention', node(best, 'ImageScaleToTotalPixels').inputs.megapixels === 0.98 && !node(best, 'BlockSparseAttention'))
  check('the first frame is scaled with Lanczos (not nearest-exact)', node(custom, 'ImageScaleToTotalPixels').inputs.upscale_method === 'lanczos')
  const ref = (p) => recipe('h3-reference').build({ prompt: 'x', images: ['a.png'], ...p }, models)
  const refBest = ref({ videoQuality: 'best' })
  check('H3 Reference Best: no turbo LoRA, 20 steps, references matched at full size', !node(refBest, 'LoraLoaderModelOnly') && node(refBest, 'BasicScheduler').inputs.steps === 20 && node(refBest, 'MiniMaxH3ReferenceToVideo').inputs.ref_image_size === 'max')
  const refDraft = ref({ videoQuality: 'draft' })
  check('…Draft: the turbo LoRA at 4 steps', !!node(refDraft, 'LoraLoaderModelOnly') && node(refDraft, 'BasicScheduler').inputs.steps === 4)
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
