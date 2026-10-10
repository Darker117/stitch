// Exact dialogue for story stills and clips: the quoted lines (and *italic* thoughts) of a passage,
// verbatim, with who says them — voices.ts attribution first, the scene director's guess only where
// that can't tell — and, for clips, the lines spoken in each speaker's voice and joined into one
// timed track that H3 anchors from the first frame so the words are said exactly.
import type { Adventure, Asset, Character, CharacterVoice, ID, ShotLine, StoryAction } from '@shared/types'
import { encodeWav } from '@/components/audio'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { db } from '@/stores/db'
import { isCastCard, isRoleWord } from './cast'
import { castVoice, narratorOf } from './cast-voices'
import { cardKeys } from './context'
import { playerCharacter } from './player'
import { isPlayerAction, playerLine } from './text'
import { dialogueSegments } from './voices'

/** Someone in the story who can speak: a linked character, an unlinked character card, or the player. */
export interface Person {
  name: string
  keys: string[]
  characterId?: ID
  cardId?: ID
  player?: boolean
  character?: Character
}

/** A quote or thought found in the passage, numbered in reading order. */
export interface Quote {
  n: number
  text: string
  /** Offset of the text in the passage. */
  at: number
  kind: 'speech' | 'thought'
  /** The kind comes from the text itself (a thought tag or italics), not a guess. */
  sure: boolean
  speaker?: Person
  /** The text names the speaker in a tag ("…," Mira says / you ask) — no guess overrides it. */
  speakerSure: boolean
}

const SPEECH_VERB = /\b(?:say|says|said|ask|asks|asked|reply|replies|replied|whisper|whispers|whispered|shout|shouts|shouted|call|calls|called|mutter|mutters|muttered|answer|answers|answered|yell|yells|yelled|murmur|murmurs|murmured|cry|cries|cried|add|adds|added|snap|snaps|snapped|tell|tells|told)\b/i
const THOUGHT_VERB = /\b(?:think|thinks|thought|wonder|wonders|wondered|muse|muses|mused|tell yourself|tells (?:him|her|them)self|told (?:him|her|them)self)\b/i

function pseudo(id: string, name: string, description: string): Character {
  return { id, name, description, appearance: '', createdAt: 0, updatedAt: 0, sheet: {}, sheetDetail: 'compact', locked: false, tags: [] }
}

const bare = (s: string): string => s.trim().toLowerCase().replace(/^(?:the|a|an)\s+/, '')

/** A key that is only a title or a role ("captain", "the guard") names nobody in particular — unless it is their name. */
const roleOnly = (key: string, name: string): boolean => isRoleWord(key) && bare(key) !== bare(name)

/**
 * Everyone in the story who might speak. Cast members come first; two cards with one name are one person — the
 * character a card is linked to over an unlinked card, the user's own character over one a story made from its cards.
 */
export function storyPeople(adv: Adventure): Person[] {
  const out: Person[] = []
  for (const card of [...adv.cards.filter(isCastCard), ...adv.cards.filter((c) => !isCastCard(c))]) {
    if (card.type !== 'character' && !card.characterId) continue
    const c = card.characterId ? db.get('characters', card.characterId) : undefined
    const name = c?.name ?? card.name
    const keys = [...new Set([...cardKeys(card), ...(c ? [c.name.trim().toLowerCase()] : [])].filter((k) => k.length > 1 && !roleOnly(k, name)))]
    const have = out.find((p) => (c && p.characterId === c.id) || p.name.toLowerCase() === name.toLowerCase())
    if (have) {
      have.keys = [...new Set([...have.keys, ...keys])]
      if (c && (!have.characterId || (have.character?.fromStory && !c.fromStory))) Object.assign(have, { name: c.name, characterId: c.id, cardId: card.id, character: c })
      continue
    }
    out.push({ name, keys, characterId: c?.id, cardId: card.id, character: c ?? pseudo(`card:${card.id}`, card.name, card.entry) })
  }
  const pc = playerCharacter(adv)
  const pname = adv.player.name?.trim() || pc?.name || 'You'
  out.push({ name: pname, keys: [pname.toLowerCase()].filter((k) => k !== 'you'), characterId: pc?.id, player: true, character: pc ?? pseudo('player', pname, adv.player.persona ?? '') })
  return out
}

/** Words that make a name someone else ("Mira's mother", "the brother of Kael"). */
const KIN = '(?:mother|father|brother|sister|son|daughter|wife|husband|friend|cousin|uncle|aunt|grandmother|grandfather|servant|guard|master|mistress|lover|widow|child|children|men|people|family|ghost|spirit|voice|shadow|statue|portrait)'

/** Is `key` named in `name` as someone else ("Mira's mother", "the mother of Mira")? */
function relatedTo(name: string, key: string): boolean {
  const k = esc(key)
  return new RegExp(`(?<![\\p{L}\\p{N}_])${k}['’]s?\\s+\\p{L}`, 'iu').test(name) || new RegExp(`\\b${KIN}\\s+of\\s+(?:the\\s+)?${k}(?![\\p{L}\\p{N}_])`, 'iu').test(name)
}

/**
 * The person a name means: their name or one of their keys exactly; else the one person whose key is a whole word of
 * it ("Captain Kael" → Kael) or whose key it is a whole word of ("Kael" → "Kael Varn"). Titles and roles alone
 * ("the guard", "captain"), people named only in relation to someone ("Mira's mother") and names that fit two people
 * are nobody: they're painted from words.
 */
export function findPerson(people: Person[], name: string | undefined): Person | undefined {
  const n = bare(name ?? '')
  if (!n || /^(unknown|narrator|none|n\/a|someone|nobody)$/.test(n)) return undefined
  if (/^(you|player|the player|yourself|me|i)$/.test(n)) return people.find((p) => p.player)
  const exact = people.find((p) => bare(p.name) === n || p.keys.some((k) => bare(k) === n))
  if (exact) return exact
  if (isRoleWord(n)) return undefined
  const hits = people.filter((p) => !p.player && p.keys.some((k) => k.length > 2 && !isRoleWord(k) && ((wordRe(k).test(n) && !relatedTo(n, k)) || (n.length > 2 && wordRe(n).test(k)))))
  return hits.length === 1 ? hits[0] : undefined
}

/** What the passage reads as in the story (a player's `say` is "You say "…""). */
export function passageText(target: StoryAction): string {
  return isPlayerAction(target) && target.type !== 'see' ? playerLine(target.type, target.text) : target.text
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()

/**
 * Quotes and thoughts in reading order, each verbatim from the passage. Speech: "…" / “…”.
 * Thoughts: *…* or _…_ italics, or a quote tagged with think / wonder.
 */
export function extractQuotes(passage: string, people: Person[], target?: Pick<StoryAction, 'type'>): Quote[] {
  const found: { text: string; at: number; end: number; italic: boolean }[] = []
  for (const m of passage.matchAll(/["“]([^"“”\n]{1,1200})["”]/g)) {
    const text = m[1]
    if (!/[\p{L}\p{N}]/u.test(text)) continue
    found.push({ text: norm(text), at: (m.index ?? 0) + 1, end: (m.index ?? 0) + m[0].length, italic: false })
  }
  for (const m of passage.matchAll(/(?<![*_\w])([*_])(?![*_\s])([^*_\n]{2,600}?)(?<![\s*_])\1(?![*_\w])/g)) {
    const at = (m.index ?? 0) + 1
    if (found.some((f) => at >= f.at - 1 && at <= f.end)) continue
    const text = m[2]
    if (!/[\p{L}]{2,}/u.test(text) || text.split(/\s+/).length < 2) continue
    found.push({ text: norm(text.replace(/^["“]|["”]$/g, '')), at, end: at + m[0].length - 1, italic: true })
  }
  found.sort((a, b) => a.at - b.at)
  // voices.ts attribution for quoted speech: match its segments back to the quotes, in order.
  const speakers = people.filter((p) => !p.player && p.character).map((p) => ({ character: p.character!, keys: p.keys }))
  const segments = speakers.length ? dialogueSegments(passage, speakers) : []
  let si = 0
  const quotes: Quote[] = []
  for (const f of found) {
    let speaker: Person | undefined
    if (!f.italic) {
      for (let i = si; i < segments.length; i++) {
        if (norm(segments[i].text).includes(f.text)) {
          si = i
          const c = segments[i].speaker
          if (c) speaker = people.find((p) => p.character?.id === c.id)
          break
        }
      }
    }
    const tail = passage.slice(f.end, f.end + 60).split(/[.!?\n]|["“]/)[0] ?? ''
    const tail40 = tail.slice(0, 40)
    const paraStart = passage.lastIndexOf('\n', f.at) + 1
    const prevEnd = found.filter((x) => x.end <= f.at && x.end > paraStart).at(-1)?.end ?? paraStart
    const lead = passage.slice(Math.max(paraStart, f.at - 70), f.at - 1)
    const leadClause = lead.split(/[.!?]\s|["”]/).pop() ?? ''
    const speechTag = SPEECH_VERB.test(tail40)
    const thoughtTag = THOUGHT_VERB.test(tail40) || THOUGHT_VERB.test(leadClause)
    const kind: Quote['kind'] = f.italic || thoughtTag ? 'thought' : 'speech'
    let speakerSure = false
    if (YOU_TAG.test(tail) || YOU_LEAD.test(leadClause)) {
      // "…," you ask / You think: *…* — the player, which voices.ts leaves to the narrator.
      speaker = people.find((p) => p.player)
      speakerSure = true
    } else {
      // voices.ts reads a name right after a quote as its tag ("…" Mira said). After a full stop with no
      // speech verb that name starts the next sentence ("…No questions." Mira slides a coin): the speaker
      // is who the paragraph was about before the line.
      const next = firstNamed(tail.slice(0, 24), people)
      if (speaker && !speechTag && !thoughtTag && /[.…]$/.test(f.text) && next === speaker) speaker = lastNamed(passage.slice(prevEnd, f.at - 1), people)
      if (f.italic && !speaker) speaker = lastNamed(passage.slice(prevEnd, f.at - 1), people)
      speakerSure = !!speaker && (speechTag || thoughtTag) && speaker.keys.some((k) => wordRe(k).test(tail40))
    }
    if (kind === 'thought' && !speaker && /\byou\b/i.test(`${leadClause} ${tail.slice(0, 30)}`)) speaker = people.find((p) => p.player)
    quotes.push({ n: quotes.length + 1, text: f.text, at: f.at, kind, sure: f.italic || thoughtTag || speechTag, speaker, speakerSure })
  }
  // The player's own Say turn: every line is theirs.
  if (target?.type === 'say') for (const q of quotes) q.speaker = people.find((p) => p.player)
  return quotes
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const wordRe = (k: string, flags = 'iu'): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_])${esc(k)}(?![\\p{L}\\p{N}_])`, flags)
const YOU_TAG = new RegExp(`^\\W*(?:\\w+\\s+)?you\\s+(?:\\w+\\s+)?(?:${SPEECH_VERB.source}|${THOUGHT_VERB.source})`, 'i')
const YOU_LEAD = new RegExp(`\\byou\\s+(?:\\w+\\s+)?(?:${SPEECH_VERB.source}|${THOUGHT_VERB.source})[^.!?]*$`, 'i')

/** People named in `text`, in order (not the player). */
function named(text: string, people: Person[]): { p: Person; at: number }[] {
  const hits: { p: Person; at: number }[] = []
  for (const p of people) {
    if (p.player) continue
    for (const k of p.keys) for (const m of text.matchAll(wordRe(k, 'giu'))) hits.push({ p, at: m.index ?? 0 })
  }
  return hits.sort((a, b) => a.at - b.at)
}
const firstNamed = (text: string, people: Person[]): Person | undefined => named(text, people)[0]?.p
const lastNamed = (text: string, people: Person[]): Person | undefined => named(text, people).at(-1)?.p

/** Is `text` word for word in the passage (ignoring runs of whitespace)? */
export function verbatim(passage: string, text: string): boolean {
  return !!text.trim() && norm(passage).includes(norm(text))
}

// ─── Clip audio ──────────────────────────────────────────────────────────────

const LEAD = 0.35
const GAP = 0.3
const TAIL = 0.7
export const MAX_CLIP = 15
export const MIN_CLIP = 2

/** Seconds a line takes to say (or read, for a thought), when there's no audio to measure. */
export function lineSeconds(l: Pick<ShotLine, 'text' | 'kind'>): number {
  const words = l.text.split(/\s+/).filter(Boolean).length
  return l.kind === 'thought' ? Math.min(4, Math.max(1.6, words * 0.32)) : Math.max(0.8, words * 0.36 + 0.2)
}

/** Lay lines out in time (estimated), keeping only those that fit in a clip. */
export function estimateTimings(lines: ShotLine[]): { lines: ShotLine[]; duration: number } {
  let t = LEAD
  const out: ShotLine[] = []
  for (const l of lines) {
    const d = lineSeconds(l)
    if (out.length && t + d + TAIL > MAX_CLIP) break
    out.push({ ...l, start: round(t), end: round(t + d) })
    t += d + GAP
  }
  return { lines: out, duration: clampClip(t - GAP + TAIL) }
}

const round = (v: number): number => Math.round(v * 100) / 100
/** 2–15 s, rounded up to the half second so the last line's tail isn't cut. */
export const clampClip = (v: number): number => Math.min(MAX_CLIP, Math.max(MIN_CLIP, Math.ceil(v * 2 - 1e-6) / 2))

/** Who says a line, as `cast-voices.ts` reads them: the person the story knows (fresh — the card may have been linked since), else the name. */
export function lineSpeaker(line: ShotLine, people: Person[]): { name: string; characterId?: ID; player?: boolean; character?: Character } | undefined {
  const person = line.player ? people.find((p) => p.player) : (people.find((p) => !!line.characterId && p.characterId === line.characterId) ?? findPerson(people, line.speaker))
  return person ?? (line.speaker ? { name: line.speaker, characterId: line.characterId } : undefined)
}

/** The voice a line is spoken in: the speaker's own, a stand-in that is theirs for the story (`cast-voices.ts`), else the narrator's. */
async function voiceFor(adv: Adventure, line: ShotLine, people: Person[]): Promise<{ connectorId?: ID; voice: CharacterVoice; characterId?: ID; unusable?: string; own?: boolean }> {
  const who = lineSpeaker(line, people)
  const choice = who ? await castVoice(adv, who) : undefined
  return choice ? { ...choice, own: !choice.unusable && !choice.standIn } : narratorOf(adv)
}

export interface SpokenLines {
  /** The joined dialogue track (a WAV asset) — anchor it as the clip's audio guide, delete it after. */
  asset: Asset
  lines: ShotLine[]
  duration: number
  /** Speakers whose own voice couldn't be used for their lines, and why. */
  notes: string[]
}

/**
 * Speak the shot's lines, each in its speaker's voice (thoughts are silent beats while their bubble
 * shows), and join them into one track with a short lead-in. Lines that don't fit in a 15 s clip
 * are left out. Throws when no voice can speak (the caller then keeps the lines in the prompt only).
 */
export async function speakLines(adv: Adventure, lines: ShotLine[], opts: { delivery?: (l: ShotLine) => string | undefined } = {}): Promise<SpokenLines> {
  const pieces: { line: ShotLine; asset?: Asset }[] = []
  const made: Asset[] = []
  const people = storyPeople(adv)
  const notes: string[] = []
  const broken = new Set<string>()
  try {
    let budget = LEAD
    for (const line of lines) {
      if (pieces.length && budget + lineSeconds(line) + TAIL > MAX_CLIP + 1) break
      if (line.kind === 'thought') {
        pieces.push({ line })
        budget += lineSeconds(line) + GAP
        continue
      }
      const v = await voiceFor(adv, line, people)
      if (v.unusable) notes.push(v.unusable)
      const who = line.speaker ?? 'line'
      const say = (voice: { connectorId?: ID; voice: CharacterVoice }): Promise<Asset> =>
        invoke('voice:speak', {
          connectorId: voice.connectorId,
          text: line.text,
          voice: voice.voice,
          instructions: opts.delivery?.(line),
          name: `${adv.title} · ${who}`,
          projectId: adv.projectId,
          characterIds: v.characterId ? [v.characterId] : undefined
        })
      let asset: Asset
      if (v.own && !broken.has(who)) {
        try {
          asset = await say(v)
        } catch (err) {
          // Their own voice failed: this line (and their next ones) in the narrator's, so the clip still says it exactly.
          broken.add(who)
          notes.push(`${line.speaker ?? 'A character'}’s voice failed (${errorText(err)}) — the narrator said their lines.`)
          asset = await say(narratorOf(adv))
        }
      } else asset = await say(v.own ? narratorOf(adv) : v)
      made.push(asset)
      pieces.push({ line, asset })
      budget += (asset.duration ?? lineSeconds(line)) + GAP
    }
    if (!made.length) throw new Error('No spoken lines')
    // Decode, then place each piece: lead-in, the lines with a breath between, thoughts as silent beats.
    const decoder = new OfflineAudioContext(1, 1, 44100)
    const buffers = new Map<Asset, AudioBuffer>()
    for (const p of pieces) {
      if (!p.asset) continue
      const res = await fetch(fileUrl(p.asset.path))
      if (!res.ok) throw new Error(`Could not read ${p.asset.name}`)
      buffers.set(p.asset, await decoder.decodeAudioData(await res.arrayBuffer()))
    }
    const rate = Math.min(44100, Math.max(16000, ...[...buffers.values()].map((b) => b.sampleRate)))
    const timed: ShotLine[] = []
    const plan: { buffer: AudioBuffer; at: number }[] = []
    let t = LEAD
    for (const p of pieces) {
      const d = p.asset ? buffers.get(p.asset)!.duration : lineSeconds(p.line)
      if (timed.length && t + d + TAIL > MAX_CLIP) break
      if (p.asset) plan.push({ buffer: buffers.get(p.asset)!, at: t })
      timed.push({ ...p.line, start: round(t), end: round(t + d) })
      t += d + GAP
    }
    const total = Math.min(MAX_CLIP, t - GAP + TAIL)
    const ctx = new OfflineAudioContext(1, Math.max(1, Math.ceil(total * rate)), rate)
    for (const p of plan) {
      const src = ctx.createBufferSource()
      src.buffer = p.buffer
      src.connect(ctx.destination)
      src.start(p.at)
    }
    const data = (await ctx.startRendering()).getChannelData(0)
    const asset = await invoke('assets:saveBytes', encodeWav(data, rate), 'audio', 'wav', {
      source: 'voice',
      name: `${adv.title} · dialogue`,
      prompt: timed.map((l) => `${l.speaker ?? 'Someone'}: ${l.text}`).join('\n'),
      projectId: adv.projectId,
      duration: data.length / rate,
      tags: ['story-dialogue']
    })
    return { asset, lines: timed, duration: clampClip(total), notes: [...new Set(notes)] }
  } finally {
    for (const a of made) void invoke('assets:delete', a.id, true).catch(() => {})
  }
}
