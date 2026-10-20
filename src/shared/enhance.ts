// Enhance (Generate, the Studio's Gen Space and Extend): how the text model is told to write a short idea out as a full
// prompt — and how much room it gets. The length follows what the idea already holds: every shot it asks for keeps its
// own "[Shot n]" (an idea with eight shots used to come back squeezed into three, or cut off at 450 tokens), its spoken
// lines are kept word for word on top, a longer clip gets more beats, and a long idea is never written shorter.
// `node scripts/test-enhance.mjs`.

export type EnhanceKind = 'image' | 'video' | 'audio' | 'extend' | 'scene'

/** What an idea holds. */
export interface IdeaShape {
  /** Shots it asks for (1 = it doesn't say). */
  shots: number
  /** Words inside its quotes — spoken lines, kept as they are. */
  lineWords: number
  words: number
}

export const MAX_SHOTS = 16

const NUMBER_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16 }

const wordCount = (s: string): number => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length

/** The shots, spoken lines and length of an idea. */
export function ideaShape(text: string): IdeaShape {
  const t = text ?? ''
  let shots = 1
  // "[Shot 7]", "Shot 7:", "shot 7 —"
  for (const m of t.matchAll(/\bshot\s*#?\s*(\d{1,2})\b/gi)) shots = Math.max(shots, Number(m[1]))
  shots = Math.max(shots, (t.match(/\[\s*shot\b/gi) ?? []).length)
  // "in 6 shots", "eight shots", "6-shot"
  for (const m of t.matchAll(/\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen)[\s-]+shots?\b/gi)) {
    const n = Number(m[1]) || NUMBER_WORDS[m[1].toLowerCase()] || 0
    if (n > 1) shots = Math.max(shots, n)
  }
  // a numbered list, one shot a line
  const numbered = t.split(/\r?\n/).filter((l) => /^\s*(?:\d{1,2}[.):]|[-•*])\s+\S/.test(l)).length
  if (numbered > 1) shots = Math.max(shots, numbered)
  // "… then cut to …" — every cut starts another shot
  const cuts = (t.match(/\b(?:cuts?|cutting|smash[\s-]cuts?|jump[\s-]cuts?)\s+(?:back\s+)?to\b|\bhard cut\b/gi) ?? []).length
  if (cuts) shots = Math.max(shots, cuts + 1)
  let lineWords = 0
  for (const m of t.matchAll(/"([^"]+)"|“([^”]+)”/g)) lineWords += wordCount(m[1] ?? m[2] ?? '')
  return { shots: Math.min(MAX_SHOTS, Math.max(1, shots)), lineWords, words: wordCount(t) }
}

export interface EnhanceSpec {
  system: string
  /** Room for the answer (thinking comes on top: the request asks for a low effort). */
  maxTokens: number
  /** How many words it's asked for. */
  words: [number, number]
  /** The shots it's asked for: exactly `shots` when the idea named them, else up to it. */
  shots: number
  exact: boolean
}

export interface EnhanceOptions {
  /** The clip's (or a long scene's) length, seconds. */
  seconds?: number
  /** How many clips a long scene is cut into. */
  clips?: number
  /** People and pictures are written as @tags (Gen Space, Extend, Generate's @image). */
  tags?: boolean
}

const KEEP_TAGS = ' Keep every @tag (like @image1 or @Ren Kuroe) exactly as written — they point at pictures and people.'
const LINES = 'Put every spoken line in double quotes right after who says it (@Name says “…” when people are tagged — never a line without its speaker), word for word as the user wrote it, and use the right pronouns for each person.'

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))
const round10 = (v: number): number => Math.round(v / 10) * 10

/** Words for a prompt: at least what the idea had, its quoted lines on top. */
function range(lo: number, hi: number, shape: IdeaShape, cap: number): [number, number] {
  const a = Math.max(lo, Math.round(shape.words * 1.05)) + shape.lineWords
  const b = Math.max(hi, Math.round(shape.words * 1.5)) + shape.lineWords
  const top = round10(Math.min(cap, b))
  return [Math.min(round10(a), top - 20), top]
}

const tokensFor = (words: number): number => clamp(Math.round(words * 1.75 + 160), 400, 6000)

/** The system prompt and room for one Enhance. */
export function enhanceSpec(kind: EnhanceKind, text: string, o: EnhanceOptions = {}): EnhanceSpec {
  const shape = ideaShape(text)
  const tags = o.tags === false ? '' : KEEP_TAGS
  const secs = o.seconds && o.seconds > 0 ? o.seconds : undefined
  if (kind === 'image') {
    const words = range(60, 110, shape, 320)
    return { system: `Rewrite the user idea as a single rich image-generation prompt: subject, action, setting, composition/camera, lighting, colour palette and style. ${words[0]}–${words[1]} words, no preamble, no quotes.${tags}`, maxTokens: tokensFor(words[1]), words, shots: 1, exact: false }
  }
  if (kind === 'audio') {
    const top = round10(Math.max(50, shape.words * 1.3))
    return { system: `Rewrite the user idea as a concise music/sound generation prompt: genre, mood, instruments, tempo (BPM), production style — or for a sound effect, a vivid physical description. Under ${top} words, no preamble.`, maxTokens: tokensFor(top), words: [0, top], shots: 1, exact: false }
  }
  if (kind === 'scene') {
    // a long scene: the whole of it, moment by moment — Plan the clips cuts it into its 15 s clips afterwards
    const clips = Math.max(1, o.clips ?? Math.ceil((secs ?? 60) / 15))
    const words = range(70 + 55 * clips, 130 + 95 * clips, shape, 1600)
    const time = secs ? `${Math.floor(secs / 60) ? `${Math.floor(secs / 60)} min ${secs % 60 ? `${secs % 60} s` : ''}`.trim() : `${secs} s`}` : 'a few minutes'
    return {
      system: [
        `Rewrite the user idea as one continuous video scene of ${time}, told in order moment by moment — it will be made as ${clips} consecutive clips of about 15 s, so give it enough happening for every one of them: where it is and how it looks, who is there, what each person does and how the camera follows (shot sizes, angles, moves, cuts), building to an ending.`,
        LINES,
        'Keep every shot, moment and line the user already wrote, in their order; add what is missing between them, never summarise them.',
        `Plain paragraphs, no clip numbers, no headings, no preamble. ${words[0]}–${words[1]} words.${tags}`
      ].join(' '),
      maxTokens: tokensFor(words[1]),
      words,
      shots: shape.shots,
      exact: shape.shots > 1
    }
  }
  // video / extend
  const exact = shape.shots > 1
  const byLength = secs ? clamp(Math.ceil(secs / 4), 1, 6) : 3
  const extendTake = kind === 'extend' && !exact
  const shots = exact ? shape.shots : extendTake ? 1 : byLength
  // shots the user named: each gets its words; "1–n shots": as before, a bit more for a longer clip
  const perShot = extendTake ? { lo: 70, hi: 130 } : exact ? { lo: 60 + 40 * shots, hi: 100 + 70 * shots } : { lo: 100, hi: 170 + 30 * Math.max(0, shots - 3) }
  // a long continuous take gets more beats too
  const takeExtra = extendTake && secs && secs > 8 ? Math.round((secs - 8) * 8) : 0
  const words = range(perShot.lo + takeExtra, perShot.hi + takeExtra, shape, 1200)
  const clipLength = secs ? ` The clip is ${secs} s long — spread it over the whole of it.` : ''
  const shotWords = exact
    ? `Write exactly ${shots} shots, "[Shot 1]" … "[Shot ${shots}]", one for every shot the user described and in their order — never merge, drop or summarise one. Give each its own shot size, angle and camera move, who is in it and what they do, and when it starts ("[Shot 2] At 00:02.5 the camera cuts to …").`
    : extendTake
      ? ''
      : `Use 1–${shots} shots like "[Shot 1] … [Shot 2] At 00:02.5 the camera cuts to …" with camera moves and action.`
  const system =
    kind === 'extend'
      ? [
          'You write MiniMax H3 video prompts for a clip that CONTINUES an existing shot from the frame it ends on.',
          exact ? `The user asked for cuts: ${shotWords} The first shot starts on that frame.` : 'Rewrite the user idea as ONE continuous take (no "[Shot 1]" or cuts unless they ask for one): what the camera does, what the people do next moment by moment,',
          'keeping the same people, outfits, place and light as before; then "Soundscape:" with ambience, sound effects and music. Write no spoken lines — they are added separately.',
          `${words[0]}–${words[1]} words, no preamble, no quotes around it.${clipLength}${tags}`
        ].join(' ')
      : [
          `Rewrite the user idea as a MiniMax H3 video prompt. ${shotWords} Keep people and places consistent across shots, then end with "Soundscape:" describing ambience, sound effects and music.`,
          LINES,
          `${words[0]}–${words[1]} words, no preamble.${clipLength}${tags}`
        ].join(' ')
  return { system, maxTokens: tokensFor(words[1]), words, shots, exact }
}
