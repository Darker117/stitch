// Card files without Chub: pick (or drop) a Tavern card PNG / JSON / CharX, a lorebook or a preset → it is
// read first (`chub:readFile`) and shown in the details view, whose actions import it (`chub:importFile`).
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { FileUp } from 'lucide-react'
import type { ChubDetails } from '@shared/chub'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { toast } from '@/stores/toast'
import { chubCall } from './api'
import { ChubDetailsDialog, type DetailsContext } from './Details'

export const CARD_EXTENSIONS = ['png', 'json', 'charx', 'webp']

function isCardFile(name: string): boolean {
  return CARD_EXTENSIONS.includes(name.split('.').pop()?.toLowerCase() ?? '')
}

/**
 * Open card files: `pick()` asks for one, `open(path)` reads one; `element` is the details dialog to render.
 * `ctx` makes the dialog's main action "Add to <story>".
 */
export function useCardFile(ctx?: DetailsContext): { pick: () => Promise<void>; open: (path: string) => Promise<void>; element: React.JSX.Element; reading: boolean } {
  const [file, setFile] = useState<{ path: string; details: ChubDetails } | null>(null)
  const [reading, setReading] = useState(false)
  const open = useCallback(async (path: string) => {
    setReading(true)
    try {
      const details = await chubCall('chub:readFile', path)
      // A card PNG (or a CharX icon) is its own picture.
      if (details.picture && !details.item.avatarUrl) details.item = { ...details.item, avatarUrl: fileUrl(details.picture) }
      setFile({ path, details })
    } catch (err) {
      const name = path.split(/[\\/]/).pop()
      toast.error(`${name ?? 'That file'} isn’t a card Stitch can read`, errorText(err))
    } finally {
      setReading(false)
    }
  }, [])
  // Dev: capture scripts open a card file without the native picker (`window.__chub.openFile(path)`).
  useEffect(() => {
    if (!import.meta.env.DEV) return
    const w = window as unknown as { __chub?: Record<string, unknown> }
    w.__chub = { ...w.__chub, openFile: open }
  }, [open])
  const pick = useCallback(async () => {
    const [path] = await invoke('sys:pickFiles', { title: 'Import a character card, lorebook or preset', filters: [{ name: 'Cards, lorebooks, presets', extensions: CARD_EXTENSIONS }] })
    if (path) await open(path)
  }, [open])
  const element = <ChubDetailsDialog item={file?.details.item ?? null} details={file?.details} file={file?.path} onClose={() => setFile(null)} ctx={ctx} />
  return { pick, open, element, reading }
}

/**
 * Page-wide card drop without wrapping the page: listens on the window while mounted. Drops a drop zone on the
 * page already handled (it called preventDefault) are left alone.
 */
export function CardDropListener({ onFile, label = 'Drop a character card, lorebook or preset' }: { onFile: (path: string) => void; label?: string }): React.JSX.Element | null {
  const [over, setOver] = useState(false)
  const cb = useRef(onFile)
  cb.current = onFile
  useEffect(() => {
    if (isPhone) return
    let depth = 0
    const files = (e: globalThis.DragEvent): boolean => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files')
    const enter = (e: globalThis.DragEvent): void => {
      if (!files(e)) return
      depth++
      setOver(!e.defaultPrevented)
    }
    const overFn = (e: globalThis.DragEvent): void => {
      if (!files(e)) return
      if (e.defaultPrevented) {
        setOver(false)
        return
      }
      e.preventDefault()
      setOver(true)
    }
    const leave = (): void => {
      depth = Math.max(0, depth - 1)
      if (!depth) setOver(false)
    }
    const drop = (e: globalThis.DragEvent): void => {
      depth = 0
      setOver(false)
      if (e.defaultPrevented || !e.dataTransfer) return
      const f = [...e.dataTransfer.files].find((x) => isCardFile(x.name))
      if (!f) return
      e.preventDefault()
      const path = window.stitch.pathForFile(f)
      if (path) cb.current(path)
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', overFn)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', overFn)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [])
  if (isPhone) return null
  return createPortal(
    <AnimatePresence>
      {over && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease }}
          className="pointer-events-none fixed inset-3 z-40 grid place-items-center rounded-[18px] border-2 border-dashed border-[color-mix(in_oklab,var(--accent)_60%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] backdrop-blur-sm"
        >
          <div className="glass-strong flex items-center gap-2.5 rounded-2xl px-4 py-3 text-[13px] font-medium shadow-[var(--shadow-pop)]">
            <FileUp className="size-4 text-accent" /> {label}
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  )
}
