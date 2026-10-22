// Worker thread: PP-OCRv5 on ONNX Runtime's WebAssembly build, so reading a picture (~0.3–1 s on the CPU) never holds
// up main. workerData = { det, rec, dict, wasm } (model files, the dictionary yml, ORT's wasm folder as a file URL);
// messages { id, file? | bytes?, crops? } → { id, result } | { id, error }. A crop (fractions of the picture) is read
// again up close — the detector sees small lettering far better at its own scale — into `result.near`.
import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import * as ort from 'onnxruntime-web'
import sharp from 'sharp'
import type { OcrLine, OcrResult } from '@shared/text-layout'
import { ctcDecode, dbBoxes, detInput, joinLines, keepLine, readDict, readingOrder, recInput, REC_H, type Raw } from './engine'

interface Init {
  det: string
  rec: string
  dict: string
  wasm: string
  threads: number
}

const init = workerData as Init
ort.env.wasm.wasmPaths = init.wasm
ort.env.wasm.numThreads = init.threads
ort.env.logLevel = 'error'

let ready: Promise<{ det: ort.InferenceSession; rec: ort.InferenceSession; dict: string[] }> | undefined
const load = (): NonNullable<typeof ready> =>
  (ready ??= (async () => ({
    det: await ort.InferenceSession.create(readFileSync(init.det)),
    rec: await ort.InferenceSession.create(readFileSync(init.rec)),
    dict: readDict(readFileSync(init.dict, 'utf8'))
  }))())

type Crop = { x: number; y: number; w: number; h: number }
type Models = Awaited<ReturnType<typeof load>>

async function read(input: Buffer | string, crops: Crop[] = []): Promise<OcrResult> {
  const t0 = Date.now()
  const m = await load()
  // Big pictures are read at 2048 px at most (the detector works at 960; the recogniser gets the crops from this).
  const { data, info } = await sharp(input).rotate().resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const img: Raw = { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width: info.width, height: info.height }
  const lines = await lettersOf(m, img)
  const near: OcrLine[][] = []
  for (const c of crops) {
    const left = Math.max(0, Math.floor(c.x * img.width))
    const top = Math.max(0, Math.floor(c.y * img.height))
    const width = Math.min(img.width - left, Math.ceil(c.w * img.width))
    const height = Math.min(img.height - top, Math.ceil(c.h * img.height))
    if (width < 8 || height < 8) {
      near.push([])
      continue
    }
    // up close: the crop's long side at the detector's own scale (never more than 3x)
    const scale = Math.min(3, 960 / Math.max(width, height))
    const piece = await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), { raw: { width: img.width, height: img.height, channels: 3 } })
      .extract({ left, top, width, height })
      .resize({ width: Math.max(8, Math.round(width * scale)), height: Math.max(8, Math.round(height * scale)), kernel: 'lanczos3' })
      .raw()
      .toBuffer({ resolveWithObject: true })
    const raw: Raw = { data: new Uint8Array(piece.data.buffer, piece.data.byteOffset, piece.data.byteLength), width: piece.info.width, height: piece.info.height }
    near.push((await lettersOf(m, raw)).map((l) => ({ ...l, x: (left + l.x * width) / img.width, y: (top + l.y * height) / img.height, w: (l.w * width) / img.width, h: (l.h * height) / img.height })))
  }
  return { lines, width: img.width, height: img.height, ms: Date.now() - t0, ...(crops.length ? { near } : {}) }
}

/** Every line of text in a picture: found (DB), read (CTC), joined into lines, in reading order — fractions of it. */
async function lettersOf(m: Models, img: Raw): Promise<OcrLine[]> {
  const d = detInput(img)
  const out = await m.det.run({ [m.det.inputNames[0]]: new ort.Tensor('float32', d.data, [1, 3, d.height, d.width]) })
  const prob = out[m.det.outputNames[0]]
  const sx = img.width / d.width
  const sy = img.height / d.height
  const lines: OcrLine[] = []
  for (const b of dbBoxes(prob.data as Float32Array, d.width, d.height)) {
    const box = { x0: b.x0 * sx, y0: b.y0 * sy, x1: b.x1 * sx, y1: b.y1 * sy }
    const r = recInput(img, box)
    const o = await m.rec.run({ [m.rec.inputNames[0]]: new ort.Tensor('float32', r.data, [1, 3, REC_H, r.width]) })
    const t = o[m.rec.outputNames[0]]
    const { text, score } = ctcDecode(t.data as Float32Array, t.dims[1], t.dims[2], m.dict)
    if (keepLine(text, score)) lines.push({ text, x: box.x0 / img.width, y: box.y0 / img.height, w: (box.x1 - box.x0) / img.width, h: (box.y1 - box.y0) / img.height, score })
  }
  return readingOrder(joinLines(lines, img.width / img.height))
}

parentPort?.on('message', (msg: { id: number; file?: string; bytes?: Uint8Array; crops?: Crop[] }) => {
  void read(msg.bytes ? Buffer.from(msg.bytes) : msg.file!, msg.crops)
    .then((result) => parentPort?.postMessage({ id: msg.id, result }))
    .catch((err: unknown) => parentPort?.postMessage({ id: msg.id, error: err instanceof Error ? err.message : String(err) }))
})
