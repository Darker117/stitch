// Story games — the systems that make a story play like a game (the user's OOC reference): a box the reader sees
// every turn (date, time, place, weather, health…), the story's game state (text, numbers with levels that change
// what the narrator is told, yes / no flags, lists such as an inventory), events with their state (planned by the
// story's creator or set up by the story itself), endings with conditions, and slash commands.
//
// Stitch keeps the state itself instead of trusting the narrator to copy a block forward: after each passage one
// structured call — the tracker — reads what the passage changed (`trackerRequest` / `readTracker`), the result rides
// on that passage (`StoryAction.state`, so Retry, Undo and another version of the passage each have their own), and
// the next turn's context carries it (`gameContext`). Events whose time has come are handed to the narrator to weave
// in. Pure.
//
// The blueprint for OOC-style turns (the user's, 2026-11-04) adds: endings that can require rules on the state (all /
// any of "Trust at least 70", "Has the key") — checked by code against the state AFTER the passage, so the narrator's
// words can never award an ending the state doesn't allow; endings with rules alone need no model's verdict; the first
// in the creator's order wins when several are met (`settleEnding`). And the creator's own scene pictures
// (`StoryGame.pictures`): registered library pictures with a name, one picked per passage by the same tracker call from
// the registered names only (`TurnState.picture`) — no generation, nothing outside what the creator registered.

import type { ID } from './types'

// ─── What a story defines ────────────────────────────────────────────────────

export type VarKind = 'text' | 'number' | 'flag' | 'list'
export type VarValue = string | number | boolean | string[]

/** A range of a number that tells the narrator something while the number is in it (branches by level). */
export interface StoryLevel {
  id: ID
  name: string
  min: number
  max: number
  /** For the narrator while the number is in this range ("Nina trusts you: she tells you the truth"). */
  prompt: string
}

/** One piece of the story's state. */
export interface StoryVar {
  id: ID
  name: string
  kind: VarKind
  /** What it is and what moves it — the tracker goes by this ("Rises when Nina is treated kindly"). */
  hint?: string
  start?: VarValue
  /** In the box under every passage (default: text / numbers / flags yes, lists no). */
  show?: boolean
  /** Numbers. */
  min?: number
  max?: number
  /** Most a number moves in one turn (default a tenth of its range, at least 1). */
  step?: number
  levels?: StoryLevel[]
}

/** An event the story's creator planned. */
export interface StoryEvent {
  id: ID
  name: string
  /** When it happens, in the story's terms ("Day 5 at noon", "turn 12", "when they reach the capital"); empty = whenever it fits. */
  when?: string
  /** What happens — the narrator weaves it in once it's due. */
  what: string
}

export type EventState = 'upcoming' | 'due' | 'active' | 'done' | 'failed' | 'missed'
export const EVENT_STATES: EventState[] = ['upcoming', 'due', 'active', 'done', 'failed', 'missed']
export const EVENT_STATE_LABEL: Record<EventState, string> = { upcoming: 'Coming up', due: 'Due now', active: 'Under way', done: 'Done', failed: 'Failed', missed: 'Missed' }
const FINAL = new Set<EventState>(['done', 'failed', 'missed'])

/** An event with where it stands at a turn. */
export interface TrackedEvent {
  id: ID
  name: string
  state: EventState
  when?: string
  note?: string
  /** A creator's planned event (`id` is its id); unset = one the story set up. */
  planned?: boolean
  /** The turn it got this state. */
  since: number
}

/** A rule an ending needs on the game's state (numbers: at least / at most / is; yes-no: is; text and lists: has / lacks). */
export type EndingOp = 'at-least' | 'at-most' | 'is' | 'is-not' | 'has' | 'lacks'
export interface EndingCond {
  /** The variable (its id). One that's gone never holds. */
  var: ID
  op: EndingOp
  value: VarValue
}
export interface EndingRules {
  /** all = every rule holds (AND); any = at least one (OR). */
  match: 'all' | 'any'
  conds: EndingCond[]
}

export interface StoryEnding {
  id: ID
  name: string
  /** What has to have happened (the tracker is strict about it). Empty = its rules alone decide. */
  conditions: string
  /** Rules on the state it needs (checked by code, after the passage): never reached while they don't hold. */
  requires?: EndingRules
  /** Not before this turn (default 10). */
  minTurn?: number
  rarity?: 'common' | 'rare' | 'epic' | 'legendary'
  /** Shown while it's still locked. */
  hint?: string
  /** Steers its epilogue. */
  epilogue?: string
}

/** A picture the creator registered for the story: shown under a passage when the tracker picks it by name. */
export interface StoryPicture {
  id: ID
  /** What it's called (the tracker picks by this). */
  name: string
  /** A library picture. */
  assetId: ID
  /** When it fits ("Nina smiling", "the tower at night"). */
  when?: string
}

export interface StoryCommand {
  id: ID
  /** Typed after the slash: lower case, no spaces. */
  name: string
  description: string
  /** Goes into the context for that turn. {{input}} = what's typed after the command, {{user}} = the player. */
  prompt: string
  /** Out of the story: its reply is shown apart and never goes back into the story (recap, inner thoughts, a diary). */
  aside?: boolean
}

export interface StoryGame {
  /** Off = kept but not run. Default on. */
  enabled?: boolean
  /** The box's title (default INFO). */
  title?: string
  vars: StoryVar[]
  events: StoryEvent[]
  /** The tracker also keeps events the story sets up itself (an appointment, a threat, a deadline) — default on. */
  storyEvents?: boolean
  endings: StoryEnding[]
  /** Endings are checked every this many turns from their minimum turn (default 5). */
  endingEvery?: number
  commands: StoryCommand[]
  /** The creator's own scene pictures (no generation): one is picked per passage when one fits. */
  pictures?: StoryPicture[]
}

// ─── What a turn keeps ───────────────────────────────────────────────────────

export interface VarChange {
  id: ID
  from?: VarValue
  to: VarValue
  why?: string
}

/** The game's state at the end of a passage (`StoryAction.state`). */
export interface TurnState {
  vars: Record<ID, VarValue>
  changes?: VarChange[]
  events?: TrackedEvent[]
  /** The ending this passage reached. */
  ending?: { id: ID; epilogue?: string }
  /** The creator's picture that shows this passage (`StoryGame.pictures`). */
  picture?: ID
  /** The passage text this was read from (`textSig`) — each version of a passage has its own. */
  sig: string
  at: number
  /** The user set it (side panel → Game → Now): a re-read keeps it. */
  byUser?: boolean
}

/** An ending a playthrough reached (`Adventure.endings`; kept after an Undo, like a collected card). */
export interface ReachedEnding {
  id: ID
  name: string
  turn: number
  actionId: ID
  at: number
  epilogue?: string
  rarity?: StoryEnding['rarity']
  /** The two highest numbers at that moment. */
  top?: { name: string; value: number; max?: number }[]
}

/** A slash command answered out of the story (`Adventure.asides`): shown after `after`, never read back into the story. */
export interface StoryAside {
  id: ID
  command: { id: ID; name: string }
  input?: string
  text: string
  after?: ID
  at: number
  model?: string
  reasoning?: string
}

/** What a player action that ran a slash command keeps (`StoryAction.command`). */
export interface ActionCommand {
  id: ID
  name: string
  /** The instruction as it was when it ran (a retry runs it again even if the command changed). */
  prompt: string
  input?: string
}

// ─── Small helpers ───────────────────────────────────────────────────────────

export function textSig(text: string): string {
  let h = 5381
  const t = text.trim()
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0
  return `${t.length.toString(36)}-${(h >>> 0).toString(36)}`
}

export function emptyGame(): StoryGame {
  return { enabled: true, vars: [], events: [], endings: [], commands: [] }
}

/** Is there anything to run (state to keep or endings to reach)? */
export function gameOn(game: StoryGame | undefined): game is StoryGame {
  return !!game && game.enabled !== false && (game.vars.length > 0 || game.events.length > 0 || game.endings.length > 0 || game.storyEvents === true)
}

/** Does the box show under passages? */
export function showsBox(game: StoryGame | undefined): boolean {
  return gameOn(game) && game.vars.some(shown)
}

export function shown(v: StoryVar): boolean {
  return v.show ?? v.kind !== 'list'
}

/** A turn's number: the passages written after the opening up to and including `idx`. */
export function turnAt(actions: { type: string }[], idx = actions.length - 1): number {
  let n = 0
  for (let i = 0; i <= idx && i < actions.length; i++) if (actions[i].type === 'continue') n++
  return n
}

/** The state as of the latest passage before `idx` (or the end) that has one. */
export function stateBefore(actions: { state?: TurnState }[], idx = actions.length): TurnState | undefined {
  for (let i = Math.min(idx, actions.length) - 1; i >= 0; i--) if (actions[i].state) return actions[i].state
  return undefined
}

export function defaultValue(v: StoryVar): VarValue {
  if (v.start !== undefined && v.start !== '') return coerce(v, v.start) ?? blank(v)
  return blank(v)
}

function blank(v: StoryVar): VarValue {
  if (v.kind === 'number') return clampNum(v, v.min ?? 0)
  if (v.kind === 'flag') return false
  if (v.kind === 'list') return []
  return ''
}

/** Every variable's value: the state's where it has one, the start value otherwise. */
export function valuesOf(game: StoryGame, state?: TurnState): Record<ID, VarValue> {
  const out: Record<ID, VarValue> = {}
  for (const v of game.vars) {
    const got = state?.vars[v.id]
    out[v.id] = got === undefined ? defaultValue(v) : (coerce(v, got) ?? defaultValue(v))
  }
  return out
}

function clampNum(v: StoryVar, n: number): number {
  let x = Math.round(n)
  if (typeof v.min === 'number') x = Math.max(v.min, x)
  if (typeof v.max === 'number') x = Math.min(v.max, x)
  return x
}

/** A value read as the variable's kind (undefined = can't). */
export function coerce(v: StoryVar, raw: unknown): VarValue | undefined {
  if (raw === undefined || raw === null) return undefined
  if (v.kind === 'number') {
    const n = typeof raw === 'number' ? raw : parseFloat(String(raw).replace(/[^\d.+-]/g, ''))
    return Number.isFinite(n) ? clampNum(v, n) : undefined
  }
  if (v.kind === 'flag') {
    if (typeof raw === 'boolean') return raw
    const s = String(raw).trim().toLowerCase()
    if (/^(yes|y|true|on|1|done|has|got)\b/.test(s)) return true
    if (/^(no|n|false|off|0|not|none)\b/.test(s)) return false
    return undefined
  }
  if (v.kind === 'list') {
    const items = Array.isArray(raw) ? raw.map(String) : String(raw).split(/\s*[,;\n]\s*/)
    return dedupe(items.map((s) => s.trim()).filter((s) => s && !/^(none|nothing|empty|-)$/i.test(s)))
  }
  const s = (Array.isArray(raw) ? raw.join(', ') : String(raw)).replace(/\s+/g, ' ').trim()
  return s.slice(0, 160)
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const it of items) {
    const k = it.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(it)
  }
  return out
}

export function levelOf(v: StoryVar, value: VarValue | undefined): StoryLevel | undefined {
  if (v.kind !== 'number' || typeof value !== 'number' || !v.levels?.length) return undefined
  return v.levels.find((l) => value >= l.min && value <= l.max)
}

export function formatValue(v: StoryVar, value: VarValue | undefined): string {
  if (value === undefined) return '—'
  if (v.kind === 'flag') return value ? 'Yes' : 'No'
  if (v.kind === 'list') return Array.isArray(value) && value.length ? value.join(', ') : 'None'
  if (v.kind === 'number') return typeof v.max === 'number' ? `${value} / ${v.max}` : String(value)
  return String(value) || '—'
}

/** Most a number may move in one turn. */
export function stepOf(v: StoryVar): number {
  if (typeof v.step === 'number' && v.step > 0) return v.step
  const range = typeof v.min === 'number' && typeof v.max === 'number' ? v.max - v.min : 100
  return Math.max(1, Math.round(range / 10))
}

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/** The variable a name means (exact, then case / punctuation, then one containing the other). */
export function findVar(game: StoryGame, name: string): StoryVar | undefined {
  const n = norm(name)
  if (!n) return undefined
  return game.vars.find((v) => v.name === name) ?? game.vars.find((v) => norm(v.name) === n) ?? game.vars.find((v) => norm(v.name).includes(n) || n.includes(norm(v.name)))
}

// ─── Events ──────────────────────────────────────────────────────────────────

/** Where every event stands: planned ones (upcoming until the story moves them) and the ones the story set up. */
export function eventsNow(game: StoryGame, state: TurnState | undefined, turn: number): TrackedEvent[] {
  const had = new Map((state?.events ?? []).map((e) => [e.id, e]))
  const out: TrackedEvent[] = []
  for (const p of game.events) {
    const was = had.get(p.id)
    let ev: TrackedEvent = was ? { ...was, name: p.name, when: p.when || was.when, planned: true } : { id: p.id, name: p.name, state: 'upcoming', when: p.when, planned: true, since: 0 }
    // "turn 12" is Stitch's to count: due from that turn on.
    const at = turnTrigger(p.when)
    if (ev.state === 'upcoming' && at !== undefined && turn >= at) ev = { ...ev, state: 'due', since: turn }
    out.push(ev)
    had.delete(p.id)
  }
  for (const e of had.values()) if (!e.planned) out.push(e)
  return out
}

/** "turn 12", "on turn 12", "at turn 12" → 12. */
export function turnTrigger(when: string | undefined): number | undefined {
  const m = when?.match(/\bturn\s*#?\s*(\d{1,4})\b/i)
  return m ? parseInt(m[1], 10) : undefined
}

// ─── The narrator's context ──────────────────────────────────────────────────

export interface GameMoment {
  game: StoryGame
  /** The state at the end of the latest passage. */
  state?: TurnState
  /** The turn about to be written (events due by turn count are due in it). */
  turn: number
}

/** The game's sections for the narrator: where things stand, the numbers' levels as instructions, and the events. */
export function gameContext({ game, state, turn }: GameMoment): { title: string; body: string }[] {
  if (!gameOn(game)) return []
  const values = valuesOf(game, state)
  const lines: string[] = []
  const levelNotes: string[] = []
  for (const v of game.vars) {
    const val = values[v.id]
    if (v.kind === 'text' && !String(val).trim()) continue
    const lv = levelOf(v, val)
    lines.push(`${v.name}: ${formatValue(v, val)}${lv ? ` (${lv.name})` : ''}`)
    if (lv?.prompt.trim()) levelNotes.push(`- ${v.name} is ${lv.name}: ${lv.prompt.trim()}`)
  }
  const out: { title: string; body: string }[] = []
  if (lines.length) {
    out.push({
      title: 'Game state (as things stand now)',
      body: `${lines.join('\n')}\nKeep the story consistent with this. Stitch updates it after each passage from what the passage shows, so never write a status box or stat changes into the story yourself.`
    })
  }
  if (levelNotes.length) out.push({ title: 'Where things are heading', body: levelNotes.join('\n') })
  const events = eventsNow(game, state, turn)
  const planned = new Map(game.events.map((e) => [e.id, e]))
  const evLines: string[] = []
  const what = (e: TrackedEvent): string => {
    const p = planned.get(e.id)
    const bits = [p?.what?.trim() || e.note?.trim()].filter(Boolean)
    return bits.length ? ` — ${bits.join(' ')}` : ''
  }
  const due = events.filter((e) => e.state === 'due')
  const active = events.filter((e) => e.state === 'active')
  const upcoming = events.filter((e) => e.state === 'upcoming')
  for (const e of due) evLines.push(`- DUE NOW — weave it into this passage, naturally, through what the characters see and do: ${e.name}${what(e)}`)
  for (const e of active) evLines.push(`- Under way: ${e.name}${what(e)}`)
  for (const e of upcoming) evLines.push(`- Coming up${e.when ? ` (${e.when})` : ''}: ${e.name}${what(e)}${e.planned ? '' : ' [the story set this up — keep it in mind]'}`)
  if (evLines.length) out.push({ title: 'Events', body: `${evLines.join('\n')}\nDon't rush coming events: they happen when their time comes. The world goes on around the player — people keep their appointments and plans whether or not the player is there.` })
  return out
}

// ─── The tracker ─────────────────────────────────────────────────────────────

export interface TrackerInput {
  game: StoryGame
  /** The state before the passage. */
  before?: TurnState
  /** The passage's turn. */
  turn: number
  /** The player's action that led to it ("> You draw your sword."), if any. */
  action?: string
  passage: string
  /** A few passages before it, for what's going on. */
  recent?: string
  /** Endings being checked this turn that need a verdict (ones with conditions in words; `judgedEndings`). */
  endings: StoryEnding[]
  player?: string
}

export interface TrackerRequest {
  system: string
  prompt: string
  schema: Record<string, unknown>
  /** The JSON key each variable goes by (its name, made unique). */
  keys: Record<ID, string>
}

export const TRACKER_SYSTEM = `You keep the game state of an interactive story. After each passage you update it to how things stand at the END of that passage — like a careful game master keeping the sheet, never a storyteller.

Rules:
- Change only what the passage shows changing. Everything else stays exactly as it was.
- Time and dates only move forward, by about how long the passage takes (a talk: minutes; a night's sleep: the next morning). Keep the story's own date and time formats.
- Places: where the player is at the end of the passage, as specific as the story makes it.
- Numbers: the change (negative to lower it) and a few words why. 0 when nothing in the passage moves it. Small steps — big ones only for big moments.
- Yes / no: flip only when the passage makes it so.
- Lists: what was gained (add) and what was lost, used up or given away (remove), in a few words each.
- Events: every event listed, with its state now — upcoming (not yet), due (its time has come but the story hasn't shown it), active (happening or under way), done, failed or missed (its time passed without it).
- Endings: name one only if the story has now fully met its conditions — be strict. Otherwise "none".
- Picture: the one listed picture that best shows the end of the passage, or "none" when none fits.
- Values are short: a few words each. Reply with the JSON object only.`

function varSchema(v: StoryVar): Record<string, unknown> {
  if (v.kind === 'number') return { type: 'object', properties: { change: { type: 'integer' }, why: { type: 'string' } }, required: ['change'] }
  if (v.kind === 'flag') return { type: 'boolean' }
  if (v.kind === 'list') return { type: 'object', properties: { add: { type: 'array', items: { type: 'string' } }, remove: { type: 'array', items: { type: 'string' } } }, required: ['add', 'remove'] }
  return { type: 'string' }
}

function kindNote(v: StoryVar): string {
  if (v.kind === 'number') {
    const range = typeof v.min === 'number' || typeof v.max === 'number' ? ` ${v.min ?? '…'}..${v.max ?? '…'}` : ''
    return `number${range}, ±${stepOf(v)} a turn at most`
  }
  if (v.kind === 'flag') return 'yes / no'
  if (v.kind === 'list') return 'list'
  return 'text'
}

export function trackerRequest(t: TrackerInput): TrackerRequest {
  const { game } = t
  const values = valuesOf(game, t.before)
  const keys: Record<ID, string> = {}
  const used = new Set<string>()
  for (const v of game.vars) {
    let k = v.name.trim() || 'Value'
    for (let i = 2; used.has(k.toLowerCase()); i++) k = `${v.name.trim() || 'Value'} ${i}`
    used.add(k.toLowerCase())
    keys[v.id] = k
  }
  const stateLines = game.vars.map((v) => `${keys[v.id]} (${kindNote(v)}${v.hint?.trim() ? ` — ${v.hint.trim()}` : ''}): ${formatValue(v, values[v.id])}`)
  // As they stood for this passage (an event due by its turn count was due in it).
  const events = eventsNow(game, t.before, t.turn)
  const planned = new Map(game.events.map((e) => [e.id, e]))
  const eventLines = events.map((e) => {
    const p = planned.get(e.id)
    return `- ${e.name}${e.planned ? ' [planned]' : ''}${e.when ? ` (when: ${e.when})` : ''} — ${e.state}${p?.what ? ` — ${p.what.trim()}` : e.note ? ` — ${e.note}` : ''}`
  })
  const storyEvents = game.storyEvents !== false
  const parts: string[] = []
  parts.push(`## State before this passage (turn ${Math.max(0, t.turn - 1)})\n${stateLines.length ? stateLines.join('\n') : '(nothing tracked)'}`)
  if (eventLines.length || storyEvents) {
    parts.push(
      `## Events\n${eventLines.length ? eventLines.join('\n') : '(none yet)'}${storyEvents ? '\nAlso add any NEW event the passage sets up — an appointment, a promise, a threat, a deadline, a plan someone is carrying out — as upcoming, with when it is meant to happen. Not ordinary actions that are already over.' : ''}`
    )
  }
  if (t.endings.length) parts.push(`## Endings to check\n${t.endings.map((e) => `- ${e.id}: “${e.name}” — ${e.conditions.trim()}${e.requires?.conds.length ? ` (only while ${rulesText(game, e.requires)})` : ''}`).join('\n')}`)
  const pictures = picturesOf(game)
  if (pictures.length) parts.push(`## Pictures\n${pictures.map((p) => `- ${p.key}${p.when ? ` — ${p.when}` : ''}`).join('\n')}`)
  if (t.recent?.trim()) parts.push(`## Earlier\n${t.recent.trim()}`)
  if (t.action?.trim()) parts.push(`## The player's action${t.player ? ` (${t.player})` : ''}\n${t.action.trim()}`)
  parts.push(`## The newest passage (turn ${t.turn})\n${t.passage.trim()}`)

  const props: Record<string, unknown> = {}
  const required: string[] = []
  if (game.vars.length) {
    const vp: Record<string, unknown> = {}
    for (const v of game.vars) vp[keys[v.id]] = varSchema(v)
    props.vars = { type: 'object', properties: vp, required: Object.values(keys) }
    required.push('vars')
  }
  if (game.events.length || storyEvents) {
    props.events = {
      type: 'array',
      items: { type: 'object', properties: { name: { type: 'string' }, state: { type: 'string', enum: EVENT_STATES }, when: { type: 'string' }, note: { type: 'string' } }, required: ['name', 'state'] }
    }
    required.push('events')
  }
  if (t.endings.length) {
    props.ending = { type: 'string', enum: ['none', ...t.endings.map((e) => e.id)] }
    required.push('ending')
  }
  if (pictures.length) {
    props.picture = { type: 'string', enum: ['none', ...pictures.map((p) => p.key)] }
    required.push('picture')
  }
  const shape = [
    game.vars.length ? `"vars": { ${game.vars.map((v) => `"${keys[v.id]}": ${v.kind === 'number' ? '{ "change": 0, "why": "" }' : v.kind === 'flag' ? 'true' : v.kind === 'list' ? '{ "add": [], "remove": [] }' : '"…"'}`).join(', ')} }` : '',
    game.events.length || storyEvents ? '"events": [{ "name": "…", "state": "upcoming|due|active|done|failed|missed", "when": "…", "note": "…" }]' : '',
    t.endings.length ? `"ending": "none" or one of ${t.endings.map((e) => `"${e.id}"`).join(', ')}` : '',
    pictures.length ? `"picture": "none" or one of ${pictures.map((p) => JSON.stringify(p.key)).join(', ')}` : ''
  ].filter(Boolean)
  parts.push(`Reply with JSON: { ${shape.join(', ')} }`)
  return { system: TRACKER_SYSTEM, prompt: parts.join('\n\n'), schema: { type: 'object', properties: props, required }, keys }
}

export interface TrackerRead {
  vars: Record<ID, VarValue>
  changes: VarChange[]
  events: TrackedEvent[]
  /** The ending the tracker named (only a candidate: `settleEnding` decides). */
  ending?: ID
  /** A registered picture it picked (its id). */
  picture?: ID
}

/** The registered pictures with the names the tracker picks by (made unique). */
export function picturesOf(game: StoryGame): { id: ID; key: string; when?: string }[] {
  const used = new Set<string>()
  const out: { id: ID; key: string; when?: string }[] = []
  for (const p of game.pictures ?? []) {
    if (!p.assetId) continue
    let k = p.name.trim() || 'Picture'
    for (let i = 2; used.has(k.toLowerCase()); i++) k = `${p.name.trim() || 'Picture'} ${i}`
    used.add(k.toLowerCase())
    out.push({ id: p.id, key: k, ...(p.when?.trim() ? { when: p.when.trim() } : {}) })
  }
  return out
}

const asObj = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined)
const asStr = (x: unknown): string => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '')

function eventState(x: unknown): EventState | undefined {
  const s = asStr(x).toLowerCase()
  if (!s) return undefined
  if ((EVENT_STATES as string[]).includes(s)) return s as EventState
  if (/^(ongoing|happening|in progress|under way|underway|started|now)/.test(s)) return 'active'
  if (/^(complete|finished|over|resolved|happened)/.test(s)) return 'done'
  if (/^(pending|planned|scheduled|soon|later|future|not yet)/.test(s)) return 'upcoming'
  if (/^(expired|passed|skipped)/.test(s)) return 'missed'
  if (/^(cancel|abort|lost|ruined)/.test(s)) return 'failed'
  return undefined
}

/**
 * The tracker's reply, read leniently (names to ids, numbers clamped to their step and range, lists from add / remove
 * or as a whole, flags from yes / no) — anything unreadable keeps its value from before.
 */
export function readTracker(raw: unknown, game: StoryGame, before: TurnState | undefined, turn: number, req: Pick<TrackerRequest, 'keys'>, endings: StoryEnding[] = [], newId: () => string = randomId): TrackerRead {
  const obj = asObj(raw) ?? {}
  const prev = valuesOf(game, before)
  const vars: Record<ID, VarValue> = { ...prev }
  const changes: VarChange[] = []
  const got = asObj(obj.vars) ?? asObj(obj.state) ?? asObj(obj.status) ?? {}
  // The reply's keys to variables: the key Stitch gave it first, then by name.
  const byKey = new Map<string, StoryVar>()
  for (const v of game.vars) byKey.set(req.keys[v.id]?.toLowerCase() ?? v.name.toLowerCase(), v)
  for (const [k, val] of Object.entries(got)) {
    const v = byKey.get(k.toLowerCase()) ?? findVar(game, k)
    if (!v) continue
    const from = prev[v.id]
    let to: VarValue | undefined
    let why: string | undefined
    if (v.kind === 'number') {
      const o = asObj(val)
      const step = stepOf(v)
      if (o) {
        const ch = typeof o.change === 'number' ? o.change : parseFloat(asStr(o.change ?? o.delta ?? o.by))
        why = asStr(o.why ?? o.reason) || undefined
        if (Number.isFinite(ch)) to = clampNum(v, (from as number) + Math.max(-step, Math.min(step, Math.round(ch))))
        else if (o.value !== undefined) to = coerce(v, o.value)
      } else if (typeof val === 'string' && /^[+-]\s*\d/.test(val.trim())) {
        to = clampNum(v, (from as number) + Math.max(-step, Math.min(step, Math.round(parseFloat(val.replace(/\s/g, ''))))))
      } else {
        // A whole value: kept within the step from before.
        const n = coerce(v, val) as number | undefined
        if (typeof n === 'number') to = clampNum(v, (from as number) + Math.max(-step, Math.min(step, n - (from as number))))
      }
    } else if (v.kind === 'list') {
      const o = asObj(val)
      const had = Array.isArray(from) ? from : []
      if (o && (o.add !== undefined || o.remove !== undefined)) {
        const add = (coerce(v, o.add ?? []) as string[]) ?? []
        const remove = new Set(((coerce(v, o.remove ?? []) as string[]) ?? []).map((s) => s.toLowerCase()))
        to = dedupe([...had.filter((it) => !remove.has(it.toLowerCase()) && ![...remove].some((r) => it.toLowerCase().includes(r) && r.length > 3)), ...add])
      } else {
        to = coerce(v, val)
      }
    } else {
      to = coerce(v, val)
      if (v.kind === 'text' && to === '') to = undefined
    }
    if (to === undefined) continue
    vars[v.id] = to
    if (!same(from, to)) changes.push({ id: v.id, from, to, ...(why ? { why } : {}) })
  }
  const events = readEvents(obj.events, game, before, turn, newId)
  const endIds = new Set(endings.map((e) => e.id))
  const endRaw = asStr(obj.ending)
  const ending = endIds.has(endRaw) ? endRaw : endings.find((e) => norm(e.name) === norm(endRaw))?.id
  // Only a picture the creator registered: by its key, else its name.
  const picRaw = norm(asStr(obj.picture ?? obj.image))
  const pics = picturesOf(game)
  const picture = picRaw && picRaw !== 'none' ? pics.find((p) => norm(p.key) === picRaw)?.id : undefined
  return { vars, changes, events, ...(ending ? { ending } : {}), ...(picture ? { picture } : {}) }
}

function same(a: VarValue | undefined, b: VarValue | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i])
  return a === b
}

function readEvents(raw: unknown, game: StoryGame, before: TurnState | undefined, turn: number, newId: () => string): TrackedEvent[] {
  // Where they stood for this passage (planned ones made due by their turn count too).
  const prev = eventsNow(game, before, turn)
  const out = new Map(prev.map((e) => [e.id, { ...e }]))
  const list = Array.isArray(raw) ? raw : []
  const match = (name: string): TrackedEvent | undefined => {
    const n = norm(name)
    if (!n) return undefined
    const all = [...out.values()]
    return all.find((e) => norm(e.name) === n) ?? all.find((e) => n.length > 4 && (norm(e.name).includes(n) || n.includes(norm(e.name))))
  }
  for (const item of list) {
    const o = asObj(item)
    if (!o) continue
    const name = asStr(o.name ?? o.event ?? o.title)
    const state = eventState(o.state ?? o.status)
    if (!name || !state) continue
    const when = asStr(o.when).slice(0, 80) || undefined
    const note = asStr(o.note ?? o.what).slice(0, 200) || undefined
    const had = match(name)
    if (had) {
      // Over is over: a done / failed / missed event doesn't come back.
      if (FINAL.has(had.state) && !FINAL.has(state)) continue
      if (had.state !== state) out.set(had.id, { ...had, state, since: turn, ...(when && !had.planned ? { when } : {}), ...(note ? { note } : {}) })
      else if (note && !had.planned) out.set(had.id, { ...had, note })
      continue
    }
    // A new one: only what the story set up, and only while the story keeps its own events.
    if (game.storyEvents === false) continue
    const id = newId()
    out.set(id, { id, name: name.slice(0, 80), state, since: turn, ...(when ? { when } : {}), ...(note ? { note } : {}) })
  }
  // The story's own events that are long over drop off (planned ones stay, for the record).
  return [...out.values()].filter((e) => e.planned || !FINAL.has(e.state) || turn - e.since <= 6).slice(-40)
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 12)
}

// ─── Endings ─────────────────────────────────────────────────────────────────

export const DEFAULT_ENDING_TURN = 10
export const DEFAULT_ENDING_EVERY = 5

/** The endings checked at `turn` (from their minimum turn, every few turns), leaving out ones already reached. */
export function endingsDue(game: StoryGame, turn: number, reached: ID[] = []): StoryEnding[] {
  if (!gameOn(game) || !game.endings.length) return []
  const every = Math.max(1, Math.round(game.endingEvery ?? DEFAULT_ENDING_EVERY))
  const done = new Set(reached)
  return game.endings.filter((e) => !done.has(e.id) && (e.conditions.trim() || !!e.requires?.conds.length) && turn >= (e.minTurn ?? DEFAULT_ENDING_TURN) && (turn - (e.minTurn ?? DEFAULT_ENDING_TURN)) % every === 0)
}

/** The due endings that need the tracker's verdict (conditions in words); ones with rules alone are code's to decide. */
export function judgedEndings(due: StoryEnding[]): StoryEnding[] {
  return due.filter((e) => e.conditions.trim())
}

/** Does one rule hold for these values? A variable that's gone, or a value of the wrong kind, never does. */
export function condHolds(game: StoryGame, c: EndingCond, values: Record<ID, VarValue>): boolean {
  const v = game.vars.find((x) => x.id === c.var)
  if (!v) return false
  const val = values[v.id]
  const low = (x: unknown): string => String(x ?? '').trim().toLowerCase()
  if (v.kind === 'number') {
    const n = typeof val === 'number' ? val : Number(val)
    const want = typeof c.value === 'number' ? c.value : Number(c.value)
    if (!Number.isFinite(n) || !Number.isFinite(want)) return false
    if (c.op === 'at-least') return n >= want
    if (c.op === 'at-most') return n <= want
    if (c.op === 'is') return n === want
    if (c.op === 'is-not') return n !== want
    return false
  }
  if (v.kind === 'flag') {
    const want = typeof c.value === 'boolean' ? c.value : /^(true|yes|y|on|1)$/i.test(String(c.value))
    if (c.op === 'is') return !!val === want
    if (c.op === 'is-not') return !!val !== want
    return false
  }
  if (v.kind === 'list') {
    const items = Array.isArray(val) ? val.map(low) : []
    const want = low(c.value)
    const has = !!want && items.some((it) => it === want || (want.length > 2 && it.includes(want)))
    if (c.op === 'has') return has
    if (c.op === 'lacks') return !has
    return false
  }
  const text = low(val)
  const want = low(c.value)
  if (c.op === 'is') return text === want
  if (c.op === 'is-not') return text !== want
  if (c.op === 'has') return !!want && text.includes(want)
  if (c.op === 'lacks') return !want || !text.includes(want)
  return false
}

/** All / any of the rules hold (no rules = they do). */
export function rulesHold(game: StoryGame, rules: EndingRules | undefined, values: Record<ID, VarValue>): boolean {
  const conds = rules?.conds ?? []
  if (!conds.length) return true
  return rules!.match === 'any' ? conds.some((c) => condHolds(game, c, values)) : conds.every((c) => condHolds(game, c, values))
}

const OP_WORDS: Record<EndingOp, string> = { 'at-least': 'at least', 'at-most': 'at most', is: 'is', 'is-not': 'is not', has: 'has', lacks: 'lacks' }

/** The rules in words ("Trust at least 70 and Inventory has the key"). */
export function rulesText(game: StoryGame, rules: EndingRules | undefined): string {
  const parts = (rules?.conds ?? []).map((c) => {
    const v = game.vars.find((x) => x.id === c.var)
    const val = v?.kind === 'flag' ? (c.value === true || /^(true|yes)$/i.test(String(c.value)) ? 'yes' : 'no') : String(c.value)
    return `${v?.name || '(a removed value)'} ${OP_WORDS[c.op]} ${val}`
  })
  return parts.join(rules?.match === 'any' ? ' or ' : ' and ')
}

/**
 * The ending a passage reaches, if any: the due endings in the creator's order (the first wins), each only while its
 * rules hold on the state after the passage; one with conditions in words also needs the tracker to have named it.
 */
export function settleEnding(game: StoryGame, due: StoryEnding[], values: Record<ID, VarValue>, named?: ID): ID | undefined {
  for (const e of due) {
    if (!rulesHold(game, e.requires, values)) continue
    if (!e.conditions.trim()) {
      if (e.requires?.conds.length) return e.id
      continue
    }
    if (e.id === named) return e.id
  }
  return undefined
}

/** Endings found in any playthrough of the story (one card per ending, the first time it was reached). */
export function endingsFound(runs: { endings?: ReachedEnding[] }[]): ReachedEnding[] {
  const out = new Map<ID, ReachedEnding>()
  for (const r of runs) for (const e of r.endings ?? []) if (!out.has(e.id) || out.get(e.id)!.at > e.at) out.set(e.id, e)
  return [...out.values()].sort((a, b) => a.at - b.at)
}

/** The two highest numbers, for the ending card. */
export function topNumbers(game: StoryGame, values: Record<ID, VarValue>): ReachedEnding['top'] {
  return game.vars
    .filter((v) => v.kind === 'number')
    .map((v) => ({ name: v.name, value: values[v.id] as number, max: v.max }))
    .sort((a, b) => (b.max ? b.value / b.max : b.value) - (a.max ? a.value / a.max : a.value))
    .slice(0, 2)
}

export function epiloguePrompt(ending: StoryEnding, opts: { title?: string; player?: string; state: string; recent: string }): { system: string; prompt: string } {
  return {
    system:
      'You write the epilogue of an interactive story that has reached one of its endings: two to four short paragraphs, past tense, in the story’s own voice — how it ends and what became of the people in it afterwards. Concrete, earned by what happened, no new twists, no recap of the whole story, no headings.',
    prompt: [
      opts.title ? `Story: ${opts.title}` : '',
      `Ending reached: ${ending.name}${ending.conditions ? ` — ${ending.conditions.trim()}` : ''}`,
      ending.epilogue?.trim() ? `The creator's note for this epilogue: ${ending.epilogue.trim()}` : '',
      opts.player ? `The player character: ${opts.player}` : '',
      opts.state ? `How things stand:\n${opts.state}` : '',
      `The last passages:\n${opts.recent}`,
      'Write the epilogue.'
    ]
      .filter(Boolean)
      .join('\n\n')
  }
}

// ─── Slash commands ──────────────────────────────────────────────────────────

/** Commands every story has. `{{input|…}}` = what's typed after the command, else the words after the bar. */
export const BUILTIN_COMMANDS: StoryCommand[] = [
  { id: 'builtin:recap', name: 'recap', description: 'Summarize the story so far', aside: true, prompt: 'Recap the story so far in a few short paragraphs: what has happened, where things stand now and what is still unresolved. Plain and clear. This is out of the story — don’t continue it.' },
  {
    id: 'builtin:inner',
    name: 'inner',
    description: 'Show a character’s inner thoughts',
    aside: true,
    prompt: 'Show the inner thoughts of {{input|the character closest to {{user}} in the scene}} right now, in the first person, as an inner monologue: what they really feel, want and fear about this moment and about {{user}}. No one in the story hears it.'
  },
  {
    id: 'builtin:diary',
    name: 'diary',
    description: 'Write today’s diary entry',
    aside: true,
    prompt: 'Write today’s diary entry by {{input|{{user}}}}, dated with the story’s date: what happened today, in their own voice, honest about how they feel. Out of the story — don’t continue it.'
  },
  { id: 'builtin:ooc', name: 'ooc', description: 'Ask the storyteller something, out of character', aside: true, prompt: 'Out of character, as the storyteller, answer: {{input|what should {{user}} know about where the story stands?}} Be direct and helpful. Don’t continue the story.' },
  { id: 'builtin:suggest', name: 'suggest', description: 'Suggest what to do next', aside: true, prompt: 'Suggest four different things {{user}} could do next — bold, careful, clever and unexpected — one short line each, in the second person. Don’t continue the story.' },
  {
    id: 'builtin:timeskip',
    name: 'timeskip',
    description: 'Skip ahead in time',
    prompt: 'Skip ahead {{input|to the next moment that matters}}. Tell in a few sentences what happened in between, keeping everyone’s plans and appointments, then pick the story up at the new moment.'
  },
  { id: 'builtin:describe', name: 'describe', description: 'Describe someone or something in detail', prompt: 'Pause the action and describe {{input|the scene}} in rich, concrete detail — what can be seen, heard and felt — then leave the moment open for {{user}}.' },
  { id: 'builtin:twist', name: 'twist', description: 'Something unexpected happens', prompt: 'Something unexpected happens now that fits the story and raises the stakes. Make it grow out of what is already going on.' }
]

/** The commands a story offers, by name: the story's own first, then the user's, then the built-in ones. */
export function commandsFor(story: StoryCommand[] = [], mine: StoryCommand[] = []): StoryCommand[] {
  const out: StoryCommand[] = []
  const seen = new Set<string>()
  for (const c of [...story, ...mine, ...BUILTIN_COMMANDS]) {
    const n = commandName(c.name)
    if (!n || seen.has(n)) continue
    seen.add(n)
    out.push({ ...c, name: n })
  }
  return out
}

export function commandName(name: string): string {
  return name
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '')
    .slice(0, 32)
}

/** "/inner Nina" → the command and what follows it (undefined = not a command). */
export function parseSlash(text: string, commands: StoryCommand[]): { command: StoryCommand; input: string } | undefined {
  const m = text.trim().match(/^\/([\p{L}\p{N}_-]+)(?:\s+([\s\S]*))?$/u)
  if (!m) return undefined
  const c = commands.find((x) => x.name === m[1].toLowerCase())
  return c ? { command: c, input: (m[2] ?? '').trim() } : undefined
}

/** `{{input}}` / `{{input|what to say without it}}` in a command's prompt. */
const INPUT_RE = /\{\{input(?:\|((?:[^{}]|\{\{[^{}]*\}\})*))?\}\}/gi

/** The command's instruction for this turn: {{input}} filled (or what was typed added), {{user}} left for the context's fill. */
export function commandInstruction(prompt: string, input: string, aside: boolean): string {
  const typed = input.trim()
  let body = prompt.trim()
  if (/\{\{input/i.test(body)) body = body.replace(INPUT_RE, (_m, fallback?: string) => typed || (fallback ?? '').trim()).replace(/\s{2,}/g, ' ')
  else if (typed) body += `\n(The player adds: ${typed})`
  return aside ? `[Out of the story — answer only this, and don't continue the story: ${body}]` : `[The player asks for this next: ${body}]`
}

// ─── Setting a game up with AI ───────────────────────────────────────────────

export const SETUP_SYSTEM = `You design the game systems of an interactive story so it plays like a game while staying a story. From the story's setup, propose:
- vars: what the story should track. World state the reader sees every turn (the story's date, time of day, location, weather — whatever this story's world has, in its own terms), the player's state (health, money, rank, an ability…), relationship numbers with the main characters (0..100, each with 2–4 levels that say how that person acts while it's in range), yes / no flags for big story facts, and lists (inventory, allies, secrets learned). 4–10 in all; only what this story would really use.
- events: 1–4 things planned to happen (a festival, an attack, a deadline), each with when (in the story's terms, or "turn N") and what happens.
- endings: 2–4 endings, each with clear conditions and a minimum turn (10–40).
Start values come from the setup. Names are short (1–3 words). Reply with the JSON object only.`

export const SETUP_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    vars: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string', enum: ['text', 'number', 'flag', 'list'] },
          hint: { type: 'string' },
          start: { type: 'string' },
          min: { type: 'number' },
          max: { type: 'number' },
          show: { type: 'boolean' },
          levels: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, min: { type: 'number' }, max: { type: 'number' }, prompt: { type: 'string' } }, required: ['name', 'min', 'max', 'prompt'] } }
        },
        required: ['name', 'kind']
      }
    },
    events: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, when: { type: 'string' }, what: { type: 'string' } }, required: ['name', 'what'] } },
    endings: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, conditions: { type: 'string' }, minTurn: { type: 'number' }, hint: { type: 'string' } }, required: ['name', 'conditions'] } }
  },
  required: ['vars', 'events', 'endings']
}

/** The story model's proposal as a game (unreadable parts left out). */
export function readSetup(raw: unknown, newId: () => string = randomId): Partial<StoryGame> {
  const o = asObj(raw) ?? {}
  const vars: StoryVar[] = []
  for (const item of Array.isArray(o.vars) ? o.vars : []) {
    const v = asObj(item)
    const name = asStr(v?.name).slice(0, 40)
    if (!v || !name) continue
    const kind = (['text', 'number', 'flag', 'list'] as VarKind[]).includes(v.kind as VarKind) ? (v.kind as VarKind) : 'text'
    const out: StoryVar = { id: newId(), name, kind, ...(asStr(v.hint) ? { hint: asStr(v.hint).slice(0, 240) } : {}) }
    if (kind === 'number') {
      out.min = typeof v.min === 'number' ? v.min : 0
      out.max = typeof v.max === 'number' && v.max > (out.min ?? 0) ? v.max : 100
      const levels: StoryLevel[] = []
      for (const l of Array.isArray(v.levels) ? v.levels : []) {
        const lv = asObj(l)
        if (!lv || !asStr(lv.name) || typeof lv.min !== 'number' || typeof lv.max !== 'number') continue
        levels.push({ id: newId(), name: asStr(lv.name).slice(0, 30), min: lv.min, max: lv.max, prompt: asStr(lv.prompt).slice(0, 300) })
      }
      if (levels.length) out.levels = levels
    }
    if (typeof v.show === 'boolean') out.show = v.show
    const start = coerce(out, v.start)
    if (start !== undefined && start !== '' && !(Array.isArray(start) && !start.length)) out.start = start
    vars.push(out)
  }
  const events: StoryEvent[] = []
  for (const item of Array.isArray(o.events) ? o.events : []) {
    const e = asObj(item)
    if (!e || !asStr(e.name) || !asStr(e.what)) continue
    events.push({ id: newId(), name: asStr(e.name).slice(0, 60), when: asStr(e.when).slice(0, 80) || undefined, what: asStr(e.what).slice(0, 400) })
  }
  const endings: StoryEnding[] = []
  for (const item of Array.isArray(o.endings) ? o.endings : []) {
    const e = asObj(item)
    if (!e || !asStr(e.name) || !asStr(e.conditions)) continue
    endings.push({
      id: newId(),
      name: asStr(e.name).slice(0, 60),
      conditions: asStr(e.conditions).slice(0, 500),
      ...(typeof e.minTurn === 'number' ? { minTurn: Math.max(1, Math.round(e.minTurn)) } : {}),
      ...(asStr(e.hint) ? { hint: asStr(e.hint).slice(0, 160) } : {})
    })
  }
  return { ...(asStr(o.title) ? { title: asStr(o.title).slice(0, 24) } : {}), vars, events, endings }
}

// ─── The box ─────────────────────────────────────────────────────────────────

/** The box as text (what Copy gives): "TURN: 21 | DATE: … | LOCATION: …" then the rest on lines. */
export function boxText(game: StoryGame, values: Record<ID, VarValue>, turn: number): string {
  const vars = game.vars.filter(shown)
  const head = [`TURN: ${turn}`, ...vars.filter((v) => v.kind === 'text').slice(0, 4).map((v) => `${v.name.toUpperCase()}: ${formatValue(v, values[v.id])}`)]
  const rest = vars.filter((v) => !(v.kind === 'text' && vars.filter((x) => x.kind === 'text').indexOf(v) < 4)).map((v) => `${v.name}: ${formatValue(v, values[v.id])}`)
  return [head.join(' | '), ...rest].join('\n')
}

/** A preset world box: the story's date, time, place and weather. */
export function worldPreset(newId: () => string = randomId): StoryVar[] {
  return [
    { id: newId(), name: 'Date', kind: 'text', hint: 'The story’s date, in its own calendar' },
    { id: newId(), name: 'Time', kind: 'text', hint: 'Time of day' },
    { id: newId(), name: 'Location', kind: 'text', hint: 'Where the player is, as specific as the story says' },
    { id: newId(), name: 'Weather', kind: 'text', hint: 'Weather and temperature where the player is' }
  ]
}

/**
 * The info panel's starter box (a story with nothing to show when its info panel is switched on): the world, then the
 * player's condition, what they carry and who they know — what an OOC-style INFO panel shows. "Set it up with AI" adds
 * the story's own (an alias, powers, a rank…).
 */
export function infoPreset(newId: () => string = randomId): StoryVar[] {
  return [
    ...worldPreset(newId),
    { id: newId(), name: 'Health', kind: 'text', hint: 'The player’s condition in a few words: injuries, tiredness, anything affecting them' },
    { id: newId(), name: 'Inventory', kind: 'list', show: true, hint: 'What the player carries or owns that matters to the story' },
    {
      id: newId(),
      name: 'Relationships',
      kind: 'list',
      show: true,
      hint: 'Each person the player knows, one item each with how they stand: "Mira — wary ally". When that changes, remove the name and add the new item'
    }
  ]
}

/** Fenced blocks (``` … ```, one still open at the end too): the status boxes a story's own instructions ask for. */
const BOX_FENCE = /```[^\n`]*\n[\s\S]*?(?:\n?```|$)/g

/** Does this passage carry a status box (a fenced block)? */
export function hasStatusBox(text: string): boolean {
  return /```[^\n`]*\n/.test(text)
}

/** The passage without its status boxes (the info panel off: never shown, never read back to the narrator). */
export function withoutStatusBoxes(text: string): string {
  if (!text.includes('```')) return text
  return text
    .replace(BOX_FENCE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** For the narrator while the info panel is off: write only the story, whatever its own instructions say about a box. */
export const NO_INFO_PANEL = '[No info panel: write only the story — no status box, stat block, INFO panel or code block, even where the instructions above ask for one.]'
