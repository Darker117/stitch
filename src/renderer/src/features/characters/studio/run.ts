// Runs Character Studio workflows. Values flow along edges (graph.ts); Portrait and Edit render
// through the normal job queue, Character saves to the cast, Sheet queues the character sheet.
// Runs live at module level, so they finish (and save their results) even if the Studio closes.
//
// Every run is an automated flow (`lib/flows.ts`): before it starts, the PC plans which models fit
// the idea (anime → Anima / Illustrious, a photo → Krea, references → Qwen Edit…) and where they run,
// so the text model for tags and the image models don't pile onto one full GPU. Models picked in a
// Model / LoRA node always win; the plan only places them.
import { create } from 'zustand'
import type { FlowNeeds, FlowRequest } from '@shared/flows'
import type { Asset, Character, CharacterFlow, CharacterVoice, FlowNode, GenJob, GenRequest, ID, ImageUse, RecipeInfo } from '@shared/types'
import { errorText, invoke, parseJsonLoose } from '@/lib/api'
import { loraInfo, paintedSheetRequest, paintsWithTags, pickEditRecipe, pickTextImageRecipe, sheetSlotRequest, slotsFor, takesImages, withEditSettings, type SlotDef } from '@/lib/characters'
import { chosenRecipe, imageChoice, imageSettingsFor } from '@/lib/image-settings'
import { isFlowCanceled, passthroughRun, startFlow, type FlowRun } from '@/lib/flows'
import { buildPrompt, promptFormat, tagsFor } from '@/lib/prompt-format'
import { defaultLlm } from '@/lib/llm'
import { withSkillPrompts } from '@/lib/skills'
import { db } from '@/stores/db'
import { useGen, waitForChain, waitForJob } from '@/stores/gen'
import { createCharacter, sheetLookTags, sheetPainter } from '../sheet'
import { inputsOf, signature, SPECS, topo, type Brief, type ModelValue } from './graph'

export interface NodeRun {
  status: 'running' | 'done' | 'error'
  error?: string
  jobIds?: ID[]
}

interface RunState {
  nodes: Record<string, NodeRun>
  /** Flows running end to end. */
  flows: Record<string, boolean>
}

export const useRuns = create<RunState>(() => ({ nodes: {}, flows: {} }))

const setRun = (nodeId: string, r: NodeRun | null): void =>
  useRuns.setState((s) => {
    const nodes = { ...s.nodes }
    if (r) nodes[nodeId] = r
    else delete nodes[nodeId]
    return { nodes }
  })

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function getFlow(flowId: ID): CharacterFlow {
  const f = db.get('flows', flowId)
  if (!f) throw new Error('This workflow was deleted')
  return f
}

export function patchNode(flowId: ID, nodeId: string, patch: Record<string, unknown>): Promise<unknown> {
  return db.update('flows', flowId, (f) => ({
    ...f,
    nodes: f.nodes.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, ...patch } } : n)),
    updatedAt: Date.now()
  }))
}

function recipeById(id: string | undefined): RecipeInfo | undefined {
  return id ? useGen.getState().recipes.find((r) => r.id === id) : undefined
}

function ensureAvailable(r: RecipeInfo): void {
  if (!r.available) throw new Error(`${r.name} isn't ready${r.missing?.length ? ` — missing ${r.missing.join(', ')}` : ''}. Start ComfyUI or pick another model.`)
}

/**
 * Model file, LoRAs and the Model node's settings (sampling, hires fix…) from a Model/LoRA chain, applied only to the
 * recipe they were picked for (on Automatic: the LoRAs and the hires fix). Without a Model node, the kind of picture's
 * own model + settings from Settings → Images (`use`).
 */
function modelParams(mv: ModelValue | undefined, recipe: RecipeInfo, use?: ImageUse): Record<string, unknown> {
  if (!mv) {
    if (!use) return {}
    const c = imageChoice(use)
    const settings = imageSettingsFor(recipe, c.recipeId, c.params)
    // On Automatic the LoRAs may be made for another family.
    if (!c.recipeId) delete settings.loras
    return settings
  }
  if (mv.recipeId && mv.recipeId !== recipe.id) return {}
  const settings = imageSettingsFor(recipe, mv.recipeId, mv.params)
  delete settings.model
  delete settings.loras
  return Object.fromEntries(Object.entries({ ...settings, model: mv.recipeId ? mv.model : undefined, loras: mv.loras }).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)))
}

const FRAMING: Record<string, string> = {
  head: 'Head-and-shoulders character portrait, facing the camera',
  half: 'Half-body character portrait, facing the camera',
  full: 'Full-body character design, standing, the whole outfit visible from head to shoes'
}

async function render(flowId: ID, node: FlowNode, recipe: RecipeInfo, params: Record<string, unknown>, count: number, label: string, sig: string, run: FlowRun, then?: GenRequest['then']): Promise<ID[]> {
  ensureAvailable(recipe)
  const origin = { type: 'flow' as const, id: flowId, sub: node.id }
  const jobs: GenJob[] = await useGen.getState().submit(
    run.pin({
      recipeId: recipe.id,
      params,
      batch: Math.max(1, Math.min(4, count)),
      label,
      origin,
      ...(then ? { then: { ...then, request: { ...then.request, origin } } } : {})
    })
  )
  const ids = jobs.map((j) => j.id)
  setRun(node.id, { status: 'running', jobIds: ids })
  await patchNode(flowId, node.id, { pending: ids, pendingSig: sig })
  return collect(ids)
}

async function collect(jobIds: ID[]): Promise<ID[]> {
  // A render with a follow-up (the image editor matching a reference) is done when its last job is.
  const done = await Promise.all(jobIds.map((id) => waitForChain(id)))
  const outputs = done.flatMap((j) => j.outputs)
  if (!outputs.length) {
    const err = done.find((j) => j.status === 'error')?.error
    throw new Error(done.every((j) => j.status === 'canceled') ? 'Canceled' : (err ?? 'Nothing came back from the render'))
  }
  return outputs
}

/** Store fresh results: a changed setup replaces old picks; re-running the same setup adds more to choose from. */
async function keepResults(flowId: ID, node: FlowNode, sig: string, fresh: ID[]): Promise<void> {
  const cur = getFlow(flowId).nodes.find((n) => n.id === node.id) ?? node
  const same = cur.data.sig === sig
  const old = same && Array.isArray(cur.data.results) ? (cur.data.results as ID[]) : []
  const results = [...fresh, ...old.filter((id) => !fresh.includes(id))].slice(0, 12)
  const selected = same && str(cur.data.selected) && results.includes(str(cur.data.selected)) ? str(cur.data.selected) : fresh[0]
  await patchNode(flowId, node.id, { results, selected, sig, pending: null, pendingSig: null })
}

/** The plan's pick when it's there and ready (the Model node's choice is handled by the caller). */
function planned(pick: FlowRun['image'], ok: (r: RecipeInfo) => boolean = () => true): { recipe: RecipeInfo; model?: string } | undefined {
  const r = recipeById(pick?.recipeId)
  return r?.available && ok(r) ? { recipe: r, model: pick?.model } : undefined
}

async function runPortrait(flowId: ID, node: FlowNode, inputs: Record<string, unknown>, sig: string, run: FlowRun): Promise<void> {
  const brief = inputs.brief as Brief | undefined
  const look = brief?.appearance.trim() || brief?.concept.trim()
  if (!look) throw new Error('Describe the character in the Idea node first')
  const mv = inputs.model as ModelValue | undefined
  const ref = str(inputs.image) || undefined
  const recipes = useGen.getState().recipes
  // The Model node wins; else the portraits' model (Settings → Images); else what the plan picked for the idea
  // (anime → Anima…); else the usual order.
  const own = mv ? undefined : chosenRecipe('portraits')
  const plan = recipeById(mv?.recipeId) || own ? undefined : ref ? (planned(run.edit, takesImages) ?? planned(run.image)) : planned(run.image)
  let recipe = recipeById(mv?.recipeId) ?? own ?? plan?.recipe
  if (!recipe) recipe = ref ? (pickEditRecipe(recipes) ?? pickTextImageRecipe(recipes)) : pickTextImageRecipe(recipes)
  if (!recipe) throw new Error('No image model is available. Start ComfyUI and check Models.')
  const withRef = !!ref && takesImages(recipe)
  const d = node.data
  const ownModel = own?.id === recipe.id ? imageChoice('portraits').params?.model : undefined
  const file = mv?.recipeId === recipe.id ? mv.model : plan?.recipe.id === recipe.id ? plan.model : typeof ownModel === 'string' ? ownModel : undefined
  const keep = withRef ? (recipe.id === 'flux2-klein' ? 'Keep the exact same person from image 1: identical face, hair and skin tone' : 'Keep the exact same person from <image1>: identical face, hair and skin tone') : ''
  // Written the way the chosen model reads prompts: Danbooru tags for anime checkpoints, prose for the rest.
  const fmt = promptFormat(recipe.id, file, { refs: withRef })
  const tagged = fmt.format === 'danbooru' || fmt.format === 'pony' || fmt.format === 'anima'
  const prompt = tagged
    ? buildPrompt(fmt, {
        subjects: [{ tags: await run.step('text', () => tagsFor(look, run.llm ?? defaultLlm())), view: 'front' }],
        cameraTags: [str(d.framing) === 'full' ? 'full body' : str(d.framing) === 'head' ? 'portrait' : 'upper body', 'looking at viewer', 'standing'],
        settingTags: ['simple background', 'grey background'],
        style: str(d.style) || undefined,
        extra: mv?.words.length ? mv.words.join(', ') : undefined
      })
    : [
        keep,
        FRAMING[str(d.framing)] ?? FRAMING.half,
        look,
        str(d.style) && `Style: ${str(d.style)}`,
        'Plain soft studio background, even lighting, sharp focus, highly detailed',
        mv?.words.length ? mv.words.join(', ') : ''
      ]
        .filter(Boolean)
        .join('. ')
  const params: Record<string, unknown> = { prompt, aspect: str(d.aspect) || '3:4', ...modelParams(mv, recipe, 'portraits') }
  if (!params.model && file) params.model = file
  if (fmt.negative && recipe.params.some((p) => p.key === 'negative')) params.negative = fmt.negative
  if (withRef) params.images = [ref]
  // A reference photo and a model that paints from words: it paints the portrait in its look, then the image editor
  // makes the person exactly the one in the photo (the photo was simply left out before).
  let then: GenRequest['then']
  if (ref && !withRef) {
    const editor = planned(run.edit, takesImages)?.recipe ?? pickEditRecipe(recipes)
    if (editor) {
      const img = (n: number): string => (editor.id === 'flux2-klein' ? `image ${n}` : `<image${n}>`)
      then = {
        request: withEditSettings({
          recipeId: editor.id,
          params: {
            prompt: `Make the person in ${img(1)} exactly the person in ${img(2)}: identical face, facial features, hair and skin tone. Keep ${img(1)}'s art style, pose, framing, clothes, background and light.`,
            images: [ref],
            sizeFrom: 'reference'
          },
          label: `${brief?.name || 'Character'} · Portrait`
        }),
        into: 'images'
      }
    }
  }
  const use = recipe
  const out = await run.step('images', () => render(flowId, node, use, params, Number(d.count ?? 4), `${brief?.name || 'Character'} · Portrait`, sig, run, then))
  await keepResults(flowId, node, sig, out)
}

async function runEdit(flowId: ID, node: FlowNode, inputs: Record<string, unknown>, sig: string, run: FlowRun): Promise<void> {
  const image = str(inputs.image)
  if (!image) throw new Error('Connect an image to edit')
  const instruction = str(node.data.instruction).trim()
  if (!instruction) throw new Error('Say what to change')
  const mv = inputs.model as ModelValue | undefined
  const recipes = useGen.getState().recipes
  let recipe = recipeById(mv?.recipeId)
  if (!takesImages(recipe)) recipe = planned(run.edit, takesImages)?.recipe ?? pickEditRecipe(recipes) ?? recipes.find((r) => r.id === 'flux-kontext' && r.available)
  if (!recipe) throw new Error('Edits need Qwen Image 2.1 Edit, Flux 2 Klein or Flux Kontext. Start ComfyUI and check Models.')
  const keep = recipe.id === 'flux2-klein' ? 'Keep the same person from image 1 — identical face, hair and skin tone.' : 'Keep the same person from <image1> — identical face, hair and skin tone.'
  const words = mv?.words.length ? ` ${mv.words.join(', ')}` : ''
  const params = { prompt: `${instruction}. ${keep}${words}`, images: [image], sizeFrom: 'reference', aspect: '3:4', ...modelParams(mv, recipe, 'edits') }
  const use = recipe
  const out = await run.step('images', () => render(flowId, node, use, params, Number(node.data.count ?? 2), 'Character · Edit', sig, run))
  await keepResults(flowId, node, sig, out)
}

async function runCharacter(flowId: ID, node: FlowNode, inputs: Record<string, unknown>, sig: string): Promise<void> {
  const image = str(inputs.image)
  if (!image) throw new Error('Connect a reference — a Portrait, Edit or Reference node')
  const brief = inputs.brief as Brief | undefined
  const voice: CharacterVoice | undefined = (inputs.voice as CharacterVoice | undefined) ?? (brief?.voice ? { design: brief.voice } : undefined)
  const name = brief?.name.trim() || 'New character'
  const existing = str(node.data.characterId) ? db.get('characters', str(node.data.characterId)) : undefined
  let c: Character
  if (existing) {
    const patch: Partial<Character> = { referenceAssetId: image, updatedAt: Date.now() }
    if (brief?.name.trim()) patch.name = name
    if (brief?.appearance.trim()) patch.appearance = brief.appearance.trim()
    if (brief?.personality.trim()) patch.description = brief.personality.trim()
    if (voice) patch.voice = voice
    await db.patch('characters', existing.id, patch)
    c = { ...existing, ...patch }
  } else {
    c = await createCharacter({ name, referenceAssetId: image, detail: 'studio', appearance: brief?.appearance.trim() })
    const extra: Partial<Character> = {}
    if (brief?.personality.trim()) extra.description = brief.personality.trim()
    if (voice) extra.voice = voice
    if (Object.keys(extra).length) await db.patch('characters', c.id, extra)
  }
  // The picked render belongs to this character now (it shows under their generations).
  const asset: Asset | undefined = db.get('assets', image)
  if (asset && !asset.characterIds?.includes(c.id)) await db.patch('assets', image, { characterIds: [...(asset.characterIds ?? []), c.id] })
  await patchNode(flowId, node.id, { characterId: c.id, sig })
}

async function runSheet(flowId: ID, node: FlowNode, inputs: Record<string, unknown>, sig: string, run: FlowRun): Promise<void> {
  const id = str(inputs.character)
  const c = id ? db.get('characters', id) : undefined
  if (!c) throw new Error('Run the Character node first')
  const detail = node.data.detail === 'compact' ? 'compact' : 'studio'
  if (c.sheetDetail !== detail) await db.patch('characters', c.id, { sheetDetail: detail })
  const mv = inputs.model as ModelValue | undefined
  // The Model node's model; else the sheets' model (Settings → Images); else the plan's / the image editor. A model that
  // paints from words paints each panel, and the image editor makes it the character.
  const own = mv ? undefined : chosenRecipe('sheets')
  const pick = recipeById(mv?.recipeId) ?? own
  const paint = sheetPainter(pick)
  let recipe = takesImages(pick) ? pick : undefined
  if (!takesImages(recipe)) recipe = planned(run.edit, takesImages)?.recipe ?? pickEditRecipe()
  if (!recipe) throw new Error('Character sheets need Qwen Image 2.1 Edit or Flux 2 Klein. Start ComfyUI and check that the model is installed.')
  ensureAvailable(recipe)
  if (paint) ensureAvailable(paint)
  const edit = recipe
  const params = mv?.recipeId === edit.id ? { ...modelParams(mv, edit), words: mv.words } : mv ? undefined : modelParams(undefined, edit, 'sheets')
  const sheet: Character = { ...c, sheetDetail: detail }
  // Painting: the Model node's file / LoRAs / settings (or the sheets' own), and the look as tags when the model reads them.
  const paintParams = paint ? modelParams(mv, paint, 'sheets') : {}
  const paintFile = typeof paintParams.model === 'string' ? paintParams.model : undefined
  const tags = paint ? await sheetLookTags(sheet, paint, paintFile, run) : undefined
  const panel = (s: SlotDef): GenRequest => {
    if (!paint) return sheetSlotRequest(sheet, s, edit, params)
    const req = paintedSheetRequest(sheet, s, paint, edit, { model: paintFile, tags, words: mv?.words })
    const negative = [req.params.negative, paintParams.negative].filter((x) => typeof x === 'string' && x.trim()).join(', ')
    return { ...req, params: { ...req.params, ...paintParams, ...(negative ? { negative } : {}) } }
  }
  await run.step('images', async () => {
    const ids: ID[] = []
    for (const s of slotsFor(detail)) ids.push(...(await useGen.getState().submit(run.pin(panel(s)))).map((j) => j.id))
    // Taking turns with the text model on one GPU: the images' turn lasts until the sheet is in.
    if (run.plan?.sequence) {
      setRun(node.id, { status: 'running', jobIds: ids })
      await Promise.all(ids.map((j) => waitForChain(j)))
    }
  })
  await patchNode(flowId, node.id, { sig })
}

/** Is the node's last result still current? */
function upToDate(flow: CharacterFlow, node: FlowNode): boolean {
  const sig = signature(flow, node)
  if (node.data.sig !== sig) return false
  if (node.kind === 'portrait' || node.kind === 'edit') return Array.isArray(node.data.results) && node.data.results.length > 0
  if (node.kind === 'character') return !!db.get('characters', str(node.data.characterId))
  if (node.kind === 'sheet') {
    const c = db.get('characters', str(inputsOf(flow, node).character))
    return !!c && Object.keys(c.sheet).length > 0
  }
  return true
}

/**
 * What these nodes need, for the flow planner: the portrait's idea and style pick the image family, a
 * reference or an Edit / Sheet node needs an edit model, tags for tag-trained models may need text. A
 * Model node's recipe (and file) is the user's choice; LoRAs pull towards the family they fit.
 */
async function flowRequest(flow: CharacterFlow, nodes: FlowNode[]): Promise<FlowRequest | undefined> {
  const needs: FlowNeeds = {}
  let prompt = ''
  for (const node of nodes) {
    const inputs = inputsOf(flow, node)
    const mv = inputs.model as ModelValue | undefined
    // No Model node: the kind of picture's own model (Settings → Images) is just as explicit.
    const use = node.kind === 'portrait' ? 'portraits' : node.kind === 'sheet' ? 'sheets' : 'edits'
    const own = mv ? undefined : chosenRecipe(use)
    const ownModel = own ? imageChoice(use).params?.model : undefined
    const chosen = recipeById(mv?.recipeId) ?? own
    const explicit = chosen ? { recipeId: chosen.id, model: (own ? (typeof ownModel === 'string' ? ownModel : undefined) : mv?.model) || undefined } : {}
    const loraBases = !chosen && mv?.loras.length ? (await loraInfo(mv.loras).catch(() => [])).map((l) => l.base).filter((b): b is string => !!b) : undefined
    if (node.kind === 'portrait') {
      const brief = inputs.brief as Brief | undefined
      const intent = [brief?.appearance.trim() || brief?.concept.trim(), str(node.data.style)].filter(Boolean).join('. ')
      prompt ||= brief?.concept.trim() || intent
      const count = Number(node.data.count ?? 4)
      if (str(inputs.image) && (!chosen || takesImages(chosen))) needs.edit ??= { intent, ...explicit, loraBases, count }
      else needs.image ??= { intent, ...explicit, loraBases, count }
      // Danbooru tags for tag-trained models come from the text model (only if the model reads tags).
      needs.text ??= { purpose: 'extract', optional: true, calls: 1, context: 2048 }
    } else if (node.kind === 'edit') {
      needs.edit ??= { intent: str(node.data.instruction), ...(takesImages(chosen) ? explicit : {}), count: Number(node.data.count ?? 2) }
    } else if (node.kind === 'sheet') {
      const c = db.get('characters', str(inputs.character))
      // A model that paints from words paints each panel; the image editor then makes it the character.
      if (sheetPainter(chosen)) {
        needs.image ??= { intent: c?.appearance || prompt, ...explicit, count: 9 }
        if (paintsWithTags(chosen!, (explicit as { model?: string }).model)) needs.text ??= { purpose: 'extract', optional: true, calls: 1, context: 2048 }
      }
      needs.edit ??= { intent: c?.appearance || prompt, ...(takesImages(chosen) ? explicit : {}), count: 9 }
    }
  }
  if (!needs.image && !needs.edit && !needs.text) return undefined
  return { kind: 'studio-flow', label: nodes.length === 1 ? SPECS[nodes[0].kind].title : 'Character workflow', prompt, needs }
}

/** Plan the models for these nodes (null = the user cancelled at the plan). */
async function planRun(flow: CharacterFlow, nodes: FlowNode[]): Promise<FlowRun | null> {
  const req = await flowRequest(flow, nodes)
  if (!req) return passthroughRun()
  try {
    return await startFlow(req)
  } catch (err) {
    if (isFlowCanceled(err)) return null
    throw err
  }
}

async function runWith(flowId: ID, nodeId: string, run: FlowRun): Promise<void> {
  const flow = getFlow(flowId)
  const node = flow.nodes.find((n) => n.id === nodeId)
  if (!node) return
  const inputs = inputsOf(flow, node)
  const sig = signature(flow, node)
  const missing = SPECS[node.kind].inputs.filter((p) => p.required && inputs[p.id] === undefined)
  setRun(nodeId, { status: 'running' })
  try {
    if (missing.length) throw new Error(`Connect ${missing.map((p) => p.label.toLowerCase()).join(' and ')} first${missing.some((p) => p.type === 'image') ? ' (and run it)' : ''}`)
    if (node.kind === 'portrait') await runPortrait(flowId, node, inputs, sig, run)
    else if (node.kind === 'edit') await runEdit(flowId, node, inputs, sig, run)
    else if (node.kind === 'character') await runCharacter(flowId, node, inputs, sig)
    else if (node.kind === 'sheet') await runSheet(flowId, node, inputs, sig, run)
    setRun(nodeId, { status: 'done' })
  } catch (err) {
    await patchNode(flowId, nodeId, { pending: null, pendingSig: null }).catch(() => {})
    setRun(nodeId, { status: 'error', error: errorText(err) })
    throw err
  }
}

/** Run one node with whatever its inputs currently hold. */
export async function runNode(flowId: ID, nodeId: string): Promise<void> {
  if (useRuns.getState().nodes[nodeId]?.status === 'running') return
  const flow = getFlow(flowId)
  const node = flow.nodes.find((n) => n.id === nodeId)
  if (!node) return
  setRun(nodeId, { status: 'running' })
  let run: FlowRun | null
  try {
    run = await planRun(flow, [node])
  } catch (err) {
    setRun(nodeId, { status: 'error', error: errorText(err) })
    throw err
  }
  if (!run) return setRun(nodeId, null)
  try {
    await runWith(flowId, nodeId, run)
  } finally {
    run.done()
  }
}

/** Run the whole workflow in order, skipping steps whose results are still current. One plan covers it all. */
export async function runFlow(flowId: ID, opts: { force?: boolean } = {}): Promise<void> {
  if (useRuns.getState().flows[flowId]) return
  useRuns.setState((s) => ({ flows: { ...s.flows, [flowId]: true } }))
  let run: FlowRun | null = null
  try {
    const flow = getFlow(flowId)
    const todo = topo(flow).filter((n) => SPECS[n.kind].runs && (opts.force || !upToDate(flow, n)))
    if (!todo.length) return
    run = await planRun(flow, todo)
    if (!run) return
    for (const n of topo(getFlow(flowId))) {
      if (!SPECS[n.kind].runs) continue
      const cur = getFlow(flowId)
      const node = cur.nodes.find((x) => x.id === n.id)
      if (!node || (!opts.force && upToDate(cur, node)) || useRuns.getState().nodes[node.id]?.status === 'running') continue
      await runWith(flowId, node.id, run)
    }
  } finally {
    run?.done()
    useRuns.setState((s) => {
      const flows = { ...s.flows }
      delete flows[flowId]
      return { flows }
    })
  }
}

/** Renders still queued from an earlier visit (or before a restart): pick their results up. */
export function resumePending(flow: CharacterFlow): void {
  for (const node of flow.nodes) {
    const pending = Array.isArray(node.data.pending) ? (node.data.pending as ID[]) : []
    if (!pending.length || useRuns.getState().nodes[node.id]) continue
    const sig = str(node.data.pendingSig) || signature(flow, node)
    setRun(node.id, { status: 'running', jobIds: pending })
    collect(pending)
      .then((out) => keepResults(flow.id, node, sig, out))
      .then(() => setRun(node.id, { status: 'done' }))
      .catch(async (err) => {
        await patchNode(flow.id, node.id, { pending: null, pendingSig: null }).catch(() => {})
        setRun(node.id, { status: 'error', error: errorText(err) })
      })
  }
}

/** Idea node: let the default text model invent the name, look, personality and voice. */
export async function expandIdea(flowId: ID, nodeId: string): Promise<void> {
  if (!defaultLlm()) throw new Error('Add a text model under Connectors first')
  const node = getFlow(flowId).nodes.find((n) => n.id === nodeId)
  if (!node) return
  const concept = str(node.data.concept).trim()
  const name = str(node.data.name).trim()
  if (!concept && !name) throw new Error('Write the idea first')
  // Creative writing: the default model, placed where it fits (not onto a GPU full with an image model).
  let run: FlowRun
  try {
    run = await startFlow({ kind: 'studio-idea', label: 'Expand the idea', prompt: concept || name, needs: { text: { purpose: 'creative', context: 2048 } } })
  } catch (err) {
    if (isFlowCanceled(err)) return
    throw err
  }
  const llm = run.llm ?? defaultLlm()!
  const r = await run.step('text', () =>
    invoke('llm:complete', {
      connectorId: llm.connectorId,
      model: llm.model,
      // Character skills the user turned on (a backstory rubric…) join the prompt — `lib/skills.ts`.
      system: withSkillPrompts(
        'You design characters for stories and image generation. Reply with one JSON object only: {"name": string, "appearance": string, "personality": string, "voice": string}. appearance: 40–70 words for image prompts — apparent age, build, face, eyes, hair, skin, outfit, accessories, distinctive marks; no name, no story. personality: 2–3 sentences on temperament, history and what they want. voice: one short line describing how they sound (pitch, pace, accent, texture).',
        'characters'
      ),
      messages: [{ role: 'user', content: `Character idea: ${concept || '(none)'}${name ? `\nTheir name is ${name} — keep it.` : ''}` }],
      maxTokens: 700,
      temperature: 0.85,
      json: true
    })
  ).finally(() => run.done())
  const j = parseJsonLoose<Partial<Record<'name' | 'appearance' | 'personality' | 'voice', unknown>>>(r.text)
  if (!j) throw new Error("The model's answer wasn't usable — try again or pick another model")
  const pick = (k: 'name' | 'appearance' | 'personality' | 'voice'): string | undefined => (typeof j[k] === 'string' && (j[k] as string).trim() ? (j[k] as string).trim() : undefined)
  const patch: Record<string, unknown> = {}
  if (!name && pick('name')) patch.name = pick('name')
  for (const k of ['appearance', 'personality', 'voice'] as const) if (pick(k)) patch[k] = pick(k)
  await patchNode(flowId, nodeId, patch)
}
