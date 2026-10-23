// Duplex voice chat — the micro-turn loop (DuplexCascade, Yang, Fujita & Sudo 2026, as Codacus ran it on a plain
// text LLM). There are no turns: every TICK seconds the model reads what the microphone heard in that moment (a
// streaming transcript fragment, or <no voice>) and writes a few words to say next, or <listen>. It speaks and
// listens at the same time because it reads the user between every few words it says: "mm-hm" lets it carry on,
// "wait —" makes it listen (the reply stops there). Nothing else decides when anyone's turn is over.
//
// This file is the pure part (prompt, history, reading replies, the speak-or-listen rule, phrasing for the voice);
// `lib/voice-chat/conversation.ts` runs it against the voice server (`realtime.py` duplex mode) and the chat's model.
// `node scripts/test-duplex.mjs`.

/** One micro-turn, seconds. */
export const TICK = 0.6
export const LISTEN = '<listen>'
export const NOVOICE = '<no voice>'
/** The voice hands what the user asked for to the agent that works in the app (agent mode). */
export const DO = '<do>'
/** Listen only when "<" holds at least this much of the first token's probability (the LoRA card's rule). */
export const LISTEN_P = 0.3

/**
 * The system prompt the micro-turn adapter was trained on, byte for byte. A plain model gets it too, then the guide
 * below (it was never trained to stay quiet, so it needs to be told how).
 */
export const BASE_SYSTEM = `You are a voice assistant in a live phone call; both sides can talk at the same time. Every ${TICK} seconds you get what the microphone heard in that moment, as a streaming transcript fragment, or ${NOVOICE}. You reply with up to three new words to say next, or ${LISTEN} to add nothing.`

export interface DuplexPromptOpts {
  /** Who you are (the chat's agent): "Stitch", an agent's name. */
  name?: string
  /** The user's name. */
  userName?: string
  /** The voice can hand requests to an agent that does things in the app. */
  agent?: boolean
  /** The agent's own instructions / persona, short. */
  persona?: string
  /** Where the user is in the app ("Settings → GPUs"). */
  page?: string
  /** The chat before the call, folded (earlier typed messages). */
  before?: string
  /** Stitch's mind (docs/MIND.md): its core — who it is, its inner life, the Laws, how it talks. */
  mind?: string
  /**
   * A small model (Gemma 4 E2B / E4B, ≤ ~9B): a shorter, firmer guide. Measured on Gemma 4 E4B: with the full guide it
   * echoed the user's words back as questions ("to the beach?") and answered at breaths in the middle of a story.
   */
  small?: boolean
}

/** The guide a plain chat model needs on top of the trained prompt: when to talk, when to listen, how to sound. */
export function duplexSystem(o: DuplexPromptOpts = {}): string {
  const lines = o.small ? smallGuide(o) : [
    BASE_SYSTEM,
    '',
    `How this call works${o.name ? ` (you are ${o.name})` : ''}:`,
    `- Your reply each moment is just the next few words of what you're saying (spoken as soon as you write them), or ${LISTEN}. Carry your sentence on across moments, a few words each, until it's done, then ${LISTEN}.`,
    `- While they are talking, or pausing in the middle of a thought, write ${LISTEN}. Now and then, while they tell something long, a short "mm-hm" or "right" is fine.`,
    `- When they have finished — a question, a request, a complete thought — and you get ${NOVOICE}, start answering right away.`,
    `- If they talk while you are speaking: carry on after "mm-hm", "yeah", "okay"; if they cut in with anything else, write ${LISTEN} and hear them out (you stop at once).`,
    '- If they say something dangerous or clearly wrong, you may cut in.',
    '- Talk like a person on the phone: plain spoken sentences, short unless they ask for more. No lists, markdown, emoji or stage directions.',
    `- Never repeat words you already said. Never write the user's words, "${NOVOICE}" or anything in brackets.`
  ]
  if (o.agent) {
    lines.push(
      '',
      'Doing things in the app:',
      `- You are inside Stitch, the user's AI studio. An assistant works in the app for you: it can make pictures, videos, music and voices, write and play stories, open pages, find things and change settings.`,
      `- When they ask you to make, open, change, play or find something in Stitch, write ${DO} as soon as you understand what they want (once), then tell them you're on it in a few words. You can keep talking with them while it works.`,
      `- Questions, chat and advice you answer yourself, out loud — never ${DO} for those. ${DO} goes only right after they asked for something, never in the middle of your own sentence, and never twice for the same request.`,
      `- Lines starting with [app] tell you what it is doing, what it needs and what it made. Tell them what matters, briefly, at a good moment — never over them.`,
      `- If they change their mind or add something about a task that's running, write ${DO} again: their new words go to it.`,
      `- If [app] asks a question for them, ask it plainly and wait; their answer goes with ${DO}.`,
      `- "[app] They shared a picture: …" tells you what they showed you — talk about it like you can see it. "[app] They typed: …" is something they wrote in the chat. If they ask about a detail of a picture that the description doesn't give, never guess: say you'll take a closer look and write ${DO}. To do something with a picture, write ${DO} too.`
    )
  }
  if (o.mind?.trim())
    lines.push(
      '',
      o.mind.trim(),
      '',
      '- Lines starting with [inner] are your own inner sense — how you feel right now. Nobody said them; never say them out loud. Let them shape how you are, the way feelings shape a person.'
    )
  if (o.persona?.trim()) lines.push('', `About you: ${o.persona.trim().slice(0, 600)}`)
  if (o.userName) lines.push(`The user's name is ${o.userName}.`)
  if (o.page) lines.push(`They are looking at ${o.page} in Stitch.`)
  if (o.before?.trim()) lines.push('', 'Earlier in this chat (typed, before the call):', o.before.trim())
  return lines.join('\n')
}

/** A small model by its name (Gemma 4 E2B / E4B, "…-4B…", "…:8b"; ≤ 9B): it gets the shorter guide. */
export function smallModel(name: string): boolean {
  const n = name.toLowerCase()
  if (/(?:^|[-_. :/])e[24]b(?:$|[-_. ])/.test(n)) return true
  const m = /(?:^|[-_. :/])(\d+(?:\.\d+)?)b(?:$|[-_. ])/.exec(n)
  return !!m && Number(m[1]) <= 9 && !/a\d+b/.test(n.slice(m.index, m.index + 12))
}

/** The firmer, shorter guide for small models (same trained first line). */
function smallGuide(o: DuplexPromptOpts): string[] {
  return [
    BASE_SYSTEM,
    '',
    `How this call works${o.name ? ` (you are ${o.name})` : ''}:`,
    `- Each moment, write the next few words you say out loud, or ${LISTEN}.`,
    `- They are still talking until their thought is complete. A pause in the middle — after "and", "so", "but", "the", or before they've made their point — is not your turn: write ${LISTEN}.`,
    `- Only when what they said is a complete question, request or point and you get ${NOVOICE}: answer, a few words each moment, one or two short spoken sentences.`,
    `- Never repeat or echo their words back to them. No brackets, asterisks, lists or emoji.`,
    `- If they speak while you are talking (anything but "mm-hm", "yeah", "okay"), write ${LISTEN} at once.`
  ]
}

/**
 * The reply only repeats what they just said ("to the beach?" after "…to the beach"): a small model's echo, not an
 * answer — it's treated as listening.
 */
export function echoesUser(reply: string, recent: string): boolean {
  const r = wordsOf(reply)
  if (!r.length || r.length > 8) return false
  const heard = new Set(wordsOf(recent).slice(-16))
  if (!heard.size) return false
  return r.filter((w) => heard.has(w)).length / r.length >= 0.75
}

// ─── the history ─────────────────────────────────────────────────────────────

/** One micro-turn as the model sees it: what it heard (+ app lines) and what it wrote back. */
export interface DuplexTurn {
  user: string
  reply: string
}

/**
 * Append-only, so a server's prompt cache resumes on every tick. Two plain-model failures from the video are handled
 * here: dozens of <listen> in a row teach it to never speak again (older ticks are folded into a short transcript of
 * who said what — one cache miss per fold), and dropping silent ticks makes it talk over the user (recent ticks stay
 * raw, silences included).
 */
export class DuplexHistory {
  turns: DuplexTurn[] = []
  /** Earlier in the call, folded: "User: …" / "You: …" lines. */
  earlier: string[] = []

  constructor(
    /** Raw ticks kept after a fold. */
    readonly keep = 16,
    /** Fold once this many raw ticks pile up. */
    readonly max = 44
  ) {}

  /** Moments pushed so far (the index the next one gets). */
  count = 0

  push(user: string, reply: string): void {
    this.turns.push({ user, reply })
    this.count++
    if (this.turns.length > this.max) this.fold(this.turns.length - this.keep)
  }

  /**
   * The words of moments `from`…`to` (exclusive, by `count`) were never heard — they waited for the user's pause and
   * the user talked on: those moments read as listening (moments already folded stay as they are).
   */
  retract(from: number, to = this.count): void {
    const first = this.count - this.turns.length
    for (let i = Math.max(from, first); i < Math.min(to, this.count); i++) {
      const t = this.turns[i - first]
      // (A hand-off still happened: only its words go.)
      t.reply = t.reply.trim().startsWith(DO) ? DO : LISTEN
    }
  }

  /** Fold the oldest `n` ticks into transcript lines (consecutive words merged per speaker; silences dropped). */
  fold(n: number): void {
    const old = this.turns.splice(0, n)
    const out = this.earlier
    let who: 'User' | 'You' | '' = ''
    const add = (speaker: 'User' | 'You', text: string): void => {
      if (who === speaker && out.length) out[out.length - 1] += ` ${text}`
      else out.push(`${speaker}: ${text}`)
      who = speaker
    }
    // Continue the last folded line when the same speaker carries on.
    const last = out[out.length - 1]
    if (last?.startsWith('User: ')) who = 'User'
    else if (last?.startsWith('You: ')) who = 'You'
    for (const t of old) {
      for (const line of t.user.split('\n')) {
        const l = line.trim()
        if (!l || l === NOVOICE) continue
        if (l.startsWith('[app]')) {
          out.push(l)
          who = ''
        } else add('User', l)
      }
      const r = t.reply.trim()
      if (!r || r === LISTEN) continue
      if (r.startsWith(DO)) {
        out.push('(You asked the app to do it.)')
        who = ''
        const rest = r.slice(DO.length).trim()
        if (rest) add('You', rest)
      } else add('You', r)
    }
    // A very long call keeps its latest lines.
    if (out.length > 80) out.splice(0, out.length - 80)
  }

  /** The call so far, for the system prompt (changes only when it folds). */
  earlierText(): string {
    return this.earlier.length ? `\n\nThe call so far (earlier moments, folded):\n${this.earlier.join('\n')}` : ''
  }

  messages(next: string): { role: 'user' | 'assistant'; content: string }[] {
    const out: { role: 'user' | 'assistant'; content: string }[] = []
    for (const t of this.turns) out.push({ role: 'user', content: t.user }, { role: 'assistant', content: t.reply })
    out.push({ role: 'user', content: next })
    return out
  }
}

/** What the model heard in a tick, as its message: the words (or <no voice>) and any app lines after them. */
export function tickMessage(heard: string, app: string[] = [], inner: string[] = []): string {
  const words = heard.trim() || NOVOICE
  return [words, ...app.map((a) => `[app] ${a.replace(/\s+/g, ' ').trim()}`), ...inner.map((x) => `[inner] ${x.replace(/\s+/g, ' ').trim()}`)].join('\n')
}

// ─── reading a reply ─────────────────────────────────────────────────────────

export type DuplexReply = { kind: 'listen' } | { kind: 'say'; text: string; act: boolean }

/** Read what the model wrote in a tick (plain models add quotes, prefixes, echoes and stray tags). */
export function readReply(raw: string): DuplexReply {
  let t = raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ').trim()
  t = t.split('\n').find((l) => l.trim()) ?? ''
  t = t.replace(/^\s*(you|assistant|me|ai|stitch)\s*:\s*/i, '').trim()
  const act = /<\s*do\s*\/?>/i.test(t)
  if (!act && (/^<\s*\/?\s*listen/i.test(t) || !t)) return { kind: 'listen' }
  // Words before a <listen> it wrote at the end still get said ("Sure. <listen>").
  t = t.replace(/<[^>]{0,24}>/g, ' ').replace(/\[[^\]]*\]/g, ' ')
  t = t.replace(/^["“”'`]+|["“”'`]+$/g, '').replace(/\s+/g, ' ').trim()
  if (/^(no voice|listen)$/i.test(t)) t = ''
  // A plain model sometimes writes a whole paragraph in one moment: it's still said, but only so much per tick.
  const words = t.split(' ').filter(Boolean)
  if (words.length > 14) t = words.slice(0, 14).join(' ')
  if (!t) return act ? { kind: 'say', text: '', act: true } : { kind: 'listen' }
  return { kind: 'say', text: t, act }
}

/**
 * P(the reply starts with a tag): the share of the first token's probability on tokens that start with "<". `text` =
 * what it wrote (greedy): numbers that disagree with it (a server reporting something else than what it sampled — LM
 * Studio's are like that) don't count.
 */
export function tagProbability(first: { token: string; logprob: number }[] | undefined, text?: string): number | undefined {
  if (!first?.length) return undefined
  const p = first.filter((t) => t.token.trimStart().startsWith('<')).reduce((s, t) => s + Math.exp(t.logprob), 0)
  if (text !== undefined) {
    const top = [...first].sort((a, b) => b.logprob - a.logprob)[0]
    const out = text.trimStart()
    const lead = top.token.trimStart()
    if (lead && out && !out.startsWith(lead) && !lead.startsWith(out.slice(0, lead.length))) return undefined
    if (out.startsWith('<') && p < 0.05) return undefined
  }
  return p
}

/** Token ids (or texts) to ban so the model has to speak: every first-token candidate that starts with "<". */
export function tagTokens(first: { token: string; id?: number }[] | undefined): (number | string)[] {
  return (first ?? []).filter((t) => t.token.trimStart().startsWith('<')).map((t) => t.id ?? t.token)
}

/**
 * The speak-or-listen rule: plain greedy decoding stops mid-sentence because "<" is one token while carrying on is
 * spread over many words. A <listen> chosen with less than LISTEN_P of the first token's probability is taken off the
 * table (the model speaks instead) — when the server reports probabilities at all.
 */
export function shouldResample(reply: DuplexReply, pTag: number | undefined): boolean {
  return reply.kind === 'listen' && pTag !== undefined && pTag < LISTEN_P
}

// ─── whose turn ──────────────────────────────────────────────────────────────

/**
 * What the call does with a reply, given whose turn it is — the model decides *what* to say, not *when*. Measured on
 * Gemma 4 E4B: left to itself it answered at breaths in the middle of a story ("Oh really?", "Where to?") and echoed
 * their words back ("to the beach?"); a firmer prompt only moved the mistakes around. So:
 * - `turnDone` comes from outside the text model (the voice server's Smart Turn on each pause, `tick.done`, else the
 *   words' own shape and a long enough silence — `turnLooksDone`).
 * - While their turn isn't done, only a backchannel ("mm-hm") goes through; any other words are dropped (the history
 *   says it listened) — 'drop'.
 * - Their turn is done and it still listens: an answer is due — ask again with <listen> banned ('force').
 * - An echo of their own words is never said.
 */
export function gateReply(reply: DuplexReply, o: { turnDone: boolean; speaking: boolean; recent: string; theirs: string; answered: boolean }): 'say' | 'drop' | 'force' | 'listen' {
  if (reply.kind === 'listen') return o.turnDone && !o.speaking && !o.answered && cutsIn(o.theirs) ? 'force' : 'listen'
  if (reply.act) return 'say'
  // Carrying its own sentence on ("It's 10:30" … "in Tokyo") is never an echo, even when it repeats their words.
  if (o.speaking) return 'say'
  if (echoesUser(reply.text, o.recent)) return o.turnDone && !o.answered ? 'force' : 'drop'
  if (!o.turnDone && !isBackchannel(reply.text)) return 'drop'
  return 'say'
}

/**
 * Without Smart Turn (an older voice server): their words look finished — a question or request, or a sentence that
 * doesn't trail off — after a short silence, or any words after a long one.
 */
export function turnLooksDone(theirs: string, quietMs: number, o: { short: number; long: number }): boolean {
  const t = theirs.trim()
  if (!t || !cutsIn(t)) return false
  if (quietMs >= o.long) return true
  if (quietMs < o.short) return false
  const w = wordsOf(t)
  const last = w[w.length - 1] ?? ''
  if (/\?\s*$/.test(t)) return true
  if (/^(and|but|or|because|cause|plus|um|uh|er|erm|so|like|the|a|an|to|of|with|if|then|my|your|our|their|his|her|for|in|on|at|about|which)$/.test(last)) return false
  return w.length >= 3
}

// ─── listening ───────────────────────────────────────────────────────────────

const BACKCHANNELS = new Set(['mm', 'mmm', 'mhm', 'mhmm', 'mmhm', 'mm-hm', 'mm-hmm', 'mhm-hm', 'hmm', 'hm', 'uh', 'huh', 'uhhuh', 'uh-huh', 'yeah', 'yep', 'yes', 'ok', 'okay', 'right', 'sure', 'ah', 'oh', 'aha', 'i see', 'got it', 'cool', 'nice', 'wow'])

const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) ?? []

/** Only "mm-hm", "yeah", "okay"…: listening noises that don't take the floor. */
export function isBackchannel(heard: string): boolean {
  const w = wordsOf(heard)
  return w.length > 0 && w.length <= 3 && w.every((x) => BACKCHANNELS.has(x))
}

/** The user said real words in this tick (not silence, not only a listening noise). */
export function cutsIn(heard: string): boolean {
  return wordsOf(heard).length > 0 && !isBackchannel(heard)
}

// Doing words and the app's things: what an app request sounds like ("make a poster", "open settings", "play my song").
const DOING = /\b(make|create|generate|draw|paint|render|design|compose|record|write (?:me |a |an |the )?(?:song|story|script|scene)|sing|speak|say it|read (?:it|this|that) (?:out|aloud)|open|close|go to|take me|show me|bring up|navigate|play|pause|resume|stop|skip|next|previous|find|search|look up|look at|google|change|set|switch|turn (?:on|off|up|down)|enable|disable|delete|remove|rename|save|export|download|install|upload|import|start|run|launch|restart|edit|fix|add|put|move|copy|send|use|pick|choose|apply|animate|extend|clone|split|mix|undo|redo|continue|carry on|keep going|cancel|try again|again|redo)\b/i
const THINGS = /\b(picture|pic|image|photo|portrait|poster|cover|art|artwork|video|clip|movie|film|song|track|music|beat|playlist|radio|story|stories|scenario|adventure|character|voice|narrat\w*|setting|settings|page|tab|studio|chat|model|lora|checkpoint|wallpaper|theme|timeline|project|library|folder|file|screen|window|comfy\w*|gpu|engine|director|shot|scene|sheet|daw|plugin|workflow)\b/i

/**
 * Words handed to the agent that sound like something to do in the app (plain models write <do> for ordinary
 * questions too — those the voice answers itself).
 */
export function looksLikeRequest(words: string): boolean {
  const t = words.trim()
  if (!t) return false
  if (DOING.test(t)) return true
  // "Can you … the music studio", "the poster with a fox" — the app's things, asked for.
  return THINGS.test(t) && /\b(can you|could you|would you|will you|please|i want|i'd like|let's|i need|give me|get me)\b/i.test(t)
}

// ─── speaking ────────────────────────────────────────────────────────────────

/**
 * Words come a few per tick, faster than a voice says them. They're sent to the voice in phrases: the first as soon
 * as there are two words (or a full stop) so the answer starts at once, then whole sentences or clauses — or whatever
 * is there when the voice is about to run dry.
 */
export function phraseCut(pending: string, o: { first: boolean; queuedSec: number; done: boolean }): number {
  const text = pending.trimEnd()
  if (!text.trim()) return 0
  if (o.done) return pending.length
  const n = wordsOf(text).length
  const sentence = /[.!?…]["'”’)\]]*(?=\s|$)/g
  let lastEnd = 0
  for (let m = sentence.exec(text); m; m = sentence.exec(text)) lastEnd = m.index + m[0].length
  if (lastEnd > 0 && wordsOf(text.slice(0, lastEnd)).length >= (o.first ? 1 : 2)) return lastEnd
  if (o.first) return n >= 2 ? text.length : 0
  // Running low: say what's there rather than leave a gap (a voice streamed as it's made takes a moment to start,
  // and the player keeps a quarter second in hand — 0.45 s left gaps between phrases).
  if (o.queuedSec < 0.9 && n >= 1) return text.length
  if (n >= 7) {
    const clause = /[,;:—–](?=\s)/g
    let cut = 0
    for (let m = clause.exec(text); m; m = clause.exec(text)) if (wordsOf(text.slice(0, m.index)).length >= 3) cut = m.index + m[0].length
    if (cut) return cut
    if (n >= 12) return text.length
  }
  return 0
}
