// Content sync between linked PCs (src/shared/cluster-sync.ts): the three-way decisions, the first sync's choices,
// paths travelling as tokens, documents held while they render, model files.
// Run: node scripts/test-content-sync.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'csync-'))
await build({ entryPoints: [join(root, 'src/shared/cluster-sync.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 's.mjs'), logLevel: 'error' })
const S = await import(pathToFileURL(join(dir, 's.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const side = (hash, at = 0) => ({ hash, at })

console.log('\ndeciding, with a base')
ok(S.decide('a', side('a'), side('a')).action === 'none', 'the same on both: nothing')
ok(S.decide('a', side('b'), side('a')).action === 'push', 'changed here: it goes over')
ok(S.decide('a', side('a'), side('b')).action === 'pull', 'changed there: it comes here')
ok(S.decide('a', null, side('a')).action === 'removeRemote', 'deleted here: deleted there')
ok(S.decide('a', side('a'), null).action === 'removeLocal', 'deleted there: deleted here')
let d = S.decide('a', null, side('b'))
ok(d.action === 'pull' && d.conflict, 'deleted here but changed there: it comes back (nothing lost)')
d = S.decide('a', side('b'), null)
ok(d.action === 'push' && d.conflict, 'changed here but deleted there: it goes back')
d = S.decide('a', side('b', 10), side('c', 20))
ok(d.action === 'pull' && d.conflict, 'changed on both: the newer wins, marked a conflict')
d = S.decide('a', side('b', 30), side('c', 20))
ok(d.action === 'push' && d.conflict, '…either way')
ok(S.decide('a', null, null).action === 'none', 'gone on both: nothing')

console.log('\nthe first sync')
ok(S.decide(undefined, side('a'), null).action === 'push' && S.decide(undefined, null, side('a')).action === 'pull', 'merge: each side gets what it lacks')
d = S.decide(undefined, side('a', 5), side('b', 9))
ok(d.action === 'pull' && d.conflict, 'merge: different on both, the newer wins')
ok(S.decide(undefined, side('a'), side('b'), 'main').action === 'push', 'keep the main: its copy wins')
ok(S.decide(undefined, null, side('b'), 'main').action === 'removeRemote', 'keep the main: what only the node has goes (to its Trash)')
ok(S.decide(undefined, side('a'), null, 'main').action === 'push', 'keep the main: what only the main has goes over')
ok(S.decide(undefined, side('a'), side('b'), 'node').action === 'pull', 'keep the node: its copy wins')
ok(S.decide(undefined, side('a'), null, 'node').action === 'removeLocal', 'keep the node: what only the main has goes (to its Trash)')
ok(S.decide(undefined, side('a'), side('a'), 'node').action === 'none', 'the same on both: nothing, whatever was chosen')
ok(S.baseAfter('push', side('x'), side('y')) === 'x' && S.baseAfter('pull', side('x'), side('y')) === 'y' && S.baseAfter('removeLocal', side('x'), null) === undefined, 'the base follows what both hold after')

console.log('\npaths as tokens')
const win = { lib: 'C:\\Users\\Me\\Documents\\Stitch', kept: 'C:\\Users\\Me\\AppData\\Roaming\\Stitch\\kept' }
const other = { lib: 'D:\\Stitch Library', kept: 'C:\\Users\\You\\AppData\\Roaming\\Stitch\\kept' }
const posix = { lib: '/home/me/Stitch', kept: '/home/me/.config/Stitch/kept' }
ok(S.toToken('C:\\Users\\Me\\Documents\\Stitch\\images\\2026-11\\cat-1.png', win) === 'stitch-sync://lib/images/2026-11/cat-1.png', 'a library file becomes a token')
ok(S.toToken('c:\\users\\me\\documents\\stitch\\images\\x.png', win) === 'stitch-sync://lib/images/x.png', 'Windows paths match without case')
ok(S.toToken('C:\\Users\\Me\\Documents\\StitchOther\\x.png', win) === null, 'a folder that only starts the same is not inside')
ok(S.toToken('C:\\Users\\Me\\Documents\\Stitch\\..\\secret.txt', win) === null, 'no climbing out')
ok(S.fromToken('stitch-sync://lib/images/2026-11/cat-1.png', other) === 'D:\\Stitch Library\\images\\2026-11\\cat-1.png', 'a token lands in the other PC’s library')
ok(S.fromToken('stitch-sync://lib/images/x.png', posix) === '/home/me/Stitch/images/x.png', '…on Linux too')
ok(S.fromToken('stitch-sync://lib/../x.png', other) === null && S.fromToken('stitch-sync://etc/x', other) === null && S.fromToken('stitch-sync://lib/a:b/x', other) === null, 'bad tokens place nothing')

const asset = {
  id: 'abc123xyz',
  kind: 'image',
  path: 'C:\\Users\\Me\\Documents\\Stitch\\images\\2026-11\\cat-abc123xyz.png',
  thumbPath: 'E:\\Old Renders\\cat.jpg',
  name: 'Cat',
  createdAt: 5,
  source: 'generated',
  comfyCopy: { path: 'C:\\ComfyUI\\output\\cat.png', rel: 'cat.png', size: 1, sha1: 'x' },
  params: { note: 'not a path', midi: 'C:\\Users\\Me\\Documents\\Stitch\\midi\\a.mid' }
}
const p = S.portable('assets', asset, win)
ok(p.path === 'stitch-sync://lib/images/2026-11/cat-abc123xyz.png' && p.params.midi === 'stitch-sync://lib/midi/a.mid', 'every library path in it travels as a token')
ok(p.thumbPath === 'stitch-sync://lib/synced/abc123xyz/cat.jpg', 'a file outside the library gets a place under synced/<id>')
ok(!('comfyCopy' in p), 'ComfyUI’s own copy stays this PC’s')
ok(JSON.stringify(Object.keys(p)) === JSON.stringify(Object.keys(asset).filter((k) => k !== 'comfyCopy')), 'key order is kept (same document, same hash on both PCs)')
const there = S.localize('assets', p, other)
ok(there.path === 'D:\\Stitch Library\\images\\2026-11\\cat-abc123xyz.png' && there.thumbPath === 'D:\\Stitch Library\\synced\\abc123xyz\\cat.jpg', 'it lands in the other PC’s library')
ok(JSON.stringify(S.portable('assets', there, other)) === JSON.stringify(p), 'the other PC’s portable form is the same (no ping-pong)')
const back = S.localize('assets', S.portable('assets', there, other), win, asset)
ok(back.thumbPath === 'E:\\Old Renders\\cat.jpg' && back.path === asset.path, 'coming back, a file kept outside the library keeps its own path')
ok(back.comfyCopy && back.comfyCopy.rel === 'cat.png', 'and this PC’s own fields stay')
ok(S.tokensIn(p).length === 3 && S.tokensIn(p).includes('stitch-sync://lib/synced/abc123xyz/cat.jpg'), 'the files it needs are listed')

const chat = { id: 'c1', title: 'Hi', agent: { agentId: 'coder', sessionId: 's-1', harness: 'dsh', run: { turn: 't', startedAt: 1, steps: 2 } }, messages: [] }
const pc = S.portable('chats', chat, win)
ok(pc.agent.agentId === 'coder' && !('sessionId' in pc.agent) && !('run' in pc.agent), 'a chat’s harness session and running turn stay on their PC')
const pcThere = S.localize('chats', pc, other, { id: 'c1', agent: { agentId: 'coder', sessionId: 'mine' } })
ok(pcThere.agent.sessionId === 'mine' && !pcThere.agent.run, 'the other PC keeps its own session')

console.log('\nwhat waits and what counts')
ok(!S.syncLive('assets', { id: 'a', trashedAt: 5 }) && S.syncLive('assets', { id: 'a', hidden: true }), 'media in the Trash counts as gone; hidden but in use still syncs')
ok(S.syncHeld('songs', { status: 'rendering' }, new Set()) && !S.syncHeld('songs', { status: 'done' }, new Set()), 'a song being made waits')
ok(S.syncHeld('productions', { autopilot: { stage: 'clips' } }, new Set()) && !S.syncHeld('productions', { autopilot: { stage: 'done' } }, new Set()), 'a production on autopilot waits')
ok(S.syncHeld('canvases', { nodes: [{ data: { run: { jobIds: ['job_live01'] } } }] }, new Set(['job_live01'])), 'a document pointing at a live render waits')
ok(!S.syncHeld('canvases', { nodes: [{ data: { run: { jobIds: ['job_done01'] } } }] }, new Set(['job_live01'])), '…not once it’s done')
ok(S.SYNC_SKIP.has('jobs') && S.SYNC_SKIP.has('trash') && !S.SYNC_SKIP.has('adventures'), 'the queue and the Trash stay each PC’s; stories go')
ok(S.sameContent({ id: 'stitch', name: 'Stitch', createdAt: 1, updatedAt: 2 }, { updatedAt: 9, name: 'Stitch', id: 'stitch', createdAt: 5 }), 'copies that differ only in when they were saved hold the same thing (no older copy in the Trash)')
ok(!S.sameContent({ id: 'c', name: 'Ann', updatedAt: 1 }, { id: 'c', name: 'Anne', updatedAt: 2 }) && !S.sameContent({ id: 'c', a: { updatedAt: 1 } }, { id: 'c', a: { updatedAt: 2 } }), '…but a real edit, or a time inside the content, differs')

console.log('\nmodel files')
ok(S.modelKey('loras', 'Styles/Anime.safetensors') === S.modelKey('loras', 'anime.safetensors'), 'found by name in any subfolder')
ok(S.decideModel(false, true, false) === 'push' && S.decideModel(false, false, true) === 'pull', 'copied to the PC that lacks it')
ok(S.decideModel(true, false, true) === 'none' && S.decideModel(true, true, false) === 'none', 'removed on one after both had it: never deleted on the other (an unplugged drive looks the same), never copied back')
ok(S.decideModel(true, true, true) === 'none', 'on both: nothing')

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
