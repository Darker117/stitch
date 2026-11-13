// Editing a clip with words (Ditto, recipe `ditto-edit`): which of Ditto's LoRAs an instruction gets, the size / length /
// frame rate an edit runs at, the graph (checked the way ComfyUI 0.45 would — `validateWorkflow` against its real node
// definitions in scripts/fixtures/object-info-video-edit.json, incl. ComfyUI-GGUF's loader and Stitch's StitchLoraBare),
// VACE 14B read as its own family, and the canvas's Video Edit mode.
//   node scripts/test-video-edit.mjs
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'videoedit-'))
const src = (p) => join(root, p).replace(/\\/g, '/')
await build({
  stdin: {
    contents: [
      `export * as recipes from '${src('src/main/services/comfy/recipes.ts')}'`,
      `export * as wf from '${src('src/shared/comfy-workflows.ts')}'`,
      `export * as arch from '${src('src/shared/model-arch.ts')}'`,
      `export * as edit from '${src('src/shared/video-edit.ts')}'`,
      `export * as canvas from '${src('src/shared/canvas.ts')}'`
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
const { recipes, wf, arch, edit, canvas } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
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

const Q5 = 'Wan2.1_14B_VACE-Q5_K_M.gguf'
const M = {
  diffusion_models: ['ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf'],
  unet_gguf: [Q5, 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf'],
  text_encoders: ['umt5_xxl_fp8_e4m3fn_scaled.safetensors', 'gemma_3_12B_it_fp4_mixed.safetensors'],
  vae: ['wan_2.1_vae.safetensors', 'minimax_h3_image_vae_fp16.safetensors'],
  loras: ['Ditto\\ditto_global.safetensors', 'Ditto\\ditto_global_style.safetensors', 'Ditto\\ditto_local.safetensors', 'Ditto\\ditto_sim2real.safetensors', 'Wan21_CausVid_14B_T2V_lora_rank32_v2.safetensors', 'some_style_wan14b.safetensors'],
  __nodes: ['StitchLoraBare', 'UnetLoaderGGUF', 'StitchFrameRate']
}
// the library reads each file's family (here: by name, as for files whose header says nothing new)
recipes.setArchLookup((folder, name) => ({ arch: arch.archFromName(name.split(/[\\/]/).pop()) }))

const info = JSON.parse(readFileSync(join(root, 'scripts/fixtures/object-info-video-edit.json'), 'utf8'))
const combo = (cls, key, files) => {
  const spec = info[cls].input.required[key]
  if (Array.isArray(spec[0])) spec[0] = files
  else spec[1].options = files
}
combo('UnetLoaderGGUF', 'unet_name', M.unet_gguf)
combo('CLIPLoader', 'clip_name', M.text_encoders)
combo('VAELoader', 'vae_name', M.vae)
combo('LoraLoaderModelOnly', 'lora_name', M.loras)
combo('StitchLoraBare', 'lora_name', M.loras)
combo('LoadVideo', 'file', ['stitch/clip.mp4'])
const validate = (g, what) => {
  const { issues, missingClasses } = wf.validateWorkflow(g.nodes, info)
  const errors = issues.filter((i) => i.level === 'error')
  ok(!missingClasses.length && !errors.length, `${what}: ComfyUI 0.45 would take it`, [...missingClasses, ...errors.map((e) => e.message)].slice(0, 4))
}
const nodes = (g) => Object.values(g.nodes)
const byClass = (g, c) => nodes(g).filter((n) => n.class_type === c)
const one = (g, c) => byClass(g, c)[0]
const r = recipes.recipeById(edit.VIDEO_EDIT_RECIPE)
const unmet = (m) => r.requires.filter((q) => !q.optional && (q.arch ? !(q.folders ?? [q.folder]).some((f) => (m[f] ?? []).some((n) => q.arch.includes(arch.archFromName(n.split(/[\\/]/).pop())))) : !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name : q.match.test(f)))))

section('which of Ditto’s models an instruction gets')
{
  const cases = [
    ['Make it a Japanese anime style, cel shading video.', 'style'],
    ['Make it watercolor drawing style.', 'style'],
    ['Make it a Claymation.', 'style'],
    ['Turn it into the LEGO style.', 'style'],
    ['Make it snowy.', 'global'],
    ['Make the scene in fire.', 'global'],
    ['Turn it into the real domain.', 'real'],
    ['Make it look photorealistic, like real footage', 'real'],
    ['Change her jacket to red leather', 'local'],
    ['Remove the plane in the sky', 'local'],
    ['Change the background to a dramatic sunset sky', 'local'],
    ['Add a vivid rainbow-colored contrail behind the airplane', 'local'],
    ['Put the dog in a red raincoat and a little yellow hat', 'local'],
    ['Dress the running dog in a blue knitted sweater', 'local'],
    ['Give the dog sunglasses', 'local']
  ]
  for (const [t, want] of cases) ok(edit.editKindOf(t) === want, `“${t}” → ${want}`, edit.editKindOf(t))
}

section('size, length and frame rate')
{
  const h3 = { seconds: 15.04, fps: 24, width: 1344, height: 768, sound: true }
  const s = edit.editSize(h3, '480')
  ok(s.width % 16 === 0 && s.height % 16 === 0 && Math.abs(s.width / s.height - 1344 / 768) < 0.05 && Math.abs(s.width * s.height - 832 * 480) < 20000, 'a 16:9 H3 clip edits at its own shape, about Ditto’s 832 × 480', s)
  const p = edit.editSize({ width: 768, height: 1344 }, '720')
  ok(p.height > p.width && Math.abs(p.width * p.height - 1280 * 720) < 30000, 'a portrait clip at 720p stays portrait', p)
  const f = edit.editFrames(h3, 20)
  ok(f.fps === 24 && f.frames % 4 === 1 && f.frames <= 15.04 * 24 && f.frames > 15 * 24 - 5 && f.windows > 1, 'a 15 s clip: every frame at 24 fps, in overlapping windows', f)
  const short = edit.editFrames({ seconds: 3, fps: 16 }, 20)
  ok(short.frames === 45 && short.windows === 1, 'a 3 s Wan clip at 16 fps: 45 frames, one window', short)
  const five = edit.editFrames({ seconds: 5.17, fps: 24 }, 20)
  ok(five.frames === 121 && five.windows === 1, 'a 5 s H3 clip in one pass (windows drifted apart)', five)
  const capped = edit.editFrames({ seconds: 40, fps: 24 }, 20)
  ok(capped.frames <= 481 && capped.seconds <= 20.05, 'a 40 s clip is edited for its first 20 s', capped)
  ok(edit.editFrames({ seconds: 5, fps: 60 }).fps === 30, 'frame rates over 30 are capped')
  ok(edit.editFrames(undefined).frames === 81, 'nothing known: one 81-frame window')
  const at16 = edit.editFrames(h3, 20, 16)
  ok(at16.fps === 16 && at16.frames % 4 === 1 && at16.frames <= 15.04 * 16 && at16.frames > 15 * 16 - 5 && at16.frames < f.frames * 0.7, 'at 16 fps a 24 fps clip has a third fewer frames to render', at16)
  ok(edit.editFrames({ seconds: 5.17, fps: 24 }, 20, 16).frames === 81 && edit.editFrames({ seconds: 5.17, fps: 24 }, 20, 16).windows === 1, 'a 5 s clip at 16 fps: 81 frames, one pass')
  ok(edit.editFrames({ seconds: 3, fps: 12 }, 20, 16).fps === 12, 'a clip slower than 16 fps keeps its own rate')
  ok(edit.editSpeedOf({}) === edit.EDIT_SPEED_DEFAULT && edit.editSpeedOf({ fast: false }) === 'full' && edit.editSpeedOf({ speed: 'ditto' }) === 'ditto', 'speed: the default, older “fast: false” = full, a choice')
  const q = edit.editSampling('quick')
  const d = edit.editSampling('ditto')
  ok(q.cfg === 1 && q.steps === 4 && q.causvid && d.cfg === 1.2 && d.steps === 4 && edit.editSampling('full').cfg === 5, 'Quick = 4 steps at CFG 1 (one pass), Ditto’s own = CFG 1.2, Full = CFG 5', { q, d })
  ok(edit.editRateOf({}) === edit.EDIT_RATE_DEFAULT && edit.editRateOf({ editRate: 'own' }) === 'own', 'frame rate: the default, or the clip’s own')
  // the time estimate against what the RTX 4080 measured (± 15 %)
  const near = (v, want) => Math.abs(v - want) / want < 0.15
  const clip5 = { seconds: 5.17, fps: 24, width: 1184, height: 864 }
  const own5 = edit.editWork(clip5, { speed: 'ditto', editRate: 'own' })
  const quick5 = edit.editWork(clip5, { speed: 'quick', editRate: 'own' })
  const q16 = edit.editWork(clip5, { speed: 'quick', editRate: '16' })
  ok(near(own5, 440) && near(quick5, 177) && near(q16, 99), 'sampling time: 5 s clip at Ditto’s own 440 s, Quick 177 s, Quick + 16 fps 99 s', { own5, quick5, q16 })
  const long = edit.editSeconds({ seconds: 14.4, fps: 24, width: 1184, height: 864 }, { speed: 'ditto', editRate: 'own' })
  ok(long > 28 * 60 && long < 40 * 60, 'a 14 s clip at Ditto’s own setting: about 35 minutes (what it took)', Math.round(long / 60))
  const longQ = edit.editSeconds({ seconds: 14.4, fps: 24, width: 1184, height: 864 }, {})
  ok(longQ < long / 3, 'the same clip at the defaults (Quick, 16 fps): under a third of that', Math.round(longQ / 60))
}

section('the recipe')
{
  ok(r && r.kind === 'video' && r.mode === 'video-edit' && r.refs?.syntax === 'none', 'a video recipe that edits (its own mode, no @ tags)')
  const v = r.params.find((p) => p.key === 'sourceVideo')
  ok(v?.type === 'video' && v.required, 'the clip to edit is a required video input')
  ok(unmet(M).length === 0, 'available with VACE 14B, UMT5, the Wan 2.1 VAE, Ditto’s LoRAs and Stitch’s node', unmet(M).map((q) => q.label))
  ok(unmet({ ...M, loras: M.loras.filter((l) => !/ditto/i.test(l)) }).length === 1, 'without Ditto’s LoRAs: not available')
  ok(unmet({ ...M, unet_gguf: M.unet_gguf.filter((n) => !/vace/i.test(n)) }).length === 1, 'without VACE 14B: not available (LTX isn’t it)')
  ok(unmet({ ...M, vae: ['wan2.2_vae.safetensors'] }).length === 1, 'Wan 2.2’s VAE doesn’t stand in for 2.1’s')
  ok(arch.archFromName(Q5) === 'wan21-vace' && arch.ARCHES['wan21-vace'].recipe === 'ditto-edit', 'VACE 14B files read as their own family (never Wan text to video)')
  ok(arch.archFromName('wan2.1_vace_1.3B_fp16.safetensors') !== 'wan21-vace', 'the 1.3B VACE isn’t taken for Ditto’s base')
  ok(arch.archFromHeader({ keys: ['head.modulation', 'vace_patch_embedding.weight', 'patch_embedding.weight'], shapes: { 'patch_embedding.weight': [5120, 16, 1, 2, 2] } }, 'renamed.safetensors') === 'wan21-vace', 'and by its tensors, whatever the file is called')
  ok(recipes.HELPER_FILES.test('Ditto\\ditto_local.safetensors') && !recipes.HELPER_FILES.test('some_style_wan14b.safetensors'), 'Ditto’s LoRAs stay out of LoRA pickers')
}

section('the graph')
{
  const h3 = { seconds: 15.04, fps: 24, width: 1344, height: 768, sound: true }
  const g = r.build({ prompt: 'Make it a watercolor painting.', sourceVideo: 'stitch/clip.mp4', sourceVideoInfo: h3, seed: 3, speed: 'ditto', editRate: 'own' }, M)
  validate(g, 'a 15 s clip restyled with Ditto’s own setting at its own frame rate')
  ok(one(g, 'UnetLoaderGGUF')?.inputs.unet_name === Q5, 'the VACE 14B GGUF through ComfyUI-GGUF')
  const loras = byClass(g, 'LoraLoaderModelOnly').map((n) => n.inputs.lora_name)
  ok(loras.some((l) => /causvid/i.test(l)), 'CausVid for Ditto’s 4-step setting')
  ok(/ditto_global_style/.test(one(g, 'StitchLoraBare')?.inputs.lora_name ?? ''), 'a restyle gets ditto_global_style through Stitch’s bare-key loader', one(g, 'StitchLoraBare')?.inputs.lora_name)
  const k = one(g, 'KSampler').inputs
  ok(k.steps === 4 && k.cfg === 1.2 && k.sampler_name === 'uni_pc' && k.seed === 3, 'Ditto’s ComfyUI settings: 4 steps, CFG 1.2, uni_pc', k)
  ok(one(g, 'ModelSamplingSD3').inputs.shift === 2, 'shift 2')
  ok(one(g, 'SkipLayerGuidanceDiTSimple')?.inputs.double_layers === '2', 'skip-layer guidance on block 2 (CFG above 1)')
  const v = one(g, 'WanVaceToVideo').inputs
  ok(v.length % 4 === 1 && v.length > 350 && v.width % 16 === 0 && Math.abs(v.strength - 0.975) < 1e-9, 'the whole clip as VACE’s control video at 0.975', { length: v.length, w: v.width, h: v.height })
  ok(Array.isArray(v.control_video) && one(g, 'GetVideoComponents'), 'the clip’s frames come from LoadVideo → GetVideoComponents')
  ok(one(g, 'WanContextWindowsManual')?.inputs.context_length === 81 && one(g, 'WanContextWindowsManual')?.inputs.context_overlap === 40, 'longer than 129 frames: overlapping windows, one render')
  const fiveG = r.build({ prompt: 'x', sourceVideo: 'stitch/clip.mp4', sourceVideoInfo: { seconds: 5.17, fps: 24, width: 1184, height: 864, sound: true }, editRate: 'own' }, M)
  ok(!one(fiveG, 'WanContextWindowsManual') && one(fiveG, 'WanVaceToVideo').inputs.length === 121, 'a 5 s clip: one pass of 121 frames')
  ok(!one(g, 'StitchFrameRate') && !one(fiveG, 'StitchFrameRate'), 'at the clip’s own rate no frames are dropped')

  const quick = r.build({ prompt: 'Make it a watercolor painting.', sourceVideo: 'stitch/clip.mp4', sourceVideoInfo: h3, seed: 3, speed: 'quick', editRate: '16' }, M)
  validate(quick, 'the same clip, Quick at 16 fps')
  const qk = one(quick, 'KSampler').inputs
  ok(qk.steps === 4 && qk.cfg === 1 && !one(quick, 'SkipLayerGuidanceDiTSimple') && byClass(quick, 'LoraLoaderModelOnly').some((n) => /causvid/i.test(n.inputs.lora_name)), 'Quick: 4 steps at CFG 1 with CausVid, no skip-layer guidance (one pass a step)', qk)
  const fr = one(quick, 'StitchFrameRate')
  const qv = one(quick, 'WanVaceToVideo').inputs
  ok(fr?.inputs.rate === 16 && Array.isArray(fr.inputs.fps) && Array.isArray(qv.control_video) && qv.control_video[0] === Object.keys(quick.nodes).find((k) => quick.nodes[k] === fr), 'the clip’s frames go through Stitch’s frame-rate node at 16 fps into VACE')
  ok(qv.length < v.length * 0.7 && qv.length % 4 === 1, 'a third fewer frames than at 24 fps', { quick: qv.length, own: v.length })
  const qc = one(quick, 'CreateVideo').inputs
  ok(Array.isArray(qc.fps) && qc.fps[0] === qv.control_video[0] && qc.fps[1] === 1, 'saved at the rate it was edited at (the node’s 16 fps)', qc.fps)
  ok(Math.abs(one(quick, 'TrimAudioDuration').inputs.duration - qv.length / 16) < 0.02, 'its sound cut to the same length', one(quick, 'TrimAudioDuration').inputs.duration)
  const dflt = r.build({ prompt: 'x', sourceVideo: 'stitch/clip.mp4', sourceVideoInfo: { seconds: 5.17, fps: 24, width: 1184, height: 864, sound: true } }, M)
  ok(one(dflt, 'KSampler').inputs.cfg === edit.editSampling(edit.EDIT_SPEED_DEFAULT).cfg && !!one(dflt, 'StitchFrameRate') === (edit.EDIT_RATE_DEFAULT === '16'), 'left alone: the default speed and frame rate')
  ok(one(g, 'CLIPLoader').inputs.type === 'wan' && /umt5/.test(one(g, 'CLIPLoader').inputs.clip_name), 'UMT5 as the Wan encoder')
  const cv = one(g, 'CreateVideo').inputs
  ok(cv.fps === 24 && Array.isArray(cv.audio) && one(g, 'TrimAudioDuration'), 'saved at the clip’s 24 fps with its own sound, cut to the frames edited', cv.fps)
  ok(one(g, 'SaveVideo').inputs.filename_prefix === 'stitch/ditto', 'saved as stitch/ditto')

  const short = r.build({ prompt: 'Remove the car', sourceVideo: 'stitch/clip.mp4', sourceVideoInfo: { seconds: 3, fps: 16, width: 832, height: 480, sound: false } }, M)
  validate(short, 'a 3 s silent clip, a local edit')
  ok(!one(short, 'WanContextWindowsManual'), 'one window: no context windows')
  ok(/ditto_local/.test(one(short, 'StitchLoraBare').inputs.lora_name), 'a removal gets ditto_local')
  ok(!one(short, 'CreateVideo').inputs.audio, 'a silent clip stays silent')

  const unknown = r.build({ prompt: 'Make it snowy', sourceVideo: 'stitch/clip.mp4' }, M)
  validate(unknown, 'a clip whose length wasn’t read')
  ok(Array.isArray(one(unknown, 'CreateVideo').inputs.fps), 'its frame rate comes from the file itself')

  const slow = r.build({ prompt: 'Make it snowy', sourceVideo: 'stitch/clip.mp4', fast: false, editKind: 'real', quality: '720', loras: [{ name: 'some_style_wan14b.safetensors', strength: 0.7 }], sourceVideoInfo: { seconds: 2, fps: 24, width: 1280, height: 720 } }, M)
  validate(slow, 'without the speed LoRA, at 720p, a kind picked by hand, a LoRA of the user’s')
  ok(one(slow, 'KSampler').inputs.steps === 30 && one(slow, 'KSampler').inputs.cfg === 5 && !byClass(slow, 'LoraLoaderModelOnly').some((n) => /causvid/i.test(n.inputs.lora_name)), 'off = 30 steps at CFG 5, no CausVid')
  ok(/sim2real/.test(one(slow, 'StitchLoraBare').inputs.lora_name), 'the kind picked by hand wins')
  ok(byClass(slow, 'LoraLoaderModelOnly').some((n) => n.inputs.lora_name === 'some_style_wan14b.safetensors' && n.inputs.strength_model === 0.7), 'the user’s own Wan LoRA on top')
}

section('the canvas’s Video Edit')
{
  const info = { id: r.id, name: r.name, params: r.params }
  ok(canvas.videoModes(info).join() === 'edit', 'a model that changes clips has one mode: Video Edit')
  const doc = {
    id: 'c1',
    nodes: [
      { id: 'clip', type: 'video', position: { x: 0, y: 0 }, data: { label: 'Clip', assetId: 'a1', createdAt: 0, updatedAt: 0 } },
      { id: 'pic', type: 'image', position: { x: 0, y: 0 }, data: { label: 'Pic', assetId: 'p1', createdAt: 0, updatedAt: 0 } },
      { id: 'out', type: 'video', position: { x: 0, y: 0 }, data: { label: 'Edited', createdAt: 0, updatedAt: 0, gen: { prompt: 'Make it snowy', params: {}, recipeId: r.id, mode: 'edit' } } }
    ],
    edges: [
      { id: 'e1', source: 'clip', target: 'out' },
      { id: 'e2', source: 'pic', target: 'out' }
    ]
  }
  const req = canvas.mediaRequest(doc, doc.nodes[2], info)
  ok(req.params.sourceVideo === 'a1' && req.params.prompt === 'Make it snowy', 'the connected clip is what changes, the words say how', req.params)
  ok(req.unused.length === 1 && /picture/.test(req.unused[0]), 'a connected picture is said to be unused', req.unused)
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
