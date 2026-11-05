// A story's passages as text: their signature (each version of a passage has its own), the turn count, and the INFO
// box — the status box the narrator writes at the top of every reply (the user's OOC reference: TURN | DATE | LOCATION
// | TIME | WEATHER, then the player's alias, ability, health, occupation, inventory and relationships). The narrator
// keeps it itself, carrying the last box over; Stitch counts the turn, asks for the box, takes it off the passage
// (`StoryAction.info`) so everything else reads only the story, and shows it as a card above the passage. Pure — tested
// by `node scripts/test-info-box.mjs`.

/** One signature for a passage's words everywhere (the living world, stills and clips, the summary, the INFO box). */
export function textSig(text: string): string {
  let h = 5381
  const t = text.trim()
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0
  return `${t.length.toString(36)}-${(h >>> 0).toString(36)}`
}

/** A turn's number: the passages written after the opening up to and including `idx`. */
export function turnAt(actions: { type: string }[], idx = actions.length - 1): number {
  let n = 0
  for (let i = 0; i <= idx && i < actions.length; i++) if (actions[i].type === 'continue') n++
  return n
}

// ─── The INFO box ────────────────────────────────────────────────────────────

/** The box's format when the story doesn't set its own (`AdventureSettings.infoFormat`). `{turn}` = the turn Stitch counts. */
export const INFO_FORMAT = `TURN: {turn} | DATE: … | LOCATION: … | TIME: … | WEATHER: …
Alias: …
Ability: …
Health: …% (…)
Occupation: …
Inventory: …
Relationships: Name: 0–100 (how they stand), Name: 0–100 (…)`

/** Room the box takes in a reply, added to the response length while it's on (it shouldn't cut the passage short). */
export const INFO_ROOM = 450

/** The format with its turn filled in (a format without `{turn}` keeps its own TURN line, if any). */
export function infoFormat(format: string | undefined, turn: number): string {
  return (format?.trim() || INFO_FORMAT).replace(/\{turn\}/gi, String(turn))
}

/** For the narrator, at the end of the context: open the reply with the box, carried over from the last one. */
export function infoNote(turn: number, format?: string): string {
  return [
    '[INFO box: start your reply with the INFO box — a code block labelled INFO, in exactly this format — then write the passage:',
    '```INFO',
    infoFormat(format, turn),
    '```',
    `This is turn ${turn}. Carry every value over from the last INFO box and change only what this passage changes (time moves on, things are gained or used up, health and relationships shift); a new person or item is added, nothing is dropped without a reason. Write None where a field doesn’t apply yet. The box is never mentioned in the story itself.]`
  ].join('\n')
}

/** For the narrator while the box is off: write only the story, whatever the story's own instructions say about a box. */
export const NO_INFO = '[No INFO box: write only the story — no INFO box, status block or code block, even where the instructions above ask for one.]'

/** The box as the narrator wrote it (a past passage read back to it, so it can carry the values over). */
export function withInfo(info: string | undefined, prose: string): string {
  return info?.trim() ? `\`\`\`INFO\n${info.trim()}\n\`\`\`\n\n${prose}` : prose
}

export interface SplitInfo {
  /** The box's lines (no fence, no label); undefined = the reply has none. */
  info?: string
  /** The passage without it. */
  prose: string
  /** Streaming: the box is still being written (its fence isn't closed yet). */
  open?: boolean
}

const LABEL = /^(?:info|status|stats?)$/i

/**
 * A reply's INFO box and its passage. The box is the first code block when it's labelled INFO (or STATUS) or reads
 * like one (starts with TURN:); an unfenced "INFO" heading or a leading "TURN: …" paragraph counts too. `live` = the
 * reply is still streaming: a fence that isn't closed yet is the box so far (and a fence just starting hides).
 */
export function splitInfo(text: string, live = false): SplitInfo {
  const t = text.replace(/^\s+/, '')
  // A fence just starting: no line break after its label yet.
  if (live && /^`{1,3}[^\n`]*$/.test(t)) return { info: '', prose: '', open: true }
  const fence = /^```[ \t]*([^\n`]*)\n([\s\S]*?)(?:\n?```[ \t]*(?:\n|$)|$)/.exec(t)
  if (fence) {
    const label = fence[1].trim()
    const body = fence[2]
    const closed = /\n?```[ \t]*(?:\n|$)$/.test(fence[0]) || fence[0].endsWith('```')
    if (LABEL.test(label) || (!label && /^\s*turn\s*:/i.test(body))) {
      if (!closed && !live) {
        // Never closed: the box runs to the first blank line, the passage after it.
        const cut = body.search(/\n\s*\n/)
        return cut >= 0 ? { info: tidy(body.slice(0, cut)), prose: body.slice(cut).trim() } : { info: tidy(body), prose: '' }
      }
      return { info: tidy(body), prose: t.slice(fence[0].length).trim(), ...(closed ? {} : { open: true }) }
    }
  }
  // Somewhere else in the reply (a model that put it at the end).
  const inner = /```[ \t]*(?:info|status)[^\n`]*\n([\s\S]*?)\n?```/i.exec(t)
  if (inner) return { info: tidy(inner[1]), prose: `${t.slice(0, inner.index)}${t.slice(inner.index + inner[0].length)}`.replace(/\n{3,}/g, '\n\n').trim() }
  // Unfenced: an INFO heading, or a first paragraph that opens with TURN:.
  const head = /^(?:\*\*|#+\s*)?INFO(?:\*\*)?:?[ \t]*\n/i.exec(t)
  const rest = head ? t.slice(head[0].length) : /^\**turn\**\s*:/i.test(t) ? t : undefined
  if (rest !== undefined) {
    const cut = rest.search(/\n\s*\n/)
    if (cut < 0 && live) return { info: tidy(rest), prose: '', open: true }
    return cut >= 0 ? { info: tidy(rest.slice(0, cut)), prose: rest.slice(cut).trim() } : { info: tidy(rest), prose: '' }
  }
  return { prose: text.trim() }
}

function tidy(body: string): string {
  return body
    .split('\n')
    .map((l) => l.replace(/\*\*/g, '').trimEnd())
    .join('\n')
    .trim()
}

/** A piece of a box line, for its colours: a field's name, a number, an aside in brackets, a | between fields. */
export interface InfoToken {
  kind: 'key' | 'num' | 'note' | 'sep' | 'text'
  text: string
}

/** One line of the box in pieces: field names (at the line's start or after a |), numbers, (asides), separators. */
export function infoTokens(line: string): InfoToken[] {
  const out: InfoToken[] = []
  const push = (kind: InfoToken['kind'], text: string): void => {
    if (!text) return
    const last = out[out.length - 1]
    if (last && last.kind === kind && kind === 'text') last.text += text
    else out.push({ kind, text })
  }
  let i = 0
  let fieldStart = true
  while (i < line.length) {
    const rest = line.slice(i)
    if (fieldStart) {
      const key = /^(\s*)([A-Za-z][^:|()\n]{0,32}?:)(?=\s|$)/.exec(rest)
      fieldStart = false
      if (key) {
        push('text', key[1])
        push('key', key[2])
        i += key[0].length
        continue
      }
    }
    if (rest[0] === '|') {
      push('sep', '|')
      i += 1
      fieldStart = true
      continue
    }
    if (rest[0] === '(') {
      // An aside in brackets, nested ones included (to the line's end when it isn't closed).
      let depth = 0
      let j = 0
      for (; j < rest.length; j++) {
        if (rest[j] === '(') depth++
        else if (rest[j] === ')' && --depth === 0) break
      }
      push('note', rest.slice(0, j + 1))
      i += j + 1
      continue
    }
    const num = /^\d[\d,.]*%?/.exec(rest)
    if (num && !/[A-Za-z]/.test(line[i - 1] ?? '')) {
      push('num', num[0])
      i += num[0].length
      continue
    }
    push('text', rest[0])
    i += 1
  }
  return out
}
