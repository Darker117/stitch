// Auto summarization's bookkeeping (src/renderer/src/features/stories/engine/fold.ts): what the summary folded in, when
// that's stale (an undo, an edit or a removal before where it folded to — and only while the summary is still the one
// Stitch wrote), and folding in pieces the summarizer reads whole.
// Run: node scripts/test-story-fold.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'sfold-'))
await build({
  entryPoints: [join(root, 'src/renderer/src/features/stories/engine/fold.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'f.mjs'),
  logLevel: 'error',
  plugins: [{ name: 'shared', setup: (b) => b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' })) }]
})
await build({ entryPoints: [join(root, 'src/shared/story-text.ts')], bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'g.mjs'), logLevel: 'error' })
const F = await import(pathToFileURL(join(dir, 'f.mjs')).href)
const { textSig } = await import(pathToFileURL(join(dir, 'g.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what, extra = '') => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what} ${extra}`)
  }
}

const act = (id, type, text) => ({ id, type, text, createdAt: 0 })
const actions = [act('a0', 'start', 'The ridge.'), act('a1', 'do', 'draw my sword'), act('a2', 'continue', 'Steel sings.'), act('a3', 'see', ''), act('a4', 'say', 'Who goes there?'), act('a5', 'continue', 'A lantern bobs closer.'), act('a6', 'do', 'wait')]
const summary = 'You drew your sword on the ridge.'
const story = { actions, summaryUpTo: 5, summarySig: F.foldSig(actions, 5), summaryMine: textSig(summary), plot: { storySummary: summary } }

console.log('what the summary folded in')
{
  ok(!F.summaryStale(story), 'as it was: not stale')
  ok(!F.summaryStale({ ...story, actions: actions.concat([act('a7', 'continue', 'More.')]) }), 'new passages after it: not stale')
  ok(F.summaryStale({ ...story, actions: actions.slice(0, 3) }), 'undone back before where it folded to: stale')
  const edited = actions.map((a) => (a.id === 'a2' ? { ...a, text: 'Steel sings, then breaks.' } : a))
  ok(F.summaryStale({ ...story, actions: edited }), 'a passage it folded in, edited: stale')
  ok(F.summaryStale({ ...story, actions: actions.filter((a) => a.id !== 'a1') }), 'a passage it folded in, removed: stale')
  const retriedLater = actions.map((a) => (a.id === 'a5' ? { ...a, text: 'Nobody comes.' } : a))
  ok(!F.summaryStale({ ...story, actions: retriedLater }), 'a passage after it, retried: not stale')
  ok(!F.summaryStale({ ...story, actions: actions.slice(0, 3), plot: { storySummary: 'My own summary.' } }), 'the user wrote the summary: never stale (left alone)')
  ok(!F.summaryStale({ actions: actions.slice(0, 2), summaryUpTo: 5, plot: { storySummary: summary } }), 'older stories (no record of what was folded): never stale')
  ok(F.foldSig(actions, 5) === F.foldSig(actions.map((a) => (a.id === 'a3' ? { ...a, text: 'a still' } : a)), 5), 'pictures (see turns) don’t count')
}

console.log('folding in pieces')
{
  const long = Array.from({ length: 12 }, (_, i) => act(`p${i}`, i % 2 ? 'do' : 'continue', `${'word '.repeat(220)}${i}`))
  const pieces = F.foldPieces(long, 0, long.length, 2500)
  ok(pieces.length > 1 && pieces.every((p) => p.text.length <= 2600), 'pieces the summarizer reads whole', pieces.map((p) => p.text.length).join(','))
  ok(pieces.at(-1).end === long.length && pieces.every((p, i) => i === 0 || p.end > pieces[i - 1].end), 'in order, to the end')
  ok(pieces[0].text.includes('> You '), 'the player’s turns as the story reads them')
  ok(F.foldPieces(long, 3, 3).length === 0, 'nothing to fold = nothing')
  const huge = [act('h', 'continue', 'x'.repeat(9000))]
  ok(F.foldPieces(huge, 0, 1, 5500)[0].text.length <= 5501, 'one huge passage is cut to fit')
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
