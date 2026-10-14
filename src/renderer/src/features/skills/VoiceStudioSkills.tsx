// Skills page → In VoiceStudio: VoiceStudio's AI features ("LLM skills" in its own settings, hidden there), switched on
// or off here like any skill (`settings.voiceStudio.skills`, unset = on; main applies them whenever it starts and at
// once while it runs — `services/voicestudio/shared.ts applySkills`). Each runs on the text model Stitch uses.
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { AudioLines } from 'lucide-react'
import { VOICESTUDIO_SKILLS } from '@shared/voicestudio'
import { isPhone } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { MeshArt } from '@/components/art'
import { Switch } from '@/components/ui/controls'
import { useSettings } from '@/stores/settings'
import { useVoiceStudio, watchVoiceStudio } from '@/features/voicestudio/store'

const NOT_THERE = new Set(['missing', 'installing', 'unpack', 'runtime', 'cuda', 'verify'])

export function VoiceStudioSkills({ q }: { q: string }): React.JSX.Element | null {
  const navigate = useNavigate()
  const status = useVoiceStudio((s) => s.status)
  const skills = useSettings((s) => s.settings?.voiceStudio?.skills)
  const model = useSettings((s) => s.settings?.defaultLlm)
  useEffect(() => watchVoiceStudio(), [])
  if (isPhone || !status || NOT_THERE.has(status.stage)) return null
  const words = q.trim().toLowerCase()
  const list = VOICESTUDIO_SKILLS.filter((k) => !words || `${k.name} ${k.description} voicestudio`.toLowerCase().includes(words))
  if (!list.length) return null
  const set = (id: string, on: boolean): void => void useSettings.getState().update({ voiceStudio: { skills: { [id]: on } } })

  return (
    <>
      <div className="mt-8 mb-3 flex items-center gap-2 text-[13px] font-bold tracking-tight uppercase max-md:mt-6">
        <span className="grid size-5 place-items-center rounded-full bg-grad text-white">
          <AudioLines className="size-3" />
        </span>
        In VoiceStudio
      </div>
      <p className="mb-3 max-w-2xl text-[12.5px] leading-snug text-fg-3">
        VoiceStudio’s AI features, each running on the text model Stitch uses
        {model ? ` (${model.model})` : ''} —{' '}
        <button type="button" onClick={() => navigate('/settings?tab=general')} className="font-medium text-fg-2 underline-offset-2 hover:underline">
          {model ? 'change it' : 'pick one in Settings → General'}
        </button>
        .
      </p>
      <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="grid grid-cols-3 gap-4 max-lg:grid-cols-2 max-md:grid-cols-1 max-md:gap-2.5">
        {list.map((k) => {
          const on = skills?.[k.id] !== false
          return (
            <motion.label
              key={k.id}
              variants={rise}
              layout
              transition={spring}
              className={cn('glass hairline flex cursor-default flex-col rounded-2xl p-4 transition-opacity duration-300 max-md:p-3.5', !on && 'opacity-70')}
            >
              <div className="flex items-start gap-3">
                <MeshArt seed={k.id} icon={<AudioLines />} className={cn('size-10 shrink-0 overflow-hidden rounded-xl transition-[filter] duration-300', !on && 'grayscale-[0.6]')} glyphClassName="[&>svg]:size-4" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-semibold">{k.name}</div>
                  <div className="truncate text-[11px] text-fg-3">VoiceStudio · on Stitch’s text model</div>
                </div>
                <Switch size="sm" checked={on} onChange={(v) => set(k.id, v)} />
              </div>
              <p className="mt-2.5 text-[12px] leading-snug text-fg-2">{k.description}</p>
            </motion.label>
          )
        })}
      </motion.div>
    </>
  )
}
