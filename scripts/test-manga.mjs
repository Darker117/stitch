// Story pages (`@shared/manga`, `stories/engine/manga-page.ts`, main's `comfy/page-jobs.ts`): the koma layout (every
// panel on the page, none overlapping, reading order manga right to left / comic left to right / a manhwa strip top to
// bottom, slants, the same turn = the same page), the storyboard's reply read strictly (every line once and in order,
// narration only in the passage's words, panel caps), the page built from it (each panel's shot and balloons, every
// balloon inside its panel and off the others), and main putting a page together panel by panel (sharp).
//   node scripts/test-manga.mjs
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// under node_modules/.cache, so a bundle of main code finds sharp
mkdirSync(join(root, 'node_modules/.cache'), { recursive: true })
const dir = mkdtempSync(join(root, 'node_modules/.cache/manga-'))
const fwd = (p) => join(root, p).replace(/\\/g, '/')
await build({
  stdin: {
    contents: [`export * from '${fwd('src/shared/manga.ts')}'`, `export * as page from '${fwd('src/renderer/src/features/stories/engine/manga-page.ts')}'`].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [{ name: 'shared', setup: (b) => b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' })) }]
})
const m = await import(pathToFileURL(join(dir, 'b.mjs')).href)

let failed = 0
const ok = (cond, what) => {
  if (cond) console.log(`  ok  ${what}`)
  else {
    failed++
    console.log(`  FAIL ${what}`)
  }
}
const section = (s) => console.log(`\n${s}`)
const inBox = (r, o, eps = 1e-6) => r.x >= o.x - eps && r.y >= o.y - eps && r.x + r.w <= o.x + o.w + eps && r.y + r.h <= o.y + o.h + eps
const overlaps = (a, b) => a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6 && a.y < b.y + b.h - 1e-6 && b.y < a.y + a.h - 1e-6
const centre = (k) => ({ x: k.box.x + k.box.w / 2, y: k.box.y + k.box.h / 2 })
// does a convex quad (clockwise) contain a point
const contains = (pts, p) => pts.every((a, i) => {
  const b = pts[(i + 1) % pts.length]
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) >= -1e-9
})
// two convex quads overlap: any corner of one inside the other, or the centres inside each other
const quadsOverlap = (a, b) => a.points.some((p) => contains(b.points, { x: p.x + (centre(b).x - p.x) * 0.02, y: p.y + (centre(b).y - p.y) * 0.02 })) || contains(b.points, centre(a))

section('layout: every size of page, every kind')
{
  const sizes = (n) => Array.from({ length: n }, (_, i) => (i === 0 ? 'large' : i % 3 === 0 ? 'small' : 'medium'))
  for (const style of ['manga', 'comic', 'manhwa']) {
    for (let n = 1; n <= m.MAX_PANELS[style]; n++) {
      const L = m.komaLayout(sizes(n), style, `turn-${n}`)
      const all = L.panels
      const onPage = all.every((k) => k.points.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1))
      let apart = true
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (quadsOverlap(all[i], all[j])) apart = false
      const roomy = all.every((k) => k.box.w > 0.15 && k.box.h > 0.08)
      const innerOk = all.every((k) => inBox(k.inner, k.box, 0.002))
      ok(all.length === n && onPage && apart && roomy && innerOk, `${style} ${n}: ${n} panels on the page, none overlapping, each roomy, its inner box inside`)
    }
  }
}

section('layout: reading order')
{
  const L = m.komaLayout(['medium', 'medium', 'medium', 'medium'], 'manga', 'x')
  const [a, b] = L.panels
  ok(Math.abs(centre(a).y - centre(b).y) < 0.1 && centre(a).x > centre(b).x, 'manga: the first panel of a tier is the right one')
  const C = m.komaLayout(['medium', 'medium', 'medium', 'medium'], 'comic', 'x')
  ok(centre(C.panels[0]).x < centre(C.panels[1]).x, 'comic: left to right')
  const W = m.komaLayout(['large', 'medium', 'small', 'medium'], 'manhwa', 'x')
  ok(W.panels.every((k, i) => i === 0 || centre(k).y > centre(W.panels[i - 1]).y) && W.panels.every((k) => k.box.w > 0.8), 'manhwa: full-width panels top to bottom')
  ok(W.aspect === '9:16' && L.aspect === '2:3' && L.height > L.width, 'a strip is 9:16, a page 2:3')
  const tiers = m.tiersFor(['splash'])
  ok(tiers.length === 1 && m.tiersFor(['large', 'medium', 'medium', 'small', 'small', 'small']).length <= 4, 'tiers: a splash alone, at most four tiers')
}

section('layout: slants, the same page for the same turn')
{
  const one = m.komaLayout(['large', 'medium', 'medium', 'medium', 'small'], 'manga', 'turn-a')
  const again = m.komaLayout(['large', 'medium', 'medium', 'medium', 'small'], 'manga', 'turn-a')
  const other = m.komaLayout(['large', 'medium', 'medium', 'medium', 'small'], 'manga', 'turn-b')
  ok(JSON.stringify(one) === JSON.stringify(again), 'the same turn lays out the same page')
  ok(JSON.stringify(one) !== JSON.stringify(other), 'another turn leans differently')
  const leans = one.panels.some((k) => Math.abs(k.points[0].y - k.points[1].y) > 0.005 || Math.abs(k.points[0].x - k.points[3].x) > 0.005)
  ok(leans, 'manga panels lean')
  const comic = m.komaLayout(['large', 'medium', 'medium'], 'comic', 'turn-a')
  ok(comic.panels.every((k) => Math.abs(k.points[0].y - k.points[1].y) < 0.04), 'comic panels lean only a little')
  ok(new Set(one.panels.map((k) => k.color)).size === one.panels.length, 'each panel its own colour')
  const svg = m.komaSvg(one)
  ok(svg.startsWith('<svg') && (svg.match(/<polygon/g) ?? []).length === one.panels.length && svg.includes('#ff0000'), 'the coloured layout as SVG')
  const r = m.komaRenderSize(one.panels[0], one)
  ok(r.width % 64 === 0 && r.height % 64 === 0 && r.width * r.height > 0.6e6 && r.width * r.height < 1.5e6, `a panel rendered alone: ${r.width}×${r.height} (${r.aspect})`)
}

section('the storyboard’s reply')
{
  const passage = 'Rain hammered the roof of the Gilded Stag. Kael slammed his tankard down. "You lied to me!" Mira did not flinch. "I kept you alive." Three days later, the gates opened.'
  const names = ['Kael', 'Mira']
  const good = { panels: [
    { size: 'large', shot: 'establishing', angle: 'high angle (fukan)', frames: ['Kael', 'Mira'], balloons: [{ narration: 'Rain hammered the roof of the Gilded Stag.' }] },
    { size: 'medium', shot: 'close-up', angle: 'low angle', frames: ['kael'], expression: 'gritted teeth', balloons: [{ line: 1, tone: 'shout' }] },
    { size: 'small', shot: 'bust', angle: 'eye level', frames: ['Mira'], balloons: [2] }
  ] }
  const plans = m.readPagePlan(good, { lines: 2, max: 7, passage, names })
  ok(plans?.length === 3, 'three panels read')
  ok(plans?.[0].shot === 'extreme wide' && plans?.[0].angle === 'high angle' && plans?.[1].angle === 'low angle' && plans?.[2].shot === 'bust', 'shots and angles read to the nearest (fukan = high angle)')
  ok(plans?.[1].frames[0] === 'Kael' && plans?.[1].balloons[0].tone === 'shout', 'names matched, a shout kept')
  ok('narration' in (plans?.[0].balloons[0] ?? {}), 'narration from the passage kept')
  const made = m.readPagePlan({ panels: [{ shot: 'wide', angle: 'eye level', balloons: [{ narration: 'Suddenly a dragon burst through the ceiling of the tavern.' }, { line: 1 }] }] }, { lines: 2, max: 7, passage, names })
  ok(made?.[0].balloons.every((b) => !('narration' in b)), 'narration not in the passage’s words is dropped')
  ok(made?.[0].balloons.filter((b) => 'line' in b).length === 2 && made?.[0].size === 'splash', 'a line left out is put back, in order; a page of one is a splash')
  const twice = m.readPagePlan({ panels: [{ shot: 'wide', angle: 'eye', balloons: [1, 1] }, { shot: 'close', angle: 'low', balloons: [1, 2] }] }, { lines: 2, max: 7, passage, names })
  const all = twice?.flatMap((p) => p.balloons.filter((b) => 'line' in b).map((b) => b.line))
  ok(JSON.stringify(all) === JSON.stringify([1, 2]), 'every line once, in order')
  const many = m.readPagePlan({ panels: Array.from({ length: 12 }, () => ({ shot: 'medium', angle: 'eye level', balloons: [] })) }, { lines: 0, max: 5, passage, names })
  ok(many?.length === 5, 'never more panels than the cap')
  ok(m.readPagePlan({ nope: 1 }, { lines: 1, max: 5, passage, names }) === undefined && m.readPagePlan({ panels: [{ angle: 'low' }] }, { lines: 1, max: 5, passage, names }) === undefined, 'an unusable reply is undefined')
  ok(m.fromPassage('Three days later, the gates opened.', passage) && !m.fromPassage('Meanwhile the king plotted his revenge in the castle.', passage), 'narration from the passage vs made up')
}

section('the page built')
{
  const shot = {
    camera: { shot: 'medium', angle: 'eye level', view: 'third-person' },
    location: { id: 'l', name: 'The Gilded Stag', description: 'a smoky tavern' },
    moment: 'Kael confronts Mira',
    subjects: [
      { name: 'Kael', position: 'left', facing: 'right', angle: 'profile-right', look: 'scarred mercenary' },
      { name: 'Mira', position: 'right', facing: 'left', angle: 'profile-left' }
    ],
    lines: []
  }
  const lines = [
    { text: 'You lied to me!', kind: 'speech', speaker: 'Kael', x: 0.26 },
    { text: 'I kept you alive.', kind: 'speech', speaker: 'Mira', x: 0.74 },
    { text: 'She always does this.', kind: 'thought', player: true }
  ]
  const plans = [
    { size: 'large', shot: 'wide', angle: 'high angle', frames: ['Kael', 'Mira'], balloons: [{ narration: 'Rain hammered the roof.' }] },
    { size: 'medium', shot: 'close-up', angle: 'low angle', frames: ['Kael'], expression: 'gritted teeth', balloons: [{ line: 1, tone: 'shout' }] },
    { size: 'medium', shot: 'bust', angle: 'eye level', frames: ['Mira'], balloons: [{ line: 2 }, { line: 3 }] }
  ]
  const pg = m.page.mangaPage(shot, lines, plans, 'manga', 'turn')
  ok(pg.panels.length === 3 && pg.lines.length === 4, 'three panels, four balloons (a caption, two lines, a thought)')
  const k1 = pg.panels[1].shot.subjects[0]
  ok(pg.panels[1].shot.subjects.length === 1 && k1.name === 'Kael' && k1.position === 'left' && k1.angle === 'three-quarter-right' && k1.expression === 'gritted teeth', 'a close-up of one person: them, looking toward Mira (three-quarter right) with room in front of them, the storyboard’s face')
  ok(pg.panels[1].shot.camera.angle === 'low angle' && pg.panels[1].shot.camera.shot === 'close-up' && pg.panels[2].shot.camera.shot === 'medium close-up', 'each panel its own camera (bust = medium close-up)')
  ok(pg.panels[1].lines[0].tone === 'shout' && pg.panels[0].lines[0].kind === 'narration', 'tone and narration carried')
  const allIn = pg.panels.every((p) => p.lines.every((l) => l.box && inBox(l.box, p.koma.box, 0.003)))
  ok(allIn, 'every balloon inside its panel')
  const boxes = pg.lines.map((l) => l.box)
  let apart = true
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (overlaps(boxes[i], boxes[j])) apart = false
  ok(apart, 'no balloon over another')
  const cap = pg.panels[0].lines[0].box
  ok(cap.x + cap.w > pg.panels[0].koma.inner.x + pg.panels[0].koma.inner.w * 0.6, 'a manga caption at its panel’s top right')
  const lb = m.page.pageBoxes(pg, () => 'words')
  ok(lb.filter((b) => b.kind === 'object').length === 3 && lb.filter((b) => b.kind === 'text').length === 4 && lb.some((b) => b.kind === 'character' && b.desc.includes('scarred mercenary')), 'layout boxes: panels, people with their looks, every balloon')
  const textBox = lb.find((b) => b.kind === 'text' && b.text === 'You lied to me!')
  ok(/spiky burst/.test(textBox?.desc ?? '') && /narration caption/.test(lb.find((b) => b.text === 'Rain hammered the roof.')?.desc ?? ''), 'balloon words: a shout is a burst, narration a caption box')
  const craft = m.page.panelCraft(pg.panels[1], pg.layout)
  ok(/^a (very )?(wide|tall|squarish)[^:]*panel: close-up — the face fills the panel/.test(craft) && /low angle — the camera low, looking up/.test(craft) && /faces: gritted teeth/.test(craft), 'panel craft leads with the panel’s shape and the camera in framing terms')
  const fb = m.page.panelsFromLines(shot, lines, 'manga')
  const used = fb.flatMap((p) => p.balloons.map((b) => b.line))
  ok(fb.length >= 2 && JSON.stringify(used) === JSON.stringify([1, 2, 3]), 'without a storyboard: a wide first panel, then the lines in order')
  ok(m.page.panelRange('manga', 9).min === 3 && m.page.panelRange('manhwa', 2, 3).max === 3 && m.page.panelRange('comic', 0).max === 6, 'panel range: room for the lines, the story’s cap, the kind’s limit')
}

section('staging: views, the 180° line, eyelines')
{
  const moment = [{ name: 'Kael', side: 'left' }, { name: 'Mira', side: 'right' }]
  const base = { size: 'medium', shot: 'medium', angle: 'eye level', balloons: [] }
  const [two] = m.settlePanels([{ ...base, frames: ['Mira', 'Kael'], people: [{ name: 'Mira', view: 'front', side: 'left' }, { name: 'Kael', view: 'front', side: 'right' }] }], moment)
  ok(two.people[0].name === 'Kael' && two.people[0].side === 'left' && two.people[1].side === 'right', 'a two-shot keeps the moment’s left-to-right order whatever sides the storyboard gave')
  const [face] = m.settlePanels([{ ...base, frames: ['Kael', 'Mira'] }], moment)
  ok(face.people[0].view === 'three-quarter right' && face.people[1].view === 'three-quarter left' && face.people[0].gaze === 'at Mira' && face.people[1].gaze === 'at Kael', 'unsaid views: they face each other, looking at each other')
  const [away] = m.settlePanels([{ ...base, frames: ['Kael', 'Mira'], people: [{ name: 'Kael', view: 'profile left', side: 'left' }] }], moment)
  ok(away.people[0].view === 'profile right', 'a profile pointing away from the person they talk to is turned toward them')
  const [turned] = m.settlePanels([{ ...base, frames: ['Kael', 'Mira'], action: 'Kael turns away from her', people: [{ name: 'Kael', view: 'profile left', side: 'left' }] }], moment)
  ok(turned.people[0].view === 'profile left', '…unless the panel turns them away')
  const [alone] = m.settlePanels([{ ...base, shot: 'close-up', frames: ['Mira'] }], moment)
  ok(alone.people[0].view === 'three-quarter left' && alone.people[0].side === 'right' && /toward Kael, off panel to the left/.test(alone.people[0].gaze), 'alone in a close-up: looking toward where Kael stands, room in front of her face')
  const [ots] = m.settlePanels([{ ...base, angle: 'over-the-shoulder', over: 'Kael', frames: ['Mira'] }], moment)
  ok(ots.people.length === 2 && ots.people[0].name === 'Kael' && ots.people[0].view === 'back' && ots.people[0].depth === 'foreground' && ots.people[0].side === 'left' && ots.people[1].view === 'three-quarter left', 'over Kael’s shoulder: Kael from behind in the near-left foreground, Mira turned toward him')
  const read = m.readPagePlan({ panels: [{ shot: 'medium', angle: 'over the shoulder', over: 'you', frames: ['Kael'], people: ['Kael: profile facing right', { name: 'mira', view: 'back three-quarter', depth: 'background', gaze: 'out the window' }], balloons: [] }] }, { lines: 0, max: 5, passage: '', names: ['Kael', 'Mira'] })
  ok(read[0].over === 'player' && read[0].people[0].view === 'profile right' && read[0].people[1].name === 'Mira' && read[0].people[1].view === 'back' && read[0].people[1].depth === 'background' && read[0].frames.includes('Mira'), 'the reply’s people read back (strings and objects), a person listed only there joins the frame, "you" = the player')
  ok(/from behind the player: a dark, out-of-focus shoulder/.test(m.angleFraming('over-the-shoulder', 'player', 'Kael')) && /at Kael/.test(m.angleFraming('over-the-shoulder', 'player', 'Kael')), 'over the player’s shoulder in words')
  const shot = { camera: { shot: 'medium', angle: 'eye level', view: 'third-person' }, location: { id: 'l', name: 'x', description: '' }, subjects: [{ name: 'Kael', position: 'left', facing: 'right', angle: 'profile-right' }, { name: 'Mira', position: 'right', facing: 'left', angle: 'profile-left' }], lines: [] }
  const pg = m.page.mangaPage(shot, [], [{ ...base, frames: ['Kael', 'Mira'] }], 'manga', 't')
  ok(/Kael on the left, in three-quarter view, face turned toward the right edge of the panel, looking at Mira/.test(m.page.panelWho(pg.panels[0])), 'panel words: where each stands, how they’re turned, where they look')
  ok(m.page.pageBoxes(pg, () => '').some((b) => b.kind === 'character' && /face turned toward the left edge/.test(b.desc)), 'character boxes carry the view')
  ok(m.viewAngle('profile left').angle === 'profile-left' && m.viewAngle('back').facing === 'away' && m.facingView('three-quarter-right') === 'three-quarter right' && m.facingView('camera') === 'front', 'views ⇄ the story engine’s angles and facings')
}

section('sound effects and line work')
{
  const names = ['Kael', 'Mira']
  const read = m.readPagePlan({ panels: [
    { shot: 'insert', angle: 'high', sfx: ['bam!', 'crash', 'way too many words here'], energy: 'action', balloons: [] },
    { shot: 'close-up', angle: 'low', frames: ['Kael'], sfx: [{ text: 'ゴゴゴゴ' }, 'DOKUN'], balloons: [] },
    { shot: 'medium', angle: 'eye level', frames: ['Mira'], sfx: ['SHIIN'], balloons: [] }
  ] }, { lines: 0, max: 7, passage: '', names })
  ok(JSON.stringify(read[0].sfx) === '["バン","ガシャン"]' && read[0].energy === 'action', 'sound effects read back in Japanese (English sounds as their Japanese ones), short ones only, two a panel; the energy')
  ok(m.japaneseSfx('ZAAA') === 'ザーー' && m.japaneseSfx('SHIIN') === 'シーン' && m.japaneseSfx('DOKUN DOKUN') === 'ドクン ドクン' && m.japaneseSfx('gogogo') === 'ゴゴゴ' && m.japaneseSfx('GASHAN') === 'ガシャン' && m.japaneseSfx('DON!') === 'ドン！' && m.japaneseSfx('バキッ') === 'バキッ' && m.japaneseSfx('xqzt') === undefined, 'romaji written in katakana, kana kept, gibberish dropped')
  ok(read[1].sfx.length === 1 && read[1].sfx[0] === 'ゴゴゴゴ' && !read[2].sfx, 'three sound effects a page at most')
  ok(m.panelEnergy({ shot: 'medium', angle: 'eye level', frames: [], balloons: [], effects: ['speed lines (kokasen)'] }) === 'action' && m.panelEnergy({ shot: 'bust', angle: 'eye level', frames: [], balloons: [], expression: 'gritted teeth, a vein mark' }) === 'tense' && m.panelEnergy({ shot: 'medium', angle: 'eye level', frames: [], balloons: [] }) === 'calm', 'energy read from effects and faces when the storyboard leaves it out')
  ok(/thick, bold, sweeping brush-ink strokes/.test(m.energyWords('action', 'manga')) && /exaggerated/.test(m.energyWords('action', 'manga')) && /motion blur/.test(m.energyWords('action', 'manhwa')), 'action panels get extreme line work and exaggerated faces (manhwa its own kind)')
  const shot = { camera: { shot: 'medium', angle: 'eye level', view: 'third-person' }, location: { id: 'l', name: 'x', description: '' }, subjects: [{ name: 'Kael', position: 'left', facing: 'right', angle: 'profile-right' }], lines: [] }
  const lines = [{ text: 'You lied to me!', kind: 'speech', speaker: 'Kael', x: 0.5 }]
  const pg = m.page.mangaPage(shot, lines, [{ size: 'large', shot: 'medium', angle: 'low angle', frames: ['Kael'], sfx: ['BAM!'], energy: 'action', balloons: [{ line: 1 }] }], 'manga', 's')
  const fx = pg.lines.find((l) => l.kind === 'sfx')
  const talk = pg.lines.find((l) => l.kind === 'speech')
  const apart = (a, b) => !(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
  ok(fx && fx.text === 'BAM!' && inBox(fx.box, pg.panels[0].koma.box, 0.003) && apart(fx.box, talk.box), 'a sound effect is placed in its panel, clear of the balloons')
  ok(/Sound effect/.test(m.page.balloonLead(fx)) && /Japanese manga sound-effect lettering in katakana/.test(m.page.balloonWords(fx)) && /no balloon/.test(m.page.balloonWords(fx)), 'its words for a model that letters it: Japanese, drawn art, no balloon')
  ok(/extreme action line work/.test(m.page.panelCraft(pg.panels[0], pg.layout)), 'the panel’s words carry its line work')
}

section('balloon boxes the storyboard draws')
{
  ok(JSON.stringify(m.readBox([0.5, 0.05, 0.4, 0.2])) === '{"x":0.5,"y":0.05,"w":0.4,"h":0.2}', 'a box as fractions of its panel')
  const pct = m.readBox([50, 5, 40, 20])
  const mil = m.readBox({ x: 500, y: 50, w: 400, h: 200 })
  ok(pct && Math.abs(pct.x - 0.5) < 1e-9 && mil && Math.abs(mil.w - 0.4) < 1e-9, 'percentages and 0–1000 read the same')
  const out = m.readBox([0.9, 0.9, 0.4, 0.3])
  ok(out && out.x + out.w <= 1 + 1e-9 && out.y + out.h <= 1 + 1e-9, 'a box past the edge is moved back inside')
  ok(m.readBox([0.2, 0.2, 0, 0.1]) === undefined && m.readBox('top left') === undefined, 'an unusable box is none')
  const passage = 'Years ago, she had pulled him from the burning village. "You lied to me, Mira!" he shouted.'
  const read = m.readPagePlan({ panels: [
    { shot: 'wide', angle: 'eye level', flashback: true, balloons: [{ narration: 'Years ago, she had pulled him from the burning village.', memory: true, box: [0.02, 0.02, 0.5, 0.15] }] },
    { shot: 'close-up', angle: 'low', frames: ['Kael'], balloons: [{ line: 1, tone: 'shout', box: [0.55, 0.04, 0.4, 0.25] }] }
  ] }, { lines: 1, max: 7, passage, names: ['Kael', 'Mira'] })
  ok(read[0].balloons[0].memory === true && read[0].flashback === true && read[0].balloons[0].box?.w === 0.5, 'backstory narration: a memory caption with its box, the panel a flashback')
  ok(read[1].balloons[0].tone === 'shout' && read[1].balloons[0].box?.x === 0.55, 'a line keeps its tone and its drawn box')
  const shot = { camera: { shot: 'medium', angle: 'eye level', view: 'third-person' }, location: { id: 'l', name: 'x', description: '' }, subjects: [{ name: 'Kael', position: 'left', facing: 'right', angle: 'profile-right' }, { name: 'Mira', position: 'right', facing: 'left', angle: 'profile-left' }], lines: [] }
  const lines = [{ text: 'You lied to me, Mira!', kind: 'speech', speaker: 'Kael', x: 0.26 }, { text: 'I kept you alive.', kind: 'speech', speaker: 'Mira', x: 0.74 }, { text: 'She always does this.', kind: 'thought', player: true }]
  const pg = m.page.mangaPage(shot, lines, [
    { size: 'large', shot: 'wide', angle: 'eye level', frames: ['Kael', 'Mira'], flashback: true, balloons: [{ narration: 'Years ago.', memory: true, box: m.readBox([0.6, 0.02, 0.38, 0.12]) }] },
    { size: 'medium', shot: 'medium', angle: 'eye level', frames: ['Kael', 'Mira'], balloons: [{ line: 1, box: m.readBox([0.05, 0.05, 0.4, 0.2]) }, { line: 2, box: m.readBox([0.1, 0.1, 0.4, 0.2]) }, { line: 3 }] }
  ], 'manga', 'boxes')
  const k = pg.panels[1].koma.inner
  const first = pg.panels[1].lines.find((l) => l.text === 'You lied to me, Mira!')
  ok(first.planned && Math.abs(first.box.x - (k.x + 0.05 * k.w)) < 0.02 && Math.abs(first.box.y - (k.y + 0.05 * k.h)) < 0.02, 'a drawn box stays where the storyboard drew it, on the page')
  const second = pg.panels[1].lines.find((l) => l.text === 'I kept you alive.')
  const apart = (a, b) => !(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
  ok(second.planned && apart(first.box, second.box) && inBox(second.box, k, 0.003), 'two drawn boxes that overlap are moved apart, inside the panel')
  const third = pg.panels[1].lines.find((l) => l.text === 'She always does this.')
  ok(!third.planned && apart(third.box, first.box) && apart(third.box, second.box), 'a balloon with no box is placed clear of the drawn ones')
  const memo = pg.panels[0].lines[0]
  ok(memo.tone === 'memory' && /flashback caption/.test(m.page.balloonWords(memo)) && /a flashback/.test(m.page.panelCraft(pg.panels[0], pg.layout)), 'a memory caption reads as a flashback, and so does its panel')
  ok(pg.lines.every((l) => l.panel), 'every balloon knows its panel (where Stitch may move it off a face)')
}

section('page mode')
{
  const s = (g) => ({ settings: { imageGen: g } })
  ok(m.page.pageModeOf(s({ layout: 'manhwa' }), '') === 'manhwa' && m.page.pageModeOf(s({ layout: 'single', style: 'manga' }), 'manga') === undefined, 'the story’s choice wins')
  ok(m.page.pageModeOf(s({ style: 'manga' }), '') === 'manga' && m.page.pageModeOf(s({}), 'webtoon colours') === 'manhwa' && m.page.pageModeOf(s({ style: 'anime' }), 'anime screencap') === undefined, 'automatic: the Manga style or manhwa words, never just anime')
}

section('main puts a page together')
{
  // three plain panels in different colours
  const L = m.komaLayout(['large', 'medium', 'medium'], 'manga', 'compose')
  const colours = [[220, 40, 40], [40, 200, 60], [40, 60, 220]]
  const pics = []
  for (let i = 0; i < 3; i++) {
    const f = join(dir, `p${i}.png`)
    writeFileSync(f, await sharp({ create: { width: 512, height: 512, channels: 3, background: { r: colours[i][0], g: colours[i][1], b: colours[i][2] } } }).png().toBuffer())
    pics.push({ path: f })
  }
  // the compose function from page-jobs.ts, bundled with electron and the store stubbed
  const out = join(dir, 'pj.mjs')
  await build({
    stdin: { contents: `export { compose, komaFile } from '${fwd('src/main/services/comfy/page-jobs.ts')}'\nexport { komaKept } from '${fwd('src/main/services/comfy/page-check.ts')}'`, resolveDir: root, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error', external: ['sharp'],
    plugins: [{ name: 'stubs', setup: (b) => {
      b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' }))
      b.onResolve({ filter: /^electron$|\/store$|\/assets$|\/describe$/ }, (a) => ({ path: a.path, namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: `export const app = { getPath: () => ${JSON.stringify(dir.replace(/\\/g, '/'))} }; export const db = () => ({ list: () => [], patch() {}, put: (x) => x }); export const onPut = () => {}; export const saveBytes = async () => ({}); export const describeRender = () => undefined`, loader: 'js' }))
    } }]
  })
  const pj = await import(pathToFileURL(out).href)
  const png = await pj.compose({ layout: L }, pics)
  const meta = await sharp(png).metadata()
  ok(meta.width === L.width && meta.height === L.height, `the page is ${meta.width}×${meta.height}`)
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true })
  const px = (x, y) => {
    const i = (Math.round(y * info.height) * info.width + Math.round(x * info.width)) * info.channels
    return [data[i], data[i + 1], data[i + 2]]
  }
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 30)
  ok(L.panels.every((k, i) => near(px(centre(k).x, centre(k).y), colours[i])), 'each panel holds its own picture')
  ok(near(px(0.01, 0.01), [255, 255, 255]), 'the margin stays white')
  const gutter = L.panels[1].box.y - 0.011
  ok(near(px(0.5, (L.panels[0].box.y + L.panels[0].box.h + L.panels[1].box.y) / 2), [255, 255, 255]) || near(px(0.5, gutter), [255, 255, 255]), 'the gutter between tiers stays white')
  const lone = await pj.compose({ layout: L }, [pics[0], null, pics[2]])
  const raw2 = await sharp(lone).raw().toBuffer({ resolveWithObject: true })
  const i2 = (Math.round(centre(L.panels[1]).y * raw2.info.height) * raw2.info.width + Math.round(centre(L.panels[1]).x * raw2.info.width)) * raw2.info.channels
  ok(raw2.data[i2] > 240 && raw2.data[i2 + 1] > 240, 'a panel that failed is left white')
  const file = await pj.komaFile(L)
  const k = await sharp(file).metadata()
  ok(k.width === L.width && (await pj.komaFile(L)) === file, 'the coloured layout drawn once to a PNG the page’s size')
  // the layout check on pages drawn in one render
  const pagePath = join(dir, 'page.png')
  writeFileSync(pagePath, png)
  ok((await pj.komaKept(pagePath, L)).ok, 'a page that kept its layout passes the check')
  const p0 = L.panels[0].inner
  // a gutter as an editor draws one: a border line, white, a border line
  const bandAt = (top, fill, h) => ({ input: { create: { width: Math.round(p0.w * L.width), height: h, channels: 3, background: fill } }, left: Math.round(p0.x * L.width), top })
  const mid = Math.round((p0.y + p0.h / 2) * L.height)
  const band = await sharp(png).composite([bandAt(mid - 5, '#000000', 5), bandAt(mid, '#ffffff', 14), bandAt(mid + 14, '#000000', 5)]).png().toBuffer()
  const splitPath = join(dir, 'split.png')
  writeFileSync(splitPath, band)
  const split = await pj.komaKept(splitPath, L)
  ok(!split.ok && /panel 1 came out split/.test(split.why), 'a panel the editor split in two (a gutter across it) fails the check')
  const plainPath = join(dir, 'plain.png')
  writeFileSync(plainPath, await sharp(png).composite([bandAt(mid, '#ffffff', 40)]).png().toBuffer())
  ok((await pj.komaKept(plainPath, L)).ok, 'a plain white background inside a panel (no border lines) isn’t taken for a gutter')
  const darkPath = join(dir, 'dark.png')
  writeFileSync(darkPath, await sharp({ create: { width: L.width, height: L.height, channels: 3, background: '#303030' } }).png().toBuffer())
  const dark = await pj.komaKept(darkPath, L)
  ok(!dark.ok && /gutters were painted over/.test(dark.why), 'a page painted over its gutters fails the check')
}

rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
