// Stitch's own speech-to-text on this PC (Parakeet, the voice chat's — the voice server's OpenAI-compatible
// `/v1/audio/transcriptions`), for the Rabbit R1 and other apps (`services/serve`).
import { STITCH_STT_MODEL } from '../voicestudio/shared'
import { voiceChatStatus } from './realtime'
import { engineUrl, ensureEngine, isLocalUrl } from './engine'

/** Whether it can transcribe here (set up once by starting a voice chat). */
export function canTranscribe(): boolean {
  const s = voiceChatStatus()
  return !!s.packages && !!s.models && isLocalUrl(engineUrl())
}

/** What a recording says. `format` other than json returns the voice server's own answer as text (srt, vtt, verbose_json…). */
export async function transcribeAudio(bytes: Uint8Array, mime: string, opts: { format?: string; language?: string; name?: string } = {}): Promise<{ text: string; raw?: string; type?: string }> {
  const s = voiceChatStatus()
  if (!s.packages || !s.models) throw new Error('Stitch’s speech-to-text isn’t set up on the PC yet — start a voice chat there once to download it.')
  const url = engineUrl()
  if (!isLocalUrl(url)) throw new Error('Stitch Voice runs on another machine, so this PC can’t transcribe.')
  await ensureEngine()
  const ext = /webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : /mp4|aac|m4a/.test(mime) ? 'm4a' : /mpeg|mp3/.test(mime) ? 'mp3' : /flac/.test(mime) ? 'flac' : 'wav'
  const format = opts.format && opts.format !== 'json' ? opts.format : 'json'
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime || 'audio/wav' }), opts.name || `audio.${ext}`)
  form.append('model', STITCH_STT_MODEL)
  form.append('response_format', format)
  if (opts.language) form.append('language', opts.language)
  const r = await fetch(`${url.replace(/\/+$/, '')}/v1/audio/transcriptions`, { method: 'POST', body: form, signal: AbortSignal.timeout(300_000) })
  if (format !== 'json') {
    const raw = await r.text()
    if (!r.ok) throw new Error(`Speech-to-text failed (HTTP ${r.status})`)
    return { text: raw, raw, type: r.headers.get('content-type') ?? 'text/plain' }
  }
  const j = (await r.json().catch(() => ({}))) as { text?: string; error?: unknown }
  if (!r.ok) throw new Error(typeof j.error === 'string' ? j.error : `Speech-to-text failed (HTTP ${r.status})`)
  return { text: (j.text ?? '').trim() }
}
