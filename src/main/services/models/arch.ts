// A model file's family read from its own safetensors header (`@shared/model-arch archFromHeader`): the first 8 bytes say
// how long the JSON header is, the header lists every tensor with its shape — no weights are read. Asynchronous and
// cached by path + size + modified time, in memory and in `<userData>/data/model-arch.json`, so a library scan reads each
// file once (a drive busy streaming a model must never hold the main thread — see CLAUDE.md).
import { app } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { open, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { archFromHeader, bundledParts, SHAPE_KEYS, type HeaderFacts, type ModelArch } from '@shared/model-arch'

/** Folders whose files are whole models (not LoRAs, encoders, VAEs). */
export const ARCH_FOLDERS = new Set(['checkpoints', 'diffusion_models', 'unet'])
/** Headers bigger than this aren't a model's (a corrupt file). */
const MAX_HEADER = 64 * 1024 * 1024

type Entry = { arch: ModelArch; bundles: ('clip' | 'vae')[]; size: number; mtime: number }
export type ArchFacts = Pick<Entry, 'arch' | 'bundles'>
let known: Record<string, Entry> | undefined
let dirty = false
let saving: NodeJS.Timeout | undefined

const file = (): string => join(app.getPath('userData'), 'data', 'model-arch.json')

async function load(): Promise<Record<string, Entry>> {
  if (known) return known
  try {
    known = JSON.parse(await readFile(file(), 'utf8')) as Record<string, Entry>
  } catch {
    known = {}
  }
  return known
}

function save(): void {
  dirty = true
  if (saving) return
  saving = setTimeout(() => {
    saving = undefined
    if (!dirty || !known) return
    dirty = false
    const f = file()
    if (!existsSync(dirname(f))) mkdirSync(dirname(f), { recursive: true })
    void writeFile(f, JSON.stringify(known)).catch(() => {})
  }, 2000)
}

/** The tensors and metadata of a .safetensors file. */
export async function readHeader(path: string): Promise<HeaderFacts | undefined> {
  const fh = await open(path, 'r')
  try {
    const len = Buffer.alloc(8)
    await fh.read(len, 0, 8, 0)
    const n = Number(len.readBigUInt64LE(0))
    if (!n || n > MAX_HEADER) return undefined
    const buf = Buffer.alloc(n)
    await fh.read(buf, 0, n, 8)
    const json = JSON.parse(buf.toString('utf8')) as Record<string, { shape?: number[] } | Record<string, string>>
    const keys: string[] = []
    const shapes: Record<string, number[]> = {}
    for (const [k, v] of Object.entries(json)) {
      if (k === '__metadata__') continue
      keys.push(k)
      const s = (v as { shape?: number[] }).shape
      if (s && SHAPE_KEYS.some((want) => k === want || k.endsWith(`.${want}`))) shapes[k] = s
    }
    const meta = json.__metadata__ as Record<string, string> | undefined
    return { keys, shapes, ...(meta ? { meta: Object.fromEntries(Object.entries(meta).filter(([k]) => k.startsWith('modelspec.')).map(([k, v]) => [k, String(v).slice(0, 200)])) } : {}) }
  } finally {
    await fh.close()
  }
}

/** A whole model's family and what it bundles (cached), or undefined for files that aren't safetensors / couldn't be read. */
export async function archOf(path: string, name: string, size: number, mtime: number): Promise<ArchFacts | undefined> {
  if (!/\.safetensors$/i.test(path)) return undefined
  const cache = await load()
  const hit = cache[path]
  if (hit && hit.size === size && hit.mtime === mtime && Array.isArray(hit.bundles)) return hit
  try {
    const h = await readHeader(path)
    if (!h) return undefined
    const entry: Entry = { arch: archFromHeader(h, name.split('/').pop() ?? name), bundles: bundledParts(h), size, mtime }
    cache[path] = entry
    save()
    return entry
  } catch {
    return undefined
  }
}
