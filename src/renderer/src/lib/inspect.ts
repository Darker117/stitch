// Picture checks in the renderer (`@shared/inspect` holds the prompts and rules): the model that checks — Settings →
// Images → Picture checks, else the caller's own model when it can see, else the first model that can (local first) —
// the pictures it gets (the picture whole plus its quarters at full resolution, so a sixth finger or a melted letter is
// readable; clips as frames across them), the request, and the take planner / bible writer that look at pictures too.
// Pictures go to the model as JPEG data URLs (main's `imageData` takes them like files). The Director runs it
// (`features/studio/director/qa.ts`); `inspect_picture` gives it to every agent.
import type { InspectPicture, InspectSpec, InspectVerdict, TakeInput, TakePlan } from '@shared/inspect'
import { biblePrompt, cleanBible, confirmedProblems, inspectorPrompt, inspectorSystem, parseTakePlan, parseVerdict, ruleTake, takePlannerPrompt, VERIFY_SYSTEM, verifyPrompt, withConfirmed } from '@shared/inspect'
import type { LlmMessage, LlmRequest, LlmResult } from '@shared/ipc'
import type { ThinkingEffort } from '@shared/llm-params'
import type { ID, LlmConnector } from '@shared/types'
import { fileUrl, invoke, streamLlm } from '@/lib/api'
import { isLocalKind, type LlmChoice } from '@/lib/llm'
import { requestTokens } from '@/lib/agent/context'
import { db, useCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'

// ─── The model that checks ───────────────────────────────────────────────────

/** Can this model look at pictures? true / false when its server says, undefined when it doesn't. */
export function modelSees(llm: LlmChoice | undefined): boolean | undefined {
  if (!llm) return undefined
  const c = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  const m = c?.models?.find((x) => x.id === llm.model)
  return m ? (m.vision ?? (/\b(vl|vision|llava|pixtral|gemma-?[34]|qwen[23]?\.?[5-9]?-?vl|gpt-4o|gpt-[45]|claude|gemini|minicpm-v|internvl|moondream|kimi-vl)\b/i.test(m.id) ? true : undefined)) : undefined
}

const enabled = (c: LlmConnector | undefined): c is LlmConnector => !!c && c.category === 'llm' && c.enabled

/**
 * The model that checks pictures: the one chosen in Settings → Images → Picture checks (when its connector is on), else
 * `prefer` (the Director's own model) when it can see, else the first model that can — a local one first.
 */
export function inspectLlm(prefer?: LlmChoice): LlmChoice | undefined {
  const chosen = useSettings.getState().settings?.inspect?.llm
  if (chosen && enabled(db.get('connectors', chosen.connectorId) as LlmConnector | undefined) && modelSees(chosen) !== false) return chosen
  if (prefer && enabled(db.get('connectors', prefer.connectorId) as LlmConnector | undefined) && modelSees(prefer)) return prefer
  const conns = db.all('connectors').filter((c): c is LlmConnector => enabled(c as LlmConnector)) as LlmConnector[]
  conns.sort((a, b) => Number(isLocalKind(b.kind)) - Number(isLocalKind(a.kind)))
  for (const c of conns) {
    const m = c.models?.find((x) => x.vision)
    if (m) return { connectorId: c.id, model: m.id }
  }
  return undefined
}

/** Reactive `inspectLlm`. */
export function useInspectLlm(prefer?: LlmChoice): LlmChoice | undefined {
  useCollection('connectors')
  useSettings((s) => s.settings?.inspect?.llm)
  return inspectLlm(prefer)
}

/** "Gemma 4 26B" — the checking model's name for people. */
export function inspectModelName(llm: LlmChoice | undefined): string {
  if (!llm) return 'no model'
  const c = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  return c?.models?.find((m) => m.id === llm.model)?.name ?? llm.model.split(/[\\/]/).pop()!.replace(/\.gguf$/i, '')
}

// ─── Pictures ────────────────────────────────────────────────────────────────

async function bitmapOf(src: string): Promise<ImageBitmap> {
  const res = await fetch(src.startsWith('data:') ? src : fileUrl(src))
  if (!res.ok) throw new Error(`Couldn’t read ${src.startsWith('data:') ? 'a picture' : src.split(/[\\/]/).pop()} (${res.status})`)
  return createImageBitmap(await res.blob())
}

/** A region of a bitmap as a JPEG data URL, at most `max` px on its long side. */
function jpeg(bmp: ImageBitmap, max: number, crop?: { x: number; y: number; w: number; h: number }, quality = 0.9): string {
  const r = crop ?? { x: 0, y: 0, w: bmp.width, h: bmp.height }
  const scale = Math.min(1, max / Math.max(r.w, r.h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(r.w * scale))
  canvas.height = Math.max(1, Math.round(r.h * scale))
  const g = canvas.getContext('2d')
  if (!g) throw new Error('No canvas to draw the picture on')
  g.imageSmoothingQuality = 'high'
  g.drawImage(bmp, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', quality)
}

export interface Piece {
  url: string
  what: string
}

/**
 * A picture for checking: whole (≤ 1280 px), then — when it's big enough for detail to hide — its four quarters
 * (overlapping a little, so nothing falls in a seam) at full resolution up to 1024 px each.
 */
export async function picturePieces(src: string, opts: { detail?: boolean; name?: string } = {}): Promise<Piece[]> {
  const bmp = await bitmapOf(src)
  try {
    const name = opts.name ?? 'the picture to check'
    const out: Piece[] = [{ url: jpeg(bmp, 1280), what: `${name}, whole` }]
    if (opts.detail !== false && Math.max(bmp.width, bmp.height) >= 900) {
      const w = Math.round(bmp.width * 0.56)
      const h = Math.round(bmp.height * 0.56)
      const quarters: [string, number, number][] = [
        ['top-left', 0, 0],
        ['top-right', bmp.width - w, 0],
        ['bottom-left', 0, bmp.height - h],
        ['bottom-right', bmp.width - w, bmp.height - h]
      ]
      for (const [where, x, y] of quarters) out.push({ url: jpeg(bmp, 1024, { x, y, w, h }), what: `its ${where} quarter, full resolution` })
    }
    return out
  } finally {
    bmp.close()
  }
}

/** A reference picture, smaller (it's for comparing looks, not for finding flaws). */
export async function refPiece(src: string, what: string, max = 640): Promise<Piece> {
  const bmp = await bitmapOf(src)
  try {
    return { url: jpeg(bmp, max, undefined, 0.85), what }
  } finally {
    bmp.close()
  }
}

/**
 * Frames across a clip for checking: a contact sheet of `n` frames in order (with their times), and the first,
 * middle and last frames bigger.
 */
export async function clipPieces(assetId: ID, n = 8): Promise<{ pieces: Piece[]; times: number[] }> {
  const a = db.get('assets', assetId)
  const length = a?.duration ?? 0
  const times = Array.from({ length: n }, (_, i) => Math.round((length > 0 ? 0.04 + ((length - 0.12) * i) / (n - 1) : i) * 100) / 100)
  const frames: { path: string; time: number }[] = []
  for (const t of times) {
    try {
      frames.push(await invoke('editor:frameAt', assetId, t))
    } catch {
      /* a frame that can't be read is skipped */
    }
  }
  if (frames.length < 2) throw new Error('Couldn’t read frames from the clip')
  const bitmaps = await Promise.all(frames.map((f) => bitmapOf(f.path)))
  try {
    // The contact sheet: 4 across.
    const cols = 4
    const rows = Math.ceil(bitmaps.length / cols)
    const tw = 480
    const th = Math.round((tw * bitmaps[0].height) / bitmaps[0].width)
    const canvas = document.createElement('canvas')
    canvas.width = cols * tw
    canvas.height = rows * (th + 22)
    const g = canvas.getContext('2d')!
    g.fillStyle = '#000'
    g.fillRect(0, 0, canvas.width, canvas.height)
    g.font = '600 15px system-ui, sans-serif'
    bitmaps.forEach((b, i) => {
      const x = (i % cols) * tw
      const y = Math.floor(i / cols) * (th + 22)
      g.drawImage(b, x, y + 22, tw, th)
      g.fillStyle = '#fff'
      g.fillText(`${i + 1} · ${frames[i].time.toFixed(1)} s`, x + 6, y + 16)
    })
    const sheet = { url: canvas.toDataURL('image/jpeg', 0.88), what: `${bitmaps.length} frames across the clip in order, left to right, top to bottom (numbered, with their times)` }
    const pick = [0, Math.floor(bitmaps.length / 2), bitmaps.length - 1]
    const words = ['its first frame', 'a frame from the middle', 'its last frame']
    const big = pick.map((i, k) => ({ url: jpeg(bitmaps[i], 960), what: `${words[k]} (${frames[i].time.toFixed(1)} s), larger` }))
    return { pieces: [sheet, ...big], times: frames.map((f) => f.time) }
  } finally {
    for (const b of bitmaps) b.close()
  }
}

// ─── Asking ──────────────────────────────────────────────────────────────────

/** Roughly what a picture costs a vision model in tokens. */
const PICTURE_TOKENS = 1300

function jsonMode(llm: LlmChoice): boolean {
  const c = db.get('connectors', llm.connectorId) as LlmConnector | undefined
  return !!c && (c.kind === 'openai' || c.kind === 'ollama' || c.kind === 'openrouter' || c.kind === 'abliteration')
}

/** How hard the checker thinks (Settings → Images → Picture checks; default Low — careful, without minutes per picture). */
export function inspectEffort(): ThinkingEffort {
  return useSettings.getState().settings?.inspect?.effort ?? 'low'
}

/** One request to a model that can see: the system, the text and the pictures (data URLs). */
export async function askVision(llm: LlmChoice, system: string, text: string, pictures: string[], opts: { reply?: number; effort?: ThinkingEffort; signal?: AbortSignal; json?: boolean } = {}): Promise<string> {
  const effort = opts.effort ?? inspectEffort()
  const prompt = Math.ceil((system.length + text.length) / 3.6) + pictures.length * PICTURE_TOKENS
  const t = requestTokens(llm, prompt, false, effort, opts.reply ?? 1600)
  const messages: LlmMessage[] = [{ role: 'user', content: text, images: pictures }]
  const base: LlmRequest = {
    connectorId: llm.connectorId,
    model: llm.model,
    system,
    messages,
    maxTokens: t.maxTokens,
    ...(t.contextLength ? { contextLength: t.contextLength, ...(t.contextAuto ? { contextAuto: true } : {}) } : {}),
    temperature: 0.1,
    effort,
    json: opts.json !== false && jsonMode(llm)
  }
  const once = async (req: LlmRequest): Promise<LlmResult> => {
    if (opts.signal?.aborted) throw new Error('Stopped')
    const h = streamLlm(req)
    const stop = (): void => h.abort()
    opts.signal?.addEventListener('abort', stop, { once: true })
    try {
      const r = await h.done
      if (opts.signal?.aborted) throw new Error('Stopped')
      return r
    } finally {
      opts.signal?.removeEventListener('abort', stop)
    }
  }
  let res: LlmResult
  try {
    res = await once(base)
  } catch (err) {
    // A server that refuses JSON mode with pictures: once more without it.
    if (!base.json || opts.signal?.aborted) throw err
    res = await once({ ...base, json: false })
  }
  if (res.text.trim()) return res.text
  // Thinking used the whole reply: once more, thinking off, with more room.
  const again = await once({ ...base, effort: 'off', maxTokens: (base.maxTokens ?? 1600) + 2048 })
  return again.text
}

// ─── Checking ────────────────────────────────────────────────────────────────

/** A reference picture for a check: whose / what it is. */
export interface InspectRef {
  /** A file path (or a data URL). */
  path: string
  /** What it shows ("Ren — their face straight on"). */
  what: string
  /** Who or what it is for, so the spec can name its label. */
  of?: { person?: string; prop?: string; place?: boolean; first?: boolean; last?: boolean }
}

/** Label the pictures of a request and tie the references into the spec ("reference: Picture 6"). */
function labelled(pieces: Piece[], refs: Piece[], refOf: InspectRef[], spec: InspectSpec): { pictures: InspectPicture[]; urls: string[]; spec: InspectSpec } {
  const all = [...pieces, ...refs]
  const pictures = all.map((p, i) => ({ label: `Picture ${i + 1}`, what: p.what }))
  const labelOf = (i: number): string => `Picture ${pieces.length + i + 1}`
  const s: InspectSpec = { ...spec, people: spec.people?.map((x) => ({ ...x })), props: spec.props?.map((x) => ({ ...x })), place: spec.place ? { ...spec.place } : undefined }
  refOf.forEach((r, i) => {
    if (r.of?.person) {
      const who = s.people?.find((x) => x.name.toLowerCase() === r.of!.person!.toLowerCase())
      if (who) who.pictures = [...(who.pictures ?? []), labelOf(i)]
    } else if (r.of?.prop) {
      const prop = s.props?.find((x) => x.name.toLowerCase() === r.of!.prop!.toLowerCase())
      if (prop) prop.pictures = [...(prop.pictures ?? []), labelOf(i)]
    } else if (r.of?.place && s.place) s.place.pictures = [...(s.place.pictures ?? []), labelOf(i)]
  })
  return { pictures, urls: all.map((p) => p.url), spec: s }
}

/** Most reference pictures in one check (with the picture and its quarters, more crowds a small model). */
const MAX_REFS = 4

/**
 * Check a picture: the picture (whole and its quarters), its references, the checker's verdict. Throws when no model
 * can see or the reply can't be read twice over.
 */
export async function inspectPicture(o: { path: string; spec: InspectSpec; refs?: InspectRef[]; llm?: LlmChoice; signal?: AbortSignal; detail?: boolean }): Promise<InspectVerdict> {
  const llm = o.llm ?? inspectLlm()
  if (!llm) throw new Error('No model that can see pictures is set up — add one (LM Studio / Ollama vision model, or a cloud model) and pick it in Settings → Images → Picture checks.')
  const pieces = await picturePieces(o.path, { detail: o.detail })
  const refList = (o.refs ?? []).slice(0, MAX_REFS)
  const refs = await Promise.all(refList.map((r) => refPiece(r.path, r.what).catch(() => undefined)))
  const kept = refList.filter((_, i) => refs[i])
  const { pictures, urls, spec } = labelled(pieces, refs.filter((x): x is Piece => !!x), kept, o.spec)
  return verdictFrom(llm, inspectorSystem(spec.kind), inspectorPrompt(spec, pictures), urls, o.signal)
}

/** Check a clip: frames across it, the first / last frames it was given, its references. */
export async function inspectClip(o: { assetId: ID; spec: InspectSpec; first?: string; last?: string; refs?: InspectRef[]; llm?: LlmChoice; signal?: AbortSignal }): Promise<InspectVerdict> {
  const llm = o.llm ?? inspectLlm()
  if (!llm) throw new Error('No model that can see pictures is set up — pick one in Settings → Images → Picture checks.')
  const { pieces } = await clipPieces(o.assetId)
  const given: InspectRef[] = [
    ...(o.first ? [{ path: o.first, what: 'the FIRST FRAME the clip was given (it must start exactly on it)', of: { first: true } }] : []),
    ...(o.last ? [{ path: o.last, what: 'the LAST FRAME the clip was given (it must end exactly on it)', of: { last: true } }] : [])
  ]
  const refList = [...given, ...(o.refs ?? []).slice(0, Math.max(0, MAX_REFS - given.length))]
  const refs = await Promise.all(refList.map((r) => refPiece(r.path, r.what, r.of?.first || r.of?.last ? 768 : 560).catch(() => undefined)))
  const kept = refList.filter((_, i) => refs[i])
  const { pictures, urls, spec } = labelled(pieces, refs.filter((x): x is Piece => !!x), kept, { ...o.spec, kind: 'clip' })
  return verdictFrom(llm, inspectorSystem('clip'), inspectorPrompt(spec, pictures), urls, o.signal)
}

async function verdictFrom(llm: LlmChoice, system: string, text: string, urls: string[], signal?: AbortSignal): Promise<InspectVerdict> {
  const name = inspectModelName(llm)
  const first = await askVision(llm, system, text, urls, { signal })
  let v = parseVerdict(first, name)
  if (!v) {
    // Once more, plainly: the JSON object only.
    const again = await askVision(llm, system, `${text}\n\nYour last reply couldn’t be read. Reply with the JSON object ONLY — {"sees":…,"problems":[…],"score":…,"pass":…} — nothing before or after it.`, urls, { signal })
    v = parseVerdict(again, name)
  }
  if (!v) throw new Error(`${name} didn’t answer the picture check in a form Stitch could read`)
  return v.pass ? v : secondLook(llm, text, urls, v, signal)
}

/**
 * A failed check, looked at again problem by problem: the serious problems are checked where they were reported and
 * the ones that aren't really there are dropped — so a picture is only made again for real defects. A second look that
 * can't be read keeps the first verdict.
 */
async function secondLook(llm: LlmChoice, text: string, urls: string[], v: InspectVerdict, signal?: AbortSignal): Promise<InspectVerdict> {
  const serious = v.problems.filter((p) => p.severity !== 'minor')
  if (!serious.length) return v
  try {
    const reply = await askVision(llm, VERIFY_SYSTEM, `${text.replace(/\nCheck everything, then answer with the JSON object\.$/, '')}\n\n${verifyPrompt(serious)}`, urls, { signal, reply: 1000 })
    const confirmed = confirmedProblems(reply, serious)
    return confirmed ? withConfirmed(v, confirmed, serious) : v
  } catch (err) {
    if (signal?.aborted) throw err
    return v
  }
}

/** Keep the verdict on the picture itself (the lightbox and the agents read it), with what was checked. */
export async function noteVerdict(assetId: ID, v: InspectVerdict, kind: InspectSpec['kind']): Promise<void> {
  await db.update('assets', assetId, (cur) => ({ ...cur, params: { ...(cur.params ?? {}), inspection: { ...v, kind } } })).catch(() => {})
}

/** Takes that were turned down: out of the library, files to the Recycle Bin (never deleted for good). */
export async function trashTakes(ids: ID[]): Promise<void> {
  const live = [...new Set(ids)].filter((id) => db.get('assets', id))
  if (live.length) await invoke('assets:trash', live).catch(() => {})
}

// ─── Takes and bibles ────────────────────────────────────────────────────────

/**
 * Plan a first-frame → last-frame take by looking at the approved first frame (the end frame's change and three beats
 * that start on what the frame really shows); without a model that can see — or when its answer can't be read — the
 * camera maths alone.
 */
export async function planTake(o: { first: string; input: TakeInput & { camera: string; brief: string }; llm?: LlmChoice; signal?: AbortSignal }): Promise<TakePlan> {
  const llm = o.llm ?? inspectLlm()
  if (!llm) return ruleTake(o.input)
  try {
    const pic = await picturePieces(o.first, { detail: false, name: 'the approved first frame' })
    const text = await askVision(llm, 'You are a film director and animation supervisor planning one continuous camera take. Be exact and concrete; never contradict what the first frame shows.', takePlannerPrompt(o.input), [pic[0].url], { signal: o.signal, reply: 1200 })
    return parseTakePlan(text) ?? ruleTake(o.input)
  } catch (err) {
    if (o.signal?.aborted) throw err
    return ruleTake(o.input)
  }
}

/** A reference's word-for-word description from its approved pictures (≤ 4), or undefined when no model can see. */
export async function writeBible(o: { kind: 'character' | 'location' | 'prop'; name: string; known?: string; pictures: string[]; llm?: LlmChoice; signal?: AbortSignal }): Promise<string | undefined> {
  const llm = o.llm ?? inspectLlm()
  if (!llm || !o.pictures.length) return undefined
  const pics = await Promise.all(o.pictures.slice(0, 4).map((p, i) => refPiece(p, `reference ${i + 1}`, 896).catch(() => undefined)))
  const urls = pics.filter((x): x is Piece => !!x).map((x) => x.url)
  if (!urls.length) return undefined
  const text = await askVision(llm, 'You are a character and production designer writing a model sheet’s description. Literal and exhaustive; only what the pictures show.', biblePrompt(o.kind, o.name, o.known), urls, { signal: o.signal, reply: 900, json: false })
  const bible = cleanBible(text)
  return bible.length >= 40 ? bible : undefined
}
