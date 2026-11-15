// Where the studio apps live (`@shared/studio-apps`):
//   resources/studio-apps/            what the installer carries (manifest.json, apps/<id>.tgz, packs/<folder>.tgz, node/)
//   ~/.stitch/studio-apps/            on this PC, shared by every profile (settings.studioApps.dir, STITCH_STUDIO_APPS in tests)
//     node/<node-vX>/                 the Node.js the Node apps run on
//     apps/<id>/<version>/            an app's code (the bundled version, or one an update built) + apps/<id>/current.json
//     venvs/<name>/                   Python environments (uv): comfy-api-proxy, Backlot, ReAngle, OpenKatana
//     python/                         the CPython uv installed for them
//     nodes/<folder>/                 their ComfyUI node packs (a custom_nodes folder Stitch's ComfyUIs load) + nodes/.stitch.json
//     nodes-prev/<folder>/            a pack's copy before its last update; nodes-staging/ = one being unpacked (never in nodes/)
//     cache/                          downloads and npm's cache for updates
//   <userData>/studio-apps/<id>/      each app's data in this profile (history, projects, outputs, the proxy's job state)
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { StudioAppId, StudioModel } from '@shared/studio-apps'
import { getSettings } from '../../settings'

export const home = (): string => getSettings().studioApps?.dir || process.env.STITCH_STUDIO_APPS || join(homedir(), '.stitch', 'studio-apps')
export const appsRoot = (): string => join(home(), 'apps')
export const appRoot = (id: StudioAppId): string => join(appsRoot(), id)
export const currentFile = (id: StudioAppId): string => join(appRoot(id), 'current.json')
export const venvsDir = (): string => join(home(), 'venvs')
export const venvDir = (name: string): string => join(venvsDir(), name)
export const venvPython = (name: string): string => join(venvDir(name), process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python')
export const venvBin = (name: string, exe: string): string => join(venvDir(name), process.platform === 'win32' ? `Scripts\\${exe}.exe` : `bin/${exe}`)
export const pythonDir = (): string => join(home(), 'python')
export const nodesDir = (): string => join(home(), 'nodes')
export const packsState = (): string => join(nodesDir(), '.stitch.json')
/** A pack's copy before its last update (to roll back) and one being unpacked: never inside nodes/ (`pack-copies.ts`). */
export const packPrevRoot = (): string => join(home(), 'nodes-prev')
export const packStagingRoot = (): string => join(home(), 'nodes-staging')
export const cacheDir = (): string => join(home(), 'cache')
export const dataDir = (id: StudioAppId): string => join(app.getPath('userData'), 'studio-apps', id)

/** What the installer carries: resources/studio-apps (dev: the checkout's, after `npm run studio-apps`). */
export function bundleRoot(): string | undefined {
  const roots = app.isPackaged ? [join(process.resourcesPath, 'studio-apps')] : [join(app.getAppPath(), 'resources', 'studio-apps'), join(__dirname, '../../resources/studio-apps'), join(process.cwd(), 'resources', 'studio-apps')]
  return roots.find((r) => existsSync(join(r, 'manifest.json')))
}

export interface BundledApp {
  repo: string
  branch: string
  track: 'release' | 'branch'
  version: string
  commit: string
  file: string
  sha256: string
  size: number
  models: StudioModel[]
  packs: string[]
  optionalPacks: string[]
}

export interface BundledPack {
  repo: string
  commit: string
  sub?: string
  app?: StudioAppId
  branch?: string
  pinned?: boolean
  requirements?: string
  license?: string
  file: string
  sha256: string
  size: number
}

export interface BundleManifest {
  node: { version: string; file: string; sha256: string }
  proxy: { package: string; version: string }
  apps: Record<string, BundledApp>
  packs: Record<string, BundledPack>
  /** Each app's card picture (scripts/studio-apps.mjs cardPictures): from its README at `ref`; none = Stitch's art. */
  thumbs?: Record<string, { file?: string; ref: string; from?: string; none?: boolean }>
}

let manifestMemo: { root: string; m: BundleManifest } | undefined
export function bundleManifest(): { root: string; m: BundleManifest } | undefined {
  const root = bundleRoot()
  if (!root) return undefined
  if (manifestMemo?.root === root) return manifestMemo
  try {
    manifestMemo = { root, m: JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as BundleManifest }
    return manifestMemo
  } catch {
    return undefined
  }
}

/** An app's code on this PC: which version, where, what it needs. */
export interface InstalledApp {
  version: string
  commit: string
  /** Folder name under apps/<id>/. */
  dir: string
  source: 'bundled' | 'updated'
  models: StudioModel[]
  packs: string[]
  optionalPacks: string[]
  /** Node pack commits this version pins (Freefield's packs). */
  packPins?: Record<string, string>
  /** Its card picture made from this version's README (updates.ts); unset = the bundle's. */
  thumb?: string
  at: number
  previous?: Omit<InstalledApp, 'previous'>
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.tmp', JSON.stringify(value, null, 2))
  renameSync(file + '.tmp', file)
}

export function installedApp(id: StudioAppId): InstalledApp | undefined {
  const cur = readJson<InstalledApp>(currentFile(id))
  return cur && existsSync(join(appRoot(id), cur.dir)) ? cur : undefined
}

export const appCode = (id: StudioAppId, cur = installedApp(id)): string | undefined => (cur ? join(appRoot(id), cur.dir) : undefined)
