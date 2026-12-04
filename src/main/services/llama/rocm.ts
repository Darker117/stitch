// AMD's ROCm math libraries for llama.cpp's ROCm build.
//
// llama.cpp's Windows ROCm zip holds its backend (ggml-hip.dll) and the HIP runtime it loads (amdhip64, amd_comgr,
// rocm_kpack) — but not the libraries that backend is linked against: hipblas.dll, what hipblas needs (rocblas,
// rocsolver, hipblaslt) and their kernels for each chip. Its release workflow leaves those to "PATH", i.e. to a ROCm
// the user installed themselves. On a PC with only the graphics driver Windows can't load ggml-hip.dll at all (error
// 126: hipblas.dll not found) and the build lists no device — found on the first real Radeon it ran on (a ROG Flow
// Z13, 2026-12-03); with the libraries on PATH the same build listed "ROCm0: AMD Radeon(TM) 8060S Graphics".
//
// So Stitch fetches them: AMD's own wheels for the ROCm version the build was made for — rocm-sdk-libraries and
// rocm-sdk-device-<chip> for this PC's chips, from the index AMD's PyTorch comes from — unpacked the way AMD lays them
// out (the kernels are found relative to the DLLs) into <llamaRoot>/rocm/<major.minor>/, shared by every build of that
// ROCm version, and put first on the PATH of every llama.cpp process of a ROCm build (`withPath`).
//
// No Electron in here: `node scripts/test-llama-rocm.mjs` runs it in plain Node.
import { execFile } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
const UA = 'Stitch (+desktop)'

/** Parts of AMD's libraries wheel llama.cpp never calls (its neural-network kernels: ~0.8 GB of the 1.1 GB). */
export const ROCM_SKIP = ['*MIOpen*', '*miopen*', '*hipdnn*', '*test_plugins*']

export interface RocmMarker {
  /** The wheels' own version ("10.0.0"). */
  version: string
  /** Chips whose kernels are here. */
  chips: string[]
  /** Chips asked for that AMD has no wheel of for this version (not asked again). */
  none: string[]
  at: number
}

/** "llama-b12973-bin-win-rocm-10.0-x64.zip" → "10.0" (older "hip-radeon" zips brought their libraries along). */
export function rocmVersionOfZip(name: string): string | undefined {
  return /-win-rocm-(\d+\.\d+)-/.exec(name)?.[1]
}

/** Where the libraries of a ROCm version live. */
export const rocmDir = (root: string, version: string): string => join(root, 'rocm', version)
/** The folder that goes on PATH: AMD's layout, DLLs in bin, kernels beside it. */
export const rocmBin = (root: string, version: string): string => join(rocmDir(root, version), '_rocm_sdk_libraries', 'bin')
const markerOf = (root: string, version: string): string => join(rocmDir(root, version), 'stitch-rocm.json')

export function rocmMarker(root: string, version: string): RocmMarker | undefined {
  try {
    return JSON.parse(readFileSync(markerOf(root, version), 'utf8')) as RocmMarker
  } catch {
    return undefined
  }
}

/** The libraries are here, with the kernels of every chip asked for (or AMD has none for it). */
export function rocmReady(root: string, version: string, chips: string[]): boolean {
  const m = rocmMarker(root, version)
  if (!m || !existsSync(join(rocmBin(root, version), 'hipblas.dll'))) return false
  return chips.every((c) => m.chips.includes(c) || m.none.includes(c))
}

/**
 * The wheel of `pkg` for a ROCm version on one of AMD's index pages: the newest patch of that major.minor, else the
 * closest minor of the same major (a newer one first) — hipblas's interface holds within a major version.
 */
export function pickWheel(html: string, pageUrl: string, pkg: string, version: string, exact?: string): { url: string; name: string; version: string } | undefined {
  const [major, minor] = version.split('.').map(Number)
  const re = new RegExp(`^${pkg.replace(/-/g, '_')}-(\\d+)\\.(\\d+)\\.(\\d+)-py3-none-win_amd64\\.whl$`)
  const found: { url: string; name: string; v: number[] }[] = []
  for (const m of html.matchAll(/href="([^"#]+)(?:#[^"]*)?"/g)) {
    const name = decodeURIComponent(m[1].split('/').pop() ?? '')
    const v = re.exec(name)
    if (!v) continue
    try {
      found.push({ url: new URL(m[1], pageUrl).href, name, v: [Number(v[1]), Number(v[2]), Number(v[3])] })
    } catch {
      /* not a link */
    }
  }
  const same = found.filter((f) => f.v[0] === major && (!exact || f.v.join('.') === exact))
  if (!same.length) return undefined
  const score = (f: { v: number[] }): number => Math.abs(f.v[1] - minor) * 1000 - (f.v[1] > minor ? 0.5 : 0) - f.v[2] / 1000
  const best = same.sort((a, b) => score(a) - score(b))[0]
  return { url: best.url, name: best.name, version: best.v.join('.') }
}

/** `env` with `dirs` first on its PATH (Windows keeps one PATH whatever its case: the key that's there is used). */
export function withPath(env: NodeJS.ProcessEnv, dirs: string[]): NodeJS.ProcessEnv {
  if (!dirs.length) return env
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  return { ...env, [key]: [...dirs, env[key] ?? ''].filter(Boolean).join(process.platform === 'win32' ? ';' : ':') }
}

const tarExe = (): string => {
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  return existsSync(tar) ? tar : 'tar'
}

async function page(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`AMD's package index answered ${res.status}`)
  return res.text()
}

/** One wheel into `file` (whole, or not at all). */
async function download(url: string, file: string, onBytes: (got: number, total: number) => void): Promise<void> {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(45 * 60_000) })
  if (!res.ok || !res.body) throw new Error(`Couldn't download ${url.split('/').pop()} (${res.status})`)
  const total = Number(res.headers.get('content-length')) || 0
  let got = 0
  let last = 0
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      got += chunk.length
      if (Date.now() - last > 250) {
        last = Date.now()
        onBytes(got, total)
      }
      cb(null, chunk)
    }
  })
  const part = `${file}.part`
  try {
    await pipeline(Readable.fromWeb(res.body as never), meter, createWriteStream(part))
    if (total && statSync(part).size !== total) throw new Error(`${url.split('/').pop()} arrived incomplete — try again`)
    rmSync(file, { force: true })
    renameSync(part, file)
  } catch (err) {
    rmSync(part, { force: true })
    throw err
  }
}

export interface RocmFetch {
  /** llama.cpp's folder (<userData>/bin/llama.cpp). */
  root: string
  /** The ROCm the build was made for ("10.0"). */
  version: string
  /** This PC's AMD chips ("gfx1151"). */
  chips: string[]
  /** AMD's index (ends with a slash). */
  index: string
  onProgress?: (label: string, progress?: number) => void
}

const fetching = new Map<string, Promise<RocmMarker>>()

/** Get the libraries (and the kernels of chips not here yet). Callers at once share one download. */
export function fetchRocmRuntime(o: RocmFetch): Promise<RocmMarker> {
  const key = `${o.root}|${o.version}`
  let p = fetching.get(key)
  if (!p) {
    p = fetchNow(o).finally(() => fetching.delete(key))
    fetching.set(key, p)
  }
  return p
}

async function fetchNow(o: RocmFetch): Promise<RocmMarker> {
  const dir = rocmDir(o.root, o.version)
  const tmp = join(o.root, 'download')
  mkdirSync(tmp, { recursive: true })
  const have = existsSync(join(rocmBin(o.root, o.version), 'hipblas.dll')) ? rocmMarker(o.root, o.version) : undefined
  const say = o.onProgress ?? (() => {})
  say('Finding AMD’s ROCm libraries')

  // What to get: the libraries (once per version), then each chip's kernels in the very same version.
  const want: { url: string; name: string }[] = []
  let version = have?.version
  if (!have) {
    const url = `${o.index}rocm-sdk-libraries/`
    const lib = pickWheel(await page(url), url, 'rocm-sdk-libraries', o.version)
    if (!lib) throw new Error(`AMD has no ROCm ${o.version} libraries for Windows`)
    version = lib.version
    want.push(lib)
  }
  const chips = [...(have?.chips ?? [])]
  const none = [...(have?.none ?? [])]
  const got: string[] = []
  for (const chip of o.chips) {
    if (chips.includes(chip) || none.includes(chip) || !/^gfx\w{3,6}$/.test(chip)) continue
    const url = `${o.index}rocm-sdk-device-${chip}/`
    const hit = await page(url).then(
      (html) => pickWheel(html, url, `rocm-sdk-device-${chip}`, o.version, version),
      () => undefined
    )
    if (hit) {
      want.push(hit)
      got.push(chip)
    } else none.push(chip)
  }

  let done = 0
  for (const w of want) {
    const file = join(tmp, w.name)
    const base = done
    await download(w.url, file, (bytes, total) => say('Getting AMD’s ROCm libraries (first time only)', total ? (base + bytes / total) / want.length : undefined))
    done++
    say('Unpacking AMD’s ROCm libraries')
    mkdirSync(dir, { recursive: true })
    // A wheel is a zip (Windows' own tar reads it, checking every file's CRC); only AMD's library tree is taken.
    await run(tarExe(), ['-xf', file, '-C', dir, ...ROCM_SKIP.flatMap((p) => ['--exclude', p]), '_rocm_sdk_libraries/*'], { windowsHide: true, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 })
    rmSync(file, { force: true })
  }
  if (!existsSync(join(rocmBin(o.root, o.version), 'hipblas.dll'))) throw new Error('AMD’s ROCm libraries arrived without hipblas.dll')
  const marker: RocmMarker = { version: version!, chips: [...chips, ...got], none, at: Date.now() }
  writeFileSync(markerOf(o.root, o.version), JSON.stringify(marker, null, 2))
  return marker
}

/** Libraries of ROCm versions no installed build is made for go (each is ~0.3 GB). */
export function pruneRocm(root: string, keep: string[]): void {
  try {
    for (const e of readdirSync(join(root, 'rocm'), { withFileTypes: true })) {
      if (e.isDirectory() && !keep.includes(e.name)) rmSync(join(root, 'rocm', e.name), { recursive: true, force: true })
    }
  } catch {
    /* none yet */
  }
}
