// The Infinite Canvas's model (src/shared/canvas.ts): what a connection carries, loops refused, frame roles swapped,
// orders, what flows into a node, the request a picture / clip / sound node sends for a model and mode (and what it
// can't use), the Canvas Agent's operations (placed, connected, applied once), groups, run order, results landing.
// Run: node scripts/test-canvas.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'canvas-'))
await build({ entryPoints: [join(root, 'src/shared/canvas.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 't.mjs'), logLevel: 'error' })
const C = await import(pathToFileURL(join(dir, 't.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what, extra = '') => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}${extra ? `\n       ${extra}` : ''}`)
  }
}
const json = (x) => JSON.stringify(x)

const node = (id, type, data = {}, pos = { x: 0, y: 0 }) => ({ id, type, position: pos, data: { ...C.defaultData(type, []), ...data } })
const T2I = { id: 'qwen21-t2i', name: 'Qwen Image 2.1', params: [{ key: 'prompt', type: 'prompt' }, { key: 'aspect', type: 'aspect' }] }
const EDIT = { id: 'qwen21-edit', name: 'Qwen Edit', params: [{ key: 'prompt', type: 'prompt' }, { key: 'images', type: 'images', maxItems: 3 }] }
const I2I = { id: 'sdxl', name: 'SDXL', params: [{ key: 'prompt', type: 'prompt' }, { key: 'initImage', type: 'image' }] }
const FAST = { id: 'h3-fast', name: 'FastH3', params: [{ key: 'prompt', type: 'prompt' }, { key: 'firstFrame', type: 'image' }, { key: 'lastFrame', type: 'image' }, { key: 'voiceGuide', type: 'audio' }, { key: 'duration', type: 'number' }] }
const OMNI = { id: 'h3-reference', name: 'FastH3 Omni', params: [{ key: 'prompt', type: 'prompt' }, { key: 'images', type: 'images', maxItems: 9 }, { key: 'audios', type: 'audios', maxItems: 3 }, { key: 'refVideo', type: 'video' }, { key: 'firstFrame', type: 'image' }] }
const T2V = { id: 'ltx', name: 'LTX', params: [{ key: 'prompt', type: 'prompt' }] }
const SONG = { id: 'ace-step-music', name: 'ACE-Step', params: [{ key: 'prompt', type: 'prompt' }, { key: 'lyrics', type: 'text' }, { key: 'sourceAudio', type: 'audio' }] }

console.log('connections')
ok(C.edgeKind('image', 'video') === 'role' && C.edgeKind('image', 'image') === 'imageOrder' && C.edgeKind('text', 'video') === 'promptOrder' && C.edgeKind('video', 'video') === 'plain', 'what a connection carries follows the two nodes')
const chain = [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }]
ok(C.makesCycle(chain, 'c', 'a') && !C.makesCycle(chain, 'a', 'c') && C.makesCycle(chain, 'a', 'a'), 'a connection back up the chain (or to itself) is a loop')
const grp = node('g', 'group')
ok(!C.canConnect(grp, node('x', 'image'), []) && !C.canConnect(node('x', 'image'), node('y', 'video'), [{ id: 'e', source: 'x', target: 'y' }]), 'groups don’t connect; the same connection twice is refused')
{
  const img1 = node('i1', 'image'), img2 = node('i2', 'image'), vid = node('v', 'video', { gen: { prompt: '', params: {}, mode: 'frames' } })
  const nodes = [img1, img2, vid]
  const e1 = { id: 'e1', source: 'i1', target: 'v', ...C.connectionFor(img1, vid, [], nodes) }
  const e2 = { id: 'e2', source: 'i2', target: 'v', ...C.connectionFor(img2, vid, [e1], nodes) }
  ok(e1.role === 'first' && e2.role === 'last', 'into a Frames to Video node: the first picture is its First Frame, the second its Last Frame', json([e1, e2]))
  const swapped = C.assignRole([e1, e2], 'e2', 'first')
  ok(swapped.find((e) => e.id === 'e2').role === 'first' && swapped.find((e) => e.id === 'e1').role === 'last', 'giving a role that’s taken swaps it (one First Frame per video)', json(swapped))
  const refs = C.connectionFor(img1, node('v2', 'video'), [], nodes)
  ok(refs.role === 'reference' && refs.order === 1, 'into a video in another mode: a Reference, numbered')
  const ordered = C.assignOrder([{ id: 'a', source: 'x', target: 't', order: 1 }, { id: 'b', source: 'y', target: 't', order: 2 }], 'b', 1)
  ok(ordered.find((e) => e.id === 'b').order === 1 && ordered.find((e) => e.id === 'a').order === 2, 'moving to ① takes that place, the other moves to its old one')
}

console.log('\nwhat flows into a node, and its request')
{
  const doc = {
    id: 'cv',
    nodes: [node('t1', 'text', { content: 'A lighthouse keeper' }), node('t2', 'text', { content: 'at dusk, oil paint' }), node('p1', 'image', { assetId: 'A1' }), node('p2', 'image', { assetId: 'A2' }), node('empty', 'image'), node('out', 'image', { gen: { prompt: 'the lamp room', params: { aspect: '16:9' }, count: 3 } })],
    edges: [
      { id: 'e1', source: 't2', target: 'out', order: 2 },
      { id: 'e2', source: 't1', target: 'out', order: 1 },
      { id: 'e3', source: 'p2', target: 'out', order: 2 },
      { id: 'e4', source: 'p1', target: 'out', order: 1 },
      { id: 'e5', source: 'empty', target: 'out', order: 3 }
    ]
  }
  const i = C.inputsOf(doc, 'out')
  ok(i.texts.map((t) => t.text).join('|') === 'A lighthouse keeper|at dusk, oil paint' && i.images.map((x) => x.assetId).join() === 'A1,A2' && i.empty.join() === 'empty', 'in connection order; a connected node with nothing yet is noted', json(i))
  const out = doc.nodes.find((n) => n.id === 'out')
  ok(C.promptOf(doc, out) === 'A lighthouse keeper\n\nat dusk, oil paint\n\nthe lamp room', 'the prompt = the connected writing, then its own words')
  const r = C.mediaRequest(doc, out, EDIT)
  ok(json(r.params.images) === json(['A1', 'A2']) && r.batch === 3 && r.params.aspect === '16:9' && r.origin.sub === 'out' && r.origin.type === 'canvas', 'a model that takes references gets them as @image1, @image2', json(r))
  const r2 = C.mediaRequest(doc, out, I2I)
  ok(r2.params.initImage === 'A1' && !r2.params.images, 'a model with one picture input repaints the first')
  const r3 = C.mediaRequest(doc, out, T2I)
  ok(!r3.params.images && r3.unused.length === 1 && /paints from words/.test(r3.unused[0]), 'a model that paints from words: the pictures are said to be unused', json(r3.unused))
  ok(json(C.mentionsOf(doc, 'out').map((m) => m.tag)) === json(['@image1', '@image2']), 'its @ mentions are the connected media, numbered')
}
{
  const doc = {
    id: 'cv',
    nodes: [node('k1', 'image', { assetId: 'K1' }), node('k2', 'image', { assetId: 'K2' }), node('ref', 'image', { assetId: 'R1' }), node('clip', 'video', { assetId: 'V1' }), node('voice', 'audio', { assetId: 'S1' }), node('v', 'video', { gen: { prompt: 'she turns', params: { duration: 5 }, mode: 'frames' } })],
    edges: [
      { id: 'a', source: 'k1', target: 'v', role: 'first' },
      { id: 'b', source: 'k2', target: 'v', role: 'last' },
      { id: 'c', source: 'ref', target: 'v', role: 'reference', order: 1 },
      { id: 'd', source: 'voice', target: 'v' }
    ]
  }
  const v = doc.nodes.find((n) => n.id === 'v')
  const r = C.mediaRequest(doc, v, FAST)
  ok(r.params.firstFrame === 'K1' && r.params.lastFrame === 'K2' && r.params.voiceGuide === 'S1' && r.unused.some((u) => /no references/.test(u)), 'Frames to Video on FastH3: First / Last Frame, the sound as its voice guide, the reference unused', json(r))
  ok(json(C.videoModes(FAST)) === json(['text', 'frames', 'extend']) && json(C.videoModes(OMNI)) === json(['text', 'frames', 'reference', 'refvideo', 'extend']) && json(C.videoModes(T2V)) === json(['text']), 'the modes a model has follow its inputs')
  ok(C.modeFor(T2V, 'frames') === 'text' && C.modeFor(OMNI, 'reference') === 'reference', 'a mode the model lacks falls back to its first')
  const ref = { ...v, data: { ...v.data, gen: { ...v.data.gen, mode: 'reference' } } }
  const r2 = C.mediaRequest({ ...doc, edges: [...doc.edges, { id: 'e', source: 'clip', target: 'v' }] }, ref, OMNI)
  ok(json(r2.params.images) === json(['R1']) && r2.params.firstFrame === 'K1' && r2.params.refVideo === 'V1' && json(r2.params.audios) === json(['S1']), 'Reference to Video on FastH3 Omni: references, the clip as @video1, the voice as @audio1, the frame kept', json(r2.params))
  const ext = { ...v, data: { ...v.data, gen: { ...v.data.gen, mode: 'extend' } } }
  const r3 = C.mediaRequest({ ...doc, edges: [{ id: 'e', source: 'clip', target: 'v' }] }, ext, OMNI)
  ok(r3.params.extendOf === 'V1' && r3.params.refVideo === 'V1', 'Video Extend: the connected clip is carried on and joined onto', json(r3.params))
}
{
  const doc = { id: 'cv', nodes: [node('src', 'audio', { assetId: 'S1' }), node('song', 'audio', { gen: { prompt: 'a cover, slower', params: {}, audioMode: 'music' } })], edges: [{ id: 'e', source: 'src', target: 'song' }] }
  const r = C.mediaRequest(doc, doc.nodes[1], SONG)
  ok(r.params.sourceAudio === 'S1' && r.params.prompt === 'a cover, slower', 'music from a connected sound: it is the source')
  ok(C.audioRecipeMode(SONG) === 'music' && C.audioRecipeMode({ id: 'stable-audio-sfx', params: [] }) === 'sound', 'songs vs sounds by the recipe')
  ok(C.recipeKind(doc.nodes[1]) === 'audio' && C.recipeKind({ type: 'audio', data: { gen: { audioMode: 'voice' } } }) === undefined && C.recipeKind({ type: 'text', data: {} }) === undefined, 'voice and text nodes don’t render through recipes')
}

console.log('\nsizes')
ok(json(C.nodeSize(node('a', 'image', { gen: { prompt: '', params: { aspect: '16:9' } } }))) === json({ width: 569, height: 320 }) && json(C.nodeSize(node('b', 'image'))) === json({ width: 320, height: 427 }), 'pictures: shorter side 320 by their shape (3:4 until one is asked)')
ok(json(C.nodeSize(node('c', 'video', { naturalWidth: 1080, naturalHeight: 1920 }))) === json({ width: 320, height: 569 }), 'a clip takes the shape of what it holds')
ok(json(C.nodeSize(node('d', 'audio'))) === json(C.AUDIO_EMPTY) && json(C.nodeSize(node('e', 'audio', { assetId: 'x' }))) === json(C.AUDIO_FULL), 'audio: a square until it holds a sound')
ok(C.nextLabel('image', [node('a', 'image'), node('b', 'image')]) === 'Image 3' && C.nextLabel('text', []) === 'Text', 'labels count up like Loova’s')

console.log('\nthe Canvas Agent’s operations')
{
  const doc = { ...C.newCanvas('cv', 'Test', 1000), nodes: [node('node_0', 'image', { label: 'Hero', assetId: 'H' }, { x: 0, y: 0 })] }
  const ops = [
    { op: 'add_node', node_type: 'text', client_id: 'script', content: 'A knight crosses a bridge' },
    { op: 'add_node', node_type: 'image', client_id: 'key', prompt: 'the knight on the bridge, @image1', params: { aspect: '16:9' } },
    { op: 'add_node', node_type: 'video', client_id: 'shot', prompt: 'the knight walks on', mode: 'frames' },
    { op: 'add_connection', source: 'Hero', target: 'key' },
    { op: 'add_connection', source: 'script', target: 'key' },
    { op: 'add_connection', source: 'key', target: 'shot', role: 'first' },
    { op: 'add_connection', source: 'shot', target: 'key' },
    { op: 'add_node', node_type: 'banana' }
  ]
  const r = C.applyOperations(doc, ops, 'k1', 2000)
  ok(r.added.length === 3 && r.ids.script && r.ids.key && r.ids.shot, 'nodes added, their client ids mapped', json(r.ids))
  const placed = r.added.map((id) => r.doc.nodes.find((n) => n.id === id))
  ok(placed.every((n) => n.position.y > 427) && placed[0].position.x < placed[1].position.x && placed[1].position.x < placed[2].position.x && placed.every((n) => n.data.agentPlaced), 'placed below what’s there, left to right', json(placed.map((n) => n.position)))
  ok(r.doc.edges.length === 3 && r.doc.edges.find((e) => e.target === r.ids.shot).role === 'first', 'connected by label and client id; the frame role kept', json(r.doc.edges))
  ok(r.problems.some((p) => /Can’t connect/.test(p)) && r.problems.some((p) => /banana/.test(p)), 'a loop and an unknown node type are refused and said', json(r.problems))
  ok(r.doc.nodes.find((n) => n.id === r.ids.key).data.gen.params.aspect === '16:9' && r.doc.nodes.find((n) => n.id === r.ids.shot).data.gen.mode === 'frames', 'their settings and mode are set')
  const again = C.applyOperations(r.doc, ops, 'k1', 3000)
  ok(again.doc === r.doc && !again.added.length, 'the same batch twice is applied once')
  const upd = C.applyOperations(r.doc, [{ op: 'update_node', node_id: 'Hero', label: 'Knight', prompt: 'x' }, { op: 'remove_connection', source: r.ids.script, target: r.ids.key }], 'k2', 4000)
  ok(upd.doc.nodes.find((n) => n.id === 'node_0').data.label === 'Knight' && upd.doc.edges.length === 2, 'update and remove_connection')
  const grouped = C.applyOperations(upd.doc, [{ op: 'group', node_ids: [r.ids.key, r.ids.shot], label: 'Shot 1' }], 'k3', 5000)
  const g = grouped.doc.nodes.find((n) => n.type === 'group')
  ok(g && g.data.label === 'Shot 1' && grouped.doc.nodes.filter((n) => n.parentId === g.id).length === 2, 'group puts them in a group', json(grouped.problems))
  const removed = C.applyOperations(grouped.doc, [{ op: 'remove_node', node_id: g.id }], 'k4', 6000)
  ok(!removed.doc.nodes.some((n) => n.parentId === g.id || n.id === g.id) && removed.doc.edges.every((e) => removed.doc.nodes.some((n) => n.id === e.source) && removed.doc.nodes.some((n) => n.id === e.target)), 'removing a group takes its nodes and their connections')
  ok(/Knight/.test(C.describeCanvas(upd.doc, ['node_0'])) && /SELECTED/.test(C.describeCanvas(upd.doc, ['node_0'])) && /First Frame/.test(C.describeCanvas(upd.doc)), 'the agent’s view says what each node holds, what’s selected and the roles')
}

console.log('\ngroups, run order, results')
{
  const nodes = [node('a', 'image', {}, { x: 100, y: 100 }), node('b', 'video', {}, { x: 600, y: 100 }), node('c', 'text', {}, { x: 100, y: 600 })]
  const g = C.groupNodes({ nodes }, ['a', 'b'], 'g1', 1)
  const kids = g.nodes.filter((n) => n.parentId === 'g1')
  ok(kids.length === 2 && C.absolutePosition(kids[0], g.nodes).x === 100, 'grouped nodes stay where they were (positions relative to the group)')
  const back = C.ungroup({ nodes: g.nodes }, 'g1')
  ok(!back.some((n) => n.id === 'g1') && back.find((n) => n.id === 'b').position.x === 600, 'ungrouping keeps them in place')
  ok(!C.groupNodes({ nodes }, ['a'], 'g2', 1), 'one node isn’t a group')
  const order = C.runOrder({ nodes, edges: [{ id: 'e', source: 'a', target: 'b' }, { id: 'f', source: 'c', target: 'a' }] }, ['b', 'a', 'c'])
  ok(json(order) === json(['c', 'a', 'b']), 'Run Entire Group goes upstream first', json(order))
  let n = node('x', 'image', { run: { status: 'running', jobIds: ['j1', 'j2'] } })
  n = C.withResults(n, ['R1'], 'j1', 10)
  ok(n.data.run.status === 'running' && n.data.assetId === 'R1' && json(n.data.takes) === json(['R1']), 'a batch’s first result lands while the rest render')
  n = C.withResults(n, ['R2'], 'j2', 20)
  ok(n.data.run.status === 'done' && n.data.assetId === 'R2' && json(n.data.takes) === json(['R1', 'R2']) && n.data.run.resultAt === 20, 'the newest becomes the main one; the stack keeps both')
  let f = node('y', 'video', { run: { status: 'running', jobIds: ['j3'] } })
  f = C.withFailure(f, 'j3', 'Out of memory', 30)
  ok(f.data.run.status === 'error' && f.data.run.error === 'Out of memory', 'a failed render marks the node')
  ok(C.withFailure(f, 'other', 'x') === f, 'a job the node isn’t waiting for changes nothing')
  const doc = { nodes: [n, f, node('s', 'script', { script: { phase: 'ready', step: 1, language: '', style: '', assets: [{ id: 'q', type: 'character', name: 'K', description: '', assetId: 'P1' }], shots: [] } })], coverAssetId: 'C1' }
  ok(json(C.canvasAssets(doc).sort()) === json(['C1', 'P1', 'R1', 'R2']), 'everything a canvas holds is kept in the library', json(C.canvasAssets(doc)))
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
