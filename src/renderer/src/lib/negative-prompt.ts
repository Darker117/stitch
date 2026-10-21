// Generate's negative prompt written — or the one there improved — by a text model, for the model that renders: Danbooru
// tags for tag models, short phrases for prose models, motion faults for video, styles to avoid for music; never
// anything the prompt itself asks for; what the user wrote stays (improving adds, sharpens and merges, never drops a
// term that fits). `features/generate/GeneratePage.tsx` streams it into the field.
import type { GenKind, RecipeInfo } from '@shared/types'
import { promptFormat } from './prompt-format'

const TAGS = new Set(['danbooru', 'pony', 'anima'])

const KIND_HINT: Partial<Record<GenKind, string>> = {
  image:
    'Common picture faults for this kind of model: low resolution, blur, JPEG artifacts, noise, watermarks, signatures, stray text or logos (unless the prompt wants writing), cropped or out-of-frame subjects. When people are in the prompt, anatomy faults: extra or missing fingers, deformed hands, extra limbs, fused or twisted bodies, crossed or mismatched eyes, distorted faces. Style contradictions: an anime or illustration prompt avoids photorealism and 3D renders; a photo avoids cartoons, illustration and plastic skin.',
  video:
    'Common clip faults: a frozen or static picture, flicker, jitter, morphing or warping faces and bodies, limbs that appear or vanish, sliding feet, sudden cuts, blur, low quality, watermarks and text overlays (unless the prompt wants them).',
  audio: 'Styles, instruments, moods and sound faults the piece should avoid (distortion, clipping, muffled mix, off-key vocals), and genres that would clash with the prompt — as short comma-separated terms.',
  '3d': 'Mesh faults: holes, broken or floating geometry, melted surfaces, blurry or smeared textures, a busy background in the source picture.'
}

/** What the text model is told: the model's own way of reading prompts and what a good negative holds for this kind. */
export function negativeSystem(recipe: RecipeInfo | undefined, kind: GenKind, improving: boolean): string {
  const format = promptFormat(recipe?.id)
  const tags = TAGS.has(format.format)
  return [
    `You write the negative prompt for ${recipe?.name ?? 'a generative model'}: what must NOT appear in the result.`,
    `HOW THIS MODEL READS PROMPTS: ${format.guide}`,
    tags ? 'Write comma-separated Danbooru-style tags (lowres, bad anatomy, extra digits, watermark…), most important first.' : 'Write short comma-separated phrases (not sentences), most important first.',
    KIND_HINT[kind] ?? KIND_HINT.image!,
    'Read the prompt: things it implies shouldn’t be there go in too (a lone figure → extra people, a crowd; a clear day → rain, night; a clean background → clutter).',
    'Never put in anything the prompt asks for, or a word that contradicts it. At most 40 terms.',
    improving ? 'Improve the negative prompt given: keep every term that fits, fix typos, merge duplicates and near-duplicates, drop only terms that contradict the prompt, and add what’s missing.' : '',
    'Reply with the negative prompt only — no heading, no quotes, no explanation.'
  ]
    .filter(Boolean)
    .join('\n')
}

/** The user's message: the prompt and the negative there now. */
export function negativeAsk(prompt: string, negative: string): string {
  return [`PROMPT:\n${prompt.trim()}`, negative.trim() ? `NEGATIVE PROMPT NOW:\n${negative.trim()}` : ''].filter(Boolean).join('\n\n')
}

/** A reply cleaned up: no heading or quotes, one line of terms, no duplicates, nothing the prompt asks for. */
export function cleanNegative(reply: string, prompt: string): string {
  const body = reply
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```[a-z]*\s*|\s*```$/gi, '')
    .replace(/^\s*(?:negative(?: prompt)?|here(?:'s| is)[^:]*):\s*/i, '')
    .replace(/^["“]|["”]$/g, '')
  const asked = new Set(prompt.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3))
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of body.split(/[,\n;]+/)) {
    const t = raw.replace(/^[-*•\d.)\s]+/, '').replace(/\s+/g, ' ').trim()
    const key = t.toLowerCase()
    if (!t || t.length > 60 || seen.has(key)) continue
    // a single word the prompt itself uses is never a negative
    if (!t.includes(' ') && asked.has(key)) continue
    seen.add(key)
    out.push(t)
    if (out.length >= 40) break
  }
  return out.join(', ')
}
