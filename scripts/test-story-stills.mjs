// Story stills and clips. Bundles the real story engine (director.ts, dialogue.ts, media.ts, cast…) with small stubs for
// the stores and IPC and runs it in Node — no Electron, no ComfyUI, no model. Run: node scripts/test-story-stills.mjs
//
// Sections:
//   1. Presence — who is in each picture: names (findPerson, cast cards first, the user's own characters), the presence
//      gate (named in the telling, stayers, exits, POV), the per-turn cast pick, strays, location cards.
//   2. Clips — one plan for the keyframe and the clip, off-screen speakers, who is on screen, thoughts.
//   3. Requests — how stills' requests are built: the roster and who to leave out, picture budgets, the place's picture,
//      carrying on (stale stills, same people), the editor for several pictures, failed repaints, clip continuity.
//   4. Inside and outside, who is there, how they look — the passage's moves in and out (setting.ts), places it enters
//      without a proper name, location sheets' sides, pronouns and people the director left out, looks from the story.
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
    export function useDoc() { return undefined }
    export function useDocs(n, ids) { return ids.map(() => undefined) }
    export function subscribeDoc() { return () => {} }`,
  '@/stores/toast': `
    const push = (level) => (title, detail) => (globalThis.__toasts ??= []).push({ level, title, detail })
    export const toast = { success: push('success'), error: push('error'), info: push('info') }
    export const useToasts = { getState: () => ({ push: () => {}, dismiss: () => {} }) }`,
  '@/stores/settings': `
    const state = () => ({ settings: globalThis.__settings })
    export const useSettings = Object.assign(() => state(), { getState: state, setState: () => {} })`,
  '@/lib/llm': `
    export function defaultLlm() { return { connectorId: 'mock', model: 'mock-model' } }
    export function areaLlm() { return { connectorId: 'mock', model: 'mock-model' } }
    export function contextWindow() { return undefined }
    export function isLocalKind() { return true }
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
    export async function chainResult(id) { const j = await waitForChain(id); return { job: j, outputs: j.status === 'done' ? j.outputs : [] } }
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
      `export * as locations from '${engine('location-sheets')}'`,
      `export * as setting from '${engine('setting')}'`,
      `export * as looks from '${engine('looks')}'`,
      `export * as poses from '${engine('poses')}'`,
      `export * as writer from '${engine('prompt-writer')}'`,
      `export * as characters from '@/lib/characters'`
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
const { dialogue, director, media, cast, castVoices, player, locations, setting, looks, poses, writer, characters } = m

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
  let writes = 0
  const plans = [
    { camera: { shot: 'wide', angle: 'high angle', view: 'third-person', motion: 'slow crane down' }, subjects: [{ name: 'Mira', position: 'left', facing: 'right', pose: 'crouching by the fire' }, { name: 'Kael', position: 'right', facing: 'left', pose: 'standing at the treeline' }] },
    { camera: { shot: 'close-up', angle: 'eye level', view: 'third-person', motion: 'static' }, subjects: [{ name: 'Mira', position: 'center', facing: 'camera', pose: 'crouching' }] }
  ]
  g.__llm = (req) => {
    // The keyframe's prompt written from the turn (prompt-writer.ts) — not the scene director.
    if (/You write the prompt for an image model/.test(req.system ?? '')) {
      writes++
      return { text: 'Wide high-angle shot of a forest camp at night in firelight: Mira crouches by the fire on the left while Kael stands at the treeline on the right, calling to her.' }
    }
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
  // The clip rides on the keyframe as its last follow-up: one chain in the queue.
  const lastOf = (r) => (r?.then ? lastOf(r.then.request) : r)
  const link = (r) => (r?.then?.request?.then ? link(r.then.request) : r?.then)
  const clipReq = sub.length === 1 ? lastOf(sub[0]) : sub[1]
  const clip = String(clipReq?.params?.prompt ?? '')
  check('keyframe → clip go to the queue as one chain', sub.length === 1 && clipReq?.recipeId === 'h3-fast' && link(sub[0])?.into === 'firstFrame' && link(sub[0])?.fallback === true, `submitted ${sub.length}: ${sub.map((r) => r.recipeId).join(', ')}`)
  check('the keyframe is the turn’s (origin) and marked as a keyframe', sub[0]?.origin?.id === 'adv1' && sub[0]?.origin?.sub === 't1' && sub[0]?.params?.storyKeyframe === true)
  check('the keyframe and the clip show the same shot', /wide/i.test(kf) && /wide/i.test(clip) && /Kael/.test(kf) && /Exactly two people on screen/.test(clip), `\n    keyframe: ${kf}\n    clip: ${clip}`)
  check('the keyframe’s prompt is written from the turn by the story model', writes === 1 && kf.startsWith('Wide high-angle shot of a forest camp'), `writes=${writes}`)
}

console.log('\nthe picture’s prompt from the turn')
{
  const shot = { camera: { shot: 'wide' }, location: { name: 'Forest camp', description: '' }, subjects: [{ name: 'Mira', position: 'left', facing: 'right' }, { name: 'Kael', position: 'right', facing: 'left' }] }
  const draft = 'wide shot, Forest camp, night, firelight, Mira crouching by the fire on the left, Kael at the treeline on the right'
  const opts = { absent: ['Bren'], tags: false, draft }
  const keeps = (t, o = opts) => writer.keepsFacts(t, shot, o)
  const ok = (cond, name) => check(name, cond)
  ok(keeps('A wide shot of a forest camp at night: Mira crouches by the fire on the left while Kael waits at the treeline on the right.') === undefined, 'a prose rewrite that keeps everyone stands')
  ok(/left out Kael/.test(keeps('A wide shot of a forest camp at night: Mira crouches by the fire on the left, alone with the embers and the dark.') ?? ''), 'one that loses someone is dropped')
  ok(/brought in Bren/.test(keeps('A wide shot of a forest camp at night: Mira crouches by the fire while Kael and Bren talk at the treeline.') ?? ''), 'one that brings in someone who isn’t there is dropped')
  ok(/you/.test(keeps('A wide shot of a forest camp: Mira and Kael look at you across the fire, the night pressing in from the trees.') ?? ''), 'one that says “you” is dropped')
  ok(/JSON/.test(keeps('{"place": "Forest camp", "subjects": ["Mira", "Kael"], "camera": "wide", "time": "night"}') ?? ''), 'JSON isn’t a prompt')
  ok(/not tags/.test(keeps('A wide shot of Mira and Kael at the forest camp at night, the fire burning low between them.', { ...opts, tags: true }) ?? ''), 'prose where the model reads tags is dropped')
  ok(keeps('1girl, 1boy, Mira, Kael, forest camp, night, campfire, firelight, wide shot, crouching, standing, treeline', { ...opts, tags: true }) === undefined, 'tags for a tag model stand')
}

// ═══ 3. Requests ═════════════════════════════════════════════════════════════════════════════════════════════════════
// How stills' requests are built: who is in the frame (the roster, who to leave out), which pictures go along (budgets,
// the place's picture, carrying on), the editor (never Kontext for several pictures), failed repaints, clip continuity.

const qwen = { id: 'qwen21-edit', name: 'Qwen Image 2.1 Edit', kind: 'image', mode: 'reference', available: true, params: [{ key: 'prompt' }, { key: 'images', type: 'images', maxItems: 10 }, { key: 'aspect' }] }
const klein = { id: 'flux2-klein', name: 'Flux 2 Klein', kind: 'image', mode: 'reference', available: true, params: [{ key: 'prompt' }, { key: 'images', type: 'images', maxItems: 4 }, { key: 'aspect' }] }
const kontext = { id: 'flux-kontext', name: 'Flux Kontext', kind: 'image', mode: 'image-edit', available: true, params: [{ key: 'prompt' }, { key: 'images', type: 'images', maxItems: 2 }] }
const krea = { id: 'krea2-t2i', name: 'Krea', kind: 'image', mode: 'text', available: true, params: [{ key: 'prompt' }, { key: 'negative' }, { key: 'aspect' }, { key: 'initImage', type: 'image' }, { key: 'denoise' }] }
/** The recipes ComfyUI lists, and the image editor chosen in Settings → Images (if any). */
const setup = (recipes, edits) => {
  g.__gen.recipes = recipes
  g.__gen.models = {}
  g.__settings.imageGen = edits ? { edits: { recipeId: edits } } : {}
  g.__toasts = []
}
/** A turn's still in the library, made for `text`, showing `people`. */
const still = (id, text, people, extra = {}) => {
  data.assets[id] = { ...asset(id, 1344, 768, { storyTextSig: director.textSig(text), storyPeopleNames: people, storyLocation: tavern.id }), createdAt: 1, ...extra }
  return { kind: 'image', assetId: id }
}
/** A plan made for `text` (the current words of its turn). */
const shotOf = (text, subjects, extra = {}) => ({ ...prevShot(subjects, extra), textSig: director.textSig(text) })
/** A turn with its plan for its own words. */
const planned = (id, text, subjects, extra = {}, media) => turn(id, text, { shot: shotOf(text, subjects, extra), ...(media ? { media } : {}) })
const stillOf = async (adv, target) => (await media.planStill(adv, target, { aspect: '16:9', reuse: true })).req
const kreaStory = { settings: { imageGen: { aspect: '16:9' }, imageRecipeId: 'krea2-t2i' } }

console.log('the roster, and who to leave out')
{
  setup([qwen])
  const t1 = 'Mira, Kael and Rhys drink at the bar.'
  const a1 = planned('r1', t1, [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'center'), subj('Rhys', 'rhys', 'right')], {}, [still('st-r1', t1, ['Mira', 'Kael', 'Rhys'])])
  const a2 = planned('r2', 'Mira turns to Kael.', [subj('Kael', 'kael', 'right', { facing: 'left', pose: 'leaning on the bar' }), subj('Mira', 'mira', 'left', { facing: 'right', holding: ['map'] })])
  const r = await stillOf(adv5([a1, a2]), a2)
  const p = String(r.params.prompt)
  check('fewer people than the moment before: it carries on from that still (image 1)', r.recipeId === 'qwen21-edit' && r.params.images[0] === 'st-r1', JSON.stringify(r.params.images))
  check('…with who is there, left to right', /Exactly two people in the frame, left to right: Mira \(first from the left, in profile facing frame right; holding the map\) — the face, hair and outfit of <image\d>; Kael \(second from the left, in profile facing frame left; leaning on the bar\) — the face, hair and outfit of <image\d>\. Nobody else\./.test(p), p)
  check('…who from it isn’t here', /Rhys from <image1> is not here — leave them out\./.test(p), p)
  check('…and the rules', /Never mix one person's look with another's\. Pose people as described, not as in their pictures\./.test(p), p)
  check('the still remembers who it shows', JSON.stringify(r.params.storyPeopleNames) === '["Kael","Mira"]', JSON.stringify(r.params.storyPeopleNames))

  const a3 = planned('r3', 'Bo bursts in and sits beside Mira.', [subj('Mira', 'mira', 'left'), subj('Bo', 'bo', 'center'), subj('Sam the barkeep', undefined, 'right', { look: 'a bald barkeep with a grey beard' })])
  const q = await stillOf(adv5([a1, a3]), a3)
  const qp = String(q.params.prompt)
  check('someone arrived: not carried on from — the place’s picture, after the people', q.params.images[0] !== 'st-r1' && q.params.images.at(-1) === 'st-r1', JSON.stringify(q.params.images))
  check('…whose people who aren’t here are left out by name', /Kael and Rhys from <image3> are not here — leave them out\./.test(qp), qp)
  check('…everyone counted, whoever has no picture described', /Exactly three people in the frame/.test(qp) && /Sam the barkeep \([^)]*\) — no picture/.test(qp) && qp.includes('a bald barkeep with a grey beard'), qp)
}

console.log('stills made for other words')
{
  setup([qwen])
  const old = 'The five of you drink at the bar.'
  const fresh = 'The bar is empty but for Mira.'
  const a2 = planned('s2', 'Mira sighs.', [subj('Mira', 'mira', 'center')])
  // Turn 1 was retried: its words changed; its plan and its still are of the old ones.
  const a1 = turn('s1', fresh, { shot: shotOf(old, [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'right')]), media: [still('st-s1', old, ['Mira', 'Kael'])] })
  check('a retried turn’s old still is neither carried on from nor the place', !(await stillOf(adv5([a1, a2]), a2)).params.images.includes('st-s1'))
  const b1 = planned('s1', fresh, [subj('Mira', 'mira', 'center')], {}, [still('st-s1', old, ['Mira'])])
  check('…also when only the still is old', !(await stillOf(adv5([b1, a2]), a2)).params.images.includes('st-s1'))
  const c1 = planned('s1', fresh, [subj('Mira', 'mira', 'center')], {}, [still('st-c1', fresh, ['Mira'])])
  check('…one made for its words is', (await stillOf(adv5([c1, a2]), a2)).params.images[0] === 'st-c1')
}

console.log('picture budgets')
{
  setup([klein])
  const t = 'Everyone gathers at the bar.'
  const all = [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'left'), subj('Rhys', 'rhys', 'center'), subj('Ana', 'ana', 'right'), subj('Bo', 'bo', 'right')]
  const a = planned('k1', t, all, { change: 'new' })
  const r = await stillOf(adv5([a]), a)
  const kp = String(r.params.prompt)
  check('Klein: four pictures at most', r.recipeId === 'flux2-klein' && r.params.images.length === 4, JSON.stringify(r.params.images))
  check('…the fifth person in words, and counted', /Exactly five people in the frame/.test(kp) && /Bo \([^)]*\) — no picture: Bo: tall, dark coat/.test(kp), kp)

  setup([klein, krea])
  const b = planned('k2', t, all.slice(0, 4), { change: 'new' })
  const f = await stillOf(adv5([b], kreaStory), b)
  const pass = f.then?.request
  const fp = String(pass?.params.prompt)
  check('a painting model paints (a draft), Klein repaints the people', f.recipeId === 'krea2-t2i' && pass?.recipeId === 'flux2-klein' && f.params.storyStage === 'draft' && pass?.params.storyStage === 'faces', `${f.recipeId} ${pass?.recipeId} ${f.params.storyStage}`)
  check('…three pictures besides the painting; the fourth person stays as painted, counted', pass?.params.images.length === 3 && /exactly four people in the foreground, left to right/.test(fp) && /Ana, [^;]* — as painted/.test(fp), fp)
  check('…only those it puts in are its characters', JSON.stringify(pass?.characterIds) === '["mira","kael","rhys"]', JSON.stringify(pass?.characterIds))

  setup([qwen])
  data.characters.mira.sheet['full-body'] = 'mira-fb'
  data.characters.kael.sheet['full-body'] = 'kael-fb'
  data.assets['mira-fb'] = asset('mira-fb')
  data.assets['kael-fb'] = asset('kael-fb')
  data.assets['stag-wide'] = asset('stag-wide', 1344, 768)
  const stag = { id: 'loc-stag', type: 'location', name: 'The Gilded Stag', entry: 'A smoky tavern.', triggers: 'Gilded Stag', createdAt: 0, updatedAt: 0, sheet: { views: { wide: 'stag-wide' } } }
  const c = planned('k3', t, all.slice(0, 4))
  const withSheet = adv5([c])
  withSheet.cards.push(stag)
  const q = await stillOf(withSheet, c)
  check('Qwen: six pictures — one per person, the place, then a second for the first', JSON.stringify(q.params.images) === '["mira-f","kael-f","rhys-f","ana-f","stag-wide","mira-fb"]', JSON.stringify(q.params.images))
  check('…numbered for who they are', /Mira \([^)]*\) — the face, hair and outfit of <image1> and <image6>/.test(String(q.params.prompt)) && /<image5> shows the place/.test(String(q.params.prompt)), String(q.params.prompt))
}

console.log('the place’s picture')
{
  const t1 = 'Mira and Kael at the bar.'
  const t0 = 'The bar, empty at dawn.'
  const a0 = planned('p0', t0, [], {}, [still('pl-empty', t0, [])])
  const a1 = planned('p1', t1, [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'right')], {}, [still('pl-people', t1, ['Mira', 'Kael'])])
  const target = turn('p2', 'Mira waits.')
  const here = { location: tavern, change: 'same' }
  check('a still with nobody in it beats a newer one with people', media.placePicture(adv5([a0, a1, target]), here, target)?.id === 'pl-empty')
  check('…one with people says who', JSON.stringify(media.placePicture(adv5([a1, target]), here, target)) === '{"id":"pl-people","people":["Mira","Kael"]}', JSON.stringify(media.placePicture(adv5([a1, target]), here, target)))
  const sheet = adv5([a0, a1, target])
  sheet.cards.push({ id: 'loc-stag', type: 'location', name: 'The Gilded Stag', entry: 'A smoky tavern.', triggers: 'Gilded Stag', createdAt: 0, updatedAt: 0, sheet: { views: { wide: 'stag-wide' } } })
  check('the location sheet’s view beats both', JSON.stringify(media.placePicture(sheet, here, target)) === '{"id":"stag-wide","people":[],"sheet":true}')

  setup([klein, krea])
  const b = planned('p3', 'Mira waits by the bar.', [subj('Mira', 'mira', 'center')], { continuous: false })
  const f = await stillOf(adv5([a0, b], kreaStory), b)
  check('a painting model’s repaint gets the place’s picture too', f.then?.request.params.images.includes('pl-empty') && /The setting is exactly the place in image 3/.test(String(f.then?.request.params.prompt)), JSON.stringify(f.then?.request.params.images))
}

console.log('image to image carries on only with the same people')
{
  setup([krea])
  const t1 = 'Mira and Kael talk at the bar.'
  const two = (pose = 'standing') => [subj('Mira', 'mira', 'left', { pose }), subj('Kael', 'kael', 'right', { pose: 'standing' })]
  const a1 = planned('i1', t1, two(), {}, [still('st-i1', t1, ['Mira', 'Kael'])])
  const same = planned('i2', 'Kael goes on talking.', two())
  const r = await stillOf(adv5([a1, same], kreaStory), same)
  check('the same people, the same pose: a small step (0.58)', r.params.initImage === 'st-i1' && r.params.denoise === 0.58, `${r.params.initImage} ${r.params.denoise}`)
  const sat = planned('i2', 'Mira sits down at the bar.', two('sitting at the bar'))
  const s = await stillOf(adv5([a1, sat], kreaStory), sat)
  check('…someone’s pose changed: free to re-pose them (0.85)', s.params.initImage === 'st-i1' && s.params.denoise === 0.85, `${s.params.initImage} ${s.params.denoise}`)
  const left = planned('i2', 'Kael leaves; Mira stays.', [subj('Mira', 'mira', 'left', { pose: 'standing' })])
  check('…someone left: not carried on from (no ghost)', (await stillOf(adv5([a1, left], kreaStory), left)).params.initImage !== 'st-i1')
}

console.log('the image editor for several pictures')
{
  setup([kontext, qwen], 'flux-kontext')
  const a = planned('x1', 'Mira and Kael at the bar.', [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'right')], { change: 'new' })
  const r = await stillOf(adv5([a]), a)
  check('a chosen Kontext isn’t given a scene’s pictures: Qwen does it', r.recipeId === 'qwen21-edit' && ['mira-f', 'kael-f'].every((id) => r.params.images.includes(id)), r.recipeId)
  await stillOf(adv5([a]), a)
  check('…said once a session', g.__toasts.length === 1 && /one picture at a time/.test(g.__toasts[0].title), JSON.stringify(g.__toasts))
  const kontextStory = { settings: { imageGen: { aspect: '16:9' }, imageRecipeId: 'flux-kontext' } }
  const k = await stillOf(adv5([a], kontextStory), a)
  check('the story’s model set to Kontext: the still still gets its pictures', k.recipeId === 'qwen21-edit' && ['mira-f', 'kael-f'].every((id) => k.params.images.includes(id)), `${k.recipeId} ${JSON.stringify(k.params.images)}`)
  setup([kontext, krea], 'flux-kontext')
  const n = await stillOf(adv5([a], kontextStory), a)
  check('…with no other editor it is painted from words, never sent to Kontext without a picture', n.recipeId === 'krea2-t2i', n.recipeId)
}

console.log('which clip a clip carries on from')
{
  const clip = (id, text, ids, extra = {}) => {
    data.assets[id] = { id, kind: 'video', path: `C:/x/${id}.mp4`, name: id, width: 1344, height: 768, params: { storyTextSig: director.textSig(text), storyLocation: tavern.id }, characterIds: ids, createdAt: 2, ...extra }
    return { kind: 'video', assetId: id }
  }
  const t1 = 'Mira and Kael by the hearth.'
  const a1 = planned('c1', t1, [subj('Mira', 'mira', 'left'), subj('Kael', 'kael', 'right')], {}, [still('cs-1', t1, ['Mira', 'Kael']), clip('cl-1', t1, ['mira', 'kael'])])
  const target = turn('c3', 'Mira stands.')
  const shot = shotOf('Mira stands.', [subj('Mira', 'mira', 'left')])
  const from = (actions, s = shot) => media.previousClip(adv5([...actions, target]), target, s, '16:9')?.id
  check('the clip of the turn before, same place, with everyone in this shot', from([a1]) === 'cl-1')
  check('…passages without a shot in between are fine', from([a1, turn('c2', 'Silence.')]) === 'cl-1')
  check('…not when someone in this shot isn’t in it', from([a1], shotOf('Mira stands.', [subj('Mira', 'mira', 'left'), subj('Rhys', 'rhys', 'right')])) === undefined)
  check('…not when a still of that moment came after it', from([{ ...a1, media: [...a1.media, still('cs-1b', t1, ['Mira'], { createdAt: 5 })] }]) === undefined)
  check('…not past a nearer turn with a shot', from([a1, planned('c2', 'Mira looks at the fire.', [subj('Mira', 'mira', 'left')])]) === undefined)
  check('…not a retried turn’s clip', from([{ ...a1, text: 'Mira alone by the hearth.' }]) === undefined)
}

console.log('a failed repaint leaves its draft')
{
  // The real stores/gen.ts (the engine bundle above has a stub), its waits answered from these jobs.
  const genDir = mkdtempSync(join(tmpdir(), 'story-gen-'))
  const real = { name: 'real-gen', setup: (b) => (b.onResolve({ filter: /^@\/stores\/gen$/ }, () => ({ path: resolveTs(join(renderer, 'stores/gen')) })), plugin.setup(b)) }
  await build({ stdin: { contents: `export * from '@/stores/gen'`, resolveDir: renderer, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', target: 'node22', outfile: join(genDir, 'gen.mjs'), logLevel: 'error', plugins: [real], nodePaths: [join(root, 'node_modules')] })
  const gen = await import(pathToFileURL(join(genDir, 'gen.mjs')).href)
  rmSync(genDir, { recursive: true, force: true })
  const jobs = {
    paint: { id: 'paint', status: 'done', outputs: ['draft-1'], then: { request: {}, into: 'images', fallback: true }, next: 'faces' },
    faces: { id: 'faces', status: 'error', error: 'Out of memory', outputs: [], prev: 'paint', characterIds: ['mira'] },
    paint2: { id: 'paint2', status: 'done', outputs: ['draft-2'], then: { request: {}, into: 'images', fallback: true }, next: 'faces2' },
    faces2: { id: 'faces2', status: 'done', outputs: ['final-2'], prev: 'paint2' },
    paint3: { id: 'paint3', status: 'done', outputs: ['draft-3'], then: { request: {}, into: 'images' }, next: 'faces3' },
    faces3: { id: 'faces3', status: 'error', error: 'boom', outputs: [], prev: 'paint3' }
  }
  g.__invoke = { 'gen:wait': (id) => jobs[id] }
  const r = await gen.chainResult('paint')
  check('the draft stands, marked as one, with the repaint’s error', r.stage === 'draft' && r.outputs[0] === 'draft-1' && r.failed?.error === 'Out of memory' && r.failed?.characterIds?.[0] === 'mira', JSON.stringify(r))
  const ok = await gen.chainResult('paint2')
  check('a repaint that worked is the result', ok.stage === undefined && ok.outputs[0] === 'final-2')
  const none = await gen.chainResult('paint3')
  check('no fallback: nothing', none.outputs.length === 0 && none.job.id === 'faces3')
}

// ═══ 4. Inside and outside, who is there, how they look ══════════════════════════════════════════════════════════════

console.log('inside or outside: the passage’s own moves')
{
  const cue = (t, self = ['dee']) => setting.settingCue(t, self)?.setting
  check('“you step inside” → inside', cue('You step inside and shake the rain from your coat.') === 'interior')
  check('“push into the bakery” → inside, the bakery', cue('You push into the bakery, the bell jangling.') === 'interior' && setting.settingCue('You push into the bakery, the bell jangling.').place === 'bakery')
  check('“follow Kael out into the rain” → outside', cue('You follow Kael out into the rain.') === 'exterior')
  check('“you leave the inn” → outside it', cue('You leave the inn and walk down Lantern Row.') === 'exterior' && setting.settingCue('You leave the inn and walk down Lantern Row.').leaving === true)
  check('“Kael storms out” moves him, not the camera', cue('Kael storms out, slamming the door.') === undefined)
  check('“looks outside the window” says nothing', cue('You look outside the window at the storm.') === undefined)
  check('“inside your bag” says nothing', cue('You reach inside your bag for the letter.') === undefined)
  check('“run out of time” says nothing', cue('You run out of time.') === undefined)
  check('“you and Mira head into the forest” → outside', cue('You and Mira head into the forest.') === 'exterior')
  check('“head to the inn” stops at its door (nothing said)', cue('You head to the inn.') === undefined)
  check('speech doesn’t count (“Let’s go inside,” she says)', cue('"Let\'s go inside," Mira says.') === undefined)
  check('the last move wins (in, then out again)', cue('You step inside the shop, buy a loaf, and step back out into the cold.') === 'exterior')
  check('third person: the protagonist’s moves move the camera', cue('Rook steps into the warehouse.', ['rook']) === 'interior' && cue('Rook steps into the warehouse.', []) === undefined)
  const kind = setting.placeSetting
  check('places: a tavern is a building, a street outdoors, a throne room inside', kind('The Gilded Stag', 'A smoky tavern by the river.') === 'both' && kind('Lantern Row', 'A narrow street of paper lanterns.') === 'exterior' && kind('Throne Room') === 'interior')
  check('…the head of the name decides (“Lou’s Pawn on Dock Street” is a building; “the inn’s common room” a room)', kind("Lou's Pawn on Dock Street") === 'both' && kind("the inn's common room") === 'interior')
  check('…a ship’s bridge is a room, “town hall” a building, “the great hall” a room', kind("the ship's bridge") === 'interior' && kind('Town Hall') === 'both' && kind('the great hall') === 'interior')
}

console.log('inside or outside: the plan')
{
  // The tavern is a building (its description says so); the scene was outside it at the last shot.
  const outside = { ...prevShot([subj('Mira', 'mira', 'left')]), setting: 'exterior', textSig: director.textSig('Mira waits outside.') }
  const a0 = turn('s0', 'Mira waits outside.', { shot: outside })
  const a1 = turn('s1', 'You push the door open and step inside, out of the rain. Mira follows you in.')
  const wrong = plan(adv5([a0, a1]), a1, raw([{ name: 'Mira', position: 'left' }], { place: { name: 'The Gilded Stag', same_as_previous: true, setting: 'exterior' }, prompt: 'Medium shot of Mira outside the tavern in the rain, wet cobblestones.' }))
  check('the passage’s “step inside” beats the director’s “exterior”', wrong.setting === 'interior', wrong.setting)
  check('…and its prose for the outside is dropped (built again from the plan)', wrong.prompt === undefined, wrong.prompt)
  check('…the same place, another side of it', wrong.location.id === tavern.id && wrong.change === 'same', `${wrong.location.id} ${wrong.change}`)
  const a2 = turn('s2', 'You and Mira drink by the fire.')
  const carried = plan(adv5([a0, { ...a1, shot: { ...wrong, textSig: director.textSig(a1.text) } }, a2]), a2, raw([{ name: 'Mira' }], { place: { name: 'The Gilded Stag', same_as_previous: true } }))
  check('nothing said: the side carries on from the shot before', carried.setting === 'interior', carried.setting)
  const a3 = turn('s3', 'You step back out into the rain with Mira.')
  const out = plan(adv5([a0, a3]), a3, raw([{ name: 'Mira' }], { place: { name: 'The Gilded Stag', same_as_previous: true, setting: 'interior' } }))
  check('“step back out into the rain” → outside the same tavern', out.setting === 'exterior' && out.location.id === tavern.id, `${out.setting} ${out.location.id}`)
  const a4 = turn('s4', 'You leave the tavern and duck into the bakery across the lane.')
  const bakery = plan(adv5([a0, a4]), a4, raw([], { place: { name: 'The Gilded Stag', same_as_previous: true } }))
  check('a place entered without a proper name (“the bakery”) is a new place, inside', bakery.change === 'new' && /bakery/i.test(bakery.location.name) && bakery.setting === 'interior', `${bakery.change} ${bakery.location.name} ${bakery.setting}`)
  const a5 = turn('s5', 'You slip into the back room.')
  const room = plan(adv5([a0, a5]), a5, raw([], { place: { name: 'The Gilded Stag', same_as_previous: true } }))
  check('“the back room” of the tavern is a room of its own, named after it, inside', room.location.name === 'The Gilded Stag — back room' && room.change === 'new' && room.setting === 'interior', `${room.location.name} ${room.change} ${room.setting}`)
  const theirs = plan(adv5([a0, a5]), a5, raw([], { place: { name: 'Back Room', same_as_previous: false } }))
  check('…also when the director calls it just “Back Room”', theirs.location.name === 'The Gilded Stag — back room', theirs.location.name)
  const a5b = turn('s5b', 'You head into the common room.')
  const main = plan(adv5([a0, a5b]), a5b, raw([], { place: { name: 'The Gilded Stag', same_as_previous: true } }))
  check('“the common room” is the tavern itself, inside', main.location.id === tavern.id && main.setting === 'interior', `${main.location.name} ${main.setting}`)
  const street = { id: 'row-1', name: 'Lantern Row', description: 'A narrow street of paper lanterns.' }
  const onRow = adv5([turn('s6', 'You stand on Lantern Row.', { shot: { ...prevShot([]), location: street, textSig: director.textSig('You stand on Lantern Row.') } }), turn('s7', 'Paper lanterns sway overhead.')], { scene: { locationId: street.id, places: [{ ...street, seenAt: 0 }] } })
  const row = director.normalizeShot(raw([], { place: { name: 'Lantern Row', same_as_previous: true, setting: 'interior' } }), { adv: onRow, target: onRow.actions[1], quotes: [], people: dialogue.storyPeople(onRow), passage: onRow.actions[1].text, here: onRow.scene.places[0], prev: director.previousShot(onRow, onRow.actions[1]), third: false, pname: 'Dee' })
  check('a street is outdoors whatever the director says', row.setting === 'exterior', row.setting)
  const sc = director.sceneAfter(adv5([]).scene, wrong)
  check('the scene keeps the side, and the place what it is', sc.setting === 'interior' && sc.places.find((p) => p.id === tavern.id)?.setting === 'both', JSON.stringify(sc.places))
}

console.log('inside or outside: pictures of the place')
{
  const card = (views, extra = {}) => ({ id: 'loc-stag', type: 'location', name: 'The Gilded Stag', entry: 'A smoky tavern by the river.', triggers: 'Gilded Stag', createdAt: 0, updatedAt: 0, sheet: { views, ...extra } })
  data.assets['stag-wide'] = asset('stag-wide', 1344, 768)
  data.assets['stag-inside'] = asset('stag-inside', 1344, 768)
  data.assets['stag-inside-close'] = asset('stag-inside-close', 1344, 768)
  const target = turn('v1', 'Mira waits.')
  const pic = (cards, shot) => media.placePicture(adv5([target], { cards }), { location: tavern, change: 'same', ...shot }, target)?.id
  check('an old sheet of a building (all outside): an interior shot gets none of it', pic([card({ wide: 'stag-wide' })], { setting: 'interior' }) === undefined)
  check('…an exterior shot gets its establishing view', pic([card({ wide: 'stag-wide' })], { setting: 'exterior' }) === 'stag-wide')
  check('a building’s sheet with its inside: an interior shot gets the inside', pic([card({ wide: 'stag-wide', inside: 'stag-inside' }, { setting: 'both' })], { setting: 'interior' }) === 'stag-inside')
  check('…a close interior shot the closer inside view', pic([card({ wide: 'stag-wide', inside: 'stag-inside', 'inside-close': 'stag-inside-close' }, { setting: 'both' })], { setting: 'interior', camera: { shot: 'close-up', angle: 'eye level', view: 'third-person' } }) === 'stag-inside-close')
  check('…and the outside for an exterior shot', pic([card({ wide: 'stag-wide', inside: 'stag-inside' }, { setting: 'both' })], { setting: 'exterior' }) === 'stag-wide')
  const room = { id: 'loc-room', type: 'location', name: 'Throne Room', entry: 'Marble pillars and a golden throne.', triggers: 'Throne Room', createdAt: 0, updatedAt: 0, sheet: { views: { wide: 'stag-wide' } } }
  const throne = { id: 'throne', name: 'Throne Room', description: 'marble pillars' }
  check('a room has no outside to show', media.placePicture(adv5([target], { cards: [room] }), { location: throne, change: 'same', setting: 'exterior' }, target) === undefined)
  check('views a building’s sheet has: outside and its main room', locations.viewsFor('both').map((v) => v.view).join(',') === 'wide,reverse,high,night,inside,inside-reverse,inside-side,inside-close')
  check('…an old building sheet misses its inside views', locations.missingViews(card({ wide: 'stag-wide', reverse: 'stag-wide', high: 'stag-wide', night: 'stag-wide' })).join(',') === 'inside,inside-reverse,inside-side,inside-close')
  // Stills of the place: only the same side.
  const t1 = 'Mira at the bar.'
  const a1 = planned('v0', t1, [], { setting: 'exterior' }, [still('out-still', t1, [], { params: { storyTextSig: director.textSig(t1), storyPeopleNames: [], storyLocation: tavern.id, storySetting: 'exterior' } })])
  check('a still of the outside is no place picture for an interior shot', media.placePicture(adv5([a1, target]), { location: tavern, change: 'same', setting: 'interior' }, target) === undefined)
  check('…it is for an exterior one', media.placePicture(adv5([a1, target]), { location: tavern, change: 'same', setting: 'exterior' }, target)?.id === 'out-still')
  setup([krea])
  const inside = planned('v2', 'Mira steps inside.', [subj('Mira', 'mira', 'left', { pose: 'standing' })], { setting: 'interior' })
  const outStill = planned('v0', t1, [subj('Mira', 'mira', 'left', { pose: 'standing' })], { setting: 'exterior' }, [still('out-still2', t1, ['Mira'])])
  const r = await stillOf(adv5([outStill, inside], kreaStory), inside)
  check('image to image never carries an outside still into an interior one', r.params.initImage !== 'out-still2', r.params.initImage)
  check('…the prompt leads with the interior, and the negative keeps the sky out', /Interior, inside The Gilded Stag/.test(String(r.params.prompt)) && /outdoors, sky/.test(String(r.params.negative)), `${r.params.prompt} | ${r.params.negative}`)
  check('…the still records its side', r.params.storySetting === 'interior')
}

console.log('who is there: pronouns, people the director left out, card-less names')
{
  const people = dialogue.storyPeople(adv5([]))
  const refs = poses.referredIn('She slides the map across the bar. Her eyes narrow.', director.poseActors(adv5([]), people), 'Mira sets down two mugs.')
  check('“she” at a passage’s start is whoever was named last', refs.get('mira')?.by === 'pronoun', JSON.stringify([...refs]))
  const b0 = turn('w0', 'Mira sets down two mugs and pulls up a stool.')
  const b1 = turn('w1', 'She slides the map across the bar towards you.')
  const kept = plan(adv5([b0, b1]), b1, raw([{ name: 'Mira', position: 'left' }]))
  check('…so she is in the picture', names(kept) === 'Mira', names(kept))
  const c0 = turn('x0', 'Kael leans against the wall by the hearth, arms crossed.')
  const c1 = turn('x1', 'The fire pops. Somewhere a door creaks.')
  const c2 = turn('x2', '"We leave at dawn," Mira says, tapping the map.')
  const lately = plan(adv5([c0, c1, c2]), c2, raw([{ name: 'Mira', position: 'left' }, { name: 'Kael', position: 'right' }]))
  check('someone named in the last few passages here stays when the director keeps them', names(lately) === 'Mira, Kael', names(lately))
  const moved = adv5([c0, turn('x1b', 'You push through the doors of the Silver Hall.'), c2], { cards: [...adv5([]).cards, { id: 'loc-hall', type: 'location', name: 'Silver Hall', entry: 'A great hall of silver.', triggers: 'Silver Hall', createdAt: 0, updatedAt: 0 }] })
  check('…not after the story went somewhere else', !names(plan(moved, moved.actions[2], raw([{ name: 'Mira' }, { name: 'Kael' }]))).includes('Kael'))
  const d1 = turn('y1', 'Mira and Kael sit down across from you, still arguing.')
  const added = plan(adv5([d1]), d1, raw([{ name: 'Mira', position: 'left' }]))
  check('someone the telling names doing something here, whom the director left out, is put in', names(added) === 'Mira, Kael', names(added))
  const close = plan(adv5([d1]), d1, raw([{ name: 'Mira', position: 'center' }], { camera: { shot: 'close-up', angle: 'eye level', view: 'third-person' } }))
  check('…not into a close-up of someone else', names(close) === 'Mira', names(close))
  const absentK = plan(adv5([d1]), d1, raw([{ name: 'Mira' }], { absent: ['Kael'] }))
  check('…nor when the director says they aren’t here', names(absentK) === 'Mira', names(absentK))
  const f0 = turn('f0', 'Mira counts the coins at the corner table.', { shot: prevShot([subj('Mira', 'mira', 'left')]) })
  const f1 = turn('f1', 'You step outside for a breath of air. The rain has stopped.')
  const f2 = turn('f2', 'You head back in. The taproom has emptied. She is still at the corner table, stacking the crowns Kael paid her, and looks up when you sit down across from her.')
  const told = plan(adv5([f0, f1, f2]), f2, raw([{ name: 'Kael', position: 'right' }], { place: { name: 'The Gilded Stag', same_as_previous: true } }))
  check('“she” acting here for someone last here (Mira) is put in, even when the director forgot her', names(told).includes('Mira'), names(told))
  check('…and “the crowns Kael paid her” doesn’t put Kael here', !names(told).includes('Kael'), names(told))
  const stray = plan(adv5([f0, f1, f2]), f2, raw([{ name: 'Mira', position: 'right' }], { moment: 'You sit down across from the girl, who counts her coins.', place: { name: 'The Gilded Stag', same_as_previous: true } }))
  check('a moment that brings in someone who isn’t here (“the girl”) gives way to the passage, “she” named', /Mira is still at the corner table/.test(stray.moment ?? '') && !/girl/i.test(stray.moment ?? '') && !/Kael/.test(stray.moment ?? ''), stray.moment)
  check('…but “Kael paid her the crowns” would (he acts here)', director.namedInNarration('Kael paid her the crowns and left.', ['kael']) && !director.namedInNarration('She stacks the crowns Kael paid her.', ['kael']))
  check('a prose prompt that paints someone the plan doesn’t have is set aside', media.strangerIn('Kael counts coins. The girl looks up toward Dee.', { subjects: [subj('Kael', 'kael', 'right')], moment: 'Kael counts coins' }) && !media.strangerIn('Lou, a heavyset man, polishes a tankard.', { subjects: [subj('Lou', undefined, 'center', { look: 'a heavyset man with a moustache' })] }))
  const g0 = turn('g0', 'You wait in the taproom.', { shot: prevShot([]) })
  const g1 = turn('g1', 'You follow Lou into the cellar to fetch the coin. Barrels line the damp stone walls.')
  const cellar = plan(adv5([g0, g1]), g1, raw([], { place: { name: 'Storeroom', same_as_previous: false } }))
  check('a room inside the building the director names plainly (“Storeroom”) is named after the building', cellar.location.name === 'The Gilded Stag — storeroom' || cellar.location.name === 'The Gilded Stag — cellar', cellar.location.name)
  const e1 = turn('z1', 'Lou wipes down the counter and watches you.')
  const lou = plan(adv5([e1]), e1, raw([{ name: 'Lou Petrakis', position: 'center', look: 'a heavyset pawnbroker' }]))
  check('someone with no card is found by either name (“Lou” for Lou Petrakis)', names(lou) === 'Lou Petrakis', names(lou))
}

console.log('how people look: from the story')
{
  const story = { cards: [], memory: { scenes: [], relationships: [{ name: 'Emma', role: 'Girlfriend', text: 'Emma has short silver hair and always wears her red bomber jacket.' }] }, plot: { plotEssentials: '' }, actions: [{ id: 'l0', type: 'continue', text: 'A woman named Vera steps out of the crowd. She wears a long green coat, a scar across her left cheek. "Looking for someone?"' }] }
  const vera = looks.storyLook(story, 'Vera')
  check('a passage’s introduction gives the look (the sentence after the name too)', /green coat/.test(vera ?? '') && /scar/.test(vera ?? '') && !/Looking for/.test(vera ?? ''), vera)
  const emma = looks.storyLook(story, 'Emma')
  check('the story’s memory gives it (the relationship note)', /silver hair/.test(emma ?? '') && /red bomber jacket/.test(emma ?? ''), emma)
  check('what they do stays out (“wipes down the bar”)', JSON.stringify(looks.lookPhrases('Mira, a red-haired innkeeper with a scar across her cheek, wipes down the bar.', ['mira'])) === '["a red-haired innkeeper with a scar across her cheek"]', JSON.stringify(looks.lookPhrases('Mira, a red-haired innkeeper with a scar across her cheek, wipes down the bar.', ['mira'])))
  check('nobody described: nothing', looks.storyLook(story, 'Kael') === undefined)
  const v1 = turn('lv', 'A woman named Vera steps out of the crowd. She wears a long green coat, a scar across her left cheek.')
  const v2 = turn('lv2', 'Vera leans on the railing.')
  const shot = plan(adv5([v1, v2]), v2, raw([{ name: 'Vera', position: 'center', look: 'a blonde woman in a white dress' }]))
  check('a card-less person is painted as the story described them, not as this plan guessed', /green coat/.test(shot.subjects[0]?.look ?? ''), shot.subjects[0]?.look)
  const sc = director.sceneAfter(undefined, { ...shot, subjects: [{ ...shot.subjects[0], look: 'a tall woman, short grey hair' }, { name: 'Dee', player: true, position: 'left', facing: 'camera', angle: 'front', look: 'x' }] })
  check('the first look shown is kept for later shots (not the player’s)', sc.looks?.vera === 'a tall woman, short grey hair' && !sc.looks?.dee, JSON.stringify(sc.looks))
  const later = director.sceneAfter(sc, { ...shot, subjects: [{ ...shot.subjects[0], look: 'someone else entirely' }] })
  check('…and not replaced by a later one', later.looks?.vera === 'a tall woman, short grey hair')
}

console.log('\n5. The reference models: FastH3 Omni first, H3 Reference when it is the one there or the one asked for')
{
  const omniFile = 'fasth3_omniref_8step_pruned_int8_convrot.safetensors'
  const r2File = 'minimax_h3_ref2va_pruned_int8_convrot.safetensors'
  const rec = (id, available) => ({ id, name: id, kind: 'video', mode: 'reference', available, params: [{ key: 'images', type: 'images' }] })
  const setUp = (omni, r2) => {
    g.__gen.recipes = [rec('h3-fast', true), rec('h3-reference', omni), rec('h3-ref2va', r2)]
    g.__gen.models = { diffusion_models: ['fastvideo_fasth3_8step_v2.safetensors', ...(omni ? [omniFile] : []), ...(r2 ? [r2File] : [])] }
  }
  setUp(true, true)
  check('both installed: automatic clips take FastH3 Omni', characters.refRecipeId() === 'h3-reference' && characters.hasRefModel())
  check('…a story or production that chose H3 Reference keeps it', characters.refRecipeId('h3-ref2va') === 'h3-ref2va' && characters.clipPath({ videoRecipeId: 'h3-ref2va', characters: [] }) === 'fast')
  setUp(false, true)
  check('only H3 Reference installed: references still work, on it', characters.refRecipeId() === 'h3-ref2va' && characters.refRecipeId('h3-reference') === 'h3-ref2va' && characters.hasRefModel())
  setUp(true, false)
  check('only FastH3 Omni: a story that chose H3 Reference carries on with Omni', characters.refRecipeId('h3-ref2va') === 'h3-reference')
  setUp(false, false)
  check('neither: no reference model, clips take FastH3', characters.refRecipeId() === undefined && !characters.hasRefModel())
  check('both count as reference recipes, FastH3 does not', characters.isRefRecipe('h3-reference') && characters.isRefRecipe('h3-ref2va') && !characters.isRefRecipe('h3-fast') && !characters.isRefRecipe(undefined))
  g.__gen.recipes = []
  g.__gen.models = {}
}

function errorOf(e) {
  return e instanceof Error ? e.message : String(e)
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
