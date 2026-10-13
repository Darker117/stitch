// Unit checks for duplex voice chat's micro-turn rules (src/shared/duplex.ts): the trained system prompt kept byte
// for byte, the history (append-only, folding old ticks into who-said-what), reading a plain model's reply, the
// speak-or-listen rule on the first token's probability, back-channels, and how words are phrased for the voice.
// Pure — no Electron. Run: node scripts/test-duplex.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'duplex-'))
const out = join(dir, 'duplex.mjs')
await build({ entryPoints: [join(root, 'src/shared/duplex.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' })
const d = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}

console.log('the prompt')
check(
  'the trained system prompt, byte for byte',
  d.BASE_SYSTEM ===
    'You are a voice assistant in a live phone call; both sides can talk at the same time. Every 0.6 seconds you get what the microphone heard in that moment, as a streaming transcript fragment, or <no voice>. You reply with up to three new words to say next, or <listen> to add nothing.'
)
const sys = d.duplexSystem({ name: 'Stitch', agent: true, userName: 'Sam', page: 'the Studio' })
check('it starts with the trained prompt', sys.startsWith(d.BASE_SYSTEM))
check('agent mode explains <do> and [app] lines', sys.includes('<do>') && sys.includes('[app]'))
check('no agent → no <do>', !d.duplexSystem({}).includes('<do>'))

console.log('history')
const h = new d.DuplexHistory(4, 8)
h.push('Hey I was', '<listen>')
h.push('thinking about', '<listen>')
const m1 = h.messages('<no voice>')
check('one user + one assistant message per tick, then the new tick', m1.length === 5 && m1[4].content === '<no voice>' && m1[1].content === '<listen>')
for (let i = 0; i < 7; i++) h.push(i % 2 ? '<no voice>' : `word${i}`, i === 5 ? 'Sounds good.' : '<listen>')
check('folds past the max, keeps the last few raw', h.turns.length === 4 && h.earlier.length > 0, JSON.stringify(h))
check('folded lines merge the user’s words and drop silences and listens', h.earlier[0] === 'User: Hey I was thinking about word0 word2', JSON.stringify(h.earlier))
check('the call so far shows up for the system prompt', h.earlierText().includes('The call so far'))
const h2 = new d.DuplexHistory(2, 3)
h2.push('make me a', '<listen>')
h2.push('poster', '<do> On it.')
h2.push('<no voice>\n[app] Started: making a picture', 'Making it now.')
h2.push('<no voice>', '<listen>')
check('a <do> folds as "asked the app", app lines stay', h2.earlier.includes('(You asked the app to do it.)') && h2.earlier.some((l) => l === 'You: On it.'), JSON.stringify(h2.earlier))
check('tick message: words, else <no voice>, then app lines', d.tickMessage('', ['Done: the poster is ready']) === '<no voice>\n[app] Done: the poster is ready')

console.log('reading replies')
const r = (s) => JSON.stringify(d.readReply(s))
check('<listen>', d.readReply('<listen>').kind === 'listen')
check('<listen> with junk after', d.readReply('<listen>\nUser: hi').kind === 'listen')
check('empty = listen', d.readReply('   ').kind === 'listen')
check('words', d.readReply('Do not mix').kind === 'say' && d.readReply('Do not mix').text === 'Do not mix')
check('"You:" prefix and quotes go', d.readReply('You: "Sure thing"').text === 'Sure thing', r('You: "Sure thing"'))
check('words then a trailing <listen> are said', d.readReply('Sure. <listen>').text === 'Sure.', r('Sure. <listen>'))
const act = d.readReply('<do> On it.')
check('<do> hands it to the agent and says the rest', act.kind === 'say' && act.act && act.text === 'On it.', r('<do> On it.'))
check('<do> alone', d.readReply('<do>').kind === 'say' && d.readReply('<do>').act && d.readReply('<do>').text === '')
check('an echoed <no voice> is nothing', d.readReply('<no voice>').kind === 'listen')
check('thinking leaks are dropped', d.readReply('<think>hmm</think>Okay then').text === 'Okay then')
check('a paragraph is cut to 14 words a tick', d.readReply('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen').text.split(' ').length === 14)

console.log('the speak-or-listen rule')
const first = [
  { token: '<', logprob: Math.log(0.27), id: 27 },
  { token: ' the', logprob: Math.log(0.2), id: 279 },
  { token: ' your', logprob: Math.log(0.15), id: 701 },
  { token: '<list', logprob: Math.log(0.02), id: 9000 }
]
const p = d.tagProbability(first)
check('P(<) sums every candidate starting with "<"', Math.abs(p - 0.29) < 1e-9, String(p))
check('listen at 29% → resample (speak)', d.shouldResample({ kind: 'listen' }, p))
check('listen at 60% stands', !d.shouldResample({ kind: 'listen' }, 0.6))
check('no probabilities → no rule', !d.shouldResample({ kind: 'listen' }, undefined))
check('numbers that disagree with what it wrote don’t count (LM Studio)', d.tagProbability([{ token: 'Okay', logprob: -0.01 }], '<listen>') === undefined)
check('numbers that agree count', Math.abs(d.tagProbability([{ token: '<', logprob: Math.log(0.6) }, { token: 'Sure', logprob: Math.log(0.3) }], '<listen>') - 0.6) < 1e-9)
check('"<" written at ~0% is a report to ignore', d.tagProbability([{ token: '<', logprob: -9 }, { token: 'The', logprob: -0.001 }], '<listen>') === undefined)
check('words are never resampled', !d.shouldResample({ kind: 'say', text: 'hi', act: false }, 0.1))
check('ban ids of "<" tokens (text when no id)', JSON.stringify(d.tagTokens([...first, { token: '<l', logprob: -5 }])) === JSON.stringify([27, 9000, '<l']))

console.log('listening noises')
check('"mm-hm" is a back-channel', d.isBackchannel('Mm-hm.') && !d.cutsIn('Mm-hm.'))
check('"yeah okay" is a back-channel', d.isBackchannel('Yeah, okay.'))
check('"wait, hold on" cuts in', d.cutsIn('Wait, hold on'))
check('nothing doesn’t cut in', !d.cutsIn(''))

console.log('app requests')
check('"open the music studio" is a request', d.looksLikeRequest('Hold on. Can you open the music studio for me?'))
check('"make me a poster of a fox" is a request', d.looksLikeRequest('make me a poster of a fox'))
check('"can you give me a picture of my cat" is a request', d.looksLikeRequest('Could you give me a picture of my cat?'))
check('a basil question is not', !d.looksLikeRequest("Hey, quick question. What's the best way to keep basil alive indoors?"))
check('a grow-light musing is not', !d.looksLikeRequest("So I was thinking about maybe getting a grow light, but I'm not sure which kind."))

console.log('phrasing for the voice')
check('first phrase: two words go at once', d.phraseCut('Do not', { first: true, queuedSec: 0, done: false }) === 'Do not'.length)
check('first phrase: one word waits', d.phraseCut('Oh', { first: true, queuedSec: 0, done: false }) === 0)
check('first phrase: a one-word sentence goes', d.phraseCut('Sure. And', { first: true, queuedSec: 0, done: false }) === 'Sure.'.length)
check('later: a sentence goes whole', d.phraseCut('those chemicals. It creates', { first: false, queuedSec: 2, done: false }) === 'those chemicals.'.length)
check('later: waits for more while there is audio queued', d.phraseCut('It creates toxic', { first: false, queuedSec: 1.5, done: false }) === 0)
check('later: running dry → says what is there', d.phraseCut('It creates toxic', { first: false, queuedSec: 0.2, done: false }) === 'It creates toxic'.length)
check('done → everything', d.phraseCut('gas', { first: false, queuedSec: 3, done: true }) === 3)
check('long run → a clause', d.phraseCut('Well, the thing about roasts, they build oils over time and', { first: false, queuedSec: 3, done: false }) === 'Well, the thing about roasts,'.length)

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
