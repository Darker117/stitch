// Enhance's sizing (src/shared/enhance.ts) and the long-scene maths (src/shared/long-scene.ts): the shots an idea asks
// for, how much the text model is told to write and given room for, a long scene's clips, its joined length and the
// ffmpeg filter that joins them.
//   node scripts/test-enhance.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'enhance-'))
await build({
  stdin: {
    contents: [`export * as enhance from '${join(root, 'src/shared/enhance.ts').replace(/\\/g, '/')}'`, `export * as scene from '${join(root, 'src/shared/long-scene.ts').replace(/\\/g, '/')}'`].join('\n'),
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
const { enhance, scene } = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const eq = (a, b, what) => ok(JSON.stringify(a) === JSON.stringify(b), `${what} — got ${JSON.stringify(a)}${JSON.stringify(a) === JSON.stringify(b) ? '' : `, want ${JSON.stringify(b)}`}`)

console.log('shots an idea asks for')
const { ideaShape, enhanceSpec } = enhance
eq(ideaShape('a cat on a roof at dusk').shots, 1, 'no shots named')
eq(ideaShape('[Shot 1] wide of the city [Shot 2] close on her face [Shot 3] the train leaves').shots, 3, '[Shot n] tags')
eq(ideaShape('Shot 1: the door. Shot 7: the end').shots, 7, 'the highest shot number')
eq(ideaShape('tell it in eight shots: the chase over the rooftops').shots, 8, '"eight shots"')
eq(ideaShape('a 6-shot sequence of the heist').shots, 6, '"6-shot"')
eq(ideaShape('1. wide on the bay\n2. the boat\n3. her hands on the rope\n4. the storm hits\n5. calm').shots, 5, 'a numbered list')
eq(ideaShape('he runs, then cut to the alley, then cuts to the roof').shots, 3, 'cuts')
eq(ideaShape('[Shot 40] too many').shots, enhance.MAX_SHOTS, 'capped')
const lined = ideaShape('@Ren Kuroe says "hey maybe we can stop here" and @Hana Sakuma says “oh yeah i was just thinking that”')
eq(lined.lineWords, 13, 'words in quotes, straight and curly')

console.log('how much it writes')
const one = enhanceSpec('video', 'a cat on a roof at dusk')
eq(one.words, [100, 170], 'a short idea: about what it was before (90–160)')
ok(/Use 1–3 shots/.test(one.system), 'a clip of unknown length: 1–3 shots')
ok(one.maxTokens > 400 && one.maxTokens < 600, `room for it (${one.maxTokens} tokens)`)
const eight = enhanceSpec('video', [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `[Shot ${n}] beat number ${n} of the chase`).join(' '), { seconds: 15 })
ok(eight.exact && eight.shots === 8, 'eight shots named → exactly eight')
ok(/exactly 8 shots/.test(eight.system) && /never merge, drop or summarise/.test(eight.system), 'told to keep every shot')
ok(eight.words[1] >= 600, `eight shots get room: ${eight.words.join('–')} words`)
ok(eight.maxTokens >= 1100, `and tokens: ${eight.maxTokens}`)
ok(/The clip is 15 s long/.test(eight.system), 'the clip length is in it')
const long15 = enhanceSpec('video', 'a duel at sunset', { seconds: 15 })
ok(/Use 1–4 shots/.test(long15.system), 'a 15 s clip of a short idea: up to 4 shots')
const withLines = enhanceSpec('video', '@Ren Kuroe says "hey maybe we can stop here" and @Hana Sakuma says "oh yeah i was just thinking that"')
eq(withLines.words, [110, 180], 'spoken lines on top of the shots')
ok(/word for word/.test(withLines.system) && /@tag/.test(withLines.system), 'lines kept word for word, tags kept')
const big = 'word '.repeat(300)
ok(enhanceSpec('video', big).words[0] >= 300, 'a long idea is never written shorter')
ok(enhanceSpec('image', big).words[1] <= 320, 'an image prompt stays within what image models read')
eq(enhanceSpec('image', 'a red fox').words, [60, 110], 'image: as before')
ok(!/@tag/.test(enhanceSpec('image', 'a fox', { tags: false }).system), 'tags left out when there are none')
eq(enhanceSpec('audio', 'lofi beat').words, [0, 50], 'audio: as before')
const ext = enhanceSpec('extend', 'she turns and walks to the window', { seconds: 15 })
ok(!ext.exact && /ONE continuous take/.test(ext.system) && ext.words[1] > 130, `extend: one take, longer for 15 s (${ext.words.join('–')})`)
const extCuts = enhanceSpec('extend', '[Shot 1] she turns [Shot 2] the window [Shot 3] the street below')
ok(extCuts.exact && /exactly 3 shots/.test(extCuts.system) && /starts on that frame/.test(extCuts.system), 'extend with cuts asked for keeps them')
const sc = enhanceSpec('scene', 'two friends argue on a night train, then make up', { seconds: 180, clips: 12 })
ok(/3 min/.test(sc.system) && /12 consecutive clips/.test(sc.system), 'a long scene: the whole of it, its clips named')
ok(sc.words[1] >= 1200 && sc.maxTokens >= 2000, `a 3 minute scene gets room: ${sc.words.join('–')} words, ${sc.maxTokens} tokens`)
ok(/1 min 30 s/.test(enhanceSpec('scene', 'x', { seconds: 90, clips: 6 }).system), '1 min 30 s reads right')
ok([one, eight, sc, ext].every((s) => s.maxTokens <= 6000 && s.words[0] < s.words[1]), 'ranges are ranges, tokens capped')

console.log('long scenes')
const { planSegments, joinedSeconds, joinFilter, clockOf, SCENE_FPS } = scene
eq(planSegments(180), Array(12).fill(15), '3 minutes = 12 clips of 15 s')
eq(planSegments(15), [15], '15 s = one clip')
eq(planSegments(60), [15, 15, 15, 15], 'a minute = 4')
eq(planSegments(31), [15, 8, 8], 'a rest under 2 s is shared with the clip before')
eq(planSegments(37.5), [15, 15, 7.5], 'half seconds')
eq(planSegments(500), Array(12).fill(15), 'capped at 3 minutes')
ok(planSegments(1)[0] >= 2, 'at least 2 s')
ok(Math.abs(joinedSeconds([15, 15, 15]) - (45 - 2 / SCENE_FPS)) < 1e-9, 'each continuation loses its repeated first frame')
eq(clockOf(joinedSeconds(planSegments(180))), '3:00', 'the clock of a full scene (179.54 s, never "2:60")')
eq(clockOf(179.6), '3:00', 'clock rounds')
const f = joinFilter([{ duration: 15, audio: true }, { duration: 15, audio: false }, { duration: 10, audio: true }], 1280, 720)
ok(/^\[0:v\]setpts/.test(f), 'the first clip keeps its first frame')
ok((f.match(/trim=start_frame=1/g) ?? []).length === 2, 'every continuation drops its first frame')
ok(/anullsrc=r=48000:cl=stereo,atrim=duration=14\.9583\[a1\]/.test(f), 'a silent clip gets silence of its length')
ok(/\[1:a\]/.test(f) === false, 'a silent clip has no audio input read')
ok(/concat=n=3:v=1:a=1\[v\]\[a\]$/.test(f), 'joined in order, picture and sound')
ok((f.match(/scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720/g) ?? []).length === 3, 'every clip fitted to the first one’s size')

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
