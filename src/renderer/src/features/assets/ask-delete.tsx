// Asking before library media is deleted from anywhere (the lightbox, Generate's feed, voice history): the Assets
// page's own dialog — what still uses them, Move to Trash or Remove from library instead — mounted once in its own root.
import { createRoot } from 'react-dom/client'
import { create } from 'zustand'
import type { Asset, ID } from '@shared/types'
import { db } from '@/stores/db'
import { DeleteDialog, trashedToast } from './DeleteDialog'

// `before` = the documents as they were when asked (the toast's Undo puts them back).
const useAsk = create<{ ids: ID[]; open: boolean; before: Asset[] }>(() => ({ ids: [], open: false, before: [] }))

function Host(): React.JSX.Element {
  const { ids, open, before } = useAsk()
  const close = (): void => useAsk.setState({ open: false })
  return (
    <DeleteDialog
      ids={ids}
      open={open}
      onClose={close}
      onDone={(res, files) => {
        close()
        trashedToast(before, res, files)
      }}
    />
  )
}

let mounted = false

/** Ask before deleting these assets (nothing happens until the user picks Delete or Remove from library). */
export function askToDelete(ids: ID[]): void {
  if (!ids.length) return
  if (!mounted && typeof document !== 'undefined') {
    mounted = true
    const el = document.createElement('div')
    el.id = 'stitch-ask-delete'
    document.body.appendChild(el)
    createRoot(el).render(<Host />)
  }
  useAsk.setState({ ids, open: true, before: ids.map((id) => db.get('assets', id)).filter((a): a is Asset => !!a) })
}
