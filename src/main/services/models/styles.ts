// Image style presets (`@shared/image-styles`): what a style needs, what's installed, and downloading the rest —
// its base from Stitch's Hugging Face catalog (no key), its Civitai files pinned to exact versions (the user's
// Civitai key), all in one `style:<id>` download group. Files another style already fetched (the anime looks share
// one checkpoint) or that are there under another name / folder count as installed.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DownloadState, LocalModel } from '@shared/types'
import { builtinStyle, localFor, styleFiles, type ImageStylePreset, type StyleFile, type StyleFileStatus, type StyleStatus } from '@shared/image-styles'
import { listRecipes } from '../comfy/jobs'
import { install, installPlan } from './catalog'
import { civitaiKey, NEED_KEY } from './civitai'
import { downloadFor, startDownload } from './downloads'
import { destinationDir, listLocal } from './library'

function presetOf(id: string, preset?: ImageStylePreset): ImageStylePreset {
  const p = builtinStyle(id) ?? (preset && preset.id === id ? preset : undefined)
  if (!p) throw new Error(`No image style called “${id}”.`)
  return p
}

/** Where a Civitai file lands (the downloads manager's own choice for that folder). */
function civitaiDest(f: StyleFile): string | undefined {
  try {
    return join(destinationDir(f.folder), f.name)
  } catch {
    return undefined
  }
}

const progress = (d: DownloadState): number => (d.total ? Math.round((d.received / d.total) * 100) : 0)

function fileStatus(f: StyleFile, local: readonly LocalModel[]): StyleFileStatus & { missingBytes: number } {
  const base: StyleFileStatus = {
    key: f.key,
    title: f.title,
    role: f.role,
    optional: !!f.optional,
    size: f.size,
    baseModel: f.baseModel,
    license: f.license,
    note: f.note,
    page: f.page,
    status: 'missing',
    civitai: f.source.kind === 'civitai'
  }
  if (f.source.kind === 'local') {
    const own = localFor(f, local)
    return own ? { ...base, status: own.alternative ? 'alternative' : 'installed', file: own.model.name, using: own.alternative, missingBytes: 0 } : { ...base, status: 'error', error: 'Not on this PC any more, and Stitch has no download for it.', missingBytes: 0 }
  }
  if (f.source.kind === 'catalog') {
    // A catalog base = every file of its entry (model, encoder, VAE).
    let plan
    try {
      plan = installPlan('', f.source.entryId)
    } catch {
      plan = undefined
    }
    const own = localFor(f, local)
    const missing = plan ? plan.files.filter((x) => x.status === 'missing' || x.status === 'queued' || x.status === 'downloading') : []
    const busy = missing.find((x) => x.status === 'downloading') ?? missing.find((x) => x.status === 'queued')
    if (own && !own.alternative && !missing.length) return { ...base, status: 'installed', file: own.model.name, missingBytes: 0 }
    if (busy?.downloadId) {
      const d = downloadFor(busy.dest ?? '')
      return { ...base, status: busy.status === 'queued' ? 'queued' : 'downloading', downloadId: busy.downloadId, progress: d ? progress(d) : 0, missingBytes: missing.reduce((n, x) => n + x.size, 0) }
    }
    if (own && !missing.length) return { ...base, status: 'alternative', file: own.model.name, using: own.alternative, missingBytes: f.size }
    return { ...base, status: 'missing', missingBytes: missing.length ? missing.reduce((n, x) => n + x.size, 0) : f.size }
  }
  const dest = civitaiDest(f)
  const d = dest ? downloadFor(dest) : undefined
  if (d && (d.status === 'queued' || d.status === 'downloading')) return { ...base, status: d.status, downloadId: d.id, progress: progress(d), missingBytes: f.size }
  const own = localFor(f, local)
  if (own && !own.alternative) return { ...base, status: 'installed', file: own.model.name, missingBytes: 0 }
  // An alternative stands in — the exact file is still worth getting.
  for (const alt of f.alternatives ?? []) {
    const st = alt.source.kind === 'catalog' ? fileStatus({ ...f, ...alt, alternatives: undefined } as StyleFile, local) : undefined
    if (st && (st.status === 'downloading' || st.status === 'queued')) return { ...base, status: st.status, downloadId: st.downloadId, progress: st.progress, using: alt.title, missingBytes: f.size }
  }
  if (own) return { ...base, status: 'alternative', file: own.model.name, using: own.alternative, missingBytes: f.size }
  if (d?.status === 'error') return { ...base, status: 'error', error: d.error, missingBytes: f.size }
  return { ...base, status: 'missing', missingBytes: f.size }
}

export async function styleStatus(id: string, preset?: ImageStylePreset, optional: string[] = []): Promise<StyleStatus> {
  const p = presetOf(id, preset)
  const local = await listLocal()
  // Every file, so optional ones show what they'd cost; only the ones switched on decide "ready".
  const files = p.files.map((f) => fileStatus(f, local))
  const used = new Set(styleFiles(p, optional).map((f) => f.key))
  const on = files.filter((f) => used.has(f.key))
  const have = (f: StyleFileStatus): boolean => f.status === 'installed' || f.status === 'alternative'
  const recipe = listRecipes().find((r) => r.id === p.recipeId)
  const allThere = on.filter((f) => f.role !== 'edit-lora').every(have)
  const recipeMissing = allThere && recipe && !recipe.available ? (recipe.missing ?? []) : !recipe ? [p.recipeId] : []
  const bytes = on.filter((f) => f.status === 'missing' || f.status === 'error' || f.status === 'alternative').reduce((n, f) => n + (files.find((x) => x.key === f.key)?.missingBytes ?? f.size), 0)
  return {
    id: p.id,
    ready: allThere && !recipeMissing.length,
    files: files.map(({ missingBytes: _, ...f }) => f),
    bytes,
    needsKey: !civitaiKey() && on.some((f) => f.civitai && !have(f) && f.status !== 'downloading' && f.status !== 'queued'),
    recipeMissing,
    downloading: files.some((f) => f.status === 'downloading' || f.status === 'queued')
  }
}

/**
 * Download what a style is missing: switched-on files (`optional` adds extras; `only` = just these keys). A file
 * that's installed, downloading or already on disk is skipped; a stand-in doesn't count — the style's own file is
 * fetched. Stops before starting anything when a Civitai file needs the key and none is saved.
 */
export async function installStyle(id: string, opts: { preset?: ImageStylePreset; optional?: string[]; only?: string[] } = {}, onDone: () => void): Promise<DownloadState[]> {
  const p = presetOf(id, opts.preset)
  const local = await listLocal()
  const files = styleFiles(p, opts.optional).filter((f) => !opts.only?.length || opts.only.includes(f.key))
  const todo = files.filter((f) => {
    const st = fileStatus(f, local)
    return st.status === 'missing' || st.status === 'error' || st.status === 'alternative'
  })
  if (todo.some((f) => f.source.kind === 'civitai') && !civitaiKey()) throw new Error(NEED_KEY)
  const group = `style:${p.id}`
  const out: DownloadState[] = []
  for (const f of todo) {
    if (f.source.kind === 'local') continue
    if (f.source.kind === 'catalog') {
      out.push(...install({ entryId: f.source.entryId }, onDone))
      continue
    }
    const dest = civitaiDest(f)
    const busy = dest ? downloadFor(dest) : undefined
    if (busy && (busy.status === 'queued' || busy.status === 'downloading')) {
      out.push(busy)
      continue
    }
    if (dest && existsSync(dest)) continue
    out.push(await startDownload({ modelId: f.source.modelId, versionId: f.source.versionId, fileId: f.source.fileId, folder: f.folder, group, label: f.title }, onDone))
  }
  return out
}
