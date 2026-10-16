// Workspaces: folders agents work in. New ones go under Documents\Stitch Workspaces; an existing folder can be
// added as-is. The viewer lists one level at a time and reads text files (capped) — only inside a workspace.
import { app, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readdirSync, readSync, closeSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { nanoid } from 'nanoid'
import type { Workspace, WorkspaceEntry, WorkspaceFile } from '@shared/agents'
import type { ID } from '@shared/types'
import { handle } from '../../ipc'
import { db } from '../../store'
import { getSettings, updateSettings } from '../../settings'
import { trashDoc } from '../trash'

const READ_MAX = 256 * 1024
/** Folders the viewer leaves out (version control, dependencies, caches, build output). */
const SKIP = new Set(['.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.cache', '.turbo', '.pytest_cache', '.mypy_cache', 'target', '.gradle', '.idea', '.vs'])

export function workspacesRoot(): string {
  return join(app.getPath('documents'), 'Stitch Workspaces')
}

function safeName(name: string): string {
  const n = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 80)
  return n || 'Workspace'
}

function workspace(id: ID): Workspace {
  const w = db('workspaces').get(id)
  if (!w) throw new Error('That workspace no longer exists')
  if (!existsSync(w.path)) throw new Error(`The folder ${w.path} is gone`)
  return w
}

/** An absolute path inside the workspace, or an error. */
function inside(w: Workspace, rel: string | undefined): string {
  const root = resolve(w.path)
  const abs = resolve(root, rel ?? '')
  const r = relative(root, abs)
  if (r && (r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r))) throw new Error('That path is outside the workspace')
  return abs
}

function newWorkspace(req: { name: string; path?: string; description?: string; agentId?: ID }): Workspace {
  let path = req.path?.trim()
  if (path) {
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`${path} isn't a folder`)
  } else {
    const base = join(workspacesRoot(), safeName(req.name))
    path = base
    for (let i = 2; existsSync(path); i++) path = `${base} ${i}`
    mkdirSync(path, { recursive: true })
  }
  const now = Date.now()
  const w: Workspace = {
    id: nanoid(10),
    name: req.name.trim() || basename(path),
    path,
    description: req.description?.trim() || undefined,
    agentId: req.agentId,
    createdAt: now,
    updatedAt: now,
    openedAt: now
  }
  return db('workspaces').put(w)
}

function files(id: ID, rel?: string): WorkspaceEntry[] {
  const w = workspace(id)
  const dir = inside(w, rel)
  const out: WorkspaceEntry[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && SKIP.has(e.name)) continue
    if (!e.isDirectory() && !e.isFile()) continue
    const abs = join(dir, e.name)
    let size: number | undefined
    let mtime: number | undefined
    try {
      const st = statSync(abs)
      size = e.isFile() ? st.size : undefined
      mtime = st.mtimeMs
    } catch {
      /* listed without details */
    }
    out.push({ path: relative(w.path, abs).split(sep).join('/'), name: e.name, dir: e.isDirectory(), size, mtime })
  }
  return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.dir ? -1 : 1))
}

function readFile(id: ID, rel: string): WorkspaceFile {
  const w = workspace(id)
  const abs = inside(w, rel)
  const st = statSync(abs)
  if (!st.isFile()) throw new Error('Not a file')
  const len = Math.min(st.size, READ_MAX)
  const buf = Buffer.alloc(len)
  const fd = openSync(abs, 'r')
  try {
    readSync(fd, buf, 0, len, 0)
  } finally {
    closeSync(fd)
  }
  const binary = buf.subarray(0, Math.min(len, 8192)).includes(0)
  return { path: rel, text: binary ? '' : buf.toString('utf8'), truncated: st.size > READ_MAX, binary, size: st.size }
}

let codeCmd: Promise<string | null> | null = null

/** VS Code's command line, when installed. */
function vscode(): Promise<string | null> {
  codeCmd ??= new Promise((res) => {
    const local = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd')
    if (existsSync(local)) return res(local)
    execFile('where', ['code'], { windowsHide: true }, (err, out) => res(err ? null : out.split(/\r?\n/).find((l) => l.trim())?.trim() ?? null))
  })
  return codeCmd
}

async function open(id: ID, rel?: string, appName: 'explorer' | 'code' = 'explorer'): Promise<void> {
  const w = workspace(id)
  const abs = inside(w, rel)
  db('workspaces').patch(id, { openedAt: Date.now() })
  if (appName === 'code') {
    const code = await vscode()
    if (!code) throw new Error('VS Code isn’t installed')
    // Through the shell (code.cmd): both paths quoted — VS Code's and the folder's have spaces.
    spawn(`"${code}"`, [`"${abs}"`], { detached: true, stdio: 'ignore', windowsHide: true, shell: true }).unref()
    return
  }
  if (abs !== resolve(w.path) && statSync(abs).isFile()) shell.showItemInFolder(abs)
  else {
    const err = await shell.openPath(abs)
    if (err) throw new Error(err)
  }
}

/**
 * The workspace leaves Stitch and its folder goes to Stitch's Trash (restorable from there — folder, agents and the
 * new-chat default come back with it). Agents and the new-chat default stop pointing at it meanwhile; chats keep their
 * history and work in Stitch's scratch folder.
 */
async function trash(id: ID): Promise<{ trashed: string }> {
  const w = db('workspaces').get(id)
  if (!w) throw new Error('That workspace no longer exists')
  const root = resolve(w.path)
  // Never a drive root, the user's home or Stitch's own data.
  const forbidden = [resolve(app.getPath('home')), resolve(app.getPath('userData')), resolve(app.getPath('documents')), resolve(app.getPath('desktop')), resolve(workspacesRoot())]
  if (/^[a-z]:\\?$/i.test(root) || forbidden.some((f) => f.toLowerCase() === root.toLowerCase())) throw new Error(`${root} can’t be moved to the Trash from Stitch`)
  const agents = db('agents')
    .list()
    .filter((a) => a.workspaceId === id)
  const wasDefault = getSettings().agents?.workspace === id
  if (!trashDoc('workspaces', id, { meta: { workspaceAgents: agents.map((a) => a.id), defaultWorkspace: wasDefault } }, { files: existsSync(root) ? [root] : [] })) db('workspaces').delete(id)
  for (const a of agents) db('agents').patch(a.id, { workspaceId: undefined })
  if (wasDefault) updateSettings({ agents: { workspace: '' } })
  return { trashed: root }
}

export function registerWorkspaces(): void {
  handle('agents:newWorkspace', (req) => newWorkspace(req))
  handle('agents:files', (id, rel) => files(id, rel))
  handle('agents:readFile', (id, rel) => readFile(id, rel))
  handle('agents:open', (id, rel, appName) => open(id, rel, appName))
  handle('agents:trashWorkspace', (id) => trash(id))
}

/** A workspace's folder, checked (for harness sessions). */
export function workspacePath(id: ID | undefined): string | undefined {
  if (!id) return undefined
  const w = db('workspaces').get(id)
  return w && existsSync(w.path) ? w.path : undefined
}
