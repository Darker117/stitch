// Asked when a skill with unapproved permissions is switched on: tick what its tools may do.
import { useEffect, useState } from 'react'
import { ShieldCheck, TriangleAlert } from 'lucide-react'
import { capabilityInfo } from '@shared/skills'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/overlay'
import { setEnabled, useApproval } from './actions'
import { CapabilityRow, SkillGlyph } from './meta'

export function ApproveDialog(): React.JSX.Element {
  const skill = useApproval((s) => s.skill)
  const [picked, setPicked] = useState<string[]>([])
  useEffect(() => {
    // Already approved ones stay; new high-risk ones (changing your data, any website) start unticked.
    if (skill) setPicked([...new Set([...skill.grants, ...skill.capabilities.filter((c) => capabilityInfo(c).valid && capabilityInfo(c).risk !== 'high')])])
  }, [skill])
  const close = (): void => useApproval.setState({ skill: null })
  const enable = (grants: string[]): void => {
    if (!skill) return
    void setEnabled(skill, true, { grants })
    close()
  }
  return (
    <Dialog
      open={!!skill}
      onOpenChange={(o) => !o && close()}
      width={560}
      title={skill ? `Switch on ${skill.name}?` : undefined}
      description="Its tools ask for these permissions. Untick anything you don't want — tools are blocked from whatever isn't allowed."
      footer={
        <>
          <Button variant="ghost" onClick={close} className="max-md:hidden">
            Cancel
          </Button>
          <Button variant="secondary" onClick={() => enable(skill?.grants ?? [])} className="max-md:h-10 max-md:flex-1">
            Without them
          </Button>
          <Button variant="primary" icon={<ShieldCheck className="size-3.5" />} onClick={() => enable(picked)} className="max-md:h-10 max-md:flex-[1.4]">
            Allow & switch on
          </Button>
        </>
      }
    >
      {skill && (
        <div className="space-y-3 p-5 max-md:p-4">
          <div className="flex items-center gap-3">
            <SkillGlyph skill={skill} size="md" />
            <div className="min-w-0">
              <div className="truncate text-[13.5px] font-semibold">{skill.name}</div>
              <div className="line-clamp-2 text-[12px] text-fg-3">{skill.description}</div>
            </div>
          </div>
          <div className="divide-y divide-line rounded-xl border border-line bg-white/[0.025]">
            {skill.capabilities.map((c) => (
              <CapabilityRow key={c} cap={c} granted={picked.includes(c)} onChange={(v) => setPicked((x) => (v ? [...x, c] : x.filter((y) => y !== c)))} />
            ))}
          </div>
          {!!skill.warnings?.filter((w) => w.level !== 'info').length && (
            <div className="space-y-1">
              {skill.warnings
                .filter((w) => w.level !== 'info')
                .map((w, i) => (
                  <div key={i} className={cn('flex items-start gap-2 text-[11.5px] leading-snug', w.level === 'danger' ? 'text-danger' : 'text-warning')}>
                    <TriangleAlert className="mt-0.5 size-3 shrink-0" /> {w.message}
                  </div>
                ))}
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}
