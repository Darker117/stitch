// The DSP language of AI plugins' `dsp` nodes: a small, safe subset of JavaScript the text model writes per-sample
// effect code in. It is parsed once and compiled to a tree of closures — no eval, no `new Function` (the renderer's
// CSP has no 'unsafe-eval', and AudioWorklets inherit it) — so the same code runs inside the `stitch-dsp`
// AudioWorklet (fx/dsp.worklet.ts) and on the main thread for validation and the offline sound check
// (fx/sound-check.ts). No imports: the worklet bundle is this file plus the processor.
//
// A program has an `init` section (runs once: state, arrays) and a `process` section (runs for every sample:
// reads inL / inR, writes outL / outR). Guards: an op budget per block (over it → the input passes through and
// the error is reported once), loop caps, arrays only in init with bounded sizes and wrapping indexes, and any
// NaN / Infinity on the output → silence for that sample with the state reset. Nothing allocates in process.

export const DSP_LIMITS = {
  initChars: 4000,
  processChars: 6000,
  /** Knob variables per dsp node (the worklet's p0…p7 AudioParams). */
  vars: 8,
  /** Numeric slots (variables, helper state, function copies). */
  slots: 4096,
  arrays: 24,
  /** One array / delay line: at most this many seconds of audio. */
  arraySeconds: 8,
  /** All arrays and delay lines together. */
  memorySeconds: 24,
  /** A loop stops after this many steps per run (process / init). */
  loopSteps: 1024,
  initLoopSteps: 1_000_000,
  /** Average statements per sample over a block before the program is stopped. */
  opsPerSample: 4000,
  initOps: 20_000_000,
  /** Compiled syntax nodes (functions are compiled once per call site). */
  nodes: 60_000,
  /** delay(x, t) keeps this much history unless a third argument says otherwise. */
  delaySeconds: 4
}

/** The reference shown to the text model (and to people who want to read or edit a plugin's code). */
export const DSP_REFERENCE = `DSP code is a small subset of JavaScript, run for every sample.
- Inputs: inL, inR (−1…1). Write outL and outR (or just out for both). sideL, sideR = the sidechain, when something is wired to "<node>:1".
- Also readable: sampleRate, bpm, beat (song position in beats while playing, keeps counting when stopped), time (seconds), playing (1/0), PI, TAU, E.
- Knob variables: the node's number settings (e.g. "drive": 2) — read-only, they glide when knobs move.
- init runs once: declare state there (let phase = 0, const buf = new Float32Array(sampleRate * 2)); it keeps its value between samples. Variables declared in process are fresh every sample.
- Syntax: let/const, numbers, + - * / % **, == != < <= > >=, && || !, a ? b : c, if/else, for/while (max ${1024} steps per loop), = += -= *= /= ++ --, & | ^ << >>, function name(a, b) { return … } (no recursion), // comments. No strings, objects, classes, arrow functions or switch.
- Arrays only in init: new Float32Array(n) (n ≤ 8 s of audio), [1, 0, 1]. buf[i] wraps around the length (never out of range); buf.length; readAt(buf, pos) reads between samples (linear).
- Math (bare or Math.x): sin cos tan asin acos atan atan2 sinh cosh tanh exp log log2 log10 pow sqrt cbrt abs min max floor ceil round trunc sign hypot fract(x) clamp(x, lo, hi) mix(a, b, t) smoothstep(a, b, x) random() (0…1) noise() (−1…1) db(gain) gain(db) mtof(note).
- Helpers with memory (each place you call one keeps its own state, so call them once per channel — e.g. lowpass(inL, f) and lowpass(inR, f)):
  lp1(x, hz) hp1(x, hz) one-pole; lowpass / highpass / bandpass / notch / allpass(x, hz, q = 0.707); peak(x, hz, db, q = 1); lowshelf / highshelf(x, hz, db);
  delay(x, seconds) (writes x, returns x from that long ago, between samples; ≤ 4 s); follow(x, attackMs, releaseMs) envelope; smooth(x, ms) glide;
  phasor(hz) 0…1 ramp; sine(hz) tri(hz) saw(hz) square(hz, width = 0.5) −1…1.`

// ─── Errors ──────────────────────────────────────────────────────────────────

export type DspSection = 'init' | 'process'

export interface DspIssue {
  section: DspSection
  line: number
  col: number
  message: string
}

export function formatIssue(i: DspIssue): string {
  return `${i.section} line ${i.line}, col ${i.col}: ${i.message}`
}

class LangError extends Error {
  constructor(
    message: string,
    readonly pos: number
  ) {
    super(message)
  }
}

function lineCol(src: string, pos: number): { line: number; col: number } {
  let line = 1
  let col = 1
  for (let i = 0; i < pos && i < src.length; i++) {
    if (src[i] === '\n') {
      line++
      col = 1
    } else col++
  }
  return { line, col }
}

// ─── Tokens ──────────────────────────────────────────────────────────────────

interface Tok {
  k: 'num' | 'id' | 'op' | 'eof'
  v: string
  n: number
  p: number
  /** A line break before this token (statements may end there). */
  nl: boolean
}

const PUNCT = [
  '>>>=', '===', '!==', '**=', '<<=', '>>=', '>>>', '...', '&&=', '||=', '??=',
  '**', '==', '!=', '<=', '>=', '&&', '||', '??', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '=>', '?.',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '~', '&', '|', '^', '?', ':', '(', ')', '{', '}', '[', ']', ',', ';', '.'
]

const NUM_RE = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/y
const ID_RE = /[A-Za-z_$][\w$]*/y

function lex(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  let nl = false
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (c === '\n') {
      nl = true
      i++
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === ' ' || c === '﻿') {
      i++
      continue
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) throw new LangError('a /* comment is never closed with */', i)
      if (src.slice(i, end).includes('\n')) nl = true
      i = end + 2
      continue
    }
    NUM_RE.lastIndex = i
    const num = NUM_RE.exec(src)
    if (num && num[0] !== '.') {
      const text = num[0].replace(/_/g, '')
      const v = Number(text)
      if (!Number.isFinite(v)) throw new LangError(`"${num[0]}" isn't a usable number`, i)
      const after = src[i + num[0].length]
      if (after && /[A-Za-z_$]/.test(after)) throw new LangError(`"${num[0]}${after}…" — a number can't run into a name`, i)
      out.push({ k: 'num', v: num[0], n: v, p: i, nl })
      nl = false
      i += num[0].length
      continue
    }
    ID_RE.lastIndex = i
    const id = ID_RE.exec(src)
    if (id) {
      out.push({ k: 'id', v: id[0], n: 0, p: i, nl })
      nl = false
      i += id[0].length
      continue
    }
    if (c === '"' || c === "'" || c === '`') throw new LangError('strings aren’t supported in DSP code (only numbers)', i)
    // A typographic minus sign is a minus.
    if (c === '−') {
      out.push({ k: 'op', v: '-', n: 0, p: i, nl })
      nl = false
      i++
      continue
    }
    const op = PUNCT.find((p) => src.startsWith(p, i))
    if (!op) throw new LangError(`unexpected character "${c}"`, i)
    out.push({ k: 'op', v: op, n: 0, p: i, nl })
    nl = false
    i += op.length
  }
  out.push({ k: 'eof', v: '', n: 0, p: n, nl: true })
  return out
}

// ─── Syntax tree ─────────────────────────────────────────────────────────────

type Expr =
  | { k: 'num'; v: number; p: number }
  | { k: 'id'; name: string; p: number; math?: boolean }
  | { k: 'un'; op: string; a: Expr; p: number }
  | { k: 'bin'; op: string; a: Expr; b: Expr; p: number }
  | { k: 'logic'; op: '&&' | '||' | '??'; a: Expr; b: Expr; p: number }
  | { k: 'cond'; c: Expr; a: Expr; b: Expr; p: number }
  | { k: 'assign'; op: string; t: Expr; v: Expr; p: number }
  | { k: 'upd'; op: '++' | '--'; prefix: boolean; t: Expr; p: number }
  | { k: 'call'; name: string; args: Expr[]; p: number; math?: boolean }
  | { k: 'idx'; a: Expr; i: Expr; p: number }
  | { k: 'len'; a: Expr; p: number }
  | { k: 'newarr'; size: Expr | null; items: Expr[] | null; f64: boolean; p: number }
  | { k: 'fill'; a: Expr; v: Expr; p: number }
  | { k: 'seq'; list: Expr[]; p: number }

interface DeclItem {
  name: string
  init?: Expr
  p: number
}

type Stmt =
  | { k: 'decl'; kind: 'let' | 'const' | 'var'; items: DeclItem[]; p: number }
  | { k: 'expr'; e: Expr; p: number }
  | { k: 'if'; c: Expr; a: Stmt; b?: Stmt; p: number }
  | { k: 'for'; init?: Stmt; test?: Expr; update?: Expr; body: Stmt; p: number }
  | { k: 'while'; test: Expr; body: Stmt; p: number }
  | { k: 'do'; body: Stmt; test: Expr; p: number }
  | { k: 'block'; body: Stmt[]; p: number }
  | { k: 'break'; p: number }
  | { k: 'continue'; p: number }
  | { k: 'ret'; v?: Expr; p: number }
  | { k: 'func'; name: string; params: { name: string; def?: Expr }[]; body: Stmt[]; p: number; bodyStart: number; bodyEnd: number }
  | { k: 'empty'; p: number }

const RESERVED = new Set([
  'let', 'const', 'var', 'if', 'else', 'for', 'while', 'do', 'break', 'continue', 'return', 'function', 'true', 'false', 'new',
  'switch', 'case', 'default', 'class', 'try', 'catch', 'finally', 'throw', 'import', 'export', 'async', 'await', 'yield',
  'delete', 'typeof', 'instanceof', 'in', 'of', 'this', 'null', 'undefined', 'void', 'with', 'debugger', 'super', 'extends', 'static', 'enum'
])

const ARRAY_CTORS: Record<string, boolean> = { Float32Array: false, Float64Array: true, Array: true, Int32Array: true, Int16Array: true, Uint8Array: true, Uint16Array: true, Uint32Array: true, Int8Array: true }

const MATH_CONSTS: Record<string, number> = { PI: Math.PI, E: Math.E, TAU: Math.PI * 2, SQRT2: Math.SQRT2, SQRT1_2: Math.SQRT1_2, LN2: Math.LN2, LN10: Math.LN10, LOG2E: Math.LOG2E, LOG10E: Math.LOG10E }

const BIN_PREC: Record<string, number> = {
  '??': 1, '||': 2, '&&': 3, '|': 4, '^': 5, '&': 6, '==': 7, '!=': 7, '===': 7, '!==': 7,
  '<': 8, '>': 8, '<=': 8, '>=': 8, '<<': 9, '>>': 9, '>>>': 9, '+': 10, '-': 10, '*': 11, '/': 11, '%': 11, '**': 12
}

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '>>>='])

function describe(t: Tok): string {
  if (t.k === 'eof') return 'the end of the code'
  if (t.k === 'num') return `the number ${t.v}`
  return `"${t.v}"`
}

class Parser {
  private i = 0
  constructor(private readonly t: Tok[]) {}

  private peek(o = 0): Tok {
    return this.t[Math.min(this.i + o, this.t.length - 1)]
  }
  private next(): Tok {
    const t = this.t[this.i]
    if (this.i < this.t.length - 1) this.i++
    return t
  }
  private is(v: string): boolean {
    const t = this.peek()
    return (t.k === 'op' || t.k === 'id') && t.v === v
  }
  private eat(v: string): boolean {
    if (!this.is(v)) return false
    this.next()
    return true
  }
  private expect(v: string, ctx?: string): Tok {
    if (this.is(v)) return this.next()
    const t = this.peek()
    throw new LangError(`expected "${v}"${ctx ? ` ${ctx}` : ''} but found ${describe(t)}`, t.p)
  }
  private ident(what: string): Tok {
    const t = this.peek()
    if (t.k !== 'id') throw new LangError(`expected ${what} but found ${describe(t)}`, t.p)
    if (RESERVED.has(t.v)) throw new LangError(`"${t.v}" is a reserved word and can't be used as ${what}${t.v === 'in' ? ' — the input is inL / inR' : ''}`, t.p)
    return this.next()
  }
  private endStmt(): void {
    if (this.eat(';')) return
    const t = this.peek()
    if (t.k === 'eof' || (t.k === 'op' && t.v === '}') || t.nl) return
    throw new LangError(`expected ";" or a new line before ${describe(t)}`, t.p)
  }

  program(): Stmt[] {
    const out: Stmt[] = []
    while (this.peek().k !== 'eof') out.push(this.statement())
    return out
  }

  private statement(): Stmt {
    const t = this.peek()
    const p = t.p
    if (t.k === 'op') {
      if (t.v === '{') return this.block()
      if (t.v === ';') {
        this.next()
        return { k: 'empty', p }
      }
    }
    if (t.k === 'id') {
      switch (t.v) {
        case 'let':
        case 'const':
        case 'var': {
          const d = this.decl()
          this.endStmt()
          return d
        }
        case 'function':
          return this.func()
        case 'if': {
          this.next()
          this.expect('(', 'after if')
          const c = this.expr()
          this.expect(')', 'to close the if condition')
          const a = this.statement()
          const b = this.eat('else') ? this.statement() : undefined
          return { k: 'if', c, a, b, p }
        }
        case 'for':
          return this.forStmt()
        case 'while': {
          this.next()
          this.expect('(', 'after while')
          const test = this.expr()
          this.expect(')', 'to close the while condition')
          return { k: 'while', test, body: this.statement(), p }
        }
        case 'do': {
          this.next()
          const body = this.statement()
          this.expect('while', 'after a do { … } block')
          this.expect('(')
          const test = this.expr()
          this.expect(')')
          this.endStmt()
          return { k: 'do', body, test, p }
        }
        case 'break':
        case 'continue':
          this.next()
          this.endStmt()
          return { k: t.v, p }
        case 'return': {
          this.next()
          const n = this.peek()
          const v = n.k === 'eof' || n.nl || (n.k === 'op' && (n.v === ';' || n.v === '}')) ? undefined : this.expr()
          this.endStmt()
          return { k: 'ret', v, p }
        }
        case 'switch':
          throw new LangError('switch isn’t supported — use if / else if', p)
        case 'else':
          throw new LangError('"else" without an if before it', p)
        case 'class':
        case 'try':
        case 'throw':
        case 'import':
        case 'export':
        case 'async':
        case 'await':
        case 'yield':
        case 'with':
        case 'debugger':
          throw new LangError(`"${t.v}" isn’t supported in DSP code`, p)
      }
    }
    const e = this.expr()
    this.endStmt()
    return { k: 'expr', e, p }
  }

  private block(): Stmt & { k: 'block' } {
    const p = this.expect('{').p
    const body: Stmt[] = []
    while (!this.is('}')) {
      if (this.peek().k === 'eof') throw new LangError('a "{" is never closed with "}"', p)
      body.push(this.statement())
    }
    this.next()
    return { k: 'block', body, p }
  }

  private decl(): Stmt & { k: 'decl' } {
    const kw = this.next()
    const kind = kw.v as 'let' | 'const' | 'var'
    const items: DeclItem[] = []
    do {
      const t = this.peek()
      if (t.k === 'op' && (t.v === '[' || t.v === '{')) throw new LangError('destructuring isn’t supported — declare one variable at a time', t.p)
      const name = this.ident('a variable name')
      const init = this.eat('=') ? this.assign() : undefined
      if (kind === 'const' && !init && !this.is('of') && !this.is('in')) throw new LangError(`const ${name.v} needs a value (const ${name.v} = …)`, name.p)
      items.push({ name: name.v, init, p: name.p })
    } while (this.eat(','))
    return { k: 'decl', kind, items, p: kw.p }
  }

  private func(): Stmt {
    const p = this.next().p
    const name = this.ident('a function name')
    this.expect('(', `after function ${name.v}`)
    const params: { name: string; def?: Expr }[] = []
    if (!this.is(')')) {
      do {
        const n = this.ident('a parameter name')
        params.push({ name: n.v, def: this.eat('=') ? this.assign() : undefined })
      } while (this.eat(','))
    }
    this.expect(')', 'to close the parameter list')
    const b = this.block()
    const end = this.t[this.i - 1].p
    return { k: 'func', name: name.v, params, body: b.body, p, bodyStart: b.p, bodyEnd: end }
  }

  private forStmt(): Stmt {
    const p = this.next().p
    this.expect('(', 'after for')
    let init: Stmt | undefined
    if (!this.is(';')) {
      if (this.is('let') || this.is('const') || this.is('var')) {
        const d = this.decl()
        if (this.is('of') || this.is('in')) throw new LangError(`for…${this.peek().v} isn’t supported — use for (let i = 0; i < n; i++)`, this.peek().p)
        init = d
      } else init = { k: 'expr', e: this.exprList(), p: this.peek().p }
    }
    this.expect(';', 'after the for loop’s start')
    const test = this.is(';') ? undefined : this.expr()
    this.expect(';', 'after the for loop’s condition')
    const update = this.is(')') ? undefined : this.exprList()
    this.expect(')', 'to close the for loop header')
    return { k: 'for', init, test, update, body: this.statement(), p }
  }

  /** Comma-separated expressions (for-loop headers only). */
  private exprList(): Expr {
    const first = this.assign()
    if (!this.is(',')) return first
    const list = [first]
    while (this.eat(',')) list.push(this.assign())
    return { k: 'seq', list, p: first.p }
  }

  expr(): Expr {
    const e = this.assign()
    if (this.is(',')) throw new LangError('the comma operator isn’t supported here — write separate statements', this.peek().p)
    return e
  }

  private assign(): Expr {
    const left = this.cond()
    const t = this.peek()
    if (t.k === 'op' && ASSIGN_OPS.has(t.v)) {
      if (left.k !== 'id' && left.k !== 'idx') throw new LangError(`can't assign to this — only to a variable or an array element`, t.p)
      this.next()
      return { k: 'assign', op: t.v, t: left, v: this.assign(), p: t.p }
    }
    if (t.k === 'op' && (t.v === '&&=' || t.v === '||=' || t.v === '??=')) throw new LangError(`"${t.v}" isn’t supported — write x = x ${t.v.slice(0, 2)} y`, t.p)
    if (t.k === 'op' && t.v === '=>') throw new LangError('arrow functions aren’t supported — write function name(a, b) { return … }', t.p)
    return left
  }

  private cond(): Expr {
    const c = this.binary(1)
    if (!this.is('?')) return c
    const p = this.next().p
    const a = this.assign()
    this.expect(':', 'in a ? b : c')
    const b = this.assign()
    return { k: 'cond', c, a, b, p }
  }

  private binary(min: number): Expr {
    let left = this.unary()
    for (;;) {
      const t = this.peek()
      if (t.k !== 'op' && !(t.k === 'id' && (t.v === 'in' || t.v === 'instanceof'))) break
      if (t.k === 'id') throw new LangError(`"${t.v}" isn’t supported in DSP code`, t.p)
      const prec = BIN_PREC[t.v]
      if (prec === undefined || prec < min) break
      if (t.v === '**' && left.k === 'un' && !(left as { paren?: boolean }).paren) throw new LangError(`-x ** y is ambiguous — write (-x) ** y or -(x ** y)`, t.p)
      this.next()
      const right = t.v === '**' ? this.binary(prec) : this.binary(prec + 1)
      left = t.v === '&&' || t.v === '||' || t.v === '??' ? { k: 'logic', op: t.v, a: left, b: right, p: t.p } : { k: 'bin', op: t.v, a: left, b: right, p: t.p }
    }
    return left
  }

  private unary(): Expr {
    const t = this.peek()
    if (t.k === 'op' && (t.v === '-' || t.v === '+' || t.v === '!' || t.v === '~')) {
      this.next()
      return { k: 'un', op: t.v, a: this.unary(), p: t.p }
    }
    if (t.k === 'op' && (t.v === '++' || t.v === '--')) {
      this.next()
      const target = this.unary()
      if (target.k !== 'id' && target.k !== 'idx') throw new LangError(`${t.v} needs a variable`, t.p)
      return { k: 'upd', op: t.v, prefix: true, t: target, p: t.p }
    }
    if (t.k === 'id' && (t.v === 'typeof' || t.v === 'delete' || t.v === 'void' || t.v === 'await')) throw new LangError(`"${t.v}" isn’t supported in DSP code`, t.p)
    const e = this.postfix()
    return e
  }

  private postfix(): Expr {
    const e = this.call()
    const t = this.peek()
    if (t.k === 'op' && (t.v === '++' || t.v === '--') && !t.nl) {
      if (e.k !== 'id' && e.k !== 'idx') throw new LangError(`${t.v} needs a variable`, t.p)
      this.next()
      return { k: 'upd', op: t.v, prefix: false, t: e, p: t.p }
    }
    return e
  }

  private call(): Expr {
    let e = this.primary()
    for (;;) {
      const t = this.peek()
      if (t.k !== 'op') break
      if (t.v === '(') {
        if (e.k !== 'id') throw new LangError('only functions can be called', t.p)
        this.next()
        const args: Expr[] = []
        if (!this.is(')')) {
          do {
            if (this.is('...')) throw new LangError('spread (...) isn’t supported', this.peek().p)
            args.push(this.assign())
          } while (this.eat(','))
        }
        this.expect(')', `to close the call to ${e.name}(`)
        e = { k: 'call', name: e.name, args, p: e.p, math: e.math }
      } else if (t.v === '.' || t.v === '?.') {
        this.next()
        const prop = this.peek()
        if (prop.k !== 'id') throw new LangError(`expected a name after "." but found ${describe(prop)}`, prop.p)
        this.next()
        if (e.k === 'id' && e.name === 'Math' && !e.math) {
          e = { k: 'id', name: prop.v, p: e.p, math: true }
        } else if (prop.v === 'length') {
          e = { k: 'len', a: e, p: prop.p }
        } else if (prop.v === 'fill') {
          this.expect('(', 'after .fill')
          const v = this.assign()
          if (this.eat(',')) throw new LangError('.fill(value) takes one value here (it fills the whole array)', this.peek().p)
          this.expect(')', 'to close .fill(')
          e = { k: 'fill', a: e, v, p: prop.p }
        } else if (e.k === 'id' && e.name === 'console') {
          throw new LangError('console isn’t available in DSP code', e.p)
        } else {
          throw new LangError(`".${prop.v}" isn’t available — arrays only have .length and .fill(v)`, prop.p)
        }
      } else if (t.v === '[') {
        this.next()
        const i = this.expr()
        this.expect(']', 'to close the index')
        e = { k: 'idx', a: e, i, p: t.p }
      } else break
    }
    return e
  }

  private primary(): Expr {
    const t = this.peek()
    if (t.k === 'num') {
      this.next()
      return { k: 'num', v: t.n, p: t.p }
    }
    if (t.k === 'id') {
      switch (t.v) {
        case 'true':
          this.next()
          return { k: 'num', v: 1, p: t.p }
        case 'false':
          this.next()
          return { k: 'num', v: 0, p: t.p }
        case 'new': {
          this.next()
          const c = this.peek()
          if (c.k !== 'id' || !(c.v in ARRAY_CTORS)) throw new LangError(`only arrays can be created: new Float32Array(n)`, c.p)
          this.next()
          this.expect('(', `after new ${c.v}`)
          let size: Expr | null = null
          let items: Expr[] | null = null
          if (this.is('[')) items = this.arrayItems()
          else if (!this.is(')')) size = this.assign()
          if (this.is(',')) throw new LangError(`new ${c.v}(n) takes one size`, this.peek().p)
          this.expect(')', `to close new ${c.v}(`)
          return { k: 'newarr', size, items, f64: ARRAY_CTORS[c.v], p: t.p }
        }
        case 'function':
          throw new LangError('functions can’t be values — declare them with function name(a, b) { … }', t.p)
        case 'null':
        case 'undefined':
          throw new LangError(`"${t.v}" isn’t a number — use 0`, t.p)
        case 'this':
          throw new LangError('"this" isn’t available in DSP code', t.p)
      }
      if (t.v === 'Array' && this.peek(1).v === '(') throw new LangError('write new Float32Array(n) to make an array', t.p)
      if (RESERVED.has(t.v)) throw new LangError(`"${t.v}" isn’t supported here${t.v === 'in' ? ' — the input is inL / inR' : ''}`, t.p)
      this.next()
      return { k: 'id', name: t.v, p: t.p }
    }
    if (t.k === 'op') {
      if (t.v === '(') {
        this.next()
        const e = this.expr()
        this.expect(')', 'to close "("')
        if (this.is('=>')) throw new LangError('arrow functions aren’t supported — write function name(a, b) { return … }', this.peek().p)
        return Object.assign(e, { paren: true })
      }
      if (t.v === '[') {
        const items = this.arrayItems()
        return { k: 'newarr', size: null, items, f64: true, p: t.p }
      }
      if (t.v === '{') throw new LangError('objects aren’t supported in DSP code — use separate variables or arrays', t.p)
    }
    throw new LangError(`unexpected ${describe(t)}`, t.p)
  }

  private arrayItems(): Expr[] {
    this.expect('[')
    const items: Expr[] = []
    if (!this.is(']')) {
      do {
        if (this.is(']')) break
        items.push(this.assign())
      } while (this.eat(','))
    }
    this.expect(']', 'to close the array')
    return items
  }
}

function parse(src: string): Stmt[] {
  return new Parser(lex(src)).program()
}

// ─── Source shapes ───────────────────────────────────────────────────────────

export interface DspSource {
  init?: string
  process: string
}

/**
 * One piece of code in the "whole program" shape some models write — top-level statements plus
 * `function process() { … }` (and maybe `function init() { … }`) — split into init / process. Code without a
 * process function is all process.
 */
export function splitProgram(code: string): DspSource {
  let stmts: Stmt[]
  try {
    stmts = parse(code)
  } catch {
    return { process: code }
  }
  const proc = stmts.find((s): s is Stmt & { k: 'func' } => s.k === 'func' && s.name === 'process')
  if (!proc) return { process: code }
  const init = stmts.find((s): s is Stmt & { k: 'func' } => s.k === 'func' && s.name === 'init')
  const cut = (src: string, drop: { p: number; bodyEnd: number }[]): string => {
    let out = ''
    let at = 0
    for (const d of [...drop].sort((a, b) => a.p - b.p)) {
      out += src.slice(at, d.p)
      at = d.bodyEnd + 1
    }
    return (out + src.slice(at)).trim()
  }
  const body = (f: { bodyStart: number; bodyEnd: number }): string => code.slice(f.bodyStart + 1, f.bodyEnd).replace(/^\s*\n/, '').trimEnd()
  const rest = cut(code, init ? [proc, init] : [proc])
  const initText = [rest, init ? body(init) : ''].filter(Boolean).join('\n')
  return { init: initText || undefined, process: body(proc) }
}

// ─── Compiling ───────────────────────────────────────────────────────────────

type NumF = () => number
type St = () => number
/** Statement results. */
const NEXT = 0
const BREAK = 1
const CONTINUE = 2
const RETURN = 3

interface CNum {
  t: 'num'
  f: NumF
  /** Folded constant. */
  c?: number
}
interface CArr {
  t: 'arr'
  slot: number
}
type CVal = CNum | CArr

interface FnDef {
  name: string
  params: { name: string; def?: Expr }[]
  body: Stmt[]
  scope: Scope
  p: number
  section: DspSection
}

type Binding =
  | { kind: 'num'; slot: number; ro?: string; konst?: number; written?: boolean }
  | { kind: 'arr'; slot: number; ro?: string }
  | { kind: 'fn'; fn: FnDef }

class Scope {
  readonly vars = new Map<string, Binding>()
  constructor(readonly parent?: Scope) {}
  find(name: string): Binding | undefined {
    for (let s: Scope | undefined = this; s; s = s.parent) {
      const b = s.vars.get(name)
      if (b) return b
    }
    return undefined
  }
  names(): string[] {
    const out: string[] = []
    for (let s: Scope | undefined = this; s; s = s.parent) out.push(...s.vars.keys())
    return out
  }
}

// Fixed slots.
const IN_L = 0
const IN_R = 1
const OUT_L = 2
const OUT_R = 3
const SIDE_L = 4
const SIDE_R = 5
const SR = 6
const BPM = 7
const BEAT = 8
const TIME = 9
const PLAYING = 10
const OUT = 11
const RET0 = 12
const FIRST_FREE = 13

const RUNTIME_NAMES: Record<string, number> = { inL: IN_L, inR: IN_R, sideL: SIDE_L, sideR: SIDE_R, outL: OUT_L, outR: OUT_R, out: OUT, sampleRate: SR, bpm: BPM, beat: BEAT, time: TIME, playing: PLAYING }
const WRITABLE_RUNTIME = new Set(['inL', 'inR', 'sideL', 'sideR', 'outL', 'outR', 'out'])
/**
 * Names nothing may redeclare: the inputs / outputs and the sample rate. Everything else built in (mix, gain, delay,
 * time, beat…) can be shadowed by a knob variable, a variable or a function of the program's own, as in JS.
 */
const FIXED_NAMES = new Set(['inL', 'inR', 'sideL', 'sideR', 'outL', 'outR', 'out', 'sampleRate'])

/** Thrown (never allocated) when a block runs over its budget. */
const BUDGET = { budget: true }

interface Rt {
  ops: number
  limit: number
  rng: number
  loopCaps: number
  loopCapPos: number
  loopCapSection: DspSection
  /** Floats allocated by arrays and delay lines. */
  memory: number
  memoryCap: number
  memoryHit: boolean
  /** What init had to adjust (handed out as the program's notes). */
  notes: string[]
}

/** Pure helpers by name: arity and implementation. */
const PURE: Record<string, { min: number; max: number; f: (...a: number[]) => number }> = {
  sin: { min: 1, max: 1, f: Math.sin },
  cos: { min: 1, max: 1, f: Math.cos },
  tan: { min: 1, max: 1, f: Math.tan },
  asin: { min: 1, max: 1, f: Math.asin },
  acos: { min: 1, max: 1, f: Math.acos },
  atan: { min: 1, max: 1, f: Math.atan },
  sinh: { min: 1, max: 1, f: Math.sinh },
  cosh: { min: 1, max: 1, f: Math.cosh },
  tanh: { min: 1, max: 1, f: Math.tanh },
  asinh: { min: 1, max: 1, f: Math.asinh },
  acosh: { min: 1, max: 1, f: Math.acosh },
  atanh: { min: 1, max: 1, f: Math.atanh },
  exp: { min: 1, max: 1, f: Math.exp },
  expm1: { min: 1, max: 1, f: Math.expm1 },
  log: { min: 1, max: 1, f: Math.log },
  log1p: { min: 1, max: 1, f: Math.log1p },
  log2: { min: 1, max: 1, f: Math.log2 },
  log10: { min: 1, max: 1, f: Math.log10 },
  sqrt: { min: 1, max: 1, f: Math.sqrt },
  cbrt: { min: 1, max: 1, f: Math.cbrt },
  abs: { min: 1, max: 1, f: Math.abs },
  floor: { min: 1, max: 1, f: Math.floor },
  ceil: { min: 1, max: 1, f: Math.ceil },
  round: { min: 1, max: 1, f: Math.round },
  trunc: { min: 1, max: 1, f: Math.trunc },
  sign: { min: 1, max: 1, f: Math.sign },
  fround: { min: 1, max: 1, f: Math.fround },
  atan2: { min: 2, max: 2, f: Math.atan2 },
  pow: { min: 2, max: 2, f: Math.pow },
  hypot: { min: 2, max: 4, f: Math.hypot },
  min: { min: 1, max: 8, f: Math.min },
  max: { min: 1, max: 8, f: Math.max },
  fract: { min: 1, max: 1, f: (x) => x - Math.floor(x) },
  clamp: { min: 3, max: 3, f: (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x) },
  mix: { min: 3, max: 3, f: (a, b, t) => a + (b - a) * t },
  lerp: { min: 3, max: 3, f: (a, b, t) => a + (b - a) * t },
  smoothstep: {
    min: 3,
    max: 3,
    f: (a, b, x) => {
      const t = b === a ? (x < a ? 0 : 1) : Math.min(1, Math.max(0, (x - a) / (b - a)))
      return t * t * (3 - 2 * t)
    }
  },
  db: { min: 1, max: 1, f: (g) => Math.max(-120, 20 * Math.log10(Math.abs(g) || 1e-6)) },
  gainToDb: { min: 1, max: 1, f: (g) => Math.max(-120, 20 * Math.log10(Math.abs(g) || 1e-6)) },
  gain: { min: 1, max: 1, f: (d) => Math.pow(10, d / 20) },
  dbToGain: { min: 1, max: 1, f: (d) => Math.pow(10, d / 20) },
  mtof: { min: 1, max: 1, f: (n) => 440 * Math.pow(2, (n - 69) / 12) },
  ftom: { min: 1, max: 1, f: (hz) => 69 + 12 * Math.log2(Math.max(1e-6, hz) / 440) }
}

/** Helpers that keep state per call site: [min args, max args]. */
const STATEFUL: Record<string, [number, number]> = {
  lp1: [2, 2],
  hp1: [2, 2],
  lowpass: [2, 3],
  highpass: [2, 3],
  bandpass: [2, 3],
  notch: [2, 3],
  allpass: [2, 3],
  peak: [3, 4],
  lowshelf: [3, 4],
  highshelf: [3, 4],
  delay: [2, 3],
  follow: [3, 3],
  smooth: [2, 2],
  phasor: [1, 1],
  sine: [1, 2],
  tri: [1, 1],
  saw: [1, 1],
  square: [1, 2],
  random: [0, 0],
  noise: [0, 0],
  readAt: [2, 2]
}

const HINTS: Record<string, string> = {
  in: 'the input is inL / inR',
  input: 'the input is inL / inR',
  inputL: 'the input is inL / inR',
  inputR: 'the input is inL / inR',
  left: 'the input is inL / inR',
  right: 'the input is inL / inR',
  x: 'the input is inL / inR',
  sample: 'the input is inL / inR',
  output: 'write outL / outR',
  outputL: 'write outL / outR',
  outputR: 'write outL / outR',
  sr: 'use sampleRate',
  fs: 'use sampleRate',
  samplerate: 'use sampleRate',
  SAMPLE_RATE: 'use sampleRate',
  sample_rate: 'use sampleRate',
  tempo: 'use bpm',
  BPM: 'use bpm',
  pi: 'use PI',
  twoPi: 'use TAU',
  TWO_PI: 'use TAU',
  NaN: 'NaN isn’t allowed',
  console: 'console isn’t available',
  Math: 'call Math functions, e.g. Math.sin(x)'
}

const BIQ = { lowpass: 0, highpass: 1, bandpass: 2, notch: 3, allpass: 4, peak: 5, lowshelf: 6, highshelf: 7 } as const

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 9
  const d = Array.from({ length: a.length + 1 }, (_, i) => i)
  for (let j = 1; j <= b.length; j++) {
    let prev = d[0]
    d[0] = j
    for (let i = 1; i <= a.length; i++) {
      const tmp = d[i]
      d[i] = Math.min(d[i] + 1, d[i - 1] + 1, prev + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1))
      prev = tmp
    }
  }
  return d[a.length]
}

function suggest(name: string, candidates: Iterable<string>): string | undefined {
  let best: string | undefined
  let dist = name.length <= 3 ? 1 : 2
  for (const c of candidates) {
    if (c === name) continue
    const e = editDistance(name, c)
    if (e <= dist) {
      best = c
      dist = e - 1
    }
  }
  return best
}

export interface DspCompileOptions {
  /** Knob variables, in slot order (p0, p1…). */
  vars: string[]
  sampleRate: number
  /** Process statements per sample on average (default DSP_LIMITS.opsPerSample). */
  opsPerSample?: number
}

export interface DspStats {
  /** Samples whose output was NaN / Infinity (each one reset the state). */
  nan: number
  /** Time (s) of the first one. */
  nanAt: number
  /** Loops stopped at their step cap. */
  loopCaps: number
  loopCapWhere?: string
}

/** One runnable instance of a compiled program (own state). */
export interface DspProgram {
  readonly vars: string[]
  readonly usesSide: boolean
  /** Floats held by arrays and delay lines. */
  readonly memory: number
  /** Fatal: the program stopped (over budget / init failed). The input then passes through. */
  error: string | null
  readonly stats: DspStats
  /** Things init had to adjust (an array made smaller…). */
  readonly notes: string[]
  /** Run init once. Returns the error when it failed. */
  init(): string | null
  setVar(i: number, v: number): void
  /** Re-anchor the song clock: `beat` at the next sample, the tempo, and whether the song is playing. */
  setClock(bpm: number, beat: number, playing: boolean): void
  readonly beat: number
  /**
   * Process `n` frames. `vars[i]` = the knob variable's values (length 1 = constant for the block). Inputs may be
   * null (silence). Never allocates.
   */
  process(n: number, inL: ArrayLike<number> | null, inR: ArrayLike<number> | null, sideL: ArrayLike<number> | null, sideR: ArrayLike<number> | null, outL: Float32Array | number[], outR: Float32Array | number[], vars?: ArrayLike<ArrayLike<number>>): void
}

export interface DspCompileResult {
  ok: boolean
  errors: DspIssue[]
  /** Not fatal: things that look like mistakes. */
  warnings: DspIssue[]
  program?: DspProgram
}

interface CompileError {
  message: string
  pos: number
  section: DspSection
}

/** Parse and compile a program into a fresh instance. Errors carry line / column per section. */
export function compileDsp(src: DspSource, opts: DspCompileOptions): DspCompileResult {
  const errors: DspIssue[] = []
  const warnings: DspIssue[] = []
  const sources: Record<DspSection, string> = { init: src.init ?? '', process: src.process ?? '' }
  const issue = (section: DspSection, pos: number, message: string): DspIssue => ({ section, ...lineCol(sources[section], pos), message })
  if (sources.init.length > DSP_LIMITS.initChars) errors.push({ section: 'init', line: 1, col: 1, message: `init is ${sources.init.length} characters — keep it under ${DSP_LIMITS.initChars}` })
  if (sources.process.length > DSP_LIMITS.processChars) errors.push({ section: 'process', line: 1, col: 1, message: `process is ${sources.process.length} characters — keep it under ${DSP_LIMITS.processChars}` })
  if (!sources.process.trim()) errors.push({ section: 'process', line: 1, col: 1, message: 'process is empty — it must set outL and outR from inL and inR' })
  if (errors.length) return { ok: false, errors, warnings }
  const asts: Record<DspSection, Stmt[]> = { init: [], process: [] }
  for (const s of ['init', 'process'] as const) {
    try {
      asts[s] = parse(sources[s])
    } catch (e) {
      if (e instanceof LangError) errors.push(issue(s, e.pos, e.message))
      else throw e
    }
  }
  if (errors.length) return { ok: false, errors, warnings }
  for (const w of stateInProcess(asts.process)) warnings.push(issue('process', w.pos, w.message))
  const c = new Compiler(opts)
  c.whereOf = (section, pos) => `${section} line ${lineCol(sources[section], pos).line}`
  const prog = c.build(asts.init, asts.process)
  for (const e of c.errors) errors.push(issue(e.section, e.pos, e.message))
  for (const w of c.warnings) warnings.push(issue(w.section, w.pos, w.message))
  if (errors.length || !prog) return { ok: false, errors: errors.slice(0, 12), warnings }
  prog.whereOf = c.whereOf
  return { ok: true, errors, warnings, program: prog }
}

/**
 * The classic slip: state (a phase, a counter, a filter memory) declared in process, so it starts over every
 * sample. Flags top-level process variables with a plain number start that are stepped (+=, ++…) outside loops
 * and whose names say they're meant to last.
 */
function stateInProcess(stmts: Stmt[]): { pos: number; message: string }[] {
  const starts = new Map<string, number>()
  for (const s of stmts) if (s.k === 'decl') for (const it of s.items) if (it.init?.k === 'num' || (it.init?.k === 'un' && it.init.a.k === 'num')) starts.set(it.name, it.p)
  const out: { pos: number; message: string }[] = []
  const stateful = /phase|count|pos|idx|index|env|state|last|prev|hold|held|timer|ptr|write|read|lfo|z1|y1|x1|mem|acc|ramp/i
  const visit = (e: Expr | undefined): void => {
    if (!e) return
    if ((e.k === 'assign' && e.op !== '=') || e.k === 'upd') {
      const t = e.t
      if (t.k === 'id' && starts.has(t.name) && stateful.test(t.name) && !out.some((o) => o.pos === starts.get(t.name)))
        out.push({ pos: starts.get(t.name)!, message: `"${t.name}" is declared in process, so it starts over every sample — declare it in init to keep its value between samples` })
    }
    if (e.k === 'assign') visit(e.v)
  }
  const walk = (s: Stmt): void => {
    if (s.k === 'expr') visit(s.e)
    else if (s.k === 'if') {
      walk(s.a)
      if (s.b) walk(s.b)
    } else if (s.k === 'block') s.body.forEach(walk)
  }
  stmts.forEach(walk)
  return out
}

/** Just the errors (and warnings) of a program, for linting while editing. */
export function lintDsp(src: DspSource, vars: string[], sampleRate = 48000): { errors: DspIssue[]; warnings: DspIssue[] } {
  const r = compileDsp(src, { vars, sampleRate })
  return { errors: r.errors, warnings: r.warnings }
}

/** Names a program reads that aren't declared anywhere (the candidates for knob variables). */
export function freeNames(src: DspSource): string[] {
  const out = new Set<string>()
  const declared = new Set<string>()
  const walkE = (e: Expr | undefined): void => {
    if (!e) return
    switch (e.k) {
      case 'id':
        if (!e.math) out.add(e.name)
        break
      case 'un':
        walkE(e.a)
        break
      case 'bin':
      case 'logic':
        walkE(e.a)
        walkE(e.b)
        break
      case 'cond':
        walkE(e.c)
        walkE(e.a)
        walkE(e.b)
        break
      case 'assign':
        walkE(e.t)
        walkE(e.v)
        break
      case 'upd':
        walkE(e.t)
        break
      case 'call':
        e.args.forEach(walkE)
        break
      case 'idx':
        walkE(e.a)
        walkE(e.i)
        break
      case 'len':
        walkE(e.a)
        break
      case 'newarr':
        walkE(e.size ?? undefined)
        e.items?.forEach(walkE)
        break
      case 'fill':
        walkE(e.a)
        walkE(e.v)
        break
      case 'seq':
        e.list.forEach(walkE)
        break
    }
  }
  const walkS = (s: Stmt | undefined): void => {
    if (!s) return
    switch (s.k) {
      case 'decl':
        for (const it of s.items) {
          declared.add(it.name)
          walkE(it.init)
        }
        break
      case 'expr':
        walkE(s.e)
        break
      case 'if':
        walkE(s.c)
        walkS(s.a)
        walkS(s.b)
        break
      case 'for':
        walkS(s.init)
        walkE(s.test)
        walkE(s.update)
        walkS(s.body)
        break
      case 'while':
      case 'do':
        walkE(s.test)
        walkS(s.body)
        break
      case 'block':
        s.body.forEach(walkS)
        break
      case 'ret':
        walkE(s.v)
        break
      case 'func':
        declared.add(s.name)
        for (const p of s.params) {
          declared.add(p.name)
          walkE(p.def)
        }
        s.body.forEach(walkS)
        break
    }
  }
  for (const text of [src.init ?? '', src.process]) {
    try {
      parse(text).forEach(walkS)
    } catch {
      /* syntax errors are reported by compileDsp */
    }
  }
  // Names used as values (a knob may be called "mix" or "time": that's a variable, not the helper / the clock).
  return [...out].filter((n) => !declared.has(n) && !FIXED_NAMES.has(n) && !(n in MATH_CONSTS) && n !== 'Infinity' && n !== 'Math')
}

class Compiler {
  readonly errors: CompileError[] = []
  readonly warnings: CompileError[] = []
  /** "init line 3" for a position (set by compileDsp, which has the sources). */
  whereOf?: (s: DspSection, p: number) => string
  private readonly S: Float64Array
  private readonly A: (Float32Array | Float64Array)[] = []
  private nSlots = FIRST_FREE
  private nodes = 0
  private section: DspSection = 'init'
  private readonly rt: Rt
  private readonly fnStack: FnDef[] = []
  private readonly sr: number
  private readonly vars: string[]
  private readonly varSlots: number[] = []
  private usesSide = false
  private readonly writes = { L: false, R: false, out: false }
  /** Inside a function body: where `return` writes. */
  private retSlot = -1
  private loopDepth = 0
  /** Slots that hold folded constants (const declarations with constant values). */

  constructor(private readonly opts: DspCompileOptions) {
    this.sr = opts.sampleRate > 0 ? opts.sampleRate : 48000
    this.S = new Float64Array(DSP_LIMITS.slots)
    this.vars = opts.vars.slice(0, DSP_LIMITS.vars)
    this.rt = { ops: 0, limit: Infinity, rng: 0x2f6b9a1d, loopCaps: 0, loopCapPos: 0, loopCapSection: 'process', memory: 0, memoryCap: Math.round(DSP_LIMITS.memorySeconds * this.sr), memoryHit: false, notes: [] }
  }

  private err(message: string, pos: number): void {
    if (this.errors.length < 16) this.errors.push({ message, pos, section: this.section })
  }
  private warn(message: string, pos: number): void {
    if (this.warnings.length < 8 && !this.warnings.some((w) => w.message === message)) this.warnings.push({ message, pos, section: this.section })
  }

  private alloc(n: number, pos: number): number {
    const s = this.nSlots
    if (s + n > DSP_LIMITS.slots) {
      this.err(`too many variables and helpers (over ${DSP_LIMITS.slots} values) — simplify the code`, pos)
      throw new LangError('', pos)
    }
    this.nSlots += n
    return s
  }

  private arraySlot(pos: number): number {
    if (this.A.length >= DSP_LIMITS.arrays) {
      this.err(`too many arrays and delay lines (max ${DSP_LIMITS.arrays})`, pos)
      throw new LangError('', pos)
    }
    this.A.push(new Float32Array(1))
    return this.A.length - 1
  }

  private count(pos: number): void {
    if (++this.nodes > DSP_LIMITS.nodes) {
      this.err('the code is too large once functions are expanded — use fewer nested function calls', pos)
      throw new LangError('', pos)
    }
  }

  build(initAst: Stmt[], processAst: Stmt[]): (DspProgram & { whereOf?: (s: DspSection, p: number) => string }) | null {
    const S = this.S
    S[SR] = this.sr
    S[BPM] = 120
    const global = new Scope()
    for (const [name, slot] of Object.entries(RUNTIME_NAMES)) {
      const ro = WRITABLE_RUNTIME.has(name) ? undefined : `${name} is provided by the studio (read-only)`
      global.vars.set(name, { kind: 'num', slot, ro })
    }
    for (const v of this.vars) {
      if (!/^[A-Za-z_$][\w$]*$/.test(v) || RESERVED.has(v) || FIXED_NAMES.has(v) || v in MATH_CONSTS) {
        this.section = 'process'
        this.err(`"${v}" can't be a knob variable (${FIXED_NAMES.has(v) ? 'the studio provides it' : 'it’s a reserved name'}) — rename the setting`, 0)
        this.varSlots.push(this.alloc(1, 0))
        continue
      }
      const slot = this.alloc(1, 0)
      this.varSlots.push(slot)
      global.vars.set(v, { kind: 'num', slot, ro: `${v} is a knob (read-only) — copy it first: let ${v}2 = ${v}` })
    }
    const initScope = new Scope(global)
    this.section = 'init'
    const initSt = this.stmtList(initAst, initScope, true)
    const procScope = new Scope(initScope)
    this.section = 'process'
    const procSt = this.stmtList(processAst, procScope, true)
    if (!this.errors.length && !this.writes.L && !this.writes.R && !this.writes.out) this.err('process never sets outL / outR — write the result, e.g. outL = y; outR = y', 0)
    if (this.errors.length) return null
    const used = this.nSlots
    const rt = this.rt
    const A = this.A
    const vars = this.vars
    const varSlots = this.varSlots
    const nv = varSlots.length
    const knobNow = new Float64Array(nv)
    const mode = this.writes.L && this.writes.R ? 0 : this.writes.L ? 1 : this.writes.R ? 2 : 3
    const opsPerSample = this.opts.opsPerSample ?? DSP_LIMITS.opsPerSample
    const dt = 1 / this.sr
    let snapshot: Float64Array | null = null
    let beat = 0
    let bpm = 120
    let beatStep = 120 / 60 / this.sr
    let playingNow = 0
    let time = 0
    let lastScan = -1
    let block = 0
    const stats: DspStats = { nan: 0, nanAt: 0, loopCaps: 0 }
    const notes = rt.notes
    const self = this
    const clean = (): void => {
      if (snapshot) S.set(snapshot)
      for (let v = 0; v < nv; v++) S[varSlots[v]] = knobNow[v]
      S[BPM] = bpm
      S[PLAYING] = playingNow
      // Arrays keep their contents (wavetables…) minus whatever went bad.
      if (lastScan !== block) {
        lastScan = block
        for (const a of A)
          for (let i = 0; i < a.length; i++) {
            const x = a[i]
            if (x - x !== 0) a[i] = 0
          }
      }
    }
    const prog: DspProgram & { whereOf?: (s: DspSection, p: number) => string } = {
      vars,
      usesSide: this.usesSide,
      get memory() {
        return rt.memory
      },
      error: null,
      stats,
      notes,
      get beat() {
        return beat
      },
      init() {
        rt.ops = 0
        rt.limit = DSP_LIMITS.initOps
        try {
          initSt()
        } catch (e) {
          prog.error = e === BUDGET ? `init does too much work (over ${DSP_LIMITS.initOps.toLocaleString('en-US')} steps) — make its loops shorter` : `init failed: ${e instanceof Error ? e.message : String(e)}`
          return prog.error
        }
        if (rt.memoryHit) notes.push(`arrays asked for more than ${DSP_LIMITS.memorySeconds} s of audio in total — some were made smaller`)
        snapshot = S.slice(0, used)
        return null
      },
      setVar(i, v) {
        if (i < 0 || i >= nv) return
        knobNow[i] = Number.isFinite(v) ? v : 0
        S[varSlots[i]] = knobNow[i]
      },
      setClock(t, b, playing) {
        bpm = Number.isFinite(t) && t > 0 ? t : 120
        S[BPM] = bpm
        beatStep = bpm / 60 / self.sr
        if (Number.isFinite(b)) beat = b
        playingNow = playing ? 1 : 0
        S[PLAYING] = playingNow
      },
      process(n, inL, inR, sideL, sideR, outL, outR, vv) {
        block++
        if (prog.error) {
          for (let i = 0; i < n; i++) {
            outL[i] = inL ? inL[i] : 0
            outR[i] = inR ? inR[i] : inL ? inL[i] : 0
          }
          return
        }
        rt.limit = rt.ops + n * opsPerSample
        let i = 0
        try {
          for (; i < n; i++) {
            const l0 = inL ? inL[i] : 0
            S[IN_L] = l0
            S[IN_R] = inR ? inR[i] : l0
            if (sideL) {
              const s0 = sideL[i]
              S[SIDE_L] = s0
              S[SIDE_R] = sideR ? sideR[i] : s0
            } else {
              S[SIDE_L] = 0
              S[SIDE_R] = 0
            }
            if (vv)
              for (let v = 0; v < nv; v++) {
                const a = vv[v]
                if (!a) continue
                const x = a.length > 1 ? a[i] : a[0]
                knobNow[v] = x
                S[varSlots[v]] = x
              }
            S[OUT_L] = 0
            S[OUT_R] = 0
            S[OUT] = 0
            S[BEAT] = beat
            S[TIME] = time
            procSt()
            beat += beatStep
            time += dt
            let l: number
            let r: number
            if (mode === 0) {
              l = S[OUT_L]
              r = S[OUT_R]
            } else if (mode === 1) l = r = S[OUT_L]
            else if (mode === 2) l = r = S[OUT_R]
            else l = r = S[OUT]
            if (l - l !== 0 || r - r !== 0) {
              if (!stats.nan) stats.nanAt = time
              stats.nan++
              l = 0
              r = 0
              clean()
            }
            outL[i] = l
            outR[i] = r
          }
        } catch (e) {
          prog.error =
            e === BUDGET
              ? `too much work per sample (over ${opsPerSample} steps on average) — use fewer or shorter loops`
              : `stopped: ${e instanceof Error ? e.message : String(e)}`
          for (; i < n; i++) {
            outL[i] = inL ? inL[i] : 0
            outR[i] = inR ? inR[i] : inL ? inL[i] : 0
          }
        }
        if (rt.loopCaps) {
          stats.loopCaps += rt.loopCaps
          rt.loopCaps = 0
          stats.loopCapWhere = prog.whereOf?.(rt.loopCapSection, rt.loopCapPos)
        }
      }
    }
    return prog
  }

  // ─── Statements ────────────────────────────────────────────────────────────

  /** A statement list in its own scope (function declarations hoisted). */
  private stmtList(list: Stmt[], scope: Scope, top = false): St {
    for (const s of list)
      if (s.k === 'func') {
        if (scope.vars.has(s.name)) this.err(`function ${s.name} is declared twice`, s.p)
        if (FIXED_NAMES.has(s.name) || s.name in MATH_CONSTS) this.err(`"${s.name}" is built in — give your function another name`, s.p)
        // A function of the program's own may replace a helper of the same name (clamp, mix…).
        scope.vars.set(s.name, { kind: 'fn', fn: { name: s.name, params: s.params, body: s.body, scope, p: s.p, section: this.section } })
      }
    void top
    const out: St[] = []
    for (const s of list) {
      if (s.k === 'func' || s.k === 'empty') continue
      try {
        out.push(this.stmt(s, scope))
      } catch (e) {
        if (!(e instanceof LangError)) throw e
        if (e.message) this.err(e.message, e.pos)
      }
    }
    return seq(out, this.rt)
  }

  private stmt(s: Stmt, scope: Scope): St {
    this.count(s.p)
    const rt = this.rt
    switch (s.k) {
      case 'decl':
        return seq(
          s.items.map((it) => this.decl(s.kind, it, scope)),
          rt
        )
      case 'expr': {
        const e = s.e
        // A bare array fill / whole statement.
        if (e.k === 'fill') {
          const f = this.fill(e, scope)
          return () => {
            if (++rt.ops > rt.limit) throw BUDGET
            f()
            return NEXT
          }
        }
        const f = this.num(e, scope)
        return () => {
          if (++rt.ops > rt.limit) throw BUDGET
          f()
          return NEXT
        }
      }
      case 'if': {
        const c = this.truth(s.c, scope)
        const a = this.stmt(s.a, new Scope(scope))
        const b = s.b ? this.stmt(s.b, new Scope(scope)) : null
        if (b)
          return () => {
            if (++rt.ops > rt.limit) throw BUDGET
            return c() ? a() : b()
          }
        return () => {
          if (++rt.ops > rt.limit) throw BUDGET
          return c() ? a() : NEXT
        }
      }
      case 'block':
        return this.stmtList(s.body, new Scope(scope))
      case 'for': {
        const fs = new Scope(scope)
        const init = s.init ? this.stmt(s.init, fs) : null
        const test = s.test ? this.truth(s.test, fs) : null
        const update = s.update ? this.num(s.update, fs) : null
        this.loopDepth++
        const body = this.stmt(s.body, new Scope(fs))
        this.loopDepth--
        return this.loop(s.p, init, test, body, update, false)
      }
      case 'while': {
        const test = this.truth(s.test, scope)
        this.loopDepth++
        const body = this.stmt(s.body, new Scope(scope))
        this.loopDepth--
        return this.loop(s.p, null, test, body, null, false)
      }
      case 'do': {
        this.loopDepth++
        const body = this.stmt(s.body, new Scope(scope))
        this.loopDepth--
        const test = this.truth(s.test, scope)
        return this.loop(s.p, null, test, body, null, true)
      }
      case 'break':
      case 'continue': {
        if (!this.loopDepth) throw new LangError(`${s.k} outside a loop`, s.p)
        const code = s.k === 'break' ? BREAK : CONTINUE
        return () => code
      }
      case 'ret': {
        if (this.retSlot < 0) {
          // return in process / init: end this section's run (for this sample).
          if (s.v) this.warn('a value returned from process is ignored — set outL / outR instead', s.p)
          const v = s.v ? this.num(s.v, scope) : null
          return () => {
            v?.()
            return RETURN
          }
        }
        const S = this.S
        const slot = this.retSlot
        if (!s.v) return () => ((S[slot] = 0), RETURN)
        const v = this.num(s.v, scope)
        return () => {
          S[slot] = v()
          return RETURN
        }
      }
      case 'func':
      case 'empty':
        return () => NEXT
    }
  }

  private loop(pos: number, init: St | null, test: (() => boolean) | null, body: St, update: NumF | null, doWhile: boolean): St {
    const rt = this.rt
    const cap = this.section === 'init' ? DSP_LIMITS.initLoopSteps : DSP_LIMITS.loopSteps
    const section = this.section
    return () => {
      if (++rt.ops > rt.limit) throw BUDGET
      if (init) init()
      let n = 0
      for (;;) {
        if (!(doWhile && n === 0) && test && !test()) break
        if (++n > cap) {
          rt.loopCaps++
          rt.loopCapPos = pos
          rt.loopCapSection = section
          break
        }
        if (++rt.ops > rt.limit) throw BUDGET
        const c = body()
        if (c === BREAK) break
        if (c === RETURN) return RETURN
        if (update) update()
      }
      return NEXT
    }
  }

  private decl(kind: 'let' | 'const' | 'var', it: DeclItem, scope: Scope): St {
    const rt = this.rt
    const S = this.S
    if (scope.vars.has(it.name) && kind !== 'var') throw new LangError(`"${it.name}" is already declared here`, it.p)
    if (FIXED_NAMES.has(it.name)) throw new LangError(`"${it.name}" is provided by the studio — ${it.name.startsWith('out') ? `assign it without let: ${it.name} = …` : 'pick another name'}`, it.p)
    if (it.name in MATH_CONSTS) throw new LangError(`"${it.name}" is a built-in constant — pick another name`, it.p)
    if (this.vars.includes(it.name)) throw new LangError(`"${it.name}" is a knob variable — pick another name for this variable`, it.p)
    const init = it.init
    // Arrays.
    if (init && (init.k === 'newarr' || (init.k === 'fill' && init.a.k === 'newarr'))) {
      if (this.section === 'process') throw new LangError('arrays can only be created in init (nothing may allocate while audio runs) — declare it in init and reuse it here', init.p)
      const slot = this.arraySlot(it.p)
      const make = this.newArray(init.k === 'fill' ? (init.a as Expr & { k: 'newarr' }) : init, slot, scope)
      const fill = init.k === 'fill' ? this.num(init.v, scope) : null
      scope.vars.set(it.name, { kind: 'arr', slot, ro: kind === 'const' ? `${it.name} is const` : undefined })
      const A = this.A
      return () => {
        if (++rt.ops > rt.limit) throw BUDGET
        make()
        if (fill) A[slot].fill(fill())
        return NEXT
      }
    }
    if (init && init.k === 'id') {
      const b = scope.find(init.name)
      if (b?.kind === 'arr') {
        scope.vars.set(it.name, { kind: 'arr', slot: b.slot, ro: kind === 'const' ? `${it.name} is const` : b.ro })
        return () => NEXT
      }
    }
    let f: NumF | null = null
    try {
      f = init ? this.num(init, scope) : null
    } catch (e) {
      // Still declare it, so later lines don't pile up "not defined" errors about it.
      if (e instanceof LangError && !scope.vars.has(it.name)) scope.vars.set(it.name, { kind: 'num', slot: this.alloc(1, it.p) })
      throw e
    }
    const c = f ? this.lastConst : undefined
    const slot = this.alloc(1, it.p)
    const binding: Binding = { kind: 'num', slot, ro: kind === 'const' ? `${it.name} is const — declare it with let to change it` : undefined, konst: kind === 'const' ? c : undefined }
    // Bind after compiling the initializer (JS: the name isn't usable in its own initializer).
    scope.vars.set(it.name, binding)
    if (!f) return () => ((S[slot] = 0), NEXT)
    return () => {
      if (++rt.ops > rt.limit) throw BUDGET
      S[slot] = f()
      return NEXT
    }
  }

  private newArray(e: Expr & { k: 'newarr' }, slot: number, scope: Scope): () => void {
    const A = this.A
    const rt = this.rt
    const max = Math.round(DSP_LIMITS.arraySeconds * this.sr)
    const self = this
    const p = e.p
    if (e.items) {
      const items = e.items.map((x) => this.num(x, scope))
      const n = items.length
      return () => {
        const a = new Float64Array(Math.max(1, n))
        for (let i = 0; i < n; i++) a[i] = items[i]()
        rt.memory += a.length
        A[slot] = a
      }
    }
    const size = e.size ? this.num(e.size, scope) : null
    if (!size) throw new LangError('give the array a size: new Float32Array(n)', p)
    const f64 = e.f64
    return () => {
      let n = Math.floor(size())
      if (!(n >= 1)) n = 1
      if (n > max) {
        const where = self.whereOf ? `${self.whereOf('init', p)}: ` : ''
        if (rt.notes.length < 8) rt.notes.push(`${where}an array of ${n} values is over ${DSP_LIMITS.arraySeconds} s of audio — it was made ${max} long`)
        n = max
      }
      if (rt.memory + n > rt.memoryCap) {
        rt.memoryHit = true
        n = Math.max(1, rt.memoryCap - rt.memory)
      }
      rt.memory += n
      A[slot] = f64 && n <= 65536 ? new Float64Array(n) : new Float32Array(n)
    }
  }

  private fill(e: Expr & { k: 'fill' }, scope: Scope): NumF {
    const arr = this.arrOf(e.a, scope, '.fill')
    const v = this.num(e.v, scope)
    const A = this.A
    const rt = this.rt
    return () => {
      const a = A[arr]
      rt.ops += a.length >> 4
      if (rt.ops > rt.limit) throw BUDGET
      a.fill(v())
      return 0
    }
  }

  // ─── Expressions ───────────────────────────────────────────────────────────

  private truth(e: Expr, scope: Scope): () => boolean {
    const f = this.num(e, scope)
    const c = this.lastConst
    if (c !== undefined) {
      const v = c !== 0 && c === c
      return () => v
    }
    return () => {
      const x = f()
      return x !== 0 && x === x
    }
  }

  /** Constant of the last compiled numeric expression (folding). */
  private lastConst: number | undefined

  private num(e: Expr, scope: Scope): NumF {
    const v = this.expr(e, scope)
    if (v.t !== 'num') throw new LangError('an array was used where a number is needed — index it, e.g. buf[i]', e.p)
    this.lastConst = v.c
    return v.f
  }

  private arrOf(e: Expr, scope: Scope, what: string): number {
    if (e.k === 'id') {
      const b = scope.find(e.name)
      if (b?.kind === 'arr') return b.slot
      if (!b) throw new LangError(`"${e.name}" is not defined${this.hint(e.name, scope)}`, e.p)
    }
    throw new LangError(`${what} needs an array variable`, e.p)
  }

  /** " — did you mean …?" for a name used as a value (variables and constants, not functions). */
  private hint(name: string, scope: Scope): string {
    if (HINTS[name]) return ` — ${HINTS[name]}`
    const values = scope.names().filter((n) => scope.find(n)?.kind !== 'fn')
    const s = suggest(name, [...values, ...Object.keys(MATH_CONSTS)])
    return s ? ` — did you mean ${s}?` : ''
  }

  private konst(v: number): CNum {
    return { t: 'num', f: () => v, c: v }
  }

  private expr(e: Expr, scope: Scope): CVal {
    this.count(e.p)
    const S = this.S
    const A = this.A
    const rt = this.rt
    switch (e.k) {
      case 'num':
        return this.konst(e.v)
      case 'id': {
        if (e.math) {
          if (e.name in MATH_CONSTS) return this.konst(MATH_CONSTS[e.name])
          if (e.name === 'random') throw new LangError('call it: Math.random()', e.p)
          throw new LangError(`Math.${e.name} isn't available${PURE[e.name] || STATEFUL[e.name] ? ' as a value — call it' : ''}`, e.p)
        }
        const b = scope.find(e.name)
        if (b) {
          if (b.kind === 'fn') throw new LangError(`${e.name} is a function — call it: ${e.name}(…)`, e.p)
          if (b.kind === 'arr') return { t: 'arr', slot: b.slot }
          if (b.slot === SIDE_L || b.slot === SIDE_R) this.usesSide = true
          if (b.konst !== undefined) return this.konst(b.konst)
          const k = b.slot
          return { t: 'num', f: () => S[k] }
        }
        if (e.name in MATH_CONSTS) return this.konst(MATH_CONSTS[e.name])
        if (e.name === 'Infinity') return this.konst(Infinity)
        if (e.name in PURE || e.name in STATEFUL) throw new LangError(`${e.name} is a function — call it: ${e.name}(…)`, e.p)
        throw new LangError(`"${e.name}" is not defined${this.hint(e.name, scope) || ' — declare it with let (in init to keep it between samples) or make it a knob variable'}`, e.p)
      }
      case 'un': {
        const a = this.num(e.a, scope)
        const c = this.lastConst
        const op = e.op
        if (c !== undefined) return this.konst(op === '-' ? -c : op === '+' ? c : op === '!' ? (c !== 0 && c === c ? 0 : 1) : ~c)
        if (op === '-') return { t: 'num', f: () => -a() }
        if (op === '+') return { t: 'num', f: a }
        if (op === '!')
          return {
            t: 'num',
            f: () => {
              const x = a()
              return x !== 0 && x === x ? 0 : 1
            }
          }
        return { t: 'num', f: () => ~a() }
      }
      case 'bin':
        return this.binary(e, scope)
      case 'logic': {
        const a = this.num(e.a, scope)
        const b = this.num(e.b, scope)
        if (e.op === '&&')
          return {
            t: 'num',
            f: () => {
              const x = a()
              return x !== 0 && x === x ? b() : x
            }
          }
        if (e.op === '||')
          return {
            t: 'num',
            f: () => {
              const x = a()
              return x !== 0 && x === x ? x : b()
            }
          }
        // ?? on numbers: NaN counts as missing.
        return {
          t: 'num',
          f: () => {
            const x = a()
            return x === x ? x : b()
          }
        }
      }
      case 'cond': {
        const c = this.truth(e.c, scope)
        const a = this.expr(e.a, scope)
        const b = this.expr(e.b, scope)
        if (a.t !== 'num' || b.t !== 'num') throw new LangError('both sides of ? : must be numbers', e.p)
        const af = a.f
        const bf = b.f
        return { t: 'num', f: () => (c() ? af() : bf()) }
      }
      case 'assign':
        return { t: 'num', f: this.assign(e, scope) }
      case 'upd':
        return { t: 'num', f: this.update(e, scope) }
      case 'call':
        return this.call(e, scope)
      case 'idx': {
        const k = this.arrOf(e.a, scope, 'indexing ([…])')
        const i = this.num(e.i, scope)
        return {
          t: 'num',
          f: () => {
            const a = A[k]
            const x = i()
            const n = a.length
            return a[x >= 0 && x < n ? x | 0 : wrap(x, n)]
          }
        }
      }
      case 'len': {
        const k = this.arrOf(e.a, scope, '.length')
        return { t: 'num', f: () => A[k].length }
      }
      case 'newarr':
        throw new LangError(this.section === 'process' ? 'arrays can only be created in init (nothing may allocate while audio runs)' : 'create arrays in a declaration: const buf = new Float32Array(n)', e.p)
      case 'fill': {
        const f = this.fill(e, scope)
        return { t: 'num', f }
      }
      case 'seq': {
        const list = e.list.map((x) => this.num(x, scope))
        return {
          t: 'num',
          f: () => {
            let v = 0
            for (let i = 0; i < list.length; i++) v = list[i]()
            return v
          }
        }
      }
    }
  }

  private binary(e: Expr & { k: 'bin' }, scope: Scope): CNum {
    const a = this.num(e.a, scope)
    const ca = this.lastConst
    const b = this.num(e.b, scope)
    const cb = this.lastConst
    const op = e.op
    const fold = (x: number, y: number): number => {
      switch (op) {
        case '+': return x + y
        case '-': return x - y
        case '*': return x * y
        case '/': return x / y
        case '%': return x % y
        case '**': return Math.pow(x, y)
        case '<': return x < y ? 1 : 0
        case '>': return x > y ? 1 : 0
        case '<=': return x <= y ? 1 : 0
        case '>=': return x >= y ? 1 : 0
        case '==': case '===': return x === y ? 1 : 0
        case '!=': case '!==': return x !== y ? 1 : 0
        case '&': return x & y
        case '|': return x | y
        case '^': return x ^ y
        case '<<': return x << y
        case '>>': return x >> y
        case '>>>': return x >>> y
      }
      return NaN
    }
    if (ca !== undefined && cb !== undefined) return this.konst(fold(ca, cb))
    let f: NumF
    switch (op) {
      case '+': f = cb !== undefined ? () => a() + cb : () => a() + b(); break
      case '-': f = cb !== undefined ? () => a() - cb : () => a() - b(); break
      case '*': f = cb !== undefined ? () => a() * cb : ca !== undefined ? () => ca * b() : () => a() * b(); break
      case '/': f = () => a() / b(); break
      case '%': f = () => a() % b(); break
      case '**': f = () => Math.pow(a(), b()); break
      case '<': f = () => (a() < b() ? 1 : 0); break
      case '>': f = () => (a() > b() ? 1 : 0); break
      case '<=': f = () => (a() <= b() ? 1 : 0); break
      case '>=': f = () => (a() >= b() ? 1 : 0); break
      case '==': case '===': f = () => (a() === b() ? 1 : 0); break
      case '!=': case '!==': f = () => (a() !== b() ? 1 : 0); break
      case '&': f = () => a() & b(); break
      case '|': f = () => a() | b(); break
      case '^': f = () => a() ^ b(); break
      case '<<': f = () => a() << b(); break
      case '>>': f = () => a() >> b(); break
      case '>>>': f = () => a() >>> b(); break
      default: throw new LangError(`"${op}" isn't supported`, e.p)
    }
    return { t: 'num', f }
  }

  /** A writable numeric slot for `name`, or an error explaining why not. */
  private target(name: string, pos: number, scope: Scope): number {
    const b = scope.find(name)
    if (!b) {
      if (name in MATH_CONSTS || name in PURE || name in STATEFUL) throw new LangError(`"${name}" is built in and can't be assigned`, pos)
      throw new LangError(`"${name}" is not declared${this.hint(name, scope) || ` — write let ${name} = … (in init to keep its value between samples)`}`, pos)
    }
    if (b.kind === 'fn') throw new LangError(`${name} is a function and can't be assigned`, pos)
    if (b.kind === 'arr') throw new LangError(`${name} is an array — assign its elements: ${name}[i] = …`, pos)
    if (b.ro) throw new LangError(b.ro, pos)
    if (b.slot === OUT_L) this.writes.L = true
    else if (b.slot === OUT_R) this.writes.R = true
    else if (b.slot === OUT) this.writes.out = true
    return b.slot
  }

  private assign(e: Expr & { k: 'assign' }, scope: Scope): NumF {
    const S = this.S
    const A = this.A
    const op = e.op
    const v = this.num(e.v, scope)
    if (e.t.k === 'id') {
      const k = this.target(e.t.name, e.t.p, scope)
      switch (op) {
        case '=': return () => (S[k] = v())
        case '+=': return () => (S[k] += v())
        case '-=': return () => (S[k] -= v())
        case '*=': return () => (S[k] *= v())
        case '/=': return () => (S[k] /= v())
        case '%=': return () => (S[k] %= v())
        case '**=': return () => (S[k] = Math.pow(S[k], v()))
        case '&=': return () => (S[k] &= v())
        case '|=': return () => (S[k] |= v())
        case '^=': return () => (S[k] ^= v())
        case '<<=': return () => (S[k] <<= v())
        case '>>=': return () => (S[k] >>= v())
        case '>>>=': return () => (S[k] >>>= v())
      }
      throw new LangError(`"${op}" isn't supported`, e.p)
    }
    if (e.t.k !== 'idx') throw new LangError('can only assign to a variable or an array element', e.p)
    const k = this.arrOf(e.t.a, scope, 'assigning to an element')
    const ab = e.t.a.k === 'id' ? scope.find(e.t.a.name) : undefined
    void ab
    const i = this.num(e.t.i, scope)
    const comb = binOp(op === '=' ? '=' : op.slice(0, -1))
    if (!comb) throw new LangError(`"${op}" isn't supported`, e.p)
    if (op === '=')
      return () => {
        const a = A[k]
        const x = i()
        const n = a.length
        const j = x >= 0 && x < n ? x | 0 : wrap(x, n)
        const val = v()
        a[j] = val
        return val
      }
    return () => {
      const a = A[k]
      const x = i()
      const n = a.length
      const j = x >= 0 && x < n ? x | 0 : wrap(x, n)
      const val = comb(a[j], v())
      a[j] = val
      return val
    }
  }

  private update(e: Expr & { k: 'upd' }, scope: Scope): NumF {
    const S = this.S
    const A = this.A
    const d = e.op === '++' ? 1 : -1
    if (e.t.k === 'id') {
      const k = this.target(e.t.name, e.t.p, scope)
      return e.prefix ? () => (S[k] += d) : () => (S[k] += d) - d
    }
    if (e.t.k !== 'idx') throw new LangError(`${e.op} needs a variable`, e.p)
    const k = this.arrOf(e.t.a, scope, e.op)
    const i = this.num(e.t.i, scope)
    const pre = e.prefix
    return () => {
      const a = A[k]
      const x = i()
      const n = a.length
      const j = x >= 0 && x < n ? x | 0 : wrap(x, n)
      const old = a[j]
      a[j] = old + d
      return pre ? a[j] : old
    }
  }

  // ─── Calls ─────────────────────────────────────────────────────────────────

  private call(e: Expr & { k: 'call' }, scope: Scope): CNum {
    const name = e.name
    const b = e.math ? undefined : scope.find(name)
    if (b?.kind === 'fn') return this.userCall(b.fn, e, scope)
    if (b) throw new LangError(`${name} is a ${b.kind === 'arr' ? 'array' : 'number'}, not a function`, e.p)
    if (name in STATEFUL) {
      if (e.math && name !== 'random') throw new LangError(`Math.${name} isn't available — write ${name}(…)`, e.p)
      return this.stateful(name, e, scope)
    }
    const pf = PURE[name]
    if (!pf) {
      if (e.math) throw new LangError(`Math.${name} isn't available`, e.p)
      if (name === 'Array' || name === 'Float32Array') throw new LangError('make arrays in init: const buf = new Float32Array(n)', e.p)
      if (name === 'print' || name === 'log' || name === 'alert') throw new LangError(`${name}() isn't available`, e.p)
      const s = suggest(name, [...Object.keys(PURE), ...Object.keys(STATEFUL), ...scope.names()])
      throw new LangError(`there's no function "${name}"${s ? ` — did you mean ${s}?` : ''}`, e.p)
    }
    if (e.args.length < pf.min || e.args.length > pf.max) throw new LangError(`${name}() takes ${pf.min === pf.max ? pf.min : `${pf.min}–${pf.max}`} argument${pf.max === 1 ? '' : 's'}, got ${e.args.length}`, e.p)
    const args: NumF[] = []
    // Fold when every argument is constant.
    const folded: number[] = []
    for (const a of e.args) {
      args.push(this.num(a, scope))
      if (this.lastConst !== undefined) folded.push(this.lastConst)
    }
    const f = pf.f
    if (folded.length === args.length) return this.konst(f(...folded))
    const [a, b2, c, d] = args
    switch (args.length) {
      case 1:
        return { t: 'num', f: () => f(a()) }
      case 2:
        return { t: 'num', f: () => f(a(), b2()) }
      case 3:
        return { t: 'num', f: () => f(a(), b2(), c()) }
      case 4:
        return { t: 'num', f: () => f(a(), b2(), c(), d()) }
    }
    const n = args.length
    const buf = new Float64Array(n)
    if (name === 'min')
      return {
        t: 'num',
        f: () => {
          let m = Infinity
          for (let i = 0; i < n; i++) {
            const x = args[i]()
            if (x < m || x !== x) m = x
          }
          return m
        }
      }
    if (name === 'max')
      return {
        t: 'num',
        f: () => {
          let m = -Infinity
          for (let i = 0; i < n; i++) {
            const x = args[i]()
            if (x > m || x !== x) m = x
          }
          return m
        }
      }
    return {
      t: 'num',
      f: () => {
        for (let i = 0; i < n; i++) buf[i] = args[i]()
        return f(buf[0], buf[1], buf[2], buf[3], buf[4], buf[5], buf[6], buf[7])
      }
    }
  }

  /** The constant value of an expression without compiling it again (literals and folded maths only). */
  private constOf(e: Expr, scope: Scope): number | undefined {
    switch (e.k) {
      case 'num':
        return e.v
      case 'id': {
        if (e.math || !scope.find(e.name)) return e.name in MATH_CONSTS ? MATH_CONSTS[e.name] : undefined
        const b = scope.find(e.name)
        return b?.kind === 'num' ? b.konst : undefined
      }
      case 'un': {
        const c = this.constOf(e.a, scope)
        if (c === undefined) return undefined
        return e.op === '-' ? -c : e.op === '+' ? c : undefined
      }
      case 'bin': {
        const a = this.constOf(e.a, scope)
        const b = this.constOf(e.b, scope)
        if (a === undefined || b === undefined) return undefined
        const f = binOp(e.op)
        return f ? f(a, b) : undefined
      }
    }
    return undefined
  }

  private userCall(fn: FnDef, e: Expr & { k: 'call' }, scope: Scope): CNum {
    if (this.fnStack.includes(fn)) throw new LangError(`${fn.name} calls itself — recursion isn't supported (use a loop)`, e.p)
    if (e.args.length > fn.params.length) throw new LangError(`${fn.name}() takes ${fn.params.length} argument${fn.params.length === 1 ? '' : 's'}, got ${e.args.length}`, e.p)
    if (fn.section === 'process' && this.section === 'init') throw new LangError(`${fn.name} is declared in process — declare it in init to use it there`, e.p)
    const S = this.S
    const rt = this.rt
    // A fresh copy of the body for this call site: its own variables and helper state.
    const fs = new Scope(fn.scope)
    const assigns: { slot: number; f: NumF }[] = []
    for (let i = 0; i < fn.params.length; i++) {
      const prm = fn.params[i]
      const arg = e.args[i]
      if (arg) {
        const v = this.expr(arg, scope)
        if (v.t === 'arr') {
          fs.vars.set(prm.name, { kind: 'arr', slot: v.slot })
          continue
        }
        const slot = this.alloc(1, arg.p)
        fs.vars.set(prm.name, { kind: 'num', slot })
        assigns.push({ slot, f: v.f })
      } else {
        const slot = this.alloc(1, e.p)
        fs.vars.set(prm.name, { kind: 'num', slot })
        if (prm.def) {
          const prevSection = this.section
          const d = this.num(prm.def, fs)
          this.section = prevSection
          assigns.push({ slot, f: d })
        } else assigns.push({ slot, f: () => 0 })
      }
    }
    const ret = this.alloc(1, e.p)
    const prevRet = this.retSlot
    const prevLoop = this.loopDepth
    this.retSlot = ret
    this.loopDepth = 0
    this.fnStack.push(fn)
    let body: St
    try {
      body = this.stmtList(fn.body, fs)
    } finally {
      this.fnStack.pop()
      this.retSlot = prevRet
      this.loopDepth = prevLoop
    }
    const n = assigns.length
    const slots = assigns.map((a) => a.slot)
    const fns = assigns.map((a) => a.f)
    // Arguments are evaluated before any parameter is set (as in JS).
    const tmp = new Float64Array(n)
    return {
      t: 'num',
      f: () => {
        if (++rt.ops > rt.limit) throw BUDGET
        for (let i = 0; i < n; i++) tmp[i] = fns[i]()
        for (let i = 0; i < n; i++) S[slots[i]] = tmp[i]
        S[ret] = 0
        body()
        return S[ret]
      }
    }
  }

  private stateful(name: string, e: Expr & { k: 'call' }, scope: Scope): CNum {
    const [min, max] = STATEFUL[name]
    if (e.args.length < min || e.args.length > max) throw new LangError(`${name}() takes ${min === max ? min : `${min}–${max}`} argument${max === 1 ? '' : 's'}, got ${e.args.length}`, e.p)
    const S = this.S
    const A = this.A
    const rt = this.rt
    const sr = this.sr
    const p = e.p
    if (name === 'random' || name === 'noise') {
      const scale = name === 'noise' ? 2 : 1
      const off = name === 'noise' ? 1 : 0
      return {
        t: 'num',
        f: () => {
          // xorshift32: the same sequence on every run (auditions are repeatable).
          let s = rt.rng
          s ^= s << 13
          s ^= s >>> 17
          s ^= s << 5
          rt.rng = s
          return ((s >>> 0) / 4294967296) * scale - off
        }
      }
    }
    if (name === 'readAt') {
      const k = this.arrOf(e.args[0], scope, 'readAt(buf, pos)')
      const pos = this.num(e.args[1], scope)
      return {
        t: 'num',
        f: () => {
          const a = A[k]
          const n = a.length
          let x = pos()
          if (!(x >= 0 && x < n)) x = x !== x || x === Infinity || x === -Infinity ? 0 : x - Math.floor(x / n) * n
          const i0 = x | 0
          const fr = x - i0
          const i1 = i0 + 1 >= n ? 0 : i0 + 1
          return a[i0] + (a[i1] - a[i0]) * fr
        }
      }
    }
    const args = e.args.map((a) => this.num(a, scope))
    const x = args[0]
    switch (name) {
      case 'lp1':
      case 'hp1': {
        const st = this.alloc(3, p) // y, last hz, coefficient
        S[st + 1] = NaN
        const hz = args[1]
        const high = name === 'hp1'
        return {
          t: 'num',
          f: () => {
            const v = x()
            const f = hz()
            if (f !== S[st + 1]) {
              S[st + 1] = f
              const fc = f > 0 ? (f < sr * 0.49 ? f : sr * 0.49) : 0
              S[st + 2] = 1 - Math.exp((-2 * Math.PI * fc) / sr)
            }
            let y = S[st] + S[st + 2] * (v - S[st])
            if (y - y !== 0) y = 0
            S[st] = y > 1e-20 || y < -1e-20 ? y : 0
            return high ? v - y : y
          }
        }
      }
      case 'lowpass':
      case 'highpass':
      case 'bandpass':
      case 'notch':
      case 'allpass':
      case 'peak':
      case 'lowshelf':
      case 'highshelf': {
        const type = BIQ[name]
        const st = this.alloc(12, p) // x1 x2 y1 y2 | b0 b1 b2 a1 a2 | f q g
        S[st + 9] = NaN
        const hz = args[1]
        const withGain = type >= 5
        const g = withGain ? args[2] : null
        const qArg = withGain ? args[3] : args[2]
        const dq = type === 5 ? 1 : Math.SQRT1_2
        return {
          t: 'num',
          f: () => {
            const v = x()
            const f = hz()
            const q = qArg ? qArg() : dq
            const gd = g ? g() : 0
            if (f !== S[st + 9] || q !== S[st + 10] || gd !== S[st + 11]) {
              S[st + 9] = f
              S[st + 10] = q
              S[st + 11] = gd
              biquadCoefs(type, f, q, gd, sr, S, st + 4)
            }
            const y = S[st + 4] * v + S[st + 5] * S[st] + S[st + 6] * S[st + 1] - S[st + 7] * S[st + 2] - S[st + 8] * S[st + 3]
            S[st + 1] = S[st]
            S[st] = v
            S[st + 3] = S[st + 2]
            S[st + 2] = y > 1e-20 || y < -1e-20 ? y : 0
            return y
          }
        }
      }
      case 'delay': {
        const maxC = e.args[2] ? this.constOf(e.args[2], scope) : DSP_LIMITS.delaySeconds
        if (e.args[2] && maxC === undefined) throw new LangError('delay(x, seconds, maxSeconds): maxSeconds must be a plain number', e.args[2].p)
        const maxS = Math.min(DSP_LIMITS.arraySeconds, Math.max(0.001, maxC ?? DSP_LIMITS.delaySeconds))
        const len = Math.ceil(maxS * sr) + 2
        if (rt.memory + len > rt.memoryCap) throw new LangError(`too much delay memory (over ${DSP_LIMITS.memorySeconds} s in total) — give delay() a smaller maxSeconds, e.g. delay(x, t, 1)`, p)
        rt.memory += len
        const k = this.arraySlot(p)
        A[k] = new Float32Array(len)
        const st = this.alloc(1, p)
        const t = args[1]
        return {
          t: 'num',
          f: () => {
            const v = x()
            const buf = A[k]
            const n = buf.length
            let d = t() * sr
            if (!(d >= 1)) d = 1
            else if (d > n - 2) d = n - 2
            const w = S[st]
            let r = w - d
            if (r < 0) r += n
            const i0 = r | 0
            const fr = r - i0
            const i1 = i0 + 1 >= n ? 0 : i0 + 1
            const y = buf[i0] + (buf[i1] - buf[i0]) * fr
            buf[w] = v
            S[st] = w + 1 >= n ? 0 : w + 1
            return y
          }
        }
      }
      case 'follow': {
        const st = this.alloc(5, p) // env, attack ms, coef, release ms, coef
        S[st + 1] = NaN
        S[st + 3] = NaN
        const at = args[1]
        const rl = args[2]
        return {
          t: 'num',
          f: () => {
            let v = x()
            if (v < 0) v = -v
            const a = at()
            const r = rl()
            if (a !== S[st + 1]) {
              S[st + 1] = a
              S[st + 2] = a > 0 ? Math.exp(-1000 / (a * sr)) : 0
            }
            if (r !== S[st + 3]) {
              S[st + 3] = r
              S[st + 4] = r > 0 ? Math.exp(-1000 / (r * sr)) : 0
            }
            const env = S[st]
            let y = v > env ? v + (env - v) * S[st + 2] : v + (env - v) * S[st + 4]
            if (y - y !== 0) y = 0
            S[st] = y > 1e-20 ? y : 0
            return y
          }
        }
      }
      case 'smooth': {
        const st = this.alloc(4, p) // y, started, ms, coef
        S[st + 2] = NaN
        const ms = args[1]
        return {
          t: 'num',
          f: () => {
            const v = x()
            if (!S[st + 1]) {
              S[st + 1] = 1
              S[st] = v
              return v
            }
            const m = ms()
            if (m !== S[st + 2]) {
              S[st + 2] = m
              S[st + 3] = m > 0 ? 1 - Math.exp(-1000 / (m * sr)) : 1
            }
            let y = S[st] + (v - S[st]) * S[st + 3]
            if (y - y !== 0) y = v - v === 0 ? v : 0
            S[st] = y
            return y
          }
        }
      }
      case 'phasor':
      case 'sine':
      case 'tri':
      case 'saw':
      case 'square': {
        const st = this.alloc(1, p)
        const hz = args[0]
        const extra = args[1]
        const step = (): number => {
          const ph = S[st]
          let q = ph + hz() / sr
          q -= Math.floor(q)
          S[st] = q === q ? q : 0
          return ph
        }
        switch (name) {
          case 'phasor':
            return { t: 'num', f: step }
          case 'sine':
            return extra ? { t: 'num', f: () => Math.sin(2 * Math.PI * (step() + extra())) } : { t: 'num', f: () => Math.sin(2 * Math.PI * step()) }
          case 'tri':
            return { t: 'num', f: () => 1 - 4 * Math.abs(step() - 0.5) }
          case 'saw':
            return { t: 'num', f: () => 2 * step() - 1 }
          default:
            return extra ? { t: 'num', f: () => (step() < extra() ? 1 : -1) } : { t: 'num', f: () => (step() < 0.5 ? 1 : -1) }
        }
      }
    }
    throw new LangError(`there's no function "${name}"`, p)
  }
}

/** A sequence of statements: stops at break / continue / return and hands the code up. */
function seq(list: St[], rt: Rt): St {
  void rt
  const n = list.length
  if (n === 0) return () => NEXT
  if (n === 1) return list[0]
  if (n === 2) {
    const [a, b] = list
    return () => a() || b()
  }
  return () => {
    for (let i = 0; i < n; i++) {
      const c = list[i]()
      if (c) return c
    }
    return NEXT
  }
}

function wrap(x: number, n: number): number {
  if (x !== x || x === Infinity || x === -Infinity) return 0
  const i = Math.floor(x) % n
  return i < 0 ? i + n : i
}

function binOp(op: string): ((a: number, b: number) => number) | null {
  switch (op) {
    case '=': return (_a, b) => b
    case '+': return (a, b) => a + b
    case '-': return (a, b) => a - b
    case '*': return (a, b) => a * b
    case '/': return (a, b) => a / b
    case '%': return (a, b) => a % b
    case '**': return (a, b) => Math.pow(a, b)
    case '&': return (a, b) => a & b
    case '|': return (a, b) => a | b
    case '^': return (a, b) => a ^ b
    case '<<': return (a, b) => a << b
    case '>>': return (a, b) => a >> b
    case '>>>': return (a, b) => a >>> b
    case '<': return (a, b) => (a < b ? 1 : 0)
    case '>': return (a, b) => (a > b ? 1 : 0)
    case '<=': return (a, b) => (a <= b ? 1 : 0)
    case '>=': return (a, b) => (a >= b ? 1 : 0)
    case '==': case '===': return (a, b) => (a === b ? 1 : 0)
    case '!=': case '!==': return (a, b) => (a !== b ? 1 : 0)
  }
  return null
}

/** RBJ cookbook biquad coefficients (normalised by a0) into S[at…at+4] = b0 b1 b2 a1 a2. */
function biquadCoefs(type: number, f: number, q: number, gainDb: number, sr: number, S: Float64Array, at: number): void {
  const fc = f > 1 ? (f < sr * 0.499 ? f : sr * 0.499) : 1
  const Q = q > 0.01 ? (q < 100 ? q : 100) : 0.01
  const g = gainDb > -60 ? (gainDb < 60 ? gainDb : 60) : gainDb === gainDb ? -60 : 0
  const w0 = (2 * Math.PI * fc) / sr
  const cos = Math.cos(w0)
  const sin = Math.sin(w0)
  const alpha = sin / (2 * Q)
  const A = Math.pow(10, g / 40)
  let b0 = 1
  let b1 = 0
  let b2 = 0
  let a0 = 1
  let a1 = 0
  let a2 = 0
  switch (type) {
    case 0:
      b0 = (1 - cos) / 2
      b1 = 1 - cos
      b2 = b0
      a0 = 1 + alpha
      a1 = -2 * cos
      a2 = 1 - alpha
      break
    case 1:
      b0 = (1 + cos) / 2
      b1 = -(1 + cos)
      b2 = b0
      a0 = 1 + alpha
      a1 = -2 * cos
      a2 = 1 - alpha
      break
    case 2:
      b0 = alpha
      b1 = 0
      b2 = -alpha
      a0 = 1 + alpha
      a1 = -2 * cos
      a2 = 1 - alpha
      break
    case 3:
      b0 = 1
      b1 = -2 * cos
      b2 = 1
      a0 = 1 + alpha
      a1 = -2 * cos
      a2 = 1 - alpha
      break
    case 4:
      b0 = 1 - alpha
      b1 = -2 * cos
      b2 = 1 + alpha
      a0 = 1 + alpha
      a1 = -2 * cos
      a2 = 1 - alpha
      break
    case 5:
      b0 = 1 + alpha * A
      b1 = -2 * cos
      b2 = 1 - alpha * A
      a0 = 1 + alpha / A
      a1 = -2 * cos
      a2 = 1 - alpha / A
      break
    case 6: {
      const s = 2 * Math.sqrt(A) * alpha
      b0 = A * (A + 1 - (A - 1) * cos + s)
      b1 = 2 * A * (A - 1 - (A + 1) * cos)
      b2 = A * (A + 1 - (A - 1) * cos - s)
      a0 = A + 1 + (A - 1) * cos + s
      a1 = -2 * (A - 1 + (A + 1) * cos)
      a2 = A + 1 + (A - 1) * cos - s
      break
    }
    case 7: {
      const s = 2 * Math.sqrt(A) * alpha
      b0 = A * (A + 1 + (A - 1) * cos + s)
      b1 = -2 * A * (A - 1 + (A + 1) * cos)
      b2 = A * (A + 1 + (A - 1) * cos - s)
      a0 = A + 1 - (A - 1) * cos + s
      a1 = 2 * (A - 1 - (A + 1) * cos)
      a2 = A + 1 - (A - 1) * cos - s
      break
    }
  }
  S[at] = b0 / a0
  S[at + 1] = b1 / a0
  S[at + 2] = b2 / a0
  S[at + 3] = a1 / a0
  S[at + 4] = a2 / a0
}
