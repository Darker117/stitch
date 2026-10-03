// Builds the iPhone app's native runtime: llama.cpp and stable-diffusion.cpp (same pins as the Android build, read from
// scripts/native.mjs) for arm64 iOS with Metal, plus the C API in ios/native/stitch_llama.cpp / stitch_sd.cpp, merged into one static library and wrapped
// as ios/App/StitchNative/StitchNative.xcframework (gitignored) — the StitchNative Swift package the app links.
// Needs a Mac with Xcode and CMake (Codemagic runs it, see codemagic.yaml); elsewhere it does nothing. Incremental:
// ios/.native/build.json records what was built (Codemagic caches ios/.native); `--force` rebuilds.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOBILE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const IOS = join(MOBILE, 'ios')
const NATIVE_SRC = join(IOS, 'native')
const OUT = join(IOS, '.native')
const CACHE = join(OUT, 'cache')
const PKG = join(IOS, 'App', 'StitchNative')
const XCF = 'StitchNative.xcframework'
/** Bump when the build options or packaging change. */
const FORMAT = 1

const log = (msg) => console.log(`[native-ios] ${msg}`)
const force = process.argv.includes('--force')

if (process.platform !== 'darwin') {
  log('skipped: the iOS runtime builds on a Mac (Codemagic does it)')
  process.exit(0)
}

// The Android build's pin is the one source of truth.
const pinSrc = readFileSync(join(MOBILE, 'scripts', 'native.mjs'), 'utf8')
const m = /const LLAMA = \{ tag: '([^']+)', commit: '([0-9a-f]{40})' \}/.exec(pinSrc)
if (!m) throw new Error('Could not read the llama.cpp pin from scripts/native.mjs')
const LLAMA = { tag: m[1], commit: m[2] }
const sm = /const SDCPP = \{ tag: '([^']+)', commit: '([0-9a-f]{40})' \}/.exec(pinSrc)
if (!sm) throw new Error('Could not read the stable-diffusion.cpp pin from scripts/native.mjs')
const SDCPP = { tag: sm[1], commit: sm[2] }
// sherpa-onnx (the downloaded voices) at the Android app's version, with the ONNX Runtime its own iOS build uses
// (sherpa-onnx's build-ios.sh, SHERPA_ONNX_ONNXRUNTIME_VERSION's default at that tag — check it when bumping).
const SHERPA = /sherpaOnnxVersion\s*=\s*'([^']+)'/.exec(readFileSync(join(MOBILE, 'android', 'variables.gradle'), 'utf8'))?.[1]
if (!SHERPA) throw new Error('Could not read sherpaOnnxVersion from android/variables.gradle')
const ORT = '1.28.2'

function run(cmd, args, opts = {}) {
  log(`$ ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...opts })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`${cmd} exited with ${r.status}`)
}

const rm = (p) => rmSync(p, { recursive: true, force: true })
const hashOf = (files) => {
  const h = createHash('sha256')
  for (const f of files) h.update(readFileSync(f))
  return h.digest('hex').slice(0, 16)
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

async function download(url, dest) {
  if (existsSync(dest)) return dest
  log(`downloading ${url}`)
  mkdirSync(dirname(dest), { recursive: true })
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'stitch-build' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      writeFileSync(dest + '.part', Buffer.from(await res.arrayBuffer()))
      renameSync(dest + '.part', dest)
      return dest
    } catch (err) {
      if (attempt >= 3) throw err
      log(`  attempt ${attempt} failed: ${err.message}`)
    }
  }
}

function libraries(dir) {
  const out = []
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) out.push(...libraries(p))
    else if (e.endsWith('.a')) out.push(p)
  }
  return out
}

const want = {
  format: FORMAT,
  llama: LLAMA.commit,
  sdcpp: SDCPP.commit,
  sherpa: SHERPA,
  ort: ORT,
  sources: hashOf([
    join(NATIVE_SRC, 'CMakeLists.txt'),
    join(NATIVE_SRC, 'stitch_llama.cpp'),
    join(NATIVE_SRC, 'stitch_sd.cpp'),
    join(NATIVE_SRC, 'stitch_tts.cpp'),
    join(NATIVE_SRC, 'stitch_native.h'),
    join(MOBILE, 'android', 'app', 'src', 'main', 'cpp', 'sd_vocab.cpp')
  ])
}
const stamp = join(OUT, 'build.json')
const built = join(OUT, XCF)
const have = readJson(stamp)

if (force || !have || JSON.stringify(have) !== JSON.stringify(want) || !existsSync(built)) {
  // 1. llama.cpp at the pin.
  const src = join(OUT, 'src', 'llama.cpp')
  if (force || have?.llama !== LLAMA.commit || !existsSync(join(src, 'CMakeLists.txt'))) {
    const tgz = await download(`https://codeload.github.com/ggml-org/llama.cpp/tar.gz/${LLAMA.commit}`, join(CACHE, `llama.cpp-${LLAMA.commit}.tar.gz`))
    const work = join(OUT, 'src', 'work')
    rm(work)
    mkdirSync(work, { recursive: true })
    const top = `llama.cpp-${LLAMA.commit}`
    run('tar', ['-xzf', tgz, '-C', work, ...['CMakeLists.txt', 'LICENSE', 'cmake', 'common', 'ggml', 'include', 'licenses', 'src', 'vendor'].map((k) => `${top}/${k}`)])
    rm(src)
    renameSync(join(work, top), src)
    rm(work)
    log(`llama.cpp ${LLAMA.tag} (${LLAMA.commit.slice(0, 8)}) staged`)
  }

  // stable-diffusion.cpp at its pin; only CLIP's BPE merges are kept (android/…/cpp/sd_vocab.cpp replaces vocab.cpp).
  const sd = join(OUT, 'src', 'stable-diffusion.cpp')
  if (force || have?.sdcpp !== SDCPP.commit || !existsSync(join(sd, 'include', 'stable-diffusion.h'))) {
    const tgz = await download(`https://codeload.github.com/leejet/stable-diffusion.cpp/tar.gz/${SDCPP.commit}`, join(CACHE, `stable-diffusion.cpp-${SDCPP.commit}.tar.gz`))
    const work = join(OUT, 'src', 'work')
    rm(work)
    mkdirSync(work, { recursive: true })
    const top = `stable-diffusion.cpp-${SDCPP.commit}`
    run('tar', ['-xzf', tgz, '-C', work, ...['LICENSE', 'include', 'src', 'thirdparty'].map((k) => `${top}/${k}`)])
    rm(sd)
    renameSync(join(work, top), sd)
    rm(work)
    const vocab = join(sd, 'src', 'tokenizers', 'vocab')
    for (const f of readdirSync(vocab)) if (f.endsWith('.hpp') && f !== 'clip_merges.hpp') rm(join(vocab, f))
    rm(join(vocab, 'vocab.cpp'))
    log(`stable-diffusion.cpp ${SDCPP.tag} staged`)
  }

  // sherpa-onnx + ONNX Runtime (a static xcframework), built with sherpa-onnx's own iOS toolchain like its build-ios.sh,
  // for devices only. Kept between runs unless its version changes.
  const sherpaSrc = join(OUT, 'src', 'sherpa-onnx')
  const sherpaBuild = join(OUT, 'sherpa-build')
  const ortXcf = join(OUT, 'ort', ORT, 'onnxruntime.xcframework')
  const ortDevice = join(ortXcf, 'ios-arm64')
  if (!existsSync(join(ortDevice, 'onnxruntime.framework', 'onnxruntime'))) {
    const zip = await download(
      `https://github.com/csukuangfj/onnxruntime-libs/releases/download/v${ORT}/onnxruntime-ios-static-xcframework-${ORT}.xcframework.zip`,
      join(CACHE, `onnxruntime-ios-static-${ORT}.zip`)
    )
    rm(join(OUT, 'ort', ORT))
    mkdirSync(join(OUT, 'ort', ORT), { recursive: true })
    run('unzip', ['-q', zip, '-d', join(OUT, 'ort', ORT)])
  }
  if (force || have?.sherpa !== SHERPA || have?.ort !== ORT || !existsSync(join(sherpaBuild, 'lib', 'libsherpa-onnx-c-api.a'))) {
    if (force || have?.sherpa !== SHERPA || !existsSync(join(sherpaSrc, 'CMakeLists.txt'))) {
      const tgz = await download(`https://codeload.github.com/k2-fsa/sherpa-onnx/tar.gz/refs/tags/v${SHERPA}`, join(CACHE, `sherpa-onnx-${SHERPA}.tar.gz`))
      const work = join(OUT, 'src', 'work')
      rm(work)
      mkdirSync(work, { recursive: true })
      run('tar', ['-xzf', tgz, '-C', work])
      const top = readdirSync(work).find((d) => d.startsWith('sherpa-onnx'))
      if (!top) throw new Error('sherpa-onnx archive has no top folder')
      rm(sherpaSrc)
      renameSync(join(work, top), sherpaSrc)
      rm(work)
      log(`sherpa-onnx ${SHERPA} staged`)
    }
    rm(sherpaBuild)
    const env = {
      ...process.env,
      SHERPA_ONNXRUNTIME_LIB_DIR: ortDevice,
      SHERPA_ONNXRUNTIME_INCLUDE_DIR: join(ortDevice, 'onnxruntime.framework', 'Headers')
    }
    run('cmake', [
      '-S', sherpaSrc,
      '-B', sherpaBuild,
      `-DCMAKE_TOOLCHAIN_FILE=${join(sherpaSrc, 'toolchains', 'ios.toolchain.cmake')}`,
      '-DPLATFORM=OS64',
      '-DENABLE_BITCODE=0',
      '-DENABLE_ARC=1',
      '-DENABLE_VISIBILITY=0',
      '-DDEPLOYMENT_TARGET=16.0',
      '-DCMAKE_BUILD_TYPE=Release',
      '-DBUILD_SHARED_LIBS=OFF',
      '-DBUILD_PIPER_PHONMIZE_EXE=OFF',
      '-DBUILD_PIPER_PHONMIZE_TESTS=OFF',
      '-DBUILD_ESPEAK_NG_EXE=OFF',
      '-DBUILD_ESPEAK_NG_TESTS=OFF',
      '-DSHERPA_ONNX_ENABLE_PYTHON=OFF',
      '-DSHERPA_ONNX_ENABLE_BINARY=OFF',
      '-DSHERPA_ONNX_ENABLE_TESTS=OFF',
      '-DSHERPA_ONNX_ENABLE_CHECK=OFF',
      '-DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF',
      '-DSHERPA_ONNX_ENABLE_JNI=OFF',
      '-DSHERPA_ONNX_ENABLE_C_API=ON',
      '-DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF'
    ], { env })
    run('cmake', ['--build', sherpaBuild, '-j', String(Math.max(2, cpus().length))], { env })
  }

  // 2. Configure + build for arm64 iOS devices.
  const build = join(OUT, 'build')
  rm(build)
  run('cmake', [
    '-S', NATIVE_SRC,
    '-B', build,
    '-G', 'Unix Makefiles',
    '-DCMAKE_SYSTEM_NAME=iOS',
    '-DCMAKE_OSX_SYSROOT=iphoneos',
    '-DCMAKE_OSX_ARCHITECTURES=arm64',
    '-DCMAKE_OSX_DEPLOYMENT_TARGET=16.0',
    '-DCMAKE_BUILD_TYPE=Release',
    `-DSTITCH_LLAMA_DIR=${src}`,
    `-DSTITCH_SDCPP_DIR=${sd}`,
    `-DSTITCH_SHERPA_DIR=${sherpaSrc}`
  ])
  run('cmake', ['--build', build, '--config', 'Release', '-j', String(Math.max(2, cpus().length))])

  // 3. One static library + its header and module map → an XCFramework.
  const libs = [...libraries(build), ...libraries(join(sherpaBuild, 'lib')), join(ortDevice, 'onnxruntime.framework', 'onnxruntime')]
  if (!libs.some((l) => l.endsWith('libstitch_native.a'))) throw new Error('libstitch_native.a was not built')
  log(`merging ${libs.length} libraries: ${libs.map((l) => l.split('/').pop()).join(', ')}`)
  const merged = join(OUT, 'libStitchNative.a')
  rm(merged)
  run('libtool', ['-static', '-no_warning_for_no_symbols', '-o', merged, ...libs])
  const headers = join(OUT, 'include')
  rm(headers)
  mkdirSync(headers, { recursive: true })
  cpSync(join(NATIVE_SRC, 'stitch_native.h'), join(headers, 'stitch_native.h'))
  writeFileSync(join(headers, 'module.modulemap'), 'module StitchNative {\n    header "stitch_native.h"\n    export *\n}\n')
  rm(built)
  run('xcodebuild', ['-create-xcframework', '-library', merged, '-headers', headers, '-output', built])
  writeFileSync(stamp, JSON.stringify(want, null, 2))
  log('built ' + built)
} else {
  log('up to date')
}

// 4. Into the Swift package the app links.
rm(join(PKG, XCF))
cpSync(built, join(PKG, XCF), { recursive: true })
log(`installed ${join(PKG, XCF)}`)
