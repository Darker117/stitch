// Song videos for sharing (`music:video`): a 1080×1920 MP4 — the cover art (or a gradient in the theme's
// colours) over a blurred backdrop, the title, a moving waveform, a progress bar with the time, and "stitch".
// Two ffmpeg passes: one still frame with everything that doesn't move (BMP: cheap to re-read every frame),
// then the animated layers over it with the song as the audio track.
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nanoid } from 'nanoid'
import type { Asset, ID } from '@shared/types'
import { hexToRgb } from '@shared/theme'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { newAssetPath, registerAsset } from '../assets'
import { audioInfo, ffmpeg, fv, needFfmpeg, num, pickFont } from './ffmpeg'

const W = 1080
const H = 1920
const ART = 820
const ART_Y = 300
const WAVE_W = 900
const WAVE_H = 200
const WAVE_Y = 1400
const BAR_Y = 1650
const FPS = 30

function hex(c: string | undefined, fallback: string): string {
  return /^#[0-9a-f]{6}$/i.test(c ?? '') ? c! : fallback
}

const ffColor = (c: string, alpha = 1): string => `0x${c.slice(1)}${alpha < 1 ? `@${num(alpha)}` : ''}`

function clock(s: number): string {
  const t = Math.max(0, Math.round(s))
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`
}

/** Title trimmed to what fits on one line at a readable size. */
function fitTitle(title: string): { text: string; size: number } {
  const t = title.replace(/\s+/g, ' ').trim() || 'Untitled'
  const max = 42
  const text = t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
  const size = Math.max(44, Math.min(84, Math.floor((W - 140) / (0.56 * text.length))))
  return { text, size }
}

/** Rounded-corner alpha for a square of `size` with radius `r` (geq expression). */
function roundedAlpha(size: number, r: number): string {
  const c = size / 2
  const dx = `max(abs(X-${c}+0.5)-${c - r},0)`
  const dy = `max(abs(Y-${c}+0.5)-${c - r},0)`
  return `if(lte(hypot(${dx},${dy}),${r}),255,0)`
}

export async function songVideo(songId: ID): Promise<Asset> {
  const song = db('songs').get(songId)
  if (!song) throw new Error('That song is gone')
  const audio = song.assetId ? db('assets').get(song.assetId) : null
  if (!audio || !existsSync(audio.path)) throw new Error('This song has no audio yet')
  const ff = await needFfmpeg()
  const info = await audioInfo(audio.path)
  const dur = info.duration || audio.duration || 0
  if (!(dur > 0)) throw new Error('This song has no length')
  const cover = song.coverAssetId ? db('assets').get(song.coverAssetId) : null
  const art = cover && cover.kind === 'image' && existsSync(cover.path) ? cover.path : null
  const theme = getSettings().theme
  const accent = hex(theme?.accent, '#f08a6c')
  const accent2 = hex(theme?.accent2, '#8c84e6')
  const tint = hex(theme?.tint, '#1b1830')
  const font = pickFont(true)
  const fontLight = pickFont(false) ?? font
  const fontOpt = (f: string | undefined): string => (f ? `fontfile=${fv(f)}` : 'font=Sans')

  const work = join(tmpdir(), `stitch-songvideo-${nanoid(8)}`).replace(/\\/g, '/')
  mkdirSync(work, { recursive: true })
  const { id, path } = newAssetPath('video', '.mp4', `${song.title || 'song'} video`)
  try {
    // ── Pass 1: the still frame ──
    const { text: title, size: titleSize } = fitTitle(song.title || audio.name)
    const titleFile = `${work}/title.txt`
    const byFile = `${work}/by.txt`
    const brandFile = `${work}/brand.txt`
    const totalFile = `${work}/total.txt`
    writeFileSync(titleFile, title, 'utf8')
    const by = getSettings().userName?.trim()
    writeFileSync(byFile, by || (song.style ? song.style.split(/[,.]/)[0].trim().slice(0, 48) : ''), 'utf8')
    writeFileSync(brandFile, 'stitch', 'utf8')
    writeFileSync(totalFile, clock(dur), 'utf8')

    const inputs: string[] = []
    const chains: string[] = []
    const a = hexToRgb(accent2)
    const b = hexToRgb(tint)
    const c = hexToRgb(accent)
    // A three-stop vertical gradient (accent2 → tint → accent), used as the backdrop without cover art and
    // as the placeholder art itself.
    const grad = (w: number, h: number): string => {
      const mix = (k: 'r' | 'g' | 'b'): string =>
        `if(lt(Y/${h},0.55),${a[k]}+(${b[k]}-${a[k]})*(Y/${h})/0.55,${b[k]}+(${c[k]}-${b[k]})*(Y/${h}-0.55)/0.45)`
      return `color=c=black:s=${w}x${h}:d=1,format=rgb24,geq=r='${mix('r')}':g='${mix('g')}':b='${mix('b')}'`
    }
    if (art) {
      inputs.push('-i', art)
      chains.push('[0:v]format=rgb24,split=2[c1][c2]')
      chains.push(`[c1]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},gblur=sigma=60,eq=brightness=-0.18:saturation=1.15,format=rgb24[bg0]`)
      chains.push(`[c2]scale=${ART}:${ART}:force_original_aspect_ratio=increase,crop=${ART}:${ART},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${roundedAlpha(ART, 44)}'[art]`)
    } else {
      chains.push(`${grad(W, H)},gblur=sigma=4,eq=brightness=-0.08[bg0]`)
      chains.push(`${grad(ART, ART)},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${roundedAlpha(ART, 44)}'[art]`)
    }
    // Darken towards the bottom so the text reads on any cover.
    chains.push(`color=c=black:s=${W}x${H}:d=1,format=rgba,geq=r=0:g=0:b=0:a='min(200,max(0,(Y-${H * 0.45})/${H * 0.55}*230))'[shade]`)
    chains.push(`color=c=black:s=${ART}x${ART}:d=1,format=rgba,geq=r=0:g=0:b=0:a='${roundedAlpha(ART, 44)}*0.55',pad=${ART + 160}:${ART + 160}:80:80:color=black@0,gblur=sigma=28[shadow]`)
    const artX = (W - ART) / 2
    chains.push(`[bg0][shade]overlay=0:0[bg1]`)
    chains.push(`[bg1][shadow]overlay=${artX - 80}:${ART_Y - 80 + 24}[bg2]`)
    chains.push(`[bg2][art]overlay=${artX}:${ART_Y}[bg3]`)
    const text = (file: string, f: string | undefined, size: number, color: string, y: number, x = '(w-text_w)/2'): string =>
      `drawtext=${fontOpt(f)}:textfile=${fv(file)}:expansion=none:fontsize=${size}:fontcolor=${color}:x=${fv(x)}:y=${y}:shadowcolor=black@0.45:shadowx=2:shadowy=2`
    chains.push(
      `[bg3]${[
        text(titleFile, font, titleSize, 'white', ART_Y + ART + 70),
        text(byFile, fontLight, 38, 'white@0.72', ART_Y + ART + 70 + titleSize + 22),
        text(totalFile, fontLight, 30, 'white@0.7', BAR_Y + 26, `${(W + WAVE_W) / 2}-text_w`),
        text(brandFile, font, 46, ffColor(accent), H - 140)
      ].join(',')},format=rgb24[still]`
    )
    const stillGraph = `${work}/still.txt`
    writeFileSync(stillGraph, chains.join(';\n'), 'utf8')
    const still = `${work}/still.bmp`
    await ffmpeg(ff, [...inputs, '-/filter_complex', stillGraph, '-map', '[still]', '-frames:v', '1', still])

    // ── Pass 2: waveform, progress and time over the still ──
    const elapsedFile = `${work}/elapsed.txt`
    // drawtext's own expansion: minutes and zero-padded seconds of the frame's time.
    writeFileSync(elapsedFile, '%{eif:floor(t/60):d}:%{eif:mod(floor(t),60):d:2}', 'utf8')
    const left = (W - WAVE_W) / 2
    const v: string[] = [
      `[1:a]aformat=channel_layouts=stereo,showwaves=s=${WAVE_W}x${WAVE_H}:mode=cline:rate=${FPS}:scale=sqrt:draw=full:colors=${ffColor(accent)}|${ffColor(accent2)},format=rgba,colorchannelmixer=aa=0.95[wave]`,
      `color=c=white@0.22:s=${WAVE_W}x6:r=${FPS}:d=${num(dur)},format=rgba[track]`,
      `color=c=${ffColor(accent)}:s=${WAVE_W}x6:r=${FPS}:d=${num(dur)},format=rgba[fill]`,
      `[track][fill]overlay=x='-${WAVE_W}+${WAVE_W}*t/${num(dur)}':y=0:eval=frame[bar]`,
      `[0:v]format=rgb24,fps=${FPS}[base]`,
      `[base][wave]overlay=${left}:${WAVE_Y}:shortest=1[v1]`,
      `[v1][bar]overlay=${left}:${BAR_Y}[v2]`,
      `[v2]drawtext=${fontOpt(fontLight)}:textfile=${fv(elapsedFile)}:expansion=normal:fontsize=30:fontcolor=white@0.7:x=${left}:y=${BAR_Y + 26},format=yuv420p[vout]`
    ]
    const graph = `${work}/video.txt`
    writeFileSync(graph, v.join(';\n'), 'utf8')
    await ffmpeg(ff, [
      '-loop', '1', '-framerate', String(FPS), '-i', still,
      '-i', audio.path,
      '-/filter_complex', graph,
      '-map', '[vout]', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS),
      '-c:a', 'aac', '-b:a', '192k',
      '-t', num(dur), '-shortest', '-movflags', '+faststart',
      path
    ])
    return await registerAsset(id, path, 'video', {
      name: `${song.title || audio.name} (video)`,
      source: 'edited',
      prompt: song.style,
      origin: { type: 'music', id: song.id, sub: 'video' },
      params: { songVideo: song.id, audioAssetId: audio.id }
    })
  } catch (err) {
    try {
      if (existsSync(path)) unlinkSync(path)
    } catch {
      /* locked */
    }
    throw err
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
