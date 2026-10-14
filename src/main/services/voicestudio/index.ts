// VoiceStudio in Stitch's Voice studio (`@shared/voicestudio`). This file holds its state and IPC: install (once,
// on the user's word), start / stop of its backend, the themed proxy its UI loads through, an idle stop that gives
// the GPU back, and the `voicestudio` voice connector that makes its voices usable everywhere a voice is picked.
import { app, shell } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { VoiceEngineInfo } from '@shared/ipc'
import { VOICESTUDIO_NEED_BYTES, VOICESTUDIO_RELEASE, VOICESTUDIO_SOURCE, type VoiceStudioPhase, type VoiceStudioStatus, type VoiceStudioVoice } from '@shared/voicestudio'
import type { VoiceConnector } from '@shared/types'
import { emit, handle } from '../../ipc'
import { getSettings, onSecretChanged, onSettingsChanged } from '../../settings'
import { db } from '../../store'
import { backendDevice, backendPort, backendUrl, killBackendNow, startBackend, stopBackend } from './backend'
import { freeBytes, installVoiceStudio, runtimeReady } from './install'
import { appRoot, dataDir, downloadsDir, engineDir, readCurrent, runtimeRoot, type Current } from './paths'
import { openSockets, proxyOrigin, setThemeCss, startProxy, stopProxy } from './proxy'
import { applySkills, fillTranscripts, shareWithVoiceStudio, voiceStudioReads } from './shared'
import { trashFolders } from '../trash'

export { isVoiceStudioOrigin } from './proxy'

export const VOICESTUDIO_CONNECTOR = 'voicestudio'

const st: { stage: VoiceStudioStatus['stage']; install?: VoiceStudioStatus['install']; error?: string; log: string[]; starting?: string } = { stage: 'missing', log: [] }
let current: Current | null = null
let installing: AbortController | null = null
let starting: Promise<void> | null = null
let lastUse = Date.now()
let free: number | undefined

function log(line: string): void {
  st.log.push(line.length > 600 ? `${line.slice(0, 600)}…` : line)
  if (st.log.length > 200) st.log.splice(0, st.log.length - 200)
}

function status(): VoiceStudioStatus {
  const running = st.stage === 'running'
  return {
    stage: st.stage,
    installed: !!current,
    version: current?.version,
    url: running ? proxyOrigin() : undefined,
    port: running ? backendPort() : undefined,
    device: running || st.stage === 'starting' ? backendDevice() : undefined,
    install: st.install,
    error: st.error,
    starting: st.stage === 'starting' ? st.starting : undefined,
    log: st.log.slice(-60),
    dir: engineDir(),
    dataDir: dataDir(),
    freeBytes: free,
    needBytes: VOICESTUDIO_NEED_BYTES
  }
}

let emitTimer: NodeJS.Timeout | null = null
function changed(now = false): void {
  if (now) {
    if (emitTimer) clearTimeout(emitTimer)
    emitTimer = null
    emit('voicestudio:status', status())
    return
  }
  if (emitTimer) return
  emitTimer = setTimeout(() => {
    emitTimer = null
    emit('voicestudio:status', status())
  }, 200)
}

function refreshInstalled(): void {
  current = readCurrent()
  if (st.stage === 'missing' || st.stage === 'stopped') st.stage = current ? 'stopped' : 'missing'
}

/** The voice connector speech goes through (made once VoiceStudio is installed; deleting it afterwards sticks until a reinstall). */
function ensureConnector(): void {
  const all = db('connectors').list().filter((c): c is VoiceConnector => c.category === 'voice' && c.kind === 'voicestudio')
  if (all.length) return
  db('connectors').put({ id: VOICESTUDIO_CONNECTOR, name: 'VoiceStudio', category: 'voice', kind: 'voicestudio', hasKey: false, enabled: true, createdAt: Date.now() } as VoiceConnector)
}

async function install(): Promise<void> {
  if (installing) return
  if (st.stage === 'running' || st.stage === 'starting') return
  free = await freeBytes(engineDir())
  const ac = new AbortController()
  installing = ac
  st.stage = 'installing'
  st.error = undefined
  st.install = { phase: 'download', startedAt: Date.now() }
  log(`▸ Installing VoiceStudio ${VOICESTUDIO_RELEASE.version} into ${engineDir()}`)
  changed(true)
  try {
    if (free !== undefined && free < VOICESTUDIO_NEED_BYTES && !(await runtimeReady(join(appRoot(), VOICESTUDIO_RELEASE.version), join(runtimeRoot(), 'project')))) {
      throw new Error(`VoiceStudio needs about ${Math.round(VOICESTUDIO_NEED_BYTES / 1024 ** 3)} GB free on ${engineDir().slice(0, 2)} — ${Math.floor(free / 1024 ** 3)} GB is free. Free some space or choose another folder in Settings → Sound.`)
    }
    current = await installVoiceStudio({
      signal: ac.signal,
      log: (l) => {
        log(l)
        changed()
      },
      phase: (p: VoiceStudioPhase, label?: string) => {
        st.install = { phase: p, label, startedAt: st.install?.startedAt ?? Date.now() }
        log(`▸ ${label ?? p}`)
        changed(true)
      },
      progress: (done, total, label) => {
        if (st.install) st.install = { ...st.install, done, total, label: label ?? st.install.label }
        changed()
      }
    })
    ensureConnector()
    st.install = undefined
    st.stage = 'stopped'
    log('✓ VoiceStudio is installed')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    st.install = undefined
    st.stage = readCurrent() ? 'stopped' : 'missing'
    if (!ac.signal.aborted) {
      st.stage = 'error'
      st.error = msg
      log(`✗ ${msg}`)
    } else log('· Install cancelled')
    current = readCurrent()
  } finally {
    installing = null
    free = await freeBytes(engineDir())
    changed(true)
  }
}

/** Start the backend (installed) and resolve once it answers. */
export function ensureVoiceStudio(): Promise<string> {
  if (st.stage === 'running' && backendUrl()) {
    lastUse = Date.now()
    return Promise.resolve(backendUrl())
  }
  if (!current) current = readCurrent()
  if (!current) return Promise.reject(new Error('VoiceStudio isn’t installed — install it in Generate → Voice.'))
  if (installing) return Promise.reject(new Error('VoiceStudio is still installing'))
  if (!starting) {
    const cur = current
    st.stage = 'starting'
    st.error = undefined
    st.starting = undefined
    changed(true)
    starting = (async () => {
      try {
        await startProxy({ root: () => (current ? join(current.app, 'renderer') : ''), backend: () => (st.stage === 'running' ? backendPort() : 0), used: () => (lastUse = Date.now()) })
        await startBackend(cur, {
          log: (l) => {
            log(l)
            changed()
          },
          starting: (label) => {
            if (label !== st.starting) {
              st.starting = label
              log(`· ${label}`)
              changed()
            }
          },
          exited: (code, wanted) => {
            if (wanted) return
            st.stage = 'error'
            st.error = `VoiceStudio stopped (code ${code ?? '?'}) — see its log, then start it again.`
            log(`✗ ${st.error}`)
            changed(true)
          }
        })
        st.stage = 'running'
        lastUse = Date.now()
        ensureConnector()
        void voiceStudioVoices().catch(() => {})
        void shareWithVoiceStudio(backendUrl(), proxyOrigin(), (l) => {
          log(l)
          changed()
        })
      } catch (err) {
        st.stage = 'error'
        st.error = err instanceof Error ? err.message : String(err)
        log(`✗ ${st.error}`)
        throw err
      } finally {
        starting = null
        changed(true)
      }
    })()
  }
  return starting.then(() => backendUrl())
}

async function stop(): Promise<void> {
  if (!backendPort() && st.stage !== 'starting' && st.stage !== 'running') return
  st.stage = 'stopping'
  changed(true)
  await stopBackend()
  st.stage = current ? 'stopped' : 'missing'
  log('· VoiceStudio stopped')
  changed(true)
}

/** Its voice profiles (kept for pickers while it's stopped, per profile). */
const voicesFile = (): string => join(app.getPath('userData'), 'voicestudio-voices.json')
let voiceCache: VoiceStudioVoice[] = (() => {
  try {
    return JSON.parse(readFileSync(voicesFile(), 'utf8')) as VoiceStudioVoice[]
  } catch {
    return []
  }
})()
export async function voiceStudioVoices(opts: { start?: boolean } = {}): Promise<VoiceStudioVoice[]> {
  if (!current) current = readCurrent()
  if (!current) return []
  if (st.stage !== 'running' && !opts.start) return voiceCache
  const url = await ensureVoiceStudio()
  const res = await fetch(`${url}/profiles`, { signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`VoiceStudio: couldn’t list voices (HTTP ${res.status})`)
  const rows = (await res.json()) as Record<string, unknown>[]
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)
  voiceCache = rows
    .filter((r) => str(r.id))
    .map((r) => ({
      id: String(r.id),
      name: str(r.name) ?? 'Voice',
      kind: str(r.kind) ?? str(r.profile_type),
      language: str(r.language),
      engine: str(r.engine) ?? str(r.preferred_engine),
      audioUrl: str(r.audio_url)
    }))
  try {
    writeFileSync(voicesFile(), JSON.stringify(voiceCache))
  } catch {
    /* read-only profile */
  }
  return voiceCache
}

/** Speech from a VoiceStudio voice (its OpenAI-compatible route): WAV bytes. */
export async function voiceStudioSpeak(req: { text: string; voice?: string; model?: string; instructions?: string; language?: string }): Promise<Uint8Array> {
  const url = await ensureVoiceStudio()
  lastUse = Date.now()
  const body: Record<string, unknown> = { model: req.model || 'omnivoice', voice: req.voice || 'default', input: req.text, response_format: 'wav' }
  if (req.instructions?.trim()) body.instructions = req.instructions.trim()
  if (req.language) body.language = req.language
  const res = await fetch(`${url}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30 * 60_000) })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let msg = text.slice(0, 300)
    try {
      const j = JSON.parse(text) as { error?: { message?: string }; detail?: unknown }
      msg = j.error?.message ?? (typeof j.detail === 'string' ? j.detail : msg)
    } catch {
      /* not JSON */
    }
    throw new Error(`VoiceStudio: ${msg || res.statusText} (HTTP ${res.status})`)
  }
  lastUse = Date.now()
  return new Uint8Array(await res.arrayBuffer())
}

/** Is any of its job queues (dubbing, long-form, audiobooks, batches) still working? Unknown counts as busy. */
async function busyJobs(): Promise<boolean> {
  const url = backendUrl()
  if (!url) return false
  const working = (v: unknown, depth = 0): boolean => {
    if (depth > 4 || !v || typeof v !== 'object') return false
    if (Array.isArray(v)) return v.some((x) => working(x, depth + 1))
    const o = v as Record<string, unknown>
    if (typeof o.status === 'string' && /^(running|queued|pending|processing|started|in_progress|active|working)$/i.test(o.status)) return true
    return Object.values(o).some((x) => typeof x === 'object' && working(x, depth + 1))
  }
  for (const path of ['/jobs', '/longform/jobs', '/audiobook/jobs', '/batch/jobs']) {
    try {
      const res = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(4000) })
      if (res.ok && working(await res.json())) return true
    } catch {
      return true
    }
  }
  return false
}

/** VoiceStudio as one of Stitch's voice engines (`voice:engines`): its profiles are the voices. */
export function voiceStudioEngine(): VoiceEngineInfo {
  if (!current && !installing) current = readCurrent()
  const conn = db('connectors')
    .list()
    .find((c): c is VoiceConnector => c.category === 'voice' && c.kind === 'voicestudio' && c.enabled)
  return {
    id: 'voicestudio',
    name: 'VoiceStudio',
    kind: 'local',
    installed: !!current,
    installing: !!installing || undefined,
    path: engineDir(),
    license: 'AGPL-3.0',
    supportsCloning: false,
    voices: voiceCache.map((v) => ({ id: v.id, name: v.name, description: [v.language, v.kind].filter(Boolean).join(' · ') || 'VoiceStudio voice' })),
    connectorKind: 'voicestudio',
    connectorId: conn?.id,
    description: 'The voices you clone and design in the VoiceStudio view, with its own engines.',
    device: 'gpu',
    downloadBytes: VOICESTUDIO_RELEASE.size + 9 * 1024 ** 3,
    homepage: VOICESTUDIO_SOURCE
  }
}

export function installVoiceStudioNow(): void {
  void install()
}

export function removeVoiceStudio(): Promise<void> {
  return remove({})
}

export function voiceStudioState(): VoiceStudioStatus {
  return status()
}

async function remove(opts: { data?: boolean } = {}): Promise<void> {
  if (installing) installing.abort()
  await stop()
  // The app and its runtime are software (downloaded again on the next install): deleted at once, like model files.
  for (const p of [appRoot(), runtimeRoot(), downloadsDir(), join(engineDir(), 'current.json'), join(engineDir(), 'unpack')]) {
    if (existsSync(p)) await rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }).catch((err: unknown) => log(`✗ Couldn’t delete ${p}: ${err instanceof Error ? err.message : String(err)}`))
  }
  // The voices and projects made in it are the user's: into Stitch's Trash (restorable from there).
  if (opts.data) {
    try {
      trashFolders({ tab: 'audio', what: 'VoiceStudio data', title: 'VoiceStudio voices and projects', detail: 'Its voices, projects and history' }, [dataDir()])
    } catch (err) {
      log(`✗ Couldn’t move its voices to the Trash: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // The model cache stays: deleting several GB of weights by surprise helps no one.
  current = null
  st.stage = 'missing'
  st.error = undefined
  log('· VoiceStudio removed (its downloaded models stay in the models folder)')
  changed(true)
}

export function registerVoiceStudio(): void {
  refreshInstalled()
  handle('voicestudio:status', async () => {
    if (!installing && st.stage !== 'running' && st.stage !== 'starting') refreshInstalled()
    if (free === undefined) free = await freeBytes(engineDir())
    return status()
  })
  handle('voicestudio:install', () => {
    void install()
  })
  handle('voicestudio:cancel', () => {
    installing?.abort()
  })
  handle('voicestudio:start', async () => {
    await ensureVoiceStudio()
    return status()
  })
  handle('voicestudio:stop', () => stop())
  handle('voicestudio:remove', (opts) => remove(opts ?? {}))
  handle('voicestudio:theme', (css) => setThemeCss(String(css ?? '').slice(0, 400_000)))
  handle('voicestudio:voices', (opts) => voiceStudioVoices(opts ?? {}))
  handle('voicestudio:openFolder', async (which) => {
    const p = which === 'data' ? dataDir() : engineDir()
    if (existsSync(p)) await shell.openPath(p)
  })
  // Keys come from Stitch (Connectors → Keys, AI connectors, the Hugging Face token) as its environment at start: a key
  // saved meanwhile restarts it as soon as nothing is open on it and none of its jobs run (it starts again when used).
  // Its AI features switched on Stitch's Skills page: at once while it runs (and on every start).
  let skillsNow = JSON.stringify(getSettings().voiceStudio?.skills ?? {})
  onSettingsChanged((s) => {
    const next = JSON.stringify(s.voiceStudio?.skills ?? {})
    if (next === skillsNow) return
    skillsNow = next
    if (st.stage === 'running') void applySkills(backendUrl(), log)
  })
  onSecretChanged((id) => {
    if (!voiceStudioReads(id) || st.stage !== 'running') return
    keysStale = true
    restartForKeys()
  })
  // Idle stop: no page open on it (no sockets), nothing asked of it for a while and none of its job queues working
  // (a dub or an audiobook goes on with the page closed) → its GPU memory goes back.
  setInterval(() => {
    if (keysStale) restartForKeys()
    // A voice saved without a transcript gets one (shared.ts fillTranscripts).
    if (st.stage === 'running') void fillTranscripts(backendUrl(), log).catch(() => 0)
    const mins = getSettings().voiceStudio?.stopAfter ?? 20
    if (!mins || st.stage !== 'running' || openSockets() > 0 || Date.now() - lastUse < mins * 60_000) return
    void busyJobs().then((busy) => {
      if (busy) {
        lastUse = Date.now()
        return
      }
      if (st.stage !== 'running' || openSockets() > 0 || Date.now() - lastUse < mins * 60_000) return
      log(`· Stopping after ${mins} idle minutes`)
      void stop()
    })
  }, 60_000).unref()
}

let keysStale = false
function restartForKeys(): void {
  if (st.stage !== 'running') {
    keysStale = false
    return
  }
  if (openSockets() > 0) return
  void busyJobs().then((busy) => {
    if (busy || !keysStale || st.stage !== 'running' || openSockets() > 0) return
    keysStale = false
    log('· New keys from Stitch: stopping so the next start uses them')
    void stop()
  })
}

export function shutdownVoiceStudio(): void {
  installing?.abort()
  killBackendNow()
  stopProxy()
}
