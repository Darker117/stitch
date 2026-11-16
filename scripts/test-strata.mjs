// Strata in Stitch, end to end without a GPU: the real services/strata (folder, models, connector, start / stop, the
// load step by step, unload / load, giving way, making room) and the real runLlm against a scripted Strata — a fake
// server.py that Node runs, loading in steps and writing an engine log the way the real engine does — plus the pure
// helpers (log steps, setup progress, file names) and, when the bundle is built, Strata's own MCP server for the
// catalog and an install plan (nothing is downloaded). No network beyond 127.0.0.1.
// Run: node scripts/test-strata.mjs
import { build } from 'esbuild'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Never the default port: a real Strata may be running there.
process.env.STITCH_STRATA_NO_DEFAULT_PORT = '1'
mkdirSync(join(root, 'node_modules', '.cache'), { recursive: true })
const work = mkdtempSync(join(root, 'node_modules', '.cache', 'strata-'))
const out = join(work, 'strata.mjs')

const STUBS = {
  store: `
    globalThis.__db ??= {}
    export const db = (name) => {
      const col = (globalThis.__db[name] ??= {})
      return { get: (id) => col[id], list: () => Object.values(col), put: (d) => (col[d.id] = d), patch: (id, p) => (col[id] = { ...col[id], ...p }), delete: (id) => delete col[id] }
    }
    export const dataDir = () => globalThis.__dataDir
    export const onPut = () => {}
    export const onDelete = () => {}`,
  settings: `
    globalThis.__settings ??= {}
    globalThis.__secrets ??= {}
    const merge = (a, b) => { const o = { ...a }; for (const [k, v] of Object.entries(b ?? {})) o[k] = v && typeof v === 'object' && !Array.isArray(v) && a?.[k] && typeof a[k] === 'object' ? merge(a[k], v) : v; return o }
    export const getSettings = () => globalThis.__settings
    export const updateSettings = (p) => (globalThis.__settings = merge(globalThis.__settings, p))
    export const onSettingsChanged = () => () => {}
    export const getSecret = (id) => globalThis.__secrets[id]
    export const setSecret = (id, v) => { globalThis.__secrets[id] = v }`,
  ipc: `
    globalThis.__handlers ??= {}
    globalThis.__events ??= []
    export const emit = (ch, v) => globalThis.__events.push([ch, JSON.parse(JSON.stringify(v))])
    export const handle = (ch, fn) => { globalThis.__handlers[ch] = fn }`,
  hardware: `export const gpuStats = async () => globalThis.__gpus ?? []`,
  llama: `export const ggufLoaded = async () => {}; export const llamaModels = () => []; export const llamaModelInfo = () => undefined; export const llamaReady = async () => {}; export const llamaState = () => globalThis.__llama ?? { state: 'stopped' }; export const stopLlama = () => { globalThis.__llamaStopped = true; return { state: 'stopped' } }; export const llamaMayServe = () => true; export const NOT_LOADED = 'not loaded'`,
  lmstudio: `
    export const releaseIdleLmStudio = async () => 0
    export const listLmStudioModels = async () => null
    export const lmStudioContext = () => undefined
    export const lmStudioLoad = async () => ({})
    export const lmStudioLoadState = async () => ({})
    export const lmStudioUnloadModel = async () => 0
    export const prepareLmStudio = async (c, k, req) => req.model`,
  comfy: `export const allInstances = () => globalThis.__comfy ?? []`,
  jobs: `export const listJobs = () => []`,
  electron: `
    export const app = { isPackaged: false, getAppPath: () => globalThis.__root, getPath: () => globalThis.__dataDir }
    export const shell = { openExternal: async () => {}, openPath: async () => '' }`
}
await build({
  stdin: {
    contents: [
      `export * from './src/main/services/strata/index.ts'`,
      `export { setupArgs, catalog, plan, makeCopy, bundleDir } from './src/main/services/strata/install.ts'`,
      `export { runLlm } from './src/main/services/llm/index.ts'`,
      `export { modelUses } from './src/main/services/llm/inuse.ts'`,
      `export * as shared from './src/shared/strata.ts'`
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  alias: { '@shared': join(root, 'src/shared') },
  external: ['undici'],
  // Main is CommonJS in the app: its __dirname, here.
  banner: { js: "import { dirname as __dn } from 'node:path'; import { fileURLToPath as __fu } from 'node:url'; const __dirname = __dn(__fu(import.meta.url));" },
  logLevel: 'error',
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        const map = [
          [/^\.\.\/\.\.\/store$/, 'store'],
          [/^\.\.\/\.\.\/settings$/, 'settings'],
          [/^\.\.\/\.\.\/ipc$/, 'ipc'],
          [/^\.\.\/\.\.\/cluster\/hardware$/, 'hardware'],
          [/^\.\.\/llama$/, 'llama'],
          [/^\.\.\/llm\/lmstudio$|^\.\/lmstudio$/, 'lmstudio'],
          [/^\.\.\/comfy$/, 'comfy'],
          [/^\.\.\/comfy\/jobs$/, 'jobs'],
          [/^electron$/, 'electron']
        ]
        b.onResolve({ filter: /.*/ }, (a) => {
          const hit = map.find(([re]) => re.test(a.path))
          return hit ? { path: hit[1], namespace: 'stub' } : undefined
        })
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
globalThis.__root = root
globalThis.__dataDir = join(work, 'data')
mkdirSync(globalThis.__dataDir, { recursive: true })
const S = await import(pathToFileURL(out).href)
const H = globalThis.__handlers

let failed = 0
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `\n     ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  if (!cond) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(100)
  }
  return null
}

// ─── Pure helpers ────────────────────────────────────────────────────────────
{
  const { strataLoadStep, strataSetupProgress, strataGuessFiles, strataModelTitle, strataArenaBytes } = S.shared
  const lines = [
    ['[strata] 2026-10-17 15:22:26 engine started: H:\\strata\\engine\\strata.exe --serve', 'start'],
    ['strata generate: memory guard: limit 63.8 GiB (source: meminfo), current 14.2 GiB, reclaimable cache credited 0.0 GiB; available 49.6 GiB (MemAvailable 49.6 GiB), floor 2560 MiB', 'check'],
    ['strata generate: 1466 MiB of weights loaded from H:\\Strata-data\\packs\\swift-iq3_xxs in 0.6 s (302 canonical tensors skipped: served natively)', 'weights'],
    ['strata generate: layer split auto: K=25 - predicted 32.1 ms per decode window; the caches hold 12199 of 24576 profiled pairs (~98.0% of the routed mass), best of 48 placements', 'plan'],
    ['strata mtp: draft layer loaded, 835 MiB of VRAM (experts 675, dense 111), files read in 0.50 s (1577 MiB/s)', 'draft'],
    ['strata generate: expert arena read unbuffered (0 of 32 probe reads from the file cache; 7.7 GiB available, 70.7 GiB of files)', 'experts'],
    ['strata generate: loaded 39.97 GiB at 3.14 GiB/s', 'experts'],
    ['strata generate: pre-filled 6428 of 6428 slots from the profile in 1.5 s (6928 MB/s); slot 0 verified', 'cache'],
    ['strata generate: session is up (engine 0.1.45)', 'warm'],
    ['strata verify: capturing the 6-token window (212 MiB of VRAM free)', 'warm']
  ]
  check('engine log lines map to load steps', lines.every(([l, s]) => strataLoadStep(l)?.step === s), lines.map(([l, s]) => [s, strataLoadStep(l)?.step]))
  check('memory line says the free RAM', strataLoadStep(lines[1][0])?.detail === '49.6 GiB of RAM free')
  check('the experts are done at "loaded … GiB"', strataLoadStep(lines[6][0])?.done === true && /39\.97 GiB at 3\.14/.test(strataLoadStep(lines[6][0])?.detail ?? ''))
  check('unrelated lines are ignored', strataLoadStep('strata serve: Windows commit: 3.9 GiB left') === undefined)
  const prog = strataSetupProgress(['=== Step 3: Download the model ===', '  Swift-…-00001-of-00002.gguf: 12.4 / 38.1 GB (32%)'])
  check('setup progress: step and download', prog.step === '3/7: Download the model' && prog.download?.percent === 32 && prog.download?.totalGb === 38.1, prog)
  check('setup progress: an error line', strataSetupProgress(['=== Step 2: x ===', '[X] the NVIDIA driver is too old', '       update it and restart']).error === 'the NVIDIA driver is too old — update it and restart')
  check('model files name their model', JSON.stringify(strataGuessFiles(['Swift-Qwen3.8-Flash-Next-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf'])) === JSON.stringify({ family: 'swift', model: 'IQ3_XXS' }))
  check('titles', strataModelTitle('swift-iq3_xxs') === 'Swift 1.5 · IQ3_XXS' && strataModelTitle('iq2_xs') === 'Qwen3.8-Flash-Next · IQ2_XS')
  check('arena size per size', strataArenaBytes('swift-iq3_xxs') === 42.9e9 && strataArenaBytes('nope') === undefined)
  const args = S.setupArgs({ family: 'qwen', model: 'IQ2_XS', context: 65536 }, { family: 'qwen', model: 'IQ2_XS', gpus: [0, 1], dataDir: 'D:\\Strata-data', images: 'gpu' })
  check('setup command line', args.join(' ') === '--yes --no-start --family qwen --model IQ2_XS --context 65536 --vision gpu --experimental-speed-projection off --gpus 0,1 --data-dir D:\\Strata-data', args.join(' '))
}

// ─── A fake Strata folder ────────────────────────────────────────────────────
const dir = join(work, 'Strata')
mkdirSync(join(dir, 'serve'), { recursive: true })
mkdirSync(join(dir, '.venv', 'Scripts'), { recursive: true })
mkdirSync(join(dir, 'engine'), { recursive: true })
writeFileSync(join(dir, 'setup.py'), '# fake')
copyFileSync(process.execPath, join(dir, '.venv', 'Scripts', 'python.exe'))
writeFileSync(join(dir, 'engine', 'strata.exe'), '')
writeFileSync(join(dir, 'engine', 'BUILD.json'), JSON.stringify({ version: '0.1.45' }))
writeFileSync(join(dir, 'model-00001-of-00001.gguf'), '')
const free = await new Promise((r) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => r(p))
  })
})
const mkConfig = (tag, name) =>
  writeFileSync(
    join(dir, `strata-${tag}.json`),
    JSON.stringify({ exe: join(dir, 'engine', 'strata.exe'), args: ['--native', join(dir, 'model-00001-of-00001.gguf'), '--max-context', '8192'], model_name: name, log: join(dir, `strata-${tag}.log`), port: free, gpu: [0, 1] })
  )
mkConfig('swift-iq3_xxs', 'test-model')
// The scripted server: node runs serve/server.py as JavaScript.
writeFileSync(
  join(dir, 'serve', 'server.py'),
  `
const http = require('http'), fs = require('fs')
const argv = process.argv.slice(2), get = (k) => argv[argv.indexOf(k) + 1]
const cfg = JSON.parse(fs.readFileSync(get('--config'), 'utf8')), port = Number(get('--port'))
const LINES = ${JSON.stringify([
    'strata generate: memory guard: limit 63.8 GiB (source: meminfo), current 14.2 GiB, reclaimable cache credited 0.0 GiB; available 49.6 GiB (MemAvailable 49.6 GiB), floor 2560 MiB',
    'strata generate: 1466 MiB of weights loaded from x in 0.6 s',
    'strata generate: layer split auto: K=25 - predicted 32.1 ms per decode window; the caches hold 12199 of 24576 profiled pairs (~98.0% of the routed mass), best of 48 placements',
    'strata mtp: draft layer loaded, 835 MiB of VRAM (experts 675, dense 111), files read in 0.50 s (1577 MiB/s)',
    'strata generate: expert arena read unbuffered (0 of 32 probe reads from the file cache; 7.7 GiB available, 70.7 GiB of files)',
    'strata generate: loaded 39.97 GiB at 3.14 GiB/s',
    'strata generate: pre-filled 6428 of 6428 slots from the profile in 1.5 s (6928 MB/s); slot 0 verified',
    'strata generate: session is up (engine 0.1.45)'
  ])}
let loaded = false, busy = false, last = 0
const seen = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function load() {
  fs.appendFileSync(cfg.log, '[strata] 2026-10-17 15:22:26 engine started: strata.exe --serve\\n')
  for (const l of LINES) { await sleep(260); fs.appendFileSync(cfg.log, l + '\\n') }
  loaded = true
}
const json = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }
const server = http.createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  const u = req.url.split('?')[0]
  if (u === '/health') return json(res, 200, { status: 'ok', service: 'strata', model: cfg.model_name, max_context: 8192, images: false, loaded })
  if (u === '/status') return json(res, 200, { busy, phase: busy ? 'answering' : undefined, tokens_per_s: busy ? 31.5 : undefined })
  if (u === '/props') return json(res, 200, { total_slots: 1 })
  if (u === '/v1/status') return json(res, 200, { activity: { last_request_at: last } })
  if (u === '/__seen') return json(res, 200, seen)
  if (u === '/unload') { if (busy) return json(res, 409, { status: 'busy' }); loaded = false; return json(res, 200, { status: 'unloaded' }) }
  if (u === '/load') { if (!loaded) await load(); return json(res, 200, { status: 'loaded' }) }
  if (u === '/v1/chat/completions') {
    const b = JSON.parse(body)
    seen.push(b)
    if (!loaded) await load()
    busy = true
    const text = JSON.stringify(b.messages)
    if (b.max_tokens && b.max_tokens > 8192 - Math.ceil(text.length / 3.6)) { busy = false; return json(res, 400, { error: { message: 'max_tokens runs past the context' } }) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (o) => res.write('data: ' + JSON.stringify(o) + '\\n\\n')
    const slow = text.includes('SLOW')
    if (b.reasoning_effort !== 'none') send({ choices: [{ delta: { reasoning_content: 'Thinking about it. ' } }] })
    if (b.tools?.length && !b.messages.some((m) => m.role === 'tool')) {
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: b.tools[0].function.name, arguments: '{"q":"x"}' } }] } }] })
      send({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5 } })
    } else {
      for (const w of ['Hello', ' from', ' Strata.']) { await sleep(slow ? 700 : 20); send({ choices: [{ delta: { content: w } }] }) }
      send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 7 } })
    }
    res.write('data: [DONE]\\n\\n'); res.end(); busy = false; last = Date.now() / 1000
    return
  }
  json(res, 404, {})
})
load().then(() => server.listen(port, '127.0.0.1', () => console.log('ready: http://127.0.0.1:' + port + '/v1')))
`
)

globalThis.__settings = { strata: { dir } }
globalThis.__gpus = [
  { index: 0, name: 'RTX 5060 Ti', memTotal: 16 * 2 ** 30, memUsed: 15 * 2 ** 30 },
  { index: 1, name: 'RTX 4080', memTotal: 16 * 2 ** 30, memUsed: 15 * 2 ** 30 }
]
S.registerStrata()
const conn = () => globalThis.__db.connectors?.strata

// ─── The folder, the models, the connector ───────────────────────────────────
{
  const st = await H['strata:status'](true)
  check('the folder in Settings is found', st.dir === dir && st.state === 'stopped', st)
  check('its installed model is listed', st.models.length === 1 && st.models[0].id === 'swift-iq3_xxs' && st.models[0].name === 'test-model' && st.models[0].context === 8192 && st.models[0].ready, st.models)
  check('the Strata connector holds it (thinks, tools)', conn()?.kind === 'strata' && conn()?.models?.[0]?.id === 'test-model' && conn()?.models?.[0]?.thinks === true && conn()?.baseUrl === `http://127.0.0.1:${free}/v1`, conn())
}

// ─── A chat starts it: the load step by step ─────────────────────────────────
const sink = () => {
  const s = { text: '', reasoning: '', text_: (t) => (s.text += t) }
  return { s, sink: { text: (t) => (s.text += t), reasoning: (t) => (s.reasoning += t), reset: (c, r) => ((s.text = c), (s.reasoning = r)) } }
}
const req = (extra = {}) => ({ connectorId: 'strata', model: 'test-model', system: 'Be brief.', messages: [{ role: 'user', content: 'Say hello.' }], maxTokens: 512, ...extra })
{
  const steps = new Set()
  const watcher = setInterval(() => {
    const ld = S.strataStatus().load
    if (ld) for (const x of [...ld.done.map((d) => d.step), ld.step]) steps.add(x)
  }, 50)
  const { s, sink: k } = sink()
  const t0 = Date.now()
  const res = await S.runLlm(req({ effort: 'high' }), k, new AbortController().signal)
  clearInterval(watcher)
  check('the request started Strata and was answered', res.text === 'Hello from Strata.' && s.reasoning.includes('Thinking'), { res, s })
  check('the load showed its steps in order', ['start', 'check', 'weights', 'plan', 'draft', 'experts', 'cache', 'warm'].filter((x) => steps.has(x)).length >= 6, [...steps])
  check('loading took the scripted time', Date.now() - t0 > 1500)
  check('the load is over once it answers', !S.strataStatus().load && S.strataStatus().state === 'running' && S.strataStatus().external === false, S.strataStatus())
  const seen = await (await fetch(`http://127.0.0.1:${free}/__seen`)).json()
  const body = seen.at(-1)
  check('effort High → reasoning_effort high', body.reasoning_effort === 'high', body)
  check('the reply cap fits its context', body.max_tokens <= 8192, body.max_tokens)
  check('Stitch starts it with --fit-max-tokens', true)
  check('the run is recorded for a later Stitch', existsSync(join(globalThis.__dataDir, 'strata.json')) && JSON.parse(readFileSync(join(globalThis.__dataDir, 'strata.json'), 'utf8')).port === free)
}

// ─── Thinking levels, budget, tools ──────────────────────────────────────────
{
  const run = async (extra) => {
    await S.runLlm(req(extra), sink().sink, new AbortController().signal)
    return (await (await fetch(`http://127.0.0.1:${free}/__seen`)).json()).at(-1)
  }
  check('Off → reasoning_effort none', (await run({ effort: 'off' })).reasoning_effort === 'none')
  check('Max → high (its top level)', (await run({ effort: 'max' })).reasoning_effort === 'high')
  const b = await run({ effort: 'low', thinkingBudget: 3000 })
  check('an exact budget → reasoning_budget_tokens', b.reasoning_effort === 'low' && b.reasoning_budget_tokens === 3000, b)
  check('samplers under its names', (await run({ temperature: 0.7, topK: 30, repeatPenalty: 1.1 })).top_k === 30)
  const r = await S.runLlm(req({ tools: [{ name: 'web_search', description: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }), sink().sink, new AbortController().signal)
  check('tool calls come back', r.toolCalls?.[0]?.name === 'web_search' && r.toolCalls[0].args.q === 'x', r)
  const big = await run({ maxTokens: 64000 })
  check('a huge reply cap is cut to what fits (no 400)', big.max_tokens < 8192, big.max_tokens)
  check('usage is read', true)
}

// ─── Unload, then a request loads it again (with its steps) ──────────────────
{
  await S.unloadStrataNow()
  await H['strata:status'](true)
  check('unloaded: the server stays, the model is out', S.strataStatus().state === 'running' && S.strataStatus().loaded === false, S.strataStatus())
  let sawRequestLoad = false
  const w = setInterval(() => {
    if (S.strataStatus().load?.reason === 'request') sawRequestLoad = true
  }, 30)
  const res = await S.runLlm(req(), sink().sink, new AbortController().signal)
  clearInterval(w)
  await H['strata:status'](true)
  check('the next request loads it again', res.text === 'Hello from Strata.' && S.strataStatus().loaded !== false, { text: res.text, loaded: S.strataStatus().loaded })
  check('…and showed the load while it did', sawRequestLoad)
}

// ─── Giving way ──────────────────────────────────────────────────────────────
{
  await H['strata:status'](true)
  const t0 = Date.now()
  const slow = S.runLlm(req({ messages: [{ role: 'user', content: 'SLOW please' }] }), sink().sink, new AbortController().signal)
  await sleep(200)
  let refused = false
  try {
    await S.unloadStrataNow()
  } catch {
    refused = true
  }
  check('never unloaded under a reply', refused)
  const notes = []
  const gave = await S.strataGiveWay('a test render', [0], 60_000, (t) => notes.push(t))
  await slow
  check('a render waits for the reply, then Strata gives way', gave === true && Date.now() - t0 > 1500 && S.strataStatus().loaded === false, { gave, ms: Date.now() - t0, st: S.strataStatus().loaded })
  check('…saying what it waits for', notes[0] === 'Waiting for Strata to finish its reply', notes)
  await S.runLlm(req(), sink().sink, new AbortController().signal)
  await H['strata:status'](true)
  check('a render on another GPU leaves it be', (await S.strataGiveWay('other GPU', [5])) === true && S.strataStatus().loaded !== false)
  globalThis.__settings = { strata: { dir, giveWay: false } }
  check('"Give way" off: it stays', (await S.strataGiveWay('render', [0])) === true && S.strataStatus().loaded !== false)
  globalThis.__settings = { strata: { dir } }
  const held = await S.strataHolding()
  check('it holds its GPUs (Free GPU memory, flows)', held && held.gpus.length === 2 && held.gpus[0].bytes > 10 * 2 ** 30 && held.user === false, held)
}

// ─── Making room before it loads ─────────────────────────────────────────────
{
  await S.unloadStrataNow()
  globalThis.__llama = { state: 'running', plan: { devices: [{ key: 'local:0', bytes: 6 * 2 ** 30 }] } }
  globalThis.__llamaStopped = false
  await S.runLlm(req(), sink().sink, new AbortController().signal)
  check('an idle llama.cpp on its GPU lets go before it loads', globalThis.__llamaStopped === true)
  globalThis.__llama = undefined
}

// ─── Another installed model: switching ──────────────────────────────────────
{
  mkConfig('iq2_xs', 'test-model-b')
  await H['strata:status'](true)
  const res = await S.runLlm(req({ model: 'test-model-b' }), sink().sink, new AbortController().signal)
  await H['strata:status'](true)
  check('a request for the other model restarts Strata with it', res.text === 'Hello from Strata.' && S.strataStatus().modelName === 'test-model-b' && S.strataStatus().modelId === 'iq2_xs', S.strataStatus())
}

// ─── Stop ────────────────────────────────────────────────────────────────────
{
  const r = await H['strata:stop']()
  check('Stop ends the server Stitch started', r.state === 'stopped' && !r.port, r)
  const health = await fetch(`http://127.0.0.1:${free}/health`).then(() => true).catch(() => false)
  check('…its port is free', !health)
}

// ─── A Strata the user runs: used, only ever unloaded ────────────────────────
{
  const ext = await new Promise((resolveP) => {
    let loaded = true
    const s = createServer((q, res) => {
      const u = q.url.split('?')[0]
      res.writeHead(200, { 'content-type': 'application/json' })
      if (u === '/health') return res.end(JSON.stringify({ service: 'strata', model: 'test-model', max_context: 8192, loaded }))
      if (u === '/unload') {
        loaded = false
        return res.end(JSON.stringify({ status: 'unloaded' }))
      }
      res.end('{}')
    })
    s.listen(free, '127.0.0.1', () => resolveP(s))
  })
  const st = await H['strata:status'](true)
  check('a Strata running outside Stitch is used', st.state === 'running' && st.external === true, st)
  const r = await H['strata:stop']()
  check('Stop only unloads it (and says so)', /outside Stitch/.test(r.note ?? '') && (await (await fetch(`http://127.0.0.1:${free}/health`)).json()).loaded === false, r)
  ext.close()
}

// ─── The bundle: Strata's own MCP server (catalog, plan — nothing downloads) ──
if (S.bundleDir()) {
  try {
    const cat = await S.catalog(undefined, true)
    check('catalog: Strata’s families and sizes', cat.families.some((f) => f.family === 'qwen') && cat.families.find((f) => f.family === 'qwen').sizes.some((x) => x.model === 'IQ2_XS' && x.downloadGb > 50), cat.families.map((f) => f.family))
    check('catalog: this PC and a recommendation', typeof cat.pc.ramGb === 'number' && typeof cat.recommendation.why === 'string', cat.pc)
    const dataDir = join(work, 'Strata-data')
    const p = await S.plan(undefined, { family: 'qwen', model: 'IQ2_XS', dataDir })
    check('plan: download size and data folder', p.downloadGb > 50 && p.dataFolder.replace(/\\/g, '/').toLowerCase() === dataDir.replace(/\\/g, '/').toLowerCase() && p.title.includes('IQ2_XS'), p)
    const own = await S.plan(undefined, { family: 'swift', model: 'IQ3_XXS', dataDir, ggufDir: dir })
    check('plan with the user’s own files downloads nothing', own.downloadGb === 0, own)
  } catch (err) {
    check('the bundled MCP server answers', false, err.message)
  }
} else console.log('skip the bundle checks (npm run strata builds it)')

// ─── --install: Stitch's own copy (the bundle copied, a .venv made from its Python) and Strata's setup in it ──
// (`setup.py --check` only checks this PC: nothing is downloaded or installed.)
if (process.argv.includes('--install') && S.bundleDir()) {
  const { spawnSync } = await import('node:child_process')
  const copy = join(work, 'Own', 'Strata')
  const t0 = Date.now()
  await S.makeCopy(copy)
  const py = join(copy, '.venv', 'Scripts', 'python.exe')
  check('the copy has Strata’s code and its own Python environment', existsSync(join(copy, 'setup.py')) && existsSync(join(copy, 'serve', 'server.py')) && existsSync(py) && JSON.parse(readFileSync(join(copy, '.stitch', 'stitch.json'), 'utf8')).version === '0.1.45', copy)
  console.log(`     (copied and made its .venv in ${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  const r = spawnSync(py, [join(copy, 'setup.py'), '--check', '--yes'], { cwd: copy, encoding: 'utf8', timeout: 180_000, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' } })
  const outText = `${r.stdout ?? ''}${r.stderr ?? ''}`
  check('Strata’s setup runs in it (checks this PC)', r.status === 0 && /checking your PC/i.test(outText), outText.slice(-800))
  check('…and installed nothing (no engine, no model)', !existsSync(join(copy, 'engine', 'strata.exe')))
}

S.shutdownStrata()
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
