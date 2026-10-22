// Inside or outside. What a place is — a room (interior), somewhere in the open (exterior), or a building that has both
// an outside and an inside — and where a passage puts the camera: "you step inside", "you push into the bakery",
// "out into the rain", "you leave the tavern". Pure: the scene director (`director.ts`) and location sheets read it, and
// the stills keep an interior shot from ever taking an outdoor picture as its place (or the other way round).
import type { PlaceSetting, SceneSetting } from '@shared/types'

const words = (list: string): string[] => list.trim().split(/\s*,\s*/)

/** Rooms and other enclosed spaces (inside whatever building they're in). */
const ROOM_WORDS = words(`
  throne room, common room, great hall, mess hall, banquet hall, engine room, control room, war room, living room, dining room,
  waiting room, locker room, back room, storage room, conference room, meeting room, server room, operating room,
  interrogation room, guest room, spare room, sitting room, drawing room, reading room, train car, subway car, wine cellar,
  room, rooms, bedroom, bedchamber, bathroom, restroom, washroom, kitchen, kitchenette, parlor, parlour, office,
  lounge, lobby, foyer, hallway, hall, corridor, corridors, chamber, chambers, cellar, basement, attic, pantry, closet,
  dungeon, cell, vault, crypt, tomb, ballroom, classroom, dormitory, dorm, infirmary, laboratory, lab, taproom, cockpit,
  elevator, stairwell, staircase, suite, quarters, den, nursery, sanctum, cave, cavern, caverns, grotto, tunnel, tunnels,
  mines, sewer, sewers, bunker, garage, studio, apartment, penthouse, booth, compartment, galley, brig, cubicle,
  archive, archives, armory, armoury, storeroom, interior, ward, sauna, gym, auditorium, chapel, cabin
`)
/** Out in the open. */
const OPEN_WORDS = words(`
  parking lot, rooftop garden, town square, city square, market square, open air, open sky,
  street, streets, road, roads, alley, alleyway, alleys, avenue, boulevard, square, plaza, courtyard, garden, gardens, park,
  forest, woods, jungle, field, fields, meadow, meadows, beach, shore, shoreline, coast, seaside, sea, ocean, lake, lakeside,
  river, riverbank, riverside, stream, creek, waterfall, mountain, mountains, mountainside, hill, hills, hillside, valley,
  desert, dunes, canyon, cliff, cliffs, rooftop, rooftops, roof, dock, docks, harbor, harbour, pier, wharf, quay, marina,
  bridge, village, town, city, crossroads, highway, freeway, yard, backyard, porch, balcony, terrace, patio, deck,
  battlefield, graveyard, cemetery, ruins, wasteland, wastes, swamp, marsh, bog, island, glade, clearing, trail, path,
  camp, campsite, orchard, vineyard, pasture, prairie, plains, tundra, glacier, volcano, crater, outskirts, skyline,
  market, marketplace, bazaar, fairground, wilderness, grove, gate, gates, cliffside, waterfront,
  boardwalk, promenade, riverfront, sidewalk, pavement
`)
/** Buildings and vehicles: seen from outside, or from in their main room. */
const BUILDING_WORDS = words(`
  pawn shop, town hall, city hall, guild hall, guildhall, police station, train station, space station, fire station,
  gas station, apartment building, office building, tower block, coffee shop, tea house, book shop, bookshop, bookstore,
  inn, tavern, bar, pub, saloon, house, home, cottage, hut, shack, manor, mansion, estate, castle, palace, fortress, fort,
  citadel, tower, temple, church, cathedral, shrine, monastery, abbey, mosque, synagogue, school, academy, university,
  college, hospital, clinic, station, shop, store, bakery, pawn, pawnshop, boutique, restaurant, café, cafe, diner, bistro,
  teahouse, club, nightclub, casino, theater, theatre, cinema, museum, gallery, library, bank, hotel, motel, hostel,
  prison, jail, asylum, warehouse, factory, mill, barn, stable, stables, workshop, forge, smithy, headquarters, embassy,
  skyscraper, lighthouse, observatory, arena, stadium, colosseum, mall, supermarket, ship, boat, yacht, submarine, train,
  bus, car, truck, van, carriage, wagon, spaceship, starship, airship, plane, aircraft, tent, pavilion, greenhouse,
  brewery, distillery, brothel, salon, lodge, chalet, villa, bungalow, farmhouse
`)

const ESC = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Longest phrases first, so "throne room" beats "room" and "town hall" beats "hall". */
const LEXICON: { w: string; kind: PlaceSetting }[] = [
  ...ROOM_WORDS.map((w) => ({ w, kind: 'interior' as const })),
  ...OPEN_WORDS.map((w) => ({ w, kind: 'exterior' as const })),
  ...BUILDING_WORDS.map((w) => ({ w, kind: 'both' as const }))
].sort((a, b) => b.w.length - a.w.length)
const LEX_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${LEXICON.map((x) => ESC(x.w)).join('|')})(?![\\p{L}\\p{N}])`, 'giu')
const kindOf = (w: string): PlaceSetting | undefined => LEXICON.find((x) => x.w === w.toLowerCase())?.kind

/** The place words in a phrase, in order: [{ word, kind, at }]. */
function placeWords(text: string): { word: string; kind: PlaceSetting; at: number }[] {
  const out: { word: string; kind: PlaceSetting; at: number }[] = []
  for (const m of text.matchAll(LEX_RE)) {
    const kind = kindOf(m[0])
    if (kind) out.push({ word: m[0].toLowerCase(), kind, at: m.index ?? 0 })
  }
  return out
}

/** "Lou's Pawn on Dock Street" → "Lou's Pawn": a place's own head, before where it is. */
function headOf(name: string): string {
  return name.split(/\s+(?:on|in|at|by|near|off|along|beside|behind|under|over|of the|across from|outside|overlooking)\s+/i)[0] ?? name
}

/**
 * What a place is, from its name (its head first: "the inn's common room" is a room, "Lou's Pawn on Dock Street" a
 * building), else the start of its description. A ship's bridge is a room; "town hall" a building, "the hall" a room.
 */
export function placeSetting(name: string, description = ''): PlaceSetting | undefined {
  const fromName = (t: string): PlaceSetting | undefined => {
    if (/\b(?:ship|starship|spaceship|vessel)['’]?s?\s+bridge\b|\bbridge\s+of\s+the\s+(?:ship|starship|vessel)\b/i.test(t)) return 'interior'
    const ws = placeWords(t)
    return ws.length ? ws[ws.length - 1].kind : undefined
  }
  const head = fromName(headOf(name)) ?? fromName(name)
  if (head) return head
  // The description's opening words: "A cramped room above…", "A tavern on the river…".
  const lead = description.split(/(?<=[.!?])\s+/)[0]?.slice(0, 160) ?? ''
  return placeWords(lead)[0]?.kind
}

/** The side a place's kind fixes on its own (a room is inside, a street outside); a building can be either. */
export function fixedSide(kind: PlaceSetting | undefined): SceneSetting | undefined {
  return kind === 'interior' || kind === 'exterior' ? kind : undefined
}

// ─── Where a passage puts the camera ────────────────────────────────────────

/** Speech, thoughts and markup blanked out (same length). */
function telling(passage: string): string {
  return passage
    .replace(/["“][^"“”\n]*["”]/g, (m) => ' '.repeat(m.length))
    .replace(/(?<![*_\w])[*_][^*_\n]+[*_](?![*_\w])/g, (m) => ' '.repeat(m.length))
}

const MOVE =
  '(?:step|steps|stepped|stepping|walk|walks|walked|walking|go|goes|went|going|head|heads|headed|heading|come|comes|came|coming|hurry|hurries|hurried|slip|slips|slipped|duck|ducks|ducked|move|moves|moved|retreat|retreats|retreated|usher|ushers|ushered|lead|leads|led|bring|brings|brought|pull|pulls|pulled|drag|drags|dragged|get|gets|got|run|runs|ran|rush|rushes|rushed|burst|bursts|stumble|stumbles|stumbled|spill|spills|spilled|stride|strides|strode|wander|wanders|wandered|sneak|sneaks|snuck|creep|creeps|crept|limp|limps|limped|climb|climbs|climbed|clamber|clambers|clambered|push|pushes|pushed|shoulder|shoulders|shouldered|squeeze|squeezes|squeezed|edge|edges|edged|march|marches|marched|storm|storms|stormed|dash|dashes|dashed|race|races|raced|follow|follows|followed|lure|lures|lured|carry|carries|carried|haul|hauls|hauled|escort|escorts|escorted|return|returns|returned|venture|ventures|ventured|emerge|emerges|emerged|make\\s+(?:your|his|her|their|our|my)\\s+way|makes\\s+(?:your|his|her|their)\\s+way|made\\s+(?:your|his|her|their|our|my)\\s+way)'
/** Whom the verb moves, between it and where they go ("leads you into", "follows Mira out"). */
const WHOM = "(?:\\s+(you|me|us|him|her|them|[\\p{Lu}][\\p{L}'’-]+))?"
const DET = "(?:the|a|an|his|her|their|your|my|our|its|this|that|[\\p{Lu}][\\p{L}'’-]*['’]s)"
/** A determiner, then up to four words ("the cramped back room", "Mira's little bakery and orders"): `placeIn` finds the place in them. */
const NP = `${DET}\\s+((?:[\\p{L}'’-]+\\s+){0,3}[\\p{L}'’-]+)`

export interface SettingCue {
  setting: SceneSetting
  at: number
  /** The place the passage goes into or out to, when it names one ("bakery", "street"). */
  place?: string
  /** The kind of that place. */
  kind?: PlaceSetting
  /** Out of that building: the camera is just outside it. */
  leaving?: boolean
}

/** The place word a noun phrase is about, and the phrase cut after it ("bakery near the docks" → "bakery"). */
function placeIn(np: string): { place: string; kind: PlaceSetting } | undefined {
  const ws = placeWords(np)
  if (!ws.length) return undefined
  // The head noun: the first place word (later ones say where it is: "the bakery by the docks").
  const w = ws[0]
  return { place: np.slice(0, w.at + w.word.length).trim(), kind: w.kind }
}

/** Things one goes into that aren't places ("into her bag", "inside the box", "out of time"). */
const NOT_PLACE =
  /^(?:[\p{L}'’-]+\s+){0,2}?(?:bag|pocket|pockets|box|chest|drawer|cup|mug|glass|bottle|purse|satchel|pack|backpack|jar|crate|barrel|coat|jacket|cloak|sleeve|hands?|arms|eyes|mind|thoughts|water|pool|fire|flames|light|shadows?|silence|fight|fray|conversation|story|book|letter|envelope|sheath|scabbard|holster|blanket|covers|bed|sheets|mirror|screen|time|breath|patience|sight|reach|line|luck|ammo|options|embrace|grip|hold|view|focus)(?![\p{L}])/iu

/** Weather and light one steps out into ("out into the rain"): outdoors. */
const OPEN_AIR = /^(?:rain|night|cold|storm|snow|wind|sun(?:light|shine)?|daylight|dark(?:ness)?|dusk|dawn|morning|afternoon|evening|open(?:\s+air)?|fresh\s+air|heat|fog|mist|drizzle|downpour|moonlight|starlight|twilight|chill|frost|blizzard|sleet|wild)\b/i

const escKey = (k: string): string => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Does the movement at `at` move the camera — the player ("you", "we", "I"), whoever the camera follows (`self`: the
 * protagonist's names), someone leading "you" along, or a move with no one else as its subject ("Stepping inside, …")?
 * "Kael storms out" leaves the camera where it is.
 */
function movesCamera(t: string, at: number, whom: string | undefined, self: string[]): boolean {
  if (whom && /^(?:you|me|us)$/i.test(whom)) return true
  const back = t.slice(Math.max(0, at - 90), at)
  const clause = back.slice(Math.max(back.lastIndexOf('.'), back.lastIndexOf('!'), back.lastIndexOf('?'), back.lastIndexOf(';'), back.lastIndexOf('\n')) + 1)
  // The subject: what's left of the clause after the last joining word ("Mira smiles as you…" → "you"); after "and"
  // only when it starts a new clause ("You smile and Kael storms out" → "Kael"), not in "You and Mira head out".
  let subj = (clause.split(/\b(?:then|before|after|as|while|when|until)\b/i).pop() ?? clause).trim()
  const joined = /^(.*)\band\s+(\S+)$/i.exec(subj)
  if (joined && !/^(?:you|we|i|[\p{Lu}][\p{L}'’-]*)$/u.test(joined[1].trim().split(/\s+/).pop() ?? '')) subj = joined[2]
  if (/\b(?:you|we|i|us|together|both|everyone|all of (?:you|us)|the (?:two|three|four) of (?:you|us)|the group|the party)\b/i.test(subj)) return true
  if (self.some((k) => k.length > 1 && new RegExp(`(?<![\\p{L}])${escKey(k)}(?![\\p{L}])`, 'iu').test(subj))) return true
  // Someone else as the subject ("Kael", "she", "the guard"): their way, not the camera's.
  if (/\b(?:he|she|they|it|him|her|them)\b/i.test(subj)) return false
  if (/^(?:the|a|an|his|her|their|your|my)\s+[\p{L}'’-]+$/iu.test(subj)) return false
  if (/[\p{Lu}][\p{L}'’-]+/u.test(subj.replace(/^(?:then|now|finally|slowly|quickly|together|stepping|walking|heading|ducking|moving|shivering|laughing|smiling)\b[^,]*,?\s*/i, ''))) return false
  return true
}

/**
 * Where the passage's telling (speech left out) leaves the camera: the last decisive move of the player or whoever the
 * camera follows (`self`) — in ("steps inside", "pushes into the bakery", "enters the tavern", "back indoors") or out
 * ("steps outside", "out into the rain", "leaves the inn"). Undefined when it doesn't say; "looks outside", "inside her
 * bag" and "Kael storms out" say nothing about where the camera is.
 */
export function settingCue(passage: string, self: string[] = []): SettingCue | undefined {
  const t = telling(passage)
  const keys = self.map((k) => k.toLowerCase())
  const cues: SettingCue[] = []
  const push = (c: SettingCue, whom?: string): void => {
    if (movesCamera(t, c.at, whom, keys)) cues.push(c)
  }
  const re = (src: string): RegExp => new RegExp(src, 'giu')
  // "steps inside", "back indoors", "steps inside the bakery".
  for (const m of t.matchAll(re(`\\b${MOVE}${WHOM}\\s+(?:back\\s+)?(?:inside|indoors)(?:\\s+${NP})?`))) {
    const np = m[2]
    const named = np && !NOT_PLACE.test(np) ? placeIn(np) : undefined
    push({ setting: 'interior', at: m.index ?? 0, ...(named && named.kind !== 'exterior' ? named : {}) }, m[1])
  }
  // "comes in.", "steps in out of the rain".
  for (const m of t.matchAll(re(`\\b${MOVE}${WHOM}\\s+(?:back\\s+)?in(?=\\s*(?:[,.;!?—–]|$|\\s+(?:and|after|behind|with|from|out\\s+of\\s+the\\s+(?:rain|cold|storm|snow|wind))\\b))`))) {
    push({ setting: 'interior', at: m.index ?? 0 }, m[1])
  }
  // "into the bakery" (inside), "into the forest" / "out into the rain" (outdoors), "to the kitchen", "onto the balcony".
  for (const m of t.matchAll(re(`\\b${MOVE}${WHOM}\\s+(?:back\\s+)?(?:(out)\\s+)?(into|onto|to|towards?|across)\\s+(?:${NP}|((?:rain|night|cold|storm|snow|wind|sunlight|sunshine|daylight|darkness|dusk|dawn|fresh\\s+air|open\\s+air|heat|fog|mist|drizzle|moonlight|starlight|twilight|chill)\\b))`))) {
    const whom = m[1]
    const out = !!m[2]
    const prep = m[3].toLowerCase()
    const np = m[4] ?? m[5] ?? ''
    if (NOT_PLACE.test(np)) continue
    if (OPEN_AIR.test(np)) {
      push({ setting: 'exterior', at: m.index ?? 0 }, whom)
      continue
    }
    const named = placeIn(np)
    if (!named) {
      if (out) push({ setting: 'exterior', at: m.index ?? 0 }, whom)
      continue
    }
    if (named.kind === 'exterior') push({ setting: 'exterior', at: m.index ?? 0, ...named }, whom)
    else if (named.kind === 'interior' && prep !== 'across') push({ setting: 'interior', at: m.index ?? 0, ...named }, whom)
    // A building: into it is inside; to / towards it may stop at its door.
    else if (named.kind === 'both' && prep === 'into') push({ setting: 'interior', at: m.index ?? 0, ...named }, whom)
  }
  // "you enter the tavern", "enter the forest".
  for (const m of t.matchAll(re(`\\b(?:enter|enters|entered|entering)\\s+${NP}`))) {
    const named = placeIn(m[1] ?? '')
    if (named) push({ setting: named.kind === 'exterior' ? 'exterior' : 'interior', at: m.index ?? 0, ...named })
  }
  // "inside the bakery", "within the castle walls" (not "inside her bag") — where someone already is.
  for (const m of t.matchAll(re(`\\b(?:inside|within)\\s+${NP}`))) {
    const np = m[1] ?? ''
    if (NOT_PLACE.test(np)) continue
    const named = placeIn(np)
    if (named && named.kind !== 'exterior') push({ setting: 'interior', at: m.index ?? 0, ...named })
  }
  // Going out: "steps outside", "heads outdoors" (not "waits outside the door").
  for (const m of t.matchAll(re(`\\b${MOVE}${WHOM}\\s+(?:back\\s+)?(?:outside|outdoors)(?!\\s+(?:the\\s+)?(?:door|window|room|office|cell|chamber|hall|tent)\\b)`))) {
    push({ setting: 'exterior', at: m.index ?? 0 }, m[1])
  }
  // "steps out.", "heads out under the stars", "out of the tavern" (out of a room is still inside; "out of time" is nowhere).
  for (const m of t.matchAll(re(`\\b${MOVE}${WHOM}\\s+(?:back\\s+)?out(?:\\s+of\\s+${NP}|(?=\\s*(?:[,.;!?—–]|$|\\s+(?:and|under|beneath|through)\\b)))`))) {
    const np = m[2]
    if (np) {
      if (NOT_PLACE.test(np)) continue
      const named = placeIn(np)
      if (named?.kind !== 'both') continue
      push({ setting: 'exterior', at: m.index ?? 0, ...named, leaving: true }, m[1])
    } else push({ setting: 'exterior', at: m.index ?? 0 }, m[1])
  }
  // "you leave the inn", "exits the shop": out of a building (leaving a room says nothing about outside).
  for (const m of t.matchAll(re(`\\b(?:leave|leaves|left|leaving|exit|exits|exited|exiting)\\s+${NP}`))) {
    const named = placeIn(m[1] ?? '')
    if (named?.kind === 'both') push({ setting: 'exterior', at: m.index ?? 0, ...named, leaving: true })
  }
  // "under the open sky", "in the open air".
  for (const m of t.matchAll(/\b(?:under\s+the\s+open\s+sky|in\s+the\s+open\s+air|out\s+in\s+the\s+open)\b/giu)) cues.push({ setting: 'exterior', at: m.index ?? 0 })
  cues.sort((a, b) => a.at - b.at)
  return cues[cues.length - 1]
}

/** Is `name` a building's main room ("the taproom", "the common room", "the lobby") — the inside of it, not another room? */
export function mainRoom(name: string): boolean {
  const k = name.toLowerCase().replace(/^(?:the|a|an|his|her|their|your|my|our)\s+/, '').trim()
  return /^(?:common room|taproom|main room|front room|lobby|foyer|great hall|main hall|hall|dining room|lounge|bar room|barroom|shop floor|interior|inside)$/.test(k)
}

/** Is `name` a bare room word ("the room", "the hallway") — somewhere inside whatever building the scene is in? */
export function bareRoom(name: string): boolean {
  const k = name.toLowerCase().replace(/^(?:the|a|an|his|her|their|your|my|our)\s+/, '').trim()
  return /^(?:room|back room|hall|hallway|corridor|kitchen|cellar|basement|attic|office|lounge|lobby|foyer|parlou?r|bedroom|bathroom|chamber|stairwell|staircase|common room|taproom|main room|front room|other room|next room)$/.test(k)
}

/**
 * Is `name` a bare open-air word for what lies right outside a building ("the street", "the porch", "the balcony") —
 * the outside of whatever building the scene is at, not somewhere new?
 */
export function justOutside(name: string): boolean {
  const k = name.toLowerCase().replace(/^(?:the|a|an|his|her|their|your|my|our)\s+/, '').trim()
  return /^(?:street|streets|road|alley|alleyway|sidewalk|pavement|yard|front yard|backyard|porch|courtyard|square|plaza|steps|gate|gates|balcony|terrace|patio|deck|roof|rooftop|garden)$/.test(k)
}

/** "Interior, inside the Gilded Stag" / "Exterior, outdoors at Lantern Row": the setting leading a prompt. */
export function settingLead(setting: SceneSetting | undefined, place: string): string | undefined {
  if (!setting) return undefined
  const p = place.trim()
  return setting === 'interior' ? `Interior, inside ${p}` : `Exterior, outdoors at ${p}`
}

/** Danbooru tags for the side (tag models know them well). */
export const settingTags = (setting: SceneSetting | undefined): string[] => (setting === 'interior' ? ['indoors'] : setting === 'exterior' ? ['outdoors'] : [])

/** What a picture of the other side mustn't show (for models that take a negative prompt). */
export const settingNegative = (setting: SceneSetting | undefined): string | undefined => (setting === 'interior' ? 'outdoors, sky, street, open air' : undefined)
