// Keeping ArtCraft's engines current, as they keep themselves: every 6 hours (and on demand) each repo's latest
// release is looked at; a newer one's Windows x64 portable zip goes to `<userData>/craft/<app>/<version>/`, is checked
// against the release's SHA256SUMS.txt, unpacked (only its command-line program and licences), smoke-tested — it runs,
// says its version, and still has every command Stitch's editor sends — and only then becomes current (`current.json`).
// Sessions started after that run it; one that fails a test is remembered and skipped. `settings.craft.autoUpdate`
// (default on) turns the background checks off; Settings → Studio checks by hand.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { CraftApp, CraftStatus } from '@shared/craft'
import { emit } from '../../ipc'
import { getSettings } from '../../settings'
import { appHome, bundledBin, craftBin, EXE, newer, REPO } from './bin'
import { forgetMotionCatalogue } from './effect'
import { forgetCatalogues } from './film'

const run = promisify(execFile)
const APPS: CraftApp[] = ['filmcraft', 'effectcraft']
const EVERY = 6 * 3600_000

/** Commands Stitch's editor and tools send: an update that drops one isn't taken. */
const REQUIRED: Record<CraftApp, string[]> = {
  filmcraft: [
    'file.newSequence', 'file.save', 'file.saveAs', 'file.exportMedia', 'jobs.list', 'jobs.cancel', 'history.list', 'media.status',
    'timeline.place', 'timeline.move', 'timeline.trim', 'timeline.roll', 'timeline.slip', 'timeline.slide', 'timeline.rateStretch', 'timeline.razor', 'timeline.select', 'timeline.setTrack',
    'edit.clear', 'edit.rippleDelete', 'edit.undo', 'edit.redo', 'playhead.set', 'markers.markIn', 'markers.markOut', 'markers.add',
    'effects.apply', 'effects.remove', 'effects.setParam', 'effects.toggleAnimation', 'effects.toggleEnabled', 'effects.reset', 'effects.resetParam', 'effects.deleteKeyframe', 'effects.moveKeyframe', 'effects.setInterpolation', 'effects.list',
    'sequence.applyVideoTransition', 'sequence.setTransition', 'sequence.removeTransition', 'sequence.addTracks', 'sequence.addEdit',
    'graphics.newText', 'graphics.set', 'graphics.setText', 'graphics.list', 'graphics.template.list', 'graphics.template.apply',
    'captions.newTrack', 'captions.add', 'captions.list', 'captions.setText', 'captions.setStyle', 'lumetri.presets', 'lumetri.applyPreset', 'essentialSound.inspect', 'essentialSound.set', 'clipMixer.set', 'mixer.inspect', 'mixer.setStrip'
  ],
  effectcraft: ['comp.new', 'layer.newText', 'layer.newSolid', 'layer.newShape', 'renderQueue.add', 'renderQueue.render', 'renderQueue.list', 'renderQueue.remove', 'file.save', 'file.saveAs']
}

const state = new Map<CraftApp, CraftStatus['update']>(APPS.map((a) => [a, { state: 'idle' }]))
const failedFile = (a: CraftApp): string => join(appHome(a), 'failed.json')

export function craftStatus(): CraftStatus[] {
  return APPS.map((app) => {
    const bin = craftBin(app)
    return { app, version: bin?.version, source: bin?.source ?? 'missing', path: bin?.exe, update: state.get(app) ?? { state: 'idle' } }
  })
}

function set(a: CraftApp, u: Partial<CraftStatus['update']>): void {
  state.set(a, { ...(state.get(a) ?? { state: 'idle' }), ...u })
  emit('craft:status', craftStatus())
}

interface Release {
  tag_name: string
  assets: { name: string; browser_download_url: string; size: number }[]
}

async function latest(a: CraftApp): Promise<Release> {
  const r = await fetch(`https://api.github.com/repos/${REPO[a]}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Stitch' }, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`)
  return (await r.json()) as Release
}

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

function walk(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, base))
    else out.push(p.slice(base.length + 1))
  }
  return out
}

/** Check one engine and install a newer release when there is one. */
async function update(a: CraftApp): Promise<void> {
  const cur = craftBin(a)
  set(a, { state: 'checking', error: undefined })
  try {
    const rel = await latest(a)
    const version = rel.tag_name.replace(/^v/, '')
    const failed = existsSync(failedFile(a)) ? (JSON.parse(readFileSync(failedFile(a), 'utf8')) as string[]) : []
    if (newer(version, cur?.version) <= 0 || failed.includes(version)) return set(a, { state: 'idle', latest: version, checkedAt: Date.now() })
    const zip = rel.assets.find((x) => /windows-x64-portable\.zip$/i.test(x.name))
    const sums = rel.assets.find((x) => /^SHA256SUMS\.txt$/i.test(x.name))
    if (!zip || !sums) throw new Error(`${a} ${version} has no Windows x64 build`)
    const want = (await (await fetch(sums.browser_download_url, { signal: AbortSignal.timeout(20_000) })).text())
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .find((p) => p[1]?.replace(/^\*/, '') === zip.name)?.[0]
    if (!want) throw new Error(`${zip.name} isn’t in its SHA256SUMS.txt`)
    const dir = join(appHome(a), version)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const file = join(dir, zip.name)
    set(a, { state: 'downloading', latest: version, progress: 0 })
    const res = await fetch(zip.browser_download_url, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`download failed (${res.status})`)
    let got = 0
    const body = Readable.fromWeb(res.body as never)
    body.on('data', (c: Buffer) => {
      got += c.length
      if (zip.size) set(a, { progress: got / zip.size })
    })
    await pipeline(body, createWriteStream(file))
    if (sha256(file).toLowerCase() !== want.toLowerCase()) throw new Error('its checksum doesn’t match the release’s')
    set(a, { state: 'testing', progress: undefined })
    const unpack = join(dir, 'unpack')
    mkdirSync(unpack, { recursive: true })
    await run(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', unpack])
    const files = walk(unpack)
    const exeRel = files.find((f) => f.toLowerCase().endsWith(EXE[a]))
    if (!exeRel) throw new Error(`no ${EXE[a]} in it`)
    const exe = join(dir, EXE[a])
    writeFileSync(exe, readFileSync(join(unpack, exeRel)))
    for (const f of files.filter((x) => /(?:^|[\\/])(?:LICENSE[^\\/]*|OFL[^\\/]*\.txt)$/i.test(x))) writeFileSync(join(dir, f.split(/[\\/]/).pop()!), readFileSync(join(unpack, f)))
    rmSync(unpack, { recursive: true, force: true })
    rmSync(file, { force: true })
    // The smoke test: it runs, says its version, and has every command Stitch sends.
    const v = (await run(exe, ['--version'], { timeout: 20_000 })).stdout.trim()
    if (!v.includes(version)) throw new Error(`it says “${v}”`)
    const list = (await run(exe, a === 'filmcraft' ? ['commands', '--json', '--compact'] : ['commands', '--json'], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout
    const parsed = JSON.parse(list) as unknown
    const arr = (Array.isArray(parsed) ? parsed : ((parsed as { commands?: unknown[] }).commands ?? [])) as { id: string }[]
    const ids = new Set(arr.map((c) => c.id))
    const missing = REQUIRED[a].filter((c) => !ids.has(c))
    if (missing.length) throw new Error(`it no longer has ${missing.join(', ')}`)
    writeFileSync(join(appHome(a), 'current.json'), JSON.stringify({ version, exe, at: Date.now() }))
    forgetCatalogues()
    forgetMotionCatalogue()
    // Older updates go (the bundled copy always stays).
    for (const name of readdirSync(appHome(a))) {
      if (name === version || !/^\d/.test(name)) continue
      rmSync(join(appHome(a), name), { recursive: true, force: true })
    }
    set(a, { state: 'ready', latest: version, checkedAt: Date.now(), progress: undefined })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const v = state.get(a)?.latest
    // A release that failed its test isn't tried again (a network hiccup is).
    if (v && /says|no longer has|no .*\.exe|checksum/.test(msg)) {
      const failed = existsSync(failedFile(a)) ? (JSON.parse(readFileSync(failedFile(a), 'utf8')) as string[]) : []
      mkdirSync(appHome(a), { recursive: true })
      writeFileSync(failedFile(a), JSON.stringify([...new Set([...failed, v])]))
    }
    set(a, { state: 'error', error: msg, checkedAt: Date.now(), progress: undefined })
  }
}

let busy = false
export async function checkCraftUpdates(): Promise<CraftStatus[]> {
  if (busy) return craftStatus()
  busy = true
  try {
    for (const a of APPS) await update(a)
  } finally {
    busy = false
  }
  return craftStatus()
}

/** Background checks: a minute after start, then every 6 hours, while the setting allows. */
export function startCraftUpdates(): void {
  const tick = (): void => {
    if (getSettings().craft?.autoUpdate === false) return
    // Only when there's something to update (the app bundles them; a dev run without `npm run craft` doesn't check).
    if (!APPS.some((a) => bundledBin(a) || craftBin(a))) return
    void checkCraftUpdates()
  }
  setTimeout(tick, 60_000).unref()
  setInterval(tick, EVERY).unref()
}
