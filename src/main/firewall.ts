// Windows Firewall for Stitch (`@shared/firewall` says why): what lets other PCs and phones in, read without admin
// rights; and, only when the user clicks Allow (Settings → Computers, the `firewall` app tool with their yes), one rule
// of Stitch's own — inbound, every network type, local addresses only — added through Windows' own permission prompt.
// The block rules Windows made for Stitch when someone left a box unticked in its first prompt go then too: a block
// wins over every allow.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { closedProfiles, FW_REMOTE, FW_RULE_NAME, parseProfiles, type FirewallState, type FwNetwork, type FwRule } from '@shared/firewall'
import { handle } from './ipc'

const run = promisify(execFile)
const PS = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/** The program the rules are for: Stitch.exe when installed, electron.exe in dev. */
const program = (): string => process.execPath

const READ = `
$ErrorActionPreference = 'SilentlyContinue'
$exe = $env:STITCH_FW_EXE
$rules = @(Get-NetFirewallApplicationFilter -Program $exe | Get-NetFirewallRule | Where-Object { "$($_.Direction)" -eq 'Inbound' } | ForEach-Object {
  [pscustomobject]@{ name = "$($_.Name)"; action = "$($_.Action)"; profile = "$($_.Profile)"; enabled = "$($_.Enabled)" } })
$on = @(Get-NetFirewallProfile | Where-Object { "$($_.Enabled)" -eq 'True' } | ForEach-Object { "$($_.Name)" })
$nets = @(Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{ name = "$($_.Name)"; category = "$($_.NetworkCategory)" } })
[pscustomobject]@{ rules = $rules; on = $on; nets = $nets } | ConvertTo-Json -Depth 4 -Compress
`

let cached: FirewallState | null = null
let reading: Promise<FirewallState> | null = null
const KEEP_MS = 60_000

const unsupported = (error?: string): FirewallState => ({ supported: false, on: [], rules: [], networks: [], closed: [], ours: false, ...(error ? { error } : {}) })

async function read(): Promise<FirewallState> {
  if (process.platform !== 'win32') return unsupported()
  try {
    const { stdout } = await run(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', READ], { windowsHide: true, timeout: 30_000, maxBuffer: 1 << 20, env: { ...process.env, STITCH_FW_EXE: program() } })
    const j = JSON.parse(stdout.trim() || '{}') as { rules?: { name?: string; action?: string; profile?: string; enabled?: string }[]; on?: string[]; nets?: { name?: string; category?: string }[] }
    const rules: FwRule[] = (j.rules ?? []).map((r) => ({ name: String(r.name ?? ''), action: r.action === 'Block' ? 'Block' : 'Allow', profiles: parseProfiles(r.profile), enabled: String(r.enabled) === 'True' }))
    const on = parseProfiles((j.on ?? []).join(',') || 'none')
    const networks: FwNetwork[] = (j.nets ?? []).map((n) => ({ name: String(n.name ?? 'Network'), category: parseProfiles(n.category)[0] ?? 'Public' }))
    return { supported: true, checkedAt: Date.now(), on, rules, networks, closed: closedProfiles(on, rules, networks), ours: rules.some((r) => r.name === FW_RULE_NAME && r.enabled && r.action === 'Allow') }
  } catch (err) {
    return unsupported(`Couldn’t read Windows Firewall: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  }
}

/** What Windows Firewall lets in for Stitch (kept a minute; `refresh` reads again). */
export function firewallStatus(refresh = false): Promise<FirewallState> {
  if (!refresh && cached && Date.now() - (cached.checkedAt ?? 0) < KEEP_MS) return Promise.resolve(cached)
  reading ??= read().then(
    (s) => {
      cached = s
      reading = null
      return s
    },
    (err) => {
      reading = null
      throw err
    }
  )
  return reading
}

const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`
const encoded = (script: string): string => Buffer.from(script, 'utf16le').toString('base64')

/**
 * Adds Stitch's rule through Windows' permission prompt (the user says yes there, or no). Resolves with the state after;
 * throws with the reason when it didn't happen.
 */
export async function allowFirewall(): Promise<FirewallState> {
  if (process.platform !== 'win32') throw new Error('Windows Firewall is only on Windows.')
  const result = join(tmpdir(), `stitch-firewall-${randomBytes(6).toString('hex')}.txt`)
  const exe = program()
  // Runs as administrator: drop the block rules Windows made for Stitch, then put Stitch's own rule in (again).
  const inner = `
$ErrorActionPreference = 'Stop'
try {
  $exe = ${quote(exe)}
  Get-NetFirewallApplicationFilter -Program $exe -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { "$($_.Direction)" -eq 'Inbound' -and "$($_.Action)" -eq 'Block' } | Remove-NetFirewallRule
  Remove-NetFirewallRule -Name ${quote(FW_RULE_NAME)} -ErrorAction SilentlyContinue
  New-NetFirewallRule -Name ${quote(FW_RULE_NAME)} -DisplayName 'Stitch — other PCs and phones nearby' -Description 'Lets your linked PCs and phones reach Stitch on any network, from local addresses only (added by Stitch, Settings → Computers).' -Direction Inbound -Action Allow -Program $exe -Profile Any -RemoteAddress @(${FW_REMOTE.map(quote).join(',')}) | Out-Null
  Set-Content -LiteralPath ${quote(result)} -Value 'ok' -Encoding UTF8
} catch {
  Set-Content -LiteralPath ${quote(result)} -Value ("error " + $_.Exception.Message) -Encoding UTF8
  exit 1
}
`
  // Not elevated here: Start-Process -Verb RunAs shows Windows' prompt; a "No" there throws.
  const outer = `
try {
  $p = Start-Process -FilePath ${quote(PS)} -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded(inner)}')
  exit $p.ExitCode
} catch { Write-Output 'canceled'; exit 5 }
`
  try {
    await run(PS, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(outer)], { windowsHide: true, timeout: 10 * 60_000 })
  } catch (err) {
    const out = `${String((err as { stdout?: string }).stdout ?? '')}`
    const said = (await readFile(result, 'utf8').catch(() => '')).replace(/^\uFEFF/, '').trim()
    await rm(result, { force: true })
    if (/canceled/.test(out)) throw new Error('Windows asked for permission and it wasn’t given — nothing was changed.')
    throw new Error(said.startsWith('error ') ? `Windows refused: ${said.slice(6)}` : `It didn’t go through (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`)
  }
  await rm(result, { force: true })
  const s = await firewallStatus(true)
  if (!s.ours) throw new Error('Windows said yes, but Stitch’s rule isn’t there — check Windows Security → Firewall.')
  return s
}

export function registerFirewall(): void {
  handle('firewall:status', (refresh?: boolean) => firewallStatus(!!refresh))
  handle('firewall:allow', () => allowFirewall())
}
