// App tools: app — what's open and running (`app_state`), moving around (`navigate`), searching everything by name
// (`find`), looking at the window (`look_at_screen`, vision models) and toasts (`notify`).
import { Bell, Compass, LayoutDashboard, ScanEye, Search } from 'lucide-react'
import type { AppSettings, LlmConnector } from '@shared/types'
import { invoke } from '@/lib/api'
import { pickEditRecipe, pickTextImageRecipe } from '@/lib/characters'
import { defaultLlm, modelLabel, type LlmChoice } from '@/lib/llm'
import { isOffline } from '@/lib/offline'
import { isPhone } from '@/lib/platform'
import { engineStateLabel, engineWhere } from '@/lib/voice'
import { db } from '@/stores/db'
import { isActive, jobStatusText, useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { navigateApp, useAppLocation } from '../app-nav'
import { fail, list, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import {
  describePage,
  docsOf,
  FIND_KINDS,
  findItems,
  isKnownRoute,
  MODELS_TABS,
  MUSIC_LIBRARY_TABS,
  OPEN_KINDS,
  openKind,
  resolveItem,
  SETTINGS_TABS,
  within,
  type FindKind
} from './app-util'

// ─── app_state ───────────────────────────────────────────────────────────────

function llmText(choice: LlmChoice | undefined): string | undefined {
  if (!choice) return undefined
  const c = db.get('connectors', choice.connectorId) as LlmConnector | undefined
  return `${modelLabel(choice)}${c ? ` (${c.name})` : ''}`
}

/** What the music player holds (its module loads with the music studio; loading it here costs nothing else). */
async function nowPlaying(): Promise<Record<string, unknown> | undefined> {
  try {
    const { usePlayer, currentTime } = await import('@/features/music/player/store')
    const p = usePlayer.getState()
    const id = p.queue[p.index]
    const song = id ? db.get('songs', id) : undefined
    if (!song) return undefined
    return { song: song.title, id: song.id, state: p.playing ? 'playing' : 'paused', at: `${Math.round(currentTime())} s`, queue: p.queue.length }
  } catch {
    return undefined
  }
}

async function appState(ctx: AppToolContext): Promise<Record<string, unknown>> {
  const loc = useAppLocation.getState()
  const settings: AppSettings | undefined = useSettings.getState().settings ?? (await within(invoke('settings:get')))
  const [page, characters, stories, scenarios, songs, chats, assets, projects, timelines, voice, llama, music] = await Promise.all([
    describePage(loc.path, loc.search),
    docsOf('characters'),
    docsOf('adventures'),
    docsOf('scenarios'),
    docsOf('songs'),
    docsOf('chats'),
    docsOf('assets'),
    docsOf('projects'),
    docsOf('timelines'),
    within(invoke('voice:engineStatus')),
    within(invoke('llama:status')),
    nowPlaying()
  ])

  const gen = useGen.getState()
  const recipeName = (id: string): string => gen.recipes.find((r) => r.id === id)?.name ?? id
  const active = Object.values(gen.jobs)
    .filter(isActive)
    .sort((a, b) => a.createdAt - b.createdAt)
  const jobs = active.slice(0, 5).map((j) => ({ id: j.id, what: j.label || recipeName(j.recipeId), status: jobStatusText(j), ...(j.origin ? { for: j.origin.type } : {}) }))

  const online = gen.comfy.filter((c) => c.online)
  const chat = ctx.chatId ? db.get('chats', ctx.chatId) : undefined
  const storyChars = characters.filter((c) => c.fromStory).length

  return {
    user: settings?.userName,
    device: isPhone ? (isOffline() ? 'phone app (PC away — offline copy)' : 'phone app (linked to the PC)') : 'PC',
    page: page.page,
    ...(page.open ? { open: page.open } : {}),
    counts: {
      characters: storyChars ? `${characters.length} (${storyChars} made by stories)` : characters.length,
      stories: stories.length,
      scenarios: scenarios.length,
      songs: songs.filter((s) => !s.trashedAt).length,
      chats: chats.length,
      assets: assets.filter((a) => !a.hidden).length,
      projects: projects.length,
      timelines: timelines.length
    },
    renders: active.length ? { active: active.length, running: active.filter((j) => j.status === 'running').length, jobs } : 'none',
    comfyui: gen.comfy.length
      ? online.length
        ? online.map((c) => `${c.node ? `${c.node.name} · ` : ''}${c.gpu ?? c.name}${c.queueRemaining ? ` (${c.queueRemaining} queued)` : ''}`)
        : `offline (${gen.comfy.length} configured${gen.comfy.some((c) => c.processState === 'starting') ? ', starting' : ''})`
      : 'none configured',
    models: {
      text_default: llmText(defaultLlm()) ?? 'none — no text model is set up',
      ...(chat ? { this_chat: llmText(chat.llm ?? defaultLlm()) } : {}),
      image_auto: pickTextImageRecipe()?.name ?? 'none installed',
      edit_auto: pickEditRecipe()?.name ?? 'none installed',
      video: gen.recipes.filter((r) => r.kind === 'video' && r.available).map((r) => r.name).slice(0, 4)
    },
    voice_engine: voice ? [engineStateLabel(voice).label, engineWhere(voice)].filter(Boolean).join(' · ') : 'unknown',
    ...(llama && llama.state !== 'missing' ? { text_engine: `${llama.state}${llama.model ? ` · ${llama.model}` : ''}` } : {}),
    music_player: music ?? 'idle'
  }
}

// ─── navigate ────────────────────────────────────────────────────────────────

const DESTINATIONS: Record<string, { path: string; label: string; sections?: Record<string, string> }> = {
  home: { path: '/', label: 'Start page (new chat)' },
  current_chat: { path: '/', label: 'This conversation' },
  stories: { path: '/stories', label: 'Stories home' },
  story_new: { path: '/stories/new', label: 'New story (templates)' },
  story_composer: { path: '/stories/compose', label: 'Scenario Composer' },
  chub_stories: { path: '/stories/chub', label: 'Chub.ai story cards' },
  characters: { path: '/characters', label: 'Characters' },
  character_studio: { path: '/characters/studio', label: 'Character Studio' },
  chub_characters: { path: '/characters/chub', label: 'Chub.ai characters' },
  generate_image: { path: '/generate/image', label: 'Generate images' },
  generate_video: { path: '/generate/video', label: 'Generate video' },
  generate_audio: { path: '/generate/audio', label: 'Generate audio' },
  generate_voice: { path: '/generate/voice', label: 'Voice studio' },
  studio: { path: '/studio', label: 'Studio (video editor home)' },
  music: { path: '/studio/music', label: 'Music studio (Create)' },
  music_library: { path: '/studio/music/library/songs', label: 'Music library', sections: MUSIC_LIBRARY_TABS },
  assets: { path: '/assets', label: 'Assets' },
  projects: { path: '/projects', label: 'Projects' },
  models: { path: '/models', label: 'Models', sections: MODELS_TABS },
  skills: { path: '/skills', label: 'Skills' },
  skill_new: { path: '/skills/edit/new', label: 'New skill' },
  connectors: { path: '/connectors', label: 'Connectors' },
  agents: { path: '/agents', label: 'Agents (agents, workspaces, engines)' },
  settings: { path: '/settings', label: 'Settings', sections: SETTINGS_TABS }
}

function destinationPath(to: string, section: string, ctx: AppToolContext): { path: string } | { error: string } {
  const d = DESTINATIONS[to]
  if (!d) return { error: `Unknown destination "${to}". Use one of: ${Object.keys(DESTINATIONS).join(', ')}.` }
  if (to === 'current_chat') return ctx.chatId ? { path: `/chat/${ctx.chatId}` } : { error: 'This conversation isn’t a Stitch chat.' }
  if (!section || !d.sections) return { path: d.path }
  // A tab id, or the start of its label ("text engine", "models & storage").
  const want = section.toLowerCase()
  const found = Object.keys(d.sections).find((k) => k === want) ?? Object.entries(d.sections).find(([, label]) => label.toLowerCase().startsWith(want))?.[0]
  if (!found) return { error: `"${section}" isn’t a section of ${d.label}. Sections: ${Object.keys(d.sections).join(', ')}.` }
  if (to === 'music_library') return { path: `/studio/music/library/${found}` }
  return { path: `${d.path}?tab=${found}` }
}

// ─── tools ───────────────────────────────────────────────────────────────────

const OPEN_KIND_LIST = Object.keys(OPEN_KINDS)

export const tools: AppTool[] = [
  {
    spec: {
      name: 'app_state',
      group: 'app',
      core: true,
      description:
        'What the user sees and what Stitch is doing right now, in one call: the open page and the item on it (chat, story, character, song, timeline…), how many characters / stories / songs / chats / assets there are, renders queued or running, ComfyUI instances online, the default text / image / edit / video models, the voice engine, the music player and the user’s name.',
      parameters: { type: 'object', properties: {} }
    },
    ui: { running: 'Looking around Stitch', done: 'Looked around Stitch', icon: LayoutDashboard },
    run: async (_args, ctx) => ok(await appState(ctx))
  },
  {
    spec: {
      name: 'navigate',
      group: 'app',
      core: true,
      description:
        'Move the user’s Stitch window to a page or open one of their things. Give `open` (a chat, story, scenario, character, song, playlist, music workspace, DAW project, video timeline or project — by id or name), or `to` (a page, with `section` for Settings / Models / Music library tabs), or a raw `path` (hash route). Only when the user wants to see it or it clearly helps.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', enum: Object.keys(DESTINATIONS), description: 'A page. current_chat = back to this conversation.' },
          section: {
            type: 'string',
            description: `Tab of the page: settings → ${Object.keys(SETTINGS_TABS).join(' | ')}; models → ${Object.keys(MODELS_TABS).join(' | ')}; music_library → ${Object.keys(MUSIC_LIBRARY_TABS).join(' | ')}.`
          },
          open: {
            type: 'object',
            description: 'One item to open.',
            properties: {
              kind: { type: 'string', enum: OPEN_KIND_LIST, description: 'story = a story being played (adventure); scenario = a story template.' },
              id: { type: 'string' },
              name: { type: 'string', description: 'Its name / title when you have no id (best match).' }
            },
            required: ['kind']
          },
          path: { type: 'string', description: 'A raw route such as /studio/music/library/playlists or /settings?tab=gpus.' }
        }
      }
    },
    ui: { running: 'Opening', done: 'Opened', icon: Compass, detail: 'to' },
    run: async (args, ctx) => {
      let path: string
      const open = args.open as { kind?: string; id?: string; name?: string } | undefined
      if (open && typeof open === 'object' && open.kind) {
        const kind = openKind(str(open.kind))
        if (!kind) return fail(`Can’t open a "${str(open.kind)}". Kinds: ${OPEN_KIND_LIST.join(', ')}. For other things use find, then open the page they live on.`)
        const ref = { id: str(open.id) || undefined, name: str(open.name) || undefined }
        let item = await resolveItem(kind, ref)
        // "The Harbor story" may be a scenario nobody has played yet, or a playthrough of one.
        const other = kind === 'story' ? 'scenario' : kind === 'scenario' ? 'story' : undefined
        let used = kind
        if (!item && other) {
          item = await resolveItem(other, ref)
          used = other
        }
        if (!item) return fail(`No ${kind.replace(/_/g, ' ')} called "${str(open.name || open.id)}". Use find to look it up.`)
        path = OPEN_KINDS[used].path(item.id)
      } else if (str(args.path).trim()) {
        path = str(args.path).trim().replace(/^#/, '')
        if (!path.startsWith('/')) path = `/${path}`
        if (!isKnownRoute(path)) return fail(`"${path}" isn’t a Stitch page. Use \`to\` with one of: ${Object.keys(DESTINATIONS).join(', ')}.`)
      } else if (str(args.to)) {
        const r = destinationPath(str(args.to), str(args.section).trim(), ctx)
        if ('error' in r) return fail(r.error)
        path = r.path
      } else {
        return fail('Say where: `to` (a page), `open` (an item) or `path`.')
      }
      if (!navigateApp(path)) return fail('No Stitch window is showing pages right now.')
      const [p, q] = path.split('?')
      const info = await describePage(p, q ? `?${q}` : '')
      return ok({ page: info.page, path, ...(info.open ? { open: info.open } : {}) })
    }
  },
  {
    spec: {
      name: 'look_at_screen',
      group: 'app',
      vision: true,
      description: 'A picture of the Stitch window as the user sees it now (plus which page it is). Use it when the user refers to something on screen or you need to check what a page shows.',
      parameters: { type: 'object', properties: {} }
    },
    ui: { running: 'Looking at the screen', done: 'Looked at the screen', icon: ScanEye },
    run: async () => {
      if (isPhone) return fail('Looking at the screen only works on the PC — ask the user what they see instead.')
      const shot = await invoke('agent:screenshot')
      const loc = useAppLocation.getState()
      const info = await describePage(loc.path, loc.search)
      return ok(
        { page: info.page, ...(info.open ? { open: info.open } : {}), size: `${shot.width}×${shot.height}`, note: 'The screenshot is attached.' },
        { images: [{ data: shot.data, mimeType: shot.mimeType, ...(shot.path ? { path: shot.path } : {}) }] }
      )
    }
  },
  {
    spec: {
      name: 'find',
      group: 'app',
      description:
        'Search everything the user made by name (then by description / prompt): characters, stories being played, scenarios, songs, chats, projects, video timelines, playlists, DAW projects, singing voices, Character Studio workflows, skills and library assets. Returns typed hits with ids for other tools and navigate.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Name or words to look for.' },
          kinds: { type: 'array', items: { type: 'string', enum: [...FIND_KINDS] }, description: 'Only these kinds (default: all).' },
          limit: { type: 'number', description: 'Most hits to return (default 12, max 40).' }
        },
        required: ['query']
      }
    },
    ui: { running: 'Searching Stitch', done: 'Searched Stitch', icon: Search, detail: 'query' },
    run: async (args) => {
      const query = str(args.query).trim()
      if (!query) return fail('Give a query.')
      const kinds = list(args.kinds).filter((k): k is FindKind => (FIND_KINDS as readonly string[]).includes(k))
      const hits = await findItems(query, kinds, num(args.limit, 1, 40, 12))
      if (!hits.length) return ok({ hits: [], note: `Nothing called "${query}"${kinds.length ? ` among ${kinds.join(', ')}` : ''}.` })
      return ok({
        hits: hits.map(({ score: _score, ...h }) => ({ ...h, ...(openKind(h.kind) ? { opens: true } : {}) })),
        note: 'Hits with opens: true can be opened with navigate { open: { kind, id } }.'
      })
    }
  },
  {
    spec: {
      name: 'notify',
      group: 'app',
      description: 'Show the user a short toast in Stitch (e.g. progress of a long task, or that something finished). Not needed for replies in a chat.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'A few words.' },
          body: { type: 'string', description: 'One short sentence (optional).' },
          tone: { type: 'string', enum: ['info', 'success', 'error'], description: 'Default info.' }
        },
        required: ['title']
      }
    },
    ui: { running: 'Notifying', done: 'Notified', icon: Bell, detail: 'title' },
    run: async (args) => {
      const title = str(args.title).trim().slice(0, 120)
      if (!title) return fail('Give a title.')
      const body = str(args.body).trim().slice(0, 300) || undefined
      const tone = str(args.tone)
      if (tone === 'success') toast.success(title, body)
      else if (tone === 'error') toast.error(title, body)
      else toast.info(title, body)
      return ok({ shown: true })
    }
  }
]

export function guide(ctx: { vision: boolean; voice: boolean }): string {
  const lines = [
    'Stitch app: call app_state when a request depends on what the user is looking at ("this", "here", "the open story") or on what is running / which models are set. find looks anything up by name and gives ids; navigate opens a page (`to`, `section`) or an item (`open`: { kind, id or name }) — do it when the user wants to see something, not by habit.'
  ]
  if (ctx.vision) lines.push('look_at_screen shows you the Stitch window when the user points at something on screen.')
  if (!ctx.voice) lines.push('notify shows a toast — for progress on long tasks, not for replies.')
  return lines.join('\n')
}
