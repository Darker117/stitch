// Asking before library media is deleted from anywhere (the lightbox, Generate's feed, voice history): the Assets
// page's own dialog — what still uses them, Delete or Remove from library instead — mounted once in its own root.
import { createRoot } from 'react-dom/client'
import { create } from 'zustand'
import type { ID } from '@shared/types'
import { DeleteDialog } from './DeleteDialog'

const useAsk = create<{ ids: ID[]; open: boolean }>(() => ({ ids: [], open: false }))

function Host(): React.JSX.Element {
  const { ids, open } = useAsk()
  const close = (): void => useAsk.setState({ open: false })
  return <DeleteDialog ids={ids} open={open} onClose={close} onDone={close} />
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
  useAsk.setState({ ids, open: true })
}
