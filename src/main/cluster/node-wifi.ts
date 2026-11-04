// A main tells its linked PCs about its own Wi-Fi network (remote/direct.ts), so they join it when there's no router.
import { forgetDirectWifi, rememberDirectWifi } from '../remote/wifi-join'

export const WIFI_OPS: Record<string, (main: { id: string; name: string }, a: Record<string, unknown>) => unknown> = {
  'wifi.remember': (_m, a) => rememberDirectWifi(String(a.ssid ?? ''), String(a.pass ?? '')),
  'wifi.forget': async (_m, a) => {
    await forgetDirectWifi(String(a.ssid ?? ''))
    return null
  }
}
