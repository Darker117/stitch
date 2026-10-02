// Tavern cards ⇄ Stitch. Every field lands where the story engine really uses it:
//   description (+ personality, scenario) → Plot Essentials (always in the context); for a character → "Personality
//   & backstory" (+ an Appearance line found in it); first message + alternate greetings → the opening (one chosen,
//   or all of them as a multiple-choice start); example dialogue → an always-on story card "How X talks"; system prompt
//   → AI Instructions (`{{original}}` = Stitch's own instructions); post-history instructions (+ a depth prompt) →
//   Author's Note (sent right before the AI writes); creator notes → the description people read; character book
//   entries → story cards with their keys, secondary keys, enabled, order, constant (`StoryCard.lore`); tags, creator.
// `{{char}}` is resolved here; `{{user}}` stays and becomes the player's name when the adventure starts / in context.
// The original card rides along (`ChubLink`) so export / upload write back exactly what wasn't edited in Stitch.
import { nanoid } from 'nanoid'
import type { Adventure, AdventureSettings, Character, ID, PlotComponents, Scenario, StoryAction, StoryCard, StoryCardType } from '@shared/types'
import { isNsfwTagName, type CharacterBook, type CharacterBookEntry, type ChubItem, type ChubLink, type StoryCardLore, type StoryPreset, type TavernCard, type TavernCardData } from '@shared/chub'
import { fillChar, fillUser, presetSettings } from '@shared/tavern'
import { getSettings } from '../../settings'
import { db } from '../../store'
import { saveBytes } from '../assets'
import { cardData, normalizeCard, stripCardPng, type ChatLine, type ParsedPreset } from './cards'
import { markdownText } from './text'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const now = (): number => Date.now()

/** Tags about the upload, not the story (left out of Stitch tags; the card keeps them). */
const META_TAGS = /^(tavern|root|oai|cai|gpt-?4|claude|chub|venus|mars|mercury|v2 alternate greetings|sfw|english)$/i
/** Mirrors stories/engine/defaults.ts LIMITS (soft limits the editors show). */
const LIMITS = { tags: 10, entry: 1000, title: 70 }

// ─── Small text helpers ──────────────────────────────────────────────────────

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return end > max * 0.6 ? cut.slice(0, end + 1) : `${cut.replace(/\s+\S*$/, '')}…`
}

function storyTags(tags: string[]): string[] {
  const out: string[] = []
  for (const t of tags) {
    const s = t.trim()
    if (!s || META_TAGS.test(s) || out.some((x) => x.toLowerCase() === s.toLowerCase())) continue
    out.push(s)
  }
  return out.slice(0, LIMITS.tags)
}

/** The name `{{char}}` stands for (V3 nickname first, as the V3 spec says). */
export function charName(d: TavernCardData): string {
  return (d.nickname?.trim() || d.name.trim() || 'Character').trim()
}

function withMacros(text: string, name: string): string {
  return fillChar(text ?? '', name).replace(/\r\n/g, '\n').trim()
}

/** Tavern example dialogue (`<START>` blocks) as a readable block. */
function examplesText(mes: string, name: string): string {
  return withMacros(mes, name)
    .split(/^\s*<START>\s*$/gim)
    .map((b) => b.trim())
    .filter(Boolean)
    .join('\n\n---\n\n')
}

function examplesBack(text: string): string {
  const blocks = text
    .split(/\n\s*---\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
  return blocks.map((b) => `<START>\n${b}`).join('\n')
}

// ─── Appearance ──────────────────────────────────────────────────────────────

/** Their look, if the description says it in a way we can find (Appearance: / W++ / PList / [Appearance …]). */
export function findAppearance(desc: string): string {
  const text = desc.replace(/\r\n/g, '\n')
  const labels = '(?:appearance|looks?|physical(?: description| appearance| features)?|body|features|outfit|clothing|attire|hair|eyes|height|build)'
  const parts: string[] = []
  // "Appearance: …" lines (and the lines that belong to them).
  for (const m of text.matchAll(new RegExp(`^[\\s*\\-•]*(?:\\*\\*)?${labels}(?:\\*\\*)?\\s*[:=]\\s*(.+)$`, 'gim'))) parts.push(m[1].trim())
  // W++: Appearance("a" + "b")
  for (const m of text.matchAll(new RegExp(`${labels}\\s*\\(([^)]{3,800})\\)`, 'gi'))) parts.push(m[1].replace(/"\s*\+\s*"/g, ', ').replace(/"/g, '').trim())
  // PList: [Name's appearance: a, b]
  for (const m of text.matchAll(new RegExp(`\\[[^\\]]*?${labels}\\s*:\\s*([^\\]]{3,800})\\]`, 'gi'))) parts.push(m[1].trim())
  const uniq = [...new Set(parts.map((p) => p.replace(/\s+/g, ' ').replace(/[;,.\s]+$/, '')).filter((p) => p.length > 2))]
  return clip(uniq.join('. '), 700)
}

// ─── Story cards from book entries ───────────────────────────────────────────

const LOC = /\b(location|place|city|town|village|kingdom|realm|region|continent|forest|castle|palace|tavern|inn|dungeon|planet|station|district|island|mountain|temple|academy|school|world)\b/i
const FAC = /\b(faction|guild|order|clan|house|organi[sz]ation|company|corporation|gang|cult|army|empire|church|syndicate|family|tribe|alliance|council)\b/i
const RACE = /\b(race|species|people|folk|kin)\b/i
const CLASS = /\b(class|profession|job|vocation)\b/i

function entryType(e: CharacterBookEntry): { type: StoryCardType; customType?: string } {
  const st = isObj(e.extensions) && isObj(e.extensions.stitch) ? e.extensions.stitch : null
  if (st && typeof st.type === 'string' && ['character', 'class', 'race', 'location', 'faction', 'custom'].includes(st.type)) return { type: st.type as StoryCardType, customType: typeof st.customType === 'string' ? st.customType : undefined }
  const label = `${e.name ?? ''} ${e.comment ?? ''}`
  const head = e.content.slice(0, 160)
  if (LOC.test(label) || /^\s*[[{(]?\s*(location|place)\b/i.test(head)) return { type: 'location' }
  if (FAC.test(label) || /^\s*[[{(]?\s*(faction|organi[sz]ation|guild)\b/i.test(head)) return { type: 'faction' }
  if (RACE.test(label) || /^\s*[[{(]?\s*(race|species)\b/i.test(head)) return { type: 'race' }
  if (CLASS.test(label) || /^\s*[[{(]?\s*class\b/i.test(head)) return { type: 'class' }
  if (/\b(age|gender|sex|pronouns|personality)\s*[:=(]/i.test(e.content.slice(0, 600)) || /^\s*[[{(]?\s*(character|npc|person)\b/i.test(head)) return { type: 'character' }
  return { type: 'custom', customType: 'Lore' }
}

function loreOf(e: CharacterBookEntry): StoryCardLore {
  const ext = isObj(e.extensions) ? e.extensions : {}
  const lore: StoryCardLore = {}
  const sec = (e.secondary_keys ?? []).map((k) => k.trim()).filter(Boolean)
  if (sec.length) lore.secondary = sec
  if (e.selective === false) lore.selective = false
  const logic = typeof ext.selectiveLogic === 'number' ? ext.selectiveLogic : typeof (ext as Obj).selective_logic === 'number' ? ((ext as Obj).selective_logic as number) : 0
  if (logic >= 1 && logic <= 3) lore.logic = logic as 1 | 2 | 3
  if (e.constant) lore.constant = true
  if (e.enabled === false) lore.disabled = true
  if (typeof e.insertion_order === 'number') lore.order = e.insertion_order
  if (typeof e.priority === 'number') lore.priority = e.priority
  const cs = e.case_sensitive ?? (typeof ext.case_sensitive === 'boolean' ? ext.case_sensitive : undefined)
  if (cs) lore.caseSensitive = true
  return lore
}

/** Book entries → story cards (+ the entry each came from, for export). */
export function cardsFromBook(book: CharacterBook | undefined, name: string): { cards: StoryCard[]; entries: Record<string, CharacterBookEntry> } {
  const cards: StoryCard[] = []
  const entries: Record<string, CharacterBookEntry> = {}
  for (const e of book?.entries ?? []) {
    const t = entryType(e)
    const label = (e.name || e.comment || e.keys[0] || 'Lore').trim()
    const st = isObj(e.extensions) && isObj(e.extensions.stitch) ? e.extensions.stitch : null
    const card: StoryCard = {
      id: nanoid(10),
      type: t.type,
      customType: t.type === 'custom' ? t.customType : undefined,
      name: fillChar(label, name).slice(0, 120),
      entry: withMacros(e.content, name),
      triggers: e.keys.map((k) => fillChar(k, name).trim()).filter(Boolean).join(', '),
      notes: st && typeof st.notes === 'string' ? st.notes : e.comment && e.comment.trim() !== label ? e.comment.trim() : '',
      lore: loreOf(e),
      createdAt: now(),
      updatedAt: now()
    }
    cards.push(card)
    entries[card.id] = e
  }
  return { cards, entries }
}

function examplesCard(d: TavernCardData, name: string): StoryCard | null {
  const text = examplesText(d.mes_example, name)
  if (!text) return null
  return {
    id: nanoid(10),
    type: 'custom',
    customType: 'Example dialogue',
    name: `How ${name} talks`,
    entry: text,
    triggers: name,
    notes: 'The card’s example dialogue: always given to the AI (while there’s room) as a guide to how they speak.',
    lore: { constant: true, order: 1000, role: 'examples' },
    createdAt: now(),
    updatedAt: now()
  }
}

// ─── Plot essentials ─────────────────────────────────────────────────────────

const PERS = (name: string): string => `${name}’s personality: `
const SCEN = 'Scenario: '

export function essentialsOf(d: TavernCardData, name: string): string {
  const parts = [withMacros(d.description, name)]
  const pers = withMacros(d.personality, name)
  if (pers) parts.push(PERS(name) + pers)
  const scen = withMacros(d.scenario, name)
  if (scen) parts.push(SCEN + scen)
  return parts.filter(Boolean).join('\n\n')
}

/** Plot essentials (edited in Stitch) back into description / personality / scenario. */
function splitEssentials(text: string, name: string): { description: string; personality: string; scenario: string } {
  let rest = text.trim()
  let scenario = ''
  let personality = ''
  const si = rest.lastIndexOf(`\n\n${SCEN}`)
  if (si >= 0) {
    scenario = rest.slice(si + 2 + SCEN.length).trim()
    rest = rest.slice(0, si)
  } else if (rest.startsWith(SCEN)) {
    scenario = rest.slice(SCEN.length).trim()
    rest = ''
  }
  const p = PERS(name)
  const pi = rest.lastIndexOf(`\n\n${p}`)
  if (pi >= 0) {
    personality = rest.slice(pi + 2 + p.length).trim()
    rest = rest.slice(0, pi)
  } else if (rest.startsWith(p)) {
    personality = rest.slice(p.length).trim()
    rest = ''
  }
  return { description: rest.trim(), personality, scenario }
}

function authorsNoteOf(d: TavernCardData, name: string): string {
  const phi = withMacros(d.post_history_instructions.replace(/\{\{original\}\}/gi, ''), name)
  const dp = isObj(d.extensions?.depth_prompt) ? withMacros(String((d.extensions.depth_prompt as Obj).prompt ?? ''), name) : ''
  return [phi, dp].filter(Boolean).join('\n')
}

function instructionsOf(d: TavernCardData, name: string): string {
  const sp = withMacros(d.system_prompt, name)
  // Only `{{original}}` = "Stitch's own instructions" — the engine uses them when this stays empty.
  return sp.replace(/\{\{original\}\}/gi, '').trim() ? sp : ''
}

// ─── Openings ────────────────────────────────────────────────────────────────

function greetingsOf(d: TavernCardData, name: string): string[] {
  return [d.first_mes, ...d.alternate_greetings].map((g) => withMacros(g, name)).filter(Boolean)
}

function openingTitle(text: string, i: number): string {
  const first = text
    .replace(/[*_"“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .match(/^.{1,80}?[.!?](?=\s|$)/)?.[0] ?? text.replace(/\s+/g, ' ').trim()
  return `${i + 1}. ${clip(first, 56)}`
}

// ─── Stitch docs ─────────────────────────────────────────────────────────────

function newScenario(p: Partial<Scenario>): Scenario {
  const t = now()
  return { id: nanoid(10), title: '', description: '', tags: [], createdAt: t, updatedAt: t, openingType: 'story', opening: '', choices: [], creatorFields: [], plot: emptyPlot(), cards: [], ...p }
}

function emptyPlot(p?: Partial<PlotComponents>): PlotComponents {
  return { aiInstructions: '', plotEssentials: '', authorsNote: '', storySummary: '', thirdPerson: false, enabled: { storySummary: false, thirdPerson: false }, ...p }
}

/** Mirror of stories/engine/defaults.ts defaultSettings() for adventures made here. */
function defaultAdventureSettings(): AdventureSettings {
  const s = getSettings()
  return {
    ...(s.defaultLlm ? { llm: s.defaultLlm } : {}),
    contextLength: 8192,
    memoryBank: true,
    autoSummarize: true,
    responseLength: 200,
    temperature: 0.9,
    topK: 40,
    topP: 0.95,
    safety: 'moderate',
    rawOutput: false,
    contextWarning: true,
    theme: 'dynamic',
    textStyle: 'print',
    textAnimation: true,
    largeText: false,
    stickyInput: false,
    compactButtons: false,
    autoNarrate: false,
    autoSee: false,
    autoAnimate: false
  }
}

export interface Source {
  /** The card as the file / Chub had it (kept on the docs). */
  card: TavernCard
  /** Chub item it came from. */
  chub?: ChubItem
  file?: string
  /** Picture (PNG / JPEG / WebP bytes). */
  image?: { data: Buffer; ext: string }
  /** Books the character links to on Chub (their entries join the story too). */
  linked?: { item: ChubItem; book: CharacterBook }[]
}

/** Is a story from this item NSFW? The user's choice when given, else Chub's flag or the tags (the UI's red-tag rule). */
export function nsfwStory(chub: ChubItem | undefined, tags: string[], chosen?: boolean): boolean {
  return chosen ?? (!!chub?.nsfw || [...(chub?.tags ?? []), ...tags].some(isNsfwTagName))
}

function linkOf(src: Source, base: Record<string, string>, entries?: Record<string, CharacterBookEntry>): ChubLink {
  return {
    fullPath: src.chub?.fullPath,
    id: src.chub?.id || undefined,
    kind: src.chub ? 'character' : undefined,
    file: src.file,
    card: src.card,
    base,
    ...(entries && Object.keys(entries).length ? { entries } : {}),
    // Chub's own label: the card's pictures blur wherever they show (`components/nsfw.tsx`).
    ...(src.chub?.nsfw ? { nsfw: true } : {}),
    importedAt: now()
  }
}

/** Save the card picture into the library (a PNG loses its card chunks). */
export async function savePicture(image: Source['image'], name: string, meta: { characterIds?: ID[]; tags?: string[] } = {}): Promise<ID | undefined> {
  if (!image?.data.length) return undefined
  const data = image.ext === 'png' ? stripCardPng(image.data) : image.data
  const asset = await saveBytes(data, 'image', image.ext, { name, source: 'imported', ...meta })
  return asset.id
}

/** A Stitch character from a card. */
export async function characterFromCard(src: Source, opts: { pictureId?: ID; withStory?: boolean } = {}): Promise<{ character: Character; notes: string[] }> {
  const card = normalizeCard(src.card)
  const d = card.data
  const name = charName(d)
  const notes: string[] = []
  const desc = withMacros(d.description, name)
  const pers = withMacros(d.personality, name)
  const description = [desc, pers ? `Personality: ${pers}` : ''].filter(Boolean).join('\n\n')
  const appearance = findAppearance(d.description)
  if (!appearance) notes.push('No appearance section was found in the description — add their look in Characters for consistent pictures.')
  const id = nanoid(10)
  const referenceAssetId = opts.pictureId ?? (await savePicture(src.image, `${d.name || name} portrait`, { characterIds: [id], tags: ['chub'] }))
  const t = now()
  const tags = storyTags(d.tags)
  const character: Character = {
    id,
    name: d.name.trim() || name,
    description,
    appearance,
    createdAt: t,
    updatedAt: t,
    referenceAssetId,
    sheet: {},
    sheetDetail: 'compact',
    locked: false,
    tags,
    chub: linkOf(src, { name: d.name.trim() || name, description, appearance, tags: tags.join('\n'), char: name })
  }
  if (!opts.withStory && d.scenario.trim()) notes.push('The card’s scenario stays with the card (it becomes a story’s plot essentials when you make a story from it).')
  if (!opts.withStory && (d.first_mes.trim() || d.alternate_greetings.length)) notes.push('Greetings stay with the card: make a story from it to use them as openings.')
  db('characters').put(character)
  return { character, notes }
}

/** A scenario (plus multiple-choice children for several greetings) from a card. */
export function scenarioFromCard(src: Source, opts: { greeting?: number; coverAssetId?: ID; characterId?: ID; /** The user's NSFW choice (unset = from the item / tags). */ nsfw?: boolean }): { scenario: Scenario; children: Scenario[]; notes: string[] } {
  const card = normalizeCard(src.card)
  const d = card.data
  const name = charName(d)
  const notes: string[] = []
  const greetings = greetingsOf(d, name)
  const own = cardsFromBook(d.character_book, name)
  const cards = [...own.cards]
  const entries = { ...own.entries }
  for (const l of src.linked ?? []) {
    const more = cardsFromBook(l.book, name)
    cards.push(...more.cards)
    Object.assign(entries, more.entries)
    notes.push(`${more.cards.length} story card${more.cards.length === 1 ? '' : 's'} from the linked lorebook “${l.item.name}”.`)
  }
  const ex = examplesCard(d, name)
  if (ex) cards.push(ex)
  const ownCard = opts.characterId ? nanoid(10) : ''
  const look = findAppearance(d.description)
  if (opts.characterId) {
    // The card's own character, linked: scenes use their face, narration their voice.
    cards.unshift({
      id: ownCard,
      type: 'character',
      name: d.name.trim() || name,
      // Who they are is in the plot essentials already: the card gives the story their face, voice and look.
      entry: [`${d.name.trim() || name} is the main character of this story (see the plot essentials).`, look ? `Appearance: ${look}` : ''].filter(Boolean).join('\n'),
      triggers: [...new Set([d.name.trim(), name].filter(Boolean))].join(', '),
      notes: 'The card’s character (linked to your Stitch character).',
      characterId: opts.characterId,
      createdAt: now(),
      updatedAt: now()
    })
  }
  const plot = emptyPlot({ aiInstructions: instructionsOf(d, name), plotEssentials: essentialsOf(d, name), authorsNote: authorsNoteOf(d, name) })
  const title = (src.chub?.name || d.name || name).trim().slice(0, LIMITS.title + 20)
  const about = readable([src.chub?.tagline ?? '', markdownText(d.creator_notes)])
  const pick = opts.greeting !== undefined && greetings.length ? Math.max(0, Math.min(greetings.length - 1, opts.greeting)) : undefined
  const multiple = pick === undefined && greetings.length > 1
  const scenario = newScenario({
    title,
    description: about,
    tags: storyTags(d.tags),
    coverAssetId: opts.coverAssetId,
    openingType: multiple ? 'multipleChoice' : 'story',
    opening: multiple ? 'Choose how the story begins:' : (greetings[pick ?? 0] ?? ''),
    plot,
    cards,
    ...(nsfwStory(src.chub, d.tags, opts.nsfw) ? { nsfw: true } : {})
  })
  const children = multiple
    ? greetings.map((g, i) => newScenario({ parentId: scenario.id, title: openingTitle(g, i), openingType: 'story', opening: g, plot: emptyPlot() }))
    : []
  scenario.choices = children.map((c) => c.id)
  scenario.chub = linkOf(
    src,
    {
      title,
      description: about,
      tags: scenario.tags.join('\n'),
      plotEssentials: plot.plotEssentials,
      aiInstructions: plot.aiInstructions,
      authorsNote: plot.authorsNote,
      greetings: JSON.stringify(greetings),
      greeting: pick === undefined ? '' : String(pick),
      examples: ex?.entry ?? '',
      ...(ownCard ? { ownCard } : {}),
      char: name
    },
    entries
  )
  if (multiple) notes.push(`${greetings.length} greetings became a multiple-choice start: pick one when you play.`)
  else if (pick !== undefined && greetings.length > 1) notes.push(`Opens with greeting ${pick + 1} of ${greetings.length} (the others stay with the card).`)
  if (!greetings.length) notes.push('The card has no greeting: the AI writes the opening.')
  if (plot.aiInstructions) notes.push('The card’s system prompt became the story’s AI Instructions.')
  if (plot.authorsNote) notes.push('Post-history instructions became the Author’s Note (it goes right before the AI writes).')
  if (ex) notes.push('Example dialogue became the always-on story card “How ' + name + ' talks”.')
  if (own.cards.length) notes.push(`${own.cards.length} character book entr${own.cards.length === 1 ? 'y' : 'ies'} became story cards (triggered by their keys).`)
  if (/\{\{user\}\}/i.test(JSON.stringify([plot, scenario.opening, cards.map((c) => c.entry), greetings]))) notes.push('{{user}} becomes the player’s name when an adventure starts.')
  return { scenario, children, notes }
}

/** Save a scenario made by scenarioFromCard (its multiple-choice children first). */
export function persistScenario(s: { scenario: Scenario; children: Scenario[] }): void {
  for (const c of s.children) db('scenarios').put(c)
  db('scenarios').put(s.scenario)
}

/** A description people read (Stitch shows it as text: no Markdown pictures). */
function readable(parts: string[]): string {
  return parts
    .map((p) => p.replace(/!\[[^\]]*\]\([^)]*\)\n?/g, '').trim())
    .filter(Boolean)
    .join('\n\n')
}

/** A scenario that only holds a lorebook's cards (a lorebook imported without a story to add it to). */
export function scenarioFromBook(book: CharacterBook, src: { chub?: ChubItem; file?: string; coverAssetId?: ID; nsfw?: boolean }): { scenario: Scenario; notes: string[] } {
  const title = (src.chub?.name || book.name || 'Lorebook').trim()
  const { cards, entries } = cardsFromBook(book, '{{char}}')
  const about = readable([src.chub?.tagline ?? '', markdownText(book.description ?? '')])
  const scenario = newScenario({ title, description: about, tags: storyTags(src.chub?.tags ?? []), coverAssetId: src.coverAssetId, cards, plot: emptyPlot(), ...(nsfwStory(src.chub, [], src.nsfw) ? { nsfw: true } : {}) })
  scenario.chub = { fullPath: src.chub?.fullPath, id: src.chub?.id || undefined, kind: src.chub ? 'lorebook' : undefined, file: src.file, book, entries, base: { title, description: about }, importedAt: now() }
  db('scenarios').put(scenario)
  return { scenario, notes: [`${cards.length} lorebook entr${cards.length === 1 ? 'y' : 'ies'} became story cards in a new scenario — write its opening, or add the cards to a story you play.`] }
}

// ─── Cast (mirror of stories/engine/cast.ts castCard / castEntry / castTriggers) ─

const TITLES = new Set(
  'the a an sir dame lady lord mr mrs ms miss mx dr doctor prof professor captain capt cap commander general major sergeant sgt lieutenant lt officer agent detective king queen prince princess duke duchess count countess baron baroness father mother brother sister saint st master mistress madam madame uncle aunt old young little big'.split(' ')
)

export function castTriggers(name0: string): string {
  const name = name0.trim()
  const keys: string[] = []
  const nick = name.match(/["“'‘]([^"”'’]{2,24})["”'’]/)?.[1]?.trim()
  const plain = name.replace(/["“'‘][^"”'’]*["”'’]/g, ' ').replace(/\s+/g, ' ').trim()
  if (plain) keys.push(plain)
  if (nick) keys.push(nick)
  const words = plain.split(' ').filter(Boolean)
  if (words.length > 1) {
    const called = words.find((w) => !TITLES.has(w.toLowerCase().replace(/\.$/, '')))
    if (called && called.length >= 3 && called !== plain) keys.push(called.replace(/[,.]$/, ''))
  }
  return [...new Set(keys)].join(', ')
}

export function castEntry(c: Pick<Character, 'name' | 'description' | 'appearance'>): string {
  const name = c.name.trim() || 'This character'
  const about = c.description.trim()
  const looks = c.appearance.trim()
  const room = LIMITS.entry - name.length - 24
  const looksText = looks ? clip(looks, Math.min(looks.length, Math.max(160, Math.floor(room * 0.4)))) : ''
  const aboutText = about ? clip(about, Math.max(120, room - looksText.length)) : ''
  const parts = [aboutText ? `${name}: ${aboutText}` : `${name} is a character in this story.`]
  if (looksText) parts.push(`Appearance: ${looksText}`)
  return parts.join('\n').slice(0, LIMITS.entry)
}

export function castCard(c: Character): StoryCard {
  const t = now()
  return { id: nanoid(10), type: 'character', name: c.name.trim() || 'Unnamed character', entry: castEntry(c), triggers: castTriggers(c.name), notes: '', characterId: c.id, cast: { syncedAt: c.updatedAt }, createdAt: t, updatedAt: t }
}

/** Same rules as the renderer's addToCast: an existing linked / same-name character card joins the cast; else a new cast card. */
export function joinCast(cards: StoryCard[], c: Character): StoryCard[] {
  const t = now()
  const linked = cards.find((x) => x.characterId === c.id)
  if (linked) return linked.cast ? cards : cards.map((x) => (x.id === linked.id ? { ...x, cast: {}, updatedAt: t } : x))
  const named = cards.find((x) => x.type === 'character' && !x.characterId && x.name.trim().toLowerCase() === c.name.trim().toLowerCase())
  if (named) return cards.map((x) => (x.id === named.id ? { ...x, characterId: c.id, cast: {}, entry: x.entry.trim() ? x.entry : castEntry(c), updatedAt: t } : x))
  return [...cards, castCard(c)]
}

/** Add a character (to the cast) and story cards to a scenario or adventure being edited / played. */
export function addToStory(target: { scenarioId?: ID; adventureId?: ID }, add: { character?: Character; cards: StoryCard[]; entries?: Record<string, CharacterBookEntry> }): { cardIds: string[]; notes: string[] } {
  const col = target.adventureId ? 'adventures' : 'scenarios'
  const id = (target.adventureId ?? target.scenarioId)!
  const doc = db(col).get(id) as Scenario | Adventure | null
  if (!doc) throw new Error(target.adventureId ? 'That adventure is gone.' : 'That scenario is gone.')
  const notes: string[] = []
  const player = 'player' in doc ? doc.player.name : ''
  let next = [...doc.cards]
  const added: string[] = []
  const seen = new Set(next.map((c) => `${c.name.trim().toLowerCase()}\n${c.entry.trim()}`))
  for (const c of add.cards) {
    const card = player ? { ...c, name: fillUser(c.name, player), entry: fillUser(c.entry, player), triggers: fillUser(c.triggers, player) } : c
    const key = `${card.name.trim().toLowerCase()}\n${card.entry.trim()}`
    if (seen.has(key)) continue
    seen.add(key)
    next.push(card)
    added.push(card.id)
  }
  if (add.cards.length > added.length) notes.push(`${add.cards.length - added.length} card${add.cards.length - added.length === 1 ? ' was' : 's were'} already in the story.`)
  if (add.character) {
    const before = next.length
    next = joinCast(next, add.character)
    const joined = next.find((c) => c.characterId === add.character!.id)
    if (joined && next.length > before) added.push(joined.id)
    notes.push(`${add.character.name} joined the story’s cast.`)
  }
  const entries = add.entries ? Object.fromEntries(Object.entries(add.entries).filter(([k]) => added.includes(k))) : undefined
  const chub: ChubLink | undefined = entries && Object.keys(entries).length ? { ...(doc.chub ?? { importedAt: now() }), entries: { ...(doc.chub?.entries ?? {}), ...entries } } : doc.chub
  db(col).put({ ...(doc as never as Obj), cards: next, ...(chub ? { chub } : {}), updatedAt: now() } as never)
  return { cardIds: added, notes }
}

// ─── Adventures ──────────────────────────────────────────────────────────────

/** An adventure from a scenario built from the card, already started (who you play: yourself). */
export function adventureFromScenario(s: Scenario, lines?: (ChatLine & { alternates?: string[] })[], chub?: ChubLink): Adventure {
  const settings = getSettings()
  const player = settings.userName?.trim() || 'You'
  const t = now()
  const fillAll = (x: string): string => fillUser(x, player)
  let actions: StoryAction[]
  if (lines) {
    let firstAi = true
    actions = lines
      .filter((l) => l.role !== 'system' && l.text.trim())
      .map((l) => {
        const ai = l.role === 'character'
        const type: StoryAction['type'] = ai ? (firstAi ? 'start' : 'continue') : 'story'
        if (ai) firstAi = false
        return { id: nanoid(10), type, text: fillAll(l.text.trim()), createdAt: t, ...(l.alternates?.length ? { alternates: l.alternates.map(fillAll) } : {}) }
      })
  } else {
    actions = s.opening.trim() && s.openingType === 'story' ? [{ id: nanoid(10), type: 'start', text: fillAll(s.opening.trim()), createdAt: t }] : []
  }
  const cards = s.cards.map((c) => ({ ...c, name: fillAll(c.name), entry: fillAll(c.entry), triggers: fillAll(c.triggers) }))
  return {
    id: nanoid(10),
    scenarioId: s.id,
    title: s.title || 'Untitled adventure',
    description: s.description,
    tags: s.tags,
    coverAssetId: s.coverAssetId,
    createdAt: t,
    updatedAt: t,
    lastPlayedAt: t,
    plot: { ...s.plot, aiInstructions: fillAll(s.plot.aiInstructions), plotEssentials: fillAll(s.plot.plotEssentials), authorsNote: fillAll(s.plot.authorsNote) },
    cards,
    actions,
    redo: [],
    memories: [],
    player: { name: player, as: 'persona', persona: settings.persona?.personality?.trim() || undefined, choices: {} },
    settings: defaultAdventureSettings(),
    ...(s.nsfw ? { nsfw: true } : {}),
    ...(chub ? { chub } : {})
  }
}

// ─── Presets ─────────────────────────────────────────────────────────────────

export function savePreset(p: ParsedPreset, src: { fullPath?: string; file?: string }): StoryPreset {
  const doc: StoryPreset = { ...p, id: nanoid(10), createdAt: now(), fullPath: src.fullPath, source: p.source ?? (src.file ? 'file' : 'chub') }
  if (!doc.authorsNote) delete doc.authorsNote
  db('storyPresets').put(doc)
  return doc
}

export function applyPreset(adventureId: ID, p: StoryPreset): void {
  const adv = db('adventures').get(adventureId)
  if (!adv) throw new Error('That adventure is gone.')
  const patch = presetSettings(p)
  db('adventures').put({ ...adv, settings: { ...adv.settings, ...patch, samplers: patch.samplers ?? adv.settings.samplers }, updatedAt: now() })
}

// ─── Export: Stitch → card ───────────────────────────────────────────────────

const edited = (link: ChubLink | undefined, key: string, value: string): boolean => !link?.base || link.base[key] === undefined || link.base[key] !== value

function baseData(link: ChubLink | undefined): { data: TavernCardData; spec: TavernCard['spec']; specVersion: string } {
  if (link?.card) {
    const raw = structuredClone(link.card)
    return { data: cardData(raw.data as unknown as Obj), spec: raw.spec, specVersion: raw.spec_version }
  }
  return { data: cardData({}), spec: 'chara_card_v2', specVersion: '2.0' }
}

function finish(data: TavernCardData, spec: TavernCard['spec'], specVersion: string): TavernCard {
  if (!data.character_book || !data.character_book.entries.length) delete data.character_book
  return { spec, spec_version: specVersion, data }
}

/** A Stitch character as a card: the imported card with Stitch's edits, or a new card. */
export function cardFromCharacter(c: Character): TavernCard {
  const link = c.chub
  const { data, spec, specVersion } = baseData(link)
  const fresh = !link?.card
  if (edited(link, 'name', c.name.trim())) data.name = c.name.trim()
  if (edited(link, 'description', c.description)) {
    // The import wrote "description\n\nPersonality: personality"; Stitch's text is the whole truth now.
    const at = c.description.lastIndexOf('\n\nPersonality: ')
    data.description = (at >= 0 ? c.description.slice(0, at) : c.description).trim()
    data.personality = at >= 0 ? c.description.slice(at + '\n\nPersonality: '.length).trim() : ''
  }
  const tags = c.tags.join('\n')
  if (edited(link, 'tags', tags)) data.tags = fresh ? [...c.tags] : [...new Set([...c.tags, ...data.tags.filter((t) => META_TAGS.test(t))])]
  const lookEdited = edited(link, 'appearance', c.appearance.trim())
  if (fresh) {
    if (c.appearance.trim()) data.description = [data.description, `Appearance: ${c.appearance.trim()}`].filter(Boolean).join('\n\n')
    data.creator = getSettings().userName?.trim() || ''
    data.character_version = '1.0'
    data.creator_notes = 'Made in Stitch.'
  }
  if (c.appearance.trim() && (fresh || lookEdited)) data.extensions = { ...data.extensions, stitch: { ...(isObj(data.extensions.stitch) ? data.extensions.stitch : {}), appearance: c.appearance.trim(), ...(c.appearanceTags?.length ? { appearanceTags: c.appearanceTags } : {}), ...(c.voice?.design ? { voice: c.voice.design } : {}) } }
  return finish(data, spec, specVersion)
}

/** Story cards → a character book (entries they came from keep every setting Stitch doesn't show). */
export function bookFromCards(cards: StoryCard[], link: ChubLink | undefined, name: string, meta: { name?: string; description?: string } = {}): CharacterBook {
  const char = link?.base?.char ?? ''
  const baseBook = link?.card?.data.character_book ?? link?.book
  const book: CharacterBook = baseBook ? { ...structuredClone(baseBook), entries: [] } : { name: meta.name ?? name, description: meta.description ?? '', entries: [], extensions: {} }
  if (!baseBook && meta.name) book.name = meta.name
  cards.forEach((card, i) => {
    // Example dialogue goes back as mes_example; the card's own character and the user's cast aren't lore.
    if (card.lore?.role === 'examples' || card.cast || (link?.base?.ownCard && card.id === link.base.ownCard)) return
    const orig = link?.entries?.[card.id]
    const e: CharacterBookEntry = orig ? structuredClone(orig) : { keys: [], content: '', enabled: true, insertion_order: 100, extensions: {} }
    const keys = card.triggers.split(',').map((k) => k.trim()).filter(Boolean)
    const origKeys = orig ? orig.keys.map((k) => (char ? fillChar(k, char).trim() : k.trim())).join(', ') : null
    if (origKeys === null || origKeys !== keys.join(', ')) e.keys = card.lore ? keys : [...new Set([...keys, card.name.trim()].filter(Boolean))]
    if (!orig || (char ? withMacros(orig.content, char) : orig.content.trim()) !== card.entry.trim()) e.content = card.entry
    const label = orig ? (orig.name || orig.comment || orig.keys[0] || 'Lore').trim() : ''
    if (!orig || (char ? fillChar(label, char) : label) !== card.name) {
      e.name = card.name
      e.comment = card.name
    }
    const lore = card.lore ?? {}
    e.enabled = !lore.disabled
    if (lore.constant !== undefined || orig?.constant !== undefined) e.constant = !!lore.constant
    if (lore.secondary?.length || orig?.secondary_keys) e.secondary_keys = lore.secondary ?? []
    if (lore.selective !== undefined) e.selective = lore.selective
    else if (!orig && lore.secondary?.length) e.selective = true
    if (lore.order !== undefined) e.insertion_order = lore.order
    if (lore.priority !== undefined) e.priority = lore.priority
    if (lore.caseSensitive !== undefined || orig?.case_sensitive !== undefined) e.case_sensitive = !!lore.caseSensitive
    if (lore.logic !== undefined) e.extensions = { ...(e.extensions ?? {}), selectiveLogic: lore.logic }
    if (!orig) {
      e.id = i
      e.extensions = { ...(e.extensions ?? {}), stitch: { type: card.type, ...(card.customType ? { customType: card.customType } : {}), ...(card.notes ? { notes: card.notes } : {}) } }
    }
    book.entries.push(e)
  })
  return book
}

function greetingsFromStory(doc: Scenario | Adventure, children: Scenario[]): string[] {
  if ('actions' in doc) {
    const start = doc.actions.find((a) => a.type === 'start')
    return start ? [start.text] : []
  }
  if (doc.openingType === 'multipleChoice') return children.map((c) => c.opening.trim()).filter(Boolean)
  return doc.opening.trim() ? [doc.opening] : []
}

/** A scenario / adventure as a card: the imported card with Stitch's edits, or a new card from the story. */
export function cardFromStory(doc: Scenario | Adventure, children: Scenario[] = [], scenarioLink?: ChubLink): TavernCard {
  const link = doc.chub?.card ? doc.chub : scenarioLink?.card ? scenarioLink : doc.chub
  const { data, spec, specVersion } = baseData(link)
  const fresh = !link?.card
  const name = link?.base?.char || data.name || doc.title
  if (edited(link, 'title', doc.title)) data.name = doc.title.trim() || data.name
  if (edited(link, 'plotEssentials', doc.plot.plotEssentials)) {
    const s = splitEssentials(doc.plot.plotEssentials, name)
    data.description = s.description
    data.personality = s.personality
    data.scenario = s.scenario
  }
  if (edited(link, 'aiInstructions', doc.plot.aiInstructions)) data.system_prompt = doc.plot.aiInstructions
  if (edited(link, 'authorsNote', doc.plot.authorsNote)) {
    data.post_history_instructions = doc.plot.authorsNote
    if (!fresh && isObj(data.extensions.depth_prompt)) data.extensions = { ...data.extensions, depth_prompt: { ...(data.extensions.depth_prompt as Obj), prompt: '' } }
  }
  if (edited(link, 'description', doc.description)) data.creator_notes = doc.description
  const tags = doc.tags.join('\n')
  if (edited(link, 'tags', tags)) data.tags = fresh ? [...doc.tags] : [...new Set([...doc.tags, ...data.tags.filter((t) => META_TAGS.test(t))])]
  const greetings = greetingsFromStory(doc, children)
  let sameGreetings = false
  if (link?.base?.greetings) {
    const was = JSON.parse(link.base.greetings) as string[]
    const pick = link.base.greeting ? Number(link.base.greeting) : NaN
    // One greeting chosen at import: unchanged while the story still opens with it (the others stay on the card).
    sameGreetings = Number.isInteger(pick) ? greetings.length === 1 && greetings[0] === was[pick] : JSON.stringify(greetings) === JSON.stringify(was)
  }
  if (!sameGreetings) {
    data.first_mes = greetings[0] ?? ''
    data.alternate_greetings = greetings.slice(1)
  }
  const ex = doc.cards.find((c) => c.lore?.role === 'examples')
  if (edited(link, 'examples', ex?.entry ?? '')) data.mes_example = ex ? examplesBack(ex.entry) : fresh ? '' : data.mes_example
  const book = bookFromCards(doc.cards, link, data.name, { name: doc.title })
  if (book.entries.length) data.character_book = book
  else delete data.character_book
  if (fresh) {
    data.creator = getSettings().userName?.trim() || ''
    data.character_version = '1.0'
  }
  return finish(data, spec, specVersion)
}
