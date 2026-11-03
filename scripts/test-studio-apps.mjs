// The studio apps (`@shared/studio-apps`, `services/studio-apps`): the catalogue against studio-apps/pin.json, the
// model readers on each app's own manifest formats, the bundle the installer carries (resources/studio-apps, when
// built), and Freefield's apps as recipes — every ready app's workflow filled the way Freefield's own runner fills it.
//   node scripts/test-studio-apps.mjs
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'node_modules', '.cache', 'stitch-test-studio-apps')
mkdirSync(OUT, { recursive: true })
const BUNDLE = join(ROOT, 'resources', 'studio-apps')

// freefield.ts reads where Freefield lives through ./paths (Electron): a stub that points at the bundle's manifests.
const stub = {
  name: 'stub-paths',
  setup(b) {
    b.onResolve({ filter: /^\.\/paths$/ }, () => ({ path: 'paths', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: `export const appCode = () => undefined; export const installedApp = () => undefined; export const nodesDir = () => ${JSON.stringify(join(OUT, 'nodes'))}; export const bundleRoot = () => ${JSON.stringify(BUNDLE)};`,
      loader: 'js'
    }))
  }
}
await build({ entryPoints: [join(ROOT, 'src/shared/studio-apps.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'catalogue.mjs'), logLevel: 'error' })
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/freefield.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'freefield.mjs'), logLevel: 'error', plugins: [stub] })
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/restyle.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'restyle.mjs'), logLevel: 'error' })
const cat = await import(pathToFileURL(join(OUT, 'catalogue.mjs')).href + `?t=${Date.now()}`)
const rs = await import(pathToFileURL(join(OUT, 'restyle.mjs')).href + `?t=${Date.now()}`)
const ff = await import(pathToFileURL(join(OUT, 'freefield.mjs')).href + `?t=${Date.now()}`)

let failed = 0
let passed = 0
const check = (name, cond, detail = '') => {
  if (cond) passed++
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const section = (s) => console.log(`\n${s}`)

// ─── Catalogue ───────────────────────────────────────────────────────────────
section('catalogue')
const pin = JSON.parse(readFileSync(join(ROOT, 'studio-apps', 'pin.json'), 'utf8'))
const ids = cat.STUDIO_APPS.map((a) => a.id)
check('ids are unique', new Set(ids).size === ids.length)
for (const a of cat.STUDIO_APPS) {
  if (a.bundled) check(`${a.id} is pinned`, !!pin.apps[a.id], 'not in studio-apps/pin.json')
  else check(`${a.id} comes from the registry`, !!a.registry)
  for (const p of [...a.packs, ...(a.optionalPacks ?? [])]) check(`${a.id}: pack ${p} is pinned`, !!pin.packs[p])
  check(`${a.id} names its repo`, /^[\w.-]+\/[\w.-]+$/.test(a.repo))
}
check('no closed-API tools', !ids.some((id) => /alter|kinetic|beatdesign|seedance/i.test(id)))

// ─── Model readers ───────────────────────────────────────────────────────────
section('model readers')
{
  const py = `REVISIONS = {\n  "a/b": "0123456789abcdef0123456789abcdef01234567",\n}\nMODELS = [\n  ("a/b", "diffusion_models/x-int8.safetensors", "diffusion_models"),\n  ("c/d", "lora.safetensors", "loras"),\n]\nFLUID = "lora.safetensors"\nOPTIONAL = (FLUID,)\n`
  const r = cat.fromPyTuples(py)
  check('py tuples: two files', r.length === 2, JSON.stringify(r))
  check('py tuples: revision', r.find((m) => m.file === 'x-int8.safetensors')?.revision?.startsWith('0123'))
  check('py tuples: optional from OPTIONAL', r.find((m) => m.file === 'lora.safetensors')?.optional === true && r.find((m) => m.file === 'x-int8.safetensors')?.optional === false)
  const ts = `export const BUNDLES = [\n  { id: 'core', label: 'x', files: [\n    { file: 'a.safetensors', dir: 'vae',\n      ...HF('o/r', 'vae/a.safetensors', 1.5, true) },\n  ] },\n  { id: 'extra', optional: true, files: [\n    { file: 'b.safetensors', dir: 'loras', repo: 'o/s', path: 'b.safetensors', gb: 0.3 },\n  ] },\n]`
  const t = cat.fromTsObjects(ts)
  check('ts objects: helper form', t.find((m) => m.file === 'a.safetensors')?.repo === 'o/r' && t.find((m) => m.file === 'a.safetensors')?.gated === true)
  check('ts objects: optional bundle', t.find((m) => m.file === 'b.safetensors')?.optional === true && t.find((m) => m.file === 'a.safetensors')?.optional === false)
  const sh = `get o/r diffusion_models/m.safetensors diffusion_models\nif [ "$ALL" ]; then\n  get o/s loras/l.safetensors loras/h3-tier2\nfi\n`
  const s = cat.fromShellGet(sh)
  check('shell get: required + optional', s.find((m) => m.file === 'm.safetensors')?.optional === false && s.find((m) => m.file === 'l.safetensors')?.optional === true)
  check('shell get: sub folder', s.find((m) => m.file === 'l.safetensors')?.folder === 'loras/h3-tier2')
  const u = cat.fromHfUrls(`url: 'https://huggingface.co/Comfy-Org/X/resolve/main/split_files/vae/v.safetensors'`)
  check('hf urls: folder from the path', u[0]?.folder === 'vae' && u[0]?.repo === 'Comfy-Org/X')
  const md = `| \`checkpoints\` | \`sam.safetensors\` |\n| Big | \`m.gguf\` (\`models/unet/\`) | [o/r](https://huggingface.co/o/r) |`
  const m = cat.fromMarkdownTables(md)
  check('md tables: folder cell', m.find((x) => x.file === 'sam.safetensors')?.folder === 'checkpoints')
  check('md tables: folder next to the file + repo', m.find((x) => x.file === 'm.gguf')?.folder === 'diffusion_models' && m.find((x) => x.file === 'm.gguf')?.repo === 'o/r')
  const res = cat.resolveModels([{ file: 'z.safetensors', folder: '' }], [{ file: 'z.safetensors', folder: 'vae', repo: 'q/w', path: 'vae/z.safetensors', gb: 1 }])
  check('resolve: folder + repo from another list', res[0].folder === 'vae' && res[0].repo === 'q/w' && res[0].gb === 1)
}
check('versions: release', cat.compareStudioVersions('1.0.10', '1.0.9') > 0)
check('versions: dated commits', cat.compareStudioVersions('2026.11.02-abcdef0', '2026.10.30-7fe118b') > 0)
check('versions: same', cat.compareStudioVersions('0.1.2', '0.1.2') === 0)

// ─── Stitch's look (the view proxy's re-colouring) ───────────────────────────
section("Stitch's look")
{
  const o = { accents: ['#d7ff3f', '#8b5cf6'].map(rs.hexHue) }
  const css = rs.restyleCss(`#add-button{color:#d7ff3f;background:#151515}.x:not(#abc){border:1px solid rgba(215,255,63,.28)} .w{color:#fff} .r{color:#ff4d4d} .g{fill:#22c55e} .y{color:#f5c518} .b{color:#3b82f6} .u{background:url("data:image/svg+xml,%3Csvg fill='%23fff'/%3E") #000} @font-face{font-family:'Archivo';src:url(a.woff2)} .t{font-family:'Archivo Variable',system-ui} .m{font-family:ui-monospace,Menlo,monospace} :root{--accent:#d7ff3f;--font-ui:'Space Grotesk',sans-serif}`, o)
  check('selectors untouched', css.includes('#add-button{') && css.includes(':not(#abc){'), css.slice(0, 120))
  check('the app’s accent → Stitch’s', /color:var\(--st-accent\)/.test(css) && /--accent:var\(--st-accent\)/.test(css))
  check('a see-through accent keeps its alpha', /color-mix\(in oklab, var\(--st-accent\) 28%, transparent\)/.test(css))
  check('greys → Stitch’s tinted neutrals at the same lightness', /color:oklch\(from var\(--st-tint\) 1 /.test(css) && /\.w\{color:oklch/.test(css))
  check('dark surfaces → Stitch’s panel colour, more solid the lighter the app drew them', /#add-button\{color:var\(--st-accent\);background:color-mix\(in oklab, var\(--st-tint\) \d+%, transparent\)/.test(css), css.slice(0, 160))
  const page = rs.restyleCss('.home{background:#050505}.card{background:#0a0a0a}.bar{background:#1c1c1e}', o)
  const pct = (sel) => Number((new RegExp('\\.' + sel + '\\{background:color-mix\\(in oklab, var\\(--st-tint\\) (\\d+)%').exec(page) || [])[1])
  check('…the page most see-through, cards a little more solid, bars more again', pct('home') < pct('card') && pct('card') < pct('bar') && pct('home') >= 30, page)
  check('status colours by hue', /\.r\{color:var\(--st-danger\)/.test(css) && /\.g\{fill:var\(--st-success\)/.test(css) && /\.y\{color:var\(--st-warning\)/.test(css))
  check('other vivid hues → the second accent', /\.b\{color:var\(--st-accent-2\)/.test(css))
  check('url(...) left alone', css.includes(`url("data:image/svg+xml,%3Csvg fill='%23fff'/%3E")`))
  check('@font-face left alone', css.includes(`@font-face{font-family:'Archivo';src:url(a.woff2)}`))
  check('fonts → Stitch’s Inter, monospace kept', /\.t\{font-family:'Stitch Inter'/.test(css) && css.includes('font-family:ui-monospace,Menlo,monospace') && /--font-ui:'Stitch Inter'/.test(css))
  const short = rs.restyleCss(`body{font:14px/1.5 Arial,Helvetica,sans-serif}h1{font:italic 600 80px/.9 'Arial Narrow'}pre{font:12px/1.65 Consolas,monospace}b{font:inherit}i{font:var(--f)}`, o)
  check('the font shorthand keeps size and weight, family → Inter', short.includes(`body{font:14px/1.5 'Stitch Inter'`) && short.includes(`h1{font:italic 600 80px/.9 'Stitch Inter'`), short)
  check('icon fonts kept', rs.restyleCss(`.pi{font-family:'primeicons'}.m{font:24px 'Material Symbols Outlined'}`, o).includes(`font-family:'primeicons'`) && rs.restyleCss(`.m{font:24px 'Material Symbols Outlined'}`, o).includes('Material Symbols'))
  check('…monospace, inherit and variables left', short.includes('font:12px/1.65 Consolas,monospace') && short.includes('b{font:inherit}') && short.includes('i{font:var(--f)}'))
  check('dark page backgrounds → see-through glass', /\.u\{background:url\([^)]*\) color-mix\(in oklab, var\(--st-tint\) 30%, transparent\)/.test(css), css.slice(css.indexOf('.u{'), css.indexOf('.u{') + 160))
  const svg = rs.svgAccentCss('freefield')
  check('SVGs painted with the accent by attribute follow Stitch’s', svg.includes('[fill="#e8ff5a" i] { fill: var(--st-accent) !important; }'))
  const html = rs.restyleHtml(`<style>.a{color:#d7ff3f}</style><style id="stitch-theme">.k{color:#d7ff3f}</style>`, o)
  check('inline <style> restyled, Stitch’s own left', html.includes('.a{color:var(--st-accent)}') && html.includes('.k{color:#d7ff3f}'))
  const big = rs.restyleCss('a{color:#123}'.repeat(20000), o)
  check('fast on big sheets', big.length > 0)
}

// ─── Card pictures (the first picture of each README) ────────────────────────
section('card pictures')
{
  const md = [
    '<p align="center"><img src="docs/assets/openkatana-wordmark.png" width="420"></p>',
    '![Comfy Registry](https://img.shields.io/badge/Comfy_Registry-OpenKatana-00A67E) ![CI](https://github.com/rk0neki/OpenKatana/actions/workflows/ci.yml/badge.svg?branch=main)',
    '<!-- ![old](docs/old.png) -->',
    '<img alt="license MIT" src="https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square">',
    '![Backlot demo video](demo/backlot-demo-poster.jpg "the demo")',
    '[![A screenshot](<./docs/media/ui explore.jpg>)](https://example.com)',
    '![blob](https://github.com/o/r/blob/main/shots/hero.png?raw=true)',
    '<img src="data:image/png;base64,AAAA"> ![logo](logo.svg)'
  ].join('\n')
  const pics = cat.readmeImages(md, 'o/r', 'abc123')
  check('pictures before logos, in README order', pics[0].url === 'https://raw.githubusercontent.com/o/r/abc123/demo/backlot-demo-poster.jpg' && pics.at(-1).url.endsWith('/docs/assets/openkatana-wordmark.png') && pics.at(-1).logo, JSON.stringify(pics))
  check('relative paths at the pinned commit, spaces encoded', pics.some((p) => p.url === 'https://raw.githubusercontent.com/o/r/abc123/docs/media/ui%20explore.jpg'))
  check('github.com blob links → raw files', pics.some((p) => p.url === 'https://raw.githubusercontent.com/o/r/main/shots/hero.png'))
  check('no badges, SVGs, data: URLs or commented-out pictures', !pics.some((p) => /shields|badge|\.svg|^data:|old\.png/.test(p.url)) && pics.length === 4, pics.map((p) => p.url).join(' '))
  check('a README with none → nothing (the card keeps Stitch’s art)', cat.readmeImages('# OpenField\nAll-in-one studio.', 'o/r', 'x').length === 0)
}

// ─── The bundle ──────────────────────────────────────────────────────────────
section('bundle (resources/studio-apps)')
if (!existsSync(join(BUNDLE, 'manifest.json'))) console.log('  (not built — npm run studio-apps; skipped)')
else {
  const man = JSON.parse(readFileSync(join(BUNDLE, 'manifest.json'), 'utf8'))
  check('Node.js in it', existsSync(join(BUNDLE, man.node.file)))
  for (const a of cat.STUDIO_APPS.filter((x) => x.bundled)) {
    const b = man.apps[a.id]
    check(`${a.id} in it`, !!b && existsSync(join(BUNDLE, b.file)))
    if (!b) continue
    check(`${a.id} at its pin`, b.commit === pin.apps[a.id].commit)
    for (const p of a.packs) check(`${a.id}: pack ${p} in it`, !!man.packs[p] && existsSync(join(BUNDLE, man.packs[p].file)))
    for (const f of a.core ?? []) {
      const m = b.models.find((x) => x.file.toLowerCase() === f.toLowerCase())
      check(`${a.id}: recommended ${f} has a source`, !!m?.repo && !!m.folder, m ? JSON.stringify(m) : 'not in its model list')
    }
  }
  check('Freefield manifests in it', existsSync(join(BUNDLE, 'freefield-apps.json')))
}

// ─── Freefield's apps as recipes ─────────────────────────────────────────────
section("Freefield's apps as recipes")
const apps = ff.freefieldApps()
if (!apps.length) console.log('  (no Freefield manifests — skipped)')
else {
  check('100+ ready apps', apps.length >= 100, `${apps.length}`)
  const recipes = ff.freefieldRecipes({})
  check('one recipe each', recipes.length === apps.length)
  check('ids', recipes.every((r) => r.id.startsWith('freefield:')))
  check('kinds', recipes.every((r) => ['image', 'video', 'audio'].includes(r.kind)))
  check('video apps are video', recipes.filter((r) => r.kind === 'video').length >= 40)
  const fileOf = (i) => (i.type === 'image' ? 'in.png' : i.type === 'video' ? 'in.mp4' : 'in.wav')
  let graphs = 0
  for (const a of apps) {
    const params = {}
    for (const i of a.inputs) if (['image', 'video', 'audio'].includes(i.type)) params[i.id] = `asset-${i.id}`
    const promptInput = a.inputs.find((i) => i.id === 'prompt') ?? a.inputs.find((i) => i.type === 'textarea')
    if (promptInput) params.prompt = 'a red bicycle against a white wall'
    let out
    try {
      out = await ff.freefieldGraph(a, params, async (v) => fileOf(a.inputs.find((i) => `asset-${i.id}` === v) ?? { type: 'image' }))
    } catch (err) {
      check(`${a.id}: graph`, false, err.message)
      continue
    }
    graphs++
    // every bind lands on a node of the workflow, templates leave nothing unfilled
    for (const i of a.inputs) for (const bnd of i.bind ?? []) check(`${a.id}: ${i.id} → node ${bnd.node}`, !!out.graph[bnd.node], 'no such node')
    const leftover = JSON.stringify(out.graph).match(/\{[a-z][a-z0-9_]*\}/)
    check(`${a.id}: templates filled`, !leftover, leftover?.[0])
    for (const i of a.inputs.filter((x) => x.type === 'seed')) check(`${a.id}: seed ${i.id}`, typeof out.seeds[i.id] === 'number')
    if (promptInput?.bind?.length) {
      const b0 = promptInput.bind[0]
      check(`${a.id}: the prompt reaches its node`, String(out.graph[b0.node]?.inputs[b0.field] ?? '').includes('red bicycle'))
    }
    for (const i of a.inputs.filter((x) => ['image', 'video', 'audio'].includes(x.type) && !x.bind?.some((b) => b.template)))
      for (const bnd of i.bind ?? []) check(`${a.id}: ${i.id} file`, out.graph[bnd.node]?.inputs[bnd.field] === fileOf(i))
  }
  check('every app’s workflow fills', graphs === apps.length, `${graphs}/${apps.length}`)
  // Cinema Studio Video: a multiple select joined with its prefix / join / suffix, in the template
  const cv = apps.find((a) => a.id === 'cinema-video')
  if (cv) {
    const out = await ff.freefieldGraph(cv, { prompt: 'a detective', moves: ['slowly dollies in toward the subject', 'zooms in slowly'] }, async () => 'x.png')
    const motion = Object.values(out.graph).map((n) => JSON.stringify(n.inputs)).find((s) => s.includes('The camera slowly dollies in'))
    check('cinema-video: camera moves joined in order', !!motion && motion.includes('then zooms in slowly'), motion?.slice(0, 160))
  }
}

console.log(`\n${failed ? '✗' : '✓'} studio apps: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
