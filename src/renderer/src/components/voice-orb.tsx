// The voice chat orb (WebGL2): a soft sphere of slowly folding clouds in the accent colours, lit from the top left
// with a fresnel rim and a halo. It listens with the microphone (swells and ripples at its rim), turns a slow
// sheen while thinking and breathes with the reply's voice while speaking. Everything eases: the phase blends and the
// cloud flow are integrated per frame, so changes of state or speed never jump. Levels are read per frame through
// `levels()` (no React state per frame); drawing stops while the orb is off-screen or the window is hidden.
import { useEffect, useRef } from 'react'
import { hexToRgb, type RGB } from '@shared/theme'
import { cn } from '@/lib/utils'
import { isTouch } from '@/lib/platform'

export type VoiceOrbPhase = 'off' | 'connecting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'error'

export interface VoiceOrbProps {
  size?: number
  phase: VoiceOrbPhase
  /** Microphone / reply levels 0…1, read every frame. */
  levels?: () => { input: number; output: number }
  muted?: boolean
  className?: string
}

const VERT = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uFlow;   // integrated cloud flow
uniform float uClock;  // seconds
uniform float uLevel;  // voice level 0..1 (smoothed)
uniform float uSpeak;  // 0..1 speaking blend
uniform float uThink;  // 0..1 thinking blend
uniform float uDim;    // 0..1 muted / connecting / error
uniform float uPad;    // room for the halo
uniform vec3 uA;       // --accent-2
uniform vec3 uB;       // --accent
out vec4 o;

// Simplex noise (Ashima Arts / Stefan Gustavson, MIT).
vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289(((x * 34.0) + 10.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod289(i);
  vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 105.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

float fbm(vec3 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 3; i++) { s += a * snoise(p); p = p * 1.9 + vec3(1.7, -3.1, 2.3); a *= 0.52; }
  return s;
}

void main() {
  float px = 2.0 / min(uRes.x, uRes.y);
  vec2 uv = (gl_FragCoord.xy * 2.0 - uRes) / min(uRes.x, uRes.y) * uPad;
  float d = length(uv);
  vec2 dir = uv / max(d, 1e-4);

  // The rim: low, slow folds that grow with the voice.
  float wob = snoise(vec3(dir * 1.1, uClock * 0.32)) * 0.6 + snoise(vec3(dir * 2.3, uClock * 0.7 + 7.0)) * 0.4;
  float breathe = sin(uClock * 1.15) * 0.012 * (1.0 - uLevel) + sin(uClock * 2.6) * 0.022 * uThink;
  float R = 0.74 * (1.0 + uLevel * 0.16 + breathe) * (1.0 + wob * (0.01 + uLevel * 0.045 + uThink * 0.015));
  float x = d / R;
  float aa = px * uPad / R * 1.2;
  float inside = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, x);

  vec3 col = vec3(0.0);
  if (x < 1.0 + aa) {
    float xc = min(x, 1.0);
    float z = sqrt(max(0.0, 1.0 - xc * xc));
    vec3 n = vec3(uv / R, z);
    float t = uFlow;
    // A glowing gas, not a surface: large, slow clouds through a gentle domain warp drifting over the sphere.
    vec3 p = n * 0.7 + vec3(0.0, t * 0.07, t * 0.025);
    vec3 q = vec3(fbm(p + vec3(0.0, 0.0, t * 0.13)), fbm(p + vec3(5.2, 1.3, -t * 0.11)), 0.0);
    float c = fbm(p + 1.1 * q + vec3(0.0, 0.0, t * 0.06)) * 0.5 + 0.5;
    float s = fbm(p * 0.55 - 0.9 * q + vec3(t * 0.05)) * 0.5 + 0.5;

    // accent-2 at the top turning into accent at the bottom, swaying with the flow.
    float g = clamp(0.5 - n.y * 0.5 + 0.15 * sin(t * 0.3 + n.x * 1.5) + q.x * 0.35, 0.0, 1.0);
    vec3 base = mix(uA, uB, g);
    vec3 pastel = mix(base, vec3(1.0), 0.35);
    vec3 mist = mix(base, vec3(1.0), 0.72);
    // The clouds fold between the accent and a pastel of it; wide misty swirls brighten with the voice.
    col = mix(base * 0.92, pastel, smoothstep(0.3, 0.75, c));
    col = mix(col, mist, smoothstep(0.55, 0.9, s) * (0.3 + 0.4 * uLevel + 0.1 * uSpeak));

    // Barely any surface lighting: a soft glow from inside and a luminous rim.
    vec3 L = normalize(vec3(-0.4, 0.6, 0.72));
    col *= 0.9 + 0.14 * clamp(dot(n, L), 0.0, 1.0);
    col += mist * pow(z, 3.0) * (0.08 + 0.1 * uLevel);
    float fres = pow(1.0 - z, 2.6);
    col = mix(col, mix(uB, vec3(1.0), 0.5), fres * (0.3 + 0.35 * uLevel));

    // Thinking: a slow sheen travelling around.
    float ang = atan(uv.y, uv.x);
    col += mist * uThink * 0.22 * smoothstep(0.7, 1.0, sin(ang - uClock * 2.0) * 0.5 + 0.5) * (0.4 + 0.6 * fres);

    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    col = mix(col, vec3(lum) * 0.55, uDim * 0.75);
  }

  // Halo around it.
  float out_ = max(x - 1.0, 0.0);
  float halo = exp(-out_ * (6.0 - uLevel * 3.0)) * (1.0 - inside);
  float ha = halo * (0.2 + 0.45 * uLevel + 0.1 * uThink) * (1.0 - uDim * 0.65);
  vec3 hc = mix(uB, uA, 0.35 + 0.3 * sin(uClock * 0.4 + dir.x));

  // Premultiplied alpha.
  o = vec4(col * inside + hc * ha, inside + ha);
}`

function parseColor(v: string, fallback: string): RGB {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(v)
  if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) }
  return hexToRgb(v.startsWith('#') ? v : fallback)
}

function accents(): { a: number[]; b: number[] } {
  const cs = getComputedStyle(document.documentElement)
  const a = parseColor(cs.getPropertyValue('--accent-2').trim(), '#8c84e6')
  const b = parseColor(cs.getPropertyValue('--accent').trim(), '#f08a6c')
  return { a: [a.r / 255, a.g / 255, a.b / 255], b: [b.r / 255, b.g / 255, b.b / 255] }
}

function compile(gl: WebGL2RenderingContext): WebGLProgram | null {
  const sh = (type: number, src: string): WebGLShader | null => {
    const s = gl.createShader(type)
    if (!s) return null
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.warn('[voice-orb]', gl.getShaderInfoLog(s))
      return null
    }
    return s
  }
  const v = sh(gl.VERTEX_SHADER, VERT)
  const f = sh(gl.FRAGMENT_SHADER, FRAG)
  if (!v || !f) return null
  const p = gl.createProgram()
  if (!p) return null
  gl.attachShader(p, v)
  gl.attachShader(p, f)
  gl.linkProgram(p)
  return gl.getProgramParameter(p, gl.LINK_STATUS) ? p : null
}

const PAD = 1.45

export function VoiceOrb({ size = 260, phase, levels, muted, className }: VoiceOrbProps): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  const fallback = useRef<HTMLDivElement>(null)
  const live = useRef({ phase, levels, muted })
  live.current = { phase, levels, muted }

  useEffect(() => {
    const el = canvas.current!
    const gl = el.getContext('webgl2', { premultipliedAlpha: true, alpha: true, antialias: false })
    const prog = gl && compile(gl)
    if (!gl || !prog) {
      el.style.display = 'none'
      if (fallback.current) fallback.current.style.display = 'block'
    }
    // Phones: 1.5× is as sharp for a soft cloud and much lighter on their GPUs.
    const dpr = Math.min(isTouch ? 1.5 : 2, window.devicePixelRatio || 1)
    const full = Math.round(size * dpr)
    el.width = full
    el.height = full

    let u: Record<string, WebGLUniformLocation | null> = {}
    if (gl && prog) {
      const buf = gl.createBuffer()
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
      gl.useProgram(prog)
      const loc = gl.getAttribLocation(prog, 'p')
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
      for (const n of ['uRes', 'uFlow', 'uClock', 'uLevel', 'uSpeak', 'uThink', 'uDim', 'uPad', 'uA', 'uB']) u[n] = gl.getUniformLocation(prog, n)
      gl.viewport(0, 0, full, full)
      gl.uniform2f(u.uRes, full, full)
      gl.uniform1f(u.uPad, PAD)
    }

    // Eased state.
    let target = accents()
    const col = { a: [...target.a], b: [...target.b] }
    let flow = Math.random() * 40
    let level = 0
    let speak = 0
    let think = 0
    let dim = 1
    let last = performance.now()
    let colorsAt = 0
    let raf = 0
    let visible = true
    const start = last

    const frame = (now: number): void => {
      raf = requestAnimationFrame(frame)
      if (!visible) return
      // rAF's timestamp can be older than the effect's first reading: never step backwards.
      const dt = Math.max(0, Math.min(0.05, (now - last) / 1000))
      last = now
      const { phase: ph, levels: lv, muted: mu } = live.current
      const l = lv?.() ?? { input: 0, output: 0 }
      const k = (rate: number): number => 1 - Math.exp(-dt * rate)
      speak += ((ph === 'speaking' ? 1 : 0) - speak) * k(5)
      think += ((ph === 'thinking' ? 1 : 0) - think) * k(3)
      dim += ((mu || ph === 'connecting' || ph === 'error' || ph === 'off' ? 1 : 0) - dim) * k(3)
      const want = ph === 'speaking' ? l.output : ph === 'listening' || ph === 'hearing' ? (mu ? 0 : l.input) : ph === 'thinking' ? 0.08 : 0
      level += (want - level) * k(want > level ? 16 : 5)
      flow += dt * (0.22 + level * 1.5 + think * 0.55 + speak * 0.25)
      if (now - colorsAt > 400) {
        colorsAt = now
        target = accents()
      }
      for (const key of ['a', 'b'] as const) for (let i = 0; i < 3; i++) col[key][i] += (target[key][i] - col[key][i]) * k(4)

      if (gl && prog) {
        gl.uniform1f(u.uFlow, flow)
        gl.uniform1f(u.uClock, (now - start) / 1000)
        gl.uniform1f(u.uLevel, level)
        gl.uniform1f(u.uSpeak, speak)
        gl.uniform1f(u.uThink, think)
        gl.uniform1f(u.uDim, dim)
        gl.uniform3fv(u.uA, col.a)
        gl.uniform3fv(u.uB, col.b)
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      } else if (fallback.current) {
        fallback.current.style.transform = `scale(${1 + level * 0.16 + Math.sin((now - start) / 900) * 0.012})`
        fallback.current.style.opacity = String(1 - dim * 0.45)
      }
    }
    raf = requestAnimationFrame(frame)

    const io = new IntersectionObserver(([e]) => {
      visible = !!e?.isIntersecting
      last = performance.now()
    })
    // The wrapper, not the canvas: a hidden canvas (the CSS fallback) never intersects and would freeze the orb.
    io.observe(el.parentElement ?? el)
    return () => {
      cancelAnimationFrame(raf)
      io.disconnect()
      gl?.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }, [size])

  return (
    <div className={cn('relative shrink-0', className)} style={{ width: size, height: size }} aria-hidden>
      <canvas key={size} ref={canvas} className="absolute inset-0 size-full" />
      <div
        ref={fallback}
        className="absolute rounded-full"
        style={{
          display: 'none',
          inset: `${(1 - 0.74 / PAD) * 50}%`,
          background: 'radial-gradient(circle at 35% 30%, color-mix(in oklab, var(--accent-2) 40%, white), var(--accent-2) 35%, var(--accent) 80%)',
          boxShadow: '0 0 60px -10px var(--accent)'
        }}
      />
    </div>
  )
}
