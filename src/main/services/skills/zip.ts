// Minimal in-memory zip reader/writer for skill packages (stored + deflate, no zip64, no encryption).
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

export const MAX_UNZIPPED = 40 * 1024 * 1024
const MAX_ENTRIES = 2000

/** Safe relative posix path, or null for anything that would escape the folder. */
export function safeRelPath(name: string): string | null {
  const p = name.replace(/\\/g, '/').replace(/^\.\/+/, '')
  if (!p || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return null
  const parts = p.split('/').filter((x) => x && x !== '.')
  if (parts.some((x) => x === '..')) return null
  return parts.join('/')
}

export function readZip(buf: Buffer): Map<string, Buffer> {
  // End of central directory: last 22+ bytes, signature 0x06054b50.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('That is not a zip file')
  const count = buf.readUInt16LE(eocd + 10)
  let ptr = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || ptr === 0xffffffff) throw new Error('Zip64 archives are not supported')
  if (count > MAX_ENTRIES) throw new Error('That zip has too many files for a skill')
  const out = new Map<string, Buffer>()
  let total = 0
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) throw new Error('The zip file is damaged')
    const flags = buf.readUInt16LE(ptr + 8)
    const method = buf.readUInt16LE(ptr + 10)
    const csize = buf.readUInt32LE(ptr + 20)
    const usize = buf.readUInt32LE(ptr + 24)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const local = buf.readUInt32LE(ptr + 42)
    const rawName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1')
    ptr += 46 + nameLen + extraLen + commentLen
    if (rawName.endsWith('/')) continue
    const name = safeRelPath(rawName)
    if (!name || name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue
    if (flags & 1) throw new Error('Encrypted zips are not supported')
    total += usize
    if (total > MAX_UNZIPPED) throw new Error('That zip is too large for a skill')
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('The zip file is damaged')
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(start, start + csize)
    if (method === 0) out.set(name, Buffer.from(data))
    else if (method === 8) out.set(name, inflateRawSync(data, { maxOutputLength: Math.max(usize, 1) + 1024 }))
    else throw new Error(`Unsupported zip compression (method ${method})`)
  }
  return out
}

export function writeZip(files: Map<string, Buffer>): Buffer {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  const now = new Date()
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const packed = deflateRawSync(data)
    const store = packed.length >= data.length
    const body = store ? data : packed
    const crc = crc32(data)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(0x800, 6)
    head.writeUInt16LE(store ? 0 : 8, 8)
    head.writeUInt16LE(dosTime, 10)
    head.writeUInt16LE(dosDate, 12)
    head.writeUInt32LE(crc, 14)
    head.writeUInt32LE(body.length, 18)
    head.writeUInt32LE(data.length, 22)
    head.writeUInt16LE(nameBuf.length, 26)
    head.writeUInt16LE(0, 28)
    chunks.push(head, nameBuf, body)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x800, 8)
    cd.writeUInt16LE(store ? 0 : 8, 10)
    cd.writeUInt16LE(dosTime, 12)
    cd.writeUInt16LE(dosDate, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)
    offset += head.length + nameBuf.length + body.length
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(cdSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, ...central, end])
}
