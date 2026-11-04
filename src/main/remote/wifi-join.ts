// A linked PC (or this PC as one) remembering its main's own Wi-Fi network (`direct.ts`), so with no router around it
// joins that network by itself and the two keep working together. Windows' WLAN profile: connect automatically, never
// switch away from a network it's on (autoSwitch false), last in the preference order — it's used only when nothing
// else is there. Only networks Stitch made (`Stitch-…`) are added, and only those it added are removed.
//
// Dev builds only describe what they'd do unless STITCH_WIFI_REAL=1: a test must never change this PC's networks.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const DIRECT_SSID_RE = /^Stitch-[A-Za-z0-9-]{1,40}$/
export const DIRECT_PASS_RE = /^[A-Za-z0-9]{8,63}$/

const xmlEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The WLAN profile for a direct network (WPA2-Personal, AES — what Wi-Fi Direct's legacy access point uses). */
export function wlanProfileXml(ssid: string, pass: string): string {
  const n = xmlEscape(ssid)
  return `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>${n}</name>
  <SSIDConfig><SSID><name>${n}</name></SSID></SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>auto</connectionMode>
  <autoSwitch>false</autoSwitch>
  <MSM><security>
    <authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption>
    <sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>${xmlEscape(pass)}</keyMaterial></sharedKey>
  </security></MSM>
</WLANProfile>
`
}

const real = (): boolean => app.isPackaged || process.env.STITCH_WIFI_REAL === '1'
const known = (): string => join(app.getPath('userData'), 'data', 'wifi-known.json')
const keyOf = (ssid: string, pass: string): string => createHash('sha256').update(`${ssid}\n${pass}`).digest('hex')

function readKnown(): Record<string, { key: string; at: number }> {
  try {
    return JSON.parse(readFileSync(known(), 'utf8')) as Record<string, { key: string; at: number }>
  } catch {
    return {}
  }
}

function writeKnown(k: Record<string, { key: string; at: number }>): void {
  mkdirSync(join(app.getPath('userData'), 'data'), { recursive: true })
  writeFileSync(known(), JSON.stringify(k, null, 2))
}

/** The Wi-Fi adapter's interface name (PowerShell: not localized, unlike netsh's labels), or null = none. */
async function wifiInterface(): Promise<string | null> {
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-NetAdapter -Physical | Where-Object { $_.NdisPhysicalMedium -eq 9 } | Select-Object -First 1 -ExpandProperty Name'], {
      windowsHide: true,
      timeout: 15_000
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

export interface WifiResult {
  ok: boolean
  note: string
}

/** Remember a main's direct network here (once per name + password). */
export async function rememberDirectWifi(ssid: string, pass: string): Promise<WifiResult> {
  if (!DIRECT_SSID_RE.test(ssid) || !DIRECT_PASS_RE.test(pass)) throw new Error('Not a Stitch direct network')
  if (process.platform !== 'win32') return { ok: false, note: 'Joining by itself needs Windows' }
  const k = readKnown()
  const key = keyOf(ssid, pass)
  if (k[ssid]?.key === key) return { ok: true, note: 'Already known' }
  if (!real()) {
    console.log(`[wifi] (dev) would remember ${ssid} as a last-resort network`)
    return { ok: true, note: 'dev: not changed' }
  }
  const iface = await wifiInterface()
  if (!iface) return { ok: false, note: 'This PC has no Wi-Fi adapter' }
  const file = join(tmpdir(), `stitch-wifi-${process.pid}-${Date.now()}.xml`)
  try {
    writeFileSync(file, wlanProfileXml(ssid, pass), { mode: 0o600 })
    await run('netsh', ['wlan', 'add', 'profile', `filename=${file}`, `interface=${iface}`, 'user=current'], { windowsHide: true, timeout: 20_000 })
  } catch (err) {
    return { ok: false, note: `Windows didn't take the network: ${(err as { stdout?: string }).stdout?.trim() || (err instanceof Error ? err.message : String(err))}` }
  } finally {
    rmSync(file, { force: true })
  }
  // Last in the order: it's only for when nothing else is there. (Profile rows are "<label> : <name>" in every language.)
  const count = await run('netsh', ['wlan', 'show', 'profiles', `interface=${iface}`], { windowsHide: true, timeout: 20_000 })
    .then(({ stdout }) => stdout.split(/\r?\n/).filter((l) => / : \S/.test(l)).length)
    .catch(() => 0)
  if (count > 1) await run('netsh', ['wlan', 'set', 'profileorder', `name=${ssid}`, `interface=${iface}`, `priority=${count}`], { windowsHide: true, timeout: 20_000 }).catch(() => undefined)
  k[ssid] = { key, at: Date.now() }
  writeKnown(k)
  console.log(`[wifi] remembered ${ssid} — joined only when there's no other network`)
  return { ok: true, note: 'Remembered' }
}

/** Forget a direct network Stitch added here (never one it didn't). */
export async function forgetDirectWifi(ssid: string): Promise<void> {
  const k = readKnown()
  if (!k[ssid] || !DIRECT_SSID_RE.test(ssid)) return
  if (real() && process.platform === 'win32') await run('netsh', ['wlan', 'delete', 'profile', `name=${ssid}`], { windowsHide: true, timeout: 20_000 }).catch(() => undefined)
  delete k[ssid]
  writeKnown(k)
}

export function knownDirectWifi(): string[] {
  return existsSync(known()) ? Object.keys(readKnown()) : []
}
