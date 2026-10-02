// Chub.ai (characters, lorebooks, presets, chats, stages) and Tavern card files (V2 / V3 PNG, JSON, CharX).
// Main: services/chub (API client, sign-in, card files, mapping to Stitch). Renderer: features/chub + the
// Stories / Characters entry points. Chub can be unreachable (regional blocks, offline) — card files still work.
import type { ID } from './types'

export type ChubKind = 'character' | 'lorebook' | 'preset' | 'stage' | 'chat'

export interface ChubStatus {
  /** 'blocked' = Chub answered with its regional block; 'offline' = no answer. */
  reachable: 'yes' | 'blocked' | 'offline' | 'unknown'
  /** Shown as is when not reachable. */
  message?: string
  signedIn: boolean
  user?: { name: string; avatarUrl?: string }
  /** The account allows NSFW results (and the user switched them on in Stitch). */
  nsfw: boolean
  checkedAt?: number
}

/** How the user signs in (the fields the sign-in dialog offers are whatever Chub supports — see services/chub). */
export interface ChubCredentials {
  apiKey?: string
  username?: string
  password?: string
  /**
   * Added by services/chub. Without an API key: "Sign in with Chub" (OAuth 2 + PKCE). 'browser' (default) opens
   * chub.ai/oauth/authorize in the user's own browser (works with Google / Apple / GitHub accounts and an existing
   * chub.ai session); 'window' opens it in a Stitch window. Chub has no password sign-in for apps: username /
   * password are refused with a message.
   */
  method?: 'browser' | 'window'
}

export interface ChubSearch {
  kind: ChubKind
  query?: string
  tags?: string[]
  excludeTags?: string[]
  sort?: 'trending' | 'new' | 'top' | 'rating' | 'downloads' | 'favorites' | 'activity' | 'tokens'
  nsfw?: boolean
  page?: number
  perPage?: number
  /** Only the signed-in user's own items / favorites. */
  mine?: boolean
  favorites?: boolean
  /** Minimum tokens (skip empty cards). */
  minTokens?: number
  /** From the previous page's `ChubPage.cursor` (wins over `page`). */
  cursor?: string
  /** Added for the UI's filters (Chub: max_tokens, require_lore, require_alternate_greetings, require_images, max_days_ago). */
  maxTokens?: number
  /** Only characters with their own lorebook (or linked lorebooks). */
  hasLorebook?: boolean
  /** Only characters with alternate greetings. */
  hasGreetings?: boolean
  /** Only items with a gallery. */
  hasGallery?: boolean
  /** Only items created / updated within this many days. */
  maxDaysAgo?: number
  // Added by services/chub (Chub /search: inclusive_or, nsfl, require_example_dialogues, require_custom_prompt, username, asc).
  /** Tags match any instead of all. */
  anyTags?: boolean
  /** NSFL (gore / extreme) too — only honoured while NSFW is shown; blocked NSFW always blocks NSFL. */
  nsfl?: boolean
  /** Only characters with example dialogue / their own system prompt. */
  hasExamples?: boolean
  hasSystemPrompt?: boolean
  /** One creator's items (Chub username). */
  author?: string
  /** kind 'chat': the public chats of this character ('author/slug'); without it, the signed-in user's chats. */
  character?: string
  /** Oldest / lowest first. */
  asc?: boolean
}

/** A Chub tag for filter suggestions (`chub:tags`). */
export interface ChubTag {
  name: string
  /** How many public items on Chub carry it (the tag directory's count), when known. */
  count?: number
  nsfw?: boolean
}

export interface ChubItem {
  kind: ChubKind
  /** Chub's numeric id as a string. */
  id: string
  /** 'author/slug' — the stable address. */
  fullPath: string
  name: string
  tagline?: string
  /** Short plain-text description for cards. */
  description?: string
  avatarUrl?: string
  tags: string[]
  nsfw: boolean
  author: string
  stars?: number
  rating?: number
  downloads?: number
  favorites?: number
  tokens?: number
  createdAt?: number
  updatedAt?: number
  /** A character with its own lorebook, a gallery, or multiple greetings. */
  hasLorebook?: boolean
  hasGallery?: boolean
  greetings?: number
  /** Why it's recommended ("Fits your fantasy stories", "Trending"). */
  reason?: string
  // Added by services/chub:
  /** The item's page on chub.ai (fullPath never carries the 'lorebooks/' … namespace; chats: fullPath = the chat id). */
  url?: string
  ratingCount?: number
  /** Chats people had with it. */
  chats?: number
  /** In the signed-in user's favourites. */
  favorited?: boolean
  /** Chats: the character it's with ('author/slug'), and the message count. */
  character?: string
  messages?: number
}

export interface ChubPage {
  items: ChubItem[]
  page: number
  hasMore: boolean
  total?: number
  /** Chub reports at most 100 000 per search — the real total is higher. */
  totalCapped?: boolean
  /** Pass back as `ChubSearch.cursor` for the next page (search continues past Chub's 100 000 cap). */
  cursor?: string
}

// ─── Card formats (Tavern Character Card V2 / V3) ────────────────────────────

export interface CharacterBookEntry {
  keys: string[]
  secondary_keys?: string[]
  content: string
  enabled: boolean
  insertion_order: number
  case_sensitive?: boolean
  name?: string
  comment?: string
  priority?: number
  id?: number | string
  selective?: boolean
  constant?: boolean
  position?: 'before_char' | 'after_char' | string
  extensions?: Record<string, unknown>
}

export interface CharacterBook {
  name?: string
  description?: string
  scan_depth?: number
  token_budget?: number
  recursive_scanning?: boolean
  extensions?: Record<string, unknown>
  entries: CharacterBookEntry[]
}

/** The `data` of a V2/V3 card. */
export interface TavernCardData {
  name: string
  description: string
  personality: string
  scenario: string
  first_mes: string
  mes_example: string
  creator_notes: string
  system_prompt: string
  post_history_instructions: string
  alternate_greetings: string[]
  tags: string[]
  creator: string
  character_version: string
  character_book?: CharacterBook
  /** V3: greetings only for group chats, nickname, assets… (kept as is). */
  group_only_greetings?: string[]
  nickname?: string
  extensions: Record<string, unknown>
}

export interface TavernCard {
  spec: 'chara_card_v2' | 'chara_card_v3'
  spec_version: string
  data: TavernCardData
}

/** A generation preset (Chub / SillyTavern style) mapped onto Stitch's sampler names (`@shared/llm-params`). */
export interface ChubPreset {
  name: string
  params: Record<string, number | string | boolean>
  /** Prompt parts some presets carry (system / jailbreak / post-history). */
  system?: string
  postHistory?: string
  source?: string
}

/** Everything a details view needs. */
export interface ChubDetails {
  item: ChubItem
  card?: TavernCard
  book?: CharacterBook
  preset?: ChubPreset
  /** Chats: the messages (role + text). */
  messages?: { role: 'user' | 'character' | 'system'; name?: string; text: string }[]
  /** Stages are Chub's JS extensions — Stitch can't run them; linked characters/lorebooks are listed. */
  stage?: { description?: string; linked: ChubItem[] }
  /** Full description as Markdown (creator's page text). */
  longDescription?: string
  gallery?: string[]
  /** Lorebooks this character links to on Chub. */
  lorebooks?: ChubItem[]
  /** Where it came from when opened from a file. */
  file?: string
  /** Added by services/chub — files: the card's picture on disk (the PNG itself, or a CharX icon copied to a cache); show it with fileUrl(). */
  picture?: string
}

// ─── Into and out of Stitch ──────────────────────────────────────────────────

export interface ChubImportOptions {
  /**
   * character = a Stitch character (+ its portrait from the avatar); scenario = a story built from the card
   * (scenario text, greetings as openings, system prompt / post-history as instructions, example dialogue,
   * character book → story cards); both = the two, linked; cards = only the lorebook/character book → story cards.
   */
  as: 'character' | 'scenario' | 'both' | 'cards' | 'preset' | 'adventure'
  /** Add the result to this scenario / adventure (a story being edited or played): the character joins its cast, cards join its story cards. */
  scenarioId?: ID
  adventureId?: ID
  /** Which greeting opens the story (0 = first_mes). */
  greeting?: number
  /** Tag the new scenario / adventure NSFW (unset = when the Chub item or the card's tags mark it NSFW). */
  nsfw?: boolean
}

export interface ChubImportResult {
  characterId?: ID
  scenarioId?: ID
  adventureId?: ID
  /** Story card ids added. */
  cardIds?: string[]
  presetName?: string
  /** Added by services/chub: the saved preset (collection `storyPresets`). */
  presetId?: ID
  /** What was mapped how / left out ("Stages can't run in Stitch…"). */
  notes: string[]
}

/** What to export / upload from Stitch. */
export interface ChubSource {
  characterId?: ID
  scenarioId?: ID
  adventureId?: ID
  /** Story cards of a scenario/adventure → a lorebook. */
  cards?: { from: 'scenario' | 'adventure'; id: ID; cardIds?: string[] }
}

export interface ChubUploadMeta {
  name?: string
  tagline?: string
  tags: string[]
  nsfw: boolean
  public: boolean
  /** Update this existing Chub item instead of creating one. */
  fullPath?: string
}

// ─── Kept on Stitch docs (added by services/chub) ────────────────────────────

/**
 * Where a character / scenario / adventure came from (Chub or a card file), kept on the doc so an export or upload
 * is faithful: the original card travels back with Stitch's edits applied, and every field Stitch doesn't model
 * (extensions, V3 assets, entry settings…) comes back unchanged.
 */
export interface ChubLink {
  /** Chub address ('author/slug'; lorebooks and presets without their namespace) and numeric id. */
  fullPath?: string
  id?: string
  kind?: ChubKind
  /** The card file it came from. */
  file?: string
  /** The card as imported. */
  card?: TavernCard
  /** A lorebook imported on its own (no card). */
  book?: CharacterBook
  /** The Stitch fields as the import wrote them: an export uses the card's own fields where these weren't edited. */
  base?: Record<string, string>
  /** Story card id → the character book entry it came from. */
  entries?: Record<string, CharacterBookEntry>
  importedAt: number
  /** Last upload to Chub from Stitch. */
  uploaded?: { fullPath: string; id?: string; at: number }
  /** Chub marked the item NSFW. */
  nsfw?: boolean
}

/**
 * Lorebook behaviour of a story card (Tavern character books / SillyTavern world info). Cards from a book are
 * triggered by their keys only (not their name); the story engine (`stories/engine/context.ts`) honours these.
 */
export interface StoryCardLore {
  /** Secondary keys: with `selective` (default on when there are any) they must match too, combined by `logic`. */
  secondary?: string[]
  selective?: boolean
  /** 0 = AND ANY (default), 1 = NOT ALL, 2 = NOT ANY, 3 = AND ALL (SillyTavern's selectiveLogic). */
  logic?: 0 | 1 | 2 | 3
  /** Always in the context (while it fits), keys or not. */
  constant?: boolean
  /** Switched off: never in the context. */
  disabled?: boolean
  /** Insertion order: higher = more important when room runs out. */
  order?: number
  /** Tavern `priority` (kept for export). */
  priority?: number
  caseSensitive?: boolean
  /** 'examples' = the card's example dialogue (Tavern mes_example), shown to the AI as how the character talks. */
  role?: 'examples'
}

/** A generation preset saved in Stitch (collection `storyPresets`): applied from a story's AI model settings. */
export interface StoryPreset extends ChubPreset {
  id: ID
  createdAt: number
  /** Chub address when downloaded from Chub. */
  fullPath?: string
  /** Response length / context size the preset asks for (tokens). */
  responseLength?: number
  contextLength?: number
  /** Author's note (Chub prompt note). */
  authorsNote?: string
}

/** Tags that mark adult content (the red tag family; hidden while NSFW is blocked). Emoji / brackets around the word don't hide it. */
const NSFW_TAG = /^(nsfw|nsfl|explicit|smut|lewd|hentai|porn|porno|erotic|erotica|sex|sexual|fetish|kink|kinky|bdsm|gore|guro|r-?18|18\+|adult|ntr|futa|futanari|vore|incest|noncon|non-con|dubcon|dub-con|rape|torture|snuff|breeding|femdom|maledom|footjob|lactation)$/i

/** Words that mark a longer tag adult too ("Breeding Kink", "NSFW Content", "Femdom Domination") — not "adult" ("Young Adult"). */
const NSFW_WORD = /^(nsfw|nsfl|smut|lewd|hentai|porn|porno|pornographic|erotic|erotica|sex|sexual|fetish|fetishes|kink|kinks|kinky|bdsm|gore|guro|r18|ntr|futa|futanari|vore|incest|noncon|dubcon|rape|breeding|femdom|maledom|footjob|lactation|nude|nudity|naked)$/i

export function isNsfwTagName(tag: string): boolean {
  const t = tag.trim().replace(/^[^\p{L}\p{N}+]+|[^\p{L}\p{N}+]+$/gu, '')
  if (NSFW_TAG.test(t)) return true
  return t.split(/[^\p{L}\p{N}+]+/u).some((w) => NSFW_WORD.test(w)) || /\br-?18\b|\b18\+/i.test(t)
}
