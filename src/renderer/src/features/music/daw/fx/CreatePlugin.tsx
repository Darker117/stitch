// "Create a plugin": say what the sound should do — the text model builds it from scratch (its own DSP code where
// nothing built-in fits, `fx/plugins.ts`), or starts from one of the effects / your plugins and changes it — then
// checks and listens to it. You hear it at once: a test loop (drums, synth, bass, voice, guitar — `test-sounds.ts`)
// or the track you're adding it to, with Original / With plugin, a live scope and its knobs. Change it in plain words
// (or with a tap: subtler, darker, wider…), step back through versions, save it to My plugins (and onto the track).
// Editing a saved plugin updates every track that uses it.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { nanoid } from 'nanoid'
import { AlertTriangle, Check, ChevronDown, Code2, Pause, Play, Plus, RotateCcw, Sparkles, Undo2, Wand2, X } from 'lucide-react'
import type { DawPlugin } from '@shared/music'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, springSoft } from '@/lib/motion'
import { toast } from '@/stores/toast'
import { useCollection } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Dialog, Menu, MenuItem, MenuLabel, MenuSeparator, Tooltip } from '@/components/ui/overlay'
import { Segmented } from '@/components/ui/controls'
import { LiquidGroup } from '@/components/ui/liquid'
import { Loader } from '@/components/ui/loader'
import { ModelPicker } from '@/components/model-picker'
import type { FxTarget } from '../contract'
import { dawEngine } from '../engine'
import { useDaw } from '../store'
import { useDawLlm } from '../agent/llm'
import { defaultsOf, num } from './dsp'
import { designPlugin, dropDraft, pluginDef, savePlugin, setDraft, startDesign, type Checked, type DesignProgress, type PluginDesign, type PluginStart } from './plugins'
import { BUILTIN_FX } from './registry'
import { Audition } from './audition'
import { TEST_SOUNDS, type TestSound } from './test-sounds'
import { Knob } from './ui'
import { PluginGraph } from './visuals'

/** Ideas that need building from scratch (none of them is a stock effect). */
const IDEAS = ['Tape that wobbles and warbles', 'Glitchy stutter on the beat', 'Robot voice', 'Shimmer reverb that rises an octave', 'Old vinyl: crackle, wow and dust', 'Wavefolder that makes basses growl', 'Pumping, like a sidechain', '8-bit video-game crunch']
/** Ideas once you start from an existing effect or plugin. */
const START_IDEAS = ['Duck it whenever the beat hits', 'Make it pump in time with the song', 'Add a shimmer an octave up', 'Darker and smaller', 'Make it stutter on the off-beats', 'Wider, with slow movement']
/** Quick changes for the "Change it" row. */
const CHANGES = ['Subtler', 'More extreme', 'Darker', 'Brighter', 'Wider', 'Sync it to the tempo', 'Add a mix knob']

type Source = TestSound | 'track'

interface Version {
  design: PluginDesign
  values: Record<string, number>
  /** What made it ("First take", the change asked for, "Saved"). */
  label: string
  test?: Checked['test']
}

/** Rebuild every instance of a plugin in the open project (its design changed). */
export function rebuildPlugin(pluginId: string): void {
  const p = useDaw.getState().project
  if (!p) return
  const owners: { id: FxTarget; effects: { id: string; type: string }[] }[] = [{ id: 'master', effects: p.master.effects }, ...p.tracks.map((t) => ({ id: t.id as FxTarget, effects: t.effects }))]
  for (const o of owners)
    for (const e of o.effects)
      if (e.type === `plugin:${pluginId}`) {
        try {
          dawEngine().effect(o.id, e.id)?.set('_rev', Date.now())
        } catch {
          /* engine not ready */
        }
      }
}

function designOf(p: DawPlugin): PluginDesign {
  return { name: p.name, description: p.description, graph: p.graph, params: p.params }
}

const defaultsFor = (d: PluginDesign, id: string): Record<string, number> => defaultsOf(pluginDef({ ...d, id }).params) as Record<string, number>

function startLabel(start: PluginStart, plugins: DawPlugin[]): string {
  if (start.kind === 'plugin') return plugins.find((p) => p.id === start.id)?.name ?? 'your plugin'
  return BUILTIN_FX.find((e) => e.def.id === start.type)?.def.name ?? start.type
}

// ─── Pieces ──────────────────────────────────────────────────────────────────

const STEPS: { phase: DesignProgress['phase']; label: string; detail: string }[] = [
  { phase: 'writing', label: 'Designing the sound', detail: 'Working out the signal path and writing its code' },
  { phase: 'fixing', label: 'Checking the design', detail: 'Fixing anything that wouldn’t build' },
  { phase: 'testing', label: 'Listening to it', detail: 'Playing test sounds through it: level, silence, runaway feedback' }
]

function BuildSteps({ busy }: { busy: DesignProgress }): React.JSX.Element {
  const at = STEPS.findIndex((s) => s.phase === busy.phase)
  return (
    <motion.ol initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.25, ease }} className="glass hairline flex flex-col gap-1 rounded-2xl p-3">
      {STEPS.map((s, i) => {
        const done = i < at
        const now = i === at
        return (
          <li key={s.phase} className={cn('flex items-center gap-3 rounded-xl px-2.5 py-2 transition-colors', now && 'bg-white/[0.04]')}>
            <span className={cn('grid size-7 shrink-0 place-items-center rounded-full', done ? 'clay-accent bg-grad text-white' : now ? 'clay' : 'milled')}>
              {done ? <Check className="size-3.5" /> : now ? <Loader className="size-4" /> : <span className="size-1.5 rounded-full bg-fg-3/60" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className={cn('block text-[12.5px] font-semibold', now ? 'text-fg' : done ? 'text-fg-2' : 'text-fg-3')}>
                {s.label}
                {now && busy.phase === 'fixing' && busy.attempt > 1 ? ` (try ${busy.attempt} of 3)` : ''}
              </span>
              {now && <span className="block text-[11.5px] text-fg-3">{s.detail}</span>}
            </span>
            {now && busy.phase === 'writing' && busy.chars > 0 && <span className="shrink-0 font-mono text-[10.5px] text-fg-3 tabular-nums">{busy.chars} chars</span>}
          </li>
        )
      })}
    </motion.ol>
  )
}

/** The plugin's output as a live line in the accent (drawn while the loop plays). */
function Scope({ audition, playing }: { audition: Audition | null; playing: boolean }): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const cv = ref.current
    const a = audition?.analyser
    if (!cv || !a) return
    const g = cv.getContext('2d')
    if (!g) return
    const data = new Float32Array(a.fftSize)
    const color = getComputedStyle(cv).getPropertyValue('--accent').trim() || '#e97b5b'
    let raf = 0
    // Scaled to the recent peak (falling slowly), so quiet passages still show their shape.
    let scale = 0.25
    const draw = (): void => {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const w = cv.clientWidth
      const h = cv.clientHeight
      if (cv.width !== Math.round(w * dpr)) cv.width = Math.round(w * dpr)
      if (cv.height !== Math.round(h * dpr)) cv.height = Math.round(h * dpr)
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.clearRect(0, 0, w, h)
      a.getFloatTimeDomainData(data)
      let peak = 0
      for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]))
      scale = Math.max(0.08, peak > scale ? peak : scale * 0.98)
      g.lineWidth = 1.5
      g.strokeStyle = color
      g.shadowColor = color
      g.shadowBlur = 6
      g.beginPath()
      for (let i = 0; i < data.length; i++) {
        const x = (i / (data.length - 1)) * w
        const y = h / 2 - Math.max(-1, Math.min(1, data[i] / scale)) * (h / 2 - 3)
        if (i) g.lineTo(x, y)
        else g.moveTo(x, y)
      }
      g.stroke()
      if (playing) raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [audition, playing])
  return <canvas ref={ref} aria-hidden className="milled block h-10 w-full rounded-xl" />
}

/** What listening to it found: healthy, or what's off. */
function TestNote({ test }: { test: Checked['test'] }): React.JSX.Element | null {
  if (!test) return null
  if (test.ok)
    return (
      <span className="flex items-center gap-1.5 text-[11.5px] text-fg-3">
        <Check className="size-3.5 text-success" />
        Tested · peaks at {test.peakDb.toFixed(1)} dB
      </span>
    )
  return (
    <span className="flex items-center gap-1.5 text-[11.5px] text-warning" title={test.problems.join('\n')}>
      <AlertTriangle className="size-3.5" />
      {test.problems[0] ?? 'Something sounded off'}
    </span>
  )
}

// ─── The dialog ──────────────────────────────────────────────────────────────

export function CreatePluginDialog({ open, onClose, target, edit, initialPrompt }: { open: boolean; onClose: (saved?: boolean) => void; target: FxTarget | undefined; edit?: DawPlugin; initialPrompt?: string }): React.JSX.Element {
  const project = useDaw((s) => s.project)
  const playingDaw = useDaw((s) => s.transport.playing)
  const plugins = useCollection('dawPlugins')
  const targetTrack = target && target !== 'master' ? project?.tracks.find((t) => t.id === target) : undefined
  const targetName = target === 'master' ? 'Main' : targetTrack?.name
  // The track (or the whole mix for Main) can be heard only when it has something on it.
  const trackSound = target === 'master' ? !!project?.tracks.some((t) => t.clips.length) : !!targetTrack?.clips.length
  const [llm, setLlm] = useDawLlm()
  const draftId = useRef(edit?.id ?? nanoid(10))
  const [prompt, setPrompt] = useState(edit?.prompt ?? initialPrompt ?? '')
  const [start, setStart] = useState<PluginStart | null>(null)
  const [versions, setVersions] = useState<Version[]>(() => (edit ? [{ design: designOf(edit), values: defaultsFor(designOf(edit), edit.id), label: 'Saved' }] : []))
  const [at, setAt] = useState(edit ? 0 : -1)
  const cur = at >= 0 ? versions[at] : undefined
  const [busy, setBusy] = useState<DesignProgress | null>(null)
  const [problems, setProblems] = useState<{ errors: string[]; notes: string[] }>({ errors: [], notes: [] })
  const [refine, setRefine] = useState('')
  const [source, setSource] = useState<Source>(edit && trackSound ? 'track' : 'drums')
  const [playing, setPlaying] = useState(false)
  const [ab, setAb] = useState<'plugin' | 'original'>('plugin')
  const [inside, setInside] = useState(false)
  const [audition, setAudition] = useState<Audition | null>(null)
  const preview = useRef<{ effectId: string } | null>(null)
  const abort = useRef<AbortController | null>(null)
  const saved = useRef(false)

  const specs = useMemo(() => (cur ? pluginDef({ ...cur.design, id: draftId.current }).params : []), [cur])
  const codeNodes = useMemo(() => (cur?.design.graph.nodes ?? []).filter((n) => typeof n.settings.process === 'string' || typeof n.settings.code === 'string'), [cur])

  // The test-loop player lives as long as the dialog.
  useEffect(() => {
    const a = new Audition()
    setAudition(a)
    if (import.meta.env.DEV || import.meta.env.MODE === 'development') (window as unknown as Record<string, unknown>).__pluginAudition = a
    return () => a.dispose()
  }, [])

  const asPlugin = (v: Version): DawPlugin => {
    const now = Date.now()
    return { id: draftId.current, ...v.design, prompt, createdAt: edit?.createdAt ?? now, updatedAt: now }
  }

  /** The effect on the target track that plays this draft (a preview, or the saved plugin being edited). */
  const trackEffect = (): string | undefined => {
    if (preview.current) return preview.current.effectId
    const fx = target === 'master' ? project?.master.effects : targetTrack?.effects
    return fx?.find((e) => e.type === `plugin:${draftId.current}`)?.id
  }

  /** Make what you hear match `v`: the draft, the test-loop instance and (listening on the track) its effect. */
  const hear = (v: Version, via: Source = source): void => {
    setDraft(asPlugin(v))
    void audition?.mount(asPlugin(v), v.values)
    if (via === 'track' && target) {
      const existing = trackEffect()
      if (existing) {
        useDaw.getState().setEffect(target, existing, { params: v.values })
        rebuildPlugin(draftId.current)
      } else {
        preview.current = { effectId: useDaw.getState().addEffect(target, `plugin:${draftId.current}`, v.values) }
        useDaw.getState().setPanel('plugins')
      }
    } else rebuildPlugin(draftId.current)
  }

  /** Take an unsaved preview off the track. */
  const unpreview = (): void => {
    if (preview.current && target) useDaw.getState().removeEffect(target, preview.current.effectId)
    preview.current = null
  }

  const play = (on: boolean): void => {
    if (source === 'track') {
      if (on) useDaw.getState().play()
      else useDaw.getState().pause()
      return
    }
    if (!audition) return
    if (on) void audition.play(source)
    else audition.stop()
    setPlaying(on)
  }
  const isPlaying = source === 'track' ? playingDaw : playing

  const pickSource = (s: Source): void => {
    if (s === source) return
    const was = isPlaying
    if (source === 'track') {
      if (playingDaw) useDaw.getState().pause()
      if (!edit) unpreview()
    } else if (playing) {
      audition?.stop()
      setPlaying(false)
    }
    setSource(s)
    if (cur) hear(cur, s)
    if (s !== 'track') {
      audition?.setSound(s)
      if (was && audition) {
        void audition.play(s)
        setPlaying(true)
      }
    } else if (was) useDaw.getState().play()
  }

  const setAB = (v: 'plugin' | 'original'): void => {
    setAb(v)
    audition?.setBypass(v === 'original')
    const eff = trackEffect()
    if (target && eff) useDaw.getState().setEffect(target, eff, { on: v === 'plugin' })
  }

  const generate = async (instruction: string, base?: PluginDesign): Promise<void> => {
    if (!llm) {
      toast.error('No text model', 'Add one in Connectors, then pick it here.')
      return
    }
    if (!instruction.trim()) return
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setBusy({ phase: 'writing', attempt: 1, chars: 0 })
    try {
      const r = await designPlugin({ prompt: instruction.trim(), llm, base, start: base ? undefined : (start ?? undefined), onProgress: setBusy, signal: ctl.signal })
      if (ctl.signal.aborted) return
      setProblems({ errors: r.errors, notes: r.notes })
      if (!r.design.graph.nodes.length || r.errors.some((e) => e.startsWith('No audio path'))) {
        toast.error('That one didn’t come out', 'The model’s design had no path from input to output. Try again, say it differently, or pick another model.')
        return
      }
      const v: Version = { design: r.design, values: defaultsFor(r.design, draftId.current), label: base ? instruction.trim() : 'First take', test: r.test }
      const next = [...versions.slice(0, at + 1), v]
      setVersions(next)
      setAt(next.length - 1)
      setRefine('')
      hear(v)
      // The first take plays straight away: you asked for a sound, here it is.
      if (!base && !isPlaying) play(true)
    } catch (err) {
      if (!ctl.signal.aborted) toast.error('Couldn’t make the plugin', errorText(err))
    } finally {
      if (abort.current === ctl) setBusy(null)
    }
  }

  const goTo = (i: number): void => {
    const v = versions[i]
    if (!v) return
    setAt(i)
    hear(v)
  }

  const setKnob = (key: string, value: number): void => {
    if (!cur) return
    const v = { ...cur, values: { ...cur.values, [key]: value } }
    setVersions((list) => list.map((x, i) => (i === at ? v : x)))
    audition?.set(key, value)
    const eff = trackEffect()
    if (target && eff) useDaw.getState().setEffectParam(target, eff, key, value)
  }

  const setName = (patch: Partial<Pick<PluginDesign, 'name' | 'description'>>): void => {
    if (!cur) return
    setVersions((list) => list.map((x, i) => (i === at ? { ...x, design: { ...x.design, ...patch } } : x)))
  }

  /** Stop everything this dialog started and forget the draft. */
  const discard = (): void => {
    audition?.stop()
    unpreview()
    dropDraft(draftId.current)
    if (edit) rebuildPlugin(draftId.current)
  }
  const discardRef = useRef(discard)
  discardRef.current = discard

  // Leaving the page mid-design: stop the model and don't leave a preview behind.
  useEffect(
    () => () => {
      abort.current?.abort()
      if (!saved.current) discardRef.current()
    },
    []
  )

  const close = (didSave: boolean): void => {
    abort.current?.abort()
    if (!didSave && !saved.current) discard()
    else audition?.stop()
    onClose(didSave)
  }

  const save = async (): Promise<void> => {
    if (!cur) return
    const final: PluginDesign = { ...cur.design, name: cur.design.name.trim() || 'My plugin' }
    // The knob positions you settled on become its defaults.
    const params = final.params.map((p) => ({ ...p, default: cur.values[p.key] ?? p.default }))
    try {
      await savePlugin({ ...final, params }, { id: draftId.current, prompt: prompt || edit?.prompt })
      saved.current = true
      // Heard on a test loop: it still goes onto the track it was made for.
      if (!edit && target && !trackEffect()) useDaw.getState().addEffect(target, `plugin:${draftId.current}`, cur.values)
      const eff = trackEffect()
      if (target && eff && ab === 'original') useDaw.getState().setEffect(target, eff, { on: true })
      rebuildPlugin(draftId.current)
      toast.success(edit ? `Updated “${final.name}”` : `Saved “${final.name}”`, !edit && targetName ? `It’s on ${targetName} and in My plugins.` : 'It’s in My plugins.')
      close(true)
    } catch (err) {
      toast.error('Couldn’t save the plugin', errorText(err))
    }
  }

  const startMenu = (
    <Menu
      align="start"
      className="max-h-[min(440px,60vh)] w-[280px] overflow-y-auto"
      trigger={
        <button type="button" className={cn('clay-btn flex h-8 items-center gap-1.5 rounded-full pr-2.5 pl-3 text-[12px] font-medium', start ? 'glow-accent text-fg' : 'text-fg-2')}>
          {start ? `Based on ${startLabel(start, plugins)}` : 'From scratch'}
          <ChevronDown className="size-3.5 opacity-70" />
        </button>
      }
    >
      <MenuItem icon={<Sparkles />} description="Built for what you describe" onSelect={() => setStart(null)} right={!start ? <Check className="size-3.5 text-accent" /> : undefined}>
        From scratch
      </MenuItem>
      <MenuSeparator />
      <MenuLabel>Start from an effect</MenuLabel>
      {BUILTIN_FX.map((e) => (
        <MenuItem key={e.def.id} onSelect={() => setStart({ kind: 'effect', type: e.def.id })} right={start?.kind === 'effect' && start.type === e.def.id ? <Check className="size-3.5 text-accent" /> : undefined}>
          {e.def.name}
        </MenuItem>
      ))}
      {plugins.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>Start from your plugin</MenuLabel>
          {plugins
            .filter((p) => p.id !== draftId.current)
            .map((p) => (
              <MenuItem key={p.id} onSelect={() => setStart({ kind: 'plugin', id: p.id })} right={start?.kind === 'plugin' && start.id === p.id ? <Check className="size-3.5 text-accent" /> : undefined}>
                {p.name}
              </MenuItem>
            ))}
        </>
      )}
    </Menu>
  )

  const sources: { value: Source; label: string }[] = [...(target ? [{ value: 'track' as Source, label: target === 'master' ? 'The mix' : (targetName ?? 'Track') }] : []), ...TEST_SOUNDS.map((s) => ({ value: s.id as Source, label: s.label }))]

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && close(false)}
      width={720}
      title={
        <span className="flex items-center gap-2">
          <Sparkles className="glow-accent size-4" />
          {edit ? 'Edit plugin' : 'Create a plugin'}
        </span>
      }
      description={cur ? 'Play it, turn its knobs, change it in your own words — then save.' : 'Say what it should do to the sound. Stitch builds it from scratch, writes its code, tests it and gives it knobs.'}
      footer={
        <>
          <div className="mr-auto flex min-w-0 items-center gap-2">
            <ModelPicker value={llm} onChange={setLlm} variant="ghost" />
          </div>
          <Button variant="ghost" onClick={() => close(false)}>
            {cur && !edit ? 'Discard' : 'Cancel'}
          </Button>
          <Button variant="primary" disabled={!cur || !!busy} onClick={() => void save()}>
            {edit ? 'Save changes' : target ? `Save and add to ${targetName}` : 'Save plugin'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-3.5">
        {/* 1 · Describe */}
        {!cur && (
          <div className="flex flex-col gap-3">
            <Textarea
              autoFocus
              minRows={3}
              maxRows={8}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={start ? `What should change? E.g. “like ${startLabel(start, plugins)}, but it ducks whenever the beat hits”` : 'A warm tape echo that gets darker and wobblier with every repeat…'}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !busy) {
                  e.preventDefault()
                  void generate(prompt)
                }
              }}
            />
            <div className="flex flex-wrap items-center gap-2">
              {startMenu}
              {start && (
                <button type="button" aria-label="Start from scratch" onClick={() => setStart(null)} className="clay-ghost grid size-7 place-items-center rounded-full text-fg-3 hover:text-fg">
                  <X className="size-3.5" />
                </button>
              )}
              <div className="flex-1" />
              <Button variant="primary" icon={<Sparkles className="size-3.5" />} loading={!!busy} disabled={!prompt.trim()} onClick={() => void generate(prompt)}>
                Create
              </Button>
            </div>
            <AnimatePresence initial={false}>
              {!busy && (
                <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2, ease }} className="flex flex-col gap-1.5">
                  <span className="label-caps">Try one</span>
                  <div className="flex flex-wrap gap-1.5">
                    {(start ? START_IDEAS : IDEAS).map((i) => (
                      <button key={i} type="button" onClick={() => setPrompt(i)} className="clay-btn h-7 rounded-full px-3 text-[11.5px] text-fg-2 hover:text-fg">
                        {i}
                      </button>
                    ))}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {/* 2 · Building */}
        <AnimatePresence mode="wait">{busy && !cur && <BuildSteps key="steps" busy={busy} />}</AnimatePresence>

        {/* 3 · The plugin */}
        {cur && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={springSoft} className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5">
              <input
                value={cur.design.name}
                onChange={(e) => setName({ name: e.target.value.slice(0, 40) })}
                aria-label="Plugin name"
                className="bg-transparent text-[18px] font-semibold tracking-tight outline-none placeholder:text-fg-3"
                placeholder="Name it"
              />
              <input
                value={cur.design.description}
                onChange={(e) => setName({ description: e.target.value.slice(0, 220) })}
                aria-label="What it does"
                className="bg-transparent text-[12.5px] text-fg-2 outline-none placeholder:text-fg-3"
                placeholder="What it does"
              />
            </div>

            {/* The face: its knobs, and how it's built underneath. */}
            <div className={cn('glass hairline relative flex flex-col gap-3 rounded-2xl p-4 transition-opacity', busy && 'opacity-60')}>
              {specs.length ? (
                <div className="flex flex-wrap justify-center gap-x-6 gap-y-3 py-1">
                  {specs.map((s) => (
                    <Knob key={s.key} spec={s} value={num(cur.values[s.key], num(s.default, 0))} onChange={(v) => setKnob(s.key, v)} size={52} />
                  ))}
                </div>
              ) : (
                <div className="py-2 text-center text-[12px] text-fg-3">No knobs yet — ask for some below (“give it a mix knob”).</div>
              )}
              {/* Hearing it. */}
              <div className="flex flex-wrap items-center gap-2">
                <Tooltip content={isPlaying ? 'Stop' : source === 'track' ? `Play ${targetName}` : 'Play the test sound'}>
                  <button type="button" aria-label={isPlaying ? 'Stop' : 'Play'} onClick={() => play(!isPlaying)} className="clay-accent grid size-9 shrink-0 place-items-center rounded-full bg-grad text-white">
                    {isPlaying ? <Pause className="size-4 fill-current" /> : <Play className="ml-0.5 size-4 fill-current" />}
                  </button>
                </Tooltip>
                <LiquidGroup active={source} surface="bg-white/[0.1]" rim="stroke-line-strong" className="milled flex flex-wrap items-center gap-0.5 rounded-full p-0.5">
                  {sources.map((s) => (
                    <button key={s.value} type="button" role="tab" aria-selected={source === s.value} data-liquid={s.value} disabled={s.value === 'track' && !trackSound} title={s.value === 'track' && !trackSound ? 'Nothing on this track to play yet' : undefined} onClick={() => pickSource(s.value)} className={cn('relative h-7 max-w-[120px] truncate rounded-full px-2.5 text-[11.5px] font-medium transition-colors disabled:opacity-40', source === s.value ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}>
                      {s.label}
                    </button>
                  ))}
                </LiquidGroup>
                <Segmented size="sm" value={ab} onChange={setAB} items={[{ value: 'original', label: 'Original' }, { value: 'plugin', label: 'With plugin' }]} />
              </div>
              {source !== 'track' && <Scope audition={audition} playing={playing} />}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <TestNote test={cur.test} />
                {(problems.errors.length > 0 || problems.notes.length > 0) && (
                  <Tooltip content={<span className="block max-w-[320px] whitespace-pre-line">{[...problems.errors, ...problems.notes].slice(0, 12).join('\n')}</span>}>
                    <span className="text-[11.5px] text-fg-3 underline decoration-dotted underline-offset-2">
                      {problems.errors.length ? `${problems.errors.length} part${problems.errors.length === 1 ? '' : 's'} left out` : 'Checked and bounded'}
                    </span>
                  </Tooltip>
                )}
                <div className="flex-1" />
                <button type="button" onClick={() => setInside((v) => !v)} className="flex items-center gap-1 text-[11.5px] text-fg-3 hover:text-fg">
                  <Code2 className="size-3.5" /> How it’s built
                  <ChevronDown className={cn('size-3 transition-transform duration-300', inside && 'rotate-180')} />
                </button>
              </div>
              <AnimatePresence initial={false}>
                {inside && (
                  <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
                    <div className="flex flex-col gap-2 pt-1">
                      <PluginGraph plugin={cur.design} className="rounded-xl bg-black/20" />
                      {codeNodes.map((n) => (
                        <pre key={n.id} className="milled max-h-48 overflow-auto rounded-xl p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2 select-text">
                          {[n.settings.init, n.settings.process ?? n.settings.code].filter((x) => typeof x === 'string' && x.trim()).join('\n\n')}
                        </pre>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Change it. */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <Input
                  value={refine}
                  onChange={(e) => setRefine(e.target.value)}
                  placeholder="Change it: darker repeats, less wobble, add a mix knob…"
                  className="flex-1"
                  onKeyDown={(e) => e.key === 'Enter' && !busy && void generate(refine, cur.design)}
                />
                <Button variant="secondary" icon={busy ? undefined : <Wand2 className="size-3.5" />} loading={!!busy} disabled={!refine.trim() || !!busy} onClick={() => void generate(refine, cur.design)}>
                  Change
                </Button>
              </div>
              <AnimatePresence initial={false} mode="wait">
                {busy ? (
                  <motion.div key="busy" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex items-center gap-2 px-1 text-[11.5px] text-fg-3">
                    <Loader className="size-3.5" />
                    {STEPS.find((s) => s.phase === busy.phase)?.label ?? 'Working'}…
                  </motion.div>
                ) : (
                  <motion.div key="ideas" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex flex-wrap gap-1.5">
                    {CHANGES.map((c) => (
                      <button key={c} type="button" onClick={() => void generate(c, cur.design)} className="clay-btn h-7 rounded-full px-3 text-[11.5px] text-fg-2 hover:text-fg">
                        {c}
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Versions. */}
            {versions.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="label-caps">Versions</span>
                <LiquidGroup active={String(at)} surface="bg-white/[0.1]" rim="stroke-line-strong" className="milled flex flex-wrap items-center gap-0.5 rounded-full p-0.5">
                  {versions.map((v, i) => (
                    <Tooltip key={i} content={v.label}>
                      <button type="button" role="tab" aria-selected={i === at} aria-label={`Version ${i + 1}: ${v.label}`} data-liquid={String(i)} onClick={() => goTo(i)} className={cn('relative h-7 min-w-7 rounded-full px-2 text-[11.5px] font-semibold tabular-nums transition-colors', i === at ? 'text-fg' : 'text-fg-3 hover:text-fg-2')}>
                        {i + 1}
                      </button>
                    </Tooltip>
                  ))}
                </LiquidGroup>
                {at > 0 && (
                  <Button variant="ghost" size="sm" icon={<Undo2 className="size-3.5" />} onClick={() => goTo(at - 1)}>
                    Back
                  </Button>
                )}
                <div className="flex-1" />
                <Button variant="ghost" size="sm" icon={<RotateCcw className="size-3.5" />} disabled={!!busy} onClick={() => void generate(prompt || cur.design.description)}>
                  New take
                </Button>
              </div>
            )}
            {versions.length <= 1 && !busy && !edit && (
              <div className="flex justify-end">
                <Button variant="ghost" size="sm" icon={<Plus className="size-3.5" />} onClick={() => void generate(prompt || cur.design.description)}>
                  Try another take
                </Button>
              </div>
            )}
          </motion.div>
        )}
      </div>
    </Dialog>
  )
}

