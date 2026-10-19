// The 3D studio: TRELLIS.2 / Pixal3D graphs (every setting reaches its node), the memory fit check and the shared
// tables. Bundles the real recipes.ts + @shared/three-d in Node — no ComfyUI, no Electron.
// With a ComfyUI's /object_info saved to a file, every graph is also validated against it:
//   node scripts/test-three-d.mjs [--info <object_info.json>]
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'three-d-'))
const infoArg = process.argv.indexOf('--info')
const info = infoArg > 0 ? JSON.parse(readFileSync(process.argv[infoArg + 1], 'utf8')) : null

await build({
  stdin: {
    contents: [
      `export * as recipes from '${join(root, 'src/main/services/comfy/recipes.ts').replace(/\\/g, '/')}'`,
      `export * as three from '${join(root, 'src/shared/three-d.ts').replace(/\\/g, '/')}'`,
      `export * as wf from '${join(root, 'src/shared/comfy-workflows.ts').replace(/\\/g, '/')}'`,
      `export * as clean from '${join(root, 'src/renderer/src/features/studio/three/engine/cleanup.ts').replace(/\\/g, '/')}'`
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
const { recipes, three, wf, clean } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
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

const MODELS = {
  diffusion_models: ['trellis_2_int8_convrot.safetensors', 'trellis_2_bf16.safetensors', 'pixal3d_int8_convrot.safetensors', 'pixal3d_multiview_int8_convrot.safetensors', 'krea2_turbo_int8_convrot.safetensors'],
  vae: ['trellis_2_shape_vae_bf16.safetensors', 'trellis_2_texture_vae_bf16.safetensors', 'qwen_image_vae.safetensors'],
  clip_vision: ['dino_v3_L_naf_fp32.safetensors', 'dino_v3_vit_l.safetensors'],
  geometry_estimation: ['moge_2_vitl_normal_fp16.safetensors'],
  background_removal: ['birefnet.safetensors'],
  __nodes: []
}
const defaults = (r) => Object.fromEntries(r.params.filter((p) => p.default !== undefined).map((p) => [p.key, p.default]))
const nodes = (g) => Object.values(g.nodes)
const byClass = (g, c) => nodes(g).filter((n) => n.class_type === c)
const one = (g, c) => byClass(g, c)[0]

const trellis = recipes.recipeById('trellis2-3d')
const pixal = recipes.recipeById('pixal3d-3d')

section('recipes')
ok(trellis && pixal, 'both 3D recipes are built in')
ok(trellis.kind === '3d' && pixal.kind === '3d', 'kind 3d')
for (const r of [trellis, pixal]) {
  const g = r.build({ ...defaults(r), image: 'stitch/chair.png', seed: 7 }, MODELS)
  ok(one(g, 'SaveGLB'), `${r.name}: saves a GLB`)
  ok(byClass(g, 'KSampler').length === 4, `${r.name}: four sampling stages`)
  ok(one(g, 'LoadImage').inputs.image === 'stitch/chair.png', `${r.name}: the picture`)
  ok(one(g, 'Trellis2UpsampleStage').inputs.target_resolution === 1024, `${r.name}: detail 1024 by default`)
  ok(one(g, 'UNETLoader').inputs.unet_name === (r === pixal ? 'pixal3d_int8_convrot.safetensors' : 'trellis_2_int8_convrot.safetensors'), `${r.name}: its own int8 weights (not the multi-view / bf16 file)`)
  ok(one(g, 'ApplyTextureToMesh') && one(g, 'BakeNormalMapFromMesh') && one(g, 'BakeAmbientOcclusion'), `${r.name}: PBR textures with normal + AO maps`)
  ok(one(g, 'ImageCropToMask').inputs.pad_factor === (r === pixal ? 1.1 : 1), `${r.name}: the model's own crop margin`)
  const seeds = byClass(g, 'KSampler').map((n) => n.inputs.seed)
  ok(seeds[0] === 7 && seeds.every((s) => s >= 7 && s <= 9), `${r.name}: the seed reaches every stage`)
  if (info) {
    const { issues, missingClasses } = wf.validateWorkflow(g.nodes, info)
    const errors = issues.filter((i) => i.level === 'error' && !/isn’t one of|not one of|installed/i.test(i.message))
    ok(!missingClasses.length, `${r.name}: every node class exists in this ComfyUI${missingClasses.length ? ` (missing ${missingClasses.join(', ')})` : ''}`)
    ok(!errors.length, `${r.name}: validates against /object_info${errors.length ? '\n' + errors.map((e) => '       ' + e.message).join('\n') : ''}`)
    const warn = issues.filter((i) => i.level === 'warning')
    ok(!warn.length, `${r.name}: no unknown inputs${warn.length ? '\n' + warn.map((e) => '       ' + e.message).join('\n') : ''}`)
  }
}

section('settings reach their nodes')
{
  const g = pixal.build({ ...defaults(pixal), image: 'a.png', camera: 'manual', fov: 30, detail: '2048', faces: 50000, decimation: 'qem', textureSize: '2048', aoMap: false, normalMap: false, remesh: false, removeBackground: false, structSteps: 30, shapeCfg: 4, texScheduler: 'karras', structShift: 3, creaseAngle: 45 }, MODELS)
  ok(one(g, 'Pixal3DConditioning').inputs.camera_angle_x === 30 && !one(g, 'MoGeInference'), 'manual field of view, no MoGe')
  ok(one(g, 'Trellis2UpsampleStage').inputs.target_resolution === 2048, 'detail 2048')
  ok(one(g, 'DecimateMesh').inputs.target_face_count === 50000 && one(g, 'DecimateMesh').inputs.placement_mode === 'qem', 'faces + QEM decimation')
  ok(one(g, 'UnwrapMesh').inputs.resolution === 2048 && one(g, 'BakeTextureFromVoxel').inputs.texture_size === 2048, 'texture size')
  ok(!one(g, 'BakeAmbientOcclusion') && !one(g, 'BakeNormalMapFromMesh'), 'no AO / normal maps when off')
  ok(!one(g, 'RemeshMesh'), 'no remesh when off')
  ok(!one(g, 'RemoveBackground') && JSON.stringify(one(g, 'ImageCropToMask').inputs.masks) === JSON.stringify([Object.keys(g.nodes).find((k) => g.nodes[k].class_type === 'LoadImage'), 1]), 'the picture’s own transparency when the remover is off')
  const ks = byClass(g, 'KSampler')
  ok(ks[0].inputs.steps === 30, 'structure steps')
  ok(ks[1].inputs.cfg === 4, 'shape guidance')
  ok(ks[3].inputs.scheduler === 'karras', 'texture schedule')
  ok(one(g, 'ModelSamplingSD3').inputs.shift === 3, 'structure shift')
  ok(byClass(g, 'MeshSmoothNormals').every((n) => n.inputs.crease_angle === 45), 'crease angle')
  const v = pixal.build({ ...defaults(pixal), image: 'a.png', textures: false }, MODELS)
  ok(one(v, 'PaintMesh') && !one(v, 'UnwrapMesh'), 'vertex colours when textures are off')
  const m = pixal.build({ ...defaults(pixal), image: 'a.png' }, MODELS)
  ok(one(m, 'MoGeInference') && one(m, 'MoGeGeometryToFOV'), 'Pixal3D estimates the camera by default')
}

section('multi-view')
{
  const unmet = (r, m) => r.requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name || f.endsWith('/' + q.name) : q.match.test(f))))
  const mv = recipes.recipeById('pixal3d-mv-3d')
  ok(mv && mv.kind === '3d' && mv.mode === 'image-to-3d', 'Pixal3D multi-view is built in')
  ok(unmet(mv, { ...MODELS, __nodes: ['Pixal3DMultiViewConditioning'] }).length === 0, 'its files + ComfyUI’s multi-view node are all it needs')
  ok(unmet(mv, MODELS).length === 1, 'without the multi-view node it isn’t available')
  ok(unmet(mv, { ...MODELS, diffusion_models: ['pixal3d_int8_convrot.safetensors'], __nodes: ['Pixal3DMultiViewConditioning'] }).length === 1, 'the single-view Pixal3D file doesn’t count for it')
  const g = mv.build({ ...defaults(mv), image: 'f.png', left: 'l.png', back: 'b.png', right: 'r.png', seed: 3 }, MODELS)
  const id = (n) => Object.entries(g.nodes).find(([, x]) => x === n)[0]
  const c = one(g, 'Pixal3DMultiViewConditioning')
  ok(byClass(g, 'LoadImage').map((n) => n.inputs.image).join() === 'f.png,l.png,b.png,r.png', 'four views loaded, front first')
  ok(byClass(g, 'RemoveBackground').length === 4 && byClass(g, 'LoadBackgroundRemovalModel').length === 1, 'each view cut out, with one background remover')
  ok(byClass(g, 'ImageCropToMask').every((n) => n.inputs.pad_factor === 1.1), 'every view cropped like Pixal3D’s rig (1.1)')
  const crops = byClass(g, 'ImageCropToMask').map(id)
  ok(['front', 'left', 'back', 'right'].every((v, i) => c.inputs[v]?.[0] === crops[i]), 'each crop reaches its view of the conditioning')
  ok(c.inputs.fov === 20 && !one(g, 'MoGeInference'), 'turnaround framing (20°) by default, no MoGe')
  ok(one(g, 'UNETLoader').inputs.unet_name === 'pixal3d_multiview_int8_convrot.safetensors', 'the multi-view weights')
  ok(one(g, 'SaveGLB').inputs.filename_prefix === 'stitch/3d/pixal3d-mv' && byClass(g, 'KSampler').length === 4, 'the same four stages, saved as a GLB')
  const two = mv.build({ ...defaults(mv), image: 'f.png', back: 'b.png' }, MODELS)
  const c2 = one(two, 'Pixal3DMultiViewConditioning')
  ok(c2.inputs.front && c2.inputs.back && !c2.inputs.left && !c2.inputs.right && byClass(two, 'LoadImage').length === 2, 'only the views given are connected')
  ok(one(mv.build({ ...defaults(mv), image: 'f.png', camera: 'moge' }, MODELS), 'MoGeInference'), 'MoGe on the front when asked')
  ok(one(mv.build({ ...defaults(mv), image: 'f.png', camera: 'manual', fov: 35 }, MODELS), 'Pixal3DMultiViewConditioning').inputs.fov === 35, 'a set field of view')
  if (info) {
    const { issues, missingClasses } = wf.validateWorkflow(g.nodes, info)
    const errors = issues.filter((i) => i.level === 'error' && !/isn’t one of|not one of|installed/i.test(i.message))
    ok(!missingClasses.length, `every node class exists in this ComfyUI${missingClasses.length ? ` (missing ${missingClasses.join(', ')})` : ''}`)
    ok(!errors.length, `validates against /object_info${errors.length ? '\n' + errors.map((e) => '       ' + e.message).join('\n') : ''}`)
  }
  const sheet = { front: 'F', 'profile-left': 'L', back: 'B', 'profile-right': 'R', 'full-body': 'FB' }
  ok(JSON.stringify(three.sheetViews(sheet)) === JSON.stringify({ front: 'F', left: 'L', back: 'B', right: 'R' }), 'a sheet’s front, profiles and back become the four views')
  ok(JSON.stringify(three.sheetViews({ 'full-body': 'FB', front: 'F' })) === JSON.stringify({ front: 'FB' }), 'a sheet without sides: the full body alone')
  ok(JSON.stringify(three.sheetViews({}, 'P')) === JSON.stringify({ front: 'P' }), 'no sheet: the portrait')
  ok(three.viewCount({ front: 'a', back: 'b' }) === 2 && three.meshModel('pixal3d-mv').views === true, 'views counted; the multi-view model says it takes them')
}

section('HY-Motion')
{
  // as jobs.ts recipeUnmet: a requirement is met by a file (or node class) matching it
  const unmet = (r, m) => r.requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name || f.endsWith('/' + q.name) : q.match.test(f))))
  const hy = recipes.recipeById('hy-motion')
  const M = { ...MODELS, hymotion: ['ckpts/tencent/HY-Motion-1.0/latest.ckpt', 'ckpts/tencent/HY-Motion-1.0/config.yml', 'ckpts/Qwen3-8B-bnb-4bit/model.safetensors', 'ckpts/clip-vit-large-patch14/model.safetensors'], __nodes: ['HYMotionGenerate', 'HYMotionExportGLB', 'StitchFilePath', 'StitchKeep3D'] }
  ok(hy && hy.kind === '3d', 'the recipe is built in')
  ok(unmet(hy, M).length === 0, 'its requirements are met by the extension + files')
  ok(unmet(hy, { ...M, __nodes: [] }).length === 2, 'without the extension and Stitch’s file nodes it isn’t available')
  const g = hy.build({ prompt: 'a person waves', character: 'stitch/char.glb', duration: 20, seed: 5 }, M)
  ok(one(g, 'HYMotionLoadLLM').inputs.model_name === 'Qwen3-8B-bnb-4bit' && one(g, 'HYMotionLoadLLM').inputs.quantization === 'bnb-4bit', 'the 4-bit Qwen3-8B, loaded as bnb-4bit')
  ok(one(g, 'HYMotionGenerate').inputs.duration === 12, 'duration capped at 12 s')
  ok(one(g, 'StitchFilePath').inputs.file === 'stitch/char.glb', 'the uploaded character goes through StitchFilePath')
  ok(Array.isArray(one(g, 'HYMotionExportGLB').inputs.target_glb_path) && Array.isArray(one(g, 'StitchKeep3D').inputs.paths), 'export → keep, linked')
  const lite = hy.build({ prompt: 'x', character: 'c.glb', model: 'HY-Motion-1.0' }, { ...M, hymotion: ['ckpts/tencent/HY-Motion-1.0-Lite/latest.ckpt', 'ckpts/Qwen3-8B-bnb-4bit/model.safetensors'] })
  ok(one(lite, 'HYMotionLoadNetwork').inputs.model_name === 'HY-Motion-1.0-Lite', 'falls back to the Lite model when only it is installed')
  if (info) {
    const { missingClasses } = wf.validateWorkflow(g.nodes, info)
    ok(missingClasses.every((c) => /^(HYMotion|Stitch)/.test(c)), 'only extension / Stitch classes can be missing from a ComfyUI without them')
  }
}

section('MSFlow')
{
  const unmet = (r, m) => r.requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name || f.endsWith('/' + q.name) : q.match.test(f))))
  const ms = recipes.recipeById('msflow-motion')
  // ComfyUI lists the folder with Windows separators; the node also takes a latest.pt
  const M = { msflow: ['MMDiT_xyz_pretrained\\model\\latest.tar', 'MMDiT_xyz_pretrained\\config.yaml', 'distilbert-base-uncased\\model.safetensors', 'distilbert-base-uncased\\config.json'], __nodes: ['StitchMSFlow'] }
  ok(ms && ms.kind === '3d' && ms.mode === 'text-to-motion', 'the recipe is built in (3D, text to motion)')
  ok(unmet(ms, M).length === 0, 'its requirements are met by the files laid out as on Hugging Face + Stitch’s node')
  ok(unmet(ms, { ...M, msflow: ['MMDiT_xyz_pretrained/latest.pt', 'distilbert-base-uncased/model.safetensors'] }).length === 0, 'a latest.pt counts too')
  ok(unmet(ms, { ...M, __nodes: [] }).length === 1, 'without Stitch’s node it isn’t available')
  ok(unmet(ms, { ...M, msflow: ['MMDiT_xyz_pretrained\\model\\latest.tar'] }).length === 1, 'without DistilBERT it isn’t available')
  const g = ms.build({ prompt: 'a person waves', duration: 30, cfg: 99, steps: 3, seed: 5 }, M)
  const n = one(g, 'StitchMSFlow')
  ok(nodes(g).length === 1 && n, 'one node: StitchMSFlow')
  ok(n.inputs.seconds === 9.8 && n.inputs.guidance === 10 && n.inputs.steps === 10, 'length, guidance and steps clamped to what it takes')
  ok(n.inputs.prompt === 'a person waves' && n.inputs.seed === 5 && n.inputs.filename_prefix === 'stitch/3d/msflow', 'prompt, seed and the output folder')
  const d = one(ms.build({ prompt: 'x' }, M), 'StitchMSFlow').inputs
  ok(d.seconds === 4 && d.guidance === 3 && d.steps === 50, 'its demo’s defaults: 4 s, guidance 3, 50 steps')
  if (info) {
    const { missingClasses } = wf.validateWorkflow(g.nodes, info)
    ok(missingClasses.every((c) => c === 'StitchMSFlow'), 'only Stitch’s node can be missing from a ComfyUI without it')
  }
}

section('fits on this GPU?')
{
  const g16 = [{ name: 'RTX 4080', totalGb: 16 }]
  ok(three.meshFit({ detail: '1024', textureSize: '2048' }, g16).verdict !== 'unlikely', '1024 with 2K textures runs on 16 GB')
  ok(three.meshFit({ detail: '1024', textureSize: '4096' }, g16).verdict !== 'unlikely', '1024 at 4K textures fits or is tight on 16 GB (measured: 14.8 GB peak)')
  ok(three.meshFit({ detail: '1536', textureSize: '4096' }, g16).verdict === 'unlikely', '1536 is warned on 16 GB (measured: it crawled)')
  ok(three.meshFit({ detail: '2048', textureSize: '8192' }, g16).verdict === 'unlikely', '2048 + 8K textures won’t fit on 16 GB')
  ok(three.meshFit({ detail: '1024' }, [{ name: 'RTX 3060', totalGb: 8 }]).verdict === 'unlikely', '8 GB cards are warned')
  ok(three.meshFit({}, []).verdict === 'unlikely', 'no GPU → warned')
  ok(three.meshFit({ detail: '1536' }, [{ name: 'small', totalGb: 8 }, { name: 'RTX 4090', totalGb: 24 }]).gpu.name === 'RTX 4090', 'judged on the biggest GPU')
  ok(three.meshVramGb({ detail: 1536, textures: false }) < three.meshVramGb({ detail: 1536, textures: true }), 'textures add memory')
  ok(three.meshFit({ detail: '1024', textureSize: '4096' }, g16, 'pixal3d').verdict === 'fits', 'Pixal3D at 1024 + 4K fits on 16 GB (measured: 12.3 GB peak)')
  ok(!/Lower Detail/.test(three.meshFit({ detail: '1024', textureSize: '4096' }, [{ name: 'small', totalGb: 12 }]).note), 'at the lowest detail the note suggests the textures instead')
}

section('rebuild the mesh')
{
  const unmet = (r, m) => r.requires.filter((q) => !q.optional && !(m[q.folder] ?? []).some((f) => (q.name ? f === q.name || f.endsWith('/' + q.name) : q.match.test(f))))
  const rc = recipes.recipeById('mesh-cleanup')
  ok(rc && rc.kind === '3d' && rc.mode === 'mesh-cleanup', 'the recipe is built in')
  ok(unmet(rc, { __nodes: ['StitchLoadMesh', 'StitchBakeFromMesh', 'RemeshMesh'] }).length === 0, 'Stitch’s mesh nodes + ComfyUI 0.41’s are all it needs')
  ok(unmet(rc, { __nodes: ['RemeshMesh'] }).length === 1, 'without Stitch’s nodes it isn’t available')
  const g = rc.build({ ...defaults(rc), model: 'stitch/helmet.glb' }, {})
  const chain = ['StitchLoadMesh', 'WeldVertices', 'FillHoles', 'RemeshMesh', 'DecimateMesh', 'MeshSmoothNormals', 'UnwrapMesh', 'StitchBakeFromMesh', 'BakeNormalMapFromMesh', 'ApplyTextureToMesh', 'SaveGLB']
  ok(chain.every((c) => byClass(g, c).length), 'load → weld → fill holes → remesh → simplify → normals → unwrap → bake colours + normal map → apply → save')
  ok(!byClass(g, 'BakeAmbientOcclusion').length, 'no AO map unless asked')
  const id = (cls) => Object.entries(g.nodes).find(([, n]) => n.class_type === cls)[0]
  ok(one(g, 'StitchBakeFromMesh').inputs.high_poly[0] === id('StitchLoadMesh'), 'colours come from the original model')
  ok(one(g, 'BakeNormalMapFromMesh').inputs.high_poly[0] === id('RemeshMesh'), 'the normal map comes from the smoothed surface, not the rough original')
  ok(one(g, 'RemeshMesh').inputs.resolution === 512 && one(g, 'RemeshMesh').inputs.smooth_iters === 4 && one(g, 'DecimateMesh').inputs.target_face_count === 200000, 'defaults: 512 grid, 4 smoothing passes, 200k faces')
  ok(one(g, 'StitchLoadMesh').inputs.file === 'stitch/helmet.glb' && one(g, 'SaveGLB').inputs.filename_prefix === 'stitch/3d/cleaned', 'reads the uploaded model, saves into stitch/3d')
  const plain = rc.build({ model: 'm.glb', keepColours: false, remesh: false, fillHoles: false, faces: 0 }, {})
  ok(!byClass(plain, 'UnwrapMesh').length && !byClass(plain, 'RemeshMesh').length && !byClass(plain, 'FillHoles').length && !byClass(plain, 'DecimateMesh').length, 'every step can be switched off')
  if (info) {
    const { issues, missingClasses } = wf.validateWorkflow(g.nodes, info)
    const errors = issues.filter((i) => i.level === 'error')
    ok(missingClasses.every((c) => /^Stitch/.test(c)), 'only Stitch’s nodes can be missing from a ComfyUI without them')
    ok(!errors.length, 'ComfyUI accepts the graph' + (errors.length ? ': ' + JSON.stringify(errors).slice(0, 600) : ''))
  }
}

section('quick clean-up')
{
  // a rough sphere (noise on every vertex, its seam column duplicated like a UV seam) + a small stray cube
  const pos = []
  const idx = []
  const R = 24, C = 48
  let s = 7
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5
  const noise = new Map()
  const grid = []
  for (let r = 0; r <= R; r++) {
    grid.push([])
    for (let c = 0; c <= C; c++) {
      const th = (r / R) * Math.PI, ph = (c / C) * Math.PI * 2
      const key = r === 0 ? 'top' : r === R ? 'bottom' : `${r}:${c % C}`
      if (!noise.has(key)) noise.set(key, 1 + rand() * 0.12)
      const k = noise.get(key)
      grid[r].push(pos.length / 3)
      pos.push(Math.sin(th) * Math.cos(ph) * k, Math.cos(th) * k, Math.sin(th) * Math.sin(ph) * k)
    }
  }
  for (let r = 0; r < R; r++)
    for (let c = 0; c < C; c++) {
      const a = grid[r][c], b = grid[r + 1][c], cc = grid[r + 1][c + 1], d = grid[r][c + 1]
      idx.push(a, cc, b, a, d, cc)
    }
  const sphereFaces = idx.length / 3
  const cube = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(([x, y, z]) => [2 + x * 0.1, 2 + y * 0.1, 2 + z * 0.1])
  const base = pos.length / 3
  for (const p of cube) pos.push(...p)
  for (const [a, b, c] of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [1, 2, 6], [1, 6, 5], [0, 4, 7], [0, 7, 3]]) idx.push(base + a, base + b, base + c)
  const P = Float32Array.from(pos)
  const I = Uint32Array.from(idx)
  const topo = clean.buildTopology(P, I)
  ok(topo.welded < P.length / 3, `seam copies and pole points weld (${P.length / 3} → ${topo.welded} vertices)`)
  ok(topo.compFaces.length === 2, `two pieces: the sphere and the cube (${topo.compFaces.length})`)
  const loose = clean.looseCount(topo, Math.ceil(sphereFaces * 0.05))
  ok(loose.pieces === 1 && loose.faces === 12, 'a 5% threshold finds the cube')
  const before = clean.roughness(P, topo)
  const out = clean.cleanMesh(P, I, topo, { minFaces: Math.ceil(sphereFaces * 0.05), smooth: 4 })
  ok(out.removedPieces === 1 && out.removedFaces === 12 && out.index.length === sphereFaces * 3, 'the cube goes, the sphere stays whole')
  const after = clean.roughness(out.positions, topo)
  ok(after < before * 0.45, `smoothing evens the surface out (roughness ${before.toFixed(4)} → ${after.toFixed(4)})`)
  let rSum = 0, rN = 0
  for (let i = 0; i < base; i++) rSum += Math.hypot(out.positions[i * 3], out.positions[i * 3 + 1], out.positions[i * 3 + 2]), rN++
  ok(Math.abs(rSum / rN - 1) < 0.05, `Taubin keeps its size (mean radius ${(rSum / rN).toFixed(3)})`)
  let cracks = 0
  for (let r = 1; r < R; r++) {
    const a = grid[r][0] * 3, b = grid[r][C] * 3
    if (Math.hypot(out.positions[a] - out.positions[b], out.positions[a + 1] - out.positions[b + 1], out.positions[a + 2] - out.positions[b + 2]) > 1e-6) cracks++
  }
  ok(cracks === 0, 'seam copies move together (no cracks)')
  let outward = 0, unit = 0
  for (let i = 0; i < base; i++) {
    const nx = out.normals[i * 3], ny = out.normals[i * 3 + 1], nz = out.normals[i * 3 + 2]
    if (nx * out.positions[i * 3] + ny * out.positions[i * 3 + 1] + nz * out.positions[i * 3 + 2] > 0) outward++
    if (Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-4) unit++
  }
  ok(outward === base && unit === base, `normals are unit length and face outwards (${outward} outward, ${unit} unit of ${base})`)
  const none = clean.cleanMesh(P, I, topo, { minFaces: 0, smooth: 0 })
  ok(none.removedFaces === 0 && none.positions.every((v, i) => Math.abs(v - P[i]) < 1e-6), 'all off = the model as it was')
}

section('tables')
ok(three.MESH_MODELS.every((m) => recipes.recipeById(m.recipeId)), 'every mesh model has its recipe')
ok(three.RIGS.length === 9 && three.RIGS.every((r) => r.animations.length), 'nine skeletons, each with its animations')
ok(three.objectPrompt('a red chair').startsWith('a red chair. A single subject'), 'object prompt words (prose)')
ok(three.objectPrompt('1girl, knight', 'tags').endsWith('three-quarter view'), 'object prompt words (tags)')

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
