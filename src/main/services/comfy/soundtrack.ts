// A clip's soundtrack put back after the render: a clip lip-synced to a song's vocals alone (`voiceGuide` = the
// vocals stem, so the lips follow the singing and not the drums) comes out with only those vocals — its job carries
// `params.soundtrack` (an audio asset: the whole mix for the same span) and the saved clip gets that as its sound.
// The picture is copied untouched; the audio is cut to the clip's length.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { db } from '../../store'
import { ffmpeg, needFfmpeg } from '../music/ffmpeg'

/** The video's bytes with its audio replaced by the asset's (the original bytes when anything's missing or fails). */
export async function withSoundtrack(bytes: Uint8Array, ext: string, audioAssetId: unknown): Promise<Uint8Array> {
  if (typeof audioAssetId !== 'string' || !audioAssetId) return bytes
  const audio = db('assets').get(audioAssetId)
  if (!audio?.path) return bytes
  const dir = mkdtempSync(join(tmpdir(), 'stitch-track-'))
  try {
    const ff = await needFfmpeg()
    const src = join(dir, `in${ext || '.mp4'}`)
    const out = join(dir, `out${ext || '.mp4'}`)
    writeFileSync(src, bytes)
    await ffmpeg(ff, ['-i', src, '-i', audio.path, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-shortest', '-movflags', '+faststart', out])
    return readFileSync(out)
  } catch (err) {
    console.warn('[comfy] soundtrack: kept the render’s own audio —', err instanceof Error ? err.message : err)
    return bytes
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
