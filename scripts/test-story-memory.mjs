// Unit checks for a story's memory (src/renderer/src/features/stories/engine/memory.ts) and how the context reads it
// (context.ts buildContext), plus the narrator's instructions (defaults.ts narratorInstructions): scenes go stale when
// their passages change (retry, edit, undo), which stretch is remembered next, reading the model's answer leniently,
// splitting a stretch between scenes, putting an answer in (status / people / goal only from the newest stretch, the
// user's words kept, older short-term scenes moving to long-term), what a turn's context takes within its budget, and
// the writing guide with the story's own instructions (older stories' copied default text swapped for the guide).
// Pure — the document store is stubbed. Run: node scripts/test-story-memory.mjs
import { build } from 'esbuild'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const renderer = join(root, 'src/renderer/src')
const engine = join(renderer, 'features/stories/engine')
const dir = mkdtempSync(join(tmpdir(), 'story-memory-'))
const out = join(dir, 'memory.mjs')

const STUBS = {
  '@/stores/db': `
    export const db = { get: () => undefined, all: () => [], async put() {}, async patch() {}, async update() {}, async remove() {} }
    export async function loadCollection() {}`,
  '@/stores/settings': `
    const state = { settings: null }
    export const useSettings = Object.assign(() => state, { getState: () => state, setState: (p) => Object.assign(state, p) })`
}

function resolveTs(base) {
  for (const p of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (existsSync(p) && statSync(p).isFile()) return p
  return base
}

await build({
  stdin: {
    contents: `export * from './memory'\nexport { buildContext } from './context'\nexport { thoughtsIn } from './text'\nexport { defaultSettings, emptyPlot, narratorInstructions, ownInstructions, WRITING_GUIDE, INSTRUCTION_PRESETS } from './defaults'`,
    resolveDir: engine,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  plugins: [
    {
      name: 'stitch',
      setup(b) {
        b.onResolve({ filter: /^@\// }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : { path: resolveTs(join(renderer, a.path.slice(2))) }))
        b.onResolve({ filter: /^@shared\// }, (a) => ({ path: resolveTs(join(root, 'src/shared', a.path.slice(8))) }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
      }
    }
  ]
})
const t = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}
const j = (v) => JSON.stringify(v)

// A story: an opening, then turns of player action + AI passage, each passage ~520 characters.
const prose = (n) => `Passage ${n}. ${'Rain ticks against the dorm window while Emma sorts the posters into piles and argues about where the string lights should go. '.repeat(4)}`
function story(turns) {
  const acts = [{ id: 'a0', type: 'start', text: prose(0), createdAt: 0 }]
  for (let k = 1; k <= turns; k++) {
    acts.push({ id: `p${k}`, type: 'do', text: `hang the lights over the desk (${k})`, createdAt: k })
    acts.push({ id: `a${k}`, type: 'continue', text: prose(k), createdAt: k })
  }
  return acts
}
let n = 0
const newId = () => `id${++n}`
const scene = (from, upTo, actions, extra = {}) => ({ id: newId(), title: `S${from}`, text: `What happened in ${from}-${upTo}.`, from, upTo, sig: t.actionsSig(actions, from, upTo), tier: 'short', createdAt: from, updatedAt: from, ...extra })

console.log('stale scenes')
{
  const acts = story(6)
  const s = scene(0, 5, acts)
  check('a scene matches its passages', !t.isStale(s, acts))
  const edited = acts.map((a, i) => (i === 5 ? { ...a, text: `${a.text} And then the lights fall.` } : a))
  check('an edit (or a retry keeping the id) makes it stale', t.isStale(s, edited))
  check('an undo past it makes it stale', t.isStale(s, acts.slice(0, 4)))
  check('a picture between passages changes nothing', !t.isStale(s, acts.map((a, i) => (i === 2 ? a : a)).concat([{ id: 'see', type: 'see', text: '', createdAt: 9 }])))
  check('the user’s own scene never goes stale', !t.isStale({ ...s, manual: true, sig: '' }, acts.slice(0, 2)) && !t.isStale({ ...s, byUser: true }, edited))
  const m = { scenes: [s], relationships: [], status: { text: 'They are decorating.', from: 0, upTo: 5, sig: s.sig, updatedAt: 0 } }
  check('the status is current while its passages are', t.statusLive(m, acts) && !t.statusLive(m, edited))
  check('a status the user wrote stays current', t.statusLive({ ...m, status: { ...m.status, byUser: true } }, edited))
}

console.log('the next stretch to remember')
{
  const acts = story(2) // 5 actions, ~1.1k characters of passages
  check('a short story still in the context waits', t.nextChunk(acts, [], 0) === null)
  check('…but passages that left the context are remembered at once', j(t.nextChunk(acts, [], 1)) === j({ from: 0, upTo: 0 }))
  const long = story(10) // 21 actions
  const c = t.nextChunk(long, [], 0)
  check('enough passages make a stretch', !!c && c.from === 0, j(c))
  check('the newest LAG actions wait', !!c && c.upTo <= long.length - 1 - t.LAG, j(c))
  const after = t.nextChunk(long, [scene(c.from, c.upTo, long)], 0)
  check('the next one starts after the remembered scene', !after || after.from === c.upTo + 1, j(after))
  const gap = t.nextChunk(long, [scene(0, 3, long), scene(6, 12, long)], 0)
  check('a gap before remembered scenes is filled however short', j(gap) === j({ from: 4, upTo: 5 }), j(gap))
  check('a stretch ends on a passage of the story, not the player’s move', !!c && long[c.upTo].type === 'continue', j(c))
  const all = t.nextChunk(long, [], Infinity)
  check('a stretch never takes more than MAX_ACTIONS passages', !!all && all.upTo - all.from + 1 <= 16, j(all))
  check('unremembered counts passages, not the newest LAG', t.unremembered(long, []) === long.length - t.LAG)
  check('…and not what scenes cover', t.unremembered(long, [scene(0, 9, long)]) === long.length - t.LAG - 10)
}

console.log('reading the model’s answer')
{
  const a = t.readAnswer({ scenes: [{ title: 'Room Setup', when: 'Sun 10:07', passages: '1-4', summary: 'Nyx and Emma decorate the dorm room with posters and string lights.' }], status: 'They are in the room together, closer than before.', people: [{ name: 'Emma (Girlfriend)', role: 'Girlfriend', about: 'Nyx’s girlfriend, fierce and protective.' }], goal: 'Build a real relationship with Emma.' })
  check('scenes, status, people and goal', a && a.scenes.length === 1 && a.scenes[0].first === 1 && a.scenes[0].last === 4 && a.status && a.goal && a.people[0].name === 'Emma', j(a))
  check('a lone summary becomes one scene', t.readAnswer({ summary: 'Emma shows Nyx around the campus and they get coffee.' })?.scenes.length === 1)
  check('renamed keys are read', t.readAnswer({ memories: [{ name: 'Shopping', text: 'They buy posters and lights at the store downtown.', range: [3, 5] }], relationships: [{ name: 'Jen', relation: 'Roommate', description: 'Emma’s curious roommate.' }] })?.people[0]?.role === 'Roommate')
  check('"unchanged" goals and empty whens are dropped', (() => {
    const r = t.readAnswer({ scenes: [{ title: 'x', when: 'unknown', summary: 'Something happens at length in the hall.' }], goal: 'unchanged' })
    return r && r.goal === undefined && r.scenes[0].when === undefined
  })())
  check('nothing usable is null', t.readAnswer({ scenes: [] }) === null && t.readAnswer('no') === null && t.readAnswer({ scenes: [{ summary: 'short' }] }) === null)
  check('at most three scenes', t.readAnswer({ scenes: Array.from({ length: 5 }, (_, i) => ({ summary: `Scene number ${i} happens with plenty of words in it.` })) }).scenes.length === 3)
}

console.log('splitting a stretch between scenes')
{
  const acts = story(5)
  const ps = t.passagesOf(acts, 0, 8)
  const two = t.sceneRanges([{ first: 1 }, { first: 5 }], ps, 0, 8)
  check('the model’s split is kept', j(two) === j([{ from: 0, upTo: 3 }, { from: 4, upTo: 8 }]), j(two))
  const even = t.sceneRanges([{}, {}, {}], ps, 0, 8)
  check('no split given = even, contiguous, every passage once', even[0].from === 0 && even[2].upTo === 8 && even[1].from === even[0].upTo + 1 && even[2].from === even[1].upTo + 1, j(even))
  const silly = t.sceneRanges([{ first: 1 }, { first: 1 }, { first: 99 }], ps, 0, 8)
  check('nonsense splits still cover each passage once', silly[0].from === 0 && silly[2].upTo === 8 && silly.every((r, i) => i === 0 || r.from === silly[i - 1].upTo + 1) && silly.every((r) => r.upTo >= r.from), j(silly))
}

console.log('putting an answer in')
{
  const acts = story(12)
  const chunk = { from: 0, upTo: 6 }
  const sig = t.actionsSig(acts, 0, 6)
  const ps = t.passagesOf(acts, 0, 6)
  const answer = { scenes: [{ title: 'Room Setup', text: 'They set up the room together.' }], status: 'In the room.', people: [{ name: 'Emma', role: 'Neighbour', text: 'Lives next door.' }], goal: 'Settle in.' }
  const m1 = t.withWritten({ scenes: [], relationships: [] }, acts, chunk, sig, answer, ps, 1, newId)
  check('the scene covers the stretch', m1.scenes.length === 1 && m1.scenes[0].from === 0 && m1.scenes[0].upTo === 6 && m1.scenes[0].tier === 'short')
  check('the newest stretch sets status, people and goal', m1.status?.text === 'In the room.' && m1.relationships[0]?.role === 'Neighbour' && m1.goal?.text === 'Settle in.')
  const changed = acts.map((a, i) => (i === 3 ? { ...a, text: 'something else entirely' } : a))
  check('passages that changed while it was written: nothing goes in', t.withWritten(m1, changed, chunk, sig, answer, ps, 2, newId) === null)
  // A gap filled in the middle: scenes only.
  const later = { ...m1, scenes: [...m1.scenes, scene(9, 14, acts)] }
  const gap = t.withWritten(later, acts, { from: 7, upTo: 8 }, t.actionsSig(acts, 7, 8), { scenes: [{ title: 'Gap', text: 'Something in between happens.' }], status: 'Older state.', people: [{ name: 'Mina', role: 'Classmate', text: 'New.' }], goal: 'Older goal.' }, t.passagesOf(acts, 7, 8), 3, newId)
  check('a gap in the middle adds its scene only', gap.scenes.length === 3 && gap.status.text === 'In the room.' && gap.goal.text === 'Settle in.' && gap.relationships.length === 1, j({ st: gap.status, g: gap.goal, r: gap.relationships }))
  check('scenes stay in story order', gap.scenes.map((s) => s.from).join() === '0,7,9')
  // The user's words stay.
  const mine = { ...m1, relationships: [{ ...m1.relationships[0], role: 'Girlfriend', byUser: true }], goal: { text: 'My goal.', updatedAt: 0, byUser: true } }
  const m2 = t.withWritten(mine, acts, { from: 7, upTo: 12 }, t.actionsSig(acts, 7, 12), { scenes: [{ title: 'Next', text: 'They go shopping for decorations.' }], people: [{ name: 'emma clarke', role: 'Neighbour', text: 'Changed.' }, { name: 'Jen', role: 'Roommate', text: 'Emma’s roommate.' }], goal: 'A model goal.' }, t.passagesOf(acts, 7, 12), 4, newId)
  check('the user’s person and goal are kept, new people added', m2.relationships[0].role === 'Girlfriend' && m2.relationships.length === 2 && m2.goal.text === 'My goal.', j(m2.relationships))
  // Promotion.
  let m = { scenes: [], relationships: [] }
  const big = story(40)
  for (let k = 0; k < 6; k++) {
    const c = { from: k * 6, upTo: k * 6 + 5 }
    m = t.withWritten(m, big, c, t.actionsSig(big, c.from, c.upTo), { scenes: [{ title: `Scene ${k}`, text: `Scene ${k} happens in full detail.` }], people: [] }, t.passagesOf(big, c.from, c.upTo), k, newId)
  }
  check(`the newest ${t.SHORT_KEEP} stay short-term, older ones move to long-term`, m.scenes.filter((s) => s.tier === 'short').map((s) => s.title).join() === 'Scene 2,Scene 3,Scene 4,Scene 5' && m.scenes.filter((s) => s.tier === 'long').length === 2, j(m.scenes.map((s) => [s.title, s.tier])))
  const stale = big.slice(0, 20)
  const m3 = t.withWritten(m, stale, { from: 18, upTo: 19 }, t.actionsSig(stale, 18, 19), { scenes: [{ title: 'Again', text: 'The scene written again after an undo.' }], people: [] }, t.passagesOf(stale, 18, 19), 9, newId)
  check('stale scenes are dropped when the next answer goes in', !m3.scenes.some((s) => s.upTo >= 20), j(m3.scenes.map((s) => [s.from, s.upTo])))
}

console.log('what a turn’s context takes')
{
  const acts = story(40)
  let m = { scenes: [], relationships: [{ id: 'r1', name: 'Emma', role: 'Girlfriend', text: 'Nyx’s girlfriend.', updatedAt: 0 }, { id: 'r2', name: 'Jen', role: 'Roommate', text: 'Emma’s roommate.', updatedAt: 0 }], goal: { text: 'Build a real relationship with Emma.', updatedAt: 0 } }
  for (let k = 0; k < 10; k++) {
    const c = { from: k * 6, upTo: k * 6 + 5 }
    m = t.withWritten(m, acts, c, t.actionsSig(acts, c.from, c.upTo), { scenes: [{ title: k === 2 ? 'The Track' : `Scene ${k}`, text: k === 2 ? 'Nyx plays Emma the unfinished piano track he wrote after they met.' : `Scene ${k} happens.` }], status: `Status after ${k}.`, people: [] }, t.passagesOf(acts, c.from, c.upTo), k, newId)
  }
  const pick = t.memoryPick(m, acts, 48, 10000, 'Emma asks about the piano track again.')
  check('scenes before the window only', pick.scenes.every((s) => s.from < 48) && !pick.scenes.some((s) => s.from >= 48))
  check('status, goal and people come along', pick.status === 'Status after 9.' && pick.goal.includes('Emma') && pick.people.includes('Emma (Girlfriend)'))
  check('in story order', pick.scenes.map((s) => s.from).join() === [...pick.scenes].sort((a, b) => a.from - b.from).map((s) => s.from).join())
  const tight = t.memoryPick(m, acts, 60, 120, 'Emma asks about the piano track again.')
  check('a tight budget is kept', tight.tokens <= 120, String(tight.tokens))
  check('…short-term first, then the long-term scene the passages bring up', (() => {
    const mid = t.memoryPick(m, acts, 60, 260, 'Emma asks Nyx about the piano track he played her.')
    return mid.scenes.some((s) => s.tier === 'short') && mid.tokens <= 260
  })())
  const relevant = t.memoryPick(m, acts, 60, 400, 'Emma asks Nyx about the unfinished piano track he played her.')
  check('a relevant older scene gets in before unrelated older ones', relevant.scenes.some((s) => s.title === 'The Track'), j(relevant.scenes.map((s) => s.title)))
  const undone = t.memoryPick(m, acts.slice(0, 40), 30, 10000, '')
  check('after an undo, scenes and the status from undone passages are left out', !undone.scenes.some((s) => s.upTo >= 40) && undone.status === '', j({ s: undone.scenes.map((s) => s.upTo), st: undone.status }))

  const settings = { ...t.defaultSettings(), contextLength: 4096, responseLength: 200 }
  const plot = t.emptyPlot()
  const ctx = t.buildContext({ plot, cards: [], memories: [], memory: m, actions: acts, settings, player: { name: 'Nyx', choices: {} } })
  check('the context has the memory sections', /## Goal\n/.test(ctx.system) && /## Relationships\n- Emma \(Girlfriend\)/.test(ctx.system) && /## Remembered scenes \(oldest first\)/.test(ctx.system) && /## Where things stand\n/.test(ctx.system), ctx.system.slice(-800))
  check('only scenes from before the passages it has', ctx.memory.scenes.every((s) => s.from < ctx.firstIncluded), `${ctx.firstIncluded} ${j(ctx.memory.scenes.map((s) => s.from))}`)
  check('within the budget', ctx.tokens <= ctx.budget, `${ctx.tokens} / ${ctx.budget}`)
  check('the AI Dungeon view has it as Story Memory', /Story Memory:\nGoal:/.test(ctx.parts.memory ? `Story Memory:\n${ctx.parts.memory.replace(/^## (.+)$/gm, '$1:')}` : ''))
  const off = t.buildContext({ plot, cards: [], memories: [], memory: m, actions: acts, settings: { ...settings, memoryBank: false }, player: { name: 'Nyx', choices: {} } })
  check('Memory off: none of it', !/## Remembered scenes|## Where things stand|## Goal/.test(off.system))
  const retry = t.buildContext({ plot, cards: [], memories: [], memory: m, actions: acts.slice(0, 30), settings, player: { name: 'Nyx', choices: {} } })
  check('a retry far back: scenes past it are left out', retry.memory.scenes.every((s) => s.upTo < 30))
  const none = t.buildContext({ plot, cards: [], memories: [], actions: acts, settings, player: { name: 'Nyx', choices: {} } })
  check('no memory yet: all of it goes to the passages', none.droppedActions <= ctx.droppedActions)
}

console.log('the narrator’s instructions')
{
  const legacy = `You are the narrator of an interactive story. The player controls the protagonist; you control the world and everyone in it.
- Be specific, descriptive and creative. Use concrete sensory detail instead of vague summary.
- Never write the player's actions, dialogue, thoughts or decisions. Stop where the player would naturally act next.
- Keep the story moving: introduce complications, consequences, discoveries and characters with their own motives.
- Characters can disagree, refuse, lie or act against the player when it fits who they are.
- Avoid repetition. Do not restate what just happened; build on it.
- Stay consistent with the plot essentials, story cards and everything that has already happened.
- Write only story prose. No headings, notes, options lists or questions to the player.`
  const guide = t.narratorInstructions({ aiInstructions: '' }, 200)
  check('empty = the guide with the length', guide.startsWith(t.WRITING_GUIDE) && /about 150 words/.test(guide))
  check('the old default text is recognised and dropped', t.ownInstructions(`${legacy}\n- Classic high fantasy.`) === '- Classic high fantasy.')
  check('…also with Windows line breaks', t.ownInstructions(`${legacy}\n- Noir.`.replace(/\n/g, '\r\n')) === '- Noir.')
  check('an old preset now matches its new self', t.INSTRUCTION_PRESETS.some((p) => p.text && t.ownInstructions(`${legacy}\n${p.text}`) === p.text))
  const own = t.narratorInstructions({ aiInstructions: '- Slow-burn romance.' }, 400)
  check('own rules come after the guide and win', own.startsWith(t.WRITING_GUIDE) && /This story's own instructions \(where they differ from the above, follow these\):\n- Slow-burn romance\.$/.test(own) && /about 300 words/.test(own))
  check('{{original}} places the guide', t.narratorInstructions({ aiInstructions: 'You are {{char}}.\n{{original}}\nStay in character.' }, 200).startsWith('You are {{char}}.\nYou are the narrator'))
  check('the guide switched off: the story’s own only', t.narratorInstructions({ aiInstructions: '- Mine.', writingGuide: false }, 200) === '- Mine.')
  check('…or a bare narrator', /^You are the narrator of an interactive story\./.test(t.narratorInstructions({ aiInstructions: '', writingGuide: false }, 200)))
  check('the guide plays out the player’s turn', /Begin by playing out what the player wrote/.test(guide) && !/Never write their dialogue/.test(guide))
  const leave = t.narratorInstructions({ aiInstructions: '', playOut: false }, 200)
  check('Play out my turn off: the old rule instead', /Never write their dialogue, actions/.test(leave) && !/Begin by playing out/.test(leave) && /Everyone else/.test(leave))

  // The ask at the end of the player's turn.
  const settings = { ...t.defaultSettings(), contextLength: 8192, responseLength: 600 }
  const third = { ...t.emptyPlot(), thirdPerson: true, enabled: { storySummary: false, thirdPerson: true } }
  const turn = [{ id: 'a', type: 'start', text: 'The ballroom glitters.', createdAt: 1 }, { id: 'b', type: 'story', text: 'I whisper to Atlas. we need to talk', createdAt: 2 }]
  const last = (plot, actions = turn, extra = {}) => t.buildContext({ plot, cards: [], memories: [], actions, settings, player: { name: 'Nyx Regulus', choices: {} }, ...extra }).messages.at(-1).content
  const cue = last(third)
  check('the player’s turn ends with the ask: length and their turn played out', /^I whisper to Atlas\. we need to talk\n\n\[Write the next passage: about 450 words \(a few paragraphs\)\. Open by playing out Nyx Regulus's turn/.test(cue), cue)
  check('…what they say aloud as dialogue, what they only think unheard', /what they say aloud as dialogue in quotes/.test(cue) && /what they only think kept in their head, unheard/.test(cue))
  check('the guide keeps thoughts out of speech', /What they only think, plan or feel .* stays in their head: show it as their thought, never as speech/.test(guide))
  // Thoughts the turn marks, named in the ask.
  const T = (s) => JSON.stringify(t.thoughtsIn(s))
  check('a lone “I think to myself.” covers the sentences before it', T("I'll pretend to be a weak A Rank and let them take me. It'll be easier to figure out where their base is. I think to myself. But I'll pretend to put up a fight") === JSON.stringify(["I'll pretend to be a weak A Rank and let them take me. It'll be easier to figure out where their base is."]))
  check('…“I think to myself: …” and “…, I think to myself.”', T('I think to myself: this is a trap. I step inside.') === JSON.stringify(['this is a trap.']) && T('She is lying, I think to myself.') === JSON.stringify(['She is lying']))
  check('…other people, other words', T('You wonder silently whether he knows. You smile.') === '[]' && T('He knows. You wonder silently.') === JSON.stringify(['He knows.']) && T('Nyx thinks to himself, she knows.') === JSON.stringify(['she knows.']))
  check('…never what is said aloud, never an unmarked turn', T('"Run!" I think to myself.') === '[]' && T('I walk up to Atlas and whisper. Buddy we need to talk.') === '[]' && T('I think the door is locked.') === '[]' && T('*I wave at her*') === '[]')
  const thought = last(third, [...turn.slice(0, 1), { id: 'c', type: 'story', text: "I'll let them take me. I think to myself. Then I fight back", createdAt: 3 }])
  check('the ask names the thought', /Thought, not said aloud — nobody hears it: “I'll let them take me\.”\]$/.test(thought), thought)
  check('…also with Play out my turn off', /\)\. Thought, not said aloud — nobody hears it: “I'll let them take me\.”\]$/.test(last({ ...third, playOut: false }, [...turn.slice(0, 1), { id: 'c', type: 'story', text: "I'll let them take me. I think to myself.", createdAt: 3 }])))
  check('…before the living world’s notes', last(third, turn, { direction: '[Private notes]' }).endsWith("then move the scene on.]\n[Private notes]"))
  check('second person: “the player’s turn”', /playing out the player's turn/.test(last(t.emptyPlot())))
  check('Play out my turn off: only the length', /\[Write the next passage: about 450 words \(a few paragraphs\)\.\]$/.test(last({ ...third, playOut: false })))
  check('no ask with the guide off', !/Write the next passage/.test(last({ ...third, writingGuide: false })))
  check('no ask on Continue', !/Write the next passage/.test(last(third, turn.slice(0, 1))))
  check('the INFO box’s note comes last, after the living world’s', last(third, turn, { direction: '[Private notes]', info: '[INFO box: …]' }).endsWith('[Private notes]\n[INFO box: …]'))
  check('no ask on the opening', !/Write the next passage/.test(last(third, [])))
}

if (failed) {
  console.log(`\n${failed} failed`)
  process.exit(1)
}
console.log('\nall passed')
