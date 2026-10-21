// What the phone app costs while nobody touches it: per page, how often it repaints (and how much of the screen), and
// the script / style / layout time it spends — rendered offscreen at the phone's size and 120 Hz with the desktop
// repo's Electron. Heat on a phone is mostly this: frames drawn at rest (each re-blurring the glass above whatever
// moved) and work done for events nobody sees.
//
//   node scripts/idle-cost.mjs --routes "/,/stories,/chat" [--seconds 8] [--settle 3000] [--size 412x915] [--json out.json]
//
// Page: env SHOT_URL (default http://127.0.0.1:5174/). `--setup "<expr>"` runs once after load (e.g. pairing / seeding).
const { app, BrowserWindow } = require('electron')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i >= 0 && process.argv[i + 1] !== undefined) return process.argv[i + 1]
  const env = process.env[`IDLE_${name.toUpperCase()}`]
  return env !== undefined ? env : fallback
}

const url = process.env.SHOT_URL ?? 'http://127.0.0.1:5174/'
const routes = arg('routes', '/').split(',')
const seconds = Number(arg('seconds', '8'))
const settle = Number(arg('settle', '3000'))
const [w, h] = arg('size', '412x915').split('x').map(Number)
const setup = arg('setup', '')
const jsonOut = arg('json', '')
const fps = Number(arg('fps', '120'))

app.setPath('userData', process.env.SHOT_PROFILE ?? join(require('node:os').tmpdir(), `stitch-idle-${process.pid}`))

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: w,
    height: h,
    show: false,
    useContentSize: true,
    backgroundColor: '#07060b',
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true }
  })
  win.setContentSize(w, h)
  win.webContents.setFrameRate(fps)
  win.webContents.setUserAgent('Mozilla/5.0 (Linux; Android 16; Pixel 8a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36')
  win.webContents.on('console-message', (e, level, message) => {
    const lv = typeof level === 'number' ? level : ({ debug: 0, info: 1, warning: 2, error: 3 }[e.level] ?? 1)
    if (lv >= 3 || process.env.SHOT_CONSOLE) console.log(`[page:${lv}] ${message ?? e.message}`)
  })
  let paints = 0
  let area = 0
  win.webContents.on('paint', (_e, dirty) => {
    paints++
    area += (dirty.width * dirty.height) / (w * h)
  })
  // Not waiting for `load`: a font or a picture that never answers would hold it forever.
  const ready = new Promise((r) => win.webContents.once('dom-ready', r))
  win.loadURL(url).catch(() => {})
  await Promise.race([ready, new Promise((r) => setTimeout(r, 60_000))])
  console.log('[idle] page ready')
  // An offscreen window counts as hidden, and a hidden Stitch rests everything: make it look on screen, as a phone in
  // someone's hand is.
  const visible = `Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.hasFocus = () => true; document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); 'visible'`
  console.log('[idle]', await win.webContents.executeJavaScript(visible).catch((e) => String(e)))
  await new Promise((r) => setTimeout(r, 6000))
  // DevTools' Performance domain once there's a page (asked before, it waits for a renderer that isn't there yet).
  const dbg = win.webContents.debugger
  dbg.attach('1.3')
  await dbg.sendCommand('Performance.enable', { timeDomain: 'timeTicks' })
  const metrics = async () => Object.fromEntries((await dbg.sendCommand('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
  if (setup) console.log('[setup]', JSON.stringify(await win.webContents.executeJavaScript(setup).catch((e) => String(e))))
  const rows = []
  for (const route of routes) {
    if (route !== '.') await win.webContents.executeJavaScript(`location.hash = ${JSON.stringify('#' + route)}`)
    await new Promise((r) => setTimeout(r, settle))
    const a = await metrics()
    paints = 0
    area = 0
    await new Promise((r) => setTimeout(r, seconds * 1000))
    const b = await metrics()
    const per = (k) => ((b[k] - a[k]) * 1000) / seconds
    const row = {
      route,
      paintsPerSec: +(paints / seconds).toFixed(1),
      screensPerSec: +(area / seconds).toFixed(2),
      scriptMsPerSec: +per('ScriptDuration').toFixed(1),
      styleMsPerSec: +per('RecalcStyleDuration').toFixed(1),
      layoutMsPerSec: +per('LayoutDuration').toFixed(1),
      taskMsPerSec: +per('TaskDuration').toFixed(1),
      nodes: b.Nodes,
      heapMb: +(b.JSHeapUsedSize / 2 ** 20).toFixed(0)
    }
    rows.push(row)
    console.log(`${route.padEnd(28)} paints ${String(row.paintsPerSec).padStart(6)}/s  screens ${String(row.screensPerSec).padStart(6)}/s  script ${String(row.scriptMsPerSec).padStart(6)} ms/s  style ${String(row.styleMsPerSec).padStart(5)}  layout ${String(row.layoutMsPerSec).padStart(5)}  task ${String(row.taskMsPerSec).padStart(6)}  heap ${row.heapMb} MB`)
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 1))
  app.quit()
})
