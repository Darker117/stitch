// The living world — what makes the narrator's world move on its own (the user's OOC Apex reference: it sets the scene
// first, side characters act on their own motives and move the story without waiting on the player, it follows the
// story's own prompt closely, its formatting stays clean, fewer derailments).
//
// After each passage one structured call on the story model — the director, in the background while the player reads —
// says what the others are up to: everyone else present or close (what they want right now, how they feel, what they
// will do next on their own), what the world does if the player waits, the threads in play and whether the next passage
// opens somewhere new (`directionRequest` / `readDirection`). The read rides on that passage (`StoryAction.direction`,
// by its text's `textSig`, so Retry, Undo and each version of a passage have their own), and the next turn hands it to
// the narrator as private notes together with scene-first and the story's own rules (`directionNote`). `tidyPassage`
// takes back out what slips into a passage: leaked notes, a closing "What do you do?", a list of options, out-of-story
// remarks, a paragraph copied from the passage before. Pure.
//
// The same read suggests up to three replies for the player (OOC's suggested replies — `Direction.replies`): different
// things their character could do or say next, shown as chips under the newest passage. With the living world off and
// suggestions on, a light read asks for the replies alone (`light`).

export interface CastIntent {
  name: string
  /** What they want right now, concretely. */
  wants: string
  /** Their mood towards the player and the moment, in a few words. */
  feels?: string
  /** What they'll do next on their own if nobody stops them (never what the player does). */
  next: string
  /** Away, but doing something that will reach the player. */
  offstage?: boolean
}

export interface Direction {
  /** The passage text it was read from (`@shared/story-game textSig`). */
  sig: string
  /** Where the end of the passage happens. */
  place?: string
  /** The next passage opens in another place or time (the passage ends on the way there, or about to jump ahead). */
  nextScene?: boolean
  cast: CastIntent[]
  /** What the world does if the player does nothing. */
  pressure?: string
  /** Open threads in play (questions, promises, dangers). */
  threads?: string[]
  /** Up to 3 things the player could do or say next ("Ask Nina about the letter", "\"I'm not leaving.\""). */
  replies?: string[]
  /** A read for the replies alone (the living world was off): nothing in it for the narrator. */
  light?: boolean
  at: number
}

export const MAX_REPLIES = 3

const REPLIES_RULE = `- replies: up to ${MAX_REPLIES} short, different things the player character could do or say next, written the way the player would type them — an action starting with a verb ("Ask Nina about the letter") or a line of their speech in double quotes. Each a real choice that fits the moment and takes the story a different way (say one bold, one careful, one surprising), in the story's language. Never something that already happened, never more than one sentence.`

export const DIRECTION_CAST = 5
const CLIP = 220

export const DIRECTION_SYSTEM = `You are the director behind an interactive story. After each passage you note what everyone other than the player character is up to, so the narrator can let them act on their own in the next passage. You never write the story yourself.

Rules:
- cast: the people other than the player character who are present at the end of the passage or close enough to act soon — at most ${DIRECTION_CAST}, the most important first. Add someone who is away only when they are doing something that will reach the player soon (offstage: true).
  - wants: what they want right now, concretely (not a personality trait).
  - feels: their mood towards the player and the moment, a few words.
  - next: what they will do or say next on their own if nobody stops them — one specific action or line of talk that fits who they are and moves things along. Never what the player character does, says or decides.
- pressure: what the world does next if the player does nothing at all.
- place: where the end of the passage happens, as the story names it.
- nextScene: true when the passage ends with the player on their way somewhere else or about to jump ahead in time, so the next passage opens in a new place or time; otherwise false.
- threads: up to 3 open threads in play right now (questions unanswered, promises, dangers), a few words each.
- Only what the story gives: never invent people it hasn't brought in, never change what happened. A few words to one sentence each. Reply with the JSON object only.`

export const DIRECTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    cast: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, wants: { type: 'string' }, feels: { type: 'string' }, next: { type: 'string' }, offstage: { type: 'boolean' } },
        required: ['name', 'wants', 'next']
      }
    },
    pressure: { type: 'string' },
    place: { type: 'string' },
    nextScene: { type: 'boolean' },
    threads: { type: 'array', items: { type: 'string' } }
  },
  required: ['cast', 'pressure', 'place', 'nextScene']
}

export const REPLIES_SYSTEM = `You suggest replies for the player of an interactive story. After each passage you offer what their character could do or say next. You never write the story yourself.

Rules:
${REPLIES_RULE}
- Only what fits the story as it stands: no people it hasn't brought in. Reply with the JSON object only.`

const REPLIES_SCHEMA = { type: 'array', items: { type: 'string' }, maxItems: MAX_REPLIES }

export interface DirectionInput {
  passage: string
  /** The player's action that led to it ("> You draw your sword."). */
  action?: string
  /** A few passages before it. */
  recent?: string
  player?: string
  /** The story's people (character cards, the cast) by name, with a few words each. */
  people?: string[]
  /** The story's premise, short. */
  premise?: string
  /** What the director said after the passage before (people's wants carry on). */
  previous?: Direction
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

/**
 * The director's request. `world` (default on) = the living world's read; `replies` = suggested replies with it — or,
 * without the world, a light request for them alone.
 */
export function directionRequest(d: DirectionInput, opts: { world?: boolean; replies?: boolean } = {}): { system: string; prompt: string; schema: Record<string, unknown> } {
  const world = opts.world !== false
  if (!world) {
    const parts: string[] = []
    if (d.premise?.trim()) parts.push(`## The story\n${clip(d.premise.trim(), 900)}`)
    if (d.recent?.trim()) parts.push(`## Earlier\n${d.recent.trim()}`)
    if (d.action?.trim()) parts.push(`## The player's action${d.player ? ` (${d.player})` : ''}\n${d.action.trim()}`)
    parts.push(`## The newest passage\n${d.passage.trim()}`)
    parts.push(`The player character is ${d.player?.trim() || 'the one the story calls "you"'}.\nReply with JSON: { "replies": ["…", "…", "…"] }`)
    return { system: REPLIES_SYSTEM, prompt: parts.join('\n\n'), schema: { type: 'object', properties: { replies: REPLIES_SCHEMA }, required: ['replies'] } }
  }
  const parts: string[] = []
  if (d.premise?.trim()) parts.push(`## The story\n${clip(d.premise.trim(), 900)}`)
  if (d.people?.length) parts.push(`## Its people\n${d.people.slice(0, 16).map((p) => `- ${clip(p, 200)}`).join('\n')}`)
  if (d.previous?.cast.length) parts.push(`## Last time\n${d.previous.cast.map((c) => `- ${c.name}: wants ${c.wants}; was about to ${c.next}`).join('\n')}${d.previous.pressure ? `\nIf the player waited: ${d.previous.pressure}` : ''}`)
  if (d.recent?.trim()) parts.push(`## Earlier\n${d.recent.trim()}`)
  if (d.action?.trim()) parts.push(`## The player's action${d.player ? ` (${d.player})` : ''}\n${d.action.trim()}`)
  parts.push(`## The newest passage\n${d.passage.trim()}`)
  parts.push(
    `The player character is ${d.player?.trim() || 'the one the story calls "you"'} — never list them in cast.\nReply with JSON: { "cast": [{ "name": "…", "wants": "…", "feels": "…", "next": "…", "offstage": false }], "pressure": "…", "place": "…", "nextScene": false, "threads": ["…"]${opts.replies ? ', "replies": ["…", "…", "…"]' : ''} }`
  )
  if (!opts.replies) return { system: DIRECTION_SYSTEM, prompt: parts.join('\n\n'), schema: DIRECTION_SCHEMA }
  const schema = DIRECTION_SCHEMA as { properties: Record<string, unknown>; required: string[] }
  return {
    system: DIRECTION_SYSTEM.replace('\n- Only what the story gives:', `\n${REPLIES_RULE}\n- Only what the story gives:`),
    prompt: parts.join('\n\n'),
    schema: { ...DIRECTION_SCHEMA, properties: { ...schema.properties, replies: REPLIES_SCHEMA }, required: [...schema.required, 'replies'] }
  }
}

/** Suggested replies, read leniently: strings or { text } objects, no numbering, no empty or repeated ones, at most 3. */
export function readReplies(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\n+/) : []
  const out: string[] = []
  for (const x of list) {
    const o = x && typeof x === 'object' ? (x as Record<string, unknown>) : undefined
    let t = asStr(o ? (o.text ?? o.reply ?? o.action ?? o.option) : x)
      .replace(/^(\d+[.)]|[-*•]|option\s*\d+\s*[:.)-])\s*/i, '')
      .replace(/^>\s*/, '')
      .trim()
    if (!t || EMPTY.test(t)) continue
    if (t.length > 160) t = clip(t, 160)
    if (out.some((y) => y.toLowerCase() === t.toLowerCase())) continue
    out.push(t)
    if (out.length >= MAX_REPLIES) break
  }
  return out
}

const asObj = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined)
const asStr = (x: unknown): string => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : typeof x === 'number' ? String(x) : '')
const asBool = (x: unknown): boolean | undefined => (typeof x === 'boolean' ? x : typeof x === 'string' ? (/^(true|yes|y|1)$/i.test(x.trim()) ? true : /^(false|no|n|0)$/i.test(x.trim()) ? false : undefined) : undefined)
const EMPTY = /^(none|nothing|n\/a|na|null|unknown|-|—|\.\.\.|…)$/i

/** The player by any name the director may give them. */
function isPlayer(name: string, player?: string): boolean {
  const n = name.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').trim()
  if (!n || /^(you|the player|player|protagonist|the protagonist|player character|the player character|me|myself)$/.test(n)) return true
  const p = player?.toLowerCase().trim()
  return !!p && (n === p || n.split(' ')[0] === p.split(' ')[0])
}

/** The director's reply, read leniently: other keys for the cast, names without the player, strings clipped. Null = nothing usable. */
export function readDirection(raw: unknown, sig: string, at: number, player?: string, opts: { light?: boolean } = {}): Direction | null {
  const obj = asObj(raw)
  if (!obj) return null
  const replies = readReplies(obj.replies ?? obj.suggestions ?? obj.options ?? obj.choices)
  if (opts.light) return replies.length ? { sig, cast: [], replies, light: true, at } : null
  const list = [obj.cast, obj.characters, obj.npcs, obj.people, obj.others].find(Array.isArray) as unknown[] | undefined
  const cast: CastIntent[] = []
  const seen = new Set<string>()
  for (const x of list ?? []) {
    const o = asObj(x)
    if (!o) continue
    const name = asStr(o.name ?? o.character ?? o.who)
    const wants = asStr(o.wants ?? o.want ?? o.goal ?? o.motive)
    const next = asStr(o.next ?? o.action ?? o.will ?? o.plan ?? o.does)
    if (!name || isPlayer(name, player) || seen.has(name.toLowerCase()) || (!wants && !next)) continue
    seen.add(name.toLowerCase())
    const feels = asStr(o.feels ?? o.mood ?? o.feeling)
    const off = asBool(o.offstage ?? o.away)
    cast.push({ name: clip(name, 60), wants: clip(wants || '—', CLIP), ...(feels && !EMPTY.test(feels) ? { feels: clip(feels, 80) } : {}), next: clip(next || '—', CLIP), ...(off ? { offstage: true } : {}) })
    if (cast.length >= DIRECTION_CAST) break
  }
  const pressure = asStr(obj.pressure ?? obj.ifWaits ?? obj.world)
  const place = asStr(obj.place ?? obj.location ?? obj.where)
  const threads = (Array.isArray(obj.threads) ? obj.threads : []).map(asStr).filter((t) => t && !EMPTY.test(t)).slice(0, 3).map((t) => clip(t, 120))
  const nextScene = asBool(obj.nextScene ?? obj.newScene ?? obj.sceneChange)
  if (!cast.length && !pressure && !place && !replies.length) return null
  return {
    sig,
    cast,
    ...(replies.length ? { replies } : {}),
    ...(place && !EMPTY.test(place) ? { place: clip(place, 100) } : {}),
    ...(nextScene ? { nextScene: true } : {}),
    ...(pressure && !EMPTY.test(pressure) ? { pressure: clip(pressure, CLIP) } : {}),
    ...(threads.length ? { threads } : {}),
    at
  }
}

// ─── What the narrator is told ───────────────────────────────────────────────

/** The player's action takes the story somewhere else or ahead in time (the next passage opens a new scene). */
export function movesScene(action: string | undefined): boolean {
  const t = action?.toLowerCase() ?? ''
  if (!t.trim()) return false
  if (/\b(next (morning|day|night|evening|week)|the following (day|morning|night)|(hours|days|weeks|a while) later|later that (day|night|evening)|time ?skip|skip ahead|fast[- ]forward)\b/.test(t)) return true
  const verb = /\b(go(?:es)?|went|head(?:s|ed)?|walk(?:s|ed)?|run(?:s)?|ran|ride(?:s)?|rode|drive(?:s)?|drove|travel(?:s|led)?|return(?:s|ed)?|leave(?:s)?|left|enter(?:s|ed)?|step(?:s|ped)?|climb(?:s|ed)?|board(?:s|ed)?|fl(?:y|ies|ew)|sail(?:s|ed)?|follow(?:s|ed)?|make (?:my|your|our|his|her|their) way|set off|set out)\b/
  const where = /\b(to|into|toward|towards|inside|outside|out of|home|back to|through the (?:door|gate|portal))\b/
  return verb.test(t) && where.test(t)
}

const RULES_MAX = 700

/**
 * The private notes for the next passage: what the others want and will do, what happens if the player waits, open
 * threads, scene-first when a new scene opens, and the story's own rules restated (short ones word for word). Empty
 * when there's nothing to say.
 */
export function directionNote(d: { direction?: Direction; newScene?: boolean; rules?: string; player?: string; playOut?: boolean }): string {
  const lines: string[] = []
  const dir = d.direction
  if (dir?.cast.length) {
    lines.push('Others this beat:')
    for (const c of dir.cast) lines.push(`- ${c.name}${c.offstage ? ' (away)' : ''} — wants ${c.wants}${c.feels ? `; feels ${c.feels}` : ''}. On their own next: ${c.next}`)
  }
  if (dir?.pressure) lines.push(`If the player waits: ${dir.pressure}`)
  if (dir?.threads?.length) lines.push(`Open threads: ${dir.threads.join('; ')}.`)
  if (d.newScene) lines.push('This passage opens a new scene: begin with the place — what can be seen, heard and smelled, the light, who is there — before anyone speaks.')
  if (dir?.cast.length) lines.push(`Let the others act on their own wants: at least one of them does or says something unprompted that moves things. ${d.playOut === false ? `Never act, speak, think or decide for ${d.player?.trim() || 'the player'}.` : `Play out ${d.player?.trim() || 'the player'}'s turn as written, but never give them new words, choices or moves of their own.`}`)
  const rules = d.rules?.trim()
  if (rules) lines.push(rules.length <= RULES_MAX ? `This story's own rules come first:\n${rules}` : "This story's own instructions (in the system prompt) come first: follow its format, tone and rules exactly.")
  if (!lines.length) return ''
  return `[Private notes for this passage — never mention them, quote them or show these labels.\n${lines.join('\n')}]`
}

// ─── Tidy ────────────────────────────────────────────────────────────────────

/** What the story's own instructions ask for, which the tidy pass then leaves alone. */
export interface TidyRules {
  /** The story wants options / choices / a question to the player at the end. */
  options?: boolean
  /** The story wants headings (chapters, a status heading…). */
  headings?: boolean
}

/** What a story's own instructions (and premise) allow that the tidy pass would otherwise take out. */
export function tidyRules(own: string): TidyRules {
  return {
    options: /\b(options?|choices?|choose|what (?:do|will) you do|numbered|a list of (?:actions|moves))\b/i.test(own),
    headings: /\b(headings?|chapter titles?|## |markdown)\b/i.test(own)
  }
}

const LEAK = /^\s*\[?\s*(private notes|others this beat|if the player waits|open threads|director'?s? notes?|narrator'?s? notes?|on their own next)\b/i
const META = /^\s*[([]?\s*(ooc|out of character|author'?s? note|note to (?:the )?(?:player|reader)|as an ai|i(?:'m| am) (?:sorry|an ai)|disclaimer)\b/i
// The narrator's own closing question (a character's quoted question ends on its quote mark, so it never matches).
const ASK = /(?<=^|[.!?…"”’)\]*]\s+|\n)\*{0,2}(?:what (?:do|will|would|should) you (?:do|say|choose)(?: next| now)?|how (?:do|will|would) you (?:respond|react|proceed|answer)|what(?:'s| is) your (?:next )?(?:move|choice|decision)|do you [^.?!\n"”]{1,60},? or [^.?!\n"”]{1,60})\?\*{0,2}\s*$/i
const OPTIONS_HEAD = /^\s*(?:\*{0,2})(options|choices|you (?:could|can|may)|possible actions|what (?:do|will) you do)\b[^\n]*:?\s*(?:\*{0,2})\s*$/i
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)]|[a-d][.)]|\[[a-d1-9]\])\s+\S/i

const para = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Take back out what slipped into a passage: the director's notes, out-of-story remarks, headings (unless the story
 * wants them), a closing question to the player and a list of options (unless the story wants them), and paragraphs
 * copied word for word from the passage before. Fenced blocks (a status box) stay as written. Never returns empty when
 * the passage had text.
 */
export function tidyPassage(text: string, opts: { previous?: string; rules?: TidyRules } = {}): string {
  const rules = opts.rules ?? {}
  const fences: string[] = []
  let t = text.replace(/```[^\n`]*\n[\s\S]*?\n?```/g, (m) => `\u0000${fences.push(m) - 1}\u0000`)
  let lines = t.split('\n')
  lines = lines.filter((l) => !LEAK.test(l) && !META.test(l) && (rules.headings || !/^\s*#{1,6}\s+\S/.test(l)))
  // A trailing list of options (and the line that introduces it).
  if (!rules.options) {
    let end = lines.length
    while (end > 0 && !lines[end - 1].trim()) end--
    let start = end
    while (start > 0 && LIST_ITEM.test(lines[start - 1])) start--
    if (end - start >= 2) {
      let cut = start
      while (cut > 0 && !lines[cut - 1].trim()) cut--
      if (cut > 0 && (OPTIONS_HEAD.test(lines[cut - 1]) || /\?\s*$/.test(lines[cut - 1]))) cut--
      lines = lines.slice(0, cut)
    }
  }
  t = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  // A closing question to the player ("What do you do?").
  if (!rules.options) {
    for (let k = 0; k < 2; k++) {
      const m = t.match(ASK)
      if (!m || m.index === undefined) break
      const cut = t.slice(0, m.index).trimEnd()
      // Never strip the passage down to nothing (a status box alone isn't a passage).
      if (!cut.replace(/\u0000\d+\u0000/g, '').trim()) break
      t = cut
    }
  }
  // Paragraphs copied from the passage before (models loop on their last reply).
  if (opts.previous?.trim()) {
    const before = new Set(opts.previous.split(/\n\s*\n/).map(para).filter((p) => p.length > 60))
    const paras = t.split(/\n\s*\n/)
    const kept = paras.filter((p) => !before.has(para(p)))
    if (kept.length && kept.length < paras.length) t = kept.join('\n\n')
  }
  t = t.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => fences[+i] ?? '').trim()
  return t || text.trim()
}
