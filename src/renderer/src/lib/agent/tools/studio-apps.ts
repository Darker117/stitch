// The open-source studio apps (`@shared/studio-apps`, Studio → Apps) as an app tool: what each one is and where it
// stands, setting one up and opening it, its models (what's here, downloading the recommended ones — always the
// user's yes first), updates, and the MCP tools OpenKatana and OpenField give agents. Freefield's apps are also
// ordinary recipes (`freefield:<app>`): generate_with_recipe runs them.
import { AppWindow } from 'lucide-react'
import { STUDIO_APPS, studioApp, type StudioAppStatus } from '@shared/studio-apps'
import { invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { navigateApp } from '../app-nav'
import { confirmed, fail, ok, str } from '../helpers'
import type { AppTool } from '../types'

const CONFIRM = { confirm: { type: 'boolean', description: 'Only after the user clearly said yes to exactly this.' } } as const

function askFirst(what: string, why: string): ReturnType<typeof ok> {
  return { text: JSON.stringify({ ok: false, needsConfirmation: true, error: `${what} ${why}. Tell the user and ask; only if they say yes, call again with confirm: true.` }) }
}

const brief = (s: StudioAppStatus): Record<string, unknown> => {
  const def = studioApp(s.id)!
  return {
    id: s.id,
    name: def.name,
    rebuilds: def.rebuilds,
    state: s.state,
    set_up: s.ready,
    ...(s.version ? { version: s.version } : {}),
    ...(s.stepLabel ? { step: s.stepLabel } : {}),
    ...(s.error ? { error: s.error } : {}),
    ...(s.packsMissing.length ? { node_packs_missing: s.packsMissing } : {}),
    ...(s.packsFailed.length ? { node_packs_failed_to_load: s.packsFailed } : {}),
    ...(s.comfyTooOld ? { comfyui_too_old: `${s.comfyTooOld} (needs ${def.comfy}+)` } : {}),
    ...(s.update.latest ? { update: { state: s.update.state, latest: s.update.latest, ...(s.update.error ? { error: s.update.error } : {}) } } : {})
  }
}

export const tools: AppTool[] = [
  {
    spec: {
      name: 'studio_apps',
      group: 'studio',
      description:
        'The open-source Higgsfield apps built into Stitch (Studio → Apps), each running on this PC’s ComfyUI with open-weights models: openjutsu (swap a person / outfit / prop / background in a video), freefield (120 Higgsfield-style apps — also runnable as recipes "freefield:<app>" with generate_with_recipe), reangle (re-shoot a clip from a new camera angle), openfield (all-in-one studio: Director, Stage, Mirror, Reshoot, Effects, Upscale, HDR), backlot (cinema studio for 16 GB: camera moves, 360 orbit, character swap), openkatana (code-driven editing and motion design), paintaplate (paint on a frame to erase / add / relight a shot), oscanvas (Open Source Canvas, a node board), comfyart (a design canvas, installed from the Comfy Registry). list / status (id) · open (id: sets it up the first time and shows it) · setup · stop · models (id: every file it names and what this PC has) · download_models (id, files? = the recommended ones by default; ALWAYS ask the user first — sizes are tens of GB — confirm: true only after they agreed) · check_updates (id?) · rollback (id) · tools (openkatana / openfield: their MCP tools) · call (id, tool, args: run one of them).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'status', 'open', 'setup', 'stop', 'models', 'download_models', 'check_updates', 'rollback', 'tools', 'call'] },
          id: { type: 'string', enum: STUDIO_APPS.map((a) => a.id) },
          files: { type: 'array', items: { type: 'string' }, description: 'download_models: these model file names (default: the recommended ones it doesn’t have yet).' },
          tool: { type: 'string', description: 'call: the tool name (from tools).' },
          args: { type: 'object', description: 'call: the tool’s arguments.' },
          ...CONFIRM
        },
        required: ['action']
      }
    },
    generativeCall: (args) => str(args.action) === 'call',
    ui: { running: 'Working with a studio app', done: 'Worked with a studio app', icon: AppWindow, detail: 'id' },
    run: async (args, ctx) => {
      if (isPhone) return fail('The studio apps run on the PC.')
      const action = str(args.action)
      const id = str(args.id)
      const need = (): string | undefined => (studioApp(id) ? undefined : `id is one of ${STUDIO_APPS.map((a) => a.id).join(', ')}.`)
      if (action === 'list' || (action === 'status' && !id)) {
        const st = await invoke('studioApps:status')
        return ok({ comfyui: st.comfy, auto_update: st.autoUpdate, apps: st.apps.map(brief) })
      }
      const bad = need()
      if (bad) return fail(bad)
      switch (action) {
        case 'status':
          return ok(brief((await invoke('studioApps:status')).apps.find((a) => a.id === id)!))
        case 'open':
          navigateApp(`/studio/apps/${id}`)
          void invoke('studioApps:start', id).catch(() => undefined)
          return ok({ note: `${studioApp(id)!.name} is opening in Studio → Apps (it sets itself up the first time — a few minutes). studio_apps status follows it.` })
        case 'setup':
          void invoke('studioApps:setup', id).catch(() => undefined)
          return ok({ note: 'Setting it up — studio_apps status shows the step.' })
        case 'stop':
          if (!confirmed(args, ctx, 'caution')) return askFirst(`Stopping ${studioApp(id)!.name}`, 'closes its page (a render already in ComfyUI carries on)')
          await invoke('studioApps:stop', id)
          return ok({ stopped: id })
        case 'models': {
          const list = await invoke('studioApps:models', id)
          const core = list.filter((m) => m.core)
          return ok({
            recommended: core.map((m) => ({ file: m.file, folder: m.folder, here: !!m.have, ...(m.gb ? { gb: m.gb } : {}), ...(m.progress !== undefined ? { downloading: Math.round(m.progress * 100) + '%' } : {}), ...(m.gated ? { gated: true } : {}) })),
            other_features: list.filter((m) => !m.core).map((m) => ({ file: m.file, here: !!m.have, ...(m.for?.length ? { for: m.for.slice(0, 3) } : {}), ...(m.gb ? { gb: m.gb } : {}) })),
            to_download_gb: Math.round(core.filter((m) => !m.have).reduce((s, m) => s + (m.gb ?? 0), 0) * 10) / 10
          })
        }
        case 'download_models': {
          const files = Array.isArray(args.files) ? args.files.map(String) : undefined
          const list = await invoke('studioApps:models', id)
          const want = (files?.length ? list.filter((m) => files.some((f) => f.toLowerCase() === m.file.toLowerCase())) : list.filter((m) => m.core)).filter((m) => !m.have)
          if (!want.length) return ok({ note: 'Those files are on this PC already.' })
          const gb = want.reduce((s, m) => s + (m.gb ?? 0), 0)
          // Downloads ask every time, whatever the chat's approval mode (like download_model).
          if (args.confirm !== true) return askFirst(`Downloading ${want.length} model file${want.length === 1 ? '' : 's'} for ${studioApp(id)!.name}`, gb ? `— about ${Math.round(gb)} GB from Hugging Face` : 'from Hugging Face')
          return ok(await invoke('studioApps:download', id, files?.length ? files : null))
        }
        case 'check_updates':
          return ok({ apps: (await invoke('studioApps:checkUpdates', id || null)).apps.filter((a) => !id || a.id === id).map(brief) })
        case 'rollback':
          if (!confirmed(args, ctx, 'caution')) return askFirst(`Going back to the version before of ${studioApp(id)!.name}`, 'skips its newest update')
          return ok(brief(await invoke('studioApps:rollback', id)))
        case 'tools':
          return ok({ tools: (await invoke('studioApps:tools', id)).map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })) })
        case 'call': {
          const tool = str(args.tool)
          if (!tool) return fail('call needs tool (studio_apps tools lists them) and args.')
          return ok({ result: await invoke('studioApps:callTool', id, tool, (args.args as Record<string, unknown>) ?? {}) })
        }
      }
      return fail('action is list, status, open, setup, stop, models, download_models, check_updates, rollback, tools or call.')
    }
  }
]
