// App tools: system — what runs underneath and its switches: one status read (GPUs and what holds their memory,
// ComfyUI instances, the llama.cpp text engine, the voice engine, agent harnesses, updates, the phone link, linked
// PCs), starting / stopping ComfyUI, the text engine and the voice engine, freeing GPU memory, installing what a
// recipe needs, updates and Wallpaper Engine wallpapers. Anything that stops, unloads, downloads or restarts asks
// for the user's yes first.
import { Cpu, Download, Gauge, ScrollText, Power, RefreshCw, Server, Wallpaper } from 'lucide-react'
import type { ThemeSettings, UpdateState } from '@shared/types'
import { invoke } from '@/lib/api'
import { accentsForBackground } from '@/lib/theme'
import { isPhone } from '@/lib/platform'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { confirmed, fail, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { within } from './app-util'
import { recipesNow } from './media-util'

const gb = (b?: number): string | undefined => (b ? `${Math.round(b / 1e8) / 10} GB` : undefined)

/** A yes-first answer for one action of a multi-action tool. */
function askFirst(what: string, why: string): ReturnType<typeof ok> {
  return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `${what} ${why}. Tell the user and ask; only if they say yes, call again with confirm: true.` }) }
}

const CONFIRM = { confirm: { type: 'boolean', description: 'Only after the user clearly said yes to exactly this.' } } as const

async function statusPart(part: string): Promise<Record<string, unknown>> {
  const want = (p: string): boolean => part === 'all' || part === p
  const out: Record<string, unknown> = {}
  const [mem, comfy, llama, voice, harness, update, remote, cluster] = await Promise.all([
    want('gpus') ? within(invoke('gpu:memory'), 6000) : undefined,
    want('comfyui') ? within(invoke('comfy:status')) : undefined,
    want('text_engine') ? within(invoke('llama:status')) : undefined,
    want('voice') ? within(invoke('voice:engineStatus')) : undefined,
    want('agents') ? within(invoke('agents:status')) : undefined,
    want('updates') ? within(invoke('update:get')) : undefined,
    want('phone') ? within(invoke('remote:status')) : undefined,
    want('computers') ? within(invoke('cluster:status')) : undefined
  ])
  if (want('gpus'))
    out.gpus = mem
      ? {
          gpus: mem.gpus.map((g) => ({ key: g.key, gpu: g.label, pc: g.pc, used: gb(g.used), total: gb(g.total) })),
          holders: mem.holders.map((h) => ({ id: h.id, what: h.label, ...(h.pc ? { pc: h.pc } : {}), loaded: h.detail, ...(h.bytes ? { size: gb(h.bytes) } : {}), ...(h.busy ? { busy: true } : {}) })),
          ...(mem.others.length ? { other_programs: mem.others.slice(0, 6).map((o) => `${o.name}${o.self ? ' (Stitch)' : ''}: ${gb(o.bytes)}`) } : {})
        }
      : 'unknown (didn’t answer in time)'
  if (want('comfyui'))
    out.comfyui = (comfy ?? useGen.getState().comfy).map((c) => ({
      id: c.connectorId,
      name: c.name,
      state: c.online ? 'online' : c.processState,
      ...(c.gpu ? { gpu: c.gpu } : {}),
      ...(c.node ? { pc: c.node.name } : {}),
      managed: c.managed,
      ...(c.queueRemaining ? { queue: c.queueRemaining } : {}),
      ...(c.vramTotal ? { vram_free: `${gb(c.vramFree)} of ${gb(c.vramTotal)}` } : {}),
      ...(c.error ? { error: c.error } : {}),
      ...(c.nodeOwned ? { note: 'the linked PC’s own — only it can stop it' } : {})
    }))
  if (want('text_engine') && llama)
    out.text_engine = {
      state: llama.state,
      ...(llama.model ? { model: llama.model } : {}),
      ...(llama.installed ? { build: `${llama.installed.tag} (${llama.installed.flavor})` } : {}),
      ...(llama.devices?.length ? { on: llama.devices.map((d) => `${d.label} ${Math.round(d.split * 100)}%`) } : {}),
      ...(llama.step ? { doing: llama.step.label } : {}),
      ...(llama.error ? { error: llama.error } : {})
    }
  if (want('voice') && voice)
    out.voice_engine = {
      installed: voice.installed,
      running: voice.running,
      busy: voice.busy,
      ...(voice.device ? { device: voice.device } : {}),
      engines: (voice.engines ?? []).map((e) => `${e.name} [${e.id}]: ${e.installed ? 'installed' : e.kind === 'cloud' ? 'needs an API key' : 'not installed'}`),
      models: voice.models.map((m) => `${m.label} [${m.id}]${m.downloaded ? '' : ' (not downloaded)'}`),
      ...(voice.activity ? { doing: voice.activity.label } : {}),
      ...(voice.error ? { error: voice.error } : {})
    }
  if (want('agents') && harness)
    out.agent_engines = harness.harnesses.map((h) => ({ id: h.id, name: h.name, available: h.available, running: h.running, ...(h.disabled ? { switched_off: true } : {}), ...(h.version ? { version: h.version } : {}), ...(h.error ? { error: h.error } : {}) }))
  if (want('updates') && update)
    out.updates = { running: update.current, status: update.status, ...(update.version ? { newest: update.version } : {}), ...(update.channel ? { channel: update.channel } : {}), ...(update.progress ? { downloaded: `${Math.round(update.progress.percent)}%` } : {}), ...(update.error ? { error: update.error } : {}) }
  if (want('phone') && remote)
    out.phone_link = {
      enabled: remote.enabled,
      running: remote.running,
      port: remote.port,
      paired_phones: remote.devices.map((d) => `${d.name}${d.lastSeenAt ? ` (seen ${new Date(d.lastSeenAt).toISOString().slice(0, 16).replace('T', ' ')})` : ''}`),
      anywhere: remote.anywhere?.mode ?? 'off',
      ...(remote.direct ? { direct_wifi: `${remote.direct.mode} (${remote.direct.state})` } : {})
    }
  if (want('computers') && cluster)
    out.linked_pcs = {
      role: cluster.role,
      name: cluster.name,
      ...(cluster.role === 'main' ? { nodes: cluster.nodes.map((n) => `${n.name}: ${n.state}`) } : { lending_to: cluster.node.mains.map((m) => `${m.name}${m.online ? '' : ' (away)'}`) })
    }
  return out
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'system_status',
      group: 'system',
      description:
        'What runs underneath, in one read: every GPU (this PC’s and linked PCs’) with memory used and what holds it (holder ids for free_gpu_memory), ComfyUI instances, the llama.cpp text engine, the voice engine and its models, agent engines (DeepSeek Harness / Hermes), updates, the phone link and linked PCs. `part` reads only one of them.',
      parameters: { type: 'object', properties: { part: { type: 'string', enum: ['all', 'gpus', 'comfyui', 'text_engine', 'voice', 'agents', 'updates', 'phone', 'computers'], description: 'Default all.' } } }
    },
    ui: { running: 'Checking the system', done: 'Checked the system', icon: Gauge, detail: 'part' },
    run: async (args) => ok(await statusPart(str(args.part) || 'all'))
  },
  {
    spec: {
      name: 'app_log',
      group: 'system',
      description:
        'The last lines of Stitch’s own log (logs/main.log on the PC): crashes, hangs (with what held the app up), errors talking to model servers (LM Studio, Ollama, llama.cpp, OpenAI…), failed renders and engine problems. `filter` keeps only lines containing it (e.g. "llm", "hang", "crash", "comfy"). Read it when something failed and the reason isn’t on screen.',
      parameters: { type: 'object', properties: { lines: { type: 'number', description: 'How many (default 60, at most 400).' }, filter: { type: 'string' } } }
    },
    ui: { running: 'Reading the log', done: 'Read the log', icon: ScrollText, detail: 'filter' },
    run: async (args) => {
      const lines = await invoke('app:logTail', typeof args.lines === 'number' ? args.lines : 60, str(args.filter) || undefined)
      return ok({ lines: lines.length ? lines : ['(nothing logged yet — or nothing matches)'] })
    }
  },
  {
    spec: {
      name: 'comfyui',
      group: 'system',
      description:
        'Start, stop or restart a ComfyUI instance Stitch runs (Settings → GPUs), or read its last log lines. Instance by id or name (system_status part comfyui lists them; default: the first one). Stopping or restarting cancels nothing queued but interrupts a running render, so it asks first.',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['start', 'stop', 'restart', 'logs'] }, instance: { type: 'string', description: 'Connector id or name.' }, ...CONFIRM },
        required: ['action']
      }
    },
    ui: { running: 'Working on ComfyUI', done: 'Worked on ComfyUI', icon: Server, detail: 'action' },
    run: async (args, ctx) => {
      const list = (await within(invoke('comfy:status'))) ?? useGen.getState().comfy
      const want = str(args.instance).trim().toLowerCase()
      const c = want ? (list.find((x) => x.connectorId === want || x.name.toLowerCase() === want) ?? list.find((x) => x.name.toLowerCase().includes(want))) : list[0]
      if (!c) return fail(list.length ? `No ComfyUI "${str(args.instance)}". There are: ${list.map((x) => `${x.name} [${x.connectorId}]`).join(', ')}.` : 'No ComfyUI is set up (Settings → GPUs, or Connectors).')
      const action = str(args.action)
      if (action === 'logs') return ok({ instance: c.name, log: (await invoke('comfy:logs', c.connectorId)).slice(-40) })
      if (!c.managed && action !== 'start') return fail(`${c.name} isn’t run by Stitch (${c.processState}); it’s stopped where it was started.`)
      if (c.nodeOwned && action !== 'start') return fail(`${c.name} belongs to the linked PC ${c.node?.name ?? ''}; only it can stop it.`)
      if ((action === 'stop' || action === 'restart') && !confirmed(args, ctx, 'caution')) return askFirst(`${action === 'stop' ? 'Stopping' : 'Restarting'} ${c.name}`, `stops renders on it${c.queueRemaining ? ` (${c.queueRemaining} queued)` : ''} until it’s back`)
      if (action === 'start') await invoke('comfy:launch', c.connectorId)
      else if (action === 'stop') await invoke('comfy:stop', c.connectorId)
      else if (action === 'restart') {
        await invoke('comfy:stop', c.connectorId)
        await invoke('comfy:launch', c.connectorId)
      } else return fail('action is start, stop, restart or logs.')
      return ok({ instance: c.name, done: action, note: action === 'stop' ? 'Stopped.' : 'Starting — it takes a little while to come online (system_status part comfyui).' })
    }
  },
  {
    spec: {
      name: 'free_gpu_memory',
      group: 'system',
      destructive: true,
      description:
        'Unload models to free GPU memory, like Settings → GPUs → Free GPU memory: the llama.cpp engine, the voice engine, ComfyUI’s cached models, and the user’s own LM Studio / Ollama models. Nothing is killed; they load again when needed. Give holder ids from system_status (part gpus) or nothing for all. Always ask first — it may unload the user’s own models.',
      parameters: { type: 'object', properties: { holders: { type: 'array', items: { type: 'string' }, description: 'Holder ids (e.g. "llama", "voice", "comfy:<id>", "lmstudio:<id>"); default all.' } } }
    },
    ui: { running: 'Freeing GPU memory', done: 'Freed GPU memory', icon: Cpu },
    run: async (args) => {
      if (isPhone) return fail('Free GPU memory from the PC.')
      const ids = Array.isArray(args.holders) && args.holders.length ? args.holders.map(String) : undefined
      const r = await invoke('gpu:free', ids)
      return ok({ results: r.results.map((x) => ({ what: x.label, ok: x.ok, ...(x.error ? { error: x.error } : {}), ...(x.note ? { note: x.note } : {}) })), freed: gb(Math.max(0, r.before - r.after)) ?? '0 GB' })
    }
  },
  {
    spec: {
      name: 'text_engine',
      group: 'system',
      description:
        'Stitch’s llama.cpp text engine (Settings → Text engine): status, load a GGUF model (optionally with a context size; it spreads over GPUs as the settings say and loads the rest into RAM), unload it, or its log. Model by file name (list_text_models connector "llama.cpp" lists them).',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['status', 'load', 'unload', 'logs'] }, model: { type: 'string', description: 'load: GGUF file name.' }, ctx: { type: 'number', description: 'load: context size in tokens.' }, ...CONFIRM },
        required: ['action']
      }
    },
    ui: { running: 'Working on the text engine', done: 'Worked on the text engine', icon: Cpu, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      if (action === 'status') return ok((await statusPart('text_engine')).text_engine as Record<string, unknown>)
      if (action === 'logs') return ok({ log: (await invoke('llama:logs')).slice(-40) })
      if (action === 'unload') {
        const s = await invoke('llama:status')
        if (s.state !== 'running' && s.state !== 'starting') return ok({ note: 'Nothing is loaded.' })
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Unloading ${s.model ?? 'the text engine’s model'}`, 'stops any chat or story that is using it right now')
        const after = await invoke('llama:stop')
        return ok({ state: after.state })
      }
      if (action === 'load') {
        const ctx = args.ctx === undefined ? undefined : Math.round(num(args.ctx, 512, 1048576, 8192))
        const s = await invoke('llama:load', { ...(str(args.model) ? { model: str(args.model) } : {}), ...(ctx ? { ctx } : {}) })
        return ok({ state: s.state, ...(s.model ? { model: s.model } : {}), ...(s.error ? { error: s.error } : {}), note: s.state === 'running' ? 'Loaded.' : 'Loading — check with text_engine status.' })
      }
      return fail('action is status, load, unload or logs.')
    }
  },
  {
    spec: {
      name: 'voice_engine',
      group: 'system',
      description:
        'The local voice engine: status (engines, models, downloaded or not), start, stop, install an engine (qwen3, kokoro, pocket… — downloads packages and weights) or download one model’s weights. Installing and downloading ask first (they download gigabytes); stopping asks first (it ends voice chats).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'start', 'stop', 'install', 'download_model'] },
          engine: { type: 'string', description: 'install: engine id (system_status part voice lists them).' },
          model: { type: 'string', description: 'download_model: model id.' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on the voice engine', done: 'Worked on the voice engine', icon: Power, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      if (action === 'status') return ok((await statusPart('voice')).voice_engine as Record<string, unknown>)
      if (action === 'start') {
        await invoke('voice:engineStart')
        return ok({ note: 'Starting.' })
      }
      if (action === 'stop') {
        if (!confirmed(args, ctx, 'caution')) return askFirst('Stopping the voice engine', 'ends voice chats and speech in progress')
        await invoke('voice:engineStop')
        return ok({ note: 'Stopped.' })
      }
      if (action === 'install') {
        const engines = await invoke('voice:engines')
        const want = str(args.engine).trim()
        const e = engines.find((x) => x.id === want || x.id === want.toLowerCase()) ?? engines.find((x) => x.name.toLowerCase().includes(want.toLowerCase()))
        if (!e) return fail(`No voice engine "${str(args.engine)}". There are: ${engines.map((x) => `${x.name} [${x.id}]`).join(', ')}.`)
        if (e.kind === 'cloud') return fail(`${e.name} is a cloud voice: the user adds its API key under Connectors.`)
        if (e.installed) return ok({ note: `${e.name} is already installed.` })
        // Downloads ask every time, whatever the chat's approval mode (like download_model).
        if (args.confirm !== true) return askFirst(`Installing ${e.name}`, `downloads its packages and weights${e.sizeBytes ? ` (about ${gb(e.sizeBytes)})` : ''} from the internet`)
        void invoke('voice:installEngine', e.id).catch(() => {})
        return ok({ note: `Installing ${e.name} — it takes a while; voice_engine status shows progress.` })
      }
      if (action === 'download_model') {
        const st = await invoke('voice:engineStatus')
        const m = st.models.find((x) => x.id === str(args.model)) ?? st.models.find((x) => x.label.toLowerCase().includes(str(args.model).toLowerCase()))
        if (!m) return fail(`No voice model "${str(args.model)}". There are: ${st.models.map((x) => x.id).join(', ')}.`)
        if (m.downloaded) return ok({ note: `${m.label} is already downloaded.` })
        if (args.confirm !== true) return askFirst(`Downloading ${m.label}`, 'downloads its weights from the internet')
        void invoke('voice:engineDownload', m.id).catch(() => {})
        return ok({ note: `Downloading ${m.label}.` })
      }
      return fail('action is status, start, stop, install or download_model.')
    }
  },
  {
    spec: {
      name: 'install_models',
      group: 'system',
      description:
        'Install the model files a recipe needs (the same as its Install missing models button): first call shows what would download (files, size, alternatives); with confirm: true it starts the downloads into the models folder. Recipe by id or name (recipe_params lists them).',
      parameters: { type: 'object', properties: { recipe: { type: 'string' }, option: { type: 'string', description: 'Another download option (alternative id from the first answer).' }, ...CONFIRM }, required: ['recipe'] }
    },
    ui: { running: 'Getting models', done: 'Got models', icon: Download, detail: 'recipe' },
    run: async (args) => {
      const recipes = await recipesNow()
      const raw = str(args.recipe).trim()
      const want = raw.toLowerCase()
      const r = recipes.find((x) => x.id === raw || x.id.toLowerCase() === want || x.name.toLowerCase() === want) ?? recipes.find((x) => x.name.toLowerCase().includes(want) || x.id.toLowerCase().includes(want))
      if (!r) return fail(`No recipe "${str(args.recipe)}".`)
      const plan = await invoke('models:installPlan', r.id, str(args.option) || undefined)
      const missing = plan.files.filter((f) => f.status === 'missing')
      if (!missing.length && !plan.unknown.length) return ok({ recipe: r.name, note: 'Everything it needs is already there (or downloading).' })
      if (plan.gated && !plan.hasHfToken) return fail(`${r.name}’s files need a Hugging Face sign-in token — the user adds it on the Models page.`)
      // Always the user's yes first — whatever the chat's approval mode (gigabytes; like download_model).
      if (args.confirm !== true) {
        return {
          text: JSON.stringify({
            ok: false,
            needsConfirmation: true,
            recipe: r.name,
            download: gb(plan.bytes),
            files: missing.map((f) => `${f.label}: ${f.name}`),
            ...(plan.unknown.length ? { no_source: plan.unknown } : {}),
            ...(plan.alternatives.length > 1 ? { options: plan.alternatives.map((a) => ({ id: a.id, name: a.name, size: gb(a.bytes) })) } : {}),
            error: 'Downloading needs the user’s yes: tell them what and how big; call again with confirm: true (and option for another choice).'
          })
        }
      }
      const started = await invoke('models:install', { recipeId: r.id, entryId: plan.entryId })
      return ok({ recipe: r.name, downloading: started.length, size: gb(plan.bytes), note: 'Downloads run in the background (Models page shows them); the recipe becomes available when they finish.' })
    }
  },
  {
    spec: {
      name: 'updates',
      group: 'system',
      description: 'Stitch’s own updates: status, check now, download the newest, or install it (restarts Stitch — ask first).',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'check', 'download', 'install'] }, ...CONFIRM }, required: ['action'] }
    },
    ui: { running: 'Checking for updates', done: 'Checked for updates', icon: RefreshCw, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      const brief = (u: UpdateState): Record<string, unknown> => ({
        running: u.current,
        status: u.status,
        ...(u.version ? { newest: u.version } : {}),
        ...(u.progress ? { downloaded: `${Math.round(u.progress.percent)}%` } : {}),
        ...(u.error ? { error: u.error } : {})
      })
      if (action === 'status') return ok(brief(await invoke('update:get')))
      if (action === 'check') return ok(brief(await invoke('update:check')))
      if (action === 'download') {
        await invoke('update:download')
        return ok(brief(await invoke('update:get')))
      }
      if (action === 'install') {
        const u = await invoke('update:get')
        if (u.status !== 'downloaded') return fail(`No update is ready to install (${u.status}).`)
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Installing Stitch ${u.version ?? ''}`, 'closes and restarts Stitch (renders in progress stop)')
        await invoke('update:install')
        return ok({ note: 'Restarting to install.' })
      }
      return fail('action is status, check, download or install.')
    }
  },
  {
    spec: {
      name: 'wallpaper',
      group: 'system',
      description: 'Wallpaper Engine wallpapers installed on this PC: list them (title, type, id), or apply one as Stitch’s background (accents follow it when they’re automatic). Finding new ones on the Workshop: Settings → Appearance → Discover.',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'apply'] }, wallpaper: { type: 'string', description: 'apply: id or title.' }, search: { type: 'string', description: 'list: only titles / tags with these words.' } }, required: ['action'] }
    },
    ui: { running: 'Looking at wallpapers', done: 'Changed the wallpaper', icon: Wallpaper, detail: 'wallpaper' },
    run: async (args) => {
      if (isPhone) return fail('Wallpapers are on the PC.')
      const all = await invoke('wallpaper:list')
      const q = str(args.search).toLowerCase()
      if (str(args.action) === 'list') {
        const hits = all.filter((w) => !q || `${w.title} ${(w.tags ?? []).join(' ')}`.toLowerCase().includes(q))
        return ok({ wallpapers: hits.slice(0, 60).map((w) => ({ id: w.id, title: w.title, type: w.type, ...(w.contentRating && w.contentRating !== 'Everyone' ? { rating: w.contentRating } : {}) })), ...(hits.length > 60 ? { more: hits.length - 60 } : {}), ...(all.length ? {} : { note: 'No Wallpaper Engine wallpapers found on this PC.' }) })
      }
      const raw = str(args.wallpaper).trim()
      const want = raw.toLowerCase()
      const w = all.find((x) => x.id === raw || x.title.toLowerCase() === want) ?? all.find((x) => x.title.toLowerCase().includes(want))
      if (!w || !want) return fail(`No wallpaper "${str(args.wallpaper)}". wallpaper list shows them.`)
      if (w.type === 'application') return fail(`${w.title} is an application wallpaper — Stitch can’t show those.`)
      const r = await invoke('wallpaper:apply', w.id)
      const settings = useSettings.getState()
      const theme = settings.settings?.theme
      const fresh = !theme?.background.wallpaperId
      const patch: Partial<ThemeSettings> = { background: { ...r.background, dim: fresh ? r.background.dim : (theme?.background.dim ?? r.background.dim), blur: theme?.background.blur ?? 0, audio: theme?.background.audio } }
      if (fresh) Object.assign(patch, { glass: -1, glassBlur: -1 })
      if (theme?.accentMode === 'auto') {
        const picked = await accentsForBackground(r.background, r.background.preview, r.schemeColor).catch(() => null)
        if (picked) Object.assign(patch, picked)
      }
      await settings.update({ theme: patch })
      return ok({ applied: w.title, type: w.type })
    }
  }
]
