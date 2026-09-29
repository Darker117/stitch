// Navigation from actions that run outside a component (Open in Studio): the host registers the router's
// navigate; the hash is the fallback.
import type { ID } from '@shared/types'
import { errorText } from '@/lib/api'
import { toast } from '@/stores/toast'
import { openSongInStudio } from '../../daw/open'

let navigate: ((path: string) => void) | null = null

export function setNavigate(fn: ((path: string) => void) | null): void {
  navigate = fn
}

export function go(path: string): void {
  if (navigate) navigate(path)
  else window.location.hash = `#${path}`
}

/** "Open in Studio": a DAW project with the song (and its stems) → the project page. */
export async function openInStudio(songId: ID): Promise<void> {
  try {
    const id = await openSongInStudio(songId)
    go(`/studio/music/project/${id}`)
  } catch (err) {
    toast.error('Couldn’t open it in the Studio', errorText(err))
  }
}
