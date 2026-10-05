// The music studio's header: the Video | Music switch and Create · Library · Radio · Projects · DAW (the DAW opens on the
// project last open there), the current view's pill travelling like a drop between the tabs. Shared by the music
// studio's pages and the DAW, so the DAW tab sits in the same frame as its siblings.
import { useRef, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { ChevronLeft, Library, Piano, Radio, SlidersHorizontal, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { LiquidPill, useLiquidEdges } from '@/components/ui/liquid'
import { useCompact } from '@/lib/platform'
import { IconButton } from '@/components/ui/button'
import { lastDawProject } from './daw/open'
import { StudioSwitch } from './StudioSwitch'

export type MusicView = 'create' | 'library' | 'projects' | 'song' | 'daw' | 'radio'

const NAV: { view: MusicView; label: string; to: string; icon: React.ReactNode; hint?: string }[] = [
  { view: 'create', label: 'Create', to: '/studio/music', icon: <Sparkles /> },
  { view: 'library', label: 'Library', to: '/studio/music/library/songs', icon: <Library /> },
  { view: 'radio', label: 'Radio', to: '/studio/music/radio', icon: <Radio /> },
  { view: 'projects', label: 'Projects', to: '/studio/music/projects', icon: <SlidersHorizontal /> },
  // The DAW is its own route: this opens it on the project it last had open.
  { view: 'daw', label: 'DAW', to: '', icon: <Piano />, hint: 'Open the DAW on your last project' }
]

function MusicNav({ view }: { view: MusicView }): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  const navRef = useRef<HTMLElement>(null)
  const edges = useLiquidEdges(navRef, view, 'x', [compact])
  return (
    <nav ref={navRef} className="milled relative flex items-center gap-1 rounded-full p-1 max-md:w-full max-md:justify-between">
      {/* The current view's raised clay pill travels like a drop between the tabs (components/ui/liquid). */}
      <LiquidPill edges={edges} className="clay" lift />
      {NAV.map((n) => {
        const active = n.view === view
        return (
          <button
            key={n.view}
            data-liquid={n.view}
            role="tab"
            aria-selected={active}
            title={n.hint}
            onClick={() => {
              if (active) return
              if (n.view === 'daw') void lastDawProject().then((id) => navigate(`/studio/music/project/${id}`))
              else navigate(n.to)
            }}
            className={cn(
              'relative flex h-7.5 items-center gap-1.5 rounded-full px-3.5 text-[12.5px] font-semibold transition-[color,text-shadow] duration-200 max-md:flex-1 max-md:justify-center max-md:px-2 max-md:[&_svg]:hidden [&_svg]:size-3.5',
              active ? 'glow-accent' : 'text-fg-3 hover:text-fg-2'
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
}

/** The header row: switch, tabs and whatever the page adds on the right (`trailing`). */
export function MusicHeader({ view, trailing, className }: { view: MusicView; trailing?: ReactNode; className?: string }): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  return (
    <header className={cn('relative z-20 flex shrink-0 items-center gap-4 border-b border-line px-5 py-2.5 max-md:flex-wrap max-md:gap-2.5 max-md:px-3', className)}>
      {compact && (
        <IconButton label="Studio" size="sm" onClick={() => navigate('/studio')} className="-ml-1">
          <ChevronLeft className="size-4.5" />
        </IconButton>
      )}
      <StudioSwitch value="music" />
      {!compact && <span className="h-5 w-px bg-line" />}
      {!compact && <MusicNav view={view} />}
      <div className="flex-1" />
      {trailing}
      {compact && (
        <div className="w-full">
          <MusicNav view={view} />
        </div>
      )}
    </header>
  )
}
