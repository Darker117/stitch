// sys:* channels on the phone: pickers open on the phone (files are uploaded to the PC), folders are
// browsed on the PC, "open"/"show in folder" hand PC files to the phone's share sheet, and "download" saves files
// onto the phone (its gallery / Music / Downloads) — so does an export the PC wrote where the phone's save dialog said.
import { create } from 'zustand'
import type { DownloadFile } from '@shared/ipc'
import { toast, useToasts } from '@/stores/toast'
import { invoke } from '@/lib/api'
import { openExternal, openPcFile, pickPhoneFiles, prepareUpload, saveToPhone, uploadToPc } from './files'
import { merge, override } from './router'

interface FolderRequest {
  title?: string
  defaultPath?: string
  resolve: (path: string | null) => void
}

/** The PC folder browser sheet (rendered by the mobile shell). */
export const useFolderPicker = create<{ req: FolderRequest | null }>(() => ({ req: null }))

function pickPcFolder(opts: { title?: string; defaultPath?: string }): Promise<string | null> {
  return new Promise((resolve) => useFolderPicker.setState({ req: { ...opts, resolve } }))
}

/** Transfers shown as a toast-like pill by the shell: uploads to the PC (`up`) and downloads onto the phone (`down`). */
export const useUploads = create<{ active: { id: number; name: string; progress: number; dir: 'up' | 'down' }[] }>(() => ({ active: [] }))

let transferSeq = 0
async function tracked<T>(name: string, dir: 'up' | 'down', fn: (progress: (p: number) => void) => Promise<T>): Promise<T> {
  const id = ++transferSeq
  useUploads.setState((s) => ({ active: [...s.active, { id, name, progress: 0, dir }] }))
  try {
    return await fn((p) => useUploads.setState((s) => ({ active: s.active.map((a) => (a.id === id ? { ...a, progress: p } : a)) })))
  } finally {
    useUploads.setState((s) => ({ active: s.active.filter((a) => a.id !== id) }))
  }
}

async function uploadAll(files: File[]): Promise<string[]> {
  const out: string[] = []
  for (const f of files) {
    const label = f.name || 'a file'
    try {
      const { blob, name } = await prepareUpload(f)
      out.push(await tracked(name, 'up', (progress) => uploadToPc(blob, name, progress)))
    } catch (err) {
      toast.error(`Couldn't send ${label} to your PC`, err instanceof Error ? err.message : String(err))
    }
  }
  return out
}

/** Download onto the phone, one file after another, with the shell's progress pill. */
function downloadAll(files: DownloadFile[]): ReturnType<typeof saveToPhone> {
  return saveToPhone(files, (name, run) => tracked(name, 'down', run))
}

const FILE_LIKE = /\.[a-z0-9]{2,5}$/i
/** Paths the phone asked the PC to save into (exports) — saved onto the phone once written. */
const savedOnPc = new Set<string>()
/** PC writers a phone may point at its exports: the index of the destination argument (see `server.ts EXPORT_DEST`). */
const WRITERS: Record<string, number> = { 'sys:writeText': 0, 'assets:copyTo': 1, 'music:convert': 2, 'music:writeFile': 0, 'music:exportProject': 1 }

export function installSystem(): void {
  override('sys:pickFiles', async ([opts]) => {
    const files = await pickPhoneFiles((opts ?? {}) as Parameters<typeof pickPhoneFiles>[0])
    if (!files.length) return []
    return uploadAll(files)
  })

  override('sys:pickFolder', ([opts]) => pickPcFolder((opts ?? {}) as { title?: string; defaultPath?: string }))

  override('sys:saveDialog', async ([opts]) => {
    const o = (opts ?? {}) as { defaultPath?: string; filters?: { extensions: string[] }[] }
    let name = o.defaultPath?.split(/[\\/]/).pop() || 'export'
    const ext = o.filters?.[0]?.extensions?.[0]
    if (ext && !name.toLowerCase().endsWith(`.${ext.toLowerCase()}`)) name += `.${ext}`
    const path = await invoke('remote:savePath', name)
    savedOnPc.add(path)
    return path
  })

  // A PC writer that filled a path the save dialog above chose: that file goes onto the phone.
  for (const [ch, at] of Object.entries(WRITERS)) {
    merge(ch, async (result, args) => {
      await bringHome(String(args[at] ?? ''))
      return result
    })
  }

  override('sys:download', async ([files]) => {
    const list = ((files ?? []) as DownloadFile[]).filter((f) => f?.path)
    return list.length ? downloadAll(list) : { saved: 0, failed: [], where: '' }
  })

  override('sys:openPath', async ([path]) => {
    const p = String(path ?? '')
    if (FILE_LIKE.test(p)) await openPcFile(p).catch((err) => toast.error("Couldn't open that file", String(err?.message ?? err)))
    else toast.info('That folder is on your PC', p)
    return undefined
  })

  override('sys:showInFolder', async ([path]) => {
    const p = String(path ?? '')
    await openPcFile(p).catch((err) => toast.error("Couldn't open that file", String(err?.message ?? err)))
    return undefined
  })

  override('sys:openExternal', async ([url]) => {
    await openExternal(String(url))
    return undefined
  })
}

/**
 * After the PC writes an export the phone asked for (into Stitch/exports there), save it onto the phone too — a
 * "download" or "export" on the phone ends up on the phone. Share stays one tap away.
 */
async function bringHome(path: string): Promise<void> {
  if (!path || !savedOnPc.delete(path)) return
  const name = path.split(/[\\/]/).pop() ?? path
  const share = { label: 'Share', run: () => void openPcFile(path).catch((err) => toast.error("Couldn't open that file", String(err?.message ?? err))) }
  const res = await downloadAll([{ path }])
  if (res.saved) useToasts.getState().push({ title: `Saved ${name}`, body: res.where, tone: 'success', ms: 7000, action: share })
  else useToasts.getState().push({ title: `${name} is only on your PC`, body: `It's in Stitch/exports there. ${res.failed[0]?.error ?? ''}`.trim(), tone: 'error', ms: 9000, action: share })
}
