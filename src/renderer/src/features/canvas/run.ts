// Running canvas nodes: a picture / clip / music / sound node goes to the queue with its origin (main lands the result
// on the node, the canvas open or not — `comfy/canvas-jobs.ts`); a Voice node speaks in a voice; a Text node writes
// with a language model; "Run Entire Group" runs a group's nodes upstream first, waiting where one feeds another.
import {
  audioRecipeMode,
  inputsOf,
  mediaRequest,
  modeFor,
  promptOf,
  recipeKind,
  runOrder,
  withFailure,
  withResults,
  type CanvasDoc,
  type CanvasNode,
  type CanvasNodeData
} from '@shared/canvas'
import type { GenJob, ID, RecipeInfo } from '@shared/types'
import { errorText, invoke, streamLlm } from '@/lib/api'
import { imageChoice } from '@/lib/image-settings'
import { areaLlm } from '@/lib/llm'
import { db } from '@/stores/db'
import { useGen, waitForChain } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { docNow, nodeData, saveNow, updateNode, useCanvas } from './store'

/** The model a node runs on: its own when it's listed, else the first ready one of its kind (Settings → Images first). */
export function recipeOf(node: Pick<CanvasNode, 'type' | 'data'>, recipes: RecipeInfo[] = useGen.getState().recipes): RecipeInfo | undefined {
  const kind = recipeKind(node)
  if (!kind) return undefined
  const own = node.data.gen?.recipeId ? recipes.find((r) => r.id === node.data.gen!.recipeId && r.kind === kind) : undefined
  if (own) return own
  return defaultRecipe(node, recipes)
}

export function defaultRecipe(node: Pick<CanvasNode, 'type' | 'data'>, recipes: RecipeInfo[] = useGen.getState().recipes): RecipeInfo | undefined {
  const kind = recipeKind(node)
  if (!kind) return undefined
  const list = recipes.filter((r) => r.kind === kind)
  const ready = list.filter((r) => r.available)
  if (kind === 'image') {
    const chosen = imageChoice('chat').recipeId
    return ready.find((r) => r.id === chosen) ?? ready.find((r) => r.mode === 'text') ?? ready[0] ?? list[0]
  }
  // a model that only changes clips (Ditto) is never a new Video node's default
  if (kind === 'video') {
    const makes = (r: RecipeInfo): boolean => r.mode !== 'video-edit'
    return ready.find((r) => r.id === 'h3-fast') ?? ready.find(makes) ?? list.find(makes) ?? ready[0] ?? list[0]
  }
  const mode = node.data.gen?.audioMode === 'sound' ? 'sound' : 'music'
  const fits = (r: RecipeInfo): boolean => audioRecipeMode(r) === mode
  return ready.find(fits) ?? list.find(fits) ?? ready[0] ?? list[0]
}

/** Whether a node has something to run with (a prompt, connected writing, or inputs its mode uses). */
/** What a Text node writes when it's left without an instruction — from what's connected (Loova: "Generate a prompt based on this video."). */
export function textSuggestion(doc: CanvasDoc, id: ID): string {
  const i = inputsOf(doc, id)
  if (i.videos.length) return 'Generate a prompt based on this video.'
  if (i.images.length) return 'Describe this picture as a prompt.'
  if (i.texts.length) return 'Rewrite this as a clear prompt.'
  if (i.audios.length) return 'Describe this sound as a prompt.'
  return ''
}

export function canRun(node: CanvasNode): string | undefined {
  const doc = docNow()
  const d = node.data
  if (node.type === 'text') return !(d.gen?.prompt ?? '').trim() && !textSuggestion(doc, node.id) ? 'Write an instruction first' : undefined
  if (node.type === 'audio' && d.gen?.audioMode === 'voice') {
    if (!promptOf(doc, node).trim()) return 'Write what to say first'
    if (!d.gen.speakerId && !d.gen.voice) return 'Pick who speaks'
    return undefined
  }
  const r = recipeOf(node)
  if (!r) return 'No model for this yet — install one from the Models page'
  if (!r.available && !r.runs) return `${r.name} isn’t installed`
  const prompt = promptOf(doc, node).trim()
  const i = inputsOf(doc, node.id)
  if (!prompt && !i.images.length && !i.videos.length) return 'Describe what to make first'
  if (node.type === 'video' && modeFor(r, d.gen?.mode) === 'extend' && !i.videos.length) return 'Connect the clip to continue'
  if (node.type === 'video' && modeFor(r, d.gen?.mode) === 'edit') {
    if (!i.videos.length) return 'Connect the clip to edit'
    if (!prompt) return 'Say what to change first'
  }
  if (node.type === 'video' && modeFor(r, d.gen?.mode) === 'frames' && !i.images.length) return 'Connect a first frame'
  return undefined
}

function startRun(id: ID, jobIds: ID[]): void {
  updateNode(id, (d) => ({ run: { status: 'running', jobIds, startedAt: Date.now(), resultAt: Date.now() } }), { history: false })
  // Written at once: main lands the result by these ids (a quick render must find them).
  void saveNow()
}

function failRun(id: ID, err: unknown): void {
  updateNode(id, (d) => ({ run: { status: 'error', jobIds: [], error: errorText(err), resultAt: Date.now() } }), { history: false })
}

/** Run one node. Resolves once its work is queued (pictures, clips, music) or done (text, voice). */
export async function runNode(id: ID): Promise<void> {
  const doc = docNow()
  const node = doc.nodes.find((n) => n.id === id)
  if (!node) return
  if (node.data.run?.status === 'running') return
  const why = canRun(node)
  if (why) {
    toast.info(why)
    return
  }
  try {
    if (node.type === 'text') return await runText(node)
    if (node.type === 'audio' && node.data.gen?.audioMode === 'voice') return await runVoice(node)
    if (node.type === 'image' || node.type === 'video' || node.type === 'audio') return await runMedia(node)
  } catch (err) {
    failRun(id, err)
    toast.error('Couldn’t start', errorText(err))
  }
}

async function runMedia(node: CanvasNode): Promise<void> {
  const doc = docNow()
  const recipe = recipeOf(node)
  if (!recipe) return
  const req = mediaRequest(doc, node, recipe)
  if (node.type === 'video' && modeFor(recipe, node.data.gen?.mode) === 'extend') {
    // Carry a clip on: its exact last frame to start on, its end as @video1, joined onto it when done (main).
    const clip = inputsOf(doc, node.id).videos[0]
    const prep = await invoke('gen:extendPrep', clip.assetId)
    req.params.firstFrame = prep.frame
    if (recipe.params.some((p) => p.key === 'refVideo')) req.params.refVideo = prep.ref
    req.params.extendOf = clip.assetId
  }
  if (req.unused.length) toast.info(`${node.data.label}: not used`, req.unused.join(' · '))
  const jobs = await useGen.getState().submit({ recipeId: req.recipeId, params: req.params, batch: req.batch, origin: req.origin, label: req.label })
  startRun(node.id, jobs.map((j) => j.id))
}

async function runVoice(node: CanvasNode): Promise<void> {
  const doc = docNow()
  const gen = node.data.gen!
  const speaker = gen.speakerId ? db.get('characters', gen.speakerId) : undefined
  const voice = gen.voice ?? speaker?.voice
  if (!voice) throw new Error(speaker ? `${speaker.name} has no voice yet` : 'Pick a voice')
  updateNode(node.id, { run: { status: 'running', jobIds: [], startedAt: Date.now(), resultAt: Date.now() } }, { history: false })
  const asset = await invoke('voice:speak', {
    text: promptOf(doc, node),
    voice,
    instructions: typeof gen.params.instructions === 'string' ? gen.params.instructions : undefined,
    name: node.data.label,
    origin: { type: 'canvas', id: doc.id, sub: node.id },
    characterIds: speaker ? [speaker.id] : undefined
  })
  const cur = docNow().nodes.find((n) => n.id === node.id)
  if (!cur) return
  const done = withResults({ ...cur, data: { ...cur.data, run: { status: 'running', jobIds: ['voice'] } } }, [asset.id], 'voice')
  updateNode(node.id, { ...done.data, duration: asset.duration }, { history: false })
}

/** A Text node writes with a language model: its instruction, connected writing and pictures (models that see them). */
async function runText(node: CanvasNode): Promise<void> {
  const doc = docNow()
  const gen = node.data.gen ?? { prompt: '', params: {} }
  const llm = gen.llm ?? areaLlm('canvas')
  if (!llm) throw new Error('No text model — add one in Connectors')
  const i = inputsOf(doc, node.id)
  const images = i.images.map((x) => db.get('assets', x.assetId)?.path).filter((p): p is string => !!p)
  const context = i.texts.map((t, k) => `[Text ${k + 1}]\n${t.text}`).join('\n\n')
  const videos = i.videos.map((v, k) => `[Video ${k + 1}] ${db.get('assets', v.assetId)?.description ?? db.get('assets', v.assetId)?.name ?? 'a clip'}`)
  const audios = i.audios.map((a, k) => `[Audio ${k + 1}] ${db.get('assets', a.assetId)?.description ?? db.get('assets', a.assetId)?.name ?? 'a sound'}`)
  const ask = [context, ...videos, ...audios, images.length ? `${images.length === 1 ? 'The picture' : `The ${images.length} pictures`} attached ${images.length === 1 ? 'is' : 'are'} connected to this node.` : '', gen.prompt.trim() || textSuggestion(doc, node.id) || 'Write what these references call for.']
    .filter(Boolean)
    .join('\n\n')
  updateNode(node.id, { run: { status: 'running', jobIds: [], startedAt: Date.now(), resultAt: Date.now() } }, { history: false })
  const system =
    'You write inside a node on a creative canvas: briefs, story beats, shot ideas and prompts for image, video and music models. Write exactly what is asked — no preamble, no notes about yourself, no closing questions. Use plain Markdown only when it helps (lists, short headings).'
  let full = ''
  const r = await streamLlm({ connectorId: llm.connectorId, model: llm.model, system, messages: [{ role: 'user', content: ask, ...(images.length ? { images } : {}) }], maxTokens: 2048, temperature: 0.7, effort: 'low' }, (text) => {
    full = text
    updateNode(node.id, { content: text }, { history: false })
  }).done
  const text = (r.text || full).trim()
  updateNode(node.id, { content: text, run: { status: 'done', jobIds: [], resultAt: Date.now() } })
}

/** Stop a node's renders (pictures, clips, music). */
export async function stopNode(id: ID): Promise<void> {
  const d = nodeData(id)
  for (const j of d?.run?.jobIds ?? []) await useGen.getState().cancel(j)
  const node = docNow().nodes.find((n) => n.id === id)
  if (!node) return
  let next = node
  for (const j of node.data.run?.jobIds ?? []) next = withFailure(next, j, undefined)
  updateNode(id, { run: next.data.run }, { history: false })
}

/** Nodes that make something (Run Entire Group skips groups, empty uploads, scripts). */
export function runnable(n: CanvasNode): boolean {
  return n.type === 'image' || n.type === 'video' || n.type === 'audio' || (n.type === 'text' && !!(n.data.gen?.prompt ?? '').trim())
}

/**
 * Run every node in a group, upstream first: a node whose result feeds another in the group is waited for before
 * that one runs (its result has to be there to be used).
 */
export async function runGroup(groupId: ID): Promise<void> {
  const doc = docNow()
  const members = doc.nodes.filter((n) => n.parentId === groupId && runnable(n))
  const order = runOrder(doc, members.map((n) => n.id))
  const feeds = new Set(doc.edges.filter((e) => order.includes(e.source) && order.includes(e.target)).map((e) => e.source))
  for (const id of order) {
    if (useCanvas.getState().id !== doc.id) return
    const node = docNow().nodes.find((n) => n.id === id)
    if (!node || canRun(node)) continue
    await runNode(id)
    if (!feeds.has(id)) continue
    const jobIds = nodeData(id)?.run?.jobIds ?? []
    const results: GenJob[] = await Promise.all(jobIds.map((j) => waitForChain(j).catch(() => ({ status: 'error' }) as GenJob)))
    if (results.some((j) => j.status !== 'done')) {
      toast.error('Run Entire Group stopped', `${node.data.label} didn’t finish, and nodes after it need it.`)
      return
    }
    // give main a moment to land it on the node
    await new Promise((r) => setTimeout(r, 400))
  }
}

/** A node's live job (the first running one) for progress and previews. */
export function useNodeJob(d: CanvasNodeData): GenJob | undefined {
  return useGen((s) => {
    for (const id of d.run?.jobIds ?? []) {
      const j = s.jobs[id]
      if (j) return j
    }
    return undefined
  })
}
