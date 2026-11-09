// The Script & Storyboard node (Loova's): start from a script, from characters, or write your own; the language model
// writes the shot list and who / where / what is in it; the editor walks three steps — Confirm Shots (the table),
// Prepare Assets (a picture for each character, scene and prop: made here, picked from the canvas or uploaded), and
// Composition Prompt (each shot's picture and motion prompts) — then Batch Generate Storyboards / Videos lays out a
// group of picture nodes (references wired in) and one of clip nodes (each starting on its storyboard frame).
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useState, type ReactNode } from 'react'
import { Check, FileText, ImagePlus, MoreHorizontal, Plus, Sparkles, Trash2, Upload, UserRound, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { nanoid } from 'nanoid'
import {
  inputsOf,
  nodeSize,
  SHOT_DISTANCES,
  type CanvasNodeData,
  type ScriptAsset,
  type ScriptAssetType,
  type ScriptLine,
  type ScriptShot,
  type ScriptState
} from '@shared/canvas'
import type { ID } from '@shared/types'
import { AssetThumb, pickAndImport } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { Menu, MenuItem, Select } from '@/components/ui/overlay'
import { errorText, parseJsonLoose, streamLlm } from '@/lib/api'
import { cn } from '@/lib/utils'
import { areaLlm } from '@/lib/llm'
import { db, useCollection, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { runNode } from './run'
import { addNode, connect, docNow, freeSpot, groupSelection, nodeData, selectOnly, updateNode, useCanvas } from './store'

const EMPTY: ScriptState = { phase: 'initial', step: 1, language: 'English', style: '', assets: [], shots: [] }
const stateOf = (d: CanvasNodeData | undefined): ScriptState => ({ ...EMPTY, ...(d?.script ?? {}) })
const setScript = (id: ID, patch: Partial<ScriptState> | ((s: ScriptState) => Partial<ScriptState>)): void =>
  updateNode(id, (d) => {
    const cur = stateOf(d)
    return { script: { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) } }
  })

const PRESET_SCRIPT = 'Write or paste your complete script here. Include the story, characters, locations, dialogue, and important actions.'
const PRESET_CHARACTER = 'Create a cinematic short story and storyboard based on the connected character reference.'

// ———————————————————————————————————————— the node's body ————————————————————————————————————————

export function ScriptBody({ id, data }: { id: ID; data: CanvasNodeData }): React.JSX.Element {
  const s = stateOf(data)
  const start = (how: 'script' | 'characters' | 'own'): void => {
    const me = docNow().nodes.find((n) => n.id === id)
    if (!me) return
    if (how === 'script') {
      const t = addNode('text', { x: me.position.x - 430, y: me.position.y }, { label: 'Script', content: '' }, { select: false })
      connect(t, id)
      updateNode(id, (d) => ({ gen: { ...(d.gen ?? { prompt: '', params: {} }), prompt: d.gen?.prompt || 'Turn the connected script into a storyboard.' } }))
      toast.info('Script node added', PRESET_SCRIPT)
    } else if (how === 'characters') {
      const img = addNode('image', { x: me.position.x - 400, y: me.position.y }, { label: 'Character Reference' }, { select: false })
      connect(img, id)
      updateNode(id, (d) => ({ gen: { ...(d.gen ?? { prompt: '', params: {} }), prompt: d.gen?.prompt || PRESET_CHARACTER } }))
    } else {
      setScript(id, { phase: 'ready', step: 1, shots: [newShot(1)] })
      useCanvas.setState({ scriptOpen: id })
    }
  }
  if (s.phase === 'writing')
    return (
      <div className="flex size-full flex-col items-center justify-center gap-3">
        <Loader size={30} />
        <span className="text-[12px] text-fg-2">Generating…</span>
      </div>
    )
  if (s.phase === 'ready') {
    const prompts = s.shots.filter((x) => x.imagePrompt && !x.dirty).length
    const assets = s.assets.filter((a) => a.assetId).length
    const steps: { label: string; done: boolean }[] = [
      { label: 'Shots', done: s.shots.length > 0 },
      { label: 'Assets', done: !s.assets.length || assets === s.assets.length },
      { label: 'Prompt', done: s.shots.length > 0 && prompts === s.shots.length }
    ]
    return (
      <div className="flex size-full flex-col items-center justify-center gap-5 p-4">
        <FileText className="size-8 text-fg-3 opacity-60" />
        <div className="flex items-center gap-1.5">
          {steps.map((st, k) => (
            <div key={st.label} className="flex items-center gap-1.5">
              <div className="flex flex-col items-center gap-1">
                <span className={cn('flex size-7 items-center justify-center rounded-full text-[11px] font-semibold', st.done ? 'clay-accent' : 'milled text-fg-3')}>{st.done ? <Check className="size-3.5" /> : k + 1}</span>
                <span className="text-[10.5px] text-fg-3">{st.label}</span>
              </div>
              {k < 2 && <span className="mb-4 h-px w-4 bg-line" />}
            </div>
          ))}
        </div>
        <button type="button" onClick={() => useCanvas.setState({ scriptOpen: id })} className="clay-btn nodrag h-9 w-full rounded-xl text-[12.5px] font-semibold text-fg">
          Open Node
        </button>
      </div>
    )
  }
  return (
    <div className="flex size-full flex-col justify-center gap-2 p-4">
      <FileText className="mb-2 size-8 self-center text-fg-3 opacity-60" />
      <span className="label-caps">Try it:</span>
      {(
        [
          ['script', 'Generate Storyboard from Script', <FileText key="s" className="size-3.5" />],
          ['characters', 'Generate Storyboard from Characters', <UserRound key="c" className="size-3.5" />],
          ['own', 'Write Your Own Storyboard', <Plus key="o" className="size-3.5" />]
        ] as const
      ).map(([how, label, icon]) => (
        <button key={how} type="button" onClick={(e) => (e.stopPropagation(), start(how))} className="nodrag flex items-center gap-2 rounded-lg px-1.5 py-1 text-left text-[12px] text-fg-2 transition hover:bg-white/[0.05] hover:text-fg">
          <span className="text-fg-3">{icon}</span>
          {label}
        </button>
      ))}
    </div>
  )
}

const newShot = (n: number): ScriptShot => ({ id: nanoid(10), number: n, duration: 5, description: '', shotDesign: 'Medium Shot', lighting: '', lines: [], sound: '', camera: '', assetIds: [] })

// ———————————————————————————————————————— writing it ————————————————————————————————————————

const SCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    style: { type: 'string' },
    assets: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['character', 'scene', 'prop'] }, name: { type: 'string' }, description: { type: 'string' } }, required: ['type', 'name', 'description'] } },
    shots: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          duration: { type: 'number' },
          description: { type: 'string' },
          shot_design: { type: 'string', enum: [...SHOT_DISTANCES] },
          lighting: { type: 'string' },
          dialogue: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: ['dialogue', 'voiceover'] }, speaker: { type: 'string' }, text: { type: 'string' } }, required: ['kind', 'text'] } },
          sound: { type: 'string' },
          camera: { type: 'string' },
          assets: { type: 'array', items: { type: 'string' } }
        },
        required: ['duration', 'description', 'shot_design', 'camera']
      }
    }
  },
  required: ['style', 'assets', 'shots']
}

const SCRIPT_SYSTEM = `You are a storyboard artist and cinematographer. From the brief (and any script, character references or notes given), write a shot list for a short film: each shot 4–15 seconds, with what is seen, the shot size, lighting and atmosphere, any dialogue or voiceover word for word, sound effects, and one camera movement. List every recurring character, scene (location) and prop as an asset with a visual description precise enough to paint it (looks, clothes, colours, materials) — each shot names the assets in it by name. Write one global visual style for every shot. Reply with JSON only.`

/** The language model writes the storyboard from the node's brief and what's connected. */
export async function writeScript(id: ID): Promise<void> {
  const d = nodeData(id)
  if (!d) return
  const llm = d.gen?.llm ?? areaLlm('canvas')
  if (!llm) return toast.error('No text model', 'Add one in Connectors to write storyboards.')
  const doc = docNow()
  const i = inputsOf(doc, id)
  const brief = (d.gen?.prompt ?? '').trim()
  if (!brief && !i.texts.length && !i.images.length) return toast.info('Describe the story first', 'Or connect a script or a character reference.')
  const images = i.images.map((x) => db.get('assets', x.assetId)?.path).filter((p): p is string => !!p)
  const ask = [i.texts.map((t, k) => `[Script ${k + 1}]\n${t.text}`).join('\n\n'), images.length ? `${images.length} character reference picture${images.length === 1 ? ' is' : 's are'} attached — keep their looks.` : '', `Brief: ${brief || 'A short cinematic story.'}`, `Write in ${stateOf(d).language || 'English'}.`]
    .filter(Boolean)
    .join('\n\n')
  setScript(id, { phase: 'writing' })
  try {
    const r = await streamLlm({ connectorId: llm.connectorId, model: llm.model, system: SCRIPT_SYSTEM, messages: [{ role: 'user', content: ask, ...(images.length ? { images } : {}) }], maxTokens: 6000, temperature: 0.8, effort: 'low', jsonSchema: SCRIPT_SCHEMA }).done
    const j = parseJsonLoose<{ style?: string; assets?: { type?: string; name?: string; description?: string }[]; shots?: Record<string, unknown>[] }>(r.text)
    if (!j?.shots?.length) throw new Error('The model wrote no shots — try again or another model')
    const assets: ScriptAsset[] = (j.assets ?? [])
      .filter((a) => a?.name)
      .map((a) => ({ id: nanoid(10), type: (['character', 'scene', 'prop'].includes(String(a.type)) ? a.type : 'prop') as ScriptAssetType, name: String(a.name).slice(0, 80), description: String(a.description ?? '') }))
    // a connected character picture is the first character's look
    const firstChar = assets.find((a) => a.type === 'character')
    if (firstChar && i.images[0]) Object.assign(firstChar, { assetId: i.images[0].assetId, nodeId: i.images[0].nodeId })
    const byName = (n: string): ID | undefined => assets.find((a) => a.name.toLowerCase() === n.toLowerCase())?.id
    const shots: ScriptShot[] = j.shots.map((s, k) => ({
      id: nanoid(10),
      number: k + 1,
      duration: Math.min(15, Math.max(4, Math.round(Number(s.duration) || 5))),
      description: String(s.description ?? ''),
      shotDesign: SHOT_DISTANCES.includes(String(s.shot_design) as never) ? String(s.shot_design) : 'Medium Shot',
      lighting: String(s.lighting ?? ''),
      lines: (Array.isArray(s.dialogue) ? s.dialogue : []).map((l: { kind?: string; speaker?: string; text?: string }): ScriptLine => ({ kind: l.kind === 'voiceover' ? 'voiceover' : 'dialogue', speaker: l.speaker, text: String(l.text ?? '') })).filter((l) => l.text),
      sound: String(s.sound ?? ''),
      camera: String(s.camera ?? ''),
      assetIds: (Array.isArray(s.assets) ? s.assets : []).map((n: string) => byName(String(n))).filter((x): x is ID => !!x)
    }))
    setScript(id, { phase: 'ready', step: 1, style: String(j.style ?? ''), assets, shots })
    useCanvas.setState({ scriptOpen: id })
  } catch (err) {
    setScript(id, { phase: 'initial' })
    toast.error('Script generation failed', errorText(err))
  }
}

/** Each shot's picture and motion prompts, written from its row, its assets and the global style. */
async function composePrompts(id: ID, only?: ID[]): Promise<void> {
  const d = nodeData(id)
  const s = stateOf(d)
  const llm = d?.gen?.llm ?? areaLlm('canvas')
  if (!llm) return toast.error('No text model', 'Add one in Connectors to compose prompts.')
  const list = s.shots.filter((x) => !only || only.includes(x.id))
  const assets = (ids: ID[]): string => ids.map((a) => s.assets.find((x) => x.id === a)).filter(Boolean).map((a) => `${a!.name} (${a!.type}): ${a!.description}`).join('\n')
  for (const shot of list) {
    const ask = `Global style: ${s.style || '—'}\nShot ${shot.number}, ${shot.duration} s, ${shot.shotDesign}. Camera: ${shot.camera || 'static'}. Lighting: ${shot.lighting || '—'}.\nWhat happens: ${shot.description}\n${shot.lines.length ? `Lines: ${shot.lines.map((l) => `${l.speaker ?? (l.kind === 'voiceover' ? 'V.O.' : '')}: “${l.text}”`).join(' ')}\n` : ''}${shot.sound ? `Sound: ${shot.sound}\n` : ''}In it:\n${assets(shot.assetIds) || '—'}\n\nWrite JSON {"image_prompt": "...", "video_prompt": "..."}: the image prompt paints the shot's first frame (subject, framing, lens, light, style); the video prompt describes motion over the ${shot.duration} seconds (camera move, action, the lines said, sound).`
    try {
      const r = await streamLlm({ connectorId: llm.connectorId, model: llm.model, system: 'You write prompts for image and video models from storyboard shots. Reply with JSON only.', messages: [{ role: 'user', content: ask }], maxTokens: 900, temperature: 0.6, effort: 'off' }).done
      const j = parseJsonLoose<{ image_prompt?: string; video_prompt?: string }>(r.text)
      if (!j?.image_prompt) continue
      setScript(id, (cur) => ({ shots: cur.shots.map((x) => (x.id === shot.id ? { ...x, imagePrompt: String(j.image_prompt), videoPrompt: String(j.video_prompt ?? j.image_prompt), dirty: false } : x)) }))
    } catch (err) {
      toast.error('Prompt composition failed', errorText(err))
      return
    }
  }
}

/** A picture for an asset, made on the canvas: an Image node with its description in the global style, run now. */
function generateAsset(id: ID, asset: ScriptAsset): void {
  const s = stateOf(nodeData(id))
  const me = docNow().nodes.find((n) => n.id === id)
  if (!me) return
  const k = s.assets.findIndex((a) => a.id === asset.id)
  const prompt = `${asset.type === 'character' ? 'Character reference, full body, plain background' : asset.type === 'scene' ? 'Establishing view of the location, nobody in it' : 'Product shot of the prop, plain background'}: ${asset.name}. ${asset.description}${s.style ? `\nStyle: ${s.style}` : ''}`
  const data = { label: asset.name.slice(0, 60), gen: { prompt, params: { aspect: asset.type === 'scene' ? '16:9' : '3:4' }, count: 1 } }
  const at = freeSpot({ x: me.position.x - 420 - (k % 3) * 360, y: me.position.y + 420 + Math.floor(k / 3) * 460 }, nodeSize({ type: 'image', data: { createdAt: 0, updatedAt: 0, ...data } as CanvasNodeData }))
  const nid = addNode('image', at, data, { select: false })
  setScript(id, (cur) => ({ assets: cur.assets.map((a) => (a.id === asset.id ? { ...a, nodeId: nid } : a)) }))
  void runNode(nid)
}

/** Where a batch of `n` nodes in rows of four (`w` × `h` a cell) fits as a block — its group's frame included — on nobody. */
function blockSpot(at: { x: number; y: number }, n: number, w: number, h: number): { x: number; y: number } {
  const cols = Math.min(4, Math.max(1, n))
  const rows = Math.ceil(n / 4)
  const pad = 60
  const p = freeSpot({ x: at.x - pad, y: at.y - pad }, { width: cols * w + pad * 2, height: rows * h + pad * 2 })
  return { x: p.x + pad, y: p.y + pad }
}

/** Batch Generate Storyboards: a group of picture nodes, one per shot, each with its assets' pictures wired in. */
export function batchStoryboards(id: ID): void {
  const s = stateOf(nodeData(id))
  const me = docNow().nodes.find((n) => n.id === id)
  if (!me || !s.shots.length) return
  const made: ID[] = []
  const o = blockSpot({ x: me.position.x + 420, y: me.position.y }, s.shots.length, 600, 420)
  s.shots.forEach((shot, k) => {
    const nid = addNode('image', { x: o.x + (k % 4) * 600, y: o.y + Math.floor(k / 4) * 420 }, { label: `Storyboard Shot ${shot.number}`, gen: { prompt: shot.imagePrompt || shot.description, params: { aspect: '16:9' }, count: 1 } }, { select: false })
    for (const a of shot.assetIds) {
      const asset = s.assets.find((x) => x.id === a)
      const src = asset?.nodeId && docNow().nodes.find((n) => n.id === asset.nodeId)
      if (src) connect(src.id, nid)
    }
    made.push(nid)
    setScript(id, (cur) => ({ shots: cur.shots.map((x) => (x.id === shot.id ? { ...x, imageNodeId: nid } : x)) }))
  })
  selectOnly(made)
  groupSelection('Storyboards')
  for (const n of made) void runNode(n)
}

/** Batch Generate Videos: a group of clip nodes, one per shot, each starting on its storyboard picture. */
export function batchVideos(id: ID): void {
  const s = stateOf(nodeData(id))
  const me = docNow().nodes.find((n) => n.id === id)
  if (!me || !s.shots.length) return
  const made: ID[] = []
  const o = blockSpot({ x: me.position.x + 420, y: me.position.y + 1100 }, s.shots.length, 640, 420)
  s.shots.forEach((shot, k) => {
    const nid = addNode('video', { x: o.x + (k % 4) * 640, y: o.y + Math.floor(k / 4) * 420 }, { label: `Video Shot ${shot.number}`, gen: { prompt: shot.videoPrompt || shot.description, params: { duration: shot.duration, aspect: '16:9' }, mode: 'frames' } }, { select: false })
    if (shot.imageNodeId && docNow().nodes.some((n) => n.id === shot.imageNodeId)) connect(shot.imageNodeId, nid)
    made.push(nid)
    setScript(id, (cur) => ({ shots: cur.shots.map((x) => (x.id === shot.id ? { ...x, videoNodeId: nid } : x)) }))
  })
  selectOnly(made)
  groupSelection('Videos')
  for (const n of made) void runNode(n)
}

// ———————————————————————————————————————— the editor ————————————————————————————————————————

export function StoryboardEditor(): React.JSX.Element | null {
  const id = useCanvas((s) => s.scriptOpen)
  const data = useCanvas((s) => (id ? (s.nodes.find((n) => n.id === id)?.data as CanvasNodeData | undefined) : undefined))
  if (!id || !data) return null
  return <Editor id={id} s={stateOf(data)} />
}

function Editor({ id, s }: { id: ID; s: ScriptState }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const close = (): void => useCanvas.setState({ scriptOpen: null })
  // Escape closes it like any overlay (a menu or dialog open inside it closes first)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (document.querySelector('[role=menu], [data-radix-popper-content-wrapper], [role=dialog]:not([data-storyboard])')) return
      close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const ready = s.assets.filter((a) => a.assetId).length
  const composed = s.shots.filter((x) => x.imagePrompt && !x.dirty).length
  const steps = [
    { n: 1 as const, title: 'Confirm Shots', sub: `${s.shots.length} Shots Ready` },
    { n: 2 as const, title: 'Prepare Assets', sub: `${ready}/${s.assets.length} Generated` },
    { n: 3 as const, title: 'Composition Prompt', sub: `${composed}/${s.shots.length} Composited` }
  ]
  return (
    <motion.div role="dialog" aria-modal="true" aria-label="Storyboard" data-storyboard initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 flex flex-col bg-[color-mix(in_oklab,var(--bg)_88%,transparent)] backdrop-blur-xl" onKeyDown={(e) => e.stopPropagation()}>
      <div className="flex shrink-0 items-center justify-center gap-6 px-6 pt-5 pb-4 max-md:gap-2 max-md:px-3">
        {steps.map((st, k) => (
          <div key={st.n} className="flex items-center gap-6 max-md:gap-2">
            <button type="button" onClick={() => setScript(id, { step: st.n })} className="flex items-center gap-2.5 text-left">
              <span className={cn('flex size-8 items-center justify-center rounded-full text-[12px] font-semibold', s.step >= st.n ? 'clay-accent' : 'milled text-fg-3')}>{s.step > st.n ? <Check className="size-4" /> : st.n}</span>
              <span className="max-md:hidden">
                <span className={cn('block text-[12.5px] font-semibold', s.step === st.n ? 'text-fg' : 'text-fg-2')}>{st.title}</span>
                <span className="block text-[11px] text-fg-3">{st.sub}</span>
              </span>
            </button>
            {k < 2 && <span className="h-px w-16 bg-line max-md:w-4" />}
          </div>
        ))}
        <button type="button" aria-label="Close" onClick={close} className="clay-btn absolute top-4 right-5 flex size-8 items-center justify-center rounded-full text-fg-2 hover:text-fg">
          <X className="size-4" />
        </button>
      </div>
      <div className="glass mx-6 mb-0 flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl max-md:mx-2">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={s.step} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.2 }} className="min-h-0 flex-1 overflow-auto">
            {s.step === 2 ? <AssetsStep id={id} s={s} /> : <ShotTable id={id} s={s} prompts={s.step === 3} />}
          </motion.div>
        </AnimatePresence>
      </div>
      <div className="flex shrink-0 items-center gap-3 px-6 py-4 max-md:px-3">
        {s.step === 1 && (
          <Button variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setScript(id, (cur) => ({ shots: [...cur.shots, newShot(cur.shots.length + 1)] }))}>
            Add Shot
          </Button>
        )}
        {s.step === 2 && s.assets.some((a) => !a.assetId && !a.nodeId) && (
          <Button variant="secondary" icon={<Sparkles className="size-3.5" />} onClick={() => s.assets.filter((a) => !a.assetId && !a.nodeId).forEach((a) => generateAsset(id, a))}>
            Generate All Assets with One Click
          </Button>
        )}
        <span className="flex-1" />
        {s.step === 1 && (
          <Button variant="primary" disabled={!s.shots.length} onClick={() => setScript(id, { step: 2 })}>
            Next: Prepare Assets
          </Button>
        )}
        {s.step === 2 && (
          <Button variant="primary" onClick={() => setScript(id, { step: 3 })}>
            Next: Compose Prompt
          </Button>
        )}
        {s.step === 3 && (
          <>
            <Button variant="secondary" loading={busy} onClick={async () => (setBusy(true), await composePrompts(id), setBusy(false))}>
              One-Click Compose All Prompts
            </Button>
            <Button variant="primary" disabled={!composed} onClick={() => (close(), batchStoryboards(id))}>
              Batch Generate Storyboards
            </Button>
          </>
        )}
      </div>
    </motion.div>
  )
}

const cell = 'min-w-[140px] border-b border-line px-3 py-2 align-top text-[12px] text-fg-2'

function EditCell({ value, onChange, wide }: { value: string; onChange: (v: string) => void; wide?: boolean }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  return editing ? (
    <Textarea autoFocus defaultValue={value} onBlur={(e) => (onChange(e.target.value), setEditing(false))} className={cn('min-h-[60px] text-[12px]', wide && 'min-w-[260px]')} />
  ) : (
    <button type="button" onClick={() => setEditing(true)} className={cn('w-full text-left leading-relaxed whitespace-pre-wrap hover:text-fg', !value && 'text-fg-3')} title="Click to edit">
      {value || '+'}
    </button>
  )
}

function ShotTable({ id, s, prompts }: { id: ID; s: ScriptState; prompts: boolean }): React.JSX.Element {
  const [composing, setComposing] = useState<ID | null>(null)
  const patch = (shotId: ID, p: Partial<ScriptShot>): void => setScript(id, (cur) => ({ shots: cur.shots.map((x) => (x.id === shotId ? { ...x, ...p, dirty: x.imagePrompt ? true : x.dirty } : x)) }))
  const heads = ['ShotNum', 'Duration', 'Visual Description', 'Shot Design', 'Lighting & Atmosphere', 'Dialogue & Voiceover', 'Sound Effects', 'Camera Movement', 'Final Prompt', 'Actions']
  return (
    <table className="w-full border-collapse">
      <thead className="sticky top-0 z-10 [background:color-mix(in_oklab,var(--panel-strong)_94%,transparent)] backdrop-blur">
        <tr>
          {heads.map((h) => (
            <th key={h} className="border-b border-line px-3 py-2.5 text-left text-[11px] font-semibold tracking-wide whitespace-nowrap text-fg-3">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {s.shots.map((shot) => (
          <tr key={shot.id}>
            <td className={cn(cell, 'min-w-0 font-semibold text-fg')}>{shot.number}</td>
            <td className={cn(cell, 'min-w-[88px]')}>
              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <input type="number" min={4} max={15} value={shot.duration} onChange={(e) => patch(shot.id, { duration: Math.min(15, Math.max(4, Number(e.target.value) || 5)) })} className="milled-field h-7 w-14 rounded-md px-1.5 text-[12px]" title="Range: 4–15s" aria-label={`Shot ${shot.number} length in seconds`} />
                <span className="text-fg-3">s</span>
              </span>
            </td>
            <td className={cn(cell, 'min-w-[260px]')}>
              <EditCell value={shot.description} onChange={(v) => patch(shot.id, { description: v })} wide />
            </td>
            <td className={cell}>
              <Select size="sm" value={shot.shotDesign} onChange={(v) => patch(shot.id, { shotDesign: v })} options={SHOT_DISTANCES.map((d) => ({ value: d, label: d }))} className="w-[150px]" />
            </td>
            <td className={cell}>
              <EditCell value={shot.lighting} onChange={(v) => patch(shot.id, { lighting: v })} />
            </td>
            <td className={cn(cell, 'min-w-[200px]')}>
              <EditCell value={shot.lines.map((l) => `${l.kind === 'voiceover' ? 'V.O.' : (l.speaker ?? '')}: ${l.text}`).join('\n')} onChange={(v) => patch(shot.id, { lines: v.split('\n').filter(Boolean).map((line) => { const m = /^([^:]{0,40}):\s*(.*)$/.exec(line); return m ? { kind: /^v\.?o\.?$/i.test(m[1].trim()) ? 'voiceover' as const : 'dialogue' as const, speaker: /^v\.?o\.?$/i.test(m[1].trim()) ? undefined : m[1].trim(), text: m[2] } : { kind: 'dialogue' as const, text: line } }) })} />
            </td>
            <td className={cell}>
              <EditCell value={shot.sound} onChange={(v) => patch(shot.id, { sound: v })} />
            </td>
            <td className={cell}>
              <EditCell value={shot.camera} onChange={(v) => patch(shot.id, { camera: v })} />
            </td>
            <td className={cn(cell, 'min-w-[160px]')}>
              {prompts && composing === shot.id ? (
                <Loader size={16} />
              ) : shot.imagePrompt ? (
                <span className={cn('line-clamp-3', shot.dirty && 'text-warning')} title={shot.imagePrompt}>
                  {shot.dirty ? 'Pending Update' : shot.imagePrompt}
                </span>
              ) : (
                <span className="text-fg-3">Prompt to Generate</span>
              )}
              {prompts && (
                <button type="button" onClick={async () => (setComposing(shot.id), await composePrompts(id, [shot.id]), setComposing(null))} className="mt-1 block text-[11px] font-semibold text-accent">
                  Compose Final Prompt
                </button>
              )}
            </td>
            <td className={cn(cell, 'min-w-0')}>
              <Menu trigger={<button type="button" aria-label="Shot actions" className="flex size-7 items-center justify-center rounded-lg text-fg-2 hover:bg-white/[0.06]"><MoreHorizontal className="size-4" /></button>}>
                <MenuItem danger icon={<Trash2 />} onSelect={() => setScript(id, (cur) => ({ shots: cur.shots.filter((x) => x.id !== shot.id).map((x, k) => ({ ...x, number: k + 1 })) }))}>
                  Delete
                </MenuItem>
              </Menu>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const ASSET_TYPES: { type: ScriptAssetType; label: string }[] = [
  { type: 'character', label: 'Character' },
  { type: 'scene', label: 'Scene' },
  { type: 'prop', label: 'Props' }
]

function AssetsStep({ id, s }: { id: ID; s: ScriptState }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-6 p-5">
      <label className="flex items-center gap-3">
        <span className="shrink-0 text-[12px] font-semibold text-accent">Global Style</span>
        <input value={s.style} onChange={(e) => setScript(id, { style: e.target.value })} placeholder="Describe the unified visual style for every shot." className="milled-field h-9 flex-1 rounded-lg px-3 text-[12.5px]" />
      </label>
      {ASSET_TYPES.map(({ type, label }) => (
        <div key={type} className="flex flex-col gap-2.5">
          <span className="text-[13px] font-semibold text-fg">{label}</span>
          <div className="flex flex-wrap gap-3">
            {s.assets
              .filter((a) => a.type === type)
              .map((a) => (
                <AssetCard key={a.id} id={id} asset={a} />
              ))}
            <button
              type="button"
              onClick={() => setScript(id, (cur) => ({ assets: [...cur.assets, { id: nanoid(10), type, name: type === 'character' ? 'New Character' : type === 'scene' ? 'New Scene' : 'New Prop', description: '' }] }))}
              className="milled flex size-[132px] flex-col items-center justify-center gap-1.5 rounded-2xl text-[12px] text-fg-3 hover:text-fg"
            >
              <Plus className="size-4" /> Add New
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

function AssetCard({ id, asset }: { id: ID; asset: ScriptAsset }): React.JSX.Element {
  // a picture made on the canvas for it is its picture once it's in
  const node = useCanvas((st) => (asset.nodeId ? st.nodes.find((n) => n.id === asset.nodeId) : undefined))
  const made = (node?.data as CanvasNodeData | undefined)?.assetId
  const pictureId = asset.assetId ?? made
  const picture = useDoc('assets', pictureId)
  const running = (node?.data as CanvasNodeData | undefined)?.run?.status === 'running'
  const characters = useCollection('characters')
  const patch = (p: Partial<ScriptAsset>): void => setScript(id, (cur) => ({ assets: cur.assets.map((a) => (a.id === asset.id ? { ...a, ...p } : a)) }))
  const canvasImages = useCanvas(useShallow((st) => st.nodes.filter((n) => n.type === 'image' && (n.data as CanvasNodeData).assetId)))
  const menu: ReactNode = (
    <Menu trigger={<button type="button" className="clay-btn flex h-7 items-center gap-1 rounded-full px-2 text-[11px] text-fg-2"><ImagePlus className="size-3" /> {pictureId ? 'Replace Asset' : 'Add Asset'}</button>}>
      <MenuItem icon={<Sparkles />} onSelect={() => generateAsset(id, asset)}>
        Generate with AI
      </MenuItem>
      <MenuItem
        icon={<Upload />}
        onSelect={async () => {
          const [a] = await pickAndImport('image')
          if (a) patch({ assetId: a.id, nodeId: undefined })
        }}
      >
        Upload
      </MenuItem>
      {canvasImages.slice(0, 12).map((n) => (
        <MenuItem key={n.id} onSelect={() => patch({ assetId: (n.data as CanvasNodeData).assetId, nodeId: n.id })}>
          From canvas: {(n.data as CanvasNodeData).label}
        </MenuItem>
      ))}
      {asset.type === 'character' &&
        characters
          .filter((c) => c.referenceAssetId)
          .slice(0, 12)
          .map((c) => (
            <MenuItem key={c.id} icon={<UserRound />} onSelect={() => patch({ assetId: c.referenceAssetId, characterId: c.id, name: asset.name.startsWith('New ') ? c.name : asset.name, description: asset.description || c.appearance })}>
              {c.name}
            </MenuItem>
          ))}
    </Menu>
  )
  return (
    <div className="glass flex w-[210px] flex-col gap-2 rounded-2xl p-2.5">
      <div className="relative aspect-[4/3] overflow-hidden rounded-xl bg-white/[0.03]">
        {picture ? <AssetThumb asset={picture} className="size-full" rounded="rounded-none" hoverPlay={false} /> : <div className="flex size-full items-center justify-center text-fg-3">{!running && <ImagePlus className="size-5 opacity-60" />}</div>}
        {running && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader size={22} />
          </div>
        )}
      </div>
      <input value={asset.name} onChange={(e) => patch({ name: e.target.value })} className="h-7 rounded-md bg-transparent px-1 text-[12.5px] font-semibold text-fg outline-none" placeholder="Asset Name" />
      <textarea value={asset.description} onChange={(e) => patch({ description: e.target.value })} placeholder="Asset Description" rows={3} className="milled-field resize-none rounded-lg px-2 py-1.5 text-[11.5px] text-fg-2" />
      <div className="flex items-center justify-between">
        {menu}
        <button type="button" aria-label="Delete asset" onClick={() => setScript(id, (cur) => ({ assets: cur.assets.filter((a) => a.id !== asset.id) }))} className="flex size-7 items-center justify-center rounded-lg text-fg-3 hover:text-danger">
          <Trash2 className="size-3.5" />
        </button>
      </div>
    </div>
  )
}

/** The node's toolbar actions while it holds a storyboard. */
export function ScriptTools({ id }: { id: ID }): React.JSX.Element {
  return (
    <>
      <button type="button" onClick={() => batchStoryboards(id)} className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] text-fg-2 hover:bg-white/[0.07] hover:text-fg">
        <ImagePlus className="size-3.5" /> Batch Generate Storyboards
      </button>
      <button type="button" onClick={() => batchVideos(id)} className="flex h-7 items-center gap-1.5 rounded-lg px-2 text-[11.5px] text-fg-2 hover:bg-white/[0.07] hover:text-fg">
        <Sparkles className="size-3.5" /> Batch Generate Videos
      </button>
    </>
  )
}
