// App tools: system — what runs underneath and its switches: one status read (GPUs and what holds their memory,
// ComfyUI instances, the llama.cpp text engine, the voice engine, agent harnesses, updates, the phone link, linked
// PCs), starting / stopping ComfyUI, the text engine and the voice engine, freeing GPU memory, installing what a
// recipe needs, updates and Wallpaper Engine wallpapers. Anything that stops, unloads, downloads or restarts asks
// for the user's yes first.
import { ArrowLeftRight, Cpu, Download, Gauge, Microchip, ScrollText, Power, RefreshCw, Server, ShieldCheck, Wallpaper } from 'lucide-react'
import { firewallNote, profileWords, type FirewallState } from '@shared/firewall'
import type { LlamaModelLoad, ThemeSettings, UpdateState } from '@shared/types'
import { strataOf, type StrataInstallRequest, type StrataStatus } from '@shared/strata'
import { modelTips } from '@shared/model-tips'
import { withModelLoad } from '@shared/llama'
import { poolRam, poolSummary, type PoolDevice } from '@shared/pool'
import type { SyncChoice, SyncCounts, SyncView } from '@shared/cluster-sync'
import { invoke } from '@/lib/api'
import { accentsForBackground } from '@/lib/theme'
import { isPhone } from '@/lib/platform'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { cleanLoad, keepLoad, toLmTarget } from '@/features/settings/server/load-keep'
import { navigateApp } from '../app-nav'
import { confirmed, fail, lookup, num, ok, str } from '../helpers'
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
  const [mem, comfy, llama, voice, harness, update, remote, cluster, strata] = await Promise.all([
    want('gpus') ? within(invoke('gpu:memory'), 6000) : undefined,
    want('comfyui') ? within(invoke('comfy:status')) : undefined,
    want('text_engine') ? within(invoke('llama:status')) : undefined,
    want('voice') ? within(invoke('voice:engineStatus')) : undefined,
    want('agents') ? within(invoke('agents:status')) : undefined,
    want('updates') ? within(invoke('update:get')) : undefined,
    want('phone') ? within(invoke('remote:status')) : undefined,
    want('computers') ? within(invoke('cluster:status')) : undefined,
    want('strata') || want('text_engine') ? within(invoke('strata:status')) : undefined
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
  if ((want('strata') || want('text_engine')) && strata && strata.state !== 'missing')
    out.strata = {
      state: strata.state,
      ...(strata.modelName ? { running: strata.modelName, loaded: strata.loaded !== false, ...(strata.busy ? { busy: true } : {}), ...(strata.external ? { started_outside_stitch: true } : {}) } : {}),
      ...(strata.load ? { loading: strata.load.step } : {}),
      installed: strata.models.map((m) => m.name),
      ...(strata.install?.running ? { installing: `${strata.install.title}${strata.install.step ? ` · ${strata.install.step}` : ''}` } : {})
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
        'What runs underneath, in one read: every GPU (this PC’s and linked PCs’) with memory used and what holds it (holder ids for free_gpu_memory), ComfyUI instances, the llama.cpp text engine, Strata (the big local model), the voice engine and its models, agent engines (DeepSeek Harness / Hermes), updates, the phone link and linked PCs. `part` reads only one of them.',
      parameters: { type: 'object', properties: { part: { type: 'string', enum: ['all', 'gpus', 'comfyui', 'text_engine', 'strata', 'voice', 'agents', 'updates', 'phone', 'computers'], description: 'Default all.' } } }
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
      name: 'comfyui_engine',
      group: 'system',
      description:
        'Stitch’s own ComfyUI (Settings → GPUs → ComfyUI): status (version, where, in use, updates, the address for other apps); setup (downloads Python + PyTorch, ~7 GB — always the user’s yes); check_update; update (to the latest release or `version`: installed next to the one in use, checked against Stitch’s recipes, switched once renders are done — ask first); rollback (back to the version before); update_torch (the newest PyTorch / CUDA for this PC now — Stitch also does this by itself, tested first, about 3 GB) / rollback_torch (back to the PyTorch before); check_card (a Radeon that shares the PC’s memory — Ryzen AI graphics: measure again how much of the card’s own memory ComfyUI can hold; ComfyUI stops for about a minute; status lists what was found under cards); use ("bundled" = Stitch’s own, "external" = the user’s own ComfyUI folder / Stability Matrix); auto_start / auto_update (true/false); expose (other apps: on, host "local" | "lan", port, cors — opening it to the network always needs the user’s yes).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'setup', 'check_update', 'update', 'rollback', 'update_torch', 'rollback_torch', 'check_card', 'use', 'auto_start', 'auto_update', 'expose'] },
          version: { type: 'string', description: 'update: a release ("0.43.0"); default the latest.' },
          dir: { type: 'string', description: 'setup: the folder (default the suggested drive).' },
          which: { type: 'string', enum: ['bundled', 'external'], description: 'use: which ComfyUI Stitch runs.' },
          on: { type: 'boolean', description: 'auto_start / auto_update / expose.' },
          host: { type: 'string', enum: ['local', 'lan'], description: 'expose: this PC only, or the network.' },
          port: { type: 'number', description: 'expose: default 8188.' },
          cors: { type: 'string', description: 'expose: web pages allowed ("*" any, origins comma-separated, "" apps only).' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on ComfyUI', done: 'Worked on ComfyUI', icon: Server, detail: 'action' },
    run: async (args, ctx) => {
      if (isPhone && str(args.action) !== 'status') return fail('Stitch’s ComfyUI is set up and changed on the PC.')
      const st = await invoke('comfyEngine:status')
      const action = str(args.action)
      const view = (s: typeof st): Record<string, unknown> => ({
        bundled: s.bundled,
        installed: s.installed ? { version: s.installed.version, torch: s.installed.torch, cuda: s.installed.cuda, previous: s.installed.previous?.version } : null,
        in_use: s.inUse,
        folder: s.root,
        your_comfyui: s.external,
        busy: s.busy ? (s.activity?.label ?? s.busy) : undefined,
        error: s.error,
        update: s.update.latest ? { latest: s.update.latest, available: !!s.update.available, failed: s.update.failed } : undefined,
        torch_update: s.torch.latest ? { latest: s.torch.latest, available: !!s.torch.available, failed: s.torch.failed } : undefined,
        other_apps: s.expose.on ? { urls: s.expose.urls, answering: s.expose.target?.name, error: s.expose.error } : 'off'
      })
      // Cards that share the PC's memory: what ComfyUI can really hold on them (AMD's runtime gives one program only part).
      const cards = async (): Promise<Record<string, unknown>> => {
        const noted = (await invoke('gpu:list').catch(() => [])).filter((g) => g.comfyNote)
        return noted.length ? { cards: noted.map((g) => ({ gpu: g.index, name: g.name, comfyui_can_hold_gb: Math.round(((g.comfyMB ?? g.memoryMB) / 1024) * 10) / 10, keeps_models_on_the_card: !!g.comfyHold && useSettings.getState().settings?.gpu.keepOnCard !== false, note: g.comfyNote })) } : {}
      }
      if (action === 'status') return ok({ ...view(st), ...(await cards()) })
      if (action === 'check_card') {
        if (!st.installed) return fail('Stitch’s ComfyUI isn’t set up yet (action setup).')
        if (!confirmed(args, ctx, 'caution')) return askFirst('Measuring the card’s memory', 'Stitch’s ComfyUI stops for about a minute (renders in progress finish first) and starts again with what it found')
        await invoke('comfyEngine:checkCard')
        return ok({ measured: true, ...(await cards()) })
      }
      const e = useSettings.getState().settings?.comfyEngine ?? {}
      if (action === 'setup') {
        if (st.installed) return ok({ note: `ComfyUI ${st.installed.version} is already set up.`, ...view(st) })
        if (args.confirm !== true) return askFirst('Setting up Stitch’s ComfyUI', `downloads Python and PyTorch for this PC (about ${st.gpu ? 7 : 2} GB) into ${str(args.dir) || 'the suggested folder'}`)
        void invoke('comfyEngine:install', str(args.dir) ? { dir: str(args.dir) } : null).catch(() => {})
        return ok({ started: true, note: 'Setting up — progress shows in Settings → GPUs → ComfyUI (comfyui_engine status).' })
      }
      if (action === 'check_update') return ok({ ...(await invoke('comfyEngine:checkUpdate')) })
      if (action === 'update') {
        if (!st.installed) return fail('Stitch’s ComfyUI isn’t set up yet (action setup).')
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Updating ComfyUI${str(args.version) ? ` to ${str(args.version)}` : ''}`, 'installs it next to the one in use and switches once its checks pass and renders are done')
        void invoke('comfyEngine:update', str(args.version) || null).catch(() => {})
        return ok({ started: true })
      }
      if (action === 'rollback') {
        if (!st.installed?.previous) return fail('There is no earlier version to go back to.')
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Going back to ComfyUI ${st.installed.previous.version}`, 'Stitch’s ComfyUIs restart into it once their renders are done')
        void invoke('comfyEngine:rollback').catch(() => {})
        return ok({ started: true })
      }
      if (action === 'update_torch') {
        if (!st.installed) return fail('Stitch’s ComfyUI isn’t set up yet (action setup).')
        if (!confirmed(args, ctx, 'caution')) return askFirst('Updating PyTorch and CUDA', 'downloads the newest build for this GPU (about 3 GB), tests ComfyUI on it and switches once renders are done')
        void invoke('comfyEngine:updateTorch').catch(() => {})
        return ok({ started: true })
      }
      if (action === 'rollback_torch') {
        if (!st.installed?.torchBefore) return fail('There is no earlier PyTorch to go back to.')
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Going back to PyTorch ${st.installed.torchBefore.torch}`, 'ComfyUI restarts on it once renders are done; int8 models may run slower')
        void invoke('comfyEngine:rollbackTorch').catch(() => {})
        return ok({ started: true })
      }
      if (action === 'use') {
        const which = str(args.which)
        if (which !== 'bundled' && which !== 'external') return fail('which is "bundled" or "external".')
        if (which === 'external' && !st.external) return fail('There’s no other ComfyUI on this PC (Settings → General → ComfyUI folder).')
        if (which === 'bundled' && !st.installed) return fail('Stitch’s ComfyUI isn’t set up yet (action setup).')
        await useSettings.getState().update({ comfyEngine: { use: which } })
        await invoke('gpu:apply')
        return ok({ using: which === 'bundled' ? 'Stitch’s own ComfyUI' : st.external })
      }
      if (action === 'auto_start' || action === 'auto_update') {
        if (typeof args.on !== 'boolean') return fail('on is true or false.')
        await useSettings.getState().update(action === 'auto_start' ? { comfyEngine: { autoStart: args.on }, comfyAutoLaunch: args.on } : { comfyEngine: { autoUpdate: args.on } })
        return ok({ [action]: args.on })
      }
      if (action === 'expose') {
        const host = args.host === 'lan' ? 'lan' : args.host === 'local' ? 'local' : (e.expose?.host ?? 'local')
        const on = typeof args.on === 'boolean' ? args.on : true
        // Its own sign-in-less API on the network: the user's yes every time, whatever the approval mode.
        if (on && host === 'lan' && args.confirm !== true) return askFirst('Opening Stitch’s ComfyUI to your network', 'anyone on the network can run workflows and install custom nodes on it — it has no sign-in')
        const port = typeof args.port === 'number' && args.port >= 1024 && args.port < 65536 ? Math.round(args.port) : e.expose?.port
        await useSettings.getState().update({ comfyEngine: { expose: { ...e.expose, on, host, ...(port ? { port } : {}), ...(typeof args.cors === 'string' ? { cors: args.cors } : {}) } } })
        await new Promise((r) => setTimeout(r, 600))
        return ok(view(await invoke('comfyEngine:status')).other_apps as Record<string, unknown>)
      }
      return fail('action is status, setup, check_update, update, rollback, update_torch, rollback_torch, use, auto_start, auto_update or expose.')
    }
  },
  {
    spec: {
      name: 'chatgpt_plan',
      group: 'system',
      description:
        'OpenAI on the user’s ChatGPT plan, through Codex (Connectors → OpenAI → ChatGPT plan): status = signed in or not, the plan, how much of each limit window is used and when it resets, which Codex runs and whether a newer one is out. update_codex installs the newest now (Stitch also keeps it current by itself; about 500 MB). Signing in is theirs, in their browser: send them to Connectors → OpenAI, or sign_in with their yes.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'sign_in', 'update_codex'] },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Checking your ChatGPT plan', done: 'Checked your ChatGPT plan', icon: Server, detail: 'action' },
    run: async (args) => {
      if (str(args.action) === 'sign_in') {
        if (isPhone) return fail('Signing in to Codex is done on the PC.')
        if (args.confirm !== true) return askFirst('Signing in to your ChatGPT account', 'opens the sign-in page in your browser; Codex keeps what comes back')
        await invoke('codex:signIn')
        return ok({ started: true, note: 'The sign-in page is open in their browser.' })
      }
      if (str(args.action) === 'update_codex') {
        if (isPhone) return fail('Codex is updated on the PC.')
        if (args.confirm !== true) return askFirst('Updating Codex', 'downloads the newest release from npm (about 500 MB unpacked), tests it and switches to it')
        void invoke('codex:updateCli').catch(() => {})
        return ok({ started: true })
      }
      const st = await invoke('codex:status', true)
      return ok({
        codex_installed: st.installed,
        signed_in: st.signedIn,
        plan: st.plan,
        limits: st.limits?.windows.map((w) => ({ window: w.label, used_percent: w.usedPercent, resets_at: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : undefined })),
        limit_reached: st.limits?.reached,
        codex: st.cli ? { version: st.cli.version, runs: st.cli.source, latest: st.cli.latest, updating: st.cli.updating?.phase, error: st.cli.error } : undefined,
        error: st.error
      })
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
      name: 'strata',
      group: 'system',
      description:
        'Strata — the big local text model (Qwen3.8-Flash-Next, 125B, on this PC’s GPU + RAM; Settings → Text engine → Strata). status: running / loading step by step / installed models / install progress. start (model = an installed model’s id or name; loading takes a minute or more), stop (a Strata the user runs themselves is only unloaded), unload / load (the server stays; it also loads by itself on the next request), models, catalog (what its setup offers and what fits this PC), plan (an install’s download / disk / RAM check — nothing runs), install (downloads 58–111 GB: ALWAYS ask the user first, confirm: true only after they agreed to that size), install_progress, cancel_install, logs, settings (start_on_use, give_way, idle_unload minutes, reserve_gb, keep_running). Its models are under connector "Strata" in the model pickers.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'start', 'stop', 'unload', 'load', 'models', 'catalog', 'plan', 'install', 'install_progress', 'cancel_install', 'logs', 'settings'] },
          model: { type: 'string', description: 'start: installed model id ("swift-iq3_xxs") or name. plan / install: the size (Q2_0, IQ2_XS, IQ3_XXS, IQ3_S, IQ1_M, UD-IQ4_XS…).' },
          family: { type: 'string', description: 'plan / install: qwen, swift, coder, unsloth.' },
          context: { type: 'number', description: 'plan / install: context in tokens (from catalog contexts).' },
          images: { type: 'string', enum: ['no', 'gpu', 'cpu'], description: 'plan / install: let it read pictures.' },
          gpus: { type: 'array', items: { type: 'number' }, description: 'plan / install: GPUs sharing the model (nvidia-smi numbers).' },
          gguf_dir: { type: 'string', description: 'plan / install: a folder with model files the user already has (nothing is downloaded).' },
          which: { type: 'string', enum: ['server', 'engine', 'setup'], description: 'logs.' },
          start_on_use: { type: 'boolean' },
          give_way: { type: 'boolean' },
          idle_unload: { type: 'number', description: 'Minutes (0 = never).' },
          reserve_gb: { type: 'number', description: 'VRAM left free per GPU when Stitch starts it (0 = its default).' },
          keep_running: { type: 'boolean' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on Strata', done: 'Worked on Strata', icon: Cpu, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      const brief = (st: StrataStatus): Record<string, unknown> => ({
        state: st.state,
        ...(st.dir ? { folder: st.dir, own_copy: !!st.own } : { note: 'Not set up: install it (catalog → plan → install with the user’s yes) or the user points Stitch at their Strata folder in Settings → Text engine → Strata.' }),
        ...(st.modelName ? { running: st.modelName, loaded: st.loaded !== false, busy: !!st.busy, ...(st.external ? { started_outside_stitch: true } : {}) } : {}),
        ...(st.load ? { loading: { step: st.load.step, detail: st.load.detail, progress: st.load.progress, seconds: Math.round((Date.now() - st.load.startedAt) / 1000) } } : {}),
        ...(st.error ? { error: st.error } : {}),
        models: st.models.map((m) => ({ id: m.id, name: m.name, title: m.title, context: m.context, images: m.images, ready: m.ready })),
        ...(st.install ? { install: { running: st.install.running, title: st.install.title, step: st.install.step, download: st.install.download, result: st.install.result, error: st.install.error } } : {})
      })
      const req = (): StrataInstallRequest => ({
        family: str(args.family) || 'qwen',
        model: str(args.model),
        ...(typeof args.context === 'number' ? { context: Math.round(args.context) } : {}),
        ...(args.images === 'gpu' || args.images === 'cpu' ? { images: args.images } : {}),
        ...(Array.isArray(args.gpus) && args.gpus.length ? { gpus: args.gpus.map(Number).filter(Number.isFinite) } : {}),
        ...(str(args.gguf_dir) ? { ggufDir: str(args.gguf_dir) } : {})
      })
      if (action === 'status' || action === 'install_progress') return ok(brief(await invoke('strata:status', true)))
      if (action === 'models') return ok({ models: (await invoke('strata:status', true)).models })
      if (action === 'catalog') {
        const c = await invoke('strata:catalog')
        return ok({ recommendation: c.recommendation, this_pc: c.pc, contexts: c.contexts, families: c.families.map((f) => ({ family: f.family, title: f.title, sizes: f.sizes.map((z) => ({ model: z.model, download_gb: z.downloadGb, ram_gb: z.ramGb, fit: z.fit, installed: z.installed })) })) })
      }
      if (action === 'plan') {
        if (!str(args.model)) return fail('plan needs model (a size) and family — catalog lists them.')
        return ok({ plan: await invoke('strata:plan', req()) })
      }
      if (action === 'install') {
        if (isPhone) return fail('Installing Strata happens on the PC.')
        if (!str(args.model)) return fail('install needs model (a size) and family — catalog lists them, plan shows the download.')
        const p = await invoke('strata:plan', req())
        if (p.diskShort) return fail(p.diskShort)
        // Downloads ask every time, whatever the chat's approval mode (like download_model).
        if (args.confirm !== true) return askFirst(`Installing ${p.title}`, p.downloadGb ? `downloads about ${Math.round(p.downloadGb)} GB from Hugging Face (and Strata’s engine for this PC’s GPU) — 20–90 minutes` : 'sets it up from the model files you have')
        return ok(brief(await invoke('strata:install', req())))
      }
      if (action === 'cancel_install') return ok(brief(await invoke('strata:cancelInstall')))
      if (action === 'start') {
        void invoke('strata:start', str(args.model) || undefined).catch(() => {})
        return ok({ note: 'Starting — loading takes a minute or more; strata status shows the step it’s at.' })
      }
      if (action === 'stop' || action === 'unload') {
        const st = await invoke('strata:status')
        if (!st.port) return ok({ note: 'Strata isn’t running.' })
        if (!confirmed(args, ctx, 'caution')) return askFirst(action === 'stop' ? 'Stopping Strata' : 'Unloading Strata’s model', 'loading it again takes a minute or more, and a reply in progress is waited for')
        const r = action === 'stop' ? await invoke('strata:stop') : await invoke('strata:unload')
        return ok({ ...brief(r), ...('note' in r && r.note ? { note: r.note } : {}) })
      }
      if (action === 'load') {
        void invoke('strata:load').catch(() => {})
        return ok({ note: 'Loading — strata status shows the step it’s at.' })
      }
      if (action === 'logs') return ok({ log: (await invoke('strata:logs', (str(args.which) || 'server') as 'server' | 'engine' | 'setup')).slice(-40) })
      if (action === 'settings') {
        const patch: Record<string, unknown> = {}
        if (typeof args.start_on_use === 'boolean') patch.startOnUse = args.start_on_use
        if (typeof args.give_way === 'boolean') patch.giveWay = args.give_way
        if (typeof args.keep_running === 'boolean') patch.keepRunning = args.keep_running
        if (typeof args.idle_unload === 'number') patch.idleUnload = Math.max(0, Math.round(args.idle_unload))
        if (typeof args.reserve_gb === 'number') patch.reserveGb = Math.max(0, Math.min(12, args.reserve_gb))
        if (!Object.keys(patch).length) return ok({ settings: strataOf(useSettings.getState().settings ?? undefined) })
        await useSettings.getState().update({ strata: patch })
        return ok({ settings: strataOf(useSettings.getState().settings ?? undefined), note: 'reserve_gb applies from Strata’s next start.' })
      }
      return fail('action is status, start, stop, unload, load, models, catalog, plan, install, install_progress, cancel_install, logs or settings.')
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
  },
  {
    spec: {
      name: 'lending_devices',
      group: 'system',
      description:
        'Devices lending their hardware to this PC (Settings → Computers → Devices): a Raspberry Pi, a Linux box, a Mac, a phone or tablet in Termux, a Windows PC without Stitch, each running the Stitch Worker. list = each one’s hardware, whether it may lend now (and why not: offline, on battery, too warm), whether it holds part of the text model, its own models. set = what it may do: lend_memory (layers of the text engine’s model — used only when this PC’s GPUs and RAM can’t hold a model), whole_jobs (its own GGUF models as a connector in the model pickers), only_charging, keep_gb (RAM it never lends), max_temp (°C it steps back above), name. add = opens the pairing dialog for the user (the code and the command to run on the device are theirs — tell them what to do; you never see the code). remove = it forgets this PC (ask first). this_phone (in the Stitch phone app only) = this phone lending itself: on true / false (ask first), or its status without on.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'set', 'add', 'remove', 'this_phone'] },
          on: { type: 'boolean', description: 'this_phone: lend this phone (true) or stop (false).' },
          device: { type: 'string', description: 'set / remove: its name or id.' },
          lend_memory: { type: 'boolean' },
          whole_jobs: { type: 'boolean' },
          only_charging: { type: 'boolean' },
          keep_gb: { type: 'number' },
          max_temp: { type: 'number' },
          name: { type: 'string', description: 'set: a new name.' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Checking the lending devices', done: 'Checked the lending devices', icon: Microchip, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      const all = await invoke('pool:list')
      const brief = (d: PoolDevice): Record<string, unknown> => ({
        id: d.id,
        name: d.name,
        kind: d.kind,
        hardware: poolSummary(d.info),
        online: d.online,
        may_lend: d.available,
        ...(d.why ? { why_not: d.why } : {}),
        lends_up_to: gb(poolRam(d)),
        holds_text_model_layers: !!d.lending,
        ...(d.info?.battery ? { battery: `${Math.round(d.info.battery.level * 100)}%${d.info.battery.charging ? ' charging' : ''}` } : {}),
        ...(d.info?.tempC !== undefined ? { temp_c: Math.round(d.info.tempC) } : {}),
        models: (d.info?.models ?? []).map((m) => m.name),
        ...(d.connectorId ? { connector: d.name } : {}),
        ...(d.offline ? { without_internet: d.offline === 'ready' ? 'works (its llama.cpp build is ready)' : 'needs the internet once for this PC’s llama.cpp build' } : {}),
        ...(d.info?.wifi ? { joins_this_pcs_wifi: d.info.wifi === 'known' ? 'yes, when there’s no router' : d.info.wifi } : {}),
        ...(d.update ? { worker_update: `${d.update.from} → ${d.update.to}: the user runs “${d.info?.platform === 'win32' ? d.update.windows : d.update.command}” on it once` } : {}),
        limits: { lend_memory: d.policy.rpc, whole_jobs: d.policy.jobs, only_charging: d.policy.onlyCharging, keep_gb: d.policy.keepGb, max_temp: d.policy.maxTempC }
      })
      if (action === 'list') return ok({ devices: all.map(brief), ...(all.length ? {} : { note: 'None paired yet — action add opens the pairing dialog for the user.' }) })
      if (action === 'this_phone') {
        const lend = window.stitch.phone?.lend
        if (!lend) return fail('Only the Stitch phone app on Android lends itself — other devices pair with action add.')
        const s = await lend.status()
        if (typeof args.on !== 'boolean') return ok({ supported: s.supported, lending: s.enabled, link: s.state, build: s.build, ...(s.pcName ? { pc: s.pcName } : {}) })
        if (args.on && !confirmed(args, ctx, 'caution')) return askFirst('Lending this phone to the PC', 'keeps its CPU and Wi-Fi busy while the PC’s text model uses it (only while it’s charging), with a notification while it’s on')
        const next = await lend.setEnabled(args.on)
        return ok({ lending: next.enabled, link: next.state })
      }
      if (action === 'add') {
        if (isPhone) return fail('Devices are paired on the PC (Settings → Computers → Devices → Add a device).')
        navigateApp('/settings?tab=computers')
        return ok({ note: 'Opened Settings → Computers. Tell the user to press “Add a device” under “Devices lending their hardware”, then run the command it shows on the device (Raspberry Pi / Linux / Mac: a terminal; Android: Termux; Windows: PowerShell). It needs Python 3 there.' })
      }
      const d = lookup(all, args.device, (x) => x.name)
      if (!d) return fail(`No device "${str(args.device)}" — list shows them.`)
      if (action === 'remove') {
        if (isPhone) return fail('Devices are removed on the PC.')
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Removing ${d.name}`, 'stops what it lends at once, and it forgets this PC — it would have to be paired again with a new code')
        await invoke('pool:remove', d.id)
        return ok({ removed: d.name })
      }
      if (action === 'set') {
        const policy: Record<string, unknown> = {}
        if (typeof args.lend_memory === 'boolean') policy.rpc = args.lend_memory
        if (typeof args.whole_jobs === 'boolean') policy.jobs = args.whole_jobs
        if (typeof args.only_charging === 'boolean') policy.onlyCharging = args.only_charging
        if (args.keep_gb !== undefined) policy.keepGb = num(args.keep_gb, 0, 64, 1.5)
        if (args.max_temp !== undefined) policy.maxTempC = num(args.max_temp, 40, 95, 75)
        const next = await invoke('pool:set', d.id, { ...(str(args.name) ? { name: str(args.name) } : {}), ...(Object.keys(policy).length ? { policy } : {}) })
        return ok({ device: brief(next) })
      }
      return fail('action is list, set, add or remove.')
    }
  },
  {
    spec: {
      name: 'content_sync',
      group: 'system',
      description:
        'Content sync between linked PCs (Settings → Computers): the main and a node it’s linked to hold the same stories, characters, chats, library media (thumbnails and files), songs, timelines, productions, settings for pictures and the profile — kept in step both ways as either side changes them; the main also sets the node’s GPU layout, and renders on the node’s GPUs show up on the main like its own. Model files never move: each PC keeps its own, and the main’s model / LoRA pickers (and find_models) list the node’s as “On <PC>” — a job that picks one runs on the node with its copy. Deletes on either side go to the other side’s Trash; an edit that loses to a newer one on the other PC is kept there as an older copy. list = every linked PC’s sync state (what it’s doing, what went over, files still on their way, notes). preview (pc) = what each PC holds before the first sync. start (pc, keep: "merge" = both PCs’ content kept and joined (nothing lost — the default), "main" = this PC’s content wins and the node’s own goes to its Trash, "node" = the node’s wins and this PC’s own goes to the Trash) — always the user’s yes first; main / node only when they named that choice. stop (pc) = stop syncing (what’s there stays on both). now (pc) = sync at once. On a node: list shows each main; allow (pc) lets a main sync again after stop turned it off here.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'preview', 'start', 'stop', 'now', 'allow'] },
          pc: { type: 'string', description: 'The other PC: its name or id.' },
          keep: { type: 'string', enum: ['merge', 'main', 'node'], description: 'start: whose content to keep on the first sync.' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Checking content sync', done: 'Checked content sync', icon: ArrowLeftRight, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      const status = await invoke('cluster:status')
      const views = await invoke('cluster:sync')
      const peers = status.role === 'main' ? status.nodes.map((n) => ({ id: n.id, name: n.name })) : status.node.mains.map((m) => ({ id: m.id, name: m.name }))
      const brief = (v: SyncView): Record<string, unknown> => ({
        pc: v.peerName,
        id: v.peerId,
        on: v.on,
        state: v.phase,
        ...(v.choice ? { first_sync_kept: v.choice } : {}),
        ...(v.activity ? { doing: v.activity } : {}),
        ...(v.error ? { error: v.error } : {}),
        ...(v.lastAt ? { last_synced: new Date(v.lastAt).toLocaleString() } : {}),
        sent: { documents: v.docsSent, files: v.filesSent, size: gb(v.bytesSent) ?? '0 GB' },
        received: { documents: v.docsGot, files: v.filesGot, size: gb(v.bytesGot) ?? '0 GB' },
        ...(v.filesPending ? { files_on_their_way: v.filesPending, left: gb(v.bytesPending) } : {}),
        ...(v.held ? { waiting_for_renders: v.held } : {}),
        ...(v.conflicts ? { older_copies_kept_in_trash: v.conflicts } : {}),
        ...(v.notes.length ? { notes: v.notes } : {})
      })
      if (action === 'list') {
        if (!peers.length) return ok({ role: status.role, note: status.role === 'main' ? 'No linked PCs — link one in Settings → Computers first.' : 'No main has linked this PC.' })
        return ok({ role: status.role, pcs: peers.map((p) => { const v = views.find((x) => x.peerId === p.id); return v ? brief(v) : { pc: p.name, id: p.id, on: false } }) })
      }
      const peer = lookup(peers, args.pc, (x) => x.name) ?? (peers.length === 1 && !str(args.pc) ? peers[0] : undefined)
      if (!peer) return fail(peers.length ? `No linked PC "${str(args.pc)}" — list shows them.` : 'No linked PCs yet.')
      if (action === 'allow') {
        if (status.role !== 'node') return fail('allow is for a node: a main turns sync on with start.')
        await invoke('cluster:syncAllow', peer.id)
        return ok({ allowed: peer.name })
      }
      if (action === 'stop') {
        if (!confirmed(args, ctx, 'caution')) return askFirst(`Stopping content sync with ${peer.name}`, 'leaves what each PC has where it is; changes stop going across until it’s turned on again')
        await invoke('cluster:syncStop', peer.id)
        return ok({ stopped: peer.name })
      }
      if (status.role !== 'main') return fail('Sync is started and run from the main PC.')
      if (action === 'preview') {
        const pv = await invoke('cluster:syncPreview', peer.id)
        const counts = (c: SyncCounts): Record<string, unknown> => ({ stories: c.stories, characters: c.characters, chats: c.chats, media: c.media, songs: c.songs, other: c.other, model_files_stay_there: c.models, model_size: gb(c.modelBytes) ?? '0 GB' })
        return ok({ this_pc: counts(pv.local), [pv.peerName]: counts(pv.remote), on_both_the_same: pv.same, on_both_but_different: pv.differ, note: 'merge keeps everything (the newer of two differing copies wins, the older goes to the Trash as a copy); main / node replace the other side’s own content (it goes to that PC’s Trash).' })
      }
      if (action === 'start') {
        const keep = (str(args.keep) || 'merge') as SyncChoice
        if (!['merge', 'main', 'node'].includes(keep)) return fail('keep is merge, main or node.')
        const what =
          keep === 'merge'
            ? 'joins both PCs’ content and keeps it in step from now on — nothing is lost'
            : keep === 'main'
              ? `makes ${peer.name} hold exactly this PC’s content: its own stories, characters, chats and media that this PC doesn’t have go to its Trash`
              : `makes this PC hold exactly ${peer.name}’s content: this PC’s own stories, characters, chats and media that it doesn’t have go to the Trash`
        // Always the user's yes, whatever the approval mode: it moves a whole PC's content.
        if (args.confirm !== true) return askFirst(`Syncing content with ${peer.name} (${keep})`, `${what}; it also lets this PC set ${peer.name}’s GPU layout (model files stay on each PC — the node’s show up in this PC’s pickers)`)
        const v = await invoke('cluster:syncStart', peer.id, keep)
        return ok({ started: brief(v) })
      }
      const v = views.find((x) => x.peerId === peer.id)
      if (!v?.on) return fail(`Content sync with ${peer.name} is off — start turns it on.`)
      if (action === 'now') {
        await invoke('cluster:syncNow', peer.id)
        return ok({ syncing: peer.name })
      }
      return fail('action is list, preview, start, stop, now or allow.')
    }
  },
  {
    spec: {
      name: 'firewall',
      group: 'system',
      description:
        'Windows Firewall and Stitch on this PC (Settings → Computers): whether linked PCs and phones can reach Stitch on every kind of network. A network without internet — this PC’s own Wi-Fi, a cable between two PCs, a router whose internet is down — is one Windows calls public, so a PC allowed only on private networks drops out exactly when the internet goes (a node needs it; a main only for its phones). status = which network types keep them out and the networks it’s on now. allow = add Stitch’s own rule (every network type, nearby addresses only) and remove the rules that block it — Windows asks for permission on the PC; always the user’s yes first.',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'allow'] }, ...CONFIRM }, required: ['action'] }
    },
    ui: { running: 'Checking Windows Firewall', done: 'Checked Windows Firewall', icon: ShieldCheck, detail: 'action' },
    run: async (args) => {
      const brief = (s: FirewallState): Record<string, unknown> =>
        s.supported
          ? { reachable_on_every_network: s.closed.length === 0, kept_out_on: s.closed.length ? profileWords(s.closed) : undefined, networks_now: s.networks.map((n) => `${n.name} (${n.category.toLowerCase()})`), stitch_rule: s.ours, note: firewallNote(s) }
          : { supported: false, ...(s.error ? { error: s.error } : { note: 'Windows Firewall is only on Windows.' }) }
      if (str(args.action) === 'allow') {
        if (isPhone) return fail('Windows asks for permission on the PC itself — do this from Stitch on the PC (Settings → Computers).')
        // A security setting: always the user's own yes, whatever the approval mode; Windows asks again on the PC.
        if (args.confirm !== true) return askFirst('Allowing Stitch through Windows Firewall on every network', 'adds one rule for Stitch (private and public networks, nearby addresses only) and removes the rules that block it; Windows shows a permission prompt on this PC')
        return ok({ done: true, ...brief(await invoke('firewall:allow')) })
      }
      return ok(brief(await invoke('firewall:status', true)))
    }
  },
  {
    spec: {
      name: 'model_server',
      group: 'system',
      description:
        'Stitch’s model server for other apps (Settings → Model server): an OpenAI-compatible address like LM Studio’s — rabbit OS3’s Local model, chat apps, scripts — serving Stitch’s text models, pictures (painted and edited on its GPUs, saved to the library), voice and speech-to-text. status (on, addresses, keys by name, settings, what’s loading now, the last calls); eject (model: a loaded text model — lets go of it); models (what it serves, each text model installed here or not and loaded or not, and the name an app asks for: stitch = the default text model, stitch-image, stitch-edit, stitch-voice, stitch-hear, every text model’s id or its API identifier, every image recipe’s id); use (model: a text model’s id, its own id or its name — Stitch’s text model everywhere from then on, the one Settings → General shows; it loads when it runs on this PC); load (model + options = its load options: ctx, gpuLayers ("auto" | "all" | n), threads, batch, ubatch, parallel, kvUnified, ctxCheckpoints, kvOffload, mlock, mmap, lazy, seed, ropeBase, ropeScale, flashAttn ("auto" | "on" | "off"), kvType / kvTypeV ("f16" | "q8_0" | "q4_0"), moeCpu, spec ("none" | "draft-mtp" | "ngram-mod"), draftMax, draftMin, draftPMin, idleUnload minutes — Stitch’s llama.cpp takes all, LM Studio ctx / batch / flashAttn / kvOffload; remember (default true) keeps them for that model; it also becomes Stitch’s text model); log; set (on, host "local" | "lan", port, require_key, cors, unload_after minutes — turning it on, serving it on the network, dropping a required key or allowing web pages always needs the user’s yes). A key is optional (off by default). Keys are made and revoked by the user on that page; their secret is never shown to agents.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'models', 'use', 'load', 'eject', 'log', 'tips', 'set'] },
          model: { type: 'string', description: 'use / load / eject / tips: the text model (its id from models, its own id, or its name).' },
          options: { type: 'object', description: 'load: its load options (see the description); unset = the engine’s settings.' },
          remember: { type: 'boolean', description: 'load: keep the options for that model (default true); false = this load only.' },
          on: { type: 'boolean' },
          host: { type: 'string', enum: ['local', 'lan'], description: 'set: this PC only, or this PC and the network (private / Tailscale peers).' },
          port: { type: 'number', description: 'set: default 47850.' },
          require_key: { type: 'boolean', description: 'set: calls must send one of its keys (default off — only when the user wants one).' },
          cors: { type: 'boolean', description: 'set: web pages may call it.' },
          tips: { type: 'boolean', description: 'set: show suggestions for better loading and inference on the Model server page (default on).' },
          unload_after: { type: 'number', description: 'set: minutes idle before what it loaded lets go (0 = never).' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    ui: { running: 'Working on the model server', done: 'Worked on the model server', icon: Server, detail: 'action' },
    run: async (args, ctx) => {
      const action = str(args.action)
      const st = await invoke('serve:status')
      const view = (s: typeof st): Record<string, unknown> => ({
        on: s.on,
        addresses: s.urls,
        error: s.error,
        reachable_from: s.host === 'lan' ? 'this PC and the network' : 'this PC',
        port: s.port,
        require_key: s.requireKey,
        keys: s.keys.map((k) => ({ name: k.name, made: new Date(k.createdAt).toISOString(), last_used: k.lastUsedAt ? new Date(k.lastUsedAt).toISOString() : null })),
        cors: s.cors,
        unload_after_minutes: s.unloadAfter,
        answering_now: s.busy
      })
      const loadingNow = async (): Promise<Record<string, unknown> | undefined> => {
        const l = await invoke('llama:status').catch(() => null)
        if (l?.state === 'starting' && l.modelId) return { model: l.modelId, step: l.step?.label, progress: l.step?.progress !== undefined ? `${Math.round(l.step.progress * 100)}%` : undefined }
        if (l?.pending) return { model: l.pending.model, step: 'waiting for replies in flight, then switching' }
        return undefined
      }
      const calls = (s: typeof st, n: number): Record<string, unknown>[] =>
        s.calls.slice(0, n).map((c) => ({ at: new Date(c.at).toISOString(), call: `${c.method} ${c.path}`, status: c.status, ms: c.ms, model: c.model, ran: c.ran, client: c.client, sent: c.sent, error: c.error }))
      if (action === 'status') return ok({ ...view(st), loading: await loadingNow(), last_calls: calls(st, 5) })
      if (action === 'log') return ok({ calls: calls(st, 40) })
      if (action === 'models') return ok({ models: (await invoke('serve:models')).map((m) => ({ ask_for: m.apiId ?? m.id, ...(m.apiId && m.apiId !== m.id ? { stitch_id: m.id } : {}), name: m.name, kind: m.type, ...(m.type === 'text' && !m.auto ? { installed_here: !!m.local, loaded: !!m.loaded } : {}), ...(m.tags?.length ? { tags: m.tags } : {}), ...(m.auto ? { stitch_picks: true } : {}) })) })
      if (action === 'tips') {
        const text = (await invoke('serve:text')).filter((m) => m.type === 'text' && !m.auto)
        const want = str(args.model).toLowerCase()
        const hit = (want ? text.find((m) => m.id.toLowerCase() === want || m.apiId?.toLowerCase() === want || m.model?.toLowerCase() === want || m.name.toLowerCase().includes(want)) : undefined) ?? text.find((m) => m.loaded)
        if (!hit) return fail('Say which text model (model), or load one.')
        const s = useSettings.getState().settings
        const own = hit.connectorKind === 'llamacpp' ? (s?.llama?.models?.[hit.model ?? ''] ?? undefined) : undefined
        const plan = hit.connectorKind === 'llamacpp' ? await invoke('llama:plan', { model: hit.model, ...(own ? { load: own } : {}) }).catch(() => undefined) : undefined
        return ok({ model: hit.name, shown_in_the_app: s?.serve?.tips !== false, suggestions: modelTips({ name: hit.model ?? hit.name, kind: hit.connectorKind, thinks: hit.tags?.includes('thinks'), mtp: hit.mtp, plan, cfg: s?.llama ? withModelLoad(s.llama, own) : undefined, own, inference: s?.serve?.models?.[hit.id]?.inference }).map((t) => ({ about: t.about, text: t.text, ...(t.apply ? { would_save: t.apply.load ?? t.apply.inference } : {}) })) })
      }
      if (action === 'eject') {
        const want = str(args.model).toLowerCase()
        const all = (await invoke('serve:models')).filter((m) => m.type === 'text' && !m.auto && m.loaded)
        const hit = all.find((m) => m.id.toLowerCase() === want || m.apiId?.toLowerCase() === want || m.model?.toLowerCase() === want) ?? all.find((m) => m.name.toLowerCase().includes(want))
        if (!hit) return fail(want ? `No loaded model matches "${str(args.model)}".` : 'Say which loaded model (model).')
        await invoke('serve:eject', hit.id)
        return ok({ ejected: hit.name })
      }
      if (action === 'use' || action === 'load') {
        const want = str(args.model).toLowerCase()
        if (!want) return fail('Say which text model (model).')
        const text = (await invoke('serve:models')).filter((m) => m.type === 'text' && !m.auto && m.connectorId && m.model)
        const hit = text.find((m) => m.id.toLowerCase() === want || m.apiId?.toLowerCase() === want) ?? text.find((m) => m.model!.toLowerCase() === want) ?? text.find((m) => m.name.toLowerCase() === want) ?? text.find((m) => m.name.toLowerCase().includes(want) || m.model!.toLowerCase().includes(want))
        if (!hit) return fail(`No text model matches "${str(args.model)}" — model_server models lists them.`)
        const raw = action === 'load' && args.options && typeof args.options === 'object' ? (args.options as LlamaModelLoad) : undefined
        const opts = raw ? cleanLoad(raw) : undefined
        const remember = args.remember !== false
        if (action === 'load' && hit.connectorKind !== 'llamacpp' && hit.connectorKind !== 'lmstudio') return fail(`${hit.name} runs on ${hit.runsOn ?? 'its provider'} — there’s nothing to load; use makes it Stitch’s text model.`)
        // It becomes Stitch's text model once it's in memory: one that can't load never replaces the one that works.
        const main = (): Promise<unknown> => useSettings.getState().update({ defaultLlm: { connectorId: hit.connectorId!, model: hit.model! } })
        if (hit.connectorKind === 'llamacpp')
          void invoke('llama:load', { model: hit.model, ...(opts?.ctx ? { ctx: opts.ctx } : {}), ...(opts ? { load: opts, remember } : {}) })
            .then((s) => {
              if (s.state === 'running' && s.modelId === hit.model) return main()
            })
            .catch(() => {})
        else if (hit.connectorKind === 'lmstudio')
          void (remember && opts ? keepLoad(hit, opts) : Promise.resolve())
            .then(() => invoke('llm:load', hit.connectorId!, hit.model!, opts ? toLmTarget(opts) : {}))
            .then((s) => {
              if (s.state !== 'error') return main()
            })
            .catch(() => {})
        else await main()
        return ok({ text_model: hit.name, ask_for: hit.apiId ?? hit.id, loading: hit.connectorKind === 'llamacpp' || hit.connectorKind === 'lmstudio', ...(opts ? { load_options: opts, kept_for_it: remember } : {}), note: 'It becomes Stitch’s text model once it has loaded. model_server status shows how far the load is, and log why one failed.' })
      }
      if (action !== 'set') return fail('action is status, models, use, load, eject, log, tips or set.')
      if (isPhone) return fail('The model server is set on the PC.')
      const cur = useSettings.getState().settings?.serve ?? {}
      const patch: Record<string, unknown> = {}
      if (typeof args.on === 'boolean') patch.on = args.on
      if (args.host === 'local' || args.host === 'lan') patch.host = args.host
      const port = typeof args.port === 'number' ? args.port : undefined
      if (port !== undefined) {
        if (!Number.isInteger(port) || port < 1024 || port > 65535) return fail('port is 1024–65535.')
        patch.port = port
      }
      if (typeof args.require_key === 'boolean') patch.requireKey = args.require_key
      if (typeof args.cors === 'boolean') patch.cors = args.cors
      if (typeof args.tips === 'boolean') patch.tips = args.tips
      const idle = typeof args.unload_after === 'number' && Number.isFinite(args.unload_after) ? args.unload_after : undefined
      if (idle !== undefined) patch.unloadAfter = Math.max(0, Math.round(idle))
      if (!Object.keys(patch).length) return fail('Nothing to change: on, host, port, require_key, cors, tips or unload_after.')
      const opens = (patch.on === true && !cur.on) || (patch.host === 'lan' && cur.host !== 'lan') || (patch.requireKey === false && cur.requireKey === true) || (patch.cors === true && !cur.cors)
      if (opens && args.confirm !== true) return askFirst('Opening Stitch’s model server', `${patch.on === true ? 'lets other apps use your models and render on your GPUs' : ''}${patch.host === 'lan' ? '; devices on your network can reach it' : ''}${patch.requireKey === false ? '; calls no longer need a key' : ''}${patch.cors === true ? '; web pages can call it' : ''}`.replace(/^; /, ''))
      if (!opens && !confirmed(args, ctx, 'caution') && patch.on === false) return askFirst('Turning the model server off', 'apps using it (rabbit OS3…) stop getting answers')
      await useSettings.getState().update({ serve: { ...cur, ...patch } })
      await new Promise((r) => setTimeout(r, 400))
      return ok(view(await invoke('serve:status')))
    }
  }
]
