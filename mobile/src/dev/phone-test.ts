// On-device test hook — only in APKs built with VITE_PHONE_TEST=1 (never in releases). Runs the app's own picker,
// upload preparation (names, extensions, HEIC → JPEG) and saves against an isolated test PC given by address and
// dev token, so a real phone can be tested end to end without touching its stored pairing or the PC it's paired with.
// Driven over the WebView's DevTools socket (CDP `Runtime.evaluate`, `userGesture: true` for `pick`).
import { Capacitor, registerPlugin } from '@capacitor/core'
import { pickPhoneFiles, prepareUpload } from '../bridge/files'
import type { MindState } from '@shared/mind/types'
import { phoneTextModel } from '../device/llm'
import { dreamLine, dreamOnce, mindTestParts } from '../mind'
import { StitchLend } from '../lend/native'

interface TestPc {
  base: string
  token: string
}

const StitchMedia = registerPlugin<{ saveToDevice(o: { url: string; name: string; mime?: string }): Promise<{ uri: string; name: string; folder: string }> }>('StitchMedia')

/**
 * One RPC to the test PC over the phone link's protocol: auth with the dev token, one call (none for `ch` '' — then
 * it answers the `ready` message's media key), close.
 */
function rpc(pc: TestPc, ch: string, args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${pc.base.replace(/^http/i, 'ws')}/api/ws`)
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error(`${ch}: timed out`))
    }, 60_000)
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token: pc.token, device: { appVersion: 'phone-test' } }))
    ws.onerror = () => reject(new Error(`${ch}: can't reach ${pc.base}`))
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as { t: string; id?: number; ok?: boolean; v?: unknown; e?: string; mediaKey?: string }
      if (msg.t === 'ready' && !ch) {
        clearTimeout(timer)
        ws.close()
        resolve(msg.mediaKey ?? '')
      } else if (msg.t === 'ready') ws.send(JSON.stringify({ t: 'call', id: 1, ch, a: args }))
      if (msg.t === 'res' && msg.id === 1) {
        clearTimeout(timer)
        ws.close()
        if (msg.ok) resolve(msg.v)
        else reject(new Error(msg.e ?? `${ch} failed`))
      }
      if (msg.t === 'denied' || msg.t === 'error') {
        clearTimeout(timer)
        ws.close()
        reject(new Error(`${ch}: ${JSON.stringify(msg)}`))
      }
    }
  })
}

async function head(blob: Blob): Promise<string> {
  const b = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

export function installPhoneTest(): void {
  const state: { files: File[]; picking: boolean; error?: string } = { files: [], picking: false }
  const api = {
    native: Capacitor.isNativePlatform(),
    state,
    /** Opens the phone's chooser (call with a user gesture); results land in `state.files`. */
    pick(accept: string[] = ['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif'], multi = true): string {
      state.picking = true
      state.error = undefined
      pickPhoneFiles({ multi, filters: [{ name: 'Pictures', extensions: accept }] })
        .then((f) => (state.files = f))
        .catch((e) => (state.error = String(e)))
        .finally(() => (state.picking = false))
      return 'picking'
    },
    /** What the chooser handed over, and what the app would send for each. */
    async describe(): Promise<unknown[]> {
      return Promise.all(
        state.files.map(async (f) => {
          try {
            const p = await prepareUpload(f)
            return { picked: { name: f.name, type: f.type, size: f.size, head: await head(f) }, sends: { name: p.name, type: p.blob.type, size: p.blob.size, head: await head(p.blob) } }
          } catch (e) {
            return { picked: { name: f.name, type: f.type, size: f.size }, error: String(e instanceof Error ? e.message : e) }
          }
        })
      )
    },
    /** Upload every picked file to the test PC the way the app does, then import them (`importFiles` sends just the paths). */
    async uploadAndImport(base: string, token: string): Promise<unknown> {
      const pc = { base, token }
      const paths: string[] = []
      for (const f of state.files) {
        const { blob, name } = await prepareUpload(f)
        const res = await fetch(`${base}/api/upload?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-stitch-token': token }, body: blob })
        const data = (await res.json()) as { path?: string; error?: string }
        if (!res.ok || !data.path) throw new Error(data.error ?? `upload ${res.status}`)
        paths.push(data.path)
      }
      const assets = (await rpc(pc, 'assets:import', [paths])) as { id: string; name: string; kind: string; path: string; width?: number; height?: number }[]
      return assets.map((a) => ({ id: a.id, name: a.name, kind: a.kind, w: a.width, h: a.height, path: a.path }))
    },
    rpc: (base: string, token: string, ch: string, args: unknown[]) => rpc({ base, token }, ch, args),
    /** Stitch's mind on the phone (`mind/index.ts`), against a test PC. */
    mind: {
      ...mindTestParts,
      model: () => phoneTextModel(),
      /** The test PC's mind copied here, a dream with the phone's model, and the dream merged back — what a reconnect does. */
      async dream(base: string, token: string, force = true): Promise<unknown> {
        const model = phoneTextModel()
        if (!model) return { error: 'no phone model' }
        const snap = (await rpc({ base, token }, 'mind:snapshot', [])) as MindState | null
        if (!snap) return { error: 'the test PC has no mind (or phone dreams are off there)' }
        const t0 = Date.now()
        const { dream } = await dreamOnce(snap, model, force)
        if (!dream) return { error: 'no dream came back', ms: Date.now() - t0 }
        const merged = await rpc({ base, token }, 'mind:merge', [{ dreams: [dream] }])
        return { ms: Date.now() - t0, dream: dream.reading.dream, line: dreamLine(dream.reading.dream), merged }
      }
    },
    /**
     * Lending this phone to a test PC (`lend/`): its lending token over the test PC's dev pairing, then the native
     * service pinned to `base` (e.g. http://127.0.0.1:47901 behind `adb reverse`). `off()` switches it off again.
     */
    lend: {
      async on(base: string, token: string): Promise<unknown> {
        const r = (await rpc({ base, token }, 'pool:phoneJoin', [{ renew: true }])) as { id: string; token?: string; pcName: string }
        return StitchLend.configure({ enabled: true, urls: [base], token: r.token, id: r.id, pcName: r.pcName })
      },
      off: () => StitchLend.configure({ enabled: false }),
      status: () => StitchLend.status()
    },
    /** A test PC's file onto the phone with the native save Download uses (its media URL, like `mediaUrl`). */
    async saveFromPc(base: string, token: string, path: string, name: string, mime?: string): Promise<unknown> {
      const key = (await rpc({ base, token }, '', [])) as string
      const local = encodeURI(path.replace(/\\/g, '/').replace(/^\/+/, '')).replace(/#/g, '%23').replace(/\?/g, '%3F')
      return StitchMedia.saveToDevice({ url: `${base}/api/f/${key}/${local}`, name, mime })
    }
  }
  ;(window as unknown as { __phoneTest: typeof api }).__phoneTest = api
}
