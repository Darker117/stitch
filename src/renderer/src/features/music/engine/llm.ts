// The text model's jobs in the music studio: write a whole song from a description (or a picture), write or
// continue lyrics, rework them, polish a style line, name songs and sounds, and write cover-art prompts in the
// image model's own prompt format.
import type { LlmMessage } from '@shared/ipc'
import type { LlmConnector } from '@shared/types'
import { invoke, parseJsonLoose } from '@/lib/api'
import { defaultLlm, isLocalKind, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'

export class NoTextModel extends Error {
  constructor() {
    super('No text model is set up. Add LM Studio, Ollama, llama.cpp or a cloud provider under Connectors.')
  }
}

function supportsJsonMode(connectorId: string): boolean {
  const c = db.get('connectors', connectorId) as LlmConnector | undefined
  return !!c && (c.kind === 'openai' || c.kind === 'ollama' || c.kind === 'anthropic' || c.kind === 'openrouter' || c.kind === 'abliteration')
}

function clean(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```[a-z]*\s*|\s*```$/g, '')
    .trim()
}

export async function ask(opts: { system: string; user: string; images?: string[]; maxTokens?: number; temperature?: number; json?: boolean; llm?: LlmChoice }): Promise<string> {
  const llm = opts.llm ?? defaultLlm()
  if (!llm) throw new NoTextModel()
  const messages: LlmMessage[] = [{ role: 'user', content: opts.user, images: opts.images?.length ? opts.images : undefined }]
  const req = {
    connectorId: llm.connectorId,
    model: llm.model,
    system: opts.json ? `${opts.system}\n\nReply with a single JSON object only — no prose, no code fences.` : opts.system,
    messages,
    maxTokens: opts.maxTokens ?? 900,
    temperature: opts.temperature ?? 0.9,
    json: !!opts.json && supportsJsonMode(llm.connectorId)
  }
  const once = async (r: typeof req): Promise<string> => {
    const res = await invoke('llm:complete', r)
    const text = clean(res.text)
    // A reasoning model can spend the whole budget thinking: give it room once.
    if (!text && res.reasoning) return clean((await invoke('llm:complete', { ...r, maxTokens: (r.maxTokens ?? 900) + 2048 })).text)
    return text
  }
  try {
    return await once(req)
  } catch (err) {
    if (!req.json) throw err
    return once({ ...req, json: false })
  }
}

export async function askJson<T = Record<string, unknown>>(opts: Parameters<typeof ask>[0]): Promise<T | null> {
  return parseJsonLenient<T>(await ask({ ...opts, json: true }))
}

/**
 * A JSON object out of a model reply, forgiving what small models get wrong: code fences and prose around it,
 * raw line breaks inside strings (lyrics!), trailing commas — and, failing all that, "key": "value" pairs.
 */
export function parseJsonLenient<T = Record<string, unknown>>(text: string): T | null {
  const direct = parseJsonLoose<T>(text)
  if (direct) return direct
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  const body = start >= 0 ? text.slice(start, end > start ? end + 1 : undefined) : text
  let fixed = ''
  let inStr = false
  let esc = false
  for (const ch of body) {
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      else if (ch === '\n') {
        fixed += '\\n'
        continue
      } else if (ch === '\r') continue
      else if (ch === '\t') {
        fixed += '\\t'
        continue
      }
    } else if (ch === '"') inStr = true
    fixed += ch
  }
  if (inStr) fixed += '"'
  fixed = fixed.replace(/,(\s*[}\]])/g, '$1')
  if (!fixed.trim().endsWith('}')) fixed += '}'
  try {
    return JSON.parse(fixed) as T
  } catch {
    const out: Record<string, string> = {}
    for (const m of body.matchAll(/"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) out[m[1]] = m[2].replace(/\\n/g, '\n').replace(/\\"/g, '"')
    return Object.keys(out).length ? (out as T) : null
  }
}

/** A reply written as labelled parts ("TITLE: …", "LYRICS:" + lines) — sturdier than JSON for long lyrics. */
export function parseParts(text: string, keys: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const head = new RegExp(`^\\s*(?:[#*>-]+\\s*)?\\**\\s*(${keys.join('|')})\\s*\\**\\s*:\\s*\\**\\s*(.*)$`, 'i')
  let cur: string | null = null
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const m = head.exec(line)
    if (m) {
      cur = m[1].toLowerCase()
      out[cur] = m[2]
    } else if (cur) out[cur] += `\n${line}`
  }
  for (const k of Object.keys(out)) out[k] = out[k].replace(/^```\w*|```$/g, '').trim()
  return out
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

const LANGS: Record<string, string> = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ru: 'Russian', nl: 'Dutch', pl: 'Polish', tr: 'Turkish', ar: 'Arabic', hi: 'Hindi', sv: 'Swedish'
}
export const languageName = (code: string | undefined): string | undefined => (code ? (LANGS[code] ?? code) : undefined)
export const LANGUAGE_OPTIONS = Object.entries(LANGS).map(([value, label]) => ({ value, label }))

const STYLE_RULES =
  'A style line is comma-separated lowercase tags a music model reads: genre and subgenre, mood, the main instruments, the vocal type (e.g. "breathy female vocals", "gritty male vocals") unless instrumental, tempo feel or BPM, and production texture. 6–12 tags, under 180 characters. Never name real artists or songs.'

const LYRIC_RULES =
  'Lyrics use section tags on their own lines — [Intro], [Verse 1], [Pre-Chorus], [Chorus], [Verse 2], [Bridge], [Outro] (also [Instrumental Break], [Drop], [Hook]). Verses 4–8 lines; a chorus that hooks and repeats word for word; singable lines with natural rhythm and rhyme; concrete images over clichés. Nothing but lyrics and section tags: no commentary, chords, translations or stage directions.'

/** Rough number of lyric lines for a length in seconds (≈ 3.5 s per sung line plus instrumental parts). */
function linesFor(seconds: number | undefined): string {
  if (!seconds) return 'a full song of about 2½–3½ minutes'
  const lines = Math.max(6, Math.round((seconds - 20) / 3.6))
  return `about ${lines} sung lines in total (${Math.round(seconds)} seconds)`
}

export interface WrittenSong {
  title: string
  style: string
  lyrics: string
  /** Cover-art prompt in the image model's format. */
  cover?: string
}

/** Drop vocal tags from a style line (instrumentals). */
export function withoutVocals(style: string): string {
  return style
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t && !/vocal|singer|sung|\brap\b|choir|voice/i.test(t))
    .join(', ')
}

/** Simple mode: a whole song from the user's description (and/or a picture — the model must see images). */
export async function writeSong(opts: {
  description: string
  instrumental?: boolean
  vocalGender?: 'male' | 'female'
  language?: string
  duration?: number
  /** Image paths for a vision model (Simple + Image). */
  images?: string[]
  /** How the cover prompt must be written (the image model's guide); unset = no cover prompt. */
  coverGuide?: string
  styleHint?: string
  llm?: LlmChoice
}): Promise<WrittenSong> {
  const lang = languageName(opts.language)
  // Labelled parts, lyrics last: small models keep multi-line lyrics intact far better than inside JSON strings.
  const system = [
    'You are a hit songwriter and music producer writing for an AI music model.',
    'Reply in exactly this format and nothing else:',
    'TITLE: <1–5 evocative words>',
    'STYLE: <the style line>',
    opts.coverGuide ? 'COVER: <the album cover image prompt, on one line>' : '',
    'LYRICS:',
    '<the lyrics>',
    '',
    `The style line: ${STYLE_RULES}${opts.instrumental ? ' This is an instrumental piece: no vocal or singer tags at all.' : ''}`,
    opts.instrumental ? 'The lyrics: write exactly [instrumental].' : `The lyrics: ${LYRIC_RULES} Write ${linesFor(opts.duration)}.${lang ? ` Write the lyrics in ${lang}.` : ''}`,
    opts.vocalGender && !opts.instrumental ? `The singer is ${opts.vocalGender}: say so in the style line.` : '',
    opts.coverGuide ? `The cover: an image that fits the song's mood, with no text or lettering in it. ${opts.coverGuide}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  const user = [
    opts.images?.length ? 'Make a song inspired by this picture: its mood, colours, story and setting.' : '',
    opts.description ? `Song description: ${opts.description}` : '',
    opts.styleHint ? `Lean toward this sound: ${opts.styleHint}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  const text = await ask({ system, user, images: opts.images, maxTokens: opts.instrumental ? 500 : 1600, temperature: 0.95, llm: opts.llm })
  let parts: Record<string, string> = parseParts(text, ['TITLE', 'STYLE', 'COVER', 'LYRICS'])
  if (!parts.style && !parts.lyrics) {
    // Some models answer in JSON anyway.
    const j = parseJsonLenient<Record<string, unknown>>(text)
    if (j) parts = { title: str(j.title), style: str(j.style), cover: str(j.cover), lyrics: str(j.lyrics) }
  }
  if (!parts.style && !parts.lyrics) throw new Error("The text model's answer wasn't usable — try again or pick another model.")
  const lyrics = opts.instrumental ? '[instrumental]' : stripLyricNoise(parts.lyrics ?? '')
  if (!opts.instrumental && !lyrics) throw new Error('The text model wrote no lyrics — try again.')
  const first = (v: string | undefined): string => (v ?? '').split('\n')[0].trim()
  let style = first(parts.style).replace(/^["“]|["”]$/g, '')
  if (opts.instrumental) style = withoutVocals(style)
  return {
    title: first(parts.title).replace(/^["“*]+|["”*]+$/g, '').trim() || 'Untitled',
    style: style || opts.description.slice(0, 160),
    lyrics,
    cover: first(parts.cover) || undefined
  }
}

/** A title (and a cover prompt) for songs made in Advanced mode or Sounds. */
export async function nameIt(opts: { lyrics?: string; style?: string; description?: string; sound?: boolean; coverGuide?: string; needTitle: boolean; llm?: LlmChoice }): Promise<{ title?: string; cover?: string }> {
  const fields = [opts.needTitle ? '"title": string' : '', opts.coverGuide ? '"cover": string' : ''].filter(Boolean)
  if (!fields.length) return {}
  const system = [
    opts.sound ? 'You name sound samples and design their artwork.' : 'You name songs and design their album covers.',
    `Reply with one JSON object: {${fields.join(', ')}}.`,
    opts.needTitle ? (opts.sound ? 'title: 1–3 plain words naming the sound (e.g. "Crackling Campfire").' : 'title: 1–5 evocative words from the lyrics or mood, no quotes.') : '',
    opts.coverGuide ? `cover: a prompt for the ${opts.sound ? 'sample' : 'album'} artwork — a striking image that fits the mood (no text or lettering in it). ${opts.coverGuide}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  const user = [opts.description && `Description: ${opts.description}`, opts.style && `Style: ${opts.style}`, opts.lyrics && `Lyrics:\n${opts.lyrics.slice(0, 1800)}`].filter(Boolean).join('\n')
  const j = await askJson<Record<string, unknown>>({ system, user, maxTokens: 400, temperature: 0.8, llm: opts.llm })
  return { title: str(j?.title).replace(/^["“]|["”]$/g, '') || undefined, cover: str(j?.cover) || undefined }
}

/** Write new lyrics, or continue the ones there. */
export async function writeLyrics(opts: { mode: 'new' | 'continue'; existing?: string; style?: string; title?: string; idea?: string; language?: string; duration?: number; llm?: LlmChoice }): Promise<string> {
  const lang = languageName(opts.language)
  const system = [
    'You are a hit songwriter. ',
    LYRIC_RULES,
    opts.mode === 'continue'
      ? 'Continue the song: write only the NEXT sections (e.g. another verse, a bridge, the final chorus, an outro) that follow naturally — same voice, rhyme scheme and chorus. Do not repeat what is already written above them except a returning chorus.'
      : `Write ${linesFor(opts.duration)}.`,
    lang ? `Write in ${lang}.` : '',
    'Reply with the lyrics only.'
  ]
    .filter(Boolean)
    .join(' ')
  const user = [
    opts.title && `Title: ${opts.title}`,
    opts.style && `Style: ${opts.style}`,
    opts.idea && `What it's about: ${opts.idea}`,
    opts.mode === 'continue' && opts.existing ? `Lyrics so far:\n${opts.existing}` : opts.existing ? `Earlier draft for reference:\n${opts.existing.slice(0, 1500)}` : '',
    !opts.title && !opts.style && !opts.idea && !opts.existing ? 'Write about anything that would make a great song.' : ''
  ]
    .filter(Boolean)
    .join('\n')
  const text = await ask({ system, user, maxTokens: 1400, temperature: 0.95, llm: opts.llm })
  const out = stripLyricNoise(text)
  if (!out) throw new Error('The text model wrote nothing — try again.')
  return out
}

/** Rework lyrics by an instruction ("catchier chorus", "translate to Spanish"…). */
export async function reworkLyrics(lyrics: string, instruction: string, opts: { style?: string; llm?: LlmChoice } = {}): Promise<string> {
  const system = `You are a hit songwriter editing lyrics. ${LYRIC_RULES} Apply the requested change and keep everything else that works. Reply with the full revised lyrics only.`
  const user = [opts.style && `Style: ${opts.style}`, `Change: ${instruction}`, `Lyrics:\n${lyrics}`].filter(Boolean).join('\n\n')
  const out = stripLyricNoise(await ask({ system, user, maxTokens: 1600, temperature: 0.8, llm: opts.llm }))
  if (!out) throw new Error('The text model wrote nothing — try again.')
  return out
}

/** The magic wand: a sharper, fuller style line that keeps the user's intent. */
export async function improveStyle(style: string, opts: { lyrics?: string; instrumental?: boolean; llm?: LlmChoice } = {}): Promise<string> {
  const system = `You are a music producer. Rewrite the user's style line into a better one for an AI music model — keep their genre and intent, make it specific and evocative. ${STYLE_RULES}${opts.instrumental ? ' It is instrumental: no vocal tags.' : ''} Reply with the style line only.`
  const user = [`Style: ${style || '(empty — invent a great one)'}`, opts.lyrics && `Lyrics (for mood):\n${opts.lyrics.slice(0, 800)}`].filter(Boolean).join('\n')
  const out = (await ask({ system, user, maxTokens: 200, temperature: 0.85, llm: opts.llm }))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[0]
  return (out ?? '').replace(/^(style:\s*)/i, '').replace(/^["“]|["”]$/g, '').trim()
}

function stripLyricNoise(text: string): string {
  return text
    .replace(/^(here (are|is)[^\n]*\n)/i, '')
    .replace(/^\s*lyrics:\s*/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** A text model that sees pictures: the default when it can, else the first vision model (local first). */
export function visionLlm(prefer?: LlmChoice): LlmChoice | undefined {
  const base = prefer ?? defaultLlm()
  const conns = db.all('connectors').filter((c): c is LlmConnector => c.category === 'llm' && c.enabled)
  if (base) {
    const c = conns.find((x) => x.id === base.connectorId)
    if (c?.models?.find((m) => m.id === base.model)?.vision) return base
  }
  conns.sort((a, b) => Number(isLocalKind(b.kind)) - Number(isLocalKind(a.kind)))
  for (const c of conns) {
    const m = c.models?.find((x) => x.vision)
    if (m) return { connectorId: c.id, model: m.id }
  }
  return undefined
}
