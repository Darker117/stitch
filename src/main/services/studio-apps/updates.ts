// Keeping every studio app and every node pack current, by itself (`settings.studioApps.autoUpdate`, default on): 5
// minutes after start and every 6 hours, each app's repo is asked for its newest release (apps that publish them:
// Freefield, OpenKatana, Paint a Plate) or its default branch's newest commit (the others). A newer one is built on
// this PC exactly as the installer built it (`build.ts`: tarball → its folders trimmed → `npm ci` / its build with
// Stitch's Node → its model list read out of it), started once on a spare port to see it answer, and only then
// switched to — the version before is kept for Rollback. A Python app gets its requirements again; an app that runs
// is restarted once ComfyUI has nothing of it rendering. Node packs: the ones an app pins (Freefield's packs/*.json)
// follow its pins; the rest follow their default branch, and one that fails to load or stops ComfyUI from starting goes
// back to the commit before (`watchPackStarts`). An update that fails its test is remembered and not tried again; a network hiccup is.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { compareStudioVersions, STUDIO_APPS, studioApp, type StudioAppId, type StudioAppStatus, type StudioAppUpdate } from '@shared/studio-apps'
import { getSettings } from '../../settings'
import { allInstances, relaunchCrashedComfy, restartLocalComfyWhenIdle } from '../comfy'
import { onProcState, processState } from '../comfy/process'
import { searchPacks, updatePack } from '../comfy/extensions'
import { buildApp, fetchSource, fetchThumb, freefieldNodePins, packTgz, prune, readModels } from './build'
import { appRoot, bundleManifest, cacheDir, currentFile, home, installedApp, nodesDir, packPrevRoot, packsState, readJson, writeJson, type InstalledApp } from './paths'
import { importFailed, startCrashTargets, swapBack, unproven, type PackRecord } from './pack-copies'
import { appStatus, changed, ensureNode, logLine, restartWhenIdle, savePacks, setupApp, setupDone } from './index'

const EVERY = 6 * 3600_000
const updates = new Map<StudioAppId, StudioAppUpdate>()
const failedFile = (): string => join(home(), 'failed-updates.json')

export const updateState = (id: StudioAppId): StudioAppUpdate => updates.get(id) ?? { state: 'idle' }
function set(id: StudioAppId, u: Partial<StudioAppUpdate>): void {
  updates.set(id, { ...updateState(id), ...u })
  changed()
}

const packsNow = (): Record<string, PackRecord> => readJson<Record<string, PackRecord>>(packsState()) ?? {}
const failed = (): string[] => readJson<string[]>(failedFile()) ?? []
function markFailed(key: string): void {
  writeJson(failedFile(), [...new Set([...failed(), key])].slice(-200))
}

async function gh<T>(path: string): Promise<T> {
  const r = await fetch(`https://api.github.com/${path}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Stitch' }, signal: AbortSignal.timeout(20_000) })
  if (r.status === 403 || r.status === 429) throw new Error('GitHub is rate-limiting update checks — Stitch tries again later')
  if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${path}`)
  return (await r.json()) as T
}

/** The newest version of an app's repo: its latest release, or its branch's head commit. */
async function latestOf(repo: string, track: 'release' | 'branch', branch: string): Promise<{ version: string; commit: string }> {
  if (track === 'release') {
    const rel = await gh<{ tag_name: string }>(`repos/${repo}/releases/latest`)
    const c = await gh<{ sha: string }>(`repos/${repo}/commits/${encodeURIComponent(rel.tag_name)}`)
    return { version: rel.tag_name.replace(/^v/, ''), commit: c.sha }
  }
  const c = await gh<{ sha: string; commit: { committer: { date: string } } }>(`repos/${repo}/commits/${encodeURIComponent(branch)}`)
  return { version: `${c.commit.committer.date.slice(0, 10).replace(/-/g, '.')}-${c.sha.slice(0, 7)}`, commit: c.sha }
}

/** Start a Node app's new build once on a spare port: it has to answer. */
/** node-gyp's Python on this PC: the one Stitch ships for web search (see `BuildEnv.python`). */
function gypPython(): string | undefined {
  const p = join(process.resourcesPath ?? '', 'searxng', 'python', 'python.exe')
  return process.platform === 'win32' && existsSync(p) ? p : undefined
}

async function smokeTest(id: StudioAppId, dir: string, nodeDir: string): Promise<void> {
  const port: number = await new Promise((res) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => res(p))
    })
  })
  const node = join(nodeDir, 'node.exe')
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${nodeDir};${process.env.PATH ?? ''}`, NEXT_TELEMETRY_DISABLED: '1', COMFY_BASE_URL: 'http://127.0.0.1:9', COMFYUI_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9' }
  delete env.ELECTRON_RUN_AS_NODE
  const spec: Record<string, string[]> = {
    openjutsu: [join(dir, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    freefield: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', join(dir, 'server', 'server.ts')],
    openfield: [join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(dir, 'server', 'index.ts'), '--production'],
    oscanvas: [join(dir, 'server', 'app.mjs')]
  }
  const args = spec[id]
  if (!args) return
  const child = spawn(node, args, { cwd: dir, env: { ...env, PORT: String(port), OPENFIELD_PORT: String(port), OPENFIELD_HOST: '127.0.0.1', FREEFIELD_HOST: '127.0.0.1', HOST: '127.0.0.1', OPENFIELD_DATA: join(cacheDir(), 'smoke', id), FREEFIELD_OUT: join(cacheDir(), 'smoke', id) }, windowsHide: true })
  const tail: string[] = []
  child.stderr?.on('data', (c: Buffer) => tail.push(...c.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-5)))
  try {
    const until = Date.now() + 120_000
    while (Date.now() < until) {
      if (child.exitCode !== null) throw new Error(`it exited (${child.exitCode}): ${tail.slice(-3).join(' · ')}`)
      const ok = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) })
        .then(async (r) => {
          await r.body?.cancel().catch(() => undefined)
          return r.status < 500
        })
        .catch(() => false)
      if (ok) return
      await new Promise((r) => setTimeout(r, 1000))
    }
    throw new Error('it didn’t answer within 2 minutes')
  } finally {
    if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    rmSync(join(cacheDir(), 'smoke', id), { recursive: true, force: true, maxRetries: 3 })
  }
}

/** ComfyArt: the Registry's newest version through ComfyUI Manager's update task (ComfyUI restarts once it's idle). */
async function updateFromRegistry(id: StudioAppId): Promise<void> {
  const def = studioApp(id)!
  if (!allInstances().some((i) => !i.connector.node && i.online)) return
  set(id, { state: 'checking', error: undefined })
  const found = (await searchPacks(def.name, 10)).find((p) => p.repo?.toLowerCase().includes(def.repo.toLowerCase()) || p.id.toLowerCase() === def.registry)
  if (!found?.installed) return set(id, { state: 'idle', checkedAt: Date.now(), ...(found?.version ? { latest: found.version } : {}) })
  const job = await updatePack(found.id)
  if (!job) return set(id, { state: 'idle', latest: found.version, checkedAt: Date.now() })
  set(id, { state: 'downloading', latest: found.version })
  for (let i = 0; i < 1800 && !['done', 'failed'].includes(job.state); i++) await new Promise((r) => setTimeout(r, 1000))
  if (job.state === 'failed') throw new Error(job.error || 'ComfyUI Manager couldn’t update it')
  set(id, { state: 'ready', latest: found.version, checkedAt: Date.now(), updatedAt: Date.now() })
  logLine(id, `✓ Updated to ${found.version} (ComfyUI Manager)`)
}

/** A version as the one before the next (only one step back is kept). */
export function withoutPrevious(cur: InstalledApp): Omit<InstalledApp, 'previous'> {
  const { previous: _previous, ...rest } = cur
  return rest
}

/** Check one app; build, test and switch to a newer version when there is one. */
async function updateApp(id: StudioAppId, byHand: boolean): Promise<void> {
  const def = studioApp(id)!
  if (def.registry) return updateFromRegistry(id)
  const cur = installedApp(id)
  const bundled = bundleManifest()?.m.apps[id]
  const repo = bundled?.repo ?? def.repo
  if (!cur && !bundled) return
  set(id, { state: 'checking', error: undefined })
  const track = bundled?.track ?? 'branch'
  const latest = await latestOf(repo, track, bundled?.branch ?? 'main')
  const have = cur ?? (bundled ? { version: bundled.version, commit: bundled.commit } : undefined)
  const newer = track === 'release' ? compareStudioVersions(latest.version, have?.version) > 0 : latest.commit !== have?.commit
  if (!newer || failed().includes(`${id}@${latest.commit}`)) return set(id, { state: 'idle', latest: latest.version, checkedAt: Date.now() })
  // Not set up yet: nothing to switch — the newer one is built when it is (an app nobody opened isn't kept current on disk).
  if (!cur && !byHand) return set(id, { state: 'idle', latest: latest.version, checkedAt: Date.now() })
  const nodeDir = def.runtime === 'node' ? await ensureNode(id) : ''
  const dir = join(appRoot(id), latest.version)
  const work = `${dir}.build`
  set(id, { state: 'downloading', latest: latest.version })
  logLine(id, `Updating to ${latest.version} (${latest.commit.slice(0, 7)})`)
  try {
    await fetchSource(repo, latest.commit, work, { nodeDir, cache: cacheDir(), log: (s) => logLine(id, s) })
    const known = STUDIO_APPS.flatMap((a) => installedApp(a.id)?.models ?? bundleManifest()?.m.apps[a.id]?.models ?? [])
    const models = readModels(id, work, known).filter((m) => m.folder)
    const packPins = id === 'freefield' ? freefieldNodePins(work) : undefined
    prune(work, id)
    set(id, { state: 'building' })
    await buildApp(id, work, { nodeDir, cache: cacheDir(), log: (s) => logLine(id, s), python: gypPython() })
    set(id, { state: 'testing' })
    if (def.runtime === 'node') await smokeTest(id, work, nodeDir)
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    renameSync(work, dir)
    const next: InstalledApp = {
      version: latest.version,
      commit: latest.commit,
      dir: latest.version,
      source: 'updated',
      models: models.length ? models : (cur?.models ?? []),
      packs: def.packs,
      optionalPacks: def.optionalPacks ?? [],
      ...(packPins ? { packPins } : {}),
      at: Date.now(),
      ...(cur ? { previous: withoutPrevious(cur) } : {})
    }
    // its card picture from this version's README (kept in its folder, so it goes when the version does)
    const readme = ['README.md', 'readme.md'].map((n) => join(dir, n)).find((f) => existsSync(f))
    const thumb = join(dir, '.stitch-card.jpg')
    if (await fetchThumb(repo, latest.commit, thumb, { readme: readme ? readFileSync(readme, 'utf8') : undefined, log: (s) => logLine(id, s) }).catch(() => false)) next.thumb = thumb
    writeJson(currentFile(id), next)
    // Older versions go: the one in use and the one before stay.
    for (const name of readdirSync(appRoot(id))) {
      if (name === next.dir || name === cur?.dir || name.endsWith('.json')) continue
      rmSync(join(appRoot(id), name), { recursive: true, force: true, maxRetries: 3 })
    }
    set(id, { state: 'ready', latest: latest.version, checkedAt: Date.now(), updatedAt: Date.now(), progress: undefined })
    logLine(id, `✓ Updated to ${latest.version}`)
    // its Python packages and pinned node packs for the new version, then it runs again
    if (setupDone(id) || def.runtime === 'python' || def.packs.length) await setupApp(id).catch((err) => logLine(id, `Setting the update up: ${err instanceof Error ? err.message : err}`))
    restartWhenIdle(id)
  } catch (err) {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 })
    const msg = err instanceof Error ? err.message : String(err)
    // a build or test that failed isn't tried again; a download that failed is
    if (!/HTTP|fetch failed|rate-limit|ENOTFOUND|ECONN|timed? ?out|aborted/i.test(msg)) markFailed(`${id}@${latest.commit}`)
    set(id, { state: 'error', error: msg.slice(0, 400), checkedAt: Date.now() })
    logLine(id, `✗ Update to ${latest.version} failed: ${msg}`)
  }
}

// ─── Node packs ──────────────────────────────────────────────────────────────

interface PackUpdate {
  commit: string
  file: string
  at: number
}
const packUpdatesFile = (): string => join(cacheDir(), 'packs.json')

/** Packs some installed app uses, at their newest commit (unless an app pins them). */
async function updatePacks(): Promise<void> {
  const b = bundleManifest()
  if (!b) return
  const used = new Set(STUDIO_APPS.filter((a) => installedApp(a.id)).flatMap((a) => [...a.packs, ...(a.optionalPacks ?? [])]))
  const ups = readJson<Record<string, PackUpdate>>(packUpdatesFile()) ?? {}
  const rec = readJson<Record<string, { commit: string; prev?: string }>>(join(nodesDir(), '.stitch.json')) ?? {}
  let any = false
  for (const folder of used) {
    const pk = b.m.packs[folder]
    if (!pk || pk.app) continue // an app's own pack moves with the app
    const pin = STUDIO_APPS.map((a) => installedApp(a.id)?.packPins?.[pk.repo]).find(Boolean)
    try {
      const commit = pin ?? (pk.pinned ? pk.commit : (await gh<{ sha: string }>(`repos/${pk.repo}/commits/${encodeURIComponent(pk.branch ?? 'main')}`)).sha)
      if (commit === (ups[folder]?.commit ?? pk.commit) || failed().includes(`pack:${folder}@${commit}`)) continue
      const work = join(cacheDir(), 'packs', `${folder}-${commit.slice(0, 12)}`)
      await fetchSource(pk.repo, commit, work, { nodeDir: '', cache: cacheDir(), log: () => undefined, sub: pk.sub })
      prune(work, 'pack')
      const file = `${work}.tgz`
      await packTgz(work, file)
      rmSync(work, { recursive: true, force: true, maxRetries: 3 })
      if (ups[folder]?.file && ups[folder].file !== file) rmSync(ups[folder].file, { force: true })
      ups[folder] = { commit, file, at: Date.now() }
      writeJson(packUpdatesFile(), ups)
      any = any || !!rec[folder]
    } catch (err) {
      console.warn('[studio-apps] node pack update', folder, err instanceof Error ? err.message : err)
    }
  }
  if (!any) return
  // the apps that use them put the new commits in place (their setup), then ComfyUI restarts once it's idle
  for (const a of STUDIO_APPS) if (installedApp(a.id)) await setupApp(a.id).catch(() => undefined)
  restartLocalComfyWhenIdle()
}

/**
 * A pack update has to prove itself in a ComfyUI: one whose import fails, or one that makes ComfyUI die while it
 * starts (a traceback through it — or, when the traceback names no pack, every pack updated since one last started
 * fine: two packs registering the same route die in ComfyUI's own code), goes back to the copy before
 * (nodes-prev/<folder>, `pack-copies.ts`) and that commit isn't offered again. The ComfyUI that died is started again.
 */
export function watchPackStarts(): void {
  onProcState((id, state, was, logs) => {
    if (state === 'running') return void provePacks(logs)
    if (state === 'crashed' && was === 'starting') rollBackAfterCrash(id, logs)
  })
}

function rollBack(rec: Record<string, PackRecord>, folders: string[], why: string): string[] {
  const back: string[] = []
  for (const folder of folders) {
    const r = rec[folder]
    if (!r?.prev) continue
    try {
      if (!swapBack(nodesDir(), packPrevRoot(), folder)) continue
    } catch (err) {
      console.warn(`[studio-apps] couldn’t put ${folder} back:`, err instanceof Error ? err.message : err)
      continue
    }
    markFailed(`pack:${folder}@${r.commit}`)
    rec[folder] = { commit: r.prev, at: Date.now(), reqs: true, ok: true }
    back.push(folder)
    console.warn(`[studio-apps] ${folder} ${r.commit.slice(0, 7)} ${why} — back to ${r.prev.slice(0, 7)}`)
  }
  if (back.length) savePacks(rec)
  return back
}

function provePacks(logs: string[]): void {
  const rec = packsNow()
  const fresh = unproven(rec, packPrevRoot())
  if (!fresh.length) return
  const bad = importFailed(fresh, logs)
  const good = fresh.filter((f) => !bad.includes(f))
  for (const f of good) rec[f] = { ...rec[f], ok: true }
  if (good.length) savePacks(rec)
  if (rollBack(rec, bad, 'failed to load').length) restartLocalComfyWhenIdle()
}

// The ComfyUIs of this PC share the node folder, so they die together: after a rollback each one that died then
// (also a moment later, finding nothing left to roll back) starts once more — once, so another fault can't loop it.
let lastBack: { at: number; again: Set<string> } | undefined
function startAgain(id: string): void {
  if (!lastBack || Date.now() - lastBack.at > 60_000 || lastBack.again.has(id)) return
  lastBack.again.add(id)
  setTimeout(() => relaunchCrashedComfy(id), 1500).unref()
}

function rollBackAfterCrash(id: string, logs: string[]): void {
  const rec = packsNow()
  const fresh = unproven(rec, packPrevRoot())
  if (!fresh.length || !rollBack(rec, startCrashTargets(fresh, logs), 'stopped ComfyUI from starting').length) return startAgain(id)
  lastBack = { at: Date.now(), again: new Set() }
  for (const inst of allInstances()) if (processState(inst.connector.id) === 'crashed') startAgain(inst.connector.id)
  startAgain(id)
}

// ─── Running the checks ──────────────────────────────────────────────────────

let running = false
export async function checkUpdates(id?: StudioAppId, byHand = false): Promise<void> {
  if (running) return
  running = true
  try {
    // Not in the setup queue: an update builds and tests in its own folder, and only setting the app up again
    // (setupApp, queued by itself) takes a turn there. A pass held in the queue made every setup — opening an app —
    // wait behind every app's build, and the update's own setupApp waited for the pass it was in: nothing ever ran again.
    for (const a of id ? [studioApp(id)!] : STUDIO_APPS) {
      try {
        await updateApp(a.id, byHand)
      } catch (err) {
        set(a.id, { state: 'error', error: err instanceof Error ? err.message : String(err), checkedAt: Date.now() })
      }
    }
    if (!id) await updatePacks()
  } finally {
    running = false
  }
}

export async function rollbackApp(id: StudioAppId): Promise<StudioAppStatus> {
  const cur = installedApp(id)
  if (!cur?.previous || !existsSync(join(appRoot(id), cur.previous.dir))) throw new Error('There’s no earlier version of it on this PC.')
  markFailed(`${id}@${cur.commit}`)
  writeJson(currentFile(id), { ...cur.previous, at: Date.now() })
  logLine(id, `Back to ${cur.previous.version}`)
  await setupApp(id).catch(() => undefined)
  restartWhenIdle(id)
  return appStatus(id)
}

export function startUpdates(): void {
  const tick = (): void => {
    if (getSettings().studioApps?.autoUpdate === false || !bundleManifest()) return
    void checkUpdates().catch((err) => console.warn('[studio-apps] update check', err))
  }
  setTimeout(tick, 5 * 60_000).unref()
  setInterval(tick, EVERY).unref()
}
