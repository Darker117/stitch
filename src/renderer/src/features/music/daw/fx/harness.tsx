// Dev-only scene runner for screenshots of the DAW's plug-in modules (rack, browser, Create plugin, clip
// editors, Studio Agent, Learn). Not imported by the app. Each call of `step()` sets up the next scene:
//   STITCH_DEBUG_JS="import('/src/features/music/daw/fx/harness.tsx').then(m => m.step())" STITCH_ROUTES=".,.,…"
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import type { DawPlugin, MidiNote, Song } from '@shared/music'
import { invoke } from '@/lib/api'
import { encodeWav } from '@/components/audio'
import { TooltipProvider } from '@/components/ui/overlay'
import { db } from '@/stores/db'
import { useDaw } from '../store'
import { setUi } from '../ui'
import { newDawProject } from '../open'
import { useAgent, type AgentMsg } from '../agent/run'
import { CreatePluginDialog } from './CreatePlugin'
import { checkDesign, savePlugin } from './plugins'
import { instruments } from './registry'

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const state = ((window as unknown as { __fxHarness?: { step: number; project?: string; tracks: Record<string, string>; root?: Root } }).__fxHarness ??= { step: 0, tracks: {} })

function drumPattern(bars: number): MidiNote[] {
  const n: MidiNote[] = []
  for (let b = 0; b < bars; b++) {
    const o = b * 4
    for (const s of [0, 1.5, 2.5]) n.push({ pitch: 36, startBeats: o + s, lengthBeats: 0.25, velocity: 0.95 })
    for (const s of [1, 3]) n.push({ pitch: 38, startBeats: o + s, lengthBeats: 0.25, velocity: 0.85 })
    for (let h = 0; h < 8; h++) n.push({ pitch: h === 7 ? 46 : 42, startBeats: o + h * 0.5, lengthBeats: 0.25, velocity: h % 2 ? 0.55 : 0.8 })
    if (b % 2) n.push({ pitch: 39, startBeats: o + 3.75, lengthBeats: 0.25, velocity: 0.6 })
  }
  return n
}

const CHORDS = [
  [57, 60, 64],
  [53, 57, 60],
  [48, 52, 55],
  [55, 59, 62]
]

function chordNotes(): MidiNote[] {
  return CHORDS.flatMap((c, b) => c.map((pitch, k) => ({ pitch, startBeats: b * 4 + k * 0.02, lengthBeats: 3.8, velocity: 0.7 - k * 0.08 })))
}

function bassNotes(): MidiNote[] {
  return CHORDS.flatMap((c, b) => Array.from({ length: 8 }, (_, i) => ({ pitch: c[0] - 24 + (i === 6 ? 7 : 0), startBeats: b * 4 + i * 0.5, lengthBeats: 0.4, velocity: i % 2 ? 0.6 : 0.9 })))
}

/** A 4-bar groove rendered with the DAW's own instruments (so screenshots have real audio). */
async function demoAsset(): Promise<string> {
  const bpm = 100
  const q = 60 / bpm
  const sr = 44100
  const secs = 16 * q + 1
  const ctx = new OfflineAudioContext(2, Math.ceil(secs * sr), sr)
  const parts: [string, MidiNote[]][] = [
    ['drums', drumPattern(4)],
    ['piano', chordNotes()],
    ['bass', bassNotes()]
  ]
  for (const [type, notes] of parts) {
    const inst = await instruments.create(ctx, { type, params: instruments.defaults(type) })
    inst.output.connect(ctx.destination)
    for (const n of notes) {
      inst.noteOn(n.pitch, n.velocity, n.startBeats * q)
      inst.noteOff(n.pitch, (n.startBeats + n.lengthBeats) * q)
    }
  }
  const buf = await ctx.startRendering()
  const mono = new Float32Array(buf.length)
  const l = buf.getChannelData(0)
  const r = buf.getChannelData(1)
  for (let i = 0; i < mono.length; i++) mono[i] = Math.max(-1, Math.min(1, (l[i] + r[i]) * 0.6))
  const asset = await invoke('assets:saveBytes', encodeWav(mono, sr), 'audio', 'wav', { name: 'Hazel Sunset (demo)' })
  const now = Date.now()
  const song: Song = { id: `demo-${asset.id}`, kind: 'upload', title: 'Hazel Sunset', style: 'lofi house', status: 'done', assetId: asset.id, duration: buf.duration, bpm, createdAt: now, updatedAt: now }
  await db.put('songs', song)
  return asset.id
}

async function setup(): Promise<string> {
  // Phone-width checks in a desktop window: take the desktop sidebar out (the phone app has its own shell).
  if (window.innerWidth < 600) {
    const side = document.querySelector('[title="Collapse sidebar"]')?.closest<HTMLElement>('[style*="width"]')
    if (side) side.style.display = 'none'
  }
  const assetId = await demoAsset()
  const id = await newDawProject('Hazel Sunset')
  state.project = id
  location.hash = `#/studio/music/project/${id}`
  for (let i = 0; i < 50 && useDaw.getState().project?.id !== id; i++) await wait(100)
  const s = useDaw.getState()
  s.update((d) => {
    d.bpm = 120
  })
  const song = s.addTrack({ kind: 'audio', name: 'Hazel Sunset', color: '#a28e79' })
  await s.addClip(song, { assetId, start: 0, name: 'Hazel Sunset' })
  const drums = s.addTrack({ kind: 'midi', name: 'Drums', color: '#e05690', instrument: { type: 'drums', params: instruments.defaults('drums') } })
  await s.addClip(drums, { notes: drumPattern(4), start: 0, name: 'Beat' })
  const keys = s.addTrack({ kind: 'midi', name: 'Keys', color: '#5b7cf0', instrument: { type: 'piano', params: { ...instruments.defaults('piano'), model: 'electric' } } })
  await s.addClip(keys, { notes: chordNotes(), start: 0, name: 'Chords' })
  const bass = s.addTrack({ kind: 'midi', name: 'Bass', color: '#43b673', instrument: { type: 'bass', params: instruments.defaults('bass') } })
  await s.addClip(bass, { notes: bassNotes(), start: 0, name: 'Bass line' })
  state.tracks = { song, drums, keys, bass }
  s.addEffect(song, 'eq', { b1on: true, b1freq: 60, b3gain: -4, b3freq: 350, b3q: 1.4, b4gain: 3.5, b4freq: 2800, b5gain: 2 })
  s.addEffect(song, 'compressor', { threshold: -26, ratio: 5, knee: 8, attack: 6, release: 120, makeup: 4 })
  s.addEffect(song, 'delay', { mode: 'tempo', division: '1/8d', feedback: 45, mix: 28, pingpong: true })
  s.addEffect(song, 'distortion', { drive: 45, shape: 'asym', tilt: 20, mix: 60 })
  s.addEffect(song, 'reverb', { size: 70, mix: 22 })
  s.addEffect(song, 'convolution', { ir: 'plate', mix: 20 })
  s.addEffect(drums, 'gate', { threshold: -35 })
  s.addEffect(keys, 'chorus', {})
  s.addEffect(keys, 'filter', { cutoff: 1400, lfoDepth: 40, lfoRate: 0.5 })
  s.addEffect('master', 'limiter', { gain: 3 })
  s.select({ trackId: song, clipIds: [] })
  s.setPanel('plugins')
  setUi({ agentOpen: false, bottomH: 300 })
  await wait(1500)
  s.play(0)
  return `setup ${id}`
}

function click(text: string, selector = 'button'): boolean {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find((b) => b.textContent?.trim().includes(text))
  el?.click()
  return !!el
}

function unmount(): void {
  state.root?.unmount()
  state.root = undefined
  document.getElementById('fx-harness')?.remove()
}

function mount(node: React.ReactNode): void {
  unmount()
  const div = document.createElement('div')
  div.id = 'fx-harness'
  document.body.appendChild(div)
  state.root = createRoot(div)
  state.root.render(
    <MemoryRouter>
      <TooltipProvider>{node}</TooltipProvider>
    </MemoryRouter>
  )
}

const DUB = {
  name: 'Dub Echo',
  description: 'Dark repeating echo with a slow wobble.',
  nodes: [
    { id: 'dry', type: 'gain', settings: { gain: 1 } },
    { id: 'echo', type: 'delay', settings: { delayTime: 0.375 } },
    { id: 'dark', type: 'biquad', settings: { type: 'lowpass', frequency: 2200, Q: -3 } },
    { id: 'fb', type: 'gain', settings: { gain: 0.6 } },
    { id: 'wet', type: 'gain', settings: { gain: 0.5 } },
    { id: 'lfo', type: 'oscillator', settings: { type: 'sine', frequency: 0.3 } },
    { id: 'depth', type: 'gain', settings: { gain: 0.002 } }
  ],
  edges: [
    { from: 'in', to: 'dry' },
    { from: 'dry', to: 'out' },
    { from: 'in', to: 'echo' },
    { from: 'echo', to: 'dark' },
    { from: 'dark', to: 'fb' },
    { from: 'fb', to: 'echo' },
    { from: 'dark', to: 'wet' },
    { from: 'wet', to: 'out' },
    { from: 'lfo', to: 'depth' },
    { from: 'depth', to: 'echo', param: 'delayTime' }
  ],
  params: [
    { key: 'time', label: 'Time', min: 50, max: 1000, default: 375, unit: 'ms', targets: [{ node: 'echo', setting: 'delayTime', min: 0.05, max: 1 }] },
    { key: 'repeats', label: 'Repeats', min: 0, max: 100, default: 60, unit: '%', targets: [{ node: 'fb', setting: 'gain', min: 0, max: 0.9 }] },
    { key: 'darkness', label: 'Tone', min: 0, max: 100, default: 40, unit: '%', targets: [{ node: 'dark', setting: 'frequency', min: 600, max: 8000, curve: 'log' }] },
    { key: 'mix', label: 'Mix', min: 0, max: 100, default: 50, unit: '%', targets: [{ node: 'wet', setting: 'gain', min: 0, max: 1 }] }
  ]
}

function agentConversation(): AgentMsg[] {
  const t = Date.now()
  return [
    { id: 'u1', role: 'user', content: 'Add a warm reverb to this track', context: ['track 1 "Hazel Sunset" (id x, selected)'], createdAt: t },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      calls: [{ id: 'c1', name: 'add_effect', args: { track: 'selected', type: 'reverb', params: { size: 72, damping: 70, mix: 24 } }, status: 'done', summary: 'Added Reverb to Hazel Sunset' }],
      createdAt: t
    },
    { id: 't1', role: 'tool', callId: 'c1', content: '{"ok":true}', createdAt: t },
    { id: 'a2', role: 'assistant', content: 'Added a **warm reverb** (size 72 %, damping 70 %, mix 24 %) to Hazel Sunset — dark enough to sit behind the vocal.', createdAt: t },
    { id: 'u2', role: 'user', content: 'Generate an 8-bar drum loop and drop it here', context: ['track 1 "Hazel Sunset"'], createdAt: t },
    {
      id: 'a3',
      role: 'assistant',
      content: '',
      calls: [
        { id: 'c2', name: 'add_track', args: { name: 'Drum loop' }, status: 'done', summary: 'Added the track “Drum loop”' },
        { id: 'c3', name: 'generate_audio', args: { prompt: 'dusty lofi house drums, swung hats', kind: 'loop', bars: 8 }, status: 'running', status_text: 'Rendering in ComfyUI · 5/8' }
      ],
      createdAt: t
    }
  ]
}

const SCENES: (() => Promise<string>)[] = [
  setup,
  async () => {
    await wait(1200)
    return 'rack: Hazel Sunset effects, playing'
  },
  async () => {
    const el = document.querySelector<HTMLElement>('[data-learn="plugins"]')
    el?.scrollTo({ left: 900 })
    await wait(900)
    return 'rack scrolled'
  },
  async () => {
    useDaw.getState().select({ trackId: state.tracks.drums, clipIds: [] })
    await wait(1200)
    return 'rack: drums (instrument + gate)'
  },
  async () => {
    useDaw.getState().select({ trackId: state.tracks.keys, clipIds: [] })
    await wait(1200)
    return 'rack: keys'
  },
  async () => {
    useDaw.getState().select({ trackId: state.tracks.song, clipIds: [] })
    setUi({ pluginBrowser: true })
    await wait(1400)
    return 'plugin browser'
  },
  async () => {
    click('Learn', '[role="dialog"] button')
    await wait(900)
    return 'browser learn popover'
  },
  async () => {
    setUi({ pluginBrowser: false })
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    const checked = checkDesign(DUB)
    const p: DawPlugin = await savePlugin(checked.design, { prompt: 'Dub echo with dark, wobbly repeats' })
    await wait(300)
    mount(<CreatePluginDialog open target={state.tracks.song} edit={p} onClose={() => unmount()} />)
    await wait(1400)
    return 'create plugin (edit)'
  },
  async () => {
    unmount()
    mount(<CreatePluginDialog open target={state.tracks.song} onClose={() => unmount()} />)
    await wait(1200)
    return 'create plugin (new)'
  },
  async () => {
    unmount()
    const s = useDaw.getState()
    const clip = s.project!.tracks.find((t) => t.id === state.tracks.keys)!.clips[0]
    s.select({ trackId: state.tracks.keys, clipIds: [clip.id] })
    s.setPanel('editor')
    await wait(1400)
    return 'piano roll (keys)'
  },
  async () => {
    const s = useDaw.getState()
    const clip = s.project!.tracks.find((t) => t.id === state.tracks.drums)!.clips[0]
    s.select({ trackId: state.tracks.drums, clipIds: [clip.id] })
    await wait(1400)
    return 'piano roll (drums)'
  },
  async () => {
    const s = useDaw.getState()
    const clip = s.project!.tracks.find((t) => t.id === state.tracks.song)!.clips[0]
    s.updateClip(clip.id, { fadeIn: 1.2, fadeOut: 2, gain: 1.3, warp: { on: true, sourceBpm: 100, rate: 1.2 }, duration: clip.duration / 1.2 })
    s.select({ trackId: state.tracks.song, clipIds: [clip.id] })
    await wait(1600)
    return 'audio clip editor'
  },
  async () => {
    // Keep pitch: the switch renders a time-stretched copy through music:edit.
    const sw = [...document.querySelectorAll<HTMLElement>('[role="switch"]')].find((el) => el.closest('div')?.parentElement?.textContent?.includes('Keep pitch'))
    sw?.click()
    const clipId = useDaw.getState().project!.tracks.find((t) => t.id === state.tracks.song)!.clips[0].id
    let warp
    for (let i = 0; i < 80; i++) {
      warp = useDaw.getState().project!.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)?.warp
      if (warp?.stretchedAssetId) break
      await wait(250)
    }
    const src = useDaw.getState().project!.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId)!
    const a = src.assetId ? db.get('assets', src.assetId) ?? (await invoke('db:get', 'assets', src.assetId)) : null
    const b = warp?.stretchedAssetId ? db.get('assets', warp.stretchedAssetId) ?? (await invoke('db:get', 'assets', warp.stretchedAssetId)) : null
    await wait(600)
    return `keep pitch: clicked ${!!sw}; warp ${JSON.stringify(warp)}; source ${(a as { duration?: number } | null)?.duration?.toFixed(3)} s → stretched ${(b as { duration?: number } | null)?.duration?.toFixed(3)} s (expected ÷1.2)`
  },
  async () => {
    const s = useDaw.getState()
    s.setPanel(null)
    s.select({ trackId: state.tracks.song, clipIds: [] })
    useAgent.setState((st) => ({ convos: { ...st.convos, [state.project!]: [] } }))
    setUi({ agentOpen: true, agentDocked: false })
    await wait(1400)
    return 'agent floating'
  },
  async () => {
    useAgent.setState((st) => ({ convos: { ...st.convos, [state.project!]: agentConversation() } }))
    setUi({ agentOpen: true, agentDocked: true })
    await wait(1400)
    return 'agent docked'
  },
  async () => {
    setUi({ agentDocked: false })
    await wait(1000)
    return 'agent floating with latest'
  },
  async () => {
    setUi({ agentOpen: false })
    useDaw.getState().setPanel('plugins')
    await wait(500)
    const el = document.querySelector('[data-learn="automation"]')
    el?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
    await wait(900)
    return 'learn hover card'
  }
]

export async function step(): Promise<string> {
  const i = state.step++
  const scene = SCENES[i]
  if (!scene) return 'done'
  try {
    return `${i}: ${await scene()}`
  } catch (err) {
    return `${i}: failed ${err instanceof Error ? err.stack : String(err)}`
  }
}
