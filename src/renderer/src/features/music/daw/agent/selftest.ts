// Dev-only: drive the Studio Agent and the plugin designer against a real text model and check what they
// did to the project. Needs a project open (fx/harness.tsx step 0 makes one). Run in the app:
//   STITCH_DEBUG_JS="import('/src/features/music/daw/agent/selftest.ts').then(m => m.runAgentSelfTest('gemma-4-e4b'))"
import type { LlmConnector } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import type { LlmChoice } from '@/lib/llm'
import { useDaw } from '../store'
import { checkDesign, createPlugin, designPlugin } from '../fx/plugins'
import { clearConvo, isRunning, sendToAgent, useAgent } from './run'
import { useGen } from '@/stores/gen'

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function pickLlm(match: string): Promise<{ llm: LlmChoice; kind: string } | undefined> {
  await loadCollection('connectors')
  for (const c of db.all('connectors')) {
    if (c.category !== 'llm' || !c.enabled) continue
    const lc = c as LlmConnector
    const m = lc.models?.find((x) => x.id.toLowerCase().includes(match.toLowerCase()))
    if (m) return { llm: { connectorId: lc.id, model: m.id }, kind: lc.kind }
  }
  return undefined
}

async function ask(projectId: string, text: string, pick: { llm: LlmChoice; kind: string }): Promise<{ ms: number; calls: string[]; reply: string }> {
  clearConvo(projectId)
  const sel = useDaw.getState().selection.trackId
  const t = useDaw.getState().project?.tracks.find((x) => x.id === sel)
  const t0 = performance.now()
  const run = sendToAgent(projectId, text, t ? [`track "${t.name}" (id ${t.id}, selected)`] : [], pick.llm, pick.kind)
  await run
  for (let i = 0; i < 600 && isRunning(projectId); i++) await wait(100)
  const msgs = useAgent.getState().convos[projectId] ?? []
  const calls = msgs.flatMap((m) => m.calls ?? []).map((c) => `${c.name}(${JSON.stringify(c.args).slice(0, 120)}) → ${c.status}: ${c.summary ?? ''}`)
  const reply = [...msgs].reverse().find((m) => m.role === 'assistant' && m.content)?.content ?? ''
  return { ms: Math.round(performance.now() - t0), calls, reply: reply.slice(0, 300) }
}

const T = ((window as unknown as { __agentTest?: { i: number; pick?: { llm: LlmChoice; kind: string } } }).__agentTest ??= { i: 0 })

/** One case per call (so results print as they finish and a long run can't swallow them all). */
export async function agentStep(match = 'gemma-4-e4b'): Promise<string> {
  const i = T.i++
  try {
    if (i === 0) {
      const h = await import('../fx/harness')
      return `setup: ${await h.step()}`
    }
    T.pick ??= await pickLlm(match)
    const pick = T.pick
    if (!pick) return `No model matching ${match}`
    const s = useDaw.getState()
    const p = s.project
    if (!p) return 'No project open'
    const song = p.tracks.find((t) => t.name === 'Hazel Sunset')!
    const keys = p.tracks.find((t) => t.name === 'Keys')!
    switch (i) {
      case 1: {
        s.select({ trackId: song.id, clipIds: [] })
        const before = song.effects.length
        const r = await ask(p.id, 'Add a warm reverb to this track', pick)
        const now = useDaw.getState().project!.tracks.find((t) => t.id === song.id)!
        const added = now.effects.slice(before)
        return JSON.stringify({ case: 'warm reverb', model: pick.llm.model, ...r, pass: added.some((e) => e.type === 'reverb' || e.type === 'convolution'), added: added.map((e) => `${e.type} ${JSON.stringify(e.params).slice(0, 90)}`) })
      }
      case 2: {
        const r = await ask(p.id, 'Set the tempo to 96 BPM and loop bars 1 to 4', pick)
        const pj = useDaw.getState().project!
        const len = pj.loop ? pj.loop.end - pj.loop.start : 0
        return JSON.stringify({ case: 'tempo + loop', ...r, pass: pj.bpm === 96 && !!pj.loop?.on && [7.5, 10].some((v) => Math.abs(len - v) < 0.2), bpm: pj.bpm, loop: pj.loop })
      }
      case 3: {
        s.select({ trackId: keys.id, clipIds: [] })
        const before = keys.effects.length
        const r = await ask(p.id, 'Put a gritty delay on the Keys track', pick)
        const now = useDaw.getState().project!.tracks.find((t) => t.id === keys.id)!
        const added = now.effects.slice(before).map((e) => e.type)
        return JSON.stringify({ case: 'gritty delay', ...r, pass: added.includes('delay'), added })
      }
      case 4: {
        const before = useDaw.getState().project!.tracks.length
        const r = await ask(p.id, 'Add a MIDI drum track called Hats and write one bar of closed hi-hats on every eighth note', pick)
        const pj = useDaw.getState().project!
        const hats = pj.tracks.slice(before).find((t) => t.kind === 'midi')
        const notes = hats?.clips.flatMap((c) => c.notes ?? []) ?? []
        return JSON.stringify({ case: 'midi hats', ...r, pass: !!hats && hats.instrument?.type === 'drums' && notes.filter((n) => [42, 44, 46].includes(n.pitch)).length >= 8, track: hats?.name, instrument: hats?.instrument?.type, notes: notes.map((n) => `${n.pitch}@${n.startBeats}`).join(' ') })
      }
      case 5: {
        if (useGen.getState().comfy.some((c) => c.online)) return 'generate: skipped (a ComfyUI is online)'
        const r = await ask(p.id, 'Generate an 8-bar drum loop and drop it here', pick)
        return JSON.stringify({ case: 'generate (ComfyUI offline: must fail gracefully)', ...r })
      }
      case 6:
      case 7:
      case 8: {
        const prompt = ['Lo-fi radio voice: narrow band, a little grit, slight wobble', 'Dub echo with dark, wobbly repeats', 'Shimmering wide chorus for pads'][i - 6]
        const t0 = performance.now()
        const d = await designPlugin({ prompt, llm: pick.llm })
        const ms = Math.round(performance.now() - t0)
        const ctx = new OfflineAudioContext(2, 48000, 48000)
        const inst = await createPlugin(ctx, { id: 'x', type: 'plugin:test-ai', on: true, params: {} }, { id: 'test-ai', ...d.design, createdAt: 0, updatedAt: 0 })
        const b = ctx.createBuffer(1, 48000, 48000)
        const ch = b.getChannelData(0)
        for (let k = 0; k < ch.length; k++) ch[k] = 0.3 * Math.sin((2 * Math.PI * 440 * k) / 48000) + 0.1 * (Math.random() * 2 - 1)
        const src = ctx.createBufferSource()
        src.buffer = b
        src.connect(inst.input)
        inst.output.connect(ctx.destination)
        src.start()
        const out = (await ctx.startRendering()).getChannelData(0)
        let sum = 0
        let peak = 0
        for (let k = 0; k < out.length; k++) {
          sum += out[k] * out[k]
          peak = Math.max(peak, Math.abs(out[k]))
        }
        const rms = Math.sqrt(sum / out.length)
        return JSON.stringify({
          case: `plugin designer: ${prompt}`,
          ms,
          name: d.design.name,
          description: d.design.description,
          nodes: d.design.graph.nodes.map((n) => `${n.id}:${n.type}`).join(', '),
          edges: d.design.graph.edges.length,
          knobs: d.design.params.map((k) => `${k.label} ${k.min}–${k.max}${k.unit ?? ''}`),
          errors: d.errors,
          notes: d.notes.slice(0, 6),
          code: d.design.graph.nodes.filter((n) => n.type === 'dsp').map((n) => String(n.settings.process).slice(0, 200)),
          soundCheck: d.test,
          rendered: { rmsDb: Math.round(20 * Math.log10(rms + 1e-9) * 10) / 10, peak: Math.round(peak * 1000) / 1000 },
          pass: checkDesign(d.design).errors.length === 0 && rms > 0.001 && peak <= 1.0001
        })
      }
      default:
        return 'done'
    }
  } catch (err) {
    return `case ${i} threw: ${err instanceof Error ? err.stack : String(err)}`
  }
}
