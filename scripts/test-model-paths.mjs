// Which model folders Stitch hands a ComfyUI (`services/models/home.ts`): a base another app's yaml already points at
// (Stability Matrix's lists only the folders it knows) still gets the ones it leaves out, so Idol, MSFlow, HY-Motion and
// MoGe's files are seen there. It used to drop that whole base, and those models never counted as installed.
//   node scripts/test-model-paths.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, 'node_modules', '.cache', 'stitch-test-model-paths')
mkdirSync(dir, { recursive: true })
const box = mkdtempSync(join(tmpdir(), 'stitch-model-paths-'))
const comfy = join(box, 'ComfyUI')
const shared = join(box, 'Data', 'Models')
mkdirSync(comfy, { recursive: true })
mkdirSync(shared, { recursive: true })

const stubs = {
  electron: `export const app = { getPath: () => ${JSON.stringify(box)}, getAppPath: () => ${JSON.stringify(box)} }; export const shell = {}`,
  settings: `export const getSettings = () => globalThis.__settings ?? {}; export const updateSettings = () => {}`,
  process: `export const comfyDir = () => ${JSON.stringify(comfy)}; export const comfyHome = () => ${JSON.stringify(comfy)}`,
  system: `export const detectStabilityMatrix = () => undefined`
}
await build({
  entryPoints: [join(root, 'src/main/services/models/home.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [
    {
      name: 'stubs',
      setup: (b) => {
        b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' }))
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onResolve({ filter: /\/settings$/ }, () => ({ path: 'settings', namespace: 'stub' }))
        b.onResolve({ filter: /comfy\/process$/ }, () => ({ path: 'process', namespace: 'stub' }))
        b.onResolve({ filter: /\/system$/ }, () => ({ path: 'system', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js' }))
      }
    }
  ]
})
const home = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(join(dir, 'b.mjs'), { force: true })

let failed = 0
const check = (name, ok, more) => {
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${name}${ok || !more ? '' : ` — ${more}`}`)
}

const yaml = join(comfy, 'extra_model_paths.yaml')
const LAYOUT_KEYS = ['idol', 'msflow', 'hymotion', 'geometry_estimation']

// No yaml: a base is entirely Stitch's to hand over.
let missing = home.keysComfyMisses(shared)
check('without a yaml every folder of a base is handed over', LAYOUT_KEYS.every((k) => missing.includes(k)) && missing.includes('checkpoints'), missing.join(', '))

// Stability Matrix's yaml: the folders it knows, none of Stitch's newer ones.
writeFileSync(
  yaml,
  ['stability_matrix:', `  base_path: ${shared.replace(/\\/g, '/')}`, '  checkpoints: StableDiffusion', '  vae: VAE', '  diffusion_models: DiffusionModels', '  clip_vision: ClipVision', ''].join('\n')
)
missing = home.keysComfyMisses(shared)
check('the folders its yaml lists are left to it', !missing.includes('checkpoints') && !missing.includes('vae') && !missing.includes('diffusion_models'), missing.join(', '))
check('the ones it leaves out are handed over', LAYOUT_KEYS.every((k) => missing.includes(k)), missing.join(', '))

const bases = home.basesForComfy([shared])
check('the base is kept for those folders', bases.length === 1 && bases[0].keys.includes('idol'), JSON.stringify(bases))
const text = home.comfyYamlFor(bases)
check('the yaml names Idol under that base', /idol:/.test(text) && text.includes(shared.replace(/\\/g, '/')), text.slice(0, 300))
check('and not what the other yaml has already', !/^\s*checkpoints:/m.test(text), text.slice(0, 300))

// ComfyUI's own models folder is always read.
check("ComfyUI's own models folder needs nothing", home.keysComfyMisses(join(comfy, 'models')).length === 0)

rmSync(box, { recursive: true, force: true })
console.log(failed ? `\n✗ ${failed} failed` : '\n✓ all passed')
process.exit(failed ? 1 : 0)
