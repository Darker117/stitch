// Streaming zip for .stitchsong files: audio is stored (already compressed), JSON deflated. Unlike the skill
// packages' in-memory zip (services/skills/zip.ts, whose path check this reuses) a song project can hold
// hundreds of MB of audio, so entries stream from/to disk and the main process never blocks on them.
import { createReadStream, createWriteStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { crc32, createInflateRaw, deflateRawSync } from 'node:zlib'
import { safeRelPath } from '../skills/zip'

const LIMIT = 0xffffffff - 1

export type ZipSource = { name: string; data: Buffer } | { name: string; file: string }

function dos(now = new Date()): { time: number; date: number } {
  return {
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2),
    date: ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
  }
}

/** crc32 of a file, streamed. */
async function fileCrc(path: string): Promise<{ crc: number; size: number }> {
  let crc = 0
  let size = 0
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    crc = crc32(chunk as Buffer, crc)
    size += (chunk as Buffer).length
  }
  return { crc, size }
}

/** Write a zip: buffers are deflated, files stored as they are. */
export async function writeZipFile(dest: string, entries: ZipSource[]): Promise<void> {
  const out = createWriteStream(dest)
  const write = (b: Buffer): Promise<void> =>
    new Promise((resolve, reject) => {
      out.write(b, (err) => (err ? reject(err) : resolve()))
    })
  const central: Buffer[] = []
  let offset = 0
  const { time, date } = dos()
  try {
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, 'utf8')
      let method = 0
      let crc: number
      let size: number
      let body: Buffer | null = null
      if ('data' in e) {
        crc = crc32(e.data)
        size = e.data.length
        const packed = deflateRawSync(e.data)
        method = packed.length < e.data.length ? 8 : 0
        body = method === 8 ? packed : e.data
      } else {
        ;({ crc, size } = await fileCrc(e.file))
      }
      const csize = body ? body.length : size
      if (size > LIMIT || offset > LIMIT) throw new Error('The project is too large to share as one file (over 4 GB)')
      const head = Buffer.alloc(30)
      head.writeUInt32LE(0x04034b50, 0)
      head.writeUInt16LE(20, 4)
      head.writeUInt16LE(0x800, 6)
      head.writeUInt16LE(method, 8)
      head.writeUInt16LE(time, 10)
      head.writeUInt16LE(date, 12)
      head.writeUInt32LE(crc, 14)
      head.writeUInt32LE(csize, 18)
      head.writeUInt32LE(size, 22)
      head.writeUInt16LE(nameBuf.length, 26)
      await write(head)
      await write(nameBuf)
      if (body) await write(body)
      else for await (const chunk of createReadStream((e as { file: string }).file, { highWaterMark: 1 << 20 })) await write(chunk as Buffer)
      const cd = Buffer.alloc(46)
      cd.writeUInt32LE(0x02014b50, 0)
      cd.writeUInt16LE(20, 4)
      cd.writeUInt16LE(20, 6)
      cd.writeUInt16LE(0x800, 8)
      cd.writeUInt16LE(method, 10)
      cd.writeUInt16LE(time, 12)
      cd.writeUInt16LE(date, 14)
      cd.writeUInt32LE(crc, 16)
      cd.writeUInt32LE(csize, 20)
      cd.writeUInt32LE(size, 24)
      cd.writeUInt16LE(nameBuf.length, 28)
      cd.writeUInt32LE(offset, 42)
      central.push(cd, nameBuf)
      offset += 30 + nameBuf.length + csize
    }
    const cdSize = central.reduce((n, b) => n + b.length, 0)
    for (const b of central) await write(b)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(cdSize, 12)
    end.writeUInt32LE(offset, 16)
    await write(end)
  } finally {
    await new Promise<void>((resolve) => out.end(() => resolve()))
  }
}

export interface ZipEntry {
  name: string
  method: number
  crc: number
  csize: number
  size: number
  /** Offset of the local header. */
  local: number
}

/** List a zip's entries (central directory). */
export async function listZip(path: string, maxEntries = 5000): Promise<ZipEntry[]> {
  const fh = await open(path, 'r')
  try {
    const { size } = await stat(path)
    const tailLen = Math.min(size, 65_557)
    const tail = Buffer.alloc(tailLen)
    await fh.read(tail, 0, tailLen, size - tailLen)
    let eocd = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error('That is not a Stitch song file')
    const count = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('Zip64 files are not supported')
    if (count > maxEntries) throw new Error('That file has too many entries')
    const cd = Buffer.alloc(cdSize)
    await fh.read(cd, 0, cdSize, cdOffset)
    const out: ZipEntry[] = []
    let p = 0
    for (let n = 0; n < count; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('The file is damaged')
      const flags = cd.readUInt16LE(p + 8)
      const method = cd.readUInt16LE(p + 10)
      const crc = cd.readUInt32LE(p + 16)
      const csize = cd.readUInt32LE(p + 20)
      const usize = cd.readUInt32LE(p + 24)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      const local = cd.readUInt32LE(p + 42)
      const raw = cd.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1')
      p += 46 + nameLen + extraLen + commentLen
      if (raw.endsWith('/')) continue
      const name = safeRelPath(raw)
      if (!name) continue
      if (flags & 1) throw new Error('Encrypted files are not supported')
      if (method !== 0 && method !== 8) throw new Error(`Unsupported compression (method ${method})`)
      out.push({ name, method, crc, csize, size: usize, local })
    }
    return out
  } finally {
    await fh.close()
  }
}

async function dataStart(path: string, e: ZipEntry): Promise<number> {
  const fh = await open(path, 'r')
  try {
    const h = Buffer.alloc(30)
    await fh.read(h, 0, 30, e.local)
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Error('The file is damaged')
    return e.local + 30 + h.readUInt16LE(26) + h.readUInt16LE(28)
  } finally {
    await fh.close()
  }
}

/** Extract one entry to a file (crc checked). */
export async function extractEntry(path: string, e: ZipEntry, dest: string): Promise<void> {
  const start = await dataStart(path, e)
  let crc = 0
  let size = 0
  const check = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      crc = crc32(chunk, crc)
      size += chunk.length
      if (size > e.size) return cb(new Error('The file is damaged (entry larger than recorded)'))
      cb(null, chunk)
    }
  })
  if (!e.csize) {
    if (e.size) throw new Error(`The file is damaged (${e.name})`)
    await pipeline(Readable.from([]), createWriteStream(dest))
    return
  }
  const src = createReadStream(path, { start, end: start + e.csize - 1, highWaterMark: 1 << 20 })
  if (e.method === 8) await pipeline(src, createInflateRaw(), check, createWriteStream(dest))
  else await pipeline(src, check, createWriteStream(dest))
  if (size !== e.size || crc >>> 0 !== e.crc >>> 0) throw new Error(`The file is damaged (${e.name})`)
}

/** Read one (small) entry into memory. */
export async function readEntry(path: string, e: ZipEntry, max = 64 * 1024 * 1024): Promise<Buffer> {
  if (e.size > max) throw new Error(`${e.name} is too large`)
  if (!e.csize) return Buffer.alloc(0)
  const start = await dataStart(path, e)
  const chunks: Buffer[] = []
  const src = createReadStream(path, { start, end: start + e.csize - 1, highWaterMark: 1 << 20 })
  const stream = e.method === 8 ? src.pipe(createInflateRaw()) : src
  let size = 0
  for await (const c of stream) {
    size += (c as Buffer).length
    if (size > max) throw new Error(`${e.name} is too large`)
    chunks.push(c as Buffer)
  }
  const buf = Buffer.concat(chunks)
  if ((crc32(buf) >>> 0) !== e.crc >>> 0) throw new Error(`The file is damaged (${e.name})`)
  return buf
}
