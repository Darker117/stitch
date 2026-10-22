// Full-cast narration. The narrator reads the telling — "He picked up the sword and says" — and each quoted
// line is read by whoever says it, in their own voice: "I am your new king!". Who says what comes from the text
// itself (`dialogue.ts`: dialogue tags, "you say"), then the scene director's reading when the turn has a shot,
// and for lines that are still unclear the story model is asked once. Voices: `cast-voices.ts` (their own, else
// a stand-in that stays theirs). The pieces are spoken several at a time and joined into one clip. A character's own
// voice that can't be used (no engine makes it, or it fails while speaking) gives only their lines to the narrator —
// the rest of the cast keeps their voices — and `notes` say why. Voices that perform ElevenLabs audio tags (Eleven v3 /
// v4) get the passage performed first (`performNarration`): the story model adds "[whispers]", "[laughs]", "[short
// pause]"… where the delivery turns, without changing a word.
import type { Adventure, Asset, ID, StoryAction } from '@shared/types'
import { errorText, invoke, parseJsonLoose } from '@/lib/api'
import type { LlmChoice } from '@/lib/llm'
import { useOffline } from '@/lib/offline'
import { joinAudio } from '@/lib/voice-refs'
import { performPieces, performScript, tagVoice, type Complete } from '@/lib/perform'
import { castVoice, namedCharacter, narratorOf, type VoiceChoice } from './cast-voices'
import { extractQuotes, findPerson, storyPeople, type Person, type Quote } from './dialogue'
import { complete, storyModel } from './llm'
import { helperEffort } from './thinking'

export interface NarrationPiece {
  text: string
  /** Who reads it; unset = the narrator. */
  speaker?: string
  choice?: VoiceChoice
  /** How it's said ("whispering"), from the dialogue tag. */
  delivery?: string
}

export interface NarrationPlan {
  /** Empty = narrate plainly (nobody but the narrator has a voice that can be used — see `notes`). */
  pieces: NarrationPiece[]
  characterIds: ID[]
  /** Characters whose own voice couldn't be used, and why. */
  notes: string[]
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()

const DELIVERY: [RegExp, string][] = [
  [/\bwhisper|\bunder (?:his|her|their|your) breath|\bhush/i, 'whispering, hushed'],
  [/\bshout|\byell|\bscream|\bbellow|\broar|\bbark/i, 'shouting'],
  [/\bmutter|\bmumbl|\bgrumbl/i, 'muttering under their breath'],
  [/\bsob|\bweep|\bchok|\btearful|\bcries\b|\bcried\b/i, 'tearful, voice breaking'],
  [/\blaugh|\bchuckl|\bgiggl|\bgrin/i, 'amused, laughing'],
  [/\bgrowl|\bsnarl|\bhiss|\bspat\b|\bspits\b/i, 'low and angry'],
  [/\bsigh/i, 'sighing, weary'],
  [/\bsnap|\bbristl/i, 'sharp, irritated'],
  [/\bplead|\bbeg\b|\bbegs\b|\bbegged/i, 'pleading'],
  [/\bgasp|\bstammer|\bstutter/i, 'breathless, shaken'],
  [/\bmurmur|\bsoftly|\bgently|\bquietly/i, 'soft and quiet'],
  [/\bcoldly|\bicily|\bflatly/i, 'cold and flat'],
  [/\bproclaim|\bdeclar|\bannounc/i, 'loud and proud, declaring']
]

/** How a line is delivered, read from the words around it ("…," she whispers). */
export function deliveryOf(around: string): string | undefined {
  return DELIVERY.find(([re]) => re.test(around))?.[1]
}

const asked = new Map<string, Record<number, string>>()

/** Ask the story model who says the numbered lines the text doesn't tag. Never throws; {} when it can't say. */
async function askSpeakers(adv: Adventure, passage: string, recent: string, quotes: Quote[], people: Person[], llm: LlmChoice | undefined): Promise<Record<number, string>> {
  const key = `${adv.id}\u0000${passage}`
  const hit = asked.get(key)
  if (hit) return hit
  const names = people.map((p) => (p.player ? `you (the player${p.name && p.name !== 'You' ? `, ${p.name}` : ''})` : p.name))
  try {
    const reply = await complete({
      system: 'You read a passage of an interactive story and say who speaks each numbered line of dialogue. Judge only from the text: dialogue tags, who was just addressed, who would say such a thing. Reply with a single JSON object only — no prose, no code fences.',
      prompt: [
        `PEOPLE IN THE STORY: ${names.join('; ')}`,
        recent ? `JUST BEFORE:\n${recent}` : '',
        `PASSAGE:\n"""\n${passage.slice(0, 3200)}\n"""`,
        `LINES:\n${quotes.map((q) => `${q.n}. "${q.text.slice(0, 160)}"`).join('\n')}`,
        'Return {"speakers": {"<line number>": "<a name from PEOPLE, \\"you\\", or \\"unknown\\" for someone else>"}} with one entry per line.'
      ]
        .filter(Boolean)
        .join('\n\n'),
      json: true,
      temperature: 0.1,
      maxTokens: 120 + quotes.length * 24,
      llm: llm ?? storyModel(adv),
      effort: helperEffort(adv.settings, 'speakers')
    })
    const raw = parseJsonLoose<{ speakers?: Record<string, unknown> }>(reply)
    const out: Record<number, string> = {}
    for (const [n, who] of Object.entries(raw?.speakers ?? raw ?? {})) if (typeof who === 'string' && Number(n) > 0) out[Number(n)] = who
    // Nothing usable isn't an answer: the next narration of this passage asks again.
    if (Object.keys(out).length) asked.set(key, out)
    if (asked.size > 40) asked.delete(asked.keys().next().value as string)
    return out
  } catch (err) {
    console.warn('[stories] could not ask who speaks, using the text’s own reading', err)
    return {}
  }
}

const QUOTE = /["“]([^"“”\n]{1,1200})["”]/g

/** Narrator text between lines: emphasis marks gone, no stray punctuation left from the quote it followed. */
function tidy(s: string): string {
  return norm(s.replace(/(?<![\p{L}\p{N}])[*_]+|[*_]+(?![\p{L}\p{N}])/gu, '')).replace(/^[\s,;:.!?—–-]+(?=\p{L})/u, '')
}

/**
 * Work out who reads what. null when nothing is spoken by anyone but the narrator (the caller then narrates plainly).
 * `ask` wraps the model call (a text step of the story's plan).
 */
export async function planNarration(
  adv: Adventure,
  target: StoryAction,
  text: string,
  opts: { ask?: <T>(fn: () => Promise<T>) => Promise<T>; llm?: LlmChoice; recent?: string } = {}
): Promise<NarrationPlan | null> {
  if (!/["“]/.test(text)) return null
  const people = storyPeople(adv)
  const quotes = extractQuotes(text, people, target)
  const spans = [...text.matchAll(QUOTE)].map((m) => ({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, q: quotes.find((q) => q.at === (m.index ?? 0) + 1) })).filter((s) => s.q)
  if (!spans.length) return null

  // A speaker the story has no card for who is one of the user's own characters (by name): they speak as that character.
  const byName = (name: string | undefined): Person | undefined => {
    const c = name ? namedCharacter(adv, name) : undefined
    return c ? { name: c.name, keys: [c.name.toLowerCase()], characterId: c.id, character: c } : undefined
  }
  // Who says each line: the text's own tag, then the director's reading of this turn, then the text's best guess.
  const who = new Map<number, Person | undefined>()
  const unsure: Quote[] = []
  for (const { q } of spans) {
    if (!q) continue
    const shot = target.shot?.lines.find((l) => norm(l.text) === q.text)
    const directed = shot ? (shot.player ? people.find((p) => p.player) : (people.find((p) => !!shot.characterId && p.characterId === shot.characterId) ?? findPerson(people, shot.speaker) ?? byName(shot.speaker))) : undefined
    if (q.speakerSure) who.set(q.n, q.speaker)
    else if (directed) who.set(q.n, directed)
    else {
      who.set(q.n, q.speaker)
      unsure.push(q)
    }
  }
  // Lines nobody is tagged for, when it matters (several people around, or no guess at all): ask the story model once.
  const others = people.filter((p) => !p.player)
  if (unsure.length && others.length && (unsure.some((q) => !q.speaker) || others.length > 1) && !useOffline.getState().slowText) {
    const run = opts.ask ?? (<T,>(fn: () => Promise<T>): Promise<T> => fn())
    const said = await run(() => askSpeakers(adv, text, opts.recent ?? '', unsure, people, opts.llm))
    for (const q of unsure) {
      const name = said[q.n]
      if (!name) continue
      if (/^(unknown|someone|narrator|none|n\/a)$/i.test(name.trim())) who.set(q.n, undefined)
      else {
        const p = findPerson(people, name.replace(/\s*\(.*\)$/, '')) ?? byName(name.replace(/\s*\(.*\)$/, ''))
        if (p) who.set(q.n, p)
      }
    }
  }

  const pieces: NarrationPiece[] = []
  const push = (t: string, speaker?: string, choice?: VoiceChoice, delivery?: string): void => {
    const clean = choice ? norm(t) : tidy(t)
    if (!/[\p{L}\p{N}]/u.test(clean)) return
    const last = pieces[pieces.length - 1]
    const same = last && (last.choice ? !!choice && last.speaker === speaker && last.delivery === delivery : !choice)
    if (same) last.text = `${last.text} ${clean}`
    else pieces.push({ text: clean, speaker: choice ? speaker : undefined, choice, delivery })
  }
  let cursor = 0
  for (const s of spans) {
    const q = s.q!
    const person = who.get(q.n)
    const choice = person ? await castVoice(adv, person) : undefined
    push(text.slice(cursor, s.at))
    if (choice) {
      // "…," she whispers — or — She leans in and whispers, "…"
      const tail = text.slice(s.end, s.end + 70).split(/[.!?\n]|["“]/)[0] ?? ''
      const lead = text.slice(Math.max(0, s.at - 70), s.at).split(/[.!?\n]|["”]/).pop() ?? ''
      push(q.text, person!.name, choice, deliveryOf(tail) ?? deliveryOf(lead))
    } else push(text.slice(s.at, s.end).replace(/^["“]|["”]$/g, ''))
    cursor = s.end
  }
  push(text.slice(cursor))
  const notes = [...new Set(pieces.map((p) => p.choice?.unusable).filter((n): n is string => !!n))]
  // Nobody's own voice can be used: the narrator reads it all (as one piece), and the notes say why.
  if (!pieces.some((p) => p.choice && !p.choice.unusable) || pieces.length > MAX_PIECES) return notes.length ? { pieces: [], characterIds: [], notes } : null
  return { pieces, characterIds: [...new Set(pieces.map((p) => p.choice?.characterId).filter((x): x is ID => !!x))], notes }
}

/** The story model as a `Complete` for performing (its helper effort for "who says what"). */
function storyComplete(adv: Adventure, llm: LlmChoice | undefined): Complete {
  return (system, prompt, maxTokens) => complete({ system, prompt, maxTokens, temperature: 0.5, llm: llm ?? storyModel(adv), effort: helperEffort(adv.settings, 'speakers') })
}

/**
 * Perform a passage for voices that take audio tags. With a cast plan: the pieces read by such a voice get tags (one
 * call; the delivery read from a dialogue tag then rides inside the text). Plain narration (`plan` null): the whole text,
 * when the narrator's voice takes them. Returns the plan with performed pieces, or the performed text; unchanged when
 * no voice takes tags, offline, or the model's version changed the words.
 */
export async function performNarration(
  adv: Adventure,
  text: string,
  plan: NarrationPlan | null,
  opts: { ask?: <T>(fn: () => Promise<T>) => Promise<T>; llm?: LlmChoice } = {}
): Promise<{ plan: NarrationPlan | null; text: string }> {
  if (useOffline.getState().slowText) return { plan, text }
  const narrator = narratorOf(adv)
  const run = opts.ask ?? (<T,>(fn: () => Promise<T>): Promise<T> => fn())
  const about = `a passage of the interactive story “${adv.title}”, read aloud`
  try {
    if (!plan?.pieces.length) {
      if (!tagVoice(narrator.connectorId)) return { plan, text }
      const done = await run(() => performScript(text, storyComplete(adv, opts.llm), about))
      return { plan, text: done.text }
    }
    const tagged = plan.pieces.map((p, i) => ({ p, i, own: !!p.choice && !p.choice.unusable })).filter(({ p, own }) => tagVoice(own && p.choice ? p.choice.connectorId : narrator.connectorId))
    if (!tagged.length) return { plan, text }
    const performed = await run(() =>
      performPieces(
        tagged.map(({ p }) => ({ text: p.text, who: p.speaker ? `${p.speaker}${p.delivery ? `, ${p.delivery}` : ''}` : 'Narrator' })),
        storyComplete(adv, opts.llm),
        about
      )
    )
    const pieces = plan.pieces.map((p) => ({ ...p }))
    tagged.forEach(({ i }, k) => {
      if (performed[k] && performed[k] !== pieces[i].text) pieces[i].text = performed[k]
    })
    return { plan: { ...plan, pieces }, text }
  } catch (err) {
    console.warn('[stories] performing the narration failed, reading it as written', err)
    return { plan, text }
  }
}

const MAX_PIECES = 80
/** Pieces spoken at once: cloud voices and the CPU engine overlap with the GPU one (which takes its own in turn). */
const AT_ONCE = 3

/**
 * Speak the plan's pieces (a few at a time, in order) and join them into one narration clip. A character's voice that
 * fails gives that character's lines to the narrator (said the same way) and adds a note; only a narrator failure throws.
 */
export async function speakNarration(adv: Adventure, target: StoryAction, text: string, plan: NarrationPlan): Promise<{ assets: Asset[]; notes: string[] }> {
  const narrator = narratorOf(adv)
  const made: (Asset | undefined)[] = plan.pieces.map(() => undefined)
  const notes = [...plan.notes]
  /** Speakers whose own voice failed this time: their other lines go straight to the narrator. */
  const broken = new Set<string>()
  let next = 0
  let failed: unknown
  const say = (p: NarrationPiece, own: boolean): Promise<Asset> =>
    invoke('voice:speak', {
      connectorId: own && p.choice ? p.choice.connectorId : narrator.connectorId,
      text: p.text,
      voice: own && p.choice ? p.choice.voice : narrator.voice,
      instructions: p.delivery,
      name: `${adv.title} · ${p.speaker ?? 'narration'}`,
      // Pieces belong to the turn too: they're its narration if they can't be joined.
      origin: { type: 'adventure', id: adv.id, sub: target.id },
      projectId: adv.projectId,
      characterIds: p.choice?.characterId ? [p.choice.characterId] : undefined
    })
  const worker = async (): Promise<void> => {
    while (next < plan.pieces.length && !failed) {
      const i = next++
      const p = plan.pieces[i]
      const own = !!p.choice && !p.choice.unusable && !broken.has(p.speaker ?? '')
      try {
        made[i] = await say(p, own)
      } catch (err) {
        if (!own) {
          failed = err
          continue
        }
        // Their voice failed (engine off, out of memory…): the narrator reads their lines, the rest of the cast keeps theirs.
        broken.add(p.speaker ?? '')
        notes.push(`${p.speaker ?? 'A character'}’s voice failed (${errorText(err)}) — the narrator read their lines.`)
        try {
          made[i] = await say(p, false)
        } catch (err2) {
          failed = err2
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, plan.pieces.length) }, worker))
  const pieces = made.filter((a): a is Asset => !!a)
  const drop = (): void => {
    for (const p of pieces) void invoke('assets:delete', p.id, true).catch(() => {})
  }
  if (failed) {
    drop()
    throw failed
  }
  // Engines that spoke a voice some other way than asked ("Kokoro can't clone voices — used a preset voice").
  for (const [i, a] of made.entries()) {
    const p = plan.pieces[i]
    const note = typeof a?.params?.note === 'string' ? a.params.note : ''
    if (p.choice && !p.choice.unusable && !p.choice.standIn && /can't|cannot|isn't|used (?:a|the)/i.test(note)) notes.push(`${p.speaker ?? 'A character'}: ${note}`)
  }
  try {
    const { bytes, duration } = await joinAudio(pieces, { gap: 0.16 })
    const asset = await invoke('assets:saveBytes', bytes, 'audio', 'wav', {
      source: 'voice',
      name: `${adv.title} · narration`,
      prompt: text,
      origin: { type: 'adventure', id: adv.id, sub: target.id },
      projectId: adv.projectId,
      characterIds: plan.characterIds,
      duration,
      params: { voices: plan.pieces.map((p) => p.speaker ?? 'Narrator'), ...(notes.length ? { voiceNotes: [...new Set(notes)] } : {}) }
    })
    drop()
    return { assets: [asset], notes: [...new Set(notes)] }
  } catch (err) {
    // Couldn't join them here: keep the pieces, in order, as the passage's narration.
    console.warn('[stories] joining narration failed', err)
    return { assets: pieces, notes: [...new Set(notes)] }
  }
}
