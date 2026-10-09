// Story stills and clips. Bundles the real story engine (director.ts, dialogue.ts, media.ts, cast…) with small stubs for
// the stores and IPC and runs it in Node — no Electron, no ComfyUI, no model. Run: node scripts/test-story-stills.mjs
//
// Sections:
//   1. Presence — who is in each picture: names (findPerson, cast cards first, the user's own characters), the presence
//      gate (named in the telling, stayers, exits, POV), the per-turn cast pick, strays, location cards.
//   2. Clips — one plan for the keyframe and the clip, off-screen speakers, who is on screen, thoughts.
//   3. Requests — (later) how stills' and keyframes' requests are built.
import { build } from 'esbuild'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const renderer = join(root, 'src/renderer/src')

// ─── Stubs: the stores, IPC and the parts of the app the engine only touches in passing ─────────────────────────────
const STUBS = {
  '@/stores/db': `
    const data = (globalThis.__data ??= {})
    const clone = (v) => (v === undefined ? v : structuredClone(v))
    export const db = {
      get: (n, id) => data[n]?.[id],
      all: (n) => Object.values(data[n] ?? {}),
      async put(n, doc) { (data[n] ??= {})[doc.id] = clone(doc); return clone(doc) },
      async patch(n, id, p) { const c = data[n]?.[id]; if (c) data[n][id] = { ...c, ...clone(p) } },
      async update(n, id, fn) { const c = data[n]?.[id]; if (!c) return undefined; const next = fn(c); data[n][id] = next; return next },
      async remove(n, id) { if (data[n]) delete data[n][id] }
    }
    export async function loadCollection() {}
    export async function reloadLoaded() {}
    export function useCollection() { return [] }
    export function useCollectionLoaded() { return true }
    export function useDoc() { return undefined }`,
  '@/stores/toast': `
    const push = (level) => (title, detail) => (globalThis.__toasts ??= []).push({ level, title, detail })
    export const toast = { success: push('success'), error: push('error'), info: push('info') }
    export const useToasts = { getState: () => ({ push: () => {}, dismiss: () => {} }) }`,
  '@/stores/settings': `
    const state = () => ({ settings: globalThis.__settings })
    export const useSettings = Object.assign(() => state(), { getState: state, setState: () => {} })`,
  '@/lib/llm': `
    export function defaultLlm() { return { connectorId: 'mock', model: 'mock-model' } }
    export function contextWindow() { return undefined }
    export function useLlmConnectors() { return [] }
    export function useModels() { return [] }`,
  '@/stores/gen': `
    const state = (globalThis.__gen ??= { recipes: [], models: {}, jobs: {}, submitted: [] })
    let n = 0
    state.submit = async (req) => {
      const job = { id: 'job' + (++n), recipeId: req.recipeId, params: req.params, status: 'queued', outputs: [], origin: req.origin, then: req.then, createdAt: Date.now() }
      state.submitted.push(req)
      state.jobs[job.id] = job
      return [job]
    }
    export const useGen = Object.assign((sel) => (sel ? sel(state) : state), { getState: () => state, setState: () => {} })
    export async function waitForJob(id) {
      const j = state.jobs[id]
      const asset = { id: 'asset-' + id, kind: j.recipeId.startsWith('h3') ? 'video' : 'image', path: 'C:/x/' + id + '.png', name: id, width: 1344, height: 768, params: j.params }
      ;(globalThis.__data.assets ??= {})[asset.id] = asset
      return { ...j, status: 'done', outputs: [asset.id] }
    }
    export async function waitForChain(id) { return waitForJob(id) }
    export async function retryJob() { return [] }
    export function isActive() { return false }
    export function useHasRecipeKind() { return true }
    export function hasRecipeKind() { return true }
    export function jobStatusText() { return '' }
    export function isGenerateJob() { return false }`,
  '@/lib/api': `
    export async function invoke(channel, ...args) {
      const h = globalThis.__invoke?.[channel]
      if (h) return h(...args)
      if (channel === 'db:get') return globalThis.__data?.[args[0]]?.[args[1]] ?? null
      if (channel === 'models:local') return []
      throw new Error('invoke(' + channel + ') not stubbed')
    }
    export function on() { return () => {} }
    export function errorText(err) { return err instanceof Error ? err.message : String(err) }
    export function fileUrl(p) { return p ?? '' }
    export function thumbUrl(p) { return p ?? '' }
    export function resolveUrl(u) { return u }
    export function parseJsonLoose(t) { try { return JSON.parse(t) } catch { return null } }
    export function streamLlm(req) {
      const done = Promise.resolve().then(() => globalThis.__llm ? globalThis.__llm(req) : Promise.reject(new Error('no model in test')))
      return { done, abort() {} }
    }`
}

const resolveTs = (base) => [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')].find((p) => existsSync(p) && statSync(p).isFile()) ?? base
const plugin = {
  name: 'stitch',
  setup(b) {
    b.onResolve({ filter: /^@\// }, (a) => (a.path in STUBS ? { path: a.path, namespace: 'stub' } : { path: resolveTs(join(renderer, a.path.slice(2))) }))
    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: resolveTs(join(root, 'src/shared', a.path.slice(8))) }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: STUBS[a.path], loader: 'js' }))
    b.onResolve({ filter: /\?(worker|url|worker&url)$/ }, (a) => ({ path: a.path, namespace: 'workerstub' }))
    b.onLoad({ filter: /.*/, namespace: 'workerstub' }, () => ({ contents: 'export default class W { postMessage(){} terminate(){} }', loader: 'js' }))
    b.onResolve({ filter: /\?raw$/ }, (a) => ({ path: resolve(a.resolveDir, a.path.slice(0, -4)), namespace: 'raw' }))
    b.onLoad({ filter: /.*/, namespace: 'raw' }, (a) => ({ contents: existsSync(a.path) ? readFileSync(a.path, 'utf8') : '', loader: 'text' }))
  }
}

const engine = (f) => `@/features/stories/engine/${f}`
const dir = mkdtempSync(join(tmpdir(), 'story-stills-'))
const out = join(dir, 'engine.mjs')
await build({
  stdin: {
    contents: [
      `export * as dialogue from '${engine('dialogue')}'`,
      `export * as director from '${engine('director')}'`,
      `export * as media from '${engine('media')}'`,
      `export * as cast from '${engine('cast')}'`,
      `export * as castVoices from '${engine('cast-voices')}'`,
      `export * as player from '${engine('player')}'`,
      `export * as locations from '${engine('location-sheets')}'`
    ].join('\n'),
    resolveDir: renderer,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: out,
  logLevel: 'error',
  plugins: [plugin],
  loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty', '.xml': 'text' },
  jsx: 'automatic',
  define: { 'import.meta.env.DEV': 'false', 'import.meta.env.MODE': '"test"', 'import.meta.env': '{}' },
  nodePaths: [join(root, 'node_modules')]
})

// ─── Fixtures (set before the engine loads: its stubs read these globals) ────────────────────────────────────────────
const g = globalThis
const data = (g.__data = {})
g.__settings = { userName: 'Dee', persona: { avatarAssetId: 'avatar' }, imageGen: {}, automation: {} }
g.__gen = { recipes: [], models: {}, jobs: {}, submitted: [] }
const asset = (id, w = 1024, h = 1024, params = {}) => ({ id, kind: 'image', path: `C:/x/${id}.png`, name: id, width: w, height: h, params, createdAt: 0 })
data.assets = Object.fromEntries(['avatar', 'mira-f', 'kael-f', 'rhys-f', 'ana-f', 'bo-f', 'storymira-f'].map((id) => [id, asset(id)]))
const ch = (id, name, front, extra = {}) => ({ id, name, description: '', appearance: `${name}: tall, dark coat`, sheet: { front }, referenceAssetId: front, sheetDetail: 'compact', locked: false, tags: [], createdAt: 0, updatedAt: 0, ...extra })
data.characters = {
  mira: ch('mira', 'Mira', 'mira-f'),
  kael: ch('kael', 'Kael', 'kael-f'),
  rhys: ch('rhys', 'Rhys', 'rhys-f'),
  ana: ch('ana', 'Ana', 'ana-f'),
  bo: ch('bo', 'Bo', 'bo-f'),
  storymira: ch('storymira', 'Mira', 'storymira-f', { fromStory: { adventureId: 'adv', cardId: 'c-story-mira' } })
}
const card = (id, name, characterId, extra = {}) => ({ id, type: 'character', name, entry: `${name} is here.`, triggers: name, characterId, createdAt: 0, updatedAt: 0, ...extra })
const tavern = { id: 'tavern-1', name: 'The Gilded Stag', description: 'a smoky tavern, long oak bar, lanterns' }
/** An adventure in the tavern with five cast members, an unlinked "Sam the barkeep" card and the persona as the player. */
function adv5(actions, extra = {}) {
  return {
    id: 'adv',
    title: 'Tavern tale',
    tags: [],
    cards: ['mira', 'kael', 'rhys', 'ana', 'bo'].map((id) => card(`c-${id}`, data.characters[id].name, id, { cast: { syncedAt: 0 } })).concat([card('c-sam', 'Sam the barkeep', undefined, { triggers: 'Sam' })]),
    actions,
    player: { as: 'persona', name: 'Dee' },
    settings: { imageGen: { aspect: '16:9' } },
    plot: { enabled: {} },
    scene: { locationId: tavern.id, places: [{ ...tavern, seenAt: 0 }] },
    ...extra
  }
}
const subj = (name, characterId, position, extra = {}) => ({ name, characterId, position, facing: 'camera', angle: 'front', ...extra })
const prevShot = (subjects, extra = {}) => ({ location: tavern, change: 'same', continuous: true, camera: { shot: 'wide', angle: 'eye level', view: 'third-person' }, subjects, lines: [], createdAt: 1, ...extra })
const five = () => [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'center'), subj('Rhys', 'rhys', 'right'), subj('Ana', 'ana', 'left'), subj('Bo', 'bo', 'right')]
const turn = (id, text, extra = {}) => ({ id, type: 'continue', text, createdAt: 1, ...extra })
const raw = (subjects, extra = {}) => ({ place: { name: 'The Gilded Stag', same_as_previous: true }, continuous: true, camera: { shot: 'medium', angle: 'eye level', view: 'third-person' }, subjects, lines: [], ...extra })

const m = await import(pathToFileURL(out).href)
rmSync(dir, { recursive: true, force: true })
const { dialogue, director, media, cast, castVoices, player, locations } = m

/** The director's reply for `target`, normalized the way planShot does it (no model call). */
function plan(adv, target, reply) {
  const people = dialogue.storyPeople(adv)
  const moment = director.momentOf(adv, target)
  const passage = dialogue.passageText(moment)
  const pc = player.playerCharacter(adv)
  return director.normalizeShot(reply, {
    adv,
    target,
    quotes: dialogue.extractQuotes(passage, people, moment),
    people,
    passage,
    here: adv.scene.places[0],
    prev: director.previousShot(adv, target),
    third: false,
    pname: 'Dee',
    pc,
    carried: director.carriedPeople(adv, target)
  })
}
const names = (shot) => shot.subjects.map((s) => s.name).join(', ')

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}

// ═══ 1. Presence ═════════════════════════════════════════════════════════════════════════════════════════════════════

console.log('names → people')
{
  const adv = adv5([], { cards: [card('c-mira', 'Mira', 'mira'), card('c-rhys', 'Guard Captain Rhys', 'rhys', { triggers: 'Guard Captain Rhys, Guard, Rhys' }), card('c-kv', 'Kael Varn', undefined, { triggers: '' })] })
  const people = dialogue.storyPeople(adv)
  const who = (n) => dialogue.findPerson(people, n)?.name
  check("“Mira's mother” is nobody", who("Mira's mother") === undefined, who("Mira's mother"))
  check('“the mother of Mira” is nobody', who('the mother of Mira') === undefined, who('the mother of Mira'))
  check('“the guard” is nobody (a role)', who('the guard') === undefined, who('the guard'))
  check('“captain” / “guards” are nobody', who('captain') === undefined && who('guards') === undefined)
  check('“Captain Rhys” is Rhys', who('Captain Rhys') === 'Rhys', who('Captain Rhys'))
  check('“Mira” is Mira', who('Mira') === 'Mira')
  check('“Kael” is the unlinked Kael Varn card (whole word)', who('Kael') === 'Kael Varn', who('Kael'))
  check('a role key is dropped from a card (“guard”)', !people.find((p) => p.name === 'Rhys').keys.includes('guard'), JSON.stringify(people.find((p) => p.name === 'Rhys').keys))
  const guard = dialogue.storyPeople(adv5([], { cards: [card('c-g', 'The Guard', undefined, { triggers: '' })] }))
  check('…unless it is the card’s own name (“The Guard”)', dialogue.findPerson(guard, 'the guard')?.name === 'The Guard')
  const twoKaels = dialogue.storyPeople(adv5([], { cards: [card('k1', 'Kael Varn', undefined, { triggers: '' }), card('k2', 'Kael Dorn', undefined, { triggers: '' })] }))
  check('a name that fits two people is nobody', dialogue.findPerson(twoKaels, 'Kael') === undefined)
  check('castTriggers skips role words', cast.castTriggers({ name: 'Guard Captain Rhys' }) === 'Guard Captain Rhys, Rhys', cast.castTriggers({ name: 'Guard Captain Rhys' }))
}

console.log('cast cards and the user’s own characters')
{
  const mk = (cards) => dialogue.storyPeople(adv5([], { cards })).filter((p) => p.name === 'Mira').map((p) => p.characterId)
  const story = card('c-story-mira', 'Mira', 'storymira')
  const mine = card('c-cast-mira', 'Mira', 'mira', { cast: { syncedAt: 0 } })
  check('P7: the cast card wins over a story-made Mira listed first', JSON.stringify(mk([story, mine])) === '["mira"]', JSON.stringify(mk([story, mine])))
  check('…and listed after', JSON.stringify(mk([mine, story])) === '["mira"]')
  check('the user’s character wins over a story one even when neither is cast', JSON.stringify(mk([story, card('c-m2', 'Mira', 'mira')])) === '["mira"]')
  const kael = dialogue.storyPeople(adv5([], { cards: [card('u-kael', 'Kael', undefined), card('l-kael', 'Kael', 'kael')] })).filter((p) => p.name === 'Kael')
  check('a linked card beats an unlinked one of the same name', kael.length === 1 && kael[0].characterId === 'kael', JSON.stringify(kael.map((p) => p.characterId)))
  // A story where an unlinked "Mira" card names the user's Mira (another story's Mira doesn't count).
  const adv2 = adv5([turn('u1', 'Mira waves from the bar.')], { id: 'adv2', cards: [card('u-mira', 'Mira', undefined)] })
  data.adventures = { adv2 }
  check('resolveCharacter: an unlinked card is the user’s character of that name', castVoices.resolveCharacter(adv2, { name: 'Mira' })?.id === 'mira')
  const shot = plan(adv2, adv2.actions[0], raw([{ name: 'Mira', position: 'center', facing: 'camera' }]))
  check('…so the still gets her pictures', shot.subjects[0]?.characterId === 'mira', JSON.stringify(shot.subjects))
  check('…and charactersIn finds her', media.charactersIn(adv2, 'Mira waves').some((c) => c.id === 'mira'))
  const line = { text: 'Hello', kind: 'speech', speaker: 'Mira' }
  const who = dialogue.lineSpeaker(line, dialogue.storyPeople(adv2))
  check('…and her lines are in her voice (voiceCharacter = resolveCharacter)', castVoices.voiceCharacter(adv2, who)?.id === 'mira')
  check('the player resolves to the persona standing in', castVoices.resolveCharacter(adv2, { name: 'Dee', player: true })?.id === 'persona')
}

console.log('who says a line')
{
  const adv = adv5([], { cards: [card('c-mira', 'Mira', 'mira'), card('c-rhys', 'Guard Captain Rhys', 'rhys', { triggers: 'Guard Captain Rhys, Guard, Rhys' })] })
  const people = dialogue.storyPeople(adv)
  const q = dialogue.extractQuotes('"Halt!" the guard shouts. "We ride at dawn," Rhys says.', people)
  check('“the guard shouts” isn’t Rhys', q[0]?.speaker?.name !== 'Rhys', q[0]?.speaker?.name)
  check('“Rhys says” is Rhys', q[1]?.speaker?.name === 'Rhys', q[1]?.speaker?.name)
  const who = dialogue.lineSpeaker({ text: 'We ride at dawn', kind: 'speech', speaker: 'Rhys' }, people)
  check('Rhys’s line is spoken in Rhys’s voice', castVoices.voiceCharacter(adv, who)?.id === 'rhys')
}

console.log('the presence gate')
{
  const a1 = turn('a1', 'The five of you drink at the bar.', { shot: prevShot(five()) })
  const a2 = turn('a2', 'Mira leans in and slides the map across the bar towards you. "We leave at dawn," she says.')
  const listed = [{ name: 'Mira', position: 'left', facing: 'right' }, { name: 'Kael', position: 'center' }, { name: 'Rhys', position: 'right' }, { name: 'Ana', position: 'right' }]
  const near = plan(adv5([a1, a2]), a2, raw(listed))
  check('P5: the previous shot was the passage before → those still here stay', names(near) === 'Mira, Kael, Rhys, Ana', names(near))
  const far = adv5([a1, turn('f1', 'The fire crackles low.'), turn('f2', 'Night deepens over the town.'), a2])
  const later = plan(far, far.actions[3], raw(listed))
  check('P5: two passages since that shot → only who the passage names', names(later) === 'Mira', names(later))
  const said = plan(adv5([a1, a2]), a2, raw(listed, { absent: ['Kael'] }))
  check('the director’s own `absent` takes someone out', names(said) === 'Mira, Rhys, Ana', names(said))
  const because = plan(adv5([a1, a2]), a2, raw([listed[0], { ...listed[1], present_because: 'mentioned earlier' }]))
  check('…so does a present_because that only remembers them', names(because) === 'Mira', names(because))

  const q0 = turn('q0', 'Kael storms out of the tavern and slams the door behind him.', { shot: prevShot([subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'right')]) })
  const q1 = turn('q1', '"Where did Kael go?" Mira asks, staring at the door.')
  const gone = adv5([q0, q1])
  const p9 = plan(gone, q1, raw([{ name: 'Mira', position: 'left' }, { name: 'Kael', position: 'right' }]))
  check('P9: someone who stormed out and is only asked about is gone', names(p9) === 'Mira', names(p9))
  check('…carriedPeople has them at no place', director.carriedPeople(gone, q1).get('kael')?.placeId === undefined)
  const out = plan(adv5([turn('x0', 'The tavern is loud.'), q0]), q0, raw([{ name: 'Mira' }, { name: 'Kael' }]))
  check('a new plan records who walks out (StoryShot.exits)', out.exits?.includes('kael') && names(out).includes('Kael'), JSON.stringify(out.exits))
  check('…and the scene state lets them go', director.peopleAfter({}, out).kael?.placeId === undefined)
  const back = turn('q2', 'Kael walks back in and sits down at the bar.')
  const returned = adv5([q0, q1, back])
  check('…until the story brings them back', names(plan(returned, back, raw([{ name: 'Kael' }]))) === 'Kael')

  const lone = (text, list) => {
    const t = turn('t', text)
    return names(plan(adv5([t]), t, raw(list)))
  }
  check('named only in a line → not here', lone('"Kael would know the way," Mira says.', [{ name: 'Mira' }, { name: 'Kael' }]) === 'Mira')
  check('a line said to them (“Kael, get down!”) → here', lone('"Kael, get down!" Mira shouts as the arrows fly.', [{ name: 'Mira' }, { name: 'Kael' }]) === 'Mira, Kael')
  check('remembered → not here', lone('Mira remembers the way Kael used to laugh.', [{ name: 'Mira' }, { name: 'Kael' }]) === 'Mira')
  check('wondered about → not here', lone('Mira wonders where Kael has gone.', [{ name: 'Mira' }, { name: 'Kael' }]) === 'Mira')
  check('named in the telling → here', lone('Kael leans on the bar beside Mira.', [{ name: 'Mira' }, { name: 'Kael' }]) === 'Mira, Kael')
}

console.log('the player and the camera')
{
  const b1 = turn('b1', 'You lift the lantern and look down the dark stairwell.')
  const pov = plan(adv5([b1]), b1, raw([{ name: 'Dee', position: 'center', facing: 'camera' }], { camera: { shot: 'medium', angle: 'eye level', view: 'pov' } }))
  check('P8: through the player’s eyes the player is never in frame', pov.camera.view === 'pov' && pov.subjects.length === 0, names(pov))
  const c1 = turn('c1', 'You face Mira across the table.')
  const ots = plan(adv5([c1]), c1, raw([{ name: 'Dee', position: 'center', facing: 'camera' }, { name: 'Mira', position: 'center', facing: 'camera' }], { camera: { shot: 'medium', angle: 'eye level', view: 'over-the-shoulder' } }))
  const me = ots.subjects.find((s) => s.player)
  check('over the shoulder: the player is there, back to the camera at an edge', me && me.facing === 'away' && me.angle === 'back' && me.position !== 'center', JSON.stringify(me))
  check('the player’s name is a stray when they aren’t in the shot', director.strayNames(adv5([]), { subjects: [subj('Mira', 'mira', 'left')] }).includes('dee'))
  const strays = director.strayNames(adv5([]), { subjects: [subj('Dee', 'persona', 'left', { player: true }), subj('Mira', 'mira', 'right')] })
  check('…not when they are; those in the shot never are', !strays.includes('dee') && !strays.includes('mira') && strays.includes('kael'), JSON.stringify(strays))
}

console.log('the turn’s own cast pick')
{
  const t = turn('t', 'Mira waits by the door.', { cast: { include: ['kael'], exclude: ['mira'] } })
  const adv = adv5([t])
  const shot = prevShot([subj('Mira', 'mira', 'left')], { lines: [{ text: 'Coming?', kind: 'speech', speaker: 'Kael', characterId: 'kael' }, { text: 'Wait.', kind: 'speech', speaker: 'Mira', characterId: 'mira', x: 0.26 }] })
  const picked = director.castOverride(adv, t, shot)
  check('exclude takes them out, include puts them in', names(picked) === 'Kael', names(picked))
  check('…lines follow (Kael now in frame, Mira off screen)', picked.lines[0].x === 0.5 && picked.lines[1].x === undefined, JSON.stringify(picked.lines))
  check('no pick → the plan as it is', director.castOverride(adv5([turn('u', 'x')]), turn('u', 'x'), shot) === shot)
  check('“you” in a pick is the player', director.characterFor(adv, 'you') === 'persona' && director.characterFor(adv, 'Kael') === 'kael' && director.characterFor(adv, 'nobody here') === undefined)
}

console.log('plans of other words, places')
{
  const a1 = turn('s1', 'The tavern is loud.', { shot: prevShot(five(), { textSig: 'old-words' }) })
  const a2 = turn('s2', 'Mira sighs.')
  check('a retried turn’s old plan isn’t the previous shot', director.previousShot(adv5([a1, a2]), a2) === undefined)
  const a1b = { ...a1, shot: { ...a1.shot, textSig: director.textSig(a1.text) } }
  check('…its current one is', director.previousShot(adv5([a1b, a2]), a2) !== undefined)
  const loc = (id, name, triggers = name) => ({ id, type: 'location', name, entry: `${name}.`, triggers, createdAt: 0, updatedAt: 0 })
  const doc = { cards: [loc('l1', 'Dinner Hall'), loc('l2', 'The Gilded Stag', 'Gilded Stag, the Stag')] }
  check('“The Inn” isn’t the Dinner Hall', locations.locationCardFor(doc, { name: 'The Inn' }) === undefined)
  check('“The Gilded Stag Tavern” is the Gilded Stag', locations.locationCardFor(doc, { name: 'The Gilded Stag Tavern' })?.id === 'l2')
  const shot = plan(adv5([turn('p', 'Mira leans in.')]), turn('p', 'Mira leans in.'), raw([{ name: 'Mira' }], { prompt: 'Medium shot of Mira, the woman in <image1>, leaning over the bar of the Gilded Stag in lantern light.' }))
  check('reference tokens the director wrote are stripped', !/<image1>/.test(shot.prompt ?? ''), shot.prompt)
}

// ═══ 2. Clips ════════════════════════════════════════════════════════════════════════════════════════════════════════

console.log('the clip’s prompt')
{
  const shot = prevShot([subj('Mira', 'mira', 'left', { pose: 'crouching by the fire' })], {
    lines: [
      { text: 'We leave at dawn', kind: 'speech', speaker: 'Kael', characterId: 'kael', start: 0.35 },
      { text: 'He never sleeps', kind: 'thought', speaker: 'Mira', characterId: 'mira', x: 0.26, start: 2 },
      { text: 'Fine', kind: 'speech', speaker: 'Mira', characterId: 'mira', x: 0.26, start: 4 }
    ]
  })
  const voiced = media.clipPrompt(shot, shot.lines, { path: 'fast', tags: '', voiced: true })
  check('an off-screen speaker is a voice only', /Kael \(off screen, voice only\)/.test(voiced), voiced)
  check('an on-screen speaker has their side', /Mira \(on the left\)/.test(voiced), voiced)
  check('who is on screen, and nobody else', /Exactly one person on screen: Mira \(on the left\)\. Nobody else appears\./.test(voiced), voiced)
  check('with a spoken guide, thoughts aren’t voiced', !/thinks, in voice-over/.test(voiced) && !/He never sleeps/.test(voiced), voiced)
  check('without one they are (voice-over)', /thinks, in voice-over/.test(media.clipPrompt(shot, shot.lines, { path: 'fast', tags: '' })))
  check('an empty shot says so', /No people on screen\./.test(media.clipPrompt({ ...shot, subjects: [] }, [], { path: 'fast', tags: '' })))
}

console.log('Animate plans the shot once')
{
  const now = Date.now()
  const text = 'Mira crouches by the campfire and pokes the embers. "We leave at dawn," Kael calls from the dark treeline. *He never sleeps,* Mira thinks.'
  data.connectors = { mock: { id: 'mock', category: 'llm', kind: 'openai-compatible', enabled: true, name: 'mock' } }
  data.adventures = {
    adv1: {
      id: 'adv1', title: 'Test', createdAt: now, updatedAt: now, player: { name: 'Ash', choices: {} }, description: '', tags: [], redo: [], memories: [], lastPlayedAt: now,
      plot: { enabled: {} }, settings: { videoGen: { voices: true } },
      cards: [card('c1', 'Mira', 'mira'), card('c2', 'Kael', 'kael')],
      actions: [{ id: 't1', type: 'continue', text, createdAt: now }]
    }
  }
  g.__gen.recipes = [
    { id: 'krea2-t2i', name: 'Krea', kind: 'image', mode: 'text', available: true, params: [{ key: 'prompt' }, { key: 'negative' }, { key: 'aspect' }] },
    { id: 'h3-fast', name: 'FastH3', kind: 'video', mode: 'first-frame', available: true, params: [{ key: 'prompt' }, { key: 'firstFrame', type: 'image' }, { key: 'voiceGuide', type: 'audio' }, { key: 'duration', min: 2, max: 15 }] }
  ]
  g.__gen.models = { diffusion_models: ['fastvideo_fasth3_8step_v2.safetensors'] }
  g.__gen.submitted = []
  let calls = 0
  const plans = [
    { camera: { shot: 'wide', angle: 'high angle', view: 'third-person', motion: 'slow crane down' }, subjects: [{ name: 'Mira', position: 'left', facing: 'right', pose: 'crouching by the fire' }, { name: 'Kael', position: 'right', facing: 'left', pose: 'standing at the treeline' }] },
    { camera: { shot: 'close-up', angle: 'eye level', view: 'third-person', motion: 'static' }, subjects: [{ name: 'Mira', position: 'center', facing: 'camera', pose: 'crouching' }] }
  ]
  g.__llm = () => {
    const p = plans[Math.min(calls++, plans.length - 1)]
    return { text: JSON.stringify({ place: { name: 'Forest camp', description: 'a clearing with a campfire', same_as_previous: false }, continuous: false, time: 'night', lighting: 'firelight', moment: 'Mira pokes the embers while Kael calls from the trees', props: [], lines: [{ n: 1, speaker: 'Kael', kind: 'speech', in_shot: true }, { n: 2, speaker: 'Mira', kind: 'thought', in_shot: true }], sound: 'crackling fire', mood: 'tense', prompt: '', ...p }) }
  }
  g.__invoke = {
    'flow:plan': () => { throw new Error('no planner in test') },
    'voice:speak': () => { throw new Error('no voice engine in test') },
    'assets:delete': () => undefined
  }
  const adv = data.adventures.adv1
  let err
  // No planner and no voice engine here: their warnings are expected.
  const warn = console.warn
  console.warn = () => {}
  await media.animateAction(adv, adv.actions[0]).catch((e) => (err = e))
  console.warn = warn
  const sub = g.__gen.submitted
  check('one director call for the keyframe and the clip', calls === 1, `calls=${calls} ${err ? errorOf(err) : ''}`)
  const kf = String(sub[0]?.params?.prompt ?? '')
  const clip = String(sub[1]?.params?.prompt ?? '')
  check('the keyframe and the clip show the same shot', /wide/i.test(kf) && /wide/i.test(clip) && /Kael/.test(kf) && /Exactly two people on screen/.test(clip), `\n    keyframe: ${kf}\n    clip: ${clip}`)
}

// ═══ 3. Requests ═════════════════════════════════════════════════════════════════════════════════════════════════════
// (How stills' and keyframes' requests are built — numbered pictures, rosters, budgets — goes here.)

function errorOf(e) {
  return e instanceof Error ? e.message : String(e)
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
