// This PC's graphics cards for every vendor (`@shared/gpus`): which ROCm chip an AMD card is, which cards models can run
// on and in which order, the same card under the names Windows / Vulkan / ROCm give it, the kernels AMD's PyTorch needs.
//   node scripts/test-gpus.mjs [--helper]     --helper also builds src/main/gpus-helper.cs and reads this PC's cards
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, 'node_modules', '.cache', 'stitch-test-gpus')
mkdirSync(dir, { recursive: true })
await build({ entryPoints: [join(root, 'src/shared/gpus.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'b.mjs'), logLevel: 'error' })
const m = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(join(dir, 'b.mjs'), { force: true })

let failed = 0
const same = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`}`)
}
const GB = 2 ** 30

// Which chip a card is (AMD's own list)
const gfx = (n) => m.amdTarget(n)?.gfx.join('+')
same('the ROG Flow Z13 (Ryzen AI Max+ 395)', gfx('AMD Radeon(TM) 8060S Graphics'), 'gfx1151')
same('Ryzen AI Max 390', gfx('AMD Radeon(TM) 8050S Graphics'), 'gfx1151')
same('Radeon 890M', gfx('AMD Radeon(TM) 890M Graphics'), 'gfx1150')
same('Radeon 860M: two chips share the name', gfx('AMD Radeon(TM) 860M Graphics'), 'gfx1152+gfx1153')
same('Radeon 780M', gfx('AMD Radeon(TM) 780M Graphics'), 'gfx1103')
same('RX 9070 XT', gfx('AMD Radeon RX 9070 XT'), 'gfx1201')
same('Radeon AI PRO R9700', gfx('AMD Radeon AI PRO R9700'), 'gfx1201')
same('RX 9060 XT', gfx('AMD Radeon RX 9060 XT'), 'gfx1200')
same('RX 7900 XTX', gfx('AMD Radeon RX 7900 XTX'), 'gfx1100')
same('RX 7800 XT', gfx('AMD Radeon RX 7800 XT'), 'gfx1101')
same('RX 7700 XT', gfx('AMD Radeon RX 7700 XT'), 'gfx1101')
same('RX 7600', gfx('AMD Radeon RX 7600'), 'gfx1102')
same('a laptop RX 7700S is the smaller chip', gfx('AMD Radeon RX 7700S'), 'gfx1102')
same('PRO W7900', gfx('AMD Radeon PRO W7900'), 'gfx1100')
same('RX 6800 XT', gfx('AMD Radeon RX 6800 XT'), 'gfx1030')
same('RX 6700 XT', gfx('AMD Radeon RX 6700 XT'), 'gfx1031')
same('RX 6600', gfx('AMD Radeon RX 6600'), 'gfx1032')
same('RDNA 2 is the less tested tier', m.amdTarget('AMD Radeon RX 6800 XT')?.tier, 'legacy')
same('RDNA 3.5 is on AMD’s list', m.amdTarget('AMD Radeon(TM) 8060S Graphics')?.tier, 'supported')
same('an APU shares the PC’s memory', m.amdTarget('AMD Radeon(TM) 8060S Graphics')?.integrated, true)
same('a desktop Ryzen’s small graphics: not for models', gfx('AMD Radeon(TM) Graphics'), undefined)
same('an RX 580: not for models', gfx('Radeon RX 580 Series'), undefined)
same('an NVIDIA card has no AMD chip', gfx('NVIDIA GeForce RTX 4080'), undefined)

// Vendors
same('NVIDIA by id', m.vendorOf(0x10de), 'nvidia')
same('AMD by id', m.vendorOf(0x1002), 'amd')
same('Intel by id', m.vendorOf(0x8086), 'intel')
same('Microsoft’s software renderer', m.vendorOf(0x1414, 'Microsoft Basic Render Driver'), 'other')

// AMD's PyTorch extras
same('one chip', m.rocmExtras(['gfx1151']), 'device-gfx1151')
same('two chips, sorted, once each', m.rocmExtras(['gfx1153', 'gfx1152', 'gfx1152']), 'device-gfx1152,device-gfx1153')
same('nothing known: every chip’s kernels', m.rocmExtras([]), 'device-all')
same('what PyTorch reports', m.gfxOf('gfx1151'), 'gfx1151')
same('with feature flags', m.gfxOf('gfx90a:sramecc+:xnack-'), 'gfx90a')
same('nothing', m.gfxOf(''), undefined)

// The same card under different names
same('Windows vs Vulkan', m.sameGpu('AMD Radeon(TM) 8060S Graphics', 'AMD Radeon(TM) 8060S Graphics'), true)
same('Windows vs ROCm', m.sameGpu('AMD Radeon(TM) 8060S Graphics', 'AMD Radeon 8060S'), true)
same('a driver note after the name', m.sameGpu('AMD Radeon RX 7900 XTX', 'AMD Radeon RX 7900 XTX (RADV NAVI31)'), true)
same('without the maker', m.sameGpu('AMD Radeon RX 7900 XTX', 'Radeon RX 7900 XTX'), true)
same('two different cards', m.sameGpu('AMD Radeon RX 7900 XTX', 'AMD Radeon RX 7900 XT'), false)
same('a bare "Radeon" isn’t every Radeon', m.sameGpu('AMD Radeon(TM) Graphics', 'AMD Radeon RX 9070 XT'), false)
same('the exact name wins over one that holds it', m.matchGpu(['AMD Radeon RX 7900 XTX (spare)', 'AMD Radeon RX 7900 XTX'], 'Radeon RX 7900 XTX'), 1)
same('no match', m.matchGpu(['AMD Radeon RX 9070 XT'], 'AMD Radeon RX 7900 XTX'), -1)
same('short names', [m.shortGpuName('AMD Radeon(TM) 8060S Graphics'), m.shortGpuName('NVIDIA GeForce RTX 4080'), m.shortGpuName('AMD Radeon RX 9070 XT')], ['Radeon 8060S', 'RTX 4080', 'Radeon RX 9070 XT'])

// Which cards models run on
const z13 = [
  { name: 'AMD Radeon(TM) 8060S Graphics', vendorId: 0x1002, deviceId: 0x1586, luid: '000000000000aaaa', dedicated: 32 * GB, shared: 16 * GB, used: 2 * GB, util: 7 },
  { name: 'Microsoft Basic Render Driver', vendorId: 0x1414, deviceId: 140, luid: '000000000000bbbb', dedicated: 0, shared: 16 * GB, software: true, used: 0 }
]
same('the Z13: one card, number 0', m.amdCompute(z13).map((g) => [g.index, g.name, g.vendor, g.gfx, g.memTotal / GB, g.memUsed / GB, g.integrated, g.util]), [[0, 'AMD Radeon 8060S Graphics', 'amd', 'gfx1151', 32, 2, true, 7]])
same('its memory share at the factory setting is small', m.smallShare({ integrated: true, memTotal: 4 * GB }, 64 * GB), true)
same('…and fine once raised', m.smallShare({ integrated: true, memTotal: 32 * GB }, 64 * GB), false)

const desktop = [
  { name: 'AMD Radeon(TM) Graphics', vendorId: 0x1002, deviceId: 0x13c0, luid: '1', dedicated: 0.5 * GB, shared: 16 * GB, used: 0 },
  { name: 'AMD Radeon RX 9070 XT', vendorId: 0x1002, deviceId: 0x7550, luid: '2', dedicated: 16 * GB, shared: 16 * GB, used: 1 * GB }
]
same('a Radeon next to the processor’s own graphics: the card first', m.amdCompute(desktop).map((g) => [g.index, g.gfx]), [[0, 'gfx1201']])
same('…in ROCm’s own order once PyTorch has listed them', m.amdCompute(desktop, ['AMD Radeon Graphics', 'AMD Radeon RX 9070 XT']).map((g) => [g.index, g.gfx]), [[1, 'gfx1201']])
same('a stale order (cards changed) is ignored', m.amdCompute(desktop, ['AMD Radeon RX 7900 XTX']).map((g) => [g.index, g.gfx]), [[0, 'gfx1201']])

const twoCards = [
  { name: 'AMD Radeon RX 7900 XTX', vendorId: 0x1002, deviceId: 0x744c, luid: '1', dedicated: 24 * GB, shared: 16 * GB, used: 1 * GB },
  { name: 'AMD Radeon RX 7900 XTX', vendorId: 0x1002, deviceId: 0x744c, luid: '2', dedicated: 24 * GB, shared: 16 * GB, used: 0 }
]
same('two of the same card both count', m.amdCompute(twoCards).map((g) => g.index), [0, 1])

// Memory a card that shares the PC's may borrow on top of its own (Settings → GPUs → Memory for models)
same('a small share is judged by its own memory, whatever it may borrow', m.smallShare({ integrated: true, memTotal: 20 * GB, memOwn: 4 * GB }, 64 * GB), true)
const z13big = [{ name: 'AMD Radeon(TM) 8060S Graphics', vendorId: 0x1002, deviceId: 0x1586, luid: 'a', dedicated: 96 * GB, shared: 16 * GB, used: 20 * GB, usedShared: 2 * GB }]
const mem = (list, gb) => m.amdCompute(list, undefined, gb).map((g) => [g.memTotal / GB, g.memUsed / GB, g.memOwn / GB, g.memShared / GB, g.memLimit ?? false])
same('left alone: its own memory, and that is the limit', mem(z13big), [[96, 20, 96, 16, true]])
same('8 GB borrowed: that much more, and what’s borrowed already counts as used', mem(z13big, 8), [[104, 22, 96, 16, true]])
same('never more than Windows lets it borrow', mem(z13big, 64), [[112, 22, 96, 16, true]])
same('0 = its own only, said outright', mem(z13big, 0), [[96, 20, 96, 16, true]])
same('null = left alone', mem(z13big, null), [[96, 20, 96, 16, true]])
const z13small = [{ name: 'AMD Radeon(TM) 8060S Graphics', vendorId: 0x1002, deviceId: 0x1586, luid: 'a', dedicated: 4 * GB, shared: 30 * GB, used: 1 * GB, usedShared: 3 * GB }]
same('a small share left alone: listed as its own, no limit of Stitch’s (the drivers decide)', mem(z13small), [[4, 1, 4, 30, false]])
same('…a limit once the user sets one', mem(z13small, 20), [[24, 4, 4, 30, true]])
same('a card with memory of its own never borrows', m.amdCompute(desktop, undefined, 8).map((g) => [g.memTotal / GB, g.memLimit ?? false, g.memOwn]), [[16, false, undefined]])
same('how much may be borrowed', [m.borrowFor(96 * GB, 16 * GB, undefined), m.borrowFor(4 * GB, 30 * GB, undefined), m.borrowFor(96 * GB, 16 * GB, 8) / GB, m.borrowFor(96 * GB, 16 * GB, -3), m.borrowFor(96 * GB, 16 * GB, NaN)], [0, undefined, 8, 0, 0])

// A virtual display hanging off a card lists it twice (the second without counters)
const doubled = [
  { name: 'NVIDIA GeForce RTX 5060 Ti', vendorId: 0x10de, deviceId: 11524, luid: '1', dedicated: 16 * GB, shared: 0, used: 3 * GB },
  { name: 'NVIDIA GeForce RTX 5060 Ti', vendorId: 0x10de, deviceId: 11524, luid: '2', dedicated: 16 * GB, shared: 0 },
  { name: 'Microsoft Basic Render Driver', vendorId: 0x1414, deviceId: 140, luid: '3', dedicated: 0, shared: 0, software: true, used: 0 }
]
same('listed once', m.realAdapters(doubled).map((a) => a.luid), ['1'])
same('no AMD card on an NVIDIA PC', m.amdCompute(doubled), [])

if (process.argv.includes('--helper') && process.platform === 'win32') {
  const win = process.env.SystemRoot ?? 'C:\\Windows'
  const csc = join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const exe = join(dir, 'stitch-gpus.exe')
  if (!existsSync(csc)) console.log('- no .NET Framework compiler here: helper not built')
  else {
    execFileSync(csc, ['-nologo', '-target:exe', '-optimize', '-platform:x64', `-out:${exe}`, join(root, 'src/main/gpus-helper.cs')], { stdio: 'pipe' })
    const out = JSON.parse(execFileSync(exe, ['--util'], { encoding: 'utf8' }))
    const real = m.realAdapters(out.adapters)
    same('the helper lists at least one real card', real.length > 0, true)
    same('every card has a name, a LUID and its memory', real.every((a) => a.name && /^[0-9a-f]{16}$/.test(a.luid) && a.dedicated >= 0 && a.shared >= 0), true)
    same('the counters answered for each', real.every((a) => typeof a.used === 'number'), true)
    for (const a of real) console.log(`  ${a.name} · ${m.vendorOf(a.vendorId, a.name)} · ${(a.dedicated / GB).toFixed(1)} GB own, ${((a.used ?? 0) / GB).toFixed(1)} GB in use, ${a.util ?? '?'}% busy${m.amdTarget(a.name) ? ` · ${m.amdTarget(a.name).gfx.join('+')}` : ''}`)
    let smi = ''
    try {
      smi = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8' })
    } catch {
      /* no NVIDIA card */
    }
    for (const line of smi.split(/\r?\n/).filter((l) => l.trim())) {
      const [name, mb] = line.split(',').map((s) => s.trim())
      const a = real.find((x) => x.name === name)
      same(`${name}: Windows' figure is within 5% of nvidia-smi's`, !!a && Math.abs(a.dedicated - Number(mb) * 2 ** 20) / (Number(mb) * 2 ** 20) < 0.05, true)
    }
    rmSync(exe, { force: true })
  }
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
