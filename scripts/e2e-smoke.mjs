// End-to-end smoke test of the real app, without a GPU or any of the user's services: starts a stand-in ComfyUI
// (scripts/mock-comfyui.mjs) and a scripted OpenAI-compatible text model, builds a development snapshot of Stitch,
// launches it on a throwaway profile (every default connector off, no managed ComfyUI, no discovery) and drives it
// through the window like a person would: an image through the job queue into the library, that picture animated (FastH3),
// a 20 s long scene (two clips, the second on H3 Reference from the first's last frame, joined), a chat turn, a story
// made, started and played, then every page visited — any page that shows its error card, any error in the window's console
// and any ERROR in main's log fails the run.
//   node scripts/e2e-smoke.mjs [--skip-build] [--keep] [--only image,canvas,canvas-ui,video,scene,chat,voice,plan,story,info,ocr,serve,apps,pages] [--ocr <folder with det.onnx, rec.onnx, rec.yml>] [--shots <dir>]
// (without --ocr the text reader is only asked whether it's installed — nothing downloads)
//   --real-llm <OpenAI-compatible base URL> --real-llm-model <id> --only info-real  — a story played on a real text model
//   with the INFO box (the narrator keeping it, then Stitch), every box printed for a person to judge
//   --real-comfy [--models <folder>] [--gpu <n>] [--video]  — on this PC's GPU instead of the stand-in: Stitch sets up
//   its own ComfyUI in the run's folder (step `engine`: uv, Python, PyTorch for this GPU — from uv's cache when it has
//   them) and runs it on GPU n (default 1), with <folder> (a models home: diffusion_models/, vae/…) read as the user's
//   models; the `apps` step then sets every studio app up against it (their node packs' Python packages into that
//   ComfyUI), opens Paint a Plate's and ComfyArt's pages (ComfyArt installed from the Comfy Registry through ComfyUI
//   Manager), renders one of Freefield's apps through Stitch's queue and one through Freefield's own server, and
//   checks both land in the library (`--download`: FLUX.3 Klein, the model 60+ of Freefield's apps need, fetched
//   through Stitch's Models download into <folder> first). Use with --only engine,apps.
//   --amd --only engine  — a ROG Flow Z13 stood in for (STITCH_GPUS_FAKE: one Radeon 8060S): Stitch sets its ComfyUI up
//   on AMD's PyTorch for ROCm with that chip's kernels (≈4 GB from AMD's index, uv's cache after the first time), lists
//   the Radeon, offers llama.cpp's ROCm build — and, with no Radeon in this PC, runs ComfyUI on the processor. No GPU
//   is used. On a real AMD PC the same thing on its own card is `--real-comfy --gpu 0 --only engine,image`.
//   --real-comfy … --only engine,image,clip [--clip-recipe h3-fast] [--clip-seconds 5] [--clip-quality auto|draft|balanced|best]
//   [--clip-picture <file>] [--clip-params '{"sparse":false}'] — a real clip from the picture the image step made (without that step: the picture given,
//   else Stitch's logo; a reference model such as h3-reference gets it as its reference picture, other models as their
//   first frame), on this PC's card (only with the user's OK): how long it took,
//   ComfyUI's own speed lines, how much of the card's own memory and of memory borrowed from the PC was in use at the
//   most, and how little memory the PC had left. For comparing ways of running ComfyUI on a card:
//   [--comfy-args "--disable-dynamic-vram"] (more options for the ComfyUI Stitch starts) and
//   [--comfy-env "COMFYUI_ENABLE_MIOPEN=1;STITCH_COMFY_CARD=off"] (its environment; also Stitch's own dev switches).
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { freemem, tmpdir } from 'node:os'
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
const amd = has('--amd')
const real = has('--real-comfy') || amd
const userModels = arg('--models') ? resolve(arg('--models')) : ''
const realGpu = Number(arg('--gpu') ?? (amd ? 0 : 1))
const comfyArgs = arg('--comfy-args') ?? ''
const comfyEnv = Object.fromEntries((arg('--comfy-env') ?? '').split(';').map((kv) => kv.trim()).filter((kv) => kv.includes('=')).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]))
const clipRecipe = arg('--clip-recipe') ?? 'h3-fast'
const clipSeconds = Number(arg('--clip-seconds') ?? 5)
const clipQuality = arg('--clip-quality') ?? 'auto'
const clipPicture = arg('--clip-picture') ? resolve(arg('--clip-picture')) : ''
// --clip-params '{"quality":0.6,"sparse":false}': more of the recipe's own settings for the clip. A quality preset sets
// size, attention and steps itself: pass --clip-quality custom for these to be what counts.
const clipParams = arg('--clip-params') ? JSON.parse(arg('--clip-params')) : {}
/** The ROG Flow Z13's graphics as Windows lists them, with 32 GB set aside. */
const Z13 = { adapters: [{ name: 'AMD Radeon(TM) 8060S Graphics', vendorId: 0x1002, deviceId: 0x1586, luid: '000000000000aaaa', dedicated: 32 * 2 ** 30, shared: 16 * 2 ** 30, used: 2 ** 30, usedShared: 0, util: 3 }] }
// A real text model for the steps that want one (info-real): an OpenAI-compatible server and the model's id there.
const realLlm = arg('--real-llm') ?? ''
const realLlmModel = arg('--real-llm-model') ?? ''
// --haru <dir>: Haru's real folder (an install there, the model loaded on the GPU — only with the user's OK)
const haruDir = arg('--haru') ? resolve(arg('--haru')) : ''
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
let passageNo = 0
function reply(body) {
  const system = String(body.messages?.find((m) => m.role === 'system')?.content ?? '')
  const lastText = String(body.messages?.at(-1)?.content ?? '')
  // The Infinite Canvas: the Script & Storyboard node's writer and its prompt composer.
  if (/You are a storyboard artist and cinematographer/.test(system))
    return JSON.stringify({
      style: 'Moody teal and amber, painterly',
      assets: [{ type: 'character', name: 'Keeper', description: 'an old lighthouse keeper in a yellow coat' }, { type: 'scene', name: 'Lamp room', description: 'a glass lamp room at the top of the tower' }],
      shots: [
        { duration: 5, description: 'The keeper climbs the last steps.', shot_design: 'Wide Shot', lighting: 'dusk', dialogue: [], sound: 'wind', camera: 'slow push-in', assets: ['Keeper'] },
        { duration: 6, description: 'He lights the great lamp.', shot_design: 'Close-Up', lighting: 'warm glow', dialogue: [{ kind: 'dialogue', speaker: 'Keeper', text: 'There you are.' }], sound: 'a click, a hum', camera: 'static', assets: ['Keeper', 'Lamp room'] }
      ]
    })
  if (/You write prompts for image and video models from storyboard shots/.test(system)) return JSON.stringify({ image_prompt: 'composed picture prompt', video_prompt: 'composed motion prompt' })
  // The canvas panel's prompt tools: the negative prompt, a new prompt written for the node, Enhance.
  if (/You write the negative prompt for/.test(system)) return 'blurry, watermark, lowres'
  if (/Rewrite the user idea as a single rich image-generation prompt/.test(system)) return /surprise me|built on what's connected/.test(lastText) ? 'a lighthouse on a cliff at dusk, written by the mock model' : `enhanced: ${lastText.split('\n').at(-1)}`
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
  if (/You keep the INFO box of an interactive story/.test(system))
    return [
      '```INFO',
      '**TURN:** 99 | DATE: 05/07/2323 | LOCATION: The Valley Road | TIME: Midnight | WEATHER: Rain',
      'Alias: None (Civilian Identity: the Wanderer)',
      'Ability: Keen Sight — C Rank (Sees Through Rain)',
      'Health: 40% (Wounded Arm)',
      'Inventory: Rope, Torch',
      'Relationships: Mira: 70 (Trusting), Bren (The Smith): 20 (Owes You)',
      '```'
    ].join('\n')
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
  if (/Your own moment — nobody asked you anything/.test(lastText)) {
    if (quietNext) return '<quiet>'
    return 'Still here, by the way — no rush.'
  }
  if (body.response_format?.type === 'json_object' || /json only|answer with json|reply with json/i.test(system)) return '{}'
  if (/title/i.test(system) && (body.max_tokens ?? 999) < 200) return 'Smoke test'
  // a chat agent's request offers its tools; the narrator's doesn't (each passage its own: Retry makes a new version).
  // Asked for the INFO box, it opens with one, the turn it was given filled in.
  if (!body.tools?.length && /narrat|story|adventure/i.test(system)) {
    const n = ++passageNo
    const passage = `${PASSAGE.slice(0, -1)} (${n}).`
    const turn = lastText.match(/This is turn (\d+)\./)?.[1]
    if (!turn) return passage
    return [
      '```INFO',
      `TURN: ${turn} | DATE: 05/07/2323 | LOCATION: The Ridge (Above the Valley, Eden Reach) | TIME: ${n}:00 PM | WEATHER: Storm Rolling In`,
      'Alias: None (Civilian Identity: the Wanderer)',
      'Ability: Keen Sight — C Rank (Sees Through Rain)',
      'Health: 100% (Rested)',
      'Occupation: Courier / Registered C-Rank',
      'Inventory: Rope, Torch, 30 Credits',
      `Relationships: Mira: ${40 + 10 * Number(turn)} (Wary/Curious), Bren (The Smith): 20 (Owes You)`,
      '```',
      '',
      passage
    ].join('\n')
  }
  return 'Hello from the mock model — everything is working.'
}
/** The Canvas Agent builds once (a canvas_edit call), then answers in words. */
function agentCall(body) {
  const system = String(body.messages?.find((m) => m.role === 'system')?.content ?? '')
  if (!/You are the Canvas Agent/.test(system) || !body.tools?.some((t) => t.function?.name === 'canvas_edit')) return null
  if ((body.messages ?? []).some((m) => m.role === 'tool')) return null
  return { name: 'canvas_edit', arguments: JSON.stringify({ operations: [{ op: 'add_node', node_type: 'text', client_id: 'brief', content: 'Agent brief: a lighthouse at dusk' }, { op: 'add_node', node_type: 'image', client_id: 'pic', label: 'Agent picture', prompt: 'a lighthouse at dusk' }, { op: 'add_connection', source: 'brief', target: 'pic' }] }) }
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
    const tool = agentCall(body)
    if (tool && body.stream) {
      llmRequests.push({ all: '', full: '', last: '', system: 'canvas agent', reply: `tool ${tool.name}` })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_canvas', type: 'function', function: { name: tool.name, arguments: tool.arguments } }] } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } })}\n\n`)
      return res.end('data: [DONE]\n\n')
    }
    const text = reply(body)
    llmRequests.push({ all: (body.messages ?? []).map((m) => String(m.content ?? '')).join('\n\n'), full: String(body.messages?.[0]?.content ?? ''), last: String(body.messages?.at(-1)?.content ?? ''), system: String(body.messages?.[0]?.content ?? '').slice(0, 80), reply: text.slice(0, 40), laws: /## The Laws/.test(String(body.messages?.[0]?.content ?? '')), felt: (body.messages ?? []).some((m) => /\[Your inner sense right now/.test(String(m.content ?? ''))), elsewhere: (body.messages ?? []).some((m) => /what you remember of them lately|your other conversations lately/.test(String(m.content ?? ''))), remembered: /## What you remember about[\s\S]*sister is called Mia/.test(String(body.messages?.[0]?.content ?? '')), pastChats: /## Your other conversations lately/.test(String(body.messages?.[0]?.content ?? '')), temperature: body.temperature })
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
  const extPort = await freePort()
  mkdirSync(join(profile, 'data'), { recursive: true })
  writeFileSync(
    join(profile, 'data', 'settings.json'),
    JSON.stringify({
      libraryDir: slash(join(work, 'library')),
      onboardingDone: true,
      defaultLlm: realLlm ? { connectorId: 'real-llm', model: realLlmModel } : { connectorId: 'mock-llm', model: 'mock' },
      gpu: real ? { enabled: [realGpu], managed: true, videoSplit: 'off' } : { enabled: [], managed: false },
      // the user's models home is this run's (a download with --download lands there and stays the user's)
      ...(real ? { comfyEngine: { autoUpdate: false }, ...(userModels ? { modelsDir: slash(userModels) } : {}) } : {}),
      // the background updater stays out of the timings (an update by hand is its own check)
      studioApps: { autoUpdate: false },
      agents: { dsh: { enabled: false, autoStart: false }, resume: false, external: { on: true, port: extPort } },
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
      // Stitch's llama.cpp engine, with no model and no build (STITCH_LLAMA_NO_INSTALL): the textload step's
      llamacpp: { id: 'llamacpp', name: 'llama.cpp', category: 'llm', kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8480/v1', hasKey: true, enabled: true, createdAt: now, models: [] },
      ...(realLlm ? { 'real-llm': { id: 'real-llm', name: 'Real model', category: 'llm', kind: 'openai-compatible', baseUrl: realLlm, hasKey: false, enabled: true, createdAt: now, models: [{ id: realLlmModel, name: realLlmModel, contextLength: 32768 }] } } : {}),
      'mock-llm': { id: 'mock-llm', name: 'Mock model', category: 'llm', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${llmPort}/v1`, hasKey: false, enabled: true, createdAt: now, models: [{ id: 'mock', name: 'mock', contextLength: 32768 }, { id: 'mock-2', name: 'mock 2', contextLength: 32768 }] },
      // --amd: the layout an AMD PC had before Stitch knew its card — one ComfyUI on the processor.
      ...(amd ? { 'comfy-cpu': { id: 'comfy-cpu', name: 'ComfyUI · CPU', category: 'comfy', url: 'http://127.0.0.1:18290', roles: [], enabled: true, createdAt: now, managed: { port: 18290 } } } : {}),
      ...(real ? {} : { 'mock-comfy': { id: 'mock-comfy', name: 'Mock ComfyUI', category: 'comfy', url: `http://127.0.0.1:${comfyPort}`, roles: [], enabled: true, createdAt: now } })
    })
  )

  // --only haru: voice chat's listening "installed" in the throwaway profile (marker files only — nothing runs), so the
  // voice chat window shows Haru's own setup card. Haru itself lives in the run's folder (STITCH_HARU_DIR), never ~/.stitch.
  const fakeVoice = !!only?.has('haru')
  if (fakeVoice) {
    const ve = join(profile, 'voice-engine')
    // (venv/Lib/site-packages/onnxruntime: the listening tools count as there only with the recognizer's runtime)
    for (const f of ['venv/Scripts/python.exe', 'venv/Lib/site-packages/onnxruntime/__init__.py', 'realtime-models/parakeet/config.json', 'realtime-models/parakeet/vocab.txt', 'realtime-models/parakeet/nemo128.onnx', 'realtime-models/parakeet/decoder_joint-model.int8.onnx', 'realtime-models/parakeet/encoder-model.int8.onnx', 'realtime-models/smart-turn/smart-turn-v3.2-cpu.onnx', 'realtime-models/silero/onnx/model.onnx']) {
      mkdirSync(dirname(join(ve, f)), { recursive: true })
      writeFileSync(join(ve, f), '')
    }
    writeFileSync(join(ve, 'install.json'), JSON.stringify({ installedAt: now, torch: '0', engines: { kokoro: { version: '0', installedAt: now, packages: [] } } }))
    writeFileSync(join(ve, 'voice-chat.json'), JSON.stringify({ packages: [], bytes: 0, versions: {}, installedAt: now }))
  }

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
  const env = { ...process.env, STITCH_CODEX_PATH: join(work, 'codex.cmd'), MOCK_CODEX_LOG: join(work, 'codex.log'), STITCH_USERDATA: slash(profile), STITCH_DISCOVERY_OFF: '1', STITCH_STRATA_NO_DEFAULT_PORT: '1', STITCH_NO_NOTIFY: '1', STITCH_NO_WATCHDOG: '1', STITCH_LLAMA_NO_INSTALL: '1', STITCH_COMFY_ENGINE: slash(join(work, 'comfy-engine')), STITCH_COMFY_BASE_PORT: '18290', STITCH_STUDIO_APPS: slash(join(work, 'studio-apps')), STITCH_HARU_DIR: slash(haruDir || join(work, 'haru')), STITCH_OCR_DIR: slash(ocrModels || join(work, 'ocr')), ...(amd ? { STITCH_GPUS_FAKE: JSON.stringify(Z13) } : {}), ...(comfyArgs ? { STITCH_COMFY_ARGS: comfyArgs } : {}), ...comfyEnv }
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
      if (amd) {
        const before = await until(`const c = (await window.stitch.invoke('comfy:status')).filter((x) => x.managed).map((x) => x.connectorId); return c.includes('comfy-gpu0') ? c : false`, 'the layout rebuilt for the card', 30_000).catch((e) => e.message)
        check('a PC that only had the processor’s ComfyUI gets one for its card at start, by itself', Array.isArray(before) && before.includes('comfy-gpu0') && !before.includes('comfy-cpu'), JSON.stringify(before))
      }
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
      check(amd ? 'it runs' : `it runs on GPU ${realGpu}`, up === 'ready', up)
      if (amd) {
        const inst = st.installed ?? {}
        check('its PyTorch is AMD’s ROCm build with the Z13 chip’s kernels', inst.variant === 'rocm' && /\+rocm/.test(inst.torch ?? '') && inst.extras === 'device-gfx1151', JSON.stringify(inst))
        check('no Radeon in this PC: recorded as not seen, so nothing pretends', inst.gpuSeen === false, JSON.stringify(inst))
        const cards = await run(`return await window.stitch.invoke('gpu:list')`)
        check('the GPU list has the Radeon 8060S as an AMD card that shares the PC’s memory', cards?.length === 1 && cards[0].vendor === 'amd' && cards[0].gfx === 'gfx1151' && cards[0].integrated === true && cards[0].memoryMB === 32768, JSON.stringify(cards))
        const eng = await run(`return await window.stitch.invoke('comfyEngine:status')`)
        check('the engine knows this PC runs ROCm', eng?.backend === 'rocm' && eng.gpu === true, JSON.stringify({ backend: eng?.backend, gpu: eng?.gpu }))
        const con = await run(`return (await window.stitch.invoke('comfy:status')).filter((x) => x.managed).map((x) => ({ id: x.connectorId, name: x.name, online: x.online }))`)
        check('one ComfyUI, named after the card', con?.length === 1 && con[0].id === 'comfy-gpu0' && /Radeon 8060S/.test(con[0].name), JSON.stringify(con))
        const said = await run(`const c = (await window.stitch.invoke('comfy:status')).find((x) => x.managed); return c ? (await window.stitch.invoke('comfy:logs', c.connectorId)).join('\\n') : ''`)
        check('it was started on the processor (its PyTorch saw no GPU)', /Device: cpu/i.test(said) && !/Traceback/.test(said), (said.match(/.*(Device|Traceback|Error).*/gi) ?? []).slice(0, 4).join(' | '))
        const rt = await run(`return await window.stitch.invoke('llama:runtime')`)
        const fl = Object.fromEntries((rt?.flavors ?? []).map((f) => [f.value, f]))
        check('the text engine offers Vulkan (its pick) and ROCm, and no CUDA', rt?.auto === 'vulkan' && fl.vulkan?.ok && fl.rocm?.ok && !fl.cuda13?.ok && !fl.cuda12?.ok, JSON.stringify({ auto: rt?.auto, flavors: rt?.flavors }))
        const haru = await run(`return await window.stitch.invoke('voice:haruStatus')`).catch((e) => ({ error: String(e) }))
        check('Haru says it needs an NVIDIA card', haru?.fits === false && /NVIDIA/.test(haru?.why ?? ''), JSON.stringify({ fits: haru?.fits, why: haru?.why, error: haru?.error }))
      }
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
        real ? 'Qwen Image 2.1 on this PC’s ComfyUI (its files in --models)' : 'Qwen Image on the mock ComfyUI',
        real ? 180_000 : 60_000
      )
      check('a recipe is available on the mock ComfyUI', !!ready, ready)
      const jobId = await run(`const g = window.__stores.useGen.getState(); const jobs = await g.submit({ recipeId: 'qwen21-t2i', params: { prompt: 'e2e: a lighthouse at dusk', aspect: '1:1' }, origin: { type: 'generate', id: 'image' } }); return jobs[0]?.id`)
      check('Generate queued a job', !!jobId, jobId)
      // (a real GPU reads 17 GB of weights before its first step: the stand-in's minute isn't enough)
      const tJob = Date.now()
      const done = await until(`const g = window.__stores.useGen.getState(); const j = g.jobs['${jobId}']; return j && (j.status === 'done' || j.status === 'error' || j.status === 'canceled') ? { status: j.status, outputs: j.outputs, error: j.error } : false`, 'the job finishing', real ? 30 * 60_000 : 60_000)
      if (real) {
        // What the card did, for a person to read: ComfyUI's own lines about the model, its speed and the render's time.
        const said = await run(`const c = (await window.stitch.invoke('comfy:status')).find((x) => x.managed); return c ? await window.stitch.invoke('comfy:logs', c.connectorId) : []`).catch(() => [])
        log(`the first picture took ${Math.round((Date.now() - tJob) / 1000)} s`)
        for (const l of said.filter((x) => /it\/s|s\/it|Prompt executed|Requested to load|loaded (completely|partially)|Device:|Total VRAM|kitchen|quant|Traceback|Error/i.test(x)).slice(-24)) console.log(`     ${l.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 260)}`)
      }
      check('the job finished', done.status === 'done', JSON.stringify(done))
      const file = await run(`const S = window.__stores; await S.loadCollection('assets', true); const a = S.db.get('assets', ${JSON.stringify(done.outputs?.[0] ?? '')}); if (!a) return { found: false }; const r = await fetch(S.fileUrl(a.path)); return { found: true, kind: a.kind, ok: r.ok, bytes: (await r.arrayBuffer()).byteLength }`)
      check('the picture is in the library and loads', file.found && file.ok && file.bytes > 100 && file.kind === 'image', JSON.stringify(file))
      const described = await run(`return window.__stores.db.get('assets', ${JSON.stringify(done.outputs?.[0] ?? '')})?.description ?? null`)
      check('it carries a description for text models', typeof described === 'string' && /Picture/.test(described) && /lighthouse/.test(described), described)
      picture = done.outputs?.[0]
      // Regenerate: the same request with a new seed, back in Generate's feed
      const again = JSON.parse(await run(`const r = await window.__agentTools.run('regenerate', { asset: ${JSON.stringify(picture ?? '')} }, {}); return r.text`, 60_000))
      check('Regenerate queues it again', Array.isArray(again.queued) && again.queued.length === 1, JSON.stringify(again))
      const redone = await until(`const g = window.__stores.useGen.getState(); const j = g.jobs['${again.queued?.[0] ?? ''}']; return j && (j.status === 'done' || j.status === 'error') ? { status: j.status, outputs: j.outputs, origin: j.origin, prompt: j.params.prompt, seed: j.params.seed } : false`, 'the regenerated job finishing', real ? 30 * 60_000 : 60_000)
      if (real) {
        const said = await run(`const c = (await window.stitch.invoke('comfy:status')).find((x) => x.managed); return c ? await window.stitch.invoke('comfy:logs', c.connectorId) : []`).catch(() => [])
        for (const l of said.filter((x) => /it\/s|s\/it|Prompt executed/i.test(x)).slice(-3)) console.log(`     again: ${l.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 200)}`)
      }
      check('…with the same prompt and origin, a new seed, into the library', redone.status === 'done' && redone.outputs?.length === 1 && redone.outputs[0] !== picture && redone.prompt === 'e2e: a lighthouse at dusk' && redone.origin?.type === 'generate' && (redone.seed === undefined || redone.seed === -1), JSON.stringify(redone))
    } catch (err) {
      check('image flow', false, err.message)
    }
  }

  if (want('canvas')) {
    console.log('\nthe Infinite Canvas')
    try {
      const made = JSON.parse(await run(`return (await window.__agentTools.run('canvas', { action: 'create', title: 'e2e canvas' }, {})).text`))
      check('a canvas was made and opened', !!made.canvas, JSON.stringify(made))
      const cid = made.canvas
      await until(`return location.hash.includes('/canvas/${cid}') && !!document.querySelector('.react-flow__pane')`, 'the canvas editor', 30_000)
      const ops = [
        { op: 'add_node', node_type: 'text', client_id: 'idea', content: 'A lighthouse keeper at dusk' },
        { op: 'add_node', node_type: 'image', client_id: 'key', prompt: 'e2e canvas: the lamp room', recipe_id: 'qwen21-t2i', params: { aspect: '16:9' } },
        { op: 'add_node', node_type: 'video', client_id: 'clip', prompt: 'the great lamp turns on', recipe_id: 'h3-fast', mode: 'frames', params: { duration: 3 } },
        { op: 'add_connection', source: 'idea', target: 'key' },
        { op: 'add_connection', source: 'key', target: 'clip', role: 'first' }
      ]
      const edit = JSON.parse(await run(`return (await window.__agentTools.run('canvas_edit', { canvas: '${cid}', operations: ${JSON.stringify(ops)} }, {})).text`))
      check('canvas_edit added three nodes and connected them', edit.added?.length === 3 && !edit.problems, JSON.stringify(edit))
      const ids = edit.ids ?? {}
      const drawn = await until(`const n = document.querySelectorAll('.react-flow__node').length; const e = document.querySelectorAll('.react-flow__edge').length; return n >= 3 && e >= 2 ? { n, e } : false`, 'the nodes on screen', 20_000).catch((e) => ({ error: e.message }))
      check('the editor draws them (nodes and connections)', !drawn.error, JSON.stringify(drawn))
      // the picture: rendered through the queue, landed on its node by main
      const pic = JSON.parse(await run(`return (await window.__agentTools.run('canvas_run', { canvas: '${cid}', nodes: [${JSON.stringify(ids.key)}], wait: true }, {})).text`, 120_000))
      check('canvas_run rendered the picture', pic.assets?.length === 1 && !pic.error, JSON.stringify(pic).slice(0, 300))
      const keyNode = await until(`const S = window.__stores; await S.loadCollection('canvases', true); const n = S.db.get('canvases', '${cid}')?.nodes.find((x) => x.id === ${JSON.stringify(ids.key)}); return n?.data.assetId && n.data.run?.status === 'done' ? { asset: n.data.assetId, takes: n.data.takes?.length } : false`, 'the picture on its node', 30_000).catch((e) => ({ error: e.message }))
      check('…and it landed on its node (main’s hook)', !keyNode.error && keyNode.takes === 1, JSON.stringify(keyNode))
      const sent = await run(`const j = Object.values(window.__stores.useGen.getState().jobs).find((x) => x.origin?.type === 'canvas' && x.origin.sub === ${JSON.stringify(ids.key)}); return j ? { prompt: j.params.prompt, origin: j.origin } : null`)
      check('its prompt carried the connected writing first', typeof sent?.prompt === 'string' && sent.prompt.startsWith('A lighthouse keeper at dusk') && sent.prompt.includes('the lamp room'), JSON.stringify(sent))
      // the clip: Frames to Video from that picture as its First Frame
      const clip = JSON.parse(await run(`return (await window.__agentTools.run('canvas_run', { canvas: '${cid}', nodes: [${JSON.stringify(ids.clip)}], wait: true }, {})).text`, 180_000))
      check('canvas_run rendered the clip', clip.assets?.length >= 1 && !clip.error, JSON.stringify(clip).slice(0, 300))
      const clipJob = await run(`const j = Object.values(window.__stores.useGen.getState().jobs).find((x) => x.origin?.type === 'canvas' && x.origin.sub === ${JSON.stringify(ids.clip)}); return j ? { firstFrame: j.params.firstFrame, recipe: j.recipeId } : null`)
      check('…starting on the connected picture (First Frame)', clipJob?.firstFrame === keyNode.asset, JSON.stringify(clipJob))
      const clipNode = await until(`const S = window.__stores; await S.loadCollection('canvases', true); const n = S.db.get('canvases', '${cid}')?.nodes.find((x) => x.id === ${JSON.stringify(ids.clip)}); return n?.data.assetId ? n.data.assetId : false`, 'the clip on its node', 30_000).catch((e) => ({ error: e.message }))
      check('…and it landed on its node', typeof clipNode === 'string', JSON.stringify(clipNode))
      // the panel under a selected node
      await run(`const el = document.querySelector('.react-flow__node[data-id=${JSON.stringify(ids.key)}]'); const o = { bubbles: true, cancelable: true, view: window, button: 0 }; el?.dispatchEvent(new MouseEvent('mousedown', o)); el?.dispatchEvent(new MouseEvent('mouseup', o)); el?.dispatchEvent(new MouseEvent('click', o)); return true`)
      const panel = await until(`return document.querySelector('[aria-label="Generate image"]') ? true : false`, 'the picture node’s panel', 10_000).catch((e) => e.message)
      check('selecting a node shows its generator panel', panel === true, panel)
      if (shots) await shot('canvas')
      const looked = JSON.parse(await run(`return (await window.__agentTools.run('canvas', { canvas: '${cid}' }, {})).text`))
      check('canvas read describes it for agents', /e2e canvas/.test(looked.description ?? '') && /First Frame/.test(looked.description ?? ''), (looked.description ?? '').slice(0, 300))
      await run(`location.hash = '#/canvas'`)
      const listed = await until(`return document.body.innerText.includes('e2e canvas') && document.body.innerText.includes('All Projects')`, 'the projects page', 15_000).catch((e) => e.message)
      check('the projects page lists it', listed === true, listed)
      if (shots) await shot('canvas-projects')
      const gone = JSON.parse(await run(`return (await window.__agentTools.run('canvas', { action: 'delete', canvas: '${cid}', confirm: true }, {})).text`))
      const trashed = await until(`const S = window.__stores; await S.loadCollection('trash', true); return S.db.all('trash').some((t) => t.title === 'e2e canvas')`, 'the canvas in the Trash', 15_000).catch((e) => e.message)
      check('deleting it puts it in the Trash', !!gone.deleted && trashed === true, `${JSON.stringify(gone)} ${trashed}`)
    } catch (err) {
      check('canvas flow', false, err.message)
    }
  }

  if (want('canvas-ui')) {
    console.log('\nthe Infinite Canvas, button by button (real mouse and keyboard)')
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const visible = `(e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' }`
    const byLabel = (label) => `[...document.querySelectorAll('[aria-label]')].filter(${visible}).find((e) => e.getAttribute('aria-label') === ${JSON.stringify(label)})`
    const byText = (text, sel = 'button, [role=menuitem], [role=tab], [role=option], a, label, span, div') => `[...document.querySelectorAll(${JSON.stringify(sel)})].filter(${visible}).find((e) => e.textContent.trim() === ${JSON.stringify(text)})`
    const byTextIn = (scope, text, sel = 'button, [role=menuitem]') => `[...document.querySelectorAll(${JSON.stringify(scope)})].flatMap((x) => [...x.querySelectorAll(${JSON.stringify(sel)})]).filter(${visible}).find((e) => e.textContent.trim().includes(${JSON.stringify(text)}))`
    const nodeEl = (id) => `document.querySelector('.react-flow__node[data-id=${JSON.stringify(id)}]')`
    const rectOf = (expr) => run(`const el = ${expr}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, t: r.top, w: r.width, h: r.height }`)
    const mouse = (type, x, y, o = {}) => call('Input.dispatchMouseEvent', { type, x, y, button: o.button ?? 'left', buttons: type === 'mouseReleased' ? 0 : o.button === 'right' ? 2 : 1, clickCount: o.clickCount ?? 1, modifiers: o.modifiers ?? 0 })
    const clickAt = async (x, y, o = {}) => {
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: o.modifiers ?? 0 })
      await mouse('mousePressed', x, y, o)
      await mouse('mouseReleased', x, y, o)
      await sleep(o.wait ?? 350)
    }
    const click = async (expr, o = {}) => {
      const r = await rectOf(expr)
      if (!r) throw new Error(`nothing to click: ${o.what ?? expr.slice(0, 120)}`)
      const x = o.at ? r.l + o.at.x : r.x
      const y = o.at ? r.t + o.at.y : r.y
      // a person can only click what they can see: something staying on top of it (a pop-out, an overlay) fails the
      // step; a toast fading or a dialog closing is waited out
      const coverOf = () => run(`const el = ${expr}; const h = document.elementFromPoint(${x}, ${y}); if (!el || !h || el === h || el.contains(h)) return null; return (h.getAttribute('aria-label') || h.textContent || '').trim().slice(0, 60) + ' <' + h.tagName.toLowerCase() + '.' + String(h.className?.baseVal ?? h.className ?? '').split(' ').slice(0, 3).join('.') + '>'`)
      let cover = await coverOf()
      for (let k = 0; cover && k < 16; k++) {
        await sleep(400)
        cover = await coverOf()
      }
      if (cover) throw new Error(`${o.what ?? expr.slice(0, 80)} is covered by ${cover}`)
      await clickAt(x, y, o)
      return r
    }
    const clickNode = async (nid, o = {}) => {
      // retried for a few seconds: a dialog fading out, the canvas sliding into place
      let pt = null
      for (let k = 0; !pt && k < 16; k++) {
        if (k) await sleep(400)
        pt = await run(`const el = document.querySelector('.react-flow__node[data-id=' + JSON.stringify(${JSON.stringify(nid ?? '')}) + ']'); if (!el) return null; const r = el.getBoundingClientRect()
        for (let y = r.top + 24; y < r.bottom - 8; y += 18) for (let x = r.left + 24; x < r.right - 8; x += 18) { const h = document.elementFromPoint(x, y); if (h && h.closest('.react-flow__node') === el && !h.closest('button, input, textarea, .react-flow__handle')) return { x, y } }
        return null`)
      }
      if (!pt) throw new Error(`node ${nid} isn't on screen where it can be clicked`)
      await clickAt(pt.x, pt.y, o)
    }
    const fitAll = async () => {
      await key('Escape')
      const p = await paneSpot().catch(() => null)
      if (p) await clickAt(p.x, p.y)
      await key('0')
      await sleep(500)
    }
    const noDialog = () => until(`return ![...document.querySelectorAll('[role=dialog], [role=alertdialog]')].some((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }) && document.body.style.pointerEvents !== 'none'`, 'the dialog closing', 6000)
    const dblAt = async (x, y) => {
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      await mouse('mousePressed', x, y, { clickCount: 1 })
      await mouse('mouseReleased', x, y, { clickCount: 1 })
      await mouse('mousePressed', x, y, { clickCount: 2 })
      await mouse('mouseReleased', x, y, { clickCount: 2 })
      await sleep(400)
    }
    const drag = async (from, to, steps = 12) => {
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y })
      await mouse('mousePressed', from.x, from.y)
      for (let k = 1; k <= steps; k++) await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + ((to.x - from.x) * k) / steps, y: from.y + ((to.y - from.y) * k) / steps, buttons: 1 })
      await mouse('mouseReleased', to.x, to.y)
      await sleep(450)
    }
    const VK = { Enter: 13, Escape: 27, Delete: 46, Backspace: 8, Tab: 9, '0': 48, '=': 187, '-': 189, a: 65, c: 67, d: 68, g: 71, h: 72, v: 86, z: 90 }
    const key = async (k, modifiers = 0) => {
      const code = k.length === 1 ? (/[a-z]/.test(k) ? `Key${k.toUpperCase()}` : k === '0' ? 'Digit0' : k === '=' ? 'Equal' : 'Minus') : k
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: VK[k] ?? 0, modifiers })
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: VK[k] ?? 0, modifiers })
      await sleep(350)
    }
    const type = async (text) => {
      await call('Input.insertText', { text })
      await sleep(250)
    }
    const CTRL = 2
    const SHIFT = 8
    const doc = () => run(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]?.split(/[?#]/)[0]; return id ? S.db.get('canvases', id) ?? null : null`)
    const nodesNow = async () => (await run(`return [...document.querySelectorAll('.react-flow__node')].map((e) => ({ id: e.getAttribute('data-id'), type: [...e.classList].find((c) => c.startsWith('react-flow__node-'))?.slice(17), sel: e.classList.contains('selected') }))`)) ?? []
    const paneSpot = async () => {
      // an empty spot of the canvas with room around it (a node made there fits): nothing but the canvas under
      // the point and 70 px either way — never a node, the bottom bar, the header or a pop-out
      const p = await run(`const pane = document.querySelector('.react-flow__pane'); const r = pane.getBoundingClientRect()
        const bare = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && (h === pane || h.classList.contains('react-flow__background') || !!h.closest('.react-flow__background')) && !h.closest('.react-flow__node, .react-flow__edge') }
        for (let y = r.top + r.height - 150; y > r.top + 110; y -= 30) for (let x = r.left + 110; x < r.left + r.width - 110; x += 30)
          if ([[0, 0], [-70, -70], [70, -70], [-70, 70], [70, 70], [140, 0]].every(([dx, dy]) => bare(x + dx, y + dy))) return { x, y }
        return null`)
      if (!p) throw new Error('no empty spot on the canvas')
      return p
    }
    let stepNo = 0
    let canvasHash = null
    const step = async (name, fn) => {
      stepNo++
      try {
        const res = await fn()
        check(name, res !== false, typeof res === 'string' ? res : '')
        if (res === false && shots) await shot(`fail-${String(stepNo).padStart(2, '0')}`)
      } catch (err) {
        check(name, false, err.message)
        if (shots) await shot(`fail-${String(stepNo).padStart(2, '0')}`)
        // whatever was left open (a menu, a dialog) goes, so the next step starts clean
        await key('Escape')
        await key('Escape')
        if (canvasHash) await run(`if (location.hash !== ${JSON.stringify(canvasHash)}) location.hash = ${JSON.stringify(canvasHash)}; return true`).catch(() => null)
      }
    }
    await run(`localStorage.setItem('stitch.jobs.tray', 'min'); location.reload(); return true`).catch(() => null)
    await sleep(1500)
    await until(`return !!window.__stores && !!window.__agentTools`, 'the window after a reload', 30_000)
    await run(`const g = window.__stores.useGen.getState(); await g.refreshRecipes?.(); return true`)

    // ——— the projects page
    await run(`location.hash = '#/canvas'`)
    await until(`return document.body.innerText.includes('All Projects')`, 'the projects page', 15_000)
    await step('Create New Project opens an empty canvas', async () => {
      await click(byText('Create New Project', 'button'))
      await until(`return /#\\/canvas\\/[^/]+$/.test(location.hash) && document.body.innerText.includes('Double-click the canvas to freely create nodes')`, 'the empty canvas', 15_000)
      if (shots) await shot('ui-empty')
      canvasHash = await run(`return location.hash`)
    })
    await step('the empty state’s Text to Image makes a picture node with its panel', async () => {
      await click(byText('Text to Image', 'button'))
      await until(`return document.querySelectorAll('.react-flow__node-image').length === 1 && !!(${byLabel('Generate image')})`, 'the picture node and its panel', 10_000)
    })
    const imageId = (await nodesNow()).find((n) => n.type === 'image')?.id
    await step('+ → Add Node → Text adds a text node', async () => {
      await click(byLabel('Add Node'))
      await click(byTextIn('[role=menu]', 'Text', '[role=menuitem]'))
      await until(`return document.querySelectorAll('.react-flow__node-text').length === 1`, 'the text node', 5000)
    })
    await step('right-click the canvas → New Video', async () => {
      const p = await paneSpot()
      await clickAt(p.x, p.y, { button: 'right' })
      await click(byTextIn('[role=menu]', 'New Video', '[role=menuitem]'))
      await until(`return document.querySelectorAll('.react-flow__node-video').length === 1`, 'the video node', 5000)
    })
    await step('double-click the canvas → New Audio', async () => {
      await key('Escape')
      const p = await paneSpot()
      await dblAt(p.x + 60, p.y - 40)
      await click(byTextIn('[role=menu]', 'New Audio', '[role=menuitem]'))
      await until(`return document.querySelectorAll('.react-flow__node-audio').length === 1`, 'the audio node', 5000)
    })
    await step('Ctrl+Z takes the audio node back, Ctrl+Shift+Z puts it back', async () => {
      await sleep(400)
      await key('Escape')
      await clickAt((await paneSpot()).x, (await paneSpot()).y)
      await key('z', CTRL)
      await until(`return document.querySelectorAll('.react-flow__node-audio').length === 0`, 'undo', 5000)
      await key('z', CTRL | SHIFT)
      await until(`return document.querySelectorAll('.react-flow__node-audio').length === 1`, 'redo', 5000)
    })
    const ids = Object.fromEntries((await nodesNow()).map((n) => [n.type, n.id]))
    await run(`window.__fit = true; return true`)
    await key('0')

    // ——— the picture node's panel
    await step('the model pill lists models; picking Qwen Image 2.1 sets it', async () => {
      await clickNode(ids.image)
      await click(`${byLabel('Generate image')}?.closest('.glass-strong')?.querySelector('button.clay-btn[class*="max-w-[220px]"]')`, { what: 'the model pill' })
      await until(`return document.body.textContent.includes('Ready on this PC')`, 'the model list', 5000)
      await click(`[...document.querySelectorAll('[data-radix-popper-content-wrapper] button')].find((b) => b.innerText.split('\\n')[0].trim() === 'Qwen Image 2.1')`, { what: 'Qwen Image 2.1 in the list' })
      const d = await doc()
      const g = d?.nodes.find((n) => n.id === ids.image)?.data.gen
      return g?.recipeId === 'qwen21-t2i' || JSON.stringify(g)
    })
    await step('the size pill: 16:9', async () => {
      await click(`${byLabel('Generate image')}?.closest('.glass-strong')?.querySelectorAll('button.clay-btn')[1]`, { what: 'the size pill' })
      await until(`return document.body.textContent.includes('Aspect ratio')`, 'the size popover', 5000)
      await click(`[...document.querySelectorAll('[data-radix-popper-content-wrapper] button')].find((b) => b.textContent.trim() === '16:9')`)
      await key('Escape')
      const d = await doc()
      return d?.nodes.find((n) => n.id === ids.image)?.data.gen?.params?.aspect === '16:9' || 'aspect not set'
    })
    await step('the count stepper: 2 pictures', async () => {
      await clickNode(ids.image)
      await click(byLabel('Increase image count'))
      const d = await doc()
      return d?.nodes.find((n) => n.id === ids.image)?.data.gen?.count === 2 || 'count not 2'
    })
    await step('typing the prompt', async () => {
      await click(`${byLabel('Generate image')}?.closest('.glass-strong')?.querySelector('textarea')`)
      await type('a red door in the fog')
      await sleep(700)
      const d = await doc()
      return d?.nodes.find((n) => n.id === ids.image)?.data.gen?.prompt === 'a red door in the fog' || 'prompt not saved'
    })
    const imageGen = async () => (await doc())?.nodes.find((n) => n.id === ids.image)?.data.gen
    await step('Boxes: the layout editor draws a box, says what goes there, Use keeps it', async () => {
      await click(byLabel('Layout boxes'))
      await until(`return !!${byLabel('Layout canvas: drag to draw a box')}`, 'the layout editor', 5000)
      const c = await rectOf(byLabel('Layout canvas: drag to draw a box'))
      await drag({ x: c.l + c.w * 0.2, y: c.t + c.h * 0.2 }, { x: c.l + c.w * 0.6, y: c.t + c.h * 0.7 })
      await click(byLabel('Box 1: description'), { what: 'the box’s words' })
      await type('a red door')
      if (shots) await shot('ui-layout')
      await click(byTextIn('[role=dialog]', 'Use 1 box', 'button'))
      await noDialog()
      await sleep(700)
      const g = await imageGen()
      const b = g?.params?.boxes
      return (Array.isArray(b) && b.length === 1 && (await run(`return !!${byLabel('Layout boxes: 1 box')}`))) || JSON.stringify(b)
    })
    await step('Saved prompts: the bookmark saves this prompt', async () => {
      await click(byLabel('Saved prompts'))
      await until(`return document.body.innerText.includes('No saved image prompts yet') || document.body.innerText.includes('saved')`, 'the saved prompts', 5000)
      await click(byTextIn('[data-radix-popper-content-wrapper]', 'Save', 'button'))
      const ok = await until(`const S = window.__stores; await S.loadCollection('savedPrompts', true); return S.db.all('savedPrompts').some((p) => p.kind === 'image' && p.prompt === 'a red door in the fog')`, 'the saved prompt', 5000)
      await key('Escape')
      return ok
    })
    await step('Prompt tools: Write the negative prompt fills the negative row', async () => {
      await clickNode(ids.image)
      await click(byLabel('Prompt tools'))
      await click(byTextIn('[role=menu]', 'Write the negative prompt', '[role=menuitem]'))
      const n = await until(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; const g = S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(ids.image)})?.data.gen; return g?.params?.negative === 'blurry, watermark, lowres' ? g.params.negative : false`, 'the negative prompt', 15_000)
      const row = await run(`return !!${byLabel('Negative prompt')}`)
      if (shots) {
        await click(byLabel('Prompt tools'))
        await sleep(400)
        await shot('ui-prompt-tools')
        await key('Escape')
      }
      return (n && row) || `row ${row}`
    })
    await step('Prompt tools: Write a new prompt, then Undo puts the old one back', async () => {
      await click(byLabel('Prompt tools'))
      await click(byTextIn('[role=menu]', 'Write a new prompt', '[role=menuitem]'))
      await until(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; return S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(ids.image)})?.data.gen?.prompt === 'a lighthouse on a cliff at dusk, written by the mock model'`, 'the new prompt', 15_000)
      await click(byLabel('Undo the prompt tools'))
      await sleep(700)
      return (await imageGen())?.prompt === 'a red door in the fog' || (await imageGen())?.prompt
    })
    await step('Prompt tools: Enhance rewrites it; removing the negative clears it', async () => {
      await click(byLabel('Prompt tools'))
      await click(byTextIn('[role=menu]', 'Enhance prompt', '[role=menuitem]'))
      await until(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; return /^enhanced:/.test(S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(ids.image)})?.data.gen?.prompt ?? '')`, 'the enhanced prompt', 15_000)
      await click(byLabel('Undo the prompt tools'))
      await click(byLabel('Remove the negative prompt'))
      await sleep(700)
      const g = await imageGen()
      return (g?.prompt === 'a red door in the fog' && g?.params?.negative === undefined) || JSON.stringify({ prompt: g?.prompt, negative: g?.params?.negative })
    })
    await step('More settings opens the model’s settings and Done closes it', async () => {
      await click(byLabel('More settings'))
      await until(`return document.body.innerText.includes('Qwen Image 2.1 settings')`, 'the settings dialog', 5000)
      await click(byText('Done', 'button'))
      await until(`return !document.body.innerText.includes('Qwen Image 2.1 settings')`, 'the dialog closing', 5000)
    })
    await step('Generate image renders two pictures onto the node', async () => {
      await clickNode(ids.image)
      await click(byLabel('Generate image'))
      const r = await until(`const S = window.__stores; await S.loadCollection('canvases', true); const id = location.hash.split('/canvas/')[1]; const n = S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(ids.image)}); return n?.data.run?.status === 'done' && (n.data.takes?.length ?? 0) >= 2 ? n.data.takes.length : false`, 'the pictures on the node', 60_000)
      return r >= 2
    })
    await step('the stack badge opens the takes, Set as main and Collapse work', async () => {
      await sleep(600)
      await click(`${nodeEl(ids.image)}?.querySelector('button.clay-btn')`, { what: 'the stack badge' })
      await until(`return !!${byText('Collapse', 'button')}`, 'the stack', 5000)
      const before = (await doc())?.nodes.find((n) => n.id === ids.image)?.data.assetId
      await click(byText('Set as main', 'button'))
      const after = (await doc())?.nodes.find((n) => n.id === ids.image)?.data.assetId
      await click(byText('Collapse', 'button'))
      return (after && after !== before) || 'main didn’t change'
    })
    if (shots) await shot('ui-picture')
    await step('Save as Asset marks it a favourite', async () => {
      await clickNode(ids.image)
      await click(byLabel('Save as Asset'))
      const a = await run(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; const n = S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(ids.image)}); return S.db.get('assets', n?.data.assetId)?.favorite === true`)
      return a || 'not a favourite'
    })
    await step('Save as Subject saves a named Subject', async () => {
      await click(byLabel('Save as Subject'))
      await until(`return document.body.innerText.includes('Enter a subject name') || !!document.querySelector('input[placeholder="Enter a subject name"]')`, 'the subject dialog', 5000)
      await click(`document.querySelector('input[placeholder="Enter a subject name"]')`)
      await type('Red door')
      await click(byText('Save', 'button'))
      const saved = await until(`const S = window.__stores; await S.loadCollection('canvasSubjects', true); return S.db.all('canvasSubjects').some((s) => s.name === 'Red door')`, 'the subject', 5000)
      await noDialog()
      return saved
    })
    await step('Duplicate (toolbar) and Delete (toolbar)', async () => {
      const n0 = (await nodesNow()).length
      await clickNode(ids.image)
      await click(byLabel('Duplicate'))
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 1}`, 'the copy', 5000)
      await click(byLabel('Delete'))
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0}`, 'the delete', 5000)
    })
    await step('a node deleted with the Delete key stays deleted while later edits are saved', async () => {
      // the bug: each save read back the copy saved before it and re-added what was deleted since
      const n0 = (await nodesNow()).length
      await clickNode(ids.image)
      await click(byLabel('Duplicate'))
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 1}`, 'the copy', 5000)
      await sleep(1500) // saved, and the save's echo read back
      await key('Delete')
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0}`, 'the delete', 5000)
      for (let k = 0; k < 3; k++) {
        await clickNode(ids.text)
        await key('d')
        await sleep(900)
        await key('Delete')
        await sleep(900)
      }
      await sleep(1500)
      const d = await doc()
      const on = (await nodesNow()).length
      return (on === n0 && d?.nodes.length === n0) || JSON.stringify({ n0, on, saved: d?.nodes.length })
    })

    // ——— connections
    await step('dragging from a picture’s + onto a video connects them', async () => {
      await clickNode(ids.image)
      const from = await rectOf(`${nodeEl(ids.image)}?.querySelector('.react-flow__handle-right')`)
      const to = await rectOf(nodeEl(ids.video))
      await drag(from, to)
      return await until(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; return S.db.get('canvases', id)?.edges.some((e) => e.source === ${JSON.stringify(ids.image)} && e.target === ${JSON.stringify(ids.video)}) || document.querySelectorAll('.react-flow__edge').length > 0`, 'the connection', 5000)
    })
    await step('its label → First Frame', async () => {
      await sleep(600)
      // nothing selected, so no node's panel lies over the connection
      const p = await paneSpot()
      await clickAt(p.x, p.y)
      await click(byText('Reference', 'button'))
      await click(byTextIn('[role=menu]', 'First Frame', '[role=menuitem]'))
      await sleep(600)
      const d = await doc()
      return d?.edges.find((e) => e.source === ids.image && e.target === ids.video)?.role === 'first' || JSON.stringify(d?.edges)
    })
    await step('the video node: mode → Frames to Video, then Generate video', async () => {
      await clickNode(ids.video)
      await until(`return !!${byLabel('Generate video')}`, 'the video panel', 5000)
      await click(`${byLabel('Generate video')}?.closest('.glass-strong')?.querySelector('textarea')`)
      await type('the door creaks open')
      const pills = await run(`return [...(${byLabel('Generate video')}?.closest('.glass-strong')?.querySelectorAll('button.clay-btn') ?? [])].map((b) => b.textContent.trim())`)
      const k = pills.findIndex((t) => /^(Text|Frames|Reference|Ref\\. video|Extend)$/.test(t))
      if (k >= 0) {
        await click(`${byLabel('Generate video')}?.closest('.glass-strong')?.querySelectorAll('button.clay-btn')[${k}]`)
        await click(`[...document.querySelectorAll('[data-radix-popper-content-wrapper] button')].find((b) => b.textContent.includes('Frames to Video'))`)
      }
      await click(byLabel('Generate video'))
      const r = await until(`const S = window.__stores; await S.loadCollection('canvases', true); const id = location.hash.split('/canvas/')[1]; const n = S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(ids.video)}); return n?.data.run?.status === 'done' && n.data.assetId ? { mode: n.data.gen.mode } : n?.data.run?.status === 'error' ? { error: n.data.run.error } : false`, 'the clip on the node', 90_000)
      const job = await run(`const j = Object.values(window.__stores.useGen.getState().jobs).filter((x) => x.origin?.sub === ${JSON.stringify(ids.video)}).pop(); return j ? { firstFrame: j.params.firstFrame } : null`)
      const main = (await doc())?.nodes.find((n) => n.id === ids.image)?.data.assetId
      return (r.mode === 'frames' && job?.firstFrame === main) || JSON.stringify({ r, job, main })
    })
    if (shots) await shot('ui-video')
    await step('Edit Video → Confirm trim makes a connected trimmed clip', async () => {
      await clickNode(ids.video)
      await click(byLabel('Edit Video'))
      await until(`return !!${byText('Confirm trim', 'button')}`, 'the trim dialog', 8000)
      await sleep(800)
      await click(byText('Confirm trim', 'button'))
      const made = await until(`return [...document.querySelectorAll('.react-flow__node-video')].some((e) => e.innerText.includes('Trimmed'))`, 'the trimmed clip node', 30_000)
      await noDialog()
      return made
    })
    await step('Frame Capture → Capture Last Frame makes a connected picture', async () => {
      const before = await run(`return document.querySelectorAll('.react-flow__node-image').length`)
      await clickNode(ids.video)
      await click(byLabel('Frame Capture'))
      await click(byTextIn('[role=menu]', 'Capture Last Frame', '[role=menuitem]'))
      return await until(`return document.querySelectorAll('.react-flow__node-image').length === ${before + 1}`, 'the frame node', 20_000)
    })
    await step('a connection dropped on empty canvas → Generate from This Node → Text', async () => {
      await key('Escape')
      await clickNode(ids.video)
      const from = await rectOf(`${nodeEl(ids.video)}?.querySelector('.react-flow__handle-right')`)
      const p = await paneSpot()
      await drag(from, p)
      await until(`return document.body.textContent.includes('Generate from This Node')`, 'the menu', 5000)
      const before = await run(`return document.querySelectorAll('.react-flow__node-text').length`)
      await click(byTextIn('[role=menu]', 'Text', '[role=menuitem]'))
      return await until(`return document.querySelectorAll('.react-flow__node-text').length === ${before + 1}`, 'the connected text node', 5000)
    })
    await step('a text node writes with the language model (its suggestion from the connected clip)', async () => {
      const tid = await until(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; const d = S.db.get('canvases', id); const e = d.edges.find((x) => x.source === ${JSON.stringify(ids.video)} && d.nodes.find((n) => n.id === x.target)?.type === 'text'); return e?.target ?? false`, 'the connected text node saved', 5000)
      await fitAll()
      await clickNode(tid)
      await click(`[...document.querySelectorAll('.react-flow__node-toolbar [aria-label="Generate"]')].find(${visible})`, { what: 'the text panel’s Generate' })
      return await until(`const S = window.__stores; const id = location.hash.split('/canvas/')[1]; const n = S.db.get('canvases', id)?.nodes.find((x) => x.id === ${JSON.stringify(tid)}); return n?.data.run?.status === 'done' && (n.data.content ?? '').trim().length > 20 ? true : n?.data.run?.status === 'error' ? n.data.run.error : false`, 'the written text', 30_000)
    })
    await step('the audio node switches Music → Sound → Voice', async () => {
      await key('Escape')
      await clickNode(ids.audio)
      await click(`[...document.querySelectorAll('[role=tab]')].filter(${visible}).find((b) => b.textContent.trim() === 'Sound')`)
      const sound = (await doc())?.nodes.find((n) => n.id === ids.audio)?.data.gen?.audioMode
      await click(`[...document.querySelectorAll('[role=tab]')].filter(${visible}).find((b) => b.textContent.trim() === 'Voice')`)
      const voice = await run(`return document.body.innerText.includes('Choose a voice')`)
      return (sound === 'sound' && voice) || JSON.stringify({ sound, voice })
    })
    await step('hovering a connection, × asks first, then deletes it', async () => {
      await fitAll()
      const n0 = await run(`return document.querySelectorAll('.react-flow__edge').length`)
      const r = await rectOf(byText('First Frame', 'button'))
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y })
      await sleep(300)
      await click(byLabel('Delete connection'))
      await click(byLabel('Confirm delete'))
      return await until(`return document.querySelectorAll('.react-flow__edge').length === ${n0 - 1}`, 'the connection gone', 5000)
    })

    // ——— selection, groups, keyboard
    await step('Shift-click two nodes → the selection bar → Group', async () => {
      await fitAll()
      const shiftPick = async (a, b) => {
        await clickNode(a)
        await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: SHIFT })
        try {
          await clickNode(b, { modifiers: SHIFT })
        } finally {
          await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 })
        }
      }
      try {
        await shiftPick(ids.text, ids.audio)
      } catch {
        await fitAll()
        await shiftPick(ids.audio, ids.text)
      }
      await until(`return document.body.innerText.includes('2 nodes selected')`, 'the selection bar', 5000)
      await click(byText('Group', 'button'))
      return await until(`return document.querySelectorAll('.react-flow__node-group').length === 1`, 'the group', 5000)
    })
    await step('the group’s colour and Ungroup', async () => {
      const gid = (await nodesNow()).find((n) => n.type === 'group')?.id
      await click(`${nodeEl(gid)}?.querySelector('.canvas-group-handle')`)
      await click(byLabel('Colour success'))
      const color = (await doc())?.nodes.find((n) => n.id === gid)?.data.color
      await click(byLabel('Ungroup'))
      await until(`return document.querySelectorAll('.react-flow__node-group').length === 0`, 'ungrouped', 5000)
      return color === 'success' || `colour ${color}`
    })
    await step('Ctrl+A, Ctrl+C, Ctrl+V pastes copies; D duplicates; Delete removes', async () => {
      await fitAll()
      await clickNode(ids.text)
      const n0 = await run(`return document.querySelectorAll('.react-flow__node').length`)
      await key('c', CTRL)
      await key('v', CTRL)
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 1}`, 'the paste', 5000)
      await key('d')
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 2}`, 'the duplicate', 5000)
      await key('Delete')
      await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 1}`, 'the delete', 5000)
      await key('a', CTRL)
      const all = await run(`return [...document.querySelectorAll('.react-flow__node')].every((e) => e.classList.contains('selected'))`)
      await clickAt((await paneSpot()).x, (await paneSpot()).y)
      return all || 'Ctrl+A didn’t select everything'
    })
    await step('+ / − / 0 zoom and fit; H / V switch the tool', async () => {
      const z0 = await run(`return document.querySelector('.react-flow__viewport').style.transform`)
      await key('=')
      await sleep(300)
      const z1 = await run(`return document.querySelector('.react-flow__viewport').style.transform`)
      await key('-')
      await key('0')
      await key('h')
      const hand = await run(`return !!document.querySelector('.canvas-hand')`)
      await key('v')
      const sel = await run(`return !document.querySelector('.canvas-hand')`)
      return (z0 !== z1 && hand && sel) || JSON.stringify({ z0, z1, hand, sel })
    })

    // ——— the Script & Storyboard node
    await step('Script & Storyboard: generate from a brief → its three steps → Batch Generate Storyboards', async () => {
      await click(byLabel('Add Node'))
      await click(byTextIn('[role=menu]', 'Script & Storyboard', '[role=menuitem]'))
      await until(`return document.querySelectorAll('.react-flow__node-script').length === 1`, 'the script node', 5000)
      const sid = (await nodesNow()).find((n) => n.type === 'script')?.id
      await click(`[...document.querySelectorAll('textarea')].filter(${visible}).find((t) => t.placeholder.startsWith('Describe the script'))`)
      await type('A lighthouse keeper lights the lamp')
      await click(byLabel('Generate storyboard'))
      await until(`return document.body.innerText.includes('Confirm Shots') && document.body.innerText.includes('He lights the great lamp.')`, 'the storyboard editor with its shots', 20_000)
      if (shots) await shot('ui-storyboard')
      await click(byTextIn('[data-storyboard]', 'Add Shot', 'button'))
      const shotsN = await run(`return document.querySelectorAll('tbody tr').length`)
      await click(byTextIn('[data-storyboard]', 'Next: Prepare Assets', 'button'))
      await until(`return document.body.textContent.includes('Global Style') && (document.body.textContent.includes('Keeper') || [...document.querySelectorAll('input, textarea')].some((i) => i.value === 'Keeper'))`, 'Prepare Assets', 5000)
      await click(byTextIn('[data-storyboard]', 'Next: Compose Prompt', 'button'))
      await click(byTextIn('[data-storyboard]', 'One-Click Compose All Prompts', 'button'))
      await until(`return document.body.innerText.includes('composed picture prompt')`, 'composed prompts', 20_000)
      const before = await run(`return document.querySelectorAll('.react-flow__node-image').length`)
      await click(byTextIn('[data-storyboard]', 'Batch Generate Storyboards', 'button'))
      await until(`return document.querySelectorAll('.react-flow__node-group').length >= 1 && document.querySelectorAll('.react-flow__node-image').length >= ${before + 3}`, 'the storyboard group', 10_000)
      const d = await doc()
      return (shotsN === 3 && d?.nodes.find((n) => n.id === sid)?.data.script?.shots.length === 3) || JSON.stringify({ shotsN })
    })

    // ——— the corner, the bottom bar, the header
    await step('Asset library: Canvas lists nodes; Assets → Favorites → Apply to Canvas; Subject lists “Red door”', async () => {
      await click(byText('Asset library', 'button'))
      await until(`return document.body.textContent.includes('Asset management')`, 'the panel', 5000)
      const listed = await run(`return document.body.innerText.includes('Search nodes')`)
      await click(`[...document.querySelectorAll('[role=tab]')].filter(${visible}).find((b) => b.textContent.trim() === 'Assets')`)
      await click(`[...document.querySelectorAll('button')].filter(${visible}).find((b) => b.textContent.includes('Favorites'))`)
      const n0 = await run(`return document.querySelectorAll('.react-flow__node').length`)
      const tile = await rectOf(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Apply to Canvas')?.parentElement`)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tile.x, y: tile.y })
      await sleep(300)
      await click(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Apply to Canvas')`)
      const applied = await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 1}`, 'applied', 5000)
      await click(`[...document.querySelectorAll('[role=tab]')].filter(${visible}).find((b) => b.textContent.trim() === 'Subject')`)
      const subject = await run(`return document.body.innerText.includes('Red door')`)
      await click(byLabel('Close'))
      return (listed && applied && subject) || JSON.stringify({ listed, applied, subject })
    })
    await step('Minimap, Hide connections and the zoom button', async () => {
      await click(byLabel('Minimap'))
      const map = await run(`return !!document.querySelector('.react-flow__minimap')`)
      await click(byLabel('Minimap'))
      const e0 = await run(`return document.querySelectorAll('.react-flow__edge-path').length`)
      await click(byLabel('Hide connections'))
      const e1 = await run(`return document.querySelectorAll('.react-flow__edge-path').length`)
      await click(byLabel('Show all connections'))
      await click(byLabel('Fit all content'))
      return (map && e1 < e0) || JSON.stringify({ map, e0, e1 })
    })
    await step('Canvas appearance → Grid, Snap to grid; the shortcuts dialog', async () => {
      await click(byLabel('Canvas appearance'))
      await click(byTextIn('[role=menu]', 'Grid', '[role=menuitem]'))
      await click(byLabel('Canvas appearance'))
      await click(byTextIn('[role=menu]', 'Snap to grid', '[role=menuitem]'))
      await click(byLabel('Canvas keyboard shortcuts'))
      const dialog = await until(`return document.body.innerText.includes('Copy while moving')`, 'the shortcuts', 5000)
      await key('Escape')
      await sleep(600)
      const d = await doc()
      return (dialog && d?.background === 'grid' && d?.snapToGrid === true) || JSON.stringify({ bg: d?.background, snap: d?.snapToGrid })
    })
    await step('Generation History lists the canvas’s renders; Use puts one on the canvas', async () => {
      const n0 = await run(`return document.querySelectorAll('.react-flow__node').length`)
      await click(byLabel('Generation History'))
      await until(`return document.body.innerText.includes('Generation History') && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Use')`, 'the history', 8000)
      const tile = await rectOf(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Use')?.parentElement`)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tile.x, y: tile.y })
      await sleep(300)
      await click(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Use')`)
      const used = await until(`return document.querySelectorAll('.react-flow__node').length === ${n0 + 1}`, 'the used take', 5000)
      await noDialog()
      return used
    })
    await step('the Select / Hand menu', async () => {
      await click(byLabel('Select / Hand Tool'))
      await click(byTextIn('[role=menu]', 'Hand Tool', '[role=menuitem]'))
      const hand = await run(`return !!document.querySelector('.canvas-hand')`)
      await click(byLabel('Select / Hand Tool'))
      await click(byTextIn('[role=menu]', 'Select', '[role=menuitem]'))
      return hand || 'no hand tool'
    })
    await step('the title renames the canvas', async () => {
      await click(`document.querySelector('[title="Click to rename workflow"]')`)
      await key('a', CTRL)
      await type('UI test canvas')
      await key('Enter')
      await sleep(600)
      return (await doc())?.title === 'UI test canvas' || (await doc())?.title
    })

    // ——— the Canvas Agent
    await step('the Agent panel: a suggestion fills the box; a message builds on the canvas', async () => {
      const open = await run(`return !!${byLabel('Close Canvas Agent')}`)
      if (!open) await click(byText('Agent', 'button'))
      await click(`[...document.querySelectorAll('button')].filter(${visible}).find((b) => b.textContent.includes('Pixar-Style Short Film'))`)
      const filled = await run(`return [...document.querySelectorAll('textarea')].some((t) => t.value.includes('Pixar-style 3D animated short'))`)
      const n0 = await run(`return document.querySelectorAll('.react-flow__node').length`)
      await click(`[...document.querySelectorAll('textarea')].find((t) => t.value.includes('Pixar-style 3D animated short'))`)
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      const built = await until(`return [...document.querySelectorAll('.react-flow__node')].some((e) => e.innerText.includes('Agent picture')) && document.querySelectorAll('.react-flow__node').length >= ${n0 + 2}`, 'the agent’s nodes', 60_000)
      const said = await until(`return document.body.innerText.includes('mock model')`, 'the agent’s reply', 30_000)
      const chat = (await doc())?.agentChat
      if (shots) await shot('ui-agent')
      await click(byLabel('New conversation'))
      const fresh = await run(`return document.body.innerText.includes('Hi, Creator')`)
      await click(byLabel('Close Canvas Agent'))
      const closed = await run(`return !!${byText('Agent', 'button')}`)
      return (filled && built && said && !!chat && fresh && closed) || JSON.stringify({ filled, built, said, chat, fresh, closed })
    })

    // ——— the projects page again
    canvasHash = null
    await step('the project menu → All Projects; a card’s Rename, Duplicate project and Delete', async () => {
      await click(byLabel('Project menu'))
      await click(byTextIn('[role=menu]', 'All Projects', '[role=menuitem]'))
      await until(`return document.body.innerText.includes('All Projects') && document.body.innerText.includes('UI test canvas')`, 'the projects page', 10_000)
      const card = `[...document.querySelectorAll('.group\\\\/p')].find((c) => c.innerText.includes('UI test canvas'))`
      const r = await rectOf(card)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y })
      await sleep(300)
      await click(`${card}?.querySelector('[aria-label="More actions"]')`)
      await click(byTextIn('[role=menu]', 'Rename', '[role=menuitem]'))
      await key('a', CTRL)
      await type('Renamed canvas')
      await click(byText('Save', 'button'))
      await until(`return document.body.innerText.includes('Renamed canvas')`, 'renamed', 5000)
      const card2 = `[...document.querySelectorAll('.group\\\\/p')].find((c) => c.innerText.includes('Renamed canvas'))`
      const r2 = await rectOf(card2)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r2.x, y: r2.y })
      await click(`${card2}?.querySelector('[aria-label="More actions"]')`)
      await click(byTextIn('[role=menu]', 'Duplicate project', '[role=menuitem]'))
      await until(`return document.body.innerText.includes('Renamed canvas Copy')`, 'the copy', 5000)
      const card3 = `[...document.querySelectorAll('.group\\\\/p')].find((c) => c.innerText.includes('Renamed canvas Copy'))`
      const r3 = await rectOf(card3)
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r3.x, y: r3.y })
      await click(`${card3}?.querySelector('[aria-label="More actions"]')`)
      await click(byTextIn('[role=menu]', 'Delete', '[role=menuitem]'))
      await click(`[...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Delete')`)
      return await until(`return !document.body.innerText.includes('Renamed canvas Copy')`, 'the copy gone', 8000)
    })
    await step('quick create → Image Generation makes a canvas with a rendering picture node', async () => {
      await click(`[...document.querySelectorAll('textarea')].filter(${visible}).find((t) => t.placeholder.startsWith('Describe what you want to create'))`)
      await type('a paper boat on a puddle')
      await click(`[...document.querySelectorAll('[role=tab]')].filter(${visible}).find((b) => b.textContent.includes('Image Generation'))`)
      await click(byLabel('Create canvas and send'))
      await until(`return /#\\/canvas\\/[^/]+$/.test(location.hash) && document.querySelectorAll('.react-flow__node-image').length === 1`, 'the new canvas', 15_000)
      return await until(`const S = window.__stores; await S.loadCollection('canvases', true); const id = location.hash.split('/canvas/')[1]; const n = S.db.get('canvases', id)?.nodes.find((x) => x.type === 'image'); return n?.data.assetId && n.data.gen?.prompt === 'a paper boat on a puddle' ? true : false`, 'its picture', 60_000)
    })
    await step('Generate keeps Audio and Voice; /generate/image opens the canvas; the dock has Canvas', async () => {
      await run(`location.hash = '#/generate/image'`)
      const redirected = await until(`return location.hash === '#/canvas'`, 'the redirect', 8000).catch(() => false)
      await run(`location.hash = '#/generate/audio'`)
      await sleep(1500)
      const tabs = await run(`return [...document.querySelectorAll('[role=tab]')].filter(${visible}).map((t) => t.textContent.trim())`)
      const dock = await run(`return [...document.querySelectorAll('[aria-label]')].some((e) => e.getAttribute('aria-label') === 'Canvas') || document.body.innerText.includes('Canvas')`)
      return (redirected && tabs.includes('Audio') && tabs.includes('Voice') && !tabs.includes('Image') && !tabs.includes('Video') && dock) || JSON.stringify({ redirected, tabs, dock })
    })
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

  // A real clip on this PC's card, measured (see the header): only when asked for by name.
  if (real && only?.has('clip')) {
    console.log(`\na clip on this PC’s card (${clipRecipe}, ${clipSeconds} s, quality ${clipQuality}${comfyArgs ? `, ComfyUI with ${comfyArgs}` : ''}${Object.keys(comfyEnv).length ? `, ${Object.entries(comfyEnv).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''})`)
    try {
      const gib = (n) => (n / 2 ** 30).toFixed(1)
      /** Windows' counters: bytes of the cards' own memory in use, and of memory borrowed from the PC. */
      const cardNow = () => {
        const out = spawnSync('typeperf', ['\\GPU Adapter Memory(*)\\Dedicated Usage', '\\GPU Adapter Memory(*)\\Shared Usage', '-sc', '1'], { encoding: 'utf8', windowsHide: true }).stdout ?? ''
        const rows = out.split(/\r?\n/).filter((r) => r.startsWith('"'))
        if (rows.length < 2) return { own: 0, borrowed: 0 }
        const names = rows[0].split('","').slice(1)
        const values = rows[1].split('","').slice(1).map((v) => Number(v.replace(/"/g, '')) || 0)
        let own = 0
        let borrowed = 0
        names.forEach((n, i) => (/Dedicated Usage/.test(n) ? (own += values[i]) : /Shared Usage/.test(n) ? (borrowed += values[i]) : 0))
        return { own, borrowed }
      }
      const ready = await until(`const g = window.__stores.useGen.getState(); await g.refreshRecipes?.(); const r = g.recipes.find((x) => x.id === ${JSON.stringify(clipRecipe)}); return r?.available ? r.name : false`, `${clipRecipe} on this PC’s ComfyUI (its files in --models)`, 180_000)
      check('the clip’s model is here', !!ready, ready)
      const comfy = await run(`const c = (await window.stitch.invoke('comfy:status')).find((x) => x.managed); return c ? { id: c.connectorId, url: c.url, total: c.vramTotal, shared: !!c.sharedMem } : null`)
      log(`ComfyUI plans with ${gib(comfy?.total ?? 0)} GB of the card${comfy?.shared ? ' (it shares the PC’s memory)' : ''}`)
      // The clip's picture: the image step's, else one from disk. A reference model takes it as its reference.
      const takes = await run(`const r = window.__stores.useGen.getState().recipes.find((x) => x.id === ${JSON.stringify(clipRecipe)}); const has = (k) => !!r?.params?.some((p) => p.key === k); return { images: has('images'), firstFrame: has('firstFrame') }`)
      if (!picture && (takes.images || takes.firstFrame)) {
        const file = clipPicture || join(root, 'resources', 'brand', 'stitch-logo.png')
        picture = await run(`const a = await window.stitch.invoke('assets:import', [${JSON.stringify(slash(file))}]); await window.__stores.loadCollection('assets', true); return a[0]?.id`)
        log(`the clip’s picture: ${file}`)
      }
      const pictured = !picture ? '' : takes.images ? `images: [${JSON.stringify(picture)}], ` : takes.firstFrame ? `firstFrame: ${JSON.stringify(picture)}, ` : ''
      const before = cardNow()
      const tJob = Date.now()
      const jobId = await run(`const g = window.__stores.useGen.getState(); const jobs = await g.submit({ recipeId: ${JSON.stringify(clipRecipe)}, params: { prompt: 'the lighthouse lamp turns slowly; waves roll in; nobody speaks${picture && takes.images ? ', in the look of @image1' : ''}', ${pictured}duration: ${clipSeconds}, videoQuality: ${JSON.stringify(clipQuality)}, ...${JSON.stringify(clipParams)} }, origin: { type: 'generate', id: 'video' } }); return jobs[0]?.id`)
      check('the clip was queued', !!jobId, jobId)
      const peak = { own: before.own, borrowed: before.borrowed, ram: freemem() }
      let last = ''
      let movedAt = Date.now()
      let saidAt = Date.now()
      let done
      for (;;) {
        const j = await run(`const j = window.__stores.useGen.getState().jobs[${JSON.stringify(jobId ?? '')}]; return j ? { status: j.status, phase: j.phase ?? '', progress: j.progress?.max ? Math.round((j.progress.value / j.progress.max) * 100) : 0, waiting: j.waiting ?? '', outputs: j.outputs, error: j.error } : null`).catch(() => null)
        const c = cardNow()
        peak.own = Math.max(peak.own, c.own)
        peak.borrowed = Math.max(peak.borrowed, c.borrowed)
        peak.ram = Math.min(peak.ram, freemem())
        if (j && ['done', 'error', 'canceled'].includes(j.status)) {
          done = j
          break
        }
        const sig = JSON.stringify([j?.status, j?.phase, j?.progress, j?.waiting])
        if (sig !== last) (last = sig), (movedAt = Date.now())
        if (Date.now() - saidAt > 60_000) {
          saidAt = Date.now()
          log(`${Math.round((Date.now() - tJob) / 1000)} s: ${j?.status ?? '?'} ${j?.phase || j?.waiting || ''} ${j?.progress ?? 0}% · the card ${gib(c.own)} GB of its own + ${gib(c.borrowed)} borrowed · the PC has ${gib(freemem())} GB free`)
        }
        if (Date.now() - movedAt > 20 * 60_000) throw new Error(`no progress for 20 min — ${last}`)
        if (Date.now() - tJob > 3 * 60 * 60_000) throw new Error('three hours: giving up')
        await new Promise((r) => setTimeout(r, 4000))
      }
      const took = Math.round((Date.now() - tJob) / 1000)
      check('the clip finished', done.status === 'done', JSON.stringify(done).slice(0, 400))
      const said = await run(`return await window.stitch.invoke('comfy:logs', ${JSON.stringify(comfy?.id ?? '')})`).catch(() => [])
      for (const l of said.filter((x) => /it\/s|s\/it|Prompt executed|Requested to load|loaded (completely|partially)|Device:|Total VRAM|Stitch card|dynamic|kitchen|quant|Traceback|Error|out of memory/i.test(x)).slice(-30)) console.log(`     ${l.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 260)}`)
      const held = await fetch(`${comfy?.url ?? ''}/stitch/card`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      log(held ? `ComfyUI ${held.active ? `held ${gib(held.bytes)} GB of the card for its models (${held.sizes.map(gib).join(' + ')})` : `held no blocks${held.note ? ` (${held.note})` : ''}`}; dynamic VRAM ${held.dynamic ? 'on' : 'off'}` : 'ComfyUI runs without Stitch’s card node')
      log(`the clip took ${took} s · at the most ${gib(peak.own)} GB of the card’s own memory and ${gib(peak.borrowed)} GB borrowed from the PC were in use (${gib(before.own)} + ${gib(before.borrowed)} before it) · the PC had ${gib(peak.ram)} GB free at its lowest`)
    } catch (err) {
      check('a clip on this PC’s card', false, err.message)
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

  if (want('external')) {
    console.log('\nStitch’s tools for other apps (MCP)')
    try {
      const url = `http://127.0.0.1:${extPort}/mcp`
      const st = await until(`const s = await window.stitch.invoke('agents:status'); return s.external?.running ? s.external : false`, 'the listener', 20_000)
      check('it listens where Settings says', st.url === url, JSON.stringify(st))
      const { token } = await run(`return await window.stitch.invoke('agents:externalToken')`)
      const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) })
      check('no token → 401', (await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer nope' })).status === 401)
      check('a browser page (Origin) → 403', (await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Origin: 'https://example.com' })).status === 403)
      const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } })).json()
      check('initialize answers as Stitch', init.result?.serverInfo?.name === 'stitch' && init.result.protocolVersion === '2025-06-18', JSON.stringify(init).slice(0, 200))
      // the window registers its tools a moment after it's up
      let list = {}
      for (let i = 0; i < 60; i++) {
        list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()
        if ((list.result?.tools ?? []).length > 2) break
        await sleep(500)
      }
      const names = (list.result?.tools ?? []).map((t) => t.name)
      check('it lists the app tools', names.includes('app_state') && names.includes('generate_image') && names.length > 40, `${names.length} tools`)
      const call = await (await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'app_state', arguments: {} } })).json()
      check('a tool call runs in the window', call.result?.isError === false && /page|device/i.test(call.result.content?.[0]?.text ?? ''), JSON.stringify(call).slice(0, 200))
      const next = await run(`return await window.stitch.invoke('agents:externalToken', true)`)
      check('a new token cuts the old one off', next.token !== token && (await post({ jsonrpc: '2.0', id: 4, method: 'ping' })).status === 401)
      await run(`await window.stitch.invoke('settings:update', { agents: { external: { on: false } } }); return true`)
      await until(`const s = await window.stitch.invoke('agents:status'); return !s.external?.running`, 'the listener to stop', 10_000)
      check('switched off, nothing listens', await fetch(url, { method: 'POST' }).then(() => false, () => true))
    } catch (err) {
      check('other apps over MCP', false, err.message)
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

  if (want('voice')) {
    console.log('\nVoice chat (its voices, stopping it by hand, holding the floor)')
    try {
      const st = await run(`return await window.stitch.invoke('voice:chatStatus')`)
      // (--only haru marks Kokoro installed in the profile; otherwise nothing of the voice engine is here)
      if (!fakeVoice) check('setting voice chat up brings Kokoro when no voice answers in real time', st?.adds?.voice === 'kokoro' && st.downloadBytes > st.adds.bytes && !st.ready, JSON.stringify(st))
      const picker = await run(`return await window.stitch.invoke('voice:chatVoices')`)
      const engines = picker?.engines ?? []
      check(
        'the picker gets every local engine, installed or not, with its size',
        engines.length === 3 && engines.every((e) => e.downloadBytes > 1e8 && e.hint && e.name) && (fakeVoice ? engines.find((e) => e.id === 'kokoro')?.installed === true : engines.every((e) => !e.installed)),
        JSON.stringify(engines)
      )
      const listed = await run(`return JSON.parse((await window.__agentTools.run('set_voice_chat_voice', { voice: 'list' }, {})).text)`)
      check('the tool lists the engines that aren’t installed', listed?.ok && Array.isArray(listed.notInstalled) && listed.notInstalled.length >= 2 && /add_voice/.test(listed.toInstall ?? ''), JSON.stringify(listed).slice(0, 300))
      const ask = await run(`return JSON.parse((await window.__agentTools.run('set_voice_chat_voice', { add_voice: 'pocket' }, {})).text)`)
      check('installing a voice asks first', ask?.needsConfirmation === true && /MB/.test(ask.error ?? ''), JSON.stringify(ask))
      // A call without audio (natural turns): a reply being thought of is stopped by hand; the floor is held and let go.
      await run(`await window.stitch.invoke('settings:update', { voiceChat: { mode: 'turns' } }); return true`)
      await until(`return window.__voiceChat?.getState ? true : false`, 'the call store', 20_000)
      const chat = await run(`const id = 'vc' + Date.now().toString(36); const now = Date.now(); await window.__stores.db.put('chats', { id, title: 'Voice chat', createdAt: now, updatedAt: now, askBeforeGenerating: false, messages: [] }); return id`)
      await run(`await window.__voiceChatAttach(${JSON.stringify(chat)}); return true`)
      await run(`window.__voiceChatTurn('Tell me something about lighthouses.'); return true`)
      await until(`const s = window.__voiceChat.getState(); return s.phase === 'thinking' || s.phase === 'speaking' ? s.phase : false`, 'a reply under way', 20_000)
      const stopped = await run(`window.__voiceChat.getState().interrupt(); await new Promise((r) => setTimeout(r, 300)); const s = window.__voiceChat.getState(); return { phase: s.phase, said: s.said }`)
      check('a tap stops the reply and the call goes on listening', stopped?.phase === 'listening' && !stopped.said, JSON.stringify(stopped))
      const held = await run(`const v = window.__voiceChat.getState(); v.hold(true); const on = window.__voiceChat.getState().holding; v.hold(false); return { on, off: window.__voiceChat.getState().holding }`)
      check('the floor is held and let go', held?.on === true && held.off === false, JSON.stringify(held))
      const msgs = await run(`const c = window.__stores.db.get('chats', ${JSON.stringify(chat)}); return (c?.messages ?? []).map((m) => m.role + ':' + m.content)`)
      check('their turn is in the chat', Array.isArray(msgs) && msgs[0] === 'user:Tell me something about lighthouses.', JSON.stringify(msgs))
      await run(`window.__voiceChat.getState().stop(); return true`)
    } catch (err) {
      check('voice chat flow', false, err.message)
    }
  }

  if (want('haru')) {
    console.log('\nHaru (speech-to-speech voice chat)')
    try {
      const st = await run(`return await window.stitch.invoke('voice:haruStatus')`)
      if (!haruDir) check('Haru starts out not installed, in its own folder', !!st && !st.installed && !st.model && st.downloadBytes > 13e9, JSON.stringify(st))
      if (!st?.ready) {
        const start = await run(`try { await window.stitch.invoke('voice:haruStart'); return 'started' } catch (e) { return String(e?.message ?? e) }`)
        check('a Haru call checks what it needs before loading anything', start !== 'started' && /set voice chat up|isn.t installed/i.test(start), start)
      }
      if (haruDir) {
        // The real thing: the installer over what's there (quick when its Python and model are in place), then the
        // model onto the GPU for a call (the call itself can't start here: voice chat's engine is a stand-in), Free
        // GPU memory listing it, and letting it go.
        const t = Date.now()
        const inst = await run(`try { return await window.stitch.invoke('voice:haruInstall') } catch (e) { return { error: String(e?.message ?? e) } }`, 60 * 60_000)
        check(`Haru set up by the installer (${Math.round((Date.now() - t) / 1000)} s)`, !!inst?.installed && !!inst?.model && !!inst?.ready, JSON.stringify(inst))
        const t2 = Date.now()
        const go = await run(`try { await window.stitch.invoke('voice:haruStart'); return 'started' } catch (e) { return String(e?.message ?? e) }`, 10 * 60_000)
        const loaded = await run(`return await window.stitch.invoke('voice:haruStatus')`)
        check(`Haru loaded on the ${loaded?.gpu?.name ?? 'GPU'} for a call (${Math.round((Date.now() - t2) / 1000)} s)`, loaded?.state === 'ready', `${go} · ${JSON.stringify(loaded)}`)
        const mem = await run(`return (await window.stitch.invoke('gpu:memory')).holders.map((h) => h.id + ' ' + (h.detail ?? ''))`, 60_000)
        check('Free GPU memory lists Haru', mem.some((h) => h.startsWith('haru')), JSON.stringify(mem))
        const freed = await run(`return await window.stitch.invoke('gpu:free', ['haru'])`, 60_000)
        const off = await until(`const s = await window.stitch.invoke('voice:haruStatus'); return s.state === 'off' ? s.state : false`, 'Haru letting go', 20_000).catch(() => false)
        check('freeing it lets the GPU go', !!off && !!freed?.results?.[0]?.ok, JSON.stringify(freed))
      }
      const ask = await run(`return JSON.parse((await window.__agentTools.run('set_voice_chat_voice', { haru: 'install' }, {})).text)`)
      check('installing Haru through an agent needs the user’s yes', ask?.needsConfirmation === true, JSON.stringify(ask))
      const status = await run(`return JSON.parse((await window.__agentTools.run('set_voice_chat_voice', { haru: 'status' }, {})).text)`)
      check('the tool says what Haru needs', status?.ok && (haruDir ? status.haru?.installed === true : status.haru?.installed === false && /GB/.test(status.haru?.toDownload ?? '')), JSON.stringify(status))
      // The call writing the conversation, from the events realtime.py sends in Haru mode.
      await run(`await window.stitch.invoke('settings:update', { voiceChat: { mode: 'haru' } }); return true`)
      await until(`return window.__voiceChat ? true : false`, 'voice chat', 20_000)
      const chat = await run(`const id = 'haru' + Date.now().toString(36); const now = Date.now(); await window.__stores.db.put('chats', { id, title: 'Voice chat', createdAt: now, updatedAt: now, askBeforeGenerating: false, messages: [] }); return id`)
      await until(`return window.__voiceChat.getState ? true : false`, 'the call store', 10_000)
      await run(`await window.__voiceChatAttach(${JSON.stringify(chat)}); return true`)
      const ev = (e) => run(`window.__voiceChatEvent(${JSON.stringify(e)}); return true`)
      for (const e of [
        { type: 'haru_ready', prompt_ms: 900, device: 'RTX' },
        { type: 'haru_speaking', speaking: true },
        { type: 'haru_text', text: ' Hey', at: 3 },
        { type: 'haru_text', text: ' Sam!', at: 4 },
        { type: 'haru_speaking', speaking: false },
        { type: 'vad', speaking: true },
        { type: 'turn', text: 'Tell me a story.' },
        { type: 'haru_speaking', speaking: true },
        { type: 'haru_text', text: ' Once upon', at: 60 },
        { type: 'haru_text', text: ' a time.', at: 61 },
        { type: 'turn', text: 'Tell me a story about a dragon.', continues: true },
        { type: 'haru_text', text: ' Later', at: 140 },
        { type: 'haru_stats', step_ms: 160, behind: 3, dropped: 2 }
      ])
        await ev(e)
      const msgs = await until(
        `const c = window.__stores.db.get('chats', ${JSON.stringify(chat)}); return c && c.messages.length >= 4 ? c.messages.map((m) => ({ role: m.role, content: m.content, haru: !!m.voice?.haru })) : false`,
        'the call’s messages',
        15_000
      )
      check(
        'Haru’s words and the user’s turns land in the chat in order',
        JSON.stringify(msgs) === JSON.stringify([{ role: 'assistant', content: 'Hey Sam!', haru: true }, { role: 'user', content: 'Tell me a story about a dragon.', haru: false }, { role: 'assistant', content: 'Once upon a time.', haru: true }, { role: 'assistant', content: 'Later', haru: true }]),
        JSON.stringify(msgs)
      )
      const note = () => run(`return window.__voiceChat.getState().error ?? ''`)
      const lost = await note()
      check('words it missed while behind are said', /missed a little of what you said/.test(lost), lost)
      // One slow report is a hiccup; staying slow is said (with why, when its GPU's memory is full); fine again clears it.
      await ev({ type: 'haru_stats', step_ms: 150, behind: 2, slow: 20, worst_ms: 400, free_mb: 120 })
      const once = await note()
      await ev({ type: 'haru_stats', step_ms: 150, behind: 2, slow: 20, worst_ms: 400, free_mb: 120 })
      const slow = await note()
      check('a GPU that can’t keep up is said once it stays slow', !/can.t keep up/.test(once) && /can.t keep up/.test(slow) && /memory is full/.test(slow), `${once} | ${slow}`)
      await ev({ type: 'haru_stats', step_ms: 72, behind: 0, slow: 0, worst_ms: 0, free_mb: 2800 })
      const fine = await note()
      check('and the note goes when it keeps up again', fine === '', fine)
      // Talking over it: what it was saying ends there, and what it says next is a new message.
      for (const e of [
        { type: 'haru_speaking', speaking: true },
        { type: 'haru_text', text: ' So the knight', at: 200 },
        { type: 'vad', speaking: true },
        { type: 'interrupt', text: 'wait' },
        { type: 'haru_speaking', speaking: false },
        { type: 'turn', text: 'Wait, make it a short one.' },
        { type: 'haru_speaking', speaking: true },
        { type: 'haru_text', text: ' Sure.', at: 230 }
      ])
        await ev(e)
      const cut = await until(
        `const c = window.__stores.db.get('chats', ${JSON.stringify(chat)}); return c && c.messages.length >= 7 ? c.messages.slice(4).map((m) => ({ role: m.role, content: m.content, cut: !!m.voice?.interrupted })) : false`,
        'the interrupted reply',
        15_000
      ).catch(() => run(`return window.__stores.db.get('chats', ${JSON.stringify(chat)})?.messages.map((m) => m.content)`))
      check(
        'talking over Haru ends what it was saying',
        JSON.stringify(cut) === JSON.stringify([{ role: 'assistant', content: 'So the knight —', cut: true }, { role: 'user', content: 'Wait, make it a short one.', cut: false }, { role: 'assistant', content: 'Sure.', cut: false }]),
        JSON.stringify(cut)
      )
      await run(`window.__voiceChat.getState().stop(); return true`)
      // (an installed Haru would start a call here — the setup card is for one that isn't)
      if (fakeVoice && !haruDir) {
        await run(`location.hash = '#/chat/${chat}?voice=1'`)
        const card = await until(`return /Talk with Haru/.test(document.body.innerText) ? true : false`, 'Haru’s setup card', 20_000).catch(() => false)
        check('the voice chat window shows Haru’s setup card', !!card, card ? '' : await run(`return document.body.innerText.slice(0, 600)`))
        if (shots) await shot('haru-setup')
        await run(`document.querySelector('[aria-label^="How long it waits"]')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 700))
        const pop = await run(`return /Haru-4B hears you/.test(document.body.innerText)`)
        check('the call settings offer Haru', !!pop)
        if (shots) await shot('haru-settings')
      }
      // (away from the voice view first: back on natural turns there, it would start a call on the stand-in engine)
      await run(`location.hash = '#/'; return true`)
      await new Promise((r) => setTimeout(r, 800))
      await run(`await window.stitch.invoke('settings:update', { voiceChat: { mode: 'turns' } }); return true`)
    } catch (err) {
      check('haru flow', false, err.message)
    }
  }

  if (want('textload')) {
    console.log('\nthe text model loads only when someone asks')
    try {
      // What the mind (and a task resuming by itself) sends: never starts Stitch's text engine on its own.
      const r = await run(`try { await window.stitch.invoke('llm:complete', { connectorId: 'llamacpp', model: 'any', messages: [{ role: 'user', content: 'hi' }], maxTokens: 4, background: true }); return 'ran' } catch (e) { return String(e?.message ?? e) }`)
      check('work nobody asked for doesn’t load the text model', /work nobody asked for/.test(r), r)
      const st = await run(`return (await window.stitch.invoke('llama:status')).state`)
      check('the text engine stays stopped', st !== 'running' && st !== 'starting', st)
    } catch (err) {
      check('textload flow', false, err.message)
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

  if (want('info')) {
    console.log('\nthe INFO box: every reply opens with it, the narrator carries it over, a switch turns it off')
    try {
      const tool = (name, args) => run(`const r = await window.__agentTools.run(${JSON.stringify(name)}, ${JSON.stringify(args)}, {}); return r.text`, 120_000).then((t) => JSON.parse(t))
      const made = await tool('create_story', { title: 'E2E info', description: 'A smoke test of the INFO box.', opening: 'You stand on a windswept ridge above a sleeping valley. Mira waits by the cairn.', confirm: true })
      const scenario = made.id ?? made.scenario?.id ?? made.scenario_id
      const started = await tool('start_story', { scenario, play_as: 'yourself', begin: false, confirm: true })
      const adventure = started.id ?? started.adventure?.id ?? started.adventure_id
      const advRef = JSON.stringify(adventure)
      const latest = (what) => run(`const a = window.__stores.db.get('adventures', ${advRef}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p ? ${what} : null`)
      const b1 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'do', text: 'draw my sword' })
      const n1 = llmRequests.slice(b1).find((r) => /\[INFO box:/.test(r.last))
      check('the narrator is asked to open with the INFO box, turn counted', !!n1 && /```INFO\nTURN: 1 \| DATE: … \| LOCATION: … \| TIME: … \| WEATHER: …\nAlias: …/.test(n1.last) && /This is turn 1\./.test(n1.last), n1?.last.slice(-500))
      const p1 = await latest(`({ text: p.text, info: p.info })`)
      check('the box comes off the passage and is kept beside it', !!p1 && !p1.text.includes('```') && /lanterns of the valley/.test(p1.text) && /^TURN: 1 \| DATE: 05\/07\/2323/.test(p1.info ?? '') && /Relationships: Mira: 50/.test(p1.info ?? ''), JSON.stringify(p1))
      const b2 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'say', text: 'Mira, the storm is coming.' })
      const n2 = llmRequests.slice(b2).find((r) => /\[INFO box:/.test(r.last))
      check('the next turn reads the last box back, to carry it over', !!n2 && n2.all.includes('```INFO\nTURN: 1 | DATE: 05/07/2323') && /This is turn 2\./.test(n2.last))
      const info = await tool('get_story', { story: adventure })
      check('get_story shows the box', info.infoBox?.on === true && /^TURN: 2/.test(info.infoBox.latest ?? ''), JSON.stringify(info.infoBox))
      // Retry: each version has its own box.
      const first = await latest(`p.info`)
      await tool('story_turn', { adventure, mode: 'retry' })
      const v = await latest(`({ n: p.alternates?.length, alt: Object.keys(p.altInfo ?? {}).length, info: p.info })`)
      check('Retry: each version keeps its own box', v?.n === 2 && v.alt === 2 && /^TURN: 2/.test(v.info ?? '') && v.info !== first, JSON.stringify(v))
      await tool('edit_story_turn', { adventure, action: 'version', turn: 'last', version: 'previous' })
      check('…and switching versions brings its box back', (await latest(`p.info`)) === first)
      // The play screen: a card above the passage, field names and numbers picked out in the theme's colours.
      await run(`location.hash = '#/play/${adventure}'`)
      const card = await until(`const b = [...document.querySelectorAll('[data-info-box]')].pop(); return b ? { text: b.innerText, keys: b.querySelectorAll('.text-accent').length, nums: b.querySelectorAll('.text-accent-2').length, notes: b.querySelectorAll('.italic').length, above: !!b.closest('[data-passage]') && (b.compareDocumentPosition([...b.closest('[data-passage]').querySelectorAll('p')].pop()) & 4) !== 0 } : false`, 'the INFO box on the play screen', 30_000)
      check('the play screen shows the INFO box above its passage', /^INFO/.test(card.text) && /TURN: 2/.test(card.text) && /Relationships: Mira/.test(card.text) && card.above, JSON.stringify(card))
      check('…field names, numbers and asides picked out', card.keys >= 8 && card.nums >= 4 && card.notes >= 2, JSON.stringify(card))
      check('…and no story game left on the screen', !(await run(`return !!document.querySelector('[data-game-box], [data-scene-picture], [data-aside], [aria-label="Slash commands"]')`)))
      if (shots) {
        await run(`[...document.querySelectorAll('[data-info-box]')].pop()?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('info-box')
        // The switch: side panel → Gameplay → AI models → Storytelling.
        await run(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Settings')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await run(`[...document.querySelectorAll('aside [role=tab], aside button')].find((b) => /gameplay/i.test(b.textContent.trim()))?.click(); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await run(`[...document.querySelectorAll('aside .label-caps')].find((l) => /info box/i.test(l.textContent))?.scrollIntoView({ block: 'center' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('info-switch')
        await run(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Close panel')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 600))
        // Phone width.
        await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
        await run(`location.hash = '#/stories'`)
        await new Promise((r) => setTimeout(r, 800))
        await run(`location.hash = '#/play/${adventure}'`)
        await new Promise((r) => setTimeout(r, 2500))
        await run(`[...document.querySelectorAll('[data-info-box]')].pop()?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('info-box-phone')
        await call('Emulation.clearDeviceMetricsOverride')
      }
      // Off: no box on the screen, the narrator writes only the story and reads no old box.
      await tool('update_story', { story: adventure, settings: { info_box: false } })
      await until(`return !document.querySelector('[data-info-box]')`, 'the INFO box hidden', 15_000)
      check('off: the box is gone from the screen', true)
      const b3 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'continue' })
      const n3 = llmRequests.slice(b3).find((r) => /narrat/i.test(r.full) && !/director behind/.test(r.full))
      check('off: the narrator is told to write only the story', !!n3 && /\[No INFO box: write only the story/.test(n3.last) && !/\[INFO box:/.test(n3.last), n3?.last.slice(-300))
      check('…and is given no old box to copy', !!n3 && !/```INFO/.test(n3.all))
      check('…and the passage has none', (await latest(`p.info ?? null`)) === null)
      await tool('update_story', { story: adventure, settings: { info_box: true } })
      await until(`return !!document.querySelector('[data-info-box]')`, 'the INFO box back', 15_000)
      check('on again: the boxes are back', true)
      // Editing the box by hand (its pencil): the next reply carries the change over.
      await run(`[...document.querySelectorAll('[data-info-box] button')].filter((b) => b.getAttribute('aria-label') === 'Edit the INFO box').pop()?.click(); return true`)
      await until(`return !!document.querySelector('[data-info-box] textarea')`, 'the box’s editor', 10_000)
      await run(`const t = document.querySelector('[data-info-box] textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, t.value.replace(/Health: [^\\n]*/, 'Health: 40% (Wounded Arm)')); t.dispatchEvent(new Event('input', { bubbles: true })); return true`)
      if (shots) {
        await run(`document.querySelector('[data-info-box] textarea')?.closest('[data-info-box]')?.scrollIntoView({ block: 'center' }); return true`)
        await new Promise((r) => setTimeout(r, 700))
        await shot('info-edit')
      }
      await run(`[...document.querySelectorAll('[data-info-box] button')].find((b) => b.textContent.trim() === 'Save')?.click(); return true`)
      const edited = await until(`const a = window.__stores.db.get('adventures', ${advRef}); const p = [...a.actions].reverse().find((x) => x.info); return p && /Health: 40% \\(Wounded Arm\\)/.test(p.info) ? p.info : false`, 'the edited box saved', 10_000)
      check('the box is edited by hand', /Health: 40% \(Wounded Arm\)/.test(edited) && /Relationships: Mira/.test(edited))
      const b4 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'do', text: 'bind the wound' })
      const n4 = llmRequests.slice(b4).find((r) => /\[INFO box:/.test(r.last))
      check('…and the next reply is given the edited box to carry over', !!n4 && n4.all.includes('Health: 40% (Wounded Arm)'))
      // Stitch keeping the box: the narrator writes only the story, then Stitch has the box updated.
      await tool('update_story', { story: adventure, settings: { info_by: 'stitch' } })
      const b5 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'do', text: 'walk down to the valley road' })
      const n5 = llmRequests.slice(b5).find((r) => /narrat/i.test(r.full) && !/director behind|You keep the INFO box/.test(r.full))
      check('Stitch keeps it: the narrator is shown the box and writes only the story', !!n5 && /\[The INFO box as it stands — Stitch keeps it/.test(n5.last) && !/\[INFO box:/.test(n5.last), n5?.last.slice(-400))
      const kept = await until(`const a = window.__stores.db.get('adventures', ${advRef}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p?.info ? { info: p.info, text: p.text } : false`, 'Stitch’s box for the passage', 30_000)
      const turnNow = await run(`return window.__stores.db.get('adventures', ${advRef}).actions.filter((x) => x.type === 'continue').length`)
      check('…the box written after the passage, the turn Stitch’s count', kept.info.startsWith(`TURN: ${turnNow} | DATE: 05/07/2323 | LOCATION: The Valley Road`) && !kept.text.includes('```'), kept.info.split('\n')[0])
      check('…and a field the keeper dropped put back in its place', /Health: 40% \(Wounded Arm\)\nOccupation: Courier/.test(kept.info), kept.info)
      const b6 = llmRequests.length
      await tool('story_turn', { adventure, mode: 'continue' })
      const n6 = llmRequests.slice(b6).find((r) => /narrat/i.test(r.full) && !/director behind|You keep the INFO box/.test(r.full))
      check('…and the next turn is written with it', !!n6 && n6.last.includes(`TURN: ${turnNow} | DATE: 05/07/2323 | LOCATION: The Valley Road`))
      check('the newest box offers Update now while Stitch keeps it', !!(await until(`return !!document.querySelector('[data-info-box] button[aria-label="Update the box from the story"]')`, 'Update now on the newest box', 15_000)))
      if (shots) {
        await run(`[...document.querySelectorAll('[data-info-box]')].pop()?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('info-keeper')
        await run(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Settings')?.click(); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await run(`[...document.querySelectorAll('aside [role=tab], aside button')].find((b) => /gameplay/i.test(b.textContent.trim()))?.click(); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await run(`[...document.querySelectorAll('aside .label-caps')].find((l) => /who keeps it/i.test(l.textContent))?.scrollIntoView({ block: 'center' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('info-who')
        await run(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Close panel')?.click(); return true`)
      }
      await run(`location.hash = '#/'`)
    } catch (err) {
      check('INFO box flow', false, `${err.message} — ${llmRequests.slice(-6).map((r) => r.system.slice(0, 40)).join(' | ')}`)
    }
  }

  // A real model (--real-llm <base url> --real-llm-model <id>): a story played with the INFO box, the narrator keeping
  // it, then Stitch; every box printed for a person to judge, the shape checked.
  if (realLlm && want('info-real')) {
    console.log(`\nthe INFO box on a real model (${realLlmModel})`)
    try {
      const tool = (name, args, ms = 600_000) => run(`const r = await window.__agentTools.run(${JSON.stringify(name)}, ${JSON.stringify(args)}, {}); return r.text`, ms).then((t) => JSON.parse(t))
      // The window's warnings (the box keeper's, the turn's) — printed when something goes wrong.
      await run(`window.__warns = []; const w = console.warn; console.warn = (...a) => { window.__warns.push(a.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : JSON.stringify(x))).join(' ').slice(0, 600)); w(...a) }; return true`)
      const warns = async () => {
        const w = await run(`const w = window.__warns.splice(0); return w`)
        for (const x of w ?? []) console.log(`  ! ${x}`)
      }
      const turnOf = async (mode, text) => {
        const r = await tool('story_turn', { adventure, mode, text })
        if (r.ok === false || r.error) console.log(`  ! story_turn: ${JSON.stringify(r).slice(0, 400)}`)
        await warns()
        return r
      }
      const made = await tool('create_story', {
        title: 'E2E real INFO',
        description: 'A hero in hiding in a future city.',
        opening:
          'Eden City, 2323. Rain streaks the glass of your cramped apartment above a noodle bar in the Low Ring. You are Kai Vance — a courier by day, and the only person alive who knows you carry an unregistered S-Rank ability: you can stop time for three heartbeats. Your phone buzzes. It is Mira, your neighbour and the closest thing you have to a friend: "Kai, there are Bureau agents downstairs asking about you."',
        ai_instructions: 'Write in second person, present tense. Vivid, grounded, with real dialogue.',
        plot_essentials: 'The player is Kai Vance, 24, a courier in the Low Ring of Eden City. Kai secretly carries an unregistered S-Rank ability (stopping time for three heartbeats). Mira Sol is Kai’s neighbour and friend. The Bureau hunts unregistered ability users.',
        confirm: true
      })
      const scenario = made.id ?? made.scenario?.id ?? made.scenario_id
      const started = await tool('start_story', { scenario, play_as: 'hero', hero_name: 'Kai Vance', begin: false, confirm: true })
      const adventure = started.id ?? started.adventure?.id ?? started.adventure_id
      const advRef = JSON.stringify(adventure)
      await tool('update_story', { story: adventure, settings: { response_length: 350, living_world: false, suggest_replies: false } })
      const newest = () => run(`const a = window.__stores.db.get('adventures', ${advRef}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p ? { id: p.id, text: p.text, info: p.info ?? null, n: a.actions.filter((x) => x.type === 'continue').length } : null`)
      const fields = (box) => (box ?? '').split('\n').map((l) => /^\s*([A-Za-z][^:|()\n]{0,32}?):/.exec(l)?.[1]?.trim().toLowerCase()).filter(Boolean)
      const WANT = ['turn', 'alias', 'ability', 'health', 'occupation', 'inventory', 'relationships']
      const show = (label, p, ms) => {
        console.log(`\n  ── ${label} (${(ms / 1000).toFixed(1)} s) ──`)
        console.log((p?.info ?? '(no box)').split('\n').map((l) => `  | ${l}`).join('\n'))
        console.log(`  > ${(p?.text ?? '').replace(/\s+/g, ' ').slice(0, 260)}…`)
      }
      const judge = (label, p, turn) => {
        const f = fields(p?.info)
        check(`${label}: a box, TURN ${turn}`, !!p?.info && new RegExp(`^TURN:\\s*${turn}\\b`).test(p.info), (p?.info ?? '').split('\n')[0])
        check(`${label}: every field there`, WANT.every((w) => f.includes(w)), f.join(', '))
        check(`${label}: the passage has no box in it`, !!p && !/```|^TURN:/m.test(p.text), (p?.text ?? '').slice(0, 120))
      }
      const moves = [
        ['do', 'slip out the back window onto the fire escape'],
        ['say', 'Mira, meet me at the old tram depot. Bring the medkit.'],
        ['do', 'stop time and sprint past the agent blocking the alley']
      ]
      // The narrator keeps the box.
      for (const [mode, text] of moves) {
        const t = Date.now()
        await turnOf(mode, text)
        const p = await newest()
        show(`narrator keeps it — turn ${p?.n}: ${mode} “${text}”`, p, Date.now() - t)
        judge(`narrator, turn ${p?.n}`, p, p?.n)
      }
      // Stitch keeps it; a value edited by hand first.
      const before = await newest()
      const edited = (before?.info ?? '').replace(/^Health:.*$/m, 'Health: 60% (Grazed by a Bureau stun round)')
      await tool('edit_story_turn', { adventure, action: 'info', turn: 'last', text: edited })
      await tool('update_story', { story: adventure, settings: { info_by: 'stitch' } })
      for (const [mode, text] of [
        ['do', 'reach the tram depot and look for Mira'],
        ['say', 'Patch me up — we need to get out of the Low Ring tonight.']
      ]) {
        const t = Date.now()
        await turnOf(mode, text)
        const wrote = Date.now() - t
        const waited = await until(`const a = window.__stores.db.get('adventures', ${advRef}); const p = [...a.actions].reverse().find((x) => x.type === 'continue'); return p?.info ? true : false`, 'Stitch’s box', 300_000).catch(async (e) => {
          await warns()
          throw e
        })
        await warns()
        const p = await newest()
        show(`Stitch keeps it — turn ${p?.n}: ${mode} “${text}” — the passage ${(wrote / 1000).toFixed(1)} s, then its box ${((Date.now() - t - wrote) / 1000).toFixed(1)} s`, p, Date.now() - t)
        judge(`Stitch, turn ${p?.n}`, p, p?.n)
        if (waited && p?.n === (before?.n ?? 0) + 1) check('the hand edit is carried over (or changed by the story)', /Health:/.test(p.info ?? ''), (p.info ?? '').match(/^Health:.*$/m)?.[0])
      }
      if (shots) {
        await run(`location.hash = '#/play/${adventure}'`)
        await new Promise((r) => setTimeout(r, 3000))
        await run(`[...document.querySelectorAll('[data-info-box]')].pop()?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('real-info-box')
        await run(`[...document.querySelectorAll('[data-info-box]')].slice(-2)[0]?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('real-info-box-2')
        await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
        await run(`location.hash = '#/stories'`)
        await new Promise((r) => setTimeout(r, 800))
        await run(`location.hash = '#/play/${adventure}'`)
        await new Promise((r) => setTimeout(r, 2500))
        await run(`[...document.querySelectorAll('[data-info-box]')].pop()?.scrollIntoView({ block: 'start' }); return true`)
        await new Promise((r) => setTimeout(r, 900))
        await shot('real-info-box-phone')
        await call('Emulation.clearDeviceMetricsOverride')
      }
      await run(`location.hash = '#/'`)
    } catch (err) {
      check('INFO box on a real model', false, err.message)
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
      const dialog = await until(`const d = [...document.querySelectorAll('[role=dialog]')].find((x) => x.textContent.includes('Edit picture') && x.textContent.includes('Find text')); return d ? d.textContent.slice(0, 400) : false`, 'the Edit picture dialog', 15_000)
      check('Edit picture opens from the lightbox', /Find text/.test(dialog) && /Change it|Make it again|No image editor/.test(dialog), dialog.slice(0, 160))
      if (ocrModels) {
        await run(`[...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Find text').click(); return true`)
        const boxed = await until(`const d = [...document.querySelectorAll('[role=dialog]')].find((x) => x.textContent.includes('Edit picture') && x.textContent.includes('Find text')); const vals = [...(d?.querySelectorAll('input, textarea') ?? [])].map((i) => i.value); return vals.some((v) => v.includes('NEON NIGHTS')) ? vals.filter(Boolean) : false`, 'Find text boxing the words', 60_000)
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
      // Apps that take one endpoint URL and POST to it as it is (a phone app's POST /v1 got a 404), and Automatic1111's API.
      const isPng = (b64) => Buffer.from(b64 ?? '', 'base64').subarray(1, 4).toString() === 'PNG'
      const appParams = (re) => run(`return (await window.stitch.invoke('db:list', 'assets')).filter((a) => a.origin?.type === 'apps' && !a.hidden && ${re}.test(a.prompt ?? a.params?.prompt ?? '')).map((a) => a.params)`)
      const bare = await fetch(base, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'e2e: a lighthouse at dusk', negative_prompt: 'bad hands', width: 512, height: 512, steps: 20, cfg: 7, scheduler: 'DPM++ 2M Karras', seed: 42 }) })
      const bj = await bare.json()
      check('a picture request POSTed to /v1 itself paints (OpenAI’s data and A1111’s images in one answer)', bare.status === 200 && isPng(bj.data?.[0]?.b64_json) && bj.images?.[0] === bj.data?.[0]?.b64_json && !!bj.info, `${bare.status} ${JSON.stringify(bj).slice(0, 300)}`)
      const light = await appParams('/lighthouse/')
      check('…at the size it asked, with Stitch’s own sampling for the model Stitch picked', light.length === 1 && ((light[0].width === 512 && light[0].height === 512) || light[0].aspect === '1:1') && light[0].seed === 42 && light[0].steps === undefined && light[0].sampler === undefined, JSON.stringify(light))
      const sd = `http://127.0.0.1:${port}/sdapi/v1`
      const models = await (await fetch(`${sd}/sd-models`, { headers: auth })).json()
      check('Automatic1111’s /sdapi/v1/sd-models lists Stitch’s pick and every painting model', Array.isArray(models) && /^Stitch picks/.test(models[0]?.title ?? '') && models.some((m) => m.model_name === 'qwen21-t2i'), JSON.stringify(models).slice(0, 300))
      const basic = { authorization: `Basic ${Buffer.from(`stitch:${made.secret}`).toString('base64')}` }
      const samplers = await fetch(`${sd}/samplers`, { headers: basic })
      check('…its samplers, with the key sent the way A1111 apps send it (Basic auth)', samplers.status === 200 && (await samplers.json()).some((x) => x.name === 'Euler a'), samplers.status)
      const t2i = await (await fetch(`${sd}/txt2img`, { method: 'POST', headers: { ...basic, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'e2e: a paper boat', steps: 12, cfg_scale: 3.5, sampler_name: 'Euler a', scheduler: 'Karras', width: 768, height: 512, seed: 7, override_settings: { sd_model_checkpoint: 'Qwen Image 2.1' } }) })).json()
      const info = JSON.parse(t2i.info ?? '{}')
      check('txt2img paints on the model the app picked, with the app’s own sampling', isPng(t2i.images?.[0]) && info.sd_model_name === 'Qwen Image 2.1' && info.steps === 12 && info.sampler_name === 'Euler a' && info.seed === 7 && t2i.parameters?.prompt === 'e2e: a paper boat', JSON.stringify({ ...t2i, images: t2i.images?.length }).slice(0, 400))
      await fetch(`${sd}/options`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ sd_model_checkpoint: 'qwen21-t2i [0123abcd]' }) })
      const opts = await (await fetch(`${sd}/options`, { headers: auth })).json()
      check('the checkpoint an app picks with POST /options is kept', opts.sd_model_checkpoint === 'qwen21-t2i', JSON.stringify(opts))
      const i2i = await (await fetch(`${sd}/img2img`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'e2e: the boat at night', init_images: [png.toString('base64')], denoising_strength: 0.45, steps: 10 }) })).json()
      const night = await appParams('/boat at night/')
      check('img2img starts from the picture it sent, at its strength, on that checkpoint', isPng(i2i.images?.[0]) && night.length === 1 && !!night[0].initImage && night[0].denoise === 0.45 && night[0].steps === 10, JSON.stringify(night))
      const prog = await fetch(`${sd}/progress?skip_current_image=true`, { headers: auth })
      const pj = await prog.json()
      check('…and A1111’s progress poll answers', prog.status === 200 && typeof pj.progress === 'number' && !!pj.state, JSON.stringify(pj))
      const chatBare = await (await fetch(base, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'hi' }] }) })).json()
      check('a chat POSTed to /v1 itself is answered as a chat', /Hello from the mock model/.test(chatBare.choices?.[0]?.message?.content ?? ''), JSON.stringify(chatBare).slice(0, 200))
      const unsure = await fetch(base, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'mock', prompt: 'Once upon', max_tokens: 5 }) })
      check('…and a body it can’t tell says what to send', unsure.status === 404 && /couldn't tell/.test((await unsure.json()).error?.message ?? ''), unsure.status)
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
    const pages = ['/', '/stories', '/stories/new', '/stories/compose', '/characters', '/characters/studio', '/comfyui', '/canvas', '/generate/audio', '/generate/voice', '/studio', '/studio/music', '/studio/music/library/songs', '/studio/music/radio', '/studio/3d', '/studio/apps', '/studio/apps/openjutsu', '/assets', '/projects', '/trash', '/mind', '/models', '/skills', '/skills/edit/new', '/connectors', '/connectors?tab=keys', '/agents', '/settings', '/settings?tab=appearance', '/settings?tab=images', '/settings?tab=gpus', '/settings?tab=computers', '/settings?tab=engine', '/settings?tab=agents', '/settings?tab=automations', '/settings?tab=storage', '/settings?tab=backups', '/settings?tab=phone', '/settings?tab=updates']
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
  // (the haru step starts a call on purpose before Haru — or voice chat — is installed)
  const benign = new RegExp(`THREE\\.WebGLProgram|X4122|ResizeObserver loop|Download the React DevTools|insufficient system resources|voice:haruStart failed: Haru(’s calls use voice chat’s listening| isn’t installed yet)|llm:complete failed: The text model isn’t loaded, and Stitch doesn’t load it for work nobody asked for${haruDir ? '|voice:haruStart failed' : ''}`, 'i')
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
