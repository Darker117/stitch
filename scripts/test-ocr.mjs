// The OCR engine (src/main/services/ocr/engine.ts) on pictures with known words, rendered here with sharp: lines found
// where they were drawn, words read right, reading order, the dictionary. Needs PP-OCRv5's two models:
//   STITCH_OCR_MODELS=<folder with det.onnx, rec.onnx, rec.yml> node scripts/test-ocr.mjs   (skipped without them)
import { build } from 'esbuild'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const models = process.env.STITCH_OCR_MODELS
if (!models || !existsSync(join(models, 'det.onnx'))) {
  console.log('skipped — set STITCH_OCR_MODELS to a folder with det.onnx, rec.onnx and rec.yml (PP-OCRv5 mobile).')
  process.exit(0)
}
const require = createRequire(join(root, 'package.json'))
const sharp = require('sharp')
const ort = await import(pathToFileURL(require.resolve('onnxruntime-web')).href)
const dir = mkdtempSync(join(tmpdir(), 'ocr-'))
const src = (p) => join(root, p).split('\\').join('/')
await build({ stdin: { contents: `export * from '${src('src/main/services/ocr/engine.ts')}'\nexport * as text from '${src('src/shared/text-layout.ts')}'`, resolveDir: root, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'b.mjs'), logLevel: 'error' })
const e = await import(pathToFileURL(join(dir, 'b.mjs')).href)
rmSync(dir, { recursive: true, force: true })

let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}

ort.env.wasm.numThreads = 4
ort.env.logLevel = 'error'
const t0 = Date.now()
const det = await ort.InferenceSession.create(readFileSync(join(models, 'det.onnx')))
const rec = await ort.InferenceSession.create(readFileSync(join(models, 'rec.onnx')))
const dict = e.readDict(readFileSync(join(models, 'rec.yml'), 'utf8'))
console.log(`models in ${Date.now() - t0} ms · dictionary ${dict.length} characters`)
check('the dictionary is read', dict.length > 18000 && dict.includes('A') && dict.includes('中'), String(dict.length))

async function read(png) {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const img = { data: new Uint8Array(data), width: info.width, height: info.height }
  const t = Date.now()
  const input = e.detInput(img)
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', input.data, [1, 3, input.height, input.width]) })
  const prob = out[det.outputNames[0]]
  const boxes = e.dbBoxes(prob.data, input.width, input.height)
  const sx = img.width / input.width
  const sy = img.height / input.height
  const lines = []
  for (const b of boxes) {
    const box = { x0: b.x0 * sx, y0: b.y0 * sy, x1: b.x1 * sx, y1: b.y1 * sy }
    const r = e.recInput(img, box)
    const o = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', r.data, [1, 3, e.REC_H, r.width]) })
    const t2 = o[rec.outputNames[0]]
    const { text, score } = e.ctcDecode(t2.data, t2.dims[1], t2.dims[2], dict)
    if (e.keepLine(text, score)) lines.push({ text, x: box.x0 / img.width, y: box.y0 / img.height, w: (box.x1 - box.x0) / img.width, h: (box.y1 - box.y0) / img.height, score })
  }
  return { lines: e.readingOrder(e.joinLines(lines, img.width / img.height)), ms: Date.now() - t }
}

const svg = (w, h, body, bg = '#1d2b3a') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${bg}"/>${body}</svg>`)
const txt = (x, y, size, s, fill = '#ffffff', font = 'Arial, Helvetica, sans-serif') => `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="700" fill="${fill}">${s}</text>`

// A poster: a title at the top, a line in the middle, a small one at the bottom right.
const poster = await sharp(svg(1024, 1024, [txt(120, 170, 110, 'NEON RAIN'), txt(150, 540, 64, 'Open all night', '#ffd479'), txt(640, 940, 40, 'Sector 7', '#9fe0ff')].join(''))).png().toBuffer()
const p = await read(poster)
console.log(`  poster read in ${p.ms} ms: ${p.lines.map((l) => `"${l.text}" @${l.x.toFixed(2)},${l.y.toFixed(2)}`).join(' · ')}`)
const find = (lines, words) => lines.find((l) => e.text.textScore(words, l.text) >= 0.8)
const title = find(p.lines, 'NEON RAIN')
check('the title is read', !!title, title?.text)
check('…where it was drawn (top)', !!title && title.y < 0.2 && title.x < 0.2 && title.w > 0.5, title && JSON.stringify([title.x, title.y, title.w, title.h].map((v) => v.toFixed(2))))
check('the middle line is read', !!find(p.lines, 'Open all night'))
check('the small corner line is read', !!find(p.lines, 'Sector 7'))
check('reading order: top to bottom', p.lines[0] === title, p.lines.map((l) => l.text).join(' | '))

// Chinese (MOSS-Image renders it).
const zh = await sharp(svg(800, 400, txt(80, 230, 120, '霓虹之城', '#ffffff', 'Microsoft YaHei, SimHei, sans-serif'))).png().toBuffer()
const z = await read(zh)
check('Chinese is read', !!find(z.lines, '霓虹之城'), z.lines.map((l) => l.text).join(' | '))

// Dark text on a light, busy background.
const busy = await sharp(svg(900, 600, `<circle cx="200" cy="200" r="160" fill="#e8d8b8"/><circle cx="700" cy="420" r="220" fill="#c8e0f0"/>${txt(160, 330, 90, 'FRESH BREAD', '#3a2410')}`, '#f4efe6')).png().toBuffer()
const b = await read(busy)
check('dark text on a light, busy background', !!find(b.lines, 'FRESH BREAD'), b.lines.map((l) => l.text).join(' | '))

// Nothing to read.
const blank = await sharp(svg(640, 480, '<circle cx="320" cy="240" r="120" fill="#556"/>')).png().toBuffer()
const n = await read(blank)
check('a picture without text has no lines', n.lines.length === 0, n.lines.map((l) => l.text).join(' | '))

// ─── Matching boxes to what was read (src/shared/text-layout.ts) ─────────────
const boxes = [
  { id: 't1', kind: 'text', x: 0.1, y: 0.06, w: 0.8, h: 0.16, desc: 'big title', text: 'NEON RAIN' },
  { id: 't2', kind: 'text', x: 0.1, y: 0.45, w: 0.6, h: 0.12, desc: '', text: 'Open all night' },
  { id: 't3', kind: 'text', x: 0.05, y: 0.8, w: 0.3, h: 0.15, desc: '', text: 'Sector 7' },
  { id: 't4', kind: 'text', x: 0.5, y: 0.25, w: 0.4, h: 0.1, desc: '', text: 'NOT DRAWN' }
]
const m = e.text.matchText(boxes, p.lines)
const of = (id) => m.find((r) => r.id === id)
check('a title in its box matches', of('t1')?.status === 'ok', JSON.stringify(of('t1')))
check('a line in its box matches', of('t2')?.status === 'ok', JSON.stringify(of('t2')))
check('words drawn outside their box are found elsewhere', of('t3')?.status === 'moved' && !!of('t3')?.found, JSON.stringify(of('t3')))
check('words never drawn are missing', of('t4')?.status === 'missing', JSON.stringify(of('t4')))

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
