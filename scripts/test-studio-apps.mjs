// The studio apps (`@shared/studio-apps`, `services/studio-apps`): the catalogue against studio-apps/pin.json, the
// model readers on each app's own manifest formats, the bundle the installer carries (resources/studio-apps, when
// built), and Freefield's apps as recipes — every ready app's workflow filled the way Freefield's own runner fills it.
//   node scripts/test-studio-apps.mjs
import { build } from 'esbuild'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
// `@shared/x` → src/shared/x.ts (the app's own alias)
const shared = {
  name: 'shared-alias',
  setup(b) {
    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(ROOT, 'src', 'shared', `${a.path.slice('@shared/'.length)}.ts`) }))
  }
}
await build({ entryPoints: [join(ROOT, 'src/shared/studio-apps.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'catalogue.mjs'), logLevel: 'error' })
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/freefield.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'freefield.mjs'), logLevel: 'error', plugins: [stub, shared] })
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/restyle.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'restyle.mjs'), logLevel: 'error' })
await build({ entryPoints: [join(ROOT, 'src/shared/model-variants.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'variants.mjs'), logLevel: 'error' })
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/model-gate.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'gate.mjs'), logLevel: 'error', plugins: [shared] })
const cat = await import(pathToFileURL(join(OUT, 'catalogue.mjs')).href + `?t=${Date.now()}`)
const rs = await import(pathToFileURL(join(OUT, 'restyle.mjs')).href + `?t=${Date.now()}`)
const ff = await import(pathToFileURL(join(OUT, 'freefield.mjs')).href + `?t=${Date.now()}`)
const mv = await import(pathToFileURL(join(OUT, 'variants.mjs')).href + `?t=${Date.now()}`)
const gate = await import(pathToFileURL(join(OUT, 'gate.mjs')).href + `?t=${Date.now()}`)
await build({ entryPoints: [join(ROOT, 'src/main/services/studio-apps/pack-copies.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(OUT, 'pack-copies.mjs'), logLevel: 'error' })
const pc = await import(pathToFileURL(join(OUT, 'pack-copies.mjs')).href + `?t=${Date.now()}`)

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

// ─── Pack requirements without Git (`gitFreeRequirements`) ───────────────────
section('requirements without Git')
{
  const g = cat.gitFreeRequirements
  check('Impact-Pack’s sam2 → GitHub’s archive', g('git+https://github.com/facebookresearch/sam2') === 'https://github.com/facebookresearch/sam2/archive/HEAD.tar.gz', g('git+https://github.com/facebookresearch/sam2'))
  check('a ref, .git and #egg= kept as name @ archive', g('git+https://github.com/o/r.git@v1.2#egg=thing') === 'thing @ https://github.com/o/r/archive/v1.2.tar.gz')
  check('name @ git+… with a marker and a subdirectory', g('pkg[extra] @ git+https://github.com/o/r@abc123#subdirectory=py ; sys_platform == "win32"') === 'pkg[extra] @ https://github.com/o/r/archive/abc123.tar.gz#subdirectory=py ; sys_platform == "win32"', g('pkg[extra] @ git+https://github.com/o/r@abc123#subdirectory=py ; sys_platform == "win32"'))
  const plain = 'numpy>=1.26\n# git+https://github.com/o/r in a comment\ngit+https://gitlab.com/o/r\nopencv-python'
  check('everything else stays as it was', g(plain) === plain)
}

// ─── The same model in another precision (`@shared/model-variants`) ──────────
section('models in another precision')
{
  const here = ['minimax_h3_video_vae_fp16.safetensors', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', 'krea2_turbo_int8_convrot.safetensors', 'flux2-vae.safetensors', 'flux2-vae_small.safetensors', 'sub/qwen3vl_4b_fp8_scaled.safetensors', 'wan2.1-q4_k_m.gguf']
  check('a file that is there is itself', mv.variantFor('flux2-vae.safetensors', here) === 'flux2-vae.safetensors')
  check('…in any subfolder, by its name', mv.variantFor('qwen3vl_4b_fp8_scaled.safetensors', here) === 'sub/qwen3vl_4b_fp8_scaled.safetensors')
  check('H3’s VAE asked for as int8 → the fp16 here', mv.variantFor('minimax_h3_video_vae_int8_convrot.safetensors', here) === 'minimax_h3_video_vae_fp16.safetensors')
  check('H3’s 32B encoder asked for as int8 → the NVFP4 build here', mv.variantFor('qwen3vl_32b_minimax_h3_int8_convrot.safetensors', here) === 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors')
  check('Krea 2 Turbo asked for as bf16 → the int8 here', mv.variantFor('krea2_turbo_bf16.safetensors', here) === 'krea2_turbo_int8_convrot.safetensors')
  check('never another model: the base H3 isn’t FastH3', mv.variantFor('minimax_h3_fl2va_pruned_int8_convrot.safetensors', here) === undefined)
  check('…nor a smaller one (the small VAE isn’t the VAE)', mv.variantFor('flux2-vae_bf16.safetensors', ['flux2-vae_small.safetensors']) === undefined)
  check('…nor another format (a GGUF needs its own loader)', mv.variantFor('wan2.1_fp8_scaled.safetensors', here) === undefined)
  check('the closest build wins (int8 asked: int8 over bf16)', mv.variantFor('x_int8_convrot.safetensors', ['x_bf16.safetensors', 'x_int8.safetensors']) === 'x_int8.safetensors' && mv.variantFor('x_fp8_scaled.safetensors', ['x_int8.safetensors', 'x_bf16.safetensors']) === 'x_bf16.safetensors')
  // the gate in front of a ComfyUI: lists what apps ask for when the PC has it in another precision, swaps it in prompts
  const { createServer } = await import('node:http')
  const got = []
  const fake = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, host: req.headers.host, site: req.headers['sec-fetch-site'], body })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/object_info') return res.end(JSON.stringify({ VAELoader: { input: { required: { vae_name: [['minimax_h3_video_vae_fp16.safetensors', 'flux2-vae.safetensors']] } } }, CLIPLoader: { input: { required: { clip_name: ['COMBO', { options: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'] }] } } } }))
      if (req.url === '/models/vae') return res.end(JSON.stringify(['minimax_h3_video_vae_fp16.safetensors', 'flux2-vae.safetensors']))
      if (req.url === '/prompt') return res.end(JSON.stringify({ prompt_id: 'p1' }))
      res.end('{}')
    })
  })
  fake.on('upgrade', (req, socket, head) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    if (head.length) socket.write(head)
    socket.on('data', (d) => socket.write(d))
  })
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const comfy = `http://127.0.0.1:${fake.address().port}`
  gate.setWantedModels(() => ['minimax_h3_video_vae_int8_convrot.safetensors', 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', 'minimax_h3_fl2va_pruned_int8_convrot.safetensors'])
  const url = await gate.gateFor(comfy)
  check('one gate per ComfyUI', (await gate.gateFor(comfy + '/')) === url)
  const info = await (await fetch(`${url}/object_info`)).json()
  check('/object_info lists a file an app asks for when the same model is here in another precision', info.VAELoader.input.required.vae_name[0].includes('minimax_h3_video_vae_int8_convrot.safetensors') && info.CLIPLoader.input.required.clip_name[1].options.includes('qwen3vl_32b_minimax_h3_int8_convrot.safetensors'), JSON.stringify(info))
  check('…never one this PC doesn’t have in any build', !JSON.stringify(info).includes('fl2va'))
  const vae = await (await fetch(`${url}/models/vae`)).json()
  check('/models/<folder> too', vae.includes('minimax_h3_video_vae_int8_convrot.safetensors') && vae.length === 3, JSON.stringify(vae))
  await fetch(`${url}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ client_id: 'c', prompt: { 1: { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors' } }, 2: { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', type: 'minimax_h3' } } } }) })
  const queued = JSON.parse(got.find((g) => g.url === '/prompt')?.body ?? '{}')
  check('a queued prompt gets the files this PC has', queued.prompt?.[1]?.inputs?.vae_name === 'minimax_h3_video_vae_fp16.safetensors' && queued.prompt?.[2]?.inputs?.clip_name === 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors' && queued.client_id === 'c', JSON.stringify(queued))
  check('ComfyUI sees its own host and a same-origin load (its checks pass)', got.every((g) => g.host === new URL(comfy).host) && got.find((g) => g.url === '/prompt')?.site === 'same-origin')
  const { connect } = await import('node:net')
  const echoed = await new Promise((r) => {
    const s = connect(Number(new URL(url).port), '127.0.0.1', () => s.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nping'))
    let all = ''
    s.on('data', (d) => {
      all += d
      if (all.includes('ping')) (s.destroy(), r(all))
    })
    setTimeout(() => (s.destroy(), r(all)), 3000)
  })
  check('WebSockets go through both ways', /101 Switching Protocols/.test(echoed) && /ping/.test(echoed), echoed.slice(0, 120))
  gate.stopGates()
  fake.close()
}

// ─── A pack's other copies stay out of ComfyUI's node folder (`pack-copies.ts`) ─
// 0.54.0 kept `ComfyUI-Impact-Pack.prev` beside the pack: ComfyUI loaded it as a second copy, its routes were
// registered twice and every Stitch-run ComfyUI died at start.
section("pack copies outside ComfyUI's node folder")
{
  const root = join(OUT, 'copies')
  rmSync(root, { recursive: true, force: true })
  const nodes = join(root, 'nodes')
  const prev = join(root, 'nodes-prev')
  const pack = (dir, v) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '__init__.py'), `VERSION = "${v}"\n`)
  }
  const ver = (dir) => (existsSync(join(dir, '__init__.py')) ? readFileSync(join(dir, '__init__.py'), 'utf8').match(/"(.+)"/)?.[1] : undefined)
  pack(join(nodes, 'ComfyUI-Impact-Pack'), 'new')
  pack(join(nodes, 'ComfyUI-Impact-Pack.prev'), 'old')
  pack(join(nodes, 'ComfyUI-KJNodes.new'), 'half')
  pack(join(nodes, 'ComfyUI-KJNodes'), 'kj')
  const moved = pc.tidyNodes(nodes, prev)
  check('tidy: moves both leftovers', moved.length === 2, JSON.stringify(moved))
  check('tidy: nothing but packs left in nodes/', JSON.stringify(readdirSync(nodes).sort()) === JSON.stringify(['ComfyUI-Impact-Pack', 'ComfyUI-KJNodes']), readdirSync(nodes).join(', '))
  check('tidy: the copy before kept in nodes-prev/', ver(join(prev, 'ComfyUI-Impact-Pack')) === 'old')
  check('tidy: packs untouched', ver(join(nodes, 'ComfyUI-Impact-Pack')) === 'new' && ver(join(nodes, 'ComfyUI-KJNodes')) === 'kj')
  check('tidy: nothing to do the second time', pc.tidyNodes(nodes, prev).length === 0)
  check('tidy: no nodes folder yet', pc.tidyNodes(join(root, 'nope'), prev).length === 0)

  const staged = join(root, 'nodes-staging', 'ComfyUI-KJNodes')
  pack(staged, 'kj2')
  check('swap in: had a copy before', pc.swapIn(nodes, prev, 'ComfyUI-KJNodes', staged) === true)
  check('swap in: new copy in place, old one in nodes-prev/', ver(join(nodes, 'ComfyUI-KJNodes')) === 'kj2' && ver(join(prev, 'ComfyUI-KJNodes')) === 'kj' && !existsSync(staged))
  check('swap in: nodes/ holds packs only', readdirSync(nodes).every((n) => !/\.(prev|new)$/.test(n)))
  const fresh = join(root, 'nodes-staging', 'SolarRenderer')
  pack(fresh, 's1')
  check('swap in: a new pack had none before', pc.swapIn(nodes, prev, 'SolarRenderer', fresh) === false && ver(join(nodes, 'SolarRenderer')) === 's1')
  check('swap back: the copy before returns', pc.swapBack(nodes, prev, 'ComfyUI-KJNodes') === true && ver(join(nodes, 'ComfyUI-KJNodes')) === 'kj' && !existsSync(join(prev, 'ComfyUI-KJNodes')))
  check('swap back: nothing to go back to', pc.swapBack(nodes, prev, 'SolarRenderer') === false && ver(join(nodes, 'SolarRenderer')) === 's1')

  const rec = {
    'ComfyUI-Impact-Pack': { commit: 'b', prev: 'a', at: 1, reqs: true },
    'ComfyUI-KJNodes': { commit: 'k', at: 1, reqs: true },
    SolarRenderer: { commit: 's', prev: 'r', at: 1, reqs: true },
    Proven: { commit: 'p', prev: 'o', ok: true, at: 1, reqs: true }
  }
  check('unproven: updated, not loaded yet, copy before here', JSON.stringify(pc.unproven(rec, prev)) === JSON.stringify(['ComfyUI-Impact-Pack']), JSON.stringify(pc.unproven(rec, prev)))

  // the user's crash (0.54.0): both copies loaded, then ComfyUI's own add_routes died
  const clash = [
    'Import times for custom nodes:',
    '   0.0 seconds: C:\\Users\\x\\.stitch\\studio-apps\\nodes\\ComfyUI-Impact-Pack.prev',
    '   0.3 seconds: C:\\Users\\x\\.stitch\\studio-apps\\nodes\\ComfyUI-Impact-Pack',
    '   0.1 seconds: C:\\Users\\x\\.stitch\\studio-apps\\nodes\\ComfyUI-KJNodes',
    'Traceback (most recent call last):',
    '  File "C:\\Users\\x\\.stitch\\comfyui\\app\\0.45.0\\main.py", line 687, in <module>',
    '  File "C:\\Users\\x\\.stitch\\comfyui\\app\\0.45.0\\server.py", line 1347, in add_routes',
    '  File "C:\\Users\\x\\.stitch\\comfyui\\venv\\Lib\\site-packages\\aiohttp\\web_urldispatcher.py", line 352, in add_route',
    'RuntimeError: Added route will never be executed, method HEAD is already registered',
    '[ComfyUI-Manager] All startup tasks have been completed.',
    '[stitch] ComfyUI exited with code 1'
  ]
  const cands = ['ComfyUI-Impact-Pack', 'ComfyUI-KJNodes']
  check('start crash in ComfyUI’s own code: every updated pack', JSON.stringify(pc.startCrashTargets(cands, clash)) === JSON.stringify(cands), JSON.stringify(pc.startCrashTargets(cands, clash)))
  const through = [...clash.slice(0, 5), '  File "C:\\Users\\x\\.stitch\\studio-apps\\nodes\\ComfyUI-KJNodes\\nodes.py", line 12, in <module>', 'ImportError: boom']
  check('start crash through a pack: only that pack', JSON.stringify(pc.startCrashTargets(cands, through)) === JSON.stringify(['ComfyUI-KJNodes']))
  const port = [...clash.slice(0, 5), "OSError: [Errno 10048] error while attempting to bind on address ('127.0.0.1', 8190)"]
  check('start crash over its port: no pack', pc.startCrashTargets(cands, port).length === 0)
  const early = ['Traceback (most recent call last):', '  File "main.py", line 3', 'RuntimeError: CUDA error: no kernel image is available']
  check('start crash before the packs loaded: no pack', pc.startCrashTargets(cands, early).length === 0)
  check('start crash without a traceback: no pack', pc.startCrashTargets(cands, ['Import times for custom nodes:', '[stitch] ComfyUI exited with code 3221225477']).length === 0)

  const imp = ['   0.1 seconds (IMPORT FAILED): C:\\Users\\x\\.stitch\\studio-apps\\nodes\\ComfyUI-KJNodes', '   0.2 seconds: C:\\Users\\x\\.stitch\\studio-apps\\nodes\\ComfyUI-Impact-Pack']
  check('import failed: that pack only', JSON.stringify(pc.importFailed([...cands, 'KJNodes'], imp)) === JSON.stringify(['ComfyUI-KJNodes']))

  // the code that updates packs never stages or keeps a copy beside a pack again (an app's own `${dir}.new` is in apps/)
  const ensure = readFileSync(join(ROOT, 'src/main/services/studio-apps/index.ts'), 'utf8').match(/async function ensurePacks[\s\S]*?\r?\n}\r?\n/)?.[0] ?? '' // \r?: a Windows checkout has CRLF line ends
  const upd = readFileSync(join(ROOT, 'src/main/services/studio-apps/updates.ts'), 'utf8')
  check('ensurePacks found', ensure.length > 200)
  check('no copy kept beside a pack', !/\$\{dir\}\.(prev|new)/.test(ensure) && !/\$\{dir\}\.(prev|new)/.test(upd))
  rmSync(root, { recursive: true, force: true })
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
