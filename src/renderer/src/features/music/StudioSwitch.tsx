// Video | Music: the two studios of the Studio section (the video editor's home and the music studio).
import { useNavigate } from 'react-router'
import { Clapperboard, Music } from 'lucide-react'
import { cn } from '@/lib/utils'
import { LiquidGroup } from '@/components/ui/liquid'

/** The music page the user was last on, so Video → Music comes back there. */
let lastMusicPath = '/studio/music'
export function rememberMusicPath(path: string): void {
  if (path.startsWith('/studio/music') && !path.startsWith('/studio/music/project/')) lastMusicPath = path
}

export function StudioSwitch({ value, className }: { value: 'video' | 'music'; className?: string }): React.JSX.Element {
  const navigate = useNavigate()
  const items = [
    { value: 'video' as const, label: 'Video', icon: <Clapperboard />, to: '/studio' },
    { value: 'music' as const, label: 'Music', icon: <Music />, to: lastMusicPath }
  ]
  return (
    <LiquidGroup
      active={value}
      surface="bg-grad"
      lift="drop-shadow-[0_5px_9px_color-mix(in_oklab,var(--accent)_45%,transparent)]"
      role="tablist"
      aria-label="Studio"
      className={cn('inline-flex shrink-0 items-center gap-0.5 rounded-full border border-line bg-white/[0.035] p-[3px] font-sans tracking-normal', className)}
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
