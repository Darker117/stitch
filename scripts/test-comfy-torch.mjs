// Which PyTorch Stitch's ComfyUI should run on (`@shared/comfy-engine`): the CUDA indexes a driver and GPU allow, what a
// version string says about its build, which of two builds is newer, what uv says it would install, and when ComfyUI's
// fast kernels are on. On CUDA 12.8 they were off and every int8 model ran several times slower.
//   node scripts/test-comfy-torch.mjs
import { build } from 'esbuild'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, 'node_modules', '.cache', 'stitch-test-comfy-torch')
mkdirSync(dir, { recursive: true })
await build({ entryPoints: [join(root, 'src/shared/comfy-engine.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'b.mjs'), logLevel: 'error' })
const m = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(join(dir, 'b.mjs'), { force: true })

let failed = 0
const same = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`}`)
}

// Fast kernels: CUDA 13 and up only
same('CUDA 12.8 has no fast kernels', m.hasFastKernels('12.8'), false)
same('CUDA 13.0 has them', m.hasFastKernels('13.0'), true)
same('CUDA 13.4 has them', m.hasFastKernels('13.4'), true)
same('CUDA 14.0 has them', m.hasFastKernels('14.0'), true)
same('no CUDA has none', m.hasFastKernels(null), false)

// The driver's version from nvidia-smi's header, in both wordings
same('reads "CUDA UMD Version"', m.driverCudaOf('| NVIDIA-SMI 617.14    KMD Version: 617.14    CUDA UMD Version: 13.4   |'), '13.4')
same('reads "CUDA Version"', m.driverCudaOf('| NVIDIA-SMI 560.94   Driver Version: 560.94   CUDA Version: 12.6  |'), '12.6')
same('nothing to read', m.driverCudaOf('no header'), undefined)

// Which indexes to try, best first
same('a 13.4 driver on an RTX 4080', m.torchVariantsFor('13.4', 8.9), ['cu134', 'cu133', 'cu132', 'cu131', 'cu130', 'cu128'])
same('a 13.0 driver', m.torchVariantsFor('13.0', 8.9), ['cu130', 'cu128'])
same('a 14.1 driver goes down through 13', m.torchVariantsFor('14.1', 12).slice(0, 4), ['cu141', 'cu140', 'cu139', 'cu138'])
same('a 14.1 driver ends on CUDA 12.8', m.torchVariantsFor('14.1', 12).at(-1), 'cu128')
same('a driver before CUDA 13', m.torchVariantsFor('12.6', 8.9), ['cu128'])
same('a GTX 1080 (compute 6.1) stays on 12.8 whatever the driver', m.torchVariantsFor('13.4', 6.1), ['cu128'])
same('an RTX 2060 (compute 7.5) gets CUDA 13', m.torchVariantsFor('13.4', 7.5)[0], 'cu134')
same('an unreadable driver', m.torchVariantsFor(undefined, 8.9), ['cu128'])

// What a version says about its build
same('a CUDA build', m.torchVariantOf('2.15.0+cu134'), 'cu134')
same('the CPU build', m.torchVariantOf('2.15.0+cpu'), 'cpu')
same('no tag at all', m.torchVariantOf('2.15.0'), 'cpu')
same('nothing', m.torchVariantOf(undefined), 'cpu')

// Labels
same('a CUDA label', m.torchLabel('2.15.0+cu134'), 'PyTorch 2.15.0 · CUDA 13.4')
same('CUDA 12.8', m.torchLabel('2.11.0+cu128'), 'PyTorch 2.11.0 · CUDA 12.8')
same('a CPU label', m.torchLabel('2.15.0+cpu'), 'PyTorch 2.15.0 · CPU')

// Which is newer
same('a newer version wins', Math.sign(m.compareTorch('2.15.0+cu134', '2.11.0+cu128')), 1)
same('and the other way round', Math.sign(m.compareTorch('2.11.0+cu128', '2.15.0+cu134')), -1)
same('the same version on a newer CUDA is newer', Math.sign(m.compareTorch('2.11.0+cu130', '2.11.0+cu128')), 1)
same('the same build is the same', m.compareTorch('2.15.0+cu134', '2.15.0+cu134'), 0)
same('a two-digit minor sorts as a number', Math.sign(m.compareTorch('2.10.0+cu130', '2.9.1+cu130')), 1)
same('the version counts before the CUDA build', Math.sign(m.compareTorch('2.15.0+cu130', '2.14.1+cu134')), 1)

// What uv says it would do
const dry = ['Resolved 30 packages in 400ms', 'Would download 3 packages', 'Would uninstall 1 package', ' - torch==2.11.0+cu128', ' + torch==2.15.0+cu134', ' + torchaudio==2.11.1+cu134', ' + torchvision==0.29.2+cu134', ' ~ numpy==2.5.4'].join('\r\n')
same('reads the plan, not what it takes out', m.uvPlanOf(dry), { torch: '2.15.0+cu134', torchaudio: '2.11.1+cu134', torchvision: '0.29.2+cu134' })
same('nothing to do', m.uvPlanOf('Audited 3 packages in 10ms'), {})

// AMD's PyTorch (ROCm)
same('AMD’s build', m.torchVariantOf('2.15.0+rocm10.2.0'), 'rocm')
same('its ROCm version', m.rocmOf('2.15.0+rocm10.2.0'), '10.2.0')
same('a ROCm label', m.torchLabel('2.15.0+rocm10.2.0'), 'PyTorch 2.15.0 · ROCm 10.2')
same('what each build runs on', [m.torchKind('2.15.0+rocm10.2.0'), m.torchKind('2.15.0+cu134'), m.torchKind('2.15.0+cpu'), m.torchKind(undefined)], ['rocm', 'cuda', 'cpu', 'cpu'])
same('a newer ROCm of the same PyTorch is newer', Math.sign(m.compareTorch('2.15.0+rocm10.2.0', '2.15.0+rocm10.1.0')), 1)
same('a newer PyTorch on an older ROCm still is', Math.sign(m.compareTorch('2.15.0+rocm10.1.0', '2.14.0+rocm10.2.0')), 1)
const amdDry = [' + amd-torch-device-gfx1151==2.15.0+rocm10.2.0', ' + rocm-sdk-core==10.2.0', ' + torch==2.15.0+rocm10.2.0', ' + torchaudio==2.11.1+rocm10.2.0', ' + torchvision==0.29.2+rocm10.2.0'].join('\n')
same('reads AMD’s plan', [m.uvPlanOf(amdDry).torch, m.uvPlanOf(amdDry).torchvision, m.uvPlanOf(amdDry).torchaudio], ['2.15.0+rocm10.2.0', '0.29.2+rocm10.2.0', '2.11.1+rocm10.2.0'])

// When what this PC should run replaces what it has
same('nothing installed yet', m.torchBetter('2.15.0+rocm10.2.0', undefined), true)
same('AMD’s build over the processor’s of the same version (a PC set up before Stitch knew AMD cards)', m.torchBetter('2.15.0+rocm10.2.0', '2.15.0+cpu'), true)
same('…even over a newer processor build', m.torchBetter('2.15.0+rocm10.2.0', '2.16.0+cpu'), true)
same('CUDA over the processor’s', m.torchBetter('2.15.0+cu134', '2.15.0+cpu'), true)
same('never the processor’s over a GPU build (a card that’s away comes back)', m.torchBetter('2.16.0+cpu', '2.15.0+cu134'), false)
same('another vendor’s cards now', m.torchBetter('2.15.0+rocm10.2.0', '2.15.0+cu134'), true)
same('the same build again', m.torchBetter('2.15.0+rocm10.2.0', '2.15.0+rocm10.2.0'), false)
same('an older one', m.torchBetter('2.14.0+rocm10.2.0', '2.15.0+rocm10.2.0'), false)
same('a newer CUDA build as before', m.torchBetter('2.15.0+cu134', '2.11.0+cu128'), true)

console.log(failed ? `\n✗ ${failed} failed` : '\n✓ all passed')
process.exit(failed ? 1 : 0)
