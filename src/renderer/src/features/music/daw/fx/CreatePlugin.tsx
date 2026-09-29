// "Create new plugin": describe an effect, the text model designs a Web Audio graph with macro knobs
// (fx/plugins.ts checks and bounds it), you hear it on the selected track while you tweak and refine,
// then save it to My plugins. Editing a saved plugin updates every track that uses it.
import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { nanoid } from 'nanoid'
import { AlertTriangle, ChevronDown, Sparkles, Volume2, Wand2 } from 'lucide-react'
import type { DawPlugin } from '@shared/music'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, springSoft } from '@/lib/motion'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { ProgressBar } from '@/components/ui/misc'
import { ModelPicker } from '@/components/model-picker'
import type { FxTarget } from '../contract'
import { dawEngine } from '../engine'
import { useDaw } from '../store'
import { useDawLlm } from '../agent/llm'
import { defaultsOf, num } from './dsp'
import { designPlugin, dropDraft, pluginDef, savePlugin, setDraft, type DesignProgress, type PluginDesign } from './plugins'
import { Knob } from './ui'
import { PluginGraph } from './visuals'

const IDEAS = ['Lo-fi radio voice', 'Dub echo with dark, wobbly repeats', 'Shimmering wide chorus for pads', 'Telephone EQ with a bit of grit', 'Pumping tremolo that breathes with the beat', 'Underwater filter sweep', 'Crunchy parallel drum smash', 'Stereo ping-pong with a low-pass']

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

export function CreatePluginDialog({ open, onClose, target, edit }: { open: boolean; onClose: (saved?: boolean) => void; target: FxTarget | undefined; edit?: DawPlugin }): React.JSX.Element {
  const project = useDaw((s) => s.project)
  const targetName = target === 'master' ? 'Main' : project?.tracks.find((t) => t.id === target)?.name
  const [llm, setLlm] = useDawLlm()
  const [prompt, setPrompt] = useState(edit?.prompt ?? '')
  const [design, setDesign] = useState<PluginDesign | null>(edit ? designOf(edit) : null)
  const [values, setValues] = useState<Record<string, number>>(() => (edit ? (defaultsOf(pluginDef(edit).params) as Record<string, number>) : {}))
  const [notes, setNotes] = useState<string[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [busy, setBusy] = useState<DesignProgress | null>(null)
  const [refine, setRefine] = useState('')
  const [showNotes, setShowNotes] = useState(false)
  const draftId = useRef(edit?.id ?? nanoid(10))
  const preview = useRef<{ effectId: string } | null>(null)
  const abort = useRef<AbortController | null>(null)
  const saved = useRef(false)

  const specs = useMemo(() => (design ? pluginDef({ ...design, id: draftId.current }).params : []), [design])

  const hear = (d: PluginDesign, vals: Record<string, number>): void => {
    const now = Date.now()
    setDraft({ id: draftId.current, ...d, prompt, createdAt: edit?.createdAt ?? now, updatedAt: now })
    if (!target) return
    if (edit) {
      rebuildPlugin(draftId.current)
      return
    }
    if (!preview.current) {
      const id = useDaw.getState().addEffect(target, `plugin:${draftId.current}`, vals)
      preview.current = { effectId: id }
      useDaw.getState().setPanel('plugins')
    } else {
      useDaw.getState().setEffect(target, preview.current.effectId, { params: vals })
      rebuildPlugin(draftId.current)
    }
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
      const r = await designPlugin({ prompt: instruction.trim(), llm, base, onProgress: setBusy, signal: ctl.signal })
      if (ctl.signal.aborted) return
      const fatal = !r.design.graph.nodes.length || r.errors.some((e) => e.startsWith('No audio path'))
      setErrors(r.errors)
      setNotes(r.notes)
      if (fatal) {
        toast.error('That design didn’t work', 'The model’s graph had no path from input to output. Try again or rephrase.')
        return
      }
      const vals = defaultsOf(pluginDef({ ...r.design, id: draftId.current }).params) as Record<string, number>
      setDesign(r.design)
      setValues(vals)
      setRefine('')
      hear(r.design, vals)
    } catch (err) {
      if (!ctl.signal.aborted) toast.error('Couldn’t design the plugin', errorText(err))
    } finally {
      if (abort.current === ctl) setBusy(null)
    }
  }

  const close = (didSave: boolean): void => {
    abort.current?.abort()
    if (!didSave && !saved.current) discard()
    onClose(didSave)
  }

  /** Take the unsaved preview off the track and forget the draft. */
  const discard = (): void => {
    if (preview.current && target) useDaw.getState().removeEffect(target, preview.current.effectId)
    preview.current = null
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

  const save = async (): Promise<void> => {
    if (!design) return
    const final: PluginDesign = { ...design, name: design.name.trim() || 'My plugin' }
    // Knob positions the user chose become the defaults.
    const params = final.params.map((p) => ({ ...p, default: values[p.key] ?? p.default }))
    try {
      await savePlugin({ ...final, params }, { id: draftId.current, prompt: prompt || edit?.prompt })
      saved.current = true
      rebuildPlugin(draftId.current)
      toast.success(edit ? `Updated “${final.name}”` : `Saved “${final.name}”`, !edit && targetName ? `It’s on ${targetName} and in My plugins.` : 'It’s in My plugins.')
      close(true)
    } catch (err) {
      toast.error('Couldn’t save the plugin', errorText(err))
    }
  }

  const setKnob = (key: string, v: number): void => {
    setValues((s) => ({ ...s, [key]: v }))
    if (preview.current && target) useDaw.getState().setEffectParam(target, preview.current.effectId, key, v)
    else if (edit && target) {
      // Editing: move the knob on this track's copy when there is one.
      const eff = (target === 'master' ? project?.master.effects : project?.tracks.find((t) => t.id === target)?.effects)?.find((e) => e.type === `plugin:${draftId.current}`)
      if (eff) useDaw.getState().setEffectParam(target, eff.id, key, v)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && close(false)}
      width={640}
      title={
        <span className="flex items-center gap-2">
          <Sparkles className="size-4 text-accent" />
          {edit ? 'Edit plugin' : 'Create a plugin'}
        </span>
      }
      description="Describe the effect. The text model wires it from filters, delays, shapers and more, and gives it knobs."
      footer={
        <>
          <div className="mr-auto flex min-w-0 items-center gap-1.5 text-[11.5px] text-fg-3">
            {target ? (
              <>
                <Volume2 className="size-3.5 shrink-0" />
                <span className="truncate">{design ? `Previewing on ${targetName}` : `Will preview on ${targetName}`}</span>
              </>
            ) : (
              <span>Select a track to hear it while you work.</span>
            )}
          </div>
          <Button variant="ghost" onClick={() => close(false)}>
            {design && !edit ? 'Discard' : 'Cancel'}
          </Button>
          <Button variant="primary" disabled={!design || !!busy} onClick={() => void save()}>
            {edit ? 'Save changes' : 'Save plugin'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 p-5 max-md:p-3.5">
        {!design && (
          <div className="flex flex-col gap-2.5">
            <Textarea
              autoFocus
              minRows={3}
              maxRows={8}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="A warm tape echo that gets darker with each repeat and wobbles slightly…"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void generate(prompt)
              }}
            />
            <div className="flex flex-wrap gap-1.5">
              {IDEAS.map((i) => (
                <button key={i} onClick={() => setPrompt(i)} className="h-6.5 rounded-full border border-line bg-white/[0.03] px-2.5 text-[11px] text-fg-2 transition-colors hover:border-line-strong hover:text-fg">
                  {i}
                </button>
              ))}
            </div>
          </div>
        )}

        <AnimatePresence mode="wait">
          {busy ? (
            <motion.div key="busy" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="flex flex-col gap-2 rounded-2xl border border-line bg-white/[0.03] p-4">
              <div className="flex items-center gap-2 text-[12.5px] font-medium">
                <Wand2 className="size-3.5 animate-pulse text-accent" />
                {busy.phase === 'writing' ? 'Designing the signal path…' : `Fixing the design (try ${busy.attempt} of 3)…`}
                <span className="ml-auto font-mono text-[10.5px] text-fg-3 tabular-nums">{busy.chars ? `${busy.chars} chars` : ''}</span>
              </div>
              <ProgressBar />
            </motion.div>
          ) : design ? (
            <motion.div key="design" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={springSoft} className="flex flex-col gap-3">
              <div className="grid grid-cols-[1fr_1.6fr] gap-2 max-md:grid-cols-1">
                <Input value={design.name} onChange={(e) => setDesign({ ...design, name: e.target.value.slice(0, 40) })} placeholder="Name" className="font-semibold" />
                <Input value={design.description} onChange={(e) => setDesign({ ...design, description: e.target.value.slice(0, 220) })} placeholder="What it does" />
              </div>
              <div className="flex flex-col gap-3 rounded-2xl border border-line bg-black/25 p-3.5">
                <PluginGraph plugin={design} className="rounded-xl bg-white/[0.02]" />
                {specs.length ? (
                  <div className="flex flex-wrap justify-center gap-x-5 gap-y-3 py-1">
                    {specs.map((s) => (
                      <Knob key={s.key} spec={s} value={num(values[s.key], num(s.default, 0))} onChange={(v) => setKnob(s.key, v)} size={44} />
                    ))}
                  </div>
                ) : (
                  <div className="py-2 text-center text-[11.5px] text-fg-3">No knobs — ask for some in a refinement (“give it a mix knob”).</div>
                )}
              </div>
              {(notes.length > 0 || errors.length > 0) && (
                <div className="rounded-xl border border-line bg-white/[0.02]">
                  <button onClick={() => setShowNotes((v) => !v)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-[11.5px] text-fg-2">
                    {errors.length > 0 && <AlertTriangle className="size-3.5 text-warning" />}
                    {errors.length > 0 ? `${errors.length} part${errors.length === 1 ? '' : 's'} left out` : 'Checked and bounded'}
                    <span className="text-fg-3">· {notes.length} adjustment{notes.length === 1 ? '' : 's'}</span>
                    <ChevronDown className={cn('ml-auto size-3.5 transition-transform duration-300', showNotes && 'rotate-180')} />
                  </button>
                  <AnimatePresence initial={false}>
                    {showNotes && (
                      <motion.ul initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden px-3 text-[11px] leading-relaxed text-fg-3">
                        {[...errors, ...notes].slice(0, 16).map((n, i) => (
                          <li key={i} className={cn('pb-1', i < errors.length && 'text-warning')}>
                            {n}
                          </li>
                        ))}
                      </motion.ul>
                    )}
                  </AnimatePresence>
                </div>
              )}
              <div className="flex items-center gap-2">
                <Input
                  value={refine}
                  onChange={(e) => setRefine(e.target.value)}
                  placeholder="Refine: darker repeats, add a mix knob, less wobble…"
                  className="flex-1"
                  onKeyDown={(e) => e.key === 'Enter' && void generate(refine, design)}
                />
                <Button variant="secondary" icon={<Wand2 className="size-3.5" />} disabled={!refine.trim()} onClick={() => void generate(refine, design)}>
                  Refine
                </Button>
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>

        <div className="flex items-center gap-2">
          <ModelPicker value={llm} onChange={setLlm} />
          <div className="flex-1" />
          {!design && (
            <Button variant="primary" icon={<Sparkles className="size-3.5" />} loading={!!busy} disabled={!prompt.trim()} onClick={() => void generate(prompt)}>
              Create
            </Button>
          )}
          {design && !busy && (
            <Button variant="ghost" size="sm" onClick={() => void generate(prompt || design.description)}>
              Start over from the description
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  )
}
