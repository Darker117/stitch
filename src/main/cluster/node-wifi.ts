// What a main learns about reaching this node without internet: it tells this PC about its own Wi-Fi network
// (remote/direct.ts) so this PC joins it when there's no router, and asks whether Windows Firewall would keep it out
// on a network without internet (`@shared/firewall` — the fix is this PC user's click, Settings → Computers).
import { firewallNote } from '@shared/firewall'
import { firewallStatus } from '../firewall'
import { forgetDirectWifi, rememberDirectWifi } from '../remote/wifi-join'

export const WIFI_OPS: Record<string, (main: { id: string; name: string }, a: Record<string, unknown>) => unknown> = {
  'wifi.remember': (_m, a) => rememberDirectWifi(String(a.ssid ?? ''), String(a.pass ?? '')),
  'wifi.forget': async (_m, a) => {
    await forgetDirectWifi(String(a.ssid ?? ''))
    return null
  },
  'net.firewall': async (_m, a) => {
    const s = await firewallStatus(a.refresh === true)
    return { supported: s.supported, closed: s.closed, note: firewallNote(s) ?? null }
  }
}
