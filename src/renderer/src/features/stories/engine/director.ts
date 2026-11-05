// Scene director: before a story still or clip, the story model plans the shot as JSON in one call —
// where the moment happens (and whether the place changed), time and light, the camera (shot size,
// angle, lens, POV / over-the-shoulder / third person, movement), who is in frame, where they stand,
// which way they face (→ the sheet angle whose reference is used), their action and expression, what
// the picture shows (`moment`: the action of the turn and the things it involves — the sword being
// lifted, not just the temple it lies in), the exact lines (verbatim from the passage; `dialogue.ts` decides who says what, the model only fills
// gaps) and the ambient sound. It keeps continuity with the previous shot (same place looks the same,
// people stay on their side of the frame) and keeps the adventure's scene state: where the story is
// now and every place it has been, each with the still that established its look.
//
// Poses (`poses.ts`): every subject gets their exact pose (posture, action, motion over a clip, hands, gaze, what they
// hold, their condition). The passage has the last word — its verbs are read for each person and override the model's
// reading — and what lasts carries over from the last moment shown or told (`carriedPeople`, `StoryScene.people`):
// someone who sat down stays seated in the same place, a drawn sword stays in hand, a wound stays, unless the story
// changes it or jumps ahead in time. The director is told both (WHERE EVERYONE WAS, WHAT THE PASSAGE SAYS).
//
// Who is in frame has one say (`presentSubjects`): the people the telling names (not those only spoken of or
// remembered), those still here from the shot just before (nobody walked out — `PoseCue.exit`, `StoryShot.exits`), the
// player when the passage puts them there (never in a POV shot); a turn's own pick (`StoryAction.cast`) goes on top.
import { nanoid } from 'nanoid'
import { canonicalRefTags, stripRefTags } from '@shared/ref-tags'
import type { Adventure, Character, ID, PlaceSetting, ScenePerson, SceneSetting, ShotAngle, ShotLine, ShotPose, ShotSubject, StoryAction, StoryPlace, StoryScene, StoryShot } from '@shared/types'
import { characterRefs } from '@/lib/characters'
import type { LlmChoice } from '@/lib/llm'
import type { FormatInfo } from '@/lib/prompt-format'
import { useOffline } from '@/lib/offline'
import { db } from '@/stores/db'
import { pronounInStory, pronounOf, resolveCharacter } from './cast-voices'
import { cardKeys, triggeredCards } from './context'
import { extractQuotes, findPerson, passageText, storyPeople, verbatim, type Person, type Quote } from './dialogue'
import { invoke, parseJsonLoose } from '@/lib/api'
import { complete, storyModel } from './llm'
import { characterById, PERSONA_ID, playerCharacter } from './player'
import { applyCue, carriedPose, narrationOnly, poseCues, reconcilePose, referredIn, stripPostureTags, timeJump, type PoseActor, type PoseCue, type Referral } from './poses'
import { storyLook } from './looks'
import { pictureMemory, pictureMemoryText, type PictureMemory } from '@shared/hindsight'
import { textSig as sharedTextSig } from '@shared/story-text'
import { recallInput } from './hindsight-run'
import { bareRoom, fixedSide, justOutside, mainRoom, placeSetting, settingCue } from './setting'
import { noteStoryPeople } from './story-characters'
import { isPlayerAction, playerLine } from './text'
import { helperEffort } from './thinking'

// ─── Story text around the moment ────────────────────────────────────────────

/** The last few passages up to and including `target` (See turns left out). */
export function recentStory(adv: Adventure, target: StoryAction, count = 4): string {
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const upto = idx >= 0 ? adv.actions.slice(0, idx + 1) : adv.actions
  return upto
    .filter((a) => a.type !== 'see')
    .slice(-count)
    .map((a) => (isPlayerAction(a) ? playerLine(a.type, a.text) : a.text))
    .join('\n\n')
}

/** The passage a shot shows: the turn itself, or for a See turn the passage before it. */
export function momentOf(adv: Adventure, target: StoryAction): StoryAction {
  if (target.type !== 'see') return target
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  return [...adv.actions.slice(0, idx)].reverse().find((a) => a.type !== 'see') ?? target
}

/**
 * The player's own turn that led into a passage ("You push the door open and step inside."), as the story reads it: the
 * actions between the last story passage and this one. Where the scene goes is often said there, not in the reply.
 */
export function leadIn(adv: Adventure, moment: StoryAction): string {
  const idx = adv.actions.findIndex((a) => a.id === moment.id)
  const out: string[] = []
  for (const a of [...(idx >= 0 ? adv.actions.slice(0, idx) : [])].reverse()) {
    if (a.type === 'see') continue
    if (!isPlayerAction(a)) break
    out.unshift(playerLine(a.type, a.text))
    if (out.length >= 2) break
  }
  return out.join('\n\n')
}

/** The story just before a passage (who "she" may be at its start). */
function storyBefore(adv: Adventure, moment: StoryAction, count = 2): string {
  const idx = adv.actions.findIndex((a) => a.id === moment.id)
  return (idx >= 0 ? adv.actions.slice(0, idx) : [])
    .filter((a) => a.type !== 'see')
    .slice(-count)
    .map(passageText)
    .join('\n\n')
}

/** A turn's shot while it is still the plan of its words (a retried or edited turn's old plan isn't). */
export function liveShot(a: StoryAction): StoryShot | undefined {
  return a.shot && (!a.shot.textSig || a.shot.textSig === textSig(a.text)) ? a.shot : undefined
}

/** The most recent shot planned before `target` (for the words those turns have now). */
export function previousShot(adv: Adventure, target: StoryAction): StoryShot | undefined {
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const before = idx >= 0 ? adv.actions.slice(0, idx) : adv.actions
  for (const a of [...before].reverse()) {
    const shot = liveShot(a)
    if (shot) return shot
  }
  return undefined
}

export function currentPlace(adv: Adventure): StoryPlace | undefined {
  const s = adv.scene
  return s?.places.find((p) => p.id === s.locationId)
}

/** The place of the previous shot, else where the story is now. */
function placeBefore(adv: Adventure, prev: StoryShot | undefined): StoryPlace | undefined {
  if (!prev) return currentPlace(adv)
  return adv.scene?.places.find((p) => p.id === prev.location.id) ?? { ...prev.location, seenAt: prev.createdAt }
}

// ─── Angles and positions ────────────────────────────────────────────────────

const FACINGS = ['camera', 'away', 'left', 'right', 'three-quarter-left', 'three-quarter-right'] as const

function normFacing(v: unknown): string {
  const t = String(v ?? '').toLowerCase().replace(/screen[- ]?/g, '').replace(/[_\s]+/g, '-')
  if (/back|away|behind/.test(t)) return 'away'
  if (/three|3\/4|quarter/.test(t)) return t.includes('right') ? 'three-quarter-right' : 'three-quarter-left'
  if (/^(left|profile-left|side-left)$/.test(t) || (t.includes('left') && !t.includes('right'))) return 'left'
  if (/^(right|profile-right|side-right)$/.test(t) || t.includes('right')) return 'right'
  return (FACINGS as readonly string[]).includes(t) ? t : 'camera'
}

/** Which sheet angle shows a person the way the shot does. */
export function angleFor(facing: string, camera: StoryShot['camera']): ShotAngle {
  if (facing === 'away') return 'back'
  if (facing === 'left') return 'profile-left'
  if (facing === 'right') return 'profile-right'
  if (facing === 'three-quarter-left') return 'three-quarter-left'
  if (facing === 'three-quarter-right') return 'three-quarter-right'
  if (/low/.test(camera.angle)) return 'low-angle'
  if (/high|overhead|bird/.test(camera.angle)) return 'high-angle'
  if (/wide|full|long/.test(camera.shot)) return 'full-body'
  return 'front'
}

export const POSITION_X: Record<ShotSubject['position'], number> = { left: 0.26, center: 0.5, right: 0.74 }

function normPosition(v: unknown): ShotSubject['position'] {
  const t = String(v ?? '').toLowerCase()
  return t.includes('left') ? 'left' : t.includes('right') ? 'right' : 'center'
}

const SHOTS = ['extreme wide', 'wide', 'full', 'medium', 'medium close-up', 'close-up', 'extreme close-up']

function normShot(v: unknown): string {
  const t = String(v ?? '').toLowerCase().replace(/\s*shot$/, '').trim()
  return SHOTS.includes(t) ? t : /extreme.*close|macro/.test(t) ? 'extreme close-up' : /close/.test(t) ? (/medium/.test(t) ? 'medium close-up' : 'close-up') : /extreme.*wide|establish/.test(t) ? 'extreme wide' : /wide|long/.test(t) ? 'wide' : /full/.test(t) ? 'full' : 'medium'
}

/** The camera in words: "Medium close-up, low angle, 35mm lens, over the player's shoulder." */
export function cameraWords(shot: Pick<StoryShot, 'camera'>, withMotion = false): string {
  const c = shot.camera
  const view = c.view === 'pov' ? "first-person POV through the player's eyes" : c.view === 'over-the-shoulder' ? "over-the-shoulder from behind the player" : ''
  const parts = [`${c.shot} shot`, c.angle, c.lens ? `${c.lens} lens` : '', view]
  if (withMotion && c.motion) parts.push(`camera: ${c.motion}`)
  return parts.filter(Boolean).join(', ')
}

// ─── Places ──────────────────────────────────────────────────────────────────

const placeKey = (s: string): string =>
  s
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

function findPlace(places: StoryPlace[], name: string | undefined): StoryPlace | undefined {
  const k = name ? placeKey(name) : ''
  if (!k) return undefined
  return places.find((p) => placeKey(p.name) === k) ?? places.find((p) => {
    if (/\s—\s/.test(p.name) || /\s—\s/.test(name ?? '')) return false
    const q = placeKey(p.name)
    return q.length > 3 && k.length > 3 && (q.includes(k) || k.includes(q))
  })
}

const ENTER =
  /\b(?:enter(?:s|ed)?|step(?:s|ped)?\s+(?:back\s+)?(?:(?:out\s+)?(?:onto|into|in(?:to)?)|inside)|walk(?:s|ed)?\s+(?:back\s+)?(?:in)?to|push(?:es|ed)?\s+(?:open\s+)?(?:through\s+)?the\s+doors?\s+(?:of|to|into)|arriv(?:e|es|ed)\s+(?:at|in)|reach(?:es|ed)?|return(?:s|ed)?\s+to|head(?:s|ed)?\s+(?:back\s+)?(?:in)?to|(?:back|out)\s+(?:onto|into)|emerge(?:s|d)?\s+(?:onto|into))\s+(?:the\s+)?/gi

/** Is `name` this place (its name, or named in its description)? */
function samePlace(p: Pick<StoryPlace, 'name' | 'description'>, name: string): boolean {
  const a = placeKey(p.name)
  const b = placeKey(name)
  if (!a || !b) return false
  if (a === b) return true
  // A room of a building ("The Gilded Stag — back room") is only itself, never the building or another of its rooms.
  if (/\s—\s/.test(p.name) || /\s—\s/.test(name)) return false
  return (b.length > 3 && a.includes(b)) || (a.length > 3 && b.includes(a)) || (b.length > 4 && placeKey(p.description).includes(b))
}

const mentions = (text: string | undefined, name: string): boolean => !!text && placeKey(text).includes(placeKey(name))

/**
 * Where the passage itself puts the scene: a location card it names (entered or not), else a proper name
 * right after a verb of arriving ("push through the door of the Gilded Stag", "step back out onto Lantern Row").
 */
export function placeCue(passage: string, adv: Pick<Adventure, 'cards'>): { name: string; description: string; card?: boolean; entered: boolean } | undefined {
  const cards = adv.cards.filter((c) => c.type === 'location' || /place|location|building|room|city|town|district/i.test(c.customType ?? ''))
  const entries = [...passage.matchAll(ENTER)].map((m) => (m.index ?? 0) + m[0].length)
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const firstAt = (keys: string[]): number => {
    const found = keys.map((k) => passage.search(new RegExp(`(?<![\\p{L}\\p{N}_])${esc(k)}(?![\\p{L}\\p{N}_])`, 'iu'))).filter((i) => i >= 0)
    return found.length ? Math.min(...found) : -1
  }
  // Location cards named in the passage, the one right after an arrival verb first.
  const hits = cards.map((c) => ({ c, at: firstAt(cardKeys(c)) })).filter((h) => h.at >= 0)
  if (hits.length) {
    const arrived = hits.find((h) => entries.some((e) => h.at >= e && h.at - e < 4))
    const best = arrived ?? hits.sort((a, b) => a.at - b.at)[0]
    const sentence = passage.split(/(?<=[.!?])\s+/).find((s) => cardKeys(best.c).some((k) => s.toLowerCase().includes(k))) ?? ''
    // The card's own words; the passage's sentence only when it isn't the player's action ("You push through…").
    const extra = /^\s*(you|i)\b/i.test(sentence) ? '' : sentence
    return { name: best.c.name, description: clip(`${best.c.entry.trim()} ${extra}`.trim(), 400), card: true, entered: !!arrived }
  }
  for (const e of entries) {
    const m = /^((?:[A-Z][\p{L}'’-]+)(?:\s+(?:of\s+(?:the\s+)?)?[A-Z][\p{L}'’-]+){0,3})/u.exec(passage.slice(e))
    if (!m) continue
    const sentence = passage.slice(passage.lastIndexOf('.', e) + 1).split(/(?<=[.!?])\s+/)[0] ?? ''
    return { name: m[1], description: clip(sentence.trim(), 300), entered: true }
  }
  return undefined
}

// ─── Poses carried over ──────────────────────────────────────────────────────

/** The people of a story as pose readers see them: names, the player, he / she when the story or their profile says. */
export function poseActors(adv: Adventure, people: Person[] = storyPeople(adv)): PoseActor[] {
  const told = adv.actions.slice(-30).map((a) => a.text)
  return people.map((p) => ({
    name: p.name,
    keys: p.keys,
    player: p.player,
    pronoun: p.player ? undefined : ((p.character ? pronounOf(p.character) : undefined) ?? pronounInStory(told, p.name))
  }))
}

type Carried = ScenePerson & { placeId?: string }

/**
 * Each person's pose, what they hold and their condition just before `target`'s moment: the shots before it (the
 * latest one each person was in or moved in), then what the passages since tell (sat down, drew a sword, went
 * somewhere else). A jump in time drops postures and things in hand; going somewhere else drops postures.
 */
export function carriedPeople(adv: Adventure, target: StoryAction, actors: PoseActor[] = poseActors(adv)): Map<string, Carried> {
  const moment = momentOf(adv, target)
  const until = adv.actions.findIndex((a) => a.id === moment.id)
  const upto = until >= 0 ? adv.actions.slice(0, until) : adv.actions.filter((a) => a.id !== target.id)
  const window = upto.slice(-24)
  const out = new Map<string, Carried>()
  // Planning the newest moment: what the scene state remembers from before this window too.
  const later = adv.actions.slice(Math.max(0, adv.actions.findIndex((a) => a.id === target.id)) + 1).some((a) => a.shot)
  if (!later) for (const [k, p] of Object.entries(adv.scene?.people ?? {})) out.set(k, { ...p })
  let place = adv.scene?.locationId
  for (const a of window) {
    const shot = liveShot(a)
    if (shot) {
      if (shot.jump) for (const [k, p] of out) out.set(k, { ...p, pose: undefined, posture: undefined, holding: undefined })
      place = shot.location.id
      for (const s of [...shot.subjects, ...(shot.offscreen ?? [])]) {
        out.set(s.name.toLowerCase(), { name: s.name, characterId: s.characterId, player: s.player, placeId: place, pose: s.pose, posture: s.posture, holding: s.holding, state: s.state, at: shot.createdAt })
      }
      // Whoever walked out in that moment isn't there any more (plans from before exits were kept: read from the passage).
      const exits = shot.exits ?? (a.type === 'see' ? [] : [...poseCues(passageText(a), actors, { before: storyBefore(adv, a) }).cues].filter(([, c]) => c.exit).map(([k]) => k))
      for (const k of exits) {
        const p = out.get(k)
        if (p) out.set(k, { ...p, placeId: undefined })
      }
      continue
    }
    if (a.type === 'see') continue
    const passage = passageText(a)
    if (timeJump(passage)) for (const [k, p] of out) out.set(k, { ...p, pose: undefined, posture: undefined, holding: undefined })
    const cue = placeCue(passage, adv)
    if (cue?.entered && !(adv.scene?.places ?? []).some((p) => p.id === place && samePlace(p, cue.name))) place = `moved:${placeKey(cue.name)}`
    const { cues } = poseCues(passage, actors, { before: storyBefore(adv, a) })
    for (const [k, c] of cues) {
      const was = out.get(k)
      const actor = actors.find((x) => x.name.toLowerCase() === k)
      const next = applyCue(was && was.placeId === place ? was : was ? { holding: was.holding, state: was.state } : undefined, c)
      // Someone who leaves (walks out, vanishes, dies) belongs to no place until the story brings them back.
      out.set(k, { ...(was ?? { name: actor?.name ?? k, player: actor?.player }), ...next, placeId: c.exit ? undefined : place, at: a.createdAt })
    }
  }
  return out
}

/** What carries into a shot at `placeId`: the posture only in the same place with no jump in time; what they hold unless time jumped; their condition always. */
function holdsHere(was: Carried | undefined, placeId: string, same: boolean, jump: boolean): Carried | undefined {
  if (!was) return undefined
  const here = same && was.placeId === placeId && !jump
  return { ...was, pose: here ? was.pose : undefined, posture: here ? was.posture : undefined, holding: jump ? undefined : was.holding }
}

/** "- Mira (here): sitting on the bar stool, leaning back; holding: tankard; bandaged left arm" for the director. */
function carriedText(carried: Map<string, Carried>, names: Set<string>, hereId: string | undefined, jump: boolean): string[] {
  const out: string[] = []
  for (const [k, p] of carried) {
    if (!names.has(k)) continue
    const here = !!hereId && p.placeId === hereId && !jump
    const pose = here ? carriedPose(p).pose : undefined
    const bits = [pose, !jump && p.holding?.length ? `holding: ${p.holding.join(', ')}` : '', p.state?.length ? p.state.join(', ') : ''].filter(Boolean)
    if (bits.length) out.push(`- ${p.player ? `${p.name === 'You' ? 'you' : `${p.name} (you)`}` : p.name}${here ? ' (here)' : ''}: ${bits.join('; ')}`)
  }
  return out.slice(0, 8)
}

/** "- Kael: leaping from the crate, in mid-air" — the passage's own pose words, for the director. */
function cueText(cues: Map<string, PoseCue>, actors: PoseActor[]): string[] {
  const out: string[] = []
  for (const [k, c] of cues) {
    const a = actors.find((x) => x.name.toLowerCase() === k)
    const steps = c.hits.map((h) => h.phrase)
    const bits = [steps.length ? steps.join(' → ') : '', c.holding.add.length ? `takes up: ${c.holding.add.join(', ')}` : '', c.holding.remove.length ? `puts down: ${c.holding.remove.join(', ')}` : '', c.state.add.length ? c.state.add.join(', ') : ''].filter(Boolean)
    if (bits.length) out.push(`- ${a?.player ? 'you' : (a?.name ?? k)}: ${bits.join('; ')}`)
  }
  return out.slice(0, 8)
}

// ─── Who is in the picture ───────────────────────────────────────────────────

/** Words before a name that make it a memory or a topic, not someone here ("remembers Kael", "asks about Mira", "wonders where Kael went"). */
const RECALL =
  /(?:remember(?:s|ed|ing)?|recall(?:s|ed|ing)?|think(?:s|ing)?\s+(?:of|about)|thought\s+(?:of|about)|talk(?:s|ed|ing)?\s+(?:of|about)|speak(?:s|ing)?\s+(?:of|about)|spoke\s+(?:of|about)|ask(?:s|ed|ing)?\s+(?:about|after)|wonder(?:s|ed|ing)?\s+(?:where|about|if|whether|what|how|why)|dream(?:s|ed|t|ing)?\s+(?:of|about)|miss(?:es|ed|ing)?|mention(?:s|ed|ing)?|news\s+of|word\s+of|letter\s+from|memor(?:y|ies)\s+of)\s+(?:[\p{L}'’]+\s+){0,3}$/iu

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const keyRe = (k: string, flags = 'giu'): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_])${escRe(k)}(?![\\p{L}\\p{N}_])`, flags)

/** Is someone named in the telling itself (`narrationOnly`: not in speech or thoughts), and not only as a memory or a topic? */
export function namedInNarration(narration: string, keys: string[]): boolean {
  for (const k of keys) {
    if (k.length < 2) continue
    for (const m of narration.matchAll(keyRe(k))) {
      const back = narration.slice(Math.max(0, (m.index ?? 0) - 60), m.index ?? 0)
      const clause = back.slice(Math.max(back.lastIndexOf('.'), back.lastIndexOf('!'), back.lastIndexOf('?'), back.lastIndexOf('\n')) + 1)
      if (RECALL.test(clause)) continue
      // "the crowns Kael paid her", "the map Kael drew": a thing they did before, not someone here.
      const after = narration.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 30)
      if (THING_BEFORE.test(clause) && PAST_DEED.test(after)) continue
      return true
    }
  }
  return false
}

/** "…the crowns " / "…a letter " right before a name: the name starts a clause about that thing. */
const THING_BEFORE = /(?:^|\s)(?:the|a|an|his|her|their|those|these|that|this|your|my)\s+(?:[\p{L}'’-]+\s+){0,2}$/iu
/** What someone did before (past tense) after their name in such a clause: "Kael paid", "Mira had drawn". */
const PAST_DEED =
  /^\s+(?:had\s+|once\s+)?(?:[\p{L}]+ed|paid|gave|drew|drawn|made|left|sent|wrote|written|bought|sold|brought|took|taken|told|said|stole|stolen|won|lost|built|found|hid|hidden|kept|lent|owed|sang|sung|spoke|spoken|chose|chosen|threw|thrown|wore|worn)\b/iu

/** "Kael, duck!" / "Duck, Kael!": a line said to someone, who is there to hear it. */
function addressed(quotes: Quote[], keys: string[]): boolean {
  return quotes.some(
    (q) =>
      q.kind === 'speech' &&
      keys.some((k) => k.length > 1 && (new RegExp(`^\\s*(?:(?:hey|oh|listen|look)\\s*,?\\s*)?${escRe(k)}\\s*[,!?—–-]`, 'iu').test(q.text) || new RegExp(`[,—–-]\\s*${escRe(k)}\\s*[!?.,…]*\\s*$`, 'iu').test(q.text)))
  )
}

/** Was the previous shot one of the last two passages before this moment (no long stretch of story since)? */
function shotIsRecent(adv: Adventure, moment: StoryAction, prev: StoryShot | undefined): boolean {
  if (!prev) return false
  const at = adv.actions.findIndex((a) => a.shot === prev || (!!a.shot && a.shot.createdAt === prev.createdAt && a.shot.location.id === prev.location.id))
  if (at < 0) return false
  const end = adv.actions.findIndex((a) => a.id === moment.id)
  const between = adv.actions.slice(at + 1, end < 0 ? undefined : end).filter((a) => a.type !== 'see' && a.type !== 'do' && a.type !== 'say')
  return between.length <= 1
}

export interface PresenceInput {
  passage?: string
  focus?: string
  people?: Person[]
  quotes?: Quote[]
  carried?: Map<string, Carried>
  /** Who the director said isn't in this moment (its `absent`, or a `present_because` that only remembers them). */
  absent?: string[]
  /** Who the telling refers to, by name or as he / she (`poses.ts referredIn`); read here when not given. */
  refs?: Map<string, Referral>
}

/** Name words of someone the story has no card for ("Lou Petrakis" → lou, petrakis): a passage calls them by either. */
function nameParts(name: string): string[] {
  const ws = name.toLowerCase().replace(/[^\p{L}\s'’-]/gu, ' ').split(/\s+/).filter((w) => w.length > 2)
  return ws.length > 1 ? ws.filter((w) => !/^(?:the|of|and|von|van|der|del|mr|mrs|ms|dr|sir|lady|lord|captain|old|young|little|big)$/.test(w)) : []
}

/**
 * Was someone named in the telling of the last few passages before the moment, with the scene in the same place all
 * along (a place the story moved to since, or a shot elsewhere, ends the look back)? Someone the story keeps in the
 * room without naming them every passage stays in frame.
 */
function namedLately(adv: Adventure, moment: StoryAction, keys: string[], placeId: string, count = 3): boolean {
  const idx = adv.actions.findIndex((a) => a.id === moment.id)
  let seen = 0
  for (const a of [...(idx >= 0 ? adv.actions.slice(0, idx) : [])].reverse()) {
    if (a.type === 'see') continue
    const shot = liveShot(a)
    if (shot && shot.location.id !== placeId) return false
    const passage = passageText(a)
    if (namedInNarration(narrationOnly(passage), keys)) return true
    const cue = placeCue(passage, adv)
    if (cue?.entered && !samePlace({ name: shot?.location.name ?? '', description: shot?.location.description ?? '' }, cue.name)) return false
    if (++seen >= count) return false
  }
  return false
}

/**
 * The one say on who is in a picture. Someone the director lists is in frame only when (a) the telling names them
 * (speech and thoughts left out, a memory or a topic too — but a line said to them or by them counts), or what the
 * player asked to see does; or (b) they stay: in the previous shot, still in this place as the story tells it (nobody
 * walked out since — `carriedPeople`) and that shot was one of the last two passages; or (c) for the player, when the
 * passage puts them there. Through the player's eyes (POV) the player is never in frame; over their shoulder they
 * are, from behind at an edge. Everyone else goes `offscreen`.
 */
export function presentSubjects(
  adv: Adventure,
  target: StoryAction,
  shot: Pick<StoryShot, 'subjects' | 'camera' | 'location'>,
  prev: StoryShot | undefined,
  input: PresenceInput = {}
): { keep: ShotSubject[]; offscreen: ShotSubject[]; why: Record<string, string> } {
  const moment = momentOf(adv, target)
  const passage = input.passage ?? passageText(moment)
  const people = input.people ?? storyPeople(adv)
  const quotes = input.quotes ?? extractQuotes(passage, people, moment)
  const carried = input.carried ?? carriedPeople(adv, target)
  const narration = narrationOnly(passage)
  const focus = input.focus?.trim() ?? ''
  const absent = new Set((input.absent ?? []).map((n) => n.trim().toLowerCase()))
  const recent = shotIsRecent(adv, moment, prev)
  const refs = input.refs ?? referredIn(passage, poseActors(adv, people), storyBefore(adv, moment, 8))
  const keep: ShotSubject[] = []
  const offscreen: ShotSubject[] = []
  const why: Record<string, string> = {}
  for (const s of shot.subjects) {
    const key = s.name.toLowerCase()
    const person = s.player ? people.find((p) => p.player) : (people.find((p) => p.name === s.name) ?? findPerson(people, s.name))
    const keys = [...new Set([key, ...(person?.keys ?? (s.player ? [] : nameParts(s.name))), ...(s.player ? ['you', 'your'] : [])])]
    if (s.player && shot.camera.view === 'pov') {
      offscreen.push(s)
      why[s.name] = 'the camera is their eyes'
      continue
    }
    const was = carried.get(key)
    const gone = !!was && !was.placeId
    const ref = person ? refs.get(person.name.toLowerCase()) : undefined
    const evidence = namedInNarration(narration, keys)
      ? 'named in the telling'
      : !s.player && ref?.by === 'pronoun' && !gone && !absent.has(key)
        ? 'the telling means them (he / she)'
      : focus && namedInNarration(focus, keys)
        ? 'what the player asked to see'
        : quotes.some((q) => q.speaker && (q.speaker === person || q.speaker.name === s.name))
          ? 'says a line here'
          : !s.player && addressed(quotes, keys)
            ? 'spoken to here'
            : undefined
    // Still here: in the shot just before (one of the last two passages), or named in the last few passages in this same
    // place — and nothing says they left.
    const here = was ? was.placeId === shot.location.id : true
    const inPrev = !!prev?.subjects.some((x) => x.name.toLowerCase() === key)
    const stays = !evidence && !s.player && !absent.has(key) && !gone && here && ((recent && inPrev && !!was) || namedLately(adv, moment, keys, shot.location.id))
    if (!evidence && !stays) {
      offscreen.push(s)
      why[s.name] = absent.has(key) ? 'the director says they aren’t here' : was && !was.placeId ? 'left' : 'not in this moment'
      continue
    }
    why[s.name] = evidence ?? 'still here from the moment before'
    keep.push(s)
  }
  // Over the player's shoulder: their back at an edge of the frame, the others beyond.
  if (shot.camera.view === 'over-the-shoulder') {
    const others = keep.filter((s) => !s.player)
    const side: ShotSubject['position'] = others.some((s) => s.position === 'right') && !others.some((s) => s.position === 'left') ? 'left' : 'right'
    for (const [i, s] of keep.entries()) if (s.player) keep[i] = { ...s, position: side, facing: 'away', angle: 'back' }
  }
  return { keep, offscreen, why }
}

/** The character a name or an id means in a story ("you" / the player's name = theirs): for picking who is in a picture. */
export function characterFor(adv: Adventure, ref: string): ID | undefined {
  const r = ref.trim()
  if (!r) return undefined
  if (characterById(r)) return r
  const person = findPerson(storyPeople(adv), r)
  if (person?.player) return playerCharacter(adv)?.id ?? PERSONA_ID
  return resolveCharacter(adv, person ?? { name: r })?.id
}

/** The turn's own pick of who is in its pictures (`StoryAction.cast`), on the director's plan — a reused one too. */
export function castOverride(adv: Adventure, target: StoryAction, shot: StoryShot): StoryShot {
  const pick = (adv.actions.find((a) => a.id === target.id) ?? target).cast
  const exclude = new Set(pick?.exclude ?? [])
  const include = (pick?.include ?? []).filter((id) => !exclude.has(id))
  if (!exclude.size && !include.length) return shot
  const pc = playerCharacter(adv)
  const idOf = (s: Pick<ShotSubject, 'characterId' | 'player'>): ID | undefined => s.characterId ?? (s.player ? (pc?.id ?? PERSONA_ID) : undefined)
  const subjects = shot.subjects.filter((s) => !exclude.has(idOf(s) ?? ''))
  for (const id of include) {
    if (subjects.some((s) => idOf(s) === id)) continue
    const c = characterById(id)
    if (!c) continue
    const taken = new Set(subjects.map((s) => s.position))
    const position = (['center', 'left', 'right'] as const).find((p) => !taken.has(p)) ?? 'right'
    const player = id === PERSONA_ID || pc?.id === id
    subjects.push({ name: player ? adv.player.name?.trim() || c.name : c.name, characterId: id, player: player || undefined, position, facing: 'camera', angle: angleFor('camera', shot.camera) })
  }
  // Lines are placed over whoever says them now.
  const lines = shot.lines.map((l) => {
    const s = subjects.find((x) => (!!l.characterId && idOf(x) === l.characterId) || (!!l.player && x.player) || (!!l.speaker && x.name.toLowerCase() === l.speaker.toLowerCase()))
    return { ...l, x: s ? POSITION_X[s.position] : undefined }
  })
  return { ...shot, subjects, lines }
}

/**
 * Names (and the names they go by) of people a prose prompt must not paint: everyone the story knows who isn't in
 * the shot — the player by name too when they aren't in it (the camera is them).
 */
export function strayNames(adv: Adventure, shot: Pick<StoryShot, 'subjects'>): string[] {
  const people = storyPeople(adv)
  const inShot = (p: Person): boolean => shot.subjects.some((s) => (p.player ? !!s.player : s.name === p.name || (!!p.characterId && s.characterId === p.characterId)))
  const mine = people.filter(inShot).flatMap((p) => [p.name.toLowerCase(), ...p.keys])
  const out = new Set<string>()
  for (const p of people) {
    if (inShot(p)) continue
    for (const k of [p.name.toLowerCase(), ...p.keys]) if (k.length > 2 && k !== 'you' && !mine.some((m) => m.includes(k) || k.includes(m))) out.add(k)
  }
  return [...out]
}

// ─── Planning ────────────────────────────────────────────────────────────────

/** A room of a building, by the building's name: "The Gilded Stag — back room". */
function roomOf(building: Pick<StoryPlace, 'name'>, room: string): string {
  const r = room.toLowerCase().replace(/^(?:the|a|an|his|her|their|your|my|our)\s+/, '').trim()
  return `${building.name.replace(/\s+—\s+.*$/, '')} — ${r}`
}

/** Whom the camera follows (their moves move it): the player's names; "you", "we" and "I" always do. */
function selfKeys(people: Person[], pname: string): string[] {
  const me = people.find((p) => p.player)
  return [...new Set([pname.toLowerCase(), ...(me?.keys ?? [])].filter((k) => k && k !== 'you'))]
}

/** What a place's location card says it is (a room, outdoors, a building), when the story has a card for it. */
function cardKind(adv: Pick<Adventure, 'cards'>, place: { name: string; description?: string }): PlaceSetting | undefined {
  const card = adv.cards.find((c) => (c.type === 'location' || /place|location|building|room|city|town|district/i.test(c.customType ?? '')) && (samePlace({ name: c.name, description: '' }, place.name) || cardKeys(c).some((k) => k.length > 3 && placeKey(place.name).includes(placeKey(k)))))
  if (!card) return undefined
  return card.sheet?.setting ?? placeSetting(card.name, card.entry)
}

interface RawShot {
  place?: { name?: string; description?: string; setting?: unknown; tags?: unknown; same_as_previous?: unknown; returning_to?: unknown }
  continuous?: unknown
  time?: string
  lighting?: string
  weather?: string
  camera?: { shot?: string; angle?: string; lens?: string; view?: string; motion?: string }
  moment?: string
  props?: unknown
  moment_tags?: unknown
  subjects?: {
    name?: string
    position?: string
    facing?: string
    pose?: unknown
    action?: unknown
    motion?: unknown
    hands?: unknown
    gaze?: unknown
    holding?: unknown
    state?: unknown
    expression?: string
    look?: string
    tags?: unknown
    pose_tags?: unknown
    present_because?: unknown
  }[]
  /** People the director says aren't in this moment. */
  absent?: unknown
  lines?: { n?: unknown; speaker?: string; kind?: string; in_shot?: unknown }[]
  sound?: string
  mood?: string
  prompt?: string
}

const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(true|yes|1)$/i.test(v.trim()) ? true : /^(false|no|0)$/i.test(v.trim()) ? false : d) : d)
const text = (v: unknown, max = 400): string | undefined => {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  if (!t || /^(null|none|n\/a|unknown|unspecified|not (?:specified|stated|mentioned|given)|…|\.\.\.)$/i.test(t)) return undefined
  if (t.length <= max) return t
  // Cut at the last sentence (or word) that fits.
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '))
  return (end > max * 0.5 ? cut.slice(0, end + 1) : cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.8))).trim()
}
const tagList = (v: unknown): string[] | undefined => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []
  const out = arr.map((t) => String(t).trim().toLowerCase().replace(/_/g, ' ')).filter((t) => t && t.length <= 40)
  return out.length ? [...new Set(out)].slice(0, 30) : undefined
}
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s)
/** Names in a list (["Kael"] or "Kael, Rhys"). */
const nameList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : [])
    .map((x) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : ''))
    .filter((x) => x && x.length <= 60 && !/^(?:none|nobody|no one|n\/a|null|…|\.\.\.)$/i.test(x))

/** Short things named in a list ("a drawn sword", "the sealed letter"). */
const propList = (v: unknown): string[] | undefined => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : []
  const out = arr.map((t) => String(t).replace(/\s+/g, ' ').trim()).filter((t) => t && t.length <= 60 && !/^(none|n\/a|null|…|\.\.\.)$/i.test(t))
  return out.length ? [...new Set(out)].slice(0, 5) : undefined
}

/** A pose field as one short phrase (a list joined; placeholders, "none" and the schema's own words dropped). */
const poseText = (v: unknown, max: number): string | undefined => {
  const t = text(Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(', ') : v, max)
  if (!t || /^(?:none|nothing|empty|n\/a|null|unknown|not (?:stated|given|specified|mentioned)|no(?:t| )?(?:change|data)|same|as before|neutral|default)\.?$/i.test(t)) return undefined
  // Read mid-sentence in prompts: no label, no closing full stop, "Sitting on…" → "sitting on…" (names keep their capital).
  return t
    .replace(/^(?:pose|action|motion|hands|gaze)\s*:\s*/i, '')
    .replace(/[\s.;,]+$/, '')
    .replace(/^(?:[A-Z][a-z]+(?:ing|ed)|Bent|Seated|Upright|Mid-air|Midair|On|In|At|With|Both|One|Arms|Hands|Head|Eyes|Half|Still|Slowly|Quickly|Slightly|Slight)\b/, (w) => w.toLowerCase())
}

/** Things in hand / conditions: a short list, "nothing" / "empty hands" / "unharmed" meaning none. */
const shortList = (v: unknown, max: number, n: number, splitAnd = false): string[] | undefined => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(splitAnd ? /[,;]|\band\b/ : /[,;]/) : []
  const out = arr
    .map((t) => (typeof t === 'string' ? t : '').replace(/\s+/g, ' ').trim().replace(/^(?:a|an|the|his|her|their|your|my)\s+/i, ''))
    .filter((t) => t && t.length <= max && !/^(?:none|nothing|empty(?: hands?)?|hands? (?:empty|free)|free|n\/a|null|unknown|unharmed|unhurt|fine|normal|healthy|ok|okay|no change|…|\.\.\.)$/i.test(t))
  return out.length ? [...new Set(out)].slice(0, n) : undefined
}

/** The director's pose fields for a subject, cleaned. */
function modelPose(s: NonNullable<RawShot['subjects']>[number]): Pick<ShotPose, 'pose' | 'action' | 'motion' | 'hands' | 'gaze' | 'holding' | 'state' | 'poseTags'> {
  const motion = poseText(s.motion, 200)
  return {
    pose: poseText(s.pose, 160),
    action: poseText(s.action, 160),
    // "remains still" says nothing a clip can use.
    motion: motion && !/^(?:(?:remains?|stays?|stands?|sits?|is|keeps?)\s+)?(?:still|static|stationary|motionless|in place|unmoving|the same)\.?$|^(?:no|none|minimal|little|slight|subtle)\s+(?:movement|motion)/i.test(motion) ? motion : undefined,
    hands: poseText(s.hands, 90),
    gaze: poseText(s.gaze, 90),
    holding: shortList(s.holding, 40, 3, true),
    state: shortList(s.state, 60, 4),
    poseTags: tagList(s.pose_tags)?.slice(0, 8)
  }
}

/**
 * What a passage shows, without a plan: what the player asked to see, else where its telling ends (the last
 * sentences that aren't speech) — so a still made without the director still pictures the moment, not just the place.
 */
export function momentFrom(passage: string, focus?: string): string | undefined {
  if (focus?.trim()) return clip(focus.replace(/\s+/g, ' ').trim(), 240)
  const plain = passage
    .replace(/["“][^"“”\n]*["”]/g, ' ')
    .replace(/(?<![*_\w])[*_]([^*_\n]+)[*_](?![*_\w])/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const told = plain
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[\s,;:—-]+/, '').trim())
    .filter((s) => s.split(/\s+/).length >= 4 && /[\p{L}]{3,}/u.test(s))
  return told.length ? clip(told.slice(-2).join(' '), 240) : undefined
}

/** People nouns a prose prompt or a moment may bring in ("the girl", "a guard"). */
const PERSON_NOUN = /\b(?:the|a|an|another|two|three|several)\s+(?:(?:young|old|little|tall|small|hooded|cloaked|masked|burly)\s+)?(girl|boy|man|woman|child|kid|stranger|guard|guards|soldier|soldiers|waitress|waiter|barmaid|bartender|barkeep|innkeeper|merchant|baker|servant|maid|priest|monk|thief|traveller|traveler|figure|figures|crowd|patrons?|customers?)\b/gi

/**
 * Does a prose prompt (or a plan's moment) paint someone the plan doesn't have ("the girl looks up" in a shot of two
 * others)? A person noun no subject's name, look, pose or the moment accounts for: it's built from the plan instead.
 */
export function strangerIn(prompt: string, shot: Pick<StoryShot, 'subjects' | 'moment'>): boolean {
  if (!prompt) return false
  const known = [shot.moment ?? '', ...shot.subjects.flatMap((s) => [s.name, s.look ?? '', s.pose ?? '', s.action ?? '', ...(s.tags ?? [])])].join(' ').toLowerCase()
  for (const m of prompt.matchAll(PERSON_NOUN)) {
    const noun = m[1].toLowerCase().replace(/s$/, '')
    if (/^(?:crowd|patron|customer|figure)$/.test(noun) && /\b(?:crowd|patrons?|customers?|figures?|busy|bustling|full|packed)\b/.test(known)) continue
    if (!new RegExp(`\\b${noun}`).test(known)) return true
  }
  return false
}

/**
 * The passage's own words for its moment, made to stand alone: a "She" / "He" opening a sentence becomes the one person
 * in the shot it means, and people who aren't in it are "someone" ("the crowns Kael paid her" → "someone paid her").
 */
function momentInWords(passage: string, focus: string | undefined, subjects: ShotSubject[], refs: Map<string, Referral>, actors: PoseActor[], absent: string[]): string | undefined {
  let m = momentFrom(passage, focus)
  if (!m || focus?.trim()) return m
  for (const pron of ['she', 'he'] as const) {
    const meant = subjects.filter((s) => {
      const p = actors.find((a) => a.name === s.name)?.pronoun
      return !s.player && refs.get(s.name.toLowerCase())?.by === 'pronoun' && (!p || p === pron)
    })
    if (meant.length === 1) m = m.replace(new RegExp(`(^|[.!?]\\s+)${pron === 'she' ? 'She' : 'He'}\\b`, 'g'), `$1${meant[0].name}`)
  }
  for (const n of absent) if (n.length > 2) m = m.replace(keyRe(n, 'giu'), 'someone')
  return m
}

export interface PlanInput {
  adv: Adventure
  target: StoryAction
  /** What the player asked to see (See turns). */
  focus?: string
  /** Prompt format of the still's image model (Automatic already resolved). */
  format: FormatInfo
  /** Planning for a clip: ask for camera movement and sound. */
  clip?: boolean
  /** The text model the story's automation plan picked (`lib/flows.ts`); unset = the story's model. */
  llm?: LlmChoice
}

/**
 * How someone looks, for the director: a character added to the story keeps their own profile; anyone else the story's
 * own words about them (their card, the memory, Plot Essentials, the passages — `looks.ts storyLook`), else the look a
 * still already gave them (`StoryScene.looks`).
 */
function lookOf(adv: Adventure, p: Person, mem?: PictureMemory): string {
  const c = p.characterId ? db.get('characters', p.characterId) : undefined
  if (c?.appearance?.trim()) return clip(c.appearance, 180)
  const card = p.cardId ? adv.cards.find((x) => x.id === p.cardId) : undefined
  return storyLook(adv, p.name, p.keys, { cardEntry: card?.entry, max: 220, memory: memoryOf(mem, p.name) }) ?? adv.scene?.looks?.[p.name.toLowerCase()] ?? ''
}

/** What the memory bank knows of someone (`pictureMemory`), by name. */
function memoryOf(mem: PictureMemory | undefined, name: string): string[] | undefined {
  const n = name.toLowerCase()
  return mem?.people.find((x) => {
    const m = x.name.toLowerCase()
    return m === n || m.split(/\s+/).includes(n) || n.split(/\s+/).includes(m)
  })?.lines
}

/**
 * The story's memory bank for this moment (`@shared/hindsight pictureMemory`): looks, clothes, what they carry, wounds,
 * how the place looks, the things named, what happened just before — up to this passage (a picture of an earlier turn
 * never knows what came later). Off with the story's memory bank off; never throws.
 */
async function momentMemory(adv: Adventure, moment: StoryAction, names: string[], place: string | undefined, passage: string): Promise<PictureMemory | undefined> {
  if (!adv.settings.memoryBank) return undefined
  try {
    const { bank, vector } = await recallInput(adv, passage)
    if (!bank) return undefined
    const now = Math.max(0, adv.actions.findIndex((a) => a.id === moment.id))
    return pictureMemory(bank, { names, place, text: passage, now, vector, playerName: adv.player.name })
  } catch {
    return undefined
  }
}

/** Plan one shot for `target`. Never throws: without a usable answer it falls back to a plain plan. */
export async function planShot(input: PlanInput): Promise<StoryShot> {
  const { adv, target, format } = input
  const moment = momentOf(adv, target)
  const passage = passageText(moment)
  const people = storyPeople(adv)
  const quotes = extractQuotes(passage, people, moment)
  const recent = recentStory(adv, target)
  const prev = previousShot(adv, target)
  // Where the story was at the previous shot (for an older turn that's not the scene's current place).
  const here = placeBefore(adv, prev)
  const third = !!(adv.plot.enabled?.thirdPerson && adv.plot.thirdPerson)
  // The player's character, or the persona when its avatar can stand in as their picture.
  const pc = playerCharacter(adv)
  const pname = adv.player.name?.trim() || pc?.name || ''
  const tags = format.format === 'danbooru' || format.format === 'pony' || format.format === 'anima'

  // Who might be in frame: the story's triggered character cards, the cast, the player's character.
  const scope = `${recent}\n${input.focus ?? ''}`
  const cards = triggeredCards(adv.cards, [passage, scope])
  const named = people.filter((p) => !p.player && (cards.some((c) => c.id === p.cardId || (p.characterId && c.characterId === p.characterId)) || p.keys.some((k) => scope.toLowerCase().includes(k))))
  // What the story's memory knows about who and what is here (looks, clothes, things in hand, wounds, the place).
  const memNames = [...named.map((p) => p.name), ...(prev?.subjects ?? []).map((s) => s.name), ...(pc || third ? [pname] : [])].filter(Boolean)
  const mem = await momentMemory(adv, moment, memNames, here?.name, `${passage}\n${input.focus ?? ''}`)
  const memText = mem ? pictureMemoryText(mem) : ''
  const cast = named.slice(0, 8).map((p) => `- ${p.name}${p.characterId && characterRefs(db.get('characters', p.characterId)!, 1).length ? ' (has reference pictures)' : ''}: ${lookOf(adv, p, mem) || 'no description'}`)
  // People with no card whose look a shot already gave: the same look every time.
  const lowScope = scope.toLowerCase()
  const looks = Object.entries(adv.scene?.looks ?? {})
    .filter(([k]) => !named.some((p) => p.name.toLowerCase() === k) && lowScope.includes(k))
    .slice(0, 6)
    .map(([k, v]) => `- ${k.replace(/(^|\s)\p{L}/gu, (m) => m.toUpperCase())}: ${storyLook(adv, k, nameParts(k), { max: 180, memory: memoryOf(mem, k) }) ?? clip(v, 180)}`)
  const places = (adv.scene?.places ?? []).filter((p) => p.id !== here?.id).slice(-10)
  const others = cards.filter((c) => c.type !== 'character' && c.entry.trim()).slice(0, 4).map((c) => `- ${c.name}: ${clip(c.entry, 200)}`)

  const pov = third
    ? `Third person. The protagonist is ${pname || 'the main character'}${pc ? ' (has reference pictures)' : ''}.`
    : pc
      ? `Second person: "you" is the player, ${pname || pc.name} (has reference pictures) — show them as a subject named "${pname || pc.name}" when they are in the frame, seen the way the moment calls for (never in a "pov" shot: the camera is their eyes).`
      : 'Second person: "you" is the player, who has no picture — never show the player\'s face. When the player is part of the moment use view "pov" (their hands may show) or "over-the-shoulder" (from behind them); never list the player as a subject.'

  const prevText = prev
    ? `PREVIOUS SHOT: ${prev.location.name}; ${cameraWords(prev)}; ${prev.subjects.map((s) => `${s.name} ${s.position}, facing ${s.facing}`).join('; ') || 'no one in frame'}${prev.moment ? `; it showed: ${clip(prev.moment, 200)}` : ''}.`
    : 'PREVIOUS SHOT: none (this is the first).'
  // The scene as it stands: the light and weather last seen here carry on unless the story changes them.
  const sc = adv.scene
  const now = here && sc?.locationId === here.id ? [sc.setting && (sc.setting === 'interior' ? 'inside' : 'outside'), sc.time && `time ${sc.time}`, sc.lighting && `light ${sc.lighting}`, sc.weather && `weather ${sc.weather}`].filter(Boolean).join('; ') : ''
  const placeText = [
    here ? `CURRENT PLACE: ${here.name} — ${here.description}` : 'CURRENT PLACE: not established yet.',
    now ? `THE SCENE SO FAR (keep unless the story has moved on): ${now}` : '',
    places.length ? `PLACES SEEN BEFORE: ${places.map((p) => p.name).join('; ')}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  // The world the picture belongs to: its era, genre and tone come from the story's own premise.
  const world = [clip(adv.plot.plotEssentials?.replace(/\s+/g, ' ').trim() ?? '', 600), adv.plot.enabled?.storySummary ? clip(adv.plot.storySummary?.replace(/\s+/g, ' ').trim() ?? '', 500) : ''].filter(Boolean).join('\n')
  const quoteText = quotes.length
    ? `LINES IN THIS PASSAGE (verbatim, numbered — do not rewrite them):\n${quotes.map((q) => `${q.n}. ${q.kind === 'thought' ? '(thought) ' : ''}"${clip(q.text, 160)}"${q.speaker ? ` — ${q.speaker.player ? 'you' : q.speaker.name}` : ''}`).join('\n')}`
    : 'LINES IN THIS PASSAGE: none.'
  const style = [adv.tags?.length ? `tags: ${adv.tags.slice(0, 8).join(', ')}` : '', adv.settings.imageGen?.trigger ? `style words: ${adv.settings.imageGen.trigger}` : ''].filter(Boolean).join('; ')
  // Poses: what the passage says each body does, and how everyone was at the last moment shown or told.
  const actors = poseActors(adv, people)
  const poses = poseCues(passage, actors, { before: storyBefore(adv, moment) })
  const jump = timeJump(passage)
  const carried = carriedPeople(adv, target, actors)
  const around = new Set([...named.map((p) => p.name.toLowerCase()), ...(prev?.subjects ?? []).map((s) => s.name.toLowerCase()), ...poses.cues.keys(), ...(pc || third ? [people.find((p) => p.player)?.name.toLowerCase() ?? ''] : [])])
  const wasText = carriedText(carried, around, here?.id, jump)
  const saysText = cueText(poses.cues, actors)

  // A valid JSON example (small models copy the shape literally), with the rules for each field below it.
  const schema = `{
 "place": {"name": "…", "description": "…", "setting": "interior",${tags ? ' "tags": ["…"],' : ''} "same_as_previous": false, "returning_to": null},
 "continuous": false,
 "time": "…", "lighting": "…", "weather": "…",
 "camera": {"shot": "medium", "angle": "eye level", "lens": "35mm", "view": "third-person", "motion": "…"},
 "moment": "…", "props": ["…"],${tags ? ' "moment_tags": ["…"],' : ''}
 "subjects": [{"name": "…", "present_because": "…", "position": "left", "facing": "camera", "pose": "…", "action": "…", "motion": "…", "hands": "…", "gaze": "…", "holding": [], "state": [], "expression": "…", "look": "…"${tags ? ', "tags": ["1girl", "…"], "pose_tags": ["…"]' : ''}}],
 "absent": [],
 "lines": [{"n": 1, "speaker": "…", "kind": "speech", "in_shot": true}],
 "sound": "…",
 "mood": "…",
 "prompt": "…"
}
Fields:
- place.name: short name of where this moment happens, using the story's own name for it when it has one. place.description: the setting as it looks right now — architecture, surfaces, objects, crowd, colours (20-45 words, only what the story supports; for an interior, the room itself — walls, floor, furniture, windows, light sources).${tags ? ' place.tags: Danbooru tags for the setting.' : ''} place.setting: "interior" if the camera is inside a building, room, vehicle, cave or tunnel at this moment, "exterior" if it is outdoors. Someone who stepped inside is inside; someone who walked out of a building is outside it.
- place.same_as_previous: true if this is still the place of the previous shot. place.returning_to: the name of a place seen before if the story goes back there, else null.
- continuous: true if this follows straight on from the previous shot with no jump in time or place.
- camera.shot: extreme wide | wide | full | cowboy | medium | medium close-up | close-up | extreme close-up. camera.angle: eye level | low angle | high angle | overhead | worm's-eye | dutch angle. camera.lens: the focal length that fits ("24mm wide" for a sweeping place or a cramped room, "35mm", "50mm", "85mm" for faces, "135mm" to compress a crowd). camera.view: third-person | pov | over-the-shoulder. camera.motion: ${input.clip ? 'camera movement over a 5-second clip' : 'camera movement if it were animated'} — specific: what it does and toward whom ("slow push-in on Mira's face", "whip pan to the door", "crane down from the rafters to the table", "handheld, following Kael through the crowd"), "static" only when nothing moves.
- Choose the camera like a film director or a manga artist, never by default: an establishing wide when the place is new, closer as emotion rises, low angle for power or menace, high angle for someone small or afraid, overhead for a map, a fall or a crowd, dutch angle for unease, over-the-shoulder for two people facing off, an extreme close-up for eyes, hands or a key object. Don't repeat the previous shot's size and angle unless the moment really continues it.
- moment: ONE sentence saying what this picture shows — the key action of this moment and the things it involves, as the story tells it (who does what, with what, to whom: "Kael lifts the rusted sword from the altar as dust falls around him"), people by name. props: up to 5 objects the story puts in this moment that must be visible (the sword, the sealed letter) — not the place's furniture; [] when there are none.${tags ? ' moment_tags: Danbooru tags for that action and those objects (holding sword, sword, kneeling).' : ''}
- subjects: people physically present and visible in THIS moment (at most 4) — someone only spoken of, remembered, asked about or thought of is not here. present_because: why they are in this picture ("named in the passage", "still here from the previous shot"). absent: names from PEOPLE or WHERE EVERYONE WAS who are not in this picture ([] if none). position: left | center | right. facing (screen direction): camera | away | left | right | three-quarter-left | three-quarter-right. look: visible appearance, for people without reference pictures.${tags ? ' tags: Danbooru tags, count tag first (1girl / 1boy / 1other), then hair, eyes, clothing, expression.' : ''}
- subjects[].pose: their exact body posture at this moment, in the passage's own terms — standing, sitting (on what), kneeling, crouching, lying, bent forward, leaning back, in mid-jump, running… and how the body is arranged (arms, hands, legs). Someone the passage doesn't move keeps their pose from WHERE EVERYONE WAS. action: what they are doing, a few words. motion: if this frame were animated, how they move over the next seconds, in order, present tense. hands, gaze: only what the text says, else "". holding: what is in their hands now ([] if nothing). state: lasting visible condition — wounds, bandages, torn / wet / changed clothes ([] if none).${tags ? ' pose_tags: Danbooru tags for the pose and hands (sitting, kneeling, bent over, jumping, holding sword…).' : ''}
- lines: one entry per numbered line above — speaker is a name, "you" or "unknown"; kind is speech or thought; in_shot is true if it belongs to this moment.
- sound: ambient sound only, no dialogue. mood: a few words.
- prompt: the prompt for the image model, written as described above.`

  const system = `You are the director and cinematographer of an illustrated interactive story. For the moment given, plan ONE shot: a single frame that may also be animated into a short clip.
Be faithful to the story. The picture shows the moment itself — what is happening right now, with the objects and details the text gives — not only the place it happens in. The setting is exactly where this moment happens — the street, room, ship deck or forest path the text puts the characters in right now — with concrete visual details the story gives. If they have gone somewhere new, the place changes; if they are still in the same place, keep its established look. Never invent a different place, extra people, or props that contradict the text.
Pick the camera a film director would: shot size, angle and lens that fit the action and mood. Keep screen direction continuous with the previous shot (people stay on the same side of the frame unless the story moves them; 180° rule). Facing is in screen terms ("left" = toward the left edge of the frame, "away" = back to the camera).
Only people who are physically present and visible in this moment go in "subjects" (at most 4): someone the passage names or who is still here from the previous shot. Someone only mentioned, remembered or asked about ("Where did Kael go?") is not here; nor is anyone who walked out.
Poses are part of the story: each subject's pose is exactly what the passage says their body is doing at this moment — use its verbs (if one person bends forward and another jumps, one is bent forward and the other is in mid-air). A subject the passage doesn't move keeps the pose they had in WHERE EVERYONE WAS: someone seated stays seated, a drawn sword stays in hand, wounds and clothes stay — unless time has jumped or they went somewhere else. WHERE EVERYONE WAS is only for the poses of people who ARE in this moment; it never puts anyone in frame.`

  const prompt = [
    `STORY: ${adv.title || 'Untitled'}${style ? ` (${style})` : ''}`,
    world ? `THE WORLD (era, genre and tone the picture must belong to):\n${world}` : '',
    `POINT OF VIEW: ${pov}`,
    cast.length ? `PEOPLE (mentioned recently — they may not be here):\n${cast.join('\n')}` : '',
    looks.length ? `LOOKS ALREADY SHOWN (people without pictures — keep each exactly, in "look"):\n${looks.join('\n')}` : '',
    others.length ? `REFERENCE:\n${others.join('\n')}` : '',
    memText
      ? `THE STORY'S MEMORY of who and what is here (what it has said so far — use it so the picture matches the story: how people look, what they wear now, what they carry, wounds and condition, how the place looks, the things named; the moment's own words win where they differ, and the newest line about something is the one that holds):\n${memText}`
      : '',
    placeText,
    prevText,
    `RECENT STORY (oldest first):\n${clip(recent, 2600)}`,
    wasText.length ? `WHERE EVERYONE WAS (only for the poses of people who ARE in this moment — it never puts anyone in frame; at the last moment shown or told${jump ? ' — but time has jumped since, so postures and things in hand start fresh' : ''}; keep each unless the moment below changes it):\n${wasText.join('\n')}` : '',
    `THE MOMENT TO SHOW:\n"""\n${clip(passage, 1800)}\n"""`,
    saysText.length ? `WHAT THE PASSAGE SAYS THEIR BODIES DO (in order — the picture shows where each one ends up):\n${saysText.join('\n')}` : '',
    input.focus ? `The player wants to see: ${input.focus}` : '',
    quoteText,
    `IMAGE MODEL — write "prompt" for it like this: ${format.guide} Refer to people by name only (their pictures and looks are added for you) and give each one's exact pose. Never write "you" or "the player" in it — the camera is the player's eyes${pc || third ? ` (or show them by name, ${pname || pc?.name})` : ''}. Describe only what is visible; no speech bubbles, captions, signs or written dialogue.`,
    `Return JSON exactly in this shape:\n${schema}`
  ]
    .filter(Boolean)
    .join('\n\n')

  let raw: RawShot | null = null
  const ctx = { adv, target, quotes, people, passage, here, prev, third, pname, pc, focus: input.focus, poses, carried, jump, memory: mem }
  // An on-device model (the phone app while its PC is away) would spend minutes on this plan: build it from the text instead.
  if (useOffline.getState().slowText) return normalizeShot(null, ctx)
  try {
    const reply = await complete({ system: `${system}\n\nReply with a single JSON object only — no prose, no code fences.`, prompt, json: true, temperature: 0.35, maxTokens: tags ? 2600 : 2200, llm: input.llm ?? storyModel(adv), effort: helperEffort(adv.settings, 'director') })
    raw = parsePlan(reply)
    if (!raw) console.warn('[stories] the scene director did not reply with JSON, using a plain plan:', reply.slice(0, 400))
  } catch (err) {
    console.warn('[stories] scene director failed, using a plain plan', err)
  }
  return normalizeShot(raw, ctx)
}

/** What the director is told about poses for a turn, without calling the model (dev: `__storyMedia.dumpShot`). */
export function directorInput(adv: Adventure, target: StoryAction): { cues: Record<string, PoseCue>; carried: Record<string, Carried>; jump: boolean } {
  const people = storyPeople(adv)
  const actors = poseActors(adv, people)
  const moment = momentOf(adv, target)
  const passage = passageText(moment)
  return { cues: Object.fromEntries(poseCues(passage, actors, { before: storyBefore(adv, moment) }).cues), carried: Object.fromEntries(carriedPeople(adv, target, actors)), jump: timeJump(passage) }
}

/** The plan from the model's reply, forgiving the usual small-model slips (fences, trailing commas, comments, `true or false`). */
export function parsePlan(reply: string): RawShot | null {
  const direct = parseJsonLoose<RawShot>(reply)
  if (direct && typeof direct === 'object') return direct
  const start = reply.indexOf('{')
  const end = reply.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  const fixed = reply
    .slice(start, end + 1)
    .replace(/\/\/[^\n"]*$/gm, '')
    .replace(/:\s*true\s+or\s+false/gi, ': false')
    .replace(/:\s*(true|false)\s+if\b[^,}\n]*/gi, ': $1')
    .replace(/,\s*([}\]])/g, '$1')
  try {
    return JSON.parse(fixed) as RawShot
  } catch {
    // Ran out of tokens mid-object: keep every complete field and close what's open.
    try {
      return JSON.parse(closeJson(reply.slice(start))) as RawShot
    } catch {
      return null
    }
  }
}

/** Cut a truncated JSON text back to its last complete value and close the open objects / arrays. */
function closeJson(s: string): string {
  const stack: string[] = []
  let inStr = false
  let esc = false
  let cut = { at: 0, stack: [] as string[] }
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']')
    else if (ch === '}' || ch === ']') {
      stack.pop()
      cut = { at: i + 1, stack: [...stack] }
      if (!stack.length) return s.slice(0, i + 1)
    } else if (ch === ',') cut = { at: i, stack: [...stack] }
  }
  return s.slice(0, cut.at).replace(/,\s*$/, '') + [...cut.stack].reverse().join('')
}

/** Turn the model's JSON (or nothing) into a complete, safe plan. */
export function normalizeShot(
  raw: RawShot | null,
  ctx: {
    adv: Adventure
    target: StoryAction
    quotes: Quote[]
    people: Person[]
    passage: string
    here?: StoryPlace
    prev?: StoryShot
    third: boolean
    pname: string
    pc?: Character
    focus?: string
    /** What the passage says each body does (`poses.ts poseCues`); read here when not given. */
    poses?: { cues: Map<string, PoseCue>; loose: boolean }
    /** Everyone's pose before this moment (`carriedPeople`). */
    carried?: Map<string, Carried>
    /** The passage jumps ahead in time. */
    jump?: boolean
    /** What the story's memory bank knows about who and what is here (`momentMemory`). */
    memory?: PictureMemory
  }
): StoryShot {
  const { adv, quotes, people, passage, here, prev } = ctx
  const poses = ctx.poses ?? poseCues(passage, poseActors(adv, people))
  const carried = ctx.carried ?? new Map<string, Carried>()
  const jump = ctx.jump ?? timeJump(passage)
  const places = adv.scene?.places ?? []
  // ── place ──
  const name = text(raw?.place?.name, 80)
  const description = text(raw?.place?.description, 420)
  const sameFlag = bool(raw?.place?.same_as_previous, !name)
  const back = findPlace(places, text(raw?.place?.returning_to, 80)) ?? findPlace(places, name)
  let location: StoryShot['location']
  let change: StoryShot['change']
  if (here && (back?.id === here.id || (sameFlag && (!name || !back)))) {
    change = 'same'
    location = { id: here.id, name: here.name, description: description ?? here.description, tags: tagList(raw?.place?.tags) ?? here.tags }
  } else if (back) {
    change = 'revisit'
    location = { id: back.id, name: back.name, description: description ?? back.description, tags: tagList(raw?.place?.tags) ?? back.tags }
  } else if (name || description) {
    change = 'new'
    const nm = name ?? clip(description!, 40)
    location = { id: `${placeKey(nm).replace(/\s+/g, '-').slice(0, 32) || 'place'}-${nanoid(4)}`, name: nm, description: description ?? nm, tags: tagList(raw?.place?.tags) }
  } else if (here) {
    change = 'same'
    location = { id: here.id, name: here.name, description: here.description, tags: here.tags }
  } else {
    change = 'new'
    const first = passage.split(/(?<=[.!?])\s/)[0] ?? ''
    location = { id: `scene-${nanoid(4)}`, name: 'The scene', description: clip(first, 200) || 'the place the story describes' }
  }
  // The text has the last word on where we are: a location card the passage names, or "you push through the
  // door of the Gilded Stag" / "step back out onto Lantern Row". Small models often keep the old place.
  let replanned = false
  const modelSaid = change
  // Where the scene goes is read from the player's turn into this passage too ("You duck into the bakery." → the reply
  // describes the bakery).
  const lead = leadIn(adv, momentOf(adv, ctx.target))
  const moves = lead && lead !== passage ? `${lead}\n\n${passage}` : passage
  const cue = placeCue(moves, adv)
  // A place only named in passing ("tomorrow at the Gilded Stag") names a new place the model saw, but moves nothing.
  if (cue && !cue.entered && here) {
    const known = places.find((p) => samePlace(p, cue.name))
    if (change === 'new' && known && known.id !== here.id) {
      change = 'revisit'
      location = { id: known.id, name: known.name, description: location.description, tags: known.tags }
    } else if (change === 'new' && cue.card && mentions(location.description, cue.name)) location = { ...location, name: cue.name }
  } else if (cue) {
    const isHere = !!here && samePlace(here, cue.name)
    const known = places.find((p) => samePlace(p, cue.name))
    if (isHere && change !== 'same' && here) {
      change = 'same'
      location = { id: here.id, name: here.name, description: here.description, tags: here.tags }
      replanned = true
    } else if (!isHere && known && location.id !== known.id) {
      change = 'revisit'
      location = { id: known.id, name: known.name, description: mentions(description, cue.name) ? description! : known.description, tags: known.tags }
      replanned = modelSaid === 'same'
    } else if (!isHere && !known && (change !== 'new' || !samePlace({ name: location.name, description: location.description }, cue.name))) {
      change = 'new'
      const desc = modelSaid === 'new' && description ? description : cue.description
      location = { id: `${placeKey(cue.name).replace(/\s+/g, '-').slice(0, 32) || 'place'}-${nanoid(4)}`, name: cue.name, description: desc, tags: tagList(raw?.place?.tags) }
      replanned = modelSaid !== 'new'
    }
  }
  // ── inside or outside: the passage's own move first ("you step inside", "out into the rain", "into the bakery"), then
  // a place that is only one side (a room, a street), then the director's word, then the scene as it was ──
  let staleProse = false
  const sc = settingCue(moves, selfKeys(people, ctx.pname))
  const kindOf = (pl: { id?: string; name: string; description?: string }): PlaceSetting | undefined =>
    places.find((p) => p.id === pl.id)?.setting ?? cardKind(adv, pl) ?? placeSetting(pl.name, pl.description)
  if (sc?.place && !(cue?.entered && cue.card)) {
    const hereKind = here ? kindOf(here) : undefined
    // "into the back room" in an inn, "out into the street" from it: the same place, another side of it.
    // Its main room is the same place; another room of it ("the back room", "the cellar") is a room of its own, named
    // after the building ("The Gilded Stag — back room"), so it looks like itself, not like the taproom.
    const inBuilding = !!here && hereKind !== 'exterior' && sc.setting === 'interior' && bareRoom(sc.place)
    const same =
      !!here &&
      (samePlace(here, sc.place) ||
        (inBuilding && mainRoom(sc.place)) ||
        (sc.setting === 'exterior' && (sc.leaving || justOutside(sc.place)) && hereKind === 'both'))
    const roomName = inBuilding && !same ? roomOf(here!, sc.place) : undefined
    // A room of a building matches only itself (its name holds the building's, which `samePlace` would take for it).
    const known = same ? undefined : roomName ? places.find((p) => placeKey(p.name) === placeKey(roomName)) : places.find((p) => samePlace(p, sc.place!))
    // The director's own new place, named after that move ("…and walk down Lantern Row"), stands.
    const theirs = !!here && location.id !== here.id && mentions(moves.slice(sc.at), location.name) && !(roomName && bareRoom(location.name))
    if (theirs) {
      // keep it
    } else if (same && here && location.id !== here.id) {
      change = 'same'
      location = { id: here.id, name: here.name, description: here.description, tags: here.tags }
      staleProse = true
    } else if (!same && known && location.id !== known.id) {
      change = 'revisit'
      location = { id: known.id, name: known.name, description: known.description, tags: known.tags }
      staleProse = true
    } else if (!same && !known && (!here || location.id === here.id || (sc.leaving && location.id === here.id))) {
      // The director kept the old place, but the passage went somewhere else (a building, a room, a street it names).
      const nm = roomName ?? (/^(?:the|a|an)\s/i.test(sc.place) ? sc.place : `the ${sc.place}`)
      const name = nm[0].toUpperCase() + nm.slice(1)
      const sentence = moves.slice(Math.max(0, moves.lastIndexOf('.', sc.at) + 1)).split(/(?<=[.!?])\s+/)[0]?.trim() ?? ''
      change = 'new'
      location = { id: `${placeKey(name).replace(/\s+/g, '-').slice(0, 32) || 'place'}-${nanoid(4)}`, name, description: description && mentions(description, sc.place) ? description : clip(sentence, 300) || name, tags: tagList(raw?.place?.tags) }
      staleProse = modelSaid !== 'new'
    }
  }
  // The director's own new place that is only a room word ("Back Room") inside a building: a room of that building.
  const stayedIn = !(cue?.entered && !samePlace(here ?? { name: '', description: '' }, cue.name)) && (!sc || (sc.setting === 'interior' && !sc.leaving && sc.kind !== 'both'))
  const plainRoom = (n: string): boolean => (bareRoom(n) || (placeSetting(n) === 'interior' && !/[\p{Lu}]/u.test(n.replace(/^(?:the|a|an)\s+/i, '').slice(1)))) && !mainRoom(n)
  if (here && change === 'new' && location.id !== here.id && !/\s—\s/.test(location.name) && plainRoom(location.name) && kindOf(here) !== 'exterior' && stayedIn) {
    const name = roomOf(here, location.name)
    const known = places.find((p) => placeKey(p.name) === placeKey(name))
    location = known ? { id: known.id, name: known.name, description: known.description, tags: known.tags } : { ...location, name, id: `${placeKey(name).replace(/\s+/g, '-').slice(0, 32) || 'place'}-${nanoid(4)}` }
    if (known) change = 'revisit'
  }
  const said: SceneSetting | undefined = /^\s*int|inside|indoor/i.test(text(raw?.place?.setting, 30) ?? '') ? 'interior' : /^\s*ext|outside|outdoor/i.test(text(raw?.place?.setting, 30) ?? '') ? 'exterior' : undefined
  const carriedSide = change === 'same' ? ((prev?.location.id === location.id ? prev.setting : undefined) ?? (adv.scene?.locationId === location.id ? adv.scene.setting : undefined)) : undefined
  const setting = sc?.setting ?? fixedSide(kindOf(location)) ?? said ?? carriedSide
  // The director's prose painted the other side of the place: it's built again from the plan.
  if (said && setting && said !== setting) staleProse = true
  // ── camera ──
  const view = /pov|first/i.test(raw?.camera?.view ?? '') ? 'pov' : /shoulder/i.test(raw?.camera?.view ?? '') ? 'over-the-shoulder' : 'third-person'
  const camera: StoryShot['camera'] = {
    shot: normShot(raw?.camera?.shot),
    angle: text(raw?.camera?.angle, 40)?.toLowerCase() ?? 'eye level',
    lens: text(raw?.camera?.lens, 20),
    view,
    motion: text(raw?.camera?.motion, 120)
  }
  // ── subjects ──
  const hidePlayer = !ctx.third && !ctx.pc
  const scope = `${passage}\n${ctx.focus ?? ''}`
  // The character each person is (pictures and voice alike): an unlinked "Mira" card is the user's Mira.
  const characterOf = (p: Pick<Person, 'name' | 'characterId' | 'player'>): ID | undefined => (p.player ? ctx.pc?.id : resolveCharacter(adv, p)?.id)
  // Everyone the director lists, as the story's own people; then only those the moment has in it (`presentSubjects`):
  // small models add whoever was in the story lately.
  const listed: ShotSubject[] = []
  const absent = nameList(raw?.absent).map((n) => findPerson(people, n)?.name ?? n)
  // The director's own pose reading per subject (checked against the passage below).
  const read = new Map<string, ReturnType<typeof modelPose>>()
  for (const s of (raw?.subjects ?? []).slice(0, 8)) {
    if (!s || typeof s !== 'object') continue
    const nm = text(s.name, 60)
    if (!nm) continue
    const person = findPerson(people, nm)
    if (person?.player && hidePlayer) continue
    if (!person && /^(you|the player|player)$/i.test(nm)) continue
    const name = person?.name ?? nm
    if (listed.some((x) => x.name === name)) continue
    // "Here because they were mentioned": the director itself says they aren't.
    if (/\b(?:mention|remember|recall|thought|think|talk|spoken|asked about|memory|absent|not (?:here|present))/i.test(text(s.present_because, 120) ?? '')) absent.push(name)
    const facing = normFacing(s.facing)
    listed.push({
      name,
      characterId: characterOf(person ?? { name }),
      player: person?.player || undefined,
      position: normPosition(s.position),
      facing,
      angle: angleFor(facing, camera),
      expression: text(s.expression, 60),
      look: text(s.look, 240),
      tags: tagList(s.tags)
    })
    read.set(name, modelPose(s))
  }
  const subjects = presentSubjects(adv, ctx.target, { subjects: listed, camera, location }, prev, { passage, focus: ctx.focus, people, quotes, carried, absent }).keep.slice(0, 4)
  // Without a plan: whoever the telling names (in the order it names them), spread across the frame.
  if (!raw) {
    const narration = narrationOnly(passage)
    const refs = referredIn(passage, poseActors(adv, people), storyBefore(adv, momentOf(adv, ctx.target), 8))
    const inPassage = people
      .filter((p) => !p.player && (namedInNarration(narration, p.keys) || refs.get(p.name.toLowerCase())?.by === 'pronoun' || (!!ctx.focus && namedInNarration(ctx.focus, p.keys))))
      .map((p) => ({ p, at: Math.min(Infinity, ...p.keys.map((k) => scope.toLowerCase().indexOf(k)).filter((i) => i >= 0)) }))
      .sort((a, b) => a.at - b.at)
      .slice(0, 3)
      .map((x) => x.p)
    const pos: ShotSubject['position'][] = inPassage.length === 1 ? ['center'] : inPassage.length === 2 ? ['left', 'right'] : ['left', 'center', 'right']
    inPassage.forEach((p, i) => {
      const id = characterOf(p)
      subjects.push({ name: p.name, characterId: id, position: pos[i], facing: 'camera', angle: 'front', look: id ? undefined : lookOf(adv, p) || undefined })
    })
  }
  // People the telling names doing something here whom the director left out (small models drop the second person of a
  // scene): they're in it — unless the director said they aren't, or the shot is a close-up of someone else.
  if (raw) {
    const narration = narrationOnly(passage)
    const refs = referredIn(passage, poseActors(adv, people), storyBefore(adv, momentOf(adv, ctx.target), 8))
    const close = /close-up/.test(camera.shot) && subjects.length > 0
    const out = new Set(absent.map((n) => n.toLowerCase()))
    for (const p of people) {
      if (subjects.length >= 4 || close) break
      if (p.player || subjects.some((x) => x.name === p.name) || out.has(p.name.toLowerCase())) continue
      const r = refs.get(p.name.toLowerCase())
      if (!r || !r.subject || r.possessiveOnly) continue
      const was = carried.get(p.name.toLowerCase())
      if (was && !was.placeId && !poses.cues.has(p.name.toLowerCase())) continue
      // Named here, or "she" acting here for someone who was last here (a scene told by pronoun alone).
      if (r.by === 'name' ? !namedInNarration(narration, p.keys) : was?.placeId !== location.id) continue
      const taken = new Set(subjects.map((x) => x.position))
      const position = (['right', 'left', 'center'] as const).find((x) => !taken.has(x)) ?? 'right'
      const id = characterOf(p)
      subjects.push({ name: p.name, characterId: id, position, facing: 'camera', angle: angleFor('camera', camera), look: id ? undefined : lookOf(adv, p) || undefined })
    }
  }
  // People without a picture look the same every time: what the story says they look like (their card, the memory, the
  // passages), else the look first given for them (`StoryScene.looks`), else this plan's. A character added to the story
  // is painted from their own profile and pictures.
  for (const subject of subjects) {
    if (subject.player) continue
    const c = characterById(subject.characterId)
    if (c && (characterRefs(c, 1).length || c.appearance?.trim())) continue
    const person = people.find((x) => x.name === subject.name)
    const card = person?.cardId ? adv.cards.find((x) => x.id === person.cardId) : undefined
    const told = storyLook(adv, subject.name, person?.keys ?? nameParts(subject.name), { cardEntry: card?.entry, max: 220, memory: memoryOf(ctx.memory, subject.name) })
    const kept = adv.scene?.looks?.[subject.name.toLowerCase()]
    subject.look = told ?? kept ?? subject.look
  }
  // ── poses: the passage's verbs win, then the director's reading, then what carried over (same place, no jump in time) ──
  for (const subject of subjects) {
    const key = subject.name.toLowerCase()
    const pose = reconcilePose({ model: read.get(subject.name) ?? {}, cue: poses.cues.get(key), carried: holdsHere(carried.get(key), location.id, change === 'same', jump), loose: poses.loose })
    Object.assign(subject, pose)
    // A look's tags don't get a say in the posture.
    subject.tags = stripPostureTags(subject.tags, pose.poseTags)
    // "Condition" is for what changed (a wound, a soaked coat): their usual clothes and marks are their look.
    if (subject.state) {
      const person = people.find((p) => p.name === subject.name)
      const c = person?.characterId ? db.get('characters', person.characterId) : undefined
      const look = `${subject.look ?? ''} ${c?.appearance ?? ''} ${person?.character?.appearance ?? ''} ${person?.character?.description ?? ''}`.toLowerCase()
      const usual = (x: string): boolean => {
        const w = x.toLowerCase().match(/[\p{L}]{3,}/gu) ?? []
        return w.length > 0 && w.filter((t) => look.includes(t)).length >= Math.ceil(w.length * 0.6) && !/blood|bleed|wound|cut|bandag|bruis|torn|soak|wet|mud|burn|dirt|ash|tear|rip|broken|limp/.test(x)
      }
      subject.state = subject.state.filter((x) => !usual(x))
      if (!subject.state.length) subject.state = undefined
    }
    // How they face follows a pose that turns them ("turns away", back to the camera).
    if (pose.posture?.includes('turning') && subject.facing === 'camera' && /\baway\b/i.test(pose.pose ?? '')) {
      subject.facing = 'away'
      subject.angle = angleFor('away', camera)
    }
  }
  // People the passage moves who aren't in frame (the player behind a POV camera too): their pose carries on.
  const offscreen: NonNullable<StoryShot['offscreen']> = []
  for (const [key, cue] of poses.cues) {
    if (subjects.some((s) => s.name.toLowerCase() === key)) continue
    const person = people.find((p) => p.name.toLowerCase() === key)
    if (!person) continue
    const next = applyCue(holdsHere(carried.get(key), location.id, change === 'same', jump), cue)
    if (!next.pose && !next.holding?.length && !next.state?.length) continue
    offscreen.push({ name: person.name, characterId: person.characterId ?? (person.player ? ctx.pc?.id : undefined), player: person.player || undefined, ...next })
  }
  // ── lines: verbatim from the passage; attribution from the text first, the model only fills gaps ──
  const infos = raw?.lines ?? []
  const lines: ShotLine[] = []
  for (const q of quotes) {
    const info = infos.find((l) => Number(l?.n) === q.n)
    if (infos.length && info && !bool(info.in_shot, true)) continue
    if (!verbatim(passage, q.text)) continue
    const guess = text(info?.speaker, 60)
    // The text's own attribution when it names the speaker; else the director's reading, else the text's best guess.
    const person = q.speakerSure ? q.speaker : (findPerson(people, guess) ?? q.speaker)
    const speaker = person?.name ?? (guess && !/^(you|unknown|narrator|someone)$/i.test(guess) ? guess : undefined)
    const kind = q.sure ? q.kind : /thought|think/i.test(info?.kind ?? '') ? 'thought' : q.kind
    const subject = subjects.find((s) => (person && s.name === person.name) || (speaker && s.name.toLowerCase() === speaker.toLowerCase()))
    lines.push({
      text: q.text,
      kind,
      speaker,
      characterId: person ? characterOf(person) : undefined,
      player: person?.player || undefined,
      x: subject ? POSITION_X[subject.position] : undefined
    })
  }
  const continuous = change === 'same' && bool(raw?.continuous, !!prev)
  // What the picture shows: the director's sentence, else read from the passage itself.
  // The director's sentence for the moment, unless it brings in someone who isn't in the shot ("the girl" of another
  // scene, the player when the camera is theirs, someone only mentioned): then the passage's own words, standing alone.
  const told = text(raw?.moment, 280)
  const absentNow = strayNames(adv, { subjects })
  const plainMoment = (m: string | undefined): m is string => !!m && !strangerIn(m, { subjects, moment: '' }) && !absentNow.some((n) => n.length > 2 && keyRe(n, 'iu').test(m))
  const moment = plainMoment(told)
    ? told
    : momentInWords(passage, ctx.focus, subjects, referredIn(passage, poseActors(adv, people), storyBefore(adv, momentOf(adv, ctx.target), 8)), poseActors(adv, people), absentNow)
  // Still in the same place with nothing said about the light: it is as it was (the scene's time, light and weather carry on).
  const held = change === 'same' && adv.scene?.locationId === location.id ? adv.scene : undefined
  // Through the player's eyes: what they hold is in the picture, in their hands at the bottom of the frame.
  let props = propList(raw?.props)
  const me = camera.view === 'pov' ? offscreen.find((o) => o.player) ?? (() => {
    const p = people.find((x) => x.player)
    const was = p ? holdsHere(carried.get(p.name.toLowerCase()), location.id, change === 'same', jump) : undefined
    return was?.holding?.length ? { holding: was.holding } : undefined
  })() : undefined
  for (const item of me?.holding ?? []) {
    const known = (props ?? []).some((x) => x.toLowerCase().includes(item.toLowerCase().split(/\s+/).pop() ?? item))
    if (!known) props = [...(props ?? []), `the viewer's hand holding the ${item}`].slice(0, 5)
  }
  return {
    location,
    ...(setting ? { setting } : {}),
    change,
    continuous,
    moment,
    props,
    momentTags: tagList(raw?.moment_tags),
    time: replanned ? undefined : (text(raw?.time, 60) ?? held?.time),
    // Light and weather the model gave for the wrong place don't carry over.
    lighting: replanned ? undefined : (text(raw?.lighting, 240) ?? held?.lighting),
    weather: replanned ? undefined : (text(raw?.weather, 60) ?? held?.weather),
    camera,
    subjects,
    ...(offscreen.length ? { offscreen } : {}),
    ...(jump ? { jump } : {}),
    // Whoever walks out in this moment (always written, so later readers know it was looked for).
    exits: [...poses.cues].filter(([, c]) => c.exit).map(([k]) => k),
    lines,
    sound: replanned ? undefined : text(raw?.sound, 200),
    mood: replanned ? undefined : text(raw?.mood, 80),
    // A prompt written for the wrong place is dropped (the still is then built from the corrected plan). Stitch numbers
    // the reference pictures itself: tokens the director wrote go.
    prompt: replanned || staleProse ? undefined : text(typeof raw?.prompt === 'string' ? stripRefTags(canonicalRefTags(raw.prompt)) : undefined, 1600),
    createdAt: Date.now()
  }
}

// ─── Scene state ─────────────────────────────────────────────────────────────

const MAX_PLACES = 24

/** The adventure's scene after a shot: current place, time, light and the places list. */
export function sceneAfter(scene: StoryScene | undefined, shot: StoryShot): StoryScene {
  const places = [...(scene?.places ?? [])]
  const i = places.findIndex((p) => p.id === shot.location.id)
  const now = Date.now()
  // What the place is: a room, outdoors, or a building — one seen from both sides is a building.
  const kindNow = (was: PlaceSetting | undefined): PlaceSetting | undefined => {
    const k = was ?? placeSetting(shot.location.name, shot.location.description)
    return shot.setting && k && k !== 'both' && k !== shot.setting ? 'both' : (k ?? shot.setting)
  }
  if (i >= 0) places[i] = { ...places[i], seenAt: now, tags: places[i].tags ?? shot.location.tags, setting: kindNow(places[i].setting) }
  else places.push({ id: shot.location.id, name: shot.location.name, description: shot.location.description, tags: shot.location.tags, setting: kindNow(undefined), seenAt: now })
  while (places.length > MAX_PLACES) {
    const oldest = places.filter((p) => p.id !== shot.location.id).sort((a, b) => a.seenAt - b.seenAt)[0]
    places.splice(places.indexOf(oldest), 1)
  }
  // The first look given for someone without a picture stays theirs.
  const looks = { ...(scene?.looks ?? {}) }
  for (const s of shot.subjects) {
    const k = s.name.toLowerCase()
    if (!s.player && s.look && !looks[k] && !(characterById(s.characterId) && characterRefs(characterById(s.characterId)!, 1).length)) looks[k] = s.look
  }
  const names = Object.keys(looks)
  if (names.length > MAX_PEOPLE) for (const k of names.slice(0, names.length - MAX_PEOPLE)) delete looks[k]
  return { ...scene, locationId: shot.location.id, setting: shot.setting, time: shot.time ?? scene?.time, lighting: shot.lighting ?? scene?.lighting, weather: shot.weather ?? scene?.weather, places, people: peopleAfter(scene?.people, shot), ...(names.length ? { looks } : {}) }
}

const MAX_PEOPLE = 24

/** Everyone's pose after a shot: those in it (and those it moves off screen) as it has them; a jump in time drops the rest's postures. */
export function peopleAfter(people: StoryScene['people'], shot: StoryShot): NonNullable<StoryScene['people']> {
  const out: NonNullable<StoryScene['people']> = {}
  for (const [k, p] of Object.entries(people ?? {})) out[k] = shot.jump ? { ...p, pose: undefined, posture: undefined, holding: undefined } : p
  for (const s of [...shot.subjects, ...(shot.offscreen ?? [])]) {
    out[s.name.toLowerCase()] = { name: s.name, characterId: s.characterId, player: s.player, placeId: shot.location.id, pose: s.pose, posture: s.posture, holding: s.holding, state: s.state, at: shot.createdAt }
  }
  // Whoever walked out belongs to no place now.
  for (const k of shot.exits ?? []) if (out[k]) out[k] = { ...out[k], placeId: undefined }
  const keys = Object.keys(out)
  if (keys.length > MAX_PEOPLE) for (const k of keys.sort((a, b) => out[a].at - out[b].at).slice(0, keys.length - MAX_PEOPLE)) delete out[k]
  return out
}

/**
 * Where the story is after the turns it has now: the scene replayed from their shots (Undo, Retry, an edit or a removal
 * leave it where the remaining turns put it). Places and looks stay as they were — places only passages since undone
 * went to are still places the story knows. Undefined = no scene yet.
 */
export function sceneNow(adv: Pick<Adventure, 'scene' | 'actions'>): StoryScene | undefined {
  if (!adv.scene) return undefined
  let scene: StoryScene = { places: adv.scene.places }
  for (const a of adv.actions) {
    const shot = liveShot(a)
    if (shot) scene = sceneAfter(scene, shot)
  }
  const { places: _p, looks: _l, ...where } = scene
  return { ...where, places: adv.scene.places, ...(adv.scene.looks ? { looks: adv.scene.looks } : {}) }
}

/** Put the story's scene where its turns now put it (no change = nothing written). */
export async function resyncScene(advId: ID): Promise<void> {
  const adv = db.get('adventures', advId)
  const next = adv && sceneNow(adv)
  if (!adv?.scene || !next) return
  const key = (s: StoryScene | undefined): string => JSON.stringify([s?.locationId, s?.setting, s?.time, s?.lighting, s?.weather, s?.people ?? {}])
  if (key(next) === key(adv.scene)) return
  await updateFresh(advId, (cur) => {
    const now = sceneNow(cur)
    return now ? { ...cur, scene: now } : cur
  })
}

/**
 * Update the adventure from the main process's copy: renders attach to turns there (`jobs.ts` hooks), so a
 * write from a cached copy could drop a still or clip that just landed.
 */
export async function updateFresh(advId: ID, fn: (cur: Adventure) => Adventure): Promise<Adventure | undefined> {
  const cur = ((await invoke('db:get', 'adventures', advId)) as Adventure | null) ?? db.get('adventures', advId)
  if (!cur) return undefined
  return db.put('adventures', fn(cur))
}

/** A short signature of a passage: a shot or still made for other words isn't reused for these. */
export function textSig(text: string): string {
  // One signature for a passage's words everywhere (the story game, the living world, stills and clips).
  return sharedTextSig(text)
}

export async function keepShot(advId: ID, actionId: ID, shot: StoryShot): Promise<Adventure | undefined> {
  return updateFresh(advId, (cur) => {
    // A re-shot of an older turn adds its place but doesn't move the story there.
    const idx = cur.actions.findIndex((a) => a.id === actionId)
    const older = idx >= 0 && cur.actions.slice(idx + 1).some((a) => a.shot)
    const next = sceneAfter(cur.scene, shot)
    // …nor its people's poses: they are where the newer turns left them.
    const scene = older && cur.scene ? { ...cur.scene, places: next.places } : next
    return { ...cur, scene, actions: cur.actions.map((a) => (a.id === actionId ? { ...a, shot: { ...shot, textSig: shot.textSig ?? textSig(a.text) } } : a)) }
  })
}

/** The first still rendered in a place — on each side of it, inside and out — becomes its look for later visits. */
export async function rememberPlaceStill(advId: ID, placeId: string, assetId: ID, setting?: SceneSetting): Promise<void> {
  const cur = ((await invoke('db:get', 'adventures', advId)) as Adventure | null) ?? db.get('adventures', advId)
  if (!cur?.scene) return
  const live = (id: ID | undefined): boolean => !!id && !!db.get('assets', id)
  const places = cur.scene.places.map((p) => {
    if (p.id !== placeId) return p
    const next = live(p.stillAssetId) ? p : { ...p, stillAssetId: assetId }
    return setting && !live(p.stills?.[setting]) ? { ...next, stills: { ...p.stills, [setting]: assetId } } : next
  })
  // Only the scene field: the turn's media and the settings may change meanwhile.
  await db.patch('adventures', advId, { scene: { ...cur.scene, places } })
}

/** Tell story characters who the shot shows (named people, not the player). */
export function notePeople(adv: Adventure, shot: StoryShot): void {
  const people = new Map<string, { name: string; description?: string }>()
  for (const s of shot.subjects) if (!s.player) people.set(s.name.toLowerCase(), { name: s.name, description: s.look })
  for (const l of shot.lines) if (l.speaker && !l.player && !people.has(l.speaker.toLowerCase())) people.set(l.speaker.toLowerCase(), { name: l.speaker })
  if (people.size) noteStoryPeople(adv, [...people.values()])
}
