// Poses for story stills and clips: what each person's body is doing in a moment, read from the passage itself, and
// what lasts from one moment to the next. Pure (no store, no model) — the scene director (`director.ts`) uses it to
// check and repair its plan, and `media.ts` to write the poses into every prompt.
//
// - `poseCues(passage, actors)` reads who does what with their body: verbs and posture words ("bends forward over the
//   table", "leaps from the crate", "drops to one knee", "sits across from you, leaning back") are given to whoever is
//   the subject of the clause — a name, "you" (the player), or he / she resolved to the last person named who fits.
//   Speech and thoughts are left out. It also reads what they pick up or put down and visible conditions (soaked,
//   bleeding, takes off the cloak).
// - Postures come in layers: a base (standing, sitting, kneeling, lying…), a lean (bent forward, leaning back), a body
//   movement (jumping, running, falling… — it replaces the base while it lasts) and an arm gesture (pointing, reaching).
//   Base and lean last: someone seated stays seated until the story moves them. Movements don't: after a jump they stand.
// - `reconcilePose` puts the director's reading, the passage's cues and the carried state together: the passage has the
//   last word, then the director, then what was carried over (only in the same place, and not across a jump in time).
import type { ScenePerson, ShotPose, ShotSubject } from '@shared/types'

export type PoseLayer = 'base' | 'lean' | 'body' | 'arms'

interface PoseWord {
  key: string
  layer: PoseLayer
  /** Verb phrases and posture words (regex source, case-insensitive). The first word of a match is turned into its -ing form. */
  words: string
  /** How it reads in a prompt when the passage gives no more than the verb. */
  visual: string
  tags: string[]
  /** What they are once it's over (carried): after a jump or a run, standing. */
  after?: string
}

const POSS = '(?:his|her|their|your|my|its)'
const DET = '(?:a|an|the|his|her|their|your|my)'
const SEAT = '(?:chair|stool|bench|seat|throne|sofa|couch|armchair|bed|bunk|booth|pew|saddle|crate|barrel|log|rock|step|steps|ledge|floor|ground|cushion|desk|table|edge)'

/** The lexicon. Longer, more specific phrases win where two overlap ("falls to her knees" is kneeling, not falling). */
const WORDS: PoseWord[] = [
  // ── base: how the body rests ──
  {
    key: 'standing',
    layer: 'base',
    words: `stands?(?:\\s+up)?|standing(?:\\s+up)?|stood(?:\\s+up)?|upright|(?:gets?|got|getting|rises?|rose|rising|springs?|sprang|springing|scrambl(?:es|ed|ing)|struggl(?:es|ed|ing)|stagger(?:s|ed|ing)|pull(?:s|ed|ing)|haul(?:s|ed|ing)|lurch(?:es|ed|ing)|jump(?:s|ed|ing)?|leap(?:s|t|ed|ing)?)\\s+(?:back\\s+)?(?:up\\s+)?(?:to|onto)\\s+${POSS}\\s+feet|(?:gets?|got|getting)\\s+up|(?:rises?|rose|rising)\\s+(?:from|out\\s+of)|on\\s+${POSS}\\s+feet`,
    visual: 'standing',
    tags: ['standing']
  },
  {
    key: 'sitting',
    layer: 'base',
    words: `sits?(?:\\s+(?:down|up|back))?|sitting(?:\\s+(?:down|up|back))?|sat(?:\\s+(?:down|up|back))?|seated|perch(?:es|ed|ing)?|(?:takes?|took|taking)\\s+${DET}\\s+seat|(?:slump(?:s|ed|ing)?|sinks?|sank|sunk|sinking|drop(?:s|ped|ping)?|plop(?:s|ped|ping)?|flop(?:s|ped|ping)?|settl(?:es|ed|ing)|collaps(?:es|ed|ing)|lower(?:s|ed|ing)?\\s+(?:him|her|them|your|my)sel(?:f|ves))\\s+(?:back\\s+)?(?:down\\s+)?(?:into|onto|in|on)\\s+${DET}\\s+(?:[\\p{L}-]+\\s+)?${SEAT}`,
    visual: 'sitting',
    tags: ['sitting']
  },
  {
    key: 'kneeling',
    layer: 'base',
    words: `kneels?|kneeled|knelt|kneeling|(?:drops?|dropped|dropping|sinks?|sank|sinking|falls?|fell|falling|goes|went|going|gets?|got|getting|comes?|came|coming|rolls?|rolled|rolling|push(?:es|ed|ing)|struggl(?:es|ed|ing)|scrambl(?:es|ed|ing))\\s+(?:down\\s+|up\\s+)?(?:to|onto|on)\\s+(?:one|a|both|${POSS})\\s+knees?|on\\s+(?:one|both|${POSS})\\s+knees?`,
    visual: 'kneeling',
    tags: ['kneeling']
  },
  {
    key: 'crouching',
    layer: 'base',
    words: 'crouch(?:es|ed|ing)?|in\\s+a\\s+crouch|squat(?:s|ted|ting)?|hunker(?:s|ed|ing)?(?:\\s+down)?|cowers?|cowered|cowering|duck(?:s|ed|ing)?\\s+(?:down|low|behind)',
    visual: 'crouching low',
    tags: ['squatting']
  },
  {
    key: 'lying',
    layer: 'base',
    words: `(?:lies|lie|lay)\\s+(?:down|on|in|flat|back|face|curled|still|sprawled|across|beside|asleep|awake|motionless|there|beneath|under|against|upon|propped|limp|unconscious)|lying|sprawl(?:s|ed|ing)?|(?:collaps(?:es|ed|ing)|slump(?:s|ed|ing)?|falls?|fell|falling|crumpl(?:es|ed|ing)|drop(?:s|ped|ping)?)\\s+(?:to|onto|on)\\s+the\\s+(?:floor|ground|deck|grass|bed|sand|dirt|mud|snow)|stretched\\s+out|reclin(?:es|ed|ing)|curl(?:s|ed|ing)?\\s+up|prone|supine|flat\\s+on\\s+${POSS}\\s+back|face[- ]down|on\\s+${POSS}\\s+(?:back|side|stomach|belly)`,
    visual: 'lying down',
    tags: ['lying']
  },
  {
    key: 'all-fours',
    layer: 'base',
    words: `on\\s+(?:all\\s+fours|${POSS}\\s+hands\\s+and\\s+knees)|crawls?|crawled|crawling`,
    visual: 'on all fours',
    tags: ['all fours']
  },
  { key: 'riding', layer: 'base', words: 'rides?|rode|riding|astride|mounted\\s+on', visual: 'riding', tags: ['riding'] },
  { key: 'hanging', layer: 'base', words: 'hangs?\\s+(?:from|by|on)|hung\\s+(?:from|by|on)|hanging\\s+(?:from|by|on)|dangl(?:es|ed|ing)', visual: 'hanging', tags: ['hanging'] },
  { key: 'sleeping', layer: 'base', words: 'sleeps?|slept|sleeping|asleep|doz(?:es|ed|ing)|naps?|napped|napping', visual: 'asleep', tags: ['sleeping', 'closed eyes'] },
  // ── lean: how the upper body is held ──
  {
    key: 'bent',
    layer: 'lean',
    words: `bends?(?:\\s+(?:over|down|forward|low|close))?|bent\\s+(?:over|down|forward|low|double|close)|bending|hunch(?:es|ed|ing)?(?:\\s+over)?|stoop(?:s|ed|ing)?|lean(?:s|ed|ing)?\\s+(?:in|forward|over|down|close|closer)|leant\\s+(?:in|forward|over|down)|bow(?:s|ed|ing)?\\s+(?:low|deeply|down|${POSS}\\s+head)|doubl(?:es|ed|ing)\\s+over`,
    visual: 'bent forward',
    tags: ['bent over', 'leaning forward']
  },
  { key: 'leaning-back', layer: 'lean', words: 'lean(?:s|ed|ing)?\\s+back|leant\\s+back|tip(?:s|ped|ping)?\\s+(?:his|her|their|your|my)\\s+chair\\s+back|sprawl(?:s|ed|ing)?\\s+back', visual: 'leaning back', tags: ['leaning back'] },
  {
    key: 'leaning',
    layer: 'lean',
    words: 'lean(?:s|ed|ing)?\\s+(?:against|on)|leant\\s+(?:against|on)|propped\\s+against|slump(?:s|ed|ing)?\\s+against|press(?:es|ed|ing)\\s+(?:him|her|them|your|my)sel(?:f|ves)\\s+(?:flat\\s+|back\\s+)?(?:against|to)',
    visual: 'leaning against the wall',
    tags: ['leaning']
  },
  // ── body: movements (they replace the base while they last) ──
  {
    key: 'jumping',
    layer: 'body',
    words: 'jumps?|jumped|jumping|leaps?|leapt|leaped|leaping|vaults?|vaulted|vaulting|hops?|hopped|hopping|(?:springs?|springing)\\s+(?:up|over|onto|into|across|from|off|forward|at|to)|sprang|pounc(?:es|ed|ing)|div(?:es|ed|ing)\\s+(?:over|across|for|through|off|from|into)|dove|mid-?jump|mid-?leap|mid-?air|midair|airborne',
    visual: 'mid-jump, both feet off the ground',
    tags: ['jumping', 'midair'],
    after: 'standing'
  },
  // The end of a jump: a still of "leaps from the crates … lands with a thud" shows the leap (`finalPose`).
  { key: 'landing', layer: 'body', words: 'land(?:s|ed|ing)(?!\\s+(?:a|an|the|his|her|their|your|my)\\s)', visual: 'landing', tags: ['standing'], after: 'standing' },
  {
    key: 'running',
    layer: 'body',
    words: '(?:runs?|ran|running)(?!\\s+(?:a|an|the|his|her|their|your|my|its)\\s+(?:hand|hands|finger|fingers|thumb|eye|eyes|gaze|tongue|errand|risk|business|shop|tavern|inn|place|show|numbers|comb|brush|blade|cloth|gauntlet)\\b)|sprints?|sprinted|sprinting|dash(?:es|ed|ing)|rac(?:es|ed|ing)\\s+(?:to|toward|towards|across|down|up|after|through|for|out|into)|charg(?:es|ed|ing)\\s+(?:at|toward|towards|across|forward|in|into|through)|flees?|fled|fleeing|(?:bolts?|bolting)\\s+(?:for|toward|towards|out|through|across)|bolted|mid-?stride',
    visual: 'running, mid-stride',
    tags: ['running'],
    after: 'standing'
  },
  {
    key: 'walking',
    layer: 'body',
    words: 'walks?|walked|walking|strides?|strode|striding|pac(?:es|ed|ing)|steps?\\s+(?:forward|back|toward|towards|closer|inside|into|out|onto|over|through|up|down|aside|away|in|around|between)|stepped|stepping|march(?:es|ed|ing)|wanders?|wandered|wandering|strolls?|strolled|strolling|approach(?:es|ed|ing)|(?:heads?|heading)\\s+(?:for|to|toward|towards|back|out|over|down|up)|headed|cross(?:es|ed|ing)\\s+(?:the|to)|limps?|limped|limping|stagger(?:s|ed|ing)|stumbl(?:es|ed|ing)\\s+(?:forward|back|toward|towards|into|in|through|across|out|over|along|away)',
    visual: 'walking',
    tags: ['walking'],
    after: 'standing'
  },
  {
    key: 'falling',
    layer: 'body',
    words: 'falls?(?!\\s+(?:asleep|silent|quiet|still|in\\s+love|into\\s+step|apart))|fell(?!\\s+(?:asleep|silent|quiet|still|in\\s+love|apart))|falling(?!\\s+(?:asleep|silent|quiet|apart))|tumbl(?:es|ed|ing)|trips?|tripped|tripping|toppl(?:es|ed|ing)|stumbl(?:es|ed|ing)(?!\\s+(?:forward|back|toward|towards|into|in|through|across|out|over|along|away))|(?:slips?|slipped|slipping)\\s+(?:and|on|off|over|backward|backwards)',
    visual: 'falling, off balance',
    tags: ['falling'],
    after: 'lying'
  },
  { key: 'climbing', layer: 'body', words: 'climbs?|climbed|climbing|clamber(?:s|ed|ing)|scal(?:es|ed|ing)\\s+the|scrambl(?:es|ed|ing)\\s+(?:up|over|onto|across)', visual: 'climbing', tags: ['climbing'] },
  {
    key: 'fighting',
    layer: 'body',
    words: 'swings?|swung|swinging|slash(?:es|ed|ing)|strikes?|struck|striking|stabs?|stabbed|stabbing|thrusts?|thrust|thrusting|lung(?:es|ed|ing)|parr(?:y|ies|ied|ying)|attacks?|attacked|attacking|fights?|fought|fighting|brawl(?:s|ed|ing)|grappl(?:es|ed|ing)|wrestl(?:es|ed|ing)|in\\s+a\\s+fighting\\s+stance',
    visual: 'mid-strike, in a fighting stance',
    tags: ['fighting stance'],
    after: 'standing'
  },
  { key: 'kicking', layer: 'body', words: 'kicks?|kicked|kicking', visual: 'kicking', tags: ['kicking'], after: 'standing' },
  { key: 'dancing', layer: 'body', words: 'danc(?:es|ed|ing)|twirl(?:s|ed|ing)|(?:spins?|spinning)\\s+(?:around|round|in\\s+place)|spun\\s+(?:around|round)', visual: 'dancing', tags: ['dancing'], after: 'standing' },
  { key: 'swimming', layer: 'body', words: 'swims?|swam|swimming|treads?\\s+water|treading\\s+water', visual: 'swimming', tags: ['swimming'] },
  { key: 'flying', layer: 'body', words: 'flies|flew|flying|soar(?:s|ed|ing)|hover(?:s|ed|ing)|levitat(?:es|ed|ing)', visual: 'flying', tags: ['flying', 'midair'] },
  // ── arms: gestures (they combine with the base) ──
  {
    key: 'reaching',
    layer: 'arms',
    words: `reach(?:es|ed|ing)\\s+(?:out|for|toward|towards|up|into|across|over)|stretch(?:es|ed|ing)\\s+out\\s+${DET}\\s+(?:hand|arm)|extend(?:s|ed|ing)\\s+${DET}\\s+hand|hold(?:s|ing)?\\s+out\\s+${DET}\\s+hand|held\\s+out\\s+${DET}\\s+hand|offer(?:s|ed|ing)\\s+${DET}\\s+hand`,
    visual: 'reaching out',
    tags: ['reaching', 'outstretched arm']
  },
  { key: 'pointing', layer: 'arms', words: 'points?|pointed|pointing|gestur(?:es|ed|ing)\\s+(?:at|to|toward|towards)|(?:jabs?|jabbed|jabbing)\\s+a\\s+finger', visual: 'pointing', tags: ['pointing'] },
  { key: 'waving', layer: 'arms', words: 'waves?|waved|waving', visual: 'waving', tags: ['waving'] },
  {
    key: 'hugging',
    layer: 'arms',
    words: `hugs?|hugged|hugging|embrac(?:es|ed|ing)|(?:throws?|threw|throwing)\\s+${POSS}\\s+arms\\s+around|pull(?:s|ed|ing)?\\s+(?:him|her|them|you)\\s+into\\s+(?:a|an)\\s+(?:hug|embrace)`,
    visual: 'embracing',
    tags: ['hug']
  },
  {
    key: 'arms-up',
    layer: 'arms',
    words: `rais(?:es|ed|ing)\\s+(?:both\\s+)?${POSS}\\s+(?:arms|hands)|(?:throws?|threw|throwing|flings?|flung|flinging)\\s+${POSS}\\s+(?:arms|hands)\\s+(?:up|wide|out|in\\s+the\\s+air|into\\s+the\\s+air)|arms\\s+(?:raised|up|outstretched|spread|(?:flung|thrown)\\s+(?:up|wide|out))|hands\\s+up`,
    visual: 'arms raised',
    tags: ['arms up']
  },
  { key: 'crossed-arms', layer: 'arms', words: `cross(?:es|ed|ing)\\s+${POSS}\\s+arms|arms\\s+crossed|fold(?:s|ed|ing)\\s+${POSS}\\s+arms|arms\\s+folded`, visual: 'arms crossed', tags: ['crossed arms'] },
  { key: 'hands-on-hips', layer: 'arms', words: `hands?\\s+on\\s+${POSS}\\s+hips`, visual: 'hands on hips', tags: ['hands on own hips'] },
  { key: 'throwing', layer: 'arms', words: '(?:throws?|threw|throwing|hurl(?:s|ed|ing)|toss(?:es|ed|ing)|flings?|flung)(?!\\s+(?:up|wide|out|open|back|aside)\\b)', visual: 'throwing', tags: ['throwing'] },
  { key: 'punching', layer: 'arms', words: 'punch(?:es|ed|ing)', visual: 'punching', tags: ['punching'] },
  { key: 'covering-face', layer: 'arms', words: `(?:buries|buried|burying|hides?|hid|hiding)\\s+${POSS}\\s+face|cover(?:s|ed|ing)\\s+${POSS}\\s+(?:face|mouth|eyes)|head\\s+in\\s+${POSS}\\s+hands`, visual: 'covering their face', tags: ['covering face'] },
  { key: 'drinking', layer: 'arms', words: `drinks|drank|drinking|sips|sipped|sipping|(?:takes?|took|taking)\\s+a\\s+(?:sip|drink|swig|gulp)`, visual: 'drinking', tags: ['drinking'] },
  { key: 'turning', layer: 'arms', words: `(?:turns?|turned|turning)\\s+(?:around|round|away|back|to\\s+face|toward|towards|on\\s+${POSS}\\s+heel)|whirl(?:s|ed|ing)?\\s+(?:around|round|to\\s+face)|(?:spins?|spinning)\\s+(?:around|round)\\s+to\\s+face`, visual: 'turning around', tags: ['looking back'] }
]

const byKey = new Map(WORDS.map((w) => [w.key, w]))
const RES = WORDS.map((w) => ({ w, re: new RegExp(`(?<![\\p{L}\\p{N}'’-])(?:${w.words})(?![\\p{L}\\p{N}'’-])`, 'giu') }))

/** Lasting postures carry into the next shot; movements and gestures don't. */
export const lasting = (key: string): boolean => {
  const l = byKey.get(key)?.layer
  return l === 'base' || l === 'lean'
}
export const layerOf = (key: string): PoseLayer | undefined => byKey.get(key)?.layer
export const visualOf = (key: string): string => byKey.get(key)?.visual ?? key

// ─── Verb forms ──────────────────────────────────────────────────────────────

const IRREGULAR: Record<string, string> = {
  sat: 'sitting', sits: 'sitting', sit: 'sitting', stood: 'standing', knelt: 'kneeling', lay: 'lying', lies: 'lying', lie: 'lying', leapt: 'leaping', rose: 'rising',
  ran: 'running', runs: 'running', run: 'running', fell: 'falling', got: 'getting', gets: 'getting', get: 'getting', sprang: 'springing', hung: 'hanging', swung: 'swinging',
  drew: 'drawing', took: 'taking', threw: 'throwing', dove: 'diving', spun: 'spinning', struck: 'striking', caught: 'catching', held: 'holding', fled: 'fleeing', flew: 'flying',
  flies: 'flying', swam: 'swimming', strode: 'striding', rode: 'riding', fought: 'fighting', slept: 'sleeping', drank: 'drinking', went: 'going', goes: 'going', sank: 'sinking',
  sunk: 'sinking', leant: 'leaning', thrust: 'thrusting', came: 'coming', flung: 'flinging', put: 'putting', set: 'setting', let: 'letting', laid: 'laying', hid: 'hiding'
}
/** Past participles that read as a pose on their own ("seated at the bar", "bent over the map"). */
const ADJECTIVAL = new Set(['seated', 'perched', 'hunched', 'slumped', 'sprawled', 'crouched', 'curled', 'bent', 'stooped', 'propped', 'huddled', 'doubled', 'upright', 'prone', 'supine', 'asleep', 'astride', 'mounted', 'airborne', 'midair'])

/** "jumps" → "jumping", "sat" → "sitting", "crouches" → "crouching", "hopped" → "hopping". */
export function toIng(word: string): string {
  const l = word.toLowerCase()
  if (IRREGULAR[l]) return IRREGULAR[l]
  if (ADJECTIVAL.has(l) || /ing$/.test(l) || /^(?:mid|in|on|face|flat|arms|hands|head|stretched|upright)/.test(l)) return l
  if (/ied$/.test(l)) return `${l.slice(0, -3)}ying`
  if (/ed$/.test(l)) return `${l.slice(0, -2)}ing`
  let base = l
  if (/(?:ss|sh|ch|x|z|o)es$/.test(l)) base = l.slice(0, -2)
  else if (/ies$/.test(l)) base = `${l.slice(0, -3)}y`
  else if (/[^s]s$/.test(l)) base = l.slice(0, -1)
  if (/ie$/.test(base)) return `${base.slice(0, -2)}ying`
  if (/[^aeioy]e$/.test(base) && base.length > 2) return `${base.slice(0, -1)}ing`
  if (/^[^aeiou]*[aeiou][bdgklmnprt]$/.test(base)) return `${base}${base.slice(-1)}ing`
  return `${base}ing`
}

/** "straightens up, then turns to Kael" → "straightening up, then turning to Kael" (what someone does as they speak). */
export function ingClause(motion: string): string {
  return motion
    .trim()
    .replace(/[.]+$/, '')
    .split(/(,\s*(?:then\s+|and\s+)?|\s+then\s+|\s+and\s+(?:then\s+)?)/)
    .map((part, i) => {
      if (i % 2) return part
      // An adverb first ("slowly straightens up") keeps its place.
      const m = /^(\s*(?:[\p{L}]+ly\s+)?)([\p{L}'’-]+)(.*)$/u.exec(part)
      if (!m) return part
      const w = m[2].toLowerCase()
      const verb = IRREGULAR[w] || /(?:[^s]s|es|ed)$/.test(w)
      return verb && !/^(?:his|her|its|this|their|as|is|was|has|towards?|across|always)$/.test(w) ? `${m[1]}${toIng(m[2])}${m[3]}` : part
    })
    .join('')
}

// ─── Reading the passage ─────────────────────────────────────────────────────

export interface PoseActor {
  name: string
  /** Lower-case names the story calls them by (card keys). */
  keys: string[]
  player?: boolean
  pronoun?: 'he' | 'she'
}

export interface PoseHit {
  key: string
  layer: PoseLayer
  /** The passage's own words as a pose ("bending forward over the table"). */
  phrase: string
  at: number
  tags: string[]
}

export interface PoseCue {
  hits: PoseHit[]
  holding: { add: string[]; remove: string[] }
  state: { add: string[]; remove: string[] }
  gaze?: string
  /** They leave the place in this passage (walk out, vanish, die): they aren't there for the next moment. */
  exit?: boolean
}

/** Speech, thoughts and markup blanked out (same length, so offsets still match the passage). */
export function narrationOnly(passage: string): string {
  return passage
    .replace(/["“][^"“”\n]*["”]/g, (m) => ' '.repeat(m.length))
    .replace(/(?<![*_\w])[*_][^*_\n]+[*_](?![*_\w])/g, (m) => ' '.repeat(m.length))
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const PREP = /(?:^|\s)(?:at|to|from|with|toward|towards|beside|behind|near|past|for|of|on|onto|into|by|around|under|over|against|across|than|like|about|after|before|between|beneath|above|below|upon|through|without|within|among)\s*$/i
/** Where a clause can start: the sentence's start, a comma or dash, a conjunction. */
const CLAUSE_START = /(?:^|[,;:—–(]|\b(?:and|but|then|while|as|when|before|after|so|because|until|once|now|suddenly|finally|meanwhile|instead|still|yet|or))\s*$/i
/** Words after a name that make it the one doing something: a verb ("sits", "jumped", "is"), maybe after an adverb. */
const VERBISH = /^\s*(?:[\p{L}]+ly\s+)?(?:[\p{L}]+(?:s|ed)|is|was|has|had|can|could|will|would|does|did|keeps|stays|sat|stood|knelt|lay|ran|fell|leapt|rose|drew|took|threw|held|got|went|came|flew|swam|rode|hid|spun|struck|sprang|caught|fled|crept|leant|slid|swung)(?![\p{L}])/iu
/** After "you" / "I": anything but a determiner, a preposition or punctuation (an object: "hands you the sword"). */
const NOT_AFTER_YOU = /^\s*(?:the|a|an|his|her|their|its|my|your|this|that|these|those|some|one|to|at|with|for|from|and|or|[,.;:!?—–)"“”]|$)/i
const CLAUSE_END = /[.;:!?()]|\s(?:who|which|that|whose|whom)\s|\s(?:as|while|when|until|because|though|although|whereas|where|whereupon)\s+(?:the|a|an|his|her|their|its|some|another|everyone|someone)\b|\s{3,}/i
/** Where a pose phrase taken from the passage ends: punctuation, a new clause, or "and" + another verb ("and traces…", not "and the guard"). */
const CONT_END = /[,.;:!?—–()]|\s(?:but|then|while|as|before|after|until|when|so|because|though|who|which|that|where)\s|\sand\s(?=(?:then\s+)?[\p{L}]+(?:s|ed)(?![\p{L}]))|\s{3,}/iu

interface Mention {
  at: number
  end: number
  actor: PoseActor | undefined
  /** In subject position (not after a preposition, not a possessive). */
  subject: boolean
}

/** People named in `text`, the most recently named last (who "she" at the start of the next passage may be). */
function lastNamed(text: string, actors: PoseActor[]): PoseActor[] {
  const at = (a: PoseActor): number =>
    Math.max(-1, ...a.keys.filter((k) => k.length > 1).map((k) => [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_'’-])${esc(k)}(?![\\p{L}\\p{N}_-])`, 'giu'))].pop()?.index ?? -1))
  return actors
    .filter((a) => !a.player)
    .map((a) => ({ a, i: at(a) }))
    .filter((x) => x.i >= 0)
    .sort((x, y) => x.i - y.i)
    .map((x) => x.a)
}

/** Every mention of a person, in order: names, "you" / "I" for the player, he / she resolved to who was last named and fits. */
function mentionsIn(text: string, actors: PoseActor[], seed: PoseActor[] = []): Mention[] {
  const raw: { at: number; end: number; actor?: PoseActor; pron?: 'he' | 'she' }[] = []
  for (const a of actors) {
    const keys = [...new Set([...a.keys, ...(a.player ? ['you', 'i'] : [])])].filter((k) => k.length > 1 || k === 'i')
    for (const k of keys) {
      const re = k === 'i' ? /(?<![\p{L}\p{N}'’])I(?![\p{L}\p{N}'’])/gu : new RegExp(`(?<![\\p{L}\\p{N}_'’-])${esc(k)}(?![\\p{L}\\p{N}_-])`, 'giu')
      for (const m of text.matchAll(re)) raw.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, actor: a })
    }
  }
  for (const m of text.matchAll(/(?<![\p{L}])(he|she)(?![\p{L}'’])/giu)) raw.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, pron: m[1].toLowerCase() as 'he' | 'she' })
  raw.sort((a, b) => a.at - b.at || b.end - a.end)
  const out: Mention[] = []
  let lastEnd = -1
  const recent: PoseActor[] = [...seed]
  for (const r of raw) {
    if (r.at < lastEnd) continue
    lastEnd = r.end
    let actor = r.actor
    if (r.pron) {
      // The last person named whom the pronoun fits (someone whose pronoun isn't known fits either).
      actor = [...recent].reverse().find((a) => !a.player && (!a.pronoun || a.pronoun === r.pron))
    }
    // In the sentence so far (not across its start).
    const back = text.slice(Math.max(0, r.at - 60), r.at)
    const before = back.slice(Math.max(back.lastIndexOf('.'), back.lastIndexOf('!'), back.lastIndexOf('?'), back.lastIndexOf('\n')) + 1)
    const after = text.slice(r.end, r.end + 40)
    const possessive = /^['’]s?(?![\p{L}])/u.test(after)
    const startsClause = CLAUSE_START.test(before)
    // A subject: starts its clause, or acts right after being named ("Mira watches Kael jump" — Kael jumps).
    const acts = r.actor?.player && !r.pron ? !NOT_AFTER_YOU.test(after) : r.pron ? true : VERBISH.test(after) || hitsIn(after.slice(0, 24)).some((h) => h.at <= 2)
    const subject = !PREP.test(before) && !possessive && (startsClause || acts)
    if (actor && !r.pron) {
      const i = recent.indexOf(actor)
      if (i >= 0) recent.splice(i, 1)
      recent.push(actor)
    }
    out.push({ at: r.at, end: r.end, actor, subject })
  }
  return out
}

/** Body words after "his" / "her" that put the person in the scene ("her eyes narrow", "his hand on the hilt"). */
const BODY_AFTER = /^\s+(?:[\p{L}-]+\s+)?(?:eyes?|face|hands?|lips|mouth|smile|grin|gaze|hair|fingers?|arms?|shoulders?|head|cheeks?|brow|jaw|chin|voice|breath|back|chest|knees?|legs?|feet|foot|grip|expression|fists?|nose|ears?|neck|hips?|body|frame|cloak|coat|sword|blade|staff|glass|tankard|cup)\b/iu

export interface Referral {
  /** Named, or meant by he / she / him / her. */
  by: 'name' | 'pronoun'
  /** Acts in it (a clause's subject) at least once. */
  subject: boolean
  /** Every mention by name is a possessive ("Kael's sword") — not evidence they are there. */
  possessiveOnly: boolean
}

/**
 * Who a passage's telling refers to (speech and thoughts left out), by actor name (lower case): by name, or by he / she /
 * him / her — and "his" / "her" before a body part — resolved to who was named last and fits (names in `before` count for
 * a pronoun at the passage's start). The player ("you") is left out.
 */
export function referredIn(passage: string, actors: PoseActor[], before?: string): Map<string, Referral> {
  const text = narrationOnly(passage)
  const out = new Map<string, Referral>()
  const raw: { at: number; end: number; actor?: PoseActor; pron?: 'he' | 'she' }[] = []
  for (const a of actors) {
    if (a.player) continue
    for (const k of a.keys.filter((x) => x.length > 1)) {
      for (const m of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_'’-])${esc(k)}(?![\\p{L}\\p{N}_-])`, 'giu'))) raw.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, actor: a })
    }
  }
  for (const m of text.matchAll(/(?<![\p{L}])(he|she|him|her|his)(?![\p{L}'’])/giu)) {
    const w = m[1].toLowerCase()
    const at = m.index ?? 0
    const end = at + m[0].length
    // "his" counts before a body part only ("his letter" may be far away); "her" is an object or a possessive — either.
    if (w === 'his' && !BODY_AFTER.test(text.slice(end, end + 40))) continue
    raw.push({ at, end, pron: w === 'she' || w === 'her' ? 'she' : 'he' })
  }
  raw.sort((a, b) => a.at - b.at || b.end - a.end)
  // Who "she" at the start may be: the people named in the story just before (a few passages back — a scene can go on
  // about someone by pronoun alone for a while).
  const recent: PoseActor[] = before ? lastNamed(narrationOnly(before.slice(-5000)), actors) : []
  let lastEnd = -1
  for (const r of raw) {
    if (r.at < lastEnd) continue
    lastEnd = r.end
    const actor = r.actor ?? [...recent].reverse().find((a) => !a.player && (!a.pronoun || a.pronoun === r.pron))
    if (!actor) continue
    if (r.actor) {
      const i = recent.indexOf(actor)
      if (i >= 0) recent.splice(i, 1)
      recent.push(actor)
    }
    const back = text.slice(Math.max(0, r.at - 60), r.at)
    const clause = back.slice(Math.max(back.lastIndexOf('.'), back.lastIndexOf('!'), back.lastIndexOf('?'), back.lastIndexOf('\n')) + 1)
    const after = text.slice(r.end, r.end + 40)
    const possessive = !!r.actor && /^['’]s?(?![\p{L}])/u.test(after)
    const subject = !PREP.test(clause) && !possessive && (r.pron ? /^(?:he|she)$/i.test(text.slice(r.at, r.end)) : CLAUSE_START.test(clause) || VERBISH.test(after))
    const k = actor.name.toLowerCase()
    const was = out.get(k)
    out.set(k, {
      by: was?.by === 'name' || r.actor ? 'name' : 'pronoun',
      subject: !!was?.subject || subject,
      possessiveOnly: r.actor ? (was ? was.possessiveOnly && possessive : possessive) : (was?.possessiveOnly ?? false)
    })
  }
  return out
}

interface RawHit {
  w: PoseWord
  at: number
  end: number
  text: string
}

/** "a drink", "the fight", "her bent knee", "the running water": a noun or an adjective, not what someone does. */
const DETERMINER = /(?:^|[^\p{L}])(?:a|an|the|his|her|their|your|my|its|this|that|one|another|some|every|no)\s+$/iu

/** Posture hits in a stretch of text, overlaps resolved (the longer phrase wins). */
function hitsIn(text: string, offset = 0): RawHit[] {
  const all: RawHit[] = []
  for (const { w, re } of RES) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) {
      const at = m.index ?? 0
      if (DETERMINER.test(text.slice(Math.max(0, at - 12), at))) continue
      all.push({ w, at: offset + at, end: offset + at + m[0].length, text: m[0] })
    }
  }
  all.sort((a, b) => b.end - b.at - (a.end - a.at))
  const kept: RawHit[] = []
  for (const h of all) if (!kept.some((k) => h.at < k.end && k.at < h.end)) kept.push(h)
  return kept.sort((a, b) => a.at - b.at)
}

/** The passage's words for a hit as a pose: the verb in its -ing form, the rest of its clause (a few words). */
function phraseOf(text: string, h: RawHit, player: boolean): string {
  const words = h.text.trim().split(/\s+/)
  const first = toIng(words[0])
  let rest = words.slice(1).join(' ')
  const tail = text.slice(h.end, h.end + 90)
  const cut = tail.search(CONT_END)
  // A few words of the clause, never ending on "of" / "the" ("leaping from the top of a stack of crates").
  const kept = (cut >= 0 ? tail.slice(0, cut) : tail).trim().split(/\s+/).filter(Boolean).slice(0, 9)
  while (kept.length && /^(?:of|a|an|the|to|from|on|in|at|with|by|into|onto|his|her|their|your|my|its|and|or|over|across)$/i.test(kept[kept.length - 1])) kept.pop()
  const more = kept.join(' ')
  rest = `${rest} ${more}`.trim().replace(/^(?:down|up)\s+(?=(?:on|in|at|by|beside|across|next)\b)/i, '').replace(/^(?:into|onto)\b/i, (m) => (m.toLowerCase() === 'into' ? 'in' : 'on'))
  let phrase = `${first}${rest ? ` ${rest}` : ''}`.replace(/\s+/g, ' ').trim()
  if (player) phrase = phrase.replace(/\byourself\b/gi, 'themselves').replace(/\byour\b/gi, 'their').replace(/\bmyself\b/gi, 'themselves').replace(/\bmy\b/g, 'their')
  // An airborne verb with nothing that says so: make the picture show it.
  if (h.w.key === 'jumping' && !/air|feet off|off the ground/i.test(phrase)) phrase += ', in mid-air'
  return phrase.slice(0, 120)
}

/** Danbooru tags for a hit, with the detail its words give (one knee, on back, against a wall, on a chair). */
function tagsOf(h: RawHit, phrase: string): string[] {
  const t = [...h.w.tags]
  const p = phrase.toLowerCase()
  if (h.w.key === 'kneeling' && /\b(?:one|a)\s+knee\b/.test(p)) t.push('on one knee')
  if (h.w.key === 'lying') {
    if (/\bback\b/.test(p)) t.push('on back')
    else if (/stomach|belly|face[- ]down|prone/.test(p)) t.push('on stomach')
    else if (/\bside\b/.test(p)) t.push('on side')
  }
  if (h.w.key === 'leaning' && /\bwall\b/.test(p)) t.push('against wall')
  if (h.w.key === 'sitting') {
    const seat = /\b(chair|stool|bench|throne|bed|floor|ground|couch|sofa)\b/.exec(p)?.[1]
    if (seat === 'floor' || seat === 'ground') t.push('sitting on floor')
    else if (seat) t.push(seat === 'couch' || seat === 'sofa' ? 'couch' : seat)
  }
  return t
}

const BODY = new Set(
  'hand hands arm arms head face eyes eye chin brow brows eyebrow eyebrows breath breaths shoulder shoulders feet foot knee knees leg legs hair lips lip mouth fist fists finger fingers gaze voice glance look looks step steps seat chance moment moments time courage nerve sigh pause notice aim cover place turn care note lead position stance attention way back side hold closer close deep stand note heart jaw throat neck hip hips waist wrist wrists palm palms thumb toes tongue teeth nose ear ears cheek cheeks forehead'.split(' ')
)
const STOP = /^(?:from|to|into|onto|at|toward|towards|with|and|but|as|while|before|after|over|off|out|up|in|on|of|across|through|behind|under|above|around|against|by|then|that|which|who|for|high|low|closer|aside|away|back|down|tightly|tight|firmly|loosely|carefully|slowly|quickly)$/i
const PRONOUN = /^(?:him|her|them|it|you|me|us|one|something|anything|nothing|everything|someone|anyone|himself|herself|themselves|yourself|myself|this|that|these|those)$/i

/** Not things anyone holds up in a picture ("grabs the door", "takes the stairs"). */
const FIXED = new Set('door doors doorframe stairs staircase wall walls floor ground road path street table counter bar railing window ceiling roof air'.split(' '))
/** "the hilt of his sword" → the sword. */
const PARTS = new Set('hilt handle grip edge corner side top end rim strap hem collar sleeve neck pommel stock barrel'.split(' '))

/** The thing a verb acts on ("draws his sword" → "sword"; "picks up the rusted lantern from the floor" → "rusted lantern"). */
function objectAfter(text: string, at: number, names: string[]): string | undefined {
  const tail = text.slice(at, at + 80).replace(/^\s*(?:up|out|down|away|back|over|on|off|in)\b/i, '')
  const m = /^\s*(?:(?:the|a|an|his|her|their|your|my|its|one|some|both|another|a\s+pair\s+of)\s+)?([\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,3})/iu.exec(tail)
  if (!m) return undefined
  const words: string[] = []
  for (const w of m[1].split(/\s+/)) {
    if (STOP.test(w)) break
    words.push(w)
  }
  while (words.length && /(?:ly)$/i.test(words[words.length - 1])) words.pop()
  if (!words.length) return undefined
  const last = words[words.length - 1].toLowerCase()
  if (PARTS.has(last)) {
    // "the hilt of his sword": the sword.
    const of = /^\s*(?:(?:the|a|an|his|her|their|your|my|its)\s+)?[\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,2}?\s+of\s+(?:the|a|an|his|her|their|your|my|its)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/iu.exec(tail)
    const thing = of?.[1].split(/\s+/).filter((w) => !STOP.test(w))
    return thing?.length && !FIXED.has(thing[thing.length - 1].toLowerCase()) && !BODY.has(thing[thing.length - 1].toLowerCase()) ? thing.join(' ').toLowerCase() : undefined
  }
  const obj = words.join(' ').toLowerCase()
  if (PRONOUN.test(words[0]) || BODY.has(last) || FIXED.has(last) || last.length < 3) return undefined
  // A person ("grabs Kael by the collar") isn't a thing in hand.
  if (names.some((n) => n && obj.includes(n))) return undefined
  return obj
}

const TAKE = /(?<![\p{L}])(?:draws?|drew|unsheath(?:es|ed|ing)?|grabs?|grabbed|grabbing|grips?|gripped|gripping|grasps?|grasped|holds?(?!\s+(?:out|up|on|back|still|tight|firm|(?:his|her|their|your|my)\s+breath))|holding(?!\s+(?:out|up|on|back|still|(?:his|her|their|your|my)\s+breath))|picks?\s+up|picked\s+up|picking\s+up|lifts?|lifted|lifting|takes?\s+(?:up\s+)?(?=(?:the|a|an|his|her|their|your|my)\s)|took\s+(?=(?:the|a|an|his|her|their|your|my)\s)|clutch(?:es|ed|ing)|carr(?:y|ies|ied|ying)|brandish(?:es|ed|ing)|wields?|wielded|wielding|seiz(?:es|ed|ing)|snatch(?:es|ed|ing)|catch(?:es|ing)|caught|pulls?\s+out|pulled\s+out|produc(?:es|ed)|readies|readied|cradl(?:es|ed|ing)|hefts?|hefted|clasps?|clasped|raises?\s+(?=(?:the|a|an|his|her|their|your|my)\s)|raised\s+(?=(?:the|a|an|his|her|their|your|my)\s))(?![\p{L}])/giu
const DROP = /(?<![\p{L}])(?:sheath(?:es|ed|ing)?|drops?|dropped|dropping|puts?\s+(?:down|away)|put\s+(?:down|away)|sets?\s+down|set\s+down|lays?\s+down|laid\s+down|lets?\s+go\s+of|let\s+go\s+of|releas(?:es|ed|ing)|throws?|threw|toss(?:es|ed)|hurl(?:s|ed)|hands?\s+(?:over\s+)?(?:him|her|them|you)?\s*(?=(?:the|a|an|his|her|their|your|my)\s)|handed\s+(?:over\s+)?(?:him|her|them|you)?\s*(?=(?:the|a|an|his|her|their|your|my)\s)|gives?\s+(?:him|her|them|you)\s+(?=(?:the|a|an|his|her|their|your|my)\s)|gave\s+(?:him|her|them|you)\s+(?=(?:the|a|an|his|her|their|your|my)\s)|pockets?|pocketed|stows?|stowed|holsters?|holstered|tucks?\s+away|tucked\s+away)(?![\p{L}])/giu
/** "puts the sword down", "sets the lantern aside". */
const DROP_AFTER = /(?<![\p{L}])(?:puts?|put|sets?|set|lays?|laid|tucks?|tucked)\s+(?:the|a|an|his|her|their|your|my)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,2}?)\s+(?:down|away|aside|back)(?![\p{L}])/giu

const STATE_WORDS =
  /(?<![\p{L}])(?:soaked|drenched|dripping\s+wet|wet|muddy|mud-spattered|bloodied|bloody|bleeding|wounded|injured|bandaged|bruised|burned|burnt|scorched|singed|torn|ragged|tattered|filthy|covered\s+in\s+(?:blood|mud|dust|ash|soot|snow)|shivering|limping|scratched|sweat-soaked)(?![\p{L}])(?:\s+(?:from|on|at|across|to|in)\s+(?:the|a|an|his|her|their|your|my)\s+[\p{L}-]+(?:\s+(?:on|in)\s+(?:the|his|her|their|your|my)\s+[\p{L}-]+)?)?/giu
/** A condition word describes the person only right after "is / looks / stands…", a comma or the clause's start ("wet cobblestones" doesn't). */
const STATE_LEAD = /(?:\b(?:is|are|was|were|looks?|looked|seems?|seemed|stands?|stood|sits?|sat|lies|lay|still|now|already|left|gets?|got|getting|becomes?|became|and)\s+|,\s*|^\s*)$/i
const WEAR = /(?<![\p{L}])(?:puts?|put|pulls?|pulled|slips?|slipped|changes?|changed|shrugs?|shrugged)\s+(?:on|into)\s+(?:a|an|the|her|his|their|your|my)?\s*([\p{L}'’-]+(?:\s+[\p{L}'’-]+){0,3}?)(?=[\s,.;!?]|$)/giu
const UNWEAR = /(?<![\p{L}])(?:takes?|took|pulls?|pulled|shrugs?|shrugged|slips?|slipped|strips?|stripped|peels?|peeled|tears?|tore)\s+off\s+(?:her|his|their|your|my|the)\s+([\p{L}'’-]+(?:\s+[\p{L}'’-]+)?)/giu
const CLEANED = /(?<![\p{L}])(?:dries\s+off|dried\s+off|towels?\s+off|washes|washed|cleans?\s+up|cleaned\s+up|changes?\s+(?:clothes|into)|changed\s+(?:clothes|into)|heals?|healed|bandag(?:es|ed|ing)\s+(?:the|her|his|their|your|my)\s+(?:wound|cut|arm|leg|hand|side))(?![\p{L}])/giu
const GAZE = /(?<![\p{L}])(?:looks?|looked|looking|stares?|stared|staring|glanc(?:es|ed|ing)|gazes?|gazed|gazing|peers?|peered|peering|glares?|glared|glaring|squints?|squinted|squinting)\s+((?:up|down|back|away|over|across|out|around)\b\s*)?(?:(at|toward|towards|into|over|across|through|out\s+of|to|up\s+at|down\s+at)\s+([^,.;!?]{1,40}))?/giu

/** Leaving the place (or the living). */
const EXIT =
  /(?<![\p{L}])(?:leaves|left|departs|departed|exits|exited|disappears|disappeared|vanish(?:es|ed)|dies|died|flees|fled|(?:is|was|has|had)\s+gone|(?:walks?|walked|storms?|stormed|stalks?|stalked|marches|marched|stomps?|stomped|slips?|slipped|hurries|hurried|rushes|rushed|runs|ran|strides?|strode|heads?|headed|steps?|stepped|rides?|rode|drives?|drove|flies|flew|wanders?|wandered|limps?|limped|sweeps?|swept|bolts?|bolted|races?|raced|sprints?|sprinted|sneaks?|snuck)\s+(?:back\s+)?(?:out|off|away)|go(?:es)?\s+(?:out|outside|home|away)|went\s+(?:out|outside|home|away)|(?:is|was)\s+(?:no\s+longer\s+(?:there|here)|nowhere\s+to\s+be\s+(?:seen|found)))(?![\p{L}])/giu

/** Does a person's clause take them out of the place ("storms out of the tavern", "has left", not "her left hand" / "leaves the map on the table")? */
function exitIn(clause: string): boolean {
  for (const m of clause.matchAll(EXIT)) {
    const at = m.index ?? 0
    const before = clause.slice(Math.max(0, at - 16), at)
    const after = clause.slice(at + m[0].length, at + m[0].length + 48)
    if (DETERMINER.test(before)) continue
    if (/^(?:leaves|left)$/i.test(m[0])) {
      if (/(?:^|\s)(?:to|turns?|turned|turning|veers?|veered|is|was|are|were|be|been|being|keeps?|kept|on|at|far)\s+$/i.test(before)) continue
      if (/^\s+(?:hand|arm|side|eye|leg|foot|knee|shoulder|cheek|ear|wing|flank|of|alone|unsaid|untouched|open|behind\s+(?:him|her|them|you|it))\b/i.test(after)) continue
      // "leaves the map on the table": something put down, not a way out.
      if (/^\s+(?:(?:the|a|an|his|her|their|your|my|its|some)\s+[\p{L}'’-]+(?:\s+[\p{L}'’-]+)?|it|them)\s+(?:on|onto|with|for|to|beside|behind|under|by|at|inside|next|there|here)\b/iu.test(after)) continue
    }
    return true
  }
  return false
}

function gazeOf(m: RegExpMatchArray, player: boolean): string {
  const dir = (m[1] ?? '').trim().toLowerCase()
  const what = (m[3] ?? '').trim().replace(/\s{2,}.*$/, '')
  const t = what ? `looking ${dir ? `${dir} ` : ''}${m[2] ? `${m[2].toLowerCase()} ` : ''}${what}` : dir ? `looking ${dir}` : ''
  return (player ? t.replace(/\byour\b/gi, 'their') : t).slice(0, 70)
}

/**
 * Who does what with their body in a passage. Keys of the map are actor names (lower case). `loose` = there were
 * posture words the passage gives to no one we know ("they all rise", "the guard kneels") — the director's reading
 * is then trusted over carried state.
 */
export function poseCues(passage: string, actors: PoseActor[], opts: { before?: string } = {}): { cues: Map<string, PoseCue>; loose: boolean } {
  const text = narrationOnly(passage)
  const cues = new Map<string, PoseCue>()
  const cueOf = (a: PoseActor): PoseCue => {
    const k = a.name.toLowerCase()
    let c = cues.get(k)
    if (!c) cues.set(k, (c = { hits: [], holding: { add: [], remove: [] }, state: { add: [], remove: [] } }))
    return c
  }
  const names = actors.flatMap((a) => a.keys)
  let loose = false
  // Sentence by sentence (offsets into the passage).
  const sentences: { at: number; end: number }[] = []
  for (const m of text.matchAll(/[^.!?…\n]+[.!?…]*/g)) sentences.push({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
  // "She bows" at the start of a passage: whoever the story named last before it.
  const all = mentionsIn(text, actors, opts.before ? lastNamed(narrationOnly(opts.before.slice(-1200)), actors) : [])
  for (const s of sentences) {
    const sentence = text.slice(s.at, s.end)
    if (!sentence.trim()) continue
    const ms = all.filter((m) => m.at >= s.at && m.at < s.end)
    const actorsHere = ms.filter((m) => m.subject && m.actor)
    const hits = hitsIn(sentence, s.at)
    const used = new Set<RawHit>()
    /** "Mira and Kael sit down": people named together share the verb that follows them. */
    let together: PoseActor[] = []
    // Each actor's clause: from their mention to the next actor's, cut at a clause boundary.
    actorsHere.forEach((m, i) => {
      const next = actorsHere[i + 1]?.at ?? s.end
      const span = text.slice(m.end, next)
      if (i + 1 < actorsHere.length && /^\s*(?:,\s*)?(?:and|&|,)\s*$/i.test(span)) {
        together.push(m.actor!)
        return
      }
      const group = [...together, m.actor!]
      together = []
      const cut = span.search(CLAUSE_END)
      const end = m.end + (cut >= 0 ? cut : span.length)
      // "Bending over the map, Mira traces…": a leading participle phrase belongs to the first actor.
      const lead = i === 0 && m.at > s.at && /^\s*(?:[\p{L}]+(?:ing|ed)|bent|seated|perched|hunched|crouched)\b[^,]*,\s*$/iu.test(text.slice(s.at, m.at)) ? s.at : m.end
      const mine = hits.filter((h) => h.at >= lead && h.at < end && !used.has(h))
      for (const h of mine) used.add(h)
      for (const who of group) {
        const cw = cueOf(who)
        for (const h of mine) {
          const phrase = phraseOf(text, h, !!who.player)
          cw.hits.push({ key: h.w.key, layer: h.w.layer, phrase, at: h.at, tags: tagsOf(h, phrase) })
        }
      }
      const c = cueOf(m.actor!)
      const clause = text.slice(m.end, end)
      if (exitIn(clause)) for (const who of group) cueOf(who).exit = true
      // Taking and putting down in the order they happen ("picks up the coin and pockets it").
      const events = [...[...clause.matchAll(TAKE)].map((t) => ({ t, take: true })), ...[...clause.matchAll(DROP)].map((t) => ({ t, take: false }))].sort((a, b) => (a.t.index ?? 0) - (b.t.index ?? 0))
      for (const { t, take } of events) {
        const after = (t.index ?? 0) + t[0].length
        const o = objectAfter(clause, after, names)
        if (o) (take ? c.holding.add : c.holding.remove).push(o)
        else if (!take && /^\s*(?:it|them)\b/i.test(clause.slice(after)) && c.holding.add.length) c.holding.remove.push(c.holding.add.pop()!)
      }
      for (const t of clause.matchAll(DROP_AFTER)) c.holding.remove.push(t[1].toLowerCase())
      const near = text.slice(lead, end)
      for (const t of near.matchAll(STATE_WORDS)) {
        const pre = near.slice(Math.max(0, (t.index ?? 0) - 16), t.index ?? 0)
        if (/\s/.test(t[0].trim()) || STATE_LEAD.test(pre)) c.state.add.push(t[0].replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 60))
      }
      for (const t of clause.matchAll(WEAR)) if (!BODY.has(t[1].toLowerCase().split(/\s+/).pop() ?? '')) c.state.add.push(`wearing ${t[1].toLowerCase()}`)
      for (const t of clause.matchAll(UNWEAR)) {
        c.state.add.push(`without ${m.actor!.player ? 'their' : (m.actor!.pronoun === 'she' ? 'her' : m.actor!.pronoun === 'he' ? 'his' : 'their')} ${t[1].toLowerCase()}`)
        c.state.remove.push(`wearing ${t[1].toLowerCase()}`)
      }
      for (const t of clause.matchAll(CLEANED)) c.state.remove.push(t[0].toLowerCase())
      const g = [...clause.matchAll(GAZE)].pop()
      if (g) c.gaze = gazeOf(g, !!m.actor!.player) || c.gaze
    })
    // Posture words nobody we know was given ("they all sit", "the guard kneels").
    if (hits.some((h) => !used.has(h) && h.w.layer !== 'arms')) loose = true
  }
  for (const c of cues.values()) {
    c.holding.add = dedupe(c.holding.add)
    c.holding.remove = dedupe(c.holding.remove)
    c.state.add = dedupe(c.state.add)
  }
  return { cues, loose }
}

const dedupe = (xs: string[]): string[] => [...new Set(xs.map((x) => x.trim()).filter(Boolean))]

// ─── Postures of a pose ──────────────────────────────────────────────────────

export interface PoseRead {
  /** The latest base or body posture (what the body is doing now). */
  primary?: PoseHit
  lean?: PoseHit
  arms?: PoseHit
}

/** What a passage's hits leave the body in at the end: the last base / movement, a lean or gesture made after it. */
export function finalPose(hits: PoseHit[]): PoseRead {
  let primary = [...hits].reverse().find((h) => h.layer === 'base' || h.layer === 'body')
  // "Leaps from the crates… lands with a thud": the picture is the leap (the landing is where the clip goes).
  if (primary?.key === 'landing') primary = [...hits].reverse().find((h) => h.key === 'jumping' && h.at < primary!.at) ?? primary
  const after = (h: PoseHit | undefined): PoseHit | undefined => (h && (!primary || h.at >= primary.at || primary.layer === 'base') ? h : undefined)
  // A lean or gesture before a movement is over ("leans in, then runs"); before a base it still holds ("leans back, seated").
  const lean = after([...hits].reverse().find((h) => h.layer === 'lean'))
  const arms = after([...hits].reverse().find((h) => h.layer === 'arms'))
  return { primary, lean, arms }
}

const readKeys = (r: PoseRead): string[] => [r.primary?.key, r.lean?.key, r.arms?.key].filter((k): k is string => !!k)

/** Posture keys in any pose text — the director's or a carried one ("bent over the map, mid-jump" → bent, jumping). */
export function postureKeys(text: string | undefined): string[] {
  if (!text?.trim()) return []
  const hits = hitsIn(text).map((h) => ({ key: h.w.key, layer: h.w.layer, phrase: h.text, at: h.at, tags: h.w.tags }))
  return readKeys(finalPose(hits))
}

/** Danbooru tags for posture keys. */
export function postureTags(keys: string[]): string[] {
  return dedupe(keys.flatMap((k) => byKey.get(k)?.tags ?? []))
}

const ALL_POSTURE_TAGS = new Set(WORDS.flatMap((w) => w.tags).concat(['on one knee', 'on back', 'on stomach', 'on side', 'against wall', 'sitting on floor']))

/** A look's tags without postures other than `keep` (a director's "standing" in someone's tags when the passage has them jump). */
export function stripPostureTags(tags: string[] | undefined, keep: string[] | undefined): string[] | undefined {
  if (!tags) return tags
  const out = tags.filter((t) => !ALL_POSTURE_TAGS.has(t) || (keep ?? []).includes(t))
  return out.length ? out : undefined
}

/** "holding sword" for "rusted sword", "holding lantern"… */
export function holdingTags(items: string[] | undefined): string[] {
  return dedupe((items ?? []).map((i) => i.toLowerCase().split(/\s+/).pop() ?? '').filter((n) => n.length > 2).map((n) => `holding ${n}`))
}

function gazeTags(gaze: string | undefined): string[] {
  const raw = gaze ?? ''
  const g = raw.toLowerCase()
  if (!g) return []
  if (/\bdown\b/.test(g)) return ['looking down']
  if (/\bup\b/.test(g)) return ['looking up']
  if (/\baway\b/.test(g)) return ['looking away']
  if (/\bback\b|over (?:his|her|their) shoulder/.test(g)) return ['looking back']
  if (/viewer|camera/.test(g)) return ['looking at viewer']
  // At someone (a name, him / her / each other)…
  if (/\b(?:him|her|them|each other|one another|another)\b/.test(g) || /(?:^|[\s/])\p{Lu}/u.test(raw.replace(/^\s*\p{Lu}/u, ''))) return ['looking at another']
  // …or at something in front of them.
  if (/\b(?:map|table|desk|book|letter|page|scroll|floor|ground|hands?|paper|note|screen|phone)\b/.test(g)) return ['looking down']
  return []
}

/** The parts of a pose that don't contradict its posture ("in mid-air, arms flung up, landing with a thud" → no landing). */
function consistent(pose: string, primary: string | undefined): string {
  if (!primary) return pose
  const parts = pose.split(/,\s*/)
  const kept = parts.filter((p) => {
    const ks = postureKeys(p).filter((k) => layerOf(k) === 'base' || layerOf(k) === 'body')
    return !ks.length || ks.includes(primary) || (primary === 'jumping' && ks.every((k) => k === 'jumping'))
  })
  return kept.length ? kept.join(', ') : pose
}

// ─── Carrying over ───────────────────────────────────────────────────────────

/** A carried pose as it holds now: lasting postures as they were; after a movement, what it left them in (standing after a run). */
export function carriedPose(p: Pick<ScenePerson, 'pose' | 'posture'> | undefined): { pose?: string; posture: string[] } {
  const keys = p?.posture ?? postureKeys(p?.pose)
  if (!keys.length) return { posture: [] }
  const kept = keys.filter(lasting)
  const moved = keys.some((k) => layerOf(k) === 'body')
  const after = keys.map((k) => byKey.get(k)?.after).find((a): a is string => !!a)
  // The pose's lasting parts in its own words ("sitting on the bar stool, leaning back" — not the pointing).
  const parts = (p?.pose ?? '').split(/,\s*/).filter((part) => {
    const ks = postureKeys(part)
    return ks.length > 0 && ks.every(lasting)
  })
  if (!moved && kept.length && parts.length) return { pose: parts.join(', '), posture: kept }
  // After a movement: what it left them in (standing after a run, lying after a fall).
  const posture = dedupe([...(after && !kept.some((k) => layerOf(k) === 'base') ? [after] : []), ...kept.filter((k) => !moved || layerOf(k) === 'base')])
  return { pose: posture.length ? posture.map(visualOf).join(', ') : undefined, posture }
}

/** Same item ("sword" / "his rusted sword")? */
const sameThing = (a: string, b: string): boolean => {
  const x = a.toLowerCase().split(/\s+/).pop()
  const y = b.toLowerCase().split(/\s+/).pop()
  return !!x && x === y
}

/** What happens to a person's pose in a passage that doesn't show them (or before the shot): cues on top of what they had. */
export function applyCue(prev: Pick<ScenePerson, 'pose' | 'posture' | 'holding' | 'state'> | undefined, cue: PoseCue | undefined): Pick<ScenePerson, 'pose' | 'posture' | 'holding' | 'state'> {
  const base = { pose: prev?.pose, posture: prev?.posture, holding: prev?.holding, state: prev?.state }
  if (!cue) return base
  const r = finalPose(cue.hits)
  const read = [r.primary, r.lean, r.arms].filter((h): h is PoseHit => !!h)
  const next = { ...base }
  if (read.length) {
    next.pose = read.map((h) => h.phrase).join(', ')
    next.posture = readKeys(r)
  }
  next.holding = mergeHolding(prev?.holding, [], cue)
  next.state = mergeState(prev?.state, [], cue)
  return next
}

function mergeHolding(carried: string[] | undefined, model: string[] | undefined, cue: PoseCue | undefined): string[] | undefined {
  const removed = cue?.holding.remove ?? []
  const keep = (x: string): boolean => !removed.some((r) => sameThing(r, x))
  const out: string[] = []
  for (const x of [...(cue?.holding.add ?? []), ...(model ?? []), ...(carried ?? [])]) if (keep(x) && !out.some((o) => sameThing(o, x))) out.push(x)
  return out.length ? out.slice(0, 3) : undefined
}

function mergeState(carried: string[] | undefined, model: string[] | undefined, cue: PoseCue | undefined): string[] | undefined {
  const removed = cue?.state.remove ?? []
  const clean = removed.some((r) => /dr(?:y|ies|ied)|towel|wash|change/.test(r))
  const healed = removed.some((r) => /heal|bandag/.test(r))
  const keep = (x: string): boolean => {
    if (removed.includes(x)) return false
    if (clean && /soaked|drenched|wet|muddy|filthy|covered in|bloodied|wearing/.test(x)) return false
    if (healed && /bleeding/.test(x)) return false
    return true
  }
  const out: string[] = []
  for (const x of [...(cue?.state.add ?? []), ...(model ?? []), ...(carried ?? [])]) {
    const t = x.trim()
    if (t && keep(t) && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t)
  }
  return out.length ? out.slice(0, 4) : undefined
}

// ─── Putting it together for a subject ───────────────────────────────────────

export interface PoseSources {
  /** What the director said (already cleaned). */
  model: Pick<ShotPose, 'pose' | 'action' | 'motion' | 'hands' | 'gaze' | 'holding' | 'state' | 'poseTags'>
  /** What the passage itself says this person does. */
  cue?: PoseCue
  /** What they were last shown or told doing, when it still holds here (same place, no jump in time). */
  carried?: Pick<ScenePerson, 'pose' | 'posture' | 'holding' | 'state'>
  /** Posture words the passage gives no one we know: the director may have read them right. */
  loose?: boolean
}

/**
 * A subject's pose: the passage's verbs win over the director's reading (a different base or movement than the text
 * says is replaced with the text's own words); with nothing in the passage the director's pose stands, unless it
 * contradicts a lasting posture the story never changed (then the carried one holds). What they hold and their
 * condition carry over until the passage changes them.
 */
export function reconcilePose(src: PoseSources): ShotPose {
  const { model, cue } = src
  const carried = src.carried ? carriedPose(src.carried) : { posture: [] as string[] }
  const text: PoseRead = cue ? finalPose(cue.hits) : {}
  const modelKeys = postureKeys(model.pose)
  const modelPrimary = modelKeys.find((k) => layerOf(k) === 'base' || layerOf(k) === 'body')
  const modelLean = modelKeys.find((k) => layerOf(k) === 'lean')
  const carriedBase = carried.posture.find((k) => layerOf(k) === 'base')
  let pose = model.pose
  let posture = modelKeys
  // The director's words agree with the passage's only when they say much of the same ("bent forward over the table" for
  // "bends forward over the table" — not "standing on the stool" for "jumps to her feet").
  const sameWords = (h: PoseHit | undefined): boolean => {
    if (!h || !pose) return true
    const w = h.phrase.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []
    const p = pose.toLowerCase()
    return !w.length || w.filter((x) => p.includes(x) || p.includes(x.replace(/ing$/, ''))).length >= Math.ceil(w.length / 2)
  }
  if (text.primary || text.lean || text.arms) {
    if (!pose || (text.primary && (text.primary.key !== modelPrimary || !sameWords(text.primary)))) {
      // The passage's own words. With no base in them, the body stays as it was (carried) — "leans forward" while seated.
      const hits = [text.primary, text.lean, text.arms].filter((h): h is PoseHit => !!h)
      const keep = !text.primary && carriedBase && carried.pose ? carried.pose.split(/,\s*/).filter((p) => postureKeys(p).some((k) => layerOf(k) === 'base')) : []
      pose = [...keep, ...hits.map((h) => h.phrase)].join(', ')
      posture = dedupe([...(keep.length && carriedBase ? [carriedBase] : []), ...readKeys(text)])
    } else {
      // The director agrees on the body: keep its (richer) words, and add what the passage says that it left out.
      const add: PoseHit[] = []
      if (text.lean && text.lean.key !== modelLean) {
        if (modelLean) pose = [text.primary?.phrase ?? (modelPrimary ? visualOf(modelPrimary) : undefined), text.lean.phrase].filter(Boolean).join(', ')
        else add.push(text.lean)
      }
      if (text.arms && !modelKeys.includes(text.arms.key)) add.push(text.arms)
      pose = [pose, ...add.map((h) => h.phrase)].filter(Boolean).join(', ')
      posture = dedupe([text.primary?.key ?? modelPrimary, text.lean?.key ?? modelLean, text.arms?.key ?? modelKeys.find((k) => layerOf(k) === 'arms')].filter((k): k is string => !!k))
    }
  } else if (carried.pose) {
    // The passage doesn't move them: a lasting posture holds, unless the director read a change the text gives no one we know.
    const contradicts = !!carriedBase && !!modelPrimary && modelPrimary !== carriedBase
    if (!pose || (contradicts && !src.loose)) {
      pose = carried.pose
      posture = carried.posture
    }
  }
  // Nothing says how their body rests now ("studies the map"): as it was — seated stays seated.
  if (pose && carriedBase && carried.pose && !posture.some((k) => layerOf(k) === 'base' || layerOf(k) === 'body')) {
    const keep = carried.pose.split(/,\s*/).filter((p) => postureKeys(p).some((k) => layerOf(k) === 'base'))
    if (keep.length) {
      pose = `${keep.join(', ')}, ${pose}`
      posture = dedupe([carriedBase, ...posture])
    }
  }
  // A phrase that says two postures ("in mid-air … landing with a thud") keeps the one the picture shows.
  const primary = posture.find((k) => layerOf(k) === 'base' || layerOf(k) === 'body')
  if (pose) pose = consistent(pose, primary)
  // An action that says another posture ("landing with a thud" for someone in mid-air) would undo the pose.
  const actionKeys = postureKeys(model.action).filter((k) => layerOf(k) === 'base' || layerOf(k) === 'body')
  const action = actionKeys.length && primary && !actionKeys.includes(primary) ? undefined : model.action
  const holding = mergeHolding(src.carried?.holding, model.holding, cue)
  const state = mergeState(src.carried?.state, model.state, cue)
  const gaze = model.gaze ?? cue?.gaze
  // Motion over a clip: the director's, else the passage's own sequence of moves.
  const motion = model.motion ?? (cue && cue.hits.length > 1 ? cue.hits.map((h) => h.phrase).join(', then ') : undefined)
  // Tags: the posture's, what's in hand, where they look; the director's own pose tags unless they name another posture.
  const own = postureTags(posture)
  const textTags = [text.primary, text.lean, text.arms].filter((h): h is PoseHit => !!h && posture.includes(h.key)).flatMap((h) => h.tags)
  const theirs = (model.poseTags ?? []).filter((t) => !ALL_POSTURE_TAGS.has(t) || own.includes(t) || textTags.includes(t))
  const poseTags = dedupe([...textTags, ...own, ...theirs, ...holdingTags(holding), ...gazeTags(gaze)]).slice(0, 10)
  return {
    pose: pose?.slice(0, 160),
    posture: posture.length ? posture : undefined,
    action,
    motion: motion?.slice(0, 200),
    hands: model.hands,
    gaze,
    holding,
    state,
    poseTags: poseTags.length ? poseTags : undefined
  }
}

// ─── Time and change ─────────────────────────────────────────────────────────

const JUMP =
  /\b(?:the\s+next\s+(?:morning|day|night|evening|afternoon|week|dawn)|next\s+(?:morning|day)|(?:hours|days|weeks|months|years|an\s+hour|a\s+day|a\s+week|some\s+time|a\s+while)\s+later|later\s+that\s+(?:day|night|evening|morning|afternoon)|the\s+following\s+(?:morning|day|night|evening)|by\s+(?:morning|nightfall|dawn|dusk|noon)|(?:when|as)\s+(?:you|they|he|she|we)\s+(?:wake|woke|awake|awoke))\b/i

/** Has the story jumped ahead in time (so postures and things in hand from before don't hold)? */
export function timeJump(passage: string): boolean {
  return JUMP.test(narrationOnly(passage))
}

/**
 * How much the people of a continuing shot moved since the previous one: 'none', 'some' (a lean, a gesture, someone
 * new) or 'big' (a different base or a movement) — how freely image to image may repaint the previous still.
 */
export function poseShift(prev: Pick<import('@shared/types').StoryShot, 'subjects'> | undefined, next: Pick<import('@shared/types').StoryShot, 'subjects'>): 'none' | 'some' | 'big' {
  if (!prev) return 'some'
  let shift: 'none' | 'some' | 'big' = 'none'
  const keysOf = (s: ShotSubject): string[] => s.posture ?? postureKeys(s.pose)
  for (const s of next.subjects) {
    const p = prev.subjects.find((x) => x.name === s.name)
    if (!p) {
      shift = 'some'
      continue
    }
    const a = keysOf(p)
    const b = keysOf(s)
    const primary = (ks: string[]): string | undefined => ks.find((k) => layerOf(k) === 'base' || layerOf(k) === 'body')
    const pa = primary(a)
    const pb = primary(b)
    if ((pa || pb) && pa !== pb && !(pa === 'standing' && !pb) && !(pb === 'standing' && !pa)) return 'big'
    if (b.some((k) => layerOf(k) === 'body')) return 'big'
    if (a.join() !== b.join() || (s.holding ?? []).join() !== (p.holding ?? []).join()) shift = 'some'
  }
  if (prev.subjects.some((p) => !next.subjects.some((s) => s.name === p.name))) shift = shift === 'none' ? 'some' : shift
  return shift
}

/** Is the pose static enough for a still that starts from someone's reference picture (standing, sitting at most)? */
export function quietPose(s: Pick<ShotSubject, 'pose' | 'posture'>): boolean {
  const keys = s.posture ?? postureKeys(s.pose)
  return keys.every((k) => k === 'standing' || k === 'sitting' || layerOf(k) === 'arms')
}
