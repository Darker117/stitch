// DeepSeek Harness (dsh) — Stitch's agent engine, bundled at `resources/dsh` (ACP profile only, `npm run dsh`).
//
// Its home is Stitch's own (`<userData>/dsh`: sessions, attachments, the acp profile) — never the user's `~/.dsh`:
// dsh re-points module links under its home to whichever install runs it, which would break DSH Desktop. The user's
// own dsh setup is imported instead, on every launch: their providers (`~/.dsh/settings.yaml` llm-pi-ai), the
// keys those name (`~/.dsh/.credentials.yaml` refs → the dsh process's environment only), their default model
// and skills. Stitch adds its own text models as the provider "stitch" (the model bridge), its skills folder, and
// switches off what needs a DeepSeek key it doesn't have. dsh runs on Electron's own Node (`ELECTRON_RUN_AS_NODE`):
// 0.1.5 accepts Electron 44; builds ≥ 0.1.7 need a real Node (one on PATH).
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { appMap } from '@shared/manual'
import { parseYaml } from '@shared/skills'
import { getSettings } from '../../settings'
import { agentsServer } from './mcp'
import { bridgeModelId, bridgeModels } from './model-bridge'

export interface DshLaunch {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
  path: string
  version?: string
  bundled: boolean
  home: string
  /** The user's own dsh home whose settings were imported. */
  imported?: string
}

function pkgVersion(file: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
}

/** Stitch's dsh home. */
export function dshHome(): string {
  const dir = join(app.getPath('userData'), 'dsh')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** The user's own dsh home (DSH Desktop / the dsh CLI), read for their settings. */
export function userDshHome(): string {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

const binOf = (modules: string): string => join(modules, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const versionOf = (modules: string): string | undefined => pkgVersion(join(modules, '@deepseek-ai', 'dsh', 'package.json'))

function bundleDir(): string | undefined {
  const candidates = app.isPackaged ? [join(process.resourcesPath, 'dsh')] : [join(app.getAppPath(), 'resources', 'dsh'), join(__dirname, '../../resources/dsh')]
  return candidates.find((d) => existsSync(binOf(join(d, 'app', 'node_modules'))))
}

/** The bundled dsh, else the user's own install (DSH Desktop keeps one under their dsh home). */
export function findDsh(): { bin: string; bundled: boolean; version?: string } | null {
  // Dev: try another dsh build (a bin.js).
  const dev = !app.isPackaged ? process.env.STITCH_DSH_BIN : undefined
  if (dev && existsSync(dev)) return { bin: dev, bundled: false, version: pkgVersion(join(dev, '..', '..', 'package.json')) }
  const dir = bundleDir()
  if (dir) {
    const modules = join(dir, 'app', 'node_modules')
    return { bin: binOf(modules), bundled: true, version: versionOf(modules) }
  }
  const own = join(userDshHome(), 'profiles', 'node_modules')
  if (existsSync(binOf(own))) return { bin: binOf(own), bundled: false, version: versionOf(own) }
  return null
}

/** dsh ≥ 0.1.7 refuses Electron builds its native helper doesn't know: run those on a Node from PATH. */
function runtimeFor(version: string | undefined): { command: string; env: Record<string, string> } {
  const [maj, min, patch] = (version ?? '0.1.5').split(/[.-]/).map((n) => Number(n) || 0)
  const needsNode = maj > 0 || min > 1 || (min === 1 && patch >= 7)
  if (needsNode) {
    for (const d of (process.env.PATH ?? '').split(';')) {
      const exe = d && join(d, 'node.exe')
      if (exe && existsSync(exe)) return { command: exe, env: {} }
    }
  }
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }
}

// ─── the user's own dsh settings ─────────────────────────────────────────────

interface UserDsh {
  home: string
  providers: Record<string, Record<string, unknown>>
  defaultModel?: { provider: string; model: string }
  /** Keys the providers name (apiKeyEnv), from their credentials refs. */
  keys: Record<string, string>
  skills?: string
}

function readUserDsh(): UserDsh | null {
  const home = userDshHome()
  if (!existsSync(home)) return null
  let settings: Record<string, unknown> = {}
  try {
    settings = (parseYaml(readFileSync(join(home, 'settings.yaml'), 'utf8')) as Record<string, unknown>) ?? {}
  } catch {
    /* no settings */
  }
  const providers = ((settings['llm-pi-ai'] as { providers?: Record<string, Record<string, unknown>> } | undefined)?.providers ?? {}) as UserDsh['providers']
  const dm = settings['agent-default-model'] as { provider?: string; model?: string } | undefined
  const keys: Record<string, string> = {}
  try {
    const creds = parseYaml(readFileSync(join(home, '.credentials.yaml'), 'utf8')) as { refs?: Record<string, unknown> }
    for (const [k, v] of Object.entries(creds?.refs ?? {})) if (typeof v === 'string' && /^[A-Z0-9_]+$/.test(k)) keys[k] = v
  } catch {
    /* no credentials */
  }
  const skills = join(home, 'skills')
  return { home, providers, defaultModel: dm?.provider && dm.model ? { provider: dm.provider, model: dm.model } : undefined, keys, skills: existsSync(skills) ? skills : undefined }
}

// ─── the overlay ─────────────────────────────────────────────────────────────

/** Stitch's model for new sessions: the default text model (a picture-reading one keeps images on for the connection). */
function defaultRoute(user: UserDsh | null): { provider: string; model: string } | undefined {
  const models = bridgeModels()
  const s = getSettings() as { defaultLlm?: { connectorId: string; model: string } }
  const def = s.defaultLlm && models.find((m) => m.id === bridgeModelId(s.defaultLlm!.connectorId, s.defaultLlm!.model))
  const pick = models.find((m) => m.vision) ?? def ?? models[0]
  if (pick) return { provider: 'stitch', model: pick.id }
  if (user?.defaultModel && user.providers[user.defaultModel.provider]) return user.defaultModel
  return undefined
}

/** A patch file of JSON rows (YAML reads JSON as-is). */
function overlay(user: UserDsh | null, base: string, skillsDir: string): string {
  const models = bridgeModels()
  const providers: Record<string, unknown> = { ...(user?.providers ?? {}) }
  providers.stitch = {
    displayName: 'Stitch',
    api: 'openai-completions',
    baseURL: `${base}/v1`,
    apiKeyEnv: 'STITCH_AGENTS_KEY',
    // Long tasks on local models: a big context (or LM Studio loading the model) can take minutes before the first
    // token — don't give up on a quiet stream after dsh's default 5 minutes.
    streamIdleTimeoutMs: 30 * 60_000,
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      contextWindow: m.contextLength ?? 32768,
      maxTokens: 16384,
      input: m.vision ? ['text', 'image'] : ['text'],
      // Stitch's effort levels for this model (`@shared/llm-params`); the bridge maps the wire value back.
      ...(m.efforts?.some((e) => e !== 'off') ? { reasoningEfforts: Object.fromEntries(m.efforts.map((e) => [e, e === 'off' ? 'none' : e])) } : {})
    }))
  }
  const deepseekKey = !!(process.env.DEEPSEEK_API_KEY || user?.keys.DEEPSEEK_API_KEY)
  const route = defaultRoute(user)
  const rows: unknown[] = [
    { id: 'llm-pi-ai', config: { providers } },
    // Stitch has its own web search (the MCP tools web_search / open_page); dsh's needs a DeepSeek key.
    ...['web', 'web-search-deepseek', 'web-fetch-http', 'tool-web'].map((id) => ({ id, disabled: true })),
    ...(deepseekKey ? [] : [{ id: 'llm-deepseek', disabled: true }]),
    ...(route ? [{ id: 'acp', config: route }] : []),
    {
      id: 'permission',
      config: {
        presets: {
          'read-only': { sandbox: 'read-only', approval: 'ask' },
          'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
          'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' }
        },
        defaultPreset: 'workspace-write'
      }
    },
    { id: 'skill-filesystem', config: { customSkillDirs: [skillsDir, ...(user?.skills ? [user.skills] : [])] } },
    // Long tasks follow renders by polling Stitch's job tools; that's progress, not a loop to nag about.
    { id: 'repeat-tool-reminder', config: { thresholds: [3, 5, 8], exclude: ['mcp__stitch__wait_for_jobs', 'mcp__stitch__list_jobs', 'mcp__stitch__system_status', 'job_output', 'job_list'], argumentsPreviewChars: 500 } }
  ]
  return ['# Written by Stitch on each launch of DeepSeek Harness (dsh --patch).', ...rows.map((r) => `- ${JSON.stringify(r)}`)].join('\n') + '\n'
}

// ─── live settings (`$DSH_HOME/settings.yaml`, watched by dsh) ────────────────

/** dsh's sandbox preset per approval mode: Full access runs unsandboxed (nothing left to ask); the rest ask to escalate. */
export function presetFor(mode: 'ask' | 'auto' | 'full'): 'workspace-write' | 'danger-full-access' {
  return mode === 'full' ? 'danger-full-access' : 'workspace-write'
}

let presetNow = ''
let presetLock: Promise<void> = Promise.resolve()

function writeSettings(patch: Record<string, unknown>): void {
  const file = join(dshHome(), 'settings.yaml')
  let cur: Record<string, unknown> = {}
  try {
    cur = (parseYaml(readFileSync(file, 'utf8')) as Record<string, unknown>) ?? {}
  } catch {
    /* none yet */
  }
  // JSON is YAML; dsh reloads the file ~100 ms after it changes.
  writeFileSync(file, `${JSON.stringify({ ...cur, ...patch }, null, 2)}\n`)
}

/**
 * The sandbox preset the next `session/new` starts with (dsh reads it from settings.yaml when it creates a session and
 * keeps it in the session for good). Serialized: one preset at a time until that session exists.
 */
export function withPreset<T>(preset: string, create: () => Promise<T>): Promise<T> {
  const run = presetLock.then(async () => {
    if (presetNow !== preset) {
      writeSettings({ permission: { defaultPreset: preset } })
      presetNow = preset
      await new Promise((r) => setTimeout(r, 400))
    }
    return create()
  })
  presetLock = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/** Standing guidance every session reads (dsh loads `$DSH_HOME/AGENTS.md`). */
const AGENTS_MD = `# Stitch

You run inside Stitch, the user's local AI studio (pictures, clips, music, voices, characters, interactive stories — all on their own GPUs).

- The tools named \`mcp__stitch__*\` operate Stitch for the user — anything a person can do in the app. Call \`mcp__stitch__app_state\` when you need to know what they're looking at (page, dialogs, selection) or what's running.
- \`mcp__stitch__app_guide\` is Stitch's manual: how every area works, what runs underneath, where each setting lives, common tasks. Read it instead of guessing.
- Prefer a dedicated tool. When none fits, \`mcp__stitch__ui_snapshot\` lists the controls on screen with refs and \`mcp__stitch__ui_act\` clicks / types / chooses / toggles them.
- Renders (pictures, clips, songs, voices) take a while: tools start them and return job ids; call \`mcp__stitch__wait_for_jobs\` only when the next step needs the result.
- Tools that change or remove the user's things answer with what to ask first. Ask, and pass \`confirm: true\` only after a clear yes. Never enter passwords, keys or sign-in details for the user.
- For facts you aren't sure of, use \`mcp__stitch__web_search\` and \`mcp__stitch__open_page\`.
- Your own helper agents (\`subagent\`, \`subagent_fork\`, \`workflow\`) get your shell, file and web tools but not Stitch's: give them code and file work. For app work in parallel (several pictures, lookups across the app, research), use \`mcp__stitch__spawn_subagents\` — Stitch's own helpers with its tools; they run in the background and \`mcp__stitch__manage_subagents\` waits for their reports. Stitch runs as many at once as memory allows.
- Each message may start with a \`<stitch>\` block: context from Stitch (who you are in this chat, what the user is looking at, whether this is a voice call). Follow it; don't quote it back.

## Map

${appMap({ prefix: 'mcp__stitch__', pointer: false })}
`

export async function launchDsh(): Promise<DshLaunch | null> {
  const found = findDsh()
  if (!found) return null
  const { base, token } = await agentsServer()
  const home = dshHome()
  const user = readUserDsh()
  const skillsDir = join(app.getPath('userData'), 'skills')
  const patch = join(home, 'stitch.patch.yml')
  writeFileSync(patch, overlay(user, base, skillsDir))
  writeFileSync(join(home, 'AGENTS.md'), AGENTS_MD)
  // Long builds and test runs: 5 minutes per shell command by default, up to an hour when the model asks (longer
  // work goes to background jobs, which have no limit). The preset sessions start with is set per session.
  writeSettings({ shell: { timeoutMs: 5 * 60_000, maxTimeoutMs: 60 * 60_000 }, permission: { defaultPreset: 'workspace-write' } })
  presetNow = 'workspace-write'
  // An empty launch folder: dsh reads a .env from where it starts.
  const cwd = join(app.getPath('userData'), 'agents', 'launch')
  mkdirSync(cwd, { recursive: true })
  const runtime = runtimeFor(found.version)
  return {
    command: runtime.command,
    args: [found.bin, '--profile', 'acp', '--patch', patch],
    env: { ...runtime.env, ...(user?.keys ?? {}), DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', STITCH_AGENTS_KEY: token },
    cwd,
    path: found.bin,
    version: found.version,
    bundled: found.bundled,
    home,
    imported: user && (Object.keys(user.providers).length || user.skills) ? user.home : undefined
  }
}

/** For status: where dsh is, without preparing a launch. */
export function dshInfo(): { path: string; version?: string; bundled: boolean; home: string; imported?: string } | null {
  const found = findDsh()
  if (!found) return null
  const user = existsSync(join(userDshHome(), 'settings.yaml')) ? userDshHome() : undefined
  return { path: found.bin, version: found.version, bundled: found.bundled, home: join(app.getPath('userData'), 'dsh'), imported: user }
}
