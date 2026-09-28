// Skill tool sandbox. Every tool run gets a brand-new worker (a fresh realm). Before any skill code runs,
// the worker captures what it needs and strips network and escape hatches from its global — fetch/XHR/
// sockets, importScripts, storage, timers, nested workers and its own postMessage — the same hardening as
// the story-script sandbox. Dynamic `import()` is rewritten to a throwing stub in everything evaluated.
//
// The only way out is the `stitch` object: each call is a message to the host (`skills-sandbox.ts`), which
// checks the skill's approved permissions before doing anything and answers with the result.
//
// This file must not import runtime code: type imports only.

type Scope = Record<string, unknown> & {
  postMessage: (msg: unknown) => void
  addEventListener: (type: 'message', fn: (e: MessageEvent) => void) => void
}
const scope = globalThis as unknown as Scope

// ─── Captured natives ────────────────────────────────────────────────────────

const send = scope.postMessage.bind(scope)
const listen = scope.addEventListener.bind(scope)
const nativeEval = scope.eval as (src: string) => unknown
const NativeFunction = Function
const apply = Reflect.apply
const construct = Reflect.construct
const defineProperty = Object.defineProperty
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor
const getPrototypeOf = Object.getPrototypeOf
const freeze = Object.freeze
const indexOf = String.prototype.indexOf
const slice = String.prototype.slice
const stringify = JSON.stringify
const parse = JSON.parse
const NativePromise = Promise
const NativeMap = Map

const MAX_LOGS = 300
const MAX_LOG_CHARS = 8000

// ─── Dynamic import guard ────────────────────────────────────────────────────

const STUB = '__stitchNoImport'

function isIdentChar(c: string | undefined): boolean {
  if (c === undefined) return false
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$' || c > '\u007f'
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\v' || c === '\f' || c === ' ' || c === '﻿' || c === ' ' || (c >= ' ' && c <= ' ') || c === ' ' || c === ' ' || c === ' ' || c === ' ' || c === '　'
}

function skipTrivia(src: string, i: number): number {
  const n = src.length
  while (i < n) {
    const c = src[i]
    if (isSpace(c)) i++
    else if (c === '/' && src[i + 1] === '*') {
      const end = apply(indexOf, src, ['*/', i + 2]) as number
      i = end < 0 ? n : end + 2
    } else if ((c === '/' && src[i + 1] === '/') || (c === '<' && src[i + 1] === '!' && src[i + 2] === '-' && src[i + 3] === '-') || (c === '-' && src[i + 1] === '-' && src[i + 2] === '>')) {
      while (i < n && src[i] !== '\n' && src[i] !== '\r' && src[i] !== ' ' && src[i] !== ' ') i++
    } else break
  }
  return i
}

/** Rewrite every `import (` call to a stub that throws (blunt on purpose: strings and comments too). */
function guard(src: string): string {
  let out = ''
  let from = 0
  let at = apply(indexOf, src, ['import', 0]) as number
  while (at >= 0) {
    const before = src[at - 1]
    const member = before === '.' && src[at - 2] !== '.'
    if (!isIdentChar(before) && !member && !isIdentChar(src[at + 6]) && src[skipTrivia(src, at + 6)] === '(') {
      out += (apply(slice, src, [from, at]) as string) + STUB
      from = at + 6
    }
    at = apply(indexOf, src, ['import', at + 6]) as number
  }
  return from === 0 ? src : out + (apply(slice, src, [from]) as string)
}

// ─── Harden the global ───────────────────────────────────────────────────────

const BLOCKED = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebSocketStream',
  'WebTransport',
  'EventSource',
  'importScripts',
  'indexedDB',
  'IDBFactory',
  'caches',
  'CacheStorage',
  'cookieStore',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'ServiceWorker',
  'FontFace',
  'fonts',
  'navigator',
  'Notification',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'postMessage',
  'close',
  'onmessage',
  'webkitRequestFileSystem',
  'webkitRequestFileSystemSync',
  'webkitResolveLocalFileSystemURL',
  'webkitResolveLocalFileSystemSyncURL'
]

function strip(name: string): void {
  let o: object | null = scope
  while (o) {
    const d = getOwnPropertyDescriptor(o, name)
    if (d) {
      if (d.configurable) delete (o as Record<string, unknown>)[name]
      else {
        try {
          defineProperty(o, name, { value: undefined, writable: false })
        } catch {
          /* nothing more we can do */
        }
      }
    }
    o = getPrototypeOf(o) as object | null
  }
}

function guardConstructor(Native: typeof Function): typeof Function {
  const Guarded = function (...args: unknown[]): unknown {
    const src: string[] = []
    for (let i = 0; i < args.length; i++) src[i] = guard(String(args[i]))
    return construct(Native, src)
  } as unknown as typeof Function
  defineProperty(Guarded, 'prototype', { value: Native.prototype })
  defineProperty(Guarded, 'name', { value: Native.name })
  defineProperty(Native.prototype, 'constructor', { value: Guarded, writable: true, configurable: true })
  return Guarded
}

function harden(): void {
  for (const name of BLOCKED) strip(name)
  scope.Function = guardConstructor(NativeFunction)
  guardConstructor(getPrototypeOf(async function () {}).constructor as typeof Function)
  guardConstructor(getPrototypeOf(function* () {}).constructor as typeof Function)
  guardConstructor(getPrototypeOf(async function* () {}).constructor as typeof Function)
  scope.eval = function evaluate(src: unknown): unknown {
    return typeof src === 'string' ? nativeEval(guard(src)) : src
  }
  defineProperty(scope, STUB, {
    value: () => {
      throw new Error('import() is not available to skill tools')
    }
  })
}

// ─── Host calls ──────────────────────────────────────────────────────────────

let seq = 0
const waiting = new NativeMap<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

function plain(v: unknown): unknown {
  if (v === undefined) return undefined
  return parse(stringify(v) ?? 'null')
}

function call(method: string, ...params: unknown[]): Promise<unknown> {
  return new NativePromise((resolve, reject) => {
    const id = ++seq
    let clean: unknown
    try {
      clean = plain(params)
    } catch (err) {
      reject(new Error(`stitch.${method}: arguments must be plain data (${err instanceof Error ? err.message : String(err)})`))
      return
    }
    waiting.set(id, { resolve, reject })
    send({ type: 'call', id, method, params: clean })
  })
}

function show(v: unknown): string {
  if (typeof v === 'string') return v
  if (v instanceof Error) return v.stack || `${v.name}: ${v.message}`
  if (v === undefined) return 'undefined'
  if (typeof v === 'function') return `[Function ${(v as { name?: string }).name || 'anonymous'}]`
  try {
    return stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

let logs = 0
function logger(level: 'log' | 'info' | 'warn' | 'error') {
  return (...args: unknown[]): void => {
    if (logs >= MAX_LOGS) return
    logs++
    let msg = ''
    for (let i = 0; i < args.length; i++) msg += (i ? ' ' : '') + show(args[i])
    send({ type: 'log', level, message: msg.length > MAX_LOG_CHARS ? `${apply(slice, msg, [0, MAX_LOG_CHARS]) as string}…` : msg })
  }
}

function api(context: Record<string, unknown>): Record<string, unknown> {
  const withJson = (r: unknown): unknown => {
    const res = r as { text?: string }
    return freeze({
      ...res,
      json: () => parse(res.text ?? 'null')
    })
  }
  return freeze({
    context: freeze(plain(context) as object),
    llm: (req: unknown) => call('llm', typeof req === 'string' ? { prompt: req } : req),
    web: freeze({
      search: (query: unknown, opts?: unknown) => call('web.search', query, opts ?? {}),
      open: (url: unknown) => call('web.open', url)
    }),
    generate: (req: unknown) => call('generate', req),
    db: freeze({
      list: (c: unknown) => call('db.list', c),
      get: (c: unknown, id: unknown) => call('db.get', c, id),
      put: (c: unknown, doc: unknown) => call('db.put', c, doc),
      patch: (c: unknown, id: unknown, patch: unknown) => call('db.patch', c, id, patch),
      remove: (c: unknown, id: unknown) => call('db.remove', c, id)
    }),
    fetch: async (url: unknown, init?: unknown) => withJson(await call('fetch', url, init ?? {})),
    readFile: (path: unknown) => call('readFile', path),
    log: logger('log')
  })
}

// ─── Run ─────────────────────────────────────────────────────────────────────

function errorLine(err: unknown): number | undefined {
  const stack = err instanceof Error ? String(err.stack ?? '') : ''
  const m = /stitch-skill\.js:(\d+):\d+/.exec(stack)
  return m ? Number(m[1]) : undefined
}

async function execute(req: { code: string; args: unknown; context: Record<string, unknown> }): Promise<void> {
  const g = scope
  const log = logger('log')
  g.console = freeze({ log, info: logger('info'), debug: log, warn: logger('warn'), error: logger('error'), trace: log, dir: log, table: log })
  g.module = { exports: {} }
  g.exports = (g.module as { exports: unknown }).exports
  const stitch = api(req.context)
  defineProperty(g, 'stitch', { value: stitch, writable: false, configurable: false })
  const code = `${guard(req.code)}\n;typeof run === 'function' ? run : typeof module.exports === 'function' ? module.exports : typeof module.exports.run === 'function' ? module.exports.run : undefined\n//# sourceURL=stitch-skill.js`
  let fn: unknown
  try {
    fn = nativeEval(code)
  } catch (err) {
    send({ type: 'done', ok: false, error: err instanceof Error ? `${err.name}: ${err.message}` : `Uncaught ${show(err)}`, line: err instanceof SyntaxError ? undefined : errorLine(err) })
    return
  }
  if (typeof fn !== 'function') {
    send({ type: 'done', ok: false, error: 'The tool must define async function run(args, stitch).' })
    return
  }
  try {
    const value = await (fn as (a: unknown, s: unknown) => unknown)(req.args, stitch)
    let out: unknown
    try {
      out = value === undefined ? null : plain(value)
    } catch {
      out = String(value)
    }
    send({ type: 'done', ok: true, value: out })
  } catch (err) {
    send({ type: 'done', ok: false, error: err instanceof Error ? err.message : `Uncaught ${show(err)}`, line: errorLine(err) })
  }
}

let started = false
listen('message', (e: MessageEvent) => {
  const msg = e.data as { type?: string; id?: number; ok?: boolean; value?: unknown; error?: string; code?: string; args?: unknown; context?: Record<string, unknown> }
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'reply' && typeof msg.id === 'number') {
    const w = waiting.get(msg.id)
    if (!w) return
    waiting.delete(msg.id)
    if (msg.ok) w.resolve(msg.value)
    else w.reject(new Error(msg.error || 'failed'))
    return
  }
  if (msg.type === 'run' && !started && typeof msg.code === 'string') {
    started = true
    void execute({ code: msg.code, args: msg.args, context: msg.context ?? {} }).catch((err) => send({ type: 'done', ok: false, error: show(err) }))
  }
})

harden()
send({ type: 'ready' })
