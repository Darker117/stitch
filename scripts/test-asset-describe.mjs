// Assets in words (src/shared/asset-describe.ts), the setup intro's picks (src/shared/setup.ts) and the helpers of
// Stitch's own ComfyUI (src/shared/comfy-engine.ts): node scripts/test-asset-describe.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'describe-'))
const src = (p) => join(root, p).split('\\').join('/')
await build({
  stdin: {
    contents: [`export * as d from '${src('src/shared/asset-describe.ts')}'`, `export * as setup from '${src('src/shared/setup.ts')}'`, `export * as engine from '${src('src/shared/comfy-engine.ts')}'`].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error'
})
const { d, setup, engine } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`)
}

const look = {
  character: (id) => ({ ren: 'Ren Kuroe', mira: 'Mira' })[id],
  story: (id) => (id === 'adv1' ? 'The Sunken City' : undefined),
  production: (id) => (id === 'p1' ? { title: 'Neon Rain', ref: (r) => (r === 'r1' ? 'Ren Kuroe' : undefined), shot: (s) => (s === 's2' ? { n: 2, action: 'Ren runs across the rooftop' } : undefined) } : undefined),
  song: () => 'Midnight Drive'
}

// ─── Descriptions ────────────────────────────────────────────────────────────
const sheet = d.describeAsset({ kind: 'image', origin: { type: 'character', id: 'ren', sub: 'profile-left' }, characterIds: ['ren'], width: 768, height: 1024, recipeName: 'Qwen Image 2.1 Edit', prompt: 'Strict side profile facing left, head and shoulders.' }, look)
check('a sheet panel says whose and which view', /Ren Kuroe/.test(sheet) && /character sheet/.test(sheet) && /side profile facing left/.test(sheet), sheet)
check('it names the model and size', /Qwen Image 2\.1 Edit/.test(sheet) && /768×1024/.test(sheet), sheet)

const still = d.describeAsset(
  { kind: 'image', origin: { type: 'adventure', id: 'adv1', sub: 'a1' }, characterIds: ['ren', 'mira'], params: { storyPlace: 'The Gilded Stag — back room', storySetting: 'interior', storyLines: [{ text: 'Close the door.', speaker: 'Mira' }] }, prompt: 'Two people by a candle' },
  look
)
check('a story still names the story, the place and who is in it', /The Sunken City/.test(still) && /inside at The Gilded Stag/.test(still) && /Ren Kuroe and Mira/.test(still), still)
check('it quotes its lines', /Mira: “Close the door\.”/.test(still), still)

const clip = d.describeAsset({ kind: 'video', duration: 8.04, origin: { type: 'production', id: 'p1', sub: 'clip:s2' }, recipeName: 'FastH3' }, look)
check('a Director clip says its shot and production', /Video clip, 8 s/.test(clip) && /shot 2 of “Neon Rain”: Ren runs across the rooftop/.test(clip), clip)
const ref = d.describeAsset({ kind: 'image', origin: { type: 'production', id: 'p1', sub: 'ref:r1:full-body' } }, look)
check('a reference sheet view names whose it is', /reference sheet of Ren Kuroe — full body/.test(ref), ref)

const gen = d.describeAsset({ kind: 'image', origin: { type: 'generate', id: 'image' }, params: { userPrompt: 'a lighthouse at dusk', prompt: 'Picture 1 is … a lighthouse at dusk, (masterpiece:1.2) BREAK' } }, look)
check('the person’s own words win over the prompt a feature wrapped them in', /Prompt: a lighthouse at dusk$/.test(gen), gen)
const weights = d.describeAsset({ kind: 'image', prompt: '(masterpiece:1.2), 1girl BREAK <lora:foo:0.8> red hair' }, look)
check('weights, BREAK and LoRA tags come out', !/[():]1\.2|BREAK|lora:/.test(weights) && /masterpiece, 1girl red hair/.test(weights), weights)
const long = d.describeAsset({ kind: 'image', prompt: 'word '.repeat(400) }, look)
check('a long prompt is cut short', long.length <= 700, String(long.length))
const art = d.describeAsset({ kind: 'image', origin: { type: 'music', id: 's', sub: 'cover-art' } }, look)
check('song artwork says which song', /artwork for the song “Midnight Drive”/.test(art), art)
check('assetNote carries the description', d.assetNote({ id: 'a1', kind: 'image', description: 'Picture of X.' }) === '[Attached image asset id: a1 — Picture of X.]')

// ─── The setup intro ─────────────────────────────────────────────────────────
const big = { vramMaxGb: 16, vramTotalGb: 32, ramGb: 64, gpus: 2 }
const small = { vramMaxGb: 8, vramTotalGb: 8, ramGb: 16, gpus: 1 }
check('a bigger PC gets the story writer (Hemmingway-1 Heretic)', setup.recommendedTextModel(big).id === 'hemmingway-1-heretic')
check('a smaller PC gets Gemma 4 E4B', setup.recommendedTextModel(small).id === 'gemma-4-e4b')
check('16 GB + 32 GB RAM counts as bigger', setup.recommendedTextModel({ vramMaxGb: 16, vramTotalGb: 16, ramGb: 32, gpus: 1 }).id === 'hemmingway-1-heretic')
check('every text model is 5–12B, the named MoE or the 27B story writer', setup.SETUP_TEXT_MODELS.every((m) => /\b([5-9]|1[0-2])B\b|26B · 4B active|7B · 1B active/.test(m.params) || (m.id === 'hemmingway-1-heretic' && m.params === '27B')), setup.SETUP_TEXT_MODELS.map((m) => m.params).join(', '))
const hem = setup.SETUP_TEXT_MODELS.find((m) => m.id === 'hemmingway-1-heretic')
check('the story writer says its licence, sees pictures and thinks', /non-commercial/i.test(hem.licence ?? '') && !!hem.mmproj && hem.thinks)
check('… fits two 16 GB GPUs, partly in RAM on one', setup.textModelFit(hem, big) === 'gpu' && setup.textModelFit(hem, { vramMaxGb: 16, vramTotalGb: 16, ramGb: 32, gpus: 1 }) === 'split')
check('every text model points at a Q4_K_M GGUF', setup.SETUP_TEXT_MODELS.every((m) => /Q4_K_M\.gguf$/.test(m.file) && m.size > 3e9))
const e4b = setup.SETUP_TEXT_MODELS.find((m) => m.id === 'gemma-4-e4b')
const moe = setup.SETUP_TEXT_MODELS.find((m) => m.id === 'gemma-4-26b-a4b')
check('E4B fits an 8 GB GPU', setup.textModelFit(e4b, small) === 'gpu')
check('26B A4B on 8 GB with 32 GB of RAM runs partly in RAM', setup.textModelFit(moe, { ...small, ramGb: 32 }) === 'split')
check('… and with 16 GB of RAM slowly', setup.textModelFit(moe, small) === 'slow')
check('26B A4B fits two 16 GB GPUs', setup.textModelFit(moe, big) === 'gpu')
const pics = setup.SETUP_PACKS.find((p) => p.id === 'images')
check('pictures: Krea + Qwen Edit on 12 GB+, Klein below', pics.entries(big).join() === 'krea-2-turbo,qwen-image-2.1-turbo' && pics.entries(small).join() === 'flux-2-klein-4b')

// ─── Stitch's ComfyUI ────────────────────────────────────────────────────────
check('versions compare numerically', engine.compareVersions('0.42.1', '0.43.0') < 0 && engine.compareVersions('v0.43.10', '0.43.9') > 0 && engine.compareVersions('0.42.1', 'v0.42.1') === 0)
check('private addresses pass', ['127.0.0.1', '::1', '::ffff:192.168.1.20', '10.0.0.5', '172.20.1.1', '100.101.102.103', '169.254.3.4', 'fe80::1'].every(engine.isPrivateAddress))
check('public addresses don’t', !['8.8.8.8', '172.32.0.1', '100.128.0.1', '203.0.113.9', '::ffff:1.1.1.1'].some(engine.isPrivateAddress))

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
