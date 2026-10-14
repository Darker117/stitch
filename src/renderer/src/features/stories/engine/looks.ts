// How someone looks, from the story itself: for people without a picture (a story card with no character, someone the
// passages introduce), the words the story gives their appearance — their card, the story's memory bank (what it knows of
// their looks; the older memory's relationships and scenes), Plot Essentials, then the passages, the earliest first. The scene
// director is told it, so a still paints "the red-haired innkeeper with the scarred cheek" every time; a character added
// to the story keeps their own profile and pictures (`director.ts lookOf`). Pure: no stores.
import type { Adventure } from '@shared/types'

/** Words that describe a body or clothes ("red hair", "a scar", "wears a long coat"), not what someone does. */
const PHYSICAL =
  /\b(?:hair(?:ed)?|eyes?|eyed|skin(?:ned)?|complexion|freckle[sd]?|beard(?:ed)?|mustache|moustache|stubble|scar(?:red|s)?|tattoo(?:ed|s)?|piercings?|braid(?:s|ed)?|ponytail|bald(?:ing)?|tall|slender|slim|stocky|muscular|broad-shouldered|petite|plump|wiry|lanky|towering|wearing|wears|wore|dressed|clad|coat|cloak|dress|gown|armou?r|jacket|hood(?:ed)?|hoodie|robes?|uniform|boots|glasses|spectacles|apron|vest|waistcoat|suit|kimono|hat|cap|scarf|gloves?|necklace|earrings?|veil|horns?|tail|pointed ears|wings|fangs|years? old|aged|elderly|middle-aged|wrinkled|pale|tanned|dark-skinned|olive-skinned|bronze-skinned|blonde?|brunette|redhead(?:ed)?|silver-haired|grey-haired|gray-haired|white-haired|black-haired)\b/i

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n).replace(/\s+\S*$/, '')}…` : s)

/** Sentences of a text, speech left out ("…," she says) — looks are told, not said. */
function sentencesOf(text: string): string[] {
  return text
    .replace(/["“][^"“”\n]*["”]/g, ' ')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 8)
}

/**
 * The sentences of `text` that describe someone's looks: ones naming them (any of `keys`, whole words) with a physical
 * word, and the one right after a naming sentence that goes on about them ("She wears a battered leather coat.").
 */
export function lookSentences(text: string, keys: string[], max = 2): string[] {
  const ks = keys.filter((k) => k.length > 1 && k !== 'you')
  if (!ks.length || !text.trim()) return []
  const lower = text.toLowerCase()
  if (!ks.some((k) => lower.includes(k.toLowerCase()))) return []
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${ks.map(esc).join('|')})(?![\\p{L}\\p{N}_])`, 'iu')
  const named = (s: string): boolean => re.test(s)
  const out: string[] = []
  const ss = sentencesOf(text)
  ss.forEach((s, i) => {
    if (out.length >= max) return
    if (named(s) && PHYSICAL.test(s)) out.push(s)
    else if (i > 0 && named(ss[i - 1]) && /^(?:she|he|they|her|his|their)\b/i.test(s) && PHYSICAL.test(s) && !named(s)) out.push(s)
  })
  return [...new Set(out)]
}

/**
 * What the story says someone looks like, from its own words: their card first, then the story's memory (the
 * relationship note, remembered scenes), Plot Essentials, then the passages from the start (where people are introduced).
 * Undefined when nothing describes them.
 */
export function storyLook(adv: Pick<Adventure, 'cards' | 'memory' | 'plot' | 'actions'>, name: string, keys: string[] = [], opts: { cardEntry?: string; max?: number; memory?: string[] } = {}): string | undefined {
  const all = [...new Set([name.toLowerCase(), ...keys.map((k) => k.toLowerCase())])].filter((k) => k.length > 1)
  const max = opts.max ?? 260
  const found: string[] = []
  const add = (xs: string[]): void => {
    for (const x of xs) if (!found.some((f) => f === x || f.includes(x) || x.includes(f))) found.push(x)
  }
  // Their card: the whole entry is about them, so any sentence with a physical word counts.
  const entry = opts.cardEntry ?? adv.cards.find((c) => c.type === 'character' && all.includes(c.name.toLowerCase()))?.entry ?? ''
  if (entry) add(sentencesOf(entry).filter((s) => PHYSICAL.test(s)).slice(0, 2))
  // The story's memory bank (`@shared/hindsight pictureMemory`): what it knows of their looks, the newest first.
  for (const f of opts.memory ?? []) {
    if (found.length >= 3) break
    add(PHYSICAL.test(f) ? [f] : [])
  }
  // The older memory: how they stand with the player, and the scenes it remembers.
  const rel = adv.memory?.relationships?.find((r) => all.includes(r.name.toLowerCase()) || all.some((k) => r.name.toLowerCase().split(/\s+/).includes(k)))
  if (rel?.text) add(sentencesOf(rel.text).filter((s) => PHYSICAL.test(s)).slice(0, 1))
  for (const s of adv.memory?.scenes ?? []) {
    if (found.length >= 3) break
    add(lookSentences(s.text, all, 1))
  }
  if (adv.plot?.plotEssentials) add(lookSentences(adv.plot.plotEssentials, all, 1))
  // The passages, the earliest first.
  for (const a of adv.actions ?? []) {
    if (found.length >= 3) break
    if (a.type === 'see') continue
    add(lookSentences(a.text, all, 1))
  }
  if (!found.length) return undefined
  // The same words twice (the card and the passage that introduces them): once, whatever the case.
  const phrases: string[] = []
  for (const p of found.flatMap((s) => lookPhrases(s, all))) {
    const k = p.toLowerCase().replace(/^(?:a|an|the)\s+/, '')
    if (phrases.some((q) => q.toLowerCase().includes(k))) continue
    for (let i = phrases.length - 1; i >= 0; i--) if (k.includes(phrases[i].toLowerCase().replace(/^(?:a|an|the)\s+/, ''))) phrases.splice(i, 1)
    phrases.push(p)
  }
  return phrases.length ? clip(phrases.join(', '), max) : undefined
}

/**
 * The parts of a sentence that say how someone looks ("Mira, a red-haired innkeeper with a scar across her cheek, wipes
 * down the bar." → "a red-haired innkeeper with a scar across her cheek"): what they do and where stay out of the prompt.
 */
export function lookPhrases(sentence: string, keys: string[] = []): string[] {
  const named = new RegExp(`^(?:${keys.filter((k) => k.length > 1).map(esc).join('|') || '(?!)'})\\b[\\s,]*`, 'iu')
  return sentence
    .replace(/[.!?]+$/, '')
    .split(/\s*(?:[,;:()]|—|–|\s-\s|\band\b(?=\s+(?:a|an|the|his|her|their|wears|wore|has|had|with)\b)|\bwho\b|\bwhile\b|\bas\b)\s*/i)
    .map((c) => c.trim().replace(named, '').replace(/^(?:she|he|they|it)\s+(?:is|was|has|had|are|were)\s+/i, '').replace(/^(?:she|he|they)\s+/i, '').trim())
    .filter((c) => c.length > 3 && PHYSICAL.test(c) && c.split(/\s+/).length <= 18)
}
