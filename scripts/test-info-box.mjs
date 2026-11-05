// The INFO box (src/shared/story-text.ts): taking the box off a reply (fenced, unfenced, unclosed, still streaming,
// at the end), its lines in coloured pieces, the narrator's note with the turn, reading a past box back.
// Run: node scripts/test-info-box.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'infobox-'))
await build({ entryPoints: [join(root, 'src/shared/story-text.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 't.mjs'), logLevel: 'error' })
const T = await import(pathToFileURL(join(dir, 't.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what, extra = '') => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}${extra ? `\n       ${extra}` : ''}`)
  }
}

// The box from the user's recording, word for word.
const BOX = [
  'TURN: 112 | DATE: 05/07/2323 | LOCATION: Sky-Sovereign Penthouse (Grand Living Lounge, Eden City) | TIME: 10:00 AM | WEATHER: Bright Sunny Morning',
  'Alias: None (Civilian Identity: Nyx Regulus)',
  'Ability: Absolute Sovereignty — EX Rank (Concealed as A-Rank Physical Enhancement to Public)',
  'Health: 100% (Fully Rested/Peak Godlike Condition)',
  'Occupation: Billionaire Investor / Registered A-Rank Enhancer',
  'Inventory: Smartphone, Zenith Aeros 9000 Keycard, Black Vault Centurion Card (509,950,000 Credits), Star of New Terra Diamond',
  'Relationships: Ivy Cole: 50 (Sovereign-Conditioned/Devoted to Atlas/Peaceful), Atlas May (Apex): 100 (Soul-Brother/Happy Step-Son/Arriving at Noon)'
].join('\n')
const PROSE = 'Descending the floating spiral staircase, Nyx Regulus returned to the grand living lounge of his penthouse.'

console.log('taking the box off a reply')
let r = T.splitInfo(`\`\`\`INFO\n${BOX}\n\`\`\`\n\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'a fenced INFO block, then the passage')
r = T.splitInfo(`\n  \`\`\`info\n${BOX}\n\`\`\`\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'any case, leading space, one line break')
r = T.splitInfo(`\`\`\`\n${BOX}\n\`\`\`\n\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'an unlabelled block that starts with TURN:')
r = T.splitInfo(`\`\`\`python\nprint(1)\n\`\`\`\n\n${PROSE}`)
ok(r.info === undefined, 'another code block isn’t a box')
r = T.splitInfo(`INFO\n${BOX}\n\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'an unfenced INFO heading')
r = T.splitInfo(`**INFO**\n${BOX.replace('TURN:', '**TURN:**')}\n\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'bold markers are tidied away', JSON.stringify(r.info?.slice(0, 40)))
r = T.splitInfo(`${BOX}\n\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'a first paragraph that opens with TURN:')
r = T.splitInfo(`\`\`\`INFO\n${BOX}\n\n${PROSE}`)
ok(r.info === BOX && r.prose === PROSE, 'a fence never closed: the box runs to the first blank line')
r = T.splitInfo(`${PROSE}\n\n\`\`\`INFO\n${BOX}\n\`\`\``)
ok(r.info === BOX && r.prose === PROSE, 'a box written at the end')
r = T.splitInfo(PROSE)
ok(r.info === undefined && r.prose === PROSE, 'no box: the passage as it is')

console.log('\nwhile it streams')
r = T.splitInfo('``', true)
ok(r.open && r.info === '' && r.prose === '', 'a fence just starting: an empty box, nothing as text')
r = T.splitInfo('```INFO\nTURN: 112 | DATE: 05/0', true)
ok(r.open && r.info === 'TURN: 112 | DATE: 05/0' && r.prose === '', 'the box so far')
r = T.splitInfo(`\`\`\`INFO\n${BOX}\n\`\`\`\n\nDescending the flo`, true)
ok(!r.open && r.info === BOX && r.prose === 'Descending the flo', 'the box done, the passage coming in')

console.log('\nthe box in pieces')
const pieces = (line) => T.infoTokens(line).map((t) => `${t.kind}:${t.text}`)
const head = pieces('TURN: 112 | DATE: 05/07/2323 | TIME: 10:00 AM')
ok(head[0] === 'key:TURN:' && head.includes('num:112') && head.filter((x) => x.startsWith('key:')).length === 3 && head.filter((x) => x === 'sep:|').length === 2, head.join(' '))
const health = pieces('Health: 100% (Fully Rested/Peak Godlike Condition)')
ok(health.join(' ') === 'key:Health: text:  num:100% text:  note:(Fully Rested/Peak Godlike Condition)', health.join(' '))
const rel = pieces('Relationships: Ivy Cole: 50 (Devoted (deeply) to Atlas), Atlas May (Apex): 100')
ok(rel[0] === 'key:Relationships:' && rel.includes('note:(Devoted (deeply) to Atlas)') && rel.includes('num:50') && rel.includes('num:100') && rel.includes('note:(Apex)'), rel.join(' '))
ok(!pieces('Zenith Aeros 9000 Keycard').some((x) => x.startsWith('key:')), 'no field name in the middle of a value')
ok(pieces('A-Rank 2nd').every((x) => !x.startsWith('num:') || x === 'num:2'), 'numbers inside words stay words: ' + pieces('A-Rank 2nd').join(' '))
ok(T.infoTokens(BOX.split('\n')[0]).map((t) => t.text).join('') === BOX.split('\n')[0], 'the pieces put back together are the line')

console.log('\nthe narrator')
const note = T.infoNote(113)
ok(/^\[INFO box: start your reply with the INFO box/.test(note) && note.includes('```INFO\nTURN: 113 | DATE: … | LOCATION: … | TIME: … | WEATHER: …\nAlias: …'), 'the note: the box first, the turn filled in')
ok(/Carry every value over from the last INFO box/.test(note) && /This is turn 113\./.test(note), '…carried over from the last one')
ok(T.infoNote(5, 'TURN: {turn} | DAY: …\nMana: …').includes('TURN: 5 | DAY: …\nMana: …'), 'a story’s own format')
ok(/write only the story/.test(T.NO_INFO) && /even where the instructions above ask for one/.test(T.NO_INFO), 'off: only the story')
ok(T.withInfo(BOX, PROSE) === `\`\`\`INFO\n${BOX}\n\`\`\`\n\n${PROSE}` && T.splitInfo(T.withInfo(BOX, PROSE)).info === BOX, 'a past box read back as it was written')
ok(T.turnAt([{ type: 'start' }, { type: 'do' }, { type: 'continue' }, { type: 'do' }, { type: 'continue' }]) === 2, 'the turn count')

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
