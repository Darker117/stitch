// ComfyUI workflow import: API-format graphs as they are, UI-format workflows converted with the node
// definitions of a running ComfyUI, then the inputs worth exposing detected (`workflows.ts`).
import type { SkillWorkflowDoc } from '@shared/types'
import { slugify } from '@shared/skills'
import { allInstances } from '../comfy'
import { detectBindings, detectKind, isApiGraph } from './workflows'

type ApiGraph = SkillWorkflowDoc['graph']

interface UiNode {
  id: number
  type: string
  mode?: number
  inputs?: { name: string; type: string; link: number | null; widget?: { name: string } }[]
  outputs?: { name: string; type: string; links?: number[] | null }[]
  widgets_values?: unknown[] | Record<string, unknown>
  title?: string
}

interface UiWorkflow {
  nodes: UiNode[]
  links: (number | string)[][] | { id: number; origin_id: number; origin_slot: number; target_id: number; target_slot: number; type: string }[]
  definitions?: { subgraphs?: unknown[] }
}

const LINK_TYPES = new Set(['MODEL', 'CLIP', 'VAE', 'CONDITIONING', 'LATENT', 'IMAGE', 'MASK', 'AUDIO', 'VIDEO', 'CONTROL_NET', 'SIGMAS', 'SAMPLER', 'GUIDER', 'NOISE', 'CLIP_VISION', 'CLIP_VISION_OUTPUT', 'STYLE_MODEL', 'UPSCALE_MODEL', 'GLIGEN', 'WEBCAM'])

type InputSpec = [unknown, Record<string, unknown>?]

function isWidget(spec: InputSpec): boolean {
  const t = spec[0]
  if (Array.isArray(t)) return true
  if (typeof t !== 'string') return false
  if (LINK_TYPES.has(t) || t === '*' || t.includes(',')) return false
  return ['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO'].includes(t)
}

/** Best-effort conversion of a UI-format workflow (no subgraphs) to API format. */
function uiToApi(ui: UiWorkflow, objectInfo: Record<string, { input: { required?: Record<string, InputSpec>; optional?: Record<string, InputSpec> } }>): ApiGraph {
  if (ui.definitions?.subgraphs?.length) {
    throw new Error('This workflow uses subgraphs. In ComfyUI choose Workflow → Export (API) and import that file instead.')
  }
  const links = new Map<number, [number, number]>()
  for (const l of ui.links as unknown[]) {
    if (Array.isArray(l)) links.set(Number(l[0]), [Number(l[1]), Number(l[2])])
    else {
      const o = l as { id: number; origin_id: number; origin_slot: number }
      links.set(o.id, [o.origin_id, o.origin_slot])
    }
  }
  const byId = new Map(ui.nodes.map((n) => [n.id, n]))
  const resolve = (linkId: number | null | undefined, guard = 0): [string, number] | undefined => {
    if (linkId == null || guard > 20) return undefined
    const l = links.get(linkId)
    if (!l) return undefined
    const src = byId.get(l[0])
    if (!src) return undefined
    if (src.type === 'Reroute' || src.mode === 4) {
      const through = src.inputs?.find((i) => i.link != null)
      return resolve(through?.link, guard + 1)
    }
    return [String(src.id), l[1]]
  }
  const graph: ApiGraph = {}
  for (const n of ui.nodes) {
    if (n.mode === 2 || n.mode === 4) continue
    const info = objectInfo[n.type]
    if (!info) continue // notes, reroutes, frontend-only nodes
    const inputs: Record<string, unknown> = {}
    const specs: [string, InputSpec][] = [...Object.entries(info.input.required ?? {}), ...Object.entries(info.input.optional ?? {})]
    const wv = n.widgets_values
    if (wv && !Array.isArray(wv)) {
      for (const [k] of specs) if (k in wv) inputs[k] = wv[k]
    } else if (Array.isArray(wv)) {
      let i = 0
      for (const [name, spec] of specs) {
        if (!isWidget(spec)) continue
        if (i >= wv.length) break
        inputs[name] = wv[i++]
        const opts = spec[1] ?? {}
        if (opts.control_after_generate || ((name === 'seed' || name === 'noise_seed') && spec[0] === 'INT')) i++
        if (opts.image_upload || opts.audio_upload || opts.video_upload) i++
      }
    }
    for (const inp of n.inputs ?? []) {
      const src = resolve(inp.link)
      if (src) inputs[inp.widget?.name ?? inp.name] = src
    }
    graph[String(n.id)] = { class_type: n.type, inputs, ...(n.title ? { _meta: { title: n.title } } : {}) }
  }
  return graph
}

/** A ComfyUI workflow file → a skill workflow (API format, inputs detected). */
export async function analyzeWorkflow(json: string, name?: string): Promise<SkillWorkflowDoc> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new Error('That file is not valid JSON')
  }
  let graph: ApiGraph
  const obj = parsed as Record<string, unknown>
  if (Array.isArray(obj.nodes)) {
    const inst = allInstances().find((i) => i.online)
    if (!inst) throw new Error('Start ComfyUI first — converting a UI workflow needs its node definitions.')
    const info = (await inst.client.objectInfo()) as Parameters<typeof uiToApi>[1]
    graph = uiToApi(obj as unknown as UiWorkflow, info)
  } else if (obj.stitch === 'workflow' && isApiGraph(obj.graph)) {
    graph = obj.graph
  } else if (isApiGraph(obj)) {
    graph = obj
  } else {
    throw new Error('Unrecognised workflow format')
  }
  const label = name?.trim() || 'Workflow'
  return {
    id: slugify(label).slice(0, 40) || 'workflow',
    name: label,
    description: `Custom ComfyUI workflow · ${Object.keys(graph).length} nodes`,
    kind: detectKind(graph),
    graph,
    bindings: detectBindings(graph)
  }
}
