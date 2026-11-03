// Stitch's kit on a studio app's page (plain browser JS, added to every page by the view proxy after its bridge).
// The apps share no component system, so each element is read once — by its computed style, after Stitch's colours
// are in — for what it is, and tagged `data-st="…"`; Stitch's theme CSS (renderer features/studio/apps/theme.ts,
// `skinCss`) then dresses each tag exactly as Stitch's own components look:
//   primary / btn / ghost / danger  buttons (gradient + liquid glow / raised clay / bare until hovered / danger clay)
//   rail + seg                      a segmented control (milled rail, the chosen one a raised clay pill)
//   field / bare                    text fields as milled wells (bare = an input inside a well)
//   check / switch / swbtn / range  clay checks, Stitch's switch, the milled slider with its clay fader cap
//   page / card / card2 / bar / side / pop / scrim   clear pages, glass cards (hairline inside another), strong-glass
//                                   bars, darker side panels, strong-glass popovers, the dimmed scrim behind dialogs
//   badge / caps                    milled badges (toned by colour), small caps labels
// `data-st-on` marks a chosen / pressed one (classes like active / selected / on, aria-pressed / -selected / -checked /
// -current, data-state), `data-st-pill` keeps an app's pill shape, `data-st-tone` a badge's colour, `data-st-flat` a
// card inside a zoomable canvas (no blur: hundreds of nodes would re-blur on every pan). `window.__stSkin.hints` =
// [selector, type] pairs an app needs forced. Everything is read in small batches in idle time; new nodes as they come.
;(function () {
  var d = document
  var W = window
  if (W.__stSkinOn) return
  W.__stSkinOn = true
  var HINTS = (W.__stSkin && W.__stSkin.hints) || []
  var SKIP = 'svg, canvas, video, audio, img, picture, iframe, object, embed, script, style, noscript, template, br, hr, [data-st-skip], .react-flow__edges, .tl-canvas, .tl-overlays'
  var TEXT = /^(text|search|email|url|password|number|tel|date|time|datetime-local|month|week|)$/
  var BUTTON_TYPES = { primary: 1, btn: 1, ghost: 1, danger: 1, seg: 1 }

  // ── colours ──────────────────────────────────────────────────────────────
  function lin(v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
  function fromRgb(r, g, b, a) {
    var R = lin(r / 255), G = lin(g / 255), B = lin(b / 255)
    var l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B)
    var m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B)
    var s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B)
    return lab(0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s, a)
  }
  function lab(L, A, B, a) {
    var h = (Math.atan2(B, A) * 180) / Math.PI
    return { l: L, c: Math.sqrt(A * A + B * B), h: h < 0 ? h + 360 : h, a: a }
  }
  function nums(s) {
    return s.split(/[\s,/]+/).filter(Boolean).map(function (x) { return x.slice(-1) === '%' ? parseFloat(x) / 100 : parseFloat(x) })
  }
  /** A computed colour (rgb(), color(srgb), oklab(), oklch(), #hex) as OKLCH + alpha; null = none. */
  function colour(s) {
    if (!s) return null
    s = s.trim()
    var m
    if ((m = /^#([0-9a-f]{3,8})$/i.exec(s))) {
      var h = m[1]
      if (h.length < 6) h = h.split('').map(function (x) { return x + x }).join('')
      return fromRgb(parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length > 6 ? parseInt(h.slice(6, 8), 16) / 255 : 1)
    }
    if ((m = /^rgba?\(([^)]*)\)/.exec(s))) { var p = nums(m[1]); return fromRgb(p[0], p[1], p[2], p.length > 3 ? p[3] : 1) }
    if ((m = /^color\(srgb ([^)]*)\)/.exec(s))) { var q = nums(m[1]); return fromRgb(q[0] * 255, q[1] * 255, q[2] * 255, q.length > 3 ? q[3] : 1) }
    if ((m = /^oklab\(([^)]*)\)/.exec(s))) { var o = nums(m[1]); return lab(o[0], o[1], o[2], o.length > 3 ? o[3] : 1) }
    if ((m = /^oklch\(([^)]*)\)/.exec(s))) { var k = nums(m[1]); return { l: k[0], c: k[1], h: k[2] || 0, a: k.length > 3 ? k[3] : 1 } }
    return null
  }
  var COLOURS = /(rgba?\([^)]*\)|color\(srgb [^)]*\)|oklab\([^)]*\)|oklch\([^)]*\)|#[0-9a-f]{3,8}\b)/gi
  function coloursIn(s) { var out = []; (s.match(COLOURS) || []).forEach(function (c) { var v = colour(c); if (v) out.push(v) }); return out }
  var vivid = function (c) { return c && c.a > 0.3 && c.c > 0.085 && c.l > 0.3 }
  var hueGap = function (a, b) { var x = Math.abs(a - b) % 360; return x > 180 ? 360 - x : x }

  // Stitch's own colours, from the theme CSS (--st-*): a vivid colour is the one of them it's nearest to.
  var tones = []
  function readTones() {
    var cs = getComputedStyle(d.documentElement)
    tones = ['accent', 'accent-2', 'danger', 'success', 'warning']
      .map(function (n) { return { n: n, c: colour(cs.getPropertyValue('--st-' + n)) } })
      .filter(function (t) { return t.c })
    return tones.length > 0
  }
  function toneOf(c) {
    var best = 'accent', gap = 1e9
    tones.forEach(function (t) { var g = hueGap(t.c.h, c.h) + Math.abs(t.c.l - c.l) * 40; if (g < gap) { gap = g; best = t.n } })
    return best === 'accent-2' ? 'accent' : best
  }

  // ── reading an element ───────────────────────────────────────────────────
  function fillOf(cs) {
    var bg = colour(cs.backgroundColor)
    var img = cs.backgroundImage || 'none'
    var url = img.indexOf('url(') >= 0
    var stops = img !== 'none' && !url ? coloursIn(img) : []
    var a = bg ? bg.a : 0
    var hot = vivid(bg) ? bg : null
    stops.forEach(function (c) { if (c.a > a) a = c.a; if (!hot && vivid(c)) hot = c })
    return { a: a, url: url, vivid: hot }
  }
  function edgeOf(cs) {
    var n = 0
    ;['Top', 'Right', 'Bottom', 'Left'].forEach(function (s) {
      var c = colour(cs['border' + s + 'Color'])
      if (parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none' && c && c.a > 0.04) n++
    })
    if (!n && /(^|,)\s*(rgb|oklab|oklch|color)[^,]*\)\s+0px 0px 0px [0-9.]+px/.test(cs.boxShadow || '')) n = 4
    return n
  }
  var ON = /^(is-|has-)?(active|selected|current|checked|chosen|picked|on|pressed)$|(--|__|-|_)(active|selected|current|checked|chosen|on|pressed)$/
  function isOn(el) {
    var a = function (n) { return el.getAttribute(n) }
    if (a('aria-pressed') === 'true' || a('aria-selected') === 'true' || a('aria-checked') === 'true') return true
    if (a('aria-current') && a('aria-current') !== 'false') return true
    var st = a('data-state')
    if (st === 'active' || st === 'on' || st === 'checked' || st === 'open') return true
    if ((el.hasAttribute('data-active') && a('data-active') !== 'false') || a('data-selected') === 'true') return true
    var cls = typeof el.className === 'string' ? el.className.split(/\s+/) : []
    for (var i = 0; i < cls.length; i++) if (ON.test(cls[i])) return true
    return false
  }
  function reactClick(el) {
    var keys = Object.keys(el)
    for (var i = 0; i < keys.length; i++) if (keys[i].indexOf('__reactProps') === 0) { var p = el[keys[i]]; return !!(p && (p.onClick || p.onMouseDown || p.onPointerDown)) }
    return false
  }
  function tagged(el) { return el.getAttribute('data-st') }
  function buttonish(el) {
    var t = el && el.getAttribute && el.getAttribute('data-st')
    return !!(t && BUTTON_TYPES[t])
  }
  function looksButton(el, cs, r, fill, edge) {
    var tag = el.tagName
    if (tag === 'BUTTON' || tag === 'SUMMARY') return true
    if (tag === 'INPUT') return /^(button|submit|reset)$/.test(el.type)
    var role = el.getAttribute('role')
    if (role === 'button' || role === 'tab' || role === 'radio' || role === 'menuitemradio') return true
    if (r.height > 64 || r.width > 480) return false
    if (el.querySelector('button, input, select, textarea, [role="button"]')) return false
    var own = reactClick(el) || el.hasAttribute('onclick')
    if (cs.cursor !== 'pointer' && !own) return false
    // a pointer inherited from a clickable card isn't a button of its own (its tags and titles stay what they are)
    var parent = el.parentElement
    if (!own && parent && getComputedStyle(parent).cursor === 'pointer') return false
    if (cs.display === 'inline' && !(fill.a > 0.035 || edge) && tag === 'A') return false
    return tag === 'A' || tag === 'LABEL' || tag === 'DIV' || tag === 'SPAN' || tag === 'LI' || own
  }
  function shortText(el) {
    var t = (el.textContent || '').trim()
    return t.length > 0 && t.length <= 28 && el.children.length <= 2
  }
  function flatCanvas(el) {
    return !!el.closest('.react-flow__viewport, .react-flow__nodes, [style*="scale("], [style*="matrix("]')
  }

  function classify(el) {
    if (tagged(el) || el.closest('[data-st-skip]')) return
    if (el.matches(SKIP)) { el.setAttribute('data-st', '-'); return }
    var r = el.getBoundingClientRect()
    if (r.width < 4 || r.height < 4) return // not shown yet: read again later
    var cs = getComputedStyle(el)
    if (cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return
    var inButton = el.parentElement && el.parentElement.closest('[data-st="primary"], [data-st="btn"], [data-st="ghost"], [data-st="danger"], [data-st="seg"], [data-st="field"], [data-st="badge"]')
    if (inButton && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT') { el.setAttribute('data-st', '-'); return }
    for (var i = 0; i < HINTS.length; i++) {
      try { if (el.matches(HINTS[i][0])) { mark(el, HINTS[i][1], cs, r); return } } catch (e) { /* a bad hint */ }
    }
    var tag = el.tagName
    var fill = fillOf(cs)
    var edge = edgeOf(cs)
    // fields, checks, switches, sliders
    if (tag === 'INPUT') {
      var ty = (el.getAttribute('type') || '').toLowerCase()
      if (ty === 'checkbox' || ty === 'radio') return mark(el, r.width >= r.height * 1.45 ? 'switch' : 'check', cs, r)
      if (ty === 'range') return mark(el, 'range', cs, r)
      if (TEXT.test(ty)) return mark(el, wellAround(el) ? 'bare' : 'field', cs, r)
      if (!/^(button|submit|reset)$/.test(ty)) { el.setAttribute('data-st', '-'); return }
    }
    if (tag === 'TEXTAREA' || tag === 'SELECT') return mark(el, wellAround(el) ? 'bare' : 'field', cs, r)
    if (el.getAttribute('role') === 'switch') return mark(el, 'swbtn', cs, r)
    if (el.isContentEditable && el.getAttribute('contenteditable') !== null && (fill.a > 0.035 || edge)) return mark(el, 'field', cs, r)
    // buttons (one taller than any of Stitch's is a clickable card: read below as a surface)
    if (r.height <= 72 && r.width <= 520 && looksButton(el, cs, r, fill, edge)) {
      var type
      if (fill.vivid && !isOn(el)) type = toneOf(fill.vivid) === 'danger' ? 'danger' : 'primary'
      else if (fill.a > 0.035 || edge || fill.vivid) type = 'btn'
      else {
        var text = colour(cs.color)
        type = vivid(text) && toneOf(text) === 'danger' ? 'danger' : 'ghost'
      }
      return mark(el, type, cs, r)
    }
    // surfaces
    var vw = W.innerWidth, vh = W.innerHeight
    var pos = cs.position
    var z = parseInt(cs.zIndex, 10) || 0
    var surface = fill.a > 0.025 || edge >= 4
    if (surface && fill.url) { el.setAttribute('data-st', '-'); return } // a picture
    if (surface && isWell(el, r)) return mark(el, 'field', cs, r)
    if (surface || (tag === 'DIALOG' && el.open)) {
      var full = r.width >= vw * 0.95 && r.height >= vh * 0.95
      if ((pos === 'fixed' || pos === 'absolute') && full) return mark(el, fill.a < 0.97 && fill.a > 0 ? 'scrim' : 'page', cs, r)
      if (r.width >= vw * 0.6 && r.height <= 110 && (tag === 'HEADER' || tag === 'NAV' || tag === 'FOOTER' || pos === 'sticky' || pos === 'fixed' || r.top <= 8)) return mark(el, 'bar', cs, r)
      var popRole = /^(dialog|alertdialog|menu|listbox|tooltip)$/.test(el.getAttribute('role') || '') || tag === 'DIALOG'
      if (popRole || ((pos === 'fixed' || pos === 'absolute') && z >= 5 && r.width >= 60 && r.height >= 28)) return mark(el, 'pop', cs, r)
      // the page, or a square region of it a third of the window or more (a preview pane): Stitch's surface shows —
      // a rounded box that big is a card (OPENjutsu's setup card runs the page's length)
      var square = (parseFloat(cs.borderTopLeftRadius) || 0) < 6
      if (square && ((r.width >= vw * 0.9 && r.height >= vh * 0.6) || r.width * r.height >= vw * vh * 0.33)) return mark(el, 'page', cs, r)
      if (tag === 'ASIDE' || (r.height >= vh * 0.55 && r.width <= vw * 0.45 && r.width >= 140 && (r.left <= 4 || r.right >= vw - 4))) return mark(el, 'side', cs, r)
      if (r.height <= 28 && r.width <= 220 && shortText(el) && fill.a > 0.035) return mark(el, 'badge', cs, r, fill)
      if (r.width >= 56 && r.height >= 30) return mark(el, el.parentElement && el.parentElement.closest('[data-st="card"], [data-st="card2"], [data-st="pop"], [data-st="side"], [data-st="bar"]') ? 'card2' : 'card', cs, r)
      el.setAttribute('data-st', '-')
      return
    }
    // small caps labels
    if (cs.textTransform === 'uppercase' && parseFloat(cs.fontSize) <= 12.5 && el.childElementCount <= 1 && (el.textContent || '').trim().length > 0) return mark(el, 'caps', cs, r)
    el.setAttribute('data-st', '-')
  }
  /** A small box holding one text field (a search bar): the box is the well, the input inside it bare. */
  function isWell(el, r) {
    if (r.height > 60 || r.width < 60 || r.width > 640) return false
    var fields = el.querySelectorAll('input, textarea, select')
    if (fields.length !== 1) return false
    var f = fields[0]
    if (f.tagName === 'INPUT' && !TEXT.test((f.getAttribute('type') || '').toLowerCase())) return false
    if (f.getBoundingClientRect().width < r.width * 0.5) return false
    return !el.querySelector('button + button')
  }
  function wellAround(el) {
    var p = el.parentElement
    for (var i = 0; p && i < 2; i++, p = p.parentElement) if (p.getAttribute('data-st') === 'field') return true
    return false
  }
  function mark(el, type, cs, r, fill) {
    el.setAttribute('data-st', type)
    var rad = parseFloat(cs.borderTopLeftRadius) || 0
    if (rad >= r.height / 2 - 1 && r.height <= 64) el.setAttribute('data-st-pill', '')
    if (isOn(el)) el.setAttribute('data-st-on', '')
    if (type === 'badge' && fill && fill.vivid) el.setAttribute('data-st-tone', toneOf(fill.vivid))
    if ((type === 'card' || type === 'card2' || type === 'pop') && flatCanvas(el)) el.setAttribute('data-st-flat', '')
    if (type === 'range') rangeFill(el)
    if (BUTTON_TYPES[type]) pendingRails.push(el.parentElement)
  }

  // A row of buttons in one box where one is the chosen one = a segmented control: a milled rail, raised clay pick.
  var pendingRails = []
  function rails() {
    var seen = []
    pendingRails.forEach(function (p) {
      if (!p || seen.indexOf(p) >= 0 || p.getAttribute('data-st') === 'rail') return
      seen.push(p)
      var kids = Array.prototype.filter.call(p.children, function (c) { return c.getBoundingClientRect().width > 0 })
      if (kids.length < 2 || kids.length > 9 || !kids.every(buttonish)) return
      var top = kids[0].getBoundingClientRect().top
      if (!kids.every(function (k) { return Math.abs(k.getBoundingClientRect().top - top) < 4 })) return
      var tabs = p.getAttribute('role') === 'tablist' || kids.some(function (k) { return k.getAttribute('role') === 'tab' })
      if (!tabs && !kids.some(isOn)) return
      var cs = getComputedStyle(p)
      var boxed = fillOf(cs).a > 0.025 || edgeOf(cs) >= 4
      var gap = kids.length > 1 ? kids[1].getBoundingClientRect().left - kids[0].getBoundingClientRect().right : 0
      if (!boxed && gap > 6) return
      p.setAttribute('data-st', 'rail')
      kids.forEach(function (k) { k.setAttribute('data-st', 'seg') })
    })
    pendingRails = []
  }

  // Sliders: the fill up to the knob is Stitch's glowing gradient (--st-p = how far along).
  function rangeFill(el) {
    var min = parseFloat(el.min) || 0, max = parseFloat(el.max), v = parseFloat(el.value)
    if (!(max > min)) max = 100
    el.style.setProperty('--st-p', Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100)) + '%')
  }
  d.addEventListener('input', function (e) { if (e.target && e.target.getAttribute && e.target.getAttribute('data-st') === 'range') rangeFill(e.target) }, true)

  // ── upkeep: what's new, what's shown, what's chosen ──────────────────────
  var queue = []
  var queued = new Set()
  function enqueue(root) {
    if (!root || root.nodeType !== 1) return
    if (!queued.has(root)) { queued.add(root); queue.push(root) }
    var all = root.getElementsByTagName('*')
    for (var i = 0; i < all.length; i++) if (!all[i].hasAttribute('data-st') && !queued.has(all[i])) { queued.add(all[i]); queue.push(all[i]) }
    schedule()
  }
  var busy = false
  var idle = W.requestIdleCallback || function (f) { return setTimeout(function () { f({ timeRemaining: function () { return 8 } }) }, 16) }
  function schedule() { if (!busy && queue.length) { busy = true; idle(work, { timeout: 120 }) } }
  var readyPosted = false
  function work(deadline) {
    var n = 0
    while (queue.length && (n < 40 || deadline.timeRemaining() > 2)) {
      var el = queue.shift()
      queued.delete(el)
      if (el.isConnected) try { classify(el) } catch (e) { /* keep going */ }
      n++
    }
    rails()
    busy = false
    if (queue.length) schedule()
    else if (!readyPosted) { readyPosted = true; if (W.__stReady) W.__stReady() }
  }
  function onState(el) {
    if (!el.hasAttribute || !el.hasAttribute('data-st')) return
    if (isOn(el)) el.setAttribute('data-st-on', '')
    else el.removeAttribute('data-st-on')
  }
  function start() {
    if (!readTones()) return false
    enqueue(d.body)
    new MutationObserver(function (list) {
      list.forEach(function (m) {
        if (m.type === 'childList') m.addedNodes.forEach(function (n) { if (n.nodeType === 1) enqueue(n) })
        else if (m.target.nodeType === 1) {
          onState(m.target)
          // something shown or opened: read what it holds that wasn't on screen before
          if (m.attributeName !== 'aria-pressed' && m.attributeName !== 'aria-selected' && m.attributeName !== 'aria-checked') enqueue(m.target)
        }
      })
    }).observe(d.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open', 'aria-pressed', 'aria-selected', 'aria-checked', 'aria-current', 'aria-expanded', 'data-state', 'data-active', 'data-selected'] })
    // shown by a style change (no mutation we watch): a slow look for what's still unread
    setInterval(function () {
      if (d.hidden || d.documentElement.classList.contains('stitch-idle')) return
      var all = d.body.getElementsByTagName('*')
      for (var i = 0; i < all.length; i++) if (!all[i].hasAttribute('data-st') && !queued.has(all[i])) { queued.add(all[i]); queue.push(all[i]) }
      schedule()
    }, 2500)
    return true
  }
  function boot() {
    if (!d.body) return void setTimeout(boot, 30)
    if (start()) return
    // Stitch's theme isn't in yet (its colours decide what's an accent): wait for it
    var tries = 0
    var t = setInterval(function () { if (start() || ++tries > 200) clearInterval(t) }, 50)
  }
  boot()
})()
