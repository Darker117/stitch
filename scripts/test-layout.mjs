// Layout boxes (src/shared/layout.ts) and the recipes that read them: boxes in every shape agents send, MOSS-Image's
// layout prompt (exactly what ComfyUI's MOSS-Image Layout Prompt node writes), Ideogram 4's JSON caption (its key order,
// 0–1000 boxes, plain prompts wrapped, captions passed through), the editor's instruction, and the graphs: MOSS-Image,
// Ideogram 4 and Qwen Image Edit with boxes outlined on the picture and only their insides put back.
// With a ComfyUI's /object_info saved to a file, the graphs are validated against it too:
//   node scripts/test-layout.mjs [--info <object_info.json>]
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'layout-'))
const infoArg = process.argv.indexOf('--info')
const info = infoArg > 0 ? JSON.parse(readFileSync(process.argv[infoArg + 1], 'utf8')) : null
await build({
  stdin: {
    contents: [
      `export * as layout from '${join(root, 'src/shared/layout.ts').replace(/\\/g, '/')}'`,
      `export * as recipes from '${join(root, 'src/main/services/comfy/recipes.ts').replace(/\\/g, '/')}'`,
      `export * as wf from '${join(root, 'src/shared/comfy-workflows.ts').replace(/\\/g, '/')}'`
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
const { layout, recipes, wf } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const section = (t) => console.log(`\n${t}`)
const nodes = (g) => Object.values(g.nodes)
const byClass = (g, c) => nodes(g).filter((n) => n.class_type === c)
const one = (g, c) => byClass(g, c)[0]
const defaults = (r) => Object.fromEntries(r.params.filter((p) => p.default !== undefined).map((p) => [p.key, p.default]))
const validate = (g, what, allow = () => false) => {
  if (!info) return
  const { issues, missingClasses } = wf.validateWorkflow(g.nodes, info)
  const errors = issues.filter((i) => i.level === 'error' && !/isn’t one of|not one of|installed/i.test(i.message) && !allow(i))
  ok(!missingClasses.filter((c) => !allow({ message: c })).length, `${what}: every node class exists in this ComfyUI${missingClasses.length ? ` (missing ${missingClasses.join(', ')})` : ''}`)
  ok(!errors.length, `${what}: validates against /object_info${errors.length ? '\n' + errors.map((e) => '       ' + e.message).join('\n') : ''}`)
}

section('boxes as anyone gives them')
{
  const b = layout.normalizeBoxes([
    { x: 0.1, y: 0.2, w: 0.5, h: 0.3, kind: 'text', text: 'SALE', desc: 'big red caps' },
    { bbox: [200, 100, 500, 600], type: 'obj', caption: 'a cat' },
    { x: 100, y: 0, width: 500, height: 1000, label: 'character', description: 'a knight', color_palette: ['#ff0000', 'nope', '#00FF00'] },
    { x: 0.9, y: 0.9, w: 0.5, h: 0.5, desc: 'off the edge' },
    { x: 0.5, y: 0.5, w: 0, h: 0, desc: 'too small' },
    'junk'
  ])
  ok(b.length === 4, 'four usable boxes (a zero-size one and junk dropped)')
  ok(b[0].kind === 'text' && b[0].text === 'SALE', 'a text box keeps its words')
  ok(Math.abs(b[1].x - 0.1) < 1e-9 && Math.abs(b[1].y - 0.2) < 1e-9 && Math.abs(b[1].w - 0.5) < 1e-9 && Math.abs(b[1].h - 0.3) < 1e-9, 'bbox [y0, x0, y1, x1] on 0–1000')
  ok(b[2].kind === 'character' && Math.abs(b[2].x - 0.1) < 1e-9 && b[2].h === 1 && b[2].palette.join() === '#FF0000,#00FF00', '0–1000 x/y/width/height, a character, palettes uppercased and checked')
  ok(b[3].x + b[3].w <= 1 && b[3].y + b[3].h <= 1, 'kept inside the picture')
  ok(layout.boxWhere({ x: 0, y: 0, w: 0.3, h: 0.3 }) === 'the top left' && layout.boxWhere({ x: 0.35, y: 0.35, w: 0.3, h: 0.3 }) === 'the centre' && layout.boxWhere({ x: 0, y: 0.7, w: 1, h: 0.3 }) === 'across the bottom', 'where a box sits, in words')
}

section('MOSS-Image layout prompt')
{
  // the template's first box: x 0, y 56, 1024 × 333 on a 1024 canvas (ComfyUI: 0–1000 → pixels, centred)
  const box = { id: 'a', x: 0, y: 56 / 1024, w: 1, h: 333 / 1024, kind: 'text', text: 'MOSS', desc: 'The word MOSS' }
  const j = JSON.parse(layout.mossLayoutPrompt('A poster', [box, { id: 'b', x: 0.25, y: 0.5, w: 0.5, h: 0.25, kind: 'character', desc: 'a knight' }], 1024, 1024))
  ok(j.summary.caption === 'A poster' && j.bbox_coord_space === 'abs_centralized' && j.bbox_format === 'yxyx', 'summary + coordinate space, as the node writes')
  ok(JSON.stringify(j.items[0].bbox) === JSON.stringify([-456, -512, -123, 512]), `pixel edges, origin at the centre (${JSON.stringify(j.items[0].bbox)})`)
  ok(j.items[0].label === 'text' && j.items[0].text === 'MOSS' && j.items[1].label === 'character' && !('text' in j.items[1]), 'labels text / character / object; text only on text items')
  ok(JSON.stringify(j.items[1].bbox) === JSON.stringify([0, -256, 256, 256]), 'a box in the lower middle')
  ok(Object.keys(j.items[1]).join() === 'label,caption,bbox', 'item keys in the node’s order')
  ok(layout.mossLayoutPrompt('plain', [], 1024, 1024) === 'plain' && layout.mossLayoutPrompt('plain', [{ id: 'x', x: 0, y: 0, w: 0.5, h: 0.5, kind: 'object', desc: '' }], 1024, 1024) === 'plain', 'no boxes (or none with words) = the prompt as it is')
}

section('Ideogram 4 caption')
{
  const boxes = [{ id: 'a', x: 0.3, y: 0.2, w: 0.4, h: 0.6, kind: 'object', desc: 'A golden retriever on a skateboard', palette: ['#F5C542'] }, { id: 'b', x: 0.1, y: 0.05, w: 0.8, h: 0.1, kind: 'text', text: 'GO!', desc: 'bold sans' }]
  const c = JSON.parse(layout.ideogramCaption('A dog skating down a sunny sidewalk.', boxes, { medium: 'photograph', look: '85mm', aesthetics: 'warm', lighting: 'sunlight', palette: ['#f5c542', '#87CEEB'] }))
  ok(Object.keys(c).join() === 'high_level_description,style_description,compositional_deconstruction', 'top-level keys in order')
  ok(Object.keys(c.style_description).join() === 'aesthetics,lighting,photo,medium,color_palette' && c.style_description.color_palette.join() === '#F5C542,#87CEEB', 'photo style keys in its order, palette uppercased')
  ok(Object.keys(c.compositional_deconstruction).join() === 'background,elements', 'background before elements')
  ok(Object.keys(c.compositional_deconstruction.elements[0]).join() === 'type,bbox,desc,color_palette' && JSON.stringify(c.compositional_deconstruction.elements[0].bbox) === '[200,300,800,700]', 'an object: type, bbox [y0, x0, y1, x1] on 0–1000, desc, palette')
  ok(Object.keys(c.compositional_deconstruction.elements[1]).join() === 'type,bbox,text,desc', 'text: type, bbox, text, desc')
  const art = JSON.parse(layout.ideogramCaption('x', [], { medium: 'illustration' }))
  ok(Object.keys(art.style_description).join() === 'aesthetics,lighting,medium,art_style', 'non-photo style keys in their order')
  const plain = JSON.parse(layout.ideogramCaption('A lone sailboat at sunset.', []))
  ok(!plain.style_description && plain.compositional_deconstruction.elements.length === 1 && plain.compositional_deconstruction.background === 'A lone sailboat at sunset.', 'a plain prompt is wrapped: no style block, one element, the background')
  const given = '{"high_level_description":"A card.","compositional_deconstruction":{"background":"paper","elements":[{"type":"text","text":"ACME","desc":"bold"}]}}'
  const merged = JSON.parse(layout.ideogramCaption(given, [boxes[0]]))
  ok(merged.high_level_description === 'A card.' && merged.compositional_deconstruction.background === 'paper' && merged.compositional_deconstruction.elements.length === 2, 'a caption passes through, with the boxes added')
  ok(!layout.ideogramCaption('x', []).includes(' ') || layout.ideogramCaption('x', []).startsWith('{"'), 'compact JSON')
}

section('the editor’s instruction')
{
  const t = layout.editInstruction('make it night', [{ id: 'a', x: 0, y: 0, w: 0.3, h: 0.3, kind: 'object', desc: 'a full moon' }, { id: 'b', x: 0.6, y: 0.7, w: 0.4, h: 0.3, kind: 'text', text: 'OPEN', desc: 'neon sign' }], '<image1>')
  ok(/^<image1> has 2 coloured boxes outlined on it/.test(t), 'names the picture and the boxes')
  ok(t.includes('In the red box (the top left): a full moon.') && t.includes('In the blue box (the bottom right): write "OPEN" — neon sign.'), 'each box by its colour and place')
  ok(t.includes('leave no box outlines') && t.endsWith('Overall: make it night'), 'nothing else changes; the user’s words last')
}

const M = {
  diffusion_models: ['moss_image_sft_int8_convrot.safetensors', 'moss_image_base_int8_convrot.safetensors', 'ideogram4_int8_convrot.safetensors', 'ideogram4_unconditional_int8_convrot.safetensors', 'ideogram4_nvfp4_mixed.safetensors', 'ideogram4_unconditional_nvfp4_mixed.safetensors', 'qwen_image_2.1_int8_convrot.safetensors'],
  text_encoders: ['qwen3.5_9b_w4a8_gptq.safetensors', 'qwen3vl_8b_fp8_scaled.safetensors', 'qwen3vl_8b_nvfp4.safetensors', 'qwen3vl_8b_int8_convrot.safetensors'],
  vae: ['flux2-vae_small.safetensors', 'flux2-vae.safetensors', 'qwen_image_2.1_vae_bf16.safetensors'],
  __nodes: ['MOSSImageLayoutPrompt', 'Ideogram4Scheduler']
}
const unmet = (r, m) => r.requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name || f.endsWith('/' + q.name) : q.match.test(f))))

section('MOSS-Image recipe')
{
  const r = recipes.recipeById('moss-image')
  ok(r && r.kind === 'image' && r.params.some((p) => p.type === 'layout' && p.layout === 'moss'), 'built in, with a layout param')
  ok(unmet(r, M).length === 0 && unmet(r, { ...M, __nodes: [] }).length === 1, 'needs ComfyUI 0.42’s MOSS-Image support')
  const g = r.build({ ...defaults(r), prompt: 'A travel poster', aspect: '1:1', quality: '1', boxes: [{ x: 0.1, y: 0.05, w: 0.8, h: 0.15, kind: 'text', text: 'EXPLORE', desc: 'dark blue caps' }] }, M)
  const enc = byClass(g, 'CLIPTextEncode').map((n) => n.inputs.text)
  ok(enc.some((t) => t.startsWith('{"summary":{"caption":"A travel poster"}') && t.includes('"text":"EXPLORE"')), 'the prompt goes in as the layout JSON')
  ok(one(g, 'CLIPLoader').inputs.type === 'moss_image' && one(g, 'CLIPLoader').inputs.clip_name === 'qwen3.5_9b_w4a8_gptq.safetensors', 'the Qwen3.5 9B encoder as moss_image')
  ok(one(g, 'UNETLoader').inputs.unet_name === 'moss_image_sft_int8_convrot.safetensors', 'the SFT model (not Base)')
  ok(one(g, 'SkipLayerGuidanceDiTSimple')?.inputs.single_layers === '22' && one(g, 'KSampler').inputs.sampler_name === 'er_sde' && one(g, 'KSampler').inputs.cfg === 2.5, 'SLG at layer 22, er_sde, CFG 2.5 as the template')
  ok(one(g, 'EmptyFlux2LatentImage') && one(g, 'VAELoader').inputs.vae_name === 'flux2-vae_small.safetensors', 'Flux 2 latent + the small Flux 2 VAE')
  ok(!one(r.build({ ...defaults(r), prompt: 'x', slg: false }, M), 'SkipLayerGuidanceDiTSimple'), 'SLG can be switched off')
  // ComfyUI 0.41 has no moss_image encoder type: that one value is expected to be refused there
  validate(g, 'MOSS-Image', (i) => /moss_image|MOSSImage/.test(i.message ?? ''))
}

section('boxes in words: Qwen Image 2.1 and Flux.2 Klein')
{
  const P = { ...M, diffusion_models: [...M.diffusion_models, 'flux-2-klein-4b-fp8.safetensors'], text_encoders: [...M.text_encoders, 'qwen_3_4b.safetensors'] }
  const sign = [{ id: 't', x: 0.05, y: 0.04, w: 0.4, h: 0.12, kind: 'text', text: 'OPEN', desc: 'red neon' }, { id: 'o', x: 0.55, y: 0.5, w: 0.4, h: 0.45, kind: 'object', desc: 'a cat asleep on the counter' }]
  for (const id of ['qwen21-t2i', 'flux2-klein']) {
    const r = recipes.recipeById(id)
    ok(r?.params.some((p) => p.type === 'layout' && p.layout === 'prose'), `${id}: a layout param that reads boxes in words`)
    const g = r.build({ ...defaults(r), prompt: 'A corner shop at night', aspect: '1:1', quality: '1', boxes: sign }, P)
    const said = (gr) => nodes(gr).flatMap((n) => [n.inputs.text, n.inputs.prompt].filter((v) => typeof v === 'string'))
    const enc = said(g)
    ok(enc.some((t) => t.startsWith('A corner shop at night') && t.includes('The exact words "OPEN" are written at the top left, red neon') && t.includes('A cat asleep on the counter')), `${id}: the prompt carries each box as a sentence`)
    const plain = r.build({ ...defaults(r), prompt: 'A corner shop at night', aspect: '1:1', quality: '1' }, P)
    ok(said(plain).includes('A corner shop at night'), `${id}: no boxes, the prompt as it is`)
  }
  ok(layout.proseLayout('x', []) === 'x', 'proseLayout without boxes changes nothing')
}

section('Ideogram 4 recipe')
{
  const r = recipes.recipeById('ideogram4')
  ok(r && r.params.some((p) => p.type === 'layout' && p.layout === 'ideogram'), 'built in, with a layout param')
  ok(unmet(r, M).length === 0, 'its files + scheduler node are all it needs')
  const g = r.build({ ...defaults(r), prompt: 'A dog on a skateboard', boxes: [{ x: 0.3, y: 0.2, w: 0.4, h: 0.6, kind: 'object', desc: 'a golden retriever' }], preset: 'quality', aspect: '16:9', quality: '1' }, M)
  const caption = JSON.parse(one(g, 'CLIPTextEncode').inputs.text)
  ok(caption.high_level_description === 'A dog on a skateboard' && caption.compositional_deconstruction.elements[0].bbox.join() === '200,300,800,700', 'the caption with the box as an element')
  const guider = one(g, 'DualModelGuider')
  ok(guider && guider.inputs.cfg === 7 && Array.isArray(guider.inputs.model_negative) && Array.isArray(guider.inputs.negative), 'dual-model guidance: its unconditional model and a zeroed negative')
  ok(byClass(g, 'UNETLoader').map((n) => n.inputs.unet_name).sort().join() === 'ideogram4_int8_convrot.safetensors,ideogram4_unconditional_int8_convrot.safetensors', 'the int8 pair')
  ok(one(g, 'CFGOverride').inputs.cfg === 3 && one(g, 'CFGOverride').inputs.start_percent === 0.7, 'CFG 3 from 70 % on, as the blueprint')
  const s = one(g, 'Ideogram4Scheduler').inputs
  ok(s.steps === 48 && s.std === 1.5 && s.mu === 0, 'the Quality preset: 48 steps, std 1.5')
  ok(s.width % 16 === 0 && s.height % 16 === 0 && s.width > s.height && s.width <= 2048, `16:9 at about 1 MP (${s.width} × ${s.height})`)
  ok(one(g, 'CLIPLoader').inputs.type === 'ideogram4' && one(g, 'VAELoader').inputs.vae_name === 'flux2-vae.safetensors', 'its encoder type, the full Flux 2 VAE')
  const nv = r.build({ ...defaults(r), prompt: 'x', model: 'ideogram4_nvfp4_mixed.safetensors' }, M)
  ok(byClass(nv, 'UNETLoader').some((n) => n.inputs.unet_name === 'ideogram4_unconditional_nvfp4_mixed.safetensors') && one(nv, 'CLIPLoader').inputs.clip_name === 'qwen3vl_8b_nvfp4.safetensors', 'nvfp4 picks its own unconditional model and encoder')
  validate(g, 'Ideogram 4')
}

section('Qwen Image Edit with boxes')
{
  const r = recipes.recipeById('qwen21-edit')
  ok(r.params.some((p) => p.type === 'layout' && p.layout === 'edit' && p.source === 'images'), 'an edit layout drawn on the first picture')
  const boxes = [{ x: 0.1, y: 0.1, w: 0.3, h: 0.3, kind: 'object', desc: 'a full moon' }, { x: 0.5, y: 0.6, w: 0.4, h: 0.3, kind: 'text', text: 'OPEN', desc: 'neon' }]
  const g = r.build({ ...defaults(r), prompt: 'night', images: ['stitch/street.png', 'stitch/ref.png'], imagesSizes: [[1200, 800], null], boxes }, M)
  const loads = byClass(g, 'LoadImage').map((n) => n.inputs.image)
  ok(loads.filter((x) => x === 'stitch/street.png').length === 1 && loads.includes('stitch/ref.png'), 'the picture is loaded once (outlined copy + the original to put back onto)')
  ok(byClass(g, 'EmptyImage').map((n) => n.inputs.color).join() === `${parseInt('FF3B30', 16)},${parseInt('1E88FF', 16)}`, 'each box outlined in its colour')
  const enc = one(g, 'TextEncodeQwenImage21')
  ok(enc.inputs.prompt.startsWith('The first picture (<image1>) has 2 coloured boxes') && enc.inputs.prompt.includes('In the red box'), 'the instruction names the boxes')
  const id = (n) => Object.entries(g.nodes).find(([, x]) => x === n)[0]
  const composites = byClass(g, 'ImageCompositeMasked')
  const last = composites.find((n) => n.inputs.resize_source === true)
  ok(last && one(g, 'SaveImage').inputs.images[0] === id(last), 'the result goes back onto the untouched picture, inside the boxes only')
  ok(Array.isArray(enc.inputs['images.image_1']) && g.nodes[enc.inputs['images.image_1'][0]].class_type === 'ImageCompositeMasked', 'the editor sees the outlined copy as @image1')
  ok(one(g, 'MaskComposite') && one(g, 'GrowMask') && one(g, 'ImageBlur'), 'the boxes’ mask, softened just inside their edges')
  const plain = r.build({ ...defaults(r), prompt: 'night', images: ['a.png'] }, M)
  ok(!one(plain, 'MaskComposite') && one(plain, 'TextEncodeQwenImage21').inputs.prompt === 'night', 'no boxes: the edit as before')
  const unsized = r.build({ ...defaults(r), prompt: 'night', images: ['a.png'], boxes }, M)
  ok(!one(unsized, 'MaskComposite') && one(unsized, 'TextEncodeQwenImage21').inputs.prompt.includes('In the red box'), 'without the picture’s size: the boxes in words only')
  validate(g, 'Qwen Edit with boxes')
}

section('node classes the queue asks ComfyUI about')
{
  const asked = new Set(recipes.requiredNodeClasses())
  ok(['Ideogram4Scheduler', 'MOSSImageLayoutPrompt', 'Pixal3DMultiViewConditioning', 'RemeshMesh', 'StitchMSFlow', 'AVLatentSync'].every((c) => asked.has(c)), 'every class a recipe needs is asked for (the new ones were missed in 0.25 / 0.26)')
  const needed = recipes.RECIPES.flatMap((r) => r.requires.flatMap((q) => [q, q.or].filter((x) => x && x.folder === '__nodes')))
  const unasked = needed.filter((q) => !(q.name ? asked.has(q.name) : [...asked].some((c) => q.match.test(c))))
  ok(!unasked.length, `no node requirement left unasked${unasked.length ? ` (${unasked.map((q) => q.match ?? q.name).join(', ')})` : ''}`)
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
