// A story's OLDER memory (before Hindsight's system — `@shared/hindsight`, `hindsight-run.ts`): read as the turn's
// memory only while a story has no bank yet (it becomes one — `fromOldMemory` — the first time its bank is made), as the
// user's reference app kept it: the scenes played so far, each a titled paragraph of
// what happened (the latest few short-term, everything before them long-term), where things stand now (status), the
// people who matter to the player (relationships) and what the player is working towards (goal).
//
// The story model writes it in the background after turns (`memory-run.ts`, from `turn.ts upkeep`): the newest
// `LAG` actions wait (they're in the context word for word, and retries happen there), then each stretch of
// passages becomes one to three scenes. A scene remembers its actions (`actionsSig`), so a retry, edit or undo there
// makes it stale: it's left out of the context and written again. Every turn's context reads it
// (`context.ts`, `memoryPick`); the side panel's Memory tab shows and edits it (`play/MemoryPanel.tsx`).
// Pure: no store, no model calls — `scripts/test-story-memory.mjs` tests it.
import type { StoryAction, StoryMemory, StoryMemoryScene, StoryRelationship } from '@shared/types'
import { contextLine, isAiAction, tokens } from './text'

/** Short-term scenes kept before the older ones move to long-term. */
export const SHORT_KEEP = 4
/** The newest actions aren't remembered yet. */
export const LAG = 4
/** A stretch of passages still in the context waits for this many characters before it's remembered. */
const MIN_CHARS = 2400
/** At most this much goes to the model at once. */
const MAX_CHARS = 9000
const MAX_ACTIONS = 16

const EMPTY: StoryMemory = Object.freeze({ scenes: [], relationships: [] }) as StoryMemory

export function memoryOf(doc: { memory?: StoryMemory }): StoryMemory {
  return doc.memory ?? EMPTY
}

/** Actions that are part of the story's text (not pictures, not empty). */
export function counted(a: StoryAction | undefined): a is StoryAction {
  return !!a && a.type !== 'see' && !!a.text.trim()
}

function fnv(s: string, h: number): number {
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/** The actions `from`..`upTo` as they are now: id, length and both ends of each text. */
export function actionsSig(actions: StoryAction[], from: number, upTo: number): string {
  if (from < 0 || upTo >= actions.length) return 'gone'
  let h = 0x811c9dc5
  for (let i = from; i <= upTo; i++) {
    const a = actions[i]
    if (!counted(a)) continue
    h = fnv(`${a.id}|${a.text.length}|${a.text.slice(0, 48)}|${a.text.slice(-48)}\n`, h)
  }
  return h.toString(36)
}

/** A scene whose passages changed since it was written (and whose words aren't the user's). */
export function isStale(s: StoryMemoryScene, actions: StoryAction[]): boolean {
  if (s.manual || s.byUser) return false
  return actionsSig(actions, s.from, s.upTo) !== s.sig
}

/** The status as of passages that are still there as they were (the user's own words always are). */
export function statusLive(m: StoryMemory, actions: StoryAction[]): boolean {
  const st = m.status
  if (!st?.text.trim()) return false
  return !!st.byUser || actionsSig(actions, st.from, st.upTo) === st.sig
}

/** Scenes in story order (a scene the user added sits where it was added). */
export function inOrder(scenes: StoryMemoryScene[]): StoryMemoryScene[] {
  return [...scenes].sort((a, b) => a.upTo - b.upTo || a.from - b.from || a.createdAt - b.createdAt)
}

/** Actions that remembered scenes cover. */
function coverage(scenes: StoryMemoryScene[], length: number): Uint8Array {
  const covered = new Uint8Array(length)
  for (const s of scenes) {
    if (s.manual) continue
    for (let i = Math.max(0, s.from); i <= Math.min(s.upTo, length - 1); i++) covered[i] = 1
  }
  return covered
}

/** How many story passages (up to the newest `LAG`) aren't remembered yet. */
export function unremembered(actions: StoryAction[], scenes: StoryMemoryScene[]): number {
  const end = actions.length - 1 - LAG
  const covered = coverage(scenes, actions.length)
  let n = 0
  for (let i = 0; i <= end; i++) if (!covered[i] && counted(actions[i])) n++
  return n
}

/**
 * The next stretch of passages to remember (`from`..`upTo`, indices into `actions`), or null while there's nothing
 * to do yet. `firstInContext`: the oldest action the last turn's context still had — passages before it are
 * remembered right away, however few; passages still in it wait until there's enough for a scene (`MIN_CHARS`),
 * unless they fill a gap before scenes already remembered (one written again after a retry). `Infinity` = take
 * everything that's there (catching up on a whole story).
 */
export function nextChunk(actions: StoryAction[], scenes: StoryMemoryScene[], firstInContext: number): { from: number; upTo: number } | null {
  const end = actions.length - 1 - LAG
  const covered = coverage(scenes, actions.length)
  let from = -1
  for (let i = 0; i <= end; i++) {
    if (!covered[i] && counted(actions[i])) {
      from = i
      break
    }
  }
  if (from < 0) return null
  let upTo = from
  let chars = 0
  let count = 0
  for (let i = from; i <= end; i++) {
    if (covered[i]) break
    const a = actions[i]
    if (!counted(a)) {
      upTo = i
      continue
    }
    if (count > 0 && (chars + a.text.length > MAX_CHARS || count >= MAX_ACTIONS)) break
    chars += a.text.length
    count++
    upTo = i
  }
  const full = count >= MAX_ACTIONS || chars >= MIN_CHARS
  const gap = upTo < end && !!covered[upTo + 1]
  const leaving = from < firstInContext
  if (!(full || gap || leaving)) return null
  // End on a passage of the story, so the player's last move goes with what came of it (a gap keeps its end: it
  // runs into scenes already remembered).
  if (!gap) {
    let k = upTo
    while (k > from && !(counted(actions[k]) && isAiAction(actions[k]))) k--
    if (k > from) upTo = k
  }
  return { from, upTo }
}

// ─── The writer's prompt and answer ──────────────────────────────────────────

/** What the writer is told besides the passages. */
export interface WriterBrief {
  title: string
  /** The player character's name ('' / "You" = unnamed). */
  player: string
  essentials: string
  memory: StoryMemory
}

export interface WriterPassage {
  /** Index into the adventure's actions. */
  index: number
  text: string
}

export function passagesOf(actions: StoryAction[], from: number, upTo: number): WriterPassage[] {
  const out: WriterPassage[] = []
  for (let i = from; i <= upTo; i++) {
    const a = actions[i]
    if (!counted(a)) continue
    const t = isAiAction(a) ? a.text.trim() : contextLine(a)
    out.push({ index: i, text: t.length > 2600 ? `${t.slice(0, 2600)}…` : t })
  }
  return out
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** The player's name for the writer: "the player" while it isn't known. */
export function playerName(name: string): string {
  const n = name.trim()
  return n && !/^(you|player)$/i.test(n) ? n : 'the player'
}

export const WRITER_SYSTEM =
  'You keep the memory of an interactive story: an accurate record of what happened, which the narrator reads later instead of the old passages. Record plain facts: who did what, what was said, decided, promised or revealed, and what changed between people. Present tense, third person. Keep names, places, objects, numbers and other specifics. Never invent anything, never continue the story, no flowery language.'

export function writerPrompt(brief: WriterBrief, passages: WriterPassage[]): string {
  const who = playerName(brief.player)
  const m = brief.memory
  const goalByUser = !!m.goal?.byUser && !!m.goal.text.trim()
  const last = inOrder(m.scenes.filter((s) => !s.manual && s.upTo < (passages[0]?.index ?? 0))).slice(-1)[0]
  const people = m.relationships.slice(0, 24).map((r) => `- ${r.name}${r.role ? ` (${r.role})` : ''}: ${clip(r.text, 220)}`)
  const lines = [
    brief.title && `Story: ${brief.title}`,
    who === 'the player'
      ? 'The player character is "you" in the passages; call them "the player". Lines starting with ">" are what the player did or said.'
      : `The player character is ${who}. In the passages, "you" is ${who}; lines starting with ">" are what ${who} did or said.`,
    brief.essentials.trim() && `Premise: ${clip(brief.essentials, 700)}`,
    m.goal?.text.trim() && `Goal so far: ${clip(m.goal.text, 300)}`,
    people.length && `People so far:\n${people.join('\n')}`,
    m.status?.text.trim() && `Where things stood: ${clip(m.status.text, 600)}`,
    last && `The scene before: ${last.title}${last.when ? ` (${last.when})` : ''}: ${clip(last.text, 700)}`
  ].filter(Boolean)
  const numbered = passages.map((p, i) => `[${i + 1}] ${p.text}`).join('\n\n')
  const shape = `{"scenes": [{"title": "...", "when": "...", "passages": "1-${passages.length}", "summary": "..."}], "status": "...", "people": [{"name": "...", "role": "...", "about": "..."}]${goalByUser ? '' : ', "goal": "..."'}}`
  const rules = [
    `- scenes: one per place or stretch of time, in order. Most stretches are one scene; a change of place or a jump in time starts another (at most 3). title: 2–4 words naming what happens ("The Track", "Room Setup"). when: the day and time in the story if the passages say it or make it clear ("Sun 11:49", "Friday night", "Day 3, dawn"), else "". passages: the numbered passages it covers. summary: 3–6 sentences on what happened.`,
    `- status: 2–4 sentences on where things stand at the end: where ${who} is and with whom, how things are between them, what is still unresolved.`,
    `- people: everyone new in these passages and anyone whose role or relationship with ${who} changed. name; role = what they are to ${who} in 1–3 words ("Girlfriend", "Roommate", "Rival"); about = 1–2 sentences on who they are to ${who} now and how things stand. [] if nobody.`,
    goalByUser ? `- The player set ${who}'s goal themselves (${clip(m.goal!.text, 200)}): don't change it.` : `- goal: one sentence on what ${who} is working towards now, or "" if it hasn't changed.`
  ]
  return `${lines.join('\n')}\n\nPassages to remember (numbered):\n${numbered}\n\nReturn JSON:\n${shape}\n${rules.join('\n')}`
}

export interface WrittenScene {
  title: string
  when?: string
  text: string
  /** Which passages (1-based, inclusive) it covers, as the model said. */
  first?: number
  last?: number
}

export interface WriterAnswer {
  scenes: WrittenScene[]
  status?: string
  people: { name: string; role: string; text: string }[]
  goal?: string
}

const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : typeof v === 'number' ? String(v) : '')

function range(v: unknown): { first?: number; last?: number } {
  if (Array.isArray(v)) {
    const nums = v.map(Number).filter((n) => Number.isFinite(n))
    return nums.length ? { first: Math.min(...nums), last: Math.max(...nums) } : {}
  }
  const nums = (str(v).match(/\d+/g) ?? []).map(Number)
  return nums.length ? { first: nums[0], last: nums[nums.length - 1] } : {}
}

/** Read the model's answer leniently (small models rename keys and nest things). Null = nothing usable. */
export function readAnswer(raw: unknown): WriterAnswer | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const list = (o.scenes ?? o.memories ?? o.entries ?? o.scene) as unknown
  const items = Array.isArray(list) ? list : list && typeof list === 'object' ? [list] : typeof o.summary === 'string' ? [{ summary: o.summary, title: o.title }] : []
  const scenes: WrittenScene[] = []
  for (const it of items) {
    if (!it || typeof it !== 'object') {
      if (str(it).length > 20) scenes.push({ title: '', text: str(it) })
      continue
    }
    const s = it as Record<string, unknown>
    const text = str(s.summary ?? s.text ?? s.memory ?? s.content ?? s.description)
    if (text.length < 20) continue
    const when = str(s.when ?? s.time ?? s.date)
    scenes.push({ title: str(s.title ?? s.name ?? s.heading).replace(/^["“]|["”]$/g, '').slice(0, 60), when: when && !/^(none|unknown|n\/?a|-)$/i.test(when) ? when.slice(0, 40) : undefined, text, ...range(s.passages ?? s.range ?? s.covers) })
  }
  if (!scenes.length) return null
  const peopleRaw = (o.people ?? o.relationships ?? o.characters) as unknown
  const people = (Array.isArray(peopleRaw) ? peopleRaw : [])
    .map((p) => {
      if (!p || typeof p !== 'object') return null
      const r = p as Record<string, unknown>
      const name = str(r.name).replace(/\s*\(.*\)$/, '')
      const text = str(r.about ?? r.text ?? r.description ?? r.relationship)
      return name && text ? { name: name.slice(0, 60), role: str(r.role ?? r.relation).slice(0, 40), text } : null
    })
    .filter((p): p is WriterAnswer['people'][number] => !!p)
  const status = str(o.status ?? o.current ?? o.now)
  const goal = str(o.goal)
  return { scenes: scenes.slice(0, 3), status: status.length > 10 ? status : undefined, people, goal: goal.length > 6 && !/^(unchanged|same|none|n\/?a)\.?$/i.test(goal) ? goal : undefined }
}

/** Split the passages between the scenes as the model said (in order, every passage in one scene). */
export function sceneRanges(scenes: WrittenScene[], passages: WriterPassage[], from: number, upTo: number): { from: number; upTo: number }[] {
  const n = passages.length
  const starts: number[] = [0]
  for (let k = 1; k < scenes.length; k++) {
    const said = scenes[k].first
    const even = Math.round((k * n) / scenes.length)
    const at = said !== undefined && said - 1 > starts[k - 1] && said - 1 < n - (scenes.length - 1 - k) ? said - 1 : even
    starts.push(Math.max(starts[k - 1] + 1, Math.min(at, n - (scenes.length - k))))
  }
  return starts.map((s, k) => ({
    from: k === 0 ? from : passages[s].index,
    upTo: k === starts.length - 1 ? upTo : passages[starts[k + 1]].index - 1
  }))
}

/** Same person? "Emma" and "Emma Clarke", any case. */
export function samePerson(a: string, b: string): boolean {
  const x = a.trim().toLowerCase()
  const y = b.trim().toLowerCase()
  if (!x || !y) return false
  return x === y || x.split(/\s+/)[0] === y.split(/\s+/)[0]
}

/**
 * The memory with a written stretch put in: its scenes (stale ones the user didn't write dropped first), and — when
 * it's the newest stretch — where things stand, the people and the goal. Older short-term scenes move to long-term.
 * `sig` = the stretch as it was sent: when its passages changed meanwhile, nothing goes in.
 */
export function withWritten(m: StoryMemory, actions: StoryAction[], chunk: { from: number; upTo: number }, sig: string, answer: WriterAnswer, passages: WriterPassage[], now: number, newId: () => string): StoryMemory | null {
  if (actionsSig(actions, chunk.from, chunk.upTo) !== sig) return null
  const kept = m.scenes.filter((s) => !isStale(s, actions))
  const newest = !kept.some((s) => !s.manual && s.upTo > chunk.upTo)
  // Never more scenes than passages.
  const written = answer.scenes.slice(0, Math.max(1, passages.length))
  const ranges = sceneRanges(written, passages, chunk.from, chunk.upTo)
  const added: StoryMemoryScene[] = written.map((s, k) => ({
    id: newId(),
    title: s.title || s.when || s.text.split(/\s+/).slice(0, 4).join(' '),
    ...(s.when ? { when: s.when } : {}),
    text: s.text,
    from: ranges[k].from,
    upTo: ranges[k].upTo,
    sig: actionsSig(actions, ranges[k].from, ranges[k].upTo),
    tier: 'short',
    createdAt: now,
    updatedAt: now
  }))
  let scenes = promote([...kept, ...added])
  let relationships = m.relationships
  let status = m.status
  let goal = m.goal
  if (newest) {
    if (answer.status) status = { text: answer.status, from: chunk.from, upTo: chunk.upTo, sig, updatedAt: now }
    if (answer.goal && !goal?.byUser) goal = { text: answer.goal, updatedAt: now }
    relationships = mergePeople(relationships, answer.people, now, newId)
  }
  scenes = inOrder(scenes)
  return { ...m, scenes, relationships, ...(status ? { status } : {}), ...(goal ? { goal } : {}) }
}

/** The newest `SHORT_KEEP` written scenes that are short-term stay so, older ones move to long-term (the user's own stay where they put them). */
export function promote(scenes: StoryMemoryScene[]): StoryMemoryScene[] {
  const auto = inOrder(scenes.filter((s) => !s.manual && s.tier === 'short'))
  const moving = new Set(auto.slice(0, Math.max(0, auto.length - SHORT_KEEP)).map((s) => s.id))
  return moving.size ? scenes.map((s) => (moving.has(s.id) ? { ...s, tier: 'long' as const } : s)) : scenes
}

/** People the writer named, merged by name: new ones added, changed ones updated (unless the user wrote theirs). */
export function mergePeople(list: StoryRelationship[], people: WriterAnswer['people'], now: number, newId: () => string): StoryRelationship[] {
  const out = [...list]
  for (const p of people) {
    const at = out.findIndex((r) => samePerson(r.name, p.name))
    if (at < 0) out.push({ id: newId(), name: p.name, role: p.role, text: p.text, updatedAt: now })
    else if (!out[at].byUser) out[at] = { ...out[at], name: out[at].name.length >= p.name.length ? out[at].name : p.name, role: p.role || out[at].role, text: p.text, updatedAt: now }
  }
  return out
}

// ─── What a turn's context gets ──────────────────────────────────────────────

export interface MemoryPick {
  goal: string
  people: string
  /** Scenes in story order. */
  scenes: StoryMemoryScene[]
  status: string
  tokens: number
}

const STOP = new Set('the and that this with from have they them their there then than what when where which while your you are was were been into onto over under about after before again just very some more most such only also like will would could should said says around through'.split(' '))

function words(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}']{4,}/gu) ?? []) if (!STOP.has(w)) out.add(w)
  return out
}

export function sceneLine(s: StoryMemoryScene): string {
  return `- ${s.title}${s.when ? ` (${s.when})` : ''}: ${s.text.trim()}`
}

/**
 * What of the memory goes into a turn's context, within `budget` tokens: where things stand, the goal, the people
 * (those the recent passages name first) and the scenes from before the passages the context has word for word —
 * all short-term ones and the newest long-term ones first, then the long-term ones the recent passages bring up,
 * then the rest newest first — shown in story order.
 */
export function memoryPick(m: StoryMemory, actions: StoryAction[], firstInContext: number, budget: number, recent: string): MemoryPick {
  const none: MemoryPick = { goal: '', people: '', scenes: [], status: '', tokens: 0 }
  if (budget <= 0) return none
  let left = budget
  const take = (text: string): boolean => {
    const t = tokens(text) + 4
    if (t > left) return false
    left -= t
    return true
  }
  const status = statusLive(m, actions) && take(m.status!.text) ? m.status!.text.trim() : ''
  const goal = m.goal?.text.trim() && take(m.goal.text) ? m.goal.text.trim() : ''
  const lower = recent.toLowerCase()
  const named = (r: StoryRelationship): boolean => !!r.name.trim() && lower.includes(r.name.trim().toLowerCase().split(/\s+/)[0])
  const peopleLines: string[] = []
  for (const r of [...m.relationships.filter(named), ...m.relationships.filter((r) => !named(r))].slice(0, 16)) {
    const line = `- ${r.name}${r.role ? ` (${r.role})` : ''}: ${r.text.trim()}`
    if (!r.text.trim() || !take(line)) continue
    peopleLines.push(line)
  }
  const live = inOrder(m.scenes.filter((s) => s.text.trim() && !isStale(s, actions) && (s.manual || s.from < firstInContext)))
  const shortTerm = live.filter((s) => s.tier === 'short')
  const longTerm = live.filter((s) => s.tier === 'long')
  const kw = words(recent)
  const score = (s: StoryMemoryScene): number => {
    let n = 0
    for (const w of words(`${s.title} ${s.text}`)) if (kw.has(w)) n++
    return n
  }
  const newestLong = longTerm.slice(-3)
  const relevant = longTerm
    .slice(0, -3)
    .map((s) => ({ s, n: score(s) }))
    .filter((x) => x.n > 1)
    .sort((a, b) => b.n - a.n || b.s.upTo - a.s.upTo)
    .map((x) => x.s)
  const order = [...shortTerm.reverse(), ...newestLong.reverse(), ...relevant, ...longTerm.slice(0, -3).reverse()]
  const picked = new Set<string>()
  for (const s of order) {
    if (picked.has(s.id)) continue
    if (take(sceneLine(s))) picked.add(s.id)
  }
  return { goal, people: peopleLines.join('\n'), scenes: live.filter((s) => picked.has(s.id)), status, tokens: budget - left }
}

/** The memory as the narrator reads it (sections in the system prompt). */
export function memorySections(p: MemoryPick, section: (title: string, body: string) => string): string {
  return (
    section('Goal', p.goal) +
    section('Relationships', p.people) +
    section('Remembered scenes (oldest first)', p.scenes.map(sceneLine).join('\n')) +
    section('Where things stand', p.status)
  )
}
