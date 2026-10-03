// Files between phone and PC: pick on the phone → upload to the PC; open PC files on the phone; download PC files
// (and the phone's own) into the phone's gallery / Music / Downloads.
import { Browser } from '@capacitor/browser'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import type { DownloadFile, DownloadResult } from '@shared/ipc'
import { isPhonePath, localSrc, rebase } from '@mobile/offline/fsio'
import { link, useLink } from './connection'
import { mediaUrl } from './media'

interface PickOpts {
  filters?: { name: string; extensions: string[] }[]
  multi?: boolean
}

/** Native side: android/app/src/main/java/com/stitch/mobile/media/StitchMediaPlugin.kt. */
interface StitchMediaPlugin {
  saveToDevice(opts: { url?: string; path?: string; name: string; mime?: string; id?: string }): Promise<{ uri: string; name: string; folder: string }>
  toJpeg(opts: { data: string; quality?: number }): Promise<{ path: string; width: number; height: number }>
  addListener(event: 'saveProgress', fn: (e: { id: string; loaded: number; total: number }) => void): Promise<PluginListenerHandle>
}
const StitchMedia = registerPlugin<StitchMediaPlugin>('StitchMedia')

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
  heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', m4v: 'video/mp4',
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg',
  json: 'application/json', txt: 'text/plain', md: 'text/markdown', js: 'text/javascript', mjs: 'text/javascript'
}

/** What an extension-less file is, from the type Android's chooser reported. */
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif',
  'image/heic': 'heic', 'image/heif': 'heic', 'image/heic-sequence': 'heic', 'image/heif-sequence': 'heic',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/3gpp': 'mp4',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'application/json': 'json', 'text/plain': 'txt'
}

function acceptFor(opts: PickOpts): string {
  const exts = (opts.filters ?? []).flatMap((f) => f.extensions)
  if (!exts.length || exts.includes('*')) return ''
  // Gallery photos may be HEIC/HEIF: they're picked too and become JPEGs before the upload (the PC can't read them).
  if (exts.some((e) => /^(png|jpe?g)$/i.test(e))) exts.push('heic', 'heif')
  const parts = new Set<string>()
  for (const e of exts) {
    parts.add(`.${e}`)
    const m = MIME_BY_EXT[e.toLowerCase()]
    if (m) parts.add(m)
  }
  return [...parts].join(',')
}

const extOf = (name: string): string => (/\.([a-z0-9]{1,6})$/i.exec(name)?.[1] ?? '').toLowerCase()

/** The type from the file's first bytes, for files the chooser gave without a name or type. */
async function sniff(file: Blob): Promise<string | undefined> {
  const b = new Uint8Array(await file.slice(0, 16).arrayBuffer())
  const s = (at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n))
  if (b[0] === 0x89 && s(1, 3) === 'PNG') return 'png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (s(0, 4) === 'GIF8') return 'gif'
  if (s(0, 4) === 'RIFF') return s(8, 4) === 'WEBP' ? 'webp' : s(8, 4) === 'WAVE' ? 'wav' : undefined
  if (s(4, 4) === 'ftyp') {
    const brand = s(8, 4)
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return 'heic'
    if (/^avi[fs]$/.test(brand)) return 'avif'
    if (brand.startsWith('M4A')) return 'm4a'
    return brand === 'qt  ' ? 'mov' : 'mp4'
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm'
  if (s(0, 4) === 'fLaC') return 'flac'
  if (s(0, 4) === 'OggS') return 'ogg'
  if (s(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'mp3'
  return undefined
}

function stamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function blobBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error ?? new Error("Couldn't read that file"))
    r.readAsDataURL(blob)
  })
}

/** HEIC/HEIF → JPEG (the PC imports neither): Android decodes it natively; the web build tries the browser. */
async function heicToJpeg(file: Blob, name: string): Promise<{ blob: Blob; name: string }> {
  const jpgName = `${name.replace(/\.[^.]+$/, '') || `Photo ${stamp()}`}.jpg`
  try {
    if (Capacitor.isNativePlatform()) {
      const { path } = await StitchMedia.toJpeg({ data: await blobBase64(file) })
      const res = await fetch(Capacitor.convertFileSrc(path))
      if (!res.ok) throw new Error(`(${res.status})`)
      return { blob: await res.blob(), name: jpgName }
    }
    const bmp = await createImageBitmap(file)
    const canvas = new OffscreenCanvas(bmp.width, bmp.height)
    canvas.getContext('2d')!.drawImage(bmp, 0, 0)
    return { blob: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 }), name: jpgName }
  } catch (err) {
    const why = err instanceof Error ? err.message.replace(/[.\s]+$/, '') : ''
    throw new Error(`${name} is a HEIC picture this phone couldn't turn into a JPEG${why ? ` — ${why}` : ''}.`)
  }
}

/**
 * What to send for a picked file. Android's chooser can hand over files without a name or extension (some gallery
 * and cloud providers, camera shots) — the PC imports by extension, so one is added from the reported type or the
 * file's first bytes; HEIC/HEIF photos become JPEGs.
 */
export async function prepareUpload(file: File): Promise<{ blob: Blob; name: string }> {
  let name = (file.name ?? '').replace(/[\\/]/g, '_').trim()
  let ext = extOf(name)
  const type = (file.type ?? '').toLowerCase()
  if (!ext || (!MIME_BY_EXT[ext] && /^(image|video|audio)\//.test(type))) {
    const guess = EXT_BY_MIME[type] ?? (await sniff(file).catch(() => undefined))
    if (guess) {
      const kind = MIME_BY_EXT[guess]?.split('/')[0]
      name = `${name || `${kind === 'image' ? 'Photo' : kind === 'video' ? 'Video' : kind === 'audio' ? 'Audio' : 'File'} ${stamp()}`}.${guess}`
      ext = guess
    }
  }
  if (!name) name = `File ${stamp()}`
  if (ext === 'heic' || ext === 'heif' || /^image\/hei[cf]/.test(type)) return heicToJpeg(file, name)
  return { blob: file, name }
}

/** The phone's own file chooser (gallery, camera, Files, Drive …). */
export function pickPhoneFiles(opts: PickOpts): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = !!opts.multi
    const accept = acceptFor(opts)
    if (accept) input.accept = accept
    input.style.display = 'none'
    let settled = false
    const done = (files: File[]): void => {
      if (settled) return
      settled = true
      input.remove()
      resolve(files)
    }
    input.addEventListener('change', () => done([...(input.files ?? [])]))
    input.addEventListener('cancel', () => done([]))
    document.body.appendChild(input)
    input.click()
  })
}

/** Send a phone file to the PC; returns its path there. */
export async function uploadToPc(file: Blob, name: string, onProgress?: (p: number) => void): Promise<string> {
  const token = useLink.getState().pairing?.token
  const base = link.baseUrl()
  if (!token || !base) throw new Error("Can't reach your PC right now")
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${base}/api/upload?name=${encodeURIComponent(name)}`)
    xhr.setRequestHeader('x-stitch-token', token)
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText) as { path?: string; error?: string }
        if (xhr.status === 200 && data.path) resolve(data.path)
        else reject(new Error(data.error ?? `Upload failed (${xhr.status})`))
      } catch {
        reject(new Error(`Upload failed (${xhr.status})`))
      }
    }
    xhr.onerror = () => reject(new Error('Upload failed — is the PC still reachable?'))
    xhr.send(file)
  })
}

function localUrl(path: string): string {
  const p = path.replace(/\\/g, '/')
  return `stitch://local/${encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
}

const baseName = (p: string): string => p.split(/[\\/]/).pop() ?? 'file'

/**
 * Open a file that lives on the PC: download it to the phone's cache and hand it to the share
 * sheet (save to gallery, send, open with …). Very large files stream in the browser instead.
 */
export async function openPcFile(path: string): Promise<void> {
  const url = mediaUrl(localUrl(path))
  if (!Capacitor.isNativePlatform()) {
    window.open(url, '_blank')
    return
  }
  let size = 0
  try {
    const head = await fetch(url, { method: 'HEAD' })
    size = Number(head.headers.get('content-length') ?? 0)
  } catch {
    /* unknown */
  }
  if (size > 150 * 1024 ** 2) {
    await Browser.open({ url })
    return
  }
  const name = baseName(path)
  const dest = `shared/${Date.now()}-${name}`
  const res = await Filesystem.downloadFile({ url, path: dest, directory: Directory.Cache, recursive: true })
  const uri = res.path ? (res.path.startsWith('file:') ? res.path : `file://${res.path}`) : (await Filesystem.getUri({ path: dest, directory: Directory.Cache })).uri
  await Share.share({ title: name, files: [uri] })
}

// ─── Download onto the phone ─────────────────────────────────────────────────

/** "name.ext" from a file to download: the asset's name (made safe), the path's extension. */
export function downloadName(f: DownloadFile): string {
  const ext = /\.[a-z0-9]{1,6}$/i.exec(f.path)?.[0] ?? ''
  const own = baseName(f.path)
  const stem = (f.name?.trim() || (ext ? own.slice(0, own.length - ext.length) : own))
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/, '') || 'Stitch'
  return ext && stem.toLowerCase().endsWith(ext.toLowerCase()) ? stem : stem + ext
}

let progressSub: Promise<PluginListenerHandle> | null = null
const progressFns = new Map<string, (p: number) => void>()

/** One file into the phone's shared storage; returns the folder it went to ("Pictures/Stitch"). */
async function saveOne(f: DownloadFile, name: string, onProgress?: (p: number) => void): Promise<string> {
  const mime = MIME_BY_EXT[extOf(name)] ?? 'application/octet-stream'
  const local = isPhonePath(f.path)
  if (!local && !link.ready) throw new Error('Your PC is away — download it once it’s back.')
  const url = local ? '' : mediaUrl(localUrl(f.path))
  if (!local && !url.startsWith('http')) throw new Error("Can't reach your PC right now")
  if (Capacitor.isNativePlatform()) {
    const id = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    if (onProgress) {
      progressSub ??= StitchMedia.addListener('saveProgress', (e) => progressFns.get(e.id)?.(e.total > 0 ? e.loaded / e.total : 0))
      await progressSub
      progressFns.set(id, onProgress)
    }
    try {
      const r = await StitchMedia.saveToDevice({ ...(local ? { path: rebase(f.path) } : { url }), name, mime, id })
      return r.folder
    } finally {
      progressFns.delete(id)
    }
  }
  // The web build (dev): the browser's own download.
  const res = await fetch(local ? localSrc(f.path) : url)
  if (!res.ok) throw new Error(`The download failed (${res.status})`)
  const href = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = href
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(href), 60_000)
  return 'Downloads'
}

/**
 * "Download" on the phone: copies of PC files (over the authenticated media URL) or the phone's own files in its
 * shared storage — Pictures/Stitch, Movies/Stitch, Music/Stitch or Download/Stitch by type — never on the PC.
 */
export async function saveToPhone(
  files: DownloadFile[],
  /** Wraps each file's save (the shell's progress pill). */
  track: (name: string, run: (progress: (p: number) => void) => Promise<string>) => Promise<string> = (_name, run) => run(() => {})
): Promise<DownloadResult> {
  const failed: DownloadResult['failed'] = []
  const folders = new Set<string>()
  let saved = 0
  for (const f of files) {
    const name = downloadName(f)
    try {
      folders.add(await track(name, (progress) => saveOne(f, name, progress)))
      saved++
    } catch (err) {
      failed.push({ name, error: err instanceof Error ? err.message : String(err) })
    }
  }
  const list = [...folders]
  const where = !Capacitor.isNativePlatform()
    ? 'Your browser’s downloads'
    : Capacitor.getPlatform() === 'ios'
      ? `${list.map((d) => d.replace(/\//g, ' › ')).join(' and ')} on this iPhone`
      : list.length === 1
      ? `${list[0].replace(/\//g, ' › ')} on this phone`
      : list.length
        ? `${list.map((d) => d.split('/')[0]).join(', ')} › Stitch on this phone`
        : ''
  return { saved, failed, where }
}

export async function openExternal(url: string): Promise<void> {
  if (Capacitor.isNativePlatform()) await Browser.open({ url })
  else window.open(url, '_blank', 'noopener')
}
