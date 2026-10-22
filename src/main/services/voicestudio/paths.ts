// Where VoiceStudio lives. Its engine files (the unpacked release, its Python runtime, the model cache) are shared
// by every Stitch profile on this PC and sit outside AppData (`~/.stitch/voicestudio`, or Settings' choice); each
// profile keeps its own VoiceStudio data (voices, projects, history) in its userData.
import { app } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getSettings } from '../../settings'

export function engineDir(): string {
  return getSettings().voiceStudio?.dir?.trim() || join(app.getPath('home'), '.stitch', 'voicestudio')
}

export const appRoot = (): string => join(engineDir(), 'app')
export const appDir = (version: string): string => join(appRoot(), version)
export const runtimeRoot = (): string => join(engineDir(), 'runtime')
export const projectDir = (): string => join(runtimeRoot(), 'project')
export const modelsDir = (): string => join(engineDir(), 'models')
export const downloadsDir = (): string => join(engineDir(), 'downloads')
export const dataDir = (): string => join(app.getPath('userData'), 'voicestudio')
export const venvPython = (project: string): string => join(project, '.venv', 'Scripts', 'python.exe')

/** What's installed: written last by a finished install. */
export interface Current {
  version: string
  /** The unpacked release (backend sources, tools/uv.exe, renderer/). */
  app: string
  /** The runtime project the backend runs from. */
  project: string
  at: number
}

export const currentFile = (): string => join(engineDir(), 'current.json')

export function readCurrent(): Current | null {
  try {
    const c = JSON.parse(readFileSync(currentFile(), 'utf8')) as Current
    return c?.version && existsSync(join(c.app, 'renderer', 'index.html')) && existsSync(venvPython(c.project)) && existsSync(join(c.project, '.runtime-ready')) ? c : null
  } catch {
    return null
  }
}
