import { cloneElement, lazy, Suspense, useEffect, useState, type ComponentType, type ReactElement } from 'react'
import { createHashRouter, Outlet, RouterProvider, useLocation, useMatch, useNavigate, useOutlet, type RouteObject } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Background } from '@/components/shell/background'
import { JobTray } from '@/components/shell/job-tray'
import { NowPlayingPopout } from '@/features/music/player/NowPlaying'
import { AdventureScope } from '@/components/nsfw'
import { UpdatePrompt } from '@/components/shell/update-prompt'
import { VoiceFloat } from '@/components/shell/voice-float'
import { Dock, DockBrand, useDockGutter, useDockOpen } from '@/components/shell/dock'
import { Toaster } from '@/components/shell/toaster'
import { TooltipProvider } from '@/components/ui/overlay'
import { CommandPalette } from '@/components/shell/command'
import { useAutoAccent } from '@/components/shell/live-accent'
import { applyTheme } from '@/lib/theme'
import { loadBackdrop, useBackdrop } from '@/lib/backdrop'
import { useAppNavBridge } from '@/lib/agent/app-nav'
import { loadCatalogue } from '@/lib/agent/registry'
import { invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import type { Connector } from '@shared/types'
import { ease } from '@/lib/motion'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { CreatePage } from '@/features/create/CreatePage'
import { Onboarding } from '@/features/onboarding/Onboarding'
import { DirectorHost } from '@/features/studio/director/LazyHost'
import { SystemHost } from '@/features/system/SystemWindow'
import { AgentPointer } from '@/components/agent-pointer'
import { BusyReport } from '@/components/shell/busy-report'
import { PageBoundary, QuietBoundary, RouteError } from '@/components/error-boundary'
import { StrataLoadingFloat } from '@/components/shell/strata-loading'

// Pages load on demand and are warmed in the background right after first paint — on a phone only the pages its tab
// bar leads to (and the story player), since every page warmed there is code a phone parses and keeps in memory.
// First the app tools (they load on first use — `lib/agent/registry` — and a chat wants them).
const loaders: { load: () => Promise<unknown>; phone: boolean }[] = [{ load: loadCatalogue, phone: true }]
function lazyPage<M extends Record<string, unknown>>(loader: () => Promise<M>, name: keyof M, phone = false): ComponentType {
  loaders.push({ load: loader, phone })
  const C = lazy(() => loader().then((m) => ({ default: m[name] as ComponentType })))
  // A page that throws (or whose code can't load) shows a card in its place; the shell around it keeps working.
  return function LazyPage() {
    return (
      <PageBoundary>
        <Suspense fallback={null}>
          <C />
        </Suspense>
      </PageBoundary>
    )
  }
}
const StoriesHome = lazyPage(() => import('@/features/stories/StoriesHome'), 'StoriesHome', true)
const ChubPage = lazyPage(() => import('@/features/chub/ChubPage'), 'ChubPage')
const TemplatesPage = lazyPage(() => import('@/features/stories/TemplatesPage'), 'TemplatesPage')
const ScenarioEditor = lazyPage(() => import('@/features/stories/ScenarioEditor'), 'ScenarioEditor')
const ComposerPage = lazyPage(() => import('@/features/stories/composer/ComposerPage'), 'ComposerPage')
const PlayScreen = lazyPage(() => import('@/features/stories/PlayScreen'), 'PlayScreen', true)
const CharactersPage = lazyPage(() => import('@/features/characters/CharactersPage'), 'CharactersPage', true)
const CharacterDetail = lazyPage(() => import('@/features/characters/CharacterDetail'), 'CharacterDetail')
const ComfyPage = lazyPage(() => import('@/features/comfyui/ComfyPage'), 'ComfyPage')
const StrataPage = lazyPage(() => import('@/features/strata/StrataPage'), 'StrataPage')
const GeneratePage = lazyPage(() => import('@/features/generate/GeneratePage'), 'GeneratePage', true)
const CanvasPage = lazyPage(() => import('@/features/canvas/CanvasPage'), 'CanvasPage', true)
const StudioHome = lazyPage(() => import('@/features/studio/StudioHome'), 'StudioHome')
const EditorPage = lazyPage(() => import('@/features/studio/EditorPage'), 'EditorPage')
const MusicStudio = lazyPage(() => import('@/features/music/MusicStudio'), 'MusicStudio')
const ThreeStudio = lazyPage(() => import('@/features/studio/three/ThreeStudio'), 'ThreeStudio')
const StudioAppsHome = lazyPage(() => import('@/features/studio/apps/AppsHome'), 'StudioAppsHome')
const StudioAppView = lazyPage(() => import('@/features/studio/apps/AppView'), 'StudioAppView')
const DawPage = lazyPage(() => import('@/features/music/daw/DawPage'), 'DawPage')
const AssetsPage = lazyPage(() => import('@/features/assets/AssetsPage'), 'AssetsPage')
const ProjectsPage = lazyPage(() => import('@/features/projects/ProjectsPage'), 'ProjectsPage')
const TrashPage = lazyPage(() => import('@/features/trash/TrashPage'), 'TrashPage')
const MindPage = lazyPage(() => import('@/features/mind/MindPage'), 'MindPage')
const ModelsPage = lazyPage(() => import('@/features/models/ModelsPage'), 'ModelsPage')
const SkillsPage = lazyPage(() => import('@/features/skills/SkillsPage'), 'SkillsPage')
const SkillEditorPage = lazyPage(() => import('@/features/skills/SkillEditor'), 'SkillEditorPage')
const ConnectorsPage = lazyPage(() => import('@/features/connectors/ConnectorsPage'), 'ConnectorsPage')
const AgentsPage = lazyPage(() => import('@/features/agents/AgentsPage'), 'AgentsPage')
const WorkspacePage = lazyPage(() => import('@/features/agents/WorkspacePage'), 'WorkspacePage')
const SettingsPage = lazyPage(() => import('@/features/settings/SettingsPage'), 'SettingsPage')

/** Route group key: sub-pages that share chrome don't re-run the page transition. */
function groupKey(pathname: string): string {
  const parts = pathname.split('/').filter(Boolean)
  if (parts[0] === 'generate') return '/generate'
  if (parts[0] === 'chat') return '/'
  // The music studio's views share one key (no page transition between them); its DAW is a page of its own.
  if (parts[0] === 'studio' && parts[1] === 'music' && parts[2] === 'project') return '/studio/music/project'
  return '/' + parts.slice(0, 2).join('/')
}

export function AnimatedOutlet(): React.JSX.Element {
  const location = useLocation()
  const outlet = useOutlet()
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      {outlet && cloneElement(outlet as ReactElement, { key: groupKey(location.pathname) })}
    </AnimatePresence>
  )
}

function Shell(): React.JSX.Element {
  const [palette, setPalette] = useState(false)
  const navigate = useNavigate()
  // The dock's column on the left, or just a margin while it rides in the title bar.
  const gutter = useDockGutter()
  useAppNavBridge()
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette((p) => !p)
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        useDockOpen.getState().toggle()
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        navigate('/')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate])

  return (
    <div className="relative flex h-full">
      <div className="drag absolute inset-x-0 top-0 h-[var(--titlebar)]" />
      <DockBrand />
      <Dock onSearch={() => setPalette(true)} />
      <main className="relative z-0 flex min-w-0 flex-1 flex-col pt-[var(--titlebar)] pr-2 pb-2" style={{ paddingLeft: gutter }}>
        <div className="glass hairline relative min-h-0 flex-1 overflow-hidden rounded-[18px] shadow-[0_30px_80px_-30px_rgb(0_0_0/0.8)]">
          <AnimatedOutlet />
        </div>
      </main>
      <QuietBoundary area="job tray">
        <JobTray />
      </QuietBoundary>
      <QuietBoundary area="now playing">
        <NowPlayingPopout />
      </QuietBoundary>
      <QuietBoundary area="voice capsule">
        <VoiceFloat />
      </QuietBoundary>
      <QuietBoundary area="director">
        <DirectorHost />
      </QuietBoundary>
      <QuietBoundary area="system director">
        <SystemHost />
      </QuietBoundary>
      <QuietBoundary area="agent pointer">
        <AgentPointer />
      </QuietBoundary>
      <QuietBoundary area="strata loading">
        <StrataLoadingFloat />
      </QuietBoundary>
      <BusyReport />
      <QuietBoundary area="update prompt">
        <UpdatePrompt left={gutter + 8} />
      </QuietBoundary>
      <QuietBoundary area="command palette">
        <CommandPalette open={palette} onClose={() => setPalette(false)} />
      </QuietBoundary>
    </div>
  )
}

/** Full-window routes (the story player) keep only the title-bar drag strip. */
function Immersive(): React.JSX.Element {
  useAppNavBridge()
  const playing = useMatch('/play/:id')?.params.id
  return (
    <div className="relative h-full">
      <div className="drag absolute inset-x-0 top-0 z-50 h-[var(--titlebar)]" style={{ right: 140 }} />
      <Outlet />
      {/* The story being played: its renders show in the tray too (NSFW blurring is for lists elsewhere). */}
      <QuietBoundary area="job tray">
        <AdventureScope id={playing}>
          <JobTray />
        </AdventureScope>
      </QuietBoundary>
      <QuietBoundary area="now playing">
        <NowPlayingPopout />
      </QuietBoundary>
      <QuietBoundary area="voice capsule">
        <VoiceFloat />
      </QuietBoundary>
      <QuietBoundary area="system director">
        <SystemHost />
      </QuietBoundary>
      <QuietBoundary area="agent pointer">
        <AgentPointer />
      </QuietBoundary>
      <QuietBoundary area="strata loading">
        <StrataLoadingFloat />
      </QuietBoundary>
      <BusyReport />
      <QuietBoundary area="update prompt">
        <UpdatePrompt />
      </QuietBoundary>
    </div>
  )
}

function ChatPage(): React.JSX.Element {
  return (
    <PageBoundary>
      <CreatePage />
    </PageBoundary>
  )
}

/** Pages inside the app chrome (the desktop sidebar, or the phone app's tab bar). */
export const shellRoutes: RouteObject[] = [
  { path: '/', element: <ChatPage /> },
  { path: '/chat/:id', element: <ChatPage /> },
  { path: '/stories', element: <StoriesHome /> },
  { path: '/stories/new', element: <TemplatesPage /> },
  { path: '/stories/chub', element: <ChubPage /> },
  { path: '/stories/scenario/:id', element: <ScenarioEditor /> },
  { path: '/stories/compose', element: <ComposerPage /> },
  { path: '/characters', element: <CharactersPage /> },
  { path: '/comfyui', element: <ComfyPage /> },
  { path: '/strata', element: <StrataPage /> },
  // Character Studio's place is ComfyUI's now.
  { path: '/characters/studio', element: <ComfyPage /> },
  { path: '/characters/chub', element: <ChubPage /> },
  { path: '/characters/:id', element: <CharacterDetail /> },
  { path: '/generate/:kind', element: <GeneratePage /> },
  { path: '/canvas', element: <CanvasPage /> },
  { path: '/canvas/:id', element: <CanvasPage /> },
  { path: '/studio', element: <StudioHome /> },
  { path: '/studio/music/project/:id', element: <DawPage /> },
  { path: '/studio/music/*', element: <MusicStudio /> },
  { path: '/studio/3d/*', element: <ThreeStudio /> },
  { path: '/studio/apps', element: <StudioAppsHome /> },
  { path: '/studio/apps/:id', element: <StudioAppView /> },
  { path: '/studio/:id', element: <EditorPage /> },
  { path: '/assets', element: <AssetsPage /> },
  { path: '/projects', element: <ProjectsPage /> },
  { path: '/trash', element: <TrashPage /> },
  { path: '/mind', element: <MindPage /> },
  { path: '/projects/:id', element: <ProjectsPage /> },
  { path: '/models', element: <ModelsPage /> },
  { path: '/skills', element: <SkillsPage /> },
  { path: '/skills/edit/:id', element: <SkillEditorPage /> },
  { path: '/connectors', element: <ConnectorsPage /> },
  { path: '/agents', element: <AgentsPage /> },
  { path: '/agents/workspace/:id', element: <WorkspacePage /> },
  { path: '/settings', element: <SettingsPage /> }
]

/** Full-screen pages (the story player). */
export const immersiveRoutes: RouteObject[] = [{ path: '/play/:id', element: <PlayScreen /> }]

type AppRouter = ReturnType<typeof createHashRouter>
let desktopRouter: AppRouter | null = null

function getDesktopRouter(): AppRouter {
  desktopRouter ??= createHashRouter([
    { element: <Shell />, errorElement: <RouteError />, children: shellRoutes },
    { element: <Immersive />, errorElement: <RouteError />, children: immersiveRoutes }
  ])
  return desktopRouter
}

/** The whole app. The phone app passes its own router (same pages, mobile chrome). */
export function App({ router }: { router?: AppRouter } = {}): React.JSX.Element {
  const settings = useSettings((s) => s.settings)
  const load = useSettings((s) => s.load)
  const initGen = useGen((s) => s.init)

  useEffect(() => {
    void load()
    void initGen()
  }, [load, initGen])

  // The see-through theme: whether Windows draws its material behind the page decides if the page goes transparent.
  const backdrop = useBackdrop((s) => s.supported)
  useEffect(() => loadBackdrop(), [])
  useEffect(() => {
    if (settings) applyTheme(settings.theme)
  }, [settings?.theme, backdrop])
  useAutoAccent(settings?.theme)

  // Warm the page chunks once the first screen has settled, one at a time in idle moments, so navigation stays
  // instant without evaluating every page at once while the app is starting.
  useEffect(() => {
    let i = 0
    let handle = 0
    const later = (fn: () => void, timeout: number): number => (window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout }) : window.setTimeout(fn, 400))
    const next = (): void => {
      let l = loaders[i++]
      while (l && isPhone && !l.phone) l = loaders[i++]
      if (!l) return
      void l.load().finally(() => (handle = later(next, 4000)))
    }
    const start = window.setTimeout(() => (handle = later(next, 4000)), 4000)
    return () => {
      clearTimeout(start)
      if (window.cancelIdleCallback) window.cancelIdleCallback(handle)
      else clearTimeout(handle)
    }
  }, [])

  // Warm model lists for text connectors so a default model is ready at once.
  useEffect(() => {
    void invoke('db:list', 'connectors').then((list) => {
      for (const c of list as Connector[]) {
        if (c.category === 'llm' && c.enabled && !c.models?.length) void invoke('llm:models', c.id, true).catch(() => {})
      }
    })
  }, [])

  return (
    <TooltipProvider>
      <AnimatePresence mode="wait">
        {!settings ? (
          <motion.div key="boot" className="grid h-full place-items-center" exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }} />
        ) : (
          <motion.div key="app" className="isolate h-full" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.6, ease }}>
            <Background bg={settings.theme.background} />
            <RouterProvider router={router ?? getDesktopRouter()} />
            <AnimatePresence>{!settings.onboardingDone && <Onboarding key="onboarding" />}</AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
      <QuietBoundary area="toasts">
        <Toaster />
      </QuietBoundary>
    </TooltipProvider>
  )
}
