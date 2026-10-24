// Harness processes: DeepSeek Harness (bundled with Stitch — `dsh.ts`), Hermes Agent (optional: only when the user
// has it installed, run with its own home and settings), and the user's own subscriptions — Codex (their ChatGPT plan)
// and Gemini CLI (their Google account), found / installed by `engines.ts`. Each runs as an ACP server over stdio,
// started on first use, restarted after a crash, stopped on quit. Engines that need their own sign-in say so
// (`signIn`, from `authMethods` when a session is refused) and sign in only when the user asks (`authenticate`).
import { app } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HARNESS_NAME, type HarnessId, type HarnessModel, type HarnessStatus } from '@shared/agents'
import { AcpConnection, type AcpConfigOption, type AcpInitializeResult, type AcpNewSessionResult } from './acp'
import { dshCompactRatio, dshInfo, launchDsh } from './dsh'
import { codexInfo, codexNeeds, geminiInfo, geminiNeeds, installState, launchCodex, launchGemini } from './engines'
import { agentsDebug } from './mcp'
import { getSettings } from '../../settings'
import { bridgeModels } from './model-bridge'

const INIT_TIMEOUT = 90_000
const LOG_LINES = 200

interface Launch {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  path: string
  version?: string
  bundled?: boolean
  home?: string
  imported?: string
  /** Arguments to try once when these are refused (an older build's flag). */
  fallbackArgs?: string[]
  /** It died on a module it couldn't find: put its home right (true = worth one more start). */
  repair?: () => boolean
}

export const agentsHome = (): string => join(app.getPath('userData'), 'agents')

/** Where agents without a workspace work (a scratch folder of Stitch's). */
export function scratchDir(): string {
  const dir = join(agentsHome(), 'home')
  mkdirSync(dir, { recursive: true })
  return dir
}

// ─── Hermes Agent ────────────────────────────────────────────────────────────

function findHermes(): string | null {
  const local = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes', 'bin', 'hermes.exe') : ''
  const candidates = [local, join(homedir(), '.local', 'bin', 'hermes.exe'), join(homedir(), '.local', 'bin', 'hermes')].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  for (const dir of (process.env.PATH ?? '').split(';')) {
    for (const name of ['hermes.exe', 'hermes.cmd']) {
      const p = join(dir, name)
      if (dir && existsSync(p)) return p
    }
  }
  return null
}

const hermesHome = (): string => process.env.HERMES_HOME || (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'hermes') : join(homedir(), '.hermes'))

async function launchHermes(): Promise<Launch | null> {
  const exe = findHermes()
  if (!exe) return null
  return { command: exe, args: ['acp', '--accept-hooks'], env: {}, path: exe, home: hermesHome(), imported: hermesHome() }
}

// ─── the process ─────────────────────────────────────────────────────────────

export interface SessionInfo {
  sessionId: string
  cwd: string
  configOptions: AcpConfigOption[]
  /** ACP session modes (approval levels: Codex's read-only / auto / full access, Gemini's default / auto edit / yolo). */
  modes?: { current?: string; available: { id: string; name?: string; description?: string }[] }
}

type AuthMethod = { id: string; name: string; description?: string }

/** A refused session that wants a sign-in first (ACP `auth_required`, -32000). */
function authRequired(err: unknown): boolean {
  const e = err as { code?: number; message?: string }
  return e?.code === -32000 || /auth(entication|orization)? (is )?required|not (signed|logged) in|please (sign|log) in|login required/i.test(String(e?.message ?? ''))
}

export class Harness {
  conn: AcpConnection | null = null
  private proc: ChildProcess | null = null
  private starting: Promise<AcpConnection> | null = null
  init: AcpInitializeResult | null = null
  error?: string
  launch?: Launch | null
  /** Live sessions in the running process. */
  sessions = new Map<string, SessionInfo>()
  /** Last model options a session offered (for the agent editor). */
  modelOption?: AcpConfigOption
  reasoningOption?: AcpConfigOption
  log: string[] = []
  /** The model list the overlay was written with (a change restarts dsh when idle). */
  private overlayKey = ''
  /** Sessions being loaded (`session/load` replays their history as updates — not new work). */
  loading = new Set<string>()
  /** It refused a session until it's signed in. */
  needsAuth = false
  signInBusy = false
  signInError?: string
  onNotification: (method: string, params: Record<string, unknown>) => void = () => {}
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => null
  onExit: (reason: string) => void = () => {}

  constructor(readonly id: HarnessId) {}

  async locate(): Promise<Launch | null> {
    this.launch = this.id === 'dsh' ? await launchDsh() : this.id === 'hermes' ? await launchHermes() : this.id === 'codex' ? await launchCodex() : await launchGemini()
    return this.launch
  }

  /** Where it is, without preparing a launch (for status). */
  find(): Pick<Launch, 'path' | 'version' | 'bundled' | 'home' | 'imported'> | null {
    if (this.id === 'hermes') {
      const exe = findHermes()
      return exe ? { path: exe, home: hermesHome(), imported: hermesHome() } : null
    }
    if (this.id === 'codex') return codexNeeds() ? null : codexInfo()
    if (this.id === 'gemini') return geminiInfo()
    return dshInfo()
  }

  /** The ways it can be signed in (from `initialize`). */
  get authMethods(): AuthMethod[] {
    return (this.init?.authMethods ?? [])
      .map((m) => m as { id?: string; methodId?: string; name?: string; description?: string })
      .filter((m) => !!(m.id ?? m.methodId))
      .map((m) => ({ id: String(m.id ?? m.methodId), name: m.name ?? String(m.id ?? m.methodId), description: m.description ?? undefined }))
  }

  /** Sign in the way the user picked: the engine opens its own sign-in (a browser on this PC) and waits for it. */
  async authenticate(methodId: string): Promise<void> {
    const conn = await this.ensure()
    this.signInBusy = true
    this.signInError = undefined
    try {
      await Promise.race([conn.request('authenticate', { methodId }), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The sign-in didn’t finish within 10 minutes')), 10 * 60_000))])
      this.needsAuth = false
    } catch (err) {
      this.signInError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      this.signInBusy = false
    }
  }

  get running(): boolean {
    return !!this.conn?.alive
  }

  /** The running connection (starting the process when needed). */
  /** Switched on in Settings → Agents. */
  get enabled(): boolean {
    return getSettings().agents?.[this.id]?.enabled !== false
  }

  ensure(): Promise<AcpConnection> {
    if (this.conn?.alive) return Promise.resolve(this.conn)
    if (!this.enabled) return Promise.reject(new Error(`${HARNESS_NAME[this.id]} is switched off (Settings → Agents)`))
    this.starting ??= this.start().finally(() => (this.starting = null))
    return this.starting
  }

  private async start(retry = false): Promise<AcpConnection> {
    const launch = await this.locate()
    if (!launch) throw new Error(this.id === 'dsh' ? 'DeepSeek Harness isn’t in this build of Stitch' : this.id === 'hermes' ? 'Hermes Agent isn’t installed' : `${HARNESS_NAME[this.id]} isn’t set up yet: ${(this.id === 'codex' ? codexNeeds() : geminiNeeds())?.what ?? 'install it first'} (Settings → Agents)`)
    this.overlayKey = modelsKey()
    this.error = undefined
    const args = retry && launch.fallbackArgs ? launch.fallbackArgs : launch.args
    const proc = spawn(launch.command, args, {
      cwd: launch.cwd ?? scratchDir(),
      env: { ...process.env, ...launch.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.proc = proc
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      if (agentsDebug) process.stdout.write(`[agents:${this.id}] ${chunk}`)
      for (const line of chunk.split(/\r?\n/)) if (line.trim()) this.log.push(line)
      if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES)
    })
    const conn = new AcpConnection(proc)
    conn.onNotification = (m, p) => this.onNotification(m, p)
    conn.onRequest = (m, p) => this.onRequest(m, p)
    conn.onClose = (reason) => {
      if (this.conn === conn) {
        this.conn = null
        this.sessions.clear()
        const tail = this.log.slice(-3).join(' · ')
        this.error = `${HARNESS_NAME[this.id]} stopped (${reason})${tail ? `: ${tail}` : ''}`
        this.onExit(reason)
      }
    }
    try {
      const init = await Promise.race([
        conn.request<AcpInitializeResult>('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'stitch', title: 'Stitch', version: app.getVersion() }
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${HARNESS_NAME[this.id]} didn’t start within a minute`)), INIT_TIMEOUT))
      ])
      this.init = init
      this.conn = conn
      return conn
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err)
      // The line that says what went wrong (Node puts it above the stack — the last lines alone only said "at
      // ModuleJob.syncLink … ERR_MODULE_NOT_FOUND", never which module), then the end of what it wrote.
      const why = this.log.find((l) => /^\s*(\w*Error\b|Error \[|Cannot find|SyntaxError|TypeError)/.test(l) && !/^\s*at /.test(l))
      const tail = this.log.slice(-4).join('\n')
      if (why && !tail.includes(why)) this.error += `\n${why}`
      if (tail) this.error += `\n${tail}`
      console.warn(`[agents] ${HARNESS_NAME[this.id]} start failed — its output:\n${this.log.slice(-40).join('\n')}`)
      this.stop()
      // A module it couldn't find: its home is put right once and it starts again.
      if (!retry && launch.repair && /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/i.test(this.log.join('\n')) && launch.repair()) {
        this.log = []
        return this.start(true)
      }
      // An older build that doesn't know the flag (Gemini CLI before --acp): once with the one it knows.
      if (!retry && launch.fallbackArgs && /unknown (argument|option)|unrecognized|not a valid|invalid option/i.test(this.log.slice(-8).join(' '))) return this.start(true)
      throw new Error(this.error)
    }
  }

  async newSession(cwd: string, mcpServers: unknown[]): Promise<SessionInfo> {
    const conn = await this.ensure()
    let r: AcpNewSessionResult
    try {
      r = await conn.request<AcpNewSessionResult>('session/new', { cwd, mcpServers })
    } catch (err) {
      if (!authRequired(err)) throw err
      this.needsAuth = true
      throw new Error(`Sign in to ${HARNESS_NAME[this.id]} first — Settings → Agents → ${HARNESS_NAME[this.id]} → Sign in (${this.id === 'codex' ? 'with your ChatGPT account' : this.id === 'gemini' ? 'with your Google account' : 'its own sign-in'}).`)
    }
    this.needsAuth = false
    // Hermes lists its models on the session (the unstable `models` field) instead of config options.
    if (r.models?.availableModels?.length && !r.configOptions?.some((o) => o.category === 'model')) {
      this.modelOption = {
        id: 'model',
        category: 'model',
        currentValue: r.models.currentModelId,
        options: r.models.availableModels.map((m) => ({ value: m.modelId, name: m.name ?? m.modelId, description: m.description }))
      }
    }
    return this.remember(r.sessionId, cwd, r.configOptions ?? [], modesOf(r.modes))
  }

  /** Change a session's mode (its approval level). */
  async setMode(sessionId: string, modeId: string): Promise<void> {
    const conn = await this.ensure()
    await conn.request('session/set_mode', { sessionId, modeId })
    const s = this.sessions.get(sessionId)
    if (s?.modes) s.modes.current = modeId
  }

  /** Hermes: pick a session's model. */
  async setModel(sessionId: string, modelId: string): Promise<void> {
    const conn = await this.ensure()
    await conn.request('session/set_model', { sessionId, modelId })
  }

  /** Reopen a persisted session (dsh keeps them across restarts); null when it can't. */
  async resumeSession(sessionId: string, cwd: string, mcpServers: unknown[]): Promise<SessionInfo | null> {
    const conn = await this.ensure()
    const caps = this.init?.agentCapabilities?.sessionCapabilities as { resume?: unknown } | undefined
    if (!caps?.resume && !this.init?.agentCapabilities?.loadSession) return null
    // `session/load` replays the conversation as updates: the chat has it already.
    const load = !caps?.resume
    if (load) this.loading.add(sessionId)
    try {
      const r = await conn.request<{ configOptions?: AcpConfigOption[]; modes?: unknown }>(load ? 'session/load' : 'session/resume', { sessionId, cwd, mcpServers })
      return this.remember(sessionId, cwd, r?.configOptions ?? [], modesOf(r?.modes))
    } catch {
      return null
    } finally {
      // Replayed updates can trail the reply a little.
      if (load) setTimeout(() => this.loading.delete(sessionId), 1500)
    }
  }

  remember(sessionId: string, cwd: string, configOptions: AcpConfigOption[], modes?: SessionInfo['modes']): SessionInfo {
    const s: SessionInfo = { sessionId, cwd, configOptions, ...(modes ? { modes } : {}) }
    this.sessions.set(sessionId, s)
    this.options(configOptions)
    return s
  }

  options(configOptions: AcpConfigOption[]): void {
    const model = configOptions.find((o) => o.id === 'model' || o.category === 'model')
    const effort = configOptions.find((o) => o.id === 'reasoning_effort' || o.category === 'thought_level')
    if (model) this.modelOption = model
    if (effort) this.reasoningOption = effort
  }

  async setOption(sessionId: string, configId: string, value: string): Promise<void> {
    const conn = await this.ensure()
    const r = await conn.request<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', { sessionId, configId, value })
    const s = this.sessions.get(sessionId)
    if (s && r?.configOptions) s.configOptions = r.configOptions
    if (r?.configOptions) this.options(r.configOptions)
  }

  async closeSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId)
    if (this.conn?.alive) await this.conn.request('session/close', { sessionId }).catch(() => {})
  }

  /** Stitch's model list changed since launch: restart when nothing runs so the "stitch" provider lists them. */
  stale(): boolean {
    return this.id === 'dsh' && this.running && this.overlayKey !== modelsKey()
  }

  stop(): void {
    const p = this.proc
    this.proc = null
    this.conn?.close('stopped')
    this.conn = null
    this.sessions.clear()
    if (p && p.exitCode === null) {
      p.stdin?.end()
      setTimeout(() => {
        if (p.exitCode === null) {
          if (process.platform === 'win32' && p.pid) spawn('taskkill', ['/pid', String(p.pid), '/t', '/f'], { windowsHide: true })
          else p.kill()
        }
      }, 3000)
    }
  }

  status(): HarnessStatus {
    const launch = this.launch ?? this.find()
    return {
      id: this.id,
      name: HARNESS_NAME[this.id],
      available: !!launch && this.enabled,
      disabled: !this.enabled || undefined,
      ...(this.id === 'dsh' ? { autoStart: getSettings().agents?.dsh?.autoStart !== false } : {}),
      bundled: launch?.bundled,
      // The package's version (its ACP server reports its own protocol version, 0.0.1).
      version: launch?.version ?? this.init?.agentInfo?.version,
      path: launch?.path,
      home: launch?.home,
      imported: launch?.imported,
      running: this.running,
      error: this.error,
      models: optionValues(this.modelOption),
      defaultModel: this.modelOption?.currentValue,
      reasoning: optionValues(this.reasoningOption)?.map((m) => ({ value: m.value, label: m.label })),
      ...(this.needsAuth || this.signInBusy ? { signIn: { methods: this.authMethods, ...(this.signInError ? { error: this.signInError } : {}), ...(this.signInBusy ? { busy: true } : {}) } } : {}),
      ...(this.id === 'codex' || this.id === 'gemini' ? engineExtras(this.id) : {})
    }
  }
}

/** An engine's missing parts and Stitch's install of them. */
function engineExtras(id: 'codex' | 'gemini'): Pick<HarnessStatus, 'needs' | 'install'> {
  const needs = id === 'codex' ? codexNeeds() : geminiNeeds()
  const inst = installState(id)
  return { ...(needs ? { needs } : {}), ...(inst.busy || inst.error ? { install: { ...inst } } : {}) }
}

/** ACP session modes in a new / loaded session's reply. */
function modesOf(raw: unknown): SessionInfo['modes'] | undefined {
  const m = raw as { currentModeId?: string; availableModes?: { id?: string; name?: string; description?: string }[] } | undefined
  const available = (m?.availableModes ?? []).filter((x) => !!x?.id).map((x) => ({ id: String(x.id), name: x.name, description: x.description }))
  return available.length ? { current: m?.currentModeId, available } : undefined
}

/** What the launch patch says about Stitch's models (ids + the window each is given) and compaction: a change restarts dsh between turns. */
function modelsKey(): string {
  return `${bridgeModels()
    .map((m) => `${m.id}@${m.contextLength ?? ''}`)
    .join('|')}#${dshCompactRatio() ?? 'never'}`
}

/** A config option's choices, flattened (grouped options keep their group as a label). */
export function optionValues(o: AcpConfigOption | undefined): HarnessModel[] | undefined {
  if (!o?.options) return undefined
  const out: HarnessModel[] = []
  for (const x of o.options) {
    if ('group' in x) for (const y of x.options) out.push({ value: y.value, label: y.name ?? y.value, group: x.name ?? x.group, description: y.description })
    else out.push({ value: x.value, label: x.name ?? x.value, description: x.description })
  }
  return out
}
