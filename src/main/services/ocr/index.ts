// Reading the words in pictures (`@shared/text-layout`): PP-OCRv5 mobile (PaddlePaddle, Apache-2.0, ~21 MB) on the CPU
// in a worker thread (`ocr.worker.ts`, ONNX Runtime's WebAssembly build) — what lettering models drew is checked
// against their text boxes, boxes go around the words already in a picture (the picture editor's Find text), and
// agents read a picture's text (`read_text`). Its models download once, the first time something reads (pinned
// revisions, SHA-256), into <userData>/models/ocr/pp-ocrv5-mobile; the worker lets go after two idle minutes.
// Channels: `ocr:status`, `ocr:install`, `ocr:read`, `ocr:check`.
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Worker } from 'node:worker_threads'
import type { DownloadState } from '@shared/types'
import { matchText, textCrops, textSummary, type OcrResult, type OcrStatus, type TextCheck } from '@shared/text-layout'
import { normalizeBoxes, type LayoutBox } from '@shared/layout'
import { emit, handle } from '../../ipc'
import { db } from '../../store'
import { downloadFor, onDownloadProgress, startHubFile } from '../models/downloads'
import createOcrWorker from './ocr.worker?nodeWorker'

/** The models, pinned (Hugging Face revision + SHA-256). */
export const OCR_FILES = [
  { key: 'det', file: 'det.onnx', repo: 'PaddlePaddle/PP-OCRv5_mobile_det_onnx', revision: 'e6f4fa85f00e168c862bc462aebca69eef9b3d3d', path: 'inference.onnx', size: 4_826_518, sha256: 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d' },
  { key: 'rec', file: 'rec.onnx', repo: 'PaddlePaddle/PP-OCRv5_mobile_rec_onnx', revision: 'ed152b8b495f84de93cda5709d768548a9127622', path: 'inference.onnx', size: 16_534_782, sha256: 'da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092' },
  { key: 'dict', file: 'rec.yml', repo: 'PaddlePaddle/PP-OCRv5_mobile_rec_onnx', revision: 'ed152b8b495f84de93cda5709d768548a9127622', path: 'inference.yml', size: 148_345, sha256: '5dfeb2777f6d0db8177d8128a8acfcf6e6276dc4ac73ea3bf0dc06d6a5e85d8e' }
] as const

export const OCR_BYTES = OCR_FILES.reduce((n, f) => n + f.size, 0)

export const ocrDir = (): string => process.env.STITCH_OCR_DIR || join(app.getPath('userData'), 'models', 'ocr', 'pp-ocrv5-mobile')
const fileOf = (key: (typeof OCR_FILES)[number]['key']): string => join(ocrDir(), OCR_FILES.find((f) => f.key === key)!.file)

/** ONNX Runtime's WebAssembly (its .mjs glue + .wasm): shipped as a resource, the package's own copy in dev. */
function wasmDir(): string {
  const dirs = app.isPackaged ? [join(process.resourcesPath, 'ort')] : [join(app.getAppPath(), 'node_modules', 'onnxruntime-web', 'dist'), join(process.cwd(), 'node_modules', 'onnxruntime-web', 'dist')]
  const dir = dirs.find((d) => existsSync(join(d, 'ort-wasm-simd-threaded.wasm')))
  if (!dir) throw new Error("This copy of Stitch is missing ONNX Runtime's WebAssembly files")
  return pathToFileURL(dir).href + '/'
}

export function ocrInstalled(): boolean {
  return OCR_FILES.every((f) => existsSync(fileOf(f.key)))
}

function status(): OcrStatus {
  const active = OCR_FILES.map((f) => downloadFor(fileOf(f.key))).filter((d): d is DownloadState => !!d && (d.status === 'queued' || d.status === 'downloading'))
  return {
    installed: ocrInstalled(),
    bytes: OCR_FILES.filter((f) => !existsSync(fileOf(f.key))).reduce((n, f) => n + f.size, 0),
    ...(active.length ? { downloading: { received: active.reduce((n, d) => n + d.received, 0), total: active.reduce((n, d) => n + d.total, 0) } } : {}),
    ...(lastError ? { error: lastError } : {})
  }
}

let lastError: string | undefined
let installing: Promise<void> | undefined

/** Fetch whatever model file is missing (once at a time; everyone asking waits on the same downloads). */
export function ensureOcr(): Promise<void> {
  if (ocrInstalled()) return Promise.resolve()
  installing ??= (async () => {
    lastError = undefined
    const waits = OCR_FILES.filter((f) => !existsSync(fileOf(f.key))).map(
      (f) =>
        new Promise<void>((resolve, reject) => {
          const dest = fileOf(f.key)
          const st = downloadFor(dest) ?? startHubFile({ repo: f.repo, path: f.path, revision: f.revision, size: f.size, sha256: f.sha256, dest, folder: 'ocr', label: `Text reader · ${f.file}`, group: 'ocr' }, () => undefined)
          const off = onDownloadProgress((d) => {
            if (d.id !== st.id) return
            emit('ocr:status', status())
            if (d.status === 'done') {
              off()
              resolve()
            } else if (d.status === 'error' || d.status === 'canceled') {
              off()
              reject(new Error(d.status === 'canceled' ? 'The text reader’s download was canceled' : `Couldn’t download the text reader: ${d.error ?? 'unknown error'}`))
            }
          })
        })
    )
    emit('ocr:status', status())
    try {
      await Promise.all(waits)
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      installing = undefined
      emit('ocr:status', status())
    }
  })()
  return installing
}

// ─── The worker ──────────────────────────────────────────────────────────────

let worker: Worker | undefined
let idle: NodeJS.Timeout | undefined
let seq = 0
const waiting = new Map<number, { resolve: (r: OcrResult) => void; reject: (e: Error) => void }>()

function getWorker(): Worker {
  if (worker) return worker
  const w = createOcrWorker({ workerData: { det: fileOf('det'), rec: fileOf('rec'), dict: fileOf('dict'), wasm: wasmDir(), threads: Math.max(1, Math.min(4, cpus().length - 2)) } })
  w.on('message', (m: { id: number; result?: OcrResult; error?: string }) => {
    const p = waiting.get(m.id)
    if (!p) return
    waiting.delete(m.id)
    if (m.result) p.resolve(m.result)
    else p.reject(new Error(m.error ?? 'The text reader failed'))
  })
  const gone = (err: Error): void => {
    if (worker === w) worker = undefined
    for (const p of waiting.values()) p.reject(err)
    waiting.clear()
  }
  w.on('error', gone)
  w.on('exit', (code) => gone(new Error(`The text reader stopped (${code})`)))
  worker = w
  return w
}

function restLater(): void {
  if (idle) clearTimeout(idle)
  idle = setTimeout(() => {
    if (waiting.size) return restLater()
    void worker?.terminate()
    worker = undefined
  }, 120_000)
  idle.unref()
}

/** The words in a picture (a file, or its bytes), read on the CPU — one at a time. The models download first when they aren't here. */
let queue: Promise<unknown> = Promise.resolve()
export function readText(input: { file?: string; bytes?: Uint8Array; crops?: { x: number; y: number; w: number; h: number }[] }): Promise<OcrResult> {
  const next = queue.then(async () => {
    await ensureOcr()
    const w = getWorker()
    const id = ++seq
    restLater()
    return new Promise<OcrResult>((resolve, reject) => {
      waiting.set(id, { resolve, reject })
      w.postMessage({ id, ...input })
    }).finally(restLater)
  })
  queue = next.catch(() => undefined)
  return next
}

/**
 * A picture against text boxes: the whole picture read, and a close-up of each box (small or condensed lettering —
 * a comic's bubbles — reads far better up close), every box checked (`@shared/text-layout matchText`).
 */
export async function checkText(input: { file?: string; bytes?: Uint8Array }, boxes: LayoutBox[]): Promise<OcrResult & { checks: TextCheck[]; summary: string }> {
  const crops = textCrops(boxes)
  const r = await readText({ ...input, crops })
  const near = Object.fromEntries(crops.map((c, i) => [c.id, r.near?.[i] ?? []]))
  const checks = matchText(boxes, r.lines, near)
  return { ...r, checks, summary: textSummary(checks) }
}

/** A library picture (by id) or bytes a window sent (a data URL). */
function source(src: { assetId?: string; dataUrl?: string }): { file?: string; bytes?: Uint8Array } {
  if (src.assetId) {
    const a = db('assets').get(src.assetId)
    if (!a) throw new Error('That picture isn’t in the library')
    if (a.kind !== 'image' && a.kind !== 'video') throw new Error('Only pictures have text to read')
    return { file: a.kind === 'video' && a.thumbPath ? a.thumbPath : a.path }
  }
  const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(src.dataUrl ?? '')
  if (!m) throw new Error('Give a picture: an asset id or a PNG / JPEG data URL')
  const bytes = Buffer.from(m[2], 'base64')
  if (bytes.length > 25 * 1024 * 1024) throw new Error('That picture is too big to read')
  return { bytes }
}

export function registerOcr(): void {
  handle('ocr:status', () => status())
  handle('ocr:install', () => ensureOcr())
  handle('ocr:read', (src) => readText(source(src)))
  handle('ocr:check', (src, rawBoxes) => checkText(source(src), normalizeBoxes(rawBoxes)))
}

export function shutdownOcr(): void {
  void worker?.terminate()
  worker = undefined
}
