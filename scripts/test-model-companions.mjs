// What removing a model offers to remove with it (src/main/services/models/companions.ts): the encoders, CLIPs, VAEs
// and 3D helpers it came with — from its catalog download and the recipes it's the model of — each saying what else
// installed still uses it. Bundles the real recipes.ts and companions.ts; the catalog entries are written here.
// Run: node scripts/test-model-companions.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'companions-'))
await build({
  stdin: {
    contents: [`export * as recipes from '${join(root, 'src/main/services/comfy/recipes.ts').replace(/\\/g, '/')}'`, `export * as comp from '${join(root, 'src/main/services/models/companions.ts').replace(/\\/g, '/')}'`].join('\n'),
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
const { recipes, comp } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}
const L = (folder, name, size = 1e9) => ({ folder, name, path: `M:/models/${folder}/${name}`, size, kind: 'other' })
const file = (folder, name) => ({ folder, name, repo: 'x', path: name, size: 1, sha256: '' })
const CATALOG = [
  { id: 'minimax-h3-fast', name: 'FastH3 (MiniMax H3)', description: '', recipes: ['h3-fast'], files: [file('diffusion_models', 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors'), file('text_encoders', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'), file('vae', 'minimax_h3_video_vae_fp16.safetensors'), file('vae', 'minimax_h3_audio_vae_fp32.safetensors')] },
  { id: 'fasth3-omni', name: 'FastH3 Omni (MiniMax H3)', description: '', recipes: ['h3-reference'], files: [file('diffusion_models', 'fasth3_omniref_8step_pruned_int8_convrot.safetensors'), file('text_encoders', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'), file('vae', 'minimax_h3_video_vae_fp16.safetensors'), file('vae', 'minimax_h3_audio_vae_fp32.safetensors')] },
  { id: 'trellis-2', name: 'TRELLIS.2 (image to 3D)', description: '', recipes: ['trellis2-3d'], files: [file('diffusion_models', 'trellis_2_int8_convrot.safetensors'), file('vae', 'trellis_2_shape_vae.safetensors'), file('vae', 'trellis_2_texture_vae.safetensors'), file('clip_vision', 'dinov3_vitl16_naf.safetensors'), file('background_removal', 'birefnet.safetensors')] },
  { id: 'pixal3d', name: 'Pixal3D (image to 3D)', description: '', recipes: ['pixal3d-3d'], files: [file('diffusion_models', 'pixal3d_int8_convrot.safetensors'), file('clip_vision', 'dinov3_vitl16_naf.safetensors'), file('background_removal', 'birefnet.safetensors')] }
]
const H3 = [L('text_encoders', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 15e9), L('vae', 'minimax_h3_video_vae_fp16.safetensors', 5e9), L('vae', 'minimax_h3_audio_vae_fp32.safetensors', 6e8)]
const omni = L('diffusion_models', 'fasth3_omniref_8step_pruned_int8_convrot.safetensors', 22e9)
const fast = L('diffusion_models', 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 22e9)
const of = (target, local) => comp.companionsOf(target, local, CATALOG, recipes.RECIPES)

console.log('removing a model offers what it came with')
{
  const alone = of(omni, [omni, ...H3])
  check('FastH3 Omni alone: its encoder and both VAEs, nothing else needs them', alone.length === 3 && alone.every((c) => !c.usedBy.length), JSON.stringify(alone.map((c) => [c.name, c.usedBy])))
  check('…each with its role and what it came with', alone.find((c) => c.folder === 'text_encoders')?.role === 'Text encoder' && alone.every((c) => c.cameWith.some((x) => /Omni/.test(x))))
  const both = of(omni, [omni, fast, ...H3])
  check('with FastH3 installed too: the same files, each still used by FastH3', both.length === 3 && both.every((c) => c.usedBy.some((x) => /FastH3/.test(x) && !/Omni/.test(x))), JSON.stringify(both.map((c) => [c.name, c.usedBy])))
  check('…named once, as its recipe (not its download as well)', both.every((c) => c.usedBy.length === 1 && c.usedBy[0] === 'FastH3' && c.cameWith.length === 1 && c.cameWith[0] === 'FastH3 Omni'), JSON.stringify(both.map((c) => [c.cameWith, c.usedBy])))
  const nv = L('diffusion_models', 'fasth3_omniref_qad_nvfp4_comfy.safetensors', 13e9)
  check('another build of the same model still needs them (the NVFP4 one)', of(omni, [omni, nv, ...H3]).every((c) => c.usedBy.some((x) => /Omni/.test(x))))
  const helper = of(L('vae', 'minimax_h3_video_vae_fp16.safetensors'), [omni, ...H3])
  check('a VAE itself offers nothing more', helper.length === 0)
  check('a model nothing knows about offers nothing', of(L('checkpoints', 'someMix_v3.safetensors'), [L('checkpoints', 'someMix_v3.safetensors'), ...H3]).length === 0)
}

console.log('3D models too')
{
  const trellis = L('diffusion_models', 'trellis_2_int8_convrot.safetensors', 4e9)
  const pixal = L('diffusion_models', 'pixal3d_int8_convrot.safetensors', 4e9)
  const helpers3d = [L('vae', 'trellis_2_shape_vae.safetensors'), L('vae', 'trellis_2_texture_vae.safetensors'), L('clip_vision', 'dinov3_vitl16_naf.safetensors'), L('background_removal', 'birefnet.safetensors')]
  const t = of(trellis, [trellis, ...helpers3d])
  check('TRELLIS.2: its shape / texture VAEs, the DINOv3 image encoder and the background remover', t.length === 4 && t.some((c) => c.role === 'Image encoder') && t.some((c) => c.role === 'Background remover'), JSON.stringify(t.map((c) => [c.name, c.role])))
  const shared = of(trellis, [trellis, pixal, ...helpers3d])
  const dino = shared.find((c) => /dinov3/.test(c.name))
  const shape = shared.find((c) => /shape_vae/.test(c.name))
  check('with Pixal3D installed: its encoder and background remover still used by Pixal3D', dino?.usedBy.some((x) => /Pixal3D/.test(x)) && shared.find((c) => /birefnet/.test(c.name))?.usedBy.some((x) => /Pixal3D/.test(x)), JSON.stringify(shared.map((c) => [c.name, c.usedBy])))
  check('…its shape VAE too (Pixal3D runs on TRELLIS.2’s VAEs)', !!shape && shape.usedBy.some((x) => /Pixal3D/.test(x)), JSON.stringify(shape))
  const mixed = of(omni, [omni, ...H3, L('text_encoders', 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', 27e9)].concat([fast]).filter((m) => !/audio_vae/.test(m.name)).concat([L('vae', 'minimax_h3_audio_vae_fp32.safetensors', 6e8)]))
  check('every H3 encoder build counts (int8 and nvfp4)', mixed.filter((c) => c.folder === 'text_encoders').length === 2, JSON.stringify(mixed.map((c) => c.name)))
  const order = of(omni, [omni, ...H3, L('loras', 'x.safetensors')])
  check('loras a recipe can take aren’t offered as what it came with', !order.some((c) => c.folder === 'loras'))
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
