// Shared bits for the Skills UI: icons, area chips, permission rows, SKILL.md rendering.
import { memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  AudioLines,
  BookOpen,
  Brain,
  Clapperboard,
  Feather,
  Film,
  Globe,
  Image as ImageIcon,
  LayoutGrid,
  MessageSquareText,
  Mic2,
  Music,
  Palette,
  PenTool,
  Puzzle,
  ScrollText,
  Sparkles,
  Tags,
  UserRound,
  Wand2,
  Workflow,
  Zap
} from 'lucide-react'
import type { SkillArea, SkillDoc } from '@shared/types'
import { areaLabel, capabilityInfo, type CapabilityRisk } from '@shared/skills'
import { invoke } from '@/lib/api'
import { cn } from '@/lib/utils'

export const SKILL_ICONS: Record<string, React.ReactNode> = {
  sparkles: <Sparkles />,
  globe: <Globe />,
  tags: <Tags />,
  feather: <Feather />,
  message: <MessageSquareText />,
  film: <Film />,
  clapperboard: <Clapperboard />,
  book: <BookOpen />,
  scroll: <ScrollText />,
  brain: <Brain />,
  wand: <Wand2 />,
  image: <ImageIcon />,
  music: <Music />,
  audio: <AudioLines />,
  mic: <Mic2 />,
  palette: <Palette />,
  pen: <PenTool />,
  user: <UserRound />,
  workflow: <Workflow />,
  zap: <Zap />,
  grid: <LayoutGrid />,
  puzzle: <Puzzle />
}

export function skillIcon(s: Pick<SkillDoc, 'icon' | 'workflows' | 'tools'>): React.ReactNode {
  if (s.icon && SKILL_ICONS[s.icon]) return SKILL_ICONS[s.icon]
  if (s.workflows?.length && !s.tools?.length) return <Workflow />
  return <Puzzle />
}

export function SkillGlyph({ skill, className, size = 'md' }: { skill: Pick<SkillDoc, 'icon' | 'workflows' | 'tools'>; className?: string; size?: 'sm' | 'md' | 'lg' }): React.JSX.Element {
  return (
    <span
      className={cn(
        'grid shrink-0 place-items-center bg-grad text-white shadow-[0_10px_28px_-12px_color-mix(in_oklab,var(--accent)_80%,transparent)]',
        size === 'sm' && 'size-8 rounded-[10px] [&>svg]:size-3.5',
        size === 'md' && 'size-10 rounded-xl [&>svg]:size-4.5',
        size === 'lg' && 'size-12 rounded-2xl [&>svg]:size-5',
        className
      )}
    >
      {skillIcon(skill)}
    </span>
  )
}

export function AreaChips({ areas, off, className }: { areas: (SkillArea | 'any')[]; off?: SkillArea[]; className?: string }): React.JSX.Element {
  return (
    <div className={cn('flex flex-wrap gap-1', className)}>
      {areas.map((a) => (
        <span
          key={a}
          className={cn(
            'inline-flex h-5 items-center rounded-full border px-2 text-[10.5px] font-medium',
            a !== 'any' && off?.includes(a) ? 'border-line text-fg-3 line-through decoration-fg-3/60' : 'border-line-strong bg-white/[0.04] text-fg-2'
          )}
        >
          {areaLabel(a)}
        </span>
      ))}
    </div>
  )
}

export const RISK_TONE: Record<CapabilityRisk, string> = {
  low: 'text-success bg-success/12',
  medium: 'text-warning bg-warning/12',
  high: 'text-danger bg-danger/12'
}

export function RiskDot({ risk }: { risk: CapabilityRisk }): React.JSX.Element {
  return <span className={cn('inline-flex h-4.5 shrink-0 items-center rounded-md px-1.5 text-[9.5px] font-bold tracking-wide uppercase', RISK_TONE[risk])}>{risk}</span>
}

/** One permission: what it lets the skill do, how risky, and (optionally) a switch. */
export function CapabilityRow({ cap, granted, onChange, disabled }: { cap: string; granted?: boolean; onChange?: (v: boolean) => void; disabled?: boolean }): React.JSX.Element {
  const info = capabilityInfo(cap)
  return (
    <label className={cn('flex items-start gap-3 px-3.5 py-2.5 max-md:py-3', onChange && !disabled && 'cursor-pointer', !info.valid && 'opacity-60')}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-fg">
          {info.label}
          <RiskDot risk={info.risk} />
        </div>
        <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">
          {info.detail} <span className="font-mono text-[10.5px] text-fg-3/80">{info.cap}</span>
        </div>
      </div>
      {onChange && (
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-[var(--accent)] max-md:size-5"
          checked={!!granted && info.valid}
          disabled={disabled || !info.valid}
          onChange={(e) => onChange(e.target.checked)}
        />
      )}
    </label>
  )
}

/** SKILL.md as Markdown. Web links open in the browser; links to the skill's own files go to `onFile`. */
export const SkillMarkdown = memo(function SkillMarkdown({ text, className, onFile }: { text: string; className?: string; onFile?: (path: string) => void }) {
  return (
    <div className={cn('prose-stitch selectable text-[13px] max-md:break-words', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          table: ({ node: _node, ...props }) => (
            <div className="max-md:overflow-x-auto">
              <table {...props} />
            </div>
          ),
          a: ({ node: _node, href, children, ...props }) => (
            <a
              {...props}
              href={href}
              onClick={(e) => {
                e.preventDefault()
                if (!href) return
                if (/^https?:\/\//i.test(href)) void invoke('sys:openExternal', href)
                else if (!href.startsWith('#')) onFile?.(decodeURIComponent(href.replace(/^\.\//, '').split('#')[0]))
              }}
            >
              {children}
            </a>
          )
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

/** "chat, stories" style summary of where a skill is on. */
export function whereOn(s: SkillDoc): string {
  const list = s.areas.includes('any') ? ['Everywhere'] : s.areas.filter((a) => !s.areaOff?.includes(a as SkillArea)).map((a) => areaLabel(a))
  return list.join(' · ')
}
