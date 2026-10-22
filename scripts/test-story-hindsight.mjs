// Unit checks for story memory — Hindsight's system ported to stories (src/shared/hindsight.ts): entity resolution,
// reading the extractor leniently, retaining facts (causes, dedupe, passages marked), staleness after retries / edits,
// the next stretch to retain, the four recall searches fused by rank, vectors, consolidation into observations with
// evidence and history, mental models, reflect, a turn's memory context and the old memory's migration.
// Pure — no Electron. Run: node scripts/test-story-hindsight.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'hindsight-'))
const out = join(dir, 'hindsight.mjs')
await build({ entryPoints: [join(root, 'src/shared/hindsight.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' })
const h = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}
let n = 0
const newId = () => `x${++n}`
const now = 1_000_000

console.log('entities')
let bank = h.emptyBank('adv', now)
let r = h.resolveEntity(bank, 'Mace Windu', 'person', { now, newId })
bank = r.bank
const windu = r.id
check('a new person', bank.entities.length === 1 && bank.entities[0].name === 'Mace Windu')
r = h.resolveEntity(bank, 'Windu', undefined, { now, newId })
check('"Windu" is Mace Windu (and becomes an alias)', r.id === windu && r.bank.entities[0].aliases.includes('Windu'), JSON.stringify(r.bank.entities))
bank = r.bank
r = h.resolveEntity(bank, 'you', 'person', { playerName: 'Ana', now, newId })
check('"you" is the player', r.id === h.PLAYER_ID && r.bank.entities.find((e) => e.id === h.PLAYER_ID).name === 'Ana')
bank = r.bank
check('the player by name is the player too', h.resolveEntity(bank, 'Ana', 'person', { playerName: 'Ana', now, newId }).id === h.PLAYER_ID)
r = h.resolveEntity(bank, 'the silver key', 'thing', { now, newId, cards: [{ id: 'c1', title: 'Silver Key', keys: ['key'], type: 'item' }] })
check('named like its story card, linked to it', r.bank.entities.find((e) => e.id === r.id).cardId === 'c1', JSON.stringify(r.bank.entities.at(-1)))
bank = r.bank
r = h.resolveEntity(bank, 'Kael', 'person', { now, newId })
bank = r.bank
const kael = r.id
check('Kael is new (not near anyone)', kael !== windu && bank.entities.length === 4)
const brother = h.resolveEntity(bank, "Ana's brother", 'person', { playerName: 'Ana', now, newId })
check('"Ana’s brother" isn’t the player, and the player keeps their name', brother.id !== h.PLAYER_ID && brother.bank.entities.find((e) => e.id === h.PLAYER_ID).name === 'Ana', JSON.stringify(brother.bank.entities.map((e) => e.name)))
const broken = { ...bank, entities: bank.entities.map((e) => (e.id === h.PLAYER_ID ? { ...e, name: "Ana's brother" } : e)) }
check('the player’s name is put right from the story', h.syncPlayer(broken, 'Ana').entities.find((e) => e.id === h.PLAYER_ID).name === 'Ana')
const wat = h.resolveEntity(bank, 'Wat (the younger Kettle brother)', 'person', { now, newId })
check('a role in brackets isn’t part of the name', wat.bank.entities.find((e) => e.id === wat.id).name === 'Wat')
check('entitiesIn finds names and "you"', JSON.stringify(h.entitiesIn(bank, 'You hand Windu the key while Kael watches').sort()) === JSON.stringify([kael, h.PLAYER_ID, windu].sort()))

console.log('reading the extractor')
const raw = {
  facts: [
    { what: 'Kael lost his brother Tam in the river flood', when: 'Day 1, night', where: 'the ford', who: 'Kael, Tam (his brother)', why: 'N/A', kind: 'event', type: 'world', entities: ['Kael', 'Tam'], kinds: { Tam: 'person' }, causes: [], passage: 1 },
    { what: 'Kael blames the player for the flood', kind: 'state', type: 'world', entities: ['Kael', 'you'], causes: [0], passage: 2 },
    { what: 'You promised Kael to find the flood-gate key', fact_type: 'assistant', entities: [{ name: 'Kael', kind: 'person' }, 'you', 'flood-gate key'], causal_relations: [{ target_index: 1 }] }
  ]
}
const facts = h.readRetain(raw)
check('three facts', facts?.length === 3, JSON.stringify(facts))
check('N/A fields dropped', facts[0].why === undefined && facts[0].when === 'Day 1, night')
check('assistant / player → experience', facts[2].type === 'experience')
check('entity objects read, kinds kept', facts[2].entities.includes('Kael') && facts[2].kinds.Kael === 'person')
check('causes only to earlier facts', JSON.stringify(facts[1].causes) === '[0]' && JSON.stringify(facts[2].causes) === '[1]')
check('a bare list of strings', h.readRetain(['Mira opened the shop at dawn on Day 2'])?.[0].what.startsWith('Mira'))
check('junk → null', h.readRetain({ nothing: true }) === null)

console.log('retain')
const actions = [
  { id: 'a0', type: 'start', text: 'The flood took the ford in the night. Kael waded out but Tam was gone.' },
  { id: 'a1', type: 'do', text: 'You find Kael by the fire.' },
  { id: 'a2', type: 'continue', text: 'Kael glares at you. "You opened the gate," he says. You promise to find the flood-gate key.' },
  { id: 'a3', type: 'continue', text: 'Morning comes grey.' },
  { id: 'a4', type: 'continue', text: 'A crow lands.' },
  { id: 'a5', type: 'continue', text: 'Rain again.' }
]
const passages = [0, 2].map((i) => ({ index: i, actionId: actions[i].id, sig: h.passageSig(actions[i]), text: actions[i].text }))
let res = h.applyRetain(bank, passages, facts, { playerName: 'Ana', now, newId })
bank = res.bank
check('facts in, each tied to its passage', bank.facts.length === 3 && bank.facts[0].actionId === 'a0' && bank.facts[2].actionId === 'a2', JSON.stringify(bank.facts.map((f) => f.actionId)))
check('causes linked by id', bank.facts[1].causes?.[0] === bank.facts[0].id)
check('Tam became a person', bank.entities.some((e) => e.name === 'Tam' && e.kind === 'person'))
check('passages marked retained', bank.retained.a0 === h.passageSig(actions[0]) && bank.retained.a2)
check('new facts wait for consolidation', bank.pending.length === 3)
check('a quote from the passage as evidence', !!bank.facts[0].quote, JSON.stringify(bank.facts[0]))
const again = h.applyRetain(bank, passages, facts, { playerName: 'Ana', now: now + 5, newId })
check('the same facts twice go in once', again.bank.facts.length === 3 && again.added.length === 0)

console.log('the next stretch, and staleness')
check('a gap between passages already read is filled at once', JSON.stringify(h.nextRetain(bank, actions, 1)) === JSON.stringify({ from: 1, upTo: 1 }))
const tail = { ...bank, retained: { a0: bank.retained.a0 } }
check('nothing while the rest is short and still in the context', h.nextRetain(tail, actions, 1) === null, JSON.stringify(h.nextRetain(tail, actions, 1)))
check('a passage leaving the context goes at once', JSON.stringify(h.nextRetain(bank, actions, 2)) === JSON.stringify({ from: 1, upTo: 1 }), JSON.stringify(h.nextRetain(bank, actions, 2)))
check('Remember now takes all but the newest', JSON.stringify(h.nextRetain(bank, actions, Infinity)) === JSON.stringify({ from: 1, upTo: 1 }))
const retried = actions.map((a) => (a.id === 'a2' ? { ...a, text: 'Kael says nothing at all.' } : a))
const fresh = h.dropStale(bank, retried)
check('a retried passage: its facts go and it is read again', fresh.facts.length === 1 && !fresh.retained.a2, JSON.stringify(fresh.facts.map((f) => f.text)))

console.log('recall')
const b2 = { ...bank, facts: [...bank.facts, { id: 'fx', text: 'Mira sells bread at the market every dawn', when: 'Day 2, dawn', kind: 'state', type: 'world', entities: [], turn: 4, actionId: 'a4', sig: '', at: now + 9 }] }
const rec = h.recall(b2, { text: 'Where is the flood-gate key? Kael is waiting.', now: 5, budget: 400, playerName: 'Ana' })
check('the key promise comes first (keyword + graph agree)', rec[0]?.text.includes('flood-gate key'), JSON.stringify(rec.map((x) => [x.text, x.ranks])))
check('ranks say which searches found it', rec[0].ranks.keyword && rec[0].ranks.graph)
const dawn = h.recall(b2, { text: 'What happens at dawn?', now: 5, budget: 400 })
check('story time finds the dawn fact', dawn[0]?.id === 'fx', JSON.stringify(dawn.map((x) => [x.id, x.ranks])))
check('passages still in the context are not recalled again', !h.recall(b2, { text: 'flood-gate key Kael', now: 5, budget: 400, exclude: new Set(['a2']) }).some((x) => x.text.includes('flood-gate')))
check('a small budget takes fewer', h.recall(b2, { text: 'Kael flood key', now: 5, budget: 20 }).length <= 1)

console.log('vectors')
const v = [0.1, -0.5, 0.33, 0.9, -0.02]
const back = h.unpackVec(h.packVec(v))
check('pack / unpack keeps the vector (int8)', back.length === 5 && Math.abs(back[3] - 0.9) < 0.01 && Math.abs(back[1] + 0.5) < 0.01, JSON.stringify([...back]))
check('cosine of itself ≈ 1', Math.abs(h.cosine(v, back) - 1) < 0.001)
const vb = { ...b2, embed: { connectorId: 'c', model: 'm', dims: 3 }, facts: b2.facts.map((f, i) => ({ ...f, vec: h.packVec(i === 0 ? [1, 0, 0] : [0, 1, 0]) })) }
const sem = h.recall(vb, { text: 'zzz', vector: [0.9, 0.1, 0], now: 5, budget: 400 })
check('the meaning search finds what the words miss', sem[0]?.id === vb.facts[0].id && sem[0].ranks.semantic === 1, JSON.stringify(sem.map((x) => [x.id, x.ranks])))

console.log('observations')
const ids = new Set(bank.facts.map((f) => f.id))
const c1 = h.readConsolidation({ creates: [{ text: 'Kael blames Ana for Tam’s death in the flood.', source_fact_ids: [bank.facts[0].id, bank.facts[1].id], reason: 'new' }], updates: [], deletes: [] }, ids, new Set())
let ob = h.applyConsolidation(bank, c1, bank.pending, now + 10, newId)
check('a new observation with its evidence and proof count', ob.observations.length === 1 && ob.observations[0].proof === 2 && ob.observations[0].facts.length === 2)
check('consolidated facts stop being pending', ob.pending.length === 0)
const oid = ob.observations[0].id
const c2 = h.readConsolidation({ updates: [{ observation_id: oid, text: 'Kael blamed Ana for Tam’s death; he forgave her after she found the key.', source_fact_ids: [bank.facts[2].id], reason: 'state change' }, { observation_id: oid, text: 'dup', source_fact_ids: [] }] }, ids, new Set([oid]))
check('one update per observation', c2.updates.length === 1)
ob = h.applyConsolidation(ob, c2, [bank.facts[2].id], now + 20, newId)
check('updated: text refined, the old text in its history, proof grows', ob.observations[0].text.includes('forgave') && ob.observations[0].history[0].text.includes('blames') && ob.observations[0].proof === 3)
const byUser = { ...ob, observations: ob.observations.map((o) => ({ ...o, byUser: true })) }
check('the user’s observation is never deleted', h.applyConsolidation(byUser, { creates: [], updates: [], deletes: [{ id: oid }] }, [], now, newId).observations.length === 1)
check('candidates share entities', h.consolidationCandidates(ob, [bank.facts[2]]).some((o) => o.id === oid))
check('a consolidation answer that is junk → null', h.readConsolidation('no', ids, new Set()) === null)

console.log('mental models')
let mb = h.ensureModels(ob, now)
check('five standing questions', mb.models.length === 5 && mb.models.every((m) => m.builtin))
check('all due when empty', h.modelsDue(mb).length === 5)
const nowModel = mb.models.find((m) => m.builtin === 'now')
check('the model prompt carries the question and what is new', h.modelPrompt(nowModel, mb, { player: 'Ana', title: 'Flood' }, []).includes('QUESTION') && h.modelPrompt(nowModel, mb, { player: 'Ana', title: 'Flood' }, []).includes('flood-gate'))
mb = h.applyModel(mb, nowModel.id, 'Ana is by the fire with Kael, who blames her for Tam.', [], now + 30)
const m1 = mb.models.find((m) => m.id === nowModel.id)
check('answered, seen up to the newest fact', m1.answer.startsWith('Ana') && m1.seen >= Math.max(...mb.facts.map((f) => f.at)))
mb = h.applyModel(mb, nowModel.id, 'Ana found the key; Kael forgave her.', [], now + 40)
check('a rewrite keeps the old answer in its history', mb.models.find((m) => m.id === nowModel.id).history[0].answer.startsWith('Ana is by'))
check('"changed": false keeps the answer', h.readModel({ changed: false }).changed === false)

console.log('reflect')
const refl = h.readReflect({ answer: 'Kael blames Ana [' + bank.facts[1].id + '] and she promised [nope].' }, new Set(bank.facts.map((f) => f.id)))
check('cites only real ids', refl.cites.length === 1 && refl.cites[0] === bank.facts[1].id)
check('disposition words', h.dispositionLines({ skepticism: 5, literalism: 1, empathy: 3 }).includes('Doubt') && h.dispositionLines({ skepticism: 5, literalism: 1, empathy: 3 }).includes('between the lines'))

console.log('a turn’s context')
const ctx = h.memoryContext(mb, { text: 'Kael and the key', now: 5, playerName: 'Ana' }, 600)
check('standing answers first, then what recall found', ctx.sections[0].title === 'Where things stand' && ctx.sections.some((s) => s.title.startsWith('Remembered')), JSON.stringify(ctx.sections.map((s) => s.title)))
check('nothing with no budget', h.memoryContext(mb, { text: 'x', now: 5 }, 0).sections.length === 0)

console.log('from the old memory')
const old = {
  scenes: [{ title: 'The Ford', when: 'Day 1', text: 'Kael lost Tam in the flood and blames the player.', from: 0, upTo: 2 }],
  status: { text: 'By the fire with Kael.' },
  relationships: [{ name: 'Kael', role: 'Friend', text: 'Blames the player for Tam.' }],
  goal: { text: 'Find the flood-gate key.' }
}
const mig = h.fromOldMemory(old, actions, 'adv', { playerName: 'Ana', now, newId })
check('scenes → facts, people → entities', mig.facts.length === 1 && mig.entities.some((e) => e.name === 'Kael') && mig.facts[0].entities.length >= 1, JSON.stringify(mig.facts[0]))
check('status / goal / people → their mental models', mig.models.find((m) => m.builtin === 'now').answer === 'By the fire with Kael.' && mig.models.find((m) => m.builtin === 'goal').answer.includes('key') && mig.models.find((m) => m.builtin === 'people').answer.includes('Kael (Friend)'))
check('their passages count as read', !!mig.retained.a0 && !!mig.retained.a2 && !mig.retained.a3)

console.log('memory for pictures')
let pb = h.emptyBank('p', now)
const pr1 = h.resolveEntity(pb, 'Mira', 'person', { now, newId })
pb = pr1.bank
const pr2 = h.resolveEntity(pb, 'The Gilded Stag', 'place', { now, newId })
pb = pr2.bank
const pr3 = h.resolveEntity(pb, 'moth key', 'thing', { now, newId })
pb = pr3.bank
const PF = (id, text, kind, ents, turn) => ({ id, text, kind, type: 'world', entities: ents, turn, actionId: `a${turn}`, sig: 's', at: now })
pb = {
  ...pb,
  facts: [
    PF('f1', 'Mira has red hair and a scar across her cheek.', 'state', [pr1.id], 0),
    PF('f2', 'Mira now wears a soaked grey cloak after the storm.', 'state', [pr1.id], 5),
    PF('f3', 'Mira poured ale for the travellers.', 'event', [pr1.id], 3),
    PF('f4', 'The Gilded Stag is a smoky, candlelit inn with a low ceiling.', 'state', [pr2.id], 1),
    PF('f5', 'The moth key is tarnished silver, shaped like a moth.', 'state', [pr3.id], 2),
    PF('f6', 'Mira lost her cloak in the river.', 'event', [pr1.id], 9)
  ]
}
const pm = h.pictureMemory(pb, { names: ['Mira'], place: 'The Gilded Stag', text: 'Mira turns the moth key over in her hands.', now: 6 })
check('a person: what can be seen, lasting states first, the newest first', pm.people[0]?.lines[0].includes('soaked grey cloak') && pm.people[0].lines.some((l) => l.includes('red hair')) && !pm.people[0].lines.some((l) => l.includes('poured ale')), JSON.stringify(pm.people))
check('nothing from after the passage pictured', !pm.people[0].lines.some((l) => l.includes('river')))
check('the place and the things it names', pm.place[0]?.includes('candlelit') && pm.things[0]?.name === 'moth key', JSON.stringify(pm))
const pmt = h.pictureMemoryText(pm)
check('the director gets every part', /Mira:/.test(pmt) && /The place:/.test(pmt) && /moth key:/.test(pmt), pmt)
check('no bank, nothing', h.pictureMemory(undefined, { names: ['Mira'], text: '', now: 0 }).people.length === 0)

console.log('who knows what')
{
  let kb = h.emptyBank('adv2', now)
  const read = h.readRetain({
    facts: [
      { what: 'You suspect Bren stole the ledger', type: 'experience', entities: ['you', 'Bren'], knows: ['you'], passage: 1 },
      { what: 'Bren hid the ledger under the inn floor while you were at the market', entities: ['Bren', 'ledger'], knows: ['Bren'], passage: 1 },
      { what: 'Mira told Bren about the debt', entities: ['Mira', 'Bren'], knows: 'Mira and Bren', passage: 1 },
      { what: 'The river floods every spring', entities: ['river'], knows: ['everyone'], passage: 1 },
      { what: 'Old fact from before', entities: ['Mira'], passage: 1 }
    ]
  })
  check('"knows" read (lists, "a and b", everyone)', JSON.stringify(read[0].knows) === '["you"]' && JSON.stringify(read[2].knows) === '["Mira","Bren"]' && read[3].common === true && !read[4].knows, JSON.stringify(read.map((x) => [x.knows, x.common])))
  const ps = [{ index: 0, actionId: 'k0', sig: 's0', text: 'You watch Bren. Mira told Bren about the debt. The river floods every spring.' }]
  kb = h.applyRetain(kb, ps, read, { playerName: 'Ana', now, newId }).bank
  const [thought, secret, told, common, old] = kb.facts
  check('the player’s own thought: known only to the player', JSON.stringify(thought.knownBy) === JSON.stringify([h.PLAYER_ID]))
  check('a secret: only who did it', secret.knownBy?.length === 1 && kb.entities.find((e) => e.id === secret.knownBy[0])?.name === 'Bren')
  check('common knowledge has no list', common.common === true && !common.knownBy)
  check('a fact read before this says nothing', !old.knownBy && !old.common)
  check('note: only the player', h.knowledgeNote(kb, thought, 'Ana').includes('known only to the player'))
  check('note: not the player', /known to: Bren — not the player/.test(h.knowledgeNote(kb, secret)), h.knowledgeNote(kb, secret))
  check('note: none for common or unknown', h.knowledgeNote(kb, common) === '' && h.knowledgeNote(kb, old) === '')
  const obs = { facts: [secret.id, told.id, common.id] }
  check('a belief: those who know all of it', JSON.stringify(h.observationKnowers(kb, obs)?.knownBy) === JSON.stringify(secret.knownBy), JSON.stringify(h.observationKnowers(kb, obs)))
  check('a belief resting on an unknown fact claims nothing', h.observationKnowers(kb, { facts: [secret.id, old.id] }) === undefined)
  const kctx = h.memoryContext(kb, { text: 'Bren ledger debt', now: 1, playerName: 'Ana' }, 800)
  const body = kctx.sections.find((x) => x.title.startsWith('Remembered'))?.body ?? ''
  check('the narrator reads who knows each fact', /known only to the player/.test(body) && /not the player/.test(body), body)
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
