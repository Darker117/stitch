// Tavern card files and their neighbours, read and written without Chub: character cards (PNG with `chara` V2 /
// `ccv3` V3 text chunks, plain JSON V1/V2/V3, CharX zips), lorebooks (V2 character books, V3 `lorebook_v3`,
// SillyTavern world info, Agnai memory books, NovelAI, RisuAI, Chub's own JSON), generation presets (Chub,
// SillyTavern text-completion and chat-completion presets) and SillyTavern chat logs (.jsonl). Pure Node.
import { PARAM_SPECS, type LlmParamKey } from '@shared/llm-params'
import type { CharacterBook, CharacterBookEntry, ChubPreset, TavernCard, TavernCardData } from '@shared/chub'
import { isPng, readTextChunks, setTextChunks } from './png'

type Obj = Record<string, unknown>

export type CardFormat =
  | 'png-v2'
  | 'png-v3'
  | 'json-v1'
  | 'json-v2'
  | 'json-v3'
  | 'charx'
  | 'chub-json'
  | 'lorebook-v2'
  | 'lorebook-v3'
  | 'st-worldinfo'
  | 'agnai-memory'
  | 'novelai-lorebook'
  | 'risu-lorebook'
  | 'st-textgen-preset'
  | 'st-chat-preset'
  | 'chub-preset'
  | 'st-chat'

export interface ParsedPreset extends ChubPreset {
  responseLength?: number
  contextLength?: number
  authorsNote?: string
}

export interface ChatLine {
  role: 'user' | 'character' | 'system'
  name?: string
  text: string
  /** Other swipes / regenerations of this message. */
  alternates?: string[]
}

export interface ParsedFile {
  kind: 'character' | 'lorebook' | 'preset' | 'chat'
  format: CardFormat
  /** The card as the file has it (a V1 card is upgraded to V2); kept on Stitch docs for a faithful export. */
  card?: TavernCard
  book?: CharacterBook
  preset?: ParsedPreset
  chat?: { character?: string; user?: string; lines: ChatLine[] }
  image?: { data: Buffer; ext: string }
  /** Anything worth telling the user ("V3 assets other than the icon stay behind"…). */
  notes: string[]
  /** Name to show when the file has no better one. */
  name: string
}

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : [])
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

// ─── Character cards ─────────────────────────────────────────────────────────

const V2_KEYS: (keyof TavernCardData)[] = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'alternate_greetings', 'tags', 'creator', 'character_version', 'extensions']

/** A card's data with every V2 field present and typed (unknown fields kept). */
export function cardData(raw: Obj): TavernCardData {
  const d: TavernCardData = {
    ...(raw as Partial<TavernCardData>),
    name: str(raw.name),
    description: str(raw.description),
    personality: str(raw.personality),
    scenario: str(raw.scenario),
    first_mes: str(raw.first_mes),
    mes_example: str(raw.mes_example),
    creator_notes: str(raw.creator_notes),
    system_prompt: str(raw.system_prompt),
    post_history_instructions: str(raw.post_history_instructions),
    alternate_greetings: strs(raw.alternate_greetings),
    tags: strs(raw.tags),
    creator: str(raw.creator),
    character_version: str(raw.character_version),
    extensions: isObj(raw.extensions) ? raw.extensions : {}
  }
  const book = raw.character_book ? readBook(raw.character_book) : null
  if (book) d.character_book = book.book
  else delete d.character_book
  return d
}

/** The card with every V2 field filled (what mapping reads). `raw` stays as the file had it. */
export function normalizeCard(card: TavernCard): TavernCard {
  return { spec: card.spec === 'chara_card_v3' ? 'chara_card_v3' : 'chara_card_v2', spec_version: str(card.spec_version) || (card.spec === 'chara_card_v3' ? '3.0' : '2.0'), data: cardData(card.data as unknown as Obj) }
}

/** V1 (TavernAI / Pygmalion) → V2. */
function upgradeV1(o: Obj): TavernCard {
  const data: Obj = {
    name: o.name ?? o.char_name,
    description: o.description ?? o.char_persona,
    personality: o.personality ?? '',
    scenario: o.scenario ?? o.world_scenario,
    first_mes: o.first_mes ?? o.char_greeting,
    mes_example: o.mes_example ?? o.example_dialogue,
    creator_notes: o.creatorcomment ?? o.creator_notes ?? '',
    system_prompt: '',
    post_history_instructions: '',
    alternate_greetings: [],
    tags: o.tags ?? [],
    creator: o.creator ?? '',
    character_version: '',
    extensions: isObj(o.extensions) ? o.extensions : {}
  }
  if (typeof o.talkativeness === 'string' || typeof o.fav === 'boolean') (data.extensions as Obj).talkativeness ??= o.talkativeness
  return { spec: 'chara_card_v2', spec_version: '2.0', data: cardData(data) }
}

/** Is this JSON a character card (any version)? Returns it as a V2/V3 card, the data as the file had it. */
export function asCard(o: unknown): { card: TavernCard; format: CardFormat } | null {
  if (!isObj(o)) return null
  if ((o.spec === 'chara_card_v2' || o.spec === 'chara_card_v3') && isObj(o.data)) {
    const v3 = o.spec === 'chara_card_v3'
    return { card: { spec: o.spec, spec_version: str(o.spec_version) || (v3 ? '3.0' : '2.0'), data: o.data as unknown as TavernCardData }, format: v3 ? 'json-v3' : 'json-v2' }
  }
  // Some exports wrap V2 data without a spec, or put a card under `data` / `character`.
  if (isObj(o.data) && typeof o.data.name === 'string' && ('first_mes' in o.data || 'description' in o.data)) return { card: { spec: 'chara_card_v2', spec_version: '2.0', data: o.data as unknown as TavernCardData }, format: 'json-v2' }
  if (typeof (o.name ?? o.char_name) === 'string' && ('first_mes' in o || 'char_greeting' in o || 'char_persona' in o || ('description' in o && 'personality' in o))) return { card: upgradeV1(o), format: 'json-v1' }
  return null
}

function decodeCardText(text: string): unknown {
  const t = text.trim()
  if (t.startsWith('{')) return JSON.parse(t)
  return JSON.parse(Buffer.from(t, 'base64').toString('utf8'))
}

/** A card PNG: `ccv3` (V3) wins over `chara` (V2), as the V3 spec asks. */
export function readCardPng(buf: Buffer): ParsedFile {
  const text = readTextChunks(buf)
  const notes: string[] = []
  for (const key of ['ccv3', 'chara'] as const) {
    const t = text.get(key)
    if (!t) continue
    try {
      const found = asCard(decodeCardText(t))
      if (!found) continue
      if ([...text.keys()].some((k) => k.startsWith('chara-ext-asset_'))) notes.push('The card’s embedded extra assets (expressions, backgrounds) stay in the file; Stitch keeps the main picture.')
      return { kind: 'character', format: key === 'ccv3' ? 'png-v3' : 'png-v2', card: found.card, image: { data: buf, ext: 'png' }, notes, name: str(found.card.data.name) }
    } catch {
      notes.push(`The PNG’s ${key} chunk could not be read.`)
    }
  }
  throw new Error(notes[0] ?? 'This PNG has no character card inside (no chara / ccv3 data).')
}

/** The card as V2 (for `chara` and V2 JSON): V3-only fields dropped, the rest as is. */
export function toV2(card: TavernCard): TavernCard {
  const data = { ...(card.data as unknown as Obj) }
  for (const k of ['assets', 'group_only_greetings', 'nickname', 'creator_notes_multilingual', 'source', 'creation_date', 'modification_date']) delete data[k]
  return { spec: 'chara_card_v2', spec_version: '2.0', data: cardData(data) }
}

/** The card as V3 (for `ccv3`, V3 JSON and CharX). */
export function toV3(card: TavernCard, extra: Obj = {}): TavernCard {
  const src = card.data as unknown as Obj
  const data: Obj = { ...src, ...extra }
  if (!Array.isArray(data.group_only_greetings)) data.group_only_greetings = []
  const out = cardData(data) as unknown as Obj
  // cardData keeps unknown V3 fields; make sure the V3 ones it doesn't know survive.
  for (const k of ['assets', 'nickname', 'creator_notes_multilingual', 'source', 'creation_date', 'modification_date', 'group_only_greetings']) if (k in data) out[k] = data[k]
  return { spec: 'chara_card_v3', spec_version: card.spec === 'chara_card_v3' ? str(card.spec_version) || '3.0' : '3.0', data: out as unknown as TavernCardData }
}

/** Put a card into a PNG: `chara` (V2) always, `ccv3` (V3) too unless `v2only`. */
export function writeCardPng(image: Buffer, card: TavernCard, opts: { v2only?: boolean } = {}): Buffer {
  if (!isPng(image)) throw new Error('A card picture must be a PNG')
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o), 'utf8').toString('base64')
  return setTextChunks(image, { chara: b64(toV2(card)), ccv3: opts.v2only ? null : b64(toV3(card)) })
}

/** Remove a card from a PNG (a portrait saved into the library shouldn't carry it). */
export function stripCardPng(image: Buffer): Buffer {
  return isPng(image) ? setTextChunks(image, { chara: null, ccv3: null }) : image
}

// ─── Lorebooks ───────────────────────────────────────────────────────────────

function entryFromV2(e: Obj): CharacterBookEntry {
  const ext = isObj(e.extensions) ? e.extensions : {}
  const out: CharacterBookEntry = {
    ...(e as Partial<CharacterBookEntry>),
    keys: strs(e.keys ?? e.key),
    content: str(e.content),
    enabled: e.enabled !== false,
    insertion_order: num(e.insertion_order) ?? 100,
    extensions: ext
  }
  if (e.secondary_keys !== undefined) out.secondary_keys = strs(e.secondary_keys)
  return out
}

/** SillyTavern world info entry → V2 book entry (as SillyTavern converts them). */
function entryFromSt(e: Obj, i: number): CharacterBookEntry {
  const pos = num(e.position) ?? 0
  const known = new Set(['uid', 'key', 'keysecondary', 'comment', 'content', 'constant', 'selective', 'order', 'disable', 'position', 'extensions'])
  const ext: Obj = { ...(isObj(e.extensions) ? e.extensions : {}) }
  const rename: Record<string, string> = {
    excludeRecursion: 'exclude_recursion',
    preventRecursion: 'prevent_recursion',
    delayUntilRecursion: 'delay_until_recursion',
    displayIndex: 'display_index',
    groupOverride: 'group_override',
    groupWeight: 'group_weight',
    scanDepth: 'scan_depth',
    matchWholeWords: 'match_whole_words',
    useGroupScoring: 'use_group_scoring',
    caseSensitive: 'case_sensitive',
    automationId: 'automation_id'
  }
  for (const [k, v] of Object.entries(e)) if (!known.has(k)) ext[rename[k] ?? k] = v
  ext.position = pos
  const out: CharacterBookEntry = {
    id: num(e.uid) ?? i,
    keys: strs(e.key),
    secondary_keys: strs(e.keysecondary),
    comment: str(e.comment),
    content: str(e.content),
    constant: !!e.constant,
    selective: e.selective !== false,
    insertion_order: num(e.order) ?? 100,
    enabled: !e.disable,
    position: pos === 0 ? 'before_char' : 'after_char',
    extensions: ext
  }
  if (typeof e.caseSensitive === 'boolean') out.case_sensitive = e.caseSensitive
  return out
}

/** V2 entry → SillyTavern world info entry. */
function entryToSt(e: CharacterBookEntry, uid: number): Obj {
  const ext = isObj(e.extensions) ? e.extensions : {}
  const pick = (k: string, d: unknown): unknown => (ext[k] !== undefined ? ext[k] : d)
  return {
    uid,
    key: e.keys,
    keysecondary: e.secondary_keys ?? [],
    comment: e.comment || e.name || '',
    content: e.content,
    constant: !!e.constant,
    vectorized: !!pick('vectorized', false),
    selective: e.selective !== false,
    selectiveLogic: pick('selectiveLogic', 0),
    addMemo: true,
    order: e.insertion_order,
    position: typeof ext.position === 'number' ? ext.position : e.position === 'before_char' ? 0 : 1,
    disable: !e.enabled,
    excludeRecursion: !!pick('exclude_recursion', false),
    preventRecursion: !!pick('prevent_recursion', false),
    delayUntilRecursion: !!pick('delay_until_recursion', false),
    probability: pick('probability', 100),
    useProbability: pick('useProbability', true),
    depth: pick('depth', 4),
    group: pick('group', ''),
    groupOverride: !!pick('group_override', false),
    groupWeight: pick('group_weight', 100),
    scanDepth: pick('scan_depth', null),
    caseSensitive: e.case_sensitive ?? pick('case_sensitive', null),
    matchWholeWords: pick('match_whole_words', null),
    useGroupScoring: pick('use_group_scoring', null),
    automationId: pick('automation_id', ''),
    role: pick('role', null),
    sticky: pick('sticky', 0),
    cooldown: pick('cooldown', 0),
    delay: pick('delay', 0),
    displayIndex: pick('display_index', uid)
  }
}

/** Any lorebook JSON we know → a V2 character book. */
export function readBook(o: unknown): { book: CharacterBook; format: CardFormat } | null {
  if (!isObj(o)) return null
  // V3 standalone lorebook.
  if (o.spec === 'lorebook_v3' && isObj(o.data)) {
    const r = readBook(o.data)
    return r ? { book: r.book, format: 'lorebook-v3' } : null
  }
  // Chub project JSON (a lorebook or a character with an embedded book).
  const node = isObj(o.node) ? o.node : null
  const def = node && isObj(node.definition) ? node.definition : isObj(o.definition) ? o.definition : null
  if (def && isObj(def.embedded_lorebook)) {
    const r = readBook(def.embedded_lorebook)
    if (r) return { book: { ...r.book, name: r.book.name || str(def.name) || str(node?.name) }, format: 'chub-json' }
  }
  // Agnai memory book.
  if (o.kind === 'memory' && Array.isArray(o.entries)) {
    const entries = (o.entries as Obj[]).filter(isObj).map((e, i) => ({
      id: i,
      keys: strs(e.keywords),
      content: str(e.entry),
      name: str(e.name),
      comment: str(e.name),
      enabled: e.enabled !== false,
      insertion_order: num(e.priority) ?? 100,
      priority: num(e.weight),
      extensions: { weight: e.weight }
    }))
    return { book: { name: str(o.name), description: str(o.description), entries, extensions: {} }, format: 'agnai-memory' }
  }
  // NovelAI.
  if (o.lorebookVersion !== undefined && Array.isArray(o.entries)) {
    const entries = (o.entries as Obj[]).filter(isObj).map((e, i) => ({
      id: i,
      keys: strs(e.keys),
      content: str(e.text),
      name: str(e.displayName),
      comment: str(e.displayName),
      enabled: e.enabled !== false,
      insertion_order: num((e.contextConfig as Obj | undefined)?.budgetPriority) ?? 100,
      constant: !!e.forceActivation,
      extensions: { novelai: e }
    }))
    return { book: { name: 'NovelAI lorebook', entries, extensions: {} }, format: 'novelai-lorebook' }
  }
  // RisuAI.
  if (o.type === 'risu' && Array.isArray(o.data)) {
    const entries = (o.data as Obj[]).filter(isObj).map((e, i) => ({
      id: i,
      keys: strs(e.key),
      secondary_keys: strs(e.secondkey),
      content: str(e.content),
      name: str(e.comment),
      comment: str(e.comment),
      enabled: true,
      insertion_order: num(e.insertorder) ?? 100,
      constant: !!e.alwaysActive,
      selective: !!e.selective,
      extensions: { risu: { mode: e.mode } }
    }))
    return { book: { name: str(o.name) || 'RisuAI lorebook', entries, extensions: {} }, format: 'risu-lorebook' }
  }
  if (!('entries' in o)) return null
  const rawEntries = Array.isArray(o.entries) ? (o.entries as unknown[]) : isObj(o.entries) ? Object.values(o.entries) : null
  if (!rawEntries) return null
  const list = rawEntries.filter(isObj)
  // SillyTavern world info: `key` / `keysecondary` / `uid` / `disable`.
  const st = list.some((e) => 'key' in e || 'uid' in e || 'disable' in e || 'keysecondary' in e) && !list.some((e) => 'keys' in e && 'insertion_order' in e)
  const entries = list.map((e, i) => (st ? entryFromSt(e, i) : entryFromV2(e)))
  const known = new Set(['entries', 'name', 'description', 'scan_depth', 'token_budget', 'recursive_scanning', 'extensions', 'originalData'])
  const book: CharacterBook = {
    name: str(o.name) || (isObj(o.originalData) ? str(o.originalData.name) : ''),
    description: str(o.description) || (isObj(o.originalData) ? str(o.originalData.description) : ''),
    entries,
    extensions: isObj(o.extensions) ? o.extensions : {}
  }
  const sd = num(o.scan_depth)
  if (sd !== undefined) book.scan_depth = sd
  const tb = num(o.token_budget)
  if (tb !== undefined) book.token_budget = tb
  if (typeof o.recursive_scanning === 'boolean') book.recursive_scanning = o.recursive_scanning
  // Keep top-level extras of a V2 book (not of ST files, whose settings are per app).
  if (!st) for (const [k, v] of Object.entries(o)) if (!known.has(k)) (book as unknown as Obj)[k] = v
  return { book, format: st ? 'st-worldinfo' : 'lorebook-v2' }
}

/** A book as a SillyTavern world info file (what SillyTavern, Chub and most tools import), with the V2 book as `originalData`. */
export function bookToWorldInfo(book: CharacterBook): Obj {
  const entries: Obj = {}
  book.entries.forEach((e, i) => (entries[String(i)] = entryToSt(e, i)))
  return { name: book.name ?? '', description: book.description ?? '', entries, originalData: book }
}

// ─── Presets ─────────────────────────────────────────────────────────────────

/** Chub keeps every preset setting as `{ value, inherited_from }`. */
function unwrap(v: unknown): unknown {
  if (isObj(v) && 'value' in v && ('inherited_from' in v || Object.keys(v).length === 1)) return v.value
  if (isObj(v)) {
    const out: Obj = {}
    for (const [k, x] of Object.entries(v)) out[k] = unwrap(x)
    return out
  }
  return v
}

/** Their name → Stitch's sampler key (`@shared/llm-params`). */
const SAMPLER_NAMES: Record<string, LlmParamKey> = {
  temp: 'temperature',
  temperature: 'temperature',
  top_p: 'topP',
  top_k: 'topK',
  min_p: 'minP',
  typical_p: 'typicalP',
  typical: 'typicalP',
  top_a: 'topA',
  nsigma: 'topNSigma',
  top_nsigma: 'topNSigma',
  rep_pen: 'repeatPenalty',
  repetition_penalty: 'repeatPenalty',
  rep_pen_range: 'repeatLastN',
  repetition_penalty_range: 'repeatLastN',
  presence_pen: 'presencePenalty',
  presence_penalty: 'presencePenalty',
  freq_pen: 'frequencyPenalty',
  frequency_penalty: 'frequencyPenalty',
  seed: 'seed',
  mirostat_mode: 'mirostat',
  mirostat_tau: 'mirostatTau',
  mirostat_eta: 'mirostatEta',
  dry_multiplier: 'dryMultiplier',
  dry_base: 'dryBase',
  dry_allowed_length: 'dryAllowedLength',
  dry_penalty_last_n: 'dryPenaltyLastN',
  xtc_probability: 'xtcProbability',
  xtc_threshold: 'xtcThreshold'
}

function mapSamplers(src: Obj, out: Record<string, number | string | boolean>): void {
  for (const [name, raw] of Object.entries(src)) {
    const key = SAMPLER_NAMES[name]
    const v = num(raw)
    if (!key || v === undefined) continue
    if (key === 'seed' && v < 0) continue
    const spec = PARAM_SPECS.find((s) => s.key === key)
    out[key] = spec ? Math.min(spec.max, Math.max(spec.min, v)) : v
  }
}

function presetName(o: Obj, fallback: string): string {
  return str(o.name) || str(o.preset_name) || fallback
}

/** A Chub / SillyTavern preset → Stitch's sampler names, response length, context and prompts. */
export function readPreset(o: unknown, fallbackName = 'Imported preset'): { preset: ParsedPreset; format: CardFormat } | null {
  if (!isObj(o)) return null
  // Chub: `{ node: { definition: { definition: { config } } } }`, `{ definition: { config } }` or `{ config }`.
  const node = isObj(o.node) ? o.node : null
  const outerDef = node && isObj(node.definition) ? node.definition : isObj(o.definition) ? o.definition : null
  const inner = outerDef && isObj(outerDef.definition) ? outerDef.definition : outerDef
  const configRaw = inner && isObj(inner.config) ? inner.config : isObj(o.config) ? o.config : null
  if (configRaw) {
    const config = unwrap(configRaw) as Obj
    const gen = isObj(config.generation_settings) ? config.generation_settings : {}
    const params: Record<string, number | string | boolean> = {}
    mapSamplers(gen, params)
    const note = isObj(config.prompt_note) ? str(config.prompt_note.note) : ''
    const preset: ParsedPreset = {
      name: str(outerDef?.name) || str(node?.name) || presetName(o, fallbackName),
      params,
      source: 'chub'
    }
    const system = str(config.jailbreak_prompt) || str(config.system_prompt)
    if (system.trim()) preset.system = system
    const post = str(config.post_history_instructions)
    if (post.trim()) preset.postHistory = post
    if (note.trim()) preset.authorsNote = note
    const resp = num(gen.max_new_token ?? gen.max_new_tokens)
    if (resp) preset.responseLength = resp
    const ctx = num(gen.context_length ?? gen.max_context_length)
    if (ctx) preset.contextLength = ctx
    return { preset, format: 'chub-preset' }
  }
  // SillyTavern chat-completion preset (OpenAI, Claude, OpenRouter…).
  if ('openai_max_tokens' in o || 'openai_max_context' in o || Array.isArray(o.prompts) || 'chat_completion_source' in o) {
    const params: Record<string, number | string | boolean> = {}
    mapSamplers(o, params)
    const preset: ParsedPreset = { name: presetName(o, fallbackName), params, source: 'sillytavern' }
    const prompts = Array.isArray(o.prompts) ? (o.prompts as Obj[]).filter(isObj) : []
    const prompt = (id: string): string => str(prompts.find((p) => p.identifier === id)?.content)
    const system = prompt('main') || str(o.main_prompt)
    if (system.trim()) preset.system = system
    const post = prompt('jailbreak') || str(o.jailbreak_prompt) || prompt('postHistoryInstructions')
    if (post.trim()) preset.postHistory = post
    const resp = num(o.openai_max_tokens)
    if (resp) preset.responseLength = resp
    const ctx = num(o.openai_max_context)
    if (ctx) preset.contextLength = ctx
    return { preset, format: 'st-chat-preset' }
  }
  // SillyTavern / KoboldAI text-completion preset.
  if (['temp', 'rep_pen', 'genamt', 'top_k', 'min_p', 'typical_p', 'dry_multiplier', 'xtc_probability'].some((k) => k in o) && !('first_mes' in o) && !('entries' in o)) {
    const params: Record<string, number | string | boolean> = {}
    mapSamplers(o, params)
    if (!Object.keys(params).length) return null
    const preset: ParsedPreset = { name: presetName(o, fallbackName), params, source: 'sillytavern' }
    const resp = num(o.genamt)
    if (resp) preset.responseLength = resp
    const ctx = num(o.max_length)
    if (ctx) preset.contextLength = ctx
    return { preset, format: 'st-textgen-preset' }
  }
  return null
}

/** A preset as a SillyTavern text-completion preset (what other apps read back). */
export function presetToJson(p: ChubPreset & { responseLength?: number; contextLength?: number }): Obj {
  const back: Partial<Record<LlmParamKey, string>> = {}
  for (const [name, key] of Object.entries(SAMPLER_NAMES)) if (!back[key]) back[key] = name
  // Their preferred names for the text-completion file.
  Object.assign(back, { temperature: 'temp', repeatPenalty: 'rep_pen', repeatLastN: 'rep_pen_range', presencePenalty: 'presence_pen', frequencyPenalty: 'freq_pen', mirostat: 'mirostat_mode' })
  const out: Obj = { name: p.name }
  for (const [k, v] of Object.entries(p.params)) {
    const name = back[k as LlmParamKey]
    if (name) out[name] = v
  }
  if (p.responseLength) out.genamt = p.responseLength
  if (p.contextLength) out.max_length = p.contextLength
  return out
}

// ─── SillyTavern chat logs ───────────────────────────────────────────────────

export function readStChat(text: string): { character?: string; user?: string; lines: ChatLine[] } | null {
  const rows = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (rows.length < 2) return null
  const parsed: Obj[] = []
  for (const r of rows) {
    try {
      const o = JSON.parse(r)
      if (isObj(o)) parsed.push(o)
    } catch {
      return null
    }
  }
  const head = parsed[0]
  if (!('user_name' in head || 'character_name' in head || 'chat_metadata' in head)) return null
  const lines: ChatLine[] = []
  for (const m of parsed.slice(1)) {
    if (typeof m.mes !== 'string') continue
    const swipes = strs(m.swipes)
    const pick = num(m.swipe_id) ?? 0
    lines.push({
      role: m.is_system ? 'system' : m.is_user ? 'user' : 'character',
      name: str(m.name) || undefined,
      text: m.mes,
      alternates: swipes.length > 1 ? swipes.filter((_, i) => i !== pick) : undefined
    })
  }
  return { character: str(head.character_name) || undefined, user: str(head.user_name) || undefined, lines }
}

// ─── Any file ────────────────────────────────────────────────────────────────

/** What a JSON value is: a card, a lorebook, a preset or a Chub project. */
export function parseJson(o: unknown, name = 'Imported'): ParsedFile {
  // Chub project JSON: `{ node }` from /api/<space>/<path>.
  if (isObj(o) && isObj(o.node) && isObj(o.node.definition)) {
    const node = o.node
    const space = str(node.projectSpace)
    if (space === 'presets') {
      const p = readPreset(o, str(node.name) || name)
      if (p) return { kind: 'preset', format: 'chub-preset', preset: p.preset, notes: [], name: p.preset.name }
    }
    if (space === 'lorebooks') {
      const b = readBook(o)
      if (b) return { kind: 'lorebook', format: 'chub-json', book: b.book, notes: [], name: b.book.name || str(node.name) || name }
    }
    const card = cardFromChubNode(node)
    if (card) return { kind: 'character', format: 'chub-json', card, notes: [], name: str(node.name) || card.data.name }
  }
  const card = asCard(o)
  if (card) return { kind: 'character', format: card.format, card: card.card, notes: [], name: str(card.card.data.name) || name }
  const book = readBook(o)
  if (book) return { kind: 'lorebook', format: book.format, book: book.book, notes: [], name: book.book.name || name }
  const preset = readPreset(o, name)
  if (preset) return { kind: 'preset', format: preset.format, preset: preset.preset, notes: [], name: preset.preset.name }
  throw new Error('That file isn’t a character card, lorebook or preset Stitch knows.')
}

/** A card from Chub's project JSON (`/api/characters/<path>?full=true`): Chub's own field names mapped back to Tavern's. */
export function cardFromChubNode(node: Obj): TavernCard | null {
  const d = isObj(node.definition) ? node.definition : null
  if (!d) return null
  const fullPath = str(node.fullPath) || str(d.full_path)
  const author = fullPath.replace(/^(characters|lorebooks|presets|extensions)\//, '').split('/')[0] ?? ''
  const data: Obj = {
    name: str(d.name) || str(node.name),
    // Chub's "personality" is the Tavern description; "tavern_personality" the Tavern personality; "description" the creator's notes.
    description: str(d.personality),
    personality: str(d.tavern_personality),
    scenario: str(d.scenario),
    first_mes: str(d.first_message),
    mes_example: str(d.example_dialogs),
    creator_notes: str(d.description) || str(node.description),
    system_prompt: str(d.system_prompt),
    post_history_instructions: str(d.post_history_instructions),
    alternate_greetings: strs(d.alternate_greetings),
    tags: strs(node.topics),
    creator: author,
    character_version: 'main',
    extensions: isObj(d.extensions) ? d.extensions : {}
  }
  if (isObj(d.embedded_lorebook)) data.character_book = d.embedded_lorebook
  return { spec: 'chara_card_v2', spec_version: '2.0', data: cardData(data) }
}

function imageExt(buf: Buffer): string | null {
  if (isPng(buf)) return 'png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (buf.toString('latin1', 0, 3) === 'GIF') return 'gif'
  return null
}

export interface ZipReader {
  names: string[]
  read: (name: string) => Promise<Buffer>
}

/** A CharX (zip: card.json V3 + assets). */
export async function readCharx(zip: ZipReader): Promise<ParsedFile> {
  if (!zip.names.includes('card.json')) throw new Error('This CharX file has no card.json.')
  const found = asCard(JSON.parse((await zip.read('card.json')).toString('utf8')))
  if (!found) throw new Error('The CharX card.json isn’t a character card.')
  const notes: string[] = []
  const assets = Array.isArray((found.card.data as unknown as Obj).assets) ? ((found.card.data as unknown as Obj).assets as Obj[]).filter(isObj) : []
  let image: ParsedFile['image']
  const icons = assets.filter((a) => a.type === 'icon')
  const main = icons.find((a) => a.name === 'main') ?? icons[0]
  const uri = main ? str(main.uri) : ''
  const inZip = uri.startsWith('embeded://') ? uri.slice('embeded://'.length) : uri.startsWith('embedded://') ? uri.slice('embedded://'.length) : ''
  const candidates = [inZip, ...zip.names.filter((n) => /^assets\/icon\//i.test(n)), ...zip.names.filter((n) => /\.(png|jpe?g|webp)$/i.test(n))].filter(Boolean)
  for (const name of candidates) {
    if (!zip.names.includes(name)) continue
    const data = await zip.read(name)
    const ext = imageExt(data)
    if (ext) {
      image = { data, ext }
      break
    }
  }
  const others = assets.filter((a) => a !== main && str(a.uri).startsWith('embed'))
  if (others.length) notes.push(`${others.length} other asset${others.length === 1 ? '' : 's'} in the CharX (expressions, backgrounds…) stay in the file; Stitch keeps the main picture.`)
  if (zip.names.includes('module.risum')) notes.push('The RisuAI module inside (scripts, regex) isn’t used by Stitch.')
  return { kind: 'character', format: 'charx', card: found.card, image, notes, name: str(found.card.data.name) }
}

/** Read a file's bytes by what they are (PNG / JPEG-less card JSON / .jsonl chat). `name` is the file name. */
export function parseBytes(buf: Buffer, name: string): ParsedFile {
  if (isPng(buf)) return readCardPng(buf)
  const text = buf.toString('utf8').replace(/^﻿/, '')
  if (/\.jsonl$/i.test(name)) {
    const chat = readStChat(text)
    if (chat) return { kind: 'chat', format: 'st-chat', chat, notes: [], name: chat.character ? `Chat with ${chat.character}` : name }
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    const chat = readStChat(text)
    if (chat) return { kind: 'chat', format: 'st-chat', chat, notes: [], name: chat.character ? `Chat with ${chat.character}` : name }
    throw new Error('That file isn’t a card: not a PNG, JSON or CharX file.')
  }
  return parseJson(json, name.replace(/\.[^.]+$/, ''))
}

export { imageExt, V2_KEYS }
