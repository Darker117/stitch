// The living world (src/shared/story-direction.ts): the director's request and its lenient reader (other keys, the
// player never in the cast, empties dropped), the narrator's private notes (the others' wants and next moves, scene-first,
// the story's own rules), scene changes read from the player's action, and the tidy pass (leaked notes, a closing
// "What do you do?", options, out-of-story remarks, copied paragraphs — never a quoted question, never a status box,
// never what the story's own rules ask for). Also Hindsight's dropStale: answers that stood on dropped facts go stale.
// Run: node scripts/test-story-direction.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'sdir-'))
await build({
  stdin: { contents: "export * as D from './src/shared/story-direction.ts'\nexport * as H from './src/shared/hindsight.ts'", resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'd.mjs'),
  logLevel: 'error'
})
const { D, H } = await import(pathToFileURL(join(dir, 'd.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what, extra = '') => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what} ${extra}`)
  }
}

console.log('the director’s request')
{
  const r = D.directionRequest({
    passage: 'Mira slams the ledger shut. "You were never here," she says, and nods at the back door.',
    action: '> You ask Mira about the missing shipment.',
    recent: 'The tavern is loud tonight.',
    player: 'Ren',
    people: ['Mira: the innkeeper, owes the guild money', 'Bren: a dockhand'],
    premise: 'A smuggling port on the edge of the empire.',
    previous: { sig: 'x', cast: [{ name: 'Mira', wants: 'to keep the guild off her back', next: 'hide the ledger' }], pressure: 'the guild collector arrives', at: 1 }
  })
  ok(r.system.includes('never write the story') || r.system.includes('You never write the story'), 'it never writes the story itself')
  ok(r.prompt.includes('## The newest passage') && r.prompt.includes('slams the ledger'), 'the passage is there')
  ok(r.prompt.includes('Mira: wants to keep the guild off her back; was about to hide the ledger'), 'what the others wanted last time carries on')
  ok(r.prompt.includes('never list them in cast') && r.prompt.includes('Ren'), 'the player is named and kept out of the cast')
  ok(Array.isArray(r.schema.required) && r.schema.required.includes('cast'), 'a schema for constrained decoding')
}

console.log('suggested replies')
{
  const base = { passage: 'Mira slams the ledger shut. "You were never here," she says.', action: '> You ask Mira about the shipment.', player: 'Ren', premise: 'A smuggling port.' }
  const off = D.directionRequest(base)
  ok(!off.schema.properties.replies && !off.system.includes('replies:'), 'not asked for when off (the living world’s read as before)')
  const on = D.directionRequest(base, { replies: true })
  ok(on.schema.properties.replies?.maxItems === 3 && on.schema.required.includes('replies') && on.system.includes('- replies: up to 3') && on.prompt.includes('"replies"'), 'asked for with the living world’s read')
  ok(on.system.indexOf('- replies:') < on.system.indexOf('- Only what the story gives'), 'the rule sits with the others')
  const light = D.directionRequest(base, { world: false, replies: true })
  ok(Object.keys(light.schema.properties).join() === 'replies' && light.system.startsWith('You suggest replies') && !light.prompt.includes('## Its people'), 'a light request for the replies alone (the living world off)')
  const r = D.readReplies(['1. Ask Mira who hired her', { text: '"I was never here. Got it."' }, '- ask mira who hired her', 'none', 'Slip out the back door', 'Fourth one'])
  ok(r.length === 3 && r[0] === 'Ask Mira who hired her' && r[1] === '"I was never here. Got it."' && r[2] === 'Slip out the back door', `read leniently: numbering gone, repeats and “none” dropped, three at most (${JSON.stringify(r)})`)
  const d = D.readDirection({ cast: [{ name: 'Mira', wants: 'you gone', next: 'shove your coat at you' }], pressure: 'the collector comes', place: 'the tavern', nextScene: false, replies: ['Ask about the collector'] }, 'sig', 1, 'Ren')
  ok(d.replies?.join() === 'Ask about the collector' && !d.light, 'they ride on the living world’s read')
  const l = D.readDirection({ replies: ['Leave'] }, 'sig', 1, 'Ren', { light: true })
  ok(l?.light && l.cast.length === 0 && l.replies[0] === 'Leave', 'a light read is replies only')
  ok(D.readDirection({ replies: [] }, 'sig', 1, 'Ren', { light: true }) === null, 'a light read with none back is nothing')
  ok(D.directionNote({ direction: l, player: 'Ren' }).includes('Leave') === false, 'replies never reach the narrator')
}

console.log('reading the director leniently')
{
  const d = D.readDirection(
    {
      characters: [
        { name: 'Mira', want: 'you gone before the collector comes', mood: 'scared, curt', action: 'shoves your coat at you' },
        { name: 'You', wants: 'answers', next: 'ask again' },
        { name: 'Ren', wants: 'the truth', next: 'push' },
        { name: 'Bren', wants: 'none', next: '' },
        { who: 'The collector', goal: 'his money', plan: 'kick in the front door', away: 'yes' },
        { name: 'Mira', wants: 'dup', next: 'dup' }
      ],
      ifWaits: 'the collector’s men block the street',
      location: 'The Gilded Stag, back room',
      newScene: 'no',
      threads: ['the missing shipment', 'none', 'Mira’s debt', 'x', 'y']
    },
    'sig1',
    5,
    'Ren'
  )
  ok(!!d, 'read')
  ok(d.cast.length === 3, 'the player (as “You” and by name) and a duplicate are left out', JSON.stringify(d.cast.map((c) => c.name)))
  ok(d.cast[0].wants.startsWith('you gone') && d.cast[0].feels === 'scared, curt' && d.cast[0].next.startsWith('shoves'), 'other keys read (want / mood / action)')
  ok(d.cast.some((c) => c.name === 'The collector' && c.offstage), 'someone away, doing something that will reach the player')
  ok(d.pressure?.startsWith('the collector') && d.place === 'The Gilded Stag, back room' && !d.nextScene, 'pressure, place, no new scene')
  ok(d.threads.length === 3 && !d.threads.includes('none'), 'up to three threads, empties dropped')
  ok(D.readDirection('nonsense', 's', 1) === null && D.readDirection({ cast: [] }, 's', 1) === null, 'nothing usable = null')
}

console.log('the narrator’s private notes')
{
  const dir = { sig: 's', cast: [{ name: 'Mira', wants: 'you gone', feels: 'scared', next: 'shoves your coat at you' }], pressure: 'the collector arrives', threads: ['the shipment'], at: 1 }
  const note = D.directionNote({ direction: dir, newScene: true, rules: '- Write in present tense.\n- Keep it gritty.', player: 'Ren' })
  ok(note.startsWith('[Private notes for this passage') && note.endsWith(']'), 'one bracketed block, marked private')
  ok(note.includes('Mira — wants you gone; feels scared. On their own next: shoves your coat at you'), 'each one’s wants and next move')
  ok(note.includes('If the player waits: the collector arrives') && note.includes('Open threads: the shipment.'), 'pressure and threads')
  ok(/opens a new scene: begin with the place/.test(note), 'scene-first when a new scene opens')
  ok(note.includes("Play out Ren's turn as written, but never give them new words"), 'never for the player')
  ok(D.directionNote({ direction: dir, player: 'Ren', playOut: false }).includes('Never act, speak, think or decide for Ren.'), 'Play out my turn off: never act for them')
  ok(note.includes("This story's own rules come first:\n- Write in present tense."), 'short rules restated word for word')
  const long = D.directionNote({ rules: 'x'.repeat(900) })
  ok(long.includes('in the system prompt) come first') && !long.includes('xxxx'), 'long rules pointed at, not copied')
  ok(D.directionNote({}) === '', 'nothing to say = nothing')
}

console.log('scene changes from the player’s action')
{
  ok(D.movesScene('I head to the docks to find Bren.'), 'heading somewhere')
  ok(D.movesScene('We walk into the cathedral'), 'walking into a place')
  ok(D.movesScene('The next morning, I go back to the market.'), 'a jump ahead in time')
  ok(D.movesScene('Skip ahead to the trial'), 'skip ahead')
  ok(!D.movesScene('I ask Mira what she knows.'), 'talking is not moving')
  ok(!D.movesScene('I walk around the table'), 'moving within the room is not a new scene')
  ok(!D.movesScene(''), 'nothing')
}

console.log('the tidy pass')
{
  const t1 = D.tidyPassage('Rain hammers the window. Mira waits, arms crossed, for an answer.\n\nWhat do you do?')
  ok(t1 === 'Rain hammers the window. Mira waits, arms crossed, for an answer.', 'a closing “What do you do?” goes', JSON.stringify(t1))
  const t2 = D.tidyPassage('Mira pushes the ledger across. "Do you want the truth, or a story?"')
  ok(t2.endsWith('a story?"'), 'a character’s quoted question stays', JSON.stringify(t2))
  const t3 = D.tidyPassage('The door bangs open.\n\nYou could:\n1. Run for the back door\n2. Hide behind the bar\n3. Draw your knife')
  ok(t3 === 'The door bangs open.', 'a list of options at the end goes', JSON.stringify(t3))
  const t4 = D.tidyPassage('The door bangs open.\n\n1. Run\n2. Hide', { rules: D.tidyRules('End every reply with numbered options.') })
  ok(t4.includes('1. Run'), 'options stay when the story asks for them')
  const t5 = D.tidyPassage('[Private notes for this passage — never mention them]\nMira scowls.\n(OOC: I hope this works for you!)\nOthers this beat:\nShe turns away.')
  ok(t5 === 'Mira scowls.\nShe turns away.', 'leaked notes and out-of-story remarks go', JSON.stringify(t5))
  const box = '```\nDay 3 · Dusk · The docks\nHP 9/10\n```'
  const t6 = D.tidyPassage(`${box}\n\nThe tide is out. What do you do?`)
  ok(t6.startsWith(box) && !t6.includes('What do you do'), 'a status box stays as written', JSON.stringify(t6))
  const prev = 'The lantern gutters and dies, leaving only the smell of oil and the creak of the hull around you.'
  const t7 = D.tidyPassage(`${prev}\n\nA hand closes on your shoulder in the dark.`, { previous: `Earlier text.\n\n${prev}` })
  ok(t7 === 'A hand closes on your shoulder in the dark.', 'a paragraph copied from the passage before goes', JSON.stringify(t7))
  const t8 = D.tidyPassage('## Scene 2\nThe market is loud.')
  ok(t8 === 'The market is loud.', 'headings go')
  ok(D.tidyPassage('## Chapter 2\nThe market is loud.', { rules: D.tidyRules('Start each reply with a chapter title as a markdown heading.') }).startsWith('## Chapter 2'), 'headings stay when the story asks for them')
  ok(D.tidyPassage('What do you do?') === 'What do you do?', 'never strips a passage down to nothing')
}

console.log('memory: answers that stood on dropped facts go stale')
{
  const bank = {
    id: 'a',
    version: 1,
    disposition: { skepticism: 3, literalism: 3, empathy: 3 },
    facts: [
      { id: 'f1', text: 'Bren died in the alley.', actionId: 'p1', turn: 3, at: 10, entities: [], kind: 'event', type: 'world' },
      { id: 'f2', text: 'Mira owes the guild.', actionId: 'p0', turn: 1, at: 5, entities: [], kind: 'state', type: 'world' }
    ],
    entities: [],
    observations: [],
    models: [
      { id: 'now', question: 'Where do things stand?', answer: 'Bren lies dead in the alley.', builtin: 'now', sources: ['f1'], history: [], refreshedAt: 1, seen: 10 },
      { id: 'goal', question: 'Goal?', answer: 'Pay the debt.', builtin: 'goal', sources: ['f2'], history: [], refreshedAt: 1, seen: 10 },
      { id: 'mine', question: 'Mine', answer: 'My note.', sources: ['f1'], history: [], refreshedAt: 1, seen: 10, byUser: true }
    ],
    retained: { p0: H.passageSig({ id: 'p0', text: 'zero' }), p1: H.passageSig({ id: 'p1', text: 'one' }) },
    pending: [],
    createdAt: 1,
    updatedAt: 1
  }
  // The passage Bren died in was retried: its words changed.
  const after = H.dropStale(bank, [{ id: 'p0', text: 'zero' }, { id: 'p1', text: 'one, retried' }])
  const now = after.models.find((m) => m.id === 'now')
  ok(!after.facts.some((f) => f.id === 'f1') && after.facts.some((f) => f.id === 'f2'), 'the retried passage’s fact goes')
  ok(now.stale && now.seen === 0 && !now.sources.includes('f1'), 'the answer that stood on it is stale and due')
  ok(!after.models.find((m) => m.id === 'goal').stale, 'an answer on other facts holds')
  ok(!after.models.find((m) => m.id === 'mine').stale, 'the user’s own answer is never touched')
  const ctx = H.memoryContext(after, { text: 'alley', now: 5 }, 2000)
  ok(!ctx.sections.some((s) => s.body.includes('Bren lies dead')), 'a stale answer stays out of the context', JSON.stringify(ctx.sections))
  ok(ctx.sections.some((s) => s.body.includes('Pay the debt')), 'the rest still goes in')
  const fixed = H.applyModel(after, 'now', 'Bren is alive and hiding.', ['f2'], 20)
  ok(!fixed.models.find((m) => m.id === 'now').stale, 'rewriting it clears stale')
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
