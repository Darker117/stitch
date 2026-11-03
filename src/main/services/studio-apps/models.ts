// The models a studio app loads (its own installer code names them — `@shared/studio-apps studioModels`, read when
// the app was built): which ones this PC already has, in any folder Stitch's ComfyUI reads (Stitch's models home,
// Stability Matrix's, ComfyUI's own, folders the user added), and downloading the rest through the downloads manager —
// the recommended set by default, from the Hugging Face repo and path the app's code gives (exact size and checksum
// from the repo's file list; gated repos need the user's Hugging Face token and the licence accepted on the model's page).
import { join } from 'node:path'
import { studioApp, type StudioAppId, type StudioModel, type StudioModelState } from '@shared/studio-apps'
import { variantFor } from '@shared/model-variants'
import { destinationDir } from '../models/home'
import { invalidateLibrary, listLocal } from '../models/library'
import { listDownloads, startHubFile } from '../models/downloads'
import { hfToken } from '../models/hf'
import { bundleManifest, installedApp } from './paths'
import { changed } from './index'

/** The model list of the version on this PC (else the one the installer carries). */
function listOf(id: StudioAppId): StudioModel[] {
  return installedApp(id)?.models ?? bundleManifest()?.m.apps[id]?.models ?? []
}

/** Every model file on this PC by name (lower case) → its path. */
async function haveIndex(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const m of await listLocal()) {
    const base = m.name.split('/').pop()!.toLowerCase()
    if (!out.has(base)) out.set(base, m.path)
  }
  return out
}

export async function appModels(id: StudioAppId): Promise<StudioModelState[]> {
  const have = await haveIndex()
  const names = [...have.keys()]
  const dls = listDownloads().filter((d) => d.status === 'queued' || d.status === 'downloading')
  return listOf(id).map((m) => {
    // the file itself, else the same model in another precision (the model gate and Freefield's recipes use it)
    const as = have.has(m.file.toLowerCase()) ? undefined : variantFor(m.file, names)
    const path = have.get(m.file.toLowerCase()) ?? (as ? have.get(as) : undefined)
    const dl = dls.find((d) => (d.path ?? '').toLowerCase().replace(/\\/g, '/').endsWith(`/${m.file.toLowerCase()}`))
    return { ...m, ...(path ? { have: path } : {}), ...(as && path ? { haveAs: path.split(/[\\/]/).pop() } : {}), ...(dl ? { progress: dl.total ? dl.received / dl.total : 0 } : {}), ...(!m.repo ? { noSource: true } : {}), core: !m.optional }
  })
}

// ─── Finding a file in its repo ──────────────────────────────────────────────

const trees = new Map<string, { at: number; files: { path: string; size: number; sha256?: string }[] }>()

async function repoFiles(repo: string, revision = 'main'): Promise<{ path: string; size: number; sha256?: string }[]> {
  const key = `${repo}@${revision}`
  const hit = trees.get(key)
  if (hit && Date.now() - hit.at < 3600_000) return hit.files
  const token = hfToken()
  const res = await fetch(`https://huggingface.co/api/models/${repo}/tree/${encodeURIComponent(revision)}?recursive=1`, {
    headers: { 'user-agent': 'Stitch', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(20_000)
  })
  if (res.status === 401 || res.status === 403) throw new Error(`${repo} is gated: accept its licence on huggingface.co/${repo} and add your Hugging Face token (Connectors → Keys)`)
  if (!res.ok) throw new Error(`Hugging Face answered ${res.status} for ${repo}`)
  const list = (await res.json()) as { type: string; path: string; size?: number; lfs?: { oid?: string; size?: number } }[]
  const files = list.filter((f) => f.type === 'file').map((f) => ({ path: f.path, size: f.lfs?.size ?? f.size ?? 0, ...(f.lfs?.oid ? { sha256: f.lfs.oid } : {}) }))
  trees.set(key, { at: Date.now(), files })
  return files
}

/** The file's path, size and checksum in its repo (the app's code may give only the repo). */
async function locate(m: StudioModel): Promise<{ path: string; size: number; sha256?: string; revision?: string }> {
  const files = await repoFiles(m.repo!, m.revision).catch(async (err) => {
    // a pinned revision the repo dropped: its current files
    if (m.revision) return repoFiles(m.repo!)
    throw err
  })
  const want = m.path?.toLowerCase()
  const hit = (want && files.find((f) => f.path.toLowerCase() === want)) || files.find((f) => f.path.split('/').pop()!.toLowerCase() === m.file.toLowerCase())
  if (!hit) throw new Error(`${m.file} isn’t in ${m.repo} any more`)
  return { ...hit, revision: m.revision }
}

/** Where a file goes: its folder key in the models home (+ a sub folder such as ultralytics/bbox). */
function destFor(m: StudioModel): { dest: string; folder: string } {
  const [key, ...sub] = m.folder.split('/')
  const dir = destinationDir(key)
  return { dest: join(dir, ...sub, m.file), folder: key }
}

/** Download what's missing: these files, else the recommended ones. */
/** A gated file this PC can fetch: a Hugging Face token, and its account accepted the licence (a HEAD, no bytes). */
async function gateCheck(repo: string, path: string, revision = 'main'): Promise<void> {
  const token = hfToken()
  if (!token) throw new Error(`gated — accept its licence on huggingface.co/${repo} and add your Hugging Face token (Connectors → Keys)`)
  const url = `https://huggingface.co/${repo}/resolve/${encodeURIComponent(revision)}/${path.split('/').map(encodeURIComponent).join('/')}`
  const res = await fetch(url, { method: 'HEAD', redirect: 'manual', headers: { 'user-agent': 'Stitch', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }).catch(() => undefined)
  if (res && (res.status === 401 || res.status === 403)) throw new Error(`gated — your Hugging Face account hasn’t accepted its licence yet: accept it on huggingface.co/${repo}, then try again`)
}

export async function downloadModels(id: StudioAppId, files?: string[]): Promise<{ started: number; skipped: string[] }> {
  const def = studioApp(id)!
  const state = await appModels(id)
  const wanted = files?.length ? state.filter((m) => files.some((f) => f.toLowerCase() === m.file.toLowerCase())) : state.filter((m) => m.core)
  const skipped: string[] = []
  let started = 0
  for (const m of wanted) {
    if (m.have || m.progress !== undefined) continue
    if (!m.repo) {
      skipped.push(`${m.file}: ${def.name}’s code doesn’t say where it comes from`)
      continue
    }
    try {
      const where = await locate(m)
      // A gated repo lists its files to anyone but hands them only to a token whose account accepted the licence:
      // say so now, not later as a failed download
      if (m.gated) await gateCheck(m.repo, where.path, where.revision)
      const { dest, folder } = destFor(m)
      startHubFile({ repo: m.repo, path: where.path, revision: where.revision, size: where.size || undefined, sha256: where.sha256, dest, folder, label: `${def.name}: ${m.file}`, group: `studioapp:${id}` }, () => {
        invalidateLibrary()
        changed()
      })
      started++
    } catch (err) {
      skipped.push(`${m.file}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  changed()
  return { started, skipped }
}
