// Story page panels checked before the page is put together (src/renderer/src/features/stories/engine/panel-checks.ts)
// with fake renders and scripted verdicts: a panel that passes is approved as it is; one with a six-fingered hand is
// repaired by the image editor (the take and the person's reference) and the repair approved; one with a stranger in it
// is drawn again with what went wrong (a new seed) until the takes run out and the best one is kept; a checker that
// can't read the picture leaves the take standing. Every panel ends with exactly one approved take, the rest turned down.
// Pure (no Electron, no GPU): the stores, renders and the checking model are stubs. Run: node scripts/test-panel-checks.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'panel-checks-'))

const stubs = {
  db: `
const assets = new Map()
export const db = {
  get: (col, id) => (col === 'assets' ? assets.get(id) : undefined),
  async patch(col, id, patch) { const a = assets.get(id); if (a) assets.set(id, { ...a, ...patch }) },
  put: (col, doc) => { assets.set(doc.id, doc); return doc },
  all: () => [...assets.values()]
}`,
  gen: `
import { db } from './db.mjs'
export const submitted = []
let n = 0
export const useGen = { getState: () => ({ recipes: [{ id: 'qwen21-edit', params: [{ key: 'images', maxItems: 4 }, { key: 'sizeFrom' }] }], submit: async (req) => {
  n++
  const id = 'job' + n
  submitted.push(req)
  db.put('assets', { id: 'a' + n, path: 'C:/takes/a' + n + '.png', params: req.params, createdAt: n, verdict: req.recipeId === 'qwen21-edit' ? 'pass' : globalThis.__redo })
  return [{ id, outputs: ['a' + n] }]
} }) }
export async function chainResult(id) { return { job: { id }, outputs: [id.startsWith('job') && !id.startsWith('jobfirst') ? 'a' + id.slice(3) : id] } }`,
  characters: `
export const characterRefsFor = (c) => [c.id + '-ref']
export const pickEditRecipe = () => ({ id: 'qwen21-edit', params: [{ key: 'images', maxItems: 4 }, { key: 'sizeFrom' }] })
export const withEditSettings = (r) => r`,
  inspect: `
import { db } from './db.mjs'
export const checked = []
export const inspectLlm = () => ({ connectorId: 'c', model: 'eye' })
export async function inspectPicture(o) {
  const a = db.all().find((x) => x.path === o.path)
  checked.push(a.id)
  if (a.verdict === 'unreadable') throw new Error('the reply could not be read')
  return { ...globalThis.__verdicts[a.verdict ?? 'pass'], at: 0 }
}`
}
for (const [k, v] of Object.entries(stubs)) writeFileSync(join(dir, `${k}.mjs`), v)
const fwd = (p) => p.replace(/\\/g, '/')
await build({
  entryPoints: [join(root, 'src/renderer/src/features/stories/engine/panel-checks.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [{
    name: 'stubs',
    setup: (b) => {
      b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' }))
      const map = { '@/stores/db': 'db', '@/stores/gen': 'gen', '@/lib/characters': 'characters', '@/lib/inspect': 'inspect' }
      b.onResolve({ filter: /^@\// }, (a) => (map[a.path] ? { path: pathToFileURL(join(dir, `${map[a.path]}.mjs`)).href, external: true } : { path: a.path, external: true }))
    }
  }]
})
const m = await import(pathToFileURL(join(dir, 'b.mjs')).href)
const { db } = await import(pathToFileURL(join(dir, 'db.mjs')).href)
const gen = await import(pathToFileURL(join(dir, 'gen.mjs')).href)
const insp = await import(pathToFileURL(join(dir, 'inspect.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}

globalThis.__verdicts = {
  pass: { pass: true, score: 9, problems: [] },
  hand: { pass: false, score: 6, problems: [{ kind: 'anatomy', severity: 'major', what: "Kael's right hand has six fused fingers", where: 'lower left', fix: 'five fingers' }] },
  stranger: { pass: false, score: 4, problems: [{ kind: 'extra', severity: 'major', what: 'a stranger (a woman) stands behind Kael', where: 'right' }] },
  stranger2: { pass: false, score: 5, problems: [{ kind: 'count', severity: 'major', what: 'three people instead of two' }] }
}
globalThis.__redo = 'stranger2'
const run = { pin: (r) => r, step: async (_phase, fn) => fn() }
const kael = { id: 'kael', name: 'Kael', appearance: 'scarred mercenary, short black hair' }
const req = (i) => ({ recipeId: 'qwen21-t2i', params: { prompt: `panel ${i}`, storyPageCompose: { pageId: 'pg', index: i } }, origin: { type: 'adventure', id: 'adv', sub: 'page:t' } })
const checks = [0, 1, 2, 3].map((i) => m.panelCheck(i, req(i), { brief: `panel ${i}`, camera: 'close-up', people: [{ c: kael, name: 'Kael', where: 'on the left' }] }))
ok(checks.every((c) => c.req.params.storyPanelQa === true && c.refs[0]?.id === 'kael-ref'), 'each checked panel is marked for main to wait on, with its person’s reference')
// the panels as they first came out
const verdicts = ['pass', 'hand', 'stranger', 'unreadable']
const jobs = verdicts.map((v, i) => {
  db.put('assets', { id: `first${i}`, path: `C:/takes/first${i}.png`, params: checks[i].req.params, createdAt: 0, verdict: v })
  return { id: `jobfirst${i}` }
})
// chainResult for the first jobs
const realChain = gen.chainResult
await m.checkPanels(checks, jobs.map((j, i) => ({ ...j, id: `first${i}` })), run).catch((e) => console.log(e))
void realChain
const ap = (id) => db.get('assets', id)?.params ?? {}
ok(ap('first0').storyPanelOk && !gen.submitted.some((r) => r.params.prompt?.startsWith('panel 0')), 'a panel that passes is approved as it is')
const repair = gen.submitted.find((r) => r.recipeId === 'qwen21-edit')
ok(repair && repair.params.images[0] === 'first1' && repair.params.images.includes('kael-ref') && /six fused fingers/.test(repair.params.prompt) && repair.params.storyPageCompose?.index === 1, 'a six-fingered hand is repaired by the editor: the take, the person’s reference, the defect named')
const repaired = db.all().find((a) => a.params?.storyPageCompose?.index === 1 && a.id !== 'first1')
ok(ap('first1').storyPanelReject && repaired?.params.storyPanelOk, '…the repair is approved and the first take turned down')
const redos = gen.submitted.filter((r) => r.params.prompt?.startsWith('panel 2'))
ok(redos.length === 2 && redos.every((r) => r.params.seed === -1 && /The last attempt was rejected/.test(r.params.prompt)), 'a stranger in the panel: drawn again (new seed, what went wrong) until the takes run out')
const takes2 = db.all().filter((a) => a.params?.storyPageCompose?.index === 2)
ok(takes2.filter((a) => a.params.storyPanelOk).length === 1 && takes2.filter((a) => a.params.storyPanelReject).length === 2 && db.get('assets', takes2.find((a) => a.params.storyPanelOk).id).verdict === 'stranger2', '…the best of its three takes is kept, the others turned down')
ok(ap('first3').storyPanelOk, 'a checker that can’t read the picture leaves the take standing')
ok([0, 1, 2, 3].every((i) => db.all().filter((a) => a.params?.storyPageCompose?.index === i && a.params.storyPanelOk).length === 1), 'every panel ends with exactly one approved take')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
