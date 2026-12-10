// Model files on linked PCs, in this PC's pickers (`node scripts/test-linked-models.mjs`). Nothing is copied: a node
// sends its library (what its Models page knows — name, size, family, Civitai facts, whether it has a thumbnail) and
// the main lists the files it lacks itself as `remote` entries with the PCs that hold them (`on`). A job that picks one
// runs on that PC's ComfyUI with its own copy (main `services/comfy/jobs.ts pickedOn`).
import type { LocalModel, ModelMeta } from './types'

/** One model file as a node describes it to a main (`models.library`): no long texts, no paths into its folders. */
export interface LinkedModelWire {
  folder: string
  name: string
  size: number
  kind: LocalModel['kind']
  arch?: LocalModel['arch']
  bundles?: LocalModel['bundles']
  meta?: Omit<ModelMeta, 'description' | 'versionDescription' | 'previewPath' | 'thumbPath' | 'stats' | 'fileMeta'>
  /** Its small preview on the node (a file name in its `model-thumbs`), fetched once with `models.thumb`. */
  thumb?: string
}

/** A node's thumbnail names: Stitch's own (sha1 prefix + .jpg) — nothing else is ever asked for or served. */
export const THUMB_NAME = /^[0-9a-f]{24}\.jpg$/

/** What a node sends about one of its files. */
export function wireModel(m: LocalModel): LinkedModelWire {
  const thumb = m.meta?.thumbPath?.split(/[\\/]/).pop()
  let meta: LinkedModelWire['meta']
  if (m.meta) {
    const { description: _d, versionDescription: _v, previewPath: _p, thumbPath: _t, stats: _s, fileMeta: _f, ...rest } = m.meta
    meta = rest
  }
  return {
    folder: m.folder,
    name: m.name,
    size: m.size,
    kind: m.kind,
    ...(m.arch ? { arch: m.arch } : {}),
    ...(m.bundles?.length ? { bundles: m.bundles } : {}),
    ...(meta ? { meta } : {}),
    ...(thumb && THUMB_NAME.test(thumb) ? { thumb } : {})
  }
}

/** ComfyUI finds a model by its file name in any subfolder; diffusion models and `unet` are one folder to it. */
export function linkedKey(folder: string, name: string): string {
  const f = folder === 'unet' || folder === 'unet_gguf' ? 'diffusion_models' : folder
  return `${f}|${(name.split('/').pop() ?? name).toLowerCase()}`
}

export interface LinkedPc {
  id: string
  name: string
  online: boolean
  models: LinkedModelWire[]
  /** Where this PC keeps that PC's thumbnail (a file it has already fetched), if it has it yet. */
  thumbAt: (thumb: string) => string | undefined
}

/**
 * The model files only linked PCs have, one entry per file (a file on two linked PCs lists both in `on`, the one that's
 * online first). Text models (GGUF in the LLM folders) never come: the text engine streams those to a node itself.
 */
export function linkedOnly(local: Pick<LocalModel, 'folder' | 'name'>[], pcs: LinkedPc[]): LocalModel[] {
  const here = new Set(local.map((m) => linkedKey(m.folder, m.name)))
  const out = new Map<string, LocalModel>()
  for (const pc of [...pcs].sort((a, b) => Number(b.online) - Number(a.online))) {
    for (const w of pc.models) {
      if (/^llm/i.test(w.folder)) continue
      const k = linkedKey(w.folder, w.name)
      if (here.has(k)) continue
      const seen = out.get(k)
      if (seen) {
        if (!seen.on!.some((o) => o.id === pc.id)) seen.on!.push({ id: pc.id, name: pc.name, online: pc.online })
        continue
      }
      const thumbPath = w.thumb ? pc.thumbAt(w.thumb) : undefined
      const meta: ModelMeta | undefined = w.meta || thumbPath ? { source: 'local', name: w.name, trainedWords: [], tags: [], nsfw: false, ...w.meta, ...(thumbPath ? { thumbPath } : {}) } : undefined
      out.set(k, {
        folder: w.folder,
        name: w.name,
        path: `${pc.name}: ${w.folder}/${w.name}`,
        size: w.size,
        kind: w.kind,
        ...(w.arch ? { arch: w.arch } : {}),
        ...(w.bundles ? { bundles: w.bundles } : {}),
        ...(meta ? { meta } : {}),
        remote: true,
        on: [{ id: pc.id, name: pc.name, online: pc.online }]
      })
    }
  }
  return [...out.values()]
}

/** "On Studio PC" / "On Studio PC · offline" — where a linked file is, for pickers. */
export function linkedWhere(m: Pick<LocalModel, 'on'>): string {
  const on = m.on ?? []
  if (!on.length) return ''
  const live = on.find((o) => o.online)
  const first = live ?? on[0]
  return `On ${first.name}${on.length > 1 ? ` +${on.length - 1}` : ''}${live ? '' : ' · offline'}`
}
