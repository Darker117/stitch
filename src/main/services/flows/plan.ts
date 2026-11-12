// The flow planner, pure: no Electron, no I/O. `snapshot.ts` says what every GPU holds and what's
// installed; this picks models by what the flow is for and places them so nothing loads onto a GPU
// that's already full. Unit-checked by `scripts/test-flow-planner.mjs`.
//
// Models: the user's explicit choice always wins. Text for extraction / JSON may use a smaller or
// already-loaded model when that saves real time, creative writing uses the preferred (story / default)
// model. Images follow the prompt's words (anime / manga / illustration → Anima or an Illustrious / Pony
// checkpoint; photo / realistic → Krea, Flux, Qwen; lettering → Qwen Image; references → Qwen Edit, Flux
// Klein, Kontext), LoRA families, and — unless the look must stay stable — what's already loaded.
//
// Placement: every combination of text placement × image recipe × ComfyUI instance is costed in rough
// seconds of waiting (loading, generating, making room, asking the user, running slowly) and the cheapest
// wins. Per GPU the flow's new memory must fit what's free plus what it may reclaim, in this order:
// memory that goes anyway (the ComfyUI instance swapping its own cache, llama.cpp switching models), idle
// holders the flow doesn't use (ComfyUI caches, Stitch's engines — when "make room" is on; models the
// user loaded in LM Studio / Ollama only with their OK), then taking turns (text first, released before
// the images that share its GPU). Whatever still doesn't fit runs partly from RAM — slow, and the plan
// says so. A GPU for text other than where LM Studio would put it goes through Stitch's llama.cpp engine
// loading the same GGUF: the only engine that can pick one.
//
// Music and sounds (`needs.audio`, phase 'audio') are ComfyUI renders too: the user's music model, else ACE-Step →
// YuE2 → MiniMax Music for songs and Stable Audio for sounds (one already loaded first), placed on the instance
// that costs least; on a GPU it shares with the flow's text model the two take turns (text first), and idle
// holders there make room.
import type { AutomationSettings, FlowAction, FlowDeviceView, FlowImageNeed, FlowImagePlan, FlowPhase, FlowPlan, FlowRequest, FlowTextPlan, FlowVoicePlan, ImageStyle, LlmRef } from '@shared/flows'
import { ANIME_CHECKPOINT, imageIntent, intentLabel, PHOTO_CHECKPOINT, STYLE_RANK } from '@shared/flows'
import type { GenKind, LlmKind } from '@shared/types'

const GB = 2 ** 30
const MB = 2 ** 20
/** Disk → VRAM, roughly (bytes per second). */
const LOAD_RATE = 1.2 * GB
/** Kept free on every GPU. */
const MARGIN = 0.75 * GB
/**
 * A model kept in use outside the flow (a story's own model) takes turns with a render only when the render is
 * short by more than this: a little short, ComfyUI offloads a few layers; more, letting the story model go while the
 * picture renders (it loads again for the next turn) is much quicker than rendering half from RAM.
 */
const KEEP_TURNS = 1.5 * GB

// ─── Snapshot ────────────────────────────────────────────────────────────────

export interface SnapDevice {
  /** 'local:<gpu>' or '<nodeId>:<gpu>'. */
  key: string
  label: string
  /** PC name ('This PC' here). */
  pc: string
  node?: string
  index: number
  total: number
  /** Free right now (bytes), after what the driver keeps back. */
  free: number
  online: boolean
}

export interface SnapHolder {
  /** 'llama' | 'voice' | 'comfy:<connectorId>' | 'lmstudio:<connectorId>|<model>' | 'ollama:<connectorId>|<model>' | 'strata' */
  id: string
  kind: 'llama' | 'voice' | 'comfy' | 'lmstudio' | 'ollama' | 'strata'
  label: string
  /** Bytes per device key (LM Studio / Ollama: estimated from what's unexplained on each GPU). */
  on: Record<string, number>
  busy: boolean
  /** llama: GGUF path; comfy: recipe name of its last job; lmstudio / ollama: model key. */
  model?: string
  connectorId?: string
  /** Loaded by the user (LM Studio / Ollama): unloading needs their OK. */
  user: boolean
}

export interface SnapText {
  connectorId: string
  connectorName: string
  kind: LlmKind
  /** Connector model id. */
  model: string
  name: string
  /** Runs on this PC's (or a linked PC's) hardware. */
  local: boolean
  /** GGUF file: llama.cpp models, and LM Studio models matched to their file. */
  path?: string
  /** Weights (+ vision projector). */
  bytes?: number
  kvPerToken?: number
  compute?: number
  /** Billions of parameters (active ones for mixture-of-experts). */
  params?: number
  /** Where it's loaded right now. */
  loaded?: { holderId: string }
  /** Strata: the GPUs it runs on (device keys) — it fills them when it loads. */
  devices?: string[]
}

export interface SnapComfy {
  connectorId: string
  name: string
  device?: string
  online: boolean
  /** Job kinds it takes (empty = all). */
  roles: GenKind[]
  /** Jobs queued or running on it. */
  busy: number
  /** Memory its PyTorch holds (its model cache). */
  reserved: number
  /** Its last job's recipe and model (still cached unless freed). */
  last?: { recipeId: string; model?: string }
  /** Recipes it has every model for (unset = unknown). A linked PC's ComfyUI lacking them never gets them while another has them. */
  capable?: string[]
  node?: string
  /** The linked PC's name. */
  nodeName?: string
}

export interface SnapRecipe {
  id: string
  name: string
  kind: GenKind
  mode: string
  family: string
  available: boolean
  autoNsfw?: boolean
  baseModelMatch?: string
  /** VRAM it needs with its automatic model pick (estimate). */
  need: number
  /** File its automatic pick loads. */
  autoModel?: string
  /** Checkpoint-family recipes (SDXL): installed files to pick from by intent. */
  choices?: { name: string; bytes: number; base?: string; nsfw?: boolean; need: number }[]
  estSeconds: number
  /** Takes reference images. */
  refs: boolean
}

export interface FlowSnapshot {
  devices: SnapDevice[]
  holders: SnapHolder[]
  texts: SnapText[]
  defaultLlm?: LlmRef
  comfy: SnapComfy[]
  recipes: SnapRecipe[]
  llama: {
    /** Installed and its connector enabled. */
    available: boolean
    /** Requests may load another model (Settings → Text engine). */
    autoLoad: boolean
    /** Its default context (it loads at least that). */
    ctx: number
    /** GPUs turned off for it (Settings → GPUs). */
    off: string[]
  }
  voice: {
    installed: boolean
    /** The engine runs on this PC (not a voice server elsewhere). */
    local: boolean
    /** It runs on a linked PC's GPU (Settings → GPUs): "<PC> · GPU n". */
    where?: string
    running: boolean
    gpu?: number
    cpu?: boolean
    busy: boolean
    /** GPU it picks by itself (Settings → GPUs). */
    auto?: number
    need: number
  }
  ram: { total: number; free: number }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const gb = (n: number): string => `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)} GB`
const sum = (o: Record<string, number>): number => Object.values(o).reduce((a, b) => a + b, 0)
const fileLabel = (name: string): string => name.replace(/^.*[\\/]/, '').replace(/\.(safetensors|gguf|ckpt|pt)$/i, '')
const samePath = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()

/** Seconds a reply takes on a GPU, from the model's (active) size. */
function genSeconds(t: SnapText, purpose: string): number {
  const params = t.params ?? (t.bytes ? t.bytes / (0.62 * GB) : 8)
  const tps = Math.max(6, Math.min(160, 1100 / Math.max(0.5, params)))
  const tokens = purpose === 'extract' ? 350 : purpose === 'plan' ? 900 : 700
  return tokens / tps + 0.6
}

const ANIME_FILE = ANIME_CHECKPOINT
const PHOTO_FILE = PHOTO_CHECKPOINT

interface TextOpt {
  m: SnapText
  kind: 'cloud' | 'loaded' | 'pin' | 'lmstudio' | 'ollama' | 'other'
  /** New memory per device key ('cpu' = RAM). */
  demand: Record<string, number>
  /** Memory it already holds per device (loaded). */
  holds: Record<string, number>
  devices: string[]
  need: number
  cost: number
  why: string
  slow?: boolean
  /** An LM Studio model loaded by Stitch's llama.cpp engine. */
  via?: boolean
  swapped: boolean
  holder?: SnapHolder
}

interface VisOpt {
  recipe: SnapRecipe
  model?: string
  /** What the GPU needs for the heavier of the two (text-to-image, edit). */
  need: number
  /** The text-to-image model's own need. */
  ownNeed: number
  loaded: boolean
  why: string
  edit?: { recipe: SnapRecipe; need: number; loaded: boolean; why: string }
  inst?: SnapComfy
  device?: string
  cost: number
}

interface Combo {
  text?: TextOpt
  vis?: VisOpt
  cost: number
  actions: FlowAction[]
  sequence: boolean
  notes: string[]
  slow?: boolean
}

// ─── Planner ─────────────────────────────────────────────────────────────────

export function planFlow(snap: FlowSnapshot, req: FlowRequest, cfg: AutomationSettings, id: string, now = Date.now()): FlowPlan {
  const notes: string[] = []
  const devs = snap.devices.filter((d) => d.online)
  const dev = (k: string | undefined): SnapDevice | undefined => devs.find((d) => d.key === k)
  const local = devs.filter((d) => !d.node)
  const where = (k: string): string => {
    if (k === 'cpu') return 'CPU (RAM)'
    const d = dev(k) ?? snap.devices.find((x) => x.key === k)
    return d ? (d.node ? `${d.label} on ${d.pc}` : d.label) : k
  }
  const denied = req.consent === 'denied'
  const needs = req.needs
  const holders = snap.holders
  const llamaHolder = holders.find((h) => h.kind === 'llama')
  let actionN = 0
  const act = (a: Omit<FlowAction, 'id'>): FlowAction => ({ id: `a${++actionN}`, ...a })

  /** A hardware setting naming a device that isn't there falls back to Auto (and says so). */
  const hw = (v: string, role: string, cpuOk: boolean, localOnly = false): string => {
    if (!v || v === 'auto') return 'auto'
    if (v === 'cpu') return cpuOk ? 'cpu' : 'auto'
    const d = dev(v)
    if (!d || (localOnly && d.node)) {
      notes.push(`${role}: the GPU picked in Settings → Automations isn't available right now — using Auto.`)
      return 'auto'
    }
    return v
  }
  const hwText = needs.text ? hw(cfg.text, 'Text', true) : 'auto'
  const hwImages = needs.image || needs.edit || needs.video || needs.audio ? hw(cfg.images, 'Images', false) : 'auto'
  const hwVoice = needs.voice ? hw(cfg.voice, 'Voice', true, true) : 'auto'

  // ── Images: recipe choice by intent ──
  const intentText = [needs.image?.intent, needs.edit?.intent, needs.video?.intent, req.prompt].filter(Boolean).join('\n')
  const intent = imageIntent(intentText)
  const intentWhy = intentLabel(intent.style, intent.lettering)
  const recipes = snap.recipes

  /** The SDXL checkpoint for the intent: Illustrious / NoobAI / Pony for anime, a photoreal one for photos. */
  const pickFile = (r: SnapRecipe, style: ImageStyle | undefined): { name?: string; need: number; why: string; fit: boolean } => {
    const list = r.choices ?? []
    const auto = { need: r.need, why: '', fit: true }
    if (!list.length) return auto
    const anime = (c: { name: string; base?: string }): boolean => ANIME_FILE.test(`${c.base ?? ''} ${c.name}`)
    const photo = (c: { name: string; base?: string }): boolean => PHOTO_FILE.test(c.name) && !anime(c)
    const pool = style === 'anime' ? list.filter(anime) : style === 'photo' ? list.filter(photo) : list.filter((c) => !photo(c))
    if (!pool.length) return { ...auto, fit: style !== 'anime' && style !== 'photo' }
    const best = [...pool].sort((a, b) => Number(!!a.nsfw) - Number(!!b.nsfw) || Number(/illustrious/i.test(`${b.base} ${b.name}`)) - Number(/illustrious/i.test(`${a.base} ${a.name}`)))[0]
    const why = `${fileLabel(best.name)}${style === 'anime' ? ` (${best.base ?? 'anime checkpoint'})` : style === 'photo' ? ' (photoreal checkpoint)' : ''}`
    return { name: best.name === r.autoModel ? undefined : best.name, need: best.need, why, fit: true }
  }

  const TABLES = STYLE_RANK
  const EDIT: Record<string, number> = { 'qwen21-edit': 0, 'flux2-klein': 2, 'minimax-h3-image': 3, 'flux-kontext': 4 }

  interface Ranked {
    r: SnapRecipe
    penalty: number
    model?: string
    need: number
    why: string
  }

  const loraBonus = (r: SnapRecipe, bases: string[] | undefined): number => {
    if (!bases?.length || !r.baseModelMatch) return 0
    let re: RegExp
    try {
      re = new RegExp(r.baseModelMatch, 'i')
    } catch {
      return 0
    }
    const n = bases.filter((b) => re.test(b)).length
    return n ? -Math.min(20, 12 * n) : 0
  }

  const rankImage = (need: FlowImageNeed, edit: boolean): Ranked[] => {
    if (need.recipeId) {
      const r = recipes.find((x) => x.id === need.recipeId)
      if (!r) return []
      if (!r.available) notes.push(`${r.name} (your choice) isn't ready — missing models, or ComfyUI is off.`)
      const pick = need.model ? r.choices?.find((c) => c.name === need.model) : undefined
      return [{ r, penalty: 0, model: need.model || undefined, need: pick?.need ?? r.need, why: 'your choice' }]
    }
    const table = edit ? EDIT : TABLES[intent.style ?? 'none']
    const out: Ranked[] = []
    for (const r of recipes) {
      if (!r.available || r.kind !== 'image') continue
      if (edit ? !r.refs : r.mode !== 'text' && r.id !== 'flux2-klein' && r.id !== 'minimax-h3-image') continue
      let penalty = table[r.id] ?? (edit ? 6 : 10)
      if (!edit && intent.lettering && r.id === 'qwen21-t2i') penalty = Math.min(penalty, 1)
      if (r.autoNsfw) penalty += 8
      const lb = loraBonus(r, need.loraBases)
      penalty += lb
      const file = edit ? undefined : pickFile(r, intent.style)
      if (file && !file.fit) penalty += 16
      const why = edit
        ? penalty <= 0.5
          ? 'keeps faces from references best'
          : 'takes reference images'
        : lb < 0
          ? `fits your LoRAs (${r.family})`
          : intentWhy
            ? `${intentWhy} → ${r.family}${file?.why ? ` · ${file.why}` : ''}`
            : `the default for new images${file?.why ? ` · ${file.why}` : ''}`
      out.push({ r, penalty, model: file?.name, need: file?.need ?? r.need, why })
    }
    return out.sort((a, b) => a.penalty - b.penalty)
  }

  const imageRanked = needs.image ? rankImage(needs.image, false) : []
  const editRanked = needs.edit ? rankImage(needs.edit, true) : []
  if (needs.image && !imageRanked.length) notes.push('No text-to-image model is ready — start ComfyUI and check Models.')
  if (needs.edit && !editRanked.length) notes.push('No edit model (Qwen Image Edit, Flux 2 Klein, Kontext) is ready — sheets and edits need one.')

  // ComfyUI instances that take this kind of job (the Images setting pins them).
  const eligible = (kind: GenKind): SnapComfy[] => snap.comfy.filter((c) => c.online && (!c.roles.length || c.roles.includes(kind)))
  // Has every file for these recipes (unknown counts as yes). One that lacks them — a linked PC before its
  // copies — is never planned while another instance has them; if none has, the plan says what to copy where.
  const canRun = (inst: SnapComfy | undefined, ...ids: string[]): boolean => !inst?.capable || ids.every((id) => inst.capable!.includes(id))
  const able = (list: SnapComfy[], ...ids: string[]): SnapComfy[] => {
    const ok = list.filter((i) => canRun(i, ...ids))
    return ok.length ? ok : list
  }
  const lacking = (inst: SnapComfy | undefined, name: string): void => {
    if (inst?.capable) notes.push(`${name} isn't on ${inst.nodeName ?? inst.name} yet — copy it there (Settings → Computers → Models) or run it on this PC. The render waits until then.`)
  }
  const pinnedInst = (list: SnapComfy[]): SnapComfy[] => {
    if (hwImages === 'auto') return list
    const on = list.filter((c) => c.device === hwImages)
    if (!on.length && list.length) notes.push(`Images: no ComfyUI runs on ${where(hwImages)} — using Auto (Settings → GPUs starts one per GPU).`)
    return on.length ? on : list
  }
  const imageInsts = pinnedInst(eligible('image'))
  const isLoaded = (inst: SnapComfy | undefined, r: SnapRecipe, model: string | undefined): boolean =>
    !!inst?.last && inst.last.recipeId === r.id && (!model || !inst.last.model || inst.last.model === model) && inst.reserved > GB

  const loadedMatters = cfg.preferLoaded && !needs.image?.stable && !needs.edit?.stable
  const visOpts: VisOpt[] = []
  if (imageRanked.length || editRanked.length) {
    const top = (list: Ranked[], n: number): (Ranked | undefined)[] => (list.length ? list.slice(0, loadedMatters ? n : 1) : [undefined])
    const insts: (SnapComfy | undefined)[] = imageInsts.length ? imageInsts : [undefined]
    const count = Math.max(1, needs.image?.count ?? needs.edit?.count ?? 1)
    for (const first of top(imageRanked, 3)) {
      for (const ed of top(editRanked, 2)) {
        const main = first ?? ed
        if (!main) continue
        const both = !!first && !!ed
        const ids = both ? [main.r.id, ed!.r.id] : [main.r.id]
        const pool: (SnapComfy | undefined)[] = imageInsts.length ? able(imageInsts, ...ids) : insts
        for (const inst of pool) {
          const loaded = isLoaded(inst, main.r, main.model)
          const eLoaded = both ? isLoaded(inst, ed!.r, undefined) : loaded
          const capable = canRun(inst, ...ids)
          let cost = main.penalty * 6 + (loaded && loadedMatters ? 0 : main.need / LOAD_RATE) + (inst ? inst.busy * 15 : 0) + (inst?.node ? 3 : 0) + (capable ? 0 : 60) + (main.r.estSeconds * count) / 10
          if (!loadedMatters && loaded) cost -= main.need / LOAD_RATE / 2
          if (both) cost += ed!.penalty * 4 + (eLoaded && loadedMatters ? 0 : (ed!.need / LOAD_RATE) * 0.6)
          visOpts.push({
            recipe: main.r,
            model: main.model,
            need: both ? Math.max(main.need, ed!.need) : main.need,
            ownNeed: main.need,
            loaded: loaded && (!both || !!eLoaded),
            why: main.why,
            edit: both ? { recipe: ed!.r, need: ed!.need, loaded: !!eLoaded, why: ed!.why } : undefined,
            inst,
            device: inst?.device,
            cost
          })
        }
      }
    }
  }

  // ── Text: model choice and placements ──
  const tn = needs.text
  const calls = tn ? (tn.calls ?? (tn.purpose === 'extract' ? 3 : 1)) : 0
  const findText = (r: LlmRef | undefined): SnapText | undefined => (r ? snap.texts.find((t) => t.connectorId === r.connectorId && t.model === r.model) : undefined)
  const preferRef = tn ? (tn.llm ?? tn.prefer ?? snap.defaultLlm) : undefined
  let preferred = findText(preferRef)
  if (tn && preferRef && !preferred) {
    // Not in the snapshot (a model its server didn't list): used as is, placement unknown.
    preferred = { connectorId: preferRef.connectorId, connectorName: preferRef.connectorId, kind: 'openai-compatible', model: preferRef.model, name: preferRef.model.replace(/^.*[\\/]/, ''), local: false }
  }
  const textCands: { m: SnapText; preferred: boolean }[] = []
  if (tn) {
    if (preferred) textCands.push({ m: preferred, preferred: true })
    if (!tn.llm && tn.purpose === 'extract') {
      const good = (t: SnapText): boolean => t.local && !!t.bytes && (t.params ?? t.bytes / (0.62 * GB)) >= 3.5 && !/embed|rerank|whisper|clip|ocr|guard/i.test(`${t.model} ${t.name}`)
      const loaded = cfg.preferLoaded ? snap.texts.filter((t) => t.loaded && good(t)) : []
      const small = snap.texts.filter((t) => !t.loaded && good(t) && (t.params ?? 99) <= 14 && (t.bytes ?? 0) <= 10 * GB)
      for (const t of [...loaded, ...small]) if (!textCands.some((c) => c.m === t)) textCands.push({ m: t, preferred: false })
    }
    if (!textCands.length) {
      const any = snap.texts.find((t) => t.loaded) ?? snap.texts.find((t) => t.local)
      if (any) textCands.push({ m: any, preferred: true })
      else notes.push('No text model is set up — add LM Studio, Ollama, llama.cpp or a cloud provider under Connectors.')
    }
  }

  const wantCtx = Math.max(tn?.context ?? 4096, 2048)
  const llamaCtx = Math.max(wantCtx, snap.llama.ctx)
  const needOf = (m: SnapText, ctx: number): number => (m.bytes ?? 4 * GB) + (m.kvPerToken ?? 128 * 1024) * ctx + (m.compute ?? 0.5 * GB)
  const off = new Set(snap.llama.off)

  const textOptions = (m: SnapText, isPreferred: boolean): TextOpt[] => {
    const purpose = tn!.purpose
    const out: TextOpt[] = []
    const base = isPreferred ? 0 : 4 + ((m.params ?? 8) < 6 ? 3 : 0)
    const swapped = !isPreferred
    if (!m.local) {
      const other = m.kind === 'openai-compatible'
      out.push({ m, kind: other ? 'other' : 'cloud', demand: {}, holds: {}, devices: [], need: 0, cost: base + calls * 3, why: other ? `${m.name} runs on its own server` : `${m.name} runs at ${m.connectorName} — no local memory needed`, swapped })
      return out
    }
    const gen = calls * genSeconds(m, purpose)
    const holder = m.loaded ? holders.find((h) => h.id === m.loaded!.holderId) : undefined
    if (holder) {
      const on = Object.fromEntries(Object.entries(holder.on).filter(([, n]) => n > 256 * MB))
      const devices = Object.keys(on)
      const ok = hwText === 'auto' || (hwText !== 'cpu' && devices.length === 1 && devices[0] === hwText)
      const inWhat = holder.kind === 'lmstudio' ? ' in LM Studio' : holder.kind === 'ollama' ? ' in Ollama' : holder.kind === 'llama' ? ' in Stitch’s llama.cpp engine' : holder.kind === 'strata' ? ' in Strata' : ''
      if (ok) out.push({ m, kind: 'loaded', demand: {}, holds: on, devices, need: 0, cost: base + gen, why: `already loaded${inWhat}`, swapped, holder })
    }
    const friction = isPreferred || holder ? 0 : 10
    const load = (m.bytes ?? 4 * GB) / LOAD_RATE
    const inLlama = llamaHolder && samePath(llamaHolder.model, m.path)
    const llamaOk = snap.llama.available && !!m.path && (m.kind === 'llamacpp' || m.kind === 'lmstudio') && (snap.llama.autoLoad || !!inLlama)
    const reroute = m.kind === 'lmstudio'
    // Loaded in LM Studio and no hardware asked for: use that instance (loading it twice wastes a GPU).
    // A model kept in use outside the flow (a story's turns go to LM Studio) is never loaded a second time.
    const kept = !!tn!.keep && isPreferred && reroute
    if (llamaOk && !(reroute && holder && hwText === 'auto') && !kept) {
      const n = needOf(m, llamaCtx)
      const pool = devs.filter((d) => (hwText === 'auto' ? !off.has(d.key) : hwText === d.key))
      for (const d of pool) {
        if (holder?.kind === 'llama' && out.some((o) => o.kind === 'loaded' && o.devices.length === 1 && o.devices[0] === d.key)) continue
        out.push({
          m,
          kind: 'pin',
          demand: { [d.key]: n },
          holds: {},
          devices: [d.key],
          need: n,
          cost: base + friction + load + gen * (d.node ? 1.4 : 1) + (d.node ? 3 : 0) + (reroute ? 2 : 0),
          why: reroute ? `LM Studio can’t pick a GPU, so Stitch’s llama.cpp engine loads the same file on ${where(d.key)}` : `on ${where(d.key)}`,
          via: reroute,
          swapped
        })
      }
      // Too big for any one GPU of this PC: across them.
      const spread = hwText === 'auto' ? local.filter((d) => !off.has(d.key)) : []
      if (spread.length > 1 && !spread.some((d) => d.free - MARGIN >= n)) {
        const room = spread.reduce((a, d) => a + Math.max(0, d.free - MARGIN), 0) || 1
        const names = spread.map((d) => where(d.key)).join(' + ')
        out.push({
          m,
          kind: 'pin',
          demand: Object.fromEntries(spread.map((d) => [d.key, (n * Math.max(0, d.free - MARGIN)) / room])),
          holds: {},
          devices: spread.map((d) => d.key),
          need: n,
          cost: base + friction + load + gen * 1.15 + (reroute ? 2 : 0),
          why: reroute ? `LM Studio can’t pick GPUs, so Stitch’s llama.cpp engine splits the same file over ${names}` : `split over ${names}`,
          via: reroute,
          swapped
        })
      }
      if (hwText === 'auto' || hwText === 'cpu') {
        const ramNeed = (m.bytes ?? 4 * GB) + (m.kvPerToken ?? 128 * 1024) * llamaCtx
        if (hwText === 'cpu' || ramNeed < snap.ram.free * 0.8)
          out.push({
            m,
            kind: 'pin',
            demand: { cpu: ramNeed },
            holds: {},
            devices: ['cpu'],
            need: ramNeed,
            cost: base + friction + load * 1.5 + gen * 8 + 5,
            why: hwText === 'cpu' ? 'on the CPU, as set in Settings → Automations — slow' : `on the CPU — slow (${gb(ramNeed)} in RAM)`,
            slow: true,
            via: reroute,
            swapped
          })
      }
    } else if (hwText !== 'auto' && !holder && isPreferred && !kept) {
      notes.push(
        !snap.llama.available
          ? `Text: putting ${m.name} on ${hwText === 'cpu' ? 'the CPU' : where(hwText)} needs Stitch’s llama.cpp engine (Settings → Text engine) — ${m.kind === 'lmstudio' ? 'LM Studio places it itself' : 'its server places it'}.`
          : !m.path
            ? `Text: ${m.name} isn't a GGUF file Stitch can load itself — its server places it.`
            : 'Text: automatic model loading is off in Settings → Text engine.'
      )
    }
    if ((hwText === 'auto' || !llamaOk || kept) && !holder) {
      const n = needOf(m, wantCtx)
      if (m.kind === 'lmstudio') {
        // LM Studio spreads a model over every GPU by default.
        const share = n / Math.max(1, local.length)
        out.push({ m, kind: 'lmstudio', demand: Object.fromEntries(local.map((d) => [d.key, share])), holds: {}, devices: local.map((d) => d.key), need: n, cost: base + friction + load + gen, why: 'LM Studio loads it (spread over your GPUs)', swapped })
      } else if (m.kind === 'ollama') {
        const best = [...local].sort((a, b) => b.free - a.free)[0]
        out.push({ m, kind: 'ollama', demand: best ? { [best.key]: n } : {}, holds: {}, devices: best ? [best.key] : [], need: n, cost: base + friction + load + gen, why: 'Ollama loads it on the GPU with the most room', swapped })
      } else if (m.kind === 'llamacpp' && !llamaOk) {
        if (isPreferred) notes.push(`${m.name} isn't loaded and automatic model loading is off in Settings → Text engine.`)
      } else if (m.kind === 'strata') {
        // Strata takes what's free on its GPUs when it loads (its expert cache adapts): pictures on those GPUs take turns.
        const keys = (m.devices?.length ? m.devices : local.map((d) => d.key)).filter((k) => dev(k))
        const demand = Object.fromEntries(keys.map((k) => [k, Math.max(2 * GB, dev(k)!.free - MARGIN)]))
        out.push({ m, kind: 'other', demand, holds: {}, devices: keys, need: sum(demand), cost: base + friction + 25 + gen, why: 'Strata loads it on its GPUs (it fills what’s free)', swapped })
      } else if (m.kind !== 'llamacpp') {
        out.push({ m, kind: 'other', demand: {}, holds: {}, devices: [], need: 0, cost: base + gen + 5, why: `${m.connectorName} places it itself`, swapped })
      }
    }
    return out
  }

  const textOpts: TextOpt[] = tn ? textCands.flatMap((c) => textOptions(c.m, c.preferred)) : []

  // ── Making room ──
  const freeCost = (h: SnapHolder, bytes: number): { cost: number; ask: boolean } | null => {
    if (!cfg.makeRoom) return null
    if (h.user) {
      if (denied) return null
      return cfg.unloadUserModels ? { cost: 4 + bytes / LOAD_RATE / 2, ask: false } : { cost: 22 + bytes / LOAD_RATE / 2, ask: true }
    }
    // Its model loads again the next time it renders.
    if (h.kind === 'comfy') return { cost: 1.5 + (h.busy ? 8 : 0) + bytes / LOAD_RATE / 2, ask: false }
    if (h.busy) return null
    if (h.kind === 'llama') return { cost: 3 + bytes / LOAD_RATE / 2, ask: false }
    // Strata loads again in a minute or so (tens of GB back into RAM): worth it only when nothing cheaper frees the room.
    if (h.kind === 'strata') return { cost: 30 + bytes / LOAD_RATE, ask: false }
    return { cost: 1.5, ask: false }
  }
  const freeAction = (h: SnapHolder, phase: FlowAction['phase'], bytes: number, ask: boolean): FlowAction => {
    const [, rest = ''] = h.id.split(/:(.*)/s)
    const [conn, model] = rest.split('|')
    switch (h.kind) {
      case 'comfy':
        return act({ kind: 'comfy-free', phase, target: conn, label: `Free ${h.label}${h.model ? ` (${h.model})` : ''}`, bytes })
      case 'llama':
        return act({ kind: 'llama-stop', phase, label: `Stop Stitch’s llama.cpp engine${h.model ? ` (${fileLabel(h.model)})` : ''}`, bytes })
      case 'voice':
        return act({ kind: 'voice-unload', phase, target: conn || undefined, label: 'Unload the voice engine’s models', bytes })
      case 'lmstudio':
        return act({ kind: 'lmstudio-unload', phase, target: conn, model, label: `Unload ${h.label} from LM Studio`, bytes, ask })
      case 'ollama':
        return act({ kind: 'ollama-unload', phase, target: conn, model, label: `Unload ${h.label} from Ollama`, bytes, ask })
      case 'strata':
        return act({ kind: 'strata-unload', phase, target: h.connectorId, model: h.model, label: `Unload Strata${h.model ? ` (${h.model})` : ''} — it loads again on its next request`, bytes, ask })
    }
  }

  const evaluate = (to: TextOpt | undefined, vo: VisOpt | undefined): Combo => {
    let cost = (to?.cost ?? 0) + (vo?.cost ?? 0)
    const actions: FlowAction[] = []
    const cnotes: string[] = []
    let sequence = false
    let slow = to?.slow
    const taken = new Set<string>()
    // What unloading a holder gives back on every GPU it spans (LM Studio spreads over all of them).
    const credit: Record<string, number> = {}
    const keys = new Set<string>([...Object.keys(to?.demand ?? {}), ...(vo?.device ? [vo.device] : [])].filter((k) => k !== 'cpu'))
    if (to?.demand.cpu && to.demand.cpu > snap.ram.free * 0.9) {
      cost += 40
      cnotes.push(`${to.m.name} needs about ${gb(to.demand.cpu)} of RAM and ${gb(snap.ram.free)} is free — Windows may page to disk.`)
    }
    for (const k of keys) {
      const d = dev(k)
      if (!d) continue
      const textNeed = to?.demand[k] ?? 0
      const textHolds = to?.kind === 'loaded' ? (to.holds[k] ?? 0) : 0
      const visHere = !!vo && vo.device === k
      const visNeed = visHere && !vo!.loaded ? vo!.need : 0
      if (textNeed + visNeed <= 0) continue
      // The instance's own cache: another model it swaps out itself (or, loaded, the flow's model).
      const reserve = visHere ? (vo!.inst?.reserved ?? 0) : 0
      // llama.cpp switching to the flow's model drops the one it holds.
      const swap = to?.kind === 'pin' && llamaHolder && !samePath(llamaHolder.model, to.m.path) ? (llamaHolder.on[k] ?? 0) : 0
      const credited = credit[k] ?? 0
      const room = d.free + (visHere && !vo!.loaded ? reserve : 0) + swap + credited
      let deficit = textNeed + visNeed + MARGIN - room
      if (deficit <= 0) continue
      // Idle holders on this GPU the flow doesn't use, cheapest per GB first.
      const pool: { h: SnapHolder; bytes: number; cost: number; ask: boolean }[] = []
      for (const h of holders) {
        const bytes = h.on[k] ?? 0
        if (bytes < 256 * MB || taken.has(h.id)) continue
        if (visHere && h.id === `comfy:${vo!.inst?.connectorId}`) continue
        if (to?.holder && h.id === to.holder.id) continue
        if (h.kind === 'llama' && to?.kind === 'pin') continue
        const c = freeCost(h, bytes)
        if (c) pool.push({ h, bytes, ...c })
      }
      pool.sort((a, b) => a.cost / (a.bytes / GB) - b.cost / (b.bytes / GB))
      let extra = 0
      const picked: typeof pool = []
      for (const f of pool) {
        if (deficit <= 0) break
        picked.push(f)
        deficit -= f.bytes
        extra += f.bytes
      }
      // Room is made when the phase that needs it starts (a task that only reads never frees image caches).
      const when: FlowAction['phase'] = visNeed > 0 ? (textNeed > 0 ? 'start' : 'images') : 'text'
      const commit = (): void => {
        for (const f of picked) {
          taken.add(f.h.id)
          cost += f.cost
          actions.push(freeAction(f.h, when, sum(f.h.on), f.ask))
          for (const [dk, b] of Object.entries(f.h.on)) if (dk !== k) credit[dk] = (credit[dk] ?? 0) + b
        }
      }
      if (deficit <= 0) {
        commit()
        continue
      }
      // Taking turns on this GPU: the text steps first, their model released before the images. A model that stays
      // in use outside the flow (a story's) only when the picture is really short: it loads again for the next turn.
      const kept = !!tn?.keep && !to?.swapped
      if (visHere && (textNeed > 0 || textHolds > 0) && (!kept || deficit > KEEP_TURNS)) {
        const holdUser = to?.kind === 'loaded' && !!to.holder?.user && textHolds > 0
        const canRelease = !holdUser || (!denied && cfg.makeRoom)
        const base = d.free + extra + swap + credited
        // Text phase: ComfyUI's cache may be freed for it.
        const freeInText = textNeed + MARGIN > base
        const textOk = textNeed + MARGIN <= base + reserve
        // Images phase: the text model is gone; the image model loads unless it stayed cached.
        const imgOk = vo!.loaded && !freeInText ? true : vo!.need + MARGIN <= base + reserve + textHolds
        // Freeing ComfyUI's cache for the text phase is making room too.
        if (textOk && imgOk && canRelease && (!freeInText || cfg.makeRoom)) {
          commit()
          sequence = true
          cost += 6 + (freeInText && vo!.loaded ? vo!.need / LOAD_RATE : 0) + (textNeed > 0 && calls > 1 ? textNeed / LOAD_RATE : 0) + (holdUser && !cfg.unloadUserModels ? 20 : 0)
          // A kept model loads again for every turn, and a turn waits for the picture.
          if (kept) cost += ((to!.m.bytes ?? 4 * GB) / LOAD_RATE) * 1.5 + 8
          if (freeInText && vo!.inst && reserve > 256 * MB) actions.push(act({ kind: 'comfy-free', phase: 'text', target: vo!.inst.connectorId, label: `Free ${vo!.inst.name} for the text steps`, bytes: reserve }))
          actions.push(
            act({
              kind: 'text-release',
              phase: 'images',
              target: to!.kind === 'pin' ? 'llamacpp' : to!.m.connectorId,
              model: to!.kind === 'pin' ? to!.m.path : to!.m.model,
              devices: [k],
              label: `Release ${to!.m.name} before the images on ${where(k)}`,
              bytes: textNeed || textHolds,
              ask: holdUser && !cfg.unloadUserModels
            })
          )
          cnotes.push(
            kept
              ? `${to!.m.name} and the pictures take turns on ${where(k)}: it's let go while a picture renders and loads again for the next turn.`
              : `Text and images take turns on ${where(k)}: the text steps run first, then ${to!.m.name} is released for the images.`
          )
          continue
        }
      }
      // Whatever is left runs partly from RAM.
      commit()
      if (textNeed > 0 && to?.kind === 'pin') {
        cost += 30 + (deficit / GB) * 6
        slow = true
        cnotes.push(`${to.m.name} doesn't fully fit on ${where(k)} — llama.cpp runs about ${gb(Math.min(deficit, textNeed))} of it from RAM (slower).`)
      } else if (visNeed > 0) {
        cost += 80 + (deficit / GB) * 10
        cnotes.push(`${vo!.recipe.name} needs about ${gb(vo!.need)} and ${where(k)} is short by ${gb(deficit)} — ComfyUI swaps parts to RAM (slow) or may run out of memory.${cfg.makeRoom ? '' : ' Turn on “Make room automatically” in Settings → Automations.'}`)
      } else if (textNeed > 0) {
        cost += 50 + (deficit / GB) * 8
        slow = true
        cnotes.push(`${to?.m.name ?? 'The text model'} may not fit on ${where(k)} — its server offloads part of it to RAM (slower).`)
      }
    }
    return { text: to, vis: vo, cost, actions, sequence, notes: cnotes, slow }
  }

  // ── Search ──
  // Optional text (maybe never used) shouldn't push the images around: its own cost counts a little.
  const score = (c: Combo): number => (tn?.optional && c.text ? c.cost - c.text.cost * 0.7 : c.cost)
  const tList: (TextOpt | undefined)[] = textOpts.length ? textOpts : [undefined]
  const vList: (VisOpt | undefined)[] = visOpts.length ? visOpts : [undefined]
  let best: Combo | undefined
  let bestPreferred: Combo | undefined
  for (const t of tList) {
    for (const v of vList) {
      const c = evaluate(t, v)
      if (!best || score(c) < score(best) - 1e-9) best = c
      if (!t?.swapped && (!bestPreferred || score(c) < score(bestPreferred) - 1e-9)) bestPreferred = c
    }
  }
  // Another text model only when it saves real time over the preferred one.
  if (best?.text?.swapped && bestPreferred?.text) {
    const saved = score(bestPreferred) - score(best)
    if (saved < Math.max(10, 0.45 * score(bestPreferred))) best = bestPreferred
  }
  const chosen: Combo = best ?? { cost: 0, actions: [], sequence: false, notes: [] }
  notes.push(...chosen.notes)
  const actions = [...chosen.actions]
  const sequence: FlowPhase[] = chosen.sequence ? ['text', 'images'] : []

  // ── Text plan ──
  let text: FlowTextPlan | undefined
  const to = chosen.text
  if (to) {
    const m = to.m
    const engine: FlowTextPlan['engine'] = to.kind === 'pin' ? 'llamacpp' : m.kind === 'strata' ? 'strata' : to.kind === 'cloud' ? 'cloud' : to.kind === 'other' ? 'other' : m.kind === 'llamacpp' ? 'llamacpp' : m.kind === 'lmstudio' ? 'lmstudio' : m.kind === 'ollama' ? 'ollama' : 'other'
    const via = to.kind === 'pin' && !!to.via
    const whereText = to.devices.length ? to.devices.map(where).join(' + ') : to.kind === 'cloud' ? m.connectorName : m.connectorName
    const swappedWhy = to.swapped && preferred ? ` — quicker than ${preferred.name} for this` : ''
    text = {
      connectorId: via ? 'llamacpp' : m.connectorId,
      model: via ? m.path! : m.model,
      name: m.name,
      engine,
      where: whereText,
      devices: to.devices.length ? to.devices : undefined,
      loaded: to.kind === 'loaded',
      swapped: to.swapped || undefined,
      via: via ? { connectorId: m.connectorId, model: m.model, name: m.name } : undefined,
      bytes: to.need || sum(to.holds) || m.bytes,
      slow: chosen.slow || to.slow || undefined,
      reason: `${to.why}${swappedWhy}`
    }
    // The llama.cpp engine loads the flow's model on the planned devices only (and keeps it there).
    if (to.kind === 'pin' && m.path) actions.unshift(act({ kind: 'llama-pin', phase: 'start', target: 'llamacpp', model: m.path, devices: to.devices, label: `Load ${m.name} on ${whereText} with Stitch’s llama.cpp engine`, bytes: to.need }))
    else if (to.kind === 'loaded' && to.holder?.kind === 'llama' && m.path && to.devices.length) actions.unshift(act({ kind: 'llama-pin', phase: 'start', target: 'llamacpp', model: m.path, devices: to.devices, label: `Keep ${m.name} on ${whereText}` }))
  }

  // ── Image plans ──
  const vo = chosen.vis
  const imagePlan = (r: SnapRecipe, model: string | undefined, loaded: boolean, need: number, why: string): FlowImagePlan => ({
    recipeId: r.id,
    recipeName: r.name,
    family: r.family,
    model,
    connectorId: vo!.inst?.connectorId,
    device: vo!.device,
    where: vo!.device ? where(vo!.device) : (vo!.inst?.name ?? 'the first free ComfyUI'),
    loaded,
    bytes: need,
    reason: [why, loaded ? `already loaded on ${vo!.device ? where(vo!.device) : vo!.inst?.name}` : ''].filter(Boolean).join(' · ')
  })
  let image: FlowImagePlan | undefined
  let edit: FlowImagePlan | undefined
  if (vo) {
    const hasImage = imageRanked.length > 0
    if (hasImage) image = imagePlan(vo.recipe, vo.model, vo.loaded, vo.ownNeed, vo.why)
    if (needs.edit) {
      if (vo.edit) edit = imagePlan(vo.edit.recipe, undefined, vo.edit.loaded, vo.edit.need, vo.edit.why)
      else if (!hasImage) edit = imagePlan(vo.recipe, vo.model, vo.loaded, vo.ownNeed, vo.why)
    }
    if (!vo.inst) notes.push('ComfyUI isn’t running — the renders wait for it (Settings → GPUs, or start your own ComfyUI).')
    else if (!canRun(vo.inst, vo.recipe.id)) lacking(vo.inst, vo.recipe.name)
  }

  // What the flow holds per device now (video and voice fit around it).
  const used: Record<string, number> = {}
  const add = (k: string | undefined, n: number): void => {
    if (k && k !== 'cpu') used[k] = (used[k] ?? 0) + n
  }
  if (to) for (const [k, n] of Object.entries(to.demand)) add(k, n)
  if (vo && !vo.loaded && !chosen.sequence) add(vo.device, Math.max(0, vo.need - (vo.inst?.reserved ?? 0)))
  const roomOn = (k: string): number => (dev(k)?.free ?? 0) - (used[k] ?? 0)

  // Idle holders on a device a render may push out: never that render's own ComfyUI or the flow's text model;
  // the images' ComfyUI only when asked (clips and pictures take turns on its GPU).
  const idleOn = (k: string, inst: SnapComfy | undefined, spareImages: boolean): { h: SnapHolder; bytes: number; cost: number; ask: boolean }[] =>
    holders
      .filter((h) => (h.on[k] ?? 0) > 256 * MB && h.id !== `comfy:${inst?.connectorId}` && h.id !== to?.holder?.id && !(h.kind === 'llama' && to?.kind === 'pin') && !(spareImages && h.id === `comfy:${vo?.inst?.connectorId}`))
      .map((h) => ({ h, bytes: h.on[k], ...(freeCost(h, h.on[k]) ?? { cost: Infinity, ask: false }) }))
      .filter((x) => Number.isFinite(x.cost))
      .sort((a, b) => a.cost / (a.bytes / GB) - b.cost / (b.bytes / GB))

  // ── Video ──
  let video: FlowImagePlan | undefined
  if (needs.video) {
    const nv = needs.video
    let r = nv.recipeId ? recipes.find((x) => x.id === nv.recipeId) : undefined
    let why = r ? 'your choice' : ''
    if (!r) {
      // The reference model: FastH3 Omni, else MiniMax's own (H3 Reference).
      const ref = recipes.find((x) => x.id === 'h3-reference' && x.available) ?? recipes.find((x) => x.id === 'h3-ref2va' && x.available)
      const fast = recipes.find((x) => x.id === 'h3-fast' && x.available)
      r = (nv.refs && ref) || fast || ref || recipes.find((x) => x.kind === 'video' && x.available)
      why = r ? (nv.refs && r === ref ? 'characters by picture and voice → MiniMax H3 reference' : nv.dialogue ? 'spoken lines → MiniMax H3 (native sound)' : r.family) : ''
    }
    if (!r) notes.push('No video model is ready — install MiniMax H3 under Models.')
    else {
      const insts = able(pinnedInst(eligible('video')), r.id)
      const scored = (insts.length ? insts : [undefined]).map((inst) => {
        const loaded = isLoaded(inst, r!, nv.model)
        const room = inst?.device ? roomOn(inst.device) + (loaded ? 0 : inst.reserved) : Infinity
        const lack = loaded ? 0 : Math.max(0, r!.need + MARGIN - room)
        return { inst, loaded, lack, cost: (loaded ? 0 : r!.need / LOAD_RATE) + (inst?.busy ?? 0) * 30 + (lack / GB) * 12 + (inst?.node ? 3 : 0) }
      })
      scored.sort((a, b) => a.cost - b.cost)
      const pick = scored[0]
      if (pick.inst && !canRun(pick.inst, r.id)) lacking(pick.inst, r.name)
      video = {
        recipeId: r.id,
        recipeName: r.name,
        family: r.family,
        model: nv.model,
        connectorId: pick.inst?.connectorId,
        device: pick.inst?.device,
        where: pick.inst?.device ? where(pick.inst.device) : (pick.inst?.name ?? 'the first free ComfyUI'),
        loaded: pick.loaded,
        bytes: r.need,
        reason: [why, pick.loaded ? 'already loaded' : ''].filter(Boolean).join(' · ')
      }
      const vdev = pick.inst?.device
      let lack = pick.lack
      // Idle holders there first (the pictures' ComfyUI cache, the voice engine, other caches): they go when the clips start.
      if (lack > 0 && vdev && cfg.makeRoom) {
        for (const x of idleOn(vdev, pick.inst, false)) {
          if (lack <= 0) break
          actions.push(freeAction(x.h, 'video', sum(x.h.on), x.ask))
          lack -= x.bytes
        }
      }
      // Then taking turns with the text model, if Stitch may release it: not the user's own after they said keep it;
      // one kept outside the flow (a story's) only when the clip is really short of memory — it loads again for the next turn.
      const vUser = to?.kind === 'loaded' && !!to.holder?.user
      const kept = !!tn?.keep && !to?.swapped
      const textThere = to && vdev ? (to.demand[vdev] ?? 0) + (to.kind === 'loaded' ? (to.holds[vdev] ?? 0) : 0) : 0
      if (lack > 0 && vdev && to && textThere > 0 && (!kept || lack > KEEP_TURNS) && (!vUser || (!denied && cfg.makeRoom))) {
        for (const p of ['text', 'video'] as FlowPhase[]) if (!sequence.includes(p)) sequence.push(p)
        actions.push(act({ kind: 'text-release', phase: 'video', target: to.kind === 'pin' ? 'llamacpp' : to.m.connectorId, model: to.kind === 'pin' ? to.m.path : to.m.model, devices: [vdev], label: `Release ${to.m.name} before the clips on ${where(vdev)}`, bytes: textThere, ask: vUser && !cfg.unloadUserModels }))
        notes.push(kept ? `${to.m.name} and the clips take turns on ${where(vdev)}: it's let go while a clip renders and loads again for the next turn.` : `Text and clips take turns on ${where(vdev)}.`)
        lack -= textThere
      }
      if (lack > 0) notes.push(`${r.name} needs about ${gb(r.need)} — ${vdev ? where(vdev) : 'the GPU'} is short by ${gb(lack)}, so ComfyUI swaps parts to RAM (slow).${cfg.makeRoom ? '' : ' Turn on “Make room automatically” in Settings → Automations.'}`)
      add(vdev, pick.loaded ? 0 : r.need)
    }
  }

  // ── Audio (music / sounds) ──
  let audio: FlowImagePlan | undefined
  if (needs.audio) {
    const na = needs.audio
    const music = recipes.filter((x) => x.kind === 'audio')
    let r = na.recipeId ? music.find((x) => x.id === na.recipeId) : undefined
    let why = r ? 'your choice' : ''
    if (r && !r.available) notes.push(`${r.name} (your choice) isn't ready — missing models, or ComfyUI is off.`)
    if (!r) {
      const order = na.sound ? ['stable-audio-sfx'] : ['ace-step-music', 'yue2-music', 'minimax-music3']
      const ready = order.map((id) => music.find((x) => x.id === id && x.available)).filter((x): x is SnapRecipe => !!x)
      const loadedOne = cfg.preferLoaded ? ready.find((x) => snap.comfy.some((c) => c.online && isLoaded(c, x, undefined))) : undefined
      r = loadedOne ?? ready[0]
      why = !r ? '' : loadedOne ? `${r.family} is already loaded` : na.sound ? 'sounds → Stable Audio' : `songs → ${r.family}`
    }
    if (!r) notes.push(na.sound ? 'No sound model is ready — install Stable Audio 3 under Models.' : 'No music model is ready — install ACE-Step 1.5 (or YuE2, MiniMax Music 3) under Models.')
    else {
      const rec = r
      const count = Math.max(1, na.count ?? 1)
      const insts = able(pinnedInst(eligible('audio')), rec.id)
      // Memory the flow's own text model gives back on a device when it's released before the music.
      const textThere = (k: string | undefined): number => (!k || !to || (tn?.keep && !to.swapped) ? 0 : (to.demand[k] ?? 0) + (to.kind === 'loaded' ? (to.holds[k] ?? 0) : 0))
      // Idle holders on a device the music may push out (never the instance itself, the text model or the images' ComfyUI).
      const idle = (k: string, inst: SnapComfy | undefined): ReturnType<typeof idleOn> => idleOn(k, inst, true)
      const scored = (insts.length ? insts : [undefined]).map((inst) => {
        const loaded = isLoaded(inst, rec, na.model)
        const capable = !inst?.capable || inst.capable.includes(rec.id)
        const k = inst?.device
        const room = k && dev(k) ? roomOn(k) + (loaded ? 0 : inst!.reserved) : Infinity
        const lack = loaded ? 0 : Math.max(0, rec.need + MARGIN - room)
        const turns = Math.min(lack, textThere(k))
        const reclaim = k && lack > turns ? idle(k, inst).reduce((n, x) => n + x.bytes, 0) : 0
        const short = Math.max(0, lack - turns - reclaim)
        const cost = (loaded ? 0 : rec.need / LOAD_RATE) + (inst?.busy ?? 0) * 30 + (capable ? 0 : 60) + (turns > 0 ? 6 : 0) + (lack > turns ? 4 : 0) + (short / GB) * 12 + (inst?.node ? 3 : 0) + (rec.estSeconds * count) / 10
        return { inst, loaded, lack, turns, cost }
      })
      scored.sort((a, b) => a.cost - b.cost)
      const pick = scored[0]
      if (pick.inst && !canRun(pick.inst, rec.id)) lacking(pick.inst, rec.name)
      const k = pick.inst?.device
      audio = {
        recipeId: rec.id,
        recipeName: rec.name,
        family: rec.family,
        model: na.model,
        connectorId: pick.inst?.connectorId,
        device: k,
        where: k ? where(k) : (pick.inst?.name ?? 'the first free ComfyUI'),
        loaded: pick.loaded,
        bytes: rec.need,
        reason: [why, pick.loaded ? 'already loaded' : ''].filter(Boolean).join(' · ')
      }
      let lack = pick.lack
      const aUser = to?.kind === 'loaded' && !!to.holder?.user
      if (lack > 0 && k && to && pick.turns > 0 && !(tn?.keep && !to.swapped) && (!aUser || (!denied && cfg.makeRoom))) {
        // Taking turns: the text steps (lyrics, style) first, their model released before the music.
        for (const p of ['text', 'audio'] as FlowPhase[]) if (!sequence.includes(p)) sequence.push(p)
        actions.push(act({ kind: 'text-release', phase: 'audio', target: to.kind === 'pin' ? 'llamacpp' : to.m.connectorId, model: to.kind === 'pin' ? to.m.path : to.m.model, devices: [k], label: `Release ${to.m.name} before the music on ${where(k)}`, bytes: pick.turns, ask: to.kind === 'loaded' && !!to.holder?.user && !cfg.unloadUserModels }))
        notes.push(`Text and music take turns on ${where(k)}: the lyrics are written first, then ${to.m.name} is released for the music.`)
        lack -= pick.turns
      }
      if (lack > 0 && k && cfg.makeRoom) {
        for (const x of idle(k, pick.inst)) {
          if (lack <= 0) break
          actions.push(freeAction(x.h, 'audio', sum(x.h.on), x.ask))
          lack -= x.bytes
        }
      }
      if (lack > 0) notes.push(`${rec.name} needs about ${gb(rec.need)} — ${k ? where(k) : 'the GPU'} is short by ${gb(lack)}, so ComfyUI swaps parts to RAM (slow).${cfg.makeRoom ? '' : ' Turn on “Make room automatically” in Settings → Automations.'}`)
      if (!pick.inst) notes.push('ComfyUI isn’t running — the music waits for it (Settings → GPUs, or start your own ComfyUI).')
      add(k, pick.loaded ? 0 : rec.need)
    }
  }

  // ── Voice ──
  let voice: FlowVoicePlan | undefined
  if (needs.voice) {
    const v = snap.voice
    const need = v.need
    const gpuKey = (i: number | undefined): string | undefined => (i === undefined ? undefined : `local:${i}`)
    const running = v.running && !v.cpu ? gpuKey(v.gpu) : undefined
    const fits = (k: string): boolean => k === running || roomOn(k) >= need + MARGIN
    const afterImages = (k: string, reason: string): FlowVoicePlan => {
      // No room now: the voice steps wait for the images there, and ComfyUI lets go of its cache.
      const inst = snap.comfy.find((c) => c.device === k && c.online)
      if (vo?.device === k) for (const p of ['images', 'voice'] as FlowPhase[]) if (!sequence.includes(p)) sequence.push(p)
      if (inst) actions.push(act({ kind: 'comfy-free', phase: 'voice', target: inst.connectorId, label: `Free ${inst.name} for the voice engine`, bytes: inst.reserved }))
      return { device: k, where: where(k), reason }
    }
    if (!v.local) voice = { device: 'remote', where: v.where ?? 'your voice server', reason: v.where ? 'set in Settings → GPUs' : 'the voice engine runs on another machine' }
    else if (!v.installed) notes.push('The local voice engine isn’t installed — install it in Generate → Voice.')
    else if (hwVoice === 'cpu') voice = { device: 'cpu', where: 'CPU', reason: 'set in Settings → Automations — voice design on the CPU is slow' }
    else if (hwVoice !== 'auto') voice = fits(hwVoice) || !cfg.makeRoom ? { device: hwVoice, where: where(hwVoice), reason: 'set in Settings → Automations' } : afterImages(hwVoice, 'set in Settings → Automations · after the images, with ComfyUI’s cache freed')
    else if (running && fits(running)) voice = { device: running, where: where(running), reason: 'already running there' }
    else {
      const auto = gpuKey(v.auto)
      const order = [...local].sort((a, b) => Number(b.key === auto) - Number(a.key === auto) || roomOn(b.key) - roomOn(a.key))
      const ok = order.find((d) => fits(d.key))
      if (ok) voice = { device: ok.key, where: where(ok.key), reason: ok.key === auto ? 'its usual GPU has room' : `${gb(Math.max(0, roomOn(ok.key)))} free there` }
      else {
        const k = vo?.device && !dev(vo.device)?.node ? vo.device : local[0]?.key
        if (k && cfg.makeRoom) voice = afterImages(k, 'no GPU has room now — it runs after the images')
        else {
          voice = { device: 'cpu', where: 'CPU', reason: 'no GPU has room — voice design on the CPU is slow' }
          notes.push('Voice runs on the CPU (no GPU has room) — expect it to be slow.')
        }
      }
    }
    if (voice && voice.device !== 'remote') {
      const same = voice.device === 'cpu' ? !!v.cpu && v.running : v.running ? voice.device === gpuKey(v.gpu) : voice.device === gpuKey(v.auto)
      if (!same) actions.push(act({ kind: 'voice-device', phase: 'start', devices: [voice.device], label: `Run the voice engine on ${voice.where}` }))
    }
  }

  // ── Plan ──
  const seen = new Set<string>()
  const unique = actions.filter((a) => {
    const k = `${a.kind}|${a.phase}|${a.target ?? ''}|${a.model ?? ''}|${(a.devices ?? []).join()}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  const devices: FlowDeviceView[] = snap.devices.map((d) => ({
    key: d.key,
    label: d.label,
    pc: d.pc,
    total: d.total,
    used: Math.max(0, d.total - d.free),
    free: d.free,
    online: d.online,
    holders: holders.filter((h) => (h.on[d.key] ?? 0) > 128 * MB).map((h) => ({ label: h.kind === 'comfy' && h.model ? `${h.label} · ${h.model}` : h.label, bytes: h.on[d.key] }))
  }))
  const parts: string[] = []
  if (text) parts.push(`Text · ${text.name} ${text.engine === 'cloud' ? `at ${text.where}` : `on ${text.where}`}${text.loaded ? ' (loaded)' : ''}`)
  if (image) parts.push(`Images · ${image.recipeName} on ${image.where}`)
  if (edit && edit.recipeId !== image?.recipeId) parts.push(`${image ? 'Edits' : 'Images'} · ${edit.recipeName}${image ? '' : ` on ${edit.where}`}`)
  if (video) parts.push(`Clips · ${video.recipeName} on ${video.where}`)
  if (audio) parts.push(`Music · ${audio.recipeName} on ${audio.where}`)
  if (voice) parts.push(`Voice · ${voice.where}`)
  const frees = unique.filter((a) => a.kind !== 'llama-pin' && a.kind !== 'voice-device')
  if (frees.length) parts.push(`${frees.length} step${frees.length === 1 ? '' : 's'} to make room`)
  return {
    id,
    kind: req.kind,
    label: req.label,
    createdAt: now,
    text,
    image,
    edit,
    video,
    voice,
    audio,
    actions: unique,
    sequence: sequence.length ? sequence : undefined,
    devices,
    notes: [...new Set(notes)],
    summary: parts.join(' · ') || 'Nothing to load',
    ask: unique.some((a) => a.ask)
  }
}
