// The picture checks' rounds (src/renderer/src/features/studio/director/qa.ts) with fake renders and scripted verdicts:
// a keyframe that fails on a hand is repaired, one with a stranger in it is made again, one that never passes keeps its
// best take with a "needs a look" line; last frames get candidates and the passing one is used; a clip with a cut is
// rendered again; a carried-on take waits for the shot before and starts on its last frame; approved takes land on the
// shot and the turned-down ones go to the Recycle Bin; a stop calls everything off. Pure (no Electron, no GPU): the
// app's stores, flows, renders and the checking model are stubs. Run: node scripts/test-qa.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'qa-'))

// ─── Stubs (everything qa.ts reaches outside its own rules) ─────────────────
const stubs = {
  api: `
export const calls = []
export const errorText = (e) => String(e?.message ?? e)
export async function invoke(ch, ...a) { calls.push([ch, ...a]); if (ch === 'editor:lastFrame') return 'C:/frames/' + a[0] + '-last.png'; return undefined }`,
  characters: `
export const SHEET_SLOTS = [{ slot: 'front', label: 'Front', prompt: 'Front.' }]
export const pickEditRecipe = () => ({ id: 'qwen21-edit', name: 'Qwen Edit', params: [{ key: 'images' }, { key: 'sizeFrom' }] })
export const refBudget = () => 6
export const withEditSettings = (r) => r
export const sheetSlotRequest = (c, slot, edit) => ({ recipeId: edit.id, params: { prompt: slot.prompt, images: [c.referenceAssetId] }, label: c.name, origin: { type: 'character', id: c.id } })`,
  flows: `
export const isFlowCanceled = () => false
export const phases = []
export async function startFlow() {
  return {
    pin: (r) => r,
    async hold(phase, start, until) { phases.push(phase); const v = await start(); void until(v); return v },
    async step(phase, fn) { phases.push(phase); return fn() },
    done() {}
  }
}`,
  inspect: `
import { db } from './db.mjs'
export const checks = []
export const trashed = []
export const inspectLlm = () => ({ connectorId: 'c', model: 'eye' })
export const inspectModelName = () => 'FakeEye'
const verdictFor = (path) => {
  const a = db.all('assets').find((x) => x.path === path)
  const v = globalThis.__verdicts[a.verdict] ?? globalThis.__verdicts.pass
  checks.push(a.id + ':' + a.verdict)
  return { ...v, at: 0 }
}
export async function inspectPicture(o) { return verdictFor(o.path) }
export async function inspectClip(o) { const a = db.get('assets', o.assetId); globalThis.__clipChecks.push({ id: o.assetId, first: o.first, last: o.last }); return verdictFor(a.path) }
export async function noteVerdict() {}
export async function trashTakes(ids) { trashed.push(...ids) }
export async function planTake(o) { return { sees: 'seen', change: 'the camera is closer', beats: ['a', 'b', 'c'], by: 'vision' } }
export async function writeBible() { return 'a bible' }`,
  lipsync: `export const lipSyncPass = () => false; export const needsLipSyncPass = () => false; export const withLipSync = (r) => r`,
  db: `
const cols = {}
const col = (n) => (cols[n] ??= new Map())
export const db = {
  get: (n, id) => col(n).get(id),
  all: (n) => [...col(n).values()],
  async put(n, d) { col(n).set(d.id, d) },
  async update(n, id, fn) { const cur = col(n).get(id); if (!cur) return undefined; const next = fn(cur); col(n).set(id, next); return next },
  async patch(n, id, p) { const cur = col(n).get(id); if (cur) col(n).set(id, { ...cur, ...p }) }
}
export async function loadCollection() {}`,
  gen: `
import { db } from './db.mjs'
let n = 0
const jobs = new Map()
export const submitted = []
export const useGen = { getState: () => ({ recipes: globalThis.__recipes, async submit(req) {
  const id = 'j' + ++n
  const [, shot, part] = (req.origin?.sub ?? '').split(':')
  const key = shot + ':' + part
  const k = (globalThis.__takes[key] = (globalThis.__takes[key] ?? 0) + 1)
  submitted.push({ id, key, k, req })
  const fail = globalThis.__renderFails?.[key + ':' + k]
  const asset = { id: 'a-' + key + '-' + k, kind: part === 'clip' ? 'video' : 'image', path: 'C:/lib/' + key + '-' + k + '.png', source: 'generated', verdict: globalThis.__script[key + ':' + k] ?? 'pass', duration: 4 }
  if (!fail) await db.put('assets', asset)
  jobs.set(id, { job: { id, status: fail ? 'error' : 'done', error: fail ? 'boom' : undefined }, outputs: fail ? [] : [asset.id] })
  return [{ id }]
} }) }
export async function chainResult(id) { await new Promise((r) => setTimeout(r, 1)); return jobs.get(id) }`,
  toast: `export const toasts = []; export const toast = { info: (...a) => toasts.push(a), success: (...a) => toasts.push(a), error: (...a) => toasts.push(a) }`,
  llm: `export const productionLlm = () => ({ connectorId: 'c', model: 'director' })`,
  production: `
import { db } from './db.mjs'
export const getProduction = (id) => db.get('productions', id)
export async function updateProduction(id, fn) { const next = await db.update('productions', id, (cur) => ({ ...fn(cur), updatedAt: Date.now() })); if (!next) throw new Error('gone'); return next }
export const firstLastOn = (p) => p.qa?.firstLast !== false
export const refOf = (p, id) => p.refs.find((r) => r.id === id)
export const sceneOf = (p, id) => p.scenes.find((s) => s.id === id)
export const shotNo = (p, id) => p.shots.findIndex((s) => s.id === id) + 1`,
  refs: `
export const firstRequest = async () => ({ recipeId: 'paint', params: { prompt: 'p' } })
export const viewRequest = () => ({ recipeId: 'qwen21-edit', params: { prompt: 'v' } })
export const viewsOf = () => [{ view: 'wide', label: 'Wide' }]
export const refsBusy = () => false
export const refsSettled = async () => true`,
  shoot: `
export const SIDE = { left: 'on the left', center: 'in the centre', right: 'on the right' }
export const FACING = { camera: 'facing the camera' }
export const UNNAMED_PEOPLE = /crowd/
export const lookOf = (p, c) => c?.appearance || 'a look'
export const stillPrompt = (p, s) => s.action
export const sceneWithPlace = (s) => s
export const refsFor = (p, shot) => ({ people: shot.people.map((x) => ({ person: x, c: { id: 'c-' + x.name, name: x.name } })), characters: [], angles: {}, things: [] })
export const picturesFor = (refs) => refs.people.map((x) => ({ id: 'ref-' + x.person.name, who: x.c, what: 'face' }))
export const renderSeconds = (s) => s.duration
export async function shotGuide() { return { notes: [] } }
export async function keyframeRequest(p, shot, at, run, take) { return { recipeId: 'qwen21-edit', params: { prompt: 'key ' + (take?.notes ?? '') }, origin: { type: 'production', id: p.id, sub: 'take:' + shot.id + ':key' } } }
export async function clipRequest(p, shot, recipe, at, o) { return { recipeId: recipe.id, params: { prompt: 'clip ' + (o.take?.notes ?? ''), firstFrame: o.firstFrame, lastFrame: o.lastFrame }, origin: { type: 'production', id: p.id, sub: 'take:' + shot.id + ':clip' } } }`
}
const stubFile = {}
for (const [k, src] of Object.entries(stubs)) {
  stubFile[k] = join(dir, `${k}.mjs`)
  writeFileSync(stubFile[k], src)
}
const map = {
  '@/lib/api': 'api', '@/lib/characters': 'characters', '@/lib/flows': 'flows', '@/lib/inspect': 'inspect', '@/lib/lip-sync': 'lipsync', '@/stores/db': 'db', '@/stores/gen': 'gen', '@/stores/toast': 'toast',
  './llm': 'llm', './production': 'production', './refs': 'refs', './shoot': 'shoot'
}
const out = join(dir, 'qa.mjs')
await build({
  entryPoints: [join(root, 'src/renderer/src/features/studio/director/qa.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: out,
  logLevel: 'error',
  alias: { '@shared': join(root, 'src/shared') },
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          if (map[args.path]) return { path: pathToFileURL(stubFile[map[args.path]]).href, external: true }
          if (args.path === '@/lib/agent/subagents') return { path: 'data:text/javascript,export async function appendToChat(){}', external: true }
          return undefined
        })
      }
    }
  ]
})
const qa = await import(pathToFileURL(out).href)
const { db } = await import(pathToFileURL(stubFile.db).href)
const { trashed, checks } = await import(pathToFileURL(stubFile.inspect).href)
const { calls } = await import(pathToFileURL(stubFile.api).href)
const { submitted } = await import(pathToFileURL(stubFile.gen).href)

let failed = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name} ${extra}`)
  }
}

// ─── The world ───────────────────────────────────────────────────────────────
const problem = (kind, what, severity = 'major') => ({ kind, severity, what })
globalThis.__verdicts = {
  pass: { pass: true, score: 9, problems: [] },
  hand: { pass: false, score: 6, problems: [problem('anatomy', 'Ren’s right hand has six fingers')] },
  stranger: { pass: false, score: 3, problems: [problem('extra', 'a stranger stands behind Ren', 'blocker')] },
  bad: { pass: false, score: 4, problems: [problem('identity', 'the outfit is wrong', 'blocker')] },
  bad5: { pass: false, score: 5, problems: [problem('identity', 'the vest is missing')] },
  cut: { pass: false, score: 2, problems: [problem('cut', 'hard cut to another place at 1.5 s', 'blocker')] }
}
globalThis.__recipes = [{ id: 'h3-fast', name: 'FastH3', params: [{ key: 'firstFrame' }, { key: 'lastFrame' }, { key: 'duration' }] }]
globalThis.__clipChecks = []
const reset = () => {
  globalThis.__takes = {}
  globalThis.__script = {}
  globalThis.__renderFails = {}
  globalThis.__clipChecks.length = 0
  trashed.length = 0
  checks.length = 0
  calls.length = 0
  submitted.length = 0
}
const person = (name) => ({ name, side: 'left', facing: 'camera', action: 'stands' })
const mkShot = (id, extra = {}) => ({ id, sceneId: 's', action: `shot ${id}`, duration: 4, camera: { size: 'ms', angle: 'eye', lens: 35, move: 'push-in' }, people: [person('Ren')], status: 'planned', model: { recipeId: 'h3-fast', path: 'keyframe', reason: '' }, ...extra })
const mkProd = (shots, qaOpts = {}) => db.put('productions', { id: 'P', title: 'Test', kind: 'anime', logline: '', look: 'anime', aspect: '16:9', target: 30, refs: [], scenes: [{ id: 's', title: 'Hall', time: 'day', lighting: '' }], shots, qa: { attempts: 3, clipAttempts: 2, endTakes: 2, ...qaOpts }, createdAt: 0, updatedAt: 0 })
const shotIn = (id) => db.get('productions', 'P').shots.find((s) => s.id === id)
/** Wait for the run to settle: no shot rendering any more. */
const settled = async () => {
  for (let i = 0; i < 2000; i++) {
    await new Promise((r) => setTimeout(r, 5))
    if (!db.get('productions', 'P').shots.some((s) => s.status === 'rendering')) return
  }
  throw new Error('the run never settled')
}

// ─── 1. keyframes: repair, redo, best-of ────────────────────────────────────
console.log('keyframes')
reset()
await mkProd([mkShot('A'), mkShot('B'), mkShot('C')])
globalThis.__script = { 'A:key:1': 'hand', 'A:key:2': 'pass', 'B:key:1': 'stranger', 'B:key:2': 'pass', 'C:key:1': 'bad', 'C:key:2': 'bad5', 'C:key:3': 'bad' }
await qa.shootChecked('P', 'all', 'keyframes')
await settled()
const sub = (key, k) => submitted.find((s) => s.key === key && s.k === k)
check('A: a hand problem is repaired (an edit of take 1, keeping it)', /Keep <image1> exactly/.test(sub('A:key', 2)?.req.params.prompt ?? '') && sub('A:key', 2).req.params.images?.[0] === 'a-A:key-1', JSON.stringify(sub('A:key', 2)?.req.params))
check('A: the repair is approved as its keyframe', shotIn('A').keyframeAssetId === 'a-A:key-2' && shotIn('A').qa.keyframe.pass)
check('B: a stranger in it → painted again with what to avoid', /avoid exactly this: 1\) a stranger stands behind Ren/.test(sub('B:key', 2)?.req.params.prompt ?? ''), sub('B:key', 2)?.req.params.prompt)
check('B: the second take is approved', shotIn('B').keyframeAssetId === 'a-B:key-2')
check('C: never passes in 3 takes → the best one stands (score 5)', shotIn('C').keyframeAssetId === 'a-C:key-2', shotIn('C').keyframeAssetId)
check('C: says what still needs a look', shotIn('C').qa.review?.some((x) => /#3 keyframe: .*vest is missing/.test(x)), JSON.stringify(shotIn('C').qa.review))
check('keyframes only: shots end planned, nothing rendering', ['A', 'B', 'C'].every((id) => shotIn(id).status === 'planned' && !shotIn(id).jobs))
check('turned-down takes go to the Recycle Bin, approved ones stay', ['a-A:key-1', 'a-B:key-1', 'a-C:key-1', 'a-C:key-3'].every((id) => trashed.includes(id)) && !trashed.includes('a-A:key-2') && !trashed.includes('a-C:key-2'), JSON.stringify(trashed))
check('every take was checked once', checks.length === 7, JSON.stringify(checks))

// ─── 2. clips: last frames, a cut redone, a carried-on take ─────────────────
console.log('clips')
reset()
await mkProd([mkShot('D'), mkShot('E', { model: { recipeId: 'h3-fast', path: 'continue', reason: '' }, continuity: 'continue', camera: { size: 'ms', angle: 'eye', lens: 35, move: 'static' }, people: [] })])
globalThis.__script = { 'D:end:1': 'bad', 'D:end:2': 'pass', 'D:clip:1': 'cut', 'D:clip:2': 'pass' }
await qa.shootChecked('P', 'all', 'both')
await settled()
const d = shotIn('D')
check('D: the keyframe is made and approved', d.keyframeAssetId === 'a-D:key-1')
check('D: the take is planned from its first frame', d.take?.change === 'the camera is closer')
check('D: two last-frame candidates; the passing one is used', submitted.filter((s) => s.key === 'D:end').length === 2 && d.endFrameAssetId === 'a-D:end-2', d.endFrameAssetId)
check('D: the clip runs from the keyframe to the last frame', sub('D:clip', 1)?.req.params.firstFrame === 'a-D:key-1' && sub('D:clip', 1)?.req.params.lastFrame === 'a-D:end-2', JSON.stringify(sub('D:clip', 1)?.req.params))
check('D: a clip with a cut is rendered again, naming it', /hard cut to another place/.test(sub('D:clip', 2)?.req.params.prompt ?? ''))
check('D: the second clip is approved, the shot done', d.clipAssetId === 'a-D:clip-2' && d.status === 'done' && d.qa.clip.pass)
check('D: the clip check gets the first and last frames', globalThis.__clipChecks.some((c) => c.id === 'a-D:clip-1' && /D:key-1/.test(c.first ?? '') && /D:end-2/.test(c.last ?? '')), JSON.stringify(globalThis.__clipChecks))
const e = shotIn('E')
check('E: a carried-on take starts on the last frame of D’s approved clip', calls.some((c) => c[0] === 'editor:lastFrame' && c[1] === 'a-D:clip-2') && sub('E:clip', 1)?.req.params.firstFrame === 'C:/frames/a-D:clip-2-last.png', JSON.stringify(sub('E:clip', 1)?.req.params))
check('E: it was only sent after D’s clip passed', submitted.indexOf(sub('E:clip', 1)) > submitted.indexOf(sub('D:clip', 2)))
check('E: no keyframe and no last frame of its own (it carries on)', !submitted.some((s) => s.key === 'E:key' || s.key === 'E:end') && e.status === 'done')
check('the rejected last frame and clip go to the Recycle Bin', trashed.includes('a-D:end-1') && trashed.includes('a-D:clip-1') && !trashed.includes('a-D:clip-2'), JSON.stringify(trashed))

// ─── 3. a static, empty shot gets no last frame; a failed render is tried again ─────
console.log('edges')
reset()
await mkProd([mkShot('F', { camera: { size: 'ws', angle: 'eye', lens: 24, move: 'static' }, people: [] })])
globalThis.__renderFails = { 'F:key:1': true }
await qa.shootChecked('P', 'all', 'both')
await settled()
const f = shotIn('F')
check('F: a failed render is tried again', submitted.filter((s) => s.key === 'F:key').length === 2 && f.keyframeAssetId === 'a-F:key-2')
check('F: a locked-off empty shot gets no last frame', !submitted.some((s) => s.key === 'F:end') && !f.endFrameAssetId && !sub('F:clip', 1)?.req.params.lastFrame)
check('F: done', f.status === 'done' && f.clipAssetId === 'a-F:clip-1')

reset()
await mkProd([mkShot('G')], { firstLast: false })
await qa.shootChecked('P', 'all', 'both')
await settled()
check('first → last off: no last frame', !submitted.some((s) => s.key === 'G:end') && shotIn('G').status === 'done')

// ─── 4. stopping ─────────────────────────────────────────────────────────────
console.log('stopping')
reset()
await mkProd([mkShot('H'), mkShot('I')])
globalThis.__script = { 'H:key:1': 'bad', 'I:key:1': 'bad' }
let stopped = false
const rep = await qa.shootChecked('P', 'all', 'both', undefined, () => stopped)
check('the report comes back once the first renders are queued', rep.queued.length >= 1, JSON.stringify(rep))
stopped = true
await settled()
check('stopped: no shot is left rendering, nothing approved after the stop', ['H', 'I'].every((id) => shotIn(id).status !== 'rendering') && !submitted.some((s) => s.k > 1))
check('stopped: shots go back to planned (not failed)', ['H', 'I'].every((id) => shotIn(id).status === 'planned' && !shotIn(id).error))

// ─── 5. two runs never take the same shot ───────────────────────────────────
console.log('overlap')
reset()
await mkProd([mkShot('J')])
const r1 = qa.shootChecked('P', 'all', 'keyframes')
const r2 = await qa.shootChecked('P', 'all', 'keyframes')
await r1
check('a second run skips a shot the first is working on', r2.skipped.some((x) => /already rendering/.test(x.why)) && r2.queued.length === 0, JSON.stringify(r2))
await settled()

// ─── 6. reference sheets ─────────────────────────────────────────────────────
console.log('sheets')
reset()
globalThis.__verdicts.unmasked = { pass: false, score: 3, problems: [problem('face', 'his face shows where the mask should be', 'blocker')] }
const pic = (id, verdict, source = 'generated') => db.put('assets', { id, kind: 'image', path: `C:/lib/${id}.png`, source, verdict })
await pic('sa-ref', 'pass', 'imported')
await pic('sa-front', 'unmasked')
await pic('sa-full', 'pass')
await pic('lk-front', 'bad')
await pic('own-wide', 'bad', 'imported')
await db.put('characters', { id: 'sa', name: 'The Shadow Assassin', appearance: 'a black obsidian galaxy mask hides his whole face', referenceAssetId: 'sa-ref', sheet: { front: 'sa-front', 'full-body': 'sa-full' }, locked: false })
await db.put('characters', { id: 'lk', name: 'Locked One', appearance: 'x', referenceAssetId: 'sa-ref', sheet: { front: 'lk-front' }, locked: true })
await mkProd([])
await db.update('productions', 'P', (p) => ({ ...p, refs: [{ id: 'r1', kind: 'character', name: 'The Shadow Assassin', description: '', characterId: 'sa', views: {}, createdAt: 0 }, { id: 'r2', kind: 'character', name: 'Locked One', description: '', characterId: 'lk', views: {}, createdAt: 0 }, { id: 'r3', kind: 'location', name: 'Rooftop', description: '', views: { wide: 'own-wide' }, createdAt: 0 }] }))
const line = await qa.checkSheets('P')
check('only generated pictures of unlocked characters are checked', checks.length >= 2 && checks.some((x) => x.startsWith('sa-front')) && checks.some((x) => x.startsWith('sa-full')) && !checks.some((x) => x.startsWith('lk-front') || x.startsWith('own-wide') || x.startsWith('sa-ref')), JSON.stringify(checks))
const fix = submitted.find((x) => x.key === 'r1:front')
check('an unmasked panel is repaired with the portrait as the identity reference', fix && /Keep <image1> exactly/.test(fix.req.params.prompt) && fix.req.params.images[0] === 'sa-front' && fix.req.params.images[1] === 'sa-ref' && /face stays completely hidden/.test(fix.req.params.prompt), JSON.stringify(fix?.req.params))
check('the repaired panel replaces it on the sheet', db.get('characters', 'sa').sheet.front === 'a-r1:front-1' && db.get('characters', 'sa').sheet['full-body'] === 'sa-full')
check('the replaced panel goes to the Recycle Bin; the user’s own pictures never do', trashed.includes('sa-front') && !trashed.includes('own-wide') && !trashed.includes('sa-ref') && !trashed.includes('a-r1:front-1'), JSON.stringify(trashed))
check('it says what it did', /checked 2 reference sheet pictures, fixed 1/.test(line ?? ''), line)
const again = await qa.checkSheets('P')
check('a second run doesn’t check what’s already checked', again === undefined || !/fixed/.test(again), again)

console.log(failed ? `\n${failed} failed` : '\nall passed')
rmSync(dir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
