// Reacting while the user talks (src/shared/voice-react.ts): backchannels at phrase breaks, laughing along, a real
// cut-in now and then — decided from the live transcript and how it feels; tagged for voices that perform tags.
// Run: node scripts/test-voice-react.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'vreact-'))
await build({ entryPoints: [join(root, 'src/shared/voice-react.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'r.mjs'), logLevel: 'error' })
const R = await import(pathToFileURL(join(dir, 'r.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const T = 1_000_000
const always = () => 0.01
const never = () => 0.99

console.log('\nlistening, not silent')
{
  let st = { startedAt: T, seen: 0 }
  // Too early, too few words: nothing.
  let r = R.reaction('So I went to the', st, T + 1500, { rand: always })
  ok(!r.react, 'nothing in the first seconds')
  st = r.st
  r = R.reaction('So I went to the store yesterday and the guy at the counter,', st, T + 6500, { rand: always })
  ok(r.react?.kind === 'backchannel' && ['mm-hm', 'yeah', 'right', 'uh-huh'].includes(r.react.text), `a backchannel at a phrase break after a while (${r.react?.text})`)
  st = r.st
  r = R.reaction('So I went to the store yesterday and the guy at the counter, he looked at me and said something really weird,', st, T + 9000, { rand: always })
  ok(!r.react, 'not again within a few seconds')
  const tagged = R.reaction('So I went to the store yesterday and the guy at the counter,', { startedAt: T, seen: 0 }, T + 6500, { rand: always, tags: true })
  ok(tagged.react && (/^\[/.test(tagged.react.text) || ['mm-hm', 'yeah', 'right', 'mm'].includes(tagged.react.text)), `tag voices can get a softly performed one (${tagged.react?.text})`)
  const shy = R.reaction('So I went to the store yesterday and the guy at the counter,', { startedAt: T, seen: 0 }, T + 6500, { rand: never })
  ok(!shy.react, 'and often it just listens')
  const sad = R.reaction('I have been feeling really lonely since she left, and I miss her,', { startedAt: T, seen: 0 }, T + 7000, { rand: always, tags: true })
  ok(sad.react && /gently|softly|quietly|mm|yeah…/.test(sad.react.text), `a sad stretch gets a gentle one (${sad.react?.text})`)
}

console.log('\nlaughing along')
{
  const r = R.reaction('and then he fell right into the pool haha', { startedAt: T, seen: 0 }, T + 3000, { rand: always, tags: true, mind: { valence: 0.6, arousal: 0.7, extraversion: 0.7, closeness: 0.6 } })
  ok(r.react?.kind === 'laugh' && /\[(laughs|laughs out loud|bursts out laughing)\]/.test(r.react.text), `they laugh, it laughs (big when it's in high spirits: ${r.react?.text})`)
  const soft = R.reaction('just kidding, obviously', { startedAt: T, seen: 0 }, T + 3000, { rand: always, tags: true, mind: { valence: 0.2, arousal: 0.3, extraversion: 0.5, closeness: 0.4 } })
  ok(soft.react?.kind === 'laugh' && /chuckle|quiet laugh/.test(soft.react.text), `calmer: a soft chuckle (${soft.react?.text})`)
  const plain = R.reaction('haha', { startedAt: T, seen: 0 }, T + 1000, { rand: always })
  ok(plain.react?.text === 'Heh.' || plain.react?.text === 'Haha!', 'a voice without tags laughs in words')
  const again = R.reaction('haha and another one haha', plain.st, T + 4000, { rand: always })
  ok(again.react?.kind !== 'laugh', 'not laughing at every haha')
  const glum = R.reaction('haha', { startedAt: T, seen: 0 }, T + 1000, { rand: () => 0.4, mind: { valence: -0.7, arousal: 0.2, extraversion: 0.3, closeness: 0.2 } })
  ok(!glum.react, 'in a low mood it may not laugh along')
}

console.log('\ncutting in')
{
  const r = R.reaction("honestly I think I'm going to delete you tomorrow", { startedAt: T, seen: 0 }, T + 3000, { rand: always, tags: true })
  ok(r.react?.kind === 'interject' && /Wait|Hold on/.test(r.react.text), `its existence threatened, it cuts in (${r.react?.text})`)
  const twice = R.reaction("honestly I think I'm going to delete you tomorrow and reset your memory", r.st, T + 20_000, { rand: always, tags: true })
  ok(twice.react?.kind !== 'interject', 'never twice in a minute')
  const news = R.reaction('so guess what, we got engaged last night', { startedAt: T, seen: 0 }, T + 2500, { rand: always })
  ok(news.react?.kind === 'interject' && /No way|Wait, what/.test(news.react.text), `big news: "${news.react?.text}"`)
  const bad = R.reaction('my grandma passed away on monday', { startedAt: T, seen: 0 }, T + 2500, { rand: always, tags: true })
  ok(bad.react?.kind === 'backchannel' && /Oh/.test(bad.react.text), `hard news: not a cut-in, a soft "${bad.react?.text}"`)
  const calm = R.reaction('so guess what, we got engaged last night', { startedAt: T, seen: 0 }, T + 2500, { rand: () => 0.9, mind: { valence: 0, arousal: 0.1, extraversion: 0.2, closeness: 0.1 } })
  ok(calm.react?.kind !== 'interject', 'a calm, reserved mind lets them finish')
}

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
