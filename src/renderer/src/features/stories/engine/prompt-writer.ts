// A still's prompt written for the image model it runs on (side panel → Scenes → "Write the picture's prompt", on by
// default): the scene director plans the shot as facts (who, where they stand, their poses, the place, the light, the
// camera, what happens) and the prompt assembled from them reads like a form; the story model rewrites the turn into one
// prompt in the model's own format (`lib/prompt-format.ts` guide — Danbooru tags for Illustrious / Anima, flowing prose
// for Krea / Qwen / Flux, short and dense for the small ones), keeping every fact. A reply that loses someone, brings in
// someone who isn't there, says "you", or is the wrong shape is dropped and the assembled prompt stands.
import type { StoryAction, StoryShot } from '@shared/types'
import type { LlmChoice } from '@/lib/llm'
import type { FormatInfo } from '@/lib/prompt-format'
import { complete } from './llm'

/** Formats whose prompts are comma-separated tags. */
const TAGS = new Set(['danbooru', 'pony', 'anima'])

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const names = (shot: StoryShot): string[] => shot.subjects.map((s) => s.name).filter((n) => n.length > 1)

/** Does the rewrite keep what the picture needs? */
export function keepsFacts(text: string, shot: StoryShot, opts: { absent: string[]; tags: boolean; draft: string }): string | undefined {
  const t = text.trim()
  if (!t) return 'empty'
  if (/^[{[]/.test(t) || /"\w+"\s*:/.test(t)) return 'JSON, not a prompt'
  const words = t.split(/\s+/).length
  const was = opts.draft.split(/\s+/).length
  if (words < Math.min(12, was * 0.4)) return 'too short'
  if (words > Math.max(220, was * 1.6)) return 'too long'
  for (const n of names(shot)) if (!new RegExp(`\\b${escape(n.split(/\s+/)[0])}`, 'i').test(t)) return `left out ${n}`
  for (const n of opts.absent) if (n.length > 1 && new RegExp(`\\b${escape(n)}\\b`, 'i').test(t)) return `brought in ${n}`
  if (/\b(you|your|the player)\b/i.test(t) && !opts.tags) return 'says “you”'
  const commas = (t.match(/,/g) ?? []).length / Math.max(1, words)
  if (opts.tags && commas < 0.2) return 'not tags'
  if (!opts.tags && commas > 0.45 && !/\b(is|are|stands|sits|holds|looks|with|in)\b/i.test(t)) return 'tags, not prose'
  if (/^(?:here(?:'s| is)|prompt:|sure|okay)/i.test(t)) return 'chatter'
  return undefined
}

function clean(reply: string): string {
  return reply
    .replace(/^```[a-z]*\s*|\s*```$/gi, '')
    .replace(/^(?:image )?prompt:\s*/i, '')
    .replace(/^["“]|["”]$/g, '')
    .trim()
}

/**
 * The still's prompt rewritten by the story model for `format`. `draft` = the prompt assembled from the plan (also
 * the fallback). `lettering` = the model letters the bubbles itself: their words stay out of the prompt (they're in
 * its boxes) but speech bubbles aren't forbidden.
 */
export async function writeStillPrompt(o: { turn: StoryAction; shot: StoryShot; format: FormatInfo; draft: string; llm: LlmChoice; absent: string[]; lettering?: boolean; comic?: boolean; signal?: AbortSignal }): Promise<string> {
  const tags = TAGS.has(o.format.format)
  const who = o.shot.subjects.map((s) => `- ${s.name}: ${s.position === 'center' ? 'in the centre' : `on the ${s.position}`}, facing ${s.facing}${s.pose ? `, ${s.pose}` : ''}${s.action ? `, ${s.action}` : ''}${s.expression ? `, ${s.expression}` : ''}${s.holding?.length ? `, holding ${s.holding.join(', ')}` : ''}`).join('\n')
  const system = [
    'You write the prompt for an image model that paints one moment of an interactive story.',
    `HOW THIS MODEL READS PROMPTS: ${o.format.guide}`,
    'Keep every fact you are given: who is in the picture and where each stands, their poses, what happens, the place (inside or outside), the time and light, the camera. Add nothing that isn’t there: no other people, no "you" or "the player" (the camera is their eyes), no names of people who aren’t listed.',
    'Refer to the people by their names exactly as given — their pictures are matched to the names.',
    'Be specific about the camera, the way a cinematographer or manga artist describes a panel: start with the shot size, the angle and the lens (e.g. "Low-angle close-up, 85mm lens", "High-angle wide shot, 24mm"), say who the camera frames and from where, and show any movement the way a single frame can — motion blur, a body caught mid-motion, flying hair or debris' + (o.comic ? ', speed lines, focus lines or an impact burst' : '') + '. Never leave the camera vague.',
    o.lettering ? 'The speech bubbles are lettered separately: don’t write the dialogue into the prompt.' : 'No text, captions, signs with writing or speech bubbles in the picture.',
    tags ? 'Write comma-separated tags only (the format above), most important first.' : 'Write it as the model reads best (the format above): one prompt, no headings, no lists, no quotes.',
    'Reply with the prompt only.'
  ].join('\n')
  const prompt = [
    `THE TURN TO SHOW:\n"""\n${o.turn.text.slice(0, 2400)}\n"""`,
    `THE SHOT AS PLANNED:\nCamera: ${o.shot.camera.shot}${o.shot.camera.angle ? `, ${o.shot.camera.angle}` : ''}${o.shot.camera.lens ? `, ${o.shot.camera.lens}` : ''}${o.shot.camera.view !== 'third-person' ? `, ${o.shot.camera.view}` : ''}${o.shot.camera.motion && !/^static$/i.test(o.shot.camera.motion) ? `; movement: ${o.shot.camera.motion}` : ''}\nPlace: ${o.shot.location.name}${o.shot.setting ? ` (${o.shot.setting})` : ''} — ${o.shot.location.description}\nTime and light: ${[o.shot.time, o.shot.lighting].filter(Boolean).join(', ') || 'as the story says'}\nWhat happens: ${o.shot.moment ?? ''}${o.shot.props?.length ? `\nIn the picture: ${o.shot.props.join(', ')}` : ''}\n${who ? `People (left to right):\n${who}` : 'Nobody is in the picture.'}`,
    `THE PROMPT SO FAR (rewrite it properly; keep its facts):\n${o.draft}`
  ].join('\n\n')
  try {
    const reply = clean(await complete({ system, prompt, temperature: 0.4, maxTokens: tags ? 400 : 600, llm: o.llm, effort: 'off', signal: o.signal }))
    const why = keepsFacts(reply, o.shot, { absent: o.absent, tags, draft: o.draft })
    if (why) {
      console.warn(`[stories] the rewritten still prompt ${why} — keeping the assembled one`)
      return o.draft
    }
    return reply
  } catch (err) {
    console.warn('[stories] couldn’t rewrite the still prompt:', err instanceof Error ? err.message : err)
    return o.draft
  }
}
