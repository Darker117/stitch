import { app, BrowserWindow, Menu, nativeTheme, session, shell, Tray } from 'electron'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { emit, handle } from './ipc'
import { setAppWindow } from './app-window'
import { registerProtocolHandler, registerSchemePrivileges } from './protocol'
import { getSecret, getSettings, onSettingsChanged, updateSettings } from './settings'
import { applyBackdrop, materialOf, registerBackdrop, WINDOW_COLOR } from './backdrop'
import { db, EPOCH, flushAll } from './store'
import { registerAssets } from './services/assets'
import { autoLaunchComfy, registerComfy, shutdownComfy } from './services/comfy'
import { registerConnectors, seedConnectors } from './services/connectors'
import { registerEditor } from './services/editor'
import { registerScenes } from './services/comfy/scene-jobs'
import { registerInfiniteCanvas } from './services/canvas'
import { registerExtend } from './services/comfy/extend-jobs'
import { registerOcr, shutdownOcr } from './services/ocr'
import { registerLlm } from './services/llm'
import { shutdownCodex } from './services/llm/codex'
import { releaseIdleLmStudio, setLmStudioGpuProbe, setLmStudioOtherRoom } from './services/llm/lmstudio'
import { setLlamaBeforeLoad } from './services/llama'
import type { LlmConnector } from '@shared/types'
import { gpuStats } from './cluster/hardware'
import { registerModels } from './services/models'
import { registerBackups } from './services/backups'
import { registerExtensions } from './services/comfy/extensions'
import { isComfyOrigin, registerCanvas } from './services/comfy/canvas'
import { registerGgufHub } from './services/models/gguf-hub'
import { registerSkills } from './services/skills'
import { registerScripts } from './services/scripts'
import { registerSystem } from './services/system'
import { registerUpdater } from './services/updater'
import { registerVoice, shutdownVoice } from './services/voice'
import { isVoiceStudioOrigin, registerVoiceStudio, shutdownVoiceStudio } from './services/voicestudio'
import { registerWallpaper, restoreWallpaperRoot } from './services/wallpaper'
import { registerWeb, shutdownWeb } from './services/web'
import { registerRemote, shutdownRemote } from './remote'
import { registerCluster, shutdownCluster } from './cluster'
import { registerFirewall } from './firewall'
import { registerLlama, shutdownLlama } from './services/llama'
import { registerPool, shutdownPool } from './services/pool'
import { isStrataOrigin, registerStrata, shutdownStrata, strataGiveWay } from './services/strata'
import { isStudioAppOrigin, registerStudioApps, shutdownStudioApps } from './services/studio-apps'
import { setBeforeRender } from './services/comfy/jobs'
import { holdCard } from './services/comfy/card'
import { makeRoomForRender, makeRoomForText, registerGpuMemory } from './services/gpu-memory'
import { registerServe, shutdownServe } from './services/serve'
import { registerFlows } from './services/flows'
import { registerMusic, shutdownMusic } from './services/music'
import { registerCraft, shutdownCraft } from './services/craft'
import { registerChub } from './services/chub'
import { registerWebRadio } from './services/webradio'
import { registerAgents, shutdownAgents } from './services/agents'
import { registerMind, shutdownMind } from './services/mind'
import { cancelTurn } from './services/agents/runs'
import { cancelWhere } from './services/comfy/jobs'
import { registerLeases } from './services/leases'
import { inTrash, registerTrash, trashDoc } from './services/trash'
import { registerKeys } from './services/keys'
import { registerProfileCharacter } from './services/profile-character'
import { installConsoleLog, log, logDir, logTail } from './log'
import { armQuitDeadline, startWatchdog } from './watchdog'
import { installHttpAgent } from './net'

// Packaged builds have no console: warnings, errors, crashes and hangs go to <userData>/logs/main.log.
installConsoleLog()
// One HTTP agent for every request main makes: no 5-minute limit on a slow first answer, short keep-alive.
installHttpAgent()
// An exception nothing caught is logged and Stitch carries on (Electron's default was a modal error box).
process.on('uncaughtException', (err) => log('error', 'crash', 'uncaught exception:', err))
process.on('unhandledRejection', (reason) => log('error', 'crash', 'unhandled rejection:', reason))

registerSchemePrivileges()
// Dev runs are electron.exe: a separate taskbar identity keeps Windows from filing the installed
// Stitch under Electron's icon.
const APP_ID = app.isPackaged ? 'com.stitch.studio' : 'com.stitch.studio.dev'
app.setAppUserModelId(APP_ID)
nativeTheme.themeSource = 'dark'

// Dev: isolated profile for screenshot/test runs so they never touch real data.
if (!app.isPackaged && process.env.STITCH_USERDATA) app.setPath('userData', process.env.STITCH_USERDATA)

// A second copy hands over to the first (`second-instance` shows its window) and starts nothing itself — it used to
// run the whole start-up on its way out (every service, the phone server's port already taken).
const primary = !!process.env.STITCH_CAPTURE || app.requestSingleInstanceLock()
if (!primary) app.quit()

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false

/** Phones need the PC app running: with the remote on, closing the window hides to the tray. */
function stayInTray(): boolean {
  const r = getSettings().remote
  // A node PC keeps offering its GPUs to its main with the window closed; Stitch's mind keeps living (its time
  // passes, it lives the absence instead of jumping over it — `@shared/mind/absence`).
  return (!!r.enabled && r.background !== false) || getSettings().cluster?.role === 'node' || mindStays()
}

const mindStays = (): boolean => !!getSettings().mind?.enabled && getSettings().mind?.background !== false

/** Started by Windows at sign-in for Stitch's mind ("Start with Windows"): straight to the tray. */
const startedHidden = process.argv.includes('--stitch-hidden')

function showWindow(): void {
  if (!mainWindow) return createWindow()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function ensureTray(): void {
  if (tray) return
  const icon = iconPath()
  if (!icon) return
  tray = new Tray(icon)
  tray.setToolTip(mindStays() ? 'Stitch — its mind keeps going' : 'Stitch — ready for your phone')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Stitch', click: showWindow },
      { type: 'separator' },
      {
        label: 'Quit Stitch',
        click: () => {
          quitting = true
          app.quit()
        }
      }
    ])
  )
  tray.on('double-click', showWindow)
  tray.on('click', showWindow)
  if (!startedHidden) tray.displayBalloon?.({ title: 'Stitch is still running', content: mindStays() ? 'Its mind keeps going while the window is closed. Quit from the tray icon.' : 'Your phone can keep using it. Quit from the tray icon.', iconType: 'info' })
}

function iconPath(): string | undefined {
  const candidates = [
    join(process.resourcesPath ?? '', 'icon.ico'),
    join(__dirname, '../../resources/icon.ico'),
    join(__dirname, '../../resources/icon.png')
  ]
  return candidates.find((p) => existsSync(p))
}

function overlayColors(): { color: string; symbolColor: string; height: number } {
  return { color: '#00000000', symbolColor: '#e9e4f5', height: 40 }
}

/** The window says it's busy (a voice call, an agent turn, renders, the radio waiting on its next song). */
let rendererBusy = false

/** Throttle the page while the window is minimised or hidden and nothing in it needs to keep running. */
function applyThrottle(): void {
  const w = mainWindow
  if (!w || w.isDestroyed()) return
  // Dev headless runs (STITCH_HIDDEN) are driven and screenshotted over CDP: a throttled page draws no frames.
  if (!app.isPackaged && (process.env.STITCH_HIDDEN || process.env.STITCH_CAPTURE)) return
  const hidden = w.isMinimized() || !w.isVisible()
  w.webContents.setBackgroundThrottling(hidden && !rendererBusy)
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: 'Stitch',
    icon: iconPath(),
    // The see-through theme: a transparent window colour lets Windows 11's material through the page.
    ...(materialOf(getSettings().theme.background) ? { backgroundColor: '#00000000', backgroundMaterial: materialOf(getSettings().theme.background) } : { backgroundColor: WINDOW_COLOR }),
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayColors(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
      // Off while it's on screen or busy; minimised / in the tray and idle it throttles (`applyThrottle`), so its
      // animations stop and its timers slow instead of drawing frames nobody sees.
      backgroundThrottling: false
    }
  })
  for (const ev of ['minimize', 'restore', 'hide', 'show'] as const) mainWindow.on(ev as 'minimize', applyThrottle)
  mainWindow.on('unresponsive', () => log('warn', 'window', 'the page stopped responding'))
  mainWindow.on('responsive', () => log('info', 'window', 'the page responds again'))
  setAppWindow(mainWindow)
  mainWindow.on('closed', () => setAppWindow(null))
  applyBackdrop(mainWindow, getSettings().theme.background)
  // Windows draws the see-through frost only while the window is active; the page stands in otherwise.
  mainWindow.on('focus', () => emit('app:windowActive', true))
  mainWindow.on('blur', () => emit('app:windowActive', false))

  // The taskbar button (and a pinned Stitch) take their icon from here, not from the exe hosting the window.
  const icon = iconPath()
  if (process.platform === 'win32' && icon) {
    mainWindow.setAppDetails({ appId: APP_ID, appIconPath: icon, appIconIndex: 0, relaunchDisplayName: 'Stitch', ...(app.isPackaged ? { relaunchCommand: `"${process.execPath}"` } : {}) })
  }

  mainWindow.on('close', (e) => {
    if (!quitting && stayInTray() && !process.env.STITCH_CAPTURE) {
      e.preventDefault()
      mainWindow?.hide()
      ensureTray()
    }
  })

  mainWindow.once('ready-to-show', () => {
    // Dev: STITCH_HIDDEN=1 runs headless (e.g. as the PC for the phone app's web build).
    if (startedHidden && stayInTray()) return ensureTray()
    if (app.isPackaged || !process.env.STITCH_HIDDEN) mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // Frames inside the page (the ComfyUI page's ComfyUI, Strata's app, wallpapers) stay on what they were opened on: a link in them
  // that leads elsewhere opens in the browser instead.
  mainWindow.webContents.on('will-frame-navigate', (e) => {
    if (e.isMainFrame) return
    const url = e.url
    if (/^(stitch:|about:blank|data:|blob:)/.test(url) || isComfyOrigin(url) || isVoiceStudioOrigin(url) || isStrataOrigin(url) || isStudioAppOrigin(url)) return
    e.preventDefault()
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
  })

  // ComfyUI answers a request the browser marks cross-site with an empty 403 (its origin check refuses
  // `Sec-Fetch-Site: cross-site`), and the ComfyUI page's iframe is always cross-site to this window — the page showed
  // plain white. This window opening a ComfyUI Stitch knows is the user's own doing, so only that frame load is marked
  // same-origin; what the frame then loads is same-origin anyway, and nothing else is touched.
  const ownId = mainWindow.webContents.id
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1/*', 'http://localhost/*'] }, (d, cb) => {
    const h = d.requestHeaders
    if (d.resourceType === 'subFrame' && d.webContentsId === ownId && h['Sec-Fetch-Site'] === 'cross-site' && isComfyOrigin(d.url)) cb({ requestHeaders: { ...h, 'Sec-Fetch-Site': 'same-origin' } })
    else cb({})
  })
  // VoiceStudio's analytics are opt-in and Stitch runs its backend with them off; its page inside the Voice studio
  // never reaches them either.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://*.posthog.com/*'] }, (_d, cb) => cb({ cancel: true }))

  mainWindow.webContents.on('will-navigate', (e, url) => {
    const current = mainWindow?.webContents.getURL() ?? ''
    if (url !== current && /^https?:\/\//.test(url) && !url.startsWith(process.env.ELECTRON_RENDERER_URL ?? '\0')) {
      e.preventDefault()
      void shell.openExternal(url)
    }
  })

  // Dev-only: the renderer's console (incl. console.debug traces) on stdout (STITCH_CONSOLE=1).
  if (!app.isPackaged && process.env.STITCH_CONSOLE === '1') {
    mainWindow.webContents.on('console-message', (e) => console.log(`[renderer:${e.level}] ${e.message}`))
  }

  // Dev-only: walk a list of routes and save screenshots (STITCH_CAPTURE=<dir>).
  const captureDir = !app.isPackaged ? process.env.STITCH_CAPTURE : undefined
  if (captureDir) {
    mainWindow.webContents.once('did-finish-load', async () => {
      const win = mainWindow!
      const routes = (process.env.STITCH_ROUTES ?? '/').split(',')
      const delay = Number(process.env.STITCH_CAPTURE_DELAY ?? 2500)
      await new Promise((r) => setTimeout(r, 1500))
      if (process.env.STITCH_DEBUG_JS) console.log('[capture] eval:', await win.webContents.executeJavaScript(process.env.STITCH_DEBUG_JS))
      for (const [i, route] of routes.entries()) {
        // '.' keeps whatever page the debug script navigated to.
        if (route !== '.') await win.webContents.executeJavaScript(`location.hash = ${JSON.stringify('#' + route)}`)
        await new Promise((r) => setTimeout(r, delay))
        if (process.env.STITCH_DEBUG_JS && !process.env.STITCH_DEBUG_ONCE) console.log('[capture] eval after:', await win.webContents.executeJavaScript(process.env.STITCH_DEBUG_JS))
        const img = await win.webContents.capturePage()
        mkdirSync(captureDir, { recursive: true })
        writeFileSync(join(captureDir, `shot-${i}.png`), img.toPNG())
      }
      if (process.env.STITCH_CAPTURE_QUIT) app.quit()
    })
  }

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL + '#/')
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'), { hash: '/' })
  }
}

app.on('second-instance', () => showWindow())

/** Page crashes (out of memory, a GPU fault, a renderer bug) reload the window instead of leaving it blank — a few
 *  times; one that keeps crashing stays as it is so it can't loop. */
const crashes: number[] = []
app.on('render-process-gone', (_e, wc, d) => {
  log('error', 'crash', `a page went away: ${d.reason} (exit code ${d.exitCode}) — ${wc.getURL().slice(0, 120)}`)
  if (d.reason === 'clean-exit' || quitting || !mainWindow || mainWindow.isDestroyed() || wc !== mainWindow.webContents) return
  const now = Date.now()
  while (crashes.length && now - crashes[0] > 120_000) crashes.shift()
  crashes.push(now)
  if (crashes.length > 3) return log('error', 'crash', 'the window crashed 4 times in 2 minutes — not reloading again')
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload()
  }, 800)
})
app.on('child-process-gone', (_e, d) => {
  if (d.reason !== 'clean-exit') log('warn', 'crash', `${d.type}${d.name ? ` (${d.name})` : ''} process went away: ${d.reason} (exit code ${d.exitCode})`)
})

void app.whenReady().then(() => {
  if (!primary) return
  log('info', 'app', `Stitch ${app.getVersion()} starting (Electron ${process.versions.electron})`)
  startWatchdog()
  registerProtocolHandler()

  // Microphone for voice samples / dictation; everything else denied. Pages inside frames (the ComfyUI page runs
  // ComfyUI's extensions there) never get the microphone — only clipboard writes and full screen — except
  // VoiceStudio in the Voice studio, which records voice samples and dictation: the microphone only, no camera.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) => {
    const framed = details && 'isMainFrame' in details && details.isMainFrame === false
    const studio = framed && permission === 'media' && isVoiceStudioOrigin(details.requestingUrl ?? '') && !('mediaTypes' in details && (details.mediaTypes ?? []).includes('video'))
    cb((permission === 'media' && !framed) || studio || permission === 'clipboard-sanitized-write' || permission === 'fullscreen')
  })

  const settings = getSettings()
  seedConnectors()
  restoreWallpaperRoot(settings.theme.background)
  // The window first: its renderer starts up while the services below register (all in this same tick, so no call
  // from it can arrive before its handler).
  createWindow()
  handle('app:log', (level, area, message) => log(level === 'error' || level === 'warn' ? level : 'info', String(area).slice(0, 40), String(message).slice(0, 6000)))
  handle('app:openLogs', () => shell.openPath(logDir()).then(() => undefined))
  handle('app:logTail', (lines, filter) => logTail(lines, filter))
  handle('app:busy', (busy) => {
    rendererBusy = !!busy
    applyThrottle()
  })

  handle('settings:get', () => getSettings())
  handle('settings:update', (patch) => updateSettings(patch))
  handle('db:list', (col) => db(col).list())
  handle('db:since', (col, epoch, version) => ({ epoch: EPOCH, ...db(col).since(epoch === EPOCH ? version : -1) }))
  handle('db:get', (col, id) => db(col).get(id))
  handle('db:put', (col, doc) => db(col).put(doc as never))
  handle('db:patch', (col, id, patch) => db(col).patch(id, patch as never))
  handle('chats:messages', (chatId, change) => {
    const c = db('chats').get(chatId)
    if (!c) return
    const gone = new Set(change.remove ?? [])
    const ups = new Map((change.upsert ?? []).filter((m) => m && typeof m.id === 'string' && !gone.has(m.id)).map((m) => [m.id, m]))
    const messages = c.messages.filter((m) => !gone.has(m.id)).map((m) => {
      const u = ups.get(m.id)
      if (!u) return m
      ups.delete(m.id)
      return u
    })
    // New ones go in time order (after the last message made no later than they were).
    for (const m of ups.values()) {
      let at = messages.length
      while (at > 0 && (messages[at - 1].createdAt ?? 0) > (m.createdAt ?? 0)) at--
      messages.splice(at, 0, m)
    }
    db('chats').put({ ...c, messages, ...(change.title && !c.messages.length ? { title: change.title } : {}), updatedAt: Date.now() })
  })
  registerLeases()
  registerTrash()
  registerKeys()
  // The profile as a character (in every character picker), in step with Settings → Profile.
  registerProfileCharacter()
  handle('db:delete', (col, id, opts) => {
    // A deleted chat's harness turn stops with it (whoever deleted it: the PC, a phone, a skill).
    if (col === 'chats') cancelTurn(id)
    // A deleted character's / Character Studio workflow's renders stop too (nothing would keep what they make).
    if (col === 'characters') void cancelWhere({ type: 'character', id })
    if (col === 'flows') void cancelWhere({ type: 'flow', id })
    if (col === 'longScenes') void cancelWhere({ type: 'scene', id })
    if (col === 'canvases') void cancelWhere({ type: 'canvas', id })
    // Into the Trash when it's something people keep (an adventure takes its memory bank along); else gone.
    if (!trashDoc(col, id, opts ?? {})) db(col).delete(id)
  })
  // Memory banks whose story is gone (deleted while Stitch was closed, or for good) — not those waiting in the Trash.
  setTimeout(() => {
    const ids = new Set(db('adventures').list().map((a) => a.id))
    for (const m of db('storyMemory').list()) if (!ids.has(m.id) && !inTrash('adventures', m.id)) db('storyMemory').delete(m.id)
    // Chats that never got a message (a voice call that ended with nothing said, a new session never used) stop
    // piling up in Recents once they're half a day old.
    const stale = Date.now() - 12 * 3600_000
    for (const c of db('chats').list()) if (!c.messages?.length && !c.agent?.run && (c.updatedAt ?? c.createdAt ?? 0) < stale) db('chats').delete(c.id)
  }, 90_000)

  // Dev: STITCH_BOOT_TRACE=1 prints how long each service took to register.
  const trace = !app.isPackaged && process.env.STITCH_BOOT_TRACE === '1'
  const step = (name: string, fn: () => void): void => {
    const t = performance.now()
    // One service that can't start must not take the rest down with it: a throw here used to end the whole start-up,
    // and every service registered after it answered "No handler registered" in the window.
    try {
      fn()
    } catch (err) {
      console.error(`[boot] ${name} failed — Stitch goes on without it`, err)
    }
    if (trace) console.log(`[boot] ${name} ${(performance.now() - t).toFixed(1)} ms`)
  }
  if (trace) {
    // …and when the main thread was blocked (> 80 ms) in the first 15 s (STITCH_TRACE_SECONDS for longer).
    const t0 = performance.now()
    let last = t0
    const lag = setInterval(() => {
      const now = performance.now()
      if (now - last > 130) console.log(`[boot] main blocked ~${(now - last - 50).toFixed(0)} ms at +${(last - t0).toFixed(0)} ms`)
      last = now
      if (now - t0 > Number(process.env.STITCH_TRACE_SECONDS ?? 15) * 1000) clearInterval(lag)
    }, 50)
  }
  step('registerSystem', () => registerSystem())
  step('registerBackdrop', () => registerBackdrop())
  onSettingsChanged((s) => applyBackdrop(mainWindow, s.theme.background))
  step('registerAssets', () => registerAssets())
  step('registerConnectors', () => registerConnectors())
  step('registerLlm', () => registerLlm())
  // LM Studio frees idle models Stitch loaded when the GPUs have no room for the next one…
  setLmStudioGpuProbe(gpuStats)
  // …and when Stitch's llama.cpp engine is about to load onto this PC's GPUs (not when it runs on linked PCs only).
  setLlamaBeforeLoad(async (model) => {
    const devices = getSettings().llama.devices ?? []
    if (devices.length && !devices.some((d) => d.startsWith('local:'))) return
    const lms = db('connectors')
      .list()
      .filter((c): c is LlmConnector => c.category === 'llm' && c.kind === 'lmstudio' && c.enabled)
    if (lms.length) await releaseIdleLmStudio(lms, getSecret, model.need)
    // Strata fills its GPUs: while it's idle it lets go (it loads again around llama.cpp on its next request).
    await strataGiveWay('llama.cpp loading a model', devices.filter((d) => d.startsWith('local:')).map((d) => Number(d.slice(6))))
    // Idle picture caches and the idle voice engine, when no GPU has the room otherwise.
    const off = new Set(getSettings().llama.off ?? [])
    const freed = await makeRoomForText(model.need, (key) => !off.has(key))
    if (freed.length) console.log(`[llama] let go of ${freed.join(', ')} to make room for a text model`)
  })
  setLmStudioOtherRoom((why) => strataGiveWay(why))
  // Renders on this PC: Strata gives way while idle (or once its reply is done); for a clip, Stitch's own idle models on
  // that GPU let go too (the text engine, the voice engine, other ComfyUIs' caches) — clip models want the whole card.
  setBeforeRender(async (inst, note, video) => {
    const dev = inst.connector.managed?.cudaDevice
    await strataGiveWay(`a render on ${inst.connector.name}`, dev !== undefined ? [dev] : undefined, undefined, note)
    if (video && dev !== undefined) {
      const freed = await makeRoomForRender([dev], inst.connector.id, note)
      if (freed.length) console.log(`[comfy] let go of ${freed.join(', ')} for a clip on ${inst.connector.name}`)
    }
    // A Radeon that shares the PC's memory: its ComfyUI takes the card's own memory up front, so the models stay there.
    await holdCard(inst.connector, note)
  })
  step('registerComfy', () => registerComfy())
  step('registerVoice', () => registerVoice())
  step('registerVoiceStudio', () => registerVoiceStudio())
  step('registerWallpaper', () => registerWallpaper())
  step('registerSkills', () => registerSkills())
  step('registerScripts', () => registerScripts())
  step('registerEditor', () => registerEditor())
  step('registerScenes', () => registerScenes())
  step('registerInfiniteCanvas', () => registerInfiniteCanvas())
  step('registerExtend', () => registerExtend())
  step('registerOcr', () => registerOcr())
  step('registerCraft', () => registerCraft())
  step('registerModels', () => registerModels())
  step('registerBackups', () => registerBackups())
  step('registerExtensions', () => registerExtensions())
  step('registerCanvas', () => registerCanvas())
  step('registerGgufHub', () => registerGgufHub())
  step('registerUpdater', () => registerUpdater())
  step('registerWeb', () => registerWeb())
  // Before the remote server decides whether to run: devices lending their hardware need it too.
  step('registerPool', () => registerPool())
  step('registerRemote', () => registerRemote())
  step('registerCluster', () => registerCluster())
  step('registerFirewall', () => registerFirewall())
  step('registerLlama', () => registerLlama())
  step('registerStrata', () => registerStrata())
  step('registerStudioApps', () => registerStudioApps())
  step('registerGpuMemory', () => registerGpuMemory())
  step('registerServe', () => registerServe())
  step('registerFlows', () => registerFlows())
  step('registerMusic', () => registerMusic())
  step('registerWebRadio', () => registerWebRadio())
  step('registerChub', () => registerChub())
  step('registerAgents', () => registerAgents())
  step('registerMind', () => registerMind())

  autoLaunchComfy()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  quitting = true
  // Closing always ends: a shutdown step that hangs (or a held-up main thread) is cut off after 10 s.
  armQuitDeadline()
  tray?.destroy()
  tray = null
  flushAll()
  shutdownComfy()
  shutdownOcr()
  shutdownVoice()
  shutdownServe()
  shutdownVoiceStudio()
  shutdownWeb()
  shutdownLlama()
  shutdownPool()
  shutdownStrata()
  shutdownStudioApps()
  shutdownCodex()
  shutdownCluster()
  shutdownMusic()
  shutdownCraft()
  shutdownAgents()
  shutdownMind()
  void shutdownRemote()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
