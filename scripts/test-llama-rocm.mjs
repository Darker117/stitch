// AMD's ROCm math libraries for llama.cpp's ROCm build (`src/main/services/llama/rocm.ts`): which wheel of AMD's index
// fits a build, the fetch + unpack against a stand-in index (small made-up wheels), the PATH llama.cpp's processes get.
//   node scripts/test-llama-rocm.mjs
//   --real [--chip gfx1151] [--version 10.0] [--llama <folder of a llama.cpp ROCm build>] [--keep]
//       the real wheels from AMD's index into a scratch folder (≈270 MB down, ≈0.3 GB unpacked); with --llama, that
//       build's `llama-server --list-devices` with them on PATH — on a PC with a Radeon ROCm runs it must list the card.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, 'node_modules', '.cache', 'stitch-test-llama-rocm')
mkdirSync(dir, { recursive: true })
await build({ entryPoints: [join(root, 'src/main/services/llama/rocm.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'b.mjs'), logLevel: 'error' })
const m = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(join(dir, 'b.mjs'), { force: true })

let failed = 0
const same = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`}`)
}
const has = (f) => process.argv.includes(f)
const arg = (f) => (has(f) ? process.argv[process.argv.indexOf(f) + 1] : undefined)
const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

// The ROCm a build was made for, from its zip's name
same('llama.cpp’s ROCm zip names its ROCm', m.rocmVersionOfZip('llama-b12973-bin-win-rocm-10.0-x64.zip'), '10.0')
same('an older hip-radeon zip names none (it brought its libraries)', m.rocmVersionOfZip('llama-b6000-bin-win-hip-radeon-x64.zip'), undefined)
same('a Vulkan zip names none', m.rocmVersionOfZip('llama-b12973-bin-win-vulkan-x64.zip'), undefined)

// Which wheel on AMD's index page
const links = (pkg, versions) => `<html><body>${versions.flatMap((v) => [`linux_x86_64`, `win_amd64`].map((p) => `<a href="${pkg}-${v}-py3-none-${p}.whl">x</a><br/>`)).join('\n')}</body></html>`
const PAGE = 'https://example.test/whl/rocm-sdk-libraries/'
const pick = (versions, want, exact) => m.pickWheel(links('rocm_sdk_libraries', versions), PAGE, 'rocm-sdk-libraries', want, exact)?.name
same('the build’s own ROCm version', pick(['10.0.0', '10.1.0', '10.2.0'], '10.0'), 'rocm_sdk_libraries-10.0.0-py3-none-win_amd64.whl')
same('its newest patch', pick(['10.0.0', '10.0.2', '10.0.1', '10.1.0'], '10.0'), 'rocm_sdk_libraries-10.0.2-py3-none-win_amd64.whl')
same('not there: the next minor rather than the one before', pick(['10.0.0', '10.2.0'], '10.1'), 'rocm_sdk_libraries-10.2.0-py3-none-win_amd64.whl')
same('…or the closest older one', pick(['10.0.0', '10.1.3'], '10.4'), 'rocm_sdk_libraries-10.1.3-py3-none-win_amd64.whl')
same('never another major version', pick(['9.4.0', '11.0.0'], '10.0'), undefined)
same('a chip’s kernels in exactly the libraries’ version', pick(['10.0.0', '10.0.1'], '10.0', '10.0.0'), 'rocm_sdk_libraries-10.0.0-py3-none-win_amd64.whl')
same('…and none when that version has no wheel', pick(['10.0.1'], '10.0', '10.0.0'), undefined)
same('links with a hash and a path resolve', m.pickWheel('<a href="../files/rocm_sdk_libraries-10.0.0-py3-none-win_amd64.whl#sha256=abc">x</a>', PAGE, 'rocm-sdk-libraries', '10.0')?.url, 'https://example.test/whl/files/rocm_sdk_libraries-10.0.0-py3-none-win_amd64.whl')

// PATH: the key Windows already has, whatever its case
same('PATH gets the folder first', m.withPath({ PATH: 'C:\\a' }, ['C:\\r']).PATH, process.platform === 'win32' ? 'C:\\r;C:\\a' : 'C:\\r:C:\\a')
const mixed = m.withPath({ Path: 'C:\\a', OTHER: '1' }, ['C:\\r'])
same('a "Path" key stays the only one', Object.keys(mixed).filter((k) => k.toUpperCase() === 'PATH'), ['Path'])
same('nothing to add: the same environment', m.withPath({ Path: 'C:\\a' }, []), { Path: 'C:\\a' })

// The fetch against a stand-in index: small made-up wheels with AMD's layout
if (process.platform === 'win32' && existsSync(tar)) {
  const work = mkdtempSync(join(tmpdir(), 'stitch-rocm-test-'))
  const wheel = (name, files) => {
    const src = join(work, `src-${name}`)
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(src, f)), { recursive: true })
      writeFileSync(join(src, f), text)
    }
    execFileSync(tar, ['-a', '-cf', join(work, name), '-C', src, ...readdirSync(src)], { stdio: 'pipe' })
    return join(work, name)
  }
  const LIB = 'rocm_sdk_libraries-10.0.1-py3-none-win_amd64.whl'
  const DEV = 'rocm_sdk_device_gfx1151-10.0.1-py3-none-win_amd64.whl'
  const DEV2 = 'rocm_sdk_device_gfx1103-10.0.1-py3-none-win_amd64.whl'
  const files = {
    [LIB]: wheel(LIB, {
      '_rocm_sdk_libraries/bin/hipblas.dll': 'hipblas',
      '_rocm_sdk_libraries/bin/rocblas.dll': 'rocblas',
      '_rocm_sdk_libraries/bin/MIOpen.dll': 'big',
      '_rocm_sdk_libraries/bin/test_plugins/x.dll': 'test',
      'rocm_sdk_libraries/__init__.py': '',
      'rocm_sdk_libraries-10.0.1.dist-info/RECORD': ''
    }),
    [DEV]: wheel(DEV, { '_rocm_sdk_libraries/.kpack/blas_lib_gfx1151.kpack': 'k', '_rocm_sdk_libraries/.kpack/miopen_lib_gfx1151.kpack': 'k', '_rocm_sdk_libraries/bin/MIOpenCKGroupedConv_gfx1151.dll': 'big' }),
    [DEV2]: wheel(DEV2, { '_rocm_sdk_libraries/.kpack/blas_lib_gfx1103.kpack': 'k' })
  }
  const asked = []
  const srv = createServer((req, res) => {
    asked.push(req.url)
    const name = req.url.split('/').pop()
    if (files[name]) {
      res.writeHead(200, { 'content-length': statSync(files[name]).size })
      return res.end(readFileSync(files[name]))
    }
    const pages = {
      '/whl/rocm-sdk-libraries/': links('rocm_sdk_libraries', ['10.0.0', '10.0.1', '10.2.0']).replace(/href="/g, 'href="../files/'),
      '/whl/rocm-sdk-device-gfx1151/': links('rocm_sdk_device_gfx1151', ['10.0.1']).replace(/href="/g, 'href="../files/'),
      '/whl/rocm-sdk-device-gfx1103/': links('rocm_sdk_device_gfx1103', ['10.0.1']).replace(/href="/g, 'href="../files/')
    }
    if (pages[req.url]) return res.end(pages[req.url])
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const index = `http://127.0.0.1:${srv.address().port}/whl/`
  const llama = join(work, 'llama.cpp')
  const said = []
  try {
    same('nothing there yet', m.rocmReady(llama, '10.0', ['gfx1151']), false)
    const mk = await m.fetchRocmRuntime({ root: llama, version: '10.0', chips: ['gfx1151', 'gfx9999'], index, onProgress: (l) => said.push(l) })
    same('the libraries and this chip’s kernels, a chip AMD has none for noted', { version: mk.version, chips: mk.chips, none: mk.none }, { version: '10.0.1', chips: ['gfx1151'], none: ['gfx9999'] })
    const bin = m.rocmBin(llama, '10.0')
    same('AMD’s layout: DLLs in bin, kernels beside it', [existsSync(join(bin, 'hipblas.dll')), existsSync(join(bin, 'rocblas.dll')), existsSync(join(bin, '..', '.kpack', 'blas_lib_gfx1151.kpack'))], [true, true, true])
    same('what llama.cpp never calls is left out', [existsSync(join(bin, 'MIOpen.dll')), existsSync(join(bin, 'MIOpenCKGroupedConv_gfx1151.dll')), existsSync(join(bin, 'test_plugins')), existsSync(join(bin, '..', '.kpack', 'miopen_lib_gfx1151.kpack'))], [false, false, false, false])
    same('only AMD’s library tree is unpacked', readdirSync(m.rocmDir(llama, '10.0')).sort(), ['_rocm_sdk_libraries', 'stitch-rocm.json'])
    same('the wheels are gone once unpacked', readdirSync(join(llama, 'download')), [])
    same('ready for that chip (and the one AMD has nothing for)', m.rocmReady(llama, '10.0', ['gfx1151', 'gfx9999']), true)
    same('not for a chip that wasn’t asked for yet', m.rocmReady(llama, '10.0', ['gfx1103']), false)
    same('it said what it was doing', said.some((l) => /Getting AMD/.test(l)) && said.some((l) => /Unpacking/.test(l)), true)
    asked.length = 0
    const again = await m.fetchRocmRuntime({ root: llama, version: '10.0', chips: ['gfx1151', 'gfx1103'], index })
    same('another card later: only its kernels are fetched, in the same version', { chips: again.chips, files: asked.filter((u) => u.endsWith('.whl')).map((u) => u.split('/').pop()) }, { chips: ['gfx1151', 'gfx1103'], files: [DEV2] })
    mkdirSync(m.rocmDir(llama, '9.9'), { recursive: true })
    m.pruneRocm(llama, ['10.0'])
    same('libraries no build is made for go', readdirSync(join(llama, 'rocm')), ['10.0'])
    const none = await m.fetchRocmRuntime({ root: join(work, 'other'), version: '12.0', chips: [], index }).then(() => 'fetched', (e) => e.message)
    same('no wheel of that major version: said so', none, 'AMD has no ROCm 12.0 libraries for Windows')
  } finally {
    srv.close()
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
} else console.log('- no Windows tar here: the fetch isn’t run')

// --real: AMD's own wheels, and (with --llama) a ROCm build listing its devices with them
if (has('--real')) {
  const work = mkdtempSync(join(tmpdir(), 'stitch-rocm-real-'))
  const version = arg('--version') ?? '10.0'
  const chips = (arg('--chip') ?? 'gfx1151').split(',')
  const t = Date.now()
  let lastSaid = ''
  try {
    const mk = await m.fetchRocmRuntime({ root: work, version, chips, index: 'https://stable.repo.amd.com/rocm/whl-next/', onProgress: (l, p) => {
      const line = `${l}${p !== undefined ? ` ${Math.round(p * 100)}%` : ''}`
      if (line !== lastSaid) console.log(`  ${(lastSaid = line)}`)
    } })
    const bin = m.rocmBin(work, version)
    const size = (d) => readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(join(d, e.name)) : statSync(join(d, e.name)).size), 0)
    console.log(`  ROCm ${mk.version} for ${mk.chips.join(', ') || 'no chip'} in ${Math.round((Date.now() - t) / 1000)} s — ${(size(m.rocmDir(work, version)) / 2 ** 20).toFixed(0)} MB unpacked${mk.none.length ? ` (no kernels for ${mk.none.join(', ')})` : ''}`)
    same('AMD’s real wheels hold hipblas, rocblas and the chip’s kernels', [existsSync(join(bin, 'hipblas.dll')), existsSync(join(bin, 'rocblas.dll')), chips.every((c) => mk.none.includes(c) || readdirSync(join(bin, '..', '.kpack')).some((f) => f.includes(c)))], [true, true, true])
    const llama = arg('--llama')
    if (llama) {
      const list = (env) => execFileSync(join(llama, 'llama-server.exe'), ['--list-devices'], { cwd: llama, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 })
      const before = list(process.env)
      const after = list(m.withPath(process.env, [bin]))
      console.log(`  without them: ${before.trim().split(/\r?\n/).slice(1).join(' | ').trim()}`)
      console.log(`  with them:    ${after.trim().split(/\r?\n/).slice(1).join(' | ').trim()}`)
      same('with the libraries on PATH the ROCm build lists a ROCm device', /^\s+ROCm\d+:/m.test(after), true)
    }
  } catch (err) {
    same('the real fetch', err.message, 'ok')
  } finally {
    if (has('--keep')) console.log(`  kept ${work}`)
    else rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
