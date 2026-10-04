// Free radio's sources (`@shared/webradio`): Audius — free, artist-uploaded tracks with a public API (no key; we
// identify as app_name=Stitch) — and Radio Browser, the free community directory of live internet radio. Only https
// streams are offered (the page plays them directly). Downloads only for tracks whose artist allows them (not gated),
// saved into the library; WAV / AIFF originals are stored as FLAC.
import { app } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { Asset, ID } from '@shared/types'
import type { LiveQuery, LiveStation, WebTrack, WebTrackQuery } from '@shared/webradio'
import { handle } from '../ipc'
import { registerAsset, saveBytes } from './assets'
import { getSettings } from '../settings'
import { ffmpeg, needFfmpeg } from './music/ffmpeg'

const APP = 'Stitch'
const ua = (): string => `Stitch/${app.getVersion()} (desktop studio; free radio)`

async function getJson<T>(url: string, ms = 15000): Promise<T> {
  const res = await fetch(url, { headers: { 'User-Agent': ua(), Accept: 'application/json' }, signal: AbortSignal.timeout(ms) })
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`)
  return (await res.json()) as T
}

// ─── Audius ──────────────────────────────────────────────────────────────────

let audiusHost: { url: string; at: number } | undefined

/** The API host Audius hands out (cached 30 min), else its main one. */
/** Dev builds only: another Audius API (a local mock for tests). */
const devAudius = (): string | undefined => (!app.isPackaged ? process.env.STITCH_AUDIUS_API?.replace(/\/$/, '') : undefined)

async function audius(): Promise<string> {
  const dev = devAudius()
  if (dev) return dev
  if (audiusHost && Date.now() - audiusHost.at < 30 * 60_000) return audiusHost.url
  try {
    const j = await getJson<{ data?: string[] }>('https://api.audius.co', 8000)
    const pick = (j.data ?? []).filter((u) => /^https:\/\//.test(u))
    audiusHost = { url: (pick[Math.floor(Math.random() * pick.length)] ?? 'https://api.audius.co').replace(/\/$/, ''), at: Date.now() }
  } catch {
    audiusHost = { url: 'https://api.audius.co', at: Date.now() - 25 * 60_000 }
  }
  return audiusHost.url
}

interface AudiusTrack {
  id: string
  title: string
  genre?: string
  mood?: string
  tags?: string | null
  duration?: number
  bpm?: number | null
  musical_key?: string | null
  permalink?: string
  artwork?: Record<string, string> | null
  user?: { id: string; name: string; handle?: string }
  is_downloadable?: boolean
  is_download_gated?: boolean
  is_stream_gated?: boolean
  is_streamable?: boolean
  is_available?: boolean
  is_delete?: boolean
  license?: string | null
  play_count?: number
  favorite_count?: number
}

function track(host: string, t: AudiusTrack): WebTrack | undefined {
  if (!t?.id || t.is_delete || t.is_available === false || t.is_streamable === false || t.is_stream_gated) return undefined
  const art = t.artwork?.['480x480'] ?? t.artwork?.['1000x1000'] ?? t.artwork?.['150x150']
  return {
    source: 'audius',
    id: t.id,
    title: (t.title ?? '').trim() || 'Untitled',
    artist: t.user?.name?.trim() || t.user?.handle || 'Unknown artist',
    artistId: t.user?.id,
    stream: `${host}/v1/tracks/${encodeURIComponent(t.id)}/stream?app_name=${APP}`,
    artwork: art && art.startsWith('https://') ? art : undefined,
    url: t.permalink ? `https://audius.co${t.permalink}` : undefined,
    genre: t.genre || undefined,
    mood: t.mood || undefined,
    tags: (t.tags ?? '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 12),
    duration: t.duration,
    bpm: t.bpm ?? undefined,
    key: t.musical_key ?? undefined,
    downloadable: !!t.is_downloadable && !t.is_download_gated,
    license: t.license ?? undefined,
    plays: t.play_count,
    favorites: t.favorite_count
  }
}

export async function webTracks(q: WebTrackQuery): Promise<WebTrack[]> {
  const host = await audius()
  const limit = Math.max(1, Math.min(100, Math.round(q.limit ?? 40)))
  const offset = Math.max(0, Math.round(q.offset ?? 0))
  const p = new URLSearchParams({ app_name: APP, limit: String(limit), offset: String(offset) })
  const feed = q.feed ?? (q.artistId ? 'artist' : q.query ? 'search' : 'trending')
  let path: string
  if (feed === 'artist' && q.artistId) {
    path = `/v1/users/${encodeURIComponent(q.artistId)}/tracks`
    p.set('sort', 'plays')
  } else if (feed === 'search') {
    path = '/v1/tracks/search'
    p.set('query', q.query?.trim() || q.genre || 'music')
    p.set('sort_method', 'popular')
    if (q.genre) p.set('genre', q.genre)
  } else if (feed === 'underground') {
    path = '/v1/tracks/trending/underground'
  } else {
    path = '/v1/tracks/trending'
    if (q.genre) p.set('genre', q.genre)
    p.set('time', q.time ?? 'week')
  }
  const j = await getJson<{ data?: AudiusTrack[] }>(`${host}${path}?${p}`)
  const out = (j.data ?? []).map((t) => track(host, t)).filter((t): t is WebTrack => !!t)
  return q.downloadable ? out.filter((t) => t.downloadable) : out
}

const AUDIO_EXT = /\.(mp3|wav|flac|m4a|aac|ogg|opus|aiff?)$/i

/** Download a track the artist allows into the library (WAV / AIFF stored as FLAC). */
export async function downloadWebTrack(id: string, meta: { songId?: ID } = {}): Promise<Asset> {
  const host = await audius()
  const j = await getJson<{ data?: AudiusTrack }>(`${host}/v1/tracks/${encodeURIComponent(id)}?app_name=${APP}`)
  const t = j.data ? track(host, j.data) : undefined
  if (!t) throw new Error('That track isn’t available any more.')
  if (!t.downloadable) throw new Error(`${t.artist} hasn’t allowed downloads of “${t.title}” — it can still be streamed.`)
  const res = await fetch(`${host}/v1/tracks/${encodeURIComponent(id)}/download?app_name=${APP}`, { headers: { 'User-Agent': ua() }, signal: AbortSignal.timeout(10 * 60_000) })
  if (!res.ok) throw new Error(`The download failed (${res.status}).`)
  if (!res.url.startsWith('https://') && !devAudius()) throw new Error('The download didn’t come over https.')
  const size = Number(res.headers.get('content-length') ?? 0)
  if (size > 700 * 1024 ** 2) throw new Error('That file is too big to download (over 700 MB).')
  const type = res.headers.get('content-type') ?? ''
  if (type && !/audio|octet-stream|binary/i.test(type)) throw new Error(`The download wasn’t audio (${type}).`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  const named = new URL(res.url).searchParams.get('filename') ?? /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? ''
  let ext = (AUDIO_EXT.exec(decodeURIComponent(named))?.[0] ?? (/wav/i.test(type) ? '.wav' : /flac/i.test(type) ? '.flac' : '.mp3')).toLowerCase()
  let data: Uint8Array = bytes
  if (ext === '.wav' || ext === '.aif' || ext === '.aiff') {
    const dir = mkdtempSync(join(tmpdir(), 'stitch-radio-'))
    try {
      const ff = await needFfmpeg()
      const src = join(dir, `in${ext}`)
      const out = join(dir, 'out.flac')
      writeFileSync(src, bytes)
      await ffmpeg(ff, ['-i', src, '-map', '0:a:0', '-c:a', 'flac', out])
      data = readFileSync(out)
      ext = '.flac'
    } catch (err) {
      console.warn('[radio] kept the original file:', err instanceof Error ? err.message : err)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const assetMeta = {
    name: `${t.artist} - ${t.title}`,
    source: 'imported' as const,
    ...(meta.songId ? { origin: { type: 'music' as const, id: meta.songId } } : {}),
    params: { web: { source: t.source, id: t.id, url: t.url, artist: t.artist, license: t.license } }
  }
  // The folder the user picked for downloads (Radio → Downloads go to…): the file is saved there under its name,
  // never over another one, and the library points at it; otherwise it goes into the library folder.
  const dir = getSettings().radio?.downloadDir?.trim()
  if (dir && isAbsolute(dir)) {
    mkdirSync(dir, { recursive: true })
    const base = `${t.artist} - ${t.title}`.replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Track'
    let path = join(dir, `${base}${ext}`)
    for (let i = 2; existsSync(path); i++) path = join(dir, `${base} (${i})${ext}`)
    writeFileSync(path, data)
    return registerAsset(nanoid(12), path, 'audio', assetMeta)
  }
  return saveBytes(data, 'audio', ext, assetMeta)
}

// ─── Radio Browser (live stations) ───────────────────────────────────────────

const RB_HOSTS = ['de1', 'de2', 'fi1', 'nl1'].map((h) => `https://${h}.api.radio-browser.info`)
let rbHost = RB_HOSTS[0]

async function radioBrowser<T>(path: string): Promise<T> {
  let last: unknown
  for (const h of [rbHost, ...RB_HOSTS.filter((x) => x !== rbHost)]) {
    try {
      const out = await getJson<T>(`${h}${path}`, 10000)
      rbHost = h
      return out
    } catch (err) {
      last = err
    }
  }
  throw last instanceof Error ? last : new Error('Radio Browser didn’t answer.')
}

interface RbStation {
  stationuuid: string
  name: string
  url_resolved?: string
  url?: string
  favicon?: string
  homepage?: string
  tags?: string
  country?: string
  codec?: string
  bitrate?: number
  votes?: number
  lastcheckok?: number
  hls?: number
}

export async function liveStations(q: LiveQuery): Promise<LiveStation[]> {
  const p = new URLSearchParams({ is_https: 'true', hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: String(Math.max(1, Math.min(100, q.limit ?? 40))), offset: String(Math.max(0, q.offset ?? 0)) })
  if (q.tag) p.set('tag', q.tag)
  if (q.name) p.set('name', q.name)
  const list = await radioBrowser<RbStation[]>(`/json/stations/search?${p}`)
  const seen = new Set<string>()
  const out: LiveStation[] = []
  for (const s of list) {
    const stream = s.url_resolved || s.url || ''
    const name = (s.name ?? '').replace(/\s+/g, ' ').trim()
    // https only (the page plays it directly), no HLS playlists, one per name.
    if (!stream.startsWith('https://') || s.hls || s.lastcheckok === 0 || !name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    out.push({
      source: 'radio-browser',
      id: s.stationuuid,
      name: name.length > 80 ? `${name.slice(0, 80)}…` : name,
      stream,
      favicon: s.favicon?.startsWith('https://') ? s.favicon : undefined,
      homepage: s.homepage || undefined,
      tags: (s.tags ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 8),
      country: s.country || undefined,
      codec: s.codec || undefined,
      bitrate: s.bitrate || undefined,
      votes: s.votes
    })
  }
  return out
}

/** Radio Browser counts a listen when an app asks for the station's address (they ask apps to). */
async function liveClick(id: string): Promise<void> {
  await radioBrowser(`/json/url/${encodeURIComponent(id)}`).catch(() => {})
}

export function registerWebRadio(): void {
  handle('radio:tracks', (q) => webTracks(q ?? {}))
  handle('radio:download', (id, meta) => downloadWebTrack(id, meta ?? {}))
  handle('radio:live', (q) => liveStations(q ?? {}))
  handle('radio:liveClick', (id) => liveClick(id))
}
