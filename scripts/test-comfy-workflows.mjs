// Checks for saved ComfyUI workflows (src/shared/comfy-workflows.ts): what a graph makes and where it fits (text to
// image, image to image, edits with several pictures, a clip from a start frame), the inputs found under the app's own
// param names (prompts through primitives, every seed, the empty latent's size, Load Image roles, a clip's frame count
// as seconds), the graph a job runs (aspect ratio → size at the workflow's own pixel count, pictures by index, seconds →
// 4n + 1 frames), the recipe params, the check against a ComfyUI's node list, and the node catalogue for agents.
// Run: node scripts/test-comfy-workflows.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'comfy-wf-'))
const entry = join(dir, 'entry.ts')
writeFileSync(entry, `export * from ${JSON.stringify(join(root, 'src/shared/comfy-workflows.ts'))}`)
const out = join(dir, 'bundle.mjs')
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared') }, logLevel: 'error' })
const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const { analyzeWorkflow, workflowGraph, workflowParams, validateWorkflow, compactNode, searchNodes, graphSummary, nearestAspect, isApiGraph } = m

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
const keys = (a) => a.bindings.map((b) => `${b.key}@${b.node}.${b.input}${b.index !== undefined ? `[${b.index}]` : ''}`)

// ComfyUI's default workflow.
const t2i = {
  3: { class_type: 'KSampler', inputs: { seed: 156680208700286, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'waiIllustriousSDXL_v150.safetensors' } },
  5: { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: 'a castle', clip: ['4', 1] } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI', images: ['8', 0] } }
}

console.log('text to image')
const a1 = analyzeWorkflow(t2i)
eq('kind / mode', [a1.kind, a1.mode], ['image', 'text'])
eq('bindings', keys(a1), ['prompt@6.text', 'negative@7.text', 'seed@3.seed', 'steps@3.steps', 'cfg@3.cfg', 'width@5.width', 'height@5.height'])
eq('model files', a1.requires, [{ folder: 'checkpoints', name: 'waiIllustriousSDXL_v150.safetensors' }])
eq('prompt format from the checkpoint', a1.promptFormat, 'danbooru')
eq('area', a1.area, 1024 * 1024)
eq('outputs', a1.outputs, ['9'])
const doc1 = { graph: t2i, bindings: a1.bindings, area: a1.area }
const p1 = workflowParams(doc1)
eq('params', p1.map((p) => p.key), ['prompt', 'negative', 'aspect', 'size', 'seed', 'steps', 'cfg'])
eq('aspect default', p1.find((p) => p.key === 'aspect').default, '1:1')
const r1 = workflowGraph(doc1, { prompt: 'a lighthouse', negative: 'ugly', aspect: '16:9', seed: 42 })
eq('prompt + negative written', [r1.graph[6].inputs.text, r1.graph[7].inputs.text], ['a lighthouse', 'ugly'])
eq('16:9 at its own 1 MP', [r1.graph[5].inputs.width, r1.graph[5].inputs.height], [1360, 768])
eq('seed kept', [r1.graph[3].inputs.seed, r1.seeds], [42, { seed: 42 }])
const r1b = workflowGraph(doc1, { width: 832, height: 1216 }, () => 7)
eq('exact size wins; unset seed picked', [r1b.graph[5].inputs.width, r1b.graph[5].inputs.height, r1b.graph[3].inputs.seed], [832, 1216, 7])
eq('the saved graph is untouched', t2i[6].inputs.text, 'a castle')
const r1c = workflowGraph(doc1, {})
eq('no params: its own prompt and size', [r1c.graph[6].inputs.text, r1c.graph[5].inputs.width], ['a castle', 1024])

console.log('image to image, prompts through primitives')
const i2i = JSON.parse(JSON.stringify(t2i))
i2i[3].inputs.denoise = 0.6
i2i[3].inputs.latent_image = ['11', 0]
i2i[10] = { class_type: 'LoadImage', inputs: { image: 'photo.png' } }
i2i[11] = { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['4', 2] } }
i2i[12] = { class_type: 'PrimitiveStringMultiline', inputs: { value: 'a castle at dusk' } }
i2i[6].inputs.text = ['12', 0]
delete i2i[5]
const a2 = analyzeWorkflow(i2i)
eq('mode text with a start picture', a2.mode, 'text')
eq('bindings', keys(a2), ['prompt@12.value', 'negative@7.text', 'seed@3.seed', 'steps@3.steps', 'cfg@3.cfg', 'initImage@10.image', 'denoise@3.denoise'])
const r2 = workflowGraph({ graph: i2i, bindings: a2.bindings }, { prompt: 'p', initImage: 'stitch/abc.png', denoise: 0.45 })
eq('start picture + denoise', [r2.graph[10].inputs.image, r2.graph[3].inputs.denoise, r2.graph[12].inputs.value], ['stitch/abc.png', 0.45, 'p'])

console.log('an edit with three pictures')
const edit = {
  1: { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_edit_2511_fp8.safetensors', weight_dtype: 'default' } },
  2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_2.5_vl_7b_fp8_scaled.safetensors', type: 'qwen_image' } },
  3: { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
  10: { class_type: 'LoadImage', inputs: { image: 'a.png' } },
  11: { class_type: 'LoadImage', inputs: { image: 'b.png' } },
  12: { class_type: 'LoadImage', inputs: { image: 'c.png' } },
  20: { class_type: 'TextEncodeQwenImageEditPlus', inputs: { prompt: 'put them together', clip: ['2', 0], vae: ['3', 0], image1: ['10', 0], image2: ['11', 0], image3: ['12', 0] } },
  21: { class_type: 'TextEncodeQwenImageEditPlus', inputs: { prompt: '', clip: ['2', 0], vae: ['3', 0] } },
  22: { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['3', 0] } },
  30: { class_type: 'KSampler', inputs: { seed: 1, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['20', 0], negative: ['21', 0], latent_image: ['22', 0] } },
  31: { class_type: 'VAEDecode', inputs: { samples: ['30', 0], vae: ['3', 0] } },
  32: { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['31', 0] } }
}
const a3 = analyzeWorkflow(edit)
eq('mode reference, Qwen tags', [a3.mode, a3.refSyntax], ['reference', 'qwen'])
eq('pictures in order (a full denoise is an edit, not img2img)', keys(a3).filter((k) => k.startsWith('images')), ['images@10.image[0]', 'images@11.image[1]', 'images@12.image[2]'])
eq('model folders', a3.requires.map((r) => r.folder), ['diffusion_models', 'text_encoders', 'vae'])
const p3 = workflowParams({ bindings: a3.bindings })
eq('one images param, 3 at most', p3.filter((p) => p.type === 'images').map((p) => [p.key, p.maxItems]), [['images', 3]])
const r3 = workflowGraph({ graph: edit, bindings: a3.bindings }, { images: ['stitch/x.png', 'stitch/y.png'] })
eq('pictures by index, the rest kept', [r3.graph[10].inputs.image, r3.graph[11].inputs.image, r3.graph[12].inputs.image], ['stitch/x.png', 'stitch/y.png', 'c.png'])

console.log('a clip from a start frame')
const wan = {
  1: { class_type: 'UNETLoader', inputs: { unet_name: 'wan2.2_i2v_14B_fp8.safetensors', weight_dtype: 'default' } },
  2: { class_type: 'LoadImage', inputs: { image: 'start.png' } },
  3: { class_type: 'CLIPTextEncode', inputs: { text: 'she turns', clip: ['9', 0] } },
  4: { class_type: 'CLIPTextEncode', inputs: { text: 'static', clip: ['9', 0] } },
  5: { class_type: 'WanImageToVideo', inputs: { positive: ['3', 0], negative: ['4', 0], vae: ['10', 0], start_image: ['2', 0], width: 832, height: 480, length: 81, batch_size: 1 } },
  6: { class_type: 'KSampler', inputs: { seed: 3, steps: 20, cfg: 5, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: ['1', 0], positive: ['5', 0], negative: ['5', 1], latent_image: ['5', 2] } },
  7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['10', 0] } },
  8: { class_type: 'CreateVideo', inputs: { images: ['7', 0], fps: 16 } },
  9: { class_type: 'CLIPLoader', inputs: { clip_name: 'umt5_xxl_fp8.safetensors', type: 'wan' } },
  10: { class_type: 'VAELoader', inputs: { vae_name: 'wan_2.1_vae.safetensors' } },
  11: { class_type: 'SaveVideo', inputs: { video: ['8', 0], filename_prefix: 'video', format: 'auto', codec: 'auto' } }
}
const a4 = analyzeWorkflow(wan)
eq('kind / mode', [a4.kind, a4.mode], ['video', 'first-frame'])
eq('prompts through the video node', keys(a4).filter((k) => /prompt|negative/.test(k)), ['prompt@3.text', 'negative@4.text'])
check('start frame', keys(a4).includes('firstFrame@2.image'))
const dur = a4.bindings.find((b) => b.key === 'duration')
eq('81 frames at 16 fps = 5 s, 4n + 1', [dur?.default, dur?.fps, dur?.plusOne], [5, 16, true])
const r4 = workflowGraph({ graph: wan, bindings: a4.bindings, area: a4.area }, { firstFrame: 'stitch/kf.png', duration: 3, aspect: '9:16' })
eq('3 s → 49 frames', r4.graph[5].inputs.length, 49)
eq('start frame written', r4.graph[2].inputs.image, 'stitch/kf.png')
eq('9:16 at its own size', [r4.graph[5].inputs.width, r4.graph[5].inputs.height], [480, 848])
eq('nearest aspect', [nearestAspect(832, 480), nearestAspect(1216, 832), nearestAspect(1000, 1000)], ['16:9', '3:2', '1:1'])

console.log('checked against a ComfyUI')
const info = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [['waiIllustriousSDXL_v150.safetensors', 'sd_xl_base_1.0.safetensors']] } }, output: ['MODEL', 'CLIP', 'VAE'], category: 'loaders' },
  CLIPTextEncode: { input: { required: { text: ['STRING', { multiline: true }], clip: ['CLIP'] } }, output: ['CONDITIONING'], category: 'conditioning', description: 'Encodes a text prompt' },
  KSampler: { input: { required: { model: ['MODEL'], seed: ['INT', { default: 0, min: 0, max: 0xffffffffffffffff }], steps: ['INT', { default: 20, min: 1, max: 10000 }], cfg: ['FLOAT', { default: 8, min: 0, max: 100, step: 0.1 }], sampler_name: [['euler', 'dpmpp_2m']], scheduler: [['normal', 'karras', 'simple']], positive: ['CONDITIONING'], negative: ['CONDITIONING'], latent_image: ['LATENT'], denoise: ['FLOAT', { default: 1, min: 0, max: 1 }] } }, output: ['LATENT'], category: 'sampling' },
  EmptyLatentImage: { input: { required: { width: ['INT', { default: 512, min: 16, max: 16384 }], height: ['INT', { default: 512, min: 16, max: 16384 }], batch_size: ['INT', { default: 1, min: 1, max: 4096 }] } }, output: ['LATENT'], category: 'latent' },
  VAEDecode: { input: { required: { samples: ['LATENT'], vae: ['VAE'] } }, output: ['IMAGE'], category: 'latent' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING', { default: 'ComfyUI' }] } }, output: [], output_node: true, category: 'image' },
  LoadImage: { input: { required: { image: ['COMBO', { options: ['photo.png'] }] } }, output: ['IMAGE', 'MASK'], category: 'image' }
}
eq('the default workflow passes', validateWorkflow(t2i, info).issues, [])
const bad = JSON.parse(JSON.stringify(t2i))
bad[4].inputs.ckpt_name = 'wai_illustrious_v14.safetensors'
bad[3].inputs.sampler_name = 'Euler'
bad[3].inputs.steps = 0
bad[8].inputs.samples = ['5', 3]
delete bad[3].inputs.negative
bad[13] = { class_type: 'FaceDetailer', inputs: {} }
bad[6].inputs.clip = ['4', 0]
bad[7].inputs.weird = 1
const v = validateWorkflow(bad, info)
const msg = v.issues.map((i) => `${i.level}:${i.node ?? ''}.${i.input ?? ''}`)
check('unknown class', v.missingClasses.includes('FaceDetailer') && msg.includes('error:13.'), msg.join(' '))
check('missing required input', msg.includes('error:3.negative'))
check('file not installed, closest offered', v.issues.some((i) => i.input === 'ckpt_name' && i.options?.[0] === 'waiIllustriousSDXL_v150.safetensors'), JSON.stringify(v.issues.find((i) => i.input === 'ckpt_name')))
check('option with the wrong case', v.issues.some((i) => i.input === 'sampler_name' && i.options?.[0] === 'euler'))
check('number out of range', msg.includes('error:3.steps'))
check('no such output slot', msg.includes('error:8.samples'))
check('wrong link type', msg.includes('error:6.clip'))
check('unknown input is a warning', msg.includes('warning:7.weird'))
const noOut = JSON.parse(JSON.stringify(t2i))
delete noOut[9]
check('no output node', validateWorkflow(noOut, info).issues.some((i) => /Nothing saves/.test(i.message)))
// Auto-growing inputs numbered from a prefix (MiniMax H3 Reference's ref_images.ref_image_0…) are real inputs.
{
  const grow = (prefix, type, max) => ['COMFY_AUTOGROW_V3', { template: { input: { required: { x: [type, {}] } }, prefix, min: 0, max } }]
  const refInfo = { ...info, RefNode: { input: { required: {}, optional: { ref_images: grow('ref_image_', 'IMAGE', 9) } }, output: ['LATENT'], output_node: true, category: 'test' } }
  const g = { ...t2i, 90: { class_type: 'RefNode', inputs: { 'ref_images.ref_image_0': ['8', 0], 'ref_images.ref_image_1': ['8', 0] } } }
  const issues = validateWorkflow(g, refInfo).issues.filter((i) => i.node === '90')
  check('prefixed auto-growing inputs are known', !issues.some((i) => /has no input/.test(i.message)), JSON.stringify(issues))
  const over = validateWorkflow({ ...t2i, 90: { class_type: 'RefNode', inputs: { 'ref_images.ref_image_9': ['8', 0] } } }, refInfo).issues
  check('past the template’s max it is unknown', over.some((i) => i.node === '90' && /has no input/.test(i.message)))
}
check('not a graph', validateWorkflow({ nodes: [] }, info).issues[0]?.level === 'error' && !isApiGraph({ nodes: [] }))

console.log('the node catalogue')
const c = compactNode('KSampler', info.KSampler)
eq('ranges and combos in words', [c.inputs.steps, c.inputs.cfg, c.inputs.sampler_name, c.inputs.model], ['INT 20 (1…10000)', 'FLOAT 8 (0…100, step 0.1)', 'COMBO: euler | dpmpp_2m', 'MODEL'])
eq('new-style combos', compactNode('LoadImage', info.LoadImage).inputs.image, 'COMBO: photo.png')
eq('search by words', searchNodes(info, { search: 'text encode' })[0], 'CLIPTextEncode')
eq('search by output type', searchNodes(info, { output: 'LATENT' }), ['EmptyLatentImage', 'KSampler'])
eq('search by input type', searchNodes(info, { input: 'CLIP' }), ['CLIPTextEncode'])
check('graph summary', graphSummary(t2i)['3'].startsWith('KSampler(seed=156680208700286') && graphSummary(t2i)['3'].includes('model=#4.0'))

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
