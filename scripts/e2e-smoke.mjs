// End-to-end smoke test of the real app, without a GPU or any of the user's services: starts a stand-in ComfyUI
// (scripts/mock-comfyui.mjs) and a scripted OpenAI-compatible text model, builds a development snapshot of Stitch,
// launches it on a throwaway profile (every default connector off, no managed ComfyUI, no discovery) and drives it
// through the window like a person would: an image through the job queue into the library, that picture animated (FastH3),
// a 20 s long scene (two clips, the second on H3 Reference from the first's last frame, joined), a chat turn, a story
// made, started and played, then every page visited — any page that shows its error card, any error in the window's console
// and any ERROR in main's log fails the run.
//   node scripts/e2e-smoke.mjs [--skip-build] [--keep] [--only image,video,scene,chat,plan,story,game,ocr,serve,apps,pages] [--ocr <folder with det.onnx, rec.onnx, rec.yml>] [--shots <dir>]
// (without --ocr the text reader is only asked whether it's installed — nothing downloads)
//   --real-comfy [--models <folder>] [--gpu <n>] [--video]  — on this PC's GPU instead of the stand-in: Stitch sets up
//   its own ComfyUI in the run's folder (step `engine`: uv, Python, PyTorch for this GPU — from uv's cache when it has
//   them) and runs it on GPU n (default 1), with <folder> (a models home: diffusion_models/, vae/…) read as the user's
//   models; the `apps` step then sets every studio app up against it (their node packs' Python packages into that
//   ComfyUI), opens Paint a Plate's and ComfyArt's pages (ComfyArt installed from the Comfy Registry through ComfyUI
//   Manager), renders one of Freefield's apps through Stitch's queue and one through Freefield's own server, and
//   checks both land in the library (`--download`: FLUX.3 Klein, the model 60+ of Freefield's apps need, fetched
//   through Stitch's Models download into <folder> first). Use with --only engine,apps.
import { deflateSync } from 'node:zlib'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const WebSocket = require('ws')
const has = (f) => process.argv.includes(f)
const only = has('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',')) : null
const want = (step) => !only || only.has(step)
const BUILD = join(root, 'node_modules', '.cache', 'stitch-e2e', 'build')
const ocrModels = has('--ocr') ? resolve(process.argv[process.argv.indexOf('--ocr') + 1]) : ''
const shots = has('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : ''
const arg = (f) => (has(f) ? process.argv[process.argv.indexOf(f) + 1] : undefined)
const real = has('--real-comfy')
const userModels = arg('--models') ? resolve(arg('--models')) : ''
const realGpu = Number(arg('--gpu') ?? 1)
if (shots) mkdirSync(shots, { recursive: true })
const work = mkdtempSync(join(tmpdir(), 'stitch-e2e-'))
const profile = join(work, 'profile')
const children = []
let failures = 0
const t0 = Date.now()
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s] ${m}`)
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${String(detail).slice(0, 400)}`}`)
  if (!ok) failures++
}

const freePort = () =>
  new Promise((res) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => res(p))
    })
  })

// ─── A scripted text model ───────────────────────────────────────────────────
const PASSAGE = 'You draw your sword. Wind howls across the ridge, and far below the lanterns of the valley flicker as the storm rolls in.'
const llmRequests = []
/** The next turn of its own chooses to stay quiet (the mind step). */
let quietNext = false
/** The story game's tracker (the game step): what the newest passage changed, by its turn. */
function trackerReply(prompt) {
  const n = Number(prompt.match(/## The newest passage \(turn (\d+)\)/)?.[1] ?? 0)
  const ending = prompt.match(/## Endings to check\n- (\S+):/)?.[1]
  return {
    vars: { Date: `Day ${n}`, Location: 'the ridge', 'Trust (Mira)': { change: 25, why: 'she trusts you more' }, Inventory: { add: n === 1 ? ['torch'] : [], remove: [] }, 'Has the key': n >= 2 },
    events: [{ name: 'Harvest festival', state: n >= 3 ? 'active' : 'upcoming' }, ...(n === 1 ? [{ name: 'Meeting at the inn', state: 'upcoming', when: 'tonight' }] : [])],
    ...(ending ? { ending: n >= 2 ? ending : 'none' } : {}),
    // The creator's scene pictures: the registered one, by its name.
    ...(/## Pictures\n- The ridge at dusk/.test(prompt) ? { picture: 'The ridge at dusk' } : {})
  }
}

/** A small solid PNG (no image library needed): a picture to register for a story. */
function pngSolid(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf) => {
    let c = 0xffffffff
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.from(type)
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(Buffer.concat([t, data])))
    return Buffer.concat([len, t, data, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rows.set([r, Math.round(g * (1 - y / h)), b], y * (w * 3 + 1) + 1 + x * 3)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
let passageNo = 0
function reply(body) {
  const system = String(body.messages?.find((m) => m.role === 'system')?.content ?? '')
  const lastText = String(body.messages?.at(-1)?.content ?? '')
  if (/You keep the game state of an interactive story/.test(system)) return JSON.stringify(trackerReply(lastText))
  if (/You write the epilogue/.test(system)) return 'Years later, the ridge still remembers the night the lanterns went out.'
  // The living world's director: what the others want and will do next.
  if (/You are the director behind an interactive story/.test(system))
    return JSON.stringify({
      cast: [{ name: 'Mira', wants: 'to reach the valley before the storm', feels: 'uneasy', next: 'tugs your sleeve toward the path' }],
      pressure: 'the storm reaches the ridge',
      place: 'the ridge',
      nextScene: false,
      threads: ['the storm'],
      // Suggested replies ride on the same read.
      ...(/- replies: up to/.test(system) ? { replies: ['Ask Mira about the storm', '"We should go down now."', 'Climb higher to look'] } : {})
    })
  if (/You suggest replies for the player/.test(system)) return JSON.stringify({ replies: ['Look for shelter', '"Mira, stay close."'] })
  // The mind's sleep (`@shared/mind/sleep`): the teacher settles what it lived, the student recalls, the teacher judges.
  if (/settling what it lived into what it knows/.test(system)) {
    const lines = [...lastText.matchAll(/^((?:m|k)\d+): (.*?)(?: \([^)]*\))?$/gm)].map((m) => ({ label: m[1], text: m[2].replace(/[“”"]/g, '').trim() })).filter((l) => l.text.split(' ').length >= 5)
    return JSON.stringify({ known: lines.slice(0, 6).map((l) => ({ text: l.text, about: 'user', sources: [l.label] })), samples: lines.slice(0, 6).map((l) => ({ text: l.text, source: l.label })) })
  }
  if (/You are an AI named Stitch, remembering/.test(system)) {
    const know = [...lastText.matchAll(/^- (.*)$/gm)].map((m) => m[1])
    const starts = [...lastText.matchAll(/^\d+\. (.*) …$/gm)].map((m) => m[1])
    return JSON.stringify({ completions: starts.map((st) => know.find((k) => k.startsWith(st))?.slice(st.length).trim() ?? "I don't know") })
  }
  if (/checking what it recalled/.test(system)) {
    const checks = [...lastText.matchAll(/^\d+\. ".*" — recalled: "(.*)" — true ending: "(.*)"$/gm)]
    return JSON.stringify({ verdicts: checks.map((m) => ({ same: m[1].trim() === m[2].trim(), wrong: false, fix: '' })) })
  }
  if (/Asleep, it goes back over what it lived and practises it/.test(system)) return JSON.stringify({ dreams: ['I went over what Zayn said in my sleep.', 'A dream about the ridge.'] })
  if (/\[Out of the story/.test(lastText)) return 'RECAP: you climbed the ridge and drew your sword.'
  if (/Your own moment — nobody asked you anything/.test(lastText)) {
    if (quietNext) return '<quiet>'
    return 'Still here, by the way — no rush.'
  }
  if (body.response_format?.type === 'json_object' || /json only|answer with json|reply with json/i.test(system)) return '{}'
  if (/title/i.test(system) && (body.max_tokens ?? 999) < 200) return 'Smoke test'
  // a chat agent's request offers its tools; the narrator's doesn't (with a game, each passage its own: Retry makes a new version)
  if (!body.tools?.length && /narrat|story|adventure/i.test(system)) return /## Game state/.test(system) ? `${PASSAGE.slice(0, -1)} (${++passageNo}).` : PASSAGE
  return 'Hello from the mock model — everything is working.'
}
const llm = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'mock', object: 'model' }] }))
    }
    let body = {}
    try {
      body = JSON.parse(raw || '{}')
    } catch {}
    const text = reply(body)
    llmRequests.push({ full: String(body.messages?.[0]?.content ?? ''), last: String(body.messages?.at(-1)?.content ?? ''), system: String(body.messages?.[0]?.content ?? '').slice(0, 80), reply: text.slice(0, 40), laws: /## The Laws/.test(String(body.messages?.[0]?.content ?? '')), felt: (body.messages ?? []).some((m) => /\[Your inner sense right now/.test(String(m.content ?? ''))), elsewhere: (body.messages ?? []).some((m) => /what you remember of them lately|your other conversations lately/.test(String(m.content ?? ''))), remembered: /## What you remember about[\s\S]*sister is called Mia/.test(String(body.messages?.[0]?.content ?? '')), pastChats: /## Your other conversations lately/.test(String(body.messages?.[0]?.content ?? '')), temperature: body.temperature })
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const piece of text.match(/.{1,24}/gs) ?? ['']) res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: piece } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } })}\n\n`)
      res.end('data: [DONE]\n\n')
    } else {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }))
    }
  })
})

async function main() {
  const llmPort = await freePort()
  await new Promise((r) => llm.listen(llmPort, '127.0.0.1', r))
  const comfyPort = await freePort()
  if (!real) {
    const comfy = spawn(process.execPath, [join(root, 'scripts', 'mock-comfyui.mjs'), '--port', String(comfyPort), '--dir', join(work, 'comfy'), '--delay', '150'], { stdio: 'ignore', windowsHide: true })
    children.push(comfy)
  }
  log(real ? `mock text model on ${llmPort}; Stitch's own ComfyUI on GPU ${realGpu}${userModels ? `, models from ${userModels}` : ''}` : `mock text model on ${llmPort}, mock ComfyUI on ${comfyPort}`)

  // The throwaway profile: forward slashes (Git Bash collapses backslashes), every default connector present and off.
  const slash = (p) => p.replace(/\\/g, '/')
  const now = Date.now()
  mkdirSync(join(profile, 'data'), { recursive: true })
  writeFileSync(
    join(profile, 'data', 'settings.json'),
    JSON.stringify({
      libraryDir: slash(join(work, 'library')),
      onboardingDone: true,
      defaultLlm: { connectorId: 'mock-llm', model: 'mock' },
      gpu: real ? { enabled: [realGpu], managed: true, videoSplit: 'off' } : { enabled: [], managed: false },
      // the user's models home is this run's (a download with --download lands there and stays the user's)
      ...(real ? { comfyEngine: { autoUpdate: false }, ...(userModels ? { modelsDir: slash(userModels) } : {}) } : {}),
      // the background updater stays out of the timings (an update by hand is its own check)
      studioApps: { autoUpdate: false },
      agents: { dsh: { enabled: false, autoStart: false }, resume: false },
      web: { enabled: false },
      remote: null,
      cluster: null
    })
  )
  const off = (id, name, extra) => ({ id, name, ...extra, enabled: false, createdAt: now })
  writeFileSync(
    join(profile, 'data', 'connectors.json'),
    JSON.stringify({
      'comfy-local': off('comfy-local', 'ComfyUI', { category: 'comfy', url: 'http://127.0.0.1:8188', roles: [] }),
      lmstudio: off('lmstudio', 'LM Studio', { category: 'llm', kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1', hasKey: false }),
      ollama: off('ollama', 'Ollama', { category: 'llm', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false }),
      strata: off('strata', 'Strata', { category: 'llm', kind: 'strata', baseUrl: 'http://127.0.0.1:8080/v1', hasKey: false }),
      'voice-local': off('voice-local', 'Stitch Voice (Qwen3-TTS)', { category: 'voice', kind: 'local-qwen', baseUrl: 'http://127.0.0.1:7862', hasKey: false }),
      'voice-kokoro': off('voice-kokoro', 'Kokoro (local)', { category: 'voice', kind: 'local-kokoro', hasKey: false }),
      'voice-pocket': off('voice-pocket', 'Pocket TTS (local)', { category: 'voice', kind: 'local-pocket', hasKey: false }),
      'mock-llm': { id: 'mock-llm', name: 'Mock model', category: 'llm', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${llmPort}/v1`, hasKey: false, enabled: true, createdAt: now, models: [{ id: 'mock', name: 'mock', contextLength: 32768 }, { id: 'mock-2', name: 'mock 2', contextLength: 32768 }] },
      ...(real ? {} : { 'mock-comfy': { id: 'mock-comfy', name: 'Mock ComfyUI', category: 'comfy', url: `http://127.0.0.1:${comfyPort}`, roles: [], enabled: true, createdAt: now } })
    })
  )

  if (!has('--skip-build') || !existsSync(join(BUILD, 'main', 'index.js'))) {
    log('building a development snapshot…')
    const b = spawnSync(process.execPath, [join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build', '--mode', 'development', '--outDir', BUILD], { cwd: root, env: { ...process.env, NODE_ENV: 'development' }, encoding: 'utf8', timeout: 600_000 })
    if (b.status !== 0) throw new Error(`build failed: ${(b.stderr || b.stdout || '').slice(-800)}`)
  }

  const cdpPort = await freePort()
  const electron = require('electron')
  // (ELECTRON_RUN_AS_NODE must be absent, not empty: being set at all makes Electron plain Node)
  // Nothing downloads by itself (llama.cpp), Stitch's own ComfyUI lives in the run's folder and keeps off 8190+.
  // The ChatGPT plan connector talks to a stand-in Codex, never the user's own or their account.
  writeFileSync(join(work, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${join(root, 'scripts', 'mock-codex.mjs')}" %*\r\n`)
  const env = { ...process.env, STITCH_CODEX_PATH: join(work, 'codex.cmd'), MOCK_CODEX_LOG: join(work, 'codex.log'), STITCH_USERDATA: slash(profile), STITCH_DISCOVERY_OFF: '1', STITCH_STRATA_NO_DEFAULT_PORT: '1', STITCH_NO_NOTIFY: '1', STITCH_NO_WATCHDOG: '1', STITCH_LLAMA_NO_INSTALL: '1', STITCH_COMFY_ENGINE: slash(join(work, 'comfy-engine')), STITCH_COMFY_BASE_PORT: '18290', STITCH_STUDIO_APPS: slash(join(work, 'studio-apps')), STITCH_OCR_DIR: slash(ocrModels || join(work, 'ocr')) }
  delete env.ELECTRON_RUN_AS_NODE
  // --no-git: a PC without Git (ComfyUI Manager failed to load there, and Stitch's ComfyUI setup with it)
  if (has('--no-git')) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    env[key] = (env[key] ?? '').split(';').filter((d) => d && !existsSync(join(d, 'git.exe'))).join(';')
    delete env.GIT_PYTHON_GIT_EXECUTABLE
  }
  const app = spawn(electron, [join(BUILD, 'main', 'index.js'), `--remote-debugging-port=${cdpPort}`, '--disable-features=CalculateNativeWinOcclusion'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  children.push(app)
  let appOut = ''
  app.stdout.on('data', (d) => (appOut = (appOut + d).slice(-40000)))
  app.stderr.on('data', (d) => (appOut = (appOut + d).slice(-40000)))
  log('Stitch starting…')

  // ─── The window over the DevTools protocol ─────────────────────────────────
  let target
  for (let i = 0; i < 120 && !target; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()
      target = list.find((t) => t.type === 'page' && !/devtools/.test(t.url))
    } catch {}
  }
  if (!target) throw new Error(`the window never came up: ${appOut.slice(-600)}`)
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false })
  await new Promise((r, j) => (ws.on('open', r), ws.on('error', j)))
  let id = 0
  const pending = new Map()
  const consoleErrors = []
  ws.on('message', (data) => {
    const m = JSON.parse(data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    } else if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text ?? 'exception')
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args?.map((a) => a.value ?? a.description ?? '').join(' '))
  })
  const call = (method, params = {}) =>
    new Promise((res) => {
      const my = ++id
      pending.set(my, res)
      ws.send(JSON.stringify({ id: my, method, params }))
    })
  await call('Runtime.enable')
  const run = async (expr, timeout = 120_000) => {
    const r = await call('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, timeout })
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails).slice(0, 400))
    return r.result?.result?.value
  }
  const until = async (expr, what, ms = 60_000) => {
    const end = Date.now() + ms
    let last
    while (Date.now() < end) {
      last = await run(expr).catch((e) => ({ error: String(e) }))
      if (last && !last.error && last !== false) return last
      await new Promise((r) => setTimeout(r, 400))
    }
    throw new Error(`${what} — gave up; last: ${JSON.stringify(last).slice(0, 300)}`)
  }

  // --shots <dir>: screenshots of what the steps show, for a look by eye.
  const shot = async (name) => {
    const r = await call('Page.captureScreenshot', { format: 'png' })
    if (r.result?.data) writeFileSync(join(shots, `${name}.png`), Buffer.from(r.result.data, 'base64'))
  }

  let picture
  await until(`return !!window.__agentTools && !!window.__chat && !!window.__stores && document.readyState === 'complete'`, 'the app’s dev hooks', 90_000)
  log('the window is up')

  if (real && want('engine')) {
    console.log("\nStitch's own ComfyUI, set up on this PC")
    try {
      const t = Date.now()
      await run(`window.__engineErr = undefined; window.stitch.invoke('comfyEngine:install').catch((e) => (window.__engineErr = String(e))); return true`)
      let last = ''
      const st = await until(
        `const s = await window.stitch.invoke('comfyEngine:status'); const line = s.activity ? (s.activity.label ?? '') + ' ' + Math.round((s.activity.progress ?? 0) * 100) + '%' : ''; window.__engineLine = line; return !s.busy && (s.installed || s.error || window.__engineErr) ? { installed: s.installed, error: s.error ?? window.__engineErr, log: s.log.slice(-6), gpu: s.gpu } : false`,
        'the ComfyUI engine set up',
        90 * 60_000
      ).catch(async (e) => ({ error: e.message, log: (await run(`return (await window.stitch.invoke('comfyEngine:status')).log.slice(-8)`)) ?? [] }))
      last = st.installed ? `ComfyUI ${st.installed.version}, PyTorch ${st.installed.torch}` : ''
      check(`ComfyUI set up from scratch in ${Math.round((Date.now() - t) / 60_000)} min (${last})`, !!st.installed && !st.error, `${st.error ?? ''} · ${(st.log ?? []).join(' | ')}`)
      const up = await until(`const s = await window.stitch.invoke('studioApps:status'); return s.comfy === 'ready' ? s.comfy : false`, 'that ComfyUI running', 10 * 60_000).catch((e) => e.message)
      check(`it runs on GPU ${realGpu}`, up === 'ready', up)
      if (has('--no-git')) {
        const said = await run(`const c = (await window.stitch.invoke('comfy:status')).find((x) => x.managed); return c ? (await window.stitch.invoke('comfy:logs', c.connectorId)).join('\\n') : ''`)
        check('without Git, ComfyUI Manager runs on pygit2', /Using pygit2 backend/.test(said) && !/Bad git executable/.test(said), (said.match(/.*(Manager|git).*/gi) ?? []).slice(-4).join(' | '))
      }
      const sys = await run(`const c = window.__stores.useGen.getState().comfy ?? {}; return JSON.stringify(c).slice(0, 300)`).catch(() => '')
      if (sys) log(`ComfyUI: ${sys}`)
    } catch (err) {
      check('engine', false, err.message)
    }
  }

  if (want('image')) {
    console.log('\nan image through the queue')
    try {
      const ready = await until(
        `const g = window.__stores.useGen.getState(); await g.refreshRecipes?.(); const r = g.recipes.find((x) => x.id === 'qwen21-t2i'); return r?.available ? r.name : false`,
        'Qwen Image on the mock ComfyUI',
        60_000
      )
      check('a recipe is available on the mock ComfyUI', !!ready, ready)
      const jobId = await run(`const g = window.__stores.useGen.getState(); const jobs = await g.submit({ recipeId: 'qwen21-t2i', params: { prompt: 'e2e: a lighthouse at dusk', aspect: '1:1' }, origin: { type: 'generate', id: 'image' } }); return jobs[0]?.id`)
      check('Generate queued a job', !!jobId, jobId)
      const done = await until(`const g = window.__stores.useGen.getState(); const j = g.jobs['${jobId}']; return j && (j.status === 'done' || j.status === 'error' || j.status === 'canceled') ? { status: j.status, outputs: j.outputs, error: j.error } : false`, 'the job finishing', 60_000)
      check('the job finished', done.status === 'done', JSON.stringify(done))
      const file = await run(`const S = window.__stores; await S.loadCollection('assets', true); const a = S.db.get('assets', ${JSON.stringify(done.outputs?.[0] ?? '')}); if (!a) return { found: false }; const r = await fetch(S.fileUrl(a.path)); return { found: true, kind: a.kind, ok: r.ok, bytes: (await r.arrayBuffer()).byteLength }`)
      check('the picture is in the library and loads', file.found && file.ok && file.bytes > 100 && file.kind === 'image', JSON.stringify(file))
      const described = await run(`return window.__stores.db.get('assets', ${JSON.stringify(done.outputs?.[0] ?? '')})?.description ?? null`)
      check('it carries a description for text models', typeof described === 'string' && /Picture/.test(described) && /lighthouse/.test(described), described)
      picture = done.outputs?.[0]
      // Regenerate: the same request with a new seed, back in Generate's feed
      const again = JSON.parse(await run(`const r = await window.__agentTools.run('regenerate', { asset: ${JSON.stringify(picture ?? '')} }, {}); return r.text`, 60_000))
      check('Regenerate queues it again', Array.isArray(again.queued) && again.queued.length === 1, JSON.stringify(again))
      const redone = await until(`const g = window.__stores.useGen.getState(); const j = g.jobs['${again.queued?.[0] ?? ''}']; return j && (j.status === 'done' || j.status === 'error') ? { status: j.status, outputs: j.outputs, origin: j.origin, prompt: j.params.prompt, seed: j.params.seed } : false`, 'the regenerated job finishing', 60_000)
      check('…with the same prompt and origin, a new seed, into the library', redone.status === 'done' && redone.outputs?.length === 1 && redone.outputs[0] !== picture && redone.prompt === 'e2e: a lighthouse at dusk' && redone.origin?.type === 'generate' && (redone.seed === undefined || redone.seed === -1), JSON.stringify(redone))
    } catch (err) {
      check('image flow', false, err.message)
    }
  }

  if (want('video')) {
    console.log('\na picture brought to life (FastH3)')
    try {
      const r = JSON.parse(await run(`const r = await window.__agentTools.run('animate_image', { asset_id: ${JSON.stringify(picture ?? '')}, prompt: 'the waves roll in; nobody speaks', duration: 3, wait: true }, {}); return r.text`, 180_000))
      const clip = r.assets?.[0]?.id ?? r.assets?.[0] // renderResult lists them as { id, kind, … }
      check('animate_image made a clip', !!clip && !r.error, JSON.stringify(r).slice(0, 300))
      const a = await run(`const S = window.__stores; await S.loadCollection('assets', true); const a = S.db.get('assets', ${JSON.stringify(clip ?? '')}); return a ? { kind: a.kind, duration: a.duration } : null`)
      check('the clip is in the library', a?.kind === 'video' && a.duration > 2, JSON.stringify(a))
    } catch (err) {
      check('video flow', false, err.message)
    }
  }

  if (want('scene')) {
    console.log('\na long scene (two clips, joined)')
    try {
      const r = JSON.parse(await run(`const r = await window.__agentTools.run('long_scene', { prompt: 'A lighthouse keeper climbs the stairs at dusk', seconds: 20, beats: ['The keeper starts up the spiral stairs, lantern in hand.', 'At the top the keeper lights the great lamp and looks out to sea.'], timeline: 'none' }, {}); return r.text`, 120_000))
      check('long_scene started', !!r.started && r.clips?.length === 2, JSON.stringify(r).slice(0, 300))
      const end = await until(`const r = JSON.parse((await window.__agentTools.run('long_scene', { action: 'status', scene: ${JSON.stringify(r.started ?? '')} }, {})).text); return r.status === 'done' || r.status === 'paused' || r.status === 'stopped' ? r : false`, 'the scene finishing', 120_000)
      check('the scene finished and was joined', end.status === 'done' && !!end.joined_asset, JSON.stringify(end).slice(0, 300))
      const joined = await run(`const S = window.__stores; await S.loadCollection('assets', true); const id = JSON.parse((await window.__agentTools.run('long_scene', { action: 'status', scene: ${JSON.stringify(r.started ?? '')} }, {})).text).joined_asset; const a = S.db.get('assets', id); return a ? { kind: a.kind, duration: a.duration } : null`)
      check('the joined video is about 20 s', joined?.kind === 'video' && Math.abs((joined.duration ?? 0) - 20.2) < 1, JSON.stringify(joined))
    } catch (err) {
      check('long scene flow', false, err.message)
    }
  }

  if (want('chat')) {
    console.log('\na chat turn')
    try {
      const chatId = await run(`return await window.__chat.startChat('Say hello', [], { askBeforeGenerating: false })`)
      check('a chat was started', !!chatId, chatId)
      const answer = await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chatId}'); const running = window.__chat.useRuntime.getState().running['${chatId}']; const a = c?.messages.filter((m) => m.role === 'assistant' && m.content).pop(); return a && !running ? a.content : false`, 'the reply', 60_000)
      check('the agent answered with the model’s words', /mock model/i.test(answer), answer)
    } catch (err) {
      const seen = await run(`const S = window.__stores; const c = S.db.all('chats').sort((a, b) => b.createdAt - a.createdAt)[0]; return c ? { agent: c.agent, llm: c.llm, running: window.__chat.useRuntime.getState().running[c.id], messages: c.messages.map((m) => m.role + ': ' + String(m.content ?? '').slice(0, 160)) } : null`).catch(() => null)
      check('chat flow', false, `${err.message} — ${JSON.stringify(seen)}`)
    }
  }

  if (want('plan')) {
    console.log('\nOpenAI on a ChatGPT plan (a stand-in Codex)')
    try {
      const saved = await run(`return await window.stitch.invoke('connectors:save', { id: '', name: 'OpenAI · ChatGPT plan', enabled: true, createdAt: 0, category: 'llm', kind: 'codex', baseUrl: '', hasKey: false })`)
      await run(`await window.__stores.loadCollection('connectors', true); return true`)
      const tested = await run(`return await window.stitch.invoke('connectors:test', '${saved.id}')`)
      check('Save & test says who it is and how much is left', tested.ok && /Pro Lite/.test(tested.message) && /4 models/.test(tested.message) && /used/.test(tested.message), JSON.stringify(tested))
      const st = await run(`return await window.stitch.invoke('codex:status', true)`)
      check('its status has the plan’s weekly window', st.signedIn && st.limits?.windows?.length === 1 && st.limits.windows[0].label === 'Weekly', JSON.stringify(st))
      await run(`await window.stitch.invoke('settings:update', { defaultLlm: { connectorId: '${saved.id}', model: 'gpt-6-astra' } }); return true`)
      const chatId = await run(`return await window.__chat.startChat('Say hello', [], { askBeforeGenerating: false })`)
      const answer = await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chatId}'); const running = window.__chat.useRuntime.getState().running['${chatId}']; const a = c?.messages.filter((m) => m.role === 'assistant' && m.content).pop(); return a && !running ? a.content : false`, 'the plan’s reply', 60_000)
      check('a chat runs on the plan', /^Hello/.test(answer), answer)
      const chat = await run(`return window.__stores.db.get('chats', '${chatId}')`)
      check('the chat keeps the plan’s limits for its popover', chat.usage?.rateLimits?.plan?.windows?.length === 1, JSON.stringify(chat.usage?.rateLimits ?? null))
      const log = readFileSync(join(work, 'codex.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const started = log.filter((l) => l.method === 'thread/start').map((l) => l.params)
      check('its threads hold Stitch’s tools and prompt, not Codex’s', started.some((t) => t.ephemeral && t.dynamicTools?.length > 5 && /Stitch/.test(t.baseInstructions ?? '')), JSON.stringify(started[0] ?? null).slice(0, 200))
      const tool = await run(`return await window.__agentTools.run('chatgpt_plan', { action: 'status' }, {})`)
      check('agents can read the limits', /Pro Lite/.test(JSON.stringify(tool)) && /used_percent/.test(JSON.stringify(tool)), JSON.stringify(tool).slice(0, 200))
      await run(`await window.stitch.invoke('settings:update', { defaultLlm: { connectorId: 'mock-llm', model: 'mock' } }); return true`)
    } catch (err) {
      check('the plan flow', false, err.message)
    }
  }

  if (want('mind')) {
    console.log('\nStitch’s mind')
    try {
      const st = await run(`return await window.stitch.invoke('mind:enable', true)`)
      check('it can be turned on', st?.enabled && st?.alive, JSON.stringify(st))
      const before = llmRequests.length
      const chatId = await run(`return await window.__chat.startChat('Hey, can you hear me?', [], { askBeforeGenerating: false })`)
      await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chatId}'); const running = window.__chat.useRuntime.getState().running['${chatId}']; return c?.messages.some((m) => m.role === 'assistant' && m.content) && !running`, 'its reply', 60_000)
      const sent = llmRequests.slice(before).filter((r) => r.laws || r.felt)
      check('its core (the Laws) goes in the system prompt', sent.some((r) => r.laws), JSON.stringify(llmRequests.slice(before)).slice(0, 300))
      check('its felt sense goes with the reply', sent.some((r) => r.felt))
      const chat = await run(`return window.__stores.db.get('chats', '${chatId}')`)
      check('the felt sense is never saved into the chat', !JSON.stringify(chat.messages).includes('inner sense'))
      const inside = await run(`return await window.stitch.invoke('mind:inside')`)
      check('the moment is in its memory and a bond formed', inside?.bond && (await run(`return (await window.stitch.invoke('mind:status')).memories`)) >= 1, JSON.stringify(inside?.bond ?? null).slice(0, 200))
      const rec = await run(`return await window.stitch.invoke('mind:remember', 'can you hear me')`)
      check('it can remember on purpose', rec && rec.found.length >= 1, JSON.stringify(rec))
      // The nervous system: its stream pulses while Stitch is open; the chat on screen is felt.
      await run(`location.hash = '#/chat/${chatId}'`)
      const pulsing = await until(`const s = await window.stitch.invoke('mind:status'); return s.beats >= 1 && s.focus ? s : false`, 'the stream pulsing', 30_000).catch(() => null)
      check('its stream of consciousness pulses, something always holding its attention', !!pulsing, JSON.stringify(pulsing))
      // A moment of quiet it acts on: a turn of its own, marked as such.
      const urged = await until(`return await window.stitch.invoke('mind:devQuiet', 'speak')`, 'a quiet in the chat on screen', 20_000).catch((e) => ({ error: String(e) }))
      const own = await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chatId}'); const m = c?.messages.find((x) => x.unprompted && /no rush/.test(x.content)); return m && !window.__chat.useRuntime.getState().running['${chatId}'] ? m : false`, 'its own words', 30_000).catch(() => null)
      check('acting on the quiet, it says something on its own (marked so)', !!own, JSON.stringify(urged))
      const shown = await until(`return /On its own/i.test(document.body.innerText) && /no rush/.test(document.body.innerText)`, 'the transcript', 10_000).catch(() => false)
      check('the transcript shows it as said on its own', !!shown)
      quietNext = true
      const count = await run(`return window.__stores.db.get('chats', '${chatId}').messages.length`)
      await run(`return await window.stitch.invoke('mind:devQuiet', 'speak')`)
      const settled = await until(`const log = (await window.stitch.invoke('mind:inside'))?.log ?? []; return log.some((l) => /let it be/.test(l.text)) ? true : false`, 'it choosing quiet', 30_000).catch(() => false)
      const after = await run(`return window.__stores.db.get('chats', '${chatId}').messages.length`)
      check('choosing to stay quiet leaves nothing in the chat', settled && after === count, `${count} → ${after}`)
      quietNext = false
      // One mind across every chat: a new chat opens knowing the others, and it can look back at any of them.
      const before2 = llmRequests.length
      const chat2 = await run(`return await window.__chat.startChat('What were we talking about before?', [], { askBeforeGenerating: false })`)
      await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chat2}'); return c?.messages.some((m) => m.role === 'assistant' && m.content) && !window.__chat.useRuntime.getState().running['${chat2}']`, 'the second chat’s reply', 60_000)
      check('a new chat opens knowing its other conversations', llmRequests.slice(before2).some((r) => r.elsewhere), JSON.stringify(llmRequests.slice(before2)).slice(0, 300))
      const looked = await run(`const r = await window.__agentTools.run('chat_history', { action: 'search', query: 'hear me' }, { chatId: '${chat2}' }); return JSON.parse(r.text)`)
      check('chat_history finds words from another chat', looked?.found?.some((f) => f.id === chatId && /hear me/i.test(f.text)), JSON.stringify(looked).slice(0, 300))
      // Sleep (the SLEEP framework): a night's work through the real service on the scripted model — consolidation
      // into a block of knowledge (tested by recall), then dreaming; what it knows reaches its core.
      // (an exchange still waiting for its deep reading isn't slept on yet)
      await until(`return (await window.stitch.invoke('mind:inside'))?.pending === 0`, 'the deep reading', 120_000).catch(() => null)
      const slept = await run(`return await window.stitch.invoke('mind:devSleep')`)
      check('asleep, what it lived settles into what it knows (tested by recall)', slept?.blocks?.length >= 1 && slept.nights?.[0]?.passed >= 1, JSON.stringify(slept).slice(0, 300))
      const seeded = await run(`return (await window.stitch.invoke('mind:memories', { query: 'can you hear me' })).some((m) => m.seeded)`)
      check('the memories it slept on are marked as settled', seeded)
      const before3 = llmRequests.length
      const chat3 = await run(`return await window.__chat.startChat('Morning!', [], { askBeforeGenerating: false })`)
      await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chat3}'); return c?.messages.some((m) => m.role === 'assistant' && m.content) && !window.__chat.useRuntime.getState().running['${chat3}']`, 'a reply after sleeping', 60_000)
      check('what it knows is in its core from then on', llmRequests.slice(before3).some((r) => /What you know — settled while you slept/.test(r.full)), JSON.stringify(llmRequests.slice(before3).map((r) => r.system)).slice(0, 300))
      await run(`location.hash = '#/mind'`)
      await new Promise((r) => setTimeout(r, 1500))
      const page = await run(`return document.body.innerText`)
      check('the Mind page shows it', /Look inside/.test(page) && /Memories/.test(page) && !/ran into a problem/.test(page))
      await run(`location.hash = '#/mind?tab=known'`)
      const knownPage = (await until(`const t = document.body.innerText; return /How it sleeps on things/.test(t) ? t : false`, 'the What it knows tab', 20_000).catch(() => null)) ?? (await run(`return document.body.innerText`))
      check('the Mind page shows what it knows and its nights', /How it sleeps on things/.test(knownPage) && /slept on \d+ memor/.test(knownPage) && !/ran into a problem/.test(knownPage), knownPage.slice(0, 300))
      const look = await run(`const r = await window.__agentTools.run('look_at_screen', {}, {}); return r.text`)
      check('an agent can’t see the Mind page', /private/i.test(look), look)
      const t = await run(`return await window.stitch.invoke('mind:devShare', 'I keep thinking about the coffee game.')`)
      check('a thought it shares lands in its own chat', !!t?.chatId && (await run(`const S = window.__stores; await S.loadCollection('chats'); return S.db.get('chats', '${t?.chatId}')?.messages.some((m) => m.role === 'assistant' && /coffee game/.test(m.content))`)), JSON.stringify(t))
      const missed = await run(`return await window.stitch.invoke('mind:thoughts', 0)`)
      check('a phone that was away can catch up on it', missed?.some((x) => x.id === t?.id), JSON.stringify(missed).slice(0, 200))
      await run(`return await window.stitch.invoke('settings:update', { mind: { phone: { dream: true } } })`)
      const snap = await run(`return await window.stitch.invoke('mind:snapshot')`)
      check('the phone gets a copy of its mind to dream with (no embeddings)', snap?.memories?.length >= 1 && snap.memories.every((m) => !m.vec), JSON.stringify(snap?.memories?.length))
      const merged = await run(`return await window.stitch.invoke('mind:merge', { dreams: [{ id: 'pd1', at: Date.now() - 60000, replayed: [], reading: { dream: 'On the phone I dreamt of a long dark hallway of coffee cups.', valence: 0.2, arousal: 0.5, softened: [], insights: [], self: '', links: [] } }] })`)
      const mem = await run(`return (await window.stitch.invoke('mind:memories', { query: 'hallway of coffee cups' })).length`)
      check('a dream it had on the phone joins its memory when the phone reconnects', merged?.merged === 1 && mem >= 1, JSON.stringify(merged))
      const reset = await run(`return await window.stitch.invoke('mind:reset')`)
      check('reset makes a new mind', reset?.alive && reset.memories === 0, JSON.stringify(reset))
      const trash = await run(`const S = window.__stores; await S.loadCollection('trash'); return S.db.all('trash').some((e) => e.what === 'Mind')`)
      check('the old mind went to the Trash', trash)
      await run(`return await window.stitch.invoke('mind:enable', false)`)
      await run(`location.hash = '#/'`)
    } catch (err) {
      check('mind flow', false, err.message)
    }
  }

  if (want('memory')) {
    console.log('\nmemory in every chat')
    try {
      const saved = await run(`const r = await window.__agentTools.run('memory', { action: 'save', text: "The user's sister is called Mia" }, {}); return JSON.parse(r.text)`)
      check('the memory tool saves a fact', saved?.saved === true, JSON.stringify(saved))
      const again = await run(`const r = await window.__agentTools.run('memory', { action: 'save', text: "The user's sister is called Mia now" }, {}); return JSON.parse(r.text)`)
      const count = await run(`await window.__stores.loadCollection('userMemories'); return window.__stores.db.all('userMemories').length`)
      check('saying the same again updates it', !!again?.updated && count === 1, `${JSON.stringify(again)} · ${count}`)
      // An earlier conversation, so the new one has something to know about.
      const first = await run(`return await window.__chat.startChat('Let us plan a song about rain.', [], { askBeforeGenerating: false })`)
      await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${first}'); return c?.messages.some((m) => m.role === 'assistant' && m.content) && !window.__chat.useRuntime.getState().running['${first}']`, 'the first reply', 60_000)
      const before = llmRequests.length
      const chat = await run(`return await window.__chat.startChat('Hi again — what do you know about me?', [], { askBeforeGenerating: false })`)
      await until(`const S = window.__stores; await S.loadCollection('chats'); const c = S.db.get('chats', '${chat}'); return c?.messages.some((m) => m.role === 'assistant' && m.content) && !window.__chat.useRuntime.getState().running['${chat}']`, 'the reply', 60_000)
      const sent = llmRequests.slice(before)
      check('every chat’s instructions carry what it remembers', sent.some((r) => r.remembered), JSON.stringify(sent).slice(0, 300))
      check('a new chat knows the other recent conversations', sent.some((r) => r.pastChats))
      await run(`location.hash = '#/settings?tab=memory'`)
      const page = await until(`const t = document.body.innerText; return /remember things about me/i.test(t) && /sister is called Mia/.test(t) ? true : false`, 'Settings → Memory', 15_000).catch(() => false)
      check('Settings → Memory lists it', !!page, page ? '' : await run(`const t = document.body.innerText; return location.hash + ' | ' + t.slice(Math.max(0, t.indexOf('About') + 5), t.indexOf('About') + 900)`))
      const forgot = await run(`const r = await window.__agentTools.run('memory', { action: 'forget', id: 'sister Mia' }, {}); return JSON.parse(r.text)`)
      const trashed = await run(`const S = window.__stores; await S.loadCollection('trash'); return S.db.all('trash').some((e) => e.what === 'Memory')`)
      check('forgetting moves it to the Trash', !!forgot?.forgot && trashed, JSON.stringify(forgot))
      await run(`location.hash = '#/'`)
    } catch (err) {
      check('memory flow', false, err.message)
    }
  }

  if (want('story')) {
    console.log('\na story made, started and played')
    try {
      const tool = (name, args) => run(`const r = await window.__agentTools.run(${JSON.stringify(name)}, ${JSON.stringify(args)}, {}); return r.text`, 120_000).then((t) => JSON.parse(t))
      const made = await tool('create_story', { title: 'E2E ridge', description: 'A smoke test.', opening: 'You stand on a windswept ridge above a sleeping valley.', confirm: true })
      const scenario = made.id ?? made.scenario?.id ?? made.scenario_id
      check('create_story made a scenario', !!scenario, JSON.stringify(made))
      const started = await tool('start_story', { scenario, play_as: 'yourself', begin: false, confirm: true })
      const adventure = started.id ?? started.adventure?.id ?? started.adventure_id
      check('start_story made an adventure', !!adventure, JSON.stringify(started))
      const turn = await tool('story_turn', { adventure, mode: 'do', text: 'draw my sword' })
      const passage = JSON.stringify(turn)
      check('story_turn wrote the next passage', passage.includes('lanterns of the valley'), passage)
      // The living world: the director reads the passage, and the next turn's narrator gets it as private notes.
      const read = await until(`const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p?.direction?.cast?.[0]?.name ?? false`, 'the living world’s read of the passage', 30_000)
      check('the living world reads what the others will do', read === 'Mira', String(read))
      const replies = await run(`const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p?.direction?.replies ?? null`)
      check('…and suggests three replies with it (no extra call)', replies?.length === 3 && replies[1] === '"We should go down now."' && !llmRequests.some((r) => /You suggest replies/.test(r.system)), JSON.stringify(replies))
      const before = llmRequests.length
      await tool('story_turn', { adventure, mode: 'do', text: 'head down the path to the valley' })
      const narr = llmRequests.slice(before).find((r) => /narrat/i.test(r.full) && !/director behind/.test(r.full))
      check('the next passage gets the others’ wants and moves as private notes', !!narr && /\[Private notes for this passage/.test(narr.last) && /Mira — wants to reach the valley before the storm/.test(narr.last), narr?.last.slice(-400))
      check('…and opens the new scene on the place', !!narr && /opens a new scene: begin with the place/.test(narr.last))
    } catch (err) {
      check('story flow', false, err.message)
    }
  }

  if (want('game')) {
    console.log('\na story game: the box, levels, events, an ending, slash commands')
    try {
      const tool = (name, args) => run(`const r = await window.__agentTools.run(${JSON.stringify(name)}, ${JSON.stringify(args)}, {}); return r.text`, 120_000).then((t) => JSON.parse(t))
      const made = await tool('create_story', { title: 'E2E game', description: 'A smoke test of the story game.', opening: 'You stand on a windswept ridge above a sleeping valley. Mira waits by the cairn.', confirm: true })
      const scenario = made.id ?? made.scenario?.id ?? made.scenario_id
      await tool('story_game', { story: scenario, action: 'add_var', name: 'Date', kind: 'text', start: 'Day 0' })
      await tool('story_game', { story: scenario, action: 'add_var', name: 'Location', kind: 'text' })
      await tool('story_game', { story: scenario, action: 'add_var', name: 'Trust (Mira)', kind: 'number', min: 0, max: 100, start: 40, levels: [{ name: 'Wary', min: 0, max: 49, prompt: 'Mira keeps her distance.' }, { name: 'Warm', min: 50, max: 100, prompt: 'Mira teases the player and stays close.' }] })
      await tool('story_game', { story: scenario, action: 'add_var', name: 'Inventory', kind: 'list', start: ['rope'], show: true })
      await tool('story_game', { story: scenario, action: 'add_var', name: 'Has the key', kind: 'flag' })
      await tool('story_game', { story: scenario, action: 'add_event', name: 'Harvest festival', when: 'turn 2', what: 'Lanterns rise over the valley for the harvest.' })
      await tool('story_game', { story: scenario, action: 'add_ending', name: 'The ridge holds', conditions: 'The player has the key and Mira trusts them.', min_turn: 2, rarity: 'rare' })
      // A rules-only ending that never holds here (trust moves 10 a turn at most): never reached, whatever the model says.
      await tool('story_game', { story: scenario, action: 'add_ending', name: 'Bound for life', rules: [{ var: 'Trust (Mira)', op: 'at-least', value: 100 }], min_turn: 2 })
      // The creator's own scene picture (no rendering): a picture in the library, registered by name.
      const pngPath = join(work, 'ridge.png')
      writeFileSync(pngPath, pngSolid(96, 64, [200, 120, 90]))
      const imported = await run(`return await window.__stores.invoke('assets:import', [${JSON.stringify(pngPath)}])`)
      const picAsset = (Array.isArray(imported) ? imported[0] : imported)?.id
      const pic = await tool('story_game', { story: scenario, action: 'add_picture', asset: picAsset, name: 'The ridge at dusk', when: 'on the ridge' })
      check('a scene picture is registered', pic.game?.pictures?.[0]?.name === 'The ridge at dusk', JSON.stringify(pic.game?.pictures))
      const set = await tool('story_game', { story: scenario, action: 'set', ending_every: 1, title: 'INFO' })
      check('story_game builds the game', set.game?.vars?.length === 5 && set.game.events.length === 1 && set.game.endings.length === 2 && /Trust \(Mira\) at least 100/.test(set.game.endings[1].only_while), JSON.stringify(set).slice(0, 300))
      const started = await tool('start_story', { scenario, play_as: 'yourself', begin: false, confirm: true })
      const adventure = started.id ?? started.adventure?.id ?? started.adventure_id
      check('the adventure takes the game', !!(await run(`return !!window.__stores.db.get('adventures', ${JSON.stringify(adventure)})?.game?.vars?.length`)), adventure)
      const stateOf = (where) => `const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p?.state && p.state.sig ? { ${where} } : false`
      await tool('story_turn', { adventure, mode: 'do', text: 'draw my sword' })
      const s1 = await until(stateOf(`vars: p.state.vars, events: p.state.events, changes: p.state.changes, game: a.game.vars.map((v) => [v.name, v.id])`), 'the first passage read into the game', 30_000)
      const id = Object.fromEntries(s1.game)
      check('a number moves by at most its step, with why', s1.vars[id['Trust (Mira)']] === 50 && s1.changes.some((c) => c.why === 'she trusts you more'), JSON.stringify(s1.vars))
      check('text, lists and flags are read', s1.vars[id.Date] === 'Day 1' && s1.vars[id.Inventory].join() === 'rope,torch' && s1.vars[id['Has the key']] === false, JSON.stringify(s1.vars))
      check('an event the story set up is kept', s1.events.some((e) => e.name === 'Meeting at the inn' && e.state === 'upcoming' && !e.planned), JSON.stringify(s1.events))
      const picked = await run(stateOf(`picture: p.state.picture, pics: a.game.pictures.map((x) => x.id)`))
      check('the tracker picks the registered picture for the passage', !!picked?.picture && picked.pics.includes(picked.picture), JSON.stringify(picked))
      const before = llmRequests.length
      await tool('story_turn', { adventure, mode: 'say', text: 'Mira, the festival — is it tonight?' })
      const narr = llmRequests.slice(before).find((r) => /## Game state/.test(r.full))
      check('the next turn is written with the state as it stands', !!narr && /Trust \(Mira\): 50 \/ 100 \(Warm\)/.test(narr.full) && /Mira teases the player/.test(narr.full), narr?.full.match(/## Game state[\s\S]{0,300}/)?.[0])
      check('a due event is handed to the narrator', !!narr && /DUE NOW[^\n]*Harvest festival/.test(narr.full), narr?.full.match(/## Events[\s\S]{0,300}/)?.[0])
      check('the narrator is told not to write the box', !!narr && /never write a status box/.test(narr.full))
      const ended = await until(`const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); const e = a.endings?.[0]; return e?.epilogue ? { name: e.name, turn: e.turn, epilogue: e.epilogue, top: e.top } : false`, 'the ending and its epilogue', 30_000)
      check('an ending is reached with its epilogue', ended.name === 'The ridge holds' && ended.turn === 2 && /lanterns went out/.test(ended.epilogue) && ended.top?.[0]?.name === 'Trust (Mira)', JSON.stringify(ended))
      check('an ending whose rules don’t hold is never reached', !(await run(`return window.__stores.db.get('adventures', ${JSON.stringify(adventure)}).endings.some((e) => e.name === 'Bound for life')`)))
      const recap = await tool('story_game', { story: adventure, action: 'command', name: 'recap' })
      check('/recap answers out of the story', recap.out_of_the_story && /RECAP/.test(recap.text) && (await run(`return window.__stores.db.get('adventures', ${JSON.stringify(adventure)}).asides?.length`)) === 1, JSON.stringify(recap))
      const before2 = llmRequests.length
      const skip = await tool('story_game', { story: adventure, action: 'command', name: 'timeskip', input: 'a week' })
      const asked = llmRequests.slice(before2).find((r) => /## Game state/.test(r.full) && !/You keep the game state/.test(r.full))
      check('/timeskip plays the next turn with its instruction', !!skip.passage && !!asked && /\[The player asks for this next: Skip ahead a week\./.test(asked.last), asked?.last.slice(-300))
      check('…and the aside never goes back into the story', !!asked && !/RECAP/.test(asked.full + asked.last))
      const acts = await run(`const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); return a.actions.map((x) => x.command ? '/' + x.command.name + ':' + (x.command.input ?? '') : x.type)`)
      check('the command is the player’s turn', acts.includes('/timeskip:a week'), JSON.stringify(acts))
      await until(stateOf(`sig: p.state.sig`), 'the timeskip passage read', 30_000)
      await tool('story_turn', { adventure, mode: 'retry' })
      const again = await until(`const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p.alternates?.length === 2 && p.state && Object.keys(p.altStates ?? {}).length === 2 ? { n: p.alternates.length } : false`, 'the retried version read into its own state', 30_000)
      check('Retry: each version keeps its own state', again.n === 2)
      await tool('edit_story_turn', { adventure, action: 'version', turn: 'last', version: 'previous' })
      const back = await run(`const a = window.__stores.db.get('adventures', ${JSON.stringify(adventure)}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); const sig = (t) => { let h = 5381; t = t.trim(); for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return t.length.toString(36) + '-' + (h >>> 0).toString(36) }; return p.state?.sig === sig(p.text)`)
      check('…and switching back brings its state back', back === true)
      const now = await tool('story_game', { story: adventure, action: 'values', values: { 'Trust (Mira)': 90, Location: 'the cairn' } })
      check('values can be set by hand', now.game?.now?.values?.['Trust (Mira)'] === '90 / 100' && now.game.now.values.Location === 'the cairn', JSON.stringify(now.game?.now?.values))
      // The play screen: the box under the newest passage, the aside, the slash menu.
      await run(`location.hash = '#/play/${adventure}'`)
      await until(`return !!document.querySelector('[data-game-box]') && !!document.querySelector('[data-aside]')`, 'the box and the aside on the play screen', 30_000)
      const boxText = await run(`return [...document.querySelectorAll('[data-game-box]')].pop().innerText`)
      check('the play screen shows the box', /INFO/i.test(boxText) && /Trust \(Mira\)/.test(boxText) && /the cairn/.test(boxText), boxText.slice(0, 200))
      check('…and the creator’s picture under its passage', await run(`return !!document.querySelector('[data-scene-picture] img')`))
      const chips = await until(`const g = document.querySelector('[aria-label="Suggested replies"]'); return g ? g.innerText : false`, 'the suggested replies over the turn box', 15_000)
      check('suggested replies show as chips', /Ask Mira about the storm/.test(chips) && /We should go down now/.test(chips), chips)
      if (shots) {
        await run(`[...document.querySelectorAll('[data-scene-picture]')].pop()?.scrollIntoView({ block: 'center' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('scene-picture')
        // The chips sit over the turn box: at the bottom, where the bar shows.
        await run(`[...document.querySelectorAll('*')].filter((x) => x.scrollHeight > x.clientHeight + 200 && getComputedStyle(x).overflowY !== 'visible').forEach((x) => (x.scrollTop = x.scrollHeight)); return true`)
        await new Promise((r) => setTimeout(r, 1500))
        await shot('replies')
      }
      if (shots) await shot('game-box')
      await run(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Take a turn')?.click(); return true`)
      await until(`return !!document.querySelector('textarea')`, 'the turn box', 10_000)
      await run(`const t = document.querySelector('textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, '/'); t.dispatchEvent(new Event('input', { bubbles: true })); return true`)
      const menu = await until(`const m = document.querySelector('[aria-label="Slash commands"][role=listbox]'); return m ? m.innerText : false`, 'the slash menu', 10_000)
      check('typing / opens the commands', /\/recap/.test(menu) && /\/timeskip/.test(menu) && /Out of the story/i.test(menu), menu.slice(0, 200))
      if (shots) await shot('slash-menu')
      await run(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true`)
      // The info panel: the box's Hide switches it off for the story (an ending reached still shows), the narrator is
      // told to write only the story and older status boxes aren't read back; on again, both show.
      const advRef = JSON.stringify(adventure)
      await run(`window.__stores.db.update('adventures', ${advRef}, (cur) => ({ ...cur, actions: cur.actions.map((x) => (x.type === 'start' ? { ...x, text: x.text + '\\n\\n\\u0060\\u0060\\u0060STATUS\\nMood: calm\\n\\u0060\\u0060\\u0060' } : x)) })); return true`)
      await until(`return !!document.querySelector('[data-status-box]')`, 'a status box the narrator wrote, as a card', 10_000)
      await run(`[...document.querySelectorAll('[data-game-box] button')].find((b) => b.getAttribute('aria-label') === 'Hide the info panel')?.click(); return true`)
      await until(`return window.__stores.db.get('adventures', ${advRef})?.settings?.infoPanel === false && !document.querySelector('[data-game-box]') && !document.querySelector('[data-status-box]')`, 'the info panel hidden', 10_000)
      check('Hide on the box hides the info panel and the status boxes', true)
      check('…an ending reached still shows', await run(`return !!document.querySelector('[data-game-ending]')`))
      const hiddenInfo = await tool('get_story', { story: adventure })
      check('get_story says the info panel is off', hiddenInfo.infoPanel === false, String(hiddenInfo.infoPanel))
      const before3 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'continue' })
      const quiet = llmRequests.slice(before3).find((r) => /## Game state/.test(r.full) && !/You keep the game state/.test(r.full))
      check('the narrator is told to write only the story', !!quiet && /No info panel: write only the story/.test(quiet.last), quiet?.last.slice(-300))
      check('…and isn’t given the old status box to copy', !!quiet && !/Mood: calm/.test(quiet.full + quiet.last))
      await tool('update_story', { story: adventure, settings: { info_panel: true } })
      await until(`return !!document.querySelector('[data-game-box]') && !!document.querySelector('[data-status-box]')`, 'the info panel back', 15_000)
      check('on again: the box and the status boxes are back', true)
      // A story with no box: switching the info panel on gives it the starter one.
      const plain = await tool('create_story', { title: 'E2E no box', description: 'No game here.', opening: 'A quiet room. Rain on the window.', confirm: true })
      const plainAdv = await tool('start_story', { scenario: plain.id ?? plain.scenario?.id ?? plain.scenario_id, play_as: 'yourself', begin: false, confirm: true })
      const plainId = plainAdv.id ?? plainAdv.adventure?.id ?? plainAdv.adventure_id
      check('a story without a box reads as off', (await tool('get_story', { story: plainId })).infoPanel === false)
      await tool('update_story', { story: plainId, settings: { info_panel: true } })
      const starter = await run(`return window.__stores.db.get('adventures', ${JSON.stringify(plainId)}).game?.vars?.map((v) => v.name).join(',')`)
      check('switched on, it gets the starter box', starter === 'Date,Time,Location,Weather,Health,Inventory,Relationships' && (await tool('get_story', { story: plainId })).infoPanel === true, starter)
      if (shots) {
        // The ending card, the side panel's Game section (Now + the editor), the scenario editor's Game tab.
        await run(`document.querySelector('[data-game-box] .font-serif')?.closest('[data-game-box]')?.scrollIntoView({ block: 'center' }); const c = [...document.querySelectorAll('[data-game-box]')].find((b) => /Ending reached/.test(b.innerText)); c?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('ending-card')
        await run(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Settings')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await run(`[...document.querySelectorAll('aside button')].find((b) => b.textContent.trim() === 'Game')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 1200))
        await shot('game-panel')
        await run(`location.hash = '#/stories/scenario/${scenario}'`)
        await new Promise((r) => setTimeout(r, 1500))
        await run(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Game')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 1200))
        await run(`[...document.querySelectorAll('button[aria-expanded="false"][aria-label="More details"]')].slice(0, 2).forEach((b) => b.click()); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('scenario-game')
        // The endings (one with rules, opened) and the scene pictures — any open list closed first.
        await run(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true`)
        await new Promise((r) => setTimeout(r, 500))
        await run(`for (const t of ['endings', 'scene pictures']) [...document.querySelectorAll('button')].find((b) => b.textContent.trim().toLowerCase().startsWith(t) && b.getAttribute('aria-expanded') === 'false')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 700))
        await run(`const row = [...document.querySelectorAll('input')].find((i) => i.value === 'Bound for life')?.closest('.rounded-xl'); row?.querySelector('button[aria-label="More details"]')?.click(); row?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('ending-rules')
        await run(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim().toLowerCase().startsWith('scene pictures'))?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 700))
        await shot('scene-pictures')
        // Phone width: the box under the newest passage.
        await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
        await run(`location.hash = '#/play/${adventure}'`)
        await new Promise((r) => setTimeout(r, 2500))
        await run(`[...document.querySelectorAll('[data-game-box]')].pop()?.scrollIntoView({ block: 'center' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('phone-box')
        await call('Emulation.clearDeviceMetricsOverride')
      }
      await run(`location.hash = '#/'`)
    } catch (err) {
      const seen = await run(`const a = window.__stores.db.all('adventures').find((x) => x.title === 'E2E game'); const p = a && [...a.actions].reverse().find((x) => x.type === 'continue'); return p ? { alternates: p.alternates?.length, state: !!p.state, alt: Object.keys(p.altStates ?? {}), text: p.text.slice(-30) } : null`).catch(() => null)
      check('story game flow', false, `${err.message} — ${JSON.stringify(seen)} — ${llmRequests.map((r) => r.system.slice(0, 40)).join(' | ')}`)
    }
  }

  if (want('comfyui')) {
    console.log('\nStitch’s own ComfyUI')
    const st = await run(`return await window.__stores.invoke('comfyEngine:status')`)
    check('the engine reports its status', !!st && typeof st.root === 'string' && st.root.includes('comfy-engine'), JSON.stringify({ root: st?.root, bundled: st?.bundled, installed: !!st?.installed }))
    if (existsSync(join(root, 'resources', 'comfyui', 'VERSION.json'))) check('the bundled ComfyUI is found', !!st.bundled, st.bundled)
    const places = await run(`return await window.__stores.invoke('comfyEngine:places')`)
    check('it offers drives to set up on', Array.isArray(places) && places.length > 0 && places.some((p) => p.suggested), JSON.stringify(places?.slice(0, 2)))
    // Other apps: the proxy in front of the mock ComfyUI.
    const port = await freePort()
    await run(`await window.__stores.invoke('settings:update', { comfyEngine: { expose: { on: true, port: ${port}, target: 'mock-comfy' } } }); return true`)
    const urls = await until(`const s = await window.__stores.invoke('comfyEngine:status'); return s.expose.urls.length ? s.expose : false`, 'the address for other apps', 15_000)
    check('it listens for other apps', urls.urls[0] === `http://127.0.0.1:${port}` && urls.target?.id === 'mock-comfy', JSON.stringify(urls))
    const base = `http://127.0.0.1:${port}`
    const stats = await fetch(`${base}/system_stats`).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
    check('an app reaches ComfyUI through it', stats.status === 200 && !!stats.json?.system, JSON.stringify(stats).slice(0, 200))
    const evil = await fetch(`${base}/system_stats`, { headers: { origin: 'http://evil.example' } })
    check('a web page it doesn’t allow is turned away', evil.status === 403, evil.status)
    await run(`await window.__stores.invoke('settings:update', { comfyEngine: { expose: { on: true, port: ${port}, target: 'mock-comfy', cors: 'http://good.example' } } }); return true`)
    const good = await fetch(`${base}/system_stats`, { headers: { origin: 'http://good.example' } })
    check('an allowed page gets CORS headers', good.status === 200 && good.headers.get('access-control-allow-origin') === 'http://good.example', `${good.status} ${good.headers.get('access-control-allow-origin')}`)
    const pre = await fetch(`${base}/prompt`, { method: 'OPTIONS', headers: { origin: 'http://good.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
    check('its preflight is answered', pre.status === 204 && /POST/.test(pre.headers.get('access-control-allow-methods') ?? ''), pre.status)
    const wsOk = await new Promise((res) => {
      const s = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=e2e`)
      const t = setTimeout(() => (s.close(), res('timeout')), 5000)
      s.on('open', () => (clearTimeout(t), s.close(), res('open')))
      s.on('error', (e) => (clearTimeout(t), res(String(e.message))))
    })
    check('its WebSocket passes through', wsOk === 'open', wsOk)
    await run(`await window.__stores.invoke('settings:update', { comfyEngine: { expose: { on: false } } }); return true`)
    const off = await until(`const s = await window.__stores.invoke('comfyEngine:status'); return s.expose.urls.length ? false : true`, 'the address closing', 10_000)
    const gone = await fetch(`${base}/system_stats`).then((r) => r.status).catch(() => 'refused')
    check('switching it off closes the address', off && gone === 'refused', gone)
  }

  if (want('ocr')) {
    console.log('\nthe text reader and Edit picture')
    try {
      const st = await run(`return await window.__stores.invoke('ocr:status')`)
      check('the text reader says whether it’s installed', typeof st?.installed === 'boolean' && (st.installed === !!ocrModels), JSON.stringify(st))
      // A poster with words on it, imported like a user's picture.
      const sharp = require('sharp')
      const poster = join(work, 'poster.png')
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#1b1430"/><text x="450" y="200" font-family="Arial" font-weight="bold" font-size="96" fill="#ffd27a" text-anchor="middle">NEON NIGHTS</text><text x="450" y="470" font-family="Arial" font-size="54" fill="#ffffff" text-anchor="middle">Opening Friday</text></svg>`
      await sharp(Buffer.from(svg)).png().toFile(poster)
      const id = await run(`const a = await window.__stores.invoke('assets:import', [${JSON.stringify(slash(poster))}]); await window.__stores.loadCollection('assets', true); return a[0]?.id`)
      check('a picture imported to read', !!id, id)
      if (ocrModels) {
        const read = await run(`const r = await window.__stores.invoke('ocr:read', { assetId: '${id}' }); return r.lines.map((l) => l.text)`, 60_000)
        check('it reads the words in the picture', read.join(' ').includes('NEON NIGHTS') && read.join(' ').includes('Opening Friday'), JSON.stringify(read))
        const c = await run(`return await window.__stores.invoke('ocr:check', { assetId: '${id}' }, [{ id: 't', kind: 'text', x: 0.15, y: 0.18, w: 0.7, h: 0.2, desc: '', text: 'NEON NIGHTS' }, { id: 'c', kind: 'text', x: 0.2, y: 0.7, w: 0.6, h: 0.15, desc: '', text: 'Opening Saturday' }])`, 60_000)
        check('and checks text boxes against it', c.checks.find((x) => x.id === 't')?.status === 'ok' && c.checks.find((x) => x.id === 'c')?.status === 'misspelled', c.summary)
      }
      // The lightbox's Edit picture: the dialog, its ways, Find text.
      await run(`await window.__agentTools.run('open_asset', { asset_id: '${id}' }); return true`)
      await until(`return [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Edit picture')`, 'the lightbox', 15_000)
      await run(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Edit picture').click(); return true`)
      const dialog = await until(`const d = [...document.querySelectorAll('[role=dialog]')].find((x) => x.textContent.includes('Edit picture')); return d ? d.textContent.slice(0, 400) : false`, 'the Edit picture dialog', 15_000)
      check('Edit picture opens from the lightbox', /Find text/.test(dialog) && /Change it|Make it again|No image editor/.test(dialog), dialog.slice(0, 160))
      if (ocrModels) {
        await run(`[...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Find text').click(); return true`)
        const boxed = await until(`const d = [...document.querySelectorAll('[role=dialog]')].find((x) => x.textContent.includes('Edit picture')); const vals = [...(d?.querySelectorAll('input, textarea') ?? [])].map((i) => i.value); return vals.some((v) => v.includes('NEON NIGHTS')) ? vals.filter(Boolean) : false`, 'Find text boxing the words', 60_000)
        check('Find text puts a box around each line with its words', boxed.some((v) => v.includes('Opening Friday')), JSON.stringify(boxed).slice(0, 200))
      }
      await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true`)
    } catch (e) {
      check('the text reader and Edit picture', false, String(e).slice(0, 300))
    }
  }

  if (want('serve')) {
    console.log('\nthe model server (other apps, OpenAI-compatible)')
    try {
      const port = await freePort()
      await run(`await window.stitch.invoke('settings:update', { serve: { on: true, port: ${port}, unloadAfter: 0 } }); return true`)
      const st = await until(`const s = await window.stitch.invoke('serve:status'); return s.urls.length ? s : false`, 'the server listening', 20_000)
      check('it answers on 127.0.0.1', st.urls[0] === `http://127.0.0.1:${port}/v1`, JSON.stringify(st.urls))
      const base = `http://127.0.0.1:${port}/v1`
      const open = await fetch(`${base}/models`)
      check('a key is optional: without one asked for, a call needs none', open.status === 200 && st.requireKey === false, `${open.status} ${st.requireKey}`)
      await run(`await window.stitch.invoke('settings:update', { serve: { requireKey: true } }); return true`)
      const noKey = await fetch(`${base}/models`)
      check('once a key is required, a call without one is refused', noKey.status === 401, noKey.status)
      const made = await run(`return await window.stitch.invoke('serve:newKey', 'e2e app')`)
      const auth = { authorization: `Bearer ${made.secret}` }
      check('a key is made (shown once, kept as a fingerprint)', /^sk-stitch-/.test(made.secret) && made.key.preview.endsWith(made.secret.slice(-4)), JSON.stringify(made.key))
      const page = await fetch(`${base}/models`, { headers: { ...auth, origin: 'https://evil.example' } })
      check('a web page is refused while CORS is off', page.status === 403, page.status)
      const list = await (await fetch(`${base}/models`, { headers: auth })).json()
      const ids = (list.data ?? []).map((m) => m.id)
      check('it lists text, picture, edit and voice models (a text model by its own id)', ['stitch', 'mock', 'stitch-image', 'stitch-edit', 'qwen21-t2i', 'stitch-voice'].every((x) => ids.includes(x)), ids.join(', '))
      const chat = await (await fetch(`${base}/chat/completions`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }) })).json()
      check('chat completions run on the default text model', /Hello from the mock model/.test(chat.choices?.[0]?.message?.content ?? ''), JSON.stringify(chat).slice(0, 300))
      const sse = await (await fetch(`${base}/chat/completions`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })).text()
      const streamed = sse.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '').join('')
      check('…streamed too, by the model’s own id', /Hello from the mock model/.test(streamed) && sse.includes('[DONE]'), sse.slice(0, 200))
      const gen = await (await fetch(`${base}/images/generations`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'qwen21-t2i', prompt: 'e2e: a red kite over dunes', size: '1024x1536', n: 1 }) })).json()
      const png = Buffer.from(gen.data?.[0]?.b64_json ?? '', 'base64')
      check('images/generations paints a picture (b64_json)', png.length > 100 && png.subarray(1, 4).toString() === 'PNG', JSON.stringify(gen).slice(0, 300))
      const kept = await run(`return (await window.stitch.invoke('db:list', 'assets')).filter((a) => a.origin?.type === 'apps' && !a.hidden).map((a) => ({ prompt: a.prompt ?? a.params?.prompt, aspect: a.params?.aspect }))`)
      check('…saved to the library as made by an app', kept.some((k) => /red kite/.test(k.prompt ?? '') && k.aspect === '2:3'), JSON.stringify(kept))
      const form = new FormData()
      form.append('model', 'stitch-edit')
      form.append('prompt', 'make the kite blue')
      form.append('image[]', new Blob([png], { type: 'image/png' }), 'kite.png')
      const edit = await fetch(`${base}/images/edits`, { method: 'POST', headers: auth, body: form })
      const ej = await edit.json()
      const out = Buffer.from(ej.data?.[0]?.b64_json ?? '', 'base64')
      check('images/edits changes a picture sent as multipart', edit.status === 200 && out.subarray(1, 4).toString() === 'PNG', JSON.stringify(ej).slice(0, 300))
      const viaJson = await (await fetch(`${base}/images/edits`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'add a moon', images: [{ image_url: `data:image/png;base64,${png.toString('base64')}` }], response_format: 'url' }) })).json()
      const url = viaJson.data?.[0]?.url
      const fetched = url ? await fetch(url) : null
      check('…or as JSON with data: URLs, answered with a link', !!fetched?.ok && (await fetched.arrayBuffer()).byteLength > 100, JSON.stringify(viaJson).slice(0, 300))
      const wrong = await fetch(`${base}/images/generations`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'not-a-model', prompt: 'x' }) })
      check('an unknown picture model falls back to Stitch’s pick', wrong.status === 200, wrong.status)
      // A model's own API identifier and inference defaults (Model server → the model → Load / Inference).
      await run(`await window.stitch.invoke('settings:update', { serve: { models: { 'mock-llm::mock': { name: 'my-mock', inference: { system: 'E2E SERVE DEFAULT SYSTEM', temperature: 0.23 } } } } }); return true`)
      const named = await (await fetch(`${base}/models`, { headers: auth })).json()
      check('a model is listed under its API identifier', (named.data ?? []).some((m) => m.id === 'my-mock') && !(named.data ?? []).some((m) => m.id === 'mock'), (named.data ?? []).map((m) => m.id).join(', '))
      const before = llmRequests.length
      const byName = await (await fetch(`${base}/chat/completions`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'my-mock', messages: [{ role: 'user', content: 'hi by name' }] }) })).json()
      const got = llmRequests.slice(before).find((r) => /hi by name/.test(r.last))
      check('…asked for by it, with its defaults where the call left them open', /Hello from the mock model/.test(byName.choices?.[0]?.message?.content ?? '') && /E2E SERVE DEFAULT SYSTEM/.test(got?.system ?? '') && got?.temperature === 0.23, JSON.stringify(got))
      const before2 = llmRequests.length
      await fetch(`${base}/chat/completions`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'my-mock', temperature: 0.9, messages: [{ role: 'system', content: 'the call’s own system' }, { role: 'user', content: 'hi with my own' }] }) })
      const own = llmRequests.slice(before2).find((r) => /hi with my own/.test(r.last))
      check('…and what a call sets itself wins', own?.temperature === 0.9 && /call’s own system/.test(own?.system ?? '') && !/E2E SERVE DEFAULT/.test(own?.system ?? ''), JSON.stringify(own))
      await run(`await window.stitch.invoke('settings:update', { serve: { models: { 'mock-llm::mock': null } } }); return true`)
      const missing = await fetch(`${base}/responses`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"input":"hi"}' })
      check('an endpoint it doesn’t have says so', missing.status === 404 && /doesn't answer/.test((await missing.json()).error?.message ?? ''), missing.status)
      const log = await run(`return (await window.stitch.invoke('serve:status')).calls.map((c) => ({ path: c.path, status: c.status, ran: c.ran, sent: c.sent }))`)
      check('the server log shows the calls with what they sent', log.some((c) => c.path === '/v1/images/edits' && c.status === 200 && /multipart/.test(c.sent ?? '') && /image\[\]:file/.test(c.sent ?? '')), JSON.stringify(log.slice(0, 4)))
      // What apps made for LM Studio, Ollama and llama-server look for before they call (rabbit OS3's helper).
      const looks = async (p, init) => {
        const r = await fetch(`http://127.0.0.1:${port}${p}`, { ...init, headers: { ...auth, ...(init?.body ? { 'content-type': 'application/json' } : {}) } })
        return { status: r.status, j: await r.json().catch(() => ({})) }
      }
      const v0 = await looks('/api/v0/models')
      check('LM Studio\u2019s /api/v0/models lists text models with their state', v0.status === 200 && v0.j.data?.some((m) => m.id === 'mock' && m.state && m.type && m.object === 'model'), JSON.stringify(v0.j).slice(0, 200))
      const v1 = await looks('/api/v1/models')
      check('LM Studio\u2019s /api/v1/models too', v1.status === 200 && v1.j.models?.some((m) => m.key === 'mock' && Array.isArray(m.loaded_instances)), JSON.stringify(v1.j).slice(0, 200))
      const ollama = await Promise.all(['/api/tags', '/api/ps', '/api/version', '/props'].map((p) => looks(p)))
      check('Ollama\u2019s /api/tags, /api/ps, /api/version and llama-server\u2019s /props answer', ollama.every((r) => r.status === 200) && Array.isArray(ollama[0].j.models) && Array.isArray(ollama[1].j.models) && !!ollama[2].j.version && 'n_ctx' in ollama[3].j, JSON.stringify(ollama.map((r) => r.status)))
      const show = await looks('/api/show', { method: 'POST', body: JSON.stringify({ name: 'mock' }) })
      check('Ollama\u2019s /api/show says what a model can do', show.status === 200 && show.j.capabilities?.includes('completion') && !!show.j.details, JSON.stringify(show.j).slice(0, 200))
      check('…and 404s for one it doesn\u2019t have', (await looks('/api/show', { method: 'POST', body: JSON.stringify({ name: 'nope' }) })).status === 404, 'not 404')
      const echoed = await looks('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'hi' }] }) })
      check('a reply carries the name the app asked for', echoed.j.model === 'mock', echoed.j.model)
      const v0chat = await looks('/api/v0/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'hi' }] }) })
      check('LM Studio\u2019s /api/v0/chat/completions runs too', v0chat.status === 200 && /Hello from the mock model/.test(v0chat.j.choices?.[0]?.message?.content ?? ''), JSON.stringify(v0chat.j).slice(0, 200))

      // A server on this PC that doesn't have what was saved for it: LM Studio's list as it is now, loading, failing, ejecting.
      const lm = { models: ['real/model-a', 'real/model-b'], loaded: new Set(), failNext: '', loadMs: 1200, unloads: 0 }
      const lmsPort = await freePort()
      const lms = createServer((req, res) => {
        let body = ''
        req.on('data', (d) => (body += d))
        req.on('end', async () => {
          const url = req.url.split('?')[0]
          const send = (code, j) => {
            res.writeHead(code, { 'content-type': 'application/json' })
            res.end(JSON.stringify(j))
          }
          if (url === '/api/v1/models') return send(200, { models: lm.models.map((key) => ({ type: 'llm', key, display_name: key, publisher: 'real', architecture: 'gemma4', quantization: { name: 'Q4_K_M' }, size_bytes: 2 * 2 ** 30, params_string: '26B', max_context_length: 131072, loaded_instances: lm.loaded.has(key) ? [{ id: key, config: { context_length: 8192 } }] : [], capabilities: { trained_for_tool_use: true } })) })
          if (url === '/api/v1/models/load') {
            const j = JSON.parse(body)
            await new Promise((r) => setTimeout(r, lm.loadMs))
            if (lm.failNext) {
              const m = lm.failNext
              lm.failNext = ''
              return send(500, { error: { message: m } })
            }
            lm.loaded.add(j.model)
            return send(200, { instance_id: j.model, load_config: { context_length: j.context_length ?? 8192 } })
          }
          if (url === '/api/v1/models/unload') {
            lm.loaded.delete(JSON.parse(body).instance_id)
            lm.unloads++
            return send(200, { instance_id: JSON.parse(body).instance_id })
          }
          if (url === '/v1/chat/completions') {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            for (let i = 0; i < 12; i++) {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `w${i} ` } }] })}\n\n`)
              await new Promise((r) => setTimeout(r, 120))
            }
            res.write('data: [DONE]\n\n')
            return res.end()
          }
          send(404, { error: { message: 'no' } })
        })
      })
      await new Promise((r) => lms.listen(lmsPort, '127.0.0.1', r))
      try {
        await run(`await window.__stores.db.put('connectors', { id: 'lms-e2e', name: 'LM Studio', category: 'llm', kind: 'lmstudio', baseUrl: 'http://127.0.0.1:${lmsPort}/v1', hasKey: false, enabled: true, createdAt: Date.now(), models: [{ id: 'ghost/left-behind' }, { id: 'real/model-a' }] }); await window.stitch.invoke('settings:update', { defaultLlm: { connectorId: 'lms-e2e', model: 'ghost/left-behind' }, serve: { requireKey: false } }); return true`)
        const texts = await until(`const t = await window.stitch.invoke('serve:text'); return t.some((m) => m.id === 'lms-e2e::real/model-b') ? t.map((m) => m.id) : false`, 'LM Studio\u2019s list read again', 20_000)
        check('models LM Studio doesn\u2019t have any more leave the list, and what it does have joins', !texts.includes('lms-e2e::ghost/left-behind') && texts.includes('lms-e2e::real/model-a'), texts.join(', '))
        const fixed = await until(`const d = (await window.stitch.invoke('settings:get')).defaultLlm; return d?.model !== 'ghost/left-behind' ? d : false`, 'the default model repaired', 15_000)
        check('Stitch\u2019s text model pointing at a gone model moves onto one that\u2019s there', !!fixed?.model, JSON.stringify(fixed))
        const stored = await run(`return (await window.stitch.invoke('db:get', 'connectors', 'lms-e2e'))?.models?.map((m) => m.id)`)
        check('…and every picker follows (the connector\u2019s list is updated)', stored?.length === 2 && !stored.includes('ghost/left-behind'), JSON.stringify(stored))
        await run(`await window.stitch.invoke('settings:update', { defaultLlm: { connectorId: 'mock-llm', model: 'mock' } }); location.hash = '#/settings?tab=server'; return true`)
        await until(`return /Loaded Models/.test(document.body.textContent)`, 'the page', 15_000)
        // The Load Model palette, a row clicked: one card from LOADING to READY, the same element all the way.
        const pickRow = (id) => run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true })); await new Promise((r) => setTimeout(r, 600)); const row = document.querySelector('[role=dialog] [data-row=${JSON.stringify(id)}]'); if (!row) return 'no row'; row.click(); return 'clicked'`)
        await run(`window.__watch = { seen: [], gone: 0, empty: 0, el: null, swapped: 0, on: true }; (function tick(){ const w = window.__watch; if (!w.on) return; const el = document.querySelector('[data-model="lms-e2e::real/model-a"]'); if (el) { const s = el.dataset.state; if (w.seen.at(-1) !== s) w.seen.push(s); if (w.el && w.el !== el) w.swapped++; w.el = el } else if (w.el) w.gone++; if (/Press Ctrl/.test(document.body.textContent) && w.el) w.empty++; requestAnimationFrame(tick) })(); return true`)
        check('the palette lists it', (await pickRow('lms-e2e::real/model-a')) === 'clicked', 'no row')
        const asLoading = await run(`await new Promise((r) => setTimeout(r, 500)); return (await window.stitch.invoke('settings:get')).defaultLlm`)
        check('while it loads, Stitch\u2019s text model stays what it was', asLoading?.model === 'mock', JSON.stringify(asLoading))
        const ready = await until(`const el = document.querySelector('[data-model="lms-e2e::real/model-a"]'); return el?.dataset.state === 'ready' ? el.textContent : false`, 'the card ready', 20_000)
        check('the card ends READY', /READY/.test(ready), ready)
        const watched = await run(`await new Promise((r) => setTimeout(r, 1500)); const w = window.__watch; w.on = false; return { seen: w.seen, gone: w.gone, empty: w.empty, swapped: w.swapped }`)
        check('one card from LOADING to READY: it never left the page or swapped', watched.seen.join() === 'loading,ready' && !watched.gone && !watched.swapped && !watched.empty, JSON.stringify(watched))
        const main = await until(`const d = (await window.stitch.invoke('settings:get')).defaultLlm; return d?.model === 'real/model-a' ? d : false`, 'the model becoming the main one', 10_000)
        check('…and only then it\u2019s Stitch\u2019s text model', main?.connectorId === 'lms-e2e', JSON.stringify(main))
        check('LM Studio has it', lm.loaded.has('real/model-a'), [...lm.loaded].join())
        // What it's working on, on its card.
        const reply = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'real/model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }).then((r) => r.text())
        const gen = await until(`const el = document.querySelector('[data-model="lms-e2e::real/model-a"]'); return /\\d+\\s*GEN \\d+ tok/.test(el?.textContent ?? '') ? el.textContent.slice(0, 60) : false`, 'the card saying what it\u2019s generating', 15_000)
        check('the card shows the request and its tokens as they come ("7 GEN 3 tok")', !!gen, gen)
        const body = await reply
        check('…the reply arrives whole', /w0 .*w11/s.test(body.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '').join('')), body.slice(0, 200))
        await until(`const el = document.querySelector('[data-model="lms-e2e::real/model-a"]'); return /READY/.test(el?.textContent ?? '')`, 'the card back to READY', 10_000)
        const lines = await run(`return (await window.stitch.invoke('serve:status')).calls.filter((c) => c.event).map((c) => c.event.text)`)
        check('the log says what happened, as LM Studio\u2019s does', lines.some((l) => /Running chat completion on conversation with 1 messages/.test(l)) && lines.some((l) => /Streaming response/.test(l)) && lines.some((l) => /Finished streaming response/.test(l)) && lines.some((l) => /Model loaded/.test(l)), lines.slice(0, 6).join(' | '))
        // Suggestions: on by default, off from Server Settings.
        check('suggestions show on the picked model', await run(`return !!document.querySelector('[aria-label="Turn suggestions off"]')`), 'none shown')
        await run(`await window.stitch.invoke('settings:update', { serve: { tips: false } }); await new Promise((r) => setTimeout(r, 600)); return true`)
        check('…and go away when turned off', !(await run(`return !!document.querySelector('[aria-label="Turn suggestions off"]')`)), 'still shown')
        const tipsTool = JSON.parse(await run(`const r = await window.__agentTools.run('model_server', { action: 'tips', model: 'real/model-a' }, {}); return r.text`))
        check('model_server tips lists them for agents', tipsTool.shown_in_the_app === false && tipsTool.suggestions.length > 0, JSON.stringify(tipsTool).slice(0, 200))
        await run(`await window.stitch.invoke('settings:update', { serve: { tips: true } }); return true`)
        // A load that fails: says why, keeps the text model that works.
        lm.failNext = 'insufficient system resources'
        lm.loadMs = 300
        check('another row picked', (await pickRow('lms-e2e::real/model-b')) === 'clicked', 'no row')
        const failedCard = await until(`const el = document.querySelector('[data-model="lms-e2e::real/model-b"]'); return el?.dataset.state === 'failed' ? el.textContent : false`, 'the failed card', 15_000)
        check('a load that fails stays on the page with the reason', /FAILED/.test(failedCard) && /insufficient system resources/.test(failedCard), failedCard)
        const still = await run(`return (await window.stitch.invoke('settings:get')).defaultLlm`)
        check('…and Stitch\u2019s text model stays the one that works', still?.model === 'real/model-a', JSON.stringify(still))
        await run(`[...document.querySelectorAll('[data-model="lms-e2e::real/model-b"] button')].find((b) => /Dismiss/.test(b.textContent))?.click(); return true`)
        await until(`return !document.querySelector('[data-model="lms-e2e::real/model-b"]')`, 'the failed card dismissed', 5000)
        // Eject: the card goes, nothing's selected any more.
        await run(`[...document.querySelectorAll('[data-model="lms-e2e::real/model-a"] button')].find((b) => /Eject/.test(b.textContent))?.click(); return true`)
        const after = await until(`return !document.querySelector('[data-model="lms-e2e::real/model-a"]') && /No model selected/.test(document.body.textContent) ? 'ok' : false`, 'the card gone and nothing selected', 15_000)
        check('Eject: the card goes and "No model selected" is back', after === 'ok', after)
        check('…LM Studio let it go', !lm.loaded.has('real/model-a') && lm.unloads >= 1, `${[...lm.loaded].join()} ${lm.unloads}`)
      } finally {
        await new Promise((r) => {
          lms.close(r)
          lms.closeAllConnections?.()
        })
        await run(`await window.__stores.db.remove('connectors', 'lms-e2e'); await window.stitch.invoke('settings:update', { defaultLlm: { connectorId: 'mock-llm', model: 'mock' }, serve: { requireKey: true } }); location.hash = '#/'; return true`)
      }

      const switched = JSON.parse(await run(`const r = await window.__agentTools.run('model_server', { action: 'use', model: 'mock' }, {}); return r.text`))
      const now = await run(`return (await window.stitch.invoke('settings:get')).defaultLlm`)
      check('model_server use switches Stitch’s text model', switched.ask_for === 'mock' && now?.connectorId === 'mock-llm' && now?.model === 'mock', JSON.stringify({ switched, now }))
      // A pick in one place stays that place's: a new chat starts on the chat screen's, a new story on the stories' one.
      await run(`await window.stitch.invoke('settings:update', { areaLlm: { chat: { connectorId: 'mock-llm', model: 'mock-2' } } }); await window.__stores.loadCollection('connectors', true); return true`)
      const areaChat = await run(`const id = await window.__chat.startChat('which model?', [], { askBeforeGenerating: false }); await new Promise((r) => setTimeout(r, 300)); return window.__stores.db.get('chats', id)?.llm`)
      check('a new chat starts on the model picked on the chat screen, not the main one', areaChat?.model === 'mock-2', JSON.stringify(areaChat))
      await run(`await window.stitch.invoke('settings:update', { areaLlm: { chat: null } }); return true`)
      await run(`location.hash = '#/settings?tab=server'; return true`)
      const serverPage = await until(`const t = document.body.textContent; return /Loaded Models/.test(t) && /Press Ctrl/.test(t) && /No model selected/.test(t) ? 'ok' : false`, 'the Model server page (nothing loaded, no model selected)', 20_000)
      check('the page reads like a model server: Loaded Models empty with Ctrl + L, no model selected', serverPage === 'ok', serverPage)
      check('…and Loaded Models shows no picture or voice engines', !/READY/.test(await run(`return document.body.textContent`)), 'READY shown')
      await run(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true })); return true`)
      const picker = await until(`const d = document.querySelector('[role=dialog]'); return d && /Your Models/.test(d.textContent) && d.querySelector('[data-row="mock-llm::mock"]') ? d.textContent.slice(0, 160) : false`, 'Ctrl + L opening Load Model', 20_000)
      check('Ctrl + L opens Load Model with the models installed here', !!picker, picker)
      check('…only text models — no picture recipes, no cloud ones unless asked', !(await run(`return !!document.querySelector('[role=dialog] [data-row="qwen21-t2i"]') || !!document.querySelector('[role=dialog] [data-row="stitch-image"]')`)), 'a picture model is listed')
      await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 300)); location.hash = '#/'; await new Promise((r) => setTimeout(r, 300)); location.hash = '#/settings?tab=server&load=1'; return true`)
      await until(`const d = document.querySelector('[role=dialog]'); return d && /Your Models/.test(d.textContent) ? true : false`, 'the picker opening from ?load=1', 20_000)
      // Alt-click on a text model opens its load options instead of loading it.
      const params = await run(`const row = document.querySelector('[role=dialog] [data-row="mock-llm::mock-2"]'); if (!row) return 'no row'; row.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true })); await new Promise((r) => setTimeout(r, 600)); const d = document.querySelector('[role=dialog]'); return d ? d.textContent : 'closed'`)
      check('Alt-click opens a model’s load options (its API identifier, Load Model; a server Stitch can’t load says so)', /API Identifier/.test(params) && /Load Model/.test(params) && (/Context Length/.test(params) || /nothing for Stitch to load/.test(params)), String(params).slice(0, 200))
      const loadingTool = JSON.parse(await run(`const r = await window.__agentTools.run('model_server', { action: 'status' }, {}); return r.text`))
      check('model_server status says a key is required now', loadingTool.require_key === true, JSON.stringify(loadingTool).slice(0, 200))
      await run(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); location.hash = '#/'; return true`)
      await run(`await window.stitch.invoke('settings:update', { serve: { on: false } }); return true`)
      await until(`return !(await window.stitch.invoke('serve:status')).urls.length`, 'the server stopping', 10_000)
      const gone = await fetch(`${base}/models`, { headers: auth }).then(() => 'answered').catch(() => 'closed')
      check('turned off, it stops answering', gone === 'closed', gone)
    } catch (err) {
      check('model server', false, err.message)
    }
  }

  // The studio apps (Studio → Apps): set up from the bundle (npm run studio-apps), started on the mock ComfyUI, shown
  // in their frame. Their Python environments come from PyPI on the first run (uv's cache after that); node packs land
  // in the run's own folder and their Python packages are left out (no ComfyUI environment here). Paint a Plate and
  // ComfyArt are pages of a real ComfyUI: only set up / not run.
  /** The visible text of a frame that shows `prefix` (cross-site frames are targets of their own), '' if none draws in time. */
  const frameEval = async (prefix, expression, ms, done) => {
    const end = Date.now() + ms
    let last
    while (Date.now() < end) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()
        const t = list.find((x) => x.type === 'iframe' && x.url.startsWith(prefix))
        if (t?.webSocketDebuggerUrl) {
          const fw = new WebSocket(t.webSocketDebuggerUrl, { perMessageDeflate: false })
          await new Promise((r, j) => (fw.on('open', r), fw.on('error', j)))
          last = await new Promise((r) => {
            fw.on('message', (d) => {
              const m = JSON.parse(d)
              if (m.id === 1) r(m.result?.result?.value)
            })
            fw.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }))
            setTimeout(() => r(undefined), 5000)
          })
          fw.close()
          if (done(last)) return last
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 1000))
    }
    return last
  }
  const frameText = async (prefix, ms) => String((await frameEval(prefix, 'document.body ? document.body.innerText.trim() : ""', ms, (v) => String(v ?? '').length > 20)) ?? '')
  /**
   * A long call into the app, watched: what the studio app it's about is doing is printed every 2 minutes, and when
   * nothing has moved for `stallMin` minutes (its step, progress and log as they were) the wait ends as a failure.
   */
  const watched = async (label, expr, appId, totalMin = 45, stallMin = 6) => {
    const call = run(expr, totalMin * 60_000).then((v) => ({ v }), (e) => ({ e }))
    const sig = async () => run(`const s = (await window.stitch.invoke('studioApps:status')).apps.find((a) => a.id === ${JSON.stringify(appId)}); return s ? JSON.stringify([s.state, s.stepLabel ?? '', Math.round((s.progress ?? 0) * 100), s.update?.state ?? '', s.log.at(-1) ?? '']) : ''`).catch(() => '')
    let last = await sig()
    let movedAt = Date.now()
    let saidAt = Date.now()
    for (;;) {
      const r = await Promise.race([call, new Promise((res) => setTimeout(() => res(undefined), 15_000))])
      if (r) {
        if (r.e) throw r.e
        return r.v
      }
      const now = await sig()
      if (now !== last) (last = now), (movedAt = Date.now())
      if (Date.now() - saidAt > 120_000) {
        saidAt = Date.now()
        log(`${label}: still on it — ${last.slice(0, 220)}`)
      }
      if (Date.now() - movedAt > stallMin * 60_000) return { error: `no progress for ${stallMin} min — ${last.slice(0, 300)}` }
    }
  }
  /** A render through Stitch's queue, followed to the library: { status, asset, seconds, error }. */
  const renderOnce = async (recipeId, params, minutes) => {
    const t = Date.now()
    const jobId = await run(`const g = window.__stores.useGen.getState(); const jobs = await g.submit({ recipeId: ${JSON.stringify(recipeId)}, params: ${JSON.stringify(params)}, origin: { type: 'generate', id: 'image' } }); return jobs[0]?.id`)
    const done = await until(`const g = window.__stores.useGen.getState(); const j = g.jobs[${JSON.stringify(jobId ?? '')}]; return j && ['done', 'error', 'canceled'].includes(j.status) ? { status: j.status, outputs: j.outputs, error: j.error } : false`, `${recipeId} rendering`, minutes * 60_000).catch(async (e) => ({ status: 'timeout', error: `${e.message} · ${await run(`const j = window.__stores.useGen.getState().jobs[${JSON.stringify(jobId ?? '')}]; return j ? j.status + ' ' + (j.phase ?? '') + ' ' + Math.round((j.progress ?? 0) * 100) + '%' : 'no job'`)}` }))
    const asset = done.outputs?.[0] ? await run(`const S = window.__stores; await S.loadCollection('assets', true); const a = S.db.get('assets', ${JSON.stringify(done.outputs[0])}); if (!a) return null; const r = await fetch(S.fileUrl(a.path)); return { id: a.id, kind: a.kind, width: a.width, height: a.height, duration: a.duration, bytes: (await r.arrayBuffer()).byteLength }`) : null
    return { ...done, asset, seconds: Math.round((Date.now() - t) / 1000) }
  }
  /** On this PC's ComfyUI: Freefield's apps render — through Stitch's queue and through Freefield's own server. */
  const realRenders = async () => {
    console.log('\nrendering on this PC')
    // what the renders work on: a picture with something to cut out, a short clip
    const png = join(work, 'e2e-subject.png')
    await require('sharp')(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2b5876"/><stop offset="1" stop-color="#4e4376"/></linearGradient></defs><rect width="768" height="768" fill="url(#g)"/><circle cx="384" cy="300" r="140" fill="#f2c14e"/><rect x="274" y="420" width="220" height="280" rx="50" fill="#e85d75"/></svg>')).png().toFile(png)
    const mp4 = join(work, 'e2e-clip.mp4')
    spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '2', '-pix_fmt', 'yuv420p', mp4], { stdio: 'ignore', windowsHide: true })
    const imported = await run(`return (await window.stitch.invoke('assets:import', ${JSON.stringify([slash(png), slash(mp4)])})).map((a) => ({ id: a.id, kind: a.kind }))`)
    const pic = imported?.find((a) => a.kind === 'image')
    const clip = imported?.find((a) => a.kind === 'video')
    check('a test picture and clip in the library', !!pic && !!clip, JSON.stringify(imported))
    const recipes = async () => until(`const g = window.__stores.useGen.getState(); await g.refreshRecipes?.(); const ff = g.recipes.filter((r) => r.id.startsWith('freefield:')); return ff.length ? ff.map((r) => ({ id: r.id, kind: r.kind, mode: r.mode, available: !!r.available })) : false`, 'Freefield’s recipes', 120_000)
    let list = await recipes()
    let ok = list.filter((r) => r.available)
    log(`Freefield apps the models here run: ${ok.length} of ${list.length} — ${ok.map((r) => `${r.id.slice(10)} (${r.kind})`).join(', ')}`)
    check('some of Freefield’s apps run on the models here', ok.length > 0, `${list.length} listed`)
    // 1. a picture app through Stitch's queue
    if (pic && ok.some((r) => r.id === 'freefield:remove-bg')) {
      const r = await renderOnce('freefield:remove-bg', { image: pic.id }, 15)
      check(`Freefield's Remove background renders through Stitch's queue into the library (${r.seconds} s)`, r.status === 'done' && r.asset?.kind === 'image' && r.asset.bytes > 5_000, JSON.stringify(r).slice(0, 500))
    }
    // 2. a video app
    if (clip && ok.some((r) => r.id === 'freefield:video-remove-bg')) {
      const r = await renderOnce('freefield:video-remove-bg', { clip: clip.id, seconds: 2 }, 25)
      check(`Freefield's Video remove background renders a clip into the library (${r.seconds} s)`, r.status === 'done' && r.asset?.kind === 'video' && r.asset.bytes > 5_000, JSON.stringify(r).slice(0, 500))
    }
    // 3. the recommended model fetched through Stitch's own Models download, then a text-to-image app on it
    if (has('--download')) {
      const want = 'flux3-image-klein-int8-convrot.safetensors'
      const t = Date.now()
      const started = await run(`try { return await window.stitch.invoke('studioApps:download', 'freefield', [${JSON.stringify(want)}]) } catch (e) { return { error: String(e) } }`, 120_000)
      check(`Models → Download starts FLUX.3 Klein (${want})`, (started?.started ?? 0) > 0 || (started?.skipped ?? []).includes(want), JSON.stringify(started).slice(0, 300))
      const have = await until(`const m = await window.stitch.invoke('studioApps:models', 'freefield'); const f = m.find((x) => x.file === ${JSON.stringify(want)}); return f?.have ? f.have : false`, 'FLUX.3 Klein downloaded', 60 * 60_000).catch((e) => e.message)
      check(`…it downloads and counts as installed (${Math.round((Date.now() - t) / 60_000)} min)`, typeof have === 'string' && /klein/i.test(have), have)
      list = await recipes()
      ok = list.filter((r) => r.available)
      log(`with FLUX.3 Klein: ${ok.length} of ${list.length} Freefield apps run here`)
      check('…and Freefield’s FLUX.3 Klein apps become available', ok.filter((r) => r.kind === 'image').length >= 20, `${ok.length}`)
    } else {
      // FLUX.3 Klein is gated (its licence accepted on Hugging Face, the user's token): without them Stitch says so
      const refused = await run(`try { const r = await window.stitch.invoke('studioApps:download', 'freefield', ['flux3-image-klein-int8-convrot.safetensors']); return JSON.stringify(r) } catch (e) { return String(e) }`, 120_000)
      check('a gated model without a Hugging Face token: Stitch says to accept its licence and add the token', /gated|licen[cs]e|token/i.test(refused), refused.slice(0, 300))
    }
    const text = ok.find((r) => r.kind === 'image' && r.mode === 'text')
    if (text) {
      const r = await renderOnce(text.id, { prompt: 'e2e: a red fox in fresh snow, morning light, photo' }, 25)
      check(`${text.id} (text to picture) renders through Stitch's queue (${r.seconds} s)`, r.status === 'done' && r.asset?.kind === 'image' && r.asset.bytes > 10_000, JSON.stringify(r).slice(0, 500))
    } else log('no text-to-picture Freefield app runs on the models here (FLUX.3 Klein isn’t installed: --download fetches it)')
    if (shots) {
      await run(`location.hash = '#/assets'; return true`)
      await new Promise((res) => setTimeout(res, 3000))
      await shot('render-library')
    }
    // 4. through Freefield's own server (its page's Create): comfy-api-proxy → the model gate → ComfyUI → the library
    const s = await run(`try { return await window.stitch.invoke('studioApps:start', 'freefield') } catch (e) { return { error: String(e) } }`, 10 * 60_000)
    if (s?.state !== 'running') return check('Freefield runs again', false, JSON.stringify(s).slice(0, 300))
    const base = s.url.replace(/\/$/, '')
    const serverRun = async (appId, fill) => {
      const before = await run(`return (await window.stitch.invoke('db:list', 'assets')).filter((a) => a.origin?.type === 'studioapp').length`)
      const form = new FormData()
      fill(form)
      const res = await fetch(`${base}/api/apps/${appId}/run`, { method: 'POST', body: form })
      const view = await res.json().catch(() => ({}))
      check(`Freefield's own server queues ${appId}`, res.status === 202 && !!view.id, `${res.status} ${JSON.stringify(view).slice(0, 300)}`)
      if (!view.id) return
      const t = Date.now()
      let entry = view
      while (Date.now() - t < 25 * 60_000 && !['succeeded', 'failed', 'canceled', 'expired', 'lost'].includes(entry.status)) {
        await new Promise((r) => setTimeout(r, 3000))
        entry = await (await fetch(`${base}/api/history/${view.id}`)).json().catch(() => entry)
      }
      check(`…and renders there (${Math.round((Date.now() - t) / 1000)} s)`, entry.status === 'succeeded', JSON.stringify(entry).slice(0, 400))
      const adopted = await until(`const mine = (await window.stitch.invoke('db:list', 'assets')).filter((a) => a.origin?.type === 'studioapp' && a.origin?.id === 'freefield'); return mine.length > ${Number(before) || 0} ? mine.map((a) => ({ kind: a.kind, name: a.name })) : false`, 'its result in the library', 120_000).catch((e) => e.message)
      check('…and what it made lands in Stitch’s library (origin: Freefield)', Array.isArray(adopted) && adopted.length > 0, JSON.stringify(adopted).slice(0, 300))
    }
    await serverRun('remove-bg', (form) => form.set('image', new Blob([readFileSync(png)], { type: 'image/png' }), 'e2e-subject.png'))
    if (text) await serverRun(text.id.slice('freefield:'.length), (form) => form.set('prompt', 'e2e: a paper lantern floating on a dark lake, photo'))
    if (shots) {
      await run(`location.hash = '#/studio/apps/freefield'; return true`)
      await new Promise((res) => setTimeout(res, 4000))
      await shot('app-freefield-after-runs')
    }
    await run(`await window.stitch.invoke('studioApps:stop', 'freefield'); return true`)
    // 5. the apps' own tools for agents (MCP)
    for (const id of ['openkatana', 'openfield']) {
      const tools = await run(`try { return (await window.stitch.invoke('studioApps:tools', ${JSON.stringify(id)})).map((t) => t.name) } catch (e) { return { error: String(e) } }`, 5 * 60_000)
      check(`${id}'s own tools reach Stitch's agents (${Array.isArray(tools) ? tools.length : 0})`, Array.isArray(tools) && tools.length > 0, JSON.stringify(tools).slice(0, 300))
    }
  }
  /** What Stitch's skin tagged in the frame: { type: count }, and whether Stitch's kit CSS is in the page. */
  const SKIN_COUNT = `(() => { const n = {}; document.querySelectorAll('[data-st]').forEach((e) => { const t = e.getAttribute('data-st'); if (t !== '-') n[t] = (n[t] || 0) + 1 }); const css = (document.getElementById('stitch-theme') || {}).textContent || ''; return { n, kit: css.includes('[data-st="btn"]') } })()`

  if (want('apps') && existsSync(join(root, 'resources', 'studio-apps', 'manifest.json'))) {
    console.log('\nthe studio apps')
    try {
      const st = await run(`return await window.stitch.invoke('studioApps:status')`)
      check('nine apps, ComfyUI up', st.apps.length === 9 && st.comfy === 'ready', `${st.apps.length} ${st.comfy}`)
      const recipes = await run(`return (await window.stitch.invoke('gen:recipes')).filter((r) => r.id.startsWith('freefield:')).map((r) => r.id)`)
      check('Freefield’s apps are Generate models before it’s set up', recipes.length >= 100 && recipes.includes('freefield:create-image') && recipes.includes('freefield:cinema-video'), `${recipes.length}`)
      // on a real ComfyUI the two apps that are pages of ComfyUI itself open too (ComfyArt from the Comfy Registry)
      for (const id of (process.env.STITCH_E2E_APPS ?? `oscanvas,freefield,openjutsu,openfield,reangle,backlot,openkatana${real ? ',paintaplate,comfyart' : ''}`).split(',')) {
        const t = Date.now()
        const s = await watched(`${id} setting up`, `try { return await window.stitch.invoke('studioApps:start', ${JSON.stringify(id)}) } catch (e) { return { error: String(e) } }`, id)
        check(`${id} sets up and runs (${Math.round((Date.now() - t) / 1000)} s)`, s?.state === 'running' && !!s.url, JSON.stringify(s?.error ?? s).slice(0, 400) + ' · ' + (await run(`return (await window.stitch.invoke('studioApps:logs', ${JSON.stringify(id)})).slice(-6).join(' | ')`)))
        if (s?.state !== 'running') continue
        // an app whose node pack needed dependencies has ComfyUI Manager restart ComfyUI by itself: Stitch must still
        // hold the process (it went on unwatched on Stitch's port before, and the setup waited out its 6 minutes)
        if (real) {
          // optional packs may fail quietly — not their Python packages for a reason Stitch can fix (no Git: `git+`)
          const recs = existsSync(join(work, 'studio-apps', 'nodes', '.stitch.json')) ? JSON.parse(readFileSync(join(work, 'studio-apps', 'nodes', '.stitch.json'), 'utf8')) : {}
          const broke = Object.entries(recs).filter(([, r]) => r.error).map(([k, r]) => `${k}: ${r.error.slice(0, 160)}`)
          check(`${id}: every node pack's Python packages installed`, broke.length === 0, broke.join(' | '))
          const held = await run(`return (await window.stitch.invoke('comfy:status')).filter((c) => c.managed).map((c) => c.connectorId + ' ' + c.processState)`)
          // starting = its setup restarts it to load new packs; stopped / crashed while one answers on its port = lost
          check(`${id}: Stitch still runs its ComfyUI`, held.length > 0 && held.every((h) => / (running|starting)$/.test(h)), held.join(', '))
        }
        const page = await fetch(s.url).then(async (r) => `${r.status} ${(await r.text()).slice(0, 4000)}`).catch((e) => String(e))
        check(`${id}: its page answers`, /^200 /.test(page) && /<html|<!doctype/i.test(page), page.slice(0, 200))
        await run(`location.hash = '#/studio/apps/${id}'; return true`)
        const framed = await until(`const f = document.querySelector('iframe[title]'); return f && f.src.startsWith(${JSON.stringify(s.url.replace(/\/$/, ''))}) ? f.src : false`, `${id} in its frame`, 20_000).catch((e) => e.message)
        check(`${id}: opens inside Stitch`, typeof framed === 'string' && framed.startsWith('http://127.0.0.1'), framed)
        // inside the frame (its own target over DevTools): the page drew something, nothing blocked it
        const inside = await frameText(s.url.replace(/\/$/, ''), 30_000)
        check(`${id}: its page draws inside the frame`, inside.length > 20, inside.slice(0, 160) || 'empty')
        // Stitch's kit on it: its buttons and surfaces read and dressed as Stitch's (skin.js + theme.ts)
        const skin = await frameEval(s.url.replace(/\/$/, ''), SKIN_COUNT, 20_000, (v) => v?.kit && ['primary', 'btn', 'ghost', 'seg'].some((k) => v.n[k] > 0))
        const buttons = ['primary', 'btn', 'ghost', 'seg', 'danger'].reduce((a, k) => a + (skin?.n?.[k] ?? 0), 0)
        check(`${id}: wears Stitch's kit (${buttons} buttons, ${(skin?.n?.card ?? 0) + (skin?.n?.card2 ?? 0)} cards, ${skin?.n?.field ?? 0} fields)`, !!skin?.kit && buttons > 0, JSON.stringify(skin))
        // the frame shows once the page wears it
        await new Promise((r) => setTimeout(r, 1500))
        if (shots) await shot(`app-${id}`)
        await run(`await window.stitch.invoke('studioApps:stop', ${JSON.stringify(id)}); return true`)
      }
      // --no-renders: just the apps (a quicker look after a fix)
      if (real && !has('--no-renders')) await realRenders()
      if (real && !has('--no-renders')) {
        // An update by hand while a setup is asked for: the setup isn't kept waiting behind the build, and the update
        // goes through (both once deadlocked — the update's own re-setup waited for the queue the update held).
        await run(`window.__upd = window.stitch.invoke('studioApps:checkUpdates', 'openfield').then(() => 'done', (e) => String(e)); return true`)
        await new Promise((r) => setTimeout(r, 20_000))
        const t = Date.now()
        const again = await watched('a setup during an update', `try { return await window.stitch.invoke('studioApps:setup', 'reangle') } catch (e) { return { error: String(e) } }`, 'reangle', 10, 4)
        check(`a setup during an update isn't held up (${Math.round((Date.now() - t) / 1000)} s)`, again?.ready === true && Date.now() - t < 180_000, JSON.stringify(again).slice(0, 300))
        const upd = await watched('openfield updating', `return await window.__upd`, 'openfield', 30, 6)
        const of = await run(`return (await window.stitch.invoke('studioApps:status')).apps.find((a) => a.id === 'openfield')`)
        check(`an update by hand goes through (${of?.version}, ${of?.update?.state})`, upd === 'done' && ['ready', 'idle'].includes(of?.update?.state) && !of?.update?.error, JSON.stringify({ upd, update: of?.update }).slice(0, 300))
        const s = await watched('openfield after its update', `try { return await window.stitch.invoke('studioApps:start', 'openfield') } catch (e) { return { error: String(e) } }`, 'openfield', 15, 5)
        check('…and the updated app runs', s?.state === 'running', JSON.stringify(s?.error ?? s?.state).slice(0, 300))
        await run(`await window.stitch.invoke('studioApps:stop', 'openfield'); return true`)
      }
      if (real) {
        // A package the running ComfyUI has loaded can't be replaced on Windows (VideoHelperSuite's opencv over the
        // cv2.pyd another pack had imported: "Access is denied"), so a pack's install goes again with ComfyUI stopped
        // for a moment. Made to happen for sure: VideoHelperSuite is loaded (cv2.pyd open) and asks for another opencv.
        const site = join(work, 'comfy-engine', 'venv', 'Lib', 'site-packages')
        const vhs = join(work, 'studio-apps', 'nodes', 'ComfyUI-VideoHelperSuite')
        const recFile = join(work, 'studio-apps', 'nodes', '.stitch.json')
        let held = false
        try {
          closeSync(openSync(join(site, 'cv2', 'cv2.pyd'), 'r+'))
        } catch (e) {
          held = e.code !== 'ENOENT'
        }
        if (held && existsSync(join(vhs, 'requirements.txt')) && existsSync(recFile)) {
          writeFileSync(join(vhs, 'requirements.txt'), 'opencv-python==4.12.0.88\n')
          const rec = JSON.parse(readFileSync(recFile, 'utf8'))
          rec['ComfyUI-VideoHelperSuite'] = { ...rec['ComfyUI-VideoHelperSuite'], reqs: false }
          writeFileSync(recFile, JSON.stringify(rec, null, 2))
          const t2 = Date.now()
          const r = await watched('a package ComfyUI has open', `try { return await window.stitch.invoke('studioApps:setup', 'openfield') } catch (e) { return { error: String(e) } }`, 'openfield', 15, 6)
          const said = await run(`return (await window.stitch.invoke('studioApps:logs', 'openfield')).join('\\n')`)
          check(`a package ComfyUI has open installs with ComfyUI stopped for a moment (${Math.round((Date.now() - t2) / 1000)} s)`, r?.ready === true && /stopped for a moment/.test(said) && readdirSync(site).some((n) => /^opencv_python-4\.12/.test(n)), JSON.stringify(r?.error ?? r).slice(0, 300))
          const back = await until(`return (await window.stitch.invoke('comfy:status')).some((c) => c.managed && c.online && c.processState === 'running') || false`, 'ComfyUI back', 180_000).catch((e) => e.message)
          check('…and ComfyUI is back, Stitch holding it', back === true, String(back))
        } else log('cv2 isn’t open in ComfyUI here — the install with ComfyUI stopped isn’t tested')
      }
      const pp = await run(`try { return await window.stitch.invoke('studioApps:setup', 'paintaplate') } catch (e) { return { error: String(e) } }`, 10 * 60_000)
      check('Paint a Plate’s node packs set up', pp?.ready === true || (pp?.packsMissing ?? []).length === 0, JSON.stringify(pp?.error ?? pp?.packsMissing))
      const models = await run(`return await window.stitch.invoke('studioApps:models', 'paintaplate')`)
      check('its models are listed with their sources', models.length >= 12 && models.filter((m) => m.core).every((m) => m.repo), `${models.length}`)
      const tool = JSON.parse(await run(`const r = await window.__agentTools.run('studio_apps', { action: 'list' }, {}); return r.text`))
      check('studio_apps lists them', tool.apps?.length === 9, JSON.stringify(tool).slice(0, 200))
      const ask = JSON.parse(await run(`const r = await window.__agentTools.run('studio_apps', { action: 'download_models', id: 'paintaplate' }, {}); return r.text`))
      check('downloading models asks first', ask.needsConfirmation === true, JSON.stringify(ask).slice(0, 200))
      await run(`location.hash = '#/studio/apps'; return true`)
      await until(`return document.body.innerText.includes('OPENjutsu') && document.body.innerText.includes('Paint a Plate')`, 'the Apps page', 15_000)
      // the cards rise in one after another
      if (shots) await new Promise((r) => setTimeout(r, 1800))
      if (shots) await shot('apps-home')
      check('the Apps page shows them', true)
    } catch (err) {
      check('studio apps', false, err.message)
    }
  }

  if (want('pages')) {
    console.log('\nevery page')
    const pages = ['/', '/stories', '/stories/new', '/stories/compose', '/characters', '/characters/studio', '/comfyui', '/generate/image', '/generate/video', '/generate/audio', '/generate/voice', '/studio', '/studio/music', '/studio/music/library/songs', '/studio/music/radio', '/studio/3d', '/studio/apps', '/studio/apps/openjutsu', '/assets', '/projects', '/trash', '/mind', '/models', '/skills', '/skills/edit/new', '/connectors', '/connectors?tab=keys', '/agents', '/settings', '/settings?tab=appearance', '/settings?tab=images', '/settings?tab=gpus', '/settings?tab=computers', '/settings?tab=engine', '/settings?tab=agents', '/settings?tab=automations', '/settings?tab=storage', '/settings?tab=backups', '/settings?tab=phone', '/settings?tab=updates']
    const broken = []
    for (const p of pages) {
      await run(`location.hash = ${JSON.stringify('#' + p)}`)
      await new Promise((r) => setTimeout(r, 1300))
      const bad = await run(`return document.body.innerText.includes('ran into a problem') || document.body.innerText.includes('needs a reload')`)
      if (bad) broken.push(p)
    }
    check(`${pages.length} pages render without their error card`, !broken.length, broken.join(', '))
  }

  // ─── What went wrong along the way ──────────────────────────────────────────
  console.log('\nlogs')
  const benign = /THREE\.WebGLProgram|X4122|ResizeObserver loop|Download the React DevTools|insufficient system resources/i
  const errs = consoleErrors.filter((e) => e && !benign.test(e))
  check('no errors in the window’s console', !errs.length, errs.slice(0, 5).join(' | '))
  const mainLog = existsSync(join(profile, 'logs', 'main.log')) ? readFileSync(join(profile, 'logs', 'main.log'), 'utf8') : ''
  const mainErrs = mainLog.split(/\r?\n/).filter((l) => / ERROR /.test(l) && !benign.test(l))
  check('no ERROR lines in main’s log', !mainErrs.length, mainErrs.slice(0, 5).join(' | '))
  console.log(`  (${llmRequests.length} requests to the mock model)`)
  ws.close()
}

try {
  await main()
} catch (err) {
  check('the run', false, err?.stack ?? err)
} finally {
  for (const c of children) {
    try {
      if (process.platform === 'win32' && c.pid) spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' })
      else c.kill('SIGKILL')
    } catch {}
  }
  llm.close()
  await new Promise((r) => setTimeout(r, 800))
  if (!has('--keep')) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  else console.log(`\nkept ${work}`)
  console.log(failures ? `\n${failures} failed` : '\nall passed')
  process.exit(failures ? 1 : 0)
}
