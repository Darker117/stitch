// How each image / video model wants its prompt written. Tag-trained anime checkpoints (Illustrious,
// NoobAI, Pony, Anima/WAI) read Danbooru tags; Krea, Flux and Qwen read plain descriptive English;
// edit models read instructions that point at their reference images; MiniMax H3 reads a director's
// shot description with quoted dialogue and a sound line. Anything that writes a prompt for a model
// the user picked (story scenes and clips, character portraits, chat) goes through here: `guide` tells
// the LLM how to write, `buildPrompt` assembles one from structured parts, `negative` fills the
// recipe's negative prompt.
import { invoke } from '@/lib/api'
import { skillFormatGuide } from '@/lib/skills'
import { useGen } from '@/stores/gen'

export type PromptFormat = 'danbooru' | 'pony' | 'anima' | 'natural' | 'edit' | 'h3'

export interface FormatInfo {
  format: PromptFormat
  /** Short name for UI ("Danbooru tags", "Natural language"). */
  label: string
  /** Instructions for an LLM writing a prompt for this model — put them in its system prompt. */
  guide: string
  /** Quality words the prompt starts with (tag formats). */
  prefix?: string
  /** Default negative prompt, for recipes that take one. */
  negative?: string
  /** Upper bound on length (words, or tags for tag formats). */
  maxWords: number
}

const PHOTOREAL_SDXL = /juggernaut|realvis|realistic|photon|epicreal|zavy|dreamshaper|cyberrealistic|leosam|copax/i

/**
 * The prompt format for a recipe and model file. `refs` = the request carries reference images
 * (Flux 2 Klein and Qwen Edit then take edit instructions). Generate skills the user turned on
 * (e.g. the Danbooru prompt helper) add their guidance for that format to `guide`.
 */
export function promptFormat(recipeId: string | undefined, model?: string, opts: { refs?: boolean } = {}): FormatInfo {
  const info = baseFormat(recipeId, model, opts)
  const extra = skillFormatGuide(info.format)
  return extra ? { ...info, guide: `${info.guide} ${extra}` } : info
}

function baseFormat(recipeId: string | undefined, model?: string, opts: { refs?: boolean } = {}): FormatInfo {
  const m = model ?? ''
  const id = recipeId ?? ''
  // Recipes that say how they read prompts (the phone's own image models, from their catalog family).
  const hinted = id ? useGen.getState().recipes.find((r) => r.id === id)?.promptFormat : undefined
  if (hinted && FORMATS[hinted]) return FORMATS[hinted]
  // Model names alone can't decide H3: Krea finetunes like "darkBeastH3Director…KREA2" contain "H3".
  if (/^h3-/.test(id) || (!id && /fasth3|ref2va|minimax_h3/i.test(m) && !/h3[_ -]?image/i.test(m))) return FORMATS.h3
  // MiniMax H3 Image: an instruction over its pictures, else a long description of the whole picture.
  if (id === 'minimax-h3-image' || (!id && /h3[_ -]?image/i.test(m))) return opts.refs ? FORMATS.edit : H3_IMAGE
  if (id === 'flux-kontext' || id === 'qwen21-edit' || (opts.refs && (id === 'flux2-klein' || /edit|kontext/i.test(m)))) return FORMATS.edit
  if (id === 'anima-t2i' || /anima/i.test(m)) return FORMATS.anima
  if (id === 'sdxl-checkpoint') {
    if (/pony/i.test(m)) return FORMATS.pony
    if (PHOTOREAL_SDXL.test(m)) return FORMATS.natural
    return FORMATS.danbooru
  }
  if (/pony/i.test(m)) return FORMATS.pony
  if (/illustrious|noob|wai(?!t)/i.test(m)) return FORMATS.danbooru
  return FORMATS.natural
}

export const FORMATS: Record<PromptFormat, FormatInfo> = {
  danbooru: {
    format: 'danbooru',
    label: 'Danbooru tags',
    prefix: 'masterpiece, best quality, very aesthetic, absurdres',
    negative: 'lowres, worst quality, low quality, bad anatomy, bad hands, extra digits, jpeg artifacts, watermark, signature, text',
    maxWords: 60,
    guide:
      'The image model is an anime checkpoint trained on Danbooru tags (Illustrious / NoobAI). Write ONLY comma-separated lowercase Danbooru tags, no sentences, most important first: character count (1girl, 1boy, 2girls, solo), then for each character their features (hair colour and length, eye colour, clothing, accessories), expression, pose and action, then camera and framing (close-up, upper body, cowboy shot, full body, from behind, from side, from above, from below, pov, dutch angle, wide shot), then the setting (e.g. city street, alley, tavern, forest, night, rain, crowd) and lighting. Use underscores-free tag words as on Danbooru (e.g. "long hair", "looking at viewer"). Up to 60 tags.'
  },
  pony: {
    format: 'pony',
    label: 'Pony tags',
    prefix: 'score_9, score_8_up, score_7_up',
    negative: 'score_6, score_5, score_4, lowres, bad anatomy, bad hands, jpeg artifacts, watermark, signature',
    maxWords: 60,
    guide:
      'The image model is a Pony Diffusion checkpoint. Write ONLY comma-separated lowercase Danbooru-style tags, no sentences: character count (1girl, 1boy, solo), each character\'s features (hair, eyes, clothing), expression, pose and action, camera and framing (close-up, upper body, full body, from behind, from side, from above, from below, pov), setting and lighting. Do not add score tags — they are added for you. Up to 60 tags.'
  },
  anima: {
    format: 'anima',
    label: 'Anime tags + a sentence',
    prefix: 'masterpiece, best quality',
    negative: 'worst quality, low quality, score_1, score_2, score_3, blurry, jpeg artifacts, sepia',
    maxWords: 70,
    guide:
      'The image model is Anima, an anime model that reads Danbooru tags and short natural language together. Write comma-separated lowercase Danbooru tags first — character count (1girl, 1boy, solo), each character\'s features (hair, eyes, clothing), expression, pose, camera and framing (close-up, upper body, full body, from behind, from side, from above, from below, pov), setting and lighting — then ONE short plain-English sentence that pins down the composition and what is happening. Up to 50 tags plus the sentence.'
  },
  natural: {
    format: 'natural',
    label: 'Natural language',
    maxWords: 110,
    guide:
      'The image model reads plain descriptive English. Write one vivid paragraph (40–100 words): who is in the frame and exactly what they are doing, where they are with concrete details of the setting, the camera angle and framing (e.g. low-angle wide shot, over-the-shoulder close-up, seen from behind), the lighting and mood, and the art style. No lists, no tags, no quality words. Any text that must appear in the picture goes in double quotes.'
  },
  edit: {
    format: 'edit',
    label: 'Edit instruction',
    maxWords: 110,
    guide:
      'The image model edits and combines reference images from an instruction. Write one instruction in plain English (30–100 words): what the new picture shows, naming each reference ("the person in image 1", "the room in image 2"), where they are and what they are doing, the camera angle and framing, lighting and style — and say what must stay the same (faces, hair, outfits). No tags, no quality words.'
  },
  h3: {
    format: 'h3',
    label: 'Director shot + dialogue',
    maxWords: 140,
    guide:
      'The video model is MiniMax H3 (video with native sound). Write one block like a director describing ONE continuous take: start with "One single continuous take — no cuts." (numbered shots like "[Shot 1]" make it cut to shots it invents — use them only when the clip is meant to cut), then the camera (shot size, angle, movement — e.g. slow push-in, handheld tracking, static wide), who is on screen and what they do as the take unfolds, where, with concrete setting details, lighting and mood. Dialogue goes in double quotes EXACTLY as given, attributed to the speaker ("She says: "…""); when nobody speaks, say every mouth stays closed. End with "Ambient sound: …" describing the background sound. Up to 130 words.'
  }
}

/** MiniMax H3 Image reads a long, detailed English description of the whole picture (its own prompt expander writes 
200 words). */
const H3_IMAGE: FormatInfo = {
  format: 'natural',
  label: 'Detailed description',
  maxWords: 260,
  guide:
    'The image model is MiniMax H3 Image, which reads a long, detailed English description of the whole picture. Write one flowing paragraph (120–240 words): what the image is and its overall palette and mood, then who is in the frame and exactly what they are doing (looks, clothes, expression, pose), where they are with concrete details of the setting from foreground to background, the camera angle, framing and lens, the lighting, and the art style or medium with its textures. No lists, no tags, no quality words, nothing about what to avoid. Any text that must appear in the picture goes in double quotes, with where it sits.'
}

// ─── Assembly from structured parts ─────────────────────────────────────────

export interface PromptSubject {
  name?: string
  /** Appearance in words ("tall woman, long silver hair, red coat"). */
  look?: string
  /** Appearance as Danbooru tags, when known. */
  tags?: string[]
  action?: string
  expression?: string
  /** Sheet angle or view: front, three-quarter-left/right, profile-left/right, back, full-body, low-angle, high-angle. */
  view?: string
  /** Character count tag for tag formats: 1girl, 1boy, 1other. */
  count?: string
  /** Body posture ("bent forward over the table, both hands on the map", "mid-jump, knees tucked") — said before the action. */
  pose?: string
  /** The pose as Danbooru tags (tag formats put them right after the person's look, which is shortened to make room). */
  poseTags?: string[]
  /** Video: how they move over the shot ("straightens up, then turns to Kael"). */
  motion?: string
}

export interface PromptParts {
  subjects?: PromptSubject[]
  /** What happens in the picture, in a sentence (the scene's action, beyond who stands where). */
  action?: string
  /** The same as Danbooru tags, used as-is by tag formats. */
  actionTags?: string[]
  /** Things that must be in the picture. */
  props?: string[]
  /** Inside or outside, leading the prompt right after the camera ("Interior, inside the Gilded Stag"). */
  where?: string
  /** Setting in words, and optional tags for it. */
  setting?: string
  settingTags?: string[]
  /** Camera in words ("low-angle wide shot") — mapped to tags for tag formats. */
  camera?: string
  /** Camera as Danbooru tags, used as-is by tag formats instead of mapping `camera`. */
  cameraTags?: string[]
  lighting?: string
  mood?: string
  style?: string
  /** Exact text to letter in the image (signs, captions). */
  lettering?: string[]
  /** H3: dialogue lines, verbatim, and the sound bed. `at` = seconds into the clip it's heard; `doing` = what the speaker does as they say it. */
  dialogue?: { speaker: string; text: string; thought?: boolean; at?: number; doing?: string }[]
  sound?: string
  /** Free text appended at the end (trigger words, user style). */
  extra?: string
}

/** Camera / view words → Danbooru tags. */
const CAMERA_TAGS: [RegExp, string][] = [
  [/\bpov\b|first[- ]person/i, 'pov'],
  [/over[- ]the[- ]shoulder/i, 'from behind, over shoulder'],
  [/\bback\b|from behind|behind/i, 'from behind'],
  [/profile|side[- ]on|from (the )?side/i, 'from side'],
  [/three[- ]quarter/i, 'looking to the side'],
  [/high[- ]angle|from above|bird/i, 'from above'],
  [/low[- ]angle|from below|worm/i, 'from below'],
  [/dutch/i, 'dutch angle'],
  [/extreme close|macro/i, 'close-up, portrait'],
  [/close[- ]?up/i, 'close-up'],
  [/medium|waist|upper body/i, 'upper body'],
  [/cowboy|knee|thigh/i, 'cowboy shot'],
  [/full[- ]body|full shot/i, 'full body'],
  [/wide|establishing|long shot|landscape/i, 'wide shot, scenery']
]

export function cameraTags(camera?: string, view?: string): string[] {
  const out: string[] = []
  for (const text of [camera, view]) {
    if (!text) continue
    for (const [re, tag] of CAMERA_TAGS) if (re.test(text) && !out.includes(tag)) out.push(tag)
  }
  return out
}

const tagify = (s: string): string[] =>
  s
    .split(/[,;\n]|\.\s/)
    .map((t) => t.trim().toLowerCase().replace(/^(a|an|the|with|wearing)\s+/, '').replace(/[.!?]+$/, ''))
    .filter((t) => t && t.split(/\s+/).length <= 5)

const dedupe = (xs: string[]): string[] => [...new Set(xs.map((x) => x.trim()).filter(Boolean))]

const sentence = (s: string): string => {
  const t = s.trim()
  return t ? t.charAt(0).toUpperCase() + t.slice(1).replace(/[.!?]*$/, '.') : ''
}

/** A prompt in the model's own format, from structured parts. */
export function buildPrompt(info: FormatInfo, parts: PromptParts): string {
  const subjects = parts.subjects ?? []
  switch (info.format) {
    case 'danbooru':
    case 'pony':
    case 'anima': {
      const tags: string[] = []
      if (info.prefix) tags.push(info.prefix)
      const counts = subjects.map((s) => s.count).filter(Boolean) as string[]
      if (counts.length) tags.push(...countTags(counts))
      else if (subjects.length === 1) tags.push('solo')
      // With poses to say for several people, each look is shortened so every pose stays within the tag budget.
      const posed = subjects.some((s) => s.poseTags?.length || s.pose)
      const lookCap = posed && subjects.length > 1 ? Math.max(8, Math.floor(36 / subjects.length)) : Infinity
      for (const s of subjects) {
        tags.push(...(s.tags?.length ? s.tags : s.look ? tagify(s.look) : []).slice(0, lookCap))
        if (s.poseTags?.length) tags.push(...s.poseTags)
        else if (s.pose) tags.push(...tagify(s.pose).slice(0, 3))
        if (s.expression) tags.push(...tagify(s.expression))
        if (s.action) tags.push(...tagify(s.action))
      }
      if (parts.actionTags?.length) tags.push(...parts.actionTags)
      for (const p of parts.props ?? []) tags.push(p.trim().toLowerCase())
      tags.push(...(parts.cameraTags?.length ? parts.cameraTags : cameraTags(parts.camera, subjects[0]?.view)))
      tags.push(...(parts.settingTags?.length ? parts.settingTags : parts.setting ? tagify(parts.setting) : []))
      if (parts.lighting) tags.push(...tagify(parts.lighting))
      if (parts.style) tags.push(...tagify(parts.style))
      let out = dedupe(tags).slice(0, info.maxWords + 4).join(', ')
      // Several people each doing something else: tags alone can't say who does what, so one short phrase per person,
      // told apart by their look ("girl with red hair bent forward over the table; boy with black hair leaping, in mid-air").
      if (info.format !== 'anima' && subjects.length > 1 && subjects.some((s) => s.pose)) {
        const who = subjects
          .filter((s) => s.pose)
          .map((s) => {
            const held = (s.poseTags ?? []).filter((t) => t.startsWith('holding ') && !s.pose!.toLowerCase().includes(t.slice(8)))
            return `${lookNoun(s)} ${s.pose}${held.length ? `, ${held.join(', ')}` : ''}`
          })
          .join('; ')
        out += `, ${who}`
      }
      if (info.format === 'anima') {
        const who = subjects.map((s) => [s.name, s.pose, s.action].filter(Boolean).join(', ')).filter(Boolean).join('; ')
        const line = [who, parts.setting ? `in ${parts.setting}` : ''].filter(Boolean).join(' ')
        if (line) out += `. ${sentence(line)}`
        if (parts.action) out += `${line ? ' ' : '. '}${sentence(parts.action)}`
      }
      if (parts.lettering?.length) out += `, text, ${parts.lettering.map((t) => `"${t}"`).join(', ')}`
      return withExtra(out, parts.extra)
    }
    case 'h3': {
      // Each person: how they start (their pose), what they do, how they move over the shot.
      const who = subjects
        .map((s) => [[s.name ?? 'A figure', s.look ? `(${s.look})` : ''].filter(Boolean).join(' '), s.pose ? (s.motion ? `starts ${s.pose}` : s.pose) : '', s.action, s.motion ? `then ${s.motion}` : '', s.expression].filter(Boolean).join(', '))
        .join('. ')
      // Lines in order, at the moment they're heard (the clip's spoken guide has them at exactly these times).
      const when = (d: { at?: number }): string => (d.at !== undefined && d.at >= 0 ? `At ${h3Clock(d.at)} ` : '')
      const lines = (parts.dialogue ?? []).map((d) => (d.thought ? `${when(d)}${d.speaker} thinks, in voice-over: "${d.text}"` : `${when(d)}${d.speaker}${d.doing ? `, ${d.doing},` : ''} says: "${d.text}"`))
      // One continuous take: a "[Shot 1]" tag reads as a multi-shot script to H3, which then cuts to shots it invents.
      const body = [
        `One single continuous take — no cuts, no new shots. ${sentence(parts.camera ?? 'Cinematic shot')}`,
        parts.where && sentence(parts.where),
        parts.action && sentence(parts.action),
        who && sentence(who),
        parts.props?.length ? sentence(`In the shot: ${parts.props.join(', ')}`) : '',
        parts.setting && sentence(`Setting: ${parts.setting}`),
        parts.lighting && sentence(parts.lighting),
        parts.mood && sentence(parts.mood),
        parts.style && sentence(`Style: ${parts.style}`),
        ...lines,
        `Ambient sound: ${parts.sound?.trim() || 'natural room tone'}.`
      ]
      return withExtra(body.filter(Boolean).join(' '), parts.extra)
    }
    default: {
      const who = subjects
        .map((s) => {
          const who = [s.name, s.look ? `(${s.look})` : ''].filter(Boolean).join(' ')
          // "looking excited", but "grinning" as it is.
          const face = s.expression ? (/^(?:looking|with)\b|ing\b/i.test(s.expression) ? s.expression : `looking ${s.expression}`) : ''
          return [who, s.pose, s.action, face, s.view ? viewWords(s.view) : ''].filter(Boolean).join(', ')
        })
        .join('; ')
      const body = [
        parts.camera && sentence(parts.camera),
        parts.where && sentence(parts.where),
        parts.action && sentence(parts.action),
        who && sentence(who),
        parts.props?.length ? sentence(`In the picture: ${parts.props.join(', ')}`) : '',
        parts.setting && sentence(`${info.format === 'edit' ? 'Place them in' : 'The setting is'} ${parts.setting}`),
        parts.lighting && sentence(parts.lighting),
        parts.mood && sentence(parts.mood),
        parts.style && sentence(`Style: ${parts.style}`),
        parts.lettering?.length ? `The text ${parts.lettering.map((t) => `"${t}"`).join(' and ')} is clearly legible.` : ''
      ]
      return withExtra(body.filter(Boolean).join(' '), parts.extra)
    }
  }
}

/** "girl with red hair", "boy with black hair", "person in a green coat": someone as a tag model can tell them apart. */
function lookNoun(s: PromptSubject): string {
  const noun = /girl/.test(s.count ?? '') ? 'girl' : /boy/.test(s.count ?? '') ? 'boy' : 'person'
  const looks = s.tags?.length ? s.tags : s.look ? tagify(s.look) : []
  const hair = looks.find((t) => /\bhair\b/.test(t) && !/\b(?:long|short|medium)\s+hair$/.test(t)) ?? looks.find((t) => /\bhair\b/.test(t))
  const wear = looks.find((t) => /\b(?:coat|cloak|armou?r|dress|vest|jacket|robe|hood|uniform|cape|kimono|suit)\b/.test(t))
  return hair ? `${noun} with ${hair}` : wear ? `${noun} in ${wear}` : noun
}

/** 2.5 → "00:02.5" (H3's timing notation). */
export function h3Clock(s: number): string {
  const m = Math.floor(s / 60)
  const r = s - m * 60
  return `${String(m).padStart(2, '0')}:${r < 10 ? '0' : ''}${r.toFixed(1)}`
}

function viewWords(view: string): string {
  if (/back/.test(view)) return 'seen from behind'
  if (/profile/.test(view)) return 'seen in profile'
  if (/three-quarter/.test(view)) return 'in three-quarter view'
  if (/low-angle/.test(view)) return 'seen from a low angle'
  if (/high-angle/.test(view)) return 'seen from above'
  if (/full-body/.test(view)) return 'full body in frame'
  return ''
}

/** ['1girl', '1girl', '1boy'] → ['2girls', '1boy']. */
function countTags(counts: string[]): string[] {
  const n = new Map<string, number>()
  for (const c of counts) {
    const k = c.replace(/^\d+/, '').replace(/s$/, '')
    n.set(k, (n.get(k) ?? 0) + 1)
  }
  return [...n].map(([k, v]) => (v === 1 ? `1${k}` : `${Math.min(v, 6)}${k}s`)).concat(counts.length > 1 ? ['multiple people'] : [])
}

function withExtra(prompt: string, extra?: string): string {
  const e = extra?.trim()
  if (!e) return prompt
  return `${prompt.trim().replace(/[,.]?$/, ',')} ${e}`
}

/** Negative prompt to send with a request whose recipe takes one (user's own wins). */
export function negativeFor(info: FormatInfo, userNegative?: string): string | undefined {
  return userNegative?.trim() || info.negative
}

// ─── Words → tags ────────────────────────────────────────────────────────────

const tagCache = new Map<string, string[]>()

/**
 * Danbooru tags for a description (appearance, outfit, setting), written by a text model and cached.
 * Falls back to splitting the text when no model is available or the answer isn't usable.
 */
export async function tagsFor(text: string, llm: { connectorId: string; model: string } | undefined, what = 'a character'): Promise<string[]> {
  const key = `${what}\n${text.trim()}`
  const hit = tagCache.get(key)
  if (hit) return hit
  let tags: string[] = []
  if (llm && text.trim()) {
    try {
      const r = await invoke('llm:complete', {
        connectorId: llm.connectorId,
        model: llm.model,
        system:
          'You convert descriptions into Danbooru tags for anime image models. Reply with ONLY comma-separated lowercase Danbooru tags, most important first, no sentences, no names, no quality tags. For a character: count tag first (1girl / 1boy / 1other), then apparent age group, hair colour and style, eye colour, skin, build, clothing item by item, accessories, marks. For a place: the setting, time of day, weather, key objects. Up to 30 tags.',
        messages: [{ role: 'user', content: `Tags for ${what}: ${text.trim()}` }],
        maxTokens: 300,
        temperature: 0.2
      })
      tags = r.text
        .replace(/^[^a-z0-9(]*tags?\s*:/i, '')
        .split(/[,\n]/)
        .map((t) => t.trim().toLowerCase().replace(/^[-*•\d.)\s]+/, '').replace(/_/g, ' '))
        .filter((t) => t && t.length <= 40 && t.split(/\s+/).length <= 5)
    } catch {
      tags = []
    }
  }
  if (!tags.length) tags = tagify(text)
  tags = dedupe(tags).slice(0, 40)
  tagCache.set(key, tags)
  return tags
}
