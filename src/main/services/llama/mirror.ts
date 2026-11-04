// llama.cpp builds for the PCs and devices that lend to this one, kept here so they can join with no internet.
//
// RPC only works between identical builds, so every linked PC (cluster/node.ts) and lending device (services/pool)
// runs this PC's exact llama.cpp tag. They used to fetch it from GitHub themselves the first time a load used them —
// so after this PC updated its build, a PC or a Raspberry Pi with no internet couldn't take part any more. Now:
//
// - every GitHub release this PC reads is remembered (install.ts `releaseByTag`), so its files are known offline;
// - while there is internet, this PC fetches what each of them will need for its build in use and a waiting update
//   (their platform's files: a Pi's arm64 archive, a linked PC's CUDA 12 zip…) into `<llamaRoot>/mirror/<tag>/` —
//   its own install's zips are kept there too when a linked PC uses the same flavor;
// - a lending device downloads from this PC first (`GET /api/worker/build/<tag>/<name>`, services/pool), GitHub second;
// - a linked PC that lacks the build gets it pushed over the network before its rpc-server starts (`prepareNode`:
//   the release's file list, then the zips — `PUT /api/node/llama-file`), the same SHA-256 checks as a download;
// - the Stitch phone app lends with the one build in its APK: this PC installs that build too while it can, and keeps it.
//
// Without internet and without the files, a device sits a load out (llama/index.ts) instead of failing it.
import { createReadStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isOnline } from '../../online'
import {
  downloadAsset,
  ensureLlamaBuild,
  installedLlama,
  listLlamaBuilds,
  llamaRoot,
  nextLlama,
  releaseByTag,
  savedRelease,
  setLlamaKeepTags,
  setLlamaZipKeeper,
  wantedFlavor,
  windowsAssets,
  type LlamaNeed,
  type Release
} from './install'

const dir = (): string => join(llamaRoot(), 'mirror')
const tagDir = (tag: string): string => join(dir(), tag)
const TAG_RE = /^b\d{1,8}$/
const NAME_RE = /^[\w.+-]{1,120}$/

/** The tags this PC loads with: the build in use and a waiting update. */
export function mirrorTags(): string[] {
  return [...new Set([installedLlama()?.tag, nextLlama()?.tag].filter((t): t is string => !!t))]
}

/** A file of `tag` kept here, when it's complete (its size matches the release's). */
export function mirrorFile(tag: string, name: string): string | undefined {
  if (!TAG_RE.test(tag) || !NAME_RE.test(name)) return undefined
  const p = join(tagDir(tag), name)
  const a = savedRelease(tag)?.assets.find((x) => x.name === name)
  try {
    return a && statSync(p).size === a.size ? p : undefined
  } catch {
    return undefined
  }
}

// ─── Who needs what ──────────────────────────────────────────────────────────

/** What one lending device or linked PC needs for a tag: file names, or null = not known right now (keep what's here). */
export type MirrorNeed = { tag: string; names: string[] } | null
type Provider = (tags: string[]) => Promise<MirrorNeed[]>
const providers: Provider[] = []

/** services/pool: its devices' files; cluster: its linked PCs'. */
export function addMirrorProvider(p: Provider): void {
  providers.push(p)
}

/** Tags of builds devices lend with (the phone app's): installed and kept here. */
let fixedTags: () => string[] = () => []
export function setFixedBuildTags(fn: () => string[]): void {
  fixedTags = fn
}

/** A linked PC's needs per tag, asked over its link (`llama.need`); unknown = never asked or offline. */
const nodeNeeds = new Map<string, Map<string, LlamaNeed>>()

export function noteNodeNeed(nodeId: string, tag: string, need: LlamaNeed | null): void {
  let m = nodeNeeds.get(nodeId)
  if (!m) nodeNeeds.set(nodeId, (m = new Map()))
  if (need) m.set(tag, need)
  else m.delete(tag)
}

export function forgetNode(nodeId: string): void {
  nodeNeeds.delete(nodeId)
}

/** Has this linked PC said what it needs for `tag`? */
export function knowsNeed(nodeId: string, tag: string): boolean {
  return !!nodeNeeds.get(nodeId)?.has(tag)
}

/** Asked before each look (cluster: linked PCs that haven't said what they need for a new build yet). */
const refreshers: ((tags: string[]) => Promise<void>)[] = []
export function addMirrorRefresher(fn: (tags: string[]) => Promise<void>): void {
  refreshers.push(fn)
}

/** The Windows files a linked PC needs for a tag (the CUDA runtime it already has left out), or null. */
export function nodeFiles(r: Release, need: LlamaNeed): { name: string; size: number; digest?: string; browser_download_url: string }[] | null {
  const hit = windowsAssets(r, need.flavor, need.arch)
  if (!hit) return null
  return hit.assets.filter((a) => !(a.name.startsWith('cudart-') && need.cudart.some((c) => c.name === a.name && (!c.digest || !a.digest || c.digest === a.digest))))
}

addMirrorProvider(async (tags) => {
  const out: MirrorNeed[] = []
  for (const [, m] of nodeNeeds) {
    for (const tag of tags) {
      const need = m.get(tag)
      if (!need) {
        out.push(null)
        continue
      }
      if (need.have) continue
      const r = await releaseByTag(tag).catch(() => undefined)
      const files = r ? nodeFiles(r, need) : null
      out.push(files ? { tag, names: files.map((f) => f.name) } : null)
    }
  }
  return out
})

/** Anything links to this PC that might need a build (zips are kept only then): lending devices, linked PCs. */
const audiences: (() => boolean)[] = []
export function addMirrorAudience(fn: () => boolean): void {
  audiences.push(fn)
}
const anyoneLinked = (): boolean => audiences.some((f) => f())

// ─── Keeping it filled ───────────────────────────────────────────────────────

let syncing: Promise<void> | null = null
let again = false
let timer: NodeJS.Timeout | null = null

let ticking = false

/** Look again soon (a device linked, a build changed); and every 6 hours from then on. */
export function scheduleMirror(delay = 5000): void {
  if (!ticking) {
    ticking = true
    setInterval(() => scheduleMirror(0), 6 * 3600_000).unref?.()
  }
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void syncMirror()
  }, delay)
  timer.unref?.()
}

/** Fetch what's missing while there's internet; drop what nobody needs any more. */
export function syncMirror(): Promise<void> {
  if (syncing) {
    again = true
    return syncing
  }
  syncing = (async () => {
    try {
      await sync()
    } catch (err) {
      console.warn('[llama] mirror:', err instanceof Error ? err.message : err)
    } finally {
      syncing = null
      if (again) {
        again = false
        scheduleMirror(1000)
      }
    }
  })()
  return syncing
}

async function sync(): Promise<void> {
  const tags = mirrorTags()
  for (const r of refreshers) await r(tags).catch(() => undefined)
  const needs: MirrorNeed[] = []
  for (const p of providers) needs.push(...(await p(tags).catch(() => [null])))
  const online = await isOnline()
  const wanted = new Map<string, Set<string>>()
  for (const n of needs) if (n) for (const name of n.names) (wanted.get(n.tag) ?? wanted.set(n.tag, new Set()).get(n.tag)!).add(name)
  if (online) {
    for (const [tag, names] of wanted) {
      const r = await releaseByTag(tag).catch(() => undefined)
      if (!r) continue
      for (const name of names) {
        if (mirrorFile(tag, name)) continue
        const a = r.assets.find((x) => x.name === name)
        if (!a) continue
        mkdirSync(tagDir(tag), { recursive: true })
        console.log(`[llama] mirror: fetching ${name} for the PCs and devices that lend to this one`)
        await downloadAsset(a, join(tagDir(tag), name), () => {}).catch((err: Error) => console.warn(`[llama] mirror: ${name}: ${err.message}`))
      }
    }
    // The phone app's build, installed beside the one in use so a load can switch to it with no internet.
    const flavor = await wantedFlavor()
    for (const tag of fixedTags()) {
      if (listLlamaBuilds().some((b) => b.tag === tag)) continue
      console.log(`[llama] installing llama.cpp ${tag} — a device lends with that build`)
      await ensureLlamaBuild(tag, flavor, () => {}).catch((err: Error) => console.warn(`[llama] ${tag}: ${err.message}`))
    }
  }
  prune(tags, wanted, needs.includes(null))
}

/** Tags this PC no longer loads with go; inside the kept ones, files nobody needs (unless someone's needs are unknown). */
function prune(tags: string[], wanted: Map<string, Set<string>>, unsure: boolean): void {
  let entries: string[] = []
  try {
    entries = readdirSync(dir())
  } catch {
    return
  }
  for (const tag of entries) {
    const p = tagDir(tag)
    if (!tags.includes(tag)) {
      rmSync(p, { recursive: true, force: true })
      continue
    }
    if (unsure) continue
    for (const f of readdirSync(p)) if (!wanted.get(tag)?.has(f.replace(/\.part$/, ''))) rmSync(join(p, f), { force: true })
  }
}

// The zips of builds this PC installs stay for linked PCs of the same flavor (sync drops them if nobody needs them).
setLlamaZipKeeper((tag, file) => {
  if (!anyoneLinked() || !TAG_RE.test(tag)) return false
  const name = file.split(/[\\/]/).pop()!
  if (!NAME_RE.test(name)) return false
  try {
    mkdirSync(tagDir(tag), { recursive: true })
    rmSync(join(tagDir(tag), name), { force: true })
    renameSync(file, join(tagDir(tag), name))
    scheduleMirror(30_000)
    return true
  } catch {
    return false
  }
})
setLlamaKeepTags(() => fixedTags())

// ─── A linked PC that lacks the build ────────────────────────────────────────

/** What prepareNode needs of a linked PC's link (cluster/link.ts NodeLink). */
export interface BuildTarget {
  id: string
  rec: { name: string }
  call(op: string, args: Record<string, unknown>, timeout?: number): Promise<unknown>
  putBuild(f: { path: string; tag: string; name: string; size: number; sha256?: string }, onSent: (bytes: number) => void): { done: Promise<void>; abort: () => void }
}

/**
 * Before a linked PC starts its rpc-server for `tag`: when it lacks that build, this PC hands it over (from the mirror,
 * fetched now if needed and possible). A PC that has internet and nothing here to give downloads it itself, as before.
 * An older Stitch there (no `llama.need`) installs as before. Throws when the build can't reach it.
 */
export async function prepareNode(link: BuildTarget, tag: string, step: (label: string, progress?: number) => void): Promise<void> {
  const need = (await link.call('llama.need', { tag }, 30_000).catch(() => null)) as LlamaNeed | null
  if (!need) return
  noteNodeNeed(link.id, tag, need)
  if (need.have) return
  const r = await releaseByTag(tag).catch(() => undefined)
  if (!r) {
    if (need.online) return
    throw new Error(`${link.rec.name} needs llama.cpp ${tag}, and neither PC can reach the internet to get it`)
  }
  const files = nodeFiles(r, need)
  if (!files) return
  let missing = files.filter((f) => !mirrorFile(tag, f.name))
  // Nothing here to give, and it can download it itself: let it.
  if (missing.length && need.online) return
  if (missing.length && !(await isOnline(15_000))) {
    throw new Error(`${link.rec.name} needs llama.cpp ${tag} (${need.flavor}), and neither PC can reach the internet to get it — it joins once either is back online`)
  }
  const total = missing.reduce((n, f) => n + f.size, 0)
  let done = 0
  for (const f of missing) {
    mkdirSync(tagDir(tag), { recursive: true })
    const base = done
    await downloadAsset(f, join(tagDir(tag), f.name), (got) => step(`Getting llama.cpp ${tag} for ${link.rec.name}`, total ? (base + got) / total : undefined))
    done += f.size
  }
  missing = files.filter((f) => !mirrorFile(tag, f.name))
  if (missing.length) throw new Error(`llama.cpp ${tag} for ${link.rec.name} isn't complete here`)
  // Its file list first, so it installs this build with no internet of its own.
  await link.call('llama.release', { tag, release: r }, 30_000)
  const size = files.reduce((n, f) => n + f.size, 0)
  let sent = 0
  for (const f of files) {
    const base = sent
    const sha256 = f.digest?.startsWith('sha256:') ? f.digest.slice(7).toLowerCase() : undefined
    const up = link.putBuild({ path: mirrorFile(tag, f.name)!, tag, name: f.name, size: f.size, sha256 }, (n) => step(`Copying llama.cpp ${tag} to ${link.rec.name}`, size ? (base + n) / size : undefined))
    await up.done
    sent += f.size
  }
  scheduleMirror(60_000)
}

/** A mirror file as a stream (services/pool serves it to lending devices). */
export function mirrorStream(tag: string, name: string): { path: string; size: number; stream: () => NodeJS.ReadableStream } | undefined {
  const p = mirrorFile(tag, name)
  if (!p) return undefined
  return { path: p, size: statSync(p).size, stream: () => createReadStream(p) }
}

/** For Settings → Computers: can a linked PC lend with no internet (it has the build in use, or this PC keeps it)? */
export function nodeReadiness(nodeId: string): 'ready' | 'needs-internet' | undefined {
  const tag = installedLlama()?.tag
  const need = tag ? nodeNeeds.get(nodeId)?.get(tag) : undefined
  if (!tag || !need) return undefined
  if (need.have) return 'ready'
  const r = savedRelease(tag)
  const files = r ? nodeFiles(r, need) : null
  return files && files.every((f) => mirrorFile(tag, f.name)) ? 'ready' : 'needs-internet'
}

/** For Settings → Computers: is a device's build here (or not needed)? */
export function mirrorHas(tag: string, names: string[]): boolean {
  return names.every((n) => !!mirrorFile(tag, n))
}
