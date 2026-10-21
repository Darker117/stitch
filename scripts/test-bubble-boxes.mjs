// Page balloons Stitch letters (`stories/engine/bubbles.ts layoutBubbles`): a box the storyboard drew stays where it
// was drawn unless a face turned up under it in the render — then it moves to the nearest clear spot in its panel; a box
// that marks the model's own (misread) balloon never moves. node scripts/test-bubble-boxes.mjs
import { build } from 'esbuild'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = join(root, 'node_modules', '.cache', 'stitch-test-bubbles')
mkdirSync(dir, { recursive: true })
const fwd = (p) => join(root, p).replace(/\\/g, '/')
await build({
  stdin: { contents: `export * from '${fwd('src/renderer/src/features/stories/engine/bubbles.ts')}'\nexport { mapFromPixels, coverage } from '${fwd('src/renderer/src/features/stories/engine/bubble-map.ts')}'`, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [
    {
      name: 'stubs',
      setup: (b) => {
        b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' }))
        // the picture maps are read in the window; the layout itself is pure
        b.onResolve({ filter: /\/bubble-maps$|^@\// }, (a) => ({ path: a.path, namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const frameMap = async () => null; export const stillMap = async () => null; export default {}', loader: 'js' }))
      }
    }
  ]
})
const m = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}

const W = 1024
const H = 1536
const cols = 64
const rows = 96
const blank = new Uint8ClampedArray(cols * rows * 4).fill(255)
const panel = { x: 0.05, y: 0.05, w: 0.9, h: 0.4 }
const box = { x: 0.1, y: 0.08, w: 0.3, h: 0.08 }
const line = { text: 'You lied to me, Mira!', kind: 'speech', speaker: 'Kael', x: 0.3, box, panel, planned: true }
const centre = (s) => ({ x: s.cx / W, y: s.cy / H })

const clear = m.mapFromPixels(blank, cols, rows, [])
const kept = m.layoutBubbles([line], W, H, true, clear, [], [], 0.62)[0]
ok(Math.abs(centre(kept).x - (box.x + box.w / 2)) < 0.03 && Math.abs(centre(kept).y - (box.y + box.h / 2)) < 0.03, 'a drawn box with nothing under it is lettered where the storyboard drew it')

const face = { x: 0.12, y: 0.07, w: 0.18, h: 0.12 }
const busy = m.mapFromPixels(blank, cols, rows, [face])
const moved = m.layoutBubbles([line], W, H, true, busy, [], [], 0.62)[0]
const c = centre(moved)
const onFace = c.x > face.x && c.x < face.x + face.w && c.y > face.y && c.y < face.y + face.h
ok(!onFace && c.x > panel.x && c.x < panel.x + panel.w && c.y > panel.y && c.y < panel.y + panel.h, 'a face under it: moved off the face, still in its panel')
ok(Math.hypot(c.x - (box.x + box.w / 2), c.y - (box.y + box.h / 2)) < 0.45, '…to a spot near where it was drawn')

const theirs = m.layoutBubbles([{ ...line, lettered: 'fallback' }], W, H, true, busy, [], [], 0.62)[0]
ok(Math.abs(centre(theirs).x - (box.x + box.w / 2)) < 0.03, 'the model’s own misread balloon is covered where it is (never moved)')

const memo = m.layoutBubbles([{ text: 'Years ago, she pulled him from the fire.', kind: 'narration', tone: 'memory', box: { x: 0.55, y: 0.06, w: 0.38, h: 0.07 }, panel }], W, H, true, clear, [], [], 0.62)[0]
ok(memo.dark === true, 'a memory caption is drawn as a dark flashback box')

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
