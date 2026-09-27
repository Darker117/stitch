// stitch:// URLs (used throughout the desktop renderer) → the PC's media server, or phone files. While the PC
// is away, pictures come from the offline copy's cache (`offline/media-cache.ts`).
import { Capacitor } from '@capacitor/core'
import { isPhonePath, localSrc } from '@mobile/offline/fsio'
import { cachedUrl } from '@mobile/offline/media-cache'
import { link, useLink } from './connection'

/** Phone-local files are written as `phone-file://<absolute path>` by on-device engines. */
export const PHONE_FILE = 'phone-file://'

function decode(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return decodeURI(s)
  }
}

export function mediaUrl(url: string, opts?: { thumb?: number }): string {
  if (url.startsWith(PHONE_FILE)) return Capacitor.convertFileSrc(url.slice(PHONE_FILE.length))
  if (!url.startsWith('stitch://')) return url
  const local = url.startsWith('stitch://local/') ? url.slice('stitch://local/'.length).replace(/^\/+/, '') : null
  if (local !== null) {
    const path = decode(local)
    // Files made on the phone (not on the PC yet): Android absolute paths, or the web build's own files.
    if (isPhonePath(`/${path}`)) return localSrc(`/${path}`)
    // PC away: the offline copy's picture, if it has one.
    if (!link.ready) {
      const cached = cachedUrl(path)
      if (cached) return cached
    }
  }
  const base = link.baseUrl()
  const key = useLink.getState().pairing?.mediaKey ?? ''
  if (!base) return ''
  if (local !== null) {
    return opts?.thumb ? `${base}/api/t/${key}/${Math.round(opts.thumb * Math.min(2, window.devicePixelRatio || 1))}/${local}` : `${base}/api/f/${key}/${local}`
  }
  const m = /^stitch:\/\/wp-([^/]+)\/(.*)$/.exec(url)
  if (m) return `${base}/api/wp/${key}/${encodeURIComponent(m[1])}/${m[2]}`
  return url
}
