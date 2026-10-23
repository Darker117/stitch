// JSON over the phone WebSocket, with binary values (Uint8Array/Buffer) carried as base64.

const BYTES = '$b64'

/**
 * JSON drops `undefined` object values (and turns array ones into null), so `db.patch(…, { field: undefined })` from
 * a phone reached handlers as `{}` and cleared nothing. Phones that know this PC restores them (`WIRE_CAPS` in the
 * `ready` message) send each one in a call's arguments as `{ "$undef": 1 }`; `restoreUndefined` turns them back into
 * keys / entries holding undefined — what Electron's IPC hands handlers from the PC's own window.
 */
const UNDEF = '$undef'
/** What this PC's wire understands, told to phones in `ready` (older PCs send none: phones then don't mark). */
/** `resume`: link sessions — numbered events replayed after a drop, calls answered once by request id (`sessions.ts`). */
export const WIRE_CAPS = ['undefined', 'resume']

export function encode(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object') {
      if (v instanceof Uint8Array) return { [BYTES]: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') }
      // Buffer.toJSON runs before the replacer sees the value.
      if ((v as { type?: string }).type === 'Buffer' && Array.isArray((v as { data?: unknown }).data)) {
        return { [BYTES]: Buffer.from((v as { data: number[] }).data).toString('base64') }
      }
    }
    return v
  })
}

export function decode<T = unknown>(text: string): T {
  // Most messages carry no binary: parse them without the reviver.
  if (!text.includes(`"${BYTES}"`)) return JSON.parse(text) as T
  return JSON.parse(text, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v[BYTES] === 'string' && Object.keys(v).length === 1) {
      const buf = Buffer.from(v[BYTES] as string, 'base64')
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    return v
  }) as T
}

/** Whether a message's text may carry undefined markers (a cheap check before walking its arguments). */
export function hasUndefinedMarks(text: string): boolean {
  return text.includes(`"${UNDEF}"`)
}

function isUndefinedMark(v: unknown): boolean {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array) && (v as Record<string, unknown>)[UNDEF] === 1 && Object.keys(v).length === 1
}

/** Decoded arguments with every undefined marker put back as undefined, in place (iterative: no depth limit). */
export function restoreUndefined<T>(value: T): T {
  if (isUndefinedMark(value)) return undefined as T
  const stack: unknown[] = [value]
  while (stack.length) {
    const v = stack.pop()
    if (!v || typeof v !== 'object' || v instanceof Uint8Array) continue
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        if (isUndefinedMark(v[i])) v[i] = undefined
        else stack.push(v[i])
      }
      continue
    }
    const o = v as Record<string, unknown>
    for (const k of Object.keys(o)) {
      // defineProperty: a key named "__proto__" (an own property JSON.parse made) stays a plain key.
      if (isUndefinedMark(o[k])) Object.defineProperty(o, k, { value: undefined, writable: true, enumerable: true, configurable: true })
      else stack.push(o[k])
    }
  }
  return value
}
