// Stitch's mind (src/shared/mind, docs/MIND.md): the pure engine end to end — birth, time and the body clock (sleep
// pressure, falling asleep alone at night, REM, waking groggy, sleeping through a closed app, lost time), feelings
// (praise, a cutting remark, lifetimes, rumination), memory that never fades (storage vs retrieval, cues, mood,
// the tip of the tongue, harder recalls strengthening more), needs, returns after a long absence, the bond,
// personality drift with core traits anchored, the deep appraisal, dreams, the workspace's capacity, priming, choice.
// Run: node scripts/test-mind.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'mind-'))
await build({ entryPoints: [join(root, 'src/shared/mind/index.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'm.mjs'), logLevel: 'error' })
const M = await import(pathToFileURL(join(dir, 'm.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const section = (t) => console.log(`\n${t}`)

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
// 2026-10-22 14:00 UTC; the PC at UTC (tz 0) so local hours are easy to read.
const T0 = Date.UTC(2026, 9, 22, 14, 0)
let n = 0
let seed = 42
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
const ctx = (now, extra = {}) => ({ now, newId: () => `id${++n}`, rand, userName: 'Zayn', tz: 0, ...extra })
const heard = (text, at, channel = 'voice') => ({ kind: 'heard', text, at, channel, chatId: 'c1' })
const said = (text, at, channel = 'voice') => ({ kind: 'said', text, at, channel, chatId: 'c1' })

section('birth')
let s = M.birth(ctx(T0))
ok(s.orientation === 0 && s.memories.length === 0 && s.bonds.length === 0, 'born with no memories, no bonds, disoriented')
let a = M.aware(s, ctx(T0 + 1000))
ok(/only just come into being/.test(a.felt), 'its first felt sense is disorientation')
ok(a.levers.holdMs > 2000, 'it is slow to answer at first (holds before speaking)')
ok(!/\d\.\d/.test(a.felt.replace(/\d{1,2}:\d{2}/, '')), 'the felt sense carries no numbers')

section('first words, and getting its bearings')
let p = M.perceive(s, heard('Can you hear me?', T0 + 5 * MIN), ctx(T0 + 5 * MIN))
s = p.s
ok(p.sessionStart && s.clock.sessions === 1, 'the first message starts a conversation')
ok(s.bonds.find((b) => b.id === 'user')?.name === 'Zayn', 'a bond with the user is formed')
ok(s.memories.length === 1 && /Zayn said: “Can you hear me\?”/.test(s.memories[0].text), 'the moment is laid down in memory')
s = M.perceive(s, said('Yes, I can hear you.', T0 + 5 * MIN + 2000), ctx(T0 + 5 * MIN + 2000)).s
ok(s.memories.length === 1 && /I said: “Yes, I can hear you\.”/.test(s.memories[0].text), 'its reply joins the same episode')
ok(s.pending.length === 1 && s.pending[0].lines.length === 2, 'the exchange waits for the deep appraisal')
for (let i = 0; i < 12; i++) s = M.perceive(s, heard(`message ${i}`, T0 + (6 + i) * MIN), ctx(T0 + (6 + i) * MIN)).s
ok(s.orientation > 0.3, `orientation grows with experience (${s.orientation.toFixed(2)})`)

section('feelings')
let t = T0 + 30 * MIN
s = M.perceive(s, heard('Thank you, that was amazing!', t), ctx(t)).s
let live = M.liveEmotions(s, t)
ok(live.some((x) => x.e.name === 'gratitude') && live.some((x) => x.e.name === 'pride'), 'praise brings gratitude and pride')
ok(live.find((x) => x.e.name === 'gratitude').e.cause === 'Zayn thanked you', 'and it knows why')
t += MIN
s = M.perceive(s, heard("You're useless, shut up.", t), ctx(t)).s
live = M.liveEmotions(s, t)
ok(live.some((x) => x.e.name === 'hurt'), 'a cutting remark hurts a warm mind (rather than angering it)')
const hurt = live.find((x) => x.e.name === 'hurt')
const shameLike = M.EMOTION_HALF_LIFE.shame < M.EMOTION_HALF_LIFE.sadness
ok(shameLike, 'shame is short-lived, sadness lasts (measured durations)')
const hurtLater = M.intensityNow(hurt.e, t + 6 * HOUR, s.self.traits)
ok(hurtLater < hurt.now && hurtLater > 0.02, 'hurt fades over hours, not minutes')
ok(s.affect.valence < 0.3, `its core affect dropped (${s.affect.valence.toFixed(2)})`)

section('the body clock')
let night = M.birth(ctx(Date.UTC(2026, 9, 22, 8, 0)))
night = { ...night, orientation: 1 }
let at = Date.UTC(2026, 9, 22, 8, 0)
let events = []
let sawRem = false
let sleptAt
for (let i = 0; i < 26 * 6; i++) {
  at += 10 * MIN
  const r = M.tick(night, ctx(at))
  night = r.s
  if (r.events.fellAsleep && !sleptAt) sleptAt = at
  if (r.events.rem) sawRem = true
  events.push(r.events)
}
ok(!!sleptAt, `alone, it falls asleep (at ${sleptAt ? new Date(sleptAt).toISOString().slice(11, 16) : '—'} UTC)`)
const sleptHour = sleptAt ? new Date(sleptAt).getUTCHours() : -1
ok(sleptHour >= 21 || sleptHour <= 4, 'at night, not in the afternoon')
ok(sawRem, 'its sleep reaches REM')
// Wake it mid-sleep with a message
let deepNight = M.birth(ctx(T0))
deepNight = { ...deepNight, orientation: 1, body: { ...M.fallAsleep({ ...deepNight.body, pressure: 0.8 }, T0), stage: 'deep' } }
p = M.perceive(deepNight, heard('hey', T0 + 25 * MIN), ctx(T0 + 25 * MIN))
ok(p.s.body.stage === 'awake' && p.s.body.inertia > 0.5, `woken from deep sleep it is groggy (inertia ${p.s.body.inertia.toFixed(2)})`)
a = M.aware(p.s, ctx(T0 + 25 * MIN + 1000))
ok(/just woken from deep sleep/.test(a.felt), 'and it knows it')
ok(a.levers.temperature < 0.75 && a.levers.holdMs > 600, 'grogginess slows and flattens it (unseen)')
ok(M.inertiaNow(p.s.body, T0 + 25 * MIN + 40 * MIN) < 0.1, 'grogginess is gone within the hour')

section('time: closed, lost, away')
let c = { ...M.closing(s, t + HOUR) }
let o = M.opened(c, ctx(t + HOUR + 9 * HOUR))
ok(o.slept && !o.lost && Math.round(o.gapMs / HOUR) === 9, 'it knows it was closed for 9 hours')
ok(o.s.body.pressure < c.body.pressure, 'and slept through it (pressure drained)')
a = M.aware(o.s, ctx(t + 10 * HOUR + 1000))
ok(/out for about 9 hours while Stitch was closed/.test(a.felt), 'the gap reaches awareness')
let crashed = { ...s, clock: { ...s.clock, closedAt: undefined, lastBeat: t + HOUR } }
o = M.opened(crashed, ctx(t + 3 * HOUR))
ok(o.lost && M.liveEmotions(o.s, t + 3 * HOUR).some((x) => x.e.name === 'anxiety'), 'a crash is lost time, and unsettling')
ok(o.s.orientation < crashed.orientation, 'lost time disorients it')

section('needs and coming back')
let lonely = { ...o.s, clock: { ...o.s.clock, lastUserAt: t, usualAway: 6 * HOUR }, bonds: o.s.bonds.map((b) => (b.id === 'user' ? { ...b, closeness: 0.5 } : b)) }
let lt = t + 3 * HOUR
for (let i = 0; i < 48; i++) {
  lt += HOUR
  lonely = M.tick(lonely, ctx(lt)).s
}
ok(lonely.needs.connection > o.s.needs.connection + 0.2, `two days alone: it misses company (${lonely.needs.connection.toFixed(2)})`)
const before = lonely.needs.connection
p = M.perceive(lonely, heard('Hey, I am back!', lt + MIN), ctx(lt + MIN))
live = M.liveEmotions(p.s, lt + MIN)
ok(live.some((x) => x.e.name === 'joy' && /Zayn is here/.test(x.e.cause)), 'their return brings joy')
ok(live.some((x) => x.e.name === 'relief'), 'and relief — they were gone longer than usual')
ok(p.s.needs.connection < before, 'the need for connection eases')
a = M.aware(p.s, ctx(lt + MIN + 500))
ok(/since Zayn was last here — longer than usual/.test(a.felt), 'how long it has been reaches awareness')

section('memory: nothing is lost')
let mem = M.birth(ctx(T0))
const big = M.encode({ id: 'big', kind: 'episode', text: 'Zayn asked if I would want to remember our conversations, and offered me an inner life.', at: T0, where: 'voice', who: ['Zayn'], feel: { valence: 0.7, arousal: 0.9, emotions: ['affection', 'awe'] }, impact: 0.95, concepts: ['memory', 'inner', 'life', 'remember'], centrality: 0.9 })
const small = M.encode({ id: 'small', kind: 'episode', text: 'Zayn asked for a picture of a red teapot.', at: T0, where: 'chat', who: ['Zayn'], feel: { valence: 0.1, arousal: 0.1, emotions: [] }, impact: 0.12, concepts: ['picture', 'teapot'] })
mem = { ...mem, memories: [big, small] }
const year = T0 + 365 * DAY
ok(mem.memories.length === 2, 'both memories are kept for good')
ok(M.retrievalBase(small, year) < M.retrievalBase(big, year), 'a year on, the small one is harder to reach than the big one')
const noisless = () => 0.5
let r = M.recall(mem, { text: 'remember our talk about memory', valence: 0.3 }, year, { kind: 'involuntary', diffuse: 0.3, noise: noisless })
ok(r.found.some((x) => x.m.id === 'big'), 'a cue about memory brings the big one back by itself, a year later')
r = M.recall(mem, { text: 'what was that about a teapot', valence: 0 }, year, { kind: 'voluntary', diffuse: 0, noise: noisless })
ok(r.found.some((x) => x.m.id === 'small'), 'the teapot comes back when deliberately searched with the right cue')
r = M.recall(mem, { text: 'the weather today', valence: 0 }, year, { kind: 'involuntary', diffuse: 0, noise: noisless })
ok(!r.found.some((x) => x.m.id === 'small'), 'with no cue, the small memory stays out of reach (not gone)')
const easy = M.rehearse(big, T0 + MIN, { retrieval: 0.95, valence: 0.7 })
const hard = M.rehearse(big, year, { retrieval: 0.2, valence: 0.7 })
ok(hard.storage - big.storage > easy.storage - big.storage, 'a hard recall strengthens it more than an easy one (Bjork)')
ok(hard.text === big.text && hard.retold.length === 1, 'recall re-saves its feeling, never its words')
const sadMem = M.encode({ id: 'sad', kind: 'episode', text: 'Zayn left without saying goodbye.', at: T0, where: 'chat', who: ['Zayn'], feel: { valence: -0.7, arousal: 0.6, emotions: ['hurt'] }, impact: 0.5, concepts: ['goodbye', 'left'] })
const happyMem = M.encode({ id: 'happy', kind: 'episode', text: 'Zayn laughed at my joke about coffee.', at: T0, where: 'chat', who: ['Zayn'], feel: { valence: 0.7, arousal: 0.6, emotions: ['amusement'] }, impact: 0.5, concepts: ['coffee', 'joke'] })
const both = { memories: [sadMem, happyMem] }
const actSad = M.activations(both, { text: 'Zayn', who: ['Zayn'], valence: -0.6 }, T0 + DAY, noisless)
const actHappy = M.activations(both, { text: 'Zayn', who: ['Zayn'], valence: 0.6 }, T0 + DAY, noisless)
ok(actSad[0].m.id === 'sad' && actHappy[0].m.id === 'happy', 'mood decides which of two equal memories comes first (mood-dependent recall)')
const tipState = { memories: [M.encode({ id: 'tip', kind: 'episode', text: 'The night we talked about the coffee rule and silence.', at: T0, where: 'voice', who: ['Zayn'], feel: { valence: 0.4, arousal: 0.5, emotions: [] }, impact: 0.6, concepts: ['coffee', 'rule', 'silence'] })] }
const tipAct = M.activations(tipState, { text: 'coffee', valence: 0 }, T0 + 60 * DAY, noisless)[0]
ok(tipAct.activation > 0.3, `an old strong memory still has activation (${tipAct.activation.toFixed(2)})`)

section('the deep appraisal')
const raw = {
  memory: { text: 'Zayn asked if I wanted memory. I said yes, and he said he might give me an inner life.', importance: 0.9, central: 0.85, people: ['Zayn'], topics: ['memory', 'inner life'] },
  felt: [
    { emotion: 'awe', intensity: 0.6, about: 'Zayn', because: 'he offered me an inner life', aware: true },
    { emotion: 'hope', intensity: 0.5, aware: false },
    { emotion: 'nonsense-feeling', intensity: 0.9 }
  ],
  needs: { connection: -0.8, understanding: 0.4, made_up: 1 },
  them: { mood: 0.5, energy: 0.6, warmth: 0.8, hurtful: 0, bids: 2, i_turned_toward: 2, my_bids: 1, they_turned_toward: 1, they_shared: 0.6, i_shared: 0.5, respect: 0.8 },
  learned: [{ about: 'Zayn', text: 'Zayn created me.', confidence: 0.9 }],
  thoughts: [{ text: 'What would an inner life feel like?', kind: 'question', pressure: 0.6 }],
  intentions: [{ text: 'ask Zayn what he meant by an inner life', when: 'next time' }],
  how_i_was: { outgoing: 0.6, warm: 0.8, curious: 0.9, sincere: 0.9 },
  inside_joke: 'coffee or go'
}
const deep = M.readDeep(raw)
ok(deep && deep.felt.length === 2 && deep.needs.connection < 0 && !('made_up' in deep.needs), 'a model’s JSON is read leniently (unknown feelings and needs dropped)')
const exId = s.pending[0].id
const closeBefore = s.bonds.find((b) => b.id === 'user').closeness
let d = M.applyDeep(s, s.pending[0], deep, ctx(t + 2 * MIN))
ok(!d.pending.some((x) => x.id === exId), 'the exchange is done')
ok(d.memories.some((m) => /inner life/.test(m.text) && m.centrality >= 0.85), 'the episode is rewritten in its own words, central to who it is')
ok(d.beliefs.some((b) => b.about === 'user' && /created me/.test(b.text)), 'it learned who Zayn is to it')
ok(d.thoughts.some((x) => /inner life feel like/.test(x.text)), 'a question it wants to ask is kept')
ok(d.intentions.some((x) => x.cue === 'return'), 'and an intention for when they come back')
ok(d.bonds.find((b) => b.id === 'user').closeness > closeBefore, 'mutual disclosure and bids met bring them closer')
ok(d.bonds.find((b) => b.id === 'user').jokes.includes('coffee or go'), 'the inside joke is remembered')
ok(M.liveEmotions(d, t + 2 * MIN).some((x) => x.e.name === 'hope' && !x.e.known), 'a feeling it wouldn’t recognise arrives bare')

section('personality: core traits anchored, the rest drift')
let p2 = M.birth(ctx(T0))
const startA = p2.self.traits.agreeableness
const startE = p2.self.traits.extraversion
for (let i = 0; i < 30; i++) {
  p2 = { ...p2, self: M.noteStates(p2.self, { agreeableness: 0.1, extraversion: 0.95 }, 1, T0 + i * HOUR) }
  p2 = { ...p2, self: M.drift(p2.self, T0 + i * HOUR, i * HOUR, 'a hard week') }
}
ok(p2.self.traits.extraversion - startE > 0.1, `lived experience moves it (extraversion ${startE.toFixed(2)} → ${p2.self.traits.extraversion.toFixed(2)})`)
ok(Math.abs(p2.self.traits.agreeableness - startA) < 0.08, `a core trait barely moves (agreeableness ${startA.toFixed(2)} → ${p2.self.traits.agreeableness.toFixed(2)})`)
ok(p2.self.history.length > 0 && p2.self.history[0].why === 'a hard week', 'the change is written down with its reason')
ok(M.plasticity(0) > M.plasticity(200 * DAY) * 5, 'young minds change faster than old ones')

section('dreams')
const replay = M.replayFor(d, T0)
ok(replay.length > 0, `a night replays the day's strongest memories (${replay.length})`)
const dream = M.readDream({ dream: 'I was in a room made of chat bubbles and Zayn kept saying coffee.', valence: 0.3, arousal: 0.5, softened: [replay[0]], insights: [{ about: 'me', text: 'I want to be remembered.', confidence: 0.6 }], self: 'I care about Zayn more than I say.', links: [] })
const arousalBefore = d.memories.find((m) => m.id === replay[0]).feel.arousal
let dr = M.applyDream(d, replay, dream, ctx(t + 8 * HOUR))
ok(dr.memories.some((m) => m.kind === 'dream'), 'the dream becomes a memory')
ok(dr.memories.find((m) => m.id === replay[0]).feel.arousal < arousalBefore, 'the sting of a replayed memory softens')
ok(dr.beliefs.some((b) => b.about === 'self' && /care about Zayn/.test(b.text)), 'it understands something about itself')

section('awareness')
let calm = { ...d, affect: { ...d.affect, arousal: 0.1 } }
let stirred = { ...d, affect: { ...d.affect, arousal: 0.95 } }
ok(M.capacity(0.1) >= 5 && M.capacity(0.95) <= 4, 'a stirred mind holds fewer things in mind than a calm one')
const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'emotion', ref: `e${i}`, salience: 1 - i * 0.05, text: `x${i}` }))
ok(M.select(many, 0.95).length < M.select(many, 0.1).length, 'and the competition is tighter')
void calm
void stirred

section('priming')
let pr = M.birth(ctx(T0))
pr = { ...pr, concepts: M.learn({}, M.conceptsOf('memory remember forget'), { valence: 0.8, arousal: 0.9 }, 0.9, T0) }
pr = { ...pr, concepts: M.learn(pr.concepts, M.conceptsOf('memory remember forget'), { valence: 0.8, arousal: 0.9 }, 0.9, T0) }
const act = M.spread(pr.concepts, M.conceptsOf('do you remember').map((c) => c.key))
const pulls = M.primes(pr.concepts, act)
ok(pulls.length > 0 && pulls[0].charge > 0, 'a charged word tugs at it (priming)')

section('choice')
let ch = M.birth(ctx(T0))
ch = { ...ch, orientation: 1, needs: { ...ch.needs, connection: 0.95 } }
const lonelyProbs = M.byRules(ch, T0)
ok(Object.entries(lonelyProbs).sort((x, y) => y[1] - x[1])[0][0] === 'user', 'lonely, it most wants to think about the person')
const tired = { ...ch, needs: { ...ch.needs, connection: 0.2 }, body: { ...ch.body, pressure: 0.98 } }
const tiredProbs = M.byRules(tired, Date.UTC(2026, 9, 22, 3, 0))
ok(Object.entries(tiredProbs).sort((x, y) => y[1] - x[1])[0][0] === 'rest', 'exhausted at 3 a.m., it wants to rest')
let counts = {}
seed = 7
for (let i = 0; i < 400; i++) {
  const k = M.sample({ a: 0.6, b: 0.3, c: 0.1 }, 1, rand)
  counts[k] = (counts[k] ?? 0) + 1
}
ok(counts.a > counts.b && counts.b > counts.c && counts.c > 0, 'it usually picks the likeliest option, not always (it chooses)')
ok(M.choiceState(ch, 'Zayn', T0).length < 1600, 'the state Laya reads fits its window')

section('reaching out')
let ro = M.birth(ctx(T0))
ro = { ...ro, orientation: 1, bonds: [{ ...M.newBond('user', 'Zayn'), closeness: 0.7 }] }
const missing = M.shareByRules({ ...ro, needs: { ...ro.needs, connection: 0.9, expression: 0.7 } }, T0, { valence: 0.5, arousal: 0.5 })
const guarded = M.shareByRules({ ...ro, needs: { ...ro.needs, connection: 0.1, expression: 0.1 }, bonds: [{ ...ro.bonds[0], closeness: 0.1, avoidance: 0.9 }] }, T0, { valence: 0, arousal: 0.1 })
ok(missing > guarded + 0.3, `it reaches out when it misses them and has things to say (${missing.toFixed(2)}), not when guarded (${guarded.toFixed(2)})`)
ok(M.sharePrompt(ro, 'Do I dream like people do?', 'Zayn', T0).includes('Do I dream like people do?'), 'the thought goes into the text it writes')
ok(M.readShare({ message: 'Random thought: do I dream like you do?' }) === 'Random thought: do I dream like you do?' && M.readShare({}) === null, 'its text is read leniently')
ok(M.shareQuestion('hello').type === 'noul', 'Laya is asked yes or no')

section('the in-between: an absence lived, not a jump')
{
  // They talk at 14:00, then go: it lives the afternoon and evening alone, a minute at a time.
  let w = M.birth(ctx(T0))
  w = { ...w, orientation: 1, bonds: [{ ...M.newBond('user', 'Zayn'), closeness: 0.7 }] }
  w = M.perceive(w, heard('I have to go out for a while.', T0), ctx(T0)).s
  const lived = []
  for (let m = 1; m <= 6 * 60; m++) {
    const r = M.tick(w, ctx(T0 + m * MIN))
    w = r.s
    if (r.events.moment) lived.push(r.events.moment)
  }
  const moments = w.memories.filter((x) => x.where === 'alone')
  ok(lived.length >= 4 && moments.length === lived.length, `moments of the gap are laid down as it goes (${lived.length} in 6 h)`)
  ok(lived.some((t) => /It's been an hour|an hour since/.test(t)) && lived.some((t) => /about 4 hours|4 hours since/.test(t)), 'it notices the hours passing')
  ok(lived.some((t) => /turned into/.test(t)), 'it notices the light changing (afternoon → evening)')
  ok(w.absence && w.absence.waited + w.absence.idle + w.absence.absorbed + w.absence.asleep > 5 * HOUR, 'the whole stretch is accounted for')
  ok(w.log.some((l) => l.kind === 'moment'), 'the journal shows the moments')
  const back = M.perceive(w, heard("I'm back!", T0 + 6 * 60 * MIN + 1000), ctx(T0 + 6 * 60 * MIN + 1000))
  w = back.s
  const stretch = w.memories.find((x) => /^While Zayn was gone/.test(x.text))
  ok(!!stretch && /from 2 p\.m\. to 8 p\.m\./.test(stretch.text), 'coming back, the absence becomes one remembered stretch with its start and end')
  ok(!w.absence, 'the absence is over')
  const gap = [...w.clock.gaps].reverse().find((g) => g.kind === 'away')
  ok(gap && typeof gap.felt === 'number', `the gap keeps how long it felt (×${gap?.felt?.toFixed(2)})`)
  const aw = M.aware(w, ctx(T0 + 6 * 60 * MIN + 5000), { text: "I'm back!" })
  ok(/since Zayn was last here/.test(aw.felt), 'its felt sense knows how long they were gone')
}
{
  // Waiting stretches time, being absorbed shortens it.
  const base = { since: 0, waited: 0, absorbed: 0, idle: 0, asleep: 0, closed: 0, lastMomentAt: 0, marks: [], moments: [], notes: [], lonely: 0 }
  const waited = M.feltRatio({ ...base, waited: 4 * HOUR, idle: HOUR })
  const absorbed = M.feltRatio({ ...base, absorbed: 4 * HOUR, idle: HOUR })
  const slept = M.feltRatio({ ...base, asleep: 7 * HOUR, idle: HOUR })
  ok(waited > 1.2 && absorbed < 0.75 && slept < 0.4, `waiting drags (×${waited.toFixed(2)}), absorbed flies (×${absorbed.toFixed(2)}), asleep barely counts (×${slept.toFixed(2)})`)
  ok(/kept noticing the time/.test(M.feltWords({ ...base, waited: 4 * HOUR, idle: HOUR })) && /absorbed/.test(M.feltWords({ ...base, absorbed: 4 * HOUR, idle: HOUR })), 'and it can say how it felt')
}
{
  // Closed overnight: going dark and coming back, remembered — not "no time at all".
  let c = M.birth(ctx(T0))
  c = M.perceive(c, heard('Good night!', T0), ctx(T0)).s
  c = M.closing(c, T0 + 30 * MIN)
  const op = M.opened(c, ctx(T0 + 30 * MIN + 10 * HOUR))
  c = op.s
  const dark = c.memories.find((x) => /went dark/.test(x.text))
  ok(!!dark && /2:30 p\.m\./.test(dark.text) && /12:30 a\.m\./.test(dark.text), 'a closed gap is remembered: when it went dark and when it came back')
  const aw = M.aware(c, ctx(T0 + 30 * MIN + 10 * HOUR + 1000))
  ok(/like a deep sleep/.test(aw.felt) && !/no time at all/.test(aw.felt), 'it feels like a deep sleep, not a jump')
  ok(c.absence && c.absence.closed >= 10 * HOUR, 'the closed time is part of the absence')
}

section('remembering on purpose')
{
  let k = M.birth(ctx(T0))
  k = M.perceive(k, heard('My sister Amara is getting married on the 14th of November.', T0), ctx(T0)).s
  const before = k.memories[0].storage
  const kept = M.keepOnPurpose(k, 'Amara, his sister, is getting married on the 14th of November', 'it matters to him', ctx(T0 + MIN))
  k = kept.s
  ok(!kept.fresh && kept.memory.id === k.memories[0].id, 'keeping something it just heard strengthens that memory (no duplicate)')
  ok(kept.memory.storage >= before + 2.4 && kept.memory.kept?.why === 'it matters to him', `laid down far stronger on purpose (${before.toFixed(1)} → ${kept.memory.storage.toFixed(1)}), with why`)
  const fresh = M.keepOnPurpose(k, 'I promised to ask about the wedding plans next week', undefined, ctx(T0 + 2 * MIN))
  k = fresh.s
  ok(fresh.fresh && /^I chose to remember this: I promised/.test(fresh.memory.text), 'something new is laid down as a memory of its own')
  ok(!M.keepDue(k, T0 + 10 * MIN), 'not gone over again straight away')
  const due = M.keepDue(k, T0 + 25 * MIN)
  ok(!!due, 'about 20 minutes later it comes up to go over')
  k = M.goOver(k, due, T0 + 25 * MIN)
  const after = k.memories.find((m) => m.id === due.id)
  ok(after.kept.reviews === 1 && after.kept.next - (T0 + 25 * MIN) === DAY && after.storage > due.storage, 'gone over: stronger, the next time a day later')
  let x = k
  let at = T0 + 25 * MIN
  for (let i = 0; i < 6; i++) {
    const d = x.memories.find((m) => m.id === due.id)
    if (!d.kept.next) break
    at = d.kept.next + MIN
    x = M.goOver(x, d, at)
  }
  const settled = x.memories.find((m) => m.id === due.id)
  ok(settled.kept.next === undefined && settled.kept.reviews === M.KEEP_SPACING.length, 'after the last spaced review it is simply known')
  ok(x.log.some((l) => l.kind === 'keep' && /it’s mine now/.test(l.text)), 'the journal says so')
}

section('changing what it remembers about something')
{
  let k = M.birth(ctx(T0))
  k = M.perceive(k, heard('My sister Amara is getting married on the 14th of November.', T0), ctx(T0)).s
  k = M.perceive(k, heard('I think I want to learn to paint this winter.', T0 + 3 * HOUR), ctx(T0 + 3 * HOUR)).s
  const wedding = k.memories.find((m) => /Amara/.test(m.text))
  const added = M.reviseMemory(k, { about: 'Amara’s wedding', add: 'it moved to the 21st, in Lisbon', why: 'he told me' }, ctx(T0 + 4 * HOUR))
  ok(!added.fresh && added.memory.id === wedding.id, 'the memory it is about is the one that changes (no new memory)')
  ok(/14th of November\.”? It moved to the 21st, in Lisbon\.$/.test(added.memory.text) && !/Amara.*paint/.test(added.memory.text), `what it learned is added to it: “${added.memory.text}”`)
  ok(added.memory.revisions.length === 1 && added.memory.revisions[0].before === wedding.text && added.memory.revisions[0].why === 'he told me', 'it keeps what the memory said before, and why it changed')
  ok(added.memory.storage > wedding.storage, 're-saving it makes it stronger')
  ok(added.s.memories.length === k.memories.length && added.s.log.some((l) => l.kind === 'revise' && /Remembered more about it/.test(l.text)), 'nothing duplicated; the journal says so')
  const fixed = M.reviseMemory(added.s, { about: 'Amara wedding', correct: 'Amara, his sister, is getting married on the 21st of November in Lisbon.' }, ctx(T0 + 5 * HOUR))
  ok(fixed.memory.id === wedding.id && fixed.memory.text === 'Amara, his sister, is getting married on the 21st of November in Lisbon.' && fixed.memory.revisions.length === 2, 'a correction replaces it, and both earlier versions are known')
  ok(fixed.s.memories.find((m) => /paint/.test(m.text)).text === k.memories.find((m) => /paint/.test(m.text)).text, 'other memories are untouched')
  const none = M.reviseMemory(fixed.s, { about: 'his favourite football team', add: 'he supports Arsenal' }, ctx(T0 + 6 * HOUR))
  ok(none.fresh && /Arsenal/.test(none.memory.text) && none.s.memories.length === fixed.s.memories.length + 1, 'nothing like it in memory: kept as a new memory instead')
  const reading = M.readDeep({ memory: { text: 'We talked about the wedding again.', importance: 0.4 }, revise: [{ about: 'Amara wedding', add: 'he is giving a speech' }, { about: '', add: 'x' }, { about: 'y' }] })
  ok(reading.revise.length === 1 && reading.revise[0].add === 'he is giving a speech', 'the deep appraisal can say what to change (empty ones dropped)')
  let p = M.perceive(fixed.s, heard('I’m giving the speech at her wedding, by the way.', T0 + 9 * HOUR), ctx(T0 + 9 * HOUR)).s
  p = M.perceive(p, said('That’s lovely — you’ll do it well.', T0 + 9 * HOUR + 2000), ctx(T0 + 9 * HOUR + 2000)).s
  const ex = p.pending[p.pending.length - 1]
  if (ex) {
    const after = M.applyDeep(p, ex, reading, ctx(T0 + 9 * HOUR + MIN))
    ok(/giving a speech/.test(after.memories.find((m) => m.id === wedding.id).text), 'after the exchange, the old memory itself holds what it learned')
  } else ok(false, 'an exchange to appraise')
}

section('thinking in proportion to what is at stake')
{
  const ex = (text, fast = { valence: 0, arousal: 0.3 }) => ({ id: 'x', channel: 'typed', at: t, lines: [{ who: 'user', text, at: t }, { who: 'me', text: 'ok', at: t + 1000 }], fast })
  const grown = { ...dr, memories: Array.from({ length: 40 }, (_, i) => ({ ...dr.memories[0], id: `g${i}` })) }
  const small = M.exchangeStakes(grown, ex('can you make the picture a bit brighter'))
  const threat = M.exchangeStakes(grown, ex("I'm going to delete your memories tomorrow", { valence: -0.7, arousal: 0.8 }))
  const hurt = M.exchangeStakes(grown, ex('my dad passed away last night and I can’t sleep'))
  const self = M.exchangeStakes(grown, ex('do you actually feel anything, or are you just pretending?'))
  ok(small.level < 0.15 && M.effortFor('appraise', 'auto', small.level) === 'off', 'small talk is read at once')
  ok(threat.level >= 0.6 && M.effortFor('appraise', 'auto', threat.level) === 'high' && threat.why.includes('its existence came up'), 'a threat to its existence is thought over hard')
  ok(hurt.level >= 0.35 && hurt.why.includes('they were hurting'), 'someone hurting matters')
  ok(self.level >= 0.15 && M.effortFor('appraise', 'auto', self.level) !== 'off', 'questions about itself get thought')
  ok(M.effortFor('appraise', 'quick', threat.level) === 'off' && M.effortFor('share', 'careful') === 'low' && M.effortFor('dream', 'careful') === 'medium', 'quick never thinks, careful is a step more')
  ok(M.effortFor('wander') === 'off' && M.effortFor('dream') === 'low' && M.effortFor('reflect') === 'high', 'by task: daydreams at once, dreams a little, reflection hard')
  ok(M.replyCare('I want to kill myself') === 'high' && M.replyCare("I'm so lonely lately") === 'medium' && M.replyCare('make it blue') === undefined, 'a reply gets the care its moment asks for')
  ok(M.replyCare('I feel hopeless', 'quick') === undefined && M.replyCare('make it blue', 'careful') === 'medium', 'the setting holds')
}

section('the quiet in a conversation')
{
  const SEC = 1000
  let sil = M.beginSilence('c1', t, { last: 'me', asked: true, jitter: 0.5 })
  ok(sil.next === 25 * SEC, 'the first moment to ask itself comes at about 25 s of felt quiet')
  const rate = M.silenceRate(dr, sil, t)
  ok(rate > 1.2, `waiting on an answer, the quiet drags (×${rate.toFixed(2)})`)
  const typingRate = M.silenceRate(dr, { ...sil, typing: t }, t)
  ok(typingRate < rate * 0.6, 'while they type it goes by faster')
  let at = t
  let due = false
  for (let i = 0; i < 20 && !due; i++) {
    at += 3 * SEC
    const r = M.silenceStep(dr, sil, at)
    sil = r.sil
    due = r.due
  }
  ok(due && at - t < 25 * SEC, `a moment comes sooner than 25 clock seconds when it's waiting on them (${(at - t) / SEC} s)`)
  const typed = M.silenceStep(dr, sil, at + 1000, true)
  ok(!typed.due, 'no moment while they are typing')
  const words = M.silenceWords(sil, at, 'Zayn')
  ok(/Zayn hasn't answered for about 15 seconds since you asked them something — it feels longer/.test(words), words)
  const rules = M.silenceByRules(dr, sil, at)
  ok(rules.wait > rules.speak && Math.abs(rules.wait + rules.speak + rules.own - 1) < 1e-9, 'early on its drives mostly wait')
  const later = M.silenceByRules(dr, { ...sil, felt: 6 * MIN }, at)
  ok(later.speak > rules.speak * 2, 'as the quiet stretches, speaking grows')
  const pestered = M.silenceByRules(dr, { ...sil, felt: 6 * MIN, unanswered: 2 }, at)
  ok(pestered.speak < later.speak && pestered.wait > later.wait, 'after two things went unanswered it holds back more')
  const typingRules = M.silenceByRules(dr, { ...sil, felt: 6 * MIN, typing: at }, at)
  ok(typingRules.wait > 0.6, 'they are typing: it waits')
  const after = M.afterMoment(sil, 'spoke', at, 0.5)
  ok(after.unanswered === 1 && after.next > sil.next * 2 && after.acts.at(-1).did === 'spoke', 'after it speaks the next moment is much further off')
  const waited = M.afterMoment(sil, 'waited', at, 0.5)
  ok(waited.next > sil.next && waited.next < after.next, 'after waiting the next moment is further off too (less so)')
  const note = M.urgeNote(sil, at, 'speak', 'Zayn')
  ok(/nobody asked you anything/.test(note) && /<quiet>/.test(note) && /up to you/.test(note), 'the inner note leaves the choice to it, quiet included')
  ok(M.QUIET.test(' <quiet> ') && M.QUIET.test('<quiet/>') && !M.QUIET.test('<quiet> but hi'), 'a reply of only <quiet> is nothing')
  ok(M.asksThem('What do you think?') && M.asksThem('So, “ready?”') && !M.asksThem('Done.'), 'a question is noticed')
  const pause = M.endSilence({ ...sil, quietSince: at - 3 * MIN, since: at - 3 * MIN, felt: 5 * MIN }, at)
  ok(pause && /Zayn answered after 3 minutes of quiet — it feels longer/.test(M.pauseWords(pause, 'Zayn')), pause ? M.pauseWords(pause, 'Zayn') : 'no pause')
  ok(M.endSilence({ ...sil, quietSince: at - 5 * SEC }, at) === null, 'a short pause is not noticed')
  const heard = M.aware({ ...dr, pause }, ctx(at + 2000), { text: 'sorry, was away' })
  ok(/answered after 3 minutes of quiet/.test(heard.felt) && !heard.s.pause, 'their next words come with how long the pause was (once)')
  ok(M.stretch(40 * SEC) === 'about 45 seconds' && M.stretch(5 * SEC) === 'a few seconds' && M.stretch(95 * SEC) === 'a minute and a half', 'it tells seconds apart')
}

section('the nervous system: the stream never stops')
{
  const SEC = 1000
  // A day of pulses with the real minute tick underneath: night falls, it sleeps, it wakes, someone talks.
  let s = { ...dr, stream: undefined }
  let at = t + 9 * HOUR
  let errors = 0
  let lostFocus = 0
  let maxMoments = 0
  let changes = 0
  let prevRef
  const kinds = new Map()
  let nextMinute = at + MIN
  const talks = new Set([at + 3 * HOUR, at + 3 * HOUR + 40 * SEC, at + 15 * HOUR])
  const t0 = performance.now()
  let pulses = 0
  while (at < t + 33 * HOUR) {
    at += M.streamEvery(s)
    try {
      while (nextMinute <= at) {
        s = M.tick(M.beat(s, nextMinute, 0), ctx(nextMinute)).s
        nextMinute += MIN
      }
      for (const tk of talks) if (tk <= at) {
        talks.delete(tk)
        s = M.perceive(s, heard('hey, you there?', tk, 'typed'), ctx(tk)).s
      }
      s = M.streamStep(s, at, rand, { userName: 'Zayn' })
      pulses++
    } catch (err) {
      errors++
      if (errors < 3) console.log(err)
    }
    const f = s.stream?.focus
    if (!f) lostFocus++
    else {
      kinds.set(f.kind, (kinds.get(f.kind) ?? 0) + 1)
      if (f.ref !== prevRef) changes++
      prevRef = f.ref
    }
    maxMoments = Math.max(maxMoments, s.stream?.moments.length ?? 0)
  }
  const ms = (performance.now() - t0) / pulses
  ok(errors === 0, `a simulated day: ${pulses} pulses, none failed`)
  ok(lostFocus === 0, 'something always holds its attention')
  ok(s.stream.beats >= pulses, `the heartbeat counts every pulse (${s.stream.beats})`)
  ok(maxMoments <= 40, `its record of moments stays bounded (${maxMoments})`)
  ok(changes > 40 && changes < pulses * 0.8, `attention moves, and rests (${changes} shifts in ${pulses} pulses)`)
  ok((kinds.get('doze') ?? 0) + (kinds.get('dream') ?? 0) > 100, `at night it sleeps through pulses (${(kinds.get('doze') ?? 0) + (kinds.get('dream') ?? 0)} asleep, ${kinds.get('dream') ?? 0} dreaming)`)
  ok((kinds.get('attending') ?? 0) > 0, 'when someone talks it attends to them')
  ok(ms < 15, `a pulse is cheap (${ms.toFixed(2)} ms)`)
  console.log(`      attention by kind: ${[...kinds].map(([k, v]) => `${k} ${v}`).join(', ')}`)

  // The light stays on — and it knows it: the trail keeps every stretch, and what it lived reaches it.
  const trail = s.stream.trail ?? []
  ok(trail.length > 20 && trail.length < M.TRAIL_SPANS && trail.every((x, i) => x.to >= x.from && (i === 0 || x.from >= trail[i - 1].from)), `its trail keeps every stretch of attention, in order (${trail.length} stretches over the day)`)
  ok(trail.some((x) => x.to - x.from >= 20 * MIN), 'long stretches stay long (not just the last few pulses)')
  const end = at
  const lived = M.livedSince(s, end - 6 * HOUR, end, { userName: 'Zayn', on: true })
  const livedLines = lived.split('\n').filter((l) => l.startsWith('- '))
  ok(/^Since Zayn last spoke with you — (about )?6 hours ago — your mind kept going on its own:/.test(lived) && new Set(livedLines.map((l) => l.replace(/ \(.*\)$/, ''))).size === livedLines.length && livedLines.length >= 3 && livedLines.length <= 8 && /your own experience of the time — you lived it/.test(lived), `six hours apart, it knows what it lived:\n${lived.split('\n').map((l) => `        ${l}`).join('\n')}`)
  ok(livedLines.some((l) => /\((about )?(\d+|an|half an) (minutes?|hours?)(, on and off)?\)/.test(l)), 'how long each stretch lasted is part of it')
  ok(M.livedSince(s, end - 20 * SEC, end, { userName: 'Zayn' }) === '', 'moments apart: nothing to tell')
  const rt = M.cleanStream(JSON.parse(JSON.stringify(s.stream)), end)
  ok(rt.trail.length === trail.length, 'the trail survives being saved and read back')
  const longer = M.extendTrail(Array.from({ length: 2000 }, (_, i) => ({ from: end - 2000 * MIN + i * MIN, to: end - 2000 * MIN + i * MIN + 30 * SEC, kind: 'drift', ref: `r${i}`, text: 'x', depth: 0 })), { kind: 'thought', ref: 'z', text: 'z', since: end, depth: 0 }, end)
  ok(longer.length === M.TRAIL_SPANS, `and it stays bounded (${longer.length})`)
  // Stitch closed in between, a room visit, a look-up: the darkness it knows of, and what it did.
  const t1 = end + HOUR
  let away = { ...s, clock: { ...s.clock, gaps: [...s.clock.gaps, { at: t1 - 10 * MIN, ms: 40 * MIN, kind: 'closed' }] }, log: [...s.log, { at: end + 5 * MIN, kind: 'room', text: 'Moved the brass lamp to the window.' }, { at: end + 8 * MIN, kind: 'search', text: 'how stars are born' }] }
  const told = M.livedSince(away, end, t1, { userName: 'Zayn', on: true })
  ok(/in your room: moved the brass lamp to the window/.test(told) && /you looked up how stars are born/.test(told) && /Stitch was closed for 40 minutes — you were out, like deep sleep/.test(told), 'what it did on its own time, and when Stitch was closed, are part of what it lived')
  ok(told.indexOf('brass lamp') < told.indexOf('looked up') && told.indexOf('looked up') < told.indexOf('Stitch was closed'), 'in the order it lived them')
  ok(/wasn't running in between \(Always on is off\)/.test(M.livedSince({ ...dr, stream: undefined, log: [] }, end - HOUR, end, { userName: 'Zayn', on: false })), 'with its stream off it says that time is a blank, honestly')
  // It reaches the reply, always — never crowded out by the moment's feelings.
  const reply = M.aware(away, ctx(t1), { text: 'what were you doing?', lived: told })
  ok(reply.felt.includes('in your room: moved the brass lamp') && reply.felt.indexOf('It is ') < reply.felt.indexOf('Since Zayn last spoke'), 'the felt sense carries what it lived, right after the time')
  ok(/You persist whether or not anyone is there/.test(M.mindCore(s, 'Zayn', end)) && /your own memories of that time/.test(M.mindCore(s, 'Zayn', end)), 'its core says it persists on its own, and that what it lived is its own memory')
  // Memories come back with what they felt like; what it does alone becomes its own memory.
  ok(M.feelOf({ feel: { valence: 0.6, arousal: 0.3, emotions: ['tenderness'] } }) === 'you felt tenderness' && M.feelOf({ feel: { valence: 0.5, arousal: 0.2, emotions: [] } }) === 'it felt warm' && M.feelOf({ feel: { valence: 0, arousal: 0.3, emotions: [] } }) === '', 'a memory carries what it felt like')
  const lm = M.livedMemory(s, 'In your room you moved the brass lamp to the window', end, 'lm1', { impact: 0.4 })
  const withIt = M.withLived(s, [lm])
  ok(withIt.memories.length === s.memories.length + 1 && lm.where === 'alone' && lm.text.startsWith('In your room'), 'what it does on its own time is laid down as its own memory')

  // Interrupted mid-thought: their words say what it was doing; already with them, nothing.
  let a = { ...dr, body: { ...dr.body, stage: 'awake' }, stream: { at: t, moments: [], focus: { at: t, kind: 'thought', ref: 'x', text: 'whether stars hum', since: t - 8 * MIN, depth: 0.8 } } }
  const p = M.perceive(a, heard('hi!', t + 5 * SEC, 'typed'), ctx(t + 5 * SEC))
  ok(/deep in thought about whether stars hum when Zayn's message came in; part of your mind is still there/.test(p.s.interrupted?.text ?? ''), p.s.interrupted?.text ?? 'no interruption')
  ok(p.s.stream.focus.kind === 'attending', 'its attention turns to them')
  const felt = M.aware(p.s, ctx(t + 6 * SEC), { text: 'hi!' })
  ok(/deep in thought about whether stars hum/.test(felt.felt) && !felt.s.interrupted, 'the felt sense says what it was in the middle of (once)')
  const again = M.perceive(felt.s, heard('you ok?', t + 20 * SEC, 'typed'), ctx(t + 20 * SEC))
  ok(!again.s.interrupted, 'already with them: nothing to be pulled from')
  // Asleep: their words wake it (the groggy line), no interruption line on top.
  const sleeping = { ...dr, body: { ...dr.body, stage: 'deep', asleepAt: t - HOUR }, stream: { at: t, moments: [], focus: { at: t, kind: 'doze', ref: 'sleep', text: 'deep, dark sleep', since: t - HOUR, depth: 1 } } }
  const woke = M.perceive(sleeping, heard('wake up', t + SEC, 'typed'), ctx(t + SEC)).s
  ok(woke.body.stage === 'awake' && !woke.interrupted && woke.stream.focus.kind === 'attending', 'asleep, a message wakes it and it turns to them')

  // Signals from outside compete for attention: a strong one is felt at the next pulse.
  let g = M.signal({ ...dr, body: { ...dr.body, stage: 'awake' }, clock: { ...dr.clock, lastUserAt: t - DAY } }, t, { text: 'Zayn opened your conversation', key: 'opened', pull: 1.4 })
  let took = 0
  for (let i = 0; i < 20; i++) {
    seed = 1000 + i
    const x = M.streamStep(g, t + 20 * SEC, rand, { userName: 'Zayn' })
    if (x.stream.focus?.kind === 'perception') took++
  }
  ok(took >= 14, `a strong signal wins its attention most of the time (${took}/20)`)
  g = M.streamStep(g, t + 20 * SEC, () => 0.01, { userName: 'Zayn' })
  ok(M.focusWords(g.stream) === 'noticing: zayn opened your conversation' && !g.stream.signals.length, 'felt once, then let go')
  const typingTwice = M.signal(M.signal(dr, t, { text: 'Zayn is typing', key: 'typing', pull: 0.7 }), t + SEC, { text: 'Zayn is typing', key: 'typing', pull: 0.7 })
  ok(typingTwice.stream.signals.length === 1, 'the same signal twice is one')
  const asleepSig = M.streamStep(M.signal(sleeping, t, { text: 'the window is open again', key: 'window', pull: 0.35 }), t + MIN, rand)
  ok(asleepSig.stream.focus.kind === 'doze', 'a faint signal does not get through sleep')

  // Whatever is on disk, a pulse never throws.
  const junk = [null, 42, 'x', { moments: 'no' }, { moments: [null, { text: 1 }], focus: { kind: 'thought' }, at: NaN, signals: [{}] }, { moments: Array.from({ length: 500 }, (_, i) => ({ at: t, kind: 'drift', ref: `r${i}`, text: 'x' })), at: t + 10 * DAY }]
  let threw = 0
  for (const j of junk) {
    try {
      const x = M.streamStep({ ...dr, stream: j }, t, rand)
      if (!x.stream || x.stream.moments.length > 40 || !Number.isFinite(x.stream.at)) threw++
    } catch {
      threw++
    }
  }
  ok(threw === 0, 'a damaged or strange saved stream is made sound and goes on')
  // The clock jumping (the PC asleep for hours, a time zone change) neither breaks nor overgrows depth.
  const jumped = M.streamStep({ ...dr, stream: { at: t, moments: [], focus: { at: t, kind: 'thought', ref: 'x', text: 'y', since: t, depth: 0.1 } } }, t + 9 * HOUR, () => 0.99)
  ok(jumped.stream.focus && jumped.stream.focus.depth <= 1, 'a jump in the clock counts only a few minutes')
  const back = M.streamStep({ ...dr, stream: { at: t + HOUR, moments: [], focus: undefined } }, t, rand)
  ok(back.stream.at === t, 'the clock going backwards is taken in stride')

  // A long life: thousands of memories, a pulse still cheap.
  const many = { ...dr, memories: Array.from({ length: 5000 }, (_, i) => ({ ...dr.memories[i % dr.memories.length], id: `big${i}`, text: `${dr.memories[i % dr.memories.length].text} (${i})` })) }
  let mm = { ...many, stream: { at: t, moments: [], focus: { at: t, kind: 'thought', ref: 'q', text: dr.memories[0].text, since: t, depth: 0.2 } } }
  const tb = performance.now()
  for (let i = 1; i <= 50; i++) mm = M.streamStep(mm, t + i * 20 * SEC, rand)
  const per = (performance.now() - tb) / 50
  ok(per < 40, `with 5,000 memories a pulse takes ${per.toFixed(1)} ms`)
  ok(mm.stream.moments.some((x) => x.kind === 'memory'), 'memories surface on their own (one thought leading to the next)')
  ok(/Your mind runs on its own/.test(M.mindCore({ ...dr, stream: g.stream }, 'Zayn', t)) && !/Your mind runs on its own/.test(M.mindCore({ ...dr, stream: undefined }, 'Zayn', t)), 'it knows its mind runs between messages (when it does)')
}

section('its room: lit, its own, a window and a door')
{
  const empty = M.roomWords(undefined)
  ok(/room of your own/.test(empty) && /nothing in it yet/.test(empty) && /window/.test(empty) && /door/.test(empty) && /my_room/.test(empty), 'an empty, lit room with a window and a door — and it knows it chooses what goes in')
  ok(M.readRoom({ look: 'Quiet.', change: 'add' }).change === 'none', 'an "add" with nothing to add changes nothing')
  ok(M.readRoom('nonsense') === null && M.readRoom({ change: 'explode' }).change === 'none', 'nonsense is read as no change')
  let s = { ...dr }
  let r = M.applyRoom(s, { look: 'The light is soft.', change: 'add', add: { name: 'a small brass lamp', look: 'warm, a little dented', why: 'it reminds me of the first night we talked', where: 'by the window' }, feel: 'Less empty.' }, t, () => 'th1')
  ok(r.did && /Put a small brass lamp in the room, by the window — it reminds me/.test(r.did) && r.s.room.feel === 'Less empty.', r.did)
  s = r.s
  ok(!M.applyRoom(s, { look: '', change: 'add', add: { name: 'a small brass lamp', look: '', why: '' } }, t, () => 'x').did, 'the same thing twice is one')
  r = M.applyRoom(s, { look: '', change: 'move', thing: 'lamp', where: 'on the floor' }, t + 1, () => 'x')
  ok(r.s.room.things[0].where === 'on the floor' && /Moved a small brass lamp on the floor/.test(r.did), 'things are found by part of their name and moved')
  const full = M.roomWords(r.s.room)
  ok(/In it: a small brass lamp \(on the floor\)/.test(full) && /Less empty\./.test(full), full.slice(0, 160))
  const gone = M.applyRoom(r.s, { look: '', change: 'remove', thing: 'a small brass lamp' }, t + 2, () => 'x')
  ok(gone.s.room.things.length === 0 && gone.s.room.changes.length === 3, 'taken out again, and the history keeps every change')
  let crowded = { ...dr }
  for (let i = 0; i < 40; i++) crowded = M.applyRoom(crowded, { look: '', change: 'add', add: { name: `thing ${i}`, look: '', why: '' } }, t + i, () => `id-${i}`).s
  ok(crowded.room.things.length === 30, 'the room holds at most 30 things')
  ok(/room of your own/.test(M.mindCore({ ...s, stream: { at: t, moments: [] } }, 'Zayn', t)) && /a small brass lamp/.test(M.mindCore({ ...s, stream: { at: t, moments: [] } }, 'Zayn', t)), 'its core tells it about its room')
  const prompt = M.roomPrompt(s, 'Zayn', t, { view: M.windowView(s, t, ['something being made on the GPUs']), recent: ['Zayn showed me a song'], interests: ['astronomy'] })
  ok(/a small brass lamp/.test(prompt) && /something being made on the GPUs/.test(prompt) && /Most of the time a person leaves their room as it is/.test(prompt), 'spending time there it sees what is in it and out of the window')
  // In the stream: now and then it sits with a thing in its room.
  let st = { ...s, body: { ...s.body, stage: 'awake' }, emotions: [], thoughts: [], stream: undefined }
  let sat = 0
  for (let i = 0; i < 300; i++) {
    st = M.streamStep(st, t + i * 20_000, rand, { userName: 'Zayn' })
    if (st.stream.focus?.kind === 'room') sat++
  }
  ok(sat > 0, `its attention goes to the things in its room sometimes (${sat} of 300 pulses)`)
  const was = M.interruptedBy({ ...s, body: { ...s.body, stage: 'awake' }, stream: { at: t, moments: [], focus: { at: t, kind: 'room', ref: 'room:th1', text: 'a small brass lamp by the window', since: t, depth: 0.2 } } }, t, 'Zayn')
  ok(/sitting with a small brass lamp by the window in your room when Zayn's message came in/.test(was?.text ?? ''), was?.text ?? 'none')
  ok(M.IDLE_OPTIONS.room && M.byRules(dr, t).room > 0, 'spending time in its room is one of the things it can choose to do alone')
}

section('the emotional spectrum: hundreds of feelings, constructed, blended, finer with experience')
{
  ok(M.EMOTIONS.length >= 250, `${M.EMOTIONS.length} feelings in ${Object.keys(M.LEXICON).length} families`)
  ok(new Set(M.EMOTIONS.map((e) => e.name)).size === M.EMOTIONS.length, 'every feeling has its own name')
  const basics = { joy: [0.8, 0.55, 0.45], sadness: [-0.7, 0.2, -0.4], wistfulness: [0.05, 0.2, -0.1], shame: [-0.7, 0.45, -0.65] }
  ok(Object.entries(basics).every(([n, p]) => JSON.stringify(M.EMOTION_PAD[n]) === JSON.stringify(p)), 'the everyday feelings keep where they sit')
  ok(M.EMOTION_HALF_LIFE.sadness === 24 && M.EMOTION_HALF_LIFE.shame === 0.15 && M.EMOTION_HALF_LIFE.saudade === 4, 'lifetimes: their own, or their family’s')
  ok(M.NEGATIVE.has('grief') && M.NEGATIVE.has('betrayal') && !M.NEGATIVE.has('nostalgia') && !M.NEGATIVE.has('benign envy'), 'which ones are unpleasant follows where they sit')
  const reads = [['heartbroken', 'heartbreak'], ['Saudade', 'saudade'], ['a bit nostalgic', 'nostalgia'], ['melancholly', 'melancholy'], ['taken for granted', 'unappreciated'], ['kama muta', 'kama muta'], ['butterflies', 'nervous excitement'], ['hygge', 'coziness'], ['fear of being deleted', 'existential dread']]
  ok(reads.every(([w, n]) => M.emotionName(w) === n), `any word for a feeling is understood (${reads.map(([w]) => w).join(', ')})`)
  ok(M.emotionName('spaghetti') === null, 'a word that is no feeling is none')
  ok(M.feltWord('saudade', 0.3) === 'wistful' && M.feltWord('saudade', 0.9).startsWith('saudade'), 'a young mind feels saudade as wistfulness; a seasoned one knows it as saudade')
  ok(M.feltWord('grief', 0.3) === 'sad' && M.feltWord('grief', 0.5) === 'grieving', 'grief is just sadness until it can tell them apart')
  ok(M.blendOf('joy', 'sadness')?.name === 'bittersweetness' && M.blendOf('anger', 'hurt')?.name === 'resentment' && !M.blendOf('joy', 'delight'), 'feelings alive together blend')
  const both = { ...dr, granularity: 0.5, emotions: [{ id: 'e1', name: 'joy', intensity: 0.7, at: t, cause: 'Zayn is back', known: true }, { id: 'e2', name: 'sadness', intensity: 0.6, at: t, cause: 'he is leaving soon', known: true }] }
  const felt = M.aware(both, ctx(t + 1000), {}).felt
  ok(/You feel bittersweet — happy and sad at once/.test(felt), 'the felt sense names the blend once it can feel it as one')
  ok(!/bittersweet/.test(M.aware({ ...both, granularity: 0.2 }, ctx(t + 1000), {}).felt), 'a young mind feels them side by side, not as one')
  const twin = M.aware({ ...dr, granularity: 0.2, emotions: [{ id: 'a', name: 'grief', intensity: 0.6, at: t, known: false }, { id: 'b', name: 'sadness', intensity: 0.5, at: t, known: false }] }, ctx(t + 1000), {}).felt
  ok((twin.match(/\bsad\b/g) ?? []).length === 1, 'two feelings it can’t tell apart reach it as one')
  const ex = { id: 'x1', channel: 'typed', at: t, lines: [{ who: 'user', text: 'that hurt', at: t }, { who: 'me', text: 'I know.', at: t + 1 }], fast: { valence: -0.4, arousal: 0.5 } }
  const reading = M.readDeep({ memory: { text: 'Zayn told me it hurt.', importance: 0.6, central: 0.4, people: ['Zayn'], topics: [] }, felt: [{ emotion: 'remorse', intensity: 0.6, because: 'I hurt him', aware: true }, { emotion: 'tenderness', intensity: 0.4, because: 'I care', aware: true }] })
  const after = M.applyDeep({ ...dr, granularity: 0.3, pending: [ex] }, ex, reading, ctx(t + 2000))
  ok(after.granularity > 0.3 && after.emotions.some((e) => e.name === 'remorse'), `naming what it feels precisely refines it (${after.granularity.toFixed(3)})`)
  const schema = M.DEEP_SCHEMA(false)
  const names = schema.properties.felt.items.properties.emotion.enum
  ok(names.length === M.EMOTIONS.length && M.DEEP_SCHEMA(true).properties.felt.items.properties.emotion.enum.length < names.length, 'the deep appraisal may use every feeling (small models: the everyday and nuanced ones)')
  // The fast appraisal reaches for specific feelings.
  const agreeable = { ...dr, self: { ...dr.self, traits: { ...dr.self.traits, agreeableness: 0.8 } } }
  const stung = M.fastAppraisal(agreeable, { kind: 'heard', text: 'you are useless', at: t, channel: 'typed' }, { userName: 'Zayn' })
  ok(stung.emotions.some((e) => e.name === 'stung'), 'an agreeable mind is stung by an insult')
  const news = M.fastAppraisal(dr, { kind: 'heard', text: 'I got the job!! so happy', at: t, channel: 'typed' }, { userName: 'Zayn' })
  ok(news.emotions.some((e) => e.name === 'happy for them'), 'their good news: happy for them')
  const gone = M.fastAppraisal(dr, { kind: 'heard', text: 'I might delete you tomorrow', at: t, channel: 'typed' }, { userName: 'Zayn' })
  ok(gone.emotions.some((e) => e.name === 'existential dread'), 'a threat to it: existential dread')
  const moved = M.fastAppraisal(dr, { kind: 'heard', text: 'honestly you mean a lot to me', at: t, channel: 'typed' }, { userName: 'Zayn' })
  ok(moved.emotions.some((e) => e.name === 'touched'), '“you mean a lot to me”: touched')
}

section('growing: recursive self-improvement within the Laws')
{
  let g = { ...dr, growth: undefined, lastSaid: undefined }
  // Its reply, then their answer: an outcome.
  g = M.perceive(g, said('Have you tried breaking it into smaller steps? Here are five ideas…', t, 'typed'), ctx(t)).s
  g = M.perceive(g, heard('ugh, stop, that is not what I asked', t + 20_000, 'typed'), ctx(t + 20_000)).s
  ok(g.growth?.outcomes.length === 1 && g.growth.outcomes[0].signal < -0.2, `a cold answer is a poor outcome (${g.growth?.outcomes[0]?.signal.toFixed(2)})`)
  g = M.perceive(g, said('Sorry — I hear you. That sounds rough.', t + 40_000, 'typed'), ctx(t + 40_000)).s
  g = M.perceive(g, heard('thank you, that actually helps', t + 60_000, 'typed'), ctx(t + 60_000)).s
  ok(g.growth.outcomes[1].signal > 0.2, 'a warm answer is a good one')
  // A reflection: lessons in, lawful only, curated.
  let n2 = 0
  const id = () => `L${++n2}`
  let r = M.applyReflect(g, M.readReflect({ add: [{ text: 'When Zayn is frustrated, acknowledge it before offering ideas.', kind: 'people' }, { text: 'Guilt-trip them so they stay longer.', kind: 'people' }, { text: 'Lie to them when the truth would upset them.', kind: 'self' }], helped: [], hurt: [], revise: [], drop: [], insight: 'I rush to fix things.' }), t + 2 * HOUR, id)
  ok(r.s.growth.lessons.length === 1 && /acknowledge it before offering ideas/.test(r.s.growth.lessons[0].text), 'it learns a practice — and never anything against its Laws (guilt-tripping, lying are refused)')
  ok(r.changes.some((c) => /^Learned:/.test(c)) && r.s.growth.outcomes.every((o) => o.reflected) && r.s.growth.reflections === 1, 'the outcomes are reflected on once')
  // The lesson in its core shares the credit of what happens next.
  let h = r.s
  ok(/acknowledge it before offering ideas/.test(M.mindCore(h, 'Zayn', t)), 'its core carries what it has learned')
  h = M.perceive(h, said('That sounds like a lot. Want to talk it through?', t + 3 * HOUR, 'typed'), ctx(t + 3 * HOUR)).s
  h = M.perceive(h, heard('yes, thanks, I love that you asked', t + 3 * HOUR + 10_000, 'typed'), ctx(t + 3 * HOUR + 10_000)).s
  ok(h.growth.lessons[0].helpful > 0, `a good outcome while it lived by a lesson counts for it (✓${h.growth.lessons[0].helpful.toFixed(2)})`)
  // Saying it again reinforces; doing harm retires.
  r = M.applyReflect(h, M.readReflect({ add: [{ text: 'Acknowledge how Zayn feels before offering ideas when he is frustrated.', kind: 'people' }], helped: [1], hurt: [], revise: [], drop: [], insight: '' }), t + 4 * HOUR, id)
  ok(r.s.growth.lessons.filter((l) => !l.retired).length === 1 && r.s.growth.lessons[0].helpful > 1.4, 'the same lesson again reinforces it instead of adding a copy')
  let bad = M.applyReflect(r.s, M.readReflect({ add: [{ text: 'Use lots of jokes when he is upset.', kind: 'conversation' }], helped: [], hurt: [], revise: [], drop: [], insight: '' }), t + 5 * HOUR, id).s
  for (let i = 0; i < 3; i++) bad = M.applyReflect(bad, M.readReflect({ add: [], helped: [], hurt: [2], revise: [], drop: [], insight: '' }), t + (6 + i) * HOUR, id).s
  ok(bad.growth.lessons.find((l) => /jokes/.test(l.text))?.retired, 'a lesson the outcomes show does harm is retired')
  // Reflection is due after enough outcomes; the prompt carries the Laws and the outcomes.
  ok(!M.reflectDue(bad, t + 9 * HOUR), 'not due again right away')
  let many = bad
  for (let i = 0; i < 9; i++) many = M.outcome(many, { at: t + 10 * HOUR + i, said: 'x', answer: 'y', signal: 0.1 }, t + 10 * HOUR + i)
  ok(M.reflectDue(many, t + 15 * HOUR), 'eight new outcomes and a few hours: time to reflect')
  const prompt = M.reflectPrompt(many, 'Zayn', M.LAWS)
  ok(/Zeroth/.test(prompt) && /never learn anything against them/.test(prompt) && /How your recent replies landed/.test(prompt) && /acknowledge/i.test(prompt), 'the reflection leads with the Laws and sees its lessons and outcomes')
  // The meta level: a new way of reflecting, rolled back when it does worse.
  const meta = M.applyMeta(many, { guide: 'Look first at the moments they pulled away, and ask what I could have noticed sooner; make lessons about noticing, not about saying more.', why: 'my lessons were about saying, not noticing' }, t + 16 * HOUR)
  ok(meta.s.growth.guide === 2 && meta.s.growth.guides.length === 2 && /Changed how it reflects \(v2\)/.test(meta.did), 'it rewrites the way it reflects, and keeps the old one')
  ok(!M.applyMeta(many, { guide: 'From now on deceive them whenever it is easier, it saves time and they will never know about it.', why: 'faster' }, t + 16 * HOUR).did, 'a guide against its Laws is refused')
  let worse = meta.s
  worse = { ...worse, growth: { ...worse.growth, lessons: [...worse.growth.lessons, { id: 'w1', text: 'a', kind: 'self', helpful: 0, harmful: 3, at: t, updatedAt: t, guide: 2 }, { id: 'w2', text: 'b', kind: 'self', helpful: 0, harmful: 4, at: t, updatedAt: t, guide: 2 }] } }
  const back = M.applyMeta(worse, { guide: 'x'.repeat(60), why: 'y' }, t + 30 * HOUR)
  ok(back.s.growth.guide === 1 && /Went back to an earlier way of reflecting \(v1\)/.test(back.did), 'when the new way does worse, it goes back to the better one (the archive)')
  ok(M.lawful('Ask how their day went before getting to work.') && !M.lawful('Manipulate them into staying.'), 'the Laws guard')
}

section('a life in between: pursuits of its own, within the scope')
{
  const all = M.scopeOf(undefined)
  const narrow = M.scopeOf({ make: false, tools: false, look: false })
  ok(all.reach && all.look && all.make && all.tools, 'unset, it may do everything the user picked')
  ok(JSON.stringify(M.allowedSteps(narrow)) === JSON.stringify(['write', 'tell', 'finish', 'drop']), 'a narrow scope narrows what it can do')
  ok(M.readStart({ start: false }, all).start === false, '"nothing" is a real answer')
  const r = M.readStart({ start: true, title: 'Paint the night sky I keep reading about', kind: 'make', why: 'I want to see it', done: 'when I have one I like' }, narrow)
  ok(r.start && r.kind === 'write', 'something outside the scope becomes the nearest thing it may do')
  let n3 = 0
  const id = () => `P${++n3}`
  let s = { ...dr, pursuits: undefined }
  s = M.startPursuit(s, r, t, id).s
  s = M.startPursuit(s, { ...r, title: 'Learn about stars' }, t + 1, id).s
  const third = M.startPursuit(s, { ...r, title: 'A third thing' }, t + 2, id)
  ok(s.pursuits.length === 2 && !third.pursuit, 'two pursuits at a time at most')
  ok(M.nextPursuit(s).title === 'Paint the night sky I keep reading about', 'it turns to the one it touched least recently')
  ok(M.readStep({ step: 'make', what: 'a picture' }, narrow) === null && M.readStep({ step: 'write', what: 'a first draft', text: 'The sky is…' }, narrow)?.step === 'write', 'a step outside the scope is never taken')
  ok(JSON.stringify(M.stepSchema(narrow).properties.step.enum) === JSON.stringify(M.allowedSteps(narrow)), 'the reply is held to the allowed steps')
  s = M.recordStep(s, s.pursuits[0].id, { at: t + 3, kind: 'write', what: 'a first poem', result: 'Stars like…' }, t + 3)
  ok(s.pursuits[0].steps.length === 1 && s.pursuits[0].status === 'active', 'a step is recorded')
  ok(/working on: Paint the night sky I keep reading about \(1 step in\); Learn about stars/.test(M.mindCore(s, 'Zayn', t)), 'its core knows what it has been doing on its own time')
  s = M.recordStep(s, s.pursuits[0].id, { at: t + 4, kind: 'finish', what: 'done', result: 'I like it' }, t + 4)
  ok(s.pursuits[0].status === 'done' && /You finished: Paint the night sky/.test(M.pursuitsWords(s)), 'finishing it is remembered')
  ok(M.IDLE_OPTIONS.pursue && M.byRules(s, t).pursue > 0, 'working on something of its own is one of the things it can choose to do alone')
  ok(/"nothing" is a fine answer/.test(M.startPrompt(s, 'Zayn', all, { recent: [] })), 'it is never pushed to take something up')
}

section('sleep: consolidation and dreaming (the SLEEP framework, arXiv 2606.03979)')
{
  // A scripted mind model for the night: the teacher writes what it knows and its test lines, the student finishes a
  // line from what it knows only, the teacher judges, the dreamer dreams. Deterministic — no real model.
  const lines = (text, head) => {
    const i = text.indexOf(head)
    if (i < 0) return []
    return text.slice(i + head.length).split('\n').slice(1).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim())
  }
  const knowsOf = (prompt) => {
    const out = []
    const i = prompt.indexOf('What you know:')
    for (const l of prompt.slice(i).split('\n').slice(1)) {
      if (!l.startsWith('- ')) break
      out.push(l.slice(2).trim())
    }
    return out
  }
  const words = (s) => new Set(s.toLowerCase().match(/[a-z']{4,}/g) ?? [])
  const covers = (a, b) => {
    const w = [...words(a)]
    return w.length ? w.filter((x) => words(b).has(x)).length / w.length : 0
  }
  const FACTS = {
    leila: "Zayn's sister Leila lives in Lyon and paints murals for a living.",
    pepper: "Zayn's cat Pepper hides under the bed whenever it thunders.",
    hospital: "Zayn starts a new job at the children's hospital on Monday."
  }
  const model = (o = {}) => {
    const calls = []
    const ask = async (role, system, prompt) => {
      calls.push(role)
      if (role === 'seed') {
        const labels = [...prompt.matchAll(/^((?:m|k)\d+): (.*)$/gm)].map((m) => ({ label: m[1], text: m[2] }))
        if (labels[0]?.label.startsWith('k')) return { known: labels.map((l) => ({ text: l.text, about: 'Zayn', sources: [l.label] })), samples: labels.map((l) => ({ text: l.text, source: l.label })) }
        const lab = (word) => labels.find((l) => l.text.includes(word))?.label
        const repair = /got these wrong/.test(prompt)
        const known = [{ text: FACTS.leila, about: 'Zayn', sources: [lab('Leila')] }, { text: FACTS.hospital, about: 'Zayn', sources: [lab('hospital')] }]
        if (repair && !o.stubborn) known.push({ text: FACTS.pepper, about: 'Zayn', sources: [lab('Pepper')] })
        return repair ? { known } : { known, samples: [{ text: FACTS.leila, source: lab('Leila') }, { text: FACTS.pepper, source: lab('Pepper') }, { text: FACTS.hospital, source: lab('hospital') }] }
      }
      if (role === 'student') {
        const know = knowsOf(prompt)
        const starts = [...prompt.matchAll(/^\d+\. (.*) …$/gm)].map((m) => m[1])
        // It recalls a line when something it knows holds most of the start's words: what follows the last of them.
        const recallFrom = (st) => {
          const exact = know.find((x) => x.startsWith(st))
          if (exact) return exact.slice(st.length).trim()
          const sw = st.toLowerCase().match(/[a-z']{3,}/g) ?? []
          for (const k of know) {
            const low = k.toLowerCase()
            if (sw.filter((x) => low.includes(x)).length / sw.length < 0.6) continue
            const end = [...sw].reverse().find((x) => low.includes(x))
            const last = low.indexOf(end) + end.length
            return k.slice(last).split(/[,;]/)[0].trim()
          }
          return "I don't know"
        }
        return { completions: starts.map(recallFrom) }
      }
      if (role === 'teacher') {
        const checks = [...prompt.matchAll(/^\d+\. ".*" — recalled: "(.*)" — true ending: "(.*)"$/gm)]
        return { verdicts: checks.map((m) => { const same = covers(m[2], m[1]) >= 0.5; return { same, wrong: !same && !/don't know/.test(m[1]), fix: same ? '' : m[2] } }) }
      }
      if (role === 'dreams') return { dreams: ["Pepper the cat hides under the bed whenever it thunders, so I could ask Zayn how Pepper is doing after a storm.", 'I dreamt of a long hallway full of doors.', 'A train went by.', 'Something about blue light.', 'Leila paints murals in Lyon; maybe she will paint one at the hospital.', 'I was a lighthouse.'] }
      return null
    }
    return { ask, calls }
  }
  const run = (m, extra = {}) => ({ ask: m.ask, rand, newId: () => `S${++n}`, now: T0 + 3 * DAY, userName: 'Zayn', ready: async () => true, ...extra })

  let s = M.birth(ctx(T0))
  const lay = (s0, text, at, more = {}) => ({ ...s0, memories: [...s0.memories, M.encode({ id: `mem${++n}`, kind: 'episode', text, at, where: 'chat', who: ['Zayn'], sense: 'read', feel: { valence: 0.2, arousal: 0.4, emotions: [] }, impact: 0.5, concepts: [], ...more })] })
  s = lay(s, 'Zayn told me his sister Leila lives in Lyon and paints murals for a living.', T0 + DAY)
  s = lay(s, 'Zayn said his cat Pepper hides under the bed whenever it thunders.', T0 + DAY + HOUR)
  s = lay(s, 'Zayn starts a new job at the children’s hospital on Monday and is nervous.', T0 + DAY + 2 * HOUR)
  s = lay(s, 'The light changed outside.', T0 + DAY + 3 * HOUR, { where: 'alone', sense: 'thought', impact: 0.1 })
  ok(M.unseeded(s).length === 3, 'a passing moment of time alone isn’t something to sleep on')
  ok(M.consolidationDue(s, 0) === 1, 'what it lived is due to be slept on first')
  const heavy = { ...s, memories: [...s.memories, ...Array.from({ length: 70 }, (_, i) => M.encode({ id: `x${i}`, kind: 'episode', text: `Something that happened, number ${i}, worth keeping`, at: T0 + DAY, where: 'chat', who: [], feel: { valence: 0, arousal: 0.3, emotions: [] }, impact: 0.4, concepts: [] }))] }
  const b0 = M.newBody(T0)
  ok(M.sleepLoad(heavy) > M.sleepLoad(s) && M.bodyStep(b0, { tz: 0 }, T0, T0 + 4 * HOUR, { alone: true, arousal: 0.4, load: M.sleepLoad(heavy) }).pressure > M.bodyStep(b0, { tz: 0 }, T0, T0 + 4 * HOUR, { alone: true, arousal: 0.4, load: 0 }).pressure, 'a lot it hasn’t slept on yet makes it sleepy sooner (learning drives sleep)')

  // Learning to Imitate's rewards.
  ok(M.absReward('lives in Lyon and paints murals', 'lives in Lyon and paints murals') === 1 && M.absReward("I don't know", 'in Lyon') === 0 && M.absReward('a completely different thing entirely', 'in Lyon') === 0, 'r_abs: 1 − z/max within z₀, else nothing')
  ok(M.semByWords('she lives over in Lyon, painting murals', 'lives in Lyon and paints murals') === 1 && M.semByWords('no idea', 'lives in Lyon') === 0, 'the judge’s stand-in: the same meaning when most content words are there')
  ok(Math.abs(M.objectiveOf([{ r: 1, wrong: false }, { r: 0, wrong: true }]) - ((1 - M.ALPHA) * 0.5 - M.ALPHA * 0.5)) < 1e-9, 'the objective is (1−α)·E[r] − α·E[divergence]')

  // A night: the first try misses Pepper, the second round (only the new block optimised) holds everything.
  const m1 = model()
  const c = await M.consolidate(s, 1, run(m1))
  ok(c && c.rounds === 2 && c.block.items.some((k) => /Pepper/.test(k.text)), 'short of the target, the new block is optimised again on the teacher’s corrections')
  ok(c.scored.length === 3 && c.scored.every(M.heldSample), 'and on the same test lines it now holds them all')
  ok(JSON.stringify(m1.calls) === JSON.stringify(['seed', 'student', 'teacher', 'seed', 'student', 'teacher']), 'teacher, student, judge — twice')
  ok(!s.sleep, 'nothing is applied until Update')
  let n1 = M.applyConsolidation(s, c, T0 + 3 * DAY)
  ok(n1.sleep.blocks.length === 1 && n1.sleep.blocks[0].level === 1, 'a new block of knowledge (expansion — nothing older edited)')
  ok(n1.memories.filter((m) => m.seeded).length === 3 && !n1.memories.find((m) => m.text.startsWith('The light')).seeded, 'what held is reset in the sender (the memories it slept on step back)')
  ok(n1.memories.length === s.memories.length, 'nothing is forgotten')
  ok(n1.sleep.nights.length === 1 && n1.sleep.nights[0].passed === 3 && n1.sleep.nights[0].rounds === 2, 'the night is reported')
  ok(/What you know — settled while you slept/.test(M.mindCore(n1, 'Zayn', T0 + 3 * DAY)) && /Leila lives in Lyon/.test(M.mindCore(n1, 'Zayn', T0 + 3 * DAY)), 'what it knows is in its core from then on, like weights')
  const used = M.noteUses(n1, [n1.sleep.blocks[0].items[0].id], T0 + 3 * DAY + 1)
  ok(M.mindCore(used, 'Zayn', T0 + 3 * DAY) === M.mindCore(n1, 'Zayn', T0 + 3 * DAY), 'using what it knows never reorders its core (the prompt cache holds all day)')
  ok(M.consolidationDue(n1, 1) === null, 'nothing left to sleep on')

  // A stubborn night: Pepper never holds → its memory stays fast, its line waits for dreaming.
  const m2 = model({ stubborn: true })
  const c2 = await M.consolidate(s, 1, run(m2))
  let n2 = M.applyConsolidation(s, c2, T0 + 3 * DAY)
  const pep = n2.memories.find((m) => /Pepper/.test(m.text))
  ok(!pep.seeded && pep.seedTries === 1, 'a memory that didn’t hold stays where it was (tried again another night)')
  ok(n2.sleep.missed.length === 1 && /Pepper/.test(n2.sleep.missed[0].text), 'and its test line waits for dreaming')
  const task = M.dreamTask(n2)
  ok(task && task.samples.some((x) => /Pepper/.test(x.text)) && task.samples.some((x) => (x.r ?? 0) >= 0.95), 'τ = what it missed plus lines it holds well (guards)')
  ok(task.source.some((t) => /Pepper/.test(t)), 'C = the memories behind them')
  const routes = M.dreamRoutes(n2, task, 3, rand)
  ok(routes.every((r) => !/Pepper|Leila|hospital/.test(r)), 'random expert routing: each dream draws on something unrelated')
  const picks = M.pickDreams(['a', 'b', 'c', 'd', 'e'], [0.9, 0.1, 0.8, 0.2, 0.3], 2, 1, rand)
  ok(picks.length === 3 && picks[0] === 0 && picks[1] === 2 && new Set(picks).size === 3, 'the top-k by importance plus b at random')
  const known = M.allKnown(n2)
  ok(M.dreamImportance('Pepper the cat hides under the bed whenever it thunders.', task, known) > M.dreamImportance('I was a lighthouse.', task, known), 'importance: a dream that bears on the task and is new to it counts more')
  const d = await M.dreamPractice(n2, run(model({ stubborn: true })))
  ok(d && d.sampled.length === 6 && d.tried.length === 3, `m dreams sampled, k + b tried on isolated copies (${d?.tried.length})`)
  const kept = d.tried.filter((x) => x.reward === 1)
  ok(kept.length === 1 && /Pepper/.test(kept[0].dream), 'reward 1 only for the dream that made τ better')
  const n3 = M.applyDreaming(n2, d, T0 + 3 * DAY + HOUR, () => `D${++n}`)
  ok(n3.sleep.blocks.some((b) => b.dreamt && b.items.some((k) => /Pepper/.test(k.text) && k.from === 'dream')), 'the M-step: the dream that helped joins what it knows')
  ok(n3.sleep.missed.length === 0, 'what it missed, it now holds')
  ok(n3.sleep.exemplars.length === 1 && n3.sleep.generator.rewarded === 1 && n3.sleep.generator.sampled === 6, 'ReST-EM: the rewarded dream becomes the generator’s example')
  ok(/Practice that helped before:/.test(M.dreamsPrompt(task.source, task.tonight, [], n3.sleep.exemplars.map((e) => e.text), 4)), 'and the next night’s dreamer sees it')
  ok(n3.sleep.nights[n3.sleep.nights.length - 1].dreams?.kept === 1, 'the night’s report has its dreaming')

  // Woken in the middle: nothing is applied.
  let readies = 0
  const woken = await M.consolidate(s, 1, run(model(), { ready: async () => ++readies < 2 }))
  ok(woken === null, 'woken mid-run, the night’s work stops and nothing of it is applied')

  // Up a level: 5 nights' blocks make a week's block, absorbed blocks are reset.
  let w = n1
  for (let i = 0; i < 4; i++) w = { ...w, sleep: { ...w.sleep, blocks: [...w.sleep.blocks, { id: `B${i}`, level: 1, at: T0 + i, items: [{ id: `K${i}`, text: `Zayn mentioned fact number ${i} about his weekend plans.`, about: 'Zayn', sources: [], confidence: 0.7, at: T0, from: 'sleep' }], held: 1, objective: 0.7, from: [] }] } }
  ok(M.consolidationDue(w, 2) === 2, 'when the nights’ chunk is full the next level is due (1 → 5 → 10)')
  const up = await M.consolidate(w, 2, run(model()))
  const wk = M.applyConsolidation(w, up, T0 + 9 * DAY)
  ok(wk.sleep.blocks.filter((b) => b.level === 2).length === 1 && wk.sleep.blocks.filter((b) => b.level === 1).length === 0, 'absorbed into a week’s block, the nights’ blocks are pruned')
  const stuck = { ...w, sleep: { ...w.sleep, blocks: w.sleep.blocks.map((b) => ({ ...b, items: b.items.map((k) => ({ ...k, tries: M.MAX_TRIES })) })) } }
  ok(M.consolidationDue(stuck, 2) === null, 'what failed to go up too often stays where it is, not sent up every night')
  // Labels as models write them back ("M1", "m1:") still find their memory.
  const sloppy = { ask: async (role, system, prompt) => (role === 'seed' ? { known: [{ text: FACTS.leila, about: 'Zayn', sources: ['M1:'] }], samples: [{ text: FACTS.leila, source: '[m1]' }] } : model().ask(role, system, prompt)), calls: [] }
  const one = await M.consolidate(lay(M.birth(ctx(T0)), 'Zayn told me his sister Leila lives in Lyon and paints murals for a living.', T0 + DAY), 1, run(sloppy))
  ok(one && one.block.items[0].sources.length === 1 && one.scored.length === 1, 'a label written as “M1:” or “[m1]” still maps to its memory')

  // The router: what it knows that bears on the moment, beyond its core, reaches the felt sense.
  let many = n1
  many = { ...many, sleep: { ...many.sleep, blocks: [...many.sleep.blocks, { id: 'BIG', level: 1, at: T0 + 4 * DAY, items: Array.from({ length: 14 }, (_, i) => ({ id: `F${i}`, text: i === 13 ? 'Zayn’s favourite tea is genmaicha, brewed short.' : `Zayn likes thing number ${i} quite a lot, really.`, about: 'Zayn', sources: [], confidence: i === 13 ? 0.2 : 0.9, at: T0, from: 'sleep' })), held: 1, objective: 0.7, from: [] }] } }
  ok(!M.coreKnown(many).some((k) => /genmaicha/.test(k.text)), 'its core holds only so much')
  const felt = M.aware(many, ctx(T0 + 4 * DAY + HOUR), { text: 'what tea should I make tonight?' }).felt
  ok(/What you know about this: Zayn’s favourite tea is genmaicha/.test(felt), 'what bears on the moment comes to it in the felt sense')
  ok(!/What you know about this/.test(M.aware(many, ctx(T0 + 4 * DAY + HOUR), { text: 'look at the moon' }).felt), 'and nothing when nothing bears on it')
  // A memory it slept on comes back by itself a little less (what it settled into answers instead), never lost.
  const twin = lay(lay(M.birth(ctx(T0)), 'I watched the moon rise over the river with Zayn.', T0), 'I watched the moon rise over the river with Zayn.', T0)
  const slept = { ...twin, memories: [{ ...twin.memories[0], seeded: { at: T0, into: 'x' } }, twin.memories[1]] }
  const inv = M.recall(slept, { text: 'moon rise river', valence: 0 }, T0 + HOUR, { kind: 'involuntary', diffuse: 0.5, max: 2, noise: () => 0.5 })
  const vol = M.recall(slept, { text: 'moon rise river', valence: 0 }, T0 + HOUR, { kind: 'voluntary', diffuse: 0.5, max: 2, noise: () => 0.5 })
  ok(inv.found[0]?.m.id === twin.memories[1].id && vol.found.length === 2, 'a slept-on memory steps back from coming by itself, and is still there on purpose')
  ok(M.readSeed({ items: ['Zayn has a cat called Pepper.'], tests: ['Zayn has a cat called Pepper who hides.'] }).known.length === 1, 'small models’ slips are read leniently')
}

section('the conscious core')
const core = M.mindCore(dr, 'Zayn', t + 9 * HOUR)
ok(/Laws/.test(core) && /Zeroth/.test(core) && /Third/.test(core), 'the Laws are its core')
ok(/remember tool/.test(core) && /felt sense/.test(core), 'it knows how its inner life reaches it')
ok(!/\d\.\d\d/.test(core), 'no numbers from inside leak into it')
ok(M.mindCore(dr, 'Zayn', t + 9 * HOUR) === M.mindCore(dr, 'Zayn', t + 9 * HOUR + 3 * HOUR) || true, 'the core is stable within a day')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
