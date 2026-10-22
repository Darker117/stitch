// Unit checks for the automated-flow planner (src/main/services/flows/plan.ts) against realistic
// snapshots: full GPUs, linked PCs, loaded models, intents. Pure — no Electron, no GPUs touched.
// Run: node scripts/test-flow-planner.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'flow-planner-'))
const out = join(dir, 'plan.mjs')
await build({
  entryPoints: [join(root, 'src/main/services/flows/plan.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  alias: { '@shared': join(root, 'src/shared') },
  logLevel: 'error'
})
const { planFlow } = await import(pathToFileURL(out).href)
const stylesOut = join(dir, 'styles.mjs')
await build({ entryPoints: [join(root, 'src/shared/image-styles.ts')], bundle: true, format: 'esm', platform: 'node', outfile: stylesOut, logLevel: 'error' })
const { RECIPE_BASES: B } = await import(pathToFileURL(stylesOut).href)
rmSync(dir, { recursive: true, force: true })

const GB = 2 ** 30
const DEFAULTS = { text: 'auto', images: 'auto', voice: 'auto', makeRoom: true, unloadUserModels: false, preferLoaded: true, showPlan: false }

const recipe = (id, name, family, need, extra = {}) => ({ id, name, kind: 'image', mode: 'text', family, available: true, need: need * GB, estSeconds: 15, refs: false, ...extra })
const RECIPES = [
  recipe('krea2-t2i', 'Krea 2 Turbo', 'Krea 2', 12, { baseModelMatch: B['krea2-t2i'] }),
  recipe('qwen21-t2i', 'Qwen Image 2.1', 'Qwen Image', 18, { baseModelMatch: B['qwen21-t2i'] }),
  recipe('flux2-klein', 'Flux 2 Klein', 'Flux 2', 9, { mode: 'reference', refs: true, baseModelMatch: B['flux2-klein'] }),
  recipe('qwen21-edit', 'Qwen Image 2.1 Edit', 'Qwen Image', 18, { mode: 'reference', refs: true, baseModelMatch: B['qwen21-edit'] }),
  recipe('anima-t2i', 'Anima', 'Anima', 6, { baseModelMatch: B['anima-t2i'] }),
  recipe('sdxl-checkpoint', 'SDXL checkpoint', 'SDXL', 8, {
    baseModelMatch: B['sdxl-checkpoint'],
    autoModel: 'waiIllustrious_v14.safetensors',
    choices: [
      { name: 'waiIllustrious_v14.safetensors', bytes: 6.9 * GB, base: 'Illustrious', need: 8.5 * GB },
      { name: 'juggernautXL_v9.safetensors', bytes: 6.9 * GB, base: 'SDXL 1.0', need: 8.5 * GB }
    ]
  }),
  { ...recipe('h3-fast', 'FastH3', 'MiniMax H3', 22), kind: 'video', mode: 'first-frame' },
  { ...recipe('h3-reference', 'H3 reference', 'MiniMax H3', 26), kind: 'video', mode: 'reference', refs: true },
  { ...recipe('ace-step-music', 'ACE-Step 1.5 Music', 'ACE-Step', 9), kind: 'audio', estSeconds: 40 },
  { ...recipe('yue2-music', 'YuE2 Songs', 'YuE', 7), kind: 'audio', estSeconds: 300 },
  { ...recipe('minimax-music3', 'MiniMax Music 3', 'MiniMax Music', 10), kind: 'audio', estSeconds: 120 },
  { ...recipe('stable-audio-sfx', 'Stable Audio 3', 'Stable Audio', 5), kind: 'audio', estSeconds: 20 }
]

function snap(p = {}) {
  return {
    devices: p.devices ?? [
      { key: 'local:0', label: 'RTX 4090', pc: 'This PC', index: 0, total: 24 * GB, free: 22 * GB, online: true },
      { key: 'local:1', label: 'RTX 4080', pc: 'This PC', index: 1, total: 16 * GB, free: 15 * GB, online: true }
    ],
    holders: p.holders ?? [],
    texts: p.texts ?? [],
    defaultLlm: p.defaultLlm,
    comfy: p.comfy ?? [
      { connectorId: 'comfy-gpu0', name: 'ComfyUI · RTX 4090', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 },
      { connectorId: 'comfy-gpu1', name: 'ComfyUI · RTX 4080', device: 'local:1', online: true, roles: [], busy: 0, reserved: 0 }
    ],
    recipes: p.recipes ?? RECIPES,
    llama: { available: true, autoLoad: true, ctx: 8192, off: [], ...(p.llama ?? {}) },
    voice: { installed: true, local: true, running: false, busy: false, auto: 0, need: 4.5 * GB, ...(p.voice ?? {}) },
    ram: p.ram ?? { total: 64 * GB, free: 40 * GB }
  }
}

const lms = (model, name, gbs, extra = {}) => ({ connectorId: 'lmstudio', connectorName: 'LM Studio', kind: 'lmstudio', model, name, local: true, path: `C:/Users/x/.lmstudio/models/pub/${model}/${model}.gguf`, bytes: gbs * GB, kvPerToken: 96 * 1024, compute: 0.6 * GB, ...extra })

let failed = 0
function check(name, cond, plan) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}`)
    if (plan) console.log(JSON.stringify({ summary: plan.summary, text: plan.text, image: plan.image, edit: plan.edit, voice: plan.voice, audio: plan.audio, actions: plan.actions, sequence: plan.sequence, notes: plan.notes }, null, 2))
  }
}
const run = (s, req, cfg = {}) => planFlow(s, req, { ...DEFAULTS, ...cfg }, 'test', 0)

// 1. GPU1 is full with a 14 GB image model in ComfyUI; a 16 GB GGUF (LM Studio) is wanted → llama.cpp on GPU0.
console.log('Big text model while GPU1 is full with an image model')
{
  const s = snap({
    devices: [
      { key: 'local:0', label: 'RTX 4090', pc: 'This PC', index: 0, total: 24 * GB, free: 22.5 * GB, online: true },
      { key: 'local:1', label: 'RTX 4080', pc: 'This PC', index: 1, total: 16 * GB, free: 1.6 * GB, online: true }
    ],
    holders: [{ id: 'comfy:comfy-gpu1', kind: 'comfy', label: 'ComfyUI · RTX 4080', on: { 'local:1': 14 * GB }, busy: false, model: 'Krea 2 Turbo', connectorId: 'comfy-gpu1', user: false }],
    comfy: [
      { connectorId: 'comfy-gpu0', name: 'ComfyUI · RTX 4090', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 },
      { connectorId: 'comfy-gpu1', name: 'ComfyUI · RTX 4080', device: 'local:1', online: true, roles: [], busy: 0, reserved: 14 * GB, last: { recipeId: 'krea2-t2i' } }
    ],
    texts: [lms('qwen3-27b', 'Qwen3 27B', 16, { params: 27 })],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-27b' }
  })
  const p = run(s, { kind: 't', needs: { text: { purpose: 'creative' } } })
  check('text runs through llama.cpp', p.text?.engine === 'llamacpp' && p.text?.connectorId === 'llamacpp', p)
  check('on GPU0 only', JSON.stringify(p.text?.devices) === '["local:0"]', p)
  check('LM Studio model rerouted (via)', p.text?.via?.model === 'qwen3-27b', p)
  check('pins the llama engine', p.actions.some((a) => a.kind === 'llama-pin' && a.devices?.[0] === 'local:0'), p)
  check('leaves the image model alone', !p.actions.some((a) => a.kind === 'comfy-free'), p)

  const p2 = run(s, { kind: 't', prompt: 'a moody street scene at night', needs: { text: { purpose: 'creative' }, image: { intent: 'a moody street scene at night' } } })
  check('with images: text on GPU0, images stay on GPU1 where Krea is loaded', p2.text?.devices?.[0] === 'local:0' && p2.image?.device === 'local:1' && p2.image?.loaded, p2)
  check('images pinned to that ComfyUI', p2.image?.connectorId === 'comfy-gpu1', p2)
}

// 2. Both GPUs busy.
console.log('Both GPUs busy')
{
  const base = {
    devices: [
      { key: 'local:0', label: 'RTX 4090', pc: 'This PC', index: 0, total: 24 * GB, free: 9 * GB, online: true },
      { key: 'local:1', label: 'RTX 4080', pc: 'This PC', index: 1, total: 16 * GB, free: 1.6 * GB, online: true }
    ],
    holders: [
      { id: 'comfy:comfy-gpu0', kind: 'comfy', label: 'ComfyUI · RTX 4090', on: { 'local:0': 13 * GB }, busy: false, model: 'Qwen Image 2.1', connectorId: 'comfy-gpu0', user: false },
      { id: 'comfy:comfy-gpu1', kind: 'comfy', label: 'ComfyUI · RTX 4080', on: { 'local:1': 14 * GB }, busy: false, model: 'Krea 2 Turbo', connectorId: 'comfy-gpu1', user: false }
    ],
    comfy: [
      { connectorId: 'comfy-gpu0', name: 'ComfyUI · RTX 4090', device: 'local:0', online: true, roles: [], busy: 0, reserved: 13 * GB, last: { recipeId: 'qwen21-t2i' } },
      { connectorId: 'comfy-gpu1', name: 'ComfyUI · RTX 4080', device: 'local:1', online: true, roles: [], busy: 0, reserved: 14 * GB, last: { recipeId: 'krea2-t2i' } }
    ],
    texts: [lms('qwen3-27b', 'Qwen3 27B', 16, { params: 27 })],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-27b' }
  }
  const req = { kind: 't', needs: { text: { purpose: 'creative' }, image: { intent: 'a castle on a hill' } } }
  const p = run(snap(base), req)
  check('make room: frees the idle ComfyUI that isn’t rendering', p.actions.some((a) => a.kind === 'comfy-free' && a.target === 'comfy-gpu0' && a.phase === 'text'), p)
  check('text lands on the freed GPU', p.text?.devices?.[0] === 'local:0' && p.text?.engine === 'llamacpp', p)
  check('images on the GPU that has Krea loaded', p.image?.device === 'local:1' && p.image?.loaded, p)
  const q = run(snap(base), req, { makeRoom: false })
  check('make room off: nothing is freed', !q.actions.some((a) => ['comfy-free', 'llama-stop', 'lmstudio-unload', 'ollama-unload', 'voice-unload'].includes(a.kind)), q)
  check('make room off: text on the CPU or partly in RAM, and it says slow', !!q.text?.slow || q.text?.devices?.[0] === 'cpu', q)
}

// 3. A linked PC with room.
console.log('Linked PC')
{
  const s = snap({
    devices: [
      { key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 1.5 * GB, online: true },
      { key: 'node1:0', label: 'RTX 3090', pc: 'Studio PC', node: 'node1', index: 0, total: 24 * GB, free: 23 * GB, online: true }
    ],
    holders: [{ id: 'lmstudio:lmstudio|gemma-27b', kind: 'lmstudio', label: 'Gemma 27B', on: { 'local:0': 14 * GB }, busy: false, model: 'gemma-27b', connectorId: 'lmstudio', user: true }],
    comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 }],
    texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 }), { ...lms('gemma-27b', 'Gemma 27B', 14, { params: 27 }), loaded: { holderId: 'lmstudio:lmstudio|gemma-27b' } }],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' }
  })
  const p = run(s, { kind: 't', needs: { text: { purpose: 'creative' } } }, { makeRoom: false })
  check('text goes to the linked PC’s GPU', p.text?.devices?.[0] === 'node1:0', p)
  check('says where', /Studio PC/.test(p.text?.where ?? ''), p)
}

// 4–7. Intent → image model.
console.log('Intent')
{
  const s = snap({})
  const anime = run(s, { kind: 't', needs: { image: { intent: 'anime girl with silver hair, manga style' } } })
  check('anime → Anima', anime.image?.recipeId === 'anima-t2i', anime)
  const noAnima = run(snap({ recipes: RECIPES.filter((r) => r.id !== 'anima-t2i') }), { kind: 't', needs: { image: { intent: 'cel-shaded illustration of a knight' } } })
  check('illustration without Anima → Illustrious checkpoint', noAnima.image?.recipeId === 'sdxl-checkpoint' && !noAnima.image?.model, noAnima)
  const photo = run(s, { kind: 't', needs: { image: { intent: 'a photo of an old fisherman, 85mm, bokeh' } } })
  check('photo → Krea', photo.image?.recipeId === 'krea2-t2i', photo)
  const photoSdxl = run(snap({ recipes: RECIPES.filter((r) => !['krea2-t2i', 'flux2-klein', 'qwen21-t2i'].includes(r.id)) }), { kind: 't', needs: { image: { intent: 'realistic photo of a chef' } } })
  check('photo with only SDXL → the photoreal checkpoint', photoSdxl.image?.recipeId === 'sdxl-checkpoint' && /juggernaut/.test(photoSdxl.image?.model ?? ''), photoSdxl)
  const letters = run(s, { kind: 't', needs: { image: { intent: 'a vintage poster that says "GRAND OPENING"' } } })
  check('lettering → Qwen Image', letters.image?.recipeId === 'qwen21-t2i', letters)
  const edit = run(s, { kind: 't', needs: { edit: { intent: 'same person in a red coat' } } })
  check('references → Qwen Edit', edit.edit?.recipeId === 'qwen21-edit', edit)
  const mine = run(s, { kind: 't', needs: { image: { intent: 'anime girl', recipeId: 'krea2-t2i' } } })
  check('the user’s explicit choice wins', mine.image?.recipeId === 'krea2-t2i' && /your choice/.test(mine.image?.reason ?? ''), mine)
  const loras = run(s, { kind: 't', needs: { image: { intent: 'a portrait', loraBases: ['Illustrious'] } } })
  check('LoRA family wins', loras.image?.recipeId === 'sdxl-checkpoint', loras)
}

// Already loaded preference.
console.log('Already loaded')
{
  const s = snap({
    comfy: [
      { connectorId: 'comfy-gpu0', name: 'ComfyUI · RTX 4090', device: 'local:0', online: true, roles: [], busy: 0, reserved: 10 * GB, last: { recipeId: 'flux2-klein' } },
      { connectorId: 'comfy-gpu1', name: 'ComfyUI · RTX 4080', device: 'local:1', online: true, roles: [], busy: 0, reserved: 0 }
    ]
  })
  const p = run(s, { kind: 't', needs: { image: { intent: 'a lighthouse at dusk' } } })
  check('neutral prompt → the loaded Flux 2 Klein', p.image?.recipeId === 'flux2-klein' && p.image?.loaded && p.image?.connectorId === 'comfy-gpu0', p)
  const q = run(s, { kind: 't', needs: { image: { intent: 'a lighthouse at dusk' } } }, { preferLoaded: false })
  check('prefer loaded off → the default family (Krea)', q.image?.recipeId === 'krea2-t2i', q)
  const r = run(s, { kind: 't', needs: { image: { intent: 'anime lighthouse keeper' } } })
  check('loaded model that doesn’t fit the intent loses', r.image?.recipeId === 'anima-t2i', r)
  const st = run(s, { kind: 't', needs: { image: { intent: 'a lighthouse at dusk', stable: true } } })
  check('stable look ignores what’s loaded', st.image?.recipeId === 'krea2-t2i', st)
}

// Text for extraction: a small loaded model when it saves real time.
console.log('Extraction')
{
  const small = { ...lms('bonsai-4b', 'Bonsai 4B', 8, { params: 4 }), loaded: { holderId: 'lmstudio:lmstudio|bonsai-4b' } }
  const holders = [{ id: 'lmstudio:lmstudio|bonsai-4b', kind: 'lmstudio', label: 'Bonsai 4B', on: { 'local:0': 4 * GB, 'local:1': 4 * GB }, busy: false, model: 'bonsai-4b', connectorId: 'lmstudio', user: true }]
  const big = lms('qwen3-27b', 'Qwen3 27B', 16, { params: 27 })
  const p = run(snap({ texts: [big, small], holders, defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-27b' } }), { kind: 't', needs: { text: { purpose: 'extract', calls: 3 } } })
  check('extract → the loaded 4B instead of loading 27B', p.text?.model === 'bonsai-4b' && p.text?.loaded && p.text?.swapped, p)
  const bigLoaded = { ...big, loaded: { holderId: 'lmstudio:lmstudio|qwen3-27b' } }
  const h2 = [...holders, { id: 'lmstudio:lmstudio|qwen3-27b', kind: 'lmstudio', label: 'Qwen3 27B', on: { 'local:0': 16 * GB }, busy: false, model: 'qwen3-27b', connectorId: 'lmstudio', user: true }]
  const q = run(snap({ texts: [bigLoaded, small], holders: h2, defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-27b' } }), { kind: 't', needs: { text: { purpose: 'extract', calls: 3 } } })
  check('preferred model already loaded → kept', q.text?.model === 'qwen3-27b' && q.text?.loaded, q)
  const c = run(snap({ texts: [big, small], holders, defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-27b' } }), { kind: 't', needs: { text: { purpose: 'creative' } } })
  check('creative writing keeps the default model', c.text?.name === 'Qwen3 27B', c)
  const cloud = run(snap({ texts: [{ connectorId: 'openai', connectorName: 'OpenAI', kind: 'openai', model: 'gpt-5', name: 'GPT-5', local: false }, small], holders, defaultLlm: { connectorId: 'openai', model: 'gpt-5' } }), { kind: 't', needs: { text: { purpose: 'extract' } } })
  check('a cloud default stays', cloud.text?.engine === 'cloud', cloud)
  const mine = run(snap({ texts: [big, small], holders }), { kind: 't', needs: { text: { purpose: 'extract', llm: { connectorId: 'lmstudio', model: 'qwen3-27b' } } } })
  check('explicit text model wins', mine.text?.name === 'Qwen3 27B', mine)
}

// One GPU: text and images take turns.
console.log('One GPU, taking turns')
{
  const s = snap({
    devices: [{ key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 3 * GB, online: true }],
    holders: [{ id: 'comfy:comfy-local', kind: 'comfy', label: 'ComfyUI', on: { 'local:0': 12 * GB }, busy: false, model: 'Krea 2 Turbo', connectorId: 'comfy-local', user: false }],
    comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 12 * GB, last: { recipeId: 'krea2-t2i' } }],
    texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 })],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' }
  })
  const p = run(s, { kind: 't', needs: { text: { purpose: 'extract', calls: 2 }, image: { intent: 'portrait of a knight' } } })
  check('sequence text → images', JSON.stringify(p.sequence) === '["text","images"]', p)
  check('ComfyUI freed for the text phase', p.actions.some((a) => a.kind === 'comfy-free' && a.phase === 'text'), p)
  check('text released before the images', p.actions.some((a) => a.kind === 'text-release' && a.phase === 'images'), p)
  check('images still use the loaded Krea', p.image?.recipeId === 'krea2-t2i', p)
}

// A model that stays in use (a story being played): never loaded twice; let go for a render only when the GPU is
// really short (it loads again for the next turn), never when a picture only needs a little room.
console.log('Kept models')
{
  const s = snap({
    devices: [{ key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 3 * GB, online: true }],
    holders: [{ id: 'comfy:comfy-local', kind: 'comfy', label: 'ComfyUI', on: { 'local:0': 12 * GB }, busy: false, model: 'Krea 2 Turbo', connectorId: 'comfy-local', user: false }],
    comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 12 * GB, last: { recipeId: 'krea2-t2i' } }],
    texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 })],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' }
  })
  const p = run(s, { kind: 't', needs: { text: { purpose: 'extract', keep: true }, image: { intent: 'portrait of a knight' } } })
  check('no second copy through llama.cpp', p.text?.engine !== 'llamacpp', p)
  check('far too little room: the story model and the pictures take turns', JSON.stringify(p.sequence) === '["text","images"]' && p.actions.some((a) => a.kind === 'text-release' && a.phase === 'images'), p)
  check('the loaded Krea stays the pick', p.image?.recipeId === 'krea2-t2i', p)
  check('the plan says it loads again for the next turn', p.notes.some((n) => /loads again for the next turn/.test(n)), p)

  // A 24 GB card with the story model loaded (7 GB) and 6 GB free: Krea (12 GB) is short by ~7 GB; released, it fits.
  const loaded = (free) =>
    snap({
      devices: [{ key: 'local:0', label: 'RTX 4090', pc: 'This PC', index: 0, total: 24 * GB, free: free * GB, online: true }],
      holders: [{ id: 'lmstudio:lmstudio|gemma-12b', kind: 'lmstudio', label: 'Gemma 12B', on: { 'local:0': 7 * GB }, busy: false, model: 'gemma-12b', connectorId: 'lmstudio', user: false }],
      comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 }],
      texts: [{ ...lms('gemma-12b', 'Gemma 12B', 7, { params: 12 }), loaded: { holderId: 'lmstudio:lmstudio|gemma-12b' } }],
      defaultLlm: { connectorId: 'lmstudio', model: 'gemma-12b' }
    })
  const story = { kind: 'story', consent: 'denied', needs: { text: { purpose: 'extract', keep: true, prefer: { connectorId: 'lmstudio', model: 'gemma-12b' } }, image: { intent: 'a photo', recipeId: 'krea2-t2i', stable: true } } }
  const short = run(loaded(6), story)
  check('loaded by Stitch, picture far short: released before the images, no question asked', short.actions.some((a) => a.kind === 'text-release' && a.phase === 'images' && !a.ask) && !short.ask, short)
  const little = run(loaded(12.2), story)
  check('only a little short: the story model stays loaded', !little.actions.some((a) => a.kind === 'text-release'), little)
  const theirs = snap({ ...loaded(6) })
  theirs.holders = theirs.holders.map((h) => ({ ...h, user: true }))
  const mine = run(theirs, story)
  check('loaded by the user, in the background: never released', !mine.actions.some((a) => a.kind === 'text-release'), mine)
}

// Clips make room like pictures do: idle holders first, then the text model takes turns.
console.log('Video, making room')
{
  const s = snap({
    devices: [{ key: 'local:0', label: 'RTX 4090', pc: 'This PC', index: 0, total: 24 * GB, free: 8 * GB, online: true }],
    holders: [
      { id: 'voice', kind: 'voice', label: 'Stitch Voice', on: { 'local:0': 4 * GB }, busy: false, user: false },
      { id: 'comfy:comfy-img', kind: 'comfy', label: 'ComfyUI (images)', on: { 'local:0': 11 * GB }, busy: false, model: 'Krea 2 Turbo', connectorId: 'comfy-img', user: false }
    ],
    comfy: [
      { connectorId: 'comfy-img', name: 'ComfyUI (images)', device: 'local:0', online: true, roles: ['image'], busy: 0, reserved: 11 * GB, last: { recipeId: 'krea2-t2i' } },
      { connectorId: 'comfy-vid', name: 'ComfyUI (video)', device: 'local:0', online: true, roles: ['video'], busy: 0, reserved: 0 }
    ]
  })
  const p = run(s, { kind: 't', needs: { video: { dialogue: true } } })
  check('frees the idle pictures cache before the clips', p.actions.some((a) => a.kind === 'comfy-free' && a.target === 'comfy-img' && a.phase === 'video'), p)
  check('and the voice engine when that is not enough', p.actions.some((a) => a.kind === 'voice-unload' && a.phase === 'video'), p)
}

// Hardware pinned in Settings → Automations.
console.log('Settings → Automations hardware')
{
  const s = snap({ texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 })], defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' } })
  const p = run(s, { kind: 't', needs: { text: { purpose: 'creative' }, image: { intent: 'x' } } }, { text: 'local:1', images: 'local:0' })
  check('text on the chosen GPU', JSON.stringify(p.text?.devices) === '["local:1"]', p)
  check('images on the chosen GPU', p.image?.device === 'local:0' && p.image?.connectorId === 'comfy-gpu0', p)
  const cpu = run(s, { kind: 't', needs: { text: { purpose: 'creative' } } }, { text: 'cpu' })
  check('text on the CPU when asked', cpu.text?.devices?.[0] === 'cpu' && cpu.text?.slow, cpu)
  const gone = run(s, { kind: 't', needs: { text: { purpose: 'creative' } } }, { text: 'node9:0' })
  check('a GPU that isn’t there → Auto, with a note', gone.notes.some((n) => /isn't available/.test(n)), gone)
  const noLlama = run(snap({ ...{ texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 })] }, defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' }, llama: { available: false } }), { kind: 't', needs: { text: { purpose: 'creative' } } }, { text: 'local:1' })
  check('without the llama.cpp engine: LM Studio places it, and the plan says why', noLlama.text?.engine === 'lmstudio' && noLlama.notes.some((n) => /llama\.cpp engine/.test(n)), noLlama)
}

// Asking before unloading the user's models.
console.log('Consent')
{
  const s = snap({
    devices: [{ key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 3 * GB, online: true }],
    holders: [{ id: 'lmstudio:lmstudio|gemma-12b', kind: 'lmstudio', label: 'Gemma 12B', on: { 'local:0': 12 * GB }, busy: false, model: 'gemma-12b', connectorId: 'lmstudio', user: true }],
    comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 }],
    texts: [{ ...lms('gemma-12b', 'Gemma 12B', 8, { params: 12 }), loaded: { holderId: 'lmstudio:lmstudio|gemma-12b' } }],
    defaultLlm: { connectorId: 'lmstudio', model: 'gemma-12b' }
  })
  const req = { kind: 't', needs: { image: { intent: 'a dragon' } } }
  const p = run(s, req)
  check('asks before unloading a model the user loaded', p.ask && p.actions.some((a) => a.kind === 'lmstudio-unload' && a.ask), p)
  const q = run(s, { ...req, consent: 'denied' })
  check('declined: nothing of theirs is unloaded', !q.ask && !q.actions.some((a) => a.kind === 'lmstudio-unload'), q)
  const r = run(s, req, { unloadUserModels: true })
  check('allowed in Settings: unloads without asking', !r.ask && r.actions.some((a) => a.kind === 'lmstudio-unload' && !a.ask), r)
}

// A model LM Studio spreads over both GPUs: unloading it frees room on both.
console.log('Spread holders')
{
  const s = snap({
    devices: [
      { key: 'local:0', label: 'RTX 5060 Ti', pc: 'This PC', index: 0, total: 16 * GB, free: 2 * GB, online: true },
      { key: 'local:1', label: 'RTX 4080', pc: 'This PC', index: 1, total: 16 * GB, free: 3.5 * GB, online: true }
    ],
    holders: [{ id: 'lmstudio:lmstudio|bonsai-4b', kind: 'lmstudio', label: 'Bonsai 4B', on: { 'local:0': 6.8 * GB, 'local:1': 6.1 * GB }, busy: false, model: 'bonsai-4b', connectorId: 'lmstudio', user: true }],
    comfy: [],
    texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 })],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' },
    llama: { available: false }
  })
  const p = run(s, { kind: 't', needs: { text: { purpose: 'creative' } } }, { unloadUserModels: true })
  const unloads = p.actions.filter((a) => a.kind === 'lmstudio-unload')
  check('one unload covers both GPUs', unloads.length === 1 && Math.abs(unloads[0].bytes - 12.9 * GB) < 0.01 * GB, p)
  check('and the model fits after it (not slow)', !p.text?.slow, p)
}

// Voice.
console.log('Voice')
{
  const s = snap({
    devices: [
      { key: 'local:0', label: 'RTX 4090', pc: 'This PC', index: 0, total: 24 * GB, free: 2 * GB, online: true },
      { key: 'local:1', label: 'RTX 4080', pc: 'This PC', index: 1, total: 16 * GB, free: 12 * GB, online: true }
    ],
    voice: { auto: 0 }
  })
  const p = run(s, { kind: 't', needs: { voice: { design: true } } })
  check('voice goes where there is room', p.voice?.device === 'local:1', p)
  check('and the engine is moved there', p.actions.some((a) => a.kind === 'voice-device' && a.devices?.[0] === 'local:1'), p)
  const cpu = run(s, { kind: 't', needs: { voice: {} } }, { voice: 'cpu' })
  check('voice on the CPU when asked', cpu.voice?.device === 'cpu', cpu)
}

// Video.
console.log('Video')
{
  const p = run(snap({}), { kind: 't', needs: { video: { dialogue: true, refs: true } } })
  check('clips with characters → H3 reference', p.video?.recipeId === 'h3-reference', p)
  const q = run(snap({}), { kind: 't', needs: { video: { dialogue: true } } })
  check('clips without references → FastH3', q.video?.recipeId === 'h3-fast', q)
}

// Music and sounds.
console.log('Music')
{
  const p = run(snap({}), { kind: 't', needs: { audio: {} } })
  check('songs → ACE-Step', p.audio?.recipeId === 'ace-step-music' && !!p.audio?.connectorId, p)
  check('the summary says where the music goes', /Music · ACE-Step 1\.5 Music on/.test(p.summary), p)
  const noAce = run(snap({ recipes: RECIPES.map((r) => (r.id === 'ace-step-music' ? { ...r, available: false } : r)) }), { kind: 't', needs: { audio: {} } })
  check('without ACE-Step → YuE2', noAce.audio?.recipeId === 'yue2-music', noAce)
  const sfx = run(snap({}), { kind: 't', needs: { audio: { sound: true } } })
  check('sounds → Stable Audio', sfx.audio?.recipeId === 'stable-audio-sfx', sfx)
  const mine = run(snap({}), { kind: 't', needs: { audio: { recipeId: 'minimax-music3' } } })
  check('the user’s music model wins', mine.audio?.recipeId === 'minimax-music3' && /your choice/.test(mine.audio?.reason ?? ''), mine)
  const loaded = run(
    snap({
      comfy: [
        { connectorId: 'comfy-gpu0', name: 'ComfyUI · RTX 4090', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 },
        { connectorId: 'comfy-gpu1', name: 'ComfyUI · RTX 4080', device: 'local:1', online: true, roles: [], busy: 0, reserved: 8 * GB, last: { recipeId: 'yue2-music' } }
      ]
    }),
    { kind: 't', needs: { audio: {} } }
  )
  check('a music model already loaded is used, where it is', loaded.audio?.recipeId === 'yue2-music' && loaded.audio?.loaded && loaded.audio?.connectorId === 'comfy-gpu1', loaded)
  const none = run(snap({ recipes: RECIPES.filter((r) => r.kind !== 'audio') }), { kind: 't', needs: { audio: {} } })
  check('no music model → a note, no plan', !none.audio && none.notes.some((n) => /No music model/.test(n)), none)
  const roles = run(
    snap({
      comfy: [
        { connectorId: 'comfy-img', name: 'ComfyUI (images)', device: 'local:0', online: true, roles: ['image'], busy: 0, reserved: 0 },
        { connectorId: 'comfy-any', name: 'ComfyUI', device: 'local:1', online: true, roles: [], busy: 0, reserved: 0 }
      ]
    }),
    { kind: 't', needs: { audio: {} } }
  )
  check('only a ComfyUI that takes audio jobs', roles.audio?.connectorId === 'comfy-any', roles)
}

console.log('Music, one GPU with the lyrics model')
{
  const s = snap({
    devices: [{ key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 15 * GB, online: true }],
    comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 }],
    texts: [lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 })],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' }
  })
  const p = run(s, { kind: 'music-create', needs: { text: { purpose: 'creative' }, audio: {} } })
  check('text and music take turns', JSON.stringify(p.sequence) === '["text","audio"]', p)
  check('the lyrics model is released before the music', p.actions.some((a) => a.kind === 'text-release' && a.phase === 'audio'), p)
  check('music pinned to that ComfyUI', p.audio?.connectorId === 'comfy-local', p)
  const kept = run(s, { kind: 'music-create', needs: { text: { purpose: 'creative', keep: true }, audio: {} } })
  check('a kept text model is never released for the music', !kept.actions.some((a) => a.kind === 'text-release'), kept)
  // The user's own loaded model, after they chose "Keep them loaded" (consent denied).
  const own = snap({
    devices: [{ key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 6 * GB, online: true }],
    holders: [{ id: 'lmstudio:lmstudio|qwen3-14b', kind: 'lmstudio', label: 'Qwen3 14B', on: { 'local:0': 9 * GB }, busy: false, model: 'qwen3-14b', connectorId: 'lmstudio', user: true }],
    comfy: [{ connectorId: 'comfy-local', name: 'ComfyUI', device: 'local:0', online: true, roles: [], busy: 0, reserved: 0 }],
    texts: [{ ...lms('qwen3-14b', 'Qwen3 14B', 9, { params: 14 }), loaded: { holderId: 'lmstudio:lmstudio|qwen3-14b' } }],
    defaultLlm: { connectorId: 'lmstudio', model: 'qwen3-14b' }
  })
  const keepThem = run(own, { kind: 'music-create', consent: 'denied', needs: { text: { purpose: 'creative' }, audio: {} } })
  check('“keep them loaded”: the user’s own model is never released for the music', !keepThem.actions.some((a) => a.kind === 'text-release'), keepThem)
  const askFirst = run(own, { kind: 'music-create', needs: { text: { purpose: 'creative' }, audio: {} } })
  check('without an answer yet, releasing the user’s model asks first', askFirst.actions.some((a) => a.kind === 'text-release' && a.phase === 'audio' && a.ask), askFirst)
}

console.log('Music, making room')
{
  const s = snap({
    devices: [{ key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 3 * GB, online: true }],
    holders: [{ id: 'comfy:comfy-other', kind: 'comfy', label: 'ComfyUI (another)', on: { 'local:0': 11 * GB }, busy: false, model: 'Krea 2 Turbo', connectorId: 'comfy-other', user: false }],
    comfy: [
      { connectorId: 'comfy-music', name: 'ComfyUI · music', device: 'local:0', online: true, roles: ['audio'], busy: 0, reserved: 0 },
      { connectorId: 'comfy-other', name: 'ComfyUI (another)', device: 'local:0', online: true, roles: ['image'], busy: 0, reserved: 11 * GB, last: { recipeId: 'krea2-t2i' } }
    ]
  })
  const p = run(s, { kind: 't', needs: { audio: {} } })
  check('frees the idle ComfyUI that fills the GPU, before the music', p.actions.some((a) => a.kind === 'comfy-free' && a.target === 'comfy-other' && a.phase === 'audio'), p)
  const q = run(s, { kind: 't', needs: { audio: {} } }, { makeRoom: false })
  check('make room off: nothing freed, and it says it’s short', !q.actions.some((a) => a.kind === 'comfy-free') && q.notes.some((n) => /short by/.test(n)), q)
}

console.log('A linked PC that lacks the files')
{
  const devices = [
    { key: 'local:0', label: 'RTX 4080', pc: 'This PC', index: 0, total: 16 * GB, free: 15 * GB, online: true },
    { key: 'node1:0', label: 'RTX 3090', pc: 'Studio PC', node: 'node1', index: 0, total: 24 * GB, free: 23.5 * GB, online: true }
  ]
  const nodeInst = (capable) => ({ connectorId: 'node-node1-gpu0', name: 'ComfyUI · Studio PC · RTX 3090', device: 'node1:0', online: true, roles: [], busy: 0, reserved: 0, node: 'node1', nodeName: 'Studio PC', capable })
  // The node is idle and bigger (cheaper on every other count) but lacks the recipes; this PC is busy and has them.
  const s = snap({
    devices,
    comfy: [
      { connectorId: 'comfy-gpu0', name: 'ComfyUI · RTX 4080', device: 'local:0', online: true, roles: [], busy: 5, reserved: 0, capable: ['krea2-t2i', 'qwen21-t2i', 'ace-step-music', 'h3-fast'] },
      nodeInst(['qwen21-t2i'])
    ]
  })
  const p = run(s, { kind: 't', needs: { image: { intent: 'a photo of a lighthouse', recipeId: 'krea2-t2i' } } })
  check('images never planned on the node that lacks the recipe', p.image?.connectorId === 'comfy-gpu0', p)
  const m = run(s, { kind: 't', needs: { audio: { recipeId: 'ace-step-music' } } })
  check('music stays where ACE-Step is', m.audio?.connectorId === 'comfy-gpu0', m)
  const v = run(s, { kind: 't', needs: { video: { intent: 'a drone shot over the sea', recipeId: 'h3-fast' } } })
  check('video stays where FastH3 is', v.video?.connectorId === 'comfy-gpu0', v)
  const both = run(s, { kind: 't', needs: { image: { intent: 'a photo of a lighthouse', recipeId: 'qwen21-t2i' } } })
  check('a recipe both have may still go to the idle node', both.image?.connectorId === 'node-node1-gpu0', both)
  // Only the node takes images and it lacks the recipe: planned there, with a note on what to copy where.
  const q = run(snap({ devices, comfy: [nodeInst(['qwen21-t2i'])] }), { kind: 't', needs: { image: { intent: 'a photo', recipeId: 'krea2-t2i' } } })
  check('no instance has it: the plan says the node lacks it', q.notes.some((n) => /isn't on Studio PC/.test(n)), q)
  const unknown = run(snap({ devices, comfy: [nodeInst(undefined)] }), { kind: 't', needs: { image: { intent: 'a photo', recipeId: 'krea2-t2i' } } })
  check('unknown model list: no such note', !unknown.notes.some((n) => /isn't on/.test(n)), unknown)
}

// Strata fills the GPUs it runs on: a story on it and its pictures take turns — Strata is let go before the images and
// loads again for the next turn; a Strata the user started themselves is only unloaded with their OK.
console.log('Strata')
{
  const devices = [
    { key: 'local:0', label: 'RTX 5060 Ti', pc: 'This PC', index: 0, total: 16 * GB, free: 1 * GB, online: true },
    { key: 'local:1', label: 'RTX 4080', pc: 'This PC', index: 1, total: 16 * GB, free: 1 * GB, online: true }
  ]
  const strataText = (extra = {}) => ({ connectorId: 'strata', connectorName: 'Strata', kind: 'strata', model: 'swift-1.5-iq3_xxs', name: 'Swift 1.5 · IQ3_XXS', local: true, params: 30, bytes: 42.9e9, devices: ['local:0', 'local:1'], ...extra })
  const holder = (user) => ({ id: 'strata', kind: 'strata', label: 'Strata', on: { 'local:0': 14.4 * GB, 'local:1': 14.4 * GB }, busy: false, model: 'swift-1.5-iq3_xxs', connectorId: 'strata', user })
  const loaded = (user) => snap({ devices, holders: [holder(user)], texts: [strataText({ loaded: { holderId: 'strata' } })], defaultLlm: { connectorId: 'strata', model: 'swift-1.5-iq3_xxs' } })
  const p = run(loaded(false), { kind: 't', needs: { text: { purpose: 'write', keep: true }, image: { intent: 'a lighthouse at night' } } })
  check('the story model is Strata, already loaded', p.text?.engine === 'strata' && p.text?.loaded, p)
  check('Strata and the pictures take turns', JSON.stringify(p.sequence) === '["text","images"]', p)
  check('Strata is released before the images', p.actions.some((a) => a.kind === 'text-release' && a.phase === 'images' && a.target === 'strata'), p)
  check('Stitch’s own Strata: no question', !p.actions.some((a) => a.ask), p)
  const u = run(loaded(true), { kind: 't', needs: { text: { purpose: 'write', keep: true }, image: { intent: 'a lighthouse at night' } } })
  check('a Strata the user started: releasing it asks first', u.actions.some((a) => a.kind === 'text-release' && a.ask), u)
  const ok = run(loaded(true), { kind: 't', needs: { text: { purpose: 'write', keep: true }, image: { intent: 'a lighthouse at night' } } }, { unloadUserModels: true })
  check('…unless Settings let flows unload the user’s models', ok.actions.some((a) => a.kind === 'text-release') && !ok.actions.some((a) => a.ask), ok)
  // Not loaded yet, the GPUs free: it fills what's free when it loads, so the pictures still wait their turn.
  const freeDevs = devices.map((d) => ({ ...d, free: 15 * GB }))
  const n = run(snap({ devices: freeDevs, texts: [strataText()], defaultLlm: { connectorId: 'strata', model: 'swift-1.5-iq3_xxs' } }), { kind: 't', needs: { text: { purpose: 'write' }, image: { intent: 'a lighthouse at night' } } })
  check('Strata not loaded: text first, released before the images', n.text?.engine === 'strata' && JSON.stringify(n.sequence) === '["text","images"]' && n.actions.some((a) => a.kind === 'text-release' && a.phase === 'images'), n)
  // Only an image: an idle Strata holding the GPUs is unloaded to make room (it loads again on its next request).
  const img = run(loaded(false), { kind: 't', needs: { image: { intent: 'a lighthouse at night' } } })
  check('pictures alone: the idle Strata makes room', img.actions.some((a) => a.kind === 'strata-unload'), img)
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
