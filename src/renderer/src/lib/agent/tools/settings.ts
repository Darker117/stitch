// App tools: settings — read and change any setting (`get_settings` / `update_settings`, through the same
// `settings:update` path as Settings, plus the channels some settings need: phone remote, linked PCs, the update
// channel, Chub, this device's microphone / speaker, the GPU layout), the text models, connectors, skills and the
// app's colours.
import { Blocks, BrainCircuit, Palette, Plug, Settings2, SlidersHorizontal, ToggleRight, Zap } from 'lucide-react'
import { HARNESS_NAME } from '@shared/agents'
import { automationOf } from '@shared/flows'
import { capabilityInfo } from '@shared/skills'
import { SUNSET, THEME_MODES, themeModePatch, tintFrom, type ThemeMode } from '@shared/theme'
import type { DeepPartial } from '@shared/ipc'
import type { AppSettings, Connector, LlmConnector, SkillArea, SkillDoc, ThemeSettings } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { refreshAudioDevices, setAudioInput, setAudioOutput, useAudioDevices } from '@/lib/audio-devices'
import { defaultLlm, isLocalKind, LLM_KIND_LABEL, modelLabel, type LlmChoice } from '@/lib/llm'
import { allSkills, appliesTo, ensureSkills } from '@/lib/skills'
import { accentsForBackground } from '@/lib/theme'
import { desktopWallpaper } from '@/lib/backdrop'
import { isOn, missingGrants, setEnabled } from '@/features/skills/actions'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { bool, confirmed, fail, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { docOf, docsOf, within } from './app-util'
import { expandDots, getPath, isPlainObject, leaves, redact, risksOf, SCHEMA, SECTIONS, sectionHints, toHex, validate } from './settings-schema'

// ─── reading ─────────────────────────────────────────────────────────────────

async function current(): Promise<AppSettings> {
  return useSettings.getState().settings ?? (await invoke('settings:get'))
}

const deviceName = (list: MediaDeviceInfo[], id: string): string => (!id ? 'default' : list.find((d) => d.deviceId === id)?.label || 'a chosen device (names show once Stitch may use the microphone)')

async function soundView(): Promise<Record<string, unknown>> {
  await refreshAudioDevices()
  const s = useAudioDevices.getState()
  return {
    microphone: deviceName(s.inputs, s.input),
    speaker: deviceName(s.outputs, s.output),
    microphones: s.named ? s.inputs.map((d) => d.label) : 'names show once Stitch may use the microphone',
    ...(s.canPickOutput ? { speakers: s.outputs.map((d) => d.label).filter(Boolean) } : { speakers: 'this device can’t pick a speaker' })
  }
}

/** Settings plus the ones that live elsewhere (`chub` asks Chub.ai, so only when wanted). */
async function view(opts: { chub?: boolean } = {}): Promise<Record<string, unknown>> {
  const s = await current()
  const [update, sound, chub] = await Promise.all([within(invoke('update:get')), soundView(), opts.chub ? within(invoke('chub:status'), 6000) : Promise.resolve(undefined)])
  return {
    ...s,
    automation: automationOf(s),
    updates: { ...s.updates, ...(update?.channel ? { channel: update.channel } : {}) },
    sound,
    ...(chub ? { chub: { nsfw: chub.nsfw } } : {})
  }
}

/** A value for results: redacted, short, and `null` for "not set" (JSON drops undefined). */
const brief = (v: unknown): unknown => {
  if (v === undefined) return null
  const r = redact(v)
  const text = JSON.stringify(r)
  return text && text.length > 400 ? `${text.slice(0, 380)}…` : r
}

// ─── writing ─────────────────────────────────────────────────────────────────

/** A microphone / speaker by name ("default" = the system's). */
function deviceByName(kind: 'input' | 'output', name: string): { id: string } | { error: string } {
  const s = useAudioDevices.getState()
  const list = kind === 'input' ? s.inputs : s.outputs
  const n = name.trim().toLowerCase()
  if (!n || n === 'default' || n === 'system default') return { id: '' }
  if (kind === 'output' && !s.canPickOutput) return { error: 'This device can’t pick a speaker.' }
  const hit = list.find((d) => d.label.toLowerCase() === n) ?? list.find((d) => d.label.toLowerCase().includes(n))
  if (hit) return { id: hit.deviceId }
  const names = list.map((d) => d.label).filter(Boolean)
  return { error: names.length ? `No ${kind === 'input' ? 'microphone' : 'speaker'} called "${name}". There are: ${names.join('; ')}.` : 'Device names aren’t visible yet — the user can pick it in Settings → Sound.' }
}

/** Accent colours from the background, the way Settings → Appearance does when accents follow it. */
async function autoAccents(bg: ThemeSettings['background']): Promise<Partial<ThemeSettings>> {
  if (bg.type === 'gradient' || bg.type === 'none') return { ...SUNSET }
  return (await accentsForBackground(bg, bg.preview, bg.scheme).catch(() => null)) ?? {}
}

/** Settings → Appearance's rules: picking a colour means choosing your own; "from background" recolours at once. */
async function themeRules(patch: Record<string, unknown>, cur: AppSettings): Promise<void> {
  const t = patch.theme
  if (!isPlainObject(t)) return
  if ((t.accent || t.accent2) && t.accentMode === undefined) t.accentMode = 'manual'
  const bg = { ...cur.theme.background, ...(isPlainObject(t.background) ? t.background : {}) } as ThemeSettings['background']
  const recolour = (t.accentMode === 'auto' && cur.theme.accentMode !== 'auto') || ((t.accentMode ?? cur.theme.accentMode) === 'auto' && isPlainObject(t.background) && t.background.type !== undefined)
  if (recolour && !t.accent && !t.accent2) Object.assign(t, await autoAccents(bg))
}

interface Change {
  path: string
  before: unknown
  after: unknown
}

/** Apply a validated patch: plain keys through `settings:update`, the rest through their own channels. */
async function apply(patch: Record<string, unknown>, cur: AppSettings): Promise<string[]> {
  const notes: string[] = []
  const plain = structuredClone(patch)
  const calls: (() => Promise<unknown>)[] = []

  const remote = isPlainObject(plain.remote) ? plain.remote : undefined
  if (remote && (remote.enabled !== undefined || remote.port !== undefined)) {
    const enabled = remote.enabled === undefined ? cur.remote.enabled : !!remote.enabled
    const port = typeof remote.port === 'number' ? remote.port : undefined
    calls.push(() => invoke('remote:setEnabled', enabled, port))
    delete remote.enabled
    delete remote.port
  }
  if (remote && remote.direct !== undefined) {
    const mode = remote.direct as 'off' | 'auto' | 'on'
    calls.push(() => invoke('remote:setDirect', mode))
    delete remote.direct
  }
  if (remote && remote.shareDirect !== undefined) {
    const on = !!remote.shareDirect
    calls.push(() => invoke('remote:setShareDirect', on))
    delete remote.shareDirect
  }
  if (remote && isPlainObject(remote.anywhere)) {
    const a = remote.anywhere as { mode?: 'off' | 'cloudflare' | 'tailscale' | 'custom'; customUrl?: string }
    calls.push(() => invoke('remote:setAnywhere', a.mode ?? cur.remote.anywhere?.mode ?? 'off', a.customUrl ?? undefined))
    delete remote.anywhere
  }
  const cluster = isPlainObject(plain.cluster) ? plain.cluster : undefined
  if (cluster?.role !== undefined) {
    const role = cluster.role as 'main' | 'node'
    calls.push(() => invoke('cluster:setRole', role))
    delete cluster.role
  }
  const updates = isPlainObject(plain.updates) ? plain.updates : undefined
  if (updates?.channel !== undefined) {
    const channel = updates.channel as 'stable' | 'dev'
    calls.push(() => invoke('update:setChannel', channel))
    delete updates.channel
  }
  if (isPlainObject(plain.chub)) {
    const nsfw = plain.chub.nsfw
    if (typeof nsfw === 'boolean') calls.push(() => invoke('chub:setNsfw', nsfw))
    delete plain.chub
  }
  if (isPlainObject(plain.sound)) {
    const { microphone, speaker } = plain.sound as { microphone?: string; speaker?: string }
    if (microphone !== undefined) {
      const d = deviceByName('input', microphone)
      if ('error' in d) throw new Error(d.error)
      setAudioInput(d.id)
    }
    if (speaker !== undefined) {
      const d = deviceByName('output', speaker)
      if ('error' in d) throw new Error(d.error)
      setAudioOutput(d.id)
    }
    delete plain.sound
  }
  // Sections emptied by the routing above.
  for (const k of Object.keys(plain)) if (isPlainObject(plain[k]) && !Object.keys(plain[k] as object).length) delete plain[k]

  await themeRules(plain, cur)
  if (Object.keys(plain).length) await useSettings.getState().update(plain as DeepPartial<AppSettings>)
  for (const call of calls) await call()

  if (patch.gpu !== undefined) {
    const applied = await invoke('gpu:apply').then(
      () => true,
      () => false
    )
    notes.push(applied ? 'GPU layout applied — Stitch may be restarting ComfyUI on the chosen GPUs.' : 'Saved, but the GPU layout couldn’t be applied now — Settings → GPUs → Apply does it.')
  }
  if (patch.llama !== undefined) notes.push('Text engine settings apply the next time it loads a model.')
  if (isPlainObject(patch.remote) && isPlainObject(patch.remote.anywhere) && patch.remote.anywhere.mode && patch.remote.anywhere.mode !== 'off') notes.push('Settings → Phone shows the public address once it’s up.')
  return notes
}

/** Things a patch points at must exist: the avatar picture, the default model's / voice's connector, devices by name. */
async function checkRefs(patch: Record<string, unknown>): Promise<string[]> {
  const errors: string[] = []
  const avatar = getPath(patch, 'persona.avatarAssetId')
  if (typeof avatar === 'string' && avatar) {
    const a = await docOf('assets', avatar)
    if (!a || a.kind !== 'image') errors.push(`persona.avatarAssetId: "${avatar}" isn’t a picture in the library`)
  }
  const conns = await docsOf('connectors')
  for (const [key, category] of [['defaultLlm', 'llm'], ['defaultVoice', 'voice']] as const) {
    const id = getPath(patch, `${key}.connectorId`)
    if (typeof id === 'string' && !conns.some((c) => c.id === id && c.category === category)) {
      errors.push(`${key}.connectorId: no ${category === 'llm' ? 'text' : 'voice'} connector "${id}" (${conns.filter((c) => c.category === category).map((c) => c.id).join(', ') || 'none'})`)
    }
  }
  for (const [key, kind] of [['microphone', 'input'], ['speaker', 'output']] as const) {
    const name = getPath(patch, `sound.${key}`)
    if (typeof name !== 'string') continue
    const d = deviceByName(kind, name)
    if ('error' in d) errors.push(`sound.${key}: ${d.error}`)
  }
  return errors
}

// ─── text models ─────────────────────────────────────────────────────────────

function llmConnectors(all: Connector[]): LlmConnector[] {
  return all.filter((c): c is LlmConnector => c.category === 'llm')
}

function matchConnector<T extends Connector>(list: T[], ref: string): T | undefined {
  const r = ref.trim().toLowerCase()
  if (!r) return undefined
  return (
    list.find((c) => c.id === ref) ??
    list.find((c) => c.name.toLowerCase() === r) ??
    list.find((c) => 'kind' in c && (c.kind === r || (c.category === 'llm' && LLM_KIND_LABEL[(c as LlmConnector).kind]?.toLowerCase() === r))) ??
    list.find((c) => c.name.toLowerCase().includes(r))
  )
}

const choiceInfo = (c: LlmChoice | undefined): Record<string, unknown> | undefined => {
  if (!c) return undefined
  const conn = db.get('connectors', c.connectorId)
  return { connector_id: c.connectorId, connector: conn?.name, model: c.model, label: modelLabel(c) }
}

/** A model by id or name across the enabled text connectors (the default's connector first, local servers next). */
async function resolveModel(model: string, connector: string): Promise<{ choice: LlmChoice; others: string[] } | { error: string }> {
  let conns = llmConnectors(await docsOf('connectors')).filter((c) => c.enabled)
  if (!conns.length) return { error: 'No text connector is set up — the user adds one under Connectors.' }
  if (connector) {
    const c = matchConnector(conns, connector)
    if (!c) return { error: `No enabled text connector "${connector}". There are: ${conns.map((x) => x.name).join(', ')}.` }
    conns = [c]
  }
  // Connectors that haven't listed their models yet.
  await Promise.all(conns.filter((c) => !c.models?.length).map((c) => within(invoke('llm:models', c.id, false), 8000)))
  conns = conns.map((c) => (db.get('connectors', c.id) as LlmConnector | undefined) ?? c)
  const def = defaultLlm()
  conns.sort((a, b) => Number(b.id === def?.connectorId) - Number(a.id === def?.connectorId) || Number(isLocalKind(b.kind)) - Number(isLocalKind(a.kind)))
  const m = model.trim().toLowerCase()
  const tests: ((id: string, name: string) => boolean)[] = [(id) => id.toLowerCase() === m, (id, name) => name.toLowerCase() === m || id.toLowerCase().split('/').pop() === m, (id, name) => id.toLowerCase().includes(m) || name.toLowerCase().includes(m)]
  for (const test of tests) {
    const hits = conns.flatMap((c) => (c.models ?? []).filter((x) => test(x.id, x.name ?? '')).map((x) => ({ c, x })))
    if (hits.length) return { choice: { connectorId: hits[0].c.id, model: hits[0].x.id }, others: hits.slice(1, 6).map((h) => `${h.x.id} (${h.c.name})`) }
  }
  // A server that doesn't list its models: take the id as given.
  if (connector && conns.length === 1 && !conns[0].models?.length) return { choice: { connectorId: conns[0].id, model: model.trim() }, others: [] }
  const some = conns.flatMap((c) => (c.models ?? []).slice(0, 8).map((x) => x.id)).slice(0, 16)
  return { error: `No model matching "${model}". Some that exist: ${some.join(', ') || 'none listed — refresh with list_text_models { refresh: true }'}.` }
}

// ─── skills ──────────────────────────────────────────────────────────────────

async function findSkill(ref: string): Promise<SkillDoc | undefined> {
  await ensureSkills()
  const r = ref.trim().toLowerCase()
  const all = allSkills()
  return all.find((s) => s.id === ref || s.slug === r || s.name.toLowerCase() === r) ?? all.find((s) => s.name.toLowerCase().includes(r) || s.slug.includes(r))
}

const permissionText = (cap: string): { permission: string; risk: string } => {
  const i = capabilityInfo(cap)
  return { permission: i.label, risk: i.risk }
}

// ─── theme ───────────────────────────────────────────────────────────────────

const pct = (v: unknown, min: number, max: number): number | 'auto' | undefined => {
  if (v === undefined || v === null || v === '') return undefined
  if (v === 'auto' || v === -1) return 'auto'
  const n = Number(String(v).replace('%', ''))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined
}

// ─── tools ───────────────────────────────────────────────────────────────────

const AREAS: SkillArea[] = ['chat', 'stories', 'composer', 'characters', 'generate', 'studio']

export const tools: AppTool[] = [
  {
    spec: {
      name: 'get_settings',
      group: 'settings',
      core: true,
      description:
        'Read Stitch’s settings — all of them with a one-line meaning per section, or one section / value by dot path (e.g. "theme", "llama.ctx", "sound"). Secrets (API keys, tokens) are never included; they live in Connectors.',
      parameters: {
        type: 'object',
        properties: { section: { type: 'string', description: `Optional dot path. Sections: ${SECTIONS.join(', ')}.` } }
      }
    },
    ui: { running: 'Reading settings', done: 'Read settings', icon: Settings2, detail: 'section' },
    run: async (args) => {
      const section = str(args.section).trim().replace(/^settings\./, '')
      const top = section.split('.')[0]
      if (section && !SCHEMA[top]) return fail(`"${top}" isn’t a settings section. Sections: ${SECTIONS.join(', ')}.`)
      const v = await view({ chub: top === 'chub' })
      if (!section) return ok({ settings: redact(v), hints: sectionHints(), note: 'Change them with update_settings.' })
      const value = getPath(v, section)
      if (value === undefined && top !== 'chub') return ok({ section, value: null, hint: SCHEMA[top].hint, note: 'Not set (the default applies).' })
      return ok({ section, value: redact(value ?? 'unknown (Chub.ai didn’t answer)'), hint: SCHEMA[top].hint })
    }
  },
  {
    spec: {
      name: 'update_settings',
      group: 'settings',
      core: true,
      description:
        'Change any Stitch setting with a deep-merge patch — the same as changing it in Settings. Nested objects or dot paths both work: {"theme":{"accent":"#ff8800"}}, {"web.enabled":false}, {"userName":"Ada"}, {"sound":{"microphone":"USB"}}. Lists replace the whole list. Returns each change before → after. Changes to phone access, linked PCs, updates, folders / programs Stitch runs and safety filters answer needsConfirmation first.',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'object', description: `What to change. Sections: ${SECTIONS.join(', ')} (get_settings shows values and meanings).` },
          confirm: { type: 'boolean', description: 'Only after the user clearly said yes to the change needsConfirmation described.' }
        },
        required: ['patch']
      }
    },
    ui: { running: 'Changing settings', done: 'Changed settings', icon: SlidersHorizontal },
    run: async (args, ctx) => {
      let raw: unknown = args.patch
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw)
        } catch {
          return fail('patch must be a JSON object, e.g. {"theme":{"accent":"#ff8800"}}.')
        }
      }
      if (!isPlainObject(raw) || !Object.keys(raw).length) return fail('patch must be an object with the settings to change, e.g. {"web":{"enabled":false}}.')
      const { patch, errors } = validate(expandDots(raw))
      if (errors.length) return fail(errors.join('; '))

      const cur = await current()
      const touches = (k: string): boolean => patch[k] !== undefined
      const before = await view({ chub: touches('chub') })
      const refErrors = await checkRefs(patch)
      if (refErrors.length) return fail(refErrors.join('; '))
      const changes: Change[] = leaves(patch)
        .map((l) => ({ path: l.path, before: getPath(before, l.path), after: l.value }))
        .filter((c) => JSON.stringify(c.before ?? null) !== JSON.stringify(c.after ?? null))
      if (!changes.length) return ok({ changed: [], note: 'Already set that way.' })

      const risks = risksOf(changes)
      if (risks.length && !confirmed(args, ctx, 'unsafe')) {
        return {
          text: JSON.stringify({
            ok: false,
            needsConfirmation: true,
            changes: changes.map((c) => ({ path: c.path, before: brief(c.before), after: brief(c.after) })),
            why: risks,
            error: 'This change needs the user’s clear yes. Tell them exactly what changes and why it matters; only if they agree, call update_settings again with the same patch and confirm: true.'
          })
        }
      }

      let notes: string[]
      try {
        notes = await apply(patch, cur)
      } catch (err) {
        return fail(errorText(err), { note: 'Part of the change may have gone through — check with get_settings.' })
      }
      const after = await view({ chub: touches('chub') })
      const done = changes.map((c) => ({ path: c.path, before: brief(c.before), after: brief(getPath(after, c.path)) }))
      const stuck = done.filter((c) => JSON.stringify(c.before ?? null) === JSON.stringify(c.after ?? null) && !c.path.startsWith('sound.'))
      return ok({
        changed: done.filter((c) => !stuck.includes(c)),
        ...(stuck.length ? { unchanged: stuck.map((c) => c.path), why_unchanged: 'Stitch kept the old value (some settings can only be changed on the PC itself, or the value was adjusted).' } : {}),
        ...(notes.length ? { notes } : {})
      })
    }
  },
  {
    spec: {
      name: 'set_theme',
      group: 'settings',
      description:
        'Change Stitch’s colours and background the way Settings → Appearance does: accent colours (any CSS colour or #hex; surfaces tint to match), accents taken from the background, the Sunset gradient, a plain background or see-through to the desktop (background "desktop": Windows 11 frosts the desktop / windows behind Stitch — material "frosted" (acrylic, default) or "tinted" (mica, only the wallpaper\'s colours); accents follow the desktop wallpaper), dim, blur, glass opacity and frost, and how see-through the buttons are. Wallpapers and custom pictures are picked in Settings → Appearance.',
      parameters: {
        type: 'object',
        properties: {
          accent: { type: 'string', description: 'Primary accent, e.g. "#ff8800" or "teal".' },
          accent2: { type: 'string', description: 'Secondary accent (gradients).' },
          accent_from_background: { type: 'boolean', description: 'true: accents follow the background / wallpaper again.' },
          mode: { type: 'string', enum: ['light-classic', 'dark-classic'], description: 'A classic look in one go (Settings → Appearance → Mode): light-classic = the Sunset glow behind airy glass (the default), dark-classic = a plain dusk background behind denser glass.' },
          background: { type: 'string', enum: ['sunset', 'plain', 'desktop'], description: 'The built-in Sunset gradient, a plain background, or see-through to the desktop.' },
          material: { type: 'string', enum: ['frosted', 'tinted'], description: 'See-through only: frosted = whatever is behind Stitch, blurred (acrylic); tinted = only the wallpaper\'s colours (mica).' },
          dim: { type: 'number', description: 'Darken the background, 0–90 (%).' },
          blur: { type: 'number', description: 'Background blur, 0–40 px.' },
          glass: { type: ['number', 'string'], description: 'Panel opacity 20–95 (%), or "auto".' },
          frost: { type: ['number', 'string'], description: 'Blur behind panels 0–40 px, or "auto".' },
          buttons: { type: 'number', description: 'Button opacity 20–100 (%): 100 = solid, lower makes buttons and controls see-through glass.' }
        }
      }
    },
    ui: { running: 'Changing the look', done: 'Changed the look', icon: Palette },
    run: async (args) => {
      const cur = await current()
      const theme = cur.theme
      const t: Partial<ThemeSettings> = {}
      if (args.accent !== undefined) {
        const hex = toHex(args.accent)
        if (!hex) return fail(`"${str(args.accent)}" isn’t a colour.`)
        Object.assign(t, { accentMode: 'manual', accent: hex, tint: tintFrom(hex) })
      }
      if (args.accent2 !== undefined) {
        const hex = toHex(args.accent2)
        if (!hex) return fail(`"${str(args.accent2)}" isn’t a colour.`)
        Object.assign(t, { accentMode: 'manual', accent2: hex })
      }
      // A classic mode first; the other arguments adjust it.
      const mode = str(args.mode) as ThemeMode
      if (args.mode !== undefined && !THEME_MODES[mode]) return fail('mode is "light-classic" or "dark-classic".')
      if (THEME_MODES[mode]) Object.assign(t, themeModePatch(mode, theme.accentMode))
      let bg = (t.background as ThemeSettings['background'] | undefined) ?? theme.background
      const which = str(args.background)
      const material = str(args.material) === 'tinted' || str(args.material) === 'mica' ? 'mica' : str(args.material) ? 'acrylic' : undefined
      if (which === 'sunset') bg = { type: 'gradient', dim: 0.35, blur: 0 }
      else if (which === 'plain') bg = { type: 'none', dim: 0, blur: 0 }
      else if (which === 'desktop' || (material && bg.type === 'desktop')) {
        const wallpaper = await desktopWallpaper()
        bg = { type: 'desktop', material: material ?? bg.material ?? 'acrylic', preview: wallpaper, dim: bg.type === 'desktop' ? bg.dim : 0.06, blur: 0 }
        if (theme.background.type !== 'desktop') Object.assign(t, { glass: -1, glassBlur: -1 })
      } else if (which) return fail('background is "sunset", "plain" or "desktop"; wallpapers and pictures are picked in Settings → Appearance (navigate to settings, section appearance).')
      else if (material) return fail('material applies to the see-through background: set background "desktop" too.')
      const dim = pct(args.dim, 0, 90)
      const blur = pct(args.blur, 0, 40)
      if (typeof dim === 'number') bg = { ...bg, dim: dim / 100 }
      if (typeof blur === 'number') bg = { ...bg, blur }
      if (bg !== theme.background) t.background = bg
      const glass = pct(args.glass, 20, 95)
      if (glass !== undefined) t.glass = glass === 'auto' ? -1 : glass / 100
      const frost = pct(args.frost, 0, 40)
      if (frost !== undefined) t.glassBlur = frost === 'auto' ? -1 : frost
      const buttons = pct(args.buttons, 20, 100)
      if (buttons !== undefined) t.buttonOpacity = buttons === 'auto' ? 1 : buttons / 100
      const auto = bool(args.accent_from_background, false) || (!!which && !t.accent && !t.accent2 && theme.accentMode === 'auto')
      if (auto && !t.accent && !t.accent2) Object.assign(t, { accentMode: 'auto' }, await autoAccents(bg))
      else if (args.accent_from_background === false && !t.accentMode) t.accentMode = 'manual'
      if (!Object.keys(t).length) return fail('Say what to change: accent, accent2, accent_from_background, background, dim, blur, glass, frost or buttons.')
      const next = await useSettings.getState().update({ theme: t })
      const keys = (Object.keys(t) as (keyof ThemeSettings)[]).filter((k) => JSON.stringify(theme[k] ?? null) !== JSON.stringify(next.theme[k] ?? null))
      if (!keys.length) return ok({ changed: [], note: 'Already looks like that.' })
      return ok({ changed: keys.map((k) => ({ path: `theme.${k}`, before: brief(theme[k]), after: brief(next.theme[k]) })) })
    }
  },
  {
    spec: {
      name: 'list_text_models',
      group: 'settings',
      description: 'The text connectors (LM Studio, Ollama, llama.cpp, OpenAI, Anthropic, OpenRouter…) with their models (context size, vision, tools), which model is the default for new chats and which one this chat uses.',
      parameters: {
        type: 'object',
        properties: {
          connector: { type: 'string', description: 'Only this connector (id or name).' },
          search: { type: 'string', description: 'Only models whose id / name contains this.' },
          refresh: { type: 'boolean', description: 'Ask the servers for their current model lists first (slower).' }
        }
      }
    },
    ui: { running: 'Listing text models', done: 'Listed text models', icon: BrainCircuit },
    run: async (args, ctx) => {
      let conns = llmConnectors(await docsOf('connectors'))
      const want = str(args.connector)
      if (want) {
        const c = matchConnector(conns, want)
        if (!c) return fail(`No text connector "${want}". There are: ${conns.map((x) => x.name).join(', ') || 'none'}.`)
        conns = [c]
      }
      if (bool(args.refresh)) {
        await Promise.all(conns.filter((c) => c.enabled).map((c) => within(invoke('llm:models', c.id, true), 15000)))
        conns = conns.map((c) => (db.get('connectors', c.id) as LlmConnector | undefined) ?? c)
      }
      const q = str(args.search).trim().toLowerCase()
      const cap = want || q ? 150 : 25
      const chat = ctx.chatId ? db.get('chats', ctx.chatId) : undefined
      return ok({
        default: choiceInfo(defaultLlm()) ?? 'none',
        ...(chat ? { this_chat: choiceInfo(chat.llm ?? defaultLlm()) } : {}),
        connectors: conns.map((c) => {
          const models = (c.models ?? []).filter((m) => !q || m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q))
          return {
            id: c.id,
            name: c.name,
            kind: LLM_KIND_LABEL[c.kind] ?? c.kind,
            enabled: c.enabled,
            ...(c.enabled
              ? {
                  models: models.slice(0, cap).map((m) => ({
                    id: m.id,
                    ...(m.name && m.name !== m.id ? { name: m.name } : {}),
                    ...(m.contextLength ? { ctx: m.contextLength } : {}),
                    ...(m.vision ? { vision: true } : {}),
                    ...(m.toolUse ? { tools: true } : {}),
                    ...(m.reasoning ? { thinking: true } : {}),
                    ...(m.sizeBytes ? { gb: Math.round(m.sizeBytes / 1e8) / 10 } : {})
                  })),
                  ...(models.length > cap ? { more: models.length - cap } : {})
                }
              : {})
          }
        })
      })
    }
  },
  {
    spec: {
      name: 'set_chat_model',
      group: 'settings',
      description: 'Switch the text model — of this chat (from the next message), the default for new chats, stories and prompt writing, or the Director’s (target "director": new productions and, in a Director chat, this one — the picker under the Director window’s message box). Takes a model id or name (list_text_models shows them), optionally with its connector.',
      parameters: {
        type: 'object',
        properties: {
          model: { type: 'string', description: 'Model id or name (best match).' },
          connector: { type: 'string', description: 'Connector id or name when several serve that model.' },
          target: { type: 'string', enum: ['chat', 'default', 'director'], description: 'chat = this conversation (default when in a chat); default = the app-wide default; director = the Director’s text model (its productions).' }
        },
        required: ['model']
      }
    },
    ui: { running: 'Switching the model', done: 'Switched the model', icon: BrainCircuit, detail: 'model' },
    run: async (args, ctx) => {
      const r = await resolveModel(str(args.model), str(args.connector))
      if ('error' in r) return fail(r.error)
      const chat = ctx.chatId ? db.get('chats', ctx.chatId) : undefined
      const extra = r.others.length ? { also_matched: r.others } : {}
      if (str(args.target) === 'director') {
        const { directorLlm, setDirectorLlm } = await import('@/features/studio/director/llm')
        const here = chat?.agent?.agentId === 'director' ? chat : undefined
        const before = choiceInfo(here?.llm ?? directorLlm())
        await setDirectorLlm(r.choice, here?.id)
        return ok({ set: here ? 'the Director’s text model (this production and new ones)' : 'the Director’s text model (new productions)', before, after: choiceInfo(r.choice), ...extra })
      }
      const target = str(args.target) === 'default' || !chat ? 'default' : 'chat'
      if (target === 'default') {
        const before = choiceInfo(defaultLlm())
        await useSettings.getState().update({ defaultLlm: r.choice })
        return ok({ set: 'default text model', before, after: choiceInfo(r.choice), ...extra })
      }
      const agentId = chat!.agent?.agentId
      const engine = agentId ? db.get('agents', agentId)?.engine : undefined
      if (engine && engine !== 'stitch') return fail(`This chat runs on ${HARNESS_NAME[engine]}; its model is chosen in the agent’s settings. Use target "default" to change the app-wide default.`)
      const before = choiceInfo(chat!.llm ?? defaultLlm())
      await db.patch('chats', chat!.id, { llm: r.choice, updatedAt: Date.now() })
      return ok({ set: 'this chat’s model', before, after: choiceInfo(r.choice), note: 'Used from the next message.', ...extra })
    }
  },
  {
    spec: {
      name: 'list_connectors',
      group: 'settings',
      description: 'The services Stitch talks to: text (LM Studio, Ollama, OpenAI…), image / video (ComfyUI instances, with online state) and voice (Stitch Voice, ElevenLabs…) — enabled or not, where, how many models, whether a key is saved. Keys themselves are never shown.',
      parameters: { type: 'object', properties: { category: { type: 'string', enum: ['llm', 'comfy', 'voice'], description: 'Only text (llm), ComfyUI (comfy) or voice connectors.' } } }
    },
    ui: { running: 'Listing connectors', done: 'Listed connectors', icon: Blocks },
    run: async (args) => {
      const cat = str(args.category)
      const all = (await docsOf('connectors')).filter((c) => !cat || c.category === cat)
      const comfy = useGen.getState().comfy
      const s = await current()
      const where = (url: string | undefined): string | undefined => url?.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1') || undefined
      return ok({
        connectors: all.map((c) => {
          const base = { id: c.id, name: c.name, category: c.category, enabled: c.enabled }
          if (c.category === 'llm') return { ...base, kind: LLM_KIND_LABEL[c.kind] ?? c.kind, url: where(c.baseUrl), models: c.models?.length ?? 0, key: c.hasKey ? 'saved' : 'none' }
          if (c.category === 'voice') return { ...base, kind: c.kind, ...(c.model ? { model: c.model } : {}), key: c.hasKey ? 'saved' : 'none', ...(s.defaultVoice?.connectorId === c.id ? { default: true } : {}) }
          const st = comfy.find((x) => x.connectorId === c.id)
          return {
            ...base,
            url: where(c.url),
            ...(c.managed ? { managed: `GPU ${c.managed.cudaDevice ?? 0}` } : {}),
            ...(c.node ? { linked_pc: st?.node?.name ?? c.node.node } : {}),
            state: st ? (st.online ? 'online' : st.processState) : 'unknown',
            ...(c.roles?.length ? { takes: c.roles } : {})
          }
        }),
        default_text: choiceInfo(defaultLlm()) ?? 'none'
      })
    }
  },
  {
    spec: {
      name: 'set_connector_enabled',
      group: 'settings',
      description: 'Switch a connector on or off (by id or name). Off: its models and voices aren’t offered and ComfyUI instances get no jobs. Adding connectors and API keys is done by the user under Connectors.',
      parameters: {
        type: 'object',
        properties: { connector: { type: 'string', description: 'Id or name.' }, enabled: { type: 'boolean' } },
        required: ['connector', 'enabled']
      }
    },
    ui: { running: 'Switching a connector', done: 'Switched a connector', icon: Plug, detail: 'connector' },
    run: async (args) => {
      const all = await docsOf('connectors')
      const c = matchConnector(all, str(args.connector))
      if (!c) return fail(`No connector "${str(args.connector)}". There are: ${all.map((x) => x.name).join(', ') || 'none'}.`)
      const enabled = bool(args.enabled, true)
      if (c.enabled === enabled) return ok({ connector: c.name, enabled, note: 'Already that way.' })
      await invoke('connectors:save', { ...c, enabled } as Connector)
      const def = useSettings.getState().settings?.defaultLlm
      return ok({ connector: c.name, id: c.id, enabled, ...(!enabled && def?.connectorId === c.id ? { note: 'It served the default text model; Stitch now falls back to another connector’s model.' } : {}) })
    }
  },
  {
    spec: {
      name: 'list_skills',
      group: 'settings',
      description: 'Installed skills (plugins that add instructions, tools and workflows to chat, stories, the composer, characters, Generate or the Studio): on/off, where they work, and permissions still waiting for approval.',
      parameters: { type: 'object', properties: { area: { type: 'string', enum: AREAS, description: 'Only skills for this part of Stitch.' } } }
    },
    ui: { running: 'Listing skills', done: 'Listed skills', icon: Zap },
    run: async (args) => {
      await ensureSkills()
      const area = str(args.area) as SkillArea
      const skills = allSkills()
        .filter((s) => !area || !AREAS.includes(area) || appliesTo(s, area))
        .sort((a, b) => a.name.localeCompare(b.name))
      return ok({
        skills: skills.map((s) => {
          const missing = missingGrants(s)
          return {
            id: s.id,
            name: s.name,
            on: isOn(s),
            areas: s.areas,
            ...(s.areaOff?.length ? { off_in: s.areaOff } : {}),
            about: s.description.length > 110 ? `${s.description.slice(0, 109)}…` : s.description,
            ...(s.tools?.length ? { tools: s.tools.length } : {}),
            ...(s.workflows?.length ? { workflows: s.workflows.length } : {}),
            source: s.source,
            ...(missing.length ? { needs_approval: missing.map(permissionText) } : {})
          }
        })
      })
    }
  },
  {
    spec: {
      name: 'set_skill_enabled',
      group: 'settings',
      description:
        'Switch a skill on or off (by id or name). Switching on grants the permissions its tools ask for; high-risk ones (changing the user’s data, reaching any website) answer needsConfirmation first. without_permissions switches it on with only what was approved before.',
      parameters: {
        type: 'object',
        properties: {
          skill: { type: 'string', description: 'Id or name.' },
          enabled: { type: 'boolean' },
          without_permissions: { type: 'boolean', description: 'Switch on without granting permissions not approved yet (its tools are blocked from those).' },
          confirm: { type: 'boolean', description: 'Only after the user agreed to the permissions needsConfirmation listed.' }
        },
        required: ['skill', 'enabled']
      }
    },
    ui: { running: 'Switching a skill', done: 'Switched a skill', icon: ToggleRight, detail: 'skill' },
    run: async (args, ctx) => {
      const s = await findSkill(str(args.skill))
      if (!s) return fail(`No skill "${str(args.skill)}". list_skills shows them.`)
      const enabled = bool(args.enabled, true)
      if (!enabled) {
        if (!isOn(s)) return ok({ skill: s.name, on: false, note: 'Already off.' })
        await setEnabled(s, false)
        return ok({ skill: s.name, on: false })
      }
      const missing = missingGrants(s)
      const high = missing.filter((c) => capabilityInfo(c).risk === 'high')
      let grants = s.grants
      if (!bool(args.without_permissions)) {
        if (high.length && !confirmed(args, ctx, 'unsafe')) {
          return {
            text: JSON.stringify({
              ok: false,
              needsConfirmation: true,
              skill: s.name,
              permissions: missing.map((c) => ({ ...permissionText(c), detail: capabilityInfo(c).detail })),
              error: 'Switching this skill on lets its tools do the things listed. Ask the user; if they agree call again with confirm: true, or with without_permissions: true to switch it on without them.'
            })
          }
        }
        grants = [...new Set([...s.grants, ...missing])]
      }
      if (isOn(s) && grants.length === s.grants.length) return ok({ skill: s.name, on: true, note: 'Already on.' })
      await setEnabled(s, true, { grants })
      const fresh = db.get('skills', s.id) ?? s
      return ok({ skill: s.name, on: isOn(fresh), ...(grants.length > s.grants.length ? { granted: grants.filter((g) => !s.grants.includes(g)).map((c) => permissionText(c).permission) } : {}) })
    }
  }
]

export function guide(ctx: { voice: boolean }): string {
  const lines = [
    'Settings: get_settings reads them (one section with `section`); update_settings changes any of them with a deep-merge patch ({"theme":{"accent":"#ff8800"}} or {"web.enabled":false}) and reports before → after. The profile is userName + persona (personality, appearance, avatarAssetId); the default text model and this chat’s model: set_chat_model (list_text_models lists them); colours and background: set_theme; connectors and skills: list_connectors / set_connector_enabled, list_skills / set_skill_enabled.',
    'When a call answers needsConfirmation, tell the user plainly what would change and why it matters, and repeat it with confirm: true only after a clear yes.'
  ]
  if (ctx.voice) lines.push('After a settings change, just say what changed in a few words.')
  return lines.join('\n')
}
