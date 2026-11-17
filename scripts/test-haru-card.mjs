// Haru's character card (src/shared/haru.ts): what Stitch remembers goes into it as the card's own prose (Haru has no
// memory of its own), within bounds, and the hold that keeps it from taking the floor still lets it react.
// Run: node scripts/test-haru-card.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'haru-'))
await build({ entryPoints: [join(root, 'src/shared/haru.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'h.mjs'), logLevel: 'error' })
const H = await import(pathToFileURL(join(dir, 'h.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}

console.log('\nHaru: the card')
const plain = H.haruCard({ userName: 'Zayn' })
ok(plain.name === 'Stitch' && plain.other_name === 'Zayn' && plain.backchannel === 'mid', 'Stitch talking with them, reacting')
ok(!/knows about|So far/.test(plain.relationship + plain.situation), 'nothing remembered, nothing said about it')

const memory = {
  facts: ["Zayn's dog is called Biscuit", 'works nights at a hospital.', 'Prefers short answers;  '],
  recent: [
    { who: 'them', text: 'My old bike got stolen\n outside the gym last week.' },
    { who: 'me', text: 'No way, the blue one? That’s awful.' }
  ],
  past: ['Planning a trip to Lagos', 'A story about a haunted lighthouse.']
}
const card = H.haruCard({ userName: 'Zayn', memory })
ok(/Things Stitch knows about Zayn from their earlier conversations: Zayn's dog is called Biscuit\. Works nights at a hospital\. Prefers short answers\.$/.test(card.relationship), `facts are sentences of their own: ${card.relationship.slice(-120)}`)
ok(/pick up where they left off\. So far: Zayn said: “My old bike got stolen outside the gym last week\.” Stitch said: “No way, the blue one\? That’s awful\.”/.test(card.situation), 'this conversation so far, in order, on one line each')
ok(/Lately they have also talked about: Planning a trip to Lagos; A story about a haunted lighthouse\.$/.test(card.situation), 'and their other conversations')
ok(card.relationship.startsWith('Stitch and Zayn know each other well') && card.situation.startsWith('A relaxed voice call.'), 'after who they are to each other and what the call is')

const named = H.haruCard({ name: 'Ren', persona: 'Ren is a quiet swordsman.', userName: '', memory: { facts: ['likes tea'], recent: [{ who: 'them', text: 'hello' }] } })
ok(/Things Ren knows about the other person/.test(named.relationship) && /the other person said: “hello”/.test(named.situation) && named.persona === 'Ren is a quiet swordsman.', 'a character, and someone without a name')

const lots = {
  facts: Array.from({ length: 80 }, (_, i) => `A fairly long remembered fact number ${i} about their life and what they like`),
  recent: Array.from({ length: 60 }, (_, i) => ({ who: i % 2 ? 'me' : 'them', text: `Line ${i} of the conversation, with enough words in it to take up room in the card.` })),
  past: Array.from({ length: 30 }, (_, i) => `Another conversation number ${i}`)
}
const big = H.haruMemoryText('Stitch', 'Zayn', lots)
ok(big.knows.length < H.HARU_MEMORY_ROOM.facts + 200, `what it knows stays bounded (${big.knows.length} characters)`)
ok(big.earlier.length < H.HARU_MEMORY_ROOM.recent + H.HARU_MEMORY_ROOM.past + 250, `and so does the conversation so far (${big.earlier.length})`)
ok(/Line 59 of/.test(big.earlier) && !/Line 0 of/.test(big.earlier), 'the latest lines are the ones kept')
ok(big.earlier.indexOf('Line 58') < big.earlier.indexOf('Line 59'), 'still in the order they were said')
const long = H.haruMemoryText('Stitch', 'Zayn', { recent: [{ who: 'them', text: 'word '.repeat(400) }] })
ok(long.earlier.length < 400 && /…”$/.test(long.earlier), 'a very long line is cut short')
ok(H.haruMemoryText('Stitch', 'Zayn', undefined).knows === '' && H.haruMemoryText('Stitch', 'Zayn', {}).earlier === '', 'no memory is fine')

console.log('\nHaru: the hold')
for (const p of ['quick', 'normal', 'patient']) {
  const h = H.HARU_HOLD[p]
  ok(h.pause <= -20 && h.talking > -3 && h.breath > -8 && h.breath >= h.pause && h.nudge > 0, `${p}: it can react while they talk or take a breath, can't take the floor in a pause, and is nudged after`)
}
ok(H.HARU_HOLD.patient.talking <= H.HARU_HOLD.normal.talking && H.HARU_HOLD.patient.breath <= H.HARU_HOLD.normal.breath && H.HARU_HOLD.normal.breath <= H.HARU_HOLD.quick.breath, 'more patient = held back more')
ok(H.HARU_TEMPERATURE > 0.3 && H.HARU_TEMPERATURE <= 0.7, 'a calm temperature')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
