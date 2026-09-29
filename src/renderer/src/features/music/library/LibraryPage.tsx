// Library: Songs, Playlists, Workspaces, Studio Projects, Voices, Lyrics, Styles, Artwork, History (+ Trash),
// with "+ Audio" upload. Route: /studio/music/library/:tab/:id?
import { useNavigate, useParams } from 'react-router'
import { motion } from 'motion/react'
import { Plus, Trash2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useCollection } from '@/stores/db'
import { Button } from '@/components/ui/button'
import { Tabs } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/overlay'
import { uploadAudio } from './ops'
import { SongList } from './SongList'
import { useWorkspaces } from './workspaces'
import { PlaylistsTab } from './tabs/Playlists'
import { WorkspacesTab } from './tabs/Workspaces'
import { ProjectsGrid } from './tabs/Projects'
import { VoicesTab } from './tabs/Voices'
import { SavedTab } from './tabs/Saved'
import { ArtworkTab } from './tabs/Artwork'
import { HistoryTab } from './tabs/History'
import { TrashTab } from './tabs/Trash'

export type LibraryTab = 'songs' | 'playlists' | 'workspaces' | 'projects' | 'voices' | 'lyrics' | 'styles' | 'artwork' | 'history' | 'trash'

const TABS: { value: LibraryTab; label: string }[] = [
  { value: 'songs', label: 'Songs' },
  { value: 'playlists', label: 'Playlists' },
  { value: 'workspaces', label: 'Workspaces' },
  { value: 'projects', label: 'Studio Projects' },
  { value: 'voices', label: 'Voices' },
  { value: 'lyrics', label: 'Lyrics' },
  { value: 'styles', label: 'Styles' },
  { value: 'artwork', label: 'Artwork' },
  { value: 'history', label: 'History' }
]

export function LibraryPage(): React.JSX.Element {
  const params = useParams()
  const navigate = useNavigate()
  const tab = (TABS.some((t) => t.value === params.tab) || params.tab === 'trash' ? params.tab : 'songs') as LibraryTab
  const { current } = useWorkspaces()
  const trashCount = useCollection('songs').filter((s) => s.trashedAt).length
  const go = (t: LibraryTab): void => {
    void navigate(`/studio/music/library/${t}`)
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 px-6 pt-5 max-md:px-3 max-md:pt-3">
        <h1 className="display text-[26px] max-md:text-[22px]">{tab === 'trash' ? 'Trash' : 'Library'}</h1>
        <div className="flex items-center gap-2">
          <Button variant="secondary" className="rounded-full" icon={<Plus className="size-4" />} onClick={() => void uploadAudio(current?.id)}>
            Audio
          </Button>
          <Tooltip content={trashCount ? `Trash · ${trashCount}` : 'Trash'}>
            <button
              onClick={() => go(tab === 'trash' ? 'songs' : 'trash')}
              aria-label="Trash"
              className={cn(
                'relative grid size-9 place-items-center rounded-full border transition-colors',
                tab === 'trash' ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] text-fg' : 'border-line bg-white/[0.035] text-fg-2 hover:bg-white/[0.07] hover:text-fg'
              )}
            >
              <Trash2 className="size-4" />
              {trashCount > 0 && tab !== 'trash' && <span className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[9.5px] font-bold text-accent-fg tabular-nums">{trashCount}</span>}
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="shrink-0 overflow-x-auto px-6 pt-2 max-md:px-3 [scrollbar-width:none]">
        <Tabs value={tab === 'trash' ? ('' as LibraryTab) : tab} onChange={go} items={TABS} className="w-max min-w-full" />
      </div>
      <motion.div key={`${tab}/${params.id ?? ''}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.26, ease }} className="flex min-h-0 flex-1 flex-col">
        <TabBody tab={tab} id={params.id} />
      </motion.div>
    </div>
  )
}

function TabBody({ tab, id }: { tab: LibraryTab; id?: string }): React.JSX.Element {
  const songs = useCollection('songs')
  const { current } = useWorkspaces()
  switch (tab) {
    case 'playlists':
      return <PlaylistsTab openId={id} />
    case 'workspaces':
      return <WorkspacesTab />
    case 'projects':
      return <ProjectsGrid />
    case 'voices':
      return <VoicesTab />
    case 'lyrics':
      return <SavedTab kind="lyrics" />
    case 'styles':
      return <SavedTab kind="style" />
    case 'artwork':
      return <ArtworkTab />
    case 'history':
      return <HistoryTab />
    case 'trash':
      return <TrashTab />
    default:
      return <SongList songs={songs} listKey="library" dropInto={{ workspaceId: current?.id }} inset="px-6 max-md:px-3" />
  }
}
