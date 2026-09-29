// Saving audio out of Stitch: `music:convert` (a library asset → mp3 320k / wav / flac at a chosen path, with
// title, artist, lyrics and cover art where the format has room) and `music:writeFile` (bytes the renderer
// rendered — the DAW's mixdown — written as is or converted by the destination's extension).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { nanoid } from 'nanoid'
import type { Song } from '@shared/music'
import type { ID } from '@shared/types'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { ffmpeg, needFfmpeg } from './ffmpeg'

export type AudioFormat = 'mp3' | 'wav' | 'flac'

const ENCODE: Record<string, string[]> = {
  mp3: ['-c:a', 'libmp3lame', '-b:a', '320k', '-id3v2_version', '3', '-f', 'mp3'],
  wav: ['-c:a', 'pcm_s16le', '-f', 'wav'],
  flac: ['-c:a', 'flac', '-f', 'flac'],
  ogg: ['-c:a', 'libvorbis', '-q:a', '7', '-f', 'ogg'],
  opus: ['-c:a', 'libopus', '-b:a', '192k', '-f', 'opus'],
  m4a: ['-c:a', 'aac', '-b:a', '256k', '-f', 'ipod'],
  aac: ['-c:a', 'aac', '-b:a', '256k', '-f', 'adts']
}

/** The song (or stem song) whose audio this asset is. */
function songOf(assetId: ID): Song | undefined {
  const songs = db('songs').list()
  return songs.find((s) => s.assetId === assetId && !s.trashedAt) ?? songs.find((s) => s.assetId === assetId)
}

const cleanLyrics = (s: Song | undefined): string | undefined => {
  const l = s?.lyrics?.trim()
  if (!l || s?.instrumental || /^\[?instrumental\]?$/i.test(l)) return undefined
  return l
}

// ─── ID3 USLT ────────────────────────────────────────────────────────────────
// ffmpeg writes a `lyrics` tag as TXXX, which players don't show as lyrics; the real frame is added here.

function syncsafe(n: number): Buffer {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f])
}

function unsyncsafe(b: Buffer, at: number): number {
  return ((b[at] & 0x7f) << 21) | ((b[at + 1] & 0x7f) << 14) | ((b[at + 2] & 0x7f) << 7) | (b[at + 3] & 0x7f)
}

/** Insert an ID3v2.3/2.4 USLT (unsynchronised lyrics) frame into an MP3's tag. */
export function addId3Lyrics(file: Buffer, lyrics: string, lang = 'eng'): Buffer {
  if (file.length < 10 || file.toString('latin1', 0, 3) !== 'ID3') return file
  const major = file[3]
  const flags = file[5]
  if ((major !== 3 && major !== 4) || flags & 0x80) return file // unsynchronised tags: leave alone
  const size = unsyncsafe(file, 6)
  const bom = Buffer.from([0xff, 0xfe])
  const body = Buffer.concat([
    Buffer.from([1]), // UTF-16 with BOM
    Buffer.from(lang.padEnd(3, ' ').slice(0, 3), 'latin1'),
    bom,
    Buffer.from([0, 0]), // empty content descriptor
    bom,
    Buffer.from(lyrics.replace(/\r\n?/g, '\n'), 'utf16le')
  ])
  const head = Buffer.alloc(10)
  head.write('USLT', 0, 'latin1')
  if (major === 4) syncsafe(body.length).copy(head, 4)
  else head.writeUInt32BE(body.length, 4)
  const frame = Buffer.concat([head, body])
  const tagHeader = Buffer.from(file.subarray(0, 10))
  syncsafe(size + frame.length).copy(tagHeader, 6)
  return Buffer.concat([tagHeader, frame, file.subarray(10)])
}

// ─── Convert ─────────────────────────────────────────────────────────────────

export async function convertAsset(assetId: ID, format: AudioFormat, dest: string): Promise<void> {
  const asset = db('assets').get(assetId)
  if (!asset || !existsSync(asset.path)) throw new Error('That audio file is gone')
  if (!ENCODE[format] || !['mp3', 'wav', 'flac'].includes(format)) throw new Error(`Can't save as ${format}`)
  const ff = await needFfmpeg()
  const song = songOf(assetId)
  const title = song?.title || asset.name
  const artist = getSettings().userName?.trim()
  const lyrics = cleanLyrics(song)
  const cover = song?.coverAssetId ? db('assets').get(song.coverAssetId) : null
  const withCover = format !== 'wav' && !!cover && cover.kind === 'image' && existsSync(cover.path)

  const args = ['-i', asset.path]
  if (withCover) args.push('-i', cover.path)
  args.push('-map', '0:a:0')
  if (withCover) {
    // One frame via trim (an animated cover would add more); `-frames:v 1` would cut the audio short in ffmpeg 9.
    args.push('-map', '1:v:0', '-c:v', 'mjpeg', '-q:v', '3', '-vf', "trim=end_frame=1,scale='min(1000,iw)':-2,format=yuvj420p", '-disposition:v:0', 'attached_pic')
    args.push('-metadata:s:v:0', 'title=Album cover', '-metadata:s:v:0', 'comment=Cover (front)')
  }
  args.push('-map_metadata', '-1', '-metadata', `title=${title}`)
  if (artist) args.push('-metadata', `artist=${artist}`)
  if (song?.style) args.push('-metadata', `comment=${song.style.slice(0, 400)}`)
  if (song?.bpm) args.push('-metadata', `TBPM=${Math.round(song.bpm)}`)
  if (lyrics && format === 'flac') args.push('-metadata', `LYRICS=${lyrics}`)
  args.push('-metadata', 'encoded_by=Stitch')
  args.push(...ENCODE[format])

  mkdirSync(dirname(dest), { recursive: true })
  const part = `${dest}.${nanoid(6)}.part`
  try {
    await ffmpeg(ff, [...args, part])
    if (lyrics && format === 'mp3') writeFileSync(part, addId3Lyrics(readFileSync(part), lyrics))
    rmSync(dest, { force: true })
    renameSync(part, dest)
  } catch (err) {
    rmSync(part, { force: true })
    throw err
  }
}

// ─── Rendered bytes → file ───────────────────────────────────────────────────

const MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  wav: (b) => b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WAVE',
  flac: (b) => b.length > 4 && String.fromCharCode(...b.subarray(0, 4)) === 'fLaC',
  mp3: (b) => b.length > 3 && (String.fromCharCode(...b.subarray(0, 3)) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0))
}

export async function writeRendered(dest: string, bytes: Uint8Array): Promise<void> {
  if (!dest) throw new Error('Pick where to save it')
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ext = extname(dest).slice(1).toLowerCase()
  mkdirSync(dirname(dest), { recursive: true })
  // Already in the destination's format (or not audio we convert): written as is.
  if (!ENCODE[ext] || ext === 'wav' || MAGIC[ext]?.(data)) {
    writeFileSync(dest, data)
    return
  }
  const ff = await needFfmpeg()
  const tmp = join(tmpdir(), `stitch-render-${nanoid(8)}.bin`)
  const part = `${dest}.${nanoid(6)}.part`
  try {
    writeFileSync(tmp, data)
    await ffmpeg(ff, ['-i', tmp, '-map', '0:a:0', '-map_metadata', '-1', '-metadata', 'encoded_by=Stitch', ...ENCODE[ext], part])
    rmSync(dest, { force: true })
    renameSync(part, dest)
  } catch (err) {
    rmSync(part, { force: true })
    throw err
  } finally {
    rmSync(tmp, { force: true })
  }
}
