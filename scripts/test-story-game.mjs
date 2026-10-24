// Story games (src/shared/story-game.ts): the tracker's request and its lenient reader (numbers held to their step and
// range, lists from add / remove, flags from words, events matched and kept, new ones the story sets up, endings only
// when due), the narrator's sections (levels as instructions, events due by turn), slash commands, setup with AI.
// Run: node scripts/test-story-game.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'sgame-'))
await build({ entryPoints: [join(root, 'src/shared/story-game.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'g.mjs'), logLevel: 'error' })
const G = await import(pathToFileURL(join(dir, 'g.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
let n = 0
const id = () => `id${++n}`

const game = {
  enabled: true,
  title: 'INFO',
  vars: [
    { id: 'date', name: 'Date', kind: 'text', start: '05/07/2323' },
    { id: 'loc', name: 'Location', kind: 'text', start: 'Apex Tower Sky-Pad, Eden City' },
    { id: 'trust', name: 'Trust (Nina)', kind: 'number', min: 0, max: 100, start: 40, levels: [
      { id: 'l1', name: 'Wary', min: 0, max: 39, prompt: 'Nina keeps her distance and answers in short sentences.' },
      { id: 'l2', name: 'Warm', min: 40, max: 79, prompt: 'Nina teases the player and seeks them out.' },
      { id: 'l3', name: 'Devoted', min: 80, max: 100, prompt: 'Nina would risk anything for the player.' }
    ] },
    { id: 'key', name: 'Has the vault key', kind: 'flag' },
    { id: 'inv', name: 'Inventory', kind: 'list', start: ['phone', '30 credits'] }
  ],
  events: [
    { id: 'gala', name: 'The Founders’ Gala', when: 'turn 12', what: 'Every hero in Eden City gathers at the Apex Tower ballroom.' },
    { id: 'raid', name: 'Villain raid', when: 'Day 9 at night', what: 'Nocturne’s syndicate hits the central bank.' }
  ],
  endings: [
    { id: 'throne', name: 'King of Eden', conditions: 'The player rules the city openly.', minTurn: 10 },
    { id: 'quiet', name: 'A Quiet Life', conditions: 'The player gives up being a hero and leaves the city with Nina.', minTurn: 15 }
  ],
  commands: []
}

console.log('\nvalues and levels')
const v0 = G.valuesOf(game)
ok(v0.trust === 40 && v0.key === false && v0.inv.length === 2 && v0.date === '05/07/2323', 'start values fill in before any turn')
ok(G.levelOf(game.vars[2], 40)?.name === 'Warm' && G.levelOf(game.vars[2], 85)?.name === 'Devoted', 'a number in a range is at that level')
ok(G.coerce(game.vars[2], '250') === 100 && G.coerce(game.vars[3], 'yes, she has it') === true, 'values are coerced and clamped')
ok(G.turnAt([{ type: 'start' }, { type: 'do' }, { type: 'continue' }, { type: 'say' }, { type: 'continue' }]) === 2, 'turns count the passages after the opening')

console.log('\nthe tracker')
const req = G.trackerRequest({ game, turn: 3, action: '> You hand Nina the vault key.', passage: 'Nina takes the key, smiling. "I owe you big time," she says, and the sun sets over the towers.', endings: [] })
ok(/Trust \(Nina\) \(number 0\.\.100, ±10 a turn at most\): 40 \/ 100/.test(req.prompt), 'the request states each value with its kind and step')
ok(req.schema.properties.vars.properties['Trust (Nina)'].properties.change.type === 'integer', 'numbers are asked as a change')
ok(!req.schema.properties.ending, 'no endings asked for when none are due')
const read = G.readTracker(
  { vars: { 'Trust (Nina)': { change: 25, why: 'a big favour' }, 'has the vault key': 'no', Inventory: { add: ['Nina’s number'], remove: ['30 credits'] }, Date: '05/07/2323', Location: 'Nina’s apartment' }, events: [] },
  game,
  undefined,
  3,
  req,
  [],
  id
)
ok(read.vars.trust === 50, 'a change is held to the step (+25 → +10)')
ok(read.vars.key === false && read.vars.loc === 'Nina’s apartment', 'flags and text read')
ok(read.vars.inv.join('|') === 'phone|Nina’s number', 'lists take adds and removes')
ok(read.changes.some((c) => c.id === 'trust' && c.why === 'a big favour') && !read.changes.some((c) => c.id === 'date'), 'changes say why, unchanged values aren’t changes')
const read2 = G.readTracker({ vars: { trust: '+3', 'Trust (Nina)': 47 } }, game, { vars: { trust: 50 }, sig: 'x', at: 0 }, 4, req, [], id)
ok(read2.vars.trust === 47, 'a whole number is read too, within its step')
const loose = G.readTracker({ state: { location: 'the roof' } }, game, undefined, 4, req, [], id)
ok(loose.vars.loc === 'the roof' && loose.vars.trust === 40, 'other shapes and names still land; the rest keeps its value')

console.log('\nevents')
let ev = G.eventsNow(game, undefined, 5)
ok(ev.length === 2 && ev.every((e) => e.state === 'upcoming' && e.planned), 'planned events start upcoming')
ev = G.eventsNow(game, undefined, 12)
ok(ev.find((e) => e.id === 'gala').state === 'due' && ev.find((e) => e.id === 'raid').state === 'upcoming', '"turn 12" is due from turn 12 on; dates are the tracker’s')
const ctx = G.gameContext({ game, state: { vars: { trust: 85 }, sig: 's', at: 0 }, turn: 12 })
const ctxText = ctx.map((s) => `## ${s.title}\n${s.body}`).join('\n')
ok(/Trust \(Nina\): 85 \/ 100 \(Devoted\)/.test(ctxText) && /Nina would risk anything/.test(ctxText), 'the narrator gets the values and the level’s instruction')
ok(/DUE NOW — weave it into this passage.*The Founders’ Gala/.test(ctxText), 'a due event is handed to the narrator to weave in')
ok(/never write a status box/.test(ctxText), 'the narrator is told not to write the box itself')
const evRead = G.readTracker(
  { events: [{ name: 'the founders gala', state: 'active' }, { name: 'Dinner with Nina', state: 'upcoming', when: 'tomorrow at 8pm' }, { name: 'Villain raid', state: 'nonsense' }] },
  game,
  undefined,
  12,
  req,
  [],
  id
)
ok(evRead.events.find((e) => e.id === 'gala').state === 'active', 'an event is matched by its name loosely')
ok(evRead.events.some((e) => e.name === 'Dinner with Nina' && e.state === 'upcoming' && e.when === 'tomorrow at 8pm' && !e.planned), 'a new event the story sets up is kept')
ok(evRead.events.find((e) => e.id === 'raid').state === 'upcoming', 'an unreadable state keeps what it was')
const after = G.readTracker({ events: [{ name: 'The Founders’ Gala', state: 'upcoming' }] }, game, { vars: {}, events: [{ id: 'gala', name: 'The Founders’ Gala', state: 'done', planned: true, since: 13 }], sig: 's', at: 0 }, 14, req, [], id)
ok(after.events.find((e) => e.id === 'gala').state === 'done', 'over is over: a done event doesn’t come back')
const noStory = G.readTracker({ events: [{ name: 'Something new', state: 'upcoming' }] }, { ...game, storyEvents: false }, undefined, 3, req, [], id)
ok(!noStory.events.some((e) => e.name === 'Something new'), 'with the story’s own events off, only planned ones are kept')

console.log('\nendings')
ok(G.endingsDue(game, 9).length === 0 && G.endingsDue(game, 10).map((e) => e.id).join() === 'throne', 'checked from the minimum turn')
ok(G.endingsDue(game, 12).length === 0 && G.endingsDue(game, 15).map((e) => e.id).join() === 'throne,quiet', 'then every 5 turns')
ok(G.endingsDue(game, 15, ['throne']).map((e) => e.id).join() === 'quiet', 'a reached ending isn’t checked again')
const endReq = G.trackerRequest({ game, turn: 15, passage: 'x', endings: G.endingsDue(game, 15) })
ok(endReq.schema.properties.ending.enum.join() === 'none,throne,quiet', 'due endings are an enum with none')
ok(G.readTracker({ ending: 'quiet' }, game, undefined, 15, endReq, G.endingsDue(game, 15), id).ending === 'quiet', 'a met ending is read')
ok(G.readTracker({ ending: 'throne' }, game, undefined, 15, endReq, [], id).ending === undefined, 'an ending not being checked is never reached')
ok(G.topNumbers(game, { trust: 85 })[0].name === 'Trust (Nina)', 'the ending card’s top numbers')

console.log('\nslash commands')
const cmds = G.commandsFor([{ id: 'c1', name: '/Recap', description: 'mine', prompt: 'Story recap', aside: true }], [])
ok(cmds.filter((c) => c.name === 'recap').length === 1 && cmds.find((c) => c.name === 'recap').id === 'c1', 'a story’s own command wins over a built-in of the same name')
const p = G.parseSlash('/inner Nina', cmds)
ok(p?.command.name === 'inner' && p.input === 'Nina', 'a typed command is found with what follows it')
ok(G.parseSlash('/nope x', cmds) === undefined && G.parseSlash('just text', cmds) === undefined, 'anything else isn’t a command')
const inner = G.BUILTIN_COMMANDS.find((c) => c.name === 'inner')
ok(/inner thoughts of Nina right now/.test(G.commandInstruction(inner.prompt, 'Nina', true)), 'what’s typed fills {{input}}')
ok(/inner thoughts of the character closest to \{\{user\}\} in the scene/.test(G.commandInstruction(inner.prompt, '', true)), 'nothing typed: the fallback after the bar')
ok(/^\[Out of the story/.test(G.commandInstruction('Recap.', '', true)) && /^\[The player asks for this next/.test(G.commandInstruction('Skip ahead.', '', false)), 'asides and story commands read differently')
ok(/\(The player adds: make it rain\)/.test(G.commandInstruction('A twist.', 'make it rain', false)), 'a prompt without {{input}} gets what was typed added')

console.log('\nsetup with AI and the box')
const setup = G.readSetup({ vars: [{ name: 'Date', kind: 'text', start: 'Day 1' }, { name: 'Bond', kind: 'number', min: 0, max: 100, start: '20', levels: [{ name: 'Cold', min: 0, max: 49, prompt: 'distant' }] }, { name: '', kind: 'text' }, { name: 'Odd', kind: 'weird' }], events: [{ name: 'Storm', what: 'A storm hits.' }, { name: 'No what' }], endings: [{ name: 'End', conditions: 'It ends.', minTurn: 20 }] }, id)
ok(setup.vars.length === 3 && setup.vars[1].start === 20 && setup.vars[1].levels.length === 1 && setup.vars[2].kind === 'text', 'the proposal is read leniently')
ok(setup.events.length === 1 && setup.endings[0].minTurn === 20, 'incomplete events are dropped')
const box = G.boxText(game, G.valuesOf(game), 21)
ok(/^TURN: 21 \| DATE: 05\/07\/2323 \| LOCATION: Apex Tower/.test(box) && /Trust \(Nina\): 40 \/ 100/.test(box), box.split('\n')[0])
ok(G.gameOn(game) && !G.gameOn({ ...game, enabled: false }) && !G.gameOn(G.emptyGame()), 'a game runs only when on and set up')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
