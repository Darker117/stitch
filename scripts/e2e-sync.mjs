// Content sync between two linked PCs, end to end on one PC: two throwaway Stitch profiles — a main and a node, each
// with its own library — linked with the real pairing code, then synced through the app itself (merge), and changes
// checked both ways: a new document, an edit, a delete (into the other PC's Trash), a library file, the GPU layout.
//
//   node scripts/e2e-sync.mjs [--skip-build] [--keep]
//
// No GPU, no models, none of the user's data: both profiles live in a temp folder; discovery is off (the main finds
// the node by address).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'


const require = createRequire(import.meta.url)
const WebSocket = require('ws')
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const BUILD = join(root, 'node_modules', '.cache', 'stitch-e2e', 'build')
const has = (f) => process.argv.includes(f)
const work = mkdtempSync(join(tmpdir(), 'stitch-e2e-sync-'))
const slash = (p) => p.replace(/\\/g, '/')
const children = []
const log = (s) => console.log(s)
let failed = 0
const check = (ok, what, extra) => {
  if (ok) log(`  ok  ${what}`)
  else {
    failed++
    log(`  FAIL  ${what}${extra !== undefined ? ` — ${JSON.stringify(extra).slice(0, 400)}` : ''}`)
  }
}

const freePort = () =>
  new Promise((r) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => r(p))
    })
  })

function profileFor(name, settings) {
  const dir = join(work, name)
  mkdirSync(join(dir, 'profile', 'data'), { recursive: true })
  mkdirSync(join(dir, 'library'), { recursive: true })
  writeFileSync(
    join(dir, 'profile', 'data', 'settings.json'),
    JSON.stringify({
      libraryDir: slash(join(dir, 'library')),
      onboardingDone: true,
      gpu: { enabled: [], managed: false },
      studioApps: { autoUpdate: false },
      agents: { dsh: { enabled: false, autoStart: false }, resume: false },
      web: { enabled: false },
      ...settings
    })
  )
  const now = Date.now()
  const off = (id, extra) => ({ id, name: id, ...extra, enabled: false, createdAt: now })
  writeFileSync(
    join(dir, 'profile', 'data', 'connectors.json'),
    JSON.stringify({
      'comfy-local': off('comfy-local', { category: 'comfy', url: 'http://127.0.0.1:8188', roles: [] }),
      lmstudio: off('lmstudio', { category: 'llm', kind: 'lmstudio', baseUrl: 'http://127.0.0.1:1234/v1', hasKey: false }),
      ollama: off('ollama', { category: 'llm', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false }),
      strata: off('strata', { category: 'llm', kind: 'strata', baseUrl: 'http://127.0.0.1:8080/v1', hasKey: false }),
      'voice-local': off('voice-local', { category: 'voice', kind: 'local-qwen', baseUrl: 'http://127.0.0.1:7862', hasKey: false }),
      'voice-kokoro': off('voice-kokoro', { category: 'voice', kind: 'local-kokoro', hasKey: false }),
      'voice-pocket': off('voice-pocket', { category: 'voice', kind: 'local-pocket', hasKey: false }),
      llamacpp: off('llamacpp', { category: 'llm', kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8480/v1', hasKey: true, models: [] })
    })
  )
  return dir
}

async function launch(name, dir, extraEnv) {
  const cdpPort = await freePort()
  const env = {
    ...process.env,
    STITCH_USERDATA: slash(join(dir, 'profile')),
    STITCH_DISCOVERY_OFF: '1',
    STITCH_STRATA_NO_DEFAULT_PORT: '1',
    STITCH_NO_NOTIFY: '1',
    STITCH_NO_WATCHDOG: '1',
    STITCH_LLAMA_NO_INSTALL: '1',
    STITCH_COMFY_ENGINE: slash(join(dir, 'comfy-engine')),
    STITCH_COMFY_BASE_PORT: String(18290 + Math.floor(Math.random() * 400)),
    STITCH_STUDIO_APPS: slash(join(dir, 'studio-apps')),
    STITCH_HARU_DIR: slash(join(dir, 'haru')),
    STITCH_OCR_DIR: slash(join(dir, 'ocr')),
    ...extraEnv
  }
  delete env.ELECTRON_RUN_AS_NODE
  const app = spawn(require('electron'), [join(BUILD, 'main', 'index.js'), `--remote-debugging-port=${cdpPort}`, '--disable-features=CalculateNativeWinOcclusion'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  children.push(app)
  let out = ''
  app.stdout.on('data', (d) => (out = (out + d).slice(-60000)))
  app.stderr.on('data', (d) => (out = (out + d).slice(-60000)))
  let target
  for (let i = 0; i < 160 && !target; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()
      target = list.find((t) => t.type === 'page' && !/devtools/.test(t.url))
    } catch {}
  }
  if (!target) throw new Error(`${name}: the window never came up: ${out.slice(-800)}`)
  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false })
  await new Promise((r, j) => (ws.on('open', r), ws.on('error', j)))
  let id = 0
  const pending = new Map()
  ws.on('message', (data) => {
    const m = JSON.parse(data)
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m)
      pending.delete(m.id)
    }
  })
  const call = (method, params = {}) =>
    new Promise((res) => {
      const my = ++id
      pending.set(my, res)
      ws.send(JSON.stringify({ id: my, method, params }))
    })
  await call('Runtime.enable')
  const run = async (expr, timeout = 120_000) => {
    const r = await call('Runtime.evaluate', { expression: `(async () => { const I = (...a) => window.stitch.invoke(...a); ${expr} })()`, awaitPromise: true, returnByValue: true, timeout })
    if (r.result?.exceptionDetails) throw new Error(`${name}: ${r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails).slice(0, 400)}`)
    return r.result?.result?.value
  }
  const until = async (expr, what, ms = 90_000) => {
    const end = Date.now() + ms
    let last
    while (Date.now() < end) {
      last = await run(expr).catch((e) => ({ error: String(e) }))
      if (last && !last.error && last !== false) return last
      await new Promise((r) => setTimeout(r, 500))
    }
    throw new Error(`${name}: ${what} — gave up; last: ${JSON.stringify(last).slice(0, 400)}`)
  }
  await until(`return !!window.stitch && document.readyState === 'complete'`, 'the window', 90_000)
  return { name, dir, run, until, out: () => out, logFile: join(dir, 'profile', 'logs', 'main.log') }
}

// A tiny PNG (1×1, red).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')

async function main() {
  if (!has('--skip-build') || !existsSync(join(BUILD, 'main', 'index.js'))) {
    log('building a development snapshot…')
    const b = spawnSync(process.execPath, [join(root, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build', '--mode', 'development', '--outDir', BUILD], { cwd: root, env: { ...process.env, NODE_ENV: 'development' }, encoding: 'utf8', timeout: 600_000 })
    if (b.status !== 0) throw new Error(`build failed: ${(b.stderr || b.stdout || '').slice(-800)}`)
  }
  const nodePort = await freePort()
  const mainDir = profileFor('main', { remote: { enabled: false, port: await freePort() }, cluster: { role: 'main', name: 'Main PC' } })
  const nodeDir = profileFor('node', { remote: { enabled: false, port: nodePort }, cluster: { role: 'node', name: 'Node PC' } })
  log(`profiles in ${work}`)

  const [M, N] = await Promise.all([launch('main', mainDir), launch('node', nodeDir)])
  log('both windows are up')

  // ─── Content on each side before they ever meet ─────────────────────────────
  const now = Date.now()
  await M.run(`
    await I('db:put', 'characters', { id: 'char-alice', name: 'Alice', description: 'from the main', createdAt: ${now}, updatedAt: ${now} })
    await I('db:put', 'scenarios', { id: 'scn-main', title: 'Main story', createdAt: ${now}, updatedAt: ${now} })
    await I('db:put', 'characters', { id: 'char-both', name: 'Both (main edit)', createdAt: ${now}, updatedAt: ${now + 5000} })
    return true`)
  const pic = await M.run(`const a = await I('assets:saveBytes', new Uint8Array(${JSON.stringify([...PNG])}), 'image', 'png', { name: 'red dot' }); return { id: a.id, path: a.path, thumb: a.thumbPath ?? null }`)
  check(!!pic?.id && existsSync(pic.path), 'a picture saved into the main’s library', pic)
  await N.run(`
    await I('db:put', 'characters', { id: 'char-bob', name: 'Bob', description: 'from the node', createdAt: ${now}, updatedAt: ${now} })
    await I('db:put', 'characters', { id: 'char-both', name: 'Both (node edit)', createdAt: ${now}, updatedAt: ${now} })
    return true`)

  // ─── Link ──────────────────────────────────────────────────────────────────
  log('\nlinking')
  const pc = await M.run(`return await I('cluster:probe', '127.0.0.1:${nodePort}')`)
  check(pc?.name === 'Node PC', 'the main finds the node by address', pc)
  await M.run(`await I('cluster:requestLink', ${JSON.stringify(pc.id)}); return true`)
  const code = await N.until(`const s = await I('cluster:status'); return s.node.linkWindow?.code ?? false`, 'the node’s link code', 20_000)
  const linked = await M.run(`return await I('cluster:link', ${JSON.stringify(pc.id)}, ${JSON.stringify(code)})`)
  check(linked?.id === pc.id, 'linked with the code the node shows', linked)
  await M.until(`const s = await I('cluster:status'); return s.nodes.find((n) => n.id === ${JSON.stringify(pc.id)})?.state === 'online'`, 'the link online', 30_000)

  // ─── First sync: merge ─────────────────────────────────────────────────────
  log('\nfirst sync (merge)')
  const preview = await M.run(`return await I('cluster:syncPreview', ${JSON.stringify(pc.id)})`)
  check(preview?.local?.characters === 3 && preview?.remote?.characters === 3 && preview?.differ >= 1 && preview?.local?.media === 1, 'the preview counts both PCs’ characters (each with its profile character), the picture and what differs', preview)
  const started = await M.run(`return await I('cluster:syncStart', ${JSON.stringify(pc.id)}, 'merge')`)
  check(started?.on === true, 'sync on', started)
  await M.until(`const v = (await I('cluster:sync')).find((x) => x.peerId === ${JSON.stringify(pc.id)}); return v && v.phase === 'idle' && !v.filesPending ? v : false`, 'the first sync done', 120_000).then(
    (v) => check(true, `first sync done (${v.docsSent} sent, ${v.docsGot} received, ${v.filesSent} files sent)`),
    (e) => check(false, 'first sync done', String(e))
  )
  const nodeChars = await N.run(`return (await I('db:list', 'characters')).map((c) => c.id + ':' + c.name).sort()`)
  check(nodeChars.includes('char-alice:Alice'), 'the main’s character is on the node', nodeChars)
  check(nodeChars.includes('char-both:Both (main edit)'), 'the newer of two differing copies won on the node', nodeChars)
  const mainChars = await M.run(`return (await I('db:list', 'characters')).map((c) => c.id + ':' + c.name).sort()`)
  check(mainChars.includes('char-bob:Bob'), 'the node’s character is on the main', mainChars)
  const nodeTrash = await N.run(`return (await I('db:list', 'trash')).map((t) => t.title ?? t.name ?? t.id)`)
  check(JSON.stringify(nodeTrash).includes('Both (node edit)'), 'the losing copy is kept in the node’s Trash', nodeTrash)
  const mainTrash = await M.run(`return (await I('db:list', 'trash')).map((t) => t.title)`)
  check(!mainTrash.some((t) => /older copy/.test(t)), 'no needless older copies (built-in agents, the profile character)', mainTrash)
  const nodePic = await N.run(`const a = await I('db:get', 'assets', ${JSON.stringify(pic.id)}); return a ? { path: a.path, thumb: a.thumbPath ?? null } : null`)
  check(!!nodePic && nodePic.path.replace(/\\/g, '/').startsWith(slash(join(nodeDir, 'library'))) && existsSync(nodePic.path), 'the picture’s file is in the node’s own library', nodePic)
  if (nodePic && existsSync(nodePic.path)) check(readFileSync(nodePic.path).equals(PNG), 'the same bytes')
  if (pic.thumb && nodePic) check(!!nodePic.thumb && existsSync(nodePic.thumb), 'its thumbnail came too', nodePic)
  const scn = await N.run(`return await I('db:get', 'scenarios', 'scn-main')`)
  check(scn?.title === 'Main story', 'the main’s story is on the node', scn)

  // ─── Live changes, both ways ────────────────────────────────────────────────
  log('\nchanges after the first sync')
  await N.run(`const c = await I('db:get', 'characters', 'char-alice'); await I('db:put', 'characters', { ...c, description: 'edited on the node', updatedAt: Date.now() }); return true`)
  await M.until(`return (await I('db:get', 'characters', 'char-alice'))?.description === 'edited on the node'`, 'an edit on the node reaching the main', 60_000).then(
    () => check(true, 'an edit on the node reaches the main'),
    (e) => check(false, 'an edit on the node reaches the main', String(e))
  )
  await M.run(`await I('db:put', 'characters', { id: 'char-carol', name: 'Carol', createdAt: Date.now(), updatedAt: Date.now() }); return true`)
  await N.until(`return !!(await I('db:get', 'characters', 'char-carol'))`, 'a new character on the main reaching the node', 60_000).then(
    () => check(true, 'a new character on the main reaches the node'),
    (e) => check(false, 'a new character on the main reaches the node', String(e))
  )
  await M.run(`await I('db:delete', 'characters', 'char-bob'); return true`)
  await N.until(`return !(await I('db:get', 'characters', 'char-bob'))`, 'a delete on the main reaching the node', 60_000).then(
    () => check(true, 'a delete on the main reaches the node'),
    (e) => check(false, 'a delete on the main reaches the node', String(e))
  )
  const bobInTrash = await N.run(`return JSON.stringify(await I('db:list', 'trash')).includes('char-bob')`)
  check(bobInTrash, 'and it’s in the node’s Trash, not gone')

  // ─── GPU layout ─────────────────────────────────────────────────────────────
  const managed = await N.run(`return (await I('settings:get')).cluster?.managedBy ?? null`)
  check(managed?.name === 'Main PC', 'the node knows the main sets its GPU layout', managed)

  // ─── Turning it off on the node ────────────────────────────────────────────
  const mains = await N.run(`return (await I('cluster:status')).node.mains.map((m) => m.id)`)
  await N.run(`await I('cluster:syncStop', ${JSON.stringify(mains[0])}); return true`)
  await M.run(`await I('db:put', 'characters', { id: 'char-dave', name: 'Dave', createdAt: Date.now(), updatedAt: Date.now() }); await I('cluster:syncNow', ${JSON.stringify(pc.id)}).catch(() => {}); return true`)
  await new Promise((r) => setTimeout(r, 6000))
  const dave = await N.run(`return !!(await I('db:get', 'characters', 'char-dave'))`)
  check(!dave, 'a node that turned sync off gets nothing more')
  const view = await M.run(`return (await I('cluster:sync')).find((x) => x.peerId === ${JSON.stringify(pc.id)})`)
  check(view?.phase === 'error' || /turned|off|refus/i.test(JSON.stringify(view)), 'the main says the node turned it off', view)
  await N.run(`await I('cluster:syncAllow', ${JSON.stringify(mains[0])}); return true`)
  await N.until(`return !!(await I('db:get', 'characters', 'char-dave'))`, 'sync again once the node allows it', 90_000).then(
    () => check(true, 'allowed again, it catches up'),
    (e) => check(false, 'allowed again, it catches up', String(e))
  )

  for (const p of [M, N]) {
    const errs = existsSync(p.logFile) ? readFileSync(p.logFile, 'utf8').split('\n').filter((l) => /sync/i.test(l) && /error|fail|warn/i.test(l)) : []
    if (errs.length) log(`\n${p.name}'s log, sync lines:\n${errs.slice(-15).join('\n')}`)
  }
}

main()
  .catch((e) => {
    failed++
    log(`\nFAILED: ${e?.stack ?? e}`)
  })
  .finally(() => {
    for (const c of children) {
      try {
        spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' })
      } catch {}
    }
    log(failed ? `\n${failed} failed` : '\nall passed')
    if (!has('--keep')) setTimeout(() => rmSync(work, { recursive: true, force: true }), 1500)
    else log(`kept ${work}`)
    setTimeout(() => process.exit(failed ? 1 : 0), 2500)
  })
