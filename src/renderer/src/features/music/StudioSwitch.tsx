// Video | Music | 3D | Apps: the studios of the Studio section (the video editor's home, the music studio, the 3D
// studio, the open-source studio apps).
import { useNavigate } from 'react-router'
import { AppWindow, Box, Clapperboard, Music } from 'lucide-react'
import { cn } from '@/lib/utils'
import { LiquidGroup } from '@/components/ui/liquid'

/** The music page the user was last on, so Video → Music comes back there. */
let lastMusicPath = '/studio/music'
export function rememberMusicPath(path: string): void {
  if (path.startsWith('/studio/music') && !path.startsWith('/studio/music/project/')) lastMusicPath = path
}

/** Likewise for the 3D studio (Create with the model open, or Library). */
let lastThreePath = '/studio/3d'
export function rememberThreePath(path: string): void {
  if (path.startsWith('/studio/3d')) lastThreePath = path
}

export type StudioKind = 'video' | 'music' | '3d' | 'apps'

export function StudioSwitch({ value, className }: { value: StudioKind; className?: string }): React.JSX.Element {
  const navigate = useNavigate()
  const items = [
    { value: 'video' as const, label: 'Video', icon: <Clapperboard />, to: '/studio' },
    { value: 'music' as const, label: 'Music', icon: <Music />, to: lastMusicPath },
    { value: '3d' as const, label: '3D', icon: <Box />, to: lastThreePath },
    { value: 'apps' as const, label: 'Apps', icon: <AppWindow />, to: '/studio/apps' }
  ]
  return (
    <LiquidGroup
      active={value}
      surface="clay-accent bg-grad"
      lift="drop-shadow-[0_5px_9px_color-mix(in_oklab,var(--accent)_45%,transparent)]"
      role="tablist"
      aria-label="Studio"
      className={cn('milled inline-flex shrink-0 items-center gap-0.5 rounded-full p-1 font-sans tracking-normal', className)}
    >
      {items.map((it) => {
        const active = it.value === value
        return (
          <button
            key={it.value}
            data-liquid={it.value}
            role="tab"
            aria-selected={active}
            onClick={() => !active && navigate(it.to)}
            className={cn('relative flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-semibold transition-colors duration-200 [&_svg]:size-3.5', active ? 'text-white' : 'text-fg-3 hover:text-fg-2')}
          >
            <span className="relative flex items-center gap-1.5">
              {it.icon}
              {it.label}
            </span>
          </button>
        )
      })}
    </LiquidGroup>
  )
}
