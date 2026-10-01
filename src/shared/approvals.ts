// How an agent's actions are approved, per chat (the composer's approval pill; default = the agent's own setting):
// - ask:  "Ask for approval" — the user approves every action that edits files outside the workspace, uses the
//         internet, or changes / removes their things (harness permission prompts; app tools' yes-first answers).
// - auto: "Approve for me" — Stitch approves what's routine and asks only for what's potentially unsafe
//         (`harnessRequestRisk` for harness tool calls, `ActionRisk` for app tools).
// - full: "Full access" — no approval prompts: harness sessions run unsandboxed, app tools don't ask first.
// In every mode agents never type passwords / keys / sign-in details, never answer the user's own approval cards and
// never switch off "Ask before generating" (renders keep following that switch).

export type ApprovalMode = 'ask' | 'auto' | 'full'

export const APPROVAL_MODES: { id: ApprovalMode; label: string; short: string; description: string; danger?: true }[] = [
  { id: 'ask', label: 'Ask for approval', short: 'Ask first', description: 'Always ask to edit external files and use the internet' },
  { id: 'auto', label: 'Approve for me', short: 'Approve for me', description: 'Only ask for actions detected as potentially unsafe' },
  { id: 'full', label: 'Full access', short: 'Full access', description: 'Unrestricted access to the internet and any file on your computer', danger: true }
]

export function isApprovalMode(v: unknown): v is ApprovalMode {
  return v === 'ask' || v === 'auto' || v === 'full'
}

/** The chat's mode, else its agent's, else ask. */
export function approvalModeOf(chat: { approvals?: ApprovalMode } | undefined, agent: { approvals?: string } | undefined): ApprovalMode {
  if (isApprovalMode(chat?.approvals)) return chat.approvals
  return isApprovalMode(agent?.approvals) ? agent.approvals : 'ask'
}

/**
 * How risky one action is: `caution` = routine but worth a word (stopping or restarting an engine, downloads from
 * known model hosts, edits inside the workspace); `unsafe` = destructive or far-reaching (deleting or overwriting the
 * user's things, files outside the workspace, the system, unknown internet hosts, publishing, granting access).
 */
export type ActionRisk = 'caution' | 'unsafe'

/** Whether a mode lets an action of this risk go ahead without asking. */
export function autoApproves(mode: ApprovalMode | undefined, risk: ActionRisk): boolean {
  return mode === 'full' || (mode === 'auto' && risk === 'caution')
}

// ─── harness tool calls ("Approve for me") ───────────────────────────────────

/** Hosts a coding agent may reach without asking in "Approve for me" (package registries, code hosts, model hubs). */
export const ALLOWED_HOSTS = [
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'gitlab.com',
  'registry.npmjs.org',
  'npmjs.com',
  'www.npmjs.com',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'static.crates.io',
  'index.crates.io',
  'proxy.golang.org',
  'api.nuget.org',
  'www.nuget.org',
  'deno.land',
  'jsr.io',
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'developer.mozilla.org',
  'docs.python.org',
  'nodejs.org',
  'localhost',
  '127.0.0.1'
]

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase().replace(/^www\./, '')
  return ALLOWED_HOSTS.some((a) => h === a.replace(/^www\./, '') || h.endsWith(`.${a}`))
}

/** Commands that reach into the system, other users' files, services, the registry or global installs. */
const SYSTEM_COMMAND =
  /\b(format(\.com)?\s+[a-z]:|diskpart|bcdedit|vssadmin|cipher\s+\/w|reg(\.exe)?\s+(add|delete|import|load|restore)|(set|new|remove)-itemproperty\s+[^|]*hk(lm|cu|cr|u|cc):|sc(\.exe)?\s+(create|delete|config|stop|start)|(new|set|remove|stop|start)-service|schtasks|register-scheduledtask|shutdown|restart-computer|stop-computer|logoff|net(\.exe)?\s+(user|localgroup|share|use|stop|start)|netsh|set-executionpolicy|takeown|icacls|attrib\s+[^|]*[+-][shr]\b|runas|sudo|su\s+-|chmod\s+(-r\s+)?[0-7]*7{2}|chown\s+-r|setx\s|\[environment\]::setenvironmentvariable|stop-process|taskkill|kill\s+-9|pkill|killall|wmic|bitsadmin|certutil|mshta|rundll32|regsvr32|winget|choco(latey)?\s|scoop\s|msiexec|apt(-get)?\s|dnf\s|yum\s|pacman\s|brew\s|npm\s+(i|install|add|uninstall|rm)\s+(-g|--global)|pnpm\s+(add|i|install)\s+(-g|--global)|yarn\s+global|pip3?\s+install\s+[^|]*--user|pipx\s+install|cargo\s+install|go\s+install|git\s+push|git\s+reset\s+--hard\s+origin|git\s+clean\s+-[a-z]*f|docker\s+(run|rm|rmi|system\s+prune)|ssh\s|scp\s|sftp\s|ftp\s|rsync\s|nc\s|ncat\s|telnet\s|invoke-expression|iex\s*\(|\|\s*(iex|sh|bash|pwsh|powershell|python)\b)/i

/** Deleting / overwriting things wholesale. */
const DESTRUCTIVE_COMMAND = /\b(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|rmdir\s+\/s|rd\s+\/s|del\s+\/[sfq]|remove-item\s+[^|]*-recurse|erase\s+\/[sfq])\b/i

/** Network commands and the URLs they name. */
const NETWORK_COMMAND = /\b(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|aria2c|git\s+clone|git\s+fetch|git\s+pull|npx\s|pnpm\s+dlx|bunx\s)/i
const URL_RE = /\b(?:https?|ftp|ssh|git):\/\/([^\s/'"`:]+)/gi

/** Files no agent should read without asking: keys, credentials, browsers' secrets, Stitch's and harnesses' own stores. */
const SENSITIVE_PATH = /(\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker[\\/]config|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.env(\.|$|[\\/])|credentials|secrets?\b|id_(rsa|ed25519|ecdsa)|\.pem$|\.pfx$|\.key$|login data|cookies|local state|\\microsoft\\credentials|\\microsoft\\protect|appdata[\\/]roaming[\\/]stitch|\.dsh[\\/]\.credentials)/i

const ABS_PATH = /(?:[a-z]:[\\/][^\s"'`|;,<>]*|\\\\[^\s"'`|;,<>]+|(?<![\w.~])\/(?:users|home|etc|var|usr|opt|root|tmp|mnt|windows|program files)[^\s"'`|;,<>]*)/gi

function norm(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

function within(path: string, root: string | undefined): boolean {
  if (!root) return false
  const p = norm(path)
  const r = norm(root)
  return p === r || p.startsWith(`${r}\\`)
}

/** Temp folders count as the agent's own scratch space. */
function scratch(path: string): boolean {
  return /\\(temp|tmp)(\\|$)|appdata\\local\\temp/i.test(norm(path))
}

function collectPaths(v: unknown, out: string[], depth = 0): void {
  if (depth > 4 || v === null || v === undefined) return
  if (typeof v === 'string') {
    for (const m of v.matchAll(ABS_PATH)) out.push(m[0])
    return
  }
  if (Array.isArray(v)) {
    for (const x of v) collectPaths(x, out, depth + 1)
    return
  }
  if (typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) collectPaths(x, out, depth + 1)
}

export interface HarnessRequestFacts {
  /** ACP tool kind: read, edit, delete, move, search, execute, fetch, think, switch_mode, other. */
  kind?: string
  title?: string
  /** Command / diff / text the request shows. */
  detail?: string
  rawInput?: unknown
  locations?: { path: string }[]
  /** The harness's own tool name (`pwsh`, `bash`, `write`, `web_fetch`…). */
  tool?: string
}

/**
 * "Approve for me": is this harness tool call routine (`caution` — approve it) or potentially unsafe (ask the user)?
 * Unsafe: deleting / moving / writing outside the workspace (temp folders excepted), reading secrets, shell commands
 * that touch the system, other users, services, global installs or delete wholesale, network to hosts outside
 * `ALLOWED_HOSTS`, publishing (git push), anything unknown. Paths are judged against the session's workspace folder.
 */
export function harnessRequestRisk(req: HarnessRequestFacts, workspace: string | undefined): { risk: ActionRisk; why: string } {
  const kind = (req.kind ?? '').toLowerCase()
  const tool = (req.tool ?? '').toLowerCase()
  const raw = req.rawInput && typeof req.rawInput === 'object' ? (req.rawInput as Record<string, unknown>) : {}
  const command = [raw.command, raw.cmd, raw.script, raw.code, kind === 'execute' ? req.detail : undefined].filter((x): x is string => typeof x === 'string').join('\n')
  const paths: string[] = []
  for (const l of req.locations ?? []) if (l?.path) paths.push(l.path)
  for (const k of ['path', 'file', 'file_path', 'filePath', 'target', 'destination', 'dest', 'to', 'from', 'source', 'cwd', 'directory', 'dir']) {
    const v = raw[k]
    if (typeof v === 'string' && v) paths.push(v)
  }
  collectPaths(command, paths)
  const outside = paths.filter((p) => /^([a-z]:[\\/]|\\\\|\/)/i.test(p) && !within(p, workspace) && !scratch(p))
  const sensitive = paths.find((p) => SENSITIVE_PATH.test(p))

  if (sensitive) return { risk: 'unsafe', why: `touches ${sensitive}, which may hold keys or passwords` }

  const isShell = kind === 'execute' || /^(bash|pwsh|powershell|shell|cmd|exec)/.test(tool) || !!command
  if (isShell && command) {
    if (SYSTEM_COMMAND.test(command)) return { risk: 'unsafe', why: 'runs a command that reaches into the system, other accounts, services or the network beyond the project' }
    if (DESTRUCTIVE_COMMAND.test(command) && outside.length) return { risk: 'unsafe', why: `deletes files outside the workspace (${outside[0]})` }
    if (DESTRUCTIVE_COMMAND.test(command) && !workspace) return { risk: 'unsafe', why: 'deletes files wholesale and this chat has no workspace' }
    const hosts = [...command.matchAll(URL_RE)].map((m) => m[1])
    const foreign = hosts.find((h) => !hostAllowed(h))
    if (foreign) return { risk: 'unsafe', why: `reaches ${foreign}, which isn’t a known package or code host` }
    if (NETWORK_COMMAND.test(command) && !hosts.length && /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i.test(command)) return { risk: 'unsafe', why: 'downloads from the internet' }
    if (outside.some((p) => /[>]|out-file|set-content|add-content|copy|move|mv |cp |new-item|mkdir/i.test(command))) return { risk: 'unsafe', why: `writes outside the workspace (${outside[0]})` }
    return { risk: 'caution', why: 'a routine command inside the project' }
  }

  switch (kind) {
    case 'read':
    case 'search':
    case 'think':
      return { risk: 'caution', why: 'reads files' }
    case 'edit':
    case 'delete':
    case 'move':
      if (outside.length) return { risk: 'unsafe', why: `${kind === 'edit' ? 'changes' : kind === 'delete' ? 'deletes' : 'moves'} files outside the workspace (${outside[0]})` }
      if (!workspace && (kind === 'delete' || kind === 'move')) return { risk: 'unsafe', why: `${kind === 'delete' ? 'deletes' : 'moves'} files and this chat has no workspace` }
      return { risk: 'caution', why: 'changes files in the workspace' }
    case 'fetch': {
      const text = [req.detail, raw.url, raw.uri].filter((x): x is string => typeof x === 'string').join(' ')
      const hosts = [...text.matchAll(URL_RE)].map((m) => m[1])
      if (hosts.length && hosts.every(hostAllowed)) return { risk: 'caution', why: 'reads a known code / docs host' }
      return { risk: 'unsafe', why: hosts[0] ? `reaches ${hosts[0]}` : 'uses the internet' }
    }
    case 'switch_mode':
      return { risk: 'unsafe', why: 'changes its own permissions' }
  }
  return { risk: 'unsafe', why: 'does something Stitch can’t judge' }
}
