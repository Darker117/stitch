// Checks for prompt reference tags (src/shared/ref-tags.ts): parsing (never inside words or e-mail addresses), shifting
// and remapping when pictures move, translation into each model's words (Qwen <image1>, H3 <Picture 1> / <Audio n> with
// and without the reference clip's sound, Klein "image 1", Kontext left / right, dropped for models that paint from
// words), older wording left alone, and every built-in recipe that takes references declaring how it reads them.
// Run: node scripts/test-ref-tags.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'ref-tags-'))
const entry = join(dir, 'entry.ts')
writeFileSync(entry, [`export * from ${JSON.stringify(join(root, 'src/shared/ref-tags.ts'))}`, `export { RECIPES } from ${JSON.stringify(join(root, 'src/main/services/comfy/recipes.ts'))}`].join('\n'))
const out = join(dir, 'bundle.mjs')
await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, alias: { '@shared': join(root, 'src/shared') }, logLevel: 'error' })
const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const { parseRefTags, shiftRefTags, remapRefTags, translateRefTags, stripRefTags, canonicalRefTags, RECIPES } = m

let failures = 0
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`)
  else {
    failures++
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const eq = (name, got, want) => check(name, got === want, `got “${got}”, want “${want}”`)
const counts = (images, audios = 0, videos = 0, videoAudio = false) => ({ images, audios, videos, videoAudio })

console.log('parsing')
check('@image1, @image 2, @audio1, @video1', JSON.stringify(parseRefTags('@image1 and @image 2 with @audio1 over @video1').map((t) => `${t.kind}${t.n}`)) === '["image1","image2","audio1","video1"]')
check('aliases: @img3, @picture 2, @voice1, @clip1', JSON.stringify(parseRefTags('@img3 @picture 2 @voice1 @clip1').map((t) => `${t.kind}${t.n}`)) === '["image3","image2","audio1","video1"]')
check('never inside an e-mail address or a word', parseRefTags('mail me@image1.com or x@image2').length === 0)
check('older wording only when asked', parseRefTags('<image1> and <Picture 2>').length === 0 && parseRefTags('<image1> and <Picture 2>', { legacy: true }).length === 2)

console.log('moving pictures')
eq('shift past two cast pictures', shiftRefTags('the jacket from @image1, the hat from @image2', 'image', 2), 'the jacket from @image3, the hat from @image4')
eq('shift touches only its kind', shiftRefTags('@image1 says it in @audio1', 'audio', 1), '@image1 says it in @audio2')
eq('a removed picture’s tag goes, later ones move down', remapRefTags('@image1, @image2 and @image3', 'image', (n) => (n < 2 ? n : n === 2 ? undefined : n - 1)), '@image1, and @image2')

console.log('per model')
eq('Qwen Image Edit', translateRefTags('put the person in @image2 into @image1', 'qwen', counts(2)).text, 'put the person in <image2> into <image1>')
eq('Flux 2 Klein', translateRefTags('the character from @image1 in the rain', 'flux2', counts(1)).text, 'the character from image 1 in the rain')
eq('Kontext, one picture', translateRefTags('make @image1 night', 'kontext', counts(1)).text, 'make the input image night')
eq('Kontext, two pictures', translateRefTags('@image2 wears the coat from @image1', 'kontext', counts(2)).text, 'the right image wears the coat from the left image')
eq('H3 Reference, no clip', translateRefTags('@image1 speaks with the voice of @audio1', 'h3', counts(1, 1)).text, '<Picture 1> speaks with the voice of <Audio 1>')
eq('H3 Reference, a clip with sound: voices after its <Audio>', translateRefTags('@image1 speaks with @audio1, continuing @video1', 'h3', counts(1, 1, 1, true)).text, '<Picture 1> speaks with <Audio 2>, continuing <Video 1>')
eq('H3 Reference, a silent clip', translateRefTags('@image1 speaks with @audio1, continuing @video1', 'h3', counts(1, 1, 1, false)).text, '<Picture 1> speaks with <Audio 1>, continuing <Video 1>')
eq('FastH3 frames', translateRefTags('from @image1 to @image2', 'h3-frames', counts(2)).text, 'from <Picture 1> to <Picture 2>')
eq('a model that paints from words: tags go', translateRefTags('a knight like @image1, at dusk', 'none', counts(0)).text, 'a knight like, at dusk')
const um = translateRefTags('@image1 meets @image3', 'qwen', counts(2))
check('a tag with no picture is left out and reported', um.text === '<image1> meets' && um.unmatched.length === 1 && um.unmatched[0].n === 3, um.text)
eq('older wording passes untouched', translateRefTags('Mara is the person in <image2>', 'qwen', counts(2)).text, 'Mara is the person in <image2>')
eq('stripRefTags', stripRefTags('@image1 at dawn (@audio1)'), 'at dawn')
eq('older H3 wording reads back as tags', canonicalRefTags('<Picture 1> with <Audio 2> after <Audio 1>', { videoAudio: true }), '@image1 with @audio1 after @video1')

console.log('recipes')
for (const r of RECIPES.filter((x) => x.kind === 'image' || x.kind === 'video')) {
  const takes = r.params.some((p) => ['images', 'audios', 'refVideo', 'firstFrame', 'lastFrame'].includes(p.key))
  check(`${r.id} says how it reads references`, !!r.refs?.syntax && (takes ? r.refs.syntax !== 'none' : r.refs.syntax === 'none'), JSON.stringify(r.refs))
}
for (const r of RECIPES.filter((x) => x.kind === 'audio')) check(`${r.id} (audio) is never translated — lyrics stay as written`, !r.refs)

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
