// Words in pictures (src/shared/text-layout.ts): quoted words found in prompts and boxed (titles at the top, captions
// at the bottom), boxes put in words for models that letter from the prompt, which recipes letter how, and the check
// after a render — each text box against the lines the text reader read: right, misspelled, lettered somewhere else,
// missing — what to letter again and the one-line summary.
//   node scripts/test-text-layout.mjs
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'text-layout-'))
await build({
  stdin: { contents: `export * from '${join(root, 'src/shared/text-layout.ts').replace(/\\/g, '/')}'`, resolveDir: root, loader: 'ts' },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: join(dir, 'b.mjs'),
  logLevel: 'error',
  plugins: [{ name: 'shared', setup: (b) => b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(root, 'src/shared', a.path.slice(8)) + '.ts' })) }]
})
const t = await import(pathToFileURL(join(dir, 'b.mjs')).href)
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

section('which models letter how')
{
  ok(t.textSkill('moss-image') === 'boxes' && t.textSkill('ideogram4') === 'boxes' && t.textSkill('qwen21-edit') === 'boxes', 'MOSS-Image, Ideogram 4 and Qwen Image Edit letter in boxes')
  ok(t.textSkill('qwen21-t2i') === 'prose' && t.textSkill('flux2-klein') === 'prose', 'Qwen Image 2.1 and Klein letter from words')
  ok(t.textSkill('krea2') === 'none' && t.textSkill(undefined) === 'none', 'everything else: none')
  ok(t.BOX_PAINTERS.join() === 'moss-image,ideogram4', 'the box painters (not the editor)')
}

section('quoted words')
{
  const q = t.quotedText('A poster with the title "NEON NIGHTS" and a caption “Opening Friday” and 「東京」')
  ok(q.map((x) => x.text).join('|') === 'NEON NIGHTS|Opening Friday|東京', 'straight, curly and corner quotes')
  ok(t.quotedText('He said "this is a very long sentence that goes on and on past ten words for sure"').length === 0, 'more than ten words is speech, not lettering')
  const boxes = t.autoTextBoxes('A movie poster titled "STARFALL", with the tagline "Look up" at the bottom and a sign that reads "Motel"')
  const by = Object.fromEntries(boxes.map((b) => [b.text, b]))
  ok(boxes.length === 3 && boxes.every((b) => b.kind === 'text'), 'a text box per quote')
  ok(by.STARFALL.y < 0.2 && by['Look up'].y > 0.75 && by.Motel.y > 0.3 && by.Motel.y < 0.7, 'title at the top, tagline at the bottom, the sign in the middle')
  ok(boxes.every((b) => b.x >= 0 && b.x + b.w <= 1 && b.y >= 0 && b.y + b.h <= 1), 'inside the picture')
  const kept = t.autoTextBoxes('titled "STARFALL"', [{ id: 'mine', kind: 'text', x: 0.1, y: 0.8, w: 0.5, h: 0.1, desc: '', text: 'Starfall' }])
  ok(kept.length === 1 && kept[0].id === 'mine', 'a quote a box already letters isn’t boxed again')
  ok(t.autoTextBoxes('no quotes here').length === 0, 'no quotes, no boxes')
}

section('boxes in words')
{
  const s = t.proseText([{ id: 'a', kind: 'text', x: 0.05, y: 0.05, w: 0.3, h: 0.1, desc: 'gold serif', text: 'ACME' }, { id: 'b', kind: 'object', x: 0, y: 0, w: 1, h: 1, desc: 'a desk' }])
  ok(s === 'The exact words "ACME" are written at the top left, gold serif, spelled exactly like that.', `text boxes only, with where and how (${s})`)
}

section('reading it back')
{
  const boxes = [
    { id: 'title', kind: 'text', x: 0.1, y: 0.05, w: 0.8, h: 0.12, desc: '', text: 'STARFALL' },
    { id: 'tag', kind: 'text', x: 0.2, y: 0.85, w: 0.6, h: 0.08, desc: '', text: 'Look up tonight' },
    { id: 'sign', kind: 'text', x: 0.6, y: 0.45, w: 0.3, h: 0.1, desc: '', text: 'MOTEL' },
    { id: 'gone', kind: 'text', x: 0.1, y: 0.45, w: 0.3, h: 0.1, desc: '', text: 'VACANCY' },
    { id: 'obj', kind: 'object', x: 0, y: 0, w: 1, h: 1, desc: 'a road' }
  ]
  const lines = [
    { text: 'STARFALL', x: 0.15, y: 0.07, w: 0.7, h: 0.09, score: 0.98 },
    { text: 'Look up', x: 0.22, y: 0.86, w: 0.3, h: 0.05, score: 0.95 },
    { text: 'tonight', x: 0.55, y: 0.86, w: 0.2, h: 0.05, score: 0.95 },
    { text: 'MOTFL', x: 0.62, y: 0.47, w: 0.25, h: 0.06, score: 0.95 },
    { text: 'VACANCY', x: 0.4, y: 0.7, w: 0.2, h: 0.05, score: 0.9 }
  ]
  const checks = t.matchText(boxes, lines)
  const st = Object.fromEntries(checks.map((c) => [c.id, c.status]))
  ok(checks.length === 4, 'only text boxes are checked')
  ok(st.title === 'ok', 'a title read in its box is right')
  ok(st.tag === 'ok', 'a line read as two pieces in its box is right')
  ok(st.sign === 'misspelled' && checks.find((c) => c.id === 'sign').read === 'MOTFL', 'a wrong letter in its box: misspelled, with what was read')
  ok(st.gone === 'moved' && checks.find((c) => c.id === 'gone').found, 'right words elsewhere: moved, with where')
  ok(t.matchText([boxes[0]], [])[0].status === 'missing', 'nothing read: missing')
  ok(t.textScore('Look up!', 'look UP') === 1 && t.textScore('MOTEL', 'MOTFL') === 0.8, 'case and punctuation don’t count; one letter in five does')
  ok(t.norm('Ｆｕｌｌ　Ｗｉｄｔｈ') === 'fullwidth', 'full-width letters fold')
  ok(t.textToFix(boxes, checks).map((b) => b.id).join() === 'sign', 'misspelled and missing are lettered again, moved only when asked')
  ok(t.textToFix(boxes, checks, true).map((b) => b.id).join() === 'sign,gone', '… and moved with `moved`')
  ok(t.textSummary(checks) === '3 of 4 lettered right — "MOTEL" came out "MOTFL"' || t.textSummary(checks).startsWith('2 of 4'), `the summary (${t.textSummary(checks)})`)
  ok(t.textSummary(checks.filter((c) => c.status === 'ok')) === 'All 2 lettered right', 'all right')
  ok(t.fixInstruction([boxes[2]]).includes('"MOTEL"'), 'the fix names the exact words')
}

section('comic bubbles read back')
{
  // A bubble's words wrapped over three rows, beside another bubble (the reader gives rows, not bubbles).
  const rows = [
    { text: '"Then we', x: 0.7, y: 0.2, w: 0.12, h: 0.03, score: 0.9 },
    { text: '"The pass', x: 0.7, y: 0.05, w: 0.12, h: 0.03, score: 0.9 },
    { text: 'dig our way', x: 0.69, y: 0.235, w: 0.15, h: 0.03, score: 0.9 },
    { text: 'is snowed in"', x: 0.69, y: 0.085, w: 0.15, h: 0.03, score: 0.9 },
    { text: 'throug"', x: 0.71, y: 0.27, w: 0.1, h: 0.03, score: 0.9 }
  ]
  const far = [{ id: 'a', kind: 'text', x: 0.05, y: 0.8, w: 0.3, h: 0.08, desc: '', text: 'Then we dig our way through' }]
  const c = t.matchText(far, rows)[0]
  ok(c.status === 'moved' && c.found.y < 0.21 && c.found.h > 0.08, `wrapped rows read as one bubble, found where it is (${c.status} ${c.read})`)
  // The reader ran two touching bubbles into one row.
  ok(t.wordsScore('The pass is snowed in', 'The passis snowed in Then we') === 1, 'words that run on into the next bubble still count')
  ok(t.wordsScore('You will get us all killed', 'You will gt u ll') < t.TEXT_OK, 'a real misreading doesn’t')
  const box = [{ id: 'b', kind: 'text', x: 0.4, y: 0.4, w: 0.2, h: 0.05, desc: '', text: 'Sector 7' }]
  const close = { b: [{ text: 'Sector 7', x: 0.41, y: 0.405, w: 0.17, h: 0.04, score: 0.95 }] }
  ok(t.matchText(box, [{ text: 'Sectr', x: 0.41, y: 0.405, w: 0.1, h: 0.04, score: 0.5 }], close)[0].status === 'ok', 'a close-up read of the box wins over the whole-picture one')
  // Stylised lettering read unsurely: neither right nor wrong.
  const shaky = t.matchText(box, [{ text: 'Secr 7', x: 0.41, y: 0.405, w: 0.17, h: 0.04, score: 0.65 }])[0]
  const sure = t.matchText(box, [{ text: 'Secr 7', x: 0.41, y: 0.405, w: 0.17, h: 0.04, score: 0.95 }])[0]
  ok(shaky.status === 'unclear' && sure.status === 'misspelled', `an unsure partial read is unclear; read surely it is wrong (${shaky.status} / ${sure.status})`)
  const typo = t.matchText(box, [{ text: 'Vector 9', x: 0.41, y: 0.405, w: 0.17, h: 0.04, score: 0.96 }])[0]
  ok(typo.status === 'misspelled', 'a clean read of other words is still wrong')
  ok(t.textToFix(box, [shaky]).length === 0 && /too stylised/i.test(t.textSummary([shaky])), 'unclear isn’t lettered again, and the summary says why')
  const crop = t.textCrops([...box, { id: 'all', kind: 'text', x: 0, y: 0, w: 1, h: 1, desc: '', text: 'x' }])
  ok(crop.length === 1 && crop[0].x < 0.4 && crop[0].x + crop[0].w > 0.6, 'a close-up per boxed line, with room around it (whole-picture checks get none)')
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
