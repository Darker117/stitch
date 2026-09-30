// A library item shown over whatever page is open (open_asset): the app's own lightbox in a lazily mounted root,
// like the flow plan dialog — no page has to be navigated to or know about it.
import { createRoot } from 'react-dom/client'
import { create } from 'zustand'
import type { ID } from '@shared/types'
import { AssetLightbox } from '@/components/media'

const useViewer = create<{ id: ID | null }>(() => ({ id: null }))

function ViewerHost(): React.JSX.Element {
  const id = useViewer((s) => s.id)
  return <AssetLightbox assetId={id} onClose={() => useViewer.setState({ id: null })} />
}

let mounted = false

/** Show a library item full screen (Close / a click outside hides it). False without a window to show it in. */
export function showAsset(id: ID): boolean {
  if (typeof document === 'undefined') return false
  if (!mounted) {
    mounted = true
    const el = document.createElement('div')
    el.id = 'stitch-agent-viewer'
    document.body.appendChild(el)
    createRoot(el).render(<ViewerHost />)
  }
  useViewer.setState({ id })
  return true
}
