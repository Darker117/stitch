// A busy story moment as one page (src/renderer/src/features/stories/engine/page-layout.ts): the page style by the
// look, the page's shape, panels in reading order (manga right to left, a manhwa strip top to bottom, a comic left to
// right), bubbles sized by their words inside their panel and off each other, the people where they stand, and the
// boxes + lines the page hands to the model and to the lettering check.
//   node scripts/test-story-page.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'story-page-'))
await build({
  stdin: {
    contents: [`export * from '${join(root, 'src/renderer/src/features/stories/engine/page-layout.ts').replace(/\\/g, '/')}'`, `export { readPanelPlans } from '${join(root, 'src/renderer/src/features/stories/engine/page-planner.ts').replace(/\\/g, '/')}'`].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [
    {
      name: 'shared',
      setup: (b) => {
        b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' }))
        // The storyboard's model call isn't run here: only its reply is read.
        b.onResolve({ filter: /^\.\/llm$/ }, () => ({ path: 'llm', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const completeJson = async () => null', loader: 'js' }))
      }
    }
  ]
})
const p = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const section = (s) => console.log(`\n${s}`)
const inside = (r, o, eps = 1e-6) => r.x >= o.x - eps && r.y >= o.y - eps && r.x + r.w <= o.x + o.w + eps && r.y + r.h <= o.y + o.h + eps
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const shot = (subjects, camera = 'medium shot') => ({ camera: { shot: camera }, location: { id: 'l', name: 'The inn', description: '' }, subjects: subjects.map(([name, position]) => ({ name, position, facing: 'camera' })) })

section('style and shape')
{
  ok(p.pageStyleFor('anime screencap, Illustrious') === 'manga' && p.pageStyleFor('manhwa, webtoon colours') === 'manhwa' && p.pageStyleFor('cinematic film still') === 'comic', 'by the look')
  ok(p.pageStyleFor('anime', 'comic') === 'comic', 'the story’s own choice wins')
  ok(p.pageStyleFor('animal sanctuary') === 'comic', '“animal” isn’t anime')
  ok(p.pageAspect('manga', 1, '16:9') === '16:9' && p.pageAspect('manga', 3, '16:9') === '2:3' && p.pageAspect('manhwa', 2, '16:9') === '9:16', 'one panel keeps the still’s shape; a page is 2:3, a strip 9:16')
}

section('panels')
{
  const one = p.panelRects(1, 'manga')
  ok(one.length === 1 && one[0].w === 1 && one[0].h === 1, 'one panel is the whole picture')
  for (const style of ['manga', 'manhwa', 'comic']) {
    for (const n of [2, 3]) {
      const r = p.panelRects(n, style)
      ok(r.length === n && r.every((x) => inside(x, { x: 0, y: 0, w: 1, h: 1 })) && r.every((a, i) => r.every((b, j) => i === j || !overlaps(a, b))), `${style} ${n}: inside the page, no two overlap`)
    }
  }
  const manhwa = p.panelRects(3, 'manhwa')
  ok(manhwa.every((r, i) => i === 0 || r.y > manhwa[i - 1].y) && manhwa.every((r) => r.w > 0.9), 'manhwa: full-width rows, top to bottom')
  const manga = p.panelRects(3, 'manga')
  const comic = p.panelRects(3, 'comic')
  ok(manga[0].w > 0.9 && comic[0].w > 0.9, 'a wide establishing panel across the top')
  ok(manga[1].x > manga[2].x && comic[1].x < comic[2].x, 'the lower row reads right to left in manga, left to right in a comic')
}

section('bubbles')
{
  const panel = { x: 0.03, y: 0.03, w: 0.94, h: 0.5 }
  const lines = [
    { text: 'Who goes there?', kind: 'speech', speaker: 'Bren', x: 0.3 },
    { text: 'Only a traveller looking for a bed and something warm to drink, nothing more.', kind: 'speech', speaker: 'Mira', x: 0.7 },
    { text: 'She’s lying.', kind: 'thought', speaker: 'Bren', x: 0.3 }
  ]
  const b = p.bubbleBoxes(lines, panel, 'comic')
  ok(b.length === 3 && b.every((x) => inside(x, panel)), 'every bubble inside its panel')
  ok(b[1].w * b[1].h > b[0].w * b[0].h, 'more words, a bigger bubble')
  ok(b.every((a, i) => b.every((c, j) => i === j || !overlaps(a, c))), 'no two bubbles overlap')
  const pov = p.bubbleBoxes([{ text: 'Over here!', kind: 'speech', player: true }], panel, 'comic')[0]
  ok(pov.y + pov.h > panel.y + panel.h * 0.8, 'the player’s own voice speaks from the bottom edge')
  // Lines nobody in the panel says (a story without cards yet): along the top, in reading order, never stacked.
  const nobody = ['We leave at dawn,', 'The pass is snowed in,', 'Then we dig our way through,', 'You will get us all killed,'].map((text) => ({ text, kind: 'speech' }))
  for (const style of ['comic', 'manga']) {
    const bs = p.bubbleBoxes(nobody, panel, style)
    ok(bs.every((a, i) => bs.every((c, j) => i === j || !overlaps(a, c))) && bs.every((x) => inside(x, panel)), `${style}: four unattributed lines, no two overlap`)
    const order = bs.map((b) => [b.x + b.w / 2, b.y + b.h / 2])
    const reads = order.every(([x, y], i) => i === 0 || y > order[i - 1][1] + 0.01 || (style === 'manga' ? x < order[i - 1][0] : x > order[i - 1][0]))
    ok(reads, `${style}: they read in order (${style === 'manga' ? 'right to left' : 'left to right'}, then down)`)
  }
  const heads = p.bubbleBoxes([{ text: 'Hello there.', kind: 'speech', speaker: 'Mira', x: 0.26 }], panel, 'comic', [0.26, 0.74])[0]
  ok(Math.abs(heads.x + heads.w / 2 - (panel.x + 0.74 * panel.w)) > 0.15 * panel.w, 'a bubble keeps off someone else’s head')
}

section('people')
{
  const panel = { x: 0, y: 0, w: 1, h: 1 }
  const people = p.characterBoxes(shot([['Bren', 'left'], ['Mira', 'right']]), panel)
  ok(people[0].box.x + people[0].box.w / 2 < 0.5 && people[1].box.x + people[1].box.w / 2 > 0.5, 'where they stand across the panel')
  const close = p.characterBoxes(shot([['Bren', 'center']], 'close-up'), panel)[0].box
  const wide = p.characterBoxes(shot([['Bren', 'center']], 'wide shot'), panel)[0].box
  ok(close.w * close.h > wide.w * wide.h, 'a close-up fills more of the panel than a wide shot')
}

section('the page')
{
  const panels = [
    { shot: shot([['Bren', 'left'], ['Mira', 'right']], 'wide shot'), desc: 'the inn’s common room', lines: [{ text: 'Who goes there?', kind: 'speech', speaker: 'Bren', x: 0.3 }] },
    { shot: shot([['Mira', 'center']], 'close-up'), desc: 'Mira smiling', lines: [{ text: 'A friend,', kind: 'speech', speaker: 'Mira', x: 0.5 }] },
    { shot: shot([['Bren', 'center']], 'close-up'), desc: 'Bren frowning', lines: [{ text: 'She’s lying.', kind: 'thought', speaker: 'Bren', x: 0.5 }] }
  ]
  const page = p.storyPage(panels, 'manga')
  const kinds = (k) => page.boxes.filter((b) => b.kind === k)
  ok(page.panels.length === 3 && kinds('object').length === 3 && kinds('object').every((b) => b.desc.startsWith('Comic panel')), 'a panel box per panel')
  ok(kinds('character').length === 4 && kinds('character').every((b) => /^(Bren|Mira)/.test(b.desc)), 'the people by name in every panel they’re in')
  ok(kinds('text').map((b) => b.text).join('|') === 'Who goes there?|A friend|She’s lying.', 'every line’s exact words in reading order (a trailing comma dropped)')
  ok(kinds('text')[2].desc.includes('thought bubble') && kinds('text')[0].desc.includes('speech bubble'), 'speech and thought bubbles look different')
  ok(page.lines.length === 3 && page.lines.every((l, i) => l.box && l.box.x === kinds('text')[i].x), 'the lines carry the box they’re lettered in')
  const single = p.storyPage([panels[0]], 'comic')
  ok(!single.boxes.some((b) => b.kind === 'object') && single.panels.length === 1, 'one panel: no panel box, the whole picture')
  const cap = p.pageCaption('manga', panels, 'anime style')
  ok(cap.startsWith('A manga page read right to left with 3 panels') && cap.includes('Bren, Mira') && cap.includes('exactly the same in every panel'), `the caption (${cap.slice(0, 90)}…)`)
}

section('the camera, movement and effects of each panel')
{
  const s = { ...shot([['Kael', 'right']], 'close-up'), camera: { shot: 'close-up', angle: 'low angle', lens: '85mm', view: 'third-person', motion: 'slow push-in on Kael' } }
  ok(p.panelCamera({ shot: s }) === 'low-angle close-up shot, 85mm lens', `the shot's own camera in words (${p.panelCamera({ shot: s })})`)
  ok(p.panelCamera({ shot: s, plan: { shot: 'extreme close-up', angle: 'dutch angle', lens: '135mm telephoto' } }) === 'dutch-angle extreme close-up shot, 135mm telephoto lens', 'the storyboard’s camera wins')
  ok(p.panelCamera({ shot: s, plan: { shot: 'medium', angle: 'over-the-shoulder' } }).includes('over the shoulder'), 'over the shoulder')
  ok(p.motionMarks('Kael charges across the hall and swings his sword', 'manga').join() === 'speed lines streaking behind them,an impact burst where the blow lands', 'running and a swing: speed lines and an impact burst')
  ok(/motion blur/.test(p.motionMarks('she runs', 'manhwa')[0]), 'manhwa draws movement softer')
  ok(p.motionMarks('they sit and talk', 'comic').length === 0, 'nothing moves: no marks')
  const d = p.panelDesc({ shot: s, lines: [], desc: 'Kael in the map room', plan: { shot: 'close-up', angle: 'low angle', lens: '85mm', frames: 'Kael', action: 'folding his arms', expression: 'scowling', movement: 'his coat swinging as he turns', effects: ['focus lines', 'dark aura'] } }, 1, 'manga')
  ok(d.startsWith('Comic panel 2 with a thin black border — low-angle close-up shot, 85mm lens. Kael, folding his arms, scowling') && d.includes('Movement: his coat swinging') && d.includes('Drawn effects (no lettering in them): focus lines, dark aura'), `a panel's box: camera first, then who and what, movement and effects (${d.slice(0, 120)}…)`)
  const bare = p.panelDesc({ shot: s, lines: [], desc: 'Kael charges' }, 0, 'comic')
  ok(bare.includes('Movement: focus lines converging on the subject'), 'without a storyboard, the camera’s push-in still shows')
  ok(p.pageCaption('manga', [{ shot: s, lines: [], desc: '' }, { shot: s, lines: [], desc: '' }], '').includes('screentone') && p.pageCaption('manhwa', [{ shot: s, lines: [], desc: '' }, { shot: s, lines: [], desc: '' }], '').includes('Webtoon paneling'), 'the caption names each style’s conventions')
}

section('the storyboard’s reply')
{
  const good = { panels: [{ shot: 'Establishing wide shot', angle: 'high angle looking down', lens: '24mm', frames: 'the map room', action: 'Mira slams the map down', movement: 'papers flying', effects: ['impact burst', 'dust'], transition: 'establishing' }, { shot: 'MCU', angle: 'low', lens: '85mm', frames: 'Kael', action: 'answers', effects: 'sweat drop; focus lines' }] }
  const r = p.readPanelPlans(good, 2)
  ok(r?.length === 2 && r[0].shot === 'extreme wide' && r[0].angle === 'high angle' && r[1].shot === 'medium close-up' && r[1].angle === 'low angle', `shots and angles read to the nearest the layout knows (${r?.map((x) => `${x.shot}/${x.angle}`).join(', ')})`)
  ok(r?.[1].effects?.join() === 'sweat drop,focus lines', 'effects as a list, from a string too')
  ok(p.readPanelPlans({ panels: [good.panels[0]] }, 2) === undefined, 'too few panels: nothing (the planned shots stand)')
  ok(p.readPanelPlans({ panels: [{ angle: 'low' }, { shot: 'close' }] }, 2) === undefined, 'a panel without a shot: nothing')
  ok(p.readPanelPlans([{ shot: 'close-up' }, { shot: 'wide' }, { shot: 'full' }], 2)?.length === 2, 'a bare list, cut to the panels there are')
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
