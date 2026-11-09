// App tools: app_guide — the Stitch manual (`@shared/manual`) by topic or search, plus topics generated from live
// data so they never go stale: every tool in the catalogue (`tools`), every setting and where it lives
// (`settings`, from the settings schema), the pages (`pages`, from the routes) and what's installed (`recipes`).
import { BookOpenText } from 'lucide-react'
import { APP_TOOL_GROUPS, type AppToolGroup } from '@shared/agents'
import { appMap, MANUAL, manualTopic, searchManual, type ManualTopic } from '@shared/manual'
import { useGen } from '@/stores/gen'
import { fail, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { MODELS_TABS, MUSIC_LIBRARY_TABS, ROUTES, SETTINGS_TABS } from './app-util'
import { SCHEMA } from './settings-schema'

/** The manual topic behind each tool group (typed: a new group needs a topic). */
export const GROUP_TOPIC: Record<AppToolGroup, string> = {
  app: 'ui-control',
  settings: 'settings',
  library: 'assets',
  jobs: 'jobs',
  images: 'generate',
  video: 'studio',
  stories: 'stories',
  characters: 'characters',
  music: 'music',
  voices: 'voice',
  agents: 'agents',
  studio: 'studio',
  director: 'director',
  system: 'gpus',
  workflows: 'comfyui',
  canvas: 'canvas'
}

/** Where each settings section is changed in the app (Settings tab id). */
const SETTING_TAB: Record<string, string> = {
  userName: 'general',
  persona: 'general',
  defaultLlm: 'general',
  defaultVoice: 'general',
  stories: 'general',
  theme: 'appearance',
  sound: 'sound',
  gpu: 'gpus',
  comfyAutoLaunch: 'gpus',
  comfyManager: 'gpus',
  cluster: 'computers',
  llama: 'engine',
  strata: 'engine',
  agents: 'agents',
  automation: 'automations',
  imageGen: 'images',
  backups: 'backups',
  libraryDir: 'storage',
  modelsDir: 'storage',
  extraModelDirs: 'storage',
  comfyDir: 'storage',
  ffmpegPath: 'storage',
  chub: 'chub',
  remote: 'phone',
  updates: 'updates'
}

/** The tool catalogue, set by the registry (avoids an import cycle). */
let catalogue: () => { name: string; group: AppToolGroup; description: string }[] = () => []
export function setGuideCatalogue(fn: typeof catalogue): void {
  catalogue = fn
}

const first = (s: string): string => {
  const m = /^(.+?[.!?])(\s|$)/.exec(s)
  const t = m ? m[1] : s
  return t.length > 160 ? `${t.slice(0, 159)}…` : t
}

function toolsTopic(): ManualTopic {
  const all = catalogue()
  const body = APP_TOOL_GROUPS.map((g) => {
    const list = all.filter((t) => t.group === g.id)
    if (!list.length) return ''
    return `${g.label} (${g.description.toLowerCase()}):\n${list.map((t) => `- ${t.name}: ${first(t.description)}`).join('\n')}`
  })
    .filter(Boolean)
    .join('\n\n')
  return { id: 'tools', title: 'Every app tool', summary: `The ${all.length} app tools by area, one line each`, body: `${body}\n\nPlus web_search / open_page when web search is on.` }
}

/** Settings changed somewhere other than the Settings page. */
const ELSEWHERE: Record<string, string> = {
  web: 'Skills → Web search',
  civitai: 'Models → Civitai',
  onboardingDone: 'the first-run welcome',
  radio: 'Music studio → Radio',
  voiceChat: 'voice chat — the voice chip picks the voice (set_voice_chat_voice)',
  chatModels: 'the chat composer — the context meter’s Context length / Longest reply (chat_context limits)'
}

function settingsTopic(): ManualTopic {
  const byTab = new Map<string, string[]>()
  for (const [key, f] of Object.entries(SCHEMA)) {
    const tab = SETTING_TAB[key] ?? 'other'
    const where = tab === 'other' && ELSEWHERE[key] ? ` (changed in ${ELSEWHERE[key]})` : ''
    const line = `- ${key}${where}: ${f.hint ?? ''}${f.keys ? ` Keys: ${Object.keys(f.keys).join(', ')}.` : ''}`
    byTab.set(tab, [...(byTab.get(tab) ?? []), line])
  }
  const heading = (tab: string): string => {
    const label = SETTINGS_TABS[tab]
    if (!label) return 'Elsewhere'
    const detail = /\((.*)\)$/.exec(label)?.[1]
    return `Settings → ${label.replace(/ \(.*$/, '')}${detail ? ` (${detail})` : ''}`
  }
  const body = [...byTab.entries()].map(([tab, lines]) => `${heading(tab)}:\n${lines.join('\n')}`).join('\n\n')
  return {
    id: 'settings',
    title: 'Every setting and where it lives',
    summary: 'Each settings section, what it means and its Settings tab',
    body: `${body}\n\nRead with get_settings, change with update_settings (deep-merge patch; risky changes ask first). Per-story settings live on the story (update_story); per-chat model on the chat (set_chat_model).`
  }
}

function pagesTopic(): ManualTopic {
  const tabs = (rec: Record<string, string>): string => Object.entries(rec).map(([k, v]) => `${k} = ${v}`).join('; ')
  return {
    id: 'pages',
    title: 'Every page',
    summary: 'All routes, Settings / Models / Music library tabs',
    body: `Routes: ${ROUTES.join(', ')}.\nSettings tabs (/settings?tab=…): ${tabs(SETTINGS_TABS)}.\nModels tabs (/models?tab=…): ${tabs(MODELS_TABS)}.\nMusic library tabs (/studio/music/library/<tab>): ${tabs(MUSIC_LIBRARY_TABS)}.\nGenerate tabs: /generate/audio, /generate/voice (pictures and video are made on the Infinite Canvas: /canvas, /canvas/<id>).`
  }
}

function recipesTopic(): ManualTopic {
  const recipes = useGen.getState().recipes
  const kinds = [...new Set(recipes.map((r) => r.kind))]
  const body = kinds
    .map((k) => {
      const list = recipes.filter((r) => r.kind === k)
      const line = (r: (typeof list)[number]): string => `${r.name} [${r.id}]${r.available ? '' : ` — not installed${r.missing?.length ? ` (needs ${r.missing.slice(0, 3).join(', ')}${r.missing.length > 3 ? '…' : ''})` : ''}`}`
      return `${k}:\n${list.map((r) => `- ${line(r)}`).join('\n')}`
    })
    .join('\n\n')
  return {
    id: 'recipes',
    title: 'Models installed for rendering',
    summary: 'Every recipe (image, video, audio models) and whether it is ready',
    body: body || 'No recipes listed yet (ComfyUI may still be starting).'
  }
}

function generated(): ManualTopic[] {
  return [toolsTopic(), settingsTopic(), pagesTopic(), recipesTopic()]
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'app_guide',
      group: 'app',
      core: true,
      description:
        'The Stitch manual: what every area does, how it works underneath (ComfyUI recipes and the job queue, the voice engine, text models and the llama.cpp engine, the automation planner, linked PCs, the phone link…), where each setting lives, every tool, and common tasks step by step. No arguments = the topic list; `topic` = one topic; `search` = the best matching passages.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: `A topic id: ${[...MANUAL.map((t) => t.id), 'tools', 'settings', 'pages', 'recipes'].join(', ')}.` },
          search: { type: 'string', description: 'Words to look for across the manual ("bubbles", "free gpu memory", "where is the narrator voice").' },
          limit: { type: 'number', description: 'search: most passages (default 5).' }
        }
      }
    },
    ui: { running: 'Reading the manual', done: 'Read the manual', icon: BookOpenText, detail: 'topic' },
    run: async (args, ctx) => {
      const extra = generated()
      const topics = [...MANUAL, ...extra]
      const topic = str(args.topic).trim()
      const search = str(args.search).trim()
      if (topic) {
        const t = manualTopic(topic, extra)
        if (!t) {
          const near = searchManual(topic, topics, 3)
          return fail(`No topic "${topic}".`, { topics: topics.map((x) => x.id), ...(near.length ? { closest: near.map((h) => h.topic) } : {}) })
        }
        const body = ctx.voice && t.body.length > 1600 ? `${t.body.slice(0, 1600)}…` : t.body
        return ok({ topic: t.id, title: t.title, text: body, ...(t.see?.length ? { see_also: t.see } : {}) })
      }
      if (search) {
        const hits = searchManual(search, topics, num(args.limit, 1, 12, ctx.voice ? 3 : 5))
        if (!hits.length) return ok({ hits: [], note: 'Nothing in the manual matches — try other words, or ui_snapshot to see the page.', topics: topics.map((x) => x.id) })
        return ok({ hits: hits.map(({ score: _s, ...h }) => h) })
      }
      return ok({ map: appMap(), topics: topics.map((t) => ({ id: t.id, about: t.summary })) })
    }
  }
]
