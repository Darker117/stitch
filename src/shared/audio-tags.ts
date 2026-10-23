// Audio tags — the inline directions ElevenLabs' expressive models perform: "[whispers] Keep the lantern covered.",
// "[laughs] No way.", "[short pause]", "[door slams]". Eleven v3 (incl. v3 Conversational), Eleven v4 and Eleven v4
// Turbo read them; older models (Multilingual v2, Flash, Turbo v2.5) would say them out loud, so tags only go to a
// voice that takes them (`takesTags`) and are stripped everywhere else (`stripTags`). SSML <break> isn't supported on
// these models: pauses are `[short pause]` / `[long pause]`, ellipses and punctuation. Used by the ElevenLabs provider
// (delivery notes → tags), Generate → Voice (the tag palette and "Add tags with AI"), story narration (the story model
// performs a passage for tag voices) and voice chat (the model may write tags when its voice takes them).

/** ElevenLabs models that perform audio tags. */
export function tagModel(model: string | undefined): boolean {
  return !!model && /^eleven_v(?:3|4)(?:_|$)/i.test(model.trim())
}

/** Does this voice (provider kind + model) perform audio tags? */
export function takesTags(kind: string | undefined, model: string | undefined): boolean {
  return kind === 'elevenlabs' && tagModel(model)
}

/** Longest text ElevenLabs takes in one request for a model (a little under its limit). */
export function elevenChunkChars(model: string | undefined): number {
  const m = model ?? ''
  if (/^eleven_v4(?!_turbo)/.test(m)) return 9000
  if (/^eleven_v4_turbo/.test(m)) return 4500
  if (/^eleven_v3/.test(m)) return 4500
  if (/flash|turbo/.test(m)) return 9000
  return 4500
}

export interface AudioTagGroup {
  id: string
  label: string
  tags: string[]
}

/** The palette Generate → Voice offers (ElevenLabs' documented tags; free-form descriptions work too). */
export const AUDIO_TAG_GROUPS: AudioTagGroup[] = [
  { id: 'emotion', label: 'Emotion', tags: ['happy', 'sad', 'excited', 'angry', 'nervous', 'curious', 'thoughtful', 'surprised', 'sarcastic', 'annoyed', 'tired', 'mischievously'] },
  { id: 'delivery', label: 'Delivery', tags: ['whispers', 'shouting', 'softly', 'quietly', 'slowly', 'quickly', 'calm', 'urgent', 'deadpan', 'sings'] },
  { id: 'reactions', label: 'Reactions', tags: ['laughs', 'chuckles', 'giggles', 'sighs', 'gasps', 'exhales', 'inhales deeply', 'clears throat', 'gulps', 'sniffles', 'crying', 'snorts'] },
  { id: 'pauses', label: 'Pauses', tags: ['short pause', 'long pause'] },
  { id: 'sounds', label: 'Sounds', tags: ['applause', 'footsteps', 'door slams', 'thunder', 'light rain', 'phone buzzing', 'explosion', 'gunshot'] }
]

const TAG = /\[[^\]\n]{1,60}\]/g

/** The text without audio tags (captions, transcripts, voices that would read them out). Square brackets that hold a link or a long note stay. */
export function stripTags(text: string): string {
  return text
    .replace(TAG, (m) => (/^\[[\p{L}\s,'’-]+\]$/u.test(m) ? ' ' : m))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim()
}

/** The words of a text without its tags, for checking that a performed version kept every word. */
export function spokenWords(text: string): string[] {
  return stripTags(text)
    .toLowerCase()
    .match(/[\p{L}\p{N}']+/gu) ?? []
}

/** A performed text (tags added) that kept the original's words in order (a model that rewrote it isn't used). */
export function keptWords(original: string, performed: string): boolean {
  const a = spokenWords(original)
  const b = spokenWords(performed)
  if (!a.length) return !b.length
  if (Math.abs(a.length - b.length) > Math.max(2, Math.round(a.length * 0.04))) return false
  let same = 0
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) {
      same++
      i++
      j++
    } else if (a[i + 1] === b[j]) i++
    else j++
  }
  return same / a.length >= 0.94
}

// Delivery notes Stitch writes ("whispering, hushed", from a dialogue tag) → the tags the models know best.
const DELIVERY_TAGS: [RegExp, string][] = [
  [/whisper|hush/i, 'whispers'],
  [/shout|yell|scream|bellow|roar/i, 'shouting'],
  [/mutter|mumbl|under (?:their|his|her) breath/i, 'muttering'],
  [/tear|sob|cry|crying|voice breaking/i, 'crying'],
  [/laugh|amused|giggl|chuckl/i, 'laughs'],
  [/sigh|weary/i, 'sighs'],
  [/breathless|gasp|shaken/i, 'gasps'],
  [/angry|furious|snarl|growl/i, 'angry'],
  [/sarcas/i, 'sarcastic'],
  [/excit/i, 'excited'],
  [/nervous|anxious|afraid|scared|fear/i, 'nervous'],
  [/sad|sorrow|grief/i, 'sad'],
  [/soft|gentle|quiet|tender/i, 'softly'],
  [/cold|flat|icy/i, 'deadpan'],
  [/plead|beg/i, 'pleading'],
  [/sharp|irritat|annoy/i, 'annoyed'],
  [/proud|declar|proclaim|announc/i, 'proudly']
]

/**
 * A delivery note → tags at the start of the line: known directions become the tags the model performs best, anything
 * else goes in as a description ("[hushed and urgent, a little out of breath]" — Eleven v4 follows those). ''
 * when there's nothing to say.
 */
export function deliveryTags(instructions: string | undefined): string {
  const note = instructions?.replace(/[[\]]/g, '').trim()
  if (!note) return ''
  const parts = note
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const each = parts.map((p) => DELIVERY_TAGS.find(([re]) => re.test(p))?.[1])
  // Every part understood: their tags ("whispering, hushed" → [whispers]). Otherwise the note itself, as one description.
  const tags = each.every(Boolean) ? [...new Set(each as string[])].slice(0, 2) : [note.slice(0, 60)]
  return `${tags.map((t) => `[${t}]`).join(' ')} `
}

/** How a spoken reply's tags read in the chat: soft directions in italics — "*(laughs)*". */
export function tagsAsNotes(text: string): string {
  return text.replace(/\[([\p{L}\s,'’-]{2,60})\](\s?)/gu, (_m, t: string, sp: string) => `*(${t.trim()})*${sp}`)
}

/** A text that already directs itself (it has tags of its own): delivery notes aren't added on top. */
export const hasTags = (text: string): boolean => /\[[\p{L}\s,'’-]{2,60}\]/u.test(text)

/** How a model writes tags (voice chat, "Add tags with AI", story narration). */
export const TAG_GUIDE = [
  'The voice performs audio tags: short directions in square brackets right before the words they colour, e.g. [whispers], [laughs], [soft chuckle], [sighs], [gasps], [excited], [sarcastic], [nervous], [voice breaking], [tearfully], [short pause], [long pause], [clears throat] — or a free description of the delivery, which Eleven v4 follows: [lower, thoughtful], [gradually building energy], [trying not to laugh], [barely holding it together].',
  'Use them like an actor would — where the feeling really changes, at most one or two a sentence, never on every line. Reactions ([laughs], [sighs], [gasps]) replace writing "haha" or "*sighs*". Never describe actions that make no sound ([nods], [smiles], [walks over]).',
  'Ellipses (…) and dashes make natural hesitations; CAPITALS stress a word. No SSML, no markdown.'
].join('\n')

/** The system prompt for adding tags to a text without changing a word of it. */
export const PERFORM_SYSTEM = [
  'You are a voice director. You add ElevenLabs audio tags to a script so a voice actor model performs it with feeling. You never change, add, drop or reorder the script’s words — you only insert tags (and may add an ellipsis or a dash for a beat).',
  TAG_GUIDE,
  'Read what each line means and how the person feels; put a tag where the delivery should change. Narration stays mostly plain (a tag only where the mood turns). Reply with the script only — no notes, no quotes around it.'
].join('\n\n')
