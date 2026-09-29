// PNG chunks for Tavern cards: the card JSON rides in tEXt chunks (`chara` = V2, `ccv3` = V3, base64 JSON).
// Readers also accept iTXt / zTXt (some tools write those). Pure Node — no Electron.
import { crc32, inflateSync } from 'node:zlib'

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

export interface PngChunk {
  type: string
  data: Buffer
}

export function isPng(buf: Buffer): boolean {
  return buf.length > 8 && buf.subarray(0, 8).equals(SIG)
}

/** Every chunk up to and including IEND (CRCs are not checked — damaged cards still read when their text is intact). */
export function readChunks(buf: Buffer): PngChunk[] {
  if (!isPng(buf)) throw new Error('That is not a PNG file')
  const out: PngChunk[] = []
  let o = 8
  while (o + 12 <= buf.length) {
    const len = buf.readUInt32BE(o)
    const type = buf.toString('latin1', o + 4, o + 8)
    if (o + 12 + len > buf.length) throw new Error('The PNG file is cut off')
    out.push({ type, data: buf.subarray(o + 8, o + 8 + len) })
    o += 12 + len
    if (type === 'IEND') break
  }
  if (!out.length || out[0].type !== 'IHDR') throw new Error('The PNG file is damaged')
  return out
}

export function writeChunks(chunks: PngChunk[]): Buffer {
  const parts: Buffer[] = [SIG]
  for (const c of chunks) {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(c.data.length, 0)
    head.write(c.type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), c.data])) >>> 0, 0)
    parts.push(head, c.data, crc)
  }
  return Buffer.concat(parts)
}

function decodeText(c: PngChunk): { key: string; text: string } | null {
  const z = c.data.indexOf(0)
  if (z <= 0) return null
  const key = c.data.toString('latin1', 0, z)
  try {
    if (c.type === 'tEXt') return { key, text: c.data.toString('latin1', z + 1) }
    if (c.type === 'zTXt') return { key, text: inflateSync(c.data.subarray(z + 2)).toString('latin1') }
    if (c.type === 'iTXt') {
      const compressed = c.data[z + 1] === 1
      let p = z + 3
      const langEnd = c.data.indexOf(0, p)
      if (langEnd < 0) return null
      const transEnd = c.data.indexOf(0, langEnd + 1)
      if (transEnd < 0) return null
      p = transEnd + 1
      const body = c.data.subarray(p)
      return { key, text: (compressed ? inflateSync(body) : body).toString('utf8') }
    }
  } catch {
    return null
  }
  return null
}

/** Text chunks by keyword (the first of each keyword wins). */
export function readTextChunks(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  for (const c of readChunks(buf)) {
    if (c.type !== 'tEXt' && c.type !== 'zTXt' && c.type !== 'iTXt') continue
    const t = decodeText(c)
    if (t && !out.has(t.key)) out.set(t.key, t.text)
  }
  return out
}

/**
 * Replace text chunks: every tEXt / zTXt / iTXt with one of these keywords goes, the non-null values are written as
 * tEXt just before IEND (where SillyTavern puts them). `null` only removes.
 */
export function setTextChunks(buf: Buffer, values: Record<string, string | null>): Buffer {
  const keys = new Set(Object.keys(values))
  const chunks = readChunks(buf).filter((c) => {
    if (c.type !== 'tEXt' && c.type !== 'zTXt' && c.type !== 'iTXt') return true
    const z = c.data.indexOf(0)
    return z <= 0 || !keys.has(c.data.toString('latin1', 0, z))
  })
  const end = chunks.findIndex((c) => c.type === 'IEND')
  const add: PngChunk[] = []
  for (const [k, v] of Object.entries(values)) {
    if (v === null) continue
    add.push({ type: 'tEXt', data: Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'latin1')]) })
  }
  if (end < 0) chunks.push(...add, { type: 'IEND', data: Buffer.alloc(0) })
  else chunks.splice(end, 0, ...add)
  return writeChunks(chunks)
}

/** Width × height from IHDR. */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (!isPng(buf) || buf.length < 24) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}
