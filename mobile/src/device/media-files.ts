// Pictures and sound for on-device models with a projector (LFM3-Omni, VL GGUFs): whatever a message points at — a
// data: URL, a file on this phone, or a PC path the PC's media server streams — becomes a file on the phone the native
// runtime can open. Kept in the app's cache (Android may clear it; a file is fetched again then).
import { Capacitor } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { isPhonePath } from '@mobile/offline/fsio'
import { mediaUrl } from '@mobile/bridge/media'

const DIR = 'stitch-media'
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/flac': 'flac' }
const made = new Map<string, Promise<string>>()

function hash(s: string): string {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

async function absolute(rel: string): Promise<string> {
  const { uri } = await Filesystem.getUri({ path: rel, directory: Directory.Cache })
  return decodeURIComponent(uri.replace(/^file:\/\//, ''))
}

async function exists(path: string): Promise<boolean> {
  try {
    await Filesystem.stat({ path })
    return true
  } catch {
    return false
  }
}

const localUrl = (path: string): string => `stitch://local/${encodeURI(path.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')}`

async function make(src: string): Promise<string> {
  const data = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.*)$/is.exec(src)
  if (data) {
    const rel = `${DIR}/${hash(src)}.${EXT[data[1].toLowerCase()] ?? 'bin'}`
    const path = await absolute(rel)
    if (!(await exists(path))) await Filesystem.writeFile({ path: rel, directory: Directory.Cache, data: data[2], recursive: true })
    return path
  }
  const plain = src.replace(/^file:\/\//, '')
  if (isPhonePath(plain)) return plain
  // A PC file (an asset's path, or a stitch:// URL): through the PC's media server.
  const ext = /\.([a-z0-9]{1,5})(?:$|\?)/i.exec(plain)?.[1]?.toLowerCase() ?? 'bin'
  const rel = `${DIR}/${hash(src)}.${ext}`
  const path = await absolute(rel)
  if (await exists(path)) return path
  const url = mediaUrl(src.startsWith('stitch://') || /^https?:/.test(src) ? src : localUrl(src))
  await Filesystem.downloadFile({ url, path: rel, directory: Directory.Cache, recursive: true })
  return path
}

/** A file on this phone for `src` (made once per app run; fetched again when the cache lost it). */
export async function phoneMediaFile(src: string): Promise<string> {
  if (!Capacitor.isNativePlatform()) throw new Error('Pictures and sound for phone models need the phone app.')
  let p = made.get(src)
  if (p) {
    const path = await p.catch(() => '')
    if (path && (await exists(path))) return path
  }
  p = make(src)
  made.set(src, p)
  p.catch(() => made.delete(src))
  return p
}

/** Writes a recording (PCM16 mono) as a WAV in the cache; returns its path. */
export async function phoneWav(pcm: Int16Array, rate: number, name = `rec-${Date.now()}`): Promise<string> {
  const bytes = new Uint8Array(44 + pcm.length * 2)
  const v = new DataView(bytes.buffer)
  const tag = (o: number, s: string): void => {
    for (let i = 0; i < 4; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  tag(0, 'RIFF')
  v.setUint32(4, 36 + pcm.length * 2, true)
  tag(8, 'WAVE')
  tag(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  tag(36, 'data')
  v.setUint32(40, pcm.length * 2, true)
  new Int16Array(bytes.buffer, 44).set(pcm)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  const rel = `${DIR}/${name}.wav`
  if (!Capacitor.isNativePlatform()) return rel
  await Filesystem.writeFile({ path: rel, directory: Directory.Cache, data: btoa(s), recursive: true })
  return absolute(rel)
}

/** Drops a recording made for one turn. */
export async function dropPhoneFile(path: string): Promise<void> {
  if (!Capacitor.isNativePlatform() || !path.includes(`/${DIR}/`)) return
  await Filesystem.deleteFile({ path }).catch(() => undefined)
}
