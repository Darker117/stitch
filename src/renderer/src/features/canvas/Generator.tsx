// The panel under a selected node (Loova's in-node generator, in Stitch's kit): its references (connected pictures,
// clips, sounds; + uploads one as a connected node), the prompt with @ tags for them, and a row of pills — the model,
// the mode a model has (video), the size / length / quality, the count (pictures), every other setting, the prompt
// assistant (Enhance) — then Generate (Stop while it runs). Text nodes write with a language model, Audio nodes make
// music, a sound or speech in a voice.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useReactFlow } from '@xyflow/react'
import { AudioLines, Check, ChevronDown, Film, Lightbulb, Minus, Plus, RotateCcw, Settings2, Sparkles, Square, UserRound, X } from 'lucide-react'
import {
  AUDIO_MODE_LABEL,
  audioRecipeMode,
  inputsOf,
  mediaRequest,
  modeFor,
  promptOf,
  ROLE_LABEL,
  VIDEO_MODE_LABEL,
  VIDEO_MODE_SHORT,
  videoModes,
  type AudioMode,
  type CanvasGen,
  type CanvasNode,
  type CanvasNodeData,
  type VideoMode
} from '@shared/canvas'
import { enhanceSpec } from '@shared/enhance'
import type { CharacterVoice, ID, ParamSpec, RecipeInfo } from '@shared/types'
import { ImageSettings } from '@/components/image-settings'
import { pickAndImport } from '@/components/media'
import { ModelPicker } from '@/components/model-picker'
import { NsfwBlur, useAssetIdNsfw } from '@/components/nsfw'
import { PromptField, refsFor, refContext } from '@/components/ref-tags'
import { Button } from '@/components/ui/button'
import { Segmented, Slider, Switch } from '@/components/ui/controls'
import { SearchField, Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { StatusDot } from '@/components/ui/misc'
import { Dialog, Popover, Tooltip } from '@/components/ui/overlay'
import { VoicePicker } from '@/components/voice-picker'
import { InstallMissingButton } from '@/features/models/install'
import { errorText, streamLlm, thumbUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { mergeImageParams } from '@/lib/image-settings'
import { areaLlm, defaultLlm } from '@/lib/llm'
import { useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { EDIT_IDEAS, VIDEO_EDIT_RECIPE } from '@shared/video-edit'
import { canRun, defaultRecipe, recipeOf, runNode, stopNode, textSuggestion } from './run'
import { addNode, connect, docNow, removeEdge, updateGen, useCanvas, type FlowNode } from './store'

const PANEL_WIDTH: Record<string, number> = { image: 640, video: 560, audio: 560, text: 520, script: 520 }

const pill = 'clay-btn flex h-[30px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-medium text-fg hover:text-fg disabled:opacity-50'

export function Generator({ id }: { id: ID }): React.JSX.Element | null {
  const node = useCanvas((s) => s.nodes.find((n) => n.id === id)) as FlowNode | undefined
  const box = useRef<HTMLDivElement>(null)
  const flow = useReactFlow()
  // The selected node's panel (and its toolbar) show whole: a node near an edge — the bottom bar, the Agent panel's
  // side — or one that grows (a wider aspect) slides the canvas just enough. Only when it opens or changes size,
  // never while the person pans or zooms.
  useEffect(() => {
    const el = box.current
    const nodeEl = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)
    if (!el) return
    let t = 0
    const fit = (): void => {
      const wrap = el.closest('.react-flow')?.getBoundingClientRect()
      if (!wrap) return
      const parts = [el, nodeEl, ...document.querySelectorAll<HTMLElement>('.react-flow__node-toolbar')].filter((x): x is HTMLElement => !!x && (x === el || x === nodeEl || (x.getAttribute('data-id') ?? '').split(' ').includes(id)))
      const rs = parts.map((x) => x.getBoundingClientRect()).filter((r) => r.width > 0)
      if (!rs.length) return
      const u = { l: Math.min(...rs.map((r) => r.left)), t: Math.min(...rs.map((r) => r.top)), r: Math.max(...rs.map((r) => r.right)), b: Math.max(...rs.map((r) => r.bottom)) }
      const area = { l: wrap.left + 16, t: wrap.top + 12, r: wrap.right - 16, b: wrap.bottom - 76 }
      // the pop-outs in the corner (the queue, Now Playing) stay over the canvas: the panel ends above one it would meet
      for (const p of document.querySelectorAll<HTMLElement>('[data-popout]')) {
        const q = p.getBoundingClientRect()
        if (q.width > 0 && q.height > 0 && q.left < u.r && q.right > u.l && q.top < wrap.bottom) area.b = Math.min(area.b, q.top - 8)
      }
      const shift = (lo: number, hi: number, min: number, max: number): number => {
        if (hi - lo > max - min) return hi > max ? hi - max : 0 // too big: the panel's end (its Generate) first
        return hi > max ? hi - max : lo < min ? lo - min : 0
      }
      const dx = shift(u.l, u.r, area.l, area.r)
      const dy = shift(u.t, u.b, area.t, area.b)
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return
      const v = flow.getViewport()
      void flow.setViewport({ ...v, x: v.x - dx, y: v.y - dy }, { duration: 260 })
    }
    const soon = (): void => {
      window.clearTimeout(t)
      t = window.setTimeout(fit, 80)
    }
    soon()
    const ro = new ResizeObserver(soon)
    ro.observe(el)
    if (nodeEl) ro.observe(nodeEl)
    return () => {
      window.clearTimeout(t)
      ro.disconnect()
    }
  }, [id]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!node) return null
  const type = node.type
  return (
    <div
      ref={box}
      className="glass-strong flex flex-col gap-3 rounded-[24px] p-4 shadow-[var(--shadow-pop)] max-md:max-w-[calc(100vw-24px)]"
      style={{ width: PANEL_WIDTH[type ?? 'image'] ?? 560 }}
      onWheel={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {type === 'text' ? <TextPanel id={id} data={node.data as CanvasNodeData} /> : type === 'script' ? <ScriptPanel id={id} data={node.data as CanvasNodeData} /> : <MediaPanel id={id} node={node} />}
    </div>
  )
}

// ———————————————————————————————————————— references ————————————————————————————————————————

/** The node's inputs as tiles: thumbnails of what's connected (× disconnects), + uploads a new connected node. */
function RefTiles({ id, kind, accept }: { id: ID; kind: string; accept: 'image' | 'video' | 'audio' }): React.JSX.Element {
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const into = edges.filter((e) => e.target === id)
  const upload = async (): Promise<void> => {
    const got = await pickAndImport(accept, true)
    const me = nodes.find((n) => n.id === id)
    if (!me || !got.length) return
    got.forEach((a, k) => {
      const type = a.kind === 'video' ? 'video' : a.kind === 'audio' ? 'audio' : 'image'
      const nid = addNode(type, { x: me.position.x - 420, y: me.position.y + k * 380 }, { assetId: a.id, takes: [a.id], source: 'upload', label: a.name.slice(0, 60), naturalWidth: a.width, naturalHeight: a.height }, { select: false })
      connect(nid, id)
    })
  }
  return (
    <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
      <Tooltip content={kind === 'video' ? 'Add a reference: a picture, a clip or a sound' : 'Upload a reference'}>
        <button type="button" onClick={() => void upload()} className="milled flex size-12 shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl text-fg-2 hover:text-fg">
          <Plus className="size-4" />
          {kind === 'video' && <span className="text-[8.5px] leading-none">Reference</span>}
        </button>
      </Tooltip>
      {into.map((e) => {
        const src = nodes.find((n) => n.id === e.source)
        if (!src || src.type === 'text') return null
        return <RefTile key={e.id} edgeId={e.id} node={src} role={e.data?.role} order={e.data?.order} />
      })}
    </div>
  )
}

function RefTile({ edgeId, node, role, order }: { edgeId: ID; node: FlowNode; role?: string; order?: number }): React.JSX.Element {
  const d = node.data as CanvasNodeData
  const asset = useDoc('assets', d.assetId)
  const nsfw = useAssetIdNsfw(d.assetId)
  return (
    <div className="group/tile relative size-12 shrink-0 overflow-hidden rounded-xl border border-line">
      {asset && (asset.kind === 'image' || asset.kind === 'video') ? (
        <NsfwBlur state={nsfw} className="size-full">
          <img src={thumbUrl(asset.kind === 'video' ? (asset.thumbPath ?? asset.path) : asset.path, 96)} alt="" className="size-full object-cover" draggable={false} />
        </NsfwBlur>
      ) : (
        <div className="flex size-full items-center justify-center bg-white/[0.03] text-fg-3">{node.type === 'audio' ? <AudioLines className="size-4" /> : node.type === 'video' ? <Film className="size-4" /> : <Plus className="size-4" />}</div>
      )}
      {(role || order) && (
        <span className="absolute inset-x-0 bottom-0 truncate bg-black/55 px-1 text-center text-[8.5px] leading-[14px] text-white">{role && role !== 'reference' ? ROLE_LABEL[role as 'first'] : order ? `#${order}` : ''}</span>
      )}
      <button type="button" aria-label="Remove reference" onClick={() => removeEdge(edgeId)} className="absolute top-0.5 right-0.5 flex size-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition group-hover/tile:opacity-100">
        <X className="size-2.5" />
      </button>
    </div>
  )
}

// ———————————————————————————————————————— pills ————————————————————————————————————————

/** Loova's model picker: search, then the models of this kind — ready ones first. */
function ModelPill({ kind, recipe, onPick, filter }: { kind: 'image' | 'video' | 'audio'; recipe: RecipeInfo | undefined; onPick: (id: string) => void; filter?: (r: RecipeInfo) => boolean }): React.JSX.Element {
  const recipes = useGen((s) => s.recipes)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const list = useMemo(() => {
    const all = recipes.filter((r) => r.kind === kind && (!filter || filter(r)))
    const words = q.toLowerCase().split(/\s+/).filter(Boolean)
    const hit = (r: RecipeInfo): boolean => words.every((w) => `${r.name} ${r.family} ${r.description}`.toLowerCase().includes(w))
    return all.filter(hit).sort((a, b) => Number(!!b.available) - Number(!!a.available))
  }, [recipes, kind, q, filter])
  const ready = list.filter((r) => r.available)
  const missing = list.filter((r) => !r.available)
  const row = (r: RecipeInfo): ReactNode => (
    <button
      key={r.id}
      type="button"
      onClick={() => (onPick(r.id), setOpen(false))}
      className={cn('flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition hover:bg-white/[0.06]', r.id === recipe?.id && 'bg-white/[0.06]')}
    >
      <span className="mt-0.5 shrink-0">
        <StatusDot state={r.available ? 'online' : 'offline'} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-fg">
          <span className="truncate">{r.name}</span>
          {r.id === recipe?.id && <Check className="size-3 shrink-0 text-accent" />}
        </span>
        <span className="line-clamp-2 text-[11px] leading-snug text-fg-3">{r.available ? r.description || r.family : 'Not installed — install it from here once picked'}</span>
      </span>
    </button>
  )
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      className="w-[340px] p-2"
      trigger={
        <button type="button" className={cn(pill, 'max-w-[220px]')}>
          <span className={cn('size-1.5 shrink-0 rounded-full', recipe?.available ? 'bg-[var(--success)]' : 'bg-fg-3')} />
          <span className="truncate">{recipe?.name ?? 'Choose a model'}</span>
          <ChevronDown className="size-3 shrink-0 text-fg-3" />
        </button>
      }
    >
      <SearchField value={q} onChange={setQ} placeholder="Search models" className="mb-2" autoFocus />
      <div className="max-h-[340px] overflow-y-auto">
        {ready.length > 0 && <div className="label-caps px-2.5 pt-1 pb-1">Ready on this PC</div>}
        {ready.map(row)}
        {missing.length > 0 && <div className="label-caps px-2.5 pt-3 pb-1">Not installed</div>}
        {missing.map(row)}
        {!list.length && <p className="px-3 py-6 text-center text-[12px] text-fg-3">No models match.</p>}
      </div>
    </Popover>
  )
}

const aspectOf = (params: Record<string, unknown>, spec: ParamSpec | undefined): string => String(params.aspect ?? spec?.default ?? '')

/** A small frame of an aspect ratio (the size popover's buttons). */
function AspectGlyph({ ratio }: { ratio: string }): React.JSX.Element {
  const [w, h] = ratio.split(':').map(Number)
  const r = w > 0 && h > 0 ? w / h : 1
  const box = r >= 1 ? { width: 16, height: Math.max(6, 16 / r) } : { width: Math.max(6, 16 * r), height: 16 }
  return <span className="block rounded-[3px] border-[1.5px] border-current" style={box} />
}

const SIZE_KEYS = new Set(['aspect', 'quality', 'videoQuality', 'duration', 'resolution'])

/** Aspect ratio, quality / resolution and length — the settings Loova keeps on its size pill. */
function SizePill({ recipe, params, onParams }: { recipe: RecipeInfo; params: Record<string, unknown>; onParams: (patch: Record<string, unknown>) => void }): React.JSX.Element | null {
  const aspect = recipe.params.find((p) => p.key === 'aspect')
  const quality = recipe.params.find((p) => (p.key === 'videoQuality' || p.key === 'quality' || p.key === 'resolution') && p.type === 'select')
  const duration = recipe.params.find((p) => p.key === 'duration' && (p.type === 'number' || p.type === 'int'))
  if (!aspect && !quality && !duration) return null
  const values = { ...Object.fromEntries(recipe.params.map((p) => [p.key, p.default])), ...params }
  const qLabel = quality ? (quality.options?.find((o) => o.value === String(values[quality.key]))?.label ?? String(values[quality.key] ?? '')).split(' · ')[0].split(' (')[0] : ''
  const dur = duration ? Number(values.duration ?? 0) : 0
  const summary = [duration && dur > 0 ? `${dur}s` : duration ? (duration.zeroLabel?.split(' (')[0] ?? 'Auto') : '', qLabel, aspect ? aspectOf(values, aspect) : ''].filter(Boolean).join(' · ')
  return (
    <Popover
      side="top"
      className="w-[340px] p-4"
      trigger={
        <button type="button" className={pill}>
          {aspect && <AspectGlyph ratio={aspectOf(values, aspect)} />}
          <span className="max-w-[150px] truncate">{summary}</span>
        </button>
      }
    >
      <div className="flex flex-col gap-4">
        {aspect && (
          <div className="flex flex-col gap-2">
            <span className="label-caps">Aspect ratio</span>
            <div className="milled grid grid-cols-5 gap-1 rounded-xl p-1">
              {(aspect.options ?? []).map((o) => {
                const on = String(values.aspect) === String(o.value)
                return (
                  <button key={o.value} type="button" onClick={() => onParams({ aspect: o.value, width: undefined, height: undefined })} className={cn('flex flex-col items-center gap-1 rounded-lg py-1.5 text-[10.5px] transition', on ? 'clay text-fg' : 'text-fg-3 hover:text-fg')}>
                    <span className="flex h-4 items-center">
                      <AspectGlyph ratio={o.value} />
                    </span>
                    {o.label}
                  </button>
                )
              })}
            </div>
          </div>
        )}
        {quality && (
          <div className="flex flex-col gap-2">
            <span className="label-caps">{quality.label}</span>
            {(quality.options?.length ?? 0) <= 5 ? (
              <Segmented size="sm" className="w-full [&>button]:flex-1" value={String(values[quality.key] ?? '')} onChange={(v) => onParams({ [quality.key]: v, width: undefined, height: undefined })} items={(quality.options ?? []).map((o) => ({ value: o.value, label: o.label.split(' · ')[0].split(' (')[0] }))} />
            ) : (
              <div className="flex flex-wrap gap-1">
                {(quality.options ?? []).map((o) => (
                  <button key={o.value} type="button" onClick={() => onParams({ [quality.key]: o.value })} className={cn('h-7 rounded-lg px-2.5 text-[11.5px]', String(values[quality.key]) === o.value ? 'clay text-fg' : 'clay-ghost text-fg-2')}>
                    {o.label.split(' · ')[0]}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {duration && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="label-caps">{duration.label}</span>
              <span className="text-[12px] text-fg-2 tabular-nums">{dur > 0 ? `${dur}s` : (duration.zeroLabel ?? 'Auto')}</span>
            </div>
            <Slider value={dur} min={duration.min ?? 0} max={duration.max ?? 15} step={duration.step ?? 1} onChange={(v) => onParams({ duration: v })} />
          </div>
        )}
      </div>
    </Popover>
  )
}

/** Every other setting the model has (checkpoint, LoRAs, sampling, hires fix…): Stitch's settings panel. */
function MoreSettings({ recipe, params, onParams }: { recipe: RecipeInfo; params: Record<string, unknown>; onParams: (patch: Record<string, unknown>) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Tooltip content="More settings">
        <button type="button" aria-label="More settings" onClick={() => setOpen(true)} className={cn(pill, 'w-[30px] justify-center px-0')}>
          <Settings2 className="size-3.5" />
        </button>
      </Tooltip>
      <Dialog open={open} onOpenChange={setOpen} title={`${recipe.name} settings`} width={480} footer={<Button variant="primary" onClick={() => setOpen(false)}>Done</Button>}>
        <ImageSettings
          kind={recipe.kind}
          fixed
          recipeId={recipe.id}
          onRecipe={() => undefined}
          params={params}
          onParams={(patch) => onParams(patch)}
          omit={[...SIZE_KEYS]}
          className="p-5 max-md:p-4"
        />
      </Dialog>
    </>
  )
}

function CountStepper({ value, onChange }: { value: number; onChange: (v: number) => void }): React.JSX.Element {
  return (
    <div className="milled flex h-[30px] shrink-0 items-center rounded-full" aria-label={`Output image number ${value} of 10`}>
      <button type="button" aria-label="Decrease image count" disabled={value <= 1} onClick={() => onChange(value - 1)} className="flex h-full w-7 items-center justify-center text-fg-2 hover:text-fg disabled:opacity-30">
        <Minus className="size-3" />
      </button>
      <span className="min-w-8 text-center text-[11.5px] text-fg tabular-nums">{value}/10</span>
      <button type="button" aria-label="Increase image count" disabled={value >= 10} onClick={() => onChange(value + 1)} className="flex h-full w-7 items-center justify-center text-fg-2 hover:text-fg disabled:opacity-30">
        <Plus className="size-3" />
      </button>
    </div>
  )
}

/** Loova's "prompt assistant": the prompt rewritten for the model by a text model (Stitch's Enhance), with Undo. */
function Assistant({ kind, node, recipe, onPrompt }: { kind: 'image' | 'video' | 'audio'; node: CanvasNode; recipe: RecipeInfo | undefined; onPrompt: (p: string) => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [undo, setUndo] = useState<string | null>(null)
  const prompt = node.data.gen?.prompt ?? ''
  const run = async (): Promise<void> => {
    const llm = areaLlm('canvas') ?? defaultLlm()
    if (!llm) return toast.error('No text model', 'Add one in Connectors to use the prompt assistant.')
    const doc = docNow()
    const idea = promptOf(doc, node).trim()
    if (!idea) return toast.info('Write an idea first', 'The assistant turns it into a prompt for the model.')
    const original = prompt
    setBusy(true)
    try {
      const refs = recipe ? refsFor(recipe, mediaRequest(doc, node, recipe).params) : []
      const spec = enhanceSpec(kind, idea, { seconds: kind === 'video' && typeof node.data.gen?.params.duration === 'number' ? node.data.gen.params.duration : undefined })
      const r = await streamLlm({ connectorId: llm.connectorId, model: llm.model, system: spec.system, messages: [{ role: 'user', content: [refContext(refs), idea].filter(Boolean).join('\n\n') }], maxTokens: spec.maxTokens, temperature: 0.8, effort: 'low' }, (full) => onPrompt(full)).done
      onPrompt(r.text.trim() || original)
      setUndo(original)
    } catch (err) {
      onPrompt(original)
      toast.error('The prompt assistant failed', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Tooltip content="Prompt assistant — rewrite the prompt for this model">
        <button type="button" aria-label="Prompt assistant" disabled={busy} onClick={() => void run()} className={cn(pill, 'w-[30px] justify-center px-0')}>
          {busy ? <Loader size={14} /> : <Lightbulb className="size-3.5" />}
        </button>
      </Tooltip>
      {undo !== null && !busy && (
        <button type="button" onClick={() => (onPrompt(undo), setUndo(null))} className="flex h-[30px] items-center gap-1 px-1 text-[11px] font-semibold text-fg-2 hover:text-fg">
          <RotateCcw className="size-3" /> Undo
        </button>
      )}
    </>
  )
}

function GenerateButton({ node, label }: { node: CanvasNode; label: string }): React.JSX.Element {
  const running = node.data.run?.status === 'running'
  const blocked = running ? undefined : canRun(node)
  if (running)
    return (
      <Tooltip content="Stop">
        <button type="button" aria-label="Stop generation" onClick={() => void stopNode(node.id)} className="clay-btn flex size-9 shrink-0 items-center justify-center rounded-full text-fg">
          <Square className="size-3.5 fill-current" />
        </button>
      </Tooltip>
    )
  return (
    <Tooltip content={blocked ?? label}>
      <button type="button" aria-label={label} onClick={() => void runNode(node.id)} className={cn('clay-accent flex size-9 shrink-0 items-center justify-center rounded-full', blocked && 'opacity-55')}>
        <Sparkles className="size-4" />
      </button>
    </Tooltip>
  )
}

// ———————————————————————————————————————— the media panel ————————————————————————————————————————

function MediaPanel({ id, node }: { id: ID; node: FlowNode }): React.JSX.Element {
  const data = node.data as CanvasNodeData
  const type = node.type as 'image' | 'video' | 'audio'
  const gen: CanvasGen = data.gen ?? { prompt: '', params: {} }
  const recipes = useGen((s) => s.recipes)
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const canvasNode = useMemo<CanvasNode>(() => ({ id, type, position: node.position, data }), [id, type, node.position, data])
  const voice = type === 'audio' && gen.audioMode === 'voice'
  const recipe = voice ? undefined : recipeOf(canvasNode, recipes)
  const mode = type === 'video' ? modeFor(recipe, gen.mode) : undefined
  // what the prompt's @ tags point at, exactly as the render will send them
  const refs = useMemo(() => {
    if (!recipe) return []
    const doc = { id: '', nodes: nodes.map((n) => ({ id: n.id, type: n.type!, position: n.position, data: n.data as CanvasNodeData })), edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, role: e.data?.role, order: e.data?.order })) }
    return refsFor(recipe, mediaRequest(doc, canvasNode, recipe).params)
  }, [recipe, nodes, edges, canvasNode])
  const setParams = (patch: Record<string, unknown>): void => updateGen(id, (g) => ({ params: mergeImageParams(g.params, patch) ?? {} }))
  const placeholder =
    type === 'image'
      ? 'Describe the picture you want — @ points at a connected one.'
      : type === 'video'
        ? mode === 'edit'
          ? 'Say what to change — “Make it a watercolor painting”, “Change her jacket to red leather”, “Make it snowy”.'
          : mode === 'text'
            ? 'Please describe your creative ideas for the video.'
            : 'Use @ to reference files. E.g., @image1 as the character, doing…'
        : voice
          ? 'What should they say?'
          : (gen.audioMode ?? 'music') === 'music'
            ? 'Describe the music you want to create…'
            : 'Describe the sound you want…'
  const lyricsSpec = recipe?.params.find((p) => p.key === 'lyrics')
  const instrumental = recipe?.params.find((p) => p.key === 'instrumental' && p.type === 'bool')
  const [custom, setCustom] = useState(() => !!gen.params.lyrics)
  return (
    <>
      {!voice && <RefTiles id={id} kind={type} accept={type === 'audio' ? 'audio' : 'image'} />}
      <PromptField
        value={gen.prompt}
        onChange={(v) => updateGen(id, { prompt: v })}
        refs={refs}
        syntax={recipe?.refSyntax}
        modelName={recipe?.name}
        placeholder={placeholder}
        rows={2}
        className="max-h-[180px] min-h-[44px] border-0 bg-transparent px-0 text-[13px] shadow-none"
      />
      {mode === 'edit' && !gen.prompt.trim() && (
        <div className="flex flex-wrap gap-1.5">
          {EDIT_IDEAS.slice(0, 6).map((idea) => (
            <button key={idea} type="button" onClick={() => updateGen(id, { prompt: idea })} className={cn(pill, 'h-7 text-[11.5px]')}>
              {idea.replace(/\.$/, '')}
            </button>
          ))}
        </div>
      )}
      {custom && lyricsSpec && (
        <Textarea value={String(gen.params.lyrics ?? '')} onChange={(e) => setParams({ lyrics: e.target.value || undefined })} placeholder="Lyrics — [Verse], [Chorus]…" className="max-h-[200px] min-h-[80px] text-[12.5px]" />
      )}
      {voice && <VoiceRow id={id} gen={gen} />}
      <div className="flex items-center gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {type === 'audio' && <AudioModePill id={id} mode={gen.audioMode ?? 'music'} />}
          {!voice && <ModelPill kind={type} recipe={recipe} onPick={(rid) => updateGen(id, { recipeId: rid })} filter={type === 'audio' ? (r) => audioRecipeMode(r) === (gen.audioMode ?? 'music') : undefined} />}
          {type === 'video' && recipe && <VideoModePill id={id} recipe={recipe} mode={mode!} />}
          {recipe && <SizePill recipe={recipe} params={gen.params} onParams={setParams} />}
          {type === 'image' && <CountStepper value={gen.count ?? 1} onChange={(v) => updateGen(id, { count: v })} />}
          {lyricsSpec && (
            <label className={cn(pill, 'cursor-pointer gap-2')}>
              Custom Mode
              <Switch size="sm" checked={custom} onChange={(v) => (setCustom(v), !v && setParams({ lyrics: undefined }))} />
            </label>
          )}
          {instrumental && (
            <label className={cn(pill, 'cursor-pointer gap-2')}>
              Instrumental
              <Switch size="sm" checked={!!(gen.params.instrumental ?? instrumental.default)} onChange={(v) => setParams({ instrumental: v })} />
            </label>
          )}
          {recipe && <MoreSettings recipe={recipe} params={gen.params} onParams={setParams} />}
          {!voice && <Assistant kind={type} node={canvasNode} recipe={recipe} onPrompt={(p) => updateGen(id, { prompt: p })} />}
        </div>
        {recipe && !recipe.available && !recipe.runs ? <InstallMissingButton recipe={recipe} size="sm" /> : <GenerateButton node={canvasNode} label={type === 'image' ? 'Generate image' : type === 'video' ? 'Generate video' : voice ? 'Speak' : 'Generate audio'} />}
      </div>
      <Unused node={canvasNode} recipe={recipe} />
    </>
  )
}

/** Inputs the chosen model / mode can't use, said quietly under the panel (Loova keeps them connected). */
function Unused({ node, recipe }: { node: CanvasNode; recipe: RecipeInfo | undefined }): React.JSX.Element | null {
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const unused = useMemo(() => {
    if (!recipe) return []
    void nodes
    void edges
    return mediaRequest(docNow(), node, recipe).unused
  }, [recipe, node, nodes, edges])
  if (!unused.length) return null
  return <p className="-mt-1 text-[11px] leading-snug text-fg-3">Not used: {unused.join(' · ')}</p>
}

function VideoModePill({ id, recipe, mode }: { id: ID; recipe: RecipeInfo; mode: VideoMode }): React.JSX.Element {
  const recipes = useGen((s) => s.recipes)
  // Video Edit is its own model (Ditto): listed with every model's modes, picking it switches the node to it — and
  // picking another mode from it goes back to the default model that makes clips
  const editor = recipes.some((r) => r.id === VIDEO_EDIT_RECIPE)
  const editing = mode === 'edit'
  const maker = editing ? defaultRecipe({ type: 'video', data: { label: '', createdAt: 0, updatedAt: 0 } }, recipes) : recipe
  const modes: VideoMode[] = [...videoModes(maker).filter((m) => m !== 'edit'), ...(editor ? (['edit'] as VideoMode[]) : [])]
  const choose = (m: VideoMode): void => updateGen(id, m === 'edit' ? { mode: 'edit', recipeId: VIDEO_EDIT_RECIPE } : editing ? { mode: m, recipeId: undefined } : { mode: m })
  const [open, setOpen] = useState(false)
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      className="w-[230px] p-1"
      trigger={
        <button type="button" className={pill}>
          {VIDEO_MODE_SHORT[mode]}
          <ChevronDown className="size-3 text-fg-3" />
        </button>
      }
    >
      {modes.map((m) => (
        <button key={m} type="button" onClick={() => (choose(m), setOpen(false))} className={cn('flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[12.5px] transition hover:bg-white/[0.06]', m === mode ? 'text-fg' : 'text-fg-2')}>
          {VIDEO_MODE_LABEL[m]}
          {m === mode && <Check className="size-3.5 text-accent" />}
        </button>
      ))}
    </Popover>
  )
}

function AudioModePill({ id, mode }: { id: ID; mode: AudioMode }): React.JSX.Element {
  return <Segmented size="sm" value={mode} onChange={(m) => updateGen(id, { audioMode: m, recipeId: undefined })} items={(['music', 'sound', 'voice'] as AudioMode[]).map((m) => ({ value: m, label: AUDIO_MODE_LABEL[m] }))} />
}

/** Voice: who speaks (a character with a voice) or a voice picked for this node, and how they say it. */
function VoiceRow({ id, gen }: { id: ID; gen: CanvasGen }): React.JSX.Element {
  const characters = useCollection('characters')
  const voiced = characters.filter((c) => c.voice && (c.voice.voiceId || c.voice.sampleAssetId || c.voice.design))
  const speaker = gen.speakerId ? characters.find((c) => c.id === gen.speakerId) : undefined
  const [pick, setPick] = useState(false)
  const [voice, setVoice] = useState<CharacterVoice | undefined>(gen.voice)
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="label-caps mr-1">Speaks</span>
        {voiced.slice(0, 8).map((c) => (
          <button key={c.id} type="button" onClick={() => updateGen(id, { speakerId: c.id, voice: undefined })} className={cn(pill, speaker?.id === c.id && 'text-accent glow-accent')}>
            <UserRound className="size-3" /> {c.name}
          </button>
        ))}
        <button type="button" onClick={() => setPick(true)} className={cn(pill, gen.voice && !speaker && 'text-accent glow-accent')}>
          {gen.voice && !speaker ? 'This node’s voice' : 'Choose a voice…'}
        </button>
      </div>
      <input
        value={String(gen.params.instructions ?? '')}
        onChange={(e) => updateGen(id, (g) => ({ params: { ...g.params, instructions: e.target.value || undefined } }))}
        placeholder="How they say it (whispering, afraid…) — optional"
        className="milled-field h-8 rounded-lg px-2.5 text-[12px]"
      />
      <Dialog
        open={pick}
        onOpenChange={setPick}
        title="Choose a voice"
        width={560}
        footer={
          <Button variant="primary" disabled={!voice} onClick={() => (updateGen(id, { voice, speakerId: undefined }), setPick(false))}>
            Use this voice
          </Button>
        }
      >
        <div className="p-5 max-md:p-4">
          <VoicePicker value={voice} onChange={setVoice} previewText={(gen.prompt || 'Hello there.').slice(0, 120)} />
        </div>
      </Dialog>
    </div>
  )
}

// ———————————————————————————————————————— text ————————————————————————————————————————

function TextPanel({ id, data }: { id: ID; data: CanvasNodeData }): React.JSX.Element {
  const gen: CanvasGen = data.gen ?? { prompt: '', params: {} }
  const llm = gen.llm ?? areaLlm('canvas')
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const node: CanvasNode = { id, type: 'text', position: { x: 0, y: 0 }, data }
  // An instruction that follows from what's connected — used when none is written (Tab takes it into the box)
  const suggestion = useMemo(() => {
    void nodes
    return textSuggestion(docNow(), id)
  }, [id, nodes, edges])
  const area = useRef<HTMLTextAreaElement>(null)
  return (
    <>
      <RefTiles id={id} kind="text" accept="image" />
      <Textarea
        ref={area}
        value={gen.prompt}
        onChange={(e) => updateGen(id, { prompt: e.target.value })}
        placeholder={suggestion || 'Ask for a brief, story beats, shot ideas, a prompt…'}
        className="max-h-[180px] min-h-[44px] border-0 bg-transparent px-0 text-[13px] shadow-none"
        onKeyDown={(e) => {
          if (e.key === 'Tab' && !gen.prompt && suggestion) {
            e.preventDefault()
            updateGen(id, { prompt: suggestion })
          }
        }}
      />
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ModelPicker value={llm} onChange={(c) => updateGen(id, { llm: c })} area="canvas" className="h-[30px] max-w-[240px] rounded-full px-2.5 text-[11.5px]" />
        </div>
        <GenerateButton node={{ ...node, data: { ...data, gen: { ...gen, prompt: gen.prompt || suggestion } } }} label="Generate" />
      </div>
    </>
  )
}

function ScriptPanel({ id, data }: { id: ID; data: CanvasNodeData }): React.JSX.Element {
  const gen: CanvasGen = data.gen ?? { prompt: '', params: {} }
  const llm = gen.llm ?? areaLlm('canvas')
  const writing = data.script?.phase === 'writing'
  return (
    <>
      <Textarea value={gen.prompt} onChange={(e) => updateGen(id, { prompt: e.target.value })} placeholder="Describe the script, characters, pacing, or additional creative requirements." className="max-h-[200px] min-h-[64px] border-0 bg-transparent px-0 text-[13px] shadow-none" />
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ModelPicker value={llm} onChange={(c) => updateGen(id, { llm: c })} area="canvas" className="h-[30px] max-w-[240px] rounded-full px-2.5 text-[11.5px]" />
        </div>
        <Tooltip content="Generate the storyboard">
          <button
            type="button"
            aria-label="Generate storyboard"
            disabled={writing}
            onClick={() => void import('./script').then((m) => m.writeScript(id))}
            className="clay-accent flex size-9 shrink-0 items-center justify-center rounded-full disabled:opacity-60"
          >
            {writing ? <Loader size={16} tone="current" /> : <Sparkles className="size-4" />}
          </button>
        </Tooltip>
      </div>
    </>
  )
}
