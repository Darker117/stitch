// A linked PC's model files in this PC's pickers (src/shared/linked-models.ts): what a node sends about its files, which
// of them this PC lists (only the ones it lacks, one entry per file, the PCs that hold it), and where it says they are.
// Run: node scripts/test-linked-models.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'linked-'))
await build({ entryPoints: [join(root, 'src/shared/linked-models.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'l.mjs'), logLevel: 'error' })
const L = await import(pathToFileURL(join(dir, 'l.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}

console.log('\nwhat a node sends')
const full = {
  folder: 'loras',
  name: 'Styles/Watercolor.safetensors',
  path: 'D:\\Models\\loras\\Styles\\Watercolor.safetensors',
  size: 150_000_000,
  kind: 'lora',
  meta: { source: 'civitai', name: 'Watercolor', baseModel: 'Illustrious', trainedWords: ['wtrcolor'], tags: ['style'], nsfw: false, description: '<p>long</p>'.repeat(200), previewPath: 'D:\\Models\\loras\\Styles\\Watercolor.preview.png', thumbPath: 'C:\\Users\\x\\AppData\\Roaming\\Stitch\\model-thumbs\\0123456789abcdef01234567.jpg', stats: { downloadCount: 5 } }
}
const w = L.wireModel(full)
ok(!('path' in w) && !JSON.stringify(w).includes('D:\\\\Models'), 'no paths into its folders')
ok(!w.meta.description && !w.meta.previewPath && !w.meta.thumbPath && !w.meta.stats, 'no long texts or local paths in its facts')
ok(w.meta.baseModel === 'Illustrious' && w.meta.trainedWords[0] === 'wtrcolor', '…but its base model and trigger words')
ok(w.thumb === '0123456789abcdef01234567.jpg', 'its thumbnail by file name')
ok(!L.wireModel({ ...full, meta: { ...full.meta, thumbPath: 'C:\\evil\\..\\x.jpg' } }).thumb, 'a thumbnail that isn’t one of Stitch’s is never named')
ok(L.THUMB_NAME.test('0123456789abcdef01234567.jpg') && !L.THUMB_NAME.test('../x.jpg') && !L.THUMB_NAME.test('a.jpg'), 'only Stitch’s thumbnail names pass')

console.log('\nwhat this PC lists')
const node = (id, name, online, models, thumbs = []) => ({ id, name, online, models, thumbAt: (t) => (thumbs.includes(t) ? `C:\\thumbs\\${id}\\${t}` : undefined) })
const ckpt = { folder: 'checkpoints', name: 'anime/WAI-Illustrious.safetensors', size: 6_900_000_000, kind: 'checkpoint', arch: 'sdxl', meta: { source: 'local', name: 'WAI', baseModel: 'Illustrious', trainedWords: [], tags: [], nsfw: false } }
const lora = { ...w }
const shared = { folder: 'vae', name: 'sdxl_vae.safetensors', size: 300_000_000, kind: 'vae' }
const unet = { folder: 'unet', name: 'krea2_turbo.safetensors', size: 12_000_000_000, kind: 'unet', arch: 'krea2' }
const local = [{ folder: 'vae', name: 'sub/SDXL_VAE.safetensors' }, { folder: 'diffusion_models', name: 'other.safetensors' }]
const out = L.linkedOnly(local, [node('n1', 'Studio PC', true, [ckpt, lora, shared, unet], ['0123456789abcdef01234567.jpg'])])
const by = (name) => out.find((m) => m.name === name)
ok(out.length === 3 && !by('sdxl_vae.safetensors'), 'a file this PC has (any subfolder, any case) isn’t listed again')
ok(by(ckpt.name)?.remote === true && by(ckpt.name).on[0].name === 'Studio PC' && by(ckpt.name).on[0].online, 'the others: marked remote, with the PC that holds them')
ok(by(ckpt.name).arch === 'sdxl' && by(ckpt.name).meta.baseModel === 'Illustrious', 'its family and base model come along (pickers filter by them)')
ok(by(lora.name).meta.thumbPath === 'C:\\thumbs\\n1\\0123456789abcdef01234567.jpg', 'its thumbnail, once fetched, is this PC’s copy')
ok(!by(ckpt.name).meta.thumbPath, 'no thumbnail yet: none')
ok(by(unet.name), 'a unet file this PC lacks is listed')
ok(L.linkedKey('unet', 'x.safetensors') === L.linkedKey('diffusion_models', 'Sub/X.safetensors'), 'diffusion_models and unet are one folder')

const two = L.linkedOnly([], [node('n1', 'Studio PC', false, [ckpt]), node('n2', 'Laptop', true, [{ ...ckpt, name: 'WAI-Illustrious.safetensors' }])])
ok(two.length === 1 && two[0].on.length === 2, 'a file on two linked PCs: one entry, both PCs')
ok(two[0].on[0].name === 'Laptop' && two[0].name === 'WAI-Illustrious.safetensors', 'the one that’s online first (its name for the file)')
ok(L.linkedOnly([], [node('n1', 'Studio PC', true, [{ folder: 'llm', name: 'model.gguf', size: 1, kind: 'other' }])]).length === 0, 'text models never (the text engine streams them itself)')

console.log('\nwhere it says they are')
ok(L.linkedWhere({ on: [{ id: 'a', name: 'Studio PC', online: true }] }) === 'On Studio PC', 'On Studio PC')
ok(L.linkedWhere({ on: [{ id: 'a', name: 'Studio PC', online: false }] }) === 'On Studio PC · offline', '…offline when it isn’t connected')
ok(L.linkedWhere({ on: [{ id: 'a', name: 'Studio PC', online: false }, { id: 'b', name: 'Laptop', online: true }] }) === 'On Laptop +1', 'the online one first, +n for the rest')
ok(L.linkedWhere({}) === '', 'this PC’s own files: nothing')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
