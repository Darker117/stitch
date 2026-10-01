// The music studio (route /studio/music/*): a header with the Video | Music switch and Create · Library ·
// Projects · DAW (opens the DAW on the project last open there), the view for the sub-path, the song queue / details
// panels and the player bar. Sub-paths:
//   /studio/music                 Create (Create panel + the workspace's songs)
//   /studio/music/library/:tab    Library (songs, playlists[/id], workspaces, projects, voices, lyrics, styles, covers, history, trash)
//   /studio/music/projects        Studio projects (the DAW's projects)
//   /studio/music/song/:id        A song's page
// The DAW itself (/studio/music/project/:id) is its own route and has no player bar.
import { useEffect, useId, useRef, useState } from 'react'
import { Route, Routes, useLocation, useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { ChevronLeft, Library, ListMusic, Music2, Piano, Plus, SlidersHorizontal, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { LiquidGroup, LiquidPill, useLiquidEdges } from '@/components/ui/liquid'
import { ease, spring } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useCollection } from '@/stores/db'
import { Page } from '@/components/shell/page'
import { OfflineNote } from '@/components/offline'
import { Button, IconButton } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/overlay'
import { CreatePanel } from './create/CreatePanel'
import { lastDawProject } from './daw/open'
import { SongActionHost } from './engine/actions'
import { LibraryDialogHost } from './library/dialogs'
import { LibraryPage } from './library/LibraryPage'
import { uploadAudio } from './library/ops'
import { SongPage } from './library/SongPage'
import { generating } from './library/song-utils'
import { ProjectsGrid } from './library/tabs/Projects'
import { WorkspaceSongs } from './library/WorkspaceSongs'
import { useMusicUi } from './library/store'
import { useWorkspaces } from './library/workspaces'
import { PlayerBar } from './player/PlayerBar'
import { SidePanels } from './player/SidePanel'
import { playerElement, usePlayer } from './player/store'
import { PresenceIsland } from './presence'
import { rememberMusicPath, StudioSwitch } from './StudioSwitch'

type View = 'create' | 'library' | 'projects' | 'song'

function viewOf(pathname: string): View {
  const rest = pathname.replace(/^\/studio\/music\/?/, '')
  if (rest.startsWith('library')) return 'library'
  if (rest.startsWith('projects')) return 'projects'
  if (rest.startsWith('song/')) return 'song'
  return 'create'
}

const NAV: { view: View | 'daw'; label: string; to: string; icon: React.ReactNode; hint?: string }[] = [
  {
    view: 'create',
    label: 'Create',
    to: '/studio/music',
    icon: <Sparkles />
  },
  {
    view: 'library',
    label: 'Library',
    to: '/studio/music/library/songs',
    icon: <Library />
  },
  {
    view: 'projects',
    label: 'Projects',
    to: '/studio/music/projects',
    icon: <SlidersHorizontal />
  },
  // The DAW is its own full-window page: this opens it on the project it last had open.
  {
    view: 'daw',
    label: 'DAW',
    to: '',
    icon: <Piano />,
    hint: 'Open the DAW on your last project'
  }
]

/** The location while it's a music studio page: leaving (to /studio, the DAW…) keeps rendering the last one
 * during the exit animation instead of handing the nested routes a path outside /studio/music. */
function useMusicLocation(): ReturnType<typeof useLocation> {
  const live = useLocation()
  const last = useRef(live)
  if (/^\/studio\/music(\/|$)/.test(live.pathname) && !live.pathname.startsWith('/studio/music/project/')) last.current = live
  return last.current
}

export function MusicStudio(): React.JSX.Element {
  const location = useMusicLocation()
  const view = viewOf(location.pathname)
  useEffect(() => rememberMusicPath(location.pathname), [location.pathname])
  // The bar lives on these pages only: leaving the music studio stops the music.
  useEffect(() => () => usePlayer.getState().pause(), [])
  useEffect(() => {
    if (!import.meta.env.DEV) return
    // Dev hook for driving the player / panels from STITCH_DEBUG_JS captures.
    ;(window as unknown as Record<string, unknown>).__music = { player: usePlayer, el: playerElement, ui: useMusicUi }
  }, [])
  return (
    <Page scroll={false} className="flex flex-col">
      <PresenceIsland>
        <Header view={view} />
        <div className="relative min-h-0 flex-1">
          {/* Views swap at once and fade in (no exit to wait for: switching feels instant). */}
          <motion.div key={view === 'song' ? location.pathname : view} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.28, ease }} className="absolute inset-0">
            <Routes location={location}>
              <Route index element={<CreateView />} />
              <Route path="library" element={<LibraryPage />} />
              <Route path="library/:tab" element={<LibraryPage />} />
              <Route path="library/:tab/:id" element={<LibraryPage />} />
              <Route path="projects" element={<ProjectsView />} />
              <Route path="song/:id" element={<SongPage />} />
              <Route path="*" element={<CreateView />} />
            </Routes>
          </motion.div>
          <SidePanels />
        </div>
        <PlayerBar />
        <SongActionHost />
        <LibraryDialogHost />
      </PresenceIsland>
    </Page>
  )
}

function Header({ view }: { view: View }): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  const { current } = useWorkspaces()
  const navRef = useRef<HTMLElement>(null)
  const edges = useLiquidEdges(navRef, view, 'x', [compact])
  const nav = (
    <nav ref={navRef} className="relative flex items-center gap-1 max-md:w-full max-md:justify-between">
      {/* The current view's pill travels like a drop between the tabs (components/ui/liquid). */}
      <LiquidPill edges={edges} className="bg-white/[0.08]" rim="stroke-line-strong" />
      {NAV.map((n) => {
        const active = n.view === view
        return (
          <button
            key={n.view}
            data-liquid={n.view}
            title={n.hint}
            onClick={() => (n.view === 'daw' ? void lastDawProject().then((id) => navigate(`/studio/music/project/${id}`)) : navigate(n.to))}
            className={cn(
              'relative flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold transition-colors duration-200 max-md:flex-1 max-md:justify-center [&_svg]:size-3.5',
              active ? 'text-fg' : 'text-fg-3 hover:text-fg-2'
            )}
          >
            <span className="relative flex items-center gap-1.5">
              {n.icon}
              {n.label}
            </span>
          </button>
        )
      })}
    </nav>
  )
  return (
    <header className="relative z-20 flex shrink-0 items-center gap-4 border-b border-line px-5 py-2.5 max-md:flex-wrap max-md:gap-2.5 max-md:px-3">
      {compact && (
        <IconButton label="Studio" size="sm" onClick={() => navigate('/studio')} className="-ml-1">
          <ChevronLeft className="size-4.5" />
        </IconButton>
      )}
      <StudioSwitch value="music" />
      {!compact && <span className="h-5 w-px bg-line" />}
      {!compact && nav}
      <div className="flex-1" />
      <OfflineNote className="max-md:hidden" />
      {view !== 'library' && (
        <Tooltip content="Upload audio as songs">
          <Button variant="secondary" size="sm" className="rounded-full" icon={<Plus className="size-3.5" />} onClick={() => void uploadAudio(current?.id)}>
            Audio
          </Button>
        </Tooltip>
      )}
      {compact && <div className="w-full">{nav}</div>}
    </header>
  )
}

function CreateView(): React.JSX.Element {
  const compact = useCompact()
  const [pane, setPane] = useState<'create' | 'songs'>('create')
  const songs = useCollection('songs')
  const busy = songs.filter((s) => !s.trashedAt && generating(s)).length
  // Phones: new songs from Create → show the list.
  const [seen, setSeen] = useState(busy)
  useEffect(() => {
    if (busy > seen && compact) setPane('songs')
    setSeen(busy)
  }, [busy, seen, compact])
  if (compact)
    return (
      <div className="flex h-full min-h-0 flex-col">
        <LiquidGroup active={pane} round={12} surface="bg-white/[0.07]" rim="stroke-line-strong" className="mx-3 mt-2.5 flex shrink-0 gap-1">
          {(
            [
              ['create', 'Create', <Sparkles key="c" />],
              ['songs', busy ? `Songs · ${busy} making` : 'Songs', <ListMusic key="s" />]
            ] as const
          ).map(([k, label, icon]) => (
            <button
              key={k}
              data-liquid={k}
              onClick={() => setPane(k)}
              className={cn(
                'relative flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl text-[12.5px] font-semibold transition-colors [&_svg]:size-3.5',
                pane === k ? 'text-fg' : 'text-fg-3'
              )}
            >
              <span className="relative flex items-center gap-1.5">
                {icon}
                {label}
              </span>
            </button>
          ))}
        </LiquidGroup>
        <div className="min-h-0 flex-1">{pane === 'create' ? <CreatePanel /> : <WorkspaceSongs />}</div>
      </div>
    )
  return (
    <div className="flex h-full min-h-0">
      <div className="flex w-[400px] shrink-0 flex-col border-r border-line xl:w-[440px]">
        <CreatePanel />
      </div>
      <div className="min-w-0 flex-1">
        <WorkspaceSongs />
      </div>
    </div>
  )
}

function ProjectsView(): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-end justify-between gap-4 px-6 pt-5 max-md:px-3 max-md:pt-3">
        <div>
          <h1 className="display flex items-center gap-2.5 text-[26px] max-md:text-[22px]">
            <Music2 className="size-6 text-accent max-md:hidden" />
            Projects
          </h1>
          <p className="mt-1.5 text-[13px] text-fg-2 max-md:hidden">Multitrack sessions in the built-in studio — stems, recordings, MIDI and effects.</p>
        </div>
      </div>
      <ProjectsGrid />
    </div>
  )
}
