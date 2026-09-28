// ComfyUI workflows inside skills: input detection, the recipes they add to Generate (`skill:<skillId>` for a
// skill's first workflow, `skill:<skillId>/<workflowId>` for the others — the first form is what workflow
// skills made before skills became plugins used, so their jobs and settings keep working) and lookup for
// the job queue (`comfy/jobs.ts`). No ComfyUI imports here: the queue imports this module.
import type { GenKind, ParamType, RecipeInfo, SkillDoc, SkillWorkflowDoc } from '@shared/types'
import { db } from '../../store'

type ApiGraph = SkillWorkflowDoc['graph']
type Binding = SkillWorkflowDoc['bindings'][number]

export function detectKind(graph: ApiGraph): GenKind {
  const types = Object.values(graph).map((n) => n.class_type)
  if (types.some((t) => /SaveVideo|VideoCombine|SaveAnimated|SaveWEBM/i.test(t))) return 'video'
  if (types.some((t) => /SaveAudio/i.test(t))) return 'audio'
  return 'image'
}

export function detectBindings(graph: ApiGraph): Binding[] {
  const out: Binding[] = []
  const used = new Set<string>()
  const add = (b: Omit<Binding, 'key'> & { key?: string }): void => {
    let key = b.key ?? b.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')
    let n = 2
    while (used.has(key)) key = `${b.key ?? key}_${n++}`
    used.add(key)
    out.push({ ...b, key } as Binding)
  }
  // Which text encoders feed a sampler's negative input?
  const negatives = new Set<string>()
  for (const n of Object.values(graph)) {
    const neg = n.inputs.negative
    if (Array.isArray(neg)) negatives.add(String(neg[0]))
  }
  let prompts = 0
  let images = 0
  let audios = 0
  for (const [id, n] of Object.entries(graph)) {
    const title = n._meta?.title
    const textKey = ['text', 'prompt', 'value', 'tags'].find((k) => typeof n.inputs[k] === 'string')
    const isTextNode = /TextEncode|PrimitiveString|H3ImageToVideo|H3ReferenceToVideo|StringMultiline/i.test(n.class_type)
    if (textKey && isTextNode) {
      const neg = negatives.has(id) || /neg/i.test(title ?? '')
      if (neg) add({ key: 'negative', label: 'Negative prompt', type: 'text', node: id, input: textKey, default: n.inputs[textKey] })
      else add({ key: prompts++ ? undefined : 'prompt', label: prompts > 1 ? title ?? `Prompt ${prompts}` : 'Prompt', type: prompts > 1 ? 'text' : 'prompt', node: id, input: textKey, default: n.inputs[textKey] })
    }
    if (n.class_type === 'LoadImage') add({ key: images++ ? undefined : 'image', label: title && title !== 'Load Image' ? title : `Image ${images}`, type: 'image', node: id, input: 'image' })
    if (/LoadAudio/.test(n.class_type)) add({ key: audios++ ? undefined : 'audio', label: title ?? `Audio ${audios}`, type: 'audio', node: id, input: 'audio' })
    if (n.class_type === 'LoadVideo') add({ label: title ?? 'Video', type: 'video' as ParamType, node: id, input: 'file' })
    for (const seedKey of ['seed', 'noise_seed']) {
      if (typeof n.inputs[seedKey] === 'number' && !used.has('seed')) add({ key: 'seed', label: 'Seed', type: 'seed', node: id, input: seedKey, default: -1 })
    }
    if (/KSampler$|BasicScheduler/.test(n.class_type) && typeof n.inputs.steps === 'number' && !used.has('steps')) {
      add({ key: 'steps', label: 'Steps', type: 'int', node: id, input: 'steps', default: n.inputs.steps, min: 1, max: 150 })
    }
    if (/EmptyLatentImage|EmptyFlux2LatentImage|EmptySD3LatentImage/.test(n.class_type) && typeof n.inputs.width === 'number' && !used.has('width')) {
      add({ key: 'width', label: 'Width', type: 'int', node: id, input: 'width', default: n.inputs.width, min: 64, max: 4096 })
      add({ key: 'height', label: 'Height', type: 'int', node: id, input: 'height', default: n.inputs.height, min: 64, max: 4096 })
    }
  }
  return out
}

export function isApiGraph(obj: unknown): obj is ApiGraph {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const nodes = Object.values(obj as Record<string, unknown>)
  return nodes.length > 0 && nodes.every((n) => typeof n === 'object' && n !== null && 'class_type' in n && 'inputs' in n)
}

/**
 * A `workflows/*.json` file: Stitch's wrapper (`{ stitch: 'workflow', name, kind, bindings, graph }`) or a raw
 * API-format graph (inputs detected). UI-format workflows need ComfyUI to convert — they are converted on import.
 */
export function readWorkflowFile(json: string, id: string): { wf?: SkillWorkflowDoc; problem?: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { problem: `workflows/${id}.json is not valid JSON` }
  }
  const o = parsed as Record<string, unknown>
  const name = id.replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
  if (o && o.stitch === 'workflow' && isApiGraph(o.graph)) {
    const graph = o.graph
    return {
      wf: {
        id,
        name: typeof o.name === 'string' && o.name ? o.name : name,
        description: typeof o.description === 'string' ? o.description : undefined,
        kind: o.kind === 'video' || o.kind === 'audio' || o.kind === 'image' ? o.kind : detectKind(graph),
        graph,
        bindings: Array.isArray(o.bindings) ? (o.bindings as Binding[]) : detectBindings(graph),
        estSeconds: typeof o.estSeconds === 'number' ? o.estSeconds : undefined
      }
    }
  }
  if (isApiGraph(parsed)) return { wf: { id, name, kind: detectKind(parsed), graph: parsed, bindings: detectBindings(parsed) } }
  if (Array.isArray(o?.nodes)) return { problem: `workflows/${id}.json is a ComfyUI UI workflow — re-import it with ComfyUI running, or export it with Workflow → Export (API).` }
  return { problem: `workflows/${id}.json is not a ComfyUI workflow` }
}

export function workflowFileText(wf: SkillWorkflowDoc): string {
  return JSON.stringify({ stitch: 'workflow', name: wf.name, description: wf.description, kind: wf.kind, estSeconds: wf.estSeconds, bindings: wf.bindings, graph: wf.graph }, null, 2)
}

const recipeIdOf = (skill: SkillDoc, i: number): string => (i === 0 ? `skill:${skill.id}` : `skill:${skill.id}/${skill.workflows[i].id}`)

/** Generate's recipe list: the workflows of enabled skills (Generate not switched off). */
export function workflowRecipes(): RecipeInfo[] {
  const out: RecipeInfo[] = []
  for (const s of db('skills').list()) {
    if (!s.enabled || !Array.isArray(s.workflows) || s.areaOff?.includes('generate')) continue
    s.workflows.forEach((wf, i) =>
      out.push({
        id: recipeIdOf(s, i),
        name: s.workflows.length > 1 ? `${s.name} · ${wf.name}` : s.name,
        kind: wf.kind,
        mode: 'skill',
        family: 'Skill',
        description: wf.description || s.description,
        params: wf.bindings.map((b) => ({ key: b.key, label: b.label, type: b.type, default: b.default, min: b.min, max: b.max, options: b.options })),
        requires: [],
        estSeconds: wf.estSeconds,
        builtin: false,
        available: true,
        missing: []
      })
    )
  }
  return out
}

/** The skill and workflow behind a `skill:…` recipe id (disabled skills included, so queued jobs still run). */
export function workflowForRecipe(recipeId: string): { skill: SkillDoc; wf: SkillWorkflowDoc } | undefined {
  if (!recipeId.startsWith('skill:')) return undefined
  const [skillId, wfId] = recipeId.slice(6).split('/')
  const skill = db('skills').get(skillId)
  if (!skill || !Array.isArray(skill.workflows) || !skill.workflows.length) return undefined
  const wf = wfId ? skill.workflows.find((w) => w.id === wfId) : skill.workflows[0]
  return wf ? { skill, wf } : undefined
}
