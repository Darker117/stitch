// Every built-in recipe against a real ComfyUI: reads its node list (/object_info) and model folders (/models/<folder>)
// — GET only, nothing is queued — or a saved snapshot of them, then builds each recipe those models can run (the
// queue's own availability rule) with test inputs and checks the graph the way ComfyUI would (`validateWorkflow`:
// unknown node classes, missing inputs, wrong links, files / options it doesn't have). Recipes whose files aren't
// there are listed as not installed.
//   node scripts/test-recipes.mjs --comfy http://127.0.0.1:8190 [--save <snapshot.json>]
//   node scripts/test-recipes.mjs --snapshot <snapshot.json> [recipe-id-filter]
//   STITCH_TEST_COMFY=http://127.0.0.1:8190 npm test   (without one it says it skipped)
import { build } from 'esbuild'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined)
const filter = process.argv.slice(2).find((a, i, all) => !a.startsWith('--') && !['--comfy', '--save', '--snapshot'].includes(all[i - 1]))
// bundled under node_modules/.cache so its imports resolve from the repo
const dir = join(root, 'node_modules', '.cache', 'stitch-test-recipes')
mkdirSync(dir, { recursive: true })
await build({
  stdin: {
    contents: [
      `export * as recipes from '${join(root, 'src/main/services/comfy/recipes.ts').replace(/\\/g, '/')}'`,
      `export * as wf from '${join(root, 'src/shared/comfy-workflows.ts').replace(/\\/g, '/')}'`
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [{ name: 'shared', setup: (b) => b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' })) }]
})
const { recipes, wf } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(join(dir, 'b.mjs'), { force: true })

// The same folders the queue reads (`jobs.ts MODEL_FOLDERS`).
const FOLDERS = ['diffusion_models', 'text_encoders', 'vae', 'loras', 'checkpoints', 'upscale_models', 'audio_encoders', 'clip_vision', 'geometry_estimation', 'background_removal', 'hymotion', 'msflow']

async function fromComfy(url) {
  const base = url.replace(/\/$/, '')
  const get = async (p) => {
    const r = await fetch(base + p)
    if (!r.ok) throw new Error(`${p}: ${r.status}`)
    return r.json()
  }
  const info = await get('/object_info')
  const models = {}
  for (const f of FOLDERS) models[f] = await get(`/models/${f}`).catch(() => [])
  const stats = await get('/system_stats').catch(() => ({}))
  const snap = { at: new Date().toISOString(), version: stats?.system?.comfyui_version, info, models }
  if (arg('--save')) writeFileSync(arg('--save'), JSON.stringify(snap))
  return snap
}

let snap
if (arg('--comfy')) snap = await fromComfy(arg('--comfy'))
else if (arg('--snapshot')) snap = JSON.parse(readFileSync(arg('--snapshot'), 'utf8'))
else if (process.env.STITCH_TEST_COMFY) snap = await fromComfy(process.env.STITCH_TEST_COMFY)
else {
  console.log('skipped — give --comfy <url> (a running ComfyUI; GET only), --snapshot <file>, or STITCH_TEST_COMFY=<url>.')
  process.exit(0)
}
const info = snap.info
const models = { ...snap.models, __nodes: recipes.requiredNodeClasses().filter((c) => c in info) }
console.log(`ComfyUI ${snap.version ?? '?'} · ${Object.keys(info).length} node classes · ${FOLDERS.reduce((n, f) => n + (models[f]?.length ?? 0), 0)} model files\n`)

// The queue's availability rule (`jobs.ts recipeUnmet`).
const unmet = (r) =>
  r.requires.filter((q) => {
    if (q.optional) return false
    const files = models[q.folder] ?? []
    if (q.name ? files.some((f) => f === q.name || f.endsWith('/' + q.name)) : files.some((f) => q.match.test(f))) return false
    return !(q.or && (models[q.or.folder] ?? []).some((f) => q.or.match.test(f)))
  })

// Test inputs for what a user would hand over (uploads keep their names: ComfyUI only sees them at dispatch).
const INPUT = { image: 'stitch/test.png', images: ['stitch/test.png', 'stitch/test2.png'], audio: 'stitch/test.flac', audios: ['stitch/test.flac'], video: 'stitch/test.mp4', file3d: 'stitch/test.glb', mask: 'stitch/mask.png' }
const paramsFor = (r) => {
  const p = {}
  for (const s of r.params) {
    if (s.type === 'prompt') p[s.key] = 'a lighthouse on a cliff at dusk, waves below'
    else if (INPUT[s.type] !== undefined && (s.required || /^(image|images|firstFrame|video|mesh|model3d)$/.test(s.key))) p[s.key] = INPUT[s.type]
  }
  return p
}
// Where an upload's name is expected: ComfyUI lists its input folder there, not Stitch's files.
const UPLOAD_INPUTS = new Set(['image', 'audio', 'file', 'video', 'mesh', 'model_file', 'glb'])
const uploadIssue = (g, i) => i.node && UPLOAD_INPUTS.has(i.input ?? '') && /^(Load|Stitch)/.test(g[i.node]?.class_type ?? '')

const rows = { ok: [], issues: [], notInstalled: [], threw: [] }
for (const r of recipes.RECIPES) {
  if (filter && !r.id.includes(filter)) continue
  const missing = unmet(r)
  if (missing.length) {
    rows.notInstalled.push(`${r.id} — needs ${missing.map((q) => q.label).join(', ')}`)
    continue
  }
  let g
  try {
    // what the queue sends (`jobs.ts buildGraph`: the builder's nodes)
    g = r.build(paramsFor(r), models).nodes
  } catch (err) {
    rows.threw.push(`${r.id} — ${err?.message ?? err}`)
    continue
  }
  const { issues } = wf.validateWorkflow(g, info)
  const real = issues.filter((i) => i.level === 'error' && !uploadIssue(g, i))
  const warn = issues.filter((i) => i.level === 'warning')
  if (real.length) rows.issues.push({ id: r.id, real, warn })
  else rows.ok.push(`${r.id} (${Object.keys(g).length} nodes)${warn.length ? warn.map((i) => `
      · ${i.message}`).join('') : ''}`)
}
console.log(`valid (${rows.ok.length}):\n  ${rows.ok.join('\n  ') || '—'}`)
if (rows.issues.length) {
  console.log(`\nComfyUI would refuse (${rows.issues.length}):`)
  for (const x of rows.issues) {
    console.log(`  ${x.id}`)
    for (const i of x.real.slice(0, 8)) console.log(`    ✗ ${i.message}${i.options?.length ? ` (has: ${i.options.slice(0, 3).join(', ')})` : ''}`)
    for (const i of x.warn.slice(0, 3)) console.log(`    · ${i.message}`)
  }
}
if (rows.threw.length) console.log(`\nbuilding the graph threw (${rows.threw.length}):\n  ${rows.threw.join('\n  ')}`)
console.log(`\nnot installed here (${rows.notInstalled.length}):\n  ${rows.notInstalled.join('\n  ') || '—'}`)
process.exit(rows.issues.length || rows.threw.length ? 1 : 0)
