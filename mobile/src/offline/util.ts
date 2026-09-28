// Small helpers for the offline copy.
import type { CollectionName } from '@shared/types'

/** Collections the phone keeps a copy of. */
export const MIRRORED = ['adventures', 'scenarios', 'characters', 'scripts', 'chats', 'connectors', 'assets', 'skills'] as const
export type MirroredCol = (typeof MIRRORED)[number]

/** Collections that can be changed offline (and so show up in the sync sheet). */
export const WRITABLE = ['adventures', 'scenarios', 'characters', 'scripts', 'chats'] as const
export type WritableCol = (typeof WRITABLE)[number]

export const isMirrored = (c: unknown): c is MirroredCol => (MIRRORED as readonly string[]).includes(c as string)
export const isWritable = (c: unknown): c is WritableCol => (WRITABLE as readonly string[]).includes(c as string)

export type Doc = { id: string; [k: string]: unknown }

/** Stable hash of a document's content (the PC's store doesn't bump `updatedAt` on every write). */
export function hashDoc(doc: unknown): string {
  const s = JSON.stringify(doc ?? null)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + `:${s.length}`
}

/** Replace every string in a JSON value that is a key of `map` (asset ids made on the phone → the PC's). */
export function remap<T>(value: T, map: Map<string, string>): T {
  if (!map.size) return value
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return map.get(v) ?? v
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v
  }
  return walk(value) as T
}

/** Every string in a JSON value that looks like an id made on the phone. */
export function localIdsIn(value: unknown, isLocal: (s: string) => boolean): Set<string> {
  const out = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (isLocal(v)) out.add(v)
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(value)
  return out
}

export const KIND_LABEL: Record<WritableCol, string> = { adventures: 'Story', scenarios: 'Scenario', characters: 'Character', scripts: 'Script', chats: 'Chat' }

/** Title of a document for lists. */
export function titleOf(col: CollectionName, doc: Doc | null | undefined): string {
  if (!doc) return 'Untitled'
  const t = (doc.title ?? doc.name) as string | undefined
  return t?.trim() || (col === 'adventures' ? 'Untitled adventure' : col === 'chats' ? 'New chat' : 'Untitled')
}

/** When it was last played / edited (best effort). */
export function timeOf(doc: Doc | null | undefined): number {
  if (!doc) return 0
  const d = doc as { lastPlayedAt?: number; updatedAt?: number; createdAt?: number; actions?: { createdAt?: number }[]; messages?: { createdAt?: number }[] }
  const last = d.actions?.[d.actions.length - 1]?.createdAt ?? d.messages?.[d.messages.length - 1]?.createdAt ?? 0
  return Math.max(d.lastPlayedAt ?? 0, d.updatedAt ?? 0, last, d.createdAt ?? 0)
}

/** One line of the newest passage / message / description. */
export function previewOf(col: CollectionName, doc: Doc | null | undefined): string {
  if (!doc) return ''
  const d = doc as { actions?: { type: string; text: string }[]; messages?: { content: string }[]; description?: string; opening?: string; appearance?: string; entry?: string }
  let text = ''
  if (col === 'adventures') text = [...(d.actions ?? [])].reverse().find((a) => a.type !== 'see' && a.text?.trim())?.text ?? ''
  else if (col === 'chats') text = [...(d.messages ?? [])].reverse().find((m) => m.content?.trim())?.content ?? ''
  else text = d.description || d.opening || d.appearance || ''
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 110 ? `${flat.slice(0, 108).trimEnd()}…` : flat
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  const mb = bytes / 1024 ** 2
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}
