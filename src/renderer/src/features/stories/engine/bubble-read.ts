// Reads a picture for bubble placement (`bubble-map.ts`): decodes it, finds its faces (the LBP cascades in
// `cascades/`, plus Chromium's own face detector where the system has one) and builds its importance map.
// A few hundred ms of work per picture, so it runs in a worker (`bubble-map.worker.ts`; `bubble-maps.ts` falls
// back to the window). Uses only what windows and workers both have.
import { cascadeFaces, mapFromPixels, mapRows, MAP_COLS, overlap, type Box01, type BubbleMap, type FaceFinder } from './bubble-map'
import { loadCascades } from './cascades'

interface FaceDetectorLike {
  detect(image: ImageBitmap): Promise<{ boundingBox: { x: number; y: number; width: number; height: number } }[]>
}

let systemDetector: FaceDetectorLike | null | undefined

/** Chromium's face detector, on systems that have one (photographed faces). */
async function systemFaces(bmp: ImageBitmap): Promise<Box01[]> {
  if (systemDetector === undefined) {
    try {
      const Ctor = (globalThis as unknown as { FaceDetector?: new (o: { fastMode?: boolean; maxDetectedFaces?: number }) => FaceDetectorLike }).FaceDetector
      systemDetector = Ctor ? new Ctor({ fastMode: true, maxDetectedFaces: 8 }) : null
    } catch {
      systemDetector = null
    }
  }
  if (!systemDetector) return []
  try {
    const found = await systemDetector.detect(bmp)
    return found.map((f) => ({ x: f.boundingBox.x / bmp.width, y: f.boundingBox.y / bmp.height, w: f.boundingBox.width / bmp.width, h: f.boundingBox.height / bmp.height })).filter((f) => f.w > 0.02 && f.h > 0.02)
  } catch {
    // Not supported on this system after all.
    systemDetector = null
    return []
  }
}

/** Width the cascades look at: a face needs 24 px, so faces down to 5% of the frame's width are found. */
const DETECT_WIDTH = 480

let cascades: FaceFinder[] | undefined

/** Read a picture (a still, or a frame of a clip) from its URL: its faces and its importance map. */
export async function mapOfUrl(url: string): Promise<BubbleMap> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Could not read the picture (${res.status})`)
  const bmp = await createImageBitmap(await res.blob())
  try {
    const cols = MAP_COLS
    const rows = mapRows(bmp.width, bmp.height, cols)
    // Faces at a size a 24 px window can read; the map from a much smaller picture (two steps down — straight
    // to 64 px wide would alias the detail it is made from).
    const dw = Math.min(DETECT_WIDTH, bmp.width)
    const dh = Math.max(1, Math.round((dw * bmp.height) / bmp.width))
    const big = new OffscreenCanvas(dw, dh)
    const bctx = big.getContext('2d', { willReadFrequently: true })
    const small = new OffscreenCanvas(cols, rows)
    const sctx = small.getContext('2d', { willReadFrequently: true })
    if (!bctx || !sctx) throw new Error('Canvas unavailable')
    bctx.imageSmoothingQuality = 'high'
    bctx.drawImage(bmp, 0, 0, dw, dh)
    sctx.imageSmoothingQuality = 'high'
    sctx.drawImage(big, 0, 0, cols, rows)
    const px = bctx.getImageData(0, 0, dw, dh).data
    const gray = new Uint8Array(dw * dh)
    for (let i = 0; i < gray.length; i++) gray[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8
    cascades ??= loadCascades()
    const faces = cascadeFaces(gray, dw, dh, cascades)
    for (const f of await systemFaces(bmp)) if (!faces.some((o) => overlap(o, f) > 0.5)) faces.push(f)
    return mapFromPixels(sctx.getImageData(0, 0, cols, rows).data, cols, rows, faces)
  } finally {
    bmp.close()
  }
}
