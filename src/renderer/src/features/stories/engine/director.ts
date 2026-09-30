// Scene director: before a story still or clip, the story model plans the shot as JSON in one call —
// where the moment happens (and whether the place changed), time and light, the camera (shot size,
// angle, lens, POV / over-the-shoulder / third person, movement), who is in frame, where they stand,
// which way they face (→ the sheet angle whose reference is used), their action and expression, what
// the picture shows (`moment`: the action of the turn and the things it involves — the sword being
// lifted, not just the temple it lies in), the exact lines (verbatim from the passage; `dialogue.ts` decides who says what, the model only fills
// gaps) and the ambient sound. It keeps continuity with the previous shot (same place looks the same,
// people stay on their side of the frame) and keeps the adventure's scene state: where the story is
// now and every place it has been, each with the still that established its look.
import { nanoid } from 'nanoid'
import type { Adventure, Character, ID, ShotAngle, ShotLine, ShotSubject, StoryAction, StoryPlace, StoryScene, StoryShot } from '@shared/types'
import { characterRefs } from '@/lib/characters'
import type { LlmChoice } from '@/lib/llm'
import type { FormatInfo } from '@/lib/prompt-format'
import { useOffline } from '@/lib/offline'
import { db } from '@/stores/db'
import { cardKeys, triggeredCards } from './context'
import { extractQuotes, findPerson, passageText, storyPeople, verbatim, type Person, type Quote } from './dialogue'
import { invoke, parseJsonLoose } from '@/lib/api'
import { complete, storyModel } from './llm'
import { playerCharacter } from './player'
import { noteStoryPeople } from './story-characters'
import { isPlayerAction, playerLine } from './text'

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

/** The most recent shot planned before `target`. */
export function previousShot(adv: Adventure, target: StoryAction): StoryShot | undefined {
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const before = idx >= 0 ? adv.actions.slice(0, idx) : adv.actions
  return [...before].reverse().find((a) => a.shot)?.shot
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
  return a === b || (b.length > 3 && a.includes(b)) || (a.length > 3 && b.includes(a)) || (b.length > 4 && placeKey(p.description).includes(b))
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

/** The still that shows a place: the latest one in the same place for a continuing scene, else the one that established it. */
export function placeRefFor(adv: Adventure, shot: Pick<StoryShot, 'location' | 'change'>, target: StoryAction): ID | undefined {
  if (shot.change === 'new') return undefined
  const idx = adv.actions.findIndex((a) => a.id === target.id)
  const before = (idx >= 0 ? adv.actions.slice(0, idx) : adv.actions).slice(-8)
  if (shot.change === 'same') {
    for (const a of [...before].reverse()) {
      if (a.shot?.location.id !== shot.location.id) continue
      const img = sceneStill(a)
      if (img) return img
    }
  }
  const place = adv.scene?.places.find((p) => p.id === shot.location.id)
  if (place?.stillAssetId && db.get('assets', place.stillAssetId)) return place.stillAssetId
  // Any still ever shot there.
  for (const a of [...adv.actions].reverse()) {
    if (a.shot?.location.id !== shot.location.id) continue
    const img = sceneStill(a)
    if (img) return img
  }
  return undefined
}

/** The still of a turn that shows its scene: the latest whole picture, before any closer panel of the same moment. */
function sceneStill(a: StoryAction): ID | undefined {
  const images = [...(a.media ?? [])].reverse().filter((m) => m.kind === 'image' && db.get('assets', m.assetId))
  return (images.find((m) => !(Number(db.get('assets', m.assetId)?.params?.storyPanel ?? 0) > 0)) ?? images[0])?.assetId
}

// ─── Planning ────────────────────────────────────────────────────────────────

interface RawShot {
  place?: { name?: string; description?: string; tags?: unknown; same_as_previous?: unknown; returning_to?: unknown }
  continuous?: unknown
  time?: string
  lighting?: string
  weather?: string
  camera?: { shot?: string; angle?: string; lens?: string; view?: string; motion?: string }
  moment?: string
  props?: unknown
  moment_tags?: unknown
  subjects?: { name?: string; position?: string; facing?: string; action?: string; expression?: string; look?: string; tags?: unknown }[]
  lines?: { n?: unknown; speaker?: string; kind?: string; in_shot?: unknown }[]
  sound?: string
  mood?: string
  prompt?: string
}

const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(true|yes|1)$/i.test(v.trim()) ? true : /^(false|no|0)$/i.test(v.trim()) ? false : d) : d)
const text = (v: unknown, max = 400): string | undefined => {
  const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
  if (!t || /^(null|none|n\/a|unknown|…|\.\.\.)$/i.test(t)) return undefined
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

/** Short things named in a list ("a drawn sword", "the sealed letter"). */
const propList = (v: unknown): string[] | undefined => {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : []
  const out = arr.map((t) => String(t).replace(/\s+/g, ' ').trim()).filter((t) => t && t.length <= 60 && !/^(none|n\/a|null|…|\.\.\.)$/i.test(t))
  return out.length ? [...new Set(out)].slice(0, 5) : undefined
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

function lookOf(p: Person): string {
  const c = p.characterId ? db.get('characters', p.characterId) : undefined
  return clip(c?.appearance || p.character?.description || '', 180)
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
  const cast = named.slice(0, 8).map((p) => `- ${p.name}${p.characterId && characterRefs(db.get('characters', p.characterId)!, 1).length ? ' (has reference pictures)' : ''}: ${lookOf(p) || 'no description'}`)
  const places = (adv.scene?.places ?? []).filter((p) => p.id !== here?.id).slice(-10)
  const others = cards.filter((c) => c.type !== 'character' && c.entry.trim()).slice(0, 4).map((c) => `- ${c.name}: ${clip(c.entry, 200)}`)

  const pov = third
    ? `Third person. The protagonist is ${pname || 'the main character'}${pc ? ' (has reference pictures)' : ''}.`
    : pc
      ? `Second person: "you" is the player, ${pname || pc.name} (has reference pictures) — show them as a subject named "${pname || pc.name}" when they are in the frame, seen the way the moment calls for.`
      : 'Second person: "you" is the player, who has no picture — never show the player\'s face. When the player is part of the moment use view "pov" (their hands may show) or "over-the-shoulder" (from behind them); never list the player as a subject.'

  const prevText = prev
    ? `PREVIOUS SHOT: ${prev.location.name}; ${cameraWords(prev)}; ${prev.subjects.map((s) => `${s.name} ${s.position}, facing ${s.facing}`).join('; ') || 'no one in frame'}${prev.moment ? `; it showed: ${clip(prev.moment, 200)}` : ''}.`
    : 'PREVIOUS SHOT: none (this is the first).'
  // The scene as it stands: the light and weather last seen here carry on unless the story changes them.
  const sc = adv.scene
  const now = here && sc?.locationId === here.id ? [sc.time && `time ${sc.time}`, sc.lighting && `light ${sc.lighting}`, sc.weather && `weather ${sc.weather}`].filter(Boolean).join('; ') : ''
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

  // A valid JSON example (small models copy the shape literally), with the rules for each field below it.
  const schema = `{
 "place": {"name": "…", "description": "…",${tags ? ' "tags": ["…"],' : ''} "same_as_previous": false, "returning_to": null},
 "continuous": false,
 "time": "…", "lighting": "…", "weather": "…",
 "camera": {"shot": "medium", "angle": "eye level", "lens": "35mm", "view": "third-person", "motion": "…"},
 "moment": "…", "props": ["…"],${tags ? ' "moment_tags": ["…"],' : ''}
 "subjects": [{"name": "…", "position": "left", "facing": "camera", "action": "…", "expression": "…", "look": "…"${tags ? ', "tags": ["1girl", "…"]' : ''}}],
 "lines": [{"n": 1, "speaker": "…", "kind": "speech", "in_shot": true}],
 "sound": "…",
 "mood": "…",
 "prompt": "…"
}
Fields:
- place.name: short name of where this moment happens, using the story's own name for it when it has one. place.description: the setting as it looks right now — architecture, surfaces, objects, crowd, colours (20-45 words, only what the story supports).${tags ? ' place.tags: Danbooru tags for the setting.' : ''}
- place.same_as_previous: true if this is still the place of the previous shot. place.returning_to: the name of a place seen before if the story goes back there, else null.
- continuous: true if this follows straight on from the previous shot with no jump in time or place.
- camera.shot: extreme wide | wide | full | medium | medium close-up | close-up. camera.angle: eye level | low angle | high angle | overhead | dutch angle. camera.view: third-person | pov | over-the-shoulder. camera.motion: ${input.clip ? 'camera movement over a 5-second clip' : 'camera movement if it were animated'}.
- moment: ONE sentence saying what this picture shows — the key action of this moment and the things it involves, as the story tells it (who does what, with what, to whom: "Kael lifts the rusted sword from the altar as dust falls around him"), people by name. props: up to 5 objects the story puts in this moment that must be visible (the sword, the sealed letter) — not the place's furniture; [] when there are none.${tags ? ' moment_tags: Danbooru tags for that action and those objects (holding sword, sword, kneeling).' : ''}
- subjects: people physically present and visible (at most 4). position: left | center | right. facing (screen direction): camera | away | left | right | three-quarter-left | three-quarter-right. look: visible appearance, for people without reference pictures.${tags ? ' tags: Danbooru tags, count tag first (1girl / 1boy / 1other), then hair, eyes, clothing, expression, pose.' : ''}
- lines: one entry per numbered line above — speaker is a name, "you" or "unknown"; kind is speech or thought; in_shot is true if it belongs to this moment.
- sound: ambient sound only, no dialogue. mood: a few words.
- prompt: the prompt for the image model, written as described above.`

  const system = `You are the director and cinematographer of an illustrated interactive story. For the moment given, plan ONE shot: a single frame that may also be animated into a short clip.
Be faithful to the story. The picture shows the moment itself — what is happening right now, with the objects and details the text gives — not only the place it happens in. The setting is exactly where this moment happens — the street, room, ship deck or forest path the text puts the characters in right now — with concrete visual details the story gives. If they have gone somewhere new, the place changes; if they are still in the same place, keep its established look. Never invent a different place, extra people, or props that contradict the text.
Pick the camera a film director would: shot size, angle and lens that fit the action and mood. Keep screen direction continuous with the previous shot (people stay on the same side of the frame unless the story moves them; 180° rule). Facing is in screen terms ("left" = toward the left edge of the frame, "away" = back to the camera).
Only people who are physically present and visible go in "subjects" (at most 4).`

  const prompt = [
    `STORY: ${adv.title || 'Untitled'}${style ? ` (${style})` : ''}`,
    world ? `THE WORLD (era, genre and tone the picture must belong to):\n${world}` : '',
    `POINT OF VIEW: ${pov}`,
    cast.length ? `PEOPLE:\n${cast.join('\n')}` : '',
    others.length ? `REFERENCE:\n${others.join('\n')}` : '',
    placeText,
    prevText,
    `RECENT STORY (oldest first):\n${clip(recent, 2600)}`,
    `THE MOMENT TO SHOW:\n"""\n${clip(passage, 1800)}\n"""`,
    input.focus ? `The player wants to see: ${input.focus}` : '',
    quoteText,
    `IMAGE MODEL — write "prompt" for it like this: ${format.guide} Refer to people by name only (their pictures and looks are added for you). Never write "you" or "the player" in it — the camera is the player's eyes${pc || third ? ` (or show them by name, ${pname || pc?.name})` : ''}. Describe only what is visible; no speech bubbles, captions, signs or written dialogue.`,
    `Return JSON exactly in this shape:\n${schema}`
  ]
    .filter(Boolean)
    .join('\n\n')

  let raw: RawShot | null = null
  // An on-device model (the phone app while its PC is away) would spend minutes on this plan: build it from the text instead.
  if (useOffline.getState().slowText) return normalizeShot(null, { adv, target, quotes, people, passage, here, prev, third, pname, pc, focus: input.focus })
  try {
    const reply = await complete({ system: `${system}\n\nReply with a single JSON object only — no prose, no code fences.`, prompt, json: true, temperature: 0.35, maxTokens: tags ? 2000 : 1650, llm: input.llm ?? storyModel(adv) })
    raw = parsePlan(reply)
    if (!raw) console.warn('[stories] the scene director did not reply with JSON, using a plain plan:', reply.slice(0, 400))
  } catch (err) {
    console.warn('[stories] scene director failed, using a plain plan', err)
  }
  return normalizeShot(raw, { adv, target, quotes, people, passage, here, prev, third, pname, pc, focus: input.focus })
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
  ctx: { adv: Adventure; target: StoryAction; quotes: Quote[]; people: Person[]; passage: string; here?: StoryPlace; prev?: StoryShot; third: boolean; pname: string; pc?: Character; focus?: string }
): StoryShot {
  const { adv, quotes, people, passage, here, prev } = ctx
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
  const cue = placeCue(passage, adv)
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
  // Only people the moment actually has in it: named in the passage (or what the player asked to see), or still
  // there from the previous shot of a continuing scene. Small models add whoever was in the story lately.
  const scope = `${passage}\n${ctx.focus ?? ''}`
  const named = (keys: string[]): boolean => keys.some((k) => k.length > 1 && new RegExp(`(?<![\\p{L}\\p{N}_])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu').test(scope))
  const stays = (name: string): boolean => change === 'same' && !!prev?.subjects.some((x) => x.name === name)
  const subjects: ShotSubject[] = []
  for (const s of (raw?.subjects ?? []).slice(0, 6)) {
    const nm = text(s?.name, 60)
    if (!nm) continue
    const person = findPerson(people, nm)
    if (person?.player && hidePlayer) continue
    if (!person && /^(you|the player|player)$/i.test(nm)) continue
    const inFrame = person?.player ? /\byou\b/i.test(scope) || named(person.keys) : named(person ? person.keys : [nm.toLowerCase()])
    if (!inFrame && !stays(person?.name ?? nm)) continue
    const facing = normFacing(s.facing)
    const subject: ShotSubject = {
      name: person?.name ?? nm,
      characterId: person?.characterId ?? (person?.player ? ctx.pc?.id : undefined),
      player: person?.player || undefined,
      position: normPosition(s.position),
      facing,
      angle: angleFor(facing, camera),
      action: text(s.action, 160),
      expression: text(s.expression, 60),
      look: text(s.look, 240),
      tags: tagList(s.tags)
    }
    if (!subjects.some((x) => x.name === subject.name)) subjects.push(subject)
    if (subjects.length >= 4) break
  }
  // Without a plan: whoever the passage names (in the order it names them), spread across the frame.
  if (!raw) {
    const inPassage = people
      .filter((p) => !p.player && named(p.keys))
      .map((p) => ({ p, at: Math.min(...p.keys.map((k) => scope.toLowerCase().indexOf(k)).filter((i) => i >= 0)) }))
      .sort((a, b) => a.at - b.at)
      .slice(0, 3)
      .map((x) => x.p)
    const pos: ShotSubject['position'][] = inPassage.length === 1 ? ['center'] : inPassage.length === 2 ? ['left', 'right'] : ['left', 'center', 'right']
    inPassage.forEach((p, i) => subjects.push({ name: p.name, characterId: p.characterId, position: pos[i], facing: 'camera', angle: 'front', look: p.characterId ? undefined : clip(p.character?.description ?? '', 200) || undefined }))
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
      characterId: person?.characterId ?? (person?.player ? ctx.pc?.id : undefined),
      player: person?.player || undefined,
      x: subject ? POSITION_X[subject.position] : undefined
    })
  }
  const continuous = change === 'same' && bool(raw?.continuous, !!prev)
  // What the picture shows: the director's sentence, else read from the passage itself.
  const moment = text(raw?.moment, 280) ?? momentFrom(passage, ctx.focus)
  // Still in the same place with nothing said about the light: it is as it was (the scene's time, light and weather carry on).
  const held = change === 'same' && adv.scene?.locationId === location.id ? adv.scene : undefined
  return {
    location,
    change,
    continuous,
    moment,
    props: propList(raw?.props),
    momentTags: tagList(raw?.moment_tags),
    time: replanned ? undefined : (text(raw?.time, 60) ?? held?.time),
    // Light and weather the model gave for the wrong place don't carry over.
    lighting: replanned ? undefined : (text(raw?.lighting, 240) ?? held?.lighting),
    weather: replanned ? undefined : (text(raw?.weather, 60) ?? held?.weather),
    camera,
    subjects,
    lines,
    sound: replanned ? undefined : text(raw?.sound, 200),
    mood: replanned ? undefined : text(raw?.mood, 80),
    // A prompt written for the wrong place is dropped (the still is then built from the corrected plan).
    prompt: replanned ? undefined : text(raw?.prompt, 1600),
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
  if (i >= 0) places[i] = { ...places[i], seenAt: now, tags: places[i].tags ?? shot.location.tags }
  else places.push({ id: shot.location.id, name: shot.location.name, description: shot.location.description, tags: shot.location.tags, seenAt: now })
  while (places.length > MAX_PLACES) {
    const oldest = places.filter((p) => p.id !== shot.location.id).sort((a, b) => a.seenAt - b.seenAt)[0]
    places.splice(places.indexOf(oldest), 1)
  }
  return { ...scene, locationId: shot.location.id, time: shot.time ?? scene?.time, lighting: shot.lighting ?? scene?.lighting, weather: shot.weather ?? scene?.weather, places }
}

/** Save the plan on its turn and move the story's scene along. */
/**
 * Update the adventure from the main process's copy: renders attach to turns there (`jobs.ts` hooks), so a
 * write from a cached copy could drop a still or clip that just landed.
 */
export async function updateFresh(advId: ID, fn: (cur: Adventure) => Adventure): Promise<Adventure | undefined> {
  const cur = ((await invoke('db:get', 'adventures', advId)) as Adventure | null) ?? db.get('adventures', advId)
  if (!cur) return undefined
  return db.put('adventures', fn(cur))
}

export async function keepShot(advId: ID, actionId: ID, shot: StoryShot): Promise<Adventure | undefined> {
  return updateFresh(advId, (cur) => {
    // A re-shot of an older turn adds its place but doesn't move the story there.
    const idx = cur.actions.findIndex((a) => a.id === actionId)
    const older = idx >= 0 && cur.actions.slice(idx + 1).some((a) => a.shot)
    const next = sceneAfter(cur.scene, shot)
    const scene = older && cur.scene ? { ...cur.scene, places: next.places } : next
    return { ...cur, scene, actions: cur.actions.map((a) => (a.id === actionId ? { ...a, shot } : a)) }
  })
}

/** The first still rendered in a place becomes its look for later visits. */
export async function rememberPlaceStill(advId: ID, placeId: string, assetId: ID): Promise<void> {
  const cur = ((await invoke('db:get', 'adventures', advId)) as Adventure | null) ?? db.get('adventures', advId)
  if (!cur?.scene) return
  const places = cur.scene.places.map((p) => (p.id === placeId && !(p.stillAssetId && db.get('assets', p.stillAssetId)) ? { ...p, stillAssetId: assetId } : p))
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
