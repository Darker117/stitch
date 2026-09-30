// A workspace's files: a lazy tree (one folder level per `agents:files` call) and a read-only viewer with line
// numbers (`agents:readFile`; big files show their first part, binaries a note — pictures preview on the PC).
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronRight, ExternalLink, File, FileCode2, FileImage, FileJson, FileText, Folder, FolderOpen, RefreshCw } from 'lucide-react'
import type { Workspace, WorkspaceEntry, WorkspaceFile } from '@shared/agents'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { isPhone, useCompact } from '@/lib/platform'
import { cn, formatBytes } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { IconButton } from '@/components/ui/button'
import { Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { openWorkspace } from './parts'

const CODE = /\.(tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|lua|sh|ps1|bat|css|scss|html?|vue|svelte|sql|toml|ya?ml|xml|ini|glsl|wgsl)$/i
const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i

function fileIcon(name: string): React.ReactNode {
  if (/\.json$/i.test(name)) return <FileJson />
  if (IMAGE.test(name)) return <FileImage />
  if (CODE.test(name)) return <FileCode2 />
  if (/\.(md|mdx|txt|rst|log|csv)$/i.test(name) || !name.includes('.')) return <FileText />
  return <File />
}

type Listing = WorkspaceEntry[] | { error: string } | 'loading'

function sortEntries(list: WorkspaceEntry[]): WorkspaceEntry[] {
  return [...list].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
}

function Tree({
  w,
  rel,
  depth,
  lists,
  open,
  selected,
  onToggle,
  onPick
}: {
  w: Workspace
  rel: string
  depth: number
  lists: Record<string, Listing>
  open: Set<string>
  selected?: string
  onToggle: (rel: string) => void
  onPick: (e: WorkspaceEntry) => void
}): React.JSX.Element {
  const list = lists[rel]
  const pad = 8 + depth * 14
  if (list === undefined || list === 'loading')
    return (
      <div className="flex h-7 items-center gap-2 text-[11.5px] text-fg-3" style={{ paddingLeft: pad + 18 }}>
        <Spinner className="size-3" /> Loading…
      </div>
    )
  if (!Array.isArray(list))
    return (
      <div className="py-1 pr-2 text-[11.5px] text-danger" style={{ paddingLeft: pad + 18 }}>
        {list.error}
      </div>
    )
  if (!list.length)
    return (
      <div className="py-1 text-[11.5px] text-fg-3" style={{ paddingLeft: pad + 18 }}>
        Empty
      </div>
    )
  return (
    <>
      {list.map((e) => {
        const isOpen = e.dir && open.has(e.path)
        return (
          <div key={e.path}>
            <button
              onClick={() => (e.dir ? onToggle(e.path) : onPick(e))}
              title={e.path}
              data-on={selected === e.path ? 'true' : undefined}
              className={cn(
                'clay-ghost group flex h-7 w-full items-center gap-1.5 rounded-lg pr-2 text-left text-[12.5px] max-md:h-10 max-md:text-[13px]',
                selected === e.path ? 'text-fg' : 'text-fg-2 hover:text-fg'
              )}
              style={{ paddingLeft: pad }}
            >
              <ChevronRight className={cn('size-3 shrink-0 text-fg-3 transition-transform duration-200', !e.dir && 'invisible', isOpen && 'rotate-90')} />
              <span className={cn('shrink-0 transition-[color,filter] duration-200 [&>svg]:size-3.5', selected === e.path ? 'glow-accent' : e.dir ? 'text-accent/80' : 'text-fg-3')}>{e.dir ? isOpen ? <FolderOpen /> : <Folder /> : fileIcon(e.name)}</span>
              <span className="min-w-0 flex-1 truncate">{e.name}</span>
              {!e.dir && e.size !== undefined && <span className="shrink-0 text-[10.5px] text-fg-3 tabular-nums opacity-0 transition-opacity group-hover:opacity-100 max-md:opacity-100">{formatBytes(e.size)}</span>}
            </button>
            {isOpen && <Tree w={w} rel={e.path} depth={depth + 1} lists={lists} open={open} selected={selected} onToggle={onToggle} onPick={onPick} />}
          </div>
        )
      })}
    </>
  )
}

/** Line numbers + text as two `<pre>`s: cheap even for a few thousand lines. */
const CodeView = memo(function CodeView({ text }: { text: string }) {
  const lines = useMemo(() => {
    const n = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    return Array.from({ length: Math.max(1, n) }, (_, i) => i + 1).join('\n')
  }, [text])
  return (
    <div className="selectable flex min-w-max font-mono text-[12px] leading-[1.65]">
      <pre className="sticky left-0 shrink-0 border-r border-line bg-[color-mix(in_oklab,var(--panel-solid)_88%,transparent)] py-3 pr-3 pl-4 text-right text-fg-3/70 select-none">{lines}</pre>
      <pre className="py-3 pr-6 pl-4 text-fg-2">{text}</pre>
    </div>
  )
})

function Viewer({ w, entry, file, error, loading }: { w: Workspace; entry?: WorkspaceEntry; file?: WorkspaceFile; error?: string; loading: boolean }): React.JSX.Element {
  if (!entry)
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        <div>
          <FileText className="mx-auto size-6 text-fg-3" />
          <div className="mt-2 text-[12.5px] text-fg-3">Pick a file to read it here.</div>
        </div>
      </div>
    )
  const abs = `${w.path.replace(/[\\/]+$/, '')}${w.path.includes('\\') ? '\\' : '/'}${entry.path.replace(/\//g, w.path.includes('\\') ? '\\' : '/')}`
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line pr-1.5 pl-4">
        <span className="shrink-0 text-fg-3 [&>svg]:size-3.5">{fileIcon(entry.name)}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-2" title={entry.path}>
          {entry.path}
        </span>
        {file && <span className="shrink-0 text-[11px] text-fg-3 tabular-nums">{formatBytes(file.size)}</span>}
        {!isPhone && (
          <IconButton label="Show in Explorer" size="sm" onClick={() => void openWorkspace(w, 'explorer', entry.path)}>
            <ExternalLink className="size-3.5" />
          </IconButton>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {loading ? (
          <div className="grid h-full place-items-center">
            <Spinner className="size-6" />
          </div>
        ) : error ? (
          <div className="p-4 text-[12px] text-danger">{error}</div>
        ) : file?.binary ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            {IMAGE.test(entry.name) && !isPhone ? (
              <img src={fileUrl(abs)} alt="" className="max-h-[70%] max-w-full rounded-lg object-contain shadow-[0_20px_50px_-20px_rgb(0_0_0/0.8)]" />
            ) : (
              <File className="size-7 text-fg-3" />
            )}
            <div className="text-[12px] text-fg-3">Not a text file · {formatBytes(file.size)}</div>
          </div>
        ) : file ? (
          <>
            {file.truncated && <div className="sticky top-0 left-0 z-10 border-b border-line bg-[var(--panel-strong)] px-4 py-1.5 text-[11px] text-fg-3 backdrop-blur-xl">Showing the first {formatBytes(file.text.length)} of {formatBytes(file.size)}.</div>}
            <CodeView text={file.text} />
          </>
        ) : null}
      </div>
    </div>
  )
}

export function FileBrowser({ w, className }: { w: Workspace; className?: string }): React.JSX.Element {
  const compact = useCompact()
  const [lists, setLists] = useState<Record<string, Listing>>({})
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [entry, setEntry] = useState<WorkspaceEntry>()
  const [file, setFile] = useState<WorkspaceFile>()
  const [fileError, setFileError] = useState<string>()
  const [fileLoading, setFileLoading] = useState(false)
  const [viewerOpen, setViewerOpen] = useState(false)

  const load = useCallback(
    async (rel: string) => {
      setLists((l) => ({ ...l, [rel]: l[rel] && Array.isArray(l[rel]) ? l[rel] : 'loading' }))
      try {
        const list = await invoke('agents:files', w.id, rel || undefined)
        setLists((l) => ({ ...l, [rel]: sortEntries(list) }))
      } catch (err) {
        setLists((l) => ({ ...l, [rel]: { error: errorText(err) } }))
      }
    },
    [w.id]
  )

  useEffect(() => {
    setLists({})
    setOpen(new Set())
    setEntry(undefined)
    setFile(undefined)
    void load('')
  }, [w.id, load])

  const toggle = (rel: string): void => {
    setOpen((o) => {
      const n = new Set(o)
      if (n.has(rel)) n.delete(rel)
      else {
        n.add(rel)
        if (!lists[rel] || !Array.isArray(lists[rel])) void load(rel)
      }
      return n
    })
  }

  const pick = async (e: WorkspaceEntry): Promise<void> => {
    setEntry(e)
    setFile(undefined)
    setFileError(undefined)
    setFileLoading(true)
    if (compact) setViewerOpen(true)
    try {
      setFile(await invoke('agents:readFile', w.id, e.path))
    } catch (err) {
      setFileError(errorText(err))
    } finally {
      setFileLoading(false)
    }
  }

  const refresh = (): void => {
    void load('')
    for (const rel of open) void load(rel)
    if (entry) void pick(entry)
  }

  const tree = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-line pr-1.5 pl-4">
        <span className="label-caps">Files</span>
        <IconButton label="Refresh" size="sm" onClick={refresh}>
          <RefreshCw className="size-3.5" />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        <Tree w={w} rel="" depth={0} lists={lists} open={open} selected={entry?.path} onToggle={toggle} onPick={(e) => void pick(e)} />
      </div>
    </div>
  )

  if (compact)
    return (
      <div className={cn('glass hairline overflow-hidden rounded-2xl', className)}>
        {tree}
        <Dialog open={viewerOpen} onOpenChange={setViewerOpen} title={entry?.name} className="h-[88vh]">
          <div className="h-[calc(88vh-96px)]">
            <Viewer w={w} entry={entry} file={file} error={fileError} loading={fileLoading} />
          </div>
        </Dialog>
      </div>
    )

  return (
    <div className={cn('glass hairline flex min-h-0 overflow-hidden rounded-2xl', className)}>
      <div className="w-[260px] shrink-0 border-r border-line max-lg:w-[220px]">{tree}</div>
      <div className="min-w-0 flex-1">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={entry?.path ?? 'none'} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18, ease }} className="h-full">
            <Viewer w={w} entry={entry} file={file} error={fileError} loading={fileLoading} />
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  )
}
