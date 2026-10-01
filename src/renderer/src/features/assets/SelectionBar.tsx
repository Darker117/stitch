// Floating bar while selecting assets: count, select all/none, and what to do with them.
import { AnimatePresence, motion } from 'motion/react'
import { CheckSquare, Clapperboard, Download, FolderMinus, Layers, Trash2, X } from 'lucide-react'
import type { Project } from '@shared/types'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { RevealIcon, REVEAL_LABEL } from '@/components/media'
import { Button, IconButton } from '@/components/ui/button'
import { Kbd } from '@/components/ui/misc'
import { Menu, MenuItem } from '@/components/ui/overlay'

export interface SelectionActions {
  onCut: () => void
  onProject: (p: Project) => void
  onReveal: () => void
  onDownload: () => void
  onRemove: () => void
  onDelete: () => void
}

function Count({ n }: { n: number }): React.JSX.Element {
  return (
    <span className="relative inline-flex overflow-hidden tabular-nums">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span key={n} initial={{ y: 10, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -10, opacity: 0 }} transition={spring}>
          {n}
        </motion.span>
      </AnimatePresence>
    </span>
  )
}

export function SelectionBar({
  open,
  compact,
  count,
  viewCount,
  allInView,
  projects,
  onSelectAll,
  onSelectNone,
  onClose,
  actions
}: {
  open: boolean
  compact: boolean
  count: number
  /** Items the current view (grid, or an opened stack) holds — what "Select all" takes. */
  viewCount: number
  allInView: boolean
  projects: Project[]
  onSelectAll: () => void
  onSelectNone: () => void
  onClose: () => void
  actions: SelectionActions
}): React.JSX.Element {
  const none = count === 0
  const selectAll = viewCount > 0 && (
    <button
      onClick={allInView ? onSelectNone : onSelectAll}
      className={cn('shrink-0 rounded-lg px-2.5 font-semibold whitespace-nowrap text-accent transition hover:bg-white/[0.07] active:bg-white/10', compact ? 'h-9 text-[12px]' : 'h-7.5 text-[12px]')}
    >
      {allInView ? 'Select none' : `Select all ${viewCount}`}
    </button>
  )
  const project = (trigger: React.ReactNode): React.ReactNode =>
    projects.length > 0 && (
      <Menu side="top" trigger={trigger}>
        {projects.map((p) => (
          <MenuItem key={p.id} onSelect={() => actions.onProject(p)}>
            {p.name}
          </MenuItem>
        ))}
      </Menu>
    )

  return (
    <AnimatePresence>
      {open &&
        (compact ? (
          <motion.div
            key="bar-phone"
            initial={{ y: 40, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 40, opacity: 0 }}
            transition={spring}
            // Above the phone app's tab bar (--tabbar is only set there).
            className="glass-strong fixed inset-x-2.5 bottom-[calc(var(--tabbar,0px)+var(--sab,0px)+16px)] z-40 rounded-[20px] p-2 shadow-[var(--shadow-pop)]"
          >
            <div className="flex items-center gap-2 pb-2 pl-2.5">
              <CheckSquare className="size-4 text-accent" />
              <span className="text-[13px] font-medium">{none ? 'Tap items to select' : <><Count n={count} /> selected</>}</span>
              <div className="flex-1" />
              {selectAll}
              <IconButton label="Done selecting" className="size-9" onClick={onClose}>
                <X className="size-4" />
              </IconButton>
            </div>
            <div className="flex gap-1.5 [&>*]:h-auto [&>*]:min-w-0 [&>*]:flex-1 [&>*]:flex-col [&>*]:gap-1 [&>*]:py-2.5 [&>*]:text-[11px]">
              <Button size="sm" disabled={none} icon={<Clapperboard className="size-4" />} onClick={actions.onCut}>
                Cut
              </Button>
              {project(
                <Button size="sm" disabled={none} icon={<Layers className="size-4" />}>
                  Project
                </Button>
              )}
              <Button size="sm" disabled={none} icon={<Download className="size-4" />} onClick={actions.onDownload}>
                Save
              </Button>
              <Button size="sm" disabled={none} icon={<RevealIcon className="size-4" />} onClick={actions.onReveal}>
                {REVEAL_LABEL === 'Share' ? 'Share' : 'Open'}
              </Button>
              <Button size="sm" disabled={none} icon={<FolderMinus className="size-4" />} onClick={actions.onRemove}>
                Remove
              </Button>
              <Button size="sm" variant="danger" disabled={none} icon={<Trash2 className="size-4" />} onClick={actions.onDelete}>
                Delete
              </Button>
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="bar-desktop"
            initial={{ y: 40, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 40, opacity: 0 }}
            transition={spring}
            className="glass-strong fixed bottom-5 left-1/2 z-40 flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 rounded-2xl p-2 pl-4 shadow-[var(--shadow-pop)]"
          >
            <CheckSquare className="size-4 shrink-0 text-accent" />
            <span className="text-[12.5px] font-medium whitespace-nowrap">
              {none ? (
                <span className="text-fg-2">
                  Click to select · <Kbd>Shift</Kbd> for a range
                </span>
              ) : (
                <>
                  <Count n={count} /> selected
                </>
              )}
            </span>
            {selectAll}
            <span className="mx-1 h-5 w-px bg-line" />
            <Button size="sm" disabled={none} icon={<Clapperboard className="size-3.5" />} onClick={actions.onCut}>
              <span className="max-lg:hidden">New Studio cut</span>
              <span className="lg:hidden">Cut</span>
            </Button>
            {project(
              <Button size="sm" disabled={none} icon={<Layers className="size-3.5" />}>
                <span className="max-lg:hidden">Add to project</span>
                <span className="lg:hidden">Project</span>
              </Button>
            )}
            <Button size="sm" disabled={none} icon={<Download className="size-3.5" />} onClick={actions.onDownload}>
              Download
            </Button>
            <Button size="sm" disabled={none} icon={<RevealIcon className="size-3.5" />} onClick={actions.onReveal}>
              Show
            </Button>
            <span className="mx-1 h-5 w-px bg-line" />
            <Button size="sm" disabled={none} icon={<FolderMinus className="size-3.5" />} onClick={actions.onRemove} title="Take them out of your library — the files stay on disk">
              <span className="max-lg:hidden">Remove from library</span>
              <span className="lg:hidden">Remove</span>
            </Button>
            <Button size="sm" variant="danger" disabled={none} icon={<Trash2 className="size-3.5" />} onClick={actions.onDelete}>
              Delete
            </Button>
            <IconButton label="Done selecting (Esc)" size="sm" onClick={onClose}>
              <X className="size-4" />
            </IconButton>
          </motion.div>
        ))}
    </AnimatePresence>
  )
}
