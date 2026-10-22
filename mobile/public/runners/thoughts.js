// Stitch's mind on the phone, while the app isn't running (Capacitor Background Runner: about every 15 minutes on
// Android, whenever iOS allows). It asks the PC for the thoughts it shared since the last one this phone showed —
// GET <endpoint>/api/mind/thoughts?since= with the phone's device token, over the same addresses the app uses (Wi-Fi,
// Tailscale, the PC's own) — and shows each as a notification. The app hands it the addresses, the token and what it
// has already shown ('config' / 'seen'); nothing else leaves the phone. Plain JS: no DOM, no app code in here.

const kv = (k) => {
  try {
    const r = CapacitorKV.get(k)
    return r && typeof r.value === 'string' ? r.value : ''
  } catch (_) {
    return ''
  }
}

addEventListener('config', (resolve, reject, args) => {
  try {
    if (args && Array.isArray(args.endpoints)) CapacitorKV.set('endpoints', JSON.stringify(args.endpoints.slice(0, 6)))
    if (args && typeof args.token === 'string') CapacitorKV.set('token', args.token)
    if (args && typeof args.enabled === 'boolean') CapacitorKV.set('enabled', args.enabled ? '1' : '0')
    if (args && typeof args.lastAt === 'number' && args.lastAt > Number(kv('lastAt') || '0')) CapacitorKV.set('lastAt', String(args.lastAt))
    resolve()
  } catch (err) {
    reject(err)
  }
})

addEventListener('seen', (resolve, reject, args) => {
  try {
    if (args && typeof args.lastAt === 'number' && args.lastAt > Number(kv('lastAt') || '0')) CapacitorKV.set('lastAt', String(args.lastAt))
    resolve()
  } catch (err) {
    reject(err)
  }
})

// A request that takes too long gives up — and the timer is cleared either way (a pending one kept every run going).
const within = (p, ms) => {
  let timer
  const late = new Promise((_, no) => (timer = setTimeout(() => no(new Error('timeout')), ms)))
  return Promise.race([p, late]).then(
    (v) => (clearTimeout(timer), v),
    (e) => {
      clearTimeout(timer)
      throw e
    }
  )
}

addEventListener('checkThoughts', async (resolve, reject) => {
  try {
    if (kv('enabled') !== '1') return resolve()
    const token = kv('token')
    let endpoints = []
    try {
      endpoints = JSON.parse(kv('endpoints') || '[]')
    } catch (_) {
      endpoints = []
    }
    if (!token || !endpoints.length) return resolve()
    const since = Number(kv('lastAt') || '0')
    for (const base of endpoints) {
      try {
        const res = await within(fetch(`${base}/api/mind/thoughts?since=${since}`, { method: 'GET', headers: { 'x-stitch-token': token } }), 8000)
        if (!res.ok) continue
        const body = await res.json()
        const fresh = (body.thoughts || []).filter((t) => t && t.at > since).slice(-3)
        if (fresh.length) {
          CapacitorNotifications.schedule(
            fresh.map((t) => ({
              id: t.at % 2000000000,
              title: 'Stitch',
              body: t.text,
              extra: { chatId: t.chatId || '' },
              // (Android) Stitch's status-bar icon; the action id makes a tap reach the app (`mind/index.ts`)
              smallIcon: 'ic_stat_stitch',
              actionTypeId: 'mind-thought',
              autoCancel: true
            }))
          )
          CapacitorKV.set('lastAt', String(Math.max(...fresh.map((t) => t.at))))
        }
        break
      } catch (_) {
        // the next address
      }
    }
    resolve()
  } catch (err) {
    reject(err)
  }
})
