// App tools: Chub.ai — search character cards, lorebooks and presets (with tags and sorting; NSFW only when the user
// switched it on in Settings → Chub.ai and their account allows it) and import one as a new story, a character,
// both, story cards into an existing story, or a story-model preset. Signing in to Chub is the user's.
import { Download, Search } from 'lucide-react'
import type { ChubImportOptions, ChubKind, ChubSearch } from '@shared/chub'
import { chubCall } from '@/features/chub/api'
import { isOffline } from '@/lib/offline'
import { fail, list, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { ensureStoryData, findStory } from './story-util'

const KINDS: ChubKind[] = ['character', 'lorebook', 'preset']
const SORTS = ['top', 'trending', 'new', 'rating', 'downloads', 'favorites', 'activity', 'tokens'] as const

export const tools: AppTool[] = [
  {
    spec: {
      name: 'chub_search',
      group: 'stories',
      description:
        'Search Chub.ai for character cards (default), lorebooks or presets: words, tags to include / exclude, sort (top, trending, new, rating, downloads, favorites…), pages. Returns the items’ paths for chub_import. NSFW results only appear when the user switched them on in Settings → Chub.ai.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          kind: { type: 'string', enum: KINDS },
          tags: { type: 'array', items: { type: 'string' } },
          exclude_tags: { type: 'array', items: { type: 'string' } },
          sort: { type: 'string', enum: [...SORTS] },
          cursor: { type: 'string', description: 'The previous answer’s cursor, for the next page.' },
          limit: { type: 'number', description: 'Default 12, at most 40.' }
        }
      }
    },
    ui: { running: 'Searching Chub.ai', done: 'Searched Chub.ai', icon: Search, detail: 'query' },
    async run(args) {
      if (isOffline()) return fail('Chub.ai needs the PC — it’s away right now.')
      const kind = (KINDS.includes(str(args.kind) as ChubKind) ? str(args.kind) : 'character') as ChubKind
      const q: ChubSearch = {
        kind,
        ...(str(args.query).trim() ? { query: str(args.query).trim() } : {}),
        ...(list(args.tags).length ? { tags: list(args.tags) } : {}),
        ...(list(args.exclude_tags).length ? { excludeTags: list(args.exclude_tags) } : {}),
        sort: (SORTS as readonly string[]).includes(str(args.sort)) ? (str(args.sort) as ChubSearch['sort']) : 'top',
        perPage: Math.round(num(args.limit, 1, 40, 12)),
        ...(str(args.cursor) ? { cursor: str(args.cursor) } : {})
      }
      const page = await chubCall('chub:search', q)
      return ok({
        items: page.items.map((it) => ({
          path: it.fullPath,
          kind: it.kind,
          name: it.name,
          ...(it.tagline ? { tagline: it.tagline } : {}),
          by: it.author,
          tags: it.tags.slice(0, 8),
          ...(it.nsfw ? { nsfw: true } : {}),
          ...(it.downloads ? { downloads: it.downloads } : {}),
          ...(it.tokens ? { tokens: it.tokens } : {})
        })),
        ...(page.hasMore ? { more: true, cursor: page.cursor } : {})
      })
    }
  },
  {
    spec: {
      name: 'chub_import',
      group: 'stories',
      description:
        'Import a Chub.ai item (its path from chub_search, e.g. "author/slug"): a character card as a new story (scenario), as a Stitch character, or both; a card’s or lorebook’s entries as story cards into an existing story (into); a preset as story-model settings. greeting picks which greeting opens the story.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Item path "author/slug".' },
          kind: { type: 'string', enum: KINDS, description: 'Default character.' },
          as: { type: 'string', enum: ['story', 'character', 'both', 'cards', 'preset'], description: 'Default: story for characters, cards for lorebooks, preset for presets.' },
          into: { type: 'string', description: 'A scenario or adventure (id or title) to add the character / cards to.' },
          greeting: { type: 'number', description: '0 = the first greeting.' }
        },
        required: ['path']
      }
    },
    ui: { running: 'Importing from Chub.ai', done: 'Imported from Chub.ai', icon: Download, detail: 'path' },
    async run(args) {
      if (isOffline()) return fail('Chub.ai needs the PC — it’s away right now.')
      const kind = (KINDS.includes(str(args.kind) as ChubKind) ? str(args.kind) : 'character') as ChubKind
      const path = str(args.path).trim().replace(/^https?:\/\/(www\.)?chub\.ai\/(characters|lorebooks|presets)\//, '')
      if (!/^[^/\s]+\/[^/\s]+$/.test(path)) return fail('path is "author/slug" (from chub_search).')
      const asArg = str(args.as) || (kind === 'lorebook' ? 'cards' : kind === 'preset' ? 'preset' : 'story')
      const as = (asArg === 'story' ? 'scenario' : asArg) as ChubImportOptions['as']
      const opts: ChubImportOptions = { as, ...(args.greeting !== undefined ? { greeting: Math.round(num(args.greeting, 0, 50, 0)) } : {}) }
      if (str(args.into)) {
        await ensureStoryData()
        const hit = findStory(args.into)
        if (!hit) return fail(`No story "${str(args.into)}".`)
        if (hit.kind === 'adventure') opts.adventureId = hit.doc.id
        else opts.scenarioId = hit.doc.id
        if (as === 'scenario' || as === 'both') opts.as = kind === 'character' ? 'character' : 'cards'
      }
      const r = await chubCall('chub:import', kind, path, opts)
      return ok({
        ...(r.scenarioId ? { story: r.scenarioId } : {}),
        ...(r.characterId ? { character: r.characterId } : {}),
        ...(r.adventureId ? { adventure: r.adventureId } : {}),
        ...(r.cardIds?.length ? { cards_added: r.cardIds.length } : {}),
        ...(r.presetName ? { preset: r.presetName } : {}),
        ...(r.notes.length ? { notes: r.notes } : {})
      })
    }
  }
]
