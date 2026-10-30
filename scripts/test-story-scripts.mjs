// Story-script self tests in Node: the real runtime, sandbox worker, turn
// plumbing and bundled AI Dungeon scripts (Inner Self, Auto-Cards), with the
// document store, toasts and the story model stubbed. The tests themselves
// live in src/renderer/src/features/stories/engine/scripts/selftest.ts.
//
//   node scripts/test-story-scripts.mjs [name filter] [--verbose]
import { build } from 'esbuild'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker as NodeWorker } from 'node:worker_threads'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const renderer = join(root, 'src/renderer/src')
const scriptsDir = join(renderer, 'features/stories/engine/scripts')
const out = mkdtempSync(join(tmpdir(), 'stitch-scripts-'))
const args = process.argv.slice(2)
const verbose = args.includes('--verbose')
const filter = args.find((a) => !a.startsWith('--'))

// ─── Stubs for renderer modules that talk to the main process ────────────────

const STUBS = {
  '@/stores/db': `
    const data = {}
    const clone = (v) => (v === undefined ? v : structuredClone(v))
    export const db = {
      get: (n, id) => data[n]?.[id],
      all: (n) => Object.values(data[n] ?? {}),
      async put(n, doc) { (data[n] ??= {})[doc.id] = clone(doc); return doc },
      async patch(n, id, p) { const c = data[n]?.[id]; if (c) data[n][id] = { ...c, ...clone(p) } },
      async update(n, id, fn) { const c = data[n]?.[id]; if (!c) return undefined; const next = fn(c); data[n][id] = next; return next },
      async remove(n, id) { if (data[n]) delete data[n][id] }
    }
    export async function loadCollection() {}
    export async function reloadLoaded() {}
    export function useCollection() { return [] }
    export function useCollectionLoaded() { return true }
    export function useDoc() { return undefined }`,
  '@/stores/toast': `
    const push = (level) => (title, detail) => (globalThis.__stitchToasts ??= []).push({ level, title, detail })
    export const toast = { success: push('success'), error: push('error'), info: push('info') }
    export const useToasts = { getState: () => ({ push: (t) => (globalThis.__stitchToasts ??= []).push(t), dismiss: () => {} }) }`,
  '@/stores/settings': `
    const state = { settings: undefined }
    export const useSettings = Object.assign(() => state, { getState: () => state, setState: () => {} })`,
  '@/lib/llm': `
    export function defaultLlm() { return { connectorId: 'mock', model: 'mock-model' } }
    export function areaLlm() { return { connectorId: 'mock', model: 'mock-model' } }
    export function contextWindow() { return undefined }
    export function useLlmConnectors() { return [] }
    export function useModels() { return [] }`,
  '@/lib/api': `
    export function invoke(channel) { return Promise.reject(new Error('invoke(' + channel + ') is not available in the test harness')) }
    export function on() { return () => {} }
    export function errorText(err) { return err instanceof Error ? err.message : String(err) }
    export function fileUrl(p) { return p ?? '' }
    export function thumbUrl(p) { return p ?? '' }
    export function resolveUrl(u) { return u }
    export function parseJsonLoose(t) { try { return JSON.parse(t) } catch { return null } }
    export function streamLlm(req, onText) {
      let stopped = false
      const done = (async () => {
        const model = globalThis.__stitchMockModel
        if (!model) throw new Error('No mock model set')
        const text = await model(req)
        if (stopped) throw new Error('Stopped')
        onText?.(text, text)
        return { text }
      })()
      return { done, abort: () => { stopped = true } }
    }`
}

function resolveTs(base) {
  for (const p of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (existsSync(p) && statSync(p).isFile()) return p
  return base
}

const stitchPlugin = {
  name: 'stitch',
  setup(b) {
    b.onResolve({ filter: /^@\// }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : { path: resolveTs(join(renderer, a.path.slice(2))) }))
    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: resolveTs(join(root, 'src/shared', a.path.slice(8))) }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
    b.onResolve({ filter: /\?raw$/ }, (a) => ({ path: resolve(a.resolveDir, a.path.slice(0, -4)), namespace: 'raw' }))
    b.onLoad({ filter: /.*/, namespace: 'raw' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text' }))
  }
}

// ─── Build ───────────────────────────────────────────────────────────────────

const workerFile = join(out, 'sandbox-worker.mjs')
const testsFile = join(out, 'selftest.mjs')
try {
  await build({
    entryPoints: [join(scriptsDir, 'sandbox.worker.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: workerFile,
    logLevel: 'error',
    // A web worker's globals on top of worker_threads.
    banner: {
      js: "import { parentPort as __port } from 'node:worker_threads'; globalThis.postMessage = (m) => __port.postMessage(m); globalThis.addEventListener = (t, fn) => { if (t === 'message') __port.on('message', (data) => fn({ data })) };"
    }
  })
  await build({
    entryPoints: [join(scriptsDir, 'selftest.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: testsFile,
    logLevel: 'error',
    plugins: [stitchPlugin],
    define: { 'import.meta.env.DEV': 'true' }
  })
} catch (err) {
  console.error(err)
  process.exit(2)
}

/** Web Worker on top of worker_threads, running the bundled sandbox. */
globalThis.Worker = class {
  constructor() {
    this.onmessage = null
    this.onerror = null
    this.onmessageerror = null
    this.w = new NodeWorker(workerFile)
    this.w.unref()
    this.w.on('message', (data) => this.onmessage?.({ data }))
    this.w.on('error', (e) => this.onerror?.({ message: e.message, preventDefault() {} }))
  }
  postMessage(m) {
    this.w.postMessage(m)
  }
  terminate() {
    void this.w.terminate()
  }
}

// ─── Run ─────────────────────────────────────────────────────────────────────

const { runScriptSelfTests } = await import(pathToFileURL(testsFile).href)
const t0 = performance.now()
const results = await runScriptSelfTests({ filter, verbose, print: (s) => console.log(s) })
let failed = 0
for (const r of results) {
  if (!r.ok) failed++
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ms ? `  (${Math.round(r.ms)} ms)` : ''}`)
  for (const d of r.ok && !verbose ? [] : r.details) console.log(`      ${d.replace(/\n/g, '\n      ')}`)
  if (r.error) console.log(`      ${r.error}`)
}
console.log(`\n${results.length - failed}/${results.length} passed in ${((performance.now() - t0) / 1000).toFixed(1)} s`)
rmSync(out, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
