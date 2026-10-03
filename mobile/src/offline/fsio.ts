// Files for the offline copy (@capacitor/filesystem, Directory.Data on Android, Library on iOS — whose Documents
// folder the Files app shows — never Preferences for anything big).
// On the phone a file has an absolute path the WebView loads through `Capacitor.convertFileSrc`; the web
// build (IndexedDB) has no file URLs, so its files get blob URLs registered here.
import { Capacitor } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'

const native = Capacitor.isNativePlatform()
const ios = Capacitor.getPlatform() === 'ios'
const DIR = ios ? Directory.Library : Directory.Data

/** iOS moves the app's container (a new UUID in its path) on every reinstall / update; saved paths point at the old one. */
const IOS_CONTAINER = /^(\/private)?\/var\/mobile\/Containers\/Data\/Application\/[0-9A-Fa-f-]{36}/
let iosHome = ''
if (ios) {
  void Filesystem.getUri({ path: '', directory: Directory.Library })
    .then(({ uri }) => {
      const m = IOS_CONTAINER.exec(decodeURIComponent(uri.replace(/^file:\/\//, '')))
      if (m) iosHome = m[0]
    })
    .catch(() => {})
}

/** A saved phone path in the app's current container. */
export function rebase(path: string): string {
  if (!ios || !iosHome) return path
  return path.replace(IOS_CONTAINER, iosHome)
}

/** Web build: absolute pseudo paths (`/DATA/...`) → blob URLs. */
const blobs = new Map<string, string>()

export async function readJson<T>(rel: string): Promise<T | null> {
  try {
    const { data } = await Filesystem.readFile({ path: rel, directory: DIR, encoding: Encoding.UTF8 })
    const text = typeof data === 'string' ? data : await data.text()
    return text ? (JSON.parse(text) as T) : null
  } catch {
    return null
  }
}

/** Write JSON through a temp file, so a crash mid-write never leaves half a file. */
export async function writeJson(rel: string, value: unknown): Promise<void> {
  const text = JSON.stringify(value)
  const tmp = `${rel}.tmp`
  await Filesystem.writeFile({ path: tmp, directory: DIR, data: text, encoding: Encoding.UTF8, recursive: true })
  try {
    await Filesystem.rename({ from: tmp, to: rel, directory: DIR })
  } catch {
    // Some platforms refuse to rename over an existing file.
    await Filesystem.deleteFile({ path: rel, directory: DIR }).catch(() => undefined)
    await Filesystem.rename({ from: tmp, to: rel, directory: DIR })
  }
}

export async function removeFile(rel: string): Promise<void> {
  await Filesystem.deleteFile({ path: rel, directory: DIR }).catch(() => undefined)
}

export async function removeDir(rel: string): Promise<void> {
  await Filesystem.rmdir({ path: rel, directory: DIR, recursive: true }).catch(() => undefined)
}

export async function listFiles(rel: string): Promise<string[]> {
  try {
    const { files } = await Filesystem.readdir({ path: rel, directory: DIR })
    return files.filter((f) => f.type !== 'directory').map((f) => f.name)
  } catch {
    return []
  }
}

function toB64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

function fromB64(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', wav: 'audio/wav', mp3: 'audio/mpeg', mp4: 'video/mp4' }
const mimeOf = (path: string): string => MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'

/** Absolute path of a file in the app's data folder (what assets store as `path`). */
async function absolute(rel: string): Promise<string> {
  const { uri } = await Filesystem.getUri({ path: rel, directory: DIR })
  return native ? decodeURIComponent(uri.replace(/^file:\/\//, '')) : uri
}

/** Save bytes; returns the file's absolute path. */
export async function writeBytes(rel: string, bytes: Uint8Array): Promise<string> {
  if (native) {
    await Filesystem.writeFile({ path: rel, directory: DIR, data: toB64(bytes), recursive: true })
    return absolute(rel)
  }
  const blob = new Blob([bytes as BlobPart], { type: mimeOf(rel) })
  await Filesystem.writeFile({ path: rel, directory: DIR, data: blob, recursive: true })
  const path = await absolute(rel)
  const old = blobs.get(path)
  if (old) URL.revokeObjectURL(old)
  blobs.set(path, URL.createObjectURL(blob))
  return path
}

/** Web build: the relative path behind an absolute pseudo path. */
function webRel(path: string): string {
  return path.replace(/^\/DATA\//, '')
}

/** Read a local file (by absolute path) as bytes. */
export async function readBytes(path: string): Promise<Uint8Array> {
  if (native) {
    const res = await fetch(Capacitor.convertFileSrc(rebase(path)))
    if (!res.ok) throw new Error(`Couldn't read ${path}`)
    return new Uint8Array(await res.arrayBuffer())
  }
  const { data } = await Filesystem.readFile({ path: webRel(path), directory: DIR })
  if (typeof data === 'string') return fromB64(data)
  return new Uint8Array(await data.arrayBuffer())
}

export async function deleteByPath(path: string): Promise<void> {
  if (native) {
    await Filesystem.deleteFile({ path: rebase(path) }).catch(() => undefined)
    return
  }
  const url = blobs.get(path)
  if (url) URL.revokeObjectURL(url)
  blobs.delete(path)
  await Filesystem.deleteFile({ path: webRel(path), directory: DIR }).catch(() => undefined)
}

/** Is this an absolute path of a file on this phone (not a PC path)? */
export function isPhonePath(path: string): boolean {
  const p = path.replace(/\\/g, '/')
  return /^\/?(data|storage|sdcard)\//.test(p) || IOS_CONTAINER.test(p.startsWith('/') ? p : `/${p}`) || (!native && p.startsWith('/DATA/'))
}

/** A URL the WebView can load for a local file (sync); '' when the web build hasn't loaded it yet. */
export function localSrc(path: string): string {
  if (native) return Capacitor.convertFileSrc(rebase(path.startsWith('/') ? path : `/${path}`))
  return blobs.get(path.startsWith('/') ? path : `/${path}`) ?? ''
}

/** Web build: make blob URLs for files written in an earlier session. */
export async function preloadWeb(paths: string[]): Promise<void> {
  if (native) return
  await Promise.all(
    paths
      .filter((p) => p.startsWith('/DATA/') && !blobs.has(p))
      .map(async (p) => {
        try {
          const bytes = await readBytes(p)
          blobs.set(p, URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeOf(p) })))
        } catch {
          /* gone */
        }
      })
  )
}
