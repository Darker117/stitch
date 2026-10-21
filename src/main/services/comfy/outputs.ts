// Renders stay only in Stitch. ComfyUI writes what a graph saves into its output folder — with Stability Matrix a
// link to its Data\Images, so pictures would show up there too — or, for preview nodes, into its temp folder. So:
//  - at dispatch `keepInApp` turns the graph's SaveImage / SaveAudio into PreviewImage / PreviewAudio (ComfyUI's temp
//    folder, never its outputs; video has no temp saver and still goes to the output folder);
//  - once the queue has the file in the library, `dropCopies` deletes ComfyUI's copy — checked by size and SHA-1 first,
//    so a different file that took the same name is never touched — on this PC, or on the linked PC that rendered it
//    (`comfy.deleteCopies`). A copy that couldn't go yet is noted on the asset (`Asset.comfyCopy`) and goes with it;
//  - pictures sent to ComfyUI for image to image, edits or video (its `input/stitch`) go when the asset is deleted;
//  - `sweepStitchOutputs` moves renders earlier versions left in `<output>/stitch` to the Recycle Bin.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { app, shell } from 'electron'
import type { Asset, ComfyCopy } from '@shared/types'
import { linkedNodes, nodeLink } from '../../cluster'
import { detectStabilityMatrix } from '../system'
import { comfyHome } from './process'

export const sha1Of = (b: Uint8Array): string => createHash('sha1').update(b).digest('hex')

export type CopyKind = 'output' | 'input' | 'temp'

type ApiGraph = Record<string, { class_type: string; inputs: Record<string, unknown> }>

/** Save nodes that have a temp-folder twin. */
const TO_TEMP: Record<string, { to: string; input: string }> = {
  SaveImage: { to: 'PreviewImage', input: 'images' },
  SaveAudio: { to: 'PreviewAudio', input: 'audio' }
}

/** Point a graph's image / audio saves at ComfyUI's temp folder. Returns the ids of the nodes it changed. */
export function keepInApp(graph: ApiGraph): string[] {
  const changed: string[] = []
  for (const [id, n] of Object.entries(graph)) {
    const t = TO_TEMP[n.class_type]
    if (!t || n.inputs[t.input] === undefined) continue
    graph[id] = { ...n, class_type: t.to, inputs: { [t.input]: n.inputs[t.input] } }
    changed.push(id)
  }
  return changed
}

/** A folder given on a ComfyUI command line (`--flag X` / `--flag=X`), absolute only. */
function argOf(argv: readonly string[] | undefined, flag: string): string | undefined {
  if (!argv) return undefined
  const i = argv.indexOf(flag)
  const v = i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1)
  return v && isAbsolute(v) ? v : undefined
}

/** Where a ComfyUI with this command line keeps one kind of file (ComfyUI's own rules), or undefined. */
function dirFor(argv: readonly string[] | undefined, kind: CopyKind): string | undefined {
  if (kind === 'temp') {
    const t = argOf(argv, '--temp-directory')
    if (t) return join(t, 'temp')
  } else {
    const d = argOf(argv, kind === 'output' ? '--output-directory' : '--input-directory')
    if (d) return d
  }
  const base = argOf(argv, '--base-directory')
  return base ? join(base, kind) : undefined
}

const uniq = (list: (string | undefined)[]): string[] => [...new Set(list.filter((d): d is string => !!d).map((d) => resolve(d)))]

/** The temp folders of the ComfyUIs Stitch runs here (`process.ts` gives each its own under `<userData>/comfy-temp`). */
function stitchTemps(): string[] {
  const root = join(app.getPath('userData'), 'comfy-temp')
  try {
    return readdirSync(root).map((d) => join(root, d, 'temp'))
  } catch {
    return []
  }
}

/**
 * This PC's ComfyUI folders of one kind: from running ComfyUIs' command lines, Stability Matrix's launch options,
 * `<ComfyUI>/<kind>`, and for temp the folders of the ComfyUIs Stitch runs (a linked PC's for its mains too).
 */
export function comfyFolders(kind: CopyKind, argvs: (readonly string[] | undefined)[] = []): string[] {
  const dir = comfyHome()
  return uniq([...argvs.map((a) => dirFor(a, kind)), dirFor(detectStabilityMatrix()?.launchArgs, kind), dir ? join(dir, kind) : undefined, ...(kind === 'temp' ? stitchTemps() : [])])
}

/** A path inside a folder (no `..`, not absolute). */
function within(dir: string, rel: string): string | undefined {
  if (!rel || isAbsolute(rel) || normalize(rel).split(/[\\/]/).includes('..')) return undefined
  const p = resolve(dir, rel)
  const d = resolve(dir)
  return p.toLowerCase().startsWith((d.endsWith(sep) ? d : d + sep).toLowerCase()) ? p : undefined
}

function matches(path: string, size: number, sha1: string): boolean {
  try {
    const st = statSync(path)
    return st.isFile() && st.size === size && sha1Of(readFileSync(path)) === sha1
  } catch {
    return false
  }
}

export interface CopyRef {
  kind: CopyKind
  rel: string
  size: number
  sha1: string
}

/** Matching files in this PC's ComfyUI folders. */
function findLocal(refs: CopyRef[], argvs: (readonly string[] | undefined)[] = []): string[] {
  const out = new Set<string>()
  const folders: Record<CopyKind, string[]> = { output: comfyFolders('output', argvs), input: comfyFolders('input', argvs), temp: comfyFolders('temp', argvs) }
  for (const r of refs) {
    for (const dir of folders[r.kind] ?? []) {
      const p = within(dir, r.rel)
      if (p && existsSync(p) && matches(p, r.size, r.sha1)) out.add(p)
    }
  }
  return [...out]
}

/** Remove files: straight away (`drop`: a copy of a render the library already has) or to the Recycle Bin. */
async function removeFiles(paths: string[], drop: boolean): Promise<number> {
  let n = 0
  for (const p of paths) {
    try {
      if (drop) unlinkSync(p)
      else await shell.trashItem(p)
      n++
    } catch (err) {
      console.warn(`[comfy] couldn't remove ComfyUI's copy ${p}`, err)
    }
  }
  return n
}

/** Where ComfyUI kept an output file (its folder kind and the path inside it). */
export function copyRef(file: { filename: string; subfolder?: string; type: string }, bytes: Uint8Array): CopyRef | undefined {
  const kind: CopyKind | undefined = file.type === 'output' ? 'output' : file.type === 'temp' ? 'temp' : undefined
  const rel = [file.subfolder, file.filename].filter(Boolean).join('/')
  if (!kind || !within(resolve('/x'), rel)) return undefined
  return { kind, rel, size: bytes.length, sha1: sha1Of(bytes) }
}

/**
 * Delete ComfyUI's copy of a render the library now holds (same bytes). On a linked PC the node does it. Returns what
 * couldn't be removed yet (to note on the asset), or undefined when it's gone or was never found.
 */
export async function dropCopy(ref: CopyRef, where: { node?: string; argv?: readonly string[] }): Promise<ComfyCopy | undefined> {
  if (where.node) {
    const link = nodeLink(where.node)
    const n = link?.online ? await link.call<number>('comfy.deleteCopies', { files: [ref], drop: true }, 30_000).catch(() => -1) : -1
    return n >= 0 ? undefined : { node: where.node, kind: ref.kind, rel: ref.rel, size: ref.size, sha1: ref.sha1 }
  }
  const found = findLocal([ref], [where.argv])
  if (!found.length) return undefined
  const n = await removeFiles(found, true)
  return n === found.length ? undefined : { path: found[0], kind: ref.kind, rel: ref.rel, size: ref.size, sha1: ref.sha1 }
}

/** An upload no job needs any more (`jobs.ts`): out of that ComfyUI's input folder, checked by size and hash first. */
export async function dropUpload(name: string, u: { size: number; sha1: string }, where: { node?: string; argv?: readonly string[] }): Promise<void> {
  const ref: CopyRef = { kind: 'input', rel: name, size: u.size, sha1: u.sha1 }
  if (where.node) {
    const link = nodeLink(where.node)
    if (link?.online) await link.call('comfy.deleteCopies', { files: [ref], drop: true }, 30_000).catch(() => {})
    return
  }
  await removeFiles(findLocal([ref], [where.argv]), true)
}

/**
 * Before assets' files are deleted: what to look for in ComfyUI — a render's copy still there, and the upload Stitch
 * made of the file for image to image, edits or video (`input/stitch/<its name>`, as `ComfyClient.upload` names it).
 * Reads the files, so call it while they still exist.
 */
export function copiesOf(assets: Asset[]): { local: CopyRef[]; paths: { path: string; size: number; sha1: string }[]; byNode: Map<string, CopyRef[]> } {
  const local: CopyRef[] = []
  const paths: { path: string; size: number; sha1: string }[] = []
  const byNode = new Map<string, CopyRef[]>()
  const toNode = (node: string, r: CopyRef): void => {
    byNode.set(node, [...(byNode.get(node) ?? []), r])
  }
  const nodes = linkedNodes().filter((l) => l.online).map((l) => l.rec.id)
  const inputs = comfyFolders('input')
  for (const a of assets) {
    const c = a.comfyCopy
    const kind: CopyKind = c?.kind ?? 'output'
    if (c?.path) paths.push({ path: c.path, size: c.size, sha1: c.sha1 })
    else if (c?.node) toNode(c.node, { kind, rel: c.rel, size: c.size, sha1: c.sha1 })
    // Its upload, wherever it went: hashed only when an upload of that name and size is here, or a linked PC may have one.
    try {
      if (!a.path || !existsSync(a.path)) continue
      const size = statSync(a.path).size
      const rel = `stitch/${basename(a.path)}`
      const here = inputs.some((d) => {
        const p = within(d, rel)
        return !!p && existsSync(p) && statSync(p).size === size
      })
      if ((!here && !nodes.length) || size > 256 * 2 ** 20) continue
      const up: CopyRef = { kind: 'input', rel, size, sha1: sha1Of(readFileSync(a.path)) }
      if (here) local.push(up)
      for (const n of nodes) toNode(n, up)
    } catch {
      /* unreadable: nothing to match */
    }
  }
  return { local, paths, byNode }
}

/** Remove ComfyUI's copies found by `copiesOf` (to the Recycle Bin) — here and on linked PCs that are online. Never throws. */
export async function deleteComfyCopies(found: ReturnType<typeof copiesOf>): Promise<void> {
  try {
    const paths = [...new Set([...found.paths.filter((p) => matches(p.path, p.size, p.sha1)).map((p) => p.path), ...findLocal(found.local)])]
    const n = await removeFiles(paths, false)
    if (n) console.log(`[comfy] moved ${n} ComfyUI cop${n === 1 ? 'y' : 'ies'} of deleted media to the Recycle Bin`)
  } catch (err) {
    console.warn('[comfy] deleting ComfyUI copies failed', err)
  }
  await Promise.all(
    [...found.byNode].map(async ([node, files]) => {
      const link = nodeLink(node)
      if (!link?.online) return
      await link.call('comfy.deleteCopies', { files }, 60_000).catch((err) => console.warn(`[comfy] ${link.rec.name} couldn't delete its ComfyUI copies`, err))
    })
  )
}

/** Node side of `comfy.deleteCopies`: only files in this PC's own ComfyUI folders, checked by size and hash. */
export async function nodeDeleteCopies(a: Record<string, unknown>): Promise<number> {
  const files = (Array.isArray(a.files) ? a.files : []).slice(0, 2000).filter(
    (f): f is CopyRef =>
      !!f &&
      typeof f === 'object' &&
      (f.kind === 'output' || f.kind === 'input' || f.kind === 'temp') &&
      typeof f.rel === 'string' &&
      typeof f.size === 'number' &&
      typeof f.sha1 === 'string' &&
      /^[0-9a-f]{40}$/.test(f.sha1)
  )
  // `drop`: copies of renders the main just saved; otherwise the user deleted them (Recycle Bin).
  return removeFiles(findLocal(files), a.drop === true)
}

/**
 * Renders earlier versions left in ComfyUI's output folder (`<output>/stitch`, Stitch's prefix) and pictures they
 * uploaded (`<input>/stitch`) go to the Recycle Bin — only files older than half an hour, and only while no job is
 * queued or running (`busy`), so nothing a job still needs goes.
 */
export async function sweepStitchOutputs(busy: () => boolean): Promise<number> {
  if (busy()) return 0
  const cutoff = Date.now() - 30 * 60_000
  const files: string[] = []
  // Asynchronously: these folders can be on a drive busy with a model download or Strata's load.
  const walk = async (dir: string, depth: number): Promise<void> => {
    const names = await readdir(dir).catch(() => null)
    if (!names) return
    for (const name of names) {
      const p = join(dir, name)
      const st = await stat(p).catch(() => null)
      if (!st) continue
      if (st.isDirectory() && depth < 3) await walk(p, depth + 1)
      else if (st.isFile() && st.mtimeMs < cutoff) files.push(p)
    }
  }
  for (const dir of [...comfyFolders('output'), ...comfyFolders('input')]) await walk(join(dir, 'stitch'), 0)
  if (!files.length || busy()) return 0
  const n = await removeFiles(files, false)
  if (n) console.log(`[comfy] moved ${n} file${n === 1 ? '' : 's'} earlier versions of Stitch left in ComfyUI's folders to the Recycle Bin`)
  return n
}
