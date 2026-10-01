// Tests for AI plugins' DSP language (src/renderer/src/features/music/daw/fx/dsp-lang.ts), the plugin checker
// (fx/plugins.ts checkDesign / startDesign / designPlugin) and the sound check (fx/sound-check.ts), in Node:
// the real modules bundled with esbuild, the document store, the DAW store, worklet URLs and the text model
// stubbed (designPlugin talks to a scripted fake). No Web Audio here — code nodes run through the language itself.
//
//   node scripts/test-dsp-lang.mjs [name filter] [--verbose]
import { build } from 'esbuild'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const renderer = join(root, 'src/renderer/src')
const fxDir = join(renderer, 'features/music/daw/fx')
const out = mkdtempSync(join(tmpdir(), 'stitch-dsp-'))
const args = process.argv.slice(2)
const verbose = args.includes('--verbose')
const filter = args.find((a) => !a.startsWith('--'))

// ─── Stubs ───────────────────────────────────────────────────────────────────

const STUBS = {
  '@/stores/db': `
    const data = { connectors: { mock: { id: 'mock', kind: 'openai-compatible', category: 'llm' } } }
    export const db = {
      get: (n, id) => data[n]?.[id],
      all: (n) => Object.values(data[n] ?? {}),
      async put(n, doc) { (data[n] ??= {})[doc.id] = structuredClone(doc); return doc },
      async patch(n, id, p) { const c = data[n]?.[id]; if (c) data[n][id] = { ...c, ...p } },
      async remove(n, id) { if (data[n]) delete data[n][id] }
    }
    export async function loadCollection() {}
    export function useCollection() { return [] }
    export function useDoc() { return undefined }`,
  '@/lib/api': `
    export function invoke(channel) { return Promise.reject(new Error('invoke(' + channel + ') is not available in tests')) }
    export function on() { return () => {} }
    export function errorText(err) { return err instanceof Error ? err.message : String(err) }
    export function fileUrl(p) { return p ?? '' }
    export function parseJsonLoose(t) { try { return JSON.parse(t) } catch { return null } }
    export function streamLlm(req, onText) {
      let stopped = false
      const done = (async () => {
        const model = globalThis.__mockModel
        if (!model) throw new Error('No mock model')
        const text = await model(req)
        if (stopped) throw new Error('Stopped')
        onText?.(text, text)
        return { text }
      })()
      return { done, abort: () => { stopped = true } }
    }`,
  store: `
    const state = { project: { bpm: 120, timeSignature: [4, 4] }, transport: { playing: false, time: 0 } }
    export const useDaw = Object.assign(() => state, { getState: () => state, setState: () => {}, subscribe: () => () => {} })`,
  url: `export default ''`
}

function resolveTs(base) {
  for (const p of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (existsSync(p) && statSync(p).isFile()) return p
  return base
}

const plugin = {
  name: 'stitch',
  setup(b) {
    b.onResolve({ filter: /\?(url|raw|worker)/ }, () => ({ path: 'url', namespace: 'stub' }))
    b.onResolve({ filter: /^\.\.\/store$/ }, () => ({ path: 'store', namespace: 'stub' }))
    b.onResolve({ filter: /^@\// }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : { path: resolveTs(join(renderer, a.path.slice(2))) }))
    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: resolveTs(join(root, 'src/shared', a.path.slice(8))) }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
  }
}

const bundle = join(out, 'dsp.mjs')
try {
  await build({
    stdin: {
      contents: `export * as lang from './dsp-lang'\nexport * as plugins from './plugins'\nexport * as sound from './sound-check'\nimport './registry'`,
      resolveDir: fxDir,
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: bundle,
    logLevel: 'error',
    plugins: [plugin],
    define: { 'import.meta.env.DEV': 'false', 'import.meta.env.MODE': '"test"' }
  })
} catch (err) {
  console.error(err)
  process.exit(2)
}
const { lang, plugins, sound } = await import(pathToFileURL(bundle).href)

// ─── Harness ─────────────────────────────────────────────────────────────────

const SR = 48000
const results = []
async function test(name, fn) {
  if (filter && !name.toLowerCase().includes(filter.toLowerCase())) return
  const details = []
  const t0 = performance.now()
  try {
    await fn((cond, msg) => {
      details.push(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
      if (!cond) throw new Error(msg)
    }, (s) => details.push(`     ${s}`))
    results.push({ name, ok: true, details, ms: performance.now() - t0 })
  } catch (err) {
    results.push({ name, ok: false, details, error: err instanceof Error ? (err.stack ?? err.message) : String(err), ms: performance.now() - t0 })
  }
}

function compile(src, vars = [], sr = SR) {
  const r = lang.compileDsp(typeof src === 'string' ? { process: src } : src, { vars, sampleRate: sr })
  if (!r.ok) throw new Error(`didn't compile: ${r.errors.map(lang.formatIssue).join(' | ')}`)
  const err = r.program.init()
  if (err) throw new Error(`init failed: ${err}`)
  return r.program
}

/** Run a program over inputs (Float32Array or (i) => value); returns { L, R }. */
function run(prog, n, inL = () => 0, inR = inL, values = [], side = null) {
  values.forEach((v, i) => prog.setVar(i, v))
  const L = new Float32Array(n)
  const R = new Float32Array(n)
  const a = typeof inL === 'function' ? Float32Array.from({ length: n }, (_, i) => inL(i)) : inL
  const b = typeof inR === 'function' ? Float32Array.from({ length: n }, (_, i) => inR(i)) : inR
  for (let o = 0; o < n; o += 128) {
    const k = Math.min(128, n - o)
    prog.process(k, a.subarray(o, o + k), b.subarray(o, o + k), side?.subarray(o, o + k) ?? null, side?.subarray(o, o + k) ?? null, L.subarray(o, o + k), R.subarray(o, o + k))
  }
  return { L, R, inL: a, inR: b }
}

const sine = (f, amp = 0.5) => (i) => amp * Math.sin((2 * Math.PI * f * i) / SR)
const rms = (x, a = 0, b = x.length) => {
  let s = 0
  for (let i = a; i < b; i++) s += x[i] * x[i]
  return Math.sqrt(s / Math.max(1, b - a))
}
const peak = (x, a = 0, b = x.length) => {
  let p = 0
  for (let i = a; i < b; i++) p = Math.max(p, Math.abs(x[i]))
  return p
}
const db = (x) => 20 * Math.log10(Math.max(1e-12, x))
/** Energy at one frequency (Goertzel), as an amplitude. */
function tone(x, f, a = 0, b = x.length) {
  const w = (2 * Math.PI * f) / SR
  const c = 2 * Math.cos(w)
  let s1 = 0
  let s2 = 0
  for (let i = a; i < b; i++) {
    const s0 = x[i] + c * s1 - s2
    s2 = s1
    s1 = s0
  }
  const n = b - a
  return (2 * Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2))) / n
}
const errorsOf = (src, vars = []) => lang.compileDsp(typeof src === 'string' ? { process: src } : src, { vars, sampleRate: SR }).errors.map(lang.formatIssue)

// ─── The language ────────────────────────────────────────────────────────────

await test('expressions follow JavaScript', (check) => {
  const exprs = [
    '2 + 3 * 4 ** 2 / 8 - (1 - 3) % 3',
    '(-2) ** 2 + 1',
    '7 % -3 + -7 % 3',
    '(5 > 3) + (2 >= 2) + (1 == 1) + (1 != 1) + (3 < 2)',
    '0 || 4',
    '3 && 0',
    '!0 + !5',
    '1 ? 2 : 3',
    '0 ? 2 : 1 ? 5 : 6',
    '(7 & 3) + (4 | 1) + (6 ^ 3) + (1 << 4) + (-16 >> 2) + (~5)',
    'Math.max(1, 5, -2, 9, 3) + min(4, 2) + Math.PI',
    'clamp(5, 0, 2) + mix(0, 10, 0.25) + fract(-1.25) + sign(-3)',
    'atan2(1, 1) + hypot(3, 4) + pow(2, 0.5) + log2(8) + cbrt(27)'
  ]
  const expect = (e) =>
    Function('clamp', 'mix', 'fract', 'sign', 'min', 'atan2', 'hypot', 'pow', 'log2', 'cbrt', `return (${e})`)(
      (x, lo, hi) => Math.min(hi, Math.max(lo, x)),
      (a, b, t) => a + (b - a) * t,
      (x) => x - Math.floor(x),
      Math.sign,
      Math.min,
      Math.atan2,
      Math.hypot,
      Math.pow,
      Math.log2,
      Math.cbrt
    )
  for (const e of exprs) {
    const got = run(compile(`out = ${e}`), 1).L[0]
    check(Math.abs(got - Math.fround(expect(e))) < 1e-5, `${e} = ${got} (JS: ${expect(e)})`)
  }
})

await test('statements: if/else, loops, break/continue, functions, ++, compound assignment', (check) => {
  const p = compile({
    init: 'let calls = 0\nfunction tri(n) { let s = 0\n for (let i = 1; i <= n; i++) s += i\n return s }\nfunction pick(a, b = 10) { if (a > 2) return a * b\n return -1 }',
    process: `let s = 0
for (let i = 0, j = 0; i < 10; i++, j += 2) {
  if (i == 7) break
  if (i % 2) continue
  s += j
}
let w = 0
while (w < 5) w++
let d = 0
do { d += 3 } while (d < 10)
calls++
let x = 5
x *= 2; x -= 1; x /= 3; x **= 2; x %= 5
outL = s * 1000 + w * 100 + d
outR = tri(4) * 100 + pick(3) + pick(1, 4) + calls * 0 + x`
  })
  const r = run(p, 3)
  // s = 0 + 4 + 8 + 12 (odd i skipped, stops at 7), w = 5, d = 12.
  check(r.L[0] === 24 * 1000 + 5 * 100 + 12, `loops: ${r.L[0]} (s = 24, w = 5, d = 12)`)
  // tri(4) = 10, pick(3) = 30, pick(1, 4) = −1, x = ((5·2 − 1) / 3)² % 5 = 4.
  check(r.R[0] === 1000 + 30 - 1 + 4, `functions, default parameters, early return, compound ops: ${r.R[0]}`)
})

await test('state: init keeps values between samples, process locals start fresh', (check) => {
  const p = compile({ init: 'let n = 0', process: 'let local = 0\nlocal += 1\nn += 1\noutL = n\noutR = local' })
  const r = run(p, 5)
  check(r.L.join() === '1,2,3,4,5', `counter in init: ${r.L.join()}`)
  check(r.R.join() === '1,1,1,1,1', `local in process: ${r.R.join()}`)
  const w = lang.compileDsp({ process: 'let phase = 0\nphase += 0.01\nout = sin(phase)' }, { vars: [], sampleRate: SR }).warnings.map(lang.formatIssue)
  check(w.some((x) => x.includes('starts over every sample')), `state-in-process warning: ${w[0]}`)
})

await test('helpers keep their own state per call site (and per function call site)', (check) => {
  // Left gets a constant 1, right silence: one shared filter would leak between channels.
  const p = compile('outL = lp1(inL, 50)\noutR = lp1(inR, 50)')
  const r = run(p, 4800, () => 1, () => 0)
  check(r.L[4799] > 0.9 && r.R[4799] === 0, `two lp1 calls are separate: L ${r.L[4799].toFixed(3)}, R ${r.R[4799]}`)
  const q = compile({ init: 'function tone(x) { return lowpass(x, 200) }', process: 'outL = tone(inL)\noutR = tone(inR)' })
  const s = run(q, 4800, () => 1, () => 0)
  check(s.L[4799] > 0.9 && Math.abs(s.R[4799]) < 1e-9, `a function's filter is separate per call: L ${s.L[4799].toFixed(3)}, R ${s.R[4799]}`)
})

await test('biquads match the RBJ responses', (check) => {
  const level = (src, f) => {
    const r = run(compile(src), SR / 2, sine(f, 0.5))
    return db(rms(r.L, SR / 4) / (0.5 / Math.SQRT2))
  }
  const lp100 = level('out = lowpass(inL, 1000)', 100)
  const lp10k = level('out = lowpass(inL, 1000)', 10000)
  const hp100 = level('out = highpass(inL, 1000)', 100)
  const pk = level('out = peak(inL, 1000, 12, 2)', 1000)
  const pkOff = level('out = peak(inL, 1000, 12, 2)', 100)
  const ls = level('out = lowshelf(inL, 300, -10)', 50)
  const hs = level('out = highshelf(inL, 3000, 6)', 12000)
  const bp = level('out = bandpass(inL, 1000, 4)', 1000)
  const nt = level('out = notch(inL, 1000, 2)', 1000)
  const ap = level('out = allpass(inL, 1000)', 3000)
  check(Math.abs(lp100) < 0.2 && lp10k < -38, `lowpass 1 kHz: 100 Hz ${lp100.toFixed(2)} dB, 10 kHz ${lp10k.toFixed(1)} dB`)
  check(hp100 < -38, `highpass 1 kHz: 100 Hz ${hp100.toFixed(1)} dB`)
  check(Math.abs(pk - 12) < 0.2 && Math.abs(pkOff) < 0.5, `peak +12 dB: at 1 kHz ${pk.toFixed(2)} dB, at 100 Hz ${pkOff.toFixed(2)} dB`)
  check(Math.abs(ls + 10) < 0.5 && Math.abs(hs - 6) < 0.5, `shelves: low −10 → ${ls.toFixed(2)} dB, high +6 → ${hs.toFixed(2)} dB`)
  check(Math.abs(bp) < 0.2 && nt < -40 && Math.abs(ap) < 0.1, `bandpass ${bp.toFixed(2)} dB, notch ${nt.toFixed(1)} dB, allpass ${ap.toFixed(3)} dB`)
})

await test('delay(), readAt(), oscillators, follow() and smooth()', (check) => {
  const d = run(compile('out = delay(inL, 0.01)'), 2000, (i) => (i === 100 ? 1 : 0))
  check(d.L[580] === 1 && peak(d.L, 0, 580) === 0, `impulse at 100 → ${d.L.indexOf(1)} (0.01 s = 480 samples)`)
  const frac = run(compile('out = delay(inL, 10.5 / sampleRate)'), 200, (i) => (i === 10 ? 1 : 0))
  check(Math.abs(frac.L[20] - 0.5) < 1e-6 && Math.abs(frac.L[21] - 0.5) < 1e-6, `fractional delay splits the impulse: ${frac.L[20]}, ${frac.L[21]}`)
  const ra = run(compile({ init: 'const t = [0, 1, 0, -1]', process: 'out = readAt(t, 0.25) + readAt(t, 5.5) * 10' }), 1).L[0]
  check(Math.abs(ra - (0.25 + 0.5 * 10)) < 1e-6, `readAt interpolates and wraps: ${ra}`)
  const osc = run(compile('outL = sine(100)\noutR = saw(100) + square(100) * 0 + tri(100) * 0 + phasor(100) * 0'), SR)
  check(Math.abs(tone(osc.L, 100) - 1) < 0.01 && peak(osc.R) <= 1, `sine(100) amplitude ${tone(osc.L, 100).toFixed(3)}`)
  const env = run(compile('out = follow(inL, 1, 100)'), SR / 2, (i) => (i < SR / 4 ? 0.5 * Math.sin((2 * Math.PI * 200 * i) / SR) : 0))
  check(Math.abs(env.L[SR / 4 - 1] - 0.5) < 0.05 && env.L[SR / 4 + 4800] < 0.5 * Math.exp(-1) * 1.05, `follow: ${env.L[SR / 4 - 1].toFixed(3)} held, ${env.L[SR / 4 + 4800].toFixed(3)} 100 ms later`)
  const sm = run(compile('out = smooth(inL > 0 ? 1 : 0, 10)'), 4800, (i) => (i < 10 ? -1 : 1))
  check(sm.L[0] === 0 && Math.abs(sm.L[10 + 480] - (1 - Math.exp(-1))) < 0.01, `smooth 10 ms: ${sm.L[490].toFixed(3)} after 10 ms (1 − 1/e)`)
})

await test('arrays: init only, wrapping indexes, length, fill, literals', (check) => {
  const p = compile({ init: 'const buf = new Float32Array(4).fill(2)\nconst lit = [1, 2, 3]\nlet w = 0', process: 'buf[w] = w; w++\nout = buf[-1] + buf[1e9] * 0 + buf[0/0] * 0 + buf[2.7] * 100 + lit[4] * 1000 + buf.length * 10000' })
  const r = run(p, 3)
  check(r.L[2] === 2 + 2 * 100 + 2 * 1000 + 40000, `buf[-1] wraps to the end, buf[2.7] → buf[2], lit[4] → lit[1]: ${r.L[2]}`)
  check(errorsOf('const b = new Float32Array(8)\nout = inL').some((e) => e.includes('only be created in init')), 'no arrays created in process')
  const big = lang.compileDsp({ init: 'const b = new Float32Array(1e9)', process: 'out = b.length' }, { vars: [], sampleRate: SR }).program
  big.init()
  check(run(big, 1).L[0] === 8 * SR && big.notes.some((n) => n.includes('8 s')), `a huge array is cut to 8 s: ${run(big, 1).L[0]}; note: ${big.notes[0]}`)
  const many = errorsOf({ init: Array.from({ length: 30 }, (_, i) => `const a${i} = new Float32Array(4)`).join('\n'), process: 'out = inL' })
  check(many.some((e) => e.includes('too many arrays')), `array count is capped: ${many[0]}`)
})

await test('errors carry line and column, with hints', (check, log) => {
  const cases = [
    [{ process: 'let y = inL\noutL = (y * 2\noutR = y' }, 'process line 3, col 1', 'expected ")"'],
    [{ process: 'out = inL * fb' }, 'process line 1, col 13', '"fb" is not defined'],
    [{ process: 'out = lowpas(inL, 300)' }, 'process line 1, col 7', 'did you mean lowpass'],
    [{ process: 'out = in * 2' }, 'line 1, col 7', 'inL / inR'],
    [{ process: 'out = inL * sr' }, 'line 1, col 13', 'sampleRate'],
    [{ process: 'const k = 2\nk = 3\nout = inL' }, 'line 2, col 1', 'const'],
    [{ process: 'drive = 2\nout = inL' }, 'line 1, col 1', 'knob'],
    [{ process: 'let s = "hi"\nout = inL' }, 'line 1, col 9', 'strings'],
    [{ process: 'function f(x) { return f(x) }\nout = f(inL)' }, 'line 1', 'recursion'],
    [{ process: 'let y = inL * 2' }, 'process', 'never sets outL'],
    [{ process: 'out = inL', init: 'let a = 1\nlet b = = 2' }, 'init line 2, col 9', 'unexpected'],
    [{ process: 'switch (x) {}' }, 'line 1, col 1', 'switch'],
    [{ process: 'const f = (x) => x * 2\nout = f(inL)' }, 'line 1', 'arrow functions'],
    [{ process: 'out = inL'.repeat(1000) }, 'process line 1', 'characters'],
    [{ process: 'out = -inL ** 2' }, 'line 1, col 12', 'ambiguous'],
    [{ process: 'let mix = 0.5\nout = mix(inL, 0, mix)' }, 'line 2, col 7', 'is a number, not a function'],
    [{ process: 'let outL = inL' }, 'line 1, col 5', 'without let']
  ]
  for (const [src, where, what] of cases) {
    const errs = errorsOf(src, ['drive'])
    log(errs[0] ?? '(none)')
    check(errs.some((e) => e.includes(where) && e.includes(what)), `${JSON.stringify(src.process.slice(0, 30))}: ${where} … ${what}`)
  }
  check(errorsOf('out = inL', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']).length === 0, 'a ninth knob variable is simply not given a slot (checkDesign reports it)')
  const one = errorsOf('const g = 1 - min(0.9, inL * fbk)\noutL = inL * g\noutR = inR * g')
  check(one.length === 1 && one[0].includes('fbk'), `a failed declaration doesn't cascade into "g is not defined" (${one.length} error)`)
  check(errorsOf('out = inL * mix * gain + delay * time', ['mix', 'gain', 'delay', 'time']).length === 0, 'knob variables may be called mix, gain, delay, time (they shadow the helpers / the clock)')
  check(errorsOf({ init: 'function clamp(x, a, b) { return x < a ? a : x > b ? b : x }', process: 'out = clamp(inL * 4, -1, 1)' }).length === 0, 'a function of the program’s own may replace a helper')
})

await test('guards: op budget, loop caps, NaN reset, never throws', (check) => {
  const slow = compile('let s = 0\nfor (let i = 0; i < 1000; i++) { for (let j = 0; j < 1000; j++) { s += 1 } }\nout = s')
  const r = run(slow, 256, sine(440))
  check(!!slow.error && slow.error.includes('too much work'), `over budget: "${slow.error}"`)
  check(r.L.every((x, i) => x === r.inL[i]), 'over budget → the input passes through')
  const loop = compile('let s = 0\nwhile (1) { s += 1 }\nout = inL * 0.5')
  const lr = run(loop, 128, sine(440))
  check(loop.stats.loopCaps === 128 && loop.stats.loopCapWhere === 'process line 2' && !loop.error, `an endless loop stops at its cap every sample (${loop.stats.loopCaps}× at ${loop.stats.loopCapWhere}) and the program goes on`)
  check(Math.abs(lr.L[10] - lr.inL[10] * 0.5) < 1e-6, 'and the rest of process still runs')
  // A feedback accumulator that blows up to Infinity: those samples are muted and the state goes back to init's.
  const nan = compile({ init: 'let acc = 1', process: 'acc *= 1e30\nout = acc > 1e300 ? 0 / 0 : 0.25' })
  const nr = run(nan, 64)
  check(nan.stats.nan > 0 && nr.L.every((x) => Number.isFinite(x)), `NaN guarded: ${nan.stats.nan} samples muted, output always finite`)
  check(nr.L.filter((x) => x === 0.25).length > 50, 'state reset: the accumulator starts again from init’s value')
  const init = lang.compileDsp({ init: 'let s = 0\nfor (let i = 0; i < 1e9; i++) { s++ }', process: 'out = inL' }, { vars: [], sampleRate: SR }).program
  check(init.init() === null && init.stats.loopCaps === 0, 'a long init loop stops at the init cap (1 000 000 steps), quietly')
  const heavy = lang.compileDsp({ init: 'let s = 0\nfor (let i = 0; i < 1e6; i++) { for (let j = 0; j < 1e6; j++) s++ }', process: 'out = inL' }, { vars: [], sampleRate: SR }).program
  check((heavy.init() ?? '').includes('init does too much work'), `init over budget: "${heavy.error}"`)
})

await test('knob variables and the song clock', (check) => {
  const p = compile('out = inL * level + beat * 0', ['level'])
  const per = Float32Array.from({ length: 128 }, (_, i) => i / 128)
  const L = new Float32Array(128)
  const R = new Float32Array(128)
  const ones = new Float32Array(128).fill(1)
  p.process(128, ones, ones, null, null, L, R, [per])
  check(Math.abs(L[64] - 0.5) < 1e-6, `a-rate knob values per sample: ${L[64]}`)
  p.process(128, ones, ones, null, null, L, R, [new Float32Array([0.25])])
  check(L.every((x) => x === 0.25), 'k-rate (length 1) knob values')
  const c = compile('out = beat')
  c.setClock(120, 4, true)
  const r = run(c, SR)
  check(Math.abs(r.L[0] - 4) < 1e-9 && Math.abs(r.L[SR - 1] - (4 + 2 - 2 / SR)) < 1e-6, `beat: ${r.L[0]} → ${r.L[SR - 1].toFixed(4)} after 1 s at 120 BPM`)
  const sc = compile('out = sideL * inL')
  const side = new Float32Array(256).fill(0.5)
  const rr = run(sc, 256, () => 1, () => 1, [], side)
  check(rr.L[5] === 0.5 && sc.usesSide, 'sidechain input reaches sideL')
})

await test('free names, splitting whole programs', (check) => {
  check(lang.freeNames({ init: 'let a = 0', process: 'let b = inL * drive + a\nout = lowpass(b, cutoff) + mix(0, 1, wet)' }).join() === 'drive,cutoff,wet', 'free names = candidate knob variables')
  const s = lang.splitProgram('// state\nlet phase = 0\nfunction process() {\n  phase += rate / sampleRate\n  out = inL * sin(TAU * phase)\n}\nfunction init() { phase = 0.25 }')
  check(s.init.includes('let phase = 0') && s.init.includes('phase = 0.25') && s.process.includes('phase += rate') && !s.process.includes('function'), `split: init ${JSON.stringify(s.init)}, process ${JSON.stringify(s.process)}`)
})

// ─── Real effects written in the language ────────────────────────────────────

const EFFECTS = {
  bitcrusher: {
    vars: ['bits', 'hold'],
    values: [4, 6],
    init: 'let held = 0\nlet heldR = 0\nlet count = 0',
    process: 'const steps = pow(2, bits - 1)\ncount++\nif (count >= hold) {\n  count = 0\n  held = round(inL * steps) / steps\n  heldR = round(inR * steps) / steps\n}\noutL = held\noutR = heldR'
  },
  wavefolder: {
    vars: ['drive'],
    values: [4],
    init: 'function fold(x) {\n  let y = x\n  for (let i = 0; i < 8; i++) {\n    if (y > 1) y = 2 - y\n    else if (y < -1) y = -2 - y\n    else break\n  }\n  return y\n}',
    process: 'outL = fold(inL * drive) * 0.8\noutR = fold(inR * drive) * 0.8'
  },
  tremolo: { vars: ['rate', 'depth'], values: [5, 1], process: 'const g = 1 - depth * (0.5 + 0.5 * sine(rate))\noutL = inL * g\noutR = inR * g' },
  ringmod: { vars: ['freq'], values: [100], process: 'const c = sine(freq)\noutL = inL * c\noutR = inR * c' },
  echo: { vars: ['time', 'fb', 'mix'], values: [0.1, 0.5, 1], init: 'let yL = 0\nlet yR = 0', process: 'yL = delay(inL + yL * fb, time)\nyR = delay(inR + yR * fb, time)\noutL = inL * (1 - mix) + yL * mix\noutR = inR * (1 - mix) + yR * mix' }
}

await test('effects in the language: bitcrusher', (check) => {
  const e = EFFECTS.bitcrusher
  const r = run(compile(e, e.vars), SR / 4, sine(110, 0.9), sine(110, 0.9), e.values)
  const levels = new Set(Array.from(r.L, (x) => x.toFixed(5))).size
  let changes = 0
  for (let i = 1; i < r.L.length; i++) if (r.L[i] !== r.L[i - 1]) changes++
  check(levels <= 17, `${levels} distinct levels at 4 bits`)
  check(r.L.length / changes >= 5.5, `held for ${(r.L.length / changes).toFixed(1)} samples on average (hold 6)`)
})

await test('effects in the language: wavefolder', (check) => {
  const e = EFFECTS.wavefolder
  const r = run(compile(e, e.vars), SR / 4, sine(220, 0.8), sine(220, 0.8), e.values)
  const h3 = tone(r.L, 660)
  check(peak(r.L) <= 0.8 + 1e-6, `bounded: peak ${peak(r.L).toFixed(3)}`)
  check(h3 > 0.05 && h3 > 10 * tone(r.inL, 660), `folding adds harmonics: 3rd harmonic ${h3.toFixed(3)}`)
})

await test('effects in the language: tremolo', (check) => {
  const e = EFFECTS.tremolo
  const r = run(compile(e, e.vars), SR, sine(1000, 0.5), sine(1000, 0.5), e.values)
  const w = []
  for (let t = 0; t + 480 <= SR; t += 480) w.push(rms(r.L, t, t + 480))
  check(Math.min(...w) / Math.max(...w) < 0.1, `10 ms windows swing: min/max ${(Math.min(...w) / Math.max(...w)).toFixed(3)}`)
  let dips = 0
  for (let i = 1; i < w.length - 1; i++) if (w[i] < w[i - 1] && w[i] <= w[i + 1] && w[i] < Math.max(...w) * 0.3) dips++
  check(dips === 5, `${dips} dips in 1 s at 5 Hz`)
})

await test('effects in the language: ring mod', (check) => {
  const e = EFFECTS.ringmod
  const r = run(compile(e, e.vars), SR / 2, sine(440, 0.5), sine(440, 0.5), e.values)
  const at = (f) => tone(r.L, f, 4800)
  check(at(340) > 0.2 && at(540) > 0.2 && at(440) < 0.01, `440 Hz × 100 Hz → 340 Hz ${at(340).toFixed(3)}, 540 Hz ${at(540).toFixed(3)}, 440 Hz ${at(440).toFixed(4)}`)
})

await test('effects in the language: feedback delay', (check) => {
  const e = EFFECTS.echo
  const r = run(compile(e, e.vars), SR, (i) => (i === 0 ? 1 : 0), (i) => (i === 0 ? 1 : 0), e.values)
  // `y = delay(in + y * fb, t)` feeds back the previous sample's y: each repeat comes one sample later.
  const e1 = r.L[4800]
  const e2 = r.L[9601]
  const e3 = r.L[14402]
  check(Math.abs(e1 - 1) < 1e-6 && Math.abs(e2 - 0.5) < 1e-6 && Math.abs(e3 - 0.25) < 1e-6, `echoes every 100 ms: ${e1}, ${e2}, ${e3}`)
  check(peak(r.L, 4801, 9600) < 1e-6, 'nothing between the echoes')
})

await test('performance: a typical program runs far faster than real time', (check, log) => {
  const p = compile({ init: 'let y = 0', process: 'let a = lowpass(inL, 800 + 400 * sine(0.5), 1.2)\nlet b = highpass(inR, 100)\ny = delay(a + y * 0.5, 0.25)\noutL = a + y\noutR = b + y' })
  run(p, SR, sine(220))
  const t0 = performance.now()
  run(p, SR * 4, sine(220))
  const ms = (performance.now() - t0) / 4
  log(`${ms.toFixed(1)} ms per second of stereo audio`)
  check(ms < 100, `${ms.toFixed(1)} ms per second of audio (< 10 % of one core)`)
})

// ─── The sound check ─────────────────────────────────────────────────────────

const codeNode = (process, settings = {}, init) => ({ id: 'fx', type: 'dsp', settings: { ...settings, ...(init ? { init } : {}), process } })
function soundCheck(process, settings = {}, params = [], init) {
  const n = codeNode(process, settings, init)
  const vars = Object.keys(settings)
  const c = sound.checkCodeNode(n, vars, params, { control: false, sidechain: false })
  return c.problems.map((p) => p.kind)
}

await test('sound check catches what the model must fix', (check, log) => {
  const cases = [
    ['out = inL * 100', 'loud'],
    ['y = delay(inL + y * 1.3, 0.05)\nout = y', 'runaway', { init: 'let y = 0' }],
    ['y = delay(inL * 0.2 + y * 1.04, 0.03)\nout = y * 0.15', 'runaway', { init: 'let y = 0' }],
    ['out = 0', 'silent'],
    ['out = inL * 0.5 + 0.4', 'dc'],
    ['outL = inL\noutR = inR', 'same'],
    ['out = sqrt(inL)', 'nan'],
    ['let s = 0\nfor (let i = 0; i < 1000; i++) for (let j = 0; j < 100; j++) s++\nout = inL', 'slow'],
    ['let s = 0\nwhile (1) { s++ }\nout = inL * 0.5', 'loop']
  ]
  for (const [code, kind, opt] of cases) {
    const kinds = soundCheck(code, {}, [], opt?.init)
    log(`${kind}: ${kinds.join(', ')}`)
    check(kinds.includes(kind), `${JSON.stringify(code.split('\n')[0])} → ${kind}`)
  }
  const good = soundCheck(EFFECTS.tremolo.process, { rate: 5, depth: 0.8 })
  check(good.length === 0, `a healthy tremolo passes (${good.join(', ') || 'no problems'})`)
  // A tail that swells for a moment after the input stops (a ducker letting go of an echo) and then fades isn't runaway.
  const swell = soundCheck(
    'const e = follow((inL + inR) * 0.5, 5, 250)\nconst g = 1 - min(0.95, e * 6)\nyL = delay(inL + yL * 0.6, 0.12)\nyR = delay(inR + yR * 0.6, 0.12)\noutL = inL * 0.5 + yL * g * 0.5\noutR = inR * 0.5 + yR * g * 0.5',
    {},
    [],
    'let yL = 0\nlet yR = 0'
  )
  check(!swell.includes('runaway'), `a ducked echo that blooms when the input stops isn't runaway (${swell.join(', ') || 'no problems'})`)
  // Fine at the defaults, runaway with the feedback knob all the way up.
  const knob = [{ key: 'fb', label: 'Feedback', min: 0, max: 100, default: 40, targets: [{ node: 'fx', setting: 'fb', min: 0, max: 1.2 }] }]
  const fbProblems = sound.checkCodeNode(codeNode('y = delay(inL + y * fb, 0.03)\nout = inL * 0.5 + y * 0.5', { fb: 0.5 }, 'let y = 0'), ['fb'], knob, { control: false, sidechain: false }).problems
  const runaway = fbProblems.find((p) => p.kind === 'runaway')
  check(!!runaway && runaway.text.includes('all the way up'), `knob extremes are tried too: ${runaway?.text}`)
  const t = sound.summarize([{ kind: 'same', text: 'b' }, { kind: 'nan', text: 'a' }], undefined)
  check(t.problems[0] === 'a' && !t.ok, 'problems are ranked (NaN before “does nothing”)')
})

// ─── Checking designs ────────────────────────────────────────────────────────

const OLD = {
  telephone: {
    name: 'Telephone',
    description: 'Narrow, gritty phone-line voice.',
    nodes: [
      { id: 'hp', type: 'biquad', settings: { type: 'highpass', frequency: 350, Q: 3 } },
      { id: 'lp', type: 'biquad', settings: { type: 'lowpass', frequency: 3200, Q: 2 } },
      { id: 'grit', type: 'waveshaper', settings: { curve: 'hard', amount: 25, oversample: '2x' } },
      { id: 'level', type: 'gain', settings: { gain: 0.8 } }
    ],
    edges: [
      { from: 'in', to: 'hp' },
      { from: 'hp', to: 'lp' },
      { from: 'lp', to: 'grit' },
      { from: 'grit', to: 'level' },
      { from: 'level', to: 'out' }
    ],
    params: [
      { key: 'tone', label: 'Tone', min: 0, max: 100, default: 40, unit: '%', targets: [{ node: 'lp', setting: 'frequency', min: 1500, max: 6000, curve: 'log' }] },
      { key: 'grit', label: 'Grit', min: 0, max: 100, default: 25, unit: '%', targets: [{ node: 'grit', setting: 'amount', min: 0, max: 80 }] }
    ]
  },
  dub: {
    name: 'Dub Echo',
    description: 'Dark repeating echo with a slow wobble.',
    graph: {
      nodes: [
        { id: 'dry', type: 'gain', settings: { gain: 1 } },
        { id: 'echo', type: 'delay', settings: { delayTime: 0.375 } },
        { id: 'dark', type: 'biquad', settings: { type: 'lowpass', frequency: 2200, Q: -3, gain: 0, detune: 0 } },
        { id: 'fb', type: 'gain', settings: { gain: 0.6 } },
        { id: 'wet', type: 'gain', settings: { gain: 0.5 } },
        { id: 'lfo', type: 'oscillator', settings: { type: 'sine', frequency: 0.3, detune: 0 } },
        { id: 'depth', type: 'gain', settings: { gain: 0.002 } }
      ],
      edges: [
        { from: 'in', to: 'dry' },
        { from: 'dry', to: 'out' },
        { from: 'in', to: 'echo' },
        { from: 'echo', to: 'dark' },
        { from: 'dark', to: 'fb' },
        { from: 'fb', to: 'echo' },
        { from: 'dark', to: 'wet' },
        { from: 'wet', to: 'out' },
        { from: 'lfo', to: 'depth' },
        { from: 'depth', to: 'echo', param: 'delayTime' }
      ]
    },
    params: [
      { key: 'time', label: 'Time', min: 50, max: 1000, default: 375, unit: 'ms', targets: [{ node: 'echo', setting: 'delayTime', min: 0.05, max: 1, curve: 'linear' }] },
      { key: 'repeats', label: 'Repeats', min: 0, max: 100, default: 60, unit: '%', targets: [{ node: 'fb', setting: 'gain', min: 0, max: 0.9, curve: 'linear' }] },
      { key: 'mix', label: 'Mix', min: 0, max: 100, default: 50, unit: '%', targets: [{ node: 'wet', setting: 'gain', min: 0, max: 1, curve: 'linear' }] }
    ]
  },
  stereo: {
    name: 'Ping Pong',
    nodes: [
      { id: 's', type: 'split', settings: {} },
      { id: 'dl', type: 'delay', settings: { delayTime: 0.2 } },
      { id: 'm', type: 'merge', settings: {} },
      { id: 'pan', type: 'panner', settings: { pan: 0.3 } },
      { id: 'c', type: 'compressor', settings: { threshold: -20 } },
      { id: 'v', type: 'convolver', settings: { ir: 'plate', size: 40 } }
    ],
    edges: [
      { from: 'in', to: 's' },
      { from: 's:0', to: 'dl' },
      { from: 'dl', to: 'm:1' },
      { from: 's:1', to: 'm:0' },
      { from: 'm', to: 'pan' },
      { from: 'pan', to: 'c' },
      { from: 'c', to: 'v' },
      { from: 'v', to: 'out' }
    ],
    params: [{ key: 'width', label: 'Width', min: -1, max: 1, default: 0.3, targets: [{ node: 'pan', setting: 'pan', min: -1, max: 1 }] }]
  }
}

await test('designs saved before code and effect nodes still check clean and unchanged', (check) => {
  for (const [name, d] of Object.entries(OLD)) {
    const r = plugins.checkDesign(d)
    check(r.errors.length === 0, `${name}: no errors (${r.errors.join(' | ') || 'none'})`)
    const g = d.graph ?? d
    check(r.design.graph.edges.length === g.edges.length && r.design.graph.nodes.length === g.nodes.length, `${name}: same nodes and edges`)
    // A stored (already checked) design checks to itself.
    const again = plugins.checkDesign(r.design)
    check(JSON.stringify(again.design) === JSON.stringify(r.design) && again.notes.length === r.notes.length, `${name}: checking a checked design changes nothing`)
  }
  const bad = plugins.checkDesign({
    nodes: [
      { id: 'a', type: 'gain', settings: { gain: 2 } },
      { id: 'b', type: 'biquad', settings: { type: 'lowpass', frequency: 99999 } },
      { id: 'o', type: 'oscillator', settings: { frequency: 5 } },
      { id: 'x', type: 'script', settings: {} }
    ],
    edges: [
      { from: 'in', to: 'a' },
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
      { from: 'b', to: 'out' },
      { from: 'o', to: 'out' }
    ],
    params: [{ key: 'k', label: 'K', min: 0, max: 1, targets: [{ node: 'b', setting: 'frequency', min: 1, max: 1e9 }] }]
  })
  check(['no delay', 'Oscillator', 'unknown type'].every((w) => bad.errors.some((e) => e.includes(w))), 'the old safety checks still fire (loop without delay, oscillator to out, unknown type)')
})

const CRUSH = {
  name: 'Crusher',
  description: 'Bits and holds.',
  nodes: [{ id: 'crush', type: 'dsp', settings: { bits: 6, hold: 4, init: EFFECTS.bitcrusher.init, process: EFFECTS.bitcrusher.process } }],
  edges: [
    { from: 'in', to: 'crush' },
    { from: 'crush', to: 'out' }
  ],
  params: [
    { key: 'bits', label: 'Bits', min: 2, max: 12, default: 6, targets: [{ node: 'crush', setting: 'bits', min: 2, max: 12 }] },
    { key: 'rate', label: 'Rate', min: 1, max: 32, default: 4, unit: '×', targets: [{ node: 'crush', setting: 'hold', min: 1, max: 32 }] }
  ]
}

await test('code nodes: checked, bounded, knob variables, automatable knobs', (check) => {
  const ok = plugins.checkDesign(CRUSH)
  check(ok.errors.length === 0, `a good code node checks clean (${ok.errors.join(' | ') || 'none'})`)
  check(plugins.codeVars(ok.design.graph.nodes[0]).join() === 'bits,hold', 'number settings are its knob variables, in order')
  const def = plugins.pluginDef({ ...ok.design, id: 'x' })
  check(def.params.every((p) => p.automatable), 'straight-line knobs on code variables are automatable')
  const broken = plugins.checkDesign({ ...CRUSH, nodes: [{ id: 'crush', type: 'dsp', settings: { bits: 6, hold: 4, process: 'count++\nout = round(inL * bitz)' } }] })
  check(broken.errors.some((e) => e.startsWith('Code node "crush", process line 1, col 1') && e.includes('count')) && broken.errors.some((e) => e.includes('line 2') && e.includes('bitz')), `compile errors name the node, line and column: ${broken.errors.slice(0, 2).join(' | ')}`)
  const auto = plugins.checkDesign({
    nodes: [{ id: 'g', type: 'dsp', process: 'out = inL * amount' }],
    edges: [],
    params: [{ key: 'amount', label: 'Amount', min: 0, max: 100, default: 50, targets: [{ node: 'g', setting: 'amount', min: 0, max: 1 }] }]
  })
  check(auto.errors.length === 0 && auto.design.graph.nodes[0].settings.amount === 0.5 && auto.design.graph.nodes[0].settings.process === 'out = inL * amount', `a variable only a knob names becomes a knob variable (= ${auto.design.graph.nodes[0].settings.amount}); code at node level is accepted; in/out wired: ${auto.design.graph.edges.length} edges`)
  const unknown = plugins.checkDesign({ ...CRUSH, params: [{ key: 'q', label: 'Q', min: 0, max: 1, targets: [{ node: 'crush', setting: 'nope', min: 0, max: 1 }] }] })
  check(unknown.errors.some((e) => e.includes('"nope" isn\'t a knob variable')), 'knob on a variable the code doesn’t have → error')
  const whole = plugins.checkDesign({ nodes: [{ id: 'w', type: 'dsp', settings: { code: '```js\nlet n = 0\nfunction process() {\n  n++\n  out = inL * 0.5\n}\n```' } }], edges: [{ from: 'in', to: 'w' }, { from: 'w', to: 'out' }] })
  const ws = whole.design.graph.nodes[0].settings
  check(whole.errors.length === 0 && ws.init === 'let n = 0' && String(ws.process).includes('n++') && !('code' in ws), `whole-program code is split into init / process: ${JSON.stringify(ws)}`)
  const many = plugins.checkDesign({ nodes: [{ id: 'm', type: 'dsp', settings: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1, h: 1, i: 1, process: 'out = inL' } }], edges: [] })
  check(many.errors.some((e) => e.includes('more than 8 knob variables')), 'at most 8 knob variables')
  const long = plugins.checkDesign({ nodes: [{ id: 'l', type: 'dsp', settings: { process: 'out = inL\n'.repeat(1000) } }], edges: [] })
  check(long.errors.some((e) => e.includes('keep it under 6000')) && String(long.design.graph.nodes[0].settings.process).length <= 6000, 'code length is capped')
  const side = plugins.checkDesign({
    nodes: [
      { id: 'duck', type: 'dsp', settings: { process: 'out = inL * (1 - min(1, follow(sideL, 5, 200) * 4))' } },
      { id: 'osc', type: 'oscillator', settings: { frequency: 100 } },
      { id: 'ring', type: 'dsp', settings: { process: 'out = inL * sideL' } }
    ],
    edges: [
      { from: 'in', to: 'duck:1' },
      { from: 'in', to: 'duck' },
      { from: 'duck', to: 'ring' },
      { from: 'osc', to: 'ring:1' },
      { from: 'ring', to: 'out' }
    ]
  })
  check(side.errors.length === 0, `sidechains: "<id>:1" into code nodes; an oscillator may feed a code node (${side.errors.join(' | ') || 'no errors'})`)
  const gainSide = plugins.checkDesign({ nodes: [{ id: 'g', type: 'gain', settings: {} }], edges: [{ from: 'in', to: 'g:1' }, { from: 'g', to: 'out' }] })
  check(gainSide.errors.some((e) => e.includes('only a merge')), 'only merges and code nodes have input :1')
  const loop = plugins.checkDesign({ nodes: [{ id: 'c', type: 'dsp', settings: { process: 'out = inL' } }, { id: 'g', type: 'gain', settings: { gain: 0.5 } }], edges: [{ from: 'in', to: 'c' }, { from: 'c', to: 'g' }, { from: 'g', to: 'c' }, { from: 'c', to: 'out' }] })
  check(loop.errors.some((e) => e.includes('no delay node')), 'a loop through a code node still needs a delay node')
  const alias = plugins.checkDesign({ nodes: [{ id: 'c', type: 'code', settings: { process: 'out = inL * 0.5' } }], edges: [] })
  check(alias.errors.length === 0 && alias.design.graph.nodes[0].type === 'dsp', 'type "code" is read as dsp')
})

await test('effect nodes: built-in effects as blocks', (check) => {
  const d = {
    name: 'Ducked Hall',
    nodes: [
      { id: 'verb', type: 'effect', settings: { effect: 'reverb', size: 140, mix: 100, damping: '70', width: 'wide', bogus: 3 } },
      { id: 'dl', type: 'effect', settings: { effect: 'Delay', mode: 'TIME', pingpong: true, time: 250 } },
      { id: 'duck', type: 'dsp', settings: { amount: 0.8, process: 'const e = follow((sideL + sideR) * 0.5, 5, 300)\nconst g = 1 - min(0.95, e * 4 * amount)\noutL = inL * g\noutR = inR * g' } },
      { id: 'dry', type: 'gain', settings: { gain: 1 } }
    ],
    edges: [
      { from: 'in', to: 'verb' },
      { from: 'verb', to: 'dl' },
      { from: 'dl', to: 'duck' },
      { from: 'in', to: 'duck:1' },
      { from: 'duck', to: 'out' },
      { from: 'in', to: 'dry' },
      { from: 'dry', to: 'out' }
    ],
    params: [
      { key: 'size', label: 'Size', min: 0, max: 100, default: 70, unit: '%', targets: [{ node: 'verb', setting: 'size', min: 0, max: 100 }] },
      { key: 'duck', label: 'Duck', min: 0, max: 100, default: 80, unit: '%', targets: [{ node: 'duck', setting: 'amount', min: 0, max: 1 }] },
      { key: 'damp', label: 'Damping', min: 0, max: 100, default: 50, unit: '%', targets: [{ node: 'verb', setting: 'damping', min: 0, max: 100 }] }
    ]
  }
  const r = plugins.checkDesign(d)
  const verb = r.design.graph.nodes.find((n) => n.id === 'verb').settings
  const dl = r.design.graph.nodes.find((n) => n.id === 'dl').settings
  check(r.errors.length === 0, `checks clean (${r.errors.join(' | ') || 'no errors'})`)
  check(verb.effect === 'reverb' && verb.size === 100 && verb.damping === 70 && !('bogus' in verb) && !('width' in verb), `params bounded: ${JSON.stringify(verb)}`)
  check(dl.effect === 'delay' && dl.mode === 'time' && dl.pingpong === 1, `names / choices / switches normalised: ${JSON.stringify(dl)}`)
  const def = plugins.pluginDef({ ...r.design, id: 'x' })
  check(def.params.find((p) => p.key === 'size').automatable && !def.params.find((p) => p.key === 'damp').automatable, 'a knob on an automatable effect param is automatable; on another one it isn’t')
  const unknown = plugins.checkDesign({ nodes: [{ id: 'e', type: 'effect', settings: { effect: 'flux-capacitor' } }], edges: [] })
  check(unknown.errors.some((e) => e.includes("isn't a built-in effect") && e.includes('reverb')), `unknown effect → error listing them: ${unknown.errors[0]?.slice(0, 90)}…`)
  const choice = plugins.checkDesign({ ...d, params: [{ key: 'shape', label: 'Shape', min: 0, max: 1, targets: [{ node: 'dl', setting: 'mode', min: 0, max: 1 }] }] })
  check(choice.errors.some((e) => e.includes('is a choice')), 'a knob on a choice → error')
  const edge = plugins.checkDesign({ ...d, edges: [...d.edges, { from: 'duck', to: 'verb', param: 'damping' }] })
  check(edge.errors.some((e) => e.includes("can't take a signal") && e.includes('size')), 'a param edge only into automatable effect params')
  const alias = plugins.checkDesign({ nodes: [{ id: 'v', type: 'chorus', settings: { mix: 40 } }], edges: [] })
  check(alias.errors.length === 0 && alias.design.graph.nodes[0].type === 'effect' && alias.design.graph.nodes[0].settings.effect === 'chorus', 'a built-in effect id as the type becomes an effect node')
})

await test('startDesign: built-in effects and saved plugins as starting points', async (check) => {
  for (const type of ['reverb', 'compressor', 'eq', 'delay', 'bitcrusher']) {
    const s = plugins.startDesign({ kind: 'effect', type })
    const r = plugins.checkDesign(s)
    const p = s.params
    check(r.errors.length === 0 && p.length >= 1 && p.length <= 6 && new Set(p.map((x) => x.label)).size === p.length, `${type}: checks clean, ${p.length} knobs (${p.map((x) => x.label).join(', ')})`)
    check(p.every((k) => k.targets[0].min === k.min && k.targets[0].max === k.max && k.targets[0].curve !== 'log'), `${type}: knobs show the effect's own units`)
  }
  const saved = await plugins.savePlugin(plugins.checkDesign(CRUSH).design, { prompt: 'crush it' })
  const s = plugins.startDesign({ kind: 'plugin', id: saved.id })
  check(s.name === 'Crusher' && s.graph.nodes[0].settings.process === CRUSH.nodes[0].settings.process && s !== saved, 'a saved plugin starts as a copy of itself')
  let threw = false
  try {
    plugins.startDesign({ kind: 'effect', type: 'nope' })
  } catch {
    threw = true
  }
  check(threw, 'an unknown effect throws')
})

await test('the reply parser forgives the usual JSON slips', (check) => {
  const raw = '<think>hmm</think>Here you go:\n```json\n{"name": "X", "nodes": [{"id": "a", "type": "dsp", "settings": {"process": "let y = inL\n\tout = y // half",},},], "edges": [],}\n```'
  const j = plugins.parseDesignJson(raw)
  check(j?.nodes?.[0]?.settings?.process === 'let y = inL\n\tout = y // half', `raw line breaks, tabs, trailing commas: ${JSON.stringify(j?.nodes?.[0]?.settings?.process)}`)
  const tpl = plugins.parseDesignJson('{"nodes": [{"id": "a", "type": "dsp", "settings": {"process": `outL = inL\noutR = inR`}}] // done\n}')
  check(tpl?.nodes?.[0]?.settings?.process === 'outL = inL\noutR = inR', 'backtick strings and comments')
  check(plugins.parseDesignJson('no json here') === null, 'no object → null')
})

// ─── designPlugin's loop with a scripted model ───────────────────────────────

const llm = { connectorId: 'mock', model: 'mock-model' }

function scripted(replies) {
  const seen = []
  globalThis.__mockModel = async (req) => {
    seen.push(req)
    const r = replies[Math.min(seen.length - 1, replies.length - 1)]
    return typeof r === 'function' ? r(req) : r
  }
  return seen
}

const withCode = (process, extra = {}) =>
  JSON.stringify({
    name: 'Fold',
    description: 'Folds it.',
    nodes: [{ id: 'fold', type: 'dsp', settings: { drive: 3, ...extra, process } }],
    edges: [
      { from: 'in', to: 'fold' },
      { from: 'fold', to: 'out' }
    ],
    params: [{ key: 'drive', label: 'Drive', min: 1, max: 8, default: 3, targets: [{ node: 'fold', setting: 'drive', min: 1, max: 8 }] }]
  })

await test('designPlugin: compile errors and sound problems go back to the model until it’s right', async (check, log) => {
  const seen = scripted(['Sure! Here is a plugin: { not json', withCode('out = fld(inL * drive)'), withCode('out = inL * drive * 20')])
  const phases = []
  let r
  try {
    r = await plugins.designPlugin({ prompt: 'a wavefolder', llm, onProgress: (p) => phases.push(p.phase) })
  } catch (err) {
    log(String(err))
  }
  for (const [i, req] of seen.entries()) log(`request ${i + 1}: ${req.messages.at(-1).content.slice(0, 160).replace(/\n/g, ' ⏎ ')}`)
  check(seen.length === 3, `3 tries (${seen.length})`)
  check(seen[1].messages.at(-1).content.includes('not a JSON object'), 'not JSON → asked again for JSON')
  check(seen[2].messages.at(-1).content.includes('process line 1, col 7') && seen[2].messages.at(-1).content.includes('fld'), 'compile error with line / column goes back')
  check(seen[2].messages.length === 3 && seen[2].messages[0].content.includes('a wavefolder'), 'each fix round: the request, the last answer, the problems')
  check(r && r.errors.length === 0 && r.test && !r.test.ok && r.test.problems.some((p) => p.includes('peaks at')), `after 3 tries the best one comes back with its sound check (${r?.test?.problems[0]})`)
  check(phases.includes('testing') && phases.filter((p) => p === 'fixing').length >= 2, `progress: ${[...new Set(phases)].join(' → ')}`)
  check(seen[0].system.includes('DSP code is a small subset of JavaScript') && seen[0].system.includes('- reverb:') && seen[0].system.includes("Don't copy them"), 'the system prompt teaches the language, the effects and not to copy the examples')
  log(`system prompt: ${seen[0].system.length} characters`)
})

await test('designPlugin: a sound problem is fixed on the next try', async (check) => {
  const seen = scripted([withCode('out = inL * drive * 30'), withCode('outL = clamp(inL * drive, -1, 1) * 0.7\noutR = clamp(inR * drive, -1, 1) * 0.7')])
  const r = await plugins.designPlugin({ prompt: 'hard clipper', llm })
  check(seen.length === 2 && seen[1].messages.at(-1).content.includes('peaks at'), 'the loudness problem went back')
  check(r.test?.ok === true && r.errors.length === 0, `second try passes: peak ${r.test?.peakDb} dBFS, level ${r.test?.rmsDb} dBFS`)
})

await test('designPlugin: start from a built-in effect', async (check) => {
  const seen = scripted([
    (req) => {
      const base = JSON.parse(/\{[\s\S]*\}/.exec(req.messages[0].content.split('\n\nMake it into')[0])[0])
      base.nodes.push({ id: 'duck', type: 'dsp', settings: { process: 'const g = 1 - min(0.9, follow(sideL, 5, 250) * 4)\noutL = inL * g\noutR = inR * g' } })
      base.edges = [
        { from: 'in', to: 'reverb' },
        { from: 'reverb', to: 'duck' },
        { from: 'in', to: 'duck:1' },
        { from: 'duck', to: 'out' }
      ]
      return JSON.stringify(base)
    }
  ])
  const r = await plugins.designPlugin({ prompt: 'this reverb but it ducks when the vocal comes in', llm, start: { kind: 'effect', type: 'reverb' } })
  const first = seen[0].messages[0].content
  check(first.includes('Start from the built-in Reverb') && first.includes('"type":"effect"') && first.includes('ducks when the vocal'), 'the request carries the reverb as an effect node')
  check(r.errors.length === 0 && r.design.graph.nodes.some((n) => n.type === 'effect') && r.design.graph.nodes.some((n) => n.type === 'dsp'), 'the result keeps the reverb and adds code around it')
})

// ─── Report ──────────────────────────────────────────────────────────────────

let failed = 0
for (const r of results) {
  if (!r.ok) failed++
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${Math.round(r.ms)} ms)`)
  for (const d of r.ok && !verbose ? [] : r.details) console.log(`      ${d}`)
  if (r.error) console.log(`      ${r.error.split('\n').slice(0, 4).join('\n      ')}`)
}
console.log(`\n${results.length - failed}/${results.length} passed`)
rmSync(out, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
