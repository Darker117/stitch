// The panel under a selected node (Loova's in-node generator, in Stitch's kit): its references (connected pictures,
// clips, sounds; + uploads one as a connected node), the prompt with @ tags for them, and a row of pills — the model,
// the mode a model has (video), the size / length / quality, the count (pictures), every other setting, the prompt
// assistant (Enhance) — then Generate (Stop while it runs). Text nodes write with a language model, Audio nodes make
// music, a sound or speech in a voice.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useReactFlow } from '@xyflow/react'
import { AudioLines, Ban, Bookmark, Check, ChevronDown, Film, LayoutDashboard, Lightbulb, Minus, PenLine, Plus, RotateCcw, Settings2, Sparkles, Square, UserRound, WandSparkles, X } from 'lucide-react'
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
import { normalizeBoxes, type LayoutBox } from '@shared/layout'
import type { CharacterVoice, ID, ParamSpec, RecipeInfo } from '@shared/types'
import { ImageSettings } from '@/components/image-settings'
import { LayoutDialog, layoutAspect } from '@/components/layout-editor'
import { pickAndImport } from '@/components/media'
import { ModelPicker } from '@/components/model-picker'
import { NsfwBlur, useAssetIdNsfw } from '@/components/nsfw'
import { PromptField, refsFor, refContext } from '@/components/ref-tags'
import { Button } from '@/components/ui/button'
import { Segmented, Slider, Switch } from '@/components/ui/controls'
import { SearchField, Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { StatusDot } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator, Popover, Tooltip } from '@/components/ui/overlay'
import { VoicePicker } from '@/components/voice-picker'
import { SavedPromptsButton } from '@/features/generate/SavedPrompts'
import { InstallMissingButton } from '@/features/models/install'
import { errorText, streamLlm, thumbUrl } from '@/lib/api'
import { assetDescription } from '@/lib/asset-describe'
import { cn } from '@/lib/utils'
import { mergeImageParams } from '@/lib/image-settings'
import { areaLlm, defaultLlm } from '@/lib/llm'
import { cleanNegative, negativeAsk, negativeSystem } from '@/lib/negative-prompt'
import { db, useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { EDIT_IDEAS, editFrames, editRateOf, editSpeedOf, VIDEO_EDIT_RECIPE, type ClipInfo } from '@shared/video-edit'
import { etaWords, jobSeconds } from '@/lib/render-eta'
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
      onKeyDown={(e) => {
        // typing stays in the panel; Delete / Backspace on one of its buttons still deletes the node (the canvas's shortcut)
        const t = e.target as HTMLElement
        const typing = !!t.closest('input, textarea, select, [contenteditable=true]') || t.isContentEditable
        if (typing || (e.key !== 'Delete' && e.key !== 'Backspace')) e.stopPropagation()
      }}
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
function MoreSettings({ recipe, params, onParams, omit = [] }: { recipe: RecipeInfo; params: Record<string, unknown>; onParams: (patch: Record<string, unknown>) => void; omit?: string[] }): React.JSX.Element {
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
          omit={[...SIZE_KEYS, ...omit]}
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

/** What Ditto is told: its instructions are one short sentence (its own examples), never a long video prompt. */
const EDIT_SYSTEM = [
  'You write the instruction for Ditto, a model that edits a video clip from one short instruction. It keeps the clip’s motion, framing and length and changes only what the words say.',
  `Write ONE imperative sentence of at most 25 words, like Ditto’s own examples: ${EDIT_IDEAS.slice(0, 6).join(' ')}`,
  'Say exactly what changes — a look or art style, the weather or time of day, the setting or background, one thing or one piece of clothing (name its colour and material) — and never describe the motion or the rest of the clip.',
  'Reply with the instruction only — no quotes, no explanation.'
].join('\n')

/** A one-sentence reply: the first line, no quotes or heading. */
const oneLine = (s: string): string =>
  s
    .replace(/^\s*(?:instruction|edit)\s*:\s*/i, '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean)
    ?.replace(/^["“'‘]+|["”'’]+$/g, '') ?? ''

/**
 * Loova's "prompt assistant", grown into the prompt's tools (a menu): Enhance = the prompt rewritten for the model
 * (Stitch's Enhance), Write a new prompt = one made from what's connected (their descriptions, the clip being edited,
 * connected writing) or a fresh idea when nothing is, and the negative prompt written or improved for the model
 * (`lib/negative-prompt`) — or typed by hand. Video Edit gets Ditto's kind of instruction instead: one short sentence.
 * Each has Undo.
 */
function PromptTools({ kind, node, recipe, edit, onPrompt, onNegative, onShowNegative }: { kind: 'image' | 'video' | 'audio'; node: CanvasNode; recipe: RecipeInfo | undefined; edit: boolean; onPrompt: (p: string) => void; onNegative: (n: string | undefined) => void; onShowNegative: () => void }): React.JSX.Element {
  const [busy, setBusy] = useState<'prompt' | 'negative' | null>(null)
  const [undo, setUndo] = useState<{ field: 'prompt' | 'negative'; value: string } | null>(null)
  const gen = node.data.gen ?? { prompt: '', params: {} }
  const negSpec = recipe?.params.find((p) => p.key === 'negative' && p.type === 'text')
  const negative = String(gen.params.negative ?? '')
  const seconds = kind === 'video' && typeof gen.params.duration === 'number' ? gen.params.duration : undefined
  const what = kind === 'image' ? 'a picture' : kind === 'video' ? 'a video clip' : gen.audioMode === 'sound' ? 'a sound effect' : 'a piece of music'

  /** What's connected, in words: pictures / clips / sounds with their @ tags, the clip being edited, connected writing. */
  const connected = (doc: ReturnType<typeof docNow>): { text: string; clip?: string } => {
    const lines: string[] = []
    const params = recipe ? mediaRequest(doc, node, recipe).params : {}
    if (recipe) {
      const rc = refContext(refsFor(recipe, params))
      if (rc) lines.push(rc)
    }
    const clip = edit && typeof params.sourceVideo === 'string' ? params.sourceVideo : undefined
    if (clip) {
      const d = assetDescription(db.get('assets', clip))
      lines.push(d ? `The clip to edit: ${d}` : 'A clip to edit is connected (no description of it).')
    }
    const texts = inputsOf(doc, node.id).texts.map((t) => t.text.trim()).filter(Boolean)
    if (texts.length) lines.push(`Connected writing (it goes in front of the prompt):\n${texts.join('\n\n')}`)
    return { text: lines.join('\n\n'), clip }
  }

  const ask = async (field: 'prompt' | 'negative', o: { system: string; user: string; maxTokens: number; temperature: number; effort: 'off' | 'low'; clean: (s: string) => string }): Promise<void> => {
    const llm = areaLlm('canvas') ?? defaultLlm()
    if (!llm) return void toast.error('No text model', 'Add one in Connectors to use the prompt tools.')
    const before = field === 'prompt' ? gen.prompt : negative
    const put = (v: string): void => (field === 'prompt' ? onPrompt(v) : onNegative(v || undefined))
    setBusy(field)
    setUndo(null)
    try {
      const r = await streamLlm({ connectorId: llm.connectorId, model: llm.model, system: o.system, messages: [{ role: 'user', content: o.user }], maxTokens: o.maxTokens, temperature: o.temperature, effort: o.effort }, (full) => put(o.clean(full))).done
      const out = o.clean(r.text)
      put(out || before)
      if (out && out !== before) setUndo({ field, value: before })
    } catch (err) {
      put(before)
      toast.error(field === 'prompt' ? 'The prompt assistant failed' : 'Couldn’t write the negative prompt', errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const enhance = (): void => {
    const doc = docNow()
    const idea = gen.prompt.trim() || promptOf(doc, node).trim()
    if (!idea) return void toast.info('Write an idea first', 'Enhance turns it into a prompt for the model — or pick Write a new prompt.')
    if (edit) return void ask('prompt', { system: EDIT_SYSTEM, user: [connected(doc).text, `Rewrite this edit as the instruction: ${idea}`].filter(Boolean).join('\n\n'), maxTokens: 200, temperature: 0.5, effort: 'off', clean: oneLine })
    const refs = recipe ? refsFor(recipe, mediaRequest(doc, node, recipe).params) : []
    const spec = enhanceSpec(kind, idea, { seconds })
    void ask('prompt', { system: spec.system, user: [refContext(refs), idea].filter(Boolean).join('\n\n'), maxTokens: spec.maxTokens, temperature: 0.8, effort: 'low', clean: (s) => s.trim() })
  }

  const write = (): void => {
    const doc = docNow()
    const c = connected(doc)
    if (edit) {
      if (!c.clip) return void toast.info('Connect the clip first', 'The instruction is written for the clip you edit.')
      return void ask('prompt', { system: EDIT_SYSTEM, user: `${c.text}\n\nSuggest one striking edit for this clip and write it as the instruction.`, maxTokens: 200, temperature: 0.95, effort: 'off', clean: oneLine })
    }
    const idea = c.text
      ? `Come up with one vivid, specific idea for ${what} built on what's connected above, and write it as the prompt.`
      : `Come up with one vivid, original, specific idea for ${what} — surprise me — and write it as the prompt.`
    const spec = enhanceSpec(kind, idea, { seconds })
    void ask('prompt', { system: spec.system, user: [c.text, idea].filter(Boolean).join('\n\n'), maxTokens: spec.maxTokens, temperature: 1, effort: 'low', clean: (s) => s.trim() })
  }

  const writeNegative = (): void => {
    const p = promptOf(docNow(), node).trim()
    if (!p) return void toast.info('Write the prompt first', 'The negative prompt is written for it.')
    onShowNegative()
    void ask('negative', { system: negativeSystem(recipe, kind, !!negative.trim()), user: negativeAsk(p, negative), maxTokens: 700, temperature: 0.4, effort: 'off', clean: (s) => cleanNegative(s, p) })
  }

  return (
    <>
      <Menu
        side="top"
        className="w-[260px]"
        trigger={
          <button type="button" aria-label="Prompt tools" title="Prompt tools — enhance, write a prompt, the negative prompt" disabled={!!busy} className={cn(pill, 'w-[30px] justify-center px-0')}>
            {busy ? <Loader size={14} /> : <Lightbulb className="size-3.5" />}
          </button>
        }
      >
        <MenuItem icon={<WandSparkles />} onSelect={enhance} description={edit ? 'Your words as one clear instruction' : `Your idea rewritten for ${recipe?.name ?? 'this model'}`}>
          Enhance prompt
        </MenuItem>
        <MenuItem icon={<Sparkles />} onSelect={write} description={edit ? 'An edit suggested for the connected clip' : 'From what’s connected — or a fresh idea'}>
          {edit ? 'Suggest an edit' : 'Write a new prompt'}
        </MenuItem>
        {negSpec && !edit && (
          <>
            <MenuSeparator />
            <MenuItem icon={<PenLine />} onSelect={writeNegative} description={`What ${recipe?.name ?? 'the model'} should leave out`}>
              {negative.trim() ? `Improve the ${negSpec.label.toLowerCase()}` : `Write the ${negSpec.label.toLowerCase()}`}
            </MenuItem>
            <MenuItem icon={<Ban />} onSelect={onShowNegative}>
              Type a {negSpec.label.toLowerCase()}
            </MenuItem>
          </>
        )}
      </Menu>
      {undo && !busy && (
        <button type="button" aria-label="Undo the prompt tools" title={undo.field === 'prompt' ? 'Put the prompt back' : 'Put the negative prompt back'} onClick={() => ((undo.field === 'prompt' ? onPrompt(undo.value) : onNegative(undo.value || undefined)), setUndo(null))} className="flex h-[30px] items-center gap-1 px-1 text-[11px] font-semibold text-fg-2 hover:text-fg">
          <RotateCcw className="size-3" /> Undo
        </button>
      )}
    </>
  )
}

/** Layout boxes for a model that reads them (MOSS-Image, Ideogram 4, Qwen's boxed edits; others in words): the editor over the picture being edited, or on the node's shape. */
function LayoutPill({ node, recipe, spec, onBoxes }: { node: CanvasNode; recipe: RecipeInfo; spec: ParamSpec; onBoxes: (boxes: LayoutBox[]) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const params = node.data.gen?.params ?? {}
  const boxes = useMemo(() => normalizeBoxes(params.boxes), [params.boxes])
  // an editor's boxes go on the picture it edits: the first one connected
  const backdrop = useMemo(() => {
    void nodes
    void edges
    if (!spec.source) return undefined
    const src = mediaRequest(docNow(), node, recipe).params[spec.source]
    return (Array.isArray(src) ? src.find((x) => typeof x === 'string') : typeof src === 'string' ? src : undefined) as ID | undefined
  }, [spec.source, node, recipe, nodes, edges])
  const asset = useDoc('assets', backdrop)
  const aspectSpec = recipe.params.find((p) => p.key === 'aspect')
  const aspect = layoutAspect({ ...params, aspect: aspectOf(params, aspectSpec) }, asset ?? undefined)
  const needsPicture = spec.layout === 'edit' && !backdrop
  const said = boxes.length ? `${boxes.length} ${boxes.length === 1 ? 'box' : 'boxes'}` : 'Boxes'
  return (
    <>
      <button
        type="button"
        aria-label={boxes.length ? `Layout boxes: ${said}` : 'Layout boxes'}
        title={needsPicture ? 'Connect the picture to edit, then draw boxes on it' : spec.help ?? 'Draw where things and words go'}
        onClick={() => (needsPicture ? toast.info('Connect the picture first', 'The boxes are drawn on the picture this model edits.') : setOpen(true))}
        className={cn(pill, boxes.length > 0 && 'text-accent', needsPicture && 'opacity-60')}
      >
        <LayoutDashboard className="size-3.5" />
        {said}
      </button>
      <LayoutDialog open={open} onOpenChange={setOpen} value={boxes} onChange={onBoxes} mode={spec.layout ?? 'moss'} aspect={aspect} backdrop={backdrop} />
    </>
  )
}

/** The negative prompt (or a music model's "Exclude styles") under the prompt, once there is one or it's asked for. */
function NegativeRow({ spec, value, onChange, onClose }: { spec: ParamSpec; value: string; onChange: (v: string | undefined) => void; onClose: () => void }): React.JSX.Element {
  return (
    <div className="flex items-start gap-2 border-t border-line pt-2">
      <span className="label-caps shrink-0 pt-[3px] text-fg-3">{spec.label === 'Negative prompt' ? 'Negative' : spec.label}</span>
      <Textarea
        bare
        minRows={1}
        maxRows={4}
        value={value}
        onChange={(e) => onChange(e.target.value || undefined)}
        placeholder={typeof spec.default === 'string' && spec.default ? spec.default : 'What must not appear…'}
        aria-label={spec.label}
        className="text-[12px]"
      />
      <button type="button" aria-label={`Remove the ${spec.label.toLowerCase()}`} title="Remove" onClick={() => (onChange(undefined), onClose())} className="grid size-5 shrink-0 place-items-center rounded-md text-fg-3 hover:text-fg">
        <X className="size-3" />
      </button>
    </div>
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
  const layoutSpec = recipe?.params.find((p) => p.type === 'layout')
  const negSpec = mode === 'edit' ? undefined : recipe?.params.find((p) => p.key === 'negative' && p.type === 'text')
  const [negOpen, setNegOpen] = useState(false)
  const negative = typeof gen.params.negative === 'string' ? gen.params.negative : ''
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
      {negSpec && (negOpen || !!negative) && <NegativeRow spec={negSpec} value={negative} onChange={(v) => setParams({ negative: v })} onClose={() => setNegOpen(false)} />}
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
          {recipe && layoutSpec && <LayoutPill node={canvasNode} recipe={recipe} spec={layoutSpec} onBoxes={(boxes) => setParams({ boxes: boxes.length ? boxes : undefined })} />}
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
          {recipe && <MoreSettings recipe={recipe} params={gen.params} onParams={setParams} omit={negSpec ? ['negative', 'boxes'] : ['boxes']} />}
          {!voice && (
            <SavedPromptsButton
              kind={type}
              prompt={gen.prompt}
              negative={negative || undefined}
              recipeId={recipe?.id}
              onUse={(p) => updateGen(id, (g) => ({ prompt: p.prompt, params: negSpec ? (mergeImageParams(g.params, { negative: p.negative || undefined }) ?? {}) : g.params }))}
              trigger={(saved) => (
                <button type="button" aria-label="Saved prompts" title="Saved prompts — save this one, or use one again" className={cn(pill, 'w-[30px] justify-center px-0')}>
                  <Bookmark className={cn('size-3.5', saved && 'fill-current text-accent')} />
                </button>
              )}
            />
          )}
          {!voice && <PromptTools kind={type} node={canvasNode} recipe={recipe} edit={mode === 'edit'} onPrompt={(p) => updateGen(id, { prompt: p })} onNegative={(n) => setParams({ negative: n })} onShowNegative={() => setNegOpen(true)} />}
        </div>
        {recipe && !recipe.available && !recipe.runs ? <InstallMissingButton recipe={recipe} size="sm" /> : <GenerateButton node={canvasNode} label={type === 'image' ? 'Generate image' : type === 'video' ? 'Generate video' : voice ? 'Speak' : 'Generate audio'} />}
      </div>
      <Unused node={canvasNode} recipe={recipe} />
      {mode === 'edit' && recipe && <EditTime node={canvasNode} recipe={recipe} />}
    </>
  )
}

/**
 * Video Edit: about how long it takes, before it runs — it follows the clip's length (Ditto renders every frame it keeps,
 * a long clip in overlapping windows), so a long one is worth trimming first.
 */
function EditTime({ node, recipe }: { node: CanvasNode; recipe: RecipeInfo }): React.JSX.Element | null {
  const nodes = useCanvas((s) => s.nodes)
  const edges = useCanvas((s) => s.edges)
  const jobs = useGen((s) => s.jobs)
  const clipId = useMemo(() => {
    void nodes
    void edges
    const v = mediaRequest(docNow(), node, recipe).params.sourceVideo
    return typeof v === 'string' ? v : undefined
  }, [node, recipe, nodes, edges])
  const clip = useDoc('assets', clipId)
  if (!clip?.duration) return null
  const params = node.data.gen?.params ?? {}
  const info: ClipInfo = { seconds: clip.duration, width: clip.width, height: clip.height }
  const max = typeof params.maxSeconds === 'number' && params.maxSeconds > 0 ? params.maxSeconds : 20
  const f = editFrames(info, max, editRateOf(params) === '16' ? 16 : undefined)
  const secs = jobSeconds(recipe, { ...params, sourceVideoInfo: info }, Object.values(jobs))
  const long = secs > 15 * 60
  return (
    <p className={cn('-mt-1 text-[11px] leading-snug', long ? 'text-warning' : 'text-fg-3')}>
      {etaWords(secs).replace(/^about/, 'About')} for {f.seconds.toFixed(1)} s at {f.fps} fps{clip.duration > f.seconds + 0.5 ? ` (the first ${Math.round(f.seconds)} s of ${Math.round(clip.duration)} s)` : ''}
      {long ? (editSpeedOf(params) === 'quick' ? ' — trim the clip first (Edit Video) to edit less.' : ' — Quick (More settings) is about twice as fast; trimming the clip (Edit Video) helps most.') : '.'}
    </p>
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
