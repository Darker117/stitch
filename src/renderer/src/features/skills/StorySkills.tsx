// Per-story switches for story skills. A story's own switch (`AdventureSettings.skills`) wins over the
// skill's global on/off; setting it back to the global value removes the override.
import { useMemo } from 'react'
import { BookOpen } from 'lucide-react'
import type { Adventure, ID, SkillDoc } from '@shared/types'
import { storySkillOn } from '@/lib/skills'
import { timeAgo } from '@/lib/utils'
import { Switch } from '@/components/ui/controls'
import { db, useCollection } from '@/stores/db'
import { SkillGlyph } from './meta'

async function setStorySkill(adv: Adventure, skill: SkillDoc, on: boolean): Promise<void> {
  await db.update('adventures', adv.id, (cur) => {
    const next: Record<ID, boolean> = { ...(cur.settings.skills ?? {}) }
    const global = skill.enabled && !skill.areaOff?.includes('stories')
    if (on === global) delete next[skill.id]
    else next[skill.id] = on
    return { ...cur, settings: { ...cur.settings, skills: Object.keys(next).length ? next : undefined } }
  })
}

/** On one skill's page: which stories use it. */
export function SkillStoriesList({ skill }: { skill: SkillDoc }): React.JSX.Element {
  const adventures = useCollection('adventures')
  const list = useMemo(() => [...adventures].sort((a, b) => (b.lastPlayedAt ?? b.updatedAt) - (a.lastPlayedAt ?? a.updatedAt)).slice(0, 40), [adventures])
  if (!list.length) return <div className="px-3.5 py-3 text-[12px] text-fg-3">No stories yet — start one in Stories and it shows up here.</div>
  return (
    <div className="divide-y divide-line">
      {list.map((a) => {
        const own = a.settings.skills?.[skill.id]
        return (
          <label key={a.id} className="flex items-center gap-3 px-3.5 py-2.5 max-md:py-3">
            <BookOpen className="size-3.5 shrink-0 text-fg-3" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-medium">{a.title || 'Untitled story'}</div>
              <div className="text-[11px] text-fg-3">
                {timeAgo(a.lastPlayedAt ?? a.updatedAt)}
                {own !== undefined && <span className="text-accent"> · set for this story</span>}
              </div>
            </div>
            <Switch size="sm" checked={storySkillOn(skill, a.settings.skills)} onChange={(v) => void setStorySkill(a, skill, v)} />
          </label>
        )
      })}
    </div>
  )
}

/** For a story's settings: every story skill with a switch for this story. */
export function StorySkillsPanel({ adventureId }: { adventureId: ID }): React.JSX.Element | null {
  const adv = useCollection('adventures').find((a) => a.id === adventureId)
  const skills = useCollection('skills').filter((s) => Array.isArray(s.areas) && !s.native && (s.areas.includes('any') || s.areas.includes('stories')))
  if (!adv) return null
  if (!skills.length) return <div className="text-[12px] text-fg-3">No story skills installed. Skills → Create makes one (a narration style, house rules…).</div>
  return (
    <div className="space-y-1.5">
      {skills.map((s) => (
        <label key={s.id} className="flex items-center gap-3 rounded-xl px-1 py-1.5">
          <SkillGlyph skill={s} size="sm" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12.5px] font-medium">{s.name}</div>
            <div className="line-clamp-1 text-[11px] text-fg-3">{s.description}</div>
          </div>
          <Switch size="sm" checked={storySkillOn(s, adv.settings.skills)} onChange={(v) => void setStorySkill(adv, s, v)} />
        </label>
      ))}
    </div>
  )
}
