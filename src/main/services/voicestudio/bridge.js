// Runs inside VoiceStudio's page in the Voice studio (served as /__stitch/bridge.js by proxy.ts, before VoiceStudio's
// own module). Plain browser JavaScript — it never reaches Stitch: it talks to the window around it with postMessage.
//  - its dark theme on (Stitch's theme rides on top of it), Stitch's stylesheet kept after every one VoiceStudio adds,
//    theme changes Stitch posts applied live, and its current page reported back (app_state);
//  - its Speed / quality slider shown as Stitch's effort slider: the same milled track, stops (the recommended one a
//    bar), white knob tile, soft fill up to the knob, and at Max the halftone growing out of the knob (the constants
//    and maths of EffortControl.tsx MaxHalftone / effort-math.ts). VoiceStudio's own slider stays underneath, hidden:
//    ours sets its input the way a change of it is reported, so its choice is saved exactly as before.
;(() => {
  try {
    var k = 'voicestudio.theme.v2'
    var cur = JSON.parse(localStorage.getItem(k) || '{}') || {}
    if (cur.mode !== 'dark' || cur.dark !== 'signal') localStorage.setItem(k, JSON.stringify({ mode: 'dark', dark: 'signal', light: cur.light || 'signal' }))
  } catch (e) {}
  var root = document.documentElement
  root.classList.add('dark')
  root.setAttribute('data-stitch', '')
  var ID = 'stitch-theme'
  function last() {
    var el = document.getElementById(ID)
    if (el && document.head && el !== document.head.lastElementChild) document.head.appendChild(el)
  }
  function watch() {
    if (!document.head) return
    new MutationObserver(last).observe(document.head, { childList: true })
    last()
  }
  if (document.head) watch()
  else document.addEventListener('DOMContentLoaded', watch)
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return
    var d = e.data
    if (!d || d.type !== 'stitch:theme' || typeof d.css !== 'string') return
    var el = document.getElementById(ID)
    if (!el || el.tagName !== 'STYLE') {
      var s = document.createElement('style')
      s.id = ID
      if (el) el.remove()
      document.head.appendChild(s)
      el = s
    }
    el.textContent = d.css
    // The halftone takes the new accents.
    speeds.forEach(function (s) {
      if (s.raf) {
        stopDots(s)
        startDots(s)
      }
    })
  })
  function report() {
    try {
      window.parent.postMessage({ type: 'voicestudio:where', hash: location.hash, title: document.title }, '*')
    } catch (e) {}
  }
  window.addEventListener('hashchange', report)
  window.addEventListener('popstate', report)
  window.addEventListener('load', report)
  setInterval(report, 4000)

  // ── Speed / quality as Stitch's effort slider ─────────────────────────────

  var LEVELS = ['Fast', 'Balanced', 'Quality', 'Max']
  var REC = 1
  var KNOB = 17
  var INSET = 3
  var PITCH = 4
  var DOT = 2.2
  var TAU = 1.15
  var DITHER = 26
  var speeds = []

  function stopLeft(i, width) {
    var n = LEVELS.length - 1
    return INSET + (n > 0 ? i / n : 0) * Math.max(0, width - KNOB - 2 * INSET)
  }
  function pickIndex(clientX, rect) {
    var n = LEVELS.length - 1
    var f = (clientX - rect.left - INSET - KNOB / 2) / Math.max(1, rect.width - KNOB - 2 * INSET)
    return Math.round(Math.min(1, Math.max(0, f)) * n)
  }
  function smooth(a, b, x) {
    var t = Math.min(1, Math.max(0, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
  }
  function rand(i) {
    var s = Math.sin(i * 12.9898 + 78.233) * 43758.5453
    return s - Math.floor(s)
  }
  function rgbOf(css, fallback) {
    try {
      var c = document.createElement('canvas')
      c.width = c.height = 1
      var x = c.getContext('2d', { willReadFrequently: true })
      if (!x || !css) return fallback
      x.fillStyle = '#000'
      x.fillStyle = css
      x.fillRect(0, 0, 1, 1)
      var d = x.getImageData(0, 0, 1, 1).data
      return d[3] ? [d[0], d[1], d[2]] : fallback
    } catch (e) {
      return fallback
    }
  }
  function mixRgb(a, b, f) {
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]
  }

  /** VoiceStudio's own slider input: the range input labelled "Speed / quality". */
  function speedInputs() {
    var out = []
    var labels = document.querySelectorAll('span.sr-only')
    for (var i = 0; i < labels.length; i++) {
      if (!/speed\s*\/\s*quality/i.test(labels[i].textContent || '')) continue
      var input = document.querySelector('input[type="range"][aria-labelledby="' + labels[i].id + '"]')
      if (input) out.push(input)
    }
    return out
  }

  function el(tag, cls) {
    var e = document.createElement(tag)
    if (cls) e.className = cls
    return e
  }

  function mount(input) {
    var group = input.closest('[role="group"]')
    if (!group || group.__stitchSpeed) return
    group.__stitchSpeed = true
    var s = { input: input, group: group, value: Number(input.value) || 0, width: 0, raf: 0, dragging: false, last: -1 }
    var box = el('div', 'st-speed')
    var head = el('div', 'st-speed-head')
    var title = el('span', 'st-speed-title')
    title.textContent = 'Speed'
    var name = el('span', 'st-speed-name')
    head.appendChild(title)
    head.appendChild(name)
    var ends = el('div', 'st-speed-ends')
    ends.innerHTML = '<span>Faster</span><span>Better</span>'
    var track = el('div', 'st-speed-track')
    track.setAttribute('role', 'slider')
    track.setAttribute('tabindex', '0')
    track.setAttribute('aria-label', 'Speed / quality')
    track.setAttribute('aria-valuemin', '0')
    track.setAttribute('aria-valuemax', String(LEVELS.length - 1))
    var well = el('div', 'st-speed-well')
    var clip = el('div', 'st-speed-clip')
    var fill = el('div', 'st-speed-fill')
    var canvas = el('canvas', 'st-speed-dots')
    clip.appendChild(fill)
    clip.appendChild(canvas)
    well.appendChild(clip)
    var stops = LEVELS.map(function (_, i) {
      var st = el('span', i === REC ? 'st-speed-rec' : 'st-speed-stop')
      well.appendChild(st)
      return st
    })
    var knob = el('span', 'st-speed-knob')
    well.appendChild(knob)
    track.appendChild(well)
    box.appendChild(head)
    box.appendChild(ends)
    box.appendChild(track)
    group.style.display = 'none'
    group.parentNode.insertBefore(box, group.nextSibling)
    s.box = box
    s.name = name
    s.track = track
    s.fill = fill
    s.canvas = canvas
    s.stops = stops
    s.knob = knob

    function layout() {
      s.width = well.clientWidth
      var x = stopLeft(s.value, s.width)
      knob.style.transform = 'translateX(' + x + 'px)'
      var max = s.value === LEVELS.length - 1
      fill.style.clipPath = 'inset(0 ' + Math.max(0, 100 - ((x + KNOB) / Math.max(1, s.width)) * 100).toFixed(2) + '% 0 0 round 999px)'
      fill.style.opacity = max ? '0' : '1'
      stops.forEach(function (st, i) {
        st.style.left = stopLeft(i, s.width) + KNOB / 2 - (i === REC ? 1 : 1.5) + 'px'
        st.classList.toggle('st-on', i < s.value && !max)
      })
      name.textContent = LEVELS[s.value]
      track.setAttribute('aria-valuenow', String(s.value))
      track.setAttribute('aria-valuetext', LEVELS[s.value])
      if (max) startDots(s)
      else stopDots(s)
    }
    s.layout = layout

    /** Set VoiceStudio's slider to stop `i` the way its own input reports a change (its handler saves the choice). */
    function set(i) {
      i = Math.min(LEVELS.length - 1, Math.max(0, i))
      if ((Number(input.value) || 0) !== i) {
        var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, String(i))
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      s.value = i
      layout()
    }
    track.addEventListener('pointerdown', function (e) {
      track.setPointerCapture(e.pointerId)
      s.dragging = true
      var i = pickIndex(e.clientX, well.getBoundingClientRect())
      s.last = i
      set(i)
    })
    track.addEventListener('pointermove', function (e) {
      if (!s.dragging) return
      var i = pickIndex(e.clientX, well.getBoundingClientRect())
      if (i === s.last) return
      s.last = i
      set(i)
    })
    track.addEventListener('pointerup', function () {
      s.dragging = false
    })
    track.addEventListener('pointercancel', function () {
      s.dragging = false
    })
    track.addEventListener('keydown', function (e) {
      var step = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0
      if (e.key === 'Home') set(0)
      else if (e.key === 'End') set(LEVELS.length - 1)
      else if (step) set(s.value + step)
      else return
      e.preventDefault()
    })
    // Follow VoiceStudio's own value (it changes elsewhere too: Settings, the model packs' tier).
    new MutationObserver(function () {
      var v = Number(input.value) || 0
      if (v !== s.value) {
        s.value = v
        layout()
      }
    }).observe(input, { attributes: true, attributeFilter: ['value', 'aria-valuenow', 'aria-valuetext'] })
    new ResizeObserver(layout).observe(well)
    speeds.push(s)
    // The first layout without the glide (the knob starts where it is).
    knob.style.transition = 'none'
    fill.style.transition = 'none'
    layout()
    requestAnimationFrame(function () {
      knob.style.transition = ''
      fill.style.transition = ''
    })
  }

  /** Max: the halftone (EffortControl.tsx MaxHalftone), grown out of the knob each time Max shows. */
  function startDots(s) {
    var canvas = s.canvas
    if (s.raf) return
    canvas.classList.add('st-on')
    var ctx = canvas.getContext('2d')
    if (!ctx) return
    var cs = getComputedStyle(document.documentElement)
    var accent = rgbOf(cs.getPropertyValue('--st-accent').trim(), [150, 130, 220])
    var accent2 = rgbOf(cs.getPropertyValue('--st-accent-2').trim(), accent)
    var grey = rgbOf(cs.getPropertyValue('--st-fg-3').trim(), [120, 120, 130])
    var still = matchMedia('(prefers-reduced-motion: reduce)').matches
    var t0 = performance.now()
    function draw(now) {
      s.raf = 0
      if (!s.box.isConnected) return
      var dpr = window.devicePixelRatio || 1
      var w = canvas.clientWidth
      var h = canvas.clientHeight
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr)
        canvas.height = Math.round(h * dpr)
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      var t = still ? 60 : (now - t0) / 1000
      ctx.clearRect(0, 0, w, h)
      var cols = Math.ceil(w / PITCH)
      var rows = Math.max(1, Math.floor(h / PITCH))
      var y0 = (h - rows * PITCH) / 2 + (PITCH - DOT) / 2
      var ox = stopLeft(s.value, s.width) + KNOB / 2
      var span = Math.max(1, ox)
      var R = span + DITHER
      for (var c = 0; c < cols; c++) {
        var x = c * PITCH + (PITCH - DOT) / 2
        var dx = ox - (x + DOT / 2)
        if (dx < -PITCH) continue
        var share = Math.min(1, Math.max(0, dx / span))
        var settled = 0.16 + 0.84 * (1 - smooth(0.3, 1, share))
        for (var r = 0; r < rows; r++) {
          var i = c * 31 + r * 7919
          var arrive = Math.max(0, dx) + (rand(i) - 0.5) * DITHER
          var at = arrive <= 0 ? 0 : -TAU * Math.log(1 - Math.min(0.999, arrive / R))
          if (t <= at) continue
          var age = Math.min(4, t - at)
          var fade = Math.min(1, age / 0.35)
          var warm = Math.min(1, age / 0.9) * (0.2 + 0.65 * settled)
          var rgb = mixRgb(grey, mixRgb(accent2, accent, 0.35 + 0.65 * (1 - share)), warm)
          var alpha = fade * settled * 0.82
          var grow = 0
          if (!still && rand(i + 3) < 0.26) {
            var period = 2.4 + rand(i + 5) * 3.6
            var bump = Math.pow(Math.max(0, Math.sin(((t + rand(i + 7) * period) / period) * Math.PI * 2)), 26) * fade
            if (bump > 0.01) {
              rgb = mixRgb(rgb, [255, 255, 255], 0.38 * bump)
              alpha = Math.min(1, alpha + bump * 0.6)
              grow = bump * 1.1
            }
          }
          var y = y0 + r * PITCH
          ctx.fillStyle = 'rgba(' + (rgb[0] | 0) + ',' + (rgb[1] | 0) + ',' + (rgb[2] | 0) + ',' + (alpha * 0.16).toFixed(3) + ')'
          ctx.fillRect(x - (PITCH - DOT) / 2, y - (PITCH - DOT) / 2, PITCH, PITCH)
          ctx.fillStyle = 'rgba(' + (rgb[0] | 0) + ',' + (rgb[1] | 0) + ',' + (rgb[2] | 0) + ',' + alpha.toFixed(3) + ')'
          ctx.beginPath()
          ctx.roundRect(x - grow / 2, y - grow / 2, DOT + grow, DOT + grow, 0.6 + grow / 3)
          ctx.fill()
        }
      }
      // Rests while the page is hidden (Stitch idle / minimised) and once settled with reduced motion.
      if (!still && s.value === LEVELS.length - 1) s.raf = requestAnimationFrame(draw)
    }
    s.raf = requestAnimationFrame(draw)
  }
  function stopDots(s) {
    if (s.raf) cancelAnimationFrame(s.raf)
    s.raf = 0
    s.canvas.classList.remove('st-on')
  }
  document.addEventListener('visibilitychange', function () {
    speeds.forEach(function (s) {
      if (document.hidden) stopDots(s)
      else if (s.value === LEVELS.length - 1) startDots(s)
    })
  })

  var pending = 0
  function scan() {
    pending = 0
    speedInputs().forEach(mount)
    speeds = speeds.filter(function (s) {
      if (s.box.isConnected) return true
      stopDots(s)
      return false
    })
  }
  function later() {
    if (!pending) pending = setTimeout(scan, 250)
  }
  function begin() {
    new MutationObserver(later).observe(document.body, { childList: true, subtree: true })
    scan()
  }
  if (document.body) begin()
  else document.addEventListener('DOMContentLoaded', begin)
})()
