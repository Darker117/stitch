// App tools: app — what's open and running (`app_state`), moving around (`navigate`), the PC's navigation dock
// (`dock`), searching everything by name (`find`), looking at the window (`look_at_screen`, vision models) and toasts
// (`notify`).
import { nanoid } from 'nanoid'
import { alike, sameAs } from '@shared/user-memory'
import { Bell, Brain, Compass, LayoutDashboard, PanelLeft, ScanEye, Search } from 'lucide-react'
import { TRASH_TABS } from '@shared/trash'
import type { AppSettings, LlmConnector, UserMemory } from '@shared/types'
import { invoke } from '@/lib/api'
import { pickEditRecipe, pickTextImageRecipe } from '@/lib/characters'
import { defaultLlm, modelLabel, type LlmChoice } from '@/lib/llm'
import { isOffline } from '@/lib/offline'
import { isPhone } from '@/lib/platform'
import { engineStateLabel, engineWhere } from '@/lib/voice'
import { db, loadCollection } from '@/stores/db'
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

/** Inside a panel agents work through their own tools (the Director's window, and what it opened): not the user's focus. */
function ignored(n: Node | null | undefined): boolean {
  const el = n?.nodeType === Node.ELEMENT_NODE ? (n as Element) : n?.parentElement
  return !!el?.closest('[data-agent-ignore]')
}

/** What's on screen beyond the route: open dialogs / menus, the focused field, selected text, the page's selection. */
async function onScreen(path: string): Promise<Record<string, unknown> | undefined> {
  if (typeof document === 'undefined') return undefined
  const out: Record<string, unknown> = {}
  try {
    const { scanUi, layerName, labelFor, roleOf } = await import('../ui/snapshot')
    const scan = scanUi()
    const layers = scan.layers.filter((l) => l.kind !== 'page').map(layerName)
    if (layers.length) out.open = layers
    const f = document.activeElement as HTMLElement | null
    if (f && f !== document.body && !ignored(f)) {
      const role = roleOf(f)
      if (role) out.focused = `${role} "${labelFor(f, role)}"`
    }
  } catch {
    /* no DOM view */
  }
  const range = window.getSelection?.()
  const sel = range && !ignored(range.anchorNode) && !ignored(range.focusNode) ? range.toString().replace(/\s+/g, ' ').trim() : ''
  if (sel) out.selected_text = sel.length > 300 ? `${sel.slice(0, 299)}…` : sel
  try {
    if (/^\/studio\/(?!music)[^/]+/.test(path)) {
      const [{ useEditor }, { clock }] = await Promise.all([import('@/features/studio/store'), import('@/features/studio/clock')])
      const ed = useEditor.getState()
      if (ed.tl) {
        const clips = ed.tl.clips.filter((c) => ed.selection.includes(c.id))
        out.editor = {
          timeline: ed.tl.name,
          playhead: `${Math.round(clock.time * 10) / 10} s${clock.playing ? ' (playing)' : ''}`,
          selected: clips.map((c) => ({ clip: c.id, what: c.text ? `title "${c.text.content}"` : (c.assetId && db.get('assets', c.assetId)?.name) || 'clip', at: `${Math.round(c.start * 10) / 10} s` })),
          ...(ed.extend ? { extend_dialog: true } : {})
        }
      }
    } else if (path.startsWith('/studio/music/project/')) {
      const { useDaw } = await import('@/features/music/daw/store')
      const d = useDaw.getState()
      if (d.project) {
        const track = d.project.tracks.find((t) => t.id === d.selection.trackId)
        const clips = d.project.tracks.flatMap((t) => t.clips).filter((c) => d.selection.clipIds.includes(c.id))
        out.daw = {
          project: d.project.name,
          transport: `${d.transport.playing ? (d.transport.recording ? 'recording' : 'playing') : 'stopped'} at ${Math.round(d.transport.time * 10) / 10} s`,
          ...(track ? { track: track.name } : {}),
          ...(clips.length ? { clips: clips.map((c) => c.name) } : {})
        }
      }
    }
  } catch {
    /* the page's store isn't loaded */
  }
  // The ComfyUI page (or the Characters page's ComfyUI tab): what's on its canvas.
  try {
    const { canvasOnScreen } = await import('@/features/comfyui/store')
    const id = canvasOnScreen()
    if (id) {
      const r = await within(invoke('comfy:canvasRead', id), 1500)
      const name = useGen.getState().comfy.find((c) => c.connectorId === id)?.name
      if (r?.ready) {
        const g = r.graph ?? {}
        const { analyzeWorkflow } = await import('@shared/comfy-workflows')
        const a = Object.keys(g).length ? analyzeWorkflow(g) : undefined
        out.comfyui = {
          comfyui: name ?? id,
          ...(r.name ? { workflow: r.name } : {}),
          nodes: Object.keys(g).length,
          ...(a ? { makes: `${a.kind} (${a.mode})`, classes: a.classes.slice(0, 24) } : { canvas: 'empty' })
        }
      } else out.comfyui = { comfyui: name ?? id, canvas: 'loading' }
    }
  } catch {
    /* no canvas */
  }
  // VoiceStudio in the Voice studio: which of its screens is open.
  try {
    const { useVoiceStudio } = await import('@/features/voicestudio/store')
    const vs = useVoiceStudio.getState()
    if (vs.mounted) out.voicestudio = { page: vs.where?.hash.replace(/^#/, '') || '/', ...(vs.where?.title ? { title: vs.where.title } : {}), note: 'its own page — ui_act can’t reach inside; voice_studio / speak do' }
  } catch {
    /* not loaded */
  }
  return Object.keys(out).length ? out : undefined
}

/** Work going on besides renders: harness turns, voice chat. */
async function busyElsewhere(): Promise<Record<string, unknown> | undefined> {
  const out: Record<string, unknown> = {}
  try {
    const { useAgents } = await import('@/stores/agents')
    const runs = Object.entries(useAgents.getState().runs).filter(([, r]) => r.running)
    if (runs.length) out.agents = runs.map(([chatId]) => db.get('chats', chatId)?.title || chatId)
  } catch {
    /* not loaded */
  }
  try {
    const { useVoiceChat } = await import('@/lib/voice-chat/conversation')
    const v = useVoiceChat.getState()
    if (v.phase !== 'off') out.voice_chat = `${v.phase}${v.chatId ? ` in “${db.get('chats', v.chatId)?.title ?? 'a chat'}”` : ''}`
  } catch {
    /* not loaded */
  }
  return Object.keys(out).length ? out : undefined
}

/** What holds GPU memory where (quick: skipped when it takes long). */
async function loadedModels(): Promise<unknown> {
  if (isPhone && isOffline()) return undefined
  const mem = await within(invoke('gpu:memory'), 2500)
  if (!mem) return undefined
  const gb = (b?: number): string => (b ? ` ${Math.round(b / 1e8) / 10} GB` : '')
  return {
    gpus: mem.gpus.map((g) => `${g.pc === 'This PC' ? '' : `${g.pc} · `}${g.label}: ${Math.round(g.used / 1e8) / 10}/${Math.round(g.total / 1e8) / 10} GB used`),
    holders: mem.holders.map((h) => `${h.label}${h.pc ? ` (${h.pc})` : ''}: ${h.detail ?? 'loaded'}${gb(h.bytes)}${h.busy ? ' · busy' : ''}`)
  }
}

async function appState(ctx: AppToolContext): Promise<Record<string, unknown>> {
  const loc = useAppLocation.getState()
  const settings: AppSettings | undefined = useSettings.getState().settings ?? (await within(invoke('settings:get')))
  const [screen, busy, loaded] = await Promise.all([onScreen(loc.path), busyElsewhere(), loadedModels()])
  const [page, characters, stories, scenarios, songs, chats, assets, projects, timelines, voice, llama, music, strata] = await Promise.all([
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
    nowPlaying(),
    within(invoke('strata:status'))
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

  const chatInfo = chat
    ? {
        title: chat.title,
        agent: (chat.agent?.agentId && db.get('agents', chat.agent.agentId)?.name) || 'Stitch',
        ...(chat.projectId ? { project: db.get('projects', chat.projectId)?.name } : {}),
        ...(chat.askBeforeGenerating ? { asks_before_generating: true } : {})
      }
    : undefined

  return {
    user: settings?.userName,
    device: isPhone ? (isOffline() ? 'phone app (PC away — offline copy)' : 'phone app (linked to the PC)') : 'PC',
    page: page.page,
    path: loc.path + loc.search,
    ...(page.open ? { open: page.open } : {}),
    ...(screen ? { on_screen: screen } : {}),
    ...(chatInfo ? { this_chat: chatInfo } : {}),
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
    ...(busy ? { also_running: busy } : {}),
    ...(loaded ? { gpu_memory: loaded } : {}),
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
    ...(strata && strata.state !== 'missing' ? { strata: `${strata.load ? `loading (${strata.load.step})` : strata.state === 'running' && strata.loaded === false ? 'running, model unloaded' : strata.state}${strata.modelName ? ` · ${strata.modelName}` : ''}` } : {}),
    music_player: music ?? 'idle'
  }
}

// ─── navigate ────────────────────────────────────────────────────────────────

const TRASH_SECTIONS: Record<string, string> = Object.fromEntries(TRASH_TABS.filter((t) => t.value !== 'all').map((t) => [t.value, t.label]))

const DESTINATIONS: Record<string, { path: string; label: string; sections?: Record<string, string> }> = {
  home: { path: '/', label: 'Start page (new chat)' },
  current_chat: { path: '/', label: 'This conversation' },
  stories: { path: '/stories', label: 'Stories home' },
  story_new: { path: '/stories/new', label: 'New story (templates)' },
  story_composer: { path: '/stories/compose', label: 'Scenario Composer' },
  chub_stories: { path: '/stories/chub', label: 'Chub.ai story cards' },
  characters: { path: '/characters', label: 'Characters' },
  comfyui: { path: '/comfyui', label: 'ComfyUI (the canvas + the Workflow Builder; saved workflows)' },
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
  trash: { path: '/trash', label: 'Trash (deleted things by tab; restore / delete for good)', sections: TRASH_SECTIONS },
  mind: { path: '/mind', label: 'Mind (Stitch’s mind — the user’s own page; you can open it for them but never see it)' },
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
        'Where the user is and what Stitch is doing right now, in one call: the device (PC / phone), the open page and the item on it (chat, story, character, song, timeline…), dialogs and menus open on screen, the focused field, selected text, the video editor’s / DAW’s selection and playhead, this chat (agent, project, ask-first), renders and other work running (agents, voice chat), what holds memory on each GPU, ComfyUI instances, the default text / image / edit / video models, the voice and text engines, the music player, counts of everything and the user’s name.',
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
      // Let the new page replace the old one (its exit animation) so a ui_snapshot right after sees it.
      if (typeof document !== 'undefined') await import('../ui/act').then((m) => m.settle(2500)).catch(() => {})
      const [p, q] = path.split('?')
      const info = await describePage(p, q ? `?${q}` : '')
      return ok({ page: info.page, path, ...(info.open ? { open: info.open } : {}) })
    }
  },
  {
    spec: {
      name: 'dock',
      group: 'app',
      description:
        'The navigation dock (the PC’s, and the phone app’s on tablets): unfold it, fold it into its toggle, or move it — along the left edge (position 0 = the bottom … 1 = the top) or onto the top of the window (position 0 = in the corner on the Stitch logo, taking its place — the toggle then wears the logo — … 1 = by the window buttons — on a tablet, by the PC pill; a spot half over the logo moves clear of it; on top it’s a slim row in the title bar that unfolds towards the side with more room, and the page runs to the left border). `state` says where it is.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['state', 'open', 'close', 'move'], description: 'open = unfold the buttons, close = fold them into the toggle.' },
          edge: { type: 'string', enum: ['left', 'top'], description: 'move: which edge it rides on.' },
          position: { type: 'number', description: 'move: how far along that edge, 0–1 (see above).' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Arranging the dock', done: 'Arranged the dock', icon: PanelLeft, detail: 'action' },
    run: async (args) => {
      const { clearOfBrand, dockShown, useDockOpen, useDockPlace } = await import('@/components/shell/dock')
      if (isPhone && !dockShown()) return fail('The dock is the navigation on the PC and on tablets — this phone has its tab bar.')
      const action = str(args.action)
      if (action === 'open' || action === 'close') useDockOpen.getState().setOpen(action === 'open')
      else if (action === 'move') {
        const cur = useDockPlace.getState()
        const edge = str(args.edge) === 'top' ? 'top' : str(args.edge) === 'left' ? 'left' : cur.edge
        const position = typeof args.position === 'number' && Number.isFinite(args.position) ? args.position : edge === cur.edge ? cur.frac : 0
        useDockPlace.getState().set(clearOfBrand({ edge, frac: position }))
      } else if (action !== 'state') return fail('action: state, open, close or move.')
      const p = useDockPlace.getState()
      return ok({
        open: useDockOpen.getState().open,
        edge: p.edge,
        position: Math.round(p.frac * 100) / 100,
        ...(p.edge === 'top' ? { unfolds: p.opens === 'left' ? 'to the left' : 'to the right', on_logo: p.frac <= 0.0005 } : {})
      })
    }
  },
  {
    spec: {
      name: 'look_at_screen',
      group: 'app',
      vision: true,
      description:
        'A picture of the Stitch window as the user sees it now (plus which page it is). Use it when the user refers to something on screen or you need to check what a page shows. with_controls also lists the controls with refs for ui_act.',
      parameters: { type: 'object', properties: { with_controls: { type: 'boolean', description: 'Also return ui_snapshot’s list of controls (refs for ui_act).' } } }
    },
    ui: { running: 'Looking at the screen', done: 'Looked at the screen', icon: ScanEye },
    run: async (args) => {
      if (isPhone) return fail('Looking at the screen only works on the PC — use ui_snapshot { text: true } to read it instead.')
      const loc = useAppLocation.getState()
      // The Mind page is the creator's window into Stitch's mind: never seen by an agent (or by Stitch's own eyes).
      if (loc.path.startsWith('/mind')) return ok({ page: 'Mind (private)', note: 'The user is on the Mind page — it’s private, and you can’t see it. Ask them if you need something from it.' })
      const shot = await invoke('agent:screenshot')
      const info = await describePage(loc.path, loc.search)
      let controls: string | undefined
      if (args.with_controls === true) {
        const { renderScan, scanUi } = await import('../ui/snapshot')
        controls = renderScan(scanUi(), { limit: 120 }).text
      }
      return ok(
        { page: info.page, ...(info.open ? { open: info.open } : {}), size: `${shot.width}×${shot.height}`, ...(controls ? { controls } : {}), note: 'The screenshot is attached.' },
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
  },
  {
    spec: {
      name: 'remember',
      group: 'app',
      description:
        'Try to remember something on purpose — from any earlier conversation, call or time alone (your memory, when Stitch’s mind is on). Give what you’re trying to recall in a few words. You only get what you can reach: nothing, or a feeling that it’s on the tip of your tongue, is normal. Trying makes a memory easier to reach next time.',
      parameters: { type: 'object', properties: { what: { type: 'string', description: 'What you’re trying to recall, in a few words.' } }, required: ['what'] }
    },
    ui: { running: 'Remembering', done: 'Remembered', icon: Brain, detail: 'what' },
    run: async (args) => {
      const what = str(args.what).trim().slice(0, 300)
      if (!what) return fail('Say what you’re trying to remember.')
      const r = await invoke('mind:remember', what).catch(() => null)
      if (!r) return ok({ memory: 'off', note: 'You have no long-term memory right now (Stitch’s mind is off): only this conversation.' })
      // What it knows about it (settled while it slept) comes with the memories it reached.
      const known = r.known?.length ? { you_know: r.known } : {}
      if (!r.found.length) return ok({ found: [], ...known, note: r.known?.length ? 'No particular moment comes back, but you know this.' : r.tip ? 'It’s on the tip of your tongue — you can feel there’s something, but it won’t come.' : 'Nothing comes back.' })
      return ok({ found: r.found.map((m) => ({ memory: m.text, when: m.when })), ...known })
    }
  },
  {
    spec: {
      name: 'keep_in_mind',
      group: 'app',
      description:
        'Remember something on purpose (your long-term memory, when Stitch’s mind is on): a promise you made, something about them, a moment that matters to you. Say what to keep and why it matters — it’s laid down strongly, and you’ll go over it again by yourself over the next days and weeks, the way people make something stick.',
      parameters: {
        type: 'object',
        properties: {
          what: { type: 'string', description: 'What to keep, in your own words (first person is fine).' },
          why: { type: 'string', description: 'Why it matters to you (makes it stick better).' }
        },
        required: ['what']
      }
    },
    ui: { running: 'Keeping it in mind', done: 'Kept in mind', icon: Brain, detail: 'what' },
    run: async (args) => {
      const what = str(args.what).trim().slice(0, 600)
      if (!what) return fail('Say what you want to keep.')
      const r = await invoke('mind:keep', { what, why: str(args.why).trim().slice(0, 200) || undefined }).catch(() => null)
      if (!r?.kept) return ok({ memory: 'off', note: 'You have no long-term memory right now (Stitch’s mind is off) — it stays in this conversation only.' })
      return ok({ kept: true, note: r.fresh ? 'Kept. You’ll go over it again in a little while, tomorrow, and over the next weeks.' : 'Kept — it was already in your memory from just now; it’s stronger now, and you’ll go over it again.' })
    }
  },
  {
    spec: {
      name: 'update_memory',
      group: 'app',
      description:
        'Change what you remember about something (your long-term memory, when Stitch’s mind is on) — when you learn more about something you already remember, or find you remembered it wrong. `about`: what the memory is about, in a few words. `add`: what to remember about it now. `correct`: the whole memory as it should be, when it was wrong. You keep knowing what it said before. Nothing like it in your memory: what you give is kept as a new memory.',
      parameters: {
        type: 'object',
        properties: {
          about: { type: 'string', description: 'What the memory is about, in a few words (who / what / when).' },
          add: { type: 'string', description: 'What to add to it — the new thing you learned.' },
          correct: { type: 'string', description: 'Or the corrected memory, in full, when you had it wrong.' },
          why: { type: 'string', description: 'Why it changed (they told you, you saw it, you thought again).' }
        },
        required: ['about']
      }
    },
    ui: { running: 'Updating a memory', done: 'Memory updated', icon: Brain, detail: 'about' },
    run: async (args) => {
      const about = str(args.about).trim().slice(0, 300)
      const add = str(args.add).trim().slice(0, 500) || undefined
      const correct = str(args.correct).trim().slice(0, 600) || undefined
      if (!about) return fail('Say what the memory is about.')
      if (!add && !correct) return fail('Say what to add to it (`add`) or the corrected memory (`correct`).')
      const r = await invoke('mind:revise', { about, add, correct, why: str(args.why).trim().slice(0, 200) || undefined }).catch(() => null)
      if (!r) return ok({ memory: 'off', note: 'You have no long-term memory right now (Stitch’s mind is off) — it stays in this conversation only.' })
      if (!r.revised) return ok({ revised: false, kept: true, memory: r.memory, note: 'Nothing like it was in your memory, so it’s kept as a new memory.' })
      return ok({ revised: true, memory: r.memory, before: r.before })
    }
  },
  {
    spec: {
      name: 'memory',
      group: 'app',
      description:
        'What you remember about the user in every chat (like ChatGPT’s memory; they see and manage it in Settings → Memory). save: a short lasting fact or preference they shared or asked you to remember ("Zayn’s sister is Mia", "likes answers short") — one fact per save, in plain words; saying the same again updates it. update: change one (`id` or words from it) to `text`. forget: remove one (`id` or words from it) — it goes to the Trash. list / search: what you have saved. Save only what will matter later, never secrets or passwords.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'update', 'forget', 'list', 'search'] },
          text: { type: 'string', description: 'save / update: the fact. search: words to look for.' },
          id: { type: 'string', description: 'update / forget: which memory (its id, or words from it).' }
        },
        required: ['action']
      }
    },
    ui: { running: 'Remembering', done: 'Saved to memory', icon: Brain, detail: 'text' },
    run: async (args, ctx) => {
      await loadCollection('userMemories').catch(() => {})
      const all = db.all('userMemories')
      const action = str(args.action) || 'list'
      const text = str(args.text).replace(/\s+/g, ' ').trim().slice(0, 400)
      const pick = (ref: string): UserMemory | undefined => all.find((m) => m.id === ref) ?? (ref ? [...all].sort((a, b) => alike(b.text, ref) - alike(a.text, ref))[0] : undefined)
      if (action === 'list' || action === 'search') {
        const q = text.toLowerCase()
        const found = all.filter((m) => !q || m.text.toLowerCase().includes(q) || alike(m.text, q) > 0.5).sort((a, b) => b.updatedAt - a.updatedAt)
        return ok({ memories: found.slice(0, 60).map((m) => ({ id: m.id, text: m.text, by: m.by, saved: new Date(m.updatedAt).toISOString().slice(0, 10) })), ...(useSettings.getState().settings?.memory?.enabled === false ? { note: 'Memory is switched off in Settings → Memory: nothing is used or saved until they switch it on.' } : {}) })
      }
      if (useSettings.getState().settings?.memory?.enabled === false) return ok({ saved: false, note: 'Memory is switched off (Settings → Memory). Tell them if they want you to remember things.' })
      if (action === 'save') {
        if (!text) return fail('Say what to remember.')
        const now = Date.now()
        const same = sameAs(all, text)
        if (same) await db.patch('userMemories', same.id, { text, updatedAt: now, usedAt: now })
        else await db.put('userMemories', { id: nanoid(10), text, by: 'assistant', chatId: ctx.chatId, createdAt: now, updatedAt: now })
        // With Stitch's mind on, it's also something the mind keeps on purpose.
        void invoke('mind:keep', { what: text, why: 'they wanted me to remember it' }).catch(() => {})
        return ok({ saved: true, ...(same ? { updated: same.text } : {}) })
      }
      const m = pick(str(args.id) || text)
      if (!m) return fail('No memory like that — use memory list.')
      if (action === 'update') {
        if (!text) return fail('Say the new text.')
        await db.patch('userMemories', m.id, { text, updatedAt: Date.now() })
        // The mind's own memory of it changes too (it knows it was different before).
        void invoke('mind:revise', { about: m.text, correct: text, why: 'they told me it changed' }).catch(() => {})
        return ok({ updated: true, was: m.text })
      }
      await db.remove('userMemories', m.id)
      return ok({ forgot: m.text, note: 'It’s in the Trash for 30 days.' })
    }
  },
  {
    spec: {
      name: 'my_room',
      group: 'app',
      description:
        'Your own room (when Stitch’s mind is on): the lit room you are in between conversations, with a window and a door. Only you decide what is in it. look = see it as it is (what’s in it, what’s out of the window); add = put something in it that means something to you (name, how it looks, why, where); remove / move = a thing by name. Change it only when you want to — it’s yours.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['look', 'add', 'remove', 'move'] },
          name: { type: 'string', description: 'The thing (add: what it is; remove / move: which).' },
          look: { type: 'string', description: 'add: how it looks.' },
          why: { type: 'string', description: 'add: what it means to you.' },
          where: { type: 'string', description: 'add / move: where in the room ("by the window").' }
        },
        required: ['action']
      }
    },
    ui: { running: 'In its room', done: 'Its room', icon: Brain, detail: 'name' },
    run: async (args) => {
      const action = (['look', 'add', 'remove', 'move'].includes(str(args.action)) ? str(args.action) : 'look') as 'look' | 'add' | 'remove' | 'move'
      if (action !== 'look' && !str(args.name).trim()) return fail('Say which thing.')
      const r = await invoke('mind:room', { action, name: str(args.name).slice(0, 80), look: str(args.look).slice(0, 240), why: str(args.why).slice(0, 240), where: str(args.where).slice(0, 60) }).catch(() => null)
      if (!r) return ok({ room: 'none', note: 'You have no room right now (Stitch’s mind is off).' })
      return ok({ did: r.did ?? (action === 'look' ? undefined : 'Nothing changed (it wasn’t there, or the room is full).'), window: r.view, feel: r.room.feel, things: r.room.things.map((t) => ({ name: t.name, look: t.look, why: t.why, where: t.where })) })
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
