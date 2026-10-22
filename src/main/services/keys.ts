// Keys for services that aren't connectors (`@shared/keys`, Connectors → Keys): DeepL and Microsoft Translator. Each
// key is a secret of the service's id (encrypted like every other); its optional endpoint is `settings.serviceKeys`.
// Saving tests the key with one small request to that service — only ever to the service the key is for.
import { deeplBase, SERVICE_KEYS, type ServiceKeyId, type ServiceKeyStatus } from '@shared/keys'
import { handle } from '../ipc'
import { getSecret, getSettings, setSecret, updateSettings } from '../settings'

export function serviceKey(id: ServiceKeyId): string | undefined {
  return getSecret(id)?.trim() || undefined
}

export function serviceBaseUrl(id: ServiceKeyId): string | undefined {
  return getSettings().serviceKeys?.[id]?.baseUrl?.trim() || undefined
}

function status(): ServiceKeyStatus[] {
  return SERVICE_KEYS.map((d) => ({ id: d.id, hasKey: !!serviceKey(d.id), ...(serviceBaseUrl(d.id) ? { baseUrl: serviceBaseUrl(d.id) } : {}) }))
}

async function test(id: ServiceKeyId, key: string): Promise<{ ok: boolean; message: string }> {
  const signal = AbortSignal.timeout(12_000)
  try {
    if (id === 'deepl') {
      const r = await fetch(`${deeplBase(key, serviceBaseUrl('deepl'))}/usage`, { headers: { Authorization: `DeepL-Auth-Key ${key}` }, signal })
      if (r.status === 403) return { ok: false, message: 'DeepL didn’t accept this key (free keys end in :fx).' }
      if (!r.ok) return { ok: false, message: `DeepL answered ${r.status} — saved anyway; check the key or the endpoint.` }
      const u = (await r.json().catch(() => ({}))) as { character_count?: number; character_limit?: number }
      return { ok: true, message: u.character_limit ? `Connected — ${(u.character_count ?? 0).toLocaleString()} of ${u.character_limit.toLocaleString()} characters used this month.` : 'Connected.' }
    }
    const base = (serviceBaseUrl('microsoft-translator') ?? 'https://api.cognitive.microsofttranslator.com').replace(/\/+$/, '')
    const r = await fetch(`${base}/translate?api-version=3.0&to=de`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ Text: 'Hello' }]),
      signal
    })
    if (r.status === 401) return { ok: false, message: 'Microsoft didn’t accept this key. A Translator resource must be global (regional ones need a region VoiceStudio can’t send).' }
    if (!r.ok) return { ok: false, message: `Microsoft answered ${r.status} — saved anyway; check the key or the endpoint.` }
    return { ok: true, message: 'Connected.' }
  } catch (err) {
    return { ok: false, message: `Saved, but the test didn’t get through (${err instanceof Error ? err.message : String(err)}).` }
  }
}

export function registerKeys(): void {
  handle('keys:status', () => status())
  handle('keys:set', async (id, key, baseUrl) => {
    if (!SERVICE_KEYS.some((d) => d.id === id)) throw new Error(`Unknown key ${String(id)}`)
    if (baseUrl !== undefined) updateSettings({ serviceKeys: { [id]: { baseUrl: (baseUrl ?? '').trim() } } })
    if (key === null) {
      setSecret(id, null)
      return { ok: true, message: 'Removed.' }
    }
    const k = key.trim()
    if (!k) return { ok: true, message: 'Saved.' }
    setSecret(id, k)
    return test(id, k)
  })
}
