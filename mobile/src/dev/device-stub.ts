// Dev only: a stand-in for the native StitchDevice plugin so the web build can play a phone (see flags.ts).
// Its "text model" writes canned story passages / JSON / tool calls, its "image model" paints a labelled
// placeholder still, its SearXNG returns canned results tagged with the query, and downloads just tick
// along. It proves the plumbing (routing, offline copy, sync), not model quality.
import { WebPlugin } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import type { WebPage, WebSearchRequest, WebSearchResult } from '@shared/ipc'
import type {
  DeviceInfo,
  DeviceFile,
  ImageGenerateOptions,
  ImageResult,
  ModelStatus,
  PhoneWebStatus,
  SpeakOptions,
  SpeakResult,
  StitchDevicePlugin,
  SystemVoice,
  TextGenerateOptions,
  TextSpeakOptions
} from '@mobile/device/plugin'
import { writeBytes } from '@mobile/offline/fsio'

const READY_KEY = 'stitch.stub.ready'
const DEFAULT_READY = ['qwen3.5-2b-gguf', 'aam-anylora-animemix-lcm']

function readySet(): Set<string> {
  try {
    const v = localStorage.getItem(READY_KEY)
    return new Set(v ? (JSON.parse(v) as string[]) : DEFAULT_READY)
  } catch {
    return new Set(DEFAULT_READY)
  }
}

function saveReady(s: Set<string>): void {
  try {
    localStorage.setItem(READY_KEY, JSON.stringify([...s]))
  } catch {
    /* private mode */
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

const PASSAGES = [
  'Rain needles the lantern-lit street as you press on, boots splashing through the gutters. The old sign above the Gilded Stag creaks on its chain. Mira steps out of the shadows and pulls back her hood. "You\'re late," she says quietly. "The ferryman won\'t wait twice."',
  'The tavern falls quiet when the door swings shut behind you. Candle smoke curls under the low beams, and a fiddler lets his bow hang. Mira slides a folded map across the table. "Three bridges, one guard each," she whispers. "Tell me you can count to three."',
  'Fog rolls off the river in thick grey sheets. Somewhere below, oars knock against wood. You follow the sound down the slick stone steps to the water. "Passage costs a secret," the ferryman rasps, holding out a lantern. "Yours, not hers."'
]
let turn = 0

function composerReply(system: string, last: string): string {
  const research = /WEB RESULTS for "([^"]+)"/.exec(last)
  if (research) {
    const first = /\n1\. ([^—\n]+)/.exec(last)?.[1]?.trim() ?? research[1]
    return JSON.stringify({
      reply: `I looked up “${research[1]}” — ${first} had what we need. I folded the real details into the world.`,
      updates: { plotEssentials: `Grounded in real history: ${research[1]}. The player moves through lantern-lit streets where every tavern keeps a ledger of secrets.` },
      suggestions: ['Add a rival smuggler', 'Write the opening']
    })
  }
  if (/"search"/.test(system) && /\b(search|look (?:[\w-]+ )?up|research|find out)\b/i.test(last)) {
    const q = last.replace(/\b(please|can you|could you|search( for| the web| online| about)?|look (?:[\w-]+ )?up|research|find out( about)?)\b/gi, ' ').replace(/\s+/g, ' ').trim()
    return JSON.stringify({ reply: 'Let me look that up.', updates: {}, search: q || last })
  }
  return JSON.stringify({
    reply: 'Love it — I sketched a title and a pitch. Who is the player in this story?',
    updates: { title: 'The Lantern Ledger', description: 'A smuggler’s city of fog and debts, where every tavern keeps a ledger of secrets.', tags: ['mystery', 'fantasy'] },
    suggestions: ['A retired smuggler', 'A new city guard']
  })
}

function reply(o: TextGenerateOptions): string {
  const sys = o.system ?? ''
  const last = o.messages[o.messages.length - 1]?.content ?? ''
  if (/Scenario Composer/.test(sys)) return composerReply(sys, last)
  if (/You can use tools/.test(sys) && !/\(tool result\)/.test(last) && /\b(search|look up|find)\b/i.test(last)) {
    return `<tool_call>{"name": "web_search", "arguments": {"query": ${JSON.stringify(last.slice(0, 80))}}}</tool_call>`
  }
  if (/\(tool result\)/.test(last)) return 'Here is what I found on the web (via this phone’s own search): the first result looks most useful.'
  if (/single JSON object|JSON object only|ONE JSON object/i.test(sys)) return '{}'
  if (/Danbooru tags/i.test(sys)) return '1girl, hooded cloak, brown hair, lantern, rain, night, city street'
  return PASSAGES[turn++ % PASSAGES.length]
}

/** A labelled placeholder still (gradient + the prompt), as PNG bytes. */
async function paint(prompt: string, width: number, height: number, seed: number): Promise<Uint8Array> {
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  const g = c.getContext('2d')!
  const hue = seed % 360
  const bg = g.createLinearGradient(0, 0, width, height)
  bg.addColorStop(0, `hsl(${hue} 45% 18%)`)
  bg.addColorStop(0.6, `hsl(${(hue + 40) % 360} 55% 38%)`)
  bg.addColorStop(1, `hsl(${(hue + 80) % 360} 70% 62%)`)
  g.fillStyle = bg
  g.fillRect(0, 0, width, height)
  g.globalAlpha = 0.18
  for (let i = 0; i < 24; i++) {
    g.fillStyle = i % 2 ? '#fff' : `hsl(${(hue + 120) % 360} 80% 70%)`
    g.beginPath()
    g.arc(((seed * (i + 3)) % width) + 10, ((seed * (i + 7)) % height) + 10, 12 + ((seed + i * 31) % 90), 0, Math.PI * 2)
    g.fill()
  }
  g.globalAlpha = 1
  g.fillStyle = 'rgba(0,0,0,0.45)'
  g.fillRect(0, height - 118, width, 118)
  g.fillStyle = '#fff'
  g.font = '600 15px system-ui, sans-serif'
  g.fillText('Painted on this phone (web stub)', 16, height - 92)
  g.font = '13px system-ui, sans-serif'
  const words = prompt.split(/\s+/)
  let line = ''
  let y = height - 70
  for (const w of words) {
    if (g.measureText(`${line} ${w}`).width > width - 32) {
      g.fillText(line, 16, y)
      line = w
      y += 17
      if (y > height - 10) break
    } else line = line ? `${line} ${w}` : w
  }
  if (y <= height - 10) g.fillText(line, 16, y)
  const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'))
  return new Uint8Array(await blob.arrayBuffer())
}

/** A short tone as a 16-bit PCM WAV. */
function tone(seconds: number): Uint8Array {
  const rate = 16000
  const n = Math.round(rate * seconds)
  const buf = new ArrayBuffer(44 + n * 2)
  const v = new DataView(buf)
  const str = (o: number, s: string): void => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)))
  str(0, 'RIFF')
  v.setUint32(4, 36 + n * 2, true)
  str(8, 'WAVEfmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((i / rate) * 2 * Math.PI * 330) * 3000 * Math.min(1, (n - i) / 800)), true)
  return new Uint8Array(buf)
}

class DeviceStub extends WebPlugin implements StitchDevicePlugin {
  private aborted = new Set<string>()
  private web: PhoneWebStatus = { where: 'phone', state: 'stopped', version: '2026.9.25+stub' }

  async info(): Promise<DeviceInfo> {
    const cpu = [{ id: 'cpu' as const, available: true, note: 'Web stub' }]
    const off = [
      { id: 'npu' as const, available: false, note: 'Not on this phone' },
      { id: 'gpu' as const, available: false, note: 'Not measured faster' }
    ]
    return {
      manufacturer: 'Google',
      model: 'Pixel 8a (web stub)',
      soc: 'GS201',
      socName: 'Tensor G3',
      androidVersion: '16',
      sdk: 36,
      abi: 'arm64-v8a',
      ramBytes: 8 * 1024 ** 3,
      freeStorageBytes: 64 * 1024 ** 3,
      qualcomm: false,
      backends: { text: [...off, ...cpu], image: [...off, ...cpu], voice: cpu },
      runtimes: { gguf: [...off, ...cpu], 'sd-cpp': [...off, ...cpu], litertlm: cpu, 'sd-onnx': cpu, 'tts-onnx': cpu }
    }
  }

  async download(opts: { id: string; files: DeviceFile[] }): Promise<void> {
    const total = opts.files.reduce((n, f) => n + (f.size ?? 0), 0) || 1
    this.aborted.delete(opts.id)
    for (let i = 1; i <= 8; i++) {
      if (this.aborted.has(opts.id)) {
        this.notifyListeners('download', { id: opts.id, state: 'canceled', receivedBytes: 0, totalBytes: total })
        throw Object.assign(new Error('Canceled'), { code: 'CANCELED' })
      }
      await sleep(250)
      this.notifyListeners('download', { id: opts.id, state: 'downloading', receivedBytes: Math.round((total * i) / 8), totalBytes: total, file: opts.files[0]?.path })
    }
    const s = readySet()
    s.add(opts.id)
    saveReady(s)
    this.notifyListeners('download', { id: opts.id, state: 'done', receivedBytes: total, totalBytes: total })
  }

  async cancelDownload(opts: { id: string }): Promise<void> {
    this.aborted.add(opts.id)
  }

  async importFiles(): Promise<{ files: { path: string; name: string; size: number }[] }> {
    throw Object.assign(new Error('Canceled'), { code: 'CANCELED' })
  }

  async status(opts: { ids: string[] }): Promise<{ models: ModelStatus[] }> {
    const ready = readySet()
    return { models: opts.ids.map((id) => ({ id, ready: ready.has(id), sizeBytes: ready.has(id) ? 1024 : 0, dir: `/stub/models/${id}`, downloading: false })) }
  }

  async deleteModel(opts: { id: string }): Promise<void> {
    const s = readySet()
    s.delete(opts.id)
    saveReady(s)
  }

  async textGenerate(o: TextGenerateOptions): Promise<{ text: string; stopReason: string; backend: 'cpu'; tokensPerSecond?: number }> {
    this.aborted.delete(o.requestId)
    const text = reply(o)
    // JSON and tool calls in one go; prose word by word like a small model.
    const pieces = /^[{<]/.test(text) ? [text] : text.match(/\S+\s*/g) ?? [text]
    let out = ''
    for (const p of pieces) {
      if (this.aborted.has(o.requestId)) return { text: out, stopReason: 'aborted', backend: 'cpu' }
      await sleep(pieces.length > 1 ? 35 : 400)
      out += p
      this.notifyListeners('text', { requestId: o.requestId, delta: p })
    }
    return { text: out, stopReason: 'stop', backend: 'cpu', tokensPerSecond: 28 }
  }

  async textAbort(opts: { requestId: string }): Promise<void> {
    this.aborted.add(opts.requestId)
  }

  async imageGenerate(o: ImageGenerateOptions): Promise<ImageResult> {
    this.aborted.delete(o.jobId)
    const t0 = Date.now()
    this.notifyListeners('image', { jobId: o.jobId, step: 0, steps: o.steps, phase: 'loading' })
    for (let i = 1; i <= o.steps; i++) {
      await sleep(350)
      if (this.aborted.has(o.jobId)) throw new Error('Canceled')
      this.notifyListeners('image', { jobId: o.jobId, step: i, steps: o.steps, phase: 'denoising' })
    }
    const seed = o.seed >= 0 ? o.seed : Math.floor(Math.random() * 2 ** 31)
    const bytes = await paint(o.prompt, o.width, o.height, seed)
    const path = await writeBytes(`stub/out/${o.jobId}.png`, bytes)
    return { path, width: o.width, height: o.height, seed, backend: 'cpu', seconds: (Date.now() - t0) / 1000 }
  }

  async imageCancel(opts: { jobId: string }): Promise<void> {
    this.aborted.add(opts.jobId)
  }

  async speak(o: SpeakOptions): Promise<SpeakResult> {
    const duration = Math.min(6, 0.6 + o.text.split(/\s+/).length * 0.12)
    const path = await writeBytes(`stub/out/${Date.now().toString(36)}.wav`, tone(duration))
    return { path, sampleRate: 16000, duration, backend: 'cpu' }
  }

  async r1Keys(_o: { on: boolean }): Promise<void> {}

  /** A speaking text model: the same tone, streamed in 100 ms chunks when asked. */
  async textSpeak(o: TextSpeakOptions): Promise<SpeakResult & { stop: string }> {
    this.aborted.delete(o.requestId)
    const duration = Math.min(6, 0.6 + o.text.split(/\s+/).length * 0.12)
    const wav = tone(duration)
    if (o.stream) {
      const pcm = wav.subarray(44)
      for (let i = 0; i < pcm.length; i += 3200) {
        if (this.aborted.has(o.requestId)) return { path: '', sampleRate: 16000, duration: 0, backend: 'cpu', stop: 'abort' }
        await sleep(60)
        let s = ''
        for (const b of pcm.subarray(i, i + 3200)) s += String.fromCharCode(b)
        this.notifyListeners('speech', { requestId: o.requestId, pcm: btoa(s), rate: 16000 })
      }
    }
    const path = await writeBytes(`stub/out/${Date.now().toString(36)}.wav`, wav)
    return { path, sampleRate: 16000, duration, backend: 'cpu', stop: 'eog' }
  }

  async systemVoices(): Promise<{ voices: SystemVoice[] }> {
    return { voices: [{ id: 'en-us-x-stub', name: 'Stub voice', language: 'en-US' }] }
  }

  async webStatus(): Promise<PhoneWebStatus> {
    return this.web
  }

  async webStart(): Promise<PhoneWebStatus> {
    this.web = { ...this.web, state: 'running', engines: 3, loadMs: 800 }
    this.notifyListeners('webStatus', this.web)
    return this.web
  }

  async webStop(): Promise<PhoneWebStatus> {
    this.web = { ...this.web, state: 'stopped' }
    return this.web
  }

  async webSearch(opts: { req: WebSearchRequest }): Promise<Omit<WebSearchResult, 'where'>> {
    if (this.web.state !== 'running') await this.webStart()
    await sleep(300)
    const q = opts.req.query
    const slug = encodeURIComponent(q.replace(/\s+/g, '_'))
    return {
      query: q,
      results: [
        { title: `${q} — Wikipedia`, url: `https://en.wikipedia.org/wiki/${slug}`, snippet: `Encyclopedia entry about ${q} (canned result from the phone's SearXNG web stub).`, engines: ['wikipedia'] },
        { title: `A traveller's guide to ${q}`, url: `https://example.org/guides/${slug}`, snippet: `Streets, taverns and ferries of ${q}.`, engines: ['duckduckgo'] }
      ],
      answers: [],
      suggestions: [],
      tookMs: 300
    }
  }

  async webPage(opts: { url: string; maxChars?: number }): Promise<Omit<WebPage, 'where'>> {
    await sleep(200)
    return { url: opts.url, title: decodeURIComponent(opts.url.split('/').pop() ?? opts.url).replace(/_/g, ' '), text: `Stub page text for ${opts.url}: ferries ran at dawn; taverns kept ledgers of debts and whispered secrets.`, truncated: false }
  }

  async unload(): Promise<void> {}

  async deleteFile(opts: { path: string }): Promise<void> {
    await Filesystem.deleteFile({ path: opts.path.replace(/^\/DATA\//, ''), directory: Directory.Data }).catch(() => undefined)
  }

  // A cool phone; localStorage stitch.stub.heat = "warm" | "hot" pretends otherwise.
  async thermal(): Promise<{ status: number; headroom?: number; powerSave?: boolean }> {
    const h = localStorage.getItem("stitch.stub.heat")
    return { status: h === "hot" ? 2 : h === "warm" ? 1 : 0, headroom: h === "hot" ? 1 : h === "warm" ? 0.8 : 0.4 }
  }

  async frameRate(): Promise<void> {}

  async insets(): Promise<{ top: number; bottom: number; left: number; right: number; ime: number }> {
    return { top: 0, bottom: 0, left: 0, right: 0, ime: 0 }
  }
}

let instance: DeviceStub | null = null

/** One stub for the whole page (listeners and events must meet on the same object). */
export function createDeviceStub(): StitchDevicePlugin {
  if (!instance) console.info('[dev] StitchDevice web stub active (fake phone models)')
  instance ??= new DeviceStub()
  return instance as unknown as StitchDevicePlugin
}
