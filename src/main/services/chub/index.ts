// Chub.ai + Tavern card files (`chub:*`, types in @shared/chub): status / sign-in (auth.ts), search, details and
// recommendations (api.ts, recommend.ts), card files (cards.ts, png.ts), and mapping into and out of Stitch
// (mapping.ts). Chub can be blocked or offline — reading, importing and exporting card files never needs it.
import { app, nativeImage } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { nanoid } from 'nanoid'
import type { Adventure, ID, Scenario } from '@shared/types'
import type { CharacterBook, ChubDetails, ChubImportOptions, ChubImportResult, ChubItem, ChubKind, ChubSource, ChubStatus, ChubUploadMeta, TavernCard } from '@shared/chub'
import { fillChar } from '@shared/tavern'
import { handle } from '../../ipc'
import { db } from '../../store'
import { getAsset } from '../assets'
import { detectFfmpeg } from '../system'
import { listZip, readEntry, writeZipFile } from '../music/zip'
import * as api from './api'
import { cancelSignIn, loadAccount, signInKey, signInOAuth, signOut, signedIn } from './auth'
import { bookToWorldInfo, cardFromChubNode, normalizeCard, parseBytes, readBook, readCharx, toV2, toV3, writeCardPng, type ParsedFile } from './cards'
import { ChubError } from './http'
import * as map from './mapping'
import { isPng } from './png'
import { clearRecommendations, recommended } from './recommend'
import { chubState, noteReachable, reachability, saveChubState, setStatusSource, statusChanged } from './state'
import { plainText, markdownText } from './text'

const run = promisify(execFile)

// ─── Status ──────────────────────────────────────────────────────────────────

function status(): ChubStatus {
  const s = chubState()
  const r = reachability()
  const signed = signedIn()
  const nsfw = api.nsfwAllowed()
  let message = r.reachable === 'blocked' || r.reachable === 'offline' ? r.message : undefined
  if (!message && s.nsfw && !nsfw && signed && s.accountNsfw === false) message = 'Your Chub account hides NSFW — change it in your chub.ai settings to show it here.'
  return { reachable: r.reachable, message, signedIn: signed, user: signed ? s.user : undefined, nsfw, checkedAt: r.at || undefined }
}

setStatusSource(status)

async function checkReachable(force: boolean): Promise<void> {
  const r = reachability()
  if (!force && r.at && Date.now() - r.at < 5 * 60_000) return
  try {
    // Any answer that isn't the regional block counts (chubFetch records it).
    await api.search({ kind: 'character', perPage: 1, page: 1, sort: 'new' })
  } catch (err) {
    if (!(err instanceof ChubError) || (err.reason !== 'blocked' && err.reason !== 'offline')) noteReachable('yes')
  }
}

async function getStatus(refresh = false): Promise<ChubStatus> {
  await checkReachable(refresh)
  if (signedIn() && reachability().reachable === 'yes') {
    try {
      await loadAccount(refresh)
    } catch {
      /* status still answers */
    }
  }
  return status()
}

// ─── Pictures ────────────────────────────────────────────────────────────────

/** A PNG of an asset (JPEG / WebP converted), for card PNGs and uploads. */
async function pngOfAsset(id: ID | undefined): Promise<Buffer | undefined> {
  if (!id) return undefined
  let path: string
  try {
    path = getAsset(id).path
  } catch {
    return undefined
  }
  if (!existsSync(path)) return undefined
  const buf = readFileSync(path)
  if (isPng(buf)) return buf
  const img = nativeImage.createFromBuffer(buf)
  if (!img.isEmpty()) return img.toPNG()
  const ff = await detectFfmpeg()
  if (!ff) return undefined
  const out = join(app.getPath('temp'), `stitch-card-${nanoid(8)}.png`)
  try {
    await run(ff, ['-y', '-v', 'error', '-i', path, '-frames:v', '1', out])
    return existsSync(out) ? readFileSync(out) : undefined
  } catch {
    return undefined
  }
}

/** A plain 400×600 picture in the default sunset colours, for cards with nothing to show. */
function placeholderPng(): Buffer {
  const w = 400
  const h = 600
  const buf = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) {
    const t = y / (h - 1)
    // BGRA: plum → coral.
    const r = Math.round(58 + (240 - 58) * t)
    const g = Math.round(30 + (122 - 30) * t)
    const b = Math.round(92 + (104 - 92) * t)
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4
      buf[o] = b
      buf[o + 1] = g
      buf[o + 2] = r
      buf[o + 3] = 255
    }
  }
  return nativeImage.createFromBitmap(buf, { width: w, height: h }).toPNG()
}

// ─── Reading files ───────────────────────────────────────────────────────────

const MAX_FILE = 80 * 1024 * 1024

async function readFile(path: string): Promise<ParsedFile> {
  if (!existsSync(path)) throw new Error('That file is gone.')
  const size = statSync(path).size
  if (size > MAX_FILE) throw new Error('That file is too large for a card.')
  const head = Buffer.alloc(4)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, head, 0, 4, 0)
  } finally {
    closeSync(fd)
  }
  if (/\.(charx|zip)$/i.test(path) || head.toString('latin1', 0, 2) === 'PK') {
    const entries = await listZip(path).catch(() => {
      throw new Error('That CharX file can’t be opened (not a zip).')
    })
    const byName = new Map(entries.map((e) => [e.name, e]))
    return readCharx({ names: [...byName.keys()], read: (n) => readEntry(path, byName.get(n)!) })
  }
  return parseBytes(readFileSync(path), basename(path))
}

function tokensOf(d: TavernCard['data']): number {
  return Math.round([d.description, d.personality, d.scenario, d.first_mes, d.mes_example, d.system_prompt, d.post_history_instructions].join('\n').length / 4)
}

function pictureFor(path: string, parsed: ParsedFile): string | undefined {
  if (!parsed.image) return undefined
  if (/\.png$/i.test(path) && parsed.format.startsWith('png')) return path
  const dir = join(app.getPath('userData'), 'cache', 'chub')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${createHash('sha1').update(parsed.image.data).digest('hex').slice(0, 16)}.${parsed.image.ext}`)
  if (!existsSync(file)) writeFileSync(file, parsed.image.data)
  return file
}

function fileDetails(path: string, parsed: ParsedFile): ChubDetails {
  const card = parsed.card ? normalizeCard(parsed.card) : undefined
  const d = card?.data
  const kind: ChubKind = parsed.kind === 'chat' ? 'chat' : parsed.kind
  const item: ChubItem = {
    kind,
    id: '',
    fullPath: '',
    name: parsed.name,
    tags: d?.tags ?? [],
    nsfw: false,
    author: d?.creator ?? '',
    description: d ? plainText(d.creator_notes) || plainText(d.description) || undefined : parsed.book ? plainText(parsed.book.description ?? '') || undefined : undefined,
    tokens: d ? tokensOf(d) : undefined,
    greetings: d ? [d.first_mes, ...d.alternate_greetings].filter((g) => g.trim()).length : undefined,
    hasLorebook: !!(d?.character_book?.entries.length || parsed.book?.entries.length) || undefined,
    messages: parsed.chat?.lines.length
  }
  item.nsfw = api.looksNsfw(item)
  return {
    item,
    card,
    book: d?.character_book ?? parsed.book,
    preset: parsed.preset,
    messages: parsed.chat?.lines.map((l) => ({ role: l.role, name: l.name, text: l.text })),
    longDescription: d?.creator_notes ? markdownText(d.creator_notes) : undefined,
    file: path,
    picture: pictureFor(path, parsed)
  }
}

// ─── Importing ───────────────────────────────────────────────────────────────

function existingCharacter(fullPath?: string): ID | undefined {
  if (!fullPath) return undefined
  const low = fullPath.toLowerCase()
  return db('characters')
    .list()
    .find((c) => c.chub?.fullPath?.toLowerCase() === low)?.id
}

function target(opts: ChubImportOptions): { scenarioId?: ID; adventureId?: ID } | null {
  if (opts.adventureId) return { adventureId: opts.adventureId }
  if (opts.scenarioId) return { scenarioId: opts.scenarioId }
  return null
}

async function importCard(src: map.Source, opts: ChubImportOptions): Promise<ChubImportResult> {
  const notes: string[] = []
  const card = normalizeCard(src.card)
  const name = map.charName(card.data)
  const into = target(opts)
  const bookCards = (): { cards: import('@shared/types').StoryCard[]; entries: Record<string, import('@shared/chub').CharacterBookEntry> } => {
    const own = map.cardsFromBook(card.data.character_book, name)
    const cards = [...own.cards]
    const entries = { ...own.entries }
    for (const l of src.linked ?? []) {
      const more = map.cardsFromBook(l.book, name)
      cards.push(...more.cards)
      Object.assign(entries, more.entries)
    }
    return { cards, entries }
  }
  if (opts.as === 'preset') throw new Error('That’s a character card, not a preset.')
  if (opts.as === 'cards') {
    const { cards, entries } = bookCards()
    if (!cards.length) throw new Error('This card has no character book (lorebook) to take story cards from.')
    if (into) {
      const r = map.addToStory(into, { cards, entries })
      return { ...into, cardIds: r.cardIds, notes: [`${r.cardIds.length} story card${r.cardIds.length === 1 ? '' : 's'} added from ${name}’s character book.`, ...r.notes] }
    }
    const book: CharacterBook = { ...(card.data.character_book ?? { entries: [] }), name: card.data.character_book?.name || `${name}’s lorebook`, entries: [...(card.data.character_book?.entries ?? []), ...(src.linked ?? []).flatMap((l) => l.book.entries)] }
    const cover = await map.savePicture(src.image, `${name} lorebook`)
    const r = map.scenarioFromBook(book, { chub: src.chub, file: src.file, coverAssetId: cover, nsfw: opts.nsfw ?? map.nsfwStory(src.chub, card.data.tags) })
    return { scenarioId: r.scenario.id, cardIds: r.scenario.cards.map((c) => c.id), notes: r.notes }
  }
  if (into && opts.as !== 'adventure') {
    // Into a story being played / edited: the character joins its cast, the book's entries its story cards.
    const reuse = existingCharacter(src.chub?.fullPath)
    let character = reuse ? db('characters').get(reuse) ?? undefined : undefined
    if (character) notes.push(`${character.name} was already one of your characters.`)
    else {
      const made = await map.characterFromCard(src)
      character = made.character
      notes.push(...made.notes)
    }
    const { cards, entries } = bookCards()
    const r = map.addToStory(into, { character, cards, entries })
    if (opts.as === 'scenario' || opts.as === 'both') notes.push('Added to the story you have open (a story can’t hold another story): the character and their lore.')
    return { ...into, characterId: character.id, cardIds: r.cardIds, notes: [...notes, ...r.notes] }
  }
  if (opts.as === 'character') {
    if (existingCharacter(src.chub?.fullPath)) notes.push('You already had this character from Chub — this is another copy.')
    const made = await map.characterFromCard(src)
    return { characterId: made.character.id, notes: [...notes, ...made.notes] }
  }
  if (opts.as === 'both') {
    const made = await map.characterFromCard(src, { withStory: true })
    const s = map.scenarioFromCard(src, { greeting: opts.greeting, coverAssetId: made.character.referenceAssetId, characterId: made.character.id, nsfw: opts.nsfw })
    map.persistScenario(s)
    return { characterId: made.character.id, scenarioId: s.scenario.id, cardIds: s.scenario.cards.map((c) => c.id), notes: [...made.notes, ...s.notes] }
  }
  const cover = await map.savePicture(src.image, `${card.data.name || name} cover`)
  const s = map.scenarioFromCard(src, { greeting: opts.as === 'adventure' ? (opts.greeting ?? 0) : opts.greeting, coverAssetId: cover, nsfw: opts.nsfw })
  map.persistScenario(s)
  if (opts.as === 'adventure') {
    const adv = map.adventureFromScenario(s.scenario)
    db('adventures').put(adv)
    return { scenarioId: s.scenario.id, adventureId: adv.id, notes: [...s.notes, 'The adventure starts with you playing yourself (switch in Now Playing).'] }
  }
  return { scenarioId: s.scenario.id, cardIds: s.scenario.cards.map((c) => c.id), notes: s.notes }
}

async function importBook(book: CharacterBook, src: { chub?: ChubItem; file?: string; image?: map.Source['image'] }, opts: ChubImportOptions): Promise<ChubImportResult> {
  const notes: string[] = []
  if (opts.as === 'character' || opts.as === 'both' || opts.as === 'scenario' || opts.as === 'adventure') notes.push('A lorebook has no character: its entries became story cards.')
  if (opts.as === 'preset') throw new Error('That’s a lorebook, not a preset.')
  const into = target(opts)
  if (into) {
    const { cards, entries } = map.cardsFromBook(book, '{{char}}')
    const r = map.addToStory(into, { cards, entries })
    return { ...into, cardIds: r.cardIds, notes: [...notes, `${r.cardIds.length} story card${r.cardIds.length === 1 ? '' : 's'} added from “${book.name || src.chub?.name || 'the lorebook'}”.`, ...r.notes] }
  }
  const cover = await map.savePicture(src.image, `${book.name || src.chub?.name || 'Lorebook'} cover`)
  const r = map.scenarioFromBook(book, { chub: src.chub, file: src.file, coverAssetId: cover, nsfw: opts.nsfw })
  return { scenarioId: r.scenario.id, cardIds: r.scenario.cards.map((c) => c.id), notes: [...notes, ...r.notes] }
}

function importPreset(p: NonNullable<ParsedFile['preset']>, src: { fullPath?: string; file?: string }, opts: ChubImportOptions): ChubImportResult {
  const doc = map.savePreset(p, src)
  const notes = [`Saved as the preset “${doc.name}” for your stories’ AI model settings.`]
  if (opts.adventureId) {
    map.applyPreset(opts.adventureId, doc)
    notes.push('Applied to this adventure’s samplers and lengths (its prompts are in the preset, to use if you want them).')
  }
  if (doc.system || doc.postHistory) notes.push('The preset’s prompts are kept with it; stories’ own AI Instructions stay as they are.')
  return { presetName: doc.name, presetId: doc.id, notes }
}

function adventureFromLines(title: string, lines: { role: 'user' | 'character' | 'system'; name?: string; text: string; alternates?: string[] }[], scenario?: Scenario, chub?: import('@shared/chub').ChubLink): Adventure {
  const base: Scenario = scenario ?? { id: '', title, description: '', tags: [], createdAt: Date.now(), updatedAt: Date.now(), openingType: 'story', opening: '', choices: [], creatorFields: [], plot: { aiInstructions: '', plotEssentials: '', authorsNote: '', storySummary: '', thirdPerson: false, enabled: { storySummary: false, thirdPerson: false } }, cards: [] }
  const adv = map.adventureFromScenario(base, lines, chub)
  if (!scenario) delete adv.scenarioId
  adv.title = title
  return adv
}

async function importParsed(parsed: ParsedFile, opts: ChubImportOptions, file: string): Promise<ChubImportResult> {
  if (parsed.kind === 'character' && parsed.card) {
    const res = await importCard({ card: parsed.card, file, image: parsed.image }, opts)
    return { ...res, notes: [...parsed.notes, ...res.notes] }
  }
  if (parsed.kind === 'lorebook' && parsed.book) return importBook(parsed.book, { file }, opts)
  if (parsed.kind === 'preset' && parsed.preset) return importPreset(parsed.preset, { file }, opts)
  if (parsed.kind === 'chat' && parsed.chat) {
    const adv = adventureFromLines(parsed.name, parsed.chat.lines, undefined, { file, importedAt: Date.now() })
    if (opts.nsfw) adv.nsfw = true
    db('adventures').put(adv)
    return { adventureId: adv.id, notes: [`${adv.actions.length} messages became the adventure’s story so far.`, 'A chat file has no character card: add their card to the adventure for the full story setup.'] }
  }
  throw new Error('Nothing in that file to import.')
}

async function importFromChub(kind: ChubKind, fullPath: string, opts: ChubImportOptions): Promise<ChubImportResult> {
  if (kind === 'stage') throw new Error('Stages are Chub’s JavaScript add-ons — Stitch can’t run them. Import the characters or lorebooks the stage links to instead.')
  if (kind === 'preset') {
    const { preset, item } = await api.presetFromChub(fullPath)
    return importPreset(preset, { fullPath: item.fullPath }, opts)
  }
  if (kind === 'lorebook') {
    const node = await api.fetchNode('lorebook', fullPath)
    const b = readBook({ node })
    if (!b) throw new Error('That lorebook has no entries Stitch can read.')
    const item = api.itemFromNode(node, 'lorebook')
    const image = await api.downloadPicture(node, 'lorebook')
    return importBook(b.book, { chub: item, image: image ?? undefined }, opts)
  }
  if (kind === 'chat') {
    const det = await api.chatDetails(fullPath)
    const node = det.node as { chat?: Record<string, unknown>; path?: { bot: boolean; text: string; alternates: string[] }[] }
    const ch = node.chat && typeof node.chat.characters === 'object' ? (node.chat.characters as Record<string, unknown>) : null
    const charPath = ch && typeof ch.full_path === 'string' ? ch.full_path : det.item.character
    // Chat texts can still hold {{char}} (the greeting especially); {{user}} becomes the player with the adventure.
    const who = ch && typeof ch.name === 'string' && ch.name.trim() ? ch.name.trim() : 'Character'
    const lines = (node.path ?? []).filter((p) => p.text).map((p) => ({ role: (p.bot ? 'character' : 'user') as 'character' | 'user', text: fillChar(p.text, who), alternates: p.alternates.map((a) => fillChar(a, who)) }))
    const notes: string[] = []
    let scenario: Scenario | undefined
    let link: import('@shared/chub').ChubLink = { fullPath: det.item.fullPath, id: det.item.id, kind: 'chat', importedAt: Date.now() }
    if (charPath) {
      try {
        const cnode = await api.fetchNode('character', charPath)
        const card = cardFromChubNode(cnode)
        if (card) {
          const item = api.itemFromNode(cnode, 'character')
          const image = await api.downloadPicture(cnode, 'character')
          const cover = await map.savePicture(image ?? undefined, `${item.name} cover`)
          const s = map.scenarioFromCard({ card, chub: item, image: image ?? undefined }, { greeting: 0, coverAssetId: cover, nsfw: opts.nsfw ?? (det.item.nsfw || undefined) })
          map.persistScenario(s)
          scenario = s.scenario
          link = { ...link, card, base: s.scenario.chub?.base, entries: s.scenario.chub?.entries }
          // Chats already begin with the greeting: its text comes from the chat itself.
          notes.push(`The story setup comes from ${item.name}’s card (also saved as a scenario).`)
        }
      } catch (err) {
        notes.push(`${det.item.name}: the character’s card couldn’t be loaded (${err instanceof Error ? err.message : String(err)}); only the messages came across.`)
      }
    }
    const adv = adventureFromLines(det.item.name, lines, scenario, link)
    if (opts.nsfw ?? (det.item.nsfw || scenario?.nsfw)) adv.nsfw = true
    db('adventures').put(adv)
    return { adventureId: adv.id, scenarioId: scenario?.id, notes: [`${adv.actions.length} messages became the adventure’s story so far (other swipes are kept as alternates).`, ...notes] }
  }
  const node = await api.fetchNode('character', fullPath)
  const card = cardFromChubNode(node)
  if (!card) throw new Error('That character has no definition Stitch can read.')
  const item = api.itemFromNode(node, 'character')
  const wantsBooks = opts.as !== 'character' || !!target(opts)
  const [image, linked] = await Promise.all([api.downloadPicture(node, 'character'), wantsBooks ? api.linkedLorebooks(node) : Promise.resolve([])])
  const res = await importCard({ card, chub: item, image: image ?? undefined, linked }, opts)
  if (!image) res.notes.push('Chub didn’t send a picture for this character.')
  return res
}

// ─── Exporting ───────────────────────────────────────────────────────────────

interface Resolved {
  card?: TavernCard
  book?: CharacterBook
  imageAsset?: ID
  title: string
  notes: string
  save: (uploaded: { fullPath: string; id?: string }) => void
}

function childrenOf(s: Scenario): Scenario[] {
  return s.choices.map((c) => db('scenarios').get(c)).filter((c): c is Scenario => !!c)
}

function resolveSource(src: ChubSource): Resolved {
  // After the upload only the link changes, on the doc as it is then (a still or sheet panel that landed meanwhile stays).
  const stamp = <T extends { chub?: import('@shared/chub').ChubLink }>(col: 'characters' | 'scenarios' | 'adventures', doc: T & { id: ID }) => (u: { fullPath: string; id?: string }) => {
    const cur = db(col).get(doc.id) as (T & { id: ID }) | null
    if (!cur) return
    db(col).patch(doc.id, { chub: { ...(cur.chub ?? { importedAt: Date.now() }), uploaded: { ...u, at: Date.now() } } } as never)
  }
  if (src.cards) {
    const doc = src.cards.from === 'adventure' ? db('adventures').get(src.cards.id) : db('scenarios').get(src.cards.id)
    if (!doc) throw new Error('That story is gone.')
    const ids = src.cards.cardIds
    const cards = ids?.length ? doc.cards.filter((c) => ids.includes(c.id)) : doc.cards
    const scenarioLink = 'scenarioId' in doc && doc.scenarioId ? db('scenarios').get(doc.scenarioId)?.chub : undefined
    const link = doc.chub?.entries ? doc.chub : scenarioLink ?? doc.chub
    const book = map.bookFromCards(cards, link, doc.title, { name: `${doc.title} lore` })
    if (!link?.card && !link?.book) book.name = `${doc.title} lore`
    return { book, imageAsset: doc.coverAssetId, title: book.name || doc.title, notes: doc.description, save: src.cards.from === 'adventure' ? stamp('adventures', doc as Adventure) : stamp('scenarios', doc as Scenario) }
  }
  if (src.characterId) {
    const c = db('characters').get(src.characterId)
    if (!c) throw new Error('That character is gone.')
    return { card: map.cardFromCharacter(c), imageAsset: c.referenceAssetId, title: c.name, notes: '', save: stamp('characters', c) }
  }
  if (src.scenarioId) {
    const s = db('scenarios').get(src.scenarioId)
    if (!s) throw new Error('That scenario is gone.')
    return { card: map.cardFromStory(s, childrenOf(s)), imageAsset: s.coverAssetId, title: s.title, notes: s.description, save: stamp('scenarios', s) }
  }
  if (src.adventureId) {
    const a = db('adventures').get(src.adventureId)
    if (!a) throw new Error('That adventure is gone.')
    const scen = a.scenarioId ? db('scenarios').get(a.scenarioId) : null
    return { card: map.cardFromStory(a, [], scen?.chub), imageAsset: a.coverAssetId ?? scen?.coverAssetId, title: a.title, notes: a.description, save: stamp('adventures', a) }
  }
  throw new Error('Nothing to export.')
}

async function exportFile(src: ChubSource, dest: string, format: 'png' | 'json' | 'charx' | 'lorebook'): Promise<void> {
  const r = resolveSource(src)
  if (format === 'lorebook') {
    const book = r.book ?? r.card?.data.character_book
    if (!book?.entries.length) throw new Error('There are no story cards / lore entries to export.')
    writeFileSync(dest, JSON.stringify(bookToWorldInfo(book), null, 2))
    return
  }
  if (!r.card) throw new Error('Story cards export as a lorebook (JSON).')
  const card = r.card
  if (format === 'json') {
    writeFileSync(dest, JSON.stringify(card.spec === 'chara_card_v3' ? toV3(card) : toV2(card), null, 2))
    return
  }
  const png = (await pngOfAsset(r.imageAsset)) ?? placeholderPng()
  if (format === 'png') {
    writeFileSync(dest, writeCardPng(png, card))
    return
  }
  // CharX: card.json (V3) + the picture as the main icon.
  const v3 = toV3(card)
  const data = v3.data as unknown as Record<string, unknown>
  const assets = Array.isArray(data.assets) ? (data.assets as Record<string, unknown>[]).filter((a) => typeof a.uri === 'string' && /^(https?:|ccdefault:)/.test(a.uri as string)) : []
  data.assets = [{ type: 'icon', uri: 'embeded://assets/icon/images/main.png', name: 'main', ext: 'png' }, ...assets.filter((a) => a.type !== 'icon')]
  await writeZipFile(dest, [
    { name: 'card.json', data: Buffer.from(JSON.stringify(v3, null, 2), 'utf8') },
    { name: 'assets/icon/images/main.png', data: png }
  ])
}

async function upload(src: ChubSource, meta: ChubUploadMeta): Promise<ChubItem> {
  const r = resolveSource(src)
  if (!r.card && !r.book?.entries.length) throw new Error('There are no story cards / lore entries to upload.')
  const png = await pngOfAsset(r.imageAsset)
  const existing = meta.fullPath ? { fullPath: meta.fullPath } : undefined
  const item = r.card ? await api.uploadCharacter(r.card, png ?? (src.characterId ? undefined : placeholderPng()), meta, existing) : await api.uploadLorebook(r.book!, png, meta, r.notes, existing)
  r.save({ fullPath: item.fullPath, id: item.id || undefined })
  return item
}

// ─── Channels ────────────────────────────────────────────────────────────────

export function registerChub(): void {
  handle('chub:status', (refresh) => getStatus(!!refresh))
  handle('chub:signIn', async (cred) => {
    if (cred.apiKey?.trim()) await signInKey(cred.apiKey)
    else if (cred.username || cred.password) throw new Error('Chub doesn’t offer password sign-in to other apps. Use “Sign in with Chub” (it opens chub.ai), or paste your Chub API key.')
    else await signInOAuth(cred.method ?? 'browser')
    clearRecommendations()
    noteReachable('yes')
    return status()
  })
  handle('chub:cancelSignIn', () => cancelSignIn())
  handle('chub:signOut', async () => {
    await signOut()
    clearRecommendations()
    return status()
  })
  handle('chub:setNsfw', async (on) => {
    saveChubState({ nsfw: !!on })
    clearRecommendations()
    if (on && signedIn()) await loadAccount(true).catch(() => {})
    statusChanged()
    return status()
  })
  handle('chub:search', (q) => api.search(q))
  handle('chub:recommended', (opts) => recommended(opts))
  handle('chub:details', async (kind, fullPath) => {
    const d = await api.details(kind, fullPath)
    delete d.node
    return d
  })
  handle('chub:import', (kind, fullPath, opts) => importFromChub(kind, fullPath, opts))
  handle('chub:readFile', async (path) => fileDetails(path, await readFile(path)))
  handle('chub:importFile', async (path, opts) => importParsed(await readFile(path), opts, path))
  handle('chub:exportFile', (source, dest, format) => exportFile(source, dest, format))
  handle('chub:upload', (source, meta) => upload(source, meta))
  handle('chub:favorite', (kind, fullPath, on) => api.favorite(kind, fullPath, on))
  handle('chub:tags', (opts) => api.popularTags(opts ?? {}))
}

export { readFile as readCardFile, importParsed, importFromChub, exportFile, fileDetails, status as chubStatus, placeholderPng }
