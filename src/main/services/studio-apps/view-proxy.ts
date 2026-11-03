// What Studio → Apps' frame really loads: a loopback proxy Stitch runs in front of each app (its own server, or the
// ComfyUI that serves its page), so the app looks like part of Stitch. Every request goes through to the app as it
// came (Host / Origin rewritten to the app's and Sec-Fetch-Site same-origin, so ComfyUI's checks pass — it refuses
// cross-site loads with an empty 403; nothing compressed on loopback);
// WebSockets are piped both ways. HTML pages get Stitch's theme for that app — the renderer builds it from the live
// tokens (`features/studio/apps/theme.ts`) and sends it here (`studioApps:theme`) — inline at the end of <head>, and
// `/__stitch/bridge.js`, which keeps that style last, takes theme updates and Stitch's idle state by postMessage from
// Stitch's window only, holds the app on its dark theme, and dresses the page in Stitch's kit (`skin.js`). The headers that forbid framing (X-Frame-Options,
// CSP frame-ancestors) go; nothing else is changed.
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { StudioAppId } from '@shared/studio-apps'
import { APP_ACCENTS, hexHue, restyleCss, restyleHtml, svgAccentCss, type RestyleOpts } from './restyle'

const themes = new Map<StudioAppId, string>()
export function setAppTheme(id: StudioAppId, css: string): void {
  themes.set(id, String(css).slice(0, 2_000_000))
}

interface View {
  server: Server
  port: number
  target: URL
}
const views = new Map<StudioAppId, View>()

export const viewPort = (id: StudioAppId): number | undefined => views.get(id)?.port
export const viewPorts = (): number[] => [...views.values()].map((v) => v.port)

/** Light / dark attributes some apps switch on (Open Source Canvas: data-theme; OpenKatana: classes). */
const DARK: Partial<Record<StudioAppId, string>> = {
  oscanvas: `var r=d.documentElement;if(r.getAttribute('data-theme')!=='dark')r.setAttribute('data-theme','dark');`,
  openkatana: `var r=d.documentElement;if(!r.classList.contains('dark'))r.classList.add('dark');if(r.classList.contains('light'))r.classList.remove('light');`
}

/** Stitch's kit on the page (skin.js: every element tagged for what it is, theme.ts dresses the tags). */
const SKIN = Object.values(import.meta.glob('./skin.js', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)[0] ?? ''

/** What the skin can't read from the page: an app's buttons that are its main action in a colour that isn't vivid. */
const HINTS: Partial<Record<StudioAppId, [string, string][]>> = {
  // OpenKatana's main actions are dark on light in its own look
  openkatana: [['button.dark', 'primary']]
}

function bridge(id: StudioAppId): string {
  return `(function(){
  var d=document, KEEP=${DARK[id] ? 'true' : 'false'};
  function dark(){try{${DARK[id] ?? ''}}catch(e){}}
  function style(){var s=d.getElementById('stitch-theme');if(!s){s=d.createElement('style');s.id='stitch-theme';(d.head||d.documentElement).appendChild(s)}return s}
  function last(){var s=d.getElementById('stitch-theme');if(s&&d.head&&d.head.lastElementChild!==s)d.head.appendChild(s)}
  dark();
  new MutationObserver(last).observe(d.head||d.documentElement,{childList:true});
  if(KEEP)new MutationObserver(dark).observe(d.documentElement,{attributes:true,attributeFilter:['data-theme','class']});
  addEventListener('message',function(e){
    if(e.source!==parent)return;var m=e.data||{};
    if(m.type==='stitch:theme'&&typeof m.css==='string'){style().textContent=m.css;last()}
    if(m.type==='stitch:idle'){d.documentElement.classList.toggle('stitch-idle',!!m.idle);rest(!!m.idle)}
  });
  // While Stitch is idle only endless loops rest (an app's spinners, drifting light) — never an entrance animation:
  // Backlot fades its panels in, and pausing every animation left them invisible at their first frame.
  var held=[];
  function rest(on){
    if(on){if(!d.getAnimations)return;held=d.getAnimations().filter(function(a){try{return a.playState==='running'&&a.effect.getComputedTiming().iterations===Infinity}catch(e){return false}});held.forEach(function(a){try{a.pause()}catch(e){}})}
    else{held.forEach(function(a){try{a.play()}catch(e){}});held=[]}
  }
  // the frame shows once the page wears Stitch's kit (skin.js says when its first look is done), or after 1.5 s
  var ready=false;
  window.__stReady=function(){if(ready)return;ready=true;try{parent.postMessage({type:'stitch:app-ready',app:${JSON.stringify(id)}},'*')}catch(e){}};
  setTimeout(window.__stReady,1500);
  window.__stSkin={hints:${JSON.stringify(HINTS[id] ?? [])}};
})();
${SKIN}`
}

const DROP_RES = new Set(['x-frame-options', 'content-length', 'content-encoding', 'transfer-encoding'])

const restyleOpts = new Map<StudioAppId, RestyleOpts>()
const optsFor = (id: StudioAppId): RestyleOpts => {
  let o = restyleOpts.get(id)
  if (!o) restyleOpts.set(id, (o = { accents: (APP_ACCENTS[id] ?? []).map(hexHue) }))
  return o
}

function forward(id: StudioAppId, v: View, req: IncomingMessage, res: ServerResponse): void {
  const url = req.url ?? '/'
  if (url.startsWith('/__stitch/bridge.js')) {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
    return void res.end(bridge(id))
  }
  if (url.startsWith('/__stitch/theme.css')) {
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' })
    return void res.end(themes.get(id) ?? '')
  }
  const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: v.target.host, 'accept-encoding': 'identity' }
  if (headers.origin) headers.origin = v.target.origin
  // the frame is always cross-site to Stitch's window: through this proxy it's the app's own site. ComfyUI (Paint a
  // Plate's and ComfyArt's pages) answers a load marked cross-site with an empty 403 — the frame stayed blank.
  if (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'none') headers['sec-fetch-site'] = 'same-origin'
  if (typeof headers.referer === 'string') headers.referer = headers.referer.replace(/^http:\/\/[^/]+/, v.target.origin)
  const up = httpRequest({ host: v.target.hostname, port: v.target.port, method: req.method, path: url, headers }, (r) => {
    const out: Record<string, string | string[]> = {}
    for (const [k, val] of Object.entries(r.headers)) {
      if (val === undefined || DROP_RES.has(k)) continue
      if (k === 'content-security-policy') {
        const kept = (Array.isArray(val) ? val : [val]).map((x) => x.split(';').filter((p) => !/^\s*frame-ancestors\b/i.test(p)).join(';')).filter((x) => x.trim())
        if (kept.length) out[k] = kept
        continue
      }
      if (k === 'location' && typeof val === 'string') out[k] = val.replace(v.target.origin, `http://127.0.0.1:${v.port}`)
      else out[k] = val
    }
    const type = String(r.headers['content-type'] ?? '')
    const html = /text\/html/i.test(type) && req.method !== 'HEAD'
    const css = /text\/css/i.test(type) && req.method !== 'HEAD'
    if (css) {
      // its stylesheets in Stitch's colours and type (`restyle.ts`)
      const chunks: Buffer[] = []
      r.on('data', (c: Buffer) => chunks.push(c))
      r.on('end', () => {
        const buf = Buffer.from(restyleCss(Buffer.concat(chunks).toString('utf8'), optsFor(id)), 'utf8')
        out['content-length'] = String(buf.length)
        res.writeHead(r.statusCode ?? 200, out)
        res.end(buf)
      })
      r.on('error', () => res.destroy())
      return
    }
    if (!html) {
      if (r.headers['content-length']) out['content-length'] = r.headers['content-length']
      res.writeHead(r.statusCode ?? 502, out)
      return void r.pipe(res)
    }
    const chunks: Buffer[] = []
    r.on('data', (c: Buffer) => chunks.push(c))
    r.on('end', () => {
      let body = restyleHtml(Buffer.concat(chunks).toString('utf8'), optsFor(id))
      const tags = `<style id="stitch-svg">${svgAccentCss(id)}</style><style id="stitch-theme">${themes.get(id) ?? ''}</style><script src="/__stitch/bridge.js"></script>`
      body = /<\/head>/i.test(body) ? body.replace(/<\/head>/i, `${tags}</head>`) : /<body[^>]*>/i.test(body) ? body.replace(/(<body[^>]*>)/i, `$1${tags}`) : tags + body
      const buf = Buffer.from(body, 'utf8')
      out['content-length'] = String(buf.length)
      res.writeHead(r.statusCode ?? 200, out)
      res.end(buf)
    })
    r.on('error', () => res.destroy())
  })
  up.on('error', (err) => {
    if (res.headersSent) return void res.destroy()
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`The app isn’t answering (${err.message}).`)
  })
  req.pipe(up)
}

/** WebSockets (OpenField's live updates, ComfyUI's /ws for Paint a Plate and ComfyArt): the bytes piped both ways. */
function upgrade(v: View, req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
  const up = connect(Number(v.target.port || 80), v.target.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i]
      let val = req.rawHeaders[i + 1]
      if (/^host$/i.test(k)) val = v.target.host
      else if (/^origin$/i.test(k)) val = v.target.origin
      else if (/^sec-fetch-site$/i.test(k) && val !== 'none') val = 'same-origin'
      lines.push(`${k}: ${val}`)
    }
    up.write(lines.join('\r\n') + '\r\n\r\n')
    if (head.length) up.write(head)
    up.pipe(socket)
    socket.pipe(up)
  })
  const close = (): void => {
    up.destroy()
    socket.destroy()
  }
  up.on('error', close)
  socket.on('error', close)
}

/** Start (or point) an app's view proxy at its server; its port stays the same between runs (`port`). */
export function startView(id: StudioAppId, target: string, port: number): Promise<number> {
  const cur = views.get(id)
  if (cur && cur.port === port) {
    cur.target = new URL(target)
    return Promise.resolve(port)
  }
  stopView(id)
  return new Promise((resolve, reject) => {
    const v: View = { server: createServer(), port, target: new URL(target) }
    v.server.on('request', (req, res) => forward(id, v, req, res))
    v.server.on('upgrade', (req, socket, head) => upgrade(v, req, socket, head))
    v.server.once('error', reject)
    v.server.listen(port, '127.0.0.1', () => {
      views.set(id, v)
      resolve(port)
    })
  })
}

export function stopView(id: StudioAppId): void {
  const v = views.get(id)
  if (!v) return
  views.delete(id)
  v.server.close()
  v.server.closeAllConnections?.()
}
